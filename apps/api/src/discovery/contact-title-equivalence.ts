/**
 * 封闭职位头衔等价与冲突判定表（同公司同名联系人去重用，纯函数、无外部依赖）。
 *
 * 规则：
 *  - `TITLE_EQUIVALENCE_GROUPS` 仅收录含义唯一的缩写与全称（CEO、CFO、CMO、COO、CTO、CRO 等）；
 *    有歧义的多义缩写（CPO、CCO、CDO、CSO、CIO、CAO、CLO、CBO、CGO、PM、AE 等）明确排除，
 *    视为无法判断是否等价，走 ambiguous 保持两条，绝不产生跨全称桥接或角色降级。
 *  - `areTitlesEquivalent(a, b)`：判断两个非空头衔是否语义等价。
 *  - `isMoreCompleteEquivalentTitle(existing, incoming)`：在等价前提下判断新观测写法是否更完整
 *    （全称优先于缩写，绝不用缩写顶替全称）。
 *  - `areTitlesClearlyDistinctRoles(a, b)`：判断两个非等价非空头衔是否明显属于不同岗位
 *    （例如 CFO 与 Sales Manager），用于守住「不同职位无其他同人证据时不合并、保持 ambiguous」红线。
 */

/**
 * 1-to-1 封闭等价组：组内任意两种写法互相等价（所有词条均为小写、去音标、去点、空白归一后的形态）。
 * 严禁加入一词多义缩写（CPO/CCO/CDO/CSO/CIO/CAO/CLO/CBO/CGO/PM/AE）。
 */
export const TITLE_EQUIVALENCE_GROUPS: readonly (readonly string[])[] = Object.freeze([
  // C-Suite（含义唯一的缩写 ↔ 全称；CRO 在 B2B 获客场景按 Chief Revenue Officer 唯一映射，不映射 Risk/Research）
  Object.freeze(['ceo', 'chief executive officer', 'chief executive']),
  Object.freeze(['cfo', 'chief financial officer', 'chief finance officer']),
  Object.freeze(['coo', 'chief operating officer', 'chief operations officer']),
  Object.freeze(['cto', 'chief technology officer', 'chief technical officer']),
  Object.freeze(['cmo', 'chief marketing officer']),
  Object.freeze(['cro', 'chief revenue officer']),
  Object.freeze(['ciso', 'chief information security officer']),
  Object.freeze(['chro', 'chief human resources officer', 'chief hr officer']),
  Object.freeze(['cbdo', 'chief business development officer']),
  Object.freeze(['csco', 'chief supply chain officer']),
  Object.freeze(['caio', 'chief ai officer', 'chief artificial intelligence officer']),
  // 常见高管与职能角色唯一缩写 ↔ 全称
  Object.freeze(['md', 'managing director']),
  Object.freeze(['gm', 'general manager']),
  Object.freeze(['vp', 'vice president']),
  Object.freeze(['svp', 'senior vice president']),
  Object.freeze(['evp', 'executive vice president']),
  Object.freeze(['bdm', 'business development manager']),
  Object.freeze(['kam', 'key account manager']),
  Object.freeze(['sdr', 'sales development representative']),
  Object.freeze(['bdr', 'business development representative']),
  Object.freeze(['csm', 'customer success manager']),
  Object.freeze(['cofounder', 'co founder']),
  // 欧陆常见法定/高管唯一缩写与阴阳性写法
  Object.freeze([
    'gf',
    'geschaftsfuhrer',
    'geschaftsfuhrerin',
    'geschaeftsfuehrer',
    'geschaeftsfuehrerin',
    'geschaftsfuhrung',
    'geschaeftsfuehrung',
  ]),
  Object.freeze([
    'pdg',
    'president directeur general',
    'presidente directrice generale',
  ]),
  Object.freeze(['dg', 'directeur general', 'directrice generale']),
  Object.freeze(['dgd', 'directeur general delegue', 'directrice generale deleguee']),
  Object.freeze(['gerant', 'gerante']),
  Object.freeze(['president', 'presidente']),
  Object.freeze(['prokurist', 'prokuristin']),
  Object.freeze(['inhaber', 'inhaberin']),
  Object.freeze(['gesellschafter', 'gesellschafterin']),
  Object.freeze(['einkaufsleiter', 'einkaufsleiterin']),
  Object.freeze(['vertriebsleiter', 'vertriebsleiterin']),
]);

