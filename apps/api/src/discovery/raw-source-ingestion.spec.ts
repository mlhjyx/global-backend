// Test intent source-mined from tugjvnh@70885cdb; rewritten for current main.
import { describe, expect, it } from "vitest";
import {
  RAW_SOURCE_INGEST_VERSION,
  prepareRawSourceBatch,
  rawPayloadHash,
  rawSourceIngestLimits,
  reconcileRawSourceBatch,
  resolveRawSourceBatchByIndex,
  type RawSourcePolicySnapshot,
} from "./raw-source-ingestion";
import { PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN } from "./source-policy-scope";

function comparableRawRow(row: {
  fetchedAt: Date | null;
  expiresAt: Date;
  [key: string]: unknown;
}) {
  return {
    ...row,
    fetchedAt: row.fetchedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString(),
  };
}

const NOW = new Date("2026-08-26T00:00:00.000Z");
const LIMITS = Object.freeze({
  maxRecordBytes: 512,
  maxBatchBytes: 1_024,
  defaultRetentionDays: 30,
});
const POLICIES: RawSourcePolicySnapshot[] = [
  {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    domain: "registry.example",
    retentionDays: 90,
    reviewStatus: "APPROVED",
    allowedPurpose: ["discovery"],
    updatedAt: new Date("2026-08-25T00:00:00.000Z"),
  },
];

function companyRecord(overrides: Record<string, unknown> = {}) {
  return {
    externalId: "company-1",
    name: "Acme GmbH",
    domain: "acme.example",
    country: "DE",
    attributes: { products: ["pump"], employee_band: "50-100" },
    provenance: {
      sourceUrl: "https://registry.example/companies/1",
      fetchedAt: "2026-08-25T12:00:00.000Z",
      contentHash: "a".repeat(64),
      parserVersion: "registry/v1",
    },
    ...overrides,
  };
}

