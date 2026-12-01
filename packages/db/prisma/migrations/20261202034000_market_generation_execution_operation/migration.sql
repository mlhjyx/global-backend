BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL row_security = off;

CREATE TABLE public.execution_operation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  producer varchar(100) NOT NULL,
  subject_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  operation_key varchar(200) NOT NULL,
  request_sha256 char(64) NOT NULL,
  state varchar(16) NOT NULL DEFAULT 'IN_FLIGHT',
  result_schema varchar(100),
  result_digest char(64),
  result_json jsonb,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT execution_operation_workspace_id_key UNIQUE(workspace_id, id),
  CONSTRAINT execution_operation_attempt_key UNIQUE(workspace_id, producer, subject_id, attempt_id, operation_key),
  CONSTRAINT execution_operation_shape CHECK (
    request_sha256 ~ '^[0-9a-f]{64}$'
    AND state IN ('IN_FLIGHT', 'SUCCEEDED', 'FAILED', 'UNKNOWN')
    AND ((state = 'SUCCEEDED' AND
      result_schema IS NOT NULL AND result_digest IS NOT NULL
      AND result_digest ~ '^[0-9a-f]{64}$'
      AND jsonb_typeof(result_json) = 'object'
      AND result_json->>'schema' IS NOT DISTINCT FROM result_schema
      AND result_json->>'digest' IS NOT DISTINCT FROM result_digest)
      OR (state <> 'SUCCEEDED' AND num_nonnulls(result_schema, result_digest, result_json) = 0))
  )
);

ALTER TABLE public.market_candidate_generation_attempt ADD COLUMN operation_id uuid;
DROP TRIGGER market_candidate_generation_attempt_binding ON public.market_candidate_generation_attempt;

-- Preserve exact result identifiers and payloads. Receipt-less settlements or unfinished
-- attempts have no proof of a reproducible result and remain unknown after the cutover.
INSERT INTO public.execution_operation(
  id, workspace_id, producer, subject_id, attempt_id, operation_key, request_sha256,
  state, result_schema, result_digest, result_json, created_at
)
SELECT COALESCE(o.id, a.id), a.workspace_id, 'market.candidates.generate', a.generation_id,
  a.id, a.expected_operation_key, a.request_sha256,
  CASE WHEN proof.ready THEN 'SUCCEEDED' WHEN o.status = 'RELEASED' THEN 'FAILED' ELSE 'UNKNOWN' END,
  CASE WHEN proof.ready THEN o.result_schema END,
  CASE WHEN proof.ready THEN o.result_digest END,
  CASE WHEN proof.ready THEN o.result_json END,
  a.admitted_at
FROM public.market_candidate_generation_attempt a
JOIN public.tool_budget_account b ON b.scope_key = a.scope_key AND b.account_key = a.account_key
  AND b.authority_id = a.authority_id AND b.generation = a.account_generation
LEFT JOIN public.tool_budget_operation o ON o.scope_key = b.scope_key AND o.account_id = b.id
  AND o.generation = a.account_generation AND o.operation_key = a.expected_operation_key
CROSS JOIN LATERAL (SELECT (
  o.status = 'SETTLED' AND o.result_schema = 'market-candidates-generation/v1'
  AND o.result_digest ~ '^[0-9a-f]{64}$'
  AND o.result_json->>'schema' = o.result_schema AND o.result_json->>'digest' = o.result_digest
) IS TRUE AS ready) proof;

UPDATE public.market_candidate_generation_attempt a SET operation_id = o.id
FROM public.execution_operation o
WHERE o.workspace_id = a.workspace_id AND o.attempt_id = a.id AND o.producer = 'market.candidates.generate';

ALTER TABLE public.market_candidate_generation_attempt
  ALTER COLUMN operation_id SET NOT NULL,
  DROP CONSTRAINT market_candidate_generation_attempt_authority_fkey,
  DROP CONSTRAINT market_candidate_generation_attempt_account_fkey,
  DROP CONSTRAINT market_candidate_generation_attempt_shape,
  DROP COLUMN scope_key,
  DROP COLUMN authority_id,
  DROP COLUMN account_key,
  DROP COLUMN account_generation,
  ADD CONSTRAINT market_candidate_generation_attempt_operation_fkey
    FOREIGN KEY (workspace_id, operation_id) REFERENCES public.execution_operation(workspace_id, id) NOT VALID,
  ADD CONSTRAINT market_candidate_generation_attempt_shape
    CHECK (request_sha256 ~ '^[0-9a-f]{64}$' AND expected_operation_key ~ '^[0-9a-f]{64}$') NOT VALID;
ALTER TABLE public.market_candidate_generation_attempt
  VALIDATE CONSTRAINT market_candidate_generation_attempt_operation_fkey;
