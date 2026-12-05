import type { LeadPackageSignalItem } from './enrichment-signal-projection';

/**
 * 信号驱动的外联破冰首句生成器（Phase 3 Track 3B）。
 *
 * 严格约束：
 * - 只复述有证据的公开事实，证据不足时省略建议；
 * - 零 PII：彻底剥离邮箱、电话与个人领英 `/in/` 链接，绝不猜测或提及自然人姓名；
 * - 安全链接：仅保留 `https://` URL，其余（`http:`/`javascript:`/`data:` 等）置为 `null`。
 */

export interface SignalIcebreakerSuggestion {
  readonly signalType: string;
  readonly signalTitle: string;
  readonly signalUrl: string | null;
  readonly detectedAt: string;
  readonly openerZh: string;
  readonly openerEn: string;
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu;
const PHONE_RE = /(?:\+?\d[\d\s().-]{7,18}\d)/gu;
const PERSONAL_LINKEDIN_RE = /https?:\/\/(?:[\w-]+\.)?linkedin\.com\/in\/[^\s,;)"]+/giu;

function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if ((host === 'linkedin.com' || host.endsWith('.linkedin.com')) && /^\/in\//iu.test(parsed.pathname)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function scrubPiiText(raw: string, maxLen = 140): string {
  return raw
    .replace(PERSONAL_LINKEDIN_RE, '')
    .replace(EMAIL_RE, '')
    .replace(PHONE_RE, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizeSignalType(signal: LeadPackageSignalItem): string {
  const raw = (signal.type ?? '').trim().toUpperCase();
  if (raw) return raw;
  if (signal.provider === 'rsshub' || signal.provider === 'rss') return 'NEWS_MENTION';
  return '';
}

function buildSignalReference(
  signal: LeadPackageSignalItem,
  companyName: string,
  observedOn: string,
  signalUrl: string | null,
): Pick<SignalIcebreakerSuggestion, 'signalType' | 'signalTitle' | 'openerZh' | 'openerEn'> | null {
  const signalType = normalizeSignalType(signal);
  const title = scrubPiiText(signal.title ?? '', 120);
  const refZh = title ? `（${title}）` : '';
  const refEn = title && /^[\x20-\x7E]+$/u.test(title) ? ` (“${title}”)` : '';

  switch (signalType) {
    case 'TENDER_AWARDED':
      return {
        signalType,
        signalTitle: title || '公开中标公告',
        openerZh: `我看到一则提及 ${companyName} 的公开中标公告${refZh}。`,
        openerEn: `I came across a public award notice that mentions ${companyName}${refEn}.`,
      };
    case 'TENDER_PUBLISHED':
      return {
        signalType,
        signalTitle: title || '公开招标公告',
        openerZh: `我看到一则与 ${companyName} 有关的公开招标公告${refZh}。`,
        openerEn: `I came across a public tender notice associated with ${companyName}${refEn}.`,
      };
    case 'SOURCING_OPENED':
      if (!signalUrl) return null;
      return {
        signalType,
        signalTitle: title || '公开寻源信息',
        openerZh: `我看到与 ${companyName} 有关的公开寻源信息${refZh}。`,
        openerEn: `I came across public sourcing information associated with ${companyName}${refEn}.`,
      };
    case 'JOB_POSTING':
    case 'HIRING_UP':
    case 'HIRING_BUYING_ROLE': {
      // For enrichment rows, the excerpt holds observed job titles. The headline can contain only a count.
      const isEnrichment = signal.provider === 'structured_harvest' || signal.provider === 'digital_footprint';
      if (signalType !== 'JOB_POSTING' && !isEnrichment) return null;
      const jobTitles = signalType === 'JOB_POSTING' ? title : scrubPiiText(signal.excerpt ?? '', 120);
      if (!jobTitles) return null;
      return {
        signalType: 'JOB_POSTING',
        signalTitle: jobTitles,
        openerZh: `我在 ${observedOn} 查阅 ${companyName} 的公开招聘信息时，看到其中列出了「${jobTitles}」岗位。`,
        openerEn: `On ${observedOn}, I saw “${jobTitles}” listed in the public recruitment information for ${companyName}.`,
      };
    }
    case 'NEWS_MENTION':
      return {
        signalType,
        signalTitle: title || '公开报道',
        openerZh: `我看到一则提及 ${companyName} 的公开报道${refZh}。`,
        openerEn: `I came across a public report mentioning ${companyName}${refEn}.`,
      };
    default:
      // Page observations don't carry a dated diff. An ad pixel alone doesn't establish a campaign.
      return null;
  }
}

export function buildSignalIcebreakers(input: {
  readonly companyName: string;
  readonly signals: readonly LeadPackageSignalItem[];
  readonly maxSuggestions?: number;
}): readonly SignalIcebreakerSuggestion[] {
  const max = Math.max(0, Math.min(5, input.maxSuggestions ?? 3));
  if (max === 0 || !input.signals || input.signals.length === 0) return [];

  const companyName = scrubPiiText(input.companyName || '贵司', 120) || '贵司';
  const sorted = input.signals
    .map((signal) => ({ signal, observedAt: Date.parse(signal.at) }))
    // RSS uses epoch zero when the source does not supply a date.
    .filter(({ observedAt }) => Number.isFinite(observedAt) && observedAt !== 0)
    .sort((a, b) => b.observedAt - a.observedAt);
  const seen = new Set<string>();
  const out: SignalIcebreakerSuggestion[] = [];

  for (const { signal, observedAt } of sorted) {
    const signalUrl = safeHttpsUrl(signal.url);
    const observedOn = new Date(observedAt).toISOString().slice(0, 10);
    const reference = buildSignalReference(signal, companyName, observedOn, signalUrl);
    if (!reference) continue;

    const dedupeKey = `${reference.signalType}\n${signalUrl ?? ''}\n${reference.signalTitle.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    out.push(
      Object.freeze({
        ...reference,
        signalUrl,
        detectedAt: signal.at,
        openerZh: `${reference.openerZh}如果贵司正在评估供应商，是否方便让我发一份产品资料供参考？`,
        openerEn: `${reference.openerEn} If you are evaluating suppliers, would it be useful if I shared our product information?`,
      }),
    );
    if (out.length >= max) break;
  }

  return Object.freeze(out);
}
