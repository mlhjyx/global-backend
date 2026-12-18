import { Prisma } from '@prisma/client';
import { evaluationRegion } from '../evaluation/keys';
import { recordLegacySourceAttribution } from '../evaluation/discovery-source-attribution';
import { ApplicationFailure } from '@temporalio/activity';
import { currentRegistryFrameRecordIds } from '../registry/query';
import { companyIdentity } from './identity';
import { directoryCompanyIdentity } from './directory-company-identity';
import { resolveDirectoryCompanyCountry } from './directory-record-cleaner';
import { isProductDiscoveryRawRecord, resolveEvidenceLicense } from './evidence-license';
import { loadMaterializableCompanyState } from './company-suppression-gate';
import { lockWorkspaceSuppressionPolicy } from './suppression-policy-lock';
import { partitionGovernedRawRecords } from './raw-source-governance';
import {
  canonicalCompanyAttributesEqual, companyAttributeSourceTier, mergeCanonicalCompanyAttributes,
  sanitizeCanonicalCompanyAttributes, sanitizeStoredCompanyFieldEvidence,
} from './canonical-company-attributes';
import { touchCanonicalCompanyLastSeenAt } from './company-freshness';
import {
  upsertCompanyContactChannels,
  type CompanyChannelInput,
  type CompanyChannelSourceType,
} from './company-contact-channel';
import {
  upsertCompanyPublishedNumbers,
  type PublishedNumberWriteInput,
} from './company-contact-number';
import {
  computeCredibilityForScope,
  isNumberChannelKind,
  isPhoneNumberBearingChannelValue,
  normalizeNumberSourceType,
} from './number-attribution';
import { classifyCompanyChannelUrl } from './shared-contact-channel-extractor';

