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
  // 英美加澳新马爱尔兰形式
  { pattern: /\bpublic\s+limited\s+company$/u, code: 'plc', position: 'suffix' },
  { pattern: /\bprivate\s+limited\s+company$/u, code: 'ltd', position: 'suffix' },
  { pattern: /\bcompany\s+limited\s+by\s+guarantee$/u, code: 'clg', position: 'suffix' },
  { pattern: /\bco\s+limited\s+by\s+guarantee$/u, code: 'clg', position: 'suffix' },
  { pattern: /\blimited\s+by\s+guarantee$/u, code: 'clg', position: 'suffix' },
  { pattern: /\bprivate\s+unlimited\s+company$/u, code: 'ulc', position: 'suffix' },
  { pattern: /\bpublic\s+unlimited\s+company$/u, code: 'ulc', position: 'suffix' },
  { pattern: /\bunlimited\s+company$/u, code: 'ulc', position: 'suffix' },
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
  { pattern: /\bclg$/u, code: 'clg', position: 'suffix' },
  { pattern: /\bulc$/u, code: 'ulc', position: 'suffix' },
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
  'clg',
  'ulc',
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

// IP 控股壳公司名称特征（§4.3 第 1 条 + 2026-12-08 R4 裁定：仅强 IP/专利/授权壳与显式 holding company；
// 德语泛管理词 `beteiligungs` / `verwaltungs` 降入软控股词表，仅保留 `patentverwertungs` 为强壳词；
// 普通 `X Holding AG/GmbH/B.V.` 由注册地+外籍发明人规则判断，避免误伤实体母公司）
const SHELL_STRONG_KEYWORDS_RE =
  /(?:^|\s)(?:ip\s+holdings?|intellectual\s+property|patentverwertungs\w*|patente\b|patents?\s+holdings?|patents?\s+(?:gmbh|ag|se|mbh|bv|b\s+v|nv|n\s+v|sarl|s\s+a\s+r\s+l|sas|srl|spa|ab|oy|ltd|limited|clg|ulc|llc|inc|corp|co|company|pty|management|verwertung|licensing|group|assets|trust|partners|ventures|administration|rights)|ip\s+(?:llc|ltd|limited|clg|ulc|inc|corp|co|company|gmbh|ag|se|bv|b\s+v|nv|n\s+v|sarl|s\s+a\s+r\s+l|sas|srl|spa|ab|oy|pty|uk|us|usa|eu|europe|global|international|management|licensing|ventures|assets|rights|group|partners|services|solutions|trust|switzerland|netherlands|luxembourg|ireland)|holdings?\s+company|(?:ltd|limited)\s+(?:s\s*a\s*r\s*l|sarl)|licensing|royalty|royalties)(?:\s|$)/u;

// 剥离法定后缀后的 name_norm 尾部强壳特征（覆盖 `... PATENT(S)` / `... IP` / `... HOLDING COMPANY`）
const SHELL_STRONG_NORM_TAIL_RE = /(?:^|\s)(?:patents?|ip|holdings?\s+company)$/u;

const SHELL_SOFT_HOLDING_RE =
  /(?:^|\s)(?:holdings?|international|ip|patents?|participations|finanziaria|beheer|affiliates?|beteiligungs\w*|verwaltungs\w*)(?:\s|$)/u;

// R4：法定后缀专属国与著录国错配分支专用的窄控股词表（严格按研究报告 §5.1 R4，仅允许 holding(s) / affiliate(s)，
// 不复用整张软控股词表，避免误伤摩洛哥等法语区 `... International SARL` 或美企 `... International B.V.`）
const SHELL_LEGAL_MISMATCH_HOLDING_RE = /(?:^|\s)(?:holdings?|affiliates?)(?:\s|$)/u;

// 英国皇家属地（马恩岛 IM / 泽西 JE / 根西 GG）与英国本岛（GB）属同一劳动力市场：
// 计算外籍发明人占比时，注册在 IM/JE/GG 的主体不将 GB 发明人视作外籍；
// 名称带强壳词时仍走强壳词判壳与严格离岸穿透规则，非 GB 外籍发明人照旧计入外籍占比。
const BRITISH_CROWN_DEPENDENCIES = new Set<string>(['IM', 'JE', 'GG']);

// R4：明确专属荷兰/比荷卢/卢森堡等法域的商业后缀及其合法本土国集合；
// 若专利著录国落在本土国集合之外且带窄控股词（holdings / affiliates）及非本土国发明人，补充识别为壳公司（如 `Halliburton ... Holdings B.V.` 在 CA 著录）。
const LEGAL_FORM_HOLDING_HOME_COUNTRIES: Readonly<Record<string, ReadonlySet<string>>> = {
  'b.v.': new Set(['NL', 'BE']),
  'n.v.': new Set(['NL', 'BE', 'CW', 'AW', 'SR']),
  's.a r.l.': new Set(['LU', 'FR', 'CH', 'MC', 'BE']),
  's.a.r.l.': new Set(['LU', 'FR', 'CH', 'MC', 'BE']),
};

// R5：壳名称中显式指代目标买方国（仅用于控股地壳的 100% 发明人双信号互证，严格要求出现在尾部或尾部壳词前）
const EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC =
  '(?:\\s+(?:ip|ipco|intellectual\\s+property|patents?|patente|licensing|licen[cs]es?|royalt(?:y|ies)|holdings?|management|standards?|services?|solutions?|group|ventures?|assets?|rights?))*$';

