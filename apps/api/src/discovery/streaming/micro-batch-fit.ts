import { readingPairs } from './sales-reading-context';
import { offerGuidance, offerHints } from './offer-context';
import { prefilterCompany, type PrefilterCompany } from '../run2/quick-scan';
import { RELATIONSHIP_ROLES, needsRelationshipReview, verifiedBuyerProof, verifiedBuyerProofFor } from '../buyer-verification';
import { FOUR_GATE_VERIFY_VERSION, toGateVerificationRecord, verifyFourGateConsistency } from '../judgment/gate-consistency';
import { evidenceBlocksEnabled, formatPageEvidence, PAGE_EVIDENCE_PARSER_VERSION } from '../../adapters/page-evidence-blocks';
import {
  STREAMING_L1_BUYER_REVIEW_MS, STREAMING_L1_QUICK_PRIMARY_MS,
  STREAMING_L1_STRONG_PRIMARY_MS, STREAMING_L1_STRONG_TOTAL_MS,
} from '../../execution-limits/streaming-l1-limits';
import { withFetchDeadline, WebsiteDeadline } from './fetch-deadline';
import { StreamingQuickJudgeQueue } from './streaming-quick-judge-queue';
import { admittedCitations, citationOnPage, salesExcerpt, enforceFitProductSubtype, fitProductTerms, hasDistributorCatalogue, qualificationProductTerms, relevantSalesEvidence, tenantSalesStatements,
  type FitCitation, type SalesSearchOutcome } from './fit-evidence';
import { currentSalesObservation, salesPageHash, type WebsiteSalesEvidence } from '../../shared-facts/website-sales-evidence';
import type { EvidenceLimit } from './domain-resolver';
import { scrubModelInputText } from './objective-company-extractor';
import { createHash } from 'node:crypto';
import { TenantConcurrencySemaphore } from '../../runtime/tenant-concurrency-semaphore';
import { hasProductTerm, readProductIntent } from '../product-intent';
import { companyWebsiteSource } from '../website-profile/company-overview';
import { inferredBuyerCountry, marketCountry, targetCountryCodes, type BuyerCountryEvidence,
  type CompanyLocationEvidence } from './qualification-evidence';
import { channelMismatch, channelWeak, reconcileBuyerReview, hasOwnBrandSignal, INSTALLATION_REVIEW_ROLES, isCompanyBrand, riskyChannelRole, statesOwnBrandOnly,
  supportsIndependentTargetSale, supportsTargetSale, targetsDistributors, type BuyerSourceEvidence } from './buyer-qualification';
import { installationChannelEnabled } from '../buyer-segments';
import { getTask } from '../../ai-tasks/task-registry';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import type { ModelGateway } from '../../model-gateway/model-gateway';
import {
  withUntrustedWebContentGuard,
  wrapUntrustedWebContent,
} from '../../model-gateway/untrusted-content';
import { executeStructuredTaskWithRuntime } from '../../model-runtime/structured-task-runtime-bridge';
import type { RuntimeTelemetry } from '../../model-runtime/types';
import {
  buildFitV3RubricBlock,
  evaluateDefaultChinesePeerExclusion,
  FIT_V3_RUBRIC_VERSION,
  hasPeerDomainExclusion,
  judgeCompanyFitV3,
  type FitV3CompanyEvidence,
  type FitV3IcpContext,
  type FitV3Result,
  formatSalesProofText, salesInputForCache,
} from './fit-v3';
import {
  canonicalizeForHash,
  classifyProfileSummaryRichness,
  computeIcpVersionHash,
  type FitIcpCache,
} from './fit-icp-cache';
import type { ObjectiveCompanyProfile } from './shared-pool-recall.port';
import { createBuyerSourceReview, type ReadBuyerSource } from './buyer-source-review';

/**
 * Micro-Batched High-Speed Streaming AI Fit + Borderline Escalation + ICP-Version Cache (Wave 2 Track B).
 *
 * Pipeline:
 * 1. Deterministic Layer-1 peer-domain veto (0 LLM cost).
 * 2. ICP-versioned cache lookup keyed by `(workspaceId, icpVersionHash, domainOrEntityKey, factVersionHash)`.
 * 3. Cache misses are grouped into compact micro-batches (default batch size 10, bounded concurrency 2-6)
 *    dispatched to fast tier (`discovery.quick_judge` / `deepseek-flash`) with a strictly byte-identical
 *    system prompt + ICP rubric prefix so provider Prompt Caching hits across all batches.
 * 4. Escalate prospective matches, borderline candidates and possible mixed-role manufacturers.
 */

const salesConfirmationSlots = new TenantConcurrencySemaphore({
  name: 'streaming_l1_sales_confirmation', perTenantLimit: 4, globalLimit: 4, acquireTimeoutMs: 0,
});

const strongReviewSlots = new TenantConcurrencySemaphore({
  name: 'streaming_l1_strong_review', perTenantLimit: 3, globalLimit: 3, acquireTimeoutMs: 0,
});

export const DEFAULT_MICRO_BATCH_SIZE = 10;
export const MIN_MICRO_BATCH_CONCURRENCY = 2;
export const MAX_MICRO_BATCH_CONCURRENCY = 6;
export const DEFAULT_BORDERLINE_MIN_SCORE = 45;
export const DEFAULT_BORDERLINE_MAX_SCORE = 74;

export interface MicroBatchFitCandidate {
  /** Local rule inputs only. Never serialize a canonical company's full attributes into a model request. */
  readonly ruleCompany?: PrefilterCompany;
  readonly companyId: string;
  readonly profile: ObjectiveCompanyProfile;
  readonly rawEvidence?: FitV3CompanyEvidence;
  readonly basis?: 'current_page' | 'shared_profile';
  readonly page?: Pick<WebsiteSalesEvidence, 'url' | 'pageHash' | 'observedAt'>;
  readonly hotHomepage?: readonly WebsiteSalesEvidence[];
  readonly currentEvidence?: readonly WebsiteSalesEvidence[];
  readonly historicalEvidence?: readonly WebsiteSalesEvidence[];
  readonly searchSales?: (usedUrls: readonly string[], productGap: boolean) => Promise<SalesSearchOutcome>;
  readonly confirmSalesPage?: (proof: Pick<WebsiteSalesEvidence, 'url' | 'pageHash'>) => Promise<boolean>;
  readonly identityConflict?: boolean;
  readonly evidenceLimit?: EvidenceLimit;
  readonly authorizeExternalAction?: () => Promise<boolean>;
  readonly locationEvidence?: readonly CompanyLocationEvidence[];
  readonly verifiedRegistryCountry?: string;
  readonly marketNeedsVerification?: true;
  readonly productSubtypeNeedsVerification?: true;
  readonly buyerCountryEvidence?: readonly BuyerCountryEvidence[];
  readonly verifyBuyerSource?: ReadBuyerSource;
  readonly reviewMarketAfterQuick?: boolean;
  readonly buyerSourceReview?: Pick<ReturnType<typeof createBuyerSourceReview>, 'finish' | 'completed'>;
  readonly remainingCompanyBudgetMs?: () => number;
  readonly buyerPage?: import('../website-profile/company-overview').CompanyOverviewPage;
  readonly checkWeakBranch?: boolean;
}

export type MicroBatchFitResolutionSource =
  | 'rule_veto'
  | 'cache'
  | 'fast_batch'
  | 'strong_escalated';

export interface MicroBatchFitCandidateResult {
  readonly companyId: string;
  readonly domain: string;
  readonly result: FitV3Result;
  readonly source: MicroBatchFitResolutionSource;
  readonly escalated: boolean;
  readonly icpVersionHash: string;
  readonly factVersionHash: string;
}

export interface MicroBatchFitMetrics {
  readonly total: number;
  readonly ruleVetoHits: number;
  readonly cacheHits: number;
  readonly fastBatchCalls: number;
  readonly fastResolved: number;
  readonly escalatedCount: number;
}

export interface RunMicroBatchFitInput {
  readonly gateway: ModelGateway;
  readonly runtimeTelemetry?: RuntimeTelemetry;
  readonly workspaceId: string;
  readonly runId: string;
  readonly icp: FitV3IcpContext;
  readonly candidates: readonly MicroBatchFitCandidate[];
  readonly authorizeCompanies?: (ids: readonly string[]) => Promise<boolean>;
  readonly signal?: AbortSignal;
  readonly cache?: FitIcpCache;
  readonly batchSize?: number;
  readonly concurrency?: number;
  readonly borderlineMinScore?: number;
  readonly borderlineMaxScore?: number;
  readonly escalateBorderline?: boolean;
  readonly fastModelOverride?: string;
  readonly streaming?: {
    readonly sequence: string;
    readonly quickQueue?: StreamingQuickJudgeQueue;
    readonly onTiming: (companyId: string, stage: 'quickPermit' | 'quick' | 'strong' | 'strongPermit', ms: number) => void;
    readonly onQuickVerdict?: (companyId: string, verdict: FitV3Result['verdict']) => Promise<void>;
    readonly onCompanyResolved: (result: MicroBatchFitCandidateResult, proofPage?: SalesSearchOutcome['page']) => void;
    readonly onCompanyFailed: (companyId: string, timedOut: boolean) => void;
  };
  readonly onBatchResolved?: (items: readonly MicroBatchFitCandidateResult[]) => Promise<void> | void;
}

