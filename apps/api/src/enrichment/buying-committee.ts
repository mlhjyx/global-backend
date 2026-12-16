import { isPendingImageContact } from '../discovery/contact-image-ocr/config';
/**
 * 「告别 info@」4 轨决策委员会穿透与领英人机协同副驾（Batch 1.3-A）：
 *
 * 100% 合法 API 与纯确定性编排（零 LinkedIn 自动爬虫 / 零自动外挂防封）：
 *  - 轨 1（sourcing）：寻源/采购决策主轨（Sourcing > Procurement > Purchasing > Buyer）；
 *  - 轨 2（technical）：技术定标旁路轨（Technical Manager / Engineering / CTO / Project Manager）；
 *  - 轨 3（executive）：老板/高管直击轨（Owner / Founder / MD / Geschäftsführer / CEO）；
 *  - 轨 4（assistant）：大公司助理/执行层破门轨（Referent der Einkaufsleitung / Buyer Specialist）。
 *
 * 通道 4 级分层（S > A > B > C）：
 *  - S 级：具名决策人 + SMTP 验真直邮；
 *  - A 级：职能部门直达箱（einkauf@ / acquisti@ / procurement@ / sales@ / tech@，严格剥离 info@）；
 *  - B 级：非邮件高转化入口（LinkedIn 3 句附言 + 触发帖钩子 / 供应商门户 / 公开商务 WhatsApp）；
 *  - C 级：info@ 仅作最后兜底，且强制切换为「3 句转交请求信（Referral-First）」。
 */
import { classifyContactEmail, type ContactEmailType } from '../discovery/contact-classifier';
import { genericOutreachGreeting } from '../discovery/contact-name-review';
import {
  matchMarketPackBuyingTrack,
  resolveBuyingCommitteePackClauses,
} from '../discovery/pack-runtime-bridge';

export type BuyingCommitteeTrack = 'sourcing' | 'technical' | 'executive' | 'assistant' | 'other';
export type ContactChannelTier = 'S' | 'A' | 'B' | 'C';
export type LinkedInOpenerTemplate = 'common_ground' | 'differentiated_cold' | 'technical_question';

export interface BuyingCommitteeQueryPlan {
  readonly exaPeopleQuery: string;
  readonly serperXrayQueries: readonly string[];
  readonly serperTriggerQuery: string;
}

export interface TrackClassification {
  readonly track: BuyingCommitteeTrack;
  readonly priority: number;
  readonly label: string;
}

export interface ContactChannelInput {
  readonly fullName?: string | null;
  /** 为 true 时表示 fullName 仅由邮箱推测、尚待核实，不当真名参与通道升级。 */
  readonly nameDerivedPendingReview?: boolean;
  readonly title?: string | null;
  readonly email?: string | null;
  readonly emailVerificationState?: 'VALID' | 'CATCH_ALL_RISKY' | 'UNKNOWN' | 'INVALID' | null;
  readonly linkedinUrl?: string | null;
  readonly vendorPortalUrl?: string | null;
  readonly publicWhatsappUrl?: string | null;
}

export interface LinkedInNoteValidation {
  readonly ok: boolean;
  readonly charCount: number;
  readonly violations: readonly string[];
}

export interface LinkedInCoPilotPlaybook {
  readonly templates: Readonly<Record<LinkedInOpenerTemplate, string>>;
  readonly followUpRule: {
    readonly commentAfterDays: number;
    readonly switchSecondContactAfterDays: number;
    readonly firstMessageWithinHoursAfterAccept: number;
  };
  readonly pacingLimits: {
    readonly newAccountMaxPerDay: number;
    readonly agedAccountMaxPerDay: number;
    readonly maxTouchesPerPersonPerWeek: number;
  };
  readonly profileAuditChecklist: readonly string[];
}

// Structural multilingual role & non-target classification (Unicode-aware, morphology-based).
const PROCUREMENT_ROLE_RE =
  /(?:(?<!\p{L})(?:procur\p{L}*|purchas\p{L}*|sourcing|supply\s+chain|scm|buyer|category\s+manager|vendor\s+management|supplier\s+(?:management|development|quality|relations)|(?:zentral|gesamt|haupt)?eink[äa]uf\p{L}*|beschaffung\p{L}*|materialwirtschaft|achats?|acheteu(?:r|se)s?|approvisionnement\p{L}*|acquist\p{L}*|approvvigionament\p{L}*|compras|comprador\p{L}*|aprovisionamient\p{L}*|suprimentos|inkoop\p{L}*|inkoper\p{L}*|ink[öo]p\p{L}*|indk[øo]b\p{L}*|innkj[øo]p\p{L}*|hankinta\p{L}*|osto(?:p[äa][äa]llikk[öo]|johtaj\p{L}*)|zakup\p{L}*|kupiec|n[áa]kup\p{L}*|sat[ıi]n\s*alma|закупк\p{L}*|снабжен\p{L}*|mua\s+h[àa]ng|thu\s+mua)(?!\p{L})|(?:調達|購買|資材|采购|採購|구매|조달|자재|จัดซื้อ))/iu;
const MEDIA_BUYER_RE = /(?<!\p{L})media\s+buyer(?!\p{L})/iu;

const SALES_ENGINEER_RE =
  /(?<!\p{L})(?:sales\s+engineer\p{L}*|vertriebsingenieur\p{L}*|ing[ée]nieur\s+commercial|ingegnere\s+commerciale|ingeniero\s+comercial|technical\s+sales|pre-?sales|angebotsingenieur\p{L}*)(?!\p{L})/iu;

const PRODUCTION_DOMAIN_RE =
  /(?:(?<!\p{L})(?:production|manufacturing|plant|factory|produktion\p{L}*|fertigung\p{L}*|produzione|stabilimento|producci[óo]n|produ[çc][ãa]o|f[áa]brica|usine|productie|produkcj\p{L}*|v[ýy]rob\p{L}*|tuotanto\p{L}*|produksjon\p{L}*|производств\p{L}*|[üu]retim)(?!\p{L})|(?:製造|生産|工場|生产|制造|厂长|工厂|생산|제조|공장))/iu;

const PRODUCTION_COMPOUND_HEAD_RE =
  /(?:(?<!\p{L})(?:werks?|betriebs?|produktions?|fertigungs?)(?:leit\p{L}*|direkt\p{L}*|manager\p{L}*|chef\p{L}*|f[üu]hr\p{L}*)|(?:productie|tuotanto|produksjons?)(?:leider|manager|p[äa][äa]llikk[öo]|johtaj\p{L}*|sjef|chef)(?!\p{L})|(?:厂长|副厂长|工場長|공장장|製造部長|生産部長|生产总监|生产经理|生产主管|生产负责人|制造总监|制造经理|생산본부장|생산팀장|생산부장))/iu;

