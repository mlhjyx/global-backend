/**
 * Wave 4 I5：外部供应商健康与余额红灯巡检（ProviderHealthSweep）类型与静态目录。
 *
 * 严格零密钥原则：所有 DTO 只承载脱敏状态、余额计数、人民币（¥）估值与 24h 错误统计，
 * 绝不出现 API Key、Token 或携带查询密钥的完整 URL。
 */

export type ProviderHealthSeverity = 'green' | 'warn' | 'red';

export type ProviderProbeStatus =
  | 'ok'
  | 'degraded'
  | 'error'
  | 'skipped_disabled'
  | 'skipped_unconfigured'
  | 'unsupported';

export type ProviderCategory =
  | 'email_verifier'
  | 'email_finder'
  | 'search'
  | 'model_gateway'
  | 'crawler'
  | 'registry'
  | 'other';

export interface ProviderTelemetry24h {
  http402Count: number;
  http429Count: number;
  http5xxCount: number;
  circuitOpenCount: number;
  totalErrors: number;
  totalCalls: number;
}

export interface ProviderFailoverHint {
  fallbackProviderKey: string | null;
  fallbackAvailable: boolean;
  zhHint: string;
}

export interface ProviderHealthItem {
  key: string;
  displayName: string;
  category: ProviderCategory;
  enabled: boolean;
  configured: boolean;
  severity: ProviderHealthSeverity;
  probeStatus: ProviderProbeStatus;
  probeLatencyMs: number | null;
  remainingCredits: number | null;
  remainingUnit: 'credits' | 'calls' | null;
  estimatedRemainingCalls: number | null;
  unitCostCny: number | null;
  estimatedRemainingValueCny: number | null;
  circuitStatus: 'CLOSED' | 'HALF_OPEN' | 'OPEN';
  circuitOpenedAt: string | null;
  telemetry24h: ProviderTelemetry24h;
  failoverHint: ProviderFailoverHint | null;
  zhSummary: string;
  checkedAt: string;
}

export interface SanctionsSourceHealthItem {
  key: string;
  label: string;
  enabled: boolean;
  severity: ProviderHealthSeverity;
  lastFetchStatus: string | null;
  recordCount: number | null;
  publishDate: string | null;
  lastRefreshedAt: string | null;
  staleDays: number | null;
  zhSummary: string;
}

export interface ProviderHealthSummary {
  overallSeverity: ProviderHealthSeverity;
  totalProviders: number;
  enabledProviders: number;
  greenCount: number;
  warnCount: number;
  redCount: number;
  sanctionsTotal: number;
  sanctionsGreenCount: number;
  sanctionsWarnCount: number;
  sanctionsRedCount: number;
  totalHttp402Last24h: number;
  totalHttp429Last24h: number;
  totalHttp5xxLast24h: number;
  totalCircuitOpenLast24h: number;
  zhHeadline: string;
}

export interface ProviderHealthSnapshot {
  checkedAt: string;
  fromCache: boolean;
  cacheTtlSeconds: number;
  telemetryScope: 'workspace' | 'platform_circuit_only';
  workspaceId: string | null;
  fxRateCnyPerUsd: number;
  summary: ProviderHealthSummary;
  providers: ProviderHealthItem[];
  sanctions: SanctionsSourceHealthItem[];
}

export interface ProviderDescriptor {
  readonly key: string;
  readonly displayName: string;
  readonly category: ProviderCategory;
  readonly envVar: string | null;
  readonly defaultUnitCostMicrousd: number | null;
  readonly supportsLiveProbe: boolean;
  /** 基础设施服务不依赖 data_provider 表开关，默认视为启用。 */
  readonly infraAlwaysEnabled?: boolean;
  /** 当 data_provider 表无对应行（如默认搜索执行器 serper/exa/brave）时，按是否已配置凭据决定启用状态。 */
  readonly enableWhenConfiguredWithoutDbRow?: boolean;
  readonly warnCreditsThreshold?: number;
  readonly redCreditsThreshold?: number;
  readonly fallbackCandidates?: readonly string[];
}

