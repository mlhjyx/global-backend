import { createHash } from 'node:crypto';
import { parseHTML } from 'linkedom';
import { scrubPiiKeepingTaxIds } from '../common/pii-scrub';
import { classifyContactEmail } from '../discovery/contact-classifier';
import { isContactFreeText, isSecretFreeText } from '../discovery/raw-source-provider-normalizer';
import { isPersonProfileUrl } from '../tools/durable-text';
import { isCompanyWebsitePageUrl } from '../discovery/impressum/find-legal-pages';

export const PAGE_EVIDENCE_PARSER_VERSION = 'http-first/6' as const;
export const PAGE_EVIDENCE_KINDS = ['product', 'distribution', 'legal', 'contact'] as const;
export type PageEvidenceKind = typeof PAGE_EVIDENCE_KINDS[number];

export interface PageEvidenceBlock {
  readonly id: string;
  readonly kind: PageEvidenceKind;
  readonly text: string;
  readonly sourceUrl: string;
  readonly locator: string;
  readonly sourceHash: string;
  readonly language: string | null;
  readonly capturedAt: string;
}

export interface PageEvidence {
  readonly blocks: readonly PageEvidenceBlock[];
  readonly omitted: Readonly<Record<PageEvidenceKind, number>>;
  readonly body: string;
}

export function evidenceBlocksEnabled(env = process.env): boolean {
  return env.EVIDENCE_BLOCKS_VERSION === '1';
}