const LEADERSHIP_LEVEL_RE =
  /(?:(?<!\p{L})(?:head|director|direttore|directeur|directrice|diretor|manager|leiter\p{L}*|leitung|responsable|responsabile|jefe|jefa|gerente|kierownik\p{L}*|dyrektor\p{L}*|chef|sjef|chief|superintendent|vp|vice\s+president|president\p{L}*|pr[ée]sident\p{L}*|p[äa][äa]llikk[öo]|johtaj\p{L}*|m[üu]d[üu]r\p{L}*|начальник\p{L}*|руководитель\p{L}*|директор\p{L}*)(?!\p{L})|(?:总监|经理|主管|负责人|厂长|部長|課長|長|본부장|팀장|부장|실장))/iu;

const FRONTLINE_WORKER_RE =
  /(?:(?<!\p{L})(?:operator\p{L}*|worker\p{L}*|assembler\p{L}*|labou?rer\p{L}*|helper\p{L}*|apprentice\p{L}*|intern|trainee|schlosser|mechaniker|mechatroniker|operaio|op[ée]rateur|operario|pracownik|technician\p{L}*)(?!\p{L})|(?:mitarbeiter|helfer|arbeiter|monteur|techniker)\p{L}*(?!\p{L})|(?:工人|操作工|作业员|学徒|实习生))/iu;

