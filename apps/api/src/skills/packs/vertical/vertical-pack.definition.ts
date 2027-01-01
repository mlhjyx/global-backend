import type { AnySchemaObject } from "ajv";
import type { IndustryPackWithVerticalV1, VerticalPackV1 } from "../pack-manifest";

export interface VerticalPackEvaluationCase {
  readonly id: string;
  readonly profileId: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly valid: boolean;
}

export interface VerticalPackDefinition {
  readonly manifest: IndustryPackWithVerticalV1 & { readonly vertical: VerticalPackV1 };
  readonly translations: Readonly<Record<string, Readonly<Record<string, { readonly "zh-CN": string; readonly en: string }>>>>;
  readonly ontologies: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly evaluationSuites: Readonly<Record<string, readonly VerticalPackEvaluationCase[]>>;
  readonly supplySchemas: Readonly<Record<string, AnySchemaObject>>;
  readonly lifecycle: "ACTIVE" | "DISABLED";
}
