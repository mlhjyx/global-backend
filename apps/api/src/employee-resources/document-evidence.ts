import { Prisma, type Claim } from '@prisma/client';
import {
  hasValidDocumentClaimApprovalAudit, loadDocumentClaimBindingsInTransaction,
  MAX_DOCUMENT_CLAIM_QUOTE_CHARS, validDocumentClaimStatement, type VerifiedDocumentClaimBinding,
} from '../claim/document-claim-basis';
import { hasValidQuoteBoundaries, isClaimGroundedInQuote, readChunkHeadingPath } from '../company/claim-evidence-grounding';
import { evaluateAllowedPurposes, isPlainObject, reviewContentText } from '../company/content-evidence-grounding';
import { CONTENT_EVIDENCE_PURPOSES, type ContentEvidencePurpose } from '../company/dto/content-evidence.dto';
import { isSafeBusinessText } from '../discovery/raw-source-field-contract';
import { buildSearchQueryPlan, verifyAndRankSearchCandidates } from '../seller-knowledge/seller-document-search-verifier';

type Tx = Prisma.TransactionClient;
export interface EmployeeDocumentVersion {
  documentId: string;
  contentHash: string;
  parseRevision: number;
}
export interface EmployeeDocument extends EmployeeDocumentVersion {
  kind: string;
  mimeType: string;
  sizeBytes: number;
}
interface Citation {
  claimId: string;
  claimVersion: number;
  evidenceId: string;
}
export interface EmployeeDocumentEvidence extends EmployeeDocumentVersion, Citation {
  statement: string;
  quote: string;
}
export type EmployeeDocumentEvidenceQuery = { search: string; limit: number } | Citation;

const uuid = (id: string) => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(id);
const positiveInt = (n: number) => Number.isInteger(n) && n > 0 && n <= 2_147_483_647;
// Closed projection of SellerDocumentsService.MIME_KIND. XLSX is stored as "other".
const formats = new Map<string, readonly [string, number]>([
  ['application/pdf', ['pdf', 200]],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', ['docx', 50]],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', ['pptx', 50]],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ['other', 50]],
  ['text/plain', ['txt', 10]],
  ['text/markdown', ['md', 10]],
] as const);

const lifecycle = buildSearchQueryPlan('');
function currentSource(
  doc: { id: string; filename: string; parsedMeta: unknown }, text = '', meta: unknown = null,
  head?: { text: string; meta: unknown },
) {
  // An empty plan applies the library's lifecycle gates without inferring any
  // search match from the original filename, header or surrounding text.
  return verifyAndRankSearchCandidates(lifecycle, [{
    id: doc.id, documentId: doc.id, filename: doc.filename, parsedMeta: doc.parsedMeta,
    seq: 0, text, meta, docHeadMeta: head?.meta ?? null, docHeadText: head?.text ?? null, dist: 1, lexRank: 0,
  }], 1).length === 1;
}