/** 属于缩写形态的等价组词条集合（用于在全称与缩写等价时保证全称优先、缩写绝不顶替全称）。 */
const ABBREVIATED_EQUIVALENT_PHRASES: ReadonlySet<string> = new Set([
  'ceo', 'cfo', 'coo', 'cto', 'cmo', 'cro', 'ciso', 'chro', 'cbdo', 'csco', 'caio',
  'md', 'gm', 'vp', 'svp', 'evp', 'bdm', 'kam', 'sdr', 'bdr', 'csm',
  'gf', 'pdg', 'dg', 'dgd',
]);

/** 封闭词级缩写展开表（用于 VP of Sales ↔ Vice President Sales、Dir. Marketing ↔ Director Marketing 等）。 */
export const TITLE_TOKEN_ABBREVIATIONS: Readonly<Record<string, string>> = Object.freeze({
  svp: 'senior vice president',
  evp: 'executive vice president',
  avp: 'assistant vice president',
  vp: 'vice president',
  sr: 'senior',
  jr: 'junior',
  dir: 'director',
  mgr: 'manager',
  exec: 'executive',
  asst: 'assistant',
  assoc: 'associate',
  dept: 'department',
  ops: 'operations',
  hr: 'human resources',
  bd: 'business development',
  bizdev: 'business development',
  qa: 'quality assurance',
  pr: 'public relations',
  it: 'information technology',
  r_and_d: 'research and development',
});

/** 仅作语法连接、在头衔结构比较时忽略的介词/冠词。 */
const TITLE_CONNECTOR_STOPWORDS: ReadonlySet<string> = new Set([
  'of', 'the', 'for', 'in', 'at', 'de', 'du', 'des', 'la', 'le', 'der', 'die', 'das', 'di', 'del', 'della',
]);

/** 常见后接逗号加部门名的职级前缀（如 "VP, Sales" / "Director, Marketing"），此类逗号不是双帽分隔符。 */
const COMMA_HEAD_PREFIX_RE =
  /^(?:(?:senior|executive|assistant|associate|managing|global|regional|group|deputy|chief)\s+)?(?:vp|svp|evp|avp|vice\s+president|director|head|manager|lead|partner|president|chair(?:man|woman|person)?)$/iu;

/** 识别明确岗位头衔（用于允许 "Co-Founder & CEO" ↔ "Chief Executive Officer" 这类双帽包含匹配，避免裸部门词误配）。 */
const RECOGNIZED_ROLE_HEAD_RE =
  /\b(?:chief|officer|president|director|directeur|directrice|direttore|diretor|manager|head|lead|leader|founder|cofounder|owner|partner|principal|counsel|attorney|lawyer|engineer|ingenieur|architect|scientist|specialist|analyst|coordinator|consultant|assistant|associate|executive|accountant|controller|auditor|buyer|recruiter|representative|leiter|leiterin|leitung|geschaftsfuhrer|geschaftsfuhrerin|geschaeftsfuehrer|geschaeftsfuehrerin|vorstand|prokurist|prokuristin|gerant|gerante|inhaber|inhaberin|gesellschafter|gesellschafterin|responsable|responsabile|amministratore|administrador|titolare)\b/iu;

/**
 * 泛化/法定治理型头衔（本身不代表某个排他业务部门，例如英国工商统一写入的 Director）：
 * 同页或同一次运行中，此类头衔与具体业务职务（如 CEO / CMO / Head of Sales）不视为互相冲突的岗位。
 */
