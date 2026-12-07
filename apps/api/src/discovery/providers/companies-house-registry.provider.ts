import { inactiveRegistryStatus } from '../streaming/qualification-evidence';
import { createHash } from 'node:crypto';
import {
  CompanyDiscoveryAdapter,
  CompanyDiscoveryQuery,
  DiscoveryOptions,
  DiscoveryProviderResultItem,
  DiscoveryResult,
  ExecutionContext,
  ProviderCompanyRecord,
  RegistryProfileStatus,
  SourceClass,
} from '../provider-contract';
import type {
  CompaniesHouseInput,
  CompaniesHouseOutput,
} from '../../tools/source-tools';
import type { ExecutionBroker } from '../../tools/tool-contract';
import { ToolDurableResultProjectionError } from '../../tools/tool-broker';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import type { ChCompanyHit, ChCompanyProfile } from '../../adapters/companies-house';
import {
  CH_COMPANY_SEARCH_URL, COMPANIES_HOUSE_ATTRIBUTION, COMPANIES_HOUSE_LICENSE, isCompaniesHouseCompanyNumber,
} from '../../adapters/companies-house';
import {
  COMPANIES_HOUSE_REGISTRY_PROFILE_CONCURRENCY, COMPANIES_HOUSE_REGISTRY_PROFILE_WINDOW_MS,
  COMPANIES_HOUSE_REGISTRY_QUERY_TIMEOUT_MS, MAX_COMPANIES_HOUSE_REGISTRY_RECORDS,
} from '../../execution-limits/execution-envelope';
import { isExecutionControlError } from '../../execution-limits/execution-control-error';
import { CUSTOMER_COMMAND_VERSION } from '../../temporal/customer-command';
import { companyIdentity } from '../identity';
import { BudgetOperationReplayError } from '../../tools/budget-store';
import {
  DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
  buildDiscoveryCompanyResultLineage,
  createDiscoveryCompanyReceiptCollector,
  isDiscoveryCompanyLineageInvalid,
} from '../company-discovery-lineage';
import { searchableTerms, searchLanguageFor, targetCountryCodes } from '../search-localization';
import { hasUnrelatedRegistrySic, readRegistrySearchPhrases, registrySicFilterApplies } from './companies-house-registry-query';

const PARSER_VERSION = 'companies_house_registry/v1';
const RESULT_CAP = MAX_COMPANIES_HOUSE_REGISTRY_RECORDS;
const ID_SCHEME = 'ch-company-number'; // UK 注册号（8 位数字或 2 字母前缀 + 6 位）在 GB 内唯一
const GB = 'GB';
interface RegistrySearchCandidate {
  company: ChCompanyHit;
  companyNumber: string;
  requestOrdinal: number;
  requestRank: number;
}
type ProfileAssessment = {
  status: RegistryProfileStatus;
  sicCodes: readonly string[];
  previousNames?: readonly string[];
  profile?: ChCompanyProfile;
};

/**
 * Companies House 公司注册发现 Provider（获客 vNext W4 · P0 第二源；company_registry 类）。
 * 复用受治理工具 `companies_house.search` 按产品短语搜索英国主体，
 * 在登记时保留公司号、名称、状态和可核实的 SIC。旧执行合同保留原搜索及其回执。
 *
 * 与既有联系人向 `companies_house` provider 分开注册（key `companies_house_registry`）：
 * 同一 data_provider kill-switch 键无法同时承载 contact_discovery 与 company_registry
 * 两类清单（source-class 清单按 key 精确比对），故发现侧独立 key、独立开关。
 *
 * 三重关闭（默认零行为）：
 *  1) env `COMPANIES_HOUSE_REGISTRY_PROVIDER=on` 才声明公司血缘（off 时被血缘闸门排除，不路由）；
 *  2) data_provider 行 `companies_house_registry` 默认 DISABLED（第二道 kill switch）；
 *  3) 缺 `COMPANIES_HOUSE_API_KEY` 时工具抛错 → fail-safe 有效空（degraded 由工具层）。
 * 合规：OGL v3.0（© Crown copyright，署名义务写入 license）；只映射公司字段（注册号/名称/状态），
 * 绝不读取 officers 等具名个人数据（op=search 的输出本身不含个人字段）。
 */
