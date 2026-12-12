import { productSearchAnchors, readProductIntent } from '../product-intent';
import { normalizeTedProductTerms } from '../../adapters/ted-product-terms';
import { createHash } from 'node:crypto';
import {
  CompanyDiscoveryAdapter,
  CompanyDiscoveryQuery,
  ContactDiscoveryAdapter,
  ContactDiscoveryContext,
  ContactDiscoveryResult,
  DiscoveryOptions,
  DiscoveryResult,
  ExecutionContext,
  ProviderCompanyRecord,
  SourceClass,
} from '../provider-contract';
import { mapTedWinners, sharedTedCountry, type TedAwardNotice } from '../../adapters/ted-api';
import type { TedSearchInput, TedSearchOutput } from '../../tools/source-tools';
import type { ExecutionBroker } from '../../tools/tool-contract';
import { companyIdentity, normalizeDomain } from '../identity';
import { pickBestByName } from '../name-match';
import {
  DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
  buildDiscoveryCompanyResultLineage,
  createDiscoveryCompanyReceiptCollector,
} from '../company-discovery-lineage';
import {
  isNonCommercialBuyerName,
  tenderRegulatoryExtendedAttributesEnabled,
} from '../tender-buyer-filter';
import { buildTedBuyerContactBundle } from '../tender-regulatory-contacts';
import { classifyTedAwardWinner } from './ted-role-classifier';

const PARSER_VERSION = 'ted/v3';
const NOTICE_DETAIL_BASE = 'https://ted.europa.eu/en/notice/-/detail/';
// CC BY 4.0 / 2011/833/EU：绿事实可商用但**署名是 license 义务，不可省**（spec §3.1）。
const TED_ATTRIBUTION = 'Source: TED — © European Union; reused under CC BY 4.0';
/** 持久投影 ted-search/v1 的 awards 数上限（超出即整包 TOOL_DURABLE_RESULT_PROJECTION_REJECTED）。 */
const TED_DURABLE_AWARDS_MAX = 32;
const DEFAULT_SINCE_DAYS = 30;
const TED_LICENSE = 'CC BY 4.0'; // §8.5 写入 field_evidence.license（展示/法务 token；SPDX slug 'CC-BY-4.0' 见 attributes.ted.license）
const BUYER_ALIGN_MIN_SCORE = 0.9;

export function tedProductTerms(query: Pick<CompanyDiscoveryQuery, 'filters'>): string[] {
  const confirmed = readProductIntent(query.filters).confirmed_products;
  return normalizeTedProductTerms([...confirmed, ...productSearchAnchors(query)]);
}

const TED_ID_SCHEME = 'ted-natid'; // §8.4 国别税号/注册号命名空间（绝不与 lei 等其它 id 体系串号）

/**
 * TED 中标发现与采购方联系方式 Provider（归 public_intelligence 类）：
 *  - 公司发现（L0）：中标公告 → 每个商业中标商一条候选公司记录（过滤政府/军方/高校/占位名）；
 *    扩展属性（金额/规模/标题/标段描述/买方城市与网址）受 `TENDER_REGULATORY_EXTENDED_ATTRIBUTES_ENABLED`
 *    开关控制（默认关），在 F1 放开 Raw 白名单前与 main 保持一致。
 *  - 联系人发现（L2，`ContactDiscoveryAdapter`）：对已物化且带 `ted.publication_number` 的单买方公司
 *    精准回查公告，把采购方个人邮箱写入联系人层、职能信箱（如 info@/vergabe@）写入 `company_contact_channel`
 *    （均标注 `source_type='tender'`），绝不把采购方邮箱错挂到中标私企，也不凭空建机关空壳公司。
 */
export class TedDiscoveryProvider implements CompanyDiscoveryAdapter, ContactDiscoveryAdapter {
  readonly key = 'ted';
  readonly classes: SourceClass[] = ['public_intelligence'];
  readonly companyResultLineage = DISCOVERY_COMPANY_RESULT_LINEAGE_V1;

  constructor(private readonly deps?: { broker?: ExecutionBroker }) {}

  private notAttempted(reasonCode: string): DiscoveryResult {
    return {
      records: [],
      costCents: 0,
      outcome: { errorClass: 'PARAM_INVALID', reasonCode },
      lineage: buildDiscoveryCompanyResultLineage({
        providerKey: 'ted',
        recordCount: 0,
        observations: [],
      }),
    };
  }

