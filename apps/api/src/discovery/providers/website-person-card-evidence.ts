/**
 * 官网单人卡片证据关联与容器栏目职位恢复（纯函数、无 IO、线性有界扫描）。
 *
 * 设计红线：
 *  1. 只在「同一可论证的精确单人 DOM 块 + 身份明确对齐」同时满足时，才把官网个人邮箱关联到已核实具名人；
 *  2. 严禁跨卡强并、严禁仅凭姓名相似强并、严禁把多人共享邮箱强挂个人、严禁凭推测姓名新增实名联系人；
 *  3. 仅在已核实页面人员缺少职位且位于有界联系列表/单人卡容器内、具备明确多语种角色/部门标题时补齐职位，
 *     栏目推断标题标记 `titleFromSectionContext: true`（落库 `CONTEXT_INFERRED`），绝不覆盖已有职位；
 *  4. 零站点/域名/地址/个人数据硬编码，不触碰邮箱职能分类规则。
 */
import { parseHTML } from 'linkedom';
import { cleanEmail } from '../../acquisition/clean';
import { decodeHtmlEntities } from '../../adapters/html-visible-text';
import { classifyContactBuyingRole } from '../../enrichment/buying-committee';
import { isBusinessRoleMailbox, isRecruitmentMailbox } from '../contact-classifier';
import { decodeObfuscatedEmails, restoreObfuscatedEmailsInDocument } from '../email-deobfuscation';
import { MAX_HTML_SCAN_CHARS, safeDecodeURIComponent } from '../email-deobfuscation-primitives';
import { normDigits, normEvalName } from '../page-person-contact-verifier';
import type { StructuredPersonCard } from '../shared-contact-channel-extractor';
import { looksLikeOrganizationName } from './contact-extraction';
import { cleanDiscoveredContactTitle } from './team-context-title';
import {
  emailMatchesPersonV5,
  isCompanyFunctionalMailbox,
  isPlaceholderPersonalEmail,
  type WebsitePageInput,
  type WebsitePersonCandidate,
} from './website-personal-email';

const MAX_SECTION_HTML_CHARS = 600_000;
const MAX_SINGLE_CARD_TEXT_CHARS = 450;
const MAX_MULTI_EMAIL_SINGLE_CARD_TEXT_CHARS = 220;
const MAX_COMPACT_UL_CARD_TEXT_CHARS = 120;
const MAX_SINGLE_CARD_WALK_DEPTH = 8;
const MAX_SECTION_CONTAINER_TEXT_CHARS = 2_500;
const MAX_SECTION_HEADING_TEXT_CHARS = 40;
const MAX_SECTION_HEADING_RAW_CHARS = 72;
const MAX_SECTION_HEADING_WORDS = 5;
const MAX_COMPACT_SUBSECTION_CONTAINER_CHARS = 600;
const MAX_SECTION_WALK_DEPTH = 5;

const EMAIL_IN_TEXT_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu;

const STOP_CARD_WALK_TAGS = new Set([
  'html',
  'body',
  'main',
  'table',
  'tbody',
  'thead',
  'tfoot',
  'form',
  'nav',
  'header',
  'footer',
]);

const ALLOWED_SINGLE_CARD_TAGS = new Set([
  'td',
  'tr',
  'li',
  'article',
  'section',
  'div',
  'p',
  'dd',
  'figure',
  'address',
  'dl',
]);

const TIGHT_MULTI_EMAIL_CARD_TAGS = new Set(['td', 'tr', 'li', 'div', 'p', 'article', 'dd']);

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const LABEL_HEADER_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'div',
  'p',
  'span',
  'strong',
  'b',
  'dt',
  'caption',
  'legend',
  'label',
  'header',
]);

const HONORIFIC_TOKENS = new Set([
  'mr',
  'mrs',
  'ms',
  'miss',
  'dr',
  'prof',
  'univ',
  'dipl',
  'ing',
  'eng',
  'lic',
  'arq',
  'cpa',
  'herr',
  'frau',
  'mme',
  'mlle',
  'dhr',
  'mevr',
  'sig',
  'sigra',
  'sr',
  'sra',
  'srta',
  'dott',
  'dottssa',
  'avv',
  'mag',
  'ir',
  'drs',
  'anh',
  'chi',
  'em',
  'ong',
  'ba',
  'co',
  'chu',
  'คุณ',
  'นาย',
  'นาง',
  'นางสาว',
]);

const NAME_SUFFIX_TOKENS = new Set([
  'jr',
  'sr',
  'ii',
  'iii',
  'iv',
  'phd',
  'mba',
  'msc',
  'bsc',
  'llm',
  'med',
  'rer',
  'nat',
]);

const SURNAME_PARTICLES = new Set([
  'von',
  'van',
  'vom',
  'zum',
  'zur',
  'zu',
  'de',
  'del',
  'della',
  'delle',
  'dei',
  'der',
  'den',
  'di',
  'da',
  'do',
  'dos',
  'das',
  'du',
  'des',
  'la',
  'le',
  'les',
  'el',
  'al',
  'af',
  'av',
  'ter',
  'ten',
  'te',
  'op',
  'ben',
  'bin',
  'ibn',
  'st',
]);

const GENERIC_COMPANY_STOP_WORDS = new Set([
  'gmbh',
  'ag',
  'kg',
  'ohg',
  'ug',
  'mbh',
  'co',
  'inc',
  'llc',
  'ltd',
  'plc',
  'corp',
  'sarl',
  'sas',
  'sa',
  'srl',
  'spa',
  'sl',
  'bv',
  'nv',
  'oy',
  'ab',
  'as',
  'aps',
  'sp',
  'zoo',
  'sro',
  'kft',
  'group',
  'holding',
  'holdings',
  'international',
  'global',
  'europe',
  'solutions',
  'systems',
  'services',
  'service',
  'industries',
  'industrial',
  'technology',
  'technologies',
  'tech',
  'engineering',
  'trading',
  'trade',
  'company',
  'com',
  'net',
  'org',
  'www',
  'mail',
  'email',
]);

/** 标准西里尔字母→拉丁多方案转写表（覆盖 ISO-9 / GOST / BGN-PCGN 及俄乌常见邮箱拼法）。 */
const CYRILLIC_DIGRAPH_MAP: Readonly<Record<string, readonly string[]>> = Object.freeze({
  кс: ['ks', 'x'],
  ий: ['iy', 'ij', 'y', 'i'],
  ый: ['yy', 'yj', 'y', 'i'],
  дж: ['dzh', 'j'],
});

const CYRILLIC_CHAR_MAP: Readonly<Record<string, readonly string[]>> = Object.freeze({
  а: ['a'],
  б: ['b'],
  в: ['v', 'w'],
  г: ['g', 'h'],
  д: ['d'],
  е: ['e', 'ye', 'je'],
  ё: ['e', 'yo', 'jo', 'o'],
  ж: ['zh', 'j', 'z'],
  з: ['z'],
  и: ['i', 'y'],
  й: ['y', 'i', 'j', ''],
  к: ['k', 'c'],
  л: ['l'],
  м: ['m'],
  н: ['n'],
  о: ['o'],
  п: ['p'],
  р: ['r'],
  с: ['s'],
  т: ['t'],
  у: ['u', 'y'],
  ф: ['f'],
  х: ['kh', 'h', 'x'],
  ц: ['ts', 'c', 'tz'],
  ч: ['ch'],
  ш: ['sh'],
  щ: ['shch', 'sch', 'sh'],
  ъ: [''],
  ы: ['y', 'i'],
  ь: ['', 'i', 'y'],
  э: ['e'],
  ю: ['yu', 'ju', 'u'],
  я: ['ya', 'ja', 'a'],
  є: ['ye', 'ie', 'e'],
  і: ['i'],
  ї: ['yi', 'i'],
  ґ: ['g'],
});

const CYRILLIC_RE = /\p{Script=Cyrillic}/u;

