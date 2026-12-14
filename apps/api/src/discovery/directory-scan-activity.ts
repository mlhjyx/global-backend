import { publicSourceActive } from './public-source-policy';
import type { PrismaService } from '../prisma/prisma.service';
import { canonicalDigest } from '../model-runtime/context-engine';
import { ExecutionControlError } from '../execution-budget/execution-control-error';
import { buyerSegment } from './buyer-segments';
import { productTerms, readProductIntent } from './product-intent';
import { targetCountryCodes, tradeRoleFor } from './search-localization';
import type { CompanyDiscoveryQuery, DiscoveryOptions, DirectoryApprovedScanEntry, DirectoryObservedScanPage } from './provider-contract';
import {
  claimDirectoryScan, confirmDirectoryScanAfterAck, readDirectoryScan, readDirectorySourceRevision,
  stageDirectoryScanPage, type DirectoryScanLease,
} from './directory-scan-lease';

type ScopedPolicy = { id: string; domain: string; reviewStatus: string; accessMode: string; sourceType: string };

function normalized(values: unknown): string[] {
  return [...new Set(productTerms(values).map(value => value.normalize('NFKC').toLowerCase()))].sort();
}

function normalizedIntent(query: CompanyDiscoveryQuery) {
  const filters = query.filters;
  const product = readProductIntent(filters);
  const countries = [...new Set(targetCountryCodes(query))].sort();
  const segment = buyerSegment(filters.buyer_segment);
  const role = tradeRoleFor(query);
  if (!product.confirmed_products.length || !countries.length || (!segment && !role)) return;
  return {
    confirmed: normalized(product.confirmed_products), synonyms: normalized(product.direct_product_synonyms),
    adjacent: normalized(product.adjacent_applications), countries, segment: segment ?? null, role,
    regions: normalized(filters.region), industries: normalized(filters.industry), specialties: normalized(filters.sub_industry),
  };
}

/** Only direct navigation within the vetted entry; arbitrary queries and aliases stay outside S6 progress. */
function pageWithinEntry(raw: string, entryUrl: URL): boolean {
  const url = URL.parse(raw);
  if (!url || url.origin !== entryUrl.origin || url.pathname !== entryUrl.pathname ||
    url.hash || url.username || url.password) return false;
  const fields = [...url.searchParams.entries()];
  return fields.length === 0 || (fields.length === 1 && fields[0]![0] === 'page' && /^[1-9]\d*$/u.test(fields[0]![1]));
}

export function createDirectoryScanActivity(args: {
  prisma: Pick<PrismaService, 'withWorkspace'>;
  workspaceId: string;
  runId: string;
  operationId: string;
  icpId: string;
  sellerProfileId: string;
  query: CompanyDiscoveryQuery;
  policyFor(url: string): ScopedPolicy | undefined;
  isApproved(url: string): boolean;
  remainingMs(): number;
}) {
  const intent = normalizedIntent(args.query);
  if (!intent) return;
  const leased = new Map<string, {
    lease: DirectoryScanLease;
    observedDigests: ReadonlyMap<string, string>;
    observed: Map<string, DirectoryObservedScanPage>;
  }>();

  const prepare: NonNullable<DiscoveryOptions['prepareAssociationDirectoryScan']> = async (entry: DirectoryApprovedScanEntry) => {
    const policy = args.policyFor(entry.url);
    if (!policy || policy.domain !== entry.domain || policy.sourceType !== 'association' ||
      !publicSourceActive(policy.reviewStatus, policy.accessMode) || !args.isApproved(entry.url)) return;
    const root = new URL(entry.url);
    if (root.protocol !== 'https:' || root.search || root.hash || root.username || root.password || root.port) return;

    const result = await args.prisma.withWorkspace(args.workspaceId, async (tx) => {
      const icp = await tx.icpDefinition.findUnique({
        where: { id: args.icpId, workspaceId: args.workspaceId },
        select: { companyId: true, version: true },
      });
      if (icp?.companyId !== args.sellerProfileId) return;
      const seller = await tx.companyProfile.findFirst({
        where: { id: args.sellerProfileId, workspaceId: args.workspaceId, deletedAt: null },
        select: { version: true },
      });
      const [source] = await readDirectorySourceRevision(tx, policy.id);
      if (!seller || !source?.revision) return;
      const remainingSeconds = Math.min(900, Math.floor(args.remainingMs() / 1000));
      if (remainingSeconds < 1) return 'busy' as const;
      const lease = await claimDirectoryScan(tx, {
        sellerProfileId: args.sellerProfileId, sellerVersion: seller.version,
        intentDigest: canonicalDigest({
          version: 1, icpId: args.icpId, icpVersion: icp.version, intent,
          // Keep planner wording out of the key, but scope every structured eligibility filter.
          eligibility: args.query.filters,
        }),
        sourcePolicyId: policy.id, sourceRevision: source.revision,
        directoryScope: canonicalDigest({ version: 1, slug: entry.slug, entry: entry.url }),
      }, {
        workspaceId: args.workspaceId, runId: args.runId, operationId: args.operationId, remainingSeconds,
      });
      if (!lease) return 'busy' as const;
      return { lease, ...(await readDirectoryScan(tx, lease)) };
    }).catch(() => { throw new ExecutionControlError('DISCOVERY_QUERY_RECEIPT_INTEGRITY_HOLD'); });
    if (!result || result === 'busy') return result;

    const state = { lease: result.lease, observedDigests: result.observedDigests, observed: new Map<string, DirectoryObservedScanPage>() };
    leased.set(state.lease.scanId, state);
    return {
      resume: result.providerOption,
      admitsPage: raw => pageWithinEntry(raw, root) && args.isApproved(raw) &&
        args.policyFor(raw)?.id === policy.id,
      observePage: page => {
        const previous = state.observed.get(page.key);
        if (previous && previous.digest !== page.digest) {
          throw new ExecutionControlError('DISCOVERY_QUERY_RECEIPT_INTEGRITY_HOLD');
        }
        state.observed.set(page.key, page);
      },
    };
  };

  const states = () => [...leased.values()].sort((a, b) => a.lease.scanId.localeCompare(b.lease.scanId));
  return {
    prepare,
    stage: async () => {
      for (const state of states()) {
        if (!state.observed.size) continue;
        await args.prisma.withWorkspace(args.workspaceId, async (tx) => {
          for (const page of state.observed.values()) await stageDirectoryScanPage(
            tx, state.lease, page, state.observedDigests.get(page.key) ?? null, page.cards,
          );
        });
      }
    },
    confirm: async (tx: Parameters<typeof confirmDirectoryScanAfterAck>[0], staged: boolean) => {
      for (const state of states()) await confirmDirectoryScanAfterAck(tx, state.lease,
        staged ? [...state.observed.values()].map(({ key, digest }) => ({ key, digest })) : []);
    },
  };
}
