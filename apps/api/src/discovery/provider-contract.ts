import type { CustomerCommand } from '../temporal/customer-command';
/**
 * ProviderAdapter 契约（PRD 11.13 / 7.4.7）。领域层只依赖这些接口；
 * Provider 原始 JSON 永不穿透领域层（ADR-017）—— 原样进 raw_source_record，
 * 归一后才进 canonical。
 */

import type { CompanyIdentifier } from './identity';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import type { ArtifactSubjectRef } from '../tools/artifact-execution-port';
import type { DiscoveryCompanyResultLineageV1 } from './company-discovery-lineage';
import type { DiscoveryModelExtractions } from './discovery-model-extractions';

export type SourceClass =
  | 'trade_data'
  | 'b2b_company_person'
  | 'company_registry'
  | 'contact_discovery'
  | 'email_verification'
  | 'public_intelligence'
  | 'industry_data';

export interface CompanyDiscoveryQuery {
  sourceClass: SourceClass;
  filters: Record<string, unknown>;
  keywords: string[];
  limit: number;
}

/**
 * 执行上下文（收口②）：由编排层（activity/service）构造并**贯穿**到 provider——
 * LLM 调用（AiContext）与工具出网（ToolContext）都用它归属真租户/run。
 * workspaceId 必须是真实 workspace uuid（ai_trace/usage_ledger 列是 @db.Uuid，
 * 伪值如 'discovery' 会令记账静默失败——这正是本收口消灭的缺陷）；
 * 平台级无租户的执行（采集 sweep 等）用 PLATFORM_WORKSPACE 哨兵，且**绝不**流入 AiContext。
 */
export interface ExecutionContext {
  readonly signal?: AbortSignal;
  /** Trusted Run2 callback: freeze each company's one manufacturer lookup/fetch operation identity before dispatch. */
  admitManufacturerProbe?: (phase: 'lookup' | 'fetch', identitySha256: string) => Promise<boolean>;
  manufacturerNetworkRevision?: 'manufacturer-network/v1' | 'manufacturer-network/v2';
  workspaceId: string;
  runId?: string;
  correlationId?: string;
  /** Auditable Art. 6 basis for a physical operation that processes personal data. */
  lawfulBasis?: LawfulBasis;
  /**
   * Optional acquisition-only terminal authorization. Providers must thread it
   * into every ToolContext/AiContext so each physical external call rechecks
   * the current workspace suppression facts. Absence preserves non-acquisition
   * and platform discovery behavior; callers must never synthesize `true`.
   */
  authorizeExternalAction?: () => Promise<boolean>;
  onDurableReceipt?: (
    producerId: string,
    receipt: DurableExecutionReceipt,
  ) => void;
  /**
   * 旧版 local_query 回执的兼容字段。零出网 provider 用它构造确定性
   * durable 回执（authorityId/accountId 必须与执行器最终校验的绑定一致）；
   * 有物理调用的 provider 忽略此字段（回执来自 ToolBroker/网关）。
   */
  discoveryExecutionVersion?: CustomerCommand['executionContractVersion'];
  durableBudgetAuthority?: {
    authorityId: string;
    accountId: string;
  };
  /**
   * G3 5.5: the canonical company a per-company stage works on. Providers
   * spread the context into their ToolContext, so subject-bound artifact tools
   * (crawl4ai.fetch/render, http.get) are admitted for this company only.
   */
  artifactSubject?: ArtifactSubjectRef;
}

/** Fail-closed helper for direct DNS/robots boundaries that are not Tool calls. */
export async function externalActionAuthorized(
  ctx: Pick<ExecutionContext, 'authorizeExternalAction'>,
): Promise<boolean> {
  if (!ctx.authorizeExternalAction) return true;
  try {
    return (await ctx.authorizeExternalAction()) === true;
  } catch {
    return false;
  }
}

/** 平台级执行的 ToolContext 哨兵（对齐 email-verify 先例）；只用于工具 Trace/预算归属，禁止流入 AiContext。 */
export const PLATFORM_WORKSPACE = 'platform';

