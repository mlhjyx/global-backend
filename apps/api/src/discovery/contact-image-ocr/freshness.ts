import { parseHTML } from 'linkedom';
import {
  DEFAULT_CONTACT_IMAGE_MAX_AGE_YEARS,
  MAX_CONTACT_IMAGE_PIXELS,
  type ImageFreshnessBasis,
  type ImageFreshnessEvaluation,
  type ImageFreshnessEvidence,
} from './config';
import { loadSharp } from './sharp-loader';

/**
 * 联系图片时效判断（优先级 1→4）：
 *  1. 图片响应头 `Last-Modified`；
 *  2. URL 路径里的年份（如 `/uploads/2016/05/`）；
 *  3. 图片 EXIF / XMP / PNG 元数据中的日期；
 *  4. 页面页脚的版权年份。
 *
 * 规则：
 *  - 任一可靠依据显示早于阈值（默认 3 年，可配置），即判定 `stale` 并丢弃；
 *  - 全部可靠依据均未过期时，采纳最高优先级依据并记 `fresh` + 日期与依据；
 *  - 完全没有任何可靠日期依据时照收，记 `unknown`（写入 `field_evidence`）。
 */

const MIN_PLAUSIBLE_YEAR = 1995;

export interface EvaluateImageFreshnessInput {
  readonly imageUrl?: string | null;
  readonly lastModifiedHeader?: string | null;
  readonly imageBytes?: Buffer | null;
  readonly pageHtml?: string | null;
  readonly footerCopyrightYear?: number | null;
  readonly maxAgeYears?: number;
  readonly now?: Date;
}

function subtractYearsUtc(now: Date, years: number): Date {
  const wholeYears = Math.trunc(years);
  const fractionalDays = Math.round((years - wholeYears) * 365.25);
  const d = new Date(
    Date.UTC(
      now.getUTCFullYear() - wholeYears,
      now.getUTCMonth(),
      now.getUTCDate(),
      now.getUTCHours(),
      now.getUTCMinutes(),
      now.getUTCSeconds(),
      now.getUTCMilliseconds(),
    ),
  );
  if (fractionalDays > 0) {
    d.setUTCDate(d.getUTCDate() - fractionalDays);
  }
  return d;
}

function formatUtcDate(d: Date): string {
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function endOfUtcMonth(year: number, month1Based: number): Date {
  return new Date(Date.UTC(year, month1Based, 0, 23, 59, 59, 999));
}

function endOfUtcYear(year: number): Date {
  return new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999));
}

function isPlausibleYear(year: number, now: Date): boolean {
  return Number.isInteger(year) && year >= MIN_PLAUSIBLE_YEAR && year <= now.getUTCFullYear() + 1;
}

function isPlausibleTimestamp(ms: number, now: Date): boolean {
  if (!Number.isFinite(ms)) return false;
  const d = new Date(ms);
  const minMs = Date.UTC(MIN_PLAUSIBLE_YEAR, 0, 1);
  const maxMs = now.getTime() + 7 * 24 * 60 * 60 * 1000;
  return d.getTime() >= minMs && d.getTime() <= maxMs;
}

/** 1. 图片响应头 `Last-Modified`。 */
export function parseLastModifiedFreshness(
  header: string | null | undefined,
  cutoff: Date,
  now: Date,
): ImageFreshnessEvidence | null {
  if (!header || typeof header !== 'string') return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!isPlausibleTimestamp(ms, now)) return null;
  const dt = new Date(ms);
  return {
    basis: 'last_modified',
    date: formatUtcDate(dt),
    comparisonDateIso: dt.toISOString(),
    stale: dt.getTime() < cutoff.getTime(),
  };
}

/**
 * 2. 图片 URL 路径中的年份/年月/年月日（例如 `/uploads/2016/05/email.png`、`/media/2019/contact.png`、
 * `/img/2018-04-12_tel.png`）。只认路径段或清晰日期格式，忽略商品编号等长数字串。
 */
