import { Module } from '@nestjs/common';
import { ExecutionBudgetAuthorityService } from './execution-budget-authority.service';

@Module({
  providers: [ExecutionBudgetAuthorityService],
  exports: [ExecutionBudgetAuthorityService],
})
export class ExecutionBudgetModule {}