/** Provider 返回的公司记录（适配器已做字段名归一，值保持原样）。 */
export interface ProviderCompanyRecord {
  externalId: string;
  name: string;
  domain?: string;
  country?: string;
  region?: string;
  industry?: string;
  employeeCount?: number;
  revenueUsd?: number;
  attributes?: Record<string, unknown>;
  /** provider 侧法人标识（税号/注册号/LEI…）——§8.4 身份消歧：无域名时按此归一，防同名同国误并。 */
  identifier?: CompanyIdentifier;
  /** 该记录字段许可（写入 field_evidence.license）——绿事实源须声明署名义务许可（如 TED='CC BY 4.0'）；缺省回退 providerKey 推断。 */
  license?: string;
  /** 公开采集留痕（PRD 8.11）：来源页/抓取时间/内容指纹/解析版本 */
  provenance?: {
    sourceUrl: string;
    fetchedAt: string;
    contentHash: string;
    parserVersion: string;
  };
}

export type DirectoryAckedCard = Readonly<{
  pageKey: string;
  pageDigest: string;
  cardKey: string;
  cardDigest: string;
}>;

export type DirectoryApprovedScanEntry = Readonly<{ slug: string; url: string; domain: string }>;
export type DirectoryObservedScanPage = Readonly<{
  key: string;
  digest: string;
  cards: readonly Readonly<{ key: string; digest: string }>[];
}>;
export type DirectoryListingScan = Readonly<{
  resume: NonNullable<DiscoveryOptions['directoryResume']>;
  admitsPage(url: string): boolean;
  observePage(page: DirectoryObservedScanPage): void;
}>;

export interface DiscoveryOptions {
  /** Activity-local check of a denied send for this exact source and protected run.
   * A match permits returning prior evidence only. It never authorizes a new call. */
  isEmployeeProtectionDenial?(error: unknown): boolean;
  /** Called only for a unique direct association catalog entry accepted by current source policy. */
  prepareAssociationDirectoryScan?(entry: DirectoryApprovedScanEntry): Promise<DirectoryListingScan | 'busy' | undefined>;
  /** Trusted Activity input from the same workspace, scan generation and currently admitted source.
   * It contains committed, per-card witnesses, never inferred name/domain matches or a page offset. */
  directoryResume?: Readonly<{
    workspaceId: string;
    runId: string;
    hasAckedCard(card: DirectoryAckedCard): boolean;
  }>;
  /** Request prefilter diagnostics for a governed L0 plan query. */
  captureProviderResults?: boolean;
  directoryCrawlDelayMs?: (url: string) => number;
  onDirectoryPageReceipt?: (receipt: import('./directory-page-receipts').DirectoryPageReceipt) => void;
  /** Activity-local time available for discovery work. Zero also signals cancellation. */
  remainingQueryMs?: () => number;
  /** Tenant Activity atomically claims one optional Companies House profile for this run. */
  reserveRegistryProfile?: (companyNumber: string) => Promise<'reserved' | 'duplicate' | 'limit' | 'closed'>;
  /** Controlled seller classification from the run's company profile. */
  sellerIndustryCode?: string | null;
  /** Trusted activity-side raw admission check; never sourced from model filters. */
  sourcePolicyCheck?: (sourceUrl: string) => Readonly<{ allowed: boolean; reasonCode?: string }>;
  /** Source Registry 中被 SUSPENDED 的域名 —— 适配器必须在爬取前跳过（DAT-011）。 */
  blockedDomains?: string[];
  /**
   * 本次 run 已经接受过的 external id（对 public_web 即域名）：同一 run 的后面几条查询经常搜到同一批站点，
   * 判站与抽取的模型调用因此重复。适配器在搜索之后、调用模型之前跳过这些候选（2026-10-28 提速）。
   */
  knownExternalIds?: string[];
  /**
   * 本次 run 所有来源已接受记录的规范化域名集合（跨来源去重）：
   * 供后跑的 public_web 和 model_web_search 跳过已知域名，不占抽取或输出名额。
   */
  knownDomains?: string[];
  /** 计划已包含独立 google_places 源时，public_web 跳过补充 Places 调用（避免同轮重复付费）。 */
  skipSupplementaryGooglePlaces?: boolean;
  /** 本次查询由同 run 计划配额挪用后允许的 google_places.discover 最大搜索次数（总付费次数不超过改前）。 */
  maxGooglePlacesDiscoverQueries?: number;
}

