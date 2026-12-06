// A family must first occur at least three times under one parent. Related
// lists on the same page may then contribute short groups (including subsidiaries).
const CONTAINERS = 'ul,ol,li,div,main,section,article,aside,table,tbody,body,dl,figure';
const EXCLUDED = 'header,footer,nav,[role="navigation"],[role="menubar"],[role="banner"],[role="contentinfo"],.site-header,.site-footer,.navigation,.main-menu,.sponsors,.sponsor,.social-links,template,noscript';
const SEMANTIC_MEMBER = '.member-card,.directory-member,[data-member-id]';

export function outsideDirectoryContent(node: Element) {
  return !!node.closest(EXCLUDED);
}

function classShape(node: Element) {
  // Ignore per-item ids and filter tags. Prefer a stable class common to the siblings.
  return [...node.classList].find(token => /^[a-z][a-z_-]{1,40}$/iu.test(token)) ?? '';
}

function familyKey(node: Element, parent: Element) {
  return [parent.localName, classShape(parent), node.localName, classShape(node)].join('/');
}

export function directoryMemberNodes(document: Document, describe: (node: Element) =>
  { named: boolean; linked: boolean; ambiguous: boolean }, reviewedSelector?: string) {
  const marker = reviewedSelector ? SEMANTIC_MEMBER + ',' + reviewedSelector : SEMANTIC_MEMBER;
  const families = new Map<string, { groups: Element[][]; accepted: Set<Element[]>; score: number }>();
  for (const parent of document.querySelectorAll(CONTAINERS)) {
    if (!parent.children.length || outsideDirectoryContent(parent)) continue;
    const groups = new Map<string, Element[]>();
    for (const node of parent.children) {
      if (!node.matches('li,article,div,section,tr,figure,dt,a') || outsideDirectoryContent(node)) continue;
      const key = familyKey(node, parent);
      const group = groups.get(key) ?? [];
      group.push(node);
      groups.set(key, group);
    }
    for (const [key, nodes] of groups) {
      const family = families.get(key) ?? { groups: [], accepted: new Set<Element[]>(), score: 0 };
      family.groups.push(nodes);
      families.set(key, family);
      if (nodes.length < 3) continue;
      // Same tag/classes are only a candidate. Require repeated inner structure
      // and evidence of separate, named organisations before ranking the family.
      const shapes = new Map<string, number>();
      for (const n of nodes) {
        const shape = n.firstElementChild?.localName ?? '#text';
        shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
      }
      if (Math.max(...shapes.values()) < 3) continue;
      let named = 0, linked = 0, ambiguous = 0;
      for (const node of nodes) {
        const facts = describe(node);
        named += Number(facts.named);
        linked += Number(facts.linked);
        ambiguous += Number(facts.ambiguous);
      }
      if (named >= nodes.length / 2 && (linked || nodes.some(node => node.matches(marker)))) {
        family.accepted.add(nodes);
        family.score += (named + linked * 2) * (named / nodes.length) / (1 + ambiguous / nodes.length);
      }
    }
  }
  const best = [...families.values()].filter(f => f.score > 0).sort((a, b) => b.score - a.score)[0];
  const winners = new Set<Element>();
  for (const group of best?.groups ?? []) {
    // A one-child wrapper around a winning list is not an additional member.
    if (!best?.accepted.has(group) && (group.length >= 3 || !group.some(n => describe(n).named))) continue;
    group.forEach(n => winners.add(n));
    if (group.length >= 3) {
      const first = group[0]!;
      const inner = new Set(group.map(n => n.firstElementChild?.localName));
      for (const peer of first.parentElement!.children) {
        if (peer.localName === first.localName && inner.has(peer.firstElementChild?.localName) &&
            !outsideDirectoryContent(peer) && describe(peer).named) winners.add(peer);
      }
    }
  }
  // Existing semantic member markup also covers directories with just 1–2 cards.
  for (const node of document.querySelectorAll(marker)) {
    if (!outsideDirectoryContent(node) && !node.querySelector(marker) &&
        ![...node.children].some(child => winners.has(child))) winners.add(node);
  }
  return [...document.querySelectorAll('li,article,div,section,tr,figure,dt,a')].filter(n => winners.has(n));
}
