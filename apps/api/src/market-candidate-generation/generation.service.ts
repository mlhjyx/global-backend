import {
  Prisma,
  type MarketCandidateGeneration,
  type MarketCandidateGenerationAttempt,
} from "@prisma/client";
import {
  projectModelResultForReplay,
  restoreModelResultFromReplay,
} from "../durable-results/model-result-replay";
import { modelBudgetOperationKey } from "../model-gateway/model-budget-operation-identity";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { RequestContext } from "../auth/request-context";
import {
  MarketCandidateGenerationRepository,
  isGenerationSourceLockUnavailable,
  type GenerationConsumptionDecision,
} from "./generation.repository";
import { MarketCandidateSetsService } from "../market-candidates/market-candidate-sets.service";
import { ModelGateway } from "../model-gateway/model-gateway";
import { ProviderOutputError, TaskOutputValidationError, isRecoverableModelFailure } from "../model-gateway/providers/provider-output-error";
import { getTask } from "../ai-tasks/task-registry";
import { ExecutionControlError } from "../execution-budget/execution-control-error";
import type { GenerateStructuredInput } from "../model-gateway/types";
import { assertModelOutputSchemaCompiles } from "../model-gateway/schema-validate";
import { canonicalDigest } from "../model-runtime/context-engine";
import {
  executeStructuredTaskWithRuntime,
  prepareStructuredTaskRuntimeInput,
} from "../model-runtime/structured-task-runtime-bridge";
import {
  assertGenerationInput,
  normalizeGenerationPrepare,
  normalizeGenerationPreview,
  type GenerationBasisDescriptors,
  type GenerationPreviewInput,
  GENERATION_INPUT_SCHEMA,
  GENERATION_PREVIEW_INPUT_SCHEMA,
  generationCanonicalJson,
  invalidGenerationInput,
  type PreparedGenerationBasis,
} from "./generation-basis";
import {
  GENERATION_OUTPUT_SCHEMA,
  generationOutputToDraft,
  type GenerationOutput,
  validateGenerationOutput,
} from "./generation-output";
import type { GenerationContractFingerprints } from "./generation.repository";

export const GENERATION_CONTRACT_VERSION =
  "market-candidate-generation-contract/v2";
const SYSTEM =
  "Produce only bounded market-candidate hypotheses from the supplied structured seller material. Approved seller statements are not independently verified market facts. Preserve unknowns, conflicts, conditions and counter-evidence. Never invent named buyers, people, authoritative facts, approvals, ids, user feedback or rankings. Use only the supplied basis keys. A valid empty result is permitted; unsupported or malformed cards must not be silently dropped.";
const PREFIX =
  "Generate market-candidate hypotheses using the complete canonical structured material below. Declared target markets are seller preferences, not proof. Return only the registered closed JSON output.\n";
const PREVIEW_NOTE =
  "Note: Unapproved seller claims (status=NEEDS_REVIEW) may be present for hypothesis preview only.\n";

function generationTaskInput(
  basis: PreparedGenerationBasis,
): GenerateStructuredInput {
  const task = getTask("market.candidates.generate");
  if (
    !task ||
    !task.inputSchema ||
    task.maxOutputTokens !== 16000 ||
    task.timeoutMs !== 180000 ||
    task.allowedTools?.length !== 0 ||
    task.cacheable === true ||
    task.humanGate !== true
  )
    throw new ExecutionControlError(
      "EXECUTION_BUDGET_VERIFICATION_UNAVAILABLE",
    );
  assertGenerationInput(basis.inputMaterial, task.inputSchema);
  if (canonicalDigest(basis.inputMaterial) !== basis.inputMaterialDigest)
    invalidGenerationInput();
  assertModelOutputSchemaCompiles(GENERATION_OUTPUT_SCHEMA);
  return {
    task: task.id,
    model: task.model,
    prompt: PREFIX + generationCanonicalJson(basis.inputMaterial),
    system: SYSTEM,
    schema: GENERATION_OUTPUT_SCHEMA,
    maxTokens: task.maxOutputTokens,
    validateOutput: (value) => {
      validateGenerationOutput(value, basis.descriptors);
    },
  };
}