/**
 * 历史公开总机占位头衔。读回及联系人资格判断仍用它识别已有记录，现行公司渠道有独立的存储。
 */
export const GENERIC_CONTACT_TITLE = 'switchboard';

export interface WebsitePersonEvidenceDetails {
  readonly businessScope?: string;
  readonly materialGroups?: readonly string[];
  readonly location?: string;
  readonly languages?: readonly string[];
  readonly reportsTo?: string;
  readonly tenure?: {
    readonly appointedAt?: string;
    readonly departedAt?: string;
    readonly quote?: string;
  };
  readonly channelPurposes?: Readonly<Record<string, string>>;
  readonly pageUpdatedAt?: string;
}

export interface CompanyProcurementEvidenceInput {
  readonly supplierAccess?: 'new_supplier' | 'purchasing_contact';
  readonly kind:
    | 'supplier_portal'
    | 'procurement_form'
    | 'supplier_requirements'
    | 'tender_notice'
    | 'department_email'
    | 'switchboard'
    | 'hotline'
    | 'page_updated';
  readonly value: string;
  readonly purpose?: string;
  readonly quote?: string;
  readonly sourceUrl: string;
  readonly pageUpdatedAt?: string;
}

export interface WebsitePageBinding {
  observationDigest?: string;
  claimedTitle?: string;
  pending?: { email?: string; additionalEmails?: readonly string[]; social: string[] };
  digest: string;
  block?: string;
  status: 'CURRENT' | 'FORMER_SUSPECTED' | 'PENDING_VERIFY';
  reason: string;
  points: Record<string, string>;
  rejected: string[];
  quotes?: Record<string, string>;
  details?: WebsitePersonEvidenceDetails;
}

export interface ContactAvatarCandidate {
  source: 'website' | 'exa';
  imageUrl: string;
  pageUrl: string;
  evidence: 'named_image' | 'personal_channel' | 'same_card' | 'profile_image';
  /** Non-enumerable observation, only for rechecking image ownership. */
  matchedChannel?: { type: 'linkedin' | 'email'; value: string };
}

