import 'reflect-metadata';
import 'dotenv/config';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe, VersioningType } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { apiReference } from '@scalar/nestjs-api-reference';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { PrismaService } from './prisma/prisma.service';
import {
  configureLlmResultCache,
  createPrismaLlmResultCache,
} from './model-runtime/llm-result-cache';
import { GlobalHttpExceptionFilter } from './common/http-exception.filter';
import {
  resolveCorsOrigin,
  resolveRuntimeSettings,
} from './runtime/runtime-environment';
import { initializeRuntimeReleaseIdentity } from './runtime/runtime-release-identity';
import { PORTAL_INTRO_MARKDOWN } from './docs/portal-intro';
import { OPERATION_DESCRIPTIONS } from './docs/operation-descriptions';
import { resolveDevFastLane } from './runtime/dev-fast-lane';
import { enforceJudgeModelRouting } from './ai-tasks/task-registry';
import { warmupPublicWebTlsTrustStore } from './adapters/tls/public-web-tls-context';

/** The filled weekly CSV: UTF-8 text, one export back, bounded. */
const CSV_BODY_ROUTE = '/api/v1/reports/weekly/feedback';
const CSV_BODY_MAX_BYTES = 5 * 1024 * 1024;

/** 浏览器直传：资料暂存内容经引擎中转（presign 主机是引擎侧 127.0.0.1，浏览器到不了）。 */
const SELLER_DOCUMENT_CONTENT_ROUTE =
  /^\/api\/v1\/companies\/[0-9a-f-]{36}\/seller-documents\/[0-9a-f-]{36}\/content$/u;
const SELLER_DOCUMENT_PART_ROUTE =
  /^\/api\/v1\/companies\/[0-9a-f-]{36}\/seller-documents\/[0-9a-f-]{36}\/parts\/\d{1,3}$/u;
const SELLER_DOCUMENT_CONTENT_MAX_BYTES = 200 * 1024 * 1024;
const SELLER_DOCUMENT_PART_MAX_BYTES = 6 * 1024 * 1024;

/**
 * 资料上传路由请求体守卫：
 * - 整文件 PUT .../content（≤200 MiB）不再整包缓冲进内存，直接保留原始 Readable 流由控制器/服务层流式写入对象存储；
 *   仅在请求显式声明 Content-Length 超限时立即返回 413。
 * - 分片 PUT .../parts/:partNumber（≤6 MiB）保持有界 Buffer 读取，超限立即 413。
 */
function installSellerDocumentContentBodyReader(app: { use: (handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void }): void {
  app.use((req, res, next) => {
    const path = req.url?.split('?', 1)[0] ?? '';
    if (req.method === 'PUT' && SELLER_DOCUMENT_CONTENT_ROUTE.test(path)) {
      const rawLength = req.headers['content-length'];
      const declared = typeof rawLength === 'string' && rawLength.trim() !== '' ? Number(rawLength) : Number.NaN;
      if (Number.isFinite(declared) && declared > SELLER_DOCUMENT_CONTENT_MAX_BYTES) {
        res.statusCode = 413;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            error: {
              code: 'PAYLOAD_TOO_LARGE',
              message: `document body must not exceed ${SELLER_DOCUMENT_CONTENT_MAX_BYTES} bytes`,
            },
          }),
        );
        req.destroy();
        return;
      }
      next();
      return;
    }
    if (req.method !== 'PUT' || !SELLER_DOCUMENT_PART_ROUTE.test(path)) {
      next();
      return;
    }
    const maxBytes = SELLER_DOCUMENT_PART_MAX_BYTES;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        settled = true;
        res.statusCode = 413;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            error: { code: 'PAYLOAD_TOO_LARGE', message: `document body must not exceed ${maxBytes} bytes` },
          }),
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      (req as IncomingMessage & { body?: unknown }).body = Buffer.concat(chunks);
      next();
    });
    req.on('error', () => {
      if (!settled) {
        settled = true;
        next();
      }
    });
  });
}

/**
 * BI-23: read a text/csv body on the weekly-feedback route into `req.body` as a string.
 * Plain listener (no parser dependency): applied after Nest's own parsers, it only touches
 * this one route, and it answers 413 the moment the cap is crossed instead of buffering on.
 */
function installCsvTextBodyReader(app: { use: (handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void }): void {
  app.use((req, res, next) => {
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    if (
      req.method !== 'POST' ||
      !req.url?.split('?', 1)[0]?.startsWith(CSV_BODY_ROUTE) ||
      !(contentType.startsWith('text/csv') || contentType.startsWith('application/csv'))
    ) {
      next();
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > CSV_BODY_MAX_BYTES) {
        settled = true;
        res.statusCode = 413;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            error: { code: 'PAYLOAD_TOO_LARGE', message: `csv body must not exceed ${CSV_BODY_MAX_BYTES} bytes` },
          }),
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      (req as IncomingMessage & { body?: unknown }).body = Buffer.concat(chunks).toString('utf8');
      next();
    });
    req.on('error', () => {
      if (!settled) {
        settled = true;
        next();
      }
    });
  });
}

