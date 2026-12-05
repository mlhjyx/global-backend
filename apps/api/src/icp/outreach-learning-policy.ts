// G will need an explicit mapping for each admitted fact. Until then, the v2
// wire states are stable and every disposition prevents learning side effects.
interface OutreachLearningFact {
  sourceCategory?: string | null;
  erased?: boolean;
  superseded?: boolean;
  changeKind?: string | null;
  eventType?: string | null;
  hasEvidence?: boolean;
}

export function outreachLearningDecision(fact: OutreachLearningFact) {
  const learningState = fact.sourceCategory === 'test_or_demo' ? 'excluded_test' as const : 'held' as const;
  let reason: string;
  if (fact.erased || fact.superseded || fact.changeKind === 'retract') reason = 'inactive';
  else if (learningState === 'excluded_test') reason = 'test_or_demo';
  else if (!['system_observed', 'seller_confirmed'].includes(fact.sourceCategory ?? '')) reason = 'unclassified';
  else if (!fact.hasEvidence || fact.eventType === 'seller_reported_reply' ||
    fact.eventType === 'legacy_opportunity_created') reason = 'weak_signal';
  else reason = 'awaiting_learning_mapping';
  return { eligible: false, learningState, reason };
}
