import type {
  ChannelDriverType,
  ChannelManifestDocument,
} from '@global/contracts';

export interface DriverValidationIssue {
  readonly path: string;
  readonly message: string;
}

const UNSAFE_HOST_PATTERNS: readonly RegExp[] = [
  /^localhost$/iu,
  /\.local$/iu,
  /\.internal$/iu,
  /^0\.0\.0\.0$/u,
  /^127\./u,
  /^10\./u,
  /^192\.168\./u,
  /^169\.254\./u,
  /^172\.(?:1[6-9]|2\d|3[0-1])\./u,
  /^\[?::1\]?$/iu,
  /^\[?fe80:/iu,
  /^\[?fc00:/iu,
  /^\[?fd/iu,
];

const UNSAFE_SELECTOR_RE = /<\s*script\b|javascript:|on[a-z]+\s*=|expression\s*\(|eval\s*\(/iu;
const NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*?{]/u;

const FORBIDDEN_BULK_FIELD_RE =
  /(?:personal|contact_?name|first_?name|last_?name|full_?name|director_?name|owner_?name|personal_?linkedin|linkedin_?profile|mobile|cell_?phone|home_?address)/iu;

/** 判断主机名是否命中内网/环回/元数据 SSRF 黑名单。 */
export function isUnsafeSsrfHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/u, '');
  if (!normalized || normalized.includes('@') || normalized.includes(' ')) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(normalized)) {
    return UNSAFE_HOST_PATTERNS.some((pattern) => pattern.test(normalized));
  }
  return UNSAFE_HOST_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** 校验安全 HTTPS URL（禁止凭据、锚点、端口、非 https 与内网 SSRF 主机）。 */
export function isSafePublicHttpsUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password || parsed.hash || parsed.port) return false;
  return !isUnsafeSsrfHost(parsed.hostname);
}

/** 校验确定性 CSS 选择器不含危险脚本/注入片段。 */
export function isSafeCssSelector(selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed || trimmed.length > 200) return false;
  return !UNSAFE_SELECTOR_RE.test(trimmed);
}

/** 校验正则表达式可编译且不含明显 ReDoS 嵌套量词。 */
export function isSafeRegexPattern(pattern: string): boolean {
  if (!pattern || pattern.length > 400 || NESTED_QUANTIFIER_RE.test(pattern)) return false;
  try {
    new RegExp(pattern, 'u');
    return true;
  } catch {
    return false;
  }
}

/** 按显式 `driver` 或 `transport.responseType` 推导五驱动之一（向后兼容旧 manifest）。 */
export function resolveManifestDriver(manifest: ChannelManifestDocument): ChannelDriverType {
  if (manifest.driver) return manifest.driver;
  switch (manifest.transport.responseType) {
    case 'html':
      return 'html_directory';
    case 'bulk_stream':
      return 'bulk_dump_stream';
    case 'federated':
      return 'federated_search_maps';
    case 'sdk':
      return 'sdk_plugin';
    case 'json':
    default:
      return 'rest_json_api';
  }
}

const SAFE_XML_RECORD_TAG_RE = /^[A-Za-z_][A-Za-z0-9_:-]*$/u;

const EXPECTED_RESPONSE_TYPE: Readonly<Record<ChannelDriverType, ChannelManifestDocument['transport']['responseType']>> = {
  rest_json_api: 'json',
  bulk_dump_stream: 'bulk_stream',
  html_directory: 'html',
  federated_search_maps: 'federated',
  sdk_plugin: 'sdk',
};

function validateBulkDump(manifest: ChannelManifestDocument, issues: DriverValidationIssue[]): void {
  const bulk = manifest.bulkDump;
  if (!bulk) {
    issues.push({ path: '/bulkDump', message: 'bulk_dump_stream driver requires bulkDump config' });
    return;
  }
  if (manifest.governance?.personalData === true) {
    issues.push({
      path: '/governance/personalData',
      message: 'bulk_dump_stream manifests must enforce zero natural-person PII (personalData=false)',
    });
  }
  if (bulk.format === 'xml' && !bulk.xmlRecordTag) {
    issues.push({ path: '/bulkDump/xmlRecordTag', message: 'xml bulkDump requires xmlRecordTag' });
  }
  if (bulk.xmlRecordTag && !SAFE_XML_RECORD_TAG_RE.test(bulk.xmlRecordTag)) {
    issues.push({
      path: '/bulkDump/xmlRecordTag',
      message: 'xmlRecordTag must match ^[A-Za-z_][A-Za-z0-9_:-]*$',
    });
  }
  if (bulk.delimiter && (bulk.delimiter === '"' || bulk.delimiter === '\n' || bulk.delimiter === '\r')) {
    issues.push({ path: '/bulkDump/delimiter', message: 'delimiter cannot be quote or newline' });
  }
  if (bulk.zipEntryPattern && !isSafeRegexPattern(bulk.zipEntryPattern)) {
    issues.push({ path: '/bulkDump/zipEntryPattern', message: 'zipEntryPattern must be a safe regex' });
  }
  validateBulkFieldsNoPii(bulk.fields, issues);
}