const LIMITS = { product: 14, distribution: 8, legal: 6, contact: 3 };
const EMPTY_COUNTS = { product: 0, distribution: 0, legal: 0, contact: 0 };
const SEMANTIC_CONTENT = 'h1,h2,h3,h4,h5,h6,p,li,dt,dd,td,th,address,figcaption,blockquote';
const CONTENT = `${SEMANTIC_CONTENT},div,section,footer,[itemprop="name"],[itemprop="sku"],[itemprop="model"]`;
const IGNORE = 'script,style,noscript,template,svg,nav,[role="navigation"],[hidden],[aria-hidden="true"],[style*="display:none" i],[style*="display: none" i]';
const PERSONAL = /(?:^|[\s/_-])(?:person(?:al)?|author|byline|team-member|staff|employee|vcard|biography|directors?|managing-director|ceo|founder)(?:[\s/_-]|$)/iu;
const PERSONAL_TEXT = /(?<!\p{L})(?:contact person|contact name|direct line|mobile|whatsapp|cell phone|founder|ceo|(?:managing )?directors?|director general|board of directors|sole proprietor|gesch[äa]ftsführ(?:er|ung)(?:in)?|vertreten durch|inhaber(?:in)?|vorstand|prokurist(?:in)?|g[ée]rant(?:e)?|pr[ée]sident(?:e)?|amministrat(?:ore|rice)|legale rappresentante|representante legal|administrador(?:a)?|autor|author|born|date of birth)(?!\p{L})|代表取締役|取締役|代表者|担当者|联系人|法定代表人|法人代表|董事(?:长|長)?/iu;
const CONTACT = /\b(?:contact(?: us)?|enquir(?:y|ies)|inquir(?:y|ies)|email|e-mail|telephone|fax|support team|kontakt|anfragen|contato|contacto|courriel)\b|お問い合わせ|連絡先|联系方式|联系我们/iu;
const LEGAL = /\b(?:company (?:registration|number|no\b)|registered (?:office|in|number)|registration (?:number|no\b)|companies house|vat(?: id| number| no\b)?|tax id|handelsregister|amtsgericht|HR[AB]\s*\d+|ust[-.\s]*id|registernummer|impressum|siret|siren|rcs|cnpj|rfc|partita iva|p\.?\s*iva|gmbh|limited|ltd|sarl|s\.a\.s\.|inc\.|s\.r\.l\.)\b|法人番号|商業登記|统一社会信用代码|有限公司/iu;
const DISTRIBUTION = /\b(?:distribut\p{L}*|dealers?|dealership|resell\p{L}*|stockists?|wholesal\p{L}*|we supply|we (?:stock|sell)|we (?:do not|don.t) (?:sell|distribute)|third.party|vertrieb|fachhändler|großhandel|grossist\p{L}*|revendeur\p{L}*|concessionnaire\p{L}*|atacadista\p{L}*|mayorista\p{L}*)\b|販売代理店|卸売|经销|分销|代理商/iu;
const PRODUCT = /\b(?:products?|catalogu?e|sku|model(?:s| number)?|part no|series|pumps?|compressors?|motors?|drives?|conveyors?|sensors?|fittings?|packaging|valves?|variable (?:speed|frequency) drives?|cooling systems?|convertitori di frequenza|azionamenti elettrici|compressori?|pompe|motori|kreiselpump\p{L}*|druckluftkompressor\p{L}*|fördergurt\p{L}*|industrie(?:sensor|verpackung)\p{L}*|hydraulikverschraubung\p{L}*|compresseur\p{L}*|compresor\p{L}*|compressor\p{L}*|bomba\p{L}*|pompe\p{L}*|capteur\p{L}*|raccord\p{L}*|embala\p{L}*|correias?|transport(euse|adora)\p{L}*)\b|製品|ポンプ|コンプレッサー|センサー|継手|产品|型号/iu;
const PRODUCT_PAGE = /(?:^|\/)(?:products?|shop|catalogu?e|produits?|nos-produits|produkte|productos?|produtos?|prodotti|machines?|maschinen|macchine|maquinas|m[aá]quinas|equipment|solutions?|soluciones|l[oö]sungen)(?:\/|$)/iu;
const SITE_NOISE = /^(?:home|menu|navigation|about(?: us)?|welcome|products?|read more|learn more|click here|privacy policy|terms and conditions|copyright|all rights reserved|accept all|reject all)[\s.!。]*$/iu;
const SHORT_UI_NOISE = /^(?:home|menu|faq|faqs|pdf|jpg|jpeg|png|svg|webp|new|top|all|more|next|prev|back|info|news|blog|shop|cart|usd|eur|gbp|cny|rmb|ok|yes|no|en|de|fr|es|it|pt|nl|zh|jp|kr|us|uk|eu|ceo|cfo|cto|iso|din|iec|astm|ansi|rohs|reach|atex|ehedg|hra|hrb|b2b|b2c|3d|4g|5g)$/iu;
const ALNUM_MODEL_LINE = /^(?:[A-Z]{1,6}[- ]?\d{1,5}[A-Z0-9./+-]{0,6}|\d{2,4}[- ]?[A-Z]{2,5}[A-Z0-9-]{0,4})$/u;
const UPPER_SERIES_HEADING = /^[A-Z]{2,6}(?:[- ][A-Z0-9+]{1,5}){0,2}$/u;
const PERSONAL_URL = /(?:^|\/)(?:our-team|team|people|staff|authors?|leadership|board-of-directors|management-team|employees?|personal)(?:\/|\.[a-z0-9]+$|$)/iu;
const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const SPECIFIC_PRODUCT = /\b(?:variable (?:speed|frequency) drives?|air compressors?|centrifugal pumps?|hydraulic fittings?|industrial sensors?|conveyor belts?|servo motors?|cooling systems?|SKU|model(?: number)?|[a-z]{2,8}[- ]?\d{1,}[a-z0-9]{0,6})\b|遠心ポンプ|工業用|Kreiselpump|Druckluftkompressor|Industriesensor|Hydraulikverschraubung/iu;
const NEGATION = /\b(?:not|never|neither|no longer|nicht|kein|pas|sin|sem)\b|取り扱いません|不是|不销售/iu;
const TOKENLESS_URL = /(?:https?:\/\/|www\.|mailto:|tel:|@|\[redacted[-_])/iu;

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function quoteText(raw: string): string {
  return raw.normalize('NFC').replace(/[\p{Cf}]/gu, '').replace(/[\p{Cc}\s]+/gu, ' ').trim();
}

function safeQuote(text: string): boolean {
  return isSecretFreeText(text) && !TOKENLESS_URL.test(text) && !PERSONAL_TEXT.test(text) && !SITE_NOISE.test(text) &&
    !/<[^>]+>/u.test(text) && text === scrubPiiKeepingTaxIds(text);
}

export function publicEvidenceSourceUrl(rawUrl: string): string | undefined {
  const url = URL.parse(rawUrl);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || isPersonProfileUrl(url.href)) return undefined;
  let path = url.pathname;
  try {
    for (let depth = 0; depth < 6; depth++) {
      if (!isContactFreeText(path) || /[\p{Cc}\p{Cf}@]/u.test(path) || PERSONAL_URL.test(path)) return undefined;
      const decoded = decodeURIComponent(path);
      if (decoded === path) {
        url.search = '';
        url.hash = '';
        return url.href;
      }
      path = decoded;
    }
  } catch { /* malformed path is not evidence provenance */ }
  return undefined;
}

