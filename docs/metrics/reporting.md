# 生成度量报告

`scripts/metrics/metrics-snapshot.mjs` 只读生成 `metric-observation/v1`。报告脚本按该快照生成 Markdown 与 JSON。无数据的指标显示为「未接线 / 不可测」。

## 生成命令

```bash
# 1) 只读快照（现有表；可加 --workspace 限定租户）
node scripts/metrics/metrics-snapshot.mjs --out snapshot.json

# 2) 周报（默认 ISO 周标签；--period 可覆盖）
node scripts/metrics/report.mjs --kind weekly --snapshot snapshot.json \
  --out docs/evidence/2026-W46-weekly/report.md --out-json docs/evidence/2026-W46-weekly/report.json

# 3) 月报
node scripts/metrics/report.mjs --kind monthly --snapshot snapshot.json \
  --out docs/evidence/2026-11-monthly/report.md --out-json docs/evidence/2026-11-monthly/report.json
```
