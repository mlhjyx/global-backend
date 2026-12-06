/**
 * P0 BigQuery 受控抽取 SQL、Parquet 列定义与月度控费熔断常量。
 *
 * 对标《P0 专利本地子集与名称归一技术规格》稿首裁定（含 12-06 发明人补充）、§1.3 与 §2：
 *  - SQL #1 合并前 500 字截断摘要与完整发明人数组（序号、原文名、谐调名、国别；无任何住址列）；
 *  - SQL #2 抽取前后向专利引证边并按确定性规则映射为 applicant / examiner / unknown；
 *  - SQL #3 抽取 2017–2021 标杆零部件品牌老专利被引锚点简表；
 *  - 控费：每次抽取前必跑 dryRun，单作业硬顶 = MIN(绝对安全上限, CEIL(dryRunBytes * 1.2))；
 *    月度软告警 0.50 TiB、月度硬熔断 0.80 TiB（按 America/Los_Angeles 账单自然月累计）。
 */

import type { ParquetColumnSpec } from './patent-parquet.mts';

export const TIB_BYTES = 1_099_511_627_776n; // 1 TiB
export const GIB_BYTES = 1_073_741_824n; // 1 GiB

/** 月度软告警线：0.50 TiB（549,755,813,888 B），告警但允许继续 */
export const MONTHLY_SOFT_WARN_BYTES = 549_755_813_888n;

/** 月度硬熔断线：0.80 TiB（879,609,302,220 B），超过立即拒绝执行、零计费请求 */
export const MONTHLY_HARD_STOP_BYTES = 879_609_302_220n;

/**
 * 单作业绝对安全上限（防止 SQL 写错选入全文列导致 dryRun * 1.2 仍超限）。
 * 主控 2026-12-06 用本文件原样 SQL 实测 dry run 结果：
 *  - 主表（含前 500 字截断摘要 + 发明人数组）：270.5 GiB，× 1.2 后 324.6 GiB（按规格 §2.2 Job-1b 设硬顶 350 GiB）
 *  - 引证边：36.8 GiB（硬顶保持 100 GiB）
 *  - 2017–2021 标杆锚点：24.1 GiB（硬顶保持 80 GiB）
 *  - 三项合计：0.3238 TiB
 */
export const JOB_ABSOLUTE_MAX_BYTES = {
  publication: 350n * GIB_BYTES,
  citation_edge: 100n * GIB_BYTES,
  benchmark_anchor: 80n * GIB_BYTES,
} as const;

export type PatentExtractionTarget = 'publication' | 'citation_edge' | 'benchmark_anchor';

/** 计算 Google Cloud 账单时区（America/Los_Angeles）自然月 YYYY-MM */
export function currentBillingMonth(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '12';
  return `${year}-${month}`;
}

/** 计算单作业传给 BigQuery 的 maximumBytesBilled（= CEIL(dryRunBytes * 1.2)，且不得超过绝对安全上限） */
export function computeJobMaxBytesBilled(
  target: PatentExtractionTarget,
  dryRunBytes: bigint,
): bigint {
  if (dryRunBytes <= 0n) {
    throw new Error(`PATENT_DRY_RUN_BYTES_INVALID: target=${target} dryRunBytes=${dryRunBytes}`);
  }
  const absCap = JOB_ABSOLUTE_MAX_BYTES[target];
  if (dryRunBytes > absCap) {
    throw new Error(
      `PATENT_DRY_RUN_EXCEEDS_JOB_CAP: target=${target} dryRunBytes=${dryRunBytes} cap=${absCap}`,
    );
  }
  const scaled = (dryRunBytes * 12n + 9n) / 10n; // ceil(dryRunBytes * 1.2)
  return scaled < absCap ? scaled : absCap;
}

export const PUBLICATION_PARQUET_SCHEMA: ReadonlyArray<ParquetColumnSpec> = [
  { name: 'publication_number', kind: 'utf8', optional: false },
  { name: 'application_number', kind: 'utf8', optional: true },
  { name: 'pub_country', kind: 'utf8', optional: false },
  { name: 'kind_code', kind: 'utf8', optional: true },
  { name: 'application_kind', kind: 'utf8', optional: true },
  { name: 'family_id', kind: 'utf8', optional: true },
  { name: 'publication_date', kind: 'int32', optional: true },
  { name: 'filing_date', kind: 'int32', optional: true },
  { name: 'priority_date', kind: 'int32', optional: true },
  { name: 'grant_date', kind: 'int32', optional: true },
  { name: 'title_text', kind: 'utf8', optional: true },
  { name: 'title_lang', kind: 'utf8', optional: true },
  { name: 'title_original_text', kind: 'utf8', optional: true },
  { name: 'title_original_lang', kind: 'utf8', optional: true },
  { name: 'abstract_snippet', kind: 'utf8', optional: true },
  { name: 'abstract_lang', kind: 'utf8', optional: true },
  { name: 'assignees_raw_json', kind: 'utf8', optional: false },
  { name: 'assignees_harmonized_json', kind: 'utf8', optional: false },
  { name: 'inventors_json', kind: 'utf8', optional: false },
  { name: 'is_self_assigned', kind: 'boolean', optional: false },
  { name: 'cpc_list_json', kind: 'utf8', optional: false },
  { name: 'ipc_list_json', kind: 'utf8', optional: false },
];

