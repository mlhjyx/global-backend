import { Injectable } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { KbIngestError } from './kb-errors';
import {
  positiveIntEnv,
  TenantConcurrencySemaphore,
} from '../runtime/tenant-concurrency-semaphore';
import { contactImageOcrAllowRemoteDocling } from '../discovery/contact-image-ocr/config';

export type DoclingBackendMode = 'local' | 'managed_api';

const LOCAL_DOCLING_HOST_ALLOWLIST = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
  'global-docling',
  'docling',
  'host.docker.internal',
]);

/** M11：校验 Docling 地址是否为本机回环或本地容器服务（拒绝远程/公网主机发图）。 */
export function isLocalDoclingEndpoint(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return LOCAL_DOCLING_HOST_ALLOWLIST.has(host);
  } catch {
    return false;
  }
}

export function resolveDoclingBackendMode(
  env: NodeJS.ProcessEnv = process.env,
): DoclingBackendMode {
  return env.DOCLING_BACKEND?.trim().toLowerCase() === 'managed_api'
    ? 'managed_api'
    : 'local';
}

const CONVERT_TIMEOUT_MS = 300_000; // 首次调用会下载布局模型，放宽
const ASYNC_CONVERT_WAIT_MS = 180_000;
const ASYNC_POLL_INTERVAL_MS = 2_000;
const TASK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const MAX_EXTRACTED_PAGE_IMAGES = 15;
const MAX_RAW_PAGE_IMAGE_BYTES = 8 * 1024 * 1024;
const PNG_DATA_URI_PREFIX = 'data:image/png;base64,';

export interface DoclingConvertOptions {
  /** 可选工作空间 ID，用于租户并发隔离信号量与 X-Workspace-Id 透传。 */
  readonly workspaceId?: string;
  /** 1-based 闭区间页码范围（如 [1, 15]），仅对分页文档生效。 */
  readonly pageRange?: readonly [number, number];
  /** 显式控制是否启用 Docling 内置 OCR（PDF 首次探测传 `false` 以保留原始文本层密度）。 */
  readonly doOcr?: boolean;
  /** 强制启用 OCR（扫描件 / 转曲印刷 PDF 兜底）。 */
  readonly forceOcr?: boolean;
  /** 在 Markdown 页间插入的分页占位符（用于下游提取逐页 `pageNumber`）。 */
  readonly mdPageBreakPlaceholder?: string;
  /** 返回页面渲染 PNG（供 L3 视觉模型解析扫描件/图文表）。 */
  readonly includePageImages?: boolean;
  /** 页面图像缩放比例（默认 1.0）。 */
  readonly imagesScale?: number;
  /** 同时请求 json 结构以读取实际解析页数。 */
  readonly returnPageCount?: boolean;
  /** 允许空 Markdown 返回（调用方决定是否走 OCR/视觉兜底，而不直接判失败）。 */
  readonly allowEmptyMarkdown?: boolean;
  /** 可选输入格式白名单（例如图片 OCR 场景传 `['image']`）。 */
  readonly fromFormats?: readonly string[];
  /** 可选 OCR 预设（`auto` | `tesseract` | `easyocr`）。 */
  readonly ocrPreset?: 'auto' | 'tesseract' | 'easyocr';
  /** 可选 OCR 语言列表（Tesseract 传 `['eng']`）。 */
  readonly ocrLang?: readonly string[];
  /** 是否执行表格结构识别（单行联系图 OCR 传 `false` 提速）。 */
  readonly doTableStructure?: boolean;
  /** 是否在输出中嵌入图片元素（联系图 OCR 传 `false`）。 */
  readonly includeImages?: boolean;
  /** 单次请求超时覆盖（ms，缺省沿用 `CONVERT_TIMEOUT_MS`）。 */
  readonly timeoutMs?: number;
  /** 本机 Docling 任务检查点，调用方必须在第一次轮询前持久化任务号。 */
  readonly localAsync?: DoclingAsyncOptions;
}

export interface DoclingAsyncOptions {
  readonly taskId?: string;
  readonly saveTaskId: (taskId: string | null) => Promise<void>;
}

export interface DoclingPageImage {
  readonly pageNo: number;
  readonly pngBytes: Buffer;
}

