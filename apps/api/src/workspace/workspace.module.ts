import { Module } from '@nestjs/common';
import { SellerKnowledgeModule } from '../seller-knowledge/seller-knowledge.module';
import { WorkspaceController } from './workspace.controller';
import { WorkspacePurgeInternalController } from './workspace-purge-internal.controller';
import { WorkspacePurgeService } from './workspace-purge.service';
import { WorkspacePurgeServiceTokenGuard } from './workspace-purge-service-token.guard';
import { WorkspaceService } from './workspace.service';

@Module({
  imports: [SellerKnowledgeModule],
  controllers: [WorkspaceController, WorkspacePurgeInternalController],
  providers: [WorkspaceService, WorkspacePurgeService, WorkspacePurgeServiceTokenGuard],
})
export class WorkspaceModule {}
