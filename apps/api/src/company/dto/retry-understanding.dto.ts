import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsString, IsUrl, IsUUID, Length, ValidateIf } from 'class-validator';

// 同一次尝试的重试沿用同一个 UUID。
export class RetryUnderstandingDto {
  @ApiProperty({ format: 'uuid', description: '本次重试尝试的客户端幂等键' })
  @IsUUID()
  attemptId!: string;

  @ApiPropertyOptional({
    enum: ['full', 'deep'],
    default: 'full',
    description: '重试范围：full（默认，全量理解）或 deep（仅重试失败/超时的后台深度分析，不改档案状态）',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(['full', 'deep'])
  stage?: 'full' | 'deep';

  @ApiPropertyOptional({
    format: 'uri',
    maxLength: 2048,
    description: '更换官网重跑时传入新官网 URL（适用于 DRAFT、REVIEW 或已核实停止的超时 ENRICHING 档案）',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @Length(1, 2048)
  website?: string;
}
