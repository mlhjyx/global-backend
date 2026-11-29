# Backend repository navigation and impact analysis

> 文档 ID：`DOC-CODEX-NAV-001`
> 生命周期：`GUIDE`
> 适用范围：Backend 开发、审计和审查中的模块定位、源码影响分析与证据判读。保留原 Codex 文件名与 ID，供各开发代理使用。

Start with the worktree and authority rules in [AGENTS.md](../AGENTS.md). Use the [documentation portal](README.md#3-按任务下钻) to locate the relevant specification. For task roles and dispatch, see [operating model §11](ai-development/operating-model.md#11-角色与调度权).

## 1. Module map

| Surface                      | Primary location                                                                                     | What it owns                                                                            | Evidence to inspect                                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| API composition              | `apps/api/src`                                                                                       | NestJS application wiring and bounded contexts                                          | module/controller/service source, tests, generated OpenAPI                                              |
| Identity boundary            | `apps/api/src/auth`, `apps/api/src/whoami`                                                           | JWKS verification and request identity consumption; no identity issuance                | guards, decorators, auth tests, OpenAPI security                                                        |
| HTTP common                  | `apps/api/src/common`                                                                                | response envelope, global exception filter and request throttling                       | envelope decorator, exception filter tests, OpenAPI envelope schemas                                    |
| Runtime admission            | `apps/api/src/runtime`                                                                               | build attestation, release identity, process leases and heartbeats, customer write admission, worker queue admission, runtime clock | readiness registry, admission guard tests, `/health/ready` components                                   |
| Execution budget authority   | `apps/api/src/execution-budget`                                                                      | SaaS-signed Budget Grant verification and one-time consumption, admission leases, workspace technical quotes, governed subject relations | grant verifier, authority repository and SQL functions, migration and real-database tests               |
| Platform authority (R4)      | `apps/api/src/platform-authority`                                                                    | platform machine tokens, capability snapshot and signature, egress fence, platform execution quotes and readiness | current architecture, policy matrix/provenance JSON, readiness health, fence and capability tests                             |
| Durable results              | `apps/api/src/durable-results`                                                                       | durable execution receipts, typed result projections, model/source result replay, Domain ACK contracts and generic operation artifacts | artifact store/service tests, projection registry, ACK consumer bindings                                |
| Seller understanding         | `apps/api/src/company`, `apps/api/src/temporal/understanding.*`                                      | company profile intake and status (`DRAFT → ENRICHING → REVIEW → ACTIVE`), confirm, and the understanding workflow; approved claims (see `claim`) feed ICP design | company service, understanding workflow and activities, outbox relay start, `company_profile` rows      |
| Acquisition and discovery    | `apps/api/src/acquisition`, `apps/api/src/discovery`, `apps/api/src/adapters`                        | source acquisition, provider routing, raw observations, canonicalization and enrichment | provider registry, ToolBroker calls, Temporal activities, source-policy tests                           |
| Intent and signals           | `apps/api/src/intent`, `apps/api/src/signals`, `apps/api/src/sanctions`                              | governed signals, projections, scoring inputs and sanctions refresh                     | source-signal state, projection tests, retention and policy gates                                       |
| Qualification and handoff    | `apps/api/src/icp`, `apps/api/src/lead`, `apps/api/src/events`                                       | ICP, lead decisions and the handoff boundary                                            | decision services, event payload schemas, outbox rows                                                   |
| Storage-side compliance      | `apps/api/src/compliance`, `apps/api/src/claim`                                                      | data rights, suppression, deletion and evidence policies                                | services, Prisma constraints, Temporal deletion workflow                                                |
| Tool authorization           | `apps/api/src/tools`                                                                                 | allowed tools, source policy, budget and trace enforcement                              | tool registry, broker tests, execution context                                                          |
| Model execution              | `apps/api/src/model-runtime`, `apps/api/src/model-gateway`, `apps/api/src/ai-tasks`                  | versioned task/runtime contracts and the single model gateway boundary                  | runtime contracts, fake-gateway tests, settlement evidence; never infer live routing from aliases alone |
| Durable orchestration        | `apps/api/src/temporal`                                                                              | workflows, activities, schedules, retry and cancellation boundaries                     | workflow/activity tests, worker registration, runtime evidence when authorized                          |
| Event delivery               | `apps/api/src/relay`, `apps/api/src/events`                                                          | outbox routing, sink delivery, retry and ACK semantics                                  | event registry, delivery ledger, consumer schemas                                                       |
| Site Builder                 | `apps/api/src/site-builder`, `apps/site-renderer`                                                    | bounded Site Builder domain and deterministic renderer                                  | SiteSpec contracts, build tests, renderer fixtures and release evidence                                 |
| API and event contracts      | `packages/contracts`                                                                                 | code-first OpenAPI, shared types and event schemas                                      | generated artifacts and contract tests                                                                  |
| Data model                   | `packages/db/prisma`                                                                                 | Prisma schema, migrations and RLS-bearing database changes                              | schema, ordered migrations, generated client and database verifiers                                     |
| Code intelligence            | `packages/code-intelligence`                                                                         | derived ContractGraph and opt-in runtime metadata                                       | worktree-local manifest/status plus opened source locations                                             |
| Operations                   | `docker-compose.yml`, `infra`, `infra/systemd`                                                       | Ubuntu development services and unit definitions                                        | rendered config, service status and runbooks; development evidence is not production deployment         |
| Governance and product truth | `AGENTS.md`, `docs/status`, `docs/roadmap`, `docs/product-scope.md`, `docs/architecture`, `docs/adr` | boundaries, current state, sequence and decisions                                       | document metadata, links, current code and latest verification                                          |

Use `rg` or `rg --files` for initial navigation. Use ContractGraph for cross-module impact, then open every material source location it returns.

## 2. Navigation and impact evidence

For a material navigation or impact finding, record the source and its limits under the [review evidence rules](ai-development/operating-model.md#151-事实与证据). Include:

- repository and exact worktree path;
- branch, full commit and whether the worktree was dirty;
- command or source location that produced the conclusion;
- evidence class: source, deterministic test, static graph, development runtime, external control plane, or historical provenance;
- limitations and unverified edges.

Use these labels consistently:

| Claim                        | Minimum evidence                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| Designed                     | accepted current document or ADR; explicitly not an implementation claim                                |
| Implemented                  | current source plus an executable producer-consumer path at the inspected commit                        |
| Deterministically verified   | named local test or verifier passing against that commit                                                |
| Development-runtime observed | fresh, read-only Ubuntu development evidence bound to the collector worktree and commit                 |
| Deployed                     | environment-specific release/deployment evidence; development Compose or systemd status is insufficient |
| External-owned               | required repository or control plane is outside this workspace and was not proven here                  |
| Unknown                      | evidence is absent, stale, partial, or cannot support the relationship                                  |

ContractGraph is derived and ignored. Run it in the exact worktree, treat edges as candidates, and confirm them in source and tests. Runtime capture is metadata-only and development-only unless separately authorized. An Outbox row proves an event type was written, not that a consumer ran; a registered Temporal Schedule proves configuration, not a successful recent execution.

## 3. Inspect impact in the task worktree

```bash
pnpm --filter @global/code-intelligence exec tsx src/cli.ts status --repo ../..
```

The `status` subcommand is implemented by `packages/code-intelligence/src/cli.ts`; the root package has scan/check aliases but no status alias, so the exact filtered `tsx` command above is intentional. The status must name the current branch, commit and worktree and report no freshness error. If absent, stale, or bound to another worktree, run `pnpm code-intelligence:scan` when local artifact generation is authorized, then verify status before relying on the graph. For a read-only task that cannot rebuild, inspect source directly and state the missing graph evidence; do not claim graph completeness. Query the smallest stable symbol, then inspect returned source:

```bash
pnpm --filter @global/code-intelligence exec tsx src/cli.ts query <symbol> --repo ../..
```

For changed files, query the affected interfaces and consumers:

```bash
pnpm --filter @global/code-intelligence exec tsx src/cli.ts impact <changed-path...> --repo ../..
```

Recheck freshness after relevant edits. A dirty scan describes the working tree and still requires reading the actual diff. Follow the [code intelligence guide](ai-development/code-intelligence.md) for runtime-collector requirements and data limits. Explain missing or unverified edges in the review evidence.

The repository ships one skill, [`.agents/skills/code-intelligence/SKILL.md`](../.agents/skills/code-intelligence/SKILL.md). Externally supplied names such as `tdd-workflow`, `security-review`, and `verification-loop` have no `SKILL.md` in this repository and do not establish a local file or a completed run.
