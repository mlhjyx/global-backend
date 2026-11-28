import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = fileURLToPath(new URL('../../../../packages/db/prisma/migrations/', import.meta.url));
const MIGRATION = '20261128140000_platform_shared_entity_graph_v2';
const PREDECESSOR = '20261127180000_google_places_discovery_provider';

describe('Wave 2 7-Layer platform_shared Entity Graph migration integrity', () => {
  const sql = readFileSync(`${MIGRATIONS}${MIGRATION}/migration.sql`, 'utf8');

  it('orders strictly after 20261127180000_google_places_discovery_provider and is transaction-bounded', () => {
    const dirs = readdirSync(MIGRATIONS).sort();
    expect(dirs).toContain(PREDECESSOR);
    expect(dirs).toContain(MIGRATION);
    expect(MIGRATION > PREDECESSOR).toBe(true);
    expect(sql.trim().startsWith('--')).toBe(true);
    expect(sql).toContain('BEGIN;');
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain('COMMIT;');
  });

  it('adds all 7 layers with zero natural-person PII columns', () => {
    const requiredColumns = [
      // Layer 1
      'entity_id',
      'alias_domains',
      'legal_aliases',
      'parent_entity_domain',
      'registry_ids',
      'operating_status',
      // Layer 2
      'employee_band',
      'revenue_band',
      'capital_band',
      'locations',
      'domain_age_years',
      // Layer 3
      'partner_brands',
      'supply_chain_signals',
      // Layer 4
      'application_segments',
      'tech_spec_tags',
      'certifications',
      'end_markets',
      // Layer 5
      'trade_fair_years',
      'signals_summary',
      // Layer 6
      'role_email_buckets',
      'supplier_portal_url',
      'public_whatsapp',
      'management_page_url',
      'mx_provider',
      'mail_security',
      'email_pattern',
      'preferred_fetch_strategy',
      // Layer 7
      'sanctions_status',
      'sanctions_screened_at',
      'source_trust_tier',
      'field_provenance',
      'last_verified_at',
      'fact_version_hash',
      'health_status',
      'dead_signal_count',
      'hard_bounce_count',
      'suppressed_at',
      'suppressed_reason',
      'embedding vector(1024)',
      'embed_model',
      'embed_version',
      'search_text',
    ];
    for (const col of requiredColumns) {
      expect(sql).toContain(col);
    }

    // Structurally zero natural-person PII or tenant columns added
    expect(sql).not.toMatch(/ADD COLUMN[^;]+\b(?:person_name|personal_email|personal_linkedin|workspace_id|raw_html)\b/i);
  });

  it('enforces closed-vocabulary template-only email_pattern, PII trigger, and HNSW + pg_trgm indexes', () => {
    expect(sql).toContain("platform_shared_company_fact_email_pattern_chk");
    expect(sql).toContain("'{first}.{last}'");
    expect(sql).toContain('CREATE OR REPLACE FUNCTION platform_shared.assert_strict_role_email');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION platform_shared.assert_company_fact_no_pii');
    expect(sql).toContain('ADR003_FORBIDDEN_ROLE_EMAIL_BUCKET');
    expect(sql).toContain('ADR003_FORBIDDEN_REGISTRY_ID_KEY');
    expect(sql).toContain('ADR003_PII_FORBIDDEN_IN_OBJECTIVE_FIELD');
    expect(sql).toContain('ADR003_FORBIDDEN_TENANT_OR_PII_KEY');
    expect(sql).toContain('COALESCE(NEW.homepage_url');
    expect(sql).toContain('COALESCE(NEW.inquiry_form_url');
    expect(sql).toContain('COALESCE(NEW.contact_page_url');
    expect(sql).toContain('COALESCE(NEW.impressum_url');
    expect(sql).toContain('NEW.switchboard_phones::text');
    expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS vector;');
    expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS pg_trgm;');
    expect(sql).toContain('USING hnsw ((embedding::halfvec(1024)) halfvec_cosine_ops)');
    expect(sql).toContain('USING gin (search_text gin_trgm_ops)');
  });

  it('preserves app_user SELECT-only privilege boundary and never mutates pg_default_acl', () => {
    expect(sql).toContain('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE platform_shared.company_fact FROM app_user;');
    expect(sql).toContain('GRANT SELECT ON TABLE platform_shared.company_fact TO app_user;');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform_shared.company_fact TO platform_writer;');
    expect(sql).not.toMatch(/ALTER DEFAULT PRIVILEGES/i);
  });
});