ALTER TABLE public.market_candidate_generation_attempt
  VALIDATE CONSTRAINT market_candidate_generation_attempt_shape;
CREATE UNIQUE INDEX market_candidate_generation_attempt_operation_key
  ON public.market_candidate_generation_attempt(workspace_id, operation_id);

ALTER TABLE public.execution_domain_ack
  ALTER COLUMN authority_id DROP NOT NULL,
  ALTER COLUMN account_id DROP NOT NULL,
  ALTER COLUMN usage DROP NOT NULL,
  ALTER COLUMN cost_basis DROP NOT NULL,
  ADD COLUMN operation_contract_version smallint NOT NULL DEFAULT 1,
  ADD COLUMN operation_workspace_id uuid GENERATED ALWAYS AS (
    CASE WHEN operation_contract_version = 2 THEN scope_key::uuid END
  ) STORED,
  ADD COLUMN legacy_operation_id uuid GENERATED ALWAYS AS (
    CASE WHEN operation_contract_version = 1 THEN operation_id END
  ) STORED,
  DROP CONSTRAINT execution_domain_ack_operation_fkey,
  DROP CONSTRAINT execution_domain_ack_shape_check,
  DROP CONSTRAINT execution_domain_ack_ack_json_check,
  ADD CONSTRAINT execution_domain_ack_legacy_operation_fkey
    FOREIGN KEY(scope_key, legacy_operation_id) REFERENCES public.tool_budget_operation(scope_key, id) NOT VALID,
  ADD CONSTRAINT execution_domain_ack_execution_operation_fkey
    FOREIGN KEY(operation_workspace_id, operation_id) REFERENCES public.execution_operation(workspace_id, id) NOT VALID;
ALTER TABLE public.execution_domain_ack VALIDATE CONSTRAINT execution_domain_ack_legacy_operation_fkey;
ALTER TABLE public.execution_domain_ack VALIDATE CONSTRAINT execution_domain_ack_execution_operation_fkey;
ALTER TABLE public.execution_domain_ack ADD CONSTRAINT execution_domain_ack_shape_check CHECK ((
  CASE operation_contract_version
  WHEN 1 THEN num_nonnulls(authority_id, account_id, usage, cost_basis) = 4 AND (
    "ack_id" ~ '^[0-9a-f]{64}$'
    AND "result_digest" ~ '^[0-9a-f]{64}$'
    AND "domain_ack_key" ~ '^[0-9a-f]{64}$'
    AND "domain_revision" ~ '^[0-9a-f]{64}$'
    AND "result_strategy" IN ('typed_projection', 'artifact_reference')
    AND (
      ("result_strategy" = 'typed_projection' AND "artifact_id" IS NULL)
      OR (
        "result_strategy" = 'artifact_reference'
        AND char_length("artifact_id") BETWEEN 1 AND 200
      )
    )
    AND execution_receipt_facts_valid_v1(
      "result_schema", "usage", "cost_basis"
    )
  ) AND (jsonb_typeof("ack_json") = 'object'
    AND "ack_json" ?& ARRAY[
      'accountId', 'ackId', 'artifactId', 'authorityId', 'consumer',
      'costBasis', 'domainAckKey', 'domainAggregateType', 'domainRevision',
      'operationId', 'operationKey', 'resultDigest', 'resultSchema',
      'resultStrategy', 'schemaVersion', 'scopeKey', 'usage'
    ]
    AND (
      "ack_json" - ARRAY[
        'accountId', 'ackId', 'artifactId', 'authorityId', 'consumer',
        'costBasis', 'domainAckKey', 'domainAggregateType', 'domainRevision',
        'operationId', 'operationKey', 'resultDigest', 'resultSchema',
        'resultStrategy', 'schemaVersion', 'scopeKey', 'usage'
      ]
    ) = '{}'::jsonb
    AND "ack_json"->>'schemaVersion' = 'domain-ack/v1'
    AND "ack_json"->>'ackId' = "ack_id"
    AND "ack_json"->>'operationId' = "operation_id"::text
    AND "ack_json"->>'operationKey' = "operation_key"
    AND "ack_json"->>'authorityId' = "authority_id"::text
    AND "ack_json"->>'accountId' = "account_id"::text
    AND "ack_json"->>'scopeKey' = "scope_key"
    AND "ack_json"->>'consumer' = "consumer"
    AND "ack_json"->>'domainAggregateType' = "domain_aggregate_type"
    AND "ack_json"->>'domainAckKey' = "domain_ack_key"
    AND "ack_json"->>'domainRevision' = "domain_revision"
    AND "ack_json"->>'resultStrategy' = "result_strategy"
    AND "ack_json"->>'resultSchema' = "result_schema"
    AND "ack_json"->>'resultDigest' = "result_digest"
    AND "ack_json"->'artifactId' = COALESCE(
      to_jsonb("artifact_id"), 'null'::jsonb
    )
    AND "ack_json"->'usage' = "usage"
    AND "ack_json"->>'costBasis' = "cost_basis"
  )
  WHEN 2 THEN num_nonnulls(authority_id, account_id, usage, cost_basis, artifact_id) = 0
    AND result_strategy = 'typed_projection'
    AND ack_id ~ '^[0-9a-f]{64}$' AND result_digest ~ '^[0-9a-f]{64}$'
    AND domain_ack_key ~ '^[0-9a-f]{64}$' AND domain_revision ~ '^[0-9a-f]{64}$'
    AND ack_json = jsonb_build_object(
      'schemaVersion', 'domain-ack/v2', 'ackId', ack_id, 'scopeKey', scope_key,
      'operationId', operation_id, 'operationKey', operation_key, 'consumer', consumer,
      'domainAggregateType', domain_aggregate_type, 'domainAckKey', domain_ack_key,
      'domainRevision', domain_revision, 'resultSchema', result_schema,
      'resultStrategy', result_strategy, 'resultDigest', result_digest)
  ELSE false END
) IS TRUE) NOT VALID;
ALTER TABLE public.execution_domain_ack VALIDATE CONSTRAINT execution_domain_ack_shape_check;

