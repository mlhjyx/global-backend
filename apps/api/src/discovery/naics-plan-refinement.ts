import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { getTask } from '../ai-tasks/task-registry';
import {
  NAICS_REFINE_METHOD_DIGEST,
  isNaicsReferenceCode,
  naicsReferenceAncestors,
} from '../ai-tasks/taxonomy-naics-refine';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import { readFrozenProductScope } from '../icp/product-selection-scope';
import type { ModelGateway } from '../model-gateway/model-gateway';
import { ModelDurableResultProjectionError } from '../model-gateway/router-model-gateway';
import { BudgetExceededError } from '../tools/budget-store';
import { boundedTargetCountries, collectIndustryTerms, type PlanQueryShape } from './icp-to-cpv';
import { includesUsMarket } from './icp-to-naics';
import { inProductSubtree, productAnchors } from './product-taxonomy-scope';
import type { CanonicalNode, NaicsOfficialRefinement, TaxonomyKind } from './taxonomy-resolver';

/**
 * 查询计划阶段的 NAICS 精修（taxonomy.refine_naics）与后台取用。
 *
 * 生成查询计划后，对本空间这份仍为 DRAFT 的新计划：白名单工作空间、ICP 明确面向美国、SAM.gov 已启用、
 * 产品取自服务端冻结的单一确认产品、行业能确定性落到 NAICS 子树、平台别名未命中时，才调用 taxonomy.refine_naics。
 * 结果只作为服务端元数据记在该计划首条查询上（保留键 naics_refinement），不写平台共用的 TermAlias，也不写 ICP。
 *
 * 当前租户通路的模型调用走工作空间预算旁路，不产生持久回执，也没有 Domain ACK。去重靠本空间的 execution_operation
 * 操作账本：同一 ICP 同一请求成功过就复用、在途就不再发起、失败最多重试 MAX_REFINE_TRIES 次。
 *
 * 外部意图定时任务（allowLlm=false）先照旧只读平台别名；别名未命中时，白名单空间在 SAM.gov 开启时才读本空间该 ICP
 * 最新一份已人工确认（READY/EXECUTED）的计划，逐项核对后取用。派生码只从保留键读取，规划模型的 filters 与
 * 用户可改的 ICP 字段都不作为来源。
 */

