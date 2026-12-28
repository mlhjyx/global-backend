import { parseHTML } from 'linkedom';
import { classifyContactEmail } from '../contact-classifier';
import { safeNonSocialSourceUrl } from '../contact-provenance';
import { isStatutoryDisclosurePageUrl } from '../impressum/find-legal-pages';
import { normEvalName } from '../page-person-contact-verifier';
import type { ContactAvatarCandidate, ProviderContactRecord } from '../provider-contract';
import { isStableSafeHttpsUrl } from '../raw-source-provider-normalizer';
import { isValidCanonicalOrigin } from '../web-origin/web-origin-contract';
import { isPlaceholderContact } from './contact-quality-filter';
import {
  canonicalizeSocialUrlForLookup,
  collectEmailsInSubtree,
  containsWholePhraseTokens,
  extractElementTextWithLines,
  foldWords,
  isMultiCardParentContainer,
  isNewsPageUrl,
  textLooksLikeUnindexedPersonName,
} from './website-page-snapshot';

type Person = Pick<ProviderContactRecord,
  'fullName' | 'title' | 'email' | 'additionalEmails' | 'linkedin' | 'sourcePage' |
  'identityReview' | 'affiliationStatus' | 'pageBinding' | 'avatarCandidate'>;

const MAX_HTML = 3_000_000;
const MAX_IMAGES = 400;
const MAX_CARD_TEXT = 1_800;
const CARD = 'a[href],dl,article,li,tr,[itemtype$="/Person"],.team-member,.team-item,.employee,.person,.staff-member,.card';
const UPPERCASE_NAME = /^\p{Lu}[\p{Lu}\p{M}'’-]* (?:\p{Lu}[\p{Lu}\p{M}'’-]* ?){1,4}$/u;
const EXCLUDED = 'header,footer,nav,aside,template,noscript,script,style,svg,[hidden],[aria-hidden="true"],[role="contentinfo"]';
const LABELS = 'h1,h2,h3,h4,h5,h6,figcaption,strong,b,dt,[itemprop="name"],.name,.team-name,.team-member-name';
const NON_PERSON = /(?:^|[\W_])(?:default|placeholder|anonymous|unknown|blank|ghost|dummy|no[-_ ]?(?:image|photo|avatar)|silhouette|gravatar|spacer|tracking|pixel|icon|logo|banner|cover|group|team[-_ ]?(?:photo|picture|image)|teamfoto|gruppenfoto|équipe|landscape|office|factory|building|storefront|product|gallery|flag|sprite|watermark|background|stock|合照|合影|团队照)(?:$|[\W_])/iu;

