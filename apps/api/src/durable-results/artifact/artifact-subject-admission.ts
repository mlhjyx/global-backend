import type { Prisma } from "@prisma/client";
import type {
  ArtifactExecutionAdmission,
  ArtifactSubjectAdmissionPort,
  ArtifactSubjectRef,
} from "../../tools/artifact-execution-port";
import type { ArtifactSubjectBindingContract } from "./artifact-subject-binding.contract";

export class ArtifactSubjectAdmission implements ArtifactSubjectAdmissionPort {
  constructor(
    private readonly withWorkspace: <T>(
      workspaceId: string,
      fn: (tx: Prisma.TransactionClient) => Promise<T>,
    ) => Promise<T>,
    private readonly binding: Pick<ArtifactSubjectBindingContract, "resolveForExecution">,
  ) {}

  async admit(input: {
    readonly workspaceId: string;
    readonly resultSchema: string;
    readonly subjectRef: ArtifactSubjectRef;
  }): Promise<ArtifactExecutionAdmission> {
    const decision = await this.withWorkspace(input.workspaceId, (tx) =>
      this.binding.resolveForExecution(tx, {
        resultSchema: input.resultSchema,
        scopeKind: "workspace",
        workspaceId: input.workspaceId,
        subjectRef: input.subjectRef,
      }),
    );
    if (decision.status === "BOUND") {
      return { status: "BOUND", subjectRef: decision.subjectRef };
    }
    return {
      status: "DENIED",
      reason:
        decision.status === "SUBJECT_BINDING_HOLD"
          ? "SUBJECT_BINDING_HOLD"
          : decision.reason,
    };
  }
}
