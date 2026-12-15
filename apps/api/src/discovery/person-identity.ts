import type { Prisma } from '@prisma/client';
import {
  carriesChannel,
  hasPhoneExtensionConflict,
  isConfirmedPersonalMobilePhone,
  isPersonalMailbox,
  isPersonalMobilePhone,
  loadCompanyPeople,
  normalizedChannel,
  normalizedLinkedinForIdentity,
  normalizedXingForIdentity,
  normalizePersonalSocialOrImValue,
  normalizeSourcePageKey,
  observedAllPhoneNumbers,
  observedConfirmedPersonalMobiles,
  observedPersonalEmails,
  observedPersonalPhones,
  observedPersonalSocialHandles,
  observedPersonalWhatsApps,
  observedPhoneExtensions,
  otherCompanyClaimsChannel,
  personObservedPages,
  registryIds,
  sameChannel,
  similarNames,
  verifiedChannels,
  type PersonalChannel,
} from './person-binding';
import {
  isPersonalSocialOrImPointType,
  normalizeContactPhoneExt,
  type PersonalContactPointType,
  type PersonalSocialOrImPointType,
} from './contact-channel-types';
import { normalizePersonName } from './person-name';
import { areTitlesClearlyDistinctRoles, areTitlesEquivalent } from './contact-title-equivalence';
import { cleanDiscoveredContactTitle } from './providers/team-context-title';

export interface PersonResolveHit {
  contactId: string;
  matchRule:
    | 'external_id'
    | 'email_exact'
    | 'phone_exact'
    | 'whatsapp_exact'
    | 'linkedin_exact'
    | 'xing_exact'
    | 'social_exact'
    | 'roster_target'
    | 'name_channel_corroborated'
    | 'name_title_equivalent'
    | 'name_title_missing'
    | 'name_same_page'
    | 'name_same_run'
    | 'website_departure_downgrade'
    | 'website_before_departure';
}

function exactMatchRuleForChannel(type: PersonalContactPointType): PersonResolveHit['matchRule'] {
  switch (type) {
    case 'email':
      return 'email_exact';
    case 'phone':
      return 'phone_exact';
    case 'whatsapp':
      return 'whatsapp_exact';
    case 'linkedin':
      return 'linkedin_exact';
    case 'xing':
      return 'xing_exact';
    default:
      return 'social_exact';
  }
}

function collectIncomingPhoneExtensions(
  channels: readonly PersonalChannel[],
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const ch of channels) {
    if (ch.type !== 'phone') continue;
    const ext = normalizeContactPhoneExt(ch.phoneExt);
    if (!ext) continue;
    const phone = normalizedChannel('phone', ch.value);
    if (!phone) continue;
    let set = out.get(phone);
    if (!set) {
      set = new Set();
      out.set(phone, set);
    }
    set.add(ext);
  }
  return out;
}

