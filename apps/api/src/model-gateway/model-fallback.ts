/**
 * 跨通道模型自动降级链（Batch 1.4-A）：
 *
 * 结构化任务运行时负责按失败类型判断是否继续本链，平台出网围栏不使用本链。
 *
 * 治理护栏：
 *  - 默认关闭，需部署显式开启 `MODEL_CROSS_CHANNEL_FALLBACK_ENABLED=on` 或配置
 *    `MODEL_CROSS_CHANNEL_FALLBACKS_JSON`；
 *  - 终判任务（`discovery.qualify_fit`）严格受 `JUDGE_MODEL_ALLOWLIST` 约束，绝不降级到 flash 档；
 *  - 最多尝试 2 个跨通道备选模型，严格去重并排除当前失败主模型。
 */
import {
  isJudgeFinalVerdictTask,
  isJudgeModelAllowlisted,
  judgeAllowsFlash,
} from '../ai-tasks/judge-model-routing';
import {
  CANDIDATE_GATEWAY_VISION_TRANSPORTS,
  isVerifiedVendorWebSearchModel,
} from './model-transports';
import {
  ACQUISITION_WEB_SEARCH_MODELS,
  ACQUISITION_WEB_SEARCH_TASK,
  isAcquisitionWebSearchModel,
} from './acquisition-web-search-model';

export const MODEL_CROSS_CHANNEL_FALLBACK_ENABLED_ENV = 'MODEL_CROSS_CHANNEL_FALLBACK_ENABLED';
export const MODEL_CROSS_CHANNEL_FALLBACKS_JSON_ENV = 'MODEL_CROSS_CHANNEL_FALLBACKS_JSON';

const MAX_FALLBACK_CANDIDATES = 2;
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/u;

/** 默认跨渠道降级链。主模型由任务或部署配置选择。 */
export const DEFAULT_CROSS_CHANNEL_FALLBACKS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'claude-sonnet-5-5': Object.freeze(['gpt-6.2-sol', 'deepseek-flash']),
  'claude-sonnet-4-6': Object.freeze(['gpt-6.2-sol', 'deepseek-flash']),
  'gpt-6.2-sol': Object.freeze(['claude-sonnet-5-5']),
  'gpt-6-luna': Object.freeze(['deepseek-flash', 'gpt-6.2-sol']),
  'gemini-4-argon': Object.freeze(['gpt-6.2-sol', 'claude-sonnet-5-5']),
});

// Fable 5.2 is verified for vendor search, but rejects Chat JSON response_format
// and timed out on a structured Messages probe. Keep it off the text route.
const SOL_VENDOR_SEARCH_FALLBACKS = Object.freeze(['claude-fable-5-2', 'claude-sonnet-5-5']);

function parseEnvFallbackMap(raw: string | undefined): Record<string, readonly string[]> | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const out: Record<string, readonly string[]> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!MODEL_NAME_RE.test(key.trim()) || !Array.isArray(value)) continue;
      const clean = value
        .filter((item): item is string => typeof item === 'string' && MODEL_NAME_RE.test(item.trim()))
        .map((item) => item.trim());
      if (clean.length > 0) out[key.trim()] = Object.freeze(clean);
    }
    return out;
  } catch {
    return null;
  }
}

export function isCrossChannelFallbackEnabled(
  env: { readonly [key: string]: string | undefined } = process.env,
): boolean {
  const flag = (env[MODEL_CROSS_CHANNEL_FALLBACK_ENABLED_ENV] ?? '').trim().toLowerCase();
  if (flag === 'on' || flag === 'true' || flag === '1') return true;
  if (flag === 'off' || flag === 'false' || flag === '0') return false;
  return Boolean((env[MODEL_CROSS_CHANNEL_FALLBACKS_JSON_ENV] ?? '').trim());
}

/** 解析最多 2 个跨渠道备选。终判遵守白名单，联网和视觉调用分别核对所需传输。 */
export function resolveCrossChannelFallbackModels(
  requestedModel: string | undefined,
  taskId: string,
  env: { readonly [key: string]: string | undefined } = process.env,
  options?: { readonly requireVendorWebSearch?: boolean; readonly requireVision?: boolean },
): readonly string[] {
  const primary = (requestedModel ?? '').trim();
  if (!primary || !isCrossChannelFallbackEnabled(env)) return [];
  // PR-B3 / N2M: discovery.extract_directory_members & discovery.extract_page_person_contacts stay on
  // gpt-6.2-sol only (no Claude fallback until Anthropic output_config.format structured-output migration lands).
  // taxonomy.refine_naics: only the model compared on the fixed samples may answer; an uncompared
  // fallback answer is never trusted, so no cross-channel candidates even when fallback is enabled.
  if (
    taskId === 'discovery.extract_directory_members' ||
    taskId === 'discovery.extract_page_person_contacts' ||
    taskId === 'retrieval.answerability' ||
    taskId === 'taxonomy.refine_naics'
  ) {
    return [];
  }

  if (taskId === 'contact.read_image') {
    return primary === 'gpt-6.2-sol' && options?.requireVision && !options.requireVendorWebSearch
      ? ['gemini-3.8-flash'] : [];
  }

  // Only the compared cross-channel structured-output backup is eligible for taxonomy normalization.
  if (taskId === 'taxonomy.normalize' && primary === 'gpt-6.2-sol') {
    return options?.requireVendorWebSearch || options?.requireVision ? [] : ['gemini-3.8-flash'];
  }

  // B2-2: 经 52 页同输入三方实测，contact.find_decision_makers 首选 gpt-6.2-sol、开跨通道备用 deepseek-flash。
  if (taskId === 'contact.find_decision_makers' && primary === 'gpt-6.2-sol') {
    return options?.requireVendorWebSearch || options?.requireVision ? [] : ['deepseek-flash'];
  }

  const custom = parseEnvFallbackMap(env[MODEL_CROSS_CHANNEL_FALLBACKS_JSON_ENV]);
  if (taskId === ACQUISITION_WEB_SEARCH_TASK) {
    return [...new Set([...(custom?.[primary] ?? []), ...ACQUISITION_WEB_SEARCH_MODELS])]
      .filter(model => model !== primary && isAcquisitionWebSearchModel(model))
      .slice(0, MAX_FALLBACK_CANDIDATES);
  }
  const defaults = primary === 'gpt-6.2-sol' && options?.requireVendorWebSearch
    ? SOL_VENDOR_SEARCH_FALLBACKS
    : DEFAULT_CROSS_CHANNEL_FALLBACKS[primary];
  const rawList = custom?.[primary] ?? defaults ?? [];
  if (rawList.length === 0) return [];

  const enforceJudgeAllowlist = isJudgeFinalVerdictTask(taskId) && !judgeAllowsFlash(env);
  const requireWebSearch = options?.requireVendorWebSearch === true;
  const out: string[] = [];
  for (const candidate of rawList) {
    if (candidate === primary || out.includes(candidate)) continue;
    if (enforceJudgeAllowlist && !isJudgeModelAllowlisted(candidate)) continue;
    if (requireWebSearch && !isVerifiedVendorWebSearchModel(candidate)) continue;
    if (options?.requireVision && !Object.hasOwn(CANDIDATE_GATEWAY_VISION_TRANSPORTS, candidate)) continue;
    out.push(candidate);
    if (out.length >= MAX_FALLBACK_CANDIDATES) break;
  }
  return out;
}