export interface ProviderContactRecord {
  /** Ephemeral, sensitive. Never copy into events, logs or public evidence. */
  avatarCandidate?: ContactAvatarCandidate;
  pageBinding?: WebsitePageBinding;
  /** Immutable provider document and position. Used only to replay that observation. */
  observationRef?: string;
  externalId: string;
  fullName: string;
  title?: string;
  /** 官方注册处返回的职业/职务原文（如 Companies House officer occupation）。 */
  occupation?: string;
  /** 官方注册处返回的任职日期（YYYY-MM-DD，如 Companies House officer appointed_on）。 */
  appointedOn?: string;
  seniority?: string;
  department?: string;
  email?: string;
  /** 同一人的其他已核实个人邮箱（同一精确单人卡片印有两条该员工个人邮箱时同条保留，不拆两条人）。 */
  additionalEmails?: readonly string[];
  /** Actual source of a published email when the contact identity came from another page. */
  emailSourcePage?: string;
  /** Website-derived candidate. Never enters identity resolution or counts as verified. */
  inferredEmail?: string;
  /** A directory observation can only attach to this existing roster member. */
  expectedContactId?: string;
  phone?: string;
  /** 电话细分类型（mobile | landline | voip | toll_free | unknown）。 */
  phoneType?: import('./contact-channel-types').ContactPhoneType;
  /** 纯数字分机号（1～8 位）。 */
  phoneExt?: string;
  /** 2026-12-10 负责人决定第 1 条：主电话同时作为公司热线。 */
  phoneAlsoCompanyHotline?: boolean;
  /** 主电话 7 项归属元数据（页面位置/标签状态/标签原文）。 */
  phonePageLocation?: import('./number-attribution').NumberPageLocation;
  phoneLabelStatus?: import('./number-attribution').NumberLabelStatus;
  phoneRawLabel?: string;
  /** 同一人的其他个人电话（例如名片同时印有直线座机与个人手机时两条均保留）。 */
  additionalPhones?: ReadonlyArray<{
    readonly value: string;
    readonly phoneType?: import('./contact-channel-types').ContactPhoneType;
    readonly phoneExt?: string;
    readonly alsoCompanyHotline?: boolean;
    readonly pageLocation?: import('./number-attribution').NumberPageLocation;
    readonly labelStatus?: import('./number-attribution').NumberLabelStatus;
    readonly rawLabel?: string;
  }>;
  /** 个人商务 WhatsApp（E.164 号码或官方 wa.me/message 短链）。 */
  whatsapp?: string;
  /** 2026-12-10 负责人决定第 1 条：个人 WhatsApp 同时作为公司热线。 */
  whatsappAlsoCompanyHotline?: boolean;
  whatsappPageLocation?: import('./number-attribution').NumberPageLocation;
  whatsappLabelStatus?: import('./number-attribution').NumberLabelStatus;
  whatsappRawLabel?: string;
  linkedin?: string;
  /** 个人 XING 职业主页（https://www.xing.com/profile/...）。 */
  xing?: string;
  /** 其他个人商务 IM / 社媒联系点（wechat / telegram / line / zalo / viber / kakao / instagram / facebook / x / tiktok / vk）。 */
  additionalPoints?: ReadonlyArray<{
    readonly type: Exclude<
      import('./contact-channel-types').PersonalContactPointType,
      'email' | 'phone' | 'whatsapp' | 'linkedin' | 'xing'
    >;
    readonly value: string;
    readonly alsoCompanyHotline?: boolean;
    readonly pageLocation?: import('./number-attribution').NumberPageLocation;
    readonly labelStatus?: import('./number-attribution').NumberLabelStatus;
    readonly rawLabel?: string;
  }>;
  /** 买家委员会角色分类（decision_maker/economic_buyer/technical_buyer/influencer/…），仅决策人源提供。 */
  buyingRole?: string;
  /** 是否命中卖方 ICP 目标角色（由 sellerContext 判定）。 */
  isTargetRole?: boolean;
  /** 🔴 具名人 = 个人数据（GDPR）。true 时持久化侧写 person.profile 证据留痕，下游合规门前置。 */
  personalData?: boolean;
  /** 抽取来源页（留痕/可审计）。 */
  sourcePage?: string;
  /** 观测时间（ISO-8601 字符串，写入 canonical_contact.first_seen_at/last_seen_at 与 field_evidence.fetched_at）。 */
  observedAt?: string;
  /** 来源本身发布/修改/届次时间（ISO-8601 或 YYYY[-MM[-DD]]，可空）。 */
  sourcePublishedAt?: string;
  /** PR-DC1：适配器明确已知的获取方式（缺省由持久化层按 adapterKey 推导，不确定则留空）。 */
  acquisitionMethod?: import('./contact-provenance').ContactAcquisitionMethod;
  /** PR-DC1：适配器明确已知的职位来源方式（随职位升级同步更新，用于职位权威度比较）。 */
  titleSourceMethod?: import('./contact-provenance').ContactTitleSourceMethod;
  /** PR-DC1：适配器明确已知的身份关联置信度 0..100（缺省由持久化层推导，不确定则留空）。 */
  identityConfidence?: number;
  /** PR-DC1：适配器明确证实的在职状态（社媒仅当文本明确写 Present/Current/现任 才标 CURRENT，否则留空）。 */
  affiliationStatus?: import('./contact-provenance').ContactAffiliationStatus;
  /** PR-DC1：职位明确度（CONFIRMED | CONTEXT_INFERRED | UNKNOWN_NEEDS_ENRICH）。 */
  roleStatus?: import('./contact-provenance').ContactRoleStatus;
  /**
   * 源侧稳定标识（待办 3：注册处 officer id / 专利 inventor id…）→ resolvePersonIdentity **Tier 0** 精确并；
   * 持久化时逐个写 `external_id` contactPoint（value=`${scheme}:${value}`）。缺省 → Tier 0 跳过。
   */
  externalIds?: { scheme: string; value: string }[];
  /** 该联系人字段许可（写入 field_evidence.license）——身份源须声明署名义务许可（如 CH=OGL-UK-3.0）；缺省回退 'licensed'。 */
  license?: string;
  /** 派生/待复核身份（如由清晰的 first.last@ 邮箱推出候选人名）：新建联系人时强制标 `identity.review = PENDING`。 */
  identityReview?: 'PENDING';
  /** 仅图片 OCR 产出的个人邮箱携带，由持久化层写入 `field_evidence`（标明 `image_ocr` 与时效）。 */
  emailOcrEvidence?: import('./contact-image-ocr/config').ImageOcrEvidenceMetadata;
}

