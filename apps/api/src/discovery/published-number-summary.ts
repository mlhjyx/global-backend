import type { Prisma } from '@prisma/client';
import { contactPointHostSuppressed } from './company-contact-points';
import { computeCompanyContactNumberBlindKeyCandidates } from './company-contact-number';
import { equivalentE164PhoneValues, isNumberChannelKind, NUMBER_CHANNEL_KINDS } from './number-attribution';
import { canonicalizeSuppressionValues, companyMatchesSuppression, type WorkspaceSuppressionFact } from './suppression-value';

export interface PublishedNumberSummary {
  readonly hotline_count: number;
  readonly unverified_count: number;
}

export const EMPTY_PUBLISHED_NUMBER_SUMMARY: PublishedNumberSummary = Object.freeze({
  hotline_count: 0,
  unverified_count: 0,
});

interface SummaryCompany {
  id: string;
  name: string;
  domain: string | null;
  status: string;
}

interface SummaryBucket {
  companyId: string;
  attributionScope: string;
  count: number;
}

function countByCompany(buckets: readonly SummaryBucket[]): Map<string, PublishedNumberSummary> {
  const summaries = new Map<string, PublishedNumberSummary>();
  for (const { companyId, attributionScope, count } of buckets) {
    const prior = summaries.get(companyId) ?? EMPTY_PUBLISHED_NUMBER_SUMMARY;
    summaries.set(companyId, {
      hotline_count: prior.hotline_count + (attributionScope === 'COMPANY_HOTLINE' ? count : 0),
      unverified_count: prior.unverified_count + (attributionScope === 'UNVERIFIED' ? count : 0),
    });
  }
  return summaries;
}

/** Same-workspace eligibility and counts only. A stop targets the full number across extensions. */
export async function loadPublishedNumberSummaries(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companies: readonly SummaryCompany[],
  suppressions: readonly WorkspaceSuppressionFact[],
  heldCompanyIds: ReadonlySet<string>,
): Promise<Map<string, PublishedNumberSummary>> {
  const activeSuppressions = suppressions.filter((row) => !row.revokedAt);
  const companySuppressions = activeSuppressions.filter((row) => row.type === 'company_name' || row.type === 'domain');
  const blockedDomains = canonicalizeSuppressionValues('domain', activeSuppressions
    .filter((row) => row.type === 'domain').map((row) => row.value));
  const companyIds = companies.filter((company) =>
    company.status !== 'SUPPRESSED' &&
    !heldCompanyIds.has(company.id) &&
    !companyMatchesSuppression(companySuppressions, company) &&
    !(company.domain && contactPointHostSuppressed(`https://${company.domain}`, blockedDomains)),
  ).map((company) => company.id);
  if (companyIds.length === 0) return new Map();

  const where = {
    workspaceId,
    companyId: { in: companyIds },
    attributionScope: { in: ['COMPANY_HOTLINE', 'UNVERIFIED'] },
    lifecycleStatus: 'ACTIVE',
    contactId: null,
    channel: { in: [...NUMBER_CHANNEL_KINDS] },
  } satisfies Prisma.CompanyContactNumberWhereInput;
  const directStops = canonicalizeSuppressionValues('phone', activeSuppressions
    .filter((row) => row.type === 'phone' || row.type === 'whatsapp').map((row) => row.value));
  const stoppedNumbers = new Set([...directStops].flatMap((value) => [value, ...equivalentE164PhoneValues(value)]));

  if (stoppedNumbers.size === 0) {
    const groups = await tx.companyContactNumber.groupBy({
      by: ['companyId', 'attributionScope'],
      where,
      _count: { _all: true },
    });
    return countByCompany(groups.map((row) => ({ ...row, count: row._count._all })));
  }

  // N5-A seeds the blind key with channel, canonical E.164 (for number-bearing channels), and
  // extension. Phone and WhatsApp share the stop; pure handles retain distinct identity seeds.
  // Match every readable key ID so stops also cover rows written before the active key changed.
  const rows = await tx.companyContactNumber.findMany({
    where,
    select: { companyId: true, attributionScope: true, channel: true, phoneExtKey: true, numberBlindKey: true },
  });
  const stoppedKeysByChannelAndExtension = new Map<string, Set<string>>();
  const permitted: SummaryBucket[] = [];
  for (const row of rows) {
    const channel = row.channel;
    if (!isNumberChannelKind(channel)) continue;
    const seedGroup = `${channel}|${row.phoneExtKey}`;
    let stoppedKeys = stoppedKeysByChannelAndExtension.get(seedGroup);
    if (!stoppedKeys) {
      stoppedKeys = new Set([...stoppedNumbers].flatMap((value) =>
        computeCompanyContactNumberBlindKeyCandidates(workspaceId, { channel, value, phoneExt: row.phoneExtKey }),
      ));
      stoppedKeysByChannelAndExtension.set(seedGroup, stoppedKeys);
    }
    if (!stoppedKeys.has(row.numberBlindKey)) {
      permitted.push({ companyId: row.companyId, attributionScope: row.attributionScope, count: 1 });
    }
  }
  return countByCompany(permitted);
}
