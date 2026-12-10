/**
 * B5 重复联系人清点与合并共享姓名规范化与比较纯模块（零 I/O、零副作用）。
 *
 * 综合 `#1350`（`person-name.ts` / `person-binding.ts` / `contact-title-equivalence.ts`）
 * 与 `#1363`（`page-person-contact-verifier.ts` / `person-name-evidence.ts`）补强后的同名防误并规则：
 *  1. 称谓剥离（西欧/英语/拉美/俄语/泰语/越语/土语，保留性别称谓冲突识别，单字母 `M.` 防误剥首字母）；
 *  2. 学位头衔剥离（前置德欧多段学位串与后置逗号/括号学位，绝不剥真实姓氏 `Ma`/`Ba`/`Ing` 及代际后缀 `Jr.`/`Sr.`/`II`/`III`）；
 *  3. 职业头衔剥离（前置职业称谓 `Ing.`/`Lic.`/`Avv.`/`RA`/`StB` 等、标签前缀 `CEO: `、分隔符/逗号后置职务、CJK 职务后缀）；
 *  4. CJK 敬称剥离（中文 `先生/女士/小姐/老师/博士/教授`、日文 `さん/様/さま/氏/殿/先生/君`、韩文 `님/씨/선생님/교수/박사` 及 CJK 内部空白归一）；
 *  5. 词序不同归一（`Surname, Given` 逗号翻转与多词姓名无序词袋比对，含德语变音 `ä/ö/ü/ß` 与拉丁/西里尔音译折叠）。
 */
import {
  CJK_NON_PERSON_ENTITY_RE,
  NON_PERSON_CJK_PHRASE_RE,
  transliterateCyrillicToLatin,
} from '../../src/common/person-name-evidence';
import {
  areTitlesEquivalent,
  UMBRELLA_ROLE_TITLES,
  TITLE_EQUIVALENCE_GROUPS,
} from '../../src/discovery/contact-title-equivalence';

export type NameTransformTag =
  | 'raw_exact'
  | 'salutation_stripped'
  | 'academic_title_stripped'
  | 'occupational_title_stripped'
  | 'cjk_honorific_stripped'
  | 'word_order_reordered'
  | 'diacritic_or_umlaut_folded'
  | 'punctuation_or_space_normalized'
  | 'initial_or_middle_compatible';

export type SalutationGender = 'male' | 'female' | null;

export interface CanonicalPersonNameProfile {
  readonly raw: string;
  /** 去除称谓/学位/职业头衔/CJK敬称后的可读核心名（仅用于内存匹配，绝不直接落盘/打印）。 */
  readonly coreDisplay: string;
  /** 是否以 CJK 脚本为主。 */
  readonly isCjk: boolean;
  /** 规范化顺序键（德语变音按标准 `ae/oe/ue` + 去音标）。 */
  readonly orderedKey: string;
  /** 规范化词序无关键（sorted tokens）。 */
  readonly sortedKey: string;
  /** 德语 umlaut 折叠后的词序无关键（`ä|ae->a`, `ö|oe->o`, `ü|ue->u`），用于匹配 `Müller` ↔ `Mueller` ↔ `Muller`。 */
  readonly umlautFoldSortedKey: string;
  /** 规范化词元列表（德语标准形）。 */
  readonly tokens: readonly string[];
  /** umlaut 折叠词元列表。 */
  readonly umlautFoldTokens: readonly string[];
  /** 是否满足纯姓名合并的信息量门槛（CJK ≥ 2 字；非 CJK ≥ 2 个长度 ≥ 2 的非首字母词）。 */
  readonly hasSufficientName: boolean;
  /** 代际后缀（`jr` / `sr` / `ii` / `iii` / `iv`）；绝不剥除用于防父子误并。 */
  readonly generationSuffix: string | null;
  readonly parentheticalNotes: readonly string[];
  /** 显式性别称谓（如 `Herr` vs `Frau`、`Mr.` vs `Ms.`、`先生` vs `女士`）。 */
  readonly salutationGender: SalutationGender;
  /** 本条姓名规范化触发的变换类别。 */
  readonly selfTransforms: readonly NameTransformTag[];
}

export type NameMatchKind =
  | 'exact'
  | 'compatible_partial'
  | 'conflict_generation'
  | 'conflict_gender'
  | 'different_qualifier'
  | 'none';

export interface NameComparisonResult {
  readonly kind: NameMatchKind;
  readonly transforms: readonly NameTransformTag[];
}

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const PURE_CJK_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\s·・]+$/u;
const HAS_KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HAS_HANGUL_RE = /[\p{Script=Hangul}]/u;
const HAS_CYRILLIC_RE = /[\u0400-\u04FF]/u;

/** 仅在明确性别称谓对立时用于拦截夫妻/男女同名姓误并。 */
const MALE_SALUTATIONS = new Set([
  'mr',
  'herr',
  'herrn',
  'monsieur',
  'sr',
  'senor',
  'señor',
  'don',
  'signor',
  'sig',
  'pan',
  'dhr',
  'นาย',
  'ông',
  'ong',
  'anh',
  'bey',
]);

const FEMALE_SALUTATIONS = new Set([
  'mrs',
  'ms',
  'miss',
  'frau',
  'fr',
  'madame',
  'mademoiselle',
  'mme',
  'mlle',
  'sra',
  'srta',
  'senora',
  'señora',
  'dona',
  'doña',
  'signora',
  'sigra',
  'pani',
  'mevr',
  'นาง',
  'นางสาว',
  'น.ส.',
  'bà',
  'ba',
  'chị',
  'chi',
  'cô',
  'co',
  'hanim',
  'hanım',
]);

