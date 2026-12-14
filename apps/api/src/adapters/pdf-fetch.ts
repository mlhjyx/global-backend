import { EgressBlockedError } from './url-guard';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { newMetrics, pdfPages, readPages, withDocument, type ReaderOptions } from '../common/document-reader';
import { requestPublicHttp } from './guarded-http';
import { b2bDirectorySiteForUrl } from './robots-allowlist';
import { isPdfDocumentUrl, isPdfMagicBytes, isPdfMediaType, pdfFilenameFromUrl } from './pdf-url-guard';
import { positiveIntEnv, TenantConcurrencySemaphore } from '../runtime/tenant-concurrency-semaphore';

export const PDF_PARSER_VERSION = 'poppler-vision/2' as const;
const PDF_TIMEOUT_MS = 60_000;

const PDF_HTTP_DOWNLOAD_TIMEOUT_MS = 30_000;
const PDF_HTTP_MAX_BYTES = 10 * 1024 * 1024;
const PDF_HTTP_MAX_REDIRECTS = 5;
const DIRECTORY_PDF_FETCH_UA = 'Mozilla/5.0 (compatible; GlobalBot/1.0; +https://global-backend.example/bot)';
const PDF_FETCH_UA = 'GlobalBot/1.0';

export interface PdfExtractionInput {
  readonly signal?: AbortSignal;
  readonly url: string;
  readonly filename: string;
  readonly bytes: Buffer;
  readonly workspaceId?: string;
  readonly pageRange?: readonly [number, number];
}

export type PdfMarkdownExtractor = (input: PdfExtractionInput) => Promise<string | null>;

export interface PdfMarkdownPage {
  readonly markdown: string;
  readonly title: string | null;
  readonly contentHash: string;
  readonly parserVersion: typeof PDF_PARSER_VERSION;
}

/**
 * Sentinel error thrown when an HTTP-first fetch confirmed the target is a PDF
 * but DocumentReader extraction returned empty/unavailable. Callers MUST treat this as
 * a clean degraded empty result instead of falling back to Crawl4AI Chromium `/md`
 * (which otherwise throws HTTP 502 on `.pdf` documents).
 */
export class PdfNotRenderableError extends Error {
  constructor(public readonly url: string) {
    super('pdf_not_renderable_in_browser');
    this.name = 'PdfNotRenderableError';
  }
}

let documentReaderPdfSemaphore: TenantConcurrencySemaphore | undefined;

function getDocumentReaderPdfSemaphore(): TenantConcurrencySemaphore {
  documentReaderPdfSemaphore ??= new TenantConcurrencySemaphore({
    name: 'pdf-fetch',
    perTenantLimit: positiveIntEnv(process.env, 'PDF_MAX_CONCURRENT_PER_TENANT', 2, 16),
    globalLimit: positiveIntEnv(process.env, 'PDF_MAX_CONCURRENT_GLOBAL', 6, 64),
    acquireTimeoutMs: PDF_TIMEOUT_MS,
  });
  return documentReaderPdfSemaphore;
}

export function isPdfHttpResponse(url: string, contentType: string | null | undefined, body?: Buffer): boolean {
  return isPdfMediaType(contentType) || isPdfMagicBytes(body) || isPdfDocumentUrl(url);
}

