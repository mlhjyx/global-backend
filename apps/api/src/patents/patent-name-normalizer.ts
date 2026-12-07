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

export const SHELL_JURISDICTIONS_STRICT = new Set<string>(['LU', 'LI', 'MC']);
export const SHELL_JURISDICTIONS_HOLDING = new Set<string>(['CH', 'NL', 'IE']);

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

// 即使带有 GmbH / Limited 等外壳也必属高校、国家级科研机构或法定公立机构的强词根
const STRONG_PUBLIC_INSTITUTE_RE =
  /(?:^|\s)(?:university|universitaet\w*|universite|universita|universidad|universidade|universiteit|uniwersytet|politecnico|polytechnique|technische\s+hochschule|fachhochschule|hochschule|fraunhofer|max\s+planck|helmholtz\w*|forschungszentrum|universitaetsklinikum|nhs|cnrs|commissariat\s+a\s+l\s+energie\s+atomique|inserm|inria|gemeente|waterschap|hoogheemraadschap|wetterskip|city\s+council|borough\s+council|county\s+council|ministry\s+of|ministere\s+de|ministerio\s+de|bundesanstalt|ayuntamiento\s+de|comune\s+di)(?:\s|$)|国立大学|公立大学/u;

// 高校科研院所与公立机构词根（§4.2 第 5 步）
const UNIVERSITY_INSTITUTE_RE =
  /(?:^|\s)(?:university|universitaet\w*|universite|universita|universidad|universidade|universiteit|uniwersytet|univ|college\s+of|imperial\s+college|university\s+college|kings\s+college|trinity\s+college|politecnico|polytechnic|polytechnique|technische\s+hochschule|fachhochschule|hochschule|fraunhofer|max\s+planck|helmholtz\w*|forschungszentrum|leibniz\s+institut|cnrs|centre\s+national\s+de\s+la\s+recherche\s+scientifique|commissariat\s+a\s+l\s+energie\s+atomique|cea|inria|inserm|consiglio\s+nazionale\s+delle\s+ricerche|cnr|tno|vtt|csic|consejo\s+superior\s+de\s+investigaciones\s+cientificas|eth\s+zuerich|eth\s+zurich|eidgenoessische\s+technische\s+hochschule|epfl|ecole\s+polytechnique|ecole\s+nationale|academy\s+of\s+sciences|akademie\s+der\s+wissenschaften|national\s+institute|national\s+laboratory|riken|aist|kaist|postech|universitaetsklinikum|klinikum|university\s+hospital|hopital\s+universitaire|centre\s+hospitalier|hopitaux\s+de|assistance\s+publique|azienda\s+ospedalier\w*|azienda\s+sanitaria|istituto\s+italiano\s+di\s+tecnologia|istituto\s+nazionale|istituto\s+superiore|irccs|stichting|gemeente|waterschap|hoogheemraadschap|wetterskip|city\s+council|borough\s+council|county\s+council|nhs|centro\s+de\s+investigacion\w*|centro\s+de\s+ingenieria\s+y\s+desarrollo|centro\s+nacional|instituto\s+nacional|instituto\s+mexicano|instituto\s+politecnico|regents\s+of|board\s+of\s+trustees|stiftung\s+fuer\s+wissenschaft|ministry\s+of|ministere\s+de|ministerio\s+de|secretary\s+of\s+(?:the\s+)?(?:army|navy|air\s+force|health|energy|defense)|bundesanstalt|physikalisch\s+technische\s+bundesanstalt)(?:\s|$)|国立大学|大学|大学院|学園|研究所|研究院|研究機構|独立行政法人|산학협력단|대학교|연구원|연구소/u;

// IP 控股壳公司名称特征（§4.3 第 1 条）
const SHELL_STRONG_KEYWORDS_RE =
  /(?:^|\s)(?:ip\s+holdings?|intellectual\s+property|patentverwertungs\w*|patente\b|patents?\s+holdings?|patent\s+(?:gmbh|ag|se|mbh|bv|b\s+v|sarl|s\s+a\s+r\s+l|ltd|llc|inc|corp)|licensing|royalty|beteiligungs\w*|verwaltungs\w*)(?:\s|$)/u;