export function prepareGenerationModel(
  basis: PreparedGenerationBasis,
  generationId: string,
  workspaceId: string,
): {
  input: GenerateStructuredInput;
  fingerprints: GenerationContractFingerprints;
  contextDigest: string;
} {
  const input = generationTaskInput(basis);
  const prepared = prepareStructuredTaskRuntimeInput(
    input,
    { workspaceId, correlationId: generationId },
    { contractVersion: GENERATION_CONTRACT_VERSION },
  );
  const inputSchemaDigest = canonicalDigest(GENERATION_INPUT_SCHEMA),
    outputSchemaDigest = canonicalDigest(GENERATION_OUTPUT_SCHEMA);
  const contractDigest = canonicalDigest({
    version: GENERATION_CONTRACT_VERSION,
    system: SYSTEM,
    promptPrefix: PREFIX,
    inputSchemaDigest,
    outputSchemaDigest,
  });
  const promptDigest = canonicalDigest({
    system: input.system,
    user: input.prompt,
  });
  const modelPolicyDigest = canonicalDigest({
    task: input.task,
    model: input.model,
    maxOutputTokens: input.maxTokens,
    timeoutMs: 180000,
    allowedTools: [],
    humanGate: true,
    cacheable: false,
    structuredWireUpperBound: 2,
    protocol: prepared.protocol,
    contextDigest: prepared.envelope.digest,
  });
  return {
    input: prepared.boundedInput,
    contextDigest: prepared.envelope.digest,
    fingerprints: {
      contractVersion: GENERATION_CONTRACT_VERSION,
      contractDigest,
      promptDigest,
      inputSchemaDigest,
      outputSchemaDigest,
      modelPolicyDigest,
    },
  };
}

export interface GenerationPreviewView {
  preview: true;
  requiresApprovedClaimsForExecution: boolean;
  companyId: string;
  inputMaterialDigest: string;
  basisSummary: {
    offeringsCount: number;
    approvedClaimsCount: number;
    unapprovedClaimsCount: number;
  };
  draft: ReturnType<typeof generationOutputToDraft>;
}

export interface GenerationView {
  generationId: string;
  companyId: string;
  intentId: string;
  intentDigest: string;
  phase: string;
  reasonCode: string | null;
  preparedAt: string;
  updatedAt: string;
  set: { setId: string; revision: 1; documentHash: string } | null;
  execution: {
    operationId: string;
    resultSchema: string;
    resultDigest: string;
    ackId: string;
  } | null;
}

const GENERATION_RESULT_SCHEMA = "market-candidates-generation/v1" as const;
const terminal = (row: MarketCandidateGeneration) =>
  row.phase === "PERSISTED" || row.phase === "NOT_APPLIED";
