/**
 * 共享自然人姓名白名单强证据与非人名否定表（准确优先，宁缺毋错）。
 *
 * 复用 `#1355` 合入 `main` 的开放许可数据资产与生产依赖，零站点特判：
 *  1. Wikidata CC0 常用人名表（`apps/api/src/patents/patent-given-names.ts`：
 *     15,317 条无歧义常用名 `UNAMBIGUOUS_GIVEN_NAMES` + 850 条次级常用名 `WIKIDATA_SECONDARY_GIVEN_NAMES`）；
 *  2. Unicode Unihan 读音索引（`apps/api/src/patents/patent-cjk-readings.ts`）与 `CJK_NON_PERSON_ENTITY_RE`，
 *     配合中日韩常用姓氏表与 2–4 字形态识别 CJK 姓名；
 *  3. GLEIF ISO 20275 ELF 法定企业形式词表（`apps/api/src/patents/patent-legal-forms-elf.ts`）；
 *  4. ROR v2.16 非企业机构索引（`apps/api/src/patents/patent-ror-index.ts`，203,254 条学校/医院/政府/NGO）；
 *  5. 地理否定表：`world-countries`（国家/首都/大洲/区域）+ IANA tzdata（Public Domain）主要城市 + 多语种地理/街道通名；
 *  6. 多语种 CTA 按钮文字、部门/分类/职位词否定表。
 */

import countries from 'world-countries';
import {
  CJK_NON_PERSON_ENTITY_RE,
  UNAMBIGUOUS_GIVEN_NAMES,
  WIKIDATA_SECONDARY_GIVEN_NAMES,
} from '../patents/patent-given-names';
import {
  LEGAL_PREFIX_MAP,
  LEGAL_SUFFIX_MAP,
  MAX_LEGAL_PREFIX_TOKENS,
  MAX_LEGAL_SUFFIX_TOKENS,
} from '../patents/patent-legal-forms-elf';
import { isKnownRorNonCompanyName } from '../patents/patent-ror-index';

export {
  CJK_NON_PERSON_ENTITY_RE,
  UNAMBIGUOUS_GIVEN_NAMES,
  WIKIDATA_SECONDARY_GIVEN_NAMES,
};

/**
 * 从 `#1355` Wikidata CC0 `WIKIDATA_SECONDARY_GIVEN_NAMES` 中筛选的高频自然人名核心子集：
 * 这些名字在 `#1355` 专利匹配中因与英文词典或 ROR 机构名重合被降入 secondary（例如 "john"、"peter"、
 * "mark"、"martin"、"maria"、"dirk"、"carol"、"wayne"、"taro"），在网页人名校验里配合作业/称谓门槛
 * 与地名/机构/CTA 否定表使用时安全且高频；严格排除 `coral / london / paris / live / read / part / bank / mall / line / price / visa / valve` 等非人名歧义词。
 */
const SAFE_SECONDARY_GIVEN_NAMES: ReadonlySet<string> = new Set([
  'adrian', 'akira', 'alec', 'allen', 'amelie', 'amir', 'amos', 'anand', 'antony', 'aydin',
  'ayumi', 'azusa', 'bernard', 'berthold', 'beverly', 'bill', 'billy', 'bobby', 'bodo', 'bonnie',
  'brad', 'brandon', 'brittany', 'bryan', 'cameron', 'carol', 'casper', 'catalina', 'chad', 'charlotte',
  'clement', 'colleen', 'curt', 'dana', 'dean', 'derrick', 'dieter', 'dirk', 'douglas', 'dries',
  'duncan', 'dustin', 'eddy', 'elisa', 'ellen', 'emerson', 'esko', 'eugene', 'everett', 'felicity',
  'firat', 'frank', 'frederick', 'gail', 'gene', 'gert', 'gilbert', 'glen', 'gordon', 'handan',
  'hank', 'harry', 'heather', 'hector', 'helena', 'hemming', 'homer', 'ines', 'irving', 'ivar', 'jack',
  'janis', 'jimi', 'jimmy', 'john', 'jonas', 'josh', 'jule', 'kara', 'kira', 'lara',
  'larissa', 'lars', 'lasse', 'lawrence', 'leon', 'leonardo', 'leroy', 'lester', 'lewis', 'linus',
  'logan', 'ludger', 'mads', 'maia', 'marcus', 'maria', 'marion', 'mark', 'marten', 'martin',
  'matt', 'maxim', 'meiko', 'melinda', 'melissa', 'mickey', 'mike', 'mikel', 'mira', 'miriam',
  'murray', 'nacho', 'nancy', 'nelson', 'nick', 'nico', 'nikki', 'nima', 'noel', 'norman',
  'oliver', 'otis', 'patric', 'patty', 'peter', 'pierre', 'rafal', 'randolph', 'randy', 'raymond',
  'ricardo', 'rick', 'robin', 'roger', 'roland', 'roman', 'sally', 'sami', 'samson', 'sander',
  'sara', 'seiko', 'sema', 'sencer', 'serge', 'sharon', 'shoko', 'sibel', 'sidney', 'siegfried',
  'sofia', 'sorin', 'stepan', 'stuart', 'susumu', 'takuma', 'tami', 'taro', 'terezia', 'tess',
  'thea', 'tony', 'trina', 'tyler', 'tyra', 'vernon', 'victor', 'victoria', 'viola', 'viorica',
  'vladimir', 'wade', 'walter', 'warren', 'wayne', 'wilson', 'wolfram', 'yara', 'zenon', 'ziva',
]);

/**
 * 2–3 字母国际常见名及汉字拼音/日韩罗马字常见名（Wikidata `#1355` 仅保留 length >= 4）。
 * 仅在多词人名且通过全部否定表时生效，严格排除国家码、法定形式词与常见英文功能词。
 */
const SHORT_GIVEN_NAMES: ReadonlySet<string> = new Set([
  // 欧陆/英语/拉美/南亚/中东常见 3 字母名
  'ada', 'ali', 'amy', 'ana', 'ann', 'ava', 'ben', 'bob', 'dan', 'dev',
  'eli', 'eva', 'ewa', 'guy', 'ian', 'ida', 'ina', 'jan', 'jay', 'joe', 'jon',
  'kai', 'ken', 'kim', 'lea', 'leo', 'luc', 'max', 'mia', 'ole', 'oli',
  'omi', 'pia', 'raj', 'ray', 'rob', 'ron', 'roy', 'sam', 'sue', 'tim',
  'tom', 'uwe', 'zoe',
  // 中日韩常见 2–3 字母罗马字名字（需配姓氏）
  'aoi', 'bin', 'hao', 'hua', 'jie', 'jun', 'kei', 'lei', 'lin', 'mai',
  'mei', 'min', 'ren', 'rin', 'ryo', 'sho', 'tao', 'wei', 'xin', 'yan',
  'yui',
]);

/**
 * 国际高频无歧义人名补充表：
 * `#1355` 专利词表为了专利发明人消歧，剔除了与英语词典或 ROR 机构缩写偶然重合的部分常见真名
 * （例如 `jennifer`、`steven`、`lisa`、`christian`、`suzanne`、`sandrine`、`matthieu`、
 * 以及俄语/土耳其语/印度语常见拉丁拼法）。本表只收明确无非人名歧义的真名，绝不收 `rose/grace/may/grant/nur` 等普通词。
 */
const SUPPLEMENTAL_UNAMBIGUOUS_GIVEN_NAMES: ReadonlySet<string> = new Set([
  // 英语/欧陆高频名（被专利词表过滤的真名）
  'jennifer', 'steven', 'lisa', 'christian', 'suzanne', 'sandrine', 'patrice', 'matthieu', 'terry',
  // 斯拉夫语常见拉丁拼写变体
  'alexey', 'aleksei', 'alexei', 'dmitrii', 'sergei', 'evgenii', 'vitaly', 'vitalii',
  'vasily', 'vasilii', 'valery', 'valerii', 'georgy', 'georgii', 'gennady', 'gennadii',
  'anatoly', 'anatolii', 'yury',
  // 土耳其语高频名
  'kemal', 'selcuk', 'erkan', 'ramazan', 'salih', 'adem', 'melis', 'ece',
  // 印度高频名
  'sunil', 'manoj', 'vivek', 'pankaj', 'naresh', 'umesh', 'yogesh', 'mohit', 'sumit',
  'pranav', 'saurabh', 'satish', 'girish', 'ravindra', 'surendra',
  'pooja', 'neha', 'geeta', 'meena', 'usha', 'divya', 'swati', 'preeti', 'jyoti',
  'komal', 'tanvi', 'ritika', 'radhika', 'pallavi', 'vandana', 'kalpana', 'sadhana',
  'bhavna', 'sapna', 'megha', 'shweta', 'shruti', 'smriti', 'kriti',
]);

/**
 * 常见中文单/复姓（国家统计局百家姓覆盖 >95% 人口）、日本常见汉字姓与韩国常见谚文姓。
 * 用于 2–4 字 CJK 自然人姓名白名单判定（与 `#1355` `CJK_NON_PERSON_ENTITY_RE` 配合）。
 */