export function publicEvidencePageTitle(raw: string | null | undefined): string | null {
  const title = quoteText(raw ?? '');
  return title && title.length <= 300 && safeQuote(title) ? title : null;
}

function positionOf(node: Element): string {
  const path: string[] = [];
  for (let el: Element | null = node; el && el.localName !== 'html'; el = el.parentElement) {
    const index = Array.prototype.indexOf.call(el.parentElement?.children ?? [], el) + 1;
    path.unshift(index ? `${el.localName}:nth-child(${index})` : el.localName);
    if (path.length > 32) return '';
  }
  return ['html', ...path].join('>');
}

function personalElement(node: Element): boolean {
  for (let el: Element | null = node; el; el = el.parentElement) {
    const metadata = ['id', 'class', 'itemprop', 'itemtype', 'rel'].map(attr => el?.getAttribute(attr) ?? '').join(' ');
    if (PERSONAL.test(metadata) || /(?:[\s/:]|^)Person(?:\s|$)/u.test(metadata)) return true;
  }
  return false;
}

function isShortProductModelLine(
  text: string,
  node: Element,
  named: string | null,
  productPage: boolean,
): boolean {
  if (text.length < 2 || text.length > 24 || SHORT_UI_NOISE.test(text) || LEGAL.test(text)) return false;
  if (named === 'sku' || named === 'model') return true;
  if (ALNUM_MODEL_LINE.test(text) && !/^(?:(?:19|20)\d{2}|(?:ip|ik)\d{2}[a-z]?|(?:ac|dc)\d+[va])$/iu.test(text.replace(/[- ]+/gu, ''))) {
    return true;
  }
  return productPage && /^h[1-4]$/iu.test(node.localName) && UPPER_SERIES_HEADING.test(text);
}