  async discoverCompanies(
    query: CompanyDiscoveryQuery,
    ctx: ExecutionContext,
    opts?: DiscoveryOptions,
  ): Promise<DiscoveryResult> {
    ctx.signal?.throwIfAborted();
    const filters = query.filters ?? {};
    const cpvCodes = readCpvCodes(filters);
    if (!cpvCodes.length) return this.notAttempted('CPV_MISSING'); // 无 CPV → 不启动（绝不裸拉全库）

    const productTerms = tedProductTerms(query);
    if (readProductIntent(filters).confirmed_products.length && productTerms.length === 0) {
      return this.notAttempted('TED_PRODUCT_TERMS_INVALID');
    }

    if (!this.deps?.broker) throw new Error('TED_BROKER_UNAVAILABLE');

    const collector = createDiscoveryCompanyReceiptCollector({
      providerKey: 'ted',
      producerId: 'ted.search',
      parentOnDurableReceipt: ctx.onDurableReceipt,
    });
    collector.markExpectedInvocation();
    const res = await this.deps.broker.invoke<TedSearchInput, TedSearchOutput>(
      'ted.search',
      {
        kind: 'award',
        params: {
          cpvCodes,
          ...(productTerms.length ? { productTerms } : {}),
          buyerCountries: readBuyerCountries(filters),
          sinceDays: readSinceDays(filters),
          maxRecords: Math.min(query.limit ?? 25, TED_DURABLE_AWARDS_MAX),
        },
      },
      { ...ctx, onDurableReceipt: collector.onDurableReceipt, purpose: 'discovery' },
    );
    ctx.signal?.throwIfAborted();
    const notices = res.data.awards;
    if (!Array.isArray(notices)) throw new Error('TED_RESPONSE_INVALID');

    const blocked = new Set((opts?.blockedDomains ?? []).map((d) => d.toLowerCase()));
    const now = new Date().toISOString();
    const dedup = new Map<string, ProviderCompanyRecord>();
    for (const notice of notices) {
      for (const rec of mapNoticeToRecords(notice, now)) {
        if (rec.domain && blocked.has(rec.domain)) continue;
        const key = companyIdentity({
          name: rec.name,
          domain: rec.domain,
          country: rec.country,
          identifier: rec.identifier,
        }).dedupeKey;
        if (!dedup.has(key)) dedup.set(key, rec);
      }
    }
    const records = [...dedup.values()];
    const observation = collector.finish(records.map((_, index) => index));
    const lineage = buildDiscoveryCompanyResultLineage({
      providerKey: 'ted',
      recordCount: records.length,
      observations: [observation],
    });
    return {
      records,
      costCents: 0,
      ...(lineage ? { lineage } : {}),
      outcome: records.length ? undefined : {
        errorClass: 'EMPTY_RESULT', reasonCode: notices.length ? 'NO_ELIGIBLE_WINNERS' : 'NO_ROWS',
      },
    };
  }

