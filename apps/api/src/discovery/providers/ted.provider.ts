import { productSearchAnchors, readProductIntent } from '../product-intent';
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
import type { TedAwardNotice } from '../../adapters/ted-api';
import type { TedSearchInput, TedSearchOutput } from '../../tools/source-tools';
import type { ExecutionBroker } from '../../tools/tool-contract';
import { ToolDurableResultProjectionError } from '../../tools/tool-broker';
import { companyIdentity, normalizeDomain } from '../identity';
import { pickBestByName } from '../name-match';
import { BudgetOperationReplayError } from '../../tools/budget-store';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import {
  DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
  buildDiscoveryCompanyResultLineage,
  createDiscoveryCompanyReceiptCollector,
  isDiscoveryCompanyLineageInvalid,
} from '../company-discovery-lineage';
import {
  isNonCommercialBuyerName,
  tenderRegulatoryExtendedAttributesEnabled,
} from '../tender-buyer-filter';
import { buildTedBuyerContactBundle } from '../tender-regulatory-contacts';
import { classifyTedAwardWinner } from './ted-role-classifier';

const PARSER_VERSION = 'ted/v1';
const NOTICE_DETAIL_BASE = 'https://ted.europa.eu/en/notice/-/detail/';
// CC BY 4.0 / 2011/833/EU：绿事实可商用但**署名是 license 义务，不可省**（spec §3.1）。
const TED_ATTRIBUTION = 'Source: TED — © European Union; reused under CC BY 4.0';
/** 持久投影 ted-search/v1 的 awards 数上限（超出即整包 TOOL_DURABLE_RESULT_PROJECTION_REJECTED）。 */
const TED_DURABLE_AWARDS_MAX = 32;
const DEFAULT_SINCE_DAYS = 30;
const TED_LICENSE = 'CC BY 4.0'; // §8.5 写入 field_evidence.license（展示/法务 token；SPDX slug 'CC-BY-4.0' 见 attributes.ted.license）
const BUYER_ALIGN_MIN_SCORE = 0.9;