export const UMBRELLA_ROLE_TITLES: ReadonlySet<string> = new Set([
  'director',
  'company director',
  'statutory director',
  'non executive director',
  'ned',
  'officer',
  'member',
  'board member',
  'board director',
  'board',
  'chairman',
  'chairwoman',
  'chairperson',
  'chair',
  'founder',
  'cofounder',
  'co founder',
  'owner',
  'co owner',
  'partner',
  'managing partner',
  'principal',
  'shareholder',
  'proprietor',
  'inhaber',
  'inhaberin',
  'gesellschafter',
  'gesellschafterin',
  'grunder',
  'grunderin',
  'mitgrunder',
  'mitgrunderin',
  'vorstand',
  'prokurist',
  'prokuristin',
  'titolare',
  'socio',
  'fondatore',
  'fondateur',
  'associe',
  'eigenaar',
  'oprichter',
  'bestuurder',
  'management',
  'leadership',
  'executive',
  'executive team',
  'senior leadership',
  'team',
  'staff',
  'contact',
  'ansprechpartner',
  'ansprechpartnerin',
]);

export type TitleFunctionalDomain =
  | 'executive'
  | 'finance'
  | 'sales'
  | 'marketing'
  | 'engineering'
  | 'product'
  | 'operations'
  | 'procurement'
  | 'hr'
  | 'legal'
  | 'customer_success';

/**
 * 封闭职能域规则表：用于判定两个非等价头衔是否明显属于两个不同岗位（如 CFO=finance vs Sales Manager=sales）。
 * 多义缩写（CPO/CCO/CDO/CSO/CIO/CAO/CLO/PM 等）均不在此表，避免按猜测归域导致误并。
 */
const FUNCTIONAL_DOMAIN_PATTERNS: readonly {
  readonly domain: TitleFunctionalDomain;
  readonly pattern: RegExp;
}[] = Object.freeze([
  {
    domain: 'executive',
    pattern:
      /\b(?:ceo|chief\s+executive|managing\s+director|md|general\s+manager|gm|(?<!\bvice\s+)president(?:e)?|chief\s+of\s+staff|geschaftsfuhrer(?:in)?|geschaeftsfuehrer(?:in)?|geschaftsfuhrung|geschaeftsfuehrung|gf|pdg|dg|dgd|directeur\s+general|directrice\s+generale|gerant(?:e)?|amministratore\s+delegato|director\s+general)\b/iu,
  },
  {
    domain: 'finance',
    pattern:
      /\b(?:cfo|chief\s+financ(?:ial|e)|finance|financial|accounting|accountant|controller|controlling|treasury|treasurer|tax|audit|auditor|bookkeeper|buchhaltung|finanz\p{L}*)\b/iu,
  },
  {
    domain: 'sales',
    pattern:
      /\b(?:cro|chief\s+revenue|chief\s+commercial|chief\s+sales|sales|revenue|commercial|business\s+development|bdm|bdr|sdr|account\s+executive|key\s+account|kam|account\s+manager|partnerships?|vertrieb\p{L}*|verkauf\p{L}*|vendite|ventas|ventes|commerciale)\b/iu,
  },
  {
    domain: 'marketing',
    pattern:
      /\b(?:cmo|chief\s+marketing|marketing|brand|communications?|public\s+relations|demand\s+gen(?:eration)?|content|seo|growth|social\s+media|events?)\b/iu,
  },
  {
    domain: 'engineering',
    pattern:
      /\b(?:cto|ciso|caio|chief\s+(?:technology|technical|information|information\s+security|data|ai|artificial\s+intelligence)|engineering|engineer|technical|technology|software|developer|devops|architect|information\s+technology|cybersecurity|security|infrastructure|data\s+scien\p{L}*|r_and_d|research|scientist|technik\p{L}*|entwicklung|ingenieur\p{L}*|ingenierie)\b/iu,
  },
  {
    domain: 'product',
    pattern:
      /\b(?:chief\s+product|product\s+(?:management|manager|director|lead|owner|officer|head|vp)|(?:vice\s+president|vp|director|head|manager|lead)\s+(?:of\s+)?product|ux|ui|design(?:er)?|produktmanagement)\b/iu,
  },
  {
    domain: 'operations',
    pattern:
      /\b(?:coo|csco|chief\s+operat(?:ing|ions)|chief\s+supply\s+chain|(?<!\b(?:people|sales|revenue|marketing|dev|it|sec|ml)\s+)operations?|operational|supply\s+chain|logistics?|logistik\p{L}*|manufacturing|production|produktion\p{L}*|fertigung|plant|factory|warehouse|quality\s+assurance|quality|facilities|administration|administrative|office\s+manager|betrieb\p{L}*)\b/iu,
  },
  {
    domain: 'procurement',
    pattern:
      /\b(?:chief\s+procurement|procurement|purchasing|sourcing|buyer|category\s+manager|vendor\s+management|einkauf\p{L}*|beschaffung\p{L}*|acquisti|compras|achats?|inkoop)\b/iu,
  },
  {
    domain: 'hr',
    pattern:
      /\b(?:chro|chief\s+human\s+resources|chief\s+people|human\s+resources|people\s+(?:operations|ops|director|manager|lead|head|vp)|(?:vice\s+president|vp|director|head|manager|lead)\s+(?:of\s+)?people|talent|recruiting|recruitment|recruiter|personal(?:leiter\p{L}*|leitung|wesen|abteilung|referent\p{L}*|manager\p{L}*|entwicklung)|ausbildung)\b/iu,
  },
  {
    domain: 'legal',
    pattern:
      /\b(?:chief\s+legal|chief\s+compliance|general\s+counsel|legal|counsel|lawyer|attorney|compliance|regulatory|privacy|data\s+protection|dpo|patent|recht\p{L}*|jurist\p{L}*)\b/iu,
  },
  {
    domain: 'customer_success',
    pattern:
      /\b(?:chief\s+customer|customer\s+success|csm|customer\s+support|support|client\s+services?|customer\s+service|onboarding|implementation|kundenbetreuung|kundenberater\p{L}*)\b/iu,
  },
]);