export interface RunMicroBatchFitOutput {
  readonly icpVersionHash: string;
  readonly results: readonly MicroBatchFitCandidateResult[];
  readonly metrics: MicroBatchFitMetrics;
  readonly failedCompanyIds: readonly string[];
}

export interface FastBatchJudgmentItem {
  readonly primary_role?: (typeof RELATIONSHIP_ROLES)[number];
  readonly outsourcing_signal?: boolean;
  readonly index: number;
  readonly verdict: string;
  readonly score: number;
  readonly industry_track_pass: boolean;
  readonly buyer_role_pass: boolean;
  readonly role_status: 'pass' | 'fail' | 'unclear';
  readonly business_model_status: 'pass' | 'fail' | 'unclear';
  readonly peer_exclusion_hit: boolean;
  readonly reason: string;
}

interface FastBatchModelOutput {
  readonly judgments: readonly FastBatchJudgmentItem[];
}

function buildCanonicalIcpForPrompt(icp: FitV3IcpContext): FitV3IcpContext {
  return {
    name: icp.name.trim(),
    targetMarkets: canonicalizeForHash(icp.targetMarkets ?? []),
    exclusions: canonicalizeForHash(icp.exclusions ?? []),
    companyAttributes: canonicalizeForHash(icp.companyAttributes ?? {}),
  };
}

/**
 * Strictly prefix-stable system prompt for micro-batched fast-tier subjective ICP fit.
 * Byte-identical across every micro-batch and candidate for the same ICP, guaranteeing
 * OpenAI/DeepSeek automatic Prompt Caching hits on the system+rubric prefix.
 */
export function buildMicroBatchFitSystemPrompt(icp: FitV3IcpContext): string {
  const canonicalIcp = buildCanonicalIcpForPrompt(icp);
  const header = [
    `你是 B2B 买家资格高速微批量精判器（${FIT_V3_RUBRIC_VERSION}-micro-batch）。`,
    '你将收到同一租户 ICP 下的多份客观企业档案（最多 20 家，已去 PII）。请逐家严格按两层口径输出客观评分（0-100）、三项布尔硬门标志与 verdict（match | weak | uncertain | mismatch）。',
    '硬边界：',
    '- 绝不因买家档案未提及卖方细分技术参数而降判或判 mismatch；',
    // Same wording with or without the installation channel: installers reach the strong judge by escalation.
    '- 只有直接竞争且没有外购业务的目标产品制造商可标 peer_exclusion_hit。无关行业标 industry_track_pass=false。集团关系和零售身份按本次需求与实际采购证据判断。',
    '- 明确高质量买家给 match 且 score>=75；信息模糊/边界给 weak 或 uncertain 且 score 落在 45-74 供强模型复核；',
    '- role_status 与 business_model_status 分别填 pass / fail / unclear，只有明确反证才填 fail。仅品牌并列、宽泛行业词或缺少产品页不能确认买家；采购、配套和转售分别举证。快判只决定调查优先级。',
    '- primary_role 按本产品采购关系填写。制造商同时有外采、委托生产、集成或采购线索时 outsourcing_signal=true，交强判复核。未判明的角色填 unknown，不能仅因公司业务多元判负。',
    '- 每条输出必须携带精确对应的 index 与一句简明中文 reason。',
  ].join('\n');
  return withUntrustedWebContentGuard(`${header}\n\n${buildFitV3RubricBlock(canonicalIcp)}`);
}

/** Supply the short first-party sales statements omitted by a single trade-role label. */
function resaleEvidence(candidate: MicroBatchFitCandidate): string[] {
  const text = scrubModelInputText(candidate.rawEvidence?.visibleText ?? '');
  return text.split(/(?<=[.!?])\s+|\n+/u)
    .filter((sentence) => /\b(?:distribut(?:or|ion)|dealer|stockist|for sale|equipment supply|available (?:as|with)|optional accessory|sold separately|suppl(?:y|ies|ying)|sourced from|platinum partner)\b|授权经销|整机销售|配套销售|选配/iu.test(sentence))
    .slice(0, 3).map((sentence) => sentence.trim().slice(0, 300));
}

function citationsFor(candidate: MicroBatchFitCandidate): FitCitation[] {
  const pages = candidate.rawEvidence?.salesPages ?? [];
  const citations: FitCitation[] = [
    ...(candidate.currentEvidence ?? []).map(e => ({ ...e, source: 'current_page' as const })),
    ...(candidate.historicalEvidence ?? []).map(e => ({ ...e, source: 'historical_verified' as const })),
  ];
  return admittedCitations(citations, pages);
}

function fitCacheFactHash(candidate: MicroBatchFitCandidate, escalation: false | { minScore: number; maxScore: number }): string {
  // Cover all fast/strong inputs, including evidence outside the first sales statements.
  // A new fetch of identical content can restore eligibility after expiry. Reuse within the same freshness state.
  const raw = candidate.rawEvidence;
  const now = Date.now();
  const useBlocks = evidenceBlocksEnabled();
  const versioned = useBlocks && (raw?.pageEvidence || raw?.overviewPage?.pageEvidence ||
    raw?.salesPages?.some(page => page.pageEvidence));
  const proofPage = (page: NonNullable<typeof raw>['overviewPage']) => page && ({
    url: page.url, text: page.text, current: currentSalesObservation(page.fetchedAt, now),
    ...(useBlocks && page.pageEvidence ? { evidenceText: formatSalesProofText(page), context: readingPairs(page) } : {}),
  });
  return createHash('sha256').update(JSON.stringify(canonicalizeForHash({
    rubric: FIT_V3_RUBRIC_VERSION, relationshipCheck: 'activity-v62', evidenceBlocks: useBlocks, escalation,
    version: versioned ? PAGE_EVIDENCE_PARSER_VERSION : 'fit-evidence-v10', fact: candidate.profile.factVersionHash, domain: candidate.profile.domain,
    fast: buildMicroBatchFitUserPrompt([{ ...candidate, currentEvidence: [], historicalEvidence: [] }]),
    strong: raw && { ...raw, id: undefined,
    pageEvidence: useBlocks && raw.pageEvidence ? formatPageEvidence(raw.pageEvidence, 800, true) : undefined,
    overviewPage: proofPage(raw.overviewPage), salesPages: raw.salesPages?.map(proofPage),
    websiteProductFacts: raw.websiteProductFacts?.map(({ product, url }) => ({ product, url })) },
    page: candidate.page && [candidate.page.url, candidate.page.pageHash],
    basis: candidate.basis, identityConflict: Boolean(candidate.identityConflict), limit: candidate.evidenceLimit,
    registeredCountry: candidate.verifiedRegistryCountry,
    countries: candidate.buyerCountryEvidence, buyerPage: proofPage(candidate.buyerPage),
    marketNeedsVerification: candidate.marketNeedsVerification,
    productSubtypeNeedsVerification: candidate.productSubtypeNeedsVerification,
    locations: candidate.locationEvidence?.map(({ kind, country, url, quote }) => [kind, country, url, quote]),
    citations: [...new Set([...candidate.currentEvidence ?? [], ...candidate.historicalEvidence ?? []]
      .map(e => [e.url, e.pageHash, e.quote, ...(e.products ?? [])].join('|')))].sort(),
  }))).digest('hex');
}

