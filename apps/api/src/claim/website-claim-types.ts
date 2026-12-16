import type { Prisma } from '@prisma/client';

// Extraction is open to new terms. Only reviewed, registered types can be used as website facts.
export const WEBSITE_CLAIM_TYPES = [
  'capability', 'certification', 'case', 'param', 'moq', 'lead_time', 'market',
  'company_fact', 'value_prop', 'forbidden_expression_candidate',
] as const;
export type WebsiteClaimType = typeof WEBSITE_CLAIM_TYPES[number];
const known = new Set<string>(WEBSITE_CLAIM_TYPES);
export function isWebsiteClaimType(value: unknown): value is WebsiteClaimType {
  return typeof value === 'string' && known.has(value);
}

export function requiresTypeReview(source: string | undefined | null, type: string): boolean {
  return source === 'website' && !isWebsiteClaimType(type);
}

// Scope the restriction to website sources, including previously approved extractions.
// Keep the predicate inside the database query, before pagination or a take limit.
export function eligibleWebsiteType(): Prisma.ClaimWhereInput {
  return {
    OR: [
      { type: { in: [...WEBSITE_CLAIM_TYPES] } },
      { sourceId: null },
      { source: { is: { type: { not: 'website' } } } },
    ],
  };
}