export const MONITORED_PROVIDER_CATALOG: readonly ProviderDescriptor[] = Object.freeze([
  {
    key: 'millionverifier',
    displayName: 'MillionVerifier（邮箱主验）',
    category: 'email_verifier',
    envVar: 'MILLIONVERIFIER_API_KEY',
    defaultUnitCostMicrousd: 1_780,
    supportsLiveProbe: true,
    warnCreditsThreshold: 500,
    redCreditsThreshold: 100,
    fallbackCandidates: ['emailable', 'truelist', 'zerobounce'],
  },
  {
    key: 'emailable',
    displayName: 'Emailable（邮箱复核）',
    category: 'email_verifier',
    envVar: 'EMAILABLE_API_KEY',
    defaultUnitCostMicrousd: 7_600,
    supportsLiveProbe: true,
    warnCreditsThreshold: 200,
    redCreditsThreshold: 50,
    fallbackCandidates: ['millionverifier', 'truelist', 'zerobounce'],
  },
  {
    key: 'truelist',
    displayName: 'Truelist（Catch-All 破译）',
    category: 'email_verifier',
    envVar: 'TRUELIST_API_KEY',
    defaultUnitCostMicrousd: 1_400,
    supportsLiveProbe: false,
    fallbackCandidates: ['millionverifier', 'emailable'],
  },
  {
    key: 'zerobounce',
    displayName: 'ZeroBounce（邮箱备验）',
    category: 'email_verifier',
    envVar: 'ZEROBOUNCE_API_KEY',
    defaultUnitCostMicrousd: 12_900,
    supportsLiveProbe: false,
    fallbackCandidates: ['millionverifier', 'emailable'],
  },
  {
    key: 'prospeo',
    displayName: 'Prospeo（联系人邮箱查找）',
    category: 'email_finder',
    envVar: 'PROSPEO_API_KEY',
    defaultUnitCostMicrousd: 19_800,
    supportsLiveProbe: true,
    warnCreditsThreshold: 100,
    redCreditsThreshold: 20,
    fallbackCandidates: ['findymail', 'hunter'],
  },
  {
    key: 'findymail',
    displayName: 'Findymail（高命中邮箱查找）',
    category: 'email_finder',
    envVar: 'FINDYMAIL_API_KEY',
    defaultUnitCostMicrousd: 19_800,
    supportsLiveProbe: false,
    fallbackCandidates: ['prospeo', 'hunter'],
  },
  {
    key: 'hunter',
    displayName: 'Hunter.io（域名邮箱查找）',
    category: 'email_finder',
    envVar: 'HUNTER_API_KEY',
    defaultUnitCostMicrousd: 1_700,
    supportsLiveProbe: false,
    fallbackCandidates: ['prospeo', 'findymail'],
  },
  {
    key: 'serper',
    displayName: 'Serper（搜索与领英 X-Ray）',
    category: 'search',
    envVar: 'SERPER_API_KEY',
    defaultUnitCostMicrousd: 1_000,
    supportsLiveProbe: false,
    enableWhenConfiguredWithoutDbRow: true,
    fallbackCandidates: ['exa', 'brave'],
  },
  {
    key: 'exa',
    displayName: 'Exa（语义与人物检索）',
    category: 'search',
    envVar: 'EXA_API_KEY',
    defaultUnitCostMicrousd: 5_000,
    supportsLiveProbe: false,
    enableWhenConfiguredWithoutDbRow: true,
    fallbackCandidates: ['serper', 'brave'],
  },
  {
    key: 'brave',
    displayName: 'Brave Search（备用搜索）',
    category: 'search',
    envVar: 'BRAVE_SEARCH_API_KEY',
    defaultUnitCostMicrousd: 3_000,
    supportsLiveProbe: false,
    enableWhenConfiguredWithoutDbRow: true,
    fallbackCandidates: ['serper', 'exa'],
  },
  {
    key: 'new_api',
    displayName: 'New API（统一模型网关）',
    category: 'model_gateway',
    envVar: 'MODEL_GATEWAY_KEY',
    defaultUnitCostMicrousd: null,
    supportsLiveProbe: true,
    infraAlwaysEnabled: true,
  },
  {
    key: 'crawl4ai',
    displayName: 'Crawl4AI（自托管网页抓取）',
    category: 'crawler',
    envVar: null,
    defaultUnitCostMicrousd: 0,
    supportsLiveProbe: true,
    infraAlwaysEnabled: true,
  },
]);

export function emptyTelemetry24h(): ProviderTelemetry24h {
  return {
    http402Count: 0,
    http429Count: 0,
    http5xxCount: 0,
    circuitOpenCount: 0,
    totalErrors: 0,
    totalCalls: 0,
  };
}
