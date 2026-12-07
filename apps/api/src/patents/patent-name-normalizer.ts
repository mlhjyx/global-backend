/**
 * P0 专利申请人与发明人多语种名称归一及 IP 控股壳公司地区穿透（纯函数，零 I/O）。
 *
 * 对标《P0 专利本地子集与名称归一技术规格》§4.2、§4.3 与 2026-12-06 补充裁定：
 *  1. Unicode NFKC 折叠 + 中日韩/英文双名括号别名拆分；
 *  2. 西欧变音符与特殊字母展开（ä→ae, ö→oe, ü→ue, ß→ss, æ→ae, ø→oe, å→aa）及去 e 辅键（mueller / muller）；
 *  3. 15+ 国复合与单段法定后缀/前缀循环剥离（提取 legalFormCode 与 hasLegalForm）；
 *  4. 精确法人匹配键 nameNorm（保留业务事业部词，如 ulma packaging ≠ ulma construction）与
 *     集团商号阻塞键 groupBrandStem（仅剥尾部地域词与控股词，只作壳穿透阻塞，绝不单凭它自动合并公司）；
 *  5. 四类主体识别（corporate / ip_holding_shell / university_institute / natural_person）与一致的
 *     isNaturalPerson 行级标记；
 *  6. 自然人申请人与发明人姓名归一（兼容 EPO/WIPO「姓, 名」倒置写法），供 P0 PR-4 本地发明人源与删除定位共用。
 */

export type PatentEntityKind =
  | 'corporate'
  | 'ip_holding_shell'
  | 'university_institute'
  | 'natural_person';

export type ShellPenetrationMethod =
  | 'family_co_assignee'
  | 'inventor_country_majority'
  | 'registry_entity_match';

export interface InventorCountryCount {
  readonly country_code: string;
  readonly inventor_count: number;
}

export interface NormalizedPatentAssignee {
  readonly nameNorm: string;
  readonly nameNormAsciiFold: string | null;
  readonly groupBrandStem: string;
  readonly blockingKey: string;
  readonly resolvedCountry: string;
  readonly legalFormCode: string | null;
  readonly hasLegalForm: boolean;
  readonly entityKind: PatentEntityKind;
  readonly isNaturalPerson: boolean;
  readonly isShellCandidate: boolean;
  readonly aliasNorms: string[];
}

export interface HarmonizedPersonName {
  readonly nameHarmonized: string;
  readonly nameNorm: string;
  readonly nameNormAsciiFold: string | null;
}

export interface NormalizeAssigneeOptions {
  readonly countryCode?: string | null;
  readonly isSelfAssigned?: boolean;
  readonly matchesPublicationInventor?: boolean;
  /** 本件或同族专利的发明人姓名列表（支持无序词集合比对，如 `MUELLER HANS` 对 `Hans Müller`） */
  readonly inventorNames?: ReadonlyArray<string>;
  readonly inventorCountries?: ReadonlyArray<InventorCountryCount>;
}

export const TARGET_BUYER_COUNTRIES = new Set<string>([
  'US',
  'DE',
  'GB',
  'FR',
  'IT',
  'NL',
  'ES',
  'MX',
  'CH',
  'AT',
  'BE',
  'SE',
  'PL',
  'CA',
  'JP',
]);

export const SHELL_JURISDICTIONS_STRICT = new Set<string>([
  'LU',
  'LI',
  'MC',
  'CW',
  'KY',
  'BM',
  'VG',
  'MT',
  'CY',
  'JE',
  'GG',
  'IM',
  'GI',
  'BB',
  'PA',
  'BS',
  'SC',
  'MU',
  'AE',
]);
export const SHELL_JURISDICTIONS_HOLDING = new Set<string>(['CH', 'NL', 'IE']);

// 台湾专利局（TIPO）常见的外商国籍前缀（剥除后不单独视作法定商业后缀）
const TIPO_FOREIGN_FIRM_PREFIX_RE =
  /^(?:英屬開曼群島|英屬維京群島|英屬百慕達|日|美|德|法|英|荷|韓|義|加|澳|奧|荷蘭|瑞士|南韓|義大利|加拿大|瑞典|芬蘭|丹麥|比利時|奧地利|西班牙|盧森堡|愛爾蘭|新加坡|香港|開曼|薩摩亞|以色列|挪威|波蘭|墨西哥|大陸)商\s*/u;

// 商业法人法定后缀之后附带的内部知识产权/专利部门尾缀（如 `EMS CHEMIE AG INTELLECTUAL PROPERTY MAN`）
const TRAILING_IP_DEPARTMENT_AFTER_LEGAL_RE =
  /\b(gmbh\s*(?:&|und|u)\s*co\s+kg|gmbh|ag|kgaa|se|ltd|limited|inc|incorporated|corp|corporation|llc|plc|b\s*v|bv|n\s*v|nv|s\s*a\s*s|sas|s\s*a\s*r\s*l|sarl|s\s*p\s*a|spa|s\s*r\s*l|srl|s\s*a|sa|ab|oy|oyj|k\s*k|kk)\s+(?:intellectual\s+property(?:\s+(?:man(?:agement)?|dept|department|rights?|division|group|office|services?))?|ip\s+(?:dept|department|division|management|office)|patents?\s+(?:dept|department|division|office|management)|patentabteilung|gewerblicher\s+rechtsschutz)$/u;

interface LegalFormRule {
  readonly pattern: RegExp;
  readonly code: string;
  readonly position: 'suffix' | 'prefix';
}