export function tedProductTerms(query: Pick<CompanyDiscoveryQuery, 'filters'>): string[] {
  return productSearchAnchors(query)
    .map((term) => term.normalize('NFKC').replace(/[^\p{Script=Latin}\p{M}\p{N} -]+/gu, ' ').trim())
    .filter((term) => /\p{Script=Latin}/u.test(term) && term.length <= 120)
    .slice(0, 3);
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

  private emptyLineage(): DiscoveryResult {
    return {
      records: [],
      costCents: 0,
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
    const filters = query.filters ?? {};
    const cpvCodes = readCpvCodes(filters);
    if (!cpvCodes.length) return this.emptyLineage(); // 无 CPV → 不启动（绝不裸拉全库）

    const productTerms = tedProductTerms(query);
    if (readProductIntent(filters).confirmed_products.length && productTerms.length === 0) {
      return this.emptyLineage();
    }

    if (!this.deps?.broker) {
      console.warn('[ted] broker unavailable, fail-closed (no raw egress)');
      return this.emptyLineage();
    }

    const collector = createDiscoveryCompanyReceiptCollector({
      providerKey: 'ted',
      producerId: 'ted.search',
      parentOnDurableReceipt: ctx.onDurableReceipt,
    });
    collector.markExpectedInvocation();
    let notices: TedAwardNotice[];
    try {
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
      notices = res.data.awards ?? [];
    } catch (err) {
      if (collector.isForwardingFailure(err) || isDiscoveryCompanyLineageInvalid(err)) {
        throw err;
      }
      if (err instanceof BudgetOperationReplayError) throw err;
      if (err instanceof ToolDurableResultProjectionError) collector.markInvocationFailed();

      console.warn(`[ted] discover failed: ${String(err).slice(0, 150)}`);
      const observation = collector.finish([]);
      return {
        records: [],
        costCents: 0,
        lineage: buildDiscoveryCompanyResultLineage({
          providerKey: 'ted',
          recordCount: 0,
          observations: [observation],
        }),
      };
    }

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
    const pubNo = company.tedPublicationNumber?.trim();
    if (!pubNo || !/^\d{1,9}-\d{4}$/u.test(pubNo)) {
      return { contacts: [], costCents: 0 };
    }
    if (!this.deps?.broker) {
      return { contacts: [], costCents: 0 };
    }
    try {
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
      const notice = (res.data.awards ?? []).find((n) => n.publicationNumber === pubNo) ?? res.data.awards?.[0];
      if (!notice || !notice.buyerEmails?.length) {
        return { contacts: [], costCents: 0 };
      }
      // S2：联合采购多买方无法安全归属邮箱，宁缺勿错。
      const distinctBuyers = [...new Set(notice.buyerNames.map((n) => n.trim()).filter(Boolean))];
      if (distinctBuyers.length !== 1) {
        return { contacts: [], costCents: 0 };
      }
      const soleBuyer = distinctBuyers[0]!;
      const alignment = pickBestByName(company.name, [{ name: soleBuyer }], (b) => b.name);
      if (!alignment || alignment.score < BUYER_ALIGN_MIN_SCORE) {
        return { contacts: [], costCents: 0 };
      }

      const bundle = buildTedBuyerContactBundle({
        buyerName: soleBuyer,
        buyerEmails: notice.buyerEmails,
        publicationNumber: notice.publicationNumber ?? pubNo,
        observedAt: new Date().toISOString(),
      });
      return {
        contacts: bundle.contacts,
        ...(bundle.companyChannels.length ? { companyChannels: bundle.companyChannels } : {}),
        costCents: 0,
      };
    } catch (err) {
      if (isExecutionControlError(err) || err instanceof BudgetOperationReplayError) throw err;
      if (err instanceof Error && err.message === 'DOMAIN_ACK_CONSUMER_BINDING_MISSING') throw err;
      console.warn(`[ted] contact discover failed: ${String(err).slice(0, 120)}`);
      return { contacts: [], costCents: 0 };
    }
  }
}

/** raw-source 契约的数组上限：去重后截断。 */
const TED_ARRAY_CAP = 20;
const TED_RELATIONSHIPS_MAX = 50;
const TED_RELATIONSHIPS_MAX_BUYERS_WHEN_TRUNCATED = 10;
/** TED 名称里的排版标点换成 ASCII 等价（STRUCTURED_TOKEN 不收 ’ – —）。 */
const TED_NAME_PUNCTUATION: ReadonlyArray<readonly [RegExp, string]> = [
  [/[’‘“”"]/gu, "'"],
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

function tedIdentifier(raw?: string): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  return /^[\p{L}\p{N}][\p{L}\p{N} ._:/-]{0,79}$/u.test(value) ? value : undefined;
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

  const buyerRelationships = notice.buyerNames.map((name, idx) => {
    const iso2 = toAlpha2(notice.buyerCountries[idx]);
    return prune({ role: 'buyer', name: name.trim(), country: iso2 });
  });
  const winnerRelationships = notice.winners
    .filter((w) => w.name.trim())
    .map((w) =>
      prune({
        role: 'winner',
        name: normalizeTedCompanyName(w.name),
        country: toAlpha2(w.country),
        identifier: tedIdentifier(w.identifier),
      }),
    );

  const records: ProviderCompanyRecord[] = [];
  for (let i = 0; i < notice.winners.length; i += 1) {
    const w = notice.winners[i]!;
    if (!w.name.trim()) continue;
    const normalizedName = normalizeTedCompanyName(w.name);
    if (isNonCommercialBuyerName(normalizedName)) continue;

    const domain = w.internetAddress ? (normalizeDomain(w.internetAddress) ?? undefined) : undefined;
    const roleClassification = classifyTedAwardWinner({
      winnerName: normalizedName,
      cpvCodes: notice.cpvCodes,
      noticeType: notice.noticeType,
    });
    const idValue = tedIdentifier(w.identifier);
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
          .update(`ted:${notice.publicationNumber ?? ''}:${w.name}:${w.identifier ?? ''}`)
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
