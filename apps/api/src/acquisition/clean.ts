import { createHash } from 'node:crypto';
import { canonicalDomain } from '../discovery/canonical-domain';
import { normalizeCountryValue } from '../discovery/company-normalization';

export const MONITORED_COMPANY_PARSER_VERSION = 'acquisition/company-v2';

/**
 * 采集数据清洗（源无关）。把适配器返回的原始记录洗成规范、去噪、可 diff 的结构：
 * 归一域名、规整名称、校验邮箱/电话、去重产品，并**给邮箱分级**（职能 vs 人名）供合规门用。
 * 产出 contentHash（清洗后内容指纹）作为增量 diff 的判据。
 */

/** 适配器返回的原始实体（源特定字段塞 fields）。 */
export interface RawSourceEntity {
  externalId: string;
  name: string;
  website?: string;
  country?: string;
  fields?: Record<string, unknown>;
}

export interface CleanedEntity {
  externalId: string;
  name: string;
  domain?: string;
  country?: string;
  cleaned: Record<string, unknown>;
  contentHash: string;
  contact: { email?: string; phone?: string; name?: string; title?: string };
  /** 清洗后是否含可识别自然人的联系方式（人名邮箱/直拨）→ 触发 GDPR 合规门 */
  personalData: boolean;
}

// 职能邮箱本地部分（非个人数据，GDPR Recital 14 豁免）——**白名单**：只有明确的职能别名判 role，
// 未知一律保守判 personal（含单词名如 max@/jane@，防常见个人邮箱绕过 GDPR 隔离门）。
const ROLE_LOCALPARTS = new Set([
  'info', 'sales', 'contact', 'kontakt', 'office', 'mail', 'email', 'hello', 'hallo',
  'service', 'support', 'vertrieb', 'verkauf', 'anfrage', 'enquiry', 'enquiries', 'inquiry',
  'marketing', 'admin', 'welcome', 'team', 'press', 'presse', 'export', 'import', 'shop',
  'orders', 'order', 'bestellung', 'purchasing', 'procurement', 'einkauf', 'buy',
  'hr', 'jobs', 'job', 'career', 'careers', 'recruiting', 'recruitment', 'bewerbung',
  'accounts', 'accounting', 'billing', 'invoice', 'invoicing', 'finance', 'buchhaltung',
  'help', 'helpdesk', 'webmaster', 'postmaster', 'abuse', 'privacy', 'legal', 'dpo',
  'compliance', 'quality', 'qa', 'rfq', 'quote', 'quotes', 'reception', 'empfang', 'zentrale',
  'general', 'main', 'company', 'all', 'newsletter', 'noreply', 'mailbox',
]);
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export function cleanName(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

export function cleanEmail(raw?: string | null): { value: string; kind: 'role' | 'personal' } | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (!EMAIL_RE.test(v)) return null;
  const local = v.split('@')[0];
  // 白名单：明确职能别名（或去掉数字/分隔后是职能别名，如 sales2 / info-eu）→ role；其余一律 personal（GDPR 保守）
  const bare = local.replace(/[._-]?\d+$/, '').replace(/[._-](eu|us|de|uk|global|team)$/i, '');
  const isRole =
    ROLE_LOCALPARTS.has(local) ||
    ROLE_LOCALPARTS.has(bare) ||
    /^(no-?reply|do-?not-?reply|newsletter|mailbox|postmaster|webmaster)$/.test(local);
  return { value: v, kind: isRole ? 'role' : 'personal' };
}

export function cleanPhone(raw?: string | null): string | null {
  if (!raw) return null;
  const v = raw.replace(/[^\d+]/g, '');
  const digits = v.replace(/\D/g, '');
  return digits.length >= 6 && digits.length <= 15 ? v : null;
}

export function cleanStringList(raw: unknown, cap = 20): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of raw) {
    const s = typeof x === 'string' ? x.trim() : typeof x === 'object' && x && 'name' in x ? String((x as { name?: unknown }).name ?? '').trim() : '';
    const key = s.toLowerCase();
    if (s && !seen.has(key)) {
      seen.add(key);
      out.push(s);
      if (out.length >= cap) break;
    }
  }
  return out;
}

/** 稳定序列化后哈希——字段值相同则 hash 相同（供增量 diff 判"是否变化"）。 */
export function contentHashOf(obj: Record<string, unknown>): string {
  return createHash('sha256').update(stableStringify(obj)).digest('hex');
}

function stableStringify(o: unknown): string {
  if (Array.isArray(o)) return `[${o.map(stableStringify).join(',')}]`;
  if (o && typeof o === 'object') {
    const keys = Object.keys(o as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${k}:${stableStringify((o as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(o ?? null);
}

/**
 * 把原始实体洗成 CleanedEntity。cleaned 里保留归一后的字段（命名空间由调用方在 fields 里给），
 * 但 email/phone/products 走本模块的清洗器统一处理并分级。
 */
export function cleanEntity(raw: RawSourceEntity): CleanedEntity | null {
  const name = companyText(raw.name, 256);
  if (!name || !/^[A-Za-z0-9_-]{1,128}$/.test(raw.externalId)) return null;
  const domain = typeof raw.website === 'string' ? canonicalDomain(raw.website) ?? undefined : undefined;
  const country = normalizeCountryValue(raw.country) ?? companyText(raw.country, 128);
  const f = raw.fields ?? {};

  const email = cleanEmail(typeof f.email === 'string' ? f.email : undefined);
  const phone = typeof f.phone === 'string' ? f.phone.slice(0, 128).trim() : undefined;
  const products = cleanStringList(f.products)
    .flatMap((value) => companyText(value, 256) ?? [])
    .sort();

  const cleaned = pruneUndefined({
    stand: companyText(f.stand, 128),
    hall: companyText(f.hall, 128),
    products: products.length ? products : undefined,
    hiring: f.hiring === true ? true : undefined,
    source_fair: companyText(f.source_fair, 128),
    source_kind: companyText(f.source_kind, 128),
  });
  const contentHash = contentHashOf({ version: 'monitored-company/v2', name, domain, country, cleaned });
  return {
    externalId: raw.externalId, name, domain, country, cleaned, contentHash,
    contact: {
      email: email?.value, phone,
      name: companyText(f.contact_name, 256), title: companyText(f.contact_title, 256),
    },
    personalData: email?.kind === 'personal',
  };
}

function companyText(value: unknown, cap: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = cleanName(value);
  if (!text || [...text].length > cap || /[@\p{Cc}]|[+][0-9][0-9 ()-]{5,}/u.test(text)) return undefined;
  return text;
}

function pruneUndefined(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
}
