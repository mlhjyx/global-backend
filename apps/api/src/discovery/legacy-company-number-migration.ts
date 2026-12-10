import type { Prisma } from '@prisma/client';
import { piiKeyConfigured } from '../compliance/pii-crypto';
import {
  isProvenCorporateSwitchboardChannel,
  isSafePlaintextCompanyChannel,
} from './company-channels';
import {
  classifyPhoneFactForRouting,
  hasPersonalOrMobilePhoneLabel,
  resolveCompanyPhoneCountryHint,
} from './company-channel-phone-guard';
import {
  computeCompanyContactNumberBlindKeyCandidates,
  upsertCompanyPublishedNumbers,
  type PublishedNumberWriteInput,
} from './company-contact-number';
import { classifyCompanyChannelUrlForBackfill } from './contact-channels-backfill';
import { safeNonSocialSourceUrl } from './contact-provenance';
import {
  extractCanonicalE164FromNumberChannel,
  isNumberChannelKind,
  isNumberPageLocation,
  isPhoneNumberBearingChannelValue,
  normalizeNumberSourceType,
  sanitizeRawLabel,
  SOURCE_TYPES_ALLOWING_NULL_URL,
  type NumberChannelKind,
  type NumberPageLocation,
  type NumberSourceType,
} from './number-attribution';
import { lockWorkspaceSuppressionPolicy } from './suppression-policy-lock';
import { canonicalizeSuppressionValue } from './suppression-value';

/**
 * N5 B1：存量明文公司渠道与旧属性 JSON 的按工作空间加密搬迁、核对与清理模块。
 *
 * 纪律：
 *  - 严格通过 `appDb.withWorkspace(workspaceId, ...)` 在 FORCE RLS 与 `lockWorkspaceSuppressionPolicy`
 *    + `canonical_company FOR UPDATE` 保护下执行；
 *  - 先加密写入 `company_contact_number`，同事务读回核验密文列非空且明文列为空，再删除对应旧明文行与旧属性键；
 *  - 已归属具名自然人的号码不重复新建公布行，直接移除冗余旧明文行；
 *  - 经证实的企业总机固话与非号码商业官方账号（如 `wa.me/message/CODE`、LinkedIn 公司页）完整保留；
 *  - 完全幂等：重复执行 `--apply` 不会产生额外写入或删除。
 */