  /**
   * L2 联系人发现（真实租户发现流程消费方）：
   * 仅当已物化公司带 `ted.publication_number` 且公司名与公告唯一采购方（`buyerNames.length === 1`）
   * 严格对齐时，才将 `buyer-email` 按性质分流写入联系人层 / 公司渠道（`source_type='tender'`）。
   * 绝不把采购方邮箱错挂到私营中标商，也不在联合采购多买方场景下盲挂第一个买方。
   */
  async discoverContacts(
    company: {
      tedPublicationNumber?: string;
      name: string;
      domain?: string;
      country?: string;
    },
    ctx: ExecutionContext,
    _sellerCtx?: ContactDiscoveryContext,
  ): Promise<ContactDiscoveryResult> {
    ctx.signal?.throwIfAborted();
    const pubNo = company.tedPublicationNumber?.trim();
    const empty = (reason: 'tedNotAttempted' | 'tedEmpty' | 'tedIdentityConflict'): ContactDiscoveryResult =>
      ({ contacts: [], costCents: 0, diagnostics: { [reason]: 1 } });
    if (!pubNo || !/^\d{1,9}-\d{4}$/u.test(pubNo)) return empty('tedNotAttempted');
    if (!this.deps?.broker) throw new Error('TED_BROKER_UNAVAILABLE');
    const res = await this.deps.broker.invoke<TedSearchInput, TedSearchOutput>(
      'ted.search',
      {
        kind: 'award',
        params: {
          publicationNumber: pubNo,
          scope: 'ALL',
          limit: 2,
          maxRecords: 2,
        },
      },
      { ...ctx, purpose: 'discovery' },
    );
    ctx.signal?.throwIfAborted();
    const awards = res.data.awards;
    if (!Array.isArray(awards)) throw new Error('TED_RESPONSE_INVALID');
    if (!awards.length) return empty('tedEmpty');
    // A match on the company name cannot repair a mismatched publication.
    const matched = awards.filter(notice => notice.publicationNumber === pubNo);
    if (!matched.length) return empty('tedIdentityConflict');
    const emails = matched.flatMap(notice => notice.buyerEmails ?? []);
    if (!emails.length) return empty('tedEmpty');
    const buyers = new Set(matched.flatMap(notice => notice.buyerNames.map(name => name.trim()).filter(Boolean)));
    const [buyerName] = buyers;
    if (buyers.size !== 1 || !buyerName || matched.some(notice => !notice.buyerNames.some(name => name.trim()))) {
      return empty('tedIdentityConflict');
    }
    const country = toAlpha2(company.country?.trim().toUpperCase());
    const countries = matched.flatMap(notice => notice.buyerCountries ?? []).map(code => toAlpha2(code.trim().toUpperCase()));
    if (country?.length === 2 && countries.some(code => code?.length === 2 && code !== country)) {
      return empty('tedIdentityConflict');
    }
    const alignment = pickBestByName(company.name, [{ name: buyerName }], buyer => buyer.name);
    if (!alignment || alignment.score < BUYER_ALIGN_MIN_SCORE) return empty('tedIdentityConflict');
    const bundle = buildTedBuyerContactBundle({
      buyerName, buyerEmails: emails, publicationNumber: pubNo, observedAt: new Date().toISOString(),
    });
    if (!bundle.contacts.length && !bundle.companyChannels.length) return empty('tedEmpty');
    return {
      contacts: bundle.contacts,
      ...(bundle.companyChannels.length ? { companyChannels: bundle.companyChannels } : {}),
      costCents: 0,
    };
  }
}

/** raw-source 契约的数组上限：去重后截断。 */
const TED_ARRAY_CAP = 20;
const TED_RELATIONSHIPS_MAX = 50;
const TED_RELATIONSHIPS_MAX_BUYERS_WHEN_TRUNCATED = 10;
/** TED 名称里的排版标点换成 ASCII 等价（STRUCTURED_TOKEN 不收 ’ – —）。 */
const TED_NAME_PUNCTUATION: ReadonlyArray<readonly [RegExp, string]> = [
  [/[„‟“”"«»]/gu, ' '],
  [/^[‘‚‛]([^’‘]+)[’‘]/u, '$1 '],
  [/[’‘‚‛]/gu, "'"],
  [/[–—]/gu, '-'],
  [/\p{Cc}/gu, ' '],
];

export function normalizeTedCompanyName(raw: string): string {
  let name = raw.trim();
  for (const [pattern, replacement] of TED_NAME_PUNCTUATION) name = name.replace(pattern, replacement);
  name = name.replace(/\s+/gu, ' ').trim();
  const words = name.split(' ');
  return words.length > 16 ? words.slice(0, 16).join(' ') : name;
}

function dedupeCapped(values: readonly string[] | undefined): string[] | undefined {
  if (!values?.length) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= TED_ARRAY_CAP) break;
  }
  return out.length ? out : undefined;
}

