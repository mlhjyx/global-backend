/**
 * 卖家资料分析（seller_document.analyze）的单次输出上限，任务登记与 PDF 逐页识图共用这一个来源。
 *
 * 2026-12-15：document-reader 识图直出结构化 JSON 时按 12,000 申请输出，任务登记却沿用 8,192，
 * 路由网关在发请求前按技术上限拒绝（model.maxTokens observed 12000 > max 8192），线上整份画册 0 页读成。
 * 上限只在这里定义，两边都引用它，避免再次各写各的。注意：普通工作区走跳过预算预留的路径，
 * maxCostCents 不构成这条路径的硬费用上限，单次输出由本上限约束。
 */
export const SELLER_DOCUMENT_ANALYZE_MAX_OUTPUT_TOKENS = 12_000;
