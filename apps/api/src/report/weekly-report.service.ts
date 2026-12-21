import { ContentEvidenceService } from '../company/content-evidence.service';
import { draftRunId, OutreachDraftEvidence, type DraftSeller } from '../lead/outreach-draft-evidence';
import { isPendingImageContact } from '../discovery/contact-image-ocr/config';
import { representativeLeadWhere } from '../lead/lead-query-hygiene';
import { loadManufacturerProofExpiries } from '../lead/manufacturer-proof-validity';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/request-context';
import { exportRightsContextForLead } from '../compliance/data-rights.context';
import { globalSuppressedEmailFacts } from '../outreach/outreach-dnc.service';
import { DataRightsService, type PolicyDecisionEntry } from '../compliance/data-rights.service';
import type { DataRightsDecision } from '../compliance/data-rights.types';
import { isSyntheticDiscoveryProvenance } from '../discovery/evidence-license';
import { isMergedContactPlaceholder } from '../discovery/providers/contact-quality-filter';
import { reachableCompanyContactPoints } from '../discovery/company-contact-points';
import {
  ACTIVE_EMAIL_SIGNAL_KINDS,
  buildChannelSuppressionLookup,
  buildPersonalEmailSuppressionLookup,
  resolveEmailSuppression,
  emailSuppressionReasonPriority,
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
} from '../discovery/suppression-value';
import { computeValidUntil } from '../lead/lead-qualified-snapshot';
import { PrismaService } from '../prisma/prisma.service';
import {
  matchesFromJson,
  reconcileReviewState,
  SanctionsScreeningService,
  storedScreeningBlocks,
  type ScreenResult,
} from '../sanctions/sanctions-screening.service';
import { encodeCsv, type CsvValue } from './csv';
import { isoWeekOf, parseIsoWeek, type IsoWeekRange } from './iso-week';
import {
  WEEKLY_REPORT_COLUMNS,
  weeklyReportRow,
  type WeeklyReportRowInput,
  type WeeklyReportSanctionsStatus,
} from './weekly-report-row';
import { parseWeeklyFeedbackCsv, type FeedbackRejectionReason } from './weekly-feedback';
import {
  buildBattleCsvRow,
  renderBattleCsvFromRows,
  type BattleCsvRow,
  type BattleDecisionMaker,
  type BattleJudgmentRecord,
} from './battle-csv-builder';
import { battleProductSummary, loadBattleSellerContext } from './battle-seller-context';
import { filterReachableCompanyChannels, loadCompanyContactChannels } from '../discovery/company-channels';
import { loadEmailDerivedNamePendingContactIds } from '../discovery/contact-name-review';
import type { LeadPackageCompanySignal } from '../signals/enrichment-signal-projection';

/** A week's accepted leads are reviewed by hand; more than this is refused, never truncated. */
export const WEEKLY_REPORT_MAX_LEADS = 1_000;

/** Lead states that still mean "delivered": accepted, and possibly followed up since. */
const DELIVERED_LEAD_STATUSES = ['QUALIFIED', 'CONTACTED', 'CONVERTED'] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const TRANSACTION = { maxWait: 5_000, timeout: 30_000 } as const;

export interface WeeklyReportRequest {
  icpId?: unknown;
  week?: unknown;
}

export interface BattleCsvReportRequest {
  icpId?: unknown;
  week?: unknown;
  maskEmails?: unknown;
  /** delivered（默认，仅 QUALIFIED/CONTACTED/CONVERTED）或 reviewable（含待复核的 match 线索）。 */
  scope?: unknown;
}

export interface BattleCsvReport {
  readonly reportId: string;
  readonly week: string;
  readonly icpId: string;
  readonly csv: string;
  readonly rows: number;
  readonly withheld: WeeklyReport['withheld'];
}

export interface WeeklyReport {
  /** Correlation id of this export's policy_decision_log rows. */
  readonly reportId: string;
  readonly week: string;
  readonly icpId: string;
  /** UTF-8 CSV with BOM. */
  readonly csv: string;
  readonly rows: number;
  readonly withheld: {
    /** DataRights EXPORT denied (suppressed, or no evidence). */
    readonly rights: number;
    /** Unresolved sanctions hit (persisted or live): never delivered. */
    readonly sanctions: number;
    /** Historical synthetic provenance: never product data. */
    readonly quarantined: number;
  };
}

export interface WeeklyFeedbackResult {
  /** Rows appended to lead_outcome for leads of this workspace. */
  readonly accepted: number;
  /** Rows refused, with their line in the uploaded file and a stable reason. */
  readonly rejected: readonly { readonly line: number; readonly reason: FeedbackRejectionReason | 'UNKNOWN_LEAD' }[];
  /** Rows with no customer column filled (the untouched template lines). */
  readonly skipped: number;
}

type Tx = Prisma.TransactionClient;
interface ReportLead {
  fitReasons: Prisma.JsonValue;
  id: string;
  canonicalCompanyId: string;
  fitVerdict: string | null;
  scoreDetail: Prisma.JsonValue;
  queue: string;
  totalScore: number | null;
  scores: Prisma.JsonValue;
  /** The latest decision only (ordered newest first, take 1). */
  decisions: { action: string; createdAt: Date }[];
}
interface DeliveredLead extends ReportLead {
  /** When the accept that puts the lead in this week's report was made. */
  acceptedAt: Date;
}
interface ReportCompany {
  id: string;
  name: string;
  domain: string | null;
  country: string | null;
  status: string;
  attributes: Prisma.JsonValue;
}
interface PriorScreening {
  status: string;
  reviewState: string;
  matches: Prisma.JsonValue;
}
type ReportFacts = Awaited<ReturnType<WeeklyReportService['loadFacts']>>;

