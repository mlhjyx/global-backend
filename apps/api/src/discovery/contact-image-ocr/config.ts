/**
 * 官网联系图片 OCR（`CONTACT_IMAGE_OCR_ENABLED`）配置、边界与共享契约。
 *
 * 全部新行为受 `CONTACT_IMAGE_OCR_ENABLED` 总开关控制（默认关闭）；关闭时不触发图片抓取、
 * OCR、付费验证或原生 `sharp` 模块加载。
 */

export const CONTACT_IMAGE_OCR_SOURCE = 'image_ocr' as const;
export const CONTACT_IMAGE_OCR_REVIEW_STATUS = 'PENDING' as const;
export const CONTACT_IMAGE_OCR_REVIEW_REASON = 'IMAGE_OCR' as const;
export const COMPANY_IMAGE_OCR_EVIDENCE_FIELD = 'contact_channel.image_ocr' as const;
export const CONTACT_EMAIL_IMAGE_OCR_EVIDENCE_FIELD = 'email.image_ocr' as const;
export const IMAGE_OCR_PENDING_DISPLAY_TAG = '图片识别·待核' as const;

export const PENDING_IMAGE_REVIEW = {
  review: CONTACT_IMAGE_OCR_REVIEW_STATUS,
  review_reason: CONTACT_IMAGE_OCR_REVIEW_REASON,
  source: CONTACT_IMAGE_OCR_SOURCE,
} as const;

/** 图片来源与验真是两件事。显式验真状态优先，UNKNOWN 才回看旧 status。 */
export function isPendingImageContact(point: {
  readonly pageLocation?: string | null;
  readonly review?: string | null;
  readonly status?: string | null;
  readonly verificationState?: string | null;
}): boolean {
  if (point.pageLocation !== 'image_ocr' && point.review !== 'PENDING') return false;
  const state = point.verificationState;
  return point.status !== 'INVALID' && state !== 'INVALID' && (state && state !== 'UNKNOWN' ? state : point.status) !== 'VALID';
}

/** 每页最多识别的候选图片数。 */
export const MAX_CONTACT_IMAGES_PER_PAGE = 3 as const;

/** 每家公司每轮最多识别的候选图片总数（M9：控制多页串行延迟与工具调用占用）。 */
export const MAX_CONTACT_IMAGES_PER_COMPANY = 5 as const;

/** 单张图片下载字节上限（512KB）。 */
export const MAX_CONTACT_IMAGE_BYTES = 512 * 1024;

/** 防解压炸弹：单张图片最大像素总数（4MP，等价 2000×2000；联系文字条图通常 < 50k 像素）。 */
export const MAX_CONTACT_IMAGE_PIXELS = 4_000_000;
export const MAX_CONTACT_IMAGE_DIMENSION = 4_096;

/** 内联 `<svg>` 转位图时的字节上限（128KB）。 */
export const MAX_INLINE_SVG_BYTES = 128 * 1024;

/** 单张图片下载超时（ms）。 */
export const CONTACT_IMAGE_DOWNLOAD_TIMEOUT_MS = 8_000;

/** M9：单家公司 OCR 阶段独立墙钟时间预算（ms）；超时仅跳过 OCR，不影响明文结果与已尝试标记。 */
export const CONTACT_IMAGE_OCR_STAGE_BUDGET_MS = 25_000;

/** M9：进入 OCR 前若联系人来源时钟剩余不足该值（ms），直接跳过 OCR 避免拖垮主时钟。 */
export const CONTACT_IMAGE_OCR_MIN_REMAINING_CLOCK_MS = 10_000;

/**
 * 同类联系方式明文跳过阈值：
 * - 邮箱阈值 = 1：企业联系页/Impressum 已有 ≥1 条合规明文邮箱时，不再触发邮箱类图片下载/OCR/验证，
 *   避免白耗抓取与外部邮箱验证配额；
 * - 电话阈值 = 1：已有 ≥1 条明文/tel: 电话时，不再触发电话类图片 OCR，避免引入高误识风险的待核号码。
 */
export const DEFAULT_PLAINTEXT_EMAIL_SKIP_THRESHOLD = 1 as const;
export const DEFAULT_PLAINTEXT_PHONE_SKIP_THRESHOLD = 1 as const;