describe("Raw Source v2 ingestion boundary", () => {
  it("canonicalizes key order and excludes transport observation time from the payload identity", () => {
    expect(rawPayloadHash({ b: 2, a: { d: 4, c: 3 } })).toBe(
      rawPayloadHash({ a: { c: 3, d: 4 }, b: 2 }),
    );
    const first = prepareRawSourceBatch({
      providerKey: "registry",
      records: [companyRecord()],
      policies: POLICIES,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    const replay = prepareRawSourceBatch({
      providerKey: "registry",
      records: [
        companyRecord({
          provenance: {
            ...companyRecord().provenance,
            fetchedAt: "2026-08-26T12:00:00.000Z",
          },
        }),
      ],
      policies: POLICIES,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;

    expect(replay.payloadHash).toBe(first.payloadHash);
    expect(replay.fetchedAt?.toISOString()).toBe("2026-08-26T12:00:00.000Z");
  });

  it("uses an ordinal comparator even when localeCompare is hostile, including non-ASCII keys", () => {
    const original = String.prototype.localeCompare;
    String.prototype.localeCompare = () => {
      throw new Error("locale comparator must not be used");
    };
    try {
      expect(rawPayloadHash({ ä: 1, z: 2, A: 3 })).toBe(
        rawPayloadHash({ A: 3, z: 2, ä: 1 }),
      );
    } finally {
      String.prototype.localeCompare = original;
    }
  });

  it("creates a bounded accepted receipt with an exact policy snapshot", () => {
    const prepared = prepareRawSourceBatch({
      providerKey: "registry",
      records: [companyRecord()],
      policies: POLICIES,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;

    expect(prepared).toMatchObject({
      ingestVersion: RAW_SOURCE_INGEST_VERSION,
      ingestStatus: "ACCEPTED",
      dispositionCode: null,
      retentionDays: 90,
      sourcePolicySnapshot: {
        kind: "source_policy",
        id: POLICIES[0]!.id,
        domain: "registry.example",
        retentionDays: 90,
        minimizedFields: [],
      },
    });
    expect(prepared.ingestKey).toMatch(/^external:[0-9a-f]{64}$/u);
    expect(prepared.payloadHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(prepared.payloadBytes).toBeGreaterThan(0);
    expect(prepared.expiresAt.toISOString()).toBe("2026-11-24T00:00:00.000Z");
  });

  it("derives a stable identity key when externalId is absent", () => {
    const first = prepareRawSourceBatch({
      providerKey: "registry",
      records: [
        companyRecord({ externalId: undefined, attributes: { employees: 10 } }),
      ],
      policies: POLICIES,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    const changed = prepareRawSourceBatch({
      providerKey: "registry",
      records: [
        companyRecord({ externalId: undefined, attributes: { employees: 11 } }),
      ],
      policies: POLICIES,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;

    expect(first.ingestKey).toMatch(/^identity:[0-9a-f]{64}$/u);
    expect(changed.ingestKey).toBe(first.ingestKey);
    expect(changed.payloadHash).not.toBe(first.payloadHash);
  });

  it.each([
    "Johnson Controls",
    "Parker Hannifin",
    "General Dynamics",
    "Alice Van Smith",
  ])(
    "admits the provider-classified industrial company %s without a title-case person heuristic",
    (name) => {
      const row = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord({ name })],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      expect(row).toMatchObject({
        ingestStatus: "ACCEPTED",
        dispositionCode: null,
        payload: expect.objectContaining({ name }),
      });
    },
  );

  it.each([
    ["leading whitespace", " Alice Van Smith"],
    ["trailing whitespace", "Alice Van Smith "],
    ["email", "person@example.test"],
    ["ASCII local phone", "Acme 555-0100"],
    ["Unicode local phone", "Acme ٥٥٥-٠١٠٠"],
    ["credential marker", "Bearer secret"],
    ["secret marker", "Acme api key"],
    ["unsafe URL", "https://acme.example"],
    ["NFKC drift", "Ａcme GmbH"],
    ["malformed type", 42, "MALFORMED_PAYLOAD"],
    ["forbidden personal free text", "John Doe"],
    ["oversized value", "A".repeat(161)],
  ])(
    "rejects a provider company name with %s",
    (_label, name, dispositionCode = "PROVIDER_PAYLOAD_SCHEMA_INVALID") => {
      const row = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord({ name })],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;

      expect(row).toMatchObject({
        ingestStatus: "REJECTED",
        dispositionCode,
      });
      if (typeof name === "string") {
        expect(JSON.stringify(row.payload)).not.toContain(name);
      }
    },
  );

  it.each([
    ["company name", { name: "Acme ٥٥٥-٠١٠٠" }, "٥٥٥-٠١٠٠"],
    [
      "company name URL",
      { name: "https://registry.example/company/acme" },
      "https://registry.example/company/acme",
    ],
    [
      "URL path",
      {
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://registry.example/company/٥٥٥-٠١٠٠",
        },
      },
      "٥٥٥-٠١٠٠",
    ],
  ])(
    "rejects a contact- or URL-shaped value in persisted %s",
    (_label, overrides, forbidden) => {
      const row = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord(overrides)],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;

      expect(row).toMatchObject({
        ingestStatus: "REJECTED",
        dispositionCode: "PROVIDER_PAYLOAD_SCHEMA_INVALID",
        externalId: null,
      });
      expect(JSON.stringify(row.payload)).not.toContain(forbidden);
    },
  );

  it("rejects an attribute outside the provider schema and an ungoverned provider", () => {
    const bounded = prepareRawSourceBatch({
      providerKey: "registry",
      records: [
        companyRecord({ attributes: { products: ["pump"], mystery: "drop" } }),
      ],
      policies: POLICIES,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    expect(bounded.ingestStatus).toBe("REJECTED");
    expect(bounded.dispositionCode).toBe("PROVIDER_PAYLOAD_SCHEMA_INVALID");
    expect(JSON.stringify(bounded.payload)).not.toContain("mystery");

    const ungoverned = prepareRawSourceBatch({
      providerKey: "unknown-provider",
      records: [companyRecord()],
      policies: POLICIES,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    expect(ungoverned).toMatchObject({
      ingestStatus: "REJECTED",
      dispositionCode: "UNGOVERNED_PROVIDER_PAYLOAD",
    });
  });

  it("governs model_web_search payloads: evidence-only attributes, no identifier, executor allowlisted", () => {
    const record = {
      externalId: "model_web_search:3sun.com",
      name: "3SUN S.r.l. (Enel Green Power)",
      domain: "3sun.com",
      country: "IT",
      attributes: {
        evidenceUrls: ["https://www.3sun.com/"],
        searchQuery: "3SUN HJT gigafactory Italia",
        discoveredBy: "model_web_search",
        searchExecutor: "deepseek",
      },
      provenance: {
        sourceUrl: "https://www.3sun.com/",
        fetchedAt: "2026-11-10T17:10:00.000Z",
        contentHash: "b".repeat(64),
        parserVersion: "model-web-search/v1",
      },
    };
    const companySite = {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      domain: "public_web:company_site",
      retentionDays: 365,
      reviewStatus: "APPROVED" as const,
      allowedPurpose: ["discovery"],
      updatedAt: new Date("2026-10-09T00:00:00.000Z"),
    };
    const mwsPolicies = [...POLICIES, companySite];
    const accepted = prepareRawSourceBatch({
      providerKey: "model_web_search",
      records: [record],
      policies: mwsPolicies,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    expect(accepted.ingestStatus).toBe("ACCEPTED");

    for (const executor of ["searxng", "serper", "brave", "exa"]) {
      const widened = prepareRawSourceBatch({
        providerKey: "model_web_search",
        records: [{ ...record, attributes: { ...record.attributes, searchExecutor: executor } }],
        policies: mwsPolicies,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      expect(widened.ingestStatus).toBe("ACCEPTED");
    }

    // Batch 1.5-B: LLM 候选省略 searchQuery（或为 null）时 normalizer 省略该键，TS 与 DB 同步放行。
    const { searchQuery: _omitted, ...attrsWithoutQuery } = record.attributes;
    const withoutQuery = prepareRawSourceBatch({
      providerKey: "model_web_search",
      records: [{ ...record, attributes: attrsWithoutQuery }],
      policies: mwsPolicies,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    expect(withoutQuery.ingestStatus).toBe("ACCEPTED");
    expect((withoutQuery.payload as { attributes: Record<string, unknown> }).attributes).not.toHaveProperty("searchQuery");

    // 非白名单 executor / 携带 identifier / 带 query 的证据 URL 都必须拒收（与 DB 闸门同口径）。
    for (const bad of [
      { ...record, attributes: { ...record.attributes, searchExecutor: "bing" } },
      { ...record, identifier: { scheme: "x", value: "y" } },
      {
        ...record,
        attributes: { ...record.attributes, evidenceUrls: ["https://www.3sun.com/?utm=1"] },
      },
    ]) {
      const row = prepareRawSourceBatch({
        providerKey: "model_web_search",
        records: [bad],
        policies: mwsPolicies,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      expect(row.ingestStatus).toBe("REJECTED");
      expect(row.dispositionCode).toBe("PROVIDER_PAYLOAD_SCHEMA_INVALID");
    }
  });

  it("applies three-tier directory:public_b2b_listing fallback admission without covering blocked brokers or overriding site SUSPENDED", () => {
    const fallback = {
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      domain: "directory:public_b2b_listing",
      retentionDays: 365,
      reviewStatus: "APPROVED" as const,
      allowedPurpose: ["discovery"],
      updatedAt: new Date("2026-11-25T00:00:00.000Z"),
    };
    const directoryRecord = (host: string) => ({
      externalId: `directory:acme.it`,
      name: "Acme Solar Srl",
      domain: "acme.it",
      country: "IT",
      attributes: {
        source_kind: "directory",
        source_directory: host.replace(/^www\./u, ""),
        source_class: "industry_data",
      },
      provenance: {
        sourceUrl: `https://${host}/elenco-soci`,
        fetchedAt: "2026-11-25T10:00:00.000Z",
        contentHash: "c".repeat(64),
        parserVersion: "directory/v1",
      },
    });

    // Tier 3: public B2B association directory falls back to directory:public_b2b_listing
    const admitted = prepareRawSourceBatch({
      providerKey: "directory",
      records: [directoryRecord("italiasolare.eu")],
      policies: [fallback],
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    expect(admitted.ingestStatus).toBe("ACCEPTED");
    expect(admitted.sourcePolicySnapshot.domain).toBe("directory:public_b2b_listing");

    // Tier 2: blocked brokers/paid directories never fall back
    for (const host of ["zoominfo.com", "www.europages.it", "sub.paginegialle.it", "kompass.com"]) {
      const blocked = prepareRawSourceBatch({
        providerKey: "directory",
        records: [directoryRecord(host)],
        policies: [fallback],
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      expect(blocked.ingestStatus).toBe("QUARANTINED");
      expect(blocked.dispositionCode).toBe("SOURCE_POLICY_MISSING");
    }

    // Tier 1: explicit site SUSPENDED always overrides the fallback
    const suspendedSite = {
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      domain: "italiasolare.eu",
      retentionDays: 30,
      reviewStatus: "SUSPENDED" as const,
      allowedPurpose: ["discovery"],
      updatedAt: new Date("2026-11-25T00:00:00.000Z"),
    };
    const overridden = prepareRawSourceBatch({
      providerKey: "directory",
      records: [directoryRecord("italiasolare.eu")],
      policies: [fallback, suspendedSite],
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    expect(overridden.ingestStatus).toBe("QUARANTINED");
    expect(overridden.dispositionCode).toBe("SOURCE_POLICY_SUSPENDED");
    expect(overridden.sourcePolicySnapshot.id).toBe(suspendedSite.id);

    // Non-directory providers never fall back to directory:public_b2b_listing
    const nonDirectory = prepareRawSourceBatch({
      providerKey: "registry",
      records: [companyRecord({ provenance: { ...companyRecord().provenance, sourceUrl: "https://italiasolare.eu/api" } })],
      policies: [fallback],
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    expect(nonDirectory.ingestStatus).toBe("QUARANTINED");
    expect(nonDirectory.dispositionCode).toBe("SOURCE_POLICY_MISSING");
  });

  it.each([
    [
      "directory",
      {
        source_kind: "directory",
        source_directory: "registry.example",
        detail_url: "https://registry.example/company/1",
        source_class: "industry_data",
      },
    ],
    [
      "wikidata",
      {
        wikidata_qid: "Q1",
        latitude: 1,
        longitude: 2,
        source_class: "company_registry",
      },
    ],
    [
      "openstreetmap",
      {
        osm_id: "node/1",
        latitude: 52.5,
        longitude: 13.4,
        source_class: "industry_data",
      },
    ],
    [
      "trade_fair",
      {
        stand: "A42",
        products: ["pump"],
        source_fair: "fair-1",
        source_class: "industry_data",
      },
    ],
    [
      "ted",
      {
        ted: {
          publication_number: "1",
          publication_date: "2026-08-25",
          notice_type: "award",
          cpv: ["42122000"],
          buyer_countries: ["DE"],
        },
      },
    ],
    [
      "openfda",
      {
        fda: {
          registration_number: "1",
          status_code: "1",
          product_codes: ["LLZ"],
          initial_importer: false,
        },
        products: ["LLZ"],
      },
    ],
    [
      "public_web",
      {
        products: ["pump"],
        keywords: ["industrial"],
        extraction_confidence: 0.9,
        extraction_evidence_digest: "b".repeat(64),
        source_class: "public_intelligence",
      },
    ],
  ])(
    "accepts the bounded current-main %s mapper surface",
    (providerKey, attributes) => {
      const row = prepareRawSourceBatch({
        providerKey,
        records: [
          companyRecord({
            externalId:
              (
                {
                  directory: "directory:acme.example",
                  wikidata: "wikidata:Q1",
                  openstreetmap: "osm:node/1",
                  trade_fair: "fair-1:company-1",
                  ted: "ted:1:0",
                  openfda: "openfda:1",
                  public_web: "acme.example",
                } as Record<string, string>
              )[providerKey] ?? "company-1",
            attributes,
            ...({
              wikidata: {
                license: "CC0-1.0",
                provenance: {
                  ...companyRecord().provenance,
                  sourceUrl: "https://www.wikidata.org/wiki/Q1",
                },
              },
              openstreetmap: {
                license: "ODbL-1.0",
                provenance: {
                  ...companyRecord().provenance,
                  sourceUrl: "https://www.openstreetmap.org/node/1",
                },
              },
              ted: {
                license: "CC BY 4.0",
                provenance: {
                  ...companyRecord().provenance,
                  sourceUrl: "https://ted.europa.eu/en/notice/-/detail/1",
                },
              },
              openfda: {
                license: "CC0-1.0",
                identifier: { scheme: "fda-reg", value: "1" },
                provenance: {
                  ...companyRecord().provenance,
                  sourceUrl:
                    "https://api.fda.gov/device/registrationlisting.json",
                },
              },
              public_web: {
                provenance: {
                  ...companyRecord().provenance,
                  sourceUrl: "https://acme.example/company",
                },
              },
            }[providerKey] ?? {}),
          }),
        ],
        policies: POLICIES.map((policy) => ({
          ...policy,
          domain:
            providerKey === "openstreetmap"
              ? "overpass-api.de"
              : providerKey === "wikidata"
                ? "wikidata.org"
                : providerKey === "ted"
                  ? "api.ted.europa.eu"
                  : providerKey === "openfda"
                    ? "api.fda.gov"
                    : providerKey === "public_web"
                      ? "acme.example"
                      : policy.domain,
        })),
        limits: {
          ...LIMITS,
          maxRecordBytes: 2_048,
          maxBatchBytes: 4_096,
        },
        now: NOW,
      }).rows[0]!;
      expect(row.ingestStatus).toBe("ACCEPTED");
      expect(row.sourcePolicySnapshot).toMatchObject({ minimizedFields: [] });
    },
  );

  it("rejects TED winner identifiers carrying ASCII or Unicode local phones with or without the optional identifier", () => {
    const policies = POLICIES.map((policy) => ({
      ...policy,
      domain: "api.ted.europa.eu",
    }));
    const tedRecord = (winnerIdentifier: string, withIdentifier: boolean) =>
      companyRecord({
        externalId: "ted:1:0",
        name: "Johnson Controls",
        country: "DE",
        ...(withIdentifier
          ? {
              identifier: {
                scheme: "ted-natid:de",
                value: winnerIdentifier,
              },
            }
          : {}),
        attributes: {
          ted: {
            publication_number: "1",
            publication_date: "2026-08-25",
            notice_type: "award",
            winner_identifier: winnerIdentifier,
          },
        },
        license: "CC BY 4.0",
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://ted.europa.eu/en/notice/-/detail/1",
          parserVersion: "ted/v1",
        },
      });

    for (const winnerIdentifier of ["Call 555-0100", "Call ٥٥٥-٠١٠٠"]) {
      for (const withIdentifier of [false, true]) {
        const row = prepareRawSourceBatch({
          providerKey: "ted",
          records: [tedRecord(winnerIdentifier, withIdentifier)],
          policies,
          limits: {
            ...LIMITS,
            maxRecordBytes: 2_048,
            maxBatchBytes: 4_096,
          },
          now: NOW,
        }).rows[0]!;
        expect(row).toMatchObject({
          ingestStatus: "REJECTED",
          dispositionCode: "PROVIDER_PAYLOAD_SCHEMA_INVALID",
          payload: {
            _rawReceipt: "raw-source/rejected/v1",
            reason: "PROVIDER_PAYLOAD_SCHEMA_INVALID",
          },
        });
        expect(JSON.stringify(row.payload)).not.toContain(winnerIdentifier);
      }
    }

    for (const withIdentifier of [false, true]) {
      const row = prepareRawSourceBatch({
        providerKey: "ted",
        records: [tedRecord("DE111", withIdentifier)],
        policies,
        limits: {
          ...LIMITS,
          maxRecordBytes: 2_048,
          maxBatchBytes: 4_096,
        },
        now: NOW,
      }).rows[0]!;
      expect(row).toMatchObject({
        ingestStatus: "ACCEPTED",
        dispositionCode: null,
        payload: {
          attributes: { ted: { winner_identifier: "DE111" } },
          ...(withIdentifier
            ? { identifier: { scheme: "ted-natid:de", value: "DE111" } }
            : {}),
        },
      });
    }
  });

  it("rejects personal/contact fields before hashing or persistence", () => {
    const prepared = prepareRawSourceBatch({
      providerKey: "trade_fair",
      records: [
        companyRecord({
          attributes: {
            products: ["pump"],
            public_email: "named.person@example.test",
            public_phone: "+49 555 0100",
            contact: { full_name: "Must Not Persist" },
          },
        }),
      ],
      policies: POLICIES,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;

    expect(prepared.ingestStatus).toBe("REJECTED");
    expect(prepared.dispositionCode).toBe("PROVIDER_PAYLOAD_SCHEMA_INVALID");
    expect(JSON.stringify(prepared.payload)).not.toContain("named.person");
    expect(JSON.stringify(prepared.payload)).not.toContain("Must Not Persist");
  });

  it("rejects secret-shaped and non-semantic openFDA product codes", () => {
    for (const productCode of ["SECRET", "LLZ1", "AB"]) {
      const row = prepareRawSourceBatch({
        providerKey: "openfda",
        records: [
          companyRecord({
            externalId: "openfda:3004512345",
            identifier: { scheme: "fda-reg", value: "3004512345" },
            attributes: {
              fda: {
                registration_number: "3004512345",
                status_code: "1",
                product_codes: [productCode],
              },
              products: [productCode],
            },
            license: "CC0-1.0",
            provenance: {
              ...companyRecord().provenance,
              sourceUrl: "https://api.fda.gov/device/registrationlisting.json",
            },
          }),
        ],
        policies: POLICIES.map((policy) => ({
          ...policy,
          domain: "api.fda.gov",
        })),
        limits: { ...LIMITS, maxRecordBytes: 2_048, maxBatchBytes: 4_096 },
        now: NOW,
      }).rows[0]!;

      expect(row).toMatchObject({
        ingestStatus: "REJECTED",
        dispositionCode: "PROVIDER_PAYLOAD_SCHEMA_INVALID",
      });
      expect(JSON.stringify(row.payload)).not.toContain(productCode);
    }
  });

  it("rejects cyclic, over-deep, and accessor payloads without executing untrusted getters", () => {
    const cyclicAttributes: Record<string, unknown> = { products: ["pump"] };
    cyclicAttributes.self = cyclicAttributes;
    const cyclic = companyRecord({ attributes: cyclicAttributes });

    let nested: Record<string, unknown> = { value: "pump" };
    for (let depth = 0; depth < 10; depth += 1) nested = { nested };
    const overDeep = companyRecord({ attributes: nested });

    let getterCalls = 0;
    const accessor = companyRecord();
    Object.defineProperty(accessor, "name", {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return "Getter GmbH";
      },
    });

    expect(() =>
      prepareRawSourceBatch({
        providerKey: "registry",
        records: [cyclic, overDeep, accessor],
        policies: POLICIES,
        limits: { ...LIMITS, maxRecordBytes: 8_192 },
        now: NOW,
      }),
    ).not.toThrow();
    const rows = prepareRawSourceBatch({
      providerKey: "registry",
      records: [cyclic, overDeep, accessor],
      policies: POLICIES,
      limits: { ...LIMITS, maxRecordBytes: 8_192 },
      now: NOW,
    }).rows;
    expect(rows.map((row) => row.dispositionCode)).toEqual([
      "INVALID_JSON",
      "PROVIDER_PAYLOAD_SCHEMA_INVALID",
      "INVALID_JSON",
    ]);
    expect(getterCalls).toBe(0);
  });

  it("withholds free-text PublicWeb evidence behind a deterministic digest", () => {
    const row = prepareRawSourceBatch({
      providerKey: "public_web",
      records: [
        companyRecord({
          externalId: "acme.example",
          attributes: {
            products: ["pump"],
            keywords: ["industrial"],
            extraction_evidence: "Contact Jane Doe at person@example.test",
            extraction_confidence: 0.9,
            source_class: "public_intelligence",
          },
          provenance: {
            ...companyRecord().provenance,
            sourceUrl: "https://acme.example/company",
          },
        }),
      ],
      policies: POLICIES.map((policy) => ({
        ...policy,
        domain: "acme.example",
      })),
      limits: { ...LIMITS, maxRecordBytes: 2_048, maxBatchBytes: 4_096 },
      now: NOW,
    }).rows[0]!;
    expect(row.ingestStatus).toBe("ACCEPTED");
    expect(row.payload).toMatchObject({
      attributes: {
        products: ["pump"],
        keywords: ["industrial"],
        extraction_evidence_digest: expect.stringMatching(/^[0-9a-f]{64}$/u),
        extraction_confidence: 0.9,
        source_class: "public_intelligence",
      },
    });
    expect(JSON.stringify(row.payload)).not.toMatch(/Jane Doe|person@example/u);
  });

  it.each([
    [
      "PII in products",
      "trade_fair",
      companyRecord({ attributes: { products: ["Jane Doe"] } }),
    ],
    [
      "credential marker in an allowed product token",
      "trade_fair",
      companyRecord({ attributes: { products: ["Bearer sk-secret-value"] } }),
    ],
    [
      "common local phone in an allowed product value",
      "public_web",
      companyRecord({
        attributes: {
          products: ["Call 555-0100"],
          keywords: ["industrial"],
          extraction_confidence: 0.9,
          extraction_evidence_digest: "b".repeat(64),
          source_class: "public_intelligence",
        },
      }),
    ],
    [
      "lowercase particle personal name in an allowed product value",
      "public_web",
      companyRecord({
        attributes: {
          products: ["alice van smith pump"],
          keywords: ["industrial"],
          extraction_confidence: 0.9,
          extraction_evidence_digest: "b".repeat(64),
          source_class: "public_intelligence",
        },
      }),
    ],
    [
      "email-shaped domain",
      "registry",
      companyRecord({ domain: "person@example.test" }),
    ],
    [
      "syntactically invalid domain",
      "registry",
      companyRecord({ domain: "not a domain" }),
    ],
    [
      "email-shaped externalId",
      "registry",
      companyRecord({ externalId: "person@example.test" }),
    ],
    [
      "local-phone externalId",
      "registry",
      companyRecord({ externalId: "555-0100" }),
    ],
    [
      "credential marker in externalId",
      "registry",
      companyRecord({ externalId: "bearer-secret" }),
    ],
    [
      "local-phone provider identifier",
      "registry",
      companyRecord({
        identifier: { scheme: "registry-id", value: "555-0100" },
      }),
    ],
    [
      "cross-provider identifier scheme",
      "registry",
      companyRecord({ identifier: { scheme: "fda-reg", value: "3004512345" } }),
    ],
    ["empty externalId", "registry", companyRecord({ externalId: "" })],
    [
      "unbounded externalId",
      "registry",
      companyRecord({ externalId: "x".repeat(257) }),
    ],
    [
      "credential URL",
      "registry",
      companyRecord({
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://user:password@registry.example/company/1",
        },
      }),
    ],
    [
      "Wikidata externalId-to-QID mismatch",
      "wikidata",
      companyRecord({
        externalId: "wikidata:Q2",
        attributes: { wikidata_qid: "Q1", source_class: "company_registry" },
        license: "CC0-1.0",
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://www.wikidata.org/wiki/Q1",
        },
      }),
    ],
    [
      "TED identifier-to-winner mismatch",
      "ted",
      companyRecord({
        externalId: "ted:1:0",
        identifier: { scheme: "ted-natid:de", value: "DE222" },
        attributes: {
          ted: {
            publication_number: "1",
            publication_date: "2026-08-25",
            notice_type: "award",
            winner_identifier: "DE111",
          },
        },
        license: "CC BY 4.0",
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://api.ted.europa.eu/v3/notices/search",
        },
      }),
    ],
    [
      "openFDA identifier-to-registration mismatch",
      "openfda",
      companyRecord({
        externalId: "openfda:3004512345",
        identifier: { scheme: "fda-reg", value: "3004512345" },
        attributes: {
          fda: { registration_number: "999", product_codes: ["LLZ"] },
          products: ["LLZ"],
        },
        license: "CC0-1.0",
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://api.fda.gov/device/registrationlisting.json",
        },
      }),
    ],
    [
      "PublicWeb externalId-to-domain mismatch",
      "public_web",
      companyRecord({
        externalId: "other.example",
        domain: "acme.example",
        attributes: {
          products: ["pump"],
          keywords: ["industrial"],
          extraction_confidence: 0.9,
          extraction_evidence_digest: "b".repeat(64),
          source_class: "public_intelligence",
        },
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://acme.example/company",
        },
      }),
    ],
    [
      "local-phone URL path",
      "registry",
      companyRecord({
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://registry.example/company/555-0100",
        },
      }),
    ],
    [
      "query URL",
      "registry",
      companyRecord({
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://registry.example/company/1?token=secret",
        },
      }),
    ],
    [
      "fragment URL",
      "registry",
      companyRecord({
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://registry.example/company/1#person",
        },
      }),
    ],
    [
      "double-encoded email URL",
      "registry",
      companyRecord({
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://registry.example/person%2540example.test",
        },
      }),
    ],
    [
      "multi-encoded credential URL",
      "registry",
      companyRecord({
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://registry.example/api%25255Fkey%25253Dsecret",
        },
      }),
    ],
    [
      "residual percent-25 URL",
      "registry",
      companyRecord({
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://registry.example/value%2525252525",
        },
      }),
    ],
    [
      "malformed content hash",
      "registry",
      companyRecord({
        provenance: {
          ...companyRecord().provenance,
          contentHash: "not-sha256",
        },
      }),
    ],
    [
      "credential marker in company name",
      "registry",
      companyRecord({ name: "Bearer secret" }),
    ],
    [
      "explicit personal contact name",
      "registry",
      companyRecord({ name: "Jane Doe" }),
    ],
    [
      "non-HTTPS provenance URL",
      "registry",
      companyRecord({
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "http://registry.example/company/1",
        },
      }),
    ],
    [
      "malformed observation timestamp",
      "registry",
      companyRecord({
        provenance: { ...companyRecord().provenance, fetchedAt: "tomorrow" },
      }),
    ],
    [
      "malformed parser version",
      "registry",
      companyRecord({
        provenance: {
          ...companyRecord().provenance,
          parserVersion: "free text version",
        },
      }),
    ],
    [
      "unknown sensitive key",
      "registry",
      companyRecord({
        attributes: { products: ["pump"], safe_note: "Bearer token-value" },
      }),
    ],
    [
      "wrong scalar type",
      "wikidata",
      companyRecord({ attributes: { wikidata_qid: 123, latitude: "52" } }),
    ],
    [
      "out-of-range coordinates",
      "wikidata",
      companyRecord({
        attributes: { wikidata_qid: "Q1", latitude: 91, longitude: 181 },
      }),
    ],
    [
      "invalid TED semantic codes",
      "ted",
      companyRecord({
        attributes: {
          ted: {
            publication_number: "free text number",
            publication_date: "2026-99-99",
            notice_type: "personal note",
            cpv: ["pump"],
            buyer_countries: ["Germany"],
          },
        },
      }),
    ],
    [
      "out-of-range extraction confidence",
      "public_web",
      companyRecord({
        attributes: {
          products: ["pump"],
          extraction_confidence: 2,
          extraction_evidence_digest: "b".repeat(64),
          source_class: "public_intelligence",
        },
      }),
    ],
    [
      "oversized array",
      "trade_fair",
      companyRecord({
        attributes: { products: Array.from({ length: 21 }, () => "pump") },
      }),
    ],
    [
      "oversized token",
      "trade_fair",
      companyRecord({ attributes: { products: ["x".repeat(81)] } }),
    ],
  ])("rejects %s with a value-free receipt", (_name, providerKey, value) => {
    const row = prepareRawSourceBatch({
      providerKey,
      records: [value],
      policies: POLICIES,
      limits: { ...LIMITS, maxRecordBytes: 8_192, maxBatchBytes: 16_384 },
      now: NOW,
    }).rows[0]!;
    expect(row).toMatchObject({
      ingestStatus: "REJECTED",
      dispositionCode: "PROVIDER_PAYLOAD_SCHEMA_INVALID",
      externalId: null,
      sourceUrl: null,
      contentHash: null,
    });
    const serialized = JSON.stringify(row.payload);
    expect(serialized).not.toContain("person@example.test");
    expect(serialized).not.toContain("Jane Doe");
    expect(serialized).not.toContain("token-value");
    expect(serialized).not.toContain("secret-value");
  });

  it.each([
    [
      "unknown top-level field",
      companyRecord({ secret_extension: "never persist" }),
      "UNKNOWN_PAYLOAD_FIELD",
    ],
    [
      "malformed non-JSON value",
      companyRecord({ attributes: { count: BigInt(1) } }),
      "INVALID_JSON",
    ],
    [
      "unapproved policy",
      companyRecord(),
      "SOURCE_POLICY_SUSPENDED",
      [{ ...POLICIES[0]!, reviewStatus: "SUSPENDED" }],
    ],
  ])(
    "stores only a minimal receipt for %s",
    (_name, value, reason, policyOverride) => {
      const prepared = prepareRawSourceBatch({
        providerKey: "registry",
        records: [value],
        policies: policyOverride ?? POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;

      expect(prepared.ingestStatus).not.toBe("ACCEPTED");
      expect(prepared.dispositionCode).toBe(reason);
      expect(prepared.externalId).toBeNull();
      expect(prepared.payload).toMatchObject({ reason });
      expect(JSON.stringify(prepared.payload)).not.toContain("never persist");
    },
  );

  it.each([
    [undefined, "missing"],
    [null, "null"],
    [[], "empty"],
    ["discovery", "malformed"],
    [["enrichment"], "other-purpose"],
    [["discovery", 42], "mixed-type"],
  ])(
    "quarantines an approved policy with %s allowedPurpose (%s)",
    (allowedPurpose) => {
      const row = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord()],
        policies: [{ ...POLICIES[0]!, allowedPurpose }],
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;

      expect(row).toMatchObject({
        ingestStatus: "QUARANTINED",
        dispositionCode: "SOURCE_POLICY_PURPOSE_NOT_ALLOWED",
        externalId: null,
      });
      expect(row.sourcePolicySnapshot).toMatchObject({
        allowedPurpose: [],
      });
    },
  );

  it("derives every non-ACCEPTED persisted key from the final exact minimal receipt", () => {
    const rejected = prepareRawSourceBatch({
      providerKey: "registry",
      records: [companyRecord({ unknown: "never persist" })],
      policies: POLICIES,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    const quarantined = prepareRawSourceBatch({
      providerKey: "registry",
      records: [companyRecord()],
      policies: [{ ...POLICIES[0]!, reviewStatus: "SUSPENDED" }],
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    const oversized = prepareRawSourceBatch({
      providerKey: "registry",
      records: [companyRecord()],
      policies: POLICIES,
      limits: { ...LIMITS, maxRecordBytes: 32 },
      now: NOW,
    }).rows[0]!;

    for (const row of [rejected, quarantined, oversized]) {
      expect(row.ingestStatus).not.toBe("ACCEPTED");
      expect(row.ingestKey).toBe(`payload:${row.payloadHash}`);
      expect(row.payload).toEqual({
        _rawReceipt:
          row.ingestStatus === "REJECTED"
            ? "raw-source/rejected/v1"
            : "raw-source/quarantine/v1",
        reason: row.dispositionCode,
        originalPayloadHash: expect.stringMatching(/^[0-9a-f]{64}$/u),
        originalPayloadBytes: expect.any(Number),
      });
    }
  });

  it("reconciles exact replays and turns a reused processing key with changed content into one receipt", () => {
    const original = prepareRawSourceBatch({
      providerKey: "registry",
      records: [companyRecord()],
      policies: POLICIES,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    const changed = prepareRawSourceBatch({
      providerKey: "registry",
      records: [companyRecord({ name: "Changed GmbH" })],
      policies: POLICIES,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    const existing = [
      {
        id: "83000000-0000-4000-8000-000000000001",
        externalId: original.externalId,
        ingestKey: original.ingestKey,
        payloadHash: original.payloadHash,
        payload: original.payload,
      },
    ];

    expect(reconcileRawSourceBatch([original], existing)).toMatchObject({
      rows: [],
      duplicateCount: 1,
    });
    const drift = reconcileRawSourceBatch([changed], existing);
    expect(drift).toMatchObject({ acceptedCount: 0, quarantinedCount: 1 });
    expect(drift.rows[0]).toMatchObject({
      externalId: null,
      ingestStatus: "QUARANTINED",
      dispositionCode: "PROCESSING_KEY_DRIFT",
      payload: {
        conflictWithRawId: "83000000-0000-4000-8000-000000000001",
      },
    });
    expect(drift.rows[0]!.ingestKey).toBe(
      `payload:${drift.rows[0]!.payloadHash}`,
    );
    expect(
      reconcileRawSourceBatch(
        [changed],
        [
          ...existing,
          {
            id: "raw-drift",
            externalId: null,
            ingestKey: drift.rows[0]!.ingestKey,
            payloadHash: drift.rows[0]!.payloadHash,
            payload: drift.rows[0]!.payload,
          },
        ],
      ),
    ).toMatchObject({ rows: [], duplicateCount: 1 });
  });

  it("treats the same numeric payload as a replay when PostgreSQL stores a different canonical digest", () => {
    const candidate = prepareRawSourceBatch({
      providerKey: "registry",
      records: [companyRecord({ revenueUsd: 1e-7 })],
      policies: POLICIES,
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;

    expect(
      reconcileRawSourceBatch(
        [candidate],
        [
          {
            id: "raw-db-canonical",
            externalId: candidate.externalId,
            ingestKey: candidate.ingestKey,
            payloadHash: "b".repeat(64),
            payload: candidate.payload,
          },
        ],
      ),
    ).toMatchObject({ rows: [], duplicateCount: 1 });
  });

  describe("index-preserving reconciliation", () => {
    it("returns one frozen resolution per original accepted, quarantined, and rejected index", () => {
      const accepted = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord()],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      const quarantined = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord()],
        policies: [{ ...POLICIES[0]!, reviewStatus: "SUSPENDED" }],
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      const rejected = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord({ unknown: "not governed" })],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;

      const resolutions = resolveRawSourceBatchByIndex(
        [accepted, accepted, quarantined, rejected],
        [],
      );

      expect(
        resolutions.map((resolution) =>
          resolution.kind === "WRITE"
            ? { ...resolution, row: comparableRawRow(resolution.row) }
            : resolution,
        ),
      ).toEqual([
        { recordIndex: 0, kind: "WRITE", row: comparableRawRow(accepted) },
        { recordIndex: 1, kind: "REUSE_BATCH", sourceRecordIndex: 0 },
        {
          recordIndex: 2,
          kind: "WRITE",
          row: comparableRawRow(quarantined),
        },
        { recordIndex: 3, kind: "WRITE", row: comparableRawRow(rejected) },
      ]);
      expect(Object.isFrozen(resolutions)).toBe(true);
      expect(resolutions.every(Object.isFrozen)).toBe(true);
    });

    it("resolves an exact persisted replay to its exact Raw UUID", () => {
      const candidate = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord()],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      const rawRecordId = "83000000-0000-4000-8000-000000000001";

      expect(
        resolveRawSourceBatchByIndex([candidate], [
          {
            id: rawRecordId,
            externalId: candidate.externalId,
            ingestKey: candidate.ingestKey,
            payloadHash: candidate.payloadHash,
            payload: candidate.payload,
          },
        ]),
      ).toEqual([{ recordIndex: 0, kind: "EXISTING", rawRecordId }]);
    });

    it("treats the payload as canonical replay evidence when the stored PostgreSQL JSONB digest differs", () => {
      const candidate = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord({ revenueUsd: 1e-7 })],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      const rawRecordId = "83000000-0000-4000-8000-000000000001";

      expect(
        resolveRawSourceBatchByIndex([candidate], [
          {
            id: rawRecordId,
            externalId: candidate.externalId,
            ingestKey: candidate.ingestKey,
            payloadHash: "b".repeat(64),
            payload: candidate.payload,
          },
        ]),
      ).toEqual([{ recordIndex: 0, kind: "EXISTING", rawRecordId }]);
    });

    it("matches legacy external-ID drift and reuses the first drift receipt by original index", () => {
      const original = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord()],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      const changed = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord({ name: "Changed GmbH" })],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      const existing = {
        id: "83000000-0000-4000-8000-000000000001",
        externalId: original.externalId,
        ingestKey: original.ingestKey,
        payloadHash: original.payloadHash,
        payload: original.payload,
      };
      const legacyDrift = reconcileRawSourceBatch([changed], [existing]).rows[0]!;

      const resolutions = resolveRawSourceBatchByIndex(
        [changed, changed],
        [existing],
      );

      expect(
        resolutions.map((resolution) =>
          resolution.kind === "WRITE"
            ? { ...resolution, row: comparableRawRow(resolution.row) }
            : resolution,
        ),
      ).toEqual([
        {
          recordIndex: 0,
          kind: "WRITE",
          row: comparableRawRow(legacyDrift),
        },
        { recordIndex: 1, kind: "REUSE_BATCH", sourceRecordIndex: 0 },
      ]);
      expect(resolutions[1]).toMatchObject({ sourceRecordIndex: 0 });
    });

    it("resolves repeated drift to an existing drift Raw UUID", () => {
      const original = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord()],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      const changed = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord({ name: "Changed GmbH" })],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      const originalReceipt = {
        id: "83000000-0000-4000-8000-000000000001",
        externalId: original.externalId,
        ingestKey: original.ingestKey,
        payloadHash: original.payloadHash,
        payload: original.payload,
      };
      const drift = reconcileRawSourceBatch([changed], [originalReceipt]).rows[0]!;
      const driftRecordId = "83000000-0000-4000-8000-000000000002";

      expect(
        resolveRawSourceBatchByIndex([changed], [
          originalReceipt,
          {
            id: driftRecordId,
            externalId: null,
            ingestKey: drift.ingestKey,
            payloadHash: drift.payloadHash,
            payload: drift.payload,
          },
        ]),
      ).toEqual([
        { recordIndex: 0, kind: "EXISTING", rawRecordId: driftRecordId },
      ]);
    });

    it.each([
      [
        "non-UUID id",
        [
          {
            id: "raw-1",
            externalId: "company-1",
            ingestKey: "external:one",
            payloadHash: "a".repeat(64),
            payload: {},
          },
        ],
      ],
      [
        "duplicate id",
        [
          {
            id: "83000000-0000-4000-8000-000000000001",
            externalId: "company-1",
            ingestKey: "external:one",
            payloadHash: "a".repeat(64),
            payload: {},
          },
          {
            id: "83000000-0000-4000-8000-000000000001",
            externalId: "company-2",
            ingestKey: "external:two",
            payloadHash: "b".repeat(64),
            payload: {},
          },
        ],
      ],
      [
        "duplicate ingest key",
        [
          {
            id: "83000000-0000-4000-8000-000000000001",
            externalId: "company-1",
            ingestKey: "external:same",
            payloadHash: "a".repeat(64),
            payload: {},
          },
          {
            id: "83000000-0000-4000-8000-000000000002",
            externalId: "company-2",
            ingestKey: "external:same",
            payloadHash: "b".repeat(64),
            payload: {},
          },
        ],
      ],
      [
        "duplicate external id",
        [
          {
            id: "83000000-0000-4000-8000-000000000001",
            externalId: "company-same",
            ingestKey: "external:one",
            payloadHash: "a".repeat(64),
            payload: {},
          },
          {
            id: "83000000-0000-4000-8000-000000000002",
            externalId: "company-same",
            ingestKey: "external:two",
            payloadHash: "b".repeat(64),
            payload: {},
          },
        ],
      ],
      [
        "unaddressable receipt",
        [
          {
            id: "83000000-0000-4000-8000-000000000001",
            externalId: null,
            ingestKey: null,
            payloadHash: "a".repeat(64),
            payload: {},
          },
        ],
      ],
    ])("rejects an invalid existing fact: %s", (_label, existing) => {
      expect(() => resolveRawSourceBatchByIndex([], existing)).toThrow(
        "RAW_SOURCE_INDEXED_RESOLUTION_INVALID",
      );
    });

    it("rejects a candidate whose ingest key and external ID resolve to different existing facts", () => {
      const candidate = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord()],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;

      expect(() =>
        resolveRawSourceBatchByIndex([candidate], [
          {
            id: "83000000-0000-4000-8000-000000000001",
            externalId: candidate.externalId,
            ingestKey: "external:different-key",
            payloadHash: candidate.payloadHash,
            payload: candidate.payload,
          },
          {
            id: "83000000-0000-4000-8000-000000000002",
            externalId: "different-company",
            ingestKey: candidate.ingestKey,
            payloadHash: candidate.payloadHash,
            payload: candidate.payload,
          },
        ]),
      ).toThrow("RAW_SOURCE_INDEXED_RESOLUTION_INVALID");
    });

    it("rejects an existing drift key whose payload does not match the expected drift receipt", () => {
      const original = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord()],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      const changed = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord({ name: "Changed GmbH" })],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      const originalReceipt = {
        id: "83000000-0000-4000-8000-000000000001",
        externalId: original.externalId,
        ingestKey: original.ingestKey,
        payloadHash: original.payloadHash,
        payload: original.payload,
      };
      const expectedDrift = reconcileRawSourceBatch(
        [changed],
        [originalReceipt],
      ).rows[0]!;
      const poisonedPayload = { poison: true };

      expect(() =>
        resolveRawSourceBatchByIndex([changed], [
          originalReceipt,
          {
            id: "83000000-0000-4000-8000-000000000002",
            externalId: null,
            ingestKey: expectedDrift.ingestKey,
            payloadHash: rawPayloadHash(poisonedPayload),
            payload: poisonedPayload,
          },
        ]),
      ).toThrow("RAW_SOURCE_INDEXED_RESOLUTION_INVALID");
    });

    it("rejects a stateful existing-array Proxy instead of validating one iteration and consuming another", () => {
      const validReceipt = {
        id: "83000000-0000-4000-8000-000000000001",
        externalId: "company-1",
        ingestKey: "external:one",
        payloadHash: rawPayloadHash({ company: "Acme" }),
        payload: { company: "Acme" },
      };
      let iterations = 0;
      const stateful = new Proxy([validReceipt], {
        get(target, property, receiver) {
          if (property === Symbol.iterator) {
            return function* iterator() {
              iterations += 1;
              yield iterations === 1
                ? validReceipt
                : { ...validReceipt, id: "not-a-uuid" };
            };
          }
          return Reflect.get(target, property, receiver);
        },
      });

      expect(() => resolveRawSourceBatchByIndex([], stateful)).toThrow(
        "RAW_SOURCE_INDEXED_RESOLUTION_INVALID",
      );
    });

    it("rejects a sparse existing array", () => {
      const sparse = new Array(1) as Parameters<
        typeof resolveRawSourceBatchByIndex
      >[1];
      expect(() => resolveRawSourceBatchByIndex([], sparse)).toThrow(
        "RAW_SOURCE_INDEXED_RESOLUTION_INVALID",
      );
    });

    it.each([
      ["sparse", Object.assign(new Array(2), { 1: undefined })],
      ["Proxy", new Proxy([], {})],
    ])("rejects a %s prepared array", (_label, prepared) => {
      expect(() =>
        resolveRawSourceBatchByIndex(
          prepared as unknown as Parameters<
            typeof resolveRawSourceBatchByIndex
          >[0],
          [],
        ),
      ).toThrow("RAW_SOURCE_INDEXED_RESOLUTION_INVALID");
    });

    it("returns an owned deeply immutable WRITE snapshot without losing Date semantics", () => {
      const candidate = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord()],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      const candidatePayload = candidate.payload as {
        name: string;
        attributes: { products: string[] };
      };
      const candidatePolicy = candidate.sourcePolicySnapshot as {
        kind: string;
        minimizedFields: string[];
      };
      const originalFetchedAt = candidate.fetchedAt!.getTime();
      const originalExpiresAt = candidate.expiresAt.getTime();

      const resolution = resolveRawSourceBatchByIndex([candidate], [])[0]!;
      expect(resolution.kind).toBe("WRITE");
      if (resolution.kind !== "WRITE") throw new Error("expected WRITE");

      expect(resolution.row).not.toBe(candidate);
      expect(resolution.row.payload).not.toBe(candidate.payload);
      expect(resolution.row.sourcePolicySnapshot).not.toBe(
        candidate.sourcePolicySnapshot,
      );
      expect(resolution.row.fetchedAt).toBeInstanceOf(Date);
      expect(resolution.row.expiresAt).toBeInstanceOf(Date);

      candidatePayload.name = "Mutated GmbH";
      candidatePayload.attributes.products[0] = "mutated product";
      candidatePolicy.kind = "mutated";
      candidatePolicy.minimizedFields.push("mutated");
      candidate.fetchedAt!.setTime(0);
      candidate.expiresAt.setTime(0);

      expect(resolution.row.payload).toMatchObject({
        name: "Acme GmbH",
        attributes: { products: ["pump"] },
      });
      expect(resolution.row.sourcePolicySnapshot).toMatchObject({
        kind: "source_policy",
        minimizedFields: [],
      });
      expect(resolution.row.fetchedAt!.getTime()).toBe(originalFetchedAt);
      expect(resolution.row.expiresAt.getTime()).toBe(originalExpiresAt);
      expect(resolution.row.fetchedAt!.toISOString()).toBe(
        new Date(originalFetchedAt).toISOString(),
      );
      expect(resolution.row.expiresAt.valueOf()).toBe(originalExpiresAt);
      expect(Object.isFrozen(resolution.row)).toBe(true);
      expect(Object.isFrozen(resolution.row.payload)).toBe(true);
      expect(
        Object.isFrozen(
          (resolution.row.payload as { attributes: unknown }).attributes,
        ),
      ).toBe(true);
      expect(Object.isFrozen(resolution.row.sourcePolicySnapshot)).toBe(true);

      expect(() => {
        (
          resolution.row.payload as {
            attributes: { products: string[] };
          }
        ).attributes.products[0] = "returned mutation";
      }).toThrow(TypeError);
      expect(() => {
        resolution.row.sourcePolicySnapshot.kind = "returned mutation";
      }).toThrow(TypeError);
      expect(() => resolution.row.fetchedAt!.setTime(0)).toThrow(TypeError);
      expect(() => resolution.row.expiresAt.setTime(0)).toThrow(TypeError);
      expect(() =>
        Date.prototype.setTime.call(resolution.row.expiresAt, 0),
      ).toThrow(TypeError);
      expect(resolution.row.expiresAt.getTime()).toBe(originalExpiresAt);
      expect(Object.isFrozen(resolution.row.fetchedAt)).toBe(true);
      expect(Object.isFrozen(resolution.row.expiresAt)).toBe(true);
    });

    it("preserves an own __proto__ JSON key without changing the snapshot prototype or hash", () => {
      const candidate = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord()],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      const payload = JSON.parse(
        '{"__proto__":{"polluted":true},"name":"Acme GmbH"}',
      ) as Record<string, unknown>;
      candidate.payload = payload;
      candidate.payloadHash = rawPayloadHash(payload);
      candidate.payloadBytes = Buffer.byteLength(JSON.stringify(payload));

      const resolution = resolveRawSourceBatchByIndex([candidate], [])[0]!;
      expect(resolution.kind).toBe("WRITE");
      if (resolution.kind !== "WRITE") throw new Error("expected WRITE");
      const snapshottedPayload = resolution.row.payload as Record<
        string,
        unknown
      >;

      expect(Object.getPrototypeOf(snapshottedPayload)).toBe(
        Object.prototype,
      );
      expect(Object.hasOwn(snapshottedPayload, "__proto__")).toBe(true);
      expect(Object.getOwnPropertyDescriptor(
        snapshottedPayload,
        "__proto__",
      )).toMatchObject({
        enumerable: true,
        value: { polluted: true },
      });
      expect(rawPayloadHash(resolution.row.payload)).toBe(
        candidate.payloadHash,
      );
      expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    });

    it("rejects a Date with an own getTime accessor without invoking it", () => {
      const candidate = prepareRawSourceBatch({
        providerKey: "registry",
        records: [companyRecord()],
        policies: POLICIES,
        limits: LIMITS,
        now: NOW,
      }).rows[0]!;
      let getterCalls = 0;
      Object.defineProperty(candidate.expiresAt, "getTime", {
        configurable: true,
        enumerable: true,
        get() {
          getterCalls += 1;
          return Date.prototype.getTime;
        },
      });

      expect(() => resolveRawSourceBatchByIndex([candidate], [])).toThrow(
        "RAW_SOURCE_INDEXED_RESOLUTION_INVALID",
      );
      expect(getterCalls).toBe(0);
    });
  });

  it.each([
    ["missing source policy", [], "SOURCE_POLICY_MISSING"],
    [
      "invalid provenance shape",
      POLICIES,
      "PROVIDER_PAYLOAD_SCHEMA_INVALID",
      companyRecord({
        provenance: { ...companyRecord().provenance, extra: true },
      }),
    ],
    [
      "missing company name",
      POLICIES,
      "MALFORMED_PAYLOAD",
      companyRecord({ name: "" }),
    ],
  ])("fails closed for %s", (_name, policyRows, reason, recordOverride) => {
    const row = prepareRawSourceBatch({
      providerKey: "registry",
      records: [recordOverride ?? companyRecord()],
      policies: policyRows as RawSourcePolicySnapshot[],
      limits: LIMITS,
      now: NOW,
    }).rows[0]!;
    expect(row.dispositionCode).toBe(reason);
    expect(row.ingestStatus).not.toBe("ACCEPTED");
  });

  it("bounds record and batch bytes and uses safe environment defaults", () => {
    const oversized = prepareRawSourceBatch({
      providerKey: "registry",
      records: [
        companyRecord({
          attributes: {
            products: Array.from({ length: 20 }, () => "industrial pump"),
          },
        }),
      ],
      policies: POLICIES,
      limits: { ...LIMITS, maxRecordBytes: 100, maxBatchBytes: 4_000 },
      now: NOW,
    }).rows[0]!;
    expect(oversized.dispositionCode).toBe("PAYLOAD_TOO_LARGE");
    expect(JSON.stringify(oversized.payload)).not.toContain("industrial pump");

    const batched = prepareRawSourceBatch({
      providerKey: "registry",
      records: [
        companyRecord({ externalId: "one" }),
        companyRecord({ externalId: "two" }),
      ],
      policies: POLICIES,
      limits: { ...LIMITS, maxRecordBytes: 2_000, maxBatchBytes: 600 },
      now: NOW,
    });
    expect(batched.rows[1]?.dispositionCode).toBe("BATCH_LIMIT_EXCEEDED");
    expect(
      rawSourceIngestLimits({
        RAW_SOURCE_MAX_RECORD_BYTES: "invalid",
        RAW_SOURCE_MAX_BATCH_BYTES: "999999999",
        RAW_SOURCE_DEFAULT_RETENTION_DAYS: "0",
      }),
    ).toEqual({
      maxRecordBytes: 512 * 1024,
      maxBatchBytes: 20 * 1024 * 1024,
      defaultRetentionDays: 365,
    });
  });
});

describe("public_web company-site source policy", () => {
  const COMPANY_SITE: RawSourcePolicySnapshot = Object.freeze({
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    domain: PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN,
    retentionDays: 365,
    reviewStatus: "APPROVED",
    allowedPurpose: ["discovery", "enrichment"],
    updatedAt: new Date("2026-10-09T00:00:00.000Z"),
  });

  function sitePolicy(
    ordinal: number,
    domain: string,
    overrides: Partial<RawSourcePolicySnapshot> = {},
  ): RawSourcePolicySnapshot {
    return {
      id: `dddddddd-dddd-4ddd-8ddd-${String(ordinal).padStart(12, "0")}`,
      domain,
      retentionDays: 90,
      reviewStatus: "APPROVED",
      allowedPurpose: ["discovery"],
      updatedAt: new Date("2026-10-01T00:00:00.000Z"),
      ...overrides,
    };
  }

  function publicWebRecord(domain: string) {
    return companyRecord({
      externalId: domain,
      domain,
      attributes: {
        products: ["pump"],
        keywords: ["industrial"],
        extraction_confidence: 0.9,
        extraction_evidence_digest: "b".repeat(64),
        source_class: "public_intelligence",
      },
      provenance: {
        ...companyRecord().provenance,
        sourceUrl: `https://${domain}/company`,
      },
    });
  }

  function prepare(
    providerKey: string,
    record: unknown,
    policies: readonly RawSourcePolicySnapshot[],
  ) {
    return prepareRawSourceBatch({
      providerKey,
      records: [record],
      policies,
      limits: { ...LIMITS, maxRecordBytes: 2_048, maxBatchBytes: 4_096 },
      now: NOW,
    }).rows[0]!;
  }

  it("accepts a public_web record under the company-site policy when no site policy covers its host", () => {
    const row = prepare("public_web", publicWebRecord("pumpen-mueller.de"), [
      ...POLICIES,
      COMPANY_SITE,
    ]);

    expect(row).toMatchObject({
      ingestStatus: "ACCEPTED",
      dispositionCode: null,
      externalId: "pumpen-mueller.de",
      retentionDays: 365,
      expiresAt: new Date(NOW.getTime() + 365 * 86_400_000),
    });
    expect(row.sourcePolicySnapshot).toEqual({
      kind: "source_policy",
      id: COMPANY_SITE.id,
      domain: PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN,
      retentionDays: 365,
      reviewStatus: "APPROVED",
      allowedPurpose: ["discovery"],
      updatedAt: "2026-10-09T00:00:00.000Z",
      minimizedFields: [],
    });
  });

  it.each([
    ["the exact domain", "pumpen-mueller.de", "pumpen-mueller.de", {}],
    [
      "a parent domain of the record's subdomain",
      "shop.pumpen-mueller.de",
      "pumpen-mueller.de",
      {},
    ],
    ["the www. spelling", "pumpen-mueller.de", "www.pumpen-mueller.de", {}],
    ["an upper-case spelling", "pumpen-mueller.de", "Pumpen-Mueller.DE", {}],
    [
      "a row without any purpose",
      "pumpen-mueller.de",
      "pumpen-mueller.de",
      { allowedPurpose: null },
    ],
  ] as const)(
    "quarantines a public_web record whose site is SUSPENDED by %s, never falling back to the company-site policy",
    (_title, recordDomain, policyDomain, overrides) => {
      const suspended = sitePolicy(1, policyDomain, {
        reviewStatus: "SUSPENDED",
        ...overrides,
      });
      const row = prepare("public_web", publicWebRecord(recordDomain), [
        COMPANY_SITE,
        suspended,
      ]);

      expect(row).toMatchObject({
        ingestStatus: "QUARANTINED",
        dispositionCode: "SOURCE_POLICY_SUSPENDED",
        externalId: null,
        retentionDays: 90,
      });
      expect(row.sourcePolicySnapshot).toMatchObject({
        kind: "source_policy",
        id: suspended.id,
        domain: policyDomain,
        reviewStatus: "SUSPENDED",
      });
    },
  );

  it("prefers an approved site policy covering the host over the company-site policy", () => {
    const site = sitePolicy(2, "pumpen-mueller.de");
    const row = prepare("public_web", publicWebRecord("shop.pumpen-mueller.de"), [
      COMPANY_SITE,
      site,
    ]);

    expect(row).toMatchObject({ ingestStatus: "ACCEPTED", retentionDays: 90 });
    expect(row.sourcePolicySnapshot).toMatchObject({
      id: site.id,
      domain: "pumpen-mueller.de",
    });
  });

  it.each([
    [
      "SUSPENDED",
      { reviewStatus: "SUSPENDED" },
      "SOURCE_POLICY_SUSPENDED",
      ["discovery"],
    ],
    [
      "without a purpose",
      { allowedPurpose: null },
      "SOURCE_POLICY_PURPOSE_NOT_ALLOWED",
      [],
    ],
    [
      "for enrichment only",
      { allowedPurpose: ["enrichment"] },
      "SOURCE_POLICY_PURPOSE_NOT_ALLOWED",
      [],
    ],
    [
      "SUSPENDED and without a purpose",
      { reviewStatus: "SUSPENDED", allowedPurpose: [] },
      "SOURCE_POLICY_SUSPENDED",
      [],
    ],
  ] as const)(
    "quarantines a public_web record when the company-site policy is %s",
    (_title, overrides, reason, allowedPurpose) => {
      const row = prepare("public_web", publicWebRecord("pumpen-mueller.de"), [
        { ...COMPANY_SITE, ...overrides },
      ]);

      expect(row).toMatchObject({
        ingestStatus: "QUARANTINED",
        dispositionCode: reason,
        retentionDays: 365,
      });
      expect(row.sourcePolicySnapshot).toMatchObject({
        id: COMPANY_SITE.id,
        domain: PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN,
        allowedPurpose,
      });
    },
  );

  it("quarantines a public_web record as SOURCE_POLICY_MISSING without the company-site policy", () => {
    const row = prepare("public_web", publicWebRecord("pumpen-mueller.de"), POLICIES);

    expect(row).toMatchObject({
      ingestStatus: "QUARANTINED",
      dispositionCode: "SOURCE_POLICY_MISSING",
      retentionDays: LIMITS.defaultRetentionDays,
    });
    expect(row.sourcePolicySnapshot).toEqual({
      kind: "missing",
      retentionDays: LIMITS.defaultRetentionDays,
      allowedPurpose: [],
      minimizedFields: [],
    });
  });

  it("Run 6 Tail #3 regression: quarantines subdomain sourceUrl mismatching record.domain instead of binding public_web:company_site, while keeping www. host accepted", () => {
    const mismatchedSubdomain = companyRecord({
      externalId: "model_web_search:acme-solar.de",
      domain: "acme-solar.de",
      attributes: {
        evidenceUrls: ["https://de.acme-solar.de/produkte"],
        discoveredBy: "model_web_search",
        searchExecutor: "searxng",
      },
      provenance: {
        ...companyRecord().provenance,
        sourceUrl: "https://de.acme-solar.de/produkte",
      },
    });
    const mismatchedRow = prepare("model_web_search", mismatchedSubdomain, [COMPANY_SITE]);
    expect(mismatchedRow).toMatchObject({
      ingestStatus: "QUARANTINED",
      dispositionCode: "SOURCE_POLICY_MISSING",
    });

    const wwwMatch = companyRecord({
      externalId: "model_web_search:acme-solar.de",
      domain: "acme-solar.de",
      attributes: {
        evidenceUrls: ["https://www.acme-solar.de/impressum"],
        discoveredBy: "model_web_search",
        searchExecutor: "searxng",
      },
      provenance: {
        ...companyRecord().provenance,
        sourceUrl: "https://www.acme-solar.de/impressum",
      },
    });
    const acceptedRow = prepare("model_web_search", wwwMatch, [COMPANY_SITE]);
    expect(acceptedRow).toMatchObject({
      ingestStatus: "ACCEPTED",
      dispositionCode: null,
    });
    expect(acceptedRow.sourcePolicySnapshot).toMatchObject({
      domain: PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN,
    });
  });

  it.each([
    ["registry", {}],
    [
      "trade_fair",
      {
        externalId: "fair-1:company-1",
        attributes: {
          stand: "A42",
          products: ["pump"],
          source_fair: "fair-1",
          source_class: "industry_data",
        },
      },
    ],
  ] as const)(
    "never applies the company-site policy to %s, even on the record's own host",
    (providerKey, overrides) => {
      const record = companyRecord({
        ...overrides,
        provenance: {
          ...companyRecord().provenance,
          sourceUrl: "https://acme.example/companies/1",
        },
      });
      // Control: a site policy for that host accepts the record, so the provider alone decides.
      expect(
        prepare(providerKey, record, [sitePolicy(3, "acme.example")]).ingestStatus,
      ).toBe("ACCEPTED");

      const row = prepare(providerKey, record, [COMPANY_SITE]);
      expect(row).toMatchObject({
        ingestStatus: "QUARANTINED",
        dispositionCode: "SOURCE_POLICY_MISSING",
      });
      expect(row.sourcePolicySnapshot).toMatchObject({ kind: "missing" });
    },
  );

  it("reports a SUSPENDED policy before a missing purpose for every provider", () => {
    const row = prepare("registry", companyRecord(), [
      { ...POLICIES[0]!, reviewStatus: "SUSPENDED", allowedPurpose: ["enrichment"] },
    ]);

    expect(row.dispositionCode).toBe("SOURCE_POLICY_SUSPENDED");
    expect(row.sourcePolicySnapshot).toMatchObject({ allowedPurpose: [] });
  });

  it("takes the most specific site policy after dropping www., not the longest spelling", () => {
    const parent = sitePolicy(4, "www.pumpen-mueller.de");
    const regional = sitePolicy(5, "eu.pumpen-mueller.de", {
      reviewStatus: "SUSPENDED",
    });
    for (const policies of [
      [parent, regional],
      [regional, parent],
    ]) {
      const row = prepare("public_web", publicWebRecord("eu.pumpen-mueller.de"), [
        COMPANY_SITE,
        ...policies,
      ]);
      expect(row.dispositionCode).toBe("SOURCE_POLICY_SUSPENDED");
      expect(row.sourcePolicySnapshot).toMatchObject({ id: regional.id });
    }
  });

  it("lets a non-APPROVED row win among site policies naming the same domain, whatever their order", () => {
    const approved = sitePolicy(6, "www.pumpen-mueller.de");
    const suspended = sitePolicy(7, "PUMPEN-MUELLER.DE", {
      reviewStatus: "SUSPENDED",
    });
    for (const policies of [
      [approved, suspended],
      [suspended, approved],
    ]) {
      const row = prepare("public_web", publicWebRecord("pumpen-mueller.de"), [
        COMPANY_SITE,
        ...policies,
      ]);
      expect(row.dispositionCode).toBe("SOURCE_POLICY_SUSPENDED");
      expect(row.sourcePolicySnapshot).toMatchObject({ id: suspended.id });
    }
  });

  it("breaks a tie among approved rows naming the same domain by the longer spelling, then by id", () => {
    const plain = sitePolicy(8, "pumpen-mueller.de", { retentionDays: 30 });
    const upper = sitePolicy(9, "PUMPEN-MUELLER.de", { retentionDays: 60 });
    const www = sitePolicy(10, "www.pumpen-mueller.de", { retentionDays: 120 });
    const chosen = (policies: RawSourcePolicySnapshot[]) =>
      prepare("public_web", publicWebRecord("pumpen-mueller.de"), policies)
        .sourcePolicySnapshot.id;

    expect(chosen([plain, upper, www])).toBe(www.id);
    expect(chosen([www, upper, plain])).toBe(www.id);
    expect(chosen([upper, plain])).toBe(plain.id);
    expect(chosen([plain, upper])).toBe(plain.id);
  });
});
