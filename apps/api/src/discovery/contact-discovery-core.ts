import { representativeLeadWhere } from '../lead/lead-query-hygiene';
import { observationDomain, recordAcquisitionDeadline, withAcquisitionTarget } from "../runtime/acquisition-call-observation";
import { ContactSourceClock } from '../execution-limits/contact-source-clock';
import { isActivityCancelledError } from '../temporal/activity-heartbeat';
import {
  L2_CONTACT_SOURCE_MODEL_TIMEOUT_MS,
  L2_CONTACT_SOURCE_MODEL_WALL_MS,
  L2_CONTACT_SOURCE_TIMEOUT_MS,
  L2_CONTACT_SOURCE_WALL_MS,
} from '../execution-limits/execution-envelope';
import { appendRunEvent } from './run2/run-events';
import { touchCanonicalCompanyLastCheckedAt } from './company-freshness';
import {
  COMPANY_IMAGE_OCR_EVIDENCE_FIELD,
  CONTACT_IMAGE_OCR_EMAIL_VERIFY_TIMEOUT_MS,
  contactImageOcrEnabled,
  MAX_OCR_EMAIL_VERIFICATION_CALLS_PER_ADDRESS,
  type ImageOcrEmailVerificationRecord,
  type ImageOcrEmailVerificationStepRecord,
} from './contact-image-ocr/config';
import type { ContactImageEmailVerifier } from './contact-image-ocr/pipeline';
import {
  evaluateEmailGate,
  resolveEmailVerificationPolicy,
} from './compliance/email-verification-gate';
import { checkProviderGates } from '../enrichment/provider-gates';
import {
  gateConfiguredCatchAllResolver,
  resolveConfiguredVerificationProviders,
} from '../enrichment/verification/provider-pool';
import { scoreEmailPoint } from '../enrichment/verification/verification-policy';
import {
  eventVerdictFromProviderResult,
  runVerificationWaterfall,
} from '../enrichment/verification/verification-waterfall';
import type { EmailVerificationProvider } from '../enrichment/verification/email-verification-provider';
import {
  applyCircuitOutcome,
  CIRCUIT_QUOTA_OPEN_MS,
  circuitAllowsCall,
  PrismaCircuitBreakerStore,
  type CircuitBreakerStore,
} from '../enrichment/waterfall/circuit-breaker';
import {
  directoryContactRecords,
  directoryLegacyMailboxEnabled,
} from './directory-mailbox-evidence';
import { isRecruitmentMailbox, isBusinessRoleMailbox } from './contact-classifier';
import { listContactEvidencePages } from './contact-page-cache';
import { companyRegistration, inactiveRegisteredCompany } from './streaming/qualification-evidence';
import { companyEmailDomain, inferWebsiteMailbox, websiteDomainHasMx } from './providers/website-mailbox';
import { foldRoleText } from './providers/social-role-lexicon';
import { isPlaceholderContact } from './providers/contact-quality-filter';
import { personNameParts } from '../enrichment/finders/email-enrichment-provider';
import { isCompanyWebsitePageUrl } from './impressum/find-legal-pages';
import {
  blockSignalToPassiveReResolveTrigger,
  collectVerifiedWebOrigins,
  ensureCompanyWebOriginViaBroker,
  readCompanyWebOrigins,
  reResolveCompanyWebOriginViaBroker,
  type CompanyWebOriginsAttribute,
  type PassiveReResolveTrigger,
} from './web-origin';
import { SourceDomainHealthTracker } from './source-domain-health';
import { isCrawlRateLimitDeferredError } from '../execution-limits/crawl-rate-limit-fence';
import { ToolPolicyDenied } from '../tools/tool-policy-denied';
import { Prisma, type CanonicalCompany } from '@prisma/client';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { classifyContactBuyingRole } from '../enrichment/buying-committee';
import { DiscoveryProviderRegistry } from './provider.registry';
import {
  platformContactProjectionEnabled,
  projectPlatformContactsForCompany,
} from './platform-contact-projection';
import { ContactWrites } from './contact-write-delta';
import { readProductIntent } from './product-intent';
import { readSelectionMarker } from '../company/offering-selection';
import {
  isExploratoryOfferingRecord, normalizeCaseFoldOfferingName, offeringCoreDigest, readFrozenProductScope,
} from '../icp/product-selection-scope';
import { persistDiscoveredContacts } from './contact-persist';
import {
  extractSharedStaffNumbersFromPublishedInputs,
  upsertCompanyPublishedNumbers,
  type PublishedNumberWriteInput,
} from './company-contact-number';
import {
  canonicalizeNumberValueForKey,
  equivalentE164PhoneValues,
  extractCanonicalE164FromNumberChannel,
  isNumberChannelKind,
  isPhoneNumberBearingChannelValue,
} from './number-attribution';
import { loadEmailDerivedNamePendingContactIds } from './contact-name-review';
import { assertContactDiscoveryAdapterFanout, assertContactDiscoveryResultBound } from './email-guess-targets';
import {
  type CompanyAttributesPatch,
  type CompanyProcurementEvidenceInput,
  ContactDiscoveryContext,
  type EmailVerificationAdapter,
  LawfulBasis,
  ProviderContactRecord,
} from './provider-contract';
import { applyCompanyAttributesPatchInTx } from './streaming/registry-binding';
import { canonicalizeSuppressionValue, canonicalizeSuppressionValues, companyMatchesSuppression } from './suppression-value';
import {
  extractCompanySharedNumbersFromChannelInputs,
  upsertCompanyContactChannels,
  type CompanyChannelInput,
} from './company-contact-channel';
import { resolveCompanyPhoneCountryHint } from './company-channel-phone-guard';
import { annotateContactsWithSuppression } from './company-channels';
import { backfillCompanyCountryFromChannels } from './jurisdiction-resolver';
import { companyMayUseExternalProcessing } from './company-suppression-gate';
import { BudgetOperationReplayError, type BudgetStore } from '../tools/budget-store';
import { isSyntheticDiscoveryProvenance } from './evidence-license';
import { assertActiveDiscoveryContext } from '../temporal/customer-command.repository';
import type { DiscoveryExecutionContext } from '../execution-limits/discovery-execution-context';
import type { ExecutionBudgetBinding } from '../execution-budget/execution-budget-authority.service';
import { ExecutionControlError, isExecutionControlError } from '../execution-budget/execution-control-error';
import {
  createCompanyPersonContactModelBudget,
  createRunPersonContactModelBudget,
  personContactModelExtractEnabled,
  type PageContactExtractionOutcome,
  type RunPersonContactModelBudget,
} from './page-person-contact-model-extractor';
import { normEvalName } from './page-person-contact-verifier';
import { applyDomainAckConsumerTransactions } from '../durable-results/domain-ack-consumer-bindings';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import {
  fieldClassesForContacts,
  recordPersonalDataAccess,
  type PersonalDataAccessActorKind,
  type PersonalDataAccessPurpose,
} from '../compliance/personal-data-access-audit';

const CONTACT_DISCOVERY_RECEIPT_PRODUCERS = Object.freeze([
  'crawl4ai.fetch',
  // A1：Impressum 页的渲染后 HTML（JSON-LD/cfemail 取数面）同样产生持久回执。
  'crawl4ai.render',
  'companies_house.search',
  'inpi_rne.search',
  'google_patents.search',
  'openfda.search',
  'ted.search',
  'contact.find_decision_makers',
  // M2b + Batch 1.8A：社媒适配器的出网工具回执（此前这些生产者不在名单 → 回执回调会在
  // 真实 Broker 下抛 DOMAIN_ACK_CONSUMER_BINDING_MISSING，被 adapter catch 吞成静默空结果）。
  'social.search',
  'social.search_serper',
  'social.search_exa_people',
  'social.fetch',
  'searxng.search',
  'http.get',
  'web_origin.resolve',
] as const);
type ContactDiscoveryReceiptProducer =
  | (typeof CONTACT_DISCOVERY_RECEIPT_PRODUCERS)[number]
  | 'smtp.rcpt_probe'
  | 'discovery.extract_page_person_contacts';

function contactReceiptProducer(producerId: string): producerId is ContactDiscoveryReceiptProducer {
  // S9：回执白名单跟随开关，开关关闭时行为与 main 一致。
  if (producerId === 'smtp.rcpt_probe') return contactImageOcrEnabled();
  if (producerId === 'discovery.extract_page_person_contacts') {
    return personContactModelExtractEnabled();
  }
  return CONTACT_DISCOVERY_RECEIPT_PRODUCERS.includes(
    producerId as (typeof CONTACT_DISCOVERY_RECEIPT_PRODUCERS)[number],
  );
}

export interface ContactDiscoveryCoreDeps {
  prisma: PrismaService;
  providers: DiscoveryProviderRegistry;
  budgetStore: BudgetStore;
}

export type ContactDiscoveryCoreBinding = Pick<ExecutionBudgetBinding, 'authorityId' | 'scopeKey' | 'accountKey'>;

export interface ContactDiscoveryCoreInput {
  /** Optional caller-local accumulator. Never included in transport or audit records. */
  writes?: ContactWrites;
  /** Only trusted internal callers may pass an ICP directly. HTTP binds via a tenant lead. */
  icpId?: string;
  leadId?: string;
  workspaceId: string;
  companyId: string;
  /** Already stamped with actor + timestamp by the caller (HTTP path or run activity). */
  lawfulBasis: LawfulBasis;
  binding: ContactDiscoveryCoreBinding;
  /**
   * Q25（2026-11-04）：个人数据访问/物化审计的归因——谁（用户 id 或 discovery-run:<runId>）
   * 在什么用途下访问了这家公司的联系人。
   */
  audit: ContactDiscoveryAudit;
  /** 可选同次运行内上游已抓取的首页 HTML 快照（仅内存复用，不落库），避免 L2 重复抓首页。 */
  prefetchedHomepage?: import('./web-origin').PrefetchedHomepageResult;
  /** N2M：单次 L2 运行级共享的人员联系方式模型预算（120 块 / 1,500¢）。 */
  runPersonModelBudget?: RunPersonContactModelBudget;
  /** N5 M3：可选入库批次号（供按批回退 `company_contact_number` 新增行）。 */
  ingestionBatchId?: string;
}

export interface L2ContactAttempt {
  attempt: number;
  cancellation?: AbortSignal;
}

interface ContactSourceTiming {
  source: string;
  startedAt: string;
  endedAt: string;
  elapsedMs: number;
  queueWaitMs: number;
  execMs: number;
  rateLimitTimeouts: number;
  resultCount: number;
  timedOut: boolean;
  outcome: 'completed' | 'rate_limit_recovered' | 'partial_timeout' | 'rate_limit_timeout' | 'source_timeout' | 'suppressed' | 'inactive' | 'failed' | 'remnant';
}

export interface ContactDiscoveryAudit {
  actorId: string;
  actorKind: PersonalDataAccessActorKind;
  purpose: Extract<
    PersonalDataAccessPurpose,
    'contact_discovery' | 'run_contact_materialization'
  >;
  correlationId?: string | null;
}

