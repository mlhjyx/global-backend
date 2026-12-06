/**
 * 删除编排共享类型：contact/company 个人级擦除流程已退役，当前仅保留卖家文档清理
 * （seller_document）及历史 artifact subject 类型引用。
 */

export const DELETION_SUBJECT_TYPES = ['contact', 'company'] as const;
export type DeletionSubjectType = (typeof DELETION_SUBJECT_TYPES)[number];
/** Deletion workflow subjects: only seller_document is active; contact/company are rejected non-retryably. */
export type DeletionWorkflowSubjectType = DeletionSubjectType | 'seller_document';

/** 删除工作流输入（Temporal args，全部为 id/枚举，可确定性序列化）。 */
export interface DeletionWorkflowInput {
  workspaceId: string;
  deletionRequestId: string;
  subjectType: DeletionWorkflowSubjectType;
  subjectId: string;
}

export type LocatedDeletionTargets =
  import('../seller-knowledge/seller-document-cleanup.types').LocatedSellerDocumentCleanupTargets;
