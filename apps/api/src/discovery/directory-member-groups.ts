import { isDirectoryTableHeaderRow } from './directory-multilingual-labels';

const CONTAINERS = new Set('ul ol li div main section article aside table tbody body dl figure tr'.split(' '));
const ITEMS = new Set('li article div section tr td figure dt a'.split(' '));
const ENHANCED_ITEMS = new Set('li article div section tr td figure dt a address p'.split(' '));
const EXCLUDED = 'header,footer,nav,[role="navigation"],[role="menubar"],[role="banner"],[role="contentinfo"],.site-header,.site-footer,.navigation,.main-menu,.sponsors,.sponsor,.social-links,template,noscript';
const ENHANCED_EXCLUDED = 'footer,nav,[role="navigation"],[role="menubar"],[role="banner"],[role="contentinfo"],.site-header,.site-footer,.navigation,.main-menu,.sponsors,.sponsor,.social-links,template,noscript';
const ENHANCED_EXCLUDED_NO_SPONSOR = 'footer,nav,[role="navigation"],[role="menubar"],[role="banner"],[role="contentinfo"],.site-header,.site-footer,.navigation,.main-menu,.social-links,template,noscript';
// Side regions, unless they explicitly hold member cards.
const SIDE_REGIONS = 'aside,[role="complementary"]';
const SEMANTIC_MEMBER = '.member-card,.directory-member,[data-member-id]';
// Page furniture marked only by class or id (div.foot, div#site-nav, ...).
// Suffixed forms (footer-links, footer-widget, sidebar-widget, nav-links, sub-footer) included.
const FURNITURE_SUFFIX = String.raw`(?:[-_](?:links?|menus?|nav|list|items?|widgets?|col(?:umn)?s?|wrap(?:per)?|area|block|section|container|inner|bottom|top|content|row|bar))*`;
const FURNITURE_TOKEN = new RegExp(String.raw`^(?:(?:site|page|global|main|top|bottom|sub|pre)[-_]?)?(?:foot(?:er)?|nav(?:bar|igation)?|menu|menubar|sidebar|breadcrumbs?|cookie(?:[-_]?(?:bar|banner|notice|consent))?|copyright)${FURNITURE_SUFFIX}$|^(?:(?:site|page|global|main|top)[-_]?header|masthead)${FURNITURE_SUFFIX}$`, 'iu');
/** Enhanced-mode explicit non-member chrome: partner/sponsor/ad banners, Elementor header/footer regions, GDPR cookie-consent boxes, and off-canvas drawer/footer-script widgets (never main off-canvas-content wrappers). */
const ENHANCED_BANNER_EXCLUDE_RE =
  /(?:^|[\s_-])(?:partner-banner|sponsor-banner|ad-?banner|banner-?ads?|advertis(?:ing|ement)s?|media-partners?|sponsor-carousel|ad-carousel|elementor-location-(?:header|footer)|cookie[-_]?(?:box|modal|info|popup|dialog|overlay|settings?|management|preferences?|policy)|cookiemanagement|awb-off-canvas|off-?canvas-(?:drawer|sidebar|menu)|sliding-bar|footer-scripts|upcoming-events)(?:$|[\s_-])/iu;

const VOLATILE_CLASS_RE = /^(?:odd|even|alt|alternate|first|last|active|inactive|open|closed|expanded|collapsed|selected|current|show|hide|hidden|visible|status-publish|has-post-thumbnail|hentry|clearfix|clear|cf|post-\d+|e-loop-item-\d+|elementor-element-[a-f0-9]+|fusion-builder-row-\d+|fusion-builder-column-\d+|item-\d+|row-\d+|col-\d+)$/iu;
const ZEBRA_SUFFIX_RE = /[-_](?:alternate|alt|odd|even)$/iu;
const SEMANTIC_GROUP_CLASS_RE = /(?:item|card|member|entry|listing|row|vcard|loop|wrapper|company|directory|profile|accordi[ao]n|locale|panel)/iu;
const HIDE_CLASS_RE = /(?:^|\s)(?:hide|hidden|d-none|is-hidden|u-hidden)(?=$|\s)/iu;

export type DirectoryMemberFacts = {
  named: boolean;
  titled: boolean;
  linked: boolean;
  ambiguous: boolean;
  detail: boolean;
  /** Enhanced mode only: card carries address, phone, email, or person contact details. */
  hasBusinessDetail?: boolean;
  /** Enhanced mode only: item looks like a taxonomy/filter option or FAQ question rather than a member. */
  isFilterLike?: boolean;
  /** Enhanced mode only: normalized company name key for sibling popup / duplicate-table matching. */
  nameKey?: string;
};

type Family = {
  groups: Element[][];
  accepted: Set<Element[]>;
  score: number;
  linked: number;
  detailed: number;
  named: Element[];
  acceptedNodes: Element[];
  titledInAccepted: number;
};

function classShape(node: Element) {
  return [...node.classList].find(token => /^[a-z][a-z_-]{1,40}$/iu.test(token)) ?? '';
}