// 先长后短排列，确保复合后缀（如 GmbH & Co. KG、S.A. de C.V.、Sp. z o.o.）整段剥离。
const LEGAL_FORM_RULES: ReadonlyArray<LegalFormRule> = [
  // 德奥瑞复合与全称形式
  {
    pattern: /\bgesellschaft\s+mit\s+beschr(?:ae|a)nkter\s+haftung\s*(?:&|und|u)\s*co\s+kommanditgesellschaft$/u,
    code: 'gmbh & co. kg',
    position: 'suffix',
  },
  { pattern: /\bgmbh\s*(?:&|und|u)\s*co\s+kgaa$/u, code: 'gmbh & co. kgaa', position: 'suffix' },
  { pattern: /\bgmbh\s*(?:&|und|u)\s*co\s+ohg$/u, code: 'gmbh & co. ohg', position: 'suffix' },
  { pattern: /\bgmbh\s*(?:&|und|u)\s*co\s+kg$/u, code: 'gmbh & co. kg', position: 'suffix' },
  { pattern: /\bse\s*(?:&|und|u)\s*co\s+kgaa$/u, code: 'se & co. kgaa', position: 'suffix' },
  { pattern: /\bse\s*(?:&|und|u)\s*co\s+kg$/u, code: 'se & co. kg', position: 'suffix' },
  { pattern: /\bag\s*(?:&|und|u)\s*co\s+kg$/u, code: 'ag & co. kg', position: 'suffix' },
  { pattern: /\bag\s*(?:&|und|u)\s*co\s+ohg$/u, code: 'ag & co. ohg', position: 'suffix' },
  {
    pattern: /\bunternehmergesellschaft\s+haftungsbeschr(?:ae|a)nkt$/u,
    code: 'ug (haftungsbeschraenkt)',
    position: 'suffix',
  },
  {
    pattern: /\bug\s+haftungsbeschr(?:ae|a)nkt$/u,
    code: 'ug (haftungsbeschraenkt)',
    position: 'suffix',
  },
  {
    pattern: /\bgesellschaft\s+mit\s+beschr(?:ae|a)nkter\s+haftung$/u,
    code: 'gmbh',
    position: 'suffix',
  },
  { pattern: /\bkommanditgesellschaft\s+auf\s+aktien$/u, code: 'kgaa', position: 'suffix' },
  { pattern: /\baktiengesellschaft$/u, code: 'ag', position: 'suffix' },
  { pattern: /\bkommanditgesellschaft$/u, code: 'kg', position: 'suffix' },
  { pattern: /\boffene\s+handelsgesellschaft$/u, code: 'ohg', position: 'suffix' },
  { pattern: /\beingetragene\s+genossenschaft$/u, code: 'eg', position: 'suffix' },
  { pattern: /\beingetragener\s+verein$/u, code: 'e.v.', position: 'suffix' },
  { pattern: /\bges\s+m\s+b\s+h$/u, code: 'gmbh', position: 'suffix' },
  { pattern: /\bg\s+m\s+b\s+h$/u, code: 'gmbh', position: 'suffix' },
  // 墨西哥与西班牙复合形式
  {
    pattern: /\bsociedad\s+anonima\s+promotora\s+de\s+inversion\s+de\s+capital\s+variable$/u,
    code: 's.a.p.i. de c.v.',
    position: 'suffix',
  },
  { pattern: /\bs\s*a\s*p\s*i\s+de\s+c\s*v$/u, code: 's.a.p.i. de c.v.', position: 'suffix' },
  {
    pattern: /\bsociedad\s+anonima\s+bursatil\s+de\s+capital\s+variable$/u,
    code: 's.a.b. de c.v.',
    position: 'suffix',
  },
  { pattern: /\bs\s*a\s*b\s+de\s+c\s*v$/u, code: 's.a.b. de c.v.', position: 'suffix' },
  {
    pattern: /\bsociedad\s+anonima\s+de\s+capital\s+variable$/u,
    code: 's.a. de c.v.',
    position: 'suffix',
  },
  { pattern: /\bs\s*a\s+de\s+c\s*v$/u, code: 's.a. de c.v.', position: 'suffix' },
  {
    pattern: /\bsociedad\s+de\s+responsabilidad\s+limitada\s+de\s+capital\s+variable$/u,
    code: 's. de r.l. de c.v.',
    position: 'suffix',
  },
  { pattern: /\bs\s+de\s+r\s*l\s+de\s+c\s*v$/u, code: 's. de r.l. de c.v.', position: 'suffix' },
  { pattern: /\bsociedad\s+de\s+responsabilidad\s+limitada$/u, code: 's. de r.l.', position: 'suffix' },
  { pattern: /\bs\s+de\s+r\s*l$/u, code: 's. de r.l.', position: 'suffix' },
  { pattern: /\bsociedad\s+anonima\s+unipersonale?$/u, code: 's.a.u.', position: 'suffix' },
  { pattern: /\bsociedad\s+limitada\s+unipersonal$/u, code: 's.l.u.', position: 'suffix' },
  { pattern: /\bsociedad\s+cooperativa$/u, code: 's.coop.', position: 'suffix' },
  { pattern: /\bsociedad\s+limitada$/u, code: 's.l.', position: 'suffix' },
  { pattern: /\bsociedad\s+anonima$/u, code: 's.a.', position: 'suffix' },
  { pattern: /\bs\s+coop$/u, code: 's.coop.', position: 'suffix' },
  { pattern: /\bscoop$/u, code: 's.coop.', position: 'suffix' },
  // 法国、卢森堡与比利时形式
  {
    pattern: /\bsociete\s+par\s+actions\s+simplifiee\s+unipersonnelle$/u,
    code: 's.a.s.u.',
    position: 'suffix',
  },
  { pattern: /\bsociete\s+par\s+actions\s+simplifiee$/u, code: 's.a.s.', position: 'suffix' },
  { pattern: /\bsociete\s+a\s+responsabilite\s+limitee$/u, code: 's.a.r.l.', position: 'suffix' },
  { pattern: /\bsociete\s+anonyme$/u, code: 's.a.', position: 'suffix' },
  { pattern: /\bsociete\s+en\s+nom\s+collectif$/u, code: 's.n.c.', position: 'suffix' },
  { pattern: /\bs\s+a\s+s\s+u$/u, code: 's.a.s.u.', position: 'suffix' },
  { pattern: /\bs\s+a\s+r\s+l$/u, code: 's.a r.l.', position: 'suffix' },
  { pattern: /\bs\s+a\s+s$/u, code: 's.a.s.', position: 'suffix' },
  // 意大利形式
  {
    pattern: /\bsocieta\s+a\s+responsabilita\s+limitata\s+semplificata$/u,
    code: 's.r.l.s.',
    position: 'suffix',
  },
  { pattern: /\bsocieta\s+a\s+responsabilita\s+limitata(?:\s+unipersonale)?$/u, code: 's.r.l.', position: 'suffix' },
  { pattern: /\bsocieta\s+per\s+azioni(?:\s+unipersonale)?$/u, code: 's.p.a.', position: 'suffix' },
  { pattern: /\bsocieta\s+cooperativa(?:\s+a\s+r\s+l)?$/u, code: 's.c.a r.l.', position: 'suffix' },
  { pattern: /\bsoc\s+coop(?:\s+a\s+r\s+l)?$/u, code: 's.coop.', position: 'suffix' },
  { pattern: /\bs\s+r\s+l\s+s$/u, code: 's.r.l.s.', position: 'suffix' },
  { pattern: /\bs\s+c\s+a\s+r\s+l$/u, code: 's.c.a r.l.', position: 'suffix' },
  { pattern: /\bs\s+r\s+l(?:\s+unipersonale)?$/u, code: 's.r.l.', position: 'suffix' },
  { pattern: /\bs\s+p\s+a(?:\s+unipersonale)?$/u, code: 's.p.a.', position: 'suffix' },
  // 荷兰形式
  {
    pattern: /\bbesloten\s+vennootschap\s+met\s+beperkte\s+aansprakelijkheid$/u,
    code: 'b.v.',
    position: 'suffix',
  },
  { pattern: /\bbesloten\s+vennootschap$/u, code: 'b.v.', position: 'suffix' },
  { pattern: /\bnaamloze\s+vennootschap$/u, code: 'n.v.', position: 'suffix' },
  { pattern: /\bvennootschap\s+onder\s+firma$/u, code: 'v.o.f.', position: 'suffix' },
  { pattern: /\bb\s+v$/u, code: 'b.v.', position: 'suffix' },
  { pattern: /\bn\s+v$/u, code: 'n.v.', position: 'suffix' },
  { pattern: /\bv\s+o\s+f$/u, code: 'v.o.f.', position: 'suffix' },
  // 波兰与中东欧形式
  {
    pattern: /\bspolka\s+z\s+ograniczona\s+odpowiedzialnoscia(?:\s+sp\s*k)?$/u,
    code: 'sp. z o.o.',
    position: 'suffix',
  },
  { pattern: /\bsp\s+z\s+o\s+o(?:\s+sp\s+k)?$/u, code: 'sp. z o.o.', position: 'suffix' },
  { pattern: /\bspolka\s+akcyjna$/u, code: 's.a.', position: 'suffix' },
  { pattern: /\bspol\s+s\s+r\s+o$/u, code: 's.r.o.', position: 'suffix' },
  { pattern: /\bs\s+r\s+o$/u, code: 's.r.o.', position: 'suffix' },
  // 英美加澳新马形式
  { pattern: /\bpublic\s+limited\s+company$/u, code: 'plc', position: 'suffix' },
  { pattern: /\bprivate\s+limited\s+company$/u, code: 'ltd', position: 'suffix' },
  { pattern: /\blimited\s+liability\s+partnership$/u, code: 'llp', position: 'suffix' },
  { pattern: /\blimited\s+liability\s+company$/u, code: 'llc', position: 'suffix' },
  { pattern: /\blimited\s+partnership$/u, code: 'lp', position: 'suffix' },
  { pattern: /\bco\s+ltd$/u, code: 'co., ltd.', position: 'suffix' },
  { pattern: /\bco\s+lid$/u, code: 'co., ltd.', position: 'suffix' },
  { pattern: /\bcompany\s+limited$/u, code: 'co., ltd.', position: 'suffix' },
  { pattern: /\bpty\s+ltd$/u, code: 'pty. ltd.', position: 'suffix' },
  { pattern: /\bpvt\s+ltd$/u, code: 'pvt. ltd.', position: 'suffix' },
  { pattern: /\bpte\s+ltd$/u, code: 'pte. ltd.', position: 'suffix' },
  { pattern: /\bsdn\s+bhd$/u, code: 'sdn. bhd.', position: 'suffix' },
  { pattern: /\bl\s+l\s+c$/u, code: 'llc', position: 'suffix' },
  { pattern: /\bl\s+l\s+p$/u, code: 'llp', position: 'suffix' },
  { pattern: /\bp\s+l\s+c$/u, code: 'plc', position: 'suffix' },
  // 北欧形式（含前缀 AB / Oy / Aktiebolaget）
  { pattern: /\bab\s+publ$/u, code: 'ab (publ)', position: 'suffix' },
  { pattern: /\bpubl\s+ab$/u, code: 'ab (publ)', position: 'suffix' },
  { pattern: /\baktiebolaget$/u, code: 'ab', position: 'suffix' },
  { pattern: /\baktiebolag$/u, code: 'ab', position: 'suffix' },
  { pattern: /^aktiebolaget\s+/u, code: 'ab', position: 'prefix' },
  { pattern: /^ab\s+(?=[a-z0-9]{2,})/u, code: 'ab', position: 'prefix' },
  { pattern: /^oy\s+(?=[a-z0-9]{2,})/u, code: 'oy', position: 'prefix' },
  { pattern: /\banpartsselskab$/u, code: 'aps', position: 'suffix' },
  { pattern: /\baktieselskab$/u, code: 'a/s', position: 'suffix' },
  { pattern: /\bosakeyhtio$/u, code: 'oy', position: 'suffix' },
  { pattern: /\ba\s+s$/u, code: 'a/s', position: 'suffix' },
  // 日韩与中文法定形式（前后缀）
  { pattern: /\bkabushiki\s+kaisha$/u, code: 'kabushiki kaisha', position: 'suffix' },
  { pattern: /^kabushiki\s+kaisha\s+/u, code: 'kabushiki kaisha', position: 'prefix' },
  { pattern: /\bkabushikigaisha$/u, code: 'kabushiki kaisha', position: 'suffix' },
  { pattern: /^kabushikigaisha\s+/u, code: 'kabushiki kaisha', position: 'prefix' },
  { pattern: /\bgodo\s+kaisha$/u, code: 'godo kaisha', position: 'suffix' },
  { pattern: /^godo\s+kaisha\s+/u, code: 'godo kaisha', position: 'prefix' },
  { pattern: /\byugen\s+kaisha$/u, code: 'yugen kaisha', position: 'suffix' },
  { pattern: /^yugen\s+kaisha\s+/u, code: 'yugen kaisha', position: 'prefix' },
  { pattern: /\bchusik\s+hoesa$/u, code: 'chusik hoesa', position: 'suffix' },
  { pattern: /^chusik\s+hoesa\s+/u, code: 'chusik hoesa', position: 'prefix' },
  { pattern: /\bjusikhoesa$/u, code: 'chusik hoesa', position: 'suffix' },
  { pattern: /^jusikhoesa\s+/u, code: 'chusik hoesa', position: 'prefix' },
  { pattern: /股份有限公司$/u, code: 'co., ltd.', position: 'suffix' },
  { pattern: /有限责任公司$/u, code: 'co., ltd.', position: 'suffix' },
  { pattern: /有限公司$/u, code: 'co., ltd.', position: 'suffix' },
  { pattern: /株式会社$/u, code: 'kabushiki kaisha', position: 'suffix' },
  { pattern: /^株式会社\s*/u, code: 'kabushiki kaisha', position: 'prefix' },
  { pattern: /有限会社$/u, code: 'yugen kaisha', position: 'suffix' },
  { pattern: /^有限会社\s*/u, code: 'yugen kaisha', position: 'prefix' },
  { pattern: /合同会社$/u, code: 'godo kaisha', position: 'suffix' },
  { pattern: /^合同会社\s*/u, code: 'godo kaisha', position: 'prefix' },
  { pattern: /주식회사$/u, code: 'chusik hoesa', position: 'suffix' },
  { pattern: /^주식회사\s*/u, code: 'chusik hoesa', position: 'prefix' },
  { pattern: /유한회사$/u, code: 'yuhan hoesa', position: 'suffix' },
  // 韩文（KIPO）与日文片假名常见外商法定后缀音译
  { pattern: /(?:^|\s)게엠베하\s+(?:운트|앤드)\s+코\s+카게$/u, code: 'gmbh & co. kg', position: 'suffix' },
  { pattern: /(?:^|\s)(?:씨오|코)\s+엘티디$/u, code: 'co., ltd.', position: 'suffix' },
  { pattern: /(?:^|\s)컴퍼니\s+리미티드$/u, code: 'co., ltd.', position: 'suffix' },
  { pattern: /(?:^|\s)(?:인코포레이티드|인코퍼레이티드|아이엔씨)$/u, code: 'inc.', position: 'suffix' },
  { pattern: /(?:^|\s)게엠베하$/u, code: 'gmbh', position: 'suffix' },
  { pattern: /(?:^|\s)(?:코포레이션|코퍼레이션|코프)$/u, code: 'corp.', position: 'suffix' },
  { pattern: /(?:^|\s)(?:리미티드|엘티디)$/u, code: 'ltd.', position: 'suffix' },
  { pattern: /(?:^|\s)엘엘씨$/u, code: 'llc', position: 'suffix' },
  { pattern: /(?:^|\s)엘엘피$/u, code: 'llp', position: 'suffix' },
  { pattern: /(?:^|\s)피엘씨$/u, code: 'plc', position: 'suffix' },
  { pattern: /(?:^|\s)에스에이알엘$/u, code: 's.a r.l.', position: 'suffix' },
  { pattern: /(?:^|\s)에스에이에스$/u, code: 's.a.s.', position: 'suffix' },
  { pattern: /(?:^|\s)에스피에이$/u, code: 's.p.a.', position: 'suffix' },
  { pattern: /(?:^|\s)에스알엘$/u, code: 's.r.l.', position: 'suffix' },
  { pattern: /(?:^|\s)에스에이$/u, code: 's.a.', position: 'suffix' },
  { pattern: /(?:^|\s)비브이$/u, code: 'b.v.', position: 'suffix' },
  { pattern: /(?:^|\s)엔브이$/u, code: 'n.v.', position: 'suffix' },
  { pattern: /(?:^|\s)아게$/u, code: 'ag', position: 'suffix' },
  { pattern: /(?:^|\s)에이비$/u, code: 'ab', position: 'suffix' },
  { pattern: /(?:^|\s)コーポレーション$/u, code: 'corp.', position: 'suffix' },
  { pattern: /(?:^|\s)ゲーエムベーハー$/u, code: 'gmbh', position: 'suffix' },
  { pattern: /(?:^|\s)リミテッド$/u, code: 'ltd.', position: 'suffix' },
  { pattern: /(?:^|\s)インク$/u, code: 'inc.', position: 'suffix' },
  { pattern: /(?:^|\s)エルエルシー$/u, code: 'llc', position: 'suffix' },
  { pattern: /\bk\s+k$/u, code: 'k.k.', position: 'suffix' },
  // 单段通用缩写后缀（最后匹配）
  { pattern: /\bsocietas\s+europaea$/u, code: 'se', position: 'suffix' },
  { pattern: /\bincorporated$/u, code: 'inc.', position: 'suffix' },
  { pattern: /\bcorporation$/u, code: 'corp.', position: 'suffix' },
  { pattern: /\blimited$/u, code: 'ltd.', position: 'suffix' },
  { pattern: /\bcompany$/u, code: 'co.', position: 'suffix' },
  { pattern: /\bgmbh$/u, code: 'gmbh', position: 'suffix' },
  { pattern: /\bkgaa$/u, code: 'kgaa', position: 'suffix' },
  { pattern: /\bohg$/u, code: 'ohg', position: 'suffix' },
  { pattern: /\bmbh$/u, code: 'mbh', position: 'suffix' },
  { pattern: /\bsasu$/u, code: 's.a.s.u.', position: 'suffix' },
  { pattern: /\bsarl$/u, code: 's.a r.l.', position: 'suffix' },
  { pattern: /\beurl$/u, code: 'e.u.r.l.', position: 'suffix' },
  { pattern: /\bsprl$/u, code: 's.p.r.l.', position: 'suffix' },
  { pattern: /\bbvba$/u, code: 'b.v.b.a.', position: 'suffix' },
  { pattern: /\bsrls$/u, code: 's.r.l.s.', position: 'suffix' },
  { pattern: /\bscarl$/u, code: 's.c.a r.l.', position: 'suffix' },
  { pattern: /\bsrl$/u, code: 's.r.l.', position: 'suffix' },
  { pattern: /\bspa$/u, code: 's.p.a.', position: 'suffix' },
  { pattern: /\bsas$/u, code: 's.a.s.', position: 'suffix' },
  { pattern: /\bsnc$/u, code: 's.n.c.', position: 'suffix' },
  { pattern: /\bslu$/u, code: 's.l.u.', position: 'suffix' },
  { pattern: /\bsau$/u, code: 's.a.u.', position: 'suffix' },
  { pattern: /\bplc$/u, code: 'plc', position: 'suffix' },
  { pattern: /\bllc$/u, code: 'llc', position: 'suffix' },
  { pattern: /\bllp$/u, code: 'llp', position: 'suffix' },
  { pattern: /\binc$/u, code: 'inc.', position: 'suffix' },
  { pattern: /\bcorp$/u, code: 'corp.', position: 'suffix' },
  { pattern: /\bltd$/u, code: 'ltd.', position: 'suffix' },
  { pattern: /\bltda$/u, code: 'ltda', position: 'suffix' },
  { pattern: /\baps$/u, code: 'aps', position: 'suffix' },
  { pattern: /\boyj$/u, code: 'oyj', position: 'suffix' },
  { pattern: /\basa$/u, code: 'asa', position: 'suffix' },
  { pattern: /\bkft$/u, code: 'kft', position: 'suffix' },
  { pattern: /\bzrt$/u, code: 'zrt', position: 'suffix' },
  { pattern: /\bsro$/u, code: 's.r.o.', position: 'suffix' },
  { pattern: /\be\s+v$/u, code: 'e.v.', position: 'suffix' },
  { pattern: /\bs\s+a$/u, code: 's.a.', position: 'suffix' },
  { pattern: /\bs\s+l$/u, code: 's.l.', position: 'suffix' },
  { pattern: /\bl\s+p$/u, code: 'lp', position: 'suffix' },
  { pattern: /\bag$/u, code: 'ag', position: 'suffix' },
  { pattern: /\bse$/u, code: 'se', position: 'suffix' },
  { pattern: /\bkg$/u, code: 'kg', position: 'suffix' },
  { pattern: /\bbv$/u, code: 'b.v.', position: 'suffix' },
  { pattern: /\bnv$/u, code: 'n.v.', position: 'suffix' },
  { pattern: /\bab$/u, code: 'ab', position: 'suffix' },
  { pattern: /\boy$/u, code: 'oy', position: 'suffix' },
  { pattern: /\bsa$/u, code: 's.a.', position: 'suffix' },
  { pattern: /\bsl$/u, code: 's.l.', position: 'suffix' },
  { pattern: /\bkk$/u, code: 'k.k.', position: 'suffix' },
  { pattern: /\bco$/u, code: 'co.', position: 'suffix' },
];

