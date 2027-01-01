import assert from "node:assert/strict";
import { test } from "node:test";
import Ajv from "ajv";
import { BUILTIN_PACKS } from "../generated/builtin-pack-catalog";
import { BUILTIN_INDUSTRY_PACKS, matchBuiltinIndustryPack } from "../industries/builtin-industry-packs";
import { listMarketPacks } from "../markets/market-pack-registry";
import { validatePackManifest, type PackManifest } from "../pack-manifest";
import { resolveRuntimePacks } from "../runtime-pack-resolver";
import { solarBessPack } from "./solar-bess-pack";
import { tibetanThangkaPack } from "./tibetan-thangka-pack";
import {
  VerticalPackRegistry,
  verticalPackRegistry,
  type VerticalPackCatalogItem,
  type VerticalPackSnapshot,
} from "./vertical-pack.registry";

const packs = [solarBessPack, tibetanThangkaPack];

function snapshot({ packKey, version, digest, profileId }: VerticalPackCatalogItem): VerticalPackSnapshot {
  return { packKey, version, digest, profileId };
}

function selectedProfile(profileId: string): VerticalPackSnapshot {
  const item = verticalPackRegistry.list().find((entry) => entry.profileId === profileId);
  assert.ok(item, `Missing catalog profile ${profileId}`);
  return snapshot(item);
}

function errors(candidate: unknown, manifest: PackManifest) {
  return validatePackManifest(candidate, {
    packType: manifest.packType,
    directory: manifest.packKey.slice(manifest.packType.length + 1),
  }).filter((issue) => issue.severity === "error");
}

test("every built-in Pack v1 still passes the production schema, as do both vertical additions", () => {
  const manifests = [
    ...BUILTIN_PACKS.map((entry) => entry.manifest),
    ...BUILTIN_INDUSTRY_PACKS.map((entry) => entry.manifest),
    ...listMarketPacks().map((entry) => entry.manifest),
    ...packs.map((entry) => entry.manifest),
  ];
  for (const manifest of manifests) {
    assert.deepEqual(errors(manifest, manifest), [], manifest.packKey);
  }
});

test("vertical extensions preserve the original required fields and Pack v1 types", () => {
  const legacy = BUILTIN_INDUSTRY_PACKS[0].manifest;
  for (const manifest of [legacy, ...packs.map((entry) => entry.manifest)]) {
    for (const field of ["packKey", "packType", "version", "title", "description", "priorityClass", "owner", "license", "rules", "sources", "exitPlan"] as const) {
      const missing = { ...manifest };
      Reflect.deleteProperty(missing, field);
      assert.ok(errors(missing, manifest).length, `Accepted missing ${field}`);
    }
    for (const candidate of [
      { ...manifest, rules: {} },
      { ...manifest, exitPlan: {} },
      { ...manifest, sources: [{}] },
      { ...manifest, priorityClass: "market" },
      { ...manifest, parentPack: {} },
    ]) {
      assert.ok(errors(candidate, manifest).length, JSON.stringify(candidate));
    }
  }

  const manifest = solarBessPack.manifest;
  const profiles = manifest.vertical.profiles;
  const malformedVertical = [
    { ...manifest.vertical, archetypeMode: "general" },
    { ...manifest.vertical, profiles: [...profiles, profiles[0]] },
    { ...manifest.vertical, profiles: [{ ...profiles[0], supply: { ...profiles[0].supply, identityKind: "unlimited" } }] },
  ];
  for (const vertical of malformedVertical) assert.ok(errors({ ...manifest, vertical }, manifest).length);
  const nonIndustry = BUILTIN_PACKS.find((entry) => entry.packType !== "industry")!.manifest;
  assert.ok(errors({ ...nonIndustry, vertical: manifest.vertical }, nonIndustry).length);
});

test("directory snapshots are strict, independent of display metadata and input object mutation", () => {
  const list = verticalPackRegistry.list();
  assert.deepEqual(list.map(({ profileId }) => profileId), ["solar-pv", "bess", "original-artwork", "commissioned-artwork"]);
  const pv = snapshot(list[0]);
  assert.deepEqual(verticalPackRegistry.resolve(pv), pv);
  assert.throws(() => verticalPackRegistry.resolve(list[0]), /Invalid vertical pack snapshot/);
  assert.throws(() => verticalPackRegistry.resolve({ ...pv, digest: "0".repeat(64) }), /does not match/);
  assert.throws(() => verticalPackRegistry.resolve({ ...pv, profileId: "original-artwork" }), /does not match/);
  assert.throws(() => resolveRuntimePacks({ verticalPackSnapshot: { ...pv, version: "0.0.1" } }), /inactive or unavailable/);
  assert.throws(() => verticalPackRegistry.resolve(Object.create(pv)), /Invalid vertical pack snapshot/);

  const copies = structuredClone(packs);
  const registry = new VerticalPackRegistry(copies);
  assert.deepEqual(registry.list(), list);
  Reflect.set(copies[0].manifest, "title", "Changed outside the registry");
  assert.deepEqual(registry.resolve(pv), pv);
  assert.notEqual(new VerticalPackRegistry(copies).list()[0].digest, pv.digest);
});

test("disabled versions are absent from discovery and reject replay of previously active snapshots", () => {
  const pv = selectedProfile("solar-pv");
  const disabled = { ...solarBessPack, lifecycle: "DISABLED" } as const;
  const replacement = { ...solarBessPack, manifest: { ...solarBessPack.manifest, version: "1.1.0" } };
  const registry = new VerticalPackRegistry([disabled, replacement]);
  assert.ok(registry.list().every((entry) => entry.version === "1.1.0"));
  assert.throws(() => registry.resolve(pv), /inactive or unavailable/);
  assert.throws(() => registry.runtime(pv), /inactive or unavailable/);
});

