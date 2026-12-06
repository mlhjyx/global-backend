import sharp from 'sharp';
import {
  EgressBlockedError,
  requestPublicHttp,
  type PublicHttpDependencies,
} from '../../adapters/guarded-http';
import { HTTP_FIRST_UA } from '../../adapters/http-first-fetch';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  CONTACT_IMAGE_DOWNLOAD_TIMEOUT_MS,
  MAX_CONTACT_IMAGE_BYTES,
  MAX_CONTACT_IMAGE_DIMENSION,
  MAX_CONTACT_IMAGE_PIXELS,
  MAX_INLINE_SVG_BYTES,
} from './config';
import { isSafeRasterizableSvg, normalizeInlineSvgMarkup } from './svg-text';

/**
 * 联系图片安全下载、魔数校验与防解压炸弹检查。
 *
 * - 全部公网图片下载复用 `requestPublicHttp`（SSRF 逐跳公网 IP 钉扎、禁止私网/回环/元数据地址、
 *   流式字节上限与墙钟超时）；在 `http.get` 工具（`imageOcrFetch: true`）中自动叠加 ToolBroker
 *   的 `source_policy`、robots、每域限速、抓取预算/配额与回执记账；
 * - 强制校验 Content-Type 为允许的图片 MIME 类型、单张 ≤ 512KB、魔数匹配、且先解析文件头尺寸
 *   再经 `sharp({ limitInputPixels })` 双重防解压炸弹（≤ 4MP）。
 */

export const IMAGE_OCR_ACCEPT_HEADER =
  'image/png,image/jpeg,image/gif,image/webp,image/bmp,image/tiff,image/svg+xml;q=0.8';

export type ImageRejectionReason =
  | 'empty_body'
  | 'response_too_large'
  | 'invalid_image_content_type'
  | 'invalid_image_magic_bytes'
  | 'unsafe_svg_content'
  | 'decompression_bomb_pixels'
  | 'invalid_image_dimensions'
  | 'non_contact_image_dimensions'
  | 'invalid_data_uri'
  | 'http_status_not_ok'
  | 'timeout'
  | 'egress_blocked';

export interface ValidatedContactImage {
  readonly bytes: Buffer;
  readonly contentType: string;
  readonly format: 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'tiff' | 'svg';
  readonly width: number;
  readonly height: number;
  readonly lastModified: string | null;
  readonly finalUrl: string;
}

export type ImageValidationOutcome =
  | { readonly ok: true; readonly image: ValidatedContactImage }
  | { readonly ok: false; readonly reason: ImageRejectionReason; readonly detail?: string };

export interface ImageOcrHttpEnvelope {
  readonly v: 1;
  readonly contentType: string;
  readonly lastModified: string | null;
  readonly bytesBase64: string;
}

export function normalizeImageMimeType(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const mime = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mime)) return null;
  if (mime === 'image/jpg') return 'image/jpeg';
  if (mime === 'image/x-ms-bmp') return 'image/bmp';
  return mime;
}

export function detectImageFormatFromMagicBytes(
  bytes: Buffer,
): ValidatedContactImage['format'] | null {
  if (bytes.byteLength < 6) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png';
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'gif';
  }
  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'bmp';
  }
  // TIFF: II*\0 or MM\0*
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  ) {
    return 'tiff';
  }
  // SVG (UTF-8 XML text containing <svg)
  const head = bytes.subarray(0, Math.min(bytes.byteLength, 512)).toString('utf8').trimStart();
  if (/^(?:<\?xml\b[\s\S]{0,200}?)?<svg\b/iu.test(head)) {
    return 'svg';
  }
  return null;
}

/**
 * 纯头部尺寸解析（在任何像素解码分配内存之前拦截解压炸弹，如 30KB 但声明 20000×20000 的 PNG）。
 */
