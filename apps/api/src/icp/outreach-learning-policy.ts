// G will need an explicit mapping for each admitted fact. Until then, the v2
// wire states are stable and every disposition prevents learning side effects.
interface OutreachLearningFact {
  sourceCategory?: string | null;
  erased?: boolean;
  superseded?: boolean;
  changeKind?: string | null;
  eventType?: string | null;
  details?: { replyClass?: string };
  hasEvidence?: boolean;
}

const weakEvents = new Set([
  'engagement_created', 'contact_plan_available', 'touch_attempted', 'smtp_accepted',
  'bounce_temporary', 'out_of_office', 'manual_touch_completed', 'seller_reported_reply',
  'inquiry_drafted', 'deferred', 'legacy_opportunity_created',
]);

export function outreachLearningDecision(fact: OutreachLearningFact) {
  const learningState = fact.sourceCategory === 'test_or_demo' ? 'excluded_test' as const : 'held' as const;
  let reason: string;
  if (fact.erased || fact.superseded || fact.changeKind === 'retract') reason = 'inactive';
  else if (learningState === 'excluded_test') reason = 'test_or_demo';
  else if (!['system_observed', 'seller_confirmed'].includes(fact.sourceCategory ?? '')) reason = 'unclassified';
  else if (!fact.hasEvidence || weakEvents.has(fact.eventType ?? '') ||
    fact.details?.replyClass === 'out_of_office') reason = 'weak_signal';
  else reason = 'awaiting_learning_mapping';
  return { eligible: false, learningState, reason };
}