const NAME_EXPLICIT_TARGET_COUNTRIES: ReadonlyArray<{
  readonly country: string;
  readonly pattern: RegExp;
}> = [
  {
    country: 'GB',
    pattern: new RegExp(
      `(?:^|\\s)(?:united\\s+kingdom|great\\s+britain|britain|uk)${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`,
      'u',
    ),
  },
  {
    country: 'US',
    pattern: new RegExp(
      `(?:^|\\s)(?:united\\s+states|usa)${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`,
      'u',
    ),
  },
  {
    country: 'DE',
    pattern: new RegExp(
      `(?:^|\\s)(?:germany|deutschland)${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`,
      'u',
    ),
  },
  {
    country: 'FR',
    pattern: new RegExp(`(?:^|\\s)france${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`, 'u'),
  },
  {
    country: 'IT',
    pattern: new RegExp(`(?:^|\\s)(?:italy|italia)${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`, 'u'),
  },
  {
    country: 'NL',
    pattern: new RegExp(
      `(?:^|\\s)(?:netherlands|nederland|holland)${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`,
      'u',
    ),
  },
  {
    country: 'ES',
    pattern: new RegExp(`(?:^|\\s)(?:spain|espana)${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`, 'u'),
  },
  {
    country: 'MX',
    pattern: new RegExp(`(?:^|\\s)mexico${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`, 'u'),
  },
  {
    country: 'CH',
    pattern: new RegExp(
      `(?:^|\\s)(?:switzerland|schweiz|suisse)${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`,
      'u',
    ),
  },
  {
    country: 'AT',
    pattern: new RegExp(
      `(?:^|\\s)(?:austria|oesterreich)${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`,
      'u',
    ),
  },
  {
    country: 'BE',
    pattern: new RegExp(
      `(?:^|\\s)(?:belgium|belgique)${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`,
      'u',
    ),
  },
  {
    country: 'SE',
    pattern: new RegExp(`(?:^|\\s)(?:sweden|sverige)${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`, 'u'),
  },
  {
    country: 'PL',
    pattern: new RegExp(`(?:^|\\s)(?:poland|polska)${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`, 'u'),
  },
  {
    country: 'CA',
    pattern: new RegExp(`(?:^|\\s)canada${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`, 'u'),
  },
  {
    country: 'JP',
    pattern: new RegExp(`(?:^|\\s)(?:japan|nippon)${EXPLICIT_TARGET_COUNTRY_TAIL_SHELL_RE_SRC}`, 'u'),
  },
];

// 紧跟强壳词后的无歧义 2 字母目标买方国尾码（排除 it/at/be 等高频英文歧义词，如 `... ip us`、`... ip de`、`... ip gb`）
const SHELL_TAIL_ISO2_TARGET_RE =
  /(?:^|\s)(?:ip|intellectual\s+property|patents?|patente|licensing|royalt(?:y|ies)|holdings?)\s+(us|de|gb|uk|fr|nl|es|mx|ch|se|pl|ca|jp)$/u;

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

// R2：仅用于 group_brand_stem 剥离前导强壳词（如 `royalty bugaboo -> bugaboo`），不剥离通用地域/控股词以免伤及正常商号
const STEM_LEADING_SHELL_TOKENS = new Set<string>([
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
]);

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
  while (tokens.length > 1 && STEM_LEADING_SHELL_TOKENS.has(tokens[0]!)) {
    const remaining = tokens.slice(1);
    const nonTrivial = remaining.some((t) => t.length >= 2 && !STEM_TRAILING_TOKENS.has(t));
    if (!nonTrivial) break;
    tokens.shift();
  }
  return tokens.join(' ') || nameNorm;
}

const CANONICAL_SHELL_CONJUNCTIONS = new Set<string>(['and', 'und', 'et']);

/**
 * 壳公司同实体池化键（R3：剥离连词 `and/und/et` 对齐 `&`、归一常见缩写与壳关键词单复数、合并空格，
 * 如 `mecal intellectual property standards` 与 `mecal intellectual property and standards`、
 * `imc corp licensing` 与 `imc corporate licensing`、`a menarini int licensing` 与 `a menarini international licensing`、
 * `medical tree patent` 与 `medicaltree patent` 对齐；
 * 保留业务/地域修饰词，避免 `interdigital ce` 与 `interdigital` 或 `xylem ip uk` 跨实体混淆）。
 */
export function computeCanonicalShellKey(nameNorm: string): string {
  const normalizeShellToken = (token: string): string => {
    if (token === 'holdings') return 'holding';
    if (token === 'patents') return 'patent';
    if (token === 'licences' || token === 'licenses' || token === 'licence') return 'license';
    if (token === 'royalties') return 'royalty';
    if (token === 'standards') return 'standard';
    if (token === 'affiliates') return 'affiliate';
    if (token === 'corp') return 'corporate';
    if (token === 'int' || token === 'intl') return 'international';
    if (token === 'tech' || token === 'technologies') return 'technology';
    if (token === 'adv') return 'advanced';
    if (token === 'mat' || token === 'material') return 'materials';
    if (token === 'mgmt' || token === 'mgt') return 'management';
    if (token === 'ind' || token === 'industries') return 'industry';
    if (token === 'dev') return 'development';
    return token;
  };
  const rawTokens = nameNorm.split(' ').filter(Boolean);
  const filtered = rawTokens.filter((t) => !CANONICAL_SHELL_CONJUNCTIONS.has(t));
  const effectiveTokens = filtered.length > 0 ? filtered : rawTokens;
  return effectiveTokens.map(normalizeShellToken).join('');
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

/** R5：提取壳名称尾部（或尾部壳词前）显式指代的目标买方国（如 `xylem ip uk` -> `GB`）。 */
export function detectNameExplicitTargetCountry(nameNorm: string): string | null {
  const cleaned = nameNorm.trim();
  if (!cleaned) return null;
  for (const item of NAME_EXPLICIT_TARGET_COUNTRIES) {
    if (item.pattern.test(cleaned)) {
      return item.country;
    }
  }
  const isoMatch = cleaned.match(SHELL_TAIL_ISO2_TARGET_RE);
  if (isoMatch && isoMatch[1]) {
    const cc = normalizeIso2CountryCode(isoMatch[1]);
    if (cc && TARGET_BUYER_COUNTRIES.has(cc)) {
      return cc;
    }
  }
  return null;
}

function resolveEffectiveLegalFormCode(
  legalFormCode?: string | null,
  rawNameVariants?: ReadonlyArray<string>,
): string | null {
  if (legalFormCode && legalFormCode.trim()) {
    return legalFormCode.trim().toLowerCase();
  }
  if (!rawNameVariants || rawNameVariants.length === 0) return null;
  for (const raw of rawNameVariants) {
    if (!raw?.trim()) continue;
    const primaryRaw = splitParentheticalAliases(raw)[0] ?? raw;
    const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(primaryRaw));
    const { legalFormCode: detected } = stripLegalForms(expandedCleaned);
    if (detected) return detected;
  }
  return null;
}

/** R4：判断主体是否带荷兰/比荷卢/卢森堡专属商业后缀且与著录国别错配（如 `B.V.` 在 `CA` 著录）。 */
export function hasLegalFormCountryMismatch(
  legalFormCode: string | null | undefined,
  resolvedCountry: string,
  rawNameVariants?: ReadonlyArray<string>,
): boolean {
  const cc = normalizeIso2CountryCode(resolvedCountry);
  if (!cc) return false;
  const effectiveCode = resolveEffectiveLegalFormCode(legalFormCode, rawNameVariants);
  if (!effectiveCode) return false;
  const homeCountries = LEGAL_FORM_HOLDING_HOME_COUNTRIES[effectiveCode];
  return homeCountries !== undefined && !homeCountries.has(cc);
}

