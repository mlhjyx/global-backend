import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

/** Only the pre-dispatch database check can be replayed. Never retry an external call. */
export async function checkL1Policy(
  prisma: Pick<PrismaService, 'withWorkspace'>,
  workspaceId: string,
  signal: AbortSignal,
  check: (tx: Prisma.TransactionClient) => Promise<boolean>,
): Promise<boolean> {
  signal.throwIfAborted();
  let expiredDuringCheck = false;
  const allowed = await prisma.withWorkspace(workspaceId, async tx => {
    try {
      return await check(tx);
    } catch (error) {
      expiredDuringCheck = error instanceof Error && 'code' in error && error.code === 'P2028';
      throw error;
    }
  }).catch((error: unknown) => {
    signal.throwIfAborted();
    // An expired Prisma transaction has no decision. Reacquire the lock and read
    // current policy once. A denial, another failure or cancellation stays final.
    if (!expiredDuringCheck) throw error;
    return prisma.withWorkspace(workspaceId, check);
  });
  signal.throwIfAborted();
  return allowed;
}