const ENGINEERING_ROLE_RE =
  /(?:(?<!\p{L})(?:technical|engineering|engineer\p{L}*|cto|chief\s+technology|product\s+management|project\s+manager|r&d|f&e|i\+d|research\s+(?:and|&)\s+development|forschung\s+(?:und|&)\s+entwicklung|photovoltaic|solar\s+engineer|technik\p{L}*|technisch\p{L}*|ingenieur\p{L}*|konstruktion\p{L}*|konstrukteur\p{L}*|entwicklung\p{L}*|projektleit\p{L}*|ing[ée]nieur\p{L}*|ing[ée]nierie|technique\p{L}*|bureau\s+d['’]?[ée]tudes|ingegner\p{L}*|tecnic[oa]\p{L}*|progettazione|ufficio\s+tecnico|ingenier\p{L}*|t[ée]cnic[oa]\p{L}*|oficina\s+t[ée]cnica|engenh\p{L}*|teknik\p{L}*|teknisk\p{L}*|ingeni[øo]r\p{L}*|ingenj[öo]r\p{L}*|insin[öo][öo]ri|tuotekehitys|in[żz]ynier\p{L}*|techniczn\p{L}*|technick\p{L}*|v[ýy]voj\p{L}*|инженер\p{L}*|конструктор\p{L}*|техническ\p{L}*|m[üu]hendis\p{L}*|ar-?ge)(?!\p{L})|(?:技術|開発|設計|技术|研发|工程|总工|기술|연구개발|설계))/iu;

const STRONG_EXECUTIVE_RE =
  /(?:(?<!\p{L})(?:owner|founder|co-?founder|ceo|coo|chief\s+(?:executive|operating)|managing\s+director|general\s+manager|managing\s+partner|executive\s+director|chair(?:man|woman|person)|pr[ée]sident\s+directeur\s+g[ée]n[ée]ral|gesch[äa]ftsf[üu]hr\p{L}*|gesch[äa]ftsleit\p{L}*|vorstand\p{L}*|prokurist\p{L}*|vertretungsberechtigt\p{L}*|inhaber\p{L}*|gr[üu]nder\p{L}*|gesellschafter\p{L}*|amministratore|legale\s+rappresentante|rappresentante\s+legale|titolare|direttore\s+generale|fondatore|director[a]?\s+general|gerente\s+general|consejero\s+delegado|administrador(?:a)?\s+(?:[úu]nic[oa]|solidari[oa]|mancomunad[oa]|general|delegad[oa]|gerente)|fundador\p{L}*|s[óo]cio(?:\s+(?:gerente|diretor|administrador))?|diretor\s+geral|directeur\s+g[ée]n[ée]ral|directrice\s+g[ée]n[ée]rale|g[ée]rant(?:e)?|dirigeant(?:e)?|pdg|bestuurder|algemeen\s+directeur|eigenaar|oprichter|verkst[äa]llande\s+direkt[öo]r|administrerende\s+direkt[øo]r|adm\.?\s+direkt[øo]r|daglig\s+leder|toimitusjohtaja|prezes|zarz[ąa]d\p{L}*|dyrektor\s+(?:zarz[ąa]dzaj[ąa]cy|generalny)|w[łl]a[śs]ciciel\p{L}*|genel\s+m[üu]d[üu]r|jednatel|majitel|генеральный\s+директор|pengarah\s+urusan)(?!\p{L})|(?:代表取締役|取締役|代表社員|代表者|社長|总经理|董事长|总裁|法定代表人|대표이사|대표|사장))/iu;

const SENIOR_OPERATIONS_HEAD_RE =
  /(?:(?<!\p{L})(?:(?:head|director|vp|vice\s+president)\s+(?:of\s+)?operations|operations\s+director|directeur\s+des\s+op[ée]rations|direttore\s+operativo|director\s+de\s+operaciones)(?!\p{L})|(?:运营总监|营运总监))/iu;

const GENERIC_EXECUTIVE_RE =
  /(?<!\p{L})(?:board\s+member|pr[ée]sident(?:e)?|president|vice\s+president|vp|administrador(?:a)?|directeur|directrice|diretor|[řr]editel|pengarah)(?!\p{L})/iu;

const SWEDISH_VD_RE = /^(?:vd)(?:\s*[,/|&-].*)?$|(?<!\p{L})vd(?!\p{L}|\.)/iu;

const SALES_NON_TARGET_RE =
  /(?:(?<!\p{L})(?:sales|vertrieb\p{L}*|verkauf\p{L}*|com{1,2}ercial\p{L}*|vendite|ventas|ventes|business\s+development|key\s+account|account\s+(?:manager|executive)|inside\s+sales|innendienst|export\p{L}*|revenue|growth|cro|chief\s+(?:commercial|revenue)|quotat\p{L}*|angebots\p{L}*|pre-?sales|after-?sales|kinh\s+doanh|b[aá]n\s+h[aà]ng|отдел\s+продаж|продаж\p{L}*)(?!\p{L})|(?:営業|销售|영업|报价))/iu;

const FINANCE_NON_TARGET_RE =
  /(?:(?<!\p{L})(?:finance|finanz\p{L}*|financial|cfo|chief\s+financial|accounting|accountant|buchhaltung|controlling|controller|treasury|tax|audit\p{L}*|billing|comptabilit\p{L}*|contabilidad|contabilit\p{L}*|financier\p{L}*|financier|financiero|finanziario)(?!\p{L})|(?:财务|経理|財務|재무))/iu;

const HR_NON_TARGET_RE =
  /(?:(?<!\p{L})(?:human\s+resources|hr|rh|personal(?:abteilung|leiter\p{L}*|wesen|referent\p{L}*|manager\p{L}*)|recruit\p{L}*|talent|payroll|risorse\s+umane|recursos\s+humanos|ressources\s+humaines)(?!\p{L})|(?:人事|인사))/iu;

const IT_NON_TARGET_RE =
  /(?:(?<!\p{L})(?:information\s+technology|cio|ciso|informatik\p{L}*|informatique|inform[áa]tica|cyber\s*security|helpdesk|sysadmin|devops|administrador\s+de\s+sistemas|it(?:\s+(?:director|manager|head|lead|engineer|specialist|support|operations|admin|architect|security|infrastructure|systems|department)|-?(?:leiter\p{L}*|leitung|manager|abteilung))|(?:head|director|manager|vp|vice\s+president|leiter\p{L}*|directeur|direttore|responsable|responsabile)\s+(?:of\s+|de\s+|des\s+|d['’]|di\s+)?it)(?!\p{L})|(?:信息技术))/iu;

const MARKETING_NON_TARGET_RE =
  /(?:(?<!\p{L})(?:marketing|cmo|chief\s+marketing|brand|communications?|public\s+relations|social\s+media|media\s+buyer|presse|kommunikation|comunicaci[óo]n|comunicazione)(?!\p{L})|(?:市场营销|市场部|広報|마케팅))/iu;

const LOGISTICS_NON_TARGET_RE =
  /(?:(?<!\p{L})(?:logistics?|logistik\p{L}*|logistique|log[íi]stica|warehouse|lager\p{L}*|versand\p{L}*|shipping|freight|dispatch\p{L}*|fleet|transport\p{L}*|magazzin\p{L}*|almac[ée]n|entrep[ôo]t|spediti\p{L}*)(?!\p{L})|(?:物流|仓储|仓库|물류))/iu;

const SUPPORT_BACKOFFICE_NON_TARGET_RE =
  /(?:(?<!\p{L})(?:customer\s+(?:service|support|care|success)|kundendienst|service\s+technician|servicetechniker\p{L}*|field\s+service|support\s+engineer|technical\s+support|soporte|assistenza|reception\p{L}*|front\s+desk|empfang|sekretariat|back-?office|office\s+(?:manager|admin\p{L}*|assistant)|sachbearbeiter\p{L}*|auftragsabwicklung|order\s+processing|clerical|clerk|legal\s+counsel|general\s+counsel|datenschutz|privacy|data\s+protection|dpo)(?!\p{L})|(?:客服|售后|前台|内勤|行政|文员))/iu;

const PROC_ASSISTANT_RE =
  /(?<!\p{L})(?:referent(?:in)?\s+der\s+einkaufsleitung|buyer\s+specialist|procurement\s+specialist|purchasing\s+coordinator|coordenador\s+de\s+compras|buying\s+assistant|einkaufssachbearbeiter\p{L}*|einkaufskoordinator\p{L}*)(?!\p{L})/iu;

const EXEC_ASSISTANT_RE = /(?<!\p{L})executive\s+assistant(?!\p{L})/iu;

export function hasProcurementRoleSignal(text: string): boolean {
  return Boolean(text) && PROCUREMENT_ROLE_RE.test(text) && !MEDIA_BUYER_RE.test(text);
}

export function hasProductionHeadSignal(text: string): boolean {
  if (!text) return false;
  if (PRODUCTION_COMPOUND_HEAD_RE.test(text)) return true;
  return PRODUCTION_DOMAIN_RE.test(text) && LEADERSHIP_LEVEL_RE.test(text);
}

export function hasStrongExecutiveSignal(text: string, country?: string | null): boolean {
  if (!text || SALES_ENGINEER_RE.test(text) || IT_NON_TARGET_RE.test(text)) return false;
  if (/영업대표/u.test(text)) return false;
  if (STRONG_EXECUTIVE_RE.test(text)) return true;
  if ((country ?? '').trim().toUpperCase() === 'SE' && SWEDISH_VD_RE.test(text)) return true;
  return /^vd(?:\s*[,/|&-].*)?$/iu.test(text.trim());
}

export function isNonTargetFunctionalTitle(text: string): boolean {
  if (!text) return false;
  return (
    SALES_NON_TARGET_RE.test(text) ||
    FINANCE_NON_TARGET_RE.test(text) ||
    HR_NON_TARGET_RE.test(text) ||
    IT_NON_TARGET_RE.test(text) ||
    MARKETING_NON_TARGET_RE.test(text) ||
    LOGISTICS_NON_TARGET_RE.test(text) ||
    SUPPORT_BACKOFFICE_NON_TARGET_RE.test(text) ||
    (FRONTLINE_WORKER_RE.test(text) && !LEADERSHIP_LEVEL_RE.test(text))
  );
}

export function isFrontlineWorkerTitle(text: string): boolean {
  return Boolean(text) && FRONTLINE_WORKER_RE.test(text) && !LEADERSHIP_LEVEL_RE.test(text);
}

const FUNCTIONAL_A_TIER_TYPES: ReadonlySet<ContactEmailType> = new Set([
  'procurement',
  'generic_sales',
  'management',
  'support',
  'finance',
]);

const LINKEDIN_MAX_CHARS = 280;
const LINKEDIN_PLACEHOLDER_RE = /\[[^\]]{1,40}\]|\{[^}]{1,40}\}|<[^>]{1,40}>/u;
const LINKEDIN_URL_RE = /\b(?:https?:\/\/|www\.)\S+/iu;
const LINKEDIN_SPAM_ATTACHMENT_RE = /\b(?:pdf|brochure|catalog(?:ue)?|price\s*list|quotation|quote\s+attached)\b/iu;
const LINKEDIN_ROBOTIC_OPENER_RE =
  /\b(?:i\s+would\s+like\s+to\s+introduce|hope\s+this\s+(?:message|email)\s+finds\s+you\s+well|dear\s+sir\s*\/?\s*madam|we\s+are\s+a\s+leading\s+manufacturer)\b/iu;

function quoteCompanyName(name: string): string {
  const cleaned = name.replace(/["\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  return `"${cleaned}"`;
}

/** 生成 4 轨穿透查询计划：Exa People + Serper 引号精搜 X-Ray + 实时破冰触发帖雷达。 */
export function buildBuyingCommitteeQueries(input: {
  companyName: string;
  domain?: string | null;
  country?: string | null;
  industry?: string | null;
  tradeFairs?: readonly string[];
}): BuyingCommitteeQueryPlan {
  const roles = resolveBuyingCommitteePackClauses(input.country, input.industry);
  const quoted = quoteCompanyName(input.companyName);
  const domainPart = input.domain ? ` ${input.domain.trim().toLowerCase()}` : '';
  const industryPart = input.industry ? ` ${input.industry.trim()}` : '';
  const effectiveFairs =
    input.tradeFairs && input.tradeFairs.length > 0 ? input.tradeFairs : roles.tradeFairs;
  const fairHook = effectiveFairs.slice(0, 3).map((f) => `"${f.replace(/"/gu, '')}"`).join(' OR ');

  const exaPeopleQuery = `${input.companyName.trim()}${domainPart} ${roles.sourcing} ${roles.technical} ${roles.executive}`.trim();
  const serperXrayQueries = [
    `site:linkedin.com/in ${quoted} (${roles.sourcing})`,
    `site:linkedin.com/in ${quoted} (${roles.technical} OR ${roles.executive})`,
  ];
  const triggerTerms = fairHook
    ? `("hiring" OR "MW" OR "GW" OR "project" OR "tender" OR "expansion" OR ${fairHook})`
    : `("hiring" OR "MW" OR "project" OR "tender" OR "expansion" OR "new supplier")`;
  const serperTriggerQuery = `site:linkedin.com/posts ${quoted}${industryPart} ${triggerTerms}`;

  return { exaPeopleQuery, serperXrayQueries, serperTriggerQuery };
}

/** 根据目标国家生成 1 条本土化采购/决策委员会 LinkedIn X-Ray 检索串（缺国家时返回 null）。 */
export function localizedCommitteeXrayQuery(company: {
  name: string;
  domain?: string;
  country?: string;
}): string | null {
  const country = (company.country ?? '').trim().toUpperCase();
  if (!country || !company.name.trim()) return null;
  const plan = buildBuyingCommitteeQueries({
    companyName: company.name,
    domain: company.domain,
    country,
  });
  return plan.serperXrayQueries[0] ?? null;
}

export interface ContactEmailPointLike {
  readonly pageLocation?: string | null;
  readonly type: string;
  readonly value?: string | null;
  readonly status?: string | null;
  readonly verificationState?: string | null;
  readonly sourceType?: string | null;
  readonly verificationMethod?: string | null;
}

export type EmailVerificationStateLike = 'VALID' | 'CATCH_ALL_RISKY' | 'UNKNOWN' | 'INVALID' | null;

/**
 * 统一解析邮箱联系点的有效验真状态（单一事实源）：
 * - 显式非 `UNKNOWN` 的 `verificationState`（`VALID` / `CATCH_ALL_RISKY` / `INVALID`）为权威裁决；
 * - 仅当 `verificationState` 缺失或仍为 Postgres 默认值 `UNKNOWN` 时回退看 legacy `status === 'VALID'`，
 *   避免新复验的 `CATCH_ALL_RISKY` 被旧 `status='VALID'` 覆盖，也避免未回填行排序与导出口径分裂。
 */
export function effectiveEmailVerificationState(
  point: ContactEmailPointLike | null | undefined,
): EmailVerificationStateLike {
  if (!point) return null;
  if (point.status === 'INVALID' || point.verificationState === 'INVALID') return 'INVALID';
  if (point.verificationState === 'VALID' || point.verificationState === 'CATCH_ALL_RISKY') {
    return point.verificationState;
  }
  if (point.status === 'VALID') return 'VALID';
  if (point.verificationState === 'UNKNOWN') return 'UNKNOWN';
  return null;
}

/** 筛选可用于作战触达的邮箱联系点（排除 INVALID 与未证实的 pattern_guess 盲猜邮箱）。 */
export function isUsableOutreachEmailPoint(point: ContactEmailPointLike): boolean {
  if (point.type !== 'email') return false;
  if (point.value !== undefined && !(point.value ?? '').trim()) return false;
  const state = effectiveEmailVerificationState(point);
  if (state === 'INVALID' || isPendingImageContact(point)) return false;
  const isPatternGuess =
    point.sourceType === 'pattern_guess' || point.verificationMethod === 'pattern_guess';
  return !isPatternGuess || state === 'VALID';
}

/**
 * 联系人的邮箱质量分档（供作战清表与公司详情排序，数值越小越靠前）：
 *  - 0：至少有一条已验真 `VALID` 邮箱；
 *  - 1：有非-INVALID 且非盲猜的可用邮箱（如 `CATCH_ALL_RISKY` / `UNKNOWN` / `UNVERIFIED`）；
 *  - 2：无可用邮箱（空邮箱、仅 `INVALID` 或仅未证实的 `pattern_guess`）。
 */
export function contactEmailQualityTier(
  points?: readonly ContactEmailPointLike[] | null,
): 0 | 1 | 2 {
  if (!points || points.length === 0) return 2;
  let hasUsable = false;
  for (const point of points) {
    if (!isUsableOutreachEmailPoint(point)) continue;
    if (effectiveEmailVerificationState(point) === 'VALID') return 0;
    hasUsable = true;
  }
  return hasUsable ? 1 : 2;
}

function prioritizeWithinTier<
  T extends { title?: string | null; nameDerivedPendingReview?: boolean },
>(contacts: readonly T[]): T[] {
  if (contacts.length <= 1) return [...contacts];
  const indexed = contacts.map((contact, idx) => ({
    contact,
    idx,
    derivedRank: contact.nameDerivedPendingReview === true ? 1 : 0,
    cls: classifyBuyingCommitteeTrack(contact.title),
  }));
  indexed.sort(
    (a, b) => a.derivedRank - b.derivedRank || a.cls.priority - b.cls.priority || a.idx - b.idx,
  );

  const primary: typeof indexed = [];
  const rest: typeof indexed = [];
  const seenTracks = new Set<BuyingCommitteeTrack>();
  for (const item of indexed) {
    if (item.derivedRank === 0 && item.cls.track !== 'other' && !seenTracks.has(item.cls.track)) {
      seenTracks.add(item.cls.track);
      primary.push(item);
    } else {
      rest.push(item);
    }
  }
  return [...primary, ...rest].map((item) => item.contact);
}

/**
 * 优先按邮箱质量分档（`VALID` > 非 INVALID 且非盲猜可用邮箱 > 无可用邮箱），
 * 同档内按 4 轨决策委员会优先级排序并优先保底不同轨道各取 1 人（sourcing → technical → executive → assistant），
 * 再按轨道优先级补足剩余名额，避免无邮箱高管压过已有验真直邮的真实联系人，同时保证富集预算不浪费在非关键岗位。
 */
export function prioritizeBuyingCommitteeContacts<
  T extends {
    title?: string | null;
    nameDerivedPendingReview?: boolean;
    points?: readonly ContactEmailPointLike[] | null;
    contactPoints?: readonly ContactEmailPointLike[] | null;
  },
>(contacts: readonly T[], limit?: number): T[] {
  const cap = limit === undefined ? contacts.length : Math.max(0, limit);
  if (contacts.length <= 1 || cap === 0) return contacts.slice(0, cap);

  const tiers: [T[], T[], T[]] = [[], [], []];
  for (const contact of contacts) {
    const tier = contactEmailQualityTier(contact.points ?? contact.contactPoints);
    tiers[tier].push(contact);
  }
  return [
    ...prioritizeWithinTier(tiers[0]),
    ...prioritizeWithinTier(tiers[1]),
    ...prioritizeWithinTier(tiers[2]),
  ].slice(0, cap);
}

/** 将多语种职位头衔归入 4 轨决策委员会之一（结合 Market Pack 30 国本土职位词表）。 */
export function classifyBuyingCommitteeTrack(
  title?: string | null,
  context?: { readonly country?: string | null },
): TrackClassification {
  const text = (title ?? '').normalize('NFKC').trim();
  if (!text) return { track: 'other', priority: 9, label: '其他岗位' };
  // 若同时含助理/专员与采购词，优先识别欧洲大公司破门助理轨（如 Referent der Einkaufsleitung）
  if (PROC_ASSISTANT_RE.test(text) || EXEC_ASSISTANT_RE.test(text)) {
    return { track: 'assistant', priority: 4, label: '助理/执行层破门轨' };
  }
  if (hasProcurementRoleSignal(text)) {
    return { track: 'sourcing', priority: 1, label: '寻源/采购主轨' };
  }
  if (hasStrongExecutiveSignal(text, context?.country)) {
    return { track: 'executive', priority: 3, label: '老板/高管直击轨' };
  }
  if (
    hasProductionHeadSignal(text) &&
    !SALES_NON_TARGET_RE.test(text) &&
    !FINANCE_NON_TARGET_RE.test(text) &&
    !HR_NON_TARGET_RE.test(text) &&
    !IT_NON_TARGET_RE.test(text) &&
    !MARKETING_NON_TARGET_RE.test(text) &&
    !SUPPORT_BACKOFFICE_NON_TARGET_RE.test(text)
  ) {
    return { track: 'technical', priority: 2, label: '技术定标旁路轨' };
  }
  if (isNonTargetFunctionalTitle(text)) {
    return { track: 'other', priority: 9, label: '其他岗位' };
  }
  if (ENGINEERING_ROLE_RE.test(text)) {
    return { track: 'technical', priority: 2, label: '技术定标旁路轨' };
  }
  if (SENIOR_OPERATIONS_HEAD_RE.test(text) || GENERIC_EXECUTIVE_RE.test(text)) {
    return { track: 'executive', priority: 3, label: '老板/高管直击轨' };
  }
  const fromPack = matchMarketPackBuyingTrack(text, context?.country);
  if (fromPack) return fromPack;
  return { track: 'other', priority: 9, label: '其他岗位' };
}

export type DeterministicContactDepartment =
  | 'procurement'
  | 'engineering'
  | 'management'
  | 'production'
  | 'sales'
  | 'operations'
  | 'finance'
  | 'other';

export interface DeterministicBuyingRoleResult {
  readonly track: BuyingCommitteeTrack;
  readonly department: DeterministicContactDepartment | undefined;
  readonly buyingRole: 'decision_maker' | 'technical_evaluator' | 'influencer' | undefined;
  readonly seniority: 'c_level' | 'vp' | 'director' | 'manager' | 'staff' | undefined;
  readonly isTargetRole: boolean;
}

export function inferOtherDepartment(text: string): DeterministicContactDepartment | undefined {
  const norm = (text ?? '').normalize('NFKC').trim();
  if (!norm) return undefined;
  if (SALES_NON_TARGET_RE.test(norm)) {
    return 'sales';
  }
  if (FINANCE_NON_TARGET_RE.test(norm)) {
    return 'finance';
  }
  if (HR_NON_TARGET_RE.test(norm) || IT_NON_TARGET_RE.test(norm) || MARKETING_NON_TARGET_RE.test(norm)) {
    return 'other';
  }
  if (hasProcurementRoleSignal(norm)) {
    return 'procurement';
  }
  if (PRODUCTION_COMPOUND_HEAD_RE.test(norm) || PRODUCTION_DOMAIN_RE.test(norm)) {
    return 'production';
  }
  if (LOGISTICS_NON_TARGET_RE.test(norm) || /(?<!\p{L})(?:operations|operazioni|operaciones|op[ée]rations|betrieb\p{L}*)(?!\p{L})/iu.test(norm)) {
    return 'operations';
  }
  if (ENGINEERING_ROLE_RE.test(norm)) {
    return 'engineering';
  }
  return undefined;
}

function inferGeneralSeniority(
  text: string,
): DeterministicBuyingRoleResult['seniority'] {
  if (!text) return undefined;
  if (/(?:(?<!\p{L})(?:ceo|cfo|cto|coo|cio|cmo|cpo|cro|chief|founder|co-?founder|owner|inhaber\p{L}*|gesellschafter\p{L}*|gesch[äa]ftsf[üu]hr\p{L}*|vorstand\p{L}*|managing\s+director|general\s+manager|pr[ée]sident\p{L}*|president|directeur\s+g[ée]n[ée]ral|directrice\s+g[ée]n[ée]rale|direttore\s+generale|director[a]?\s+general|gerente\s+general|algemeen\s+directeur|prezes|toimitusjohtaja|daglig\s+leder)(?!\p{L})|(?:代表取締役|社長|总经理|董事长|总裁|대표이사))/iu.test(text)) {
    return 'c_level';
  }
  if (/(?<!\p{L})(?:vp|svp|evp|vice\s+president|prokurist\p{L}*)(?!\p{L})/iu.test(text)) {
    return 'vp';
  }
  if (/(?:(?<!\p{L})(?:director|direttore|directeur|directrice|diretor|dyrektor\p{L}*|head\s+of|leiter\p{L}*|leitung|abteilungsleiter\p{L}*|bereichsleiter\p{L}*|werksleiter\p{L}*|betriebsleiter\p{L}*|produktionsleiter\p{L}*|fertigungsleiter\p{L}*|responsabile|responsable|chef|sjef|p[äa][äa]llikk[öo]|johtaj\p{L}*)(?!\p{L})|(?:总监|厂长|部長|工場長|본부장|부장))/iu.test(text)) {
    return 'director';
  }
  if (/(?:(?<!\p{L})(?:manager\p{L}*|lead|team\s*lead|projektleiter\p{L}*|gerente|jefe|jefa|kierownik\p{L}*|supervisor|superintendent|koordinator\p{L}*|coordinator|m[üu]d[üu]r\p{L}*)(?!\p{L})|(?:经理|主管|负责人|課長|팀장))/iu.test(text)) {
    return 'manager';
  }
  if (/(?<!\p{L})(?:specialist|spezialist\p{L}*|engineer\p{L}*|ingenieur\p{L}*|ing[ée]nieur\p{L}*|ingegner\p{L}*|ingenier\p{L}*|analyst|consultant|berater\p{L}*|assistant|assistent\p{L}*|referent\p{L}*|associate|buyer|eink[äa]ufer\p{L}*|sachbearbeiter\p{L}*)(?!\p{L})/iu.test(text)) {
    return 'staff';
  }
  return undefined;
}

/** 确定性多语种职位角色映射：将多语种头衔与法定公示职务映射到目标买家角色、部门与职级。 */
export function classifyContactBuyingRole(
  title?: string | null,
  options?: { statutoryExecutive?: boolean; country?: string | null },
): DeterministicBuyingRoleResult {
  const cls = classifyBuyingCommitteeTrack(title, { country: options?.country });
  const text = (title ?? '').normalize('NFKC').trim();
  if (cls.track === 'sourcing') {
    const isCLevel = /(?<!\p{L})(?:cpo|chief\s+procurement)(?!\p{L})/iu.test(text);
    const isVp = /(?<!\p{L})(?:vp|vice\s+president)(?!\p{L})/iu.test(text);
    const isDirector = /(?:(?<!\p{L})(?:director|leiter\p{L}*|leitung|directeur|directrice|direttore|diretor|dyrektor\p{L}*|head|chef|sjef|p[äa][äa]llikk[öo]|johtaj\p{L}*)(?!\p{L})|(?:总监|部長|본부장|부장))/iu.test(text);
    return {
      track: 'sourcing',
      department: 'procurement',
      buyingRole: 'decision_maker',
      seniority: isCLevel ? 'c_level' : isVp ? 'vp' : isDirector ? 'director' : 'manager',
      isTargetRole: true,
    };
  }
  if (cls.track === 'technical') {
    const isProdHead =
      hasProductionHeadSignal(text) &&
      !SALES_NON_TARGET_RE.test(text) &&
      !FINANCE_NON_TARGET_RE.test(text);
    const isCLevel = /(?<!\p{L})(?:cto|chief\s+technology)(?!\p{L})/iu.test(text);
    const isVp = /(?<!\p{L})(?:vp|vice\s+president)(?!\p{L})/iu.test(text);
    const isDirector = /(?:(?<!\p{L})(?:director|leiter\p{L}*|leitung|head|direttore|diretor|directeur|directrice|dyrektor\p{L}*|chef|sjef|p[äa][äa]llikk[öo]|johtaj\p{L}*)(?!\p{L})|(?:总监|厂长|部長|工場長|总工|본부장|부장))/iu.test(text);
    return {
      track: 'technical',
      department: isProdHead ? 'production' : 'engineering',
      buyingRole: isProdHead ? 'decision_maker' : 'technical_evaluator',
      seniority: isCLevel ? 'c_level' : isVp ? 'vp' : isDirector ? 'director' : 'manager',
      isTargetRole: true,
    };
  }
  if (cls.track === 'executive' || options?.statutoryExecutive) {
    const isVp = /(?<!\p{L})(?:vice\s+president|vp|prokurist\p{L}*)(?!\p{L})/iu.test(text);
    const isDirector = !hasStrongExecutiveSignal(text, options?.country) && !options?.statutoryExecutive && SENIOR_OPERATIONS_HEAD_RE.test(text);
    return {
      track: 'executive',
      department: 'management',
      buyingRole: 'decision_maker',
      seniority: isVp ? 'vp' : isDirector ? 'director' : 'c_level',
      isTargetRole: true,
    };
  }
  if (cls.track === 'assistant') {
    const isProcAssistant = hasProcurementRoleSignal(text) || PROC_ASSISTANT_RE.test(text);
    return {
      track: 'assistant',
      department: isProcAssistant ? 'procurement' : 'other',
      buyingRole: 'influencer',
      seniority: 'staff',
      isTargetRole: isProcAssistant,
    };
  }
  const department = inferOtherDepartment(text);
  const seniority = inferGeneralSeniority(text);
  return {
    track: 'other',
    department,
    buyingRole: seniority === 'c_level' || seniority === 'vp' || seniority === 'director'
      ? 'influencer'
      : undefined,
    seniority,
    isTargetRole: false,
  };
}

/** 按目标语种映射部门称呼（零汉字，供外语转介请求信与同事内推转介包使用）。 */
const LOCALIZED_DEPARTMENT_LABELS: Readonly<
  Record<string, Readonly<Record<BuyingCommitteeTrack, string>>>
> = Object.freeze({
  it: Object.freeze({
    sourcing: 'Ufficio Acquisti',
    technical: 'Ufficio Tecnico',
    executive: 'Direzione Generale',
    assistant: 'Ufficio Acquisti',
    other: 'Ufficio Acquisti',
  }),
  de: Object.freeze({
    sourcing: 'Einkauf / Beschaffung',
    technical: 'Technik / Engineering',
    executive: 'Geschäftsführung',
    assistant: 'Einkaufsleitung',
    other: 'Einkauf / Beschaffung',
  }),
  es: Object.freeze({
    sourcing: 'Departamento de Compras',
    technical: 'Dirección Técnica',
    executive: 'Dirección General',
    assistant: 'Departamento de Compras',
    other: 'Departamento de Compras',
  }),
  fr: Object.freeze({
    sourcing: 'Service Achats',
    technical: 'Direction Technique',
    executive: 'Direction Générale',
    assistant: 'Service Achats',
    other: 'Service Achats',
  }),
  pt: Object.freeze({
    sourcing: 'Departamento de Compras',
    technical: 'Diretoria Técnica',
    executive: 'Diretoria Geral',
    assistant: 'Departamento de Compras',
    other: 'Departamento de Compras',
  }),
  en: Object.freeze({
    sourcing: 'Procurement / Purchasing',
    technical: 'Technical / Engineering',
    executive: 'Management / Executive',
    assistant: 'Procurement / Purchasing',
    other: 'Procurement / Purchasing',
  }),
});

export function localizedDepartmentLabel(
  track: BuyingCommitteeTrack,
  language: string,
): string {
  const lang = (language || 'en').trim().toLowerCase().slice(0, 2);
  const table = LOCALIZED_DEPARTMENT_LABELS[lang] ?? LOCALIZED_DEPARTMENT_LABELS.en!;
  return table[track] ?? table.other;
}

/** 按 S > A > B > C 4 级通道分层，彻底把具名直邮/部门直达箱与 info@ 剥离。 */
export function classifyContactChannelTier(input: ContactChannelInput): ContactChannelTier {
  const email = (input.email ?? '').trim().toLowerCase();
  const hasNamedPerson = Boolean((input.fullName ?? '').trim()) && input.nameDerivedPendingReview !== true;
  const classified = email ? classifyContactEmail(email) : null;
  const isPersonalEmail = classified?.emailType === 'personal' || classified?.emailType === 'other';

  if (email && hasNamedPerson && input.emailVerificationState === 'VALID' && isPersonalEmail) {
    return 'S';
  }
  if (email && classified && FUNCTIONAL_A_TIER_TYPES.has(classified.emailType)) {
    return 'A';
  }
  // #96-1：具名决策人 + 非 INVALID 个人邮箱（CATCH_ALL_RISKY / UNKNOWN）归入 B 级，绝不与纯 info@ 同落 C 级。
  if (email && hasNamedPerson && input.emailVerificationState !== 'INVALID' && isPersonalEmail) {
    return 'B';
  }
  if (
    (input.linkedinUrl && input.linkedinUrl.trim()) ||
    (input.vendorPortalUrl && input.vendorPortalUrl.trim()) ||
    (input.publicWhatsappUrl && input.publicWhatsappUrl.trim())
  ) {
    return 'B';
  }
  return 'C';
}

/** 硬校验领英 3 句连接附言：≤280 字符、禁未替换占位符、禁外链/附件推销、禁模板化套话。 */
export function validateLinkedInConnectionNote(note: string): LinkedInNoteValidation {
  const trimmed = note.trim();
  const charCount = Array.from(trimmed).length;
  const violations: string[] = [];
  if (charCount === 0) violations.push('EMPTY_NOTE');
  if (charCount > LINKEDIN_MAX_CHARS) violations.push(`EXCEEDS_280_CHARS:${charCount}`);
  if (LINKEDIN_PLACEHOLDER_RE.test(trimmed)) violations.push('UNREPLACED_PLACEHOLDER');
  if (LINKEDIN_URL_RE.test(trimmed)) violations.push('CONTAINS_URL');
  if (LINKEDIN_SPAM_ATTACHMENT_RE.test(trimmed)) violations.push('CONTAINS_ATTACHMENT_OR_PRICE_PITCH');
  if (LINKEDIN_ROBOTIC_OPENER_RE.test(trimmed)) violations.push('ROBOTIC_OPENER');
  return { ok: violations.length === 0, charCount, violations };
}

function clipLinkedInNote(text: string): string {
  const compact = text.replace(/\s+/gu, ' ').trim();
  const chars = Array.from(compact);
  if (chars.length <= LINKEDIN_MAX_CHARS) return compact;
  return `${chars.slice(0, LINKEDIN_MAX_CHARS - 1).join('').trimEnd()}…`;
}

/** 生成人机协同领英副驾剧本（3 套开场模板 + 三次法则 + 账号安全限速 + 5 项主页体检）。 */
export function buildLinkedInCoPilotPlaybook(input: {
  firstName: string;
  /** 为 true 时不把推测姓名当真名使用，改用目标语言通用问候（如 Hello, / Guten Tag,）。 */
  nameDerivedPendingReview?: boolean;
  /** 目标语言主标签（缺省英文）；仅在无真名或推测姓名待核时决定通用问候语。 */
  language?: string | null;
  companyName: string;
  sellerValueProp: string;
  commonGroundHook?: string | null;
  technicalQuestion?: string | null;
}): LinkedInCoPilotPlaybook {
  const trimmedFirst = input.nameDerivedPendingReview === true ? '' : input.firstName.trim();
  const salutation = trimmedFirst
    ? `Hi ${trimmedFirst},`
    : genericOutreachGreeting(input.language ?? 'en');
  const company = input.companyName.trim();
  const prop = input.sellerValueProp.trim();
  const hook =
    (input.commonGroundHook ?? '').trim() || `your recent projects at ${company}`;
  const techQ =
    (input.technicalQuestion ?? '').trim() ||
    `how ${company} currently evaluates new backup suppliers on technical specs and delivery stability?`;

  return {
    templates: {
      common_ground: clipLinkedInNote(
        `${salutation} saw ${hook}. We manufacture directly in-house (${prop}). Would a brief technical exchange be useful?`,
      ),
      differentiated_cold: clipLinkedInNote(
        `${salutation} noticed ${company}'s market focus. As a factory-direct team (${prop}), we help European & global buyers add a resilient second source. Open to connecting?`,
      ),
      technical_question: clipLinkedInNote(
        `${salutation} quick technical question on ${techQ} We build ${prop} in-house — happy to swap notes if relevant.`,
      ),
    },
    followUpRule: {
      commentAfterDays: 7,
      switchSecondContactAfterDays: 7,
      firstMessageWithinHoursAfterAccept: 48,
    },
    pacingLimits: {
      newAccountMaxPerDay: 15,
      agedAccountMaxPerDay: 25,
      maxTouchesPerPersonPerWeek: 1,
    },
    profileAuditChecklist: [
      '真人专业商务头像（非公司 Logo 或卡通图）',
      'Headline 写清能为买家解决的具体产能/规格问题，而非仅写 Sales Manager',
      'About 首段用英文写清核心认证、产能、交期与出口市场',
      'Featured 置顶 1 份认证清单或工厂实拍图集（不放硬广报价单）',
      '近 30 天有 ≥2 条行业技术/展会真实原创或转发动态',
    ],
  };
}

/** C 级 info@ 兜底策略改造：强制改发 3 句「转交请求信（Referral-First）」，绝不发长篇推销信。 */
export function buildReferralFirstInfoDraft(input: {
  language: string;
  buyerCompanyName: string;
  targetDepartmentLabel: string;
  sellerProductSummary: string;
  sellerLegalName: string;
}): { subject: string; body: string } {
  const lang = input.language.trim().toLowerCase().slice(0, 2);
  const dept = input.targetDepartmentLabel.trim();
  const prod = input.sellerProductSummary.trim();
  const seller = input.sellerLegalName.trim();
  const buyer = input.buyerCompanyName.trim();

  if (lang === 'de') {
    return {
      subject: `Kurze Weiterleitungsbitte – ${dept} (${buyer})`,
      body: [
        `Guten Tag,`,
        `könnten Sie diese kurze Anfrage bitte an die zuständige Person im Bereich ${dept} bei ${buyer} weiterleiten?`,
        `Wir fertigen ${prod} direkt im eigenen Werk und möchten kurz prüfen, ob ein technischer Austausch sinnvoll ist.`,
        `Vielen Dank für Ihre kurze Hilfe — ${seller}.`,
      ].join('\n\n'),
    };
  }
  if (lang === 'it') {
    return {
      subject: `Cortese richiesta di inoltro – ${dept} (${buyer})`,
      body: [
        `Buongiorno,`,
        `potrebbe gentilmente inoltrare questo breve messaggio al referente ${dept} di ${buyer}?`,
        `Produciamo direttamente ${prod} e vorremmo verificare se possa essere utile un breve confronto tecnico.`,
        `Grazie mille per la collaborazione — ${seller}.`,
      ].join('\n\n'),
    };
  }
  if (lang === 'es') {
    return {
      subject: `Breve solicitud de reenvío – ${dept} (${buyer})`,
      body: [
        `Hola,`,
        `¿podría reenviar este breve mensaje al responsable de ${dept} en ${buyer}?`,
        `Fabricamos directamente ${prod} y quisiéramos confirmar si tiene sentido un breve intercambio técnico.`,
        `Muchas gracias por su ayuda — ${seller}.`,
      ].join('\n\n'),
    };
  }
  if (lang === 'pt') {
    return {
      subject: `Breve pedido de encaminhamento – ${dept} (${buyer})`,
      body: [
        `Olá,`,
        `poderia encaminhar esta breve mensagem ao responsável por ${dept} na ${buyer}?`,
        `Fabricamos diretamente ${prod} e gostaríamos de verificar se faz sentido uma breve conversa técnica.`,
        `Muito obrigado pela ajuda — ${seller}.`,
      ].join('\n\n'),
    };
  }
  if (lang === 'fr') {
    return {
      subject: `Demande de transmission – ${dept} (${buyer})`,
      body: [
        `Bonjour,`,
        `pourriez-vous transmettre ce court message au responsable ${dept} chez ${buyer} ?`,
        `Nous fabriquons directement ${prod} et souhaitons vérifier si un bref échange technique serait pertinent.`,
        `Merci beaucoup pour votre aide — ${seller}.`,
      ].join('\n\n'),
    };
  }
  return {
    subject: `Quick routing request – ${dept} at ${buyer}`,
    body: [
      `Hello,`,
      `could you kindly point me to the right person handling ${dept} at ${buyer}?`,
      `We manufacture ${prod} directly in-house and would appreciate a brief check on whether a technical note is relevant.`,
      `Thank you for your help — ${seller}.`,
    ].join('\n\n'),
  };
}

/**
 * 武器 10：<=60 词同事内推转介包（Forwardable Blurb），便于前台/销售/工程师一键转发给内部采购或技术决策人。
 */
export function buildForwardableBlurb(input: {
  language: string;
  buyerCompanyName: string;
  targetDept: string;
  sellerProductSummary: string;
  sellerLegalName: string;
}): string {
  const lang = (input.language || 'en').trim().toLowerCase().slice(0, 2);
  const buyer = input.buyerCompanyName.trim();
  const dept = input.targetDept.trim();
  const prod = input.sellerProductSummary.trim();
  const seller = input.sellerLegalName.trim();

  let raw: string;
  if (lang === 'it') {
    raw = `Nota inoltrabile (${dept} – ${buyer}): ${seller} produce direttamente ${prod}. Possiamo inviare schede tecniche, certificazioni e tempi di consegna per valutare un secondo fornitore affidabile.`;
  } else if (lang === 'de') {
    raw = `Weiterleitbare Kurzinfo (${dept} – ${buyer}): ${seller} fertigt ${prod} direkt im eigenen Werk. Gern teilen wir Datenblätter, Zertifikate und Lieferzeiten für eine Zweitlieferanten-Prüfung.`;
  } else if (lang === 'es') {
    raw = `Nota reenviable (${dept} – ${buyer}): ${seller} fabrica directamente ${prod}. Podemos compartir fichas técnicas, certificaciones y plazos de entrega para evaluar un proveedor alternativo.`;
  } else if (lang === 'fr') {
    raw = `Note transférable (${dept} – ${buyer}) : ${seller} fabrique directement ${prod}. Nous pouvons transmettre fiches techniques, certifications et délais pour évaluer une seconde source fiable.`;
  } else if (lang === 'pt') {
    raw = `Nota encaminhável (${dept} – ${buyer}): a ${seller} fabrica diretamente ${prod}. Podemos enviar fichas técnicas, certificações e prazos de entrega para avaliação de fornecedor alternativo.`;
  } else {
    raw = `Forwardable note (${dept} – ${buyer}): ${seller} manufactures ${prod} directly in-house. Happy to share technical datasheets, certifications, and standard lead times as a qualified backup source.`;
  }
  const words = raw.trim().split(/\s+/u);
  return words.length <= 60 ? raw.trim() : `${words.slice(0, 59).join(' ')}…`;
}

/** 35+ 出口国当地工作时区与国际拨号提示静态表（零外部依赖、零瞎猜）。 */
const OUTREACH_WINDOW_BY_COUNTRY: Readonly<Record<string, string>> = Object.freeze({
  DE: 'CET(UTC+1/+2) 08:30-17:00 | Dial:+49',
  AT: 'CET(UTC+1/+2) 08:30-17:00 | Dial:+43',
  CH: 'CET(UTC+1/+2) 08:30-17:00 | Dial:+41',
  IT: 'CET(UTC+1/+2) 09:00-17:30 | Dial:+39',
  FR: 'CET(UTC+1/+2) 09:00-17:30 | Dial:+33',
  ES: 'CET(UTC+1/+2) 09:30-18:00 | Dial:+34',
  NL: 'CET(UTC+1/+2) 09:00-17:00 | Dial:+31',
  BE: 'CET(UTC+1/+2) 09:00-17:30 | Dial:+32',
  PL: 'CET(UTC+1/+2) 08:30-16:30 | Dial:+48',
  CZ: 'CET(UTC+1/+2) 08:30-16:30 | Dial:+420',
  SK: 'CET(UTC+1/+2) 08:30-16:30 | Dial:+421',
  HU: 'CET(UTC+1/+2) 08:30-17:00 | Dial:+36',
  SE: 'CET(UTC+1/+2) 08:30-16:30 | Dial:+46',
  DK: 'CET(UTC+1/+2) 08:30-16:30 | Dial:+45',
  NO: 'CET(UTC+1/+2) 08:30-16:30 | Dial:+47',
  GB: 'GMT(UTC+0/+1) 09:00-17:30 | Dial:+44',
  UK: 'GMT(UTC+0/+1) 09:00-17:30 | Dial:+44',
  IE: 'GMT(UTC+0/+1) 09:00-17:30 | Dial:+353',
  PT: 'WET(UTC+0/+1) 09:00-17:30 | Dial:+351',
  FI: 'EET(UTC+2/+3) 08:30-16:30 | Dial:+358',
  RO: 'EET(UTC+2/+3) 09:00-17:30 | Dial:+40',
  GR: 'EET(UTC+2/+3) 09:00-17:30 | Dial:+30',
  TR: 'TRT(UTC+3) 09:00-17:30 | Dial:+90',
  AE: 'GST(UTC+4) 09:00-17:30(Mon-Fri) | Dial:+971',
  SA: 'AST(UTC+3) 09:00-17:00(Sun-Thu) | Dial:+966',
  QA: 'AST(UTC+3) 08:30-16:30(Sun-Thu) | Dial:+974',
  ZA: 'SAST(UTC+2) 08:30-17:00 | Dial:+27',
  US: 'EST/PST(UTC-5/-8) 09:00-17:00 | Dial:+1',
  CA: 'EST/PST(UTC-5/-8) 09:00-17:00 | Dial:+1',
  MX: 'CST(UTC-6) 09:00-18:00 | Dial:+52',
  BR: 'BRT(UTC-3) 09:00-17:30 | Dial:+55',
  CL: 'CLT(UTC-4/-3) 09:00-17:30 | Dial:+56',
  CO: 'COT(UTC-5) 08:30-17:30 | Dial:+57',
  AR: 'ART(UTC-3) 09:00-18:00 | Dial:+54',
  AU: 'AEST(UTC+10/+11) 09:00-17:00 | Dial:+61',
  NZ: 'NZST(UTC+12/+13) 09:00-17:00 | Dial:+64',
  JP: 'JST(UTC+9) 09:00-17:30 | Dial:+81',
  KR: 'KST(UTC+9) 09:00-18:00 | Dial:+82',
  SG: 'SGT(UTC+8) 09:00-17:30 | Dial:+65',
  MY: 'MYT(UTC+8) 09:00-17:30 | Dial:+60',
  TH: 'ICT(UTC+7) 09:00-17:30 | Dial:+66',
  VN: 'ICT(UTC+7) 08:30-17:30 | Dial:+84',
  ID: 'WIB(UTC+7) 09:00-17:00 | Dial:+62',
  PH: 'PHT(UTC+8) 09:00-17:30 | Dial:+63',
  IN: 'IST(UTC+5:30) 09:30-18:00 | Dial:+91',
});

export function countryOutreachWindow(countryCode: string | null | undefined): string | null {
  const cc = (countryCode ?? '').trim().toUpperCase();
  return cc ? (OUTREACH_WINDOW_BY_COUNTRY[cc] ?? null) : null;
}
