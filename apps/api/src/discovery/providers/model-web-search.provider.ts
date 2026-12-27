import { resolveSearchMarkets, searchMarketContextEnabled, searchMarketCountryName, type SearchMarket } from '../search-localization';
import { anchorProductSearch, hasProductTerm, productCategorySearchTerms, supplementarySearchAnchors } from '../product-intent';
import { createHash } from 'node:crypto';
import { getTask } from '../../ai-tasks/task-registry';
import type { ModelGateway } from '../../model-gateway/model-gateway';
import {
  withUntrustedWebContentGuard,
  wrapUntrustedWebContent,
} from '../../model-gateway/untrusted-content';
import type { AiContext, ChatResponse, GenerateChatWithToolsInput } from '../../model-gateway/types';
import { definiteModelFailureCode } from '../../model-gateway/definite-model-failure';
import { resolveCrossChannelFallbackModels } from '../../model-gateway/model-fallback';
import { currentDiscoveryV3OperationScope } from '../../durable-results/discovery-v3-operation-scope';
import { executeStructuredTaskWithRuntime } from '../../model-runtime/structured-task-runtime-bridge';
import type { RuntimeTelemetry } from '../../model-runtime/types';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import {
  runModelWebSearch,
  type ModelWebSearchCandidate,
  type ModelWebSearchTurn,
  type SearchEvidence,
  type SearchPageEvidence,
  type SearchRegistryEvidence,
  type WebSearchToolHit,
} from '../model-web-search/model-web-search';
import { sourceDomainBlocklist } from '../source-policy-domain';
import { normalizeDomain } from '../identity';
import { resolveCompanyJurisdiction } from '../jurisdiction-resolver';
import { hasObfuscatedEmail, isContactFreeText, isStableSafeHttpsUrl } from '../raw-source-provider-normalizer';
import { settledModelFailureReason } from '../settled-model-failure';
import {
  DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
  buildDiscoveryCompanyResultLineage,
  createDiscoveryCompanyReceiptCollector,
  isDiscoveryCompanyLineageInvalid,
} from '../company-discovery-lineage';
import {
  CompanyDiscoveryAdapter,
  CompanyDiscoveryQuery,
  DiscoveryOptions,
  DiscoveryResult,
  ExecutionContext,
  PLATFORM_WORKSPACE,
  ProviderCompanyRecord,
  SourceClass,
} from '../provider-contract';
import type { SearxngSearchOutput } from '../../tools/builtin-tools';
import { SearxngLookupUnavailable } from '../../adapters/searxng';
import type { SearchProviderOutput } from '../../tools/search-provider-tools';
import type { CompaniesHouseInput, CompaniesHouseOutput } from '../../tools/source-tools';
import { COMPANIES_HOUSE_LICENSE } from '../../adapters/companies-house';
import { durablePageText, isPersonProfileUrl } from '../../tools/durable-text';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import {
  resolveBraveSearchApiKey,
  resolveExaApiKey,
  resolveSerperApiKey,
} from '../../adapters/search-providers';

