import { GENERIC_CONTACT_TITLE } from '../provider-contract';
import { GENERIC_NAME_TOKENS } from './social-role-lexicon';

/**
 * 联系人质量守卫（跨公司串名、法律声明误抓、非采购噪音岗位、空职位无渠道噪音）：
 * 供 `social_presence` / `decision_maker` / 读模型与导出共享。
 */

const UNRELATED_BUSINESS_MODIFIERS = new Set([
  'fitness', 'gym', 'wellness', 'salon', 'spa', 'beauty', 'barbershop', 'cosmetics',
  'restaurant', 'bistro', 'cafe', 'coffee', 'bakery', 'pizzeria', 'hotel', 'motel', 'resort',
  'school', 'academy', 'university', 'college', 'church', 'ministry', 'charity',
  'photography', 'photo', 'studio', 'music', 'records', 'entertainment', 'gaming',
  'oilfield', 'drilling', 'trucking', 'freight', 'realty', 'dental', 'clinic', 'hospital',
  'veterinary', 'pharmacy', 'boutique', 'jewelry', 'fashion', 'apparel', 'motors', 'auto',
]);

const US_CORPORATE_SUFFIX_RE = /\b(?:corp\.?|corporation|llc|inc\.?)\b/iu;
const EU_NON_US_COUNTRIES = new Set([
  'IT', 'DE', 'AT', 'CH', 'FR', 'ES', 'NL', 'BE', 'PL', 'PT', 'SE', 'DK', 'FI', 'NO',
  'CZ', 'HU', 'RO', 'SK', 'SI', 'HR', 'GR', 'IE', 'LU', 'GB', 'UK',
]);

const LEGAL_DISCLAIMER_RE =
  /(?:§\s*\d+|rstv|mdstv|datenschutz(?:beauftragte[rn]?)?|verantwortlich\s+im\s+sinne|impressum|partita\s+iva|\bp\.?\s*iva\b|codice\s+fiscale|registro\s+imprese|privacy\s+policy|cookie\s+policy|terms\s+of\s+use|all\s+rights\s+reserved)/iu;

const NON_BUYER_JUNK_ROLE_RE =
  /(?:^|[\s/|,;()–—-])(?:hr[\s-]*manager(?:in)?|human\s+resources|recruiter|recruiting|talent\s+acquisition|personalreferent(?:in)?|personalleiter(?:in)?|personalwesen|praktikant(?:in)?|werkstudent(?:in)?|trainee|intern(?:ship)?|student(?:in)?|auszubildende[rn]?|azubi|buchhaltung|lohnbuchhaltung|payroll|accountant|controller|controlling|treasury|receptionist|empfang|sekretariat|monteur(?:in)?|lattoniere|operaio|magazziniere|autista|driver|cleaner|housekeeping|security\s+guard|personal\s+trainer|fitness\s+(?:coach|instructor|trainer))(?=$|[\s/|,;()–—-])/iu;

function foldTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/ß/gu, 'ss')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

/**
 * 识别社媒标题里的「同名异企」串名：
 * 1) 紧跟在公司核心词后面出现完全无关的商业后缀词（例如 `K-Energy` 撞上 `K-Energy Fitness`）；
 * 2) 目标公司为欧洲企业且自身名称不含 `Corp/LLC/Inc`，但社媒标题紧跟 `Services Corp.` / `LLC` / `Inc.`
 *   （例如意大利 `FAST ENERGY` 撞上美国 `Fast Energy Services Corp.`）。
 */
export function isCrossCompanySocialMismatch(
  headlineRemainder: string,
  company: { name: string; domain?: string; country?: string },
): boolean {
  const companyTokens = foldTokens(company.name);
  const companySet = new Set(companyTokens);
  const headTokens = foldTokens(headlineRemainder);
  if (companyTokens.length === 0 || headTokens.length === 0) return false;

  // 1) 公司核心词（去掉常见法律形态）在标题中出现后，紧邻 1-2 个词内带无关商业行业词且公司本身不含该词
  const anchorTokens = companyTokens.filter(
    (token) => token.length >= 3 && !['srl', 'spa', 'gmbh', 'ag', 'ltd', 'sas', 'bv', 'nv', 'group', 'italia', 'italy'].includes(token),
  );
  if (anchorTokens.length > 0) {
    const lastAnchor = anchorTokens[anchorTokens.length - 1]!;
    for (let i = 0; i < headTokens.length; i += 1) {
      if (headTokens[i] !== lastAnchor) continue;
      const window = headTokens.slice(i + 1, i + 3);
      if (window.some((word) => UNRELATED_BUSINESS_MODIFIERS.has(word) && !companySet.has(word))) {
        return true;
      }
    }
  }

  // 2) 欧洲本地公司不含 US 法律后缀，但标题里明确挂载 Corp./LLC/Inc.
  const country = (company.country ?? '').trim().toUpperCase();
  const companyHasUsSuffix = US_CORPORATE_SUFFIX_RE.test(company.name);
  if (country && EU_NON_US_COUNTRIES.has(country) && !companyHasUsSuffix && US_CORPORATE_SUFFIX_RE.test(headlineRemainder)) {
    return true;
  }

  return false;
}

