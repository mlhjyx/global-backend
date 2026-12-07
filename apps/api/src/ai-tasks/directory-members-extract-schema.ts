import {
  boundedArray,
  boundedString,
  closedObject,
  type OutputSchema,
} from './task-schema-bounds';
import { wrapUntrustedWebContent } from '../model-gateway/untrusted-content';
import type { ReasoningEffort } from '../model-gateway/types';

export const DIRECTORY_MEMBERS_EXTRACT_TASK_ID = 'discovery.extract_directory_members' as const;
export const DIRECTORY_MEMBERS_EXTRACT_PROJECTION_SCHEMA =
  'discovery-extract-directory-members/v1' as const;

/**
 * Candidate models for S6 ⑧ Scheme B directory member extraction (final production
 * primary/fallback routing will be selected after PR-B3 recorded benchmark comparison).
 * Operators can configure routing via `MODEL_ACQUISITION_TASK_MODELS` without code changes.
 */
export const DIRECTORY_MEMBERS_EXTRACT_CANDIDATE_MODELS = Object.freeze([
  'gpt-6.2-sol',
  'claude-sonnet-5-5',
] as const);

export const DIRECTORY_MEMBERS_EXTRACT_DEFAULT_REASONING_EFFORT: ReasoningEffort = 'low';

export const DIRECTORY_MEMBERS_LIST_KINDS = [
  'association_members',
  'trade_fair_exhibitors',
  'industry_directory',
  'other',
] as const;

export type DirectoryMembersListKind = (typeof DIRECTORY_MEMBERS_LIST_KINDS)[number];

export interface RawDirectoryModelContact {
  readonly full_name: string;
  readonly name_anchor: string;
  readonly title?: string;
  readonly title_anchor?: string;
  readonly email?: string;
  readonly email_anchor?: string;
  readonly phone?: string;
  readonly phone_anchor?: string;
}

export interface RawDirectoryModelChannel {
  readonly channel: 'email' | 'phone';
  readonly value: string;
  readonly anchor: string;
}

export interface RawDirectoryModelAddress {
  readonly raw: string;
  readonly anchor: string;
}

export interface RawDirectoryModelMember {
  readonly name: string;
  readonly name_anchor: string;
  readonly website_url?: string;
  readonly website_anchor?: string;
  readonly detail_url?: string;
  readonly detail_anchor?: string;
  readonly contacts?: readonly RawDirectoryModelContact[];
  readonly channels?: readonly RawDirectoryModelChannel[];
  readonly address?: RawDirectoryModelAddress;
  readonly business_evidence?: string;
}

export interface RawDirectoryModelResponse {
  readonly is_directory: boolean;
  readonly list_kind?: DirectoryMembersListKind;
  readonly has_next_page?: boolean;
  readonly members: readonly RawDirectoryModelMember[];
}

export const DIRECTORY_MEMBERS_EXTRACT_DESCRIPTION =
  '从协会或行业名录网页的保真文本分块中，按页面从上到下原顺序逐字抽取全部会员企业及其官网、站内详情页链接、具名自然人联系人、企业联系渠道与原始办公地址，并为每个字段提供对应的原文锚点（*_anchor）。铁律：所有字段与锚点必须逐字原样复制自给定文本，禁止编造、翻译、改写邮编空格或横杠、补全未写出的国家或公司后缀；禁止从邮箱域名反推官网；禁止将传真号当电话；禁止抽取协会主办方/秘书处联系方式、筛选栏或导航文案；页面未明确写出自然人姓名时禁止猜测人名，将所有邮箱与电话放入 channels。';