function buildCappedTedRelationships(
  buyers: ReadonlyArray<Record<string, unknown>>,
  winners: ReadonlyArray<Record<string, unknown>>,
  selfRelation: Record<string, unknown>,
): { relationships: Array<Record<string, unknown>>; truncated: boolean } {
  const total = buyers.length + winners.length;
  if (total <= TED_RELATIONSHIPS_MAX) {
    return { relationships: [...buyers, ...winners], truncated: false };
  }
  const keptBuyers = buyers.slice(
    0,
    Math.min(buyers.length, TED_RELATIONSHIPS_MAX_BUYERS_WHEN_TRUNCATED),
  );
  const winnerSlots = Math.max(0, TED_RELATIONSHIPS_MAX - keptBuyers.length);
  const selfKey = JSON.stringify(selfRelation);
  const keptWinners: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  if (winnerSlots > 0) {
    keptWinners.push(selfRelation);
    seen.add(selfKey);
  }
  for (const rel of winners) {
    if (keptWinners.length >= winnerSlots) break;
    const key = JSON.stringify(rel);
    if (seen.has(key)) continue;
    seen.add(key);
    keptWinners.push(rel);
  }
  const combined = [...keptBuyers, ...keptWinners];
  if (combined.length < TED_RELATIONSHIPS_MAX && buyers.length > keptBuyers.length) {
    combined.push(
      ...buyers.slice(
        keptBuyers.length,
        keptBuyers.length + (TED_RELATIONSHIPS_MAX - combined.length),
      ),
    );
  }
  return { relationships: combined, truncated: true };
}

/**
 * 一条中标公告 → 每个商业中标方一条 ProviderCompanyRecord。
 * 新增的 8 个扩展属性键受 `TENDER_REGULATORY_EXTENDED_ATTRIBUTES_ENABLED` 开关保护（默认关），
 * 确保在 F1 放开 Raw 白名单前与 main 输出一致，不被清洗层拒收。
 */
export function mapNoticeToRecords(
  notice: TedAwardNotice,
  now: string,
  opts?: { extendedAttributes?: boolean },
): ProviderCompanyRecord[] {
  const includeExtended = opts?.extendedAttributes ?? tenderRegulatoryExtendedAttributesEnabled();
  const cpv = dedupeCapped(notice.cpvCodes);
  const buyerNames = dedupeCapped(notice.buyerNames);
  const buyerCountries = dedupeCapped(notice.buyerCountries);
  const buyerCities = includeExtended ? dedupeCapped(notice.buyerCities) : undefined;
  const buyerInternetAddresses = includeExtended ? dedupeCapped(notice.buyerInternetAddresses) : undefined;
  const lotTitles = includeExtended ? dedupeCapped(notice.lotTitles) : undefined;
  const lotDescriptions = includeExtended ? dedupeCapped(notice.lotDescriptions) : undefined;

  const buyerCountry = toAlpha2(sharedTedCountry(notice.buyerNames, notice.buyerCountries));
  const buyerRelationships = notice.buyerNames.map(name =>
    prune({ role: 'buyer', name: name.trim(), country: buyerCountry }),
  );
  // 历史 ted-search/v1 回放可能仍带有按位置错配的字段，先统一复核再生成关系和公司。
  const winners = mapTedWinners({
    'winner-name': notice.winners.map(w => w.name),
    'winner-country': notice.winners.some(w => w.country) ? notice.winners.map(w => w.country) : undefined,
    'winner-identifier': notice.winners.map(w => w.identifier),
    'winner-internet-address': notice.winners.map(w => w.internetAddress),
    'winner-city': notice.winners.map(w => w.city),
    'winner-size': notice.winners.map(w => w.size),
  });
  const winnerRelationships = winners
    .filter((w) => w.name.trim())
    .map((w) =>
      prune({
        role: 'winner',
        name: normalizeTedCompanyName(w.name),
        country: toAlpha2(w.country),
        identifier: w.identifier,
      }),
    );

  const records: ProviderCompanyRecord[] = [];
  for (let i = 0; i < winners.length; i += 1) {
    const w = winners[i]!;
    if (!w.name.trim()) continue;
    const normalizedName = normalizeTedCompanyName(w.name);
    if (isNonCommercialBuyerName(normalizedName)) continue;

    const domain = w.internetAddress ? (normalizeDomain(w.internetAddress) ?? undefined) : undefined;
    const roleClassification = classifyTedAwardWinner({
      winnerName: normalizedName,
      cpvCodes: notice.cpvCodes,
      noticeType: notice.noticeType,
    });
    const idValue = w.identifier;
    const country = toAlpha2(w.country);
    const selfRelation = prune({
      role: 'winner',
      name: normalizedName,
      country,
      identifier: idValue,
    });
    const relBundle = buildCappedTedRelationships(
      buyerRelationships,
      winnerRelationships,
      selfRelation,
    );
    const ted = prune({
      publication_number: notice.publicationNumber,
      publication_date: notice.publicationDate,
      notice_type: notice.noticeType,
      cpv,
      ...(includeExtended
        ? {
            total_value: notice.totalValue,
            total_value_cur: notice.totalValueCurrency,
            notice_title: notice.noticeTitle,
            title_lot: lotTitles,
            description_lot: lotDescriptions,
            buyer_city: buyerCities,
            buyer_internet_address: buyerInternetAddresses,
            winner_size: w.size,
          }
        : {}),
      buyer_names: buyerNames,
      buyer_countries: buyerCountries,
      winner_identifier: idValue,
      winner_city: w.city,
      self_role: roleClassification.tedSelfRole,
      relationships: relBundle.relationships.length ? relBundle.relationships : undefined,
      ...(relBundle.truncated ? { relationships_truncated: true } : {}),
      license: 'CC-BY-4.0',
      attribution: TED_ATTRIBUTION,
    });
    records.push({
      externalId: `ted:${notice.publicationNumber ?? 'na'}:${i}`,
      name: normalizedName,
      domain,
      country,
      identifier: idValue
        ? {
            scheme: country ? `${TED_ID_SCHEME}:${country.toLowerCase()}` : TED_ID_SCHEME,
            value: idValue,
          }
        : undefined,
      license: TED_LICENSE,
      attributes: { ted },
      provenance: {
        sourceUrl: notice.publicationNumber ? `${NOTICE_DETAIL_BASE}${notice.publicationNumber}` : NOTICE_DETAIL_BASE,
        fetchedAt: now,
        contentHash: createHash('sha256')
          .update(`ted:${notice.publicationNumber ?? ''}:${w.name}:${idValue ?? ''}`)
          .digest('hex'),
        parserVersion: PARSER_VERSION,
      },
    });
  }
  return records;
}