/**
 * 判断社媒或官网抽取到的联系人是否属于明确的非买家噪音：
 * - 法律免责声明/隐私条款文本被当成姓名或职位（`§55 RStV`、`Datenschutz`、`P.IVA` 等）；
 * - 明确的 HR / 实习生 / 财务出纳 / 一线施工工种 / 健身教练等非采购决策岗位；
 * - 既无职位又无任何可达联系点（邮箱/电话/LinkedIn 全空）的空白占位人（如 Centroplan 的 21 条空壳人）。
 */
export function isJunkContactCandidate(candidate: {
  fullName?: string | null;
  title?: string | null;
  email?: string | null;
  phone?: string | null;
  linkedin?: string | null;
  requireSignalOrTitle?: boolean;
}): boolean {
  const name = (candidate.fullName ?? '').trim();
  const title = (candidate.title ?? '').trim();

  if (name && LEGAL_DISCLAIMER_RE.test(name)) return true;
  if (title && LEGAL_DISCLAIMER_RE.test(title)) return true;
  if (title && NON_BUYER_JUNK_ROLE_RE.test(title)) return true;

  if (candidate.requireSignalOrTitle) {
    const hasChannel = Boolean(
      candidate.email?.trim() || candidate.phone?.trim() || candidate.linkedin?.trim(),
    );
    if (!title && !hasChannel) return true;
  }

  return false;
}

const PLACEHOLDER_CONTACT_NAME_RE =
  /^(?:公开联系点|公开总机|个人邮箱|公司邮箱|企业邮箱|通用邮箱|公开邮箱)(?:$|[\s(（:：-])|^(?:company\s+switchboard|switchboard|public\s+contact(?:\s+point)?|general\s+contact|personal\s+email|company\s+email|corporate\s+email|generic\s+email)(?:$|[\s(（:：-])/iu;

/** 是否为非具名占位联系人（`public_web` 总机/个人邮箱/公司邮箱等历史自动占位记录，非真实具名决策人）。 */
export function isPlaceholderContact(contact: {
  fullName?: string | null;
  title?: string | null;
}): boolean {
  const title = (contact.title ?? '').trim().toLowerCase();
  if (title === GENERIC_CONTACT_TITLE) return true;
  const name = (contact.fullName ?? '').trim();
  if (!name) return false;
  return PLACEHOLDER_CONTACT_NAME_RE.test(name);
}

/** The dedupe job retains the old ID for references and rollback. A row with new person data stays visible. */
export function isMergedContactPlaceholder(contact: {
  id: string;
  dedupeKey: string | null;
  fullName: string;
  title: string | null;
  department: string | null;
  seniority: string | null;
  primarySourceUrl: string | null;
  contactPoints: readonly unknown[];
}): boolean {
  return contact.dedupeKey === `b5-merged:${contact.id}` &&
    contact.fullName === 'Public contact (merged)' && contact.title === GENERIC_CONTACT_TITLE &&
    contact.department === null && contact.seniority === null && contact.primarySourceUrl === null &&
    contact.contactPoints.length === 0;
}

/** 兼容既有导出名：是否为通用总机或历史非具名邮箱占位记录（非具名决策人）。 */
export function isGenericSwitchboardContact(contact: {
  fullName?: string | null;
  title?: string | null;
}): boolean {
  return isPlaceholderContact(contact);
}

const LEGAL_ENTITY_PHRASE_RE =
  /([A-Za-zÀ-ÖØ-öø-ÿ0-9][A-Za-zÀ-ÖØ-öø-ÿ0-9.&'-]*(?:\s+[A-Za-zÀ-ÖØ-öø-ÿ0-9.&'-]+){0,4})\s+(?:GmbH(?:\s*&\s*Co\.?\s*KG)?|mbH|AG|KG|OHG|UG|Inc\.?|Ltd\.?|Limited|LLC|Corp\.?|Corporation|S\.?r\.?l\.?|S\.?p\.?A\.?|S\.?A\.?S\.?|S\.?A\.?R\.?L\.?|B\.?V\.?|N\.?V\.?|S\.?L\.?)\b/gu;

const LEGAL_ENTITY_STOPWORDS = new Set([
  'gmbh', 'mbh', 'ag', 'kg', 'ohg', 'ug', 'co', 'inc', 'ltd', 'limited', 'llc',
  'corp', 'corporation', 'srl', 'spa', 'sas', 'sarl', 'bv', 'nv', 'sl',
  'der', 'die', 'das', 'und', 'von', 'bei', 'fuer', 'fur', 'the', 'of', 'at', 'for', 'and',
  'ceo', 'cfo', 'cto', 'coo', 'managing', 'director', 'geschaeftsfuehrer', 'geschaftsfuhrer',
  'geschaeftsfuehrerin', 'geschaftsfuhrerin', 'head', 'manager', 'leiter', 'leiterin',
  'vorstand', 'inhaber', 'owner', 'founder', 'partner', 'president', 'vp', 'prokurist',
]);

const TESTIMONIAL_CONTEXT_RE =
  /\b(?:testimonial|case\s+study|customer\s+(?:quote|story|review|reference)|success\s+story|kundenstimme\p{L}*|referenz\p{L}*|erfahrungsbericht\p{L}*|fallstudie\p{L}*|partner\s+quote|installer\s+quote|sagt|berichtet)\b|[„“”]/iu;

function targetIdentityTokens(company: { name?: string | null; domain?: string | null }): Set<string> {
  const all = new Set<string>();
  const distinctive = new Set<string>();
  const add = (tok: string) => {
    if (tok.length < 2 || LEGAL_ENTITY_STOPWORDS.has(tok)) return;
    all.add(tok);
    if (!GENERIC_NAME_TOKENS.has(tok)) distinctive.add(tok);
  };
  for (const tok of foldTokens(company.name ?? '')) add(tok);
  const host = (company.domain ?? '').trim().toLowerCase().replace(/^www\./u, '');
  const root = host.split('.')[0] ?? '';
  for (const tok of foldTokens(root)) add(tok);
  const compactRoot = root.replace(/[^a-z0-9]/gu, '');
  if (compactRoot.length >= 3) add(compactRoot);
  return distinctive.size > 0 ? distinctive : all;
}

function mentionsDistinctThirdPartyLegalEntity(
  text: string,
  targetTokens: ReadonlySet<string>,
): boolean {
  if (!text || targetTokens.size === 0) return false;
  LEGAL_ENTITY_PHRASE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LEGAL_ENTITY_PHRASE_RE.exec(text)) !== null) {
    const rawEntityTokens = foldTokens(match[1] ?? '').filter(
      (tok) => tok.length >= 2 && !LEGAL_ENTITY_STOPWORDS.has(tok),
    );
    const distinctiveEntity = rawEntityTokens.filter((tok) => !GENERIC_NAME_TOKENS.has(tok));
    const entityTokens = distinctiveEntity.length > 0 ? distinctiveEntity : rawEntityTokens;
    if (entityTokens.length === 0) continue;
    const overlapsTarget = entityTokens.some((tok) => {
      if (targetTokens.has(tok)) return true;
      for (const target of targetTokens) {
        if (tok.length >= 4 && target.length >= 4 && (tok.includes(target) || target.includes(tok))) {
          return true;
        }
      }
      return false;
    });
    if (!overlapsTarget) return true;
  }
  return false;
}