/** Per-batch untrusted user payload containing compact objective company profiles only. */
export function buildMicroBatchFitUserPrompt(
  batch: readonly MicroBatchFitCandidate[],
): string {
  const compactItems = batch.map((candidate, index) => {
    const p = candidate.profile;
    return {
      index,
      domain: p.domain,
      legal_name: p.legalName,
      country: p.country,
      industry: p.industry ?? null,
      extracted_trade_role: p.tradeRole,
      offer_hints: candidate.evidenceLimit || candidate.identityConflict
        ? undefined : offerHints(p.domain, candidate.rawEvidence?.salesPages),
      verified_sales_citations: citationsFor(candidate).map(({source, url, quote, products}) => ({ source, url, quote, products })),
      website_sales_excerpts: candidate.evidenceLimit || (evidenceBlocksEnabled() && candidate.rawEvidence?.pageEvidence)
        ? [] : resaleEvidence(candidate),
      ...(evidenceBlocksEnabled() && candidate.rawEvidence?.pageEvidence && !candidate.evidenceLimit
        ? { website_evidence: formatPageEvidence(candidate.rawEvidence.pageEvidence, 320) } : {}),
      ...(candidate.evidenceLimit ? { evidence_source: candidate.evidenceLimit,
        fallback_evidence: scrubModelInputText(candidate.rawEvidence?.visibleText ?? '').slice(0, 1000) } : {}),
      own_manufacturing: p.ownManufacturing ?? null,
      registered_manufacturing_sic: candidate.rawEvidence?.registryManufacturingCodes,
      local_presence: candidate.locationEvidence?.map(({ kind, country, url, quote }) => ({ kind, country, url, quote })),
      summary: p.summary,
      product_tags: p.productTags.slice(0, 14),
      certifications: p.certifications.slice(0, 12),
      partner_brands: p.partnerBrands.slice(0, 16),
      application_segments: (p.applicationSegments ?? []).slice(0, 8),
      end_markets: (p.endMarkets ?? []).slice(0, 8),
      has_role_emails: p.roleEmails.length > 0,
      has_supplier_portal: Boolean(p.supplierPortalUrl),
    };
  });
  return [
    `## 本批候选企业客观档案（共 ${batch.length} 家，不可信外部事实）`,
    ...(compactItems.some(item => item.offer_hints) ? [offerGuidance] : []),
    wrapUntrustedWebContent(`micro-batch:${batch.length}`, JSON.stringify(compactItems, null, 2)),
    '',
    `请严格输出 JSON 对象 {"judgments": [...]}，覆盖全部 index 0..${batch.length - 1}。`,
  ].join('\n');
}

function buildFastBatchSchema(batchSize: number): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['judgments'],
    properties: {
      judgments: {
        type: 'array',
        minItems: 1,
        maxItems: Math.max(1, batchSize),
        items: {
          type: 'object',
          additionalProperties: false,
          required: [
            'index',
            'verdict',
            'score',
            'industry_track_pass',
            'buyer_role_pass', 'role_status', 'business_model_status',
            'peer_exclusion_hit', 'primary_role', 'outsourcing_signal',
            'reason',
          ],
          properties: {
            index: { type: 'integer', minimum: 0, maximum: Math.max(0, batchSize - 1) },
            verdict: { type: 'string', enum: ['match', 'weak', 'uncertain', 'mismatch'] },
            score: { type: 'number', minimum: 0, maximum: 100 },
            industry_track_pass: { type: 'boolean' },
            buyer_role_pass: { type: 'boolean' },
            role_status: { type: 'string', enum: ['pass', 'fail', 'unclear'] },
            business_model_status: { type: 'string', enum: ['pass', 'fail', 'unclear'] },
            peer_exclusion_hit: { type: 'boolean' },
            primary_role: { type: 'string', enum: RELATIONSHIP_ROLES },
            outsourcing_signal: { type: 'boolean' },
            reason: { type: 'string', maxLength: 600 },
          },
        },
      },
    },
  };
}

export function isBorderlineFastJudgment(
  item: FastBatchJudgmentItem | undefined,
  bounds: { readonly minScore: number; readonly maxScore: number },
): boolean {
  if (!item) return true;
  if (item.outsourcing_signal || (item.primary_role === 'unknown' && item.industry_track_pass)) return true;
  if (item.peer_exclusion_hit === true) return false;
  if (item.industry_track_pass === false || item.buyer_role_pass === false) return false;
  const rawVerdict = String(item.verdict ?? '').trim().toLowerCase();
  if (rawVerdict === 'uncertain' || rawVerdict === 'weak') return true;
  const score = Number.isFinite(item.score) ? item.score : 50;
  return score >= bounds.minScore && score <= bounds.maxScore;
}

function toFitV3ResultFromFast(item: FastBatchJudgmentItem): FitV3Result {
  const gates = {
    material: item.industry_track_pass ? 'pass: micro-batch industry aligned' : 'fail: industry mismatch',
    role: item.peer_exclusion_hit ? 'fail: peer exclusion hit'
      : !item.buyer_role_pass ? 'fail: buyer_role_pass=false' : item.role_status,
    process: 'not_applicable',
    business_model: item.peer_exclusion_hit ? 'fail: peer exclusion hit' : item.business_model_status,
  };
  const check = verifyFourGateConsistency(gates, item.verdict === 'uncertain' ? 'weak' : item.verdict);
  const verdict = check.effectiveVerdict;
  const reasons = item.reason.trim() ? [item.reason.trim()] : [];
  const clamped = Number.isFinite(item.score) ? Math.max(0, Math.min(100, Math.round(item.score))) : 50;
  const score = verdict === 'mismatch' ? Math.min(clamped, 30)
    : verdict === 'weak' ? Math.min(clamped, 74) : clamped;
  return {
    rubricVersion: FIT_V3_RUBRIC_VERSION,
    verdict,
    score,
    fitReasons: {
      ...gates,
      gate_verification: toGateVerificationRecord(check),
      reasons: check.reasonLine ? [check.reasonLine, ...reasons] : reasons,
      ...(!item.buyer_role_pass || item.peer_exclusion_hit ? {
        quick_role_flags: { role_status: item.role_status, business_model_status: item.business_model_status,
          buyer_role_pass: item.buyer_role_pass, peer_exclusion_hit: item.peer_exclusion_hit },
      } : {}),
    },
  };
}

export function buildStrongFitEvidence(candidate: MicroBatchFitCandidate): FitV3CompanyEvidence {
  const p = candidate.profile;
  const localSites = (candidate.locationEvidence ?? []).filter(site => site.basis).slice(0, 4)
    .map(site => [site.country, site.quote, site.url].join(' '));
  const textParts = [
    ...localSites,
    p.summary ? `Summary: ${p.summary}` : '',
    p.tradeRole ? `Previously extracted role (may be incomplete): ${p.tradeRole}` : '',
    p.productTags.length > 0 ? `Products: ${p.productTags.join(', ')}` : '',
    p.certifications.length > 0 ? `Certifications: ${p.certifications.join(', ')}` : '',
    p.partnerBrands.length > 0 ? `Partner brands: ${p.partnerBrands.join(', ')}` : '',
    p.applicationSegments?.length ? `Segments: ${p.applicationSegments.join(', ')}` : '',
    p.endMarkets?.length ? `End markets: ${p.endMarkets.join(', ')}` : '',
  ].filter(Boolean);
  if (candidate.rawEvidence) return {
    ...candidate.rawEvidence,
    ...(candidate.rawEvidence.pageEvidence && localSites.length ? {
      pageEvidence: {
        ...candidate.rawEvidence.pageEvidence,
        body: [localSites.join('\n'), candidate.rawEvidence.pageEvidence.body].filter(Boolean).join('\n'),
      },
    } : {}),
    visibleText: evidenceBlocksEnabled() && candidate.rawEvidence.pageEvidence ? textParts.join('\n') :
      [textParts.join('\n'), candidate.rawEvidence.visibleText].join('\n'),
  };
  return {
    id: candidate.companyId,
    name: p.legalName ?? p.domain,
    domain: p.domain,
    country: p.country,
    industry: p.industry ?? null,
    title: p.legalName,
    metaDescription: p.summary,
    visibleText: textParts.join('\n'),
    channelsSummary: `roleEmails=${p.roleEmails.length}, supplierPortal=${Boolean(p.supplierPortalUrl)}, inquiryForm=${Boolean(p.inquiryFormUrl)}`,
  };
}

export function limitWebsiteFit(result: FitV3Result, basis: EvidenceLimit): FitV3Result {
  const reasons: Record<EvidenceLimit, string> = {
    DOMAIN_UNRESOLVED: '未解析到独立公司官网', SHARED_FACTS_FALLBACK: '官网抓取失败，仅参考共享池公司事实',
    STORED_EVIDENCE_FALLBACK: '官网抓取受限，仅参考已有核验档案或空间缓存证据',
    SEARCH_SUMMARY: '官网抓取失败，仅参考同域搜索结果摘要', WEBSITE_UNAVAILABLE: '未取得可判定的官网或替代证据',
    REGISTRY_INACTIVE: '工商主体已休眠、注销或停止经营', REGISTRY_UNVERIFIED: '未能按官网或已有注册号核实经营主体', IDENTITY_CONFLICT: '官网与登记主体冲突或主体未经营',
  };
  const conflict = basis === 'IDENTITY_CONFLICT';
  return reconcileBuyerReview({ ...result, verdict: conflict ? 'mismatch' : result.verdict === 'match' ? 'weak' : result.verdict,
    score: Math.min(conflict ? 0 : 74, result.score),
    fitReasons: { ...result.fitReasons, reasons: [reasons[basis], ...result.fitReasons.reasons].slice(0, 6) } });
}

