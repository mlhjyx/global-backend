import { parse } from 'csv-parse';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { normalizeIsoCountryCode } from '../common/iso3166-alpha3';
import { DIRECTORY_ADDRESS_HELPERS } from '../discovery/directory-card-address';
import { LEGAL_SUFFIX_MAP } from '../patents/patent-legal-forms-elf';
import { isNonCommercialBuyerName } from '../discovery/tender-buyer-filter';

/**
 * SAM.gov Contract Opportunities 公开数据抽取（`datagov` 分区，**keyless** `api_key=null` → 303 预签名 S3）。
 * 覆盖两类公告：
 *  - `Type='Sources Sought'`：联邦机构招标前市场调研信号（`US_FED_SOURCES_SOUGHT`）；
 *  - `Type='Award Notice'`：联邦合同中标公告，将中标的私营企业（Awardee + UEI + Award$ + NAICS + PSC + SetAside + Description + Link）
 *    建为候选买家并发出 `CONTRACT_AWARDED` 意图信号。
 *
 * 按 2026-12-07 负责人决定：放开读取 `Awardee` 与 `PrimaryContact* / SecondaryContact*` 联系官信息，
 * 联系人统一走联系人层落库并标注来源类型（`tender`），政府采购官邮箱（含 `.gov / .mil`）照常进入自动发信链路。
 *
 * CSV 体积大（全量活跃机会 ~100MB+）且 Description 列含内嵌换行/引号 → 流式解析（csv-parse），
 * 按发布日降序取有界样本（maxRecords），绝不无界囤全量。
 */

const SAM_CSV_URL =
  'https://sam.gov/api/prod/fileextractservices/v1/api/download/Contract%20Opportunities/datagov/ContractOpportunitiesFullCSV.csv?api_key=null';
const SOURCES_SOUGHT_TYPE = 'Sources Sought';
const AWARD_NOTICE_TYPE = 'Award Notice';
const DEFAULT_SINCE_DAYS = 120;
const DEFAULT_MAX_RECORDS = 500;
const FETCH_TIMEOUT_MS = 240_000; // 全量 CSV 大（~100MB+），宽超时；超时/网络错误经下方 fail-safe 抛给调用方（不崩进程）
const MAX_MATCHED_SCAN = 20_000; // 内存护栏：匹配行硬顶，触顶停扫 + 告警
const DAY_MS = 86_400_000;
const UA = 'Mozilla/5.0 (compatible; GlobalBot/1.0)';

/** SAM.gov 公告联系人（PrimaryContact / SecondaryContact）。 */
export interface SamContact {
  role: 'primary' | 'secondary';
  fullName?: string;
  title?: string;
  email?: string;
  phone?: string;
}

/** SAM Sources Sought 公告（保留既有字段，并补充 PSC / SetAside / Description / Contacts）。 */
export interface SamSourcesSought {
  noticeId: string; // 幂等锚（externalId）
  title: string;
  department: string; // Department/Ind.Agency
  subTier: string; // Sub-Tier（机构/局级 —— 买方身份主键）
  office: string; // Office
  postedDateIso: string | null; // occurredAt（归一 ISO）
  naicsCode: string; // 分类键
  responseDeadlineIso: string | null;
  classificationCode?: string; // PSC ClassificationCode
  setAside?: string; // SetASide / SetAside
  description?: string;
  popCountry?: string; // 履约地国别
  link?: string;
  contacts?: SamContact[];
}

/** SAM Award Notice（中标公告）：中标私营企业（Awardee）作为候选买家并触发 CONTRACT_AWARDED 信号。 */
export interface SamAwardNotice {
  noticeId: string;
  title: string;
  department: string;
  subTier: string;
  office: string;
  postedDateIso: string | null;
  awardDateIso?: string | null;
  naicsCode: string;
  classificationCode?: string; // PSC ClassificationCode
  setAside?: string; // SetASide / SetAside
  awardNumber?: string;
  awardAmount?: number; // Award$（数值，美元）
  awardeeName: string; // 清洗后的私营中标商名（已过滤政府/高校/军方/占位名与地址残渣）
  awardeeUei?: string; // Awardee UEI（12 位 SAM UEI）
  /** SAM.gov 发布国，与中标商注册国和履约地分别记录。 */
  publishingCountry: 'US';
  /** 注册国缺乏可靠证据时为 UNKNOWN，不能用作 ISO2。 */
  awardeeCountry: string;
  description?: string;
  /** 履约地国别（Place of Performance，不等于中标商注册国）。 */
  popCountry?: string;
  link?: string;
  contacts?: SamContact[];
}

