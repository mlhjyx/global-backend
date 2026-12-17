import type { CommunicationRequest } from '@global/contracts';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { fail, type Identity, OPS_ENGINE_WORKSPACE, TIMEOUT, workspaces } from './communication-policy';

type Tx = Prisma.TransactionClient;
const MODEL = 'communication-stub-v1';

function gate({ workspaceId, userId }: Identity) {
  if (process.env.COMMUNICATION_BILLING_LAB !== '1' || !workspaces().includes(workspaceId) || !userId?.trim())
    fail(503, 'TASK_UNAVAILABLE');
}

async function verify(tx: Tx, id: Identity) {
  const [scope] = await tx.$queryRaw<{ ok: boolean }[]>`
 SELECT current_database() ~ '^engine_[0-9]+_scratch$'
   AND current_user='app_user' AND session_user='app_user'
   AND inet_server_addr() IS NULL AND current_setting('listen_addresses')=''
   AND NOT rolsuper AND NOT rolbypassrls
   AND current_setting('app.current_workspace_id',true)=${id.workspaceId} AS ok
 FROM pg_roles WHERE rolname=current_user`;
  if (!scope?.ok) fail(503, 'TASK_UNAVAILABLE');
}

export class CommunicationBilling {
  constructor(private readonly db: PrismaService) {}