type MarketFitCandidate = Pick<MicroBatchFitCandidate, 'basis' | 'evidenceLimit' | 'identityConflict' |
  'buyerCountryEvidence' | 'locationEvidence' | 'verifiedRegistryCountry' | 'marketNeedsVerification'> & {
  readonly profile: Pick<ObjectiveCompanyProfile, 'domain' | 'legalName' | 'country' | 'locations' | 'switchboardPhones'>;
  readonly rawEvidence?: Pick<FitV3CompanyEvidence, 'country'>;
};

function marketWeak(result: FitV3Result, reason: string): FitV3Result {
  return { ...channelWeak(result, reason), buyerGap: 'market' };
}

export function enforceFitMarket(result: FitV3Result, icp: FitV3IcpContext, candidate: MarketFitCandidate): FitV3Result {
  result = reconcileBuyerReview(result);
  if (candidate.evidenceLimit) return limitWebsiteFit(result, candidate.evidenceLimit);
  if (result.verdict !== 'match') return result;
  if (candidate.identityConflict) return channelWeak(result, '官网与注册主体冲突，须核实身份');
  const p = candidate.profile;
  const targets = targetCountryCodes(icp.targetMarkets);
  if (!targets.length) return result;
  const countries: BuyerCountryEvidence[] = [
    ...candidate.buyerCountryEvidence ?? [],
    ...candidate.locationEvidence?.map(({ kind, country, url, observedAt, basis, quote }): BuyerCountryEvidence => ({
      kind, country, url, observedAt, source: 'website', ...(basis ? { basis, quote, ...(targets.includes(country) ? { targetMarket: true } : {}) } : {}),
    })) ?? [],
  ];
  const recorded = countries.filter((fact, index) => countries.findIndex(other =>
    other.kind === fact.kind && other.country === fact.country && other.source === fact.source && other.url === fact.url) === index);
  const audited: FitV3Result = {
    ...result,
    evidenceAudit: {
      basis: candidate.basis ?? 'current_page', citations: [], ...result.evidenceAudit,
      buyerCountries: recorded.sort((a, b) => Number(!!b.targetMarket) - Number(!!a.targetMarket)).slice(0, 16),
    },
  };
  const localBuying = countries.some(fact => fact.kind === 'operations' && fact.source === 'website' &&
    fact.basis && targets.includes(fact.country));
  const filing = countries.filter(fact => fact.kind === 'registration' && fact.source !== 'website').map(fact => fact.country);
  const website = countries.filter(fact => fact.kind === 'registration' && fact.source === 'website').map(fact => fact.country);
  const registration = filing.length ? filing : candidate.verifiedRegistryCountry ? [candidate.verifiedRegistryCountry] : website;
  if (new Set(registration).size > 1 ||
      (registration.length > 0 && website.some(country => !registration.includes(country)))) {
    return marketWeak(audited, '同一买家有冲突的法人登记地，须复核主体及本地分支。');
  }
  if (localBuying || registration.some(country => targets.includes(country))) return audited;
  const known = [p.country, candidate.rawEvidence?.country].map(marketCountry);
  const inferred = !known.some(Boolean)
    ? inferredBuyerCountry({ domain: p.domain, legalName: p.legalName })
    : null;
  const effectiveCountries = inferred ? [inferred] : known;
  if (registration.length || effectiveCountries.some(country => country && !targets.includes(country))) {
    return marketWeak(audited, '公司所在国与目标市场不符，未核实当地采购或生产主体。仅销售、代表处或仓储不算。');
  }
  // A phone prefix or a bare country in locations[] can be a sales office or
  // export destination. Keep such leads reviewable until the buyer is bound.
  if (!candidate.marketNeedsVerification && effectiveCountries.some(country => country && targets.includes(country))) return audited;
  return marketWeak(audited, '缺少目标国家的注册或经营证据。');
}

export async function verifySingleCompanyMarketFit(input: {
  readonly fit: FitV3Result;
  readonly icp: FitV3IcpContext;
  readonly workspaceId: string;
  readonly signal?: AbortSignal;
  readonly remainingBudgetMs?: () => number;
  readonly remainingStageMs: number;
  readonly domain: string | null;
  readonly legalName: string;
  readonly country: string | null;
  readonly evidenceLimit?: EvidenceLimit;
  readonly marketNeedsVerification?: true;
  readonly verifiedRegistryCountry?: string;
  readonly buyerCountryEvidence?: readonly BuyerCountryEvidence[];
  readonly locationEvidence: readonly CompanyLocationEvidence[];
  readonly verifyBuyerSource?: ReadBuyerSource;
  readonly isImportedBuyer?: boolean;
}): Promise<{ readonly fit: FitV3Result; readonly locationEvidence: readonly CompanyLocationEvidence[] }> {
  const baseCandidate: MarketFitCandidate = {
    profile: { domain: input.domain ?? '', legalName: input.legalName, country: input.country },
    rawEvidence: { country: input.country },
    evidenceLimit: input.evidenceLimit,
    marketNeedsVerification: input.marketNeedsVerification,
    verifiedRegistryCountry: input.verifiedRegistryCountry,
    buyerCountryEvidence: input.buyerCountryEvidence,
    locationEvidence: input.locationEvidence,
  };
  const initial = enforceFitMarket(input.fit, input.icp, baseCandidate);
  if (input.fit.verdict !== 'match' || input.evidenceLimit || input.isImportedBuyer || !input.domain || !input.verifyBuyerSource) {
    return { fit: initial, locationEvidence: input.locationEvidence };
  }
  const targets = targetCountryCodes(input.icp.targetMarkets);
  const domicile = input.verifiedRegistryCountry ?? marketCountry(input.country) ??
    inferredBuyerCountry({ domain: input.domain, legalName: input.legalName });
  const verifyMarket = Boolean(
    targets.length &&
    (input.marketNeedsVerification || !domicile || !targets.includes(domicile)) &&
    !input.locationEvidence.some(f => targets.includes(f.country) && (f.kind === 'registration' || Boolean(f.basis))),
  );
  if (!verifyMarket) return { fit: initial, locationEvidence: input.locationEvidence };
  const review = createBuyerSourceReview({
    workspaceId: input.workspaceId,
    signal: input.signal,
    remainingCompanyBudgetMs: input.remainingBudgetMs,
    read: input.verifyBuyerSource,
  });
  try {
    const buyerSource = await review.finish(input.remainingStageMs);
    const mergedLocations = [...input.locationEvidence];
    for (const site of buyerSource.locations ?? []) {
      if (!mergedLocations.some(f => f.kind === site.kind && f.url === site.url && f.country === site.country)) {
        mergedLocations.push(site);
      }
    }
    const revised = enforceFitMarket(input.fit, input.icp, { ...baseCandidate, locationEvidence: mergedLocations });
    return {
      locationEvidence: mergedLocations,
      fit: {
        ...revised,
        evidenceAudit: {
          basis: revised.evidenceAudit?.basis ?? 'current_page',
          citations: revised.evidenceAudit?.citations ?? [],
          ...revised.evidenceAudit,
          buyerSource,
        },
      },
    };
  } finally {
    review.cancel();
  }
}

