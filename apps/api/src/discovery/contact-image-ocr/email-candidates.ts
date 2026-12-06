import { isRecruitmentMailbox } from '../contact-classifier';
import { canonicalizeSuppressionValue } from '../suppression-value';
import { MAX_OCR_EMAIL_VARIANTS } from './config';

/**
 * OCR 邮箱候选抽取、易混字符纠偏与公司主域过滤（防误识）。
 *
 * 规则：
 *  1) 针对易混字符（`1/l/I`、`0/O`、`rn/m`、`co/ca`、`h/n`、`cl/d`、`vv/w`、`.`/`-`）
 *     生成候选变体，最多 4 个；
 *  2) 只保留域名等于本公司官网主域（含子域）或现有 `collect-company-channels` 同口径关联域的候选；
 *  3) 域名纠偏优先锚定到本公司主域（例如把 `.ca.uk` 纠回 `.co.uk`、`la-metallbau.at` 纠回 `1a-metallbau.at`），
 *     杜绝把明显错域的变体送去消耗邮箱验证配额。
 */

const EMAIL_SHAPE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/u;
const RAW_EMAIL_TOKEN_RE =
  /([A-Za-z0-9._%+|!-]{1,64})\s*(?:@|\[at\]|\(at\))\s*([A-Za-z0-9.|!-]{1,253}\s*\.\s*[A-Za-z]{2,12})/giu;

const FREE_MAIL_HOSTS = /^(?:gmail|googlemail|outlook|hotmail|live|yahoo|icloud|aol|gmx|web|proton|protonmail|t-online|yandex)\./u;

/** 与 `collect-company-channels.ts` 对齐的通用企业/行业域名词，避免仅靠通用词根误认第三方域。 */
const GENERIC_DOMAIN_TOKENS = new Set([
  'www', 'group', 'gruppe', 'holding', 'gmbh', 'mbh', 'ag', 'kg', 'ohg', 'ug', 'gbr', 'co',
  'company', 'corp', 'deutschland', 'germany', 'international', 'global', 'shop', 'online',
  'service', 'services', 'mail', 'ecommerce', 'handel', 'trade',
  'pumpen', 'pumps', 'technik', 'tech', 'industrie', 'industry', 'maschinen', 'anlagen',
  'bau', 'engineering', 'hydraulik', 'armaturen',
]);

/** 常见企业职能邮箱前缀（用于在易混字符变体中优先把 `inf0`/`sa1es`/`rnarketing` 排进前 4 候选）。 */
const KNOWN_ROLE_LOCALS: readonly string[] = [
  'info', 'sales', 'contact', 'kontakt', 'office', 'mail', 'vertrieb', 'einkauf',
  'service', 'support', 'hello', 'enquiries', 'enquiry', 'inquiry', 'inquiries',
  'export', 'import', 'order', 'orders', 'rfq', 'quote', 'quotes', 'marketing',
  'admin', 'general', 'commercial', 'commerciale', 'vendite', 'ventas', 'ventes',
  'contacto', 'contatto', 'anfrage', 'zentrale', 'impressum', 'datenschutz',
  'buchhaltung', 'accounting', 'billing', 'finance', 'management', 'team',
];

const CONFUSABLE_PAIRS: readonly (readonly [string, string])[] = [
  ['0', 'o'],
  ['o', '0'],
  ['1', 'l'],
  ['l', '1'],
  ['1', 'i'],
  ['i', '1'],
  ['l', 'i'],
  ['i', 'l'],
  ['rn', 'm'],
  ['m', 'rn'],
  ['co', 'ca'],
  ['ca', 'co'],
  ['cl', 'd'],
  ['d', 'cl'],
  ['vv', 'w'],
  ['w', 'vv'],
  ['h', 'n'],
  ['n', 'h'],
  ['-', '.'],
  ['.', '-'],
];

/** 易混字符分组（用于判断 OCR 域与本公司主域是否仅相差极少量 OCR 易混错字）。 */
function ocrCanonicalSkeleton(text: string): string {
  return text
    .toLowerCase()
    .replace(/rn/gu, 'm')
    .replace(/vv/gu, 'w')
    .replace(/cl/gu, 'd')
    .replace(/ca(?=\.[a-z]{2}$)/gu, 'co')
    .replace(/[1li|!]/gu, 'l')
    .replace(/0/gu, 'o')
    .replace(/n/gu, 'h');
}