  // Reconciliation is authorized by a committed, tenant-bound single-use permit.
  // It can never create a new charge, admit new work, or expose message contents.
  private settlementGate(id: Identity) {
    if (process.env.NODE_ENV !== 'test' || process.env.COMMUNICATION_MODE !== 'stub' ||
        id.workspaceId === OPS_ENGINE_WORKSPACE || !id.userId?.trim() ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id.workspaceId)) fail(503, 'TASK_UNAVAILABLE');
  }

  // Caller holds the receipt admission lock in this transaction.
  async reserve(
    tx: Tx,
    id: Identity,
    req: CommunicationRequest,
    requestHmac: string,
    model: string,
  ): Promise<void> {
    gate(id);
    if (model !== MODEL) fail(503, 'TASK_UNAVAILABLE');
    await verify(tx, id);
    const [policy] = await tx.$queryRaw<{ cap: bigint; daily: bigint }[]>`
 SELECT p.cap_micros AS cap,b.daily_micros AS daily FROM communication_lab_policy p
 JOIN communication_lab_budget b USING(workspace_id)
 WHERE p.workspace_id=${id.workspaceId}::uuid AND p.task=${req.task} AND p.task_version=${req.taskVersion}
 AND p.enabled AND b.enabled AND p.paused IS NULL FOR UPDATE OF p`;
    if (!policy) fail(503, 'TASK_UNAVAILABLE');
    const inserted = await tx.$executeRaw`
 WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS ts)
 INSERT INTO communication_lab_charge(workspace_id,request_id,user_id,task,task_version,request_hmac,model,reserved_at,reserved_micros)
 SELECT ${id.workspaceId}::uuid,${req.requestId}::uuid,${id.userId},${req.task},${req.taskVersion},${requestHmac},${model},ts,${policy.cap}
 FROM stamp WHERE ${policy.cap}::numeric + (
 SELECT coalesce(sum(coalesce(cost_micros,exposure_micros,reserved_micros)),0) FROM communication_lab_charge
 WHERE workspace_id=${id.workspaceId}::uuid AND day=(stamp.ts AT TIME ZONE 'UTC')::date AND released_at IS NULL
 ) <= ${policy.daily} ON CONFLICT DO NOTHING`;
    if (inserted !== 1) fail(429, 'LIMIT_REACHED');
  }

  // The caller just closed this receipt under the same workspace lock as admission and permits.
  // Revocation can close an existing hold even after the workspace leaves the allowlist.
  async releaseRevoked(tx: Tx, id: Identity, req: CommunicationRequest, requestHmac: string, model: string) {
    this.settlementGate(id);
    await verify(tx, id);
    await tx.$executeRaw`
 UPDATE communication_lab_charge c SET released_at=clock_timestamp()
 FROM communication_receipt r
 WHERE c.workspace_id=${id.workspaceId}::uuid AND c.request_id=${req.requestId}::uuid
 AND c.user_id=${id.userId} AND c.task=${req.task} AND c.task_version=${req.taskVersion}
 AND c.request_hmac=${requestHmac} AND c.model=${model} AND c.upstream='global-new-api/stub'
 AND c.wire_at IS NULL AND c.released_at IS NULL AND c.cost_micros IS NULL
 AND c.exposure_micros IS NULL AND c.incident IS NULL
 AND r.workspace_id=c.workspace_id AND r.request_id=c.request_id AND r.status='OUTCOME_UNKNOWN'
 AND r.request_hmac=c.request_hmac AND r.user_id=c.user_id AND r.task=c.task AND r.task_version=c.task_version`;
  }

  private async locked<T>(id: Identity, fn: (tx: Tx) => Promise<T>, settling = false, authorize?: () => void) {
    const check = () => {
      authorize?.();
      return settling ? this.settlementGate(id) : gate(id);
    };
    check();
    return this.db.withWorkspace(id.workspaceId, async (tx) => {
      await verify(tx, id);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id.workspaceId}::text,12171300))`;
      check();
      return fn(tx);
    });
  }

  async beforeModelWire(
    id: Identity,
    req: CommunicationRequest,
    requestHmac: string,
    model: string,
    authorize?: () => void,
  ): Promise<void> {
    await this.locked(id, async (tx) => {
      if (model !== MODEL) fail(503, 'TASK_UNAVAILABLE');
      const count = await tx.$executeRaw`
 UPDATE communication_lab_charge c SET wire_at=clock_timestamp()
 FROM communication_lab_policy p JOIN communication_lab_budget b USING(workspace_id), communication_receipt r
 WHERE c.workspace_id=${id.workspaceId}::uuid AND c.request_id=${req.requestId}::uuid
 AND c.task=${req.task} AND c.task_version=${req.taskVersion} AND c.request_hmac=${requestHmac}
 AND c.user_id=${id.userId} AND c.upstream='global-new-api/stub' AND c.model=${model}
 AND c.wire_at IS NULL AND c.released_at IS NULL
 AND r.workspace_id=c.workspace_id AND r.request_id=c.request_id AND r.status='running'
 AND r.request_hmac=c.request_hmac AND r.user_id=c.user_id AND r.task=c.task AND r.task_version=c.task_version
 AND least(r.created_at,c.reserved_at)>clock_timestamp()-${TIMEOUT}::int*interval '1 millisecond'
 AND p.workspace_id=c.workspace_id AND p.task=c.task AND p.task_version=c.task_version
 AND p.enabled AND b.enabled AND p.paused IS NULL AND p.cap_micros=c.reserved_micros
 AND (SELECT sum(coalesce(cost_micros,exposure_micros,reserved_micros)) FROM communication_lab_charge a
 WHERE a.workspace_id=c.workspace_id AND a.day=c.day AND a.released_at IS NULL)<=b.daily_micros`;
      if (count !== 1) fail(409, 'OUTCOME_UNKNOWN');
      authorize?.();
    }, false, authorize);
  }

  async settle(
    id: Identity,
    req: CommunicationRequest,
    requestHmac: string,
    usage: { model: string; costMicros: number } | null,
  ): Promise<void> {
    const incident = await this.locked(id, async (tx) => {
      const [row] = await tx.$queryRaw<
        {
          reserved_micros: bigint;
          cost_micros: bigint | null;
          incident: string | null;
        }[]
      >`
 SELECT reserved_micros,cost_micros,incident FROM communication_lab_charge
 WHERE workspace_id=${id.workspaceId}::uuid AND request_id=${req.requestId}::uuid
 AND user_id=${id.userId} AND request_hmac=${requestHmac} AND task=${req.task}
 AND task_version=${req.taskVersion} AND wire_at IS NOT NULL FOR UPDATE`;
      if (!row) fail(409, 'OUTCOME_UNKNOWN');
      if (!usage) return row.incident;
      const mismatch = usage.model !== MODEL;
      const cost =
        Number.isSafeInteger(usage.costMicros) && usage.costMicros >= 0 ? BigInt(usage.costMicros) : null;
      const over = typeof usage.costMicros === 'number' && usage.costMicros > Number(row.reserved_micros);
      const reason = mismatch ? 'MODEL_MISMATCH' : over ? 'OVER_CAP' : null;
      if (row.incident) return row.incident;
      if (row.cost_micros !== null) {
        if (mismatch || row.cost_micros !== cost) fail(409, 'REQUEST_CHANGED');
        return null;
      }
      // Never turn an invalid amount or a wrong-model receipt into a trusted cost.
      // Bound untrusted overages conservatively, independently of settled charges.
      const exposure = over && (mismatch || cost === null)
        ? BigInt(Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(usage.costMicros))) : null;
      if (reason) {
        await tx.$executeRaw`UPDATE communication_lab_policy SET paused=coalesce(paused,${reason})
 WHERE workspace_id=${id.workspaceId}::uuid AND task=${req.task} AND task_version=${req.taskVersion}`;
      }
      // Unknown usage keeps the hold. A later trusted receipt can reconcile a non-incident hold even after suspension.
      await tx.$executeRaw`UPDATE communication_lab_charge
 SET cost_micros=coalesce(cost_micros,${mismatch ? null : cost}::bigint), incident=coalesce(incident,${reason}::text),
     exposure_micros=coalesce(exposure_micros,${exposure}::bigint)
 WHERE workspace_id=${id.workspaceId}::uuid AND request_id=${req.requestId}::uuid`;
      return reason ?? row.incident;
    }, true);
    // Throw outside the transaction so a rejected result cannot roll back the pause.
    if (incident) fail(503, 'TASK_UNAVAILABLE');
  }
}