function hasLegalFormCountryMismatchShell(
  legalFormCode: string | null | undefined,
  resolvedCountry: string,
  nameForSoftCheck: string,
  rawNameVariants: ReadonlyArray<string> | undefined,
  inventorCountries?: ReadonlyArray<InventorCountryCount>,
): boolean {
  const cc = normalizeIso2CountryCode(resolvedCountry);
  if (!cc) return false;
  const effectiveCode = resolveEffectiveLegalFormCode(legalFormCode, rawNameVariants);
  if (!effectiveCode) return false;
  const homeCountries = LEGAL_FORM_HOLDING_HOME_COUNTRIES[effectiveCode];
  if (!homeCountries || homeCountries.has(cc)) return false;
  if (!SHELL_LEGAL_MISMATCH_HOLDING_RE.test(nameForSoftCheck)) return false;
  if (!inventorCountries || inventorCountries.length === 0) return false;

  let total = 0;
  let nonHome = 0;
  for (const entry of inventorCountries) {
    const count = Math.max(0, Math.trunc(Number(entry.inventor_count || 0)));
    if (count <= 0) continue;
    const invCc = normalizeIso2CountryCode(entry.country_code);
    if (!invCc) continue;
    total += count;
    if (!homeCountries.has(invCc)) {
      nonHome += count;
    }
  }
  return total >= 1 && nonHome >= 1 && nonHome * 5 >= total * 3;
}

function isDomesticInventorCountryForOwner(ownerCountry: string, inventorCountry: string): boolean {
  if (inventorCountry === ownerCountry) return true;
  if (BRITISH_CROWN_DEPENDENCIES.has(ownerCountry) && inventorCountry === 'GB') {
    return true;
  }
  return false;
}