// Called inside the caller's workspace-scoped RepeatableRead transaction after
// a fresh check for this action, project, purpose and exact document version.
async function currentDocument(tx: Tx, workspaceId: string, companyId: string, version: EmployeeDocumentVersion) {
  if (!uuid(workspaceId) || !uuid(companyId) || !version || !uuid(version.documentId) ||
      typeof version.contentHash !== 'string' || !/^[0-9a-f]{64}$/u.test(version.contentHash) ||
      !positiveInt(version.parseRevision)) return null;
  if (await tx.workspacePurgeReceipt.findUnique({ where: { workspaceId }, select: { id: true } })) return null;
  const doc = await tx.sellerDocument.findFirst({
    where: {
      id: version.documentId, workspaceId, companyId, company: { workspaceId, deletedAt: null },
      contentHash: version.contentHash, parseRevision: version.parseRevision, status: 'ready',
      deletedAt: null, cleanupEventId: null, cleanupCompletedAt: null,
    },
    select: {
      id: true, contentHash: true, parseRevision: true, filename: true, mime: true, kind: true,
      sizeBytes: true, parsedMeta: true,
    },
  });
  if (!doc || doc.id !== version.documentId || doc.contentHash !== version.contentHash ||
      doc.parseRevision !== version.parseRevision) return null;
  const format = formats.get(doc.mime);
  const meta = doc.parsedMeta;
  if (!format || doc.kind !== format[0] || doc.sizeBytes < 1n || doc.sizeBytes > BigInt(format[1] * 1048576) ||
      (meta !== null && (!isPlainObject(meta) || meta.fullParsePending || meta.recoveryInProgress)) ||
      !currentSource(doc)) return null;
  if (isPlainObject(meta) && isPlainObject(meta.catalog) &&
      !currentSource({ ...doc, parsedMeta: meta.catalog.documentInfo })) return null;
  const summary: EmployeeDocument = {
    documentId: doc.id, contentHash: doc.contentHash, parseRevision: doc.parseRevision,
    kind: doc.kind, mimeType: doc.mime, sizeBytes: Number(doc.sizeBytes),
  };
  return { doc, summary };
}

function pageDigest(source: Awaited<ReturnType<typeof currentDocument>>, pageNumber: number) {
  if (!source || !positiveInt(pageNumber) || pageNumber > 10_000 || source.summary.kind !== 'pdf') return null;
  const meta = source.doc.parsedMeta;
  if (!isPlainObject(meta) || !Array.isArray(meta.storedPageImages) || !meta.storedPageImages.includes(pageNumber) ||
      !isPlainObject(meta.catalog) || !Array.isArray(meta.catalog.pages) ||
      (Array.isArray(meta.failedPages) && meta.failedPages.includes(pageNumber))) return null;
  const pages = meta.catalog.pages.filter(entry => isPlainObject(entry) && entry.page === pageNumber);
  const page = pages[0];
  return pages.length === 1 && isPlainObject(page) && !page.manualSpotCheck && !page.failureReason &&
    typeof page.sha256 === 'string' && /^[0-9a-f]{64}$/u.test(page.sha256) ? page.sha256 : null;
}

// Internal only. The page key omits the revision. The caller must compare the
// bytes before responding. Re-encoded JPEGs without matching bytes stay closed.
export async function readEmployeePageImageDigest(
  tx: Tx, workspaceId: string, companyId: string, version: EmployeeDocumentVersion, pageNumber: number,
): Promise<string | null> {
  return pageDigest(await currentDocument(tx, workspaceId, companyId, version), pageNumber);
}

export async function readEmployeeDocument(
  tx: Tx, workspaceId: string, companyId: string, version: EmployeeDocumentVersion, pageNumber?: number,
): Promise<EmployeeDocument | null> {
  const source = await currentDocument(tx, workspaceId, companyId, version);
  if (!source || (pageNumber !== undefined && !pageDigest(source, pageNumber))) return null;
  return source.summary;
}

type Candidate = Pick<Claim, 'id' | 'workspaceId' | 'companyId' | 'sourceId' | 'originKey' | 'type' | 'statement' |
  'version' | 'status' | 'validUntil' | 'verifiedBy' | 'verifiedAt' | 'verificationMethod' | 'verificationProof'> & {
    referenceId: string; evidenceId: string; chunkSeq: number; chunkText: string; chunkMeta: Prisma.JsonValue;
  };