/**
 * Structured, non-PII outcome for company discovery. Lets callers distinguish
 * "the query was invalid" from "the query was valid but the source had no rows"
 * without changing the strict discovery-query-receipt/v1 payload.
 */
export type DiscoveryOutcomeErrorClass = 'PARAM_INVALID' | 'EMPTY_RESULT';

export interface DiscoveryOutcome {
  errorClass: DiscoveryOutcomeErrorClass;
  reasonCode: string;
  /** Bounded, non-PII validation issues: parameter names plus at most truncated echoed values. */
  issues?: string[];
}

/** Limiter scope that held a page past its rate-limit acquire window. */
export type RateLimitDeferralScope = 'global' | 'workspace' | 'domain' | 'unknown';

/** Per-result accounting for pages deferred after a pre-dispatch rate-limit timeout. */
export interface RateLimitDeferrals {
  /** Actual page re-queues, by limiter scope. */
  requeued: Partial<Record<RateLimitDeferralScope, number>>;
  /** Pages fetched successfully after at least one re-queue. */
  recovered: number;
  /** Pages still unfetched when the query window closed. */
  dropped: number;
}

/** Activity-local observations only. Indices refer to this adapter's returned record array. */
export interface DiscoveryProviderResultItem {
  requestOrdinal: number;
  requestRank: number;
  requestSource?: 'searxng' | 'serper' | 'brave' | 'exa' | 'supplementary';
  domain?: string | null;
  name?: string;
  country?: string;
  recordIndex?: number;
  ruleCode?: string;
  registryProfile?: {
    companyNumber: string;
    sicCodes: readonly string[];
    status: RegistryProfileStatus;
  };
}

export type RegistryProfileStatus =
  | 'REGISTRY_SIC_IRRELEVANT' | 'REGISTRY_SIC_KEPT' | 'REGISTRY_SIC_MISSING' | 'REGISTRY_SIC_MIXED'
  | 'REGISTRY_PROFILE_FAILED' | 'REGISTRY_PROFILE_TIMEOUT' | 'REGISTRY_PROFILE_WINDOW_EXPIRED'
  | 'REGISTRY_PROFILE_RUN_LIMIT' | 'REGISTRY_PROFILE_ALREADY_ATTEMPTED' | 'REGISTRY_PROFILE_NOT_RESERVED'
  | 'REGISTRY_PROFILE_NUMBER_UNSUPPORTED' | 'REGISTRY_SIC_NOT_APPLICABLE';

