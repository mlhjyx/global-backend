import { getDomainWithoutSuffix } from 'tldts';
import { validWebsiteImageLocator } from '../../contact-avatar/policy';
import { normalizedChannel, normalizedLinkedinForIdentity } from '../person-binding';
import { parseHTML } from 'linkedom';
import { classifyContactEmail } from '../contact-classifier';
import { safeNonSocialSourceUrl } from '../contact-provenance';
import { isStatutoryDisclosurePageUrl } from '../impressum/find-legal-pages';
import { normEvalName } from '../page-person-contact-verifier';
import type { ContactAvatarCandidate, ProviderContactRecord } from '../provider-contract';
import { isStableSafeHttpsUrl } from '../raw-source-provider-normalizer';
import { isValidCanonicalOrigin } from '../web-origin/web-origin-contract';
import { emailMatchesPersonV3 } from './website-personal-email';
import { isPlaceholderContact } from './contact-quality-filter';
import {
  collectEmailsInSubtree,
  containsWholePhraseTokens,
  extractElementTextWithLines,
  foldWords,
  isMultiCardParentContainer,
  isNewsPageUrl,
  textLooksLikeUnindexedPersonName,
} from './website-page-snapshot';

type Person = Pick<ProviderContactRecord,
  'fullName' | 'title' | 'email' | 'inferredEmail' | 'additionalEmails' | 'linkedin' | 'sourcePage' |
  'identityReview' | 'affiliationStatus' | 'pageBinding' | 'avatarCandidate'>;

const MAX_HTML = 3_000_000;
const MAX_IMAGES = 400;
const MAX_CARD_TEXT = 1_800;
const CARD = 'a[href],dl,article,li,tr,[itemtype$="/Person"],.team-member,.team-item,.employee,.person,.staff-member,.card';
const UPPERCASE_NAME = /^\p{Lu}[\p{Lu}\p{M}'’-]* (?:\p{Lu}[\p{Lu}\p{M}'’-]* ?){1,4}$/u;
const EXCLUDED = 'header,footer,nav,aside,template,noscript,script,style,svg,[hidden],[aria-hidden="true"],[role="contentinfo"]';
const QUALIFICATIONS = /^(?:保有|所持|取得|認定)?(?:資格|免許)$/u;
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
    const set = src.getAttribute('data-srcset') || src.getAttribute('srcset') || src.getAttribute('srcSet');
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
  if (!url || url.href.length > 2048 || !validWebsiteImageLocator(page, url)) return;
  if (!/\.(?:avif|png|webp|jpe?g)$/iu.test(url.pathname)) return;
  if (!isStableSafeHttpsUrl(url.origin + url.pathname)) return;
  return url;
}

type MatchedChannel = NonNullable<ContactAvatarCandidate['matchedChannel']>;
function personalChannel(card: Element, text: string, person: Person): MatchedChannel | false | undefined {
  const emails = [person.email, ...(person.additionalEmails ?? [])]
    .filter((v): v is string => !!v && classifyContactEmail(v).emailType === 'personal')
    .map(v => v.toLowerCase());
  const profile = person.linkedin && normalizedLinkedinForIdentity(person.linkedin);
  let matched: MatchedChannel | false = false;
  // The shared email extractor also reads href attributes. Exclude hidden
  // links and text before either can supply the independent identity proof.
  let visible = card;
  if (card.querySelector(EXCLUDED + ',[style]')) {
    visible = card.cloneNode(true) as Element;
    for (const child of visible.querySelectorAll(EXCLUDED + ',[style]')) {
      if (hidden(child)) child.remove();
    }
    text = extractElementTextWithLines(visible, MAX_CARD_TEXT + 1).text;
  }
  for (const addr of collectEmailsInSubtree(visible, text)) {
    if (emails.includes(addr)) matched = { type: 'email', value: addr };
    else if (classifyContactEmail(addr).emailType === 'personal') {
      // A pending or inferred address is never proof. Only a name-aligned
      // suggestion can be neutral for a separately identified portrait.
      const suggestion = person.pageBinding?.pending?.email ?? person.inferredEmail;
      if (emails.length || profile || suggestion?.toLowerCase() !== addr ||
          !emailMatchesPersonV3(addr, person.fullName)) return undefined;
    }
  }
  for (const a of card.querySelectorAll('a[href]')) {
    const href = (a.getAttribute('href') ?? '').trim();
    if (!hidden(a) && /^https:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/(?:in|pub)\//iu.test(href)) {
      if (!profile || normalizedLinkedinForIdentity(href) !== profile) return undefined;
      matched = { type: 'linkedin', value: profile };
    }
  }
  return matched;
}

