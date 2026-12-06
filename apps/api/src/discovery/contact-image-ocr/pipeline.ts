import type { LegalPageKind } from '../impressum/find-legal-pages';
import { MAX_RUN_EMAIL_PROBES_PER_COMPANY } from '../execution-envelope';
import {
  CONTACT_IMAGE_OCR_REVIEW_REASON,
  CONTACT_IMAGE_OCR_REVIEW_STATUS,
  CONTACT_IMAGE_OCR_SOURCE,
  DEFAULT_PLAINTEXT_EMAIL_SKIP_THRESHOLD,
  DEFAULT_PLAINTEXT_PHONE_SKIP_THRESHOLD,
  MAX_CONTACT_IMAGES_PER_PAGE,
  resolveContactImageMaxAgeYears,
  type AdmittedImageOcrEmail,
  type AdmittedImageOcrPhone,
  type ImageOcrEvidenceMetadata,
} from './config';
import { buildOcrEmailCandidateGroups } from './email-candidates';
import { evaluateContactImageFreshness, extractFooterCopyrightYear } from './freshness';
import {
  decodeInlineDataImageUri,
  validateContactImageBytes,
  type ImageValidationOutcome,
} from './image-fetch';
import { extractAndValidateOcrPhones } from './phone-validate';
import {
  cleanDoclingOcrOutput,
  preprocessContactImageForOcr,
  type PreprocessContactImageOptions,
} from './preprocess';
import { selectContactImageCandidates, type ContactImageCandidate } from './trigger';

export interface ContactImageOcrPageInput {
  readonly url: string;
  readonly kind: LegalPageKind;
  readonly html: string;
  readonly existingEmailsCount: number;
  readonly existingPhonesCount: number;
}

export interface ContactImageEmailVerifyResult {
  readonly status: 'VALID' | 'RISKY' | 'INVALID' | 'BLOCKED';
  readonly providerKey: string;
  readonly detail?: string;
}

export type ContactImageEmailVerifier = (
  email: string,
) => Promise<ContactImageEmailVerifyResult>;

export type ContactImageFetcher = (
  url: string,
  candidate: ContactImageCandidate,
) => Promise<ImageValidationOutcome>;

export type ContactImageOcrRunner = (input: {
  readonly filename: string;
  readonly pngBytes: Buffer;
  readonly workspaceId?: string;
  readonly signal?: AbortSignal;
}) => Promise<string | null>;

export interface ContactImageOcrDiagnostics {
  imageOcrPagesScanned: number;
  imageOcrCandidatesSelected: number;
  imageOcrImagesFetched: number;
  imageOcrImagesRejectedFetch: number;
  imageOcrDroppedStale: number;
  imageOcrFreshnessUnknown: number;
  imageOcrOcrCalls: number;
  imageOcrOcrEmpty: number;
  imageOcrEmailVerifications: number;
  imageOcrEmailQuotaExhausted: number;
  imageOcrEmailsVerifiedValid: number;
  imageOcrEmailsRejected: number;
  imageOcrPhonesAdmitted: number;
  imageOcrPhonesRejected: number;
}

export interface RunContactImageOcrInput {
  readonly companyDomain: string;
  readonly companyName?: string;
  readonly country?: string | null;
  readonly workspaceId?: string;
  readonly pages: readonly ContactImageOcrPageInput[];
  readonly fetchImage: ContactImageFetcher;
  readonly ocrImage: ContactImageOcrRunner;
  readonly verifyEmail?: ContactImageEmailVerifier;
  readonly maxEmailVerifications?: number;
  readonly maxImagesPerPage?: number;
  readonly maxAgeYears?: number;
  readonly emailSkipThreshold?: number;
  readonly phoneSkipThreshold?: number;
  readonly preprocessOptions?: PreprocessContactImageOptions;
  readonly signal?: AbortSignal;
  readonly now?: Date;
}

export interface RunContactImageOcrResult {
  readonly emails: readonly AdmittedImageOcrEmail[];
  readonly phones: readonly AdmittedImageOcrPhone[];
  readonly diagnostics: ContactImageOcrDiagnostics;
}

