/**
 * Long text-only menus copied across detail pages can consume the whole
 * offering output budget. Keep one complete copy. All other tasks and
 * evidence checks continue to see the original page.
 */
export function offeringPageBodies(
  pages: readonly { url: string; text: string; forOfferings: boolean; isHomepage?: boolean }[],
): Map<string, string> {
  const bodies = new Map<string, string>();
  const products = pages.filter(page => page.forOfferings);
  const first = products.find(page => page.isHomepage) ?? products[0];
  if (!first || products.length < 3 || new Set(products.map(p => p.url)).size !== products.length ||
      new Set(products.map(p => p.text)).size < 3 || first.text.includes('## Website evidence')) return bodies;

  try {
    if (new Set(products.map(page => new URL(page.url).origin)).size !== 1) return bodies;
  } catch {
    return bodies;
  }
  const lines = first.text.split('\n');
  const others = products.filter(p => p !== first).map(p => p.text.split('\n'));
  let shared = 0;
  const labels = new Set<string>();
  for (const line of lines) {
    if (!others.every(rows => rows[shared] === line)) break;
    const label = line.trim();
    // Never treat long paragraphs, headings, tables or sentences as menu labels.
    if (label.length > 64 || /[|\t]|[:：]\s*\d|^#|[.!?。！？]$/u.test(label)) break;
    if (label) labels.add(label);
    shared++;
  }
  if (labels.size < 32) return bodies;
  // Leave the last few shared lines for breadcrumbs and local product context.
  const offset = lines.slice(0, shared - 3).join('\n').length + 1;
  for (const page of products) {
    if (page === first) continue;
    const body = page.text.slice(offset);
    if (body.trim().length >= 200) bodies.set(page.url, body);
  }
  return bodies;
}