// Only select a locator here. The caller must separately authorize, fetch and
// inspect the bytes before allowing display. Never follow a foreign <base>.
function imageUrl(el: Element, page: URL): URL | undefined {
  for (const attr of ['width', 'height']) {
    const value = Number.parseInt(el.getAttribute(attr) ?? '', 10);
    if (value > 0 && value < 48 && !el.hasAttribute('data-srcset') && !el.hasAttribute('data-src')) return;
  }
  const sources = [...(el.parentElement?.localName === 'picture'
    ? Array.from(el.parentElement.querySelectorAll('source')) : []), el];
  let raw: string | undefined;
  for (const src of sources) {
    // Prefer a declared thumbnail over a lazy 20px preview or a multi-MB original.
    const set = src.getAttribute('data-srcset') || src.getAttribute('srcset');
    if (!set || set.length > 8_192 || /data:/iu.test(set)) continue;
    const options = set.split(',').flatMap((item) => {
      const match = /^(\S+)\s+(\d{1,5})(w|x)$/iu.exec(item.trim());
      if (!match) return [];
      const width = Number(match[2]) * (match[3] === 'x' ? 200 : 1);
      return width >= 128 ? [{ raw: match[1]!, width }] : [];
    });
    raw = options.sort((a, b) => a.width - b.width)[0]?.raw;
    if (raw) break;
  }
  raw ||= el.getAttribute('data-src') || el.getAttribute('data-lazy-src') ||
    el.getAttribute('data-original') || el.getAttribute('src') || undefined;
  if (!raw || raw.length > 2048 || /[\s\\#\p{Cc}]/u.test(raw)) return;
  const url = URL.parse(raw, page);
  if (!url || url.origin !== page.origin || url.username || url.password || url.href.length > 2048) return;
  if (!/\.(?:avif|png|webp|jpe?g)$/iu.test(url.pathname)) return;
  if (!isStableSafeHttpsUrl(url.origin + url.pathname)) return;
  for (const [key, value] of url.searchParams) {
    if (!/^(?:width|height|w|h|q|v)$/u.test(key) || !/^\d{1,14}$/u.test(value)) return;
  }
  return url;
}

function personalChannel(card: Element, text: string, person: Person): boolean | undefined {
  const emails = [person.email, ...(person.additionalEmails ?? [])]
    .filter((v): v is string => !!v && classifyContactEmail(v).emailType === 'personal')
    .map(v => v.toLowerCase());
  const profile = person.linkedin && canonicalizeSocialUrlForLookup(person.linkedin);
  let matched = false;
  if (emails.length) {
    for (const addr of collectEmailsInSubtree(card, text)) {
      if (emails.includes(addr)) matched = true;
      else if (classifyContactEmail(addr).emailType === 'personal') return undefined;
    }
  }
  for (const a of card.querySelectorAll('a[href]')) {
    const href = (a.getAttribute('href') ?? '').trim();
    if (profile && /^https:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/(?:in|pub)\//iu.test(href)) {
      if (canonicalizeSocialUrlForLookup(href) !== profile) return undefined;
      matched = true;
    }
  }
  return matched;
}

function ownership(
  image: Element, url: URL, people: ReadonlyMap<string, Person | null>,
): { person: Person; evidence: ContactAvatarCandidate['evidence'] } | undefined {
  if (image.closest(EXCLUDED)) return;
  for (let node: Element | null = image; node; node = node.parentElement) {
    if (/(?:display\s*:\s*none|visibility\s*:\s*hidden)/iu.test(node.getAttribute('style') ?? '')) return;
  }
  const basename = decodeURIComponent(url.pathname.split('/').pop()!);
  const alt = image.getAttribute('alt') ?? '';
  if (NON_PERSON.test(basename) || NON_PERSON.test(alt) || /(?:\s(?:and|und|et|y|&)\s|[、，])/iu.test(alt)) return;
  let card = image.parentElement;
  for (let depth = 0; card && depth < 7; depth++, card = card.parentElement) {
    if (/^(?:html|body|main)$/u.test(card.localName)) break;
    if (Array.from(card.querySelectorAll('img')).some(other =>
      other !== image && !/\.svg(?:[?#]|$)/iu.test(other.getAttribute('src') ?? '') &&
      !/^(?:[1-9]|[1-3]\d|4[0-7])$/u.test(other.getAttribute('width') ?? ''))) return;
    const { text, lines } = extractElementTextWithLines(card, MAX_CARD_TEXT + 1);
    if (text.length > MAX_CARD_TEXT) return;
    const norm = normEvalName(text);
    const matches = [...people.keys()].filter(name => containsWholePhraseTokens(norm, name));
    if (matches.length === 0) {
      // Only cross empty image wrappers. Any text could describe someone
      // omitted by the extraction/filter, even in an unrecognised card type.
      if (text || card.matches(CARD)) return;
      continue;
    }
    if (matches.length !== 1 || isMultiCardParentContainer(card)) return;
    const name = matches[0]!;
    const person = people.get(name);
    if (!person) return;
    // A photo outside a nested person card cannot borrow that card's label
    // or channels. Contact links inside a genuine card are still usable.
    for (const nested of card.querySelectorAll(CARD)) {
      if (nested.contains(image)) continue;
      if (nested.localName === 'a' && !nested.querySelector(LABELS)) {
        const href = nested.getAttribute('href')?.trim() ?? '';
        if (/^(?:mailto:|tel:|https:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/(?:in|pub)\/)/iu.test(href) ||
            !containsWholePhraseTokens(normEvalName(nested.textContent ?? ''), name)) continue;
      }
      if (extractElementTextWithLines(nested, MAX_CARD_TEXT + 1).text) return;
    }
    const altName = normEvalName(alt);
    const filenameName = normEvalName(basename.replace(/(?:-\d+x\d+)?\.[a-z]+$/iu, ''));
    const named = altName === name || filenameName === name;
    // A generic layout provides no boundary for an unnamed photo. A channel
    // in that layout establishes a person's identity, but cannot identify pixels.
    if (!card.matches(CARD) && !named) return;
    const title = foldWords(person.title ?? '');
    const labels = Array.from(card.querySelectorAll(LABELS), l => (l.textContent ?? '').trim());
    // Unexplained heading or name labels can be a second person, including
    // names written in scripts without letter case or word separators.
    if (labels.some(label => normEvalName(label) !== name && foldWords(label) !== title)) return;
    if (lines.some(l => !containsWholePhraseTokens(normEvalName(l), name) &&
      foldWords(l) !== title && (textLooksLikeUnindexedPersonName(l) || UPPERCASE_NAME.test(l.trim())))) return;
    const channel = personalChannel(card, text, person);
    if (channel === undefined || (!name.includes(' ') && !channel && !named)) return;
    if (altName !== name && (textLooksLikeUnindexedPersonName(alt) || UPPERCASE_NAME.test(alt.trim()))) return;
    if (!channel && !named && !(title && containsWholePhraseTokens(foldWords(text), title))) return;
    if (!labels.some(l => normEvalName(l) === name) &&
        !lines.some(line => normEvalName(line) === name)) return;
    return { person, evidence: channel ? 'personal_channel' : named ? 'named_image' : 'same_card' };
  }
  return;
}

/** Pure in-memory enrichment of bound records. No change to identity, channels,
 * priority, or contact observation digests. Never writes a displayable URL. */
export function attachWebsiteAvatarCandidates(
  html: string, pageUrl: string, contacts: Person[], excludedNames: readonly string[] = [],
): void {
  if (!contacts.length || contacts.length > 300 || !html || html.length > MAX_HTML || !/<img\b/iu.test(html)) return;
  try {
    const page = URL.parse(pageUrl);
    if (!page || !isValidCanonicalOrigin(page.origin) || isNewsPageUrl(pageUrl) || isStatutoryDisclosurePageUrl(pageUrl) ||
        !safeNonSocialSourceUrl(pageUrl) || !isStableSafeHttpsUrl(pageUrl)) return;
    const people = new Map<string, Person | null>();
    for (const other of excludedNames) {
      const key = normEvalName(other);
      if (key) people.set(key, null);
    }
    for (const c of contacts) {
      const name = normEvalName(c.fullName);
      if (!name) continue;
      const unsafe = people.has(name) || c.identityReview === 'PENDING' || isPlaceholderContact(c) ||
        (c.sourcePage && c.sourcePage !== pageUrl) || (c.affiliationStatus && c.affiliationStatus !== 'CURRENT') ||
        (c.pageBinding && c.pageBinding.status !== 'CURRENT');
      people.set(name, unsafe ? null : c);
    }

    const doc = parseHTML(html).document as unknown as Document;
    if (doc.querySelector('base[href]')) return;
    const images = doc.querySelectorAll('img');
    if (images.length > MAX_IMAGES) return;
    const owners = new Map<string, Person | null>();
    const found = new Map<Person, { key: string; candidate: ContactAvatarCandidate } | null>();
    for (const image of images) {
      const url = imageUrl(image, page);
      if (!url) continue;
      // Index the whole page, including images of staff omitted by the upstream
      // model. The same person in mobile + desktop markup is a valid repeat.
      const key = decodeURIComponent(url.pathname).replace(/-\d+x\d+(?=\.)/iu, '');
      const hit = ownership(image, url, people);
      if (!hit || (owners.has(key) && owners.get(key) !== hit.person)) {
        owners.set(key, null);
        continue;
      }
      owners.set(key, hit.person);
      const previous = found.get(hit.person);
      if (previous === null || (previous && previous.key !== key)) {
        found.set(hit.person, null);
        continue;
      }
      if (previous && (previous.candidate.evidence === 'personal_channel' || hit.evidence === 'same_card')) continue;
      found.set(hit.person, { key, candidate: {
        source: 'website', imageUrl: url.href, pageUrl, evidence: hit.evidence,
      } });
    }
    for (const [person, hit] of found) {
      if (!hit || person.avatarCandidate || owners.get(hit.key) !== person) continue;
      // Keep URLs out of ordinary JSON, log inspection and event payloads.
      person.avatarCandidate = Object.freeze(Object.defineProperty(hit.candidate, 'imageUrl', { enumerable: false }));
    }
  } catch {
    // Malformed or unsupported markup must never reject normal contact discovery.
  }
}
