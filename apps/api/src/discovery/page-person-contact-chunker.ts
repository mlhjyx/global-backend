import { parseHTML } from 'linkedom';
import {
  decodeHtmlEntities,
  decodeObfuscatedEmails,
  restoreObfuscatedEmailsInDocument,
} from './email-deobfuscation';

/**
 * 官网人员联系方式规则切块器（产品化版本，切块规则与 N2S/N2S2 试验第二阶段逐字一致）：
 * 将不可信公开 HTML 页面确定性地切分为「一个人或一组人 / 联系区」的原子候选块（atomicBlocks），
 * 并在不切断任何原子候选块的前提下打包为模型调用分块（modelChunks）。
 *
 * 纯确定性离线规则：零网络请求、零数据库访问、零密钥读取。
 */

export type CandidateBlockKind =
  | 'table_row'
  | 'table_kv'
  | 'dl_item'
  | 'list_item'
  | 'card'
  | 'footer_block'
  | 'impressum_block'
  | 'json_ld'
  | 'contact_block';

export interface AtomicCandidateBlock {
  readonly blockId: string;
  readonly blockKind: CandidateBlockKind;
  readonly tagPath: string;
  readonly sectionHeading?: string;
  readonly tableHeader?: string;
  readonly contextPrefix?: string;
  readonly isDocumentFooter: boolean;
  /** 块自身保真原文（已展开 href 链接、图标提示与行内反混淆邮箱）。 */
  readonly verbatimText: string;
  /** 带结构提示的完整块渲染文本。 */
  readonly renderedText: string;
  readonly charLength: number;
  /** 仅用于核对器 M3 保守人名补全：块内专用人名元素（h1-h6/strong/b/dt/th/itemprop=name/人名字段）的完整文字（不改变 promptChunkText）。 */
  readonly nameElementTexts?: readonly string[];
  /** 仅用于核对器 S1 同块多人子元素隔离校验：块内子块元素文本列表（不改变 promptChunkText）。 */
  readonly subElementTexts?: readonly string[];
  readonly signalSummary: {
    readonly hasPhoneOrExt: boolean;
    readonly hasExtOnly: boolean;
    readonly hasEmail: boolean;
    readonly hasWhatsappOrIm: boolean;
    readonly hasSocial: boolean;
    readonly hasFormOrPortal: boolean;
  };
}

export interface ModelCallChunk {
  readonly chunkIndex: number;
  readonly blockIds: readonly string[];
  readonly blockKinds: readonly CandidateBlockKind[];
  /** 结构化原子块引用，供核对器执行 R0 同原子块共现与完整人名扩写（不改变 promptChunkText）。 */
  readonly atomicBlocks: readonly AtomicCandidateBlock[];
  readonly pageSwitchboardHint?: string;
  /** 各原子块原文拼接（不含页级总机提示头）。 */
  readonly bodyVerbatimText: string;
  /** 送给模型的完整分块文本（含页级总机参考头与各块结构提示）。 */
  readonly promptChunkText: string;
  readonly charLength: number;
  readonly estimatedTokens: number;
}

export interface PageChunkingInput {
  readonly pageId: string;
  readonly pageUrl: string;
  readonly html: string;
  readonly companyName?: string;
  readonly companyDomain?: string;
  readonly countryHint?: string;
  readonly sourceOrigin?: 'own_website' | 'directory' | 'trade_fair' | 'other';
  readonly pageKind?: string;
  readonly maxChunkChars?: number;
  readonly maxBlocksPerChunk?: number;
}

export interface PageChunkingResult {
  readonly pageId: string;
  readonly pageUrl: string;
  readonly htmlBytes: number;
  readonly pageSwitchboardPhones: readonly string[];
  readonly atomicBlocks: readonly AtomicCandidateBlock[];
  readonly modelChunks: readonly ModelCallChunk[];
}

export const DEFAULT_PERSON_CONTACT_MAX_CHUNK_CHARS = 3_600;
export const DEFAULT_PERSON_CONTACT_MAX_BLOCKS_PER_CHUNK = 16;
const MAX_CHUNKER_HTML_CHARS = 2_500_000;
/** 防止极端病态超大 DOM 阻塞 Worker 事件循环的安全遍历节点上限（远高于正常真实网页）。 */
const MAX_CHUNKER_DECOMPOSE_VISITS = 50_000;

const SKIP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'canvas',
  'object',
  'embed',
  'audio',
  'video',
  'map',
  'meta',
  'link',
  'title',
  'select',
  'option',
  'base',
]);

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hr',
  'html',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'tr',
  'ul',
]);

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

const DEDICATED_NAME_ELEMENT_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'dt',
  'th',
  'figcaption',
  'legend',
  'summary',
]);

const NAME_FIELD_CLASS_INCLUDE_RE =
  /(?:^|[\s_-])(?:full[-_]?name|person[-_]?name|member[-_]?name|staff[-_]?name|contact[-_]?name|author[-_]?name|team[-_]?name|leader[-_]?name|director[-_]?name|employee[-_]?name|vcard[-_]?name|fn|name)(?:$|[\s_-])/iu;

const NAME_FIELD_CLASS_EXCLUDE_RE =
  /(?:^|[\s_-])(?:company|org(?:anization)?|brand|site|dept|department|division|title|role|job|position|location|city|address|country|office|branch|product|service|file|menu|nav|btn|button|icon|form|field|input|label|heading|section|page|tab|category|tag)(?:$|[\s_-])/iu;

const EXPLICIT_PERSON_NAME_LABEL_RE =
  /^(?:contact(?:\s+person)?|name|full\s*name|person|ansprechpartner(?:in)?|kontaktperson|nombre|nome|nom|联系人|姓名|担当者|氏名|담당자|성명|контактное\s+лицо|фио|ผู้ติดต่อ)\s*[:：]\s*(.+)$/iu;

const NAME_TABLE_COL_HEADER_RE =
  /^(?:name|full\s*name|contact(?:\s+person)?|person|staff|member|ansprechpartner(?:in)?|nombre|nome|nom|联系人|姓名|担当者|氏名|담당자|성명|фио|ผู้ติดต่อ)$/iu;

const SUB_BLOCK_ELEMENT_TAGS = new Set(['li', 'p', 'tr', 'div', 'article', 'section', 'dd', 'dt', 'td']);