/**
 * 前置一般称谓（含性别与中性称谓；注意 `sr` 仅在开头算 Señor，绝不在尾部当 Senior 剥）。
 * 刻意不收 `Don`/`Dona`/`Doña`/`Pan`/`Pani`：它们同时是常见真实名或姓（Don Smith、Pan Wei），剥掉会让
 * 「Don Michael Smith」与另一位「Michael Smith」变成同名（合并方向偏欠并，宁可少并）。
 */
const LEADING_SALUTATION_WORDS = new Set([
  'mr',
  'mrs',
  'ms',
  'miss',
  'mx',
  'herr',
  'herrn',
  'frau',
  'monsieur',
  'madame',
  'mademoiselle',
  'mme',
  'mlle',
  'sr',
  'sra',
  'srta',
  'senor',
  'señor',
  'senora',
  'señora',
  'signor',
  'signora',
  'sig',
  'sigra',
  'dhr',
  'mevr',
  'ип',
]);

/** 前置带点缩写称谓（无点时可能是真姓/名，故必须带点或明确后接 ≥ 2 词）。 */
const LEADING_DOTTED_SALUTATIONS = new Set(['fr.', 'm.']);

/** 泰语称谓（常与名字无空格紧连）。 */
const THAI_LEADING_SALUTATION_RE = /^(คุณ|นาย|นางสาว|นาง|น\.ส\.)\s*/u;
const THAI_LEADING_ACADEMIC_RE = /^(ดร\.|ผศ\.|รศ\.|ศ\.|อ\.|นพ\.|พญ\.|ทพ\.)\s*/u;

/** 越南语称谓（仅开头且后接姓名时剥离；注意 `Bà`/`Cô` 带变音才按越语称谓剥，防误伤拉丁姓名 `Ba`/`Co`）。 */
const VIET_LEADING_SALUTATION_RE = /^(Anh|Chị|Ông|Bà|Cô|Chú|Em|Bác|Thầy)\s+(?=\p{Lu})/u;
const VIET_LEADING_ACADEMIC_RE = /^(?:PGS|GS|TS|ThS|KS|BS)\.?\s+(?=\p{Lu})/u;

/** 土耳其语后置敬称。 */
const TURKISH_TRAILING_SALUTATION_RE = /\s+(Bey|Han[ıi]m)$/iu;

/** 前置学术/学位头衔词（位置感知，遇真名即停）。 */
const LEADING_ACADEMIC_TOKENS = new Set([
  'dr',
  'prof',
  'profa',
  'dipl',
  'phd',
  'mba',
  'bsc',
  'msc',
  'beng',
  'meng',
  'llm',
  'llb',
  'habil',
  'dott',
  'dottssa',
  'priv',
  'doz',
  'univ',
  'pd',
]);

/** 多段德语学位串组成词（`Dipl.-Wirt.-Ing.` / `Dr. rer. nat.` / `Dr. med.`）。 */
const ACADEMIC_COMPOUND_PARTS = new Set([
  'dr',
  'prof',
  'profa',
  'dipl',
  'ing',
  'med',
  'rer',
  'nat',
  'phil',
  'jur',
  'iur',
  'oec',
  'paed',
  'chem',
  'phys',
  'math',
  'inform',
  'inf',
  'wirt',
  'kfm',
  'kff',
  'kffr',
  'betriebswirt',
  'betriebsw',
  'volkswirt',
  'volksw',
  'sozialwirt',
  'verwaltungswirt',
  'verw',
  'mag',
  'hon',
  'hc',
  'mult',
  'habil',
  'univ',
  'priv',
  'doz',
  'dott',
  'dottssa',
  'sc',
  'techn',
  'agr',
  'theol',
  'pol',
  'soc',
]);

/** 紧跟已剥学术头衔之后的空格分写学术后缀（如 `Dr. med. Hans`、`Dr. rer. nat. Anna`、`Dipl. Ing. Klaus`）。 */
const FOLLOWING_ACADEMIC_SUFFIX = new Set([
  'med',
  'rer',
  'nat',
  'ing',
  'mag',
  'hon',
  'hc',
  'phil',
  'jur',
  'iur',
  'oec',
  'mult',
  'habil',
  'sc',
  'techn',
  'pol',
  'dent',
  'vet',
]);

/** 尾部后置学位/资质词（逗号后或末尾出现时剥离；绝不含 `ma`/`ba` 无点形与 `jr`/`sr`）。 */
const TRAILING_ACADEMIC_PLAIN = new Set([
  'phd',
  'md',
  'mba',
  'msc',
  'bsc',
  'meng',
  'beng',
  'llm',
  'llb',
  'jd',
  'dba',
  'edd',
  'cfa',
  'cpa',
  'pmp',
  'ceng',
  'peng',
  'esq',
  'frics',
  'fcca',
  'acca',
  'aca',
  'fca',
]);

/** 仅带点或大写缩写形时才剥的尾部学位（防伤真实姓氏 `Ma` / `Ba` / `Pe`）。 */
const TRAILING_ACADEMIC_DOTTED_RE =
  /^(?:ph\.?d\.?|m\.d\.|m\.b\.a\.|m\.sc\.?|b\.sc\.?|m\.eng\.?|b\.eng\.?|ll\.m\.?|ll\.b\.?|j\.d\.|b\.a\.|m\.a\.|p\.e\.|dr\.|prof\.|dipl\.?-?(?:wirt\.?-?)?(?:ing|kfm|kffr?|inf(?:orm)?|betriebsw(?:irt)?|volksw(?:irt)?|phys|chem|math|oec)\.?)$/iu;

