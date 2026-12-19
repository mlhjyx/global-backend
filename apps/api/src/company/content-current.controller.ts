import { createHash, timingSafeEqual } from 'node:crypto';
import {
  Body, Controller, ForbiddenException, Headers, HttpCode, NotFoundException,
  Param, ParseUUIDPipe, Post, ServiceUnavailableException,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayNotEmpty, ArrayUnique, Equals, IsArray, IsIn, IsInt, IsObject,
  IsString, IsUUID, Matches, Min, ValidateNested,
} from 'class-validator';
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

class DocumentVersion {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  documentId!: string;

  @ApiProperty({ pattern: '^[0-9a-f]{64}$' })
  @IsString() @Matches(/^[0-9a-f]{64}$/)
  contentHash!: string;

  @ApiProperty({ type: 'integer', minimum: 1 })
  @IsInt() @Min(1)
  parseRevision!: number;
}

class DocumentVersionCheck {
  @ApiProperty({ type: 'integer', enum: [1] })
  @Equals(1)
  schemaVersion!: 1;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiProperty({ enum: ['email'] })
  @Equals('email')
  purpose!: 'email';

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  requestId!: string;

  @ApiProperty({ type: [DocumentVersion], minItems: 1, maxItems: 3 })
  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(3) @ArrayUnique((item?: DocumentVersion) => item?.documentId)
  @ValidateNested({ each: true }) @Type(() => DocumentVersion)
  attachments!: DocumentVersion[];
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

  @Post(':companyId/seller-documents/current')
  @HttpCode(200)
  @ApiHeader({ name: 'x-service-token', required: true })
  @ApiOperation({
    summary: '交接前仅复核所选参考资料的原件与解析版本',
    description: '以服务令牌访问，返回与工作空间、卖家、用途、本次请求和所选文档版本绑定的资格回执。',
  })
  @ApiEnvelope({ type: 'object', additionalProperties: false,
    required: ['schemaVersion', 'current', 'checkedCount', 'requestId', 'bindingDigest'],
    properties: {
      schemaVersion: { type: 'integer', enum: [1] },
      current: { type: 'boolean' },
      checkedCount: { type: 'integer', minimum: 1, maximum: 3 },
      requestId: { type: 'string', format: 'uuid' },
      bindingDigest: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    },
  })
  async documentsCurrent(@Headers('x-service-token') token: string | undefined,
    @Param('companyId', ParseUUIDPipe) companyId: string, @Body() request: DocumentVersionCheck) {
    authenticate(token);
    const { schemaVersion, workspaceId, requestId, purpose, attachments } = request;
    const versions = attachments.map(({ documentId, contentHash, parseRevision }) =>
      ({ documentId, contentHash, parseRevision }));
    const receipt = { schemaVersion, requestId, checkedCount: versions.length,
      bindingDigest: canonicalJsonHash([schemaVersion, workspaceId, companyId, purpose, requestId, versions]) };
    if (!candidateWorkspaceAllowed(workspaceId)) return envelope({ ...receipt, current: false });
    const documents = await this.evidence.documentManifests(workspaceId, companyId,
      versions.map(d => d.documentId)).catch(() => {
      throw new ServiceUnavailableException('CONTENT_REVIEW_UNAVAILABLE');
    });
    const current = documents.length === versions.length && versions.every((input, index) => {
      const doc = documents[index]!;
      return doc.documentId === input.documentId && doc.contentHash === input.contentHash &&
        doc.parseRevision === input.parseRevision;
    });
    return envelope({ ...receipt, current });
  }
}
