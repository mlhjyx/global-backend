import type { Prisma } from '@prisma/client';
import type { SamContact } from '../adapters/sam-api';
import {
  OPENFDA_LICENSE,
  type OpenFdaEstablishment,
} from '../adapters/openfda-api';
import {
  classifyContactEmail,
  isBusinessRoleMailbox,
  isRecruitmentMailbox,
  type ContactEmailType,
} from './contact-classifier';
import type { CompanyChannelInput } from './company-contact-channel';
import { evaluateCompanyChannelPhone } from './company-channel-phone-guard';
import { persistDiscoveredContacts } from './contact-persist';
import type { LawfulBasis, ProviderContactRecord } from './provider-contract';
import { canonicalizeSuppressionValue } from './suppression-value';

const TED_NOTICE_DETAIL_BASE = 'https://ted.europa.eu/en/notice/-/detail/';
const OPENFDA_REG_BASE = 'https://api.fda.gov/device/registrationlisting.json?search=registration.registration_number:';
const SAM_LICENSE = 'Public Domain (U.S. Government Work)';
const TED_LICENSE = 'CC BY 4.0';

const DIAL_CODE_BY_COUNTRY: Readonly<Record<string, string>> = Object.freeze({
  US: '1',
  CA: '1',
  GB: '44',
  DE: '49',
  FR: '33',
  IT: '39',
  ES: '34',
  NL: '31',
  BE: '32',
  AT: '43',
  CH: '41',
  PL: '48',
  SE: '46',
  NO: '47',
  DK: '45',
  FI: '358',
  IE: '353',
  PT: '351',
  CZ: '420',
  HR: '385',
  HU: '36',
  RO: '40',
  GR: '30',
  CN: '86',
  JP: '81',
  KR: '82',
  AU: '61',
  IN: '91',
  IL: '972',
  BR: '55',
  MX: '52',
});

/** openFDA 固定四段位电话格式：`<country>-<area>-<local>-<ext>`，缺失段用 `x` 占位。 */
const OPENFDA_FOUR_SEGMENT_PHONE_RE =
  /^(x+|\d{1,4})-(x+|\d{1,6})-(x+|\d{3,12})-(x+|\d{1,6})$/iu;

const PHONE_EXTENSION_TAIL_RE =
  /\s*(?:(?:ext|ex|extension|durchwahl|dw|int|ramal)\.?\s*|x\s*|#\s*)\d{1,6}\s*$/iu;

/** 常见政府/欧盟招投标职能信箱前缀（归公司渠道 company_contact_channel，绝不建假名人员）。 */
const TENDER_PROCUREMENT_MAILBOX_LOCAL_RE =
  /^(?:vergabe(?:stelle)?|ausschreibung(?:en)?|beschaffung|einkauf|zentrale?vergabe|marches(?:publics)?|appalti|gare|licitaciones|contratacion|zamowienia(?:publiczne)?|przetargi|bzp|upphandling|aanbesteding(?:en)?|tenders?|tendering|procurement|purchasing|bidding|bids|contracting|contracts|rfp|rfq|solicitations?|acquisition|publicprocurement|hankinnat|udbud|indkob|licitatie|achizitii|subasta)(?:[._-]?[a-z0-9]{1,20})?$/iu;

export type TenderRegulatoryAdapterKey = 'ted' | 'samgov' | 'openfda';

export interface TenderContactSplitBundle {
  contacts: ProviderContactRecord[];
  companyChannels: CompanyChannelInput[];
}

function collapseSpaces(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\s+/gu, ' ').trim();
}