export async function resolvePersonIdentity(tx: Prisma.TransactionClient, input: {
  people: Awaited<ReturnType<typeof loadCompanyPeople>>;
  workspaceId: string;
  companyId: string;
  fullName: string;
  channels: PersonalChannel[];
  published: boolean;
  pageBinding?: import('./provider-contract').WebsitePageBinding;
  registryValues: string[];
  companySharedNumbers?: ReadonlySet<string>;
  sourcePages?: readonly (string | null | undefined)[];
  /**
   * 仅当入参携带同一精确单人卡片的多条个人邮箱（primary + additionalEmails）时传入；
   * 仅在同页精确同名且严格覆盖已有全部个人邮箱（含已验邮箱）时允许补挂该卡额外邮箱，绝不放宽跨卡或异箱冲突守卫。
   */
  sameCardEmailGroup?: readonly string[];
}): Promise<{ hit: PersonResolveHit | null; ambiguous: boolean }> {
  const people = input.people;
  const sharedNumbers = new Set<string>();
  for (const num of input.companySharedNumbers ?? []) {
    addSharedNumberWithAliases(sharedNumbers, num);
  }
  const matches = new Map<string, PersonResolveHit['matchRule']>();
  const claimedBy = new Set<string>();
  for (const channel of input.channels) {
    if (channel.type === 'phone') {
      const normPhone = normalizedChannel('phone', channel.value);
      const incomingExt = normalizeContactPhoneExt(channel.phoneExt);
      // 缺口 3：排除公司共用总机及无分机的 landline / toll_free / voip 号码，避免误触发 claimedBy 占用
      if (
        !incomingExt &&
        ((normPhone && sharedNumbers.has(normPhone)) ||
          channel.phoneType === 'landline' ||
          channel.phoneType === 'toll_free' ||
          channel.phoneType === 'voip')
      ) {
        continue;
      }
    } else if (channel.type === 'whatsapp') {
      const normWa = normalizedChannel('whatsapp', channel.value);
      if (normWa && sharedNumbers.has(normWa)) {
        continue;
      }
    }
    const owners = people.filter(person => carriesChannel(person, channel));
    owners.forEach(person => claimedBy.add(person.id));
    const [owner] = owners;
    if (input.pageBinding && (input.pageBinding.status !== 'CURRENT' ||
        !owner || !normSamePerson(input.fullName, owner.fullName))) continue;
    if (!input.published || owners.length !== 1 || !owner ||
        !verifiedChannels(owner).some(p => sameChannel(p, channel))) continue;
    if (!await otherCompanyClaimsChannel(tx, input.workspaceId, input.companyId, channel, owner))
      matches.set(owner.id, exactMatchRuleForChannel(channel.type));
  }
  for (const person of people) {
    if (registryIds(person).some(id => input.registryValues.includes(id))) matches.set(person.id, 'external_id');
  }
  if (matches.size === 1 && input.registryValues.length <= 1) {
    const [contactId, matchRule] = [...matches][0]!;
    const candidate = people.find(p => p.id === contactId)!;
    const idConflict = new Set([...registryIds(candidate), ...input.registryValues]).size > 1;
    const bound = verifiedChannels(candidate);
    const sameCardEmails = new Set(
      (input.sameCardEmailGroup ?? [])
        .map((v) => normalizedChannel('email', v))
        .filter((v): v is string => v !== null && isPersonalMailbox(v)),
    );
    const incomingPages = new Set(
      (input.sourcePages ?? [])
        .map((page) => normalizeSourcePageKey(page))
        .filter((v): v is string => Boolean(v)),
    );
    const candidatePages = personObservedPages(candidate);
    const samePage =
      incomingPages.size > 0 && [...incomingPages].some((page) => candidatePages.has(page));
    const boundEmails = bound.filter((p) => p.type === 'email');
    const candidatePersonalEmails = observedPersonalEmails(candidate);
    const incomingNormalizedEmails = input.channels
      .filter((c) => c.type === 'email')
      .map((c) => normalizedChannel('email', c.value))
      .filter((v): v is string => v !== null);
    const canExpandVerifiedEmailWithSameCardGroup =
      sameCardEmails.size >= 2 &&
      samePage &&
      normalizePersonName(candidate.fullName) === normalizePersonName(input.fullName) &&
      boundEmails.length > 0 &&
      boundEmails.every((be) => input.channels.some((ic) => sameChannel(be, ic))) &&
      candidatePersonalEmails.length > 0 &&
      candidatePersonalEmails.every((pe) => incomingNormalizedEmails.includes(pe)) &&
      incomingNormalizedEmails.length > boundEmails.length &&
      incomingNormalizedEmails.every((ie) => sameCardEmails.has(ie));
    const pointConflict = input.channels.some((c) => {
      if (!bound.some((p) => p.type === c.type) || bound.some((p) => sameChannel(p, c))) {
        return false;
      }
      if (canExpandVerifiedEmailWithSameCardGroup && c.type === 'email') {
        const normEmail = normalizedChannel('email', c.value);
        if (normEmail && sameCardEmails.has(normEmail)) {
          return false;
        }
      }
      return true;
    });
    const phoneExtConflict = hasPhoneExtensionConflict(
      collectIncomingPhoneExtensions(input.channels),
      observedPhoneExtensions(candidate),
    );
    if (!idConflict && !pointConflict && !phoneExtConflict && [...claimedBy].every(id => id === contactId))
      return { hit: { contactId, matchRule }, ambiguous: false };
  }
  return { hit: null, ambiguous: matches.size > 0 || claimedBy.size > 0 ||
    input.registryValues.length > 1 || people.some(p => similarNames(input.fullName, p.fullName)) };
}

function normSamePerson(a: string, b: string): boolean {
  const name = normalizePersonName(a);
  return Boolean(name && name === normalizePersonName(b));
}

export interface SameCompanyNamedResolveInput {
  pageBinding?: import('./provider-contract').WebsitePageBinding;
  people: Awaited<ReturnType<typeof loadCompanyPeople>>;
  fullName: string;
  title?: string;
  channels: PersonalChannel[];
  registryValues: string[];
  sourcePages: readonly (string | null | undefined)[];
  sameRunContactIds?: ReadonlySet<string>;
  /**
   * 本公司 `company_contact_channel` 中已落库的公开电话与 WhatsApp 规范值集合：
   * 与本公司总机或公司官方 WhatsApp 相同的号码一律不作为个人独占渠道参与冲突、占用或佐证。
   */
  companySharedNumbers?: ReadonlySet<string>;
  /**
   * 仅当入参携带同一精确单人卡片的多条个人邮箱（primary + additionalEmails）时传入；
   * 仅在同页精确同名且严格覆盖已有全部个人邮箱时允许补挂该卡额外邮箱，绝不放宽通用异箱冲突守卫。
   */
  sameCardEmailGroup?: readonly string[];
}

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function canonicalPhoneOrWhatsappHolderKey(value: string): string {
  const mxLegacy = /^\+521([1-9][0-9]{9})$/u.exec(value);
  return mxLegacy ? `+52${mxLegacy[1]}` : value;
}

