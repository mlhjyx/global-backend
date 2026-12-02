# 生产依赖安全审计与基线更新

[production-dependency-audit-baseline.json](production-dependency-audit-baseline.json) 记录当前受审提交、锁文件摘要、基线有效期和已知生产漏洞清单。任何新增生产 advisory、严重度上升、critical 漏洞、无法解析的审计输出或基线过期都会让检查失败；只有零 advisory 时才给出 `PASS_CLEAR`。

## 自动巡检与 Dependabot

- **每周巡检**：[supply-chain.yml](../../.github/workflows/supply-chain.yml) 每周六在 `main` 上定时运行（也支持手动 `workflow_dispatch`），执行三项 canary 检查：GitHub `dependency-review`、7 天依赖图增量审计（`production dependency delta · canary`）和当前主线基线新鲜度校验（`production advisory baseline freshness · canary`）。它不在普通 PR 上阻断合并。
- **Dependabot 策略**：[.github/dependabot.yml](../../.github/dependabot.yml) 通过 `open-pull-requests-limit: 0` 关闭常规版本升级 PR，只保留安全更新 PR。常规 npm 依赖与 GitHub Actions 升级（Action 必须固定 40 位官方发布 commit SHA）按需批量开 PR 处理，避免无基线重绑的自动 PR 导致主线周巡检变红。

## 本地验证命令

审计只使用官方 npm registry（`https://registry.npmjs.org`）。在工作树根目录运行：

```bash
node scripts/supply-chain-source-policy.mjs validate-sources --repository-root .
node scripts/supply-chain-audit.mjs verify
```

`verify` 检查当前生产依赖是否满足基线，但不校对锁文件绑定。改动 `pnpm-lock.yaml` 或更新基线后，必须再跑一遍与周巡检一致的 `baseline-freshness`（预期返回 `FRESH`）：

```bash
pnpm audit --prod --registry=https://registry.npmjs.org --json > /tmp/audit.json
node scripts/supply-chain-audit.mjs baseline-freshness \
  --baseline docs/security/production-dependency-audit-baseline.json \
  --audit-file /tmp/audit.json \
  --subject-commit "$(git rev-parse HEAD)" \
  --lockfile-digest "sha256:$(sha256sum pnpm-lock.yaml | awk '{print $1}')" \
  --verifier-digest "sha256:$(sha256sum scripts/supply-chain-audit.mjs | awk '{print $1}')" \
  --source-policy-digest "sha256:$(sha256sum scripts/supply-chain-source-policy.mjs | awk '{print $1}')" \
  --audit-digest "sha256:$(sha256sum /tmp/audit.json | awk '{print $1}')" \
  --observed-at "$(date --utc +%Y-%m-%dT%H:%M:%SZ)"
```

## 锁文件变动重绑与基线续期

- **改动 `pnpm-lock.yaml`（含批量升级与 Dependabot 安全更新 PR）**：
  1. 完成依赖更新并用 `pnpm install --frozen-lockfile` 重建依赖后，先提交锁文件改动。
  2. 对该提交跑官方 registry 生产审计，更新 `production-dependency-audit-baseline.json` 中的 `source.base_commit`、`bootstrap.base_commit`、`source.lockfile_digest`（`sha256:` 加锁文件 SHA-256）和 `source.captured_at`；如果审计摘要有变化，同步更新 `advisories` / `exposure` / `summary`。
  3. 升级同族精确钉版包（如 `@temporalio/*`）或 `0.x` 范围实验包（如 `@opentelemetry/*`）时，更新后确认锁文件里没有分裂出两套版本；近几天新发布的包核对 npm provenance 与发布者后再合入。
  4. 合并前再跑一次 `node scripts/supply-chain-audit.mjs verify`，确认官方审计库没有刚收录的新 advisory。
- **基线到期续期**：在 `governance.valid_until` 到期前开 PR，按上面的方法把绑定更新到当前 `main` 提交并延长 `governance.valid_until`（通常延约两周），用 `baseline-freshness` 确认返回 `FRESH`。