/** Extract only from the DOM of a response already admitted by the caller. */
export function extractPageEvidenceBlocks(
  document: Document, canonicalUrl: string, capturedAt: string,
): PageEvidence {
  const result = { blocks: [] as PageEvidenceBlock[], omitted: { ...EMPTY_COUNTS }, body: '' };
  const sourceUrl = publicEvidenceSourceUrl(canonicalUrl);
  if (!sourceUrl) return result;
  const url = new URL(sourceUrl);
  const decodedPath = decodeURIComponent(url.pathname);
  const lang = document.documentElement?.getAttribute('lang') ?? '';
  const language = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/iu.test(lang) ? lang : null;
  const seen = new Set<string>();
  const counts = { ...EMPTY_COUNTS };
  const add = (kind: PageEvidenceKind, text: string, locator: string) => {
    if (!locator) {
      result.omitted[kind]++;
      return;
    }
    const key = `${kind}:\0${text.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (text.length > 360 || counts[kind] >= LIMITS[kind] * 4) {
      result.omitted[kind]++;
      return;
    }
    const sourceHash = digest(text);
    result.blocks.push({
      id: digest(JSON.stringify([kind, sourceUrl, locator, sourceHash])),
      kind, text, sourceUrl, locator, sourceHash, language, capturedAt,
    });
    counts[kind]++;
  };

  const body = new Set<string>();
  let bodyChars = 0;
  const productPage = PRODUCT_PAGE.test(decodedPath);
  for (const node of Array.from(document.querySelectorAll(CONTENT)).slice(0, 5_000)) {
    const childBlocks = node.matches(SEMANTIC_CONTENT) ? SEMANTIC_CONTENT : CONTENT;
    if (node.querySelector(childBlocks) || node.closest(IGNORE) || personalElement(node) ||
        node.querySelector('a[href^="mailto:" i],a[href^="tel:" i],[itemtype$="/Person"]')) continue;
    const raw = quoteText(node.textContent ?? '');
    const footerOrHeader = node.closest('footer,header,[role="contentinfo"]') !== null;
    const named = node.getAttribute('itemprop');
    const shortModelRaw = !footerOrHeader && isShortProductModelLine(raw, node, named, productPage);
    if ((raw.length < 8 && !shortModelRaw) || raw.length > 4_000 || CONTACT.test(raw) ||
        node.closest('address,[itemprop="contactPoint"]')) continue;
    const textUnits = raw.length <= 230 ? [raw] : Array.from(sentences.segment(raw), unit => unit.segment.trim());
    for (const text of textUnits) {
      const shortModel = !footerOrHeader && isShortProductModelLine(text, node, named, productPage);
      if ((text.length < 8 && !shortModel) || !safeQuote(text)) continue;
      const product = !footerOrHeader && (shortModel || PRODUCT.test(text) || named === 'sku' || named === 'model' ||
        (productPage && /^h[1-4]$/iu.test(node.localName)));
      const distribution = !footerOrHeader && DISTRIBUTION.test(text);
      const legal = LEGAL.test(text);
      if (product || distribution || legal) {
        const locator = positionOf(node);
        if (product) add('product', text, locator);
        if (distribution) add('distribution', text, locator);
        if (legal) add('legal', text, locator);
      } else if (!footerOrHeader && text.length >= 35 && text.length <= 360 &&
          bodyChars + text.length <= 420 && !body.has(text)) {
        body.add(text);
        bodyChars += text.length + 1;
      }
    }
  }
  result.body = [...body].join('\n');

  for (const node of Array.from(document.querySelectorAll('a[href^="mailto:" i], form')).slice(0, 120)) {
    if (node.closest(IGNORE) || personalElement(node)) continue;
    const label = quoteText(node.textContent ?? '');
    if (PERSONAL_TEXT.test(label)) continue;
    if (node.localName === 'form') {
      if (!CONTACT.test(label) || !node.querySelector('textarea')) continue;
      const action = URL.parse(node.getAttribute('action') || canonicalUrl, canonicalUrl);
      if (action && isCompanyWebsitePageUrl(action.href, url.hostname)) add('contact', 'Company inquiry form', positionOf(node));
      continue;
    }
    const email = node.getAttribute('href')?.slice(7).trim().toLowerCase() ?? '';
    if (!/^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/u.test(email)) continue;
    const domain = email.split('@')[1];
    if (!domain || !isCompanyWebsitePageUrl(`https://${domain}/`, url.hostname)) continue;
    const { emailType } = classifyContactEmail(email);
    if (emailType !== 'personal' && emailType !== 'other') add('contact', 'Company role mailbox', positionOf(node));
  }

  const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]')).slice(0, 16);
  for (const script of scripts) {
    const raw = script.textContent ?? '';
    if (raw.length > 128_000) continue;
    let json: unknown;
    try { json = JSON.parse(raw); } catch { continue; }
    const selector = positionOf(script);

    const walk = (data: unknown, pointer: string, depth: number): void => {
      if (depth > 5 || !data || typeof data !== 'object') return;
      if (Array.isArray(data)) {
        data.slice(0, 40).forEach((item, index) => walk(item, `${pointer}/${index}`, depth + 1));
        return;
      }
      const fields = data as Record<string, unknown>;
      const types = [fields['@type']].flat().filter((type): type is string => typeof type === 'string');
      if (types.some(type => /(?:^|[/:])Person$/iu.test(type))) return;
      const kind = types.some(type => /(?:^|[/:])Product$/u.test(type)) ? 'product' :
        types.some(type => /(?:^|[/:])(?:Organization|Corporation|LocalBusiness)$/u.test(type)) ? 'legal' : undefined;
      if (kind) {
        for (const key of kind === 'product' ? ['name', 'model', 'sku'] : ['legalName', 'vatID', 'taxID']) {
          if (typeof fields[key] !== 'string') continue;
          const text = quoteText(fields[key] as string);
          if (text.length >= 3 && safeQuote(text)) add(kind, text, selector && `${selector}#${pointer}/${key}`);
        }
      }
      walk(fields['@graph'], `${pointer}/@graph`, depth + 1);
    };
    walk(json, '', 0);
  }
  const ranked = [...result.blocks].sort((a, b) => evidencePriority(b) - evidencePriority(a));
  const kept = { ...EMPTY_COUNTS };
  result.blocks = ranked.filter(block => {
    if (kept[block.kind] < LIMITS[block.kind]) {
      kept[block.kind]++;
      return true;
    }
    result.omitted[block.kind]++;
    return false;
  });
  return result;
}