function isCleanNameSlotText(raw: string): boolean {
  const txt = raw.replace(/\s+/gu, ' ').trim();
  if (txt.length < 2 || txt.length > 90) return false;
  if (!/\p{L}/u.test(txt)) return false;
  if (/@|https?:\/\/|www\.|\d{4,}|<tel:|<mailto:|\[图标:|\[联系表单:/iu.test(txt)) return false;
  if (/[|;•·\n]/u.test(txt)) return false;
  return true;
}

function isInsideOrganizationMicrodata(el: Element): boolean {
  for (let cur: Element | null = el.parentElement; cur; cur = cur.parentElement) {
    const it = (cur.getAttribute('itemtype') ?? '').toLowerCase();
    if (!it) continue;
    if (it.includes('person')) return false;
    if (it.includes('organization') || it.includes('localbusiness') || it.includes('postaladdress')) {
      return true;
    }
  }
  return false;
}

function extractNameAndSubElementHints(
  roots: readonly Element[],
  excluded: ReadonlySet<Element>,
  pageUrl: string,
  extraLeadHeadings?: readonly string[],
): { readonly nameElementTexts: string[]; readonly subElementTexts: string[] } {
  const nameSet = new Set<string>();
  const subSet = new Set<string>();
  const addName = (candidate: string) => {
    const cleaned = candidate.replace(/\s+/gu, ' ').trim();
    if (isCleanNameSlotText(cleaned) && nameSet.size < 32) {
      nameSet.add(cleaned);
    }
  };
  if (extraLeadHeadings) {
    for (const h of extraLeadHeadings) {
      addName(h);
    }
  }
  const visit = (el: Element, depth: number) => {
    if (depth > 16 || excluded.has(el)) return;
    const tag = el.localName;
    if (!tag || SKIP_TAGS.has(tag)) return;

    const hasChildBlock = Array.from(el.children).some((c) => BLOCK_TAGS.has(c.localName));
    const directText = (el.textContent ?? '').replace(/\s+/gu, ' ').trim();

    if (DEDICATED_NAME_ELEMENT_TAGS.has(tag) && !hasChildBlock) {
      const m = EXPLICIT_PERSON_NAME_LABEL_RE.exec(directText);
      addName(m ? m[1]! : directText);
    } else if (!hasChildBlock) {
      const itemprop = (el.getAttribute('itemprop') ?? '').trim().toLowerCase();
      const clsId = `${el.getAttribute('class') ?? ''} ${el.getAttribute('id') ?? ''}`.trim();
      if (itemprop === 'name' && !isInsideOrganizationMicrodata(el)) {
        addName(directText);
      } else if (
        clsId &&
        NAME_FIELD_CLASS_INCLUDE_RE.test(clsId) &&
        !NAME_FIELD_CLASS_EXCLUDE_RE.test(clsId)
      ) {
        const m = EXPLICIT_PERSON_NAME_LABEL_RE.exec(directText);
        addName(m ? m[1]! : directText);
      } else if (
        (tag === 'p' || tag === 'td' || tag === 'dd' || tag === 'li' || tag === 'span' || tag === 'div') &&
        el.children.length === 0
      ) {
        const m = EXPLICIT_PERSON_NAME_LABEL_RE.exec(directText);
        if (m?.[1]) addName(m[1]);
      }
    }

    if (depth >= 1 && depth <= 4 && SUB_BLOCK_ELEMENT_TAGS.has(tag) && subSet.size < 48) {
      const subTxt = serializeSubtree(el, pageUrl, excluded, 800).trim();
      if (subTxt.length >= 4 && subTxt.length <= 600) {
        subSet.add(subTxt);
      }
    }

    for (const child of Array.from(el.children)) {
      visit(child, depth + 1);
    }
  };
  for (const root of roots) {
    visit(root, 0);
  }
  return { nameElementTexts: [...nameSet], subElementTexts: [...subSet] };
}

const COOKIE_OVERLAY_RE =
  /(?:^|[\s_-])(?:cookie-?(?:banner|notice|consent|bar|popup|modal|overlay|wall)|onetrust|cookiebot|cybotcookiebot|cc-window|gdpr-?(?:banner|modal|consent|notice))(?:$|[\s_-])/iu;

const CARD_CLASS_HINT_RE =
  /(?:^|[\s_-])(?:team|staff|member|person|employee|contact|ansprechpartner|leader|executive|director|management|vcard|h-card|profile|bio|card|equipe|department|exhibitor)(?:$|[\s_-])/iu;

const FOOTER_CLASS_HINT_RE =
  /(?:^|[\s_-])(?:site-footer|global-footer|main-footer|page-footer|colophon|footer-bottom|footer-widgets|footer)(?:$|[\s_-])/iu;

const HEADER_CLASS_HINT_RE =
  /(?:^|[\s_-])(?:site-header|global-header|main-header|masthead|topbar|top-bar)(?:$|[\s_-])/iu;

const PHONE_CANDIDATE_RE =
  /(?:(?:\+|00|\(\+\s*)[1-9][0-9]{0,2}\)?[\s().\-–—/]{0,3}(?:\(0\)[\s.\-–—/]?)?(?:[0-9][\s().\-–—/]{0,3}){5,14}[0-9]|(?:\(?0[0-9]{1,5}\)?[\s.\-–—/]{0,2}|\([1-9][0-9]{1,3}\)[\s.\-–—/]?)(?:[0-9][\s().\-–—/]{0,2}){5,11}[0-9]|[2-9][0-9]{2}[-.\s][0-9]{3}[-.\s][0-9]{4}|<tel:[^>\s]+>)/iu;

const STANDALONE_EXT_SIGNAL_RE =
  /(?:^|[\s|,;(/])(?:exts?\.?|extension|durchwahl|dw\.?|dahili|dah\.?|wew\.?|ramal|interno|int\.?|доб\.?|ต่อ|m[áa]y\s*l[ẻe]|nh[áa]nh|分机|内线|x)\s*[:.\-–—]?\s*[0-9]{2,7}(?=$|[\s|,;)/])/iu;

const EMAIL_SIGNAL_RE =
  /(?:<mailto:[^>\s]+>|[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24})/iu;

const WHATSAPP_OR_IM_SIGNAL_RE =
  /(?:wa\.me\/|whatsapp\.com\/send|whatsapp:\/\/|whats\s*app|\[图标:WhatsApp\]|(?:tel\.?|phone|mob(?:ile)?|cel(?:ular)?)\s*[/&+]\s*wa\s*[:：]|(?:^|[\s|·•;(])wa\s*[:：]|t\.me\/|telegram\.me\/| telegram\.dog\/|(?<![\p{L}])telegram\s*[:：]|(?:page\.|liff\.)?line\.me\/|lin\.ee\/|(?<![\p{L}])(?:line(?:\s*(?:id|oa))?|ไอดีไลน์|ไลน์)\s*[:：@\s]|(?:oa\.)?zalo\.me\/|(?<![\p{L}])zalo\s*[:：\s0-9+]|(?<![\p{L}])(?:wechat|weixin|微信号?)\s*[:：]|viber:\/\/|(?:invite|chats)\.viber\.com|(?<![\p{L}])viber\s*[:：]|pf\.kakao\.com|open\.kakao\.com|(?<![\p{L}])(?:kakao(?:talk)?|카카오톡)\s*[:：])/iu;

const SOCIAL_SIGNAL_RE =
  /(?:linkedin\.com\/(?:in|pub|company|showcase|school)\/|xing\.com\/(?:profile|pages|companies)\/|instagram\.com\/|instagr\.am\/|facebook\.com\/|fb\.com\/|m\.me\/|(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\/[A-Za-z0-9_]{2,}|tiktok\.com\/@|youtube\.com\/(?:@|channel\/|c\/|user\/)|vk\.com\/[A-Za-z0-9_.-]{2,}|(?:\b(?:twitter|instagram|insta|ig|tiktok)\b[^.!?\n]{0,80}(?<![A-Za-z0-9._%+-])@[A-Za-z0-9][A-Za-z0-9._]{1,30}\b))/iu;

const FAX_CONTAINER_CLASS_RE = /(?:^|[\s_-])(?:tele)?(?:fax|faks)(?:$|[\s_-])/iu;
const TEL_OR_PHONE_CLASS_RE = /(?:^|[\s_-])(?:tel(?:ephone)?|phone|whatsapp|mobile)(?:$|[\s_-])/iu;
const DATE_LIKE_SWITCHBOARD_RE =
  /^(?:(?:19|20)\d{2}[./-]\d{1,2}[./-]\d{1,2}|\d{1,2}[./-]\d{1,2}[./-](?:19|20)\d{2})$/u;
const VERTICAL_KV_KEY_SUFFIX_RE = /[:：]\s*$/u;
const VERTICAL_KV_RECORD_START_KEY_RE =
  /^(?:contact(?:\s+person)?|name|full\s*name|person|representative|manager|director|ansprechpartner(?:in)?|kontaktperson|nombre|nome|nom|联系人|姓名|担当者|氏名|담당자|성명|контактное\s+лицо|фио|ผู้ติดต่อ|branch|office|store|showroom|department|division|company|address|factory\s+address)\s*[:：]?$/iu;
const TEAM_BIO_HEADING_ROLE_RE =
  /^(.{2,64}?)\s+(?:[–—|]|-(?!\S*\s+-))\s+(.{2,64})$/u;
const TEAM_BIO_ROLE_WORD_RE =
  /\b(?:editor(?:-in-chief)?|managing\s+editor|senior\s+editor|writer|copywriter|journalist|author|founder|co-?founder|owner|ceo|cfo|cto|coo|director|manager|head\s+of|president|vice\s+president|partner|principal|consultant|advisor|lead|engineer|designer|developer|specialist|sales|marketing|operations)\b/iu;

const FORM_OR_PORTAL_SIGNAL_RE =
  /(?:\[联系表单:|<(?:https?:\/\/[^>\s]*\/(?:contact(?:-us)?|kontakt|contacto|contato|contatti|nous-contacter|inquiry|inquiries|enquiry|enquiries|request[-_]?quote|rfq|get[-_]?in[-_]?touch|iletisim|suppliers?|vendors?|procurement|purchasing|become[-_]?a[-_]?(?:supplier|vendor)|lieferant(?:en)?|fournisseurs?|proveedores?|fornecedores?)[^>\s]*)>|(?:e-?tendering\s+portal|register\s+as\s+a\s+vendor|vendor\s+registration|supplier\s+(?:portal|registration)))/iu;

const FORM_NOISE_ACTION_RE =
  /(?:search|login|signin|sign-in|logout| newsletter|subscribe|cart|checkout|wp-login|xmlrpc)/iu;

const SWITCHBOARD_ROLE_LOCAL_RE =
  /^(?:info|sales|contact|contacts|office|support|service|services|ask|hello|hi|mail|admin|hr|careers|jobs|marketing|press|media|export|import|inquiry|inquiries|enquiry|enquiries|orders|billing|accounts|kontakt|zentrale|empfang|vertrieb|einkauf|sekretariat|buchhaltung|biuro|handlowy|sekretariat|comercial|vendas|ventas|atendimento|reception)$/iu;

const KIND_LABELS: Readonly<Record<CandidateBlockKind, string>> = {
  table_row: '表格行',
  table_kv: '键值属性表',
  dl_item: '定义列表项(dl)',
  list_item: '列表项(li)',
  card: '人员/机构卡片',
  footer_block: '文档级页脚块',
  impressum_block: '法定披露块',
  json_ld: 'JSON-LD结构化块',
  contact_block: '正文联系块',
};

export function estimateChunkTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 3.3));
}

function normalizeSpaces(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/gu, '')
    .replace(/[ \t\u00A0\u2000-\u200A\u202F\u205F\u3000]+/gu, ' ');
}

function detectSemanticIconLabel(el: Element): string {
  const tag = el.localName;
  if (tag !== 'i' && tag !== 'span' && tag !== 'svg' && tag !== 'img' && tag !== 'em') {
    return '';
  }
  if (tag !== 'img' && (el.textContent ?? '').trim().length > 0) {
    return '';
  }
  const combined = [
    el.getAttribute('class') ?? '',
    el.getAttribute('aria-label') ?? '',
    el.getAttribute('title') ?? '',
    el.getAttribute('data-icon') ?? '',
    tag === 'img' ? (el.getAttribute('alt') ?? '') : '',
    tag === 'img' ? ((el.getAttribute('src') ?? '').split('/').pop() ?? '') : '',
  ]
    .filter(Boolean)
    .join(' ');
  if (!combined) return '';

  if (
    /(?:^|[\s_\-/])(?:telefax|facsimile|faks|fax)(?:$|[\s_\-/.0-9])/iu.test(combined) &&
    !/(?:tel(?:ephone)?|phone|whatsapp)/iu.test(combined)
  ) {
    return '[图标:Fax]';
  }
  if (/whatsapp|wa[-_]?icon/iu.test(combined)) return '[图标:WhatsApp]';
  if (/zalo/iu.test(combined)) return '[图标:Zalo]';
  if (/(?:^|[\s_\-/])line(?:$|[\s_\-/.0-9])|fa-line/iu.test(combined)) return '[图标:LINE]';
  if (/telegram/iu.test(combined)) return '[图标:Telegram]';
  if (/wechat|weixin/iu.test(combined)) return '[图标:WeChat]';
  if (/viber/iu.test(combined)) return '[图标:Viber]';
  if (/kakao/iu.test(combined)) return '[图标:Kakao]';
  if (/(?:^|[\s_\-/])(?:mobile|cellphone|smartphone|handy)(?:$|[\s_\-/.0-9])/iu.test(combined)) {
    return '[图标:Mobile]';
  }
  if (/(?:^|[\s_\-/])(?:phone|tel(?:ephone)?|call)(?:$|[\s_\-/.0-9])/iu.test(combined)) {
    return '[图标:Phone]';
  }
  return '';
}

function safeResolveUrl(href: string, pageUrl: string): string | null {
  try {
    const u = new URL(href, pageUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

function isInterestingHttpLink(resolvedHref: string, anchorText: string, pageUrl: string): boolean {
  if (WHATSAPP_OR_IM_SIGNAL_RE.test(resolvedHref) || SOCIAL_SIGNAL_RE.test(resolvedHref)) {
    return true;
  }
  if (
    /(?:\/(?:contact(?:-us)?|kontakt|contacto|contato|contatti|nous-contacter|inquiry|inquiries|enquiry|enquiries|request[-_]?quote|rfq|get[-_]?in[-_]?touch|iletisim|suppliers?|vendors?|procurement|purchasing|become[-_]?a[-_]?(?:supplier|vendor)|supplier[-_]?(?:portal|registration)|vendor[-_]?(?:portal|registration)|lieferant(?:en)?|fournisseurs?|proveedores?|fornecedores?)(?:\/|$|\.html?$|[?#]))/iu.test(
      resolvedHref,
    )
  ) {
    return true;
  }
  if (
    /(?:supplier|vendor|procurement|tendering|register\s+as\s+a\s+vendor|lieferant|fournisseur|proveedor|fornecedor|contact\s+form|send\s+(?:an?\s+)?inquiry|お問い合わせ)/iu.test(
      anchorText,
    )
  ) {
    try {
      const p = new URL(pageUrl);
      const r = new URL(resolvedHref);
      if (p.origin !== r.origin || r.pathname !== p.pathname) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function formatAnchorSuffix(hrefRaw: string, innerText: string, pageUrl: string): string {
  const href = decodeHtmlEntities(hrefRaw).trim();
  if (!href || href.startsWith('#') || /^javascript:/iu.test(href)) return '';
  const innerLower = innerText.toLowerCase();

  if (/^mailto:/iu.test(href)) {
    const rawAddr = href.slice('mailto:'.length).split(/[?#]/u, 1)[0] ?? '';
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawAddr);
    } catch {
      decoded = rawAddr;
    }
    const clean = decoded.trim().toLowerCase();
    if (!clean || !clean.includes('@')) return '';
    if (innerLower.includes(clean)) return '';
    return `<mailto:${clean}>`;
  }

  if (/^(?:tel|callto):/iu.test(href)) {
    const rawTel = href.replace(/^(?:tel|callto):\s*/iu, '').split(/[?#]/u, 1)[0] ?? '';
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawTel);
    } catch {
      decoded = rawTel;
    }
    const clean = decoded.trim();
    const digits = clean.replace(/\D+/gu, '');
    if (digits.length < 3 || digits.length > 20) return '';
    const innerDigits = innerText.replace(/\D+/gu, '');
    const hasExtInHref = /;ext=|x\d+/iu.test(clean);
    if (!hasExtInHref && innerDigits.includes(digits) && (!clean.startsWith('+') || innerText.includes('+'))) {
      return '';
    }
    return `<tel:${clean}>`;
  }

  if (/^(?:whatsapp|viber|tg|line):\/\//iu.test(href)) {
    return `<${href}>`;
  }

  const resolved = safeResolveUrl(href, pageUrl);
  if (!resolved) return '';
  if (!isInterestingHttpLink(resolved, innerText, pageUrl)) return '';
  const noHash = resolved.split('#', 1)[0] ?? resolved;
  const noTrail = noHash.endsWith('/') ? noHash.slice(0, -1) : noHash;
  if (innerLower.includes(noTrail.toLowerCase())) return '';
  return `<${noHash}>`;
}

function extractDataPhoneAttr(el: Element): string {
  for (const attr of ['data-mobile', 'data-phone', 'data-tel', 'data-whatsapp']) {
    const val = (el.getAttribute(attr) ?? '').trim();
    if (val && /^\+?[0-9][0-9()\s.\-–—/]{5,24}[0-9]$/u.test(val)) {
      const innerDigits = (el.textContent ?? '').replace(/\D+/gu, '');
      const attrDigits = val.replace(/\D+/gu, '');
      if (attrDigits.length >= 7 && !innerDigits.includes(attrDigits)) {
        return attr === 'data-whatsapp' ? `<whatsapp:${val}>` : `<tel:${val}>`;
      }
    }
  }
  return '';
}

function serializeSubtree(
  root: Element,
  pageUrl: string,
  excluded: ReadonlySet<Element>,
  maxChars = 24_000,
): string {
  const lines: string[] = [];
  let current: string[] = [];
  let totalChars = 0;

  const flush = () => {
    if (current.length === 0) return;
    let line = normalizeSpaces(current.join('')).trim();
    current = [];
    if (!line) return;
    if (
      (line.includes('[') || line.includes('(') || /\b(?:at|dot|punkt)\b/iu.test(line)) &&
      line.length <= 2_000
    ) {
      const decoded = decodeObfuscatedEmails(line, 6);
      for (const em of decoded) {
        if (!line.toLowerCase().includes(em)) {
          line += ` <mailto:${em}>`;
        }
      }
    }
    lines.push(line);
    totalChars += line.length + 1;
  };

  const push = (s: string) => {
    if (!s || totalChars >= maxChars) return;
    current.push(s);
  };

  const walk = (node: Node, depth: number) => {
    if (depth > 64 || totalChars >= maxChars) return;
    if (node.nodeType === 3) {
      const v = node.nodeValue;
      if (v) push(v);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (excluded.has(el)) return;
    if (el.getAttribute('data-deobfuscated-emails') === '1') return;
    const tag = el.localName;
    if (SKIP_TAGS.has(tag)) return;

    if (tag === 'br' || tag === 'hr') {
      flush();
      return;
    }

    const iconLabel = detectSemanticIconLabel(el);
    if (iconLabel) {
      push(` ${iconLabel} `);
      if (tag === 'img' || tag === 'svg') return;
    }

    if (tag === 'img') {
      const alt = normalizeSpaces(el.getAttribute('alt') ?? el.getAttribute('title') ?? '').trim();
      if (alt.length >= 2 && alt.length <= 100 && !/\.(?:png|jpe?g|svg|webp|gif)$/iu.test(alt)) {
        const p = el.parentElement;
        if (p && (HEADING_TAGS.has(p.localName) || p.localName === 'a') && !(p.textContent ?? '').trim()) {
          push(` ${alt} `);
        }
      }
      return;
    }

    if (tag === 'form') {
      const actionRaw = (el.getAttribute('action') ?? '').trim();
      const clsId = `${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''} ${actionRaw}`;
      const hasContactInputs =
        Boolean(
          el.querySelector(
            'textarea, input[type="email"], input[type="tel"], input[name*="mail" i], input[name*="phone" i], input[name*="tel" i], input[name*="message" i], input[name*="name" i]',
          ),
        ) || /(?:wpcf7|elementor-form|gform|wpforms|contact-form|inquiry-form|feedback-form)/iu.test(clsId);
      if (hasContactInputs && !FORM_NOISE_ACTION_RE.test(clsId)) {
        let formTarget = pageUrl;
        if (
          actionRaw &&
          !actionRaw.startsWith('#') &&
          !/^javascript:/iu.test(actionRaw) &&
          !/(?:\.php$|\.asp$|\.aspx$|\/api\/|\/ajax|\/submit|wp-json)/iu.test(actionRaw)
        ) {
          formTarget = safeResolveUrl(actionRaw, pageUrl) ?? pageUrl;
        }
        const cleanFormUrl = formTarget.split(/[?#]/u, 1)[0] ?? formTarget;
        push(` [联系表单: <${cleanFormUrl}>] `);
      }
    }

    if (tag === 'table') {
      flush();
      const rows = Array.from(el.querySelectorAll('tr'));
      for (const r of rows) {
        if (excluded.has(r) || r.closest('table') !== el) continue;
        const cells = Array.from(r.children).filter(
          (c) => c.localName === 'td' || c.localName === 'th',
        );
        if (cells.length === 0) continue;
        const cellTexts = cells
          .map((c) => serializeSubtree(c, pageUrl, excluded, 2_000).replace(/\n+/gu, ' / ').trim())
          .filter(Boolean);
        if (cellTexts.length > 0) {
          push(cellTexts.join(' | '));
          flush();
        }
      }
      return;
    }

    if (tag === 'a') {
      const href = el.getAttribute('href') ?? '';
      const beforeLen = current.join('').length;
      for (const child of el.childNodes) walk(child, depth + 1);
      const inner = normalizeSpaces(el.textContent ?? '').trim();
      const isEmptyInvisibleTelAnchor =
        /^(?:tel|callto):/iu.test(href.trim()) &&
        !inner &&
        current.join('').length === beforeLen &&
        !(el.getAttribute('aria-label') ?? '').trim() &&
        !(el.getAttribute('title') ?? '').trim() &&
        !(el.getAttribute('class') ?? '').trim() &&
        !(el.getAttribute('id') ?? '').trim() &&
        !el.querySelector('img, svg, i');
      const suffix = isEmptyInvisibleTelAnchor ? '' : formatAnchorSuffix(href, inner, pageUrl);
      const dataAttr = extractDataPhoneAttr(el);
      if (suffix) push(` ${suffix} `);
      if (dataAttr) push(` ${dataAttr} `);
      if (current.join('').length > beforeLen) push(' ');
      return;
    }

    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) flush();

    if (
      !iconLabel &&
      (tag === 'p' ||
        tag === 'div' ||
        tag === 'li' ||
        tag === 'span' ||
        tag === 'td' ||
        tag === 'dd')
    ) {
      const clsId = `${el.getAttribute('class') ?? ''} ${el.getAttribute('id') ?? ''}`.trim();
      if (
        clsId &&
        FAX_CONTAINER_CLASS_RE.test(clsId) &&
        !TEL_OR_PHONE_CLASS_RE.test(clsId) &&
        (el.textContent ?? '').trim().length <= 80
      ) {
        push('[图标:Fax] ');
      }
    }

    const dataPhone = extractDataPhoneAttr(el);
    let prevInlineEl: Element | null = null;
    for (const child of el.childNodes) {
      if (child.nodeType === 1) {
        const cEl = child as Element;
        if (prevInlineEl && !BLOCK_TAGS.has(cEl.localName) && cEl.localName !== 'br') {
          const prevText = current.length > 0 ? current[current.length - 1]! : '';
          if (prevText && !/\s$/u.test(prevText) && !prevText.endsWith('@')) {
            push(' ');
          }
        }
        walk(cEl, depth + 1);
        prevInlineEl = BLOCK_TAGS.has(cEl.localName) || cEl.localName === 'br' ? null : cEl;
      } else {
        walk(child, depth + 1);
        if ((child.nodeValue ?? '').trim()) prevInlineEl = null;
      }
    }
    if (dataPhone) push(` ${dataPhone} `);

    if (isBlock) flush();
  };

  walk(root, 0);
  flush();
  return lines.join('\n');
}

export function analyzeChunkContactSignals(text: string): AtomicCandidateBlock['signalSummary'] {
  const hasPhone = PHONE_CANDIDATE_RE.test(text);
  const hasExt = STANDALONE_EXT_SIGNAL_RE.test(text);
  const hasEmail = EMAIL_SIGNAL_RE.test(text);
  const hasWhatsappOrIm = WHATSAPP_OR_IM_SIGNAL_RE.test(text);
  const hasSocial = SOCIAL_SIGNAL_RE.test(text);
  const hasFormOrPortal = FORM_OR_PORTAL_SIGNAL_RE.test(text);
  return {
    hasPhoneOrExt: hasPhone || hasExt,
    hasExtOnly: !hasPhone && hasExt,
    hasEmail,
    hasWhatsappOrIm,
    hasSocial,
    hasFormOrPortal,
  };
}

function hasAnyContactSignal(sig: AtomicCandidateBlock['signalSummary']): boolean {
  return (
    sig.hasPhoneOrExt ||
    sig.hasEmail ||
    sig.hasWhatsappOrIm ||
    sig.hasSocial ||
    sig.hasFormOrPortal
  );
}

function isDocumentLevelFooter(el: Element): boolean {
  const tag = el.localName;
  const role = (el.getAttribute('role') ?? '').toLowerCase();
  const ident = `${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''}`;
  const isFooterLike =
    tag === 'footer' ||
    role === 'contentinfo' ||
    ((tag === 'div' || tag === 'section') && FOOTER_CLASS_HINT_RE.test(ident));
  if (!isFooterLike) return false;

  let parent = el.parentElement;
  let depth = 0;
  while (parent && depth < 25) {
    const pTag = parent.localName;
    const pIdent = `${parent.getAttribute('id') ?? ''} ${parent.getAttribute('class') ?? ''}`;
    if (
      pTag === 'article' ||
      pTag === 'li' ||
      pTag === 'td' ||
      pTag === 'blockquote' ||
      CARD_CLASS_HINT_RE.test(pIdent)
    ) {
      return false;
    }
    parent = parent.parentElement;
    depth += 1;
  }
  return true;
}

function isDocumentLevelHeader(el: Element): boolean {
  const tag = el.localName;
  const role = (el.getAttribute('role') ?? '').toLowerCase();
  const ident = `${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''}`;
  const isHeaderLike =
    tag === 'header' ||
    role === 'banner' ||
    ((tag === 'div' || tag === 'section') && HEADER_CLASS_HINT_RE.test(ident));
  if (!isHeaderLike) return false;
  let parent = el.parentElement;
  let depth = 0;
  while (parent && depth < 20) {
    const pTag = parent.localName;
    if (pTag === 'article' || pTag === 'li' || pTag === 'td' || pTag === 'main') return false;
    parent = parent.parentElement;
    depth += 1;
  }
  return true;
}

function extractJsonLdBlocks(
  doc: Document,
  pageUrl: string,
): {
  blocks: Array<{ text: string; switchboardPhones: string[] }>;
} {
  const scripts = Array.from(doc.querySelectorAll('script[type="application/ld+json"]'));
  const blocks: Array<{ text: string; switchboardPhones: string[] }> = [];

  const visitObj = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visitObj(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (Array.isArray(rec['@graph'])) {
      for (const g of rec['@graph']) visitObj(g);
    }
    const rawType = rec['@type'];
    const types = (Array.isArray(rawType) ? rawType : [rawType])
      .map((t) => String(t ?? '').trim())
      .filter(Boolean);
    const isPerson = types.some((t) => /^Person$/iu.test(t));
    const isOrg = types.some((t) =>
      /(?:Organization|Corporation|LocalBusiness|MedicalOrganization|EducationalOrganization|GovernmentOrganization|Store|Hotel|Restaurant|ProfessionalService)/iu.test(
        t,
      ),
    );

    if (isPerson) {
      const lines: string[] = [];
      if (typeof rec.name === 'string' && rec.name.trim()) lines.push(`Name: ${rec.name.trim()}`);
      if (typeof rec.jobTitle === 'string' && rec.jobTitle.trim()) {
        lines.push(`Title: ${rec.jobTitle.trim()}`);
      }
      if (typeof rec.telephone === 'string' && rec.telephone.trim()) {
        lines.push(`Telephone: ${rec.telephone.trim()}`);
      } else if (Array.isArray(rec.telephone)) {
        for (const t of rec.telephone) {
          if (typeof t === 'string' && t.trim()) lines.push(`Telephone: ${t.trim()}`);
        }
      }
      if (typeof rec.email === 'string' && rec.email.trim()) {
        lines.push(`Email: ${rec.email.trim()}`);
      }
      if (Array.isArray(rec.sameAs)) {
        for (const s of rec.sameAs) {
          if (typeof s === 'string' && s.trim()) lines.push(`Link: <${s.trim()}>`);
        }
      }
      if (lines.length >= 2) {
        blocks.push({ text: `[JSON-LD Person]\n${lines.join('\n')}`, switchboardPhones: [] });
      }
    } else if (isOrg) {
      const lines: string[] = [];
      const swPhones: string[] = [];
      if (typeof rec.name === 'string' && rec.name.trim()) {
        lines.push(`Organization: ${rec.name.trim()}`);
      }
      const addTel = (t: unknown, label = 'Organization Telephone') => {
        if (typeof t === 'string' && t.trim()) {
          lines.push(`${label}: ${t.trim()}`);
          swPhones.push(t.trim());
        }
      };
      if (Array.isArray(rec.telephone)) {
        for (const t of rec.telephone) addTel(t);
      } else {
        addTel(rec.telephone);
      }
      if (typeof rec.email === 'string' && rec.email.trim()) {
        lines.push(`Organization Email: ${rec.email.trim()}`);
      }
      if (Array.isArray(rec.sameAs)) {
        for (const s of rec.sameAs) {
          if (typeof s === 'string' && s.trim()) {
            const resolved = safeResolveUrl(s.trim(), pageUrl);
            if (resolved) lines.push(`sameAs: <${resolved}>`);
          }
        }
      }
      const cps = Array.isArray(rec.contactPoint)
        ? rec.contactPoint
        : rec.contactPoint
          ? [rec.contactPoint]
          : [];
      for (const cp of cps) {
        if (cp && typeof cp === 'object') {
          const cpr = cp as Record<string, unknown>;
          const cpType =
            typeof cpr.contactType === 'string' ? cpr.contactType.trim() : 'contactPoint';
          addTel(cpr.telephone, `ContactPoint (${cpType}) Telephone`);
          if (typeof cpr.email === 'string' && cpr.email.trim()) {
            lines.push(`ContactPoint (${cpType}) Email: ${cpr.email.trim()}`);
          }
        }
      }
      if (lines.length >= 2) {
        blocks.push({
          text: `[JSON-LD Organization]\n${lines.join('\n')}`,
          switchboardPhones: swPhones,
        });
      }
    }

    for (const [k, v] of Object.entries(rec)) {
      if (k === '@graph' || k === 'contactPoint') continue;
      if (
        v &&
        typeof v === 'object' &&
        (k === 'employee' ||
          k === 'employees' ||
          k === 'member' ||
          k === 'members' ||
          k === 'founder' ||
          k === 'founders' ||
          k === 'mainEntity')
      ) {
        visitObj(v);
      }
    }
  };

  for (const s of scripts) {
    const raw = (s.textContent ?? '').trim();
    if (!raw || raw.length > 250_000) continue;
    try {
      const parsed = JSON.parse(raw);
      visitObj(parsed);
    } catch {
      // ignore malformed JSON-LD
    }
  }
  return { blocks };
}

function extractSwitchboardCandidatesFromText(text: string): string[] {
  const candList: string[] = [];
  const re =
    /(?:(?:\+|00)[1-9][0-9]{0,2}[\s().\-–—/]{0,3}(?:\(0\)[\s.\-–—/]?)?(?:[0-9][\s().\-–—/]{0,3}){5,13}[0-9]|(?:\(?0[0-9]{1,5}\)?[\s.\-–—/]{1,2}|\([1-9][0-9]{1,3}\)[\s.\-–—/]?)(?:[0-9][\s().\-–—/]{0,2}){5,10}[0-9]|[2-9][0-9]{2}[-.\s][0-9]{3}[-.\s][0-9]{4}|<tel:(\+?[0-9][0-9().\-–—\s/]{6,20}[0-9])>)/gu;
  let personalEmailsInBlock = 0;
  for (const em of text.matchAll(/([A-Za-z0-9._%+-]{1,64})@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/gu)) {
    if (!SWITCHBOARD_ROLE_LOCAL_RE.test(em[1] ?? '')) personalEmailsInBlock += 1;
  }

  for (const m of text.matchAll(re)) {
    const token = (m[1] ?? m[0]).trim();
    if (DATE_LIKE_SWITCHBOARD_RE.test(token)) continue;
    const idx = m.index ?? 0;
    const prefix = text.slice(Math.max(0, idx - 56), idx);
    const suffix = text.slice(idx + m[0].length, Math.min(text.length, idx + m[0].length + 72));
    if (
      /(?:fax|telefax|faks|факс|传真|ファックス|팩스|\[图标:Fax\]|hrb|hra|siret|siren|vat|ust|cnpj|nip|iban|bic|swift|konto|bank|[A-Z]{2}\s*[0-9]{2}\s+[0-9]{4})/iu.test(
        prefix,
      )
    ) {
      continue;
    }
    const immediateLabel = prefix.split(/[\r\n|·•;]/u).pop() ?? prefix;
    if (
      /(?<![\p{L}\p{N}_])(?:durchwahl|direktwahl|direct\s*(?:dial|line|phone)|private?|personal)(?![\p{L}\p{N}_])/iu.test(
        immediateLabel,
      ) &&
      !/(?:zentrale|switchboard|main\s*(?:office|line|number)?|reception|hotline)/iu.test(immediateLabel)
    ) {
      continue;
    }
    const isGermanZeroSw = /[-–—/]\s*0\s*$/u.test(token);
    const widerPrefixRaw = text.slice(Math.max(0, idx - 220), idx);
    const corpBoundarySplit = widerPrefixRaw.split(
      /(?<![\p{L}\p{N}_])(?:zentrale|telefonzentrale|switchboard|main\s*(?:office|line|number)|headquarters|impressum|gmbh|mbh|kgaa|inc\.?|ltd\.?|llc|s\.a\.r\.l\.?|s\.r\.l\.?)(?![\p{L}\p{N}_])/iu,
    );
    const localPersonPrefix = corpBoundarySplit[corpBoundarySplit.length - 1] ?? '';
    const localWindow = `${prefix} ${suffix}`;
    const localPersonWindow = `${localPersonPrefix} ${suffix}`;
    if (
      !isGermanZeroSw &&
      (/(?:\(\s*(?:mr|ms|mrs|miss|dr|คุณ)\b|(?:^|[\s,:：|·•\-–—(])(?:mr|ms|mrs|miss)\.?\s+\p{Lu}|(?:^|[\s(])(?:คุณ|นางสาว|นาย)\s*\p{Script=Thai}|\b(?:herrn?|frau|monsieur|madame|dipl\.-?ing\.?|prof\.?\s*dr\.?)\s+\p{Lu})/iu.test(
        localPersonWindow,
      ) ||
        /(?<![\p{L}\p{N}_])(?:ihr(?:e)?\s+ansprechpartner(?:in)?|ansprechpartner(?:in)?|kontaktperson|contact\s+person|your\s+contact|personne\s+de\s+contact|persona\s+de\s+contacto)(?![\p{L}\p{N}_])/iu.test(
          localPersonPrefix,
        ))
    ) {
      continue;
    }
    let hasNearbyPersonalEmail = false;
    for (const em of localWindow.matchAll(/([A-Za-z0-9._%+-]{1,64})@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/gu)) {
      if (!SWITCHBOARD_ROLE_LOCAL_RE.test(em[1] ?? '')) {
        hasNearbyPersonalEmail = true;
        break;
      }
    }
    if (hasNearbyPersonalEmail) continue;

    const digLen = token.replace(/\D+/gu, '').length;
    if (digLen >= 7 && digLen <= 15) {
      candList.push(token);
    }
  }
  const uniqueDigits = new Set(candList.map((c) => c.replace(/\D+/gu, '')));
  if (uniqueDigits.size >= 4 && personalEmailsInBlock >= 2) {
    return [];
  }
  return candList;
}

function describeElementTag(el: Element): string {
  const tag = el.localName;
  const cls = (el.getAttribute('class') ?? '')
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, 2)
    .join('.');
  return cls ? `${tag}.${cls}` : tag;
}

function resolveDocumentBody(doc: Document): Element | null {
  const candidates: Element[] = [];
  if (doc.body) candidates.push(doc.body);
  for (const b of Array.from(doc.querySelectorAll('body'))) {
    if (!candidates.includes(b)) candidates.push(b);
  }
  let best: Element | null = null;
  let bestLen = 0;
  for (const b of candidates) {
    const l = (b.textContent ?? '').trim().length;
    if (l > bestLen) {
      best = b;
      bestLen = l;
    }
  }
  if (best && bestLen > 0) {
    const docEl = doc.documentElement;
    if (docEl && (docEl.textContent ?? '').trim().length > bestLen * 2 && bestLen < 500) {
      return docEl;
    }
    return best;
  }
  return doc.documentElement ?? best;
}

export function chunkPageHtml(input: PageChunkingInput): PageChunkingResult {
  const maxChunkChars = input.maxChunkChars ?? DEFAULT_PERSON_CONTACT_MAX_CHUNK_CHARS;
  const maxBlocksPerChunk = input.maxBlocksPerChunk ?? DEFAULT_PERSON_CONTACT_MAX_BLOCKS_PER_CHUNK;
  const boundedHtml =
    input.html.length > MAX_CHUNKER_HTML_CHARS
      ? input.html.slice(0, MAX_CHUNKER_HTML_CHARS)
      : input.html;
  const { document } = parseHTML(boundedHtml);
  const doc = document as unknown as Document;

  const body = resolveDocumentBody(doc);
  if (body && doc.body !== body) {
    try {
      Object.defineProperty(doc, 'body', { value: body, configurable: true });
    } catch {
      // ignore
    }
  }
  try {
    restoreObfuscatedEmailsInDocument(doc, { rawHtml: '' });
  } catch {
    // ignore
  }

  const isThirdPartyOrigin =
    input.sourceOrigin === 'directory' || input.sourceOrigin === 'trade_fair';

  const jsonLd = extractJsonLdBlocks(doc, input.pageUrl);

  for (const noiseEl of Array.from(
    doc.querySelectorAll('script, style, noscript, template, meta, link, title, base'),
  )) {
    noiseEl.remove();
  }

  const topElements = Array.from(doc.children);
  const excluded = new Set<Element>();
  for (const topEl of topElements) {
    for (const el of Array.from(
      topEl.querySelectorAll(
        'div[class], div[id], section[class], section[id], aside[class], aside[id]',
      ),
    )) {
      const ident = `${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''}`;
      if (
        COOKIE_OVERLAY_RE.test(ident) &&
        (el.textContent ?? '').length <= 4_500 &&
        !el.querySelector('main')
      ) {
        excluded.add(el);
      }
    }
    if (isThirdPartyOrigin) {
      for (const el of Array.from(
        topEl.querySelectorAll(
          'header, footer, nav, [role="banner"], [role="contentinfo"], [role="navigation"]',
        ),
      )) {
        if (el.querySelector('main')) continue;
        if (el.localName === 'nav' || isDocumentLevelHeader(el) || isDocumentLevelFooter(el)) {
          if (!el.closest('main, article')) {
            excluded.add(el);
          }
        }
      }
    }
  }

  const switchboardSet = new Set<string>();
  const addSwitchboard = (raw: string) => {
    const clean = raw.trim();
    const digits = clean.replace(/\D+/gu, '');
    if (digits.length >= 7 && digits.length <= 15 && switchboardSet.size < 6) {
      const dup = [...switchboardSet].some((x) => x.replace(/\D+/gu, '') === digits);
      if (!dup) switchboardSet.add(clean);
    }
  };
  for (const jb of jsonLd.blocks) {
    for (const p of jb.switchboardPhones) addSwitchboard(p);
  }

  if (!isThirdPartyOrigin) {
    for (const topEl of topElements) {
      const candidates = [
        ...(topEl.localName === 'header' || topEl.localName === 'footer' ? [topEl] : []),
        ...Array.from(
          topEl.querySelectorAll('header, footer, [role="banner"], [role="contentinfo"]'),
        ),
      ];
      for (const el of candidates) {
        if (excluded.has(el)) continue;
        if (isDocumentLevelHeader(el) || isDocumentLevelFooter(el)) {
          const txt = serializeSubtree(el, input.pageUrl, excluded, 4_000);
          for (const cand of extractSwitchboardCandidatesFromText(txt)) {
            addSwitchboard(cand);
          }
        }
      }
    }
  }

  const rawBlocks: Array<{
    kind: CandidateBlockKind;
    tagPath: string;
    sectionHeading?: string;
    tableHeader?: string;
    contextPrefix?: string;
    isDocumentFooter: boolean;
    verbatimText: string;
    nameElementTexts?: readonly string[];
    subElementTexts?: readonly string[];
  }> = [];

  for (const jb of jsonLd.blocks) {
    rawBlocks.push({
      kind: 'json_ld',
      tagPath: 'script[ld+json]',
      isDocumentFooter: false,
      verbatimText: jb.text,
    });
  }

  const pushCandidateIfSignal = (entry: {
    kind: CandidateBlockKind;
    tagPath: string;
    sectionHeading?: string;
    tableHeader?: string;
    contextPrefix?: string;
    isDocumentFooter: boolean;
    verbatimText: string;
    nameElementTexts?: readonly string[];
    subElementTexts?: readonly string[];
  }) => {
    const trimmed = entry.verbatimText.trim();
    if (!trimmed) return;
    const sig = analyzeChunkContactSignals(trimmed);
    if (!hasAnyContactSignal(sig)) return;
    rawBlocks.push({ ...entry, verbatimText: trimmed });
  };

  let decomposeVisits = 0;

  const processTable = (
    table: Element,
    sectionHeading: string | undefined,
    contextPrefix: string | undefined,
    inDocFooter: boolean,
  ) => {
    const directRows: Element[] = [];
    const collectRows = (n: Element) => {
      for (const c of Array.from(n.children)) {
        if (excluded.has(c)) continue;
        const t = c.localName;
        if (t === 'thead' || t === 'tbody' || t === 'tfoot') collectRows(c);
        else if (t === 'tr') directRows.push(c);
      }
    };
    collectRows(table);
    if (directRows.length === 0) return;

    const hasNestedTable = directRows.some((r) =>
      Array.from(r.children).some((c) => Boolean(c.querySelector('table'))),
    );
    if (hasNestedTable) {
      for (const r of directRows) {
        for (const c of Array.from(r.children)) {
          if (c.localName === 'td' || c.localName === 'th') {
            decomposeNode(c, sectionHeading, contextPrefix, inDocFooter, 1);
          }
        }
      }
      return;
    }

    // 识别 2 列垂直键值表（如 `<tr><th>Contact Person :</th><td>Mr. X</td></tr>`）：
    // 不能把第 0 行误当成水平列头 `tableHeader` 盖到后续不同联系人的行上；
    // 按分隔行或重复的记录起始键（如再次出现 `Contact Person :`）切分为独立的 `table_kv` 记录卡。
    const hasMultiColThead = Array.from(table.querySelectorAll('thead tr')).some(
      (tr) =>
        Array.from(tr.children).filter((c) => c.localName === 'td' || c.localName === 'th').length >=
        2,
    );
    const nonDividerRows = directRows.filter((r) => {
      const cells = Array.from(r.children).filter(
        (c) => c.localName === 'td' || c.localName === 'th',
      );
      if (cells.length === 0) return false;
      const txt = serializeSubtree(r, input.pageUrl, excluded, 800).trim();
      return txt.length > 0;
    });
    const kvTwoColRows = nonDividerRows.filter((r) => {
      const cells = Array.from(r.children).filter(
        (c) => c.localName === 'td' || c.localName === 'th',
      );
      return cells.length === 2;
    });
    const thTdRows = kvTwoColRows.filter((r) => {
      const cells = Array.from(r.children).filter(
        (c) => c.localName === 'td' || c.localName === 'th',
      );
      return cells[0]?.localName === 'th' && cells[1]?.localName === 'td';
    });
    const colonKeyRows = kvTwoColRows.filter((r) => {
      const cells = Array.from(r.children).filter(
        (c) => c.localName === 'td' || c.localName === 'th',
      );
      const kTxt = serializeSubtree(cells[0]!, input.pageUrl, excluded, 200).trim();
      return (
        kTxt.length >= 2 &&
        kTxt.length <= 48 &&
        VERTICAL_KV_KEY_SUFFIX_RE.test(kTxt) &&
        !hasAnyContactSignal(analyzeChunkContactSignals(kTxt))
      );
    });
    const firstNonDividerCells = nonDividerRows[0]
      ? Array.from(nonDividerRows[0].children).filter(
          (c) => c.localName === 'td' || c.localName === 'th',
        )
      : [];
    const firstRowLooksKv =
      firstNonDividerCells.length === 2 &&
      ((firstNonDividerCells[0]?.localName === 'th' &&
        firstNonDividerCells[1]?.localName === 'td') ||
        VERTICAL_KV_KEY_SUFFIX_RE.test(
          serializeSubtree(firstNonDividerCells[0]!, input.pageUrl, excluded, 200).trim(),
        ));
    const isVerticalKvTable =
      !hasMultiColThead &&
      nonDividerRows.length >= 2 &&
      kvTwoColRows.length >= Math.ceil(nonDividerRows.length * 0.7) &&
      firstRowLooksKv &&
      (thTdRows.length >= Math.ceil(kvTwoColRows.length * 0.5) ||
        colonKeyRows.length >= Math.ceil(kvTwoColRows.length * 0.5));

    if (isVerticalKvTable) {
      let currentLines: string[] = [];
      let currentRows: Element[] = [];
      let currentKeys = new Set<string>();
      let currentHasSignal = false;
      let currentNameHints: string[] = [];

      const flushKvGroup = () => {
        if (currentLines.length === 0) return;
        const text = currentLines.join('\n');
        const hints = extractNameAndSubElementHints(currentRows, excluded, input.pageUrl);
        for (const nh of currentNameHints) {
          if (isCleanNameSlotText(nh) && !hints.nameElementTexts.includes(nh)) {
            hints.nameElementTexts.push(nh);
          }
        }
        pushCandidateIfSignal({
          kind: 'table_kv',
          tagPath: describeElementTag(table),
          sectionHeading,
          contextPrefix,
          isDocumentFooter: inDocFooter,
          verbatimText: text,
          ...(hints.nameElementTexts.length > 0 ? { nameElementTexts: hints.nameElementTexts } : {}),
          ...(hints.subElementTexts.length > 0 ? { subElementTexts: hints.subElementTexts } : {}),
        });
        currentLines = [];
        currentRows = [];
        currentKeys = new Set<string>();
        currentHasSignal = false;
        currentNameHints = [];
      };

      for (const row of directRows) {
        const rawCells = Array.from(row.children).filter(
          (c) => c.localName === 'td' || c.localName === 'th',
        );
        const cellTexts = rawCells
          .map((c) => serializeSubtree(c, input.pageUrl, excluded, 2_500).replace(/\n+/gu, ' / ').trim());
        const nonEmpty = cellTexts.filter(Boolean);
        if (nonEmpty.length === 0) {
          // 空分隔行（如 `<td colspan="2"><div style="height:1px"></div></td>`）切分下一位联系人记录
          flushKvGroup();
          continue;
        }
        const keyNorm =
          rawCells.length === 2
            ? cellTexts[0]!.replace(/[:：]+$/u, '').replace(/\s+/gu, ' ').trim().toLowerCase()
            : '';
        const shouldStartNewRecord =
          currentLines.length > 0 &&
          keyNorm.length >= 2 &&
          currentKeys.has(keyNorm) &&
          (VERTICAL_KV_RECORD_START_KEY_RE.test(keyNorm) ||
            (currentHasSignal && currentLines.length >= 2));
        if (shouldStartNewRecord) {
          flushKvGroup();
        }
        const lineText =
          rawCells.length === 2
            ? `${cellTexts[0] || '-'} | ${cellTexts[1] || '-'}`
            : nonEmpty.join(' | ');
        if (currentLines.join('\n').length + lineText.length > 1_600 && currentLines.length > 0) {
          flushKvGroup();
        }
        currentLines.push(lineText);
        currentRows.push(row);
        if (keyNorm) {
          currentKeys.add(keyNorm);
          if (
            NAME_TABLE_COL_HEADER_RE.test(keyNorm) &&
            cellTexts[1] &&
            isCleanNameSlotText(cellTexts[1]!)
          ) {
            currentNameHints.push(cellTexts[1]!);
          }
        }
        if (hasAnyContactSignal(analyzeChunkContactSignals(lineText))) {
          currentHasSignal = true;
        }
      }
      flushKvGroup();
      return;
    }

    const tableFullText = serializeSubtree(table, input.pageUrl, excluded, 8_000);
    const twoColRows = directRows.filter(
      (r) =>
        Array.from(r.children).filter((c) => c.localName === 'td' || c.localName === 'th')
          .length === 2,
    );
    if (
      tableFullText.length <= 1_400 &&
      directRows.length <= 10 &&
      twoColRows.length >= Math.ceil(directRows.length * 0.7) &&
      input.pageKind === 'impressum'
    ) {
      pushCandidateIfSignal({
        kind: 'table_kv',
        tagPath: describeElementTag(table),
        sectionHeading,
        contextPrefix,
        isDocumentFooter: inDocFooter,
        verbatimText: tableFullText,
      });
      return;
    }

    let tableHeader: string | undefined;
    let groupSubheading: string | undefined;
    const activeRowspans: Array<{ remaining: number; text: string }> = [];

    for (let rIdx = 0; rIdx < directRows.length; rIdx += 1) {
      const row = directRows[rIdx]!;
      const rawCells = Array.from(row.children).filter(
        (c) => c.localName === 'td' || c.localName === 'th',
      );
      if (rawCells.length === 0 && activeRowspans.every((s) => !s || s.remaining <= 0)) continue;

      const parentTag = row.parentElement?.localName ?? '';
      const allTh = rawCells.length > 0 && rawCells.every((c) => c.localName === 'th');
      const isFirstHeaderLike =
        rIdx === 0 &&
        rawCells.length >= 2 &&
        !hasAnyContactSignal(
          analyzeChunkContactSignals(serializeSubtree(row, input.pageUrl, excluded, 1_000)),
        );

      if ((parentTag === 'thead' || allTh || isFirstHeaderLike) && !tableHeader) {
        const hdrCells = rawCells
          .map((c) => serializeSubtree(c, input.pageUrl, excluded, 600).replace(/\n+/gu, ' ').trim())
          .filter(Boolean);
        if (hdrCells.length > 0) {
          tableHeader = hdrCells.join(' | ');
        }
        continue;
      }

      const expandedCols: string[] = [];
      let rawCursor = 0;
      const maxCols = Math.max(
        activeRowspans.length,
        rawCells.length + activeRowspans.filter((x) => x && x.remaining > 0).length,
      );
      for (let col = 0; col < Math.max(maxCols, rawCells.length); col += 1) {
        const spanSlot = activeRowspans[col];
        if (spanSlot && spanSlot.remaining > 0) {
          expandedCols.push(spanSlot.text);
          spanSlot.remaining -= 1;
          continue;
        }
        if (rawCursor >= rawCells.length) break;
        const cell = rawCells[rawCursor++]!;
        const cellText = serializeSubtree(cell, input.pageUrl, excluded, 2_500)
          .replace(/\n+/gu, ' / ')
          .trim();
        expandedCols.push(cellText);
        const rowspan = Number.parseInt(cell.getAttribute('rowspan') ?? '1', 10);
        if (Number.isInteger(rowspan) && rowspan > 1 && rowspan <= 50 && cellText) {
          activeRowspans[col] = { remaining: rowspan - 1, text: cellText };
        }
        const colspan = Number.parseInt(cell.getAttribute('colspan') ?? '1', 10);
        if (Number.isInteger(colspan) && colspan > 1 && colspan <= 12) {
          for (let k = 1; k < colspan; k += 1) {
            col += 1;
          }
        }
      }

      const nonEmptyCols = expandedCols.filter(Boolean);
      if (nonEmptyCols.length === 0) continue;

      if (
        rawCells.length === 1 &&
        nonEmptyCols.length === 1 &&
        !hasAnyContactSignal(analyzeChunkContactSignals(nonEmptyCols[0]!))
      ) {
        if (nonEmptyCols[0]!.length <= 160) {
          groupSubheading = nonEmptyCols[0]!;
        }
        continue;
      }

      const rowText = expandedCols.map((c) => c || '-').join(' | ');
      const effectivePrefix =
        [contextPrefix, groupSubheading].filter(Boolean).join(' — ') || undefined;
      const rowHints = extractNameAndSubElementHints([row], excluded, input.pageUrl);
      if (tableHeader) {
        const hdrParts = tableHeader.split('|').map((h) => h.trim());
        const nameColIdx = hdrParts.findIndex((h) => NAME_TABLE_COL_HEADER_RE.test(h));
        if (nameColIdx >= 0 && expandedCols[nameColIdx] && isCleanNameSlotText(expandedCols[nameColIdx]!)) {
          if (!rowHints.nameElementTexts.includes(expandedCols[nameColIdx]!)) {
            rowHints.nameElementTexts.push(expandedCols[nameColIdx]!);
          }
        }
      }
      pushCandidateIfSignal({
        kind: 'table_row',
        tagPath: `${describeElementTag(table)} > tr`,
        sectionHeading,
        tableHeader,
        contextPrefix: effectivePrefix,
        isDocumentFooter: inDocFooter,
        verbatimText: rowText,
        ...(rowHints.nameElementTexts.length > 0 ? { nameElementTexts: rowHints.nameElementTexts } : {}),
        ...(rowHints.subElementTexts.length > 0 ? { subElementTexts: rowHints.subElementTexts } : {}),
      });
    }
  };

  const processDl = (
    dl: Element,
    sectionHeading: string | undefined,
    contextPrefix: string | undefined,
    inDocFooter: boolean,
  ) => {
    const full = serializeSubtree(dl, input.pageUrl, excluded, 4_000);
    if (full.length <= 750) {
      const dlHints = extractNameAndSubElementHints([dl], excluded, input.pageUrl);
      pushCandidateIfSignal({
        kind: 'dl_item',
        tagPath: describeElementTag(dl),
        sectionHeading,
        contextPrefix,
        isDocumentFooter: inDocFooter,
        verbatimText: full,
        ...(dlHints.nameElementTexts.length > 0 ? { nameElementTexts: dlHints.nameElementTexts } : {}),
        ...(dlHints.subElementTexts.length > 0 ? { subElementTexts: dlHints.subElementTexts } : {}),
      });
      return;
    }
    let currentPair: string[] = [];
    let currentPairEls: Element[] = [];
    const flushPair = () => {
      if (currentPair.length === 0) return;
      const pairHints = extractNameAndSubElementHints(currentPairEls, excluded, input.pageUrl);
      pushCandidateIfSignal({
        kind: 'dl_item',
        tagPath: `${describeElementTag(dl)} > dt+dd`,
        sectionHeading,
        contextPrefix,
        isDocumentFooter: inDocFooter,
        verbatimText: currentPair.join('\n'),
        ...(pairHints.nameElementTexts.length > 0 ? { nameElementTexts: pairHints.nameElementTexts } : {}),
        ...(pairHints.subElementTexts.length > 0 ? { subElementTexts: pairHints.subElementTexts } : {}),
      });
      currentPair = [];
      currentPairEls = [];
    };
    for (const child of Array.from(dl.children)) {
      if (excluded.has(child)) continue;
      if (child.localName === 'dt') {
        flushPair();
        const t = serializeSubtree(child, input.pageUrl, excluded, 800);
        if (t) {
          currentPair.push(t);
          currentPairEls.push(child);
        }
      } else if (child.localName === 'dd') {
        const t = serializeSubtree(child, input.pageUrl, excluded, 1_600);
        if (t) {
          currentPair.push(t);
          currentPairEls.push(child);
        }
      }
    }
    flushPair();
  };

  const inferAtomicKind = (el: Element, inDocFooter: boolean): CandidateBlockKind => {
    if (inDocFooter) return 'footer_block';
    if (input.pageKind === 'impressum') return 'impressum_block';
    const tag = el.localName;
    if (tag === 'li') return 'list_item';
    if (tag === 'article' || tag === 'address') return 'card';
    const ident = `${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''}`;
    if (CARD_CLASS_HINT_RE.test(ident)) return 'card';
    return 'contact_block';
  };

  const decomposeNode = (
    el: Element,
    inheritedHeading: string | undefined,
    inheritedPrefix: string | undefined,
    inheritedFooter: boolean,
    depth: number,
  ) => {
    if (depth > 48 || excluded.has(el)) return;
    if (++decomposeVisits > MAX_CHUNKER_DECOMPOSE_VISITS) return;
    const tag = el.localName;
    if (!tag || SKIP_TAGS.has(tag)) return;

    if (tag === 'nav' && isThirdPartyOrigin) return;

    const inDocFooter = inheritedFooter || (!isThirdPartyOrigin && isDocumentLevelFooter(el));

    if (tag === 'table') {
      processTable(el, inheritedHeading, inheritedPrefix, inDocFooter);
      return;
    }
    if (tag === 'dl') {
      processDl(el, inheritedHeading, inheritedPrefix, inDocFooter);
      return;
    }

    const maxAtomicLen = inDocFooter ? 1_500 : 1_100;
    const rawApproxLen = (el.textContent ?? '').trim().length;
    const mustRecurseLarge = rawApproxLen > maxAtomicLen * 3;
    const fullText = mustRecurseLarge
      ? ''
      : serializeSubtree(el, input.pageUrl, excluded, 80_000).trim();
    if (!mustRecurseLarge) {
      if (!fullText) return;
      const fullSignals = analyzeChunkContactSignals(fullText);
      if (!hasAnyContactSignal(fullSignals)) return;
    }

    type Segment =
      | {
          kind: 'element';
          el: Element;
          approxLen: number;
          text?: string;
          sig?: AtomicCandidateBlock['signalSummary'];
          isHeading: boolean;
        }
      | {
          kind: 'inline_run';
          wrapper: Element;
          text: string;
          sig: AtomicCandidateBlock['signalSummary'];
        };

    const segments: Segment[] = [];
    let inlineNodes: Node[] = [];
    const flushInlineRun = () => {
      if (inlineNodes.length === 0) return;
      const wrapper = doc.createElement('div');
      for (const n of inlineNodes) wrapper.appendChild(n.cloneNode(true));
      inlineNodes = [];
      const txt = serializeSubtree(wrapper, input.pageUrl, excluded, 8_000).trim();
      if (!txt) return;
      segments.push({
        kind: 'inline_run',
        wrapper,
        text: txt,
        sig: analyzeChunkContactSignals(txt),
      });
    };

    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 1) {
        const cEl = child as Element;
        if (excluded.has(cEl) || SKIP_TAGS.has(cEl.localName)) continue;
        if (BLOCK_TAGS.has(cEl.localName)) {
          flushInlineRun();
          const approxLen = (cEl.textContent ?? '').trim().length;
          const isH = HEADING_TAGS.has(cEl.localName);
          if (approxLen > maxAtomicLen * 3 && !isH) {
            segments.push({ kind: 'element', el: cEl, approxLen, isHeading: false });
          } else {
            const cText = serializeSubtree(cEl, input.pageUrl, excluded, 40_000).trim();
            if (cText) {
              segments.push({
                kind: 'element',
                el: cEl,
                approxLen: cText.length,
                text: cText,
                sig: analyzeChunkContactSignals(cText),
                isHeading: isH,
              });
            }
          }
        } else {
          inlineNodes.push(child);
        }
      } else if (child.nodeType === 3 && (child.nodeValue ?? '').trim()) {
        inlineNodes.push(child);
      }
    }
    flushInlineRun();

    const hasChildTableOrDl = segments.some(
      (s) => s.kind === 'element' && (s.el.localName === 'table' || s.el.localName === 'dl'),
    );
    const hasChildDocFooter =
      !inDocFooter &&
      !isThirdPartyOrigin &&
      Array.from(el.querySelectorAll('footer, [role="contentinfo"]')).some(
        (f) => f !== el && !excluded.has(f) && isDocumentLevelFooter(f),
      );

    if (!mustRecurseLarge && fullText.length <= maxAtomicLen && !hasChildTableOrDl && !hasChildDocFooter) {
      const isCompactSingleCardList =
        (tag === 'ul' || tag === 'ol') &&
        fullText.length <= 750 &&
        !el.querySelector('h1, h2, h3, h4, h5, h6, article');
      const contactSegments = segments.filter((s) => (s.sig ? hasAnyContactSignal(s.sig) : true));
      const nonContactSegments = segments.filter((s) => s.sig && !hasAnyContactSignal(s.sig));
      const canSafelySplitRepeatingItems =
        !isCompactSingleCardList &&
        contactSegments.length >= 2 &&
        (nonContactSegments.length === 0 ||
          (nonContactSegments.length === 1 &&
            nonContactSegments[0]!.kind === 'element' &&
            nonContactSegments[0]!.isHeading &&
            contactSegments.every((cs) => (cs.kind === 'inline_run' ? cs.text.length : cs.approxLen) >= 18)));

      if (!canSafelySplitRepeatingItems) {
        const elHints = extractNameAndSubElementHints([el], excluded, input.pageUrl);
        pushCandidateIfSignal({
          kind: inferAtomicKind(el, inDocFooter),
          tagPath: describeElementTag(el),
          sectionHeading: inheritedHeading,
          contextPrefix: inheritedPrefix,
          isDocumentFooter: inDocFooter,
          verbatimText: fullText,
          ...(elHints.nameElementTexts.length > 0 ? { nameElementTexts: elHints.nameElementTexts } : {}),
          ...(elHints.subElementTexts.length > 0 ? { subElementTexts: elHints.subElementTexts } : {}),
        });
        return;
      }
    }

    let currentSectionHeading = inheritedHeading;
    let pendingLeadTexts: string[] = [];
    let pendingLeadEls: Element[] = [];
    let recentSwitchboardIntro: string | undefined = inheritedPrefix;

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      const isGiantSeg = seg.kind === 'element' && seg.sig === undefined;
      const hasSig = isGiantSeg ? true : hasAnyContactSignal(seg.sig!);
      const segText = seg.text ?? '';

      if (!hasSig) {
        if (seg.kind === 'element' && seg.isHeading && segText.length <= 160) {
          currentSectionHeading = segText;
          pendingLeadTexts.push(segText);
          pendingLeadEls.push(seg.el);
          if (pendingLeadTexts.length > 3) {
            pendingLeadTexts.shift();
            pendingLeadEls.shift();
          }
        } else if (segText.length <= 240 && /\p{L}/u.test(segText)) {
          pendingLeadTexts.push(segText);
          if (seg.kind === 'element') pendingLeadEls.push(seg.el);
          if (pendingLeadTexts.length > 3) {
            pendingLeadTexts.shift();
            if (pendingLeadEls.length > pendingLeadTexts.length) pendingLeadEls.shift();
          }
        } else {
          pendingLeadTexts = [];
          pendingLeadEls = [];
        }
        continue;
      }

      const nextSeg = segments[i + 1];
      if (
        !isGiantSeg &&
        segText.length <= 160 &&
        seg.sig?.hasPhoneOrExt &&
        nextSeg?.kind === 'element' &&
        (nextSeg.el.localName === 'table' ||
          nextSeg.el.localName === 'ul' ||
          nextSeg.el.localName === 'ol' ||
          nextSeg.approxLen > 400)
      ) {
        recentSwitchboardIntro = segText.replace(/\n+/gu, ' ').trim();
      }

      if (seg.kind === 'inline_run') {
        const merged = [...pendingLeadTexts, seg.text].join('\n');
        const inlineHints = extractNameAndSubElementHints(
          [...pendingLeadEls, seg.wrapper],
          excluded,
          input.pageUrl,
        );
        pendingLeadTexts = [];
        pendingLeadEls = [];
        pushCandidateIfSignal({
          kind: inDocFooter ? 'footer_block' : 'contact_block',
          tagPath: `${describeElementTag(el)} > #inline`,
          sectionHeading: currentSectionHeading,
          contextPrefix: recentSwitchboardIntro,
          isDocumentFooter: inDocFooter,
          verbatimText: merged,
          ...(inlineHints.nameElementTexts.length > 0
            ? { nameElementTexts: inlineHints.nameElementTexts }
            : {}),
          ...(inlineHints.subElementTexts.length > 0
            ? { subElementTexts: inlineHints.subElementTexts }
            : {}),
        });
        continue;
      }

      const segIsDocFooter = !isThirdPartyOrigin && isDocumentLevelFooter(seg.el);
      const isLargeList =
        (seg.el.localName === 'ul' || seg.el.localName === 'ol') &&
        (segText.length > 750 || Boolean(seg.el.querySelector('h1, h2, h3, h4, h5, h6, article')));
      const isLargeContainer =
        isGiantSeg ||
        segIsDocFooter ||
        seg.el.localName === 'table' ||
        seg.el.localName === 'dl' ||
        isLargeList ||
        segText.length > maxAtomicLen;

      if (!isLargeContainer && pendingLeadTexts.length > 0) {
        const leadFiltered = pendingLeadTexts.filter(
          (t) => t !== currentSectionHeading || pendingLeadTexts.length === 1,
        );
        const mergedText = [...leadFiltered, segText].join('\n');
        const leadHints = extractNameAndSubElementHints(
          [...pendingLeadEls, seg.el],
          excluded,
          input.pageUrl,
        );
        pendingLeadTexts = [];
        pendingLeadEls = [];
        if (mergedText.length <= maxAtomicLen + 260) {
          pushCandidateIfSignal({
            kind: inferAtomicKind(seg.el, inDocFooter),
            tagPath: describeElementTag(seg.el),
            sectionHeading: currentSectionHeading,
            contextPrefix: recentSwitchboardIntro,
            isDocumentFooter: inDocFooter,
            verbatimText: mergedText,
            ...(leadHints.nameElementTexts.length > 0
              ? { nameElementTexts: leadHints.nameElementTexts }
              : {}),
            ...(leadHints.subElementTexts.length > 0
              ? { subElementTexts: leadHints.subElementTexts }
              : {}),
          });
          continue;
        }
      }

      const inheritedLeadForContainer =
        segIsDocFooter
          ? undefined
          : isLargeContainer && pendingLeadTexts.length > 0
            ? [recentSwitchboardIntro, ...pendingLeadTexts.slice(-1)]
                .filter(Boolean)
                .join(' — ') || undefined
            : recentSwitchboardIntro;
      pendingLeadTexts = [];
      pendingLeadEls = [];
      decomposeNode(
        seg.el,
        segIsDocFooter ? undefined : currentSectionHeading,
        inheritedLeadForContainer,
        inDocFooter || segIsDocFooter,
        depth + 1,
      );
    }
  };

  // 若页面存在个人 LinkedIn `/in/` 或 XING `/profile/` 链接，收集其句柄词干，
  // 以便在团队/关于页保留对应的 `<h2>姓名 – 职位</h2>` 介绍块（即使该段正文自身未重复写邮箱或电话），供模型逐字核对人名与个人社媒。
  const personalProfileSlugTokens = new Set<string>();
  for (const topEl of topElements) {
    for (const a of Array.from(topEl.querySelectorAll('a[href]'))) {
      const href = (a.getAttribute('href') ?? '').trim();
      const m = /(?:linkedin\.com\/(?:in|pub)\/|xing\.com\/profile\/)([^/?#]+)/iu.exec(href);
      if (!m?.[1]) continue;
      for (const tok of m[1]
        .toLowerCase()
        .replace(/(?:-[0-9a-f]{5,}|-\d{2,})+$/u, '')
        .split(/[-_./]+/u)) {
        if (/^[a-z]{3,}$/u.test(tok)) personalProfileSlugTokens.add(tok);
      }
    }
  }

  for (const topEl of topElements) {
    decomposeNode(topEl, undefined, undefined, false, 0);
  }

  if (personalProfileSlugTokens.size >= 2) {
    for (const topEl of topElements) {
      for (const h of Array.from(topEl.querySelectorAll('h2, h3, h4'))) {
        if (excluded.has(h) || isDocumentLevelFooter(h)) continue;
        const hTxt = serializeSubtree(h, input.pageUrl, excluded, 160).replace(/\n+/gu, ' ').trim();
        const hm = TEAM_BIO_HEADING_ROLE_RE.exec(hTxt);
        if (!hm) continue;
        const namePart = hm[1]!.trim();
        const rolePart = hm[2]!.trim();
        if (!TEAM_BIO_ROLE_WORD_RE.test(rolePart)) continue;
        const nameToks = namePart
          .normalize('NFKD')
          .replace(/[\u0300-\u036f]/gu, '')
          .toLowerCase()
          .replace(/[^a-z]+/gu, ' ')
          .trim()
          .split(/\s+/u)
          .filter((t) => t.length >= 3);
        const overlap = nameToks.filter((t) => personalProfileSlugTokens.has(t)).length;
        if (overlap < 2) continue;
        const alreadyInBlocks = rawBlocks.some(
          (rb) =>
            rb.verbatimText.toLowerCase().includes(namePart.toLowerCase()) ||
            (rb.sectionHeading ?? '').toLowerCase().includes(namePart.toLowerCase()),
        );
        if (alreadyInBlocks) continue;
        const parts = [hTxt];
        let sib = h.nextElementSibling;
        for (let step = 0; sib && step < 2; step += 1, sib = sib.nextElementSibling) {
          if (sib.localName !== 'p') break;
          const pTxt = serializeSubtree(sib, input.pageUrl, excluded, 450).trim();
          if (pTxt) parts.push(pTxt);
        }
        rawBlocks.push({
          kind: 'card',
          tagPath: describeElementTag(h),
          sectionHeading: hTxt,
          isDocumentFooter: false,
          verbatimText: parts.join('\n'),
          nameElementTexts: isCleanNameSlotText(namePart) ? [namePart] : undefined,
        });
      }
    }
  }

  const atomicBlocks: AtomicCandidateBlock[] = [];
  const seenBlockFingerprints = new Set<string>();

  for (const rb of rawBlocks) {
    const fp = `${rb.isDocumentFooter ? 'F' : 'B'}|${rb.tableHeader ?? ''}|${rb.verbatimText}`;
    if (seenBlockFingerprints.has(fp)) continue;
    seenBlockFingerprints.add(fp);

    const blockId = `${input.pageId}#b${String(atomicBlocks.length + 1).padStart(2, '0')}`;
    const metaParts: string[] = [`候选块 ${blockId}`, `类型: ${KIND_LABELS[rb.kind]}`];
    if (rb.isDocumentFooter) metaParts.push('位置: 文档级页脚');
    if (rb.sectionHeading && !rb.verbatimText.includes(rb.sectionHeading)) {
      metaParts.push(`章节: ${rb.sectionHeading.replace(/\n+/gu, ' ')}`);
    }
    if (rb.contextPrefix && !rb.verbatimText.includes(rb.contextPrefix)) {
      metaParts.push(`前导上下文: ${rb.contextPrefix.replace(/\n+/gu, ' ')}`);
    }
    if (rb.tableHeader) {
      metaParts.push(`表头: ${rb.tableHeader}`);
    }

    const renderedText = `--- [${metaParts.join(' | ')}] ---\n${rb.verbatimText}`;
    atomicBlocks.push({
      blockId,
      blockKind: rb.kind,
      tagPath: rb.tagPath,
      ...(rb.sectionHeading ? { sectionHeading: rb.sectionHeading } : {}),
      ...(rb.tableHeader ? { tableHeader: rb.tableHeader } : {}),
      ...(rb.contextPrefix ? { contextPrefix: rb.contextPrefix } : {}),
      isDocumentFooter: rb.isDocumentFooter,
      verbatimText: rb.verbatimText,
      renderedText,
      charLength: renderedText.length,
      ...(rb.nameElementTexts?.length ? { nameElementTexts: rb.nameElementTexts } : {}),
      ...(rb.subElementTexts?.length ? { subElementTexts: rb.subElementTexts } : {}),
      signalSummary: analyzeChunkContactSignals(rb.verbatimText),
    });
  }

  const pageSwitchboardPhones = [...switchboardSet];
  const pageSwitchboardHint =
    pageSwitchboardPhones.length > 0
      ? `[页面页头/页脚/结构化数据号码参考（仅供：① 识别座机总机与多人共用号，② 人员行仅写纯分机号如 Ext. 2250 / x3326 时还原主号；注意：若某手机号或员工直线在正文块中明确对应到唯一具名人员，仍判给该人并设 also_company_hotline=true）: ${pageSwitchboardPhones.join(' ; ')}]`
      : undefined;

  const modelChunks: ModelCallChunk[] = [];
  let cursor = 0;
  while (cursor < atomicBlocks.length) {
    const batch: AtomicCandidateBlock[] = [];
    let currentChars = pageSwitchboardHint ? pageSwitchboardHint.length + 2 : 0;

    while (cursor < atomicBlocks.length && batch.length < maxBlocksPerChunk) {
      const cand = atomicBlocks[cursor]!;
      const addedLen = cand.renderedText.length + 2;
      if (batch.length > 0 && currentChars + addedLen > maxChunkChars) {
        break;
      }
      batch.push(cand);
      currentChars += addedLen;
      cursor += 1;
    }

    const bodyVerbatimText = batch
      .map((b) =>
        [b.sectionHeading, b.contextPrefix, b.tableHeader, b.verbatimText]
          .filter(Boolean)
          .join('\n'),
      )
      .join('\n\n');
    const renderedBody = batch.map((b) => b.renderedText).join('\n\n');
    const promptChunkText = pageSwitchboardHint
      ? `${pageSwitchboardHint}\n\n${renderedBody}`
      : renderedBody;

    modelChunks.push({
      chunkIndex: modelChunks.length,
      blockIds: batch.map((b) => b.blockId),
      blockKinds: [...new Set(batch.map((b) => b.blockKind))],
      atomicBlocks: batch,
      ...(pageSwitchboardHint ? { pageSwitchboardHint } : {}),
      bodyVerbatimText,
      promptChunkText,
      charLength: promptChunkText.length,
      estimatedTokens: estimateChunkTokens(promptChunkText),
    });
  }

  return {
    pageId: input.pageId,
    pageUrl: input.pageUrl,
    htmlBytes: Buffer.byteLength(input.html, 'utf8'),
    pageSwitchboardPhones,
    atomicBlocks,
    modelChunks,
  };
}

function scoreChunkForPersonContactDensity(chunk: ModelCallChunk): number {
  let score = 0;
  let nonFooterBlocks = 0;
  for (const b of chunk.atomicBlocks) {
    if (!b.isDocumentFooter) nonFooterBlocks += 1;
    if (b.blockKind === 'table_row') score += 5;
    else if (b.blockKind === 'card' || b.blockKind === 'dl_item' || b.blockKind === 'list_item') {
      score += 3;
    } else if (b.blockKind === 'json_ld') {
      score += 2;
    } else if (b.blockKind === 'footer_block') {
      score -= 3;
    }
    if (b.signalSummary.hasExtOnly) score += 6;
    if (b.signalSummary.hasPhoneOrExt) score += 4;
    if (b.signalSummary.hasWhatsappOrIm) score += 4;
    if (b.signalSummary.hasEmail) score += 1;
  }
  if (nonFooterBlocks === 0) score -= 20;
  return score;
}

/**
 * 单页分块超过上限（默认 6 块）时，按人员/表格联系信号密度排序取前 `maxChunks` 块，
 * 返回顺序仍保持文档原先后顺序，并返回被截断未扫的分块集合供公司渠道差集安全剔除。
 */
export function selectTopChunksWithinCap(
  chunks: readonly ModelCallChunk[],
  maxChunks: number,
): {
  readonly selected: readonly ModelCallChunk[];
  readonly skipped: readonly ModelCallChunk[];
  readonly truncated: boolean;
} {
  if (maxChunks <= 0) {
    return { selected: [], skipped: [...chunks], truncated: chunks.length > 0 };
  }
  if (chunks.length <= maxChunks) {
    return { selected: [...chunks], skipped: [], truncated: false };
  }
  const ranked = chunks
    .map((chunk, idx) => ({ chunk, idx, score: scoreChunkForPersonContactDensity(chunk) }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));
  const selectedIndices = new Set(ranked.slice(0, maxChunks).map((entry) => entry.idx));
  const selected: ModelCallChunk[] = [];
  const skipped: ModelCallChunk[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    if (selectedIndices.has(i)) selected.push(chunks[i]!);
    else skipped.push(chunks[i]!);
  }
  return { selected, skipped, truncated: true };
}
