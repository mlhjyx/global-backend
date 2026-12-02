# 词表与查询归一

词表为 ICP 和来源查询提供统一的国家与行业标识。种子入口见 [seed-taxonomy.mjs](../../apps/api/scripts/seed-taxonomy.mjs)，字段以 [Prisma schema](../../packages/db/prisma/schema.prisma) 中的 `CanonicalTaxonomy` 和 `TermAlias` 为准。

- 国家使用 ISO 3166-1 alpha-2，行业使用 ISIC 编码。NAICS、NACE 等地区分类与具体来源的查询参数由对应映射处理。
- [TaxonomyResolver](../../apps/api/src/discovery/taxonomy-resolver.ts)先查确定性别名。有需要且调用方允许时，模型只在约束的编码候选中选择，结果经词表验证后才返回。
- 发现查询是否需要词表看适配器的 `consumesResolvedTaxonomy`。Wikidata 和 OpenStreetMap 用解析结果构造查询；不消费的来源可跳过模型归一。
- 词表是共享参考数据。变更种子或映射时检查别名歧义、规范编码和下游适配器，初始化按 [本地起步](../../README.md#本地起步) 的数据库授权规则执行。
