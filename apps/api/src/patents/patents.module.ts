import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { PatentSubsetQueryService } from './patent-subset-query.service';

@Module({
  imports: [PrismaModule],
  providers: [PatentSubsetQueryService],
  exports: [PatentSubsetQueryService],
})
export class PatentsModule {}
