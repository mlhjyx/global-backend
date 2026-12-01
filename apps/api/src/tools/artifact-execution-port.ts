import type { GenericOperationArtifactSubjectType } from "../durable-results/artifact/generic-operation-artifact-subject.repository";

/**
 * Company/contact (or seller company_profile) row id an artifact-producing
 * call is bound to (G3 spec 2026-09-24 §4.1). Carries ids only, never identity
 * text.
 */
export interface ArtifactSubjectRef {
  readonly subjectType: GenericOperationArtifactSubjectType;
  readonly subjectId: string;
}

export type ArtifactExecutionDenialReason =
  | "SUBJECT_BINDING_INVALID"
  | "SUBJECT_TOMBSTONED"
  | "SUBJECT_SUPPRESSED"
  | "SUBJECT_BINDING_HOLD";

export type ArtifactExecutionAdmission =
  | Readonly<{ status: "BOUND"; subjectRef: ArtifactSubjectRef }>
  | Readonly<{ status: "DENIED"; reason: ArtifactExecutionDenialReason }>;

/** Subject admission for stateless workspace tools, before the external call. */
export interface ArtifactSubjectAdmissionPort {
  /** Pre-wire: subject exists in the workspace, is not tombstoned or suppressed. */
  admit(input: {
    readonly workspaceId: string;
    readonly resultSchema: string;
    readonly subjectRef: ArtifactSubjectRef;
  }): Promise<ArtifactExecutionAdmission>;
}
