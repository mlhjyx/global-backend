import type { Prisma } from '@prisma/client';
import {
  carriesChannel,
  isPersonalMailbox,
  isPersonalMobilePhone,
  loadCompanyPeople,
  normalizedChannel,
  normalizedLinkedinForIdentity,
  normalizeSourcePageKey,
  observedPersonalEmails,
  observedPersonalPhones,
  observedPersonLinkedinUrls,
  otherCompanyClaimsChannel,
  personObservedPages,
  registryIds,
  sameChannel,
  similarNames,
  verifiedChannels,
  type PersonalChannel,
} from './person-binding';
import { normalizePersonName } from './person-name';
import { areTitlesClearlyDistinctRoles, areTitlesEquivalent } from './contact-title-equivalence';
import { cleanDiscoveredContactTitle } from './providers/team-context-title';

export interface PersonResolveHit {
  contactId: string;
  matchRule:
    | 'external_id'
    | 'email_exact'
    | 'phone_exact'
    | 'linkedin_exact'
    | 'roster_target'
    | 'name_channel_corroborated'
    | 'name_title_equivalent'
    | 'name_title_missing'
    | 'name_same_page'
    | 'name_same_run';
}

export async function resolvePersonIdentity(tx: Prisma.TransactionClient, input: {
  people: Awaited<ReturnType<typeof loadCompanyPeople>>;
  workspaceId: string;
  companyId: string;
  fullName: string;
  channels: PersonalChannel[];
  published: boolean;
  registryValues: string[];
}): Promise<{ hit: PersonResolveHit | null; ambiguous: boolean }> {
  const people = input.people;
  const matches = new Map<string, PersonResolveHit['matchRule']>();
  const claimedBy = new Set<string>();
  for (const channel of input.channels) {
    const owners = people.filter(person => carriesChannel(person, channel));
    owners.forEach(person => claimedBy.add(person.id));
    const [owner] = owners;
    if (!input.published || owners.length !== 1 || !owner ||
        !verifiedChannels(owner).some(p => sameChannel(p, channel))) continue;
    if (!await otherCompanyClaimsChannel(tx, input.workspaceId, input.companyId, channel, owner))
      matches.set(owner.id, `${channel.type}_exact`);
  }
  for (const person of people) {
    if (registryIds(person).some(id => input.registryValues.includes(id))) matches.set(person.id, 'external_id');
  }
  if (matches.size === 1 && input.registryValues.length <= 1) {
    const [contactId, matchRule] = [...matches][0]!;
    const candidate = people.find(p => p.id === contactId)!;
    const idConflict = new Set([...registryIds(candidate), ...input.registryValues]).size > 1;
    const bound = verifiedChannels(candidate);
    const pointConflict = input.channels.some(c => bound.some(p => p.type === c.type) &&
      !bound.some(p => sameChannel(p, c)));
    if (!idConflict && !pointConflict && [...claimedBy].every(id => id === contactId))
      return { hit: { contactId, matchRule }, ambiguous: false };
  }
  return { hit: null, ambiguous: matches.size > 0 || claimedBy.size > 0 ||
    input.registryValues.length > 1 || people.some(p => similarNames(input.fullName, p.fullName)) };
}

