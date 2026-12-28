import { requestAvatarRefresh } from './refresh';
import { avatarEnabled } from './policy';
import {
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
  Body,
  Query,
  BadRequestException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { ScopesGuard } from '../auth/scopes.guard';
import { RequireScopes } from '../auth/require-scopes.decorator';
import { Ctx } from '../auth/ctx.decorator';
import type { RequestContext } from '../auth/request-context';
import { ApiEnvelope } from '../common/api-envelope.decorator';
import { envelope } from '../common/envelope';
import { PrismaService } from '../prisma/prisma.service';
import { avatarAdmin, hidden, imageBody, reviewImage, checkedRows } from './store';

const image = {
  type: 'object',
  additionalProperties: false,
  required: ['contentBase64'],
  properties: { contentBase64: { type: 'string', maxLength: 86000 } },
} as const;
const receipt = {
  type: 'object',
  additionalProperties: false,
  required: ['changed'],
  properties: { changed: { type: 'boolean' } },
} as const;

@ApiTags('Discovery')
@ApiBearerAuth()
@UseGuards(AuthGuard, ScopesGuard)
@Controller('contact-avatars')
export class ContactAvatarController {
  constructor(private readonly prisma: PrismaService) {}
  @Post('company/:companyId/refresh')
  @RequireScopes('acquisition:read', 'acquisition:write', 'contact-discovery:read')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '提交指定企业官网联系人头像检查，重复请求合并，不调用付费搜索' })
  @ApiEnvelope({ type: 'object', required: ['queued'], properties: { queued: { type: 'boolean' } } })
  async refresh(@Ctx() ctx: RequestContext, @Param('companyId', ParseUUIDPipe) companyId: string) {
    if (!avatarAdmin(ctx) || !avatarEnabled()) throw hidden();
    const queued = await this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
      requestAvatarRefresh(tx, ctx.workspaceId, companyId),
    );
    return envelope({ queued });
  }

  @Get('company/:companyId/candidates')
  @ApiQuery({ name: 'after', required: false, type: String, format: 'uuid' })
  @RequireScopes('acquisition:read', 'contact-discovery:read', 'compliance:manage')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '列出指定企业待核对的联系人照片，不返回外链' })
  @ApiEnvelope({
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['contactId', 'version', 'source', 'evidence', 'observedAt', 'expiresAt'],
      properties: {
        contactId: { type: 'string', format: 'uuid' },
        version: { type: 'string', format: 'uuid' },
        source: { type: 'string' },
        evidence: { type: 'string' },
        observedAt: { type: 'string', format: 'date-time' },
        expiresAt: { type: 'string', format: 'date-time' },
      },
    },
  })
  async candidates(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Query('after', new ParseUUIDPipe({ optional: true })) after?: string,
  ) {
    if (!avatarAdmin(ctx) || !avatarEnabled()) throw hidden();
    return envelope(
      await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
        const visible = [];
        let cursor = after;
        do {
          const rows = await tx.contactAvatar.findMany({
            where: {
              workspaceId: ctx.workspaceId,
              companyId,
              ...(cursor ? { id: { gt: cursor } } : {}),
              status: 'REVIEW',
              expiresAt: { gt: new Date() },
            },
            orderBy: { id: 'asc' },
            omit: { thumbnail: true },
            take: 50,
          });
          for (const row of await checkedRows(tx, rows)) {
            const { contactId, id: version, source, evidence, observedAt, expiresAt } = row;
            visible.push({ contactId, version, source, evidence, observedAt, expiresAt });
            if (visible.length === 50) return visible;
          }
          if (rows.length < 50) break;
          cursor = rows[rows.length - 1].id;
        } while (cursor);
        return visible;
      }),
    );
  }

  @Get(':contactId/:version')
  @RequireScopes('acquisition:read', 'contact-discovery:read')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '读取已审核且仍有展示权的联系人缩略图' })
  @ApiEnvelope(image)
  async get(
    @Ctx() ctx: RequestContext,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @Param('version', ParseUUIDPipe) id: string,
  ) {
    if (!avatarAdmin(ctx)) throw hidden();
    return envelope(
      await this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
        imageBody(tx, ctx.workspaceId, contactId, id, false, ctx.userId),
      ),
    );
  }

  @Get(':contactId/:version/preview')
  @RequireScopes('acquisition:read', 'contact-discovery:read', 'compliance:manage')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '仅供授权管理员核对待审图片' })
  @ApiEnvelope(image)
  async preview(
    @Ctx() ctx: RequestContext,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @Param('version', ParseUUIDPipe) id: string,
  ) {
    if (!avatarAdmin(ctx)) throw hidden();
    return envelope(
      await this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
        imageBody(tx, ctx.workspaceId, contactId, id, true, ctx.userId),
      ),
    );
  }

  @Post(':contactId/:version/approve')
  @RequireScopes('acquisition:read', 'acquisition:write', 'contact-discovery:read', 'compliance:manage')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '人工确认单人真实照片、归属与使用授权' })
  @ApiBody({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['confirmed'],
      properties: { confirmed: { type: 'boolean', enum: [true] } },
    },
  })
  @ApiEnvelope(receipt)
  async approve(
    @Ctx() ctx: RequestContext,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @Param('version', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    if (!avatarAdmin(ctx)) throw hidden();
    if (
      !body ||
      typeof body !== 'object' ||
      Object.keys(body).length !== 1 ||
      !('confirmed' in body) ||
      body.confirmed !== true
    )
      throw new BadRequestException();
    return envelope(
      await this.prisma.withWorkspace(ctx.workspaceId, (tx) => reviewImage(tx, ctx, contactId, id, true)),
    );
  }

  @Post(':contactId/:version/reject')
  @RequireScopes('acquisition:read', 'acquisition:write', 'contact-discovery:read')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: '标记照片错误并撤下指定版本' })
  @ApiEnvelope(receipt)
  async reject(
    @Ctx() ctx: RequestContext,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @Param('version', ParseUUIDPipe) id: string,
  ) {
    if (!avatarAdmin(ctx)) throw hidden();
    return envelope(
      await this.prisma.withWorkspace(ctx.workspaceId, (tx) => reviewImage(tx, ctx, contactId, id, false)),
    );
  }
}
