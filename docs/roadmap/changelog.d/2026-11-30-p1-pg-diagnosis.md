---
date: 2026-11-30
pr: 1176
title: Isolate the intermittent discovery v3 PostgreSQL fixture failure
---

- 起因：原 PostgreSQL 作业在同一 Git 树偶发厂家证据计数为零。
- 改动：在诊断草稿分支对照原步骤、干净库和前序执行后换库，并控制合成域名的随机输入。三个正例夹具给随机后缀增加字母前缀，避免把连续数字识别为联系电话。
- 测试：按重复样本逐用例记录 PostgreSQL 实测结果。
- 未做：草稿仅供诊断，不合并、发布或启用寻源能力。