function unavailable(): never {
  throw new ExecutionControlError("EXECUTION_BUDGET_VERIFICATION_UNAVAILABLE");
}
function changed(): never {
  throw new ConflictException({
    error: {
      code: "VERSION_CONFLICT",
      message: "生成依据、政策或当前意图已变化",
    },
  });
}
function requester(ctx: RequestContext, row: MarketCandidateGeneration): void {
  if (row.requestedBy !== ctx.userId.toLowerCase())
    throw new ForbiddenException({
      error: {
        code: "SCOPE_REQUIRED",
        message: "只有本次明确意图的请求者可以执行或恢复",
      },
    });
}
function intentBody(body: unknown): string {
  const value = JSON.parse(generationCanonicalJson(body)) as Record<
    string,
    unknown
  >;
  if (
    !value ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    typeof value.intentDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.intentDigest)
  )
    invalidGenerationInput();
  return value.intentDigest;
}
function frozenSelection(row: MarketCandidateGeneration) {
  return normalizeGenerationPrepare({
    intentId: row.intentId,
    ...(row.sourceSelection as object),
  });
}
function frameMatches(
  row: MarketCandidateGeneration,
  basis: PreparedGenerationBasis,
  frame: ReturnType<typeof prepareGenerationModel>,
): boolean {
  const fields = [
    "contractVersion",
    "contractDigest",
    "promptDigest",
    "inputSchemaDigest",
    "outputSchemaDigest",
    "modelPolicyDigest",
  ] as const;
  return (
    basis.inputMaterialDigest === row.inputMaterialDigest &&
    canonicalDigest(basis.descriptors) ===
      canonicalDigest(row.basisDescriptors) &&
    fields.every((key) => frame.fingerprints[key] === row[key])
  );
}
function bareView(row: MarketCandidateGeneration): GenerationView {
  return {
    generationId: row.id,
    companyId: row.companyId,
    intentId: row.intentId,
    intentDigest: row.intentDigest,
    phase: row.phase,
    reasonCode: row.reasonCode,
    preparedAt: row.preparedAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    set: null,
    execution: terminal(row)
      ? {
          operationId: row.executionOperationId!,
          resultSchema: row.resultSchema!,
          resultDigest: row.resultDigest!,
          ackId: row.consumerAckId!,
        }
      : null,
  };
}
function definiteUnusableOutput(error: unknown): boolean {
  if (!(error instanceof ProviderOutputError) || error.usage === undefined) return false;
  const response = error.cause instanceof BadRequestException ? error.cause.getResponse() : null;
  // This task's validateOutput is the local pure contract validator, not a control-plane call.
  const validationCode = typeof response === "object" && response !== null &&
    (("message" in response && response.message === "VALIDATION_ERROR") ||
      ("error" in response && typeof response.error === "object" && response.error !== null &&
        "code" in response.error && response.error.code === "VALIDATION_ERROR"));
  const rejectedPureContract = error instanceof TaskOutputValidationError && validationCode;
  return (rejectedPureContract || isRecoverableModelFailure(error)) &&
    (error.usage.gatewaySettlements?.every(observation => observation.status === "settled") ?? true);
}
function storageFailure(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError ||
    error instanceof Prisma.PrismaClientUnknownRequestError
  );
}

@Injectable()
export class MarketCandidateGenerationService {
  constructor(
    @Inject(MarketCandidateGenerationRepository)
    private readonly repository: MarketCandidateGenerationRepository,
    @Inject(MarketCandidateSetsService)
    private readonly sets: MarketCandidateSetsService,
    @Inject(ModelGateway) private readonly gateway: ModelGateway,
  ) {}

