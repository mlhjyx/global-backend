import { HttpException } from '@nestjs/common';
import { createHmac, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export type Identity = { workspaceId: string; userId: string };
export const HOUR = 3600000;
export const TIMEOUT = 25000;

export const OPS_ENGINE_WORKSPACE = '00000000-0000-4000-8000-000000000000';

export function fail(status: number, code: string, retryAfterSeconds?: number): never {
  throw new HttpException(
    typeof retryAfterSeconds === 'number' && Number.isInteger(retryAfterSeconds) && retryAfterSeconds > 0
      ? { code, message: code, retryAfterSeconds }
      : { code, message: code },
    status,
  );
}

export function workspaces() {
  if (process.env.NODE_ENV !== 'test' || process.env.COMMUNICATION_MODE !== 'stub') return [];
  return (process.env.COMMUNICATION_AI_WORKSPACES ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter((x) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x) && x !== OPS_ENGINE_WORKSPACE);
}

export function receiptKey(identity: Identity) {
  if (!identity || !workspaces().includes(identity.workspaceId) || typeof identity.userId !== 'string' || !identity.userId.trim()) {
    fail(404, 'NOT_FOUND');
  }
  const raw = process.env.COMMUNICATION_RECEIPT_KEY_HEX ?? '';
  if (!/^[a-f0-9]{64}$/i.test(raw)) fail(503, 'TASK_UNAVAILABLE');
  return Buffer.from(raw, 'hex');
}

export function fingerprint(key: Buffer, value: unknown) {
  const canonical = JSON.stringify(value, (_, v: unknown) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
  return createHmac('sha256', key)
    .update('communication/request/1:')
    .update(canonical)
    .digest('hex');
}

function resultKey(key: Buffer) {
  return createHmac('sha256', key).update('communication/result/1').digest();
}

export function seal(key: Buffer, hmac: string, result: unknown) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', resultKey(key), iv);
  cipher.setAAD(Buffer.from(hmac));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(result)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
}

export function openResult(key: Buffer, hmac: string, value: string): unknown {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < 28) throw new Error('CORRUPT');
  const cipher = createDecipheriv('aes-256-gcm', resultKey(key), bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(hmac));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'),
  );
}
