export const SKILL_PACK_TYPES = [
  "industry",
  "market",
  "growth_motion",
  "channel",
  "data_source",
  "content",
  "compliance",
  "expert_playbook",
] as const;

export type SkillPackType = (typeof SKILL_PACK_TYPES)[number];

export const SKILL_KINDS = ["model_task", "service"] as const;
export type SkillKind = (typeof SKILL_KINDS)[number];

export const SKILL_TENANT_DEFAULTS = ["enabled", "disabled"] as const;
export type SkillTenantDefault = (typeof SKILL_TENANT_DEFAULTS)[number];

export interface SkillPlatformExtension {
  readonly skillKey: string;
  readonly version: string;
  readonly packType: SkillPackType;
  readonly skillKind: SkillKind;
  readonly tenantDefault: SkillTenantDefault;
  readonly taskContractId?: string;
  readonly taskContractDigest?: string;
  readonly serviceHandler?: string;
  readonly risk?: "low" | "medium" | "high";
  readonly humanGate?: boolean;
  readonly budgetCents?: number;
  readonly owner?: string;
}

export interface SkillManifest {
  readonly name: string;
  readonly description: string;
  readonly license: string;
  readonly compatibility?: string;
  readonly allowedTools: readonly string[];
  readonly metadata: Readonly<Record<string, string>>;
  readonly platform: SkillPlatformExtension;
}

export interface BuiltinSkillRecord {
  readonly skillKey: string;
  readonly directory: string;
  readonly packTypeDirectory: string;
  readonly manifest: SkillManifest;
  readonly body: string;
  readonly sourceDigest: string;
}
