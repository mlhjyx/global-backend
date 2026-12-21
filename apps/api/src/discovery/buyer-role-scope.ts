import { BadRequestException, ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { directProductTerms, hasProductTerm, readProductIntent } from './product-intent';
import { companyWebsiteMatchAllowed, companyWebsiteSource, type CompanyOverviewPage } from './website-profile/company-overview';
import { salesPageHash } from '../shared-facts/website-sales-evidence';

export type BuyerRoleStatus = 'matched' | 'unknown' | 'other';

// A role preference, model label or search segment alone does not prove a buying relationship.
// Require a first-party statement about the selected product on a page already admitted for matching.
const ROLE_DECLARATIONS = {
  distributor: /^(?:we are (?:an? |the )?(?:(?:authorized|authorised|official|exclusive|independent|regional) )?(?:distributors?|dealers?|resellers?) (?:of|for) |we distribute |wir sind (?:ein |der )?(?:autorisierter )?(?:vertriebspartner|fachhändler|händler) für |(?:我们|我司|本公司)(?:是|为|经销|代理))(.+)$/iu,
  wholesaler: /^(?:we are (?:an? |the )?(?:specialist )?wholesalers? of |we wholesale |wir sind (?:ein )?großhändler für |(?:我们|我司|本公司)(?:是|为))(.+)$/iu,
  epc: /^(?:we are (?:an? |the )?(?:epc|engineering, procurement and construction) contractors? for |(?:我们|我司|本公司)(?:是|为|承担))(.+)$/iu,
  installer: /^(?:we (?:supply and )?install |we are (?:an? |the )?(?:certified )?installers? of |wir installieren |(?:我们|我司|本公司)(?:提供|负责|承接))(.+)$/iu,
  developer: /^(?:we are (?:an? |the )?project developers? for |(?:我们|我司|本公司)(?:是|为))(.+)$/iu,
  factory_direct: /^(?:we (?:use|purchase|procure|buy) (.+?) (?:in|for|at) our (?:factory|plant|production line)\b|(?:我厂|本厂|我们的工厂)(?:采购|使用|采用)(.+)$)/iu,
};
const CHINESE_BUSINESS: Record<keyof typeof ROLE_DECLARATIONS, RegExp> = {
  distributor: /(?:经销商|分销商|代理商)$/u,
  wholesaler: /批发商$/u,
  epc: /(?:工程总包|工程总承包|EPC 总包)(?:商)?$/iu,
  installer: /安装(?:服务)?$/u,
  developer: /项目开发商$/u,
  factory_direct: /.+/u,
};
type BuyerRole = keyof typeof ROLE_DECLARATIONS;
const isRole = (value: unknown): value is BuyerRole =>
  typeof value === 'string' && Object.hasOwn(ROLE_DECLARATIONS, value);
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export function validateStrictBuyerRoles(options?: { strictBuyerRoles?: boolean; buyerRoles?: readonly string[] }) {
  if (options?.strictBuyerRoles !== true) return;
  if (!Array.isArray(options.buyerRoles) || !options.buyerRoles.length || !options.buyerRoles.every(isRole)) {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '仅限模式需要至少一个受支持的买家角色。' } });
  }
}

interface Binding { workspaceId: string; icpId: string; companyId: string; domain: string | null }

// Only the server-minted frozen scope can opt in. General attribute edits cannot replace that scope.
function selection(attributes: unknown) {
  const scope = record(record(attributes).product_scope);
  if (scope.strictBuyerRoles !== true) return undefined;
  const roles = scope.selectedBuyerRoles;
  return Array.isArray(roles) && roles.every(isRole) ? roles : [];
}
// Evidence for a contractor review does not turn a preference into a delivery restriction.
const PROJECT_ROLES: BuyerRole[] = ['epc', 'installer', 'developer'];
interface RoleFact { role: BuyerRole; quoteHash: string }
interface RoleProof { sourceUrl: string; observedAt: string; pageHash: string; facts: RoleFact[] }
function bindingHash(
  scope: Binding, runId: string, roles: readonly BuyerRole[], attributes: unknown, proof: RoleProof,
) {
  const product = record(record(attributes).product_scope);
  return createHash('sha256').update(JSON.stringify([
    scope.workspaceId, scope.icpId, scope.companyId, scope.domain, runId, roles,
    product.sellerCompanyId, product.confirmedOfferingIds, product.confirmedProducts, product.targetMarkets,
    proof.sourceUrl, proof.observedAt, proof.pageHash, proof.facts.map(fact => [fact.role, fact.quoteHash]),
  ])).digest('hex');
}

export function collectBuyerRoleEvidence(
  attributes: unknown, binding: Binding & { runId: string },
  candidate: { buyerPage?: CompanyOverviewPage; identityConflict?: boolean; evidenceLimit?: unknown },
) {
  const selected = selection(attributes);
  const roles = selected ?? PROJECT_ROLES;
  const page = candidate.buyerPage;
  if (!roles?.length || !page || candidate.identityConflict || candidate.evidenceLimit ||
      !companyWebsiteSource(page.url, binding.domain) || !Number.isFinite(Date.parse(page.fetchedAt))) return undefined;
  const terms = directProductTerms(readProductIntent(attributes));
  if (!terms.length) return undefined;
  const facts = declaredBuyerRoles(page.text, terms).filter(fact => selected || PROJECT_ROLES.includes(fact.role));
  if (!facts.length) return undefined;
  const proof = {
    sourceUrl: page.url, pageHash: salesPageHash(page.text), observedAt: page.fetchedAt, facts,
  };
  return { ...proof, binding: bindingHash(binding, binding.runId, roles, attributes, proof) };
}

