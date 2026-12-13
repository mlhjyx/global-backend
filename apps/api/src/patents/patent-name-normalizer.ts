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

import {
  CJK_NON_PERSON_ENTITY_RE,
  UNAMBIGUOUS_GIVEN_NAMES,
  WIKIDATA_SECONDARY_GIVEN_NAMES,
} from './patent-given-names';
import { matchesHanziAssigneeToRomanizedInventor } from './patent-cjk-readings';
import {
  CJK_LEGAL_PREFIX_LIST,
  CJK_LEGAL_SUFFIX_LIST,
  ELF_COMMERCIAL_LEGAL_CODES,
  ELF_NONPROFIT_PUBLIC_LEGAL_CODES,
  LEGAL_PREFIX_MAP,
  LEGAL_SUFFIX_MAP,
  MAX_LEGAL_PREFIX_TOKENS,
  MAX_LEGAL_SUFFIX_TOKENS,
} from './patent-legal-forms-elf';
import { isKnownRorNonCompanyName } from './patent-ror-index';

export type PatentEntityKind =
  | 'corporate'
  | 'ip_holding_shell'
  | 'university_institute'
  | 'natural_person';

export type NaturalPersonSource = 'inventor_match' | 'self_assigned' | 'name_only';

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
  readonly naturalPersonSource: NaturalPersonSource | null;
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
  /** 可选：同族共同申请企业所在国别（用于 CH/NL/IE 零本土全邻国发明人壳的独立信号佐证） */
  readonly familyCoAssigneeCountries?: ReadonlySet<string> | ReadonlyArray<string>;
  /** 可选：该申请人行的累计公开专利数（用于高产量保护：>= 30 且无发明人比对/自报证据时不做 name_only 自然人改判） */
  readonly totalPubCount?: number | null;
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
  /^(?:英屬開曼群島|英屬維京群島|英屬百慕達|開曼群島|列支敦斯登|沙烏地阿拉伯|澳大利亞|紐西蘭|新加坡|荷蘭|瑞士|南韓|韓國|義大利|意大利|加拿大|瑞典|芬蘭|丹麥|比利時|奧地利|西班牙|盧森堡|愛爾蘭|香港|開曼|薩摩亞|以色列|挪威|波蘭|墨西哥|大陸|巴貝多|巴哈馬|賽普勒斯|馬爾他|捷克|匈牙利|葡萄牙|希臘|俄羅斯|巴西|印度|馬來西亞|泰國|土耳其|南非|模里西斯|阿聯|冰島|日|美|德|法|英|荷|韓|義|加|澳|奧|瑞)商\s*/u;

// 邮件收件前缀（c/o / care of），必须在去标点前基于原始写法剥离，避免误伤人名或公司缩写 `C O`
const CARE_OF_PREFIX_RE = /^\s*(?:c\s*\/\s*o|care\s+of)\s+/iu;

// 德语/英语登记法域尾注（如 `n. d. Ges. d. Staates Delaware`、`a corporation of the state of ...`）
const LEGAL_ORIGIN_TAIL_RE =
  /\s+(?:n\s+d\s+ges\s+d\s+staates|nach\s+den\s+gesetzen\s+des\s+(?:staates|landes|bundesstaates)|eingetragen\s+nach\s+dem\s+recht|a\s+(?:corporation|company|limited\s+liability\s+company|partnership)\s+(?:of|organized\s+under\s+the\s+laws\s+of))\s+.+$/u;

// 美国商号别称尾注（`DBA ...` / `d/b/a ...` / `doing business as ...` / `trading as ...`）
const DBA_TAIL_RE = /\s+(?:d\s+b\s+a|dba|doing\s+business\s+as|trading\s+as)\s+(.+)$/u;

// 美国 Series LLC / Series LP 系列尾缀（如 `SYLABS IP HOLDINGS LLC SERIES F`）
const SERIES_LLC_TAIL_RE =
  /\b(llc|l\s+l\s+c|limited\s+liability\s+company|lp|l\s+p|limited\s+partnership)\s+series\s+[a-z0-9]{1,8}$/u;

// 商业法人法定后缀之后附带的 ISO-2 国家码尾缀（如 `Doco International B.V. NL`、`... GmbH & Co. KG DE`）
const TRAILING_COUNTRY_AFTER_LEGAL_RE =
  /\b(gmbh|mbh|ag|kgaa|kg|ohg|se|b\s+v|bv|n\s+v|nv|s\s+a\s+r\s+l|sarl|s\s+a\s+s|sas|s\s+p\s+a|spa|s\s+r\s+l|srl|s\s+a|sa|s\s+l|sl|s\s+l\s+u|slu|ltd|limited|inc|incorporated|corp|corporation|llc|l\s+l\s+c|plc|ab|oy|oyj|aps|sagl|dac|clg|ulc|sp\s+z\s+o\s+o|d\s+o\s+o|doo)\s+(?:nl|de|ch|us|uk|gb|fr|it|es|be|at|se|lu|ie|ca|jp|au|sg|kr|cn|tw|pl|mx|dk|no|fi|cz|sk|hu|pt|il|br|in|rs|hr|si)$/u;

// 意大利人合公司法定结构（Codice Civile art. 2314：`... S.A.S. DI <合伙人> & C.` / `... S.N.C. DI <合伙人>`）
const ITALIAN_PARTNERSHIP_DI_TAIL_RE =
  /\b(s\s+a\s+s|sas|s\s+n\s+c|snc|s\s+a\s+p\s+a|sapa)\s+di\s+.+$/u;

// 法国法定公司全称后附带的企业宗旨条款（如 `L'Air Liquide, Société Anonyme pour l'étude et l'exploitation...`）
const FRENCH_PURPOSE_POUR_TAIL_RE =
  /\b(societe\s+anonyme|societe\s+par\s+actions\s+simplifiee|societe\s+a\s+responsabilite\s+limitee)\s+pour\s+.+$/u;

// 德语/欧陆复合两合公司结构（含正序 `GmbH & Co. KG` / `SE + Co. KG` / `SE and Co. KG` / `Ltd. & Co. KG`
// 与专利局著录倒序 `& Co. KG GmbH` / `KG, GmbH & Co.`，由 matchCompoundPartnershipLegalSuffix 统一解析）
const COMPOUND_PARTNERSHIP_TAIL_SRC =
  '(?:kgaa|kommanditgesellschaft\\s+auf\\s+aktien|kg|kommanditgesellschaft|ohg|o\\s+h\\s+g|offene\\s+handelsgesellschaft)';
const COMPOUND_NONPROFIT_GP_SRC =
  '(?:ggmbh|(?:gemeinnuetzige|gemeinnutzige|gem|g)\\s+(?:gmbh|g\\s+m\\s+b\\s+h|ges\\s+m\\s+b\\s+h|ges\\s+mit\\s+beschra(?:e)?nkter\\s+haftung|gesellschaft\\s+mit\\s+beschra(?:e)?nkter\\s+haftung)|gug(?:\\s+haftungsbeschra(?:e)?nkt)?|(?:gemeinnuetzige|gemeinnutzige)\\s+(?:ug(?:\\s+haftungsbeschra(?:e)?nkt)?|unternehmergesellschaft(?:\\s+haftungsbeschra(?:e)?nkt)?))';
const COMPOUND_COMMERCIAL_GP_GMBH_SRC =
  '(?:gmbh|g\\s+m\\s+b\\s+h|ges\\s+m\\s+b\\s+h|ges\\s+mit\\s+beschra(?:e)?nkter\\s+haftung|gesellschaft\\s+mit\\s+beschra(?:e)?nkter\\s+haftung|mbh|ug(?:\\s+haftungsbeschra(?:e)?nkt)?|unternehmergesellschaft(?:\\s+haftungsbeschra(?:e)?nkt)?)';
const COMPOUND_COMMERCIAL_GP_AG_SRC = '(?:ag|aktiengesellschaft)';
const COMPOUND_COMMERCIAL_GP_SE_SRC = '(?:se|societas\\s+europa(?:e)?a)';
const COMPOUND_COMMERCIAL_GP_FOREIGN_SRC = '(?:ltd|limited|plc|bv|b\\s+v|sarl|s\\s+a\\s+r\\s+l)';
const COMPOUND_COMMERCIAL_GP_SRC = `(?:${COMPOUND_COMMERCIAL_GP_GMBH_SRC}|${COMPOUND_COMMERCIAL_GP_AG_SRC}|${COMPOUND_COMMERCIAL_GP_SE_SRC}|${COMPOUND_COMMERCIAL_GP_FOREIGN_SRC})`;

// 商业法人法定后缀之后附带的内部知识产权/专利部门尾缀（如 `EMS CHEMIE AG INTELLECTUAL PROPERTY MAN`）
const TRAILING_IP_DEPARTMENT_AFTER_LEGAL_RE =
  /\b((?:gmbh|ag|se|ug)\s*(?:(?:&|und|u|and)\s+|\s+)co\s+(?:kgaa|kg|ohg)|(?:(?:&|und|u|and)\s+)?co\s+(?:kgaa|kg|ohg)\s+(?:gmbh|ag|se|ug|mbh)|gmbh|ag|kgaa|se|ltd|limited|inc|incorporated|corp|corporation|llc|plc|b\s*v|bv|n\s*v|nv|s\s*a\s*s|sas|s\s*a\s*r\s*l|sarl|s\s*p\s*a|spa|s\s*r\s*l|srl|s\s*a|sa|ab|oy|oyj|k\s*k|kk)\s+(?:intellectual\s+property(?:\s+(?:man(?:agement)?|dept|department|rights?|division|group|office|services?))?|ip\s+(?:dept|department|division|management|office)|patents?\s+(?:dept|department|division|office|management)|patentabteilung|gewerblicher\s+rechtsschutz)$/u;

const HAS_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

// M1：法国法域专属前缀（仅在 FR/BE/LU/MC/CH 剥离，避免误伤 US 自然人 `Earl Smith` 或 US 企业 `Selas Heat Tech`）
const FRENCH_LEGAL_PREFIXES = new Set<string>([
  'earl',
  'gaec',
  'sas',
  'sasu',
  'sarl',
  'eurl',
  'selarl',
  'selas',
  'selasu',
  'selafa',
]);
const FRENCH_LEGAL_PREFIX_COUNTRIES = new Set<string>(['FR', 'BE', 'LU', 'MC', 'CH']);

// S4：多轮剥后缀在首轮之后仅允许剥除 `&`/`co`/`company` 结构的复合后缀，避免误把 `Allure Medical Spa PLLC` 的 `spa` 当 S.p.A. 剥掉
const SECOND_PASS_CO_SUFFIXES = new Set<string>([
  'co',
  'company',
  '& co',
  'and co',
  'und co',
  '& cie',
]);

// 法语前缀 SAS 的防误伤词（避免把 `SAS Institute`、`SAS Group` 剥成 `institute` / `group`）
const SAS_PREFIX_BLOCK_NEXT_TOKENS = new Set<string>([
  'institute',
  'software',
  'airline',
  'airlines',
  'group',
  'holding',
  'holdings',
]);

// 长法定词 1 编辑距离拼写容错（仅针对 >= 11 字母无英语近邻词的法定全称与 limited 常见误拼）
const FUZZY_LONG_LEGAL_WORDS: ReadonlyArray<readonly [string, string]> = [
  ['corporation', 'corp.'],
  ['incorporated', 'inc.'],
  ['aktiengesellschaft', 'ag'],
  ['kommanditgesellschaft', 'kg'],
];

const LIMITED_COMMON_TYPOS = new Set<string>([
  'limiited',
  'limted',
  'limtied',
  'limietd',
  'limitted',
  'lmited',
  'lmitied',
  'limied',
]);

const COMMERCIAL_LEGAL_CODES: ReadonlySet<string> = ELF_COMMERCIAL_LEGAL_CODES;
const NONPROFIT_PUBLIC_LEGAL_CODES: ReadonlySet<string> = ELF_NONPROFIT_PUBLIC_LEGAL_CODES;

// 高校科研院所与公立机构词根（§4.2 第 5 步，严格要求学术/公共机构限定，且存在任何商业法人后缀时一律不判院所）
const UNIVERSITY_INSTITUTE_RE =
  /(?:^|\s)(?:ue?niversit\w*|universidad\w*|uniwersytet\w*|univerzit\w*|egyetem\w*|yliopisto\w*|\w*korkeakoul\w*|hoegskol\w*|hogskol\w*|hoeyskol\w*|hoejskol\w*|univ|graduate\s+school|medical\s+school|school\s+of\s+(?:medicine|engineering|science|sciences|technology|pharmacy|dentistry|public\s+health|mines|optics|physics|chemistry)|(?:county|city|unified|independent|public|regional|municipal|central|metro\w*|community)?\s*school\s+distr(?:ict)?|board\s+of\s+education|public\s+schools?|(?:faculty|fakultaet|faculte|facultad|facolta)\s+(?:of|fuer|de|di)|rektoerluegue|rektorlugu|rektoraat|rectorado|reitoria|politecnico\s+(?:di|de|nacional)|ecole\s+polytechnique|polytechnic\s+(?:university|institute|inst|school|college)|politechnika\w*|technische\s+hochschul\w*|fachhochschul\w*|hochschul\w*|(?:imperial|university|kings|trinity|boston|dartmouth|baylor|medical)\s+college|college\s+of\s+(?:medicine|engineering|science|sciences|technology|pharmacy|dentistry|agriculture|arts|london)|(?:national|natl|federal|state|royal|public|scientific|research|technology|technological|technical|medical|cancer|clinical|agricultural|forestry|meteorological|geological|nuclear|atomic|aerospace|marine|oceanographic|politecnico|polytechnic|fraunhofer|max\s+planck|leibniz|helmholtz|forschungs|wetenschappelijk|onderzoeks|vlaams|nederlands|deutsches|schweizerisches|franzoesisches|kaiser|bayerisches)\s+institu(?:t(?:e|es|s|o|os|et|t|en)?|ut(?:ti)?)|research\s+[\p{L}-]+\s+institute|(?:institu(?:t(?:e|es|o|et|t)?|ut(?:ti)?)|istitut[oi]|instytut\w*)\s+(?:of|for|fuer|fur|de|des|du|d|di|voor|national\w*|nacional\w*|nazionale|federale?|royal|superiore|superieur|public|scientifique|central|italiano|mexicano|politecnico|technologii|badawczy|naukowy|fizyki|chemii|biologii|medycyny|elektroniki|informatyki|metalurgii|mechaniki|wysokich|botaniki|transportu)|\w*forschungsinstitut\w*|(?:nat|national|natl|res|research|scient|scientific|med|medical|tech|technol|deutsches)\s+inst|inst\s+(?:of|for|fuer|fur|de|des|du|di|der|nat|national|res|research|scient|tech|technol)|(?:centre|center|centro|zentrum)\s+(?:scient\w*|de\s+recherche\w*|for\s+research|of\s+research|national\w*|nacional\w*|nazionale|natl|hospitalier\w*|d\s+etude\w*|technique\s+(?:des|de|du|d)|tecnologico|di\s+ricerca|de\s+investigacion\w*|de\s+pesquisa|de\s+desarrollo|de\s+ingenieria|voor\s+onderzoek|f(?:ue|u)r\s+(?:forschung|angewandte))|(?:national|scientific|scientifique|energy|forschungs|onderzoeks|ricerca|investigacion)\s+research\s+(?:centre|center|centro|zentrum)|research\s+(?:centre|center)\s+(?:of|for)|(?:scientific|scientifique|research|forschungs|onderzoeks|ricerca|investigacion)\s+(?:council|foundation|academy|society|organisation|organization|agency|board|trust)|fraunhofer|max\s+planck|helmholtz\w*|forschungszentrum|cnrs|commissariat\s+a\s+l\s+energie\s+atomique|inria|inserm|inrae|consiglio\s+nazionale\s+delle\s+ricerche|csic|consejo\s+superior\s+de\s+investigaciones\s+cientificas|consejo\s+nacional|eth\s+zue?rich|eidgenoessische\s+technische\s+hochschule|epfl|ecole\s+(?:nationale|normale|centrale|des\s+mines|des\s+ponts|superieure|d\s+ingenieurs|pratique|federale)|academy\s+of\s+(?:sciences?|medicine|engineering|technology|agricultural|military)|academia\s+(?:sinica|de\s+ciencias|nacional)|academie\s+des\s+sciences|akademie\s+der\s+wissenschaften|akademi\p{L}*\s+(?:nauk|gorniczo|morska|medyczna)|(?:chinese|russian|polish|hungarian|czech|slovak|bulgarian|austrian|swedish|national|royal)\s+academy|(?:national|federal|state|government|public)\s+laborator\w*|laboratoire\s+(?:national|federal|central|public|de\s+recherche)|riken|aist|kaist|postech|csiro|universitaetsklinikum|universitaetsmedizin|(?:university|teaching|children(?:\s+s)?|general|memorial|national|methodist|presbyterian|baptist|mount\s+sinai)\s+hospital|hospital\s+(?:of|for|universit\w*|clinico|central|general|infantil)|hopital\s+universitaire|hopitaux\s+de|assistance\s+publique|(?:chu|chru)\s+(?:de|du|des|d)|azienda\s+ospedalier\w*|azienda\s+sanitaria|stichting|fundacion\s+del\s+sector\s+publico|(?:research|science|scientific|medical|health|cancer|university|alumni|industry|patent|national|charit\w*|philanthrop\w*|memorial|education\w*|hospital|clinic\w*|nonprofit|non\s+profit)\s+(?:res(?:earch)?\s+)?foundation|foundation\s+(?:for|of)\s+(?:research|science|medical|health|the\s+university|\p{L}+\s+(?:national\s+)?univ(?:ersit\w*)?)|stiftung\s+f(?:ue|u)r\s+(?:wissenschaft|forschung|medizin)|gemeente|waterschap|hoogheemraadschap|wetterskip|city\s+council|borough\s+council|county\s+council|nhs|regents\s+of|board\s+of\s+(?:trustees|regents|supervisors|governors)|trustees\s+of|curators\s+of|chancellor\s+masters\s+and\s+scholars|president\s+and\s+fellows\s+of|rector\s+and\s+visitors\s+of|governors\s+of\s+the\s+university|ministry\s+of|ministere\s+de|ministerio\s+de|ministerium\s+f(?:ue|u)r|department\s+of\s+(?:health|energy|defense|agriculture|commerce|veterans|interior|transportation)|secretary\s+of\s+(?:the\s+)?(?:army|navy|air\s+force|health|energy|defense|commerce|agriculture|interior|transportation|homeland\s+security|state|treasury|labor|education|housing|veterans)|(?:us|u\s+s)\s+gov(?:t|ernment)?|united\s+states\s+government|national\s+aeronautics\s+and\s+space\s+administration|european\s+space\s+agency|as\s+represent(?:ed|ing)\s+by\s+(?:the\s+)?(?:secretary|administrator|director|minister|commissioner|department|head|chief|president)|(?:government|gov(?:t)?)\s+of\s+(?:the\s+|th\s+)?(?:united\s+states|canada|india|japan|australia|israel|singapore|korea|china|france|germany|italy|spain|switzerland|sweden|uk|united\s+kingdom)|bundesanstalt|physikalisch\s+technische\s+bundesanstalt|ayuntamiento\s+de|comune\s+di|daigaku|daigakuin|kenkyusho|kenkyujo|kenkyu\s+sho|kenkyu\s+jo|kenkyuin|kenkyu\s+kiko|gakuen|gakuin|daehak\w*|daehakgyo|yeonguwon|yeonguso|daxue|yanjiusuo|yanjiuyuan|университет\p{L}*|институт\p{L}*|академи\p{L}*|политехн\p{L}*|лаборатори\p{L}*|министерств\p{L}*|госпитал\p{L}*|больниц\p{L}*|юниверсити|фгбу|фгбоу|фгаоу|يونيفيرسيت[يى]|يونيفرسيت[يى]|إنستيتيوت|انستيتيوت|إنستيتوت|جامعة|معهد|أكاديمية|اكاديمية|مستشفى|وزارة)(?:\s|$)|^inst\s+\p{L}{3,}|国立大学|國立大學|公立大学|公立大學|私立大学|私立大學|大学|大學|大学院|大學院|大学校|大學校|学校法人|學校法人|学園|學園|高等専門学校|研究所|研究院|研究中心|研究機構|研究机构|研究開発法人|研究开发法人|独立行政法人|科学技術振興機構|産業技術総合研究所|理化学研究所|科学院|科學院|工程院|ユニバーシティ|インスティテュート|インスティチュート|アカデミー|ホスピタル|산학협력단|대학교|대학|연구원|연구소|과학기술원|과학원|대학병원|유니버시티|유니베르시타트|유니베르시테|유니베르시타|유니버시타스|인스티튜트|인스티투트|인스티튜드|폴리테크닉|폴리테크니코/u;