export class CompaniesHouseRegistryDiscoveryProvider implements CompanyDiscoveryAdapter {
  readonly key = 'companies_house_registry';
  readonly classes: SourceClass[] = ['company_registry'];
  /** env off（默认）不声明血缘；on 时由构造器置位（见文件头）。 */
  readonly companyResultLineage?: typeof DISCOVERY_COMPANY_RESULT_LINEAGE_V1;

  constructor(
    private readonly deps?: {
      broker?: ExecutionBroker;
      env?: NodeJS.ProcessEnv;
      lineageEnabled?: boolean;
    },
  ) {
    const env = deps?.env ?? process.env;
    const enabled = deps?.lineageEnabled ?? ((env.COMPANIES_HOUSE_REGISTRY_PROVIDER ?? '').trim().toLowerCase() === 'on');
    if (enabled) this.companyResultLineage = DISCOVERY_COMPANY_RESULT_LINEAGE_V1;
  }

  private enabled(): boolean {
    return this.companyResultLineage === DISCOVERY_COMPANY_RESULT_LINEAGE_V1;
  }

  private emptyLineage(): DiscoveryResult {
    return {
      records: [],
      costCents: 0,
      lineage: buildDiscoveryCompanyResultLineage({
        providerKey: 'companies_house_registry',
        recordCount: 0,
        observations: [],
      }),
    };
  }

  async discoverCompanies(
    query: CompanyDiscoveryQuery,
    ctx: ExecutionContext,
    opts?: DiscoveryOptions,
  ): Promise<DiscoveryResult> {
    if (!this.enabled()) return { records: [], costCents: 0 };
    // 只服务 GB 目标查询：Companies House 仅覆盖英国辖区（country 含 gb/uk 的查询才启动）。
    if (!targetCountryCodes(query).includes('gb')) return this.emptyLineage();
    // §8.8 合规门（Broker 单点判定）：companies_house.search 是 required 工具——SUSPENDED/
    // 未登记/用途不符一律 fail-closed。无 broker = 不允许直连。
    if (!this.deps?.broker) {
      console.warn('[companies_house_registry] broker unavailable, fail-closed (no raw egress)');
      return this.emptyLineage();
    }
    const broker = this.deps.broker;
    if (ctx.discoveryExecutionVersion === CUSTOMER_COMMAND_VERSION && ctx.workspaceId !== 'platform') {
      return this.discoverByPhrase(broker, query, ctx, opts);
    }
    const text = readQueryText(query);
    if (!text) return this.emptyLineage();

    const collector = createDiscoveryCompanyReceiptCollector({
      providerKey: 'companies_house_registry',
      producerId: 'companies_house.search',
      parentOnDurableReceipt: ctx.onDurableReceipt,
    });
    collector.markExpectedInvocation();
    let companies: ChCompanyHit[];
    try {
      const res = await broker.invoke<CompaniesHouseInput, CompaniesHouseOutput>(
        'companies_house.search',
        { op: 'search', query: text, limit: Math.min(Math.max(query.limit ?? RESULT_CAP, 1), RESULT_CAP) },
        // purpose='discovery'：用途门按本次调用用途判（域策略去掉 discovery 即拦本路径）
        { ...ctx, onDurableReceipt: collector.onDurableReceipt, purpose: 'discovery' },
      );
      companies = res.data.companies ?? [];
    } catch (err) {
      if (collector.isForwardingFailure(err) || isDiscoveryCompanyLineageInvalid(err)) {
        throw err;
      }
      if (err instanceof BudgetOperationReplayError) throw err;
      // 结算失败但无回执（投影拒绝）可证明未产生公司记录：记 failed，血缘仍有效。
      if (err instanceof ToolDurableResultProjectionError) collector.markInvocationFailed();
      // fail-safe：单源失败/闸门拒绝不阻断其余源（AGENTS.md §5）；拒绝原因已入 Broker DENIED trace
      console.warn(`[companies_house_registry] discover failed: ${String(err).slice(0, 150)}`);
      const observation = collector.finish([]);
      return {
        records: [],
        costCents: 0,
        lineage: buildDiscoveryCompanyResultLineage({
          providerKey: 'companies_house_registry',
          recordCount: 0,
          observations: [observation],
        }),
      };
    }

    const blocked = new Set((opts?.blockedDomains ?? []).map((d) => d.toLowerCase()));
    const now = new Date().toISOString();
    const dedup = new Map<string, ProviderCompanyRecord>();
    for (const company of companies) {
      const rec = mapCompanyHitToRecord(company, now);
      if (!rec) continue;
      if (rec.domain && blocked.has(rec.domain)) continue;
      const key = companyIdentity({
        name: rec.name,
        domain: rec.domain,
        country: rec.country,
        identifier: rec.identifier, // 注册号消歧（无域名时按 id 归一，防同名误并）
      }).dedupeKey;
      if (!dedup.has(key)) dedup.set(key, rec); // 先到优先
    }
    const records = [...dedup.values()];
    const observation = collector.finish(records.map((_, index) => index));
    const lineage = buildDiscoveryCompanyResultLineage({
      providerKey: 'companies_house_registry',
      recordCount: records.length,
      observations: [observation],
    });
    return { records, costCents: 0, ...(lineage ? { lineage } : {}) };
  }

