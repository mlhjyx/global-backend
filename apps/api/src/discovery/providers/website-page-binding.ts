import { createHash } from 'node:crypto';
import { findPhoneNumbersInText } from 'libphonenumber-js/max';
import { normalizePhoneCountryHint } from '../company-channel-phone-guard';
import { parseHTML } from 'linkedom';
import { chunkPageHtml } from '../page-person-contact-chunker';
import { normEvalName } from '../page-person-contact-verifier';
import { isCompanyWebsitePageUrl } from '../impressum/find-legal-pages';
import { parseSourcePublishedAt, safeNonSocialSourceUrl } from '../contact-provenance';
import { websiteObservationDigest } from '../website-observation';
import type { ProviderContactRecord } from '../provider-contract';
import { isThirdPartyCompanyAttribution } from './contact-quality-filter';
import { buildSameCardEmailMatcher, restoreCardEmails } from './website-person-card-evidence';
import { emailMatchesPersonV3, isCompanyFunctionalMailbox, type WebsitePageInput } from './website-personal-email';
import { companyEmailDomain } from './website-mailbox';

type Person = Pick<
  ProviderContactRecord,
  | 'fullName'
  | 'title'
  | 'roleStatus'
  | 'affiliationStatus'
  | 'email'
  | 'additionalEmails'
  | 'emailSourcePage'
  | 'phone'
  | 'phoneType'
  | 'phoneExt'
  | 'phoneAlsoCompanyHotline'
  | 'additionalPhones'
  | 'whatsapp'
  | 'whatsappAlsoCompanyHotline'
  | 'linkedin'
  | 'xing'
  | 'additionalPoints'
  | 'isTargetRole'
  | 'department'
  | 'seniority'
  | 'buyingRole'
  | 'sourcePublishedAt'
  | 'pageBinding'
>;
type Block = { id: string; text: string };
const historical =
  /\b(?:former(?:ly)?|previously|ex[- ](?:ceo|director|manager)|retired|resigned|left the company|ehemalig\w*|ausgeschieden)\b|前任|离任|卸任/iu;
const announcement =
  /\b(?:appoint(?:ed|ment|s)?|joins?|joined|welcomes?|named as|new (?:[\w-]+ ){0,3}(?:manager|director|ceo))\b/iu;
const fold = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const contains = (text: string, value: string) =>
  Boolean(value) && (' ' + text + ' ').includes(' ' + value + ' ');