function permitsUse(meta: unknown, purpose: ContentEvidencePurpose, claimType = '', statement = '', context?: string) {
  if (meta != null && !isPlainObject(meta)) return false;
  if (isPlainObject(meta)) {
    // These reads carry no product selection. An explicit product restriction
    // cannot be turned into a company-wide assertion.
    if (['offeringId', 'productId', 'offeringIds', 'productIds'].some(key => meta[key] != null)) return false;
    if (meta.visibility !== undefined && (typeof meta.visibility !== 'string' ||
        !['public', 'directed', 'directed_only', 'private', 'customer_only'].includes(meta.visibility.toLowerCase()))) return false;
    for (const key of ['allowedPurposes', 'disallowedPurposes']) {
      const list = meta[key];
      if (list !== undefined && (!Array.isArray(list) || list.some(p => !CONTENT_EVIDENCE_PURPOSES.includes(p)))) return false;
    }
  }
  return evaluateAllowedPurposes({
    documentParsedMeta: meta, claimType, statement, snippets: context ? [context] : [], sellerAllowedEmails: new Set(),
  }).allowedPurposes.includes(purpose);
}

function eligibleText(row: Candidate, binding: VerifiedDocumentClaimBinding, purpose: ContentEvidencePurpose) {
  // A reviewed statement never licenses additional words in its source span.
  // Keep the exact bytes or withhold the entire citation, never redact in place.
  const text = row.statement;
  if (binding.quote !== text || !validDocumentClaimStatement(text)) return false;
  const normalized = text.normalize('NFKC');
  if (!isSafeBusinessText(normalized, MAX_DOCUMENT_CLAIM_QUOTE_CHARS, 8192) ||
      /(?:@|\/\/|\\|(?:^|\s)\/\S|seller-document:|mailto:|tel:)/iu.test(normalized)) return false;
  const quoteStartChar = Buffer.from(row.chunkText, 'utf8').subarray(0, binding.quoteStartByte).toString('utf8').length;
  const quoteEndChar = quoteStartChar + text.length;
  if (!hasValidQuoteBoundaries(row.chunkText, quoteStartChar, quoteEndChar) ||
      !isClaimGroundedInQuote({
        statement: text, quote: binding.quote, contextText: row.chunkText, quoteStartChar, quoteEndChar,
        headingPath: readChunkHeadingPath(row.chunkMeta),
      })) return false;
  // No contact, third-party quote or control instruction is granted by AI use.
  // Claim grounding is checked above. Only use the independent text-policy checks here.
  const { issues } = reviewContentText({
    text: normalized, purpose, selectedOfferings: [], excludedOfferingNames: [], excludedModelCodes: new Set(),
    activeFacts: [], inactiveClaims: [], hasApprovedLeadTime: false,
    sellerAllowedEmails: new Set(), sellerAllowedPhones: new Set(),
  });
  return !issues.some(issue => ['UNSAFE_DIRECTIVE_IN_TEXT', 'PRIVATE_QUOTE_IN_PUBLIC_CONTENT',
    'PII_NOT_ALLOWED_IN_PUBLIC'].includes(issue.code));
}

function queryFilter(query: EmployeeDocumentEvidenceQuery) {
  if ('search' in query) {
    if (typeof query.search !== 'string' || query.search.trim().length < 2 || query.search.length > 500 ||
        query.search.includes('\0') || !positiveInt(query.limit) || query.limit > 50 ||
        Object.keys(query).length !== 2) return null;
    const plan = buildSearchQueryPlan(query.search);
    const terms = [Prisma.sql`strpos(lower(a.statement), lower(${plan.rawQuery})) > 0`];
    if (plan.lexicalTsQuery) {
      terms.push(Prisma.sql`to_tsvector('simple', a.statement) @@ to_tsquery('simple', ${plan.lexicalTsQuery})`);
    }
    if (plan.identifierPatterns.length) {
      terms.push(Prisma.sql`a.statement ILIKE ANY(ARRAY[${Prisma.join(plan.identifierPatterns)}]::text[])`);
    }
    return Prisma.sql`(${Prisma.join(terms, ' OR ')})`;
  }
  if (!uuid(query.claimId) || !uuid(query.evidenceId) || !positiveInt(query.claimVersion) ||
      Object.keys(query).length !== 3) return null;
  return Prisma.sql`a.id = ${query.claimId}::uuid AND a.version = ${query.claimVersion}
    AND a."evidenceId" = ${query.evidenceId}::uuid`;
}

