import type { ChannelManifestDocument, HtmlDirectoryStrategy } from '@global/contracts';
import {
  ASSOCIATION_DIRECTORY_CATALOG,
  type AssociationDirectoryCountryIso,
  type AssociationDirectoryEntry,
} from '../../discovery/association-directory-catalog';
import { manifestSha256, parseChannelManifest } from '../connector/channel-manifest';

export interface AssociationDirectorySelectorProfile {
  readonly strategy: HtmlDirectoryStrategy;
  readonly itemSelector: string;
  readonly fields: {
    readonly name?: string;
    readonly website?: string;
    readonly country?: string;
    readonly industry?: string;
    readonly city?: string;
  };
  readonly jsonLdTypes?: readonly string[];
  readonly maxPages?: number;
}

export interface AssociationDirectoryManifestEntry {
  readonly slug: string;
  readonly name: string;
  readonly countryIso: AssociationDirectoryCountryIso;
  readonly region: string;
  readonly domain: string;
  readonly estimatedCompanies: number;
  readonly verifiedProfile: boolean;
  readonly manifest: ChannelManifestDocument;
  readonly manifestSha256: string;
}

/**
 * 8 国（DE/MY/GB/CA/BR/NL/TR/AU）+ 泛欧（EU）代表性行业协会目录的确定性零 LLM 解析档案。
 * 未逐站特化的合规目录走通用 `hybrid`（JSON-LD Organization + 会员外链 CSS），绝不调用 LLM。
 */
const VERIFIED_ASSOCIATION_PROFILES: Readonly<Record<string, AssociationDirectorySelectorProfile>> =
  Object.freeze({
    'bsw-solar-de': {
      strategy: 'hybrid',
      itemSelector: '.member-item',
      fields: { name: '.member-name', website: 'a::attr(href)', city: '.member-city' },
      jsonLdTypes: ['Organization', 'Corporation'],
    },
    'bves-de': {
      strategy: 'css',
      itemSelector: '.bves-member-card',
      fields: { name: 'h3', website: 'a::attr(href)' },
    },
    'solarcluster-bw-de': {
      strategy: 'css',
      itemSelector: '.mitglieder-item',
      fields: { name: '.company-name', website: 'a::attr(href)' },
    },
    'bne-online-de': {
      strategy: 'css',
      itemSelector: '.member-card',
      fields: { name: 'h2', website: 'a::attr(href)' },
      maxPages: 9,
    },
    'mpsea-my': {
      strategy: 'hybrid',
      itemSelector: '.member-directory-item',
      fields: { name: '.company-title', website: 'a::attr(href)' },
      jsonLdTypes: ['Organization'],
    },
    'seda-rpvsp-my': {
      strategy: 'css',
      itemSelector: 'table tbody tr',
      fields: { name: 'td.company-name', website: 'td a::attr(href)', city: 'td.state' },
    },
    'beama-gb': {
      strategy: 'hybrid',
      itemSelector: '.member-listing-item',
      fields: { name: '.member-title', website: 'a::attr(href)' },
      jsonLdTypes: ['Organization'],
    },
    'electrofed-ca': {
      strategy: 'css',
      itemSelector: '.efc-member',
      fields: { name: '.member-name', website: 'a::attr(href)' },
    },
    'absolar-br': {
      strategy: 'hybrid',
      itemSelector: '.associado-card',
      fields: { name: '.associado-nome', website: 'a::attr(href)' },
      jsonLdTypes: ['Organization'],
    },
    'holland-solar-nl': {
      strategy: 'css',
      itemSelector: '.leden-item',
      fields: { name: '.leden-title', website: 'a::attr(href)' },
    },
    'gensed-tr': {
      strategy: 'css',
      itemSelector: '.uye-card',
      fields: { name: '.uye-adi', website: 'a::attr(href)' },
    },
    'smart-energy-council-au': {
      strategy: 'hybrid',
      itemSelector: '.directory-member-card',
      fields: { name: '.member-company', website: 'a::attr(href)' },
      jsonLdTypes: ['Organization', 'LocalBusiness'],
    },
    'solarpower-europe-eu': {
      strategy: 'hybrid',
      itemSelector: '.member-tile',
      fields: { name: '.member-name', website: 'a::attr(href)', country: '.member-country' },
      jsonLdTypes: ['Organization'],
    },
  });

