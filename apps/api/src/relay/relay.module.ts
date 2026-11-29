import { Module } from '@nestjs/common';
import { ExecutionBudgetPlatformWriterDatabaseModule } from '../execution-budget/execution-budget-platform-writer.database';
import { OutboxRelayService } from './outbox-relay.service';
import { DevFastLaneTemporalClient } from '../temporal/dev-fast-lane-temporal.client';
import { WebsiteWatchRunUpdater } from '../temporal/website-watch-enqueue';

@Module({
  imports: [ExecutionBudgetPlatformWriterDatabaseModule],
  providers: [OutboxRelayService, DevFastLaneTemporalClient, WebsiteWatchRunUpdater],
})
export class RelayModule {}