export function readHeaderDimensionsFast(
  bytes: Buffer,
  format: ValidatedContactImage['format'],
): { width: number; height: number } | null {
  try {
    if (format === 'png' && bytes.byteLength >= 24 && bytes.toString('ascii', 12, 16) === 'IHDR') {
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    }
    if (format === 'gif' && bytes.byteLength >= 10) {
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    }
    if (format === 'bmp' && bytes.byteLength >= 26) {
      return {
        width: Math.abs(bytes.readInt32LE(18)),
        height: Math.abs(bytes.readInt32LE(22)),
      };
    }
    if (format === 'webp' && bytes.byteLength >= 30) {
      const chunk = bytes.toString('ascii', 12, 16);
      if (chunk === 'VP8X') {
        const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
        const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
        return { width: w, height: h };
      }
      if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === 'VP8L' && bytes[20] === 0x2f) {
        const bits = bytes.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
    if (format === 'jpeg') {
      let offset = 2;
      while (offset + 9 < bytes.byteLength) {
        if (bytes[offset] !== 0xff) break;
        const marker = bytes[offset + 1]!;
        offset += 2;
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (marker === 0xd9 || marker === 0xda) break;
        const len = bytes.readUInt16BE(offset);
        if (len < 2 || offset + len > bytes.byteLength) break;
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof && offset + 7 < bytes.byteLength) {
          return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) };
        }
        offset += len;
      }
    }
    if (format === 'svg') {
      const head = bytes.subarray(0, Math.min(bytes.byteLength, 2048)).toString('utf8');
      const openTag = /<svg\b[^>]*>/iu.exec(head)?.[0] ?? '';
      const vb = /viewBox\s*=\s*["']\s*[-+]?[\d.]+\s+[-+]?[\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/iu.exec(openTag);
      const wAttr = /\bwidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/iu.exec(openTag);
      const hAttr = /\bheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/iu.exec(openTag);
      const w = wAttr ? Number.parseFloat(wAttr[1]!) : vb ? Number.parseFloat(vb[1]!) : Number.NaN;
      const h = hAttr ? Number.parseFloat(hAttr[1]!) : vb ? Number.parseFloat(vb[2]!) : Number.NaN;
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        return { width: Math.round(w), height: Math.round(h) };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function exceedsPixelLimit(width: number, height: number, maxPixels: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return true;
  if (width > MAX_CONTACT_IMAGE_DIMENSION || height > MAX_CONTACT_IMAGE_DIMENSION) return true;
  return width * height > maxPixels;
}

/**
 * 校验下载后的真实像素尺寸是否像联系方式文字图（拦截未标 HTML 宽高的 24×24 小图标或 1920×1080 大图）。
 */
export function isPlausibleContactImageSize(
  width: number,
  height: number,
  dimensionTriggeredOnly = false,
): boolean {
  if (width <= 0 || height <= 0) return false;
  const ratio = width / height;
  if (dimensionTriggeredOnly) {
    return width >= 80 && width <= 650 && height >= 12 && height <= 60 && ratio >= 2.8 && ratio <= 25.0;
  }
  return width >= 60 && width <= 900 && height >= 10 && height <= 200 && ratio >= 1.6 && ratio <= 30.0;
}

/**
 * 对图片字节做全套安全校验（字节上限、Content-Type、魔数、SVG 消毒、头部+Sharp 双重防解压炸弹、联系图尺寸核验）。
 */
export async function validateContactImageBytes(
  bytes: Buffer,
  rawContentType: string | null | undefined,
  opts: {
    finalUrl: string;
    lastModified?: string | null;
    maxBytes?: number;
    maxPixels?: number;
    enforceContactDimensions?: boolean;
    dimensionTriggeredOnly?: boolean;
  },
): Promise<ImageValidationOutcome> {
  const maxBytes = opts.maxBytes ?? MAX_CONTACT_IMAGE_BYTES;
  const maxPixels = opts.maxPixels ?? MAX_CONTACT_IMAGE_PIXELS;

  if (!bytes || bytes.byteLength === 0) {
    return { ok: false, reason: 'empty_body' };
  }
  if (bytes.byteLength > maxBytes) {
    return { ok: false, reason: 'response_too_large', detail: `bytes=${bytes.byteLength}` };
  }

  const normalizedMime = normalizeImageMimeType(rawContentType);
  if (!normalizedMime) {
    return { ok: false, reason: 'invalid_image_content_type', detail: String(rawContentType ?? '') };
  }

  const detectedFormat = detectImageFormatFromMagicBytes(bytes);
  if (!detectedFormat) {
    return { ok: false, reason: 'invalid_image_magic_bytes' };
  }
  if (normalizedMime === 'image/svg+xml' && detectedFormat !== 'svg') {
    return { ok: false, reason: 'invalid_image_magic_bytes', detail: 'svg_mime_mismatch' };
  }
  if (normalizedMime !== 'image/svg+xml' && detectedFormat === 'svg') {
    return { ok: false, reason: 'invalid_image_magic_bytes', detail: 'unexpected_svg_body' };
  }

  let effectiveBytes = bytes;
  if (detectedFormat === 'svg') {
    if (bytes.byteLength > MAX_INLINE_SVG_BYTES) {
      return { ok: false, reason: 'response_too_large', detail: 'svg_too_large' };
    }
    const svgText = bytes.toString('utf8');
    if (!isSafeRasterizableSvg(svgText)) {
      return { ok: false, reason: 'unsafe_svg_content' };
    }
    effectiveBytes = Buffer.from(normalizeInlineSvgMarkup(svgText), 'utf8');
  }

  // 第 1 道防解压炸弹：纯头部尺寸解析（零像素内存分配）
  const fastDims = readHeaderDimensionsFast(effectiveBytes, detectedFormat);
  if (fastDims && exceedsPixelLimit(fastDims.width, fastDims.height, maxPixels)) {
    return {
      ok: false,
      reason: 'decompression_bomb_pixels',
      detail: `${fastDims.width}x${fastDims.height}`,
    };
  }

  // 第 2 道防解压炸弹：Sharp metadata 核验（显式传入 limitInputPixels）
  let width = fastDims?.width ?? 0;
  let height = fastDims?.height ?? 0;
  try {
    const meta = await sharp(effectiveBytes, { limitInputPixels: maxPixels }).metadata();
    width = meta.width ?? width;
    height = meta.height ?? height;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/pixel limit|exceeds|too large/iu.test(msg)) {
      return { ok: false, reason: 'decompression_bomb_pixels', detail: msg.slice(0, 120) };
    }
    return { ok: false, reason: 'invalid_image_dimensions', detail: msg.slice(0, 120) };
  }

  if (exceedsPixelLimit(width, height, maxPixels)) {
    return {
      ok: false,
      reason: 'decompression_bomb_pixels',
      detail: `${width}x${height}`,
    };
  }

  if (opts.enforceContactDimensions !== false && !isPlausibleContactImageSize(width, height, opts.dimensionTriggeredOnly)) {
    return {
      ok: false,
      reason: 'non_contact_image_dimensions',
      detail: `${width}x${height}`,
    };
  }

  return {
    ok: true,
    image: {
      bytes: effectiveBytes,
      contentType: normalizedMime,
      format: detectedFormat,
      width,
      height,
      lastModified: opts.lastModified ?? null,
      finalUrl: opts.finalUrl,
    },
  };
}

/** 安全解码 `data:image/...;base64,...`（先估算字节上限再解码，零网络请求）。 */
export async function decodeInlineDataImageUri(
  dataUri: string,
  opts: {
    maxBytes?: number;
    maxPixels?: number;
    enforceContactDimensions?: boolean;
    dimensionTriggeredOnly?: boolean;
  } = {},
): Promise<ImageValidationOutcome> {
  const match = /^data:([^;,]+)(;charset=[^;,]+)?(;base64)?,([\s\S]*)$/iu.exec(dataUri.trim());
  if (!match) return { ok: false, reason: 'invalid_data_uri' };
  const rawMime = match[1]!;
  const isBase64 = Boolean(match[3]);
  const payload = match[4] ?? '';
  const maxBytes = opts.maxBytes ?? MAX_CONTACT_IMAGE_BYTES;

  const mime = normalizeImageMimeType(rawMime);
  if (!mime) return { ok: false, reason: 'invalid_image_content_type', detail: rawMime };

  let bytes: Buffer;
  if (isBase64) {
    const compact = payload.replace(/\s+/gu, '');
    const estimatedBytes = Math.floor((compact.length * 3) / 4);
    if (estimatedBytes > maxBytes) {
      return { ok: false, reason: 'response_too_large', detail: `estimated=${estimatedBytes}` };
    }
    bytes = Buffer.from(compact, 'base64');
  } else {
    if (mime !== 'image/svg+xml') return { ok: false, reason: 'invalid_data_uri' };
    try {
      const decoded = decodeURIComponent(payload);
      bytes = Buffer.from(decoded, 'utf8');
    } catch {
      return { ok: false, reason: 'invalid_data_uri' };
    }
  }

  return validateContactImageBytes(bytes, mime, {
    finalUrl: 'inline:data_uri',
    lastModified: null,
    maxBytes,
    maxPixels: opts.maxPixels,
    enforceContactDimensions: opts.enforceContactDimensions,
    dimensionTriggeredOnly: opts.dimensionTriggeredOnly,
  });
}

export function encodeImageOcrHttpEnvelope(envelope: ImageOcrHttpEnvelope): string {
  return JSON.stringify(envelope);
}

export function decodeImageOcrHttpEnvelope(text: string): ImageOcrHttpEnvelope | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as Partial<ImageOcrHttpEnvelope>;
    if (
      parsed.v !== 1 ||
      typeof parsed.contentType !== 'string' ||
      typeof parsed.bytesBase64 !== 'string' ||
      (parsed.lastModified !== null && parsed.lastModified !== undefined && typeof parsed.lastModified !== 'string')
    ) {
      return null;
    }
    return {
      v: 1,
      contentType: parsed.contentType,
      lastModified: parsed.lastModified ?? null,
      bytesBase64: parsed.bytesBase64,
    };
  } catch {
    return null;
  }
}