/** 前置职业头衔（仅位置感知剥离；如 `Ing.` 必须带点，防伤真姓 `Erik Ing`）。 */
const LEADING_OCCUPATIONAL_WORDS = new Set([
  'lic',
  'arq',
  'mtro',
  'mtra',
  'rechtsanwalt',
  'rechtsanwältin',
  'rechtsanwaeltin',
  'steuerberater',
  'steuerberaterin',
  'wirtschaftsprüfer',
  'wirtschaftspruefer',
  'wirtschaftsprüferin',
  'architekt',
  'architektin',
  'avv',
  'geom',
  'rag',
  'atty',
  'adv',
  'engr',
  'maitre',
  'maître',
]);

const LEADING_OCCUPATIONAL_DOTTED = new Set([
  'ing.',
  'eng.',
  'ir.',
  'c.p.',
  'arch.',
  'mag.',
  'me.',
]);

const LEADING_OCCUPATIONAL_UPPER_ABBREV = new Set(['RA', 'StB', 'WP', 'CP', 'CEO', 'CFO', 'COO', 'CTO', 'CMO']);

/** 非人名 CJK 敬称干扰拦截（与 `person-name-evidence.ts` 口径一致）。 */
const NON_PERSON_CJK_HONORIFIC_RE =
  /^(?:お客|お客様|皆|皆様|会員|会員様|ご?担当者?|取引先|企業|法人|関係各位|客户|各位|尊敬的|고객|회원|방문자|여러분|선생|사장|대표|관리자|담당자|운영자)(?:様|さま|さん|님|씨|先生|女士|小姐)?$/u;

/** 识别粘在姓名里的西文职业头衔（如 `John Smith, CEO`、`Hans Müller - Geschäftsführer`、`CEO: Hans Müller`）。 */
const EMBEDDED_ROLE_HEAD_RE =
  /\b(?:ceo|cfo|coo|cto|cmo|cro|cio|cpo|cco|cdo|cso|ciso|chro|cbdo|csco|caio|chief|officer|president|presidente|vp|svp|evp|avp|vice\s+president|managing\s+director|general\s+manager|director|directeur|directrice|direttore|diretor|diretora|manager|gerente|gerant|gerante|gérant|gérante|head\s+of|lead|leader|founder|co-?founder|owner|co-?owner|partner|principal|chairman|chairwoman|chairperson|geschäftsführer(?:in)?|geschaeftsfuehrer(?:in)?|geschäftsführung|geschaeftsfuehrung|vorstand|prokurist(?:in)?|inhaber(?:in)?|gesellschafter(?:in)?|vertriebsleiter(?:in)?|einkaufsleiter(?:in)?|projektleiter(?:in)?|abteilungsleiter(?:in)?|ansprechpartner(?:in)?|responsable|responsabile|amministratore|administrador|titolare|sales|marketing|procurement|purchasing|engineering|operations|finance|account\s+manager|key\s+account|business\s+development|engineer|ingenieur|consultant|advisor|counsel|attorney|lawyer|dyrektor|prezes|kierownik|yetkili|müdür|mudur|директор|менеджер|руководитель)\b|(?:总经理|副总经理|董事长|总裁|副总裁|销售总监|采购总监|技术总监|运营总监|市场总监|财务总监|总监|经理|主管|部长|负责人|代表取締役|取締役|専務|常務|社長|部長|課長|代表|팀장|부장|과장|차장|대리|실장|대표이사|대표|이사|사장|매니저)/iu;

// A role word inside a longer note does not make the whole note cosmetic.
const standaloneRoleLabels = new Set([...UMBRELLA_ROLE_TITLES, ...TITLE_EQUIVALENCE_GROUPS.flat()]);
const roleWords = new RegExp(EMBEDDED_ROLE_HEAD_RE.source, 'giu');
function isParentheticalRole(text: string): boolean {
  const folded = text.toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '');
  return standaloneRoleLabels.has(folded) || text.replace(roleWords, '').trim() === '';
}

function canonicalGeneration(token: string): string {
  const key = token.toLowerCase().replace(/\.$/u, '');
  if (key === 'jun' || key === 'junior') return 'jr';
  if (key === 'sen' || key === 'senior') return 'sr';
  return key;
}

const GENERATION_SUFFIX_RE = /(?:,\s*|\s+)(jr\.?|jun\.?|junior|sr\.?|sen\.?|senior|ii|iii|iv)\s*$/iu;

function foldSingleToken(raw: string, mode: 'standard' | 'umlaut_fold'): string {
  let s = raw.normalize('NFC').toLowerCase().trim();
  if (!s) return '';
  if (HAS_CYRILLIC_RE.test(s)) {
    s = transliterateCyrillicToLatin(s);
  }
  s = s
    .replace(/ł/gu, 'l')
    .replace(/ı/gu, 'i')
    .replace(/ß/gu, 'ss')
    .replace(/æ/gu, 'ae')
    .replace(/œ/gu, 'oe')
    .replace(/ø/gu, 'o')
    .replace(/đ/gu, 'd');
  if (mode === 'standard') {
    s = s
      .replace(/ä/gu, 'ae')
      .replace(/ö/gu, 'oe')
      .replace(/ü/gu, 'ue')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/gu, '');
  } else {
    s = s
      .replace(/ä|ae/gu, 'a')
      .replace(/ö|oe/gu, 'o')
      .replace(/ü|ue/gu, 'u')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/gu, '');
  }
  return s.replace(/[^\p{L}\p{N}]+/gu, '');
}

