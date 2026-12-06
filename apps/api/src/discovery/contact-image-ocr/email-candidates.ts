import { isRecruitmentMailbox } from '../contact-classifier';
import { canonicalizeSuppressionValue } from '../suppression-value';
import { MAX_OCR_EMAIL_VARIANTS } from './config';

/**
 * OCR 邮箱候选抽取、严格易混字符纠偏与公司主域过滤（M4 + S8）：
 *
 * 规则：
 *  1) 域名纠偏只在本公司主域（含子域）或显式认可的关联域内执行；
 *  2) 严禁跨 TLD / 公共后缀改写（如 `.dk` 绝不能改成 `.de`），唯一允许的公共后缀 OCR 纠偏是
 *     已知 Tesseract 误识 `.ca.<cc>` → `.co.<cc>`（且 `<cc>` 必须与目标域一致，如 `.ca.uk` → `.co.uk`）；
 *  3) 删掉通用编辑距离兜底与宽泛 `n↔h` 映射，仅允许严格定义的 OCR 易混字符替换
 *     （`1/l/I/|/!`、`0/O`、`rn/m`、`vv/w`、`cl/d` 及单次 `1l`/`l1` 竖线重影），并设操作次数上限 ≤ 2，
 *     确保 `acme.dk→acme.de`、`keiser→kaiser`、`meyer→meier`、`monr→mohr` 与第三方域 `partner-kaiser.de` 全部拦截；
 *  4) 本地部分生成按可信度排序的最多 4 个变体，并向证据返回 `ocrRaw`、`domainCorrected`、`localCorrected`。
 */

const EMAIL_SHAPE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/u;
const RAW_EMAIL_TOKEN_RE =
  /([A-Za-z0-9._%+|!-]{1,64})\s*(?:@|\[at\]|\(at\))\s*([A-Za-z0-9.|!-]{1,253}\s*\.\s*[A-Za-z]{2,12})/giu;

const FREE_MAIL_HOSTS = /^(?:gmail|googlemail|outlook|hotmail|live|yahoo|icloud|aol|gmx|web|proton|protonmail|t-online|yandex)\./u;

/** 常见二段式公共后缀（用于把域名切分为主体标签与不可跨改的公共后缀）。 */
const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk',
  'co.jp', 'ne.jp', 'or.jp', 'go.jp',
  'co.nz', 'org.nz', 'net.nz',
  'co.za', 'org.za', 'co.il', 'co.kr', 'co.in', 'co.id', 'co.th',
  'com.au', 'net.au', 'org.au', 'com.br', 'com.cn', 'com.tw', 'com.hk', 'com.sg',
  'com.tr', 'com.mx', 'com.ar', 'com.pl', 'com.es', 'com.pt', 'com.ua',
]);

/** 与 `collect-company-channels.ts` 对齐的通用企业/行业域名后缀词（仅用于判定同品牌集团关联域如 `sanotact.de` ↔ `sanotact-group.de`）。 */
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

/** 本地部分单步易混替换表（按真实 OCR 概率从高到低排序，S8 优先字母修正、靠后才放数字替代）。 */
const LOCAL_CONFUSABLE_PAIRS: readonly (readonly [string, string])[] = [
  ['0', 'o'],
  ['1', 'l'],
  ['1', 'i'],
  ['rn', 'm'],
  ['vv', 'w'],
  ['cl', 'd'],
  ['ca', 'co'],
  ['l', 'i'],
  ['i', 'l'],
  ['.', '-'],
  ['-', '.'],
  ['m', 'rn'],
  ['co', 'ca'],
  ['o', '0'],
  ['l', '1'],
];

/**
 * 严格 OCR 易混字符规范化骨架（仅限高置信视觉同形字：1/l/I/|/!、0/O、rn/m、vv/w、cl/d）。
 * 绝不合并普通不同字母（如 n/h、e/a、y/i）。
 */
function strictConfusableSkeleton(text: string): string {
  return text
    .toLowerCase()
    .replace(/rn/gu, 'm')
    .replace(/vv/gu, 'w')
    .replace(/cl/gu, 'd')
    .replace(/[1li|!]/gu, '1')
    .replace(/0/gu, 'o');
}

function splitDomainSuffix(host: string): { readonly body: string; readonly suffix: string } | null {
  const parts = host.toLowerCase().split('.').filter(Boolean);
  if (parts.length < 2) return null;
  if (parts.length >= 3) {
    const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) || /^ca\.[a-z]{2}$/u.test(lastTwo)) {
      return {
        body: parts.slice(0, -2).join('.'),
        suffix: lastTwo,
      };
    }
  }
  return {
    body: parts.slice(0, -1).join('.'),
    suffix: parts[parts.length - 1]!,
  };
}