export interface DoclingConvertResult {
  readonly markdown: string;
  readonly pageCount?: number;
  readonly pageImages?: readonly DoclingPageImage[];
  readonly pageTextChars?: Readonly<Record<number, number>>;
}

interface DoclingPageEntry {
  page_no?: unknown;
  image?: { uri?: unknown };
}

interface DoclingProvEntry {
  page_no?: unknown;
}

interface DoclingTextEntry {
  text?: unknown;
  prov?: unknown;
}

interface DoclingTableCellEntry {
  text?: unknown;
}

interface DoclingTableEntry {
  prov?: unknown;
  data?: {
    table_cells?: unknown;
  };
}

interface DoclingResponse {
  document?: {
    md_content?: string;
    json_content?: {
      pages?: Record<string, DoclingPageEntry>;
      texts?: DoclingTextEntry[];
      tables?: DoclingTableEntry[];
    };
  };
  status?: string;
  errors?: unknown[];
}

function readFirstProvPageNo(prov: unknown): number | null {
  if (!Array.isArray(prov) || prov.length === 0) return null;
  const first = prov[0] as DoclingProvEntry;
  if (!isRecord(first) || typeof first.page_no !== 'number') return null;
  return Number.isSafeInteger(first.page_no) && first.page_no >= 1 ? first.page_no : null;
}

function countCompactChars(text: unknown): number {
  if (typeof text !== 'string' || text.length === 0) return 0;
  return text.replace(/\s+/gu, '').length;
}