  private async present(
    ctx: RequestContext,
    row: MarketCandidateGeneration,
  ): Promise<GenerationView> {
    // A legacy generic failure has no durable proof that a paid call was determinate.
    if (row.phase === "FAILED" && row.reasonCode === "EXECUTION_FAILED") unavailable();
    const view = bareView(row);
    if (!terminal(row)) return view;
    if (
      !(await this.repository.transaction(ctx.workspaceId, (tx) =>
        this.repository.terminalValid(tx, row),
      ))
    )
      unavailable();
    if (row.phase === "NOT_APPLIED") return view;
    const initial = await this.sets.getRevision(ctx, row.setId!, 1);
    if (
      initial.document.setId !== row.setId ||
      initial.document.companyId !== row.companyId ||
      initial.document.revision !== 1
    )
      unavailable();
    return {
      ...view,
      set: {
        setId: row.setId!,
        revision: 1,
        documentHash: initial.documentHash,
      },
    };
  }
  async prepare(
    ctx: RequestContext,
    companyId: string,
    body: unknown,
  ): Promise<GenerationView> {
    const row = await this.repository.prepare(
      ctx,
      companyId,
      body,
      (basis, id) =>
        prepareGenerationModel(basis, id, ctx.workspaceId).fingerprints,
    );
    return this.present(ctx, row);
  }
  async get(
    ctx: RequestContext,
    generationId: string,
  ): Promise<GenerationView> {
    return this.present(ctx, await this.repository.find(ctx, generationId));
  }
  private async active(row: MarketCandidateGeneration) {
    if (!row.activeAttemptId) return null;
    const attempts = await this.repository.transaction(row.workspaceId, (tx) =>
      this.repository.attempts(tx, row),
    );
    const attempt = attempts.find((a) => a.id === row.activeAttemptId);
    if (!attempt) unavailable();
    return attempt;
  }
  private async inspect(row: MarketCandidateGeneration, attempt: MarketCandidateGenerationAttempt) {
    const operation = await this.repository.transaction(row.workspaceId, (tx) =>
      this.repository.operation(tx, row, attempt),
    );
    if (!operation) unavailable();
    return operation;
  }
  private async progress(
    ctx: RequestContext,
    row: MarketCandidateGeneration,
    phase: string,
    reason: string | null,
  ) {
    return this.repository.transaction(ctx.workspaceId, async (tx) => {
      const current = await this.repository.lockGeneration(tx, ctx, row, true);
      if (terminal(current) || current.activeAttemptId !== row.activeAttemptId)
        return current;
      if (current.phase === phase && current.reasonCode === reason) return current;
      const permitted: Readonly<Record<string, readonly string[]>> = {
        PREPARED: ["FAILED"],
        RUNNING: ["RESULT_UNKNOWN", "RESULT_READY", "FAILED"],
        RESULT_UNKNOWN: ["RESULT_READY", "FAILED"],
        RESULT_READY: [],
        FAILED: ["RESULT_READY"],
      };
      if (current.phase !== phase && !permitted[current.phase]?.includes(phase))
        return current;
      return this.repository.progress(tx, current, phase, reason);
    });
  }
  private async preflight(ctx: RequestContext, row: MarketCandidateGeneration) {
    for (let retry = 0; retry < 3; retry += 1) {
      try {
        return await this.repository.transaction(
          ctx.workspaceId,
          async (tx) => {
            const current = await this.repository.lockGeneration(tx, ctx, row);
            if (terminal(current)) return null;
            requester(ctx, current);
            const head = await this.repository.head(tx, current);
            if (head?.latestGenerationId !== current.id) changed();
            const basis = await this.repository.loadBasis(
              tx,
              ctx,
              current.companyId,
              frozenSelection(current),
            );
            const frame = prepareGenerationModel(
              basis,
              current.id,
              current.workspaceId,
            );
            if (!frameMatches(current, basis, frame)) changed();
            return { row: current, basis, frame };
          },
        );
      } catch (error) {
        if (!isGenerationSourceLockUnavailable(error)) throw error;
      }
    }
    return changed();
  }
  private async admit(
    ctx: RequestContext,
    row: MarketCandidateGeneration,
    requestSha256: string,
  ) {
    for (let retry = 0; retry < 3; retry += 1) {
      try {
        return await this.repository.transaction(
          ctx.workspaceId,
          async (tx) => {
            const current = await this.repository.lockGeneration(tx, ctx, row);
            requester(ctx, current);
            if (terminal(current)) return null;
            if ((await this.repository.head(tx, current))?.latestGenerationId !== current.id) changed();
            const active = (await this.repository.attempts(tx, current)).find(
              (attempt) => attempt.id === current.activeAttemptId,
            );
            if (active) {
              const prior = await this.repository.operation(tx, current, active);
              if (!prior || prior.state !== "FAILED" || current.reasonCode === "OUTPUT_INVALID") return null;
            }
            await this.repository.assertNoForeignRisk(tx, current);
            const basis = await this.repository.loadBasis(
                tx,
                ctx,
                current.companyId,
                frozenSelection(current),
              ),
              frame = prepareGenerationModel(
                basis,
                current.id,
                current.workspaceId,
              );
            if (!frameMatches(current, basis, frame)) changed();
            const operationKey = modelBudgetOperationKey(
              "generateStructured",
              frame.input,
              {
                workspaceId: ctx.workspaceId,
                runId: current.id,
                correlationId: current.id,
              },
            );
            const admitted = await this.repository.appendAttempt(
              tx,
              current,
              requestSha256,
              operationKey,
            );
            return { ...admitted, frame };
          },
        );
      } catch (error) {
        if (!isGenerationSourceLockUnavailable(error)) throw error;
      }
    }
    return changed();
  }
  async execute(
    ctx: RequestContext,
    generationId: string,
    body: unknown,
  ): Promise<GenerationView> {
    const digest = intentBody(body);
    const row = await this.repository.find(ctx, generationId);
    requester(ctx, row);
    if (digest !== row.intentDigest) changed();
    if (terminal(row)) return this.present(ctx, row);
    const active = await this.active(row);
    if (active) {
      const prior = await this.inspect(row, active);
      if (prior.state !== "FAILED" || row.reasonCode === "OUTPUT_INVALID") return this.recover(ctx, row.id);
    }
    if (!(await this.preflight(ctx, row))) return this.get(ctx, row.id);
    const requestSha256 = canonicalDigest({
      operation: "POST /market-candidate-generations/:generationId/execute",
      generationId: row.id,
      body: { intentDigest: row.intentDigest },
    });
    const admitted = await this.admit(ctx, row, requestSha256);
    if (!admitted) return this.recover(ctx, row.id);

    let projection;
    try {
      const result = await executeStructuredTaskWithRuntime(
        this.gateway,
        { ...admitted.frame.input, signal: AbortSignal.timeout(180000) },
        {
          workspaceId: row.workspaceId,
          userId: ctx.userId,
          runId: row.id,
          correlationId: admitted.attempt.id,
        },
        { contractVersion: GENERATION_CONTRACT_VERSION },
      );
      projection = projectModelResultForReplay(GENERATION_RESULT_SCHEMA, result);
    } catch (error) {
      // The operation was claimed before dispatch. An ambiguous failure never authorizes a resend.
      const definite = definiteUnusableOutput(error);
      await this.repository.transaction(ctx.workspaceId, async (tx) => {
        await tx.executionOperation.updateMany({
          where: { id: admitted.attempt.operationId, workspaceId: ctx.workspaceId, state: "IN_FLIGHT" },
          data: { state: definite ? "FAILED" : "UNKNOWN" },
        });
        await this.repository.progress(
          tx,
          admitted.row,
          definite ? "FAILED" : "RESULT_UNKNOWN",
          definite ? "OUTPUT_INVALID" : "RESULT_UNKNOWN",
        );
      });
      return this.recoverAdmitted(ctx, admitted.row);
    }
    await this.repository.transaction(ctx.workspaceId, async (tx) => {
      const saved = await tx.executionOperation.updateMany({
        where: { id: admitted.attempt.operationId, workspaceId: ctx.workspaceId, state: "IN_FLIGHT" },
        data: {
          state: "SUCCEEDED",
          resultSchema: GENERATION_RESULT_SCHEMA,
          resultDigest: projection.digest,
          resultJson: projection as unknown as Prisma.InputJsonValue,
        },
      });
      if (saved.count !== 1) unavailable();
    });
    return this.recoverAdmitted(ctx, admitted.row);
  }
  private async recoverAdmitted(
    ctx: RequestContext,
    row: MarketCandidateGeneration,
  ): Promise<GenerationView> {
    // Only an already admitted in-flight call owns this internal audit context.
    const current = await this.repository.transaction(ctx.workspaceId, (tx) =>
      this.repository.readInTransaction(tx, row.id),
    );
    requester(ctx, current);
    const result = await this.recoverRecord(ctx, current);
    // Completing an audit does not restore current domain visibility or return a deleted parent's payload.
    await this.repository.find(ctx, row.id);
    return result;
  }
  private async decision(
    tx: Prisma.TransactionClient,
    ctx: RequestContext,
    current: MarketCandidateGeneration,
    output: GenerationOutput,
  ): Promise<GenerationConsumptionDecision> {
    const reject = (
      reasonCode: Extract<
        GenerationConsumptionDecision,
        { phase: "NOT_APPLIED" }
      >["reasonCode"],
    ): GenerationConsumptionDecision => ({
      phase: "NOT_APPLIED",
      reasonCode,
      setId: null,
    });
    const head = await this.repository.head(tx, current);
    if (head?.latestGenerationId !== current.id) return reject("SUPERSEDED");
    const anchor = await this.repository.currentAnchor(
      tx,
      ctx,
      current.companyId,
    );
    if (
      (anchor?.id ?? null) !== current.expectedCurrentSetId ||
      (anchor?.currentRevision ?? null) !== current.expectedCurrentRevision
    )
      return reject("VERSION_CONFLICT");
    let basis: PreparedGenerationBasis;
    try {
      basis = await this.repository.loadBasis(
        tx,
        ctx,
        current.companyId,
        frozenSelection(current),
      );
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof NotFoundException
      )
        return reject("BASIS_UNAVAILABLE");
      throw error;
    }
    if (
      basis.inputMaterialDigest !== current.inputMaterialDigest ||
      canonicalDigest(basis.descriptors) !==
        canonicalDigest(current.basisDescriptors)
    )
      return reject("BASIS_CHANGED");
    if (
      !frameMatches(
        current,
        basis,
        prepareGenerationModel(basis, current.id, current.workspaceId),
      )
    )
      return reject("BASIS_CHANGED");
    const saved = await this.sets.persistInitialInTransaction(
      tx,
      ctx,
      current.companyId,
      generationOutputToDraft(
        output,
        current.basisDescriptors as unknown as GenerationBasisDescriptors,
      ),
      current.id,
    );
    return { phase: "PERSISTED", reasonCode: null, setId: saved.setId };
  }
  private async apply(
    ctx: RequestContext,
    row: MarketCandidateGeneration,
    output: GenerationOutput,
    result: { id: string; schema: string; digest: string },
  ) {
    for (let retry = 0; retry < 3; retry += 1) {
      try {
        return await this.repository.transaction(
          ctx.workspaceId,
          async (tx) => {
            const current = await this.repository.lockGeneration(tx, ctx, row, true);
            if (terminal(current)) return current;
            if (current.phase !== "RESULT_READY" || current.activeAttemptId !== row.activeAttemptId) unavailable();
            const decision = await this.decision(tx, ctx, current, output);
            return this.repository.consumeTerminal(tx, current, decision, result);
          },
        );
      } catch (error) {
        if (!isGenerationSourceLockUnavailable(error)) throw error;
      }
    }
    throw new ConflictException({
      error: {
        code: "VERSION_CONFLICT",
        message: "依据锁繁忙，保留原结果等待恢复",
      },
    });
  }
  /**
   * E-180：未审批事实时可预览市场候选假设版本。
   * 仅作实时假设预览：不写 market_candidate_generation、不写 market_candidate_set、不进入正式执行；
   * 正式 prepare/execute 仍强制要求已审批 APPROVED Claim。
   */
  async preview(
    ctx: RequestContext,
    companyId: string,
    rawSelection?: unknown,
  ): Promise<GenerationPreviewView> {
    const selection: GenerationPreviewInput = normalizeGenerationPreview(rawSelection);
    const { basis, approvedClaimsCount, unapprovedClaimsCount } =
      await this.repository.loadPreviewBasis(ctx, companyId, selection);
    const task = getTask("market.candidates.generate");
    if (!task) unavailable();
    assertGenerationInput(basis.inputMaterial, GENERATION_PREVIEW_INPUT_SCHEMA);
    assertModelOutputSchemaCompiles(GENERATION_OUTPUT_SCHEMA);
    const previewInput: GenerateStructuredInput = {
      task: task.id,
      model: task.model,
      prompt:
        PREFIX +
        PREVIEW_NOTE +
        generationCanonicalJson(basis.inputMaterial),
      system: SYSTEM,
      schema: GENERATION_OUTPUT_SCHEMA,
      maxTokens: task.maxOutputTokens,
      validateOutput: (value) => {
        validateGenerationOutput(value, basis.descriptors);
      },
    };
    const result = await executeStructuredTaskWithRuntime<GenerationOutput>(
      this.gateway,
      previewInput,
      { workspaceId: ctx.workspaceId, userId: ctx.userId },
      { contractVersion: GENERATION_CONTRACT_VERSION },
    );
    const output = validateGenerationOutput(result.data, basis.descriptors);
    return {
      preview: true,
      requiresApprovedClaimsForExecution: approvedClaimsCount === 0,
      companyId: basis.inputMaterial.company.id,
      inputMaterialDigest: basis.inputMaterialDigest,
      basisSummary: {
        offeringsCount: basis.inputMaterial.offerings.length,
        approvedClaimsCount,
        unapprovedClaimsCount,
      },
      draft: generationOutputToDraft(output, basis.descriptors),
    };
  }

  async recover(
    ctx: RequestContext,
    generationId: string,
  ): Promise<GenerationView> {
    const row = await this.repository.find(ctx, generationId);
    requester(ctx, row);
    return this.recoverRecord(ctx, row);
  }
  private async recoverRecord(
    ctx: RequestContext,
    row: MarketCandidateGeneration,
  ): Promise<GenerationView> {
    if (terminal(row)) return this.present(ctx, row);
    const attempt = await this.active(row);
    if (!attempt) return this.present(ctx, row);
    const snapshot = await this.inspect(row, attempt);
    if (snapshot.state === "IN_FLIGHT" || snapshot.state === "UNKNOWN") {
      return this.present(ctx, await this.progress(ctx, row, "RESULT_UNKNOWN", "RESULT_UNKNOWN"));
    }
    if (snapshot.state === "FAILED") {
      if (row.phase === "FAILED") return this.present(ctx, row);
      return this.present(ctx, await this.progress(ctx, row, "FAILED", "EXECUTION_REJECTED"));
    }
    if (snapshot.state !== "SUCCEEDED" || snapshot.resultSchema !== GENERATION_RESULT_SCHEMA ||
        !snapshot.resultDigest || !snapshot.resultJson) unavailable();
    const result = restoreModelResultFromReplay(GENERATION_RESULT_SCHEMA, snapshot.resultJson);
    const projection = projectModelResultForReplay(GENERATION_RESULT_SCHEMA, result);
    if (projection.digest !== snapshot.resultDigest) unavailable();
    const output = validateGenerationOutput(
      result.data,
      row.basisDescriptors as unknown as GenerationBasisDescriptors,
    );
    const ready = await this.progress(ctx, row, "RESULT_READY", "SAVE_PENDING");
    if (terminal(ready)) return this.present(ctx, ready);
    try {
      return this.present(ctx, await this.apply(ctx, ready, output, {
        id: snapshot.id,
        schema: GENERATION_RESULT_SCHEMA,
        digest: snapshot.resultDigest,
      }));
    } catch (error) {
      if (
        storageFailure(error) ||
        isGenerationSourceLockUnavailable(error) ||
        error instanceof ConflictException
      )
        return this.present(
          ctx,
          await this.progress(ctx, ready, "RESULT_READY", "SAVE_PENDING"),
        );
      throw error;
    }
  }
}