function readCpvCodes(filters: Record<string, unknown>): string[] {
  return csvList(filters.cpv ?? filters._cpvCodes ?? filters.classification_cpv);
}

function readBuyerCountries(filters: Record<string, unknown>): string[] {
  return csvList(filters.buyer_country ?? filters.buyer_countries ?? filters._buyerCountries).map((c) =>
    c.toUpperCase(),
  );
}

function readSinceDays(filters: Record<string, unknown>): number {
  const v = Number(filters.since_days ?? filters.sinceDays);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_SINCE_DAYS;
}

/** 逗号串或数组 → 去空 trim 后的字符串数组。 */
function csvList(v: unknown): string[] {
  if (v == null) return [];
  if (Array.isArray(v))
    return v
      .filter((x) => x != null)
      .map((x) => String(x).trim())
      .filter(Boolean);
  return String(v)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function prune(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, val]) => val != null));
}

const TED_ISO3_TO_ISO2: Record<string, string> = {
  AUT: 'AT',
  BEL: 'BE',
  BGR: 'BG',
  CHE: 'CH',
  CYP: 'CY',
  CZE: 'CZ',
  DEU: 'DE',
  DNK: 'DK',
  ESP: 'ES',
  EST: 'EE',
  FIN: 'FI',
  FRA: 'FR',
  GBR: 'GB',
  GRC: 'GR',
  HRV: 'HR',
  HUN: 'HU',
  IRL: 'IE',
  ISL: 'IS',
  ITA: 'IT',
  LIE: 'LI',
  LTU: 'LT',
  LUX: 'LU',
  LVA: 'LV',
  MLT: 'MT',
  NLD: 'NL',
  NOR: 'NO',
  POL: 'PL',
  PRT: 'PT',
  ROU: 'RO',
  SVK: 'SK',
  SVN: 'SI',
  SWE: 'SE',
  USA: 'US',
  CHN: 'CN',
  JPN: 'JP',
  KOR: 'KR',
  TUR: 'TR',
  IND: 'IN',
  CAN: 'CA',
  AUS: 'AU',
  BRA: 'BR',
  RUS: 'RU',
  UKR: 'UA',
  SRB: 'RS',
  ISR: 'IL',
};

/** ISO-3 → alpha-2（未收录保留原值）。空/无值透传。 */
export function toAlpha2(iso3?: string): string | undefined {
  if (!iso3) return iso3;
  return TED_ISO3_TO_ISO2[iso3.toUpperCase()] ?? iso3;
}