export interface DiscoveryResult {
  records: ProviderCompanyRecord[];
  costCents: number;
  resultCapture?: {
    stage: 'PUBLIC_WEB_SEARCH' | 'PLACES_PROJECTED' | 'PLACES_PARTIAL' | 'REGISTRY_SIC_REVIEW';
    items: readonly DiscoveryProviderResultItem[];
  };
  /** Optional closed lineage for providers that advertise the v1 capability. */
  lineage?: DiscoveryCompanyResultLineageV1;
  /** Model extractions behind the result, and the ones skipped after a failed call. */
  modelExtractions?: DiscoveryModelExtractions;
  /** Directory candidates sent for L1 verification with incomplete listing evidence. */
  directoryPilotCount?: number;
  /** Aligned with records. Source and card identity come from the admitted page. */
  directoryCardTraces?: readonly import('./directory-card-evidence').DirectoryCardTrace[];
  /** Bounded listing search and crawl losses, including partial directory results. */
  directorySkips?: Partial<Record<import('./execution-envelope').DirectorySkipCode, number>>;
  retailFiltered?: number;
  /** Optional structured outcome (additive; ignored by callers that don't read it). */
  outcome?: DiscoveryOutcome;
  /** Optional non-PII degradation diagnostics (e.g. partial results returned after a per-domain hard block). */
  diagnostics?: Readonly<{
    partial?: boolean;
    blockedDomains?: readonly string[];
    blockReason?: import('./source-domain-health').BreakerDomainBlockReason;
  }>;
  /** Rate-limit deferral accounting (additive; omitted when nothing was deferred). */
  rateLimitDeferrals?: RateLimitDeferrals;
}

export interface CompanyAttributesPatch {
  readonly sourceKey: string;
  readonly attributes: Record<string, unknown>;
  readonly country?: string;
  readonly sourceUrl?: string;
  readonly license?: string;
}

export interface ContactDiscoveryResult {
  contacts: ProviderContactRecord[];
  /**
   * S1（PR-3）：官网实名员工超过 `MAX_CONTACTS_PER_DISCOVERY_ADAPTER`（25）时的追加分批列表；
   * 每批长度 <= 25，由 `contact-discovery-core` 分批落入 `canonical_contact`，避免超 25 人被降级丢姓名。
   */
  additionalContactBatches?: ProviderContactRecord[][];
  costCents: number;
  /** Adapter-internal diagnostics (e.g. social fetch/blocked counters) — summed into run stats. */
  diagnostics?: Record<string, number>;
  directoryEvidence?: Array<{ url: string; text: string }>;
  /**
   * A1（2026-11-08）：公司级联系方式（Impressum 法定公开的 role 邮箱/总机/联系表单）。
   * 由 contact-discovery-core 在同一事务内经 suppression 过滤后写入 company_contact_channel
   *（A4 的写入器与分级纪律）；personal 邮箱由装配层保证不会出现在这里。
   */
  companyChannels?: import('./company-contact-channel').CompanyChannelInput[];
  /** 公司级采购入口与页面更新等原文证据（供应商资质要求、招标公告、门户/表单用途原句等），落入 company FieldEvidence。 */
  companyEvidence?: CompanyProcurementEvidenceInput[];
  /**
   * 工商注册/权威身份源在发现联系人时同步拿到的公司登记事实（如 Companies House 的 SIC/成立日/注册地址，
   * INPI 的 NAF/成立日/人数档位/地址）。由 contact-discovery-core 在同一事务内按 F1 4 级权威合并落库。
   */
  companyAttributesPatch?: CompanyAttributesPatch;
  /**
   * N5 PR-A：挂不了唯一自然人、或因手机号/号码型 IM 不可明文存储的「官网公布号码」栏候选（`COMPANY_HOTLINE` / `UNVERIFIED`），
   * 由 `contact-discovery-core` 扣除本轮全站已挂人个人号后同事务加密写入 `company_contact_number`。
   */
  publishedNumbers?: import('./company-contact-number').PublishedNumberWriteInput[];
  /**
   * N2M：本适配器在已核对页面（如 `/team`）确认归属到具体自然人名下的个人独占电话与渠道键，
   * 供 `contact-discovery-core` 在入库前对其他适配器（如 `public_web`）的公司渠道做跨页二次扣减。
   */
  claimedPersonalPhoneE164s?: readonly string[];
  claimedPersonalChannelKeys?: readonly string[];
}

