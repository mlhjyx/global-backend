// This file is shared with the workflow sandbox. Keep it free of Node imports.
const ACCOUNT_KEY = /^campaign\.plan:campaign:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}):[0-9a-f]{64}$/;
const LEGACY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LEGACY_FIELDS = [
  'accountKey', 'authorityId', 'purpose', 'replay',
  'requestSha256', 'scopeKey', 'subjectId', 'subjectType',
].join('\0');

export interface LegacyCampaignPlanBinding {
  readonly accountKey: string;
  readonly authorityId: string;
  readonly purpose: 'campaign.plan';
  readonly replay: false;
  readonly requestSha256: string;
  readonly scopeKey: string;
  readonly subjectId: string;
  readonly subjectType: 'campaign';
}

export type CampaignPlanActivityOperation =
  | { operationAccountKey: string; executionBudget?: never }
  | { operationAccountKey?: never; executionBudget: LegacyCampaignPlanBinding };

export function isCampaignPlanOperationKey(key: unknown, campaignId?: string): key is string {
  if (typeof key !== 'string') return false;
  const match = ACCOUNT_KEY.exec(key);
  return match !== null && match[0] === key && (campaignId === undefined || match[1] === campaignId);
}

/**
 * The v2 workflow start and scheduled activity payloads both recorded
 * `executionBudget`. Keep the v2 campaign-only validation and use its exact
 * stored key when a pending activity is picked up or retried by a new worker.
 */
export function legacyCampaignPlanAccountKey(workspaceId: string, value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const binding = value as Partial<LegacyCampaignPlanBinding>;
  if (
    Object.keys(binding).sort().join('\0') !== LEGACY_FIELDS ||
    typeof binding.authorityId !== 'string' || !LEGACY_UUID.test(binding.authorityId) ||
    typeof binding.scopeKey !== 'string' || !LEGACY_UUID.test(binding.scopeKey) ||
    binding.scopeKey !== workspaceId ||
    binding.replay !== false ||
    binding.purpose !== 'campaign.plan' ||
    binding.subjectType !== 'campaign' ||
    typeof binding.subjectId !== 'string' || binding.subjectId.length === 0 ||
    typeof binding.requestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(binding.requestSha256) ||
    typeof binding.accountKey !== 'string' || binding.accountKey.length > 200 ||
    [...binding.accountKey].some((character) => character.charCodeAt(0) < 32) ||
    binding.accountKey !== `campaign.plan:campaign:${binding.subjectId}:${binding.requestSha256}`
  ) {
    return undefined;
  }
  return binding.accountKey;
}