function domainNonGenericTokens(host: string): string[] {
  const split = splitDomainSuffix(host);
  const label = (split?.body.split('.').at(-1) ?? host.split('.')[0] ?? '').toLowerCase();
  return label
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length >= 4 && !GENERIC_DOMAIN_TOKENS.has(token));
}

/**
 * 判断候选邮箱的域名是否属于本公司官网主域（含子域）或严格认可的同品牌集团关联域。
 * - 拒绝免费邮箱与冒充域；
 * - 拒绝带额外陌生词根的第三方域（如 `partner-kaiser.de` 对 `kaiser-pumpen.de` 含外来词根 `partner` → 拒收）；
 * - 仅在非通用品牌词根集合完全一致（如 `sanotact.de` ↔ `sanotact-group.de`）或显式传入 `allowedRelatedDomains` 时放行关联域。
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

  // 严格同品牌集团关联域：必须同公共后缀/TLD，且主标签去除通用企业/行业后缀后的品牌词集合非空且完全相等，
  // 杜绝 `acme.dk`（跨国 TLD）及 `partner-kaiser.de`/`agency-acme.de`（带外来词根）混入。
  const companySplit = splitDomainSuffix(normalizedCompany);
  const hostSplit = splitDomainSuffix(host);
  if (!companySplit || !hostSplit || companySplit.suffix !== hostSplit.suffix) {
    return false;
  }
  const companyToks = [...new Set(domainNonGenericTokens(normalizedCompany))].sort();
  const hostToks = [...new Set(domainNonGenericTokens(host))].sort();
  if (
    companyToks.length > 0 &&
    companyToks.length === hostToks.length &&
    companyToks.every((tok, idx) => tok === hostToks[idx])
  ) {
    return true;
  }

  return false;
}

/**
 * 计算两个已去后缀主体串之间仅通过严格 OCR 易混规则匹配时的替换次数；
 * 只要存在任何非易混字母差异，或易混编辑次数超过 `maxOps`（默认 2），立刻返回 null。
 */
function countStrictConfusableOps(rawBody: string, targetBody: string, maxOps = 2): number | null {
  const a = rawBody.toLowerCase();
  const b = targetBody.toLowerCase();
  const memo = new Map<number, number | null>();

  const dfs = (i: number, j: number, ops: number): number | null => {
    if (ops > maxOps) return null;
    if (i === a.length && j === b.length) return ops;
    const key = ((i * 256 + j) << 3) | ops;
    if (memo.has(key)) return memo.get(key)!;

    let best: number | null = null;
    const tryBranch = (ni: number, nj: number, cost: number): void => {
      const res = dfs(ni, nj, ops + cost);
      if (res !== null && (best === null || res < best)) {
        best = res;
      }
    };

    // 1) 精确匹配当前字符
    if (i < a.length && j < b.length && a[i] === b[j]) {
      tryBranch(i + 1, j + 1, 0);
    }

    // 2) 单字符视觉同形替换：1/l/i/|/! 与 0/o
    if (i < a.length && j < b.length && a[i] !== b[j]) {
      const ca = a[i]!;
      const cb = b[j]!;
      const isBarPair = /[1li|!]/u.test(ca) && /[1li|!]/u.test(cb);
      const isZeroPair = (ca === '0' && cb === 'o') || (ca === 'o' && cb === '0');
      if (isBarPair || isZeroPair) {
        tryBranch(i + 1, j + 1, 1);
      }
    }

    // 3) 多字符视觉同形替换：rn↔m、vv↔w、cl↔d
    const multiPairs: readonly (readonly [string, string])[] = [
      ['rn', 'm'],
      ['m', 'rn'],
      ['vv', 'w'],
      ['w', 'vv'],
      ['cl', 'd'],
      ['d', 'cl'],
    ];
    for (const [from, to] of multiPairs) {
      if (a.startsWith(from, i) && b.startsWith(to, j)) {
        tryBranch(i + from.length, j + to.length, 1);
      }
    }

    // 4) 竖线重影（Tesseract 把 `1` 拆读成 `1l` / `l1`，如 `1la-metallbau` → `1a-metallbau`）
    if (
      i + 1 < a.length &&
      j < b.length &&
      (a.startsWith('1l', i) || a.startsWith('l1', i)) &&
      (b[j] === '1' || b[j] === 'l')
    ) {
      tryBranch(i + 2, j + 1, 1);
    }

    memo.set(key, best);
    return best;
  };

  return dfs(0, 0, 0);
}