export interface WorkspaceTransactionRunner {
  withWorkspace<T>(
    workspaceId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T>;
}

export interface MigrateWorkspaceLegacyCompanyNumbersOptions {
  readonly workspaceId: string;
  readonly dryRun?: boolean;
  readonly batchId?: string;
  readonly batchSize?: number;
  readonly companyIds?: readonly string[];
}

export interface LegacyCompanyNumberMigrationReport {
  readonly workspaceId: string;
  readonly dryRun: boolean;
  readonly batchId: string;
  readonly companiesScanned: number;
  readonly unsafePlaintextChannelsFound: number;
  readonly unsafeAttributeEntriesFound: number;
  readonly preservedSafeChannels: number;
  readonly skippedAlreadyPersonOwned: number;
  readonly skippedInvalid: number;
  readonly migratedToEncrypted: number;
  readonly verifiedEncryptedRows: number;
  readonly deletedPlaintextChannels: number;
  readonly scrubbedAttributeCompanies: number;
}

export interface LegacyCompanyNumberVerificationReport {
  readonly workspaceId: string;
  readonly ok: boolean;
  readonly companiesScanned: number;
  readonly unsafePlaintextChannelCount: number;
  readonly unsafeAttributeCompanyCount: number;
  readonly encryptedNumberCount: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function buildSafeSourceFields(args: {
  readonly rawSourceType?: string | null;
  readonly rawSourceUrl?: string | null;
  readonly companyDomain?: string | null;
}): { readonly sourceType: NumberSourceType; readonly sourceUrl?: string } {
  const safeUrl = safeNonSocialSourceUrl(args.rawSourceUrl);
  const candidateSourceType = normalizeNumberSourceType(args.rawSourceType ?? undefined);
  if (safeUrl) {
    return { sourceType: candidateSourceType, sourceUrl: safeUrl };
  }
  if (args.companyDomain) {
    const cleanHost = args.companyDomain
      .trim()
      .replace(/^https?:\/\//iu, '')
      .replace(/\/.*$/u, '');
    const domainUrl = safeNonSocialSourceUrl(cleanHost ? `https://${cleanHost}/` : undefined);
    if (domainUrl) {
      return { sourceType: candidateSourceType, sourceUrl: domainUrl };
    }
  }
  if (SOURCE_TYPES_ALLOWING_NULL_URL.has(candidateSourceType)) {
    return { sourceType: candidateSourceType };
  }
  return { sourceType: 'operator' };
}

function resolvePageLocation(raw: string | null | undefined): NumberPageLocation {
  if (raw && isNumberPageLocation(raw)) return raw;
  return 'body_text';
}

interface LegacyAttributeExtract {
  readonly channel: NumberChannelKind;
  readonly value: string;
  readonly sourceUrl?: string | null;
  readonly observedAt?: Date;
}

function inspectAndScrubLegacyAttributes(attributes: unknown): {
  readonly extracts: LegacyAttributeExtract[];
  readonly scrubbed: Record<string, unknown> | null;
  readonly changed: boolean;
} {
  const root = asRecord(attributes);
  if (!root) return { extracts: [], scrubbed: null, changed: false };

  const extracts: LegacyAttributeExtract[] = [];
  let changed = false;
  const nextRoot: Record<string, unknown> = { ...root };

  const filterSocialArray = (
    rawList: unknown,
    sourceUrl: string | null,
    observedAt?: Date,
  ): { readonly next: unknown; readonly mutated: boolean } => {
    if (!Array.isArray(rawList)) return { next: rawList, mutated: false };
    const kept: unknown[] = [];
    let mutated = false;
    for (const item of rawList) {
      if (typeof item !== 'string') {
        kept.push(item);
        continue;
      }
      const classified = classifyCompanyChannelUrlForBackfill(item);
      if (
        classified &&
        isNumberChannelKind(classified.channel) &&
        isPhoneNumberBearingChannelValue(classified.channel, classified.value)
      ) {
        const normalizedVal =
          classified.channel === 'whatsapp'
            ? (canonicalizeSuppressionValue('whatsapp', classified.value) ?? classified.value)
            : classified.value;
        extracts.push({
          channel: classified.channel,
          value: normalizedVal,
          sourceUrl,
          observedAt,
        });
        mutated = true;
        continue;
      }
      kept.push(item);
    }
    return { next: mutated ? kept : rawList, mutated };
  };

  const streaming = asRecord(root.streaming_extraction);
  if (streaming) {
    const nextStreaming: Record<string, unknown> = { ...streaming };
    let streamingChanged = false;
    const homepageUrl = typeof streaming.homepageUrl === 'string' ? streaming.homepageUrl : null;
    const observedMs =
      typeof streaming.extractedAt === 'string'
        ? Date.parse(streaming.extractedAt)
        : typeof streaming.profileObservedAt === 'string'
          ? Date.parse(streaming.profileObservedAt)
          : Number.NaN;
    const observedAt = Number.isFinite(observedMs) ? new Date(observedMs) : undefined;

    if (
      typeof streaming.publicWhatsapp === 'string' &&
      streaming.publicWhatsapp.trim() &&
      isPhoneNumberBearingChannelValue('whatsapp', streaming.publicWhatsapp)
    ) {
      const normalized =
        canonicalizeSuppressionValue('whatsapp', streaming.publicWhatsapp) ??
        streaming.publicWhatsapp.trim();
      extracts.push({
        channel: 'whatsapp',
        value: normalized,
        sourceUrl: homepageUrl,
        observedAt,
      });
      delete nextStreaming.publicWhatsapp;
      streamingChanged = true;
    }

    const socialFiltered = filterSocialArray(streaming.socialLinks, homepageUrl, observedAt);
    if (socialFiltered.mutated) {
      nextStreaming.socialLinks = socialFiltered.next;
      streamingChanged = true;
    }
    if (streamingChanged) {
      nextRoot.streaming_extraction = nextStreaming;
      changed = true;
    }
  }

  const websiteProfile = asRecord(root.website_profile);
  if (websiteProfile) {
    if (
      typeof websiteProfile.public_whatsapp === 'string' &&
      websiteProfile.public_whatsapp.trim() &&
      isPhoneNumberBearingChannelValue('whatsapp', websiteProfile.public_whatsapp)
    ) {
      const normalized =
        canonicalizeSuppressionValue('whatsapp', websiteProfile.public_whatsapp) ??
        websiteProfile.public_whatsapp.trim();
      extracts.push({
        channel: 'whatsapp',
        value: normalized,
        sourceUrl:
          typeof websiteProfile.source_url === 'string' ? websiteProfile.source_url : null,
      });
      const nextWp = { ...websiteProfile };
      delete nextWp.public_whatsapp;
      nextRoot.website_profile = nextWp;
      changed = true;
    }
  }

  const df = asRecord(root.digital_footprint);
  const org = df ? asRecord(df.structured_org) : null;
  if (df && org) {
    const filteredSameAs = filterSocialArray(org.same_as, null);
    if (filteredSameAs.mutated) {
      nextRoot.digital_footprint = {
        ...df,
        structured_org: {
          ...org,
          same_as: filteredSameAs.next,
        },
      };
      changed = true;
    }
  }

  const filteredSocial = filterSocialArray(root.social_links, null);
  if (filteredSocial.mutated) {
    nextRoot.social_links = filteredSocial.next;
    changed = true;
  }

  const filteredUnverified = filterSocialArray(root.unverified_social_links, null);
  if (filteredUnverified.mutated) {
    nextRoot.unverified_social_links = filteredUnverified.next;
    changed = true;
  }

  return { extracts, scrubbed: changed ? nextRoot : null, changed };
}

function buildPublishedInputForLegacyRow(args: {
  readonly channel: NumberChannelKind;
  readonly rawValue: string;
  readonly phoneExt?: string | null;
  readonly countryHint?: string | null;
  readonly labelStatus?: string | null;
  readonly rawLabel?: string | null;
  readonly pageLocation?: string | null;
  readonly sourceType?: string | null;
  readonly sourceUrl?: string | null;
  readonly companyDomain?: string | null;
  readonly firstSeenAt: Date;
  readonly lastSeenAt: Date;
  readonly batchId: string;
}): PublishedNumberWriteInput | null {
  const { sourceType, sourceUrl } = buildSafeSourceFields({
    rawSourceType: args.sourceType,
    rawSourceUrl: args.sourceUrl,
    companyDomain: args.companyDomain,
  });
  const cleanedLabel = sanitizeRawLabel(args.rawLabel);
  const labelStatus =
    args.labelStatus === 'explicit_label' && cleanedLabel
      ? ('explicit_label' as const)
      : args.labelStatus === 'icon_only'
        ? ('icon_only' as const)
        : ('no_label_on_page' as const);
  const pageLocation = resolvePageLocation(args.pageLocation);
  const firstSeenAt =
    args.firstSeenAt.getTime() <= args.lastSeenAt.getTime() ? args.firstSeenAt : args.lastSeenAt;
  const lastSeenAt = args.lastSeenAt;

  if (args.channel === 'phone') {
    const classified = classifyPhoneFactForRouting(args.rawValue, {
      countryHint: args.countryHint,
    });
    if (!classified.valid) return null;
    return {
      channel: 'phone',
      value: classified.e164,
      phoneType: classified.contactPhoneType,
      ...(args.phoneExt ? { phoneExt: args.phoneExt } : {}),
      attributionScope: 'UNVERIFIED',
      unassignedReason:
        classified.contactPhoneType === 'mobile' ? 'corporate_mobile' : 'unverified_landline',
      labelStatus,
      ...(labelStatus === 'explicit_label' && cleanedLabel ? { rawLabel: cleanedLabel } : {}),
      sourceType,
      ...(sourceUrl ? { sourceUrl } : {}),
      pageLocation,
      attributionMethod: 'whitelist_fallback_quarantine',
      credibilityTier: 'LOW',
      confidence: 35,
      ingestionBatchId: args.batchId,
      firstSeenAt,
      lastSeenAt,
    };
  }

  const value =
    args.channel === 'whatsapp'
      ? (canonicalizeSuppressionValue('whatsapp', args.rawValue) ?? args.rawValue.trim())
      : args.rawValue.trim();
  if (!value) return null;
  return {
    channel: args.channel,
    value,
    attributionScope: 'COMPANY_HOTLINE',
    unassignedReason: 'corporate_messaging_number',
    labelStatus,
    ...(labelStatus === 'explicit_label' && cleanedLabel ? { rawLabel: cleanedLabel } : {}),
    sourceType,
    ...(sourceUrl ? { sourceUrl } : {}),
    pageLocation,
    attributionMethod: 'whitelist_fallback_quarantine',
    credibilityTier: 'MEDIUM',
    confidence: 65,
    ingestionBatchId: args.batchId,
    firstSeenAt,
    lastSeenAt,
  };
}

/**
 * 按工作空间把不安全存量明文公司渠道（号码型 IM、私人直拨、手机号、无证明旧电话）
 * 与旧属性 JSON 里的号码型 IM 加密搬迁至 `company_contact_number`，核验密文后清理旧明文。
 */
export async function migrateWorkspaceLegacyCompanyNumbers(
  appDb: WorkspaceTransactionRunner,
  opts: MigrateWorkspaceLegacyCompanyNumbersOptions,
): Promise<LegacyCompanyNumberMigrationReport> {
  const dryRun = opts.dryRun !== false;
  const batchId = opts.batchId ?? `legacy-number-migration-${new Date().toISOString()}`;
  const batchSize = Math.max(1, Math.min(opts.batchSize ?? 100, 500));

  if (!dryRun && !piiKeyConfigured()) {
    throw new Error('PII_KEYRING_REQUIRED: cannot migrate legacy numbers without PII_KEYRING_JSON');
  }

  const targetCompanyIds = await appDb.withWorkspace(opts.workspaceId, async (tx) => {
    const companies = await tx.canonicalCompany.findMany({
      where: opts.companyIds?.length ? { id: { in: [...opts.companyIds] } } : undefined,
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return companies.map((c) => c.id);
  });

  let unsafePlaintextChannelsFound = 0;
  let unsafeAttributeEntriesFound = 0;
  let preservedSafeChannels = 0;
  let skippedAlreadyPersonOwned = 0;
  let skippedInvalid = 0;
  let migratedToEncrypted = 0;
  let verifiedEncryptedRows = 0;
  let deletedPlaintextChannels = 0;
  let scrubbedAttributeCompanies = 0;

  for (let offset = 0; offset < targetCompanyIds.length; offset += batchSize) {
    const chunk = targetCompanyIds.slice(offset, offset + batchSize);
    for (const companyId of chunk) {
      await appDb.withWorkspace(opts.workspaceId, async (tx) => {
        if (!dryRun) {
          await lockWorkspaceSuppressionPolicy(tx, opts.workspaceId);
          await tx.$queryRaw`
            SELECT id FROM public.canonical_company
            WHERE workspace_id = ${opts.workspaceId}::uuid AND id = ${companyId}::uuid
            FOR UPDATE
          `;
        }
        const company = await tx.canonicalCompany.findUnique({
          where: { id: companyId },
          select: {
            id: true,
            domain: true,
            country: true,
            attributes: true,
          },
        });
        if (!company) return;

        const [channels, personPoints] = await Promise.all([
          tx.companyContactChannel.findMany({
            where: { companyId },
            select: {
              id: true,
              channel: true,
              value: true,
              phoneType: true,
              phoneExt: true,
              status: true,
              sourceType: true,
              acquisitionMethod: true,
              sourceUrl: true,
              labelStatus: true,
              rawLabel: true,
              pageLocation: true,
              attributionMethod: true,
              firstSeenAt: true,
              lastSeenAt: true,
            },
          }),
          tx.contactPoint.findMany({
            where: {
              workspaceId: opts.workspaceId,
              type: { in: ['phone', 'whatsapp', 'wechat', 'telegram', 'line', 'zalo', 'viber', 'kakao'] },
              contact: { companyId },
            },
            select: {
              type: true,
              value: true,
              phoneType: true,
              phoneExt: true,
              rawLabel: true,
              pageLocation: true,
            },
          }),
        ]);

        const personPhoneE164s = new Set<string>();
        const personDirectOrMobileE164s = new Set<string>();
        const personChannelValues = new Set<string>();
        for (const pt of personPoints) {
          const e164 = extractCanonicalE164FromNumberChannel(pt.type, pt.value, company.country);
          if (e164) {
            personPhoneE164s.add(e164);
            if (
              pt.type !== 'phone' ||
              pt.phoneType === 'mobile' ||
              pt.phoneType === 'unknown' ||
              hasPersonalOrMobilePhoneLabel(pt.rawLabel ?? '') ||
              pt.pageLocation === 'person_card'
            ) {
              personDirectOrMobileE164s.add(e164);
            }
          }
          personChannelValues.add(`${pt.type}|${pt.value.trim().toLowerCase()}`);
        }

        const unsafeChannelIdsToDelete: string[] = [];
        const publishInputs: PublishedNumberWriteInput[] = [];
        const expectedBlindKeys = new Set<string>();
        const now = new Date();

        for (const row of channels) {
          const e164 =
            isNumberChannelKind(row.channel)
              ? extractCanonicalE164FromNumberChannel(row.channel, row.value, company.country)
              : null;
          const matchesDirectPersonal =
            e164 !== null &&
            (personDirectOrMobileE164s.has(e164) ||
              (personPhoneE164s.has(e164) && !isProvenCorporateSwitchboardChannel(row)));
          const safePlaintext =
            isSafePlaintextCompanyChannel(row, { countryHint: company.country }) &&
            !matchesDirectPersonal;

          if (safePlaintext) {
            preservedSafeChannels += 1;
            continue;
          }

          unsafePlaintextChannelsFound += 1;
          unsafeChannelIdsToDelete.push(row.id);

          if (row.status === 'INVALID' || !isNumberChannelKind(row.channel)) {
            continue;
          }

          const alreadyOwned =
            matchesDirectPersonal ||
            (e164 !== null && personPhoneE164s.has(e164)) ||
            personChannelValues.has(`${row.channel}|${row.value.trim().toLowerCase()}`);
          if (alreadyOwned) {
            skippedAlreadyPersonOwned += 1;
            continue;
          }

          const candidate = buildPublishedInputForLegacyRow({
            channel: row.channel,
            rawValue: row.value,
            phoneExt: row.phoneExt,
            countryHint: company.country,
            labelStatus: row.labelStatus,
            rawLabel: row.rawLabel,
            pageLocation: row.pageLocation,
            sourceType: row.sourceType,
            sourceUrl: row.sourceUrl,
            companyDomain: company.domain,
            firstSeenAt: row.firstSeenAt,
            lastSeenAt: row.lastSeenAt,
            batchId,
          });
          if (!candidate) {
            skippedInvalid += 1;
            continue;
          }
          const companyCountryHint =
            resolveCompanyPhoneCountryHint({ country: company.country, domain: company.domain }) ??
            company.country;
          publishInputs.push(candidate);
          if (!dryRun) {
            for (const key of computeCompanyContactNumberBlindKeyCandidates(opts.workspaceId, {
              channel: candidate.channel,
              value: candidate.value,
              phoneExt: candidate.phoneExt,
              countryHint: companyCountryHint,
            })) {
              expectedBlindKeys.add(key);
            }
          }
        }

        const attrScan = inspectAndScrubLegacyAttributes(company.attributes);
        for (const ext of attrScan.extracts) {
          unsafeAttributeEntriesFound += 1;
          const e164 = extractCanonicalE164FromNumberChannel(ext.channel, ext.value, company.country);
          const alreadyOwned =
            (e164 !== null && personPhoneE164s.has(e164)) ||
            personChannelValues.has(`${ext.channel}|${ext.value.trim().toLowerCase()}`);
          if (alreadyOwned) {
            skippedAlreadyPersonOwned += 1;
            continue;
          }
          const seenAt = ext.observedAt ?? now;
          const candidate = buildPublishedInputForLegacyRow({
            channel: ext.channel,
            rawValue: ext.value,
            countryHint: company.country,
            sourceType: 'homepage',
            sourceUrl: ext.sourceUrl,
            companyDomain: company.domain,
            firstSeenAt: seenAt,
            lastSeenAt: seenAt,
            batchId,
          });
          if (!candidate) {
            skippedInvalid += 1;
            continue;
          }
          const companyCountryHint =
            resolveCompanyPhoneCountryHint({ country: company.country, domain: company.domain }) ??
            company.country;
          publishInputs.push(candidate);
          if (!dryRun) {
            for (const key of computeCompanyContactNumberBlindKeyCandidates(opts.workspaceId, {
              channel: candidate.channel,
              value: candidate.value,
              phoneExt: candidate.phoneExt,
              countryHint: companyCountryHint,
            })) {
              expectedBlindKeys.add(key);
            }
          }
        }

        if (dryRun) {
          return;
        }

        if (publishInputs.length > 0) {
          const companyCountryHint =
            resolveCompanyPhoneCountryHint({ country: company.country, domain: company.domain }) ??
            company.country;
          const upsertRes = await upsertCompanyPublishedNumbers(tx, {
            workspaceId: opts.workspaceId,
            companyId,
            numbers: publishInputs,
            countryHint: companyCountryHint,
            ingestionBatchId: batchId,
            locksAlreadyHeld: true,
          });
          migratedToEncrypted += upsertRes.written + upsertRes.updated;
          skippedAlreadyPersonOwned += upsertRes.skippedOwnedByContact;

          // 仅在存在实际写入/已有行（未被公司级禁联跳过）时核对密文落盘
          const keys = [...expectedBlindKeys];
          if (keys.length > 0 && !upsertRes.suppressed) {
            const stored = await tx.companyContactNumber.findMany({
              where: {
                workspaceId: opts.workspaceId,
                companyId,
                numberBlindKey: { in: keys },
              },
              select: {
                numberBlindKey: true,
                isEncrypted: true,
                valueCiphertext: true,
                valuePlaintext: true,
              },
            });
            for (const s of stored) {
              if (!s.isEncrypted || !s.valueCiphertext || s.valuePlaintext !== null) {
                throw new Error(
                  `LEGACY_MIGRATION_ENCRYPTION_VERIFY_FAILED: company=${companyId} key=${s.numberBlindKey}`,
                );
              }
            }
            const expectedStoredMin =
              publishInputs.length - upsertRes.skippedOwnedByContact;
            if (expectedStoredMin > 0 && stored.length === 0) {
              throw new Error(
                `LEGACY_MIGRATION_READBACK_EMPTY: company=${companyId} expected=${expectedStoredMin}`,
              );
            }
            verifiedEncryptedRows += stored.length;
          }
        }

        if (unsafeChannelIdsToDelete.length > 0) {
          const deleted = await tx.companyContactChannel.deleteMany({
            where: {
              workspaceId: opts.workspaceId,
              companyId,
              id: { in: unsafeChannelIdsToDelete },
            },
          });
          deletedPlaintextChannels += deleted.count;
        }

        if (attrScan.changed && attrScan.scrubbed) {
          await tx.canonicalCompany.update({
            where: { id: companyId },
            data: { attributes: attrScan.scrubbed as Prisma.InputJsonValue },
          });
          scrubbedAttributeCompanies += 1;
        }
      });
    }
  }

  return {
    workspaceId: opts.workspaceId,
    dryRun,
    batchId,
    companiesScanned: targetCompanyIds.length,
    unsafePlaintextChannelsFound,
    unsafeAttributeEntriesFound,
    preservedSafeChannels,
    skippedAlreadyPersonOwned,
    skippedInvalid,
    migratedToEncrypted,
    verifiedEncryptedRows,
    deletedPlaintextChannels,
    scrubbedAttributeCompanies,
  };
}

/** 核对工作空间内是否仍残留不安全明文公司渠道或旧属性中的号码型 IM。 */
export async function verifyWorkspaceLegacyCompanyNumbers(
  appDb: WorkspaceTransactionRunner,
  opts: { readonly workspaceId: string; readonly companyIds?: readonly string[] },
): Promise<LegacyCompanyNumberVerificationReport> {
  const dryReport = await migrateWorkspaceLegacyCompanyNumbers(appDb, {
    workspaceId: opts.workspaceId,
    companyIds: opts.companyIds,
    dryRun: true,
  });
  const encryptedNumberCount = await appDb.withWorkspace(opts.workspaceId, async (tx) => {
    return tx.companyContactNumber.count({
      where: {
        isEncrypted: true,
        ...(opts.companyIds?.length ? { companyId: { in: [...opts.companyIds] } } : {}),
      },
    });
  });
  return {
    workspaceId: opts.workspaceId,
    ok:
      dryReport.unsafePlaintextChannelsFound === 0 &&
      dryReport.unsafeAttributeEntriesFound === 0,
    companiesScanned: dryReport.companiesScanned,
    unsafePlaintextChannelCount: dryReport.unsafePlaintextChannelsFound,
    unsafeAttributeCompanyCount: dryReport.unsafeAttributeEntriesFound,
    encryptedNumberCount,
  };
}
