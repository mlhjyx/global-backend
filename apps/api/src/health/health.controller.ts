import { Controller, Get, Res } from "@nestjs/common";
import { SkipThrottle } from "@nestjs/throttler";
import {
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from "@nestjs/swagger";
import type { Response } from "express";
import { PrismaService } from "../prisma/prisma.service";
import { RuntimeReleaseIdentityService } from "../runtime/runtime-release-identity";
import {
  BUILD_HEALTH_RESPONSE_SCHEMA,
  LIVE_HEALTH_RESPONSE_SCHEMA,
  RUNTIME_READINESS_RESPONSE_SCHEMA,
} from "./health-openapi.schemas";
import {
  RETIRED_COMPONENT,
  RuntimeReadinessService,
} from "./runtime-readiness.service";

/** 基础设施探针：**不套统一信封**（LB/监控直读，见 common/envelope.ts 的定稿说明）。 */
@ApiTags("System")
@Controller("health")
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly readinessService: RuntimeReadinessService,
    private readonly buildIdentity: RuntimeReleaseIdentityService,
  ) {}

  // Local/cached diagnostics must survive Redis failure. Do not exempt /db,
  // which performs real dependency I/O, or inherit a controller-wide bypass.
  @Get()
  @SkipThrottle()
  @ApiOperation({ summary: "健康检查（存活）" })
  @ApiOkResponse({
    schema: {
      type: "object",
      properties: {
        status: { type: "string", example: "ok" },
        service: { type: "string", example: "global-api" },
        ts: { type: "string", format: "date-time" },
      },
    },
  })
  check(): { status: string; service: string; ts: string } {
    return {
      status: "ok",
      service: "global-api",
      ts: new Date().toISOString(),
    };
  }

  @Get("live")
  @SkipThrottle()
  @ApiOperation({ summary: "进程存活检查（不探测任何依赖）" })
  @ApiOkResponse({
    schema: LIVE_HEALTH_RESPONSE_SCHEMA,
  })
  live(): { status: string; service: string; ts: string } {
    return this.check();
  }

  @Get("db")
  @ApiOperation({ summary: "数据库连通性检查（以 app_user 连接）" })
  @ApiOkResponse({
    schema: {
      type: "object",
      properties: { db: { type: "string", example: "ok" } },
    },
  })
  async db(): Promise<{ db: string }> {
    await this.prisma.$queryRaw`SELECT 1`;
    return { db: "ok" };
  }

  @Get("build")
  @SkipThrottle()
  @ApiOperation({ summary: "非敏感构建身份回执" })
  @ApiOkResponse({
    schema: BUILD_HEALTH_RESPONSE_SCHEMA,
  })
  build() {
    return {
      status: "ok",
      service: "global-api",
      build: this.buildIdentity.current(),
    };
  }

  @Get("ready")
  @SkipThrottle()
  @ApiOperation({
    summary: "接流就绪检查（DB、Temporal control plane 与受控 admission）",
  })
  @ApiOkResponse({
    description: "API-local readiness 通过",
    schema: RUNTIME_READINESS_RESPONSE_SCHEMA,
  })
  @ApiServiceUnavailableResponse({
    description: "至少一项必需证据失败或尚未证明",
    schema: RUNTIME_READINESS_RESPONSE_SCHEMA,
  })
  ready(@Res({ passthrough: true }) response: Response) {
    const report = this.readinessService.current();
    if (report.status !== "ready") response.status(503);
    // Keep legacy fields on the wire for pinned readback consumers.
    return {
      ...report,
      capabilities: {
        ...report.capabilities,
        site_builder_model_settlement_readback: RETIRED_COMPONENT,
      },
      components: {
        ...report.components,
        storage: RETIRED_COMPONENT,
        renderer: RETIRED_COMPONENT,
        browser: RETIRED_COMPONENT,
        budget_grant_verification: RETIRED_COMPONENT,
      },
    };
  }
}
