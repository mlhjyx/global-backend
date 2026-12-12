import { createHash } from 'node:crypto';

// Encode hexadecimal digits as letters so contact filters cannot mistake a digest for a phone.
function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
    .replace(/[0-9]/gu, digit => String.fromCharCode(103 + Number(digit)));
}

function binding(source: string, domain: string | undefined, observation: string): string {
  return digest([source, domain ?? '', observation].join('|'));
}

// A listing observation and a legal entity have different lifetimes. Card keys never leave
// the collector in clear text. Do not include fetch time, mutable descriptions or contacts.
export function directoryMemberId(source: string, domain: string | undefined, fields: readonly unknown[]): string {
  const observation = digest(JSON.stringify(fields));
  return `directory.member:${observation}:${binding(source, domain, observation)}`;
}

export function matchesDirectoryMemberId(value: unknown, source: unknown, domain: unknown): boolean {
  if (typeof value !== 'string' || typeof source !== 'string' ||
      (domain !== undefined && typeof domain !== 'string')) return false;
  const match = /^directory\.member:([a-p]{64}):([a-p]{64})$/u.exec(value);
  return !!match && match[2] === binding(source, domain, match[1]!);
}
