import { sanitizeEvidenceUrl } from '../../common/evidence-ref';
import type { LegalPageKind } from '../impressum/find-legal-pages';
import { MAX_RUN_EMAIL_PROBES_PER_COMPANY } from '../execution-envelope';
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
  type ImageOcrEmailVerificationRecord,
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
  readonly method?: 'third_party_api' | 'smtp_rcpt';
  readonly detail?: string;
  /** M3：命中 catch-all、供应商故障或无可用验证器时立即中止同组剩余变体，避免白花钱。 */
  readonly stopGroup?: boolean;
  /** M3：域名级 catch-all 标记，跳过同域名后续所有变体验证。 */
  readonly domainCatchAll?: boolean;
  /** M3：完整验证步骤记录（供入库时写验证事件账与 VALID 状态，防止后续重复付费）。 */
  readonly verificationRecord?: ImageOcrEmailVerificationRecord;
}

export type ContactImageEmailVerifier = (
  email: string,
  signal?: AbortSignal,
) => Promise<ContactImageEmailVerifyResult>;

export type ContactImageFetcher = (
  url: string,
  candidate: ContactImageCandidate,
  signal?: AbortSignal,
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
  imageOcrEmailsSkippedUnpersistable: number;
  imageOcrDomainCatchAllShortCircuits: number;
  imageOcrEmailsVerifiedValid: number;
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
  readonly verifyEmail?: ContactImageEmailVerifier;
  /** M3：在消耗付费验证前预判该邮箱下游是否会被丢弃（如页面未出现对应人名的个人邮箱）。 */
  readonly canPersistEmail?: (email: string, pageUrl: string) => boolean;
  readonly maxEmailVerifications?: number;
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
    imageOcrEmailsSkippedUnpersistable: 0,
    imageOcrDomainCatchAllShortCircuits: 0,
    imageOcrEmailsVerifiedValid: 0,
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

function ocrFilenameForCandidate(candidate: ContactImageCandidate): string {
  const hash = candidate.key.replace(/[^a-z0-9]/giu, '').slice(-12) || 'contact';
  return `contact-${hash}.png`;
}

/**
 * 官网联系图片 OCR 主编排：
 *  1) 逐页筛选候选图（每页 ≤ 3 张、每家公司总数 ≤ 5 张，同类明文满足阈值即跳过）；
 *  2) 单公司维度 URL 去重，确保每张图只请求一次；
 *  3) 校验安全下载 / SVG 白名单 / 解压炸弹 / 实际像素尺寸；
 *  4) 按 1→4 优先级评估时效，早于阈值直接丢弃（不浪费 OCR 算力）；
 *  5) 预处理后调用 Docling Tesseract OCR；
 *  6) 邮箱经严格易混字符纠偏（最多 4 个候选，不跨 TLD）+ 同主域/严格关联域过滤 + 预检可落库性
 *     + 既有邮箱验证（仅 VALID 入库，命中 catch-all 立即短路，受配额与熔断控制）；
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
  const maxImagesPerCompany = Math.max(
    1,
    Math.min(input.maxImagesPerCompany ?? MAX_CONTACT_IMAGES_PER_COMPANY, MAX_CONTACT_IMAGES_PER_COMPANY),
  );

  // 单公司内每张图只抓取并识别一次（跨首页/联系页/Impressum 复用的页脚图不重复请求）。
  const processedImageKeys = new Set<string>();
  const verifyCache = new Map<string, ContactImageEmailVerifyResult>();
  const catchAllDomains = new Set<string>();
  let verificationsUsed = 0;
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

      if (input.signal?.aborted) {
        diagnostics.imageOcrStageTimedOut = 1;
        break;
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

      if (input.signal?.aborted) {
        diagnostics.imageOcrStageTimedOut = 1;
        break;
      }

      const ocrText = cleanDoclingOcrOutput(rawOcr ?? '');
      if (!ocrText) {
        diagnostics.imageOcrOcrEmpty += 1;
        continue;
      }

      const sanitizedImageUrl = sanitizeContactOcrEvidenceUrl(candidate.imageUrl);
      const sanitizedPageUrl = sanitizeContactOcrEvidenceUrl(page.url);
      const baseEvidence: Omit<
        ImageOcrEvidenceMetadata,
        | 'ocr_raw'
        | 'ocr_raw_encrypted'
        | 'domain_corrected'
        | 'local_corrected'
        | 'verification_status'
        | 'verification_provider'
        | 'verification_method'
        | 'ocr_variant_index'
        | 'review'
        | 'reason'
        | 'country'
        | 'phone_type'
      > = {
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

      // 4) 邮箱防误识 + 现有验证器（仅 VALID 入库）
      if (needEmailOnPage) {
        const emailGroups = buildOcrEmailCandidateGroups(ocrText, input.companyDomain, {
          companyName: input.companyName,
        });
        for (const group of emailGroups) {
          if (input.signal?.aborted) {
            diagnostics.imageOcrStageTimedOut = 1;
            break;
          }
          if (!input.verifyEmail) {
            diagnostics.imageOcrEmailsRejected += 1;
            continue;
          }
          if (catchAllDomains.has(group.anchoredDomain)) {
            diagnostics.imageOcrDomainCatchAllShortCircuits += 1;
            diagnostics.imageOcrEmailsRejected += 1;
            continue;
          }

          let admittedForGroup = false;
          for (let variantIdx = 0; variantIdx < group.candidateEntries.length; variantIdx += 1) {
            if (input.signal?.aborted) {
              diagnostics.imageOcrStageTimedOut = 1;
              break;
            }
            const entry = group.candidateEntries[variantIdx]!;
            const candidateEmail = entry.email;
            if (seenAdmittedEmails.has(candidateEmail)) {
              admittedForGroup = true;
              break;
            }
            // M3：下游一定会丢弃的候选（如页面文本里找不到人名的个人邮箱）在验证前直接拦截，不白花钱
            if (input.canPersistEmail && !input.canPersistEmail(candidateEmail, page.url)) {
              diagnostics.imageOcrEmailsSkippedUnpersistable += 1;
              continue;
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
                verdict = await input.verifyEmail(candidateEmail, input.signal);
              } catch {
                verdict = {
                  status: 'RISKY',
                  providerKey: 'error',
                  detail: 'verify_failed',
                  stopGroup: true,
                };
              }
              verifyCache.set(candidateEmail, verdict);
            }
            if (verdict.status === 'VALID') {
              seenAdmittedEmails.add(candidateEmail);
              diagnostics.imageOcrEmailsVerifiedValid += 1;
              const verificationMethod: AdmittedImageOcrEmail['verificationMethod'] =
                verdict.method === 'smtp_rcpt' ? 'smtp_rcpt' : 'provider_reported';
              admittedEmails.push({
                kind: 'email',
                value: candidateEmail,
                pageUrl: page.url,
                verificationMethod,
                ...(verdict.verificationRecord ? { verificationRecord: verdict.verificationRecord } : {}),
                evidence: {
                  ...baseEvidence,
                  ocr_raw: group.rawMatch.rawText.slice(0, 160),
                  domain_corrected: entry.domainCorrected,
                  local_corrected: entry.localCorrected,
                  verification_status: 'VALID',
                  verification_provider: verdict.providerKey,
                  ...(verdict.method ? { verification_method: verdict.method } : {}),
                  ocr_variant_index: variantIdx,
                },
              });
              admittedForGroup = true;
              break;
            }
            // M3：同组遇到 catch-all / 域名级 RISKY / 供应商故障，立即停止剩余变体验证
            if (verdict.domainCatchAll) {
              catchAllDomains.add(group.anchoredDomain);
              diagnostics.imageOcrDomainCatchAllShortCircuits += 1;
              break;
            }
            if (verdict.stopGroup) {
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
          sourceContext: page.kind === 'impressum' ? 'impressum' : 'generic_page_text',
        });
        const rawPhoneSpans =
          ocrText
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