const CJK_COMMON_SURNAMES_ONE_CHAR: ReadonlySet<string> = new Set([
  // 中文百家姓高频单姓
  '王', '李', '张', '張', '刘', '劉', '陈', '陳', '杨', '楊', '黄', '黃', '赵', '趙', '吴', '吳', '周',
  '徐', '孙', '孫', '马', '馬', '朱', '胡', '郭', '何', '林', '罗', '羅', '高', '郑', '鄭', '梁', '谢',
  '謝', '宋', '唐', '许', '許', '邓', '鄧', '韩', '韓', '冯', '馮', '曹', '彭', '曾', '肖', '田', '董',
  '潘', '袁', '蔡', '蒋', '蔣', '余', '于', '杜', '叶', '葉', '程', '魏', '苏', '蘇', '吕', '呂', '丁',
  '任', '卢', '盧', '姚', '沈', '钟', '鍾', '姜', '崔', '谭', '譚', '陆', '陸', '范', '汪', '廖', '石',
  '金', '韦', '韋', '贾', '賈', '夏', '付', '方', '邹', '鄒', '熊', '白', '孟', '秦', '邱', '侯', '江',
  '尹', '薛', '闫', '閆', '段', '雷', '龙', '龍', '黎', '史', '陶', '贺', '賀', '毛', '郝', '顾', '顧',
  '龚', '龔', '邵', '万', '萬', '钱', '錢', '严', '嚴', '赖', '賴', '武', '戴', '莫', '孔', '向', '常',
  '汤', '湯', '康', '易', '乔', '喬', '赖', '倪', '温', '溫', '施', '洪', '龚', '翟', '牛', '齐', '齊',
  // 日本常见单字姓
  '林', '森', '原', '関', '辻', '星', '岡', '谷', '堀', '岸', '橘', '堺', '泉', '乾', '堤', '牧',
  // 韩国高频谚文姓（覆盖 >98% 韩国人口）
  '김', '이', '박', '최', '정', '강', '조', '윤', '장', '임', '한', '오', '서', '신', '권', '황', '안',
  '송', '전', '홍', '유', '고', '문', '양', '손', '배', '백', '허', '남', '심', '노', '하', '곽', '성',
  '차', '주', '우', '구', '라', '민', '진', '지', '엄', '채', '원', '천', '방', '공', '현', '변',
]);

const CJK_COMMON_SURNAMES_TWO_CHAR: ReadonlySet<string> = new Set([
  // 中文复姓
  '欧阳', '歐陽', '司马', '司馬', '上官', '诸葛', '諸葛', '东方', '東方', '皇甫', '夏侯', '尉迟', '公孙', '慕容',
  // 日本高频双字姓
  '佐藤', '鈴木', '高橋', '田中', '伊藤', '渡辺', '渡邊', '山本', '中村', '小林', '加藤', '吉田', '山田',
  '佐々木', '山口', '松本', '井上', '木村', '斎藤', '斉藤', '清水', '山崎', '池田', '阿部', '橋本', '山下',
  '石川', '中島', '前田', '藤田', '小川', '後藤', '岡田', '長谷川', '村上', '近藤', '石井', '遠藤', '青木',
  '坂本', '藤井', '西村', '福田', '太田', '三浦', '藤原', '岡本', '松田', '中川', '中野', '原田', '小野',
  '田村', '竹内', '金子', '和田', '中山', '石田', '上田', '森田', '小島', '柴田', '宮崎', '酒井', '工藤',
  '横山', '宮本', '内田', '高木', '安藤', '島田', '谷口', '大野', '高田', '丸山', '今井', '河野', '藤本',
  '村田', '武田', '上野', '杉山', '増田', '小山', '大塚', '平野', '菅原', '久保', '松井', '千葉', '岩崎',
  '木下', '野口', '松尾', '菊地', '野村', '新井', '渡部', '佐野', '杉本', '大西', '古川', '浜田', '市川',
  '小松', '高野', '水野', '吉川', '山内', '西田', '菊池', '西川', '北村', '安田', '中田', '川口', '平田',
  '川崎', '飯田', '吉村', '本田', '久保田', '辻本', '黒田', '白井', '望月', '永井', '松村', '堀内', '片山',
]);

/** 常见非人名 CJK 栏目/业务/页面标题短语。 */
export const NON_PERSON_CJK_PHRASE_RE =
  /^(?:联系我们|联络我们|关于我们|公司简介|企业简介|客户服务|客服热线|客服中心|服务热线|咨询热线|销售热线|技术支持|售后服务|销售部门?|采购部门?|外贸部门?|市场部门?|工作时间|营业时间|公司地址|联系地址|联系方式|官方微信|官方网站|联系电话|传真号码|电子邮箱|手机号码|在线咨询|微信客服|常见问题|隐私政策|版权所有|新闻中心|产品中心|首页|菜单|搜索|登录|注册|立即拨打|电话咨询|免费咨询|获取报价|发送消息|会社概要|会社案内|企業情報|企業理念|事業内容|事業成長|代表挨拶|沿革|お問い合わせ|お問合せ|営業時間|電話番号|所在地|アクセス|採用情報|製品情報|お知らせ|プライバシー|今すぐ電話|福岡本社|東京本社|大阪支店|고객센터|대표번호|문의하기|회사소개|오시는길|운영시간|상담안내|이메일|전화번호|팩스번호|개인정보|로그인|회원가입|전화하기|상담하기)$/u;

/** 常见韩语企业/机构后缀词（防止把 "원오원 커뮤니케이션즈" 等韩文公司名误判为人名）。 */
const KOREAN_NON_PERSON_ENTITY_RE =
  /(?:커뮤니케이션즈?|엔터테인먼트|솔루션즈?|컨설팅|코리아|글로벌|컴퍼니|인터내셔널|인더스트리|시스템즈?|네트웍스|네트워크|파트너스|홀딩스|미디어|스튜디오|테크놀로지|주식회사|유한회사|법인|그룹|연구소|센터|협회|재단|병원|학교|대학교|은행)/u;

/** 俄语/西里尔字母 → 拉丁字母确定性转写表（用于复用 Wikidata CC0 常用名表）。 */
const CYRILLIC_TO_LATIN_MAP: Readonly<Record<string, string>> = Object.freeze({
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  // 乌克兰/白俄罗斯/塞尔维亚常见扩展字母
  є: 'ye', і: 'i', ї: 'yi', ґ: 'g', ў: 'u', ђ: 'dj', ј: 'j', љ: 'lj', њ: 'nj', ћ: 'c', џ: 'dz',
});

export function transliterateCyrillicToLatin(text: string): string {
  let out = '';
  for (const ch of text.toLowerCase()) {
    const mapped = CYRILLIC_TO_LATIN_MAP[ch];
    out += mapped !== undefined ? mapped : ch;
  }
  return out;
}

/** 通用拉丁字符折叠（与 `#1355` Wikidata 常用名表的折叠口径一致，同时生成德语变音扩展变体）。 */
export function foldLatinTokenVariants(rawToken: string): string[] {
  const lowered = rawToken
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ł/gu, 'l')
    .replace(/ı/gu, 'i')
    .replace(/ß/gu, 'ss')
    .replace(/æ/gu, 'ae')
    .replace(/œ/gu, 'oe')
    .replace(/ø/gu, 'o')
    .replace(/đ/gu, 'd');

  // 若含西里尔字母，转写为拉丁词干（并补充 iy/y 词尾变体以匹配 Wikidata 的 aleksey / dmitry 等拼法）
  if (/[\u0400-\u04FF]/u.test(lowered)) {
    const base = transliterateCyrillicToLatin(lowered).replace(/[^a-z]/gu, '');
    if (!base) return [];
    const variants = new Set<string>([base]);
    if (base.endsWith('ei')) variants.add(`${base.slice(0, -1)}y`);
    if (base.endsWith('ii')) {
      variants.add(`${base.slice(0, -1)}y`);
      variants.add(`${base.slice(0, -2)}y`);
    }
    if (base.includes('yu')) variants.add(base.replace(/yu/gu, 'iu'));
    if (base.includes('ya')) variants.add(base.replace(/ya/gu, 'ia'));
    if (base.startsWith('ye')) variants.add(`e${base.slice(2)}`);
    return [...variants];
  }

  const expanded = lowered
    .replace(/ä/gu, 'ae')
    .replace(/ö/gu, 'oe')
    .replace(/ü/gu, 'ue')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z]/gu, '');
  const simple = lowered
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z]/gu, '');

  const out: string[] = [];
  if (simple) out.push(simple);
  if (expanded && expanded !== simple) out.push(expanded);
  return out;
}