function hasForeignInventorConcentration(
  resolvedCountry: string,
  inventorCountries?: ReadonlyArray<InventorCountryCount>,
): boolean {
  const ownerCc = normalizeIso2CountryCode(resolvedCountry) ?? resolvedCountry.trim().toUpperCase();
  if (!ownerCc || !inventorCountries || inventorCountries.length === 0) return false;
  let total = 0;
  let foreign = 0;
  for (const entry of inventorCountries) {
    const count = Math.max(0, Math.trunc(Number(entry.inventor_count || 0)));
    if (count <= 0) continue;
    total += count;
    const cc = normalizeIso2CountryCode(entry.country_code);
    if (cc && !isDomesticInventorCountryForOwner(ownerCc, cc)) {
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
    | 'legal_form_country_mismatch_soft_keyword'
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

  // R4：法定后缀专属荷兰/卢森堡等法域（b.v. / n.v. / s.a r.l.）而著录国别错配、带软控股词且含非专属国发明人 → 识别为壳
  if (
    hasLegalFormCountryMismatchShell(
      input.legalFormCode,
      normalizedCountry,
      input.nameNorm,
      input.rawNameVariants,
      input.inventorCountries,
    )
  ) {
    return {
      isShellCandidate: true,
      entityKind: 'ip_holding_shell',
      reason: 'legal_form_country_mismatch_soft_keyword',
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
  const hasLegalMismatchShell = hasLegalFormCountryMismatchShell(
    legalFormCode,
    resolvedCountry,
    expandedCleaned,
    undefined,
    options.inventorCountries,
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
      hasImpliedJurForeignShell ||
      hasLegalMismatchShell);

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

export interface ShellFamilyCountryCount {
  readonly familyKey: string;
  readonly countryCode: string;
  /** 该同族内单篇公开件中该国发明人的最大人数（不依赖跨局发明人姓名一致） */
  readonly maxCount: number;
}

export interface ShellFamilyInventorRecord {
  readonly familyKey: string;
  readonly inventorKey: string;
  readonly countryCode: string;
  /** 可选公开号：传入时按「每同族每国取单篇公开件最大人数」统计，否则回落按 (familyKey, inventorKey, countryCode) 去重 */
  readonly publicationNumber?: string;
}

export interface ShellInventorCountryStats {
  readonly country_code: string;
  readonly family_dedup_count: number;
  readonly fractional_family_weight: number;
}

export interface ShellInventorFamilySummary {
  readonly countries: ReadonlyArray<ShellInventorCountryStats>;
  /** 全主体去重自然人数；单国或存在缺失发明人表的同族时为 null */
  readonly distinctInventors: number | null;
  readonly inventorFamilyCount: number;
}

export interface ShellPenetrationAssigneeInput {
  readonly id: number;
  readonly nameNorm: string;
  readonly groupBrandStem: string;
  readonly resolvedCountry: string;
  readonly legalFormCode?: string | null;
  readonly entityKind: PatentEntityKind;
  readonly isShellCandidate: boolean;
  readonly familyIds: ReadonlySet<string>;
  readonly coAssigneeIds: ReadonlySet<number>;
  readonly inventorCountries: ReadonlyArray<InventorCountryCount>;
  /** R1：单主体同族每国取单篇最大人数与 OECD 分数权重汇总（不依赖跨局发明人姓名一致） */
  readonly inventorFamilySummary?: ShellInventorFamilySummary;
  /** R1：多行同实体池化所需的紧凑 (familyKey, countryCode, maxCount) 汇总（跨兄弟行按同族每国取最大值，不依赖姓名） */
  readonly familyCountryCounts?: ReadonlyArray<ShellFamilyCountryCount>;
  /** R1：多行同实体池化所需的去重发明人哈希键集合（仅用于多国分流 >= 2 自然人守卫，不含明文姓名；存在缺失发明人表同族时为 null） */
  readonly distinctInventorKeys?: ReadonlyArray<string> | null;
  /** 兼容细粒度发明人元组；传入 publicationNumber 时亦按每同族每国单篇最大人数统计 */
  readonly familyInventorRecords?: ReadonlyArray<ShellFamilyInventorRecord>;
  readonly rawNameVariants?: ReadonlyArray<string>;
  readonly totalPubCount?: number;
  readonly familyCount?: number;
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

const FRACTIONAL_EPSILON = 1e-9;

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface RankedCountryStats {
  readonly country: string;
  readonly count: number;
  readonly fractionalWeight: number;
}

interface SummarizedShellInventors {
  readonly ranked: RankedCountryStats[];
  readonly total: number;
  readonly byCountry: Map<string, number>;
  readonly fractionalByCountry: Map<string, number>;
  readonly totalFractionalWeight: number;
  /** 全主体（或池化后）去重自然人数；未传细粒度/汇总时为 null */
  readonly distinctInventors: number | null;
  /** 含有效 ISO-2 发明人的去重同族数；未传细粒度/汇总时回落 familyCount 或 null */
  readonly inventorFamilyCount: number | null;
}

function summarizeInventorCountries(
  counts: ReadonlyArray<InventorCountryCount>,
  fallbackFamilyCount?: number,
): SummarizedShellInventors {
  const byCountry = new Map<string, number>();
  const fractionalByCountry = new Map<string, number>();
  let total = 0;
  for (const entry of counts) {
    const cc = normalizeIso2CountryCode(entry.country_code);
    const cnt = Math.max(0, Math.trunc(Number(entry.inventor_count || 0)));
    if (!cc || cnt <= 0) continue;
    byCountry.set(cc, (byCountry.get(cc) ?? 0) + cnt);
    fractionalByCountry.set(cc, (fractionalByCountry.get(cc) ?? 0) + cnt);
    total += cnt;
  }
  const ranked = [...byCountry.entries()]
    .map(([country, count]) => ({ country, count, fractionalWeight: count }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        b.fractionalWeight - a.fractionalWeight ||
        compareCodeUnit(a.country, b.country),
    );
  return {
    ranked,
    total,
    byCountry,
    fractionalByCountry,
    totalFractionalWeight: total,
    distinctInventors: null,
    inventorFamilyCount:
      typeof fallbackFamilyCount === 'number' && fallbackFamilyCount >= 0
        ? Math.trunc(fallbackFamilyCount)
        : null,
  };
}

function summarizeFromFamilyCountryCounts(
  countLists: ReadonlyArray<ReadonlyArray<ShellFamilyCountryCount>>,
  distinctKeyLists?: ReadonlyArray<ReadonlyArray<string> | null | undefined>,
  fallbackDistinctInventors?: number | null,
): SummarizedShellInventors {
  const familyCountryMax = new Map<string, Map<string, number>>();

  for (const list of countLists) {
    for (const rec of list) {
      const fam = rec.familyKey.trim();
      const cc = normalizeIso2CountryCode(rec.countryCode);
      const cnt = Math.max(0, Math.trunc(Number(rec.maxCount || 0)));
      if (!fam || !cc || cnt <= 0) continue;
      let ccMap = familyCountryMax.get(fam);
      if (!ccMap) {
        ccMap = new Map<string, number>();
        familyCountryMax.set(fam, ccMap);
      }
      const prev = ccMap.get(cc) ?? 0;
      if (cnt > prev) ccMap.set(cc, cnt);
    }
  }

  const byCountry = new Map<string, number>();
  const fractionalByCountry = new Map<string, number>();
  let total = 0;
  let totalFractionalWeight = 0;

  for (const ccMap of familyCountryMax.values()) {
    let famSize = 0;
    for (const cnt of ccMap.values()) famSize += cnt;
    if (famSize <= 0) continue;
    for (const [cc, cnt] of ccMap.entries()) {
      byCountry.set(cc, (byCountry.get(cc) ?? 0) + cnt);
      total += cnt;
      const w = cnt / famSize;
      fractionalByCountry.set(cc, (fractionalByCountry.get(cc) ?? 0) + w);
      totalFractionalWeight += w;
    }
  }

  const ranked = [...byCountry.entries()]
    .map(([country, count]) => ({
      country,
      count,
      fractionalWeight: fractionalByCountry.get(country) ?? 0,
    }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        b.fractionalWeight - a.fractionalWeight ||
        compareCodeUnit(a.country, b.country),
    );

  let distinctInventors: number | null = null;
  if (
    distinctKeyLists &&
    distinctKeyLists.length === countLists.length &&
    distinctKeyLists.every((k, idx) => (countLists[idx]!.length === 0 ? true : Array.isArray(k)))
  ) {
    const distinctSet = new Set<string>();
    for (const keys of distinctKeyLists) {
      if (!keys) continue;
      for (const k of keys) {
        const trimmed = k.trim();
        if (trimmed) distinctSet.add(trimmed);
      }
    }
    distinctInventors = distinctSet.size;
  } else if (
    typeof fallbackDistinctInventors === 'number' &&
    Number.isFinite(fallbackDistinctInventors)
  ) {
    distinctInventors = Math.max(0, Math.trunc(fallbackDistinctInventors));
  }

  return {
    ranked,
    total,
    byCountry,
    fractionalByCountry,
    totalFractionalWeight,
    distinctInventors,
    inventorFamilyCount: familyCountryMax.size,
  };
}

function summarizeFromFamilyRecords(
  recordLists: ReadonlyArray<ReadonlyArray<ShellFamilyInventorRecord>>,
): SummarizedShellInventors {
  const hasPubNumber = recordLists.some((list) => list.some((r) => Boolean(r.publicationNumber?.trim())));
  if (hasPubNumber) {
    const distinctInventorSet = new Set<string>();
    const perPubCountry = new Map<string, Map<string, number>>();
    const seenPerPubInv = new Set<string>();
    for (const list of recordLists) {
      for (const rec of list) {
        const fam = rec.familyKey.trim();
        const inv = rec.inventorKey.trim();
        const cc = normalizeIso2CountryCode(rec.countryCode);
        const pub = rec.publicationNumber?.trim() || fam;
        if (!fam || !cc) continue;
        if (inv) {
          distinctInventorSet.add(inv);
          const pubInvKey = `${fam}\u0000${pub}\u0000${inv}\u0000${cc}`;
          if (seenPerPubInv.has(pubInvKey)) continue;
          seenPerPubInv.add(pubInvKey);
        }
        const famPubKey = `${fam}\u0000${pub}`;
        let ccMap = perPubCountry.get(famPubKey);
        if (!ccMap) {
          ccMap = new Map<string, number>();
          perPubCountry.set(famPubKey, ccMap);
        }
        ccMap.set(cc, (ccMap.get(cc) ?? 0) + 1);
      }
    }
    const counts: ShellFamilyCountryCount[] = [];
    for (const [famPubKey, ccMap] of perPubCountry.entries()) {
      const fam = famPubKey.split('\u0000')[0]!;
      for (const [cc, cnt] of ccMap.entries()) {
        counts.push({ familyKey: fam, countryCode: cc, maxCount: cnt });
      }
    }
    return summarizeFromFamilyCountryCounts(
      [counts],
      distinctInventorSet.size > 0 ? [[...distinctInventorSet]] : undefined,
    );
  }

  const seenTriples = new Set<string>();
  const distinctInventorSet = new Set<string>();
  const familyCountryCounts = new Map<string, Map<string, number>>();
  const familyTotals = new Map<string, number>();
  const byCountry = new Map<string, number>();

  for (const list of recordLists) {
    for (const rec of list) {
      const fam = rec.familyKey.trim();
      const inv = rec.inventorKey.trim();
      const cc = normalizeIso2CountryCode(rec.countryCode);
      if (!fam || !inv || !cc) continue;
      const tripleKey = `${fam}\u0000${inv}\u0000${cc}`;
      if (seenTriples.has(tripleKey)) continue;
      seenTriples.add(tripleKey);

      distinctInventorSet.add(inv);
      byCountry.set(cc, (byCountry.get(cc) ?? 0) + 1);
      familyTotals.set(fam, (familyTotals.get(fam) ?? 0) + 1);

      let ccMap = familyCountryCounts.get(fam);
      if (!ccMap) {
        ccMap = new Map<string, number>();
        familyCountryCounts.set(fam, ccMap);
      }
      ccMap.set(cc, (ccMap.get(cc) ?? 0) + 1);
    }
  }

  const fractionalByCountry = new Map<string, number>();
  let totalFractionalWeight = 0;
  for (const [fam, ccMap] of familyCountryCounts.entries()) {
    const famSize = familyTotals.get(fam) ?? 0;
    if (famSize <= 0) continue;
    for (const [cc, m] of ccMap.entries()) {
      const w = m / famSize;
      fractionalByCountry.set(cc, (fractionalByCountry.get(cc) ?? 0) + w);
      totalFractionalWeight += w;
    }
  }

  let total = 0;
  for (const cnt of byCountry.values()) total += cnt;

  const ranked = [...byCountry.entries()]
    .map(([country, count]) => ({
      country,
      count,
      fractionalWeight: fractionalByCountry.get(country) ?? 0,
    }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        b.fractionalWeight - a.fractionalWeight ||
        compareCodeUnit(a.country, b.country),
    );

  return {
    ranked,
    total,
    byCountry,
    fractionalByCountry,
    totalFractionalWeight,
    distinctInventors: distinctInventorSet.size,
    inventorFamilyCount: familyCountryCounts.size,
  };
}

function summarizeFromFamilySummary(
  summary: ShellInventorFamilySummary,
): SummarizedShellInventors {
  const byCountry = new Map<string, number>();
  const fractionalByCountry = new Map<string, number>();
  let total = 0;
  let totalFractionalWeight = 0;

  for (const item of summary.countries) {
    const cc = normalizeIso2CountryCode(item.country_code);
    const cnt = Math.max(0, Math.trunc(Number(item.family_dedup_count || 0)));
    const weight = Math.max(0, Number(item.fractional_family_weight || 0));
    if (!cc || (cnt <= 0 && weight <= 0)) continue;
    byCountry.set(cc, (byCountry.get(cc) ?? 0) + cnt);
    fractionalByCountry.set(cc, (fractionalByCountry.get(cc) ?? 0) + weight);
    total += cnt;
    totalFractionalWeight += weight;
  }

  const ranked = [...byCountry.entries()]
    .map(([country, count]) => ({
      country,
      count,
      fractionalWeight: fractionalByCountry.get(country) ?? 0,
    }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        b.fractionalWeight - a.fractionalWeight ||
        compareCodeUnit(a.country, b.country),
    );

  return {
    ranked,
    total,
    byCountry,
    fractionalByCountry,
    totalFractionalWeight,
    distinctInventors:
      typeof summary.distinctInventors === 'number' && Number.isFinite(summary.distinctInventors)
        ? Math.max(0, Math.trunc(summary.distinctInventors))
        : null,
    inventorFamilyCount: Math.max(0, Math.trunc(Number(summary.inventorFamilyCount || 0))),
  };
}

function summarizeSingleShellInventors(
  shell: ShellPenetrationAssigneeInput,
): SummarizedShellInventors {
  if (shell.familyCountryCounts !== undefined) {
    return summarizeFromFamilyCountryCounts(
      [shell.familyCountryCounts],
      shell.distinctInventorKeys !== undefined ? [shell.distinctInventorKeys] : undefined,
      shell.inventorFamilySummary?.distinctInventors ?? null,
    );
  }
  if (shell.familyInventorRecords !== undefined) {
    return summarizeFromFamilyRecords([shell.familyInventorRecords]);
  }
  if (shell.inventorFamilySummary !== undefined) {
    return summarizeFromFamilySummary(shell.inventorFamilySummary);
  }
  return summarizeInventorCountries(shell.inventorCountries, shell.familyCount);
}

function summarizePooledShellInventors(
  members: ReadonlyArray<ShellPenetrationAssigneeInput>,
): SummarizedShellInventors {
  if (members.length === 1) {
    return summarizeSingleShellInventors(members[0]!);
  }
  if (members.every((m) => m.familyCountryCounts !== undefined)) {
    return summarizeFromFamilyCountryCounts(
      members.map((m) => m.familyCountryCounts!),
      members.map((m) => m.distinctInventorKeys),
    );
  }
  if (members.every((m) => m.familyInventorRecords !== undefined)) {
    return summarizeFromFamilyRecords(members.map((m) => m.familyInventorRecords!));
  }
  if (members.every((m) => m.inventorFamilySummary !== undefined)) {
    const byCountry = new Map<string, number>();
    const fractionalByCountry = new Map<string, number>();
    let total = 0;
    let totalFractionalWeight = 0;
    let familySum = 0;
    for (const m of members) {
      const s = m.inventorFamilySummary!;
      familySum += Math.max(0, Math.trunc(Number(s.inventorFamilyCount || 0)));
      for (const item of s.countries) {
        const cc = normalizeIso2CountryCode(item.country_code);
        const cnt = Math.max(0, Math.trunc(Number(item.family_dedup_count || 0)));
        const w = Math.max(0, Number(item.fractional_family_weight || 0));
        if (!cc || (cnt <= 0 && w <= 0)) continue;
        byCountry.set(cc, (byCountry.get(cc) ?? 0) + cnt);
        fractionalByCountry.set(cc, (fractionalByCountry.get(cc) ?? 0) + w);
        total += cnt;
        totalFractionalWeight += w;
      }
    }
    const ranked = [...byCountry.entries()]
      .map(([country, count]) => ({
        country,
        count,
        fractionalWeight: fractionalByCountry.get(country) ?? 0,
      }))
      .sort(
        (a, b) =>
          b.count - a.count ||
          b.fractionalWeight - a.fractionalWeight ||
          compareCodeUnit(a.country, b.country),
      );
    return {
      ranked,
      total,
      byCountry,
      fractionalByCountry,
      totalFractionalWeight,
      distinctInventors: null,
      inventorFamilyCount: familySum,
    };
  }
  const mergedList = mergeInventorCountryMaps(members.map((m) => m.inventorCountries));
  const famSum = members.reduce(
    (acc, m) => acc + (typeof m.familyCount === 'number' && m.familyCount > 0 ? m.familyCount : 0),
    0,
  );
  return summarizeInventorCountries(mergedList, famSum > 0 ? famSum : undefined);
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

function findSecondaryOperatingCountry(
  primaryCountry: string,
  inv: SummarizedShellInventors,
  ownCc: string | null,
): string | null {
  if (inv.total <= 0 || inv.totalFractionalWeight <= 0) return null;
  for (const entry of inv.ranked) {
    if (entry.country === primaryCountry) continue;
    // 严格离岸地禁止把离岸地本身作为第二研发国（拦截 c/o 地址污染）
    if (
      ownCc !== null &&
      SHELL_JURISDICTIONS_STRICT.has(ownCc) &&
      SHELL_JURISDICTIONS_STRICT.has(entry.country)
    ) {
      continue;
    }
    const dedupOk = entry.count * 4 >= inv.total;
    const fractionalOk =
      entry.fractionalWeight + FRACTIONAL_EPSILON >= inv.totalFractionalWeight * 0.25;
    if (dedupOk && fractionalOk) {
      return entry.country;
    }
  }
  return null;
}

function evaluateInventorCountryRule(
  inv: SummarizedShellInventors,
  ownCc: string | null,
): { readonly inferred: string | null; readonly secondary: string | null } {
  // R1（同族去重人次 + OECD 同族分数权重双指标）：
  // 必须同时满足 family_dedup_count >= 3、family_dedup_share >= 60%、fractional_family_share >= 60%；
  // 存在多国分流（ranked.length >= 2）时额外要求去重自然人数 distinctInventors >= 2；
  // R2：严格离岸地禁止仅凭发明人地址自穿回离岸地。
  if (inv.ranked.length === 0 || inv.total < 3 || inv.totalFractionalWeight <= 0) {
    return { inferred: null, secondary: null };
  }
  if (inv.ranked.length >= 2 && inv.distinctInventors !== null && inv.distinctInventors < 2) {
    return { inferred: null, secondary: null };
  }
  const top1 = inv.ranked[0]!;
  if (
    ownCc !== null &&
    SHELL_JURISDICTIONS_STRICT.has(ownCc) &&
    SHELL_JURISDICTIONS_STRICT.has(top1.country)
  ) {
    return { inferred: null, secondary: null };
  }
  const dedupMajority = top1.count >= 3 && top1.count * 5 >= inv.total * 3;
  const fractionalMajority =
    top1.fractionalWeight + FRACTIONAL_EPSILON >= inv.totalFractionalWeight * 0.6;

  if (dedupMajority && fractionalMajority) {
    return {
      inferred: top1.country,
      secondary: findSecondaryOperatingCountry(top1.country, inv, ownCc),
    };
  }

  return { inferred: null, secondary: null };
}

function hasHomeCountryConflict(
  shell: ShellPenetrationAssigneeInput,
  ownCc: string,
): boolean {
  if (hasLegalFormCountryMismatch(shell.legalFormCode, ownCc, shell.rawNameVariants)) {
    return true;
  }
  const impliedJur = detectNameImpliedHoldingJurisdiction(shell.nameNorm);
  if (impliedJur && impliedJur !== ownCc) {
    return true;
  }
  return false;
}

function hasSubstantiveDomesticRd(
  ownInv: SummarizedShellInventors,
  ownCc: string,
): boolean {
  const domCount = ownInv.byCountry.get(ownCc) ?? 0;
  if (domCount >= 2) return true;
  if (ownInv.total > 0 && domCount * 4 >= ownInv.total) return true;
  const domFrac = ownInv.fractionalByCountry.get(ownCc) ?? 0;
  if (
    ownInv.totalFractionalWeight > 0 &&
    domFrac + FRACTIONAL_EPSILON >= ownInv.totalFractionalWeight * 0.25
  ) {
    return true;
  }
  return false;
}

/**
 * §4.3 + 2026-12-08 R1–R6 IP 控股壳公司无住址穿透（严格保守，宁可少认不可错认）：
 *  预合并（R3）：仅对具有强区分度集团商号的同一壳主体（同 canonicalShellKey，剥离连词并归一常见缩写）池化同国变体、无国别碎片或离岸/零发明人行；
 *  第一级（family_co_assignee + R2 弱同伴防覆盖守卫）：同族或共申的非壳制造企业反查，维护 operatingAssigneeDictId；
 *  第二级（R1 双指标发明人多数 + R2 严格离岸防自穿 + R3 非离岸零外籍本土确认 + R5 名称显式国别双信号互证）：严格按同族去重与分数权重判定；
 *  第二级补充（Pass 2 壳间继承 + R2 本国实质研发护栏）：仅从经完整 R1 穿透的同族/共申同集团或缩写壳继承，绝不写 operatingAssigneeDictId；
 *  第二级回落（R5 非控股买方国本土研发占优回落）：非控股买方国在无外籍穿透且本国同族分数权重 > 50%（>= 2 族）时回落本国；
 *  第三步（工商主档城市补齐）：仅在已由前两步确定运营国后，用平台工商表补齐注册管辖与城市。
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

  // 预索引工商主档候选（供 R3 同国同词干实体佐证与第三步城市补齐共用）
  const registryByCountry = new Map<
    string,
    Array<{ readonly reg: RegistryEntityCandidate; readonly stripped: string }>
  >();
  for (const reg of registryCandidates) {
    const regCc = normalizeIso2CountryCode(reg.country);
    if (!regCc) continue;
    const regNorm = cleanPunctuationToSpaces(expandMultiLangChars(reg.nameNorm || reg.name));
    const { stripped } = stripLegalForms(regNorm);
    if (!stripped) continue;
    let list = registryByCountry.get(regCc);
    if (!list) {
      list = [];
      registryByCountry.set(regCc, list);
    }
    list.push({ reg, stripped });
  }

  const findRegistryHit = (country: string, groupBrandStem: string): RegistryEntityCandidate | null => {
    const list = registryByCountry.get(country);
    if (!list || list.length === 0) return null;
    const hit = list.find(
      ({ stripped }) =>
        stripped === groupBrandStem || stripped.startsWith(`${groupBrandStem} `),
    );
    return hit ? hit.reg : null;
  };

  const results = new Map<number, ShellPenetrationResult>();

  interface PendingShellState {
    readonly shell: ShellPenetrationAssigneeInput;
    readonly ownCc: string | null;
    readonly ownInv: SummarizedShellInventors;
    readonly pooledInv: SummarizedShellInventors;
    readonly pooledUsedCrossCountry: boolean;
    inferredCountry: string | null;
    secondaryCountry: string | null;
    method: ShellPenetrationMethod | null;
    resolvedByFullR1: boolean;
    operatingId: number | null;
    readonly coIds: Set<number>;
  }

  const states = new Map<number, PendingShellState>();

  // Pass 1：同实体壳行池化 + 第一级（同族/共申企业）+ 第二级（R1 双指标多数 + R3 本土零外籍 + R5 名称显式国别互证）
  for (const shell of shells) {
    const ownCc = normalizeIso2CountryCode(shell.resolvedCountry);
    const ownInv = summarizeSingleShellInventors(shell);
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

    const pooledMembers: ShellPenetrationAssigneeInput[] = [shell];
    let pooledUsedCrossCountry = false;

    for (const sib of siblings) {
      if (sib.id === shell.id) continue;
      const sibCc = normalizeIso2CountryCode(sib.resolvedCountry);
      const sameJurisdiction = Boolean(ownCc && sibCc && ownCc === sibCc);
      if (!sameJurisdiction && !allowCrossCountryPooling) continue;
      if (!sameJurisdiction) pooledUsedCrossCountry = true;
      pooledMembers.push(sib);
    }

    const pooledInv =
      pooledMembers.length > 1 ? summarizePooledShellInventors(pooledMembers) : ownInv;

    let inferredCountry: string | null = null;
    let secondaryCountry: string | null = null;
    let method: ShellPenetrationMethod | null = null;
    let resolvedByFullR1 = false;
    let operatingId: number | null = null;
    const coIds = new Set<number>();

    // 用于第一级 R2 弱同伴防覆盖守卫的壳侧强多数参考：优先壳自身，若自身 < 3 则允许用同国池化分布
    const guardRefInv =
      ownInv.total >= 3 ? ownInv : !pooledUsedCrossCountry && pooledInv.total >= 3 ? pooledInv : ownInv;

    // 第一级：同族或联合申请下的同商号非壳制造企业反查（带防壳传染与 R2 弱同伴覆盖守卫）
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

      const peerInv = summarizeSingleShellInventors(peer);

      // R2 第一级弱同伴防覆盖守卫 + 原防错判守卫 1：
      // 若壳自身（或同国同实体池化）有 >= 3 同族去重发明人且在国家 C != peerCc 占 >= 60%：
      //  - 若同伴与壳同国且同伴自身同样外向集中 → 拒信同国名义壳变体；
      //  - 除非该 corporate 同伴在 peerCc 拥有严格多于壳在 C 的本国发明人证据，否则不允许弱同伴覆盖（杜绝 PA-0089/0090 被弱 SE 分片拉偏）。
      if (
        guardRefInv.total >= 3 &&
        guardRefInv.ranked[0] &&
        guardRefInv.ranked[0].country !== peerCc &&
        guardRefInv.ranked[0].count * 5 >= guardRefInv.total * 3
      ) {
        if (
          ownCc &&
          peerCc === ownCc &&
          hasForeignInventorConcentration(peerCc, peer.inventorCountries)
        ) {
          continue;
        }
        const peerDomesticCount = peerInv.byCountry.get(peerCc) ?? 0;
        if (peerDomesticCount <= guardRefInv.ranked[0].count) {
          continue;
        }
      }

      // 防错判守卫 2：壳自身全部发明人（含单发明人）均指向 C（同伴国别在壳内为 0 人次），且同伴自身发明人也 >= 60% 指向 C → 同伴本身系名义壳
      if (
        ownInv.total >= 1 &&
        ownInv.ranked.length === 1 &&
        ownInv.ranked[0]!.country !== peerCc
      ) {
        const dominantOwnC = ownInv.ranked[0]!.country;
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
        if (!secondaryCountry) {
          secondaryCountry = findSecondaryOperatingCountry(inferredCountry, pooledInv, ownCc);
        }
      }
    }

    // 第二级 A（R1 + R2）：同族去重人次 >= 3 且双指标（人次占比与同族分数权重）>= 60%，多国分流时要求 >= 2 去重自然人，且严禁严格离岸地自穿
    if (!inferredCountry) {
      const invEval = evaluateInventorCountryRule(pooledInv, ownCc);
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
          resolvedByFullR1 = true;
        }
      }
    }

    const homeCountryConflict = ownCc !== null && hasHomeCountryConflict(shell, ownCc);

    // 第二级 B（R3）：非严格离岸国「100% 本国零外籍发明人」本土确认
    // （排除法定后缀/名地错配壳；无 CH 控股特例的制造买方国 >= 2 人次确认，有同国同区分度词干企业或工商主档佐证时含 CH/IE >= 1 人次确认）
    if (
      !inferredCountry &&
      ownCc !== null &&
      !SHELL_JURISDICTIONS_STRICT.has(ownCc) &&
      !homeCountryConflict &&
      pooledInv.total >= 1 &&
      pooledInv.ranked.length === 1 &&
      pooledInv.ranked[0]!.country === ownCc &&
      (ownInv.total === 0 || (ownInv.ranked.length === 1 && ownInv.ranked[0]!.country === ownCc))
    ) {
      const domesticCount = pooledInv.byCountry.get(ownCc) ?? 0;
      const hasDomesticCorpOrRegistryPeer =
        hasDistinctiveStem &&
        ((byStemCorp.get(shell.groupBrandStem) ?? []).some(
          (corp) => normalizeIso2CountryCode(corp.resolvedCountry) === ownCc,
        ) ||
          findRegistryHit(ownCc, shell.groupBrandStem) !== null);

      const domesticBuyerDirectOk =
        TARGET_BUYER_COUNTRIES.has(ownCc) && ownCc !== 'CH' && domesticCount >= 2;
      const domesticPeerCorroboratedOk = hasDomesticCorpOrRegistryPeer && domesticCount >= 1;

      if (domesticBuyerDirectOk || domesticPeerCorroboratedOk) {
        inferredCountry = ownCc;
        secondaryCountry = null;
        method = 'inventor_country_majority';
      }
    }

    // 第二级 C（R5.1）：控股地/离岸地壳名称显式含另一目标买方国 + 100% 发明人位于该国（>= 1 人，0 矛盾）双信号互证
    if (
      !inferredCountry &&
      ownCc !== null &&
      (SHELL_JURISDICTIONS_STRICT.has(ownCc) || SHELL_JURISDICTIONS_HOLDING.has(ownCc))
    ) {
      const explicitTargetCc = detectNameExplicitTargetCountry(shell.nameNorm);
      if (
        explicitTargetCc &&
        explicitTargetCc !== ownCc &&
        TARGET_BUYER_COUNTRIES.has(explicitTargetCc) &&
        pooledInv.total >= 1 &&
        pooledInv.ranked.length === 1 &&
        pooledInv.ranked[0]!.country === explicitTargetCc &&
        (ownInv.total === 0 ||
          (ownInv.ranked.length === 1 && ownInv.ranked[0]!.country === explicitTargetCc))
      ) {
        inferredCountry = explicitTargetCc;
        secondaryCountry = null;
        method = 'inventor_country_majority';
      }
    }

    states.set(shell.id, {
      shell,
      ownCc,
      ownInv,
      pooledInv,
      pooledUsedCrossCountry,
      inferredCountry,
      secondaryCountry,
      method,
      resolvedByFullR1,
      operatingId,
      coIds,
    });
  }

  // Pass 2：未穿透壳尝试通过同族/共申的已由完整 R1 发明人多数穿透的同集团（同词干或精确首字母缩写）壳继承运营国；
  // B2 + R2：单发明人矛盾即拒；非严格离岸国且本国已有实质研发（>= 25% 或 >= 2 人）禁被外籍分片覆盖；严格离岸地禁自穿回离岸地；绝不写 operatingAssigneeDictId。
  const resolvedShellsByFamily = new Map<string, PendingShellState[]>();
  for (const peerState of states.values()) {
    if (!peerState.inferredCountry || !peerState.resolvedByFullR1) continue;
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
    const { shell, ownCc } = state;
    const shellAcronym = computeGroupBrandAcronym(shell.groupBrandStem);
    const candidatePeerCounts = new Map<number, { peerState: PendingShellState; sharedCount: number }>();

    const considerShellPeer = (peerState: PendingShellState, weight: number): void => {
      if (
        !peerState.inferredCountry ||
        !peerState.resolvedByFullR1 ||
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
      const domesticGuardActive =
        ownCc !== null &&
        !SHELL_JURISDICTIONS_STRICT.has(ownCc) &&
        hasSubstantiveDomesticRd(state.ownInv, ownCc);

      for (const chosen of linkedResolved) {
        const candCc = chosen.peerState.inferredCountry!;
        // R2：严格离岸地禁止自穿/互穿回离岸地
        if (
          ownCc !== null &&
          SHELL_JURISDICTIONS_STRICT.has(ownCc) &&
          SHELL_JURISDICTIONS_STRICT.has(candCc)
        ) {
          continue;
        }
        // R2：非严格离岸国本国已有实质研发（>= 25% 或 >= 2 人）时禁止继承外籍分片国别覆盖本国
        if (domesticGuardActive && candCc !== ownCc) {
          continue;
        }
        // B2 防矛盾守卫（对单发明人同样生效）：只要壳自身有发明人记录且目标国 0 人次，不给出结论
        const contradictedByOwnInventor =
          state.ownInv.total >= 1 && (state.ownInv.byCountry.get(candCc) ?? 0) === 0;
        if (contradictedByOwnInventor) {
          continue;
        }
        state.inferredCountry = candCc;
        state.method = 'inventor_country_majority';
        state.secondaryCountry =
          findSecondaryOperatingCountry(candCc, state.pooledInv, ownCc) ??
          (chosen.peerState.secondaryCountry && chosen.peerState.secondaryCountry !== candCc
            ? chosen.peerState.secondaryCountry
            : null);
        state.coIds.add(chosen.peerState.shell.id);
        break;
      }
    }
  }

  // Pass 2.5（R5.2）：非控股买方国（不含 LU/CH/NL/IE 等控股地）本土 IP 子公司，
  // 在无任何外籍国达到 >= 60% 穿透线且本国发明人同族分数占比 > 50%（>= 2 族）时回落确认本国。
  for (const state of states.values()) {
    if (state.inferredCountry) continue;
    const { shell, ownCc, pooledInv, ownInv, pooledUsedCrossCountry } = state;
    if (
      ownCc === null ||
      !TARGET_BUYER_COUNTRIES.has(ownCc) ||
      SHELL_JURISDICTIONS_STRICT.has(ownCc) ||
      SHELL_JURISDICTIONS_HOLDING.has(ownCc) ||
      hasHomeCountryConflict(shell, ownCc)
    ) {
      continue;
    }
    const effectiveFamilyCount =
      pooledInv.inventorFamilyCount ??
      (typeof shell.familyCount === 'number' ? shell.familyCount : null);
    if (effectiveFamilyCount === null || effectiveFamilyCount < 2) {
      continue;
    }
    if (pooledInv.totalFractionalWeight <= 0) continue;
    if (
      pooledInv.ranked.length >= 2 &&
      pooledInv.distinctInventors !== null &&
      pooledInv.distinctInventors < 2
    ) {
      continue;
    }
    if (pooledUsedCrossCountry && ownInv.total >= 1 && (ownInv.byCountry.get(ownCc) ?? 0) === 0) {
      continue;
    }
    const ownFrac = pooledInv.fractionalByCountry.get(ownCc) ?? 0;
    if (ownFrac > pooledInv.totalFractionalWeight * 0.5 + FRACTIONAL_EPSILON) {
      state.inferredCountry = ownCc;
      state.method = 'inventor_country_majority';
      state.secondaryCountry = findSecondaryOperatingCountry(ownCc, pooledInv, ownCc);
    }
  }

  // 第三步（§4.3）：仅在已由前两步确定运营国的前提下，用平台工商主档补齐注册管辖与城市（绝不凭无链接同名企业倒推运营国）
  for (const state of states.values()) {
    const { shell } = state;
    let matchedJurisdiction: string | null = null;
    let matchedName: string | null = null;
    let matchedCity: string | null = null;

    if (state.inferredCountry && registryCandidates.length > 0) {
      const regHit = findRegistryHit(state.inferredCountry, shell.groupBrandStem);
      if (regHit) {
        matchedJurisdiction = regHit.jurisdiction;
        matchedName = regHit.name;
        matchedCity = regHit.city;
      }
    }

    results.set(shell.id, {
      assigneeId: shell.id,
      inferredOperatingCountry: state.inferredCountry,
      secondaryOperatingCountry: state.inferredCountry ? state.secondaryCountry : null,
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