export const DIRECTORY_MEMBERS_EXTRACT_OUTPUT_SCHEMA: OutputSchema = closedObject(
  {
    is_directory: { type: 'boolean', description: '当前分块是否属于多企业名录/会员列表页' },
    list_kind: boundedString(80, {
      enum: [...DIRECTORY_MEMBERS_LIST_KINDS],
      description: '名录类型：association_members | trade_fair_exhibitors | industry_directory | other',
    }),
    has_next_page: { type: 'boolean', description: '页面是否存在下一页/分页导航' },
    members: boundedArray(
      64,
      closedObject(
        {
          name: boundedString(300, {
            description: '会员企业名称（逐字保留原文，不翻译、不补后缀）',
          }),
          name_anchor: boundedString(360, {
            description: '包含该会员名称的原文连续片段（逐字复制自给定文本）',
          }),
          website_url: boundedString(1024, {
            description: '该会员明确列出的外部官网 URL 或域名（禁止从邮箱域名反推）',
          }),
          website_anchor: boundedString(400, {
            description: '包含该官网 URL 或域名的原文锚点片段',
          }),
          detail_url: boundedString(1024, {
            description: '该会员在名录站内的详情页 URL（仅当原文明确出现）',
          }),
          detail_anchor: boundedString(400, {
            description: '包含该站内详情页链接的原文锚点片段',
          }),
          contacts: boundedArray(
            20,
            closedObject(
              {
                full_name: boundedString(200, {
                  description: '页面明确写出的自然人姓名（未明确写出自然人姓名时不得猜测）',
                }),
                name_anchor: boundedString(300, {
                  description: '包含该自然人姓名的原文锚点片段',
                }),
                title: boundedString(200, {
                  description: '该自然人的职务原文（仅当原文明确出现）',
                }),
                title_anchor: boundedString(300, {
                  description: '包含该职务的原文锚点片段',
                }),
                email: boundedString(320, {
                  description: '归属于该自然人的邮箱（仅当原文明确出现）',
                }),
                email_anchor: boundedString(300, {
                  description: '包含该邮箱的原文锚点片段',
                }),
                phone: boundedString(80, {
                  description: '归属于该自然人的电话号码（严禁抽取传真号）',
                }),
                phone_anchor: boundedString(300, {
                  description: '包含该电话号码的原文锚点片段',
                }),
              },
              ['full_name', 'name_anchor'],
            ),
          ),
          channels: boundedArray(
            20,
            closedObject(
              {
                channel: boundedString(16, {
                  enum: ['email', 'phone'],
                  description: '渠道类型：email | phone',
                }),
                value: boundedString(320, {
                  description: '公司级或无具名联系邮箱/电话（严禁抽取传真号）',
                }),
                anchor: boundedString(300, {
                  description: '包含该邮箱或电话的原文锚点片段',
                }),
              },
              ['channel', 'value', 'anchor'],
            ),
          ),
          address: closedObject(
            {
              raw: boundedString(600, {
                description:
                  '逐字复制的原始办公地址；若表格把邮编与街道分在不同列，按原文先后顺序用换行连接（最多 6 行），不含邮箱/URL/电话/传真',
              }),
              anchor: boundedString(600, {
                description: '包含该地址的原文锚点片段',
              }),
            },
            ['raw', 'anchor'],
          ),
          business_evidence: boundedString(300, {
            description: '该会员主营产品或业务角色的原文短句（可选，不含个人联系信息）',
          }),
        },
        ['name', 'name_anchor'],
      ),
    ),
  },
  ['is_directory', 'members'],
);

/**
 * Fixed system instructions placed at the top of every prompt with zero tenant-specific
 * filter injection to maximize gateway prompt-cache reuse and prevent cherry-picking.
 */