function normalizeNameToken(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function validCanonicalEmail(raw: string | null | undefined): string | undefined {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return undefined;
  return canonicalizeSuppressionValue('email', trimmed) ?? undefined;
}

/**
 * 判定一个招投标邮箱是否属于职能/部门信箱（应入 `company_contact_channel`，而非建假名 `canonical_contact`）。
 */
export function classifyTenderMailbox(email: string): {
  isFunctional: boolean;
  channelEmailType: Exclude<ContactEmailType, 'personal'>;
} {
  const local = (email.split('@')[0]?.split('+')[0] ?? '').toLowerCase();
  if (TENDER_PROCUREMENT_MAILBOX_LOCAL_RE.test(local)) {
    return { isFunctional: true, channelEmailType: 'procurement' };
  }
  const classified = classifyContactEmail(email).emailType;
  if (classified !== 'personal') {
    return { isFunctional: true, channelEmailType: classified };
  }
  if (isBusinessRoleMailbox(email) || isRecruitmentMailbox(email)) {
    return { isFunctional: true, channelEmailType: 'role' };
  }
  return { isFunctional: false, channelEmailType: 'other' };
}

/**
 * 规整招投标与监管公告里的电话号码：
 *  - openFDA 四段位 `<country>-<area>-<local>-<ext>` 按位置解析，第 4 段视为分机号剥离（不拼入主号），
 *    第 1 段去前导 `0`（如 `049` → `49`），第 1 段为 `x` 时按已知国家表补区号；
 *  - 严格输出合法 E.164（`+<7..15 digits>`）；国家不在表内或无法安全构成 E.164 时返回 `undefined`，
 *    绝不落入非 E.164 残串。
 */
export function normalizeTenderRegulatoryPhone(
  raw: string | null | undefined,
  defaultCountryCode?: string | null,
): string | undefined {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return undefined;

  const country = (defaultCountryCode ?? '').trim().toUpperCase();
  const dialCode = country ? DIAL_CODE_BY_COUNTRY[country] : undefined;

  // 1) 优先按位置解析 openFDA 四段位格式：country-area-local-extension（第 4 段明确为分机，剥离）。
  const fourPart = trimmed.match(OPENFDA_FOUR_SEGMENT_PHONE_RE);
  if (fourPart) {
    const [, rawCc, rawArea, rawLocal] = fourPart;
    const ccDigits = /^x+$/iu.test(rawCc!) ? '' : rawCc!.replace(/^0+/u, '');
    const resolvedCc = ccDigits || dialCode;
    if (!resolvedCc || !/^\d{1,3}$/u.test(resolvedCc)) return undefined;

    const areaDigits = /^x+$/iu.test(rawArea!) ? '' : rawArea!.replace(/\D/gu, '');
    const localDigits = /^x+$/iu.test(rawLocal!) ? '' : rawLocal!.replace(/\D/gu, '');
    if (!localDigits) return undefined;

    let nationalDigits = `${areaDigits}${localDigits}`;
    if (resolvedCc !== '1' && nationalDigits.startsWith('0')) {
      nationalDigits = nationalDigits.replace(/^0+/u, '');
    }
    if (!nationalDigits) return undefined;
    if (resolvedCc === '1' && nationalDigits.length !== 10) return undefined;

    const fullDigits = `${resolvedCc}${nationalDigits}`;
    if (fullDigits.length < 7 || fullDigits.length > 15) return undefined;
    return canonicalizeSuppressionValue('phone', `+${fullDigits}`) ?? undefined;
  }

  // 2) 非四段位常规电话：先剥除末尾分机后缀（ext. 205 / x123 / #45）。
  const withoutExt = trimmed.replace(PHONE_EXTENSION_TAIL_RE, '').trim();
  if (!withoutExt) return undefined;

  if (withoutExt.startsWith('+')) {
    return canonicalizeSuppressionValue('phone', withoutExt) ?? undefined;
  }
  if (withoutExt.startsWith('00')) {
    const intl = withoutExt.slice(2).replace(/\D/gu, '');
    if (intl.length >= 7 && intl.length <= 15) {
      return canonicalizeSuppressionValue('phone', `+${intl}`) ?? undefined;
    }
    return undefined;
  }

  const digits = withoutExt.replace(/\D/gu, '');
  if (digits.length < 7 || digits.length > 15) return undefined;

  if (!dialCode) return undefined;
  if (dialCode === '1') {
    if (digits.length === 11 && digits.startsWith('1')) {
      return canonicalizeSuppressionValue('phone', `+${digits}`) ?? undefined;
    }
    if (digits.length === 10) {
      return canonicalizeSuppressionValue('phone', `+1${digits}`) ?? undefined;
    }
    return undefined;
  }

  const localDigits = digits.replace(/^0+/u, '');
  if (!localDigits) return undefined;
  if (localDigits.startsWith(dialCode) && localDigits.length >= 10 && localDigits.length <= 15) {
    return canonicalizeSuppressionValue('phone', `+${localDigits}`) ?? undefined;
  }
  const combined = `${dialCode}${localDigits}`;
  if (combined.length < 7 || combined.length > 15) return undefined;
  return canonicalizeSuppressionValue('phone', `+${combined}`) ?? undefined;
}

function derivePersonalNameFromEmail(
  email: string,
): { fullName: string; identityReview: 'PENDING' } | null {
  const local = email.split('@')[0]?.split('+')[0] ?? '';
  const tokens = local
    .split(/[._-]+/u)
    .map((t) => t.replace(/\d+$/u, '').trim())
    .filter((t) => t.length > 0 && /^[a-z]+$/iu.test(t));
  if (tokens.length >= 2) {
    const fullName = tokens
      .slice(0, 4)
      .map((t) => t.charAt(0).toUpperCase() + t.slice(1).toLowerCase())
      .join(' ');
    return { fullName, identityReview: 'PENDING' };
  }
  return null;
}

/**
 * SAM.gov 公告联系官（PrimaryContact / SecondaryContact）→ 具名联系人与公司职能渠道分流。
 *  - 有明确个人姓名或可识别的个人邮箱 → `contacts`（稳定 person 键，不按公告号拆重复人）；
 *  - 无个人姓名的职能/部门邮箱 → `companyChannels`（`sourceType: 'tender'`），不造假名联系人。
 * 按 2026-12-07 负责人决定：政府采购官邮箱（含 `.gov / .mil`）照常写入联系人层并进入自动发信链路。
 */
export function buildSamContactBundle(
  contacts: readonly SamContact[] | undefined,
  meta: {
    noticeId?: string;
    sourceUrl?: string;
    observedAt?: string;
    agencyName?: string;
  },
): TenderContactSplitBundle {
  if (!contacts?.length) return { contacts: [], companyChannels: [] };
  const outContacts: ProviderContactRecord[] = [];
  const outChannels: CompanyChannelInput[] = [];
  const seenContacts = new Set<string>();
  const seenChannels = new Set<string>();
  const sourcePage = meta.sourceUrl?.trim().startsWith('https://')
    ? meta.sourceUrl.trim()
    : meta.noticeId
      ? `https://sam.gov/opp/${encodeURIComponent(meta.noticeId.trim())}/view`
      : 'https://sam.gov/';

  for (const c of contacts) {
    const email = validCanonicalEmail(c.email);
    const phone = normalizeTenderRegulatoryPhone(c.phone, 'US');
    const rawName = collapseSpaces(c.fullName);
    if (!rawName && !email && !phone) continue;

    // 无具名个人姓名且是职能邮箱 → 分流到公司渠道，不建假名联系人。
    if (!rawName && email) {
      const mailbox = classifyTenderMailbox(email);
      if (mailbox.isFunctional) {
        if (!seenChannels.has(`email:${email}`)) {
          seenChannels.add(`email:${email}`);
          outChannels.push({
            channel: 'email',
            value: email,
            emailType: mailbox.channelEmailType,
            sourceType: 'tender',
            sourceUrl: sourcePage,
            verificationMethod: 'provider_reported',
          });
        }
        continue;
      }
    }

    const derived = rawName
      ? { fullName: rawName }
      : email
        ? derivePersonalNameFromEmail(email)
        : null;

    if (!derived) {
      if (email && !seenChannels.has(`email:${email}`)) {
        seenChannels.add(`email:${email}`);
        outChannels.push({
          channel: 'email',
          value: email,
          emailType: 'other',
          sourceType: 'tender',
          sourceUrl: sourcePage,
          verificationMethod: 'provider_reported',
        });
      }
      if (
        phone &&
        !seenChannels.has(`phone:${phone}`) &&
        evaluateCompanyChannelPhone(phone, {
          countryHint: 'US',
          sourceContext: 'tender',
          sourcePath: 'tender_sam_gov',
        }).allowed
      ) {
        seenChannels.add(`phone:${phone}`);
        outChannels.push({
          channel: 'phone',
          value: phone,
          sourceType: 'tender',
          phoneSourceContext: 'tender',
          sourceUrl: sourcePage,
          verificationMethod: 'provider_reported',
        });
      }
      continue;
    }

    // 跨公告稳定键：按规范化邮箱（无邮箱时按规范化姓名+电话），不嵌入 noticeId，防同一采购官多公告重复建人（M4）。
    const stablePersonKey = email
      ? `samgov:email:${email}`
      : `samgov:person:${normalizeNameToken(derived.fullName)}:${phone ?? 'nophone'}`;
    if (seenContacts.has(stablePersonKey)) continue;
    seenContacts.add(stablePersonKey);

    const roleDefaultTitle =
      c.role === 'secondary' ? 'Secondary Contracting Contact' : 'Primary Contracting Contact';
    const rawTitle = collapseSpaces(c.title);
    const title =
      rawTitle && rawTitle.toLowerCase() !== 'contact' ? rawTitle : roleDefaultTitle;

    outContacts.push({
      externalId: stablePersonKey,
      observationRef: stablePersonKey,
      fullName: derived.fullName,
      title,
      department: 'Procurement',
      ...(email ? { email, emailSourcePage: sourcePage } : {}),
      ...(phone ? { phone } : {}),
      buyingRole: 'procurement',
      isTargetRole: true,
      personalData: true,
      sourcePage,
      ...(meta.observedAt ? { observedAt: meta.observedAt } : {}),
      license: SAM_LICENSE,
      ...('identityReview' in derived && derived.identityReview
        ? { identityReview: derived.identityReview }
        : {}),
    });
  }
  return { contacts: outContacts, companyChannels: outChannels };
}

/** 兼容入口：仅返回 SAM 具名个人联系人记录列表。 */
export function buildSamContactRecords(
  contacts: readonly SamContact[] | undefined,
  meta: {
    noticeId?: string;
    sourceUrl?: string;
    observedAt?: string;
    agencyName?: string;
  },
): ProviderContactRecord[] {
  return buildSamContactBundle(contacts, meta).contacts;
}

/**
 * TED 采购方（buyer）公开邮箱 → 具名个人联系人 vs 公司职能渠道分流（S2）：
 *  - 职能/部门信箱（`info@` / `vergabe@` / `procurement@` / `tenders@` 等）写入 `company_contact_channel`
 *    （`sourceType: 'tender'`），不再造 `"Public Procurement Office (X)"` 假名人员；
 *  - 明确带 `first.last@` 形态的个人邮箱写入 `canonical_contact` + `contact_point`（`source_type: 'tender'`），
 *    稳定键按规范化邮箱去重，跨多条公告只保留 1 个联系人（M4）。
 */
export function buildTedBuyerContactBundle(meta: {
  buyerName?: string;
  buyerEmails?: readonly string[];
  publicationNumber?: string;
  observedAt?: string;
}): TenderContactSplitBundle {
  if (!meta.buyerEmails?.length) return { contacts: [], companyChannels: [] };
  const pubNo = collapseSpaces(meta.publicationNumber);
  const sourcePage = pubNo
    ? `${TED_NOTICE_DETAIL_BASE}${encodeURIComponent(pubNo)}`
    : 'https://ted.europa.eu/';
  const seen = new Set<string>();
  const contacts: ProviderContactRecord[] = [];
  const companyChannels: CompanyChannelInput[] = [];

  for (const rawEmail of meta.buyerEmails) {
    const email = validCanonicalEmail(rawEmail);
    if (!email || seen.has(email)) continue;
    seen.add(email);

    const mailbox = classifyTenderMailbox(email);
    const derived = mailbox.isFunctional ? null : derivePersonalNameFromEmail(email);
    if (!derived) {
      companyChannels.push({
        channel: 'email',
        value: email,
        emailType: mailbox.channelEmailType,
        sourceType: 'tender',
        sourceUrl: sourcePage,
        verificationMethod: 'provider_reported',
      });
      continue;
    }

    const stableKey = `ted:buyer:${email}`;
    contacts.push({
      externalId: stableKey,
      observationRef: stableKey,
      fullName: derived.fullName,
      title: 'Public Procurement Contact',
      department: 'Procurement',
      email,
      emailSourcePage: sourcePage,
      buyingRole: 'procurement',
      isTargetRole: true,
      personalData: true,
      sourcePage,
      ...(meta.observedAt ? { observedAt: meta.observedAt } : {}),
      license: TED_LICENSE,
      identityReview: derived.identityReview,
    });
  }
  return { contacts, companyChannels };
}

/**
 * openFDA 注册企业内部官方联络人（`owner_operator.official_correspondent`）→ 联系人记录。
 * 严格只读 `officialCorrespondent`，绝不读入第三方代办 `us_agent` 或外部机构 `subaccount_company_name`。
 * 稳定键按规范化姓名 + E.164 电话生成，跨重复/多注册记录收敛为单一联系人（M4）。
 */
export function buildOpenFdaRegistrationContactRecords(
  est: OpenFdaEstablishment,
  meta?: { observedAt?: string },
): ProviderContactRecord[] {
  const corr = est.officialCorrespondent;
  if (!corr) return [];
  const fullName = collapseSpaces(corr.fullName);
  if (!fullName) return [];

  const phone = normalizeTenderRegulatoryPhone(corr.phoneNumber, est.country);
  const regNo = collapseSpaces(est.registrationNumber);
  const sourcePage = regNo
    ? `${OPENFDA_REG_BASE}${encodeURIComponent(regNo)}`
    : 'https://open.fda.gov/apis/device/registrationlisting/';
  const stableKey = `openfda:correspondent:${normalizeNameToken(fullName)}:${phone ?? 'nophone'}`;

  return [
    {
      externalId: stableKey,
      observationRef: stableKey,
      fullName,
      title: 'FDA Official Correspondent',
      department: 'Regulatory Affairs',
      ...(phone ? { phone } : {}),
      buyingRole: 'technical_buyer',
      isTargetRole: true,
      personalData: true,
      sourcePage,
      ...(meta?.observedAt ? { observedAt: meta.observedAt } : {}),
      license: OPENFDA_LICENSE,
    },
  ];
}

export interface PersistTenderRegulatoryContactsArgs {
  workspaceId: string;
  company: { id: string; dedupeKey: string };
  adapterKey: TenderRegulatoryAdapterKey;
  contacts: ProviderContactRecord[];
  lawfulBasis?: LawfulBasis;
}

/**
 * 统一经 `persistDiscoveredContacts` 落联系人层（`canonical_contact` + `contact_point` + `field_evidence`）。
 * 跳过 Raw 公司清洗层，保留租户级 suppression 锁与校验，按 adapterKey 自动标注 `source_type`：
 * `ted` / `samgov` → `'tender'`，`openfda` → `'regulatory'`。
 */
export async function persistTenderRegulatoryContacts(
  tx: Prisma.TransactionClient,
  args: PersistTenderRegulatoryContactsArgs,
) {
  if (!args.contacts.length) {
    return { created: 0, merged: 0, skippedSuppressed: 0, skippedInvalid: 0 };
  }
  return persistDiscoveredContacts(tx, {
    workspaceId: args.workspaceId,
    company: args.company,
    adapterKey: args.adapterKey,
    contacts: args.contacts,
    suppressedEmails: new Set(),
    lawfulBasis: args.lawfulBasis,
  });
}