/** 判断单个词是否命中 `#1355` Wikidata CC0 常用人名白名单（含安全次级子集与短名表）。 */
export function isKnownGivenNameToken(rawToken: string, allowShort = true): boolean {
  const parts = rawToken.split('-').filter(Boolean);
  const candidates = parts.length > 1 ? [rawToken, ...parts] : [rawToken];
  for (const cand of candidates) {
    const variants = foldLatinTokenVariants(cand);
    for (const v of variants) {
      if (v.length >= 4) {
        if (UNAMBIGUOUS_GIVEN_NAMES.has(v)) return true;
        if (SUPPLEMENTAL_UNAMBIGUOUS_GIVEN_NAMES.has(v)) return true;
        if (WIKIDATA_SECONDARY_GIVEN_NAMES.has(v) && SAFE_SECONDARY_GIVEN_NAMES.has(v)) {
          return true;
        }
      } else if (allowShort && v.length >= 2 && v.length <= 3 && (SHORT_GIVEN_NAMES.has(v) || SUPPLEMENTAL_UNAMBIGUOUS_GIVEN_NAMES.has(v))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 严格 CJK 自然人姓名判定（2–4 字，可选姓与名间 1 空格）：
 * 必须以常见中文/日本/韩国姓氏开头，且不命中 `#1355` `CJK_NON_PERSON_ENTITY_RE` 与非人名栏目短语表。
 */
export function isVerifiedCjkPersonName(raw: string): boolean {
  const cleaned = raw
    .normalize('NFKC')
    .replace(/^[-–—•·:\s]+|[-–—•·:\s]+$/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 6) return false;
  if (!/^(?:[\u4E00-\u9FFF]{2,4}|[\u4E00-\u9FFF]{1,2}\s+[\u4E00-\u9FFF]{1,2}|[\uAC00-\uD7A3]{2,4})$/u.test(cleaned)) {
    return false;
  }
  const compact = cleaned.replace(/\s+/gu, '');
  if (compact.length < 2 || compact.length > 4) return false;
  if (NON_PERSON_CJK_PHRASE_RE.test(compact)) return false;
  if (CJK_NON_PERSON_ENTITY_RE.test(compact)) return false;
  if (KOREAN_NON_PERSON_ENTITY_RE.test(compact)) return false;
  // 复姓（2 字）后须跟 1–2 字名；单姓（1 字）后须跟 1–3 字名
  if (compact.length >= 3 && CJK_COMMON_SURNAMES_TWO_CHAR.has(compact.slice(0, 2))) {
    return true;
  }
  if (CJK_COMMON_SURNAMES_ONE_CHAR.has(compact[0]!)) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 开放地理/行政区/城市否定表（world-countries + IANA tzdata Public Domain）
// ---------------------------------------------------------------------------

/** IANA tzdata (zone1970.tab, Public Domain) 及全球主要经济都市名（全串匹配用，避免误杀单字姓/名）。 */
const MAJOR_WORLD_GEO_PHRASES: ReadonlySet<string> = new Set([
  // 北美大都会与州/省名
  'new york', 'los angeles', 'san francisco', 'san diego', 'san jose', 'san antonio',
  'las vegas', 'el paso', 'fort worth', 'fort lauderdale', 'ft lauderdale', 'lake worth',
  'cape coral', 'boca raton', 'west palm beach', 'palm beach', 'coral gables', 'coral springs',
  'miami beach', 'north miami', 'south miami', 'st petersburg', 'saint petersburg',
  'santa monica', 'santa barbara', 'santa clara', 'santa ana', 'santa fe', 'santa cruz',
  'long beach', 'new orleans', 'kansas city', 'oklahoma city', 'salt lake city', 'st louis',
  'saint louis', 'st paul', 'saint paul', 'baton rouge', 'des moines', 'little rock',
  'grand rapids', 'colorado springs', 'virginia beach', 'myrtle beach', 'daytona beach',
  'ann arbor', 'cedar rapids', 'sioux falls', 'green bay', 'key west', 'red deer',
  'new jersey', 'new hampshire', 'new mexico', 'north carolina', 'south carolina',
  'north dakota', 'south dakota', 'west virginia', 'rhode island', 'district of columbia',
  'british columbia', 'nova scotia', 'new brunswick', 'prince edward island',
  'seattle', 'chicago', 'houston', 'phoenix', 'philadelphia', 'dallas', 'austin', 'denver',
  'boston', 'atlanta', 'miami', 'orlando', 'tampa', 'detroit', 'minneapolis', 'portland',
  'sacramento', 'pittsburgh', 'cincinnati', 'cleveland', 'indianapolis', 'columbus', 'nashville',
  'memphis', 'louisville', 'baltimore', 'milwaukee', 'albuquerque', 'tucson', 'fresno', 'omaha',
  'raleigh', 'charlotte', 'jacksonville', 'honolulu', 'anchorage', 'spokane', 'tacoma', 'bellevue',
  'toronto', 'vancouver', 'montreal', 'calgary', 'ottawa', 'edmonton', 'winnipeg', 'quebec',
  'california', 'texas', 'florida', 'illinois', 'pennsylvania', 'ohio', 'michigan', 'georgia',
  'virginia', 'washington', 'arizona', 'massachusetts', 'tennessee', 'indiana', 'missouri',
  'maryland', 'wisconsin', 'colorado', 'minnesota', 'alabama', 'louisiana', 'kentucky', 'oregon',
  'oklahoma', 'connecticut', 'utah', 'iowa', 'nevada', 'arkansas', 'mississippi', 'kansas',
  'nebraska', 'idaho', 'hawaii', 'maine', 'montana', 'delaware', 'vermont', 'wyoming', 'alaska',
  // 拉丁美洲大都会与州名
  'mexico city', 'ciudad de mexico', 'sao paulo', 'rio de janeiro', 'belo horizonte',
  'porto alegre', 'curitiba', 'florianopolis', 'fortaleza', 'recife', 'salvador', 'brasilia',
  'campinas', 'goiania', 'manaus', 'buenos aires', 'mar del plata', 'cordoba', 'rosario',
  'mendoza', 'bogota', 'medellin', 'cali', 'barranquilla', 'cartagena', 'santiago', 'valparaiso',
  'lima', 'arequipa', 'quito', 'guayaquil', 'caracas', 'montevideo', 'asuncion', 'la paz',
  'santa cruz', 'san juan', 'santo domingo', 'san salvador', 'panama city', 'guatemala city',
  'monterrey', 'guadalajara', 'puebla', 'tijuana', 'leon', 'juarez', 'ciudad juarez', 'merida',
  'cancun', 'queretaro', 'oaxaca', 'veracruz', 'chihuahua', 'hermosillo', 'culiacan', 'toluca',
  'aguascalientes', 'morelia', 'saltillo', 'reynosa', 'tampico', 'acapulco', 'mazatlan',
  'bahia banderas', 'bahia de banderas', 'puerto vallarta', 'playa del carmen', 'baja california',
  'baja california sur', 'quintana roo', 'nuevo leon', 'san luis potosi', 'estado de mexico', 'minas gerais',
  'rio grande', 'santa catarina', 'mato grosso', 'espirito santo',
  // 欧洲主要都市与大区
  'london', 'birmingham', 'manchester', 'liverpool', 'leeds', 'glasgow', 'edinburgh', 'bristol',
  'sheffield', 'newcastle', 'nottingham', 'cardiff', 'belfast', 'coventry', 'leicester', 'brighton',
  'berlin', 'hamburg', 'munich', 'muenchen', 'munchen', 'cologne', 'koeln', 'koln', 'frankfurt',
  'stuttgart', 'duesseldorf', 'dusseldorf', 'dortmund', 'essen', 'leipzig', 'bremen', 'dresden',
  'hanover', 'hannover', 'nuremberg', 'nuernberg', 'nurnberg', 'duisburg', 'bochum', 'wuppertal',
  'bielefeld', 'bonn', 'muenster', 'munster', 'karlsruhe', 'mannheim', 'augsburg', 'wiesbaden',
  'paris', 'marseille', 'lyon', 'toulouse', 'nice', 'nantes', 'strasbourg', 'montpellier',
  'bordeaux', 'lille', 'rennes', 'reims', 'toulon', 'grenoble', 'dijon', 'angers',
  'madrid', 'barcelona', 'valencia', 'sevilla', 'seville', 'zaragoza', 'malaga', 'murcia',
  'palma', 'bilbao', 'alicante', 'granada', 'lisbon', 'lisboa', 'porto',
  'rome', 'roma', 'milan', 'milano', 'naples', 'napoli', 'turin', 'torino', 'palermo',
  'genoa', 'genova', 'bologna', 'florence', 'firenze', 'bari', 'catania', 'venice', 'venezia',
  'verona', 'padova', 'bergamo', 'brescia', 'modena', 'parma',
  'amsterdam', 'rotterdam', 'the hague', 'den haag', 'utrecht', 'eindhoven', 'brussels',
  'bruxelles', 'antwerp', 'antwerpen', 'ghent', 'gent', 'zurich', 'zuerich', 'geneva', 'geneve',
  'basel', 'bern', 'lausanne', 'vienna', 'wien', 'graz', 'linz', 'salzburg', 'innsbruck',
  'warsaw', 'warszawa', 'krakow', 'lodz', 'wroclaw', 'poznan', 'gdansk', 'szczecin', 'lublin',
  'katowice', 'prague', 'praha', 'brno', 'budapest', 'bucharest', 'bucuresti', 'sofia', 'athens',
  'thessaloniki', 'stockholm', 'gothenburg', 'malmo', 'oslo', 'bergen', 'copenhagen', 'aarhus',
  'helsinki', 'tampere', 'dublin', 'cork', 'zagreb', 'belgrade', 'beograd', 'kyiv', 'kiev',
  'moscow', 'moskva', 'saint petersburg', 'st petersburg', 'novosibirsk', 'yekaterinburg',
  'kazan', 'nizhny novgorod', 'chelyabinsk', 'samara', 'rostov', 'krasnodar', 'vladivostok',
  'istanbul', 'ankara', 'izmir', 'bursa', 'antalya', 'adana', 'konya', 'gaziantep', 'mersin',
  // 中东、非洲、亚太主要都市
  'dubai', 'abu dhabi', 'sharjah', 'ajman', 'riyadh', 'jeddah', 'dammam', 'mecca', 'medina',
  'doha', 'kuwait city', 'muscat', 'manama', 'amman', 'beirut', 'tel aviv', 'jerusalem', 'haifa',
  'cairo', 'alexandria', 'casablanca', 'rabat', 'tunis', 'algiers', 'lagos', 'nairobi',
  'johannesburg', 'cape town', 'durban', 'pretoria',
  'mumbai', 'bombay', 'delhi', 'new delhi', 'bangalore', 'bengaluru', 'hyderabad', 'chennai',
  'madras', 'kolkata', 'calcutta', 'pune', 'ahmedabad', 'jaipur', 'surat', 'lucknow', 'kanpur',
  'nagpur', 'indore', 'thane', 'bhopal', 'coimbatore', 'kochi', 'noida', 'gurugram', 'gurgaon',
  'tokyo', 'yokohama', 'osaka', 'nagoya', 'sapporo', 'fukuoka', 'kobe', 'kyoto', 'kawasaki',
  'saitama', 'hiroshima', 'sendai', 'seoul', 'busan', 'incheon', 'daegu', 'daejeon', 'gwangju',
  'beijing', 'shanghai', 'guangzhou', 'shenzhen', 'chengdu', 'hangzhou', 'wuhan', 'xian',
  'nanjing', 'tianjin', 'chongqing', 'suzhou', 'ningbo', 'qingdao', 'dalian', 'xiamen',
  'hong kong', 'macau', 'taipei', 'taichung', 'kaohsiung', 'singapore', 'kuala lumpur', 'penang',
  'johor bahru', 'bangkok', 'chiang mai', 'phuket', 'pattaya', 'nonthaburi', 'ho chi minh',
  'hanoi', 'ha noi', 'da nang', 'hai phong', 'can tho', 'jakarta', 'surabaya', 'bandung', 'medan',
  'bali', 'manila', 'cebu', 'davao', 'quezon city', 'makati', 'sydney', 'melbourne', 'brisbane',
  'perth', 'adelaide', 'canberra', 'auckland', 'wellington', 'christchurch',
]);

/** 绝不出现在自然人姓名里的多语种地理/街道/行政区/场所/地址与地标通名（任一词命中即判非人名；严格避开常见姓氏如 Hall/Lane/Park/Hill/Cross/Ward/Wood/Green/Stone/Brooks/Bridge）。 */
const GEOGRAPHIC_OR_PLACE_TOKENS: ReadonlySet<string> = new Set([
  // 英语地理、街道与地址/地标通名
  'lake', 'cape', 'fort', 'ft', 'port', 'mount', 'mt', 'bay', 'beach', 'island', 'islands',
  'valley', 'heights', 'springs', 'creek', 'hills', 'plaza', 'square', 'highway', 'freeway',
  'parkway', 'expressway', 'motorway', 'turnpike', 'beltway', 'bypass', 'corridor',
  'street', 'avenue', 'boulevard', 'road', 'drive', 'alley', 'terrace', 'esplanade', 'promenade',
  'boardwalk', 'waterfront', 'riverfront', 'lakefront', 'seafront', 'beachfront',
  'suite', 'floor', 'basement', 'mezzanine', 'penthouse', 'lobby', 'entrance', 'exit',
  'building', 'tower', 'towers', 'campus', 'complex', 'arcade', 'premises', 'compound',
  'courtyard', 'pavilion', 'auditorium', 'stadium', 'arena', 'annex', 'annexe',
  'apartments', 'apartment', 'condominium', 'residency', 'enclave', 'estates', 'chambers',
  'plot', 'flat', 'parking', 'terminal', 'pier', 'wharf', 'quay', 'overpass', 'flyover',
  'underpass', 'junction', 'intersection', 'crossroads', 'roundabout', 'vicinity',
  'land', 'landmark', 'landmarks', 'address', 'addresses', 'location', 'locations',
  'directions', 'postcode', 'pincode', 'zipcode', 'postal', 'postbox', 'pobox', 'mailbox',
  'coordinates', 'latitude', 'longitude', 'opposite', 'beside', 'behind', 'nearby', 'adjacent',
  'county', 'district', 'subdistrict', 'province', 'municipality', 'canton', 'prefecture',
  'oblast', 'borough', 'parish', 'city', 'town', 'village', 'region', 'sector', 'zone',
  'airport', 'station', 'harbor', 'harbour', 'caves',
  'branch', 'branches', 'headquarters', 'showroom', 'warehouse', 'depot', 'factory', 'plant',
  'north', 'south', 'east', 'west', 'northern', 'southern', 'eastern', 'western', 'central',
  'upper', 'lower', 'greater', 'downtown', 'midtown', 'uptown', 'metro',
  // 南亚/印度常见地址与地标通名
  'nagar', 'vihar', 'puram', 'marg', 'chowk', 'bhavan', 'bhawan', 'sadan', 'niwas', 'nivas',
  'colony', 'taluka', 'taluk', 'tehsil', 'khasra', 'mandal', 'basti', 'gali', 'midc', 'gidc', 'seepz',
  // 西语/葡语/法语/德语/意语/土语/波语/越语/泰语转写/俄语地理、地址与地标通名
  'ciudad', 'estado', 'provincia', 'municipio', 'colonia', 'barrio', 'puerto', 'playa', 'cabo',
  'lago', 'fuerte', 'calle', 'avenida', 'paseo', 'prolongacion', 'carretera', 'ubicacion',
  'direccion', 'domicilio', 'referencia', 'esquina', 'fraccionamiento', 'manzana', 'lote',
  'edificio', 'piso', 'depto', 'sucursal',
  'rua', 'praca', 'bairro', 'rodovia', 'estrada', 'matriz', 'filial', 'endereco', 'logradouro',
  'loteamento', 'quadra', 'andar', 'predio', 'bloco', 'conjunto',
  'stadt', 'kreis', 'bezirk', 'gemeinde', 'ort', 'strasse', 'platz', 'weg', 'allee', 'gasse',
  'niederlassung', 'standort', 'hauptsitz', 'werk', 'anschrift', 'anfahrt', 'umgebung',
  'gebaude', 'gebaeude', 'etage', 'stockwerk', 'eingang', 'hausnummer', 'postfach',
  'ville', 'rue', 'quartier', 'arrondissement', 'chemin', 'impasse', 'siege', 'adresse',
  'batiment', 'escalier', 'repere', 'succursale',
  'citta', 'piazza', 'piazzale', 'corso', 'viale', 'vicolo', 'largo', 'strada', 'sede', 'indirizzo', 'frazione', 'localita', 'palazzo',
  'mahallesi', 'caddesi', 'sokak', 'ilce', 'havalimani', 'gumruk', 'merkez', 'sube', 'adres',
  'konum', 'bina', 'daire', 'bulvar', 'bulvari', 'meydan', 'meydani', 'semt', 'mevkii',
  'ulica', 'aleja', 'miasto', 'wojewodztwo', 'budynek', 'pietro', 'osiedle', 'rondo', 'lokalizacja',
  'quan', 'phuong', 'tinh', 'duong', 'huyen', 'ngach', 'hem', 'thon', 'tang', 'diachi',
  'soi', 'tambon', 'amphoe', 'khet', 'khwaeng', 'thanon',
  'ulitsa', 'prospekt', 'gorod', 'raion', 'rayon', 'orientir', 'zdanie', 'korpus', 'stroenie',
  'etazh', 'podezd', 'pomeshchenie', 'pereulok', 'ploshchad', 'shosse', 'naberezhnaya',
  'mikroraion', 'poselok', 'derevnya',
]);

/**
 * 越南语带声调区分的行政区通名（折叠去声调后会与常见越南语人名碰撞，例如：
 * `phường` 坊 vs `Phương` 人名、`huyện` 县 vs `Huyền` 人名、`quận` 郡 vs `Quân` 人名、
 * `đường` 街 vs `Dương` 姓/名、`tỉnh` 省 vs `Tình` 人名、`tầng` 楼 vs `Tăng` 姓）。
 * 当原文保留越南语变音符且小写不等于行政区拼法时，绝不误判为地理通名。
 */
const VIETNAMESE_TONE_SENSITIVE_GEO_TOKENS: Readonly<Record<string, string>> = Object.freeze({
  phuong: 'phường',
  huyen: 'huyện',
  quan: 'quận',
  duong: 'đường',
  tinh: 'tỉnh',
  tang: 'tầng',
});

/**
 * 多语种地址/地标/方位短语否定正则（用于拦截由普通词组成、单看其中一词可能与人名/姓氏重合的地址地标短语，
 * 例如 "Land Mark"、"Main Road"、"Ground Floor"、"Near City Mall"、"Point of Reference"、"Punto de Referencia"）。
 */
const ADDRESS_OR_LANDMARK_PHRASE_RE =
  /(?:^|,\s*)(?:via|vicolo|largo|piazzale|strada|viale|corso|piazza)\s+\p{L}|(?:^|\b)(?:land\s*mark|near\s+(?:the\s+)?\p{L}|opp(?:osite)?\.?\s+(?:to\s+)?\p{L}|next\s+to\s+\p{L}|in\s+front\s+of\s+\p{L}|behind\s+(?:the\s+)?\p{L}|beside\s+(?:the\s+)?\p{L}|(?:main|ring|cross|link|bypass|service|station|park|church|high|old|new)\s+(?:road|street|lane|way|gate|cross|bridge|park)|(?:business|industrial|tech|office|science|trade|commercial|logistics)\s+(?:park|estate|area|zone|hub|center|centre|complex)|(?:shopping|trade|commercial|civic|convention|exhibition)\s+(?:center|centre|mall|plaza)|(?:ground|first|second|third|fourth|fifth|top|lower|upper)\s+floor|(?:post|p\.?\s*o\.?)\s*box|(?:postal|zip|pin|area)\s*code|(?:point\s+of\s+reference|punto\s+de\s+referencia|ponto\s+de\s+refer[eê]ncia|point\s+de\s+rep[eè]re)|(?:route|site|location)\s+map|(?:head|main|registered|corporate|branch|regional|factory|mailing|billing|shipping|street|postal|office)\s+(?:address|location)|dia\s+chi|toa\s+nha|khu\s+cong\s+nghiep)(?:\b|$)|(?:地标|详细地址|公司地址|联系地址|附近|对面|大厦|工业园|园区|楼层|住所|所在地|目印|丁目|番地|주소|랜드마크|인근|ที่อยู่|จุดสังเกต|สถานที่สำคัญ|อาคาร|ซอย|ถนน|แขวง|เขต|ตำบล|อำเภอ|จังหวัด)/iu;

/** 绝不作为自然人姓名的多语种 CTA 按钮、导航与交互短语（折叠 ASCII 小写后匹配）。 */
const MULTILINGUAL_CTA_OR_BUTTON_RE =
  /^(?:call\s*(?:us|now|today|back)?|click\s*(?:to\s*call|here)|chat\s*(?:now|with\s*us|online|zalo|whatsapp)?|talk\s*to\s*us|get\s*in\s*touch|contact(?:\s*us|\s*now|\s*form|\s*info(?:rmation)?|\s*details)?|send\s*(?:message|email|mail|inquiry)|email\s*us|mail\s*us|request\s*(?:a\s*)?quote|get\s*(?:a\s*)?quote|book\s*(?:now|online|a\s*call)|schedule\s*(?:now|a\s*call)|learn\s*more|read\s*more|view\s*more|see\s*more|save\s*listing|sign\s*(?:in|up)|log\s*(?:in|out)|subscribe|join\s*now|apply\s*now|buy\s*now|order\s*now|start\s*chat|free\s*consultation|follow\s*us|connect\s*with\s*us|goi\s*(?:ngay|dien)|nhan\s*(?:tin|facebook|zalo)|gui\s*(?:email|tin\s*nhan)|lien\s*he(?:\s*ngay)?|tu\s*van(?:\s*ngay)?|dat\s*hang|xem\s*them|ho\s*tro|dang\s*(?:nhap|ky)|ligue\s*(?:ja|agora)|ligar|fale\s*conosco|chamar\s*no\s*whatsapp|enviar\s*mensagem|solicitar\s*orcamento|entre\s*em\s*contato|saiba\s*mais|atendimento|llamar\s*(?:ahora|ya)?|llamanos|llama\s*ahora|contactanos|escribir\s*por\s*whatsapp|enviar\s*mensaje|cotizar|solicitar\s*cotizacion|ver\s*mas|iniciar\s*sesion|hablar\s*con|jetzt\s*anrufen|anrufen|kontakt\s*aufnehmen|nachricht\s*senden|mehr\s*erfahren|angebot\s*anfordern|noch\s*fragen|termin\s*vereinbaren|appeler|appelez\s*nous|nous\s*contacter|contactez\s*nous|envoyer\s*un\s*message|demander\s*un\s*devis|en\s*savoir\s*plus|chiama\s*ora|chiamaci|contattaci|invia\s*messaggio|richiedi\s*preventivo|scopri\s*di\s*piu|scrivici|hemen\s*ara|bizi\s*arayin|iletisime\s*gec|mesaj\s*gonder|teklif\s*al|daha\s*fazla|zadzwon(?:\s*teraz)?|skontaktuj\s*sie|wyslij\s*wiadomosc|zapytaj\s*o\s*oferte|wiecej\s*informacji|pozvonit|svyazatsya|napisat|zakazat\s*zvonok|ostavit\s*zayavku|podrobnee)$/iu;

/** 绝不作为自然人姓名的部门、行业分类、服务名称、医疗/行政岗位及页面组件词。 */
const NON_PERSON_CATEGORY_DEPT_OR_ROLE_TOKENS: ReadonlySet<string> = new Set([
  // 业务/分类/服务词
  'arquitectura', 'construccion', 'construcao', 'architecture', 'construction', 'abogados',
  'forecast', 'subscriptions', 'subscription', 'briefkasten', 'digitaler', 'digitale',
  'distribution', 'distribuicao', 'distribucion', 'vergabestelle', 'burgerburo', 'buergerburo',
  'rathaus', 'verwaltung', 'poststelle', 'vermittlung', 'geschaeftsstelle', 'geschaftsstelle',
  'dienstleistung', 'dienstleistungen', 'service', 'services', 'servicio', 'servicios', 'servico',
  'servicos', 'comercial', 'commercial', 'fracionado', 'cotacao', 'coleta', 'rastreamento',
  'faturamento', 'financeiro', 'juridico', 'ouvidoria', 'atendimento', 'orcamento',
  'catalog', 'catalogue', 'directory', 'listing', 'listings', 'category', 'categories',
  'categoria', 'categorias', 'products', 'product', 'pricing', 'billing', 'invoicing',
  'shipping', 'delivery', 'returns', 'warranty', 'reservations', 'reservation', 'booking',
  'bookings', 'admissions', 'appointments', 'careers', 'recruiting', 'recruitment', 'investors',
  'press', 'media', 'events', 'webinars', 'resources', 'downloads', 'documentation', 'helpdesk',
  'feedback', 'complaints', 'reception', 'accueil', 'secretariat', 'direction', 'administration',
  'customer', 'customers', 'client', 'clients', 'support', 'hotline', 'helpline', 'switchboard',
  'zentrale', 'vertrieb', 'vertriebsinnendienst', 'vertriebsaußendienst', 'vertriebsaussendienst', 'einkauf', 'verkauf', 'sales', 'marketing', 'procurement', 'purchasing',
  'operations', 'finance', 'accounting', 'logistics', 'engineering', 'manufacturing', 'production',
  'technology', 'technologies', 'solutions', 'systems', 'consulting', 'consultoria', 'agency',
  'studio', 'clinic', 'hospital', 'hotel', 'albergo', 'motel', 'resort', 'restaurant', 'pharmacy',
  'church', 'school', 'academy', 'college', 'university', 'center', 'centre', 'mission', 'charity',
  'institute', 'foundation', 'association', 'chamber', 'ministry', 'municipality', 'department',
  'division', 'office', 'oficina', 'ofis', 'ofisi', 'abteilung', 'dzial', 'equipo', 'equipe',
  'team', 'group', 'grupo', 'holding', 'holdings', 'trading', 'industrial', 'industries',
  'international', 'global', 'national', 'enterprise', 'enterprises', 'company', 'empresa',
  'firma', 'societe', 'corporate', 'business', 'official', 'online', 'portal', 'website',
  // 多语种岗位头衔词（绝不当作姓名本身）
  'psychomotricien', 'psychomotricienne', 'coordinatrice', 'coordinateur', 'coordinador',
  'coordinadora', 'coordinator', 'infirmier', 'infirmiere', 'medecin', 'animateur', 'animatrice',
  'kinesitherapeute', 'ergotherapeute', 'psychologue', 'dieteticienne', 'aide-soignant',
  'director', 'directora', 'directeur', 'directrice', 'direttore', 'diretor', 'diretora',
  'manager', 'executive', 'gerente', 'gerant', 'gerante', 'president', 'presidente', 'presidenta',
  'chairman', 'chairwoman', 'founder', 'cofounder', 'owner', 'proprietor', 'partner',
  'geschaeftsfuehrer', 'geschaftsfuhrer', 'geschaeftsleitung', 'inhaber', 'inhaberin',
  'prokurist', 'vorstand', 'vertriebsleiter', 'einkaufsleiter', 'projektleiter', 'abteilungsleiter',
  'ansprechpartner', 'ansprechpartnerin', 'sachbearbeiter', 'sachbearbeiterin', 'assistenz',
  'assistant', 'asistente', 'specialist', 'especialista', 'supervisor', 'supervisora',
  'consultant', 'consultor', 'consultora', 'advisor', 'asesor', 'asesora', 'representative',
  'representante', 'responsable', 'responsavel', 'encargado', 'encargada', 'jefe', 'jefa',
  'dyrektor', 'prezes', 'kierownik', 'wlasciciel', 'yetkili', 'temsilci', 'mudur', 'baskan',
  'konsultant', 'menedzher', 'rukovoditel', 'spetsialist', 'nachalnik', 'osnovatel',
]);

/** 常见非人名字段标签（用于 DOM 表单/名录字段上下文排除：如 Ciudad / City / Ort / Category / Address / Land Mark）。 */
export const NON_PERSON_FIELD_LABEL_RE =
  /^(?:city|ciudad|ort|stadt|ville|citt[àa]|localidad|localit[ée]|town|state|estado|province|provincia|region|country|pa[ií]s|land|pays|location|ubicaci[óo]n|standort|address|direcci[óo]n|endere[çc]o|indirizzo|adresse|anschrift|anfahrt|stra[sß]e|street|road|land\s*mark|landmarks?|near|opposite|directions?|map|route|building|floor|suite|unit|plot|block|referencia|refer[eê]ncia|rep[eè]re|ориентир|адрес|địa\s*chỉ|ที่อยู่|จุดสังเกต|地标|地址|住所|주소|postleitzahl|plz|zip(?:\s*code)?|pin(?:\s*code)?|postal(?:\s*code)?|postcode|category|categor[ií]a|kategorie|cat[ée]gorie|sector|industry|branche|department|departamento|abteilung|company|empresa|firma|soci[ée]t[ée]|organization|organisation|website|webseite|web|url|hours|horario|opening|fax(?:\s*(?:number|no\.?|nr\.?))?|telefax|faks|vat|tax|nip|hrb|siret|post|raum|room|zimmer)\s*[:：]?$/iu;

export const NON_PERSON_FIELD_CLASS_RE =
  /(?:^|[\s_-])(?:ciudad|city|ort|stadt|ville|estado|state|province|provincia|country|pais|location|standort|landmark|land[-_]?mark|directions|field[-_]?address|address[-_]?(?:field|line|value|text|city|block)|street[-_]?address|direccion|endereco|indirizzo|adresse|anschrift|street|postal|postcode|pincode|zip|category|categoria|sector|industry|company[-_]?name|empresa[-_]?nombre|firma[-_]?name|field[-_]?(?:company|empresa|firma)|website|webseite|hours|horario|fax)(?:$|[\s_-])/iu;

let cachedCountryAndCapitalPhrases: Set<string> | null = null;

function foldGeoPhrase(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/['’`.,()-]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function getWorldGeoPhraseSet(): Set<string> {
  if (cachedCountryAndCapitalPhrases) return cachedCountryAndCapitalPhrases;
  const set = new Set<string>(MAJOR_WORLD_GEO_PHRASES);
  const addPhrase = (raw: string | undefined) => {
    if (!raw) return;
    const f = foldGeoPhrase(raw);
    if (f.length >= 3) set.add(f);
  };
  for (const c of countries) {
    addPhrase(c.name?.common);
    addPhrase(c.name?.official);
    if (c.name?.native) {
      for (const nv of Object.values(c.name.native)) {
        addPhrase(nv?.common);
        addPhrase(nv?.official);
      }
    }
    if (Array.isArray(c.capital)) {
      for (const cap of c.capital) addPhrase(cap);
    }
    addPhrase(c.region);
    addPhrase(c.subregion);
    if (c.translations) {
      for (const tr of Object.values(c.translations)) {
        addPhrase(tr?.common);
      }
    }
  }
  cachedCountryAndCapitalPhrases = set;
  return set;
}

/** 使用 `#1355` GLEIF ISO 20275 ELF 法定形式表检测文本是否带企业法定形式后缀/前缀。 */
export function hasGleifLegalForm(raw: string): boolean {
  const cleaned = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s&]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return false;
  const tokens = cleaned.split(' ').filter(Boolean);
  if (tokens.length < 2) return false;

  // 对常见与人名/连接词可能碰撞的超短单字母/双字母前缀做谨慎校验，其余查 GLEIF ELF 表
  const maxSuf = Math.min(MAX_LEGAL_SUFFIX_TOKENS, tokens.length - 1);
  for (let len = maxSuf; len >= 1; len -= 1) {
    const phrase = tokens.slice(tokens.length - len).join(' ');
    if (len === 1 && phrase.length <= 2) {
      // 仅拦明确商业法定形式缩写（ag/kg/ug/bv/nv/ab/oy/sa/sl/as/se/co），排除偶然名字缩写
      if (
        !new Set(['ag', 'kg', 'ug', 'bv', 'nv', 'ab', 'oy', 'sa', 'sl', 'as', 'se', 'co', 'lp']).has(
          phrase,
        )
      ) {
        continue;
      }
    }
    if (LEGAL_SUFFIX_MAP.has(phrase)) return true;
  }

  const maxPre = Math.min(MAX_LEGAL_PREFIX_TOKENS, tokens.length - 1);
  for (let len = maxPre; len >= 1; len -= 1) {
    const phrase = tokens.slice(0, len).join(' ');
    if (phrase.length < 3) continue;
    if (LEGAL_PREFIX_MAP.has(phrase)) return true;
  }
  return false;
}

/** 检测候选字符串是否命中地理/城市/国家/ROR机构/GLEIF法定形式/按钮/部门分类否定表。 */
export function isRejectedNonPersonEntity(
  raw: string,
  opts?: {
    companyDomain?: string | null;
    hasGivenName?: boolean;
  },
): boolean {
  const trimmed = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!trimmed) return true;

  // 1) CJK / 泰语 / 地址地标短语否定
  if (ADDRESS_OR_LANDMARK_PHRASE_RE.test(trimmed)) {
    return true;
  }
  if (/[\u4E00-\u9FFF\uAC00-\uD7A3]/u.test(trimmed)) {
    const compact = trimmed.replace(/\s+/gu, '');
    if (
      NON_PERSON_CJK_PHRASE_RE.test(compact) ||
      CJK_NON_PERSON_ENTITY_RE.test(compact) ||
      KOREAN_NON_PERSON_ENTITY_RE.test(compact)
    ) {
      return true;
    }
  }

  // 2) ASCII 折叠形态（西里尔同步转写）
  const foldedForPhrase = /[\u0400-\u04FF]/u.test(trimmed)
    ? transliterateCyrillicToLatin(trimmed).replace(/[^a-z0-9\s]+/gu, ' ').replace(/\s+/gu, ' ').trim()
    : foldGeoPhrase(trimmed);
  if (!foldedForPhrase) return true;

  // 3) 多语种 CTA / 按钮文案 / 地址地标短语（折叠后再检一次）
  if (MULTILINGUAL_CTA_OR_BUTTON_RE.test(foldedForPhrase)) return true;
  if (ADDRESS_OR_LANDMARK_PHRASE_RE.test(foldedForPhrase)) return true;

  // 4) 开放地理全串匹配（world-countries 国家/首都/区域 + IANA 主要城市）
  const geoSet = getWorldGeoPhraseSet();
  if (geoSet.has(foldedForPhrase)) return true;

  // 5) GLEIF ISO 20275 ELF 法定形式表
  if (hasGleifLegalForm(trimmed)) return true;

  // 6) ROR 203k 非企业机构（大学/医院/政府/NGO）
  if (foldedForPhrase.length >= 6 && isKnownRorNonCompanyName(foldedForPhrase)) {
    return true;
  }

  // 7) 词级否定表：地理/街道通名、部门/分类/职位词
  const rawOriginTokens = trimmed
    .normalize('NFC')
    .toLowerCase()
    .split(/[^0-9\p{L}]+/u)
    .filter(Boolean);
  const tokens = foldedForPhrase.split(' ').filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (GEOGRAPHIC_OR_PLACE_TOKENS.has(tok)) {
      const vnGeoExact = VIETNAMESE_TONE_SENSITIVE_GEO_TOKENS[tok];
      if (vnGeoExact) {
        const matchingOrig = rawOriginTokens.find((rt) => foldGeoPhrase(rt) === tok);
        if (matchingOrig && /[^\u0020-\u007e]/u.test(matchingOrig) && matchingOrig !== vnGeoExact) {
          continue;
        }
      }
      return true;
    }
    if (NON_PERSON_CATEGORY_DEPT_OR_ROLE_TOKENS.has(tok)) return true;
  }

  // 8) 与本公司域名主干一致（如 "JMCL Distribution" 对 jmcldistribution.com）：
  // 仅当候选不含 Wikidata 常用名时按域名主干拦截，防止误杀以个人姓名建站的独立顾问
  if (opts?.companyDomain && !opts.hasGivenName) {
    const domStem = opts.companyDomain
      .toLowerCase()
      .replace(/^www\./u, '')
      .split('.')[0]
      ?.replace(/[^a-z0-9]/gu, '');
    const candCompact = foldedForPhrase.replace(/[^a-z0-9]/gu, '');
    if (domStem && domStem.length >= 4 && candCompact === domStem) {
      return true;
    }
  }

  return false;
}

/**
 * 白名单强证据自然人姓名判定：
 * 必须通过全部否定表，且满足下面任一条强证据：
 *  A. 至少一个词命中 `#1355` Wikidata CC0 常用名表（支持拉丁折叠与西里尔转写）；
 *  B. 中日韩 2–4 字姓名（常用姓氏表 + 形态校验，排除 `CJK_NON_PERSON_ENTITY_RE`）；
 *  C. 来自可信结构化数据（JSON-LD `Organization` 关联的 `Person`/`ContactPoint`，或 hCard/vCard `.fn`）。
 */
export function hasWhitelistPersonNameEvidence(
  cleanedName: string,
  opts?: {
    structuredSource?: 'json_ld_org_person' | 'hcard_fn' | 'personal_email_match' | null;
    companyDomain?: string | null;
  },
): boolean {
  const trimmed = cleanedName.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!trimmed) return false;

  // CJK 路径
  if (/[\u4E00-\u9FFF\uAC00-\uD7A3]/u.test(trimmed)) {
    if (isRejectedNonPersonEntity(trimmed, { companyDomain: opts?.companyDomain, hasGivenName: false })) {
      return false;
    }
    return isVerifiedCjkPersonName(trimmed) || Boolean(opts?.structuredSource);
  }

  const tokens = trimmed.split(/\s+/u).filter(Boolean);
  if (tokens.length < 2 || tokens.length > 5) return false;

  // 检查是否存在常用名（优先首词与末词，同时支持三词俄语 "姓 名 父称" 的中间词）
  let matchedGivenName = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!.replace(/^['’`.,-]+|['’`.,-]+$/gu, '');
    if (!tok) continue;
    // 短名（2–3 字母）仅允许在首词或末词出现，避免中间介词/缩写误触发
    const allowShort = i === 0 || i === tokens.length - 1;
    if (isKnownGivenNameToken(tok, allowShort)) {
      matchedGivenName = true;
      break;
    }
  }

  if (
    isRejectedNonPersonEntity(trimmed, {
      companyDomain: opts?.companyDomain,
      hasGivenName: matchedGivenName,
    })
  ) {
    return false;
  }

  if (matchedGivenName) return true;
  if (
    opts?.structuredSource === 'json_ld_org_person' ||
    opts?.structuredSource === 'hcard_fn' ||
    opts?.structuredSource === 'personal_email_match'
  ) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 宽口径自然人识别（仅用于防个人号泄漏进公司渠道与竞争槽位计数，绝不放宽挂人白名单！）
// ---------------------------------------------------------------------------

/** 越南常见姓氏（覆盖 >95% 越南人口，折叠 ASCII 小写后比对）。 */
const VIETNAMESE_COMMON_SURNAMES: ReadonlySet<string> = new Set([
  'nguyen', 'tran', 'le', 'pham', 'hoang', 'huynh', 'phan', 'vu', 'vo', 'dang',
  'bui', 'do', 'ho', 'ngo', 'duong', 'ly', 'dao', 'doan', 'vuong', 'trinh',
  'dinh', 'lam', 'phung', 'mai', 'to', 'truong', 'ha', 'tang', 'chau', 'quach',
  'ta', 'luong', 'cao', 'thai', 'luu', 'kieu', 'chu', 'la', 'ton', 'mac',
]);

/** 越南语常见非人名企业/地址/页面词（防把公司名或地名误当越南人名）。 */
const VIETNAMESE_NON_PERSON_RE =
  /(?<![\p{L}\p{N}_])(?:c[ôo]ng\s*ty|tnhh|c[ổo]\s*ph[ầa]n|doanh\s*nghi[ệe]p|chi\s*nh[áa]nh|v[ăa]n\s*ph[òo]ng|tr[ụu]\s*s[ởo]|đ[ịi]a\s*ch[ỉi]|đ[ưươ]ng|ph[ưươ]ng|qu[ậa]n|huy[ệe]n|t[ỉi]nh|th[àa]nh\s*ph[ốo]|li[êe]n\s*h[ệe]|t[ổo]ng\s*đ[àa]i|hotline|email|website|s[ảa]n\s*ph[ẩa]m|d[ịi]ch\s*v[ụu]|trang\s*ch[ủu]|gi[ớo]i\s*thi[ệe]u|tin\s*t[ứu]c)(?![\p{L}\p{N}_])/iu;

/** 泰语称谓前缀（คุณ/นาย/นาง/นางสาว/น.ส./ดร./ผศ./รศ./ศ./อ./นพ./พญ.，泰语中称谓常与名字无空格紧连）。 */
const THAI_HONORIFIC_NAME_RE =
  /^(?:คุณ|นาย|นางสาว|นาง|น\.ส\.|ดร\.|ผศ\.|รศ\.|ศ\.|อ\.|นพ\.|พญ\.|ทพ\.)\s*[\u0E00-\u0E7F]{2,32}(?:\s+[\u0E00-\u0E7F]{2,32})?$/u;

/** 泰语常见企业/地址/栏目词（防止把泰语公司名或地址当成人名）。 */
const THAI_NON_PERSON_ENTITY_RE =
  /(?:บริษัท|ห้างหุ้นส่วน|จำกัด|มหาชน|สำนักงาน|สาขา|แผนก|ฝ่ายบริการ|ศูนย์บริการ|ติดต่อ|โทร(?:ศัพท์)?|แฟกซ์|แฟ็กซ์|อีเมล|เวลาทำการ|ที่อยู่|แผนที่|ถนน|ซอย|แขวง|เขต|ตำบล|อำเภอ|จังหวัด|กรุงเทพ|บริการ|สินค้า|ผลิตภัณฑ์|หน้าแรก|เกี่ยวกับเรา|ข่าวสาร|บทความ|นโยบาย|ลิขสิทธิ์|โชว์รูม|โรงงาน|คลังสินค้า|อาคาร|ฝ่ายขาย|ฝ่ายการตลาด|ฝ่ายจัดซื้อ)/u;

/** 特征鲜明的 4+ 字母越南姓氏（即使在英文版官网省略变音符且仅写 2 词如 "Nguyen Tuan" / "Tran Linh" 仍高置信度为越南姓氏）。 */
const DISTINCTIVE_VIETNAMESE_SURNAMES: ReadonlySet<string> = new Set([
  'nguyen', 'tran', 'pham', 'hoang', 'huynh', 'phan', 'dang', 'duong',
  'truong', 'dinh', 'doan', 'trinh', 'luong', 'phung', 'vuong', 'kieu',
  'quach', 'nghiem', 'khong',
]);

/**
 * 宽口径泰语自然人名检测（仅用于「拦截个人号进公司渠道」和「竞争槽位/共用号计数」，不用于强证据挂人）：
 * - 命中泰语称谓 + 泰文名字（如 `คุณนุช`、`คุณรัตน์`、`นายสมชาย ใจดี`、`กัญภร ทองสุ่มมาตร์ (คุณส้ม)`）；
 * - 括号内含泰语称谓昵称（如 `สมชาย (คุณต้น)`）；
 * - 或纯 2 段空格分隔泰文姓名（排除企业/地址/栏目词）。
 */
export function isBroadThaiPersonName(raw: string): boolean {
  const normalized = raw.normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (!normalized || normalized.length < 3 || normalized.length > 80) return false;
  if (!/[\u0E00-\u0E7F]/u.test(normalized)) return false;
  // 若尾部括号里是泰语称谓+昵称（如 `กัญภร ทองสุ่มมาตร์ (คุณส้ม)`、`สมชาย (คุณต้น)`），排除企业/地址词后直接判为泰语人名
  const parenMatch = /\s*[(（]\s*([^()（）]{2,28})\s*[)）]\s*$/u.exec(normalized);
  if (parenMatch) {
    const inner = parenMatch[1]!.trim();
    const outer = normalized.slice(0, parenMatch.index).replace(/^[-–—•·:\s]+|[-–—•·:\s]+$/gu, '').trim();
    if (
      THAI_HONORIFIC_NAME_RE.test(inner) &&
      !THAI_NON_PERSON_ENTITY_RE.test(inner) &&
      !THAI_NON_PERSON_ENTITY_RE.test(outer)
    ) {
      return true;
    }
  }
  const cleaned = normalized
    .replace(/\s*[(（][^()（）]{1,28}[)）]\s*$/u, '')
    .replace(/^[-–—•·:\s]+|[-–—•·:\s]+$/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned || cleaned.length < 3 || cleaned.length > 64) return false;
  if (!/[\u0E00-\u0E7F]/u.test(cleaned)) return false;
  if (/[0-9@/\\|<>?!&+=*#%$€£()（）[\],:]/u.test(cleaned)) return false;
  if (THAI_NON_PERSON_ENTITY_RE.test(cleaned)) return false;
  if (THAI_HONORIFIC_NAME_RE.test(cleaned)) return true;
  // 纯两段泰文名+姓（如 "สมชาย ใจดี"），每段 2–24 字
  return /^[\u0E00-\u0E7F]{2,24}\s+[\u0E00-\u0E7F]{2,28}$/u.test(cleaned);
}

/**
 * 宽口径越南语自然人名检测（仅用于防泄漏与竞争槽位计数，不用于强证据挂人）：
 * - 命中越南语称谓（Anh / Chị / Ông / Bà / Cô / Chú / Em / Bác / Thầy / TS. / ThS. / KS. / BS.）+ 首字母大写单名或全名；
 * - 或 2–5 词首字母大写越南文人名且首词命中高频越南姓氏（排除公司/地址/栏目词）。
 */
export function isBroadVietnamesePersonName(raw: string): boolean {
  const cleaned = raw
    .normalize('NFC')
    .replace(/\s*[(（][^()（）]{1,24}[)）]\s*$/u, '')
    .replace(/^[-–—•·:\s]+|[-–—•·:\s]+$/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned || cleaned.length < 4 || cleaned.length > 64) return false;
  if (/[0-9@/\\|<>?!&+=*#%$€£()（）[\],:]/u.test(cleaned)) return false;
  if (VIETNAMESE_NON_PERSON_RE.test(cleaned)) return false;
  if (hasGleifLegalForm(cleaned)) return false;

  // 1) 越南语称谓 + 名/全名（如 `Chị Lan`、`Anh Tuấn`、`Ông Nguyễn Văn A`）
  if (
    /^(?:Anh|Ch[ịi]|Ông|Bà|Cô|Chú|Em|Bác|Th[ầa]y|BS\.?|KS\.?|TS\.?|ThS\.?|PGS\.?|GS\.?)\s+\p{Lu}[\p{L}'’-]{0,22}(?:\s+\p{Lu}[\p{L}'’-]{0,22}){0,3}$/u.test(
      cleaned,
    )
  ) {
    return !isRejectedNonPersonEntity(cleaned);
  }

  // 2) 2–5 词首字母大写姓名，首词命中高频越南姓氏，且含越南语变音、3+ 词形态或特征鲜明 4+ 字母越南姓氏
  const words = cleaned.split(/\s+/u).filter(Boolean);
  if (words.length < 2 || words.length > 5) return false;
  if (!words.every((w) => /^\p{Lu}\p{Ll}{0,20}$/u.test(w))) return false;
  const firstFolded = foldLatinTokenVariants(words[0]!)[0] ?? '';
  if (!VIETNAMESE_COMMON_SURNAMES.has(firstFolded)) return false;
  if (isRejectedNonPersonEntity(cleaned)) return false;
  const hasViDiacritic = /[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/iu.test(
    cleaned,
  );
  return hasViDiacritic || words.length >= 3 || DISTINCTIVE_VIETNAMESE_SURNAMES.has(firstFolded);
}

/**
 * 宽口径东亚（中日韩）称谓/单姓人名检测（仅用于防个人号泄漏进公司渠道与竞争槽位计数，不放宽强证据挂人）：
 * - 命中 `isVerifiedCjkPersonName`（2–4 字中日韩全名）；
 * - 日本语称谓：`田中さん`、`浅井様`、`佐藤氏`、`山田先生`（排除 `お客様`/`皆様`/`ご担当者様`/`会員様`）；
 * - 韩语称谓：`김민수 씨`、`이영희님`、`박 과장`、`김 팀장`（排除 `고객님`/`회원님`/`선생님` 单独出现）；
 * - 中文称谓：`王先生`、`李女士`、`张小姐`、`陈经理`、`林总`（排除 `客户先生`/`各位女士`）。
 */
const NON_PERSON_CJK_HONORIFIC_RE =
  /^(?:お客|お客様|皆|皆様|会員|会員様|ご?担当者?|取引先|企業|法人|関係各位|客户|各位|尊敬的|고객|회원|방문자|여러분|선생|사장|대표|관리자|담당자|운영자)(?:様|さま|さん|님|씨|先生|女士|小姐)?$/u;

export function isBroadEastAsianPersonName(raw: string): boolean {
  const cleaned = raw
    .normalize('NFC')
    .replace(/\s*[(（][^()（）]{1,24}[)）]\s*$/u, '')
    .replace(/^[-–—•·:\s]+|[-–—•·:\s]+$/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 20) return false;
  if (/[0-9@/\\|<>?!&+=*#%$€£()（）[\],:]/u.test(cleaned)) return false;
  if (isVerifiedCjkPersonName(cleaned)) return true;
  if (NON_PERSON_CJK_PHRASE_RE.test(cleaned.replace(/\s+/gu, ''))) return false;
  if (CJK_NON_PERSON_ENTITY_RE.test(cleaned.replace(/\s+/gu, ''))) return false;

  // 日语称谓：漢字/ひらがな/カタカナ 1–6 字 + さん/様/さま/氏/先生
  const jpMatch = /^([\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF]{1,6})\s*(?:さん|様|さま|氏|先生)$/u.exec(cleaned);
  if (jpMatch) {
    const stem = jpMatch[1]!;
    if (!NON_PERSON_CJK_HONORIFIC_RE.test(stem) && !NON_PERSON_CJK_HONORIFIC_RE.test(cleaned)) {
      return true;
    }
  }
  // 韩语称谓：谚文 1–4 字 + 씨/님 或 常见韩国姓氏(1字)+可选名字+职务简称
  const krMatch = /^([\uAC00-\uD7A3]{1,4})\s*(?:씨|님)$/u.exec(cleaned);
  if (krMatch) {
    const stem = krMatch[1]!;
    if (!NON_PERSON_CJK_HONORIFIC_RE.test(stem) && !NON_PERSON_CJK_HONORIFIC_RE.test(cleaned)) {
      return true;
    }
  }
  const krRoleMatch = /^([\uAC00-\uD7A3]{1,3})\s*(?:팀장|부장|과장|차장|대리|실장|매니저)$/u.exec(cleaned);
  if (krRoleMatch) {
    const stem = krRoleMatch[1]!;
    if (CJK_COMMON_SURNAMES_ONE_CHAR.has(stem[0]!)) return true;
  }
  // 中文称谓：1–3 汉字 + 先生/女士/小姐，或常见中文姓氏 + 经理/总监/主管/总/老师/工
  const zhHonMatch = /^([\u4E00-\u9FFF]{1,3})\s*(?:先生|女士|小姐)$/u.exec(cleaned);
  if (zhHonMatch) {
    const stem = zhHonMatch[1]!;
    if (!NON_PERSON_CJK_HONORIFIC_RE.test(stem) && !NON_PERSON_CJK_HONORIFIC_RE.test(cleaned)) {
      return true;
    }
  }
  const zhRoleMatch = /^([\u4E00-\u9FFF]{1,2})(?:经理|总监|主管|总|老师|工)$/u.exec(cleaned);
  if (zhRoleMatch) {
    const stem = zhRoleMatch[1]!;
    if (
      (stem.length === 1 && CJK_COMMON_SURNAMES_ONE_CHAR.has(stem)) ||
      (stem.length === 2 && CJK_COMMON_SURNAMES_TWO_CHAR.has(stem))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 宽口径单名检测（如人员卡片/表格单元格里只写了名没有姓："Deepa"、"Pooja"、"Edson"、"Somchai"）：
 * 仅用于防泄漏与竞争槽位计数，绝不放宽强证据挂人。
 */
export function isBroadSingleGivenName(raw: string): boolean {
  const cleaned = raw
    .normalize('NFKC')
    .replace(/^[-–—•·:\s]+|[-–—•·:\s]+$/gu, '')
    .trim();
  if (!cleaned || cleaned.length < 3 || cleaned.length > 24) return false;
  if (!/^\p{Lu}\p{Ll}{2,23}$/u.test(cleaned)) return false;
  if (isRejectedNonPersonEntity(cleaned)) return false;
  return isKnownGivenNameToken(cleaned, false);
}
