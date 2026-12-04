import { Module } from '@nestjs/common';
import { IcpController } from './icp.controller';
import { IcpService } from './icp.service';
import { IcpFeedbackService } from './icp-feedback.service';
import { FeedbackLearningService } from './feedback-learning.service';
import { OutreachOutcomeReceiptService } from './outreach-outcome-receipt.service';
import { IcpRejudgeService } from './icp-rejudge.service';
import { DiscoveryModule } from '../discovery/discovery.module';

@Module({
  // DiscoveryModule exports the provider registry: the query planner only plans
  // for discovery sources that are ENABLED (BI-30).
  imports: [DiscoveryModule],
  controllers: [IcpController],
  providers: [IcpService, IcpFeedbackService, FeedbackLearningService, IcpRejudgeService, OutreachOutcomeReceiptService],
  exports: [IcpFeedbackService, FeedbackLearningService],
})
export class IcpModule {}
