BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Both tables are introduced by the preceding migration in this release.
-- Run this pair before enabling new writers. Never backfill guessed byte counts.
ALTER TABLE public.seller_document_limit
  ADD CONSTRAINT seller_document_limit_company_bound CHECK (max_per_company <= max_per_workspace);
ALTER TABLE public.seller_document_rejection
  ADD COLUMN workspace_bytes bigint NOT NULL CHECK (workspace_bytes >= 0),
  ADD COLUMN requested_bytes bigint NOT NULL CHECK (requested_bytes >= 0),
  ADD COLUMN max_bytes_per_workspace bigint NOT NULL CHECK (max_bytes_per_workspace > 0);
COMMIT;