function addSharedNumberWithAliases(target: Set<string>, value: string): void {
  target.add(value);
  const mxStandard = /^\+52([1-9][0-9]{9})$/u.exec(value);
  if (mxStandard) {
    target.add(`+521${mxStandard[1]}`);
  } else {
    const mxLegacy = /^\+521([1-9][0-9]{9})$/u.exec(value);
    if (mxLegacy) {
      target.add(`+52${mxLegacy[1]}`);
    }
  }
}

function isSharedAcrossDistinctPeople(fullNames: readonly string[]): boolean {
  if (fullNames.length < 2) return false;
  for (let i = 0; i < fullNames.length; i += 1) {
    for (let j = i + 1; j < fullNames.length; j += 1) {
      if (!similarNames(fullNames[i]!, fullNames[j]!)) {
        return true;
      }
    }
  }
  return false;
}

/** 缺口 2：判断两条不同直拨座机是否共享同一企业局向/总机前 7+ 位数字前缀（如德国 +49 89 12345-15 vs -24）。 */
function sharesCorporateDidPrefix(a: string, b: string): boolean {
  const da = a.replace(/\D+/gu, '');
  const db = b.replace(/\D+/gu, '');
  if (da.length < 8 || db.length < 8 || da === db) return false;
  if (Math.abs(da.length - db.length) > 2) return false;
  const minLen = Math.min(da.length, db.length);
  let common = 0;
  while (common < minLen && da[common] === db[common]) common += 1;
  return common >= 7 && common >= minLen - 4;
}

function collectExclusiveDirectDigitsFromList(
  points: ReadonlyArray<{
    readonly type: string;
    readonly value: string;
    readonly phoneType?: string | null;
    readonly phoneExt?: string | null;
  }>,
  sharedNumbers: ReadonlySet<string>,
): Set<string> {
  const sharedDigits = new Set<string>();
  for (const s of sharedNumbers) {
    const d = s.replace(/\D+/gu, '');
    if (d.length >= 7) sharedDigits.add(d);
  }
  const out = new Set<string>();
  for (const p of points) {
    if (p.type === 'phone') {
      const ext = normalizeContactPhoneExt(p.phoneExt);
      if (ext) continue;
      if (p.phoneType !== 'mobile' && !isConfirmedPersonalMobilePhone(p.value, p.phoneType)) continue;
      const norm = normalizedChannel('phone', p.value);
      if (!norm || sharedNumbers.has(norm)) continue;
      const d = norm.replace(/\D+/gu, '');
      if (d.length >= 8 && !sharedDigits.has(d)) out.add(d);
    } else if (p.type === 'whatsapp') {
      const norm = normalizedChannel('whatsapp', p.value);
      if (!norm || sharedNumbers.has(norm)) continue;
      const d = norm.replace(/\D+/gu, '');
      if (d.length >= 8 && !sharedDigits.has(d)) out.add(d);
    } else if (p.type === 'zalo' || p.type === 'viber') {
      const d = p.value.replace(/\D+/gu, '');
      if (d.length >= 8 && !sharedDigits.has(d)) out.add(d);
    }
  }
  return out;
}

function directDigitSetsOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const da of a) {
    for (const db of b) {
      if (da === db || (da.length >= 9 && db.length >= 9 && da.slice(-9) === db.slice(-9))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 仅凭姓名（含头衔等价/缺头衔/同页/同次运行）做合并前的姓名信息量门槛（M2）：
 *  - 中日韩这类不依赖空格分词的姓名：规范化后总字数 ≥ 2 即可；
 *  - 拉丁等需空格分词的姓名：剥称谓规范化后至少要有 2 个长度 ≥ 2 的非首字母词
 *    （拦截 "M."、"Müller"、"Herr M."、"Frau Müller"、"J. Smith"、"A. B." 等仅姓或仅首字母写法）。
 * 未过门槛的名字只有具备强同人证据（同一非公共邮箱、同一 LinkedIn 或同一注册处人员 ID）才允许合并。
 */
export function hasSufficientNameForNameOnlyMerge(rawFullName: string): boolean {
  const norm = normalizePersonName(rawFullName);
  if (!norm) return false;
  if (CJK_SCRIPT_RE.test(norm)) {
    return norm.replace(/\s+/gu, '').length >= 2;
  }
  const fullTokens = norm.split(' ').filter((token) => token.length >= 2);
  return fullTokens.length >= 2;
}

/**
 * 同工作空间、同公司内的规范化同名去重（在强绑定 Tier 0/1 与精确观测重放之后执行）：
 *  - 先筛同规范化姓名，无候选时直接短路返回，避免扫描全公司；
 *  - 先做硬冲突排除：LinkedIn URL 不同、注册处人员 ID 不同、已观测个人邮箱不同（info@ 等公共职能箱不计）、
 *    个人手机号不同（固话及多不同姓名共用的公司总机不计）、独占已验点位冲突，
 *    或本公司已有其他人占用同一独占个人标识时，绝不合并；
 *  - 无冲突时，满足以下任一条件即并入唯一候选：
 *    1) 同公司同名且共享同一 LinkedIn URL 或已观测个人邮箱（独立同人证据，允许用于仅姓/首字母名）；
 *    2) 姓名满足信息量门槛（非单拉丁词/非仅首字母），且：
 *       a) 头衔等价（仅含义唯一的封闭缩写/全称对照表与括号/双帽包含）；
 *       b) 任一方无头衔；
 *       c) 来自同一非社媒页面或同一次运行，且双方头衔不是明显不同的岗位（如 CFO vs Sales Manager）。
 *  - 多个同名候选同时命中且无唯一渠道佐证时，保持 ambiguous 不盲并。
 */
export function resolveSameCompanyNamedPerson(
  input: SameCompanyNamedResolveInput,
): PersonResolveHit | null {
  const incomingNormName = normalizePersonName(input.fullName);
  if (!incomingNormName || input.registryValues.length > 1) return null;

  const candidatePeople = input.people.filter(
    (person) =>
      normalizePersonName(person.fullName) === incomingNormName ||
      similarNames(person.fullName, input.fullName),
  );
  if (candidatePeople.length === 0) return null;

  // 仅个人邮箱（排除 info@/sales@ 等公共职能箱与招聘箱）参与冲突判定与同人佐证
  const incomingPersonalEmails = [
    ...new Set(
      input.channels
        .filter((c) => c.type === 'email')
        .map((c) => normalizedChannel('email', c.value))
        .filter((v): v is string => v !== null && isPersonalMailbox(v)),
    ),
  ];
  const sameCardEmails = new Set(
    (input.sameCardEmailGroup ?? [])
      .map((v) => normalizedChannel('email', v))
      .filter((v): v is string => v !== null && isPersonalMailbox(v)),
  );
  const rawIncomingWhatsApps = [
    ...new Set(
      input.channels
        .filter((c) => c.type === 'whatsapp')
        .map((c) => normalizedChannel('whatsapp', c.value))
        .filter((v): v is string => Boolean(v)),
    ),
  ];
  const incomingPhoneExtensions = collectIncomingPhoneExtensions(input.channels);

  const incomingSocialBuckets = new Map<PersonalSocialOrImPointType, Set<string>>();
  const addIncomingSocial = (platform: PersonalSocialOrImPointType, raw: string | null | undefined) => {
    if (!raw) return;
    const normalized = normalizePersonalSocialOrImValue(platform, raw);
    if (!normalized) return;
    let set = incomingSocialBuckets.get(platform);
    if (!set) {
      set = new Set();
      incomingSocialBuckets.set(platform, set);
    }
    set.add(normalized);
  };
  for (const c of input.channels) {
    if (isPersonalSocialOrImPointType(c.type)) {
      addIncomingSocial(c.type, c.value);
    }
  }
  for (const page of input.sourcePages) {
    if (!page) continue;
    const li = normalizedLinkedinForIdentity(page);
    if (li) addIncomingSocial('linkedin', li);
    const xing = normalizedXingForIdentity(page);
    if (xing) addIncomingSocial('xing', xing);
  }
  const incomingSocialHandles = new Map<PersonalSocialOrImPointType, string[]>();
  for (const [platform, set] of incomingSocialBuckets) {
    incomingSocialHandles.set(platform, [...set]);
  }
  const incomingLinkedins = incomingSocialHandles.get('linkedin') ?? [];
  const incomingXings = incomingSocialHandles.get('xing') ?? [];
  const incomingRegistryIds = [...new Set(input.registryValues)];

  // 同一公司内多个不同人名共用的号码，以及与本公司 company_contact_channel（phone/whatsapp）相同的号码，
  // 一律视为公司共用号，不作为个人独占渠道参与冲突、占用和佐证（M1/M2/M3）。
  const sharedCompanyPhones = new Set<string>();
  for (const num of input.companySharedNumbers ?? []) {
    addSharedNumberWithAliases(sharedCompanyPhones, num);
  }
  const existingNumberHolders = new Map<string, Map<string, string>>();
  const recordHolder = (
    holdersMap: Map<string, Map<string, string>>,
    rawNumber: string,
    normName: string,
    fullName: string,
  ) => {
    const key = canonicalPhoneOrWhatsappHolderKey(rawNumber);
    let names = holdersMap.get(key);
    if (!names) {
      names = new Map();
      holdersMap.set(key, names);
    }
    if (!names.has(normName)) {
      names.set(normName, fullName);
    }
  };
  for (const person of input.people) {
    const pNorm = normalizePersonName(person.fullName) || person.id;
    for (const phone of observedAllPhoneNumbers(person)) {
      recordHolder(existingNumberHolders, phone, pNorm, person.fullName);
    }
    for (const wa of observedPersonalWhatsApps(person)) {
      recordHolder(existingNumberHolders, wa, pNorm, person.fullName);
    }
  }
  for (const [numberKey, holders] of existingNumberHolders) {
    if (isSharedAcrossDistinctPeople([...holders.values()])) {
      addSharedNumberWithAliases(sharedCompanyPhones, numberKey);
    }
  }

  // WhatsApp 复用公司共用号排除，且当未核实 WhatsApp 同时出现在库内另一不兼容人名与本次入参人名下时，
  // 说明该号已被两个不同自然人共用（如名录/展商卡印的公司 WhatsApp），亦不触发占用或冲突（M3）。
  const sharedCompanyWhatsApps = new Set<string>(sharedCompanyPhones);
  for (const wa of rawIncomingWhatsApps) {
    const key = canonicalPhoneOrWhatsappHolderKey(wa);
    const existingHolders = existingNumberHolders.get(key);
    if (!existingHolders) continue;
    const combined = [...existingHolders.values(), input.fullName];
    if (isSharedAcrossDistinctPeople(combined)) {
      addSharedNumberWithAliases(sharedCompanyWhatsApps, key);
    }
  }

  // 既有 phoneConflict 保持 main 口径（仅排除固话/VoIP/免费号及公司共用号）
  const incomingConflictPhones = [
    ...new Set(
      input.channels
        .filter((c) => c.type === 'phone' && isPersonalMobilePhone(c.value, c.phoneType))
        .map((c) => normalizedChannel('phone', c.value))
        .filter((v): v is string => v !== null && !sharedCompanyPhones.has(v)),
    ),
  ];
  // 独占个人手机（claimedBy 与强佐证）：严格要求明确标为 phone_type='mobile' 且非公司共用号（规格 §4.3，M1/M2）
  const incomingConfirmedPersonalMobiles = [
    ...new Set(
      input.channels
        .filter((c) => c.type === 'phone' && isConfirmedPersonalMobilePhone(c.value, c.phoneType))
        .map((c) => normalizedChannel('phone', c.value))
        .filter((v): v is string => v !== null && !sharedCompanyPhones.has(v)),
    ),
  ];
  const incomingNonFixedPhones = [
    ...new Set(
      input.channels
        .filter(
          (c) =>
            c.type === 'phone' &&
            c.phoneType !== 'landline' &&
            c.phoneType !== 'voip' &&
            c.phoneType !== 'toll_free',
        )
        .map((c) => normalizedChannel('phone', c.value))
        .filter((v): v is string => v !== null && !sharedCompanyPhones.has(v)),
    ),
  ];
  const incomingWhatsApps = rawIncomingWhatsApps.filter((wa) => !sharedCompanyWhatsApps.has(wa));
  const incomingDirectLandlines = [
    ...new Set(
      input.channels
        .filter(
          (c) =>
            c.type === 'phone' &&
            !normalizeContactPhoneExt(c.phoneExt) &&
            (c.phoneType === 'landline' || c.phoneType === 'unknown'),
        )
        .map((c) => normalizedChannel('phone', c.value))
        .filter((v): v is string => v !== null && !sharedCompanyPhones.has(v)),
    ),
  ];
  const incomingExclusiveDirectDigits = collectExclusiveDirectDigitsFromList(
    input.channels,
    sharedCompanyWhatsApps,
  );

  const incomingPages = new Set(
    input.sourcePages
      .map((page) => normalizeSourcePageKey(page))
      .filter((v): v is string => Boolean(v)),
  );
  const incomingTitle = cleanDiscoveredContactTitle(input.title, input.fullName) ?? null;
  const incomingHasSufficientName = hasSufficientNameForNameOnlyMerge(input.fullName);

  // 本公司内已有其他联系人占用了本次观测的强个人标识（个人邮箱 / 明确标为 mobile 的个人手机 / 个人 WhatsApp / 个人社媒与 IM 句柄 / 注册处 ID / 独占已验渠道）
  const claimedBy = new Set<string>();
  for (const person of input.people) {
    const personPersonalEmails = observedPersonalEmails(person);
    const personConfirmedPersonalMobiles = observedConfirmedPersonalMobiles(person).filter(
      (phone) => !sharedCompanyPhones.has(phone),
    );
    const personWhatsApps = observedPersonalWhatsApps(person).filter(
      (wa) => !sharedCompanyWhatsApps.has(wa),
    );
    const personSocialHandles = observedPersonalSocialHandles(person);
    const personRegistryIds = registryIds(person);
    const bound = verifiedChannels(person);
    const claimsPersonalEmail = incomingPersonalEmails.some((email) =>
      personPersonalEmails.includes(email),
    );
    const claimsPersonalMobile = incomingNonFixedPhones.some((phone) =>
      personConfirmedPersonalMobiles.includes(phone),
    );
    const claimsWhatsApp = incomingWhatsApps.some((wa) => personWhatsApps.includes(wa));
    let claimsSocialProfile = false;
    for (const [platform, handles] of incomingSocialHandles) {
      const existingHandles = personSocialHandles.get(platform);
      if (existingHandles && handles.some((h) => existingHandles.includes(h))) {
        claimsSocialProfile = true;
        break;
      }
    }
    const claimsRegistry = incomingRegistryIds.some((id) => personRegistryIds.includes(id));
    const claimsVerified = input.channels.some((ch) => bound.some((bp) => sameChannel(bp, ch)));
    if (
      claimsPersonalEmail ||
      claimsPersonalMobile ||
      claimsWhatsApp ||
      claimsRegistry ||
      claimsSocialProfile ||
      claimsVerified
    ) {
      claimedBy.add(person.id);
    }
  }

  const qualified: { contactId: string; matchRule: PersonResolveHit['matchRule']; corroborated: boolean }[] = [];

  for (const person of candidatePeople) {
    const exactSameName = normalizePersonName(person.fullName) === incomingNormName;
    const personPersonalEmails = observedPersonalEmails(person);
    const personSocialHandles = observedPersonalSocialHandles(person);
    const personLinkedins = personSocialHandles.get('linkedin') ?? [];
    const personXings = personSocialHandles.get('xing') ?? [];
    const personWhatsApps = observedPersonalWhatsApps(person).filter(
      (wa) => !sharedCompanyWhatsApps.has(wa),
    );
    const personRegistryIds = registryIds(person);
    const personConflictPhones = observedPersonalPhones(person).filter(
      (phone) => !sharedCompanyPhones.has(phone),
    );
    const personConfirmedPersonalMobiles = observedConfirmedPersonalMobiles(person).filter(
      (phone) => !sharedCompanyPhones.has(phone),
    );
    const personPhoneExtensions = observedPhoneExtensions(person);
    const personDirectLandlines = [
      ...new Set(
        person.contactPoints
          .filter(
            (pt) =>
              pt.type === 'phone' &&
              !normalizeContactPhoneExt(pt.phoneExt) &&
              (pt.phoneType === 'landline' || pt.phoneType === 'unknown'),
          )
          .map((pt) => normalizedChannel('phone', pt.value))
          .filter((v): v is string => v !== null && !sharedCompanyPhones.has(v)),
      ),
    ];
    const personExclusiveDirectDigits = collectExclusiveDirectDigitsFromList(
      person.contactPoints,
      sharedCompanyWhatsApps,
    );
    const personPages = personObservedPages(person);
    const samePage =
      incomingPages.size > 0 && [...incomingPages].some((page) => personPages.has(page));
    const bound = verifiedChannels(person);

    const sharedLinkedin = incomingLinkedins.some((url) => personLinkedins.includes(url));
    const sharedXing = incomingXings.some((url) => personXings.includes(url));
    const sharedPersonalEmail = incomingPersonalEmails.some((email) =>
      personPersonalEmails.includes(email),
    );
    const sharedPersonalMobile = incomingConfirmedPersonalMobiles.some((phone) =>
      personConfirmedPersonalMobiles.includes(phone),
    );
    const sharedWhatsApp = incomingWhatsApps.some((wa) => personWhatsApps.includes(wa));
    const hasStrongCorroboration =
      sharedLinkedin || sharedXing || sharedPersonalEmail || sharedPersonalMobile || sharedWhatsApp;

    // 明确不同身份证据 → 绝不合并；仅当同页精确同名的同卡多邮箱严格超集覆盖已有全部个人邮箱时允许补挂额外邮箱
    const sameCardEmailSupersetAllowed =
      sameCardEmails.size >= 2 &&
      exactSameName &&
      samePage &&
      sharedPersonalEmail &&
      personPersonalEmails.length > 0 &&
      incomingPersonalEmails.length > personPersonalEmails.length &&
      personPersonalEmails.every((email) => incomingPersonalEmails.includes(email)) &&
      incomingPersonalEmails.every((email) => sameCardEmails.has(email));
    const emailConflict =
      incomingPersonalEmails.length > 0 &&
      personPersonalEmails.length > 0 &&
      !sameCardEmailSupersetAllowed &&
      !incomingPersonalEmails.every((email) => personPersonalEmails.includes(email));
    let socialProfileConflict = false;
    for (const [platform, handles] of incomingSocialHandles) {
      const existingHandles = personSocialHandles.get(platform);
      if (
        handles.length > 0 &&
        existingHandles &&
        existingHandles.length > 0 &&
        !handles.every((handle) => existingHandles.includes(handle))
      ) {
        socialProfileConflict = true;
        break;
      }
    }
    const registryConflict =
      incomingRegistryIds.length > 0 &&
      personRegistryIds.length > 0 &&
      new Set([...personRegistryIds, ...incomingRegistryIds]).size > 1;
    const phoneConflict =
      incomingConflictPhones.length > 0 &&
      personConflictPhones.length > 0 &&
      !incomingConflictPhones.every((phone) => personConflictPhones.includes(phone));
    const whatsappConflict =
      incomingWhatsApps.length > 0 &&
      personWhatsApps.length > 0 &&
      !incomingWhatsApps.every((wa) => personWhatsApps.includes(wa));
    const phoneExtConflict = hasPhoneExtensionConflict(
      incomingPhoneExtensions,
      personPhoneExtensions,
    );
    // 缺口 2：非共用直拨座机（DID）冲突 — 无强同人佐证时，同页或共享 7+ 位局向/总机前缀的不同直拨座机禁止纯姓名合并
    const directLandlineConflict =
      !hasStrongCorroboration &&
      incomingDirectLandlines.length > 0 &&
      personDirectLandlines.length > 0 &&
      !incomingDirectLandlines.some((line) => personDirectLandlines.includes(line)) &&
      (samePage ||
        incomingDirectLandlines.some((a) =>
          personDirectLandlines.some((b) => sharesCorporateDidPrefix(a, b)),
        ));
    // 缺口 3：跨渠道独占个人移动/直联号冲突（mobile + whatsapp + zalo + viber 互不相交且无强邮箱/社媒佐证）
    const crossChannelPersonalDirectConflict =
      !sharedLinkedin &&
      !sharedXing &&
      !sharedPersonalEmail &&
      incomingExclusiveDirectDigits.size > 0 &&
      personExclusiveDirectDigits.size > 0 &&
      !directDigitSetsOverlap(incomingExclusiveDirectDigits, personExclusiveDirectDigits);
    const boundEmails = bound.filter((bp) => bp.type === 'email');
    const canExpandVerifiedEmails =
      sameCardEmailSupersetAllowed &&
      boundEmails.length > 0 &&
      boundEmails.every((be) => input.channels.some((ic) => sameChannel(be, ic)));
    const verifiedPointConflict = input.channels.some((ch) => {
      if (!bound.some((bp) => bp.type === ch.type) || bound.some((bp) => sameChannel(bp, ch))) {
        return false;
      }
      if (canExpandVerifiedEmails && ch.type === 'email') {
        const normEmail = normalizedChannel('email', ch.value);
        if (normEmail && sameCardEmails.has(normEmail)) {
          return false;
        }
      }
      return true;
    });
    const claimedByOther = [...claimedBy].some((id) => id !== person.id);

    if (
      emailConflict ||
      registryConflict ||
      socialProfileConflict ||
      phoneConflict ||
      whatsappConflict ||
      phoneExtConflict ||
      directLandlineConflict ||
      crossChannelPersonalDirectConflict ||
      verifiedPointConflict ||
      claimedByOther
    ) {
      continue;
    }

    // A claim from a different page or an earlier job cannot inherit points by name alone.
    if (input.pageBinding && (!exactSameName || input.pageBinding.status !== 'CURRENT' ||
        (!hasStrongCorroboration && (!samePage || input.channels.length > 0)))) continue;
    if (hasStrongCorroboration) {
      qualified.push({
        contactId: person.id,
        matchRule: 'name_channel_corroborated',
        corroborated: true,
      });
      continue;
    }

    // 非精确同名的兼容写法（如 M. Weber ↔ Markus Weber）只允许强独占渠道佐证归并，绝不走纯姓名合并
    if (!exactSameName) {
      continue;
    }

    // M2：单个拉丁字母词或仅首字母的名字不得走纯姓名合并，必须有个人邮箱/个人手机/个人 WhatsApp/领英/XING/注册处 ID 佐证
    if (!incomingHasSufficientName || !hasSufficientNameForNameOnlyMerge(person.fullName)) {
      continue;
    }

    const existingTitle = cleanDiscoveredContactTitle(person.title, person.fullName) ?? null;

    if (existingTitle && incomingTitle && areTitlesEquivalent(existingTitle, incomingTitle)) {
      qualified.push({
        contactId: person.id,
        matchRule: 'name_title_equivalent',
        corroborated: false,
      });
      continue;
    }

    if (!existingTitle || !incomingTitle) {
      qualified.push({
        contactId: person.id,
        matchRule: 'name_title_missing',
        corroborated: false,
      });
      continue;
    }

    // 双方都有非等价头衔：若明显是两个不同职位（如 CFO vs Sales Manager，或有歧义未收录缩写如 CPO）且无同人渠道佐证，按 ambiguous 保持两条
    if (areTitlesClearlyDistinctRoles(existingTitle, incomingTitle)) {
      continue;
    }

    if (samePage) {
      qualified.push({
        contactId: person.id,
        matchRule: 'name_same_page',
        corroborated: false,
      });
      continue;
    }

    if (input.sameRunContactIds?.has(person.id)) {
      qualified.push({
        contactId: person.id,
        matchRule: 'name_same_run',
        corroborated: false,
      });
    }
  }

  if (qualified.length === 1) {
    return { contactId: qualified[0]!.contactId, matchRule: qualified[0]!.matchRule };
  }
  if (qualified.length > 1) {
    const corroborated = qualified.filter((item) => item.corroborated);
    if (corroborated.length === 1) {
      return { contactId: corroborated[0]!.contactId, matchRule: corroborated[0]!.matchRule };
    }
  }
  return null;
}

/**
 * Dedicated website recrawl departure/other-employer downgrade matcher (used explicitly by
 * `persistDiscoveredContacts` when a previously CURRENT contact is re-observed as FORMER_SUSPECTED
 * or other_employer with zero incoming personal channels). Keeps `resolveSameCompanyNamedPerson`
 * strict against name-only history merges while preventing duplicate namesake rows on departure.
 */
export function resolveWebsiteDepartureDowngradeTarget(
  input: Pick<
    SameCompanyNamedResolveInput,
    'people' | 'fullName' | 'title' | 'pageBinding' | 'channels' | 'registryValues' | 'sourcePages'
  > & { observedAt: Date | null },
): PersonResolveHit | null {
  const binding = input.pageBinding;
  if (!binding || input.channels.length > 0) return null;
  const isDowngrade =
    binding.status === 'FORMER_SUSPECTED' ||
    (binding.status === 'PENDING_VERIFY' && binding.reason === 'other_employer');
  // A late, channel-free staff page may describe the same employment before departure.
  // Require a unique name and equivalent title. Never infer a return to work from it.
  if (!isDowngrade && (binding.status !== 'CURRENT' || !input.observedAt)) return null;

  const incomingNormName = normalizePersonName(input.fullName);
  if (!incomingNormName || !hasSufficientNameForNameOnlyMerge(input.fullName)) return null;

  const incomingPages = new Set(
    input.sourcePages
      .map((page) => normalizeSourcePageKey(page))
      .filter((v): v is string => Boolean(v)),
  );
  const pendingEmails = [
    binding.pending?.email,
    ...(binding.pending?.additionalEmails ?? []),
  ]
    .map((v) => (v ? normalizedChannel('email', v) : null))
    .filter((v): v is string => Boolean(v));
  const incomingTitle = cleanDiscoveredContactTitle(input.title, input.fullName) ?? null;
  const strippedIncomingTitle = (incomingTitle ?? '')
    .replace(/^(?:former|ex|retired|past|ancien(?:ne)?|ehemalige[rn]?|ex-)\s+/iu, '')
    .trim();

  const exactMatches = input.people.filter(
    (person) =>
      normalizePersonName(person.fullName) === incomingNormName &&
      hasSufficientNameForNameOnlyMerge(person.fullName),
  );
  if (exactMatches.length === 0) return null;

  const qualified: string[] = [];
  for (const person of exactMatches) {
    if (
      input.registryValues.length > 0 &&
      registryIds(person).length > 0 &&
      !registryIds(person).some((id) => input.registryValues.includes(id))
    ) {
      continue;
    }
    const candidatePages = personObservedPages(person);
    const samePage =
      incomingPages.size > 0 && [...incomingPages].some((page) => candidatePages.has(page));
    const existingEmails = observedPersonalEmails(person);
    const pendingEmailMatch =
      pendingEmails.length > 0 && pendingEmails.some((pe) => existingEmails.includes(pe));
    const existingTitle = cleanDiscoveredContactTitle(person.title, person.fullName) ?? null;
    if (!isDowngrade) {
      if (exactMatches.length === 1 && person.affiliationStatus === 'FORMER_SUSPECTED' &&
          input.observedAt && person.lastSeenAt && input.observedAt < person.lastSeenAt &&
          existingTitle && strippedIncomingTitle && areTitlesEquivalent(existingTitle, strippedIncomingTitle)) {
        return { contactId: person.id, matchRule: 'website_before_departure' };
      }
      continue;
    }
    const compatibleTitle =
      !existingTitle ||
      !strippedIncomingTitle ||
      areTitlesEquivalent(existingTitle, strippedIncomingTitle) ||
      !areTitlesClearlyDistinctRoles(existingTitle, strippedIncomingTitle);
    if (samePage || pendingEmailMatch || (exactMatches.length === 1 && compatibleTitle)) {
      qualified.push(person.id);
    }
  }
  if (qualified.length === 1) {
    return { contactId: qualified[0]!, matchRule: 'website_departure_downgrade' };
  }
  return null;
}
