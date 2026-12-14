import { Resolver } from 'node:dns/promises';
import { isBusinessRoleMailbox, isRecruitmentMailbox } from '../contact-classifier';
import { cleanEmail } from '../../acquisition/clean';
import { extractPublicContacts } from '../../adapters/contact-extractor';
import { stripHtml } from '../../adapters/html-visible-text';
import { applyLearnedPattern, inferEmailPattern, type KnownEmailSample } from '../email-format-learning';
import { isCompanyWebsitePageUrl } from '../impressum/find-legal-pages';
import {
  decodeObfuscatedEmails,
  extractCfEmails,
  extractDeobfuscatedEmailsFromHtml,
} from '../email-deobfuscation';
import { MAX_HTML_SCAN_CHARS } from '../email-deobfuscation-primitives';
import { contactImageOcrEnabled } from '../contact-image-ocr/config';
import { extractInlineSvgContactsFromHtml } from '../contact-image-ocr/svg-text';
import { canonicalizeSuppressionValue } from '../suppression-value';
import { prepareWebsitePage } from './website-page-snapshot';
import { emailMatchesPersonV3, emailMatchesPersonV5 } from './website-personal-email';

export function companyEmailDomain(email: string, companyDomain: string): string | null {
  const host = canonicalizeSuppressionValue('domain', email.split('@')[1] ?? '');
  const company = canonicalizeSuppressionValue('domain', companyDomain);
  return host && company && (host === company || host.endsWith(`.${company}`)) ? host : null;
}

/**
 * Read explicit mailto links (including entity/percent-encoded mailto) and locally deobfuscable
 * emails (CF, 2A client-side JS templates, 4A CSS/DOM obfuscation, 4B SPA embedded JSON scoped
 * by companyDomain/explicit contact fields), without treating arbitrary script text as evidence.
 */
export function websiteHtmlEmailLinks(html: string, companyDomain?: string): string[] {
  const bounded = html.slice(0, MAX_HTML_SCAN_CHARS);
  return extractDeobfuscatedEmailsFromHtml(bounded, {
    cap: 30,
    domain: companyDomain,
    excludeJsonLdPerson: false,
  }).flatMap(
    (value) => cleanEmail(value)?.value ?? [],
  );
}

/**
 * Extract emails directly from the single-pass prepared page snapshot (already covering
 * `a[href^="mailto:"]`, visible text, text-obfuscated emails, CF/CSS/DOM deobfuscation,
 * JSON-LD Person, and SPA embedded JSON without re-parsing the DOM).
 */
export function extractWebsiteEmailsFromHtml(
  html: string,
  url: string,
  companyDomain?: string,
  cap = 200,
): string[] {
  if (!html) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    if (out.length >= cap) return;
    const cleaned = cleanEmail(raw)?.value;
    if (!cleaned || seen.has(cleaned)) return;
    if (companyDomain && !companyEmailDomain(cleaned, companyDomain)) return;
    seen.add(cleaned);
    out.push(cleaned);
  };

  try {
    const snapshot = prepareWebsitePage(html, url, companyDomain);
    for (const email of snapshot.allEmails) {
      push(email);
    }
    if (out.length < cap) {
      for (const email of decodeObfuscatedEmails(snapshot.renderedText, Math.max(cap, 200))) {
        push(email);
      }
    }
  } catch {
    const visibleText = stripHtml(html.slice(0, MAX_HTML_SCAN_CHARS));
    for (const contact of extractPublicContacts([{ url, text: visibleText }], Math.max(cap, 200))) {
      if (contact.type === 'email') push(contact.value);
    }
    for (const email of decodeObfuscatedEmails(visibleText, Math.max(cap, 200))) {
      push(email);
    }
  }

  return out;
}

