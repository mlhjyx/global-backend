# Webhook 推送验签

引擎可选地把集成事件（信封结构见 [envelope.schema.json](envelope.schema.json)）以 HTTP POST 推送到 SaaS 配置的 `SAAS_WEBHOOK_URL`。只有同时配置了 `SAAS_WEBHOOK_URL` 与 `SAAS_WEBHOOK_SECRET`，且 URL 为 `https://`（开发机允许 `localhost` 或 `127.0.0.1`）时，推送通道才会启用。

## 请求格式

- 方法与地址：`POST <SAAS_WEBHOOK_URL>`
- `content-type: application/json`
- 请求体：单个事件信封（snake_case，与 `GET /events` 返回的元素结构一致）

## 签名请求头

| Header | 值 |
| --- | --- |
| `x-timestamp` | 发送时刻的 UTC ISO-8601 时间（如 `2026-07-10T09:00:00.000Z`） |
| `x-signature` | `sha256=<hex>`，其中 `hex = HMAC_SHA256(SAAS_WEBHOOK_SECRET, x-timestamp + '.' + rawBody)` |

## 消费端验签步骤

1. 读取原始请求体字节，不要先 `JSON.parse` 再重新序列化，否则键序或空白变化会破坏签名。
2. 用共享的 `SAAS_WEBHOOK_SECRET` 计算 `HMAC_SHA256(secret, x-timestamp + '.' + rawBody)` 的十六进制字符串。
3. 去掉 `x-signature` 的 `sha256=` 前缀后，使用常数时间比较函数（如 `crypto.timingSafeEqual`）比对。
4. 校验 `x-timestamp` 与当前时间的差值在允许窗口内（建议 5 分钟），拒绝过期重放。
5. 投递遵循至少一次（at-least-once）语义，消费端按 `event_id` 幂等去重。

## 响应与重试约定

- 消费端返回 `2xx` 视为送达（`ACKED`）。
- 非 `2xx` 或超时（10 秒）进入指数退避重试（`2^attempts × 30s`，单次间隔封顶 1 小时）；连续失败 10 次标记为死信（`DEAD`），需人工排查。