CREATE FUNCTION public.guard_execution_operation_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'IN_FLIGHT' THEN
      RAISE EXCEPTION 'EXECUTION_OPERATION_INITIAL_STATE' USING ERRCODE = '23514';
    END IF;
  ELSIF to_jsonb(NEW) - ARRAY['state','result_schema','result_digest','result_json']
      IS DISTINCT FROM to_jsonb(OLD) - ARRAY['state','result_schema','result_digest','result_json']
    OR OLD.state <> 'IN_FLIGHT' OR NEW.state = 'IN_FLIGHT' THEN
    RAISE EXCEPTION 'EXECUTION_OPERATION_TRANSITION_INVALID' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_execution_operation BEFORE INSERT OR UPDATE ON public.execution_operation
  FOR EACH ROW EXECUTE FUNCTION public.guard_execution_operation_v1();
ALTER TABLE public.execution_operation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.execution_operation FORCE ROW LEVEL SECURITY;
CREATE POLICY execution_operation_workspace ON public.execution_operation
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON public.execution_operation FROM PUBLIC, app_user;
GRANT SELECT, INSERT ON public.execution_operation TO app_user;
GRANT UPDATE (state, result_schema, result_digest, result_json) ON public.execution_operation TO app_user;
REVOKE ALL ON FUNCTION public.guard_execution_operation_v1() FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.market_candidate_generation_attempt_binding_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'MARKET_GENERATION_ATTEMPT_APPEND_ONLY' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.market_candidate_generation g
    JOIN public.execution_operation o ON o.workspace_id = NEW.workspace_id AND o.id = NEW.operation_id
      AND o.producer = 'market.candidates.generate' AND o.subject_id = g.id
      AND o.attempt_id = NEW.id AND o.operation_key = NEW.expected_operation_key
      AND o.request_sha256 = NEW.request_sha256 AND o.state = 'IN_FLIGHT'
    WHERE g.id = NEW.generation_id AND g.workspace_id = NEW.workspace_id AND g.company_id = NEW.company_id
      AND NEW.request_sha256 = encode(public.digest(
        '{"body":{"intentDigest":"'||g.intent_digest||'"},"generationId":"'||g.id::text||
        '","operation":"POST /market-candidate-generations/:generationId/execute"}','sha256'),'hex')
  ) THEN
    RAISE EXCEPTION 'MARKET_GENERATION_ATTEMPT_BINDING_INVALID' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER market_candidate_generation_attempt_binding
  BEFORE INSERT OR UPDATE ON public.market_candidate_generation_attempt
  FOR EACH ROW EXECUTE FUNCTION public.market_candidate_generation_attempt_binding_v1();

