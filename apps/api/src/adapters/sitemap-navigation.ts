import { highValuePage } from './static-page-evidence';

export function parseSitemapXml(xml: string, limit = Infinity): {
  locs: string[];
  isIndex: boolean;
} {
  const isIndex = /<sitemapindex[\s>]/i.test(xml);
  const locs: string[] = [];
  const re = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
  let m: RegExpExecArray | null;
  while (locs.length < limit && (m = re.exec(xml))) locs.push(m[1].trim());
  return { locs, isIndex };
}

/** At most one index child and one landing page. Only the separately read page is evidence. */
export async function sitemapEvidenceUrl(origin: string, roots: readonly string[],
  read: (url: string) => Promise<string | null>): Promise<string | undefined> {
  const sameOrigin = (raw: string) => {
    try {
      const u = new URL(raw);
      return u.origin === origin && !u.username && !u.password && !u.hash && raw.length <= 2000;
    } catch { return false; }
  };
  let url = roots.find(sameOrigin);
  for (let depth = 0; url && depth < 2; depth++) {
    const xml = await read(url);
    if (!xml || xml.length > 256_000 || /<!DOCTYPE|<!ENTITY/iu.test(xml) ||
        !/<(?:urlset|sitemapindex)[\s>]/iu.test(xml)) return;
    const { locs, isIndex } = parseSitemapXml(xml, 256);
    const allowed = locs.filter(sameOrigin);
    if (!isIndex) return allowed.find(path => new URL(path).pathname !== '/' && highValuePage(path));
    url = allowed[0];
  }
}