// 公共/非营利科研倡议联盟与独立公益基金会句式（S3：英语尾词 `foundation` 要求前置 >= 2 词，单个词 + Foundation 需 ROR 命中或非营利限定词）
const STANDALONE_NONPROFIT_FOUNDATION_RE =
  /(?:\S+\s+\S+\s+foundation$|(?:^|\s)(?:fondation|fundacion|fondazione|stiftung)\s+\p{L}{3,})/u;
const COMMERCIAL_FOUNDATION_GUARD_RE =
  /(?:^|\s)(?:drilling|piling|concrete|construction|building|builders?|contractors?|medicine|cosmetics?|makeup|beauty|systems?|technologies|technology|solutions?|industries|industrial|engineering|materials?|products?|services?|repair|wall|walls|floor|flooring|home|waterproofing|structural|geotechnical|geo|deep|pier|pile|underpinning|lifting|leveling|software|gaming|studios?|apparel|clothing|fashion|foods?|farms?|capital|ventures?|partners?|holdings?)(?:\s|$)/u;
const NONPROFIT_RESEARCH_INITIATIVE_ORG_RE =
  /^organization\s+of\s+.+\s+(?:initiatives?|research|medicine|sciences?|engineering)$/u;

// 学术机构核心长词拼写容错（解决专利局著录常见 1 编辑距离误拼，如 `Universtiy`、`Insitute`、`Univesity`）
const FUZZY_UNIV_HEADWORDS = [
  'university',
  'universitat',
  'universite',
  'universita',
  'universidad',
  'universidade',
  'uniwersytet',
  'polytechnic',
  'politecnico',
  'politechnika',
  'hochschule',
] as const;

const FUZZY_INST_HEADWORDS = [
  'institute',
  'institut',
  'instituto',
  'istituto',
  'instytut',
] as const;

const FUZZY_INST_CONTEXT_RE =
  /(?:^|\s)(?:of|for|fuer|fur|de|des|du|di|voor|research|biomedical|medical|science|sciences|scientific|technology|national|federal|state|public|cancer|clinical|health|biology|chemistry|physics|engineering|materials|energy|agriculture|forestry|nuclear|marine|space|aerospace|oncology|neuroscience|immunology|genetics)(?:\s|$)/u;

// IP 控股壳公司名称特征（§4.3 第 1 条 + 2026-12-08 R4 裁定 + 第三轮泛化：
//  - 强复合壳短语（ip holdings / intellectual property / patentverwertungs* / patent(s) holding(s) / licensing / royalty）全局匹配；
//  - 裸 `patent(s) <法定形式>` 与 `... patent(s) / ip` 尾部必须有前置商号词（`\S+\s+`），避免把商号本身叫 `Patent Co. d.o.o.` 的实体企业误判成壳；
//  - 补充中/日/韩/俄/阿文强壳关键词）
const SHELL_STRONG_KEYWORDS_RE =
  /(?:^|\s)(?:ip\s+holdings?|intellectual\s+property|patentverwertungs\w*|patents?\s+holdings?|patents?\s+(?:management|verwertung|licensing|assets|trust|administration|rights)|ip\s+(?:uk|us|usa|eu|europe|global|international|management|licensing|ventures|assets|rights|group|partners|services|solutions|trust|switzerland|netherlands|luxembourg|ireland)|holdings?\s+company|(?:ltd|limited)\s+(?:s\s*a\s*r\s*l|sarl)|licensing|royalty|royalties|интеллектуальн\p{L}*\s+собственност\p{L}*|лицензинг|роялти)(?:\s|$)|\S+\s+(?:patente\b|patents?\s+(?:gmbh|ag|se|mbh|bv|b\s+v|nv|n\s+v|sarl|s\s+a\s+r\s+l|sas|srl|spa|ab|oy|ltd|limited|clg|ulc|llc|inc|corp|co|company|pty|group|partners|ventures)|ip\s+(?:llc|l\s+l\s+c|ltd|limited|clg|ulc|inc|corp|co|company|gmbh|ag|se|bv|b\s+v|nv|n\s+v|sarl|s\s+a\s+r\s+l|sas|srl|spa|ab|oy|pty|development))(?:\s|$)|知识产权|知識產權|智财|智財|专利管理|專利管理|专利许可|專利許可|专利控股|專利控股|许可公司|許可公司|知的財産|インテレクチュアル\s*プロパティ|ライセンシング|ライセンス|ロイヤリティ|パテント|지식재산|지적재산|라이선싱|라이센싱|로열티|페이턴트|الملكية\s+الفكرية/u;

// 剥离法定后缀后的 name_norm 尾部强壳特征（`patents? / ip` 要求有前置商号词 `\S+\s+`，避免 `name_norm === 'patent'` 误判成壳）
const SHELL_STRONG_NORM_TAIL_RE = /(?:\S+\s+(?:patents?|ip)|(?:^|\s)holdings?\s+company)$/u;

const SHELL_SOFT_HOLDING_RE =
  /(?:^|\s)(?:holdings?|international|ip|patents?|participations|finanziaria|beheer|affiliates?|beteiligungs\w*|verwaltungs\w*|холдинг\p{L}*|интернэшнл|интернациональн\p{L}*|القابضة|إنترناشيونال|انترناشيونال)(?:\s|$)|控股|国际|國際|全球|ホールディングス?|インターナショナル|グローバル|홀딩스?|인터내셔널|글로벌/u;

// R4：法定后缀专属国与著录国错配分支专用的窄控股词表（严格按研究报告 §5.1 R4，仅允许 holding(s) / affiliate(s)，
// 不复用整张软控股词表，避免误伤摩洛哥等法语区 `... International SARL` 或美企 `... International B.V.`）
const SHELL_LEGAL_MISMATCH_HOLDING_RE = /(?:^|\s)(?:holdings?|affiliates?)(?:\s|$)|控股|ホールディングス?|홀딩스?/u;

// M4 跨境通勤劳动力市场（做法同英国皇家属地）：
//  - 英国皇家属地（IM/JE/GG）与英国本岛（GB）；
//  - 卢森堡（LU）与法比德边境通勤区（FR/BE/DE）；
//  - 瑞士（CH）与德法意奥列边境通勤区（DE/FR/IT/AT/LI）。
// 计算外籍发明人占比时，跨境通勤邻国发明人视作本土劳动力；名称带强壳词时仍走强壳词判壳与严格离岸穿透。
const CROSS_BORDER_DOMESTIC_LABOR_MARKETS: Readonly<Record<string, ReadonlySet<string>>> = {
  IM: new Set(['GB']),
  JE: new Set(['GB']),
  GG: new Set(['GB']),
  LU: new Set(['FR', 'BE', 'DE']),
  CH: new Set(['DE', 'FR', 'IT', 'AT', 'LI']),
};

// M4：CH/NL/IE 零本土分支的邻国集合（外籍发明人全部来自邻国时不触发，除非另有独立信号）
const HOLDING_JURISDICTION_NEIGHBORS: Readonly<Record<string, ReadonlySet<string>>> = {
  CH: new Set(['DE', 'FR', 'IT', 'AT', 'LI']),
  NL: new Set(['BE', 'DE']),
  IE: new Set(['GB']),
};

// R4：明确专属荷兰/比荷卢/卢森堡/瑞典等法域的商业后缀及其合法本土国集合；
// 若专利著录国落在本土国集合之外且带窄控股词（holdings / affiliates）及非本土国发明人，补充识别为壳公司（如 `Halliburton ... Holdings B.V.` 在 CA 著录）。
const LEGAL_FORM_HOLDING_HOME_COUNTRIES: Readonly<Record<string, ReadonlySet<string>>> = {
  'b.v.': new Set(['NL', 'BE']),
  'n.v.': new Set(['NL', 'BE', 'CW', 'AW', 'SR']),
  's.a r.l.': new Set(['LU', 'FR', 'CH', 'MC', 'BE']),
  's.a.r.l.': new Set(['LU', 'FR', 'CH', 'MC', 'BE']),
  ab: new Set(['SE', 'FI']),
  'ab (publ)': new Set(['SE', 'FI']),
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
// （移除单独 `council` 以免误伤如 `COUNCIL DALE RODNEY` 姓氏；`city/county/borough/research council` 已由 UNIVERSITY_INSTITUTE_RE 覆盖）
const ORGANIZATIONAL_LEXEME_RE =
  /(?:^|\s)(?:group|groupe|gruppe|gruppo|grupo|holdings?|industries|industrial|industrie|industrias|technologies|technology|tecnologias|tecnologie|tech|technik|technisch\w*|systems?|systemes?|sistemas|sistemi|solutions?|soluzioni|soluciones|manufacturing|mfg|engineering|ingenieur\w*|maschinen\w*|machines?|macchine|maquinaria|werke?|werkzeug\w*|hartmetall|fabrik\w*|factory|fabbric\w*|impianti|automation|automatisme|automatizacion|automazione|robotics|robotique|robotica|electronics?|electronique|elettronica|electronica|elektronik|electric|electrique|elettrica|electrica|elektro\w*|optics|optique|ottica|optica|optik|ophthalmics|photonics|laser\w*|sensors?|instruments?|devices?|equipment|equipements?|precision|precisione|bearings?|motors?|moteurs?|motores?|motori|pumps?|valves?|hydraul\w*|pneumat\w*|packaging|verpackung\w*|plastics?|plastiques?|plastiche|plasticos|kunststoff\w*|polymers?|chemicals?|chimie|chimica|quimica|chimique|pharma\w*|therapeutics|biotech\w*|biosciences?|biomedical|diagnostics|medical|medizin\w*|clinical|genomics|genetics|oncology|neuroscience|immunology|virology|surgical|dental|veterinary|scientific|science|sciences|discovery|discoveries|automotive|fahrzeug\w*|aerospace|energy|energie|solar|semiconductor\w*|halbleiter\w*|microelectronics|software|networks?|telecom\w*|telecommunications|telecomunicazioni|telecomunicaciones|wireless|materials?|materiaux|materiales|materiali|metals?|metallurgie|metallurgy|steel|ceramics?|logistics|construction|construccion|batiment|edilizia|ventures|partners|enterprises?|unternehm\w*|compagnie|compania|stiftung|foundation|trust|association|associacao|federation|consortium|laboratory|laboratories|laboratoire\w*|laboratorio\w*|laboratori|labs?|center|centre|centro|zentrum|inst|institut|institute|hospital|clinic|innovations?|innov|services?|servizi|servicios|products?|produits|prodotti|productos|composants|componenti|componentes|consulting|advisory|trading|supply|supplies|suministros|export|import|commerce|commercio|comercial|commercial|capital|invest|investments?|realty|properties|assets?|financial|finance|insurance|mutuel\w*|mutual|sante|salute|salud|gesundheit|foods?|alimentaire|alimentari|alimentaria|farms?|agricultural|brands?|media|studio|studios|design|designs|works|travaux|lavori|obras|hardware|security|defense|defence|marine|aviation|mining|cement|concrete|agrotech|fintech|medtech|cleantech|nanotech|digital|cloud|cyber\w*|environnement|environment\w*|interconnect|wireline|vascular|microscopy|surfaces|business|unit|division|branch|office|creation|creations|manoir|liniere|handlowo|uslugowe|uslugi|produkcja|zaklad|przedsiebiorstwo|spolka|gesellschaft|firma|handel|vertrieb|verlag|beratung|atelier|maison|societe|soc|etablissements?|officin[ae]|costruzioni|manifattura|talleres|construcciones|fabricacion|mecanique|meccanica|mecanica|informatique|informatica|imprese|impresa|aziende|azienda|fonderie|fonderia|tissage|filature|imprimerie|edition|editions|edizioni|editorial|transports?|trasporti|transportes|phu|pphu|fhu|fuh|fui|prd|pph|zph|zphu|craft|interaction|operations|management|development|controls?|analytics|computing|communications|distribution|assembly|fabrication|testing|inspection|calibration|certification|filtration|purification|refrigeration|ventilation|irrigation|navigation|broadcasting|entertainment|hospitality|recycling|biofuel|biomass|biogas|photovoltaic|geothermal|nuclear|mechatronics|blockchain|tub)(?:\s|$)|集团|企业|工业|科技|技术|机械|电气|电子|光学|医疗|制药|汽车|能源|材料|株式会社|공사|공단/u;

// 自然人个人信托/受托人/遗产句式（优先于 ORGANIZATIONAL_LEXEME_RE 中的 `trust`，但严禁命中带商业法定后缀或商业金融信托词的企业）
const PERSONAL_TRUSTEE_RE =
  /\b(?:(?:as\s+)?trustees?\s+(?:of|for)\s+(?:the\s+)?.+\btrust\b|(?:revocable|irrevocable|living|family)\s+(?:living\s+)?trust\b)/iu;
const COMMERCIAL_TRUST_GUARD_RE =
  /(?:^|\s)(?:bank|banking|capital|investment|investments|realty|reit|financial|mortgage|fund|funds|asset|assets|equity|holdings|securities|credit|property|properties|venture|ventures|insurance|pension|corporate|national|international|global|fiduciary|services|management|group|offshore)(?:\s|$)/u;

// 自然人称谓/遗产执行人判定（前缀与尾缀学术/工程头衔，仍排除 `MD HELICOPTERS`、`DR ING HC F PORSCHE` 等企业名）
const NATURAL_PERSON_HONORIFIC_PREFIX_RE =
  /^\s*(?:mr\.?|mrs\.?|ms\.?|miss|herr|frau|monsieur|madame|mme\.?|mlle\.?|dr\.?\s+med\.?|dr\.?\s+techn\.?|dr\.?\s+rer\.?\s+nat\.?|dr\.?\s+phil\.?|prof\.?\s+dr\.?|dipl\.?\s*[-\s]\s*ing\.?|dipl\.?\s*[-\s]\s*(?:phys|chem|inf|kfm|wirt\.?\s*[-\s]?\s*(?:ing|inf))\.?|dr\.?\s*[-\s]\s*ing\.?(?!\s+h\.?\s*c\.?\b)|heirs\s+of|estate\s+of|executor\s+of|administrat(?:or|rix)\s+of)\s+/iu;

const NATURAL_PERSON_HONORIFIC_SUFFIX_RE =
  /\s+(?:dipl\s+(?:ing|phys|chem|inf|kfm|des|wirt\s+(?:ing|inf))|dr\s+(?:techn|med|rer\s+nat|phil|sc|ing)|prof\s+dr|ph\s+d|m\s+d|mr|mrs|ms|dr)(?:\s+(?:dipl\s+(?:ing|phys|chem|inf|kfm|des|wirt\s+(?:ing|inf))|dr\s+(?:techn|med|rer\s+nat|phil|sc|ing)|prof\s+dr|ph\s+d|m\s+d|fh|mr|mrs|ms|dr))*$/u;

// 仅用于剥离已知发明人/自然人姓名中的称谓（全局匹配 `/giu`，支持同时剥离多个德奥学位如 `DIPL ING DR TECHN` 与 `Dipl.-Wirt.-Inf.`）
const NATURAL_PERSON_HONORIFIC_STRIP_RE =
  /(?:^|[\s,.;(/])(?:mr|mrs|ms|miss|herr|frau|monsieur|madame|mme|mlle|prof\.?\s+dr|dr\.?\s+rer\.?\s+nat|dr\.?\s+med|dr\.?\s+techn|dr\.?\s+phil|dr\.?\s+sc|dr\.?\s*[-\s]\s*ing|dipl\.?\s*[-\s]\s*wirt\.?\s*[-\s]\s*(?:ing|inf)|dipl\.?\s*[-\s]\s*(?:ing|phys|chem|inf|kfm|des)|ph\.?\s*d|m\.?\s*d|fh|dr|heirs\s+of|estate\s+of|executor\s+of|administrat(?:or|rix)\s+of)\.?(?=[\s,.;)/]|$)/giu;

// M2/M3：通用院所与公共/组织机构词头（零具体机构名特判；命中任一词时禁止进入第 5/6/7 层自然人猜测）
const INSTITUTIONAL_HEADWORD_TOKENS = new Set<string>([
  'instytut', 'institut', 'institute', 'instituto', 'istituto', 'instituut', 'institutet', 'inst',
  'consorzio', 'consortium', 'consorcio',
  'fondazione', 'fondation', 'fundacion', 'fundacao', 'foundation', 'stiftung', 'stichting', 'stiftelse',
  'universitaet', 'universitat', 'university', 'universite', 'universita', 'universidad', 'universidade', 'uniwersytet', 'univerzita',
  'akademie', 'academia', 'academie', 'academy', 'akademia',
  'zentrum', 'centre', 'center', 'centro', 'centrum',
  'hospital', 'hopital', 'ospedale', 'krankenhaus', 'klinikum', 'klinik', 'clinic', 'clinica',
  'laboratoire', 'laboratorio', 'laboratory', 'laboratorium',
  'ministerium', 'ministere', 'ministerio', 'ministry', 'ministero',
  'verband', 'verein', 'vereinigung', 'association', 'associazione', 'asociacion',
  'gesellschaft', 'genossenschaft', 'gemeinschaft', 'kammer', 'behoerde', 'behorde', 'amt', 'anstalt', 'bundesanstalt',
  'fakultaet', 'fakultat', 'faculte', 'facultad', 'facolta', 'faculty',
  'hochschule', 'fachhochschule', 'politecnico', 'politechnika', 'polytechnique', 'ecole', 'scuola', 'schule', 'school', 'college',
  'museo', 'museum', 'musee', 'bibliothek', 'bibliotheque', 'library',
  'osservatorio', 'observatoire', 'observatory', 'agency', 'agence', 'agenzia', 'agencia',
  'commission', 'kommission', 'conseil', 'consiglio', 'consejo', 'authority', 'office', 'bureau',
  'federation', 'federazione', 'federacion', 'confederation', 'alliance', 'league', 'guild', 'chamber',
  'society', 'societa', 'societe', 'sociedad', 'sociedade', 'spolka', 'spolecnost', 'komitet',
]);

// 混合大小写「Given [Middle] SURNAME」中禁止把常见大写国家/缩写/行业词当成姓氏
const NON_SURNAME_ALLCAPS_TOKENS = new Set<string>([
  'USA', 'UK', 'GB', 'EU', 'US', 'CA', 'DE', 'FR', 'IT', 'NL', 'CH', 'JP', 'CN', 'KR', 'AU', 'NZ', 'IE', 'LU',
  'INC', 'LLC', 'LTD', 'CORP', 'GMBH', 'SARL', 'SAS', 'SASU', 'SPA', 'SRL', 'SLU', 'DAC', 'CLG', 'ULC', 'PLLC',
  'LLP', 'PLC', 'SAGL', 'DOO', 'KFT', 'ZRT', 'SRO', 'EURL', 'BVBA', 'SPRL', 'VOF', 'APS', 'ASA', 'OYJ', 'KGAA',
  'OHG', 'PARTG', 'MBB', 'LCC', 'LLLC', 'LAB', 'LABS', 'MFG', 'TECH', 'MED', 'BIO', 'CHEM', 'OPT', 'SYS', 'SOL',
  'IND', 'INT', 'INTL', 'ENG', 'DEV', 'RES', 'PRO', 'MAX', 'PLUS', 'ONE', 'NET', 'WEB', 'COM', 'ORG', 'EDU', 'GOV',
  'MIL', 'LED', 'PCB', 'CNC', 'GPS', 'RFID', 'HVAC', 'OEM', 'ODM', 'CAD', 'CAM', 'BIM', 'ERP', 'CRM', 'API', 'SDK',
  'GPU', 'CPU', 'MEMS', 'OLED', 'LCD', 'IOT', 'ESD', 'EMC', 'EMI', 'MRI', 'PET', 'DNA', 'RNA', 'PCR', 'GMP', 'ISO',
  'DIN', 'TUV', 'FCC', 'FDA', 'EPA', 'USDA', 'NASA', 'ESA', 'CERN', 'MIT', 'ETH', 'EPFL', 'CNRS', 'INRIA', 'CSIC',
  'RIKEN', 'AIST', 'KAIST', 'HOLDING', 'HOLDINGS', 'GROUP', 'GLOBAL', 'EUROPE', 'AMERICA', 'ASIA', 'PACIFIC',
  'NORTH', 'SOUTH', 'EAST', 'WEST', 'CENTRAL', 'INTERNATIONAL', 'SYSTEMS', 'SOLUTIONS', 'SERVICES', 'PRODUCTS',
  'INDUSTRIES', 'TECHNOLOGIES', 'PARTNERS', 'VENTURES', 'CAPITAL', 'COMPANY', 'CORPORATION', 'LIMITED', 'TRUST',
]);

// 纯汉日文 2–5 字自然人姓名形态（不含空格 2–4 字，或带空格 2 段共 2–5 字）
const PURE_HAN_UNSPACED_PERSON_RE = /^[\p{Script=Han}]{2,4}$/u;
const PURE_HAN_SPACED_PERSON_RE = /^[\p{Script=Han}]{1,3}\s+[\p{Script=Han}]{1,3}$/u;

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

function stripCareOfPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!CARE_OF_PREFIX_RE.test(trimmed)) return trimmed;
  const without = trimmed.replace(CARE_OF_PREFIX_RE, '').trim();
  return without.length >= 3 ? without : trimmed;
}

