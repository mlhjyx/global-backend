import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEmail,
  IsInt,
  IsObject,
  Min,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { MAX_ONBOARDING_PRODUCTS } from './create-company.dto';
import { UniqueOfferingDto } from './unique-offering.dto';

/**
 * 注册引导完成（注册即建档第 1 步，2026-11-10）：把客户在理解预览里勾选的事实
 * 写回同一份档案。与 CreateCompanyDto 同构，减去 website（官网在预览启动时就已确定）。
 *
 * 允许在 DRAFT（无官网/理解失败后手填）与 REVIEW（预览就绪）写入；ENRICHING 拒绝，
 * 避免理解回填稍后覆盖客户选择。本端点只写卖家事实，零模型调用。
 */
export class OnboardingFactsDto {
  @ApiPropertyOptional({ minimum: 1, description: '读取时的档案版本。ACTIVE 更新产品或登记孤品时必填。' })
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedVersion?: number;

  @ApiPropertyOptional({ minLength: 1, maxLength: 200, description: '企业名称' })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  name?: string;

  @ApiPropertyOptional({
    example: 'isic-2813',
    description: '所属行业（自由文本；给出 industryCode 时可省略，由词表标签回填）',
  })
  @IsOptional()
  @IsString()
  @Length(1, 120)
  industry?: string;

  @ApiPropertyOptional({
    example: '25',
    description: '受控行业码（canonical_taxonomy kind=industry 的 ISIC code）',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9][A-Za-z0-9.-]{0,31}$/u, { message: 'industryCode 格式不合法' })
  industryCode?: string;

  @ApiPropertyOptional({
    type: [String],
    example: ['DE', 'US'],
    description: '目标市场（ISO 3166-1 alpha-2，大写；最多 20 个）',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @Matches(/^[A-Z]{2}$/, { each: true })
  targetMarkets?: string[];

  @ApiPropertyOptional({
    type: [String],
    description:
      '主营产品关键词 0~20 个（落 Offering，source=onboarding）。空数组=明确取消全部勾选；缺省=本次不改动选择。',
    minItems: 0,
    maxItems: MAX_ONBOARDING_PRODUCTS,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_ONBOARDING_PRODUCTS)
  @IsString({ each: true })
  @Length(1, 120, { each: true })
  products?: string[];

  @ApiPropertyOptional({
    type: [UniqueOfferingDto],
    minItems: 1,
    maxItems: MAX_ONBOARDING_PRODUCTS,
    description: '追加按编号识别的孤品草稿。既有孤品和旧产品选择保留。',
  })
  @ValidateIf((_dto, value: unknown) => value !== undefined)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ONBOARDING_PRODUCTS)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => UniqueOfferingDto)
  uniqueOfferings?: UniqueOfferingDto[];

  @ApiPropertyOptional({
    example: 'sales@acme-tech.com',
    description: '业务邮箱（公司级询盘接收缺省值）',
  })
  @IsOptional()
  @IsEmail()
  @MaxLength(320)
  businessEmail?: string;

  @ApiPropertyOptional({
    description: '简短产品与工厂描述（1~2000 字；落入企业简介并生成待审 Claim 草稿）',
  })
  @IsOptional()
  @IsString()
  @Length(1, 2000)
  productDescription?: string;
}
