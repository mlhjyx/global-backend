import type { PrismaService } from '../prisma/prisma.service';
import type { ExecutionBroker } from '../tools/tool-contract';
import { avatarEnabled, maintenanceWorkspaces } from './policy';
import { processNextRefresh } from './refresh';
import { maintainAvatars, processNext } from './worker';

export function startAvatarProcessing(prisma: PrismaService, broker: ExecutionBroker) {
  const ids = maintenanceWorkspaces();
  if (!ids.length) return () => {};
  const cursors = new Map<string, string | undefined>();
  const controller = new AbortController();
  const { signal } = controller;
  let running = false;
  const sweep = async () => {
    if (running || signal.aborted) return;
    running = true;
    try {
      for (const workspaceId of ids) {
        if (signal.aborted) break;
        try {
          const { cursor } = await maintainAvatars(prisma, workspaceId, 25, cursors.get(workspaceId));
          cursors.set(workspaceId, cursor);
          if (signal.aborted || !avatarEnabled(workspaceId)) continue;
          await processNextRefresh(prisma, workspaceId, { broker, signal });
          for (let i = 0; i < 5 && !signal.aborted; i++) {
            if ((await processNext(prisma, workspaceId, undefined, broker, signal)) === 'IDLE') break;
          }
        } catch {
          console.warn('CONTACT_AVATAR_SWEEP_FAILED');
        }
      }
    } finally {
      running = false;
    }
  };
  void sweep();
  const interval = setInterval(() => void sweep(), 60_000);
  interval.unref();
  return () => {
    controller.abort();
    clearInterval(interval);
  };
}
