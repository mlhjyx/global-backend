import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { Ctx } from '../auth/ctx.decorator';
import { RequireScopes } from '../auth/require-scopes.decorator';
import type { RequestContext } from '../auth/request-context';
import { ScopesGuard } from '../auth/scopes.guard';
import { ApiEnvelope, ApiListEnvelope } from '../common/api-envelope.decorator';
import { envelope } from '../common/envelope';
import { CompanyService } from './company.service';
import {
  CompanyProfileSuggestionDto,
  SubmitCompanyProfileSuggestionDto,
} from './dto/company-profile-suggestion.dto';

@ApiTags('Companies')
@ApiBearerAuth()
@Controller('companies/:companyId/profile-suggestions')
@UseGuards(AuthGuard, ScopesGuard)
export class CompanyProfileSuggestionsController {
  constructor(private readonly companies: CompanyService) {}

  @Post()
  @RequireScopes('acquisition:write')
  @ApiOperation({ summary: '提交 DRAFT 档案修改建议，待管理员审批' })
  @ApiEnvelope(CompanyProfileSuggestionDto, { status: 201 })
  async submit(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Body() dto: SubmitCompanyProfileSuggestionDto,
  ) {
    const { expectedVersion, ...patch } = dto;
    return envelope(CompanyProfileSuggestionDto.from(
      await this.companies.submitProfileSuggestion(ctx, companyId, expectedVersion, patch),
    ));
  }

  @Get()
  @RequireScopes('profile:write:formal')
  @ApiOperation({ summary: '查看待审档案建议（按提交时间取最早 50 条）' })
  @ApiListEnvelope(CompanyProfileSuggestionDto)
  async list(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
  ) {
    const rows = await this.companies.listProfileSuggestions(ctx, companyId);
    return envelope(rows.map(CompanyProfileSuggestionDto.from));
  }

  @Post(':suggestionId/approve')
  @RequireScopes('profile:write:formal')
  @HttpCode(200)
  @ApiOperation({ summary: '批准档案建议，在同一事务正式写入档案' })
  @ApiEnvelope(CompanyProfileSuggestionDto)
  async approve(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Param('suggestionId', ParseUUIDPipe) suggestionId: string,
  ) {
    return envelope(CompanyProfileSuggestionDto.from(
      await this.companies.reviewProfileSuggestion(ctx, companyId, suggestionId, 'APPROVED'),
    ));
  }

  @Post(':suggestionId/reject')
  @RequireScopes('profile:write:formal')
  @HttpCode(200)
  @ApiOperation({ summary: '驳回档案建议，保留正式档案' })
  @ApiEnvelope(CompanyProfileSuggestionDto)
  async reject(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Param('suggestionId', ParseUUIDPipe) suggestionId: string,
  ) {
    return envelope(CompanyProfileSuggestionDto.from(
      await this.companies.reviewProfileSuggestion(ctx, companyId, suggestionId, 'REJECTED'),
    ));
  }
}
