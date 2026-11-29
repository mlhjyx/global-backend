import type { ChannelDriverType, ChannelManifestDocument } from '@global/contracts';
import {
  CHANNEL_RUN_MAX_PAGES,
  type ChannelCrawlConfig,
} from './channel-config';
import {
  ChannelManifestError,
  collectAuthRefs,
  manifestSha256,
  resolveManifestDriver,
} from './connector/channel-manifest';

export interface ManifestColumnsResult {
  readonly mode: 'api' | 'crawl' | 'import';
  readonly driver: ChannelDriverType;
  readonly config: ChannelCrawlConfig | { adapter: 'channel-manifest/v1' } | { mode: 'import' };
  readonly probeRequired: boolean;
  readonly manifest: Record<string, unknown>;
  readonly document: ChannelManifestDocument;
  readonly manifestSha256: string;
  readonly baseUrl: string;
  readonly authRef: unknown;
  readonly rateLimit: unknown;
  readonly quotaPolicy: unknown;
  readonly pagination: unknown;
  readonly fieldMapping: unknown;
  readonly governance: {
    readonly license?: string;
    readonly tosUrl?: string;
    readonly robotsPolicy?: string;
  };
  readonly displayName: string;
  readonly category: string;
}

function collectCrawlFields(manifest: ChannelManifestDocument): Record<string, string> {
  const rawFields = { ...(manifest.htmlDirectory?.fields ?? {}), ...(manifest.crawl?.detail?.fields ?? {}) };
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawFields)) {
    if (typeof v === 'string' && k !== 'city') fields[k] = v;
  }
  return fields;
}

function resolveCrawlPageSettings(manifest: ChannelManifestDocument) {
  const list = manifest.crawl?.list;
  const dir = manifest.htmlDirectory;
  const pagePagination = manifest.pagination?.type === 'page' ? manifest.pagination : undefined;
  const pageParam = list?.pageParam ?? pagePagination?.pageParam;
  const rawMaxPages = list?.maxPages ?? dir?.pagination?.maxPages ?? pagePagination?.maxPages ?? 1;
  return {
    url: list?.url ?? dir?.pagination?.urlTemplate ?? manifest.transport.baseUrl,
    itemSelector: list?.itemSelector ?? dir?.itemSelector ?? 'body',
    itemUrlSelector: list?.itemUrlSelector ?? dir?.itemUrlSelector,
    pageParam,
    maxPages: Math.max(1, Math.min(CHANNEL_RUN_MAX_PAGES, Math.trunc(rawMaxPages))),
  };
}

/**
 * 将 `transport.responseType === 'html'` 的 `channel-manifest/v1` 文档投影为
 * `ChannelCrawlConfig`，供 `crawlChannel` 与 `runChannelCrawl` 确定性执行。
 */
export function manifestToCrawlConfig(
  manifest: ChannelManifestDocument,
): ChannelCrawlConfig {
  if (manifest.transport.responseType !== 'html' || (!manifest.crawl && !manifest.htmlDirectory)) {
    throw new ChannelManifestError([
      { path: '/crawl', message: 'html manifest requires crawl or htmlDirectory configuration' },
    ]);
  }
  const { url, itemSelector, itemUrlSelector, pageParam, maxPages } = resolveCrawlPageSettings(manifest);
  const singlePage = !url.includes('{page}') && !pageParam && maxPages === 1;
  return {
    mode: 'crawl',
    list: {
      url,
      maxPages,
      itemSelector,
      ...(itemUrlSelector ? { itemUrlSelector } : {}),
      ...(pageParam ? { pageParam } : {}),
      ...(singlePage ? { singlePage: true } : {}),
    },
    detail: {
      enabled: manifest.crawl?.detail?.enabled === true,
      fields: collectCrawlFields(manifest),
    },
  };
}

function modeForDriver(driver: ChannelDriverType): 'api' | 'crawl' | 'import' {
  if (driver === 'html_directory') return 'crawl';
  if (driver === 'bulk_dump_stream') return 'import';
  return 'api';
}

/**
 * 将已校验的 `channel-manifest/v1` 文档映射为 `source_channel` 落库列。
 * html_directory 投影到 crawl，bulk_dump_stream 投影到 import，其余投影到 api。
 */
export function buildManifestColumns(
  manifest: ChannelManifestDocument,
): ManifestColumnsResult {
  const driver = resolveManifestDriver(manifest);
  const mode = modeForDriver(driver);
  const config =
    mode === 'crawl'
      ? manifestToCrawlConfig(manifest)
      : mode === 'import'
        ? ({ mode: 'import' } as const)
        : ({ adapter: 'channel-manifest/v1' } as const);
  const refs = collectAuthRefs(manifest.auth);
  return {
    mode,
    driver,
    config,
    probeRequired: true,
    manifest: manifest as unknown as Record<string, unknown>,
    document: manifest,
    manifestSha256: manifestSha256(manifest),
    baseUrl: manifest.transport.baseUrl,
    authRef: refs.length > 0 ? { refs } : null,
    rateLimit: manifest.rateLimit ?? null,
    quotaPolicy:
      manifest.rateLimit?.dailyRequests === undefined
        ? null
        : { dailyRequests: manifest.rateLimit.dailyRequests },
    pagination: manifest.pagination ?? null,
    fieldMapping: manifest.fieldMapping ?? null,
    governance: {
      ...(manifest.governance
        ? {
            license: manifest.governance.license,
            tosUrl: manifest.governance.tosUrl,
            robotsPolicy: manifest.governance.robotsPolicy,
          }
        : {}),
    },
    displayName: manifest.meta.name,
    category: manifest.meta.category,
  };
}