const COMMERCIAL_LEGAL_CODES = new Set<string>([
  'gmbh & co. kg',
  'gmbh & co. kgaa',
  'gmbh & co. ohg',
  'se & co. kgaa',
  'se & co. kg',
  'ag & co. kg',
  'ag & co. ohg',
  'ug (haftungsbeschraenkt)',
  'gmbh',
  'kgaa',
  'ag',
  'kg',
  'ohg',
  'mbh',
  'se',
  's.a.p.i. de c.v.',
  's.a.b. de c.v.',
  's.a. de c.v.',
  's. de r.l. de c.v.',
  's. de r.l.',
  's.a.u.',
  's.l.u.',
  's.coop.',
  's.l.',
  's.a.',
  's.a.s.u.',
  's.a.s.',
  's.a r.l.',
  'e.u.r.l.',
  's.p.r.l.',
  'b.v.b.a.',
  's.c.a r.l.',
  's.r.l.s.',
  's.r.l.',
  's.p.a.',
  's.n.c.',
  'b.v.',
  'n.v.',
  'v.o.f.',
  'sp. z o.o.',
  's.r.o.',
  'plc',
  'ltd',
  'ltd.',
  'llc',
  'llp',
  'lp',
  'co., ltd.',
  'pty. ltd.',
  'pvt. ltd.',
  'pte. ltd.',
  'sdn. bhd.',
  'inc.',
  'corp.',
  'co.',
  'ltda',
  'ab (publ)',
  'ab',
  'aps',
  'a/s',
  'oyj',
  'oy',
  'asa',
  'kft',
  'zrt',
  'kabushiki kaisha',
  'godo kaisha',
  'yugen kaisha',
  'chusik hoesa',
  'yuhan hoesa',
  'k.k.',
]);

// 高校科研院所与公立机构词根（§4.2 第 5 步，严格要求学术/公共机构限定，且存在任何商业法人后缀时一律不判院所）
const UNIVERSITY_INSTITUTE_RE =
  /(?:^|\s)(?:ue?niversit\w*|universidad\w*|uniwersytet\w*|univerzit\w*|egyetem\w*|yliopisto\w*|\w*korkeakoul\w*|hoegskol\w*|hogskol\w*|hoeyskol\w*|hoejskol\w*|univ|graduate\s+school|medical\s+school|school\s+of\s+(?:medicine|engineering|science|sciences|technology|pharmacy|dentistry|public\s+health|mines|optics|physics|chemistry)|(?:faculty|fakultaet|faculte|facultad|facolta)\s+(?:of|fuer|de|di)|rektoerluegue|rektorlugu|rektoraat|rectorado|reitoria|politecnico\s+(?:di|de|nacional)|ecole\s+polytechnique|polytechnic\s+(?:university|institute|inst|school|college)|politechnika\w*|technische\s+hochschul\w*|fachhochschul\w*|hochschul\w*|(?:imperial|university|kings|trinity|boston|dartmouth|baylor|medical)\s+college|college\s+of\s+(?:medicine|engineering|science|sciences|technology|pharmacy|dentistry|agriculture|arts|london)|(?:national|natl|federal|state|royal|public|scientific|research|technology|technological|technical|medical|cancer|clinical|agricultural|forestry|meteorological|geological|nuclear|atomic|aerospace|marine|oceanographic|politecnico|polytechnic|fraunhofer|max\s+planck|leibniz|helmholtz|forschungs|wetenschappelijk|onderzoeks|vlaams|nederlands|deutsches|schweizerisches|franzoesisches|kaiser|bayerisches)\s+institu(?:t(?:e|es|s|o|os|et|t|en)?|ut(?:ti)?)|research\s+[\p{L}-]+\s+institute|(?:institu(?:t(?:e|es|o|et|t)?|ut(?:ti)?)|istitut[oi]|instytut\w*)\s+(?:of|for|fuer|fur|de|des|du|d|di|voor|national\w*|nacional|nazionale|federale?|royal|superiore|superieur|public|scientifique|central|italiano|mexicano|politecnico|technologii|badawczy|naukowy|fizyki|chemii|biologii|medycyny|elektroniki|informatyki|metalurgii|mechaniki)|\w*forschungsinstitut\w*|(?:nat|national|natl|res|research|scient|scientific|med|medical|tech|technol)\s+inst|inst\s+(?:of|for|fuer|de|des|du|di|der|nat|national|res|research|scient|tech|technol)|(?:centre|center|centro|zentrum)\s+(?:scient\w*|de\s+recherche\w*|for\s+research|of\s+research|national\w*|natl|hospitalier\w*|d\s+etude\w*|technique\s+(?:des|de|du|d)|tecnologico|di\s+ricerca|de\s+investigacion\w*|de\s+pesquisa|de\s+desarrollo|de\s+ingenieria\s+y\s+desarrollo|voor\s+onderzoek|f(?:ue|u)r\s+forschung)|(?:national|scientific|scientifique|energy|forschungs|onderzoeks|ricerca|investigacion)\s+research\s+(?:centre|center|centro|zentrum)|research\s+(?:centre|center)\s+(?:of|for)|(?:scientific|scientifique|research|forschungs|onderzoeks|ricerca|investigacion)\s+(?:council|foundation|academy|society|organisation|organization|agency|board|trust)|fraunhofer|max\s+planck|helmholtz\w*|forschungszentrum|cnrs|commissariat\s+a\s+l\s+energie\s+atomique|inria|inserm|inrae|consiglio\s+nazionale\s+delle\s+ricerche|csic|consejo\s+superior\s+de\s+investigaciones\s+cientificas|consejo\s+nacional|eth\s+zue?rich|eidgenoessische\s+technische\s+hochschule|epfl|ecole\s+(?:nationale|normale|centrale|des\s+mines|des\s+ponts|superieure|d\s+ingenieurs|pratique|federale)|academy\s+of\s+(?:sciences?|medicine|engineering|technology|agricultural|military)|academia\s+(?:sinica|de\s+ciencias|nacional)|academie\s+des\s+sciences|akademie\s+der\s+wissenschaften|akademia\s+(?:nauk|gorniczo|morska|medyczna)|(?:chinese|russian|polish|hungarian|czech|slovak|bulgarian|austrian|swedish|national|royal)\s+academy|national\s+laborator\w*|laboratoire\s+(?:national|central|de\s+recherche)|riken|aist|kaist|postech|csiro|universitaetsklinikum|universitaetsmedizin|(?:university|teaching|children(?:\s+s)?|general|memorial|national)\s+hospital|hospital\s+(?:of|for|universit\w*|clinico|central|general|infantil)|hopital\s+universitaire|hopitaux\s+de|assistance\s+publique|azienda\s+ospedalier\w*|azienda\s+sanitaria|stichting|(?:research|science|scientific|medical|health|cancer|university|alumni|national)\s+(?:research\s+)?foundation|foundation\s+(?:for|of)\s+(?:research|science|medical|health|the\s+university)|stiftung\s+f(?:ue|u)r\s+(?:wissenschaft|forschung|medizin)|gemeente|waterschap|hoogheemraadschap|wetterskip|city\s+council|borough\s+council|county\s+council|nhs|regents\s+of|board\s+of\s+(?:trustees|regents|supervisors|governors)|trustees\s+of|curators\s+of|chancellor\s+masters\s+and\s+scholars|president\s+and\s+fellows\s+of|rector\s+and\s+visitors\s+of|governors\s+of\s+the\s+university|ministry\s+of|ministere\s+de|ministerio\s+de|ministerium\s+f(?:ue|u)r|department\s+of\s+(?:health|energy|defense|agriculture|commerce|veterans)|secretary\s+of\s+(?:the\s+)?(?:army|navy|air\s+force|health|energy|defense)|bundesanstalt|physikalisch\s+technische\s+bundesanstalt|ayuntamiento\s+de|comune\s+di|daigaku|daigakuin|kenkyusho|kenkyujo|kenkyu\s+sho|kenkyu\s+jo|kenkyuin|kenkyu\s+kiko|gakuen|gakuin|daehak\w*|daehakgyo|yeonguwon|yeonguso|daxue|yanjiusuo|yanjiuyuan)(?:\s|$)|国立大学|國立大學|公立大学|公立大學|私立大学|私立大學|大学|大學|大学院|大學院|大学校|大學校|学校法人|學校法人|学園|學園|高等専門学校|研究所|研究院|研究中心|研究機構|研究机构|研究開発法人|研究开发法人|独立行政法人|科学技術振興機構|産業技術総合研究所|理化学研究所|科学院|科學院|工程院|ユニバーシティ|산학협력단|대학교|대학|연구원|연구소|과학기술원|과학원|대학병원/u;

// IP 控股壳公司名称特征（§4.3 第 1 条：仅强 IP/专利/授权/管理壳与显式 holding company；普通 `X Holding AG/GmbH/A/S` 由注册地+外籍发明人规则判断，避免误伤实体母公司）
const SHELL_STRONG_KEYWORDS_RE =
  /(?:^|\s)(?:ip\s+holdings?|intellectual\s+property|patentverwertungs\w*|patente\b|patents?\s+holdings?|patents?\s+(?:gmbh|ag|se|mbh|bv|b\s+v|nv|n\s+v|sarl|s\s+a\s+r\s+l|sas|srl|spa|ab|oy|ltd|limited|llc|inc|corp|co|company|pty|management|verwertung|licensing|group|assets|trust|partners|ventures|administration|rights)|ip\s+(?:llc|ltd|limited|inc|corp|co|company|gmbh|ag|se|bv|b\s+v|nv|n\s+v|sarl|s\s+a\s+r\s+l|sas|srl|spa|ab|oy|pty|uk|us|usa|eu|europe|global|international|management|licensing|ventures|assets|rights|group|partners|services|solutions|trust|switzerland|netherlands|luxembourg|ireland)|holdings?\s+company|(?:ltd|limited)\s+(?:s\s*a\s*r\s*l|sarl)|licensing|royalty|royalties|beteiligungs\w*|verwaltungs\w*)(?:\s|$)/u;

// 剥离法定后缀后的 name_norm 尾部强壳特征（覆盖 `... PATENT(S)` / `... IP` / `... HOLDING COMPANY`）
const SHELL_STRONG_NORM_TAIL_RE = /(?:^|\s)(?:patents?|ip|holdings?\s+company)$/u;

const SHELL_SOFT_HOLDING_RE =
  /(?:^|\s)(?:holdings?|international|ip|patents?|participations|finanziaria|beheer|affiliates?)(?:\s|$)/u;

// 名称显式指代常见控股管辖地（如 `Sensia Netherlands B.V.`、`Xylem Switzerland GmbH`）
const NAME_IMPLIED_HOLDING_JURISDICTIONS: ReadonlyArray<{
  readonly country: string;
  readonly pattern: RegExp;
}> = [
  { country: 'NL', pattern: /(?:^|\s)(?:netherlands|nederland|holland)(?:\s|$)/u },
  { country: 'CH', pattern: /(?:^|\s)(?:switzerland|schweiz|suisse)(?:\s|$)/u },
  { country: 'LU', pattern: /(?:^|\s)(?:luxembourg|luxemburg)(?:\s|$)/u },
  { country: 'IE', pattern: /(?:^|\s)ireland(?:\s|$)/u },
];

