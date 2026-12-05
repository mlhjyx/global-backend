import { isPageEvidenceRecipe, type CompanyNavigationRecipe } from './company-navigation';
/**
 * PR-B 页面缓存端口（url_content_cache）的 Postgres 实现。
 *
 * 键 = (workspace_id, sha256(url))；只回放未过期行（24h TTL，主计划 §0.3b PR-B）。
 * 表为 FORCE RLS 租户表，读写一律经 withWorkspace()（app_user + workspace GUC）；
 * 平台作用域（workspaceId 非 UUID，如 'platform'）由本实现直接 no-op——平台渠道
 * 抓取的缓存另立项（设计 §4.6）。
 *
 * 表由迁移手写 SQL 建立（同仓已有「仅手写 SQL」表先例）；此处不依赖 Prisma model。
 */
import { observationDomain, observeAcquisitionCall } from '../runtime/acquisition-call-observation';
import { publicEvidenceSourceUrl } from './page-evidence-blocks';
import { createHash } from "node:crypto";
import type {
  HttpFirstCachePort,
  HttpFirstCacheWrite,
  HttpFirstCachedPage,
} from "./http-first-fetch";

export const URL_CONTENT_CACHE_TTL_HOURS = 24;
const URL_CONTENT_CACHE_TTL_MS = URL_CONTENT_CACHE_TTL_HOURS * 60 * 60 * 1000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isTenantWorkspaceId(workspaceId: string): boolean {
  return UUID_RE.test(workspaceId);
}

/** Stable URL plus optional server-owned text recipe; legacy unversioned keys stay unchanged. */
export function urlContentCacheKey(url: string, recipe?: CompanyNavigationRecipe): string {
  let normalized = url.trim();
  try {
    const parsed = new URL(normalized);
    parsed.hash = "";
    normalized = parsed.toString();
  } catch {
    // 非法 URL 原样哈希（抓取层会另行拒绝）。
  }
  return createHash("sha256").update(recipe ? `${recipe}\0${normalized}` : normalized, "utf8").digest("hex");
}

interface UrlContentCacheRow {
  markdown: string;
  content_hash: string;
  etag: string | null;
  last_modified: string | null;
  fetched_at?: Date | string | null;
}

export interface UrlContentCacheTx {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): PromiseLike<T>;
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): PromiseLike<number>;
}

export interface UrlContentCacheDb {
  withWorkspace<T>(workspaceId: string, fn: (tx: UrlContentCacheTx) => Promise<T>): Promise<T>;
}

export interface UrlContentCacheOptions {
  now?: () => Date;
}

export function createPrismaUrlContentCache(
  db: UrlContentCacheDb,
  options: UrlContentCacheOptions = {},
): HttpFirstCachePort {
  const now = options.now ?? (() => new Date());
  return {
    async get(workspaceId: string, url: string, recipe?: CompanyNavigationRecipe): Promise<HttpFirstCachedPage | null> {
      if (!isTenantWorkspaceId(workspaceId)) return null;
      const urlHash = urlContentCacheKey(url, recipe);
      const rows = await observeAcquisitionCall('cache', 'url_content_cache', () =>
        db.withWorkspace(workspaceId, async (tx) =>
        tx.$queryRaw<UrlContentCacheRow[]>`
          SELECT markdown, content_hash, etag, last_modified, fetched_at
          FROM url_content_cache
          WHERE workspace_id = ${workspaceId}::uuid
            AND url_hash = ${urlHash}
            AND expires_at > statement_timestamp()
          LIMIT 1
        `,
        ), { domain: observationDomain(url), outcome: rows => rows.length ? 'hit' : 'miss' },
      );
      const row = rows[0];
      if (!row) return null;
      const fetchedAt =
        row.fetched_at instanceof Date
          ? row.fetched_at
          : typeof row.fetched_at === 'string'
            ? new Date(row.fetched_at)
            : undefined;
      return {
        markdown: row.markdown,
        contentHash: row.content_hash,
        etag: row.etag,
        lastModified: row.last_modified,
        ...(fetchedAt && !Number.isNaN(fetchedAt.getTime()) ? { fetchedAt } : {}),
      };
    },

    async put(workspaceId: string, url: string, page: HttpFirstCacheWrite, recipe?: CompanyNavigationRecipe): Promise<void> {
      if (!isTenantWorkspaceId(workspaceId)) return;
      const urlHash = urlContentCacheKey(url, recipe);
      const storedUrl = isPageEvidenceRecipe(recipe) ? publicEvidenceSourceUrl(url) : url;
      if (storedUrl === undefined) return;
      const fetchedAt = now();
      const expiresAt = new Date(fetchedAt.getTime() + URL_CONTENT_CACHE_TTL_MS);
      await db.withWorkspace(workspaceId, async (tx) => {
        await tx.$executeRaw`
          INSERT INTO url_content_cache
            (workspace_id, url_hash, url, etag, last_modified, content_hash, markdown, fetched_at, expires_at)
          VALUES
            (${workspaceId}::uuid, ${urlHash}, ${storedUrl}, ${page.etag}, ${page.lastModified},
             ${page.contentHash}, ${page.markdown}, ${fetchedAt}, ${expiresAt})
          ON CONFLICT (workspace_id, url_hash) DO UPDATE SET
            url = EXCLUDED.url,
            etag = EXCLUDED.etag,
            last_modified = EXCLUDED.last_modified,
            content_hash = EXCLUDED.content_hash,
            markdown = EXCLUDED.markdown,
            fetched_at = EXCLUDED.fetched_at,
            expires_at = EXCLUDED.expires_at
        `;
        // 写入路径顺带清理本 workspace 的过期行（对 (workspace_id, expires_at) 索引，有界）。
        await tx.$executeRaw`
          DELETE FROM url_content_cache
          WHERE workspace_id = ${workspaceId}::uuid
            AND expires_at <= statement_timestamp()
        `;
      });
    },
  };
}