/** 计算限制在 1 编辑距离内的 Damerau-Levenshtein 判定（O(n) 零矩阵分配，用于长法定词与学术机构词 1 字符错拼容错）。 */
function isWithinDamerauEditDistanceOne(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  let j = 0;
  let diffs = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    diffs += 1;
    if (diffs > 1) return false;
    // 相邻两字符换位仅在等长时成立（如 `coropration` vs `corporation`, `universtiy` vs `university`）；
    // 不等长时单编辑只能是插入或删除（如 `insitute` vs `institute`），避免误把缺字当换位
    if (la === lb && i + 1 < la && j + 1 < lb && a[i] === b[j + 1] && a[i + 1] === b[j]) {
      i += 2;
      j += 2;
    } else if (la > lb) {
      i += 1;
    } else if (lb > la) {
      j += 1;
    } else {
      i += 1;
      j += 1;
    }
  }
  if (i < la || j < lb) diffs += 1;
  return diffs <= 1;
}

function hasFuzzyAcademicHeadword(cleanedText: string): boolean {
  const tokens = cleanedText.split(' ');
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.length < 7 || tok.length > 20 || !/^[a-z]+$/u.test(tok)) continue;
    // S2：德语企业常用词 `*technik`（如 `Polytechnik`）不是 `polytechnic` 的错拼
    if (tok.endsWith('technik')) continue;
    for (let u = 0; u < FUZZY_UNIV_HEADWORDS.length; u += 1) {
      if (isWithinDamerauEditDistanceOne(tok, FUZZY_UNIV_HEADWORDS[u]!)) {
        return true;
      }
    }
    if (FUZZY_INST_CONTEXT_RE.test(cleanedText)) {
      for (let k = 0; k < FUZZY_INST_HEADWORDS.length; k += 1) {
        if (isWithinDamerauEditDistanceOne(tok, FUZZY_INST_HEADWORDS[k]!)) {
          return true;
        }
      }
    }
  }
  return false;
}

function matchFuzzyLongLegalSuffix(lastToken: string): { readonly code: string } | null {
  if (lastToken.length < 6 || !/^[a-z]+$/u.test(lastToken)) return null;
  if (LIMITED_COMMON_TYPOS.has(lastToken)) {
    return { code: 'ltd.' };
  }
  if (lastToken.length < 10) return null;
  for (let i = 0; i < FUZZY_LONG_LEGAL_WORDS.length; i += 1) {
    const [word, code] = FUZZY_LONG_LEGAL_WORDS[i]!;
    if (isWithinDamerauEditDistanceOne(lastToken, word)) {
      return { code };
    }
  }
  return null;
}

const ALLOW_SINGLE_CHAR_BRAND_SUFFIXES = new Set<string>([
  '& co',
  'and co',
  'und co',
  '& cie',
  'inc',
  'incorporated',
  'corp',
  'corporation',
  'llc',
  'ltd',
  'limited',
  'gmbh',
  'plc',
]);

function isValidStrippedRemainder(candidate: string, allowSingleCharBrand = false): boolean {
  if (allowSingleCharBrand && candidate.length === 1 && /\p{L}/u.test(candidate)) {
    return true;
  }
  return candidate.length >= 2 || HAS_CJK_RE.test(candidate);
}

const COMPOUND_NONPROFIT_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(
    `(?:^|\\s)(?<gp>${COMPOUND_NONPROFIT_GP_SRC})(?:\\s+(?:&|und|u|and|et))?\\s+(?:co|cie)(?:\\s+(?:[a-z]+\\s+){0,2}${COMPOUND_PARTNERSHIP_TAIL_SRC})?$`,
    'u',
  ),
  new RegExp(
    `(?:^|\\s)(?:(?:&|und|u|and|et)\\s+)?(?:co|cie)\\s+(?:(?:[a-z]+\\s+){1,2})?${COMPOUND_PARTNERSHIP_TAIL_SRC}\\s+(?<gp>${COMPOUND_NONPROFIT_GP_SRC})$`,
    'u',
  ),
  new RegExp(
    `(?:^|\\s)${COMPOUND_PARTNERSHIP_TAIL_SRC}\\s+(?<gp>${COMPOUND_NONPROFIT_GP_SRC})(?:\\s+(?:&|und|u|and|et))?\\s+(?:co|cie)$`,
    'u',
  ),
];

const COMPOUND_COMMERCIAL_PATTERNS: ReadonlyArray<RegExp> = [
  // 1. 正序 `<GP> [&|+|und|u|and|et] Co/Cie [<1-2 词修饰语>] <KG|KGaA|OHG>`
  new RegExp(
    `(?:^|\\s)(?<gp>${COMPOUND_COMMERCIAL_GP_SRC})(?:\\s+(?:&|und|u|and|et))?\\s+(?:co|cie)\\s+(?:(?:[a-z]+\\s+){1,2})?(?<part>${COMPOUND_PARTNERSHIP_TAIL_SRC})$`,
    'u',
  ),
  // 2. 专利著录倒序 `[&|und|u|and|et] Co/Cie <KG|KGaA|OHG> <GP>`（如 `Kieback & Peter & Co KG GmbH`）
  new RegExp(
    `(?:^|\\s)(?:(?:&|und|u|and|et)\\s+)?(?:co|cie)\\s+(?<part>${COMPOUND_PARTNERSHIP_TAIL_SRC})\\s+(?<gp>${COMPOUND_COMMERCIAL_GP_SRC})$`,
    'u',
  ),
  // 3. 专利著录倒序带显式连词与业务修饰词 `& Co/Cie <1-2 词修饰语> <KG|KGaA|OHG> <GP>`
  new RegExp(
    `(?:^|\\s)(?:&|und|u|and|et)\\s+(?:co|cie)\\s+(?:[a-z]+\\s+){1,2}(?<part>${COMPOUND_PARTNERSHIP_TAIL_SRC})\\s+(?<gp>${COMPOUND_COMMERCIAL_GP_SRC})$`,
    'u',
  ),
  // 4. 逗号倒置 `<KG|KGaA|OHG>, <GP> & Co.`（去标点后为 `<KG|KGaA|OHG> <GP> [&|und|u|and|et] Co/Cie`）
  new RegExp(
    `(?:^|\\s)(?<part>${COMPOUND_PARTNERSHIP_TAIL_SRC})\\s+(?<gp>${COMPOUND_COMMERCIAL_GP_SRC})(?:\\s+(?:&|und|u|and|et))?\\s+(?:co|cie)$`,
    'u',
  ),
  // 5. 正序无尾缀两合简写 `<GP> <&|und|u|and|et> Co/Cie`（如 `GmbH & Co.`、`AG & Co.`，必须带显式连词）
  new RegExp(
    `(?:^|\\s)(?<gp>${COMPOUND_COMMERCIAL_GP_SRC})\\s+(?:&|und|u|and|et)\\s+(?:co|cie)$`,
    'u',
  ),
];

const COMPOUND_NONPROFIT_TRAILING_QUALIFIER_RE = /(?:^|\s)(?:gemeinnuetzige|gemeinnutzige|gem)$/u;
const COMPOUND_AG_EXACT_RE = new RegExp(`^${COMPOUND_COMMERCIAL_GP_AG_SRC}$`, 'u');
const COMPOUND_SE_EXACT_RE = new RegExp(`^${COMPOUND_COMMERCIAL_GP_SE_SRC}$`, 'u');
const COMPOUND_FOREIGN_EXACT_RE = new RegExp(`^${COMPOUND_COMMERCIAL_GP_FOREIGN_SRC}$`, 'u');

function resolveCommercialCompoundLegalCode(gpText: string, partText?: string): string {
  const partKind = !partText
    ? null
    : partText.startsWith('kgaa') || partText.endsWith('aktien')
      ? 'kgaa'
      : partText.startsWith('ohg') || partText.startsWith('o h g') || partText.startsWith('offene')
        ? 'ohg'
        : 'kg';

  if (COMPOUND_AG_EXACT_RE.test(gpText)) {
    if (partKind === 'kgaa') return 'ag & co. kgaa';
    if (partKind === 'ohg') return 'ag & co. ohg';
    if (partKind === 'kg') return 'ag & co. kg';
    return 'ag';
  }
  if (COMPOUND_SE_EXACT_RE.test(gpText)) {
    if (partKind === 'kgaa') return 'se & co. kgaa';
    if (partKind === 'ohg') return 'ohg';
    if (partKind === 'kg') return 'se & co. kg';
    return 'se';
  }
  if (COMPOUND_FOREIGN_EXACT_RE.test(gpText)) {
    if (partKind === 'kgaa') return 'kgaa';
    if (partKind === 'ohg') return 'ohg';
    if (partKind === 'kg') return 'kg';
    return 'co.';
  }
  if (partKind === 'kgaa') return 'gmbh & co. kgaa';
  if (partKind === 'ohg') return 'gmbh & co. ohg';
  if (partKind === 'kg') return 'gmbh & co. kg';
  return 'gmbh';
}

function matchCompoundPartnershipLegalSuffix(text: string): {
  readonly remainder: string;
  readonly code: string;
  readonly category: 'commercial' | 'nonprofit_public';
} | null {
  for (let i = 0; i < COMPOUND_NONPROFIT_PATTERNS.length; i += 1) {
    const m = text.match(COMPOUND_NONPROFIT_PATTERNS[i]!);
    if (!m || m.index === undefined) continue;
    const remainder = text
      .slice(0, m.index)
      .replace(/^(?:&|und|and)\s+|\s+(?:&|und|and)$/gu, '')
      .replace(/\s+/gu, ' ')
      .trim();
    if (!isValidStrippedRemainder(remainder)) continue;
    const gp = m.groups?.gp ?? '';
    const code = /(?:^|\s)(?:gug|ug|unternehmergesellschaft)(?:\s|$)/u.test(gp) ? 'gug' : 'ggmbh';
    return { remainder, code, category: 'nonprofit_public' };
  }

  for (let i = 0; i < COMPOUND_COMMERCIAL_PATTERNS.length; i += 1) {
    const m = text.match(COMPOUND_COMMERCIAL_PATTERNS[i]!);
    if (!m || m.index === undefined) continue;
    const rawPrefix = text.slice(0, m.index).trim();
    if (COMPOUND_NONPROFIT_TRAILING_QUALIFIER_RE.test(rawPrefix)) continue;
    const remainder = rawPrefix
      .replace(/^(?:&|und|and)\s+|\s+(?:&|und|and)$/gu, '')
      .replace(/\s+/gu, ' ')
      .trim();
    if (!isValidStrippedRemainder(remainder)) continue;
    const gp = m.groups?.gp ?? 'gmbh';
    const part = m.groups?.part;
    return {
      remainder,
      code: resolveCommercialCompoundLegalCode(gp, part),
      category: 'commercial',
    };
  }

  return null;
}

interface StripLegalFormsResult {
  readonly stripped: string;
  readonly legalFormCode: string | null;
  readonly hasLegalForm: boolean;
  readonly hasCommercialLegalForm: boolean;
  readonly hasNonprofitPublicLegalForm: boolean;
  readonly isDepartmentOfCommercialEntity: boolean;
  readonly dbaAliasRaw: string | null;
}

function stripLegalForms(cleaned: string, countryCode?: string): StripLegalFormsResult {
  let current = cleaned.replace(TIPO_FOREIGN_FIRM_PREFIX_RE, '').trim() || cleaned;
  let isDepartmentOfCommercialEntity = false;
  let dbaAliasRaw: string | null = null;

  // 1. 先剥离登记法域尾注（如 `n d ges d staates delaware`），释放紧跟其前的真实法定后缀
  if (LEGAL_ORIGIN_TAIL_RE.test(current)) {
    const trimmedOrigin = current.replace(LEGAL_ORIGIN_TAIL_RE, '').trim();
    if (isValidStrippedRemainder(trimmedOrigin)) {
      current = trimmedOrigin;
    }
  }

  // 2. 剥离 `DBA / doing business as / trading as` 商号尾注并保留别称供别名索引
  const dbaMatch = current.match(DBA_TAIL_RE);
  if (dbaMatch && dbaMatch.index !== undefined && dbaMatch.index >= 3) {
    const beforeDba = current.slice(0, dbaMatch.index).trim();
    const afterDba = dbaMatch[1]?.trim() ?? '';
    if (isValidStrippedRemainder(beforeDba)) {
      current = beforeDba;
      if (afterDba.length >= 3) {
        dbaAliasRaw = afterDba;
      }
    }
  }

  // 3. 剥离 Series LLC / LP 系列尾缀
  if (SERIES_LLC_TAIL_RE.test(current)) {
    const trimmedSeries = current.replace(SERIES_LLC_TAIL_RE, '$1').trim();
    if (isValidStrippedRemainder(trimmedSeries)) {
      current = trimmedSeries;
    }
  }

  // 4. 剥离法定后缀后附带的内部知识产权/专利部门尾缀
  if (TRAILING_IP_DEPARTMENT_AFTER_LEGAL_RE.test(current)) {
    const trimmedDept = current.replace(TRAILING_IP_DEPARTMENT_AFTER_LEGAL_RE, '$1').trim();
    if (trimmedDept.length >= 2) {
      current = trimmedDept;
      isDepartmentOfCommercialEntity = true;
    }
  }

  // 5. 剥离法定后缀后附带的 ISO-2 国家码尾缀（如 `Doco International B.V. NL`）
  if (TRAILING_COUNTRY_AFTER_LEGAL_RE.test(current)) {
    const trimmedCc = current.replace(TRAILING_COUNTRY_AFTER_LEGAL_RE, '$1').trim();
    if (isValidStrippedRemainder(trimmedCc)) {
      current = trimmedCc;
    }
  }

  // 6. 剥离意大利人合公司法定结构（`... S.A.S. DI <合伙人> & C.`）
  const itMatch = current.match(ITALIAN_PARTNERSHIP_DI_TAIL_RE);
  if (itMatch && itMatch.index !== undefined && itMatch.index >= 3) {
    const trimmedIt = current.replace(ITALIAN_PARTNERSHIP_DI_TAIL_RE, '$1').trim();
    if (isValidStrippedRemainder(trimmedIt)) {
      current = trimmedIt;
    }
  }

  // 7. 剥离法国法定公司全称后附带的宗旨条款（`... Societe Anonyme pour ...`）
  const frMatch = current.match(FRENCH_PURPOSE_POUR_TAIL_RE);
  if (frMatch && frMatch.index !== undefined && frMatch.index >= 4) {
    const trimmedFr = current.replace(FRENCH_PURPOSE_POUR_TAIL_RE, '$1').trim();
    if (isValidStrippedRemainder(trimmedFr)) {
      current = trimmedFr;
    }
  }

  const normalizedCc = normalizeCountryCode(countryCode);
  let primaryCode: string | null = null;
  let strippedAny = false;
  let strippedSuffix = false;
  let hasCommercialLegalForm = false;
  let hasNonprofitPublicLegalForm = false;

  const recordMatch = (
    code: string,
    category: 'commercial' | 'nonprofit_public' | 'non_commercial',
    fromSuffix = false,
  ): void => {
    if (!primaryCode) primaryCode = code;
    strippedAny = true;
    if (fromSuffix) strippedSuffix = true;
    if (category === 'commercial') {
      hasCommercialLegalForm = true;
    } else if (category === 'nonprofit_public') {
      hasNonprofitPublicLegalForm = true;
    }
  };

  for (let pass = 0; pass < 4; pass += 1) {
    let matchedInPass = false;

    // A. 德语/欧陆复合两合公司正序及专利著录倒序后缀（`GmbH & Co. KG` / `SE + Co. KG` / `& Co KG GmbH` 等）
    const compoundHit = matchCompoundPartnershipLegalSuffix(current);
    if (compoundHit) {
      current = compoundHit.remainder;
      recordMatch(compoundHit.code, compoundHit.category, true);
      continue;
    }

    // B. O(1) 尾部词组查表（最长优先，覆盖全部 ISO 20275 ELF 法定形式及韩/日/俄/阿文转写）
    const tokens = current.split(' ').filter(Boolean);
    if (tokens.length >= 2) {
      const maxSuffixLen = Math.min(MAX_LEGAL_SUFFIX_TOKENS, tokens.length - 1);
      for (let len = maxSuffixLen; len >= 1; len -= 1) {
        const tailPhrase = tokens.slice(tokens.length - len).join(' ');
        const hit = LEGAL_SUFFIX_MAP.get(tailPhrase);
        if (!hit) continue;
        // S4：首轮剥除后缀之后，后续轮次只允许再剥含 `&` / `co` / `company` 结构的复合后缀，
        // 避免把 `Allure Medical Spa PLLC` 的 `spa`、`Solar Se LLC` 的 `se` 等普通词误当第二层法定后缀剥掉
        if (
          strippedSuffix &&
          !SECOND_PASS_CO_SUFFIXES.has(tailPhrase) &&
          !tailPhrase.includes('&') &&
          !/\b(?:co|company)\b/u.test(tailPhrase)
        ) {
          continue;
        }
        // S6：爱尔兰专属 3 字母简称 `dac`（Designated Activity Company）在非爱尔兰法域及无国别时均启用守卫，
        // 仅在 IE 或含明确组织词根时剥离裸 `dac`，避免误伤越南语人名（Đắc→Dac）
        if (
          tailPhrase === 'dac' &&
          normalizedCc !== 'IE' &&
          !ORGANIZATIONAL_LEXEME_RE.test(current)
        ) {
          continue;
        }
        const candidate = tokens
          .slice(0, tokens.length - len)
          .join(' ')
          .replace(/^(?:&|und|and)\s+|\s+(?:&|und|and)$/gu, '')
          .replace(/\s+/gu, ' ')
          .trim();
        if (isValidStrippedRemainder(candidate, ALLOW_SINGLE_CHAR_BRAND_SUFFIXES.has(tailPhrase))) {
          current = candidate;
          recordMatch(hit.code, hit.category, true);
          matchedInPass = true;
          break;
        }
      }
      if (matchedInPass) continue;

      // C. O(1) 头部词组查表（如 `SAS LA BUVETTE`、`AB ...`、`가부시키가이샤 ...`、`ООО ...`）
      const maxPrefixLen = Math.min(MAX_LEGAL_PREFIX_TOKENS, tokens.length - 1);
      for (let len = maxPrefixLen; len >= 1; len -= 1) {
        const headPhrase = tokens.slice(0, len).join(' ');
        const hit = LEGAL_PREFIX_MAP.get(headPhrase);
        if (!hit) continue;
        // M1：法国前缀（earl/gaec/sas/sasu/sarl/eurl/selarl/selas/selasu/selafa）仅在 FR/BE/LU/MC/CH 剥离
        if (
          FRENCH_LEGAL_PREFIXES.has(headPhrase) &&
          !FRENCH_LEGAL_PREFIX_COUNTRIES.has(normalizedCc)
        ) {
          continue;
        }
        const nextTok = tokens[len] ?? '';
        if (headPhrase === 'sas' && SAS_PREFIX_BLOCK_NEXT_TOKENS.has(nextTok)) continue;
        if ((headPhrase === 'ab' || headPhrase === 'oy' || headPhrase === 'oyj') && nextTok.length < 2) {
          continue;
        }
        const candidate = tokens
          .slice(len)
          .join(' ')
          .replace(/^(?:&|und|and)\s+|\s+(?:&|und|and)$/gu, '')
          .replace(/\s+/gu, ' ')
          .trim();
        if (isValidStrippedRemainder(candidate)) {
          current = candidate;
          recordMatch(hit.code, hit.category, false);
          matchedInPass = true;
          break;
        }
      }
      if (matchedInPass) continue;
    }

    // D. 中日韩非空格分隔法定前后缀（仅在含 CJK 字符时触发）
    if (HAS_CJK_RE.test(current)) {
      for (let i = 0; i < CJK_LEGAL_SUFFIX_LIST.length; i += 1) {
        const [suffix, entry] = CJK_LEGAL_SUFFIX_LIST[i]!;
        if (!current.endsWith(suffix)) continue;
        const candidate = current.slice(0, current.length - suffix.length).trim();
        if (candidate.length >= 2) {
          current = candidate;
          recordMatch(entry.code, entry.category, true);
          matchedInPass = true;
          break;
        }
      }
      if (matchedInPass) continue;

      for (let i = 0; i < CJK_LEGAL_PREFIX_LIST.length; i += 1) {
        const [prefix, entry] = CJK_LEGAL_PREFIX_LIST[i]!;
        if (!current.startsWith(prefix)) continue;
        const candidate = current.slice(prefix.length).trim();
        if (candidate.length >= 2) {
          current = candidate;
          recordMatch(entry.code, entry.category, false);
          matchedInPass = true;
          break;
        }
      }
      if (matchedInPass) continue;
    }

    // E. 长法定词 1 编辑距离错拼容错（如 `INTEL COROPRATION`，仅在首轮尚未剥后缀时执行）
    if (!strippedSuffix && tokens.length >= 2) {
      const fuzzyHit = matchFuzzyLongLegalSuffix(tokens[tokens.length - 1]!);
      if (fuzzyHit) {
        const candidate = tokens
          .slice(0, tokens.length - 1)
          .join(' ')
          .replace(/^(?:&|und|and)\s+|\s+(?:&|und|and)$/gu, '')
          .replace(/\s+/gu, ' ')
          .trim();
        if (isValidStrippedRemainder(candidate)) {
          current = candidate;
          recordMatch(fuzzyHit.code, 'commercial', true);
          continue;
        }
      }
    }

    if (!matchedInPass) break;
  }

  let strippedFinal =
    current.replace(/&/gu, ' ').replace(/\s+/gu, ' ').trim() ||
    cleaned.replace(/&/gu, ' ').replace(/\s+/gu, ' ').trim();
  // 剥离句首冠词 `The `（不仅限于剥过法定后缀的企业，亦覆盖 `The Board of Regents...` / `The United States of America...` 等多词机构名）
  if (
    (strippedAny && /^the\s+\S{3,}/u.test(strippedFinal)) ||
    /^the\s+\S{2,}\s+\S{2,}/u.test(strippedFinal)
  ) {
    strippedFinal = strippedFinal.replace(/^the\s+/u, '').trim();
  }

  return {
    stripped: strippedFinal,
    legalFormCode: primaryCode,
    hasLegalForm: strippedAny,
    hasCommercialLegalForm,
    hasNonprofitPublicLegalForm,
    isDepartmentOfCommercialEntity,
    dbaAliasRaw,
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

const APOSTROPHE_MERGE_PREFIXES = new Set<string>(['d', 'l', 'o', 'mc', 'mac']);

// 仅用于固有自然人姓名（Layer 7 常用名表）的明确商业/行业词守卫（严格避开常见姓氏如 Hill/Green/White/Black/Stone/Park/West）
const INTRINSIC_PERSON_COMMERCIAL_GUARD_TOKENS = new Set<string>([
  'sons', 'bros', 'brothers', 'soehne', 'freres', 'fils', 'hermanos', 'hijos',
  'associates', 'assoc', 'architects', 'consultants', 'advisors', 'attorneys',
  'law', 'legal', 'publishing', 'clothing', 'fashion', 'jewelry', 'watches',
  'eyewear', 'perfumes', 'cosmetics', 'hotels', 'resorts', 'restaurant', 'bakery',
  'brewing', 'brewery', 'winery', 'vineyards', 'dairy', 'timber', 'lumber',
  'printing', 'graphics', 'roofing', 'plumbing', 'heating', 'cooling', 'lighting',
  'furniture', 'textiles', 'fabrics', 'coatings', 'adhesives', 'tooling', 'molds',
  'moulds', 'castings', 'forgings', 'welding', 'machining', 'stamping', 'plating',
  'testing', 'inspection', 'measurement', 'monitoring', 'audio', 'video', 'imaging',
  'displays', 'batteries', 'safety', 'cleaning', 'therapy', 'dental', 'surgical',
  'clinical', 'tires', 'tyres', 'brakes', 'gears', 'cables', 'fibers', 'fibres',
  'panels', 'filters', 'foundry', 'depot', 'mart', 'store', 'shop', 'market',
  'union', 'united', 'nordic', 'euro', 'pacific', 'atlantic', 'western', 'eastern',
  'northern', 'southern', 'central', 'apex', 'delta', 'alpha', 'beta', 'gamma',
  'omega', 'sigma', 'nova', 'titan', 'atlas', 'orion', 'phoenix', 'nexus', 'vertex',
  'vector', 'quantum', 'fusion', 'data', 'info', 'code', 'soft', 'apps', 'hub',
  'pro', 'plus', 'max', 'mini', 'lite',
]);

// 德/欧陆工业复合名词尾缀（非人名姓氏，用于防 `<德语常见名> <X>technik / <X>maschinenbau` 等企业简称误判自然人）
const COMPOUND_INDUSTRIAL_NON_PERSON_TOKEN_RE =
  /^[a-z]{2,}(?:technik|mechanik|elektronik|hydraulik|pneumatik|sensorik|robotik|logistik|automatik|keramik|maschinenbau|anlagenbau|fahrzeugbau|apparatebau|werkzeugbau|formenbau|metallbau|stahlbau|systeme|vertrieb|fertigung|verarbeitung)$/u;

/**
 * 日文罗马字常见商号后缀词表（仅用于阻止「看名字猜人」name_only 路径，不拦截发明人比对/自报强证据）。
 *
 * 依据：日本商号实务与专利著录（JPO/USPTO/EPO/WIPO）中，日本企业去掉株式会社（KK）后常呈两词罗马字形态
 * （如「<商号> + 精機/工業/電気/電工/製作所/商事/産業/化学/技研/興産/鉄工/機械/自動車/精工/化成/薬品/商会/建設/通信/紙工/楽器/貿易」），
 * 易与 Wikidata 常用名表重叠（例如 seiki/shoji/seiko 亦为日文名）而被误判为自然人；
 * 同时保留 Hepburn 略长音与 Wapuro 长音拼写（如 kogyo/kougyou），严禁写具体公司名特判。
 */
export const JAPANESE_ROMANIZED_TRADE_WORDS: ReadonlySet<string> = new Set<string>([
  // 核心日文商号后缀词及常见长音/训令拼写变体
  'seiki',
  'kogyo', 'kougyou', 'kogyosho', 'kougyousho', 'jukogyo', 'jukougyou', 'juukougyou',
  'denki',
  'denko', 'denkou',
  'seisakusho', 'seisakujo', 'seisakusyo',
  'shoji', 'shouji',
  'sangyo', 'sangyou',
  'kagaku',
  'giken',
  'kosan', 'kousan',
  'tekko', 'tekkou', 'tekkosho', 'tekkousho',
  'kikai',
  'jidosha', 'jidousha',
  'seiko', 'seikou',
  'kasei',
  'yakuhin', 'iyakuhin', 'seiyaku',
  'shokai', 'shoukai',
  'kensetsu',
  'tsushin', 'tsuushin',
  'shiko', 'shikou',
  'gakki',
  'boeki', 'boueki',
  // 其余高频无歧义日文汉字商号后缀词（经核验与欧美/日文常用人名零冲突）
  'denshi', 'densen', 'denryoku',
  'seimitsu', 'kogaku', 'kougaku',
  'bussan', 'shokuhin', 'boshoku', 'boushoku',
  'seitetsu', 'seifun', 'kinzoku', 'keikinzoku', 'tokushuko', 'tokushukou',
  'gijutsu', 'kaihatsu', 'keisoku', 'seigyo',
  'jushi', 'toryo', 'touryou',
  'insatsu', 'shuppan',
  'unyu', 'kaiun', 'zosen', 'zousen', 'tetsudo', 'tetsudou', 'sharyo', 'sharyou',
  'ginko', 'ginkou', 'shoken', 'shouken', 'fudosan', 'fudousan',
  'shokusan', 'suisan', 'nosan', 'nousan',
  'kigyo', 'kigyou', 'tsusho', 'tsuushou', 'shosha', 'shousha',
  'butsuryu', 'butsuryuu', 'doboku', 'kenchiku', 'setsubi', 'kankyo', 'kankyou',
]);

// 仅覆盖 >= 6 字母且无欧美/斯拉夫/日文人名尾缀冲突的日文复合商号后缀（如 `*kogyo`/`*kagaku`/`*yakuhin`/`*seisakusho`），
// 刻意排除 `denko`（避开斯拉夫姓/名 `-denko`）与 `shiko`（避开日文女性名 `Toshiko`/`Yoshiko`）。
const JAPANESE_ROMANIZED_TRADE_COMPOUND_SUFFIX_RE =
  /^[a-z]{2,}(?:kogyo|kougyou|kogyosho|kougyousho|seisakusho|seisakujo|sangyo|sangyou|kagaku|tekkosho|tekkousho|jidosha|jidousha|yakuhin|seiyaku|kensetsu|tsushin|tsuushin|kinzoku|shokuhin|bussan|boshoku|boushoku|insatsu|seimitsu|kogaku|kougaku)$/u;

function hasJapaneseRomanizedTradeWordInCleaned(expandedCleaned: string): boolean {
  if (!expandedCleaned) return false;
  const tokens = expandedCleaned.split(' ');
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!tok) continue;
    if (
      JAPANESE_ROMANIZED_TRADE_WORDS.has(tok) ||
      JAPANESE_ROMANIZED_TRADE_COMPOUND_SUFFIX_RE.test(tok)
    ) {
      return true;
    }
  }
  return false;
}

