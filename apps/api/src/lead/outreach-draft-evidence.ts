import { type LeadOutreachDraft, Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/request-context';
import { eligibleWebsiteType } from '../claim/website-claim-types';
import type { ContentEvidenceService } from '../company/content-evidence.service';
import { buyerRunId } from '../discovery/delivery-binding';
import { loadRunIcp, RunIcpUnavailable } from '../discovery/run-icp-snapshot';
import {
  buyerOutreachFacts, evaluateOutreachDraftStaleness, findLeakedExcludedProductsInDraft,
  formatScopedSellerFacts, isE164, record, replyEntryFooter, scopeSellerMaterialsForOutreach,
  text, type OutreachFact,
} from './outreach-draft';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

// Keep legacy leads without a run separate from damaged run bindings.
export function draftRunId(fitReasons: unknown): string | null | undefined {
  const reasons = record(fitReasons);
  if (!Object.hasOwn(reasons, 'buyerRunId') && !Object.hasOwn(reasons, 'buyerVerification')) return null;
  return buyerRunId(reasons);
}

export type DraftSeller = NonNullable<Awaited<ReturnType<OutreachDraftEvidence['load']>>>;

/** One seller evaluation for each workspace, ICP and run in a single read transaction. */
export class OutreachDraftEvidence {
  constructor(private readonly evidence: ContentEvidenceService) {}

  async load(tx: Prisma.TransactionClient, ctx: RequestContext, icpId: string, runId: string | null | undefined) {
    if (runId === undefined) return null;
    const current = await tx.icpDefinition.findUnique({
      where: { id: icpId, workspaceId: ctx.workspaceId },
      select: { id: true, companyId: true, version: true, status: true, companyAttributes: true },
    });
    if (!current || current.status === 'ARCHIVED') return null;
    // The live ICP may have a different selection. A missing or invalid snapshot
    // cannot fall back to that selection, even on a read of a previous draft.
    const icp = runId ? await loadRunIcp(tx, { workspaceId: ctx.workspaceId, runId, icpId }).catch(error => {
      if (error instanceof RunIcpUnavailable) return null;
      throw error;
    }) : current;
    if (!icp || icp.companyId !== current.companyId) return null;
    const seller = await tx.companyProfile.findUnique({
      where: { id: icp.companyId, workspaceId: ctx.workspaceId, deletedAt: null },
      select: { id: true, name: true, website: true, summary: true, publicContacts: true, updatedAt: true },
    });
    if (!seller) return null;
    const { claims, offerings } = await this.sellerMaterials(tx, seller.id, new Date());
    const site = await this.sellerSite(tx, seller.id);
    const footer = replyEntryFooter(sellerReplyContact(seller, site?.profile));
    const preparedSeller = await this.prepareEmailSeller(tx, ctx, { seller, icp, claims, offerings });
    return { icp, runId, seller, claims, offerings, footer, preparedSeller };
  }

  private async sellerMaterials(tx: Prisma.TransactionClient, companyId: string, now: Date) {
    const claims = await tx.claim.findMany({
      where: {
        companyId,
        status: 'APPROVED',
        AND: eligibleWebsiteType(),
        OR: [{ validUntil: null }, { validUntil: { gt: now } }],
      },
      select: {
        id: true,
        companyId: true,
        type: true,
        statement: true,
        version: true,
        status: true,
        validUntil: true,
        createdAt: true,
        updatedAt: true,
        verifiedAt: true,
        documentClaimEvidence: { select: { id: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const offerings = await tx.offering.findMany({
      where: { companyId },
      select: {
        id: true,
        companyId: true,
        name: true,
        description: true,
        attributes: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: [{ confidence: 'desc' }, { id: 'asc' }],
    });
    return {
      claims: claims.map(({ documentClaimEvidence, ...claim }) => ({
        ...claim, hasDocumentEvidence: documentClaimEvidence.length > 0,
      })),
      offerings,
    };
  }

  private sellerSite(tx: Prisma.TransactionClient, companyId: string) {
    return tx.site.findFirst({
      where: { companyProfileId: companyId, profile: { not: Prisma.DbNull } },
      select: { profile: true },
      orderBy: { updatedAt: 'desc' },
    });
  }

  // Resolve frozen product selection first. The same evaluator used by the
  // send gate determines claim eligibility before the model input is capped.
  private async prepareEmailSeller(
    tx: Prisma.TransactionClient, ctx: RequestContext,
    input: Parameters<typeof scopeSellerMaterialsForOutreach>[0],
  ) {
    const selection = scopeSellerMaterialsForOutreach({ ...input, claims: [] });
    if (!selection.ok && selection.reasonCode !== 'PRODUCT_EVIDENCE_MISSING') {
      return { scoped: selection, facts: [], withdrawnNames: [], evidenceRevision: null };
    }
    const { result: eligible, withdrawnNames } = await this.evidence.evaluateWithScope(ctx, input.seller.id, {
      offeringIds: selection.offerings.map(item => item.id), purpose: 'email',
    }, true, tx);
    const byId = new Map(eligible.facts.map(fact => [fact.id, fact]));
    const verifiedEmailDocumentClaims = new Map<string, string | null>();
    const claims = input.claims.filter(claim => {
      const fact = byId.get(claim.id);
      if (!fact || fact.statement !== claim.statement || fact.version !== claim.version || fact.type !== claim.type) {
        return false;
      }
      if (claim.hasDocumentEvidence && fact.evidence.some(item => item.sourceType === 'seller_document' && item.bindingHash)) {
        verifiedEmailDocumentClaims.set(claim.id, fact.offeringId);
      }
      return true;
    });
    // A legacy name-only selection can use an approved product claim as its anchor.
    const scoped = scopeSellerMaterialsForOutreach({ ...input, claims }, verifiedEmailDocumentClaims);
    if (!scoped.ok) return { scoped, facts: [], withdrawnNames, evidenceRevision: null };
    if (!scoped.claims.length) {
      return {
        scoped: { ...scoped, ok: false, reasonCode: 'PRODUCT_EVIDENCE_MISSING' as const,
          missingReasons: ['no_approved_email_claims'], claims: [] },
        facts: [],
        withdrawnNames,
        evidenceRevision: null,
      };
    }
    // Unreviewed descriptions and summaries must not reintroduce excluded claims.
    return {
      ...formatScopedSellerFacts(input.seller, {
        ...scoped, summary: null,
        excludedProductTerms: [...new Set([...scoped.excludedProductTerms, ...withdrawnNames])],
        offerings: scoped.offerings.map(item => ({ ...item, description: null })),
      }),
      withdrawnNames,
      evidenceRevision: eligible.evidenceRevision,
    };
  }

  findDraftProductLeaks(
    draftTexts: readonly string[],
    prepared: DraftSeller['preparedSeller'],
    buyer: Parameters<typeof buyerOutreachFacts>[0] | null,
    buyerFacts: readonly OutreachFact[],
    storedDraft = false,
  ) {
    const { scoped } = prepared;
    const facts = [...prepared.facts, ...buyerFacts];
    const companyNames = facts
      .filter(fact => fact.key === 'seller.name' || fact.key === 'buyer.name').map(fact => fact.text);
    const domains = facts
      .filter(fact => fact.key === 'seller.website' || fact.key === 'buyer.domain').map(fact => fact.text);
    const approvedFactTexts = prepared.facts.filter(fact => fact.key.startsWith('seller.claim:')).map(fact => fact.text);
    const brands = visibleBuyerBrands(buyer?.attributes, buyerFacts.find(fact => fact.key === 'buyer.carried_brands')?.text);
    return findLeakedExcludedProductsInDraft({
      draftTexts,
      buyerContextTexts: [...domains, ...brands],
      companyNames,
      approvedFactTexts,
      selectedProductTerms: scoped.selectedProductTerms,
      // Historical drafts become stale on product withdrawal or invalidation. The
      // existing used-fact checks handle active product/claim references outside the scope.
      excludedProductTerms: storedDraft ? [...prepared.withdrawnNames, ...(scoped.invalidatedFrozenProductNames ?? [])]
        : scoped.excludedProductTerms,
      modelScope: !storedDraft && scoped.isExplicitScope ? 'selected' : 'excluded',
    });
  }

  staleness(
    draft: Pick<LeadOutreachDraft, 'createdAt' | 'usedFacts' | 'subject' | 'body' | 'bodyZh'>,
    context: DraftSeller | null,
    buyer: Parameters<typeof buyerOutreachFacts>[0] | null,
  ) {
    if (!context) return { stale: true, reasons: ['seller_evidence_unavailable'] };
    const { preparedSeller: prepared, claims, offerings, footer } = context;
    // The reply footer is supplied by code and is never listed in usedFacts.
    // Also catch removal of every reply channel, when the new footer is empty.
    const hasFooter = draft.body.includes('\n\n—\nReply directly to ');
    if (footer ? !draft.body.endsWith(`\n\n${footer}`) : hasFooter) {
      return { stale: true, reasons: ['seller_reply_contact_changed'] };
    }
    if (!footer && Array.isArray(draft.usedFacts) && draft.usedFacts.includes('seller.name') &&
        context.seller.updatedAt > draft.createdAt) {
      return { stale: true, reasons: ['seller_profile_updated'] };
    }
    if (Array.isArray(draft.usedFacts) && draft.usedFacts.includes('seller.summary')) {
      return { stale: true, reasons: ['draft_rules_updated'] };
    }
    if (prepared.scoped.missingReasons.includes('no_approved_email_claims')) {
      return { stale: true, reasons: ['referenced_claim_changed_or_revoked'] };
    }
    const body = footer ? draft.body.slice(0, -footer.length - 2) : draft.body;
    const buyerFacts = buyer ? buyerOutreachFacts(buyer) : [];
    if (!prepared.scoped.ok || this.findDraftProductLeaks(
      [draft.subject, body, draft.bodyZh], prepared, buyer, buyerFacts, true,
    ).length > 0) {
      return { stale: true, reasons: ['referenced_offering_changed_or_removed'] };
    }
    const scopedClaimIds = new Set(prepared.scoped.claims.map((c) => c.id));
    const scopedOfferingIds = new Set(prepared.scoped.offerings.map((o) => o.id));
    return evaluateOutreachDraftStaleness(draft, {
      claims: claims.filter((c) => scopedClaimIds.has(c.id)),
      offerings: offerings.filter((o) => scopedOfferingIds.has(o.id)),
    });
  }
}

function visibleBuyerBrands(attributes: unknown, rendered: string | undefined): string[] {
  const entries = record(record(attributes).website_profile).carried_brands;
  if (!rendered || !Array.isArray(entries)) return [];
  const brands: string[] = [];
  let offset = 0;
  for (const entry of entries) {
    const brand = record(entry);
    const name = text(brand.name);
    if (!name) continue;
    const country = text(brand.country).toUpperCase();
    const label = country ? `${name} (${country})` : name;
    const end = offset + label.length;
    if (!rendered.startsWith(label, offset) || (end < rendered.length && !rendered.startsWith('; ', end))) break;
    brands.push(name);
    offset = end + 2;
  }
  return brands;
}

function sellerReplyContact(
  seller: { name: string; website: string | null; publicContacts: unknown },
  siteProfile: unknown,
): { sellerName: string; website: string | null; email: string | null; whatsapp: string | null } {
  const site = record(siteProfile);
  const contact = record(site.contact);
  // The seller website lives on CompanyProfile only; the site profile contract has no website.
  const website = text(seller.website) || null;
  const publicContacts = Array.isArray(seller.publicContacts) ? seller.publicContacts : [];
  const publicEmail = publicContacts
    .map((entry) => record(entry))
    .find((entry) => text(entry.type) === 'email' && EMAIL.test(text(entry.value)));
  const siteEmail = (Array.isArray(contact.publicEmails) ? contact.publicEmails : [])
    .map((value) => text(value))
    .find((value) => EMAIL.test(value));
  const email = publicEmail ? text(publicEmail.value) : (siteEmail ?? null);
  const whatsapp = (Array.isArray(contact.whatsappNumbers) ? contact.whatsappNumbers : [])
    .map((value) => text(value))
    .find((value) => isE164(value));
  return { sellerName: seller.name, website, email, whatsapp: whatsapp ?? null };
}