export async function readEmployeeDocumentEvidence(
  tx: Tx, workspaceId: string, companyId: string, version: EmployeeDocumentVersion,
  purpose: ContentEvidencePurpose, query: EmployeeDocumentEvidenceQuery,
): Promise<EmployeeDocumentEvidence[]> {
  if (!CONTENT_EVIDENCE_PURPOSES.includes(purpose) || !query || typeof query !== 'object') return [];
  const filter = queryFilter(query);
  if (!filter) return [];
  const source = await currentDocument(tx, workspaceId, companyId, version);
  if (!source || !permitsUse(source.doc.parsedMeta, purpose)) return [];
  const { doc, summary } = source;
  // A withdrawal or an internal-use notice on the first page governs later
  // pages too. This guard is local only and never supplies a search hit.
  const head = await tx.sellerDocumentChunk.findFirst({
    where: {
      workspaceId, documentId: summary.documentId, seq: 0,
      document: { workspaceId, companyId, contentHash: summary.contentHash, parseRevision: summary.parseRevision,
        status: 'ready', deletedAt: null, cleanupEventId: null, cleanupCompletedAt: null },
    },
    select: { text: true, meta: true },
  });
  if (!head || (isPlainObject(head.meta) && head.meta.archived) || !currentSource(doc, '', null, head) ||
      !permitsUse(head.meta, purpose, '', '', head.text)) return [];
  const limit = 'search' in query ? query.limit : 1;
  const result: EmployeeDocumentEvidence[] = [];
  // Materialize only this approved document's current references before any
  // lexical predicate. Never search filenames, raw chunks or company-wide facts.
  // Page privately so an invalid proof cannot consume the caller's limit.
  let cursor: string | undefined;
  while (result.length < limit) {
    const rows: Candidate[] = await tx.$queryRaw(Prisma.sql`
      WITH authorized AS MATERIALIZED (
        SELECT f.id, f.workspace_id AS "workspaceId", f.company_id AS "companyId", f.type,
               f.source_id AS "sourceId", f.origin_key AS "originKey", f.statement, f.version,
               f.status, f.valid_until AS "validUntil", f.verified_at AS "verifiedAt",
               f.verified_by AS "verifiedBy", f.verification_method AS "verificationMethod",
               f.verification_proof AS "verificationProof", r.id AS "referenceId",
               r.evidence_id AS "evidenceId", r.chunk_seq AS "chunkSeq", d.id AS "documentId"
        FROM seller_document d
        JOIN company_profile p ON p.workspace_id = d.workspace_id AND p.id = d.company_id AND p.deleted_at IS NULL
        JOIN claim_document_evidence r ON r.workspace_id = d.workspace_id AND r.company_id = d.company_id
          AND r.document_id = d.id AND r.source_document_id = d.id AND r.reference_version = 1
          AND r.document_content_sha256 = d.content_hash AND r.parse_revision = d.parse_revision
        JOIN claim f ON f.workspace_id = r.workspace_id AND f.company_id = r.company_id AND f.id = r.claim_id
        JOIN evidence e ON e.workspace_id = r.workspace_id AND e.claim_id = r.claim_id AND e.id = r.evidence_id
          AND e.source_content_hash = d.content_hash AND e.snippet = f.statement
        WHERE d.workspace_id = ${workspaceId}::uuid AND d.company_id = ${companyId}::uuid
          AND d.id = ${summary.documentId}::uuid AND d.content_hash = ${summary.contentHash}
          AND d.parse_revision = ${summary.parseRevision} AND d.status = 'ready'
          AND d.deleted_at IS NULL AND d.cleanup_event_id IS NULL AND d.cleanup_completed_at IS NULL
          AND r.chunk_seq >= 0 AND r.chunk_seq < d.chunk_count
          AND f.status = 'APPROVED' AND f.verification_method = 'human_review' AND f.type <> 'manual_spot_check'
          AND f.verified_at <= now() AND f.verified_by IS NOT NULL
          AND (f.valid_until IS NULL OR f.valid_until > now())
          AND (f.source_id IS NULL OR EXISTS (
            SELECT 1 FROM knowledge_source s WHERE s.id = f.source_id AND s.workspace_id = d.workspace_id
              AND s.company_id = d.company_id AND s.type = d.kind AND s.status = 'PARSED'
          ))
          AND NOT EXISTS (
            SELECT 1 FROM knowledge_conflict k WHERE k.workspace_id = d.workspace_id AND k.company_id = d.company_id
              AND k.status = 'OPEN' AND (k.claim_a_id = f.id OR k.claim_b_id = f.id)
          )
          AND NOT EXISTS (
            SELECT 1 FROM claim_document_evidence withdrawn
            JOIN claim old ON old.workspace_id = withdrawn.workspace_id AND old.company_id = withdrawn.company_id
              AND old.id = withdrawn.claim_id
            WHERE withdrawn.workspace_id = d.workspace_id AND withdrawn.company_id = d.company_id
              AND withdrawn.document_id = d.id AND withdrawn.chunk_text_sha256 = r.chunk_text_sha256
              AND (old.status IN ('REVOKED', 'EXPIRED') OR old.valid_until <= now())
              AND NOT (old.status = 'EXPIRED' AND old.verified_by IS NULL AND withdrawn.parse_revision < d.parse_revision)
          )
          ${cursor ? Prisma.sql`AND f.id > ${cursor}::uuid` : Prisma.empty}
      )
      SELECT a.*, c.text AS "chunkText", c.meta AS "chunkMeta"
      FROM authorized a
      JOIN seller_document_chunk c ON c.workspace_id = a."workspaceId"
        AND c.document_id = a."documentId" AND c.seq = a."chunkSeq"
      WHERE COALESCE(c.meta->>'archived', 'false') <> 'true' AND ${filter}
      ORDER BY a.id LIMIT 50
    `);
    if (!rows.length) break;
    const bindings = await loadDocumentClaimBindingsInTransaction(tx, { workspaceId, companyId }, rows);
    for (const row of rows) {
      if (row.workspaceId !== workspaceId || row.companyId !== companyId || row.status !== 'APPROVED' ||
          !positiveInt(row.version) || !uuid(row.evidenceId) || !uuid(row.id) ||
          (!('search' in query) && (row.id !== query.claimId || row.version !== query.claimVersion ||
            row.evidenceId !== query.evidenceId))) continue;
      const binding = bindings.get(row.id);
      if (!binding || binding.referenceId !== row.referenceId || binding.documentId !== summary.documentId ||
          binding.sourceDocumentId !== summary.documentId || binding.documentContentHash !== summary.contentHash ||
          binding.parseRevision !== summary.parseRevision || binding.chunkSeq !== row.chunkSeq ||
          !hasValidDocumentClaimApprovalAudit(row, binding) || !permitsUse(doc.parsedMeta, purpose, row.type, row.statement) ||
          !permitsUse(row.chunkMeta, purpose, row.type, row.statement, row.chunkText) ||
          !currentSource(doc, row.chunkText, row.chunkMeta) ||
          !eligibleText(row, binding, purpose) || (row.validUntil && row.validUntil.getTime() <= Date.now())) continue;
      result.push({
        documentId: summary.documentId, contentHash: summary.contentHash, parseRevision: summary.parseRevision,
        claimId: row.id, claimVersion: row.version, evidenceId: row.evidenceId, statement: row.statement, quote: binding.quote,
      });
      if (result.length === limit) break;
    }
    if (rows.length < 50 || !('search' in query)) break;
    cursor = rows[rows.length - 1].id;
  }
  return result;
}