CREATE OR REPLACE FUNCTION public.market_candidate_generation_terminal_v1(g public.market_candidate_generation)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
SELECT EXISTS (
  SELECT 1 FROM public.market_candidate_generation_attempt a
  JOIN public.execution_operation o ON o.workspace_id = a.workspace_id AND o.id = a.operation_id
    AND o.producer = 'market.candidates.generate' AND o.subject_id = g.id AND o.attempt_id = a.id
    AND o.operation_key = a.expected_operation_key AND o.request_sha256 = a.request_sha256
    AND o.id = g.execution_operation_id AND o.state = 'SUCCEEDED'
  JOIN public.execution_domain_ack k ON k.ack_id = g.consumer_ack_id AND k.scope_key = o.workspace_id::text
    AND k.operation_id = o.id AND k.operation_key = o.operation_key
  WHERE a.id = g.active_attempt_id AND a.workspace_id = g.workspace_id
    AND a.company_id = g.company_id AND a.generation_id = g.id
    AND g.result_schema = 'market-candidates-generation/v1' AND g.result_digest ~ '^[0-9a-f]{64}$'
    AND o.result_schema = g.result_schema AND o.result_digest = g.result_digest
    AND k.result_strategy = 'typed_projection' AND k.artifact_id IS NULL
    AND k.result_schema = g.result_schema AND k.result_digest = g.result_digest
    AND k.consumer = 'MarketCandidateGenerationService.apply' AND k.domain_aggregate_type = 'MarketCandidateGeneration'
    AND k.domain_ack_key = encode(public.digest(g.id::text, 'sha256'), 'hex')
    AND k.domain_revision = encode(public.digest('1', 'sha256'), 'hex')
    AND (g.phase = 'NOT_APPLIED' OR EXISTS (
      SELECT 1 FROM public.market_candidate_set s WHERE s.id = g.set_id AND s.workspace_id = g.workspace_id
        AND s.company_id = g.company_id AND s.initial_operation_id = g.id
    ))
);
$$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.market_candidate_generation g
    WHERE g.phase IN ('PERSISTED','NOT_APPLIED')
      AND NOT public.market_candidate_generation_terminal_v1(g)
  ) THEN
    RAISE EXCEPTION 'MARKET_GENERATION_HISTORICAL_ACK_INVALID' USING ERRCODE = '23514';
  END IF;
END $$;

CREATE FUNCTION public.record_market_generation_operation_ack_v2(p_generation_id uuid, p_operation_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o public.execution_operation%ROWTYPE;
  v_workspace uuid := public.current_workspace_id();
  v_consumer text := 'MarketCandidateGenerationService.apply';
  v_aggregate text := 'MarketCandidateGeneration';
  v_domain_key text := encode(public.digest(p_generation_id::text, 'sha256'), 'hex');
  v_revision text := encode(public.digest('1', 'sha256'), 'hex');
  v_ack_id text;
BEGIN
  IF session_user <> 'app_user' OR current_setting('role', true) IS DISTINCT FROM 'none' OR v_workspace IS NULL THEN
    RAISE EXCEPTION 'EXECUTION_OPERATION_ACK_DENIED' USING ERRCODE = '42501';
  END IF;
  SELECT op.* INTO STRICT o
  FROM public.market_candidate_generation g
  JOIN public.market_candidate_generation_attempt a ON a.id = g.active_attempt_id
    AND a.workspace_id = g.workspace_id AND a.company_id = g.company_id AND a.generation_id = g.id
  JOIN public.execution_operation op ON op.workspace_id = a.workspace_id AND op.id = a.operation_id
    AND op.producer = 'market.candidates.generate' AND op.subject_id = g.id AND op.attempt_id = a.id
    AND op.operation_key = a.expected_operation_key AND op.request_sha256 = a.request_sha256
  WHERE g.workspace_id = v_workspace AND g.id = p_generation_id AND op.id = p_operation_id
    AND g.phase = 'RESULT_READY' AND op.state = 'SUCCEEDED'
    AND op.result_schema = 'market-candidates-generation/v1'
  FOR UPDATE OF g;
  v_ack_id := encode(public.digest(
    concat_ws(':','domain-ack/v2',v_workspace,o.id,v_consumer,v_aggregate,v_domain_key,v_revision,o.result_digest), 'sha256'
  ), 'hex');
  INSERT INTO public.execution_domain_ack (
    operation_contract_version, ack_id, operation_id, operation_key, scope_key, consumer, domain_aggregate_type,
    domain_ack_key, domain_revision, result_strategy, result_schema, result_digest, ack_json
  ) VALUES (
    2, v_ack_id, o.id, o.operation_key, v_workspace::text, v_consumer, v_aggregate, v_domain_key, v_revision,
    'typed_projection', o.result_schema, o.result_digest,
    jsonb_build_object('schemaVersion','domain-ack/v2','ackId',v_ack_id,'scopeKey',v_workspace::text,
      'operationId',o.id,'operationKey',o.operation_key,'consumer',v_consumer,'domainAggregateType',v_aggregate,
      'domainAckKey',v_domain_key,'domainRevision',v_revision,'resultSchema',o.result_schema,
      'resultStrategy','typed_projection','resultDigest',o.result_digest)
  );
  RETURN v_ack_id;
END $$;
REVOKE ALL ON FUNCTION public.record_market_generation_operation_ack_v2(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_market_generation_operation_ack_v2(uuid, uuid) TO app_user;

COMMIT;
