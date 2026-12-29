BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.seller_document_limit
  VALIDATE CONSTRAINT seller_document_limit_bytes_bound;

COMMIT;