/** 运行配置：允许在查询计划阶段做 NAICS 精修、并允许后台取用其结果的工作空间（UUID，逗号或空白分隔）。默认空 = 关闭。 */
export const NAICS_PLAN_REFINE_WORKSPACES_ENV = 'TAXONOMY_NAICS_PLAN_REFINE_WORKSPACES';
/** 计划第一条查询上的保留键（服务端写入；规划模型输出 Schema 是封闭对象，写不出该键）。 */
export const NAICS_PLAN_REFINEMENT_KEY = 'naics_refinement';
export const NAICS_PLAN_REFINEMENT_SCHEMA = 'naics-plan-refinement/v1';
export const NAICS_PLAN_REFINE_TASK = 'taxonomy.refine_naics';
/** 精修调用的关联键（ai_trace 归因）。 */
export const NAICS_PLAN_REFINE_CORRELATION = 'naics-plan-refine';
export const SAMGOV_PROVIDER_KEY = 'samgov';
/** execution_operation 里的 producer 与成功结果的 schema。 */
export const NAICS_REFINE_OPERATION_PRODUCER = 'taxonomy.refine_naics';
export const NAICS_REFINE_OPERATION_RESULT_SCHEMA = 'naics-refine-call/v1';
/** 同一 ICP 同一请求最多发起的次数（成功一次即复用；失败或结果不明各算一次）。 */
export const MAX_REFINE_TRIES = 3;
/** IN_FLIGHT 超过这个时长视为中断（任务时限 60s，留足网关重试余量）。 */
export const REFINE_IN_FLIGHT_STALE_MS = 10 * 60 * 1000;
const CONFIRMED_PLAN_STATUSES: ReadonlySet<string> = new Set(['READY', 'EXECUTED']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const NAICS_CODE = /^\d{2,6}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const REFINEMENT_KEYS = Object.freeze([
  'schema', 'task', 'promptVersion', 'methodDigest', 'planId', 'icpId', 'icpVersion', 'productSha256',
  'source', 'market', 'candidates', 'officialCode', 'code',
] as const);

export interface NaicsPlanRefinement {
  schema: typeof NAICS_PLAN_REFINEMENT_SCHEMA;
  task: typeof NAICS_PLAN_REFINE_TASK;
  promptVersion: string;
  methodDigest: string;
  /** 结果所在计划的编号；后台要求与读取的计划一致。 */
  planId: string;
  icpId: string;
  icpVersion: number;
  /** 归一产品词（NFC、小写、去首尾空白）的 SHA-256；计划里不另存产品原文。 */
  productSha256: string;
  source: typeof SAMGOV_PROVIDER_KEY;
  market: 'US';
  /** 由行业词确定性解析出的 NAICS 子树锚（升序）。 */
  candidates: string[];
  officialCode: string | null;
  /** officialCode 在子树内的最长现存平台祖先；没有时为 null。 */
  code: string | null;
}

type ModelRequest = Parameters<ModelGateway['generateStructured']>[0];

/** 计划阶段需要的解析面（TaxonomyResolver 天然满足，便于离线替身）。 */
export interface NaicsPlanRefinePort {
  resolveMany(kind: TaxonomyKind, terms: string[], opts?: { allowLlm?: boolean; workspaceId?: string }): Promise<CanonicalNode[]>;
  resolveNaicsForProduct(product: string, subtreePrefixes: string[], opts?: { allowLlm?: boolean; workspaceId?: string }): Promise<string | null>;
  naicsSubtreeHasNode(subtreePrefixes: string[]): Promise<boolean>;
  naicsRefineRequest(product: string): ModelRequest | null;
  refineNaicsOfficialLeaf(
    product: string,
    subtreePrefixes: string[],
    opts: { workspaceId: string; runId?: string; correlationId?: string },
  ): Promise<NaicsOfficialRefinement | null>;
  mapNaicsOfficialCode(officialCode: string | null, subtreePrefixes: string[]): Promise<string | null>;
}

/** 后台核对需要的解析面（只读，不调用模型）。 */
export interface NaicsPlanCheckPort {
  resolveMany(kind: TaxonomyKind, terms: string[], opts?: { allowLlm?: boolean; workspaceId?: string }): Promise<CanonicalNode[]>;
  resolveNaicsForProduct(product: string, subtreePrefixes: string[], opts?: { allowLlm?: boolean; workspaceId?: string }): Promise<string | null>;
  mapNaicsOfficialCode(officialCode: string | null, subtreePrefixes: string[]): Promise<string | null>;
}

export function naicsPlanRefineWorkspaces(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const raw = env[NAICS_PLAN_REFINE_WORKSPACES_ENV] ?? '';
  return new Set(raw.split(/[\s,]+/u).map((value) => value.trim().toLowerCase()).filter((value) => UUID.test(value)));
}

/** 该工作空间是否在白名单内（不认通配符；非 UUID 的条目忽略）。 */
export function naicsPlanRefineAllowed(workspaceId: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  return typeof workspaceId === 'string' && naicsPlanRefineWorkspaces(env).has(workspaceId.toLowerCase());
}

const normTerm = (value: string): string => value.normalize('NFC').toLowerCase().trim();
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const uniqueTrimmed = (values: readonly string[]): string[] => {
  const seen = new Map<string, string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed && !seen.has(normTerm(trimmed))) seen.set(normTerm(trimmed), trimmed);
  }
  return [...seen.values()];
};

function currentPromptVersion(): string | undefined {
  return getTask(NAICS_PLAN_REFINE_TASK)?.promptVersion;
}

export type NaicsProductRefusal = 'no_product' | 'multi_product' | 'product_invalid' | 'product_scope_unusable';
export type NaicsProductInput = { product: string } | { refused: NaicsProductRefusal };

