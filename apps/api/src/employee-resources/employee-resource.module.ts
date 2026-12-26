import { Module } from '@nestjs/common';
import { SellerKnowledgeModule } from '../seller-knowledge/seller-knowledge.module';
import { EmployeeResourceController } from './employee-resource.controller';
import { EmployeeResourceService } from './employee-resource.service';

@Module({
  imports: [SellerKnowledgeModule],
  controllers: [EmployeeResourceController],
  providers: [EmployeeResourceService],
})
export class EmployeeResourceModule {}
