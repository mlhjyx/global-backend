import { PublicHttpScope } from '../../adapters/public-http-pool';
import {
  isContactSourceTimeout,
  remainingContactSourceBudgetMs,
  withContactRenderBudget,
} from '../../execution-limits/contact-source-clock';
import { isCrawlRateLimitDeferredError } from '../../execution-limits/crawl-rate-limit-fence';
import { bindWebsitePeople, retainUnassignedNumbers } from './website-page-binding';
import { isBusinessRoleMailbox, classifyContactEmail } from '../contact-classifier';
import type { CompanyChannelInput } from '../company-contact-channel';
import { collectWebsitePersonalEmails } from './website-mailbox';
import { prepareWebsitePage } from './website-page-snapshot';
import { createHash } from 'node:crypto';
import { ModelGateway } from '../../model-gateway/model-gateway';
import { getTask } from '../../ai-tasks/task-registry';
import {
  ExtractedPerson,
  type ExtractedWebsitePageMetadata,
  extractPeopleFromPage,
  looksLikeOrganizationName,
} from './contact-extraction';
import { normalizeBuyerDepartment } from '../../enrichment/buyer-contact';
import { classifyContactBuyingRole, prioritizeBuyingCommitteeContacts } from '../../enrichment/buying-committee';
import { extractStatutoryDirectorsFromHtml } from '../impressum/statutory-director-extract';
import { isCompanyWebsitePageUrl, isStatutoryDisclosurePageUrl, rankLegalPageLinks } from '../impressum/find-legal-pages';
import {
  isJunkContactCandidate,
  isThirdPartyCompanyAttribution,
} from './contact-quality-filter';
import { cleanDiscoveredContactTitle, inferTitleFromPageContext } from './team-context-title';
import type { ContactPhoneType } from '../contact-channel-types';
import type { PublishedNumberWriteInput } from '../company-contact-number';
import { safePageUrl } from '../impressum/collect-company-channels';
import {
  normalizeNumberSourceType,
  type NumberLabelStatus,
  type NumberPageLocation,
} from '../number-attribution';
import type {
  PersonAdditionalPointType,
  StructuredPersonCard,
  StructuredPersonPhone,
} from '../shared-contact-channel-extractor';
import {
  extractPageContactsWithModelGate,
  type CompanyPersonContactModelBudget,
  type PageContactExtractionOutcome,
  type RunPersonContactModelBudget,
} from '../page-person-contact-model-extractor';
import {
  hasInPagePersonChannelConflict,
  normEvalName,
} from '../page-person-contact-verifier';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import { isCrawl4aiRenderEmptyHtml, type CrawlResult } from '../../adapters/web-crawler';
import { stripHtml } from '../../adapters/html-visible-text';
import type { HttpGetOutput } from '../../tools/source-tools';
import { extractSameSiteLinks } from '../../adapters/site-links';
import { isPublicHttpTransportFailure } from '../../adapters/guarded-http';
import {
  isAllowedByRobots,
  type RobotsDependencies,
} from '../../adapters/robots';
import {
  composeBeforePhysicalWireWithDomainBreaker,
  findDomainCircuitBlockedError,
} from '../../adapters/robots-allowlist';
import type { PublicUrlResolver } from '../../adapters/url-guard';
import type { DirectoryPageFetch } from '../directory-page-receipts';
import {
  classifyFetchHealthOutcome,
  classifyHttpGetHealthOutcome,
  classifyRenderedHtmlHealthOutcome,
  isBreakerDomainBlockSignal,
  outcomeFromBlockSignal,
  resolveBlockSignalFromError,
  SourceDomainHealthTracker,
  type BreakerDomainBlockReason,
} from '../source-domain-health';
import {
  type CompanyProcurementEvidenceInput,
  ContactDiscoveryAdapter,
  ContactDiscoveryContext,
  ContactDiscoveryResult,
  ExecutionContext,
} from '../provider-contract';
import {
  DECISION_MAKER_EXTRACT_CONCURRENCY,
  MAX_CONTACTS_PER_DISCOVERY_ADAPTER,
  MAX_DECISION_MAKER_PAGES,
} from '../execution-envelope';
import type { RuntimeTelemetry } from '../../model-runtime/types';
import { isExecutionControlError } from '../../execution-limits/execution-control-error';
import {
  peoplePageText,
  fixedPathsForCompany,
  probeGuessedPeoplePageHttpFirst,
  probeSitemapPeopleUrls,
  stripHtmlToVisibleText,
} from './decision-maker-paths';
import {
  blockSignalToPassiveReResolveTrigger,
  collectVerifiedWebOrigins,
  getCompanyWebOriginReadView,
  resolveWebOriginViaBroker,
  type CompanyWebOriginsAttribute,
  type PassiveReResolveTrigger,
  type PrefetchedHomepageResult,
  type WebOriginEntry,
} from '../web-origin';

const PARSER_VERSION = 'decision_maker/v1';
const DOM_CARD_PARSER_VERSION = 'decision_maker_dom/v1';
const MODEL_PERSON_CONTACTS_PARSER_VERSION = 'decision_maker_person_model/v1';
const STATUTORY_PARSER_VERSION = 'statutory-director/v1';
const MAX_STATUTORY_HTML_CHARS = 300_000;

/** 页面文本是否值得发一次抽取（与逐页抓取的 120 字符门一致）。 */
function hasPeopleText(text: string | null): text is string {
  return typeof text === 'string' && text.trim().length >= 120;
}

/** 人物页优先级（Impressum/法律声明最高；然后管理层/团队/关于/联系，兼容德/意/西/法/葡/荷/英/日/韩）。 */
// Score complete navigation labels or path segments. Product slugs such as
// "condensate-management" describe equipment even when the host is a buyer.
const PEOPLE_PATTERNS = [
  { re: /^(?:(?:our |senior |executive |corporate )?(?:management|leadership)(?: team| board)?|(?:our )?executives?|board(?: of directors)?|vorstand|geschäftsführ(?:er|ung)|geschaeftsfuehr(?:er|ung)|geschäftsleitung|geschaeftsleitung|direktion|direzione|dirigenza|dirección|direccion)$/iu, w: 95 },
  { re: /^(?:(?:our |meet (?:the |our )?)?(?:team|people|staff)|ansprechpartner|mitarbeiter|equipo|équipe|equipe|persone)$/iu, w: 85 },
  { re: /^(?:about(?: us)?|who we are|our company|branches|company profile|über uns|ueber uns|unternehmen|chi siamo|azienda|quienes somos|a propos|à propos|over ons|sobre(?: nós)?|empresa)$/iu, w: 70 },
  { re: /^(?:kontakt|contact(?: us)?|contatti|contacto|contato)$/iu, w: 60 },
];

/**
 * 从原始 HTML 抽同站锚点（www 不敏感、去 query/hash、相对链接按 base 解析）。
 * 为什么需要：crawl4ai 的 markdown 会丢掉导航栏/JS 菜单里的链接——M5 评估里多家
 * 公司的 Impressum 在原始 HTML 有、markdown 里没有，固定路径又全是 404
 * （如 `/ando-technik/impressum/`、`common/info/impressum.html` 这类非标准路径）。
 * 保留站点给出的原始路径形态（含尾斜杠）：同一路径的两种写法可能内容不同（M5：
 * michalowski-gmbh.de 无尾斜杠形态回 39 字节反爬空壳），去重按归一化键。
 */
const MAX_ANCHOR_HTML_CHARS = 1_000_000;

function peopleNavigation(
  html: string,
  baseUrl: string,
  companyDomain?: string,
  verifiedOrigins?: readonly string[],
  targetRoles?: readonly string[],
) {
  const base = new URL(baseUrl);
  const anchorsByKey = new Map<string, { url: string; w: number }>();
  // 线性扫描：逐标签找 `<a` → 最近的 `>`，属性正则在单个标签内跑。
  // 正则 `[^>]*` 在未闭合/恶意的 3MB 页面上是 O(n²)（实测 384KB 即 ~66s），
  // 会把事件循环卡死——不可信的抓取结果不能走回溯正则。
  const bounded = html.slice(0, MAX_ANCHOR_HTML_CHARS);
  const lower = bounded.toLowerCase();
  let cursor = 0;
  while (cursor < bounded.length) {
    const start = lower.indexOf('<a', cursor);
    if (start === -1) break;
    const after = bounded[start + 2];
    cursor = start + 2;
    // `<article`、`<aside` 等不是锚点。
    if (after !== undefined && !/[\s>/]/.test(after)) continue;
    const end = bounded.indexOf('>', start + 2);
    if (end === -1) break;
    const tag = bounded.slice(start, end + 1);
    cursor = end + 1;
    const m = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    if (!m) continue;
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!raw || raw.startsWith('#') || /^(mailto|tel|javascript):/i.test(raw)) continue;
    try {
      const url = new URL(raw, base);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
      const admitted = companyDomain
        ? isCompanyWebsitePageUrl(url.href, companyDomain, verifiedOrigins)
        : url.hostname.replace(/^www\./, '') === base.hostname.replace(/^www\./, '');
      if (!admitted) continue;
      url.hash = '';
      if (!/^\?lang=[a-z]{2}(?:-[a-z]{2})?$/iu.test(url.search)) url.search = '';
      const href = url.toString();
      const key = href.replace(/\/$/, '');
      if (!key || key === baseUrl.replace(/\/$/, '')) continue;
      // 同一页的两种写法都出现时优先带尾斜杠的形态（Map 保持首次出现的顺序）。
      const existing = anchorsByKey.get(key);
      const label = bounded.slice(end + 1, end + 321).split(/<\/a\s*>|<a\s/iu, 1)[0]!.replace(/<[^>]*>/gu, ' ');
      const w = scorePeoplePageUrl(href, label, targetRoles);
      const preferred = existing && (!href.endsWith('/') || existing.url.endsWith('/')) ? existing.url : href;
      anchorsByKey.set(key, { url: preferred, w: Math.max(existing?.w ?? 0, w) });
    } catch {
      // unparseable href — ignore
    }
  }
  return [...anchorsByKey.values()];
}

export function extractAnchorsFromHtml(html: string, baseUrl: string): string[] {
  return peopleNavigation(html, baseUrl).map(item => item.url);
}

/** 两个主机是否同一可注册域（末两段，忽略 www 大小写）：停车页/过期域名的跨站
 *  跳转不配当「公司首页的最终地址」。 */
export function sameRegistrableHost(a: string, b: string): boolean {
  const tail = (host: string): string =>
    host.toLowerCase().replace(/^www\./, '').split('.').slice(-2).join('.');
  return tail(a) === tail(b);
}