export const CITATION_EDGE_PARQUET_SCHEMA: ReadonlyArray<ParquetColumnSpec> = [
  { name: 'citing_publication_number', kind: 'utf8', optional: false },
  { name: 'cited_publication_number', kind: 'utf8', optional: false },
  { name: 'citing_publication_date', kind: 'int32', optional: true },
  { name: 'citing_filing_date', kind: 'int32', optional: true },
  { name: 'cited_filing_date', kind: 'int32', optional: true },
  { name: 'citation_origin', kind: 'utf8', optional: false },
  { name: 'raw_category', kind: 'utf8', optional: false },
  { name: 'raw_type', kind: 'utf8', optional: false },
];

export const BENCHMARK_ANCHOR_PARQUET_SCHEMA: ReadonlyArray<ParquetColumnSpec> = [
  { name: 'publication_number', kind: 'utf8', optional: false },
  { name: 'family_id', kind: 'utf8', optional: true },
  { name: 'publication_date', kind: 'int32', optional: true },
  { name: 'primary_cpc', kind: 'utf8', optional: true },
  { name: 'assignees_harmonized_json', kind: 'utf8', optional: false },
];

/** SQL #1：专利主表 + 500 字截断摘要 + 发明人数组（参数 @fromDate, @toDate） */
export const BQ_SQL_PUBLICATION = `
SELECT
  p.publication_number,
  NULLIF(TRIM(p.application_number), '') AS application_number,
  UPPER(TRIM(p.country_code)) AS pub_country,
  NULLIF(UPPER(TRIM(p.kind_code)), '') AS kind_code,
  NULLIF(UPPER(TRIM(p.application_kind)), '') AS application_kind,
  NULLIF(TRIM(p.family_id), '') AS family_id,
  NULLIF(p.publication_date, 0) AS publication_date,
  NULLIF(p.filing_date, 0) AS filing_date,
  NULLIF(p.priority_date, 0) AS priority_date,
  NULLIF(p.grant_date, 0) AS grant_date,
  ARRAY(
    SELECT TRIM(raw_a)
    FROM UNNEST(p.assignee) AS raw_a
    WHERE raw_a IS NOT NULL AND TRIM(raw_a) != ''
  ) AS assignees_raw,
  ARRAY(
    SELECT AS STRUCT
      TRIM(ah.name) AS name,
      UPPER(TRIM(COALESCE(ah.country_code, ''))) AS country_code
    FROM UNNEST(p.assignee_harmonized) AS ah
    WHERE ah.name IS NOT NULL AND TRIM(ah.name) != ''
  ) AS assignees_harmonized,
  ARRAY(
    SELECT AS STRUCT
      idx AS inventor_ordinal,
      NULLIF(TRIM(p.inventor[SAFE_OFFSET(idx)]), '') AS name_raw,
      NULLIF(TRIM(p.inventor_harmonized[SAFE_OFFSET(idx)].name), '') AS name_harmonized,
      UPPER(TRIM(COALESCE(p.inventor_harmonized[SAFE_OFFSET(idx)].country_code, ''))) AS country_code
    FROM UNNEST(
      GENERATE_ARRAY(
        0,
        GREATEST(
          COALESCE(ARRAY_LENGTH(p.inventor_harmonized), 0),
          COALESCE(ARRAY_LENGTH(p.inventor), 0)
        ) - 1
      )
    ) AS idx
    WHERE NULLIF(TRIM(p.inventor[SAFE_OFFSET(idx)]), '') IS NOT NULL
       OR NULLIF(TRIM(p.inventor_harmonized[SAFE_OFFSET(idx)].name), '') IS NOT NULL
    ORDER BY idx ASC
  ) AS inventors,
  (
    ARRAY_LENGTH(p.assignee_harmonized) > 0
    AND NOT EXISTS (
      SELECT 1
      FROM UNNEST(p.assignee_harmonized) AS ah
      WHERE ah.name IS NOT NULL AND TRIM(ah.name) != ''
        AND NOT EXISTS (
          SELECT 1
          FROM UNNEST(p.inventor_harmonized) AS ih
          WHERE UPPER(TRIM(ih.name)) = UPPER(TRIM(ah.name))
        )
    )
  ) AS is_self_assigned,
  ARRAY(
    SELECT AS STRUCT
      TRIM(c.code) AS code,
      COALESCE(c.inventive, FALSE) AS is_inventive,
      COALESCE(c.first, FALSE) AS is_first
    FROM UNNEST(p.cpc) AS c
    WHERE c.code IS NOT NULL AND TRIM(c.code) != ''
  ) AS cpc_list,
  ARRAY(
    SELECT AS STRUCT
      TRIM(ic.code) AS code,
      COALESCE(ic.inventive, FALSE) AS is_inventive,
      COALESCE(ic.first, FALSE) AS is_first
    FROM UNNEST(p.ipc) AS ic
    WHERE ic.code IS NOT NULL AND TRIM(ic.code) != ''
  ) AS ipc_list,
  (
    SELECT AS STRUCT
      TRIM(t.text) AS text,
      LOWER(TRIM(COALESCE(t.language, ''))) AS lang
    FROM UNNEST(p.title_localized) AS t WITH OFFSET AS off
    WHERE t.text IS NOT NULL AND TRIM(t.text) != ''
    ORDER BY CASE WHEN LOWER(TRIM(t.language)) = 'en' THEN 0 ELSE 1 END, off
    LIMIT 1
  ) AS title_en_or_first,
  (
    SELECT AS STRUCT
      TRIM(t.text) AS text,
      LOWER(TRIM(COALESCE(t.language, ''))) AS lang
    FROM UNNEST(p.title_localized) AS t WITH OFFSET AS off
    WHERE t.text IS NOT NULL AND TRIM(t.text) != ''
      AND LOWER(TRIM(COALESCE(t.language, ''))) != 'en'
    ORDER BY off
    LIMIT 1
  ) AS title_original_non_en,
  (
    SELECT AS STRUCT
      SUBSTR(TRIM(ab.text), 1, 500) AS snippet,
      LOWER(TRIM(COALESCE(ab.language, ''))) AS lang
    FROM UNNEST(p.abstract_localized) AS ab WITH OFFSET AS off
    WHERE ab.text IS NOT NULL AND TRIM(ab.text) != ''
    ORDER BY CASE WHEN LOWER(TRIM(ab.language)) = 'en' THEN 0 ELSE 1 END, off
    LIMIT 1
  ) AS abstract_primary
FROM \`patents-public-data.patents.publications\` AS p
WHERE p.publication_date BETWEEN @fromDate AND @toDate
  AND p.publication_number IS NOT NULL
  AND UPPER(TRIM(p.country_code)) != 'CN'
  AND (p.application_kind IN ('A', 'U', 'W') OR p.application_kind IS NULL)
  AND NOT STARTS_WITH(UPPER(TRIM(COALESCE(p.kind_code, ''))), 'T')
  AND (ARRAY_LENGTH(p.assignee_harmonized) > 0 OR ARRAY_LENGTH(p.assignee) > 0)
  AND (
    EXISTS (
      SELECT 1
      FROM UNNEST(p.assignee_harmonized) AS ah
      WHERE UPPER(TRIM(ah.country_code)) IN (
        'US','DE','GB','FR','IT','NL','ES','MX','CH','AT','BE','SE','PL','CA','JP','LU','IE'
      )
    )
    OR (
      UPPER(TRIM(p.country_code)) IN (
        'US','EP','WO','DE','GB','FR','IT','NL','ES','MX','CH','AT','BE','SE','PL','CA','JP'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM UNNEST(p.assignee_harmonized) AS ah
        WHERE ah.country_code IS NOT NULL AND TRIM(ah.country_code) != ''
      )
      AND EXISTS (
        SELECT 1
        FROM UNNEST(p.inventor_harmonized) AS ih
        WHERE UPPER(TRIM(ih.country_code)) IN (
          'US','DE','GB','FR','IT','NL','ES','MX','CH','AT','BE','SE','PL','CA','JP'
        )
      )
    )
  )
`;