export const DIRECTORY_MEMBERS_EXTRACT_SYSTEM_PROMPT = [
  '你是名录会员逐字抽取器。请严格按页面从上到下的原顺序，抽取当前文本分块内列出的全部会员企业及其明确公开的官网、详情页链接、具名联系人、联系渠道和原始地址。',
  '硬性规则：',
  '1. 严格保序与逐字照抄：按原文出现顺序完整抽取分块内所有会员（不要只抽前几家或按偏好挑拣）；所有字段值与对应的 *_anchor 必须原样复制自给定文本，不得翻译、不得改写邮编空格或横杠、不得补全未写出的国家或公司后缀。',
  '2. 逐字段原文锚点：每给出一个可选字段（website_url、detail_url、title、email、phone、channel、address.raw），都必须同时提供该会员原文区段内包含该字段的对应 *_anchor 片段；未明确出现的字段一律省略。',
  '3. 无名邮箱绝不猜人名：卡片未明确写出自然人姓名时，contacts 留空数组或省略，将所有邮箱（即使呈 first.last@ 形态）和电话一律放入 channels[]。',
  '4. 严禁邮箱反推官网：website_url 只能取页面明确写出的外部网址或外链 URL，严禁从邮箱的 @domain 倒推网址；站内会员详情链接只填 detail_url。',
  '5. 传真与协会噪声硬排除：带 Fax / Telefax / Faks / Télécopie / Facsímil / ファックス / 팩스 / 传真 标签的号码一律不抽；协会主办方/秘书处联系方式、分类筛选栏、搜索框提示和页脚信息一律不抽。',
  '6. 地址只出逐字原文：仅抽取办公/工厂地址原文到 address.raw，不要拆分国家/城市，不要把邮箱、网址、电话或传真混入地址；若表格把邮编列与街道列分开，按原文先后顺序用换行符连接为最多 6 行的 address.raw。',
].join('\n');

export interface BuildDirectoryMembersPromptInput {
  readonly pageUrl: string;
  readonly chunkText: string;
  readonly chunkIndex?: number;
  readonly chunkCount?: number;
}

/**
 * Build the user prompt for a single verbatim directory text chunk.
 * Intentionally excludes seller/tenant ICP filters so only public webpage text is sent.
 */
export function buildDirectoryMembersExtractionPrompt(
  input: BuildDirectoryMembersPromptInput,
): string {
  const chunkMeta =
    input.chunkIndex !== undefined && input.chunkCount !== undefined && input.chunkCount > 1
      ? `（第 ${input.chunkIndex + 1}/${input.chunkCount} 块）`
      : '';
  return [
    DIRECTORY_MEMBERS_EXTRACT_SYSTEM_PROMPT,
    '',
    `名录公开页面${chunkMeta}（URL: ${input.pageUrl}）：`,
    wrapUntrustedWebContent(input.pageUrl, input.chunkText),
  ].join('\n');
}

export interface DirectoryMembersModelRoutingConfig {
  readonly taskId: typeof DIRECTORY_MEMBERS_EXTRACT_TASK_ID;
  readonly durableResultSchema: typeof DIRECTORY_MEMBERS_EXTRACT_PROJECTION_SCHEMA;
  readonly model: string;
  readonly candidateModels: readonly (typeof DIRECTORY_MEMBERS_EXTRACT_CANDIDATE_MODELS)[number][];
  readonly reasoningEffort: ReasoningEffort;
  readonly cacheable: false;
  readonly configuredViaOverride: boolean;
}

/**
 * Resolve configurable model routing for `discovery.extract_directory_members`
 * without executing any network or model calls.
 */
export function resolveDirectoryMembersModelRouting(
  env: NodeJS.ProcessEnv = process.env,
): DirectoryMembersModelRoutingConfig {
  const rawOverrides = (env.MODEL_ACQUISITION_TASK_MODELS ?? '').trim();
  let taskOverride: string | undefined;
  if (rawOverrides) {
    try {
      const parsed = JSON.parse(rawOverrides) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const candidate = (parsed as Record<string, unknown>)[DIRECTORY_MEMBERS_EXTRACT_TASK_ID];
        if (typeof candidate === 'string' && candidate.trim()) {
          taskOverride = candidate.trim();
        }
      }
    } catch {
      // Ignore malformed JSON override; fall back to tier default.
    }
  }
  const tierDefault = env.MODEL_ACQUISITION_REASONING_MODEL?.trim() || 'deepseek-flash';
  return {
    taskId: DIRECTORY_MEMBERS_EXTRACT_TASK_ID,
    durableResultSchema: DIRECTORY_MEMBERS_EXTRACT_PROJECTION_SCHEMA,
    model: taskOverride ?? tierDefault,
    candidateModels: DIRECTORY_MEMBERS_EXTRACT_CANDIDATE_MODELS,
    reasoningEffort: DIRECTORY_MEMBERS_EXTRACT_DEFAULT_REASONING_EFFORT,
    cacheable: false,
    configuredViaOverride: taskOverride !== undefined,
  };
}