function validateBulkFieldsNoPii(
  fields: NonNullable<ChannelManifestDocument['bulkDump']>['fields'],
  issues: DriverValidationIssue[],
): void {
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'attributes' && value && typeof value === 'object') {
      for (const [attrKey, attrPtr] of Object.entries(value)) {
        if (FORBIDDEN_BULK_FIELD_RE.test(attrKey) || FORBIDDEN_BULK_FIELD_RE.test(attrPtr)) {
          issues.push({
            path: `/bulkDump/fields/attributes/${attrKey}`,
            message: 'personal-data column mapping is prohibited in ADR-003 bulk_dump_stream',
          });
        }
      }
      continue;
    }
    if (typeof value === 'string' && FORBIDDEN_BULK_FIELD_RE.test(value)) {
      issues.push({
        path: `/bulkDump/fields/${key}`,
        message: 'personal-data column mapping is prohibited in ADR-003 bulk_dump_stream',
      });
    }
  }
}

function validateHtmlDirectoryPagination(
  urlTemplate: string | undefined,
  allowedHosts: readonly string[],
  hostAllowedFn: (url: URL, allowed: readonly string[]) => boolean,
  issues: DriverValidationIssue[],
): void {
  if (!urlTemplate) return;
  const sample = urlTemplate.replace('{page}', '1');
  if (!isSafePublicHttpsUrl(sample)) {
    issues.push({ path: '/htmlDirectory/pagination/urlTemplate', message: 'urlTemplate must be a safe public https URL' });
    return;
  }
  const url = new URL(sample);
  if (!hostAllowedFn(url, allowedHosts)) {
    issues.push({
      path: '/htmlDirectory/pagination/urlTemplate',
      message: `pagination host ${url.host} must be covered by allowedHosts`,
    });
  }
}

function validateHtmlDirectory(
  manifest: ChannelManifestDocument,
  hostAllowedFn: (url: URL, allowed: readonly string[]) => boolean,
  issues: DriverValidationIssue[],
): void {
  const dir = manifest.htmlDirectory;
  if (!dir) {
    if (!manifest.crawl) issues.push({ path: '/crawl', message: 'html_directory requires crawl or htmlDirectory config' });
    return;
  }
  const needsItem = dir.strategy === 'css' || dir.strategy === 'hybrid';
  if (needsItem && !dir.itemSelector && !manifest.crawl?.list.itemSelector) {
    issues.push({ path: '/htmlDirectory/itemSelector', message: `${dir.strategy} strategy requires itemSelector` });
  }
  const selectors: Array<[string, string | undefined]> = [
    ['/htmlDirectory/itemSelector', dir.itemSelector],
    ['/htmlDirectory/itemUrlSelector', dir.itemUrlSelector],
    ...Object.entries(dir.fields ?? {}).map(([k, v]): [string, string | undefined] => [`/htmlDirectory/fields/${k}`, v]),
  ];
  for (const [path, sel] of selectors) {
    if (sel && !isSafeCssSelector(sel)) issues.push({ path, message: 'unsafe CSS selector' });
  }
  for (const [key, pattern] of Object.entries(dir.regexPatterns ?? {})) {
    if (pattern && !isSafeRegexPattern(pattern)) {
      issues.push({ path: `/htmlDirectory/regexPatterns/${key}`, message: 'unsafe or uncompilable regex pattern' });
    }
  }
  validateHtmlDirectoryPagination(
    dir.pagination?.urlTemplate,
    manifest.transport.allowedHosts ?? [],
    hostAllowedFn,
    issues,
  );
}

/** 校验驱动一致性、SSRF 防护与各驱动专属语义约束（不增加 parseChannelManifest 复杂度）。 */
export function validateDriverManifest(
  manifest: ChannelManifestDocument,
  hostAllowedFn: (url: URL, allowed: readonly string[]) => boolean,
  issues: DriverValidationIssue[],
): void {
  const baseHost = new URL(manifest.transport.baseUrl).hostname;
  if (isUnsafeSsrfHost(baseHost)) {
    issues.push({ path: '/transport/baseUrl', message: `host ${baseHost} is blocked by SSRF guard` });
  }
  for (const allowed of manifest.transport.allowedHosts ?? []) {
    const [hostname = '', port] = allowed.split(':');
    if (port !== undefined && Number(port) > 65_535) {
      issues.push({ path: '/transport/allowedHosts', message: 'allowedHosts port must be between 1 and 65535' });
    }
    if (isUnsafeSsrfHost(hostname.replace(/^\*\./u, ''))) {
      issues.push({ path: '/transport/allowedHosts', message: `allowed host ${allowed} is blocked by SSRF guard` });
    }
  }

  const driver = resolveManifestDriver(manifest);
  const expectedResp = EXPECTED_RESPONSE_TYPE[driver];
  if (manifest.driver && manifest.transport.responseType !== expectedResp) {
    issues.push({
      path: '/transport/responseType',
      message: `driver ${driver} requires transport.responseType=${expectedResp}`,
    });
  }

  if (driver === 'bulk_dump_stream') {
    validateBulkDump(manifest, issues);
  } else if (driver === 'html_directory') {
    if (new URL(manifest.transport.baseUrl).port) {
      issues.push({ path: '/transport/baseUrl', message: 'html_directory requires the default https port' });
    }
    validateHtmlDirectory(manifest, hostAllowedFn, issues);
  } else if (driver === 'federated_search_maps' && !manifest.federatedSearch) {
    issues.push({ path: '/federatedSearch', message: 'federated_search_maps driver requires federatedSearch config' });
  } else if (driver === 'sdk_plugin' && !manifest.sdkPlugin) {
    issues.push({ path: '/sdkPlugin', message: 'sdk_plugin driver requires sdkPlugin config' });
  }
}
