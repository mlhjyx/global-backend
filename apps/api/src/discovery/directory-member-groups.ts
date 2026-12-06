const CONTAINERS = new Set('ul ol li div main section article aside table tbody body dl figure tr'.split(' '));
const ITEMS = new Set('li article div section tr td figure dt a'.split(' '));
const EXCLUDED = 'header,footer,nav,[role="navigation"],[role="menubar"],[role="banner"],[role="contentinfo"],.site-header,.site-footer,.navigation,.main-menu,.sponsors,.sponsor,.social-links,template,noscript';
// Side regions, unless they explicitly hold member cards.
const SIDE_REGIONS = 'aside,[role="complementary"]';
const SEMANTIC_MEMBER = '.member-card,.directory-member,[data-member-id]';
// Page furniture marked only by class or id (div.foot, div#site-nav, ...).
// Suffixed forms (footer-links, footer-widget, sidebar-widget, nav-links, sub-footer) included.
const FURNITURE_SUFFIX = String.raw`(?:[-_](?:links?|menus?|nav|list|items?|widgets?|col(?:umn)?s?|wrap(?:per)?|area|block|section|container|inner|bottom|top|content|row|bar))*`;
const FURNITURE_TOKEN = new RegExp(String.raw`^(?:(?:site|page|global|main|top|bottom|sub|pre)[-_]?)?(?:foot(?:er)?|nav(?:bar|igation)?|menu|menubar|sidebar|breadcrumbs?|cookie(?:[-_]?(?:bar|banner|notice|consent))?|copyright)${FURNITURE_SUFFIX}$|^(?:(?:site|page|global|main|top)[-_]?header|masthead)${FURNITURE_SUFFIX}$`, 'iu');
type Facts = { named: boolean; titled: boolean; linked: boolean; ambiguous: boolean; detail: boolean };
type Family = { groups: Element[][]; accepted: Set<Element[]>; score: number; linked: number; named: Element[] };

function classShape(node: Element) {
  return [...node.classList].find(token => /^[a-z][a-z_-]{1,40}$/iu.test(token)) ?? '';
}

export function directoryContentScope(document: Document) {
  const elements = [...document.querySelectorAll('*')];
  const excluded = new Set(document.querySelectorAll(EXCLUDED));
  for (const side of document.querySelectorAll(SIDE_REGIONS)) {
    if (!side.querySelector(SEMANTIC_MEMBER)) excluded.add(side);
  }
  const dialogs = new Set(document.querySelectorAll('[role="dialog"],.modal'));
  for (const node of elements) {
    if ([...node.classList, node.id].some(token => token && FURNITURE_TOKEN.test(token))) excluded.add(node);
    if (node.parentElement && excluded.has(node.parentElement)) excluded.add(node);
    if (node.parentElement && dialogs.has(node.parentElement)) dialogs.add(node);
  }
  return { elements, excluded, dialogs };
}