// 组织/企业/工业限定词：用于无显式后缀时区分企业/机构与纯自然人姓名
const ORGANIZATIONAL_LEXEME_RE =
  /(?:^|\s)(?:group|groupe|gruppe|gruppo|grupo|holdings?|industries|industrial|industrie|technologies|technology|technik|technisch\w*|systems|systeme|solutions|manufacturing|engineering|ingenieur\w*|maschinen\w*|machines?|macchine|maquinaria|werke?|fabrik\w*|factory|impianti|automation|robotics|electronics|elektronik|electric|elektro\w*|optics|optik|photonics|laser\w*|sensors?|instruments?|devices?|equipment|precision|bearings?|motors?|pumps?|valves?|hydraul\w*|pneumat\w*|packaging|verpackung\w*|plastics?|kunststoff\w*|polymers?|chemicals?|pharma\w*|therapeutics|biotech\w*|biosciences|diagnostics|medical|medizin\w*|automotive|fahrzeug\w*|aerospace|energy|solar|semiconductor\w*|halbleiter\w*|microelectronics|software|networks?|telecom\w*|materials?|metals?|steel|ceramics?|logistics|construction|ventures|partners|enterprises?|unternehm\w*|compagnie|compania|stiftung|foundation|trust|association|federation|consortium|laboratory|laboratories|labs|center|centre|centro|zentrum|institut|institute|council|hospital|clinic)(?:\s|$)|集团|企业|工业|科技|技术|机械|电气|电子|光学|医疗|制药|汽车|能源|材料|株式会社|공사|공단/u;

// 自然人称谓/遗产执行人判定（M3：仅在名称开头触发，排除 `MD HELICOPTERS`、`DR ING HC F PORSCHE` 等企业名）
const NATURAL_PERSON_HONORIFIC_PREFIX_RE =
  /^\s*(?:mr\.?|mrs\.?|ms\.?|miss|herr|frau|monsieur|madame|mme\.?|mlle\.?|dr\.?\s+med\.?|prof\.?\s+dr\.?|dipl\.?\s*-\s*ing\.?|dr\.\s*-\s*ing\.?(?!\s+h\.?\s*c\.?\b)|heirs\s+of|estate\s+of|executor\s+of|administrat(?:or|rix)\s+of)\s+/iu;

// 仅用于剥离已知发明人/自然人姓名中的称谓，不直接作为申请人自然人判定条件
const NATURAL_PERSON_HONORIFIC_STRIP_RE =
  /(?:^|[\s,.;(/])(?:mr|mrs|ms|miss|herr|frau|monsieur|madame|mme|mlle|dr\.?\s+med|dr\.\s*-\s*ing|prof\.?\s+dr|dipl\.?\s*-\s*ing|ph\.?\s*d|m\.?\s*d|heirs\s+of|estate\s+of|executor\s+of|administrat(?:or|rix)\s+of)\.?(?:[\s,.;)/]|$)/iu;

// 欧美常见人名连接介词与代际后缀（用于 2～4 实词自然人词集合比对，含西语/荷语/德语双姓）
const PERSON_NAME_PARTICLES = new Set<string>([
  'de',
  'del',
  'la',
  'las',
  'los',
  'y',
  'da',
  'do',
  'dos',
  'das',
  'van',
  'von',
  'der',
  'den',
  'di',
  'du',
]);

const PERSON_GENERATIONAL_SUFFIXES = new Set<string>(['jr', 'sr', 'ii', 'iii', 'iv']);

// 逗号倒置人名防误伤词（避免 `Acme, International`、`Breton, Italia` 被判为自然人）
const COMMA_NON_PERSON_TAIL_TOKENS = new Set<string>([
  'international',
  'global',
  'worldwide',
  'europe',
  'european',
  'america',
  'americas',
  'usa',
  'uk',
  'germany',
  'deutschland',
  'france',
  'italy',
  'italia',
  'spain',
  'espana',
  'netherlands',
  'nederland',
  'switzerland',
  'schweiz',
  'suisse',
  'japan',
  'china',
  'canada',
  'mexico',
  'group',
  'holding',
  'holdings',
  'company',
  'division',
  'branch',
  'office',
]);

const PURE_CJK_PERSON_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,5}$/u;

// 仅用于 group_brand_stem 剥离尾部地域词与控股词（绝不改变 name_norm）
const STEM_TRAILING_TOKENS = new Set<string>([
  'deutschland',
  'germany',
  'uk',
  'gb',
  'united',
  'kingdom',
  'europe',
  'european',
  'eu',
  'emea',
  'apac',
  'asia',
  'italia',
  'italy',
  'it',
  'france',
  'fr',
  'espana',
  'spain',
  'es',
  'nederland',
  'netherlands',
  'holland',
  'nl',
  'schweiz',
  'switzerland',
  'suisse',
  'ch',
  'oesterreich',
  'austria',
  'at',
  'belgium',
  'belgique',
  'be',
  'sverige',
  'sweden',
  'se',
  'polska',
  'poland',
  'pl',
  'mexico',
  'usa',
  'us',
  'america',
  'americas',
  'canada',
  'ca',
  'japan',
  'jp',
  'nippon',
  'nihon',
  'de',
  'luxembourg',
  'luxemburg',
  'ireland',
  'curacao',
  'malta',
  'cyprus',
  'australia',
  'singapore',
  'china',
  'hong',
  'kong',
  'international',
  'global',
  'worldwide',
  'ip',
  'ipco',
  'intellectual',
  'property',
  'patent',
  'patents',
  'patente',
  'patentverwertungs',
  'patentverwertungsgesellschaft',
  'licensing',
  'licence',
  'licences',
  'license',
  'licenses',
  'royalty',
  'royalties',
  'holding',
  'holdings',
  'management',
  'standards',
  'standard',
  'affiliates',
  'affiliate',
  'assets',
  'rights',
  'ventures',
  'beteiligungs',
  'beteiligungsgesellschaft',
  'beteiligungen',
  'verwaltungs',
  'verwaltungsgesellschaft',
  'verwaltung',
  'participations',
  'beheer',
  'group',
  'groupe',
  'gruppe',
  'gruppo',
  'grupo',
]);

// 壳穿透同集团查找的通用泛化词干黑名单（避免把 `technology` / `global` / `solutions` 等泛词错配到无关企业）
const GENERIC_GROUP_STEM_TOKENS = new Set<string>([
  ...STEM_TRAILING_TOKENS,
  'technology',
  'technologies',
  'tech',
  'system',
  'systems',
  'solution',
  'solutions',
  'industrial',
  'industries',
  'industry',
  'ind',
  'manufacturing',
  'engineering',
  'energy',
  'power',
  'solar',
  'medical',
  'health',
  'healthcare',
  'pharma',
  'bio',
  'biotech',
  'science',
  'sciences',
  'digital',
  'smart',
  'advanced',
  'precision',
  'precision',
  'innovation',
  'innovations',
  'innovative',
  'flooring',
  'mounting',
  'packaging',
  'automation',
  'robotics',
  'electronics',
  'electric',
  'electrical',
  'mechanical',
  'materials',
  'chemicals',
  'plastics',
  'optics',
  'capital',
  'partners',
  'enterprise',
  'enterprises',
  'research',
  'development',
  'services',
  'service',
  'products',
  'product',
  'devices',
  'device',
  'equipment',
  'machines',
  'machine',
  'machinery',
  'company',
  'co',
  'new',
  'first',
  'next',
  'prime',
  'pro',
  'delta',
  'nova',
  'phoenix',
  'atlas',
  'apex',
  'titan',
  'orion',
  'vector',
  'sigma',
  'omega',
  'alpha',
  'beta',
  'gamma',
  'merkur',
  'vega',
  'plus',
  'one',
  'star',
  'world',
  'national',
  'american',
  'british',
  'german',
  'french',
  'italian',
  'dutch',
  'swiss',
  'spanish',
]);

// 删除 NFD 拆出的全部组合符号，仅保留日文假名浊音/半浊音组合符（U+3099/U+309A），
// 随后统一转 NFC 以还原日文浊音/半浊音假名与韩文音节，其余文字保持原折叠行为。
const NON_KANA_COMBINING_MARKS_RE = /(?:(?!\u3099|\u309a)\p{M})+/gu;

/** 西欧变音符与拉丁特殊字母展开为标准拉丁展开形（ä→ae, ö→oe, ü→ue, ß→ss, æ→ae, ø→oe, å→aa）。 */
export function expandMultiLangChars(input: string): string {
  return input
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ß|ẞ/gu, 'ss')
    .replace(/ä/gu, 'ae')
    .replace(/ö/gu, 'oe')
    .replace(/ü/gu, 'ue')
    .replace(/æ/gu, 'ae')
    .replace(/œ/gu, 'oe')
    .replace(/ø/gu, 'oe')
    .replace(/å/gu, 'aa')
    .replace(/ð/gu, 'd')
    .replace(/þ/gu, 'th')
    .replace(/ł/gu, 'l')
    .replace(/đ/gu, 'd')
    .replace(/ı/gu, 'i')
    .normalize('NFD')
    .replace(NON_KANA_COMBINING_MARKS_RE, '')
    .normalize('NFC');
}

/** 去 e 辅键折叠（ä→a, ö→o, ü→u 且 ae/oe/ue→a/o/u），使 Mueller / Müller 与英美简写 Muller 对齐。 */
export function foldAsciiSimple(input: string): string {
  return input
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ß|ẞ/gu, 'ss')
    .replace(/æ/gu, 'ae')
    .replace(/œ/gu, 'oe')
    .replace(/ø/gu, 'o')
    .replace(/å/gu, 'a')
    .replace(/ł/gu, 'l')
    .replace(/đ/gu, 'd')
    .replace(/ı/gu, 'i')
    .normalize('NFD')
    .replace(NON_KANA_COMBINING_MARKS_RE, '')
    .normalize('NFC')
    .replace(/([bcdfghjklmnpqrstvwxyz])ae/gu, '$1a')
    .replace(/([bcdfghjklmnpqrstvwxyz])oe/gu, '$1o')
    .replace(/([bcdfghjklmnpqrstvwxyz])ue/gu, '$1u');
}

