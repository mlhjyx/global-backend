/**
 * 本地平台渠道库（`source_channel_record`）确定性查询、企业映射与匹配联系人读取（Batch 1.4-B / PR-4）：
 *
 * - 公司级发现查询只读取启用渠道中当前审批有效的 APPROVED 企业事实，保持公司 Raw 记录零 PII；
 * - 当租户线索命中对应公司时，由 `loadChannelCatalogContactsForCompany` 按公司身份读取并解密
 *   已加密存储的联系人字段（contactName/contactTitle/email/phone），交由
 *   `platform-contact-projection.ts` 按本空间禁联与四态规则投影到租户联系人/渠道层。
 */
import { getAlpha2Codes, getAlpha3Codes } from 'i18n-iso-countries/index';
import { normalizeIsoCountryCode } from '../common/iso3166-alpha3';
import type { Prisma, PrismaClient } from '@prisma/client';
import { decryptChannelRecordPii } from '../channels/channel-records';
import { hasProductTerm, productSearchAnchors, productTerms as readProductTerms, readProductIntent } from './product-intent';
import { normalizeCompanyNameTypography } from './company-name-format';
import { splitRegistrableDomain } from './corporate-group-domains';
import { companyIdentity, normalizeCompanyName, normalizeDomain } from './identity';
import { isSharedOrNonCompanyDomain } from './shared-company-domains';
import { isIso3166Alpha2 } from '../common/iso3166';
import { isStableSafeHttpsUrl } from './raw-source-provider-normalizer';
import { validateRawSourceProviderPayload } from './raw-source-provider-schema';
import { SEARCH_COUNTRY_ALIASES, targetCountryCodes } from './search-localization';
import { COUNTRY_ISO, lookupCountryIso } from './vocab';
import type { ProviderCompanyRecord } from './provider-contract';

export const CHANNEL_CATALOG_DEFAULT_LIMIT = 100;
export const CHANNEL_CATALOG_MAX_LIMIT = 500;
const CHANNEL_ROW_PAGE_SIZE = 100;
const CHANNEL_QUERY_CONCURRENCY = 8;
const PARSER_VERSION = 'channel_catalog/v1';

export interface ChannelCatalogRow {
  readonly id: string;
  readonly channelId: string;
  readonly dedupeKey: string;
  readonly reviewStatus: string;
  readonly reviewedContentHash: string | null;
  readonly name: string;
  readonly website: string | null;
  readonly country: string | null;
  readonly industry: string | null;
  readonly products: unknown;
  readonly keywords: unknown;
  readonly sourceUrl: string;
  readonly contentHash: string | null;
  readonly lastSeenAt: Date;
  readonly channel?: { name: string; category: string; license: string | null } | null;
}

export interface ChannelCatalogQueryInput {
  readonly countries: readonly string[];
  readonly terms: readonly string[];
  readonly productTerms?: readonly string[];
  readonly industryTerms?: readonly string[];
  readonly limit: number;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }
  if (typeof value === 'string' && value.trim().length > 0) return [value.trim()];
  return [];
}

function normalizeCountryToIso2(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (isIso3166Alpha2(trimmed)) return trimmed.toUpperCase();
  const mapped = lookupCountryIso(trimmed);
  if (mapped && isIso3166Alpha2(mapped)) return mapped.toUpperCase();
  const codes = targetCountryCodes({ filters: { country: trimmed } });
  return codes.length === 1 ? codes[0]!.toUpperCase() : undefined;
}

// A reviewed row must name one country, not a search region or a list. Freeze
// this exact vocabulary into the v4 SQL verifier; v3 replays retain their resolver.
export const CHANNEL_CATALOG_V4_COUNTRIES: ReadonlyMap<string, string> = new Map(
  [...Object.keys(getAlpha2Codes()), ...Object.keys(getAlpha3Codes()), 'UK', 'XKX', 'UNK',
    ...Object.keys(COUNTRY_ISO), ...SEARCH_COUNTRY_ALIASES].flatMap(alias => {
    const code = normalizeIsoCountryCode(alias) ?? normalizeCountryToIso2(alias);
    return code && isIso3166Alpha2(code) ? [[alias.toLowerCase(), code] as const] : [];
  }),
);