function isRecognizedEmbeddedRoleTitle(segment: string): boolean {
  const cleaned = segment
    .normalize('NFKC')
    .replace(/^[-–—•·:\s|/,]+|[-–—•·:\s|/,]+$/gu, '')
    .trim();
  if (!cleaned || cleaned.length > 96) return false;
  const lowered = cleaned.toLowerCase().replace(/[^a-z0-9\s]/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (UMBRELLA_ROLE_TITLES.has(lowered)) return true;
  if (areTitlesEquivalent(cleaned, cleaned) && EMBEDDED_ROLE_HEAD_RE.test(cleaned)) return true;
  return EMBEDDED_ROLE_HEAD_RE.test(cleaned);
}

function isAcademicTokenAtLeading(token: string, prevWasAcademic: boolean): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  const parts = lower.split(/[-.]/u).filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.length > 1) {
    return parts.every((p) => ACADEMIC_COMPOUND_PARTS.has(p));
  }
  const single = parts[0]!;
  if (LEADING_ACADEMIC_TOKENS.has(single)) return true;
  if (prevWasAcademic) {
    if (FOLLOWING_ACADEMIC_SUFFIX.has(single)) return true;
    if (ACADEMIC_COMPOUND_PARTS.has(single) && trimmed.endsWith('.')) return true;
  }
  return false;
}

function isTrailingAcademicSegment(segment: string): boolean {
  const tokens = segment.trim().split(/\s+/u).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 4) return false;
  return tokens.every((tok) => {
    if (TRAILING_ACADEMIC_DOTTED_RE.test(tok)) return true;
    const bare = tok.toLowerCase().replace(/\.$/u, '');
    if (TRAILING_ACADEMIC_PLAIN.has(bare)) return true;
    const parts = bare.split(/[-.]/u).filter(Boolean);
    return parts.length > 1 && parts.every((p) => ACADEMIC_COMPOUND_PARTS.has(p));
  });
}

function stripLeadingOccupationalPrefix(
  tokens: string[],
  startIndex: number,
): { nextIndex: number; stripped: boolean } {
  let idx = startIndex;
  let stripped = false;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    const lower = tok.toLowerCase();
    const bare = lower.replace(/\.+$/u, '');
    const remainingAfter = tokens.length - idx - 1;
    if (remainingAfter < 1) break;
    if (LEADING_OCCUPATIONAL_DOTTED.has(lower)) {
      // `Me.` / `Ir.` / `Ing.` 仅后接 ≥1 词时剥离
      if (lower === 'me.' && remainingAfter < 2) break;
      idx += 1;
      stripped = true;
      continue;
    }
    if (LEADING_OCCUPATIONAL_WORDS.has(bare)) {
      idx += 1;
      stripped = true;
      continue;
    }
    if (LEADING_OCCUPATIONAL_UPPER_ABBREV.has(tok.replace(/\.+$/u, '')) && remainingAfter >= 2) {
      idx += 1;
      stripped = true;
      continue;
    }
    break;
  }
  return { nextIndex: idx, stripped };
}

function stripCjkSuffixes(
  input: string,
): {
  text: string;
  strippedHonorific: boolean;
  strippedAcademic: boolean;
  strippedOccupational: boolean;
  gender: SalutationGender;
} {
  let text = input.trim();
  let strippedHonorific = false;
  let strippedAcademic = false;
  let strippedOccupational = false;
  let gender: SalutationGender = null;

  if (!CJK_SCRIPT_RE.test(text)) {
    return { text, strippedHonorific, strippedAcademic, strippedOccupational, gender };
  }
  const compactWhole = text.replace(/\s+/gu, '');
  if (NON_PERSON_CJK_HONORIFIC_RE.test(compactWhole)) {
    return { text, strippedHonorific, strippedAcademic, strippedOccupational, gender };
  }

  // 迭代剥除末尾 CJK 敬称、学位和职业头衔（如 `田中太郎 部長様` -> `田中太郎`、`王明 博士` -> `王明`）
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;

    // 1) 韩语敬称/学位/职务
    if (HAS_HANGUL_RE.test(text)) {
      const krHon = /^([\uAC00-\uD7A3\s]{1,8}?)\s*(선생님|선생|님|씨)$/u.exec(text);
      if (krHon && krHon[1]!.replace(/\s+/gu, '').length >= 1) {
        const stem = krHon[1]!.trim();
        if (!NON_PERSON_CJK_HONORIFIC_RE.test(stem.replace(/\s+/gu, ''))) {
          text = stem;
          strippedHonorific = true;
          changed = true;
          continue;
        }
      }
      const krAcad = /^([\uAC00-\uD7A3\s]{2,8}?)\s*(박사|교수)$/u.exec(text);
      if (krAcad && krAcad[1]!.replace(/\s+/gu, '').length >= 2) {
        text = krAcad[1]!.trim();
        strippedAcademic = true;
        changed = true;
        continue;
      }
      const krRole =
        /^([\uAC00-\uD7A3\s]{1,8}?)\s*(팀장|부장|과장|차장|대리|실장|대표이사|대표|이사|사장|매니저)$/u.exec(
          text,
        );
      if (krRole && krRole[1]!.replace(/\s+/gu, '').length >= 1) {
        const stem = krRole[1]!.trim();
        if (!NON_PERSON_CJK_HONORIFIC_RE.test(stem.replace(/\s+/gu, ''))) {
          text = stem;
          strippedOccupational = true;
          changed = true;
          continue;
        }
      }
    }

    // 2) 日语敬称/职务（含假名或日语敬称 `さん`/`様`/`さま`/`氏`/`殿`/`君`/`ちゃん`）
    const jpHon =
      /^([\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF\s]{1,10}?)\s*(さん|様|さま|氏|殿|君|ちゃん)$/u.exec(
        text,
      );
    if (jpHon && jpHon[1]!.replace(/\s+/gu, '').length >= 1) {
      const stem = jpHon[1]!.trim();
      if (!NON_PERSON_CJK_HONORIFIC_RE.test(stem.replace(/\s+/gu, ''))) {
        text = stem;
        strippedHonorific = true;
        changed = true;
        continue;
      }
    }

    // 3) 中文/汉字敬称（`先生`/`女士`/`小姐`/`老师`/`同志`）
    const zhHon = /^([\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF\s]{1,10}?)\s*(先生|女士|小姐|老师|同志)$/u.exec(
      text,
    );
    if (zhHon && zhHon[1]!.replace(/\s+/gu, '').length >= 1) {
      const stem = zhHon[1]!.trim();
      const suffix = zhHon[2]!;
      if (!NON_PERSON_CJK_HONORIFIC_RE.test(stem.replace(/\s+/gu, ''))) {
        text = stem;
        strippedHonorific = true;
        if (suffix === '女士' || suffix === '小姐') {
          gender = 'female';
        } else if (suffix === '先生' && !HAS_KANA_RE.test(stem)) {
          gender = 'male';
        }
        changed = true;
        continue;
      }
    }

    // 4) 中文/日文学位（`博士`/`教授`）
    const cjkAcad = /^([\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF\s]{1,10}?)\s*(博士|教授)$/u.exec(text);
    if (cjkAcad && cjkAcad[1]!.replace(/\s+/gu, '').length >= 1) {
      const stem = cjkAcad[1]!.trim();
      if (!NON_PERSON_CJK_HONORIFIC_RE.test(stem.replace(/\s+/gu, ''))) {
        text = stem;
        strippedAcademic = true;
        changed = true;
        continue;
      }
    }

    // 5) 中文/日文职务后缀（`总经理`/`董事长`/`总裁`/`经理`/`总监`/`主管`/`部长`/`部長`/`課長`/`社長`/`取締役`/`代表`）
    const cjkRole =
      /^([\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF\s]{1,10}?)\s*(总经理|副总经理|董事长|总裁|副总裁|经理|总监|主管|部长|代表取締役|取締役|専務|常務|社長|部長|課長|係長|代表)$/u.exec(
        text,
      );
    if (cjkRole && cjkRole[1]!.replace(/\s+/gu, '').length >= 1) {
      const stem = cjkRole[1]!.trim();
      if (!NON_PERSON_CJK_HONORIFIC_RE.test(stem.replace(/\s+/gu, ''))) {
        text = stem;
        strippedOccupational = true;
        changed = true;
        continue;
      }
    }

    if (!changed) break;
  }

  return { text, strippedHonorific, strippedAcademic, strippedOccupational, gender };
}