/** 检测名称中是否包含日文罗马字常见商号后缀词（用于禁止纯看名字猜自然人）。 */
export function hasJapaneseRomanizedTradeWord(rawOrNormName: string): boolean {
  if (!rawOrNormName) return false;
  const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(stripCareOfPrefix(rawOrNormName)));
  return hasJapaneseRomanizedTradeWordInCleaned(expandedCleaned);
}

/**
 * 高产量保护阈值（仅作用于无发明人比对/非自报、纯看名字猜出的 name_only 自然人）：
 * 同一申请人行累计公开专利数 >= 30 且无发明人比对/自报证据时，不改判为自然人，保持原判定（corporate）。
 *
 * 阈值理由：
 * 1. 专利实务分布：个人名义直接持有的自然人申请人绝大多数集中在 1–10 件（如 dev1/dev2 全部自然人最大公开件数为 14）；
 *    少数高产连续个人发明人（≥ 30 件）的姓名会反复出现在自身多件专利的发明人列表中，可由强证据路径
 *    （本件发明人比对 / Step 7 跨同族发明人比对 / 自报标记）准确识别，无需依赖纯名字启发式猜测。
 * 2. 误杀代价不对称：累计 ≥ 30 件专利却在全部文献与同族中零发明人姓名匹配的行，极高概率是缺法定后缀的实体企业
 *    （如罗马字日企、创始人同名企业或缩写商号），误判为自然人会整行丢失高价值企业目标，因此以 30 件作保守护栏。
 */
export const NAME_ONLY_NATURAL_PERSON_HIGH_VOLUME_THRESHOLD = 30;

function isBlockedByHighVolumeNameOnlyGuard(totalPubCount?: number | null): boolean {
  return (
    typeof totalPubCount === 'number' &&
    Number.isFinite(totalPubCount) &&
    totalPubCount >= NAME_ONLY_NATURAL_PERSON_HIGH_VOLUME_THRESHOLD
  );
}

/** 判断已提取的法定形式代码是否属于商业营利法人（用于区分 GmbH/Ltd. 与 e.V./gGmbH/公益社团法人）。 */
export function isCommercialLegalFormCode(code: string | null | undefined): boolean {
  if (!code) return false;
  return COMMERCIAL_LEGAL_CODES.has(code.trim().toLowerCase());
}

/** 导出商业法定形式代码只读集合（供导入器 SQL 与全表重算保持单一真源）。 */
export const PATENT_COMMERCIAL_LEGAL_CODES: ReadonlySet<string> = COMMERCIAL_LEGAL_CODES;

/** 导出法定非营利/公益法人代码只读集合（供导入器 Step 8d-1 预筛保持单一真源）。 */
export const PATENT_NONPROFIT_PUBLIC_LEGAL_CODES: ReadonlySet<string> = NONPROFIT_PUBLIC_LEGAL_CODES;

function extractPersonTokens(
  rawText: string,
  mode: 'expanded' | 'ascii' = 'expanded',
): string[] | null {
  const withoutHonorific = stripCareOfPrefix(rawText)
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
  // 去掉任意位置的代际后缀（jr / sr / ii / iii / iv，兼容逗号倒置 `SEFCSIK JR., Paul A.`）
  if (rawTokens.length >= 3) {
    const withoutGen = rawTokens.filter((t) => !PERSON_GENERATIONAL_SUFFIXES.has(t));
    if (withoutGen.length >= 2) {
      return withoutGen;
    }
  }
  return [...rawTokens];
}

function mergeApostropheParticles(tokens: ReadonlyArray<string>): string[] | null {
  const merged: string[] = [];
  let changed = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const cur = tokens[i]!;
    if (
      APOSTROPHE_MERGE_PREFIXES.has(cur) &&
      i + 1 < tokens.length &&
      tokens[i + 1]!.length >= 3
    ) {
      merged.push(`${cur}${tokens[i + 1]!}`);
      i += 1;
      changed = true;
    } else {
      merged.push(cur);
    }
  }
  return changed && merged.length >= 2 ? merged : null;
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

function computeCjkReversedPersonKey(tokens: ReadonlyArray<string>): string | null {
  if (tokens.length !== 2) return null;
  const reversed = `${tokens[1]!}${tokens[0]!}`;
  return PURE_CJK_PERSON_RE.test(reversed) ? reversed : null;
}

function isUnambiguousGivenToken(tok: string): boolean {
  return tok.length >= 4 && UNAMBIGUOUS_GIVEN_NAMES.has(tok);
}

function isAnyKnownGivenToken(tok: string): boolean {
  return (
    tok.length >= 4 &&
    (UNAMBIGUOUS_GIVEN_NAMES.has(tok) || WIKIDATA_SECONDARY_GIVEN_NAMES.has(tok))
  );
}

function isAllConsonantAcronym(tok: string): boolean {
  return tok.length >= 3 && /^[a-z]+$/u.test(tok) && !/[aeiouy]/u.test(tok);
}

function isLikelyItalianTradeDiPattern(expTokens: ReadonlyArray<string>): boolean {
  for (let i = 1; i < expTokens.length; i += 1) {
    if (expTokens[i] !== 'di') continue;
    const afterNonParticles = expTokens
      .slice(i + 1)
      .filter((t) => !PERSON_NAME_PARTICLES.has(t));
    if (afterNonParticles.length >= 2) {
      return true;
    }
  }
  return false;
}

function matchesPersonTokenPair(
  aTokens: ReadonlyArray<string>,
  bTokens: ReadonlyArray<string>,
): boolean {
  const aFiltered = aTokens.filter((t) => !PERSON_NAME_PARTICLES.has(t));
  const bFiltered = bTokens.filter((t) => !PERSON_NAME_PARTICLES.has(t));
  if (aFiltered.length < 2 || bFiltered.length < 2) return false;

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

  // 情况 1：双方已精确命中 >= 2 个多字母姓名词，且剩余未命中词全为单字母中间名缩写（最多 2 个，避免波兰个体商号 `F U I` 误匹配）
  if (
    matchedFullCount >= 2 &&
    aUnmatched.length <= 2 &&
    bRemaining.length <= 2 &&
    aUnmatched.every((t) => t.length === 1) &&
    bRemaining.every((t) => t.length === 1)
  ) {
    return true;
  }

  // 情况 2（M3 收紧）：精确命中 >= 2 个多字母姓名词，剩余中间名按单字母缩写对齐
  // （如 `NAJEM JOHNNY F` 对 `JOHNNY FOUAD NAJEM`；严禁仅凭 1 个姓 + 1 个首字母如 `KARL MAYER` 对 `MAYER K` 判自然人）
  if (
    matchedFullCount >= 2 &&
    matchedMultiLen3 >= 1 &&
    aUnmatched.length > 0 &&
    aUnmatched.length === bRemaining.length &&
    aUnmatched.length <= 2
  ) {
    const bPool = [...bRemaining];
    let allInitialMatched = true;
    for (const aTok of aUnmatched) {
      const matchIdx =
        aTok.length === 1
          ? bPool.findIndex((bTok) => bTok.length >= 2 && bTok[0] === aTok)
          : bPool.findIndex((bTok) => bTok.length === 1 && aTok[0] === bTok);
      if (matchIdx < 0) {
        allInitialMatched = false;
        break;
      }
      bPool.splice(matchIdx, 1);
    }
    if (allInitialMatched) return true;
  }

  // 情况 3（M3 收紧）：
  //  - 发明人一侧多出 <= 2 个中间名（申请人词完全包含于发明人，如 `Elizabeth Pinder` 对 `PINDER, Elizabeth Louise`）：放行；
  //  - 申请人一侧多出词时（拦截个体商号如 `BASSO FRANCESCO LAVORAZIONI MECC`、`PIEKARSKI TOMASZ STRONG PC`、`KOWALSKI JAN AKPOL`），
  //    仅允许申请人多出 <= 1 个词，且多出的必须是单字母首字母或已知名字（如 `BURTNER GEOFFREY KEVIN` 对 `BURTNER, Geoffrey`）。
  if (matchedFullCount >= 2 && matchedMultiLen3 >= 1) {
    if (aUnmatched.length === 0 && bRemaining.length <= 2) {
      return true;
    }
    if (bRemaining.length === 0 && aUnmatched.length === 1) {
      const extra = aUnmatched[0]!;
      if (extra.length === 1 || isAnyKnownGivenToken(extra)) {
        return true;
      }
    }
  }

  // 情况 4（单姓名词 1 编辑距离错拼容错，如 `Kimberly A. Cleman` 对 `Coleman, Kimberly A.`、`MICILROY` 对 `MCILROY`）：
  // 至少 1 个长实词（>= 3 字母）精确命中，且双方各恰剩 1 个 >= 4 字母同首字母多字母词满足 DL<=1
  if (matchedFullCount >= 1 && matchedMultiLen3 >= 1) {
    const aMulti = aUnmatched.filter((t) => t.length >= 2);
    const bMulti = bRemaining.filter((t) => t.length >= 2);
    const aSingles = aUnmatched.length - aMulti.length;
    const bSingles = bRemaining.length - bMulti.length;
    if (
      aMulti.length === 1 &&
      bMulti.length === 1 &&
      aSingles <= 1 &&
      bSingles <= 1 &&
      aMulti[0]!.length >= 4 &&
      bMulti[0]!.length >= 4 &&
      aMulti[0]![0] === bMulti[0]![0] &&
      isWithinDamerauEditDistanceOne(aMulti[0]!, bMulti[0]!)
    ) {
      return true;
    }
  }

  return false;
}

function matchesWithSingleInitialSubstitution(
  aTokens: ReadonlyArray<string>,
  bTokens: ReadonlyArray<string>,
): boolean {
  if (matchesPersonTokenPair(aTokens, bTokens)) return true;
  const aMerged = mergeApostropheParticles(aTokens);
  const bMerged = mergeApostropheParticles(bTokens);
  if (aMerged && matchesPersonTokenPair(aMerged, bTokens)) return true;
  if (bMerged && matchesPersonTokenPair(aTokens, bMerged)) return true;
  if (aMerged && bMerged && matchesPersonTokenPair(aMerged, bMerged)) return true;
  return false;
}

export interface AssigneeWordSetProbe {
  readonly candExp: string | null;
  readonly candAsc: string | null;
  readonly candCoreExp: string | null;
  readonly candCoreAsc: string | null;
  readonly candCjk: string | null;
  readonly candCjkAlt?: string | null;
  /** S1：纯 2–4 字无空格或 2 段空格汉日文姓名原文（供 Unihan 罗马字发明人比对），含 CJK 机构词时为 null */
  readonly hanziRawClean?: string | null;
  readonly expTokens: ReadonlyArray<string>;
  readonly ascTokens: ReadonlyArray<string>;
}

export interface InventorWordSetKeyEntry {
  readonly exp: string | null;
  readonly asc: string | null;
  readonly coreExp: string | null;
  readonly coreAsc: string | null;
  readonly cjk: string | null;
  readonly cjkAlt?: string | null;
  readonly expTokens: ReadonlyArray<string>;
  readonly ascTokens: ReadonlyArray<string>;
}

/**
 * 预计算申请人侧的无序词集合探针（纯函数，仅依赖 rawAssigneeName 与可选 countryCode）：
 * 若名称含法定后缀、组织/高校词根、非 2～6 实词（含西语/欧陆介词最多 8 词，或 2～5 字纯中日韩人名）或含数字/&，直接返回 null。
 */