const RAW_PHONE_LIKE_RE = /(?:\+|00)?\d[\d\s()\-./]{6,22}\d/gu;

function emptyDiagnostics(): ContactImageOcrDiagnostics {
  return {
    imageOcrPagesScanned: 0,
    imageOcrCandidatesSelected: 0,
    imageOcrImagesFetched: 0,
    imageOcrImagesRejectedFetch: 0,
    imageOcrDroppedStale: 0,
    imageOcrFreshnessUnknown: 0,
    imageOcrOcrCalls: 0,
    imageOcrOcrEmpty: 0,
    imageOcrEmailVerifications: 0,
    imageOcrEmailQuotaExhausted: 0,
    imageOcrEmailsVerifiedValid: 0,
    imageOcrEmailsRejected: 0,
    imageOcrPhonesAdmitted: 0,
    imageOcrPhonesRejected: 0,
  };
}

function sanitizeImageRefForEvidence(imageUrl: string): string {
  if (imageUrl.startsWith('inline:')) return imageUrl.slice(0, 128);
  try {
    const parsed = new URL(imageUrl);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString().slice(0, 512);
  } catch {
    return imageUrl.slice(0, 512);
  }
}

function ocrFilenameForCandidate(candidate: ContactImageCandidate): string {
  const hash = candidate.key.replace(/[^a-z0-9]/giu, '').slice(-12) || 'contact';
  return `contact-${hash}.png`;
}

/**
 * 官网联系图片 OCR 主编排：
 *  1) 逐页筛选候选图（每页 ≤ 3 张，同类明文满足阈值即跳过）；
 *  2) 单公司维度 URL 去重，确保每张图只请求一次；
 *  3) 校验安全下载 / 解压炸弹 / 实际像素尺寸；
 *  4) 按 1→4 优先级评估时效，早于阈值直接丢弃（不浪费 OCR 算力）；
 *  5) 预处理后调用 Docling Tesseract OCR；
 *  6) 邮箱经最多 4 个易混变体 + 同主域/关联域过滤 + 外部/现有邮箱验证（仅 `VALID` 入库，受现有配额限制）；
 *  7) 电话经 `libphonenumber-js/max` 按公司国别校验并标 `review: PENDING`、`reason: IMAGE_OCR`。
 */
