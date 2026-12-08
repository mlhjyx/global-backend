import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient, Prisma } from '@prisma/client';
import {
  piiExtension,
  runWithWorkspacePiiContext,
} from '../compliance/pii-crypto.extension';
import { assertCandidateTenantAccess } from '../runtime/development-candidate';

export type DatabaseReadiness =
  | Readonly<{ status: 'ready' }>
  | Readonly<{
      status: 'not_ready';
      code: 'DATABASE_UNAVAILABLE' | 'DATABASE_PRINCIPAL_INVALID';
    }>;

export interface DatabasePrincipalEvidence {
  sessionUser: string;
  currentUser: string;
  rolSuper: boolean;
  rolBypassRls: boolean;
  rolCreateDb: boolean;
  rolCreateRole: boolean;
  rolReplication: boolean;
  rolInherit: boolean;
  memberships: string[];
}

export function isAuthorizedAppDatabasePrincipal(
  evidence: DatabasePrincipalEvidence | undefined,
): boolean {
  return Boolean(
    evidence &&
      evidence.sessionUser === 'app_user' &&
      evidence.currentUser === 'app_user' &&
      !evidence.rolSuper &&
      !evidence.rolBypassRls &&
      !evidence.rolCreateDb &&
      !evidence.rolCreateRole &&
      !evidence.rolReplication &&
      evidence.rolInherit &&
      Array.isArray(evidence.memberships) &&
      evidence.memberships.length === 0,
  );
}

const UNAVAILABLE_APP_DATABASE_URL =
  'postgresql://app_user@127.0.0.1:1/unavailable?connect_timeout=1';

/**
 * Connects as the non-superuser app_user (APP_DATABASE_URL) so RLS is enforced.
 * Domain services run their DB work inside withWorkspace() — never raw find
 * with a manual workspace filter — so tenant isolation is guaranteed by the DB.
 *
 * 收口⑥：构造时 `$extends` PII 透明加解密扩展（canonical_contact.full_name / contact_point.value
 * 密文落库、读时解密，含嵌套 include）。constructor **返回**扩展后的 client——`new PrismaService()`
 * 处处（DI / worker / verify）自动得加密版；withWorkspace 与生命周期由扩展 client 组件重挂
 * （$extends 会剥掉子类自定义方法）。下列方法体仅为调用方类型，运行时被扩展 client 同名实现遮蔽。
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({
      datasourceUrl:
        process.env.APP_DATABASE_URL?.trim() || UNAVAILABLE_APP_DATABASE_URL,
    });
    return this.$extends(piiExtension) as unknown as PrismaService;
  }

  async onModuleInit(): Promise<void> {
    await this.reconnect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /** Re-attempts the same app_user connection; failures stay bounded and fail closed. */
  async reconnect(): Promise<DatabaseReadiness> {
    try {
      await this.$connect();
      return { status: 'ready' };
    } catch {
      return { status: 'not_ready', code: 'DATABASE_UNAVAILABLE' };
    }
  }

  getReadiness(): DatabaseReadiness {
    return { status: 'not_ready', code: 'DATABASE_UNAVAILABLE' };
  }

  /** Run `fn` in a transaction scoped to one workspace (sets app.current_workspace_id). */
  async withWorkspace<T>(
    workspaceId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel },
  ): Promise<T> {
    assertCandidateTenantAccess(workspaceId);
    return this.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
      return runWithWorkspacePiiContext(workspaceId, async () => await fn(tx));
    }, options);
  }
}