export function prepareAssigneeWordSetProbe(
  rawAssigneeName: string,
  countryCode?: string | null,
): AssigneeWordSetProbe | null {
  const withoutCareOf = stripCareOfPrefix(rawAssigneeName);
  const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(withoutCareOf));
  const { hasLegalForm } = stripLegalForms(expandedCleaned, countryCode ?? undefined);
  if (
    hasLegalForm ||
    ORGANIZATIONAL_LEXEME_RE.test(expandedCleaned) ||
    UNIVERSITY_INSTITUTE_RE.test(expandedCleaned)
  ) {
    return null;
  }
  const expTokens = extractPersonTokens(withoutCareOf, 'expanded');
  if (!expTokens || expTokens.length === 0) return null;
  const candCjk = computeCjkCompactPersonKey(expTokens);
  const candCjkAlt = computeCjkReversedPersonKey(expTokens);
  let hanziRawClean: string | null = null;
  if (candCjk) {
    if (CJK_NON_PERSON_ENTITY_RE.test(candCjk)) {
      return null;
    }
    const trimmedHan = withoutCareOf.normalize('NFKC').trim();
    if (
      PURE_HAN_UNSPACED_PERSON_RE.test(trimmedHan) ||
      PURE_HAN_SPACED_PERSON_RE.test(trimmedHan)
    ) {
      hanziRawClean = trimmedHan;
    }
  } else {
    const contentTokens = expTokens.filter((t) => !PERSON_NAME_PARTICLES.has(t));
    const hasTrailingMultiInitials =
      expTokens.length >= 4 &&
      expTokens[expTokens.length - 1]!.length === 1 &&
      expTokens[expTokens.length - 2]!.length === 1;
    if (
      hasTrailingMultiInitials ||
      expTokens.length < 2 ||
      expTokens.length > 8 ||
      contentTokens.length < 2 ||
      contentTokens.length > 6
    ) {
      return null;
    }
  }
  const ascTokens = extractPersonTokens(withoutCareOf, 'ascii') ?? [];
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
    candCjkAlt,
    hanziRawClean,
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
        cjkAlt: computeCjkReversedPersonKey(expTokens),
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
    if (probe.candCjk && keys.cjkAlt && probe.candCjk === keys.cjkAlt) return true;
    if (probe.candCjkAlt && keys.cjk && probe.candCjkAlt === keys.cjk) return true;
    // S1：中日文 2–4 字申请人经 Unihan 拼音/罗马字读音比对本件或同族罗马字发明人
    if (
      probe.hanziRawClean &&
      keys.ascTokens.length >= 2 &&
      (matchesHanziAssigneeToRomanizedInventor(probe.hanziRawClean, keys.ascTokens) ||
        matchesHanziAssigneeToRomanizedInventor(probe.hanziRawClean, keys.expTokens))
    ) {
      return true;
    }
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
 * 2～6 实词纯字母名（含介词最多 8 词）或 2～5 字纯中日韩人名，无法定后缀且无组织/高校词根时，
 * 若词集合（支持中间名首字母、代际后缀与 Unihan 跨文字拼音/罗马字容错）与本件或同族任一发明人一致，判为自然人。
 */
export function matchesAnyInventorWordSet(
  rawAssigneeName: string,
  inventorNames?: ReadonlyArray<string>,
  countryCode?: string | null,
): boolean {
  if (!inventorNames || inventorNames.length === 0) return false;
  const probe = prepareAssigneeWordSetProbe(rawAssigneeName, countryCode);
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
  const commuterNeighbors = CROSS_BORDER_DOMESTIC_LABOR_MARKETS[ownerCountry];
  return commuterNeighbors !== undefined && commuterNeighbors.has(inventorCountry);
}