/** SQL #2：引证关系边表（参数 @fromDate, @toDate） */
export const BQ_SQL_CITATION_EDGE = `
SELECT
  p.publication_number AS citing_publication_number,
  TRIM(c.publication_number) AS cited_publication_number,
  NULLIF(p.publication_date, 0) AS citing_publication_date,
  NULLIF(p.filing_date, 0) AS citing_filing_date,
  NULLIF(c.filing_date, 0) AS cited_filing_date,
  CASE
    WHEN UPPER(TRIM(COALESCE(c.category, ''))) IN ('APP', 'CITED BY APPLICANT') THEN 'applicant'
    WHEN TRIM(COALESCE(c.category, '')) = '' AND UPPER(TRIM(COALESCE(c.type, ''))) = 'D' THEN 'applicant'
    WHEN UPPER(TRIM(COALESCE(c.category, ''))) IN (
      'EXA', 'SEA', 'ISR', 'SUP', 'CH2', 'PRS', 'CITED BY EXAMINER'
    ) THEN 'examiner'
    ELSE 'unknown'
  END AS citation_origin,
  SUBSTR(UPPER(TRIM(COALESCE(c.category, ''))), 1, 32) AS raw_category,
  SUBSTR(UPPER(TRIM(COALESCE(c.type, ''))), 1, 8) AS raw_type
FROM \`patents-public-data.patents.publications\` AS p,
     UNNEST(p.citation) AS c
WHERE p.publication_date BETWEEN @fromDate AND @toDate
  AND p.publication_number IS NOT NULL
  AND c.publication_number IS NOT NULL
  AND TRIM(c.publication_number) != ''
  AND UPPER(TRIM(p.country_code)) != 'CN'
  AND (p.application_kind IN ('A', 'U', 'W') OR p.application_kind IS NULL)
  AND NOT STARTS_WITH(UPPER(TRIM(COALESCE(p.kind_code, ''))), 'T')
  AND (ARRAY_LENGTH(p.assignee_harmonized) > 0 OR ARRAY_LENGTH(p.assignee) > 0)
  AND (
    EXISTS (
      SELECT 1
      FROM UNNEST(p.assignee_harmonized) AS ah
      WHERE UPPER(TRIM(ah.country_code)) IN (
        'US','DE','GB','FR','IT','NL','ES','MX','CH','AT','BE','SE','PL','CA','JP','LU','IE'
      )
    )
    OR (
      UPPER(TRIM(p.country_code)) IN (
        'US','EP','WO','DE','GB','FR','IT','NL','ES','MX','CH','AT','BE','SE','PL','CA','JP'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM UNNEST(p.assignee_harmonized) AS ah
        WHERE ah.country_code IS NOT NULL AND TRIM(ah.country_code) != ''
      )
      AND EXISTS (
        SELECT 1
        FROM UNNEST(p.inventor_harmonized) AS ih
        WHERE UPPER(TRIM(ih.country_code)) IN (
          'US','DE','GB','FR','IT','NL','ES','MX','CH','AT','BE','SE','PL','CA','JP'
        )
      )
    )
  )
`;