export function collectWebsitePersonalEmails(
  companyDomain: string,
  url: string,
  text: string,
  html?: string,
  verifiedOrigins?: readonly string[],
): string[] {
  if (!isCompanyWebsitePageUrl(url, companyDomain, verifiedOrigins)) return [];
  const htmlCandidates = html ? extractWebsiteEmailsFromHtml(html, url, companyDomain) : [];
  const svgEmails =
    html && contactImageOcrEnabled() ? extractInlineSvgContactsFromHtml(html, url).emails : [];
  // 有原始 HTML 时优先从 HTML DOM 与共用反混淆模块提取；markdown/纯文本仅作兜底
  // （避免当调用方把原始 HTML 同时作为 text 传入时把 <script>/属性当作正文正则扫描）。
  const includeTextFallback = Boolean(text) && (!html || text !== html);
  const textVisible = includeTextFallback
    ? extractPublicContacts([{ url, text }], 80)
        .filter((contact) => contact.type === 'email').map((contact) => contact.value)
    : [];
  const textDeobf = includeTextFallback
    ? [...extractCfEmails(text, 30), ...decodeObfuscatedEmails(text, 30)]
    : [];
  // 土耳其语的“部门名 + Birimi + 邮箱”须紧邻且部门名与账号相同。
  // 单独出现的词可能是人名，不改变全局邮箱分类。
  const departmentEmails = new Set<string>();
  if (includeTextFallback && /b[iİ]r[iİ]m[iİ]/iu.test(text)) {
    const folded = text.replace(/İ/gu, 'i').toLowerCase();
    for (const match of folded.matchAll(/(?:^|\s)([a-zçğıöşü]{4,32})\s+birimi\s*[:–-]?\s*([a-z]+@[a-z0-9.-]+)/gu)) {
      const department = match[1]!.normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/gu, 'i');
      if (match[2]!.startsWith(department + '@')) departmentEmails.add(match[2]!);
    }
  }
  return [...new Set([...htmlCandidates, ...svgEmails, ...textVisible, ...textDeobf])].flatMap((value) => {
    const email = cleanEmail(value);
    if (email && departmentEmails.has(email.value)) return [];
    return email?.kind === 'personal' && !isBusinessRoleMailbox(value) && !isRecruitmentMailbox(value) && companyEmailDomain(email.value, companyDomain)
      ? [email.value] : [];
  }).slice(0, 100);
}

export function matchWebsiteMailboxWithTier(
  fullName: string,
  emails: readonly string[],
  companyName?: string,
): { email: string; tier: 1 | 2 | 3 } | undefined {
  // B3：严格分层判定，不取并集：
  // 1) 既有 inferEmailPattern 优先，确保决策人路径原有唯一命中不因扩展规则变歧义而丢失；
  // 2) v3 整词层优先于 v5；
  // 3) 前两层均 0 命中时才进 v5。
  const patternMatches = emails.filter((email) => Boolean(inferEmailPattern([{ fullName, email }])));
  if (patternMatches.length === 1) return { email: patternMatches[0]!, tier: 1 };
  if (patternMatches.length > 1) return undefined;

  const v3Matches = emails.filter((email) => emailMatchesPersonV3(email, fullName, companyName));
  if (v3Matches.length === 1) return { email: v3Matches[0]!, tier: 2 };
  if (v3Matches.length > 1) return undefined;

  const v5Matches = emails.filter((email) => emailMatchesPersonV5(email, fullName, companyName));
  return v5Matches.length === 1 ? { email: v5Matches[0]!, tier: 3 } : undefined;
}

export function matchWebsiteMailbox(
  fullName: string,
  emails: readonly string[],
  companyName?: string,
): string | undefined {
  return matchWebsiteMailboxWithTier(fullName, emails, companyName)?.email;
}

/** A single unambiguous format for this domain, inferred only from independently named sources. */
export function inferWebsiteMailbox(
  fullName: string, domain: string, observations: readonly KnownEmailSample[],
): string | undefined {
  const samples = observations.filter(({ email }) => email.split('@')[1] === domain && !isBusinessRoleMailbox(email) && !isRecruitmentMailbox(email));
  const learned = inferEmailPattern(samples, { requireUnique: true });
  if (!learned || learned.support !== samples.length) return undefined;
  const [candidate, other] = applyLearnedPattern(learned, fullName, domain);
  if (!candidate || other || cleanEmail(candidate.email)?.kind !== 'personal' ||
      samples.some(({ email }) => email === candidate.email)) return undefined;
  return candidate.email;
}

/** Domain-only DNS check. Successful MX never establishes mailbox validity. */
export async function websiteDomainHasMx(domain: string): Promise<boolean> {
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  try {
    return (await resolver.resolveMx(domain)).some(({ exchange }) => Boolean(exchange && exchange !== '.'));
  } catch {
    return false;
  }
}