function isMixedCaseGivenAllCapsSurname(rawName: string): boolean {
  const trimmed = rawName.normalize('NFKC').trim();
  if (!trimmed || trimmed.includes(',') || /[0-9&/()]/u.test(trimmed)) return false;
  const rawToks = trimmed.split(/\s+/u).filter(Boolean);
  if (rawToks.length < 2 || rawToks.length > 5) return false;
  if (!rawToks.every((t) => /^[\p{L}.'’-]+$/u.test(t))) return false;

  const lastTok = rawToks[rawToks.length - 1]!;
  if (!/^(?:\p{Lu}['’])?\p{Lu}{3,}(?:-\p{Lu}{2,})?$/u.test(lastTok)) return false;
  const lastUpperAscii = foldAsciiSimple(lastTok).replace(/[^a-z]/gu, '').toUpperCase();
  const lastLowerAscii = lastUpperAscii.toLowerCase();
  if (
    !lastUpperAscii ||
    isAllConsonantAcronym(lastLowerAscii) ||
    NON_SURNAME_ALLCAPS_TOKENS.has(lastUpperAscii) ||
    INSTITUTIONAL_HEADWORD_TOKENS.has(lastLowerAscii) ||
    COMMA_NON_PERSON_TAIL_TOKENS.has(lastLowerAscii) ||
    INTRINSIC_PERSON_COMMERCIAL_GUARD_TOKENS.has(lastLowerAscii)
  ) {
    return false;
  }

  // M2：任一词为院所/机构词头或意大利 `di` 商号结构时，不进入第 5 层
  const foldedTokens = rawToks.map((t) => cleanPunctuationToSpaces(foldAsciiSimple(t)));
  const expandedTokens = rawToks.map((t) => cleanPunctuationToSpaces(expandMultiLangChars(t)));
  if (isLikelyItalianTradeDiPattern(foldedTokens)) return false;
  for (let i = 0; i < rawToks.length; i += 1) {
    const f = foldedTokens[i]!;
    const e = expandedTokens[i]!;
    if (
      INSTITUTIONAL_HEADWORD_TOKENS.has(f) ||
      INSTITUTIONAL_HEADWORD_TOKENS.has(e) ||
      COMMA_NON_PERSON_TAIL_TOKENS.has(f) ||
      INTRINSIC_PERSON_COMMERCIAL_GUARD_TOKENS.has(f) ||
      COMPOUND_INDUSTRIAL_NON_PERSON_TOKEN_RE.test(f) ||
      COMPOUND_INDUSTRIAL_NON_PERSON_TOKEN_RE.test(e)
    ) {
      return false;
    }
  }

  // M2：首词必须为带点首字母缩写（如 `J. MUELLER`），或为严格 Title Case 且命中 CC0 无歧义常用名表
  const firstTok = rawToks[0]!;
  const isFirstDottedInitial = /^\p{Lu}\.$/u.test(firstTok);
  const isFirstTitleCase = /^\p{Lu}\p{Ll}[\p{Ll}'’-]*(?:-\p{Lu}\p{Ll}+)?$/u.test(firstTok);
  if (!isFirstDottedInitial && !isFirstTitleCase) return false;
  if (isFirstTitleCase) {
    const firstExp = expandedTokens[0]!;
    const firstAsc = foldedTokens[0]!;
    const hyphenParts = firstTok.includes('-')
      ? firstTok.split('-').map((p) => cleanPunctuationToSpaces(foldAsciiSimple(p)))
      : [];
    const firstGivenHit =
      isUnambiguousGivenToken(firstExp) ||
      isUnambiguousGivenToken(firstAsc) ||
      hyphenParts.some((p) => isUnambiguousGivenToken(p));
    if (!firstGivenHit) return false;
  }

  let nonGivenMiddleCount = 0;
  for (let i = 1; i < rawToks.length - 1; i += 1) {
    const tok = rawToks[i]!;
    const folded = foldedTokens[i]!;
    const expanded = expandedTokens[i]!;
    const isTitle = /^\p{Lu}\p{Ll}[\p{Ll}'’-]*(?:-\p{Lu}\p{Ll}+)?$/u.test(tok);
    const isInitial = /^\p{Lu}\.?$/u.test(tok);
    const isParticle = PERSON_NAME_PARTICLES.has(folded);
    const isAllCapsPart =
      /^(?:\p{Lu}['’])?\p{Lu}{2,}(?:-\p{Lu}{2,})?$/u.test(tok) &&
      !NON_SURNAME_ALLCAPS_TOKENS.has(foldAsciiSimple(tok).replace(/[^a-z]/gu, '').toUpperCase());
    if (!isTitle && !isInitial && !isParticle && !isAllCapsPart) {
      return false;
    }
    if (isTitle && !isParticle && !isAnyKnownGivenToken(expanded) && !isAnyKnownGivenToken(folded)) {
      nonGivenMiddleCount += 1;
    }
  }
  if (nonGivenMiddleCount > 0) return false;
  return true;
}

function isIntrinsicNaturalPersonName(
  rawName: string,
  expandedCleaned: string,
  hasLegalForm: boolean,
  isUniversityOrInstitute: boolean,
): boolean {
  if (hasLegalForm || isUniversityOrInstitute) return false;
  const cleanRaw = stripCareOfPrefix(rawName).normalize('NFKC').trim();
  if (!cleanRaw) return false;

  // 层 1：自然人个人信托/受托人/遗产句式（优先于 ORGANIZATIONAL_LEXEME_RE 中的 `trust`，但严禁命中商业金融信托）
  if (PERSONAL_TRUSTEE_RE.test(cleanRaw) && !COMMERCIAL_TRUST_GUARD_RE.test(expandedCleaned)) {
    return true;
  }

  if (ORGANIZATIONAL_LEXEME_RE.test(expandedCleaned)) return false;
  // 日文罗马字商号词守卫：命中日文常见商号后缀词时，不做「看名字猜人」（name_only）
  if (hasJapaneseRomanizedTradeWordInCleaned(expandedCleaned)) return false;
  if (/[0-9&]/u.test(cleanRaw)) return false;

  // 层 2：自然人显式前缀或尾缀称谓/学术工程头衔（如 `Dr. Hans Müller`、`SCHMIDT HANS DIPL ING DR TECHN`）
  if (NATURAL_PERSON_HONORIFIC_PREFIX_RE.test(cleanRaw)) {
    return true;
  }
  if (NATURAL_PERSON_HONORIFIC_SUFFIX_RE.test(expandedCleaned)) {
    const personToks = extractPersonTokens(cleanRaw, 'expanded');
    if (personToks && personToks.length >= 2 && personToks.length <= 7) {
      return true;
    }
  }

  // 层 3：逗号倒置人名（`SURNAME, Given`）
  if (isCommaInvertedPersonName(cleanRaw, false)) {
    return true;
  }

  // S1：纯 2–4 字中日文名称不再无条件判自然人，必须由 matchesAnyInventorWordSet / Step 7 经 Unihan 读音对上罗马字发明人

  // 层 5（M2 收紧）：欧陆/WIPO 典型混合大小写人名排版（`<Given/Initial> <ALL-CAPS SURNAME>`）
  if (isMixedCaseGivenAllCapsSurname(cleanRaw)) {
    return true;
  }

  const expTokens = extractPersonTokens(cleanRaw, 'expanded');
  if (!expTokens || expTokens.length < 2 || expTokens.length > 6) return false;
  if (!expTokens.every((t) => /^[a-z]+$/u.test(t))) return false;
  if (isLikelyItalianTradeDiPattern(expTokens)) return false;

  const ascTokens = extractPersonTokens(cleanRaw, 'ascii') ?? expTokens;
  if (
    expTokens.some(
      (t) =>
        INSTITUTIONAL_HEADWORD_TOKENS.has(t) ||
        COMMA_NON_PERSON_TAIL_TOKENS.has(t) ||
        INTRINSIC_PERSON_COMMERCIAL_GUARD_TOKENS.has(t) ||
        COMPOUND_INDUSTRIAL_NON_PERSON_TOKEN_RE.test(t),
    ) ||
    ascTokens.some(
      (t) =>
        INSTITUTIONAL_HEADWORD_TOKENS.has(t) ||
        COMPOUND_INDUSTRIAL_NON_PERSON_TOKEN_RE.test(t),
    )
  ) {
    return false;
  }

  const contentTokens = expTokens.filter((t) => !PERSON_NAME_PARTICLES.has(t));
  const multiTokens = contentTokens.filter((t) => t.length >= 2);
  if (multiTokens.length < 2 || multiTokens.length > 4) return false;

  const hasGivenNameHit =
    expTokens.some((t) => isUnambiguousGivenToken(t)) ||
    ascTokens.some((t) => isUnambiguousGivenToken(t));

  // M3：统计除已知名字、介词和单字母缩写以外的多字母实词（即姓氏候选词），
  // 拦截个体商号（`人名 + 商号`，如 `KOWALSKI JAN AKPOL`、`BASSO FRANCESCO LAVORAZIONI MECC`、`PIEKARSKI TOMASZ STRONG PC`）
  const nonGivenMultiTokens: string[] = [];
  for (let i = 0; i < expTokens.length; i += 1) {
    const expTok = expTokens[i]!;
    const ascTok = ascTokens[i] ?? expTok;
    if (expTok.length < 2 || PERSON_NAME_PARTICLES.has(expTok)) continue;
    if (!isAnyKnownGivenToken(expTok) && !isAnyKnownGivenToken(ascTok)) {
      nonGivenMultiTokens.push(expTok);
    }
  }
  if (
    nonGivenMultiTokens.some(
      (t) => isAllConsonantAcronym(t) || (expTokens.length >= 3 && t.length < 3),
    )
  ) {
    return false;
  }

  // 层 6：含中间/尾部单字母缩写（如 `John A. Smith`、`BURTNER GEOFFREY K`、`Prakash V L Telugu Bhanu`）
  const singleIndices: number[] = [];
  for (let i = 0; i < expTokens.length; i += 1) {
    if (expTokens[i]!.length === 1) singleIndices.push(i);
  }
  const multiLen3Count = contentTokens.filter((t) => t.length >= 3).length;
  if (
    singleIndices.length === 1 &&
    singleIndices[0]! >= 1 &&
    multiLen3Count >= 2 &&
    (multiTokens.length === 2 || nonGivenMultiTokens.length <= 1) &&
    (/\b\p{Lu}\./u.test(cleanRaw) || hasGivenNameHit)
  ) {
    return true;
  }
  if (
    singleIndices.length === 2 &&
    singleIndices[0]! >= 1 &&
    singleIndices[1]! < expTokens.length - 1 &&
    hasGivenNameHit &&
    multiLen3Count >= 2 &&
    multiTokens.length <= 3
  ) {
    return true;
  }

  // 层 7（M3 + M6）：纯拉丁名且命中 CC0 常用名表，要求除名字以外至多 1 个像姓的词（出现额外商号词直接拒判）
  const hasTrailingDoubleInitial =
    expTokens.length >= 2 &&
    expTokens[expTokens.length - 1]!.length === 1 &&
    expTokens[expTokens.length - 2]!.length === 1;
  if (
    hasGivenNameHit &&
    multiLen3Count >= 2 &&
    nonGivenMultiTokens.length <= 1 &&
    singleIndices.length <= 2 &&
    !hasTrailingDoubleInitial
  ) {
    return true;
  }

  return false;
}

function matchesUniversityOrInstituteText(
  expandedCleaned: string,
  stripped: string,
  asciiStripped: string,
  hasNonprofitPublicLegalForm: boolean,
): boolean {
  if (hasNonprofitPublicLegalForm) return true;
  if (UNIVERSITY_INSTITUTE_RE.test(expandedCleaned) || UNIVERSITY_INSTITUTE_RE.test(stripped)) {
    return true;
  }
  if (
    (STANDALONE_NONPROFIT_FOUNDATION_RE.test(stripped) ||
      STANDALONE_NONPROFIT_FOUNDATION_RE.test(expandedCleaned)) &&
    !COMMERCIAL_FOUNDATION_GUARD_RE.test(expandedCleaned)
  ) {
    return true;
  }
  if (
    NONPROFIT_RESEARCH_INITIATIVE_ORG_RE.test(stripped) ||
    NONPROFIT_RESEARCH_INITIATIVE_ORG_RE.test(expandedCleaned)
  ) {
    return true;
  }
  if (hasFuzzyAcademicHeadword(expandedCleaned) || hasFuzzyAcademicHeadword(stripped)) {
    return true;
  }
  if (isKnownRorNonCompanyName(asciiStripped) || isKnownRorNonCompanyName(stripped)) {
    return true;
  }
  return false;
}

function hasForeignInventorConcentration(
  resolvedCountry: string,
  inventorCountries?: ReadonlyArray<InventorCountryCount>,
  minForeignNumerator = 3,
  minForeignDenominator = 5,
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
  return total >= 2 && foreign * minForeignDenominator >= total * minForeignNumerator;
}

function hasStrictJurisdictionForeignConcentration(
  resolvedCountry: string,
  inventorCountries?: ReadonlyArray<InventorCountryCount>,
): boolean {
  // M4：卢森堡已通过 CROSS_BORDER_DOMESTIC_LABOR_MARKETS 将 FR/BE/DE 视作本土通勤劳动力，
  // 所有严格离岸地（含 LU）统一按 >= 60% 外籍发明人占比判定壳。
  return hasForeignInventorConcentration(resolvedCountry, inventorCountries, 3, 5);
}

function normalizeCountrySet(
  countries?: ReadonlySet<string> | ReadonlyArray<string>,
): ReadonlySet<string> | null {
  if (!countries) return null;
  const out = new Set<string>();
  for (const raw of countries) {
    const cc = normalizeIso2CountryCode(raw);
    if (cc) out.add(cc);
  }
  return out.size > 0 ? out : null;
}

/**
 * M4 辅助函数：检查 CH/NL/IE 主体是否落在「零本土发明人 + 全外籍来自邻国」且需由同族共同申请人佐证的极小候选集。
 * 若命中则返回外籍头名国别（如 `IT`/`FR`/`DE`/`BE`/`GB`），供 Step 8d-1 定向批量查询同族共同申请人；否则返回 null。
 */
export function findHoldingZeroDomesticNeighborOnlyCountry(
  resolvedCountry: string,
  inventorCountries?: ReadonlyArray<InventorCountryCount>,
): string | null {
  const ownerCc = normalizeIso2CountryCode(resolvedCountry) ?? resolvedCountry.trim().toUpperCase();
  if (!ownerCc || !SHELL_JURISDICTIONS_HOLDING.has(ownerCc) || !inventorCountries || inventorCountries.length === 0) {
    return null;
  }
  const neighbors = HOLDING_JURISDICTION_NEIGHBORS[ownerCc];
  if (!neighbors) return null;
  let total = 0;
  let strictDomestic = 0;
  let topForeign = 0;
  let topForeignCc: string | null = null;
  let hasNonNeighborForeign = false;
  for (const entry of inventorCountries) {
    const count = Math.max(0, Math.trunc(Number(entry.inventor_count || 0)));
    if (count <= 0) continue;
    total += count;
    const cc = normalizeIso2CountryCode(entry.country_code);
    if (!cc) continue;
    if (cc === ownerCc) {
      strictDomestic += count;
    } else {
      if (!neighbors.has(cc)) {
        hasNonNeighborForeign = true;
      }
      if (count > topForeign || (count === topForeign && topForeignCc !== null && cc < topForeignCc)) {
        topForeign = count;
        topForeignCc = cc;
      }
    }
  }
  if (
    strictDomestic === 0 &&
    !hasNonNeighborForeign &&
    total >= 5 &&
    topForeign >= 3 &&
    topForeign * 5 >= total * 3
  ) {
    return topForeignCc;
  }
  return null;
}

function hasZeroDomesticForeignDominantInventors(
  resolvedCountry: string,
  inventorCountries: ReadonlyArray<InventorCountryCount> | undefined,
  hasIndependentSignalForCountry: (topForeignCc: string) => boolean,
): boolean {
  const ownerCc = normalizeIso2CountryCode(resolvedCountry) ?? resolvedCountry.trim().toUpperCase();
  if (!ownerCc || !inventorCountries || inventorCountries.length === 0) return false;
  const neighbors = HOLDING_JURISDICTION_NEIGHBORS[ownerCc];
  let total = 0;
  let strictDomestic = 0;
  let topForeign = 0;
  let topForeignCc: string | null = null;
  let allForeignFromNeighbors = neighbors !== undefined;
  let hasAnyForeign = false;
  for (const entry of inventorCountries) {
    const count = Math.max(0, Math.trunc(Number(entry.inventor_count || 0)));
    if (count <= 0) continue;
    total += count;
    const cc = normalizeIso2CountryCode(entry.country_code);
    if (!cc) continue;
    if (cc === ownerCc) {
      strictDomestic += count;
    } else {
      hasAnyForeign = true;
      if (!neighbors || !neighbors.has(cc)) {
        allForeignFromNeighbors = false;
      }
      if (count > topForeign || (count === topForeign && topForeignCc !== null && cc < topForeignCc)) {
        topForeign = count;
        topForeignCc = cc;
      }
    }
  }
  if (
    !(
      strictDomestic === 0 &&
      hasAnyForeign &&
      topForeignCc !== null &&
      total >= 5 &&
      topForeign >= 3 &&
      topForeign * 5 >= total * 3
    )
  ) {
    return false;
  }
  // M4：CH/NL/IE 的零本土分支，当外籍发明人全部来自邻国时不触发，
  // 除非另有一个独立信号（软壳词、法定形式与著录国错配、同族共同申请人在该国）。
  if (allForeignFromNeighbors) {
    return hasIndependentSignalForCountry(topForeignCc);
  }
  return true;
}

/**
 * B1 辅助函数：遍历全部 raw_name_variants，检测是否任一写法带商业营利法定形式并返回其规范代码。
 * 与 stripLegalForms 单一真源，供导入器 Step 8d 对 natural_person 行复核降级使用。
 */
export function detectCommercialLegalFormFromVariants(
  rawNameVariants?: ReadonlyArray<string>,
  resolvedCountry?: string | null,
): string | null {
  if (!rawNameVariants || rawNameVariants.length === 0) return null;
  const normalizedCc = normalizeCountryCode(resolvedCountry);
  for (const raw of rawNameVariants) {
    if (!raw?.trim()) continue;
    const parts = splitParentheticalAliases(stripCareOfPrefix(raw));
    for (let i = 0; i < parts.length; i += 1) {
      const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(parts[i]!));
      const stripRes = stripLegalForms(expandedCleaned, normalizedCc);
      if (stripRes.hasCommercialLegalForm && stripRes.legalFormCode) {
        return stripRes.legalFormCode;
      }
    }
  }
  return null;
}

/**
 * 统一判定名称（及全部原始变体）是否属于高校、科研院所或公立非采购机构（导入侧与读侧单一真源，严格与写法顺序无关）。
 * M1/M2：任一写法含商业营利法律形式（GmbH / AG / S.A. / Inc. / Ltd. / 株式会社等）时一律不算院所；
 * 法定非营利/公益形式（gGmbH / gemeinnützige GmbH / 公益社団法人 / e.V.）不触发商业否决。
 */
export function isUniversityOrInstituteAssignee(
  nameNorm: string,
  rawNameVariants?: ReadonlyArray<string>,
  knownHasCommercialLegalForm?: boolean,
  resolvedCountry?: string | null,
): boolean {
  let anyCommercialLegalForm = knownHasCommercialLegalForm === true;
  const normalizedCc = normalizeCountryCode(resolvedCountry);
  const asciiNameNorm = cleanPunctuationToSpaces(foldAsciiSimple(nameNorm));
  let anyInstituteMatch = matchesUniversityOrInstituteText(nameNorm, nameNorm, asciiNameNorm, false);

  if (rawNameVariants && rawNameVariants.length > 0) {
    for (const raw of rawNameVariants) {
      if (!raw?.trim()) continue;
      const parts = splitParentheticalAliases(stripCareOfPrefix(raw));
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i]!;
        const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(part));
        const stripRes = stripLegalForms(expandedCleaned, normalizedCc);
        if (stripRes.hasCommercialLegalForm) {
          anyCommercialLegalForm = true;
        }
        const asciiCleaned = cleanPunctuationToSpaces(foldAsciiSimple(part));
        const asciiStripped = stripLegalForms(asciiCleaned, normalizedCc).stripped;
        if (
          matchesUniversityOrInstituteText(
            expandedCleaned,
            stripRes.stripped,
            asciiStripped,
            stripRes.hasNonprofitPublicLegalForm,
          )
        ) {
          anyInstituteMatch = true;
        }
      }
    }
  }

  return !anyCommercialLegalForm && anyInstituteMatch;
}

/**
 * 读侧与导入侧共用的非企业主体（高校科研院所或固有自然人）确定性复核入口（M2：遍历全部写法，与顺序无关）。
 */
export function isNonCorporateAssigneeCandidate(
  nameNorm: string,
  rawNameVariants?: ReadonlyArray<string>,
  resolvedCountry?: string | null,
  knownHasCommercialLegalForm?: boolean,
  totalPubCount?: number | null,
): { readonly isNonCorporate: boolean; readonly kind: 'university_institute' | 'natural_person' | null } {
  if (
    isUniversityOrInstituteAssignee(
      nameNorm,
      rawNameVariants,
      knownHasCommercialLegalForm,
      resolvedCountry,
    )
  ) {
    return { isNonCorporate: true, kind: 'university_institute' };
  }

  // 高产量保护：仅凭名字猜测（name_only）且累计公开专利数 >= 30 时，不判定为自然人
  if (isBlockedByHighVolumeNameOnlyGuard(totalPubCount)) {
    return { isNonCorporate: false, kind: null };
  }

  const variants = (rawNameVariants ?? []).map((v) => v?.trim() ?? '').filter(Boolean);
  const candidatesToCheck = variants.length > 0 ? variants : nameNorm.trim() ? [nameNorm.trim()] : [];
  if (candidatesToCheck.length === 0) {
    return { isNonCorporate: false, kind: null };
  }

  const normalizedCc = normalizeCountryCode(resolvedCountry);
  let anyLegalForm = knownHasCommercialLegalForm === true;
  let anyOrgLexeme = false;
  let anyPersonalTrustee = false;
  let anyIntrinsicNaturalPerson = false;

  for (const raw of candidatesToCheck) {
    const primaryRaw = splitParentheticalAliases(stripCareOfPrefix(raw))[0] ?? raw;
    const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(primaryRaw));
    const { hasLegalForm } = stripLegalForms(expandedCleaned, normalizedCc);
    if (hasLegalForm) {
      anyLegalForm = true;
      break;
    }
    if (PERSONAL_TRUSTEE_RE.test(primaryRaw) && !COMMERCIAL_TRUST_GUARD_RE.test(expandedCleaned)) {
      anyPersonalTrustee = true;
      continue;
    }
    if (
      ORGANIZATIONAL_LEXEME_RE.test(expandedCleaned) ||
      hasJapaneseRomanizedTradeWordInCleaned(expandedCleaned)
    ) {
      anyOrgLexeme = true;
      continue;
    }
    if (isIntrinsicNaturalPersonName(primaryRaw, expandedCleaned, false, false)) {
      anyIntrinsicNaturalPerson = true;
    }
  }

  if (!anyLegalForm && !anyOrgLexeme && (anyPersonalTrustee || anyIntrinsicNaturalPerson)) {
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
  /** M4：可选同族共同申请企业所在国别（用于 CH/NL/IE 零本土全邻国发明人分支的独立信号佐证） */
  readonly familyCoAssigneeCountries?: ReadonlySet<string> | ReadonlyArray<string>;
}

export interface FullTableShellEvaluationResult {
  readonly isShellCandidate: boolean;
  readonly entityKind: PatentEntityKind;
  readonly reason:
    | 'strong_keyword'
    | 'strict_jurisdiction_foreign_ratio'
    | 'holding_jurisdiction_soft_keyword_foreign_ratio'
    | 'holding_jurisdiction_zero_domestic_foreign_dominant'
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
    const parts = splitParentheticalAliases(stripCareOfPrefix(raw));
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
 *  - 分支 2（严格离岸管辖地）：LU（FR/BE/DE 计入本土通勤）及 IM/JE/GG（GB 计入本土）等严格离岸地要求外籍占比 >= 60% → ip_holding_shell；
 *  - 分支 3（常见控股地 CH/NL/IE）：
 *      3a. name_norm 含软控股词且外籍占比 >= 60%（CH 的 DE/FR/IT/AT/LI 计入本土通勤）→ ip_holding_shell；
 *      3b. 本国发明人严格为 0 且总人次 >= 5、单一外国 >= 3 且 >= 60%；若外籍全部来自邻国则必须另有独立信号（软壳词/法定形式国别错配/同族共同申请人在该国）→ ip_holding_shell；
 *  - 分支 4（跨国控股名地错配）：名称显式含控股管辖地且与著录国别不同、发明人对两地均呈 >= 60% 外籍集中 → ip_holding_shell；
 *  - 分支 5（R4 法定后缀国别错配 + 窄控股词）→ ip_holding_shell；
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

  const normalizedCountry = normalizeCountryCode(input.resolvedCountry);

  // M2：无论历史 entity_kind 是 corporate / ip_holding_shell / university_institute，
  // 均按全部 raw_name_variants 重新确定性判定（有商业营利法律形式即否决院所，不粘住旧标记）。
  const knownCommercial =
    input.hasLegalForm === true && isCommercialLegalFormCode(input.legalFormCode);
  if (
    isUniversityOrInstituteAssignee(
      input.nameNorm,
      input.rawNameVariants,
      knownCommercial,
      normalizedCountry,
    )
  ) {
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

  const hasForeignRatio = hasForeignInventorConcentration(
    normalizedCountry,
    input.inventorCountries,
  );

  if (
    SHELL_JURISDICTIONS_STRICT.has(normalizedCountry) &&
    hasStrictJurisdictionForeignConcentration(normalizedCountry, input.inventorCountries)
  ) {
    return {
      isShellCandidate: true,
      entityKind: 'ip_holding_shell',
      reason: 'strict_jurisdiction_foreign_ratio',
    };
  }

  if (SHELL_JURISDICTIONS_HOLDING.has(normalizedCountry)) {
    const hasSoftShellWord = SHELL_SOFT_HOLDING_RE.test(input.nameNorm);
    if (hasSoftShellWord && hasForeignRatio) {
      return {
        isShellCandidate: true,
        entityKind: 'ip_holding_shell',
        reason: 'holding_jurisdiction_soft_keyword_foreign_ratio',
      };
    }
    const familyCoSet = normalizeCountrySet(input.familyCoAssigneeCountries);
    const hasLegalMismatch = hasLegalFormCountryMismatch(
      input.legalFormCode,
      normalizedCountry,
      input.rawNameVariants,
    );
    if (
      hasZeroDomesticForeignDominantInventors(
        normalizedCountry,
        input.inventorCountries,
        (topForeignCc) =>
          hasSoftShellWord ||
          hasLegalMismatch ||
          Boolean(familyCoSet && familyCoSet.has(topForeignCc)),
      )
    ) {
      return {
        isShellCandidate: true,
        entityKind: 'ip_holding_shell',
        reason: 'holding_jurisdiction_zero_domestic_foreign_dominant',
      };
    }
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

  // R4：法定后缀专属荷兰/卢森堡/瑞典等法域而著录国别错配、带窄控股词且含非专属国发明人 → 识别为壳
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
  const rawWithoutCareOf = stripCareOfPrefix(rawName);
  const parts = splitParentheticalAliases(rawWithoutCareOf);
  const primaryRaw = parts[0] ?? rawWithoutCareOf;

  const expandedCleaned = cleanPunctuationToSpaces(expandMultiLangChars(primaryRaw));
  const {
    stripped: nameNormRaw,
    legalFormCode,
    hasLegalForm,
    hasCommercialLegalForm: primaryCommercialLegalForm,
    hasNonprofitPublicLegalForm,
    isDepartmentOfCommercialEntity,
    dbaAliasRaw,
  } = stripLegalForms(expandedCleaned, resolvedCountry);
  const nameNorm = nameNormRaw || expandedCleaned || 'unknown';

  const asciiCleaned = cleanPunctuationToSpaces(foldAsciiSimple(primaryRaw));
  const { stripped: asciiNormRaw } = stripLegalForms(asciiCleaned, resolvedCountry);
  const asciiCandidate = asciiNormRaw || asciiCleaned;
  const nameNormAsciiFold =
    asciiCandidate && asciiCandidate !== nameNorm ? asciiCandidate : null;

  let anyCommercialLegalForm = primaryCommercialLegalForm;
  let anyAliasInstituteMatch = false;
  const aliasNorms: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    const aliasCleaned = cleanPunctuationToSpaces(expandMultiLangChars(parts[i]!));
    const aliasStrip = stripLegalForms(aliasCleaned, resolvedCountry);
    if (aliasStrip.hasCommercialLegalForm) {
      anyCommercialLegalForm = true;
    }
    const aliasAsciiStripped = stripLegalForms(
      cleanPunctuationToSpaces(foldAsciiSimple(parts[i]!)),
      resolvedCountry,
    ).stripped;
    if (
      matchesUniversityOrInstituteText(
        aliasCleaned,
        aliasStrip.stripped,
        aliasAsciiStripped,
        aliasStrip.hasNonprofitPublicLegalForm,
      )
    ) {
      anyAliasInstituteMatch = true;
    }
    if (aliasStrip.stripped && aliasStrip.stripped !== nameNorm && !aliasNorms.includes(aliasStrip.stripped)) {
      aliasNorms.push(aliasStrip.stripped);
    }
  }
  if (dbaAliasRaw) {
    const dbaStripped = stripLegalForms(dbaAliasRaw, resolvedCountry).stripped;
    if (dbaStripped && dbaStripped !== nameNorm && !aliasNorms.includes(dbaStripped)) {
      aliasNorms.push(dbaStripped);
    }
  }

  const groupBrandStem = computeGroupBrandStem(nameNorm);
  const compactPrefix = nameNorm.replace(/[^a-z0-9\p{L}\p{N}]+/gu, '').slice(0, 4) || 'unk';
  const blockingKey = `${resolvedCountry || 'XX'}:${compactPrefix}`.slice(0, 16);

  const isUniversityOrInstitute =
    !anyCommercialLegalForm &&
    (matchesUniversityOrInstituteText(
      expandedCleaned,
      nameNorm,
      asciiCandidate,
      hasNonprofitPublicLegalForm,
    ) ||
      anyAliasInstituteMatch);

  const matchedInventorWordSet = matchesAnyInventorWordSet(
    primaryRaw,
    options.inventorNames,
    resolvedCountry,
  );

  // B1：严格区分强证据自然人（本件发明人比对 / 自报）与纯看名字猜测（name_only），
  // 合并字典行时只有强证据可粘住并压过其他写法上的商业法定形式。
  const strongInventorNaturalPerson =
    !isUniversityOrInstitute &&
    !hasLegalForm &&
    !ORGANIZATIONAL_LEXEME_RE.test(expandedCleaned) &&
    Boolean(options.matchesPublicationInventor || matchedInventorWordSet);
  const strongSelfAssignedNaturalPerson =
    !strongInventorNaturalPerson &&
    !isUniversityOrInstitute &&
    !hasLegalForm &&
    !ORGANIZATIONAL_LEXEME_RE.test(expandedCleaned) &&
    Boolean(options.isSelfAssigned);
  const nameOnlyNaturalPerson =
    !strongInventorNaturalPerson &&
    !strongSelfAssignedNaturalPerson &&
    !isBlockedByHighVolumeNameOnlyGuard(options.totalPubCount) &&
    !isUniversityOrInstitute &&
    !hasLegalForm &&
    isIntrinsicNaturalPersonName(
      primaryRaw,
      expandedCleaned,
      hasLegalForm,
      isUniversityOrInstitute,
    );

  const isNaturalPerson =
    strongInventorNaturalPerson || strongSelfAssignedNaturalPerson || nameOnlyNaturalPerson;
  const naturalPersonSource: NaturalPersonSource | null = strongInventorNaturalPerson
    ? 'inventor_match'
    : strongSelfAssignedNaturalPerson
      ? 'self_assigned'
      : nameOnlyNaturalPerson
        ? 'name_only'
        : null;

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
  const hasSoftShellWord = SHELL_SOFT_HOLDING_RE.test(expandedCleaned);
  const hasLegalMismatch = hasLegalFormCountryMismatch(legalFormCode, resolvedCountry, [primaryRaw]);
  const familyCoSet = normalizeCountrySet(options.familyCoAssigneeCountries);

  const isShellCandidate =
    !isNaturalPerson &&
    !isUniversityOrInstitute &&
    (strongShellHit ||
      (SHELL_JURISDICTIONS_STRICT.has(resolvedCountry) &&
        hasStrictJurisdictionForeignConcentration(resolvedCountry, options.inventorCountries)) ||
      (SHELL_JURISDICTIONS_HOLDING.has(resolvedCountry) &&
        ((hasSoftShellWord &&
          hasForeignInventorConcentration(resolvedCountry, options.inventorCountries)) ||
          hasZeroDomesticForeignDominantInventors(
            resolvedCountry,
            options.inventorCountries,
            (topForeignCc) =>
              hasSoftShellWord ||
              hasLegalMismatch ||
              Boolean(familyCoSet && familyCoSet.has(topForeignCc)),
          ))) ||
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
    naturalPersonSource,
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
  /**
   * 仅作接口向后兼容保留（如 42501 缺权限 / 42P01 缺表时装载器可能传入旧值）。
   * 因 `patent.assignee_dict` 未保存来源帧完整性与在营血缘，无法核验工商主档时按 fail-closed 原则
   * 不再采信无血缘历史记录推动 R3 或回写 `matched_registry_*`。
   */
  readonly existingRegistryMatch?: {
    readonly inferredOperatingCountry: string | null;
    readonly secondaryOperatingCountry?: string | null;
    readonly shellPenetrationMethod?: ShellPenetrationMethod | null;
    readonly jurisdiction: string | null;
    readonly entityName: string | null;
    readonly city: string | null;
  } | null;
}

export interface GroupOperatingCountrySummary {
  readonly groupBrandStem: string;
  readonly resolvedCountry: string;
  readonly totalPubCount: number;
}

/**
 * `public.registry_entity.scheme` 与 `patent.assignee_dict.matched_registry_jurisdiction`
 * 统一字符宽度上限（按 PostgreSQL `char_length` 字符数计，绝不静默截短）。
 */
export const PATENT_MATCHED_REGISTRY_JURISDICTION_MAX_LENGTH = 40;

const VALID_REGISTRY_SCHEME_RE = /^[a-z0-9_]{2,40}$/u;
const EXCLUDED_NON_REGISTRY_SCHEME_RE =
  /(?:^|_)(?:assoc|association|directory|trade_fair|exhibitor|member|leis?|gleif[a-z0-9]*|candidates?|subset|partial)(?:_|$)/u;

const KNOWN_REGISTRY_SCHEME_COUNTRY_PREFIXES: Readonly<Record<string, string>> = {
  us: 'US',
  de: 'DE',
  gb: 'GB',
  uk: 'GB',
  fr: 'FR',
  it: 'IT',
  nl: 'NL',
  es: 'ES',
  mx: 'MX',
  ch: 'CH',
  at: 'AT',
  be: 'BE',
  se: 'SE',
  pl: 'PL',
  ca: 'CA',
  jp: 'JP',
  ie: 'IE',
  lu: 'LU',
  au: 'AU',
  br: 'BR',
  dk: 'DK',
  no: 'NO',
  fi: 'FI',
  cz: 'CZ',
  sk: 'SK',
  hu: 'HU',
  pt: 'PT',
  kr: 'KR',
  cn: 'CN',
  sg: 'SG',
  nz: 'NZ',
};

function isSchemeCountryCompatible(normalizedScheme: string, countryCode: string): boolean {
  const prefixMatch = normalizedScheme.match(/^([a-z]{2})_/u);
  if (!prefixMatch) return true;
  const prefix = prefixMatch[1]!;
  if (prefix === 'xx') return false;
  const expectedCountry = KNOWN_REGISTRY_SCHEME_COUNTRY_PREFIXES[prefix];
  if (!expectedCountry) return true;
  return expectedCountry === countryCode;
}

/** 判断 scheme 是否为合法且符合法定企业登记册口径的标识（排除协会/名录目录、LEI/GLEIF 对齐源、子集/候选投影及超宽标识）。 */
export function isEligibleCorporateRegistryScheme(scheme: string | null | undefined): boolean {
  if (!scheme) return false;
  const normalized = scheme.trim().toLowerCase();
  if (!VALID_REGISTRY_SCHEME_RE.test(normalized)) return false;
  if (Array.from(normalized).length > PATENT_MATCHED_REGISTRY_JURISDICTION_MAX_LENGTH) {
    return false;
  }
  return !EXCLUDED_NON_REGISTRY_SCHEME_RE.test(normalized);
}

export interface RegistryEntityCandidate {
  /** 登记体系标识（对应 `public.registry_entity.scheme`，最长 40 字符）。 */
  readonly jurisdiction: string;
  readonly name: string;
  readonly nameNorm: string;
  readonly country: string;
  readonly city: string | null;
  /** 可选官方登记号（与 jurisdiction 联合用于同实体去重与多法人歧义判定）。 */
  readonly regNumber?: string | null;
  /** 可选工商结构化法定形式（对应 `public.registry_entity.legal_form`）。 */
  readonly legalForm?: string | null;
  /** 可选查询目标原词干 `stem_key`，用于按 `(country, targetStem)` 隔离候选桶，限制跨桶污染。 */
  readonly targetStem?: string;
}

export interface ResolveShellPenetrationsOptions {
  /**
   * 本次是否已完成对平台工商主档的有效读取（默认 true）。
   * 为 false 时按 fail-closed 原则不产出无血缘工商归属证明，亦不凭历史记录推动 R3。
   */
  readonly registryLookupAvailable?: boolean;
  /**
   * 因单桶超过候选上限而无法证明唯一性的 `${country}|${groupBrandStem}` 键集合；
   * 命中时按 fail-closed 原则不自动填入。
   */
  readonly truncatedRegistryBuckets?: ReadonlySet<string>;
}

export interface ShellRegistryLookupTarget {
  readonly country: string;
  readonly groupBrandStem: string;
  readonly stemFolded: string;
  readonly matchTokens: readonly string[];
  readonly isCjk: boolean;
}

export interface NormalizedRegistryCandidateName {
  readonly stripped: string;
  readonly folded: string;
}

// 只转换原名确实带变音符的位置，不能把普通英文或荷兰文的 oe/ae/ue 当成变音符。
function withoutRegistryUmlauts(raw: string): string {
  return raw.replace(/[äöü]/giu, (letter) => letter.normalize('NFD')[0]!);
}

// 同步去除北欧附加符（ø→o, å→a）与德语变音符，供跨拼写竞品歧义核验（如 Ångström ↔ Aangstrom / Angstrom）。
function withoutRegistryNordicAndUmlauts(raw: string): string {
  return raw.replace(/[äöüøå]/giu, (letter) => {
    if (letter === 'ø') return 'o';
    if (letter === 'Ø') return 'O';
    return letter.normalize('NFD')[0]!;
  });
}

function shellRegistryAlternates(shell: ShellPenetrationAssigneeInput): Set<string> {
  const alternatives = new Set<string>();
  const options = { countryCode: shell.resolvedCountry };
  for (const variant of shell.rawNameVariants ?? []) {
    const raw = variant.normalize('NFC');
    if (normalizePatentAssignee(raw, options).groupBrandStem !== shell.groupBrandStem) continue;
    for (const plain of [withoutRegistryUmlauts(raw), withoutRegistryNordicAndUmlauts(raw)]) {
      if (plain === raw) continue;
      const stem = normalizePatentAssignee(plain, options).groupBrandStem;
      if (stem && stem !== shell.groupBrandStem) alternatives.add(stem);
    }
  }
  return alternatives;
}

/**
 * 工商名称与专利词干跨语种精确对齐用 ASCII 辅键：
 * 除 `foldAsciiSimple` 的辅音后 ae/oe/ue 折叠外，同步折叠词首变音展开（如 `oesterreich` ↔ `osterreich`），
 * 仅用于 SQL 预过滤召回，不能证明归属。
 */
export function foldRegistryComparisonKey(input: string): string {
  return foldAsciiSimple(input)
    .replace(/(^|\s)(ae|oe|ue)/gu, (_, lead: string, pair: string) => `${lead}${pair[0]}`)
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * 以与专利申请人一致的多语种展开 + 分国别法定前后缀剥离规则规范化工商登记名称：
 *  1. 优先规范化原始登记名 `name`（避免 `frame-normalize` 预剥后缀导致 `The ` 未剥，或
 *     `raw-entity-envelope` 预先丢失德语变音符 `ü→u` 导致与 `mueller` 失配）；仅 `name` 为空时回退 `nameNorm`；
 *  2. 传入 `countryCode` 调用 `stripLegalForms`，确保法语 `SAS/SARL/...`、爱尔兰 `DAC` 等按法域剥离；
 *  3. 对法人登记名统一剥离句首冠词 `The `（与专利壳侧对称）。
 */
export function normalizeRegistryCandidateName(
  name: string,
  nameNorm: string,
  countryCode: string,
): NormalizedRegistryCandidateName {
  const rawSource = (name.trim() || nameNorm.trim()).normalize('NFC');
  const strip = (raw: string): string => {
    const expanded = cleanPunctuationToSpaces(expandMultiLangChars(raw));
    return stripLegalForms(expanded, countryCode).stripped.replace(/^the\s+(?=\S{3,})/u, '').trim();
  };
  const stripped = strip(rawSource);
  const plain = withoutRegistryUmlauts(rawSource);
  return { stripped, folded: plain === rawSource ? '' : strip(plain) };
}

const REGISTRY_ESTATE_EXECUTOR_PREFIX_RE =
  /^\s*(?:estate|heirs|executor|administrat(?:or|rix))\s+of\s+/iu;

// 德国商事两合实业形态（如 `Diehl Stiftung & Co. KG`），需与纯民法基金会 `Stiftung` 区分。
const REGISTRY_GERMAN_COMMERCIAL_STIFTUNG_CO_KG_RE =
  /\bstiftung\s*(?:(?:&|und|u|and)\s+|\s+)co\s+(?:kgaa|kg|ohg)$/u;

// 在 `stripLegalForms` 剥离之前拦截德国复合两合中的持股/管理/IP/金融载体（保留 Betrieb/Maschinenbau KG 等实业两合，覆盖正序与倒序）。
const REGISTRY_GERMAN_COMPOUND_NON_OPERATING_MODIFIER_SRC =
  '(?:[a-z]+\\s+){0,1}(?:holdings?|holdco|ip|ipco|patents?|patente|patentverwertungs?\\w*|lizenz\\w*|licen[cs]\\w*|royalt\\w*|verwaltungs?\\w*|beteiligungs?\\w*|vermoegens\\w*|treuhand\\w*|finanz\\w*|invest\\w*|fonds?\\w*|kapital\\w*|stiftungs?\\w*|besitz\\w*)(?:\\s+[a-z]+)?';
const REGISTRY_GERMAN_COMPOUND_NON_OPERATING_KG_RE = new RegExp(
  `(?:\\b(?:gmbh|ag|se|ug|mbh)\\s*(?:(?:&|und|u|and)\\s+|\\s+)co\\s+${REGISTRY_GERMAN_COMPOUND_NON_OPERATING_MODIFIER_SRC}\\s+(?:kgaa|kg|ohg)|(?:^|\\s)(?:(?:&|und|u|and)\\s+)?co\\s+${REGISTRY_GERMAN_COMPOUND_NON_OPERATING_MODIFIER_SRC}\\s+(?:kgaa|kg|ohg)\\s+(?:gmbh|ag|se|ug|mbh))$`,
  'u',
);

// 在 `stripLegalForms` 剥离之前拦截 ELF 映射为 commercial 但实际为担保/基金/非营利/集体投资的法定形式。
const REGISTRY_PRE_STRIP_NON_OPERATING_LEGAL_FORM_RE =
  /(?:^|\s)(?:limited\s+by\s+guarantee|ltd\s+by\s+guar(?:antee)?|community\s+interest\s+company|charitable\s+incorporated\s+organi[sz]ation|investment\s+limited\s+partnership|private\s+fund\s+limited\s+partnership|limited\s+partnership\s+for\s+collective\s+investments?|kollektive\s+kapitalanlagen|placements?\s+collectifs?|collective\s+investments?|investment\s+company\s+with\s+variable\s+capital|non\s*profit|not\s+for\s+profit|low\s+profit\s+limited\s+liability\s+company|reit\s+aktiengesellschaft)(?:\s|$)/u;

// 结构化 `registry_entity.legal_form` 的明确非商业/个体户/非营利/基金/担保/海外分支拦截表。
const REGISTRY_REJECTED_STRUCTURED_LEGAL_FORM_RE =
  /(?:^|\s)(?:entrepreneur\s+individuel|sole\s+prop(?:rietorship)?|sole\s+trader|einzelunternehmen|einzelkaufmann|eenmanszaak|ditta\s+individuale|autonomo|natural\s+person|personne\s+physique|individual|mei|empresario\s+individual|ind|e\s+k|e\s+kfm|e\s+kfr|non\s*profit|not\s+for\s+profit|low\s+profit|charit(?:y|able)|cio|scio|clg|cic|limited\s+by\s+guarantee|ltd\s+by\s+guar(?:antee)?|by\s+guarantee|community\s+interest|ggmbh|gug|gemeinnuetzig\w*|gemeinnutzig\w*|e\s+v|ev|verein|stichting|stiftelse|fondation|fondazione|fundacion|fundacao|foundation|association|associacao|associazione|asociacion|consorcio|consortium|royal\s+charter|public\s+body|government|municipal(?:ity)?|university|college|school|hospital|church|religious|political|trade\s+union|etablissement\s+public|collectivite|autarquia|trust|estate|funds?|super\s+fund|smsf|sicav|sicaf|scpi|sci|societe\s+civile(?:\s+immobiliere)?|fcpr|fpci|ucits|icvc|oeic|reit|spv|pflp|collective\s+investments?|kollektive\s+kapitalanlagen|placements?\s+collectifs?|investment\s+limited\s+partnership|private\s+fund|overseas\s+entity|uk\s+establishment|foreign\s+branch|branch|succursale|zweigniederlassung|filiale)(?:\s|$)/u;

const REGISTRY_EXTRA_COMMERCIAL_LEGAL_FORMS: Readonly<Record<string, string>> = {
  unlimited: 'ulc',
  partnership: 'partnership',
  coop: 'coop',
  ep: 'commercial',
  sem: 'commercial',
  inova: 'commercial',
  pc: 'corp.',
  pa: 'corp.',
  selas: 's.a.s.',
  selasu: 's.a.s.',
  selarl: 's.a r.l.',
  earl: 'e.u.r.l.',
};

interface StructuredRegistryLegalFormInfo {
  readonly rejected: boolean;
  readonly isConfirmedCommercial: boolean;
  readonly canonicalCode: string | null;
}

function classifyStructuredRegistryLegalForm(
  legalForm: string | null | undefined,
): StructuredRegistryLegalFormInfo {
  if (!legalForm || !legalForm.trim()) {
    return { rejected: false, isConfirmedCommercial: false, canonicalCode: null };
  }
  const expanded = cleanPunctuationToSpaces(
    expandMultiLangChars(legalForm.replace(/[_/-]+/gu, ' ')),
  );
  if (!expanded) {
    return { rejected: false, isConfirmedCommercial: false, canonicalCode: null };
  }
  if (REGISTRY_GERMAN_COMMERCIAL_STIFTUNG_CO_KG_RE.test(expanded)) {
    return { rejected: false, isConfirmedCommercial: true, canonicalCode: 'stiftung & co. kg' };
  }
  if (
    REGISTRY_REJECTED_STRUCTURED_LEGAL_FORM_RE.test(expanded) ||
    /(?:^|\s)stiftung(?:\s|$)/u.test(expanded)
  ) {
    return { rejected: true, isConfirmedCommercial: false, canonicalCode: null };
  }
  const mapHit = LEGAL_SUFFIX_MAP.get(expanded) ?? LEGAL_PREFIX_MAP.get(expanded);
  if (mapHit) {
    if (mapHit.category !== 'commercial' || mapHit.code === 'clg' || mapHit.code === 'e.k.') {
      return { rejected: true, isConfirmedCommercial: false, canonicalCode: null };
    }
    return { rejected: false, isConfirmedCommercial: true, canonicalCode: mapHit.code };
  }
  const extraCode = REGISTRY_EXTRA_COMMERCIAL_LEGAL_FORMS[expanded];
  if (extraCode) {
    return { rejected: false, isConfirmedCommercial: true, canonicalCode: extraCode };
  }
  return { rejected: false, isConfirmedCommercial: false, canonicalCode: null };
}

// 无歧义 IP/专利许可壳特征词（避免误杀 `Axis IP Communications`、`Mitel IP Systems`、`Standard Patent Scaffolding` 等真实工业商号）。
const REGISTRY_UNAMBIGUOUS_IP_SHELL_RE =
  /(?:^|\s)(?:ipco|intellectual\s+property|patentverwertungs?\w*|patentverwaltungs?\w*|licen[cs]ing|royalt(?:y|ies)|octrooi(?:en)?|markenrecht\w*|schutzrecht\w*)(?:\s|$)/u;

const REGISTRY_IP_OR_PATENT_TAIL_SHELL_RE =
  /\S+\s+(?:ip|patents?|patente|brevets?|brevett[oi]|lizenze?n?)$/u;

const REGISTRY_IP_OR_PATENT_COLLOCATION_SHELL_RE =
  /(?:^|\s)(?:ip|patents?|patente|brevets?|brevett[oi]|lizenze?n?)\s+(?:holdings?|holdco|management|mgmt|verwertung\w*|verwaltung\w*|licen[cs]\w*|royalt\w*|assets?|trust|admin(?:istration)?|rights?|group|partners?|ventures?|services?|solutions?|company|co|corp|portfolio|fund|pool|agency|office|bureau|standards?|commerciali[sz]ation|strategy|consulting|advisory|development|uk|us|usa|eu|europe|global|international|switzerland|netherlands|luxembourg|ireland|germany|france|japan)(?:\s|$)/u;

function isRegistryIpOrPatentShellName(stripped: string): boolean {
  if (REGISTRY_UNAMBIGUOUS_IP_SHELL_RE.test(stripped)) return true;
  if (REGISTRY_IP_OR_PATENT_TAIL_SHELL_RE.test(stripped)) return true;
  if (REGISTRY_IP_OR_PATENT_COLLOCATION_SHELL_RE.test(stripped)) return true;
  return false;
}

// 严格非在营持股/控股/金融通道/基金/民法基金会特征词（`stiftung`、`foundation`、`trust`、`financial` 另行结合商事形态与工业词细判）。
const REGISTRY_STRICT_HOLDING_OR_CONDUIT_RE =
  /(?:^|\s)(?:holdings?|holdco|houdster\w*|holdingselskab\w*|beheer|beheermaatschappij\w*|belegging(?:en)?|beleggings\w*|beteiligung(?:en)?|beteiligungs\w*|vermoegensverwaltung\w*|verwaltungs|verwaltungsgesellschaft|verwaltung|f(?:oe|o)rvaltnings\w*|participations?|participacoes|partecipazioni|participaciones|finanziaria|financiere|soparfi\w*|invest|investments?|finance|finanz\w*|funds?|sicav|sicaf|scpi|ucits|icvc|oeic|etf|reit|spv|trustees?|treuhand\w*|fiduciaire|stichting|stiftelse|fondation|fondazione|fundacion|fundacao|холдинг\p{L}*|القابضة)(?:\s|$)|控股|ホールディングス?|홀딩스?|지주회사/u;

// 德/荷连写复合控股词（如 `Borealisholding GmbH`），同时排除机械加工/英语普通词（如 `Workholding`、`Toolholding`）。
const REGISTRY_COMPOUND_HOLDING_GUARD_RE =
  /(?:work|tool|parts?|load|pipe|bar|wire|cable|sheet|plate|house|key|up|with|be)holdings?$/u;
const REGISTRY_COMPOUND_HOLDING_SUFFIX_RE =
  /^[a-z]{3,}(?:holdings?|holdco|beteiligung(?:en|s)?|verwaltung(?:en|s)?|vermoegensverwaltung\w*|treuhand\w*|beheer|patentverwertung\w*)$/u;

function hasCompoundHoldingSuffix(stripped: string): boolean {
  const tokens = stripped.split(' ');
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!tok || REGISTRY_COMPOUND_HOLDING_GUARD_RE.test(tok)) continue;
    if (REGISTRY_COMPOUND_HOLDING_SUFFIX_RE.test(tok)) return true;
  }
  return false;
}

// 明确实业/制造/科技/工程主营词（严格排除 holdings/financial/finance/invest/trust/foundation/services/solutions/management/group/capital 等泛通道词），
// 用于区分 `Foundation Robotics Inc.` / `Zero Trust Systems Inc.` / `Diebold Financial Systems GmbH` 等真实实业公司与金融/信托/基金会壳。
const REGISTRY_OPERATING_INDUSTRIAL_TECH_LEXEME_RE =
  /(?:^|\s)(?:industries|industrial|industrie|industrias|technologies|technology|tecnologias|tecnologie|tech|technik|technisch\w*|systems?|systemes?|sistemas|sistemi|manufacturing|mfg|engineering|ingenieur\w*|maschinen\w*|machines?|macchine|maquinaria|werke?|werkzeug\w*|hartmetall|fabrik\w*|factory|fabbric\w*|impianti|automation|automatisme|automatizacion|automazione|robotics|robotique|robotica|electronics?|electronique|elettronica|electronica|elektronik|electric|electrique|elettrica|electrica|elektro\w*|optics|optique|ottica|optica|optik|ophthalmics|photonics|laser\w*|sensors?|instruments?|devices?|equipment|equipements?|precision|precisione|bearings?|motors?|moteurs?|motores?|motori|pumps?|valves?|hydraul\w*|pneumat\w*|packaging|verpackung\w*|plastics?|plastiques?|plastiche|plasticos|kunststoff\w*|polymers?|chemicals?|chimie|chimica|quimica|chimique|pharma\w*|therapeutics|biotech\w*|biosciences?|biomedical|diagnostics|medical|medizin\w*|clinical|genomics|genetics|oncology|neuroscience|immunology|virology|surgical|dental|veterinary|automotive|fahrzeug\w*|aerospace|energy|energie|solar|semiconductor\w*|halbleiter\w*|microelectronics|software|networks?|telecom\w*|telecommunications|communications|wireless|materials?|materiaux|materiales|materiali|metals?|metallurgie|metallurgy|steel|ceramics?|logistics|construction|construccion|batiment|edilizia|scaffolding|drilling|piling|concrete|hardware|security|defense|defence|marine|aviation|mining|cement|agrotech|medtech|cleantech|nanotech|digital|cloud|cyber\w*|interconnect|wireline|vascular|microscopy|computing|analytics|controls?|assembly|fabrication|filtration|purification|refrigeration|ventilation|irrigation|navigation|recycling|photovoltaic|geothermal|nuclear|mechatronics|batteries|battery|displays?|imaging|video|audio|telephony|routing|switching)(?:\s|$)/u;

interface ParsedOperatingRegistryCandidate {
  readonly rawSource: string;
  readonly stripped: string;
  readonly folded: string;
  readonly foldedVariants: ReadonlySet<string>;
  readonly legalFormCode: string | null;
  readonly hasCommercialLegalForm: boolean;
}

/**
 * 校验工商主档候选本身是否为在营商业实业法人：
 *  1) 结合结构化 `candidate.legalForm`（拦截 CLG/CIC/非营利/个体户/海外分支，同时为 SIRENE 等无后缀企业提供商业法人确认）；
 *  2) 在 `stripLegalForms` 剥离前拦截德语复合控股/管理/IP 两合及 ELF 担保/基金/集体投资/非营利法定形式；
 *  3) 收窄 IP/Patent/Stiftung/Foundation/Trust/Financial 规则，防止误杀真实工业/科技实业公司。
 */
function parseOperatingRegistryCandidate(
  name: string,
  nameNorm: string,
  countryCode: string,
  structuredLegalForm?: string | null,
): ParsedOperatingRegistryCandidate | null {
  const rawSource = (name.trim() || nameNorm.trim()).normalize('NFC');
  if (!rawSource) return null;
  if (CARE_OF_PREFIX_RE.test(rawSource) || REGISTRY_ESTATE_EXECUTOR_PREFIX_RE.test(rawSource)) {
    return null;
  }

  const legalFormInfo = classifyStructuredRegistryLegalForm(structuredLegalForm);
  if (legalFormInfo.rejected) return null;

  const expandedCleaned = cleanPunctuationToSpaces(
    expandMultiLangChars(stripCareOfPrefix(rawSource)),
  );
  if (!expandedCleaned) return null;

  if (REGISTRY_GERMAN_COMPOUND_NON_OPERATING_KG_RE.test(expandedCleaned)) return null;
  if (REGISTRY_PRE_STRIP_NON_OPERATING_LEGAL_FORM_RE.test(expandedCleaned)) return null;

  const isGermanCommercialStiftungCoKg =
    REGISTRY_GERMAN_COMMERCIAL_STIFTUNG_CO_KG_RE.test(expandedCleaned);

  const stripRes = stripLegalForms(expandedCleaned, countryCode);
  if (stripRes.hasNonprofitPublicLegalForm) return null;
  if (stripRes.hasLegalForm && !stripRes.hasCommercialLegalForm) return null;
  if (stripRes.legalFormCode === 'clg') return null;

  const stripped = stripRes.stripped.replace(/^the\s+(?=\S{3,})/u, '').trim();
  if (!stripped) return null;

  const hasCommercialLegalForm =
    (stripRes.hasCommercialLegalForm && stripRes.legalFormCode !== 'clg') ||
    legalFormInfo.isConfirmedCommercial;
  const effectiveLegalFormCode = stripRes.legalFormCode ?? legalFormInfo.canonicalCode;

  if (
    isNonCorporateAssigneeCandidate(stripped, [rawSource], countryCode, hasCommercialLegalForm)
      .isNonCorporate
  ) {
    return null;
  }
  if (hasStrongShellKeyword(stripped, [rawSource])) return null;
  if (isRegistryIpOrPatentShellName(stripped)) return null;
  if (REGISTRY_STRICT_HOLDING_OR_CONDUIT_RE.test(stripped)) return null;
  if (hasCompoundHoldingSuffix(stripped)) return null;

  if (/(?:^|\s)stiftung(?:\s|$)/u.test(stripped) && !isGermanCommercialStiftungCoKg) {
    return null;
  }

  const hasIndustrialTechLexeme = REGISTRY_OPERATING_INDUSTRIAL_TECH_LEXEME_RE.test(stripped);
  if (
    /(?:^|\s)foundation(?:\s|$)/u.test(stripped) &&
    !(
      hasCommercialLegalForm &&
      (COMMERCIAL_FOUNDATION_GUARD_RE.test(stripped) || hasIndustrialTechLexeme)
    )
  ) {
    return null;
  }
  if (
    /(?:^|\s)trust(?:\s|$)/u.test(stripped) &&
    !(hasCommercialLegalForm && hasIndustrialTechLexeme && !/(?:^|\s)trust$/u.test(stripped))
  ) {
    return null;
  }
  if (
    /(?:^|\s)financial(?:\s|$)/u.test(stripped) &&
    !(hasCommercialLegalForm && hasIndustrialTechLexeme)
  ) {
    return null;
  }

  const stripPlain = (text: string): string =>
    stripLegalForms(
      cleanPunctuationToSpaces(expandMultiLangChars(stripCareOfPrefix(text))),
      countryCode,
    )
      .stripped.replace(/^the\s+(?=\S{3,})/u, '')
      .trim();

  const plainUmlaut = withoutRegistryUmlauts(rawSource);
  const folded = plainUmlaut === rawSource ? '' : stripPlain(plainUmlaut);
  const foldedVariants = new Set<string>();
  if (folded && folded !== stripped) foldedVariants.add(folded);
  const plainNordic = withoutRegistryNordicAndUmlauts(rawSource);
  if (plainNordic !== rawSource && plainNordic !== plainUmlaut) {
    const nordicFolded = stripPlain(plainNordic);
    if (nordicFolded && nordicFolded !== stripped) foldedVariants.add(nordicFolded);
  }

  return {
    rawSource,
    stripped,
    folded,
    foldedVariants,
    legalFormCode: effectiveLegalFormCode,
    hasCommercialLegalForm,
  };
}

function canonicalizeLegalFormEquivalenceGroup(code: string | null | undefined): string | null {
  if (!code) return null;
  const norm = code.trim().toLowerCase();
  if (!norm) return null;
  switch (norm) {
    case 'ltd.':
    case 'ltd':
    case 'co., ltd.':
    case 'co. ltd.':
    case 'pvt. ltd.':
    case 'pte. ltd.':
      return 'ltd';
    case 'pty. ltd.':
    case 'pty ltd':
      return 'pty_ltd';
    case 'inc.':
    case 'inc':
      return 'inc';
    case 'corp.':
    case 'corp':
      return 'corp';
    case 'co.':
    case 'co':
      return 'co';
    case 'llc':
    case 'pllc':
      return 'llc';
    case 'plc':
      return 'plc';
    case 'ag':
      return 'ag';
    case 'gmbh':
    case 'mbh':
      return 'gmbh';
    case 'ug':
    case 'ug (haftungsbeschraenkt)':
      return 'ug';
    case 'gmbh & co. kg':
    case 'ag & co. kg':
    case 'se & co. kg':
      return 'co_kg';
    case 'kg':
      return 'kg';
    case 'kgaa':
    case 'gmbh & co. kgaa':
    case 'ag & co. kgaa':
    case 'se & co. kgaa':
      return 'kgaa';
    case 'se':
      return 'se';
    case 'b.v.':
    case 'bv':
      return 'bv';
    case 'n.v.':
    case 'nv':
      return 'nv';
    case 's.a.':
    case 'sa':
    case 's.a.u.':
    case 'sau':
      return 'sa';
    case 's.a.s.':
    case 's.a.s':
    case 'sas':
    case 's.a.s.u.':
    case 'sasu':
      return 'sas';
    case 's.a r.l.':
    case 's.a.r.l.':
    case 'sarl':
    case 'e.u.r.l.':
    case 'eurl':
    case 's.r.l.':
    case 'srl':
    case 's.r.l.s.':
    case 'srls':
      return 'sarl_srl';
    case 's.p.a.':
    case 'spa':
      return 'spa';
    case 's.l.':
    case 'sl':
    case 's.l.u.':
    case 'slu':
      return 'sl';
    case 'ab':
    case 'ab (publ)':
      return 'ab';
    case 'oy':
    case 'oyj':
      return 'oy';
    case 'a/s':
    case 'as':
    case 'asa':
      return 'as';
    case 'aps':
      return 'aps';
    case 'k.k.':
    case 'kk':
    case 'kabushiki kaisha':
      return 'kk';
    case 'godo kaisha':
      return 'gk';
    case 'chusik hoesa':
      return 'chusik_hoesa';
    case 'ltda':
    case 'eireli':
      return 'ltda';
    case 'sp. z o.o.':
      return 'sp_z_o_o';
    case 'sp. k.':
    case 'sp.k.':
      return 'sp_k';
    case 'sp. j.':
    case 's.j.':
      return 'sp_j';
    case 'sdn bhd':
    case 'sdn. bhd.':
      return 'sdn_bhd';
    case 's.coop.':
    case 's. coop.':
      return 's_coop';
    case 's.r.o.':
      return 'sro';
    case 'd.o.o.':
      return 'doo';
    case 'sagl':
      return 'sagl';
    case 'dac':
      return 'dac';
    case 'ulc':
      return 'ulc';
    case 'llp':
      return 'llp';
    case 'lp':
      return 'lp';
    default:
      return norm;
  }
}

/**
 * 判定工商候选是否与当前壳持权人属于同一法人自证或跨国同名冲突（仅采信主名，不拿括号母公司标注封杀真母公司）：
 *  1) 同国（`ownCc === targetCountry`）：主名剥离法定后缀后核心法人名（含变音展开与去变音）与候选一致即拦截
 *     （拦截同国 `SA` ↔ `AG`、`LIMITED` ↔ `LTD` 同主体自证，放行 `... IP AG` / `... IP AG (... AG)` → `... AG` 真实母公司）；
 *  2) 跨国或缺失国别（`ownCc === null || ownCc !== targetCountry`）：主名核心法人名一致且法定形式等价组相同
 *     （如 `Limited` ↔ `Ltd`、`Aktiengesellschaft` ↔ `AG`、`SAS ...` ↔ `... SAS`、`K.K.` ↔ `Kabushiki Kaisha`）
 *     或任一侧缺少可区分商业法定形式时，按「跨国同名不自动归属」fail-closed 拦截。
 */
function isSameHolderRegistrySelfMatch(
  shell: ShellPenetrationAssigneeInput,
  candidate: ParsedOperatingRegistryCandidate,
  targetCountry: string,
): boolean {
  const rawVariants = (shell.rawNameVariants ?? [])
    .map((v) => v?.trim() ?? '')
    .filter((v) => v.length > 0);
  const ownCc = normalizeIso2CountryCode(shell.resolvedCountry);

  const shellCoreNorms = new Set<string>();
  const shellKnownCommercialFormGroups = new Set<string>();

  const shellBaseNorm = shell.nameNorm.replace(/^the\s+(?=\S{3,})/u, '').trim();
  if (shellBaseNorm) shellCoreNorms.add(shellBaseNorm);
  if (shell.legalFormCode && isCommercialLegalFormCode(shell.legalFormCode)) {
    const baseGroup = canonicalizeLegalFormEquivalenceGroup(shell.legalFormCode);
    if (baseGroup) shellKnownCommercialFormGroups.add(baseGroup);
  }

  const countriesToStrip = ownCc && ownCc !== targetCountry ? [ownCc, targetCountry] : [targetCountry];

  for (const raw of rawVariants) {
    // 仅取括号前主名，避免 `Krones IP AG (Krones AG)` 把括号母公司标注当作壳自身原名封杀真母公司
    const withoutCareOf = stripCareOfPrefix(raw).normalize('NFC');
    const primary = splitParentheticalAliases(withoutCareOf)[0] ?? withoutCareOf;
    const primaryForms = [
      ...new Set([
        primary,
        withoutRegistryUmlauts(primary),
        withoutRegistryNordicAndUmlauts(primary),
      ]),
    ];

    for (const formText of primaryForms) {
      const cleaned = cleanPunctuationToSpaces(expandMultiLangChars(formText));
      if (!cleaned) continue;
      for (const cc of countriesToStrip) {
        const stripRes = stripLegalForms(cleaned, cc);
        const core = stripRes.stripped.replace(/^the\s+(?=\S{3,})/u, '').trim();
        if (core) shellCoreNorms.add(core);
        if (stripRes.hasCommercialLegalForm && stripRes.legalFormCode && stripRes.legalFormCode !== 'clg') {
          const group = canonicalizeLegalFormEquivalenceGroup(stripRes.legalFormCode);
          if (group) shellKnownCommercialFormGroups.add(group);
        }
      }
    }
  }

  let coreMatches = shellCoreNorms.has(candidate.stripped);
  if (!coreMatches) {
    for (const fv of candidate.foldedVariants) {
      if (shellCoreNorms.has(fv)) {
        coreMatches = true;
        break;
      }
    }
  }
  if (!coreMatches) return false;

  // 1) 同国核心法人名一致 → 拦截同主体自证
  if (ownCc !== null && ownCc === targetCountry) {
    return true;
  }

  // 2) 跨国或缺失国别核心法人名一致：法定形式等价组相同或任一侧无明确可区分商业法定形式 → fail-closed 拦截
  const candFormGroup = candidate.hasCommercialLegalForm
    ? canonicalizeLegalFormEquivalenceGroup(candidate.legalFormCode)
    : null;
  if (candFormGroup === null || shellKnownCommercialFormGroups.size === 0) {
    return true;
  }
  return shellKnownCommercialFormGroups.has(candFormGroup);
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
  // 非离岸、非控股买方国的本土 IP 子公司已有实质本土研发（>= 2 人或 >= 25%）时，
  // 禁止凭单族微弱外籍多数（如 3:2）覆盖为外国，仅允许跨多族（>= 2 族）且外籍占压倒多数（>= 80%）时覆盖。
  if (
    ownCc !== null &&
    !SHELL_JURISDICTIONS_STRICT.has(ownCc) &&
    !SHELL_JURISDICTIONS_HOLDING.has(ownCc) &&
    top1.country !== ownCc &&
    hasSubstantiveDomesticRd(inv, ownCc)
  ) {
    const overwhelmingMultiFamilyForeign =
      inv.inventorFamilyCount !== null &&
      inv.inventorFamilyCount >= 2 &&
      top1.count * 5 >= inv.total * 4;
    if (!overwhelmingMultiFamilyForeign) {
      return { inferred: null, secondary: null };
    }
  }
  // 单族小样本多国合作（总人次 <= 5 且发明人分布跨越 >= 2 国）：
  // 若试图推断非本国（或属于严格/控股管辖地），要求更严格的 >= 75% 优势，避免 3:2 噪声错判（如 US 壳出现 IT:3/US:2）；
  // 若属于非控股本国且本国占 60%+（如 DK 壳出现 DK:3/BE:2），双信号一致可正常放行。
  const isCrossCountryOrOffshoreOverride =
    ownCc === null ||
    top1.country !== ownCc ||
    SHELL_JURISDICTIONS_STRICT.has(ownCc) ||
    SHELL_JURISDICTIONS_HOLDING.has(ownCc);
  if (
    isCrossCountryOrOffshoreOverride &&
    inv.ranked.length >= 2 &&
    inv.total <= 5 &&
    (inv.inventorFamilyCount === null || inv.inventorFamilyCount <= 1) &&
    top1.count * 4 < inv.total * 3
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
  options: ResolveShellPenetrationsOptions = {},
): Map<number, ShellPenetrationResult> {
  void _unusedGroupOperatingSummaries;
  const registryLookupAvailable = options.registryLookupAvailable !== false;
  const truncatedRegistryBuckets = options.truncatedRegistryBuckets;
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

  // 预索引工商主档候选（仅用于第三步城市/实业主体补齐，严禁反推 R3 运营国）：
  // 统一口径：
  //  1) 仅接受合法法定企业登记册 scheme 且与国别兼容（拦截 assoc/directory/lei/gleif/candidate/subset/partial 及 XX 跨国帧）；
  //  2) 带 `targetStem` 的候选按 `(country, targetStem)` 隔离建桶与去重，绝不混入全局池防止截断桶跨桶污染；
  //  3) 精确命中与变音互折命中合并唯一性校验（不让 `exact` 短路忽略同国 `folded` 变音竞品），
  //     拒绝泛词、拒绝非在营载体、拒绝同主体自证与跨国同名自动归属。
  interface IndexedRegistryEntry {
    readonly reg: RegistryEntityCandidate;
    readonly parsed: ParsedOperatingRegistryCandidate;
    readonly entityKey: string;
    readonly stripped: string;
    readonly foldedVariants: ReadonlySet<string>;
  }
  const registryByBucket = new Map<string, IndexedRegistryEntry[]>();
  const seenEntityByBucket = new Map<string, Set<string>>();
  const unscopedRegistryByCountry = new Map<string, IndexedRegistryEntry[]>();
  const seenUnscopedEntityByCountry = new Map<string, Set<string>>();

  if (registryLookupAvailable) {
    for (const reg of registryCandidates) {
      const regCc = normalizeIso2CountryCode(reg.country);
      if (!regCc || regCc === 'XX') continue;
      const normalizedJurisdiction = reg.jurisdiction.trim().toLowerCase();
      if (
        !isEligibleCorporateRegistryScheme(normalizedJurisdiction) ||
        !isSchemeCountryCompatible(normalizedJurisdiction, regCc)
      ) {
        continue;
      }
      const targetStemKey = reg.targetStem?.trim() ?? '';
      const bucketKey = targetStemKey ? `${regCc}|${targetStemKey}` : '';
      if (bucketKey && truncatedRegistryBuckets?.has(bucketKey)) continue;

      const parsed = parseOperatingRegistryCandidate(
        reg.name,
        reg.nameNorm,
        regCc,
        reg.legalForm,
      );
      if (!parsed) continue;
      const { stripped, foldedVariants } = parsed;

      const regNumNorm = reg.regNumber?.trim().toUpperCase() ?? '';
      const entityKey = regNumNorm
        ? `${normalizedJurisdiction}|${regNumNorm}`
        : `${normalizedJurisdiction}|${reg.name.trim()}|${(reg.city ?? '').trim()}`;

      const entry: IndexedRegistryEntry = {
        reg:
          normalizedJurisdiction === reg.jurisdiction
            ? reg
            : { ...reg, jurisdiction: normalizedJurisdiction },
        parsed,
        entityKey,
        stripped,
        foldedVariants,
      };

      if (bucketKey) {
        let seen = seenEntityByBucket.get(bucketKey);
        if (!seen) {
          seen = new Set<string>();
          seenEntityByBucket.set(bucketKey, seen);
        }
        if (seen.has(entityKey)) continue;
        seen.add(entityKey);

        let list = registryByBucket.get(bucketKey);
        if (!list) {
          list = [];
          registryByBucket.set(bucketKey, list);
        }
        list.push(entry);
      } else {
        let seen = seenUnscopedEntityByCountry.get(regCc);
        if (!seen) {
          seen = new Set<string>();
          seenUnscopedEntityByCountry.set(regCc, seen);
        }
        if (seen.has(entityKey)) continue;
        seen.add(entityKey);

        let list = unscopedRegistryByCountry.get(regCc);
        if (!list) {
          list = [];
          unscopedRegistryByCountry.set(regCc, list);
        }
        list.push(entry);
      }
    }
  }

  const findRegistryHit = (
    country: string,
    groupBrandStem: string,
    shell: ShellPenetrationAssigneeInput,
  ): RegistryEntityCandidate | null => {
    const targetStem = groupBrandStem.trim();
    if (!targetStem || !isDistinctiveGroupStem(targetStem)) return null;
    const bucketKey = `${country}|${targetStem}`;
    if (truncatedRegistryBuckets?.has(bucketKey)) return null;

    const bucketList = registryByBucket.get(bucketKey);
    const unscopedList = unscopedRegistryByCountry.get(country);
    let list: ReadonlyArray<IndexedRegistryEntry>;
    if (bucketList && bucketList.length > 0 && unscopedList && unscopedList.length > 0) {
      const merged: IndexedRegistryEntry[] = [...bucketList];
      const mergedKeys = new Set(bucketList.map((e) => e.entityKey));
      for (const item of unscopedList) {
        if (!mergedKeys.has(item.entityKey)) {
          mergedKeys.add(item.entityKey);
          merged.push(item);
        }
      }
      list = merged;
    } else if (bucketList && bucketList.length > 0) {
      list = bucketList;
    } else if (unscopedList && unscopedList.length > 0) {
      list = unscopedList;
    } else {
      return null;
    }

    // 合并精确匹配与变音/北欧附加符互折候选，避免 exact 短路忽略同国变音竞品（如 Muller vs Müller、Aangstrom vs Ångström）
    const alternatives = shellRegistryAlternates(shell);
    const matches = list.filter((entry) => {
      if (entry.stripped === targetStem) return true;
      if (entry.foldedVariants.has(targetStem)) return true;
      if (alternatives.has(entry.stripped)) return true;
      for (const fv of entry.foldedVariants) {
        if (alternatives.has(fv)) return true;
      }
      return false;
    });
    if (matches.length !== 1) return null;
    return isSameHolderRegistrySelfMatch(shell, matches[0]!.parsed, country)
      ? null
      : matches[0]!.reg;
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

      // R2 第一级弱同伴防覆盖守卫 + 零重叠反劫持守卫：
      // 1) 若壳自身（或同国同实体池化）有 >= 3 同族去重发明人且在国家 C != peerCc 占 >= 60%：
      //    - 若同伴与壳同国且同伴自身同样外向集中 → 拒信同国名义壳变体；
      //    - 除非该 corporate 同伴在 peerCc 拥有严格多于壳在 C 的本国发明人证据，否则不允许弱同伴覆盖；
      // 2) 若壳自身（或同国池化）已有 >= 3 发明人且在 peerCc 严格为 0 人次（即便壳自身多国分散未达 60%），
      //    同样要求 peerDomesticCount 严格超过壳的 top1 国发明人数，防止小型海外子公司劫持多国研发离岸壳。
      if (guardRefInv.total >= 3 && guardRefInv.ranked[0] && guardRefInv.ranked[0].country !== peerCc) {
        const refHasMajority = guardRefInv.ranked[0].count * 5 >= guardRefInv.total * 3;
        const zeroPeerOverlapInShell = (guardRefInv.byCountry.get(peerCc) ?? 0) === 0;
        if (refHasMajority) {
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
        } else if (zeroPeerOverlapInShell) {
          const peerDomesticCount = peerInv.byCountry.get(peerCc) ?? 0;
          if (peerDomesticCount <= guardRefInv.ranked[0].count) {
            continue;
          }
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
    // （排除法定后缀/名地错配壳；非控股买方国 >= 1 人次确认，NL >= 2 人次确认；
    //  严禁无独立同族/共申关联的同名企业、纯字符串工商命中或无血缘历史记录推动 R3 穿透）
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
      const domesticBuyerDirectOk =
        TARGET_BUYER_COUNTRIES.has(ownCc) &&
        !SHELL_JURISDICTIONS_HOLDING.has(ownCc) &&
        !SHELL_JURISDICTIONS_STRICT.has(ownCc)
          ? domesticCount >= 1
          : TARGET_BUYER_COUNTRIES.has(ownCc) && ownCc !== 'CH' && domesticCount >= 2;

      if (domesticBuyerDirectOk) {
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

  // 第三步（§4.3）：仅在已由前两步确定运营国且本次工商主档可读的前提下，用平台工商主档补齐注册管辖与城市
  // （绝不凭无链接同名企业倒推运营国；无法读取工商主档时，无血缘历史记录按 fail-closed 不作证）
  for (const state of states.values()) {
    const { shell } = state;
    let matchedJurisdiction: string | null = null;
    let matchedName: string | null = null;
    let matchedCity: string | null = null;

    if (
      state.inferredCountry &&
      registryLookupAvailable &&
      registryCandidates.length > 0 &&
      isDistinctiveGroupStem(shell.groupBrandStem)
    ) {
      const regHit = findRegistryHit(state.inferredCountry, shell.groupBrandStem, shell);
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

/**
 * 预先计算本次壳穿透可能查询的精确 `(country, groupBrandStem)` 目标清单（仅含强区分度词干），
 * 供装载器按国别与词干分桶查询 `public.registry_entity`，消除全局 `LIMIT 5000` 截断与泛词噪音。
 */
export function collectShellRegistryLookupTargets(
  assignees: ReadonlyArray<ShellPenetrationAssigneeInput>,
): ShellRegistryLookupTarget[] {
  const baseline = resolveShellPenetrations(assignees, []);
  const dedup = new Map<string, ShellRegistryLookupTarget>();

  const addTarget = (country: string | null, groupBrandStem: string): void => {
    if (!country) return;
    const cc = normalizeIso2CountryCode(country);
    if (!cc || SHELL_JURISDICTIONS_STRICT.has(cc)) return;
    const stem = groupBrandStem.trim();
    if (!stem || !isDistinctiveGroupStem(stem)) return;
    const key = `${cc}|${stem}`;
    if (dedup.has(key)) return;

    const stemFolded = foldRegistryComparisonKey(stem);
    const firstExpanded = stem.split(' ').filter(Boolean)[0] ?? '';
    const firstFolded = stemFolded.split(' ').filter(Boolean)[0] ?? '';
    const matchTokens = [
      ...new Set([firstExpanded, firstFolded].filter((tok) => tok.length > 0)),
    ];
    if (matchTokens.length === 0) return;

    dedup.set(key, {
      country: cc,
      groupBrandStem: stem,
      stemFolded,
      matchTokens,
      isCjk: HAS_CJK_RE.test(stem),
    });
  };

  for (const a of assignees) {
    if (!(a.entityKind === 'ip_holding_shell' || a.isShellCandidate)) continue;
    if (!isDistinctiveGroupStem(a.groupBrandStem)) continue;
    const baseRes = baseline.get(a.id);
    if (baseRes?.inferredOperatingCountry) {
      addTarget(baseRes.inferredOperatingCountry, a.groupBrandStem);
    }
  }

  return [...dedup.values()].sort(
    (a, b) =>
      compareCodeUnit(a.country, b.country) ||
      compareCodeUnit(a.groupBrandStem, b.groupBrandStem),
  );
}