/** 解析单个联系人全名并生成规范化身份画像（支持称谓、学位、职业头衔、CJK敬称、词序归一）。 */
export function buildCanonicalPersonNameProfile(raw: string): CanonicalPersonNameProfile {
  const nfc = (raw ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const transforms = new Set<NameTransformTag>();
  if (!nfc) {
    return {
      raw,
      coreDisplay: '',
      isCjk: false,
      orderedKey: '',
      sortedKey: '',
      umlautFoldSortedKey: '',
      tokens: [],
      umlautFoldTokens: [],
      hasSufficientName: false,
      generationSuffix: null,
      parentheticalNotes: [],
      salutationGender: null,
      selfTransforms: [],
    };
  }

  let working = nfc;
  let salutationGender: SalutationGender = null;

  // Retain identity qualifiers separately. Only known degrees and roles are cosmetic.
  const parentheticalNotes: string[] = [];
  let generationSuffix: string | null = null;
  working = working.replace(/\(([^()]+)\)/gu, (_match, inner: string) => {
    const text = inner.trim();
    const token = text.toLowerCase().replace(/\.$/u, '');
    const gen = GENERATION_SUFFIX_RE.exec(` ${text}`);
    if (gen && gen.index === 0) {
      const suffix = canonicalGeneration(gen[1]!);
      if (generationSuffix && generationSuffix !== suffix) parentheticalNotes.push(text);
      generationSuffix = suffix;
      return ' ';
    }
    if (MALE_SALUTATIONS.has(token) || ['男', '先生'].includes(token)) {
      salutationGender = 'male';
    } else if (FEMALE_SALUTATIONS.has(token) || ['女', '女士', '小姐'].includes(token)) {
      salutationGender = 'female';
    } else if (/(?:^|[^\p{L}\p{N}])(?:jr|jun|junior|sr|sen|senior|ii|iii|iv|男|女)(?:$|[^\p{L}\p{N}])/iu.test(text)) {
      parentheticalNotes.push(text.toLowerCase());
    } else if (isTrailingAcademicSegment(text)) {
      transforms.add('academic_title_stripped');
    } else if (isParentheticalRole(text)) {
      transforms.add('occupational_title_stripped');
    } else {
      parentheticalNotes.push(text.toLowerCase());
    }
    return ' ';
  }).replace(/\s+/gu, ' ').trim();

  // 2) 剥除前导冒号职业标签（如 `CEO: Hans Müller`、`Geschäftsführer: Max Weber`、`联系人：王明`）
  const leadingColon = /^([^:：]{2,48})\s*[:：]\s*(.+)$/u.exec(working);
  if (leadingColon) {
    const prefix = leadingColon[1]!.trim();
    const rest = leadingColon[2]!.trim();
    if (
      rest &&
      (isRecognizedEmbeddedRoleTitle(prefix) ||
        /^(?:contact(?:\s+person)?|ansprechpartner(?:in)?|联系人|负责人|担当者?)$/iu.test(prefix))
    ) {
      working = rest;
      transforms.add('occupational_title_stripped');
    }
  }

  // 3) 剥除分隔符后置职业头衔（如 `Hans Müller - Geschäftsführer`、`John Smith | VP Sales`、`Jane Doe / CMO`）
  const sepMatch = /^(.+?)\s+(?:[-–—|/]|\s[-–—]\s)\s+(.+)$/u.exec(working);
  if (sepMatch) {
    const left = sepMatch[1]!.trim();
    const right = sepMatch[2]!.trim();
    if (left && right && isRecognizedEmbeddedRoleTitle(right) && !isRecognizedEmbeddedRoleTitle(left)) {
      working = left;
      transforms.add('occupational_title_stripped');
    } else if (left && right && isRecognizedEmbeddedRoleTitle(left) && !isRecognizedEmbeddedRoleTitle(right)) {
      working = right;
      transforms.add('occupational_title_stripped');
    }
  }

  // 4) 剥除末尾逗号后的学位或职业头衔（先于 `Surname, Given` 翻转，防止把 `PhD`/`CEO` 翻到最前！）
  while (working.includes(',')) {
    const lastComma = working.lastIndexOf(',');
    const left = working.slice(0, lastComma).trim();
    const right = working.slice(lastComma + 1).trim();
    if (!left || !right) break;
    if (isTrailingAcademicSegment(right)) {
      working = left;
      transforms.add('academic_title_stripped');
      continue;
    }
    if (isRecognizedEmbeddedRoleTitle(right)) {
      working = left;
      transforms.add('occupational_title_stripped');
      continue;
    }
    break;
  }

  // 5) 识别并保留代际后缀（`Jr.` / `Sr.` / `II` / `III` / `IV`），绝不直接丢弃
  const genMatch = GENERATION_SUFFIX_RE.exec(working);
  if (genMatch) {
    const beforeGen = working.slice(0, genMatch.index).trim();
    // 至少保留前序姓名内容才提取代际后缀
    if (beforeGen.split(/[\s,]+/u).filter(Boolean).length >= 2) {
      const suffix = canonicalGeneration(genMatch[1]!);
      if (generationSuffix && generationSuffix !== suffix) parentheticalNotes.push(generationSuffix);
      generationSuffix = suffix;
      working = beforeGen;
    }
  }

  // 6) 逗号前先剥除最前导称谓/学位/职业头衔（防止 `Dr. Müller, Hans` 翻转后把 `Dr.` 夹进中间）
  if (working.includes(',')) {
    const firstCommaPre = working.indexOf(',');
    const beforePre = working.slice(0, firstCommaPre).trim();
    const afterPre = working.slice(firstCommaPre + 1).trim();
    if (beforePre && afterPre) {
      const preTokens = beforePre.split(/\s+/u).filter(Boolean);
      let preIdx = 0;
      let prePrevAcad = false;
      while (preIdx < preTokens.length - 1) {
        const tok = preTokens[preIdx]!;
        const lower = tok.toLowerCase();
        const bare = lower.replace(/\.+$/u, '');
        if (LEADING_DOTTED_SALUTATIONS.has(lower) && preTokens.length - preIdx >= 2) {
          if (lower === 'fr.') salutationGender ??= 'female';
          if (lower === 'm.') salutationGender ??= 'male';
          preIdx += 1;
          prePrevAcad = false;
          transforms.add('salutation_stripped');
          continue;
        }
        if (LEADING_SALUTATION_WORDS.has(bare)) {
          if (MALE_SALUTATIONS.has(bare)) salutationGender ??= 'male';
          if (FEMALE_SALUTATIONS.has(bare)) salutationGender ??= 'female';
          preIdx += 1;
          prePrevAcad = false;
          transforms.add('salutation_stripped');
          continue;
        }
        if (isAcademicTokenAtLeading(tok, prePrevAcad)) {
          preIdx += 1;
          prePrevAcad = true;
          transforms.add('academic_title_stripped');
          continue;
        }
        const occ = stripLeadingOccupationalPrefix(preTokens, preIdx);
        if (occ.stripped && occ.nextIndex < preTokens.length) {
          preIdx = occ.nextIndex;
          prePrevAcad = false;
          transforms.add('occupational_title_stripped');
          continue;
        }
        break;
      }
      const cleanBefore = preTokens.slice(preIdx).join(' ').trim();
      working = `${afterPre} ${cleanBefore || beforePre}`;
      transforms.add('word_order_reordered');
    }
  }

  // 7) 泰语/越南语前置称谓与学位、土耳其语后置称谓
  for (let i = 0; i < 3; i += 1) {
    const thaiSal = THAI_LEADING_SALUTATION_RE.exec(working);
    if (thaiSal) {
      const prefix = thaiSal[1]!;
      if (MALE_SALUTATIONS.has(prefix)) salutationGender ??= 'male';
      if (FEMALE_SALUTATIONS.has(prefix)) salutationGender ??= 'female';
      working = working.slice(thaiSal[0].length).trim();
      transforms.add('salutation_stripped');
      continue;
    }
    const thaiAcad = THAI_LEADING_ACADEMIC_RE.exec(working);
    if (thaiAcad) {
      working = working.slice(thaiAcad[0].length).trim();
      transforms.add('academic_title_stripped');
      continue;
    }
    const vietSal = VIET_LEADING_SALUTATION_RE.exec(working);
    if (vietSal) {
      const prefix = vietSal[1]!.toLowerCase();
      if (MALE_SALUTATIONS.has(prefix)) salutationGender ??= 'male';
      if (FEMALE_SALUTATIONS.has(prefix)) salutationGender ??= 'female';
      working = working.slice(vietSal[0].length).trim();
      transforms.add('salutation_stripped');
      continue;
    }
    const vietAcad = VIET_LEADING_ACADEMIC_RE.exec(working);
    if (vietAcad) {
      working = working.slice(vietAcad[0].length).trim();
      transforms.add('academic_title_stripped');
      continue;
    }
    break;
  }

  const trSal = TURKISH_TRAILING_SALUTATION_RE.exec(working);
  if (trSal) {
    const stem = working.slice(0, trSal.index).trim();
    if (stem) {
      const suf = trSal[1]!.toLowerCase();
      salutationGender ??= suf === 'bey' ? 'male' : 'female';
      working = stem;
      transforms.add('salutation_stripped');
    }
  }

  // 8) CJK 敬称 / 学位 / 职务后缀剥离
  const cjkRes = stripCjkSuffixes(working);
  working = cjkRes.text;
  if (cjkRes.strippedHonorific) transforms.add('cjk_honorific_stripped');
  if (cjkRes.strippedAcademic) transforms.add('academic_title_stripped');
  if (cjkRes.strippedOccupational) transforms.add('occupational_title_stripped');
  if (cjkRes.gender) salutationGender ??= cjkRes.gender;

  // 9) 拉丁/西里尔前置称谓、学位、职业头衔位置感知剥离 + 末尾裸学位剥离
  let rawTokens = working
    .replace(/[,;]/gu, ' ')
    .split(/\s+/u)
    .map((t) => t.trim())
    .filter(Boolean);

  let idx = 0;
  let prevWasAcademic = false;
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    const lower = tok.toLowerCase();
    const bare = lower.replace(/\.+$/u, '');
    const remainingAfter = rawTokens.length - idx - 1;
    if (remainingAfter < 1) break;

    // 9a) 前置称谓
    if (LEADING_DOTTED_SALUTATIONS.has(lower)) {
      // `M.` 仅当后面还有至少 2 个词（如 `M. Jean Dupont`）才按法语 Monsieur 剥离，避免把 `M. Weber` 剥成裸姓
      if (lower === 'm.' && remainingAfter < 2) break;
      if (lower === 'fr.') salutationGender ??= 'female';
      if (lower === 'm.') salutationGender ??= 'male';
      idx += 1;
      prevWasAcademic = false;
      transforms.add('salutation_stripped');
      continue;
    }
    if (LEADING_SALUTATION_WORDS.has(bare)) {
      if (MALE_SALUTATIONS.has(bare)) salutationGender ??= 'male';
      if (FEMALE_SALUTATIONS.has(bare)) salutationGender ??= 'female';
      idx += 1;
      prevWasAcademic = false;
      transforms.add('salutation_stripped');
      continue;
    }

    // 9b) 前置学术/学位头衔
    if (isAcademicTokenAtLeading(tok, prevWasAcademic)) {
      idx += 1;
      prevWasAcademic = true;
      transforms.add('academic_title_stripped');
      continue;
    }

    // 9c) 前置职业头衔
    const occ = stripLeadingOccupationalPrefix(rawTokens, idx);
    if (occ.stripped) {
      idx = occ.nextIndex;
      prevWasAcademic = false;
      transforms.add('occupational_title_stripped');
      continue;
    }

    break;
  }
  rawTokens = rawTokens.slice(idx);

  // 9d) 尾部空格分隔后置学位（如 `John Smith PhD`、`Hans Müller MBA`、`Jane Doe M.Sc.`）
  while (rawTokens.length >= 2) {
    const tail = rawTokens[rawTokens.length - 1]!;
    if (isTrailingAcademicSegment(tail)) {
      rawTokens.pop();
      transforms.add('academic_title_stripped');
      continue;
    }
    break;
  }

  const coreDisplay = rawTokens.join(' ').trim();
  const isCjk = CJK_SCRIPT_RE.test(coreDisplay) && PURE_CJK_RE.test(coreDisplay);

  if (isCjk) {
    const compact = coreDisplay.replace(/[\s·・]+/gu, '');
    if (compact !== coreDisplay) {
      transforms.add('punctuation_or_space_normalized');
    }
    const nonPerson =
      NON_PERSON_CJK_PHRASE_RE.test(compact) || CJK_NON_PERSON_ENTITY_RE.test(compact);
    // 剥过敬称/职务后只剩 ≤ 2 字（如「佐藤さん」→「佐藤」、「欧阳先生」→「欧阳」）多半只是姓氏，
    // 同公司可能有多位同姓者，只按姓名不得合并（须有强个人渠道佐证）。
    const strippedCjkSuffix =
      cjkRes.strippedHonorific || cjkRes.strippedOccupational || cjkRes.strippedAcademic;
    const surnameOnlyAfterStrip = strippedCjkSuffix && Array.from(compact).length <= 2;
    const hasSufficientName = !nonPerson && compact.length >= 2 && !surnameOnlyAfterStrip;
    return {
      raw,
      coreDisplay: compact,
      isCjk: true,
      orderedKey: compact,
      sortedKey: compact,
      umlautFoldSortedKey: compact,
      tokens: compact ? [compact] : [],
      umlautFoldTokens: compact ? [compact] : [],
      hasSufficientName,
      parentheticalNotes,
      generationSuffix,
      salutationGender,
      selfTransforms: [...transforms],
    };
  }

  // 非 CJK（含连字符拆分：`Jean-Luc` -> `jean luc` 以与 `Jean Luc` 归一）
  const splitParts = rawTokens.flatMap((t) => t.split(/[-‐‑–—]/gu)).filter(Boolean);
  if (splitParts.length !== rawTokens.length) {
    transforms.add('punctuation_or_space_normalized');
  }
  const tokens = splitParts.map((t) => foldSingleToken(t, 'standard')).filter(Boolean);
  const umlautFoldTokens = splitParts.map((t) => foldSingleToken(t, 'umlaut_fold')).filter(Boolean);

  const orderedKey = tokens.join(' ');
  const sortedKey = [...tokens].sort().join(' ');
  const umlautFoldSortedKey = [...umlautFoldTokens].sort().join(' ');

  // 信息量门槛：至少 2 个长度 ≥ 2 的非首字母词（拦截 "Müller"、"M. Weber"、"J. S."）
  const fullTokens = tokens.filter((t) => t.length >= 2);
  const hasSufficientName = fullTokens.length >= 2;

  return {
    raw,
    coreDisplay,
    isCjk: false,
    orderedKey,
    sortedKey,
    umlautFoldSortedKey,
    tokens,
    umlautFoldTokens,
    hasSufficientName,
    parentheticalNotes,
    generationSuffix,
    salutationGender,
    selfTransforms: [...transforms],
  };
}

