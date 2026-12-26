import { Module } from '@nestjs/common';
import { ContentEvidenceService } from '../company/content-evidence.service';
import { LeadService } from './lead.service';
import { LeadController } from './lead.controller';
import { EmployeeLeadController } from './employee-lead.controller';
import { EmployeeLeadService } from './employee-lead.service';
import { OutreachDraftService } from './outreach-draft.service';
import { ExecutionBudgetModule } from '../execution-budget/execution-budget.module';
import { IcpModule } from '../icp/icp.module';

@Module({
  // ExecutionBudgetModule exports the workspace-grant authority the draft endpoint consumes.
  imports: [ExecutionBudgetModule, IcpModule],
  controllers: [LeadController, EmployeeLeadController],
  providers: [LeadService, EmployeeLeadService, OutreachDraftService, ContentEvidenceService],
})
export class LeadModule {}