function approvedCountry(raw: string | null): string | undefined {
  return raw ? CHANNEL_CATALOG_V4_COUNTRIES.get(raw.trim().normalize('NFC').toLowerCase()) : undefined;
}

export function channelCatalogTargetCountries(filters: Record<string, unknown>): string[] {
  const countries = new Set(targetCountryCodes({ filters }).map((code) => code.toUpperCase()));
  for (const raw of [...asStringArray(filters.country), ...asStringArray(filters._countryCode)]) {
    const iso = normalizeCountryToIso2(raw);
    if (iso) countries.add(iso);
  }
  return [...countries];
}

/** 从发现查询提取受控过滤条件（国家 ISO2 列表 + 行业/关键词小写词元）。 */
export function buildChannelCatalogQueryInput(input: {
  filters?: Record<string, unknown>;
  keywords?: readonly string[];
  limit?: number;
}): ChannelCatalogQueryInput {
  const filters = input.filters ?? {};
  const industryTerms = [...asStringArray(filters.industry), ...asStringArray(filters.sub_industry)]
    .flatMap((text) => text.split(/[,/;、，；]+/u))
    .map((text) => text.trim())
    .filter((text) => text.length >= 2)
    .slice(0, 12);
  const terms = [
    ...industryTerms,
    ...asStringArray(filters.product),
    ...(input.keywords ?? []),
  ]
    .flatMap((text) => text.split(/[,/;、，；\s]+/u))
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length >= 2)
    .slice(0, 12);

  const productTerms = productSearchAnchors(input).slice(0, 12);
  const rawLimit = typeof input.limit === 'number' && Number.isSafeInteger(input.limit)
    ? input.limit
    : CHANNEL_CATALOG_DEFAULT_LIMIT;
  const limit = Math.max(1, Math.min(rawLimit, CHANNEL_CATALOG_MAX_LIMIT));
  return {
    countries: channelCatalogTargetCountries(filters),
    terms: [...new Set(terms)],
    ...(productTerms.length ? { productTerms } : {}),
    ...(industryTerms.length ? { industryTerms } : {}),
    limit,
  };
}

type ChannelMatchRow = Pick<ChannelCatalogRow, 'country' | 'name' | 'industry' | 'products' | 'keywords'> & {
  readonly channel?: { name: string } | null;
};

function rowMatchesFilters(row: ChannelMatchRow, query: ChannelCatalogQueryInput, version: 3 | 4 = 4): boolean {
  if (query.countries.length > 0) {
    const rowCountry = version === 4 ? approvedCountry(row.country) : normalizeCountryToIso2(row.country);
    if (!rowCountry || !query.countries.includes(rowCountry)) return false;
  }
  const products = asStringArray(row.products);
  const industry = row.industry?.trim() ?? '';
  const channelName = row.channel?.name ?? '';
  const fields = [row.name, industry, ...products, ...asStringArray(row.keywords), channelName];
  const productTerms = query.productTerms;
  if (productTerms?.length) {
    if (fields.some((text) => hasProductTerm(text, productTerms))) return true;
    if (products.length > 0) return false;
    // Match industry phrases rather than isolated words such as "industrial".
    // Incomplete catalog records are leads. The company website verifies the product.
    const industryTerms = query.industryTerms ?? [];
    return hasProductTerm(industry || channelName, industryTerms) ||
      (industry !== '' && industryTerms.some((term) => hasProductTerm(term, [industry])));
  }
  if (query.terms.length === 0) return true;
  const haystack = fields.join(' ').toLowerCase();
  return query.terms.some((term) => haystack.includes(term));
}

