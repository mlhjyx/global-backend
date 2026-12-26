import { HttpException, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addAbortSignal, type Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { employeeLeadDigest } from '../auth/employee-lead-read';
import { assertResourceDeadline, resourceError } from '../auth/employee-resource-read';
import type { RequestContext } from '../auth/request-context';
import { RuntimeReadinessService } from '../health/runtime-readiness.service';
import { requestEmployeeResourceAuthority, type ResourceAuthority } from '../platform-authority/employee-resource-authority';
import { PrismaService } from '../prisma/prisma.service';
import { RuntimeAdmissionService } from '../runtime/runtime-admission';
import { SellerDocumentsService } from '../seller-knowledge/seller-documents.service';
import { readEmployeeDocument, readEmployeeDocumentEvidence, readEmployeePageImageDigest } from './document-evidence';
import { loadEmployeeRunResult } from './run-results';

type FileSource = { stream: Readable; mime: string; contentLength?: number };
type ExpectedFile = { digest: string; mime: string; size: number | null };
const notFound = () => resourceError('EMPLOYEE_RESOURCE_NOT_FOUND');
const unavailable = () => resourceError('EMPLOYEE_RESOURCE_UNAVAILABLE');

// Verify the actual object before releasing its first byte. The key for a
// rendered page does not contain the parse revision. The file is unlinked
// before any content is written, bounded in size and closed on every failure.
export async function verifiedResourceFile(source: FileSource, expected: ExpectedFile, deadline: number) {
  let file: FileHandle | undefined;
  try {
    const maximum = expected.size ?? 1024 * 1024;
    if (source.mime !== expected.mime || !(deadline > Date.now()) ||
        (source.contentLength !== undefined && (!Number.isSafeInteger(source.contentLength) ||
          source.contentLength < 1 || source.contentLength > maximum))) return unavailable();
    const path = join(tmpdir(), 'employee-read-' + randomUUID());
    file = await open(path, 'wx+', 0o600);
    await unlink(path);
    const digest = createHash('sha256');
    let size = 0;
    for await (const chunk of addAbortSignal(AbortSignal.timeout(Math.max(1, deadline - Date.now())), source.stream)) {
      if (!(chunk instanceof Uint8Array) || Date.now() >= deadline || (size += chunk.byteLength) > maximum)
        return unavailable();
      digest.update(chunk);
      await file.writeFile(chunk);
    }
    if (!size || (expected.size !== null && size !== expected.size) ||
        (source.contentLength !== undefined && source.contentLength !== size) ||
        digest.digest('hex') !== expected.digest || Date.now() >= deadline) return unavailable();
    const result = { file, size };
    file = undefined;
    return result;
  } finally {
    source.stream.destroy();
    await file?.close();
  }
}

function metadata(ctx: RequestContext, authority: ResourceAuthority) {
  const { requestId, authorityRef, grantId, scopeVersion, requestDigest } = authority.read.claim;
  return { requestId, authorityRef, grantId, scopeVersion, requestDigest, workspaceId: ctx.workspaceId,
    validUntil: new Date(authority.deadline).toISOString() };
}
function hideFailure(error: unknown): never {
  if (error instanceof HttpException) {
    const code = (error.getResponse() as { error?: { code?: string } }).error?.code;
    if (error.getStatus() === 404) return notFound();
    if (code && ['TOKEN_INVALID','TOKEN_SCOPE_INVALID','EMPLOYEE_RESOURCE_DENIED','RESOURCE_CHANGED',
      'EMPLOYEE_RESOURCE_MISMATCH','EMPLOYEE_RESOURCE_UNAVAILABLE'].includes(code)) throw error;
  }
  return unavailable();
}

@Injectable()
export class EmployeeResourceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly admission: RuntimeAdmissionService,
    private readonly readiness: RuntimeReadinessService,
    private readonly documents: SellerDocumentsService,
  ) {}

  private check(authority?: ResourceAuthority) {
    const report = this.readiness.current();
    const required = ['database', 'migration', 'api_runtime', 'auth_jwks', 'admission'] as const;
    if (this.admission.current()?.admitted !== true || (report?.status !== 'ready' && report?.status !== 'not_ready') ||
        !required.every(key => report.components?.[key]?.status === 'ok')) unavailable();
    if (authority) assertResourceDeadline(authority.read, authority.deadline);
  }

  private async snapshot(workspaceId: string, auth: ResourceAuthority) {
    this.check(auth);
    const result = await this.prisma.withWorkspace(workspaceId, async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      if (auth.kind === 'run') {
        const run = await loadEmployeeRunResult(tx, workspaceId, auth.target, auth.rows);
        if (!run) return notFound();
        return { version: run.version, data: { state: run.state, visibleCount: run.visibleCount } };
      }
      const { target, read, purpose } = auth;
      const current = await readEmployeeDocument(tx, workspaceId, target.companyId, target, read.page);
      if (!current) return notFound();
      if (read.claim.action === 'document.ai') {
        if (!read.query) return notFound();
        const eligible = await readEmployeeDocumentEvidence(tx, workspaceId, target.companyId, target, purpose, read.query);
        if ('claimId' in read.query && eligible.length !== 1) return notFound();
        const items = eligible.map(({ claimId, claimVersion, evidenceId, statement, quote }) =>
          ({ claimId, claimVersion, evidenceId, statement, quote }));
        return { version: employeeLeadDigest(eligible), data: { items } };
      }
      const { documentId, parseRevision, kind, mimeType, sizeBytes } = current;
      const data = { documentId, parseRevision, kind, mimeType, sizeBytes };
      if (read.claim.action === 'document.read') return { version: current.contentHash, data };
      if (read.claim.action !== 'document.download') return notFound();
      const digest = read.page === undefined ? current.contentHash
        : await readEmployeePageImageDigest(tx, workspaceId, target.companyId, target, read.page);
      if (!digest) return notFound();
      const file: ExpectedFile = { digest, mime: read.page === undefined ? mimeType : 'image/jpeg',
        size: read.page === undefined ? sizeBytes : null };
      return { version: current.contentHash, data, file };
    }, { isolationLevel: 'RepeatableRead' });
    this.check(auth);
    return result;
  }

  async read(ctx: RequestContext) {
    try {
      this.check();
      const auth = await requestEmployeeResourceAuthority(ctx);
      if (auth.read.claim.action === 'document.download') return notFound();
      const first = await this.snapshot(ctx.workspaceId, auth);
      const last = await this.snapshot(ctx.workspaceId, auth);
      if (!isDeepStrictEqual(first, last)) resourceError('RESOURCE_CHANGED');
      this.check(auth);
      return { data: last.data, meta: metadata(ctx, auth) };
    } catch (error) {
      return hideFailure(error);
    }
  }

  async download(ctx: RequestContext) {
    let file: FileHandle | undefined;
    try {
      this.check();
      const auth = await requestEmployeeResourceAuthority(ctx);
      if (auth.kind !== 'document' || auth.read.claim.action !== 'document.download') return notFound();
      const { target, read, deadline } = auth;
      const first = await this.snapshot(ctx.workspaceId, auth);
      if (!first.file) return notFound();
      const source = read.page === undefined
        ? await this.documents.openContentStream(ctx, target.documentId)
        : await this.documents.openPageImageStream(ctx, target.documentId, read.page);
      const verified = await verifiedResourceFile(source, first.file, deadline);
      file = verified.file;
      // No resource transaction or lock spans storage, mTLS or streaming.
      const current = await requestEmployeeResourceAuthority(ctx);
      const last = await this.snapshot(ctx.workspaceId, current);
      if (!isDeepStrictEqual(first, last)) resourceError('RESOURCE_CHANGED');
      this.check(auth);
      const expires = Math.min(deadline, current.deadline);
      const meta = metadata(ctx, { ...auth, deadline: expires });
      const proof = employeeLeadDigest([meta.requestId, meta.authorityRef, meta.scopeVersion, meta.requestDigest,
        meta.grantId, meta.workspaceId, meta.validUntil, first.file.digest, first.file.mime, verified.size]);
      const stream = file.createReadStream({ start: 0, autoClose: true,
        signal: AbortSignal.timeout(Math.max(1, expires - Date.now())) });
      file = undefined;
      return { stream, size: verified.size, mime: first.file.mime, digest: first.file.digest,
        validUntil: meta.validUntil, proof };
    } catch (error) {
      return hideFailure(error);
    } finally {
      await file?.close();
    }
  }
}