test("cycles and dangling parents fail closed while independent roots remain independent", () => {
  const cycleA = { ...solarBessPack, manifest: { ...solarBessPack.manifest, parentPack: tibetanThangkaPack.manifest.packKey } };
  const cycleB = { ...tibetanThangkaPack, manifest: { ...tibetanThangkaPack.manifest, parentPack: solarBessPack.manifest.packKey } };
  assert.throws(() => new VerticalPackRegistry([cycleA, cycleB]), /Circular industry pack inheritance/);
  assert.throws(() => new VerticalPackRegistry([{
    ...solarBessPack, manifest: { ...solarBessPack.manifest, parentPack: "industry.missing_parent" },
  }]), /Unknown industry parent pack/);

  const legacy = BUILTIN_INDUSTRY_PACKS[0].manifest;
  const parent = { ...legacy, packKey: "industry.extension_parent", parentPack: null };
  const child = { ...legacy, packKey: "industry.extension_child", parentPack: parent.packKey };
  const options = { industries: [child.packKey], extraPacks: [child, parent] };
  const industryKeys = (query: Parameters<typeof resolveRuntimePacks>[0]) =>
    resolveRuntimePacks(query).packRefs.flatMap((ref) => ref.packType === "industry" ? [ref.packKey] : []);
  assert.deepEqual(industryKeys(options), [parent.packKey, child.packKey]);
  assert.throws(() => resolveRuntimePacks({
    ...options, extraPacks: [child, { ...parent, parentPack: child.packKey }],
  }), /Circular industry pack inheritance/);
  assert.deepEqual(industryKeys({
    industries: [child.packKey],
    extraPacks: [{ ...child, parentPack: "industry.cultural_fine_art" }],
  }), ["industry.cultural_fine_art", child.packKey]);
  assert.deepEqual(industryKeys({
    verticalPackSnapshot: selectedProfile("original-artwork"),
    industries: ["solar"],
  }), ["industry.cultural_fine_art", "industry.tibetan_thangka"]);
});

test("selected profiles constrain runtime queries and generic component names do not select solar", () => {
  const byProfile = (profileId: string) => resolveRuntimePacks({ verticalPackSnapshot: selectedProfile(profileId) });
  const pv = byProfile("solar-pv");
  const bess = byProfile("bess");
  assert.ok(pv.queryPlanHints.industryQueryKeywords.some((term) => term.includes("PV BOS")));
  assert.ok(pv.queryPlanHints.industryQueryKeywords.every((term) => !term.includes("BESS")));
  assert.ok(bess.queryPlanHints.industryQueryKeywords.every((term) => !term.includes("PV BOS")));
  assert.notEqual(pv.digest, bess.digest);

  const artwork = byProfile("original-artwork");
  assert.ok(artwork.icpHints.buyerRoles.includes("Art dealer"));
  assert.match(artwork.icpHints.regulatoryNotes.join(" "), /Prohibit collecting or inferring a person's religious beliefs/);
  assert.match(artwork.icpHints.regulatoryNotes.join(" "), /cannot establish procurement intent/);
  assert.match(artwork.icpHints.regulatoryNotes.join(" "), /Never infer export approval/);
  assert.equal(artwork.icpHints.regulatoryNotes.filter((note) => note.startsWith("[TRADE_REVIEW]")).length, 6);
  assert.ok(artwork.queryPlanHints.industryQueryKeywords.every((term) => !term.includes("distributor")));
  for (const term of ["组件", "机械臂组件", "唐卡装裱组件", "PVC pipe", "PV组件", "光伏组件"]) {
    assert.equal(matchBuiltinIndustryPack(term)?.slug === "solar_pv", term === "PV组件" || term === "光伏组件", term);
  }
});

test("described supply schemas distinguish BOS, storage, one-of-one and commission evidence", () => {
  const ajv = new Ajv({ strict: true });
  for (const pack of packs) {
    const examples = pack.evaluationSuites[pack.manifest.vertical.evaluationSuiteRef];
    assert.ok(Array.isArray(examples) && examples.length > 0);
    const validators = new Map(pack.manifest.vertical.profiles.map(({ id, supply }) =>
      [id, ajv.compile(pack.supplySchemas[supply.schemaRef])]));
    for (const example of examples) {
      const validator = validators.get(example.profileId);
      assert.ok(validator, example.id);
      assert.equal(validator(example.attributes), example.valid, example.id);
    }
  }

  const profile = verticalPackRegistry.profile(selectedProfile("original-artwork"));
  const validateArtwork = ajv.compile(tibetanThangkaPack.supplySchemas[profile.supply.schemaRef]);
  const artwork = { artworkNumber: "OR-7", creationYear: 2023, medium: "Mineral pigments" };
  assert.equal(validateArtwork({ ...artwork, exportVerification: { "authorship-provenance-sale-rights": "VERIFIED" } }), false);
  assert.equal(validateArtwork({
    ...artwork,
    exportVerification: {
      "authorship-provenance-sale-rights": "VERIFIED",
      "cultural-relic-review": "UNVERIFIED",
      "material-species-transport": "UNVERIFIED",
      "dealer-port-customs": "BLOCKED",
      "destination-import-tax": "UNVERIFIED",
      "display-rights": "VERIFIED",
    },
  }), true);
  assert.ok(!profile.compliance.permittedRouteCandidates.includes("personal-outbound"));
  assert.deepEqual(profile.sources.map(({ purposeRef }) => purposeRef), ["provenance-research-only"]);
});
