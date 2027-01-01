import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEmail,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  Matches,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { UniqueOfferingDto } from './unique-offering.dto';

/**
 * 建档入参（D7/D16/D17，2026-11-02）：注册引导的六项事实直接落到 CompanyProfile。
 * - `website` 变为可选：无官网的公司凭 `name` + 行业/产品/目标市场也能建档（理解不触发）。
 * - `products` 落 Offering（source=onboarding）；`industry`/`targetMarkets`/`businessEmail` 落 CompanyProfile。
 * - 至少提供 `website` 或 `name`，否则 400 VALIDATION_ERROR。
 */
export const MAX_ONBOARDING_PRODUCTS = 20;

export class CreateCompanyDto {
  @ApiPropertyOptional({
    example: 'https://acme-tech.com',
    description: '企业官网 URL（可选；缺省时不会触发官网理解）',
  })
  @IsOptional()
  @IsUrl()
  website?: string;

  @ApiPropertyOptional({
    example: 'Shenzhen Acme Tech Co.',
    description: '企业名称（可选；有官网未填则先用域名占位，理解后回填；无官网时必填其一）',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  name?: string;

  @ApiPropertyOptional({
    example: 'isic-2813',
    description: '所属行业（taxonomy id 或自由文本，注册引导必填项之一）',
  })
  @IsOptional()
  @IsString()
  @Length(1, 120)
  industry?: string;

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
    description: '主营产品关键词 1~20 个（落 Offering，source=onboarding）',
    minItems: 1,
    maxItems: MAX_ONBOARDING_PRODUCTS,
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ONBOARDING_PRODUCTS)
  @IsString({ each: true })
  @Length(1, 120, { each: true })
  products?: string[];

  @ApiPropertyOptional({
    type: [UniqueOfferingDto],
    minItems: 1,
    maxItems: MAX_ONBOARDING_PRODUCTS,
    description: '按作品编号登记孤品草稿。允许显示名相同，工作区内物理编号重复返回 409。',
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
  businessEmail?: string;

  @ApiPropertyOptional({
    example: '专业生产 HJT 700W+ 光伏组件与工商业储能系统，通过 IEC 61215 与 TÜV 认证，主要出口欧洲与拉美。',
    description: '可选：简短产品与工厂描述（1~2000 字；无官网冷启动或补充说明时落入档案简介并生成待审事实草稿）',
  })
  @IsOptional()
  @IsString()
  @Length(1, 2000)
  productDescription?: string;
}