/** 人物页优先级打分（纯函数，可测）：岗位与组织图优先，0 表示无人物页信号。 */
export function scorePeoplePageUrl(url: string, label = '', targetRoles: readonly string[] = []): number {
  if (isStatutoryDisclosurePageUrl(url)) return 100;
  let parsed: URL;
  let segments: string[];
  try {
    parsed = new URL(url, 'https://company.invalid');
    segments = parsed.pathname.split('/').filter(Boolean).map((segment) =>
      decodeURIComponent(segment)
        .replace(/\.(?:html?|php|aspx?)$/iu, '')
        .replace(/([a-z\p{Ll}])([A-Z\p{Lu}])/gu, '$1 $2')
        .replace(/[-_]+/gu, ' ')
        .toLowerCase(),
    );
  } catch { return 0; }
  if (segments.some(segment => /^(?:products?|product categor(?:y|ies)|catalog(?:ue)?|collections?|shop|services?|industries|careers?|privacy)$/u.test(segment))) return 0;
  const texts = [segments.at(-1) ?? '', label.replace(/\s+/gu, ' ').trim()];
  const procurement = /^(?:(?:for |our |potential )?suppliers?|supplier (?:portal|contact|information)|lieferanten(?:portal|information)?|einkauf|purchasing|procurement|acquisti|fornitori)$/iu;
  if (texts.some(t => procurement.test(t))) {
    return !targetRoles.length || targetRoles.some(t => classifyContactBuyingRole(t).department === 'procurement' ||
      /procurement|purchas|sourcing|采购/iu.test(t)) ? 110 : 86;
  }
  if (texts.some(t => /\b(?:org(?:ani[sz]ation(?:al)?)?\s*chart|organigramm\p{L}*)\b|组织图|組織図/iu.test(t))) return 105;
  if (texts.some(t => /^(?:contact info(?:rmation)?|contacts|contact persons?|yhteyshenkil[öo]t)$/iu.test(t))) return 81;
  if (texts.some(t => /^(?:operations|operating|supply chain)$/iu.test(t))) {
    const hasContactOrCompanyParent = segments.slice(0, -1).some((s) =>
      /^(?:contact(?:s| us)?|kontakt|contatti|contacto|contato|team|people|company|about(?: us)?|unternehmen|azienda)$/iu.test(s),
    );
    const wantsOps = targetRoles.some((t) => {
      const dept = classifyContactBuyingRole(t).department;
      return dept === 'procurement' || dept === 'operations' || dept === 'engineering' ||
        /operation|supply|purchas|procure|manufactur|采购|生产|运营/iu.test(t);
    });
    return wantsOps || hasContactOrCompanyParent ? 81 : 0;
  }
  if (texts.some(t => /^(?:engineering|technical (?:team|contacts?))$/iu.test(t)) &&
      targetRoles.some(t => /engineering|technical|技术/iu.test(t))) return 106;
  const base = PEOPLE_PATTERNS.find(({ re }) => texts.some(text => re.test(text)))?.w ?? 0;
  if (base) return base;
  const isEnglishSwitch =
    parsed.searchParams.get('lang')?.toLowerCase() === 'en' ||
    /\/en\/?$/iu.test(parsed.pathname);
  return /^(?:en|english)$/iu.test(texts[1]!) && isEnglishSwitch ? 45 : 0;
}


export interface DecisionMakerContact {
  avatarCandidate?: import('../provider-contract').ContactAvatarCandidate;
  pageBinding?: import('../provider-contract').WebsitePageBinding;
  affiliationStatus?: import('../contact-provenance').ContactAffiliationStatus;
  sourcePublishedAt?: string;
  appointedOn?: string;
  modelSource?: ExtractedPerson;
  fullName: string;
  title?: string;
  email?: string;
  additionalEmails?: readonly string[];
  emailSourcePage?: string;
  phone?: string;
  phoneType?: ContactPhoneType;
  phoneExt?: string;
  phoneAlsoCompanyHotline?: boolean;
  phonePageLocation?: NumberPageLocation;
  phoneLabelStatus?: NumberLabelStatus;
  phoneRawLabel?: string;
  additionalPhones?: readonly StructuredPersonPhone[];
  whatsapp?: string;
  whatsappAlsoCompanyHotline?: boolean;
  whatsappPageLocation?: NumberPageLocation;
  whatsappLabelStatus?: NumberLabelStatus;
  whatsappRawLabel?: string;
  linkedin?: string;
  xing?: string;
  additionalPoints?: ReadonlyArray<{
    readonly type: PersonAdditionalPointType;
    readonly value: string;
    readonly alsoCompanyHotline?: boolean;
    readonly pageLocation?: NumberPageLocation;
    readonly labelStatus?: NumberLabelStatus;
    readonly rawLabel?: string;
  }>;
  department?: string;
  seniority?: string;
  buyingRole?: string;
  isTargetRole: boolean;
  personalData: true; // 具名人一律个人数据 → 下游合规门（GDPR lawful basis）前置
  sourcePage: string;
  contentHash: string;
  observationRef?: string;
  parserVersion: string;
  roleStatus?: 'CONFIRMED' | 'CONTEXT_INFERRED' | 'UNKNOWN_NEEDS_ENRICH';
}

type ExtractedPeople = { people?: ExtractedPerson[] };

/**
 * 决策人抽取 Provider（获客命门：找对的人，不是 info@）。
 * 对高价值公司抓 Impressum/管理层/团队/联系页 → LLM 抽取**具名人 + 职务 + 邮箱** 并按
 * 买家委员会角色分类（对齐卖方 ICP 目标角色）。Impressum 是合规金矿（德国依法公示总经理）。
 *
 * 合规：只抽页面明确出现的人/邮箱（不推断、不编造）；具名人一律标 personalData=true，
 * 交下游 lawful-basis / suppression 门决定能否触达（尤其出海 EU）。robots 禁抓即放弃。
 */
export class DecisionMakerProvider {
  readonly key = 'decision_maker';

  constructor(private readonly deps: {
    gateway: ModelGateway;
    broker?: ExecutionBroker;
    runtimeTelemetry?: RuntimeTelemetry;
    robotsResolver?: PublicUrlResolver;
  },
  ) {}

  private robotDepsFor(
    ctx: ExecutionContext,
    beforePhysicalWire?: () => Promise<void>,
  ): RobotsDependencies {
    return {
      authorizeExternalAction: ctx.authorizeExternalAction,
      signal: ctx.signal,
      ...(beforePhysicalWire ? { beforePhysicalWire } : {}),
      ...(this.deps.robotsResolver ? { resolve: this.deps.robotsResolver } : {}),
    };
  }

  private log(msg: string): void {

    console.log(`[decision_maker] ${msg}`);
  }

  /** 工具出网上下文：真租户/run 归属 + taskContractId 绑定（allowedTools 白名单生效点）。 */
  private toolCtx(ctx: ExecutionContext, taskContractId: string): ToolContext {
    return { ...ctx, taskContractId };
  }

