import { sanitizeEvidenceUrl } from '../../common/evidence-ref';
import type { LegalPageKind } from '../impressum/find-legal-pages';
import { cleanEmail } from '../../acquisition/clean';
import { canonicalizeSuppressionValue } from '../suppression-value';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import {
  CONTACT_IMAGE_OCR_REVIEW_REASON,
  CONTACT_IMAGE_OCR_REVIEW_STATUS,
  CONTACT_IMAGE_OCR_SOURCE,
  DEFAULT_PLAINTEXT_EMAIL_SKIP_THRESHOLD,
  DEFAULT_PLAINTEXT_PHONE_SKIP_THRESHOLD,
  MAX_CONTACT_IMAGES_PER_COMPANY,
  MAX_CONTACT_IMAGES_PER_PAGE,
  resolveContactImageMaxAgeYears,
  type AdmittedImageOcrEmail,
  type AdmittedImageOcrPhone,
  type ImageOcrEvidenceMetadata,
} from './config';

import { evaluateContactImageFreshness, extractFooterCopyrightYear } from './freshness';
import {
  decodeInlineDataImageUri,
  validateContactImageBytes,
  type ImageValidationOutcome,
} from './image-fetch';
import { extractAndValidateOcrPhones } from './phone-validate';
import {
  preprocessContactImageForOcr,
  type PreprocessContactImageOptions,
} from './preprocess';
import { selectContactImageCandidates, type ContactImageCandidate } from './trigger';

export interface ContactImageOcrPageInput {
  readonly url: string;
  readonly kind: LegalPageKind;
  readonly html: string;
  readonly liveContactPage?: boolean;
  readonly existingEmailsCount: number;
  readonly existingPhonesCount: number;
}

export type ContactImageFetcher = (
  url: string,
  candidate: ContactImageCandidate,
  signal?: AbortSignal,
) => Promise<ImageValidationOutcome>;

export type ContactImageOcrRunner = (input: {
  readonly pngBytes: Buffer;
  readonly workspaceId?: string;
  readonly signal?: AbortSignal;
}) => Promise<{ emails: string[]; phones: string[] } | null>;

export interface ContactImageOcrDiagnostics {
  imageOcrPagesScanned: number;
  imageOcrCandidatesSelected: number;
  imageOcrImagesFetched: number;
  imageOcrImagesRejectedFetch: number;
  imageOcrDroppedStale: number;
  imageOcrFreshnessUnknown: number;
  imageOcrOcrCalls: number;
  imageOcrOcrEmpty: number;
  imageOcrEmailsAdmitted: number;
  imageOcrFailures: number;
  imageOcrEmailsRejected: number;
  imageOcrPhonesAdmitted: number;
  imageOcrPhonesRejected: number;
  imageOcrStageTimedOut: number;
}

export interface RunContactImageOcrInput {
  readonly companyDomain: string;
  readonly companyName?: string;
  readonly country?: string | null;
  readonly workspaceId?: string;
  readonly pages: readonly ContactImageOcrPageInput[];
  readonly fetchImage: ContactImageFetcher;
  readonly ocrImage: ContactImageOcrRunner;
  readonly maxImagesPerPage?: number;
  readonly maxImagesPerCompany?: number;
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
    imageOcrEmailsAdmitted: 0,
    imageOcrFailures: 0,
    imageOcrEmailsRejected: 0,
    imageOcrPhonesAdmitted: 0,
    imageOcrPhonesRejected: 0,
    imageOcrStageTimedOut: 0,
  };
}

/** M6：按仓内既有 `sanitizeEvidenceUrl` 规范对图片与页面 URL 脱敏（移除凭据、敏感查询参数与路径 PII）。 */
export function sanitizeContactOcrEvidenceUrl(rawUrl: string): string {
  if (!rawUrl) return 'redacted';
  if (rawUrl.startsWith('inline:')) return rawUrl.slice(0, 128);
  const sanitized = sanitizeEvidenceUrl(rawUrl);
  if (sanitized) return sanitized.slice(0, 512);
  try {
    return new URL(rawUrl).origin.slice(0, 512);
  } catch {
    return 'redacted';
  }
}