export function parseUrlYearFreshness(
  rawUrl: string | null | undefined,
  cutoff: Date,
  now: Date,
): ImageFreshnessEvidence | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  if (/^data:|^inline:/iu.test(rawUrl.trim())) return null;
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(rawUrl).pathname);
  } catch {
    pathname = rawUrl.split(/[?#]/u, 1)[0] ?? '';
  }
  if (!pathname) return null;

  // 2a. 路径段 /YYYY/MM/DD/ 或 /YYYY/MM/
  const ymdPath = /(?:^|\/)((?:199\d|20[0-3]\d))\/(0[1-9]|1[0-2])(?:\/(0[1-9]|[12]\d|3[01]))?(?:\/|$)/u.exec(
    pathname,
  );
  if (ymdPath) {
    const year = Number.parseInt(ymdPath[1]!, 10);
    const month = Number.parseInt(ymdPath[2]!, 10);
    const day = ymdPath[3] ? Number.parseInt(ymdPath[3], 10) : null;
    if (isPlausibleYear(year, now)) {
      const comparison = day
        ? new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999))
        : endOfUtcMonth(year, month);
      const dateStr = day
        ? `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
        : `${year}-${String(month).padStart(2, '0')}`;
      return {
        basis: 'url_year',
        date: dateStr,
        comparisonDateIso: comparison.toISOString(),
        stale: comparison.getTime() < cutoff.getTime(),
      };
    }
  }

  // 2b. 文件名或路径段中的清晰 ISO 日期 2016-05-12 / 2016_05_12 / 2016-05
  const isoInline = /(?:^|[/_-])((?:199\d|20[0-3]\d))[-_](0[1-9]|1[0-2])(?:[-_](0[1-9]|[12]\d|3[01]))?(?:[/_.-]|$)/u.exec(
    pathname,
  );
  if (isoInline) {
    const year = Number.parseInt(isoInline[1]!, 10);
    const month = Number.parseInt(isoInline[2]!, 10);
    const day = isoInline[3] ? Number.parseInt(isoInline[3], 10) : null;
    if (isPlausibleYear(year, now)) {
      const comparison = day
        ? new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999))
        : endOfUtcMonth(year, month);
      const dateStr = day
        ? `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
        : `${year}-${String(month).padStart(2, '0')}`;
      return {
        basis: 'url_year',
        date: dateStr,
        comparisonDateIso: comparison.toISOString(),
        stale: comparison.getTime() < cutoff.getTime(),
      };
    }
  }

  // 2c. 独立年份目录段 `/uploads/2016/email.png` 或 `/2018/contact.png`
  const yearSegment = /(?:^|\/)((?:199\d|20[0-3]\d))(?:\/|$)/u.exec(pathname);
  if (yearSegment) {
    const year = Number.parseInt(yearSegment[1]!, 10);
    if (isPlausibleYear(year, now)) {
      const comparison = endOfUtcYear(year);
      return {
        basis: 'url_year',
        date: String(year),
        comparisonDateIso: comparison.toISOString(),
        stale: comparison.getTime() < cutoff.getTime(),
      };
    }
  }

  return null;
}

/** 解析 EXIF TIFF/IFD 或 ASCII 缓冲中的日期（DateTimeOriginal / DateTimeDigitized / DateTime）。 */
function extractDatesFromExifBuffer(exif: Buffer, now: Date): Date[] {
  const dates: Date[] = [];
  const pushDate = (y: number, m: number, d: number, hh = 0, mm = 0, ss = 0): void => {
    if (!isPlausibleYear(y, now) || m < 1 || m > 12 || d < 1 || d > 31) return;
    const dt = new Date(Date.UTC(y, m - 1, d, hh, mm, ss));
    if (isPlausibleTimestamp(dt.getTime(), now)) dates.push(dt);
  };

  // EXIF 标准日期串固定为 "YYYY:MM:DD HH:MM:SS"（ASCII，可位于 Exif\0\0 或裸 TIFF 头内）
  const ascii = exif.toString('latin1');
  const exifDateRe = /\b((?:199\d|20[0-3]\d)):(0[1-9]|1[0-2]):(0[1-9]|[12]\d|3[01])(?:[ T]([01]\d|2[0-3]):([0-5]\d):([0-5]\d))?/gu;
  for (const match of ascii.matchAll(exifDateRe)) {
    pushDate(
      Number.parseInt(match[1]!, 10),
      Number.parseInt(match[2]!, 10),
      Number.parseInt(match[3]!, 10),
      match[4] ? Number.parseInt(match[4], 10) : 0,
      match[5] ? Number.parseInt(match[5], 10) : 0,
      match[6] ? Number.parseInt(match[6], 10) : 0,
    );
  }
  return dates;
}