export type SamOpportunityKind = 'sources_sought' | 'award';

export interface SamSearchParams {
  sinceDays?: number;
  maxRecords?: number;
}

export interface SamFetchOpportunitiesParams extends SamSearchParams {
  kinds?: readonly SamOpportunityKind[];
}

export interface SamOpportunitiesBatch {
  sourcesSought: SamSourcesSought[];
  awards: SamAwardNotice[];
}

/**
 * SAM 日期 → ISO（§8.6：防 Date.parse NaN 静默 0 分 + **防本地时区错位**）。
 * 绝不把无时区字面量丢给 `new Date()`、绝不用本地分量构造器（`new Date(y,m,d)`）——
 * 一律先把时区显式化为 Z（当 UTC）再解析。无法可靠归一 → null。
 */
export function samDateToIso(raw: string | undefined | null): string | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  // MM/DD/YYYY[ HH:mm[:ss]]（tz-less）→ 显式 UTC 构造（Date.UTC，绝不经本地时区）
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (us) {
    const ms = Date.UTC(
      Number(us[3]),
      Number(us[1]) - 1,
      Number(us[2]),
      Number(us[4] ?? 0),
      Number(us[5] ?? 0),
      Number(us[6] ?? 0),
    );
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  // ISO 日期[时间][时区]：T 或空格分隔；时区 = Z / ±HH / ±HHMM / ±HH:MM
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)(Z|[+-]\d{2}(?::?\d{2})?)?)?$/);
  if (m) {
    const date = m[1];
    const time = m[2] ?? '00:00:00';
    let tz = m[3];
    if (!tz) tz = 'Z';
    else if (tz !== 'Z') {
      const digits = tz.slice(1).replace(':', '');
      tz = `${tz[0]}${digits.slice(0, 2)}:${digits.slice(2, 4) || '00'}`;
    }
    const t = Date.parse(`${date}T${time}${tz}`);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  return null;
}

const BASIC_HTML_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  apos: "'",
});