/** Reuse the verifier's own blocks, never the adjacent heading/context supplied to the model. */
export function bindWebsitePeople<T extends Person>(
  page: WebsitePageInput,
  people: readonly T[],
  company: { domain: string; name?: string; country?: string },
  verifiedOrigins?: readonly string[],
  statutory = false,
  addresses: readonly string[] = [],
): T[] {
  if (!people.length || !isCompanyWebsitePageUrl(page.url, company.domain, verifiedOrigins)) return [];
  const html = page.html ?? '';
  const digest = createHash('sha256')
    .update(html || page.text)
    .digest('hex');
  const names = [...new Set(people.map((p) => normEvalName(p.fullName)).filter(Boolean))];
  const matcher = buildSameCardEmailMatcher({
    pages: [page],
    company,
    people: names.map((name) => ({
      fullName: people.find((p) => normEvalName(p.fullName) === name)!.fullName,
      sourcePage: page.url,
      fromModelVerified: true,
    })),
  });
  const byOwner = new Map<string, string[]>();
  for (const email of addresses) {
    const owner = matcher.match(email, page.url);
    if (!owner) continue;
    const name = normEvalName(owner.fullName);
    const group = byOwner.get(name) ?? [];
    group.push(email);
    byOwner.set(name, group);
  }
  const blocks: Block[] = [];
  let published: string | undefined;
  let news = false;
  if (html) {
    try {
      const doc = parseHTML(html.slice(0, 3_000_000)).document;
      const dom = doc as unknown as Document;
      restoreCardEmails(dom, html);
      doc.querySelectorAll('script,style,template,noscript,svg').forEach((el) => el.remove());
      const date =
        doc
          .querySelector('meta[property="article:published_time"],meta[itemprop="datePublished"]')
          ?.getAttribute('content') ?? doc.querySelector('article time[datetime]')?.getAttribute('datetime');
      published = parseSourcePublishedAt(date)?.toISOString();
      news =
        !!doc.querySelector('[itemtype$="NewsArticle"]') ||
        /\/(news|press|blog|aktuelles|presse)\//iu.test(page.url);
      const chunks = chunkPageHtml({
        pageId: 'page',
        pageUrl: page.url,
        html,
        companyDomain: company.domain,
      });
      for (const b of chunks.atomicBlocks) {
        if (!b.isDocumentFooter && b.verbatimText.length <= 1200 && (b.nameElementTexts?.length ?? 0) <= 1)
          blocks.push({ id: b.blockId, text: b.verbatimText });
      }
      // The channel chunker can omit an appointment or a staff card without any channels.
      let index = 0;
      for (const el of doc.querySelectorAll('article,tr,li,section,div,p,address')) {
        if (++index > 12000) break;
        if (
          el.children.length > 24 ||
          el.querySelector('article,tr,nav,footer,blockquote') ||
          el.closest('nav,footer,script,template,blockquote')
        )
          continue;
        const links = Array.from(el.querySelectorAll('a[href]'), (a) => a.getAttribute('href')).join(' ');
        const text = [Array.from(el.childNodes, (n) => n.textContent).join(' '), links].join(' ').trim();
        if (text && text.length <= 900) blocks.push({ id: 'element-' + index, text });
      }
    } catch {
      /* No proof from a partial parse. */
    }
  }
  const indexed = blocks.map((b) => {
    const prose = b.text.replace(/(?:https?:\/\/|mailto:)\S+|\S+@\S+/giu, ' ');
    return { ...b, normalized: fold(prose), nameText: normEvalName(prose) };
  });
  const visible = normEvalName(page.text.replace(/\S+@\S+/gu, ' '));
  return people.flatMap((p) => {
    const key = normEvalName(p.fullName);
    if (!key || (!statutory && !contains(visible, key) && !indexed.some((b) => contains(b.nameText, key))))
      return [];
    const own = indexed.filter(
      (b) => contains(b.nameText, key) && !names.some((n) => n !== key && contains(b.nameText, n)),
    );
    const title = fold(p.title ?? '');
    const role = own
      .filter((b) => contains(b.normalized, title))
      .sort((a, b) => a.text.length - b.text.length);
    const evidence = role[0] ?? own[0];
    const past =
      historical.test(p.title ?? '') ||
      role.some((b) => historical.test(b.text)) ||
      announcement.test(fold(page.url)) ||
      (news && !!published) ||
      own.some(
        (b) =>
          /\b(?:appointed|named as)\b/iu.test(b.text) && (!!published || /\b(?:19|20)\d{2}\b/u.test(b.text)),
      );
    const foreign =
      /^(?:ir|investors?)\./iu.test(new URL(page.url).hostname) ||
      own.some(
        (b) =>
          /\b(?:group of companies|[a-z]+ group\b|across (?:the |our )?group|represented by|vertreten durch|subsidiar(?:y|ies) of)\b/iu.test(
            b.text,
          ) || isThirdPartyCompanyAttribution({ title: p.title, evidence: b.text }, company),
      );
    const supported = statutory || (role.length > 0 && !foreign && p.roleStatus === 'CONFIRMED');
    const current = supported && !past && !news && !!p.title;
    const affiliationStatus = past ? 'FORMER_SUSPECTED' : current ? 'CURRENT' : 'PENDING_VERIFY';
    const unsupported = !statutory && !past && !role.length && p.roleStatus === 'CONFIRMED';
    const roleStatus =
      !p.title || unsupported ? 'UNKNOWN_NEEDS_ENRICH' : current ? 'CONFIRMED' : 'CONTEXT_INFERRED';
    const rejected: string[] = [];
    const points: Record<string, string> = {};
    const accept = (label: string, value?: string, hotline = false, ext?: string) => {
      if (!value) return false;
      const digits = value.replace(/\D/gu, '');
      const block =
        current &&
        role.find((b) => {
          if (label.startsWith('email')) {
            return (
              (!p.emailSourcePage || p.emailSourcePage === page.url) &&
              companyEmailDomain(value, company.domain) &&
              (normEvalName(matcher.match(value, page.url)?.fullName ?? '') === key ||
                (b.text.startsWith('[JSON-LD Person]') &&
                  !isCompanyFunctionalMailbox(value, company.domain, company.name) &&
                  emailMatchesPersonV3(value, p.fullName, company.name, company.domain) &&
                  indexed.filter(other => other.text.startsWith('[JSON-LD Person]') &&
                    other.text.toLowerCase().includes(value.toLowerCase())).length === 1)) &&
              b.text
                .toLowerCase()
                .split(/[\s<>"':;,?()[\]]+/u)
                .includes(value.toLowerCase())
            );
          }
          if (label.startsWith('phone') || (label === 'whatsapp' && digits.length >= 7)) {
            if (hotline && !ext) return false;
            const hint = normalizePhoneCountryHint(company.country);
            return findPhoneNumbersInText(b.text, hint ?? undefined).some(
              ({ number }) => number.number === value && (number.ext ?? '') === (ext ?? ''),
            );
          }
          return !hotline && b.text.split(/[\s<>"'()[\]]+/u).includes(value);
        });
      if (block) points[label] = block.id;
      else rejected.push(label);
      return !!block;
    };
    const owned = byOwner.get(key);
    const proposed = owned?.length === 1 ? owned[0] : p.email;
    const email = accept('email', proposed) ? proposed : undefined;
    const phone = accept('phone', p.phone, p.phoneAlsoCompanyHotline, p.phoneExt) ? p.phone : undefined;
    const result: T = {
      ...p,
      title: unsupported ? undefined : p.title,
      affiliationStatus,
      roleStatus,
      email,
      emailSourcePage: email ? page.url : undefined,
      additionalEmails: p.additionalEmails?.filter((v, i) => accept('email' + i, v)),
      phone,
      phoneExt: phone ? p.phoneExt : undefined,
      additionalPhones: p.additionalPhones?.filter((v, i) =>
        accept('phone' + i, v.value, v.alsoCompanyHotline, v.phoneExt),
      ),
      whatsapp: accept('whatsapp', p.whatsapp, p.whatsappAlsoCompanyHotline) ? p.whatsapp : undefined,
      linkedin: accept('linkedin', p.linkedin) ? p.linkedin : undefined,
      xing: accept('xing', p.xing) ? p.xing : undefined,
      additionalPoints: p.additionalPoints?.filter((v, i) =>
        accept(v.type + i, v.value, v.alsoCompanyHotline),
      ),
      ...(!current
        ? { isTargetRole: false, department: undefined, seniority: undefined, buyingRole: undefined }
        : {}),
      ...(published ? { sourcePublishedAt: published } : {}),
      pageBinding: {
        digest,
        claimedTitle: p.title,
        pending: rejected.length
          ? {
              email: rejected.includes('email') ? proposed : undefined,
              additionalEmails: p.additionalEmails?.filter((_, i) => rejected.includes('email' + i)),
              social: ['linkedin', 'xing'].filter((k) => rejected.includes(k)),
            }
          : undefined,
        block: statutory ? 'statutory' : evidence?.id,
        points,
        rejected,
        status: affiliationStatus,
        reason: past ? 'historical' : foreign ? 'other_employer' : current ? 'same_block' : 'unconfirmed',
      },
    };
    result.pageBinding!.observationDigest = websiteObservationDigest(result);
    return [result];
  });
}

/** Keep published numbers even when the verified page output cannot prove a current owner. */
export function retainUnassignedNumbers(
  published: import('../company-contact-number').PublishedNumberWriteInput[],
  cards: readonly import('../shared-contact-channel-extractor').StructuredPersonCard[],
  people: readonly Person[],
  url: string,
  sourceType: import('../number-attribution').NumberSourceType,
): void {
  const sourceUrl = safeNonSocialSourceUrl(url);
  if (!sourceUrl) return;
  const retained = new Set(
    people
      .flatMap((p) => [
        ['phone', p.phone, p.phoneExt],
        ['whatsapp', p.whatsapp],
        ...(p.additionalPhones ?? []).map((a) => ['phone', a.value, a.phoneExt]),
      ])
      .map(([kind, value, ext]) => JSON.stringify([kind, value, ext])),
  );
  for (const card of cards) {
    const add = (
      channel: 'phone' | 'whatsapp',
      value?: string,
      phoneExt?: string,
      hotline?: boolean,
      phoneType?: Person['phoneType'],
    ) => {
      if (
        !value ||
        retained.has(JSON.stringify([channel, value, phoneExt])) ||
        published.some((p) => p.channel === channel && p.value === value && p.phoneExt === phoneExt)
      )
        return;
      published.push({
        channel,
        value,
        phoneExt,
        sourceType,
        sourceUrl,
        ...(channel === 'phone' ? { phoneType: phoneType ?? 'unknown' } : {}),
        attributionScope: hotline ? 'COMPANY_HOTLINE' : 'UNVERIFIED',
        unassignedReason: hotline ? undefined : 'model_unclear',
        labelStatus: 'no_label_on_page',
        pageLocation: 'person_card',
        attributionMethod: 'model_unclear_quarantine',
        credibilityTier: 'LOW',
        confidence: 40,
      });
    };
    add('phone', card.phone, card.phoneExt, card.phoneAlsoCompanyHotline, card.phoneType);
    add('whatsapp', card.whatsapp, undefined, card.whatsappAlsoCompanyHotline);
    for (const a of card.additionalPhones ?? [])
      add('phone', a.value, a.phoneExt, a.alsoCompanyHotline, a.phoneType);
  }
}