// An icon's visible or screen-reader label is not a second person's
// biography. Only a single, already matched profile can use this shortcut.
function isLinkedinListAction(item: Element, channel: MatchedChannel): boolean {
  if (item.localName !== 'li' || channel.type !== 'linkedin' || item.children.length !== 1) return false;
  const link = item.firstElementChild;
  if (!link || link.localName !== 'a' || hidden(link) || link.querySelector(CARD + ',' + LABELS)) return false;
  const label = (link.textContent ?? '').trim();
  if (!/^linkedin$/iu.test(label) || (item.textContent ?? '').trim() !== label) return false;
  for (const el of [item, link]) {
    const accessible = el.getAttribute('aria-label')?.trim();
    if (accessible && !/^linkedin$/iu.test(accessible)) return false;
  }
  const href = (link.getAttribute('href') ?? '').trim().replace(/\?trk=[a-z0-9_.-]{1,128}$/iu, '');
  return normalizedChannel('linkedin', href) === channel.value;
}

// A gallery may split the photo, title and bio into separate layout columns.
// Only trust such a layout when the image names the person independently.
// Accept complete caption fields, never a substring of a longer person's name.
function siteLabel(page: URL) {
  return foldWords(getDomainWithoutSuffix(page.hostname, { allowPrivateDomains: true }) ?? '').replaceAll(' ', '');
}

function captionMatches(alt: string, name: string, title: string, page: URL): boolean {
  const label = foldWords(alt);
  if (!name || label.length > 240) return false;
  if (label === name) return true;
  if (!label.startsWith(name + ' ')) return false;
  const tail = label.slice(name.length + 1);
  if (title && tail === title) return true;
  const brand = siteLabel(page);
  if (brand.length < 4) return false;
  const employer = title && tail.startsWith(title + ' ')
    ? tail.slice(title.length + 1).replace(/^(?:at|bei|chez|for|van) /u, '') : tail;
  return employer.replaceAll(' ', '') === brand;
}

function hidden(el: Element): boolean {
  if (el.closest(EXCLUDED)) return true;
  for (let node: Element | null = el; node; node = node.parentElement) {
    if (/(?:display\s*:\s*none|visibility\s*:\s*hidden)/iu.test(node.getAttribute('style') ?? '')) return true;
  }
  return false;
}

// Descriptive prose can mention other people. Do not use that prose to
// establish ownership. A separate card, conflicting heading or channel vetoes it.
function attributedCard(card: Element, page: URL, person: Person, alt: string, linked: boolean): boolean {
  const name = foldWords(person.fullName);
  const title = foldWords(person.title ?? '');
  if (!title || !captionMatches(alt, name, title, page)) return false;
  const fields = [...card.querySelectorAll('h1,h2,h3,h4,h5,h6,figcaption,span,strong,b,dt,p,div,[itemprop="name"]')];
  if (fields.length > 200) return false;
  let hasName = false, hasTitle = false;
  const roles = new Set<Element>();
  const heading = linked && fields.some(el => el.matches(LABELS) && !hidden(el) &&
    foldWords(el.textContent ?? '') === name);
  for (const el of fields) {
    const value = foldWords(el.querySelector('br') ? extractElementTextWithLines(el, MAX_CARD_TEXT).text : el.textContent ?? '');
    if (!value || hidden(el)) continue;
    if (value === name) hasName = true;
    else if (value === title) {
      hasTitle = true;
      roles.add(el);
    } else if (el.matches(LABELS)) return false;
    else if (el.querySelector(':scope > br')) {
      // A qualification list is not a row of staff profiles.
      if (el.localName === 'p' && QUALIFICATIONS.test(el.previousElementSibling?.textContent?.trim() ?? '') &&
          !el.querySelector(':not(br)')) continue;
      for (const line of extractElementTextWithLines(el, MAX_CARD_TEXT).lines) {
        const key = foldWords(line);
        if (key && key !== name && !containsWholePhraseTokens(title, key) &&
            (textLooksLikeUnindexedPersonName(line) || UPPERCASE_NAME.test(line.trim()))) return false;
      }
    } else if (!el.children.length && !roles.has(el.parentElement!) && !containsWholePhraseTokens(title, value)) {
      // Keep short free-standing names as vetoes even outside headings.
      // Inline badges are not separate headings on a named profile with an
      // independently verified channel. Explicitly marked names remain vetoes.
      if (heading && el.localName === 'span' && !el.matches('[itemprop],.fn,[class*="name" i]')) {
        const parent = el.parentElement;
        const prose = parent?.localName === 'p' && (parent.textContent ?? '').trim().length > 48;
        const badge = /(?:^|\s)(?:badge|chip|pill|tag|rounded(?:-[a-z0-9]+)?)(?:\s|$)/iu.test(el.className);
        if (prose || badge) continue;
      }
      const field = (el.textContent ?? '').trim();
      if (field.length <= 48 && !QUALIFICATIONS.test(field) &&
          (textLooksLikeUnindexedPersonName(field) || UPPERCASE_NAME.test(field))) return false;
    }
  }
  return hasName && hasTitle;
}

