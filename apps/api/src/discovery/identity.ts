/**
 * 身份解析（PRD 8.8）：确定性规则优先 —— 域名精确匹配 > 名称+国家规范化。
 * 纯函数，可测试；匹配规则名记入 identity_link.match_rule 供审计。
 */
import { createHash } from 'node:crypto';
import type { ProviderContactRecord } from './provider-contract';
import { companyChannelKey, companyRegistryKey, contactRowKey } from './contact-freeze';
import { registryPointValues } from './person-binding';

const LEGAL_SUFFIXES =
  /(?<!\p{L})(?:gmbh|ag|kg|kgaa|ohg|mbh|e\.?v\.?|co\.?|ltd\.?\s*şti\.?|ltd\.?|llc|llp|inc\.?|corp\.?|s\.?a\.?|s\.?r\.?l\.?|b\.?v\.?|n\.?v\.?|v\.?o\.?f\.?|oy|ab|as|plc|pty|limited|company|holdings?|sdn\.?\s*bhd\.?|bhd\.?|berhad|ltda\.?|eireli|a\.?ş\.?|şti\.?|ltée|ltee)(?!\p{L})|有限公司|株式会社|주식회사/giu;

export function normalizeDomain(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || /^(?:mailto|tel|javascript|data|ftp|file|sms|whatsapp):/u.test(trimmed)) {
    return null;
  }
  let d = trimmed.replace(/^https?:\/\//, '').replace(/^www\./, '');
  d = d.split(/[/?#]/)[0]!.replace(/:\d+$/, '').replace(/\.+$/, '');
  return d || null;
}

export function normalizeCompanyName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(LEGAL_SUFFIXES, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface IdentityKey {
  dedupeKey: string;
  matchRule: 'domain_exact' | 'identifier_exact' | 'name_country';
}

/** provider 标识（税号/注册号/LEI…）；scheme 命名空间隔离 id 体系。 */
export interface CompanyIdentifier {
  scheme: string;
  value: string;
}

/** 归一 provider 标识：scheme 小写 + 值剥非字母数字（"DE 291499156"→"de291499156"）；空值 → null。 */
export function normalizeIdentifier(id?: CompanyIdentifier | null): string | null {
  if (!id) return null;
  const value = id.value.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  if (!value) return null;
  return `${id.scheme.toLowerCase()}:${value}`;
}

/**
 * name_country 去重键。消费方（公司物化快照契约）要求键为 ASCII
 * （`^[a-z][a-z0-9._:-]{0,255}$`）：纯 ASCII 名保持可读的 `n:<name>:<country>`；
 * 名称含空格/非 ASCII（"müller gmbh"、中文名）时改用 `n:h<sha256>` 形式——
 * 键只参与相等比较（无反向解析），等值语义与稳定性不变。
 * （2026-11-06 真实 run：中文名录公司名让 canonicalize 阶段的物化契约 INVALID 拒绝整批。）
 */
function nameCountryDedupeKey(normalizedName: string, country: string): string {
  const namePart = /^[a-z0-9._-]+$/.test(normalizedName)
    ? `n:${normalizedName}`
    : `n:h${createHash('sha256').update(normalizedName).digest('hex')}`;
  return `${namePart}:${country}`;
}

export function companyIdentity(rec: {
  name: string;
  domain?: string | null;
  country?: string | null;
  identifier?: CompanyIdentifier | null;
}): IdentityKey {
  const domain = normalizeDomain(rec.domain);
  if (domain) return { dedupeKey: `d:${domain}`, matchRule: 'domain_exact' };
  // §8.4：无域名但有 provider 标识（税号/注册号）→ 按 id 归一，防同名同国不同实体误并；
  // 无域名的 TED 中标方常见。scheme 命名空间隔离，绝不跨 id 体系（ted-natid ≠ lei）串号。
  const id = normalizeIdentifier(rec.identifier);
  if (id) return { dedupeKey: `id:${id}`, matchRule: 'identifier_exact' };
  return {
    dedupeKey: nameCountryDedupeKey(normalizeCompanyName(rec.name), (rec.country ?? '').toLowerCase()),
    matchRule: 'name_country',
  };
}

export function contactSuppressionKeys(contact: ProviderContactRecord, companyId: string, adapter: string): string[] {
  const keys = registryPointValues(adapter, contact.externalIds).map(id => companyRegistryKey(companyId, id));
  if (contact.expectedContactId) keys.push(contactRowKey(contact.expectedContactId));
  if (contact.phone) keys.push(companyChannelKey(companyId, { type: 'phone', value: contact.phone }));
  if (contact.linkedin) keys.push(companyChannelKey(companyId, { type: 'linkedin', value: contact.linkedin }));
  return keys;
}
