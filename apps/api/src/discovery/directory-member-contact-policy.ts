import { ASSOCIATION_DIRECTORY_CATALOG } from './association-directory-catalog';

/**
 * S6 ⑧ main switch: member contacts and full addresses from directory cards.
 * Off unless DIRECTORY_MEMBER_CONTACT_ADDRESS_ENABLED=1 and the parent card switch
 * DIRECTORY_CARD_EVIDENCE_ENABLED=1 (same rule as directoryCardEvidenceEnabled()).
 */
export function directoryMemberContactAddressEnabled(): boolean {
  return process.env.DIRECTORY_MEMBER_CONTACT_ADDRESS_ENABLED === '1'
    && process.env.DIRECTORY_CARD_EVIDENCE_ENABLED === '1';
}

const REVIEWED_DIRECTORY_POLICY_DOMAINS: ReadonlySet<string> = new Set(
  ASSOCIATION_DIRECTORY_CATALOG.map((entry) => entry.domain),
);

/**
 * The 36 reviewed directory source_policy rows allow personal data and enrichment
 * (owner decision 2026-12-06, migration 20261206181000). Until the main switch is on,
 * callers read those rows the way they were before: personalData=false, discovery only.
 */
export function directoryMemberContactPolicyWithheld(policyDomain: string): boolean {
  return REVIEWED_DIRECTORY_POLICY_DOMAINS.has(policyDomain) && !directoryMemberContactAddressEnabled();
}
