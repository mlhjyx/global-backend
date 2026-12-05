BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "sanctions_screening_evidence"
  ADD CONSTRAINT "sanctions_screening_evidence_matches_check" CHECK (
    CASE WHEN jsonb_typeof("matches") = 'array'
      THEN ("outcome" = 'clear') = (jsonb_array_length("matches") = 0)
      ELSE false
    END
  ) NOT VALID;
ALTER TABLE "sanctions_screening_evidence"
  VALIDATE CONSTRAINT "sanctions_screening_evidence_matches_check";

COMMIT;