export async function runContactImageOcrForPages(
  input: RunContactImageOcrInput,
): Promise<RunContactImageOcrResult> {
  const diagnostics = emptyDiagnostics();
  const admittedEmails: AdmittedImageOcrEmail[] = [];
  const admittedPhones: AdmittedImageOcrPhone[] = [];
  const seenAdmittedEmails = new Set<string>();
  const seenAdmittedPhones = new Set<string>();

  const maxAgeYears = input.maxAgeYears ?? resolveContactImageMaxAgeYears();
  const now = input.now ?? new Date();
  const maxEmailVerifications = Math.max(
    0,
    Math.min(input.maxEmailVerifications ?? MAX_RUN_EMAIL_PROBES_PER_COMPANY, MAX_RUN_EMAIL_PROBES_PER_COMPANY),
  );
  const emailSkipThreshold = input.emailSkipThreshold ?? DEFAULT_PLAINTEXT_EMAIL_SKIP_THRESHOLD;
  const phoneSkipThreshold = input.phoneSkipThreshold ?? DEFAULT_PLAINTEXT_PHONE_SKIP_THRESHOLD;
  const maxImagesPerPage = Math.min(
    input.maxImagesPerPage ?? MAX_CONTACT_IMAGES_PER_PAGE,
    MAX_CONTACT_IMAGES_PER_PAGE,
  );

  // 单公司内每张图只抓取并识别一次（跨首页/联系页/Impressum 复用的页脚图不重复请求）。
  const processedImageKeys = new Set<string>();
  const verifyCache = new Map<string, ContactImageEmailVerifyResult>();
  let verificationsUsed = 0;

  for (const page of input.pages) {
    if (input.signal?.aborted) break;
    if (!page.html) continue;

    diagnostics.imageOcrPagesScanned += 1;
    const candidates = selectContactImageCandidates(page.html, {
      pageUrl: page.url,
      pageKind: page.kind,
      companyDomain: input.companyDomain,
      existingEmailsCount: page.existingEmailsCount,
      existingPhonesCount: page.existingPhonesCount,
      emailSkipThreshold,
      phoneSkipThreshold,
      maxImagesPerPage,
    });
    if (candidates.length === 0) continue;

    diagnostics.imageOcrCandidatesSelected += candidates.length;
    const footerCopyrightYear = extractFooterCopyrightYear(page.html, now);
    const needEmailOnPage = page.existingEmailsCount < emailSkipThreshold;
    const needPhoneOnPage = page.existingPhonesCount < phoneSkipThreshold;

    for (const candidate of candidates) {
      if (input.signal?.aborted) break;
      if (processedImageKeys.has(candidate.key)) continue;
      processedImageKeys.add(candidate.key);

      // 1) 获取并校验图片字节
      let fetched: ImageValidationOutcome;
      if (candidate.kind === 'data_uri_img' && candidate.dataUri) {
        fetched = await decodeInlineDataImageUri(candidate.dataUri, {
          enforceContactDimensions: true,
          dimensionTriggeredOnly: candidate.dimensionTriggeredOnly,
        });
      } else if (candidate.kind === 'inline_svg_vector' && candidate.inlineSvgMarkup) {
        fetched = await validateContactImageBytes(
          Buffer.from(candidate.inlineSvgMarkup, 'utf8'),
          'image/svg+xml',
          {
            finalUrl: candidate.imageUrl,
            lastModified: null,
            enforceContactDimensions: true,
            dimensionTriggeredOnly: candidate.dimensionTriggeredOnly,
          },
        );
      } else {
        diagnostics.imageOcrImagesFetched += 1;
        fetched = await input.fetchImage(candidate.imageUrl, candidate);
      }

      if (!fetched.ok) {
        diagnostics.imageOcrImagesRejectedFetch += 1;
        continue;
      }

      const image = fetched.image;

      // 2) 时效判断（早于阈值直接丢弃，不送 OCR）
      const freshnessUrl =
        candidate.kind === 'http_img'
          ? (() => {
              try {
                return new URL(image.finalUrl).pathname.length > 1 ? image.finalUrl : candidate.imageUrl;
              } catch {
                return candidate.imageUrl;
              }
            })()
          : null;
      const freshness = await evaluateContactImageFreshness({
        imageUrl: freshnessUrl,
        lastModifiedHeader: image.lastModified,
        imageBytes: image.bytes,
        footerCopyrightYear,
        maxAgeYears,
        now,
      });
      if (freshness.status === 'stale') {
        diagnostics.imageOcrDroppedStale += 1;
        continue;
      }
      if (freshness.status === 'unknown') {
        diagnostics.imageOcrFreshnessUnknown += 1;
      }

      // 3) 预处理 + Docling Tesseract OCR
      let preprocessed: Awaited<ReturnType<typeof preprocessContactImageForOcr>>;
      try {
        preprocessed = await preprocessContactImageForOcr(
          image.bytes,
          image.format,
          input.preprocessOptions,
        );
      } catch {
        diagnostics.imageOcrImagesRejectedFetch += 1;
        continue;
      }

      diagnostics.imageOcrOcrCalls += 1;
      let rawOcr: string | null;
      try {
        rawOcr = await input.ocrImage({
          filename: ocrFilenameForCandidate(candidate),
          pngBytes: preprocessed.pngBytes,
          workspaceId: input.workspaceId,
          signal: input.signal,
        });
      } catch {
        rawOcr = null;
      }

      const ocrText = cleanDoclingOcrOutput(rawOcr ?? '');
      if (!ocrText) {
        diagnostics.imageOcrOcrEmpty += 1;
        continue;
      }

      const baseEvidence: Omit<ImageOcrEvidenceMetadata, 'verification_status' | 'verification_provider' | 'ocr_variant_index' | 'review' | 'reason' | 'country' | 'phone_type'> = {
        source: CONTACT_IMAGE_OCR_SOURCE,
        freshness: freshness.status,
        freshness_date: freshness.date,
        freshness_basis: freshness.basis,
        image_url: sanitizeImageRefForEvidence(candidate.imageUrl),
        page_url: page.url,
        trigger_reasons: [...candidate.reasons],
      };

      // 4) 邮箱防误识 + 现有验证器（仅 VALID 入库）
      if (needEmailOnPage) {
        const emailGroups = buildOcrEmailCandidateGroups(ocrText, input.companyDomain, {
          companyName: input.companyName,
        });
        for (const group of emailGroups) {
          if (!input.verifyEmail) {
            diagnostics.imageOcrEmailsRejected += 1;
            continue;
          }
          let admittedForGroup = false;
          for (let variantIdx = 0; variantIdx < group.candidates.length; variantIdx += 1) {
            if (input.signal?.aborted) break;
            const candidateEmail = group.candidates[variantIdx]!;
            if (seenAdmittedEmails.has(candidateEmail)) {
              admittedForGroup = true;
              break;
            }
            let verdict = verifyCache.get(candidateEmail);
            if (!verdict) {
              if (verificationsUsed >= maxEmailVerifications) {
                diagnostics.imageOcrEmailQuotaExhausted += 1;
                break;
              }
              verificationsUsed += 1;
              diagnostics.imageOcrEmailVerifications += 1;
              try {
                verdict = await input.verifyEmail(candidateEmail);
              } catch {
                verdict = { status: 'RISKY', providerKey: 'error', detail: 'verify_failed' };
              }
              verifyCache.set(candidateEmail, verdict);
            }
            if (verdict.status === 'VALID') {
              seenAdmittedEmails.add(candidateEmail);
              diagnostics.imageOcrEmailsVerifiedValid += 1;
              admittedEmails.push({
                kind: 'email',
                value: candidateEmail,
                pageUrl: page.url,
                evidence: {
                  ...baseEvidence,
                  verification_status: 'VALID',
                  verification_provider: verdict.providerKey,
                  ocr_variant_index: variantIdx,
                },
              });
              admittedForGroup = true;
              break;
            }
          }
          if (!admittedForGroup) {
            diagnostics.imageOcrEmailsRejected += 1;
          }
        }
      }

      // 5) 电话防误识（libphonenumber-js/max 按公司国别校验 + 标 image_ocr 与 PENDING/IMAGE_OCR）
      if (needPhoneOnPage) {
        const validPhones = extractAndValidateOcrPhones(ocrText, {
          country: input.country,
          companyName: input.companyName,
          companyDomain: input.companyDomain,
        });
        const rawPhoneSpans = ocrText
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, ' ')
          .match(RAW_PHONE_LIKE_RE) ?? [];
        if (rawPhoneSpans.length > validPhones.length) {
          diagnostics.imageOcrPhonesRejected += rawPhoneSpans.length - validPhones.length;
        }
        for (const phone of validPhones) {
          if (seenAdmittedPhones.has(phone.e164)) continue;
          seenAdmittedPhones.add(phone.e164);
          diagnostics.imageOcrPhonesAdmitted += 1;
          admittedPhones.push({
            kind: 'phone',
            value: phone.e164,
            pageUrl: page.url,
            country: phone.country,
            phoneType: phone.phoneType,
            evidence: {
              ...baseEvidence,
              review: CONTACT_IMAGE_OCR_REVIEW_STATUS,
              reason: CONTACT_IMAGE_OCR_REVIEW_REASON,
              country: phone.country,
              ...(phone.phoneType ? { phone_type: phone.phoneType } : {}),
            },
          });
        }
      }
    }
  }

  return {
    emails: admittedEmails,
    phones: admittedPhones,
    diagnostics,
  };
}
