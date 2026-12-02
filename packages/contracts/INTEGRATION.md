# GainOS SaaS 接入引擎

SaaS 后端为已登录用户调用引擎。请求使用 SaaS 签发的短时 JWT，由引擎核验用户 JWKS、工作空间和角色。服务间操作按各自的凭据要求接入。用户路由以 [OpenAPI](openapi/openapi.json) 为准，基础路径为 `/api/v1`。下文的路径省略这段前缀。

## 调用顺序

| 阶段 | 主要入口与读回 |
| --- | --- |
| 建档 | `POST /companies` 创建卖方档案；`GET /companies/{companyId}` 和 `GET /companies/{companyId}/understanding-preview` 查看理解结果；`POST /companies/{companyId}/confirm` 确认。 |
| 画像 | `POST /companies/{companyId}/icps` 建立 ICP，`GET /icps/{icpId}` 读回，`POST /icps/{icpId}/activate` 激活。 |
| 计划 | `POST /icps/{icpId}/query-plans` 生成查询计划，`POST /query-plans/{planId}/confirm` 确认。 |
| 寻源 | `POST /query-plans/{planId}/execute` 启动发现；按返回的 run ID 查询 `GET /discovery-runs/{runId}`、`GET /discovery-runs/{runId}/streaming-progress` 和 `GET /discovery-runs/{runId}/result-view`。 |
| 资格判断 | `POST /icps/{icpId}/qualify` 请求评估，`GET /icps/{icpId}/lead-queues` 查看当前队列。 |
| 联系人补强 | `POST /canonical-companies/{id}/discover-contacts` 或 `POST /canonical-companies/{id}/enrich-contacts` 补全，`POST /contact-points/{pointId}/verify` 核验。 |
| 人工采纳 | `POST /leads/{leadId}/accept` 采纳并生成 `LeadQualified` 事件；`GET /leads/{leadId}/package` 读取快照。拒绝走 `POST /leads/{leadId}/reject`。 |
| 触达 | 使用 `POST /outreach/contact-eligibility` 和 `POST /outreach/dnc/check` 核验联系资格和禁联。禁联写入和退信接入分别为 `POST /outreach/dnc/suppress` 与 `POST /contact-points/{pointId}/bounce-events`。SaaS 在发送前还须核对自身的退订和抑制记录。 |

异步命令返回操作或资源标识。页面应按详情接口和 OpenAPI 的状态枚举展示进行中、部分结果及失败，不能把命令已接收当作业务完成。执行失败后按读回结果和当前计划状态处理；重新发起发现前先核查原 run 是否仍在运行。

联系资格查询需要 `x-service-token`。禁联检查需要 `compliance:manage`，写入全局抑制还需要服务令牌。查询失败或状态不允许触达时，发送端保守拦截。读写字段和权限以对应控制器与 OpenAPI 为准。

## 事件交付

1. `GET /events` 按交付游标拉取事件，信封见 [envelope.schema.json](events/envelope.schema.json)。按事件 ID 幂等保存到消费方入箱。
2. 按 `schema_version` 解析事件。当前 `LeadQualified` 生产者写 [v2](events/payloads/lead-qualified.v2.schema.json)，消费方需要保留对仍可能送达的 [v1](events/payloads/lead-qualified.v1.schema.json) 的读取能力。
3. 业务投影成功后 `POST /events/ack`，必要时用 `GET /events/{eventId}/ack-status` 核对确认状态。请求字段以生成合同为准。重送时复用事件 ID。
4. 使用 webhook 时按 [验签说明](events/WEBHOOK.md) 处理签名和重试。

## 合同和错误

响应信封、接口导出与 SaaS 的固定清单见 [契约包](README.md)。程序按 HTTP 状态和 `error.code` 分支，错误详情按机器合同读取。模型上游没有可用答案时可返回 `MODEL_UPSTREAM_UNUSABLE`（502）和 `details.reasonCode`；此时读回资源确认结果，再按接口约定重试。

工作流和调用的执行技术限额由 [execution-limits](../../apps/api/src/execution-limits/) 执行。前端从 SaaS 后端调用，SaaS 保留会话与权限检查。SaaS 客户端已使用的操作以 `packages/engine-client/used-operations.json` 为准，引擎按 [消费者固定](consumers/gain-saas.json) 校验兼容性。