/** 解析 XMP 元数据中的创建/修改日期（xmp:CreateDate / xmp:ModifyDate / photoshop:DateCreated / dc:date）。 */
function extractDatesFromXmpBuffer(xmp: Buffer, now: Date): Date[] {
  const dates: Date[] = [];
  const text = xmp.toString('utf8');
  const xmpFieldRe =
    /(?:xmp:(?:CreateDate|ModifyDate|MetadataDate)|photoshop:DateCreated|dc:date|exif:DateTimeOriginal)\s*(?:=\s*["']|>)\s*((?:199\d|20[0-3]\d)-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:T[0-9:.+\-Z]+)?)/giu;
  for (const match of text.matchAll(xmpFieldRe)) {
    const ms = Date.parse(match[1]!);
    if (isPlausibleTimestamp(ms, now)) dates.push(new Date(ms));
  }
  return dates;
}

/** 解析 PNG 标准 `tIME` 与 `tEXt`/`iTXt` 块中的日期元数据。 */
function extractDatesFromPngChunks(bytes: Buffer, now: Date): Date[] {
  const dates: Date[] = [];
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return dates;
  }
  let offset = 8;
  let chunksScanned = 0;
  while (offset + 12 <= bytes.length && chunksScanned < 200) {
    chunksScanned += 1;
    const len = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) break;

    if (type === 'tIME' && len === 7) {
      const year = bytes.readUInt16BE(dataStart);
      const month = bytes[dataStart + 2]!;
      const day = bytes[dataStart + 3]!;
      const hour = bytes[dataStart + 4]!;
      const minute = bytes[dataStart + 5]!;
      const second = bytes[dataStart + 6]!;
      if (isPlausibleYear(year, now) && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
        if (isPlausibleTimestamp(dt.getTime(), now)) dates.push(dt);
      }
    } else if ((type === 'tEXt' || type === 'iTXt') && len > 0 && len <= 4096) {
      const payload = bytes.subarray(dataStart, dataEnd).toString('latin1');
      const nulIdx = payload.indexOf('\0');
      if (nulIdx > 0) {
        const key = payload.slice(0, nulIdx).trim().toLowerCase();
        if (key === 'creation time' || key === 'date:create' || key === 'date:modify' || key === 'date') {
          const val = payload.slice(nulIdx + 1).replace(/\0+/gu, ' ').trim();
          const ms = Date.parse(val);
          if (isPlausibleTimestamp(ms, now)) {
            dates.push(new Date(ms));
          } else {
            const iso = /\b((?:199\d|20[0-3]\d))[-:](0[1-9]|1[0-2])[-:](0[1-9]|[12]\d|3[01])\b/u.exec(val);
            if (iso) {
              const dt = new Date(
                Date.UTC(
                  Number.parseInt(iso[1]!, 10),
                  Number.parseInt(iso[2]!, 10) - 1,
                  Number.parseInt(iso[3]!, 10),
                ),
              );
              if (isPlausibleTimestamp(dt.getTime(), now)) dates.push(dt);
            }
          }
        }
      }
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  return dates;
}

/** 3. 图片 EXIF / XMP / PNG 元数据中的日期。 */
export async function parseImageMetadataFreshness(
  bytes: Buffer | null | undefined,
  cutoff: Date,
  now: Date,
): Promise<ImageFreshnessEvidence | null> {
  if (!bytes || bytes.byteLength < 12) return null;
  const dates: Date[] = [];

  dates.push(...extractDatesFromPngChunks(bytes, now));

  try {
    const sharp = await loadSharp();
    const meta = await sharp(bytes, { limitInputPixels: MAX_CONTACT_IMAGE_PIXELS }).metadata();
    if (meta.exif && meta.exif.byteLength > 0) {
      dates.push(...extractDatesFromExifBuffer(meta.exif, now));
    }
    if (meta.xmp && meta.xmp.byteLength > 0) {
      dates.push(...extractDatesFromXmpBuffer(meta.xmp, now));
    }
  } catch {
    // 非标准/SVG 等格式无法读 sharp 元数据时，仅回退已提取的块日期。
  }

  if (dates.length === 0) return null;
  // 若图片同时带拍摄日期与较晚修改日期，取最新的可靠元数据日期。
  dates.sort((a, b) => b.getTime() - a.getTime());
  const newest = dates[0]!;
  return {
    basis: 'exif_metadata',
    date: formatUtcDate(newest),
    comparisonDateIso: newest.toISOString(),
    stale: newest.getTime() < cutoff.getTime(),
  };
}

/**
 * 4. 提取页面页脚版权年份（如 `© 2015–2025 Acme GmbH` 取最新年份 `2025`）。
 * 必须带有显式版权标记（© / &copy; / (c) / Copyright / Urheberrecht），防止误把邮编或 ISO 9001:2015 当版权年份。
 */
export function extractFooterCopyrightYear(html: string | null | undefined, now: Date = new Date()): number | null {
  if (!html) return null;
  let footerText = '';
  try {
    const { document } = parseHTML(html.slice(0, 3_000_000));
    const containers = Array.from(
      document.querySelectorAll('footer, [role="contentinfo"], #footer, .footer, .site-footer, .copyright'),
    ).filter((el) => !el.closest('script,style,template,noscript'));
    if (containers.length > 0) {
      footerText = containers.map((el) => el.textContent ?? '').join(' ');
    }
  } catch {
    // ignore parse failure and fall back to tail slice
  }
  if (!footerText.trim()) {
    footerText = html
      .slice(-8_000)
      .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/giu, ' ')
      .replace(/<[^>]+>/gu, ' ');
  }
  const normalized = footerText
    .replace(/&copy;|&#169;|&#xa9;/giu, '©')
    .replace(/\s+/gu, ' ');

  const years: number[] = [];
  // 形态 A: © 2015-2025 / Copyright (c) 2021 / © 2019, 2020, 2024
  const afterMarkerRe =
    /(?:©|\(c\)|\bcopyright\b|\burheberrecht\b)[^0-9\n]{0,24}((?:199\d|20[0-3]\d)(?:\s*(?:[-–—/,&]|to|bis)\s*(?:199\d|20[0-3]\d))*)/giu;
  for (const match of normalized.matchAll(afterMarkerRe)) {
    const span = match[1] ?? '';
    for (const ym of span.matchAll(/\b(199\d|20[0-3]\d)\b/gu)) {
      const y = Number.parseInt(ym[1]!, 10);
      if (isPlausibleYear(y, now)) years.push(y);
    }
  }
  // 形态 B: 2022 © Company / 2018-2025 Copyright
  const beforeMarkerRe =
    /\b((?:199\d|20[0-3]\d)(?:\s*[-–—]\s*(?:199\d|20[0-3]\d))?)\s*(?:©|\(c\)|\bcopyright\b)/giu;
  for (const match of normalized.matchAll(beforeMarkerRe)) {
    const span = match[1] ?? '';
    for (const ym of span.matchAll(/\b(199\d|20[0-3]\d)\b/gu)) {
      const y = Number.parseInt(ym[1]!, 10);
      if (isPlausibleYear(y, now)) years.push(y);
    }
  }
  if (years.length === 0) return null;
  return Math.max(...years);
}

export function parseFooterCopyrightFreshness(
  year: number | null | undefined,
  cutoff: Date,
  now: Date,
): ImageFreshnessEvidence | null {
  if (year === null || year === undefined || !isPlausibleYear(year, now)) return null;
  const comparison = endOfUtcYear(year);
  return {
    basis: 'footer_copyright',
    date: String(year),
    comparisonDateIso: comparison.toISOString(),
    stale: comparison.getTime() < cutoff.getTime(),
  };
}

/**
 * 按优先级 1→4 评估联系图片的时效性：
 *  - 任一可靠依据早于 `maxAgeYears`（默认 3 年）即判 `stale` 并丢弃（记录命中 stale 的最高优先级依据）；
 *  - 存在依据且全部在有效期内 → 判 `fresh`，采用最高优先级依据；
 *  - 无任何依据 → 判 `unknown`（照收，证据记 `freshness: 'unknown'`）。
 */
export async function evaluateContactImageFreshness(
  input: EvaluateImageFreshnessInput,
): Promise<ImageFreshnessEvaluation> {
  const now = input.now ?? new Date();
  const maxAgeYears = input.maxAgeYears ?? DEFAULT_CONTACT_IMAGE_MAX_AGE_YEARS;
  const cutoff = subtractYearsUtc(now, maxAgeYears);

  const signals: ImageFreshnessEvidence[] = [];

  const s1 = parseLastModifiedFreshness(input.lastModifiedHeader, cutoff, now);
  if (s1) signals.push(s1);

  const s2 = parseUrlYearFreshness(input.imageUrl, cutoff, now);
  if (s2) signals.push(s2);

  const s3 = await parseImageMetadataFreshness(input.imageBytes, cutoff, now);
  if (s3) signals.push(s3);

  const footerYear =
    input.footerCopyrightYear !== undefined
      ? input.footerCopyrightYear
      : extractFooterCopyrightYear(input.pageHtml, now);
  const s4 = parseFooterCopyrightFreshness(footerYear, cutoff, now);
  if (s4) signals.push(s4);

  if (signals.length === 0) {
    return {
      status: 'unknown',
      basis: 'none',
      date: null,
      maxAgeYears,
      signals,
    };
  }

  // 任一可靠依据显示早于阈值即丢弃；若有多条过期依据，取最高优先级那条作为记录依据。
  const firstStale = signals.find((signal) => signal.stale);
  if (firstStale) {
    return {
      status: 'stale',
      basis: firstStale.basis,
      date: firstStale.date,
      maxAgeYears,
      signals,
    };
  }

  // 全部依据有效 → 采用最高优先级依据（signals 已按 1→4 顺序压入）。
  const primary = signals[0]!;
  return {
    status: 'fresh',
    basis: primary.basis as ImageFreshnessBasis,
    date: primary.date,
    maxAgeYears,
    signals,
  };
}