export interface SafeImageDownloadOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxPixels?: number;
  readonly maxRedirects?: number;
  readonly enforceContactDimensions?: boolean;
  readonly dimensionTriggeredOnly?: boolean;
  readonly headers?: Record<string, string>;
  readonly httpDeps?: PublicHttpDependencies;
}

/**
 * 经 `requestPublicHttp` 安全抓取并校验图片（供 `http.get` 与离线安全自测共用同一套实现）。
 */
export async function fetchContactImageSafe(
  url: string,
  opts: SafeImageDownloadOptions = {},
): Promise<ImageValidationOutcome> {
  const maxBytes = Math.min(opts.maxBytes ?? MAX_CONTACT_IMAGE_BYTES, MAX_CONTACT_IMAGE_BYTES);
  const timeoutMs = opts.timeoutMs ?? CONTACT_IMAGE_DOWNLOAD_TIMEOUT_MS;
  try {
    const res = await requestPublicHttp(
      url,
      {
        method: 'GET',
        headers: {
          'User-Agent': HTTP_FIRST_UA,
          Accept: IMAGE_OCR_ACCEPT_HEADER,
          ...opts.headers,
        },
        timeoutMs,
        maxBytes,
        maxRedirects: opts.maxRedirects ?? 0,
      },
      opts.httpDeps,
    );
    if (!res.ok) {
      return { ok: false, reason: 'http_status_not_ok', detail: `status=${res.status}` };
    }
    return await validateContactImageBytes(res.body, res.headers['content-type'], {
      finalUrl: res.finalUrl || url,
      lastModified: res.headers['last-modified'] ?? null,
      maxBytes,
      maxPixels: opts.maxPixels,
      enforceContactDimensions: opts.enforceContactDimensions,
      dimensionTriggeredOnly: opts.dimensionTriggeredOnly,
    });
  } catch (err) {
    if (err instanceof EgressBlockedError) {
      if (err.code === 'response_too_large') {
        return { ok: false, reason: 'response_too_large', detail: err.code };
      }
      return { ok: false, reason: 'egress_blocked', detail: err.code };
    }
    const msg = err instanceof Error ? err.message : String(err);
    const name = err instanceof Error ? err.name : '';
    if (msg === 'public_http_timeout' || name === 'TimeoutError' || name === 'AbortError') {
      return { ok: false, reason: 'timeout', detail: msg };
    }
    return { ok: false, reason: 'egress_blocked', detail: msg.slice(0, 120) };
  }
}