  private async discoverByPhrase(
    broker: ExecutionBroker, query: CompanyDiscoveryQuery, ctx: ExecutionContext, opts?: DiscoveryOptions,
  ): Promise<DiscoveryResult> {
    const phrases = readRegistrySearchPhrases(query);
    const limit = Math.min(Math.max(query.limit ?? RESULT_CAP, 1), RESULT_CAP);
    const remaining = registryTimeRemaining(COMPANIES_HOUSE_REGISTRY_QUERY_TIMEOUT_MS, opts);
    ctx.signal?.throwIfAborted();
    if (!phrases.length || remaining <= 0) return this.emptyLineage();
    const deadline = AbortSignal.timeout(remaining);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
    const companies = new Map<string, RegistrySearchCandidate>();
    for (const [index, phrase] of phrases.entries()) {
      ctx.signal?.throwIfAborted();
      if (deadline.aborted) break;
      try {
        const res = await broker.invoke<CompaniesHouseInput, CompaniesHouseOutput>(
          'companies_house.search', { op: 'search', query: phrase, limit, boundedRegistryDiscovery: true },
          { ...ctx, purpose: 'discovery', signal },
        );
        for (const [rank, company] of (res.data.companies ?? []).entries()) {
          if (companies.size >= limit) break;
          const companyNumber = company.companyNumber.trim().toUpperCase();
          if (!/^[A-Z0-9]{1,12}$/u.test(companyNumber) || !company.title.trim() || inactiveRegistryStatus(company.companyStatus)) continue;
          if (!companies.has(companyNumber)) companies.set(companyNumber, {
            company, companyNumber, requestOrdinal: index + 1, requestRank: rank + 1,
          });
        }
      } catch (error) {
        ctx.signal?.throwIfAborted();
        if (isExecutionControlError(error) || isDiscoveryCompanyLineageInvalid(error)) throw error;
        if (deadline.aborted || error instanceof ToolPolicyDenied) break;
        console.warn('[companies_house_registry] company phrase search failed');
      }
    }
    const candidates = [...companies.values()];
    const profiles = registrySicFilterApplies(query, opts?.sellerIndustryCode)
      ? await assessRegistryProfiles(broker, ctx, opts, candidates)
      : candidates.map((): ProfileAssessment => ({ status: 'REGISTRY_SIC_NOT_APPLICABLE', sicCodes: [] }));
    ctx.signal?.throwIfAborted();
    const records: ProviderCompanyRecord[] = [];
    const items: DiscoveryProviderResultItem[] = [];
    const now = new Date().toISOString();
    for (const [index, candidate] of candidates.entries()) {
      const assessment = profiles[index]!;
      const record = assessment.status === 'REGISTRY_SIC_IRRELEVANT' ? null
        : mapCompanyHitToRecord(candidate.company, now, assessment.sicCodes, assessment.previousNames, assessment.profile);
      if (opts?.captureProviderResults) items.push({
        requestOrdinal: candidate.requestOrdinal, requestRank: candidate.requestRank,
        name: candidate.company.title, country: GB,
        registryProfile: { companyNumber: candidate.companyNumber, status: assessment.status, sicCodes: assessment.sicCodes },
        ...(record ? { recordIndex: records.length } : {}),
        ...(assessment.status === 'REGISTRY_SIC_IRRELEVANT' ? { ruleCode: assessment.status } : {}),
      });
      if (record) records.push(record);
    }
    // The workspace execution path settles the query as a whole and does not produce per-wire receipts.
    return { records, costCents: 0,
      ...(opts?.captureProviderResults ? { resultCapture: { stage: 'REGISTRY_SIC_REVIEW', items } } : {}) };
  }
}