  /**
   * @param company.domain 目标公司域名
   * @param ctx 执行上下文（真租户/run 归属，贯穿 LLM 与工具出网）
   * @param sellerContext 卖方/ICP 摘要 + 目标买家角色（用于判 is_target_role），可选
   */
  async findDecisionMakers(
    company: { domain: string; name?: string; country?: string },
    ctx: ExecutionContext,
    sellerContext?: {
      seller?: string;
      target_roles?: string[];
      offering?: string;
      webOrigins?: CompanyWebOriginsAttribute | null;
      prefetchedHomepage?: PrefetchedHomepageResult;
      websiteDomainHealth?: SourceDomainHealthTracker;
      onWebsiteBlocked?: (trigger: PassiveReResolveTrigger) => void;
      pageContactModelMemo?: Map<string, Promise<PageContactExtractionOutcome>>;
      companyPersonModelBudget?: CompanyPersonContactModelBudget;
      runPersonModelBudget?: RunPersonContactModelBudget;
      personModelCollector?: {
        claimedPhoneE164s: Set<string>;
        claimedChannelKeys: Set<string>;
        publishedNumbers: PublishedNumberWriteInput[];
        companyChannels?: CompanyChannelInput[];
        companyEvidence?: CompanyProcurementEvidenceInput[];
        diagnostics: Record<string, number>;
      };
    },
  ): Promise<DecisionMakerContact[]> {
    // 无闸门 = 不允许原始出网（绝不绕过 ToolBroker）→ 诚实降级空结果。
    if (!this.deps.broker) {
      this.log('skip: broker unavailable (fail-closed, no raw egress)');
      return [];
    }
    const domainHealth = sellerContext?.websiteDomainHealth ?? new SourceDomainHealthTracker();
    let liveWebsiteAllowed = !domainHealth.isDomainBlocked(company.domain);
    const notifyBlocked = (signal: BreakerDomainBlockReason, scope: 'homepage' | 'subpage') => {
      sellerContext?.onWebsiteBlocked?.(blockSignalToPassiveReResolveTrigger(signal, scope));
    };
    const beforePhysicalWire = composeBeforePhysicalWireWithDomainBreaker(
      domainHealth,
      company.domain,
    );
    const pageCtx = { ...ctx, publicHttpScope: new PublicHttpScope(ctx.workspaceId, 'contact.find_decision_makers') };
    const peopleToolCtx: ToolContext = {
      ...this.toolCtx(pageCtx, 'contact.find_decision_makers'),
      purpose: ['discovery', 'enrichment'],
      beforePhysicalWire,
    };

    // 统一读取或经 ToolBroker (`web_origin.resolve`) 解析公司规范网站入口；
    // 非 LIVE 或域熔断时绝不发实时出网请求，但允许在合规前提下消费已有首页预取或缓存正文（ROBOTS_DISALLOWED / 禁联 / 策略拒绝除外）。
    let originEntry: WebOriginEntry | undefined;
    let activeWebOrigins: CompanyWebOriginsAttribute | undefined = sellerContext?.webOrigins ?? undefined;
    let prefetchedHomepage = sellerContext?.prefetchedHomepage;
    let ownSiteCacheAllowed = (domainHealth.entryFor(company.domain)?.blocks.robots ?? 0) === 0;
    const cachedView = getCompanyWebOriginReadView(sellerContext?.webOrigins);
    if (cachedView?.fresh) {
      originEntry = cachedView.entry;
      activeWebOrigins = cachedView.webOrigins;
      if (!cachedView.usable || !cachedView.entryUrl || !cachedView.canonicalOrigin) {
        liveWebsiteAllowed = false;
        if (cachedView.entry.status === 'ROBOTS_DISALLOWED') {
          ownSiteCacheAllowed = false;
        }
      }
    } else if (liveWebsiteAllowed) {
      try {
        const resolved = await resolveWebOriginViaBroker({
          broker: this.deps.broker,
          toolContext: peopleToolCtx,
          domain: company.domain,
          existingWebOrigins: sellerContext?.webOrigins,
          prefetchHomepageHtml: true,
        });
        if (resolved.kind === 'suppressed') {
          this.log(`skip ${company.domain}: web_origin suppressed`);
          return [];
        }
        originEntry = resolved.entry;
        activeWebOrigins = resolved.webOrigins;
        if (
          resolved.entry.status !== 'LIVE' ||
          !resolved.entry.entryUrl ||
          !resolved.entry.canonicalOrigin
        ) {
          liveWebsiteAllowed = false;
          if (resolved.entry.status === 'ROBOTS_DISALLOWED') {
            ownSiteCacheAllowed = false;
          }
        } else {
          prefetchedHomepage ??= resolved.prefetchedHomepage;
        }
      } catch (error) {
        if (isExecutionControlError(error)) throw error;
        if (isCrawlRateLimitDeferredError(error)) {
          domainHealth.recordRateLimit(company.domain, error.nextRetryAtMs, error.httpStatus, error.attempt);
          liveWebsiteAllowed = false;
        } else if (error instanceof ToolPolicyDenied) {
          this.log(`skip ${company.domain}: policy denied`);
          return [];
        } else {
          liveWebsiteAllowed = false;
        }
      }
    }

    const verifiedOrigins = collectVerifiedWebOrigins(activeWebOrigins);
    const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
    const robotDeps = this.robotDepsFor(ctx, beforePhysicalWire);

    let selection: { pages: { url: string; guessed: boolean }[]; homeUrl: string; homeText: string | null; homeHtml: string | null };
    if (liveWebsiteAllowed && originEntry?.entryUrl && originEntry.canonicalOrigin) {
      // 1) 选人物页：直接从规范入口出发，首页链接按 people-pattern 打分 + 匹配国别语种的固定路径兜底
      selection = await this.selectPeoplePages(
        company.domain,
        originEntry.entryUrl,
        originEntry.canonicalOrigin,
        originEntry,
        verifiedOriginsOpt,
        prefetchedHomepage,
        pageCtx,
        company.country,
        domainHealth,
        notifyBlocked,
        beforePhysicalWire,
        sellerContext?.target_roles,
      );
      if (domainHealth.isDomainBlocked(company.domain) && !hasPeopleText(selection.homeText)) return [];
    } else {
      if (!ownSiteCacheAllowed) {
        this.log(`skip ${company.domain}: web_origin non-live and cache reuse disallowed`);
        return [];
      }
      if (peopleToolCtx.authorizeExternalAction && !(await peopleToolCtx.authorizeExternalAction())) {
        return [];
      }
      const policy = await this.deps.broker.checkSourcePolicy('http.get', company.domain, peopleToolCtx.purpose);
      if (!policy.allowed) {
        return [];
      }
      const fallbackHomeUrl = originEntry?.entryUrl ?? originEntry?.seedUrl ?? `https://${company.domain}/`;
      let homeUrl = fallbackHomeUrl;
      let homeText: string | null = null;
      let homeHtml: string | null = null;
      if (
        prefetchedHomepage?.html &&
        isCompanyWebsitePageUrl(prefetchedHomepage.finalUrl, company.domain, verifiedOriginsOpt)
      ) {
        homeUrl = prefetchedHomepage.finalUrl || fallbackHomeUrl;
        const text = stripHtmlToVisibleText(prefetchedHomepage.html.slice(0, MAX_STATUTORY_HTML_CHARS));
        if (hasPeopleText(text)) {
          homeText = text;
          if (/<(?:html|body|head|!doctype)\b/iu.test(prefetchedHomepage.html)) {
            homeHtml = prefetchedHomepage.html.slice(0, 3_000_000);
          }
        }
      } else if (ctx.artifactSubject) {
        try {
          const cached = await this.cachedContactText(
            fallbackHomeUrl, { ...peopleToolCtx, beforePhysicalWire: undefined }, company.domain, verifiedOriginsOpt,
          );
          if (hasPeopleText(cached)) {
            homeText = cached;
          }
        } catch (err) {
          if (isExecutionControlError(err)) throw err;
        }
      }
      if (!hasPeopleText(homeText)) return [];
      selection = { pages: [], homeUrl, homeText, homeHtml };
    }
    if (!selection.pages.length && !hasPeopleText(selection.homeText)) return [];

    const runPagePersonModel = async (
      html: string | undefined,
      pageUrl: string,
      pageKind: 'impressum' | 'contact_page' | 'homepage' | 'team_page' | 'other',
      existingKnownPeopleCount: number,
    ): Promise<PageContactExtractionOutcome | undefined> => {
      if (!html) return undefined;
      const outcome = await extractPageContactsWithModelGate({
        verifiedOrigins: verifiedOriginsOpt,
        html,
        pageUrl,
        companyName: company.name,
        companyDomain: company.domain,
        countryHint: company.country,
        sourceOrigin: 'own_website',
        pageKind,
        existingKnownPeopleCount,
        gateway: this.deps.gateway,
        ctx,
        runtimeTelemetry: this.deps.runtimeTelemetry,
        pageMemo: sellerContext?.pageContactModelMemo,
        companyBudget: sellerContext?.companyPersonModelBudget,
        runBudget: sellerContext?.runPersonModelBudget,
        remainingSourceMs: () => remainingContactSourceBudgetMs() ?? Number.POSITIVE_INFINITY,
      });
      if (sellerContext?.personModelCollector) {
        for (const ph of outcome.claimedPersonalPhoneE164s) {
          sellerContext.personModelCollector.claimedPhoneE164s.add(ph);
        }
        for (const k of outcome.claimedPersonalChannelKeys) {
          sellerContext.personModelCollector.claimedChannelKeys.add(k);
        }
        const safeUrl = safePageUrl(pageUrl);
        const pageSourceType = normalizeNumberSourceType(pageKind);
        for (const pn of outcome.publishedNumbers) {
          const pnUrl = safePageUrl(pn.sourceUrl ?? pageUrl) ?? safeUrl;
          if (!pnUrl) continue;
          sellerContext.personModelCollector.publishedNumbers.push({
            channel: pn.channel,
            value: pn.value,
            ...(pn.phoneType ? { phoneType: pn.phoneType } : {}),
            ...(pn.phoneExt ? { phoneExt: pn.phoneExt } : {}),
            attributionScope: pn.attributionScope,
            unassignedReason: pn.unassignedReason,
            labelStatus: pn.labelStatus,
            ...(pn.labelStatus === 'explicit_label' && pn.rawLabel ? { rawLabel: pn.rawLabel } : {}),
            pageLocation: pn.pageLocation,
            sourceType: pageSourceType,
            sourceUrl: pnUrl,
            attributionMethod: pn.attributionMethod,
            credibilityTier: pn.credibilityTier,
            confidence: pn.confidence,
          });
        }
        const diag = sellerContext.personModelCollector.diagnostics;
        if (outcome.telemetry.dispatchedChunks > 0) {
          diag.person_contact_model_triggered_pages =
            (diag.person_contact_model_triggered_pages ?? 0) + 1;
          diag.person_contact_model_dispatched_chunks =
            (diag.person_contact_model_dispatched_chunks ?? 0) + outcome.telemetry.dispatchedChunks;
          diag.person_contact_model_cost_cents =
            (diag.person_contact_model_cost_cents ?? 0) +
            Math.round(outcome.telemetry.costCents * 100) / 100;
        }
        if (outcome.mode === 'whitelist_fallback' && outcome.fallbackReason) {
          diag.person_contact_model_fallback_pages =
            (diag.person_contact_model_fallback_pages ?? 0) + 1;
        }
        if (outcome.telemetry.programmingErrorCount > 0) {
          diag.person_contact_model_programming_errors =
            (diag.person_contact_model_programming_errors ?? 0) +
            outcome.telemetry.programmingErrorCount;
        }
      }
      return outcome;
    };

    // 2) 礼貌顺序抓页 + 并行 LLM 抽取（最多 4 页、并发 <= DECISION_MAKER_EXTRACT_CONCURRENCY），
    // 按原页序确定性合流；单源超时触发时保留已完成页面的全部结果。
    const observations: DecisionMakerContact[] = [];
    const pagesToProcess = selection.pages.slice(0, MAX_DECISION_MAKER_PAGES);
    interface CompletedPageSlot {
      readonly observations: DecisionMakerContact[];
      readonly publishedNumbers: PublishedNumberWriteInput[];
      readonly companyChannels: CompanyChannelInput[];
      readonly companyEvidence: CompanyProcurementEvidenceInput[];
    }
    const completedSlots = new Array<CompletedPageSlot | undefined>(pagesToProcess.length);
    const pendingExtractTasks: Promise<void>[] = [];
    let activeExtractCount = 0;
    const extractWaiters: Array<() => void> = [];
    const acquireExtractSlot = async (): Promise<void> => {
      if (activeExtractCount < DECISION_MAKER_EXTRACT_CONCURRENCY) {
        activeExtractCount += 1;
        return;
      }
      await new Promise<void>((resolve) => {
        extractWaiters.push(resolve);
      });
      activeExtractCount += 1;
    };
    const releaseExtractSlot = (): void => {
      activeExtractCount = Math.max(0, activeExtractCount - 1);
      const next = extractWaiters.shift();
      if (next) next();
    };
    let fatalError: unknown = undefined;

    const launchPageTask = (work: () => Promise<void>): void => {
      const task = (async () => {
        await acquireExtractSlot();
        try {
          if (ctx.signal?.aborted) return;
          await work();
        } catch (err) {
          if (!isContactSourceTimeout(err, ctx.signal)) {
            fatalError ??= err;
          }
        } finally {
          releaseExtractSlot();
        }
      })();
      pendingExtractTasks.push(task);
    };

    try {
      for (let pageIndex = 0; pageIndex < pagesToProcess.length; pageIndex += 1) {
        const page = pagesToProcess[pageIndex]!;
        if (ctx.signal?.aborted || domainHealth.isDomainBlocked(company.domain)) break;
        let robotsAllowed = false;
        try {
          robotsAllowed = await isAllowedByRobots(page.url, robotDeps);
        } catch (robotsErr) {
          if (findDomainCircuitBlockedError(robotsErr)) break;
          throw robotsErr;
        }
        if (domainHealth.isDomainBlocked(company.domain)) break;
        if (!robotsAllowed) continue;
        if (isStatutoryDisclosurePageUrl(page.url)) {
          if (ctx.artifactSubject && isCompanyWebsitePageUrl(page.url, company.domain, verifiedOriginsOpt)) {
            const disclosure = await this.fetchStatutoryPage(
              page.url,
              company.domain,
              peopleToolCtx,
              verifiedOriginsOpt,
              domainHealth,
              notifyBlocked,
            );
            if (domainHealth.isDomainBlocked(company.domain)) break;
            if (disclosure) {
              const slotIdx = pageIndex;
              launchPageTask(async () => {
                const statutory = extractStatutoryDirectorsFromHtml(disclosure.html, disclosure.url)
                  .map((entry) => {
                    const roleCls = classifyContactBuyingRole(entry.role, { statutoryExecutive: true });
                    return {
                      full_name: entry.name,
                      title: entry.role,
                      seniority: roleCls.seniority,
                      buying_role: roleCls.buyingRole,
                      is_target_role: roleCls.isTargetRole,
                    };
                  });
                const disclosureOutcome = await runPagePersonModel(
                  disclosure.html,
                  disclosure.url,
                  'impressum',
                  statutory.length,
                );
                const slotObs: DecisionMakerContact[] = [];
                const slotPublished: PublishedNumberWriteInput[] = [];
                const slotChannels: CompanyChannelInput[] = [];
                const slotEvidence: CompanyProcurementEvidenceInput[] = [];
                this.collectPeople(
                  slotObs,
                  statutory,
                  disclosure.url,
                  disclosure.html,
                  company,
                  STATUTORY_PARSER_VERSION,
                  disclosure.html,
                  verifiedOriginsOpt,
                  disclosureOutcome,
                  sellerContext?.personModelCollector ? slotPublished : undefined,
                  sellerContext?.personModelCollector ? slotChannels : undefined,
                  sellerContext?.personModelCollector ? slotEvidence : undefined,
                );
                completedSlots[slotIdx] = {
                  observations: slotObs,
                  publishedNumbers: slotPublished,
                  companyChannels: slotChannels,
                  companyEvidence: slotEvidence,
                };
              });
            }
          }
          continue;
        }
        const fetched = await this.fetchPeoplePage(
          page,
          company.domain,
          ctx,
          peopleToolCtx,
          verifiedOriginsOpt,
          domainHealth,
          notifyBlocked,
        );
        if (fetched?.blocked || domainHealth.isDomainBlocked(company.domain)) break;
        if (!fetched || !hasPeopleText(fetched.text)) continue;

        const sourceUrl = fetched.finalUrl ?? page.url;
        const diagnostics = sellerContext?.personModelCollector?.diagnostics;
        if (diagnostics && fetched.truncatedChars) {
          diagnostics.people_text_truncated_chars = (diagnostics.people_text_truncated_chars ?? 0) + fetched.truncatedChars;
          diagnostics.people_text_next_offset = fetched.nextOffset ?? fetched.text.length;
        }
        const slotIdx = pageIndex;
        const subpageKind = /\/(?:contact(?:-us)?|kontakt|contacto|contato|contatti|nous-contacter|iletisim)(?:\/|$|[.?#])/iu.test(
          sourceUrl,
        )
          ? 'contact_page'
          : 'team_page';
        launchPageTask(async () => {
          let pageMeta: ExtractedWebsitePageMetadata | undefined;
          const people = await this.extract(sourceUrl, fetched.text, ctx, sellerContext, company, (meta) => {
            pageMeta = meta;
          });
          if (ctx.signal?.aborted && people.length === 0) return;
          const pageOutcome = await runPagePersonModel(
            fetched.html,
            sourceUrl,
            subpageKind,
            people.length,
          );
          const slotObs: DecisionMakerContact[] = [];
          const slotPublished: PublishedNumberWriteInput[] = [];
          const slotChannels: CompanyChannelInput[] = [];
          const slotEvidence: CompanyProcurementEvidenceInput[] = [];
          this.collectPeople(
            slotObs,
            people,
            sourceUrl,
            fetched.text,
            company,
            PARSER_VERSION,
            fetched.html,
            verifiedOriginsOpt,
            pageOutcome,
            sellerContext?.personModelCollector ? slotPublished : undefined,
            sellerContext?.personModelCollector ? slotChannels : undefined,
            sellerContext?.personModelCollector ? slotEvidence : undefined,
            pageMeta,
          );
          completedSlots[slotIdx] = {
            observations: slotObs,
            publishedNumbers: slotPublished,
            companyChannels: slotChannels,
            companyEvidence: slotEvidence,
          };
        });
      }
    } catch (error) {
      if (!isContactSourceTimeout(error, ctx.signal)) {
        fatalError ??= error;
      }
    } finally {
      if (pendingExtractTasks.length > 0) {
        await Promise.allSettled(pendingExtractTasks);
      }
      for (const slot of completedSlots) {
        if (!slot) continue;
        observations.push(...slot.observations);
        if (sellerContext?.personModelCollector) {
          sellerContext.personModelCollector.publishedNumbers.push(...slot.publishedNumbers);
          sellerContext.personModelCollector.companyChannels?.push(...slot.companyChannels);
          sellerContext.personModelCollector.companyEvidence?.push(...slot.companyEvidence);
        }
      }
    }
    if (fatalError !== undefined) throw fatalError;
    // 2b) 兜底：小站把团队/决策人直接铺在首页（M5：jaeckel-ohg.de 的 geschäftsführende
    // Gesellschafter 只在首页团队区块出现，Impressum 反倒没有具名人）。选定的人物页
    // 一个人都没抽到时，抽取已抓到的首页文本本身。
    const homeText = selection.homeText;
    if (!ctx.signal?.aborted && observations.length === 0 && hasPeopleText(homeText)) {

      const resolvedHomeHtml =
        selection.homeHtml ??
        (liveWebsiteAllowed && !domainHealth.isDomainBlocked(company.domain)
          ? await this.fetchOptionalPageHtml(
              selection.homeUrl,
              company.domain,
              ctx,
              peopleToolCtx,
              verifiedOriginsOpt,
              domainHealth,
              notifyBlocked,
            )
          : undefined);
      const pageText = resolvedHomeHtml
        ? peoplePageText(resolvedHomeHtml, selection.homeUrl, homeText).text : homeText.slice(0, 30_000);
      let homeMeta: ExtractedWebsitePageMetadata | undefined;
      const people = await this.extract(selection.homeUrl, pageText, ctx, sellerContext, company, (meta) => {
        homeMeta = meta;
      });
      const homeOutcome = await runPagePersonModel(
        resolvedHomeHtml ?? undefined,
        selection.homeUrl,
        'homepage',
        people.length,
      );
      this.collectPeople(
        observations,
        people,
        selection.homeUrl,
        pageText,
        company,
        PARSER_VERSION,
        resolvedHomeHtml ?? undefined,
        verifiedOriginsOpt,
        homeOutcome,
        sellerContext?.personModelCollector?.publishedNumbers,
        sellerContext?.personModelCollector?.companyChannels,
        sellerContext?.personModelCollector?.companyEvidence,
        homeMeta,
      );
    }
    this.log(
      `✓ ${company.domain}: ${observations.length} named observations (${observations.filter((p) => p.isTargetRole).length} target-role)`,
    );
    const ordered = prioritizeBuyingCommitteeContacts(observations);
    const seen = new Set<string>();
    return ordered.sort((a, b) => Number(b.affiliationStatus === 'CURRENT') - Number(a.affiliationStatus === 'CURRENT'))
      .filter(p => {
        const key = JSON.stringify([p.sourcePage, p.pageBinding?.block, normEvalName(p.fullName), p.title,
          p.email, p.phone, p.phoneExt, p.whatsapp, p.linkedin, p.xing, p.additionalPhones, p.additionalPoints]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, MAX_CONTACTS_PER_DISCOVERY_ADAPTER);
  }

  /** 保留每一页的独立观测。身份判定在持久化事务内执行。 */
  private collectPeople(
    observations: DecisionMakerContact[],
    people: ExtractedPerson[],
    sourcePage: string,
    text: string,
    company: { domain: string; name?: string; country?: string },
    parserVersion = PARSER_VERSION,
    html?: string,
    verifiedOrigins?: readonly string[],
    pageOutcome?: PageContactExtractionOutcome,
    published?: PublishedNumberWriteInput[],
    companyChannels?: CompanyChannelInput[],
    companyEvidence?: CompanyProcurementEvidenceInput[],
    pageMeta?: ExtractedWebsitePageMetadata,
  ): void {
    const pagePeople: DecisionMakerContact[] = [];
    const contentHash = createHash('sha256').update(html || text).digest('hex');

    const outcomeCards: readonly StructuredPersonCard[] = pageOutcome?.people ?? [];
    const cardsByName = new Map<string, Array<{ readonly idx: number; readonly card: StructuredPersonCard }>>();
    for (let idx = 0; idx < outcomeCards.length; idx += 1) {
      const card = outcomeCards[idx]!;
      const k = normEvalName(card.fullName);
      if (!k) continue;
      let bucket = cardsByName.get(k);
      if (!bucket) {
        bucket = [];
        cardsByName.set(k, bucket);
      }
      bucket.push({ idx, card });
    }
    const matchedCardIndices = new Set<number>();

    const addresses = collectWebsitePersonalEmails(
      company.domain,
      sourcePage,
      text,
      html,
      verifiedOrigins,
    );
    const sourceUrl = safePageUrl(sourcePage);
    if (companyChannels && sourceUrl && html && isCompanyWebsitePageUrl(sourcePage, company.domain, verifiedOrigins)) {
      const snapshot = prepareWebsitePage(html, sourcePage, company.domain);
      for (const value of snapshot.allEmails) {
        if (!isBusinessRoleMailbox(value) || snapshot.anchorConflicts.has(value) || companyChannels.some(c => c.value === value)) continue;
        const { emailType } = classifyContactEmail(value);
        if (emailType === 'personal') continue;
        companyChannels.push({ channel: 'email', value, emailType: emailType === 'other' ? 'role' : emailType,
          sourceUrl, sourceType: parserVersion === STATUTORY_PARSER_VERSION ? 'impressum' : 'contact_page' });
      }
    }
    for (const [index, p] of people.entries()) {
      const name = p.full_name?.trim();
      if (!name) continue;
      const nameKey = normEvalName(name);
      const modelPersonalEmail = p.channels?.find(
        (ch) => ch.kind === 'email' && (ch.owner_scope ?? 'personal') === 'personal' && ch.value,
      )?.value?.trim().toLowerCase();
      const claimedEmail = p.email?.trim().toLowerCase() ?? modelPersonalEmail;
      const bucket = nameKey ? cardsByName.get(nameKey) : undefined;
      const matchedEntry = bucket?.find(
        (entry) =>
          !matchedCardIndices.has(entry.idx) &&
          (bucket.length === 1 || !hasInPagePersonChannelConflict({ email: claimedEmail }, entry.card)),
      );
      const outcomeCard = matchedEntry?.card;

      const domEmail =
        outcomeCard?.email && addresses.includes(outcomeCard.email) ? outcomeCard.email : undefined;
      // The claim is only a candidate. The page binder must locate its owner before emission.
      const email = domEmail ?? (claimedEmail && addresses.includes(claimedEmail) ? claimedEmail : undefined);

      const explicitTitle =
        (!outcomeCard?.titleFromSectionContext
          ? cleanDiscoveredContactTitle(outcomeCard?.title, name)
          : undefined) ?? cleanDiscoveredContactTitle(p.title, name);
      const sectionContextTitle =
        !explicitTitle && outcomeCard?.titleFromSectionContext
          ? cleanDiscoveredContactTitle(outcomeCard.title, name)
          : undefined;
      const contextTitle = !explicitTitle
        ? sectionContextTitle ??
          (parserVersion !== STATUTORY_PARSER_VERSION
            ? inferTitleFromPageContext(name, text, company)
            : undefined)
        : undefined;
      const rawTitle = explicitTitle ?? contextTitle;

      // N2M 方式 A：所有电话/分机/WhatsApp/IM 从已核对 `outcomeCard` 或 `prompt-v2` 带引文核验的 `modelSource.channels` 挂载
      const primaryPhone = outcomeCard?.phone;
      const primaryPhoneType = outcomeCard?.phone ? outcomeCard.phoneType : undefined;
      const primaryPhoneExt = outcomeCard?.phone ? outcomeCard.phoneExt : undefined;
      const additionalPhones: StructuredPersonPhone[] = [...(outcomeCard?.additionalPhones ?? [])];
      const hasModelChannelSignal = Boolean(p.channels?.some((ch) => Boolean(ch.value?.trim())));

      if (isJunkContactCandidate({
        fullName: name,
        title: rawTitle,
        email,
        phone: primaryPhone ?? outcomeCard?.whatsapp ?? (hasModelChannelSignal ? 'channel' : undefined),
        requireSignalOrTitle: true,
      })) continue;
      if (
        parserVersion !== STATUTORY_PARSER_VERSION &&
        !p.employment_status &&
        isThirdPartyCompanyAttribution(
          { title: rawTitle, evidence: p.evidence, email: p.email },
          company,
        )
      ) {
        continue;
      }
      if (matchedEntry) matchedCardIndices.add(matchedEntry.idx);
      const deterministicRole = classifyContactBuyingRole(
        [rawTitle, p.business_scope].filter(Boolean).join(' '),
        { country: company.country },
      );
      // 过滤把纯公司名误抽进职位字段的脏数据（如 "GOLDBECK SOLAR Group"），但保留合法职位（如 "CFO der GOLDBECK SOLAR GmbH"）。
      const cleanedTitle =
        rawTitle && deterministicRole.track === 'other' && looksLikeOrganizationName(rawTitle)
          ? undefined
          : rawTitle;
      const roleStatus: 'CONFIRMED' | 'CONTEXT_INFERRED' | 'UNKNOWN_NEEDS_ENRICH' =
        !cleanedTitle
          ? 'UNKNOWN_NEEDS_ENRICH'
          : explicitTitle
            ? 'CONFIRMED'
            : 'CONTEXT_INFERRED';
      const comparedCardTitle = !outcomeCard?.titleFromSectionContext ? outcomeCard?.title : undefined;
      const agrees = !comparedCardTitle || normEvalName(comparedCardTitle) === normEvalName(p.title ?? '');
      const effectiveTargetRole = agrees ? (p.is_target_role ?? deterministicRole.isTargetRole) : deterministicRole.isTargetRole;
      const effectiveBuyingRole = (agrees && p.buying_role) || deterministicRole.buyingRole;
      const effectiveSeniority = (agrees && p.seniority) || deterministicRole.seniority;
      const effectiveDepartment = (agrees && normalizeBuyerDepartment(p.department)) || deterministicRole.department || undefined;
      pagePeople.push({
        modelSource: parserVersion === STATUTORY_PARSER_VERSION ? undefined : p,
        fullName: outcomeCard && outcomeCard.fullName.length > name.length ? outcomeCard.fullName : name,
        title: cleanedTitle,
        email,
        ...(email ? { emailSourcePage: sourcePage } : {}),
        phone: primaryPhone,
        ...(primaryPhone && primaryPhoneType ? { phoneType: primaryPhoneType } : {}),
        ...(primaryPhone && primaryPhoneExt ? { phoneExt: primaryPhoneExt } : {}),
        ...(primaryPhone && outcomeCard?.phoneAlsoCompanyHotline
          ? { phoneAlsoCompanyHotline: true }
          : {}),
        ...(primaryPhone && outcomeCard?.phonePageLocation
          ? { phonePageLocation: outcomeCard.phonePageLocation }
          : {}),
        ...(primaryPhone && outcomeCard?.phoneLabelStatus
          ? { phoneLabelStatus: outcomeCard.phoneLabelStatus }
          : {}),
        ...(primaryPhone && outcomeCard?.phoneRawLabel
          ? { phoneRawLabel: outcomeCard.phoneRawLabel }
          : {}),
        ...(additionalPhones.length > 0 ? { additionalPhones } : {}),
        ...(outcomeCard?.whatsapp ? { whatsapp: outcomeCard.whatsapp } : {}),
        ...(outcomeCard?.whatsapp && outcomeCard.whatsappAlsoCompanyHotline
          ? { whatsappAlsoCompanyHotline: true }
          : {}),
        ...(outcomeCard?.whatsapp && outcomeCard.whatsappPageLocation
          ? { whatsappPageLocation: outcomeCard.whatsappPageLocation }
          : {}),
        ...(outcomeCard?.whatsapp && outcomeCard.whatsappLabelStatus
          ? { whatsappLabelStatus: outcomeCard.whatsappLabelStatus }
          : {}),
        ...(outcomeCard?.whatsapp && outcomeCard.whatsappRawLabel
          ? { whatsappRawLabel: outcomeCard.whatsappRawLabel }
          : {}),
        ...(outcomeCard?.linkedin ? { linkedin: outcomeCard.linkedin } : {}),
        ...(outcomeCard?.xing ? { xing: outcomeCard.xing } : {}),
        ...(outcomeCard?.additionalPoints?.length ? { additionalPoints: outcomeCard.additionalPoints } : {}),
        department: effectiveDepartment,
        seniority: effectiveSeniority,
        buyingRole: effectiveBuyingRole,
        isTargetRole: effectiveTargetRole,
        personalData: true,
        sourcePage,
        contentHash,
        observationRef: JSON.stringify([sourcePage, contentHash, parserVersion, index]),
        parserVersion:
          pageOutcome?.mode === 'model_verified' &&
          Boolean(
            primaryPhone ||
              outcomeCard?.whatsapp ||
              outcomeCard?.additionalPoints?.length,
          )
            ? MODEL_PERSON_CONTACTS_PARSER_VERSION
            : parserVersion,
        roleStatus,
      });
    }

    // 补收 `deepseek-flash` 漏掉的非拉丁/表格/多卡同名联系人（来自已核对 `pageOutcome.people`）
    const cardParserVersion =
      pageOutcome?.mode === 'model_verified'
        ? MODEL_PERSON_CONTACTS_PARSER_VERSION
        : DOM_CARD_PARSER_VERSION;
    for (let cardIdx = 0; cardIdx < outcomeCards.length; cardIdx += 1) {
      if (matchedCardIndices.has(cardIdx)) continue;
      const card = outcomeCards[cardIdx]!;
      const k = normEvalName(card.fullName);
      if (!k) continue;
      const domEmail =
        card.email && addresses.includes(card.email) ? card.email : undefined;
      const hasChannel = Boolean(
        card.title || domEmail ||
          card.phone ||
          card.whatsapp ||
          card.linkedin ||
          card.xing ||
          card.additionalPoints?.length,
      );
      if (!hasChannel) continue;
      const cleanedTitle = cleanDiscoveredContactTitle(card.title, card.fullName);
      if (
        isJunkContactCandidate({
          fullName: card.fullName,
          title: cleanedTitle,
          email: domEmail,
          phone: card.phone ?? card.whatsapp,
          requireSignalOrTitle: true,
        })
      ) {
        continue;
      }
      const roleCls = classifyContactBuyingRole(cleanedTitle, { country: company.country });
      const channelDigest = createHash('sha256')
        .update([k, card.phone ?? '', card.phoneExt ?? '', card.whatsapp ?? '', domEmail ?? ''].join('|'), 'utf8')
        .digest('hex')
        .slice(0, 12);
      pagePeople.push({
        fullName: card.fullName,
        title: cleanedTitle,
        ...(domEmail ? { email: domEmail, emailSourcePage: sourcePage } : {}),
        ...(card.phone ? { phone: card.phone } : {}),
        ...(card.phone && card.phoneType ? { phoneType: card.phoneType } : {}),
        ...(card.phone && card.phoneExt ? { phoneExt: card.phoneExt } : {}),
        ...(card.phone && card.phoneAlsoCompanyHotline ? { phoneAlsoCompanyHotline: true } : {}),
        ...(card.phone && card.phonePageLocation ? { phonePageLocation: card.phonePageLocation } : {}),
        ...(card.phone && card.phoneLabelStatus ? { phoneLabelStatus: card.phoneLabelStatus } : {}),
        ...(card.phone && card.phoneRawLabel ? { phoneRawLabel: card.phoneRawLabel } : {}),
        ...(card.additionalPhones?.length ? { additionalPhones: card.additionalPhones } : {}),
        ...(card.whatsapp ? { whatsapp: card.whatsapp } : {}),
        ...(card.whatsapp && card.whatsappAlsoCompanyHotline
          ? { whatsappAlsoCompanyHotline: true }
          : {}),
        ...(card.whatsapp && card.whatsappPageLocation
          ? { whatsappPageLocation: card.whatsappPageLocation }
          : {}),
        ...(card.whatsapp && card.whatsappLabelStatus
          ? { whatsappLabelStatus: card.whatsappLabelStatus }
          : {}),
        ...(card.whatsapp && card.whatsappRawLabel
          ? { whatsappRawLabel: card.whatsappRawLabel }
          : {}),
        ...(card.linkedin ? { linkedin: card.linkedin } : {}),
        ...(card.xing ? { xing: card.xing } : {}),
        ...(card.additionalPoints?.length ? { additionalPoints: card.additionalPoints } : {}),
        department: roleCls.department || undefined,
        seniority: roleCls.seniority,
        buyingRole: roleCls.buyingRole,
        isTargetRole: roleCls.isTargetRole,
        personalData: true,
        sourcePage,
        contentHash,
        observationRef: JSON.stringify([sourcePage, contentHash, cardParserVersion, cardIdx, channelDigest]),
        parserVersion: cardParserVersion,
        roleStatus: !cleanedTitle
          ? 'UNKNOWN_NEEDS_ENRICH'
          : card.titleFromSectionContext
            ? 'CONTEXT_INFERRED'
            : 'CONFIRMED',
      });
    }
    const isStatutory = parserVersion === STATUTORY_PARSER_VERSION;
    let avatarExcludedNames: string[] | undefined;
    if (process.env.CONTACT_AVATAR_ENABLED === 'true' && html && !isStatutory) {
      const acceptedNames = new Set(pagePeople.map(person => normEvalName(person.fullName)));
      avatarExcludedNames = [
        ...outcomeCards.map(card => card.fullName),
        ...people.flatMap(person => person.full_name ? [person.full_name] : []),
      ].filter(name => !acceptedNames.has(normEvalName(name)));
    }
    const bound = bindWebsitePeople(
      { url: sourcePage, text, html },
      pagePeople,
      company,
      verifiedOrigins,
      isStatutory,
      addresses,
      {
        companyChannels,
        publishedNumbers: published,
        companyEvidence,
        companyEntries: pageMeta?.companyEntries,
        avatarExcludedNames,
        pageUpdatedAt: pageMeta?.pageUpdatedAt,
        pageUpdatedQuote: pageMeta?.pageUpdatedQuote,
        sourceType: isStatutory ? 'impressum' : 'team_page',
        channelSourceType: isStatutory ? 'impressum' : 'contact_page',
      },
    );
    if (published) retainUnassignedNumbers(published, outcomeCards, bound, sourcePage,
      isStatutory ? 'impressum' : 'team_page');
    observations.push(...bound);
  }

  private async fetchStatutoryPage(
    url: string,
    domain: string,
    ctx: ToolContext,
    verifiedOrigins?: readonly string[],
    domainHealth?: SourceDomainHealthTracker,
    notifyBlocked?: (signal: BreakerDomainBlockReason, scope: 'homepage' | 'subpage') => void,
  ): Promise<{ html: string; url: string } | null> {
    if (domainHealth?.isDomainBlocked(domain)) return null;
    try {
      const { data } = await this.deps.broker!.invoke<{ url: string }, HttpGetOutput>('http.get', { url, ...(ctx.signal ? { respectRobots: true } : {}) }, ctx);
      const outcome = classifyHttpGetHealthOutcome({
        status: data.status,
        ok: data.ok,
        blocked: data.blocked,
        html: data.text,
        url: data.finalUrl || url,
      });
      if (outcome.blockSignal === 'rate_limit') {
        domainHealth?.recordAttempt(domain, outcome);
        return null;
      }
      if (isBreakerDomainBlockSignal(outcome.blockSignal)) {
        domainHealth?.recordAttempt(domain, outcome);
        notifyBlocked?.(outcome.blockSignal, 'subpage');
        return null;
      }
      if (!data.ok || data.blocked || !data.text || !data.finalUrl ||
        !isCompanyWebsitePageUrl(data.finalUrl, domain, verifiedOrigins)) return null;
      const final = rankLegalPageLinks([data.finalUrl], { includePrivacy: true })[0];
      if (final?.kind !== 'impressum') return null;
      return { html: data.text.slice(0, MAX_STATUTORY_HTML_CHARS), url: final.url };
    } catch (error) {
      if (isCrawlRateLimitDeferredError(error)) {
        domainHealth?.recordRateLimit(domain, error.nextRetryAtMs, error.httpStatus, error.attempt);
        return null;
      }
      if (findDomainCircuitBlockedError(error)) return null;
      if (!isPublicHttpTransportFailure(error) && isExecutionControlError(error)) throw error;
      const sig = resolveBlockSignalFromError(error);
      if (isBreakerDomainBlockSignal(sig)) {
        domainHealth?.recordAttempt(domain, outcomeFromBlockSignal(sig));
        notifyBlocked?.(sig, 'subpage');
      }
      return null;
    }
  }

  private async cachedContactText(
    url: string,
    toolCtx: ToolContext,
    companyDomain: string,
    verifiedOrigins?: readonly string[],
  ): Promise<string> {
    const { data } = await this.deps.broker!.invoke<{ url: string; contactCacheOnly: 'fresh' }, CrawlResult>(
      'crawl4ai.fetch', { url, contactCacheOnly: 'fresh' }, toolCtx,
    );
    // Legacy cache entries may omit the final URL. Never relabel a known foreign response.
    if (!isCompanyWebsitePageUrl(data.url || url, companyDomain, verifiedOrigins)) return '';
    return data.text.slice(0, 30_000);
  }

  private async fetchOptionalPageHtml(
    url: string,
    companyDomain: string,
    ctx: ExecutionContext,
    toolCtx: ToolContext,
    verifiedOrigins?: readonly string[],
    domainHealth?: SourceDomainHealthTracker,
    notifyBlocked?: (signal: BreakerDomainBlockReason, scope: 'homepage' | 'subpage') => void,
  ): Promise<string | undefined> {
    if (!ctx.artifactSubject || domainHealth?.isDomainBlocked(companyDomain)) return undefined;
    try {
      const { data } = await this.deps.broker!.invoke<{ url: string }, HttpGetOutput>(
        'http.get',
        { url, ...(ctx.signal ? { respectRobots: true } : {}) },
        toolCtx,
      );
      const outcome = classifyHttpGetHealthOutcome({
        status: data.status,
        ok: data.ok,
        blocked: data.blocked,
        html: data.text,
        url: data.finalUrl || url,
      });
      if (outcome.blockSignal === 'rate_limit') {
        domainHealth?.recordAttempt(companyDomain, outcome);
        return undefined;
      }
      if (isBreakerDomainBlockSignal(outcome.blockSignal)) {
        domainHealth?.recordAttempt(companyDomain, outcome);
        notifyBlocked?.(outcome.blockSignal, 'subpage');
        return undefined;
      }
      if (
        !data.ok ||
        data.blocked ||
        !data.text ||
        !data.finalUrl ||
        !isCompanyWebsitePageUrl(data.finalUrl, companyDomain, verifiedOrigins) ||
        !/<(?:html|body|head|!doctype|div|p|section|article|main|a\b)/iu.test(data.text.slice(0, 65_536))
      ) {
        return undefined;
      }
      return data.text.slice(0, 3_000_000);
    } catch (err) {
      if (isCrawlRateLimitDeferredError(err)) {
        domainHealth?.recordRateLimit(companyDomain, err.nextRetryAtMs, err.httpStatus, err.attempt);
        return undefined;
      }
      if (findDomainCircuitBlockedError(err)) return undefined;
      if (!isPublicHttpTransportFailure(err) && isExecutionControlError(err)) throw err;
      const sig = resolveBlockSignalFromError(err);
      if (isBreakerDomainBlockSignal(sig)) {
        domainHealth?.recordAttempt(companyDomain, outcomeFromBlockSignal(sig));
        notifyBlocked?.(sig, 'subpage');
      }
      return undefined;
    }
  }

  private async fetchPeoplePage(
    page: { url: string; guessed: boolean },
    companyDomain: string,
    ctx: ExecutionContext,
    toolCtx: ToolContext,
    verifiedOrigins?: readonly string[],
    domainHealth?: SourceDomainHealthTracker,
    notifyBlocked?: (signal: BreakerDomainBlockReason, scope: 'homepage' | 'subpage') => void,
  ): Promise<{ text: string; html?: string; blocked?: true; finalUrl?: string; truncatedChars?: number; nextOffset?: number } | null> {
    if (domainHealth?.isDomainBlocked(companyDomain)) return { text: '', blocked: true };
    if (ctx.signal && ctx.artifactSubject) {
      const cached = await this.cachedContactText(page.url, toolCtx, companyDomain, verifiedOrigins);
      if (hasPeopleText(cached)) {
        const html = await this.fetchOptionalPageHtml(page.url, companyDomain, ctx, toolCtx, verifiedOrigins, domainHealth, notifyBlocked);
        return html ? { ...peoplePageText(html, page.url, cached), html } : { text: cached };
      }
    }
    const attemptedHttpFirst = Boolean((page.guessed || ctx.signal) && ctx.artifactSubject);
    let probeFinalUrl: string | undefined;
    if (attemptedHttpFirst) {
      const probe = await probeGuessedPeoplePageHttpFirst(
        this.deps.broker!,
        page.url,
        toolCtx,
        !page.guessed,
        {
          companyDomain,
          verifiedOrigins,
          domainHealth,
          onBlocked: (sig) => notifyBlocked?.(sig, 'subpage'),
        },
      );
      if (probe.kind === 'blocked') return { text: '', blocked: true };
      if (probe.kind === 'skip_not_found') return null;
      if (probe.kind === 'text') return probe;
      probeFinalUrl = probe.finalUrl;
    }
    if (domainHealth?.isDomainBlocked(companyDomain)) return { text: '', blocked: true };
    const renderTargetUrl = probeFinalUrl ?? page.url;
    if (attemptedHttpFirst) {
      try {
        const rendered = await withContactRenderBudget(ctx.signal, signal =>
          this.deps.broker!.invoke<{ url: string }, { url: string; html: string; robotsBlocked?: boolean }>(
            'crawl4ai.render', { url: renderTargetUrl },
            { ...toolCtx, signal, ...(probeFinalUrl ? { preResolvedRenderUrl: probeFinalUrl } : {}) },
          ));
        const renderOutcome = classifyRenderedHtmlHealthOutcome({
          html: rendered.data.html,
          robotsBlocked: rendered.data.robotsBlocked,
          url: rendered.data.url || renderTargetUrl,
        });
        if (isBreakerDomainBlockSignal(renderOutcome.blockSignal)) {
          domainHealth?.recordAttempt(companyDomain, renderOutcome);
          notifyBlocked?.(renderOutcome.blockSignal, 'subpage');
          return { text: '', blocked: true };
        }
        if (rendered.data.robotsBlocked) return null;
        if (!isCrawl4aiRenderEmptyHtml(rendered.data.html) &&
            isCompanyWebsitePageUrl(rendered.data.url, companyDomain, verifiedOrigins)) {
          const rawHtml = rendered.data.html.slice(0, 3_000_000);
          const prepared = peoplePageText(rawHtml, rendered.data.url);
          if (hasPeopleText(prepared.text)) return { ...prepared, html: rawHtml, finalUrl: rendered.data.url };
          const plain = stripHtml(rawHtml).slice(0, 30_000);
          if (hasPeopleText(plain)) return { text: plain, html: rawHtml };
          if (domainHealth?.isDomainBlocked(companyDomain)) return { text: '', blocked: true };
          try {
            let observedFetch: DirectoryPageFetch | undefined;
            const crawled = await withContactRenderBudget(ctx.signal, signal =>
              this.deps.broker!.invoke<{ url: string }, CrawlResult>('crawl4ai.fetch', { url: page.url }, {
                ...toolCtx,
                signal,
                onPageFetchHealth: (observed) => { observedFetch = observed; },
              }));
            if (observedFetch) {
              const fetchOutcome = classifyFetchHealthOutcome(observedFetch);
              if (fetchOutcome.blockSignal === 'rate_limit') {
                domainHealth?.recordAttempt(companyDomain, fetchOutcome);
                return { text: '', blocked: true };
              }
              if (isBreakerDomainBlockSignal(fetchOutcome.blockSignal)) {
                domainHealth?.recordAttempt(companyDomain, fetchOutcome);
                notifyBlocked?.(fetchOutcome.blockSignal, 'subpage');
                return { text: '', blocked: true };
              }
            }
            if (isCompanyWebsitePageUrl(crawled.data.url, companyDomain, verifiedOrigins)) {
              const crawledText = crawled.data.text.slice(0, 30_000);
              if (hasPeopleText(crawledText)) return { text: crawledText, html: rawHtml };
            }
          } catch (crawlErr) {
            if (isCrawlRateLimitDeferredError(crawlErr)) {
              domainHealth?.recordRateLimit(companyDomain, crawlErr.nextRetryAtMs, crawlErr.httpStatus, crawlErr.attempt);
              return { text: '', blocked: true };
            }
            if (findDomainCircuitBlockedError(crawlErr)) return { text: '', blocked: true };
            if (isExecutionControlError(crawlErr)) throw crawlErr;
          }
          return null;
        }
      } catch (err) {
        if (isCrawlRateLimitDeferredError(err)) {
          domainHealth?.recordRateLimit(companyDomain, err.nextRetryAtMs, err.httpStatus, err.attempt);
          return { text: '', blocked: true };
        }
        if (findDomainCircuitBlockedError(err)) return { text: '', blocked: true };
        if (isExecutionControlError(err)) throw err;
        if (err instanceof ToolPolicyDenied) return null;
        const sig = resolveBlockSignalFromError(err);
        if (isBreakerDomainBlockSignal(sig)) {
          domainHealth?.recordAttempt(companyDomain, outcomeFromBlockSignal(sig));
          notifyBlocked?.(sig, 'subpage');
          return { text: '', blocked: true };
        }
      }
    }
    if (domainHealth?.isDomainBlocked(companyDomain)) return { text: '', blocked: true };
    try {
      let observedFetch: DirectoryPageFetch | undefined;
      const crawled = await withContactRenderBudget(ctx.signal, signal =>
        this.deps.broker!.invoke<{ url: string }, CrawlResult>('crawl4ai.fetch', { url: page.url }, {
          ...toolCtx,
          signal,
          onPageFetchHealth: (observed) => { observedFetch = observed; },
        }));
      if (observedFetch) {
        const fetchOutcome = classifyFetchHealthOutcome(observedFetch);
        if (fetchOutcome.blockSignal === 'rate_limit') {
          domainHealth?.recordAttempt(companyDomain, fetchOutcome);
          return { text: '', blocked: true };
        }
        if (isBreakerDomainBlockSignal(fetchOutcome.blockSignal)) {
          domainHealth?.recordAttempt(companyDomain, fetchOutcome);
          notifyBlocked?.(fetchOutcome.blockSignal, 'subpage');
          return { text: '', blocked: true };
        }
      }
      if (!isCompanyWebsitePageUrl(crawled.data.url, companyDomain, verifiedOrigins)) return null;
      const text = crawled.data.text.slice(0, 30_000);
      if (!hasPeopleText(text)) return null;
      const html = !attemptedHttpFirst || crawled.data.url !== page.url
        ? await this.fetchOptionalPageHtml(crawled.data.url, companyDomain, ctx, toolCtx, verifiedOrigins, domainHealth, notifyBlocked)
        : undefined;
      return html ? { ...peoplePageText(html, crawled.data.url, text), html, finalUrl: crawled.data.url }
        : { text, finalUrl: crawled.data.url };
    } catch (err) {
      if (isCrawlRateLimitDeferredError(err)) {
        domainHealth?.recordRateLimit(companyDomain, err.nextRetryAtMs, err.httpStatus, err.attempt);
        return { text: '', blocked: true };
      }
      if (findDomainCircuitBlockedError(err)) return { text: '', blocked: true };
      if (isExecutionControlError(err)) throw err;
      const sig = resolveBlockSignalFromError(err);
      if (isBreakerDomainBlockSignal(sig)) {
        domainHealth?.recordAttempt(companyDomain, outcomeFromBlockSignal(sig));
        notifyBlocked?.(sig, 'subpage');
        return { text: '', blocked: true };
      }
      return null;
    }
  }

  private async fetchHomeMarkdown(
    entryUrl: string,
    companyDomain: string,
    ctx: ExecutionContext,
    toolCtx: ToolContext,
    verifiedOrigins?: readonly string[],
    domainHealth?: SourceDomainHealthTracker,
    notifyBlocked?: (signal: BreakerDomainBlockReason, scope: 'homepage' | 'subpage') => void,
  ): Promise<{ text: string | null; url: string; denied?: boolean }> {
    if (domainHealth?.isDomainBlocked(companyDomain)) {
      return { text: null, url: entryUrl, denied: true };
    }
    let observedFetch: DirectoryPageFetch | undefined;
    try {
      const home = await withContactRenderBudget(ctx.signal, signal =>
        this.deps.broker!.invoke<{ url: string }, CrawlResult>('crawl4ai.fetch', { url: entryUrl }, {
          ...toolCtx,
          signal,
          onPageFetchHealth: (observed) => { observedFetch = observed; },
        }));
      if (observedFetch) {
        const fetchOutcome = classifyFetchHealthOutcome(observedFetch);
        if (fetchOutcome.blockSignal === 'rate_limit') {
          domainHealth?.recordAttempt(companyDomain, fetchOutcome);
          return { text: null, url: entryUrl, denied: true };
        }
        if (isBreakerDomainBlockSignal(fetchOutcome.blockSignal)) {
          domainHealth?.recordAttempt(companyDomain, fetchOutcome);
          notifyBlocked?.(fetchOutcome.blockSignal, 'homepage');
          return { text: null, url: entryUrl, denied: true };
        }
      }
      const url = home.data.url || entryUrl;
      if (!isCompanyWebsitePageUrl(url, companyDomain, verifiedOrigins)) return { text: null, url: entryUrl };
      return { text: home.data.text ?? null, url };
    } catch (err) {
      if (isCrawlRateLimitDeferredError(err)) {
        domainHealth?.recordRateLimit(companyDomain, err.nextRetryAtMs, err.httpStatus, err.attempt);
        return { text: null, url: entryUrl, denied: true };
      }
      if (findDomainCircuitBlockedError(err)) return { text: null, url: entryUrl, denied: true };
      if (isExecutionControlError(err)) throw err;
      if (err instanceof ToolPolicyDenied) return { text: null, url: entryUrl, denied: true };
      const signal = observedFetch
        ? classifyFetchHealthOutcome(observedFetch).blockSignal
        : resolveBlockSignalFromError(err);
      if (isBreakerDomainBlockSignal(signal)) {
        domainHealth?.recordAttempt(companyDomain, outcomeFromBlockSignal(signal));
        notifyBlocked?.(signal, 'homepage');
        return { text: null, url: entryUrl, denied: true };
      }
      if (signal === 'robots') {
        return { text: null, url: entryUrl, denied: true };
      }
      return { text: null, url: entryUrl };
    }
  }

  private async fetchHomeRawHtml(
    entryUrl: string,
    companyDomain: string,
    verifiedOrigins: readonly string[] | undefined,
    ctx: ExecutionContext,
    toolCtx: ToolContext,
    domainHealth?: SourceDomainHealthTracker,
    notifyBlocked?: (signal: BreakerDomainBlockReason, scope: 'homepage' | 'subpage') => void,
  ): Promise<{ raw: HttpGetOutput; usedBase: string; denied?: false } | { denied: true; policyOrRobots?: boolean } | null> {
    if (domainHealth?.isDomainBlocked(companyDomain)) return { denied: true };
    try {
      const raw = await this.deps.broker!.invoke<{ url: string }, HttpGetOutput>(
        'http.get',
        { url: entryUrl, ...(ctx.signal ? { respectRobots: true } : {}) },
        toolCtx,
      );
      const outcome = classifyHttpGetHealthOutcome({
        status: raw.data.status,
        ok: raw.data.ok,
        blocked: raw.data.blocked,
        html: raw.data.text,
        url: raw.data.finalUrl || entryUrl,
      });
      if (outcome.blockSignal === 'rate_limit') {
        domainHealth?.recordAttempt(companyDomain, outcome);
        return { denied: true };
      }
      if (isBreakerDomainBlockSignal(outcome.blockSignal)) {
        domainHealth?.recordAttempt(companyDomain, outcome);
        notifyBlocked?.(outcome.blockSignal, 'homepage');
        return { denied: true };
      }
      if (outcome.denied) {
        return {
          denied: true,
          policyOrRobots: outcome.blockSignal === 'robots' || outcome.blockSignal === 'policy_denied',
        };
      }
      if (
        (ctx.signal && (!raw.data.ok || !raw.data.finalUrl)) ||
        !isCompanyWebsitePageUrl(raw.data.finalUrl || entryUrl, companyDomain, verifiedOrigins)
      ) {
        return null;
      }
      return { raw: raw.data, usedBase: entryUrl };
    } catch (err) {
      if (isCrawlRateLimitDeferredError(err)) {
        domainHealth?.recordRateLimit(companyDomain, err.nextRetryAtMs, err.httpStatus, err.attempt);
        return { denied: true };
      }
      if (findDomainCircuitBlockedError(err)) return { denied: true };
      if (!isPublicHttpTransportFailure(err) && isExecutionControlError(err)) throw err;
      if (err instanceof ToolPolicyDenied) return { denied: true, policyOrRobots: true };
      const signal = resolveBlockSignalFromError(err);
      if (isBreakerDomainBlockSignal(signal)) {
        domainHealth?.recordAttempt(companyDomain, outcomeFromBlockSignal(signal));
        notifyBlocked?.(signal, 'homepage');
        return { denied: true };
      }
      if (signal === 'robots') {
        return { denied: true, policyOrRobots: true };
      }
      return null;
    }
  }

  private async selectPeoplePages(
    domain: string,
    entryUrl: string,
    canonicalOrigin: string,
    originEntry: WebOriginEntry,
    verifiedOrigins: readonly string[] | undefined,
    prefetchedHomepage: PrefetchedHomepageResult | undefined,
    ctx: ExecutionContext,
    country?: string,
    domainHealth?: SourceDomainHealthTracker,
    notifyBlocked?: (signal: BreakerDomainBlockReason, scope: 'homepage' | 'subpage') => void,
    beforePhysicalWire?: () => Promise<void>,
    targetRoles?: readonly string[],
  ): Promise<{ pages: { url: string; guessed: boolean }[]; homeUrl: string; homeText: string | null; homeHtml: string | null }> {
    const picked: { url: string; w: number; guessed: boolean }[] = [];
    const pickedKeys = new Map<string, (typeof picked)[number]>();
    const addPicked = (url: string, w: number, guessed = false): void => {
      // www / 大小写 / 尾斜杠不敏感：markdown 与原始 HTML 常给出同一页的两种形态，去重避免占用预抓名额。
      const key = url.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
      if (pickedKeys.has(key)) {
        const prior = pickedKeys.get(key)!;
        prior.w = Math.max(prior.w, w);
        return;
      }
      const page = { url, w, guessed };
      pickedKeys.set(key, page);
      picked.push(page);
    };
    const toolCtx: ToolContext = {
      ...this.toolCtx(ctx, 'contact.find_decision_makers'),
      purpose: ['discovery', 'enrichment'],
      ...(beforePhysicalWire ? { beforePhysicalWire } : {}),
    };

    let rawHome: Awaited<ReturnType<DecisionMakerProvider['fetchHomeRawHtml']>> | undefined;
    let homeFetched: { text: string | null; url: string; denied?: boolean } | undefined;

    if (prefetchedHomepage?.html && isCompanyWebsitePageUrl(prefetchedHomepage.finalUrl, domain, verifiedOrigins)) {
      rawHome = {
        raw: {
          status: prefetchedHomepage.status,
          ok: true,
          mediaType: 'text/plain',
          text: prefetchedHomepage.html,
          finalUrl: prefetchedHomepage.finalUrl,
        },
        usedBase: prefetchedHomepage.finalUrl || entryUrl,
      };
      const prefetchedText = stripHtmlToVisibleText(
        prefetchedHomepage.html.slice(0, MAX_STATUTORY_HTML_CHARS),
      );
      if (hasPeopleText(prefetchedText)) {
        homeFetched = { text: prefetchedText, url: rawHome.usedBase };
      }
    } else if (ctx.signal && ctx.artifactSubject) {
      const cachedText = await this.cachedContactText(entryUrl, toolCtx, domain, verifiedOrigins);
      if (cachedText) {
        homeFetched = { text: cachedText, url: entryUrl };
      }
      rawHome = await this.fetchHomeRawHtml(entryUrl, domain, verifiedOrigins, ctx, toolCtx, domainHealth, notifyBlocked);
      if (rawHome?.denied) {
        return {
          pages: [],
          homeUrl: entryUrl,
          homeText: rawHome.policyOrRobots ? null : (homeFetched?.text ?? null),
          homeHtml: null,
        };
      }
      if (!homeFetched && rawHome?.raw.text) {
        const text = stripHtmlToVisibleText(rawHome.raw.text.slice(0, MAX_STATUTORY_HTML_CHARS));
        if (hasPeopleText(text)) homeFetched = { text, url: rawHome.usedBase };
      }
    } else if (ctx.artifactSubject) {
      rawHome = await this.fetchHomeRawHtml(entryUrl, domain, verifiedOrigins, ctx, toolCtx, domainHealth, notifyBlocked);
      if (rawHome?.denied) {
        return {
          pages: [],
          homeUrl: entryUrl,
          homeText: rawHome.policyOrRobots ? null : (homeFetched?.text ?? null),
          homeHtml: null,
        };
      }
      if (rawHome?.raw.text) {
        const text = stripHtmlToVisibleText(rawHome.raw.text.slice(0, MAX_STATUTORY_HTML_CHARS));
        if (hasPeopleText(text)) homeFetched = { text, url: rawHome.usedBase };
      }
    }

    homeFetched ??= await this.fetchHomeMarkdown(entryUrl, domain, ctx, toolCtx, verifiedOrigins, domainHealth, notifyBlocked);
    if (homeFetched.denied || domainHealth?.isDomainBlocked(domain)) {
      return {
        pages: [],
        homeUrl: homeFetched.url,
        homeText: homeFetched.denied ? null : homeFetched.text,
        homeHtml: null,
      };
    }
    const homeText = homeFetched.text;
    let fixedHost = new URL(canonicalOrigin).host;
    let anchorBase = homeFetched.url;
    let homeHtml: string | null = null;
    if (rawHome && !rawHome.denied && rawHome.raw.ok && !rawHome.raw.blocked && rawHome.raw.text) {
      if (/<(?:html|body|head|!doctype)\b/iu.test(rawHome.raw.text)) {
        homeHtml = rawHome.raw.text.slice(0, 3_000_000);
      }
      anchorBase = rawHome.raw.finalUrl || rawHome.usedBase;
      const finalParsed = URL.parse(anchorBase);
      if (finalParsed && isCompanyWebsitePageUrl(finalParsed.href, domain, verifiedOrigins)) {
        fixedHost = finalParsed.host;
      }
    }

    if (originEntry.robotsSummary?.subpagesAllowed === false) {
      return {
        pages: [],
        homeUrl: homeFetched.url,
        homeText,
        homeHtml,
      };
    }

    if (homeText) {
      const links = extractSameSiteLinks(homeText, homeFetched.url);
      for (const s of links
        .map((l) => ({ l, w: scorePeoplePageUrl(l, '', targetRoles) }))
        .filter((s) => s.w > 0)) {
        addPicked(s.l, s.w, false);
      }
    }
    if (ctx.artifactSubject) {
      const htmlFetched =
        rawHome === undefined
          ? await this.fetchHomeRawHtml(anchorBase, domain, verifiedOrigins, ctx, toolCtx, domainHealth, notifyBlocked)
          : rawHome;
      if (htmlFetched?.denied || domainHealth?.isDomainBlocked(domain)) {
        if (htmlFetched?.denied && htmlFetched.policyOrRobots) {
          return { pages: [], homeUrl: anchorBase, homeText: null, homeHtml: null };
        }
        return { pages: [], homeUrl: homeFetched.url, homeText, homeHtml };
      }
      if (htmlFetched) {
        if (
          !homeHtml &&
          htmlFetched.raw.ok &&
          !htmlFetched.raw.blocked &&
          htmlFetched.raw.text &&
          /<(?:html|body|head|!doctype)\b/iu.test(htmlFetched.raw.text)
        ) {
          homeHtml = htmlFetched.raw.text.slice(0, 3_000_000);
        }
        anchorBase = htmlFetched.usedBase;
        if (htmlFetched.raw.finalUrl) {
          const finalParsed = URL.parse(htmlFetched.raw.finalUrl);
          if (finalParsed && isCompanyWebsitePageUrl(finalParsed.href, domain, verifiedOrigins)) {
            fixedHost = finalParsed.host;
            anchorBase = htmlFetched.raw.finalUrl;
          }
        }
        for (const page of peopleNavigation(htmlFetched.raw.text ?? '', anchorBase, domain, verifiedOrigins, targetRoles)) {
          if (page.w > 0) addPicked(page.url, page.w);
        }
      }
      // 岗位入口缺失时也使用 robots 已声明的站点地图，仍共享同一页数限制。

      if ((!picked.some(p => p.w >= 85) || (originEntry.robotsSummary?.sitemapUrls?.length &&
          !picked.some(p => p.w > 100))) && !domainHealth?.isDomainBlocked(domain)) {
        const sitemapHits = await probeSitemapPeopleUrls(
          this.deps.broker!,
          canonicalOrigin,
          toolCtx,
          url => scorePeoplePageUrl(url, '', targetRoles),
          {
            companyDomain: domain,
            sitemapUrls: originEntry.robotsSummary?.sitemapUrls,
            verifiedOrigins,
            domainHealth,
            onBlocked: (sig) => notifyBlocked?.(sig, 'subpage'),
          },
        );
        if (domainHealth?.isDomainBlocked(domain)) {
          return { pages: [], homeUrl: homeFetched.url, homeText, homeHtml };
        }
        for (const hit of sitemapHits) {
          addPicked(hit.url, hit.w, true);
        }
      }
    }
    // 两路候选合并后统一按权重排序（稳定排序，同分保持 markdown 先、锚点后的原次序）：
    picked.sort((a, b) => b.w - a.w);
    for (const p of fixedPathsForCompany(domain, country)) {
      addPicked(`https://${fixedHost}${p}`, 0, true);
    }
    return {
      pages: picked.slice(0, MAX_DECISION_MAKER_PAGES + 2).map((p) => ({ url: p.url, guessed: p.guessed })),
      homeUrl: homeFetched.url,
      homeText,
      homeHtml,
    };
  }

  static toContactRecords(people: DecisionMakerContact[]): ContactDiscoveryResult['contacts'] {
    return people.slice(0, MAX_CONTACTS_PER_DISCOVERY_ADAPTER).map((p) => {
      const channelSalt =
        p.phone || p.phoneExt || p.whatsapp || p.email
          ? ':' +
            createHash('sha256')
              .update([p.phone ?? '', p.phoneExt ?? '', p.whatsapp ?? '', p.email ?? ''].join('|'), 'utf8')
              .digest('hex')
              .slice(0, 8)
          : '';
      const isModelVerified =
        p.parserVersion === MODEL_PERSON_CONTACTS_PARSER_VERSION ||
        (p.parserVersion !== STATUTORY_PARSER_VERSION && p.parserVersion !== DOM_CARD_PARSER_VERSION);
      return {
        observationRef: p.observationRef,
        ...(p.avatarCandidate ? { avatarCandidate: p.avatarCandidate } : {}),
        pageBinding: p.pageBinding,
        affiliationStatus: p.affiliationStatus,
        sourcePublishedAt: p.sourcePublishedAt,
        ...(p.appointedOn ? { appointedOn: p.appointedOn } : {}),
        externalId: `${p.sourcePage}#${p.fullName.toLowerCase().replace(/\s+/g, '-')}${channelSalt}`,
        fullName: p.fullName,
        title: p.title,
        seniority: p.seniority,
        department: p.department,
        email: p.email,
        ...(p.additionalEmails?.length ? { additionalEmails: p.additionalEmails } : {}),
        emailSourcePage: p.emailSourcePage,
        phone: p.phone,
        ...(p.phoneType ? { phoneType: p.phoneType } : {}),
        ...(p.phoneExt ? { phoneExt: p.phoneExt } : {}),
        ...(p.phoneAlsoCompanyHotline ? { phoneAlsoCompanyHotline: true } : {}),
        ...(p.phonePageLocation ? { phonePageLocation: p.phonePageLocation } : {}),
        ...(p.phoneLabelStatus ? { phoneLabelStatus: p.phoneLabelStatus } : {}),
        ...(p.phoneRawLabel ? { phoneRawLabel: p.phoneRawLabel } : {}),
        ...(p.additionalPhones?.length
          ? {
              additionalPhones: p.additionalPhones.map((ap) => ({
                value: ap.value,
                phoneType: ap.phoneType,
                ...(ap.phoneExt ? { phoneExt: ap.phoneExt } : {}),
                ...(ap.alsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
                ...(ap.pageLocation ? { pageLocation: ap.pageLocation } : {}),
                ...(ap.labelStatus ? { labelStatus: ap.labelStatus } : {}),
                ...(ap.rawLabel ? { rawLabel: ap.rawLabel } : {}),
              })),
            }
          : {}),
        ...(p.whatsapp ? { whatsapp: p.whatsapp } : {}),
        ...(p.whatsappAlsoCompanyHotline ? { whatsappAlsoCompanyHotline: true } : {}),
        ...(p.whatsappPageLocation ? { whatsappPageLocation: p.whatsappPageLocation } : {}),
        ...(p.whatsappLabelStatus ? { whatsappLabelStatus: p.whatsappLabelStatus } : {}),
        ...(p.whatsappRawLabel ? { whatsappRawLabel: p.whatsappRawLabel } : {}),
        ...(p.linkedin ? { linkedin: p.linkedin } : {}),
        ...(p.xing ? { xing: p.xing } : {}),
        ...(p.additionalPoints?.length ? { additionalPoints: p.additionalPoints } : {}),
        buyingRole: p.buyingRole,
        isTargetRole: p.isTargetRole,
        personalData: p.personalData,
        sourcePage: p.sourcePage,
        acquisitionMethod: isModelVerified ? 'page_model_verified' : 'page_deterministic',
        ...(p.title
          ? {
              titleSourceMethod:
                p.roleStatus === 'CONTEXT_INFERRED'
                  ? ('website_deterministic' as const)
                  : isModelVerified
                    ? ('website_model_verified' as const)
                    : ('website_deterministic' as const),
            }
          : {}),
        identityConfidence: p.affiliationStatus === 'CURRENT' ? 90 : 50,
        roleStatus: p.roleStatus ?? (p.title ? 'CONFIRMED' : 'UNKNOWN_NEEDS_ENRICH'),
      };
    });
  }

  private async extract(
    url: string,
    text: string,
    ctx: ExecutionContext,
    sellerContext?: {
      seller?: string;
      target_roles?: string[];
      offering?: string;
    },
    company?: { domain: string; name?: string },
    onPageMetadata?: (meta: ExtractedWebsitePageMetadata) => void,
  ): Promise<NonNullable<ExtractedPeople['people']>> {
    try {
      // 与 social_presence 共用的抽取入口（contact-extraction.ts）：prompt 骨架/durable schema
      // 只有一份，页面类型由 label 区分。真租户归属随 ctx 透传（ai_trace/usage_ledger 记账）。
      return await extractPeopleFromPage(
        this.deps.gateway,
        getTask('contact.find_decision_makers'),
        {
          url,
          text,
          label: '企业页面文本',
          ...(company?.name ? { companyName: company.name } : {}),
          ...(company?.domain ? { companyDomain: company.domain } : {}),
        },
        ctx,
        sellerContext,
        this.deps.runtimeTelemetry,
        onPageMetadata,
      );
    } catch (err) {
      if (isExecutionControlError(err)) throw err;
      this.log('people extraction failed');
      return [];
    }
  }
}

/**
 * ContactDiscoveryAdapter 包装：把决策人抽取接进 provider registry 路由（曾是死代码——
 * 实现完成却从未注册，联系人发现实际走弱的 public_web 正则）。排在 public_web 之前 =
 * 高价值公司优先拿**具名决策人**（Impressum/管理层页），而不是 info@。
 * 无域名公司无法抓官网 → 空结果（fail-safe，路由自然落到下一个 adapter 或由调用方处理）。
 */
export class DecisionMakerContactAdapter implements ContactDiscoveryAdapter {
  readonly key = 'decision_maker';
  private readonly inner: DecisionMakerProvider;

  constructor(deps: { gateway: ModelGateway; broker?: ExecutionBroker; runtimeTelemetry?: RuntimeTelemetry }) {
    this.inner = new DecisionMakerProvider(deps);
  }

  async discoverContacts(
    company: { name: string; domain?: string; country?: string },
    ctx: ExecutionContext,
    sellerCtx?: ContactDiscoveryContext,
  ): Promise<ContactDiscoveryResult> {
    if (!company.domain) return { contacts: [], costCents: 0 };
    const personModelCollector = {
      claimedPhoneE164s: new Set<string>(),
      claimedChannelKeys: new Set<string>(),
      publishedNumbers: [] as PublishedNumberWriteInput[],
      companyChannels: [] as CompanyChannelInput[],
      companyEvidence: [] as CompanyProcurementEvidenceInput[],
      diagnostics: {} as Record<string, number>,
    };
    const people = await this.inner.findDecisionMakers(
      { domain: company.domain, name: company.name, country: company.country },
      ctx,
      {
        ...(sellerCtx
          ? {
              seller: sellerCtx.seller,
              target_roles: sellerCtx.targetRoles,
              offering: sellerCtx.offering,
              webOrigins: sellerCtx.webOrigins,
              prefetchedHomepage: sellerCtx.prefetchedHomepage,
              websiteDomainHealth: sellerCtx.websiteDomainHealth,
              onWebsiteBlocked: sellerCtx.onWebsiteBlocked,
              pageContactModelMemo: sellerCtx.pageContactModelMemo,
              companyPersonModelBudget: sellerCtx.companyPersonModelBudget,
              runPersonModelBudget: sellerCtx.runPersonModelBudget,
            }
          : {}),
        personModelCollector,
      },
    );
    return {
      contacts: DecisionMakerProvider.toContactRecords(people),
      costCents: 0,
      ...(personModelCollector.companyChannels.length ? { companyChannels: personModelCollector.companyChannels } : {}),
      ...(personModelCollector.companyEvidence.length ? { companyEvidence: personModelCollector.companyEvidence } : {}),
      ...(personModelCollector.publishedNumbers.length > 0
        ? { publishedNumbers: personModelCollector.publishedNumbers }
        : {}),
      ...(Object.keys(personModelCollector.diagnostics).length > 0
        ? { diagnostics: personModelCollector.diagnostics }
        : {}),
      ...(personModelCollector.claimedPhoneE164s.size > 0
        ? { claimedPersonalPhoneE164s: [...personModelCollector.claimedPhoneE164s] }
        : {}),
      ...(personModelCollector.claimedChannelKeys.size > 0
        ? { claimedPersonalChannelKeys: [...personModelCollector.claimedChannelKeys] }
        : {}),
    };
  }
}