/** 联系人发现的卖方上下文（用于买家角色分类；可选，缺省则通用分类）。 */
export interface ContactDiscoveryContext {
  /** Scope an optional OCR opt-out to this run without changing the process-wide feature switch. */
  disableContactImageOcr?: boolean;
  cachedPages?: { companyPages: string[]; directoryPages: string[] };
  /** 公司已核实或已落库的规范网站入口（`attributes.web_origins`），供官网联系人适配器直接复用。 */
  webOrigins?: import('./web-origin').CompanyWebOriginsAttribute | null;
  /** 进程内瞬时首页预抓 HTML（仅由本次规范入口解析产出，绝不落库或跨空间共享）。 */
  prefetchedHomepage?: import('./web-origin').PrefetchedHomepageResult;
  /** M5：同一家公司在 L2 并发官网联系人适配器（decision_maker / public_web）间共用的拦截记录器。 */
  websiteDomainHealth?: import('./source-domain-health').SourceDomainHealthTracker;
  /** M5：官网联系人适配器观测到本公司 401/403/429 或 WAF 拦截时回调通知持久化。 */
  onWebsiteBlocked?: (trigger: import('./web-origin').PassiveReResolveTrigger) => void;
  /** 已知公司总机/渠道电话列表（S7：社媒摘要解析时排除与公司总机相同的号码）。 */
  companyPhones?: readonly string[];
  seller?: string;
  targetRoles?: string[];
  offering?: string;

  /** N2M：同公司跨适配器（public_web / decision_maker）内存级 `(canonicalUrl, htmlSha256)` 单飞去重缓存。 */
  pageContactModelMemo?: Map<
    string,
    Promise<import('./page-person-contact-model-extractor').PageContactExtractionOutcome>
  >;
  /** N2M：同公司跨适配器共享的人员联系方式模型预算（10 块 / 4 页 / 150¢）。 */
  companyPersonModelBudget?: import('./page-person-contact-model-extractor').CompanyPersonContactModelBudget;
  /** N2M：单次 L2 运行级共享的人员联系方式模型预算（120 块 / 1,500¢）。 */
  runPersonModelBudget?: import('./page-person-contact-model-extractor').RunPersonContactModelBudget;
}

/**
 * 探测人名邮箱（personalData）= 处理可识别自然人数据（GDPR Art.14）。需**合法性基础**（Art.6）留痕。
 * 职能邮箱（role，info@/sales@…）非个人数据（Recital 14），无需 basis。见合规红线 §10.3。
 */
export type LawfulBasisKind = 'legitimate_interest' | 'consent' | 'contract' | 'legal_obligation';
export interface LawfulBasis {
  basis: LawfulBasisKind;
  /** LIA / 工单 / 合同 / 同意记录的引用（可审计）。 */
  ref?: string;
  note?: string;
  /** 谁在何时断言此 basis（默认由发起验证的 user + 时间填充）。 */
  recordedBy?: string;
  recordedAt?: string;
}

export interface EmailVerdict {
  /** BLOCKED = 合规门拦截（人名邮箱无合法性基础），**未做任何网络探测**。 */
  status: 'VALID' | 'RISKY' | 'INVALID' | 'BLOCKED';
  detail?: string;
  costCents: number;
  /** 探测时的邮箱分级（留痕）。 */
  kind?: 'role' | 'personal';
  /** 探测人名邮箱所依据的合法性基础（写入 field_evidence）。 */
  lawfulBasis?: LawfulBasis;
}

/** 公司发现类 Provider（trade_data / b2b / registry / public_intelligence / industry_data）。 */
export interface CompanyDiscoveryAdapter {
  key: string;
  classes: SourceClass[];
  readonly companyResultLineage?: 'discovery-company-result-lineage/v1';
  /**
   * The adapter reads the resolved taxonomy executeQuery injects into the query filters
   * (`_industryQids`, `_osmTags`, `_industryCodes`, `_countryQid`, `_countryCode`) before its
   * built-in vocabulary. executeQuery calls the taxonomy model for a query only when at least
   * one routed adapter declares this; public_web and the registries match on their own terms.
   */
  readonly consumesResolvedTaxonomy?: boolean;
  discoverCompanies(query: CompanyDiscoveryQuery, ctx: ExecutionContext, opts?: DiscoveryOptions,
  ): Promise<DiscoveryResult>;
}