function nestedAttributeString(
  attributes: unknown,
  namespace: string,
  key: string,
): string | undefined {
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return undefined;
  const ns = (attributes as Record<string, unknown>)[namespace];
  if (!ns || typeof ns !== 'object' || Array.isArray(ns)) return undefined;
  const value = (ns as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export async function assertContactDiscoveryCompanyProvenance(tx: Prisma.TransactionClient, companyId: string): Promise<void> {
  const evidenceRows = await tx.fieldEvidence.findMany({
    where: {
      entityType: 'company',
      entityId: companyId,
    },
    select: { providerKey: true, license: true },
  });
  if (evidenceRows.some(isSyntheticDiscoveryProvenance)) {
    throw new ConflictException({
      error: {
        code: 'SYNTHETIC_PROVENANCE_QUARANTINED',
        message: 'historical synthetic discovery evidence is quarantined from product actions',
      },
    });
  }
}

function enrichDeterministicContactRoles(
  contacts: readonly ProviderContactRecord[],
): ProviderContactRecord[] {
  return contacts.map((contact) => {
    if (!contact.title?.trim()) return contact;
    const needsRole =
      !contact.seniority ||
      !contact.department ||
      !contact.buyingRole ||
      contact.isTargetRole === undefined;
    if (!needsRole) return contact;
    const roleCls = classifyContactBuyingRole(contact.title);
    return {
      ...contact,
      ...(contact.department ? {} : roleCls.department ? { department: roleCls.department } : {}),
      ...(contact.seniority ? {} : roleCls.seniority ? { seniority: roleCls.seniority } : {}),
      ...(contact.buyingRole ? {} : roleCls.buyingRole ? { buyingRole: roleCls.buyingRole } : {}),
      isTargetRole:
        contact.isTargetRole !== undefined
          ? contact.isTargetRole || roleCls.isTargetRole
          : roleCls.isTargetRole,
    };
  });
}

export async function persistContactDiscoveryAdapter(tx: Prisma.TransactionClient, input: {
  writes?: ContactWrites;
  workspaceId: string;
  company: Pick<CanonicalCompany, 'id' | 'dedupeKey' | 'name' | 'domain' | 'country' | 'attributes'>;
  adapterKey: string;
  contacts: ProviderContactRecord[];
  additionalContactBatches?: ProviderContactRecord[][];
  companyChannels?: CompanyChannelInput[];
  companyEvidence?: CompanyProcurementEvidenceInput[];
  publishedNumbers?: PublishedNumberWriteInput[];
  companyAttributesPatch?: CompanyAttributesPatch;
  suppressedEmails: Set<string>;
  lawfulBasis: LawfulBasis;
  audit?: ContactDiscoveryAudit;
  ingestionBatchId?: string;
}) {
  const batches: ProviderContactRecord[][] = [
    input.contacts,
    ...(input.additionalContactBatches ?? []).filter((b) => b.length > 0),
  ];
  let created = 0;
  let merged = 0;
  let skippedSuppressed = 0;
  let skippedInvalid = 0;
  let suppressed = false;
  const companyCountryHint = resolveCompanyPhoneCountryHint({
    country: input.company.country,
    domain: input.company.domain,
  });
  const extraCompanySharedNumbers = extractCompanySharedNumbersFromChannelInputs(
    input.companyChannels,
    companyCountryHint,
  );
  const extraSharedStaffNumbers = extractSharedStaffNumbersFromPublishedInputs(
    input.publishedNumbers,
    companyCountryHint,
  );
  for (const sharedNum of extraSharedStaffNumbers) {
    extraCompanySharedNumbers.add(sharedNum);
  }
  for (const batch of batches) {
    const batchRes = await persistDiscoveredContacts(tx, {
      writes: input.writes,
      workspaceId: input.workspaceId,
      company: {
        id: input.company.id,
        dedupeKey: input.company.dedupeKey,
      },
      adapterKey: input.adapterKey,
      contacts: enrichDeterministicContactRoles(batch),
      suppressedEmails: input.suppressedEmails,
      lawfulBasis: input.lawfulBasis,
      ...(extraCompanySharedNumbers.size > 0 ? { extraCompanySharedNumbers } : {}),
      ...(extraSharedStaffNumbers.size > 0 ? { extraSharedStaffNumbers } : {}),
    });
    created += batchRes.created;
    merged += batchRes.merged;
    skippedSuppressed += batchRes.skippedSuppressed;
    skippedInvalid += batchRes.skippedInvalid;
    if (batchRes.suppressed === true) {
      suppressed = true;
      break;
    }
  }
  const res = {
    created,
    merged,
    skippedSuppressed,
    skippedInvalid,
    ...(suppressed ? { suppressed: true as const } : {}),
  };
  // A1：公司级渠道在**同一事务**内落库；仅按公司/域名级 suppression 过滤（单邮箱禁联只拦发信，不拦收录）。
  // persist 已判定公司被抑制（SUPPRESSED / companyMatchesSuppression）时整批放弃——
  // 联系人被拒而渠道照写的空窗不存在。
  if (input.companyChannels?.length && res.suppressed !== true) {
    const suppressions = await tx.suppressionRecord.findMany({
      where: { type: 'domain', revokedAt: null },
      select: { type: true, value: true },
    });
    const suppressedDomains = canonicalizeSuppressionValues(
      'domain',
      suppressions.map((s) => s.value),
    );
    // 防御性上限：适配器不得在单事务里无界写入（覆盖 19 类渠道上限 48）。
    const boundedChannels = input.companyChannels.slice(0, 48);
    if (input.companyChannels.length > boundedChannels.length) {
      console.warn(
        `[discoverContacts] adapter ${input.adapterKey} returned ${input.companyChannels.length} company channels; writing the first ${boundedChannels.length}`,
      );
    }
    const channels = boundedChannels.filter((channel) => {
      if (channel.channel !== 'email') return true;
      const key = canonicalizeSuppressionValue('email', channel.value);
      if (!key) return false;
      const at = key.lastIndexOf('@');
      const domain = at >= 0 ? key.slice(at + 1) : '';
      return !suppressedDomains.has(domain);
    });
    if (channels.length) {
      await upsertCompanyContactChannels(tx, {
        workspaceId: input.workspaceId,
        companyId: input.company.id,
        channels,
        countryHint: resolveCompanyPhoneCountryHint({
          country: input.company.country,
          domain: input.company.domain,
        }),
        sourcePath: `contact_discovery:${input.adapterKey}`,
      });
      const ocrChannels = channels.filter((channel) => channel.ocrEvidence !== undefined);
      const feDelegate = (tx as { fieldEvidence?: { create?: unknown; findFirst?: unknown } }).fieldEvidence;
      if (ocrChannels.length > 0 && typeof feDelegate?.create === 'function') {
        for (const channel of ocrChannels) {
          const ocrEvidence = channel.ocrEvidence!;
          const evidenceValue = {
            ...ocrEvidence,
            channel: channel.channel,
            value: channel.value,
            ...(channel.emailType ? { email_type: channel.emailType } : {}),
          } as unknown as Prisma.InputJsonValue;
          const existing =
            typeof feDelegate.findFirst === 'function'
              ? await tx.fieldEvidence.findFirst({
                  where: {
                    workspaceId: input.workspaceId,
                    entityType: 'company',
                    entityId: input.company.id,
                    field: COMPANY_IMAGE_OCR_EVIDENCE_FIELD,
                    value: { equals: evidenceValue },
                  },
                  select: { id: true },
                })
              : null;
          if (!existing) {
            await tx.fieldEvidence.create({
              data: {
                workspaceId: input.workspaceId,
                entityType: 'company',
                entityId: input.company.id,
                field: COMPANY_IMAGE_OCR_EVIDENCE_FIELD,
                value: evidenceValue,
                providerKey: input.adapterKey,
                license: 'public',
                ...(channel.sourceUrl ? { sourceUrl: channel.sourceUrl } : {}),
                allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
                dataClass: channel.channel === 'email' ? 'amber' : 'green',
              },
            });
          }
        }
      }
      if (!input.company.country) {
        await backfillCompanyCountryFromChannels(tx, {
          workspaceId: input.workspaceId,
          company: {
            id: input.company.id,
            name: input.company.name,
            domain: input.company.domain,
            country: input.company.country,
            attributes: input.company.attributes,
          },
          extraChannels: channels.filter((c) => c.channel === 'phone'),
        });
      }
    }
  }
  // N5 PR-A：官网公布号码加密栏在同一事务内落入 `company_contact_number`（含晋升去重检查、加密写盘与访问审计）。
  if (input.publishedNumbers?.length && res.suppressed !== true) {
    const boundedNumbers = input.publishedNumbers.slice(0, 64);
    await upsertCompanyPublishedNumbers(tx, {
      workspaceId: input.workspaceId,
      companyId: input.company.id,
      numbers: boundedNumbers,
      ...(companyCountryHint ? { countryHint: companyCountryHint } : {}),
      ...(input.ingestionBatchId ? { ingestionBatchId: input.ingestionBatchId } : {}),
      locksAlreadyHeld: true,
      ...(input.audit
        ? {
            audit: {
              actorId: input.audit.actorId,
              actorKind: input.audit.actorKind,
              purpose: input.audit.purpose,
              correlationId: input.audit.correlationId ?? null,
            },
          }
        : {}),
    });
  }
  // 公司级采购入口与页面更新等非个人证据落入 company FieldEvidence（按条目语义 (sourceUrl, kind, value) 去重，不因模型换说法或页内动态令牌重复追加）。
  if (input.companyEvidence?.length && res.suppressed !== true) {
    const feDelegate = (tx as { fieldEvidence?: { create?: unknown; findMany?: unknown; findFirst?: unknown } }).fieldEvidence;
    if (typeof feDelegate?.create === 'function') {
      const normalizeEntryKey = (sourceUrl: string, kind: unknown, value: unknown): string =>
        `${sourceUrl}|${String(kind ?? '')}|${String(value ?? '').trim().toLowerCase().replace(/\s+/gu, ' ')}`;
      const sourceUrls = [...new Set(input.companyEvidence.slice(0, 32).map((i) => i.sourceUrl))];
      const existingKeys = new Set<string>();
      if (typeof feDelegate.findMany === 'function') {
        const prevRows = await tx.fieldEvidence.findMany({
          where: {
            workspaceId: input.workspaceId,
            entityType: 'company',
            entityId: input.company.id,
            field: 'company.procurement_entries',
            sourceUrl: { in: sourceUrls },
          },
          select: { sourceUrl: true, value: true },
        });
        for (const row of prevRows) {
          const val = row.value as Record<string, unknown> | null;
          if (val && typeof val === 'object' && row.sourceUrl) {
            existingKeys.add(normalizeEntryKey(row.sourceUrl, val.kind, val.value));
          }
        }
      }
      for (const item of input.companyEvidence.slice(0, 32)) {
        const entryKey = normalizeEntryKey(item.sourceUrl, item.kind, item.value);
        if (existingKeys.has(entryKey)) continue;
        const evidenceValue = {
          kind: item.kind,
          value: item.value,
          ...(item.purpose ? { purpose: item.purpose } : {}),
          ...(item.quote ? { quote: item.quote } : {}),
          ...(item.pageUpdatedAt ? { page_updated_at: item.pageUpdatedAt } : {}),
        } as unknown as Prisma.InputJsonValue;
        const existing =
          typeof feDelegate.findMany !== 'function' && typeof feDelegate.findFirst === 'function'
            ? await tx.fieldEvidence.findFirst({
                where: {
                  workspaceId: input.workspaceId,
                  entityType: 'company',
                  entityId: input.company.id,
                  field: 'company.procurement_entries',
                  sourceUrl: item.sourceUrl,
                  value: { equals: evidenceValue },
                },
                select: { id: true },
              })
            : null;
        if (!existing) {
          await tx.fieldEvidence.create({
            data: {
              workspaceId: input.workspaceId,
              entityType: 'company',
              entityId: input.company.id,
              field: 'company.procurement_entries',
              value: evidenceValue,
              providerKey: input.adapterKey,
              license: 'public',
              sourceUrl: item.sourceUrl,
              allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
              dataClass: item.kind === 'department_email' ? 'amber' : 'green',
            },
          });
          existingKeys.add(entryKey);
        }
      }
    }
  }
  // 工商/权威注册源（Companies House / INPI RNE）同步带回的公司登记事实，在同一事务内按 F1 4 级权威合并落库。
  if (
    input.companyAttributesPatch &&
    res.suppressed !== true &&
    typeof (tx as { canonicalCompany?: { findUnique?: unknown; updateMany?: unknown } }).canonicalCompany?.findUnique === 'function' &&
    typeof (tx as { canonicalCompany?: { updateMany?: unknown } }).canonicalCompany?.updateMany === 'function'
  ) {
    await applyCompanyAttributesPatchInTx(tx, {
      workspaceId: input.workspaceId,
      companyId: input.company.id,
      patch: input.companyAttributesPatch,
    });
  }
  return res;
}

export async function readAndAuditContactDiscovery(
  tx: Prisma.TransactionClient,
  input: Readonly<{ workspaceId: string; companyId: string; lawfulBasis: LawfulBasis; audit: ContactDiscoveryAudit }>,
) {
  const contacts = await tx.canonicalContact.findMany({
    where: { companyId: input.companyId },
    include: { contactPoints: true },
  });
  // Q25：物化与审计同事务——物化了联系人却没有审计行的情况不出现。
  await recordPersonalDataAccess(tx, {
    workspaceId: input.workspaceId,
    actorId: input.audit.actorId,
    actorKind: input.audit.actorKind,
    purpose: input.audit.purpose,
    companyId: input.companyId,
    fieldClasses: fieldClassesForContacts(contacts),
    subjectCount: contacts.length,
    lawfulBasisRef: input.lawfulBasis.ref ?? null,
    correlationId: input.audit.correlationId ?? null,
  });
  const visibleContacts = contacts.filter(contact => !isPlaceholderContact(contact));
  const derivedPendingIds = await loadEmailDerivedNamePendingContactIds(
    tx,
    visibleContacts.map(contact => contact.id),
  );
  const annotatedContacts = await annotateContactsWithSuppression(tx, visibleContacts);
  return annotatedContacts.map(contact => ({
    ...contact,
    nameDerivedPendingReview: derivedPendingIds.has(contact.id),
  }));
}

/**
 * Shared core of named-contact discovery (option B): runs every enabled contact adapter for one
 * company and persists what they return. The HTTP endpoint supplies a consumed workspace grant and
 * a caller-provided lawful basis; the discovery run supplies its own run binding and the
 * deployment-level basis from the `decision_maker` provider config.
 */
const DEFAULT_TARGET_BUYING_ROLES = Object.freeze([
  'Head of Procurement / Sourcing / Purchasing / Einkaufsleiter',
  'Technical Director / Head of Engineering / CTO / Project Manager',
  'Managing Director / CEO / CFO / COO / Geschäftsführer / Vorstand / Owner',
  'Procurement Specialist / Buyer / Referent der Einkaufsleitung',
]);

function extractTargetRolesFromIcp(
  icp:
    | {
        companyAttributes?: unknown;
        roles?: Array<{ title?: string | null; role?: string | null }>;
      }
    | null
    | undefined,
): string[] {
  const attrs =
    icp?.companyAttributes && typeof icp.companyAttributes === 'object' && !Array.isArray(icp.companyAttributes)
      ? (icp.companyAttributes as Record<string, unknown>)
      : null;
  const rawRoles = attrs?.target_roles ?? attrs?.targetRoles ?? attrs?.buyer_roles ?? attrs?.buyerRoles;
  const attrRoles = Array.isArray(rawRoles)
    ? rawRoles.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim())
    : [];
  const committeeTitles = (icp?.roles ?? [])
    .map((r) => (typeof r.title === 'string' && r.title.trim() ? r.title.trim() : null))
    .filter((t): t is string => t !== null);
  const combined = [...committeeTitles, ...attrRoles];
  return combined.length > 0
    ? [...new Set([...combined, ...DEFAULT_TARGET_BUYING_ROLES])].slice(0, 12)
    : [...DEFAULT_TARGET_BUYING_ROLES];
}

/** Load the seller for the actual job or lead. No context means a generic company search,
 * never the most recently edited profile of an unrelated product or seller. */
export async function resolveContactSellerContext(
  tx: Prisma.TransactionClient,
  input: Pick<ContactDiscoveryCoreInput, 'workspaceId' | 'companyId' | 'leadId' | 'icpId'>,
  runId?: string,
): Promise<ContactDiscoveryContext> {
  const { workspaceId, companyId, leadId } = input;
  const mismatch = () => new ConflictException({
    error: { code: 'CONTACT_DISCOVERY_SCOPE_MISMATCH', message: 'Contact discovery context is no longer available' },
  });
  let icpId = input.icpId;
  let products: readonly string[] = [];
  if (runId) {
    const run = await tx.discoveryRun.findFirst({
      where: { id: runId, workspaceId },
      select: { icpId: true, executionPlanQueries: true },
    });
    if (!run || (icpId && run.icpId !== icpId)) throw mismatch();
    icpId = run.icpId;
    if (Array.isArray(run.executionPlanQueries)) {
      const names = run.executionPlanQueries.flatMap(query =>
        query && typeof query === 'object' && !Array.isArray(query)
          ? readProductIntent(query.filters).confirmed_products
          : [],
      );
      products = [...new Set(names)];
    }
  }
  if (leadId) {
    const lead = await tx.lead.findFirst({
      where: { id: leadId, workspaceId, canonicalCompanyId: companyId, AND: representativeLeadWhere() },
      select: { icpId: true },
    });
    if (!lead || (icpId && lead.icpId !== icpId)) throw mismatch();
    icpId = lead.icpId;
  }
  if (!icpId) return { targetRoles: [...DEFAULT_TARGET_BUYING_ROLES] };
  const icp = await tx.icpDefinition.findFirst({
    where: { workspaceId, id: icpId, company: { deletedAt: null } },
    select: {
      companyId: true, companyAttributes: true,
      company: { select: { name: true } },
      roles: { select: { title: true, role: true }, orderBy: { id: 'asc' }, take: 12 },
    },
  });
  if (!icp) throw mismatch();
  // Market roles (installer, distributor, etc.) are not job titles. Keep the
  // actual committee roles bound to this ICP, including for a frozen selection.
  const roles = extractTargetRolesFromIcp(icp);
  const live = await tx.offering.findMany({
    where: { workspaceId, companyId: icp.companyId },
    select: { id: true, name: true, description: true, attributes: true },
  });
  const scope = readFrozenProductScope(icp.companyAttributes, icp.companyId, live.length);
  if (scope.sellerCompanyId !== icp.companyId || scope.selectionMode === 'unsupported_version' ||
      scope.selectionMode === 'explicit_empty' || scope.selectionMode === 'profile_canceled') throw mismatch();
  const selected = new Map<string, string>();
  for (const item of scope.confirmedItems) {
    const normalized = normalizeCaseFoldOfferingName(item.name);
    const matches = live.filter(row => item.offeringId ? row.id === item.offeringId
      : normalizeCaseFoldOfferingName(row.name) === normalized);
    const row = matches[0];
    if (!row || matches.length !== 1 || normalizeCaseFoldOfferingName(row.name) !== normalized ||
        readSelectionMarker(row.attributes)?.selectedByUser === false || isExploratoryOfferingRecord(row) ||
        (item.coreDigest && offeringCoreDigest({ ...row, companyId: icp.companyId }) !== item.coreDigest)) throw mismatch();
    selected.set(normalized, row.name);
  }
  // A frozen plan is allowed to narrow an explicit selection. A legacy or
  // unscoped job cannot turn a search term into a confirmed seller product.
  if (products.length && selected.size) {
    const keys = new Set(products.map(normalizeCaseFoldOfferingName));
    if ([...keys].some(key => !selected.has(key))) throw mismatch();
    products = [...keys].map(key => selected.get(key)!);
  } else {
    products = [...selected.values()];
  }
  return {
    seller: icp.company.name,
    ...(products.length ? { offering: products.join(' / ').slice(0, 240) } : {}),
    targetRoles: roles,
  };
}

const CONTACT_COMMIT_STAGE = 'contact_write_delta_v1';

/** A worker can stop after writing contacts but before the L2 job's final
 * progress update. Restore its committed delta, never recompute it from stock. */
export async function readL2ContactDelta(
  tx: Prisma.TransactionClient, workspaceId: string, runId: string, companyId: string,
) {
  const receipt = await tx.runEvent.findFirst({
    where: { workspaceId, runId, type: 'company_enrichment_observed', AND: [
      { payload: { path: ['stage'], equals: CONTACT_COMMIT_STAGE } },
      { payload: { path: ['companyId'], equals: companyId } },
    ] },
    orderBy: { seq: 'asc' }, select: { payload: true },
  });
  if (!receipt) return null;
  const delta = (receipt.payload as Prisma.JsonObject | null)?.writeDelta;
  const keys = ['created', 'merged', 'modified', 'newChannels', 'existingOnly', 'visible'] as const;
  if (!delta || typeof delta !== 'object' || Array.isArray(delta) ||
      !keys.every(k => typeof delta[k] === 'number' && Number.isSafeInteger(delta[k]) && delta[k] >= 0)) {
    throw new Error('INVALID_CONTACT_WRITE_RECEIPT');
  }
  return delta as unknown as import('./contact-write-delta').ContactWriteDelta;
}

export async function discoverContactsCore(
  deps: ContactDiscoveryCoreDeps,
  input: ContactDiscoveryCoreInput,
) {
  const { authorityId, scopeKey, accountKey } = input.binding;
  return discoverCompanyContacts(deps, input, scopeKey, accountKey, () =>
    deps.budgetStore.attestAuthorized({ authorityId, scopeKey, accountKey }));
}

export function discoverRunContactsCore(
  deps: Omit<ContactDiscoveryCoreDeps, 'budgetStore'>,
  input: Omit<ContactDiscoveryCoreInput, 'binding'> & { context: DiscoveryExecutionContext; l2?: L2ContactAttempt },
) {
  return discoverCompanyContacts(deps, input, input.workspaceId, input.context.runId, () =>
    assertActiveDiscoveryContext(input.context, input.workspaceId), input.l2, input.context.runId);
}

async function discoverCompanyContacts(
  deps: Omit<ContactDiscoveryCoreDeps, 'budgetStore'>,
  input: Omit<ContactDiscoveryCoreInput, 'binding'>,
  workspaceId: string,
  operationId: string,
  attest: () => unknown,
  l2?: L2ContactAttempt,
  runId?: string,
) {
    const loaded = await deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
      const company = await tx.canonicalCompany.findUnique({
        where: { id: input.companyId },
      });
      if (!company)
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'company not found' },
        });
      await assertContactDiscoveryCompanyProvenance(tx, input.companyId);
      const companySuppressions = await tx.suppressionRecord.findMany({
        where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
        select: { type: true, value: true },
      });
      if (company.status === 'SUPPRESSED' || companyMatchesSuppression(companySuppressions, company)) {
        throw new ConflictException({
          error: {
            code: 'SUPPRESSED',
            message: 'company is suppressed; contact discovery blocked',
          },
        });
      }
      const adapters = await deps.providers.routeContactDiscovery(tx as never);
      assertContactDiscoveryAdapterFanout(adapters.length);
      if (!adapters.length) {
        throw new ConflictException({
          error: {
            code: 'NO_PROVIDER',
            message: 'no contact discovery provider enabled',
          },
        });
      }
      // 单邮箱禁联仅拦发信，不拦联系人发现、样本学习与入库。
      const suppressedEmails = new Set<string>();
      let sellerCtx = await resolveContactSellerContext(tx, input, runId);
      if (typeof (tx as { companyContactChannel?: { findMany?: unknown } }).companyContactChannel?.findMany === 'function') {
        const phoneChannels = await (tx as unknown as {
          companyContactChannel: {
            findMany: (q: {
              where: { workspaceId: string; companyId: string; channel: string };
              select: { value: true };
            }) => Promise<Array<{ value: string }>>;
          };
        }).companyContactChannel
          .findMany({
            where: { workspaceId: input.workspaceId, companyId: input.companyId, channel: 'phone' },
            select: { value: true },
          })
          .catch(() => []);
        if (phoneChannels.length > 0) {
          sellerCtx = {
            ...sellerCtx,
            companyPhones: phoneChannels.map((row) => row.value),
          };
        }
      }
      const companyWebOrigins = readCompanyWebOrigins(company.attributes);
      if (companyWebOrigins) {
        sellerCtx.webOrigins = companyWebOrigins;
      }
      if (input.prefetchedHomepage) {
        sellerCtx.prefetchedHomepage = input.prefetchedHomepage;
      }
      let imageOcrVerifyDeps: {
        suppressedDomains: Set<string>;
        smtpVerifier?: EmailVerificationAdapter;
        externalVerifiers: EmailVerificationProvider[];
        catchAllResolver: EmailVerificationProvider | null;
      } | undefined;
      if (company.domain && adapters.some(adapter => adapter.key === 'public_web')) {
        sellerCtx.cachedPages = await listContactEvidencePages(
          tx,
          input.workspaceId,
          company.id,
          company.domain,
          companyWebOrigins,
        );
        if (contactImageOcrEnabled()) {
          const suppressedDomains = canonicalizeSuppressionValues(
            'domain',
            companySuppressions.filter((row) => row.type === 'domain').map((row) => row.value),
          );
          const routedVerifiers =
            typeof deps.providers.routeEmailVerification === 'function'
              ? await deps.providers.routeEmailVerification(tx as never)
              : [];
          const smtpVerifier = routedVerifiers.find((v) => v.key === 'smtp_self');
          const externalVerifiers: EmailVerificationProvider[] = [];
          let catchAllResolver: EmailVerificationProvider | null = null;
          const gatePrisma = tx as unknown as Parameters<typeof checkProviderGates>[0];
          if (
            typeof gatePrisma.dataProvider?.findUnique === 'function' &&
            typeof gatePrisma.sourcePolicy?.findUnique === 'function'
          ) {
            for (const provider of resolveConfiguredVerificationProviders()) {
              const gate = await checkProviderGates(gatePrisma, provider).catch(() => ({ ok: false }));
              if (gate.ok) externalVerifiers.push(provider);
            }
            catchAllResolver = await gateConfiguredCatchAllResolver(gatePrisma).catch(() => null);
          }
          imageOcrVerifyDeps = {
            suppressedDomains,
            smtpVerifier,
            externalVerifiers,
            catchAllResolver,
          };
        }
      }
      return { company, adapters, suppressedEmails, sellerCtx, imageOcrVerifyDeps };
    });

    // 事务外 fan-out：遍历全部 enabled 的联系人 adapter（decision_maker/public_web/companies_house…）。
    // 🔴 单 adapter 失败/闸门拒绝不阻断其余（fail-safe）；各自保留自己的 adapterKey。
    type AdapterResult = Awaited<ReturnType<(typeof loaded.adapters)[number]['discoverContacts']>> & {
      key: string;
      durableReceipts: Array<{ producerId: ContactDiscoveryReceiptProducer; receipt: DurableExecutionReceipt }>;
    };
    const perAdapter: AdapterResult[] = [];
    const authorizeExternalAction = () =>
      deps.prisma.withWorkspace(input.workspaceId, (tx) =>
        companyMayUseExternalProcessing(tx, input.workspaceId, input.companyId),
      );
    await attest();
    let activeWebOrigins: CompanyWebOriginsAttribute | undefined = loaded.sellerCtx.webOrigins ?? undefined;
    const brokerForWebOrigin =
      typeof deps.providers.getBroker === 'function' ? deps.providers.getBroker() : undefined;
    const needsWebsiteContactOrigin =
      Boolean(loaded.company.domain) &&
      loaded.adapters.some((adapter) => adapter.key === 'decision_maker' || adapter.key === 'public_web');
    let preResolveRateLimit: { nextRetryAtMs: number; httpStatus: number; attempt: number } | null = null;
    if (needsWebsiteContactOrigin && brokerForWebOrigin && loaded.company.domain) {
      const companyAttrs =
        loaded.company.attributes &&
        typeof loaded.company.attributes === 'object' &&
        !Array.isArray(loaded.company.attributes)
          ? (loaded.company.attributes as Record<string, unknown>)
          : null;
      const seedWebsiteUrl =
        typeof companyAttrs?.website_url === 'string' && companyAttrs.website_url.trim()
          ? companyAttrs.website_url.trim()
          : undefined;
      try {
        const originRes = await ensureCompanyWebOriginViaBroker({
          broker: brokerForWebOrigin,
          toolContext: {
            workspaceId,
            runId: operationId,
            correlationId: `${input.companyId}:web-origin`,
            taskContractId: 'contact.find_decision_makers',
            purpose: ['discovery', 'enrichment'],
            artifactSubject: { subjectType: 'company', subjectId: input.companyId },
            authorizeExternalAction,
            ...(l2?.cancellation ? { signal: l2.cancellation } : {}),
          },
          domain: loaded.company.domain,
          seedUrl: seedWebsiteUrl,
          workspaceId,
          companyId: input.companyId,
          existingWebOrigins: activeWebOrigins,
          prisma: deps.prisma,
          prefetchHomepageHtml: true,
        });
        if (originRes.kind === 'resolved') {
          activeWebOrigins = originRes.webOrigins;
          loaded.sellerCtx = {
            ...loaded.sellerCtx,
            webOrigins: originRes.webOrigins,
            ...(originRes.prefetchedHomepage
              ? { prefetchedHomepage: originRes.prefetchedHomepage }
              : loaded.sellerCtx.prefetchedHomepage
                ? { prefetchedHomepage: loaded.sellerCtx.prefetchedHomepage }
                : {}),
          };
        }
      } catch (error) {
        l2?.cancellation?.throwIfAborted();
        if (isExecutionControlError(error)) throw error;
        if (isCrawlRateLimitDeferredError(error)) {
          preResolveRateLimit = {
            nextRetryAtMs: error.nextRetryAtMs,
            httpStatus: error.httpStatus,
            attempt: error.attempt,
          };
        } else if (!(error instanceof ToolPolicyDenied)) {
          // 规范入口单次预解失败时保持 fail-safe，不阻断非官网联系人源。
        }
      }
    }
    const verifiedWebOrigins = collectVerifiedWebOrigins(activeWebOrigins);
    const verifiedWebOriginsOpt = verifiedWebOrigins.length ? verifiedWebOrigins : undefined;
    // M5：同一家公司在 L2 并发官网联系人适配器（decision_maker / public_web）间共用一个拦截记录器，
    // 并在扇出结束后将观测到的本公司 401/403/429/WAF 拦截回写本空间 `web_origins`（3 天，子页不进共享缓存）。
    const websiteDomainHealth = new SourceDomainHealthTracker();
    if (preResolveRateLimit && loaded.company.domain) {
      websiteDomainHealth.recordRateLimit(
        loaded.company.domain,
        preResolveRateLimit.nextRetryAtMs,
        preResolveRateLimit.httpStatus,
        preResolveRateLimit.attempt,
      );
    }
    let observedWebsiteBlockTrigger: PassiveReResolveTrigger | null = null;
    // N2M + M6：同公司生命周期内共享的内存单飞去重缓存与公司/运行级预算（未显式传入运行预算时默认挂载单次调用上限）。
    const pageContactModelMemo = new Map<string, Promise<PageContactExtractionOutcome>>();
    const effectiveRunPersonModelBudget =
      input.runPersonModelBudget ?? createRunPersonContactModelBudget();
    const companyPersonModelBudget = createCompanyPersonContactModelBudget({
      runBudget: effectiveRunPersonModelBudget,
    });
    loaded.sellerCtx = {
      ...loaded.sellerCtx,
      websiteDomainHealth,
      pageContactModelMemo,
      companyPersonModelBudget,
      runPersonModelBudget: effectiveRunPersonModelBudget,
      onWebsiteBlocked: (trigger) => {
        if (!observedWebsiteBlockTrigger) {
          observedWebsiteBlockTrigger = trigger;
        }
      },
    };
    let incompleteAttempt = false;
    let suppressed = false;
    const timings: ContactSourceTiming[] = [];
    const group = new AbortController();
    const ocrBillingTracker: ImageOcrVerificationBillingTracker = {
      providerCalls: 0,
      costMicrousd: 0,
      providers: new Set<string>(),
    };
    const ocrCircuitStore =
      contactImageOcrEnabled() && loaded.imageOcrVerifyDeps
        ? new PrismaCircuitBreakerStore(deps.prisma as never)
        : undefined;
    const collect = async (adapter: (typeof loaded.adapters)[number], index: number): Promise<AdapterResult | undefined> => {
      const startedAt = new Date().toISOString();
      const useModelSourceClock =
        personContactModelExtractEnabled() &&
        (adapter.key === 'public_web' || adapter.key === 'decision_maker');
      const clock = l2
        ? new ContactSourceClock(
            useModelSourceClock ? L2_CONTACT_SOURCE_MODEL_TIMEOUT_MS : L2_CONTACT_SOURCE_TIMEOUT_MS,
            useModelSourceClock ? L2_CONTACT_SOURCE_MODEL_WALL_MS : L2_CONTACT_SOURCE_WALL_MS,
          )
        : undefined;
      const deadline = clock?.signal;
      const signal = deadline && AbortSignal.any([deadline, group.signal, ...(l2?.cancellation ? [l2.cancellation] : [])]);
      let outcome: ContactSourceTiming['outcome'] = 'completed';
      let resultCount = 0;
      let hasResults = false;
      try {
        const allowed = await authorizeExternalAction();
        if (!allowed) {
          outcome = 'suppressed';
          suppressed = true;
          incompleteAttempt = true;
          return;
        }
        if (adapter.key === 'companies_house' && inactiveRegisteredCompany(loaded.company.attributes)) {
          outcome = 'inactive';
          return;
        }
        signal?.throwIfAborted();
        const durableReceipts: AdapterResult['durableReceipts'] = [];
        const onDurableReceipt = (producerId: string, receipt: DurableExecutionReceipt) => {
          if (!contactReceiptProducer(producerId)) throw new ExecutionControlError('DOMAIN_ACK_CONSUMER_BINDING_MISSING');
          durableReceipts.push({ producerId, receipt });
        };
        const adapterSellerCtx: ContactDiscoveryContext =
          adapter.key === 'public_web' && contactImageOcrEnabled() && loaded.imageOcrVerifyDeps
            ? {
                ...loaded.sellerCtx,
                imageOcrEmailVerifier: createCompanyImageOcrEmailVerifier({
                  workspaceId,
                  runId: operationId,
                  lawfulBasis: input.lawfulBasis,
                  suppressedEmails: loaded.suppressedEmails,
                  suppressedDomains: loaded.imageOcrVerifyDeps.suppressedDomains,
                  authorizeExternalAction,
                  onDurableReceipt,
                  smtpVerifier: loaded.imageOcrVerifyDeps.smtpVerifier,
                  externalVerifiers: loaded.imageOcrVerifyDeps.externalVerifiers,
                  catchAllResolver: loaded.imageOcrVerifyDeps.catchAllResolver,
                  circuits: ocrCircuitStore,
                  billing: ocrBillingTracker,
                }),
              }
            : loaded.sellerCtx;
        const discover = () => adapter.discoverContacts(
          {
            name: loaded.company.name,
            domain: loaded.company.domain ?? undefined,
            country: loaded.company.country ?? undefined,
            ...(adapter.key === 'companies_house'
              ? {
                  verifiedUkNumber: companyRegistration(loaded.company.attributes) ?? undefined,
                  postalCode:
                    typeof (loaded.company.attributes as Record<string, unknown> | null)?.postal_code === 'string'
                      ? ((loaded.company.attributes as Record<string, unknown>).postal_code as string)
                      : undefined,
                  city:
                    typeof (loaded.company.attributes as Record<string, unknown> | null)?.city === 'string'
                      ? ((loaded.company.attributes as Record<string, unknown>).city as string)
                      : undefined,
                }
              : {}),
            ...(adapter.key === 'openfda'
              ? { fdaRegistrationNumber: nestedAttributeString(loaded.company.attributes, 'fda', 'registration_number') } : {}),
            ...(adapter.key === 'ted'
              ? { tedPublicationNumber: nestedAttributeString(loaded.company.attributes, 'ted', 'publication_number') } : {}),
          },
          {
            workspaceId, runId: operationId, correlationId: input.companyId, lawfulBasis: input.lawfulBasis,
            signal,
            authorizeExternalAction,
            onDurableReceipt,
            artifactSubject: { subjectType: 'company', subjectId: input.companyId },
          },
          adapterSellerCtx,
        );
        const result = await withAcquisitionTarget(
          { source: adapter.key, domain: observationDomain(loaded.company.domain) },
          () => clock ? clock.run(discover) : discover(),
        );
        assertContactDiscoveryResultBound(result.contacts.length);
        const extraBatches = (result.additionalContactBatches ?? []).slice(0, 7);
        for (const batch of extraBatches) {
          assertContactDiscoveryResultBound(batch.length);
        }
        const totalContacts =
          result.contacts.length + extraBatches.reduce((sum, batch) => sum + batch.length, 0);
        resultCount = totalContacts;
        hasResults = Boolean(
          resultCount ||
            result.companyChannels?.length ||
            result.companyEvidence?.length ||
            result.publishedNumbers?.length ||
            result.directoryEvidence?.length ||
            result.companyAttributesPatch,
        );
        return {
          ...result,
          ...(extraBatches.length ? { additionalContactBatches: extraBatches } : {}),
          key: adapter.key,
          durableReceipts,
        };
      } catch (error) {
        outcome = 'failed';
        if (error instanceof BudgetOperationReplayError && error.origin === 'remnant') {
          outcome = 'remnant';
        } else if (isExecutionControlError(error) || error instanceof Error && error.message === 'DOMAIN_ACK_CONSUMER_BINDING_MISSING') {
          if (!group.signal.aborted) group.abort(error);
          throw error;
        }
        if (!l2) console.warn(`[discoverContacts] adapter ${adapter.key} ${outcome} for ${input.companyId}`);
      } finally {
        if (clock) {
          if (clock.signal.aborted && !clock.rateLimitTimeouts) {
            withAcquisitionTarget({ source: adapter.key }, () => recordAcquisitionDeadline('contact_source'));
          }
          if (clock.signal.aborted || clock.renderTimedOut) {
            incompleteAttempt = true;
            outcome = hasResults ? 'partial_timeout' : clock.rateLimitTimeouts ? 'rate_limit_timeout' : 'source_timeout';
          }
          if (outcome === 'completed' && clock.rateLimitTimeouts) outcome = 'rate_limit_recovered';
          timings[index] = {
            source: adapter.key, startedAt, endedAt: new Date().toISOString(),
            ...clock.finish(), rateLimitTimeouts: clock.rateLimitTimeouts, resultCount, timedOut: clock.signal.aborted || clock.renderTimedOut, outcome,
          };
        }
      }
    };
    if (l2) {
      // All registered discovery adapters consume the same immutable company/context.
      // Drain every source (including lease release and settlement) before persistence.
      const settled = await Promise.allSettled(loaded.adapters.map(collect));
      try {
        await deps.prisma.withWorkspace(input.workspaceId, tx => appendRunEvent(tx as never, {
          workspaceId: input.workspaceId, runId: operationId, type: 'company_enrichment_observed',
          payload: { stage: 'contact_sources', companyId: input.companyId, attempt: l2.attempt, sources: timings },
        }));
      } catch (error) {
        l2.cancellation?.throwIfAborted();
        if (isActivityCancelledError(error)) throw error;
        console.warn('[discoverContacts] contact source timings could not be recorded');
      }
      l2.cancellation?.throwIfAborted();
      group.signal.throwIfAborted();
      for (const item of settled) {
        if (item.status === 'rejected') throw item.reason;
        if (item.value) perAdapter.push(item.value);
      }
    } else {
      for (const [index, adapter] of loaded.adapters.entries()) {
        const result = await collect(adapter, index);
        if (result) perAdapter.push(result);
        if (incompleteAttempt) break;
      }
    }

    // M5：若决策人或公开联系页在本公司站点观测到永久硬拦截（401/403/451 或 WAF/挑战页），持久化 HTTP_BLOCKED 到本空间（0 次出网）；
    // 瞬时真限流暂停（rateLimitedDomains）绝不误写成永久 HTTP_BLOCKED。
    if (loaded.company.domain && brokerForWebOrigin) {
      const blockedReason = websiteDomainHealth.permanentDomainBlockReason(loaded.company.domain);
      const persistTrigger: PassiveReResolveTrigger | null =
        observedWebsiteBlockTrigger ??
        (blockedReason ? blockSignalToPassiveReResolveTrigger(blockedReason, 'subpage') : null);
      if (persistTrigger && activeWebOrigins?.primary.status !== 'HTTP_BLOCKED') {
        try {
          const blockedRes = await reResolveCompanyWebOriginViaBroker({
            broker: brokerForWebOrigin,
            toolContext: {
              workspaceId,
              runId: operationId,
              correlationId: `${input.companyId}:web-origin-blocked`,
              taskContractId: 'contact.find_decision_makers',
              purpose: ['discovery', 'enrichment'],
              artifactSubject: { subjectType: 'company', subjectId: input.companyId },
              authorizeExternalAction,
              ...(l2?.cancellation ? { signal: l2.cancellation } : {}),
            },
            domain: loaded.company.domain,
            workspaceId,
            companyId: input.companyId,
            existingWebOrigins: activeWebOrigins,
            prisma: deps.prisma,
            trigger: persistTrigger,
          });
          if (blockedRes.kind === 'resolved') {
            activeWebOrigins = blockedRes.webOrigins;
          }
        } catch (error) {
          l2?.cancellation?.throwIfAborted();
          if (isExecutionControlError(error)) throw error;
        }
      }
    }

    const adapterDiagnostics: Record<string, number> = {};
    for (const entry of perAdapter) {
      for (const [name, count] of Object.entries(entry.diagnostics ?? {})) {
        adapterDiagnostics[name] = (adapterDiagnostics[name] ?? 0) + count;
      }
    }

    // N2M + N5 B5：严格拆开两套排除集，杜绝 9 位末位误伤与模型回退丢号：
    //  1) `plaintextExclude*`（含 `claimedPersonal*` + 实际具名联系人）：仅用于挡住明文 `companyChannels`；
    //  2) `actualPersonOwned*`（仅含实际将物化入库的具名联系人准确身份键 `(channel, canonical, phoneExt)` 与精确 E.164）：
    //     仅用于对加密 `publishedNumbers` 去重；模型关闭/503/unclear 时 `contacts` 为空，绝不因 `claimedPersonal*` 误删加密候选！
    const discoveryCountryHint = resolveCompanyPhoneCountryHint({
      country: loaded.company.country,
      domain: loaded.company.domain,
    });
    const plaintextExcludeE164s = new Set<string>();
    const plaintextExcludeKeys = new Set<string>();
    const actualPersonOwnedE164s = new Set<string>();
    const actualPersonOwnedExactKeys = new Set<string>();

    const addE164WithEquivalents = (
      target: Set<string>,
      channel: string,
      rawValue: string,
    ): void => {
      const e164 = extractCanonicalE164FromNumberChannel(channel, rawValue, discoveryCountryHint);
      if (e164) {
        for (const eq of equivalentE164PhoneValues(e164)) {
          target.add(eq);
        }
      }
    };

    for (const entry of perAdapter) {
      for (const ph of entry.claimedPersonalPhoneE164s ?? []) {
        addE164WithEquivalents(plaintextExcludeE164s, 'phone', ph);
      }
      for (const k of entry.claimedPersonalChannelKeys ?? []) {
        const low = k.toLowerCase();
        plaintextExcludeKeys.add(low);
        const colonIdx = low.indexOf(':');
        if (colonIdx > 0) {
          const ch = low.slice(0, colonIdx);
          const val = low.slice(colonIdx + 1);
          if (isNumberChannelKind(ch)) {
            addE164WithEquivalents(plaintextExcludeE164s, ch, val);
          }
        }
      }
      const allAdapterContacts = [
        ...entry.contacts,
        ...(entry.additionalContactBatches ?? []).flat(),
      ];
      for (const c of allAdapterContacts) {
        if (c.phone) {
          const extKey = c.phoneExt ? c.phoneExt.trim() : '';
          const canon = canonicalizeNumberValueForKey('phone', c.phone);
          actualPersonOwnedExactKeys.add(`phone|${canon}|${extKey}`);
          if (!extKey) {
            addE164WithEquivalents(actualPersonOwnedE164s, 'phone', c.phone);
            if (c.phoneType === 'mobile') {
              addE164WithEquivalents(plaintextExcludeE164s, 'phone', c.phone);
            }
          }
        }
        for (const ap of c.additionalPhones ?? []) {
          if (!ap.value) continue;
          const extKey = ap.phoneExt ? ap.phoneExt.trim() : '';
          const canon = canonicalizeNumberValueForKey('phone', ap.value);
          actualPersonOwnedExactKeys.add(`phone|${canon}|${extKey}`);
          if (!extKey) {
            addE164WithEquivalents(actualPersonOwnedE164s, 'phone', ap.value);
            if (ap.phoneType === 'mobile') {
              addE164WithEquivalents(plaintextExcludeE164s, 'phone', ap.value);
            }
          }
        }
        if (c.whatsapp) {
          const canon = canonicalizeNumberValueForKey('whatsapp', c.whatsapp);
          actualPersonOwnedExactKeys.add(`whatsapp|${canon}|`);
          plaintextExcludeKeys.add(`whatsapp:${c.whatsapp.toLowerCase()}`);
          addE164WithEquivalents(actualPersonOwnedE164s, 'whatsapp', c.whatsapp);
          addE164WithEquivalents(plaintextExcludeE164s, 'whatsapp', c.whatsapp);
        }
        for (const pt of c.additionalPoints ?? []) {
          plaintextExcludeKeys.add(`${pt.type}:${pt.value.toLowerCase()}`);
          if (isNumberChannelKind(pt.type)) {
            const canon = canonicalizeNumberValueForKey(pt.type, pt.value);
            actualPersonOwnedExactKeys.add(`${pt.type}|${canon}|`);
            if (isPhoneNumberBearingChannelValue(pt.type, pt.value)) {
              addE164WithEquivalents(actualPersonOwnedE164s, pt.type, pt.value);
              addE164WithEquivalents(plaintextExcludeE164s, pt.type, pt.value);
            }
          }
        }
      }
    }

    const matchesExactE164Set = (
      set: ReadonlySet<string>,
      channel: string,
      rawValue: string,
    ): boolean => {
      if (set.size === 0) return false;
      const e164 = extractCanonicalE164FromNumberChannel(channel, rawValue, discoveryCountryHint);
      if (!e164) return false;
      return equivalentE164PhoneValues(e164).some((eq) => set.has(eq));
    };

    if (
      plaintextExcludeE164s.size > 0 ||
      plaintextExcludeKeys.size > 0 ||
      actualPersonOwnedE164s.size > 0 ||
      actualPersonOwnedExactKeys.size > 0
    ) {
      for (const entry of perAdapter) {
        if (
          entry.companyChannels?.length &&
          (plaintextExcludeE164s.size > 0 || plaintextExcludeKeys.size > 0)
        ) {
          entry.companyChannels = entry.companyChannels.filter((ch) => {
            const lowVal = ch.value.toLowerCase();
            if (
              plaintextExcludeKeys.has(`${ch.channel}:${lowVal}`) ||
              plaintextExcludeKeys.has(lowVal)
            ) {
              return false;
            }
            if (ch.channel === 'phone') {
              const isProtectedSwitchboard =
                ch.phoneSourceContext === 'json_ld_org' ||
                ch.phoneSourceContext === 'corporate_switchboard_label' ||
                ch.phoneSourceContext === 'floating_widget';
              if (!isProtectedSwitchboard && matchesExactE164Set(plaintextExcludeE164s, 'phone', ch.value)) {
                return false;
              }
            } else if (
              isNumberChannelKind(ch.channel) &&
              isPhoneNumberBearingChannelValue(ch.channel, ch.value) &&
              matchesExactE164Set(plaintextExcludeE164s, ch.channel, ch.value)
            ) {
              return false;
            }
            return true;
          });
        }
        if (
          entry.publishedNumbers?.length &&
          (actualPersonOwnedE164s.size > 0 || actualPersonOwnedExactKeys.size > 0)
        ) {
          entry.publishedNumbers = entry.publishedNumbers.filter((pn) => {
            if (pn.unassignedReason === 'shared_mobile_across_staff') return true;
            const extKey = pn.phoneExt ? pn.phoneExt.trim() : '';
            const canon = canonicalizeNumberValueForKey(pn.channel, pn.value);
            if (actualPersonOwnedExactKeys.has(`${pn.channel}|${canon}|${extKey}`)) {
              return false;
            }
            if (pn.channel === 'phone') {
              if (!extKey && matchesExactE164Set(actualPersonOwnedE164s, 'phone', pn.value)) {
                return false;
              }
            } else if (
              isPhoneNumberBearingChannelValue(pn.channel, pn.value) &&
              matchesExactE164Set(actualPersonOwnedE164s, pn.channel, pn.value)
            ) {
              return false;
            }
            return true;
          });
        }
      }
    }

    // S7 + M2：汇总已知公司总机/渠道电话（库内已有 `company_contact_channel` + 本轮公网白名单渠道刚抽到），
    // 在入库前剥除所有官网/社媒联系人里与公司总机相同的无分机号码（覆盖 `/team` 页没有页脚但印了公司总机的跨页情形），
    // 仅保留「单人法定披露页 / 个人同名域名」两个规格例外。
    const companyPhoneKeys = new Set<string>(
      [
        ...(loaded.sellerCtx.companyPhones ?? []),
        ...perAdapter.flatMap((entry) =>
          (entry.companyChannels ?? [])
            .filter((ch) => ch.channel === 'phone' && !ch.phoneExt)
            .map((ch) => ch.value),
        ),
      ]
        .map((phone) => phone.replace(/\D+/gu, ''))
        .filter((digits) => digits.length >= 7),
    );
    if (companyPhoneKeys.size > 0) {
      const companyDomainLower = (loaded.company.domain ?? '').toLowerCase();
      const stripSwitchboardFromContacts = (
        list: ProviderContactRecord[],
        adapterKey: string,
        totalContactsInAdapter: number,
      ): ProviderContactRecord[] => {
        const outList: ProviderContactRecord[] = [];
        for (const contact of list) {
          const isSoleLegal =
            adapterKey !== 'social_presence' &&
            totalContactsInAdapter === 1 &&
            Boolean(contact.sourcePage) &&
            /(?:impressum|mentions[-_]?legales|legal[-_]?notice|aviso[-_]?legal)/iu.test(
              contact.sourcePage!,
            );
          const pKey = normEvalName(contact.fullName);
          const isEponymous =
            adapterKey !== 'social_presence' &&
            Boolean(companyDomainLower) &&
            pKey
              .split(/\s+/u)
              .filter((t) => /^[a-z]{4,}$/u.test(t))
              .some((t) => companyDomainLower.includes(t));
          if (isSoleLegal || isEponymous) {
            outList.push(contact);
            continue;
          }

          // 2026-12-10 第 1 条：仅挨着单人的手机号即使同时用作公司热线也不从该人名下剥离（只剥离共用座机/未知号）
          const remainingAdditional = (contact.additionalPhones ?? []).filter(
            (ap) =>
              Boolean(ap.phoneExt) ||
              ap.phoneType === 'mobile' ||
              !companyPhoneKeys.has(ap.value.replace(/\D+/gu, '')),
          );
          const primaryStripped =
            Boolean(contact.phone) &&
            !contact.phoneExt &&
            contact.phoneType !== 'mobile' &&
            companyPhoneKeys.has(contact.phone!.replace(/\D+/gu, ''));

          let nextContact = contact;
          if (primaryStripped) {
            const [promoted, ...restAdditional] = remainingAdditional;
            const { phone: _p, phoneType: _pt, phoneExt: _pe, additionalPhones: _ap, ...base } =
              contact;
            nextContact = {
              ...base,
              ...(promoted
                ? {
                    phone: promoted.value,
                    ...(promoted.phoneType ? { phoneType: promoted.phoneType } : {}),
                    ...(promoted.phoneExt ? { phoneExt: promoted.phoneExt } : {}),
                  }
                : {}),
              ...(restAdditional.length > 0 ? { additionalPhones: restAdditional } : {}),
            };
          } else if (remainingAdditional.length !== (contact.additionalPhones?.length ?? 0)) {
            const { additionalPhones: _ap, ...base } = contact;
            nextContact = {
              ...base,
              ...(remainingAdditional.length > 0 ? { additionalPhones: remainingAdditional } : {}),
            };
          }

          const hasAnyReachOrTitle =
            Boolean(nextContact.email) ||
            Boolean(nextContact.phone) ||
            Boolean(nextContact.whatsapp) ||
            Boolean(nextContact.linkedin) ||
            Boolean(nextContact.xing) ||
            Boolean(nextContact.additionalPoints?.length) ||
            Boolean(nextContact.title);
          if (hasAnyReachOrTitle) {
            outList.push(nextContact);
          }
        }
        return outList;
      };

      for (const entry of perAdapter) {
        if (
          entry.key !== 'social_presence' &&
          entry.key !== 'public_web' &&
          entry.key !== 'decision_maker'
        ) {
          continue;
        }
        const totalInAdapter =
          entry.contacts.length +
          (entry.additionalContactBatches ?? []).reduce((sum, b) => sum + b.length, 0);
        entry.contacts = stripSwitchboardFromContacts(entry.contacts, entry.key, totalInAdapter);
        if (entry.additionalContactBatches?.length) {
          entry.additionalContactBatches = entry.additionalContactBatches
            .map((batch) => stripSwitchboardFromContacts(batch, entry.key, totalInAdapter))
            .filter((batch) => batch.length > 0);
        }
      }
    }

    const domain = loaded.company.domain;
    const directoryPages = perAdapter.flatMap(entry => entry.directoryEvidence ?? []);
    const websiteSamples: { fullName: string; email: string }[] = [];
    let directoryDomainHasMx = false;
    if (domain) {
      const published = perAdapter
        .filter(({ key }) => key === 'decision_maker' || key === 'public_web')
        .flatMap(({ contacts, additionalContactBatches }) => [
          ...contacts,
          ...(additionalContactBatches ?? []).flat(),
        ])
        .filter((contact) => contact.email && contact.sourcePage &&
          isCompanyWebsitePageUrl(contact.emailSourcePage ?? contact.sourcePage, domain, verifiedWebOriginsOpt));
      const domains = [...new Set(published.flatMap(({ email }) => {
        const host = companyEmailDomain(email!, domain);
        return host ? [host] : [];
      }))].slice(0, 5);
      if (directoryPages.length && !domains.includes(domain)) domains.push(domain);
      if (domains.length && await authorizeExternalAction()) {
        const mx = await Promise.all(domains.map(async (host) => await websiteDomainHasMx(host) ? host : null));
        adapterDiagnostics.websitePublishedEmails = new Set(published.map(({ email }) => email)).size;
        directoryDomainHasMx = mx.includes(domain);
        adapterDiagnostics.websiteMxDomains = mx.filter(Boolean).length;
        const samples = new Map<string, { fullName: string; email: string }>();
        const namesWithEmail = new Set(perAdapter.flatMap(({ contacts, additionalContactBatches }) =>
          [...contacts, ...(additionalContactBatches ?? []).flat()]
            .filter(({ email }) => email)
            .map(({ fullName }) => foldRoleText(fullName)),
        ));
        for (const entry of perAdapter.filter(({ key }) => key === 'decision_maker')) {
          for (const contact of entry.contacts) {
            const { fullName, email, emailSourcePage } = contact;
            if (!email || !emailSourcePage || !isCompanyWebsitePageUrl(emailSourcePage, domain, verifiedWebOriginsOpt) ||
                isPlaceholderContact(contact) || isBusinessRoleMailbox(email) || isRecruitmentMailbox(email) || loaded.suppressedEmails.has(email)) continue;
            samples.set(email, { fullName, email });
          }
        }
        websiteSamples.push(...samples.values());
        let inferred = 0;
        for (const entry of perAdapter) {
          entry.contacts = entry.contacts.map((contact) => {
            const name = foldRoleText(contact.fullName);
            const disqualifiedForInference =
              contact.affiliationStatus === 'FORMER_SUSPECTED' ||
              contact.affiliationStatus === 'PENDING_VERIFY' ||
              Boolean(
                contact.pageBinding &&
                  (contact.pageBinding.status !== 'CURRENT' ||
                    contact.pageBinding.rejected.includes('email')),
              );
            if (
              namesWithEmail.has(name) ||
              isPlaceholderContact(contact) ||
              disqualifiedForInference ||
              !personNameParts(contact.fullName)
            ) {
              return contact;
            }
            const guesses = mx.flatMap((host) => {
              const email = host && inferWebsiteMailbox(contact.fullName, host, [...samples.values()]);
              return email && !loaded.suppressedEmails.has(email) ? [email] : [];
            });
            if (guesses.length !== 1) return contact;
            namesWithEmail.add(name);
            inferred += 1;
            return { ...contact, inferredEmail: guesses[0] };
          });
        }
        adapterDiagnostics.websiteInferredEmails = inferred;
      }
    }

    const writes = new ContactWrites();
    const persisted = await deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
      let platformSkippedSuppressed = 0;
      if (runId && l2) {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'contact-result:' + runId + ':' + input.companyId}, 0))::text AS locked`;
        const prior = await readL2ContactDelta(tx, input.workspaceId, runId, input.companyId);
        if (prior) {
          const contacts = await readAndAuditContactDiscovery(tx, input);
          return { contacts, writeDelta: prior, skippedSuppressed: 0, skippedInvalid: 0 };
        }
      }
      // A savepoint isolates optional source failures while keeping successful
      // projections, access audit and the commit receipt in one transaction.
      if (platformContactProjectionEnabled() && !suppressed) {
        const platformWrites = new ContactWrites();
        await tx.$executeRaw(Prisma.sql`SAVEPOINT contact_platform_projection`);
        try {
          const projected = await projectPlatformContactsForCompany(tx, {
            writes: platformWrites,
            workspaceId: input.workspaceId,
            company: loaded.company,
            includeSourceEntities: true,
            includeChannelCatalog: true,
            lawfulBasis: input.lawfulBasis,
          });
          platformSkippedSuppressed = projected.contactsSuppressed;
          writes.append(platformWrites);
        } catch (error) {
          if (isExecutionControlError(error) || isActivityCancelledError(error)) throw error;
          await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT contact_platform_projection`);
          adapterDiagnostics.platformProjectionFailed = 1;
        }
        await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT contact_platform_projection`);
      }
      // 回执按适配器分批确认（对齐 signals 阶段的 ack-split 先例，2026-10-21）：部分重试会天然
      // 出现「上一 attempt 已确认过的适配器（REPLAYED）」与「本 attempt 首次成功的适配器
      // （APPLIED）」并存在一个批次里；全部回执塞一个批次会抛 DOMAIN_ACK_MIXED_REPLAY_STATE
      // （control）把整个 run 打成失败。每个适配器自己的批次要么全 APPLIED 要么全 REPLAYED。
      // 残留风险：同一适配器在同一次重试里多出全新回执（新页面/新搜索结果）仍可能混合，
      // 与 signals 阶段的现状一致，按失败关闭处理。
      let skippedSuppressed = platformSkippedSuppressed;
      let skippedInvalid = 0;
      const persistAdapter = async (
        transaction: typeof tx,
        pa: (typeof perAdapter)[number],
      ): Promise<null> => {
        // 同一 tx 内顺序 persist：后一 adapter 的 resolve 看得到前一 adapter 刚插入的行 →
        // 同一人经 resolvePersonIdentity 合并（decision_maker 的 email + CH 的 officer_id 落同一条）。
        const res = await persistContactDiscoveryAdapter(transaction, {
          writes,
          workspaceId: input.workspaceId,
          company: loaded.company,
          adapterKey: pa.key,
          contacts: pa.contacts,
          additionalContactBatches: pa.additionalContactBatches,
          companyChannels: pa.companyChannels,
          companyEvidence: pa.companyEvidence,
          publishedNumbers: pa.publishedNumbers,
          companyAttributesPatch: pa.companyAttributesPatch,
          suppressedEmails: loaded.suppressedEmails,
          lawfulBasis: input.lawfulBasis,
          audit: input.audit,
          ...(input.ingestionBatchId ? { ingestionBatchId: input.ingestionBatchId } : {}),
        });
        skippedSuppressed += res.skippedSuppressed;
        skippedInvalid += res.skippedInvalid;
        if (pa.costCents > 0) {
          await transaction.usageLedger.create({
            data: {
              workspaceId: input.workspaceId,
              resourceType: 'provider_call',
              quantity: pa.contacts.length + (pa.additionalContactBatches?.reduce((s, b) => s + b.length, 0) ?? 0),
              costUsd: pa.costCents / 100,
              refType: 'canonical_company',
              refId: loaded.company.id,
              meta: { provider: pa.key, op: 'contact_discovery' },
            },
          });
        }
        return null;
      };
      for (const pa of perAdapter) {
        if (pa.durableReceipts.length === 0) {
          await persistAdapter(tx, pa);
          continue;
        }
        await applyDomainAckConsumerTransactions({
          transaction: tx,
          acknowledgements: pa.durableReceipts.map(({ producerId, receipt }) => ({
            producerId,
            receipt,
            domainAckKey: `contact:${loaded.company.id}:${pa.key}:${receipt.operationId}`,
            domainRevision: receipt.resultDigest,
          })),
          // 同一适配器在重试里可能同时出现「上一 attempt 已确认」与「新抓取」的回执
          // （如进程级熔断在两次 attempt 间清零后补抓的页面）。persist 按身份 upsert/合并、
          // 可安全重放，所以混合态按 APPLIED 处理一次，而不是把整条 run 打成失败。
          onMixed: 'apply',
          apply: (transaction) => persistAdapter(transaction, pa),
          readback: async () => null,
        });
      }
      if (directoryLegacyMailboxEnabled() && domain && directoryDomainHasMx && directoryPages.length && !suppressed) {
        const admitted = await listContactEvidencePages(tx, input.workspaceId, loaded.company.id, domain);
        const current = directoryPages.filter(page => admitted.directoryPages.includes(page.url));
        const records = current.length ? await directoryContactRecords(tx, input.workspaceId, { ...loaded.company, domain }, current, websiteSamples) : [];
        if (records.length) await persistAdapter(tx, { key: 'directory', contacts: records, costCents: 0, durableReceipts: [] });
      }
      if (
        ocrBillingTracker.costMicrousd > 0 &&
        typeof (tx.usageLedger as { create?: unknown }).create === 'function'
      ) {
        // M3：OCR 阶段发生的全部付费邮箱验证成本（含淘汰候选与公司渠道邮箱）统一入账。
        await tx.usageLedger.create({
          data: {
            workspaceId: input.workspaceId,
            resourceType: 'provider_call',
            quantity: Math.max(1, ocrBillingTracker.providerCalls),
            costUsd: ocrBillingTracker.costMicrousd / 1_000_000,
            refType: 'canonical_company',
            refId: loaded.company.id,
            meta: {
              op: 'contact_image_ocr_email_verify',
              providers: [...ocrBillingTracker.providers],
              costMicrousd: ocrBillingTracker.costMicrousd,
            },
          },
        });
      }
      if (
        !incompleteAttempt &&
        perAdapter.length > 0 &&
        typeof (tx.canonicalCompany as { updateMany?: unknown }).updateMany === 'function'
      ) {
        const checkedAt = new Date();
        await tx.canonicalCompany.updateMany({
          where: { id: loaded.company.id, status: { not: 'SUPPRESSED' } },
          data: { contactDiscoveryAttemptedAt: checkedAt },
        });
        await touchCanonicalCompanyLastCheckedAt(tx, {
          workspaceId: input.workspaceId,
          companyId: loaded.company.id,
          checkedAt,
        });
      }
      const contacts = await readAndAuditContactDiscovery(tx, { ...input, companyId: loaded.company.id });
      const writeDelta = writes.summary(contacts.length);
      if (runId && l2) {
        await appendRunEvent(tx as never, {
          workspaceId: input.workspaceId, runId, type: 'company_enrichment_observed',
          payload: { stage: CONTACT_COMMIT_STAGE, companyId: input.companyId, writeDelta },
        });
      }
      return {
        contacts,
        writeDelta,
        skippedSuppressed,
        skippedInvalid,
        ...(Object.keys(adapterDiagnostics).length ? { diagnostics: adapterDiagnostics } : {}),
      };
    });
    input.writes?.append(writes);
    return persisted;
  }

interface ImageOcrVerificationBillingTracker {
  providerCalls: number;
  costMicrousd: number;
  providers: Set<string>;
}

function withAbortableTimeout<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () =>
      done(() => reject(signal?.reason ?? new DOMException('Image OCR verify aborted', 'AbortError')));
    const timer = setTimeout(
      () => done(() => reject(new DOMException('Image OCR verify timeout', 'TimeoutError'))),
      timeoutMs,
    );
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    work().then(
      (value) => done(() => resolve(value)),
      (err) => done(() => reject(err)),
    );
  });
}

function isQuotaOrAuthError(error: string | null | undefined): boolean {
  return Boolean(error && /(?:quota|credit|insufficient|unauth|forbidden|401|402|403)/iu.test(error));
}

function isRateLimitError(error: string | null | undefined): boolean {
  return Boolean(error && /(?:rate_limit|429|too_many_requests)/iu.test(error));
}

/**
 * 为图片 OCR 邮箱候选构造受治理的邮箱验证器（M3 + M9）：
 *  - 先过禁联（邮箱/域）与邮箱验证门（遵循 `resolveEmailVerificationPolicy()`，默认允许无单条 LIA 验证，显式配 `false|0|no|off` 时关闭）；
 *  - 付费外部验证器必须先过 `data_provider`/`source_policy` 门和熔断检查，且可用数量 ≥ 2（满足双正票规则）才发起调用，
 *    每地址 `maxCalls=2`，每步记录熔断结果（含 `rate_limited` / 配额冷却）并累计 `costMicrousd` 记账，
 *    同时把完整验证步骤随 VALID 结果返回给持久化层同步落 `contact_point_verification_event` 与 VALID 状态，避免后续重复付费；
 *  - 可用外部付费验证器 < 2 时不调用付费验证，回退经 ToolBroker 治理的 `smtp_self`；均不可用时 fail-closed 返回 RISKY；
 *  - 每次调用受独立超时与 OCR 阶段 `signal` 约束，可随时中断。
 */
export function createCompanyImageOcrEmailVerifier(args: {
  workspaceId: string;
  runId: string;
  lawfulBasis?: LawfulBasis;
  suppressedEmails: Set<string>;
  suppressedDomains: Set<string>;
  authorizeExternalAction: () => Promise<boolean>;
  onDurableReceipt: (producerId: string, receipt: DurableExecutionReceipt) => void;
  smtpVerifier?: EmailVerificationAdapter;
  externalVerifiers: EmailVerificationProvider[];
  catchAllResolver: EmailVerificationProvider | null;
  circuits?: CircuitBreakerStore;
  billing?: ImageOcrVerificationBillingTracker;
}): ContactImageEmailVerifier {
  return async (email: string, signal?: AbortSignal) => {
    if (signal?.aborted) {
      return { status: 'RISKY', providerKey: 'aborted', detail: 'ocr_stage_aborted', stopGroup: true };
    }
    const normalized = canonicalizeSuppressionValue('email', email);
    const domain = normalized ? canonicalizeSuppressionValue('domain', normalized.split('@')[1]) : null;
    const suppressed =
      !normalized ||
      args.suppressedEmails.has(normalized) ||
      Boolean(domain && args.suppressedDomains.has(domain));
    const gate = evaluateEmailGate({
      email: normalized ?? email,
      lawfulBasis: args.lawfulBasis,
      suppressed,
      policy: resolveEmailVerificationPolicy(),
    });
    if (!gate.allowed) {
      return { status: 'BLOCKED', providerKey: 'compliance_gate', detail: gate.reason };
    }
    if (gate.kind === 'invalid') {
      return { status: 'INVALID', providerKey: 'syntax', detail: gate.reason };
    }
    const emailKind: 'role' | 'personal' = gate.kind;
    if (!(await args.authorizeExternalAction())) {
      return {
        status: 'BLOCKED',
        providerKey: 'compliance_gate',
        detail: 'suppression_action_gate',
        stopGroup: true,
      };
    }

    // M3：筛选熔断放行的外部付费验证器；按双正票规则，少于 2 家时绝不白花钱调付费验证。
    const checkNow = new Date();
    const openCheckedExternal: EmailVerificationProvider[] = [];
    for (const provider of args.externalVerifiers) {
      if (args.circuits) {
        const state = await args.circuits.load(provider.key).catch(() => null);
        if (state && !circuitAllowsCall(state, checkNow)) continue;
      }
      openCheckedExternal.push(provider);
    }

    let allowedCatchAllResolver = args.catchAllResolver;
    if (allowedCatchAllResolver && args.circuits) {
      const state = await args.circuits.load(allowedCatchAllResolver.key).catch(() => null);
      if (state && !circuitAllowsCall(state, checkNow)) {
        allowedCatchAllResolver = null;
      }
    }

    if (openCheckedExternal.length >= 2) {
      const outcome = await withAbortableTimeout(
        () =>
          runVerificationWaterfall({
            email: normalized!,
            providers: openCheckedExternal,
            catchAllResolver: allowedCatchAllResolver,
            workspaceId: args.workspaceId,
            runId: args.runId,
            authorizeExternalAction: args.authorizeExternalAction,
            maxCalls: MAX_OCR_EMAIL_VERIFICATION_CALLS_PER_ADDRESS,
            beforeCall: async (provider) => {
              if (signal?.aborted) {
                throw signal.reason ?? new DOMException('OCR verify aborted', 'AbortError');
              }
              if (args.circuits) {
                const state = await args.circuits.load(provider.key).catch(() => null);
                if (state && !circuitAllowsCall(state, new Date())) {
                  throw new Error(`circuit_open:${provider.key}`);
                }
              }
            },
          }),
        CONTACT_IMAGE_OCR_EMAIL_VERIFY_TIMEOUT_MS,
        signal,
      );

      // M3：逐步写熔断与成本累计（含 rate_limited / 配额冷却）
      const circuitNow = new Date();
      let sawRateLimit = false;
      for (const step of outcome.steps) {
        if (isRateLimitError(step.result.error)) sawRateLimit = true;
        if (args.circuits) {
          const prev = await args.circuits.load(step.providerKey).catch(() => null);
          if (prev) {
            const next = applyCircuitOutcome(
              prev,
              step.result.error === null ? 'success' : 'failure',
              circuitNow,
              isQuotaOrAuthError(step.result.error)
                ? { immediateOpenMs: CIRCUIT_QUOTA_OPEN_MS }
                : undefined,
            );
            await args.circuits.save(step.providerKey, next).catch(() => undefined);
          }
        }
        if (args.billing) {
          args.billing.providers.add(step.providerKey);
        }
      }
      if (args.billing && outcome.steps.length > 0) {
        args.billing.providerCalls += outcome.providerCalls;
        args.billing.costMicrousd += outcome.costMicrousd;
      }

      const providerKey = outcome.steps.map((step) => step.providerKey).join('+') || 'verification_waterfall';
      const lastGoodStep =
        [...outcome.steps].reverse().find((step) => step.result.error === null) ??
        outcome.steps[outcome.steps.length - 1];

      if (outcome.resolved.state === 'VALID' && outcome.steps.length > 0) {
        const steps: ImageOcrEmailVerificationStepRecord[] = outcome.steps.map((step, index) => {
          const isLast = index === outcome.steps.length - 1;
          return {
            providerKey: step.providerKey,
            method: step.result.method === 'smtp_rcpt' ? 'smtp_rcpt' : 'third_party_api',
            verdict: eventVerdictFromProviderResult(step.result),
            detail:
              `${step.result.detail}${step.result.error ? `;error=${step.result.error}` : ''}` +
              (isLast ? `;resolved=${outcome.resolved.state}/${outcome.resolved.reason}` : ''),
            catchAll: step.result.catchAll,
            catchAllClass: step.result.catchAllClass,
            score: scoreEmailPoint({
              state: step.result.state,
              catchAllClass: step.result.catchAllClass,
            }),
            costMicrousd: step.result.costMicrousd,
            latencyMs: step.result.latencyMs,
          };
        });
        const verificationRecord: ImageOcrEmailVerificationRecord = {
          verifiedAtIso: circuitNow.toISOString(),
          providerKey: lastGoodStep?.providerKey ?? providerKey,
          method: lastGoodStep?.result.method === 'smtp_rcpt' ? 'smtp_rcpt' : 'third_party_api',
          catchAll: lastGoodStep?.result.catchAll ?? 'not_catch_all',
          catchAllClass: outcome.resolved.catchAllClass,
          resolvedReason: outcome.resolved.reason,
          costMicrousd: outcome.costMicrousd,
          steps,
        };
        return {
          status: 'VALID',
          providerKey,
          method: verificationRecord.method,
          detail: outcome.resolved.reason,
          verificationRecord,
        };
      }

      if (outcome.resolved.state === 'INVALID') {
        return {
          status: 'INVALID',
          providerKey,
          method: 'third_party_api',
          detail: outcome.resolved.reason,
        };
      }

      const isCatchAll =
        outcome.resolved.state === 'CATCH_ALL_RISKY' ||
        outcome.steps.some((step) => step.result.acceptAll === true || step.result.state === 'CATCH_ALL_RISKY');
      return {
        status: 'RISKY',
        providerKey,
        method: 'third_party_api',
        detail: outcome.resolved.reason,
        stopGroup: isCatchAll || sawRateLimit || outcome.stopReason === 'provider_error',
        domainCatchAll: isCatchAll,
      };
    }

    if (args.smtpVerifier) {
      const verdict = await withAbortableTimeout(
        () =>
          args.smtpVerifier!.verifyEmail(normalized!, {
            workspaceId: args.workspaceId,
            runId: args.runId,
            kind: emailKind,
            lawfulBasis: gate.lawfulBasis ?? args.lawfulBasis,
            suppressed: false,
            authorizeExternalAction: args.authorizeExternalAction,
            onDurableReceipt: args.onDurableReceipt,
          }),
        CONTACT_IMAGE_OCR_EMAIL_VERIFY_TIMEOUT_MS,
        signal,
      );
      const isCatchAll = Boolean(verdict.detail && /catch_all|accept_all/iu.test(verdict.detail));
      const nowIso = new Date().toISOString();
      const verificationRecord: ImageOcrEmailVerificationRecord | undefined =
        verdict.status === 'VALID'
          ? {
              verifiedAtIso: nowIso,
              providerKey: args.smtpVerifier.key,
              method: 'smtp_rcpt',
              catchAll: 'not_catch_all',
              catchAllClass: 'not_catch_all',
              resolvedReason: verdict.detail ?? 'smtp_valid',
              costMicrousd: Math.max(0, Math.round((verdict.costCents ?? 0) * 10_000)),
              steps: [
                {
                  providerKey: args.smtpVerifier.key,
                  method: 'smtp_rcpt',
                  verdict: 'valid',
                  detail: verdict.detail ?? 'smtp_valid',
                  catchAll: 'not_catch_all',
                  catchAllClass: 'not_catch_all',
                  score: scoreEmailPoint({ state: 'VALID', catchAllClass: 'not_catch_all' }),
                  costMicrousd: Math.max(0, Math.round((verdict.costCents ?? 0) * 10_000)),
                  latencyMs: null,
                },
              ],
            }
          : undefined;
      return {
        status: verdict.status,
        providerKey: args.smtpVerifier.key,
        method: 'smtp_rcpt',
        detail: verdict.detail,
        stopGroup: verdict.status === 'RISKY' && isCatchAll,
        domainCatchAll: verdict.status === 'RISKY' && isCatchAll,
        ...(verificationRecord ? { verificationRecord } : {}),
      };
    }

    return {
      status: 'RISKY',
      providerKey: 'none',
      detail: 'no_email_verifier_enabled',
      stopGroup: true,
    };
  };
}