// Reserve the full two-cent call ceiling before each attempt, including fallback.
// Missing run identity cannot authorize a paid call.
export function pdfExtractor(
  gateway: ReaderOptions['gateway'],
  runId?: string,
  limiter?: Pick<import('../execution-limits/rate-limiter').RateLimitStore, 'reservePdfVision'>,
  authorize?: () => Promise<void>,
): PdfMarkdownExtractor {
  return async (input) => {
    if (!input.bytes.length || input.bytes.length > PDF_HTTP_MAX_BYTES) return null;
    const workspaceId = input.workspaceId ?? '';
    const metrics = newMetrics();
    let denied: unknown;
    const webBudget = {
      async reserve() {
        if (!runId || !workspaceId || !gateway || !limiter?.reservePdfVision) return false;
        if (denied || !(await limiter.reservePdfVision(workspaceId, runId))) return false;
        try {
          await authorize?.();
          return !denied;
        } catch (error) {
          denied = error;
          return false;
        }
      },
    };
    try {
      const result = await getDocumentReaderPdfSemaphore().withTenantSlot(
        workspaceId,
        () =>
          withDocument(
            Readable.from([input.bytes]),
            PDF_HTTP_MAX_BYTES,
            async (file) => {
              const pages = Math.min(15, await pdfPages(file, input.signal));
              const md = await readPages(file, 1, pages, {
                gateway,
                workspaceId,
                documentId: createHash('sha256').update(input.bytes).digest('hex').slice(0, 16),
                signal: input.signal,
                metrics,
                webBudget,
              });
              return md || null;
            },
            input.signal,
          ),
        input.signal,
      );
      if (denied) throw denied;
      return result;
    } catch {
      if (denied) throw denied;
      input.signal?.throwIfAborted();
      return null;
    } finally {
      if (metrics.skippedVisionPages.length || metrics.failedPages.length)
        console.warn('pdf_text_only', { skipped: metrics.skippedVisionPages, failed: metrics.failedPages });
    }
  };
}
const extractPdfMarkdownWithDocumentReader = pdfExtractor(undefined);

export function buildPdfMarkdownPage(markdown: string, filename: string): PdfMarkdownPage {
  return {
    markdown,
    title: filename,
    contentHash: createHash('sha256').update(markdown, 'utf8').digest('hex'),
    parserVersion: PDF_PARSER_VERSION,
  };
}

export interface FetchPdfViaDocumentReaderOptions {
  readonly workspaceId?: string;
  readonly extractPdf?: PdfMarkdownExtractor;
  readonly checkRedirectAllowed?: (finalUrl: string) => Promise<boolean>;
  readonly onRobotsRedirectBlocked?: (finalUrl: string) => never;
  readonly hooks?: {
    signal?: AbortSignal;
    authorizeExternalAction?: () => Promise<boolean>;
    beforePhysicalWire?: () => Promise<void>;
  };
}

/**
 * Downloads a public PDF URL through guarded SSRF-pinned HTTP and extracts Markdown via DocumentReader.
 * Fatal egress/authorization/robots errors propagate fail-closed; network/HTTP/DocumentReader failures
 * return `null` so callers settle cleanly instead of invoking headless Chromium (`crawler 502`).
 */
export async function fetchPdfViaDocumentReader(
  url: string,
  options: FetchPdfViaDocumentReaderOptions = {},
): Promise<PdfMarkdownPage | null> {
  const isDirectoryPdf = Boolean(b2bDirectorySiteForUrl(url));
  const res = await requestPublicHttp(
    url,
    {
      method: 'GET',
      headers: {
        'User-Agent': isDirectoryPdf ? DIRECTORY_PDF_FETCH_UA : PDF_FETCH_UA,
        Accept: 'application/pdf,application/octet-stream;q=0.8,*/*;q=0.1',
      },
      timeoutMs: PDF_HTTP_DOWNLOAD_TIMEOUT_MS,
      maxBytes: PDF_HTTP_MAX_BYTES,
      maxRedirects: options.checkRedirectAllowed ? PDF_HTTP_MAX_REDIRECTS : 0,
    },
    {
      beforeRedirect: async (next) => {
        if (await options.checkRedirectAllowed?.(next)) return;
        options.onRobotsRedirectBlocked?.(next);
        throw new EgressBlockedError('pdf_redirect_denied');
      },
      signal: options.hooks?.signal,
      authorizeExternalAction: options.hooks?.authorizeExternalAction,
      beforePhysicalWire: options.hooks?.beforePhysicalWire,
    },
  );
  if (res.status < 200 || res.status >= 300 || res.body.byteLength === 0) return null;
  const contentType = res.headers['content-type'] ?? null;
  if (!isPdfHttpResponse(res.finalUrl || url, contentType, res.body)) return null;
  const filename = pdfFilenameFromUrl(res.finalUrl || url);
  const extract = options.extractPdf ?? extractPdfMarkdownWithDocumentReader;
  const markdown = await extract({
    url: res.finalUrl || url,
    filename,
    bytes: res.body,
    signal: options.hooks?.signal,
    workspaceId: options.workspaceId,
  });
  return markdown ? buildPdfMarkdownPage(markdown, filename) : null;
}
