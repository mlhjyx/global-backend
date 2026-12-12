import { createHash, timingSafeEqual } from 'node:crypto';
import {
  Body, Controller, ForbiddenException, Headers, HttpCode, NotFoundException,
  Param, ParseUUIDPipe, Post, ServiceUnavailableException,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayNotEmpty, ArrayUnique, IsArray, IsIn, IsObject, IsUUID } from 'class-validator';
import { ApiEnvelope } from '../common/api-envelope.decorator';
import { envelope } from '../common/envelope';
import { candidateWorkspaceAllowed } from '../runtime/development-candidate';
import { canonicalJsonHash } from './content-evidence-grounding';
import { ContentEvidenceService } from './content-evidence.service';
import { type ContentEvidencePurpose } from './dto/content-evidence.dto';

class VersionCheck {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiProperty({ type: [String], maxItems: 20 })
  @IsArray() @ArrayUnique() @ArrayMaxSize(20) @IsUUID('all', { each: true })
  offeringIds!: string[];

  @ApiProperty({ enum: ['email', 'whatsapp', 'social'] })
  @IsIn(['email', 'whatsapp', 'social'])
  purpose!: ContentEvidencePurpose;

  @ApiProperty({ type: [String], minItems: 1, maxItems: 100 })
  @IsArray() @ArrayNotEmpty() @ArrayUnique() @ArrayMaxSize(100) @IsUUID('all', { each: true })
  evidenceIds!: string[];

  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } })
  @IsObject()
  versions!: Record<string, string>;

  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } })
  @IsObject()
  fingerprints!: Record<string, string>;
}

function authenticate(value: unknown) {
  const expected = process.env.CONTENT_EVIDENCE_SERVICE_TOKEN?.trim();
  if (!expected || expected.length < 32) throw new ServiceUnavailableException('CONTENT_REVIEW_UNAVAILABLE');
  const digest = (s: string) => createHash('sha256').update(s).digest();
  if (typeof value !== 'string' || !timingSafeEqual(digest(value), digest(expected))) {
    throw new ForbiddenException('CONTENT_REVIEW_FORBIDDEN');
  }
}

/** A queue consumer cannot read claims, impersonate a user, or change the inputs of an approval. */
@ApiTags('Companies')
@Controller('companies')
export class ContentCurrentController {
  constructor(private readonly evidence: ContentEvidenceService) {}

  @Post(':companyId/content-evidence/current')
  @HttpCode(200)
  @ApiHeader({ name: 'x-service-token', required: true })
  @ApiOperation({ summary: '交接前仅复核所引事实与产品修订，返回是否仍有效' })
  @ApiEnvelope({ type: 'object', required: ['current'], additionalProperties: false,
    properties: { current: { type: 'boolean' } } })
  async current(@Headers('x-service-token') token: string | undefined,
    @Param('companyId', ParseUUIDPipe) companyId: string, @Body() request: VersionCheck) {
    authenticate(token);
    const { workspaceId, offeringIds, purpose, evidenceIds, versions, fingerprints } = request;
    const no = envelope({ current: false });
    if (!candidateWorkspaceAllowed(workspaceId) || !evidenceIds.length ||
        [versions, fingerprints].some(table => Object.keys(table).length !== evidenceIds.length) ||
        evidenceIds.some(id => !Object.hasOwn(versions, id) || !Object.hasOwn(fingerprints, id) ||
          typeof fingerprints[id] !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprints[id]))) return no;
    try {
      // Re-read under RLS. A change to unrelated claims cannot invalidate a draft.
      const result = await this.evidence.evaluate({ workspaceId, userId: 'content-review', roles: [], scopes: [] },
        companyId, { offeringIds, purpose, evidenceIds }, true);
      if (!result.review.allowed || result.purpose !== purpose || result.companyId !== companyId ||
          result.offeringIds.length !== offeringIds.length || !result.offeringIds.every(id => offeringIds.includes(id))) return no;
      const products = result.offerings.map(o => [o.id, o.snapshotDigest]).sort();
      const current = evidenceIds.every(id => {
        const fact = result.facts.find(row => row.id === id);
        return !!fact && fact.allowedPurposes.includes(purpose) && String(fact.version) === versions[id] &&
          canonicalJsonHash([JSON.parse(JSON.stringify(fact)), products]) === fingerprints[id];
      });
      return envelope({ current });
    } catch (error) {
      if (error instanceof NotFoundException) return no;
      throw new ServiceUnavailableException('CONTENT_REVIEW_UNAVAILABLE');
    }
  }
}