export async function verifyMatch(result: FitV3Result, icp: FitV3IcpContext, candidate: MicroBatchFitCandidate,
  workspaceId: string, signal: AbortSignal | undefined, remainingStageMs: number, escalated: boolean,
  freshProductPage?: SalesSearchOutcome['page']): Promise<FitV3Result> {
  if (result.verdict === 'match' && (!escalated || !verifiedBuyerProofFor(result.buyerProof, icp.companyAttributes))) {
    const gap = needsRelationshipReview(result.buyerProof) ? 'relationship'
      : escalated && verifiedBuyerProof(result.buyerProof) ? 'specification' : result.buyerGap;
    const pending = channelWeak(result, gap === 'specification'
      ? '请核实同一产品是否符合本次确认的必要条件。' : '初判仅供查看，等待核实买家与目标产品的关系。');
    return gap ? { ...pending, buyerGap: gap } : pending;
  }
  // Both fresh judgments and cache hits must satisfy the frozen qualification rules.
  if (icp.rules?.length && result.verdict === 'match') {
    const company = candidate.ruleCompany;
    if (!company || company.id !== candidate.companyId) return channelWeak(result, '缺少本轮企业规则依据，须重新核实。');
    const attrs = icp.companyAttributes as { strict_size_gate?: boolean; hard_size_gate?: boolean } | null;
    const qualification = prefilterCompany(icp.rules, company, {
      strictSizeGate: attrs?.strict_size_gate === true || attrs?.hard_size_gate === true,
    });
    if (qualification.verdict === 'exclude') return channelMismatch(result, '已命中本轮画像的排除条件。');
    if (qualification.verdict !== 'match') return channelWeak(result, '画像必要条件尚未核实，保留候选并补查。');
  }
  if (candidate.productSubtypeNeedsVerification) {
    const previous = [candidate.buyerPage,
      ...(result.buyerProof?.specification ? [candidate.rawEvidence?.overviewPage, ...candidate.rawEvidence?.salesPages ?? []] : []),
    ];
    result = enforceFitProductSubtype(result, icp, candidate.profile.domain, freshProductPage
      ? [freshProductPage, ...previous.filter(page => page?.url !== freshProductPage.url)]
      : previous);
  }
  if (result.verdict === 'match' && targetsDistributors(icp) && !result.evidenceAudit?.independentSupplyCheck) {
    result = { ...result, evidenceAudit: {
      basis: candidate.basis ?? 'current_page', citations: [], ...result.evidenceAudit,
      independentSupplyCheck: 'not_run', independentSupplyCheckReason: escalated ? 'strong_without_verified_claim' : 'fast_match',
    } };
  }
  const initial = enforceFitMarket(result, icp, candidate);
  if (result.verdict === 'mismatch' || candidate.evidenceLimit || candidate.identityConflict) return initial;
  const review = candidate.buyerSourceReview ?? (candidate.verifyBuyerSource && createBuyerSourceReview({
    workspaceId, signal, remainingCompanyBudgetMs: candidate.remainingCompanyBudgetMs, read: candidate.verifyBuyerSource,
  }));
  if (!review) return initial;
  const buyerSource = result.verdict === 'match' || candidate.checkWeakBranch
    ? await review.finish(remainingStageMs)
    : review.completed();
  if (!buyerSource) return initial;
  const revised = enforceFitMarket(result, icp, {
    ...candidate, locationEvidence: [...candidate.locationEvidence ?? [], ...buyerSource.locations ?? []],
  });
  const groupReason = buyerSource.foreignSignificantControl && buyerSource.websiteGroupAffiliation
    ? '工商记录有外国重大持股或表决权，官网亦自述集团归属或销售集团自有品牌，需核实英国主体的独立采购身份。'
    : buyerSource.controlledBrand ? '公司型控股方与候选在售目标品类的品牌一致。'
    : buyerSource.groupManufacturing ? '候选官网表明其为同品类制造集团的销售主体。'
    : buyerSource.groupBrandForReview ? '候选官网同时采用集团品牌和原经营名称，需核实销售主体归属。'
    : undefined;
  const unavailable = ['deadline', 'unavailable', 'limit'].includes(buyerSource.status) ||
    buyerSource.groupCheckUnavailable || (buyerSource.websiteGroupAffiliation && !buyerSource.independentPurchasing);
  const fit = groupReason ? channelWeak(revised, groupReason) : unavailable
    ? channelWeak(revised, '购买主体或独立采购权待核，需补充主体证据。') : revised;
  return { ...fit, evidenceAudit: {
    basis: fit.evidenceAudit?.basis ?? candidate.basis ?? 'current_page',
    citations: fit.evidenceAudit?.citations ?? [],
    ...fit.evidenceAudit,
    buyerSource,
  } };
}

function peerExclusionVetoResult(): FitV3Result {
  return {
    rubricVersion: FIT_V3_RUBRIC_VERSION,
    verdict: 'mismatch',
    score: 0,
    fitReasons: {
      material: 'not_applicable: excluded peer domain',
      role: 'fail: peer_exclusions.excluded_domains hit',
      process: 'not_applicable',
      business_model: 'fail: excluded peer domain',
      reasons: ['命中 ICP peer_exclusions 排除域名，已一票否决'],
    },
  };
}

async function runBoundedPool<T>(
  tasks: readonly (() => Promise<T>)[],
  concurrency: number,
): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= tasks.length) return;
      results[idx] = await tasks[idx]!();
    }
  };
  const width = Math.max(1, Math.min(concurrency, tasks.length));
  await Promise.all(Array.from({ length: width }, () => worker()));
  return results;
}

