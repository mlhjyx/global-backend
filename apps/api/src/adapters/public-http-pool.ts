import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { Socket } from 'node:net';
import { TLSSocket, type SecureContext } from 'node:tls';
import { getPublicWebSecureContext } from './tls/public-web-tls-context';
import type { PinnedPublicUrl } from './url-guard';

/** Identity is minted by a server-side operation and never reconstructed from a URL or tenant ID. */
export class PublicHttpScope {
  private readonly policies = new Map<string, string>();

  constructor(readonly workspaceId: string, readonly purpose: string) {}

  observePolicy(domain: string, snapshot: string) {
    if (this.policies.has(domain) && this.policies.get(domain) !== snapshot) invalidateHttpScope(this);
    this.policies.set(domain, snapshot);
  }
}

interface Slot {
  scope: PublicHttpScope;
  origin: string;
  pins: string;
  secureContext?: SecureContext;
  agent: HttpAgent;
  busy: boolean;
  retired: boolean;
  idle?: NodeJS.Timeout;
}

const slots = new Set<Slot>();
const safeHeaders = new Set(['user-agent', 'accept', 'accept-language', 'accept-encoding', 'if-none-match', 'if-modified-since']);

export function poolableHeaders(headers: Record<string, string> = {}): boolean {
  return Object.keys(headers).every(h => safeHeaders.has(h.toLowerCase()));
}

function retire(slot: Slot) {
  slot.retired = true;
  if (slot.busy) return;
  clearTimeout(slot.idle);
  slot.agent.destroy();
  slots.delete(slot);
}

export function invalidateHttpScope(scope?: PublicHttpScope, origin?: string) {
  if (scope) for (const slot of slots) {
    if (slot.scope === scope && (!origin || slot.origin === origin)) retire(slot);
  }
}

/** Retires and destroys all pooled keep-alive HTTP/HTTPS agents during process shutdown. */
export function destroyAllPublicHttpPools(): void {
  for (const slot of [...slots]) {
    retire(slot);
  }
}

function samePeer(socket: Socket, target: PinnedPublicUrl): boolean {
  if (target.url.protocol === 'https:' && (!(socket instanceof TLSSocket) || !socket.authorized)) return false;
  return !socket.destroyed && target.addresses.some(({ address, family }) =>
    address === socket.remoteAddress && socket.remoteFamily === (family === 4 ? 'IPv4' : 'IPv6'));
}

/** Exclusive lease. Node never queues another request on the agent or assigns an unchecked free socket. */
export function leasePublicHttpAgent(
  scope: PublicHttpScope | undefined,
  target: PinnedPublicUrl,
  method: string,
  headers: Record<string, string>,
  secureContext?: SecureContext,
) {
  if (!scope || process.env.PUBLIC_HTTP_KEEPALIVE === '0' || method === 'POST' ||
      !poolableHeaders(headers)) return;
  const origin = target.url.origin;
  const pins = JSON.stringify(target.addresses.map(a => [a.family, a.address]).sort());
  const effectiveSecureContext =
    target.url.protocol === 'https:' ? (secureContext ?? getPublicWebSecureContext()) : undefined;
  let chosen: Slot | undefined;
  for (const slot of slots) {
    if (slot.scope !== scope || slot.origin !== origin) continue;
    if (slot.pins !== pins || slot.secureContext !== effectiveSecureContext) { retire(slot); continue; }
    if (slot.busy || slot.retired) continue;
    const sockets = Object.values(slot.agent.freeSockets).flat();
    if (sockets.length !== 1 || !sockets[0] || !samePeer(sockets[0], target)) retire(slot);
    else chosen ??= slot;
  }
  if (!chosen) {
    if (slots.size >= 32 || [...slots].filter(s => s.origin === origin).length >= 2) return;
    const options = { keepAlive: true, maxSockets: 1, maxFreeSockets: 1 };
    chosen = {
      scope,
      origin,
      pins,
      secureContext: effectiveSecureContext,
      busy: false,
      retired: false,
      agent:
        target.url.protocol === 'https:'
          ? new HttpsAgent({
              ...options,
              maxCachedSessions: 0,
              secureContext: effectiveSecureContext,
            })
          : new HttpAgent(options),
    };
    slots.add(chosen);
  }
  const slot = chosen;
  clearTimeout(slot.idle);
  slot.busy = true;
  return {
    agent: slot.agent,
    release(success: boolean) {
      slot.busy = false;
      if (!success || slot.retired) retire(slot);
      else slot.idle = setTimeout(() => retire(slot), 5_000).unref();
    },
  };
}