/**
 * 精修用的产品词，只认一个：
 * - 有服务端冻结的产品范围（product_scope 或历史 confirmed_products / selected_products）时，只认其中的确认产品；
 *   companyAttributes.product（三层 ICP 里是含同义词的数组，且 PATCH 可改）不参与。确认产品多于一个时拒绝精修。
 * - 没有冻结范围的历史 ICP，才用 companyAttributes.product，接受单个非空字符串或去空、归一化去重后仅有一个产品的字符串数组。
 * - 产品范围版本无法识别、类型不符或数组含多个不同产品时都拒绝，绝不把数组或对象强转成字符串拼接。
 */
export function naicsRefinementProduct(companyAttributes: unknown): NaicsProductInput {
  const scope = readFrozenProductScope(companyAttributes);
  if (scope.selectionMode === 'unsupported_version') return { refused: 'product_scope_unusable' };
  if (scope.isExplicitScope) {
    const names = uniqueTrimmed(scope.confirmedProducts);
    if (!names.length) return { refused: 'no_product' };
    return names.length === 1 ? { product: names[0]! } : { refused: 'multi_product' };
  }
  const attrs = companyAttributes && typeof companyAttributes === 'object' && !Array.isArray(companyAttributes)
    ? companyAttributes as Record<string, unknown>
    : {};
  const raw = attrs.product;
  if (raw === undefined || raw === null) return { refused: 'no_product' };
  if (typeof raw === 'string') return raw.trim() ? { product: raw.trim() } : { refused: 'no_product' };
  if (Array.isArray(raw) && raw.every((value) => typeof value === 'string')) {
    const names = uniqueTrimmed(raw as string[]);
    if (!names.length) return { refused: 'no_product' };
    return names.length === 1 ? { product: names[0]! } : { refused: 'multi_product' };
  }
  return { refused: 'product_invalid' };
}

export interface NaicsPlanRefinementBasis {
  /** 精修用的产品词（见 naicsRefinementProduct）；拒绝时为空串并给出 refused。 */
  product: string;
  refused?: NaicsProductRefusal;
  productSha256: string;
  candidates: string[];
  usMarket: boolean;
}

/**
 * 计划阶段与后台共用的依据计算：产品见 naicsRefinementProduct；行业词来自 ICP 与该计划查询的
 * filters.industry / sub_industry，只走确定性别名（allowLlm=false，不触发任何其他任务的模型调用）。
 */
export async function naicsPlanRefinementBasis(
  port: Pick<NaicsPlanRefinePort, 'resolveMany'>,
  input: { companyAttributes: unknown; targetMarkets: unknown; planQueries: unknown },
): Promise<NaicsPlanRefinementBasis> {
  const productInput = naicsRefinementProduct(input.companyAttributes);
  const product = 'product' in productInput ? productInput.product : '';
  const usMarket = includesUsMarket(boundedTargetCountries(input.targetMarkets));
  const planQueries = (Array.isArray(input.planQueries) ? input.planQueries : [])
    .filter((query): query is PlanQueryShape => Boolean(query) && typeof query === 'object' && !Array.isArray(query));
  const industryTerms = collectIndustryTerms(input.companyAttributes, planQueries).filter((term) => term && term.trim());
  const nodes = product && usMarket && industryTerms.length
    ? await port.resolveMany('industry', industryTerms, { allowLlm: false })
    : [];
  const candidates = productAnchors('naics', nodes.flatMap((node) => node.crosswalks?.naics ?? [])).sort();
  return {
    product,
    ...('refused' in productInput ? { refused: productInput.refused } : {}),
    productSha256: product ? sha256(normTerm(product)) : '',
    candidates,
    usMarket,
  };
}

// ── 操作账本（execution_operation，本空间 RLS，同一 ICP 同一请求去重）────────────────────────────────

export type NaicsRefineClaim =
  | { kind: 'cached'; officialCode: string | null }
  | { kind: 'claimed'; operationId: string }
  | { kind: 'busy' }
  | { kind: 'exhausted' };

export interface NaicsRefineLedger {
  claim(requestSha256: string): Promise<NaicsRefineClaim>;
  succeed(operationId: string, result: NaicsOfficialRefinement): Promise<boolean>;
  fail(operationId: string): Promise<void>;
}

