import type { Prisma } from '@prisma/client';
import { HOME_DRAFT_SOURCE_PREFIX, draftEvidenceId } from './understanding-website-draft';
import { hasReviewableWebsiteEvidence, type ExtractedWebsiteClaim } from './website-claim-evidence';

export interface WebsiteClaimPage {
  url: string;
  claims: ExtractedWebsiteClaim[];
}

type WebsiteAuthority = { workspaceId: string; companyId: string; commandId?: string; website?: string };

const selectClaim = {
  id: true, type: true, statement: true, status: true, confidence: true, originKey: true, factKey: true,
  source: { select: { ingestKey: true } },
  evidence: { select: { id: true, sourceUrl: true, snippet: true } },
} as const satisfies Prisma.ClaimSelect;
type KnownClaim = Prisma.ClaimGetPayload<{ select: typeof selectClaim }>;

function factKey(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function homepageClaim(claim: KnownClaim): boolean {
  return claim.source?.ingestKey?.startsWith(HOME_DRAFT_SOURCE_PREFIX) ?? false;
}

/** Call only inside the current-command tenant transaction, with its company row locked. */
export async function persistVersionedWebsiteClaims(
  tx: Prisma.TransactionClient,
  authority: WebsiteAuthority,
  pages: readonly WebsiteClaimPage[],
  options: {
    draft?: true;
    runId?: string;
    onConflict?: (claimId: string, rivalId: string, claimType: string) => Promise<void>;
    similarity?: (a: string, b: string) => number;
  },
): Promise<{ created: number; citations: number }> {
  const companyId = authority.companyId;
  const workspaceId = authority.workspaceId;
  const draftKey = `${HOME_DRAFT_SOURCE_PREFIX}${authority.commandId}`;
  const currentDraft = await tx.knowledgeSource.findUnique({
    where: { companyId_ingestKey: { companyId, ingestKey: draftKey } },
    select: { id: true, citations: { select: { locator: true } } },
  });
  if (options.draft && currentDraft) {
    const ids = currentDraft.citations.flatMap(({ locator }) => draftEvidenceId(locator) ?? []);
    if (ids.length) {
      const citations = await tx.evidence.count({ where: { id: { in: ids }, claim: { companyId, status: { not: 'REVOKED' } } } });
      return { created: 0, citations };
    }
    // Pre-citation drafts attached the claims directly to this source.
    await tx.claim.updateMany({
      where: { sourceId: currentDraft.id, companyId, status: 'NEEDS_REVIEW', factKey: null,
        originKey: { not: null }, documentClaimEvidence: { none: {} } },
      data: { originKey: null },
    });
    const citations = await tx.evidence.count({ where: {
      claim: { sourceId: currentDraft.id, companyId, status: { not: 'REVOKED' } },
    } });
    return { created: 0, citations };
  }

  const currentEvidence = new Set(currentDraft?.citations.map(({ locator }) => draftEvidenceId(locator)));
  const known = await tx.claim.findMany({ where: { companyId }, select: selectClaim, orderBy: { createdAt: 'asc' } });
  const rivalClaims = known.filter(claim => (claim.status === 'APPROVED' || claim.status === 'NEEDS_REVIEW') &&
    !(homepageClaim(claim) && claim.confidence === null) &&
    !claim.evidence.some(({ id }) => currentEvidence.has(id)));
  let created = 0;
  let citations = 0;
  let conflictBudget = 20;

  for (const page of pages) {
    const claims = page.claims.filter(claim => hasReviewableWebsiteEvidence(claim, undefined, {
      sourceUrl: page.url,
      website: authority.website,
    }));
    if (!claims.length) continue;
    const ingestKey = options.draft ? draftKey : `${options.runId}:${page.url}`;
    const where = { companyId_ingestKey: { companyId, ingestKey } };
    if (!options.draft && await tx.knowledgeSource.findUnique({ where, select: { id: true } })) continue;

    let sourceId: string | undefined;
    for (const fact of claims) {
      const snippet = fact.evidence.trim();
      const sameQuote = (claim: KnownClaim) => claim.evidence.some(evidence =>
        evidence.sourceUrl === page.url && evidence.snippet && factKey(evidence.snippet) === factKey(snippet));
      const exact = known.filter(claim => factKey(claim.statement) === factKey(fact.statement));
      // 完整抽取只复用尚未提升（confidence === null）且处于待审或已撤销状态的首页原句占位；
      // 已被第一条结构化主张提升的首页记录（confidence !== null）不再吞掉同原句的其它独立主张。
      const isUnpromotedHomepageDraft = (claim: KnownClaim) =>
        homepageClaim(claim) &&
        claim.confidence === null &&
        (claim.status === 'NEEDS_REVIEW' || claim.status === 'REVOKED');
      const quoted = known.filter(claim => (options.draft || isUnpromotedHomepageDraft(claim)) && sameQuote(claim));
      const matches = [...exact, ...quoted];
      if (matches.some(claim => claim.status === 'REVOKED')) continue;

      sourceId ??= (await tx.knowledgeSource.create({
        data: { workspaceId, companyId, uri: page.url, type: 'website', status: 'PARSED', ingestKey },
        select: { id: true },
      })).id;

      let claim = matches[0];
      if (!claim) {
        claim = await tx.claim.create({
          data: {
            workspaceId, companyId, sourceId, type: fact.type, statement: fact.statement,
            status: 'NEEDS_REVIEW', ...(options.draft ? {} : { confidence: fact.confidence }),
          },
          select: selectClaim,
        });
        known.push(claim);
        created++;
        if (!options.draft && options.onConflict && options.similarity && conflictBudget > 0) {
          const rival = rivalClaims.find(prior => prior.type === fact.type &&
            options.similarity!(prior.statement, fact.statement) >= 0.55);
          if (rival) {
            conflictBudget--;
            await options.onConflict(claim.id, rival.id, fact.type);
          }
        }
      } else if (homepageClaim(claim) && claim.status === 'NEEDS_REVIEW' &&
          (claim.originKey !== null || (!options.draft && claim.confidence === null))) {
        // Older unpublished checkpoints could carry an origin key. Clear it only
        // on website drafts with no typed fact or document evidence.
        const promote = !options.draft && claim.confidence === null;
        const patched = await tx.claim.updateMany({
          where: { id: claim.id, status: 'NEEDS_REVIEW', factKey: null, documentClaimEvidence: { none: {} } },
          data: {
            ...(claim.originKey !== null ? { originKey: null } : {}),
            ...(promote ? { statement: fact.statement, type: fact.type, confidence: fact.confidence } : {}),
          },
        });
        if (patched.count && promote) {
          claim.statement = fact.statement;
          claim.type = fact.type;
          claim.confidence = fact.confidence;
        }
      }

      const evidence = claim.evidence.find(row => row.sourceUrl === page.url &&
        row.snippet && factKey(row.snippet) === factKey(snippet)) ?? await tx.evidence.create({
        data: { workspaceId, claimId: claim.id, sourceUrl: page.url, snippet,
          ...(options.draft ? {} : { confidence: fact.confidence }), fetchedAt: new Date() },
        select: { id: true, sourceUrl: true, snippet: true },
      });
      if (!claim.evidence.some(row => row.id === evidence.id)) claim.evidence.push(evidence);
      if (options.draft && !currentEvidence.has(evidence.id)) {
        await tx.citation.create({ data: { workspaceId, sourceId, locator: `evidence:${evidence.id}` } });
        currentEvidence.add(evidence.id);
        citations++;
      }
    }
  }
  return { created, citations };
}