export function directoryMemberNodes({ elements, excluded }: ReturnType<typeof directoryContentScope>,
  describe: (node: Element) => Facts, reviewedSelector?: string) {
  const marker = reviewedSelector ? SEMANTIC_MEMBER + ',' + reviewedSelector : SEMANTIC_MEMBER;
  const families = new Map<string, Family>();
  for (const parent of elements) {
    if (excluded.has(parent) || !CONTAINERS.has(parent.localName)) continue;
    const container = parent.localName + '.' + classShape(parent);
    const groups = new Map<string, Element[]>();
    for (const node of parent.children) {
      if (!ITEMS.has(node.localName) || excluded.has(node)) continue;
      if (node.localName === 'tr' && !node.querySelector('td') && node.querySelector('th')) continue;
      const key = [container, node.localName, classShape(node)].join('/');
      const group = groups.get(key) ?? [];
      group.push(node);
      groups.set(key, group);
    }
    for (const [key, group] of groups) {
      const family = families.get(key) ?? { groups: [], accepted: new Set<Element[]>(), score: 0, linked: 0, named: [] };
      family.groups.push(group);
      families.set(key, family);
    }
  }
  for (const family of families.values()) {
    const pairs = family.groups.filter(g => g.length === 2);
    for (const group of family.groups) {
      // A two-column layout can repeat across rows. Single-child wrappers
      // supply no independent evidence of a list.
      if (group.length < 3 && !(group.length === 2 && pairs.length >= 3)) continue;
      const shapes = new Map<string, number>();
      for (const n of group) {
        const shape = n.firstElementChild?.localName ?? '#text';
        shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
      }
      if (group.length > 2 && Math.max(...shapes.values()) < 3) continue;
      const facts = group.map(describe);
      const named = facts.filter(f => f.named).length;
      const linked = facts.filter(f => f.linked || f.detail).length;
      if (named >= group.length / 2) family.named.push(...group.filter((_, index) => facts[index]!.named));
      if (named >= group.length / 2 && (linked || group.some(n => n.matches(marker)))) {
        family.accepted.add(group);
        family.linked += facts.filter(f => f.linked).length;
        family.score += (named + linked * 2) * named / (group.length + facts.filter(f => f.ambiguous).length);
      }
    }
  }
  // Same-site links (news, quick menus) never compete with a family that binds outside websites.
  // One outside link (a press story) does not make a list a member family.
  const best = [...families.values()].filter(f => f.score > 0)
    .sort((a, b) => Number(b.linked >= 2) - Number(a.linked >= 2) || b.score - a.score)[0];
  const winners = new Set<Element>();
  const bestItems = new Set<Element>();
  const acceptedShapes = new Set<string>();
  for (const group of best?.accepted ?? []) {
    group.forEach(n => {
      winners.add(n);
      bestItems.add(n);
      acceptedShapes.add(n.firstElementChild?.localName ?? '#text');
    });
    const first = group[0]!;
    const shapes = new Set(group.map(n => n.firstElementChild?.localName));
    for (const peer of first.parentElement!.children) {
      if (!winners.has(peer) && peer.localName === first.localName && shapes.has(peer.firstElementChild?.localName) &&
          !excluded.has(peer) && describe(peer).named) {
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
        const structuredGroup = n.localName === 'li' ||
          ((classShape(n) !== '' || classShape(n.parentElement!) !== '') &&
            acceptedShapes.has(n.firstElementChild?.localName ?? '#text'));
        if (structuredGroup && !excluded.has(n) && describe(n).named) {
          winners.add(n);
          bestItems.add(n);
        }
      }
    }
  }
  // Drill down 1-to-1 list/grid item wrappers when every member in the winning
  // family wraps one identically shaped inner card element.
  if (bestItems.size > 0) {
    const innerShapes = new Set<string>();
    const canDrill = [...bestItems].every(n => {
      if (n.localName === 'article' || n.matches(marker) || n.hasAttribute('data-country') ||
          n.hasAttribute('data-country-name') || n.hasAttribute('data-category') ||
          [...n.classList].some(t => t.startsWith('member_category-'))) return false;
      if (n.children.length !== 1) return false;
      const child = n.firstElementChild!;
      if (excluded.has(child) || !ITEMS.has(child.localName)) return false;
      if ((n.textContent ?? '').trim() !== (child.textContent ?? '').trim()) return false;
      const isCardChild = child.localName === 'article' || child.matches(marker) ||
        /(?:^|[\s_-])card(?:$|[\s_-])/iu.test(child.getAttribute('class') ?? '');
      if (!isCardChild) return false;
      innerShapes.add(child.localName + '.' + classShape(child));
      return innerShapes.size === 1 && (!describe(n).named || describe(child).named);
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
    if (node.matches(marker) && !node.querySelector(marker)) winners.add(node);
    // Subsidiaries are members in their own right, even a single one, but a plain
    // nested item (a product or service line) needs its own website or title.
    if (node.localName === 'li') {
      const parentMember = node.parentElement?.closest('li');
      const facts = parentMember && winners.has(parentMember) ? describe(node) : undefined;
      if (facts?.named && (facts.linked || facts.titled)) winners.add(node);
    }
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
    for (let p: Element | null = node; p; p = p.parentElement) if (winners.has(p)) return true;
    return false;
  };
  const stray = [...families.values()].filter(f => f !== best)
    .map(f => f.named.filter(n => !parents.has(n) && !insideWinner(n)))
    .sort((a, b) => b.length - a.length)[0] ?? [];
  return { nodes, parents, stray };
}