/**
 * 仅在本公司主域（或显式关联域）内执行严格 OCR 易混字符域名纠偏（M4）：
 *  - 严禁跨 TLD 改写（如 `.dk` → `.de` 必拒）；
 *  - 仅放行 `.ca.<cc>` → `.co.<cc>` 这一已知 Tesseract 二级域误识（同国家码 `<cc>`）；
 *  - 主体标签仅允许 ≤ 2 处严格易混字符替换，严禁任意字母编辑距离改写（拦截 `keiser→kaiser`、`meyer→meier`、`monr→mohr`）。
 */
function anchorOcrDomain(
  rawDomain: string,
  companyDomain: string,
  opts?: { companyName?: string; allowedRelatedDomains?: readonly string[] },
): { readonly domain: string; readonly corrected: boolean } | null {
  const normalizedCompany = canonicalizeSuppressionValue('domain', companyDomain);
  if (!normalizedCompany) return null;
  const cleaned = rawDomain.toLowerCase().replace(/\s+/gu, '').replace(/,+$/u, '');
  if (!cleaned) return null;
  const normalizedCleaned = canonicalizeSuppressionValue('domain', cleaned);

  const targets = [
    normalizedCompany,
    ...(opts?.allowedRelatedDomains ?? [])
      .map((d) => canonicalizeSuppressionValue('domain', d))
      .filter((d): d is string => Boolean(d)),
  ];

  // 1) 精确命中本公司主域（或子域）及显式关联域
  if (normalizedCleaned) {
    for (const target of targets) {
      if (normalizedCleaned === target || normalizedCleaned.endsWith(`.${target}`)) {
        return { domain: normalizedCleaned, corrected: false };
      }
    }
  }

  // 2) 严格受控的 OCR 易混纠偏（锁定公共后缀 + 仅允许严格易混规则 ≤ 2 次）
  const rawSplit = splitDomainSuffix(cleaned);
  if (rawSplit) {
    for (const target of targets) {
      const targetSplit = splitDomainSuffix(target);
      if (!targetSplit) continue;

      let suffixOps: number;
      if (rawSplit.suffix === targetSplit.suffix) {
        suffixOps = 0;
      } else if (
        /^ca\.[a-z]{2}$/u.test(rawSplit.suffix) &&
        targetSplit.suffix === `co.${rawSplit.suffix.slice(3)}`
      ) {
        suffixOps = 1;
      } else {
        // 严禁跨 TLD / 公共后缀纠偏（例如 `.dk` 绝不能改成 `.de`）
        continue;
      }

      const maxBodyOps = Math.max(0, 2 - suffixOps);
      const rawLabels = rawSplit.body.split('.');
      const targetLabels = targetSplit.body.split('.');

      // 主域精确层级匹配
      if (rawLabels.length === targetLabels.length) {
        const bodyOps = countStrictConfusableOps(rawSplit.body, targetSplit.body, maxBodyOps);
        if (bodyOps !== null && bodyOps + suffixOps <= 2) {
          return { domain: target, corrected: true };
        }
      } else if (rawLabels.length > targetLabels.length) {
        // 子域形态：`mail.la-metallbau.at` → `mail.1a-metallbau.at`
        const prefixLen = rawLabels.length - targetLabels.length;
        const sub = rawLabels.slice(0, prefixLen).join('.');
        const tail = rawLabels.slice(prefixLen).join('.');
        if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u.test(sub)) {
          const bodyOps = countStrictConfusableOps(tail, targetSplit.body, maxBodyOps);
          if (bodyOps !== null && bodyOps + suffixOps <= 2) {
            return { domain: `${sub}.${target}`, corrected: true };
          }
        }
      }
    }
  }

  // 3) 确非本公司主域易混纠偏后，再检查是否原样属于严格认可的同品牌集团关联域（不做任何域名改写）
  if (normalizedCleaned && isAcceptedOcrEmailDomain(`x@${normalizedCleaned}`, normalizedCompany, opts)) {
    return { domain: normalizedCleaned, corrected: false };
  }

  return null;
}