type LedgerRow = { id: string; state: string; requestSha256: string; resultSchema: string | null; resultJson: unknown; createdAt: Date };
interface LedgerTx {
  executionOperation: {
    findMany(args: unknown): Promise<LedgerRow[]>;
    create(args: unknown): Promise<{ id: string }>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
}
export interface LedgerDb {
  withWorkspace<T>(workspaceId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
}

function uuidFromHex(hex: string): string {
  const b = hex.slice(0, 32).split('');
  b[12] = '5';
  b[16] = ((parseInt(b[16]!, 16) & 0x3) | 0x8).toString(16);
  const h = b.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function operationPayload(result: NaicsOfficialRefinement) {
  const payload = { officialCode: result.officialCode, code: result.code };
  return { payload, digest: sha256(JSON.stringify(payload)) };
}

/** 读成功操作里的原始码；结构、摘要或原始码不合格时返回 undefined（不复用未校验的结果）。 */
export function readNaicsRefineOperationResult(resultJson: unknown): string | null | undefined {
  if (!resultJson || typeof resultJson !== 'object' || Array.isArray(resultJson)) return undefined;
  const record = resultJson as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(',') !== 'code,digest,officialCode,schema') return undefined;
  if (record.schema !== NAICS_REFINE_OPERATION_RESULT_SCHEMA) return undefined;
  if (!(record.officialCode === null || isNaicsReferenceCode(record.officialCode))) return undefined;
  if (!(record.code === null || (typeof record.code === 'string' && NAICS_CODE.test(record.code)))) return undefined;
  const { digest } = operationPayload({ officialCode: record.officialCode as string | null, code: record.code as string | null });
  if (record.digest !== digest) return undefined;
  return record.officialCode as string | null;
}

const isUniqueViolation = (error: unknown): boolean =>
  Boolean(error) && typeof error === 'object' && (error as { code?: unknown }).code === 'P2002';

/**
 * 本空间该 ICP 的精修操作账本。键为（producer, subject=ICP, attempt=请求摘要派生的 UUID, try-N）；
 * 唯一键保证并发请求只有一个能占到同一次尝试，占不到的按「在途」处理，不再发起调用。
 */
export function createNaicsRefineLedger(
  db: LedgerDb,
  workspaceId: string,
  icpId: string,
  now: () => number = () => Date.now(),
): NaicsRefineLedger {
  const run = <T>(fn: (tx: LedgerTx) => Promise<T>): Promise<T> =>
    db.withWorkspace(workspaceId, (tx) => fn(tx as unknown as LedgerTx));
  const identity = (requestSha256: string) => ({
    workspaceId,
    producer: NAICS_REFINE_OPERATION_PRODUCER,
    subjectId: icpId,
    attemptId: uuidFromHex(sha256(`${NAICS_REFINE_OPERATION_PRODUCER}\0${requestSha256}`)),
  });
  return {
    async claim(requestSha256) {
      const key = identity(requestSha256);
      try {
        return await run(async (tx) => {
          const rows = await tx.executionOperation.findMany({
            where: key,
            orderBy: { createdAt: 'asc' },
            select: { id: true, state: true, requestSha256: true, resultSchema: true, resultJson: true, createdAt: true },
          });
          for (const row of rows) {
            if (row.state !== 'SUCCEEDED' || row.requestSha256 !== requestSha256 ||
              row.resultSchema !== NAICS_REFINE_OPERATION_RESULT_SCHEMA) continue;
            const officialCode = readNaicsRefineOperationResult(row.resultJson);
            if (officialCode !== undefined) return { kind: 'cached' as const, officialCode };
          }
          for (const row of rows.filter((candidate) => candidate.state === 'IN_FLIGHT')) {
            if (now() - new Date(row.createdAt).getTime() < REFINE_IN_FLIGHT_STALE_MS) return { kind: 'busy' as const };
            await tx.executionOperation.updateMany({
              where: { ...key, id: row.id, state: 'IN_FLIGHT' },
              data: { state: 'UNKNOWN' },
            });
          }
          if (rows.length >= MAX_REFINE_TRIES) return { kind: 'exhausted' as const };
          const created = await tx.executionOperation.create({
            data: { ...key, operationKey: `naics-plan-refine:try-${rows.length + 1}`, requestSha256 },
            select: { id: true },
          });
          return { kind: 'claimed' as const, operationId: created.id };
        });
      } catch (error) {
        if (isUniqueViolation(error)) return { kind: 'busy' };
        throw error;
      }
    },
    async succeed(operationId, result) {
      const { payload, digest } = operationPayload(result);
      const written = await run((tx) => tx.executionOperation.updateMany({
        where: { workspaceId, producer: NAICS_REFINE_OPERATION_PRODUCER, subjectId: icpId, id: operationId, state: 'IN_FLIGHT' },
        data: {
          state: 'SUCCEEDED',
          resultSchema: NAICS_REFINE_OPERATION_RESULT_SCHEMA,
          resultDigest: digest,
          resultJson: { schema: NAICS_REFINE_OPERATION_RESULT_SCHEMA, digest, ...payload },
        },
      }));
      return written.count === 1;
    },
    async fail(operationId) {
      await run((tx) => tx.executionOperation.updateMany({
        where: { workspaceId, producer: NAICS_REFINE_OPERATION_PRODUCER, subjectId: icpId, id: operationId, state: 'IN_FLIGHT' },
        data: { state: 'FAILED' },
      }));
    },
  };
}

// ── 计划阶段 ────────────────────────────────────────────────────────────────

export type NaicsPlanRefineOutcome =
  | 'not_enabled'
  | 'source_disabled'
  | 'market_unrelated'
  | NaicsProductRefusal
  | 'no_basis'
  | 'alias_hit'
  | 'reused'
  | 'refined'
  | 'refined_empty'
  | 'in_progress'
  | 'exhausted'
  | 'failed';

export interface NaicsPlanRefineResult {
  outcome: NaicsPlanRefineOutcome;
  refinement?: NaicsPlanRefinement;
  /** 写进计划首条查询 rationale 的说明，人工确认计划时可见。 */
  note?: string;
}

function noteFor(refinement: NaicsPlanRefinement): string {
  return refinement.code
    ? `[naics_refine] SAM.gov 采购意向：产品按 NAICS 2022 官方码表对应到 ${refinement.code}（原始码 ${refinement.officialCode}），确认本计划后后台按此码匹配`
    : '[naics_refine] SAM.gov 采购意向：产品没有对应到本行业已有的 NAICS 码，后台不按该产品匹配 SAM.gov';
}
const NOTES = Object.freeze({
  failed: '[naics_refine] SAM.gov 采购意向：NAICS 精修暂时失败，本计划不带派生码，可稍后重新生成计划',
  in_progress: '[naics_refine] SAM.gov 采购意向：同一产品的 NAICS 精修正在进行，本计划不带派生码，稍后重新生成计划即可带上结果',
  exhausted: '[naics_refine] SAM.gov 采购意向：同一产品的 NAICS 精修已多次未成功，本计划不带派生码，不再自动重试',
  multi_product: '[naics_refine] SAM.gov 采购意向：本 ICP 确认了多个产品，NAICS 精修只处理单一产品，本计划不带派生码',
});

function isControlFailure(error: unknown): boolean {
  return error instanceof BudgetExceededError ||
    error instanceof ModelDurableResultProjectionError ||
    isExecutionControlError(error);
}

export function naicsRefineRequestSha256(request: ModelRequest): string {
  return sha256(JSON.stringify({
    task: request.task, model: request.model ?? null, system: request.system ?? null, prompt: request.prompt, schema: request.schema ?? null,
  }));
}

/**
 * 查询计划生成后调用（只处理本空间这份仍为 DRAFT 的新计划）。只有白名单工作空间才会读取任何额外数据；
 * 其余工作空间立即返回 not_enabled。
 */
export async function prepareNaicsPlanRefinement(
  port: NaicsPlanRefinePort,
  input: {
    workspaceId: string;
    /** 要写入结果的计划（本空间新建、仍为 DRAFT）。 */
    planId: string;
    icp: { id: string; version: number; companyAttributes: unknown; targetMarkets: unknown };
    planQueries: readonly unknown[];
    samgovEnabled: boolean;
    runId: string;
    ledger: NaicsRefineLedger;
    env?: NodeJS.ProcessEnv;
    warn?: (message: string) => void;
  },
): Promise<NaicsPlanRefineResult> {
  if (!naicsPlanRefineAllowed(input.workspaceId, input.env)) return { outcome: 'not_enabled' };
  if (!input.samgovEnabled) return { outcome: 'source_disabled' };
  const basis = await naicsPlanRefinementBasis(port, {
    companyAttributes: input.icp.companyAttributes,
    targetMarkets: input.icp.targetMarkets,
    planQueries: input.planQueries,
  });
  if (!basis.usMarket) return { outcome: 'market_unrelated' };
  if (basis.refused) {
    return basis.refused === 'multi_product'
      ? { outcome: 'multi_product', note: NOTES.multi_product }
      : { outcome: basis.refused };
  }
  if (!basis.candidates.length) return { outcome: 'no_basis' };

  // 平台别名（种子）命中：后台按同一个冻结产品只读命中它，不调用模型、不记派生结果。
  const alias = await port.resolveNaicsForProduct(basis.product, basis.candidates, {
    allowLlm: false, workspaceId: input.workspaceId,
  });
  if (inProductSubtree('naics', alias, basis.candidates)) return { outcome: 'alias_hit' };
  if (!(await port.naicsSubtreeHasNode(basis.candidates))) return { outcome: 'no_basis' };

  const promptVersion = currentPromptVersion();
  const request = port.naicsRefineRequest(basis.product);
  if (!promptVersion || !request) return { outcome: 'no_basis' };
  const build = (officialCode: string | null, code: string | null): NaicsPlanRefinement => ({
    schema: NAICS_PLAN_REFINEMENT_SCHEMA,
    task: NAICS_PLAN_REFINE_TASK,
    promptVersion,
    methodDigest: NAICS_REFINE_METHOD_DIGEST,
    planId: input.planId,
    icpId: input.icp.id,
    icpVersion: input.icp.version,
    productSha256: basis.productSha256,
    source: SAMGOV_PROVIDER_KEY,
    market: 'US',
    candidates: basis.candidates,
    officialCode,
    code,
  });

  const claim = await input.ledger.claim(naicsRefineRequestSha256(request));
  if (claim.kind === 'cached') {
    // 复用本空间同一请求的成功结果；映射按当前平台节点与当前子树重算（最长现存祖先）。
    const refinement = build(claim.officialCode, await port.mapNaicsOfficialCode(claim.officialCode, basis.candidates));
    return { outcome: 'reused', refinement, note: noteFor(refinement) };
  }
  if (claim.kind === 'busy') return { outcome: 'in_progress', note: NOTES.in_progress };
  if (claim.kind === 'exhausted') return { outcome: 'exhausted', note: NOTES.exhausted };

  let refined: NaicsOfficialRefinement | null;
  try {
    refined = await port.refineNaicsOfficialLeaf(basis.product, basis.candidates, {
      workspaceId: input.workspaceId,
      runId: input.runId,
      correlationId: NAICS_PLAN_REFINE_CORRELATION,
    });
  } catch (error) {
    await input.ledger.fail(claim.operationId);
    if (isControlFailure(error)) throw error;
    input.warn?.('naics plan refine failed (计划不阻断)');
    return { outcome: 'failed', note: NOTES.failed };
  }
  if (!refined) {
    await input.ledger.fail(claim.operationId);
    return { outcome: 'no_basis' };
  }
  // 付费结果先落操作账本（单独事务），计划写不成也能被下一份计划复用。
  if (!await input.ledger.succeed(claim.operationId, refined)) {
    // A newer attempt may have retired this one while the provider was responding.
    return { outcome: 'failed', note: NOTES.failed };
  }
  const refinement = build(refined.officialCode, refined.code);
  return { outcome: refinement.code ? 'refined' : 'refined_empty', refinement, note: noteFor(refinement) };
}

function sameCodes(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((code, index) => code === right[index]);
}

/**
 * 去掉所有查询上的保留键（防御：任何来源带进来的同名键都不保留），有结果时只挂在第一条查询上。
 * 不带结果时，查询对象原样返回（引用不变）。
 */
export function withNaicsPlanRefinement<T extends object>(queries: readonly T[], refinement?: NaicsPlanRefinement): T[] {
  const cleaned = queries.map((query) => {
    if (!Object.prototype.hasOwnProperty.call(query, NAICS_PLAN_REFINEMENT_KEY)) return query;
    const copy = { ...query } as Record<string, unknown>;
    delete copy[NAICS_PLAN_REFINEMENT_KEY];
    return copy as T;
  });
  if (!refinement || !cleaned.length) return cleaned;
  cleaned[0] = { ...cleaned[0]!, [NAICS_PLAN_REFINEMENT_KEY]: { ...refinement, candidates: [...refinement.candidates] } } as T;
  return cleaned;
}

/**
 * 从计划查询里读保留键：只认第一条查询；其他查询上出现同名键、字段不全/多余/类型不符、
 * 或平台码与原始码、子树不自洽时都按 invalid 处理。没有该键返回 null。
 */
export function readNaicsPlanRefinement(planQueries: unknown): NaicsPlanRefinement | null | 'invalid' {
  if (!Array.isArray(planQueries) || !planQueries.length) return null;
  const holders = planQueries.filter((query) => query && typeof query === 'object' && !Array.isArray(query) &&
    Object.prototype.hasOwnProperty.call(query, NAICS_PLAN_REFINEMENT_KEY));
  if (!holders.length) return null;
  if (holders.length !== 1 || holders[0] !== planQueries[0]) return 'invalid';
  const value = (planQueries[0] as Record<string, unknown>)[NAICS_PLAN_REFINEMENT_KEY];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'invalid';
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== REFINEMENT_KEYS.length || !REFINEMENT_KEYS.every((key) => keys.includes(key))) return 'invalid';
  const candidates = record.candidates;
  if (
    record.schema !== NAICS_PLAN_REFINEMENT_SCHEMA ||
    record.task !== NAICS_PLAN_REFINE_TASK ||
    typeof record.promptVersion !== 'string' || !record.promptVersion ||
    typeof record.methodDigest !== 'string' || !SHA256.test(record.methodDigest) ||
    typeof record.planId !== 'string' || !UUID.test(record.planId.toLowerCase()) ||
    typeof record.icpId !== 'string' || !UUID.test(record.icpId.toLowerCase()) ||
    !Number.isSafeInteger(record.icpVersion) || (record.icpVersion as number) < 1 ||
    typeof record.productSha256 !== 'string' || !SHA256.test(record.productSha256) ||
    record.source !== SAMGOV_PROVIDER_KEY ||
    record.market !== 'US' ||
    !Array.isArray(candidates) || !candidates.length || candidates.length > 32 ||
    !candidates.every((code) => typeof code === 'string' && NAICS_CODE.test(code)) ||
    candidates.some((code, index) => index > 0 && candidates[index - 1]! >= code) ||
    !(record.officialCode === null || isNaicsReferenceCode(record.officialCode)) ||
    !(record.code === null || (typeof record.code === 'string' && NAICS_CODE.test(record.code)))
  ) return 'invalid';
  // 平台码必须是原始码自身或其祖先，且落在记录的子树内；原始码为空时平台码也必须为空。
  if (record.code !== null && (record.officialCode === null ||
    !naicsReferenceAncestors(record.officialCode).includes(record.code as string) ||
    !inProductSubtree('naics', record.code as string, candidates as string[]))) return 'invalid';
  return {
    schema: NAICS_PLAN_REFINEMENT_SCHEMA,
    task: NAICS_PLAN_REFINE_TASK,
    promptVersion: record.promptVersion,
    methodDigest: record.methodDigest,
    planId: record.planId,
    icpId: record.icpId,
    icpVersion: record.icpVersion as number,
    productSha256: record.productSha256,
    source: SAMGOV_PROVIDER_KEY,
    market: 'US',
    candidates: [...(candidates as string[])],
    officialCode: record.officialCode as string | null,
    code: record.code as string | null,
  };
}

// ── 后台取用 ────────────────────────────────────────────────────────────────

export type NaicsPlanRefinementCheck =
  | { status: 'applied'; code: string; planId: string; via: 'alias' | 'plan' }
  | { status: 'rejected'; reason: string; planId?: string };

/**
 * 外部意图定时任务取用前的核对（只读，不调用模型，不回写计划）。plan 应为本工作空间该 ICP 最新一份
 * 已确认（READY/EXECUTED）的计划；SAM.gov 未开启时不读计划。任一项不符都拒绝取用，后台保持只读别名时的结果。
 */
export async function checkPlanNaicsRefinement(
  port: NaicsPlanCheckPort,
  input: {
    workspaceId: string;
    samgovEnabled: boolean;
    icp: { id: string; workspaceId: string; version: number; companyAttributes: unknown; targetMarkets: unknown };
    plan: { id: string; workspaceId: string; icpId: string; status: string; queries: unknown } | null;
    env?: NodeJS.ProcessEnv;
  },
): Promise<NaicsPlanRefinementCheck> {
  const reject = (reason: string): NaicsPlanRefinementCheck =>
    ({ status: 'rejected', reason, ...(input.plan ? { planId: input.plan.id } : {}) });
  if (!naicsPlanRefineAllowed(input.workspaceId, input.env)) return reject('not_enabled');
  if (!input.samgovEnabled) return reject('source_disabled');
  if (input.icp.workspaceId !== input.workspaceId) return reject('workspace_mismatch');
  const plan = input.plan;
  if (!plan) return reject('no_confirmed_plan');
  if (plan.workspaceId !== input.workspaceId || plan.icpId !== input.icp.id) return reject('workspace_mismatch');
  if (!CONFIRMED_PLAN_STATUSES.has(plan.status)) return reject('plan_not_confirmed');
  const basis = await naicsPlanRefinementBasis(port, {
    companyAttributes: input.icp.companyAttributes,
    targetMarkets: input.icp.targetMarkets,
    planQueries: plan.queries,
  });
  if (!basis.usMarket) return reject('market_unrelated');
  if (basis.refused) return reject(basis.refused);
  if (!basis.candidates.length) return reject('no_basis');
  // 冻结产品命中平台别名（种子）时以别名为准（三层 ICP 的 product 是数组，旧的只读别名路径对它会落空）。
  const alias = await port.resolveNaicsForProduct(basis.product, basis.candidates, { allowLlm: false, workspaceId: input.workspaceId });
  if (inProductSubtree('naics', alias, basis.candidates)) return { status: 'applied', code: alias, planId: plan.id, via: 'alias' };
  const stored = readNaicsPlanRefinement(plan.queries);
  if (stored === null) return reject('no_refinement');
  if (stored === 'invalid') return reject('invalid_refinement');
  if (stored.planId !== plan.id) return reject('plan_mismatch');
  if (stored.icpId !== input.icp.id) return reject('icp_mismatch');
  if (stored.icpVersion !== input.icp.version) return reject('icp_version_changed');
  if (stored.promptVersion !== currentPromptVersion() || stored.methodDigest !== NAICS_REFINE_METHOD_DIGEST) {
    return reject('method_changed');
  }
  if (basis.productSha256 !== stored.productSha256) return reject('product_changed');
  if (!sameCodes(basis.candidates, stored.candidates)) return reject('basis_changed');
  if (!stored.code) return reject('no_code');
  // 平台码必须正是原始码在当前子树内的最长现存祖先：伪造的过宽码、词表补了更深节点后的旧码都不取用。
  if ((await port.mapNaicsOfficialCode(stored.officialCode, basis.candidates)) !== stored.code) return reject('code_not_longest');
  return { status: 'applied', code: stored.code, planId: plan.id, via: 'plan' };
}