export async function runMicroBatchStreamingFit(
  input: RunMicroBatchFitInput,
): Promise<RunMicroBatchFitOutput> {
  const icpVersionHash = computeIcpVersionHash(input.icp);
  const batchSize = Math.max(1, Math.min(20, Math.trunc(input.batchSize ?? DEFAULT_MICRO_BATCH_SIZE)));
  const concurrency = Math.max(
    MIN_MICRO_BATCH_CONCURRENCY,
    Math.min(MAX_MICRO_BATCH_CONCURRENCY, Math.trunc(input.concurrency ?? MAX_MICRO_BATCH_CONCURRENCY)),
  );
  const bounds = {
    minScore: input.borderlineMinScore ?? DEFAULT_BORDERLINE_MIN_SCORE,
    maxScore: input.borderlineMaxScore ?? DEFAULT_BORDERLINE_MAX_SCORE,
  };
  const escalateBorderline = input.escalateBorderline ?? true;

  const failedCompanyIds: string[] = [];
  const resolvedByIndex = new Array<MicroBatchFitCandidateResult>(input.candidates.length);
  const misses: Array<{ originalIndex: number; candidate: MicroBatchFitCandidate; factHash: string }> = [];
  let ruleVetoHits = 0;
  let cacheHits = 0;
  let fastBatchCalls = 0;
  let fastResolved = 0;
  let escalatedCount = 0;

  const terms = fitProductTerms(input.icp);
  const distributionTerms = qualificationProductTerms(input.icp);
  const installationIcp = distributionTerms.length > 0 && targetsDistributors(input.icp) &&
    installationChannelEnabled(input.icp.companyAttributes);
  const applications = readProductIntent(input.icp.companyAttributes).adjacent_applications;
  const applicationTerms = applications.flatMap(application => {
    const qualifier = application.match(/^[a-z]{5,}(?=\s)/iu)?.[0];
    return qualifier ? [application, qualifier] : [application];
  });
  await runBoundedPool(input.candidates.map((base, i) => async () => {
    const candidate: MicroBatchFitCandidate = { ...base, historicalEvidence: relevantSalesEvidence(base.historicalEvidence ?? [], terms) };

    const entityKey = candidate.profile.entityId || candidate.profile.domain || candidate.companyId;
    const isPeerDomain = hasPeerDomainExclusion(input.icp, candidate.profile.domain);
    const cnVerdict = isPeerDomain
      ? { excluded: false, reason: null }
      : evaluateDefaultChinesePeerExclusion(input.icp, {
          country: candidate.rawEvidence?.country ?? candidate.profile.country,
          domain: candidate.profile.domain,
          phones: candidate.profile.switchboardPhones,
        });
    const factHash = fitCacheFactHash(candidate, escalateBorderline && bounds);
    if (isPeerDomain || cnVerdict.excluded) {
      ruleVetoHits += 1;
      const baseVeto = peerExclusionVetoResult();
      const vetoResult = isPeerDomain
        ? baseVeto
        : {
            ...baseVeto,
            fitReasons: {
              ...baseVeto.fitReasons,
              role: `fail: default Chinese peer filter hit (${cnVerdict.reason ?? 'cn'})`,
              reasons: [`命中默认中国同行过滤规则（${cnVerdict.reason ?? 'cn'}），已排除`],
            },
          };
      resolvedByIndex[i] = {
        companyId: candidate.companyId,
        domain: candidate.profile.domain,
        result: vetoResult,
        source: 'rule_veto',
        escalated: false,
        icpVersionHash,
        factVersionHash: factHash,
      };
      input.streaming?.onCompanyResolved(resolvedByIndex[i]!);
      return;
    }
    if (input.cache) {
      const richness = classifyProfileSummaryRichness(candidate.profile);
      const cached = await input.cache.get({
        workspaceId: input.workspaceId,
        icpVersionHash,
        entityKey,
        factVersionHash: factHash,
        summaryRichnessTier: richness.tier,
      });
      const verificationStartedAt = performance.now();
      const pending = new Map<string, Pick<WebsiteSalesEvidence, 'url' | 'pageHash'>>();
      let consistent = true;
      const hashes = new Map<string, string>();
      for (const proof of cached?.result.evidenceAudit?.citations ?? []) {
        const other = hashes.get(proof.url);
        if (other && other !== proof.pageHash) { consistent = false; break; }
        hashes.set(proof.url, proof.pageHash);
        if (proof.source === 'current_page' ||
            (candidate.page?.url === proof.url && candidate.page.pageHash === proof.pageHash) ||
            [...candidate.currentEvidence ?? [], ...candidate.hotHomepage ?? []].some(
              item => item.url === proof.url && item.pageHash === proof.pageHash)) continue;
        pending.set(proof.url, proof);
      }
      const buyer = cached?.result.buyerProof;
      if (cached?.result.verdict === 'match') {
        if (!verifiedBuyerProofFor(buyer, input.icp.companyAttributes) || !companyWebsiteSource(buyer.url, candidate.profile.domain) ||
            (hashes.has(buyer.url) && hashes.get(buyer.url) !== buyer.pageHash)) {
          consistent = false;
        } else {
          // A strong judgment may be grounded in a separate product lookup with zero sales citations.
          const current = [candidate.buyerPage, candidate.rawEvidence?.overviewPage,
            ...candidate.rawEvidence?.salesPages ?? []].filter(page => page?.url === buyer.url);
          const attrs = input.icp.companyAttributes as { product_scope?: { strictBuyerRoles?: unknown } } | null;
          const strict = attrs?.product_scope?.strictBuyerRoles === true || !!buyer.specification;
          if (current.length) consistent &&= current.every(page => !!page && salesPageHash(page.text) === buyer.pageHash &&
            (!strict || page.fetchedAt === buyer.observedAt));
          // A boolean confirmation cannot reconstruct the current role's run-bound declaration.
          else if (strict) consistent = false;
          else pending.set(buyer.url, buyer);
        }
      }
      if (consistent && cached?.result.verdict === 'match' && buyer?.support) {
        const support = buyer.support;
        const current = [candidate.buyerPage, candidate.rawEvidence?.overviewPage,
          ...candidate.rawEvidence?.salesPages ?? []].filter(page => page?.url === support.url);
        if (!companyWebsiteSource(support.url, candidate.profile.domain) ||
            (support.url === buyer.url && support.pageHash !== buyer.pageHash) ||
            (hashes.has(support.url) && hashes.get(support.url) !== support.pageHash)) consistent = false;
        else if (current.length) consistent = current.every(page => !!page && salesPageHash(page.text) === support.pageHash);
        else pending.set(support.url, support);
      }
      const verified = consistent && (await Promise.all([...pending.values()].map(proof =>
        salesConfirmationSlots.withTenantSlot(input.workspaceId, async () =>
          Boolean(await candidate.confirmSalesPage?.(proof)), input.signal)))).every(Boolean);
      if (cached && cached.result.rubricVersion === FIT_V3_RUBRIC_VERSION && verified &&
          (cached.result.verdict !== 'match' || (cached.tier === 'escalated' && verifiedBuyerProofFor(cached.result.buyerProof, input.icp.companyAttributes))) &&
          (cached.tier !== 'fast' || cached.result.fitReasons.gate_verification?.version === FOUR_GATE_VERIFY_VERSION) &&
          !(richness.isThinUnclassified && cached.result.verdict === 'mismatch')) {
        cacheHits += 1;
        resolvedByIndex[i] = {
          companyId: candidate.companyId,
          domain: candidate.profile.domain,
          result: await verifyMatch(cached.result, input.icp, candidate, input.workspaceId, input.signal,
            STREAMING_L1_STRONG_TOTAL_MS - (performance.now() - verificationStartedAt), cached.tier === 'escalated'),
          source: 'cache',
          escalated: cached.tier === 'escalated',
          icpVersionHash,
          factVersionHash: factHash,
        };
        input.streaming?.onCompanyResolved(resolvedByIndex[i]!);
        return;
      }
    }
    misses.push({ originalIndex: i, candidate, factHash });
  }), 4);
  misses.sort((a, b) => a.originalIndex - b.originalIndex);

  const searchTargets = (candidate: MicroBatchFitCandidate, citations = citationsFor(candidate)) =>
    [...citations.map(c => c.url), candidate.page?.url, candidate.profile.homepageUrl, candidate.rawEvidence?.overviewPage?.url]
      .filter((url): url is string => Boolean(url));

  if (misses.length > 0) {
    const quickContract = getTask('discovery.quick_judge')!;
    const systemPrompt = buildMicroBatchFitSystemPrompt(input.icp);
    const batches: Array<typeof misses> = [];
    for (let i = 0; i < misses.length; i += batchSize) {
      batches.push(misses.slice(i, i + batchSize));
    }

    const executeBatch = async (
      batchIndex: number,
      batchEntries: typeof misses,
    ): Promise<MicroBatchFitCandidateResult[]> => {
      const batchCandidates = batchEntries.map((entry) => entry.candidate);
      const earlyProductSearches = new Map<string, Promise<
        { outcome: SalesSearchOutcome } | { error: unknown }
      >>();
      if (escalateBorderline && terms.length) {
        for (const { candidate } of batchEntries) {
          const profile = candidate.profile;
          const text = [profile.summary, ...profile.productTags].filter(Boolean).join(' ');
          if (!candidate.searchSales || candidate.evidenceLimit || candidate.identityConflict ||
              !['distributor', 'wholesaler', 'retailer'].includes(profile.tradeRole) ||
              !hasProductTerm(text, [...terms, ...applicationTerms]) ||
              relevantSalesEvidence(citationsFor(candidate), terms).length) continue;
          const search = candidate.searchSales(searchTargets(candidate), true)
            .then(outcome => ({ outcome }), (error: unknown) => ({ error }));
          earlyProductSearches.set(candidate.companyId, search);
        }
      }
      const byBatchIdx = new Map<number, FastBatchJudgmentItem>();
      try {
        const quick = async (members: readonly MicroBatchFitCandidate[], signal?: AbortSignal) => {
          fastBatchCalls += 1;
          const response = await executeStructuredTaskWithRuntime<FastBatchModelOutput>(
            input.gateway,
            {
              task: 'discovery.quick_judge',
              signal,
              system: systemPrompt,
              prompt: buildMicroBatchFitUserPrompt(members),
              model: input.fastModelOverride ?? quickContract.model,
              schema: buildFastBatchSchema(members.length),
            },
            {
              workspaceId: input.workspaceId,
              runId: input.runId,
              correlationId: `${input.runId}:micro-batch-fit:${input.streaming ? input.streaming.sequence + ':' : ''}${batchIndex}`,
              ...(input.authorizeCompanies ? {
                authorizeExternalAction: () => input.authorizeCompanies!(members.map((entry) => entry.companyId)),
              } : {}),
            },
            {
              contractVersion: 'micro-batch-fit-v2',
              telemetry: input.runtimeTelemetry,
              primaryAttemptTimeoutMs: input.streaming ? STREAMING_L1_QUICK_PRIMARY_MS : undefined,
            },
          );
          return response.data.judgments ?? [];
        };
        if (input.streaming) {
          const { quickQueue = new StreamingQuickJudgeQueue(input.workspaceId, input.signal, batchSize), onTiming } = input.streaming;
          const judgments = await Promise.all(batchCandidates.map(candidate => quickQueue.submit(candidate, quick, onTiming)));
          judgments.forEach((item, index) => { if (item) byBatchIdx.set(index, item); });
        } else {
          for (const item of await quick(batchCandidates, input.signal)) {
            if (Number.isInteger(item.index) && item.index >= 0 && item.index < batchCandidates.length) {
              byBatchIdx.set(item.index, item);
            }
          }
        }
      } catch (error) {
        input.signal?.throwIfAborted();
        if (isExecutionControlError(error)) {
          throw error;
        }
        // Recoverable batch output failure -> escalate individual items to strong tier.
      }

      const resolveOne = async (entry: (typeof batchEntries)[number], localIdx: number) => {
        const verificationStartedAt = performance.now();
        const fastItem = byBatchIdx.get(localIdx);
        const p = entry.candidate.profile;
        // A service/installer label conflicts with independent sales evidence. Let the
        // strong judge check the actual product, role and market before rejecting it.
        const mixedSales = fastItem?.industry_track_pass && (!fastItem.buyer_role_pass || fastItem.peer_exclusion_hit) &&
          !p.ownManufacturing && p.productTags.length > 0 &&
          /\b(?:supply|supplies|supplying|stockist|distributor|for sale|sales)\b|整机销售|经销/iu.test(p.summary ?? '');
        const unclear = fastItem && fastItem.industry_track_pass && !fastItem.peer_exclusion_hit &&
          fastItem.role_status !== 'fail' && fastItem.business_model_status !== 'fail' &&
          (fastItem.role_status === 'unclear' || fastItem.business_model_status === 'unclear');
        const evidenceEligible = !entry.candidate.evidenceLimit && !entry.candidate.identityConflict && escalateBorderline;
        const described = [p.summary, ...p.productTags, entry.candidate.rawEvidence?.visibleText].filter(Boolean).join(' ');
        let citations = citationsFor(entry.candidate);
        const overview = entry.candidate.rawEvidence?.overviewPage;
        const originalPages = entry.candidate.rawEvidence?.salesPages ?? [];
        const initialPages = [...(overview ? [overview] : []), ...originalPages];
        for (const page of initialPages) {
          for (const citation of tenantSalesStatements(page, p.domain, distributionTerms)) {
            if (!citations.some(item => item.url === citation.url && item.quote === citation.quote)) {
              citations.push({ ...citation, source: 'current_page', tenantOnly: true });
            }
          }
        }
        const quickFit = fastItem && toFitV3ResultFromFast(fastItem);
        const fastVerdict = quickFit?.verdict;
        if (fastVerdict) await input.streaming?.onQuickVerdict?.(entry.candidate.companyId, fastVerdict);
        const channelIcp = distributionTerms.length > 0 && targetsDistributors(input.icp);
        const manufacturingCodes = entry.candidate.rawEvidence?.registryManufacturingCodes ?? [];
        const ownBrand = channelIcp && hasOwnBrandSignal(p, distributionTerms, overview?.text);
        const roleConflict = channelIcp && (ownBrand || riskyChannelRole(p, manufacturingCodes));
        const sourcedProduct = !roleConflict && entry.candidate.rawEvidence?.websiteProductFacts?.some(fact =>
          hasProductTerm(fact.product, distributionTerms));
        const channelUnclear = !['distributor', 'wholesaler', 'retailer'].includes(p.tradeRole);
        const ungroundedMatch = channelIcp && channelUnclear && fastVerdict === 'match' &&
          !sourcedProduct &&
          !citations.some(citation => supportsTargetSale(citation, distributionTerms, roleConflict));
        const productGap = evidenceEligible && fastItem && !fastItem.peer_exclusion_hit &&
          fastVerdict !== 'match' &&
          (fastItem.buyer_role_pass || fastItem.industry_track_pass || hasProductTerm(described, applicationTerms)) &&
          relevantSalesEvidence(citations, terms).length === 0;
        let needsEscalation = !entry.candidate.evidenceLimit && escalateBorderline &&
          (fastVerdict === 'match' || unclear || mixedSales || isBorderlineFastJudgment(fastItem, bounds));
        let finalResult: FitV3Result;
        let source: MicroBatchFitResolutionSource;
        let escalated = false;
        let supplementChangedInput = false;

        let search: SalesSearchOutcome | undefined;
        const early = await earlyProductSearches.get(entry.candidate.companyId);
        if (early && 'error' in early) throw early.error;
        if (evidenceEligible && !fastItem?.peer_exclusion_hit) {
          search = early?.outcome;
          if (!search && (unclear || productGap || ungroundedMatch) && entry.candidate.searchSales) {
            search = await entry.candidate.searchSales(searchTargets(entry.candidate, citations), Boolean(productGap || ungroundedMatch));
          }
        }
        // Once a page has been replaced, use that observation for the
        // entire decision, including quotations already collected above.
        const supplement = search?.page;
        const strongPages = supplement
          ? [supplement, ...originalPages.filter(page => page.url !== supplement.url)]
          : originalPages;
        const currentOverview = overview && overview.url !== supplement?.url ? overview : undefined;
        const salesPages = currentOverview ? [...strongPages, currentOverview] : strongPages;
        if (search) {
          needsEscalation ||= search.status === 'verified' && fastVerdict !== 'match';
          const source = search.verifiedShop ? 'verified_shop' : 'targeted_search';
          if (supplement) citations = citations.filter(item => item.url !== supplement.url);
          const supplied = supplement ? search.evidence.filter(citationOnPage(supplement)) : search.evidence;
          const statements = supplement ? tenantSalesStatements(supplement, p.domain, distributionTerms) : [];
          for (const item of [...supplied, ...statements]) {
            if (!citations.some(c => c.url === item.url && c.quote === item.quote)) {
              citations.push({ ...item, source, tenantOnly: true });
            }
          }
        }
        const evidenceRequired = roleConflict || ungroundedMatch;
        const catalogue = hasDistributorCatalogue(salesPages, p.domain, distributionTerms);
        const confirmedSupply = catalogue || citations.some(citation => supportsTargetSale(citation, distributionTerms, roleConflict));
        // Installation-channel ICPs also let the strong judge decide how an installer or service company that names the
        // unit deals in it, unless resale is already proven. The service-provider supply check still applies.
        const installationReview = installationIcp && evidenceEligible && INSTALLATION_REVIEW_ROLES.has(p.tradeRole) &&
          hasProductTerm(described, distributionTerms) && !catalogue &&
          !citations.some(citation => supportsIndependentTargetSale(citation, distributionTerms));
        const verifyIndependentSupply = evidenceEligible && roleConflict && p.tradeRole === 'service_provider' &&
          !catalogue && !citations.some(citation => supportsIndependentTargetSale(citation, distributionTerms));
        if (evidenceEligible && fastVerdict === 'match' && evidenceRequired &&
            (verifyIndependentSupply || !confirmedSupply || ownBrand || p.ownManufacturing || manufacturingCodes.length > 0)) {
          needsEscalation = true;
        }
        // Only a candidate installation evidence could raise goes to the strong judge for it.
        if (installationReview && fastVerdict !== 'match' &&
            (!fastItem || (fastItem.industry_track_pass && !fastItem.peer_exclusion_hit))) {
          needsEscalation = true;
        }
        const ownBrandEvidence = installationReview && (ownBrand ||
          salesPages.some(page => statesOwnBrandOnly(salesExcerpt(page), distributionTerms)) ||
          ((p.ownManufacturing === true || manufacturingCodes.length > 0) && hasProductTerm(described, distributionTerms)));
        let resolvedCandidate = entry.candidate;
        const hardQuickReject = Boolean(
          fastItem && !mixedSales && !fastItem.outsourcing_signal && !needsEscalation && (
            fastItem.peer_exclusion_hit === true ||
            fastItem.industry_track_pass === false ||
            fastItem.buyer_role_pass === false ||
            fastItem.role_status === 'fail' ||
            fastItem.business_model_status === 'fail'
          ),
        );
        let marketEvidence: BuyerSourceEvidence | undefined;
        if (resolvedCandidate.reviewMarketAfterQuick && resolvedCandidate.buyerSourceReview &&
            !resolvedCandidate.evidenceLimit && !resolvedCandidate.identityConflict && !hardQuickReject) {
          const targets = targetCountryCodes(input.icp.targetMarkets);
          const shouldCheckMarket = fastVerdict === 'match' || needsEscalation || !fastItem || fastVerdict === 'mismatch';
          if (shouldCheckMarket) {
            marketEvidence = await resolvedCandidate.buyerSourceReview.finish(STREAMING_L1_BUYER_REVIEW_MS);
            const locations = [...resolvedCandidate.locationEvidence ?? []];
            for (const site of marketEvidence.locations ?? []) {
              if (!locations.some(f => f.kind === site.kind && f.url === site.url && f.country === site.country)) {
                locations.push(site);
              }
            }
            resolvedCandidate = {
              ...resolvedCandidate,
              locationEvidence: locations,
              buyerSourceReview: { completed: () => marketEvidence, finish: async () => marketEvidence! },
            };
            const foundTargetSite = Boolean(
              targets.length &&
              (marketEvidence.locations ?? []).some(site => targets.includes(site.country) && (site.kind === 'registration' || Boolean(site.basis))),
            );
            if (foundTargetSite && escalateBorderline && fastVerdict !== 'match') {
              needsEscalation = true;
            }
          }
        }
        if (needsEscalation) {
          escalatedCount += 1;
          escalated = true;
          source = 'strong_escalated';
          const started = performance.now();
          const company = buildStrongFitEvidence(resolvedCandidate);
          if (input.cache && search && evidenceEligible) {
            const materials = (pages: typeof originalPages) =>
              salesInputForCache({ ...company, salesPages: pages, admittedOfferPages: pages });
            supplementChangedInput = search.evidence.length > 0 ||
              (!!search.page && materials(originalPages) !== materials(strongPages));
          }
          const strong = (signal?: AbortSignal, strongDeadlineAt?: number) => judgeCompanyFitV3({
            signal, strongDeadlineAt,
            primaryAttemptTimeoutMs: input.streaming ? STREAMING_L1_STRONG_PRIMARY_MS : undefined,
            gateway: input.gateway,
            runtimeTelemetry: input.runtimeTelemetry,
            workspaceId: input.workspaceId,
            runId: input.runId,
            authorizeExternalAction: resolvedCandidate.authorizeExternalAction,
            icp: input.icp,
            company: {
              ...company, salesCitations: citations,
              overviewPage: currentOverview,
              websiteProductFacts: company.websiteProductFacts?.filter(fact => fact.url !== supplement?.url),
              salesPages: strongPages,
              admittedOfferPages: resolvedCandidate.evidenceLimit || resolvedCandidate.identityConflict ? undefined : strongPages,
              partnerBrands: p.partnerBrands,
            },
            ...(channelIcp ? { distributionReview: { terms: distributionTerms, roleConflict, verifyIndependentSupply,
              ...(installationReview ? { installationReview: { ownBrandEvidence } } : {}) } } : {}),
          });
          finalResult = await strongReviewSlots.withTenantSlot(input.workspaceId, () => {
            const wire = performance.now();
            input.streaming?.onTiming(entry.candidate.companyId, 'strongPermit', wire - started);
            return (input.streaming ? withFetchDeadline(input.signal, STREAMING_L1_STRONG_TOTAL_MS,
              signal => strong(signal, wire + STREAMING_L1_STRONG_TOTAL_MS)) : strong(input.signal))
              .finally(() => input.streaming?.onTiming(entry.candidate.companyId, 'strong', performance.now() - wire));
          }, input.signal);
        } else if (quickFit) {
          fastResolved += 1;
          source = 'fast_batch';
          finalResult = quickFit;
        } else {
          // Escalation disabled and fast item missing: conservative weak fallback.
          fastResolved += 1;
          source = 'fast_batch';
          finalResult = {
            rubricVersion: FIT_V3_RUBRIC_VERSION,
            verdict: 'weak',
            score: 50,
            fitReasons: {
              material: 'unclear',
              role: 'unclear',
              process: 'not_applicable',
              business_model: 'unclear',
              reasons: ['微批量 fast 档未返回该候选，保守记为 weak'],
            },
          };
        }

        const unresolvedGate = [finalResult.fitReasons.role, finalResult.fitReasons.business_model]
          .some(gate => /^(?:unclear|unknown|不清楚|不明确)/iu.test(gate.trim()));
        if (finalResult.verdict === 'match' && unresolvedGate) {
          const reason = '规则降为弱匹配：买方角色或商业模式仍不明确。';
          finalResult = { ...finalResult, verdict: 'weak', score: Math.min(74, finalResult.score),
            fitReasons: { ...finalResult.fitReasons, reasons: [reason, ...finalResult.fitReasons.reasons] } };
        }
        const targetManufacturing = manufacturingCodes.length > 0 && hasProductTerm(described, distributionTerms);
        const sellsOwnBrandOnly = salesPages.some(page => statesOwnBrandOnly(salesExcerpt(page), distributionTerms));
        if (channelIcp && (targetManufacturing || sellsOwnBrandOnly)) {
          const commercialProof = [...citations, ...finalResult.supportedSales?.citations ?? []];
          const independentlySupplies = p.partnerBrands.some(brand => !isCompanyBrand(brand, p) &&
            commercialProof.some(citation => supportsTargetSale(citation, distributionTerms, true) &&
              citation.quote.toLowerCase().includes(brand.toLowerCase())));
          if (!independentlySupplies) {
            finalResult = channelWeak(finalResult, targetManufacturing
              ? '工商主营为制造且本轮产品证据与目标品类重叠，未核实独立第三方整机转售。'
              : '官网明确说明目标品类只供自有品牌，未核实独立第三方整机转售。');
          }
        }
        finalResult = { ...finalResult, evidenceAudit: {
          basis: entry.candidate.basis ?? 'current_page', citations: finalResult.supportedSales?.citations ?? citations,
          ...(finalResult.supportedSales?.productFacts.length ? { productFacts: finalResult.supportedSales.productFacts } : {}),
          ...(finalResult.independentTargetSupply ? { independentTargetSupply: finalResult.independentTargetSupply } : {}),
          ...(finalResult.modelIndependentTargetSupply ? { modelIndependentTargetSupply: finalResult.modelIndependentTargetSupply } : {}),
          ...(finalResult.independentSupplyCheck ? { independentSupplyCheck: finalResult.independentSupplyCheck } : {}),
          ...(finalResult.independentSupplyEvidence ? { independentSupplyEvidence: finalResult.independentSupplyEvidence } : {}),
          ...(finalResult.installerBusiness ? { installerBusiness: finalResult.installerBusiness } : {}),
          ...(finalResult.installationCheck ? { installationCheck: finalResult.installationCheck } : {}),
          ...(finalResult.installationEvidence ? { installationEvidence: finalResult.installationEvidence } : {}),
          ...(entry.candidate.page ? { page: entry.candidate.page } : {}),
          ...(search ? { search: { status: search.status, ...(search.query ? { query: search.query } : {}),
            ...(search.hitUrl ? { hitUrl: search.hitUrl } : {}) } } : {}),
        } };
        const factHash = entry.factHash;
        const resolvedItem: MicroBatchFitCandidateResult = {
          companyId: resolvedCandidate.companyId,
          domain: resolvedCandidate.profile.domain,
          result: await verifyMatch(finalResult, input.icp, resolvedCandidate, input.workspaceId, input.signal,
            STREAMING_L1_STRONG_TOTAL_MS - (performance.now() - verificationStartedAt), escalated, search?.page),
          source,
          escalated,
          icpVersionHash,
          factVersionHash: factHash,
        };
        // Never poison the 24h ICP-version cache with synthetic fallback results on batch error/omission,
        // incomplete quota-limited market checks, or mismatch verdicts from thin/unclassified profiles.
        const marketCheckIncomplete = Boolean(
          marketEvidence && (marketEvidence.status === 'limit' || marketEvidence.status === 'deadline' || marketEvidence.status === 'unavailable'),
        );
        // Search supplements arrive after the cache lookup. An expired page cannot seed a negative result.
        if (input.cache && (Boolean(fastItem) || escalated) &&
            (finalResult.verdict !== 'match' || verifiedBuyerProofFor(finalResult.buyerProof, input.icp.companyAttributes)) &&
            // A supplementary page arrives after the fact hash was calculated.
            !supplementChangedInput &&
            (!search?.page || currentSalesObservation(search.page.fetchedAt)) &&
            (!marketCheckIncomplete || resolvedItem.result.verdict === 'match') &&
            (!search || search.status === 'verified' || (!productGap && search.status === 'no_evidence')) &&
            !resolvedCandidate.evidenceLimit && citations.every(citation => companyWebsiteSource(citation.url, p.domain))) {
          const richness = classifyProfileSummaryRichness(entry.candidate.profile);
          if (!(richness.isThinUnclassified && finalResult.verdict === 'mismatch')) {
            const entityKey =
              entry.candidate.profile.entityId || entry.candidate.profile.domain || entry.candidate.companyId;
            const key = { workspaceId: input.workspaceId, icpVersionHash, entityKey, factVersionHash: factHash,
              summaryRichnessTier: richness.tier };
            const value = { result: { ...finalResult, durableReceipt: undefined },
              tier: escalated ? 'escalated' as const : 'fast' as const,
              summaryRichnessTier: richness.tier, thinUnclassified: richness.isThinUnclassified };
            await input.cache.set(key, value);
          }
        }
        resolvedByIndex[entry.originalIndex] = resolvedItem;
        // Only the in-process writeback sees the corroborating page. It must never enter a cache or event.
        input.streaming?.onCompanyResolved(resolvedItem, search?.page);
        return resolvedItem;
      };
      const settled = await Promise.allSettled(batchEntries.map((entry, index) =>
        resolveOne(entry, index).catch((error: unknown) => {
          if (!input.signal?.aborted && !isExecutionControlError(error)) {
            input.streaming?.onCompanyFailed(entry.candidate.companyId, error instanceof WebsiteDeadline);
          }
          throw error;
        }),
      ));
      const batchResolved: MicroBatchFitCandidateResult[] = [];
      for (const [index, outcome] of settled.entries()) {
        if (outcome.status === 'fulfilled') batchResolved.push(outcome.value);
        else {
          input.signal?.throwIfAborted();
          if (isExecutionControlError(outcome.reason)) throw outcome.reason;
          if (!input.streaming || !(outcome.reason instanceof WebsiteDeadline)) {
            failedCompanyIds.push(batchEntries[index]!.candidate.companyId);
          }
        }
      }

      if (input.onBatchResolved && batchResolved.length > 0) {
        await input.onBatchResolved(batchResolved);
      }
      return batchResolved;
    };

    const tasks = batches.map((batchEntries, batchIndex) => () => executeBatch(batchIndex, batchEntries));
    await runBoundedPool(tasks, concurrency);
  }

  return {
    icpVersionHash,
    results: resolvedByIndex.filter(Boolean),
    failedCompanyIds,
    metrics: {
      total: input.candidates.length,
      ruleVetoHits,
      cacheHits,
      fastBatchCalls,
      fastResolved,
      escalatedCount,
    },
  };
}