/** 联系人发现（Waterfall 第 5 步：仅对高价值企业购买联系人）。sellerCtx 可选（旧实现忽略即可，非破坏性）。 */
export interface ContactDiscoveryAdapter {
  key: string;
  discoverContacts(
    company: {
      verifiedUkNumber?: string;
      fdaRegistrationNumber?: string;
      tedPublicationNumber?: string;
      name: string;
      domain?: string;
      country?: string;
      postalCode?: string;
      city?: string;
    },
    ctx: ExecutionContext,
    sellerCtx?: ContactDiscoveryContext,
  ): Promise<ContactDiscoveryResult>;
}

/**
 * 邮箱验证上下文（可选）。两层用途：
 *  - **ToolBroker 归属**：SMTP 出网走闸门时的预算/Trace 归属（workspaceId / runId）。
 *  - **合规门**（GDPR）：探测人名邮箱前的分级 + 合法性基础。缺基础且未开开关 → 门拦截，不探测。
 */
export interface EmailVerifyContext {
  workspaceId?: string;
  runId?: string;
  /** 调用方已知的分级（role / personal）；省略则验证器用本地部分自行分级。 */
  kind?: 'role' | 'personal';
  /** 人名邮箱的合法性基础（显式标记）。缺失且未开开关 → 门拦截 BLOCKED，不探测。 */
  lawfulBasis?: LawfulBasis;
  /** 显式开关：无 lawfulBasis 也允许探测人名邮箱（默认 false；命中仍留痕）。 */
  allowPersonalWithoutBasis?: boolean;
  /** 该地址是否已在禁联名单（suppression）——命中则一律不探测。 */
  suppressed?: boolean;
  /** Rechecked before direct MX lookup and passed to ToolBroker for SMTP. */
  authorizeExternalAction?: () => Promise<boolean>;
  /** Closed ledger receipt callback; a returned SMTP receipt must never be discarded. */
  onDurableReceipt?: (
    producerId: string,
    receipt: DurableExecutionReceipt,
  ) => void;
}

/** 邮箱验证（发送前实时验证，PRD 7.4.7）。 */
export interface EmailVerificationAdapter {
  key: string;
  verifyEmail(email: string, ctx?: EmailVerifyContext): Promise<EmailVerdict>;
}

/** 富集适配器的输入：已归一的 canonical 公司最小画像。 */
export interface CompanyEnrichmentInput {
  name: string;
  domain?: string;
  country?: string;
  region?: string;
  vatId?: string;
  legalName?: string;
  /** 公司已落库的规范网站入口（`attributes.web_origins`），供信号富集适配器直接复用。 */
  webOrigins?: import('./web-origin').CompanyWebOriginsAttribute | null;
}

/**
 * 富集结果。matched=false 表示未命中或置信不足 → 不写入 canonical（绝不贴错）。
 * attributes 命名空间化并入 canonical.attributes；命中的字段各自留 field_evidence。
 */
export interface EnrichmentResult {
  manufacturerEvidence?: import('./manufacturer-network-evidence').ManufacturerNetworkEvidence;
  matched: boolean;
  confidence: number; // 0..1
  attributes: Record<string, unknown>;
  provenance?: {
    sourceUrl: string;
    fetchedAt: string;
    contentHash: string;
    parserVersion: string;
  };
  costCents: number;
}

/**
 * 公司富集类 Provider（PRD 7.4.7 Waterfall 富化段）：对已归一的公司补充
 * 结构化属性（法律身份、母子关系、编码…）。与发现相反 —— 输入是公司、输出是增量。
 */
export interface CompanyEnrichmentAdapter {
  key: string;
  enrichCompany(input: CompanyEnrichmentInput, ctx: ExecutionContext): Promise<EnrichmentResult>;
}