/** code-first OpenAPI 文档（单一事实源：从实现的装饰器生成）。 */
function buildOpenApi(app: Parameters<typeof SwaggerModule.createDocument>[0]) {
  const config = new DocumentBuilder()
    .setTitle('Global API')
    .setDescription(PORTAL_INTRO_MARKDOWN)
    .setVersion('0.1.0')
    .addServer('/', '同源部署（相对路径；具体 host 由部署环境决定）')
    .addTag('Companies', '企业画像：提交官网、看完整度、审批后人工确认')
    .addTag('Document administration', '管理身份限定空间的资料判定与份数变更')
    .addTag('Seller Documents', '卖家资料库：上传签票、提交校验、列表 / 下载 / 重试 / 软删')
    .addTag('Market Candidates', '市场候选：不可变文档、版本化人工反馈与依据可用性；不生成或执行')
    .addTag('Market Candidate Generations', '明确意图、受控市场候选生成、持久结果与零重发恢复；不证明市场或买家有效性')
    .addTag('Claims', '企业事实与来源：审批 / 驳回 / 撤销、冲突裁决')
    .addTag('ICP', '理想客户画像：规则、回溯测试、查询计划')
    .addTag('Discovery', '查询计划执行、规范化公司、联系人补全与禁联判断')
    .addTag('Leads', '评分产出与交付：交付包、接受 / 拒绝、制裁复核')
    .addTag('JudgmentReview', '判定质量：人工复核队列（认领 / 裁决 / 结论回流）与判定明细')
    .addTag('Channels', '渠道数据源：平台渠道注册、治理与试跑（运营身份 ops:*）')
    .addTag('Skills', 'AI 底座：技能目录、版本与运营启停（ops:read / ops:write）')
    .addTag('Packs', 'AI 底座：规则/内容包（Pack）草稿、校验、试跑、评测、发布、激活与灰度')
    .addTag('Agents', 'AI 底座：agent 注册表与运营启停（ops:read / ops:write）')
    .addTag('Reports', '周报与反馈')
    .addTag('Metrics', '度量：指标字典目录、观测与日/周聚合（只读，ch01）')
    .addTag('Outreach', '受控邮件触达：DNC 预检、平台级抑制与联系人可触达性查询（含服务令牌端点）')
    .addTag('Events', '事件投递账本与确认回执')
    .addTag('Campaign', 'Campaign 控制面内部入口（服务间调用，普通前端不调用）')
    .addTag('PlatformAuthority', '平台权威通道（服务间调用，普通前端不调用）')
    .addTag('Workspace', '工作空间同步与存储/实体用量全景')
    .addTag('System', '健康探针与身份')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, config);
  // 每个操作的正文说明集中维护在 docs/operation-descriptions.ts；控制器上已有的
  // description 优先，这里只补空缺。新增端点漏写会被 operation-descriptions.spec.ts 拦下。
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    const operations = item as Record<string, { description?: string } | undefined>;
    for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
      const operation = operations[method];
      if (!operation || operation.description) continue;
      const description = OPERATION_DESCRIPTIONS[`${method.toUpperCase()} ${path}`];
      if (description) operation.description = description;
    }
  }
  // 门户左侧按接入顺序分组，而不是按标签字母序。
  Object.assign(document, {
    'x-tagGroups': [
      { name: '获客主链路', tags: ['Companies', 'Claims', 'Market Candidates', 'ICP', 'Discovery', 'Leads'] },
      { name: '运营与合规', tags: ['Document administration', 'Reports', 'Metrics', 'Events', 'Skills', 'Packs', 'Agents'] },
      { name: '平台间通道', tags: ['PlatformAuthority', 'Campaign'] },
      { name: '系统', tags: ['Workspace', 'System'] },
    ],
  });
  for (const [name, schema] of Object.entries(document.components?.schemas ?? {})) {
    // Nest infers string from the mixed enum. OpenAPI 3.0 allows enum on its
    // own, preserving the numeric wire values as well as the literal "all".
    if (name === 'ExecuteQueryPlanDto' && !('$ref' in schema)) {
      const target = schema.properties?.deliveryTarget;
      if (target && !('$ref' in target) && target.enum) delete target.type;
    }
    if (name.startsWith('MarketCandidate') && !('$ref' in schema)) schema.additionalProperties = false;
  }
  return document;
}

