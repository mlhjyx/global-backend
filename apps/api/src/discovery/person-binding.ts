import { Prisma } from '@prisma/client';
import { parsePhoneNumberFromString, type NumberType } from 'libphonenumber-js/max';
import { blindContactKey, blindContactKeyCandidates, encryptPiiCandidates, PII_PURPOSE } from '../compliance/pii-crypto';
import { classifyContactEmail, isBusinessRoleMailbox, isCompanyRoleAlias, isRecruitmentMailbox } from './contact-classifier';
import { safeNonSocialSourceUrl } from './contact-provenance';
import { canonicalizeSuppressionValue } from './suppression-value';
import { personNameKeyVariants } from './person-name';

export interface IdentityPoint {
  id: string;
  type: string;
  value: string;
  sourceType?: string | null;
  phoneType?: string | null;
  status?: string;
  verificationState?: string;
  catchAllClass?: string | null;
  verifiedAt?: Date | null;
  emailType?: string | null;
  verificationMethod?: string | null;
  sourceUrl?: string | null;
}

export interface PersonObservation {
  fullName: string;
  title?: string | null;
  primarySourceUrl?: string | null;
  contactPoints: IdentityPoint[];
  exclusivePointIds: ReadonlySet<string>;
}

// The registry issues opaque, case-sensitive officer IDs. Provider record IDs
// derived from a name, a page URL or a publication number identify observations.
export function registryPointValues(adapter: string, ids?: { scheme: string; value: string }[]): string[] {
  if (adapter !== 'companies_house') return [];
  return [...new Set((ids ?? []).filter(id => id.scheme === 'uk-ch-officer' &&
    /^[A-Za-z0-9_-]{1,128}$/u.test(id.value)).map(id => id.scheme + ':' + id.value))];
}

export function registryIds(person: PersonObservation): string[] {
  return [...new Set(person.contactPoints.filter(p => p.type === 'external_id' &&
    ['directory', 'legacy_unclassified', 'provider'].includes(p.sourceType ?? '') && /^uk-ch-officer:[A-Za-z0-9_-]{1,128}$/u.test(p.value)).map(p => p.value))];
}

export function similarNames(a: string, b: string): boolean {
  const forms = (name: string) => {
    const raw = name.normalize('NFC').trim().toLowerCase().replace(/[-‐‑]/gu, ' ');
    return [...new Set([raw, ...personNameKeyVariants(raw)])].filter(Boolean).map(v => v.split(/\s+/u));
  };
  return forms(a).some(left => forms(b).some(right => {
    if ([...left].sort().join(' ') === [...right].sort().join(' ')) return true;
    if (left.length < 2 || right.length < 2 || left.at(-1) !== right.at(-1)) return false;
    const first = left[0]!, other = right[0]!;
    return first === other || (first.length === 1 && other.startsWith(first)) ||
      (other.length === 1 && first.startsWith(other));
  }));
}

export function normalizedChannel(type: string, value: string): string | null {
  if (type === 'linkedin') {
    const slug = /^https:\/\/(?:(?:www|[a-z]{2})\.)?linkedin\.com\/in\/([a-z0-9_-]+)\/?$/iu.exec(value.trim())?.[1];
    return slug ? 'https://www.linkedin.com/in/' + slug.toLowerCase() : null;
  }
  return canonicalizeSuppressionValue(type, value);
}

/**
 * 领英个人主页 URL 归一（同公司姓名去重与身份冲突比对用）：
 * 优先走标准 `/in/<slug>` 归一，回退兼容 `/pub/...`、百分比编码或国家子域变体。
 */
export function normalizedLinkedinForIdentity(raw: string): string | null {
  const strict = normalizedChannel('linkedin', raw);
  if (strict) return strict;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase().replace(/\.$/u, '');
    if (!/(?:^|\.)linkedin\.(?:com|cn)$/u.test(host)) return null;
    const path = parsed.pathname.replace(/\/+/gu, '/').replace(/\/$/u, '').toLowerCase();
    if (!/^\/(?:in|pub|mwlite\/in|profile\/view|sales\/(?:people|lead)|talent\/profile)(?:\/|$)/u.test(path)) {
      return null;
    }
    return `https://www.linkedin.com${path}`;
  } catch {
    return null;
  }
}