/** 不区分具体业务领域的通用职级/连接词（仅用于未命中封闭领域表时的末级词重叠兜底）。 */
const GENERIC_RANK_TOKENS: ReadonlySet<string> = new Set([
  'chief', 'officer', 'president', 'vice', 'senior', 'junior', 'executive', 'assistant', 'associate',
  'managing', 'general', 'global', 'regional', 'national', 'international', 'group', 'corporate',
  'deputy', 'interim', 'acting', 'head', 'director', 'manager', 'lead', 'leader', 'supervisor',
  'coordinator', 'specialist', 'analyst', 'consultant', 'advisor', 'adviser', 'representative',
  'staff', 'team', 'member', 'principal', 'partner', 'founder', 'cofounder', 'owner', 'board',
  'vp', 'svp', 'evp', 'avp', 'md', 'gm', 'sr', 'jr', 'dir', 'mgr', 'exec', 'asst', 'assoc', 'dept',
  'and', 'or', 'of', 'the', 'for', 'in', 'at', 'to', 'de', 'du', 'des', 'la', 'le', 'der', 'die', 'das',
]);

// 预建 1-to-1 等价索引：phrase -> `eq:<groupIndex>`
const CANONICAL_EQUIVALENCE_INDEX: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  TITLE_EQUIVALENCE_GROUPS.forEach((group, idx) => {
    const id = `eq:${idx}`;
    for (const phrase of group) {
      map.set(phrase, id);
    }
  });
  return map;
})();

function foldAsciiTitleText(raw: string): string {
  return raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/ß/gu, 'ss')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    // 保护复合缩写（如 R&D / Research & Development），避免后续把 & 误拆成双帽分隔符
    .replace(/\b(?:r\s*&\s*d|research\s*(?:&|and)\s*development)\b/gu, 'r_and_d')
    // 折叠带点单字母缩写（C.M.O. / C.E.O. / V.P. / P.D.G.）
    .replace(/\b(?:[a-z]\.){2,}/gu, (match) => match.replace(/\./gu, ''))
    .replace(/\bco[-\s]+founder\b/gu, 'cofounder')
    .replace(/\s+/gu, ' ')
    .trim();
}

