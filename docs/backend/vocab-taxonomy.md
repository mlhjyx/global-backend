# 行业与国家词表

词表为 ICP 规则和寻源查询提供统一的国家与行业标准编码，避免中、英、德等自由写法导致过滤错漏。词表属于平台级共享参考数据（无 `workspace_id`，无 RLS）。

## 编码标准与数据表

模型定义见 [schema.prisma](../../packages/db/prisma/schema.prisma) 中的 `CanonicalTaxonomy` 与 `TermAlias` 两张表：

- **国家主键**：ISO 3166-1 alpha-2（如 `DE`、`US`、`CN`），全部由种子确定性导入。
- **行业主键**：ISIC Rev.4，地区标准（NACE、NAICS、GB/T 4754）作为对照关系（`crosswalks`）挂在 ISIC 节点下；Wikidata QID 和 OSM 标签作为下游发现标识保存，不做主键。
- **别名表（`TermAlias`）**：按归一化词（NFC + 小写）把多语言别名映射到标准编码，来源标记为 `seed`、`llm` 或 `manual`。

种子初始化入口为 [apps/api/scripts/seed-taxonomy.mjs](../../apps/api/scripts/seed-taxonomy.mjs)（结合 `world-countries` 与 [vocab.ts](../../apps/api/src/discovery/vocab.ts) 的内置别名）。平台表对 `app_user` 只读，初始化或更新种子需经数据库属主连接并按授权执行。

## 查询归一流程

解析逻辑实现在 [apps/api/src/discovery/taxonomy-resolver.ts](../../apps/api/src/discovery/taxonomy-resolver.ts)：

1. 先规范化输入词并查 `TermAlias`；命中直接返回规范节点（零模型调用、零出网，覆盖全部国家词和高频行业词）。
2. 未命中且调用方允许模型回填（`allowLlm=true`）时，调用 `taxonomy.normalize` 任务从当前词表标准码集合中受约束选择，校验返回值确实存在于 `CanonicalTaxonomy` 后写回 `TermAlias` 沉淀，供后续确定性复用。
3. 在发现热路径里，只有路由到了声明 `consumesResolvedTaxonomy` 的数据源（如 `wikidata`、`openstreetmap`）时才允许调用模型归一；只路由不消费词表结果的源时只查确定性别名。若单条查询的模型归一调用失败，自动回退各源内置词表继续执行，并在运行统计中记录 `taxonomyFallback` / `taxonomyModelSkipped`。

修改词表种子或映射时，注意检查别名歧义、标准码有效性与下游适配器的消费逻辑。