const INVALID_SECTION_TITLE_RE =
  /(?:@|https?:\/\/|www\.|mailto:|tel:|[§„“”«»"!?]|i\.?\s*s\.?\s*d\.?|\b(?:mstv|tmg|rstv|mdstv|ddg|verantwortlich|inhaltlich|vertreten\s+durch|registergericht|amtsgericht|handelsregister|umsatzsteuer|ust-?id|impressum|imprint|datenschutz|privacy|copyright|cookie|cookies|terms|conditions|haftungsausschluss|kontaktformular|referenzen|kundenstimmen|testimonials?|address|anschrift|straße|strasse|str\.\s*\d|please|click|feel\s+free|reach\s+out|contact\s+us|call\s+us|welcome|enquiries|inquiries|questions)\b)/iu;

const GENERIC_NON_ROLE_SECTION_RE =
  /^(?:(?:ihr[er]?|unser[er]?|your|our|the)\s+)?(?:ansprechpartner(?:in|innen)?|kontakt(?:person(?:en)?|formular|daten|e)?|contact(?:\s+(?:us|person|persons|form|details|info|information))?|contatti|contacto|contato|team|mitarbeiter(?:innen)?|people|staff|about(?:\s+us)?|über\s+uns|ueber\s+uns|home|startseite|produkte|products|service|services|karriere|careers?|jobs?|news|aktuelles|standorte|locations?|hotline|zalo|whatsapp|phone|tel|telephone|telefon|liên\s*hệ|lien\s*he|thông\s*tin\s*liên\s*hệ|thong\s*tin\s*lien\s*he|điện\s*thoại|dien\s*thoai)$/iu;

const MULTILINGUAL_ROLE_SECTION_RE =
  /(?:(?<!\p{L})(?:geschäftsführ\p{L}*|geschaeftsfuehr\p{L}*|geschäftsleitung|geschaeftsleitung|vorstand|prokurist(?:in)?|inhaber(?:in)?|vertrieb\p{L}*|einkauf\p{L}*|beschaffung|projektleit\p{L}*|betriebsleit\p{L}*|werksleit\p{L}*|abteilungsleit\p{L}*|teamleit\p{L}*|bereichsleit\p{L}*|technische\p{L}*\s+leit\p{L}*|kaufmännische\p{L}*\s+leit\p{L}*|kundenservice|kundendienst|kundenbetreuung|direttore|amministratore|responsabile|directeur|gérant|gerant|presidente|director|manager|head\s+of|chief|ceo|cfo|cto|coo|cmo|cio|vp|vice\s+president|president|founder|co-?founder|owner|partner|managing|executive|leadership|sales|commercial|commerciale|vendite|ventas|ventes|procurement|purchasing|sourcing|supply\s+chain|marketing|engineering|engineer|technical|operations|production|quality|logistics|finance|accounting|controlling|key\s+account|business\s+development|export|import|customer\s+support|customer\s+service|technical\s+support|support|helpdesk|after[- ]?sales|consult(?:ing|ant|ation)|advisor|specialist|coordinator|supervisor|assistant|assistenz|soporte|assistenza|atenci[óo]n\s+al\s+cliente|suporte|verkoop|inkoop|sprzeda[żz]|zakupy|sat[ıi][şs]|sat[ıi]n\s*alma|destek|kinh\s+doanh|b[aá]n\s+h[aà]ng|t[ưư]\s*v[ấa]n|h[ỗo]\s*tr[ợo]|ch[ăa]m\s*s[óo]c\s*kh[aá]ch\s*h[aà]ng|k[ỹy]\s*thu[ậa]t|mua\s+h[aà]ng|thu\s+mua|gi[aá]m\s*[đd][ốo]c|tr[ưởu][ởo]ng\s*ph[òo]ng|nh[aâ]n\s*vi[eê]n\s+(?:kinh\s+doanh|t[ưư]\s*v[ấa]n|b[aá]n\s+h[aà]ng|k[ỹy]\s*thu[ậa]t)|ph[òo]ng\s+(?:kinh\s+doanh|k[ỹy]\s*thu[ậa]t|mua\s+h[aà]ng)|xu[ấa]t\s*nh[ậa]p\s*kh[ẩa]u|отдел\s+продаж|продаж\p{L}*|закупк\p{L}*|поддержк\p{L}*|менеджер|директор|руководитель)(?!\p{L})|(?:営業|販売|購買|調達|技術|サポート|代表|取締役|销售|采购|技术|客服|售后|经理|总监|영업|구매|기술|고객지원|ฝ่ายขาย|ฝ่ายจัดซื้อ|ฝ่ายเทคนิค|ฝ่ายบริการลูกค้า))/iu;

/** 扩展拉丁折叠：补齐 NFKD 无法自动拆解的土耳其/波兰/北欧/越南/德语特殊字母（ı/İ/ł/ø/đ/ß/æ/œ/þ/ð）。 */
export function foldExtendedLatin(raw: string): string {
  return raw
    .replace(/[ıİ]/gu, 'i')
    .replace(/[łŁ]/gu, 'l')
    .replace(/[øØ]/gu, 'o')
    .replace(/[đĐðÐ]/gu, 'd')
    .replace(/ß/gu, 'ss')
    .replace(/[æÆ]/gu, 'ae')
    .replace(/[œŒ]/gu, 'oe')
    .replace(/[þÞ]/gu, 'th')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase();
}

function unicodeNorm(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function containsWholePhrase(haystackNorm: string, needleNorm: string): boolean {
  if (!haystackNorm || !needleNorm) return false;
  return ` ${haystackNorm} `.includes(` ${needleNorm} `);
}

function splitNameTokensStripped(fullName: string): string[] {
  const rawTokens = fullName.match(/[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu) ?? [];
  let start = 0;
  while (start < rawTokens.length) {
    const t = rawTokens[start]!;
    const folded = foldExtendedLatin(t).replace(/[^a-z]/gu, '');
    if (HONORIFIC_TOKENS.has(t.toLowerCase()) || HONORIFIC_TOKENS.has(folded)) {
      start += 1;
      continue;
    }
    break;
  }
  let end = rawTokens.length;
  while (end > start) {
    const folded = foldExtendedLatin(rawTokens[end - 1]!).replace(/[^a-z]/gu, '');
    if (NAME_SUFFIX_TOKENS.has(folded)) {
      end -= 1;
      continue;
    }
    break;
  }
  return rawTokens.slice(start, end);
}

function buildCompanyWordSetLocal(companyName?: string, companyDomain?: string): Set<string> {
  const out = new Set<string>(GENERIC_COMPANY_STOP_WORDS);
  const addText = (text: string | undefined): void => {
    if (!text) return;
    for (const part of foldExtendedLatin(text).split(/[^a-z0-9]+/u)) {
      if (part.length >= 2) out.add(part);
    }
  };
  addText(companyName);
  if (companyDomain) {
    const root = companyDomain
      .toLowerCase()
      .replace(/^www\./u, '')
      .split('.')[0];
    addText(root);
    if (root) {
      const compact = root.replace(/[^a-z0-9]/gu, '');
      if (compact.length >= 3) out.add(compact);
    }
  }
  return out;
}

function levenshteinBounded(a: string, b: string, maxDist = 2): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => i);
  for (let j = 1; j <= b.length; j += 1) {
    let prev = dp[0]!;
    dp[0] = j;
    let rowMin = dp[0];
    for (let i = 1; i <= a.length; i += 1) {
      const tmp = dp[i]!;
      dp[i] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[i]!, dp[i - 1]!);
      prev = tmp;
      if (dp[i]! < rowMin) rowMin = dp[i]!;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return dp[a.length]!;
}

function isOrderedSubsequence(short: string, full: string): boolean {
  if (!short || short.length > full.length) return false;
  let j = 0;
  for (let i = 0; i < full.length && j < short.length; i += 1) {
    if (full[i] === short[j]) j += 1;
  }
  return j === short.length;
}

function cyrillicPrimaryLatin(cyrWord: string): string {
  const lower = cyrWord.toLowerCase();
  const out: string[] = [];
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower[i]!;
    const opts = CYRILLIC_CHAR_MAP[ch];
    out.push(opts ? opts[0]! : ch);
  }
  return out.join('');
}

function cyrillicMatchesLatinExact(cyrWord: string, latTarget: string): boolean {
  const lower = cyrWord.toLowerCase();
  const target = latTarget.toLowerCase();
  if (!lower || !target) return false;
  const n = lower.length;
  // dp[idx] = set of target positions reachable after consuming `idx` Cyrillic chars
  const dp: Array<Set<number>> = Array.from({ length: n + 1 }, () => new Set<number>());
  dp[0]!.add(0);
  for (let i = 0; i < n; i += 1) {
    const positions = dp[i]!;
    if (positions.size === 0) continue;
    // Try 2-char digraph first
    if (i + 2 <= n) {
      const pair = lower.slice(i, i + 2);
      const pairOpts = CYRILLIC_DIGRAPH_MAP[pair];
      if (pairOpts) {
        for (const pos of positions) {
          for (const opt of pairOpts) {
            if (target.startsWith(opt, pos)) {
              dp[i + 2]!.add(pos + opt.length);
            }
          }
        }
      }
    }
    const ch = lower[i]!;
    const opts = CYRILLIC_CHAR_MAP[ch] ?? [ch];
    for (const pos of positions) {
      for (const opt of opts) {
        if (target.startsWith(opt, pos)) {
          dp[i + 1]!.add(pos + opt.length);
        }
      }
    }
  }
  return dp[n]!.has(target.length);
}

function cyrillicWordStartsWithLatinSeg(cyrWord: string, latSeg: string): boolean {
  const lower = cyrWord.toLowerCase();
  const seg = latSeg.toLowerCase();
  if (!lower || !seg) return false;
  const firstOpts = CYRILLIC_CHAR_MAP[lower[0]!] ?? [lower[0]!];
  if (seg.length === 1) {
    return firstOpts.some((opt) => opt.length > 0 && opt[0] === seg);
  }
  if (firstOpts.some((opt) => opt === seg)) return true;
  // Also allow prefix of primary transliteration (e.g., 2-4 char prefix of given name)
  const primary = cyrillicPrimaryLatin(lower);
  if (seg.length >= 2 && primary.startsWith(seg)) return true;
  // Try exact match of a prefix of Cyrillic chars
  for (let len = 1; len <= Math.min(lower.length, seg.length + 2); len += 1) {
    if (cyrillicMatchesLatinExact(lower.slice(0, len), seg)) return true;
  }
  return false;
}

function cyrillicMatchesLatinSameCard(cyrWord: string, latSeg: string): boolean {
  if (latSeg.length < 4 || cyrWord.length < 4) return false;
  if (cyrillicMatchesLatinExact(cyrWord, latSeg)) return true;
  // Single-card strict 1-char transliteration spelling tolerance (only for >= 6-char surnames with matching first & last letters)
  if (latSeg.length >= 6 && cyrWord.length >= 6) {
    const primary = cyrillicPrimaryLatin(cyrWord);
    if (
      primary.length >= 5 &&
      primary[0] === latSeg[0] &&
      primary[primary.length - 1] === latSeg[latSeg.length - 1] &&
      levenshteinBounded(primary, latSeg, 1) <= 1
    ) {
      return true;
    }
  }
  return false;
}

function latinWordVariants(word: string): string[] {
  const base = foldExtendedLatin(word).replace(/[^a-z]/gu, '');
  if (!base) return [];
  const expanded = foldExtendedLatin(
    word
      .replace(/ä/gu, 'ae')
      .replace(/Ä/gu, 'Ae')
      .replace(/ö/gu, 'oe')
      .replace(/Ö/gu, 'Oe')
      .replace(/ü/gu, 'ue')
      .replace(/Ü/gu, 'Ue'),
  ).replace(/[^a-z]/gu, '');
  return expanded && expanded !== base ? [base, expanded] : [base];
}

function latinWordEquals(word: string, seg: string): boolean {
  return latinWordVariants(word).includes(seg);
}

function personHasExtendedLatinToken(person: WebsitePersonCandidate, token: string): boolean {
  const words = splitNameTokensStripped(person.fullName);
  return words.some((w) => latinWordEquals(w, token));
}

/**
 * 严格校验「同一精确单人卡」内邮箱本地部分与卡片具名人之间的身份对齐（规则 A–E）。
 * 缺失明确对齐时（如仅单人卡同框但邮箱账号无法与原名/转写对应）一律返回 false。
 */
export function emailAlignsWithSameCardPerson(args: {
  readonly email: string;
  readonly person: WebsitePersonCandidate;
  readonly samePagePeople: readonly WebsitePersonCandidate[];
  readonly companyWords: ReadonlySet<string>;
  readonly companyDomain?: string;
  readonly companyName?: string;
}): boolean {
  const { email, person, samePagePeople, companyWords, companyDomain, companyName } = args;
  const cleaned = cleanEmail(email)?.value;
  if (!cleaned) return false;
  if (
    isBusinessRoleMailbox(cleaned) ||
    isRecruitmentMailbox(cleaned) ||
    isPlaceholderPersonalEmail(cleaned)
  ) {
    return false;
  }
  const atIdx = cleaned.lastIndexOf('@');
  if (atIdx <= 0) return false;
  const rawLocal = cleaned.slice(0, atIdx).toLowerCase().split('+')[0] ?? '';
  if (!rawLocal || rawLocal.length > 80) return false;

  // 去掉分隔符可能把“首字母.姓”拼成公司名称中的词。只有原文明示该格式，
  // 且排除了职能、地区和域名别名，才允许同卡姓名消除这种歧义。
  const companyWord = isCompanyFunctionalMailbox(cleaned, companyDomain, companyName);
  const separatedInitial = /^[a-z][._-][a-z]{3,}$/u.test(rawLocal);
  if (companyWord && (!separatedInitial || isCompanyFunctionalMailbox(cleaned, companyDomain))) return false;
  if (separatedInitial || /^[a-z]+$/u.test(rawLocal)) {
    const matches = (candidate: WebsitePersonCandidate) =>
      emailMatchesPersonV5(cleaned, candidate.fullName, companyName, companyDomain, { scope: 'cross_page' });
    if (matches(person)) {
      return !samePagePeople.some(other => normEvalName(other.fullName) !== normEvalName(person.fullName) && matches(other));
    }
  }
  if (companyWord) return false;

  const lpSegs = rawLocal
    .split(/[._-]+/u)
    .map((s) => s.replace(/\d+$/u, ''))
    .filter((s) => /^[a-z]+$/u.test(s));
  if (lpSegs.length === 0 || lpSegs.length > 4) return false;

  const tokens = splitNameTokensStripped(person.fullName);
  if (tokens.length === 0) return false;

  // ── 规则 B：西里尔姓氏拉丁转写 + 同卡名字首字母/前缀/父称首字母佐证 ──
  const cyrTokens = tokens.filter((t) => CYRILLIC_RE.test(t));
  if (cyrTokens.length >= 2) {
    // 1) 多段邮箱（如 i.surname@ / surname-i@ / g.p.surname@）
    if (lpSegs.length >= 2 && lpSegs.length <= 3) {
      for (let mainSi = 0; mainSi < lpSegs.length; mainSi += 1) {
        const mainSeg = lpSegs[mainSi]!;
        if (mainSeg.length < 4 || companyWords.has(mainSeg)) continue;
        for (let mainWi = 0; mainWi < cyrTokens.length; mainWi += 1) {
          if (!cyrillicMatchesLatinSameCard(cyrTokens[mainWi]!, mainSeg)) continue;
          const remainingSegs = lpSegs.filter((_, idx) => idx !== mainSi);
          const remainingWords = cyrTokens.filter((_, idx) => idx !== mainWi);
          // Every remaining segment must match a distinct remaining Cyrillic word (initial / prefix / full translit)
          if (remainingSegs.length === 1) {
            if (remainingWords.some((w) => cyrillicWordStartsWithLatinSeg(w, remainingSegs[0]!))) {
              return true;
            }
          } else if (remainingSegs.length === 2 && remainingWords.length >= 2) {
            const [s1, s2] = remainingSegs as [string, string];
            const directOrder =
              cyrillicWordStartsWithLatinSeg(remainingWords[0]!, s1) &&
              cyrillicWordStartsWithLatinSeg(remainingWords[1]!, s2);
            const swappedOrder =
              cyrillicWordStartsWithLatinSeg(remainingWords[0]!, s2) &&
              cyrillicWordStartsWithLatinSeg(remainingWords[1]!, s1);
            if (directOrder || swappedOrder) return true;
          }
        }
      }
    }
    // 2) 单段邮箱（严格要求精确全姓转写 >= 5 字，或 首字母+精确全姓 / 精确全姓+首字母）
    if (lpSegs.length === 1) {
      const seg = lpSegs[0]!;
      if (seg.length >= 5 && !companyWords.has(seg)) {
        for (let wi = 0; wi < cyrTokens.length; wi += 1) {
          if (cyrillicMatchesLatinExact(cyrTokens[wi]!, seg)) return true;
          const others = cyrTokens.filter((_, idx) => idx !== wi);
          if (
            seg.length >= 6 &&
            cyrillicMatchesLatinExact(cyrTokens[wi]!, seg.slice(1)) &&
            others.some((w) => cyrillicWordStartsWithLatinSeg(w, seg[0]!))
          ) {
            return true;
          }
          if (
            seg.length >= 6 &&
            cyrillicMatchesLatinExact(cyrTokens[wi]!, seg.slice(0, -1)) &&
            others.some((w) => cyrillicWordStartsWithLatinSeg(w, seg[seg.length - 1]!))
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  // 拉丁字符姓名词（排除姓氏粒子用于主词判定）
  const latinCoreTokens = tokens
    .map((t) => ({ raw: t, variants: latinWordVariants(t) }))
    .filter((entry) => entry.variants.length > 0 && entry.variants[0]!.length >= 1);
  if (latinCoreTokens.length === 0) return false;
  const nonParticleCore = latinCoreTokens.filter(
    (entry) => !SURNAME_PARTICLES.has(entry.variants[0]!) && entry.variants[0]!.length >= 2,
  );
  if (nonParticleCore.length === 0) return false;

  const otherPagePeople = samePagePeople.filter(
    (p) => normEvalName(p.fullName) !== normEvalName(person.fullName),
  );

  // ── 规则 A：扩展拉丁折叠精确整词匹配（补齐 ı/İ/ł/ø/đ 等非 ASCII 字母） ──
  // 已在调用前证明邮箱位于该单人的精确单人 DOM 块内且非多人共享渠道，故同页另有同名同事时不阻断本卡精确整词匹配
  if (lpSegs.length === 1) {
    const seg = lpSegs[0]!;
    if (
      seg.length >= 4 &&
      !companyWords.has(seg) &&
      nonParticleCore.some((entry) => entry.variants.includes(seg))
    ) {
      return true;
    }
  }
  if (lpSegs.length >= 2) {
    let hasQualifyingFull = false;
    const allSegsMatched = lpSegs.every((seg) => {
      if (nonParticleCore.some((entry) => entry.variants.includes(seg))) {
        if (seg.length >= 3 && !companyWords.has(seg)) hasQualifyingFull = true;
        return true;
      }
      if (seg.length === 1 && nonParticleCore.some((entry) => entry.variants.some((v) => v[0] === seg))) {
        return true;
      }
      return SURNAME_PARTICLES.has(seg);
    });
    if (allSegsMatched && hasQualifyingFull) {
      return true;
    }
  }

  // ── 规则 C & D：同卡拉丁多词人名（>=2 个核心词）+ 2 段邮箱（精确完整姓/名 + 邻近拼写差 1 字 或 同首字母 2-3 字简称） ──
  if (nonParticleCore.length >= 2 && lpSegs.length === 2) {
    for (let exactSi = 0; exactSi < 2; exactSi += 1) {
      const exactSeg = lpSegs[exactSi]!;
      const otherSeg = lpSegs[1 - exactSi]!;
      if (exactSeg.length < 4 || companyWords.has(exactSeg)) continue;
      const exactWordIdx = nonParticleCore.findIndex((entry) => entry.variants.includes(exactSeg));
      if (exactWordIdx === -1) continue;
      const remainingWords = nonParticleCore.filter((_, idx) => idx !== exactWordIdx);

      // 规则 C：同卡精确完整词 + 另一姓名词首字母相同且编辑距离 <= 1（或 >=4 字前缀）
      if (otherSeg.length >= 4) {
        const nearMatch = remainingWords.some((entry) =>
          entry.variants.some(
            (v) =>
              v.length >= 4 &&
              v[0] === otherSeg[0] &&
              (levenshteinBounded(v, otherSeg, 1) <= 1 ||
                v.startsWith(otherSeg) ||
                otherSeg.startsWith(v)),
          ),
        );
        if (nearMatch) return true;
      }

      // 规则 D：同卡精确完整词 + 另一姓名词的 2-3 字首字母一致有序子序列简称（如复姓卡片中的短名）
      if (otherSeg.length >= 2 && otherSeg.length <= 3) {
        const shortMatch = remainingWords.some((entry) =>
          entry.variants.some(
            (v) => v.length >= 4 && v[0] === otherSeg[0] && isOrderedSubsequence(otherSeg, v),
          ),
        );
        if (shortMatch) {
          // 防同页同名同姓竞争
          const competingOther = otherPagePeople.some((other) => {
            if (!personHasExtendedLatinToken(other, exactSeg)) return false;
            const oWords = splitNameTokensStripped(other.fullName)
              .map((w) => latinWordVariants(w)[0] ?? '')
              .filter((w) => w.length >= 4 && w !== exactSeg);
            return oWords.some((w) => w[0] === otherSeg[0] && isOrderedSubsequence(otherSeg, w));
          });
          if (!competingOther) return true;
        }
      }
    }
  }

  // ── 规则 E：同卡单核心名（含称谓+单名卡，如 Ms. Name）+ `name.<短后缀>@` ──
  if (nonParticleCore.length === 1 && lpSegs.length === 2) {
    const core = nonParticleCore[0]!;
    const [seg0, seg1] = lpSegs as [string, string];
    if (
      seg0.length >= 4 &&
      !companyWords.has(seg0) &&
      core.variants.includes(seg0) &&
      seg1.length >= 1 &&
      seg1.length <= 4 &&
      !otherPagePeople.some((other) => personHasExtendedLatinToken(other, seg0)) &&
      !otherPagePeople.some((other) => seg1.length >= 3 && personHasExtendedLatinToken(other, seg1))
    ) {
      return true;
    }
  }

  return false;
}

function areSameAnchorEmailAliasPair(el: Element, emailA: string, emailB: string): boolean {
  const aLow = emailA.toLowerCase();
  const bLow = emailB.toLowerCase();
  const aAt = aLow.lastIndexOf('@');
  const bAt = bLow.lastIndexOf('@');
  if (aAt <= 0 || bAt <= 0 || aLow.slice(aAt + 1) !== bLow.slice(bAt + 1)) return false;
  const segsA = aLow.slice(0, aAt).split(/[._-]+/u).filter(Boolean);
  const segsB = bLow.slice(0, bAt).split(/[._-]+/u).filter(Boolean);
  const isOneLetterPrefixVariant =
    (segsA.length === 3 &&
      segsB.length === 2 &&
      segsA[0]!.length === 1 &&
      segsA[1] === segsB[0] &&
      segsA[2] === segsB[1]) ||
    (segsB.length === 3 &&
      segsA.length === 2 &&
      segsB[0]!.length === 1 &&
      segsB[1] === segsA[0] &&
      segsB[2] === segsA[1]);
  if (!isOneLetterPrefixVariant) return false;
  // Require BOTH addresses to live on the EXACT SAME <a> element (href vs visible anchor text) inside this card
  for (const anchor of Array.from(el.querySelectorAll('a[href]'))) {
    const href = safeDecodeURIComponent(decodeHtmlEntities(anchor.getAttribute('href') ?? '')).toLowerCase();
    const txt = (anchor.textContent ?? '').toLowerCase();
    if (
      (href.includes(aLow) && txt.includes(bLow)) ||
      (href.includes(bLow) && txt.includes(aLow))
    ) {
      return true;
    }
  }
  return false;
}

function collectUniqueEmailsInElement(el: Element): Set<string> {
  const out = new Set<string>();
  const addRaw = (raw: string): void => {
    const cleaned = cleanEmail(raw)?.value;
    if (cleaned) out.add(cleaned.toLowerCase());
  };
  for (const a of Array.from(el.querySelectorAll('a[href]'))) {
    const href = decodeHtmlEntities(a.getAttribute('href') ?? '').trim();
    if (/^mailto:\s*/iu.test(href)) {
      const body = href.replace(/^mailto:\s*/iu, '').split(/[?#]/u, 1)[0] ?? '';
      for (const part of body.split(/[,;]/u)) {
        addRaw(safeDecodeURIComponent(part));
      }
    } else if (href.includes('@') && !/[:/\\?#\s]/u.test(href)) {
      addRaw(safeDecodeURIComponent(href));
    }
  }
  const text = (el.textContent ?? '').replace(/\s+/gu, ' ');
  for (const m of text.matchAll(EMAIL_IN_TEXT_RE)) {
    addRaw(m[0]!);
  }
  return out;
}

interface IndexedVerifiedPerson {
  readonly candidate: WebsitePersonCandidate;
  readonly normKey: string;
  readonly fullNorm: string;
  readonly strippedNorm: string;
}

function personAppearsInNormalizedBlock(blockNorm: string, person: IndexedVerifiedPerson): boolean {
  if (person.fullNorm && containsWholePhrase(blockNorm, person.fullNorm)) return true;
  if (
    person.strippedNorm &&
    person.strippedNorm !== person.fullNorm &&
    person.strippedNorm.length >= 4 &&
    containsWholePhrase(blockNorm, person.strippedNorm)
  ) {
    return true;
  }
  return false;
}

export interface SameCardEmailMatcher {
  match(email: string, sourceUrl: string): WebsitePersonCandidate | undefined;
  /**
   * 仅当该邮箱在 `sourceUrl` 页面的 DOM 中被证明位于 `person` 的精确单人卡片内时，
   * 返回该卡片 DOM 元素的稳定标识键；否则返回 undefined。
   */
  cardKeyFor(
    email: string,
    sourceUrl: string,
    person: WebsitePersonCandidate,
  ): string | undefined;
}

const PURE_CONTACT_FIELD_LABEL_RE =
  /^(?:e-?\s*mail|mail|email\s*address|contact|kontakt|contacto|contatti|contato|tel(?:efon|ephone|\.)?|phone|mobile|mobil|cell|fax|whatsapp|zalo|viber|direct|office|ext\.?|skype|linkedin|xing|web(?:site)?|send\s+(?:e-?mail|message)|write\s+us|get\s+in\s+touch)$/iu;

const STRIP_CONTACT_LABEL_TOKENS_RE =
  /(?:(?<!\p{L})(?:e-?\s*mail|mail|tel(?:efon|ephone)?|phone|mob(?:ile|il)?|cell|fax|whatsapp|zalo|viber|direct|office|ext|skype|linkedin|xing|contact|kontakt|contacto|contatti|contato|web(?:site)?)(?!\p{L})[:：.]*)/giu;

const SEMANTIC_CARD_CLASS_TOKEN_RE =
  /(?:^|[\s_-])(?:card|member|person|staff|profile|employee|team|contact|item|entry|box|tile)(?:$|[\s_-])/iu;

const INITIAL_AND_NAME_RE =
  /(?:(?<!\p{L})\p{Lu}\.\s*\p{Lu}\p{Ll}{2,}(?!\p{L})|(?<!\p{L})\p{Lu}\p{Ll}{2,}\s+\p{Lu}\.(?!\p{L}))/u;

function stripContactArtifactsFromBranchText(raw: string, allowedTitle?: string): string {
  let text = raw
    .replace(EMAIL_IN_TEXT_RE, ' ')
    .replace(/https?:\/\/\S+|www\.\S+/giu, ' ')
    .replace(/\+?\d[\d\s().\-–—/]{5,}\d/gu, ' ')
    .replace(STRIP_CONTACT_LABEL_TOKENS_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (allowedTitle && allowedTitle.trim().length >= 2) {
    const escaped = allowedTitle.trim().replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    text = text.replace(new RegExp(escaped, 'giu'), ' ').replace(/\s+/gu, ' ').trim();
  }
  return text.replace(/^[^A-Za-z\p{L}\p{N}]+|[^A-Za-z\p{L}\p{N}.]+$/gu, '').trim();
}

function branchContainsOwnHeadingOrUnindexedPerson(
  branch: Element,
  allowedTitle: string | undefined,
  companyWords: ReadonlySet<string>,
): boolean {
  const branchTag = (branch.localName ?? '').toLowerCase();
  const headings: Element[] = HEADING_TAGS.has(branchTag)
    ? [branch]
    : Array.from(branch.querySelectorAll('h1,h2,h3,h4,h5,h6'));
  for (const h of headings) {
    const cleaned = stripContactArtifactsFromBranchText(h.textContent ?? '', allowedTitle);
    if (cleaned.length >= 2 && !PURE_CONTACT_FIELD_LABEL_RE.test(cleaned)) {
      return true;
    }
  }

  const labelNodes: Element[] = ['strong', 'b', 'dt', 'figcaption', 'label'].includes(branchTag)
    ? [branch]
    : Array.from(branch.querySelectorAll('strong,b,dt,figcaption,label'));
  for (const ln of labelNodes) {
    const cleaned = stripContactArtifactsFromBranchText(ln.textContent ?? '', allowedTitle);
    if (
      cleaned.length >= 2 &&
      /\p{L}{2,}/u.test(cleaned) &&
      !PURE_CONTACT_FIELD_LABEL_RE.test(cleaned) &&
      classifyContactBuyingRole(cleaned).track === 'other' &&
      !MULTILINGUAL_ROLE_SECTION_RE.test(cleaned)
    ) {
      return true;
    }
  }

  const residual = stripContactArtifactsFromBranchText(branch.textContent ?? '', allowedTitle);
  if (residual.length < 2 || PURE_CONTACT_FIELD_LABEL_RE.test(residual)) {
    return false;
  }
  if (INITIAL_AND_NAME_RE.test(residual)) {
    return true;
  }
  if (
    classifyContactBuyingRole(residual).track === 'other' &&
    !MULTILINGUAL_ROLE_SECTION_RE.test(residual)
  ) {
    const words = residual.match(/[\p{L}]+(?:[-'’][\p{L}]+)*/gu) ?? [];
    const personLikeWords = words.filter((w) => {
      const folded = foldExtendedLatin(w).replace(/[^a-z]/gu, '');
      if (folded && companyWords.has(folded)) return false;
      return /^\p{Lu}\p{Ll}+/u.test(w) || (CYRILLIC_RE.test(w) && w.length >= 2);
    });
    if (personLikeWords.length >= 2) {
      return true;
    }
  }
  return false;
}

/**
 * 防止邮箱从无索引人员的兄弟卡片向上爬出到多卡父行/网格容器（如 `<div class="row"><div class="card">A</div><div class="card">B + email</div></div>`）。
 * 仅在向上跨越父边界（`prevChild` 不含 `onlyPerson`，`onlyPerson` 位于 `cur` 的兄弟分支中）时触发。
 */
function hasCrossCardBranchBoundary(
  prevChild: Element,
  cur: Element,
  onlyPerson: IndexedVerifiedPerson,
  companyWords: ReadonlySet<string>,
): boolean {
  const allowedTitle = onlyPerson.candidate.title;
  if (branchContainsOwnHeadingOrUnindexedPerson(prevChild, allowedTitle, companyWords)) {
    return true;
  }

  const prevTag = (prevChild.localName ?? '').toLowerCase();
  const prevClass = (prevChild.getAttribute('class') ?? '').trim().replace(/\s+/gu, ' ');
  const residual = stripContactArtifactsFromBranchText(prevChild.textContent ?? '', allowedTitle);

  for (const sib of Array.from(cur.children)) {
    if (sib === prevChild) continue;
    const sibNorm = unicodeNorm(sib.textContent ?? '');
    if (!personAppearsInNormalizedBlock(sibNorm, onlyPerson)) continue;

    const sibTag = (sib.localName ?? '').toLowerCase();
    if (sibTag === prevTag && (prevTag === 'article' || prevTag === 'section')) {
      return true;
    }
    if (prevClass && sibTag === prevTag) {
      const sibClass = (sib.getAttribute('class') ?? '').trim().replace(/\s+/gu, ' ');
      if (sibClass === prevClass) {
        if (residual.length >= 2 && !PURE_CONTACT_FIELD_LABEL_RE.test(residual)) {
          return true;
        }
        if (
          SEMANTIC_CARD_CLASS_TOKEN_RE.test(prevClass) &&
          (sib.querySelector('h1,h2,h3,h4,h5,h6') !== null || sib.children.length >= 2)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

// Keep decoded addresses on their original leaf. Page-wide recovery from scripts or
// embedded state has no card locator and must never create a synthetic person association.
export function restoreCardEmails(doc: Document, html: string): void {
  restoreObfuscatedEmailsInDocument(doc, { rawHtml: html });
  doc.querySelectorAll('[data-deobfuscated-emails]').forEach(el => el.remove());
  // textContent 会把换行两侧的电话、个人邮箱或部门邮箱粘在一起。两处核对共用原有行界。
  for (const el of doc.querySelectorAll('br,p,h1,h2,h3,h4,h5,h6,li,td,th')) {
    el.before('\n');
    el.after('\n');
  }
  for (const el of doc.querySelectorAll('a,span,p,td,li,dd,div')) {
    if (el.children.length || el.closest('script,style,template,noscript')) continue;
    const text = el.textContent ?? '';
    if (text.length > 260 || !/[([]at[)\]]/iu.test(text)) continue;
    const decoded = decodeObfuscatedEmails(text, 2);
    if (decoded.length === 1) el.appendChild(doc.createTextNode(' ' + decoded[0]));
  }
}

interface ResolvedSameCardEntry {
  readonly candidate: WebsitePersonCandidate;
  readonly cardKey: string;
}

/**
 * 构建同页精确单人卡片邮箱关联器（预解析页面 DOM，一次解析支持全页全部邮箱 O(1) 查询）。
 * 仅对 `people` 中已通过结构化卡或模型核对的具名人进行同卡关联，绝不跨卡或凭推测新建实名人。
 */
export function buildSameCardEmailMatcher(args: {
  readonly pages: readonly WebsitePageInput[];
  readonly people: readonly WebsitePersonCandidate[];
  readonly company: { readonly name?: string; readonly domain: string };
}): SameCardEmailMatcher {
  const companyWords = buildCompanyWordSetLocal(args.company.name, args.company.domain);
  const personIndexByRef = new Map<WebsitePersonCandidate, number>();
  const verifiedByPage = new Map<string, IndexedVerifiedPerson[]>();
  const allVerifiedByPage = new Map<string, WebsitePersonCandidate[]>();

  for (let pIdx = 0; pIdx < args.people.length; pIdx += 1) {
    const person = args.people[pIdx]!;
    personIndexByRef.set(person, pIdx);
    if (!person.fromStructuredCard && !person.fromModelVerified) continue;
    const normKey = normEvalName(person.fullName);
    if (!normKey) continue;
    const fullNorm = unicodeNorm(person.fullName);
    const strippedNorm = unicodeNorm(splitNameTokensStripped(person.fullName).join(' '));
    const entry: IndexedVerifiedPerson = {
      candidate: person,
      normKey,
      fullNorm,
      strippedNorm,
    };
    const list = verifiedByPage.get(person.sourcePage);
    if (list) list.push(entry);
    else verifiedByPage.set(person.sourcePage, [entry]);

    const rawList = allVerifiedByPage.get(person.sourcePage);
    if (rawList) rawList.push(person);
    else allVerifiedByPage.set(person.sourcePage, [person]);
  }

  // Per-page map: lowerEmail -> unique verified WebsitePersonCandidate + cardKey (or null if disqualified/shared)
  const resolvedByPage = new Map<string, Map<string, ResolvedSameCardEntry | null>>();

  const ensurePageIndex = (sourceUrl: string): Map<string, ResolvedSameCardEntry | null> => {
    const cached = resolvedByPage.get(sourceUrl);
    if (cached) return cached;
    const pageMap = new Map<string, ResolvedSameCardEntry | null>();
    resolvedByPage.set(sourceUrl, pageMap);

    const indexedPeople = verifiedByPage.get(sourceUrl);
    const samePagePeople = allVerifiedByPage.get(sourceUrl);
    if (!indexedPeople || indexedPeople.length === 0 || !samePagePeople) return pageMap;

    const page = args.pages.find((p) => p.url === sourceUrl);
    if (!page?.html) return pageMap;

    let doc: Document;
    try {
      doc = parseHTML(page.html.slice(0, MAX_HTML_SCAN_CHARS)).document as unknown as Document;
      restoreCardEmails(doc, page.html);
    } catch {
      return pageMap;
    }

    // Collect candidate email anchor/leaf nodes on this page
    const nodesByEmail = new Map<string, Element[]>();
    const overflow = new Set<string>();
    const pushNode = (rawEmail: string, el: Element): void => {
      const cleaned = cleanEmail(rawEmail)?.value;
      if (!cleaned) return;
      const key = cleaned.toLowerCase();
      const arr = nodesByEmail.get(key);
      if (arr) {
        if (arr.includes(el)) return;
        if (arr.length >= 16) overflow.add(key);
        else arr.push(el);
      } else {
        nodesByEmail.set(key, [el]);
      }
    };

    for (const anchor of Array.from(doc.querySelectorAll('a[href]'))) {
      if (anchor.closest('script,style,template,noscript')) continue;
      const href = decodeHtmlEntities(anchor.getAttribute('href') ?? '').trim();
      if (/^mailto:\s*/iu.test(href)) {
        const body = href.replace(/^mailto:\s*/iu, '').split(/[?#]/u, 1)[0] ?? '';
        for (const part of body.split(/[,;]/u)) {
          pushNode(safeDecodeURIComponent(part), anchor);
        }
      } else if (href.includes('@') && !/[:/\\?#\s]/u.test(href)) {
        pushNode(safeDecodeURIComponent(href), anchor);
      }
    }

    // Also index leaf elements containing plain-text emails (when not wrapped in a mailto anchor)
    const root = doc.body ?? doc.documentElement;
    if (root) {
      for (const el of Array.from(root.querySelectorAll('article,p,span,div,td,li,dd,address,a,strong,b,em,small'))) {
        if (el.closest('script,style,template,noscript')) continue;
        const txt = el.textContent ?? '';
        if (!txt.includes('@') || txt.length > MAX_SINGLE_CARD_TEXT_CHARS) continue;
        const childAddresses = new Set(Array.from(el.children).flatMap(ch =>
          (ch.textContent ?? '').match(EMAIL_IN_TEXT_RE) ?? []));
        for (const m of txt.matchAll(EMAIL_IN_TEXT_RE)) {
          if (!childAddresses.has(m[0]!)) pushNode(m[0]!, el);
        }
      }
    }

    // Per-page record of single-anchor alias pairs (href vs visible link text on exact same <a> inside tight single-person card)
    const sameAnchorAliasTarget = new Map<string, WebsitePersonCandidate>();
    const cardElIdMap = new Map<Element, number>();
    const cardIdForEl = (el: Element): number => {
      const existing = cardElIdMap.get(el);
      if (existing !== undefined) return existing;
      const next = cardElIdMap.size;
      cardElIdMap.set(el, next);
      return next;
    };

    for (const [email, nodes] of nodesByEmail.entries()) {
      // 移动端和桌面端可能重复展示本人。每处都须独立核对，不能仅凭容器数量推断多人共用。
      if (overflow.has(email)) continue;
      let resolvedNodes = 0;
      const matchedPeopleKeys = new Set<string>();
      let chosenCandidate: WebsitePersonCandidate | undefined;
      let chosenCardEl: Element | undefined;

      for (const node of nodes) {
        let cur: Element | null = node;
        let prevChild: Element | null = null;
        for (let depth = 0; depth <= MAX_SINGLE_CARD_WALK_DEPTH && cur; depth += 1) {
          const tag = (cur.localName ?? '').toLowerCase();
          if (STOP_CARD_WALK_TAGS.has(tag)) break;
          const rawText = Array.from(cur.childNodes, node => node.textContent).join(' ').replace(/\s+/gu, ' ').trim();
          if (rawText.length > MAX_SINGLE_CARD_TEXT_CHARS) break;

          const isAllowedCardTag =
            ALLOWED_SINGLE_CARD_TAGS.has(tag) ||
            (tag === 'ul' && rawText.length <= MAX_COMPACT_UL_CARD_TEXT_CHARS);
          if (!isAllowedCardTag) {
            prevChild = cur;
            cur = cur.parentElement;
            continue;
          }

          const blockNorm = unicodeNorm(rawText.replace(EMAIL_IN_TEXT_RE, ' '));
          const presentPeople = indexedPeople.filter((ip) =>
            personAppearsInNormalizedBlock(blockNorm, ip),
          );
          const distinctKeys = new Set(presentPeople.map((ip) => ip.normKey));

          if (distinctKeys.size === 0) {
            // 若当前块已含非联系方式的独立标题或未索引人名（如兄弟卡里的 "P. Novakova"），绝不继续向上爬出卡片
            if (branchContainsOwnHeadingOrUnindexedPerson(cur, undefined, companyWords)) {
              break;
            }
            prevChild = cur;
            cur = cur.parentElement;
            continue;
          }
          if (distinctKeys.size >= 2 || presentPeople.length >= 2) {
            // Multiple distinct verified people (or homonyms with conflicting channels) inside smallest enclosing block -> refuse
            break;
          }

          // Exact smallest enclosing single-person block found — verify we did not climb out of a sibling card!
          const onlyPerson = presentPeople[0]!;
          if (prevChild && hasCrossCardBranchBoundary(prevChild, cur, onlyPerson, companyWords)) {
            break;
          }

          const blockEmails = collectUniqueEmailsInElement(cur);
          if (blockEmails.size === 0 || blockEmails.size > 2) {
            break;
          }
          if (blockEmails.size === 2) {
            // Allow 2 emails inside ONE single-person tight card ONLY when BOTH align with this exact person
            // OR they form a single-anchor href/text 1-char-prefix alias pair where the canonical email aligns
            if (
              rawText.length > MAX_MULTI_EMAIL_SINGLE_CARD_TEXT_CHARS ||
              !TIGHT_MULTI_EMAIL_CARD_TAGS.has(tag)
            ) {
              break;
            }
            const [e1, e2] = [...blockEmails] as [string, string];
            const a1 = emailAlignsWithSameCardPerson({
              email: e1,
              person: onlyPerson.candidate,
              samePagePeople,
              companyWords,
              companyDomain: args.company.domain,
              companyName: args.company.name,
            });
            const a2 = emailAlignsWithSameCardPerson({
              email: e2,
              person: onlyPerson.candidate,
              samePagePeople,
              companyWords,
              companyDomain: args.company.domain,
              companyName: args.company.name,
            });
            if (!(a1 && a2)) {
              const pairOk = (a1 || a2) && areSameAnchorEmailAliasPair(cur, e1, e2);
              if (pairOk) {
                sameAnchorAliasTarget.set(e1, onlyPerson.candidate);
                sameAnchorAliasTarget.set(e2, onlyPerson.candidate);
              } else {
                // 单人块另行列出部门箱时只认本人邮箱。另一箱归属不明时，这一处只能
                // 佐证姓名，必须另有一张同人、同地址、无冲突的卡才能确认。
                const other = email === e1 ? e2 : e1;
                const lines = (cur.textContent ?? '').toLowerCase().split(/\n/u).map(line => line.trim());
                if (!(email === e1 ? a1 : a2) || cur.querySelector('a[href^="mailto:"]') ||
                    !lines.includes(email) || !lines.includes(other)) break;
                if (!isBusinessRoleMailbox(other)) {
                  resolvedNodes += 1;
                  matchedPeopleKeys.add(onlyPerson.normKey);
                  break;
                }
              }
            }
          }

          // Record this person as an owner seen with this email (shared-channel guard checks across all occurrences!)
          resolvedNodes += 1;
          matchedPeopleKeys.add(onlyPerson.normKey);
          chosenCandidate = onlyPerson.candidate;
          chosenCardEl = cur;
          break;
        }
      }

      // Shared-channel guard: if this email appeared inside cards of >= 2 distinct people, disqualify completely
      if (resolvedNodes !== nodes.length || matchedPeopleKeys.size !== 1 || !chosenCandidate || !chosenCardEl) {
        pageMap.set(email, null);
        continue;
      }

      const aligned =
        emailAlignsWithSameCardPerson({
          email,
          person: chosenCandidate,
          samePagePeople,
          companyWords,
          companyDomain: args.company.domain,
          companyName: args.company.name,
        }) || sameAnchorAliasTarget.get(email) === chosenCandidate;
      if (!aligned) {
        pageMap.set(email, null);
        continue;
      }
      const pIdx = personIndexByRef.get(chosenCandidate) ?? -1;
      pageMap.set(email, {
        candidate: chosenCandidate,
        cardKey: `${sourceUrl}#card-${cardIdForEl(chosenCardEl)}#${pIdx}`,
      });
    }

    return pageMap;
  };

  return {
    match(email: string, sourceUrl: string): WebsitePersonCandidate | undefined {
      const cleaned = cleanEmail(email)?.value?.toLowerCase();
      if (!cleaned) return undefined;
      return ensurePageIndex(sourceUrl).get(cleaned)?.candidate ?? undefined;
    },
    cardKeyFor(
      email: string,
      sourceUrl: string,
      person: WebsitePersonCandidate,
    ): string | undefined {
      const cleaned = cleanEmail(email)?.value?.toLowerCase();
      if (!cleaned) return undefined;
      const hit = ensurePageIndex(sourceUrl).get(cleaned);
      if (!hit || hit.candidate !== person) return undefined;
      return hit.cardKey;
    },
  };
}

// ── 有界人员容器/栏目职位恢复（补齐模型与行级规则遗漏的明确部门/岗位标题） ──────────────

function extractRoleLabelFromShortHeader(raw: string): string {
  let text = raw
    .replace(/^#+\s*/u, '')
    .replace(/\s+/gu, ' ')
    .replace(/^[•·|–—\-:：*\s]+|[•·|–—\-:：*\s]+$/gu, '')
    .trim();
  if (!text) return '';
  // 形如 "Kinh doanh: 09xx.xxx.xxx" / "Vertrieb: +49 89 ..." 的短部门标签+热线号：仅剥离冒号后纯号码部分
  const colonIdx = text.search(/[:：]/u);
  if (colonIdx > 1 && colonIdx < 48) {
    const left = text.slice(0, colonIdx).trim();
    const right = text.slice(colonIdx + 1).trim();
    if (
      left.length >= 2 &&
      /\d/u.test(right) &&
      /^[\s+()./\-–—\d]{6,56}$/u.test(right)
    ) {
      text = left;
    }
  }
  return text.replace(/^[•·|–—\-:：*\s]+|[•·|–—\-:：*\s]+$/gu, '').trim();
}

export function validateRecoveredRoleHeading(
  rawText: string | undefined,
  fullName: string,
  company?: { readonly name?: string | null; readonly domain?: string | null },
  pagePeopleNorms?: ReadonlySet<string>,
): string | undefined {
  if (!rawText) return undefined;
  const candidate = extractRoleLabelFromShortHeader(rawText);
  if (!candidate || candidate.length < 2 || candidate.length > MAX_SECTION_HEADING_TEXT_CHARS) {
    return undefined;
  }
  const wordCount = candidate.split(/\s+/u).filter(Boolean).length;
  if (wordCount > MAX_SECTION_HEADING_WORDS) return undefined;
  if (INVALID_SECTION_TITLE_RE.test(candidate)) return undefined;
  if (GENERIC_NON_ROLE_SECTION_RE.test(candidate)) return undefined;
  if (/\d{4,}/u.test(candidate)) return undefined;

  const cleaned = cleanDiscoveredContactTitle(candidate, fullName) ?? candidate;
  if (!cleaned || cleaned.length < 2 || cleaned.length > MAX_SECTION_HEADING_TEXT_CHARS) {
    return undefined;
  }
  if (cleaned.split(/\s+/u).filter(Boolean).length > MAX_SECTION_HEADING_WORDS) return undefined;
  if (INVALID_SECTION_TITLE_RE.test(cleaned) || GENERIC_NON_ROLE_SECTION_RE.test(cleaned)) {
    return undefined;
  }

  // Reject if heading contains the person's own name or another person's name
  const cleanedNorm = unicodeNorm(cleaned);
  const selfNorm = unicodeNorm(fullName);
  if (selfNorm && selfNorm.length >= 3 && containsWholePhrase(cleanedNorm, selfNorm)) {
    return undefined;
  }
  if (pagePeopleNorms) {
    for (const pn of pagePeopleNorms) {
      if (pn.length >= 4 && containsWholePhrase(cleanedNorm, pn)) return undefined;
    }
  }

  // Reject pure company name
  if (company?.name) {
    const cn = unicodeNorm(company.name);
    if (cn && (cleanedNorm === cn || cn.startsWith(`${cleanedNorm} `))) {
      return undefined;
    }
  }

  const hasConcreteRole =
    classifyContactBuyingRole(cleaned).track !== 'other' ||
    MULTILINGUAL_ROLE_SECTION_RE.test(cleaned);
  if (!hasConcreteRole) return undefined;

  if (looksLikeOrganizationName(cleaned) && !MULTILINGUAL_ROLE_SECTION_RE.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

interface PersonLocatorChannelHints {
  readonly fullName: string;
  readonly email?: string;
  readonly phone?: string;
  readonly whatsapp?: string;
  readonly additionalPhones?: readonly { readonly value: string }[];
  readonly additionalPoints?: readonly { readonly type: string; readonly value: string }[];
}

function collectPersonChannelDigitHints(person: PersonLocatorChannelHints): string[] {
  const out: string[] = [];
  const pushDigits = (raw: string | undefined): void => {
    if (!raw) return;
    const d = normDigits(raw);
    if (d.length >= 8) out.push(d.slice(-8));
  };
  pushDigits(person.phone);
  pushDigits(person.whatsapp);
  for (const ap of person.additionalPhones ?? []) pushDigits(ap.value);
  for (const pt of person.additionalPoints ?? []) {
    if (pt.type === 'zalo' || pt.type === 'viber') pushDigits(pt.value);
  }
  return [...new Set(out)];
}

interface PreindexedCompactElement {
  readonly el: Element;
  readonly textLen: number;
  readonly norm: string;
  readonly lowerText: string;
  readonly textDigits: string;
  readonly hrefsLower: readonly string[];
  readonly hrefDigits: readonly string[];
  readonly childCount: number;
}

function preindexCompactElementsForTitleRecovery(doc: Document): PreindexedCompactElement[] {
  const root = doc.body ?? doc.documentElement;
  if (!root) return [];
  const out: PreindexedCompactElement[] = [];
  for (const el of Array.from(root.querySelectorAll('a,div,li,td,tr,p,article,section,dd,figure'))) {
    if (el.closest('script,style,template,noscript,nav')) continue;
    const raw = (el.textContent ?? '').replace(/\s+/gu, ' ').trim();
    if (raw.length < 2 || raw.length > 320) continue;
    const norm = unicodeNorm(raw);
    if (!norm) continue;
    const hrefsLower: string[] = [];
    const hrefDigits: string[] = [];
    const anchors = (el.localName ?? '').toLowerCase() === 'a' ? [el] : Array.from(el.querySelectorAll('a[href]'));
    for (const a of anchors) {
      const h = (a.getAttribute('href') ?? '').toLowerCase();
      if (!h) continue;
      hrefsLower.push(h);
      const hd = normDigits(h);
      if (hd.length >= 8) hrefDigits.push(hd);
    }
    out.push({
      el,
      textLen: raw.length,
      norm,
      lowerText: raw.toLowerCase(),
      textDigits: normDigits(raw),
      hrefsLower,
      hrefDigits,
      childCount: el.children.length,
    });
  }
  return out;
}

function preindexedElementContainsChannelHint(
  item: PreindexedCompactElement,
  emailLow: string | undefined,
  digitHints: readonly string[],
): boolean {
  if (emailLow) {
    if (item.lowerText.includes(emailLow)) return true;
    if (item.hrefsLower.some((h) => h.includes(emailLow))) return true;
  }
  if (digitHints.length > 0) {
    if (digitHints.some((d) => item.textDigits.includes(d))) return true;
    if (digitHints.some((d) => item.hrefDigits.some((hd) => hd.includes(d)))) return true;
  }
  return false;
}

function locateVerifiedPersonCardElement(
  indexedElements: readonly PreindexedCompactElement[],
  person: PersonLocatorChannelHints,
  allPeopleNorms: ReadonlySet<string>,
): Element | null {
  const targetFullNorm = unicodeNorm(person.fullName);
  const targetStrippedNorm = unicodeNorm(splitNameTokensStripped(person.fullName).join(' '));
  if (!targetFullNorm) return null;

  const emailLow = person.email?.toLowerCase();
  const digitHints = collectPersonChannelDigitHints(person);
  const wordCount = targetFullNorm.split(' ').filter(Boolean).length;
  const candidates: Array<{ el: Element; score: number; textLen: number }> = [];

  for (const item of indexedElements) {
    const hasFull = containsWholePhrase(item.norm, targetFullNorm);
    const hasStrippedShort =
      !hasFull && targetStrippedNorm.length >= 2 && containsWholePhrase(item.norm, targetStrippedNorm);
    if (!hasFull && !hasStrippedShort) continue;

    const hasChannel = preindexedElementContainsChannelHint(item, emailLow, digitHints);
    if (!hasFull && targetStrippedNorm.length < 4 && !hasChannel) continue;
    // Single-word names MUST be corroborated by a verified channel in the same card so we never match a stray nav/text word
    if (wordCount < 2 && !hasChannel) continue;

    // Count how many OTHER verified people appear in this candidate element
    let otherCount = 0;
    for (const pn of allPeopleNorms) {
      if (pn === targetFullNorm || pn === targetStrippedNorm) continue;
      if (pn.length >= 3 && containsWholePhrase(item.norm, pn)) {
        otherCount += 1;
        break;
      }
    }
    if (otherCount > 0) continue;

    // Prefer tightest single-person card carrying BOTH the person's name and verified channel
    const score = (hasChannel ? 100 : 0) + (item.childCount <= 4 ? 10 : 0);
    candidates.push({ el: item.el, score, textLen: item.textLen });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || a.textLen - b.textLen);
  return candidates[0]!.el;
}

function recoverSectionHeadingForCard(
  cardEl: Element,
  person: PersonLocatorChannelHints,
  allPeopleNorms: ReadonlySet<string>,
  company?: { readonly name?: string | null; readonly domain?: string | null },
): string | undefined {
  let branch: Element = cardEl;
  let container: Element | null = cardEl.parentElement;

  for (let depth = 0; depth < MAX_SECTION_WALK_DEPTH && container; depth += 1) {
    const tag = (container.localName ?? '').toLowerCase();
    if (tag === 'html' || tag === 'body' || tag === 'main' || tag === 'nav' || tag === 'header' || tag === 'footer') {
      break;
    }
    const containerTextLen = (container.textContent ?? '').replace(/\s+/gu, ' ').trim().length;
    if (containerTextLen > MAX_SECTION_CONTAINER_TEXT_CHARS) break;

    const nonEmptyChildren = Array.from(container.children).filter(
      (ch) => (ch.textContent ?? '').replace(/\s+/gu, ' ').trim().length > 0,
    );
    const branchIdx = nonEmptyChildren.indexOf(branch);
    if (branchIdx > 0) {
      const prevEl = nonEmptyChildren[branchIdx - 1]!;
      const prevTag = (prevEl.localName ?? '').toLowerCase();
      const prevText = (prevEl.textContent ?? '').replace(/\s+/gu, ' ').trim();
      const prevNorm = unicodeNorm(prevText);
      const prevHasAnyPerson = [...allPeopleNorms].some(
        (pn) => pn.length >= 4 && containsWholePhrase(prevNorm, pn),
      );
      const isFocusedHeaderListPair = nonEmptyChildren.length === 2;
      const isExplicitHeadingTag = HEADING_TAGS.has(prevTag) || prevTag === 'dt' || prevTag === 'caption' || prevTag === 'legend';
      const isCompactSubsectionLabel =
        containerTextLen <= MAX_COMPACT_SUBSECTION_CONTAINER_CHARS &&
        prevText.length <= MAX_SECTION_HEADING_TEXT_CHARS &&
        prevEl.children.length <= 2;

      if (
        !prevHasAnyPerson &&
        prevText.length >= 2 &&
        prevText.length <= MAX_SECTION_HEADING_RAW_CHARS &&
        LABEL_HEADER_TAGS.has(prevTag) &&
        (isExplicitHeadingTag || isFocusedHeaderListPair || isCompactSubsectionLabel)
      ) {
        const valid = validateRecoveredRoleHeading(prevText, person.fullName, company, allPeopleNorms);
        if (valid) return valid;
        // Encountered an explicit non-role heading directly above this list -> stop climbing across section boundary
        if (isExplicitHeadingTag) return undefined;
      }
    }

    branch = container;
    container = container.parentElement;
  }

  return undefined;
}

/**
 * 为已核实但缺职位的结构化人员卡片恢复「同一有界联系列表容器内的明确栏目/部门标题」。
 * 已有 `title` 的人员原样保留，绝不覆盖。
 */
export function enrichStructuredPeopleTitlesFromHtml(
  people: readonly StructuredPersonCard[],
  html: string | undefined,
  company?: { readonly name?: string | null; readonly domain?: string | null },
): StructuredPersonCard[] {
  if (!html || people.length === 0) return [...people];
  const needsRecovery = people.some((p) => !p.title?.trim());
  if (!needsRecovery) return [...people];

  let doc: Document;
  try {
    doc = parseHTML(html.slice(0, MAX_SECTION_HTML_CHARS)).document as unknown as Document;
  } catch {
    return [...people];
  }

  const allPeopleNorms = new Set<string>();
  for (const p of people) {
    const fn = unicodeNorm(p.fullName);
    if (fn) allPeopleNorms.add(fn);
    const sn = unicodeNorm(splitNameTokensStripped(p.fullName).join(' '));
    if (sn && sn.length >= 4) allPeopleNorms.add(sn);
  }

  const indexedElements = preindexCompactElementsForTitleRecovery(doc);
  if (indexedElements.length === 0) return [...people];

  return people.map((person) => {
    if (person.title?.trim()) return person;
    const cardEl = locateVerifiedPersonCardElement(indexedElements, person, allPeopleNorms);
    if (!cardEl) return person;
    const recovered = recoverSectionHeadingForCard(cardEl, person, allPeopleNorms, company);
    if (!recovered) return person;
    return {
      ...person,
      title: recovered,
      titleFromSectionContext: true,
    };
  });
}