const SHELL_SOFT_HOLDING_RE =
  /(?:^|\s)(?:holdings?|international|ip|patents?|participations|finanziaria|beheer)(?:\s|$)/u;

// 组织/企业/工业限定词：用于无显式后缀时区分企业/机构与纯自然人姓名
const ORGANIZATIONAL_LEXEME_RE =
  /(?:^|\s)(?:group|groupe|gruppe|gruppo|grupo|holdings?|industries|industrial|industrie|technologies|technology|technik|technisch\w*|systems|systeme|solutions|manufacturing|engineering|ingenieur\w*|maschinen\w*|machines?|macchine|maquinaria|werke?|fabrik\w*|factory|impianti|automation|robotics|electronics|elektronik|electric|elektro\w*|optics|optik|photonics|laser\w*|sensors?|instruments?|devices?|equipment|precision|bearings?|motors?|pumps?|valves?|hydraul\w*|pneumat\w*|packaging|verpackung\w*|plastics?|kunststoff\w*|polymers?|chemicals?|pharma\w*|therapeutics|biotech\w*|biosciences|diagnostics|medical|medizin\w*|automotive|fahrzeug\w*|aerospace|energy|solar|semiconductor\w*|halbleiter\w*|microelectronics|software|networks?|telecom\w*|materials?|metals?|steel|ceramics?|logistics|construction|ventures|partners|enterprises?|unternehm\w*|compagnie|compania|stiftung|foundation|trust|association|federation|consortium|laboratory|laboratories|labs|center|centre|centro|zentrum|institut|institute|council|hospital|clinic)(?:\s|$)|集团|企业|工业|科技|技术|机械|电气|电子|光学|医疗|制药|汽车|能源|材料|株式会社|공사|공단/u;

// 自然人称谓/遗产执行人特征
const NATURAL_PERSON_HONORIFIC_RE =
  /(?:^|[\s,.;(/])(?:mr|mrs|ms|miss|herr|frau|monsieur|madame|mme|mlle|dr\.?\s+med|prof\.?\s+dr|dipl\.?\s*-?\s*ing|heirs\s+of|estate\s+of|executor\s+of|administrat(?:or|rix)\s+of)\.?(?:[\s,.;)/]|$)/iu;