function invalid(message: string): BadRequestException {
  return new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

function groupBy<T, K>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const list = groups.get(key(item));
    if (list) list.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}

/**
 * A lead belongs to the week of its latest decision when that decision is an accept: a lead that
 * was rejected and accepted again is listed once, in the week of the last accept.
 */
function deliveredInWeek(lead: ReportLead, range: IsoWeekRange): DeliveredLead | null {
  const latest = lead.decisions[0];
  if (!latest || latest.action !== 'accept') return null;
  const at = latest.createdAt.getTime();
  if (at < range.start.getTime() || at >= range.end.getTime()) return null;
  return { ...lead, acceptedAt: latest.createdAt };
}

/**
 * Same rule as the accept-time fifth gate (LeadService.decide): a persisted hit blocks unless a
 * person cleared it as a false positive, and a live hit blocks unless every match was already
 * cleared. Not screened when the gate is off and nothing was ever recorded.
 */
export function sanctionsDelivery(
  prior: PriorScreening | undefined,
  live: ScreenResult,
): { blocking: true } | { blocking: false; status: WeeklyReportSanctionsStatus } {
  const priorBlocking = storedScreeningBlocks(prior);
  const liveBlocking =
    live.status === 'potential_match' &&
    reconcileReviewState(
      prior ? { reviewState: prior.reviewState, matches: matchesFromJson(prior.matches) } : null,
      live.matches,
    ) !== 'cleared_false_positive';
  if (priorBlocking || liveBlocking) return { blocking: true };
  if (prior?.reviewState === 'cleared_false_positive' && prior.status === 'potential_match') {
    return { blocking: false, status: 'cleared_false_positive' };
  }
  return { blocking: false, status: prior || live.status !== 'not_screened' ? 'clear' : 'not_screened' };
}

/**
 * EXPORT denied by a gate that runs before the DataRights engine (quarantine, sanctions). Shaped
 * like the engine's own pre-rule denials (`suppressed`, `no_evidence`): no rule id, empty version.
 */
function gateDenial(reason: 'synthetic_quarantined' | 'sanctions_hold'): DataRightsDecision {
  return {
    effect: 'DENY',
    allowed: false,
    reason,
    ruleId: null,
    ruleVersion: '',
    requiresLawfulBasis: false,
    article14NoticeRequired: false,
  };
}

/**
 * BI-22 weekly report (design §5, L4-lite): one CSV row per lead of the ICP whose latest decision
 * is an accept in the ISO week. Reads happen in one short transaction; sanctions screening (CPU on
 * the in-memory index) and the per-row decisions run outside it; every decision — exported, denied
 * by DataRights, or withheld for sanctions or synthetic provenance — is then written to
 * policy_decision_log in its own transaction, and the CSV is returned only after that commits.
 * Alongside company-level facts and company contact links it reads the company's named decision
 * makers (M4: canonical_contact + contact_point) for the dedicated 决策人 column — only for rows
 * whose EXPORT decision allowed the lead, and with suppressed emails/domains filtered out.
 */