function stableClasses(node: Element): string[] {
  const out: string[] = [];
  for (const token of node.classList) {
    if (!/^[a-z][a-z0-9_-]{1,40}$/iu.test(token)) continue;
    if (VOLATILE_CLASS_RE.test(token)) continue;
    const stripped = token.replace(ZEBRA_SUFFIX_RE, '');
    if (stripped && !VOLATILE_CLASS_RE.test(stripped)) out.push(stripped);
  }
  return out;
}

/** Pick a shared stable class across same-tag siblings so zebra-striped or hash-prefixed items group together. */
function computeSiblingShapeMap(children: readonly Element[]): Map<Element, string> {
  const byTag = new Map<string, Element[]>();
  for (const el of children) {
    const list = byTag.get(el.localName) ?? [];
    list.push(el);
    byTag.set(el.localName, list);
  }
  const shapeOf = new Map<Element, string>();
  for (const [tag, siblings] of byTag) {
    if (siblings.length < 2) {
      for (const el of siblings) shapeOf.set(el, classShape(el));
      continue;
    }
    // If default classShape already unifies >= 75% of same-tag siblings under a non-empty class,
    // preserve classShape verbatim so multi-section directories stay in one consistent family key.
    const defaultCounts = new Map<string, number>();
    for (const el of siblings) {
      const cs = classShape(el);
      if (cs) defaultCounts.set(cs, (defaultCounts.get(cs) ?? 0) + 1);
    }
    const maxDefault = defaultCounts.size > 0 ? Math.max(...defaultCounts.values()) : 0;
    if (maxDefault >= Math.ceil(siblings.length * 0.75)) {
      for (const el of siblings) shapeOf.set(el, classShape(el));
      continue;
    }
    const tokenFreq = new Map<string, number>();
    const perEl = new Map<Element, Set<string>>();
    for (const el of siblings) {
      const uniq = new Set(stableClasses(el));
      perEl.set(el, uniq);
      for (const tok of uniq) {
        tokenFreq.set(tok, (tokenFreq.get(tok) ?? 0) + 1);
      }
    }
    // Prefer a shared semantic class present on >= 50% of same-tag siblings (and strictly better than default classShape)
    const minFreq = Math.max(2, Math.ceil(siblings.length * 0.5), maxDefault + 1);
    const sharedCandidates = [...tokenFreq.entries()]
      .filter(([, cnt]) => cnt >= minFreq)
      .sort((a, b) =>
        Number(SEMANTIC_GROUP_CLASS_RE.test(b[0])) - Number(SEMANTIC_GROUP_CLASS_RE.test(a[0])) ||
        b[1] - a[1] ||
        a[0].localeCompare(b[0]),
      );
    const sharedClass = sharedCandidates[0]?.[0];
    for (const el of siblings) {
      if (sharedClass && perEl.get(el)?.has(sharedClass)) {
        shapeOf.set(el, sharedClass);
      } else if (tag === 'tr' || tag === 'li' || tag === 'address' || tag === 'p' || tag === 'dt') {
        const firstStable = [...(perEl.get(el) ?? [])][0] ?? '';
        shapeOf.set(el, firstStable);
      } else {
        shapeOf.set(el, classShape(el));
      }
    }
  }
  return shapeOf;
}

const SKIP_NON_VISUAL_TAGS = new Set(['style', 'script', 'noscript', 'template']);

function firstVisibleChildTag(node: Element): string {
  for (let c = node.firstElementChild; c; c = c.nextElementSibling) {
    if (!SKIP_NON_VISUAL_TAGS.has(c.localName)) return c.localName;
  }
  return '#text';
}

function isEmptySpacerNode(node: Element): boolean {
  if (node.querySelector('a[href],img')) return false;
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 3 && /\S/u.test(c.textContent ?? '')) return false;
    if (c.nodeType === 1) {
      const el = c as Element;
      if (SKIP_NON_VISUAL_TAGS.has(el.localName)) continue;
      if (!isEmptySpacerNode(el)) return false;
    }
  }
  return true;
}

function paragraphHasMemberStructure(node: Element): boolean {
  for (let c = node.firstElementChild; c; c = c.nextElementSibling) {
    const tag = c.localName;
    if (tag === 'br' || tag === 'a' || tag === 'strong' || tag === 'b') return true;
  }
  return Boolean(node.querySelector('a[href],br,strong,b'));
}

function isMainSidebarContentContainer(node: Element, bodyTextLength: number): boolean {
  const tokens = [...node.classList, node.id].filter(Boolean);
  const onlySidebarContent = tokens.every(token => !FURNITURE_TOKEN.test(token) || /^sidebar[-_]content$/iu.test(token));
  if (!onlySidebarContent) return false;
  if (node.querySelector('main,article,[role="tabpanel"],.post-content,.entry-content')) return true;
  if (bodyTextLength > 400) {
    const ownLen = (node.textContent ?? '').replace(/\s+/gu, ' ').trim().length;
    if (ownLen >= bodyTextLength * 0.45) return true;
  }
  return false;
}