/** 比较两位联系人的姓名是否同一人、兼容缩写、存在代际/性别称谓冲突或无关。 */
export function compareCanonicalPersonNames(
  a: CanonicalPersonNameProfile,
  b: CanonicalPersonNameProfile,
): NameComparisonResult {
  if (!a.orderedKey || !b.orderedKey) {
    return { kind: 'none', transforms: [] };
  }

  const transforms = new Set<NameTransformTag>([...a.selfTransforms, ...b.selfTransforms]);

  // 1) 代际后缀冲突或单侧存在（`Jr.` vs `Sr.` 硬冲突；单侧 `Jr.` 防父子误并，降级为仅允许强渠道佐证）
  if (a.generationSuffix && b.generationSuffix && a.generationSuffix !== b.generationSuffix) {
    return { kind: 'conflict_generation', transforms: [...transforms] };
  }
  const differentNotes = a.parentheticalNotes.join('\n') !== b.parentheticalNotes.join('\n');
  const oneSidedGenerationSuffix =
    (a.generationSuffix !== null) !== (b.generationSuffix !== null);

  // 2) 精确规范化匹配（同序、异序、或德语 umlaut/变音折叠后词袋一致）
  const exactOrdered = a.orderedKey === b.orderedKey;
  const exactSorted = !exactOrdered && a.sortedKey === b.sortedKey;
  const umlautSorted =
    !exactOrdered && !exactSorted && a.umlautFoldSortedKey === b.umlautFoldSortedKey;

  if (exactOrdered || exactSorted || umlautSorted) {
    if (exactSorted || (umlautSorted && a.umlautFoldTokens.join(' ') !== b.umlautFoldTokens.join(' '))) {
      transforms.add('word_order_reordered');
    }
    if (umlautSorted) {
      transforms.add('diacritic_or_umlaut_folded');
    }
    const rawSimpleA = a.raw.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
    const rawSimpleB = b.raw.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
    if (rawSimpleA !== rawSimpleB && transforms.size === 0) {
      transforms.add('diacritic_or_umlaut_folded');
    }
    if (transforms.size === 0) {
      transforms.add('raw_exact');
    }
    // 显式性别称谓对立（如 `Herr Müller` vs `Frau Müller`、`Mr. Chen` vs `Ms. Chen`）
    if (a.salutationGender && b.salutationGender && a.salutationGender !== b.salutationGender) {
      return { kind: 'conflict_gender', transforms: [...transforms] };
    }
    if (differentNotes) return { kind: 'different_qualifier', transforms: [...transforms] };
    if (oneSidedGenerationSuffix || a.parentheticalNotes.length > 0) {
      return { kind: 'compatible_partial', transforms: [...transforms] };
    }
    // 只有「同序」才算精确同名（与线上 normalizePersonName 同口径：只认 `Family, Given` 逗号翻转）：
    //  - 无逗号的词序互换（`Li Wang` ↔ `Wang Li`）在同一页上很可能是两个人；
    //  - 仅靠 umlaut 折叠才相等（`Mueller` ↔ `Muller`、`Michael` ↔ `Michal`）可能是不同拼写的不同人。
    // 这两类只算部分兼容，必须有强个人渠道佐证才合并（线上 similarNames 也只允许强渠道归并）。
    if (!exactOrdered) {
      return { kind: 'compatible_partial', transforms: [...transforms] };
    }
    return { kind: 'exact', transforms: [...transforms] };
  }

  // 3) 兼容缩略 / 中间名子集匹配（如 `M. Weber` ↔ `Markus Weber`、`Hans Peter Müller` ↔ `Hans Müller`）：
  //    绝不走纯姓名合并，仅当存在强独占个人渠道佐证时才允许归并。
  if (!a.isCjk && !b.isCjk && a.umlautFoldTokens.length >= 2 && b.umlautFoldTokens.length >= 2) {
    const left = a.umlautFoldTokens;
    const right = b.umlautFoldTokens;
    const sameLast = left[left.length - 1] === right[right.length - 1];
    if (sameLast) {
      const firstL = left[0]!;
      const firstR = right[0]!;
      const initialOrSameFirst =
        firstL === firstR ||
        (firstL.length === 1 && firstR.startsWith(firstL)) ||
        (firstR.length === 1 && firstL.startsWith(firstR));
      if (initialOrSameFirst) {
        // 中间名检查：若两侧都有中间名且中间名首字母互不兼容，不视为兼容
        const midL = left.slice(1, -1);
        const midR = right.slice(1, -1);
        const middleCompatible =
          midL.length === 0 ||
          midR.length === 0 ||
          midL.every((ml) =>
            midR.some((mr) => ml === mr || (ml.length === 1 && mr.startsWith(ml)) || (mr.length === 1 && ml.startsWith(mr))),
          ) ||
          midR.every((mr) =>
            midL.some((ml) => ml === mr || (ml.length === 1 && mr.startsWith(ml)) || (mr.length === 1 && ml.startsWith(mr))),
          );
        if (middleCompatible) {
          transforms.add('initial_or_middle_compatible');
          if (a.salutationGender && b.salutationGender && a.salutationGender !== b.salutationGender) {
            return { kind: 'conflict_gender', transforms: [...transforms] };
          }
          return { kind: differentNotes ? 'different_qualifier' : 'compatible_partial', transforms: [...transforms] };
        }
      }
    }
  }

  return { kind: 'none', transforms: [] };
}
