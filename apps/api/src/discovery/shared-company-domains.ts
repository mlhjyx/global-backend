import { parse } from 'tldts';
import { isBlockedNonCompanyDomain } from '../shared-facts/entity-graph-types';
import { isFreeWebmailDomain, normalizeDomainHost } from './corporate-group-domains';
import { DIRECTORY_WEBSITE_NOISE_DOMAINS } from './directory-record-cleaner';
import { isDirectoryFallbackBlockedHost } from './source-policy-scope';

/**
 * 共享/非独立企业域名清单（M3 防护）：
 * 复用仓内已有的免费邮箱表（FREE_WEBMAIL_DOMAINS）、目录黑名单（DIRECTORY_FALLBACK_BLOCKED_DOMAINS）、
 * 共享实体图阻断表（NON_COMPANY_DOMAIN_BLOCKLIST）与名录噪声域表（DIRECTORY_WEBSITE_NOISE_DOMAINS），
 * 并补充建站托管子域、短链与多租户平台域，防止共享域名把无关展商联系人挂到同一家公司。
 */
const EXTRA_SHARED_HOSTED_DOMAINS: ReadonlySet<string> = new Set([
  ...DIRECTORY_WEBSITE_NOISE_DOMAINS,
  'fb.com',
  'fb.me',
  'youtu.be',
  'weibo.com',
  'wechat.com',
  'vk.com',
  'line.me',
  'linktr.ee',
  'carrd.co',
  'bit.ly',
  'tinyurl.com',
  't.co',
  'goo.gl',
  'wix.com',
  'wixsite.com',
  'wixstudio.io',
  'wordpress.com',
  'wordpress.org',
  'wp.me',
  'wp.com',
  'blogspot.com',
  'blogspot.co.uk',
  'blogspot.de',
  'blogspot.it',
  'blogspot.fr',
  'blogspot.es',
  'squarespace.com',
  'weebly.com',
  'jimdo.com',
  'jimdosite.com',
  'jimdofree.com',
  'webnode.com',
  'webnode.page',
  'myshopify.com',
  'shopify.com',
  'mybigcommerce.com',
  'bigcommerce.com',
  'odoo.com',
  'company.site',
  'sites.google.com',
  'business.site',
  'github.io',
  'gitlab.io',
  'pages.dev',
  'netlify.app',
  'vercel.app',
  'herokuapp.com',
  'web.app',
  'firebaseapp.com',
  'godaddysites.com',
  'site123.me',
  'cargo.site',
  'strikingly.com',
  'mystrikingly.com',
  'tilda.ws',
  'ueniweb.com',
  'hs-sites.com',
  'hubspotpagebuilder.com',
  'webs.com',
  'zohosites.com',
  'wpcomstaging.com',
  'hostingersite.com',
  '10web.site',
  'myportfolio.com',
  'canva.site',
  'notion.site',
  'substack.com',
  'medium.com',
  'tumblr.com',
  '1688.com',
  'alibaba.com',
  'aliexpress.com',
  'made-in-china.com',
  'globalsources.com',
  'indiamart.com',
  'tradeindia.com',
  'exportersindia.com',
  'ec21.com',
  'tradekey.com',
]);

const SHARED_MULTI_TLD_BRAND_RE =
  /^(?:amazon|ebay|yahoo|hotmail|outlook|live|blogspot|google|yelp|glassdoor|indeed)\.[a-z]{2,3}(?:\.[a-z]{2})?$/u;

function hostMatchesDomainSet(host: string, set: ReadonlySet<string>): boolean {
  if (set.has(host)) return true;
  for (const blocked of set) {
    if (host.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

/**
 * 判断一个域名是否属于公共邮箱、社媒、电商/B2B 平台、建站托管或 PSL 私有子域。
 * 命中时不得用于跨源域名匹配或平台联系人投影。
 */
export function isSharedOrNonCompanyDomain(raw: string | null | undefined): boolean {
  const host = normalizeDomainHost(raw);
  if (!host) return false;
  if (isFreeWebmailDomain(host)) return true;
  if (isDirectoryFallbackBlockedHost(host)) return true;
  if (isBlockedNonCompanyDomain(host)) return true;
  if (hostMatchesDomainSet(host, EXTRA_SHARED_HOSTED_DOMAINS)) return true;
  if (SHARED_MULTI_TLD_BRAND_RE.test(host)) return true;

  const parsed = parse(host, { allowPrivateDomains: true });
  // PSL private domains cover multi-tenant hosting roots such as *.wixsite.com,
  // *.github.io, *.netlify.app, *.blogspot.*, *.myshopify.com, *.cloudfront.net.
  if (parsed.isPrivate || parsed.isIp || !parsed.domain) return true;
  if (parsed.domain) {
    if (
      isFreeWebmailDomain(parsed.domain) ||
      isDirectoryFallbackBlockedHost(parsed.domain) ||
      isBlockedNonCompanyDomain(parsed.domain) ||
      EXTRA_SHARED_HOSTED_DOMAINS.has(parsed.domain) ||
      SHARED_MULTI_TLD_BRAND_RE.test(parsed.domain)
    ) {
      return true;
    }
  }
  return false;
}