@Injectable()
export class WeeklyReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dataRights: DataRightsService,
    private readonly sanctions: SanctionsScreeningService,
  ) {}

  async weekly(ctx: RequestContext, request: WeeklyReportRequest): Promise<WeeklyReport> {
    const { icpId } = request;
    if (typeof icpId !== 'string' || !UUID.test(icpId)) throw invalid('icpId must be a UUID');
    const week = request.week === undefined || request.week === '' ? isoWeekOf(new Date()) : request.week;
    const range = typeof week === 'string' ? parseIsoWeek(week) : null;
    if (!range) throw invalid('week must be an ISO week such as 2026-W42');
    const reportId = randomUUID();

    const snapshot = await this.prisma.withWorkspace(
      ctx.workspaceId,
      (tx) => this.read(tx, ctx, icpId, range),
      TRANSACTION,
    );
    const built = snapshot ? this.buildRows(ctx, reportId, snapshot.leads, snapshot.facts) : null;
    if (built && built.decisions.length > 0) {
      await this.prisma.withWorkspace(
        ctx.workspaceId,
        (tx) => this.dataRights.logDecisions(tx, ctx.workspaceId, built.decisions),
        TRANSACTION,
      );
    }
    return {
      reportId,
      week: range.week,
      icpId,
      csv: encodeCsv(WEEKLY_REPORT_COLUMNS, built?.rows ?? []),
      rows: built?.rows.length ?? 0,
      withheld: built?.withheld ?? { rights: 0, sanctions: 0, quarantined: 0 },
    };
  }

  /**
   * 20 列受审计多通道作战清表（Batch 1.4-C + Batch 1.8A 升级）：
   * 复用与周报完全一致的 DataRights EXPORT 判定留痕、制裁拦截、合成隔离与抑制过滤。
   * `week` 缺省时导出该 ICP 下全部已交付线索（QUALIFIED/CONTACTED/CONVERTED，上限 WEEKLY_REPORT_MAX_LEADS）；
   * 传 `week` 时仅导出该 ISO 周 accept 的线索。
   */
  async battleCsv(ctx: RequestContext, request: BattleCsvReportRequest): Promise<BattleCsvReport> {
    const { icpId } = request;
    if (typeof icpId !== 'string' || !UUID.test(icpId)) throw invalid('icpId must be a UUID');
    const hasWeek = typeof request.week === 'string' && request.week.trim().length > 0;
    const range = hasWeek ? parseIsoWeek(String(request.week).trim()) : null;
    if (hasWeek && !range) throw invalid('week must be an ISO week such as 2026-W42');
    const maskEmails = request.maskEmails === true || request.maskEmails === 'true' || request.maskEmails === '1';
    const rawScope = typeof request.scope === 'string' ? request.scope.trim().toLowerCase() : 'delivered';
    if (rawScope !== 'delivered' && rawScope !== 'reviewable') {
      throw invalid('scope must be delivered or reviewable');
    }
    const reportId = randomUUID();

    const snapshot = await this.prisma.withWorkspace(
      ctx.workspaceId,
      (tx) => this.readForBattleCsv(tx, ctx, icpId, range, rawScope),
      TRANSACTION,
    );
    const built = snapshot ? this.buildBattleRows(ctx, reportId, snapshot) : null;
    if (built && built.decisions.length > 0) {
      await this.prisma.withWorkspace(
        ctx.workspaceId,
        (tx) => this.dataRights.logDecisions(tx, ctx.workspaceId, built.decisions),
        TRANSACTION,
      );
    }
    return {
      reportId,
      week: range?.week ?? 'all',
      icpId,
      csv: renderBattleCsvFromRows(built?.rows ?? [], maskEmails),
      rows: built?.rows.length ?? 0,
      withheld: built?.withheld ?? { rights: 0, sanctions: 0, quarantined: 0 },
    };
  }

  /**
   * BI-23（设计 §6）：客户填好的周报 CSV 原样上传回来。按线索 ID 匹配本工作区的线索，
   * 逐行校验后只追加写 `lead_outcome`（source = customer）。空行跳过，坏行计数拒绝；
   * 文件缺「线索 ID」列时整份拒绝，不做部分解析。
   */
  async recordFeedback(
    ctx: RequestContext,
    request: { readonly csv?: unknown },
  ): Promise<WeeklyFeedbackResult> {
    if (typeof request.csv !== 'string' || request.csv.length === 0) {
      throw invalid('csv must be a non-empty text/csv body');
    }
    const parsed = parseWeeklyFeedbackCsv(request.csv);
    if (parsed.fatal === 'FEEDBACK_TOO_LARGE') {
      throw new UnprocessableEntityException({
        error: {
          code: 'FEEDBACK_TOO_LARGE',
          message: 'the uploaded CSV has more rows than one weekly export can carry',
        },
      });
    }
    if (parsed.fatal !== null) {
      throw new BadRequestException({
        error: {
          code: parsed.fatal,
          message: 'the uploaded CSV must carry the 线索 ID column of the weekly export',
        },
      });
    }
    if (parsed.rows.length === 0) {
      return { accepted: 0, rejected: parsed.rejected, skipped: parsed.skipped };
    }
    return this.prisma.withWorkspace(
      ctx.workspaceId,
      async (tx) => {
        // UUIDs compare case-insensitively in Postgres but the rows come back lower-case: normalise
        // before matching, so an upper-cased id in a spreadsheet still finds its lead.
        const leadIds = [...new Set(parsed.rows.map((row) => row.leadId.toLowerCase()))];
        // Feedback is about delivered leads: the lead must have been accepted at least once, so a
        // crafted file cannot attach outcomes to never-delivered leads — while a lead re-decided
        // after its week was exported keeps its feedback.
        const leads = await tx.lead.findMany({
          where: { id: { in: leadIds }, decisions: { some: { action: 'accept' } } },
          select: { id: true },
        });
        const known = new Set(leads.map((lead) => lead.id.toLowerCase()));
        const accepted = parsed.rows.filter((row) => known.has(row.leadId.toLowerCase()));
        const rejected = [
          ...parsed.rejected,
          ...parsed.rows
            .filter((row) => !known.has(row.leadId.toLowerCase()))
            .map((row) => ({ line: row.line, reason: 'UNKNOWN_LEAD' as const })),
        ].sort((left, right) => left.line - right.line);
        if (accepted.length > 0) {
          await tx.leadOutcome.createMany({
            data: accepted.map((row) => ({
              workspaceId: ctx.workspaceId,
              leadId: row.leadId.toLowerCase(),
              relevance: row.relevance,
              willingToContact: row.willingToContact,
              reasonCode: row.reasonCode,
              note: row.note,
              contacted: row.contacted,
              source: 'customer',
            })),
          });
        }
        return { accepted: accepted.length, rejected, skipped: parsed.skipped };
      },
      TRANSACTION,
    );
  }

  /** The week's delivered leads and their facts; null when the week has none. */
  private async read(tx: Tx, ctx: RequestContext, icpId: string, range: IsoWeekRange) {
    const icp = await tx.icpDefinition.findUnique({ where: { id: icpId }, select: { id: true } });
    if (!icp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });

    const candidates: ReportLead[] = await tx.lead.findMany({
      where: {
        icpId,
        status: { in: [...DELIVERED_LEAD_STATUSES] },
        decisions: {
          some: { action: 'accept', createdAt: { gte: range.start, lt: range.end } },
          none: { createdAt: { gte: range.end } },
        },
      },
      select: {
        id: true,
        canonicalCompanyId: true,
        fitVerdict: true,
        fitReasons: true,
        scoreDetail: true,
        queue: true,
        totalScore: true,
        scores: true,
        decisions: {
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 1,
          select: { action: true, createdAt: true },
        },
      },
      orderBy: [{ totalScore: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
      take: WEEKLY_REPORT_MAX_LEADS + 1,
    });
    if (candidates.length > WEEKLY_REPORT_MAX_LEADS) {
      throw new UnprocessableEntityException({
        error: {
          code: 'WEEKLY_REPORT_TOO_LARGE',
          message: `more than ${WEEKLY_REPORT_MAX_LEADS} leads were accepted in ${range.week}`,
        },
      });
    }
    const leads = candidates.flatMap((lead) => deliveredInWeek(lead, range) ?? []);
    if (leads.length === 0) return null;
    return { leads, facts: await this.loadFacts(tx, ctx, icpId, leads) };
  }

  private async readForBattleCsv(
    tx: Tx,
    ctx: RequestContext,
    icpId: string,
    range: IsoWeekRange | null,
    scope: 'delivered' | 'reviewable' = 'delivered',
  ) {
    const icp = await tx.icpDefinition.findUnique({
      where: { id: icpId },
      select: { id: true, companyId: true },
    });
    if (!icp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });

    const where: Prisma.LeadWhereInput =
      scope === 'reviewable'
        ? {
            icpId,
            OR: [
              { status: { in: [...DELIVERED_LEAD_STATUSES] } },
              { status: 'REVIEW', fitVerdict: 'match', AND: representativeLeadWhere() },
            ],
          }
        : {
            icpId,
            status: { in: [...DELIVERED_LEAD_STATUSES] },
            ...(range
              ? {
                  decisions: {
                    some: { action: 'accept', createdAt: { gte: range.start, lt: range.end } },
                    none: { createdAt: { gte: range.end } },
                  },
                }
              : {}),
          };
    const candidates: ReportLead[] = await tx.lead.findMany({
      where,
      select: {
        id: true,
        canonicalCompanyId: true,
        fitVerdict: true,
        fitReasons: true,
        scoreDetail: true,
        queue: true,
        totalScore: true,
        scores: true,
        decisions: {
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 1,
          select: { action: true, createdAt: true },
        },
      },
      orderBy: [{ totalScore: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
      take: WEEKLY_REPORT_MAX_LEADS + 1,
    });
    if (candidates.length > WEEKLY_REPORT_MAX_LEADS) {
      throw new UnprocessableEntityException({
        error: {
          code: 'WEEKLY_REPORT_TOO_LARGE',
          message: `more than ${WEEKLY_REPORT_MAX_LEADS} leads matched for battle-csv export`,
        },
      });
    }
    const leads: DeliveredLead[] = range
      ? candidates.flatMap((lead) => deliveredInWeek(lead, range) ?? [])
      : candidates.map((lead) => ({ ...lead, acceptedAt: lead.decisions[0]?.createdAt ?? new Date() }));
    if (leads.length === 0) return null;

    const productsByLead = new Map<string, string>();
    const facts = await this.loadFacts(tx, ctx, icpId, leads, productsByLead);
    const companyIds = [...new Set(leads.map((lead) => lead.canonicalCompanyId))];
    const battleContacts = await tx.canonicalContact.findMany({
      where: { companyId: { in: companyIds } },
      select: {
        id: true,
        companyId: true,
        fullName: true,
        title: true,
        department: true,
        contactPoints: {
          select: {
            type: true,
            value: true,
            status: true,
            verificationState: true,
            sourceType: true,
            verificationMethod: true,
            pageLocation: true,
          },
        },
      },
      orderBy: [{ companyId: 'asc' }, { fullName: 'asc' }],
    });
    const contactIds = battleContacts.map((c) => c.id);
    const derivedPendingContactIds = await loadEmailDerivedNamePendingContactIds(tx, contactIds);
    const judgmentRows =
      companyIds.length > 0 &&
      typeof (tx as { judgmentRecord?: { findMany?: unknown } }).judgmentRecord?.findMany === 'function'
        ? await tx.judgmentRecord.findMany({
            where: { icpId, canonicalCompanyId: { in: companyIds } },
            distinct: ['canonicalCompanyId'],
            select: { canonicalCompanyId: true, verdict: true, criteria: true },
            orderBy: [{ canonicalCompanyId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
            take: companyIds.length,
          })
        : [];
    const latestJudgmentByCompany = new Map<string, BattleJudgmentRecord>();
    for (const row of judgmentRows) {
      if (!latestJudgmentByCompany.has(row.canonicalCompanyId)) {
        latestJudgmentByCompany.set(row.canonicalCompanyId, {
          verdict: row.verdict,
          criteria: row.criteria,
        });
      }
    }
    const signalRows =
      companyIds.length > 0 &&
      typeof (tx as { companySignal?: { findMany?: unknown } }).companySignal?.findMany === 'function'
        ? await tx.companySignal.findMany({
            where: {
              companyId: { in: companyIds },
              // Both streaming rows use page_change. Keep a careers link from displacing a job in distinct.
              NOT: { providerKey: 'streaming_website', ingestKey: { contains: ':careers:' } },
            },
            distinct: ['companyId', 'providerKey', 'signalKind'],
            select: {
              companyId: true,
              providerKey: true,
              signalKind: true,
              sourceUrl: true,
              title: true,
              excerpt: true,
              observedAt: true,
              ingestKey: true,
            },
            orderBy: [
              { companyId: 'asc' },
              { providerKey: 'asc' },
              { signalKind: 'asc' },
              { observedAt: 'desc' },
              { id: 'desc' },
            ],
            take: companyIds.length * 6,
          })
        : [];
    const signalsByCompany = new Map<string, LeadPackageCompanySignal[]>();
    for (const row of signalRows) {
      if (!row.companyId) continue;
      const list = signalsByCompany.get(row.companyId) ?? [];
      list.push(row);
      signalsByCompany.set(row.companyId, list);
    }
    for (const list of signalsByCompany.values()) {
      list.sort((a, b) => Date.parse(String(b.observedAt)) - Date.parse(String(a.observedAt)));
    }
    const sellerContext = await loadBattleSellerContext(tx, {
      companyId: icp.companyId,
    });

    const battleDecisionMakers = new Map<string, BattleDecisionMaker[]>();
    for (const c of battleContacts) {
      const safePoints = c.contactPoints
        .filter((p) => {
          if (p.type !== 'email') return true;
          const email = canonicalizeSuppressionValue('email', p.value);
          const domain = email ? canonicalizeSuppressionValue('domain', email.split('@')[1]) : null;
          return Boolean(email && !(domain && facts.suppressedDomains.has(domain)));
        })
        .map((p) => {
          if (p.type === 'email' || p.type === 'phone' || p.type === 'whatsapp') {
            const exact = facts.lookupChannelSuppression(p.type, p.value);
            const restriction = p.type === 'email'
              ? resolveEmailSuppression(exact, facts.personalEmailSuppression(c.contactPoints, p.value))
              : exact;
            return restriction.suppressed ? { ...p, suppressed: true, suppressionReason: restriction.reason } : p;
          }
          return p;
        })
        .sort((a, b) => {
          const left = a.type === 'email' && 'suppressionReason' in a ? a.suppressionReason : null;
          const right = b.type === 'email' && 'suppressionReason' in b ? b.suppressionReason : null;
          return emailSuppressionReasonPriority(left) - emailSuppressionReasonPriority(right) ||
            (left ?? '').localeCompare(right ?? '');
        });
      const list = battleDecisionMakers.get(c.companyId) ?? [];
      list.push({
        id: c.id,
        fullName: c.fullName,
        nameDerivedPendingReview: derivedPendingContactIds.has(c.id),
        title: c.title,
        department: c.department,
        points: safePoints,
      });
      battleDecisionMakers.set(c.companyId, list);
    }

    return {
      leads,
      facts,
      battleDecisionMakers,
      latestJudgmentByCompany,
      signalsByCompany,
      sellerName: sellerContext.sellerName,
      productsByLead,
      sellerInboundFooter: sellerContext.sellerInboundFooter,
    };
  }

  private buildBattleRows(
    ctx: RequestContext,
    reportId: string,
    snapshot: NonNullable<Awaited<ReturnType<WeeklyReportService['readForBattleCsv']>>>,
  ) {
    const rows: BattleCsvRow[] = [];
    const decisions: PolicyDecisionEntry[] = [];
    const withheld = { rights: 0, sanctions: 0, quarantined: 0 };
    const screen = this.memoizedScreen();
    const { leads, facts } = snapshot;

    for (const lead of leads) {
      const company = facts.companies.get(lead.canonicalCompanyId);
      if (!company) continue;
      const evidence = facts.evidence.get(company.id) ?? [];
      const provenance = facts.provenance.get(company.id) ?? [];
      const rightsContext = exportRightsContextForLead({
        country: company.country,
        suppressed: company.status === 'SUPPRESSED' || facts.isListed(company),
        hasEvidence: evidence.length > 0,
      });
      const meta = { subjectType: 'lead', subjectId: lead.id, actorId: ctx.userId, correlationId: reportId };
      if (provenance.some(isSyntheticDiscoveryProvenance)) {
        withheld.quarantined += 1;
        decisions.push({ ctx: rightsContext, decision: gateDenial('synthetic_quarantined'), meta });
        continue;
      }
      const sanctions = sanctionsDelivery(facts.screenings.get(company.id), screen(company));
      if (sanctions.blocking) {
        withheld.sanctions += 1;
        decisions.push({ ctx: rightsContext, decision: gateDenial('sanctions_hold'), meta });
        continue;
      }
      const decision = this.dataRights.evaluate(rightsContext);
      decisions.push({ ctx: rightsContext, decision, meta });
      if (!decision.allowed) {
        withheld.rights += 1;
        continue;
      }
      rows.push(
        buildBattleCsvRow({
          lead,
          company,
          companyContactPoints: facts.reachablePoints(company),
          companyContactChannels: facts.reachableChannels(company),
          decisionMakers: snapshot.battleDecisionMakers.get(company.id) ?? [],
          draft: facts.draftsByLead.get(lead.id) ?? null,
          judgmentRecord: snapshot.latestJudgmentByCompany.get(company.id) ?? null,
          companySignals: snapshot.signalsByCompany.get(company.id) ?? [],
          sellerName: snapshot.sellerName,
          sellerProductSummary: snapshot.productsByLead.get(lead.id) ?? null,
          sellerInboundFooter: snapshot.sellerInboundFooter,
          suppressedPhones: facts.suppressedPhones,
          lookupChannelSuppression: facts.lookupChannelSuppression,
        }),
      );
    }
    return { rows, decisions, withheld };
  }

  /** Pure CPU over the snapshot: screening, decisions and rows. Never inside a transaction. */
  private buildRows(ctx: RequestContext, reportId: string, leads: readonly DeliveredLead[], facts: ReportFacts) {
    const rows: CsvValue[][] = [];
    const decisions: PolicyDecisionEntry[] = [];
    const withheld = { rights: 0, sanctions: 0, quarantined: 0 };
    const screen = this.memoizedScreen();
    for (const lead of leads) {
      // FK lead → canonical_company (cascade) and the same RLS scope make a miss impossible; skip defensively.
      const company = facts.companies.get(lead.canonicalCompanyId);
      if (!company) continue;
      const evidence = facts.evidence.get(company.id) ?? [];
      const provenance = facts.provenance.get(company.id) ?? [];
      const rightsContext = exportRightsContextForLead({
        country: company.country,
        suppressed: company.status === 'SUPPRESSED' || facts.isListed(company),
        hasEvidence: evidence.length > 0,
      });
      const meta = { subjectType: 'lead', subjectId: lead.id, actorId: ctx.userId, correlationId: reportId };
      if (provenance.some(isSyntheticDiscoveryProvenance)) {
        withheld.quarantined += 1;
        decisions.push({ ctx: rightsContext, decision: gateDenial('synthetic_quarantined'), meta });
        continue;
      }
      const sanctions = sanctionsDelivery(facts.screenings.get(company.id), screen(company));
      if (sanctions.blocking) {
        withheld.sanctions += 1;
        decisions.push({ ctx: rightsContext, decision: gateDenial('sanctions_hold'), meta });
        continue;
      }
      const decision = this.dataRights.evaluate(rightsContext);
      decisions.push({ ctx: rightsContext, decision, meta });
      if (!decision.allowed) {
        withheld.rights += 1;
        continue;
      }
      const freshness = evidence
        .filter((group) => group._max.fetchedAt != null)
        .map((group) => ({ dataClass: group.dataClass, fetchedAt: group._max.fetchedAt as Date }));
      rows.push([
        ...weeklyReportRow({
          leadId: lead.id,
          fitVerdict: lead.fitVerdict,
          scoreDetail: lead.scoreDetail,
          queue: lead.queue,
          totalScore: lead.totalScore,
          scores: lead.scores,
          company,
          contactPoints: facts.reachablePoints(company),
          decisionMakers: facts.decisionMakers.get(company.id) ?? [],
          draft: facts.draftsByLead.get(lead.id) ?? null,
          sanctionsStatus: sanctions.status,
          validUntil: computeValidUntil(freshness, company.attributes, facts.manufacturerProofExpiries.get(company.id)),
          discoveryRunId: facts.discoveryRunIds.get(company.id) ?? null,
        }),
      ]);
    }
    return { rows, decisions, withheld };
  }

  /** Live screening once per (name, country) of this report: several sites of one firm share a name. */
  private memoizedScreen(): (company: ReportCompany) => ScreenResult {
    const results = new Map<string, ScreenResult>();
    return (company) => {
      const key = JSON.stringify([company.name, company.country]);
      let result = results.get(key);
      if (!result) {
        result = this.sanctions.screen(company.name, company.country);
        results.set(key, result);
      }
      return result;
    };
  }

  /** Everything the rows need, read in a few bounded queries keyed by company id. */
  // Both CSV formats use the newest version only. Never fall back to an older
  // draft when the latest lost its seller evidence. Evaluate once per run.
  private async currentDrafts(
    tx: Tx, ctx: RequestContext, icpId: string, leads: readonly DeliveredLead[], companies: readonly ReportCompany[],
    productsByLead?: Map<string, string>,
  ) {
    const drafts = await tx.leadOutreachDraft.findMany({
      where: { workspaceId: ctx.workspaceId, leadId: { in: leads.map(lead => lead.id) } },
      select: { leadId: true, createdAt: true, usedFacts: true, subject: true, body: true, bodyZh: true },
      orderBy: [{ leadId: 'asc' }, { version: 'desc' }],
      distinct: ['leadId'],
    });
    const draftsByLead = new Map<string, { subject: string; body: string; bodyZh: string }>();
    const latest = new Map(drafts.map(draft => [draft.leadId, draft]));
    const buyers = new Map(companies.map(company => [company.id, company]));
    const evidence = new OutreachDraftEvidence(new ContentEvidenceService(this.prisma));
    const sellers = new Map<string | null, DraftSeller | null>();
    for (const lead of leads) {
      const draft = latest.get(lead.id);
      if (!draft && !productsByLead) continue;
      const buyer = buyers.get(lead.canonicalCompanyId);
      const runId = draftRunId(lead.fitReasons);
      if (!buyer || runId === undefined) continue;
      if (!sellers.has(runId)) sellers.set(runId, await evidence.load(tx, ctx, icpId, runId));
      const seller = sellers.get(runId) ?? null;
      // Battle copy can exist without a stored draft. Bind both to this lead's original run.
      if (productsByLead) {
        const summary = battleProductSummary(seller);
        if (summary) productsByLead.set(lead.id, summary);
      }
      if (!draft || evidence.staleness(draft, seller, buyer).stale) continue;
      const { subject, body, bodyZh } = draft;
      draftsByLead.set(draft.leadId, { subject, body, bodyZh });
    }
    return draftsByLead;
  }

  private async loadFacts(
    tx: Tx, ctx: RequestContext, icpId: string, leads: readonly DeliveredLead[], productsByLead?: Map<string, string>,
  ) {
    const { workspaceId } = ctx;
    const companyIds = [...new Set(leads.map((lead) => lead.canonicalCompanyId))];
    // Sequential on purpose: an interactive transaction runs on one connection anyway.
    const companies: ReportCompany[] = await tx.canonicalCompany.findMany({
      where: { id: { in: companyIds } },
      select: { id: true, name: true, domain: true, country: true, status: true, attributes: true },
    });
    // L1：有效期按「每个字段取最新、字段之间取最早」——与 decide/package 同一 by 集合；来源与许可
    // 另取一次（每个 entity×provider×license 一行，小结果集），供合成来源判定。
    const evidence = await tx.fieldEvidence.groupBy({
      by: ['entityId', 'field', 'dataClass'],
      where: { entityType: 'company', entityId: { in: companyIds } },
      _max: { fetchedAt: true },
    });
    const manufacturerProofExpiries = await loadManufacturerProofExpiries(tx, workspaceId, companies, evidence);
    const provenance = await tx.fieldEvidence.groupBy({
      by: ['entityId', 'providerKey', 'license'],
      where: { entityType: 'company', entityId: { in: companyIds } },
      _count: { _all: true },
    });
    const contactPoints = await tx.companyContactPoint.findMany({
      where: { companyId: { in: companyIds } },
      select: { companyId: true, kind: true, value: true, status: true },
      orderBy: [{ kind: 'asc' }, { value: 'asc' }],
    });
    const companyChannels = await loadCompanyContactChannels(tx, companyIds, true);
    // M4: named decision makers + their contact points. The PII read extension decrypts fullName
    // and contact_point.value on this transaction; suppressed emails/domains are filtered below.
    const contactRows = await tx.canonicalContact.findMany({
      where: { companyId: { in: companyIds } },
      select: {
        id: true,
        companyId: true,
        dedupeKey: true,
        seniority: true,
        primarySourceUrl: true,
        fullName: true,
        title: true,
        department: true,
        contactPoints: { select: { type: true, value: true, status: true, pageLocation: true, verificationState: true } },
      },
      orderBy: [{ companyId: 'asc' }, { fullName: 'asc' }],
    });
    const decisionMakerRows = contactRows.filter((contact) => !isMergedContactPlaceholder(contact));
    const derivedPendingDecisionMakerIds = await loadEmailDerivedNamePendingContactIds(
      tx,
      decisionMakerRows.map((contact) => contact.id),
    );
    const screenings = await tx.sanctionsScreeningResult.findMany({
      where: { canonicalCompanyId: { in: companyIds } },
      select: { canonicalCompanyId: true, status: true, reviewState: true, matches: true },
    });
    const suppressions = await tx.suppressionRecord.findMany({
      where: {
        type: { in: ['domain', 'company_name', 'email', 'phone', 'whatsapp'] },
        revokedAt: null,
      },
      select: {
        type: true,
        value: true,
        reason: true,
        protectionClass: true,
        actorId: true,
        createdAt: true,
        updatedAt: true,
        revokedAt: true,
        emailSignals: ACTIVE_EMAIL_SIGNAL_KINDS,
      },
    });
    const suppressedDomains = canonicalizeSuppressionValues(
      'domain',
      suppressions.filter((row) => row.type === 'domain').map((row) => row.value),
    );
    const suppressedEmails = canonicalizeSuppressionValues(
      'email',
      suppressions.filter((row) => row.type === 'email').map((row) => row.value),
    );
    const suppressedNames = canonicalizeSuppressionValues(
      'company_name',
      suppressions.filter((row) => row.type === 'company_name').map((row) => row.value),
    );
    const suppressedPhones = new Set<string>([
      ...canonicalizeSuppressionValues(
        'phone',
        suppressions.filter((row) => row.type === 'phone').map((row) => row.value),
      ),
      ...canonicalizeSuppressionValues(
        'whatsapp',
        suppressions.filter((row) => row.type === 'whatsapp').map((row) => row.value),
      ),
    ]);
    const allEmails: string[] = [];
    for (const ch of companyChannels) {
      if (ch.channel === 'email') allEmails.push(ch.value);
    }
    for (const pt of contactPoints) {
      if (pt.kind === 'email') allEmails.push(pt.value);
    }
    for (const contact of decisionMakerRows) {
      for (const pt of contact.contactPoints) {
        if (pt.type === 'email') allEmails.push(pt.value);
      }
    }
    const globalHardBounces = await globalSuppressedEmailFacts(
      tx,
      [...canonicalizeSuppressionValues('email', allEmails)],
    );
    const lookupChannelSuppression = buildChannelSuppressionLookup(suppressions, globalHardBounces);
    const personalEmailSuppression = buildPersonalEmailSuppressionLookup(suppressions);
    const draftsByLead = await this.currentDrafts(tx, ctx, icpId, leads, companies, productsByLead);
    const pointsByCompany = groupBy(contactPoints, (row) => row.companyId);
    const channelsByCompany = groupBy(
      companyChannels.filter((row): row is typeof row & { companyId: string } => Boolean(row.companyId)),
      (row) => row.companyId,
    );
    // 本空间单邮箱/电话/WhatsApp 禁联照常展示并标明已退订；仅保留域名级禁联过滤。
    const decisionMakersByCompany = new Map<
      string,
      NonNullable<WeeklyReportRowInput['decisionMakers']>[number][]
    >();
    for (const contact of decisionMakerRows) {
      const points = contact.contactPoints
        .filter(point => !isPendingImageContact(point) &&
          point.status !== 'INVALID' && point.verificationState !== 'INVALID')
        .map((point) => {
          if (point.type === 'email') {
            const email = canonicalizeSuppressionValue('email', point.value);
            const domain = email ? canonicalizeSuppressionValue('domain', email.split('@')[1]) : null;
            if (!email || (!!domain && suppressedDomains.has(domain))) {
              return null;
            }
            const exact = lookupChannelSuppression('email', email);
            const restriction = resolveEmailSuppression(exact, personalEmailSuppression(contact.contactPoints, email));
            return restriction.suppressed ? { ...point, suppressed: true, suppressionReason: restriction.reason } : point;
          }
          if (point.type === 'phone' || point.type === 'whatsapp') {
            const st = lookupChannelSuppression(point.type, point.value);
            return st.suppressed ? { ...point, suppressed: true, suppressionReason: st.reason } : point;
          }
          return point;
        })
        .filter(point => point !== null);
      const list = decisionMakersByCompany.get(contact.companyId) ?? [];
      list.push({
        fullName: contact.fullName,
        nameDerivedPendingReview: derivedPendingDecisionMakerIds.has(contact.id),
        title: contact.title,
        department: contact.department,
        points,
      });
      decisionMakersByCompany.set(contact.companyId, list);
    }
    for (const list of decisionMakersByCompany.values()) {
      list.sort(
        (left, right) =>
          Number(left.nameDerivedPendingReview === true) - Number(right.nameDerivedPendingReview === true),
      );
    }
    return {
      companies: new Map(companies.map((company) => [company.id, company])),
      evidence: groupBy(evidence, (row) => row.entityId),
      manufacturerProofExpiries,
      provenance: groupBy(provenance, (row) => row.entityId),
      contactPoints: pointsByCompany,
      /** M4 named decision makers per company, with workspace suppression flags attached. */
      decisionMakers: decisionMakersByCompany,
      suppressedEmails,
      suppressedDomains,
      suppressedPhones,
      lookupChannelSuppression,
      personalEmailSuppression,
      /** Latest draft version per lead, when one was generated. */
      draftsByLead,
      /**
       * The company's contact paths as the delivered read models see them: a link on a
       * suppressed host (or a parent domain of one) is never exported or suggested.
       */
      reachablePoints: (company: ReportCompany) =>
        reachableCompanyContactPoints(pointsByCompany.get(company.id) ?? [], suppressions, company,
          channelsByCompany.get(company.id)),
      reachableChannels: (company: ReportCompany) =>
        filterReachableCompanyChannels(channelsByCompany.get(company.id) ?? [], suppressions, company, globalHardBounces),
      screenings: new Map<string, PriorScreening>(screenings.map((row) => [row.canonicalCompanyId, row])),
      /** Same canonical keys as the accept-time suppression check (companyMatchesSuppression). */
      isListed: (company: ReportCompany): boolean => {
        const domain = company.domain ? canonicalizeSuppressionValue('domain', company.domain) : null;
        const name = canonicalizeSuppressionValue('company_name', company.name);
        return (!!domain && suppressedDomains.has(domain)) || (!!name && suppressedNames.has(name));
      },
      discoveryRunIds: await this.discoveryRunIds(tx, icpId, leads),
    };
  }

  /**
   * The run is the latest
   * discovery run of this ICP that materialized the company and was created no later than the
   * lead's accept, so a later run never changes an exported week. Keyed by company: a lead is
   * unique per (ICP, company).
   */
  private async discoveryRunIds(
    tx: Tx,
    icpId: string,
    leads: readonly DeliveredLead[],
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const acceptedAt = new Map(leads.map((lead) => [lead.canonicalCompanyId, lead.acceptedAt.getTime()]));
    const outcomes = await tx.discoveryCompanyMaterializationOutcome.findMany({
      where: { canonicalCompanyId: { in: [...acceptedAt.keys()] } },
      select: { canonicalCompanyId: true, runId: true },
      distinct: ['canonicalCompanyId', 'runId'],
    });
    if (outcomes.length === 0) return result;
    const runs = await tx.discoveryRun.findMany({
      where: { id: { in: [...new Set(outcomes.map((outcome) => outcome.runId))] }, icpId },
      select: { id: true, createdAt: true },
    });
    const runById = new Map(runs.map((run) => [run.id, run]));
    const latestRun = new Map<string, { id: string; createdAt: Date }>();
    for (const outcome of outcomes) {
      const run = runById.get(outcome.runId);
      const companyId = outcome.canonicalCompanyId;
      const accepted = companyId ? acceptedAt.get(companyId) : undefined;
      if (!run || !companyId || accepted === undefined || run.createdAt.getTime() > accepted) continue;
      const current = latestRun.get(companyId);
      if (
        !current ||
        run.createdAt.getTime() > current.createdAt.getTime() ||
        (run.createdAt.getTime() === current.createdAt.getTime() && run.id > current.id)
      ) {
        latestRun.set(companyId, run);
      }
    }
    for (const [companyId, run] of latestRun) {
      result.set(companyId, run.id);
    }
    return result;
  }
}