/** Use the same evidence standard at judgment time and when claiming the restricted role. */
export function declaredBuyerRoles(text: string, terms: readonly string[]): RoleFact[] {
  const proofs = new Map<BuyerRole, string>();
  for (const sentence of text.normalize('NFKC').split(/[.?!。？！;；\n]+/u)) {
    const line = sentence.trim().replace(/\s+/gu, ' ');
    if (!line || line.length > 360 || !hasProductTerm(line, terms)) continue;
    if (/^(?:we|wir|本公司|我司|我们|我厂).{0,50}(?:\b(?:no longer|not|never|formerly|nicht|kein)\b|不再|不是|并非)/iu.test(line)) {
      return [];
    }
    if (/\b(?:not|never|formerly|without|except|no longer|looking for|seeking|but)\b|不|并非|曾经|除外|寻找|客户/iu.test(line)) continue;
    for (const role of Object.keys(ROLE_DECLARATIONS) as BuyerRole[]) {
      const match = ROLE_DECLARATIONS[role].exec(line);
      const object = match?.[1] ?? match?.[2];
      if (!object || (/^\p{Script=Han}/u.test(line) && !CHINESE_BUSINESS[role].test(object))) continue;
      if (/\b(?:only|solely|exclusively)\b.{0,50}\b(?:parts?|spares?|repairs?|components?|accessories)\b|仅(?:供应|提供|维修).{0,30}(?:配件|备件)/iu.test(object)) continue;
      // Keep the product tied to the declared activity, not a later clause or an accessory.
      const subject = object.split(/\b(?:and|but|for|to|who|that|using|with)\b|[,，、]|以及|并且|用于/iu)[0]!;
      if (!hasProductTerm(subject, terms) || /\b(?:spares?|parts?|components?|accessories|repairs?)\b|零配件|配件|备件/iu.test(subject)) continue;
      proofs.set(role, salesPageHash(line));
    }
  }
  return [...proofs].map(([role, quoteHash]) => ({ role, quoteHash }));
}

export function buyerRoleStatus(
  attributes: unknown, binding: Binding, fitReasons: unknown,
): BuyerRoleStatus | undefined {
  const roles = selection(attributes);
  return roles ? boundRoleStatus(attributes, binding, fitReasons, roles) : undefined;
}

export function scoringBuyerRoleStatus(attributes: unknown, binding: Binding, fitReasons: unknown) {
  const strict = buyerRoleStatus(attributes, binding, fitReasons);
  if (strict || record(record(fitReasons).buyerVerification).primaryRole !== 'project_contractor') return strict;
  return boundRoleStatus(attributes, binding, fitReasons, PROJECT_ROLES) === 'matched' ? 'matched' : undefined;
}

function boundRoleStatus(attributes: unknown, binding: Binding, fitReasons: unknown, roles: readonly BuyerRole[]): BuyerRoleStatus {
  const { buyerRunId, buyerRoleEvidence } = record(fitReasons);
  const proof = record(buyerRoleEvidence);
  const validHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
  if (!roles.length || typeof buyerRunId !== 'string' || !buyerRunId ||
      typeof proof.sourceUrl !== 'string' ||
      !companyWebsiteSource(proof.sourceUrl, binding.domain) || !validHash(proof.pageHash) ||
      typeof proof.observedAt !== 'string' || !Number.isFinite(Date.parse(proof.observedAt)) ||
      !Array.isArray(proof.facts) || !proof.facts.length) return 'unknown';
  const facts: RoleFact[] = [];
  for (const fact of proof.facts) {
    const { role, quoteHash } = record(fact);
    if (!isRole(role) || !validHash(quoteHash)) return 'unknown';
    facts.push({ role, quoteHash });
  }
  const digest = bindingHash(binding, buyerRunId, roles, attributes, {
    sourceUrl: proof.sourceUrl, pageHash: proof.pageHash, observedAt: proof.observedAt, facts,
  });
  if (proof.binding !== digest) return 'unknown';
  return facts.some(fact => roles.includes(fact.role)) ? 'matched' : 'other';
}

export async function ensureBuyerRoleForDelivery(
  tx: Pick<Prisma.TransactionClient, 'sourcePolicy'>, attributes: unknown, binding: Binding, reasons: unknown,
) {
  const status = buyerRoleStatus(attributes, binding, reasons);
  if (!status) return;
  const proof = record(record(reasons).buyerRoleEvidence);
  if (status === 'matched' && typeof proof.sourceUrl === 'string' &&
      await companyWebsiteMatchAllowed(tx, proof.sourceUrl)) return;
  const other = status === 'other';
  throw new ConflictException({ error: {
    code: 'INVALID_STATE',
    details: { reason: other ? 'BUYER_ROLE_OUT_OF_SCOPE' : 'BUYER_ROLE_UNVERIFIED' },
    message: other ? '已核实为其他角色，未列入本次限定范围。' : '尚无符合本次限定角色的有效证据，请先核实。',
  } });
}