function registryTimeRemaining(maxMs: number, opts?: DiscoveryOptions): number {
  return Math.floor(Math.min(maxMs, opts?.remainingQueryMs?.() ?? maxMs));
}

async function assessRegistryProfiles(
  broker: ExecutionBroker, ctx: ExecutionContext, opts: DiscoveryOptions | undefined,
  candidates: readonly RegistrySearchCandidate[],
): Promise<ProfileAssessment[]> {
  const remaining = registryTimeRemaining(COMPANIES_HOUSE_REGISTRY_PROFILE_WINDOW_MS, opts);
  if (remaining <= 0) return candidates.map(() => ({ status: 'REGISTRY_PROFILE_WINDOW_EXPIRED', sicCodes: [] }));
  const stop = new AbortController();
  const signal = AbortSignal.any([AbortSignal.timeout(remaining), stop.signal, ...(ctx.signal ? [ctx.signal] : [])]);
  const results: ProfileAssessment[] = [];
  let next = 0;
  const worker = async () => {
    for (let index = next++; index < candidates.length; index = next++) {
      ctx.signal?.throwIfAborted();
      results[index] = await assessRegistryCompany(broker, ctx, signal, opts?.reserveRegistryProfile, candidates[index]!.companyNumber);
    }
  };
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(candidates.length, COMPANIES_HOUSE_REGISTRY_PROFILE_CONCURRENCY) }, () =>
      worker().catch((error: unknown) => {
        stop.abort(error);
        throw error;
      })),
  );
  if (settled.some((result) => result.status === 'rejected')) throw stop.signal.reason;
  return results;
}

async function assessRegistryCompany(
  broker: ExecutionBroker, ctx: ExecutionContext, signal: AbortSignal,
  reserve: DiscoveryOptions['reserveRegistryProfile'], companyNumber: string,
): Promise<ProfileAssessment> {
  if (signal.aborted) return { status: 'REGISTRY_PROFILE_WINDOW_EXPIRED', sicCodes: [] };
  if (!isCompaniesHouseCompanyNumber(companyNumber)) return { status: 'REGISTRY_PROFILE_NUMBER_UNSUPPORTED', sicCodes: [] };
  const reserved = await reserve?.(companyNumber);
  if (reserved !== 'reserved') {
    const status = reserved === 'limit' ? 'REGISTRY_PROFILE_RUN_LIMIT'
      : reserved === 'duplicate' ? 'REGISTRY_PROFILE_ALREADY_ATTEMPTED' : 'REGISTRY_PROFILE_NOT_RESERVED';
    return { status, sicCodes: [] };
  }
  if (signal.aborted) return { status: 'REGISTRY_PROFILE_WINDOW_EXPIRED', sicCodes: [] };
  try {
    const result = await broker.invoke<CompaniesHouseInput, CompaniesHouseOutput>(
      'companies_house.search', { op: 'profile', companyNumber, boundedRegistryDiscovery: true },
      { ...ctx, purpose: 'discovery', signal },
    );
    const profile = result.data.profile;
    if (profile?.companyNumber !== companyNumber) return { status: 'REGISTRY_PROFILE_FAILED', sicCodes: [] };
    const sicCodes = [...new Set(profile.sicCodes)].sort();
    const previousNames = profile.previousNames.length ? profile.previousNames : undefined;
    if (!sicCodes.length) return { status: 'REGISTRY_SIC_MISSING', sicCodes, ...(previousNames ? { previousNames } : {}), profile };
    if (new Set(sicCodes.map((code) => code.slice(0, 2))).size > 1) return { status: 'REGISTRY_SIC_MIXED', sicCodes, ...(previousNames ? { previousNames } : {}), profile };
    return { status: hasUnrelatedRegistrySic(sicCodes) ? 'REGISTRY_SIC_IRRELEVANT' : 'REGISTRY_SIC_KEPT', sicCodes, ...(previousNames ? { previousNames } : {}), profile };
  } catch (error) {
    ctx.signal?.throwIfAborted();
    if (isExecutionControlError(error) || isDiscoveryCompanyLineageInvalid(error)) throw error;
    const timedOut = signal.aborted || (error instanceof DOMException && error.name === 'TimeoutError');
    return { status: timedOut ? 'REGISTRY_PROFILE_TIMEOUT' : 'REGISTRY_PROFILE_FAILED', sicCodes: [] };
  }
}