const DEFAULT_ASSOCIATION_PROFILE: AssociationDirectorySelectorProfile = Object.freeze({
  strategy: 'hybrid',
  itemSelector: 'article',
  fields: { name: 'a', website: 'a::attr(href)' },
  jsonLdTypes: ['Organization', 'Corporation', 'LocalBusiness'],
});

export function buildAssociationDirectoryManifestEntry(
  entry: AssociationDirectoryEntry,
): AssociationDirectoryManifestEntry {
  const parsedUrl = new URL(entry.directoryUrl);
  const baseUrl = `${parsedUrl.protocol}//${parsedUrl.host}`;
  const verifiedProfile = entry.slug in VERIFIED_ASSOCIATION_PROFILES;
  const profile = VERIFIED_ASSOCIATION_PROFILES[entry.slug] ?? DEFAULT_ASSOCIATION_PROFILE;
  const excludeSelfDomains = [...new Set([entry.domain, ...(entry.selfRelatedDomains ?? [])])];
  const maxPages = profile.maxPages ?? 1;

  const rawManifest: ChannelManifestDocument = {
    driver: 'html_directory',
    meta: {
      name: entry.name,
      version: 1,
      category: 'association',
      docsUrl: entry.directoryUrl,
      description: entry.note,
    },
    transport: {
      baseUrl,
      method: 'GET',
      responseType: 'html',
      allowedHosts: [parsedUrl.hostname],
    },
    auth: { type: 'none' },
    pagination: { type: 'none' },
    rateLimit: {
      rps: 0.5,
      burst: 2,
      concurrency: 1,
      dailyRequests: 250,
      respectRetryAfter: true,
      perDomainDelayMs: 2000,
    },
    crawl: {
      list: {
        url: entry.directoryUrl,
        itemSelector: profile.itemSelector,
        maxPages,
      },
      detail: { enabled: false },
    },
    htmlDirectory: {
      strategy: profile.strategy,
      itemSelector: profile.itemSelector,
      fields: { ...profile.fields },
      ...(profile.jsonLdTypes ? { jsonLdTypes: [...profile.jsonLdTypes] } : {}),
      pagination: { maxPages },
      excludeSelfDomains,
      // 泛欧目录（EU）绝不猜测单一国家码，仅单国名录回填确定性 defaultCountry。
      ...(entry.countryIso !== 'EU' ? { defaultCountry: entry.countryIso } : {}),
      defaultIndustry: 'solar & renewable energy',
    },
    governance: {
      license: entry.license.slice(0, 200),
      tosUrl: entry.tosUrl,
      robotsPolicy: 'A',
      personalData: false,
      allowedPurpose: ['discovery'],
    },
    lifecycle: {
      stage: verifiedProfile ? 'PROBE' : 'DRAFT',
      minProbeRecords: 5,
      minCompletenessScore: 0.6,
      zeroResultDegradeThreshold: 2,
    },
  };

  const manifest = parseChannelManifest(rawManifest);
  return Object.freeze({
    slug: entry.slug,
    name: entry.name,
    countryIso: entry.countryIso,
    region: entry.region,
    domain: entry.domain,
    estimatedCompanies: entry.estimatedCompanies,
    verifiedProfile,
    manifest,
    manifestSha256: manifestSha256(manifest),
  });
}

/** 复用只读 `ASSOCIATION_DIRECTORY_CATALOG` 派生的 8 国 + 泛欧 32 个声明式协会目录清单。 */
export const ASSOCIATION_DIRECTORY_MANIFESTS: readonly AssociationDirectoryManifestEntry[] =
  Object.freeze(ASSOCIATION_DIRECTORY_CATALOG.map(buildAssociationDirectoryManifestEntry));

export function findAssociationDirectoryManifest(
  slug: string,
): AssociationDirectoryManifestEntry | undefined {
  return ASSOCIATION_DIRECTORY_MANIFESTS.find((entry) => entry.slug === slug);
}

export function selectAssociationDirectoryManifestsByCountry(
  countryIso: AssociationDirectoryCountryIso,
): readonly AssociationDirectoryManifestEntry[] {
  return ASSOCIATION_DIRECTORY_MANIFESTS.filter((entry) => entry.countryIso === countryIso);
}

export const SUPPORTED_ASSOCIATION_MARKETS: readonly AssociationDirectoryCountryIso[] =
  Object.freeze(['DE', 'MY', 'GB', 'CA', 'BR', 'NL', 'TR', 'AU', 'EU']);