/**
 * 拦截官网人物抽取中混入的第三方客户证言 / 案例访谈发言人（如 BayWa r.e. 案例页里的
 * `Geschäftsführer, Chalupa Solartechnik GmbH` 或 `CEO, TECHMASTER GmbH`），
 * 同时保留隶属目标公司本体的职务（如 `CFO der GOLDBECK SOLAR GmbH`）。
 */
export function isThirdPartyCompanyAttribution(
  candidate: {
    readonly title?: string | null;
    readonly evidence?: string | null;
    readonly email?: string | null;
  },
  company: { readonly name?: string | null; readonly domain?: string | null },
): boolean {
  const targetDomain = (company.domain ?? '').trim().toLowerCase().replace(/^www\./u, '');
  const email = (candidate.email ?? '').trim().toLowerCase();
  if (targetDomain && email.includes('@')) {
    const emailHost = email.slice(email.lastIndexOf('@') + 1);
    if (emailHost === targetDomain || emailHost.endsWith(`.${targetDomain}`)) {
      return false;
    }
  }
  const targetTokens = targetIdentityTokens(company);
  if (targetTokens.size === 0) return false;

  const hasKnownCompanyName = Boolean(company.name?.trim());
  const title = (candidate.title ?? '').trim();
  const evidence = (candidate.evidence ?? '').trim();
  const isTestimonialEvidence = Boolean(evidence && TESTIMONIAL_CONTEXT_RE.test(evidence));

  if (
    title &&
    (hasKnownCompanyName || isTestimonialEvidence) &&
    mentionsDistinctThirdPartyLegalEntity(title, targetTokens)
  ) {
    return true;
  }
  if (
    isTestimonialEvidence &&
    mentionsDistinctThirdPartyLegalEntity(evidence, targetTokens)
  ) {
    return true;
  }
  return false;
}