export interface DirectoryContentScope {
  elements: Element[];
  excluded: Set<Element>;
  dialogs: Set<Element>;
  sponsorFallbackExcluded?: Set<Element>;
}

export function directoryContentScope(document: Document, enhanced = false): DirectoryContentScope {
  const elements = [...document.querySelectorAll('*')];
  const excluded = new Set(document.querySelectorAll(enhanced ? ENHANCED_EXCLUDED : EXCLUDED));
  if (enhanced) {
    // Per HTML-AAM, a <header> inside <article> is an article header (e.g. entry-header), not a site banner,
    // unless it carries role="banner", a site-header class, or navigation landmarks.
    for (const h of document.querySelectorAll('header')) {
      if (!h.closest('article') || h.querySelector('nav,[role="navigation"]')) {
        excluded.add(h);
      }
    }
  }
  for (const side of document.querySelectorAll(SIDE_REGIONS)) {
    if (!side.querySelector(SEMANTIC_MEMBER)) excluded.add(side);
  }
  const dialogs = new Set(document.querySelectorAll('[role="dialog"],.modal'));
  const bodyTextLength = enhanced
    ? (document.body?.textContent ?? '').replace(/\s+/gu, ' ').trim().length
    : 0;
  for (const node of elements) {
    const matchedFurniture = [...node.classList, node.id].some(token => token && FURNITURE_TOKEN.test(token));
    if (matchedFurniture && (!enhanced || !isMainSidebarContentContainer(node, bodyTextLength))) {
      excluded.add(node);
    }
    if (enhanced && !excluded.has(node)) {
      const cls = node.getAttribute('class') ?? '';
      const id = node.getAttribute('id') ?? '';
      if ((cls && ENHANCED_BANNER_EXCLUDE_RE.test(cls)) || (id && ENHANCED_BANNER_EXCLUDE_RE.test(id))) {
        excluded.add(node);
      }
    }
    if (node.parentElement && excluded.has(node.parentElement)) excluded.add(node);
    if (node.parentElement && dialogs.has(node.parentElement)) dialogs.add(node);
  }
  if (!enhanced) {
    return { elements, excluded, dialogs };
  }
  // Prepare a fallback exclusion set that keeps .sponsor/.sponsors containers inside main content
  // ONLY used if the primary pass finds 0 cards at all.
  const hasSponsorNodes = document.querySelector('.sponsor,.sponsors') !== null;
  if (!hasSponsorNodes) return { elements, excluded, dialogs };
  const sponsorFallbackExcluded = new Set(document.querySelectorAll(ENHANCED_EXCLUDED_NO_SPONSOR));
  for (const h of document.querySelectorAll('header')) {
    if (!h.closest('article') || h.querySelector('nav,[role="navigation"]')) {
      sponsorFallbackExcluded.add(h);
    }
  }
  for (const side of document.querySelectorAll(SIDE_REGIONS)) {
    if (!side.querySelector(SEMANTIC_MEMBER)) sponsorFallbackExcluded.add(side);
  }
  for (const node of elements) {
    const matchedFurniture = [...node.classList, node.id].some(token => token && FURNITURE_TOKEN.test(token));
    if (matchedFurniture && !isMainSidebarContentContainer(node, bodyTextLength)) {
      sponsorFallbackExcluded.add(node);
    }
    if (node.parentElement && sponsorFallbackExcluded.has(node.parentElement)) {
      sponsorFallbackExcluded.add(node);
    }
  }
  return { elements, excluded, dialogs, sponsorFallbackExcluded };
}

function isLetterBannerRow(node: Element): boolean {
  if (node.localName !== 'tr') return false;
  const cells = [...node.children].filter(c => c.localName === 'td' || c.localName === 'th');
  if (cells.length !== 1) return false;
  const colspan = Number(cells[0]!.getAttribute('colspan') || 1);
  if (colspan < 2) return false;
  const txt = (cells[0]!.textContent ?? '').replace(/\s+/gu, ' ').trim();
  if (!txt) return true;
  // Single letter or letter-index banner without phone/email/street digits
  return txt.length <= 64 && !/@|\d{4,}/u.test(txt);
}

function isHiddenPopupNode(node: Element): boolean {
  if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return true;
  const cls = node.getAttribute('class') ?? '';
  if (HIDE_CLASS_RE.test(cls)) return true;
  const style = (node.getAttribute('style') ?? '').replace(/\s+/gu, '').toLowerCase();
  return style.includes('display:none');
}

function extractTargetIds(node: Element): string[] {
  const ids: string[] = [];
  const candidates = [node, ...node.querySelectorAll('a[href^="#"],[data-target^="#"],[data-bs-target^="#"],[aria-controls]')];
  for (const el of candidates) {
    for (const attr of ['href', 'data-target', 'data-bs-target']) {
      const val = el.getAttribute(attr)?.trim();
      if (val && val.startsWith('#') && val.length > 1 && val.length <= 64) {
        ids.push(val.slice(1));
      }
    }
    const ctrl = el.getAttribute('aria-controls')?.trim();
    if (ctrl && ctrl.length <= 64) ids.push(ctrl);
  }
  return ids;
}