function domainTokens(host: string): Set<string> {
  const label = host.split('.')[0] ?? '';
  return new Set(
    label
      .split(/[^a-z0-9]+/u)
      .filter((token) => token.length >= 4 && !GENERIC_DOMAIN_TOKENS.has(token)),
  );
}

/**
 * 判断候选邮箱的域名是否属于本公司官网主域（含子域）或现有逻辑认可的关联域。
 * 与 `collect-company-channels.ts` 的 `isCompanyDomain` 保持一致，拒绝免费邮箱与冒充域。
 */
export function isAcceptedOcrEmailDomain(
  email: string,
  companyDomain: string,
  opts?: { companyName?: string; allowedRelatedDomains?: readonly string[] },
): boolean {
  const normalizedCompany = canonicalizeSuppressionValue('domain', companyDomain);
  if (!normalizedCompany) return false;
  const at = email.lastIndexOf('@');
  if (at < 1) return false;
  const host = canonicalizeSuppressionValue('domain', email.slice(at + 1));
  if (!host) return false;
  if (host === normalizedCompany || host.endsWith(`.${normalizedCompany}`)) return true;
  if (host.startsWith(`${normalizedCompany}.`) || host.includes(`.${normalizedCompany}.`)) return false;
  if (FREE_MAIL_HOSTS.test(host)) return false;

  if (opts?.allowedRelatedDomains?.length) {
    for (const rel of opts.allowedRelatedDomains) {
      const normRel = canonicalizeSuppressionValue('domain', rel);
      if (normRel && (host === normRel || host.endsWith(`.${normRel}`))) return true;
    }
  }

  const companyToks = domainTokens(normalizedCompany);
  if (companyToks.size > 0 && [...domainTokens(host)].some((token) => companyToks.has(token))) {
    return true;
  }

  const companyWords = opts?.companyName?.toLowerCase().match(/[a-z0-9]{3,}/gu) ?? [];
  if (
    companyWords.some(
      (word) =>
        !GENERIC_DOMAIN_TOKENS.has(word) &&
        normalizedCompany.split('.')[0]!.startsWith(word) &&
        host.split('.')[0]!.startsWith(word),
    )
  ) {
    return true;
  }
  return false;
}

/** 简单编辑距离（带上限早退，用于控制域名 OCR 纠偏半径）。 */
function boundedLevenshtein(a: string, b: string, maxDist: number): number {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      curr.push(val);
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    prev = curr;
  }
  return prev[b.length]!;
}

/**
 * 尝试把 OCR 认出的域名按易混字符规则锚定到本公司主域（或认可关联域）。
 * 例如 `example.ca.uk` → `example.co.uk`、`la-metallbau.at` → `1a-metallbau.at`、`acrne.de` → `acme.de`。
 * 若与本公司域相差过大（明显第三方域名），返回 null（直接丢弃）。
 */
