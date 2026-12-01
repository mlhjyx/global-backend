import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { ExecutionBudgetAuthorityRepository } from './execution-budget-authority.repository';
import { ExecutionBudgetAuthorityService } from './execution-budget-authority.service';
import { ExecutionBudgetGrantVerifier } from './execution-budget-grant.verifier';
import { PlatformExecutionBudgetAuthorityIngestionService } from './platform-authority-ingestion.service';
import { ExecutionBudgetAuthorityReadinessContributors } from '../runtime/managed-dependency-readiness';
import { AuthModule } from '../auth/auth.module';
import { ExecutionBudgetPlatformWriterDatabaseModule } from './execution-budget-platform-writer.database';

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    ExecutionBudgetPlatformWriterDatabaseModule,
  ],
  providers: [
    {
      provide: ExecutionBudgetGrantVerifier,
      useFactory: () => new ExecutionBudgetGrantVerifier(process.env),
    },
    ExecutionBudgetAuthorityRepository,
    ExecutionBudgetAuthorityService,
    PlatformExecutionBudgetAuthorityIngestionService,
    ExecutionBudgetAuthorityReadinessContributors,
  ],
  exports: [
    ExecutionBudgetAuthorityService,
    PlatformExecutionBudgetAuthorityIngestionService,
  ],
})
export class ExecutionBudgetModule {}