function extractPagesInfo(jsonContent: unknown): {
  pageCount?: number;
  pageImages: DoclingPageImage[];
  pageTextChars?: Record<number, number>;
} {
  if (!isRecord(jsonContent) || !isRecord(jsonContent.pages)) {
    return { pageImages: [] };
  }
  const entries = Object.entries(jsonContent.pages);
  const pageCount = entries.length > 0 ? entries.length : undefined;
  const pageImages: DoclingPageImage[] = [];
  const hasStructuredTextStats =
    Array.isArray(jsonContent.texts) || Array.isArray(jsonContent.tables);
  const pageTextChars: Record<number, number> = {};
  const sorted = entries
    .map(([key, value]) => ({
      pageNo: Number(isRecord(value) && typeof value.page_no === 'number' ? value.page_no : key),
      value,
    }))
    .filter((entry) => Number.isSafeInteger(entry.pageNo) && entry.pageNo >= 1)
    .sort((a, b) => a.pageNo - b.pageNo);

  for (const entry of sorted) {
    if (hasStructuredTextStats) {
      pageTextChars[entry.pageNo] = 0;
    }
    if (pageImages.length >= MAX_EXTRACTED_PAGE_IMAGES) continue;
    if (!isRecord(entry.value) || !isRecord(entry.value.image)) continue;
    const uri = entry.value.image.uri;
    if (typeof uri !== 'string' || !uri.startsWith(PNG_DATA_URI_PREFIX)) continue;
    const b64 = uri.slice(PNG_DATA_URI_PREFIX.length);
    if (!b64) continue;
    const pngBytes = Buffer.from(b64, 'base64');
    if (pngBytes.byteLength >= 8 && pngBytes.byteLength <= MAX_RAW_PAGE_IMAGE_BYTES) {
      pageImages.push({ pageNo: entry.pageNo, pngBytes });
    }
  }

  if (Array.isArray(jsonContent.texts)) {
    for (const item of jsonContent.texts) {
      if (!isRecord(item)) continue;
      const pageNo = readFirstProvPageNo(item.prov);
      if (pageNo === null) continue;
      pageTextChars[pageNo] = (pageTextChars[pageNo] ?? 0) + countCompactChars(item.text);
    }
  }
  if (Array.isArray(jsonContent.tables)) {
    for (const table of jsonContent.tables) {
      if (!isRecord(table)) continue;
      const pageNo = readFirstProvPageNo(table.prov);
      if (pageNo === null) continue;
      const data = isRecord(table.data) ? table.data : null;
      const cells = data && Array.isArray(data.table_cells) ? data.table_cells : [];
      let tableChars = 0;
      for (const cell of cells) {
        if (isRecord(cell)) tableChars += countCompactChars((cell as DoclingTableCellEntry).text);
      }
      pageTextChars[pageNo] = (pageTextChars[pageNo] ?? 0) + tableChars;
    }
  }

  return {
    ...(pageCount !== undefined ? { pageCount } : {}),
    pageImages,
    ...(hasStructuredTextStats && Object.keys(pageTextChars).length > 0 ? { pageTextChars } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isDocumentInputFailure(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const component = String(value.component_type ?? value.component ?? value.scope ?? '').toLowerCase();
  const marker = String(value.code ?? value.type ?? value.error_type ?? '').toLowerCase();
  const message = String(value.message ?? value.error_message ?? value.detail ?? '').toLowerCase();
  const userInput = component === 'user_input' || component === 'document' || component === 'input';
  const formatFailure =
    /data format|unsupported (file |document )?format|invalid (file|document)|corrupt|malformed/.test(
      `${marker} ${message}`,
    );
  return userInput && formatFailure;
}

function hasDocumentInputFailure(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const candidates: unknown[] = [value, value.error, value.detail, value.failure];
  if (Array.isArray(value.errors)) candidates.push(...value.errors);
  return candidates.some(isDocumentInputFailure);
}

function requestSignal(external?: AbortSignal, timeoutMs = CONVERT_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([external, timeout]) : timeout;
}

function doclingParseError(message: string, detail?: unknown): KbIngestError {
  const invalidInput = hasDocumentInputFailure(detail);
  return new KbIngestError(
    invalidInput ? 'KB_DOCUMENT_INVALID' : 'KB_DOCLING_UNAVAILABLE',
    invalidInput ? 'terminal' : 'retryable',
    'parse',
    message,
  );
}

function isMissingTaskResponse(detail: unknown): boolean {
  return isRecord(detail) && (
    detail.detail === 'Task not found.' ||
    detail.detail === 'Task result not found. Please wait for a completion status.'
  );
}

async function readResponseObject(res: Response): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch (err) {
    throw new KbIngestError(
      'KB_DOCLING_UNAVAILABLE',
      'retryable',
      'parse',
      'docling returned malformed JSON',
      err instanceof Error ? { cause: err } : undefined,
    );
  }
  if (!isRecord(parsed)) {
    throw doclingParseError('docling returned a non-object response');
  }
  return parsed;
}

/**
 * Docling 解析容器客户端（02 §12：PDF/DOCX/PPTX → markdown，表格保结构，全本地）。
 * 解析在非特权容器内进行（06 §2），本客户端只送 base64 收 markdown。
 */
@Injectable()
export class DoclingClient {
  readonly backendMode: DoclingBackendMode = resolveDoclingBackendMode(process.env);
  private readonly baseUrl = (
    (this.backendMode === 'managed_api'
      ? process.env.DOCLING_MANAGED_URL?.trim() || process.env.DOCLING_URL?.trim()
      : process.env.DOCLING_URL?.trim()) || 'http://localhost:5001'
  ).replace(/\/$/, '');
  private readonly apiKey =
    this.backendMode === 'managed_api'
      ? process.env.DOCLING_API_KEY?.trim() || process.env.MODEL_GATEWAY_KEY?.trim() || ''
      : process.env.DOCLING_API_KEY?.trim() || '';
  private readonly semaphore = new TenantConcurrencySemaphore({
    name: 'docling',
    perTenantLimit: positiveIntEnv(process.env, 'DOCLING_MAX_CONCURRENT_PER_TENANT', 2, 16),
    globalLimit: positiveIntEnv(process.env, 'DOCLING_MAX_CONCURRENT_GLOBAL', 6, 64),
    acquireTimeoutMs: CONVERT_TIMEOUT_MS,
  });

  private async convertLocallyAsync(
    job: DoclingAsyncOptions,
    headers: Record<string, string>,
    makeBody: () => string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    let taskId = job.taskId;
    if (taskId !== undefined && !TASK_ID_PATTERN.test(taskId)) {
      await job.saveTaskId(null);
      throw doclingParseError('docling task reference is invalid');
    }

    const waitSignal = requestSignal(signal, ASYNC_CONVERT_WAIT_MS);
    const request = async (path: string, body?: string) => {
      waitSignal.throwIfAborted();
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: 'error',
        signal: waitSignal,
      });
      if (!res.ok) {
        const detail: unknown = await res.json().catch(() => undefined);
        if (taskId && res.status === 404 && isMissingTaskResponse(detail)) await job.saveTaskId(null);
        throw doclingParseError(`docling async request returned HTTP ${res.status}`, detail);
      }
      return readResponseObject(res);
    };

    if (!taskId) {
      waitSignal.throwIfAborted();
      const submitted = await request('/v1/convert/source/async', makeBody());
      if (typeof submitted.task_id !== 'string' || !TASK_ID_PATTERN.test(submitted.task_id)) {
        throw doclingParseError('docling did not return a valid task reference');
      }
      taskId = submitted.task_id;
      await job.saveTaskId(taskId);
    }

    const poll = async () => {
      const status = await request(`/v1/status/poll/${taskId}`);
      if (status.task_id !== taskId) throw doclingParseError('docling task reference does not match');
      return status;
    };
    let status = await poll();
    while (status.task_status === 'pending' || status.task_status === 'started') {
      await sleep(ASYNC_POLL_INTERVAL_MS, undefined, { signal: waitSignal });
      status = await poll();
    }
    if (status.task_status === 'failure') {
      await job.saveTaskId(null);
      throw doclingParseError('docling conversion task failed', status);
    }
    if (status.task_status !== 'success') throw doclingParseError('docling returned an unknown task status');

    const parsed = await request(`/v1/result/${taskId}`);
    if (
      (parsed.status !== 'success' && parsed.status !== 'partial_success') ||
      !isRecord(parsed.document) ||
      typeof parsed.document.md_content !== 'string'
    ) {
      await job.saveTaskId(null);
      throw doclingParseError('docling task returned no converted document', parsed);
    }
    return parsed;
  }

  async convertToMarkdown(
    filename: string,
    data: Buffer,
    signal?: AbortSignal,
    workspaceIdOrOpts?: string | DoclingConvertOptions,
    optsArg?: DoclingConvertOptions,
  ): Promise<DoclingConvertResult> {
    const workspaceId =
      typeof workspaceIdOrOpts === 'string'
        ? workspaceIdOrOpts
        : workspaceIdOrOpts?.workspaceId;
    const opts =
      typeof workspaceIdOrOpts === 'string' ? optsArg : workspaceIdOrOpts;
    const needJson = opts?.includePageImages === true || opts?.returnPageCount === true;
    const options: Record<string, unknown> = {
      to_formats: needJson ? ['md', 'json'] : ['md'],
    };
    if (opts?.pageRange) {
      const [start, end] = opts.pageRange;
      if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
        options.page_range = [start, end];
      }
    }
    if (opts?.doOcr !== undefined) {
      options.do_ocr = opts.doOcr;
    }
    if (opts?.forceOcr === true) {
      options.do_ocr = true;
      options.force_ocr = true;
    }
    if (opts?.mdPageBreakPlaceholder) {
      options.md_page_break_placeholder = opts.mdPageBreakPlaceholder;
    }
    if (opts?.fromFormats && opts.fromFormats.length > 0) {
      options.from_formats = [...opts.fromFormats];
    }
    if (opts?.ocrPreset) {
      options.do_ocr = true;
      options.ocr_preset = opts.ocrPreset;
    }
    if (opts?.ocrLang && opts.ocrLang.length > 0) {
      options.ocr_lang = [...opts.ocrLang];
    }
    if (opts?.doTableStructure !== undefined) {
      options.do_table_structure = opts.doTableStructure;
    }
    if (opts?.includeImages !== undefined) {
      options.include_images = opts.includeImages;
    }
    if (opts?.includePageImages === true) {
      options.include_images = true;
      // Docling Serve ConvertDocumentsOptions 使用 include_page_images 返回 pages[*].image.uri
      options.include_page_images = true;
      options.image_export_mode = 'embedded';
      options.images_scale =
        typeof opts.imagesScale === 'number' && Number.isFinite(opts.imagesScale) && opts.imagesScale > 0
          ? Math.min(Math.max(opts.imagesScale, 0.5), 2.0)
          : 1.0;
    }

    const run = async (): Promise<DoclingConvertResult> => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        ...(workspaceId?.trim() ? { 'X-Workspace-Id': workspaceId.trim() } : {}),
      };
      const makeBody = () => JSON.stringify({
        options,
        sources: [{ kind: 'file', base64_string: data.toString('base64'), filename }],
      });
      let parsed: Record<string, unknown>;
      if (this.backendMode === 'local' && opts?.localAsync) {
        parsed = await this.convertLocallyAsync(opts.localAsync, headers, makeBody, signal);
      } else {
        signal?.throwIfAborted();
        const res = await fetch(`${this.baseUrl}/v1/convert/source`, {
          method: 'POST',
          headers,
          body: makeBody(),
          signal: requestSignal(signal, opts?.timeoutMs ?? CONVERT_TIMEOUT_MS),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          let detail: unknown;
          try {
            detail = JSON.parse(body);
          } catch {
            detail = undefined;
          }
          // 415/422 也可能是网关或 FastAPI schema 错误，只认明确绑定用户输入的损坏证据。
          throw doclingParseError(`docling convert ${res.status}: ${body.slice(0, 300)}`, detail);
        }
        parsed = await readResponseObject(res);
      }
      const json = parsed as DoclingResponse;
      const rawMarkdown = json.document?.md_content;
      const hasValidStatus =
        json.status === undefined || json.status === 'success' || json.status === 'partial_success';
      const hasValidDocument = isRecord(json.document) && typeof rawMarkdown === 'string' && hasValidStatus;
      if (!hasValidDocument || (rawMarkdown.length === 0 && opts?.allowEmptyMarkdown !== true)) {
        const invalidInput = hasDocumentInputFailure(parsed);
        throw new KbIngestError(
          invalidInput ? 'KB_DOCUMENT_INVALID' : 'KB_DOCLING_UNAVAILABLE',
          invalidInput ? 'terminal' : 'retryable',
          'parse',
          `docling returned no markdown (status=${json.status ?? 'unknown'})`,
        );
      }
      const markdown = rawMarkdown;
      const pagesInfo = needJson ? extractPagesInfo(json.document?.json_content) : { pageImages: [] };
      return {
        markdown,
        ...(pagesInfo.pageCount !== undefined ? { pageCount: pagesInfo.pageCount } : {}),
        ...(opts?.includePageImages === true ? { pageImages: pagesInfo.pageImages } : {}),
        ...(pagesInfo.pageTextChars ? { pageTextChars: pagesInfo.pageTextChars } : {}),
      };
    };

    try {
      return await this.semaphore.withTenantSlot(workspaceId, run, signal);
    } catch (err) {
      if (err instanceof KbIngestError) throw err;
      throw new KbIngestError(
        'KB_DOCLING_UNAVAILABLE',
        'retryable',
        'parse',
        `docling unavailable: ${err instanceof Error ? err.message : String(err)}`,
        err instanceof Error ? { cause: err } : undefined,
      );
    }
  }

  /**
   * 复用本客户端调用 `global-docling` 内置 Tesseract 对单张联系图片做 OCR。
   * - M11（fail-closed）：仅在 `backendMode === 'local'` 且地址为本机/本地容器时允许发送联系图片；
   *   托管模式或远程地址默认拒绝，需显式设置 `CONTACT_IMAGE_OCR_ALLOW_REMOTE_DOCLING=true` 才放行。
   * - 显式传 `ocr_preset: 'tesseract'` + `ocr_lang: ['eng']`（容器内置 `eng` 语言包，避免默认多语触发缺包 404），
   *   并关闭表格结构解析与图片回传。
   */
  async ocrImageWithTesseract(
    filename: string,
    pngBytes: Buffer,
    opts?: {
      readonly workspaceId?: string;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    },
  ): Promise<string> {
    if (
      (this.backendMode !== 'local' || !isLocalDoclingEndpoint(this.baseUrl)) &&
      !contactImageOcrAllowRemoteDocling()
    ) {
      throw new Error(
        `CONTACT_IMAGE_OCR_REMOTE_DOCLING_BLOCKED: backendMode=${this.backendMode}`,
      );
    }
    const result = await this.convertToMarkdown(filename, pngBytes, opts?.signal, {
      workspaceId: opts?.workspaceId,
      fromFormats: ['image'],
      forceOcr: true,
      ocrPreset: 'tesseract',
      ocrLang: ['eng'],
      doTableStructure: false,
      includeImages: false,
      allowEmptyMarkdown: true,
      timeoutMs: opts?.timeoutMs ?? 15_000,
    });
    return result.markdown;
  }
}
