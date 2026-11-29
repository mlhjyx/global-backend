import { describe, expect, it } from "vitest";
import { validatePackManifest } from "./pack-manifest";
import {
  listMarketPacks,
  marketPackCount,
  normalizeMarketCode,
  resolveMarketPack,
  TIER1_TOP30_COUNTRY_CODES,
} from "./markets/market-pack-registry";
import { TIER0_COUNTRY_BASELINES } from "./markets/tier0-iso3166-baseline";

const EXPECTED_TOP30 = [
  "DE", "GB", "FR", "IT", "ES", "NL", "BE", "AT", "CH", "PL", "CZ", "SE", "DK", "NO",
  "US", "CA", "MX", "BR", "AU", "NZ", "JP", "KR", "SG", "MY", "TH", "VN", "IN", "AE", "SA", "TR",
] as const;

describe("Pack v1 Market Slot — Tier 0 (195 countries) & Tier 1 (Top 30 export markets)", () => {
  it("ships an exact 195-country ISO-3166-1 alpha-2 Tier 0 baseline with zero duplicates", () => {
    expect(TIER0_COUNTRY_BASELINES).toHaveLength(195);
    expect(marketPackCount()).toBe(195);
    const codes = new Set(TIER0_COUNTRY_BASELINES.map(([iso2]) => iso2));
    expect(codes.size).toBe(195);
  });

  it("ships all 30 Tier 1 export market packs with rich localization, tax regexes, legal paths, D3 rules, and roles", () => {
    expect([...TIER1_TOP30_COUNTRY_CODES].sort()).toEqual([...EXPECTED_TOP30].sort());
    const tier1 = listMarketPacks({ tier: 1 });
    expect(tier1).toHaveLength(30);
    const tier0Only = listMarketPacks({ tier: 0 });
    expect(tier0Only).toHaveLength(165);

    for (const entry of tier1) {
      expect(entry.rule.languages.length, entry.countryCode).toBeGreaterThan(0);
      expect(entry.rule.legalSuffixes.length, entry.countryCode).toBeGreaterThan(0);
      expect(entry.rule.legalPagePaths.length, entry.countryCode).toBeGreaterThan(0);
      expect(entry.rule.vatTaxIdRegexes.length, entry.countryCode).toBeGreaterThan(0);
      expect(entry.rule.callingCode, entry.countryCode).toMatch(/^\+\d{1,4}$/u);
      expect(entry.rule.buyingCommitteeRoles.sourcing.length, entry.countryCode).toBeGreaterThan(0);
      expect(entry.rule.buyingCommitteeRoles.technical.length, entry.countryCode).toBeGreaterThan(0);
      expect(entry.rule.buyingCommitteeRoles.executive.length, entry.countryCode).toBeGreaterThan(0);
      expect(entry.rule.d3OutreachPosture.complianceTag.length, entry.countryCode).toBeGreaterThan(0);
    }
  });

  it("validates EVERY SINGLE ONE of the 195 market pack manifests against market.schema.json with zero errors", () => {
    for (const entry of listMarketPacks()) {
      const issues = validatePackManifest(entry.manifest, {
        packType: "market",
        directory: entry.countryCode.toLowerCase(),
      });
      expect(
        issues.filter((issue) => issue.severity === "error"),
        entry.manifest.packKey,
      ).toEqual([]);
    }
  });

  it("resolves country aliases, localized names, and real VAT/tax ID regex samples accurately", () => {
    expect(normalizeMarketCode("UK")).toBe("GB");
    expect(normalizeMarketCode("捷克")).toBe("CZ");
    expect(normalizeMarketCode("阿联酋（迪拜）")).toBe("AE");
    expect(normalizeMarketCode("México")).toBe("MX");
    expect(normalizeMarketCode("대한민국")).toBe("KR");
    expect(resolveMarketPack("KE")?.tier).toBe(0);
    expect(resolveMarketPack("KE")?.rule.englishName).toBe("Kenya");

    const vatSamples: Array<[string, string]> = [
      ["DE", "DE123456789"],
      ["CZ", "CZ27082440"],
      ["NL", "NL123456789B01"],
      ["IT", "IT01234567890"],
      ["AE", "100123456789003"],
      ["SA", "300000000000003"],
      ["KR", "123-45-67890"],
      ["JP", "T1234567890123"],
      ["MX", "ABC120101XY9"],
      ["BR", "12.345.678/0001-95"],
    ];
    for (const [iso, sample] of vatSamples) {
      const pack = resolveMarketPack(iso)!;
      expect(
        pack.rule.vatTaxIdRegexes.some((pattern) => new RegExp(pattern, "u").test(sample)),
        `${iso}:${sample}`,
      ).toBe(true);
    }
  });

  it("rejects malformed market packs and invalid VAT regexes fail-closed", () => {
    const validCz = resolveMarketPack("CZ")!.manifest;
    const broken = {
      ...validCz,
      rules: [
        {
          ...validCz.rules[0]!,
          vatTaxIdRegexes: ["[unclosed-regex("],
        },
      ],
    };
    const issues = validatePackManifest(broken, { packType: "market", directory: "cz" });
    expect(issues.map((i) => i.code)).toContain("PACK_MARKET_REGEX_INVALID");
  });
});