function anchorOcrDomain(
  rawDomain: string,
  companyDomain: string,
  opts?: { companyName?: string; allowedRelatedDomains?: readonly string[] },
): string | null {
  const normalizedCompany = canonicalizeSuppressionValue('domain', companyDomain);
  if (!normalizedCompany) return null;
  const cleaned = rawDomain.toLowerCase().replace(/\s+/gu, '').replace(/,+$/u, '');
  if (!cleaned) return null;
  const normalizedCleaned = canonicalizeSuppressionValue('domain', cleaned);

  // 目标域列表（本公司主域 + 显式传入的关联域）
  const targets = [
    normalizedCompany,
    ...(opts?.allowedRelatedDomains ?? [])
      .map((d) => canonicalizeSuppressionValue('domain', d))
      .filter((d): d is string => Boolean(d)),
  ];

  // 1) 精确命中本公司主域（或子域）及显式关联域直接返回
  if (normalizedCleaned) {
    for (const target of targets) {
      if (normalizedCleaned === target || normalizedCleaned.endsWith(`.${target}`)) {
        return normalizedCleaned;
      }
    }
  }

  // 2) 优先按 OCR 易混字符骨架 / 小编辑距离纠偏回本公司主域（必须在词根关联域兜底之前执行，
  //    避免 `optik-werk.de` / `1la-metallbau.at` / `acme-gnmbh.de` / `li-systeme.at` 因共享词根被原样放行）
  const cleanedSkel = ocrCanonicalSkeleton(cleaned);
  for (const target of targets) {
    const targetSkel = ocrCanonicalSkeleton(target);
    if (cleanedSkel === targetSkel) return target;
    // 子域形态：`mail.la-metallbau.at` → `mail.1a-metallbau.at`
    if (cleanedSkel.endsWith(`.${targetSkel}`)) {
      const prefixDots = cleaned.split('.').length - target.split('.').length;
      if (prefixDots >= 1) {
        const sub = cleaned.split('.').slice(0, prefixDots).join('.');
        if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u.test(sub)) {
          return `${sub}.${target}`;
        }
      }
    }
    // 骨架相差 ≤ 1 且原始编辑距离 ≤ 2（如 `acme.ca.uk` vs `acme.co.uk`、`acme-gnmbh.de` vs `acme-gmbh.de`）
    if (
      target.length >= 6 &&
      boundedLevenshtein(cleanedSkel, targetSkel, 1) <= 1 &&
      boundedLevenshtein(cleaned, target, 2) <= 2
    ) {
      return target;
    }
  }

  // 3) 非主域近邻误识后，再兜底判断是否属于现有逻辑认可的关联域（如 `sanotact.de` vs `sanotact-group.de`）
  if (normalizedCleaned && isAcceptedOcrEmailDomain(`x@${normalizedCleaned}`, normalizedCompany, opts)) {
    return normalizedCleaned;
  }

  return null;
}

/**
 * 针对本地部分生成按可信度排序的易混字符变体（保留大小写线索区分 `I`/`l`/`1` 与 `O`/`0`）。
 */
function generateLocalVariants(rawLocal: string, maxVariants: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string): void => {
    const lower = candidate.toLowerCase().replace(/^\.+|\.+$/gu, '');
    if (!lower || lower.length > 64 || !/^[a-z0-9._%+-]+$/u.test(lower) || lower.includes('..')) return;
    if (seen.has(lower) || out.length >= maxVariants) return;
    seen.add(lower);
    out.push(lower);
  };

  // 1) 若原始本地部分本身混有明显的字母间数字（如 inf0、sa1es、0ffice）或大写 I/O，优先生成纠正版；
  //    同时始终保留原始 OCR 串作为首选或次选。
  const rawLower = rawLocal.toLowerCase();
  const hasDigitInAlphaWord = /[a-z][01]|[01][a-z]/iu.test(rawLocal);

  // 高优先级：已知职能词 1-2 处易混字符精确匹配（如 `inf0` -> `info`、`sa1es` -> `sales`、`rnarketing` -> `marketing`）
  const rawSkel = ocrCanonicalSkeleton(rawLower);
  const roleMatches = KNOWN_ROLE_LOCALS.filter(
    (role) =>
      role !== rawLower &&
      ocrCanonicalSkeleton(role) === rawSkel &&
      boundedLevenshtein(rawLower, role, 2) <= 2,
  );

  // 原串优先（除非包含明显 `inf0` / `0ffice` 这类与常见职能词只差 0/1 混淆的串，则把职能词与原串并列前两位）
  if (hasDigitInAlphaWord && roleMatches.length > 0) {
    push(roleMatches[0]!);
    push(rawLower);
  } else {
    push(rawLower);
    for (const role of roleMatches) push(role);
  }

  // 2) 基于大小写线索的定向替换：`I`（大写 i）→ `l` / `1`，`O`（大写 o）→ `0`
  if (rawLocal.includes('I')) {
    push(rawLocal.replace(/I/gu, 'l'));
    push(rawLocal.replace(/I/gu, '1'));
  }
  if (rawLocal.includes('O')) {
    push(rawLocal.replace(/O/gu, '0'));
  }

  // 3) 全局高频 OCR 修复（数字 0→o、1→l/i、rn→m、ca→co）
  if (rawLower.includes('0')) push(rawLower.replace(/0/gu, 'o'));
  if (rawLower.includes('1')) {
    push(rawLower.replace(/1/gu, 'l'));
    push(rawLower.replace(/1/gu, 'i'));
  }
  if (rawLower.includes('rn')) push(rawLower.replace(/rn/gu, 'm'));
  if (rawLower.includes('ca')) push(rawLower.replace(/ca/gu, 'co'));

  // 4) 单位置系统易混字符替换（覆盖 `l`→`1`/`i`、`m`→`rn`、`o`→`0`、`co`→`ca`、`-`↔`.` 等）
  for (const [from, to] of CONFUSABLE_PAIRS) {
    if (out.length >= maxVariants) break;
    let startIdx = 0;
    while (startIdx < rawLower.length && out.length < maxVariants) {
      const idx = rawLower.indexOf(from, startIdx);
      if (idx < 0) break;
      const mutated = rawLower.slice(0, idx) + to + rawLower.slice(idx + from.length);
      push(mutated);
      startIdx = idx + from.length;
    }
  }

  return out.slice(0, maxVariants);
}

