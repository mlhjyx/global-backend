import { Module } from '@nestjs/common';
import { MemoryModule } from '../memory/memory.module';
import { ExecutionBudgetPlatformWriterDatabaseModule } from '../prisma/platform-writer.database';
import { OutboxRelayService } from './outbox-relay.service';
import { DevFastLaneTemporalClient } from '../temporal/dev-fast-lane-temporal.client';
import { WebsiteWatchRunUpdater } from '../temporal/website-watch-enqueue';

@Module({
  imports: [ExecutionBudgetPlatformWriterDatabaseModule, MemoryModule],
  providers: [OutboxRelayService, DevFastLaneTemporalClient, WebsiteWatchRunUpdater],
})
export class RelayModule {}