function evidencePriority(block: PageEvidenceBlock): number {
  if (block.kind === 'product') return SPECIFIC_PRODUCT.test(block.text) || ALNUM_MODEL_LINE.test(block.text) ? 1 : 0;
  return block.kind === 'distribution' && NEGATION.test(block.text) ? 1 : 0;
}

export function evidenceFromAdmittedHtml(html: string, url: string, capturedAt: string): PageEvidence {
  const { document } = parseHTML(html);
  return extractPageEvidenceBlocks(document as unknown as Document, url, capturedAt);
}

/** The URL is repeated only on source changes. Each category gets its own byte budget. */
export function formatPageEvidence(evidence: PageEvidence, maxCharsPerKind: number, includeBody = false): string {
  const sections: string[] = [];
  for (const kind of PAGE_EVIDENCE_KINDS) {
    const lines: string[] = [];
    let lastSource: string | undefined;
    let chars = 0;
    let omitted = evidence.omitted[kind];
    for (const block of evidence.blocks) {
      if (block.kind !== kind) continue;
      const shownUrl = publicEvidenceSourceUrl(block.sourceUrl);
      if (!shownUrl) {
        omitted++;
        continue;
      }
      const [selector, jsonPointer] = block.locator.split('#', 2);
      const path = selector?.match(/(?<=:nth-child\()\d+(?=\))/gu)?.join('.') ?? '';
      const position = jsonPointer ? `${path}#${jsonPointer}` : path;
      if (!position) continue;
      const line = `[${position}] ${block.text}`;
      const heading = lastSource === shownUrl ? '' : `Source: ${shownUrl}\n`;
      if (chars + heading.length + line.length + 1 > maxCharsPerKind) {
        omitted++;
        continue;
      }
      lines.push(heading + line);
      chars += heading.length + line.length + 1;
      lastSource = shownUrl;
    }
    if (lines.length) sections.push(`## ${kind}\n${lines.join('\n')}${omitted ? `\nOmitted: ${omitted}` : ''}`);
  }
  if (includeBody && evidence.body) sections.push(`## Page context\n${evidence.body}`);
  return sections.join('\n\n');
}