function cleanPunctuationToSpaces(text: string): string {
  return text
    .replace(/(?<=\b(?:l|d|c|j|n|s|t|qu|dell|all|nell|sull|dall))['’`](?=\p{L})/giu, ' ')
    .replace(/['’`]/gu, '')
    .replace(/&/gu, ' & ')
    .replace(/[^\p{L}\p{N}&]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * 拆分括号内并列双名别名，例如：
 * `KABUSHIKI KAISHA YASKAWA DENKI (YASKAWA ELECTRIC CORPORATION)`
 * 注意保留 `(haftungsbeschraenkt)`、`(publ)`、`(uk)` 等法定/地域尾缀不误拆成独立公司名。
 */
export function splitParentheticalAliases(rawName: string): string[] {
  const normalized = rawName.normalize('NFKC').trim();
  if (!normalized) return [];
  const results = [normalized];
  const parenMatch = normalized.match(/^(.+?)\s*[（(]([^（）()]{3,})[）)]\s*$/u);
  if (parenMatch) {
    const outer = parenMatch[1]!.trim();
    const inner = parenMatch[2]!.trim();
    const innerFold = expandMultiLangChars(inner).trim();
    const isLegalQualifierOnly =
      /^(?:haftungsbeschraenkt|publ|public|limited|ltd|inc|usa|uk|de|france|italia|japan|china|holding|holdings)$/u.test(
        innerFold,
      );
    if (!isLegalQualifierOnly && outer.length >= 2 && inner.length >= 3) {
      return [outer, inner];
    }
  }
  return results;
}

function stripLegalForms(cleaned: string): {
  stripped: string;
  legalFormCode: string | null;
  hasLegalForm: boolean;
  isDepartmentOfCommercialEntity: boolean;
} {
  let current = cleaned.replace(TIPO_FOREIGN_FIRM_PREFIX_RE, '').trim() || cleaned;
  let isDepartmentOfCommercialEntity = false;
  if (TRAILING_IP_DEPARTMENT_AFTER_LEGAL_RE.test(current)) {
    const trimmedDept = current.replace(TRAILING_IP_DEPARTMENT_AFTER_LEGAL_RE, '$1').trim();
    if (trimmedDept.length >= 2) {
      current = trimmedDept;
      isDepartmentOfCommercialEntity = true;
    }
  }

  let primaryCode: string | null = null;
  let strippedAny = false;

  for (let pass = 0; pass < 4; pass += 1) {
    let matchedInPass = false;
    for (const rule of LEGAL_FORM_RULES) {
      if (!rule.pattern.test(current)) continue;
      const candidate = current
        .replace(rule.pattern, ' ')
        .replace(/^(?:&|und|and)\s+|\s+(?:&|und|and)$/gu, '')
        .replace(/\s+/gu, ' ')
        .trim();
      // 严禁把公司名剥成空串
      if (candidate.length >= 2 || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(candidate)) {
        current = candidate;
        if (!primaryCode) primaryCode = rule.code;
        strippedAny = true;
        matchedInPass = true;
        break;
      }
    }
    if (!matchedInPass) break;
  }

  let strippedFinal =
    current.replace(/&/gu, ' ').replace(/\s+/gu, ' ').trim() ||
    cleaned.replace(/&/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (strippedAny && /^the\s+\S{3,}/u.test(strippedFinal)) {
    strippedFinal = strippedFinal.replace(/^the\s+/u, '').trim();
  }

  return {
    stripped: strippedFinal,
    legalFormCode: primaryCode,
    hasLegalForm: strippedAny,
    isDepartmentOfCommercialEntity,
  };
}

function computeGroupBrandStem(nameNorm: string): string {
  const tokens = nameNorm.split(' ').filter(Boolean);
  while (tokens.length > 1 && STEM_TRAILING_TOKENS.has(tokens[tokens.length - 1]!)) {
    const remaining = tokens.slice(0, -1);
    const nonTrivial = remaining.some((t) => t.length >= 2 && !STEM_TRAILING_TOKENS.has(t));
    if (!nonTrivial) break;
    tokens.pop();
  }
  return tokens.join(' ') || nameNorm;
}

/**
 * 壳公司同实体池化键（仅规范化壳关键词单复数与合并空格，如 `medical tree patent` 与 `medicaltree patent`、
 * `interdigital ce patent holding` 与 `interdigital ce patent holdings` 对齐；
 * 保留业务/地域修饰词，避免 `interdigital ce` 与 `interdigital` 或 `xylem ip uk` 跨实体混淆）。
 */
export function computeCanonicalShellKey(nameNorm: string): string {
  const singularizeShellWord = (token: string): string => {
    if (token === 'holdings') return 'holding';
    if (token === 'patents') return 'patent';
    if (token === 'licences' || token === 'licenses' || token === 'licence') return 'license';
    if (token === 'royalties') return 'royalty';
    if (token === 'standards') return 'standard';
    if (token === 'affiliates') return 'affiliate';
    return token;
  };
  return nameNorm
    .split(' ')
    .filter(Boolean)
    .map(singularizeShellWord)
    .join('');
}

/** 提取多词集团商号的首字母/数字缩写（>= 3 字符，如 `innovations 4 flooring` -> `i4f`）。 */
export function computeGroupBrandAcronym(groupBrandStem: string): string | null {
  const tokens = groupBrandStem.split(' ').filter(Boolean);
  if (tokens.length < 3 || tokens.length > 6) return null;
  let acronym = '';
  for (const tok of tokens) {
    if (/^\d+$/u.test(tok)) {
      if (tok.length > 2) return null;
      acronym += tok;
    } else if (/^[a-z]/u.test(tok)) {
      acronym += tok[0]!;
    } else {
      return null;
    }
  }
  return acronym.length >= 3 && acronym.length <= 6 ? acronym : null;
}

/** 判断集团商号词干是否具有足够区分度，避免把 `technology` / `global` / `solutions` 等泛词错配到无关企业。 */
export function isDistinctiveGroupStem(groupBrandStem: string): boolean {
  const tokens = groupBrandStem.split(' ').filter(Boolean);
  if (tokens.length === 0) return false;
  const compact = tokens.join('');
  if (compact.length < 4) return false;
  if (tokens.every((t) => GENERIC_GROUP_STEM_TOKENS.has(t))) return false;
  // 至少包含一个非通用实词且长度 >= 4（或包含 >= 2 个非停用词且总长 >= 6）
  const nonGeneric = tokens.filter((t) => !GENERIC_GROUP_STEM_TOKENS.has(t));
  if (nonGeneric.some((t) => t.length >= 4)) return true;
  return nonGeneric.length >= 2 && compact.length >= 6;
}

function extractPersonTokens(
  rawText: string,
  mode: 'expanded' | 'ascii' = 'expanded',
): string[] | null {
  const withoutHonorific = rawText
    .normalize('NFKC')
    .replace(NATURAL_PERSON_HONORIFIC_STRIP_RE, ' ');
  if (/[0-9&]/u.test(withoutHonorific)) return null;
  const folded =
    mode === 'ascii'
      ? cleanPunctuationToSpaces(foldAsciiSimple(withoutHonorific))
      : cleanPunctuationToSpaces(expandMultiLangChars(withoutHonorific));
  if (!folded) return null;
  const rawTokens = folded.split(' ').filter(Boolean);
  if (rawTokens.length === 0 || !rawTokens.every((t) => /^\p{L}+$/u.test(t))) {
    return null;
  }
  // 去掉尾部代际后缀（jr / sr / ii / iii / iv）
  const tokens = [...rawTokens];
  if (tokens.length >= 3 && PERSON_GENERATIONAL_SUFFIXES.has(tokens[tokens.length - 1]!)) {
    tokens.pop();
  }
  return tokens;
}

/**
 * 计算个人姓名的无序词集合标准键（忽略词序，兼容 `MUELLER HANS`、`Hans Müller`、`MÜLLER, Hans`、`John Smith Jr.`）。
 * 含数字或连接符 `&` 的串返回 null。
 */
export function computePersonWordSetKey(
  rawText: string,
  mode: 'expanded' | 'ascii' = 'expanded',
): string | null {
  const tokens = extractPersonTokens(rawText, mode);
  if (!tokens || tokens.length === 0) return null;
  const uniqueSorted = [...new Set(tokens)].sort();
  return uniqueSorted.join(' ');
}

function computePersonCoreTokensKey(tokens: ReadonlyArray<string>): string | null {
  const core = tokens.filter((t) => t.length >= 2 && !PERSON_NAME_PARTICLES.has(t));
  if (core.length < 2) return null;
  return [...new Set(core)].sort().join(' ');
}

function computeCjkCompactPersonKey(tokens: ReadonlyArray<string>): string | null {
  const compact = tokens.join('');
  return PURE_CJK_PERSON_RE.test(compact) ? compact : null;
}

function matchesWithSingleInitialSubstitution(
  aTokens: ReadonlyArray<string>,
  bTokens: ReadonlyArray<string>,
): boolean {
  const aFiltered = aTokens.filter((t) => !PERSON_NAME_PARTICLES.has(t));
  const bFiltered = bTokens.filter((t) => !PERSON_NAME_PARTICLES.has(t));
  if (aFiltered.length < 2 || bFiltered.length < 2) return false;
  if (Math.abs(aFiltered.length - bFiltered.length) > 1) return false;

  const aUnmatched: string[] = [];
  const bRemaining = [...bFiltered];
  let matchedMultiLen3 = 0;
  let matchedFullCount = 0;
  for (const tok of aFiltered) {
    const idx = bRemaining.indexOf(tok);
    if (idx >= 0) {
      bRemaining.splice(idx, 1);
      if (tok.length >= 2) matchedFullCount += 1;
      if (tok.length >= 3) matchedMultiLen3 += 1;
    } else {
      aUnmatched.push(tok);
    }
  }

  // 情况 1：双方已精确命中 >= 2 个多字母姓名词，且剩余未命中词全为单字母中间名缩写（如 `NAJEM JOHNNY F` 对 `JOHNNY NAJEM`）
  if (
    matchedFullCount >= 2 &&
    aUnmatched.every((t) => t.length === 1) &&
    bRemaining.every((t) => t.length === 1)
  ) {
    return true;
  }

  // 情况 2（M3 收紧）：同样必须精确命中 >= 2 个多字母姓名词，仅允许剩余中间名按单字母缩写对齐
  // （如 `NAJEM JOHNNY F` 对 `JOHNNY FOUAD NAJEM`；严禁仅凭 1 个姓 + 1 个首字母如 `KARL MAYER` 对 `MAYER K` 判自然人）
  if (
    matchedFullCount >= 2 &&
    matchedMultiLen3 >= 1 &&
    aUnmatched.length > 0 &&
    aUnmatched.length === bRemaining.length
  ) {
    const bPool = [...bRemaining];
    for (const aTok of aUnmatched) {
      const matchIdx =
        aTok.length === 1
          ? bPool.findIndex((bTok) => bTok.length >= 2 && bTok[0] === aTok)
          : bPool.findIndex((bTok) => bTok.length === 1 && aTok[0] === bTok);
      if (matchIdx < 0) return false;
      bPool.splice(matchIdx, 1);
    }
    return true;
  }

  return false;
}

export interface AssigneeWordSetProbe {
  readonly candExp: string | null;
  readonly candAsc: string | null;
  readonly candCoreExp: string | null;
  readonly candCoreAsc: string | null;
  readonly candCjk: string | null;
  readonly expTokens: ReadonlyArray<string>;
  readonly ascTokens: ReadonlyArray<string>;
}

export interface InventorWordSetKeyEntry {
  readonly exp: string | null;
  readonly asc: string | null;
  readonly coreExp: string | null;
  readonly coreAsc: string | null;
  readonly cjk: string | null;
  readonly expTokens: ReadonlyArray<string>;
  readonly ascTokens: ReadonlyArray<string>;
}

/**
 * 预计算申请人侧的无序词集合探针（纯函数，仅依赖 rawAssigneeName）：
 * 若名称含法定后缀、组织/高校词根、非 2～4 实词（含西语/欧陆介词最多 6 词，或 2～5 字纯中日韩人名）或含数字/&，直接返回 null。
 */
export function prepareAssigneeWordSetProbe(
  rawAssigneeName: string,
): AssigneeWordSetProbe | null {
  const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(rawAssigneeName));
  const { hasLegalForm } = stripLegalForms(expandedCleaned);
  if (
    hasLegalForm ||
    ORGANIZATIONAL_LEXEME_RE.test(expandedCleaned) ||
    UNIVERSITY_INSTITUTE_RE.test(expandedCleaned)
  ) {
    return null;
  }
  const expTokens = extractPersonTokens(rawAssigneeName, 'expanded');
  if (!expTokens || expTokens.length === 0) return null;
  const candCjk = computeCjkCompactPersonKey(expTokens);
  if (!candCjk) {
    const contentTokens = expTokens.filter((t) => !PERSON_NAME_PARTICLES.has(t));
    if (
      expTokens.length < 2 ||
      expTokens.length > 6 ||
      contentTokens.length < 2 ||
      contentTokens.length > 4
    ) {
      return null;
    }
  }
  const ascTokens = extractPersonTokens(rawAssigneeName, 'ascii') ?? [];
  const candExp = [...new Set(expTokens)].sort().join(' ') || null;
  const candAsc = ascTokens.length > 0 ? [...new Set(ascTokens)].sort().join(' ') : null;
  const candCoreExp = computePersonCoreTokensKey(expTokens);
  const candCoreAsc = ascTokens.length > 0 ? computePersonCoreTokensKey(ascTokens) : null;
  if (!candExp && !candAsc && !candCjk) return null;
  return {
    candExp,
    candAsc,
    candCoreExp,
    candCoreAsc,
    candCjk,
    expTokens,
    ascTokens,
  };
}

export function matchesPreparedAssigneeWordSet(
  probe: AssigneeWordSetProbe,
  inventorNames?: ReadonlyArray<string>,
  inventorKeyCache?: Map<string, InventorWordSetKeyEntry>,
  maxCacheSize = 100_000,
): boolean {
  if (!inventorNames || inventorNames.length === 0) return false;
  for (const inv of inventorNames) {
    if (!inv?.trim()) continue;
    let keys = inventorKeyCache?.get(inv);
    if (!keys) {
      const expTokens = extractPersonTokens(inv, 'expanded') ?? [];
      const ascTokens = extractPersonTokens(inv, 'ascii') ?? [];
      keys = {
        exp: expTokens.length > 0 ? [...new Set(expTokens)].sort().join(' ') : null,
        asc: ascTokens.length > 0 ? [...new Set(ascTokens)].sort().join(' ') : null,
        coreExp: computePersonCoreTokensKey(expTokens),
        coreAsc: computePersonCoreTokensKey(ascTokens),
        cjk: computeCjkCompactPersonKey(expTokens),
        expTokens,
        ascTokens,
      };
      if (inventorKeyCache && inventorKeyCache.size < maxCacheSize) {
        inventorKeyCache.set(inv, keys);
      }
    }
    if (probe.candExp && keys.exp && probe.candExp === keys.exp) return true;
    if (probe.candAsc && keys.asc && probe.candAsc === keys.asc) return true;
    if (probe.candCjk && keys.cjk && probe.candCjk === keys.cjk) return true;
    if (probe.candCoreExp && keys.coreExp && probe.candCoreExp === keys.coreExp) return true;
    if (probe.candCoreAsc && keys.coreAsc && probe.candCoreAsc === keys.coreAsc) return true;
    if (
      probe.expTokens.length >= 2 &&
      keys.expTokens.length >= 2 &&
      matchesWithSingleInitialSubstitution(probe.expTokens, keys.expTokens)
    ) {
      return true;
    }
    if (
      probe.ascTokens.length >= 2 &&
      keys.ascTokens.length >= 2 &&
      matchesWithSingleInitialSubstitution(probe.ascTokens, keys.ascTokens)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 2～4 实词纯字母名（含介词最多 6 词）或 2～5 字纯中日韩人名，无法定后缀且无组织/高校词根时，
 * 若词集合（支持中间名首字母与代际后缀容错）与本件或同族任一发明人一致，判为自然人。
 */
export function matchesAnyInventorWordSet(
  rawAssigneeName: string,
  inventorNames?: ReadonlyArray<string>,
): boolean {
  if (!inventorNames || inventorNames.length === 0) return false;
  const probe = prepareAssigneeWordSetProbe(rawAssigneeName);
  if (!probe) return false;
  return matchesPreparedAssigneeWordSet(probe, inventorNames);
}

function isCommaInvertedPersonName(rawName: string, hasLegalForm: boolean): boolean {
  if (hasLegalForm || !rawName.includes(',')) return false;
  const parts = rawName.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length !== 2) return false;
  const [surname, given] = parts;
  if (!surname || !given) return false;
  const foldedWhole = cleanPunctuationToSpaces(expandMultiLangChars(rawName));
  if (
    ORGANIZATIONAL_LEXEME_RE.test(foldedWhole) ||
    UNIVERSITY_INSTITUTE_RE.test(foldedWhole)
  ) {
    return false;
  }
  const surnameFoldedTokens = cleanPunctuationToSpaces(expandMultiLangChars(surname))
    .split(' ')
    .filter(Boolean);
  const givenFoldedTokens = cleanPunctuationToSpaces(expandMultiLangChars(given))
    .split(' ')
    .filter(Boolean);
  if (
    surnameFoldedTokens.some((t) => COMMA_NON_PERSON_TAIL_TOKENS.has(t)) ||
    givenFoldedTokens.some((t) => COMMA_NON_PERSON_TAIL_TOKENS.has(t))
  ) {
    return false;
  }
  const surnameWords = surname.split(/\s+/u).filter(Boolean);
  const givenWords = given.split(/\s+/u).filter(Boolean);
  return (
    surnameWords.length >= 1 &&
    surnameWords.length <= 3 &&
    givenWords.length >= 1 &&
    givenWords.length <= 3 &&
    /^[\p{L}.'-]+(?:\s+[\p{L}.'-]+)*$/u.test(surname) &&
    /^[\p{L}.'-]+(?:\s+[\p{L}.'-]+)*$/u.test(given)
  );
}

function normalizeCountryCode(raw?: string | null): string {
  const cleaned = (raw ?? '').trim().toUpperCase();
  return /^[A-Z]{2,4}$/.test(cleaned) ? cleaned : '';
}

function normalizeIso2CountryCode(raw?: string | null): string | null {
  const cleaned = (raw ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cleaned)) return null;
  if (cleaned === 'EP' || cleaned === 'WO') return null;
  if (cleaned === 'UK') return 'GB';
  if (cleaned === 'EL') return 'GR';
  return cleaned;
}

function detectNameImpliedHoldingJurisdiction(text: string): string | null {
  for (const item of NAME_IMPLIED_HOLDING_JURISDICTIONS) {
    if (item.pattern.test(text)) return item.country;
  }
  return null;
}

function hasForeignInventorConcentration(
  resolvedCountry: string,
  inventorCountries?: ReadonlyArray<InventorCountryCount>,
): boolean {
  if (!resolvedCountry || !inventorCountries || inventorCountries.length === 0) return false;
  let total = 0;
  let foreign = 0;
  for (const entry of inventorCountries) {
    const count = Math.max(0, Math.trunc(Number(entry.inventor_count || 0)));
    if (count <= 0) continue;
    total += count;
    const cc = entry.country_code?.trim().toUpperCase();
    if (cc && cc !== resolvedCountry) {
      foreign += count;
    }
  }
  return total >= 2 && foreign * 5 >= total * 3;
}

/**
 * 统一判定名称（及全部原始变体）是否属于高校、科研院所或公立非采购机构（导入侧与读侧单一真源，严格与写法顺序无关）。
 * M1/M2：任一写法含商业法律形式（GmbH / AG / S.A. / Inc. / Ltd. / Soc. Coop. / 株式会社等）时一律不算院所。
 */
export function isUniversityOrInstituteAssignee(
  nameNorm: string,
  rawNameVariants?: ReadonlyArray<string>,
  knownHasCommercialLegalForm?: boolean,
): boolean {
  let anyCommercialLegalForm = knownHasCommercialLegalForm === true;
  let anyInstituteMatch = UNIVERSITY_INSTITUTE_RE.test(nameNorm);

  if (rawNameVariants && rawNameVariants.length > 0) {
    for (const raw of rawNameVariants) {
      if (!raw?.trim()) continue;
      const parts = splitParentheticalAliases(raw);
      const primaryRaw = parts[0] ?? raw;
      const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(primaryRaw));
      const { legalFormCode, hasLegalForm } = stripLegalForms(expandedCleaned);
      if (hasLegalForm && legalFormCode !== null && COMMERCIAL_LEGAL_CODES.has(legalFormCode)) {
        anyCommercialLegalForm = true;
      }
      if (UNIVERSITY_INSTITUTE_RE.test(expandedCleaned)) {
        anyInstituteMatch = true;
      }
      for (let i = 1; i < parts.length; i += 1) {
        const aliasCleaned = cleanPunctuationToSpaces(expandMultiLangChars(parts[i]!));
        const aliasStripped = stripLegalForms(aliasCleaned);
        if (
          aliasStripped.hasLegalForm &&
          aliasStripped.legalFormCode !== null &&
          COMMERCIAL_LEGAL_CODES.has(aliasStripped.legalFormCode)
        ) {
          anyCommercialLegalForm = true;
        }
        if (UNIVERSITY_INSTITUTE_RE.test(aliasCleaned)) {
          anyInstituteMatch = true;
        }
      }
    }
  }

  return !anyCommercialLegalForm && anyInstituteMatch;
}

/**
 * 读侧与导入侧共用的非企业主体（高校科研院所或显式自然人）确定性复核入口（M2：遍历全部写法，与顺序无关）。
 */
export function isNonCorporateAssigneeCandidate(
  nameNorm: string,
  rawNameVariants?: ReadonlyArray<string>,
  _resolvedCountry?: string | null,
  knownHasCommercialLegalForm?: boolean,
): { readonly isNonCorporate: boolean; readonly kind: 'university_institute' | 'natural_person' | null } {
  if (isUniversityOrInstituteAssignee(nameNorm, rawNameVariants, knownHasCommercialLegalForm)) {
    return { isNonCorporate: true, kind: 'university_institute' };
  }

  const variants = (rawNameVariants ?? []).map((v) => v?.trim() ?? '').filter(Boolean);
  const candidatesToCheck = variants.length > 0 ? variants : nameNorm.trim() ? [nameNorm.trim()] : [];
  if (candidatesToCheck.length === 0) {
    return { isNonCorporate: false, kind: null };
  }

  let anyLegalForm = knownHasCommercialLegalForm === true;
  let anyOrgLexeme = false;
  let anyExplicitNaturalPerson = false;

  for (const raw of candidatesToCheck) {
    const primaryRaw = splitParentheticalAliases(raw)[0] ?? raw;
    const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(primaryRaw));
    const { hasLegalForm } = stripLegalForms(expandedCleaned);
    if (hasLegalForm) {
      anyLegalForm = true;
      break;
    }
    if (ORGANIZATIONAL_LEXEME_RE.test(expandedCleaned)) {
      anyOrgLexeme = true;
      continue;
    }
    if (
      NATURAL_PERSON_HONORIFIC_PREFIX_RE.test(primaryRaw) ||
      isCommaInvertedPersonName(primaryRaw, false)
    ) {
      anyExplicitNaturalPerson = true;
    }
  }

  if (!anyLegalForm && !anyOrgLexeme && anyExplicitNaturalPerson) {
    return { isNonCorporate: true, kind: 'natural_person' };
  }

  return { isNonCorporate: false, kind: null };
}

export interface FullTableShellEvaluationInput {
  readonly nameNorm: string;
  readonly rawNameVariants?: ReadonlyArray<string>;
  readonly resolvedCountry: string;
  readonly entityKind: PatentEntityKind;
  readonly hasLegalForm?: boolean;
  readonly legalFormCode?: string | null;
  readonly inventorCountries?: ReadonlyArray<InventorCountryCount>;
}

export interface FullTableShellEvaluationResult {
  readonly isShellCandidate: boolean;
  readonly entityKind: PatentEntityKind;
  readonly reason:
    | 'strong_keyword'
    | 'strict_jurisdiction_foreign_ratio'
    | 'holding_jurisdiction_soft_keyword_foreign_ratio'
    | 'implied_holding_jurisdiction_foreign_ratio'
    | null;
}

/**
 * 判定主体是否命中 §4.3 强壳名称关键词（基于全表确定性的 name_norm 与 raw_name_variants，
 * 覆盖剥离法定后缀后仍需保留识别的 `patent(s) / ip / holding(s)` 形态，且排除商业法人内部知识产权部门尾缀）。
 */
export function hasStrongShellKeyword(
  nameNorm: string,
  rawNameVariants?: ReadonlyArray<string>,
): boolean {
  if (SHELL_STRONG_KEYWORDS_RE.test(nameNorm) || SHELL_STRONG_NORM_TAIL_RE.test(nameNorm)) {
    return true;
  }
  if (!rawNameVariants || rawNameVariants.length === 0) {
    return false;
  }
  for (const raw of rawNameVariants) {
    if (!raw?.trim()) continue;
    const parts = splitParentheticalAliases(raw);
    const primaryRaw = parts[0] ?? raw;
    const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(primaryRaw));
    // 排除商业法人后缀之后附带的内部专利/IP 部门（如 `EMS CHEMIE AG INTELLECTUAL PROPERTY MAN`）
    const { stripped, isDepartmentOfCommercialEntity } = stripLegalForms(expandedCleaned);
    if (isDepartmentOfCommercialEntity) {
      if (SHELL_STRONG_KEYWORDS_RE.test(stripped) || SHELL_STRONG_NORM_TAIL_RE.test(stripped)) {
        return true;
      }
      continue;
    }
    if (
      SHELL_STRONG_KEYWORDS_RE.test(expandedCleaned) ||
      SHELL_STRONG_NORM_TAIL_RE.test(stripped)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * §4.3 控股壳全表确定性判定（可升可降，单一真源）：
 *  - natural_person / university_institute 绝不判为壳；
 *  - 分支 1（强名称关键词）：任一国家命中强 IP / Patent(s) / Licensing / Holding(s) 壳特征 → ip_holding_shell；
 *  - 分支 2（严格离岸管辖地 LU/LI/MC/CW/MT/KY/BM/VG/AE 等）：全表发明人总人次 >= 2 且外籍占比 >= 60% → ip_holding_shell；
 *  - 分支 3（常见控股地 CH/NL/IE）：name_norm 含软控股词且全表发明人总人次 >= 2 且外籍占比 >= 60% → ip_holding_shell；
 *  - 分支 4（跨国控股名地错配）：名称显式含控股管辖地（如 `Netherlands`、`Switzerland`、`Luxembourg`、`Ireland`）且与
 *    著录国别不同、发明人对两地均呈 >= 60% 外籍集中 → ip_holding_shell；
 *  - 其余一律为 corporate（is_shell_candidate = false）。
 */
export function evaluateFullTableShellStatus(
  input: FullTableShellEvaluationInput,
): FullTableShellEvaluationResult {
  if (input.entityKind === 'natural_person') {
    return {
      isShellCandidate: false,
      entityKind: 'natural_person',
      reason: null,
    };
  }

  // M2：无论历史 entity_kind 是 corporate / ip_holding_shell / university_institute，
  // 均按全部 raw_name_variants 重新确定性判定（有商业法律形式即否决院所，不粘住旧标记）。
  const knownCommercial =
    input.hasLegalForm === true &&
    input.legalFormCode != null &&
    COMMERCIAL_LEGAL_CODES.has(input.legalFormCode);
  if (isUniversityOrInstituteAssignee(input.nameNorm, input.rawNameVariants, knownCommercial)) {
    return {
      isShellCandidate: false,
      entityKind: 'university_institute',
      reason: null,
    };
  }

  if (hasStrongShellKeyword(input.nameNorm, input.rawNameVariants)) {
    return {
      isShellCandidate: true,
      entityKind: 'ip_holding_shell',
      reason: 'strong_keyword',
    };
  }

  const normalizedCountry = normalizeCountryCode(input.resolvedCountry);
  const hasForeignRatio = hasForeignInventorConcentration(
    normalizedCountry,
    input.inventorCountries,
  );

  if (SHELL_JURISDICTIONS_STRICT.has(normalizedCountry) && hasForeignRatio) {
    return {
      isShellCandidate: true,
      entityKind: 'ip_holding_shell',
      reason: 'strict_jurisdiction_foreign_ratio',
    };
  }

  if (
    SHELL_JURISDICTIONS_HOLDING.has(normalizedCountry) &&
    SHELL_SOFT_HOLDING_RE.test(input.nameNorm) &&
    hasForeignRatio
  ) {
    return {
      isShellCandidate: true,
      entityKind: 'ip_holding_shell',
      reason: 'holding_jurisdiction_soft_keyword_foreign_ratio',
    };
  }

  const impliedJur = detectNameImpliedHoldingJurisdiction(input.nameNorm);
  if (
    impliedJur &&
    impliedJur !== normalizedCountry &&
    hasForeignInventorConcentration(impliedJur, input.inventorCountries) &&
    (!normalizedCountry || hasForeignRatio)
  ) {
    return {
      isShellCandidate: true,
      entityKind: 'ip_holding_shell',
      reason: 'implied_holding_jurisdiction_foreign_ratio',
    };
  }

  return {
    isShellCandidate: false,
    entityKind: 'corporate',
    reason: null,
  };
}

export function normalizePatentAssignee(
  rawName: string,
  options: NormalizeAssigneeOptions = {},
): NormalizedPatentAssignee {
  const resolvedCountry = normalizeCountryCode(options.countryCode);
  const parts = splitParentheticalAliases(rawName);
  const primaryRaw = parts[0] ?? rawName;

  const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(primaryRaw));
  const {
    stripped: nameNormRaw,
    legalFormCode,
    hasLegalForm,
    isDepartmentOfCommercialEntity,
  } = stripLegalForms(expandedCleaned);
  const nameNorm = nameNormRaw || expandedCleaned || 'unknown';

  const asciiCleaned = cleanPunctuationToSpaces(foldAsciiSimple(primaryRaw));
  const { stripped: asciiNormRaw } = stripLegalForms(asciiCleaned);
  const asciiCandidate = asciiNormRaw || asciiCleaned;
  const nameNormAsciiFold =
    asciiCandidate && asciiCandidate !== nameNorm ? asciiCandidate : null;

  const aliasNorms: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    const aliasCleaned = cleanPunctuationToSpaces(expandMultiLangChars(parts[i]!));
    const { stripped } = stripLegalForms(aliasCleaned);
    if (stripped && stripped !== nameNorm && !aliasNorms.includes(stripped)) {
      aliasNorms.push(stripped);
    }
  }

  const groupBrandStem = computeGroupBrandStem(nameNorm);
  const compactPrefix = nameNorm.replace(/[^a-z0-9\p{L}\p{N}]+/gu, '').slice(0, 4) || 'unk';
  const blockingKey = `${resolvedCountry || 'XX'}:${compactPrefix}`.slice(0, 16);

  const hasCommercialLegalForm =
    hasLegalForm && legalFormCode !== null && COMMERCIAL_LEGAL_CODES.has(legalFormCode);

  const isUniversityOrInstitute =
    !hasCommercialLegalForm &&
    (UNIVERSITY_INSTITUTE_RE.test(expandedCleaned) ||
      UNIVERSITY_INSTITUTE_RE.test(nameNorm) ||
      aliasNorms.some((a) => UNIVERSITY_INSTITUTE_RE.test(a)));

  const matchedInventorWordSet = matchesAnyInventorWordSet(primaryRaw, options.inventorNames);

  const isNaturalPerson =
    !isUniversityOrInstitute &&
    !hasLegalForm &&
    !ORGANIZATIONAL_LEXEME_RE.test(expandedCleaned) &&
    Boolean(
      options.isSelfAssigned ||
        options.matchesPublicationInventor ||
        matchedInventorWordSet ||
        NATURAL_PERSON_HONORIFIC_PREFIX_RE.test(primaryRaw) ||
        isCommaInvertedPersonName(primaryRaw, hasLegalForm),
    );

  const strongShellHit = isDepartmentOfCommercialEntity
    ? SHELL_STRONG_KEYWORDS_RE.test(nameNorm) || SHELL_STRONG_NORM_TAIL_RE.test(nameNorm)
    : SHELL_STRONG_KEYWORDS_RE.test(expandedCleaned) || SHELL_STRONG_NORM_TAIL_RE.test(nameNorm);

  const impliedJur = detectNameImpliedHoldingJurisdiction(nameNorm);
  const hasImpliedJurForeignShell = Boolean(
    impliedJur &&
      impliedJur !== resolvedCountry &&
      hasForeignInventorConcentration(impliedJur, options.inventorCountries) &&
      (!resolvedCountry || hasForeignInventorConcentration(resolvedCountry, options.inventorCountries)),
  );

  const isShellCandidate =
    !isNaturalPerson &&
    !isUniversityOrInstitute &&
    (strongShellHit ||
      (SHELL_JURISDICTIONS_STRICT.has(resolvedCountry) &&
        hasForeignInventorConcentration(resolvedCountry, options.inventorCountries)) ||
      (SHELL_JURISDICTIONS_HOLDING.has(resolvedCountry) &&
        SHELL_SOFT_HOLDING_RE.test(expandedCleaned) &&
        hasForeignInventorConcentration(resolvedCountry, options.inventorCountries)) ||
      hasImpliedJurForeignShell);

  let entityKind: PatentEntityKind = 'corporate';
  if (isNaturalPerson) {
    entityKind = 'natural_person';
  } else if (isUniversityOrInstitute) {
    entityKind = 'university_institute';
  } else if (isShellCandidate) {
    entityKind = 'ip_holding_shell';
  }

  return {
    nameNorm,
    nameNormAsciiFold,
    groupBrandStem,
    blockingKey,
    resolvedCountry,
    legalFormCode,
    hasLegalForm,
    entityKind,
    isNaturalPerson,
    isShellCandidate,
    aliasNorms,
  };
}

/**
 * 归一自然人申请人或发明人姓名（支持 `MÜLLER, Hans-Peter` 倒置翻转与变音符展开），供 PR-4 与删除定位使用。
 */
export function harmonizePersonPatentName(
  nameRaw?: string | null,
  iFiHarmonized?: string | null,
): HarmonizedPersonName | null {
  const source = (iFiHarmonized?.trim() || nameRaw?.trim() || '').normalize('NFKC');
  if (!source) return null;

  let ordered = source;
  if (!iFiHarmonized?.trim() && source.includes(',')) {
    const segs = source.split(',').map((s) => s.trim()).filter(Boolean);
    if (segs.length === 2) {
      ordered = `${segs[0]} ${segs[1]}`;
    }
  }

  const nameHarmonized = ordered
    .replace(NATURAL_PERSON_HONORIFIC_STRIP_RE, ' ')
    .replace(/[^\p{L}\p{N}\s'-]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .toUpperCase();
  if (!nameHarmonized) return null;

  const nameNorm = cleanPunctuationToSpaces(expandMultiLangChars(nameHarmonized));
  const ascii = cleanPunctuationToSpaces(foldAsciiSimple(nameHarmonized));
  return {
    nameHarmonized,
    nameNorm: nameNorm || nameHarmonized.toLowerCase(),
    nameNormAsciiFold: ascii && ascii !== nameNorm ? ascii : null,
  };
}

export interface ShellPenetrationAssigneeInput {
  readonly id: number;
  readonly nameNorm: string;
  readonly groupBrandStem: string;
  readonly resolvedCountry: string;
  readonly entityKind: PatentEntityKind;
  readonly isShellCandidate: boolean;
  readonly familyIds: ReadonlySet<string>;
  readonly coAssigneeIds: ReadonlySet<number>;
  readonly inventorCountries: ReadonlyArray<InventorCountryCount>;
  readonly rawNameVariants?: ReadonlyArray<string>;
  readonly totalPubCount?: number;
}

export interface GroupOperatingCountrySummary {
  readonly groupBrandStem: string;
  readonly resolvedCountry: string;
  readonly totalPubCount: number;
}

export interface RegistryEntityCandidate {
  readonly jurisdiction: string;
  readonly name: string;
  readonly nameNorm: string;
  readonly country: string;
  readonly city: string | null;
}

export interface ShellPenetrationResult {
  readonly assigneeId: number;
  readonly inferredOperatingCountry: string | null;
  readonly secondaryOperatingCountry: string | null;
  readonly shellPenetrationMethod: ShellPenetrationMethod | null;
  readonly shellUnresolved: boolean;
  readonly operatingAssigneeDictId: number | null;
  readonly coAssigneeDictIds: number[];
  readonly matchedRegistryJurisdiction: string | null;
  readonly matchedRegistryEntityName: string | null;
  readonly matchedRegistryCity: string | null;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface RankedCountryCount {
  readonly country: string;
  readonly count: number;
}

function summarizeInventorCountries(
  counts: ReadonlyArray<InventorCountryCount>,
): { readonly ranked: RankedCountryCount[]; readonly total: number; readonly byCountry: Map<string, number> } {
  const byCountry = new Map<string, number>();
  let total = 0;
  for (const entry of counts) {
    const cc = normalizeIso2CountryCode(entry.country_code);
    const cnt = Math.max(0, Math.trunc(Number(entry.inventor_count || 0)));
    if (!cc || cnt <= 0) continue;
    byCountry.set(cc, (byCountry.get(cc) ?? 0) + cnt);
    total += cnt;
  }
  const ranked = [...byCountry.entries()]
    .map(([country, count]) => ({ country, count }))
    .sort((a, b) => b.count - a.count || compareCodeUnit(a.country, b.country));
  return { ranked, total, byCountry };
}

function mergeInventorCountryMaps(
  lists: ReadonlyArray<ReadonlyArray<InventorCountryCount>>,
): InventorCountryCount[] {
  const acc = new Map<string, number>();
  for (const list of lists) {
    for (const item of list) {
      const cc = normalizeIso2CountryCode(item.country_code);
      const cnt = Math.max(0, Math.trunc(Number(item.inventor_count || 0)));
      if (!cc || cnt <= 0) continue;
      acc.set(cc, (acc.get(cc) ?? 0) + cnt);
    }
  }
  return [...acc.entries()]
    .map(([country_code, inventor_count]) => ({ country_code, inventor_count }))
    .sort((a, b) => b.inventor_count - a.inventor_count || compareCodeUnit(a.country_code, b.country_code));
}

function evaluateInventorCountryRule(
  ranked: ReadonlyArray<RankedCountryCount>,
  total: number,
): { readonly inferred: string | null; readonly secondary: string | null } {
  // 严格遵守规格 §4.3 与 M5：仅当总人次 >= 3 且单一国家占比 >= 60% 且 >= 3 人次时判定运营国；
  // 发明人人数不足 3 或多国分流（无单国 >= 60%）时保持 UNRESOLVED，绝不取少数注册国或 2 人次硬猜。
  if (ranked.length === 0 || total < 3) {
    return { inferred: null, secondary: null };
  }
  const top1 = ranked[0]!;
  const top2 = ranked[1];

  if (top1.count >= 3 && top1.count * 5 >= total * 3) {
    return {
      inferred: top1.country,
      secondary: top2 && top2.count * 4 >= total ? top2.country : null,
    };
  }

  return { inferred: null, secondary: null };
}

/**
 * §4.3 IP 控股壳公司无住址穿透（严格保守，宁可少认不可错认）：
 *  预合并：仅对具有强区分度集团商号的同一壳主体（同 canonicalShellKey）池化同国变体、无国别碎片或离岸/零发明人行（泛名壳如 `ip holdings` 严禁跨国并池）；
 *  第一级（family_co_assignee）：同族或共申的非壳制造企业反查（同 group_brand_stem，排除离岸/壳特征/外向集中名义壳同伴，维护 operatingAssigneeDictId）；
 *  第二级（inventor_country_majority）：严格按 §4.3 全 ISO-2 匿名发明人国别多数判定（>= 60% 且 >= 3 人次）；
 *  第二级补充（同族/共申关联壳发明人证据继承）：仅从经发明人多数穿透的同族/共申同集团或缩写壳继承，单发明人矛盾即拒，标为 inventor_country_majority 且绝不写 operatingAssigneeDictId（守住 #1328 B2）；
 *  第三步（工商主档城市补齐）：仅在已由前两步确定运营国后，用平台工商表补齐注册管辖与城市，绝不凭无链接同名企业倒推运营国。
 */
export function resolveShellPenetrations(
  assignees: ReadonlyArray<ShellPenetrationAssigneeInput>,
  registryCandidates: ReadonlyArray<RegistryEntityCandidate> = [],
  _unusedGroupOperatingSummaries: ReadonlyArray<GroupOperatingCountrySummary> = [],
): Map<number, ShellPenetrationResult> {
  void _unusedGroupOperatingSummaries;
  const byStemCorp = new Map<string, ShellPenetrationAssigneeInput[]>();
  const shells: ShellPenetrationAssigneeInput[] = [];
  const shellsByCanonicalKey = new Map<string, ShellPenetrationAssigneeInput[]>();

  for (const a of assignees) {
    if (a.entityKind === 'ip_holding_shell' || a.isShellCandidate) {
      shells.push(a);
      const canonKey = computeCanonicalShellKey(a.nameNorm);
      if (canonKey.length >= 4 && isDistinctiveGroupStem(a.groupBrandStem)) {
        const list = shellsByCanonicalKey.get(canonKey) ?? [];
        list.push(a);
        shellsByCanonicalKey.set(canonKey, list);
      }
      continue;
    }

    if (
      a.entityKind === 'corporate' &&
      !a.isShellCandidate &&
      !hasStrongShellKeyword(a.nameNorm, a.rawNameVariants)
    ) {
      const peerCc = normalizeIso2CountryCode(a.resolvedCountry);
      if (peerCc && !SHELL_JURISDICTIONS_STRICT.has(peerCc)) {
        const list = byStemCorp.get(a.groupBrandStem) ?? [];
        list.push(a);
        byStemCorp.set(a.groupBrandStem, list);
      }
    }
  }

  const results = new Map<number, ShellPenetrationResult>();

  interface PendingShellState {
    readonly shell: ShellPenetrationAssigneeInput;
    readonly ownInv: ReturnType<typeof summarizeInventorCountries>;
    readonly pooledInv: ReturnType<typeof summarizeInventorCountries>;
    inferredCountry: string | null;
    secondaryCountry: string | null;
    method: ShellPenetrationMethod | null;
    operatingId: number | null;
    readonly coIds: Set<number>;
  }

  const states = new Map<number, PendingShellState>();

  // Pass 1：同实体壳行池化 + 第一级（同族/共申企业）+ 第二级（§4.3 发明人多数）
  for (const shell of shells) {
    const ownCc = normalizeIso2CountryCode(shell.resolvedCountry);
    const ownInv = summarizeInventorCountries(shell.inventorCountries);
    const canonKey = computeCanonicalShellKey(shell.nameNorm);
    const hasDistinctiveStem = isDistinctiveGroupStem(shell.groupBrandStem);
    const siblings =
      canonKey.length >= 4 && hasDistinctiveStem ? (shellsByCanonicalKey.get(canonKey) ?? []) : [];

    const ownHasStrongMajority =
      ownInv.total >= 5 &&
      ownInv.ranked.length > 0 &&
      ownInv.ranked[0]!.count * 5 >= ownInv.total * 3;
    // M5：跨国并池仅限具有强区分度商号（非 `ip holdings` 等泛名）且无国别、严格离岸未成型或控股地零发明人的同行
    const allowCrossCountryPooling =
      hasDistinctiveStem &&
      (!ownCc ||
        (SHELL_JURISDICTIONS_STRICT.has(ownCc) && !ownHasStrongMajority) ||
        (SHELL_JURISDICTIONS_HOLDING.has(ownCc) && ownInv.total === 0));

    const pooledLists: Array<ReadonlyArray<InventorCountryCount>> = [shell.inventorCountries];
    let pooledUsedCrossCountry = false;

    for (const sib of siblings) {
      if (sib.id === shell.id) continue;
      const sibCc = normalizeIso2CountryCode(sib.resolvedCountry);
      const sameJurisdiction = Boolean(ownCc && sibCc && ownCc === sibCc);
      if (!sameJurisdiction && !allowCrossCountryPooling) continue;
      if (!sameJurisdiction) pooledUsedCrossCountry = true;
      pooledLists.push(sib.inventorCountries);
    }

    const pooledInv =
      pooledLists.length > 1 ? summarizeInventorCountries(mergeInventorCountryMaps(pooledLists)) : ownInv;

    let inferredCountry: string | null = null;
    let secondaryCountry: string | null = null;
    let method: ShellPenetrationMethod | null = null;
    let operatingId: number | null = null;
    const coIds = new Set<number>();

    // 第一级：同族或联合申请下的同商号非壳制造企业反查（带防壳传染守卫）
    const stemPeers = byStemCorp.get(shell.groupBrandStem) ?? [];
    const familyPeers: Array<{ peer: ShellPenetrationAssigneeInput; sharedCount: number }> = [];
    for (const peer of stemPeers) {
      if (peer.id === shell.id) continue;
      const peerCc = normalizeIso2CountryCode(peer.resolvedCountry);
      if (!peerCc || SHELL_JURISDICTIONS_STRICT.has(peerCc)) continue;

      let shared = shell.coAssigneeIds.has(peer.id) ? 2 : 0;
      for (const fam of shell.familyIds) {
        if (fam && peer.familyIds.has(fam)) shared += 1;
      }
      if (shared <= 0) continue;

      // 防错判守卫 1：同伴与壳同国、壳自身强发明人多数指向他国（>= 60% 且 >= 3 人次）且同伴自身同样外向集中 → 拒信同国名义壳变体
      if (
        ownCc &&
        peerCc === ownCc &&
        ownInv.total >= 3 &&
        ownInv.ranked[0] &&
        ownInv.ranked[0].country !== peerCc &&
        ownInv.ranked[0].count * 5 >= ownInv.total * 3 &&
        hasForeignInventorConcentration(peerCc, peer.inventorCountries)
      ) {
        continue;
      }

      // 防错判守卫 2：壳自身全部发明人（含单发明人）均指向 C（同伴国别在壳内为 0 人次），且同伴自身发明人也 >= 60% 指向 C → 同伴本身系名义壳
      if (
        ownInv.total >= 1 &&
        ownInv.ranked.length === 1 &&
        ownInv.ranked[0]!.country !== peerCc
      ) {
        const dominantOwnC = ownInv.ranked[0]!.country;
        const peerInv = summarizeInventorCountries(peer.inventorCountries);
        if (
          peerInv.total >= 3 &&
          (peerInv.byCountry.get(dominantOwnC) ?? 0) * 5 >= peerInv.total * 3
        ) {
          continue;
        }
      }

      coIds.add(peer.id);
      familyPeers.push({ peer, sharedCount: shared });
    }
    familyPeers.sort(
      (a, b) =>
        b.sharedCount - a.sharedCount ||
        compareCodeUnit(a.peer.nameNorm, b.peer.nameNorm) ||
        compareCodeUnit(a.peer.resolvedCountry, b.peer.resolvedCountry) ||
        a.peer.id - b.peer.id,
    );
    if (familyPeers.length > 0) {
      const bestPeer = familyPeers[0]!.peer;
      const bestCc = normalizeIso2CountryCode(bestPeer.resolvedCountry);
      if (bestCc) {
        operatingId = bestPeer.id;
        inferredCountry = bestCc;
        method = 'family_co_assignee';
        if (familyPeers.length > 1) {
          const secondCc = normalizeIso2CountryCode(familyPeers[1]!.peer.resolvedCountry);
          if (secondCc && secondCc !== inferredCountry) {
            secondaryCountry = secondCc;
          }
        }
      }
    }

    // 第二级：严格 §4.3 匿名发明人国别多数判定（>= 60% 且 >= 3 人次；跨国池化时对有明确注册地的壳启用单发明人防矛盾守卫）
    if (!inferredCountry) {
      const invEval = evaluateInventorCountryRule(pooledInv.ranked, pooledInv.total);
      if (invEval.inferred) {
        const contradictedByOwnInventor =
          pooledUsedCrossCountry &&
          ownCc !== null &&
          ownInv.total >= 1 &&
          (ownInv.byCountry.get(invEval.inferred) ?? 0) === 0;
        if (!contradictedByOwnInventor) {
          inferredCountry = invEval.inferred;
          secondaryCountry = invEval.secondary;
          method = 'inventor_country_majority';
        }
      }
    }

    states.set(shell.id, {
      shell,
      ownInv,
      pooledInv,
      inferredCountry,
      secondaryCountry,
      method,
      operatingId,
      coIds,
    });
  }

  // Pass 2：未穿透壳尝试通过同族/共申的已由发明人多数穿透的同集团（同词干或精确首字母缩写）壳继承运营国；
  // B2：单发明人矛盾即拒；方法标为 inventor_country_majority（不冒用 family_co_assignee / registry_entity_match），绝不写 operatingAssigneeDictId。
  const resolvedShellsByFamily = new Map<string, PendingShellState[]>();
  for (const peerState of states.values()) {
    if (!peerState.inferredCountry || peerState.method !== 'inventor_country_majority') continue;
    for (const fam of peerState.shell.familyIds) {
      if (!fam) continue;
      let list = resolvedShellsByFamily.get(fam);
      if (!list) {
        list = [];
        resolvedShellsByFamily.set(fam, list);
      }
      list.push(peerState);
    }
  }

  for (const state of states.values()) {
    if (state.inferredCountry) continue;
    const { shell } = state;
    const shellAcronym = computeGroupBrandAcronym(shell.groupBrandStem);
    const candidatePeerCounts = new Map<number, { peerState: PendingShellState; sharedCount: number }>();

    const considerShellPeer = (peerState: PendingShellState, weight: number): void => {
      if (
        !peerState.inferredCountry ||
        peerState.method !== 'inventor_country_majority' ||
        peerState.shell.id === shell.id
      ) {
        return;
      }
      const peerStem = peerState.shell.groupBrandStem;
      const peerAcronym = computeGroupBrandAcronym(peerStem);
      const stemsLinked =
        peerStem === shell.groupBrandStem ||
        (shellAcronym !== null && peerStem === shellAcronym) ||
        (peerAcronym !== null && shell.groupBrandStem === peerAcronym);
      if (!stemsLinked) return;
      const prev = candidatePeerCounts.get(peerState.shell.id);
      if (prev) {
        prev.sharedCount += weight;
      } else {
        candidatePeerCounts.set(peerState.shell.id, { peerState, sharedCount: weight });
      }
    };

    for (const coId of shell.coAssigneeIds) {
      const peerState = states.get(coId);
      if (peerState) considerShellPeer(peerState, 2);
    }
    for (const fam of shell.familyIds) {
      if (!fam) continue;
      for (const peerState of resolvedShellsByFamily.get(fam) ?? []) {
        considerShellPeer(peerState, 1);
      }
    }

    const linkedResolved = [...candidatePeerCounts.values()];

    if (linkedResolved.length > 0) {
      linkedResolved.sort(
        (a, b) =>
          b.sharedCount - a.sharedCount ||
          b.peerState.pooledInv.total - a.peerState.pooledInv.total ||
          a.peerState.shell.id - b.peerState.shell.id,
      );
      const chosen = linkedResolved[0]!;
      const candCc = chosen.peerState.inferredCountry!;
      // B2 防矛盾守卫（对单发明人同样生效）：只要壳自身有发明人记录且目标国 0 人次，不给出结论
      const contradictedByOwnInventor =
        state.ownInv.total >= 1 && (state.ownInv.byCountry.get(candCc) ?? 0) === 0;
      if (!contradictedByOwnInventor) {
        state.inferredCountry = candCc;
        state.method = 'inventor_country_majority';
        state.coIds.add(chosen.peerState.shell.id);
      }
    }
  }

  // 第三步（§4.3）：仅在已由前两步确定运营国的前提下，用平台工商主档补齐注册管辖与城市（绝不凭无链接同名企业倒推运营国）
  for (const state of states.values()) {
    const { shell } = state;
    let matchedJurisdiction: string | null = null;
    let matchedName: string | null = null;
    let matchedCity: string | null = null;

    if (state.inferredCountry && registryCandidates.length > 0) {
      const targetCountryForRegistry = state.inferredCountry;
      const regHit = registryCandidates.find((reg) => {
        if (normalizeIso2CountryCode(reg.country) !== targetCountryForRegistry) return false;
        const regNorm = cleanPunctuationToSpaces(expandMultiLangChars(reg.nameNorm || reg.name));
        const { stripped } = stripLegalForms(regNorm);
        return (
          stripped === shell.groupBrandStem ||
          stripped.startsWith(`${shell.groupBrandStem} `)
        );
      });
      if (regHit) {
        matchedJurisdiction = regHit.jurisdiction;
        matchedName = regHit.name;
        matchedCity = regHit.city;
      }
    }

    results.set(shell.id, {
      assigneeId: shell.id,
      inferredOperatingCountry: state.inferredCountry,
      secondaryOperatingCountry: state.secondaryCountry,
      shellPenetrationMethod: state.method,
      shellUnresolved: state.inferredCountry === null,
      operatingAssigneeDictId: state.operatingId,
      coAssigneeDictIds: [...state.coIds].sort((a, b) => a - b),
      matchedRegistryJurisdiction: matchedJurisdiction,
      matchedRegistryEntityName: matchedName,
      matchedRegistryCity: matchedCity,
    });
  }

  return results;
}
