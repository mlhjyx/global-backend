import { SetMetadata } from '@nestjs/common';
import { isUUID } from 'class-validator';

export const IMAGE_CONTACT_REVIEW_ROUTE = Symbol('IMAGE_CONTACT_REVIEW_ROUTE');
export const AllowImageContactReview = () => SetMetadata(IMAGE_CONTACT_REVIEW_ROUTE, true);

export const REVIEW_KINDS = ['company', 'personal', 'published'] as const;
export const REVIEW_BASES = ['official_image', 'independent_source', 'direct_confirmation', 'incorrect_reading', 'no_longer_valid'] as const;

export interface ImageReviewInput {
  targetId: string;
  kind: typeof REVIEW_KINDS[number];
  decision: 'VALID' | 'INVALID';
  expectedStatus: 'PENDING' | 'VALID';
  basis: typeof REVIEW_BASES[number];
}

export interface AssignedImageReview extends ImageReviewInput {
  ownerUserId: string;
  leadId: string;
}

export function isImageReviewInput(value: unknown): value is ImageReviewInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as ImageReviewInput;
  return isUUID(row.targetId) && REVIEW_KINDS.includes(row.kind) && REVIEW_BASES.includes(row.basis) &&
    (row.expectedStatus === 'PENDING' || row.expectedStatus === 'VALID') &&
    (row.decision === 'INVALID' || (row.decision === 'VALID' && row.kind !== 'published' &&
      row.expectedStatus === 'PENDING' && row.basis !== 'incorrect_reading' && row.basis !== 'no_longer_valid'));
}

/** The SaaS issuer checks the current assignment before signing this one operation. */
export function parseAssignedImageReview(value: unknown, subject: string): AssignedImageReview {
  const grant = value as AssignedImageReview;
  if (!isImageReviewInput(value) || Object.keys(value).length !== 7 ||
      !isUUID(grant.leadId) || !isUUID(subject) || grant.ownerUserId !== subject) {
    throw new Error('INVALID_ASSIGNED_IMAGE_REVIEW');
  }
  return Object.freeze({ ...grant });
}
