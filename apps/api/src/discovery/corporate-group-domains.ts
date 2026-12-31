import { parse } from 'tldts';

const FREE_WEBMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'yahoo.com', 'yahoo.de', 'yahoo.it', 'yahoo.fr', 'yahoo.es', 'yahoo.co.uk', 'yahoo.co.jp',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com',
  'gmx.de', 'gmx.net', 'gmx.at', 'gmx.ch', 'web.de', 't-online.de', 'freenet.de',
  'libero.it', 'virgilio.it', 'tiscali.it', 'alice.it', 'tin.it', 'pec.it',
  'orange.fr', 'wanadoo.fr', 'free.fr', 'sfr.fr', 'laposte.net',
  'uol.com.br', 'bol.com.br', 'terra.com.br', 'ig.com.br',
  'qq.com', '163.com', '126.com', 'sina.com', 'foxmail.com', 'yeah.net',
  'yandex.ru', 'mail.ru', 'naver.com', 'daum.net', 'zoho.com',
]);

export function normalizeDomainHost(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  if (/^https?:\/\//iu.test(value)) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  value = value.replace(/^www\./u, '').replace(/\.+$/u, '');
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u.test(value)) {
    return null;
  }
  return value;
}

export function isFreeWebmailDomain(domain: string): boolean {
  const norm = normalizeDomainHost(domain);
  return norm !== null && FREE_WEBMAIL_DOMAINS.has(norm);
}

/** 使用 PSL 的公共与私有后缀，避免将不同托管租户视为同一企业。 */
export function splitRegistrableDomain(domain: string): { root: string; suffix: string; registrable: string } | null {
  const host = normalizeDomainHost(domain);
  if (!host) return null;
  const { domain: registrable, domainWithoutSuffix: root, publicSuffix: suffix } =
    parse(host, { allowPrivateDomains: true });
  if (!registrable || !root || !suffix) return null;
  return { root, suffix, registrable };
}

/** 跨注册域必须核验别名。品牌词根、连字符和公司后缀相似均不能证明归属。 */
export function isSameCorporateGroupDomain(
  candidateDomain: string,
  companyDomain: string,
  verifiedAliasDomains?: readonly string[],
): boolean {
  const candidate = normalizeDomainHost(candidateDomain);
  if (!candidate) return false;
  const candidateParts = splitRegistrableDomain(candidate);
  const companyParts = splitRegistrableDomain(companyDomain);
  if (!candidateParts || !companyParts ||
      FREE_WEBMAIL_DOMAINS.has(candidateParts.registrable) ||
      FREE_WEBMAIL_DOMAINS.has(companyParts.registrable)) return false;
  if (candidateParts.registrable === companyParts.registrable) return true;
  return verifiedAliasDomains?.some((alias) => normalizeDomainHost(alias) === candidate) ?? false;
}