// 单次扫描替换：`&amp;lt;` 只解一层得到 `&lt;`，不会被二次解成 `<`（CodeQL js/double-escaping）。
function decodeBasicHtmlEntities(input: string): string {
  return input.replace(
    /&(nbsp|amp|lt|gt|quot|#39|apos);/giu,
    (match, name: string) => BASIC_HTML_ENTITIES[name.toLowerCase()] ?? match,
  );
}

const STREET_SUFFIX_TOKEN =
  '(?:ST|STREET|RD|ROAD|AVE|AVENUE|BLVD|BOULEVARD|DR|DRIVE|CT|COURT|LN|LANE|WAY|HWY|HIGHWAY|PKWY|PARKWAY|PL|PLACE|CIR|CIRCLE|TER|TERRACE|TRL|TRAIL|PIKE|LOOP|SQ|SQUARE|EXPY|EXPRESSWAY|TPKE|TURNPIKE|FWY|FREEWAY|SUITE|STE|BLDG|BUILDING|FLOOR|FL)\\.?';

const TRAILING_DBA_ADDRESS_RE = new RegExp(
  `\\s+(?:D\\/?B\\/?A\\.?\\s*:?)\\s+(?:\\d{1,6}[A-Za-z]?(?:\\s+[A-Za-z])?\\s+.*|P\\.?\\s*O\\.?\\s*BOX\\b.*)$`,
  'iu',
);
const COMMA_ADDRESS_RE =
  /,\s*(?:\d{1,6}[A-Za-z]?(?:\s+[A-Za-z])?\s+[A-Za-z]|P\.?\s*O\.?\s*BOX\b).*$/iu;
const COMMALESS_STREET_ADDRESS_RE = new RegExp(
  `\\s+\\d{1,6}[A-Za-z]?(?:\\s+(?:[NSEW]\\.?|[A-Za-z]))?(?:\\s+[A-Za-z0-9'.-]+){1,5}\\s+${STREET_SUFFIX_TOKEN}(?:\\b.*|$)`,
  'iu',
);
const TRAILING_PO_BOX_RE = /\s+P\.?\s*O\.?\s*BOX\s+\d+.*$/iu;
const TRAILING_DUNS_OR_ID_PAREN_RE =
  /\s*\((?:(?:DUNS|D-U-N-S|UEI|CAGE)\s*[:#-]?\s*[A-Z0-9-]{4,15}|\d{6,13})\)\s*$/iu;
const RESIDUAL_ZIP_OR_ADDRESS_RE = new RegExp(
  `\\b\\d{5}-\\d{4}\\b|\\b[A-Z]{2}\\s+\\d{5}(?:-\\d{4})?\\b|^\\d{1,6}[A-Za-z]?\\s+[A-Za-z0-9'.-]+(?:\\s+[A-Za-z0-9'.-]+){0,4}\\s+${STREET_SUFFIX_TOKEN}\\b`,
  'iu',
);

// Reuse the SAM street vocabulary. Additional abbreviated street types and
// compass points overlap real country codes and cannot identify a country here.
const AMBIGUOUS_ADDRESS_END = new RegExp(
  '^(?:' + STREET_SUFFIX_TOKEN + '|PK|CR|TR|SR|BL|CV|SE|NE|NW|SW)$', 'u',
);
const STREET_OR_BOX_START = /^(?:\d+[A-Z]?(?:[-/]\d+)?\s|P\.?\s*O\.?\s+BOX\b)/iu;
const DEPARTMENT_END = /^(?:IT|AI|HR)$/u;
const UNIT_DESIGNATOR = /(?:^|,)\s*(?:SUITE|STE|BLDG|BUILDING|APT|UNIT|FLOOR|FL|RM|ROOM|DEPT|OFFICE|OFC)\.?\s*$/iu;

/** Country evidence comes from the awardee only, never the contracting office or PopCountry. */
export function resolveSamAwardeeCountry(rawAwardee: string | undefined | null): string {
  const lines = decodeBasicHtmlEntities(rawAwardee ?? '')
    .split(/<br\s*\/?>|\r?\n|\\n/iu)
    .map(line => line.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  const tail = lines.at(-1) ?? '';
  const stateZip = /(?:^|[\s,])([A-Z]{2})\s+\d{5}(?:-\d{4})?$/iu.exec(tail);
  if (stateZip && DIRECTORY_ADDRESS_HELPERS.US_STATES.has(stateZip[1]!.toUpperCase())) return 'US';

  const token = /(?:^|[\s,])([A-Z]{2,3})$/u.exec(tail)?.[1];
  if (!token) return 'UNKNOWN';
  const address = tail.slice(0, -token.length).trim();
  if (lines.length === 1) {
    // A bare business word can itself be ISO3 (IND, COM, CAN...). Require a
    // field boundary, postal evidence or a completed name such as "Ltd GBR".
    const preceding = address.split(/\s+/u).at(-1)?.replace(/\.$/u, '').toLowerCase();
    const separated = !address || address.includes(',') || /\b\d{4,6}$/u.test(address) ||
      (preceding && LEGAL_SUFFIX_MAP.has(preceding));
    if (token.length !== 3 || !separated) return 'UNKNOWN';
  }
  if (address) {
    if (UNIT_DESIGNATOR.test(address)) return 'UNKNOWN';
    if (token === 'USA') return 'US';
    if (DIRECTORY_ADDRESS_HELPERS.AMBIGUOUS_STATE_ABBR_SET.has(token) || AMBIGUOUS_ADDRESS_END.test(token) ||
        LEGAL_SUFFIX_MAP.has(token.toLowerCase()) || DEPARTMENT_END.test(token)) return 'UNKNOWN';
    if (STREET_OR_BOX_START.test(address) && !/,\s*\p{L}|\b[A-Z]{2}\s+\d{5}(?:-\d{4})?$/u.test(address)) {
      return 'UNKNOWN';
    }
  }
  return normalizeIsoCountryCode(token) ?? 'UNKNOWN';
}

/**
 * 清洗 SAM Awardee 名称：
 * 历史 FBO 迁移数据常把街道地址、DBA 街道、门牌号后缀（如 `3990A` / `3990 A`）或 `(DUNS ...)` 拼在公司名后面。
 * 清洗后若仍残留美国邮编/街道地址特征或属于占位符/政府高校等非商业主体，一律返回空串。
 */
export function cleanSamAwardeeName(raw: string | undefined | null): string {
  if (!raw) return '';
  let text = decodeBasicHtmlEntities(raw)
    .split(/<br\s*\/?>|\r?\n|\\n/iu)[0] ?? '';
  text = text.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ').trim();
  // 去掉 `DBA <街道门牌号...>` 拼段（保留合法的 `DBA <公司名>`）。
  text = text.replace(TRAILING_DBA_ADDRESS_RE, '');
  // 去掉末尾逗号后紧跟街道门牌号（含 `3990A` / `3990 A`）或 PO BOX 的地址拼段。
  text = text.replace(COMMA_ADDRESS_RE, '');
  // 去掉无逗号的尾部街道地址（如 `Fastenal 2207 E Oglethorpe Blvd Albany GA 31705`）。
  text = text.replace(COMMALESS_STREET_ADDRESS_RE, '');
  // 去掉无逗号的尾部 PO BOX。
  text = text.replace(TRAILING_PO_BOX_RE, '');
  // 去掉末尾 DUNS / UEI / CAGE 括号，如 `(011519113)` / `(DUNS 613251024)`。
  text = text.replace(TRAILING_DUNS_OR_ID_PAREN_RE, '');
  text = text.replace(/\s+/gu, ' ').replace(/[,;:\-–—]+\s*$/u, '').trim();
  if (!text || RESIDUAL_ZIP_OR_ADDRESS_RE.test(text) || isNonCommercialBuyerName(text)) {
    return '';
  }
  return text;
}

/** 解析 `Award$` 金额字段（如 `"$1,250,000.50"` / `"450000"`），非负有限数才返回。 */
export function parseSamAwardAmount(raw: string | number | undefined | null): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  }
  const s = (raw ?? '').trim();
  if (!s) return undefined;
  const cleaned = s.replace(/^(?:USD|US\$|\$)\s*/iu, '').replace(/[$,\s]/gu, '');
  if (!/^\d+(?:\.\d+)?$/u.test(cleaned)) return undefined;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** 清洗公告描述（去 HTML 标签、压缩空白并截断至有界长度）。 */
export function cleanSamDescription(raw: string | undefined | null, maxLen = 2000): string | undefined {
  if (!raw) return undefined;
  const text = decodeBasicHtmlEntities(raw.replace(/<br\s*\/?>/giu, ' ').replace(/<[^>]+>/gu, ' '))
    .replace(/\s+/gu, ' ')
    .trim();
  if (!text) return undefined;
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function firstCsvValue(row: Record<string, string>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = (row[key] ?? '').trim();
    if (val) return val;
  }
  return '';
}

function parseSamContactsFromCsvRow(row: Record<string, string>): SamContact[] {
  const out: SamContact[] = [];
  const specs: ReadonlyArray<{
    role: 'primary' | 'secondary';
    titleKeys: readonly string[];
    nameKeys: readonly string[];
    emailKeys: readonly string[];
    phoneKeys: readonly string[];
  }> = [
    {
      role: 'primary',
      titleKeys: ['PrimaryContactTitle'],
      nameKeys: ['PrimaryContactFullname', 'PrimaryContactFullName'],
      emailKeys: ['PrimaryContactEmail'],
      phoneKeys: ['PrimaryContactPhone'],
    },
    {
      role: 'secondary',
      titleKeys: ['SecondaryContactTitle'],
      nameKeys: ['SecondaryContactFullname', 'SecondaryContactFullName'],
      emailKeys: ['SecondaryContactEmail'],
      phoneKeys: ['SecondaryContactPhone'],
    },
  ];
  for (const spec of specs) {
    const fullName = firstCsvValue(row, spec.nameKeys) || undefined;
    const title = firstCsvValue(row, spec.titleKeys) || undefined;
    const email = firstCsvValue(row, spec.emailKeys) || undefined;
    const phone = firstCsvValue(row, spec.phoneKeys) || undefined;
    if (!fullName && !email && !phone) continue;
    out.push({
      role: spec.role,
      ...(fullName ? { fullName } : {}),
      ...(title ? { title } : {}),
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
    });
  }
  return out;
}

/** 单 CSV 行 → SamSourcesSought（保持原有字段兼容，同时读取 PSC / SetAside / Description / Contacts）。 */
export function mapSamRow(row: Record<string, string>): SamSourcesSought {
  const g = (k: string): string => (row[k] ?? '').trim();
  const classificationCode = g('ClassificationCode') || undefined;
  const setAside = firstCsvValue(row, ['SetASide', 'SetAside', 'SetASideCode']) || undefined;
  const description = cleanSamDescription(row['Description']);
  const contacts = parseSamContactsFromCsvRow(row);
  return {
    noticeId: g('NoticeId'),
    title: g('Title'),
    department: g('Department/Ind.Agency'),
    subTier: g('Sub-Tier'),
    office: g('Office'),
    postedDateIso: samDateToIso(row['PostedDate']),
    naicsCode: g('NaicsCode'),
    responseDeadlineIso: samDateToIso(row['ResponseDeadLine']),
    ...(classificationCode ? { classificationCode } : {}),
    ...(setAside ? { setAside } : {}),
    ...(description ? { description } : {}),
    popCountry: normalizeIsoCountryCode(g('PopCountry')),
    link: g('Link') || undefined,
    ...(contacts.length ? { contacts } : {}),
  };
}

/** 单 CSV 行 → SamAwardNotice（Type='Award Notice'）。 */
export function mapSamAwardRow(row: Record<string, string>): SamAwardNotice {
  const g = (k: string): string => (row[k] ?? '').trim();
  const classificationCode = g('ClassificationCode') || undefined;
  const setAside = firstCsvValue(row, ['SetASide', 'SetAside', 'SetASideCode']) || undefined;
  const awardNumber = g('AwardNumber') || undefined;
  const awardAmount = parseSamAwardAmount(firstCsvValue(row, ['Award$', 'AwardAmount']));
  const rawAwardee = firstCsvValue(row, ['Awardee', 'AwardeeName']);
  const awardeeName = cleanSamAwardeeName(rawAwardee);
  const awardeeCountry = normalizeIsoCountryCode(firstCsvValue(row, [
    'AwardeeCountryCode', 'AwardeeCountry', 'Awardee Country Code', 'Awardee Country',
  ])) ?? resolveSamAwardeeCountry(rawAwardee);
  const awardeeUei =
    firstCsvValue(row, ['AwardeeUEI', 'Awardee UEI', 'AwardeeUei', 'AwardeeUEISAM']) || undefined;
  const awardDateIso = samDateToIso(row['AwardDate']);
  const description = cleanSamDescription(row['Description']);
  const contacts = parseSamContactsFromCsvRow(row);
  return {
    noticeId: g('NoticeId'),
    title: g('Title'),
    department: g('Department/Ind.Agency'),
    subTier: g('Sub-Tier'),
    office: g('Office'),
    postedDateIso: samDateToIso(row['PostedDate']),
    ...(awardDateIso ? { awardDateIso } : {}),
    naicsCode: g('NaicsCode'),
    ...(classificationCode ? { classificationCode } : {}),
    ...(setAside ? { setAside } : {}),
    ...(awardNumber ? { awardNumber } : {}),
    ...(awardAmount !== undefined ? { awardAmount } : {}),
    awardeeName,
    ...(awardeeUei ? { awardeeUei } : {}),
    publishingCountry: 'US',
    awardeeCountry,
    ...(description ? { description } : {}),
    popCountry: normalizeIsoCountryCode(g('PopCountry')),
    link: g('Link') || undefined,
    ...(contacts.length ? { contacts } : {}),
  };
}

function compareByPostedDateDesc(
  a: { postedDateIso: string | null },
  b: { postedDateIso: string | null },
): number {
  const x = a.postedDateIso ?? '';
  const y = b.postedDateIso ?? '';
  return x < y ? 1 : x > y ? -1 : 0;
}

/**
 * 单遍流式读取 SAM.gov 公开 CSV，同时抽取请求的公告类别（`sources_sought` / `award`）。
 * fail-safe：网络/解析失败抛给调用方（tool→broker）处置，绝不让未捕获流错误崩进程。
 */
export async function fetchSamOpportunities(
  params?: SamFetchOpportunitiesParams,
): Promise<SamOpportunitiesBatch> {
  const sinceDays = params?.sinceDays ?? DEFAULT_SINCE_DAYS;
  const maxRecords = params?.maxRecords ?? DEFAULT_MAX_RECORDS;
  const kinds = new Set<SamOpportunityKind>(params?.kinds ?? ['sources_sought', 'award']);
  const wantSourcesSought = kinds.has('sources_sought');
  const wantAwards = kinds.has('award');
  if (!wantSourcesSought && !wantAwards) return { sourcesSought: [], awards: [] };

  const cutoffMs = Date.now() - sinceDays * DAY_MS;
  const res = await fetch(SAM_CSV_URL, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: 'follow', // 303 → 预签名 S3
  });
  if (!res.ok || !res.body) throw new Error(`sam.gov CSV ${res.status}`);

  const parser = parse({
    columns: true, // 首行表头 → 行对象（键名匹配列）
    relax_quotes: true, // 容忍不规范引号（SAM 数据偶有）
    relax_column_count: true, // 容忍列数抖动
    skip_records_with_error: true, // 单坏行跳过不整体崩
    bom: true,
  });
  const nodeStream = Readable.fromWeb(res.body as unknown as NodeWebReadableStream);
  nodeStream.on('error', (e) => parser.destroy(e instanceof Error ? e : new Error(String(e))));
  nodeStream.pipe(parser);

  const sourcesSought: SamSourcesSought[] = [];
  const awards: SamAwardNotice[] = [];
  let truncated = false;
  try {
    for await (const row of parser as AsyncIterable<Record<string, string>>) {
      const rowType = (row['Type'] ?? '').trim();
      if (wantSourcesSought && rowType === SOURCES_SOUGHT_TYPE) {
        const mapped = mapSamRow(row);
        if (mapped.postedDateIso && new Date(mapped.postedDateIso).getTime() < cutoffMs) continue;
        sourcesSought.push(mapped);
      } else if (wantAwards && rowType === AWARD_NOTICE_TYPE) {
        const mapped = mapSamAwardRow(row);
        if (!mapped.awardeeName) continue;
        const dateIso = mapped.awardDateIso ?? mapped.postedDateIso;
        if (dateIso && new Date(dateIso).getTime() < cutoffMs) continue;
        awards.push(mapped);
      } else {
        continue;
      }
      if (sourcesSought.length + awards.length >= MAX_MATCHED_SCAN) {
        truncated = true;
        break;
      }
    }
  } catch (e) {
    throw new Error(`sam.gov CSV 下载/解析失败: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  } finally {
    nodeStream.destroy();
  }
  if (truncated) {
    console.warn(
      `[sam-api] 匹配 SAM 公告触内存护栏上限(${MAX_MATCHED_SCAN})，停扫——更旧的可能被截断（记档：改走每日 delta）`,
    );
  }
  sourcesSought.sort(compareByPostedDateDesc);
  awards.sort((a, b) => {
    const x = a.awardDateIso ?? a.postedDateIso ?? '';
    const y = b.awardDateIso ?? b.postedDateIso ?? '';
    return x < y ? 1 : x > y ? -1 : 0;
  });
  return {
    sourcesSought: sourcesSought.slice(0, maxRecords),
    awards: awards.slice(0, maxRecords),
  };
}

/**
 * 拉取近期 Sources Sought（keyless CSV → 流式过滤）。保留既有签名与行为。
 */
export async function fetchSourcesSought(params?: SamSearchParams): Promise<SamSourcesSought[]> {
  const batch = await fetchSamOpportunities({ ...params, kinds: ['sources_sought'] });
  return batch.sourcesSought;
}

/**
 * 拉取近期 Award Notice（keyless CSV → 流式过滤），用于中标私营企业买家发现与 CONTRACT_AWARDED 信号摄取。
 */
export async function fetchAwardNotices(params?: SamSearchParams): Promise<SamAwardNotice[]> {
  const batch = await fetchSamOpportunities({ ...params, kinds: ['award'] });
  return batch.awards;
}
