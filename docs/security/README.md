# 生产依赖审计

[生产依赖审计基线](production-dependency-audit-baseline.json) 记录当前审计提交、锁文件摘要、有效期和已知 advisory。锁文件变动后的重新绑定和到期续期见 [依赖刷新](../backend/dependency-refresh.md#4-漏洞基线续期)。

每周 Supply Chain Canary 对比主线的生产依赖变化，并检查当前锁文件的基线时效与摘要。可在仓根执行以下只读验证：

```bash
node scripts/supply-chain-source-policy.mjs validate-sources --repository-root .
node scripts/supply-chain-audit.mjs verify
```

审计只使用官方 npm registry。新增 advisory、严重度提高、critical、无法解析的审计结果及基线过期均会导致失败。零 advisory 才会给出 `PASS_CLEAR`。