/**
 * 官网联系图片 OCR 主编排：
 *  1) 逐页筛选候选图（每页 ≤ 3 张、每家公司总数 ≤ 5 张，同类明文满足阈值即跳过）；
 *  2) 单公司维度 URL 去重，确保每张图只请求一次；
 *  3) 校验安全下载 / SVG 白名单 / 解压炸弹 / 实际像素尺寸；
 *  4) 按 1→4 优先级评估时效，实时联系页只记录图片年龄，其余页面保持时效限制；
 *  5) 预处理后调用 注入的 OCR 回调；
 *  6) 只接收原样、格式有效且同域或子域的邮箱，不纠错、不付费验证，标为待核；
 *  7) 电话经 `libphonenumber-js/max` 按公司国别校验（排除传真缩写与银行账号/IBAN/BLZ）并标 `review: PENDING`、`reason: IMAGE_OCR`。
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
  const domain = canonicalizeSuppressionValue('domain', input.companyDomain);
  const emailSkipThreshold = input.emailSkipThreshold ?? DEFAULT_PLAINTEXT_EMAIL_SKIP_THRESHOLD;
  const phoneSkipThreshold = input.phoneSkipThreshold ?? DEFAULT_PLAINTEXT_PHONE_SKIP_THRESHOLD;
  const maxImagesPerPage = Math.min(
    input.maxImagesPerPage ?? MAX_CONTACT_IMAGES_PER_PAGE,
    MAX_CONTACT_IMAGES_PER_PAGE,
  );
  const maxImagesPerCompany = Math.max(
    1,
    Math.min(input.maxImagesPerCompany ?? MAX_CONTACT_IMAGES_PER_COMPANY, MAX_CONTACT_IMAGES_PER_COMPANY),
  );

  // 单公司内每张图只抓取并识别一次（跨首页/联系页/Impressum 复用的页脚图不重复请求）。
  const processedImageKeys = new Set<string>();
  let companyImagesProcessed = 0;

  for (const page of input.pages) {
    if (input.signal?.aborted) {
      diagnostics.imageOcrStageTimedOut = 1;
      break;
    }
    if (companyImagesProcessed >= maxImagesPerCompany) break;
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
      if (input.signal?.aborted) {
        diagnostics.imageOcrStageTimedOut = 1;
        break;
      }
      if (companyImagesProcessed >= maxImagesPerCompany) break;
      if (processedImageKeys.has(candidate.key)) continue;
      processedImageKeys.add(candidate.key);
      companyImagesProcessed += 1;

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
        fetched = await input.fetchImage(candidate.imageUrl, candidate, input.signal);
      }

      if (input.signal?.aborted) {
        diagnostics.imageOcrStageTimedOut = 1;
        break;
      }
      if (!fetched.ok) {
        diagnostics.imageOcrImagesRejectedFetch += 1;
        continue;
      }

      const image = fetched.image;
      if (candidate.requireTextStrip && (image.height > 100 || image.width < image.height * 2.5)) {
        diagnostics.imageOcrImagesRejectedFetch += 1;
        continue;
      }

      // 2) 当前官网联系页仍在展示的静态图，生成时间不代表联系方式已失效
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
      if (freshness.status === 'stale' && !page.liveContactPage) {
        diagnostics.imageOcrDroppedStale += 1;
        continue;
      }
      if (freshness.status === 'unknown') {
        diagnostics.imageOcrFreshnessUnknown += 1;
      }

      // 3) 预处理 + 注入的 OCR 回调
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

      if (input.signal?.aborted) {
        diagnostics.imageOcrStageTimedOut = 1;
        break;
      }

      diagnostics.imageOcrOcrCalls += 1;
      let rawOcr: Awaited<ReturnType<ContactImageOcrRunner>>;
      try {
        rawOcr = await input.ocrImage({
          pngBytes: preprocessed.pngBytes,
          workspaceId: input.workspaceId,
          signal: input.signal,
        });
      } catch (error) {
        if (input.signal?.aborted && error === input.signal.reason) {
          diagnostics.imageOcrStageTimedOut = 1;
          break;
        }
        if (isExecutionControlError(error)) throw error;
        diagnostics.imageOcrFailures += 1;
        continue;
      }

      if (input.signal?.aborted) {
        diagnostics.imageOcrStageTimedOut = 1;
        break;
      }

      if (!rawOcr) {
        diagnostics.imageOcrFailures += 1;
        continue;
      }
      if (!rawOcr.emails.length && !rawOcr.phones.length) {
        diagnostics.imageOcrOcrEmpty += 1;
        continue;
      }

      const sanitizedImageUrl = sanitizeContactOcrEvidenceUrl(candidate.imageUrl);
      const sanitizedPageUrl = sanitizeContactOcrEvidenceUrl(page.url);
      const baseEvidence: ImageOcrEvidenceMetadata = {
        source: CONTACT_IMAGE_OCR_SOURCE,
        freshness: freshness.status,
        freshness_date: freshness.date,
        freshness_basis: freshness.basis,
        max_age_years: freshness.maxAgeYears,
        freshness_signals: freshness.signals.map((sig) => ({
          basis: sig.basis,
          date: sig.date,
          stale: sig.stale,
        })),
        image_url: sanitizedImageUrl,
        page_url: sanitizedPageUrl,
        trigger_reasons: [...candidate.reasons],
      };

      if (needEmailOnPage && domain) {
        for (const raw of rawOcr.emails) {
          const value = raw.trim().toLowerCase();
          const host = value.slice(value.lastIndexOf('@') + 1);
          if (cleanEmail(value)?.value !== value || value.indexOf('@') > 64 ||
              !/^[a-z0-9_%+-]+(?:\.[a-z0-9_%+-]+)*@/u.test(value) ||
              !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) ||
              (host !== domain && !host.endsWith('.' + domain))) {
            diagnostics.imageOcrEmailsRejected += 1;
            continue;
          }
          if (seenAdmittedEmails.has(value)) continue;
          seenAdmittedEmails.add(value);
          diagnostics.imageOcrEmailsAdmitted += 1;
          admittedEmails.push({
            kind: 'email', value, pageUrl: page.url,
            evidence: {
              ...baseEvidence, ocr_raw: raw, domain_relation: host === domain ? 'exact' : 'subdomain',
              review: CONTACT_IMAGE_OCR_REVIEW_STATUS, reason: CONTACT_IMAGE_OCR_REVIEW_REASON,
            },
          });
        }
      }

      // 5) 电话防误识（libphonenumber-js/max 按公司国别校验 + 标 image_ocr 与 PENDING/IMAGE_OCR）
      if (needPhoneOnPage) {
        const validPhones = rawOcr.phones.flatMap((number) =>
          /^[+0-9 ()./–-]+$/u.test(number) ? extractAndValidateOcrPhones(number, {
            country: input.country,
            companyName: input.companyName,
            companyDomain: input.companyDomain,
            sourceContext: page.kind === 'impressum' ? 'impressum' : 'generic_page_text',
            maxPhones: 1,
          }) : []);
        diagnostics.imageOcrPhonesRejected += rawOcr.phones.length - validPhones.length;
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
              ocr_raw: phone.rawMatch.slice(0, 64),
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