async function lockCompanyRawIdentity(
  transaction: Prisma.TransactionClient,
  workspaceId: string,
  rawRecordId: string,
): Promise<void> {
  // Prisma cannot deserialize PostgreSQL void; cast only the result, not the lock key.
  await transaction.$queryRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(
      ${`discovery-company-raw-identity:${workspaceId}:${rawRecordId}`}, 0
    ))::text AS locked`,
  );
}

function sourceTypeForRawProvider(providerKey: string): CompanyChannelSourceType | null {
  if (providerKey === 'directory') return 'directory';
  if (providerKey === 'trade_fair') return 'trade_fair';
  if (providerKey === 'channel_catalog') return 'channel_catalog';
  if (providerKey === 'ted' || providerKey === 'samgov') return 'tender';
  if (providerKey === 'openfda') return 'regulatory';
  if (providerKey === 'public_web' || providerKey === 'streaming_website') return 'homepage';
  return null;
}

function safeHttpsSourceUrlForChannel(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 2048 || !trimmed.startsWith('https://') || /\s/u.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function isPrismaUniqueCollision(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

export async function materializeRawCompanies(
  tx: Prisma.TransactionClient,
  args: { workspaceId: string; runId: string; rawRecordIds?: string[] },
): Promise<{ companies: number; suppressed: number; staleRegistryRecords?: number }> {
  // Canonical materialization participates in the same linearization
  // protocol as suppression creation and downstream PII commits. This
  // stage performs no network I/O, so the transaction-scoped lock covers
  // the authoritative suppression read and every canonical write.
  const policyLock = await lockWorkspaceSuppressionPolicy(tx, args.workspaceId);
  const candidates = await tx.rawSourceRecord.findMany({
    where: {
      runId: args.runId,
      ingestStatus: 'ACCEPTED',
      ingestVersion: 'raw-source/v2',
      ...(args.rawRecordIds ? { id: { in: args.rawRecordIds } } : {}),
    },
  });
  const restricted = candidates.length
    ? await tx.rawSourceGovernanceDisposition.findMany({
        where: {
          rawRecordId: { in: candidates.map((raw) => raw.id) },
          effect: 'RESTRICT_PROCESSING',
        },
        select: { rawRecordId: true },
      })
    : [];
  const { consumable: raws } = partitionGovernedRawRecords(
    candidates,
    new Set(restricted.map((row) => row.rawRecordId)),
  );
  // 首次建档确定名称，后续来源只补缺。同批按现有字段权威等级、来源和内容稳定排序。
  raws.sort((a, b) => {
    const tier = companyAttributeSourceTier(b.providerKey) - companyAttributeSourceTier(a.providerKey);
    if (tier) return tier;
    for (const key of ['providerKey', 'externalId', 'payloadHash', 'ingestKey', 'id'] as const) {
      const left = a[key] ?? '';
      const right = b[key] ?? '';
      if (left !== right) return left < right ? -1 : 1;
    }
    return 0;
  });
  const suppressions = await tx.suppressionRecord.findMany({
    where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
  });
  const linkedCompanies = new Set<string>();
  const createdCompanies = new Set<string>();
  const changedCompanies = new Set<string>();
  let suppressed = 0;
  let staleRegistryRecords = 0;
  const currentFrameIds = await currentRegistryFrameRecordIds(tx, raws);
  for (const raw of raws) {
    if (!isProductDiscoveryRawRecord(raw)) continue;
    const rec = raw.payload as unknown as {
      name?: string;
      domain?: string;
      country?: string;
      region?: string;
      industry?: string;
      employeeCount?: number;
      revenueUsd?: number;
      attributes?: Record<string, unknown>;
      identifier?: { scheme: string; value: string }; // §8.4 provider 标识（税号/注册号）
      license?: string; // §8.5 记录声明许可（绿事实源署名义务，如 TED CC BY 4.0）
    };
    if (!rec.name) continue;
    const sourceDirectory =
      typeof rec.attributes?.source_directory === 'string'
        ? rec.attributes.source_directory
        : undefined;
    const resolvedCountry =
      rec.country ??
      (raw.providerKey === 'directory'
        ? resolveDirectoryCompanyCountry({
            sourceDirectoryDomain: sourceDirectory,
            pageUrl: raw.sourceUrl,
          })
        : undefined);
    await lockCompanyRawIdentity(tx, args.workspaceId, raw.id);
    const existingLink = await tx.identityLink.findFirst({
      where: {
        workspaceId: args.workspaceId,
        canonicalType: 'company',
        rawRecordId: raw.id,
      },
      select: { id: true, canonicalId: true },
    });
    const subject = { name: rec.name, domain: rec.domain, country: resolvedCountry, identifier: rec.identifier };
    let identity = companyIdentity(subject);
    if (existingLink) {
      // Replay must follow the original binding even after new evidence arrives.
      const linked = await tx.canonicalCompany.findFirst({
        where: { workspaceId: args.workspaceId, id: existingLink.canonicalId },
        select: { dedupeKey: true },
      });
      if (linked) identity = { ...identity, dedupeKey: linked.dedupeKey };
    } else if (raw.providerKey === 'registry_frame' && !currentFrameIds.has(raw.id)) {
      staleRegistryRecords += 1;
      continue;
    } else if (raw.providerKey === 'directory' || identity.matchRule !== 'identifier_exact' ||
        identity.dedupeKey.startsWith('id:registry-id:')) {
      identity = await directoryCompanyIdentity(
        tx, args.workspaceId, { ...subject, attributes: rec.attributes }, raw.providerKey === 'directory',
      );
    }
    const materialization = await loadMaterializableCompanyState(
      tx,
      args.workspaceId,
      identity.dedupeKey,
      { name: rec.name, domain: rec.domain },
      { knownSuppressions: suppressions, policyLock },
    );
    if (!materialization.allowed) {
      suppressed += 1;
      continue;
    }

    const prior = materialization.prior;
    // Suppression admission remains first; a linked Raw observation then
    // wins before stale contribution bytes are merged into Canonical.
    if (existingLink) {
      if (prior && existingLink.canonicalId === prior.id) continue;
      throw ApplicationFailure.nonRetryable(
        'DOMAIN_ACK_DISCOVERY_COMPANY_IDENTITY_CONFLICT',
        'DOMAIN_ACK_DISCOVERY_COMPANY_IDENTITY_CONFLICT',
      );
    }

    const currentAttributes = sanitizeCanonicalCompanyAttributes(
      rec.attributes,
    );
    const canonicalAttributes = mergeCanonicalCompanyAttributes(
      prior?.attributes,
      currentAttributes,
      { sourceKey: raw.providerKey },
    );
    const attributesChanged = prior
      ? materialization.attributesRequireRepair ||
        !canonicalCompanyAttributesEqual(
          canonicalAttributes,
          prior.attributes,
        )
      : true;
    const observedAt = raw.fetchedAt ?? raw.createdAt ?? new Date();
    // 更新已有非空值前，要求同一来源确实提供过当前值，且新证据更晚。不同来源仍只补缺。
    const changes = [
      ['region', prior?.region, rec.region],
      ['industry', prior?.industry, rec.industry],
      ['employee_count', prior?.employeeCount, rec.employeeCount],
    ] as const;
    const conflicts = changes.filter(([field, current, next]) =>
      current != null && next != null && current !== next && sanitizeStoredCompanyFieldEvidence(field, next) !== undefined);
    const latest = prior && conflicts.length ? await tx.fieldEvidence.findMany({
      where: { workspaceId: args.workspaceId, entityType: 'company', entityId: prior.id,
        field: { in: conflicts.map(([field]) => field) } },
      orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }], distinct: ['field'],
      select: { field: true, providerKey: true, value: true, fetchedAt: true },
    }) : [];
    const canRefresh = (field: string) => conflicts.some(([key, current]) => key === field &&
      latest.some(e => e.field === key && e.value === current && e.providerKey === raw.providerKey &&
        e.fetchedAt < observedAt));
    const regionChanged = Boolean(prior && typeof rec.region === 'string' &&
      (!prior.region || canRefresh('region')));
    const domainBackfilled = (raw.providerKey === 'directory' || identity.dedupeKey.startsWith('directory:')) &&
      prior && !prior.domain && rec.domain;
    // Normalize the reporting field only. Keep raw evidence and previous identity bindings intact.
    const storedCountry = typeof resolvedCountry === 'string' && resolvedCountry.trim()
      ? evaluationRegion(resolvedCountry) : null;
    const countryBackfilled = Boolean(
      prior && !prior.country && storedCountry !== null,
    );
    const industryBackfilled = Boolean(
      prior && (!prior.industry || canRefresh('industry')) && typeof rec.industry === 'string',
    );
    const employeeCountBackfilled = Boolean(
      prior && (prior.employeeCount == null || canRefresh('employee_count')) && typeof rec.employeeCount === 'number',
    );
    const revenueUsdBackfilled = Boolean(
      prior && prior.revenueUsd == null && typeof rec.revenueUsd === 'number',
    );
    const canonicalChanged =
      !prior ||
      attributesChanged ||
      regionChanged ||
      domainBackfilled ||
      countryBackfilled ||
      industryBackfilled ||
      employeeCountBackfilled ||
      revenueUsdBackfilled;
    const canonical = canonicalChanged
      ? await tx.canonicalCompany.upsert({
          where: {
            workspaceId_dedupeKey: {
              workspaceId: args.workspaceId,
              dedupeKey: identity.dedupeKey,
            },
          },
          update: {
            // 后到的源只补缺，不覆盖已有值（冲突留在 field_evidence 里可见）
            ...(domainBackfilled ? { domain: { set: rec.domain } } : {}),
            ...(countryBackfilled ? { country: { set: storedCountry } } : {}),
            ...(industryBackfilled ? { industry: { set: rec.industry } } : {}),
            ...(employeeCountBackfilled ? { employeeCount: { set: rec.employeeCount } } : {}),
            ...(revenueUsdBackfilled ? { revenueUsd: { set: rec.revenueUsd } } : {}),
            ...(regionChanged ? { region: { set: rec.region } } : {}),
            ...(attributesChanged
              ? {
                  attributes:
                    canonicalAttributes as Prisma.InputJsonValue,
                }
              : {}),
            version: { increment: 1 },
          },
          create: {
            workspaceId: args.workspaceId,
            name: rec.name,
            domain: rec.domain ?? null,
            country: storedCountry,
            region: rec.region ?? null,
            industry: rec.industry ?? null,
            employeeCount: rec.employeeCount ?? null,
            revenueUsd: rec.revenueUsd ?? null,
            attributes: canonicalAttributes as Prisma.InputJsonValue,
            status: 'NEW',
            dedupeKey: identity.dedupeKey,
            lastSeenAt: observedAt,
          },
        })
      : { id: prior!.id };
    if (prior) {
      // 公司被新 run 重新观察到时，无论属性是否变化，均单调推进 last_seen_at（不回退）。
      await touchCanonicalCompanyLastSeenAt(tx, {
        workspaceId: args.workspaceId,
        companyId: canonical.id,
        seenAt: observedAt,
      });
    }

    // PR-2 + N5 B6：物化晋升时只投影**本次 raw 观察自带的** `currentAttributes.social_links` 与
    // `currentAttributes.unverified_social_links`（绝不遍历合并后的历史属性），且仅限已知 provider 映射；
    // 未知 provider 返回 null 并跳过投影，绝不伪造 source_type='directory' 或串写历史链接的来源 URL。
    const rawVerifiedSocials = Array.isArray(currentAttributes.social_links)
      ? currentAttributes.social_links.filter((u): u is string => typeof u === 'string')
      : [];
    const rawUnverifiedSocials = Array.isArray(currentAttributes.unverified_social_links)
      ? currentAttributes.unverified_social_links.filter((u): u is string => typeof u === 'string')
      : [];
    const channelSourceType = sourceTypeForRawProvider(raw.providerKey);
    const socialChannelDelegate = (tx as { companyContactChannel?: { upsert?: unknown } })
      .companyContactChannel;
    if (
      channelSourceType !== null &&
      (rawVerifiedSocials.length > 0 || rawUnverifiedSocials.length > 0) &&
      typeof socialChannelDelegate?.upsert === 'function'
    ) {
      const isOwnWebsiteProvider =
        raw.providerKey === 'public_web' || raw.providerKey === 'streaming_website';
      const channelSourceUrl = safeHttpsSourceUrlForChannel(raw.sourceUrl);
      const socialInputs: CompanyChannelInput[] = [];
      const publishedSocialNumbers: PublishedNumberWriteInput[] = [];
      const seenKeys = new Set<string>();
      const attrMethod = isOwnWebsiteProvider ? 'dom_explicit_label' : 'structured_source_api';
      const pageLoc = isOwnWebsiteProvider ? 'body_text' : 'structured_api_field';
      const swCred = computeCredibilityForScope({
        scope: 'COMPANY_SWITCHBOARD',
        attributionMethod: attrMethod,
        pageLocation: pageLoc,
      });
      const hotCred = computeCredibilityForScope({
        scope: 'COMPANY_HOTLINE',
        attributionMethod: attrMethod,
        pageLocation: pageLoc,
      });
      const pushSocial = (rawUrl: string, allowVerifiedForAmbiguous: boolean) => {
        const classified = classifyCompanyChannelUrl(rawUrl, { countryHint: resolvedCountry });
        if (!classified) return;
        const k = `${classified.channel}:${classified.channel === 'youtube' ? classified.value : classified.value.toLowerCase()}`;
        if (seenKeys.has(k)) return;
        seenKeys.add(k);
        if (
          isNumberChannelKind(classified.channel) &&
          isPhoneNumberBearingChannelValue(classified.channel, classified.value)
        ) {
          if (channelSourceUrl) {
            publishedSocialNumbers.push({
              channel: classified.channel,
              value: classified.value,
              attributionScope: allowVerifiedForAmbiguous ? 'COMPANY_HOTLINE' : 'UNVERIFIED',
              unassignedReason: allowVerifiedForAmbiguous
                ? 'corporate_messaging_number'
                : 'unlabelled_body_channel',
              labelStatus: 'icon_only',
              pageLocation: pageLoc,
              sourceType: normalizeNumberSourceType(channelSourceType),
              sourceUrl: channelSourceUrl,
              attributionMethod: attrMethod,
              credibilityTier: allowVerifiedForAmbiguous ? hotCred.credibilityTier : 'LOW',
              confidence: allowVerifiedForAmbiguous ? hotCred.confidence : 40,
            });
          }
          return;
        }
        if (isNumberChannelKind(classified.channel) && !channelSourceUrl) return;
        // M3（D3=A）：模糊主体平台（IG / TikTok / X / Telegram / VK）按来源定 subject_verified，
        // 不是官网自有来源一律 false，绝不因名录 parse_source='json_ld' 进了 social_links 就误标 true。
        const subjectVerified =
          allowVerifiedForAmbiguous && (!classified.ambiguousSubject || isOwnWebsiteProvider);
        socialInputs.push({
          channel: classified.channel,
          value: classified.value,
          subjectVerified,
          sourceType: channelSourceType,
          ...(channelSourceUrl ? { sourceUrl: channelSourceUrl } : {}),
          ...(isNumberChannelKind(classified.channel)
            ? {
                labelStatus: 'icon_only' as const,
                pageLocation: pageLoc,
                attributionMethod: attrMethod,
                credibilityTier: swCred.credibilityTier,
                confidence: swCred.confidence,
              }
            : {}),
          verificationMethod: 'provider_reported',
        });
      };
      for (const u of rawVerifiedSocials) pushSocial(u, true);
      for (const u of rawUnverifiedSocials) pushSocial(u, false);
      if (socialInputs.length > 0) {
        const hasSavepoint = typeof tx.$executeRaw === 'function';
        if (hasSavepoint) {
          await tx.$executeRaw(Prisma.sql`SAVEPOINT materialize_raw_social_channels`);
        }
        try {
          await upsertCompanyContactChannels(tx, {
            workspaceId: args.workspaceId,
            companyId: canonical.id,
            channels: socialInputs,
            countryHint: resolvedCountry,
            sourcePath: `materialize_raw_companies:${raw.providerKey}`,
            seenAt: observedAt,
          });
          if (hasSavepoint) {
            await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT materialize_raw_social_channels`);
          }
        } catch (err) {
          if (hasSavepoint) {
            await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT materialize_raw_social_channels`);
            await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT materialize_raw_social_channels`);
          }
          console.warn(
            '[materialize-raw-companies] social channel projection skipped after error',
            JSON.stringify({
              companyId: canonical.id,
              providerKey: raw.providerKey,
              channelCount: socialInputs.length,
              errorName: err instanceof Error ? err.name : 'unknown',
            }),
          );
        }
      }
      if (publishedSocialNumbers.length > 0) {
        const hasSavepoint = typeof tx.$executeRaw === 'function';
        if (hasSavepoint) {
          await tx.$executeRaw(Prisma.sql`SAVEPOINT materialize_raw_published_numbers`);
        }
        try {
          await upsertCompanyPublishedNumbers(tx, {
            workspaceId: args.workspaceId,
            companyId: canonical.id,
            numbers: publishedSocialNumbers.slice(0, 64),
            seenAt: observedAt,
            locksAlreadyHeld: true,
            audit: {
              actorId: 'system:materialize_raw_companies',
              actorKind: 'system',
              purpose: 'run_contact_materialization',
            },
          });
          if (hasSavepoint) {
            await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT materialize_raw_published_numbers`);
          }
        } catch (err) {
          if (hasSavepoint) {
            await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT materialize_raw_published_numbers`);
            await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT materialize_raw_published_numbers`);
          }
          console.warn(
            '[materialize-raw-companies] published number projection skipped after error',
            JSON.stringify({
              companyId: canonical.id,
              providerKey: raw.providerKey,
              numberCount: publishedSocialNumbers.length,
              errorName: err instanceof Error ? err.name : 'unknown',
            }),
          );
        }
      }
    }
    if (canonicalChanged) changedCompanies.add(canonical.id);
    linkedCompanies.add(canonical.id);
    if (!prior) createdCompanies.add(canonical.id);

    try {
      await tx.identityLink.create({
        data: {
          workspaceId: args.workspaceId,
          canonicalType: 'company',
          canonicalId: canonical.id,
          rawRecordId: raw.id,
          matchRule: identity.matchRule,
          confidence: identity.matchRule === 'name_country' ? 0.8 : 1, // §8.4：identifier_exact 同 domain_exact=1
        },
      });
    } catch (error) {
      if (!isPrismaUniqueCollision(error)) throw error;
      // Every compliant company writer shares the advisory lock above.
      // A post-read P2002 therefore proves a non-compliant or conflicting
      // writer, and the aborted transaction must not attempt a readback.
      throw ApplicationFailure.nonRetryable(
        'DOMAIN_ACK_DISCOVERY_COMPANY_IDENTITY_CONFLICT',
        'DOMAIN_ACK_DISCOVERY_COMPANY_IDENTITY_CONFLICT',
      );
    }
    // 字段级 Evidence：该 raw 记录贡献的每个非空字段留痕
    const fields: [string, unknown][] = [
      ['name', rec.name],
      ['domain', rec.domain],
      ['country', resolvedCountry],
      ['region', rec.region],
      ['industry', rec.industry],
      ['employee_count', rec.employeeCount],
      ['revenue_usd', rec.revenueUsd],
      ['attributes', currentAttributes],
    ];
    if (raw.providerKey === 'directory') {
      fields.push(['directory_website_status', rec.domain ? 'listed' : 'missing']);
    }
    for (const [field, value] of fields) {
      if (value == null) continue;
      const governedValue = sanitizeStoredCompanyFieldEvidence(field, value);
      if (governedValue === undefined) continue;
      await tx.fieldEvidence.create({
        data: {
          workspaceId: args.workspaceId,
          entityType: 'company',
          entityId: canonical.id,
          field,
          value: governedValue as Prisma.InputJsonValue,
          providerKey: raw.providerKey,
          rawRecordId: raw.id,
          fetchedAt: observedAt,
          license: resolveEvidenceLicense(rec.license, raw.providerKey), // §8.5：记录声明许可优先（TED CC BY 4.0），否则回退不变
          allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
        },
      });
    }
  }
  await recordLegacySourceAttribution(tx, args, [...linkedCompanies], [...createdCompanies]);
  return { companies: changedCompanies.size, suppressed, ...(staleRegistryRecords ? { staleRegistryRecords } : {}) };
}