/** 图片默认最大有效年限（年），可通过 `CONTACT_IMAGE_OCR_MAX_AGE_YEARS` 覆盖。 */
export const DEFAULT_CONTACT_IMAGE_MAX_AGE_YEARS = 3 as const;
export const MIN_CONTACT_IMAGE_MAX_AGE_YEARS = 1 as const;
export const MAX_CONTACT_IMAGE_MAX_AGE_YEARS = 20 as const;

export const ALLOWED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/x-ms-bmp',
  'image/tiff',
  'image/svg+xml',
]);

export function contactImageOcrEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CONTACT_IMAGE_OCR_ENABLED?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}


export function resolveContactImageMaxAgeYears(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CONTACT_IMAGE_OCR_MAX_AGE_YEARS?.trim();
  if (!raw || !/^\d+(?:\.\d+)?$/u.test(raw)) return DEFAULT_CONTACT_IMAGE_MAX_AGE_YEARS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_CONTACT_IMAGE_MAX_AGE_YEARS;
  if (parsed < MIN_CONTACT_IMAGE_MAX_AGE_YEARS || parsed > MAX_CONTACT_IMAGE_MAX_AGE_YEARS) {
    return DEFAULT_CONTACT_IMAGE_MAX_AGE_YEARS;
  }
  return parsed;
}

export type ImageFreshnessBasis =
  | 'last_modified'
  | 'url_year'
  | 'exif_metadata'
  | 'footer_copyright'
  | 'none';

export type ImageFreshnessStatus = 'fresh' | 'stale' | 'unknown';

export interface ImageFreshnessEvidence {
  readonly basis: ImageFreshnessBasis;
  /** 标准化 ISO 日期（`YYYY-MM-DD` / `YYYY-MM` / `YYYY`），无依据时为 null。 */
  readonly date: string | null;
  /** 用于比较的保守上界日期（UTC 毫秒）。 */
  readonly comparisonDateIso: string | null;
  readonly stale: boolean;
}

export interface ImageFreshnessEvaluation {
  readonly status: ImageFreshnessStatus;
  /** 丢弃或采纳时采用的最高优先级依据。 */
  readonly basis: ImageFreshnessBasis;
  readonly date: string | null;
  readonly maxAgeYears: number;
  /** 全部检出的可靠依据（按优先级 1→4 排序，便于审计）。 */
  readonly signals: readonly ImageFreshnessEvidence[];
}

export interface ImageOcrEvidenceFreshnessSignal {
  readonly basis: ImageFreshnessBasis;
  readonly date: string | null;
  readonly stale: boolean;
}

export interface ImageOcrEvidenceMetadata {
  readonly source: typeof CONTACT_IMAGE_OCR_SOURCE;
  readonly freshness: ImageFreshnessStatus;
  readonly freshness_date: string | null;
  readonly freshness_basis: ImageFreshnessBasis;
  readonly max_age_years?: number;
  readonly freshness_signals?: readonly ImageOcrEvidenceFreshnessSignal[];
  readonly image_url: string;
  readonly page_url: string;
  readonly trigger_reasons: readonly string[];
  /** M4：OCR 识别原文片段（个人邮箱在落库 `field_evidence` 时由持久化层加密后写入并标 `ocr_raw_encrypted: true`）。 */
  readonly ocr_raw?: string;
  readonly ocr_raw_encrypted?: boolean;
  readonly domain_relation?: 'exact' | 'subdomain';
  readonly review?: typeof CONTACT_IMAGE_OCR_REVIEW_STATUS;
  readonly reason?: typeof CONTACT_IMAGE_OCR_REVIEW_REASON;
  readonly country?: string;
  readonly phone_type?: string;
}

export interface AdmittedImageOcrEmail {
  readonly kind: 'email';
  readonly value: string;
  readonly pageUrl: string;
  readonly evidence: ImageOcrEvidenceMetadata;
}

export interface AdmittedImageOcrPhone {
  readonly kind: 'phone';
  readonly value: string;
  readonly pageUrl: string;
  readonly country: string | null;
  readonly phoneType: string | null;
  readonly evidence: ImageOcrEvidenceMetadata;
}

export type AdmittedImageOcrContact = AdmittedImageOcrEmail | AdmittedImageOcrPhone;

/** 检查一条 field_evidence 的 value 是否属于图片 OCR 联系方式待核证据（供下游读取/打标）。 */
export function isImageOcrPendingReviewEvidence(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.source === CONTACT_IMAGE_OCR_SOURCE &&
    rec.review === CONTACT_IMAGE_OCR_REVIEW_STATUS &&
    rec.reason === CONTACT_IMAGE_OCR_REVIEW_REASON
  );
}