/** SQL #3：2017–2021 标杆零部件品牌被引锚点简表（参数 @fromDate, @toDate） */
export const BQ_SQL_BENCHMARK_ANCHOR = `
SELECT
  p.publication_number,
  NULLIF(TRIM(p.family_id), '') AS family_id,
  NULLIF(p.publication_date, 0) AS publication_date,
  ARRAY(
    SELECT AS STRUCT
      TRIM(ah.name) AS name,
      UPPER(TRIM(COALESCE(ah.country_code, ''))) AS country_code
    FROM UNNEST(p.assignee_harmonized) AS ah
    WHERE ah.name IS NOT NULL AND TRIM(ah.name) != ''
  ) AS assignees_harmonized,
  (
    SELECT TRIM(c.code)
    FROM UNNEST(p.cpc) AS c WITH OFFSET AS off
    WHERE c.code IS NOT NULL AND TRIM(c.code) != ''
    ORDER BY CASE WHEN c.first IS TRUE THEN 0 ELSE 1 END, off
    LIMIT 1
  ) AS primary_cpc
FROM \`patents-public-data.patents.publications\` AS p
WHERE p.publication_date BETWEEN @fromDate AND @toDate
  AND p.publication_number IS NOT NULL
  AND UPPER(TRIM(p.country_code)) IN (
    'US','EP','WO','DE','GB','FR','IT','NL','ES','CH','AT','BE','SE','CA','JP'
  )
  AND (p.application_kind IN ('A', 'U', 'W') OR p.application_kind IS NULL)
  AND ARRAY_LENGTH(p.assignee_harmonized) > 0
  AND EXISTS (
    SELECT 1
    FROM UNNEST(p.assignee_harmonized) AS ah
    WHERE UPPER(TRIM(ah.country_code)) IN (
      'US','DE','GB','FR','IT','NL','ES','CH','AT','BE','SE','CA','JP','LU','IE'
    )
  )
`;