export function observedPersonEmails(person: PersonObservation): string[] {
  const out = new Set<string>();
  for (const p of person.contactPoints) {
    if (p.type !== 'email') continue;
    if (p.sourceType === 'pattern_guess' || p.verificationMethod === 'pattern_guess') continue;
    const value = normalizedChannel('email', p.value);
    if (value) out.add(value);
  }
  return [...out];
}

/** 仅返回已观测（非盲猜）且为个人邮箱（排除 info@/sales@ 等公共职能箱与招聘箱）的规范化地址。 */
export function observedPersonalEmails(person: PersonObservation): string[] {
  return observedPersonEmails(person).filter((email) => isPersonalMailbox(email));
}

const NON_PERSONAL_PHONE_TYPES: ReadonlySet<NumberType> = new Set([
  'FIXED_LINE',
  'TOLL_FREE',
  'PREMIUM_RATE',
  'SHARED_COST',
  'VOIP',
  'UAN',
  'PAGER',
  'VOICEMAIL',
]);

/**
 * 判断一条电话联系点是否为个人手机号（用于同公司同名冲突判定）：
 *  - 明确标 `mobile` 为 true；明确标 `landline`/`voip` 或经 libphonenumber-js 识别为固话/总机/免费号等非移动号码为 false；
 *  - 未标 `phoneType` 且非固话/总机类号码（覆盖移动号及测试段如 +44 7700 900xxx）按个人手机号计。
 */
export function isPersonalMobilePhone(raw: string, dbPhoneType?: string | null): boolean {
  const normalized = normalizedChannel('phone', raw);
  if (!normalized) return false;
  if (dbPhoneType === 'mobile') return true;
  if (dbPhoneType === 'landline' || dbPhoneType === 'voip') return false;
  const parsed = parsePhoneNumberFromString(normalized);
  const detected = parsed?.getType();
  if (detected && NON_PERSONAL_PHONE_TYPES.has(detected)) return false;
  return true;
}

export function observedPersonalPhones(person: PersonObservation): string[] {
  const out = new Set<string>();
  for (const p of person.contactPoints) {
    if (p.type !== 'phone') continue;
    if (!isPersonalMobilePhone(p.value, p.phoneType)) continue;
    const value = normalizedChannel('phone', p.value);
    if (value) out.add(value);
  }
  return [...out];
}

export function observedPersonLinkedinUrls(person: PersonObservation): string[] {
  const out = new Set<string>();
  for (const p of person.contactPoints) {
    if (p.type !== 'linkedin') continue;
    const value = normalizedLinkedinForIdentity(p.value);
    if (value) out.add(value);
  }
  return [...out];
}