const PROVIDER_KEY = 'model_web_search' as const;
/** 结构确认任务的契约字面量（execution-authority 策略要求 getTask 用字面量或同文件单一声明常量）。 */
const SEARCH_TASK = 'discovery.web_search_candidates';
const LINEAGE_RESULT_SCHEMA = 'discovery-web-search-candidates/v1';
/** 可注册域名形态（与工具环 parseModelWebSearchAnswer 的域名校验一致）。 */
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63})$/u;
const UK_REGISTRATION_NUMBER = /\b(?:company\s+(?:(?:registration|reg\.?)\s+)?|registered\s+company\s+|registered\s+in\s+(?:England(?:\s+and\s+Wales)?|Wales|Scotland|Northern Ireland)\s+)(?:number|no\.?)\s*[:#]?\s*(\d{8}|[A-Z]{2}\d{6})\b/giu;

function querySignal(signal: AbortSignal | undefined, remaining: number | undefined): AbortSignal | undefined {
  signal?.throwIfAborted();
  if (remaining === undefined || !Number.isFinite(remaining)) return signal;
  if (remaining <= 0) throw new DOMException('Model web search query time limit reached', 'TimeoutError');
  const deadline = AbortSignal.timeout(Math.min(Math.ceil(remaining), 2_147_483_647));
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

async function optionalEvidence<T>(signal: AbortSignal | undefined, read: () => Promise<T | null>): Promise<T | null> {
  signal?.throwIfAborted();
  try {
    const result = await read();
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    const refusedSource = error instanceof ToolPolicyDenied &&
      (error.reason === 'ROBOTS_DISALLOWED' || error.reason === 'PUBLIC_PAGE_DENIED');
    if (!refusedSource && isExecutionControlError(error)) throw error;
    return null;
  }
}

function describeModelSearchMarkets(markets: readonly SearchMarket[]): string[] {
  return markets.length ? [
    `按各市场当地语言写检索词：${markets.map(market => market.locale).join('、')}。每次 web_search 在 country 字段填写该条检索针对的国家代码。`,
  ] : [];
}

function marketForModelSearch(
  query: string,
  markets: readonly SearchMarket[],
  localization?: { country?: string; language?: string },
): SearchMarket | undefined {
  if (markets.length <= 1) return markets[0];
  const chosen = markets.find(market => market.countryISO2 === localization?.country);
  if (chosen) return chosen;

  const named = markets.filter(market => {
    const name = searchMarketCountryName(market);
    return name && hasProductTerm(query, market.countryISO2 === 'GB' ? [name, 'UK'] : [name]);
  });
  if (named.length === 1) return named[0];

  const language = localization?.language;
  const matchingLocale = markets.find(market => market.locale.toLowerCase() === language);
  if (matchingLocale) return matchingLocale;
  const sameLanguage = markets.filter(market => market.language === language);
  return sameLanguage.length === 1 ? sameLanguage[0] : undefined;
}

/**
 * 模型驱动的联网搜索 provider（获客通路 A 第三步；WEB-1）。
 *
 * 两段式：
 *  1. 探索环 `runModelWebSearch`：GPT 规划检索词，经受治理工具执行搜索和取证；
 *  2. 结构确认 `discovery.web_search_candidates`（generateStructured + 持久投影）：
 *     以检索证据为唯一材料，由模型给出最终候选——这一步的 durable 回执就是本
 *     provider 的公司血缘（producerId=任务 id，schema discovery-web-search-candidates/v1）。
 *     探索环的搜索回执只是辅助回执（auxiliary），不进入公司血缘。
 *
 * 证据落地：最终候选必须能在实际检索结果里按主机名找到出处，否则丢弃（绝不接受
 * 模型凭空给出的域名）。记录按域名去重，blockedDomains 生效。
 *
 * 两个开关（关闭即回滚）：
 *  - `MODEL_WEB_SEARCH_PROVIDER=on`（默认 off）：provider 是否参与 discovery 路由；
 *  - `MODEL_WEB_SEARCH_EXECUTOR=searxng|serper|brave|exa|auto`（默认 searxng）：检索执行器。
 *
 * 不变量：无 gateway/broker 时 fail-safe 返回空（绝不绕过 ToolBroker 出网）；
 * 执行控制错误（预算/取消）照常穿透，不吞；血缘无法证明即不返回血缘（执行面 fail-closed）。
 */
export class ModelWebSearchDiscoveryProvider implements CompanyDiscoveryAdapter {
  readonly key = PROVIDER_KEY;
  readonly classes: SourceClass[] = ['public_intelligence'];
  readonly companyResultLineage = DISCOVERY_COMPANY_RESULT_LINEAGE_V1;

  constructor(
    private readonly deps: {
      gateway?: ModelGateway;
      broker?: ExecutionBroker;
      runtimeTelemetry?: RuntimeTelemetry;
      env?: NodeJS.ProcessEnv;
    },
  ) {}

  private get env(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }

  private enabled(): boolean {
    return (this.env.MODEL_WEB_SEARCH_PROVIDER ?? '').trim() === 'on';
  }

  private executor(): 'searxng' | 'serper' | 'brave' | 'exa' {
    const configured = (this.env.MODEL_WEB_SEARCH_EXECUTOR ?? '').trim().toLowerCase();
    if (
      configured === 'serper' ||
      configured === 'brave' ||
      configured === 'exa'
    ) {
      return configured;
    }
    if (configured === 'auto') {
      if (resolveSerperApiKey(this.env)) return 'serper';
      if (resolveBraveSearchApiKey(this.env)) return 'brave';
      if (resolveExaApiKey(this.env)) return 'exa';
    }
    return 'searxng';
  }

  private async searchTurn(
    gateway: ModelGateway,
    request: GenerateChatWithToolsInput,
    context: AiContext,
    route: { readonly models: readonly string[]; index: number },
  ): Promise<ChatResponse> {
    for (;;) {
      request.signal?.throwIfAborted();
      const model = route.models[route.index]!;
      try {
        const result = await gateway.generateChatWithTools({ ...request, model }, {
          ...context, promptTrace: { ...context.promptTrace, fallbackIndex: route.index },
        });
        return result.data;
      } catch (error) {
        request.signal?.throwIfAborted();
        if (!definiteModelFailureCode(error) || route.index + 1 >= route.models.length) throw error;
        route.index += 1;
      }
    }
  }

  private toolCtx(ctx: ExecutionContext): ToolContext {
    return { ...ctx, taskContractId: SEARCH_TASK, purpose: 'discovery' };
  }

  /**
   * 探索环的模型调用上下文：只带记账/抑制所需的字段，**不带** onDurableReceipt。
   * 探索轮次不是持久投影（无 durableResultSchema），若把父回执入口透传给网关，一旦
   * 网关为该 producer 结算出回执，它会以 auxiliary 身份进入执行事务——而
   * discovery.web_search_candidates 只能是公司血缘回执（分区互斥会拒绝）。
   */
  private modelCtx(ctx: ExecutionContext): {
    workspaceId: string;
    runId?: string;
    correlationId?: string;
    authorizeExternalAction?: () => Promise<boolean>;
  } {
    return {
      workspaceId: ctx.workspaceId,
      ...(ctx.runId ? { runId: ctx.runId } : {}),
      ...(ctx.correlationId ? { correlationId: ctx.correlationId } : {}),
      ...(ctx.authorizeExternalAction
        ? { authorizeExternalAction: ctx.authorizeExternalAction }
        : {}),
    };
  }

  private emptyLineage(): DiscoveryResult {
    return {
      records: [],
      costCents: 0,
      lineage: buildDiscoveryCompanyResultLineage({
        providerKey: PROVIDER_KEY,
        recordCount: 0,
        observations: [],
      }),
    };
  }

  private searcher(
    ctx: ExecutionContext, invoke: ExecutionBroker['invoke'],
  ): (q: string, market?: SearchMarket) => Promise<readonly WebSearchToolHit[]> {
    const mode = this.executor();
    if (mode === 'serper') {
      return async (q, market) => {
        const res = await invoke<{ query: string; market?: SearchMarket }, SearchProviderOutput>(
          'serper.search',
          { query: q, ...(market && { market }) },
          this.toolCtx(ctx),
        );
        const rows = Array.isArray(res.data?.results) ? res.data.results : [];
        return rows.filter((row) => typeof row?.url === 'string' && row.url.length > 0);
      };
    }
    if (mode === 'brave') {
      return async (q, market) => {
        const res = await invoke<{ query: string; market?: SearchMarket }, SearchProviderOutput>(
          'brave.search',
          { query: q, ...(market && { market }) },
          this.toolCtx(ctx),
        );
        const rows = Array.isArray(res.data?.results) ? res.data.results : [];
        return rows.filter((row) => typeof row?.url === 'string' && row.url.length > 0);
      };
    }
    if (mode === 'exa') {
      return async (q, market) => {
        const res = await invoke<{ mode: 'search'; query: string; market?: SearchMarket }, SearchProviderOutput>(
          'exa.search',
          { mode: 'search', query: q, ...(market && { market }) },
          this.toolCtx(ctx),
        );
        const rows = Array.isArray(res.data?.results) ? res.data.results : [];
        return rows.filter((row) => typeof row?.url === 'string' && row.url.length > 0);
      };
    }
    return async (q, market) => {
      const res = await invoke<{ q: string; market?: SearchMarket }, SearxngSearchOutput>(
        'searxng.search',
        { q, ...(market && { market }) },
        this.toolCtx(ctx),
      );
      return res.data.results.map((row) => ({ url: row.url, title: row.title }));
    };
  }

  private async readSearchSource(
    hit: WebSearchToolHit, ctx: ExecutionContext, ukRegistryAllowed: boolean, invoke: ExecutionBroker['invoke'],
  ): Promise<SearchPageEvidence | null> {
    const from = hostOf(hit.url);
    if (!from || isPersonProfileUrl(hit.url)) return null;
    const result = await invoke<{ url: string; maxChars: number; ukRegistrationEvidence?: true }, {
      url: string; text: string; contentHash: string;
    }>('crawl4ai.fetch', { url: hit.url, maxChars: 12_000, ...(ukRegistryAllowed ? { ukRegistrationEvidence: true } : {}) }, this.toolCtx(ctx));
    const page = result.data;
    if (
      !page?.text || !isStableSafeHttpsUrl(page.url) || !page.url.startsWith('https://') ||
      hostOf(page.url) !== from || isPersonProfileUrl(page.url)
    ) return null;

    const raw = durablePageText(page.text, 12_000);
    const ukRegistrationNumbers = [...new Set([...raw.matchAll(UK_REGISTRATION_NUMBER)]
      .map(match => match[1]!.toUpperCase()))].slice(0, 3);
    const excerpt = durablePageText(raw.split(/\r?\n/u).map(line => line.trim())
      .filter(line => line.length > 0 && isContactFreeText(line) && !hasObfuscatedEmail(line)).join('\n'), 1200);
    return excerpt || ukRegistrationNumbers.length
      ? { sourceUrl: page.url, excerpt, contentHash: page.contentHash, ukRegistrationNumbers,
        ...(result.provenance?.fetchedAt ? { fetchedAt: result.provenance.fetchedAt } : {}) }
      : null;
  }

  private async checkUkRegistry(
    companyNumber: string, ctx: ExecutionContext, invoke: ExecutionBroker['invoke'],
  ): Promise<SearchRegistryEvidence | null> {
    const { onDurableReceipt: _noAuxiliaryCompanyReceipt, ...toolContext } = this.toolCtx(ctx);
    const result = await invoke<CompaniesHouseInput, CompaniesHouseOutput>(
      'companies_house.search',
      { op: 'search', query: companyNumber, limit: 5, boundedRegistryDiscovery: true },
      toolContext,
    );
    const matches = result.data.companies?.filter(hit => hit.companyNumber === companyNumber);
    if (matches?.length !== 1) return null;
    const company = matches[0]!;
    return {
      sourceUrl: `https://find-and-update.company-information.service.gov.uk/company/${companyNumber}`,
      companyNumber,
      legalName: company.title,
      status: company.companyStatus,
      licence: COMPANIES_HOUSE_LICENSE,
      ...(result.provenance?.fetchedAt ? { fetchedAt: result.provenance.fetchedAt } : {}),
    };
  }

  private icpText(query: CompanyDiscoveryQuery): string {
    const parts: string[] = [...query.keywords];
    for (const key of ['industry', 'product', 'role', 'trade_side', 'region', 'country']) {
      const value = query.filters?.[key];
      if (typeof value === 'string' && value.trim()) parts.push(`${key}: ${value.trim()}`);
    }
    return parts.join('；') || 'B2B 潜在客户';
  }

  private marketHint(query: CompanyDiscoveryQuery): string | undefined {
    const country = query.filters?.country;
    return typeof country === 'string' && /^[A-Za-z]{2}$/u.test(country)
      ? country.toUpperCase()
      : undefined;
  }

  /**
   * 结构确认的输入：探索环的候选 + 实际检索结果的证据清单（域名 → URL/标题）。
   * 结构确认模型不能自己搜索，它的世界就是这个 prompt——证据必须原样带进来。
   */
  private confirmationPrompt(
    query: CompanyDiscoveryQuery,
    explored: readonly ModelWebSearchCandidate[],
    hits: readonly WebSearchToolHit[],
    verifiedSources: readonly SearchEvidence[],
    knownDomains: ReadonlySet<string>,
    isBlockedDomain: ReturnType<typeof sourceDomainBlocklist>,
  ): string {
    const market = this.marketHint(query);
    const freshExplored = explored.filter((c) => {
      const dom = normalizeDomain(c.domain);
      return !isBlockedDomain(dom) && (!dom || !knownDomains.has(dom));
    });
    const evidence = hits
      .filter((hit) => {
        if (!/^https:\/\//u.test(hit.url)) return false;
        const host = hostOf(hit.url);
        return !isBlockedDomain(host) && (!host || !knownDomains.has(host));
      })
      .slice(0, 120)
      .map((hit) => `- ${hit.url}${hit.title ? ` — ${hit.title.slice(0, 120)}` : ''}`)
      .join('\n');
    const knownList = [...knownDomains].slice(0, 80);
    return [
      `目标客户画像：${this.icpText(query)}`,
      market ? `目标市场：${market}` : '',
      knownList.length > 0
        ? `前序来源已接收域名（请勿重复输出）：${knownList.join(', ')}${knownDomains.size > knownList.length ? ' 等' : ''}`
        : '',
      '',
      '探索阶段候选（仅供参考，逐条核对后决定去留，保留 query 字段）：',
      JSON.stringify(
        freshExplored.map((c) => ({
          companyName: c.companyName,
          domain: c.domain,
          countryCode: c.countryCode,
          evidenceUrls: c.evidenceUrls.filter((url) => !isBlockedDomain(hostOf(url))),
          query: c.query,
        })),
      ).slice(0, 10_000),
      '',
      '实际检索结果证据（只允许报告出现在这里、或出现在探索候选证据里的公司）：',
      wrapUntrustedWebContent('web-search-hits', evidence),
      ...(verifiedSources.length > 0 ? [
        '另附实际读取的官网原文与登记结果。只将结果归给证据相符的同一法人。',
        wrapUntrustedWebContent('web-search-verified-sources', JSON.stringify({
          pages: verifiedSources.filter(source => 'excerpt' in source).slice(0, 3),
          registry: verifiedSources.filter(source => 'companyNumber' in source).slice(0, 3),
        })),
      ] : []),
      '',
      '只输出满足任务契约的 JSON；无法从上述证据确认或已在前序来源中存在的公司直接略过。',
    ]
      .filter((line) => line !== '')
      .join('\n');
  }

  async discoverCompanies(
    query: CompanyDiscoveryQuery,
    context: ExecutionContext,
    opts?: DiscoveryOptions,
  ): Promise<DiscoveryResult> {
    if (!this.enabled() || !this.deps.gateway || !this.deps.broker) {
      return this.emptyLineage();
    }
    // Native V3 lacks a replay projection for exploratory Chat turns.
    if (currentDiscoveryV3OperationScope(context)) return this.emptyLineage();
    const signal = querySignal(context.signal, opts?.remainingQueryMs?.());
    const ctx = { ...context, ...(signal ? { signal } : {}) };
    const gateway = this.deps.gateway;
    const contract = getTask(SEARCH_TASK);
    if (!contract?.model) return this.emptyLineage();
    const route = {
      models: [contract.model, ...resolveCrossChannelFallbackModels(contract.model, SEARCH_TASK, this.env)],
      index: 0,
    };
    const evidenceAllowed = ctx.workspaceId !== PLATFORM_WORKSPACE && ctx.artifactSubject !== undefined;
    const maxCandidates = Math.min(50, Math.max(1, Math.trunc(query.limit ?? 20)));
    const isBlockedDomain = sourceDomainBlocklist(opts?.blockedDomains);
    const known = new Set<string>();
    for (const domain of opts?.knownDomains ?? []) {
      const normalized = normalizeDomain(domain);
      if (normalized) known.add(normalized);
    }
    for (const extId of opts?.knownExternalIds ?? []) {
      const stripped = extId.startsWith(`${PROVIDER_KEY}:`) ? extId.slice(PROVIDER_KEY.length + 1) : extId;
      const normalized = normalizeDomain(stripped);
      if (normalized) known.add(normalized);
    }

    // ── 1. 探索环：模型规划检索词，经 ToolBroker 执行搜索（回执为 auxiliary）──
    const hits: WebSearchToolHit[] = [];
    const anchors = supplementarySearchAnchors(query);
    const categories = productCategorySearchTerms(query);
    let explored: readonly ModelWebSearchCandidate[];
    let verifiedSources: readonly SearchEvidence[];
    const markets = searchMarketContextEnabled(this.env) ? resolveSearchMarkets(query) : [];
    const ukRegistryAllowed = evidenceAllowed && (markets.some(market => market.countryISO2 === 'GB') || this.marketHint(query) === 'GB');
    // Exploratory tool hits cannot attest a company. Only a confirmed stop needs
    // the charges already returned by this invocation's broker, never model spend.
    let returnedCostCents = 0;
    const broker = this.deps.broker;
    const invoke: ExecutionBroker['invoke'] = async <I, O>(tool: string, input: I, toolContext: ToolContext) => {
      const result = await broker.invoke<I, O>(tool, input, toolContext);
      if (Number.isSafeInteger(result.costCents) && result.costCents > 0) returnedCostCents += result.costCents;
      return result;
    };
    const searcher = this.searcher(ctx, invoke);
    const baseModelContext = this.modelCtx(ctx);
    const searchModelContext = markets.length
      ? { ...baseModelContext, promptTrace: { marketLocalized: true as const } } : baseModelContext;

    try {
      const loop = await runModelWebSearch(
        {
          generateChat: async (input): Promise<ModelWebSearchTurn> => {
            const data = await this.searchTurn(
              gateway,
              {
                task: input.task,
                messages: [...input.messages],
                tools: [...input.tools],
                maxTokens: contract.maxOutputTokens,
                ...(signal ? { signal } : {}),
                ...(input.toolChoice ? { toolChoice: input.toolChoice } : {}),
              },
              searchModelContext,
              route,
            );
            return {
              text: data.text,
              toolUses: data.toolUses.map((use) => ({
                id: use.id,
                name: use.name,
                input: use.input,
              })),
              stopReason: data.stopReason,
            };
          },
          search: async (q, localization) => {
            signal?.throwIfAborted();
            const search = anchorProductSearch(q, anchors).slice(0, 300);
            const market = marketForModelSearch(q, markets, localization);
            const rows = (await searcher(search, market))
              .filter((hit) => !isBlockedDomain(hostOf(hit.url)));
            hits.push(...rows);
            return rows;
          },
          ...(evidenceAllowed
            ? { readSource: (hit: WebSearchToolHit) => optionalEvidence(signal, () => this.readSearchSource(hit, ctx, ukRegistryAllowed, invoke)) }
            : {}),
          ...(ukRegistryAllowed
            ? { lookupRegistry: (number: string) => optionalEvidence(signal, () => this.checkUkRegistry(number, ctx, invoke)) }
            : {}),
        },
        {
          icp: [
            this.icpText(query),
            ...describeModelSearchMarkets(markets),
            ...(categories.length ? [
              `每条检索用一个短产品词和一种买家角色。第一组用常见品类加买家角色（品类：${categories.join('、')}），后续可按目标国次级地区、细分品类或授权经销词补充检索。`,
            ] : []),
          ].join('；'),
          ...(this.marketHint(query) ? { market: this.marketHint(query) } : {}),
          ...(markets.length ? { searchMarkets: markets.map(market => market.countryISO2) } : {}),
          maxCandidates,
          ...(known.size > 0 ? { knownDomains: [...known] } : {}),
        },
      );
      if (loop === null) {
        console.warn('[model_web_search] explore ended: MODEL_WEB_SEARCH_FINAL_ANSWER_MISSING');
        return this.emptyLineage();
      }
      explored = loop.candidates;
      verifiedSources = loop.evidence;
      console.log(
        `[model_web_search] explore: hits=${hits.length} candidates=${explored.length} known=${known.size}`,
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (isExecutionControlError(error)) {
        if (returnedCostCents > 0 && opts?.isEmployeeProtectionDenial?.(error)) {
          return { ...this.emptyLineage(), costCents: returnedCostCents };
        }
        throw error;
      }
      if (error instanceof SearxngLookupUnavailable) {
        console.warn(
          `[model_web_search] explore failed: searxng upstream unavailable (kind=${error.kind}, reason=${(error.upstreamReason ?? error.message).slice(0, 120)})`,
        );
        return this.emptyLineage();
      }
      // 探索失败、尚未发生血缘调用：诚实空结果 + 有效空血缘（单源失败不阻断其余源）。
      console.warn(`[model_web_search] explore failed: ${String(error).slice(0, 150)}`);
      return this.emptyLineage();
    }

    // ── 2. 结构确认：持久投影回执 = 本 provider 的公司血缘 ──
    const collector = createDiscoveryCompanyReceiptCollector({
      providerKey: PROVIDER_KEY,
      producerId: SEARCH_TASK,
      parentOnDurableReceipt: ctx.onDurableReceipt,
    });
    collector.markExpectedInvocation();
    let confirmed: readonly ModelWebSearchCandidate[];
    signal?.throwIfAborted();
    try {
      const result = await executeStructuredTaskWithRuntime<{
        candidates: ModelWebSearchCandidate[];
      }>(
        gateway,
        {
          task: SEARCH_TASK,
          prompt: this.confirmationPrompt(query, explored, hits, verifiedSources, known, isBlockedDomain),
          system: withUntrustedWebContentGuard(contract.description),
          model: route.models[route.index]!,
          ...(signal ? { signal } : {}),
          schema: contract.outputSchema ?? { required: ['candidates'] },
        },
        {
          ...ctx,
          durableResultSchema: LINEAGE_RESULT_SCHEMA,
          onDurableReceipt: collector.onDurableReceipt,
        },
        { telemetry: this.deps.runtimeTelemetry, initialFallbackIndex: route.index },
      );
      confirmed = Array.isArray(result.data?.candidates) ? result.data.candidates : [];
    } catch (error) {
      signal?.throwIfAborted();
      const settledReason = settledModelFailureReason(error);
      if (collector.isForwardingFailure(error) || isDiscoveryCompanyLineageInvalid(error)) throw error;
      let costCents = 0;
      if (settledReason === undefined && isExecutionControlError(error)) {
        if (!returnedCostCents || !opts?.isEmployeeProtectionDenial?.(error)) throw error;
        costCents = returnedCostCents;
      }
      // 网关已结算出不可用答案（无持久结果）：记 failed，血缘仍然有效（记录数为 0）。
      // 其余失败结果未知——finish([]) 后血缘为 undefined，执行面 fail-closed。
      if (settledReason !== undefined) collector.markInvocationFailed();
      console.warn(`[model_web_search] confirm failed: ${String(error).slice(0, 150)}`);
      const observation = collector.finish([]);
      return {
        records: [],
        costCents,
        lineage: buildDiscoveryCompanyResultLineage({
          providerKey: PROVIDER_KEY,
          recordCount: 0,
          observations: [observation],
        }),
      };
    }

    // ── 3. 证据落地：只保留能在检索结果中按主机名找到出处的候选 ──
    const hitUrlsByHost = new Map<string, string[]>();
    for (const hit of hits) {
      if (!/^https:\/\//u.test(hit.url)) continue;
      const host = hostOf(hit.url);
      if (!host) continue;
      const urls = hitUrlsByHost.get(host) ?? [];
      urls.push(hit.url);
      hitUrlsByHost.set(host, urls);
    }
    const groundEvidence = (domain: string): string[] => {
      const exactUrls: string[] = [];
      const subdomainUrls: string[] = [];
      const parentUrls: string[] = [];
      for (const [host, hostUrls] of hitUrlsByHost) {
        // raw-source 契约要求稳定 https URL（无 query/fragment/凭据）：带跟踪参数的
        // 搜索命中不能作为证据入库，先过滤再按主机名归属。
        const stable = hostUrls.filter(isStableSafeHttpsUrl);
        if (stable.length === 0) continue;
        if (host === domain) {
          exactUrls.push(...stable);
        } else if (host.endsWith(`.${domain}`)) {
          subdomainUrls.push(...stable);
        } else if (host.includes('.') && domain.endsWith(`.${host}`)) {
          // 反向包含只在一级/二级域名成立时允许：裸 TLD 主机（如 https://de/...）
          // 不能成为任意 .de 域名的证据。
          parentUrls.push(...stable);
        }
      }
      // 精确主域（含去除前导 www. 后的同域）永远排在首位，确保 provenance.sourceUrl
      // 主机与 record.domain 严格对齐，满足 PostgreSQL `raw_source_policy_binding_v3`。
      return [...new Set([...exactUrls, ...subdomainUrls, ...parentUrls])].slice(0, 3);
    };

    const now = new Date().toISOString();
    const records: ProviderCompanyRecord[] = [];
    const seen = new Set<string>();
    // 逐阶段丢弃计数（2026-11-11 run 7968cccd：confirm 有候选而入库 0，缺观测无法定位环节）。
    const dropped = { domain: 0, blockedOrSeen: 0, known: 0, name: 0, noEvidence: 0 };
    for (const candidate of confirmed) {
      if (records.length >= maxCandidates) break;
      const candidateDomain = normalizeDomain(candidate?.domain);
      // 结构输出只受长度约束，域名形态在这里再做一次落地校验（法域名 + 非空公司名）。
      if (!candidateDomain || !DOMAIN_RE.test(candidateDomain)) { dropped.domain += 1; continue; }
      if (known.has(candidateDomain)) { dropped.known += 1; continue; }
      if (seen.has(candidateDomain) || isBlockedDomain(candidateDomain)) { dropped.blockedOrSeen += 1; continue; }
      const name = typeof candidate.companyName === 'string' ? candidate.companyName.trim() : '';
      if (!name) { dropped.name += 1; continue; }
      const evidenceUrls = groundEvidence(candidateDomain);
      if (evidenceUrls.length === 0) { dropped.noEvidence += 1; continue; } // 未在检索结果出现 → 不臆造
      // Align emitted record.domain with stripWww(host(provenance.sourceUrl)) so every
      // grounded record binds `public_web:company_site` identically in TS and PostgreSQL.
      const primaryHost = hostOf(evidenceUrls[0]);
      if (!primaryHost || !DOMAIN_RE.test(primaryHost)) { dropped.noEvidence += 1; continue; }
      const domain = primaryHost;
      if (known.has(domain)) { dropped.known += 1; continue; }
      if (seen.has(domain) || isBlockedDomain(domain)) { dropped.blockedOrSeen += 1; continue; }
      seen.add(domain);
      seen.add(candidateDomain);
      const country =
        (typeof candidate.countryCode === 'string' && /^[A-Z]{2}$/u.test(candidate.countryCode)
          ? candidate.countryCode
          : undefined) ?? resolveCompanyJurisdiction({ name, domain })?.iso;
      records.push({
        externalId: `${PROVIDER_KEY}:${domain}`,
        name: name.slice(0, 500),
        domain,
        ...(country ? { country } : {}),
        attributes: {
          evidenceUrls,
          searchQuery: candidate.query ?? null,
          discoveredBy: PROVIDER_KEY,
          searchExecutor: this.executor(),
        },
        provenance: {
          sourceUrl: evidenceUrls[0],
          fetchedAt: now,
          contentHash: createHash('sha256')
            .update(`${PROVIDER_KEY}:${domain}:${evidenceUrls.join(',')}`)
            .digest('hex'),
          parserVersion: 'model-web-search/v1',
        },
      });
    }

    console.log(
      `[model_web_search] landing: confirmed=${confirmed.length} kept=${records.length} dropped=${JSON.stringify(dropped)}`,
    );
    const observation = collector.finish(records.map((_, index) => index));
    const lineage = buildDiscoveryCompanyResultLineage({
      providerKey: PROVIDER_KEY,
      recordCount: records.length,
      observations: [observation],
    });
    return { records, costCents: 0, ...(lineage ? { lineage } : {}) };
  }
}

function hostOf(url: string): string | undefined {
  try {
    return normalizeDomain(new URL(url).hostname) ?? undefined;
  } catch {
    return undefined;
  }
}
