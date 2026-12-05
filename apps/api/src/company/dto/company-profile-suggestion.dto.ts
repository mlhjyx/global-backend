import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Min } from 'class-validator';
import type { CompanyProfileSuggestion, CompanyProfileSuggestionStatus } from '@prisma/client';
import { UpdateCompanyDto } from './update-company.dto';

export class SubmitCompanyProfileSuggestionDto extends UpdateCompanyDto {
  @ApiProperty({ minimum: 1, description: '正在编辑的档案版本' })
  @IsInt()
  @Min(1)
  expectedVersion!: number;
}

export class CompanyProfileSuggestionDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  baseVersion!: number;

  @ApiProperty({ type: UpdateCompanyDto })
  patch!: UpdateCompanyDto;

  @ApiProperty({ enum: ['PENDING', 'APPROVED', 'REJECTED'] })
  status!: CompanyProfileSuggestionStatus;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  static from(row: CompanyProfileSuggestion): CompanyProfileSuggestionDto {
    return {
      id: row.id,
      baseVersion: row.baseVersion,
      patch: row.patch as UpdateCompanyDto,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