// 仅用于 group_brand_stem 剥离尾部地域词与控股词（绝不改变 name_norm）
const STEM_TRAILING_TOKENS = new Set<string>([
  'deutschland',
  'germany',
  'uk',
  'united',
  'kingdom',
  'europe',
  'european',
  'italia',
  'italy',
  'france',
  'espana',
  'spain',
  'nederland',
  'netherlands',
  'holland',
  'schweiz',
  'switzerland',
  'suisse',
  'oesterreich',
  'austria',
  'belgium',
  'belgique',
  'sverige',
  'sweden',
  'polska',
  'poland',
  'mexico',
  'usa',
  'america',
  'americas',
  'canada',
  'japan',
  'nippon',
  'nihon',
  'international',
  'global',
  'worldwide',
  'ip',
  'intellectual',
  'property',
  'patent',
  'patents',
  'patente',
  'patentverwertungs',
  'patentverwertungsgesellschaft',
  'licensing',
  'royalty',
  'holding',
  'holdings',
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
} {
  let current = cleaned;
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
 * 计算个人姓名的无序词集合标准键（忽略词序，兼容 `MUELLER HANS`、`Hans Müller`、`MÜLLER, Hans`）。
 * 含数字或连接符 `&` 的串返回 null。
 */
export function computePersonWordSetKey(
  rawText: string,
  mode: 'expanded' | 'ascii' = 'expanded',
): string | null {
  const withoutHonorific = rawText
    .normalize('NFKC')
    .replace(NATURAL_PERSON_HONORIFIC_RE, ' ');
  if (/[0-9&]/u.test(withoutHonorific)) return null;
  const folded =
    mode === 'ascii'
      ? cleanPunctuationToSpaces(foldAsciiSimple(withoutHonorific))
      : cleanPunctuationToSpaces(expandMultiLangChars(withoutHonorific));
  if (!folded) return null;
  const tokens = folded.split(' ').filter(Boolean);
  if (tokens.length === 0 || !tokens.every((t) => /^\p{L}+$/u.test(t))) {
    return null;
  }
  const uniqueSorted = [...new Set(tokens)].sort();
  return uniqueSorted.join(' ');
}

export interface AssigneeWordSetProbe {
  readonly candExp: string | null;
  readonly candAsc: string | null;
}

export interface InventorWordSetKeyEntry {
  readonly exp: string | null;
  readonly asc: string | null;
}

/**
 * 预计算申请人侧的无序词集合探针（纯函数，仅依赖 rawAssigneeName）：
 * 若名称含法定后缀、组织/高校词根、非 2～4 个纯字母词（含墨西哥/西班牙常见 4 词双姓人名）或含数字/&，直接返回 null（不可能命中任何发明人词集合）。
 */
export function prepareAssigneeWordSetProbe(
  rawAssigneeName: string,
): AssigneeWordSetProbe | null {
  const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(rawAssigneeName));
  const { hasLegalForm } = stripLegalForms(expandedCleaned);
  if (
    hasLegalForm ||
    ORGANIZATIONAL_LEXEME_RE.test(expandedCleaned) ||
    STRONG_PUBLIC_INSTITUTE_RE.test(expandedCleaned) ||
    UNIVERSITY_INSTITUTE_RE.test(expandedCleaned)
  ) {
    return null;
  }
  const assigneeWords = expandedCleaned.split(' ').filter(Boolean);
  if (
    assigneeWords.length < 2 ||
    assigneeWords.length > 4 ||
    !assigneeWords.every((w) => /^\p{L}+$/u.test(w))
  ) {
    return null;
  }
  const candExp = computePersonWordSetKey(rawAssigneeName, 'expanded');
  const candAsc = computePersonWordSetKey(rawAssigneeName, 'ascii');
  if (!candExp && !candAsc) return null;
  return { candExp, candAsc };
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
      keys = {
        exp: computePersonWordSetKey(inv, 'expanded'),
        asc: computePersonWordSetKey(inv, 'ascii'),
      };
      if (inventorKeyCache && inventorKeyCache.size < maxCacheSize) {
        inventorKeyCache.set(inv, keys);
      }
    }
    if (probe.candExp && keys.exp && probe.candExp === keys.exp) return true;
    if (probe.candAsc && keys.asc && probe.candAsc === keys.asc) return true;
  }
  return false;
}

/**
 * 必修 4 第 5 点：2～3 个纯字母词、无法定后缀、无组织/高校词根的名称，若词集合与本件或同族任一发明人词集合一致（忽略顺序），判为自然人。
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
  if (ORGANIZATIONAL_LEXEME_RE.test(foldedWhole) || UNIVERSITY_INSTITUTE_RE.test(foldedWhole)) {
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

export interface FullTableShellEvaluationInput {
  readonly nameNorm: string;
  readonly rawNameVariants?: ReadonlyArray<string>;
  readonly resolvedCountry: string;
  readonly entityKind: PatentEntityKind;
  readonly inventorCountries?: ReadonlyArray<InventorCountryCount>;
}

export interface FullTableShellEvaluationResult {
  readonly isShellCandidate: boolean;
  readonly entityKind: PatentEntityKind;
  readonly reason:
    | 'strong_keyword'
    | 'strict_jurisdiction_foreign_ratio'
    | 'holding_jurisdiction_soft_keyword_foreign_ratio'
    | null;
}

/**
 * 判定主体是否命中 §4.3 强壳名称关键词（基于全表确定性的 name_norm 与 raw_name_variants，
 * 覆盖剥离法定后缀后仍需保留识别的 `patent (gmbh|ag|...)` 形态，且与文件顺序、字典缓存大小无关）。
 */
export function hasStrongShellKeyword(
  nameNorm: string,
  rawNameVariants?: ReadonlyArray<string>,
): boolean {
  if (SHELL_STRONG_KEYWORDS_RE.test(nameNorm)) {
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
    if (SHELL_STRONG_KEYWORDS_RE.test(expandedCleaned)) {
      return true;
    }
  }
  return false;
}

