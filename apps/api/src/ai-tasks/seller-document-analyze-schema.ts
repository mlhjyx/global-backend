import {
  boundedArray,
  boundedNumber,
  boundedString,
  closedObject,
  type OutputSchema,
} from './task-schema-bounds';

const attributeScalarSchemas = (): OutputSchema[] => [
  boundedString(1000),
  boundedNumber(-1_000_000_000_000_000, 1_000_000_000_000_000),
  { type: 'boolean' },
  { type: 'null' },
];

// Vision accepts JSON trees, so each occurrence needs its own schema nodes.
const attributeValueSchema = (): OutputSchema => ({
  oneOf: [...attributeScalarSchemas(), boundedArray(32, { oneOf: attributeScalarSchemas() })],
});

export const SELLER_DOCUMENT_ANALYZE_DESCRIPTION =
  '你是工业与制造领域产品画册/规格书结构化抽取器。请按规格表逐行完整抽取（而非简要摘要），从当前批次文本分块或单页图像中输出：1) products：所有具体产品/型号及完整规格属性（参数、认证、材质、MOQ、交期）；2) claims：覆盖每个主要参数行、认证、产能、MOQ、交期与企业事实的可核验条目；3) 若明确出现则提炼 industry 与 summary。硬约束：严格型号与行列隔离（多型号表不得把其他型号/列的数值挂到当前型号）；合并单元格展平后若某行数值个数少于表头列数且无法确认列归属，严禁猜测或互换 D/E/F 等列，仅保留可确认列或整行原表记录；严禁擅自给基础订货号补加原文未出现的材质/配置前缀（如把 -6M0-7-2RP 改成 SS-6M0-7-2RP 或臆断不锈钢）或改写 quote；同型号不同工况（如 input/output、operating/storage）必须写明适用条件；精确保留负号（-`/`−`/`±`）、完整单位（如 mW/W/kW、mm/µm、°C/bit、mg/°C、N·m、%RH）、空格千分位完整数值（如 8 192 不得截成 8）及德/欧逗号小数（如 0,01 mm 不得放大为 1 mm）；空白占位符（—/-/N/A）、订货号后缀、坐标刻度与图例不编造参数；每条 claim 必须附带准确整数 chunkSeq 与逐字连续单行/表行 quote（禁止改写、删词或跨行拼凑）。严禁编造资料中不存在的型号、认证、参数或数字；严格输出符合 JSON Schema 的纯 JSON，始终包含 products 与 claims 数组。';

export const SELLER_DOCUMENT_VISION_TRANSCRIBE_SYSTEM =
  '你是工业与制造领域产品画册/规格书页面忠实转写器。请把当前单页扫描/印刷图像中的全部标题、产品型号、规格参数表（标准纯 Markdown 表格，禁止 <sup>/<sub>/<br> 等 HTML 标签，表头用纯文本如 Min. / Typ. / Max. / Unit，单元格换行用空格或 / 代替；保留列头单位、全部行、负号 -/±、空位 —、空格千分位如 20 000、德/欧小数逗号如 0,01 mm）、认证与交期完整转写为 transcribedMarkdown，并在 products 中仅列出本页明确出现的具体产品/型号名称与置信度。严禁编造图像中不存在的型号、参数或数字。';

export const SELLER_DOCUMENT_VISION_TRANSCRIBE_OUTPUT_SCHEMA: OutputSchema = closedObject(
  {
    industry: boundedString(200, { description: '主行业（仅在本页明确体现时填写）' }),
    summary: boundedString(2000, { description: '80-150 字企业与主营产品简介（仅封面/简介页填写）' }),
    transcribedMarkdown: boundedString(20000, {
      description:
        '本页完整忠实纯 Markdown 转写（保留所有表格与列头单位、负号、±、空位 —、空格千分位与逗号小数；禁止 <sup>/<sub>/<br> HTML 标签）',
    }),
    products: boundedArray(
      25,
      closedObject(
        {
          name: boundedString(500, { description: '具体产品/型号名称（保留原文语言，排除目录/页眉/章节标题）' }),
          confidence: boundedNumber(0, 1),
        },
        ['name', 'confidence'],
      ),
    ),
  },
  ['transcribedMarkdown', 'products'],
);

export const SELLER_DOCUMENT_ANALYZE_OUTPUT_SCHEMA: OutputSchema = closedObject(
  {
    industry: boundedString(200, { description: '主行业（仅在画册明确体现时填写）' }),
    summary: boundedString(2000, { description: '80-150 字企业与主营产品简介（可选）' }),
    transcribedMarkdown: boundedString(20000, {
      description: '仅视觉模式：按本页原文忠实完整转写所有标题、型号、规格参数表（保留表头单位、负号、空位 —、空格千分位与逗号小数）、认证与交期为 Markdown',
    }),
    products: boundedArray(
      40,
      closedObject(
        {
          name: boundedString(500, { description: '具体产品/型号名称（保留原文语言，排除目录与章节标题）' }),
          description: boundedString(4000, { description: '一句话产品简述' }),
          attributes: closedObject(
            {
              moq: attributeValueSchema(),
              lead_time: attributeValueSchema(),
              materials: attributeValueSchema(),
              params: attributeValueSchema(),
              certifications: attributeValueSchema(),
            },
            [],
          ),
          evidence: boundedString(2000, { description: '支持该产品的原文逐字单行/表行片段' }),
          confidence: boundedNumber(0, 1),
        },
        ['name', 'confidence'],
      ),
    ),
    claims: boundedArray(
      40,
      closedObject(
        {
          chunkSeq: boundedNumber(0, 10000),
          type: boundedString(80, {
            description:
              'capability | certification | case | param | moq | lead_time | market | company_fact | value_prop',
          }),
          statement: boundedString(4000, { description: '包含具体型号（若有）、参数名、带符号精确数值与完整单位的事实陈述' }),
          quote: boundedString(2000, {
            description: '必须逐字连续摘自对应分块（或视觉模式 transcribedMarkdown）的单行或完整表行，用于服务端字节锚点核验',
          }),
          confidence: boundedNumber(0, 1),
        },
        ['chunkSeq', 'type', 'statement', 'quote', 'confidence'],
      ),
    ),
  },
  ['products', 'claims'],
);
