# 独立站建设 · 模块产品说明

> 文档 ID：`DOC-MODULE-SITE-BUILDER-PRODUCT-001`
> 生命周期：`DRAFT`（依据 2026-11-02 已批准方案起草，待模块评审后转 `CURRENT`）
> 生命周期依据：承接已批准方案 §3.3 建站关系与 PRD4-D1 冻结现状。
> 上层总设计：[产品总设计](../../product.md)
> 模块技术方案：[technical.md](technical.md)
> 项目进度：[当前状态](../../status/current.md)、[实现状态矩阵](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/status/implementation-matrix.md)

## 文档信息

| 项目 | 内容 |
| --- | --- |
| 模块名称 | 独立站建设（05） |
| 模块一句话职责 | 把卖家资料转化为可信的海外独立站与询盘入口 |
| 产品负责人 | 产品负责人（本工作区） |
| 技术负责人 | 主控按任务组织研发（见[运行模型 §11](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/ai-development/operating-model.md#11-%E8%A7%92%E8%89%B2%E4%B8%8E%E8%B0%83%E5%BA%A6%E6%9D%83)） |
| 最近实质更新日期 | 2026-11-02 |
| 上层总设计 | [product.md](../../product.md) 第二章模块 05 |
| 模块技术方案 | [technical.md](technical.md) |
| 项目进度与验收记录 | [status/current.md](../../status/current.md)、[implementation-matrix.md](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/status/implementation-matrix.md) |
| 其他依据 | site-builder 00–14；PRD4-D1（正式冻结待拍板） |

## 1. 变更历史

| 日期 | 主要变更 | 原因 | 影响 | 来源 |
| --- | --- | --- | --- | --- |
| 2026-11-02 | 初稿：建站域现状、冻结边界、与模块 02 的资料关系 | 模块文档结构落地 | 全模块 | 产品负责人批准方案 |

## 2. 模块定位与边界

### 2.1 用户与目标

- 服务用户：卖家企业（工厂/贸易商）。
- 要解决的问题：出海企业缺少可信的独立站与询盘入口；现有 Site Builder 已建成 M1 但产品线冻结。
- 期望结果（重启后）：资料→站点→发布→询盘的闭环；当前不承诺。
- 在产品中的责任：模块 05 负责站点与公开输出；不拥有卖家事实（模块 02）。

### 2.2 负责范围

| 范围 | 负责内容 | 完成条件 |
| --- | --- | --- |
| 当前设计覆盖 | intake、站点/档案、素材、KB、构建（Temporal DAG）、SiteSpec、Release/预览 | M1 as-built（已收口） |
| 后续范围 | M2（编辑器/发布/域名/询盘/PublishReview）、M3（视频/店铺导入/诊断） | 建站线重启并经产品负责人拍板 |

### 2.3 明确不做什么

| 明确不做什么 | 原因 | 承接 |
| --- | --- | --- |
| 自由代码生成/自由 Planner | 封闭组件库 + SiteSpec 安全边界 | 不做 |
| 独立维护第二套卖家知识库 | D7/D16：模块 02 为唯一 SoR | 重启后消费模块 02 |
| 公网发布/域名/询盘（一期） | 未实现 | M2/M3 |

## 3. 术语与核心对象

| 术语 | 定义 | 说明 |
| --- | --- | --- |
| Site | 站点 | 一 workspace 一 site（v1） |
| SiteSpec | 封闭组件规格 | 1.0 as-built / 1.1 目标 |
| SiteVersion / SiteRelease | 版本与不可变发布 | 指针晋级 |
| Asset | 素材（logo/产品图/证书等） | presign/commit；引用保护 |
| KB | 建站知识库 | Docling+BGE-M3+pgvector；后续并入模块 02 |

## 4. 模块流程

```text
注册 intake（公司/行业/产品/目标市场）
  → Site + demo 构建（确定性）
  → 资料上传/向导 → KB
  → 品牌/文案/组装 → SiteSpec → 渲染 → Release
  → 预览/发布（M2 未实现）
```

## 5. 子功能设计

### 5.1 Intake 与档案

- 字段：公司名中/英、行业、产品 1–5、目标市场、官网、业务邮箱；创建 CompanyProfile + Site；**必须触发公司理解**（P0 修复）。
- AC：注册即建档；无官网可继续；公司理解被触发。

### 5.2 素材与 KB

- 素材：presign/commit、魔数、sha256、引用保护删除；doc 类进入 KB。
- KB：Docling→分块→BGE-M3→pgvector；只读状态接口（GET kb/status）。
- AC：上传→ready；删除受引用保护；检索按空间。

### 5.3 构建与发布

- 固定 DAG（brand→asset→copy→assemble→quality）；SiteSpec 封闭组件；Release 不可变 + 指针晋级。
- AC：M1 已收口；发布/域名/询盘未实现。

## 6. 与其他模块的关系

- 模块 02：卖家事实 SoR；建站重启后消费其资料库（过渡期双读）。
- 模块 04/06：站点与内容并行；询盘进模块 07。

## 7. 验收标准

| 编号 | 验收 |
| --- | --- |
| AC-SB-1 | intake 创建档案并触发理解（P0 修复后） |
| AC-SB-2 | 素材上传/删除受引用保护；KB 可解析检索 |
| AC-SB-3 | M1 构建/Release 可验证；M2/M3 未实现明确标注 |

## 8. 待决问题

1. PRD4-D1：建站线是否正式冻结（产品负责人待拍板）。
2. 建站重启后 KB 并入模块 02 的迁移策略（双读/切换）。
3. M2 编辑器选型（Puck 微前端 vs 现有封闭组件）。
