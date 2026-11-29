---
date: 2026-11-30
pr:
title: 修正寻源 v3 PostgreSQL 正例夹具中会被识别为电话号码的合成域名
---

- 起因：CI 作业 `postgres semantics · permissions` 的 `Runtime lease principal PostgreSQL permissions` 步骤间歇失败（窗口内 234 次实际执行失败 9 次，含主线 #1141、#1146、#1148、#1154、#1156、#1158 六次红灯，原治理 GG-21 / PV-004）。CI/CD 专项 CI-P1 复现：三个 discovery v3 正例夹具把随机 UUID 前 8 位单独拼成域名的一段，8 位恰为全数字时被生产 URL 谓词 `isContactFreeText` / `isStableSafeHttpsUrl` 判为电话号码，搜索结果在模型或抓页前被过滤，断言得到 0 条证据。
- 改动：`discovery-v3-public-web`、`manufacturer-network-v3`、`discovery-v3-operations` 三个 `.postgres.spec.ts` 的合成域名改为字母前缀紧接随机段（如 `public-web-site<8 位>.example`），不再出现独立的纯数字段，同时满足抓页制品的 URL 合同。断言、阈值和生产代码均未改。
- 测试：诊断草稿 PR #1176 在 GitHub Actions 同一提交上对照：固定全数字组失败 10/64 → 0/64；最终诊断矩阵 320/320；常规 CI 原步骤 32/32。
- 未做：历史 9 次失败未记录原始域名，逐次归因为推断。生产谓词会同样拒绝 7–8 位全数字主域的真实企业站点，可能造成 Public Web 与厂家来源漏采；是否调整属产品与 Discovery Owner 决定，本 PR 不改生产代码。
