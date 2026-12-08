import type { Prisma } from '@prisma/client';
import {
  mergeCanonicalCompanyAttributes,
  sanitizeCanonicalCompanyAttributes,
} from '../canonical-company-attributes';
import {
  companyMayUseExternalProcessing,
  companyMayUseExternalProcessingReadOnly,
} from '../company-suppression-gate';
import { detectImportedBuyerInTx } from '../imported-buyer';
import {
  readCompanyWebOrigins,
  sanitizeWebOriginsNamespace,
} from './web-origin-contract';
import type { CompanyWebOriginsAttribute } from './web-origin-types';

function jsonObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * 将 `web_origins` 安全合并进 `canonical_company.attributes`（走完整 canonical sanitizer，零 PII）。
 */
export function writeCompanyWebOriginsAttribute(
  attributes: unknown,
  webOrigins: CompanyWebOriginsAttribute,
): Record<string, unknown> {
  const safeOrigins = sanitizeWebOriginsNamespace(webOrigins);
  if (!safeOrigins) {
    return sanitizeCanonicalCompanyAttributes(attributes);
  }
  return mergeCanonicalCompanyAttributes(attributes, { web_origins: safeOrigins });
}

export interface LoadedCompanyWebOriginsRecord {
  readonly id: string;
  readonly domain: string | null;
  readonly websiteUrl: string | null;
  readonly webOrigins: CompanyWebOriginsAttribute | undefined;
  readonly suppressed: boolean;
  readonly isImportedBuyer: boolean;
}

/**
 * 在当前租户 `withWorkspace` 事务（`app_user` + FORCE RLS）内读取公司的 `web_origins`、禁联状态与导入买家标记。
 */
export async function loadCompanyWebOriginsFromDb(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
): Promise<LoadedCompanyWebOriginsRecord | null> {
  const company = await tx.canonicalCompany.findFirst({
    where: { id: companyId, workspaceId },
    select: { id: true, domain: true, status: true, attributes: true },
  });
  if (!company) return null;
  const allowed =
    company.status !== 'SUPPRESSED' &&
    (await companyMayUseExternalProcessingReadOnly(tx, workspaceId, companyId));
  const isImportedBuyer = await detectImportedBuyerInTx(tx, company.id, company.attributes);
  const attrs = jsonObject(company.attributes);
  const websiteUrl = typeof attrs.website_url === 'string' ? attrs.website_url : null;
  return {
    id: company.id,
    domain: company.domain,
    websiteUrl,
    webOrigins: readCompanyWebOrigins(attrs),
    suppressed: !allowed,
    isImportedBuyer,
  };
}

/**
 * 在当前租户 `withWorkspace` 事务（`app_user` + FORCE RLS）内持久化 `attributes.web_origins`（S3）：
 * - 写入前执行 `companyMayUseExternalProcessing` 禁联门禁，被禁联或跨租户记录一律拒写；
 * - 使用参数化 `jsonb_set` 原子只写 `web_origins` 单键，不再整包读出/覆盖 `attributes`，避免冲掉并发写者的其他属性键；
 * - 零 DDL 迁移，走完整 `sanitizeWebOriginsNamespace` 闭合清洗，保持 G17 参数化安全。
 */
export async function saveCompanyWebOriginsToDb(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
  webOrigins: CompanyWebOriginsAttribute,
): Promise<boolean> {
  const safeOrigins = sanitizeWebOriginsNamespace(webOrigins);
  if (!safeOrigins) return false;
  const allowed = await companyMayUseExternalProcessing(tx, workspaceId, companyId);
  if (!allowed) return false;

  const payloadJson = JSON.stringify(safeOrigins);
  const updatedCount = await tx.$executeRaw`
    UPDATE public.canonical_company
    SET
      attributes = jsonb_set(
        CASE
          WHEN attributes IS NOT NULL AND jsonb_typeof(attributes) = 'object' THEN attributes
          ELSE '{}'::jsonb
        END,
        '{web_origins}',
        ${payloadJson}::jsonb,
        true
      ),
      version = version + 1,
      updated_at = NOW()
    WHERE id = ${companyId}::uuid
      AND workspace_id = ${workspaceId}::uuid
      AND status <> 'SUPPRESSED'
  `;
  return Number(updatedCount) > 0;
}