export interface SameCompanyNamedResolveInput {
  people: Awaited<ReturnType<typeof loadCompanyPeople>>;
  fullName: string;
  title?: string;
  channels: PersonalChannel[];
  registryValues: string[];
  sourcePages: readonly (string | null | undefined)[];
  sameRunContactIds?: ReadonlySet<string>;
}

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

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

  const sameNamePeople = input.people.filter(
    (person) => normalizePersonName(person.fullName) === incomingNormName,
  );
  if (sameNamePeople.length === 0) return null;

  // 仅个人邮箱（排除 info@/sales@ 等公共职能箱与招聘箱）参与冲突判定与同人佐证
  const incomingPersonalEmails = [
    ...new Set(
      input.channels
        .filter((c) => c.type === 'email')
        .map((c) => normalizedChannel('email', c.value))
        .filter((v): v is string => v !== null && isPersonalMailbox(v)),
    ),
  ];
  const incomingLinkedins = [
    ...new Set([
      ...input.channels
        .filter((c) => c.type === 'linkedin')
        .map((c) => normalizedLinkedinForIdentity(c.value)),
      ...input.sourcePages.map((page) => (page ? normalizedLinkedinForIdentity(page) : null)),
    ].filter((v): v is string => Boolean(v))),
  ];
  const incomingRegistryIds = [...new Set(input.registryValues)];

  // 同一公司内多个不同规范化姓名共用的号码视为公司总机/办公电话，不按个人手机号判冲突
  const phoneNameOwners = new Map<string, Set<string>>();
  for (const person of input.people) {
    const pNorm = normalizePersonName(person.fullName) || person.id;
    for (const phone of observedPersonalPhones(person)) {
      let names = phoneNameOwners.get(phone);
      if (!names) {
        names = new Set();
        phoneNameOwners.set(phone, names);
      }
      names.add(pNorm);
    }
  }
  const sharedCompanyPhones = new Set<string>();
  for (const [phone, names] of phoneNameOwners) {
    if (names.size > 1) sharedCompanyPhones.add(phone);
  }
  const incomingPersonalPhones = [
    ...new Set(
      input.channels
        .filter((c) => c.type === 'phone' && isPersonalMobilePhone(c.value))
        .map((c) => normalizedChannel('phone', c.value))
        .filter((v): v is string => v !== null && !sharedCompanyPhones.has(v)),
    ),
  ];

  const incomingPages = new Set(
    input.sourcePages
      .map((page) => normalizeSourcePageKey(page))
      .filter((v): v is string => Boolean(v)),
  );
  const incomingTitle = cleanDiscoveredContactTitle(input.title, input.fullName) ?? null;
  const incomingHasSufficientName = hasSufficientNameForNameOnlyMerge(input.fullName);

  // 本公司内已有其他联系人占用了本次观测的强个人标识（个人邮箱 / 领英 / 注册处 ID / 独占已验渠道）
  const claimedBy = new Set<string>();
  for (const person of input.people) {
    const personPersonalEmails = observedPersonalEmails(person);
    const personLinkedins = observedPersonLinkedinUrls(person);
    const personRegistryIds = registryIds(person);
    const bound = verifiedChannels(person);
    const claimsPersonalEmail = incomingPersonalEmails.some((email) =>
      personPersonalEmails.includes(email),
    );
    const claimsSocialProfile = incomingLinkedins.some((url) => personLinkedins.includes(url));
    const claimsRegistry = incomingRegistryIds.some((id) => personRegistryIds.includes(id));
    const claimsVerified = input.channels.some((ch) => bound.some((bp) => sameChannel(bp, ch)));
    if (claimsPersonalEmail || claimsRegistry || claimsSocialProfile || claimsVerified) {
      claimedBy.add(person.id);
    }
  }

  const qualified: { contactId: string; matchRule: PersonResolveHit['matchRule']; corroborated: boolean }[] = [];

  for (const person of sameNamePeople) {
    const personPersonalEmails = observedPersonalEmails(person);
    const personLinkedins = observedPersonLinkedinUrls(person);
    const personRegistryIds = registryIds(person);
    const personPersonalPhones = observedPersonalPhones(person).filter(
      (phone) => !sharedCompanyPhones.has(phone),
    );
    const bound = verifiedChannels(person);

    // 明确不同身份证据 → 绝不合并
    const emailConflict =
      incomingPersonalEmails.length > 0 &&
      personPersonalEmails.length > 0 &&
      !incomingPersonalEmails.every((email) => personPersonalEmails.includes(email));
    const socialProfileConflict =
      incomingLinkedins.length > 0 &&
      personLinkedins.length > 0 &&
      !incomingLinkedins.every((url) => personLinkedins.includes(url));
    const registryConflict =
      incomingRegistryIds.length > 0 &&
      personRegistryIds.length > 0 &&
      new Set([...personRegistryIds, ...incomingRegistryIds]).size > 1;
    const phoneConflict =
      incomingPersonalPhones.length > 0 &&
      personPersonalPhones.length > 0 &&
      !incomingPersonalPhones.every((phone) => personPersonalPhones.includes(phone));
    const verifiedPointConflict = input.channels.some(
      (ch) => bound.some((bp) => bp.type === ch.type) && !bound.some((bp) => sameChannel(bp, ch)),
    );
    const claimedByOther = [...claimedBy].some((id) => id !== person.id);

    if (
      emailConflict ||
      registryConflict ||
      socialProfileConflict ||
      phoneConflict ||
      verifiedPointConflict ||
      claimedByOther
    ) {
      continue;
    }

    const sharedLinkedin = incomingLinkedins.some((url) => personLinkedins.includes(url));
    const sharedPersonalEmail = incomingPersonalEmails.some((email) =>
      personPersonalEmails.includes(email),
    );
    if (sharedLinkedin || sharedPersonalEmail) {
      qualified.push({
        contactId: person.id,
        matchRule: 'name_channel_corroborated',
        corroborated: true,
      });
      continue;
    }

    // M2：单个拉丁字母词或仅首字母的名字不得走纯姓名合并，必须有个人邮箱/领英/注册处 ID 佐证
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

    const personPages = personObservedPages(person);
    const samePage =
      incomingPages.size > 0 && [...incomingPages].some((page) => personPages.has(page));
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
