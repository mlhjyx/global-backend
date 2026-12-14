import { Injectable, Logger } from '@nestjs/common';
import { TemporalClient } from '../temporal/temporal.client';
import { formatTenantWorkflowId } from '../temporal/tenant-workflow-id';
import { resolveCustomerTaskQueue } from '../temporal/tenant-task-queues';
import type { SellerDocumentsIngestLauncher } from './seller-documents.service';

export class SellerDocumentWorkflowAlreadyStartedError extends Error {
  constructor(documentId: string) {
    super(`seller document workflow already started (${documentId})`);
    this.name = 'SellerDocumentWorkflowAlreadyStartedError';
  }
}

/**
 * 资料摄入的 Temporal 实现：workflowId 绑定 documentId（同一文档重复触发时
 * Temporal 以 WorkflowId 去重，服务端 CAS 认领会兜底并发）。
 */
@Injectable()
export class TemporalSellerDocumentsIngestLauncher implements SellerDocumentsIngestLauncher {
  private readonly log = new Logger(TemporalSellerDocumentsIngestLauncher.name);

  constructor(private readonly temporal: TemporalClient) {}

  async launchIngest(input: {
    resumePage?: number;
    workspaceId: string;
    companyId: string;
    documentId: string;
    failIfAlreadyStarted?: boolean;
  }): Promise<void> {
    const { failIfAlreadyStarted, ...workflowInput } = input;
    try {
      await this.temporal.client.workflow.start('sellerDocumentIngestWorkflow', {
        taskQueue: resolveCustomerTaskQueue('interactive'),
        workflowId: formatTenantWorkflowId(input.workspaceId, 'seller-document', input.documentId),
        args: [workflowInput],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('already started')) {
        if (failIfAlreadyStarted) {
          throw new SellerDocumentWorkflowAlreadyStartedError(input.documentId);
        }
        this.log.log(`ingest already running (${input.documentId})`);
        return;
      }
      throw error;
    }
  }

  async launchFailedPagesRecovery(input: {
    workspaceId: string;
    companyId: string;
    documentId: string;
    preclaimedLeaseToken: string;
    expectedParseRevision?: number;
  }): Promise<void> {
    const suffix = input.preclaimedLeaseToken.slice(0, 8);
    try {
      await this.temporal.client.workflow.start('sellerDocumentTransientRecoveryWorkflow', {
        taskQueue: resolveCustomerTaskQueue('interactive'),
        workflowId: formatTenantWorkflowId(
          input.workspaceId,
          'seller-document-recovery-manual',
          `${input.documentId}-${suffix}`,
        ),
        args: [
          {
            workspaceId: input.workspaceId,
            companyId: input.companyId,
            documentId: input.documentId,
            isAutoRecovery: false,
            delaySeconds: 0,
            preclaimedLeaseToken: input.preclaimedLeaseToken,
            ...(typeof input.expectedParseRevision === 'number'
              ? { expectedParseRevision: input.expectedParseRevision }
              : {}),
          },
        ],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('already started')) {
        throw new SellerDocumentWorkflowAlreadyStartedError(input.documentId);
      }
      throw error;
    }
  }
}
