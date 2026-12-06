import { ALLOWED_IMAGE_MIME_TYPES } from './config';

/**
 * 纯 JS 图片 HTTP 响应信封与 MIME 规范化（零原生依赖，供 `source-tools.ts` 轻量导入）。
 */

export const IMAGE_OCR_ACCEPT_HEADER =
  'image/png,image/jpeg,image/gif,image/webp,image/bmp,image/tiff,image/svg+xml;q=0.8';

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
