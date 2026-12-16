import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString, IsUUID } from 'class-validator';
import { ApiEnvelope } from '../common/api-envelope.decorator';
import { envelope } from '../common/envelope';
import { ContactEligibilityServiceTokenGuard } from './contact-eligibility-service-token.guard';
import {
  CONTACT_ELIGIBILITY_MAX_EMAILS,
  ContactEligibilityService,
} from './contact-eligibility.service';

class CheckContactEligibilityDto {
  @ApiProperty({
    format: 'uuid',
    description: '该批发送所属的 workspace（服务令牌端点：租户由控制面显式给出）',
  })
  @IsUUID()
  workspaceId!: string;

  @ApiProperty({
    type: [String],
    maxItems: CONTACT_ELIGIBILITY_MAX_EMAILS,
    description: '待检查的收件邮箱（≤50；引擎按规范化后的确定性密文等值匹配）',
  })
  @IsArray()
  @ArrayMaxSize(CONTACT_ELIGIBILITY_MAX_EMAILS)
  @IsString({ each: true })
  emails!: string[];

  @ApiPropertyOptional({ format: 'uuid', description: '仅限一个地址，严格匹配已选联系点' })
  @IsOptional()
  @IsUUID()
  contactPointId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: '仅限一个地址，送达对应交付已绑定的买方公司，用于核对登记来源的商业推介限制' })
  @IsOptional()
  @IsUUID()
  buyerCompanyId?: string;

  @ApiPropertyOptional({ description: '控制面已核实当前草稿用途及依据，仅对指定联系点或买方及单个收件地址生效' })
  @IsOptional()
  @IsBoolean()
  hasPurposeEvidence?: boolean;

  @ApiPropertyOptional({ description: '控制面已核实该收件目标的有效营销同意，不接受普通同意标记' })
  @IsOptional()
  @IsBoolean()
  hasExplicitConsent?: boolean;
}

/**
 * 联系人可触达性查询（P1-16 引擎侧，ch02 §2.3.10.2）：gain-saas 发送门在批次提交前调用，
 * 拿这批邮箱在引擎里的四态与可触达动作。只返回 emailHash 与状态，不回传明文。
 * SaaS 在本地法域和禁联检查之后核实个人联系点。独立手工和公司渠道另按其真实依据核实。
 */
@ApiTags('Outreach')
@Controller('outreach/contact-eligibility')
export class ContactEligibilityController {
  constructor(private readonly eligibility: ContactEligibilityService) {}

  @Post()
  @HttpCode(200)
  @UseGuards(ContactEligibilityServiceTokenGuard)
  @ApiHeader({
    name: 'x-service-token',
    required: true,
    description: 'gain-saas 控制面服务令牌（env OUTREACH_INTERNAL_SERVICE_TOKEN；与 DNC 抑制同源）',
  })
  @ApiOperation({
    summary: '批量查询邮箱的四态与可触达动作（服务令牌）',
    description:
      '服务间端点（gain-saas 控制面，x-service-token）：按规范化邮箱的确定性密文匹配 contact_point，' +
      '返回 emailHash（sha256，与 DNC 端点同口径）、found、四态（VALID/INVALID/CATCH_ALL_RISKY/UNKNOWN）、' +
      'confidence 与 allowedActions。个人联系点未找到时为 UNKNOWN，不能视为已核实。公司渠道和独立手工输入另作判断。' +
      'CATCH_ALL_RISKY 按全市场统一的送达风险策略判定（默认 mode=LIMITED、minScore=40、' +
      '同收件域 1 封/天、单信箱 5 封/天，env 可调或置 OFF 停发），具体限流与退信熔断由发送端叠加执行；' +
      '目标市场规则由 d3Policy 返回，发送端另行检查退订与禁联。批量 ≤50；非法邮箱/超限返回 400，令牌未配置 503，令牌不符 403。' +
      '多租户不跨域匹配（RLS 强制）。',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['results'],
    properties: {
      results: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: true,
          properties: {
            buyerCompanyId: { type: 'string', format: 'uuid', nullable: true },
            countryCode: { type: 'string', nullable: true },
            diffusionCommerciale: {
              type: 'boolean', nullable: true,
              description: '法国登记来源明确拒绝商业推介为 false。null 或 true 均不授予发送许可。',
            },
          },
        },
      },
    },
  })
  async check(@Body() dto: CheckContactEligibilityDto) {
    const results = await this.eligibility.check(dto.workspaceId, dto.emails, {
      contactPointId: dto.contactPointId,
      buyerCompanyId: dto.buyerCompanyId,
      hasPurposeEvidence: dto.hasPurposeEvidence,
      hasExplicitConsent: dto.hasExplicitConsent,
    });
    return envelope({ results });
  }
}