/**
 * 针对本地部分生成按可信度排序的易混字符变体（保留大小写线索区分 `I`/`l`/`1` 与 `O`/`0`，最多 4 个）。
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

  const rawLower = rawLocal.toLowerCase();
  const hasDigitInAlphaWord = /[a-z][01]|[01][a-z]/iu.test(rawLocal);

  // 高优先级：已知职能词的严格易混匹配（如 `inf0` -> `info`、`sa1es` -> `sales`、`rnarketing` -> `marketing`）
  const rawSkel = strictConfusableSkeleton(rawLower);
  const roleMatches = KNOWN_ROLE_LOCALS.filter(
    (role) =>
      role !== rawLower &&
      strictConfusableSkeleton(role) === rawSkel &&
      countStrictConfusableOps(rawLower, role, 2) !== null,
  );

  // 原串优先（除非包含明显 `inf0` / `0ffice` 这类与常见职能词只差 0/1 混淆的串，则职能词优先于原串）
  if (hasDigitInAlphaWord && roleMatches.length > 0) {
    push(roleMatches[0]!);
    push(rawLower);
  } else {
    push(rawLower);
    for (const role of roleMatches) push(role);
  }

  // 基于大小写线索的定向替换（S8：先做单处词内大写 `I` → `l`，再做全串替换，覆盖 `Hans.WoIf` 这类人名）
  if (rawLocal.includes('I')) {
    for (let idx = 0; idx < rawLocal.length && out.length < maxVariants; idx += 1) {
      if (rawLocal[idx] === 'I' && idx > 0 && /[a-z]/u.test(rawLocal[idx - 1]!)) {
        push(rawLocal.slice(0, idx) + 'l' + rawLocal.slice(idx + 1));
      }
    }
    push(rawLocal.replace(/I/gu, 'l'));
    push(rawLocal.replace(/I/gu, '1'));
  }
  if (rawLocal.includes('O')) {
    push(rawLocal.replace(/O/gu, '0'));
  }

  // 全局高频 OCR 字母修复（0→o、1→l/i、rn→m、ca→co）
  if (rawLower.includes('0')) push(rawLower.replace(/0/gu, 'o'));
  if (rawLower.includes('1')) {
    push(rawLower.replace(/1/gu, 'l'));
    push(rawLower.replace(/1/gu, 'i'));
  }
  if (rawLower.includes('rn')) push(rawLower.replace(/rn/gu, 'm'));
  if (rawLower.includes('ca')) push(rawLower.replace(/ca/gu, 'co'));

  // 单位置系统易混字符替换（S8：把纯英文字母词强改数字如 `info`→`1nfo` 放最后，优先消费高可信字母变体）
  const isKnownRoleWord = KNOWN_ROLE_LOCALS.includes(rawLower);
  for (const [from, to] of LOCAL_CONFUSABLE_PAIRS) {
    if (out.length >= maxVariants) break;
    // 已知完整职能词（如 info/sales）不把字母强行改写成 0/1（避免无意义的 `1nfo`/`inf0` 占用验证名额）
    if (isKnownRoleWord && (to === '0' || to === '1')) continue;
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

export interface OcrEmailCandidateEntry {
  readonly email: string;
  readonly localCorrected: boolean;
  readonly domainCorrected: boolean;
}

export interface OcrEmailCandidateGroup {
  readonly rawMatch: RawOcrEmailMatch;
  readonly anchoredDomain: string;
  readonly domainCorrected: boolean;
  /** 最多 4 个候选邮箱（均已过公司主域/关联域过滤与语法校验）。 */
  readonly candidates: readonly string[];
  readonly candidateEntries: readonly OcrEmailCandidateEntry[];
}

/**
 * 从 OCR 文本生成经过严格公司主域过滤与易混字符纠偏的候选邮箱组（每组最多 4 个候选）。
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
    const anchored = anchorOcrDomain(rawMatch.rawDomain, companyDomain, opts);
    if (!anchored) continue;
    const localVariants = generateLocalVariants(rawMatch.rawLocal, maxVariants);
    const rawLocalLower = rawMatch.rawLocal.toLowerCase();
    const candidates: string[] = [];
    const candidateEntries: OcrEmailCandidateEntry[] = [];
    for (const local of localVariants) {
      const email = `${local}@${anchored.domain}`.toLowerCase();
      if (!EMAIL_SHAPE.test(email)) continue;
      if (isRecruitmentMailbox(email)) continue;
      if (!isAcceptedOcrEmailDomain(email, companyDomain, opts)) continue;
      if (!candidates.includes(email)) {
        candidates.push(email);
        candidateEntries.push({
          email,
          localCorrected: local !== rawLocalLower,
          domainCorrected: anchored.corrected,
        });
      }
      if (candidates.length >= maxVariants) break;
    }
    if (candidates.length > 0) {
      groups.push({
        rawMatch,
        anchoredDomain: anchored.domain,
        domainCorrected: anchored.corrected,
        candidates,
        candidateEntries,
      });
    }
  }
  return groups;
}
