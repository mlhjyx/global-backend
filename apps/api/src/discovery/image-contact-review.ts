import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isImageReviewInput, type ImageReviewInput } from '../auth/image-contact-review';
import type { RequestContext } from '../auth/request-context';
import { isPendingImageContact } from './contact-image-ocr/config';
import { buildVerificationRequestHash, recordContactPointVerificationEvent } from './contact-point-verification-event';
import { transitionVerificationState, verifiedAtStateColumns, type EmailVerificationState } from './contact-point-verification-state';
import { setEmailPointState } from './contact-point-writer';
import { lockWorkspaceSuppressionPolicy } from './suppression-policy-lock';

function authorizeImageReview(ctx: RequestContext, leadId: string, body: unknown): ImageReviewInput {
  if (!isImageReviewInput(body) || Object.keys(body).length !== 5) {
    throw new BadRequestException({ error: { code: 'IMAGE_REVIEW_INVALID', message: 'invalid review input' } });
  }
  const grant = ctx.imageContactReview;
  const admin = ctx.roles[0] === 'saas-admin' && !grant;
  const assigned = ctx.roles[0] === 'saas-member' && grant &&
    grant.ownerUserId === ctx.userId && grant.leadId === leadId &&
    grant.targetId === body.targetId && grant.kind === body.kind && grant.decision === body.decision &&
    grant.expectedStatus === body.expectedStatus && grant.basis === body.basis;
  if (!ctx.userId || ctx.roles.length !== 1 || !ctx.scopes?.includes('acquisition:write') || (!admin && !assigned)) {
    throw new ForbiddenException({ error: { code: 'IMAGE_REVIEW_FORBIDDEN', message: 'assigned reviewer required' } });
  }
  return body;
}

function missing(): never {
  throw new NotFoundException({ error: { code: 'IMAGE_CONTACT_NOT_FOUND', message: 'image contact not found' } });
}

function conflict(): never {
  throw new ConflictException({ error: { code: 'IMAGE_REVIEW_CONFLICT', message: 'contact changed, refresh before reviewing' } });
}

function shouldApply(input: ImageReviewInput, status: string, pending: boolean): boolean {
  if (status === input.decision) return false;
  if (status === 'INVALID' || status === 'BLOCKED' || (pending ? 'PENDING' : status) !== input.expectedStatus) conflict();
  return true;
}

/** No caller-provided actor, company, channel value or owner is accepted. */
export async function reviewImageContact(tx: Prisma.TransactionClient, ctx: RequestContext, leadId: string, body: unknown) {
  const input = authorizeImageReview(ctx, leadId, body);
  const { targetId, kind, decision, basis } = input;
  const { workspaceId, userId } = ctx;
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  const [company] = await tx.$queryRaw<{ id: string }[]>`
    SELECT c.id FROM canonical_company c JOIN lead l ON l.canonical_company_id = c.id AND l.workspace_id = c.workspace_id
    WHERE l.id = ${leadId}::uuid AND c.workspace_id = ${workspaceId}::uuid FOR UPDATE OF c, l`;
  if (!company) missing();
  const companyId = company.id;
  const unchanged = { status: decision, changed: false };
  const now = new Date();
  if (kind === 'personal') {
    const [point] = await tx.$queryRaw<{
      status: string; verificationState: EmailVerificationState; validSince: Date | null; lastVerificationEventId: string | null;
    }[]>`
      SELECT p.status, p.verification_state AS "verificationState", p.valid_since AS "validSince",
             p.last_verification_event_id AS "lastVerificationEventId"
      FROM contact_point p JOIN canonical_contact c ON c.id = p.contact_id AND c.workspace_id = p.workspace_id
      WHERE p.workspace_id = ${workspaceId}::uuid AND c.company_id = ${companyId}::uuid
        AND p.id = ${targetId}::uuid AND p.type = 'email' AND p.page_location = 'image_ocr'
      FOR UPDATE OF c, p`;
    if (!point) missing();
    if (point.verificationState === 'INVALID' && decision === 'VALID') conflict();
    if (!shouldApply(input, point.status, isPendingImageContact({ ...point, pageLocation: 'image_ocr' }))) return unchanged;
    const verdict = decision === 'VALID' ? 'valid' : 'invalid';
    const columns = verifiedAtStateColumns(transitionVerificationState(
      { state: point.verificationState, validSince: point.validSince }, { verdict }, now,
    ));
    const event = await recordContactPointVerificationEvent(tx, {
      workspaceId, contactPointId: targetId, providerKey: 'operator', method: 'operator', actorId: userId,
      verdict, detail: basis, createdAt: now, score: columns.confidence,
      requestHash: buildVerificationRequestHash(targetId, 'operator',
        JSON.stringify([leadId, userId, decision, basis, point.lastVerificationEventId])),
    });
    if (!event.id || event.duplicate) conflict();
    await setEmailPointState(tx, {
      ...columns, state: columns.verificationState, pointId: targetId, lastVerificationEventId: event.id,
      verificationProvider: 'operator', verificationMethod: 'operator', catchAll: null, catchAllClass: null,
    });
  } else if (kind === 'company') {
    const where = { id: targetId, workspaceId, companyId, acquisitionMethod: 'image_ocr_verified',
      channel: { in: ['email', 'phone'] } };
    const channel = await tx.companyContactChannel.findFirst({ where, select: { status: true } });
    if (!channel) missing();
    if (!shouldApply(input, channel.status, isPendingImageContact({ status: channel.status, review: 'PENDING' }))) return unchanged;
    const result = await tx.companyContactChannel.updateMany({
      where: { ...where, status: channel.status },
      data: { status: decision, updatedBy: userId, verificationMethod: 'operator' },
    });
    if (result.count !== 1) conflict();
  } else {
    // Confirmation uses claimPublishedNumber, which also verifies the person and ownership.
    const where = { id: targetId, workspaceId, companyId, pageLocation: 'image_ocr',
      attributionMethod: 'image_ocr_verified', channel: 'phone', contactId: null };
    const number = await tx.companyContactNumber.findFirst({ where, select: { lifecycleStatus: true } });
    if (!number) missing();
    if (number.lifecycleStatus === 'INVALID') return unchanged;
    if (number.lifecycleStatus !== 'ACTIVE' || input.expectedStatus !== 'PENDING' || decision !== 'INVALID') conflict();
    const result = await tx.companyContactNumber.updateMany({
      where: { ...where, lifecycleStatus: 'ACTIVE' }, data: { lifecycleStatus: 'INVALID', updatedBy: userId },
    });
    if (result.count !== 1) conflict();
  }
  await tx.fieldEvidence.create({
    data: {
      workspaceId, entityType: 'company', entityId: companyId, field: 'image_contact.manual_review',
      providerKey: 'operator', license: 'byo', dataClass: 'red', allowedActions: ['display'], fetchedAt: now,
      value: { leadId, kind, targetId, decision, basis, actorId: userId, previous: input.expectedStatus },
    },
  });
  return { status: decision, changed: true };
}