export interface DirectoryMemberNodesResult {
  nodes: Element[];
  parents: Set<Element>;
  stray: Element[];
  /** Enhanced mode only: companion hidden popup or <dd> detail panels linked to each winning card. */
  associatedPanels?: Map<Element, Element[]>;
  /** Enhanced mode only: true when primary exclusion had 0 cards and main-content sponsor fallback was used. */
  usedSponsorFallback?: boolean;
}

function runMemberNodeSelection(
  elements: Element[],
  excluded: Set<Element>,
  describe: (node: Element) => DirectoryMemberFacts,
  reviewedSelector: string | undefined,
  enhanced: boolean,
): DirectoryMemberNodesResult {
  const allowedItems = enhanced ? ENHANCED_ITEMS : ITEMS;
  const marker = reviewedSelector ? SEMANTIC_MEMBER + ',' + reviewedSelector : SEMANTIC_MEMBER;
  const matchesMarker = (node: Element): boolean => {
    if (reviewedSelector) return node.matches(marker);
    if (node.hasAttribute('data-member-id')) return true;
    const cls = node.getAttribute('class');
    return Boolean(cls && ((cls.includes('member-card') && node.classList.contains('member-card')) || (cls.includes('directory-member') && node.classList.contains('directory-member'))));
  };
  const hasDescendantMarker = (node: Element): boolean => {
    if (reviewedSelector) return Boolean(node.querySelector(marker));
    const walk = (cur: Element): boolean => {
      for (let c = cur.firstElementChild; c; c = c.nextElementSibling) {
        if (matchesMarker(c) || walk(c)) return true;
      }
      return false;
    };
    return walk(node);
  };
  const families = new Map<string, Family>();
  const factsCache = new Map<Element, DirectoryMemberFacts>();
  const getFacts = (node: Element) => {
    let f = factsCache.get(node);
    if (!f) {
      f = describe(node);
      factsCache.set(node, f);
    }
    return f;
  };

  for (const parent of elements) {
    if (excluded.has(parent) || !CONTAINERS.has(parent.localName)) continue;
    const container = parent.localName + '.' + classShape(parent);
    const parentChildren = [...parent.children].filter(node => allowedItems.has(node.localName) && !excluded.has(node));
    const siblingShapes = enhanced ? computeSiblingShapeMap(parentChildren) : undefined;
    const groups = new Map<string, Element[]>();
    for (const node of parentChildren) {
      if (node.localName === 'tr') {
        if (!node.querySelector('td') && node.querySelector('th')) continue;
        if (enhanced && (isLetterBannerRow(node) || isDirectoryTableHeaderRow(node))) continue;
      }
      if (enhanced && (node.localName === 'p' || node.localName === 'section' || node.localName === 'div') && isEmptySpacerNode(node)) {
        continue;
      }
      const shape = enhanced ? (siblingShapes?.get(node) ?? classShape(node)) : classShape(node);
      const key = [container, node.localName, shape].join('/');
      const group = groups.get(key) ?? [];
      group.push(node);
      groups.set(key, group);
    }
    for (const [key, group] of groups) {
      const family = families.get(key) ?? {
        groups: [],
        accepted: new Set<Element[]>(),
        score: 0,
        linked: 0,
        detailed: 0,
        named: [],
        acceptedNodes: [],
        titledInAccepted: 0,
      };
      family.groups.push(group);
      families.set(key, family);
    }
  }

  for (const family of families.values()) {
    const pairs = family.groups.filter(g => g.length === 2);
    for (const group of family.groups) {
      // A two-column layout can repeat across rows.
      if (group.length < 3 && !(group.length === 2 && pairs.length >= 3)) continue;
      const isParagraphGroup = group[0]?.localName === 'p';
      // Fast structural pre-filter for <p> groups in enhanced mode: skip prose/modal paragraphs
      // before running readCard so large directories with hundreds of detail paragraphs stay fast.
      if (enhanced && isParagraphGroup) {
        const pParent = group[0]!.parentElement;
        if (pParent && pParent.closest('[role="dialog"],.modal')) continue;
        let structuredCount = 0;
        for (const pNode of group) {
          if (paragraphHasMemberStructure(pNode)) structuredCount += 1;
        }
        if (structuredCount < Math.ceil(group.length * 0.4)) continue;
      }
      const shapes = new Map<string, number>();
      for (const n of group) {
        const shape = enhanced ? firstVisibleChildTag(n) : (n.firstElementChild?.localName ?? '#text');
        shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
      }
      if (group.length > 2 && Math.max(...shapes.values()) < 3) continue;
      const facts = group.map(getFacts);
      const named = facts.filter(f => f.named).length;
      const linked = facts.filter(f => f.linked || f.detail).length;
      const detailed = enhanced ? facts.filter(f => f.named && f.hasBusinessDetail).length : 0;
      const filterCount = enhanced ? facts.filter(f => f.isFilterLike).length : 0;
      if (enhanced && isParagraphGroup) {
        // Require <p> member cards to have structural contact/link evidence so prose articles never become cards.
        const structuredParagraphs = facts.filter(f => f.named && (f.linked || f.hasBusinessDetail)).length;
        if (structuredParagraphs < Math.ceil(group.length * 0.4)) continue;
      }
      const hasCheckboxOrForm = enhanced && group.filter(n => Boolean(n.querySelector('input,select,textarea'))).length >= group.length / 2;
      if (named >= group.length / 2 && (!enhanced || (filterCount < group.length * 0.5 && !hasCheckboxOrForm))) {
        family.named.push(...group.filter((_, index) => facts[index]!.named));
      }
      const evidenceOk = enhanced
        ? (linked > 0 || detailed > 0 || group.some(matchesMarker)) && filterCount < group.length * 0.5 && !hasCheckboxOrForm
        : (linked > 0 || group.some(matchesMarker));
      if (named >= group.length / 2 && evidenceOk) {
        family.accepted.add(group);
        family.linked += facts.filter(f => f.linked).length;
        family.detailed += detailed;
        family.acceptedNodes.push(...group);
        family.titledInAccepted += facts.filter(f => f.named && f.titled).length;
        const effectiveSignal = enhanced ? Math.max(linked * 2, detailed * 1.5) : linked * 2;
        family.score += (named + effectiveSignal) * named / (group.length + facts.filter(f => f.ambiguous).length);
      }
    }
  }

  let viable = [...families.values()].filter(f => f.score > 0);

  if (enhanced && viable.length > 0) {
    // Reject repeated UI CTA/button families whose items almost all share the same 1-2 button labels
    // (e.g. 20+ cards each containing two identical action buttons such as "View products" / "Website").
    viable = viable.filter(f => {
      const namedCount = f.acceptedNodes.filter(n => getFacts(n).named).length;
      if (namedCount < 4) return true;
      const uniqueNames = new Set(
        f.acceptedNodes.map(n => getFacts(n).nameKey).filter((k): k is string => Boolean(k)),
      ).size;
      if (uniqueNames <= 2) return false;
      if (namedCount >= 6 && uniqueNames / namedCount < 0.35) return false;
      return true;
    });
  }

  if (enhanced && viable.length > 1) {
    // Prefer complete outer card containers over their inner sub-blocks (e.g. a card's 2-column
    // logo+details row or 4-8 inner widgets), as long as the outer container itself is a valid
    // single-company card family (already enforced by readCard rejecting multi-company headings).
    const outerNodeSets = new Map<Family, Set<Element>>();
    for (const f of viable) outerNodeSets.set(f, new Set(f.acceptedNodes));

    const eliminatedInner = new Set<Family>();
    for (const inner of viable) {
      if (inner.acceptedNodes.length === 0) continue;
      for (const outer of viable) {
        if (outer === inner) continue;
        if (outer.named.length < 3) continue;
        // Require outer to hold fewer (or equal) elements than inner; otherwise outer isn't enclosing multiple inner sub-blocks.
        if (outer.acceptedNodes.length > inner.acceptedNodes.length) continue;
        const outerSet = outerNodeSets.get(outer)!;
        let enclosedCount = 0;
        const outerHitCounts = new Map<Element, number>();
        for (const innerNode of inner.acceptedNodes) {
          for (let p = innerNode.parentElement; p; p = p.parentElement) {
            if (outerSet.has(p)) {
              enclosedCount += 1;
              outerHitCounts.set(p, (outerHitCounts.get(p) ?? 0) + 1);
              break;
            }
          }
        }
        if (
          enclosedCount >= inner.acceptedNodes.length * 0.7 &&
          outerHitCounts.size >= 3
        ) {
          // Ensure outer is a true single-company card wrapper, not a multi-company section/tab container:
          // each outer card must not wrap multiple titled member cards, nor may the inner family bind
          // significantly more member websites than the outer family (e.g. 3 tab panels wrapping 214 linked cards).
          const avgTitledInnerPerOuter = inner.titledInAccepted / Math.max(1, outerHitCounts.size);
          const outerHasDetailOrLinks = outer.linked >= Math.min(2, inner.linked) || outer.detailed >= Math.min(2, inner.detailed);
          const innerBindsMoreWebsites = inner.linked > Math.ceil(outer.linked * 1.25) + 1;
          if (avgTitledInnerPerOuter <= 1.25 && outerHasDetailOrLinks && !innerBindsMoreWebsites) {
            eliminatedInner.add(inner);
            break;
          }
        }
      }
    }
    const remaining = viable.filter(f => !eliminatedInner.has(f));
    if (remaining.length > 0) viable = remaining;
  }

  // Same-site links (news, quick menus) never compete with a family that binds outside websites.
  // In enhanced mode, a large directory with rich structured address/contact details (e.g. 180+ cards)
  // is not beaten by a tiny 2-item block that happens to hold 2 external links.
  const best = viable.sort((a, b) => {
    if (!enhanced) {
      return Number(b.linked >= 2) - Number(a.linked >= 2) || b.score - a.score;
    }
    const aRich = a.detailed >= 3 && a.named.length >= 3;
    const bRich = b.detailed >= 3 && b.named.length >= 3;
    const aStrong = a.linked >= 2 || aRich;
    const bStrong = b.linked >= 2 || bRich;
    if (aStrong !== bStrong) return Number(bStrong) - Number(aStrong);
    // If one side has only a tiny number of external links (<= 2) while the other is a large
    // rich directory (>= 5x larger with structured contact/address details), prefer the real directory.
    if (a.linked <= 2 && bRich && b.detailed >= Math.max(10, a.linked * 5) && b.named.length >= Math.max(10, a.named.length * 4)) {
      return 1;
    }
    if (b.linked <= 2 && aRich && a.detailed >= Math.max(10, b.linked * 5) && a.named.length >= Math.max(10, b.named.length * 4)) {
      return -1;
    }
    return b.score - a.score;
  })[0];

  const winners = new Set<Element>();
  const bestItems = new Set<Element>();
  const acceptedShapes = new Set<string>();
  for (const group of best?.accepted ?? []) {
    const groupDetailRatio = enhanced
      ? group.filter(n => {
          const f = getFacts(n);
          return f.linked || f.hasBusinessDetail;
        }).length / Math.max(1, group.length)
      : 0;
    const detailedNodes = enhanced
      ? group.filter(n => {
          const f = getFacts(n);
          return f.linked || f.hasBusinessDetail;
        })
      : [];
    const groupChildCounts = enhanced ? new Set((detailedNodes.length > 0 ? detailedNodes : group).map(n => n.children.length)) : undefined;
    group.forEach(n => {
      if (enhanced) {
        const f = getFacts(n);
        if (f.isFilterLike) return;
        if (groupDetailRatio >= 0.8 && !f.linked && !f.hasBusinessDetail && Boolean(n.querySelector('hr'))) return;
      }
      winners.add(n);
      bestItems.add(n);
      acceptedShapes.add(enhanced ? firstVisibleChildTag(n) : (n.firstElementChild?.localName ?? '#text'));
    });
    const first = group[0]!;
    const shapes = new Set(group.map(n => enhanced ? firstVisibleChildTag(n) : n.firstElementChild?.localName));
    for (const peer of first.parentElement!.children) {
      const peerShape = enhanced ? firstVisibleChildTag(peer) : peer.firstElementChild?.localName;
      const peerFacts = getFacts(peer);
      const isSectionDividerPeer =
        enhanced &&
        groupDetailRatio >= 0.8 &&
        !peerFacts.linked &&
        !peerFacts.hasBusinessDetail &&
        (Boolean(peer.querySelector('hr')) || (groupChildCounts !== undefined && !groupChildCounts.has(peer.children.length)));
      if (!winners.has(peer) && peer.localName === first.localName && shapes.has(peerShape) &&
          !excluded.has(peer) && !(enhanced && (isLetterBannerRow(peer) || isDirectoryTableHeaderRow(peer))) &&
          !(enhanced && peerFacts.isFilterLike) && !isSectionDividerPeer && peerFacts.named) {
        winners.add(peer);
        bestItems.add(peer);
      }
    }
  }
  const acceptedSections = new Set([...best?.accepted ?? []].map(group => group[0]!.parentElement!.parentElement));
  for (const group of best?.groups ?? []) {
    // A short group of the same shape elsewhere on the page (a footer list) is not a member list.
    if (group.length < 3 && !best?.accepted.has(group) && acceptedSections.has(group[0]!.parentElement!.parentElement)) {
      for (const n of group) {
        const structuredGroup = n.localName === 'li' || (enhanced && (n.localName === 'p' || n.localName === 'tr' || n.localName === 'address')) ||
          ((classShape(n) !== '' || classShape(n.parentElement!) !== '') &&
            acceptedShapes.has(enhanced ? firstVisibleChildTag(n) : (n.firstElementChild?.localName ?? '#text')));
        if (structuredGroup && !excluded.has(n) && getFacts(n).named) {
          winners.add(n);
          bestItems.add(n);
        }
      }
    }
  }
  // In enhanced mode, also pick up unclassed single/pair <p> items sitting inside sibling tab/accordion panels
  // of acceptedSections (e.g. a 1-member letter tab whose <p> omitted the repeated CSS class).
  if (enhanced && bestItems.size > 0 && acceptedSections.size > 0) {
    const sampleWinner = [...bestItems][0]!;
    if (sampleWinner.localName === 'p') {
      const panelTag = sampleWinner.parentElement?.localName;
      const panelShape = sampleWinner.parentElement ? classShape(sampleWinner.parentElement) : '';
      for (const section of acceptedSections) {
        if (!section) continue;
        for (const panel of section.children) {
          if (excluded.has(panel) || panel.localName !== panelTag || classShape(panel) !== panelShape) continue;
          for (const child of panel.children) {
            if (winners.has(child) || excluded.has(child) || child.localName !== 'p') continue;
            if (acceptedShapes.has(firstVisibleChildTag(child)) && getFacts(child).named) {
              winners.add(child);
              bestItems.add(child);
            }
          }
        }
      }
    }
  }
  // Drill down 1-to-1 list/grid item wrappers when every member in the winning
  // family wraps one identically shaped inner card element.
  if (bestItems.size > 0) {
    const innerShapes = new Set<string>();
    const canDrill = [...bestItems].every(n => {
      if (n.localName === 'article' || matchesMarker(n) || n.hasAttribute('data-country') ||
          n.hasAttribute('data-country-name') || n.hasAttribute('data-category') ||
          [...n.classList].some(t => t.startsWith('member_category-'))) return false;
      if (n.children.length !== 1) return false;
      const child = n.firstElementChild!;
      if (excluded.has(child) || !allowedItems.has(child.localName)) return false;
      if ((n.textContent ?? '').trim() !== (child.textContent ?? '').trim()) return false;
      const isCardChild = child.localName === 'article' || matchesMarker(child) ||
        /(?:^|[\s_-])card(?:$|[\s_-])/iu.test(child.getAttribute('class') ?? '');
      if (!isCardChild) return false;
      innerShapes.add(child.localName + '.' + classShape(child));
      return innerShapes.size === 1 && (!getFacts(n).named || getFacts(child).named);
    });
    if (canDrill) {
      for (const n of bestItems) {
        winners.delete(n);
        winners.add(n.firstElementChild!);
      }
    }
  }
  for (const node of elements) {
    if (excluded.has(node)) continue;
    if (matchesMarker(node) && !hasDescendantMarker(node)) winners.add(node);
    // Subsidiaries are members in their own right, even a single one, but a plain
    // nested item (a product or service line) needs its own website or title.
    if (node.localName === 'li') {
      const parentMember = node.parentElement?.closest('li');
      const facts = parentMember && winners.has(parentMember) ? getFacts(node) : undefined;
      if (facts?.named && (facts.linked || facts.titled)) winners.add(node);
    }
  }

  let associatedPanels: Map<Element, Element[]> | undefined;
  const droppedHrSiblings = new Set<Element>();
  if (enhanced && winners.size > 0) {
    // 1) Merge hidden sibling popup panels back into their triggering visible card so they never double-count.
    const panels = new Map<Element, Element[]>();
    const toRemove = new Set<Element>();
    const winnerArr = [...winners];
    const hiddenWinners = winnerArr.filter(isHiddenPopupNode);
    if (hiddenWinners.length > 0 && hiddenWinners.length < winnerArr.length) {
      const byId = new Map<string, Element>();
      for (const h of hiddenWinners) {
        if (h.id) byId.set(h.id, h);
        for (const sub of h.querySelectorAll('[id]')) {
          if (sub.id && !byId.has(sub.id)) byId.set(sub.id, h);
        }
      }
      const targetRefCount = new Map<string, number>();
      for (const v of winnerArr) {
        if (isHiddenPopupNode(v)) continue;
        for (const tid of new Set(extractTargetIds(v))) {
          targetRefCount.set(tid, (targetRefCount.get(tid) ?? 0) + 1);
        }
      }
      for (const v of winnerArr) {
        if (isHiddenPopupNode(v)) continue;
        // Match via explicit #id / data-target / aria-controls ONLY when uniquely referenced by one visible card
        // (shared modal templates referenced by multiple cards must never be bound to the first card).
        for (const tid of extractTargetIds(v)) {
          if (targetRefCount.get(tid) !== 1) continue;
          const targetPanel = byId.get(tid);
          if (targetPanel && targetPanel !== v && !toRemove.has(targetPanel)) {
            toRemove.add(targetPanel);
            panels.set(v, [...(panels.get(v) ?? []), targetPanel]);
          }
        }
        // Or immediate hidden sibling carrying the same company name
        const next = v.nextElementSibling;
        if (next && winners.has(next) && isHiddenPopupNode(next) && !toRemove.has(next)) {
          const vKey = getFacts(v).nameKey;
          const nKey = getFacts(next).nameKey;
          if (vKey && nKey && vKey === nKey) {
            toRemove.add(next);
            panels.set(v, [...(panels.get(v) ?? []), next]);
          }
        }
      }
      for (const rem of toRemove) winners.delete(rem);
    }

    // 2) For definition-list <dt> cards, attach their immediately following <dd> siblings as detail panels.
    for (const node of winners) {
      if (node.localName !== 'dt') continue;
      const dds: Element[] = [];
      for (let sib = node.nextElementSibling; sib && sib.localName === 'dd'; sib = sib.nextElementSibling) {
        if (!excluded.has(sib) && !winners.has(sib)) dds.push(sib);
      }
      if (dds.length > 0) panels.set(node, [...(panels.get(node) ?? []), ...dds]);
    }

    // 3) Deduplicate mirrored/responsive clone tables on the same page (e.g. two identical <table> copies).
    const trWinners = [...winners].filter(n => n.localName === 'tr');
    if (trWinners.length >= 4 && trWinners.length === winners.size) {
      const byTable = new Map<Element, Element[]>();
      for (const tr of trWinners) {
        const tbl = tr.closest('table');
        if (!tbl) continue;
        const list = byTable.get(tbl) ?? [];
        list.push(tr);
        byTable.set(tbl, list);
      }
      if (byTable.size >= 2) {
        const tables = [...byTable.entries()];
        const keptNameSets: Array<Set<string>> = [];
        for (const [, rows] of tables) {
          const names = new Set(rows.map(r => getFacts(r).nameKey).filter((k): k is string => Boolean(k)));
          const isDuplicateTable =
            names.size >= 3 &&
            keptNameSets.some(prev => {
              let overlap = 0;
              for (const n of names) if (prev.has(n)) overlap += 1;
              return overlap >= names.size * 0.8;
            });
          if (isDuplicateTable) {
            for (const r of rows) winners.delete(r);
          } else if (names.size > 0) {
            keptNameSets.push(names);
          }
        }
      }
    }

    // 4) Inside a single card shell separated by a direct <hr>, drop an unlinked/undetailed sibling
    // (e.g. a bilingual secondary block below <hr>) when another same-tag sibling in the same
    // small wrapper already carries a website link or structured business details.
    const hrSiblingDrop: Element[] = [];
    const hrParentsChecked = new Map<Element, boolean>();
    const hasSmallHrShell = (parent: Element): boolean => {
      const cached = hrParentsChecked.get(parent);
      if (cached !== undefined) return cached;
      let count = 0;
      let hasHr = false;
      for (let c = parent.firstElementChild; c; c = c.nextElementSibling) {
        count += 1;
        if (count > 5) {
          hrParentsChecked.set(parent, false);
          return false;
        }
        if (c.localName === 'hr') hasHr = true;
      }
      const ok = count >= 3 && hasHr;
      hrParentsChecked.set(parent, ok);
      return ok;
    };
    for (const node of winners) {
      const parent = node.parentElement;
      if (!parent || !hasSmallHrShell(parent)) continue;
      const f = getFacts(node);
      if (f.linked || f.hasBusinessDetail) continue;
      let hasDetailedSameTagSibling = false;
      for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
        if (child !== node && child.localName === node.localName && winners.has(child)) {
          const cf = getFacts(child);
          if (cf.linked || cf.hasBusinessDetail) {
            hasDetailedSameTagSibling = true;
            break;
          }
        }
      }
      if (hasDetailedSameTagSibling) {
        hrSiblingDrop.push(node);
      }
    }
    for (const drop of hrSiblingDrop) {
      winners.delete(drop);
      droppedHrSiblings.add(drop);
    }

    if (panels.size > 0) associatedPanels = panels;
  }

  const parents = new Set<Element>();
  for (const node of winners) {
    for (let p = node.parentElement; p; p = p.parentElement) {
      if (parents.has(p)) break;
      parents.add(p);
    }
  }
  // An enclosing list item can itself be a company. Other wrappers containing
  // winning members have no separate identity.
  const nodes = elements.filter(n => winners.has(n) && (!parents.has(n) || n.localName === 'li'));
  // Named items of other lists that are neither the members, their wrappers, nor inside a member.
  const insideWinner = (node: Element) => {
    for (let p: Element | null = node; p; p = p.parentElement) {
      if (winners.has(p) || droppedHrSiblings.has(p)) return true;
    }
    return false;
  };
  const stray = [...families.values()]
    .filter(f => {
      if (f === best) return false;
      if (!enhanced) return true;
      // Exclude ONLY provably filter/taxonomy/checkbox/category-count families; never drop plain-name member lists.
      if (f.named.length > 0 && f.named.filter(n => getFacts(n).isFilterLike).length >= f.named.length * 0.5) {
        return false;
      }
      return true;
    })
    .map(f => f.named.filter(n => !parents.has(n) && !insideWinner(n) && (!enhanced || !getFacts(n).isFilterLike)))
    .sort((a, b) => b.length - a.length)[0] ?? [];
  return { nodes, parents, stray, ...(associatedPanels ? { associatedPanels } : {}) };
}

export function directoryMemberNodes(
  scope: DirectoryContentScope,
  describe: (node: Element) => DirectoryMemberFacts,
  reviewedSelector?: string,
  enhanced = false,
): DirectoryMemberNodesResult {
  return runMemberNodeSelection(scope.elements, scope.excluded, describe, reviewedSelector, enhanced);
}