/**
 * 一条 CH 搜索命中 → ProviderCompanyRecord（🟢 公司事实，OGL 署名；绝不含 officers/个人字段）。
 * 缺注册号或名称 → null（主键缺失，不臆造）。
 */
export function mapCompanyHitToRecord(
  company: ChCompanyHit,
  now: string,
  sicCodes: readonly string[] = [],
  previousNames: readonly string[] = [],
  profile?: ChCompanyProfile,
): ProviderCompanyRecord | null {
  const name = company.title.trim();
  const companyNumber = company.companyNumber.trim().toUpperCase();
  if (!name || !companyNumber) return null;
  const status = company.companyStatus?.trim() || undefined;
  if (inactiveRegistryStatus(status)) return null;
  const overdue =
    profile?.accountsOverdue &&
    !!profile.accountsNextDue &&
    (Date.parse(now) || Date.now()) - Date.parse(profile.accountsNextDue) >= 365 * 86_400_000;
  const hasExtendedProfile = Boolean(
    sicCodes.length ||
      profile?.incorporationDate ||
      profile?.registeredAddress ||
      profile?.lastAccountsType ||
      profile?.accountsNextDue,
  );
  return {
    externalId: `companies_house_registry:${companyNumber}`,
    name,
    country: GB,
    identifier: {
      // GB 注册号在英辖区内唯一：scheme 固定 ch-company-number（辖区即 GB，无异辖区同名空间）。
      scheme: ID_SCHEME,
      value: companyNumber,
    },
    license: COMPANIES_HOUSE_LICENSE, // OGL v3.0：© Crown copyright，署名义务（ADR §合规）
    attributes: {
      ch_registry: {
        company_number: companyNumber,
        ...(status ? { company_status: status } : {}),
        ...(sicCodes.length ? { sic_codes: sicCodes } : {}),
        ...(previousNames.length ? { previous_names: previousNames } : {}),
        ...(profile?.incorporationDate ? { incorporation_date: profile.incorporationDate } : {}),
        ...(profile?.lastAccountsType ? { last_accounts_type: profile.lastAccountsType } : {}),
        ...(profile?.accountsNextDue ? { accounts_next_due: profile.accountsNextDue } : {}),
        ...(profile ? { long_overdue_accounts: Boolean(overdue) } : {}),
        ...(profile?.registeredAddress ? { registered_address: profile.registeredAddress } : {}),
        attribution: COMPANIES_HOUSE_ATTRIBUTION,
      },
    },
    provenance: {
      // 来源锚定到查询无关的受治理 API 端点（raw-source provenance 只收无 query 的 https）。
      sourceUrl: CH_COMPANY_SEARCH_URL,
      fetchedAt: now,
      contentHash: createHash('sha256')
        .update(`companies_house_registry:${companyNumber}:${name}`)
        .update(
          hasExtendedProfile
            ? JSON.stringify([
                status,
                sicCodes,
                profile?.incorporationDate,
                profile?.registeredAddress,
                profile?.lastAccountsType,
              ])
            : '',
        )
        .digest('hex'),
      parserVersion: hasExtendedProfile ? 'companies_house_registry/v2' : PARSER_VERSION,
    },
  };
}

/** 检索词：keywords 优先，其次 industry/sub_industry/product；剥离非目标语言的词，限量。 */
export function readQueryText(query: Pick<CompanyDiscoveryQuery, 'keywords' | 'filters'>): string {
  const f = query.filters ?? {};
  const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)]);
  const language = searchLanguageFor(query);
  const terms = searchableTerms(
    [...(query.keywords ?? []), ...arr(f.industry), ...arr(f.sub_industry), ...arr(f.product)],
    language,
  )
    .map((term) => term.trim())
    .filter((term, index, list) => term.length > 0 && list.indexOf(term) === index)
    .slice(0, 4);
  return terms.join(' ').slice(0, 200);
}
