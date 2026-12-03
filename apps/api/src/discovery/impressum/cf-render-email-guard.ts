/**
 * C1b（2026-12-03）：渲染路径上的 Cloudflare 混淆邮箱同样不入库。
 *
 * 浏览器渲染（Crawl4AI `/crawl`、`/md`）会执行 Cloudflare 自己的 email-decode 脚本，脚本解码后还会删掉
 * 自己的 `<script>` 标签，渲染结果里的地址已是明文，看不出原来被混淆过。Crawl4AI 0.9.5 对网络请求不开放
 * 按 URL 拦脚本（`js_code`/`init_scripts` 直接 400，声明式 `block_resources` 只认
 * image/stylesheet/font/media，`avoid_ads` 是固定的广告域名表），关掉 JavaScript 又会让 SPA 页面整页失效，
 * 所以在代码侧兜底：
 *
 * - 同一页面的原始 HTML（普通 HTTP，不执行脚本）有 CF 标记时，渲染结果里只留原始 HTML 中本来就以明文出现的
 *   地址（正文、mailto、JSON-LD、实体编码、`[at]` 文字混淆），其余地址换成 Cloudflare 自己的占位文字
 *   {@link CF_WITHHELD_EMAIL_PLACEHOLDER}，由调用方计数；
 * - 原始 HTML 没有 CF 标记时，渲染结果原样使用（普通页、SPA 由 JS 注入的明文地址都不受影响）；
 * - 全程不解码 CF 密文，也不拿密文做比对，只看原始 HTML 里有没有明文。
 */
import { decodeHtmlEntities, stripHtml } from '../../adapters/html-visible-text';
import { countCfObfuscatedEmails, decodeObfuscatedEmails } from './impressum-extract';

/** Cloudflare 在不执行脚本时显示的占位文字；渲染后才出现的地址换成它，下游抽取器不会把它当地址。 */
export const CF_WITHHELD_EMAIL_PLACEHOLDER = '[email protected]';

const MAX_SCAN_CHARS = 3_000_000;
// `@` 的常见写法：字面量、数字实体、命名实体、百分号编码（mailto 链接里）。
const AT_FORM = String.raw`@|&#0*64;|&#x0*40;|&commat;|%40`;
// 量词全部有界（local ≤64、label ≤63），长串 minified JS 上不会二次回溯。
const ADDRESS_RE = new RegExp(
  String.raw`(?<local>[A-Za-z0-9._%+-]{1,64})(?:${AT_FORM})` +
    String.raw`(?<domain>[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,63})`,
  'giu',
);
// 与 contact-extractor 一致：logo@2x.png 这类资源名不是地址，不替换也不计数。
const ASSET_RE = /\.(?:png|jpe?g|gif|svg|webp|css|js)$/iu;
const MAILTO_HREF_RE = /mailto:([^"'<>\s]{1,512})/giu;

function addressOf(groups: Record<string, string | undefined> | undefined): string | null {
  const local = groups?.local;
  const domain = groups?.domain;
  if (!local || !domain) return null;
  const address = `${local}@${domain}`.toLowerCase();
  return ASSET_RE.test(address) ? null : address;
}

function collectAddresses(source: string, into: Set<string>): void {
  for (const match of source.matchAll(ADDRESS_RE)) {
    const address = addressOf(match.groups);
    if (address) into.add(address);
  }
}

/** 渲染结果里是否出现了任何地址形态（判断“没有原始对照”的页面是否值得记一笔）。 */
export function hasEmailAddressToken(content: string): boolean {
  for (const match of content.slice(0, MAX_SCAN_CHARS).matchAll(ADDRESS_RE)) {
    if (addressOf(match.groups)) return true;
  }
  return false;
}

/**
 * 原始 HTML 里以明文出现的全部地址（小写）：字面量（正文、属性、JSON-LD）、实体编码、mailto 百分号编码、
 * `[at]/[dot]` 文字混淆。CF 混淆的地址在原始 HTML 里只有十六进制密文，不会出现在这里。
 */
export function plainEmailsInRawHtml(rawHtml: string): Set<string> {
  const bounded = rawHtml.slice(0, MAX_SCAN_CHARS);
  const plain = new Set<string>();
  collectAddresses(bounded, plain);
  collectAddresses(decodeHtmlEntities(bounded), plain);
  for (const match of bounded.matchAll(MAILTO_HREF_RE)) {
    try {
      collectAddresses(decodeURIComponent(decodeHtmlEntities(match[1]!)), plain);
    } catch {
      // 坏的百分号编码不是地址。
    }
  }
  for (const address of decodeObfuscatedEmails(stripHtml(bounded))) plain.add(address);
  return plain;
}

export interface CfRenderEmailGuard {
  /**
   * 把渲染结果（HTML 或 markdown）里原始 HTML 没有明文的地址换成占位文字。
   * 被换掉的地址（小写）加进 `withheld`，只用于计数，调用方不得记录或保存。
   */
  apply(rendered: string, withheld: Set<string>): string;
}

/**
 * 按同一页面的原始 HTML 建兜底。原始 HTML 没有 CF 标记（或拿不到）时返回 null，渲染结果照常使用；
 * 拿不到原始 HTML 的页面是否记为“无原始对照”，由调用方决定。
 */
export function cfRenderEmailGuard(rawHtml: string | null | undefined): CfRenderEmailGuard | null {
  if (!rawHtml || countCfObfuscatedEmails(rawHtml) === 0) return null;
  const plain = plainEmailsInRawHtml(rawHtml);
  return {
    apply(rendered, withheld) {
      return rendered.replace(ADDRESS_RE, (...args: unknown[]) => {
        const match = args[0] as string;
        const groups = args[args.length - 1] as Record<string, string | undefined>;
        const address = addressOf(groups);
        if (!address || plain.has(address)) return match;
        withheld.add(address);
        return CF_WITHHELD_EMAIL_PLACEHOLDER;
      });
    },
  };
}