async function bootstrap(): Promise<void> {
  if (Object.hasOwn(process.env, 'DISCOVERY_STREAMING_WORKFLOW')) {
    console.warn('[api] DISCOVERY_STREAMING_WORKFLOW is deprecated and ignored. New discovery runs always use streaming.');
  }
  const runtimeSettings = resolveRuntimeSettings(process.env);
  // 终判 judge 只能解析到白名单 pro 档模型（P3 J03）：受控模式（pilot/production）
  // 下配置漂移在这里 fail-closed，不允许带着 flash 终判上线；development/test 只告警。
  enforceJudgeModelRouting({ mode: runtimeSettings.mode });
  // Fail closed on any lane variable outside development before Nest starts.
  // The lane only routes; it never changes this process's release identity.
  const devFastLane = resolveDevFastLane(runtimeSettings.mode, process.env);
  if (devFastLane.enabled) {
    console.warn(
      `[api] DEV FAST LANE: acquisition commands of one workspace route to task queue '${devFastLane.taskQueue}' on ${devFastLane.temporalAddress}`,
    );
  }
  await initializeRuntimeReleaseIdentity({
    mode: runtimeSettings.mode,
    artifactRoot: resolve(__dirname),
    env: process.env,
  });
  // Fail startup loudly if the packaged CCADB public-web intermediate bundle is missing or tampered,
  // and pay the one-time X.509 verification cost at boot rather than stalling the first HTTPS crawl.
  warmupPublicWebTlsTrustStore();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });
  // PR-B：结构化任务结果缓存端口（llm_extraction_cache）。API 进程也执行部分 AI 任务
  // （ICP/理解走 HTTP 入口），与 worker 用同一注入；未命中/失败一律直通。
  configureLlmResultCache(createPrismaLlmResultCache(app.get(PrismaService)));
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
  // BI-23: the filled weekly CSV comes back as text/csv, which no built-in parser reads. This
  // listener is scoped to its one route (no other path buffers a large text body before the
  // guards), caps the size while reading, and answers 413 instead of buffering past the cap.
  installCsvTextBodyReader(app);
  installSellerDocumentContentBodyReader(app);
  // Express 5 defaults to the simple query parser. Preserve the existing
  // nested-query contract while using the patched qs release from its tree.
  app.set('query parser', 'extended');
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
  app.useGlobalFilters(new GlobalHttpExceptionFilter()); // 统一错误模型（PRD 11.15）

  // ── 面向前端的安全护栏 ──────────────────────────────────────────────
  app.use(helmet()); // Keep CSP enabled for the locally served Swagger/Scalar HTML.
  // CORS 白名单：逗号分隔的允许源；未配置时 dev 放行、prod 收紧。
  app.enableCors({
    origin: resolveCorsOrigin(runtimeSettings.mode, process.env.CORS_ORIGINS),
    credentials: true,
    exposedHeaders: ['Location', 'X-Request-Id', 'ETag'],
  });
  app.getHttpAdapter().getInstance().set('trust proxy', 1); // 限流/日志取真实 IP（经网关时）

  // ── code-first OpenAPI（唯一事实源）──────────────────────────────────
  const document = buildOpenApi(app);
  SwaggerModule.setup('api/docs', app, document); // 内部调试用（Swagger UI）
  // 给前端的统一门户（自托管 Scalar，数据全留本地）：可浏览 + try-it 调试。
  // 一个稳定入口 /api/portal，吃 code-first OpenAPI，无需外部 SaaS。
  // Scalar 的页面由两段脚本组成：页面里的内联配置（含整份 OpenAPI，数据不出本机），
  // 以及由浏览器从 jsdelivr 取的 Scalar 运行时库。全局 helmet 的 script-src 'self'
  // 会把两者都拦掉、页面渲染成白屏；这条文档路由单独放开这两处，其余指令沿用默认。
  // 运行时库走 CDN 意味着门户需要浏览器能出网——这是当前实现的已知限制，接口与数据本身仍在本地。
  app.use(
    '/api/portal',
    helmet({
      contentSecurityPolicy: {
        directives: {
          scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
        },
      },
    }),
  );
  app.use(
    '/api/portal',
    apiReference({
      content: document,
      theme: 'purple',
      metaData: { title: 'Global API · 前端接入门户' },
    }),
  );

  // --export-openapi：把契约落盘到 packages/contracts，供门户/CI 消费后退出。
  // 让 code-first 装饰器成为唯一事实源，手写 openapi.yaml 降级为生成物。
  if (process.argv.includes('--export-openapi')) {
    const out = resolve(__dirname, '../../../packages/contracts/openapi/openapi.json');
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(document, null, 2));
     
    console.log(`[openapi] exported ${Object.keys(document.paths ?? {}).length} paths → ${out}`);
    await app.close();
    return;
  }

  const server = await app.listen(runtimeSettings.port, runtimeSettings.bindHost);
  // 对齐 200 MiB 流式上传链路超时（10 分钟），避免低速链路在默认 5 分钟时被 Node HTTP 服务器提前断开。
  if (typeof server?.requestTimeout === 'number') {
    server.requestTimeout = Math.max(server.requestTimeout, 600_000);
  }
   
  console.log(
    `[api] listening on http://${runtimeSettings.bindHost}:${runtimeSettings.port}/api  (docs: /api/docs)`,
  );
}

void bootstrap();