// A native figure caption describes its own image. Never borrow a title from
// an adjacent biography, and require the filename to corroborate the caption.
function captionedPortrait(card: Element, person: Person, alt: string, basename: string, page: URL): boolean {
  if (card.localName !== 'figure' || card.querySelectorAll('img').length !== 1) return false;
  const captions = card.querySelectorAll('figcaption');
  const caption = captions[0];
  const name = foldWords(person.fullName);
  if (!caption || captions.length !== 1 || caption.parentElement !== card || hidden(caption) ||
      caption.querySelector(EXCLUDED) || !name || foldWords(caption.textContent ?? '') !== name ||
      foldWords(card.textContent ?? '') !== name || (alt && foldWords(alt) !== name)) return false;
  if (!name.includes(' ') && !/^[㐀-鿿]{3,}$/u.test(name)) return false;
  const stem = foldWords(basename.replace(/\.[^.]+$/u, '')
    .replace(/[._-](?:width|height|resize|fit)[_-]\d{2,5}(?:x\d{2,5})?$/iu, ''));
  // The entire leading name and every trailing component must be accounted for.
  const parts = stem.split(' ');
  const compact = name.replaceAll(' ', '');
  let prefix = '';
  while (parts.length && prefix.length < compact.length) prefix += parts.shift();
  if (prefix.replace(/\d{1,3}$/u, '') !== compact) return false;
  const brand = siteLabel(page);
  const title = foldWords(person.title ?? '');
  const suffix = (' ' + parts.join(' ') + ' ').replace(' ' + title + ' ', ' ').trim();
  return !suffix || suffix.split(' ').every(part =>
    (brand.length >= 4 && part === brand) ||
    /^(?:[0-9]+(?:x[0-9]+)?|[a-f0-9]{7,64}|(?:headshot|portrait|profile|photo|bio|small|medium|large)\d{0,3})$/u.test(part));
}