/** 非社媒来源页 URL 归一键（忽略 www、大小写主机名、尾斜杠与 fragment），用于判断两次观测是否来自同一页面。 */
export function normalizeSourcePageKey(raw: string | null | undefined): string | null {
  const safe = safeNonSocialSourceUrl(raw);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    const host = parsed.hostname.toLowerCase().replace(/^www\./u, '');
    const pathname = parsed.pathname.replace(/\/+$/u, '') || '/';
    return `${host}${pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function personObservedPages(person: PersonObservation): Set<string> {
  const pages = new Set<string>();
  const primary = normalizeSourcePageKey(person.primarySourceUrl);
  if (primary) pages.add(primary);
  for (const p of person.contactPoints) {
    const page = normalizeSourcePageKey(p.sourceUrl);
    if (page) pages.add(page);
  }
  return pages;
}

export type PersonalChannel = { type: 'email' | 'phone' | 'linkedin'; value: string };

export function verifiedChannels(person: PersonObservation): PersonalChannel[] {
  const result: PersonalChannel[] = [];
  for (const p of person.contactPoints) {
    if (!person.exclusivePointIds.has(p.id) || p.verificationState !== 'VALID' || p.status !== 'VALID' || !p.verifiedAt) continue;
    if (p.sourceType === 'pattern_guess') continue;
    const value = normalizedChannel(p.type, p.value);
    if (!value) continue;
    if (p.type === 'email' && p.catchAllClass === 'not_catch_all' &&
        ['personal','other'].includes(p.emailType ?? '') && isPersonalMailbox(value))
      result.push({ type: 'email', value });
    if (p.type === 'phone' && p.phoneType === 'mobile') result.push({type: 'phone', value});
    if (p.type === 'linkedin') result.push({type: 'linkedin', value});
  }
  return result;
}

export function carriesChannel(person: PersonObservation, channel: PersonalChannel): boolean {
  return person.contactPoints.some(p => p.type === channel.type &&
    normalizedChannel(p.type, p.value) === channel.value);
}

export function sameChannel(a: PersonalChannel, b: PersonalChannel): boolean {
  return a.type === b.type && a.value === b.value;
}

export function isPersonalMailbox(email: string): boolean {
  const kind = classifyContactEmail(email).emailType;
  const local = email.toLowerCase().split('@')[0]!.split('+')[0]!;
  return (kind === 'personal' || kind === 'other') && email.includes('@') &&
    !isBusinessRoleMailbox(email) && !isRecruitmentMailbox(email) &&
    !local.split(/[._-]/u).some(part => isCompanyRoleAlias(part) || isBusinessRoleMailbox(part + '@example.org'));
}

function registryObservationKey(contactId: string, value: string) {
  return JSON.stringify(['companies-house/officer/v1', contactId, value]);
}

/** Only the registry adapter admits officer IDs. Authenticate its observations
 * independently of editable evidence and bind each signature to its tenant and row. */
export async function recordRegistryObservation(tx: Prisma.TransactionClient, ws: string, contactId: string, value: string) {
  const [catalog] = await tx.$queryRaw<{ready:boolean}[]>`SELECT to_regclass('public.contact_registry_observation') IS NOT NULL AS ready`;
  if (!catalog?.ready) return;
  const proof = blindContactKey(registryObservationKey(contactId,value),{workspaceId:ws,purpose:PII_PURPOSE.CONTACT_DEDUPE_KEY});
  await tx.$executeRaw`INSERT INTO contact_registry_observation(workspace_id,contact_id,value,proof)
    VALUES(${ws}::uuid,${contactId}::uuid,${value},${proof}) ON CONFLICT DO NOTHING`;
}

/** Deliverability only verifies that mail can arrive. Ownership comes from the
 * latest, unexpired operator decision on this exact contact and point ID. */
export async function loadCompanyPeople(tx: Prisma.TransactionClient, workspaceId: string, companyId: string, contactId?: string) {
  const rows = await tx.canonicalContact.findMany({
    where: { workspaceId, companyId, id: contactId },
    select: { id: true, fullName: true, title: true, primarySourceUrl: true, contactPoints: { select: {
      id: true, type: true, value: true, sourceType: true, status: true, verificationState: true,
      catchAllClass: true, verifiedAt: true, emailType: true, phoneType: true,
      verificationMethod: true, sourceUrl: true,
    } } },
  });
  if (!rows.length) return [];
  const ids = rows.map(row => row.id);
  // A rolling upgrade must not promote editable legacy claims to trusted decisions.
  const [catalog] = await tx.$queryRaw<{ready: boolean}[]>`SELECT to_regclass('public.contact_point_ownership_review') IS NOT NULL AS ready`;
  const ownership = catalog?.ready ? await tx.$queryRaw<{point_id: string}[]>`
    SELECT point_id FROM (
      SELECT DISTINCT ON (r.point_id) r.point_id, r.status, r.valid_until, r.value_hash,
        sha256(convert_to(p.value, 'UTF8')) AS actual_hash
      FROM contact_point_ownership_review r JOIN contact_point p
        ON (r.workspace_id, r.contact_id, r.point_id) = (p.workspace_id, p.contact_id, p.id)
      WHERE r.workspace_id = ${workspaceId}::uuid AND r.contact_id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})
      ORDER BY r.point_id, r.seq DESC
    ) latest WHERE status = 'EXCLUSIVE' AND valid_until > clock_timestamp() AND value_hash = actual_hash` : [];
  const exclusive = new Set(ownership.map(row => row.point_id));
  const facts = catalog?.ready ? await tx.$queryRaw<{contact_id:string; value:string; proof:string}[]>`
    SELECT contact_id,value,proof FROM contact_registry_observation WHERE workspace_id=${workspaceId}::uuid
      AND contact_id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})` : [];
  const registryEvidence = new Set(facts.filter(f => f.proof === 'migration' ||
    blindContactKeyCandidates(registryObservationKey(f.contact_id,f.value),{workspaceId,purpose:PII_PURPOSE.CONTACT_DEDUPE_KEY}).includes(f.proof))
    .map(f => f.contact_id + '/' + f.value));
  return rows.map(row => ({
    ...row,
    contactPoints: row.contactPoints.filter(p => p.type !== 'external_id' || registryEvidence.has(row.id + '/' + p.value)),
    exclusivePointIds: new Set(row.contactPoints.filter(p => exclusive.has(p.id)).map(p => p.id)),
  }));
}

type ChannelClaim = { contactId: string; contact: { companyId: string } };
const historicalClaims = new WeakMap<Prisma.TransactionClient, Map<string, Map<string, ChannelClaim[]>>>();

// Old mobile numbers and LinkedIn URLs were encrypted before canonicalization.
// Read this tenant's claims of the relevant type once per transaction. New values
// and all email lookups continue to use the exact ciphertext index.
async function historicalChannelOwners(tx: Prisma.TransactionClient, workspaceId: string, companyId: string,
  channel: PersonalChannel): Promise<ChannelClaim[]> {
  let cache = historicalClaims.get(tx);
  if (!cache) { cache = new Map(); historicalClaims.set(tx,cache); }
  const key = [workspaceId,companyId,channel.type].join('/');
  let byValue = cache.get(key);
  if (!byValue) {
    byValue = new Map();
    const rows = await tx.contactPoint.findMany({where:{workspaceId,type:channel.type,contact:{companyId:{not:companyId}}},
      select:{type:true,value:true,contactId:true,contact:{select:{companyId:true}}}});
    for (const row of rows) {
      const normalized = normalizedChannel(row.type,row.value);
      if (!normalized || normalized === row.value) continue;
      const owners = byValue.get(normalized) ?? [];
      owners.push(row);
      byValue.set(normalized, owners);
    }
    cache.set(key,byValue);
  }
  return byValue.get(channel.value) ?? [];
}

/** Historical personal profiles in another company can corroborate the same
 * reviewed mobile/profile. A shared mailbox or an unresolved owner stays ambiguous. */
export async function otherCompanyClaimsChannel(tx: Prisma.TransactionClient, workspaceId: string,
  companyId: string, channel: PersonalChannel, owner?: PersonObservation): Promise<boolean> {
  const values = encryptPiiCandidates(channel.value, { workspaceId, purpose: PII_PURPOSE.CONTACT_POINT_VALUE });
  const claims = await tx.contactPoint.findMany({
    where: { workspaceId, type: channel.type, value: { in: values }, contact: { companyId: { not: companyId } } },
    select: { contactId: true, contact: { select: { companyId: true } } },
  });
  if (channel.type !== 'email') claims.push(...await historicalChannelOwners(tx,workspaceId,companyId,channel));
  for (const claim of claims) {
    if (!owner || channel.type === 'email') return true;
    const [prior] = await loadCompanyPeople(tx, workspaceId, claim.contact.companyId, claim.contactId);
    if (!prior || !similarNames(prior.fullName, owner.fullName) ||
        new Set([...registryIds(prior), ...registryIds(owner)]).size > 1 ||
        !verifiedChannels(prior).some(point => sameChannel(point, channel))) return true;
  }
  return false;
}