/**
 * §4.3 控股壳全表确定性判定（可升可降，单一真源）：
 *  - natural_person / university_institute 绝不判为壳；
 *  - 分支 1（强名称关键词）：任一国家命中 SHELL_STRONG_KEYWORDS_RE → ip_holding_shell；
 *  - 分支 2（严格离岸管辖地 LU/LI/MC）：全表发明人总人次 >= 2 且外籍占比 >= 60% → ip_holding_shell；
 *  - 分支 3（常见控股地 CH/NL/IE）：name_norm 含软控股词且全表发明人总人次 >= 2 且外籍占比 >= 60% → ip_holding_shell；
 *  - 其余一律为 corporate（is_shell_candidate = false）。
 */
export function evaluateFullTableShellStatus(
  input: FullTableShellEvaluationInput,
): FullTableShellEvaluationResult {
  if (
    input.entityKind === 'natural_person' ||
    input.entityKind === 'university_institute'
  ) {
    return {
      isShellCandidate: false,
      entityKind: input.entityKind,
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
  const { stripped: nameNormRaw, legalFormCode, hasLegalForm } = stripLegalForms(expandedCleaned);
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
    STRONG_PUBLIC_INSTITUTE_RE.test(expandedCleaned) ||
    STRONG_PUBLIC_INSTITUTE_RE.test(nameNorm) ||
    aliasNorms.some((a) => STRONG_PUBLIC_INSTITUTE_RE.test(a)) ||
    (!hasCommercialLegalForm &&
      (UNIVERSITY_INSTITUTE_RE.test(expandedCleaned) ||
        UNIVERSITY_INSTITUTE_RE.test(nameNorm) ||
        aliasNorms.some((a) => UNIVERSITY_INSTITUTE_RE.test(a))));

  const bareWordTokens = expandedCleaned.split(' ').filter(Boolean);
  const isTwoToFourWordBareName =
    bareWordTokens.length >= 2 &&
    bareWordTokens.length <= 4 &&
    bareWordTokens.every((w) => /^\p{L}+$/u.test(w));

  const matchedInventorWordSet =
    isTwoToFourWordBareName &&
    matchesAnyInventorWordSet(primaryRaw, options.inventorNames);

  const isNaturalPerson =
    !isUniversityOrInstitute &&
    !hasLegalForm &&
    !ORGANIZATIONAL_LEXEME_RE.test(expandedCleaned) &&
    Boolean(
      options.isSelfAssigned ||
        options.matchesPublicationInventor ||
        matchedInventorWordSet ||
        NATURAL_PERSON_HONORIFIC_RE.test(primaryRaw) ||
        isCommaInvertedPersonName(primaryRaw, hasLegalForm),
    );

  const isShellCandidate =
    !isNaturalPerson &&
    !isUniversityOrInstitute &&
    (SHELL_STRONG_KEYWORDS_RE.test(expandedCleaned) ||
      (SHELL_JURISDICTIONS_STRICT.has(resolvedCountry) &&
        hasForeignInventorConcentration(resolvedCountry, options.inventorCountries)) ||
      (SHELL_JURISDICTIONS_HOLDING.has(resolvedCountry) &&
        SHELL_SOFT_HOLDING_RE.test(expandedCleaned) &&
        hasForeignInventorConcentration(resolvedCountry, options.inventorCountries)));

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
    .replace(NATURAL_PERSON_HONORIFIC_RE, ' ')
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

/**
 * §4.3 IP 控股壳公司三步无住址穿透：
 *  第一步：同族或共申优先权非壳制造实体反查（同 group_brand_stem + 目标买方国）；
 *  第二步：匿名发明人国家频次聚合（单一目标买方国占比 >= 60% 且 >= 3 人次，或两国各 >= 25%）；
 *  第三步：结合平台工商表候选补齐注册城市（法人登记城市，非自然人住址）。
 */
export function resolveShellPenetrations(
  assignees: ReadonlyArray<ShellPenetrationAssigneeInput>,
  registryCandidates: ReadonlyArray<RegistryEntityCandidate> = [],
): Map<number, ShellPenetrationResult> {
  const byStem = new Map<string, ShellPenetrationAssigneeInput[]>();
  for (const a of assignees) {
    if (a.entityKind === 'corporate' && TARGET_BUYER_COUNTRIES.has(a.resolvedCountry)) {
      const list = byStem.get(a.groupBrandStem) ?? [];
      list.push(a);
      byStem.set(a.groupBrandStem, list);
    }
  }

  const results = new Map<number, ShellPenetrationResult>();

  for (const shell of assignees) {
    if (shell.entityKind !== 'ip_holding_shell' && !shell.isShellCandidate) continue;

    let inferredCountry: string | null = null;
    let secondaryCountry: string | null = null;
    let method: ShellPenetrationMethod | null = null;
    let operatingId: number | null = null;
    const coIds = new Set<number>();

    // 第一步：同族或联合申请下的同商号非壳企业反查
    const stemPeers = byStem.get(shell.groupBrandStem) ?? [];
    const familyPeers: Array<{ peer: ShellPenetrationAssigneeInput; sharedCount: number }> = [];
    for (const peer of stemPeers) {
      if (peer.id === shell.id) continue;
      let shared = shell.coAssigneeIds.has(peer.id) ? 2 : 0;
      for (const fam of shell.familyIds) {
        if (fam && peer.familyIds.has(fam)) shared += 1;
      }
      if (shared > 0) {
        coIds.add(peer.id);
        familyPeers.push({ peer, sharedCount: shared });
      }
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
      operatingId = bestPeer.id;
      inferredCountry = bestPeer.resolvedCountry;
      method = 'family_co_assignee';
      if (familyPeers.length > 1 && familyPeers[1]!.peer.resolvedCountry !== inferredCountry) {
        secondaryCountry = familyPeers[1]!.peer.resolvedCountry;
      }
    }

    // 第二步：匿名发明人国家频次聚合（>= 60% 且 >= 3 人次；或两国各 >= 25% 且总人次 >= 3）
    if (!inferredCountry) {
      const buyerCounts = shell.inventorCountries
        .map((c) => ({
          country: c.country_code.trim().toUpperCase(),
          count: Math.max(0, Number(c.inventor_count || 0)),
        }))
        .filter((c) => TARGET_BUYER_COUNTRIES.has(c.country) && c.count > 0)
        .sort((a, b) => b.count - a.count || compareCodeUnit(a.country, b.country));

      const total = shell.inventorCountries.reduce(
        (acc, c) => acc + Math.max(0, Number(c.inventor_count || 0)),
        0,
      );

      if (buyerCounts.length > 0 && total >= 3) {
        const top1 = buyerCounts[0]!;
        const top2 = buyerCounts[1];
        if (top1.count >= 3 && top1.count * 5 >= total * 3) {
          inferredCountry = top1.country;
          method = 'inventor_country_majority';
        } else if (top2 && top1.count * 4 >= total && top2.count * 4 >= total) {
          inferredCountry = top1.country;
          secondaryCountry = top2.country;
          method = 'inventor_country_majority';
        }
      }
    }

    // 第三步：工商主档同商号制造法人匹配（补齐注册管辖与城市）
    let matchedJurisdiction: string | null = null;
    let matchedName: string | null = null;
    let matchedCity: string | null = null;
    const targetCountryForRegistry = inferredCountry;
    if (targetCountryForRegistry && registryCandidates.length > 0) {
      const regHit = registryCandidates.find((reg) => {
        if (reg.country.toUpperCase() !== targetCountryForRegistry) return false;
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
        if (!method) method = 'registry_entity_match';
      }
    }

    results.set(shell.id, {
      assigneeId: shell.id,
      inferredOperatingCountry: inferredCountry,
      secondaryOperatingCountry: secondaryCountry,
      shellPenetrationMethod: method,
      shellUnresolved: inferredCountry === null,
      operatingAssigneeDictId: operatingId,
      coAssigneeDictIds: [...coIds].sort((a, b) => a - b),
      matchedRegistryJurisdiction: matchedJurisdiction,
      matchedRegistryEntityName: matchedName,
      matchedRegistryCity: matchedCity,
    });
  }

  return results;
}