function ownership(
  image: Element, url: URL, page: URL, people: ReadonlyMap<string, Person | null>,
): { person: Person; evidence: ContactAvatarCandidate['evidence']; matchedChannel?: MatchedChannel } | undefined {
  if (hidden(image)) return;
  const basename = decodeURIComponent(url.pathname.split('/').pop()!);
  const alt = image.getAttribute('alt') ?? '';
  if (NON_PERSON.test(basename) || NON_PERSON.test(alt) || /(?:\s(?:and|und|et|y|&)\s|[、，])/iu.test(alt)) return;
  let card = image.parentElement;
  for (let depth = 0; card && depth < 7; depth++, card = card.parentElement) {
    if (/^(?:html|body|main)$/u.test(card.localName)) break;
    if (Array.from(card.querySelectorAll('img')).some(other =>
      other !== image && (other.matches('[data-src],[data-lazy-src],[data-original],[data-srcset],[srcset]') ||
      !/\.svg(?:[?#]|$)/iu.test(other.getAttribute('src') ?? '') &&
      !/^(?:[1-9]|[1-3]\d|4[0-7])$/u.test(other.getAttribute('width') ?? '')))) return;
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
    if (matches.length !== 1) return;
    const name = matches[0]!;
    const person = people.get(name);
    if (!person) return;
    const rejected = person.pageBinding?.rejected?.some(key => key === 'email' || key === 'linkedin');
    const channel = personalChannel(card, text, person);
    if (channel === undefined || (channel && rejected)) return;
    const attributed = attributedCard(card, page, person, alt, !!channel);
    if (!attributed && isMultiCardParentContainer(card)) return;
    // A photo outside a nested person card cannot borrow that card's label
    // or channels. Contact links inside a genuine card are still usable.
    for (const nested of card.querySelectorAll(CARD)) {
      if (nested.contains(image)) continue;
      if (attributed && channel && isLinkedinListAction(nested, channel)) continue;
      if (attributed && nested.localName === 'dl' && !nested.querySelector('dt,img,' + LABELS) &&
          !containsWholePhraseTokens(normEvalName(nested.textContent ?? ''), name)) continue;
      if (nested.localName === 'a' && !nested.querySelector(LABELS)) {
        const href = nested.getAttribute('href')?.trim() ?? '';
        if (/^(?:mailto:|tel:|https:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/(?:in|pub)\/)/iu.test(href) ||
            !containsWholePhraseTokens(normEvalName(nested.textContent ?? ''), name)) continue;
      }
      if (extractElementTextWithLines(nested, MAX_CARD_TEXT + 1).text) return;
    }
    if (url.origin !== page.origin && !(attributed && channel)) return;
    if (attributed && channel) return { person, evidence: 'personal_channel', matchedChannel: channel };
    if (attributed || captionedPortrait(card, person, alt, basename, page)) return { person, evidence: 'named_image' };
    // Name normalization intentionally drops parenthetical aliases elsewhere.
    // They may identify a different subject in an image caption.
    if (/[()（）]/u.test(alt) && foldWords(alt) !== foldWords(person.fullName)) return;
    const altName = normEvalName(alt);
    const filenameName = normEvalName(basename.replace(/(?:-\d+x\d+)?\.[a-z]+$/iu, ''));
    if (card.localName === 'figure' && card.querySelector('figcaption')) return;
    const named = altName === name || filenameName === name;
    // A generic layout provides no boundary for an unnamed photo. A channel
    // in that layout establishes a person's identity, but cannot identify pixels.
    if (rejected && !named) return;
    const title = foldWords(person.title ?? '');
    const wrapped = !named && !card.matches(CARD);
    if (wrapped) {
      // A single layout wrapper is transparent only inside a real card,
      // with an explicit avatar slot and separate identity and role fields.
      const outer = card.parentElement;
      const slot = image.closest('.avatar');
      if (!outer?.matches(CARD) || outer.children.length !== 1 || !slot || !card.contains(slot) ||
          card === slot || alt.trim() || !title || !name.includes(' ') ||
          (outer.textContent ?? '').trim() !== (card.textContent ?? '').trim() ||
          ![...card.querySelectorAll(LABELS)].some(el => !hidden(el) && foldWords(el.textContent ?? '') === foldWords(person.fullName)) ||
          ![...card.querySelectorAll('p,span,[itemprop="jobTitle"]')].some(el => !hidden(el) && foldWords(el.textContent ?? '') === title)) return;
    }
    const labels = Array.from(card.querySelectorAll(LABELS), l => (l.textContent ?? '').trim());
    // Unexplained heading or name labels can be a second person, including
    // names written in scripts without letter case or word separators.
    if (labels.some(label => normEvalName(label) !== name && foldWords(label) !== title)) return;
    if (lines.some(l => !containsWholePhraseTokens(normEvalName(l), name) &&
      foldWords(l) !== title && (textLooksLikeUnindexedPersonName(l) || UPPERCASE_NAME.test(l.trim())))) return;
    if (!name.includes(' ') && !channel && !named) return;
    if (altName !== name && (textLooksLikeUnindexedPersonName(alt) || UPPERCASE_NAME.test(alt.trim()))) return;
    if (!channel && !named && !(title && containsWholePhraseTokens(foldWords(text), title))) return;
    if (!labels.some(l => normEvalName(l) === name) &&
        !lines.some(line => normEvalName(line) === name)) return;
    return channel
      ? { person, evidence: 'personal_channel', matchedChannel: channel }
      : { person, evidence: named ? 'named_image' : 'same_card' };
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
      const key = url.origin + decodeURIComponent(url.pathname).replace(/-\d+x\d+(?=\.)/iu, '');
      const hit = ownership(image, url, page, people);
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
      const candidate: ContactAvatarCandidate = { source: 'website', imageUrl: url.href, pageUrl, evidence: hit.evidence };
      if (hit.matchedChannel) {
        Object.defineProperty(candidate, 'matchedChannel', { value: Object.freeze(hit.matchedChannel) });
      }
      found.set(hit.person, { key, candidate });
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