export interface RawOcrEmailMatch {
  readonly rawText: string;
  readonly rawLocal: string;
  readonly rawDomain: string;
}

/** 从 OCR 输出文本中提取原始邮箱形态（容忍 `@` 与 TLD 点号周围被 OCR 插入的空格）。 */
export function extractRawOcrEmailTokens(ocrText: string): RawOcrEmailMatch[] {
  if (!ocrText) return [];
  const cleanedText = ocrText
    .replace(/[|!]/gu, 'l')
    .replace(/\u200b|\u00ad/gu, '')
    .replace(/[\r\n]+/gu, ' \n ');

  const out: RawOcrEmailMatch[] = [];
  const seen = new Set<string>();
  RAW_EMAIL_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RAW_EMAIL_TOKEN_RE.exec(cleanedText)) !== null) {
    const rawLocal = (match[1] ?? '').replace(/^[.,;:()[\]<>'"]+|[.,;:()[\]<>'"]+$/gu, '');
    const rawDomain = (match[2] ?? '')
      .replace(/\s*\.\s*/gu, '.')
      .replace(/^[.,;:()[\]<>'"]+|[.,;:()[\]<>'"]+$/gu, '');
    if (!rawLocal || !rawDomain || !rawDomain.includes('.')) continue;
    const key = `${rawLocal.toLowerCase()}@${rawDomain.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ rawText: match[0]!, rawLocal, rawDomain });
    if (out.length >= 10) break;
  }
  return out;
}

export interface OcrEmailCandidateGroup {
  readonly rawMatch: RawOcrEmailMatch;
  readonly anchoredDomain: string;
  /** 最多 4 个候选邮箱（均已过公司主域/关联域过滤与语法校验）。 */
  readonly candidates: readonly string[];
}

/**
 * 从 OCR 文本生成经过公司主域过滤与易混字符纠偏的候选邮箱组（每组最多 4 个候选）。
 */
export function buildOcrEmailCandidateGroups(
  ocrText: string,
  companyDomain: string,
  opts?: {
    companyName?: string;
    allowedRelatedDomains?: readonly string[];
    maxVariants?: number;
  },
): OcrEmailCandidateGroup[] {
  const maxVariants = Math.max(1, Math.min(opts?.maxVariants ?? MAX_OCR_EMAIL_VARIANTS, MAX_OCR_EMAIL_VARIANTS));
  const rawMatches = extractRawOcrEmailTokens(ocrText);
  const groups: OcrEmailCandidateGroup[] = [];

  for (const rawMatch of rawMatches) {
    const anchoredDomain = anchorOcrDomain(rawMatch.rawDomain, companyDomain, opts);
    if (!anchoredDomain) continue;
    const localVariants = generateLocalVariants(rawMatch.rawLocal, maxVariants);
    const candidates: string[] = [];
    for (const local of localVariants) {
      const email = `${local}@${anchoredDomain}`.toLowerCase();
      if (!EMAIL_SHAPE.test(email)) continue;
      if (isRecruitmentMailbox(email)) continue;
      if (!isAcceptedOcrEmailDomain(email, companyDomain, opts)) continue;
      if (!candidates.includes(email)) candidates.push(email);
      if (candidates.length >= maxVariants) break;
    }
    if (candidates.length > 0) {
      groups.push({ rawMatch, anchoredDomain, candidates });
    }
  }
  return groups;
}