function normalizeSingleTitlePhrase(raw: string): string {
  return foldAsciiTitleText(raw)
    .replace(/[^a-z0-9_\p{L}\s]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function expandTitleTokens(normalizedPhrase: string): string {
  if (!normalizedPhrase) return '';
  const rawTokens = normalizedPhrase.split(' ').filter(Boolean);
  const expanded: string[] = [];
  for (const token of rawTokens) {
    if (TITLE_CONNECTOR_STOPWORDS.has(token)) continue;
    const replacement = Object.hasOwn(TITLE_TOKEN_ABBREVIATIONS, token)
      ? TITLE_TOKEN_ABBREVIATIONS[token]!
      : token;
    expanded.push(replacement);
  }
  return expanded.join(' ').replace(/\s+/gu, ' ').trim();
}

function canonicalRoleKey(rawPhrase: string): string {
  const base = normalizeSingleTitlePhrase(rawPhrase);
  if (!base) return '';
  const expanded = expandTitleTokens(base);
  const directEq = CANONICAL_EQUIVALENCE_INDEX.get(base) ?? CANONICAL_EQUIVALENCE_INDEX.get(expanded);
  if (directEq) return directEq;
  return expanded || base;
}

function isAbbreviatedComponent(rawPhrase: string): boolean {
  const base = normalizeSingleTitlePhrase(rawPhrase);
  if (!base) return false;
  if (ABBREVIATED_EQUIVALENT_PHRASES.has(base)) return true;
  // 原始文本含词级缩写（如 "VP Sales" / "Dir. Marketing" / "R&D"）
  const rawTokens = base.split(' ').filter(Boolean);
  return rawTokens.some((token) => {
    if (token === 'r_and_d') {
      // 仅原文是缩写 R&D（而非 "Research & Development"）才算缩写写法
      return /\br\s*&\s*d\b/iu.test(rawPhrase);
    }
    return Object.hasOwn(TITLE_TOKEN_ABBREVIATIONS, token);
  });
}

function isRecognizedRoleComponent(rawPhrase: string): boolean {
  const base = normalizeSingleTitlePhrase(rawPhrase);
  if (!base) return false;
  if (CANONICAL_EQUIVALENCE_INDEX.has(base)) return true;
  const expanded = expandTitleTokens(base);
  if (CANONICAL_EQUIVALENCE_INDEX.has(expanded)) return true;
  return RECOGNIZED_ROLE_HEAD_RE.test(base) || RECOGNIZED_ROLE_HEAD_RE.test(expanded);
}

/**
 * 拆出头衔中的括号别名与双帽组件（如 "Chief Marketing Officer (CMO)"、"Co-Founder & CEO"、"VP, Sales"）。
 * "VP, Sales" 这类「职级前缀 + 逗号 + 部门」保持为单一组件，不拆分。
 */
function extractTitleComponents(raw: string): string[] {
  const folded = foldAsciiTitleText(raw);
  if (!folded) return [];

  const chunks: string[] = [];
  const parenRe = /\(([^()]{1,120})\)/gu;
  let match: RegExpExecArray | null;
  while ((match = parenRe.exec(folded)) !== null) {
    const inside = match[1]?.trim();
    if (inside) chunks.push(inside);
  }
  const withoutParens = folded.replace(parenRe, ' ').replace(/\s+/gu, ' ').trim();
  if (withoutParens) chunks.push(withoutParens);

  const components: string[] = [];
  const seen = new Set<string>();
  const push = (piece: string) => {
    const trimmed = piece.trim();
    if (!trimmed) return;
    const key = normalizeSingleTitlePhrase(trimmed);
    if (!key || seen.has(key)) return;
    seen.add(key);
    components.push(trimmed);
  };

  for (const chunk of chunks) {
    const strongParts = chunk.split(/\s*(?:&|\/|\|)\s*|\s+(?:and|und|et)\s+/iu);
    for (const part of strongParts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed.includes(',')) {
        const commaParts = trimmed.split(',').map((item) => item.trim()).filter(Boolean);
        if (
          commaParts.length >= 2 &&
          (!COMMA_HEAD_PREFIX_RE.test(commaParts[0]!) ||
            commaParts.slice(1).every((item) => isRecognizedRoleComponent(item)))
        ) {
          for (const cp of commaParts) push(cp);
          continue;
        }
      }
      push(trimmed);
    }
  }
  return components;
}

function singlePhrasesEquivalent(a: string, b: string): boolean {
  const keyA = canonicalRoleKey(a);
  const keyB = canonicalRoleKey(b);
  return Boolean(keyA && keyB && keyA === keyB);
}

/**
 * 判断两个头衔是否等价：
 *  - 整串直接等价（完全一致、唯一含义缩写/全称对照、前缀缩写展开）；
 *  - 或一侧为括号别名/双帽头衔（如 "Chief Marketing Officer (CMO)" / "Co-Founder & CEO" /
 *    "Director (Chief Executive Officer)"），且另一侧明确角色组件全部被其等价覆盖。
 */
export function areTitlesEquivalent(
  titleA: string | null | undefined,
  titleB: string | null | undefined,
): boolean {
  if (!titleA?.trim() || !titleB?.trim()) return false;
  if (singlePhrasesEquivalent(titleA, titleB)) return true;

  const compsA = extractTitleComponents(titleA);
  const compsB = extractTitleComponents(titleB);
  if (compsA.length === 0 || compsB.length === 0) return false;
  if (compsA.length === 1 && compsB.length === 1) {
    return singlePhrasesEquivalent(compsA[0]!, compsB[0]!);
  }

  const allCovered = (smaller: readonly string[], larger: readonly string[]): boolean =>
    smaller.every(
      (item) =>
        isRecognizedRoleComponent(item) &&
        larger.some((candidate) => singlePhrasesEquivalent(item, candidate)),
    );

  return allCovered(compsA, compsB) || allCovered(compsB, compsA);
}

function isUmbrellaComponent(rawPhrase: string): boolean {
  const base = normalizeSingleTitlePhrase(rawPhrase);
  const expanded = expandTitleTokens(base);
  return UMBRELLA_ROLE_TITLES.has(base) || UMBRELLA_ROLE_TITLES.has(expanded);
}

const STATUTORY_WRAPPER_TITLES: ReadonlySet<string> = new Set([
  'director',
  'company director',
  'statutory director',
  'officer',
  'member',
]);

function isStatutoryWrapperComponent(rawPhrase: string): boolean {
  const base = normalizeSingleTitlePhrase(rawPhrase);
  const expanded = expandTitleTokens(base);
  return STATUTORY_WRAPPER_TITLES.has(base) || STATUTORY_WRAPPER_TITLES.has(expanded);
}

function titleCompletenessProfile(raw: string): {
  readonly roleCount: number;
  readonly unexpandedAbbrevCount: number;
  readonly wordCount: number;
} {
  const components = extractTitleComponents(raw);
  const hasFullByRole = new Map<string, boolean>();
  for (const comp of components) {
    const key = canonicalRoleKey(comp);
    if (!key) continue;
    // 若同一头衔同时包含具体岗位和泛化法定外壳（如 "Director (Chief Executive Officer)"），不把外壳误计成额外角色
    if (
      isStatutoryWrapperComponent(comp) &&
      components.some((other) => !isStatutoryWrapperComponent(other))
    ) {
      continue;
    }
    const isFull = !isAbbreviatedComponent(comp);
    hasFullByRole.set(key, (hasFullByRole.get(key) ?? false) || isFull);
  }
  let unexpandedAbbrevCount = 0;
  for (const hasFull of hasFullByRole.values()) {
    if (!hasFull) unexpandedAbbrevCount += 1;
  }
  const withoutParens = raw.replace(/\([^()]{1,120}\)/gu, ' ').trim();
  const wordCount = normalizeSingleTitlePhrase(withoutParens || raw).split(' ').filter(Boolean).length;
  return {
    roleCount: hasFullByRole.size,
    unexpandedAbbrevCount,
    wordCount,
  };
}

/**
 * 两个头衔已判定等价时，判断新观测的写法是否严格比已有写法更完整（全称优先于缩写）：
 *  - 缩写绝不顶替全称（如 "Chief Marketing Officer" 遇到 "CMO" → false）；
 *  - 全称优先替换缩写（如 "CMO" 遇到 "Chief Marketing Officer"、"VP Sales" 遇到 "Vice President of Sales" → true）；
 *  - 不会丢掉双帽角色（如 "Co-Founder & CEO" 遇到 "Chief Executive Officer" → false）；
 *  - 均为全称时仅当新写法严格更完整（如 "Chief Executive" → "Chief Executive Officer"）才替换。
 */
export function isMoreCompleteEquivalentTitle(
  existingTitle: string | null | undefined,
  incomingTitle: string | null | undefined,
): boolean {
  if (!existingTitle?.trim() || !incomingTitle?.trim()) return false;
  if (!areTitlesEquivalent(existingTitle, incomingTitle)) return false;
  const existing = titleCompletenessProfile(existingTitle);
  const incoming = titleCompletenessProfile(incomingTitle);
  if (incoming.roleCount < existing.roleCount) return false;
  if (incoming.roleCount > existing.roleCount) {
    return incoming.unexpandedAbbrevCount <= existing.unexpandedAbbrevCount;
  }
  if (incoming.unexpandedAbbrevCount < existing.unexpandedAbbrevCount) return true;
  if (incoming.unexpandedAbbrevCount > existing.unexpandedAbbrevCount) return false;
  return incoming.wordCount > existing.wordCount;
}

function isPureUmbrellaTitle(raw: string): boolean {
  const components = extractTitleComponents(raw);
  if (components.length === 0) return false;
  return components.every(isUmbrellaComponent);
}

function titleFunctionalDomains(raw: string): Set<TitleFunctionalDomain> {
  const domains = new Set<TitleFunctionalDomain>();
  const base = normalizeSingleTitlePhrase(raw);
  const expanded = expandTitleTokens(base);
  const candidates = [base, expanded];
  for (const component of extractTitleComponents(raw)) {
    const compBase = normalizeSingleTitlePhrase(component);
    const compExpanded = expandTitleTokens(compBase);
    candidates.push(compBase, compExpanded);
  }
  for (const text of candidates) {
    if (!text) continue;
    for (const rule of FUNCTIONAL_DOMAIN_PATTERNS) {
      if (rule.pattern.test(text)) {
        domains.add(rule.domain);
      }
    }
  }
  return domains;
}

function distinctiveTitleTokens(raw: string): Set<string> {
  const base = normalizeSingleTitlePhrase(raw);
  const expanded = expandTitleTokens(base);
  const out = new Set<string>();
  for (const token of `${base} ${expanded}`.split(' ')) {
    if (token.length >= 3 && !GENERIC_RANK_TOKENS.has(token)) {
      out.add(token);
    }
  }
  return out;
}

function setsIntersect(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

/**
 * 判断两个非空、非等价头衔是否明显属于两个不同岗位（例如 CFO vs Sales Manager，或无法判断等价的歧义缩写 CPO vs Chief Procurement Officer）。
 *
 * 判定保守（宁可判为冲突保持两条，也不误并不同职位）：
 *  - 等价头衔或任一方无头衔 → false；
 *  - 任一方为泛化/法定治理型头衔（如工商 Director、Founder、Owner、Leadership）→ false；
 *  - 双方都命中封闭职能域且存在交集（如 VP Marketing vs Head of Marketing）→ false；
 *  - 双方命中互不相交的封闭职能域（如 CFO[finance] vs Sales Manager[sales]）→ true；
 *  - 任一方未命中封闭职能域时（含未收录的多义缩写 CPO/CCO/CDO/CSO/CIO/CAO 等），仅当存在共同的具体业务词才视为非冲突，否则 true。
 */
export function areTitlesClearlyDistinctRoles(
  titleA: string | null | undefined,
  titleB: string | null | undefined,
): boolean {
  if (!titleA?.trim() || !titleB?.trim()) return false;
  if (areTitlesEquivalent(titleA, titleB)) return false;
  if (isPureUmbrellaTitle(titleA) || isPureUmbrellaTitle(titleB)) return false;

  const domainsA = titleFunctionalDomains(titleA);
  const domainsB = titleFunctionalDomains(titleB);

  if (domainsA.size > 0 && domainsB.size > 0) {
    return !setsIntersect(domainsA, domainsB);
  }

  const tokensA = distinctiveTitleTokens(titleA);
  const tokensB = distinctiveTitleTokens(titleB);
  return !(tokensA.size > 0 && tokensB.size > 0 && setsIntersect(tokensA, tokensB));
}
