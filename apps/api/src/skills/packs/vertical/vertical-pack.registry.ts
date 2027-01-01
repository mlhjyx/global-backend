import Ajv from "ajv";
import { canonicalDigest } from "../../../model-runtime/context-engine";
import { immutableClone } from "../../../model-runtime/immutable";
import { getBuiltinIndustryPack, resolveIndustryInheritanceChain } from "../industries/builtin-industry-packs";
import {
  validatePackManifest,
  type IndustryRule,
  type PackManifest,
  type VerticalArchetypeMode,
  type VerticalProfile,
} from "../pack-manifest";
import { solarBessPack } from "./solar-bess-pack";
import { tibetanThangkaPack } from "./tibetan-thangka-pack";
import type { VerticalPackDefinition } from "./vertical-pack.definition";

export interface VerticalPackSnapshot {
  readonly packKey: string;
  readonly version: string;
  readonly digest: string;
  readonly profileId: string;
}

export interface VerticalPackCatalogItem extends VerticalPackSnapshot {
  readonly title: string;
  readonly archetypeMode: VerticalArchetypeMode;
}

const ajv = new Ajv({ strict: true, ownProperties: true });
const snapshotKeys: (keyof VerticalPackSnapshot)[] = ["packKey", "version", "digest", "profileId"];
export const verticalPackSnapshotSchema = {
  type: "object",
  required: snapshotKeys,
  additionalProperties: false,
  properties: {
    packKey: { type: "string", maxLength: 120, pattern: "^industry\\.[a-z0-9][a-z0-9_]*(?:\\.[a-z0-9][a-z0-9_]*)*$" },
    version: { type: "string", maxLength: 60, pattern: "^\\d+\\.\\d+\\.\\d+$" },
    digest: { type: "string", pattern: "^[0-9a-f]{64}$" },
    profileId: { type: "string", minLength: 1, maxLength: 120 },
  },
} as const;
const validateSnapshot = ajv.compile<VerticalPackSnapshot>(verticalPackSnapshotSchema);

type ChainEntry = { readonly manifest: PackManifest; readonly parentSlug: string | null };
type ProfileEntry = {
  readonly catalogItem: VerticalPackCatalogItem;
  readonly profile: VerticalProfile;
  readonly rule: IndustryRule;
};

type RegisteredVersion = {
  readonly definition: VerticalPackDefinition;
  readonly chain: readonly PackManifest[];
  readonly profiles: ReadonlyMap<string, ProfileEntry>;
};

function slugOf(packKey: string): string {
  return packKey.replace(/^industry\./u, "");
}

function validateIndustryManifest(manifest: PackManifest): void {
  const errors = validatePackManifest(manifest, { packType: "industry", directory: slugOf(manifest.packKey) })
    .filter((issue) => issue.severity === "error");
  if (errors.length) throw new Error(`Invalid industry pack ${manifest.packKey}: ${errors.map((issue) => issue.message).join(", ")}`);
}

/** Keeps executable snapshots pinned to the registered profile and its inherited content. */
export class VerticalPackRegistry {
  private readonly versions = new Map<string, RegisteredVersion>();

  constructor(definitions: readonly VerticalPackDefinition[]) {
    const parents = new Map<string, ChainEntry>();
    const entries = definitions.map(immutableClone);
    for (const { manifest, lifecycle } of entries) {
      validateIndustryManifest(manifest);
      const slug = slugOf(manifest.packKey);
      if (manifest.parentPack === undefined || getBuiltinIndustryPack(slug)) {
        throw new Error(`Vertical pack must have a distinct key and an explicit parent: ${manifest.packKey}`);
      }
      if (lifecycle !== "ACTIVE") continue;
      if (parents.has(slug)) {
        throw new Error(`Duplicate active vertical pack key: ${manifest.packKey}`);
      }
      parents.set(slug, {
        manifest,
        parentSlug: manifest.parentPack === null ? null : slugOf(manifest.parentPack),
      });
    }

    for (const definition of entries) {
      const { manifest, lifecycle, translations, supplySchemas, ontologies, evaluationSuites } = definition;
      const versionKey = `${manifest.packKey}@${manifest.version}`;
      if (this.versions.has(versionKey)) throw new Error(`Duplicate vertical pack version: ${versionKey}`);

      if (lifecycle === "DISABLED") {
        this.versions.set(versionKey, { definition, chain: [], profiles: new Map() });
        continue;
      }

      const chain = immutableClone(resolveIndustryInheritanceChain(slugOf(manifest.packKey), parents));
      const { ontologyRef, translationsRef, evaluationSuiteRef } = manifest.vertical;
      if (!Object.hasOwn(ontologies, ontologyRef) || !Object.hasOwn(translations, translationsRef) ||
          !Object.hasOwn(evaluationSuites, evaluationSuiteRef) || evaluationSuites[evaluationSuiteRef].length === 0) {
        throw new Error(`Missing ontology, translations or evaluation suite: ${versionKey}`);
      }
      const profileTranslations = translations[translationsRef];
      const digest = canonicalDigest({ chain, translations, supplySchemas, ontologies, evaluationSuites });
      const profiles = new Map<string, ProfileEntry>();
      for (const profile of manifest.vertical.profiles) {
        const rule = manifest.rules.find((item) => item.id === profile.id);
        if (!rule || !Object.hasOwn(profileTranslations, profile.id) || !Object.hasOwn(supplySchemas, profile.supply.schemaRef)) {
          throw new Error(`Missing profile rules, translations or supply schema: ${manifest.packKey}/${profile.id}`);
        }
        const supplyValidator = ajv.validateSchema(supplySchemas[profile.supply.schemaRef]);
        if (!supplyValidator) throw new Error(`Invalid profile supply schema: ${manifest.packKey}/${profile.id}`);
        const catalogItem = Object.freeze({
          packKey: manifest.packKey,
          version: manifest.version,
          digest,
          profileId: profile.id,
          title: profileTranslations[profile.id]["zh-CN"],
          archetypeMode: manifest.vertical.archetypeMode,
        });
        profiles.set(profile.id, { catalogItem, profile, rule });
      }
      this.versions.set(versionKey, { definition, chain, profiles });
    }
  }

  list(): VerticalPackCatalogItem[] {
    return [...this.versions.values()].flatMap(({ profiles }) =>
      [...profiles.values()].map(({ catalogItem }) => catalogItem));
  }

  resolve(value: unknown): VerticalPackSnapshot {
    const { catalogItem: { packKey, version, digest, profileId } } = this.lookup(value).profileEntry;
    return { packKey, version, digest, profileId };
  }

  profile(value: unknown): VerticalProfile {
    return this.lookup(value).profileEntry.profile;
  }

  runtime(value: unknown): { chain: readonly PackManifest[]; rule: IndustryRule } {
    const { version, profileEntry } = this.lookup(value);
    return { chain: version.chain, rule: profileEntry.rule };
  }

  private lookup(value: unknown): { version: RegisteredVersion; profileEntry: ProfileEntry } {
    if (!validateSnapshot(value)) throw new Error("Invalid vertical pack snapshot");
    const version = this.versions.get(`${value.packKey}@${value.version}`);
    if (!version || version.definition.lifecycle !== "ACTIVE") {
      throw new Error("Vertical pack version is inactive or unavailable");
    }
    const profileEntry = version.profiles.get(value.profileId);
    if (!profileEntry || profileEntry.catalogItem.digest !== value.digest) {
      throw new Error("Vertical pack snapshot does not match the registered profile");
    }
    return { version, profileEntry };
  }
}

export const verticalPackRegistry = new VerticalPackRegistry([solarBessPack, tibetanThangkaPack]);