/** Load the target markets with eligible rows for this ICP, in target-market order. */
export async function loadChannelCatalogCountries(
  db: Pick<Prisma.TransactionClient, 'sourceChannelRecord'>,
  targetMarkets: readonly string[],
  companyAttributes: unknown,
): Promise<ReadonlySet<string> | null> {
  const attributes = companyAttributes as Record<string, unknown> | null;
  const intent = readProductIntent(companyAttributes);
  const countries = channelCatalogTargetCountries({ country: targetMarkets });
  const remaining = new Map(countries.map((country) => {
    const input = buildChannelCatalogQueryInput({
      filters: {
        country,
        industry: attributes?.industry,
        sub_industry: attributes?.sub_industry,
        product: attributes?.product,
        ...intent,
      },
    });
    // Legacy ICPs may only have an industry or a product field. Keep whole
    // phrases for coverage so a word such as "industrial" cannot admit a sector.
    const anchors = input.productTerms ?? readProductTerms(attributes?.product);
    return [country, {
      ...input,
      productTerms: anchors.length ? anchors : input.industryTerms,
    }] as const;
  }));
  const matched = new Set<string>();
  let after: string | undefined;
  try {
    while (remaining.size > 0) {
      const page = await db.sourceChannelRecord.findMany({
        where: {
          channel: { status: 'ENABLED' },
          ...currentApproval(db),
          country: { not: null },
          ...(after === undefined ? {} : { id: { gt: after } }),
        },
        select: {
          id: true, country: true, name: true, industry: true, products: true, keywords: true,
          channel: { select: { name: true } },
        },
        orderBy: { id: 'asc' },
        take: CHANNEL_ROW_PAGE_SIZE,
      });
      for (const row of page) {
        const country = approvedCountry(row.country);
        if (!country) continue;
        const input = remaining.get(country);
        if (!input || !rowMatchesFilters(row, input)) continue;
        matched.add(country);
        remaining.delete(country);
      }
      if (page.length < CHANNEL_ROW_PAGE_SIZE) break;
      after = page[page.length - 1]!.id;
    }
    return new Set(countries.filter((country) => matched.has(country)));
  } catch {
    // An unreadable inventory is not evidence that this market has zero records.
    return null;
  }
}

function safeProvenanceUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
    parsed.search = '';
    parsed.hash = '';
    const candidate = parsed.toString();
    return isStableSafeHttpsUrl(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

function currentApproval(db: Pick<Prisma.TransactionClient, 'sourceChannelRecord'>) {
  return {
    reviewStatus: 'APPROVED',
    contentHash: { not: null, equals: db.sourceChannelRecord.fields.reviewedContentHash },
  } satisfies Prisma.SourceChannelRecordWhereInput;
}

/**
 * recordContentHash covers products, keywords and plaintext contacts. Never infer a
 * substitute digest from the public subset. The DB review trigger clears the stamp
 * on any change to the public fields, even when the crawler hash is unchanged.
 */
export function mapChannelCatalogRowToRecord(
  row: ChannelCatalogRow,
  version: 3 | 4 = 4,
): ProviderCompanyRecord | null {
  if (row.reviewStatus !== 'APPROVED' || !row.contentHash || !SHA256_HEX_RE.test(row.contentHash) ||
      row.contentHash !== row.reviewedContentHash) return null;
  const name = normalizeCompanyNameTypography(row.name);
  if (!name) return null;
  const domain = row.website ? normalizeDomain(row.website) : undefined;
  const country = version === 4 ? approvedCountry(row.country) : normalizeCountryToIso2(row.country);
  const safeExternalId = `channel_catalog:${row.channelId}:${row.id}`.slice(0, 200);
  const sourceUrl = safeProvenanceUrl(row.sourceUrl);
  if (!sourceUrl) return null;
  const validated = validateRawSourceProviderPayload('channel_catalog', {
    externalId: safeExternalId,
    name,
    ...(domain ? { domain } : {}),
    ...(country ? { country } : {}),
    ...(row.industry?.trim() ? { industry: row.industry.trim().slice(0, 200) } : {}),
    attributes: {
      channel_id: row.channelId,
      record_id: row.id,
      source_class: 'industry_data',
      // Preserve the exact v3 local result. The Raw normalizer bounds and
      // sanitizes each optional business term before it leaves the provider.
      ...(version === 4 ? { products: row.products, keywords: row.keywords } : {}),
    },
    provenance: {
      sourceUrl,
      fetchedAt: row.lastSeenAt.toISOString(),
      contentHash: row.contentHash,
      parserVersion: PARSER_VERSION,
    },
  });
  return validated.ok ? validated.value as unknown as ProviderCompanyRecord : null;
}

const CHANNEL_CATALOG_ROW_SELECT = {
  id: true,
  channelId: true,
  dedupeKey: true,
  reviewStatus: true,
  reviewedContentHash: true,
  name: true,
  website: true,
  country: true,
  industry: true,
  products: true,
  keywords: true,
  sourceUrl: true,
  contentHash: true,
  lastSeenAt: true,
  channel: { select: { name: true, category: true, license: true } },
} as const;

/** Read matching rows lazily in key order. The page size bounds each database read, not recall. */
async function* findChannelMatches(
  prisma: PrismaClient,
  channelId: string,
  reviewedRecordFilter: Prisma.SourceChannelRecordWhereInput,
  input: ChannelCatalogQueryInput,
  version: 3 | 4,
): AsyncGenerator<ProviderCompanyRecord> {
  let after: string | undefined;
  while (true) {
    const page = await prisma.sourceChannelRecord.findMany({
      where: {
        channelId,
        ...reviewedRecordFilter,
        channel: { status: 'ENABLED' },
        ...(input.countries.length > 0 ? { country: { not: null } } : {}),
        ...(after === undefined ? {} : { dedupeKey: { gt: after } }),
      },
      orderBy: { dedupeKey: 'asc' },
      take: CHANNEL_ROW_PAGE_SIZE,
      select: CHANNEL_CATALOG_ROW_SELECT,
    });
    for (const row of page) {
      // Keep the same matching rules for legacy countries, localized names and JSON list fields.
      if (!rowMatchesFilters(row, input, version)) continue;
      const mapped = mapChannelCatalogRowToRecord(row, version);
      if (mapped) yield mapped;
    }
    if (page.length < CHANNEL_ROW_PAGE_SIZE) return;
    after = page[page.length - 1]!.dedupeKey;
  }
}

/** Choose an eligible match per enabled channel per round, requiring current approval for every version. */
export async function queryChannelCatalogRecords(
  prisma: PrismaClient,
  input: ChannelCatalogQueryInput,
  version: 3 | 4 = 4,
): Promise<ProviderCompanyRecord[]> {
  const records: ProviderCompanyRecord[] = [];
  const seen = new Set<string>();
  const reviewedRecordFilter = currentApproval(prisma);
  const channels = await prisma.sourceChannel.findMany({
    where: {
      status: 'ENABLED',
      records: { some: {
        ...reviewedRecordFilter,
        ...(input.countries.length > 0 ? { country: { not: null } } : {}),
      } },
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  let active = channels.map(({ id }) => findChannelMatches(prisma, id, reviewedRecordFilter, input, version));
  while (active.length > 0) {
    const nextRound: typeof active = [];
    for (let offset = 0; offset < active.length; offset += CHANNEL_QUERY_CONCURRENCY) {
      const batch = active.slice(offset, offset + CHANNEL_QUERY_CONCURRENCY);
      const results = await Promise.all(batch.map((source) => source.next()));
      for (const [index, result] of results.entries()) {
        if (result.done) continue;
        nextRound.push(batch[index]!);
        const row = result.value;
        const key = row.domain ?? row.externalId;
        if (seen.has(key)) continue;
        seen.add(key);
        records.push(row);
        if (records.length >= input.limit) return records;
      }
    }
    active = nextRound;
  }
  return records;
}

export interface ChannelCatalogContactCandidate {
  readonly recordId: string;
  readonly channelId: string;
  readonly channelName: string;
  readonly license: string | null;
  readonly sourceUrl: string;
  readonly observedAt: Date;
  readonly contactName: string | null;
  readonly contactTitle: string | null;
  readonly email: string | null;
  readonly phone: string | null;
}

const CHANNEL_CATALOG_CONTACT_LIMIT = 32;

/**
 * 读取命中某家租户公司的平台渠道库加密联系人（PR-4，M2 + M3 加固）：
 *  - M2：只读取启用渠道中 `APPROVED` 且批准后内容未被改动（`contentHash === reviewedContentHash`）的记录，
 *    `PENDING` 与已改动记录一律不投影；
 *  - M3：公司域名命中共享/非企业域名表时直接返回空；同一可注册域在平台层对应 >=3 个不同企业实体时，
 *    禁用按域名匹配，仅允许名称+国家精确匹配。
 */
export async function loadChannelCatalogContactsForCompany(
  db: Pick<Prisma.TransactionClient, 'sourceChannelRecord'> &
    Partial<Pick<Prisma.TransactionClient, 'sourceEntity'>>,
  company: {
    readonly dedupeKey: string;
    readonly name: string;
    readonly domain?: string | null;
    readonly country?: string | null;
  },
  linkedRecordIds?: readonly string[],
): Promise<ChannelCatalogContactCandidate[]> {
  if (typeof db.sourceChannelRecord?.findMany !== 'function') return [];

  const normalizedDomain = company.domain ? normalizeDomain(company.domain) : null;
  // M3：共享域名（社媒/公共邮箱/电商平台/建站托管子域）一律不做平台联系人投影。
  if (normalizedDomain && isSharedOrNonCompanyDomain(normalizedDomain)) {
    return [];
  }

  let allowDomainMatch = Boolean(normalizedDomain);
  if (normalizedDomain) {
    const registrable = splitRegistrableDomain(normalizedDomain)?.registrable ?? normalizedDomain;
    const distinctNames = new Set<string>();

    const channelDomainRows = await db.sourceChannelRecord.findMany({
      where: {
        channel: { status: 'ENABLED' },
        OR: [
          { dedupeKey: `d:${normalizedDomain}` },
          { website: { contains: registrable, mode: 'insensitive' } },
        ],
      },
      select: { name: true, website: true, dedupeKey: true },
      take: 50,
    });
    for (const row of channelDomainRows) {
      const rowDomain = row.website
        ? normalizeDomain(row.website)
        : row.dedupeKey.startsWith('d:')
          ? normalizeDomain(row.dedupeKey.slice(2))
          : null;
      const rowRegistrable = rowDomain
        ? (splitRegistrableDomain(rowDomain)?.registrable ?? rowDomain)
        : null;
      if (rowRegistrable !== registrable) continue;
      const normName = normalizeCompanyName(row.name) || row.name.trim().toLowerCase();
      if (normName) distinctNames.add(normName);
      if (distinctNames.size >= 3) break;
    }

    if (distinctNames.size < 3 && typeof db.sourceEntity?.findMany === 'function') {
      const entityDomainRows = await db.sourceEntity.findMany({
        where: {
          entityKind: 'company',
          withdrawnAt: null,
          domain: { not: null },
          OR: [
            { domain: normalizedDomain },
            { domain: { endsWith: `.${registrable}`, mode: 'insensitive' } },
            { domain: { equals: registrable, mode: 'insensitive' } },
          ],
        },
        select: { name: true, domain: true },
        take: 50,
      });
      for (const row of entityDomainRows) {
        const rowDomain = normalizeDomain(row.domain);
        const rowRegistrable = rowDomain
          ? (splitRegistrableDomain(rowDomain)?.registrable ?? rowDomain)
          : null;
        if (rowRegistrable !== registrable) continue;
        const normName = normalizeCompanyName(row.name) || row.name.trim().toLowerCase();
        if (normName) distinctNames.add(normName);
        if (distinctNames.size >= 3) break;
      }
    }

    if (distinctNames.size >= 3) {
      allowDomainMatch = false;
    }
  }

  const recordIds = [...new Set((linkedRecordIds ?? []).filter((id) => typeof id === 'string' && id.trim().length > 0))];
  const dedupeKeys = new Set<string>();
  const nameCountryKey = companyIdentity({
    name: company.name,
    domain: null,
    country: company.country ?? null,
  }).dedupeKey;

  if (allowDomainMatch) {
    if (company.dedupeKey?.trim()) dedupeKeys.add(company.dedupeKey.trim());
    if (normalizedDomain) dedupeKeys.add(`d:${normalizedDomain}`);
    const computedIdentity = companyIdentity({
      name: company.name,
      domain: company.domain ?? null,
      country: company.country ?? null,
    });
    if (computedIdentity.dedupeKey) dedupeKeys.add(computedIdentity.dedupeKey);
  } else if (company.name?.trim() && company.country?.trim()) {
    // 域名对应 >=3 个不同实体时，仅允许名称+国家精确匹配
    if (nameCountryKey) dedupeKeys.add(nameCountryKey);
  }

  const normalizedCompanyName = company.name.trim().replace(/\s+/gu, ' ').toLowerCase();
  const normalizedCountry = normalizeCountryToIso2(company.country);

  const matchOr: Prisma.SourceChannelRecordWhereInput[] = [];
  if (allowDomainMatch && recordIds.length > 0) matchOr.push({ id: { in: recordIds } });
  if (dedupeKeys.size > 0) matchOr.push({ dedupeKey: { in: [...dedupeKeys] } });
  if (!allowDomainMatch && normalizedCompanyName && normalizedCountry) {
    matchOr.push({
      name: { equals: company.name.trim(), mode: 'insensitive' },
    });
  }
  if (matchOr.length === 0) return [];

  const fieldsRef = (db.sourceChannelRecord as unknown as {
    fields?: { reviewedContentHash?: unknown };
  }).fields;
  const approvedHashFilter: Prisma.SourceChannelRecordWhereInput =
    fieldsRef?.reviewedContentHash !== undefined
      ? {
          contentHash: {
            not: null,
            equals: fieldsRef.reviewedContentHash as never,
          },
          reviewedContentHash: { not: null },
        }
      : {
          contentHash: { not: null },
          reviewedContentHash: { not: null },
        };

  const rows = await db.sourceChannelRecord.findMany({
    where: {
      channel: { status: 'ENABLED' },
      reviewStatus: 'APPROVED',
      reviewedAt: { not: null },
      reviewedBy: { not: null },
      ...approvedHashFilter,
      AND: [
        { OR: matchOr },
        {
          OR: [
            { contactName: { not: null } },
            { email: { not: null } },
            { phone: { not: null } },
          ],
        },
      ],
    },
    select: {
      id: true,
      channelId: true,
      name: true,
      country: true,
      reviewStatus: true,
      reviewedAt: true,
      reviewedBy: true,
      contentHash: true,
      reviewedContentHash: true,
      contactName: true,
      contactTitle: true,
      email: true,
      phone: true,
      sourceUrl: true,
      lastSeenAt: true,
      channel: { select: { name: true, license: true } },
    },
    orderBy: [{ lastSeenAt: 'desc' }, { id: 'asc' }],
    take: CHANNEL_CATALOG_CONTACT_LIMIT,
  });

  const out: ChannelCatalogContactCandidate[] = [];
  for (const row of rows) {
    // M2 双重校验：必须是 APPROVED、有审核人/审核时间，且内容哈希与批准版本逐字一致。
    if (
      row.reviewStatus !== 'APPROVED' ||
      !row.reviewedAt ||
      !row.reviewedBy ||
      !row.contentHash ||
      !SHA256_HEX_RE.test(row.contentHash) ||
      !row.reviewedContentHash ||
      row.contentHash !== row.reviewedContentHash
    ) {
      continue;
    }
    // 当按域名匹配被禁用（>=3 实体共享域）时，二次核验名称+国家精确一致。
    if (!allowDomainMatch) {
      const rowName = row.name.trim().replace(/\s+/gu, ' ').toLowerCase();
      const rowCountry = normalizeCountryToIso2(row.country);
      if (rowName !== normalizedCompanyName || !normalizedCountry || rowCountry !== normalizedCountry) {
        continue;
      }
    }
    let decrypted: {
      contactName: string | null;
      contactTitle: string | null;
      email: string | null;
      phone: string | null;
    };
    try {
      decrypted = decryptChannelRecordPii(row);
    } catch {
      // Fail closed on undecryptable row without blocking other valid rows or leaking ciphertext.
      continue;
    }
    if (!decrypted.contactName && !decrypted.email && !decrypted.phone) continue;
    out.push({
      recordId: row.id,
      channelId: row.channelId,
      channelName: row.channel?.name ?? 'channel_catalog',
      license: row.channel?.license ?? null,
      sourceUrl: row.sourceUrl,
      observedAt: row.lastSeenAt,
      contactName: decrypted.contactName,
      contactTitle: decrypted.contactTitle,
      email: decrypted.email,
      phone: decrypted.phone,
    });
  }
  return out;
}
