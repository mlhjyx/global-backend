import { findAssociationDirectoryByDomain } from './association-directory-catalog';
import { normalizeCountryValue } from './company-normalization';
import { readDirectoryAddress, type DirectoryAddress } from './directory-address-contract';
import {
  classifyDirectoryLabel,
  getDirectoryTableHeaderCells,
  splitInlineMultilingualFields,
} from './directory-multilingual-labels';
import { normalizeCompanyName } from './identity';

export interface ExtractDirectoryCardAddressOptions {
  node: Element;
  extraRoots?: readonly Element[];
  pageUrl: string;
  owned: (el: Element) => boolean;
  ownedElements?: readonly Element[];
  companyName: string;
  companyNorm?: string;
  modalAddressBlock?: Element;
  phoneCountryHint?: string;
  catalogSingleCountry?: string | null;
  secretariatFingerprints?: ReadonlySet<string>;
  tableHeadersCache?: WeakMap<Element, readonly string[]>;
  checkBudget?: () => void;
}

export interface ParseDirectoryCardAddressOptions {
  companyName?: string;
  companyNorm?: string;
  explicitCountry?: string;
  fallbackCity?: string;
  fallbackRegion?: string;
  fallbackPostalCode?: string;
  phoneCountryHint?: string;
  catalogSingleCountry?: string;
  pageTldCountryHint?: string;
  pageLangHint?: string;
}

/** Official 81 provinces of Türkiye mapped from Turkish-folded lowercase key to canonical name and 2-digit postal plate prefix. */
const TR_PROVINCES: ReadonlyMap<string, { name: string; plate: string }> = new Map([
  ['adana', { name: 'Adana', plate: '01' }],
  ['adiyaman', { name: 'Adıyaman', plate: '02' }],
  ['afyonkarahisar', { name: 'Afyonkarahisar', plate: '03' }],
  ['afyon', { name: 'Afyonkarahisar', plate: '03' }],
  ['agri', { name: 'Ağrı', plate: '04' }],
  ['amasya', { name: 'Amasya', plate: '05' }],
  ['ankara', { name: 'Ankara', plate: '06' }],
  ['antalya', { name: 'Antalya', plate: '07' }],
  ['artvin', { name: 'Artvin', plate: '08' }],
  ['aydin', { name: 'Aydın', plate: '09' }],
  ['balikesir', { name: 'Balıkesir', plate: '10' }],
  ['bilecik', { name: 'Bilecik', plate: '11' }],
  ['bingol', { name: 'Bingöl', plate: '12' }],
  ['bitlis', { name: 'Bitlis', plate: '13' }],
  ['bolu', { name: 'Bolu', plate: '14' }],
  ['burdur', { name: 'Burdur', plate: '15' }],
  ['bursa', { name: 'Bursa', plate: '16' }],
  ['canakkale', { name: 'Çanakkale', plate: '17' }],
  ['cankiri', { name: 'Çankırı', plate: '18' }],
  ['corum', { name: 'Çorum', plate: '19' }],
  ['denizli', { name: 'Denizli', plate: '20' }],
  ['diyarbakir', { name: 'Diyarbakır', plate: '21' }],
  ['edirne', { name: 'Edirne', plate: '22' }],
  ['elazig', { name: 'Elazığ', plate: '23' }],
  ['erzincan', { name: 'Erzincan', plate: '24' }],
  ['erzurum', { name: 'Erzurum', plate: '25' }],
  ['eskisehir', { name: 'Eskişehir', plate: '26' }],
  ['gaziantep', { name: 'Gaziantep', plate: '27' }],
  ['giresun', { name: 'Giresun', plate: '28' }],
  ['gumushane', { name: 'Gümüşhane', plate: '29' }],
  ['hakkari', { name: 'Hakkari', plate: '30' }],
  ['hatay', { name: 'Hatay', plate: '31' }],
  ['isparta', { name: 'Isparta', plate: '32' }],
  ['mersin', { name: 'Mersin', plate: '33' }],
  ['icel', { name: 'Mersin', plate: '33' }],
  ['istanbul', { name: 'İstanbul', plate: '34' }],
  ['izmir', { name: 'İzmir', plate: '35' }],
  ['kars', { name: 'Kars', plate: '36' }],
  ['kastamonu', { name: 'Kastamonu', plate: '37' }],
  ['kayseri', { name: 'Kayseri', plate: '38' }],
  ['kirklareli', { name: 'Kırklareli', plate: '39' }],
  ['kirsehir', { name: 'Kırşehir', plate: '40' }],
  ['kocaeli', { name: 'Kocaeli', plate: '41' }],
  ['izmit', { name: 'Kocaeli', plate: '41' }],
  ['konya', { name: 'Konya', plate: '42' }],
  ['kutahya', { name: 'Kütahya', plate: '43' }],
  ['malatya', { name: 'Malatya', plate: '44' }],
  ['manisa', { name: 'Manisa', plate: '45' }],
  ['kahramanmaras', { name: 'Kahramanmaraş', plate: '46' }],
  ['mardin', { name: 'Mardin', plate: '47' }],
  ['mugla', { name: 'Muğla', plate: '48' }],
  ['mus', { name: 'Muş', plate: '49' }],
  ['nevsehir', { name: 'Nevşehir', plate: '50' }],
  ['nigde', { name: 'Niğde', plate: '51' }],
  ['ordu', { name: 'Ordu', plate: '52' }],
  ['rize', { name: 'Rize', plate: '53' }],
  ['sakarya', { name: 'Sakarya', plate: '54' }],
  ['samsun', { name: 'Samsun', plate: '55' }],
  ['siirt', { name: 'Siirt', plate: '56' }],
  ['sinop', { name: 'Sinop', plate: '57' }],
  ['sivas', { name: 'Sivas', plate: '58' }],
  ['tekirdag', { name: 'Tekirdağ', plate: '59' }],
  ['tokat', { name: 'Tokat', plate: '60' }],
  ['trabzon', { name: 'Trabzon', plate: '61' }],
  ['tunceli', { name: 'Tunceli', plate: '62' }],
  ['sanliurfa', { name: 'Şanlıurfa', plate: '63' }],
  ['usak', { name: 'Uşak', plate: '64' }],
  ['van', { name: 'Van', plate: '65' }],
  ['yozgat', { name: 'Yozgat', plate: '66' }],
  ['zonguldak', { name: 'Zonguldak', plate: '67' }],
  ['aksaray', { name: 'Aksaray', plate: '68' }],
  ['bayburt', { name: 'Bayburt', plate: '69' }],
  ['karaman', { name: 'Karaman', plate: '70' }],
  ['kirikkale', { name: 'Kırıkkale', plate: '71' }],
  ['batman', { name: 'Batman', plate: '72' }],
  ['sirnak', { name: 'Şırnak', plate: '73' }],
  ['bartin', { name: 'Bartın', plate: '74' }],
  ['ardahan', { name: 'Ardahan', plate: '75' }],
  ['igdir', { name: 'Iğdır', plate: '76' }],
  ['yalova', { name: 'Yalova', plate: '77' }],
  ['karabuk', { name: 'Karabük', plate: '78' }],
  ['kilis', { name: 'Kilis', plate: '79' }],
  ['osmaniye', { name: 'Osmaniye', plate: '80' }],
  ['duzce', { name: 'Düzce', plate: '81' }],
]);

const UK_CONSTITUENT = /^(?:England|Scotland|Wales|Northern\s+Ireland)$/iu;

/** UK ceremonial / postal counties that are never standalone Royal Mail Post Towns. */
const UK_COUNTIES = new Set([
  'avon', 'bedfordshire', 'beds', 'berkshire', 'berks', 'buckinghamshire', 'bucks',
  'cambridgeshire', 'cambs', 'cheshire', 'cleveland', 'clwyd', 'cornwall', 'county durham',
  'co durham', 'co. durham', 'cumbria', 'derbyshire', 'derbys', 'devon', 'devonshire',
  'dorset', 'dumfries and galloway', 'dyfed', 'east lothian', 'east riding of yorkshire',
  'east sussex', 'essex', 'fife', 'glamorgan', 'mid glamorgan', 'south glamorgan',
  'west glamorgan', 'gloucestershire', 'glos', 'greater london', 'greater manchester',
  'gwent', 'gwynedd', 'hampshire', 'hants', 'herefordshire', 'hertfordshire', 'herts',
  'highland', 'humberside', 'isle of wight', 'kent', 'lanarkshire', 'north lanarkshire',
  'south lanarkshire', 'lancashire', 'lancs', 'leicestershire', 'leics', 'lincolnshire',
  'lincs', 'merseyside', 'middlesex', 'middx', 'midlothian', 'norfolk', 'north yorkshire',
  'northamptonshire', 'northants', 'northumberland', 'nottinghamshire', 'notts',
  'oxfordshire', 'oxon', 'powys', 'renfrewshire', 'rutland', 'shropshire', 'salop',
  'somerset', 'south yorkshire', 'staffordshire', 'staffs', 'strathclyde', 'suffolk',
  'surrey', 'sussex', 'tyne and wear', 'tyne & wear', 'warwickshire', 'warks',
  'west lothian', 'west midlands', 'west sussex', 'west yorkshire', 'wiltshire', 'wilts',
  'worcestershire', 'worcs', 'yorkshire', 'aberdeenshire', 'angus', 'argyll and bute',
  'ayrshire', 'east ayrshire', 'north ayrshire', 'south ayrshire', 'banffshire',
  'berwickshire', 'caithness', 'clackmannanshire', 'dumbartonshire', 'dunbartonshire',
  'east dunbartonshire', 'west dunbartonshire', 'inverness-shire', 'kincardineshire',
  'kinross-shire', 'kirkcudbrightshire', 'moray', 'nairnshire', 'orkney', 'peeblesshire',
  'perth and kinross', 'perthshire', 'ross-shire', 'roxburghshire', 'selkirkshire',
  'shetland', 'stirlingshire', 'sutherland', 'wigtonshire', 'county antrim', 'antrim',
  'county armagh', 'armagh', 'county down', 'down', 'county fermanagh', 'fermanagh',
  'county londonderry', 'londonderry', 'county derry', 'derry', 'county tyrone', 'tyrone',
  'co antrim', 'co. antrim', 'co armagh', 'co. armagh', 'co down', 'co. down',
  'co fermanagh', 'co. fermanagh', 'co londonderry', 'co. londonderry', 'co derry', 'co. derry',
  'co tyrone', 'co. tyrone',
  'east yorkshire', 'grampian', 'tayside', 'lothian', 'borders', 'scottish borders',
  'south humberside', 'north humberside',
  'flintshire', 'denbighshire', 'carmarthenshire', 'pembrokeshire', 'ceredigion',
  'monmouthshire', 'neath port talbot', 'rhondda cynon taf',
  'torfaen', 'vale of glamorgan', 'anglesey', 'isle of anglesey',
  'isle of man', 'jersey', 'guernsey', 'channel islands',
]);

const CA_PROVINCES: ReadonlyMap<string, string> = new Map([
  ['alberta', 'AB'], ['ab', 'AB'], ['alta', 'AB'],
  ['british columbia', 'BC'], ['bc', 'BC'], ['b.c', 'BC'],
  ['manitoba', 'MB'], ['mb', 'MB'], ['man', 'MB'],
  ['new brunswick', 'NB'], ['nb', 'NB'], ['n.b', 'NB'],
  ['newfoundland and labrador', 'NL'], ['newfoundland', 'NL'], ['nl', 'NL'],
  ['northwest territories', 'NT'], ['nt', 'NT'],
  ['nova scotia', 'NS'], ['ns', 'NS'], ['n.s', 'NS'],
  ['nunavut', 'NU'], ['nu', 'NU'],
  ['ontario', 'ON'], ['on', 'ON'], ['ont', 'ON'],
  ['prince edward island', 'PE'], ['pei', 'PE'], ['pe', 'PE'],
  ['quebec', 'QC'], ['québec', 'QC'], ['qc', 'QC'], ['que', 'QC'],
  ['saskatchewan', 'SK'], ['sk', 'SK'], ['sask', 'SK'],
  ['yukon', 'YT'], ['yt', 'YT'],
]);

const AU_STATES = new Set(['NSW', 'VIC', 'QLD', 'SA', 'WA', 'TAS', 'ACT', 'NT']);
const AU_STATE_NAMES: ReadonlyMap<string, string> = new Map([
  ['new south wales', 'NSW'],
  ['victoria', 'VIC'],
  ['queensland', 'QLD'],
  ['south australia', 'SA'],
  ['western australia', 'WA'],
  ['tasmania', 'TAS'],
  ['australian capital territory', 'ACT'],
  ['northern territory', 'NT'],
]);

const US_STATES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA',
  'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT',
  'VA', 'WA', 'WV', 'WI', 'WY', 'DC',
]);
const US_STATE_NAMES: ReadonlyMap<string, string> = new Map([
  ['alabama', 'AL'], ['alaska', 'AK'], ['arizona', 'AZ'], ['arkansas', 'AR'], ['california', 'CA'],
  ['colorado', 'CO'], ['connecticut', 'CT'], ['delaware', 'DE'], ['florida', 'FL'], ['georgia', 'GA'],
  ['hawaii', 'HI'], ['idaho', 'ID'], ['illinois', 'IL'], ['indiana', 'IN'], ['iowa', 'IA'],
  ['kansas', 'KS'], ['kentucky', 'KY'], ['louisiana', 'LA'], ['maine', 'ME'], ['maryland', 'MD'],
  ['massachusetts', 'MA'], ['michigan', 'MI'], ['minnesota', 'MN'], ['mississippi', 'MS'], ['missouri', 'MO'],
  ['montana', 'MT'], ['nebraska', 'NE'], ['nevada', 'NV'], ['new hampshire', 'NH'], ['new jersey', 'NJ'],
  ['new mexico', 'NM'], ['new york', 'NY'], ['north carolina', 'NC'], ['north dakota', 'ND'], ['ohio', 'OH'],
  ['oklahoma', 'OK'], ['oregon', 'OR'], ['pennsylvania', 'PA'], ['rhode island', 'RI'], ['south carolina', 'SC'],
  ['south dakota', 'SD'], ['tennessee', 'TN'], ['texas', 'TX'], ['utah', 'UT'], ['vermont', 'VT'],
  ['virginia', 'VA'], ['washington', 'WA'], ['west virginia', 'WV'], ['wisconsin', 'WI'], ['wyoming', 'WY'],
  ['district of columbia', 'DC'],
]);

const BR_STATES = new Set([
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA',
  'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO',
]);
const BR_STATE_NAMES: ReadonlyMap<string, string> = new Map([
  ['acre', 'AC'], ['alagoas', 'AL'], ['amapa', 'AP'], ['amazonas', 'AM'], ['bahia', 'BA'],
  ['ceara', 'CE'], ['distrito federal', 'DF'], ['espirito santo', 'ES'], ['goias', 'GO'],
  ['maranhao', 'MA'], ['mato grosso', 'MT'], ['mato grosso do sul', 'MS'], ['minas gerais', 'MG'],
  ['para', 'PA'], ['paraiba', 'PB'], ['parana', 'PR'], ['pernambuco', 'PE'], ['piaui', 'PI'],
  ['rio de janeiro', 'RJ'], ['rio grande do norte', 'RN'], ['rio grande do sul', 'RS'],
  ['rondonia', 'RO'], ['roraima', 'RR'], ['santa catarina', 'SC'], ['sao paulo', 'SP'],
  ['sergipe', 'SE'], ['tocantins', 'TO'],
]);

/** 26 Republic of Ireland counties (distinct from Northern Ireland counties in UK_COUNTIES). */
const IE_COUNTIES = new Set([
  'carlow', 'cavan', 'clare', 'cork', 'donegal', 'dublin', 'galway', 'kerry', 'kildare',
  'kilkenny', 'laois', 'leitrim', 'limerick', 'longford', 'louth', 'mayo', 'meath', 'monaghan',
  'offaly', 'roscommon', 'sligo', 'tipperary', 'waterford', 'westmeath', 'wexford', 'wicklow',
]);
const DUBLIN_DISTRICT_RE = /^Dublin\s+\d{1,2}W?$/iu;
const NL_PROVINCE_ABBR = new Set(['DR', 'FL', 'FR', 'GE', 'GLD', 'GR', 'LI', 'NB', 'NH', 'OV', 'UT', 'ZE', 'ZH']);
const CITY_STATE_COUNTRIES = new Set(['SG', 'LU', 'MC', 'SM', 'VA', 'AD', 'HK', 'MO', 'DJ', 'KW', 'QA', 'BH']);

/** Royal Mail BS7666 strict full UK postcode (enforces sub-district letter on EC1-4 and WC1-2). */
const UK_FULL_POSTCODE_RE =
  /(?:^|[\s,;(])((?:GIR\s*0AA|(?:(?:[A-PR-UWYZ]\d\d?|[A-PR-UWYZ][A-HK-Y]\d\d?|[A-PR-UWYZ]\d[A-HJKPSTUW]|[A-PR-UWYZ][A-HK-Y]\d[ABEHMNPRVWXY]))\s*\d[ABD-HJLNP-UW-Z]{2}))(?=$|[\s,;).])/iu;
const UK_EC_WC_INVALID_RE = /^(?:EC(?:[1-4]|[5-9][A-Z]?|[1-9]\d)|WC(?:[12]|[3-9][A-Z]?|[1-9]\d))\s+\d[A-Z]{2}$/iu;
/** Malformed or outward-only UK postcode tokens at the tail of a UK address so invalid postcodes are stripped rather than emitted. */
const UK_DIRTY_POSTCODE_TAIL_RE =
  /^(?:[A-Z]{1,2}\s*\d[A-Z]{2}|[A-Z]\d{3}\s*\d[A-Z]{2}|(?:EC(?:[1-4]|[5-9][A-Z]?|[1-9]\d)|WC(?:[12]|[3-9][A-Z]?|[1-9]\d))\s*\d[A-Z]{2}|[A-PR-UWYZ][A-HK-Y]?\d[A-Z\d]?)$/iu;

const IE_EIRCODE_RE = /\b([AC-FHKNPRTV-Y]\d{2}|D6W)\s*([0-9AC-FHKNPRTV-Y]{4})\b/iu;
const CA_POSTCODE_RE = /\b([ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTVWXYZ])\s?(\d[ABCEGHJ-NPRSTVWXYZ]\d)\b/iu;
const NL_POSTCODE_RE = /\b([1-9]\d{3})\s?([A-Z]{2})(?=$|[\s,.;)\n])/u;
const NL_COUNTRY_WORD_RE = /\b(?:nederland|netherlands|niederlande|pays-bas)\b/iu;
const NL_STREET_OR_POBOX_RE =
  /(?:straat|laan|plein|gracht|kade|singel|dreef|steeg|postbus|dijk|hof|markt|haven|baan|veld|zijde|poort|oord|(?<=[\p{L}]{3})(?:weg|pad|wal|burg|erf))(?![\p{L}])/iu;
const NL_LEGAL_FORM_RE =
  /(?:^|[\s,(])(?:b\.\s*v\.?|n\.\s*v\.?|v\.?\s*o\.?\s*f\.?)(?=$|[\s,.)])|\bbv\s*$/iu;
const NL_COMPASS_OR_US_PAIR = new Set(['NE', 'NW', 'SE', 'SW', 'US']);
const NL_MAJOR_CITIES = new Set([
  'amsterdam', 'rotterdam', 'den haag', "'s-gravenhage", 's-gravenhage', 'utrecht', 'eindhoven',
  'groningen', 'tilburg', 'almere', 'breda', 'nijmegen', 'apeldoorn', 'haarlem', 'arnhem',
  'enschede', 'amersfoort', 'zaanstad', 'zaandam', 'den bosch', "'s-hertogenbosch", 's-hertogenbosch',
  'zwolle', 'leiden', 'maastricht', 'dordrecht', 'ede', 'alphen aan den rijn', 'alkmaar', 'emmen',
  'delft', 'deventer', 'venlo', 'leeuwarden', 'helmond', 'hilversum', 'heerlen', 'oss', 'schiedam',
  'spijkenisse', 'hengelo', 'purmerend', 'roosendaal', 'vlaardingen', 'gouda', 'hoorn', 'almelo',
  'assen', 'bergen op zoom', 'veenendaal', 'katwijk', 'zeist', 'nieuwegein', 'harderwijk',
  'barneveld', 'roermond', 'doetinchem', 'hoogeveen', 'middelburg', 'vlissingen', 'waalwijk',
  'woerden', 'tiel', 'drachten', 'sneek', 'gorinchem', 'weert', 'oosterhout', 'zoetermeer',
  'lelystad', 'hoofddorp', 'veldhoven',
]);
const BR_POSTCODE_RE = /(?<!\d)(\d{2})\.?(\d{3})-(\s?\d{3})(?!\d)/u;
const PL_POSTCODE_RE = /\b(\d{2}-\d{3})\b/u;
const PT_POSTCODE_RE = /\b(\d{4}-\d{3})\b/u;
const SPACED_5_POSTCODE_RE = /\b(?:(?:SE|CZ|SK|GR)-)?(\d{3}\s\d{2})\b/u;
const JP_MARKED_POSTCODE_RE = /〒[ \t]?(\d{3})[-－ー−]?(\d{4})(?!\d)/u;
const JP_UNMARKED_POSTCODE_RE = /(?<![\d\-－ー−])(\d{3})[-－ー−](\d{4})(?![\d\-－ー−])/u;
const JP_KANA_RE = /[\u3040-\u30FF]/u;
const JP_ADDR_LABEL_PREFIX_RE = /^(?:住所|所在地|本社(?:所在地|住所)?|事務所(?:所在地)?|アドレス)\s*[:：]\s*/u;
const CJK_INLINE_PHONE_TAIL_RE = /(?<=\S)\s+(?:TEL|電話|FAX|ファックス|电话|傳真|传真)\s*[:：]?\s*[+\d(（][\d\s\-－ー−()（）]*.*$/iu;
const CJK_OR_HANGUL_RE = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/u;

/** Official 47 prefectures of Japan. */
const JP_PREFECTURE_RE =
  /^(北海道|青森県|岩手県|宮城県|秋田県|山形県|福島県|茨城県|栃木県|群馬県|埼玉県|千葉県|東京都|神奈川県|新潟県|富山県|石川県|福井県|山梨県|長野県|岐阜県|静岡県|愛知県|三重県|滋賀県|京都府|大阪府|兵庫県|奈良県|和歌山県|鳥取県|島根県|岡山県|広島県|山口県|徳島県|香川県|愛媛県|高知県|福岡県|佐賀県|長崎県|熊本県|大分県|宮崎県|鹿児島県|沖縄県)/u;

/** Official 20 ordinance-designated cities of Japan (city + ward forms the municipality). */
const JP_DESIGNATED_CITY_RE =
  /^(札幌市|仙台市|さいたま市|千葉市|横浜市|川崎市|相模原市|新潟市|静岡市|浜松市|名古屋市|京都市|大阪市|堺市|神戸市|岡山市|広島市|北九州市|福岡市|熊本市)/u;

/** Official Japanese cities whose own name contains 市/郡/町/村 before the trailing 市. */
const JP_TRICKY_CITY_RE =
  /^(蒲郡市|大和郡山市|郡山市|郡上市|小郡市|市川市|市原市|四日市市|廿日市市|野々市市|町田市|十日町市|大町市|東村山市|武蔵村山市|羽村市|大村市|村山市|村上市|田村市|北茨城市|つくばみらい市|かすみがうら市|南アルプス市|いちき串木野市)/u;

/** Official 23 special wards of Tokyo. */
const JP_TOKYO_WARD_RE =
  /^(千代田区|中央区|港区|新宿区|文京区|台東区|墨田区|江東区|品川区|目黒区|大田区|世田谷区|渋谷区|中野区|杉並区|豊島区|北区|荒川区|板橋区|練馬区|足立区|葛飾区|江戸川区)/u;

/** Official 26 Swiss canton 2-letter codes. */
const CH_CANTONS = new Set([
  'AG', 'AI', 'AR', 'BE', 'BL', 'BS', 'FR', 'GE', 'GL', 'GR', 'JU', 'LU', 'NE',
  'NW', 'OW', 'SG', 'SH', 'SO', 'SZ', 'TG', 'TI', 'UR', 'VD', 'VS', 'ZG', 'ZH',
]);

/** Official 20 Italian administrative regions (folded lowercase). */
const IT_REGIONS = new Set([
  'abruzzo', 'basilicata', 'calabria', 'campania', 'emilia-romagna', 'emilia romagna',
  'friuli-venezia giulia', 'friuli venezia giulia', 'lazio', 'liguria', 'lombardia',
  'marche', 'molise', 'piemonte', 'puglia', 'sardegna', 'sicilia', 'toscana',
  'trentino-alto adige', 'trentino alto adige', 'umbria', "valle d'aosta", 'valle d aosta', 'veneto',
]);

/** Official 16 Polish voivodeships (folded lowercase). */
const PL_VOIVODESHIPS = new Set([
  'dolnoslaskie', 'kujawsko-pomorskie', 'lubelskie', 'lubuskie', 'lodzkie', 'malopolskie',
  'mazowieckie', 'opolskie', 'podkarpackie', 'podlaskie', 'pomorskie', 'slaskie',
  'swietokrzyskie', 'warminsko-mazurskie', 'wielkopolskie', 'zachodniopomorskie',
]);

const ISO_POSTAL_PREFIX_COUNTRY: Readonly<Record<string, string>> = {
  D: 'DE', DE: 'DE',
  F: 'FR', FR: 'FR',
  I: 'IT', IT: 'IT',
  E: 'ES', ES: 'ES',
  A: 'AT', AT: 'AT',
  CH: 'CH',
  FL: 'LI', LI: 'LI',
  B: 'BE', BE: 'BE',
  L: 'LU', LU: 'LU',
  DK: 'DK',
  N: 'NO', NO: 'NO',
  S: 'SE', SE: 'SE',
  FI: 'FI', FIN: 'FI',
  NL: 'NL',
  PL: 'PL',
  PT: 'PT',
  CZ: 'CZ',
  SK: 'SK',
  H: 'HU', HU: 'HU',
  SI: 'SI',
};

const ISO_POSTAL_PREFIX_RE =
  /\b(DE|FR|IT|ES|AT|CH|FL|LI|BE|LU|DK|NO|SE|FI|FIN|NL|PL|PT|CZ|SK|HU|SI|[DFIEABLNSH])-(?=\d{4,5}\b|\d{2}-\d{3}\b|\d{4}-\d{3}\b|\d{3}\s\d{2}\b|\d{4}[A-Z]{2}\b)/u;

const DE_STREET_MARKER_RE =
  /(?:straße|strasse|(?<=[\p{L}]{2})str\.?\s*\d|(?<![\p{L}])str\.?\s*\d|(?<![\p{L}])(?:weg|allee|platz|ring|damm|gasse|chaussee|ufer|steige|stieg|kamp|postfach|gewerbegebiet|industriepark|gewerbepark)(?![\p{L}])|(?<![\p{L}])(?:am|im|in\s+der|zum|zur|an\s+der|auf\s+dem)\s+\p{Lu})/iu;
const FR_STREET_MARKER_RE =
  /(?<![\p{L}])(?:rue|avenue|av\.?|boulevard|bd\.?|blvd\.?|chemin|all[ée]e|impasse|place|cours|quai|faubourg|route|cedex|z\.?i\.?|z\.?a\.?|zac|b\.?p\.?)(?![\p{L}])/iu;
/** French-specific street/postal markers excluding English cognates ("avenue", "place", "route", "cours", "av.", "blvd."). */
const FR_EXCLUSIVE_STREET_MARKER_RE =
  /(?<![\p{L}])(?:rue|boulevard|bd\.?|chemin|all[ée]e|impasse|quai|faubourg|cedex|z\.?i\.?|z\.?a\.?|zac|b\.?p\.?|place\s+(?:de\s+la|de\s+l['’]|du|des|d['’]))(?![\p{L}])/iu;
const IT_STREET_MARKER_RE =
  /(?<![\p{L}])(?:via|viale|piazza|corso|largo|strada|vicolo|localit[àa]|loc\.|frazione|zona\s+industriale)(?![\p{L}])/iu;
const ES_STREET_MARKER_RE =
  /(?<![\p{L}])(?:calle|c\/|cl\.?|camino|cno\.?|cmno\.?|avda\.?|av\.|avenida|paseo|p[º°]\.?|ronda|ribera|pol[íi]gono|pol\.?\s*ind\.?|p\.?\s*i\.|parque\s+(?:empresarial|tecnol[óo]gico)|carretera|ctra\.?|edif(?:icio)?\.?|planta|plta\.?|apartado(?:\s+de\s+correos)?|apd\.?\s+correos|s\s*\/\s*n\.?)(?![\p{L}])/iu;
const PL_STREET_MARKER_RE =
  /(?<![\p{L}])(?:ul\.|ulica|al\.|aleja|os\.|osiedle)\s+\p{Lu}/iu;
const FI_STREET_MARKER_RE =
  /(?:katu|tie|kuja|polku|väylä|raitti|taival|bulevardi)(?![\p{L}])|(?:ranta|luoma|kallio|rinne|kaari|mäki|aukio|piha|metsä|kulma|mutka|lehto|niemi)\s+\d{1,5}(?![\p{L}\d])/iu;
const SE_STREET_MARKER_RE = /(?:gatan|v[äa]gen|torg|all[ée]n|gr[äa]nd)(?![\p{L}])/iu;
const NORDIC_NON_CITY_ROLE_RE =
  /^(?:CEO|CTO|CFO|COO|CIO|CMO|CPO|CSO|VD|MD|VP|SVP|EVP|GM|HR|PR|IT|R&D|Sales|Director|Manager|President|Founder|Partner|Owner|Consultant|Engineer|Architect|Specialist|Coordinator|Administrator|Admin|Secretary|Assistant|Support|Service|Operations|Marketing|Finance|Logistics|Production|Purchasing|Procurement|Quality|Export|Import|Contact|Huolto|Myynti|Hallinto|Johto|Tuotanto|Tekniikka|Talous|Markkinointi|Vienti|Osto|Asiakaspalvelu|Försäljning|Salg|Ledelse|Drift|Produktion|Ekonomi|Økonomi|Inköp|Indkøb|Kontakt|Leverans|Kundservice|Toimitusjohtaja|Myyntipäällikkö|Projektipäällikkö)\b/iu;

const CCTLD_COUNTRY_MAP: Readonly<Record<string, string>> = {
  de: 'DE', fr: 'FR', uk: 'GB', it: 'IT', es: 'ES', nl: 'NL', be: 'BE', at: 'AT',
  ch: 'CH', li: 'LI', tr: 'TR', au: 'AU', ca: 'CA', br: 'BR', pl: 'PL', pt: 'PT', se: 'SE',
  no: 'NO', dk: 'DK', fi: 'FI', ie: 'IE', cz: 'CZ', sk: 'SK', hu: 'HU', si: 'SI',
  nz: 'NZ', sg: 'SG', jp: 'JP',
};

const DIGIT5_POSTCODE_COUNTRIES = new Set([
  'DE', 'FR', 'IT', 'ES', 'TR', 'FI', 'US', 'SE', 'MX', 'ID', 'MY', 'TH', 'HR', 'GR', 'UA',
]);
const DIGIT4_POSTCODE_COUNTRIES = new Set([
  'AT', 'CH', 'LI', 'BE', 'DK', 'NO', 'LU', 'HU', 'SI', 'AU', 'NZ', 'ZA', 'BG', 'CY',
]);
const NON_LEADING_ZERO_DIGIT4_COUNTRIES = new Set([
  'AT', 'CH', 'LI', 'BE', 'DK', 'LU', 'HU', 'SI', 'NZ', 'BG', 'CY',
]);
const SPACED5_POSTCODE_COUNTRIES = new Set(['SE', 'CZ', 'SK', 'GR']);

/** Two-letter US/CA/AU/BR state & province codes that collide with ISO-2 country codes (e.g. IL, DE, CA, NL, ES, MA, CO, IN, TN, PE, SA). */
const AMBIGUOUS_STATE_ABBR_SET = new Set<string>([
  ...US_STATES,
  ...[...CA_PROVINCES.values()],
  ...AU_STATES,
  ...BR_STATES,
]);

/** Unambiguous European capitals/major cities used ONLY to reject conflicting weak directory/TLD/phone context hints. */
const UNAMBIGUOUS_EUROPEAN_CITY_COUNTRY: ReadonlyMap<string, string> = new Map([
  ['oslo', 'NO'], ['bergen', 'NO'], ['trondheim', 'NO'], ['stavanger', 'NO'],
  ['kobenhavn', 'DK'], ['københavn', 'DK'], ['copenhagen', 'DK'], ['aarhus', 'DK'], ['århus', 'DK'], ['odense', 'DK'], ['aalborg', 'DK'],
  ['zurich', 'CH'], ['zürich', 'CH'], ['geneve', 'CH'], ['genève', 'CH'], ['basel', 'CH'], ['lausanne', 'CH'], ['zug', 'CH'], ['winterthur', 'CH'], ['luzern', 'CH'],
  ['wien', 'AT'], ['graz', 'AT'], ['linz', 'AT'], ['salzburg', 'AT'], ['innsbruck', 'AT'],
  ['bruxelles', 'BE'], ['brussel', 'BE'], ['antwerpen', 'BE'],
  ['stockholm', 'SE'], ['goteborg', 'SE'], ['göteborg', 'SE'], ['malmo', 'SE'], ['malmö', 'SE'],
  ['helsinki', 'FI'], ['munchen', 'DE'], ['münchen', 'DE'],
]);

function hasConflictingEuropeanCity(segments: readonly string[], candidateCountry: string): boolean {
  for (const seg of segments) {
    const cleaned = seg
      .replace(/^(?:[A-Z]{1,2}-)?\d{4,5}\s+/u, '')
      .replace(/\s+\d{4,5}$/u, '')
      .trim()
      .toLowerCase();
    if (!cleaned) continue;
    const direct = UNAMBIGUOUS_EUROPEAN_CITY_COUNTRY.get(cleaned);
    if (direct && direct !== candidateCountry) return true;
    const folded = foldTurkish(cleaned).replace(/[^a-z]+/gu, ' ').trim();
    const foldedHit = UNAMBIGUOUS_EUROPEAN_CITY_COUNTRY.get(folded);
    if (foldedHit && foldedHit !== candidateCountry) return true;
  }
  return false;
}

const LEADING_ADDRESS_LABEL_RE =
  /^(?:(?:(?:head|registered|main|corporate|branch|business|company|postal|mailing|factory|plant|works|central|uk|us|eu|production|manufacturing|street|office)\s+){0,3}(?:address|office|headquarters|hq|site|plant|location|premises|anschrift|hausanschrift|postanschrift|firmensitz|hauptsitz|hauptverwaltung|zentrale|stammhaus|kontaktdaten|kontakt|contact\s+details|coordonn[ée]es|standort(?:\s+[\p{L}\p{N}.'’-]{1,24})?|werk(?:\s+[\p{L}\p{N}.'’-]{1,20})?|(?:zweig)?niederlassung(?:\s+[\p{L}.'’-]{1,24})?|betriebsstätte(?:\s+[\p{L}.'’-]{1,24})?|adresse|si[èe]ge(?:\s+social)?|endere[cç]o|morada|sede(?:\s+legale|\s+operativa)?|adres(?:i)?|açık\s+adres|merkez(?:\s+ofis|\s+adres(?:i)?)?|fabrika(?:\s+adres(?:i)?)?|iletişim\s+adresi|indirizzo|direcci[óo]n|domicilio|住所|所在地|本社(?:所在地|住所)?|事務所(?:所在地)?|アドレス)\s*[:：\-–—]+\s*)/iu;

const PLACEHOLDER_ADDRESS_RE =
  /^(?:no\s+(?:address|location|information|data)(?:\s+provided|\s+available)?|not\s+(?:provided|available|applicable|specified)|n\/?a|none|null|tbc|tba|[-–—.]+)[.!\s]*$/iu;

const NON_ADDRESS_TAIL_LINE_RE =
  /^(?:(?:tel|tlf|tfn|puh|puhelin|phone|telefon|telefone|telefoon|t[ée]l|gsm|cep(?:\s*tel(?:efonu)?|\s*(?:[:.\-–—]\s*)?(?:\+|0?5\d{2}))|mob(?:ile)?|fax|telefax|faks|e-?mail|mail|e-?posta|correo|courriel|web(?:\s*site|seite|side)?|honlap|site|url|homepage|verkkosivu)\b\s*[:.\-–—]?|(?:電話|ファックス|电话|傳真|传真|担当者)\s*[:：\-–—]?|(?:https?:\/\/|www\.)\S+)/iu;

const PROSE_DESCRIPTION_RE =
  /\b(?:is\s+a\b|are\s+a\b|was\s+founded|founded\s+in|established\s+in|speciali[sz](?:es|ing)\s+in|leading\s+(?:provider|manufacturer|supplier|global)|we\s+(?:provide|offer|manufacture|design|deliver)|ist\s+ein(?:e)?\b|wurde\s+\d{4}\s+gegr[üu]ndet|bietet\b|entwickelt\b)/iu;

/** Words indicating a UK segment is a street, building or industrial park rather than a Post Town. */
const UK_STREET_OR_ESTATE_RE =
  /\b(?:road|rd|street|way|lane|ln|alley|drive|dr|avenue|ave|parkway|pkwy|close|court|ct|place|pl|terrace|crescent|grove|gardens|mews|walk|rise|row|mead|end|gate|yard|wharf|quay|approach|parade|boulevard|blvd|highway|motorway|bypass|circus|square|sq|industrial\s+estate|trading\s+estate|business\s+(?:park|centre|center)|technology\s+park|science\s+park|enterprise\s+park|retail\s+park|commercial\s+park|office\s+park|estate|park|works|mill|mills|studios|house|building|buildings|chambers|tower|towers|plaza|centre|center|complex|campus|farm|barn|cottage|lodge|manor|hall|grange|heights|point|units?|suite|floor|level|block)\b|\bst\.?$|^(?:unit|suite|apt|flat|floor|level|block|bldg|po\s+box)\b|^\d+\s+[a-z]/iu;

const TR_STREET_MARKER_RE =
  /\b(?:mah\.?|mahalle(?:si)?|mh\.?|cad\.?|cadde(?:si)?|cd\.?|sk\.?|sok\.?|sokak|blv\.?|bulvar[ıi]?|osb|o\.s\.b\.?|organize\s+sanayi|san\.?\s*(?:ve\s*)?tic|sanayi\s+sitesi|sitesi|iş\s*merkezi|plaza|blok|kat\b|daire\b|[kd]\s*:\s*\d|no\s*[:.]?\s*\d|küme\s*evler|mevkii|yolu|civar[ıi])\b/iu;

export const TR_STREET_ENDPOINT_RE =
  /^(.*(?:\b(?:no|nr|numara|kap[ıi]|daire|kat|[kd])\s*[:.]?\s*\d[A-Za-z0-9]{0,15}(?:\s*[/-]\s*[A-Za-z0-9]{1,15}){0,4}(?:\s+[A-Za-z](?=\s))?|\b(?:mah\.?|mahalle(?:si)?|mh\.?|cad\.?|cadde(?:si)?|cd\.?|sk\.?|sok\.?|sokak|blv\.?|bulvar[ıi]?|yol[u]?|osb|o\.s\.b\.?|organize\s+sanayi(?:\s+b[öo]lgesi)?|sanayi\s+sitesi|sitesi|iş\s*merkezi|merkezi|plaza|kule(?:leri)?|rezidans|iş\s*han[ıi]|han[ıi]|blok(?:lar[ıi])?|apt\.?|apartman[ıi]|kamp[üu]s[üu]?|teknokent|teknopark)\.?))(?:[,/]\s*|\s+(?:[,/]\s*)?)([\p{L}][\p{L}\s-]{1,32})$/iu;

const ADDRESS_FIELD_LABEL_RE =
  /^(?:(?:company|registered|business|head|main|postal|office|factory|merkez|fabrika|iletişim)\s+)?(?:address|anschrift|adresse|endere[cç]o|morada|adres(?:i)?|açık\s+adres|location|sede|indirizzo|direcci[óo]n|domicilio)\s*[:\-–—]?$/iu;
const STREET_FIELD_LABEL_RE =
  /^(?:street(?:\s+(?:address|name|line\s*1|1))?|address\s+line\s*1|stra[ßs]e(?:\s*(?:\/|und|&)\s*(?:nr\.?|hausnr\.?|hausnummer))?|str\.?(?:\s*\/\s*nr\.?)?|rue|voie|via|calle|straat|rua|logradouro)\s*[:\-–—]?$/iu;
const CITY_FIELD_LABEL_RE =
  /^(?:city|town|locality|post\s*town|ort|stadt|ort\s*\/\s*stadt|stadt\s*\/\s*ort|gemeinde|ville|commune|localit[ée]|localit[àa]|localidad|poblaci[óo]n|cidade|munic[íi]pio|localidade|plaats|plaatsnaam|woonplaats|stad|il[çc]e|citt[àa]|comune|ciudad|miasto|miejscowo[śs][ćc])\s*[:\-–—]?$/iu;
const NORDIC_BY_LABEL_RE = /^by\s*[:\-–—]?$/iu;
const REGION_FIELD_LABEL_RE =
  /^(?:state|province|region|county|state\s*\/\s*province|province\s*\/\s*state|state\s*\/\s*region|bundesland|provinz|kanton|canton|d[ée]partement|estado|uf|provincie|il|şehir|sehir|provincia|regi[óo]n|regi[ãa]o|regione|comunidad|voivodeship|wojew[óo]dztwo)\s*[:\-–—]?$/iu;
const POSTCODE_FIELD_LABEL_RE =
  /^(?:post(?:al)?\s*code|postcode|post\s*code|zip(?:\s*code)?|zip\s*\/\s*postal(?:\s*code)?|postal\s*\/\s*zip(?:\s*code)?|plz|postleitzahl|code\s*postal|cep|posta\s*kodu|cap|c[óo]digo\s*postal|eircode|kod\s+pocztowy|postnummer|postnr\.?|npa)\s*[:\-–—]?$/iu;
const CP_POSTCODE_LABEL_RE = /^c\.?\s*p\.?\s*[:\-–—]?$/iu;
const CP_POSTCODE_VALUE_RE = /^(?:[A-Z]{1,2}-)?\d{4,6}(?:-\d{3,4})?$/iu;
const COUNTRY_FIELD_LABEL_RE =
  /^(?:country|nation|land|pays|pa[íi]s|[üu]lke|paese)\s*[:\-–—]?$/iu;
const TRADE_SHOW_BOOTH_RE =
  /\b(?:hall|halle|stand|booth|pavilion|outdoor\s+area|aisle)\s+[a-z0-9-]{1,6}\b/iu;
const MACRO_REGION_ONLY_RE =
  /^(?:emea|apac|latam|dach|benelux|nordics|europe|americas|north\s+america|south\s+america|asia|africa|oceania|global|worldwide|international|northern|southern|eastern|western|north|south|east|west|central)$/iu;
const NON_GEO_STATUS_VALUE_RE =
  /^(?:active|inactive|activo|activa|inactivo|inactiva|ativo|inativo|attivo|inattivo|pending|pendiente|suspended|suspendido|sospeso|open|closed|abierto|cerrado|aperto|chiuso|approved|valid|enabled|disabled|ordinario|effettivo|associato|socio|member|regular|full|verified)$/iu;

function isNonGeoStatusOrMacroRegion(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (NON_GEO_STATUS_VALUE_RE.test(trimmed)) return true;
  const parts = trimmed
    .split(/\s*[,;/|&]\s*|\s+(?:and|und|et|e|y)\s+/iu)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((p) => MACRO_REGION_ONLY_RE.test(p) || NON_GEO_STATUS_VALUE_RE.test(p));
}

function isPlausiblePostalCodeValue(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 48 || !/\d/u.test(trimmed)) return false;
  // Reject capacity/measurement prose such as "500 tonnes per year"
  const words = trimmed.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.some((w) => NON_CITY_UNIT_WORDS.has(w))) return false;
  return true;
}

function isCityFieldLabel(foldedLabel: string, allowNordicBy: boolean): boolean {
  return CITY_FIELD_LABEL_RE.test(foldedLabel) || (allowNordicBy && NORDIC_BY_LABEL_RE.test(foldedLabel));
}

function isPostcodeFieldLabel(
  foldedLabel: string,
  allowCpContext: boolean,
  value?: string,
  allowItalianCap = true,
): boolean {
  if (/^cap\s*[:\-–—]?$/iu.test(foldedLabel)) {
    if (!allowItalianCap) return false;
    return value === undefined || (/^\d{5}\b/u.test(value.trim()) && isPlausiblePostalCodeValue(value));
  }
  if (POSTCODE_FIELD_LABEL_RE.test(foldedLabel)) {
    return value === undefined || isPlausiblePostalCodeValue(value);
  }
  if (!CP_POSTCODE_LABEL_RE.test(foldedLabel)) return false;
  if (!allowCpContext) return false;
  return Boolean(value && CP_POSTCODE_VALUE_RE.test(value.trim()));
}

function isCombinedLocalityLabel(foldedLabel: string): boolean {
  const cleaned = foldedLabel.replace(/[:\-–—]+$/gu, '').trim();
  if (!cleaned || cleaned.length > 48) return false;
  // Normalize known multi-word locality field names before tokenizing so spaces inside them stay intact
  const protectedMulti = cleaned
    .replace(/\b(?:postal\s+code|post\s+code|zip\s+code|code\s+postal|post\s+town|codigo\s+postal|posta\s+kodu|kod\s+pocztowy)\b/gu, 'plz')
    .replace(/\bc\.\s*p\.?(?=$|[\s/,&+|])/gu, 'cp');
  const sepParts = protectedMulti
    .split(/\s*[/,&+|]\s*|\s+(?:and|und|et|e|y|en|og)\s+/u)
    .map((p) => p.trim())
    .filter(Boolean);
  const tokens = sepParts.flatMap((part) => (part.includes(' ') ? part.split(/\s+/u) : [part])).filter(Boolean);
  if (tokens.length < 2 || tokens.length > 4) return false;
  const hasPostcodeTok = tokens.some((tok) => POSTCODE_FIELD_LABEL_RE.test(tok) || tok === 'cp');
  let hasCityOrPostcode = false;
  for (const tok of tokens) {
    if (
      CITY_FIELD_LABEL_RE.test(tok) ||
      POSTCODE_FIELD_LABEL_RE.test(tok) ||
      tok === 'cp' ||
      (tok === 'by' && hasPostcodeTok)
    ) {
      hasCityOrPostcode = true;
    } else if (!REGION_FIELD_LABEL_RE.test(tok) && !COUNTRY_FIELD_LABEL_RE.test(tok)) {
      return false;
    }
  }
  return hasCityOrPostcode;
}

function foldTurkish(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/İ/gu, 'i')
    .replace(/I/gu, 'i')
    .replace(/ı/gu, 'i')
    .replace(/Ş/gu, 's')
    .replace(/ş/gu, 's')
    .replace(/Ğ/gu, 'g')
    .replace(/ğ/gu, 'g')
    .replace(/Ü/gu, 'u')
    .replace(/ü/gu, 'u')
    .replace(/Ö/gu, 'o')
    .replace(/ö/gu, 'o')
    .replace(/Ç/gu, 'c')
    .replace(/ç/gu, 'c')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase();
}

function turkishTitleCase(value: string): string {
  return value
    .replace(/i\u0307/gu, 'i')
    .normalize('NFC')
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .map((word) => {
      const first = word.slice(0, 1);
      const rest = word.slice(1);
      const upper = first === 'i' || first === 'İ' ? 'İ' : first === 'ı' ? 'I' : first.toUpperCase();
      const lower = rest.replace(/İ/gu, 'i').replace(/I/gu, 'ı').toLowerCase();
      return upper + lower;
    })
    .join(' ');
}

function lookupTurkishProvince(raw: string | undefined): { name: string; plate: string } | undefined {
  if (!raw) return undefined;
  const cleaned = foldTurkish(raw).replace(/[^a-z]+/gu, ' ').trim();
  return TR_PROVINCES.get(cleaned);
}

function explicitCountryCode(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^[.,;:\-–—\s]+|[.,;:\-–—\s]+$/gu, '');
  if (!trimmed) return undefined;
  if (UK_CONSTITUENT.test(trimmed)) return 'GB';
  const ch0 = trimmed.charAt(0);
  if ((ch0 === 't' || ch0 === 'T') && (/^(?:t[üu]rkiye|turkey|turkiye|tr)$/iu.test(foldTurkish(trimmed)) || /^t[üu]rkiye$/iu.test(trimmed))) return 'TR';
  if (/^(?:u\.?k\.?|g\.?b\.?|great\s+britain|united\s+kingdom)$/iu.test(trimmed)) return 'GB';
  if (/^(?:usa|u\.?s\.?a\.?|united\s+states(?:\s+of\s+america)?)$/iu.test(trimmed)) return 'US';
  if (/^(?:ireland|republic\s+of\s+ireland|eire|éire)$/iu.test(trimmed)) return 'IE';
  if (/^(?:the\s+netherlands|netherlands|nederland|holland)$/iu.test(trimmed)) return 'NL';
  return normalizeCountryValue(trimmed) ?? undefined;
}

const SKIP_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'button', 'svg']);
const BLOCK_LINE_TAGS = new Set(['p', 'div', 'li', 'tr', 'dt', 'dd', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const INLINE_HIDDEN_TAGS = new Set(['span', 'small', 'em', 'i', 'b', 'strong', 'label']);
const INLINE_HIDDEN_STYLE_RE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/iu;
const HCARD_ADDR_LINE_CLASS_RE =
  /(?:^|\s)(?:street-address|extended-address|locality|region|postal-code|country-name|d-block)(?=$|\s)/u;
const HCARD_ADDR_TYPE_CLASS_RE = /(?:^|\s)address-name(?=$|\s)/u;
const HCARD_ADDR_TYPE_TEXT_RE =
  /^(?:work|home|office|other|mailing|billing|business|primary|secondary|shipping|headquarters|hq)$/iu;

const MAX_ELEMENT_LINES_CHARS = 16_000;

export function elementLines(
  el: Element,
  skipElement?: Element,
  skipHeadingLabelRe?: RegExp,
  allowElement?: (candidate: Element) => boolean,
  checkBudget?: () => void,
): string {
  const chunks: string[] = [];
  let visited = 0;
  let totalChars = 0;
  const pushChunk = (text: string) => {
    if (!text || totalChars >= MAX_ELEMENT_LINES_CHARS) return;
    const prev = chunks[chunks.length - 1] ?? '';
    if (text === ' ' && (prev.endsWith(' ') || prev.endsWith('\n'))) return;
    const remaining = MAX_ELEMENT_LINES_CHARS - totalChars;
    const slice = text.length > remaining ? text.slice(0, remaining) : text;
    chunks.push(slice);
    totalChars += slice.length;
  };
  const walk = (cur: Node, inPre: boolean) => {
    if (totalChars >= MAX_ELEMENT_LINES_CHARS) return;
    if (checkBudget && (++visited & 63) === 0) checkBudget();
    if (cur === skipElement) return;
    if (cur.nodeType === 3) {
      const raw = cur.nodeValue ?? '';
      if (!raw) return;
      if (raw === '\u00A0' || raw === ' ' || raw === '\t' || raw === '\r' || raw === '\n') {
        pushChunk(inPre && raw === '\n' ? '\n' : ' ');
        return;
      }
      const base = raw
        .replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '')
        .replace(/[\u2028\u2029]/gu, '\n')
        .replace(/\u00A0/gu, ' ');
      const cleaned = inPre
        ? base.replace(/\r\n?/gu, '\n').replace(/[ \t\f\v]+/gu, ' ')
        : base.includes('\r\n')
          ? base
              .replace(/(?<=\S)[ \t]*\r\n+(?=\S)/gu, '\uE000')
              .replace(/[\r\n\t\f\v ]+/gu, ' ')
              .replace(/\uE000/gu, '\n')
          : base.replace(/[\r\n\t\f\v ]+/gu, ' ');
      pushChunk(cleaned);
      return;
    }
    if (cur.nodeType !== 1) return;
    const elem = cur as Element;
    const tag = elem.localName;
    if (SKIP_TEXT_TAGS.has(tag)) return;
    if (elem !== el && allowElement && !allowElement(elem)) return;
    if (tag === 'br') {
      pushChunk('\n');
      return;
    }
    if (
      elem !== el &&
      INLINE_HIDDEN_TAGS.has(tag) &&
      !elem.firstElementChild &&
      (elem.hasAttribute('hidden') || INLINE_HIDDEN_STYLE_RE.test(elem.getAttribute('style') ?? '')) &&
      (elem.textContent ?? '').length <= 48
    ) {
      return;
    }
    const cls = tag === 'span' ? (elem.getAttribute('class') ?? '') : '';
    if (
      elem !== el &&
      cls &&
      HCARD_ADDR_TYPE_CLASS_RE.test(cls) &&
      !elem.firstElementChild &&
      HCARD_ADDR_TYPE_TEXT_RE.test((elem.textContent ?? '').trim())
    ) {
      return;
    }
    if (skipHeadingLabelRe && /^h[1-6]$/u.test(tag) && skipHeadingLabelRe.test(foldTurkish((elem.textContent ?? '').trim()))) {
      return;
    }
    const isBlock = BLOCK_LINE_TAGS.has(tag) || Boolean(cls && HCARD_ADDR_LINE_CLASS_RE.test(cls));
    const nextInPre = inPre || tag === 'pre';
    if (isBlock) pushChunk('\n');
    for (let child = elem.firstChild; child; child = child.nextSibling) {
      walk(child, nextInPre);
      if (totalChars >= MAX_ELEMENT_LINES_CHARS) break;
    }
    if (isBlock) pushChunk('\n');
  };
  walk(el, false);
  return chunks.join('');
}

function cleanRawAddressText(input: string, companyName?: string, companyNorm?: string): string | undefined {
  const normalized = input
    .normalize('NFKC')
    .replace(/i\u0307/gu, 'i')
    .normalize('NFC')
    .replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '')
    .replace(/[\u2028\u2029]/gu, '\n')
    .replace(/\u00A0/gu, ' ')
    .replace(/[\r\t\f\v]+/gu, '\n')
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, ' ');
  const rawLines = normalized
    .split('\n')
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  if (rawLines.length === 0) return undefined;

  while (rawLines.length > 0 && SECTION_OR_CONTACT_HEADER_LINE_RE.test(rawLines[0]!)) {
    rawLines.shift();
  }
  if (rawLines.length === 0) return undefined;

  rawLines[0] = rawLines[0]!
    .replace(LEADING_ADDRESS_LABEL_RE, '')
    .replace(/^[:\-–—]+\s*/u, '')
    .replace(/^(?:address|adresse|anschrift)\s+(?=\d|p\.?\s*o\.?\s*box|box\s+\d|#\d)/iu, '')
    .trim();
  while (rawLines.length > 0 && (!rawLines[0] || SECTION_OR_CONTACT_HEADER_LINE_RE.test(rawLines[0]))) {
    rawLines.shift();
  }
  if (rawLines.length === 0) return undefined;
  rawLines[0] = rawLines[0]!
    .replace(LEADING_ADDRESS_LABEL_RE, '')
    .replace(/^[:\-–—]+\s*/u, '')
    .replace(/^(?:address|adresse|anschrift)\s+(?=\d|p\.?\s*o\.?\s*box|box\s+\d|#\d)/iu, '')
    .trim();
  while (rawLines.length > 0 && !rawLines[0]) rawLines.shift();
  if (rawLines.length === 0) return undefined;

  const kept: string[] = [];
  for (const rawLine of rawLines) {
    if (NON_ADDRESS_TAIL_LINE_RE.test(rawLine)) break;
    if (rawLine.includes('@') && /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u.test(rawLine)) continue;
    const line = CJK_OR_HANGUL_RE.test(rawLine)
      ? rawLine.replace(CJK_INLINE_PHONE_TAIL_RE, '').trim()
      : rawLine;
    if (!line) continue;
    kept.push(line);
  }
  while (kept.length > 0 && PLACEHOLDER_ADDRESS_RE.test(kept[kept.length - 1]!)) kept.pop();
  if (kept.length === 0) return undefined;

  const joined = kept.join('\n').trim();
  if (joined.length < 2 || Buffer.byteLength(joined, 'utf8') > 1_000) return undefined;
  if (PLACEHOLDER_ADDRESS_RE.test(joined)) return undefined;
  if (companyName && kept.length === 1 && Math.abs(joined.length - companyName.length) <= 16) {
    const a = normalizeCompanyName(joined);
    const b = companyNorm ?? normalizeCompanyName(companyName);
    if (a && b && a === b) return undefined;
  }
  return joined;
}

const BUILDING_OR_PARK_CLAUSE_RE =
  /(?<=[\p{L}]{2})(?:straße|strasse|str\.|gatan|v[äa]gen|katu|tie|plein|gracht|kade|dijk|singel|dreef|steeg)(?![\p{L}])|(?<![\p{L}\p{N}])(?:house|building|buildings|bldg|tower|towers|plaza|court|chambers|hall|manor|lodge|cottage|barn|farm|works|mill|mills|foundry|studios|wharf|quay|yard|park|estate|campus|centre|center|complex|village|hub|mews|offices|unit|units|suite|suites|floor|level|block|blok|pavilion|po\s+box|p\.?o\.?\s+box|postfach|road|rd|street|st|way|lane|ln|alley|drive|dr|avenue|ave|parkway|pkwy|close|place|pl|terrace|crescent|grove|gardens|walk|rise|row|gate|square|sq|boulevard|blvd|highway|approach|parade|straße|strasse|str\.|weg|platz|allee|ring|damm|ufer|gasse|chaussee|industriepark|gewerbepark|gewerbegebiet|technologiepark|büropark|haus|gebäude|halle|rue|chemin|cours|voie|quai|all[ée]e|impasse|faubourg|route|passage|maison\s+de|zone\s+industrielle|via|viale|piazza|corso|zona\s+industriale|calle|c\/|cl\.?|camino|cno\.?|cmno\.?|r[úu]a|avenida|avda\.?|av\.|ronda|ribera|p[º°]\.?|carretera|ctra\.?|pol[íi]gono(?:\s+industrial)?|p\.?\s*i\.|ed(?:if(?:icio)?)?\.?|planta|plta\.?|torre|apartado(?:\s+de\s+correos)?|apd\.?\s+correos|s\s*\/\s*n\.?|straat|laan|plein|gracht|kade|dijk|hof|markt|haven|singel|dreef|steeg|bedrijvenpark|industrieterrein|ul\.|ulica|aleja|mah\.?|mahalle(?:si)?|mh\.?|cad\.?|cadde(?:si)?|cd\.?|sk\.?|sok\.?|sokak|blv\.?|bulvar[ıi]?|osb|o\.s\.b\.?|organize\s+sanayi|sanayi\s+sitesi|sitesi|iş\s*merkezi|ticaret\s*merkezi|iş\s*han[ıi]|teknokent|teknopark|kamp[üu]s[üu]?)(?![\p{L}\p{N}])|^(?:office|room|apt|flat)\s+[A-Za-z0-9]|^(?!main\b|head\b|uk\b|us\b|eu\b|branch\b|production\b|manufacturing\b)[\p{L}\s]{3,80}\s+factory$/iu;

const COLON_SITE_LABEL_PREFIX_RE =
  /^(?:(?:(?:head|registered|main|corporate|central|regional|branch|sales|uk|us|eu|production|manufacturing)\s+)?(?:address|office|headquarters|hq|site|plant|factory|location|premises)|standort(?:\s+[\p{L}\p{N}.'’-]{1,24})?|werk(?:\s+[\p{L}\p{N}.'’-]{1,20})?|(?:zweig)?niederlassung(?:\s+[\p{L}.'’-]{1,24})?|betriebsstätte(?:\s+[\p{L}.'’-]{1,24})?|hauptsitz|hauptverwaltung|zentrale|stammhaus|sede(?:\s+legale|\s+operativa)?|si[èe]ge(?:\s+social)?|merkez(?:\s+ofis|\s+adres(?:i)?)?|fabrika(?:\s+adres(?:i)?)?)\s*(?::\s*|\s+[-–—]\s+)/iu;

const STANDALONE_SITE_LABEL_CLAUSE_RE =
  /^(?:(?:(?:head|registered|main|corporate|central|regional|branch|sales|admin(?:istration)?|uk|us|eu|european|emea|german)\s+){1,3}(?:office|headquarters|hq|site|plant|factory|location|premises)|(?:headquarters|hq|hauptsitz|hauptverwaltung|zentrale|stammhaus|geschäftsstelle|standort|werk|sede(?:\s+legale|\s+operativa)?|si[èe]ge(?:\s+social)?|merkez(?:\s+ofis)?|fabrika)|(?:standort|werk|zweigniederlassung|niederlassung|betriebsstätte)\s+[\p{L}\p{N}.'’-]{1,30}|(?:(?:production|manufacturing|main|uk)\s+)?(?:site|plant)(?:\s+(?:[ivx]{1,4}|\d{1,2}|[a-z]))?)$/iu;

const CORPORATE_AFFILIATION_CLAUSE_RE =
  /^(?:(?:a\s+)?(?:trading\s+|operating\s+)?division\s+of\b|(?:a\s+)?(?:subsidiary|part|member|brand|unit|branch|business)\s+of\b|trading\s+as\b|t\s*\/\s*a\b|d\s*\/\s*b\s*\/\s*a\b|dba\b|formerly\b|ein(?:e)?\s+(?:geschäftsbereich|unternehmensbereich|sparte|marke|tochter(?:gesellschaft)?|unternehmen|zweigniederlassung)\s+(?:der|des|von)\b|(?:dept\.?|department|abteilung|fachbereich)\b)|\b(?:dept\.?|department|abteilung|fachbereich|geschäftsbereich)$/iu;

const EXPLICIT_LEGAL_ENTITY_END_RE =
  /\b(?:ltd|limited|plc|llp|llc|inc|corp|corporation|gmbh(?:\s*&\s*co\.?\s*kg|\s*&\s*co\.?\s*ohg)?|kgaa|ohg|ug(?:\s*\(haftungsbeschränkt\))?|e\.?\s?v|b\.?\s?v|n\.?\s?v|s\.?\s?a|s\.?\s?l|s\.?\s?r\.?\s?l|s\.?\s?p\.?\s?a|sas|sarl|ltda|eireli|a\.?\s?ş|ltd\.?\s*şti|pty(?:\s+ltd)?|sdn\.?\s*bhd)\.?$/iu;

const COMPANY_STOP_TOKENS = new Set([
  'the', 'ltd', 'limited', 'plc', 'llp', 'llc', 'inc', 'corp', 'corporation', 'co', 'company',
  'gmbh', 'ag', 'kg', 'kgaa', 'ohg', 'mbh', 'ug', 'ev', 'bv', 'nv', 'sa', 'sl', 'srl', 'spa',
  'sas', 'sarl', 'oy', 'ab', 'aps', 'pty', 'sdn', 'bhd', 'ltda', 'eireli', 'as', 'sti', 'ltee',
  'holding', 'holdings', 'group', 'gruppe', 'international', 'europe', 'uk', 'usa', 'gb', 'de', 'tr',
]);

const CORPORATE_DESCRIPTOR_END_RE =
  /\b(?:technologies|technology|systems|solutions|services|engineering|industries|industrial|manufacturing|automation|logistics|precision|security|communications|electronics|energy|enerji|group|holdings|international|division)$/iu;

function companyCoreTokens(value: string): string[] {
  const withoutParen = foldTurkish(value)
    .replace(/ß/gu, 'ss')
    .replace(/\([^)]*\)/gu, ' ');
  return withoutParen
    .split(/[^a-z0-9]+/u)
    .filter((tok) => tok.length > 0 && !COMPANY_STOP_TOKENS.has(tok));
}

function isOrganizationNameOnly(segment: string, companyName?: string, getCompanyNorm?: () => string): boolean {
  const trimmed = segment.trim();
  if (!trimmed || !companyName) return false;
  if (Math.abs(trimmed.length - companyName.length) <= 20) {
    const plain = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (plain(trimmed) === plain(companyName)) return true;
  }
  if (BUILDING_OR_PARK_CLAUSE_RE.test(trimmed)) return false;
  if (Math.abs(trimmed.length - companyName.length) > 20) return false;
  // Do not reject a single-word town name (e.g. "Chester") as a city when the company is "CHESTER (UK) LIMITED"
  if (!/\s/u.test(trimmed) && /\s/u.test(companyName.trim())) return false;
  const segNorm = normalizeCompanyName(trimmed);
  const compNorm = getCompanyNorm ? getCompanyNorm() : normalizeCompanyName(companyName);
  return Boolean(segNorm && compNorm && segNorm === compNorm);
}

function isLeadingCompanyClause(clause: string, companyName?: string, getCompanyNorm?: () => string): boolean {
  const trimmed = clause.trim();
  if (!trimmed) return false;
  if (isOrganizationNameOnly(trimmed, companyName, getCompanyNorm)) return true;
  if (BUILDING_OR_PARK_CLAUSE_RE.test(trimmed)) return false;
  if (!companyName) return false;
  const cardCore = companyCoreTokens(companyName);
  const segCore = companyCoreTokens(trimmed);
  if (cardCore.length === 0 || segCore.length === 0) return false;
  const cardDigits = new Set(cardCore.flatMap((t) => t.match(/\d+/gu) ?? []));
  const segDigits = segCore.flatMap((t) => t.match(/\d+/gu) ?? []);
  if (segDigits.some((d) => !cardDigits.has(d))) return false;
  if (segCore.join(' ') === cardCore.join(' ')) return true;
  if (cardCore[0]!.length >= 3 && segCore.length >= 2 && segCore[0] === cardCore[0]) {
    if (EXPLICIT_LEGAL_ENTITY_END_RE.test(trimmed)) return true;
    const startsWithAllCard = cardCore.every((tok, idx) => segCore[idx] === tok);
    if (startsWithAllCard && CORPORATE_DESCRIPTOR_END_RE.test(trimmed)) return true;
  }
  // Short brand prefix of the member's own long legal name (e.g. "2K WELDING" for "2K WELDING TEKNOLOJİ ... LTD. ŞTİ.")
  if (segCore.length < cardCore.length &&
      (segCore.length >= 2 || (segCore.length === 1 && segCore[0]!.length >= 5 && cardCore.length >= 3)) &&
      segCore.every((tok, idx) => cardCore[idx] === tok)) {
    return true;
  }
  return false;
}

function stripLeadingNonStreetClauses(
  streetBlock: string,
  companyName?: string,
  getCompanyNorm?: () => string,
): string {
  const rawClauses = streetBlock.split(/\s*,\s*/u).map((c) => c.trim()).filter(Boolean);
  if (rawClauses.length === 0) return '';

  const clauses: string[] = [];
  for (let i = 0; i < rawClauses.length; i += 1) {
    let cur = rawClauses[i]!.replace(COLON_SITE_LABEL_PREFIX_RE, '').trim();
    if (!cur) continue;

    // Handle "<Building> C/o, <Care-of Org>, <Street>" where "C/o" trails at the end of a building clause
    if (/\s+\b(?:c\s*\/\s*o|care\s+of)\.?$/iu.test(cur)) {
      cur = cur.replace(/\s+\b(?:c\s*\/\s*o|care\s+of)\.?$/iu, '').trim();
      const next = rawClauses[i + 1]?.trim();
      if (next && !/\d/u.test(next) && !BUILDING_OR_PARK_CLAUSE_RE.test(next)) {
        i += 1;
      }
      if (cur) clauses.push(cur);
      continue;
    }
    clauses.push(cur);
  }

  // Strip leading non-street clauses (own company name, legal entity addressee, c/o care-of, "a division of ...", site labels)
  while (clauses.length > 0) {
    const head = clauses[0]!;

    // 1) Leading c/o care-of line (either standalone clause or inline before Unit/Suite/Street number)
    const careOfMatch = /^(?:c\s*\/\s*o|care\s+of|z\.?\s*hd\.?|p\.?\s*adr\.?|a\s*\/\s*c)\b\s*(.*)$/iu.exec(head);
    if (careOfMatch) {
      const restOfHead = careOfMatch[1]!.trim();
      const inlinePhysical = /^(?:[^\n]{1,120}?\s+)?((?:unit|units|suite|suites|office|floor|level|block|building|po\s+box|p\.?o\.?\s+box)\s+[A-Za-z0-9].*|\d{1,5}[A-Za-z]?\s+[\p{L}][\p{L}\s.'’-]{1,80})$/iu.exec(restOfHead);
      if (inlinePhysical && BUILDING_OR_PARK_CLAUSE_RE.test(inlinePhysical[1]!)) {
        clauses[0] = inlinePhysical[1]!.trim();
        continue;
      }
      clauses.shift();
      continue;
    }

    // 2) Inline "<Company + Legal Suffix>. <Unit/Suite/No/Street>" without comma
    const inlineLegalSplit = /^([^\n]{1,160}?\b(?:ltd|limited|plc|llp|llc|inc|corp|gmbh(?:\s*&\s*co\.?\s*kg)?|ag|b\.?v\.?|s\.?a\.?|s\.?r\.?l\.?|a\.?\s?ş|ltd\.?\s*şti)\.?)\s+((?:unit|units|suite|suites|office|floor|level|block|po\s+box|no\.?\s*\d|\d{1,5}[a-z]?\s+[\p{L}]).*)$/iu.exec(head);
    if (inlineLegalSplit && !BUILDING_OR_PARK_CLAUSE_RE.test(inlineLegalSplit[1]!)) {
      if (isLeadingCompanyClause(inlineLegalSplit[1]!, companyName, getCompanyNorm) || EXPLICIT_LEGAL_ENTITY_END_RE.test(inlineLegalSplit[1]!.trim())) {
        clauses[0] = inlineLegalSplit[2]!.trim();
        continue;
      }
    }

    // 2b) Inline own-company prefix without comma (e.g. "Acme Regional – Industrial House" or "Acme Branch 35 Avenue ...")
    if (companyName && companyName.length >= 4 && head.length > companyName.length + 4) {
      const coClean = companyName.trim().replace(/\s+/gu, ' ');
      if (head.slice(0, coClean.length).toLowerCase() === coClean.toLowerCase()) {
        const afterCo = head.slice(coClean.length);
        const sepMatch = /^\s*[-–—:]\s+(.+)$/u.exec(afterCo);
        const spaceMatch = !sepMatch ? /^\s+(.+)$/u.exec(afterCo) : null;
        const candidateRest = sepMatch
          ? sepMatch[1]!.trim()
          : (spaceMatch && (/^\d/u.test(spaceMatch[1]!) || BUILDING_OR_PARK_CLAUSE_RE.test(spaceMatch[1]!))
              ? spaceMatch[1]!.trim()
              : undefined);
        if (candidateRest && candidateRest.length >= 4) {
          clauses[0] = candidateRest;
          continue;
        }
      }
    }

    // Never strip a physical building, estate, park, unit, or street clause unless it is an exact match to the card's own company name
    if (BUILDING_OR_PARK_CLAUSE_RE.test(head) && !isOrganizationNameOnly(head, companyName, getCompanyNorm)) break;

    // 3) Standalone site / plant / office label ("Standort ...", "Werk ...", "Head Office", "Main Site", ...)
    if (STANDALONE_SITE_LABEL_CLAUSE_RE.test(head)) {
      clauses.shift();
      continue;
    }

    // 4) Corporate affiliation / trading-as clause ("a division of ...", "trading as ...", ...)
    if (CORPORATE_AFFILIATION_CLAUSE_RE.test(head)) {
      clauses.shift();
      continue;
    }

    // 4b) "<Trading/Division Name>, A Division of <Parent>, <Street>" -> strip both division name and affiliation clause
    if (clauses.length >= 2 && CORPORATE_AFFILIATION_CLAUSE_RE.test(clauses[1]!) && !/\d/u.test(head)) {
      clauses.shift();
      clauses.shift();
      continue;
    }

    // 5) Member's own company name or explicit corporate legal-entity addressee ("... Ltd", "... LLP", "... GmbH")
    const headWithoutDiv = head.replace(/\(\s*(?:a\s+)?(?:trading\s+)?division\s+of\s+[^)]+\)/giu, '').trim();
    if (clauses.length >= 2 && (isLeadingCompanyClause(headWithoutDiv, companyName, getCompanyNorm) ||
        (!/\d/u.test(headWithoutDiv) && EXPLICIT_LEGAL_ENTITY_END_RE.test(headWithoutDiv)))) {
      clauses.shift();
      continue;
    }
    if (clauses.length === 1 && (isOrganizationNameOnly(headWithoutDiv, companyName, getCompanyNorm) ||
        (!/\d/u.test(headWithoutDiv) && EXPLICIT_LEGAL_ENTITY_END_RE.test(headWithoutDiv)))) {
      clauses.shift();
      continue;
    }

    break;
  }

  return clauses.join(', ');
}

const STANDALONE_GERMAN_OT_SEGMENT_RE = /^(?:OT\.?(?=\s)|[Oo]rtsteil\b)\s*[\p{L}\p{N}\s.'’-]{2,40}$/u;

function stripGermanOrtsteilFromCity(cityValue: string | undefined, country: string | undefined): string | undefined {
  if (!cityValue) return undefined;
  const trimmed = cityValue.trim();
  if (!trimmed) return undefined;
  if (country !== 'DE' && !(!country && /\b(?:OT\.?\s+[A-ZÄÖÜ]|Ortsteil\s+)/u.test(trimmed))) {
    return trimmed;
  }
  let stripped = trimmed
    .replace(/(?:[\s,/;–—-]*\(|[\s,/;–—-]+)?(?:OT\.?(?=\s)|[Oo]rtsteil\b)\s*[\p{L}\p{N}\s.'’-]{1,60}?\)?$/u, '')
    .trim();
  if (country === 'DE') {
    stripped = stripped.replace(/\s+[-–—]\s+\p{Lu}[\p{L}]{2,30}$/u, '').trim();
  }
  return stripped || trimmed;
}

function splitStreetAndNumber(
  streetBlock: string,
  country?: string,
  companyName?: string,
  getCompanyNorm?: () => string,
): { street?: string; streetNumber?: string } {
  const strippedBlock = stripLeadingNonStreetClauses(streetBlock, companyName, getCompanyNorm);
  const cleaned = strippedBlock.replace(/^[,\s]+|[,\s]+$/gu, '').replace(/\s+/gu, ' ').trim();
  if (!cleaned) return {};
  const clauses = cleaned.split(/\s*,\s*/u).filter(Boolean);
  const lastClause = clauses[clauses.length - 1]!;

  // Turkish / European explicit building-number pattern ("... Sk. No: 18" / "No. 18")
  const explicitNo = /^(.*?)\b(?:No|Nr|N°|Numara)\s*[:.]?\s*(\d+[A-Za-z]?(?:[/-]\d+[A-Za-z]?)?)$/iu.exec(lastClause);
  if (explicitNo && explicitNo[1]!.trim()) {
    return { street: cleaned, streetNumber: explicitNo[2]!.trim() };
  }

  // Continental / BR post-positioned number ("Hauptstraße 12a", "Av. Central, 1000", "Straße 8 + 13", "Weg 10 - 12")
  if (country && ['DE', 'NL', 'BE', 'AT', 'CH', 'LI', 'IT', 'ES', 'PT', 'BR', 'PL', 'SE', 'NO', 'DK', 'FI', 'TR', 'CZ', 'SK', 'HU', 'SI'].includes(country)) {
    if (
      clauses.length === 2 &&
      /^[1-9]\d{0,4}[A-Za-z]?(?:[/-][1-9]\d{0,3}[A-Za-z]?)?$/u.test(clauses[1]!) &&
      /\p{L}/u.test(clauses[0]!) &&
      !/\s\d{1,5}[A-Za-z]?$/u.test(clauses[0]!)
    ) {
      return { street: cleaned, streetNumber: clauses[1]! };
    }
    const postMatch = /^([\p{L}][\p{L}\p{N}\s.'’-]{2,80}[^\s])(?:\s+|(?<=str\.))([1-9]\d{0,4}(?:\s?[A-Za-z])?(?:\s{0,2}[-–—/+&]\s{0,2}[1-9]\d{0,3}[A-Za-z]?)?)\.?$/iu.exec(lastClause);
    if (postMatch && !/\b(?:phase|stage|zone|halle|block|blok|kat)\b$/iu.test(postMatch[1]!.trim())) {
      return { street: cleaned, streetNumber: postMatch[2]! };
    }
  }

  // Anglo / FR pre-positioned number ("18 Industrial Way", "10-12 Station Road")
  const preMatch = /^(\d{1,5}[A-Za-z]?(?:-\d{1,5}[A-Za-z]?)?)\s+([\p{L}][\p{L}\p{N}\s.'’-]{2,})$/u.exec(lastClause);
  if (preMatch && /\b(?:road|rd|street|st|way|lane|ln|drive|dr|avenue|ave|close|court|ct|place|pl|terrace|crescent|grove|gardens|walk|rise|row|hill|gate|yard|wharf|quay|square|boulevard|blvd|rue|avenue|chemin|cours|place)\b/iu.test(preMatch[2]!)) {
    return { street: cleaned, streetNumber: preMatch[1]! };
  }

  return { street: cleaned };
}

function finalizeAddress(
  raw: string,
  parts: Omit<DirectoryAddress, 'raw'>,
  companyName?: string,
  getCompanyNorm?: () => string,
): DirectoryAddress | undefined {
  let street = parts.street?.replace(/^[,\s\-–—/]+|[,\s\-–—/]+$/gu, '').replace(/\s+/gu, ' ').trim() || undefined;
  if (street && parts.country === 'HU') {
    // Hungarian ordinal house numbers carry a trailing period ("Iskola u. 2." -> "Iskola u. 2", "Majsai út 3/a." -> "Majsai út 3/a").
    street = street.replace(/(?<=\d(?:\/[A-Za-z\d]{1,3}|[A-Za-z])?)\.$/u, '').trim() || undefined;
  }
  let streetNumber = parts.streetNumber?.trim() || undefined;
  const rawCity = parts.city?.replace(/[,;:\s]+$/gu, '').trim() || undefined;
  let city = rawCity
    ? (/(?:[\s./])\p{L}{1,3}\.$/u.test(rawCity) ? rawCity : rawCity.replace(/\.+$/u, '').trim() || undefined)
    : undefined;
  if (city) {
    const cityCountry = explicitCountryCode(city);
    if (cityCountry && !CITY_STATE_COUNTRIES.has(cityCountry) && (!parts.country || cityCountry === parts.country)) {
      city = undefined;
    }
  }
  const region = parts.region?.replace(/[.,;:\s]+$/gu, '').trim() || undefined;
  // Rule 7: if the address field before locality only repeats the institution/company name without a street, street is omitted.
  if (street && isOrganizationNameOnly(street, companyName, getCompanyNorm) && !streetNumber) {
    street = undefined;
  }
  // Precision guard: never emit an unparsed postal/state blob as street when city failed to parse.
  if (!city && street && (/\b(?:CEP|PLZ)\s*:/iu.test(street) || (parts.country === 'BR' && /\s[-–—/]\s*(?:AC|AL|AP|AM|BA|CE|DF|ES|GO|MA|MT|MS|MG|PA|PB|PR|PE|PI|RJ|RN|RS|RO|RR|SC|SP|SE|TO)\b/u.test(street)))) {
    street = undefined;
    streetNumber = undefined;
  }
  const candidate: DirectoryAddress = {
    raw,
    ...(street ? { street } : {}),
    ...(streetNumber ? { streetNumber } : {}),
    ...(parts.postalCode ? { postalCode: parts.postalCode } : {}),
    ...(city ? { city } : {}),
    ...(region ? { region } : {}),
    ...(parts.country ? { country: parts.country } : {}),
  };
  return readDirectoryAddress(candidate);
}

function extractTurkishPostcode(text: string, expectedPlate?: string): { postalCode?: string; rest: string } {
  // Match 5-digit valid Turkish postal codes (plate 01..81 + 3 digits, optionally TR-prefixed), excluding door/unit/room numbers and numbered streets.
  const re = /(?:^|[\s,;(/-])((?:0[1-9]|[1-7]\d|8[01])\d{3})(?=$|[\s,;)/])/gu;
  let chosen: { value: string; index: number; prefixStart: number } | undefined;
  for (const m of text.matchAll(re)) {
    const digits = m[1]!;
    const idx = m.index! + (m[0]!.length - digits.length);
    const before = text.slice(Math.max(0, idx - 24), idx);
    const after = text.slice(idx + 5, idx + 28);
    if (/(?:\b(?:no|nr|n°|numara|kap[ıi]|daire|kat|ofis|suite|unit|apt|km)\s*[:.\-–—/]?\s*|\b[kd]\s*[:.]\s*|#\s*)$/iu.test(foldTurkish(before))) {
      continue;
    }
    if (/^\s*(?:\.|\s*(?:nolu|no['’]?lu))?\s*(?:sk\.?|sok\.?|sokak|cad\.?|caddesi|blv\.?|bulvar[ıi]?|yolu)\b/iu.test(after)) {
      continue;
    }
    if (expectedPlate && digits.slice(0, 2) !== expectedPlate) {
      continue;
    }
    const pkPrefix = /(\b(?:pk|p\.k\.|posta\s+kodu)\s*[:.]?\s*|\btr\s*-\s*)$/iu.exec(foldTurkish(before));
    const prefixStart = pkPrefix ? idx - pkPrefix[1]!.length : idx;
    chosen = { value: digits, index: idx, prefixStart };
  }
  if (!chosen) return { rest: text };
  const rest = (text.slice(0, chosen.prefixStart) + ' ' + text.slice(chosen.index + 5))
    .replace(/\s+,/gu, ',')
    .replace(/\s+/gu, ' ')
    .trim();
  return { postalCode: chosen.value, rest };
}

function splitSemtAndDistrict(
  rawDistrictCandidate: string,
  streetPrefix?: string,
): { streetOut?: string; districtOut?: string } {
  const trimmed = rawDistrictCandidate.replace(/^[,/\s]+|[,/\s]+$/gu, '').trim();
  if (!trimmed) return { streetOut: streetPrefix };
  // Official Turkish district (ilçe) names never contain hyphens or slashes; "<Semt> - <İlçe>" or "<Semt>/<İlçe>" separates neighborhood from district.
  const hyphenSplit = /[-–—/]\s*([\p{L}]{2,24})$/u.exec(trimmed);
  if (hyphenSplit && hyphenSplit.index > 0) {
    const semt = trimmed.slice(0, hyphenSplit.index).trim();
    const ilce = turkishTitleCase(hyphenSplit[1]!);
    if (semt) {
      const combinedStreet = streetPrefix ? `${streetPrefix} ${semt}` : semt;
      return { streetOut: combinedStreet.trim(), districtOut: ilce };
    }
  }
  return { streetOut: streetPrefix, districtOut: turkishTitleCase(trimmed) };
}

function splitTurkishStreetAndDistrict(segmentText: string, companyName?: string): { restStreet?: string; district?: string } {
  const clean = segmentText.trim();
  if (!clean) return {};
  const endpointMatch = TR_STREET_ENDPOINT_RE.exec(clean);
  if (endpointMatch) {
    const { streetOut, districtOut } = splitSemtAndDistrict(endpointMatch[2]!, endpointMatch[1]!.trim());
    return { restStreet: streetOut, district: districtOut };
  }
  if (!TR_STREET_MARKER_RE.test(clean) && /^[\p{L}][\p{L}\s-]{1,32}$/u.test(clean) && !isOrganizationNameOnly(clean, companyName)) {
    const { streetOut, districtOut } = splitSemtAndDistrict(clean, undefined);
    return { restStreet: streetOut, district: districtOut };
  }
  const tokMatch = /^(.*\S)\s+([\p{L}]{2,24})$/u.exec(clean);
  if (tokMatch && !/^(?:osb|mah|mh|cad|cd|sok|sk|blv|no|kat|blok)$/iu.test(foldTurkish(tokMatch[2]!))) {
    return { restStreet: tokMatch[1]!.trim(), district: turkishTitleCase(tokMatch[2]!) };
  }
  return { restStreet: clean };
}

function parseTurkishAddress(
  raw: string,
  segments: string[],
  options: ParseDirectoryCardAddressOptions,
): DirectoryAddress | undefined {
  const work = [...segments];
  // Strip trailing country token ("Türkiye" / "Turkey" / "TR") or "<Province> / Türkiye"
  if (work.length > 0) {
    if (explicitCountryCode(work[work.length - 1]) === 'TR' && work[work.length - 1]!.length <= 16) {
      work.pop();
    } else {
      const strippedCountry = work[work.length - 1]!.replace(/\s*[/\-–—]\s*(?:t[üu]rkiye|turkey|turkiye|tr)\s*$/iu, '').trim();
      if (strippedCountry && strippedCountry !== work[work.length - 1]) {
        work[work.length - 1] = strippedCountry;
      }
    }
  }

  let province: { name: string; plate: string } | undefined;
  let district: string | undefined;
  let extractedPc: string | undefined;

  // 1) Check trailing segments for "<District> / <Province>" or "<District> - <Province>" or standalone "<Province>"
  if (work.length > 0) {
    const tail = work[work.length - 1]!;
    const slashMatch = /^(.*?)\s*[/\-–—]\s*([\p{L}]{3,20})\s*$/u.exec(tail);
    if (slashMatch) {
      const prov = lookupTurkishProvince(slashMatch[2]);
      if (prov) {
        province = prov;
        const left = slashMatch[1]!.trim();
        // Extract 5-digit postcode before district if written "%Z %C/%S"
        const pcInLeft = extractTurkishPostcode(left, prov.plate);
        const splitRes = splitTurkishStreetAndDistrict(pcInLeft.rest, options.companyName);
        if (splitRes.restStreet) work[work.length - 1] = splitRes.restStreet;
        else work.pop();
        district = splitRes.district;
        if (pcInLeft.postalCode) {
          const streetJoin = work.join(', ');
          const { street, streetNumber } = splitStreetAndNumber(streetJoin, 'TR', options.companyName);
          return finalizeAddress(raw, {
            street,
            streetNumber,
            postalCode: pcInLeft.postalCode,
            city: district,
            region: province.name,
            country: 'TR',
          }, options.companyName);
        }
      }
    }

    if (!province) {
      // Pure province in last segment or space-separated "<District> <Province>" at tail
      const tailWithoutDigits = tail.replace(/\b\d{5}\b/gu, '').replace(/\s+/gu, ' ').trim();
      const prov = lookupTurkishProvince(tailWithoutDigits);
      if (prov) {
        province = prov;
        work.pop();
        if (work.length > 0) {
          const pcInPrev = extractTurkishPostcode(work[work.length - 1]!, prov.plate);
          if (pcInPrev.postalCode) extractedPc ??= pcInPrev.postalCode;
          let prev = pcInPrev.rest.replace(/\s+/gu, ' ').trim();
          if (!prev && work.length >= 2) {
            work.pop();
            prev = work[work.length - 1]!.replace(/\s+/gu, ' ').trim();
          }
          const splitRes = splitTurkishStreetAndDistrict(prev, options.companyName);
          if (splitRes.district) {
            district = splitRes.district;
            if (splitRes.restStreet) work[work.length - 1] = splitRes.restStreet;
            else work.pop();
          }
        }
      } else {
        const endProv = /^(.*\S)\s+([\p{L}]{3,18})$/u.exec(tailWithoutDigits);
        const prov2 = endProv ? lookupTurkishProvince(endProv[2]) : undefined;
        if (prov2) {
          province = prov2;
          const rawTailBeforeProv = tail.replace(/\s+[\p{L}]{3,18}\s*$/u, '').trim();
          const pcInTail = extractTurkishPostcode(rawTailBeforeProv, prov2.plate);
          const beforeProv = pcInTail.rest.replace(/[/\-–—,\s]+$/u, '').trim();
          const splitRes = splitTurkishStreetAndDistrict(beforeProv, options.companyName);
          if (splitRes.restStreet) work[work.length - 1] = splitRes.restStreet;
          else work.pop();
          district = splitRes.district;
          if (pcInTail.postalCode) {
            const { street, streetNumber } = splitStreetAndNumber(work.join(', '), 'TR', options.companyName);
            return finalizeAddress(raw, {
              street,
              streetNumber,
              postalCode: pcInTail.postalCode,
              city: district,
              region: province.name,
              country: 'TR',
            }, options.companyName);
          }
        }
      }
    }
  }

  // Fall back to separate structured fields when the address text itself carried no province
  if (!province && options.fallbackRegion) {
    province = lookupTurkishProvince(options.fallbackRegion);
  }
  if (!district && options.fallbackCity) {
    const fbProv = lookupTurkishProvince(options.fallbackCity);
    if (!fbProv || (province && fbProv.name !== province.name)) {
      district = turkishTitleCase(options.fallbackCity);
    }
  }

  const { postalCode: bodyPc, rest: pcStrippedRaw } = extractTurkishPostcode(work.join(', '), province?.plate);
  const postalCode = extractedPc ?? bodyPc ?? (options.fallbackPostalCode && /^(?:0[1-9]|[1-7]\d|8[01])\d{3}$/u.test(options.fallbackPostalCode) ? options.fallbackPostalCode : undefined);

  const cleanedSegments = (bodyPc ? pcStrippedRaw : work.join(', '))
    .split(/\s*,\s*/u)
    .map((s) => (postalCode ? s.replace(new RegExp(`\\b${postalCode}\\b`, 'gu'), '') : s).replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  while (cleanedSegments.length > 0) {
    const last = cleanedSegments[cleanedSegments.length - 1]!;
    if ((province && foldTurkish(last) === foldTurkish(province.name)) ||
        (district && foldTurkish(last) === foldTurkish(district))) {
      cleanedSegments.pop();
    } else {
      break;
    }
  }
  const { street, streetNumber } = splitStreetAndNumber(cleanedSegments.join(', '), 'TR', options.companyName);
  return finalizeAddress(raw, {
    street,
    streetNumber,
    postalCode,
    city: district,
    region: province?.name,
    country: 'TR',
  }, options.companyName);
}

function isUkCounty(segment: string): boolean {
  const lower = segment
    .toLowerCase()
    .replace(/\./gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^n\s+/u, 'north ')
    .replace(/^s\s+/u, 'south ')
    .replace(/^e\s+/u, 'east ')
    .replace(/^w\s+/u, 'west ');
  return UK_COUNTIES.has(lower);
}

function isLikelyUkPostTown(segment: string, companyName?: string, getCompanyNorm?: () => string): boolean {
  const cleaned = segment.replace(/^(?:Nr\.?|Near)\s+/iu, '').trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 48) return false;
  if (/\d/u.test(cleaned)) return false;
  if (isOrganizationNameOnly(cleaned, companyName, getCompanyNorm)) return false;
  if (UK_STREET_OR_ESTATE_RE.test(cleaned)) return false;
  return /^[\p{L}][\p{L}\s.'’-]*$/u.test(cleaned);
}

const UK_INLINE_STREET_ANCHOR_RE =
  /\b(?:industrial\s+estate|trading\s+estate|business\s+(?:park|centre|center)|technology\s+park|science\s+park|enterprise\s+park|retail\s+park|office\s+park|road|rd|street|st|way|lane|ln|drive|dr|avenue|ave|close|court|ct|place|pl|terrace|crescent|grove|gardens|park|estate|centre|center|house|square|wharf|quay|yard|works|mill|mills)\b/giu;

function splitUkSingleLinePostTown(
  line: string,
  companyName?: string,
  getCompanyNorm?: () => string,
): { streetPart: string; town: string } | undefined {
  let lastEnd = -1;
  for (const m of line.matchAll(UK_INLINE_STREET_ANCHOR_RE)) {
    lastEnd = m.index! + m[0]!.length;
  }
  if (lastEnd <= 0 || lastEnd >= line.length - 1) return undefined;
  const streetPart = line.slice(0, lastEnd).trim();
  const tail = line.slice(lastEnd).trim();
  if (!streetPart || !tail || tail.split(/\s+/u).length > 3) return undefined;
  if (!/^[\p{Lu}]/u.test(tail) || !isLikelyUkPostTown(tail, companyName, getCompanyNorm)) return undefined;
  return { streetPart, town: tail };
}

function parseUkAddress(
  raw: string,
  segments: string[],
  postalCode: string | undefined,
  options: ParseDirectoryCardAddressOptions,
): DirectoryAddress | undefined {
  let work = [...segments];
  let region: string | undefined;

  const stripTrailingUkCountryAndNation = () => {
    while (work.length > 0) {
      const tail = work[work.length - 1]!;
      if (/^\+\d{1,3}$/u.test(tail)) {
        work.pop();
        continue;
      }
      if (UK_CONSTITUENT.test(tail)) {
        region ??= tail;
        work.pop();
        continue;
      }
      if (explicitCountryCode(tail) === 'GB' && tail.length <= 20) {
        work.pop();
        continue;
      }
      break;
    }
  };

  // Strip trailing country ("GB", "UK", "United Kingdom") and constituent nations ("Scotland", "England", ...)
  stripTrailingUkCountryAndNation();

  // Strip extracted full postcode (or dirty/partial UK postcode token) from segments
  if (postalCode) {
    let pcRe: RegExp | undefined;
    work = work.flatMap((seg) => {
      if (seg.toUpperCase().replace(/\s+/gu, ' ') === postalCode) return [];
      pcRe ??= new RegExp(postalCode.replace(/\s+/gu, '\\s*'), 'giu');
      const stripped = seg.replace(pcRe, '').replace(/^[,\s]+|[,\s]+$/gu, '').trim();
      return stripped ? [stripped] : [];
    });
  } else if (work.length > 0 && UK_DIRTY_POSTCODE_TAIL_RE.test(work[work.length - 1]!)) {
    work.pop();
  }

  // Country or constituent nation may also precede the postcode ("..., County, UK, SW1A 1AA")
  stripTrailingUkCountryAndNation();

  // Check county segment ("Cambridgeshire", "Hampshire", "County Durham", ...)
  let cachedCompanyNorm = options.companyNorm;
  const getCompanyNorm = () => (cachedCompanyNorm ??= options.companyName ? normalizeCompanyName(options.companyName) : '');
  if (work.length > 0) {
    const last = work[work.length - 1]!;
    if (isUkCounty(last) || (last.toLowerCase() === 'durham' && work.length >= 2 && isLikelyUkPostTown(work[work.length - 2]!, options.companyName, getCompanyNorm))) {
      region = work.pop()!;
    }
  }

  // Extract Post Town (`city`)
  let city: string | undefined;
  if (work.length > 0) {
    const cand = work[work.length - 1]!;
    if (isLikelyUkPostTown(cand, options.companyName, getCompanyNorm)) {
      city = cand.replace(/^(?:Nr\.?|Near)\s+/iu, '').trim();
      work.pop();
      while (work.length > 0 && work[work.length - 1]!.toLowerCase() === city.toLowerCase()) {
        work.pop();
      }
    } else if (work.length === 1) {
      const inlineSplit = splitUkSingleLinePostTown(cand, options.companyName, getCompanyNorm);
      if (inlineSplit) {
        work[0] = inlineSplit.streetPart;
        city = inlineSplit.town;
      }
    }
  }
  if (!city && options.fallbackCity && isLikelyUkPostTown(options.fallbackCity, options.companyName, getCompanyNorm)) {
    city = options.fallbackCity.trim();
  }
  if (!region && options.fallbackRegion) {
    region = options.fallbackRegion.trim();
  }

  const { street, streetNumber } = splitStreetAndNumber(work.join(', '), 'GB', options.companyName, getCompanyNorm);
  return finalizeAddress(raw, {
    street,
    streetNumber,
    postalCode,
    city,
    region,
    country: 'GB',
  }, options.companyName, getCompanyNorm);
}

function hasDutchEvidence(
  raw: string,
  options: Pick<
    ParseDirectoryCardAddressOptions,
    'companyName' | 'phoneCountryHint' | 'catalogSingleCountry' | 'pageTldCountryHint' | 'pageLangHint'
  >,
  nlMatch?: RegExpExecArray | null,
): boolean {
  if (NL_COUNTRY_WORD_RE.test(raw)) return true;
  if (options.phoneCountryHint === 'NL') return true;
  if (options.pageTldCountryHint === 'NL') return true;
  if (options.catalogSingleCountry === 'NL') return true;
  if (options.pageLangHint) {
    const lang = options.pageLangHint.toLowerCase();
    if (lang === 'nl' || lang === 'nl-nl') return true;
  }
  if (/\bNL-[1-9]\d{3}\s?[A-Z]{2}\b/u.test(raw)) return true;
  if (NL_STREET_OR_POBOX_RE.test(raw)) return true;
  if (options.companyName && NL_LEGAL_FORM_RE.test(options.companyName)) return true;
  if (nlMatch) {
    const afterMatch = raw.slice(nlMatch.index + nlMatch[0]!.length).split(/[\n,;]/u)[0]?.trim().toLowerCase() ?? '';
    if (afterMatch && NL_MAJOR_CITIES.has(afterMatch)) return true;
  }
  return false;
}

function isNonDirectionalNlPostcodeSegment(segments: readonly string[], nlMatch: RegExpExecArray): boolean {
  if (NL_COMPASS_OR_US_PAIR.has(nlMatch[2]!)) return false;
  const codeStartRe = new RegExp(`^(?:NL-)?${nlMatch[1]!}\\s?${nlMatch[2]!}\\s+([\\p{Lu}][\\p{L}\\s.'’-]{1,40})$`, 'u');
  for (const seg of segments) {
    const m = codeStartRe.exec(seg.trim());
    if (!m) continue;
    const after = m[1]!.trim();
    if (UK_STREET_OR_ESTATE_RE.test(after)) return false;
    return true;
  }
  return false;
}

function matchDutchPostcode(raw: string): RegExpExecArray | null {
  if (/(?:straße|ß)/iu.test(raw) && !NL_COUNTRY_WORD_RE.test(raw) && !/\bNL-[1-9]\d{3}/u.test(raw)) {
    return null;
  }
  const m = NL_POSTCODE_RE.exec(raw);
  if (!m) return null;
  if (['SA', 'SD', 'SS'].includes(m[2]!) || AU_STATES.has(m[2]!)) return null;
  const before = raw.slice(Math.max(0, m.index - 14), m.index);
  if (/\bp\.?\s*o\.?\s*box\s*$/iu.test(before)) return null;
  if (/\b(?:unit|suite|apt|bldg|building|floor|level|block)\s*$/iu.test(before)) return null;
  const after = raw.slice(m.index + m[0]!.length).trim();
  if (m[2] === 'US' && /^(?:hwy|highway|route|rt\.?)\b/iu.test(after)) return null;
  if (NL_COMPASS_OR_US_PAIR.has(m[2]!) && UK_STREET_OR_ESTATE_RE.test(after.split(/[\n,;]/u)[0] ?? '')) return null;
  return m;
}

function isIeCountyToken(seg: string, allowBareCounty: boolean): boolean {
  const trimmed = seg.trim();
  const coMatch = /^(?:co\.?|county)\s+([\p{L}\s]{3,20})$/iu.exec(trimmed);
  if (coMatch) return IE_COUNTIES.has(coMatch[1]!.toLowerCase().replace(/\s+/gu, ' ').trim());
  if (!allowBareCounty) return false;
  return IE_COUNTIES.has(trimmed.toLowerCase());
}

/** Match "<StateName> <ZIP>" or "<City> <StateName> <ZIP>" using O(1) lookup against US_STATE_NAMES. */
function matchUsFullStateZip(seg: string): { city?: string; region: string; postalCode: string } | undefined {
  const zipMatch = /^(.*?)\s+(\d{5}(?:-\d{4})?)(?:\s+USA?)?$/iu.exec(seg.trim());
  if (!zipMatch) return undefined;
  const before = zipMatch[1]!.replace(/,\s*$/u, '').trim();
  if (!before) return undefined;
  const words = before.split(/\s+/u);
  for (let len = Math.min(3, words.length); len >= 1; len -= 1) {
    const stateCandidate = words.slice(words.length - len).join(' ');
    const folded = stateCandidate.toLowerCase().replace(/\./gu, '');
    if (US_STATE_NAMES.has(folded)) {
      const cityWords = words.slice(0, words.length - len).join(' ').replace(/,\s*$/u, '').trim();
      return {
        ...(cityWords ? { city: cityWords } : {}),
        region: stateCandidate,
        postalCode: zipMatch[2]!,
      };
    }
  }
  return undefined;
}

const CA_INLINE_STREET_ANCHOR_RE =
  /(?:\b(?:p\.?\s*o\.?\s*box|box)\s+\d+|\bgeneral\s+delivery\b|\b(?:crescent|cres\.?|road|rd\.?|street|st\.?|avenue|ave\.?|way|drive|dr\.?|lane|ln\.?|court|ct\.?|place|pl\.?|boulevard|blvd\.?|bay|trail|parkway|pkwy\.?|highway|hwy\.?|mall|plaza|centre|center|square|sq\.?|terrace|circle|close|gate|grove|landing|mews|row|walk)(?:\s+(?:north|south|east|west|[nsew]\.?)\b)?)(?=\s+[\p{Lu}]|[\p{Lu}][\p{Ll}])/giu;

const CA_NON_CITY_TAIL_RE =
  /^(?:county|township|municipality|district|region|borough|parish|shire|village|city|town|hamlet|settlement|estates?|heights|park|valley|hills?|ridge|view|creek|lake|river|falls|bay|harbour|harbor|beach|island|point|crossing|station|centre|center)$/iu;

function splitCaInlineStreetCity(seg: string): { streetPart: string; cityPart: string } | undefined {
  let lastEnd = -1;
  for (const m of seg.matchAll(CA_INLINE_STREET_ANCHOR_RE)) {
    lastEnd = m.index! + m[0]!.length;
  }
  if (lastEnd <= 0 || lastEnd >= seg.length - 1) return undefined;
  const streetPart = seg.slice(0, lastEnd).trim();
  const cityPart = seg.slice(lastEnd).trim();
  if (!streetPart || !cityPart || /\d/u.test(cityPart)) return undefined;
  // Require digits or "General Delivery" in the street part so locality-only lines (e.g. "Rocky View County") are never split.
  if (!/\d/u.test(streetPart) && !/\bgeneral\s+delivery\b/iu.test(streetPart)) return undefined;
  if (CA_NON_CITY_TAIL_RE.test(cityPart)) return undefined;
  const words = cityPart.split(/\s+/u);
  if (words.length < 1 || words.length > 3) return undefined;
  if (!/^[\p{Lu}]/u.test(cityPart)) return undefined;
  return { streetPart, cityPart };
}

const BR_STREET_OR_UNIT_RE =
  /\b(?:rua|r\.|av\.?|avenida|alameda|pra[çc]a|rodovia|estrada|travessa|largo|andar|sala|salas|conj\.?|conjunto|cj\.?|bloco|bl\.?|torre|pr[ée]dio|ed\.?|edif[íi]cio|lote|quadra|lado|ala|cep)\b/iu;

function lookupBrState(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/\.+$/u, '');
  if (!cleaned) return undefined;
  if (cleaned.length === 2 && BR_STATES.has(cleaned.toUpperCase())) return cleaned.toUpperCase();
  const folded = foldTurkish(cleaned);
  // "São Paulo" and "Rio de Janeiro" written alone without UF refer to the city, not the state.
  if (folded === 'sao paulo' || folded === 'rio de janeiro') return undefined;
  if (BR_STATE_NAMES.has(folded)) return cleaned;
  return undefined;
}

function splitBrCityFromTail(seg: string): { rest?: string; city?: string } {
  const trimmed = seg.replace(/[.,;:\s\-–—]+$/u, '').trim();
  if (!trimmed) return {};
  // Split at last ". <City>" (with or without space after period) or " - <City>" / " – <City>"
  const dotIdx = Math.max(
    trimmed.lastIndexOf('. '),
    (() => {
      let idx = -1;
      for (let i = 1; i < trimmed.length - 1; i += 1) {
        if (trimmed[i] === '.' && /\p{Lu}/u.test(trimmed[i + 1]!)) idx = i;
      }
      return idx;
    })(),
  );
  let dashIdx = -1;
  let dashLen = 0;
  for (const m of trimmed.matchAll(/\s+[-–—]\s+/gu)) {
    dashIdx = m.index!;
    dashLen = m[0]!.length;
  }
  const splitAt = Math.max(dotIdx, dashIdx);
  if (splitAt > 0) {
    const sepLen = splitAt === dashIdx ? dashLen : trimmed[splitAt + 1] === ' ' ? 2 : 1;
    const left = trimmed.slice(0, splitAt).replace(/[.,;:\s\-–—]+$/u, '').trim();
    const right = trimmed.slice(splitAt + sepLen).trim();
    if (right && !/\d/u.test(right) && !BR_STREET_OR_UNIT_RE.test(right) && right.split(/\s+/u).length <= 5) {
      return { rest: left || undefined, city: right };
    }
  }
  if (!/\d/u.test(trimmed) && !BR_STREET_OR_UNIT_RE.test(trimmed) && trimmed.split(/\s+/u).length <= 5) {
    return { city: trimmed };
  }
  return { rest: trimmed };
}

function parseJapaneseAddress(
  raw: string,
  segments: string[],
  options: ParseDirectoryCardAddressOptions,
): DirectoryAddress | undefined {
  let postalCode: string | undefined;
  const cleanedSegs: string[] = [];
  for (const seg of segments) {
    let s = seg.replace(JP_ADDR_LABEL_PREFIX_RE, '').replace(CJK_INLINE_PHONE_TAIL_RE, '').trim();
    if (!s || NON_ADDRESS_TAIL_LINE_RE.test(s)) continue;
    const jpPc = JP_MARKED_POSTCODE_RE.exec(s) ?? JP_UNMARKED_POSTCODE_RE.exec(s);
    if (jpPc) {
      postalCode ??= `${jpPc[1]!}-${jpPc[2]!}`;
      s = (s.slice(0, jpPc.index) + ' ' + s.slice(jpPc.index + jpPc[0]!.length))
        .replace(/^〒\s*/u, '')
        .replace(/\s+/gu, ' ')
        .trim();
    }
    s = s.replace(/^(?:日本|japan)\s*/iu, '').replace(/\s*(?:日本|japan)$/iu, '').trim();
    if (s) cleanedSegs.push(s);
  }
  if (!postalCode && options.fallbackPostalCode) {
    const fbNorm = options.fallbackPostalCode.normalize('NFKC').trim();
    const fbPc = JP_MARKED_POSTCODE_RE.exec(fbNorm) ?? JP_UNMARKED_POSTCODE_RE.exec(fbNorm);
    if (fbPc) postalCode = `${fbPc[1]!}-${fbPc[2]!}`;
  }
  const bodySegs = cleanedSegs
    .map((s) => s.replace(/^〒\s*$/u, '').trim())
    .filter((s) => Boolean(s) && !/^(?:日本|japan|jp)$/iu.test(s));
  if (bodySegs.length === 0 && !postalCode) return undefined;

  let region: string | undefined;
  let city: string | undefined;
  const work = [...bodySegs];
  if (work.length > 0) {
    let head = work[0]!;
    const prefMatch = JP_PREFECTURE_RE.exec(head);
    if (prefMatch) {
      region = prefMatch[1]!;
      head = head.slice(prefMatch[0]!.length).trim();
    }
    if (!head && work.length > 1) {
      work.shift();
      head = work[0]!;
    }
    if (head) {
      const desigMatch = JP_DESIGNATED_CITY_RE.exec(head);
      if (desigMatch) {
        const afterCity = head.slice(desigMatch[0]!.length);
        const wardMatch = /^([\u3040-\u30FF\u4E00-\u9FFF]{1,6}?区)/u.exec(afterCity);
        if (wardMatch) {
          city = `${desigMatch[1]!}${wardMatch[1]!}`;
          head = afterCity.slice(wardMatch[0]!.length).trim();
        } else {
          city = desigMatch[1]!;
          head = afterCity.trim();
        }
      } else {
        const trickyMatch = JP_TRICKY_CITY_RE.exec(head);
        if (trickyMatch) {
          city = trickyMatch[1]!;
          head = head.slice(trickyMatch[0]!.length).trim();
        } else {
          const gunMatch = /^([\u3040-\u30FF\u4E00-\u9FFF]{1,6}郡(?:玉村町|大町町|村田町|[\u3040-\u30FF\u4E00-\u9FFF]{1,6}?[町村]))/u.exec(head);
          if (gunMatch) {
            city = gunMatch[1]!;
            head = head.slice(gunMatch[0]!.length).trim();
          } else {
            const tokyoWardMatch = JP_TOKYO_WARD_RE.exec(head);
            if (tokyoWardMatch && (!region || region === '東京都')) {
              city = tokyoWardMatch[1]!;
              head = head.slice(tokyoWardMatch[0]!.length).trim();
            } else {
              const shiMatch = /^([\u3040-\u30FF\u4E00-\u9FFF]{1,8}?市)/u.exec(head);
              if (shiMatch) {
                city = shiMatch[1]!;
                head = head.slice(shiMatch[0]!.length).trim();
              } else if (region) {
                const townMatch = /^((?:玉村町|大町町|村田町|[\u3040-\u30FF\u4E00-\u9FFF]{1,6}?[町村]))/u.exec(head);
                if (townMatch) {
                  city = townMatch[1]!;
                  head = head.slice(townMatch[0]!.length).trim();
                }
              }
            }
          }
        }
      }
      if (head) work[0] = head;
      else work.shift();
    }
  }
  const street = work
    .map((s) =>
      s
        .replace(/\s*[（(][^()（）]{2,36}(?:所内|社内|工場内|ビル内)[)）]\s*$/u, '')
        .replace(/\s+/gu, ' ')
        .trim(),
    )
    .filter(Boolean)
    .join(' ') || undefined;
  return finalizeAddress(
    raw,
    {
      street,
      postalCode,
      city: city ?? options.fallbackCity?.trim() ?? undefined,
      region: region ?? options.fallbackRegion?.trim() ?? undefined,
      country: 'JP',
    },
    options.companyName,
  );
}

/** Parse a cleaned or raw address text into a contract-validated DirectoryAddress. */
export function parseDirectoryCardAddress(
  rawInput: string,
  options: ParseDirectoryCardAddressOptions = {},
): DirectoryAddress | undefined {
  const raw = cleanRawAddressText(rawInput, options.companyName, options.companyNorm);
  if (!raw) return undefined;
  if (PROSE_DESCRIPTION_RE.test(raw)) return undefined;

  // Split period-separated UK country tokens and period-before-5-digit-postcode+city (e.g. "... Polígono Norte. 28001 Madrid")
  // Preserve semicolons before inline suite/unit qualifiers (e.g. "6301 Waterford Blvd; Ste 205").
  const segments = raw
    .replace(/\.\s+(?=(?:U\.?K\.?|United\s+Kingdom|Great\s+Britain|England|Scotland|Wales|Northern\s+Ireland)(?:$|[\s,;]))/giu, ', ')
    .replace(/\.\s+(?=(?:[A-Z]{1,2}-)?\d{5}\s*(?:[-–—]\s*)?\p{Lu})/gu, ', ')
    .replace(/;(?=\s*(?:ste\.?|suite|unit|apt\.?|floor|fl\.?|room|rm\.?|bldg\.?|#)\b)/giu, '\uE001')
    .split(/[\n,;|]+/u)
    .map((s) => s.replace(/\uE001/gu, ';').replace(/\s+/gu, ' ').trim())
    .filter((s) => Boolean(s) && s !== '.' && !/^\+\d{1,3}$/u.test(s));
  if (segments.length === 0) return undefined;

  // Step 1: Detect country & unambiguous national postcodes
  let country = explicitCountryCode(options.explicitCountry);
  let ukPostcode: string | undefined;
  const ukMatch = UK_FULL_POSTCODE_RE.exec(raw);
  if (ukMatch) {
    const compact = ukMatch[1]!.toUpperCase().replace(/\s+/gu, '');
    const formatted = `${compact.slice(0, -3)} ${compact.slice(-3)}`;
    if (!UK_EC_WC_INVALID_RE.test(formatted)) {
      ukPostcode = formatted;
      country ??= 'GB';
    }
  }

  const ieMatch = !ukPostcode ? IE_EIRCODE_RE.exec(raw) : null;
  const iePostcode = ieMatch && /\d/u.test(ieMatch[2]!)
    ? `${ieMatch[1]!.toUpperCase()} ${ieMatch[2]!.toUpperCase()}`
    : undefined;
  if (iePostcode) country ??= 'IE';
  if (!country) {
    const ieParts = segments.flatMap((s) => (s.includes(' - ') ? s.split(/\s+-\s+/u) : [s]));
    const ieContext =
      options.phoneCountryHint === 'IE' || options.catalogSingleCountry === 'IE' || options.pageTldCountryHint === 'IE';
    const lastIePart = (ieParts[ieParts.length - 1] ?? '').replace(/^-\s+/u, '').trim();
    if (
      DUBLIN_DISTRICT_RE.test(lastIePart) ||
      isIeCountyToken(lastIePart, false) ||
      (ieContext && ieParts.length >= 2 && isIeCountyToken(lastIePart, true))
    ) {
      country = 'IE';
    }
  }

  const caMatch = !ukPostcode && !iePostcode ? CA_POSTCODE_RE.exec(raw) : null;
  const caPostcode = caMatch ? `${caMatch[1]!.toUpperCase()} ${caMatch[2]!.toUpperCase()}` : undefined;
  if (caPostcode) country ??= 'CA';

  const brMatch = !ukPostcode ? BR_POSTCODE_RE.exec(raw) : null;
  const brPostcode = brMatch ? `${brMatch[1]!}${brMatch[2]!}-${brMatch[3]!.trim()}` : undefined;
  if (brPostcode) country ??= 'BR';

  // Japanese address detection (〒 mark / 47 official prefectures / Kana + valid JP postcode or JP administrative suffix)
  const jpContext =
    country === 'JP' ||
    options.pageTldCountryHint === 'JP' ||
    options.catalogSingleCountry === 'JP' ||
    options.phoneCountryHint === 'JP' ||
    Boolean(options.pageLangHint?.toLowerCase().startsWith('ja'));
  const hasJpMarkedPostcode = JP_MARKED_POSTCODE_RE.test(raw);
  const hasJpUnmarkedPostcode = JP_UNMARKED_POSTCODE_RE.test(raw);
  const hasJpKana = JP_KANA_RE.test(raw);
  const hasJpPrefecture = segments.some((s) =>
    JP_PREFECTURE_RE.test(
      s.replace(JP_ADDR_LABEL_PREFIX_RE, '').replace(/^〒[ \t]?\d{3}[-－ー−]?\d{4}\s*/u, '').trim(),
    ),
  );
  const hasJpPostcode = hasJpMarkedPostcode || (hasJpUnmarkedPostcode && (hasJpPrefecture || hasJpKana || jpContext));
  if (!country && (hasJpPrefecture || hasJpMarkedPostcode || (jpContext && hasJpKana && (hasJpUnmarkedPostcode || /[都道府県市区町村]/u.test(raw))))) {
    country = 'JP';
  }

  // Trailing explicit country name in segments (e.g. "Italy", "United Kingdom", "GB", "USA")
  if (!country && segments.length > 0) {
    const lastSeg = segments[segments.length - 1]!;
    const directTail = explicitCountryCode(lastSeg);
    const tailUpper = lastSeg.toUpperCase();
    const isAmbiguousTwoLetterState = lastSeg.length === 2 && AMBIGUOUS_STATE_ABBR_SET.has(tailUpper);
    const isGeorgiaAmbiguous = lastSeg.toLowerCase() === 'georgia';
    const hasTailCountryCorroboration = (cc: string): boolean => {
      if (options.phoneCountryHint === cc || options.catalogSingleCountry === cc || options.pageTldCountryHint === cc) {
        return true;
      }
      if (DIGIT5_POSTCODE_COUNTRIES.has(cc)) {
        return segments.slice(0, -1).some((s) => /(?:^|\s)(?:[A-Z]{1,2}-)?\d{5}(?:\s+\p{L}|$)/u.test(s));
      }
      if (['IN', 'CN', 'SG', 'RU'].includes(cc)) {
        return segments.slice(0, -1).some((s) => /\b\d{6}\b/u.test(s));
      }
      if (DIGIT4_POSTCODE_COUNTRIES.has(cc) || cc === 'GE') {
        return segments.slice(0, -1).some((s) => /(?:^|\s)(?:[A-Z]{1,2}-)?\d{4}(?:\s+\p{L}|$)/u.test(s));
      }
      if (cc === 'NL') return Boolean(matchDutchPostcode(raw));
      if (cc === 'CA') return Boolean(caPostcode);
      if (cc === 'BR') return Boolean(brPostcode);
      if (cc === 'GB') return Boolean(ukPostcode);
      if (cc === 'IE') return Boolean(iePostcode);
      return false;
    };
    if (
      directTail &&
      !isGeorgiaAmbiguous &&
      (lastSeg.length > 2 ||
        (!isAmbiguousTwoLetterState &&
          ['GB', 'UK', 'US', 'FR', 'IT', 'BE', 'AT', 'CH', 'TR', 'AU', 'BR', 'IE', 'SG', 'TW'].includes(tailUpper)) ||
        (isAmbiguousTwoLetterState && hasTailCountryCorroboration(directTail)))
    ) {
      if (lastSeg.length > 2 || segments.length >= 2) {
        country = directTail;
      }
    } else if (directTail && isGeorgiaAmbiguous && hasTailCountryCorroboration('GE')) {
      country = 'GE';
    }
    if (!country) {
      const dashTail = /[-–—/]\s*([\p{L}\s]{3,24})$/u.exec(lastSeg);
      if (dashTail) country = explicitCountryCode(dashTail[1]);
    }
    if (!country) {
      const pcTailCountry = /^\d{4,5}\s+([\p{L}\s]{4,24})$/u.exec(lastSeg);
      if (pcTailCountry) country = explicitCountryCode(pcTailCountry[1]);
    }
    if (!country && /\bUSA\b/u.test(lastSeg)) country = 'US';
    if (!country && /\bIreland\b/iu.test(lastSeg)) country = 'IE';
    // Leading explicit country name (e.g. "Slovakia, 943 01 Stúrovo, Továrenská 1.")
    if (!country && segments.length >= 2 && segments[0]!.length > 2 && !/\d/u.test(segments[0]!)) {
      const leadCountry = explicitCountryCode(segments[0]);
      if (leadCountry && leadCountry !== 'GE') {
        country = leadCountry;
      }
    }
    // Single-line European address without commas ending in an explicit country name (e.g. "Horn-Straße 1 72072 Tuebingen Germany")
    if (!country) {
      const spaceTailCountry = /\s(\d{5})\s+([\p{L}\s.'’-]{2,32}?)\s+([A-Za-z]{4,24})$/u.exec(lastSeg);
      if (spaceTailCountry) {
        const cc = explicitCountryCode(spaceTailCountry[3]);
        if (cc && DIGIT5_POSTCODE_COUNTRIES.has(cc)) country = cc;
      }
    }
  }
  if (!country && /\bSingapore\b/iu.test(raw) && /\b\d{6}\b/u.test(raw)) {
    country = 'SG';
  }

  // Explicit ISO country prefix on European postal codes ("D-10115", "F-69001", "CH-8001", "A-1010", ...)
  if (!country) {
    const isoPrefix = ISO_POSTAL_PREFIX_RE.exec(raw);
    if (isoPrefix) {
      country = ISO_POSTAL_PREFIX_COUNTRY[isoPrefix[1]!];
    }
  }

  // Turkish evidence (81 provinces, Turkish street markers, or fallback province)
  if (!country) {
    const tail = segments[segments.length - 1] ?? '';
    const tailClean = tail.replace(/\b\d{5}\b/gu, '').trim();
    const slashProv = /[/\-–—]\s*([\p{L}]{3,20})\s*$/u.exec(tail);
    const spaceProv = TR_STREET_MARKER_RE.test(raw) ? /\s+([\p{L}]{3,20})\s*$/u.exec(tailClean) : null;
    if ((slashProv && lookupTurkishProvince(slashProv[1])) ||
        lookupTurkishProvince(tailClean) ||
        (spaceProv && lookupTurkishProvince(spaceProv[1])) ||
        (TR_STREET_MARKER_RE.test(raw) && (options.phoneCountryHint === 'TR' || lookupTurkishProvince(options.fallbackRegion)))) {
      country = 'TR';
    }
  }

  // Canadian province / Australian state / US state + ZIP (prioritized over UK county names like "Cleveland" and 4-digit+2-letter tokens)
  if (!country) {
    const caContext =
      options.phoneCountryHint === 'CA' || options.catalogSingleCountry === 'CA' || options.pageTldCountryHint === 'CA';
    for (const seg of segments.slice(-2)) {
      const segNoMalformedCaPc = seg.replace(/\s+[A-Z]\d[A-Z]\s*[A-Z0-9]{2,3}$/iu, '').trim();
      const lower = segNoMalformedCaPc.toLowerCase().replace(/\.+$/u, '');
      if (CA_PROVINCES.has(lower) && (lower.length > 2 || caContext)) { country = 'CA'; break; }
      const tailCaProv = /\s+([a-z]{4,25})$/iu.exec(lower);
      if (tailCaProv && CA_PROVINCES.has(tailCaProv[1]!)) { country = 'CA'; break; }
      if (AU_STATE_NAMES.has(lower)) { country = 'AU'; break; }
      const auMatch = /\b(NSW|VIC|QLD|TAS|ACT)\s+\d{4}\b/u.exec(seg);
      if (auMatch) { country = 'AU'; break; }
      const usMatch = /(?:^|[,\s])([A-Za-z]{2})\s+\d{5}(?:-\d{4})?(?:\s+USA?)?$/u.exec(seg);
      if (usMatch && US_STATES.has(usMatch[1]!.toUpperCase())) { country = 'US'; break; }
      if (matchUsFullStateZip(seg)) { country = 'US'; break; }
    }
    if (!country && segments.length >= 2) {
      const lastSeg = segments[segments.length - 1]!;
      const prevSeg = segments[segments.length - 2]!;
      if (/^\d{5}(?:-\d{4})?$/u.test(lastSeg) && (US_STATES.has(prevSeg.trim().toUpperCase()) || US_STATE_NAMES.has(prevSeg.trim().toLowerCase()))) {
        country = 'US';
      }
    }
  }

  // UK county or dirty UK postcode on UK context
  if (!country && segments.some(isUkCounty)) country = 'GB';
  if (!country && segments.length >= 2 && UK_DIRTY_POSTCODE_TAIL_RE.test(segments[segments.length - 1]!)) {
    const prev = segments[segments.length - 2]!;
    if (isUkCounty(prev) || options.phoneCountryHint === 'GB') country = 'GB';
  }

  // Brazilian address without CEP on BR page/phone context (e.g. "Rua Beira Rio, 57 - 12º andar. São Paulo, SP")
  if (!country && (options.phoneCountryHint === 'BR' || options.catalogSingleCountry === 'BR' || options.pageTldCountryHint === 'BR')) {
    const lastSeg = segments[segments.length - 1] ?? '';
    if (lookupBrState(lastSeg) || /\b(?:rua|av\.?|avenida|alameda|pra[çc]a|rodovia)\b/iu.test(raw) || /(?:[-–—/]\s*|\s+)(?:AC|AL|AP|AM|BA|CE|DF|ES|GO|MA|MT|MS|MG|PA|PB|PR|PE|PI|RJ|RN|RS|RO|RR|SC|SP|SE|TO)\.?$/u.test(lastSeg)) {
      country = 'BR';
    }
  }

  // Dutch postcode ("1234 AB Town"): require explicit Dutch evidence OR unambiguous start-of-segment non-directional NL postcode+city
  const rawNlMatch = !country || country === 'NL' ? matchDutchPostcode(raw) : null;
  const nlMatch =
    rawNlMatch &&
    (country === 'NL' ||
      hasDutchEvidence(raw, options, rawNlMatch) ||
      isNonDirectionalNlPostcodeSegment(segments, rawNlMatch))
      ? rawNlMatch
      : null;
  if (nlMatch) {
    country ??= 'NL';
  }

  // Detect structural postcode shape present in the address for compatibility-guarded inference
  const frContextHint =
    country === 'FR' ||
    options.phoneCountryHint === 'FR' ||
    options.catalogSingleCountry === 'FR' ||
    options.pageTldCountryHint === 'FR' ||
    Boolean(options.pageLangHint?.toLowerCase().startsWith('fr')) ||
    /\b(?:france|cedex)\b/iu.test(raw) ||
    /\b(?:F|FR)-(?:0[1-9]|[1-8]\d|9[0-8])\d{3}\b/u.test(raw);
  const hasNonFrPostcode = hasNonFrStrongPostcode(raw);
  const hasPoBoxDigit5 = segments.some((s) => /\b(?:p\.?\s*o\.?\s*box|box)\s+\d{5}\b/iu.test(s));
  const hasFrInlinePostcode =
    !hasNonFrPostcode &&
    !hasPoBoxDigit5 &&
    (frContextHint ? FR_STREET_MARKER_RE.test(raw) : FR_EXCLUSIVE_STREET_MARKER_RE.test(raw)) &&
    segments.some((s) => {
      const m = /(?:^|\s|[-–—]\s*)(?:(?:F|FR)-)?(?:(?:0[1-9]|[1-8]\d|9[0-8])\d{3}|(?:0[1-9]|[1-8]\d|9[0-8])\s\d{3})(?:\s+(\p{Lu}[\p{L}\s.'’()/–—-]{1,50}(?:\s+[Cc][Ee][Dd][Ee][Xx](?:\s+\d{1,2})?)?)|$)/u.exec(s);
      if (!m) return false;
      if (isFrPoBoxDigit5(s, m.index)) return false;
      if (m[1] && isNonCityUnitPhrase(m[1])) return false;
      const prefix = s.slice(0, m.index).replace(/[-–—,\s]+$/u, '').trim();
      if (prefix && !isFrInlineStreetStart(prefix)) return false;
      if (!frContextHint && !m[1] && !FR_EXCLUSIVE_STREET_MARKER_RE.test(prefix)) return false;
      return true;
    });
  const hasDigit5Postcode =
    hasFrInlinePostcode ||
    segments.some((s) => /^(?:[A-Z]{1,2}-)?\d{5}(?:\s*(?:[-–—]\s*)?\(?\p{L}|$)/u.test(s) || /\s[-–—]\s(?:[A-Z]{1,2}-)?\d{5}$/u.test(s));
  const isPoBox4Seg = (s: string) => /\b(?:p\.?\s*o\.?\s*box|box|postfach|postboks|postbus|b\.?p\.?|c\.?p\.?)\s+\d{4}\b/iu.test(s);
  const hasDigit4Postcode = !hasDigit5Postcode && segments.some((s) => !isPoBox4Seg(s) && (/^(?:[A-Z]{1,2}-)?[1-9]\d{3}\s+\p{Lu}/u.test(s) || /\b[1-9]\d{3}$/u.test(s)));
  const hasLeadingZeroDigit4Postcode = !hasDigit5Postcode && segments.some((s) => !isPoBox4Seg(s) && (/^(?:[A-Z]{1,2}-)?0\d{3}\s+\p{Lu}/u.test(s) || /\b0\d{3}$/u.test(s)));
  const hasSpaced5Postcode = !hasDigit5Postcode && SPACED_5_POSTCODE_RE.test(raw);
  const hasPlPostcode = !hasDigit5Postcode && PL_POSTCODE_RE.test(raw);
  const hasPtPostcode = !hasDigit5Postcode && PT_POSTCODE_RE.test(raw);

  // Unambiguous language-specific street marker + compatible postal code format (works even on .org/.com directories)
  if (!country) {
    if (hasDigit5Postcode) {
      const hasFrPostcodeRange =
        hasFrInlinePostcode ||
        segments.some((s) => /^(?:(?:F|FR)-)?(?:0[1-9]|[1-8]\d|9[0-8])\d{3}(?:\s*(?:[-–—]\s*)?\p{Lu}|$)/u.test(s));
      if (DE_STREET_MARKER_RE.test(raw)) country = 'DE';
      else if (hasFrPostcodeRange && !hasNonFrPostcode && !hasPoBoxDigit5 && (frContextHint ? FR_STREET_MARKER_RE.test(raw) : FR_EXCLUSIVE_STREET_MARKER_RE.test(raw))) country = 'FR';
      else if (IT_STREET_MARKER_RE.test(raw)) country = 'IT';
      else if (ES_STREET_MARKER_RE.test(raw) && options.phoneCountryHint !== 'MX' && options.pageTldCountryHint !== 'MX') country = 'ES';
      else if (FI_STREET_MARKER_RE.test(raw)) country = 'FI';
      else if (segments.some((s) => /\b\d{5}\s+[\p{L}\s.'’-]{2,40}\s+\([A-Z]{2}\)$/u.test(s))) country = 'IT';
    } else if (hasSpaced5Postcode && SE_STREET_MARKER_RE.test(raw)) {
      country = 'SE';
    } else if (hasPlPostcode && (PL_STREET_MARKER_RE.test(raw) || segments.some((s) => /^(?:PL-)?\d{2}-\d{3}\s+\p{Lu}/u.test(s)))) {
      country = 'PL';
    } else if (PL_STREET_MARKER_RE.test(raw) && (options.pageTldCountryHint === 'PL' || Boolean(options.pageLangHint?.toLowerCase().startsWith('pl')))) {
      country = 'PL';
    }
  }
  if (!country && /\(\s*(?:españa|espana|spain)\s*\)/iu.test(raw)) {
    country = 'ES';
  }
  if (!country && segments.some((s) => /^\d{4,5}\s*\([\p{L}\s.'’-]{2,32}\)$/u.test(s)) &&
      (ES_STREET_MARKER_RE.test(raw) || options.pageLangHint?.toLowerCase().startsWith('es') || options.phoneCountryHint === 'ES')) {
    country = 'ES';
  }

  const isCountryCompatibleWithPostcode = (cc: string): boolean => {
    if (hasJpPostcode) return cc === 'JP';
    if (hasSpaced5Postcode) return SPACED5_POSTCODE_COUNTRIES.has(cc);
    if (hasPlPostcode) return cc === 'PL';
    if (hasPtPostcode) return cc === 'PT';
    if (hasDigit5Postcode) return DIGIT5_POSTCODE_COUNTRIES.has(cc);
    if (hasLeadingZeroDigit4Postcode) return cc === 'NO' || cc === 'AU' || cc === 'ZA';
    if (hasDigit4Postcode) return DIGIT4_POSTCODE_COUNTRIES.has(cc);
    return true;
  };

  // Phone country hint or reviewed single-country catalog (checked against conflicting postcode formats and unambiguous European cities)
  if (
    !country &&
    options.phoneCountryHint &&
    isCountryCompatibleWithPostcode(options.phoneCountryHint) &&
    !hasConflictingEuropeanCity(segments, options.phoneCountryHint)
  ) {
    country = options.phoneCountryHint;
  }
  if (
    !country &&
    options.catalogSingleCountry &&
    isCountryCompatibleWithPostcode(options.catalogSingleCountry) &&
    !hasConflictingEuropeanCity(segments, options.catalogSingleCountry)
  ) {
    country = options.catalogSingleCountry;
  }

  // Corporate legal form + compatible postcode (e.g. GmbH + 5-digit -> DE, SAS/SARL + 5-digit -> FR, Pty Ltd + 4-digit -> AU)
  if (!country && options.companyName) {
    if (hasDigit5Postcode) {
      if (/\b(?:gmbh|mbh|ohg|ug|e\.?\s?k\.?|gmbh\s*&\s*co\.?\s*kg)\b/iu.test(options.companyName)) country = 'DE';
      else if (/\b(?:sarl|sas|sasu|eurl|s\.a\.s\.?|s\.a\.r\.l\.?)\b/iu.test(options.companyName)) country = 'FR';
      else if (/\b(?:s\.?r\.?l\.?|s\.?p\.?a\.?|s\.?n\.?c\.?)\b/iu.test(options.companyName)) country = 'IT';
      else if (/\b(?:s\.?l\.?u?\.?)\b/iu.test(options.companyName)) country = 'ES';
    } else if (hasDigit4Postcode && /\bpty\.?\s*ltd\.?\b/iu.test(options.companyName)) {
      country = 'AU';
    }
  }

  // Page ccTLD fallback ONLY when corroborated by a compatible postal code format in the address
  const hasAnyNumericPostcode =
    hasDigit5Postcode || hasDigit4Postcode || hasLeadingZeroDigit4Postcode || hasSpaced5Postcode || hasPlPostcode || hasPtPostcode;
  if (
    !country &&
    options.pageTldCountryHint &&
    hasAnyNumericPostcode &&
    isCountryCompatibleWithPostcode(options.pageTldCountryHint) &&
    !hasConflictingEuropeanCity(segments, options.pageTldCountryHint)
  ) {
    country = options.pageTldCountryHint;
  }

  // Unambiguous non-English document language fallback ONLY when corroborated by a compatible postal code format
  if (!country && options.pageLangHint && hasAnyNumericPostcode) {
    const langLower = options.pageLangHint.toLowerCase();
    let langCountry: string | undefined;
    if (langLower === 'de-at') langCountry = 'AT';
    else if (langLower === 'de-ch' || langLower === 'fr-ch' || langLower === 'it-ch') langCountry = 'CH';
    else if (langLower === 'nl-be' || langLower === 'fr-be') langCountry = 'BE';
    else if (langLower.startsWith('de')) langCountry = hasDigit5Postcode ? 'DE' : undefined;
    else if (langLower.startsWith('fr')) langCountry = hasDigit5Postcode ? 'FR' : undefined;
    else if (langLower.startsWith('it')) langCountry = hasDigit5Postcode ? 'IT' : undefined;
    else if ((langLower === 'es' || langLower === 'es-es') && options.phoneCountryHint !== 'MX' && options.pageTldCountryHint !== 'MX') {
      langCountry = hasDigit5Postcode ? 'ES' : undefined;
    }
    else if (langLower.startsWith('tr')) langCountry = hasDigit5Postcode ? 'TR' : undefined;
    else if (langLower.startsWith('pl')) langCountry = hasPlPostcode ? 'PL' : undefined;
    else if (langLower === 'pt-pt') langCountry = hasPtPostcode ? 'PT' : undefined;
    else if (langLower.startsWith('sv')) langCountry = hasSpaced5Postcode || hasDigit5Postcode ? 'SE' : undefined;
    else if (langLower.startsWith('fi')) langCountry = hasDigit5Postcode ? 'FI' : undefined;
    else if (langLower.startsWith('da')) langCountry = hasDigit4Postcode ? 'DK' : undefined;
    else if (langLower.startsWith('nb') || langLower.startsWith('nn') || langLower === 'no') langCountry = (hasDigit4Postcode || hasLeadingZeroDigit4Postcode) ? 'NO' : undefined;
    else if (langLower.startsWith('cs')) langCountry = hasSpaced5Postcode ? 'CZ' : undefined;
    else if (langLower.startsWith('sk')) langCountry = hasSpaced5Postcode ? 'SK' : undefined;
    else if (langLower.startsWith('hu')) langCountry = hasDigit4Postcode ? 'HU' : undefined;
    else if (langLower.startsWith('sl')) langCountry = hasDigit4Postcode ? 'SI' : undefined;
    else if (langLower.startsWith('ja')) langCountry = hasJpPostcode ? 'JP' : undefined;
    if (langCountry && isCountryCompatibleWithPostcode(langCountry) && !hasConflictingEuropeanCity(segments, langCountry)) {
      country = langCountry;
    }
  }

  // Dispatch to specialized TR, GB, and JP parsers
  if (country === 'TR') {
    return parseTurkishAddress(raw, segments, options);
  }
  if (country === 'GB') {
    return parseUkAddress(raw, segments, ukPostcode, options);
  }
  if (country === 'JP') {
    return parseJapaneseAddress(raw, segments, options);
  }

  // Generic international parser (IE, NL, IT, DE, AT, CH, BE, FR, ES, US, CA, AU, BR, SG, TW, ...)
  const work = [...segments];
  let postalCode: string | undefined = iePostcode ?? caPostcode ?? brPostcode;
  let city: string | undefined;
  let region: string | undefined;

  // Strip leading or trailing standalone country name ("Italy", "Slovakia", "Germany", ...)
  if (work.length > 1 && explicitCountryCode(work[0]) === country && !/\d/u.test(work[0]!)) {
    work.shift();
  }
  if (work.length > 0) {
    const last = work[work.length - 1]!;
    if (explicitCountryCode(last) === country && !/\d/u.test(last)) {
      work.pop();
    } else {
      const dashCountry = /^(.*?)\s*[-–—]\s*([\p{L}\s]{3,24})$/u.exec(last);
      if (dashCountry && explicitCountryCode(dashCountry[2]) === country) {
        work[work.length - 1] = dashCountry[1]!.trim();
      }
    }
  }

  if (country === 'IE') {
    if (work.some((s) => s.includes(' - ') || /^-\s+/u.test(s))) {
      const expanded = work.flatMap((s) =>
        s
          .replace(/^-\s+/u, '')
          .split(/\s+-\s+/u)
          .map((p) => p.replace(/^-\s+/u, '').trim())
          .filter(Boolean),
      );
      work.splice(0, work.length, ...expanded);
    }
    if (postalCode) {
      const pcRe = new RegExp(postalCode.replace(/\s+/gu, '\\s*'), 'iu');
      for (let i = work.length - 1; i >= 0; i -= 1) {
        if (pcRe.test(work[i]!)) {
          work[i] = work[i]!.replace(pcRe, '').replace(/\bIreland\b/iu, '').trim();
          if (!work[i]) work.splice(i, 1);
        }
      }
    }
    if (work.length > 0 && explicitCountryCode(work[work.length - 1]) === 'IE') {
      work.pop();
    }
    const hasBareIeCountyWithPrevCity =
      work.length >= 2 &&
      isIeCountyToken(work[work.length - 1]!, true) &&
      !/\d/u.test(work[work.length - 2]!) &&
      !UK_STREET_OR_ESTATE_RE.test(work[work.length - 2]!);
    if (work.length > 0 && DUBLIN_DISTRICT_RE.test(work[work.length - 1]!)) {
      // Dublin postal district (e.g. "Dublin 12", "Dublin 24"): city is "Dublin", no Eircode, preceding suburb stays in street.
      city = 'Dublin';
      work.pop();
    } else if (work.length > 0 && (isIeCountyToken(work[work.length - 1]!, false) || hasBareIeCountyWithPrevCity)) {
      region = work.pop()!;
      if (work.length > 0 && DUBLIN_DISTRICT_RE.test(work[work.length - 1]!)) {
        city = 'Dublin';
        work.pop();
      } else if (work.length > 0 && !UK_STREET_OR_ESTATE_RE.test(work[work.length - 1]!)) {
        city = work.pop()!;
      }
    } else if (work.length > 0 && !UK_STREET_OR_ESTATE_RE.test(work[work.length - 1]!)) {
      city = work.pop()!;
    }
  } else if (country === 'NL' && nlMatch) {
    postalCode = `${nlMatch[1]!} ${nlMatch[2]!.toUpperCase()}`;
    const pcRe = new RegExp(`(?:\\bNL-)?${nlMatch[1]!}\\s*${nlMatch[2]!}`, 'iu');
    for (let i = work.length - 1; i >= 0; i -= 1) {
      if (pcRe.test(work[i]!)) {
        const after = work[i]!.replace(pcRe, '').trim();
        if (after && /\p{L}/u.test(after) && !city) {
          city = after;
          work.splice(i, 1);
        } else {
          work.splice(i, 1);
          if (!city && i < work.length && !/\d/u.test(work[i]!)) {
            city = work.splice(i, 1)[0]!;
          }
        }
        break;
      }
    }
    if (city) {
      const nlProv = /^([\p{L}][\p{L}\s.'’-]{1,45}?)\s+(DR|FL|FR|GE|GLD|GR|LI|NB|NH|OV|UT|ZE|ZH)$/u.exec(city);
      if (nlProv && NL_PROVINCE_ABBR.has(nlProv[2]!)) {
        city = nlProv[1]!.trim();
        region ??= nlProv[2]!;
      }
    }
  } else if (country === 'US') {
    // Handle US state + 5/9-digit ZIP segments (including full state names and single-line "<Street> <City> <ST> <ZIP> USA")
    for (let i = work.length - 1; i >= 0; i -= 1) {
      const segNoUsa = work[i]!.replace(/\s+USA$/iu, '').trim();
      const m = /^(?:USA\s+)?([A-Z]{2})?\s*(\d{5}(?:-\d{4})?)$/iu.exec(segNoUsa);
      if (m) {
        if (m[1] && US_STATES.has(m[1].toUpperCase())) region = m[1].toUpperCase();
        postalCode = m[2]!;
        work.splice(i, 1);
        break;
      }
      const inlineStreetCityStateZip = /^(.*\b(?:St|Street|Rd|Road|Ave|Avenue|Blvd|Boulevard|Dr|Drive|Ln|Lane|Way|Ct|Court|Pl|Place|Pkwy|Parkway|Hwy|Highway)\.?)\s+([\p{L}\s.'-]{1,60}?)\s+([A-Z]{2})\s+(\d{5}(?:-\d{4})?)$/iu.exec(segNoUsa);
      if (inlineStreetCityStateZip && US_STATES.has(inlineStreetCityStateZip[3]!.toUpperCase())) {
        work[i] = inlineStreetCityStateZip[1]!.trim();
        city = inlineStreetCityStateZip[2]!.trim();
        region = inlineStreetCityStateZip[3]!.toUpperCase();
        postalCode = inlineStreetCityStateZip[4]!;
        break;
      }
      const cs = /^([\p{L}\s.'-]{1,60}?)\s+([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/u.exec(segNoUsa);
      if (cs && US_STATES.has(cs[2]!.toUpperCase())) {
        city = cs[1]!.trim();
        region = cs[2]!;
        postalCode = cs[3]!;
        work.splice(i, 1);
        break;
      }
      const fullState = matchUsFullStateZip(segNoUsa);
      if (fullState) {
        if (fullState.city) city = fullState.city;
        region = fullState.region;
        postalCode = fullState.postalCode;
        work.splice(i, 1);
        break;
      }
    }
    if (work.length > 0 && !/\d/u.test(work[work.length - 1]!)) {
      const cand = work[work.length - 1]!;
      const candUpper = cand.toUpperCase();
      const candLower = cand.toLowerCase();
      if (US_STATES.has(candUpper)) {
        if (!city || region === candUpper) {
          region ??= candUpper;
          work.pop();
        }
      } else if (US_STATE_NAMES.has(candLower)) {
        const mappedAbbr = US_STATE_NAMES.get(candLower);
        if (!city || region === mappedAbbr || region?.toLowerCase() === candLower) {
          region ??= cand;
          work.pop();
        }
      }
      if (!city && work.length > 0 && !/\d/u.test(work[work.length - 1]!)) city = work.pop()!;
    }
  } else if (country === 'CA') {
    if (postalCode) {
      const pcRe = new RegExp(`${postalCode.replace(/\s+/gu, '\\s*')}(?:\\s+"[^"]{2,60}")?`, 'iu');
      for (let i = work.length - 1; i >= 0; i -= 1) {
        if (pcRe.test(work[i]!)) {
          work[i] = work[i]!.replace(pcRe, '').trim();
          if (!work[i]) work.splice(i, 1);
        }
      }
    } else if (work.length > 0) {
      // Malformed/truncated Canadian postal code token (e.g. "R8N 2B" or "R8N ON3" or "R0A 1SO"): drop token, emit postalCode=undefined.
      const strippedMalformed = work[work.length - 1]!
        .replace(/(?:^|\s+)[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTVWXYZ]\s*[A-Z0-9]{2,3}$/iu, '')
        .trim();
      if (strippedMalformed !== work[work.length - 1]!) {
        if (strippedMalformed) work[work.length - 1] = strippedMalformed;
        else work.pop();
      }
    }
    if (work.length > 0) {
      const lastClean = work[work.length - 1]!.replace(/\.+$/u, '').trim();
      if (CA_PROVINCES.has(lastClean.toLowerCase())) {
        region = lastClean;
        work.pop();
      } else {
        // Inline "<City/Street> <Province>" without comma (e.g. "Wabowden Manitoba", "BOX 69 HALBSTADT MB")
        const words = lastClean.split(/\s+/u);
        for (let len = Math.min(3, words.length - 1); len >= 1; len -= 1) {
          const provCand = words.slice(words.length - len).join(' ');
          const folded = provCand.toLowerCase();
          if (!CA_PROVINCES.has(folded)) continue;
          if (len === 1 && provCand.length === 2 && provCand !== provCand.toUpperCase() && !postalCode) continue;
          region = provCand;
          work[work.length - 1] = words.slice(0, words.length - len).join(' ').trim();
          if (!work[work.length - 1]) work.pop();
          break;
        }
      }
    }
    if (work.length > 0) {
      const tail = work[work.length - 1]!;
      const inlineCa = splitCaInlineStreetCity(tail);
      if (inlineCa) {
        work[work.length - 1] = inlineCa.streetPart;
        city = inlineCa.cityPart;
      } else if (!/\d/u.test(tail)) {
        city = work.pop()!;
      }
    }
  } else if (country === 'AU') {
    if (work.length > 0) {
      const auTail = /^(?:([\p{L}\s.'-]{1,60}?)\s+)?(NSW|VIC|QLD|SA|WA|TAS|ACT|NT)(?:\s+(\d{4}))?$/u.exec(work[work.length - 1]!);
      if (auTail) {
        if (auTail[1]) city = auTail[1].trim();
        region = auTail[2]!;
        if (auTail[3]) postalCode = auTail[3];
        work.pop();
      } else if (AU_STATE_NAMES.has(work[work.length - 1]!.toLowerCase())) {
        region = work.pop()!;
      }
    }
    if (!city && work.length > 0 && !/\d/u.test(work[work.length - 1]!)) city = work.pop()!;
  } else if (country === 'BR') {
    // Strip trailing parenthetical office notes & Brasil token
    if (work.length > 0) {
      work[work.length - 1] = work[work.length - 1]!
        .replace(/\s*\([^)]{2,60}\)\s*$/u, '')
        .replace(/(?:\s*[-–—]\s*|\s+)brasil\.?$/iu, '')
        .trim();
      if (!work[work.length - 1]) work.pop();
    }
    if (postalCode) {
      const pcParts = postalCode.split('-');
      const d5 = pcParts[0]!;
      const pcRe = new RegExp(`(?:[.,;\\s–—-]*\\bCEP\\s*[:.\\-–—]?\\s*)?${d5.slice(0, 2)}\\.?${d5.slice(2)}\\s*-\\s*${pcParts[1]!}(?:[.,;\\s–—-]*)`, 'iu');
      for (let i = work.length - 1; i >= 0; i -= 1) {
        if (pcRe.test(work[i]!)) {
          const cleanedSeg = work[i]!.replace(pcRe, ' ').replace(/\s*[-–—.,;:\s]+$/u, '').trim();
          if (cleanedSeg) work[i] = cleanedSeg;
          else work.splice(i, 1);
        }
      }
    }
    if (work.length > 0) {
      // Also strip any dangling trailing "CEP:" left when CEP was in the next segment
      work[work.length - 1] = work[work.length - 1]!.replace(/(?:[.,;\s–—-]*\bCEP\s*[:.\-–—]?)\s*$/iu, '').trim();
      if (!work[work.length - 1]) work.pop();
    }
    if (work.length > 0) {
      const tail = work[work.length - 1]!.replace(/[.,;:\s]+$/u, '').trim();
      const tailState = lookupBrState(tail);
      if (tailState) {
        region = tailState;
        work.pop();
        if (work.length > 0) {
          const splitCity = splitBrCityFromTail(work[work.length - 1]!);
          if (splitCity.city) {
            city = splitCity.city;
            if (splitCity.rest) work[work.length - 1] = splitCity.rest;
            else work.pop();
          }
        }
      } else {
        // Tail may contain "<Street/Bairro>. <City> [-–—/ .] <UF>" or "<City> [-–—/ ] <UF>"
        const ufTail = /([A-Z]{2})\.?$/u.exec(tail);
        if (ufTail && ufTail.index > 0 && /[\s.\-–—/]/u.test(tail[ufTail.index - 1]!) && BR_STATES.has(ufTail[1]!)) {
          region = ufTail[1]!;
          const beforeUf = tail.slice(0, ufTail.index).replace(/[.,;:\s\-–—/]+$/u, '').trim();
          const splitCity = splitBrCityFromTail(beforeUf);
          if (splitCity.city) {
            city = splitCity.city;
            if (splitCity.rest) work[work.length - 1] = splitCity.rest;
            else work.pop();
          } else if (beforeUf) {
            work[work.length - 1] = beforeUf;
          } else {
            work.pop();
          }
        } else {
          // No UF: check if tail ends with ". <City>" or is standalone "<City>" (e.g. "Belo Horizonte." or "São Paulo")
          const splitCity = splitBrCityFromTail(tail);
          if (splitCity.city) {
            city = splitCity.city;
            if (splitCity.rest) work[work.length - 1] = splitCity.rest;
            else work.pop();
          }
        }
      }
    }
  } else if (country === 'SG') {
    for (let i = work.length - 1; i >= 0; i -= 1) {
      const m = /^(?:Singapore\s*,?\s*)?(\d{6})$/iu.exec(work[i]!);
      if (m) {
        postalCode = m[1]!;
        city = 'Singapore';
        work.splice(i, 1);
        break;
      }
    }
    while (work.length > 0 && /^Singapore$/iu.test(work[work.length - 1]!)) work.pop();
    city ??= 'Singapore';
  } else if (country === 'CN') {
    for (let i = work.length - 1; i >= 0; i -= 1) {
      const m = /^(\d{6})(?:\s+([\p{L}][\p{L}\s.'’-]{1,50}))?$/u.exec(work[i]!);
      if (m) {
        postalCode = m[1]!;
        if (m[2]) city = m[2].trim();
        work.splice(i, 1);
        break;
      }
      const tailPc = /^(.*?)\s+(\d{6})$/u.exec(work[i]!);
      if (tailPc && tailPc[1]!.trim()) {
        postalCode = tailPc[2]!;
        work[i] = tailPc[1]!.trim();
        break;
      }
    }
    if (!city && work.length > 0 && !/\d/u.test(work[work.length - 1]!)) {
      city = work.pop()!;
    }
  } else {
    // Continental Europe (DE, IT, FR, ES, BE, AT, CH, LI, PL, PT, SE, CZ, SK, HU, FI, ...) & TW / NZ
    const isFourDigitCountry = country !== undefined && ['BE', 'AT', 'CH', 'LI', 'DK', 'NO', 'LU', 'HU', 'SI', 'NZ'].includes(country);
    const plMatch = country === 'PL' ? PL_POSTCODE_RE.exec(raw) : null;
    const ptMatch = country === 'PT' ? PT_POSTCODE_RE.exec(raw) : null;
    const spaced5Match = country !== undefined && SPACED5_POSTCODE_COUNTRIES.has(country) ? SPACED_5_POSTCODE_RE.exec(raw) : null;
    if (plMatch) postalCode = plMatch[1];
    if (ptMatch) postalCode = ptMatch[1];
    if (spaced5Match) postalCode = spaced5Match[1];

    // Drop standalone German Ortsteil ("OT <Name>" / "Ortsteil <Name>") locality segments so neither city nor street absorbs them
    if ((country === 'DE' || !country) && work.length > 1) {
      for (let i = work.length - 1; i >= 0; i -= 1) {
        if (STANDALONE_GERMAN_OT_SEGMENT_RE.test(work[i]!) && work.length > 1) {
          work.splice(i, 1);
        }
      }
    }

    // Scan segments from back to front for postcode + city
    for (let i = work.length - 1; i >= 0; i -= 1) {
      const seg = work[i]!;
      if (country === 'PL') {
        const plSeg = /^(?:PL-)?(\d{2}-\d{3})(?:\s+([\p{L}][\p{L}\s.'’()-]{0,60}))?$/u.exec(seg);
        if (plSeg) {
          postalCode = plSeg[1]!;
          if (plSeg[2]) city = plSeg[2].trim();
          work.splice(i, 1);
          break;
        }
        const plCityFirst = /^([\p{L}][\p{L}\s.'’-]{1,60}?)\s+(?:PL-)?(\d{2}-\d{3})$/u.exec(seg);
        if (plCityFirst && !/\d/u.test(plCityFirst[1]!)) {
          city = plCityFirst[1]!.trim();
          postalCode = plCityFirst[2]!;
          work.splice(i, 1);
          break;
        }
      } else if (country === 'PT') {
        const ptSeg = /^(?:PT-)?(\d{4}-\d{3})(?:\s+([\p{L}][\p{L}\s.'’()/-]{0,60}))?$/u.exec(seg);
        if (ptSeg) {
          postalCode = ptSeg[1]!;
          if (ptSeg[2]) {
            city = ptSeg[2].replace(/\s*\/\s*portugal\s*$/iu, '').trim();
          }
          work.splice(i, 1);
          break;
        }
        const ptMid = /^(.*?)[\s,]+(?:PT-)?(\d{4}-\d{3})(?:\s+([\p{L}][\p{L}\s.'’()/-]{0,60}))?$/u.exec(seg);
        if (ptMid && ptMid[1]!.trim()) {
          work[i] = ptMid[1]!.replace(/[,;\s-]+$/u, '').trim();
          postalCode = ptMid[2]!;
          if (ptMid[3]) city = ptMid[3].replace(/\s*\/\s*portugal\s*$/iu, '').trim();
          break;
        }
      } else if (country !== undefined && SPACED5_POSTCODE_COUNTRIES.has(country)) {
        const spSeg = /^(?:(?:SE|S|CZ|SK|GR)-)?(\d{3}\s\d{2})(?:\s+([\p{L}][\p{L}\s.'’()–—-]{0,60}(?:\s+\d{1,2})?))?$/u.exec(seg);
        if (spSeg) {
          postalCode = spSeg[1]!;
          if (spSeg[2]) city = spSeg[2].trim();
          work.splice(i, 1);
          break;
        }
      }
      // "<Street> - <5-digit postcode>" or French mid-line / spaced 5-digit postcode
      if (!isFourDigitCountry) {
        if (country === 'FR') {
          const frSpaced = /^(?:(?:F|FR)-)?((?:0[1-9]|[1-8]\d|9[0-8]))\s(\d{3})(?:\s+([\p{L}][\p{L}\s.'’()/–—-]{0,80}(?:\s+cedex(?:\s+\d{1,2})?)?))?$/iu.exec(seg);
          if (frSpaced) {
            postalCode = `${frSpaced[1]!}${frSpaced[2]!}`;
            if (frSpaced[3]) city = frSpaced[3].trim();
            work.splice(i, 1);
            break;
          }
          const frMidPc = /(?:^|\s|[-–—])(?:(?:F|FR)-)?((?:0[1-9]|[1-8]\d|9[0-8])\d{3})(?=$|\s)/u.exec(seg);
          if (frMidPc && frMidPc.index > 0 && !isFrPoBoxDigit5(seg, frMidPc.index)) {
            const leftPart = seg.slice(0, frMidPc.index).replace(/[-–—\s]+$/u, '').trim();
            const rightPart = seg.slice(frMidPc.index + frMidPc[0]!.length).trim();
            const rightValid =
              !rightPart ||
              (/^[\p{Lu}][\p{L}\s.'’()/–—-]{0,80}(?:\s+[Cc][Ee][Dd][Ee][Xx](?:\s+\d{1,2})?)?$/u.test(rightPart) &&
                !isNonCityUnitPhrase(rightPart));
            if (leftPart && rightValid && isFrInlineStreetStart(leftPart)) {
              work[i] = leftPart;
              postalCode = frMidPc[1]!;
              if (rightPart) city = rightPart;
              break;
            }
          }
        }
        const streetDashPc = /^(.+?)\s+[-–—]\s+(?:[A-Z]{1,2}-)?(\d{5})$/u.exec(seg);
        if (streetDashPc) {
          postalCode = streetDashPc[2]!;
          work[i] = streetDashPc[1]!.trim();
          break;
        }
        // Single-line "<Street> <5-digit PC> <City> <Country>" (e.g. "Horn-Straße 1 72072 Tuebingen Germany")
        const inlineEuTail = /^(.+?)\s+(\d{5})\s+([\p{L}\s.'’-]{2,32}?)\s+([A-Za-z]{4,24})$/u.exec(seg);
        if (inlineEuTail && explicitCountryCode(inlineEuTail[4]) === country) {
          work[i] = inlineEuTail[1]!.trim();
          postalCode = inlineEuTail[2]!;
          city = inlineEuTail[3]!.trim();
          break;
        }
        if (country === 'ES') {
          const esPcParenProv = /^(\d{5})\s*\(([\p{L}\s.'’-]{2,32})\)$/u.exec(seg);
          const prevIsCitySeg =
            i > 0 &&
            !/\d/u.test(work[i - 1]!) &&
            !ES_STREET_MARKER_RE.test(work[i - 1]!) &&
            !BUILDING_OR_PARK_CLAUSE_RE.test(work[i - 1]!);
          if (esPcParenProv && prevIsCitySeg && !explicitCountryCode(esPcParenProv[2])) {
            postalCode = esPcParenProv[1]!;
            region ??= esPcParenProv[2]!.trim();
            work.splice(i, 1);
            break;
          }
          // Malformed 4-digit Spanish postcode with parenthetical province (e.g. "3300 (Alicante)"): keep province, drop invalid postcode.
          const esDirty4Paren = /^\d{4}\s*\(([\p{L}\s.'’-]{2,32})\)$/u.exec(seg);
          if (esDirty4Paren && prevIsCitySeg && !explicitCountryCode(esDirty4Paren[1])) {
            region ??= esDirty4Paren[1]!.trim();
            work.splice(i, 1);
            break;
          }
        }
        const pcCity5 = /^(?:[A-Z]{1,3}-)?(\d{5})(?:\s*(?:[-–—]\s+|\s+)([\p{L}][\p{L}\s.'’()/–—-]{0,80}(?:\s*[-–—]\s*cedex(?:\s+\d{1,2})?|\s+cedex(?:\s+\d{1,2})?)?))?$/iu.exec(seg);
        const pc5After = pcCity5?.[2] ?? '';
        const looksLikeLeadingHouseStreet =
          i === 0 &&
          (UK_STREET_OR_ESTATE_RE.test(pc5After) ||
            (!country && /^(?:[NSEW]|NE|NW|SE|SW)\s+\p{Lu}/u.test(pc5After)));
        if (pcCity5 && !looksLikeLeadingHouseStreet) {
          postalCode = pcCity5[1]!;
          if (pcCity5[2]) {
            const afterTrim = pcCity5[2].trim();
            const afterCountry = explicitCountryCode(afterTrim);
            if (!afterCountry || CITY_STATE_COUNTRIES.has(afterCountry)) {
              city = afterTrim;
            }
          }
          work.splice(i, 1);
          break;
        }
      } else {
        const pcCity4 = /^(?:[A-Z]{1,2}-)?(\d{4})(?:\s+([\p{L}][\p{L}\s.'’()/–—-]{0,80}))?$/u.exec(seg);
        const huLeadOk = country === 'HU' && i === 0 && Boolean(pcCity4?.[2]) && !/(?<![\p{L}])(?:u\.|út|utca|tér|körút|krt\.|köz)(?![\p{L}])/iu.test(pcCity4?.[2] ?? '');
        if (pcCity4 && (i > 0 || work.length === 1 || huLeadOk || (options.fallbackPostalCode && pcCity4[1] === options.fallbackPostalCode.trim()))) {
          postalCode = pcCity4[1]!;
          if (pcCity4[2]) {
            const afterTrim = pcCity4[2].trim();
            const afterCountry = explicitCountryCode(afterTrim);
            if (!afterCountry || CITY_STATE_COUNTRIES.has(afterCountry)) {
              city = afterTrim;
            }
          }
          work.splice(i, 1);
          break;
        }
        const cityPc4 = /^([\p{L}][\p{L}\s.'’-]{0,80}?)\s+(\d{4})$/u.exec(seg);
        if (cityPc4) {
          city = cityPc4[1]!.trim();
          postalCode = cityPc4[2]!;
          work.splice(i, 1);
          break;
        }
      }
    }

    // French CEDEX suffix does not belong in structured city (Rule #4)
    if (country === 'FR' && city) {
      city = city.replace(/(?:\s*[-–—]\s*|\s+)cedex(?:\s+\d{1,2})?$/iu, '').trim() || city;
    }
    // Spanish city locality cleanups: strip trailing "(España)"/"España", split "(Provincia)" or " – Provincia"
    if (country === 'ES' && city) {
      city = city
        .replace(/\s*\(\s*(?:españa|espana|spain)\s*\)\s*$/iu, '')
        .replace(/\s*\(\s*\)\s*/gu, ' ')
        .replace(/(?:\s+|\.\s*)(?:españa|espana|spain)\.?$/iu, '')
        .trim();
      const esParen = /^([\p{L}][\p{L}\s.'’-]{1,50}?)\s*\(([\p{L}\s.'’-]{2,32})\)\s*$/u.exec(city);
      if (esParen && !explicitCountryCode(esParen[2])) {
        city = esParen[1]!.trim();
        region ??= esParen[2]!.trim();
      } else {
        const esDash = /^([\p{L}][\p{L}\s.'’-]{1,50}?)\s+[–—-]\s+([\p{L}\s.'’-]{2,32})$/u.exec(city);
        if (esDash && !explicitCountryCode(esDash[2])) {
          city = esDash[1]!.trim();
          region ??= esDash[2]!.trim();
        }
      }
    }
    // Italian parenthetical province in city ("San Paolo d'Argon (Bergamo)" -> city="San Paolo d'Argon", region="Bergamo")
    if (country === 'IT' && city) {
      const itParen = /^([\p{L}][\p{L}\s.'’-]{1,50}?)\s*\(([\p{L}\s.'’-]{2,32})\)\s*$/u.exec(city);
      if (itParen && !explicitCountryCode(itParen[2])) {
        city = itParen[1]!.trim();
        region ??= itParen[2]!.trim();
      }
    }
    // Liechtenstein / Luxembourg locality cleanups ("Schaan/Liechtenstein" -> "Schaan", "ROOST (BISSEN)" -> "ROOST", "Differdange / Niederkorn" -> "Differdange")
    if ((country === 'LI' || country === 'LU') && city) {
      city = city
        .replace(/\s*\/\s*(?:liechtenstein|luxembourg|luxemburg)\s*$/iu, '')
        .replace(/\s*\([^)]{2,32}\)\s*$/u, '')
        .replace(/\s+\/\s+[\p{L}\s.'’-]{2,32}$/u, '')
        .trim() || city;
    }
    // Normalize 5-digit Swedish postal code ("82434" -> "824 34") per PostNord standard.
    if (country === 'SE' && postalCode && /^\d{5}$/u.test(postalCode)) {
      postalCode = `${postalCode.slice(0, 3)} ${postalCode.slice(3)}`;
    }
    // Swiss 2-letter canton abbreviation trailing city (e.g. "9500 Wil SG" -> city="Wil", region="SG")
    if (country === 'CH' && city) {
      const chCanton = /^([\p{L}][\p{L}\s.'’-]{1,45}?)\s+([A-Z]{2})$/u.exec(city);
      if (chCanton && CH_CANTONS.has(chCanton[2]!)) {
        city = chCanton[1]!.trim();
        region ??= chCanton[2]!;
      }
    }
    // Czech municipal district suffixes ("Praha 6" -> "Praha", "Ostrava – Poruba" -> "Ostrava", "Příbram VIII" -> "Příbram", "Brno-Komárov" -> "Brno")
    if (country === 'CZ' && city) {
      city = city
        .replace(/\s+(?:\d{1,2}|[IVX]{1,4})$/u, '')
        .replace(/\s+[-–—]\s+\p{Lu}[\p{L}\s.'’-]{1,35}$/u, '')
        .replace(/^(Praha|Brno|Ostrava|Plze[ňn]|Liberec|Olomouc|Ústí\s+nad\s+Labem|Hradec\s+Králové|Pardubice|Zlín|Opava|Karviná)[–—-]\p{Lu}[\p{L}\s.'’-]{1,35}$/u, '$1')
        .trim() || city;
    }
    // Polish trailing voivodeship in city or work tail ("Katowice ŚLĄSKIE" -> city="Katowice", region="ŚLĄSKIE")
    if (country === 'PL') {
      if (city) {
        const plTail = /^([\p{L}][\p{L}\s.'’-]{1,45}?)\s+([\p{L}-]{5,24})$/u.exec(city);
        if (plTail && PL_VOIVODESHIPS.has(foldTurkish(plTail[2]!))) {
          city = plTail[1]!.trim();
          region ??= plTail[2]!.trim();
        }
      }
      if (!region && work.length > 0 && PL_VOIVODESHIPS.has(foldTurkish(work[work.length - 1]!))) {
        region = work.pop()!;
      }
    }
    // Nordic unlabeled "<Street or PO Box> / <City or Country>" (e.g. "PL 182 / Helsinki", "Kallionopontie 1 / Hyvinkää", "Niittytaival 13 / Espoo", "Armaturgatan / Värnamo, SE")
    if (!postalCode && !city && work.length >= 1 && work.length <= 2 && work[0]!.includes('/')) {
      const slashParts = work[0]!.split(/\s*\/\s*/u).map((p) => p.trim()).filter(Boolean);
      if (slashParts.length === 2 && !/\d/u.test(slashParts[1]!) && !NORDIC_NON_CITY_ROLE_RE.test(slashParts[1]!)) {
        const [leftPart, rightPart] = slashParts;
        const isNordicContext = Boolean(options.pageTldCountryHint && ['FI', 'SE', 'NO', 'DK'].includes(options.pageTldCountryHint));
        const leftHasDigit = /\d/u.test(leftPart!);
        const isNordicStreet =
          leftHasDigit &&
          (/^(?:PL|PB|Box|Postboks)\s+\d{1,6}\b/iu.test(leftPart!) ||
            FI_STREET_MARKER_RE.test(leftPart!) ||
            SE_STREET_MARKER_RE.test(leftPart!) ||
            /(?:vej|gade|vei|gate|väylä|raitti|puisto|tori)(?![\p{L}])/iu.test(leftPart!) ||
            (isNordicContext && (/\s\d{1,5}(?:\s*[-–—]\s*\d{1,5})?(?:\s?[A-Za-z])?$/u.test(leftPart!) || BUILDING_OR_PARK_CLAUSE_RE.test(leftPart!))));
        if (isNordicStreet) {
          const rightCountry = explicitCountryCode(rightPart);
          if (rightCountry) {
            country = rightCountry;
            work[0] = leftPart!;
          } else {
            city = rightPart!;
            work[0] = leftPart!;
            if (work.length === 2 && explicitCountryCode(work[1])) {
              country = explicitCountryCode(work[1])!;
              work.pop();
            } else if (!country && isNordicContext) {
              country = options.pageTldCountryHint;
            }
          }
        }
      }
    }
    // Standalone Finnish street address without postcode on .fi directory (e.g. "Hampuntie 12-14", "Mikkelänkallio 3")
    if (!country && !postalCode && !city && work.length === 1 && options.pageTldCountryHint === 'FI' && FI_STREET_MARKER_RE.test(work[0]!) && /\d/u.test(work[0]!)) {
      country = 'FI';
    }

    // Remaining locality segment after/before postcode (e.g. "<City> <2-letter province>" or "<Locality>, <Province>")
    if (!city && work.length > 0 && !(country === 'FR' && postalCode && work.length === 1)) {
      // Italian full hierarchy without postcode: "..., <City>, <Province>, <MacroRegion>" -> drop MacroRegion, keep Province as region & City as city
      if (
        country === 'IT' &&
        work.length >= 3 &&
        IT_REGIONS.has(foldTurkish(work[work.length - 1]!)) &&
        !/\d/u.test(work[work.length - 2]!) &&
        !/\d/u.test(work[work.length - 3]!) &&
        !IT_STREET_MARKER_RE.test(work[work.length - 3]!) &&
        !isOrganizationNameOnly(work[work.length - 3]!, options.companyName)
      ) {
        work.pop(); // drop macro-region
        region ??= work.pop()!;
        city = work.pop()!;
      }
    }
    if (!city && work.length > 0 && !(country === 'FR' && postalCode && work.length === 1)) {
      const tail = work[work.length - 1]!;
      const itProv = /^([\p{L}][\p{L}\s.'’-]{1,40}?)\s+\(?([A-Z]{2})\)?$/u.exec(tail);
      if (country === 'IT' && itProv) {
        city = itProv[1]!.trim();
        region = itProv[2]!;
        work.pop();
      } else if (options.fallbackRegion && foldTurkish(tail) === foldTurkish(options.fallbackRegion)) {
        region ??= work.pop()!;
        if (
          work.length > 0 &&
          !/\d/u.test(work[work.length - 1]!) &&
          !UK_STREET_OR_ESTATE_RE.test(work[work.length - 1]!) &&
          !isOrganizationNameOnly(work[work.length - 1]!, options.companyName)
        ) {
          city = work.pop()!;
        }
      } else if (
        !/\d/u.test(tail) &&
        !/^s\s*\/\s*n\.?$/iu.test(tail) &&
        !(country === 'ES' && ES_STREET_MARKER_RE.test(tail)) &&
        !UK_STREET_OR_ESTATE_RE.test(tail) &&
        !isOrganizationNameOnly(tail, options.companyName)
      ) {
        if (postalCode && work.length >= 2 && !/\d/u.test(work[work.length - 2]!) && !isOrganizationNameOnly(work[work.length - 2]!, options.companyName)) {
          region = work.pop()!;
          city = work.pop()!;
        } else {
          city = work.pop()!;
        }
      }
    } else if (city && work.length > 0 && options.fallbackRegion && foldTurkish(work[work.length - 1]!) === foldTurkish(options.fallbackRegion)) {
      // Pop an explicit trailing region line (e.g. Czech "Kraj: Jihomoravský") so it never merges into street & drops streetNumber.
      region ??= work.pop()!;
    } else if (city && country === 'IT' && work.length > 0 && !/\d/u.test(work[work.length - 1]!)) {
      const last = work[work.length - 1]!;
      if (!/^via\b|^viale\b|^piazza\b|^corso\b/iu.test(last) && !isOrganizationNameOnly(last, options.companyName)) {
        region = work.pop()!;
      }
    }

    // Strip redundant duplicate trailing postcode (+ optional parenthetical city) left in street column (e.g. ES "Barrio Portela s/n, 36416 (Mos)")
    if (postalCode && /^\d{5}$/u.test(postalCode) && work.length > 0) {
      const dupPcTailRe = new RegExp(`(?:^|[\\s,–—-]+)${postalCode}(?:\\s*\\([^)]{1,40}\\))?\\s*$`, 'u');
      const lastSeg = work[work.length - 1]!;
      if (dupPcTailRe.test(lastSeg)) {
        const trimmedStreet = lastSeg.replace(dupPcTailRe, '').replace(/[\s,–—-]+$/u, '').trim();
        if (trimmedStreet) work[work.length - 1] = trimmedStreet;
        else work.pop();
      }
    }
  }

  city ??= options.fallbackCity?.trim() || undefined;
  city = stripGermanOrtsteilFromCity(city, country);
  region ??= options.fallbackRegion?.trim() || undefined;

  const { street, streetNumber } = splitStreetAndNumber(work.join(', '), country, options.companyName);
  return finalizeAddress(raw, {
    street,
    streetNumber,
    postalCode,
    city,
    region,
    country,
  }, options.companyName);
}

/** Build normalized street+postcode fingerprints for association secretariat addresses in header/footer. */
export function addressSecretariatFingerprint(address: Pick<DirectoryAddress, 'postalCode' | 'street' | 'streetNumber'>): string | undefined {
  const pc = address.postalCode?.toUpperCase().replace(/[^A-Z0-9]/gu, '');
  if (!pc || pc.length < 4) return undefined;
  const street = [address.streetNumber, address.street].filter(Boolean).join(' ').toLowerCase();
  const num = /\b(\d{1,5})\b/u.exec(street)?.[1] ?? '';
  const word = street.replace(/\d+/gu, ' ').split(/[^a-z]+/u).find((w) => w.length >= 4) ?? '';
  return word ? `${pc}:${num}:${word}` : undefined;
}

export function extractSecretariatAddressFingerprints(elements: Iterable<Element>): ReadonlySet<string> {
  const out = new Set<string>();
  const seenRoots = new Set<Element>();
  for (const el of elements) {
    const tag = el.localName;
    const isChrome =
      (tag === 'footer' && !el.closest('article')) ||
      (tag === 'header' && !el.closest('article')) ||
      el.getAttribute('role') === 'contentinfo' ||
      el.classList.contains('site-footer') ||
      el.classList.contains('site-header');
    if (!isChrome) continue;
    if ([...seenRoots].some((r) => r.contains(el))) continue;
    seenRoots.add(el);
    const text = elementLines(el).replace(/\s+/gu, ' ').trim();
    const uk = UK_FULL_POSTCODE_RE.exec(text);
    if (uk) {
      const pc = uk[1]!.toUpperCase().replace(/\s+/gu, '');
      const idx = uk.index!;
      const window = text.slice(Math.max(0, idx - 80), idx).toLowerCase();
      const m = /(\d{1,5})\s+([a-z]{4,24})/u.exec(window);
      if (m) out.add(`${pc}:${m[1]!}:${m[2]!}`);
    }
  }
  return out;
}

function stripLeadingColonPunct(val: string | undefined): string | undefined {
  if (!val) return undefined;
  const cleaned = val.replace(/^\s*[:\-–—]+\s*/u, '').trim();
  return cleaned || undefined;
}

function readLabeledValue(
  labelEl: Element,
  cardRoot: Element,
  owned?: (el: Element) => boolean,
  checkBudget?: () => void,
  companyName?: string,
  getCompanyNorm?: () => string,
): string | undefined {
  if (labelEl.localName === 'dt') {
    const dd = labelEl.nextElementSibling;
    return dd?.localName === 'dd' && (!owned || owned(dd))
      ? stripLeadingColonPunct(elementLines(dd, undefined, undefined, owned, checkBudget))
      : undefined;
  }
  if (labelEl.localName === 'th') {
    const td = labelEl.nextElementSibling;
    return td?.localName === 'td' && (!owned || owned(td))
      ? stripLeadingColonPunct(elementLines(td, undefined, undefined, owned, checkBudget))
      : undefined;
  }
  if (labelEl.localName === 'td' && cardRoot.localName !== 'tr') {
    const tr = labelEl.parentElement;
    if (tr?.localName === 'tr' && tr.children.length === 2 && tr.firstElementChild === labelEl) {
      const td = labelEl.nextElementSibling;
      return td?.localName === 'td' && (!owned || owned(td))
        ? stripLeadingColonPunct(elementLines(td, undefined, undefined, owned, checkBudget))
        : undefined;
    }
    return undefined;
  }
  if (/^h[2-4]$/u.test(labelEl.localName)) {
    let cur: Element | null = labelEl;
    for (let depth = 0; depth < 4 && cur && cur.parentElement && cur.parentElement !== cardRoot; depth += 1) {
      const parent: Element = cur.parentElement;
      if (owned && !owned(parent)) return undefined;
      if (cur.nextElementSibling) {
        if (depth === 0) {
          // Direct sibling(s) after heading inside the same container: stop at next heading, foreign entity, contact tail, or prose.
          const parts: string[] = [];
          for (let sib: Element | null = cur.nextElementSibling; sib; sib = sib.nextElementSibling) {
            if (/^h[1-6]$/u.test(sib.localName)) break;
            if (!owned || owned(sib)) {
              const txt = elementLines(sib, undefined, undefined, owned, checkBudget).trim();
              if (!txt) continue;
              const sibLines = txt.split('\n').map((l) => l.trim()).filter(Boolean);
              if (sibLines.some((l) => lineNamesForeignCompany(l, companyName, getCompanyNorm))) {
                if (parts.length === 0) return undefined;
                break;
              }
              if (sibLines.length > 0 && sibLines.every((l) => NON_ADDRESS_TAIL_LINE_RE.test(l))) break;
              if (parts.length > 0 && PROSE_DESCRIPTION_RE.test(txt)) break;
              parts.push(txt);
            }
          }
          return parts.length > 0 ? stripLeadingColonPunct(parts.join('\n')) : undefined;
        }
        const sib = cur.nextElementSibling;
        if (!cardRoot.contains(sib) || (owned && !owned(sib))) return undefined;
        const txt = elementLines(sib, undefined, undefined, owned, checkBudget).trim();
        if (!txt) return undefined;
        const sibLines = txt.split('\n').map((l) => l.trim()).filter(Boolean);
        if (sibLines.some((l) => lineNamesForeignCompany(l, companyName, getCompanyNorm))) return undefined;
        return stripLeadingColonPunct(txt);
      }
      if (parent.children.length === 1 && (parent.localName === 'div' || parent.localName === 'header')) {
        cur = parent;
        continue;
      }
      break;
    }
    return undefined;
  }
  const parent = labelEl.parentElement;
  if (!parent || parent === cardRoot || (owned && !owned(parent))) return undefined;
  const inline = stripLeadingColonPunct(elementLines(parent, labelEl, undefined, owned, checkBudget));
  if (inline) return inline;
  const sib = parent.nextElementSibling;
  return sib && cardRoot.contains(sib) && (!owned || owned(sib))
    ? stripLeadingColonPunct(elementLines(sib, undefined, undefined, owned, checkBudget))
    : undefined;
}

const NON_POSTCODE_PREFIX_RE =
  /^(?:vat|ust\.?-?id|hrb|hra|abn|acn|siret|siren|cnpj|cpf|p\.?\s?iva|kvk|iso|din|en|iec|astm|reg\.?\s*no|company\s+no|founded|est\.?|since|tel|fax|mob|phone|e-?mail|web)\b/iu;

const NON_CITY_UNIT_WORDS = new Set([
  'employees', 'mitarbeiter', 'mitarbeitern', 'sqm', 'tons', 'tonnen', 'tonnes', 'tonne',
  'eur', 'usd', 'gbp', 'chf', 'euro', 'euros', 'dollar', 'dollars', 'pounds',
  'pieces', 'pièces', 'units', 'parts', 'products', 'produkte', 'produits', 'articles', 'références', 'references',
  'customers', 'kunden', 'clients', 'members', 'mitglieder', 'salariés', 'salaries', 'employés', 'employes', 'collaborateurs', 'personnes',
  'years', 'jahre', 'jahren', 'ans', 'mois', 'semaines', 'hours', 'stunden', 'heures', 'heure', 'days', 'tage', 'jours',
  'visitors', 'visiteurs', 'deliveries', 'livraisons', 'commandes', 'stands',
  'kw', 'mw', 'gw', 'kwh', 'mwh', 'rpm', 'bar', 'volt', 'watt', 'liter', 'liters', 'litres',
  'percent', 'prozent', 'standard', 'standards', 'iso', 'din',
  'million', 'millionen', 'billion', 'thousand', 'tausend',
  'km', 'kg', 'mm', 'cm', 'm2', 'm3', 'sqft', 'mètres', 'metres', 'hectares', 'kilomètres', 'kilometres',
]);

const SECTION_OR_CONTACT_HEADER_LINE_RE =
  /^(?:kontaktdaten|kontakt|contact(?:\s+details|\s+info(?:rmation)?)?|address|adresse|anschrift|standort|location|headquarters|hq|zentrale|coordonn[ée]es|contatti|adres(?:i)?|endere[cç]o)\s*:?$/iu;

const POST_NUMBER_STREET_LINE_RE =
  /^[\p{L}][\p{L}\s.'’/,-]{2,65}(?:\s+|,\s*|(?<=str\.)\s*)\d{1,5}(?:\s?[A-Za-zºª°])?(?:\s*[-–—/+&,]\s*(?:\d{1,5}[A-Za-zºª°]?|(?:ed(?:if(?:icio)?)?\.?|torre|bloque|nave|planta|plta\.?|km\.?|sal)\s*[\p{L}\p{N}.-]{0,20}))*(?:,?\s+(?:\d{1,2}[ºª°a.]?\s*(?:pl(?:an)?ta\.?|piso|sal|etage)|planta\s*\d{1,2}[ºª°]?|km\.?\s*[\d,.]+|\d{1,2}[ºª°]))?[.,]?$/iu;
const PRE_NUMBER_STREET_LINE_RE =
  /^(?:\d{1,5}[A-Za-z]?(?:\s*[-–—/+&]\s*\d{1,5}[A-Za-z]?)?,?\s+[\p{L}][\p{L}\s.'’-]{2,60}|(?:unit|units|suite|suites|office|floor|level|block|blok|bldg|building|apt|flat|lot|plot|po\s+box|p\.?o\.?\s+box|postfach|b\.?p\.?|c\.?p\.?)\s+[A-Za-z0-9][\w\s./-]{0,30})$/iu;
const FR_RURAL_NUMBERED_STREET_RE =
  /^\d{1,5}[A-Za-z]?(?:\s*(?:bis|ter))?\s+(?:la|le|les|l['’]|au|aux|du|des)\s+\p{Lu}[\p{L}\s.'’-]{2,40}$/iu;

function extractPageTldCountry(pageUrl: string): string | undefined {
  const host = URL.parse(pageUrl)?.hostname?.toLowerCase().replace(/\.$/u, '');
  if (!host) return undefined;
  const parts = host.split('.');
  const tld = parts[parts.length - 1];
  return tld ? CCTLD_COUNTRY_MAP[tld] : undefined;
}

function isNonCityUnitPhrase(cityText: string): boolean {
  const words = cityText.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length === 0 || words.length > 6) return true;
  return words.some((w) => NON_CITY_UNIT_WORDS.has(w));
}

function looksLikeStreetLineWithNumber(line: string): boolean {
  if (!line || line.length < 4 || line.length > 95) return false;
  if (NON_ADDRESS_TAIL_LINE_RE.test(line) || NON_POSTCODE_PREFIX_RE.test(line) || /@|https?:\/\/|www\./iu.test(line)) {
    return false;
  }
  if (/^(?:18|19|20)\d{2}\b/u.test(line) && !BUILDING_OR_PARK_CLAUSE_RE.test(line)) return false;
  if (/\b(?:no|nr|n°|numara)\s*[:.]?\s*\d/iu.test(line)) return true;
  if (PRE_NUMBER_STREET_LINE_RE.test(line) && (BUILDING_OR_PARK_CLAUSE_RE.test(line) || /^(?:unit|units|suite|suites|po\s+box|p\.?o\.?\s+box|postfach|b\.?p\.?)\b/iu.test(line))) {
    return true;
  }
  if (FR_RURAL_NUMBERED_STREET_RE.test(line)) {
    return true;
  }
  if (POST_NUMBER_STREET_LINE_RE.test(line)) {
    const numMatch = /\d{1,5}$/u.exec(line.replace(/[A-Za-z]$/u, ''));
    const trailingNum = numMatch ? Number(numMatch[0]) : 0;
    // Reject year endings like "Founded 1998" or "Member since 2021" without a street marker
    if (trailingNum >= 1800 && trailingNum <= 2099 && !BUILDING_OR_PARK_CLAUSE_RE.test(line)) return false;
    return true;
  }
  return false;
}

function isCompanyLineForWindow(line: string, companyName?: string, getCompanyNorm?: () => string): boolean {
  const clean = line.replace(COLON_SITE_LABEL_PREFIX_RE, '').trim();
  if (!clean) return true;
  if (isLeadingCompanyClause(clean, companyName, getCompanyNorm)) return true;
  if (!BUILDING_OR_PARK_CLAUSE_RE.test(clean) && !/\d/u.test(clean)) {
    if (EXPLICIT_LEGAL_ENTITY_END_RE.test(clean)) return true;
    // Also catch "<CompanyName> GmbH & Co. KG <ProductDescriptor>" where legal suffix appears mid-line
    if (/\b(?:gmbh(?:\s*&\s*co\.?\s*kg)?|mbh|ag|ohg|e\.?\s?k\.?|ltd\.?|limited|plc|inc\.?|llc|llp|b\.?\s?v\.?|s\.?\s?a\.?\s?r\.?\s?l\.?|s\.?\s?a\.?\s?s\.?|s\.?\s?r\.?\s?l\.?|s\.?\s?p\.?\s?a\.?|pty\.?\s+ltd\.?)\b/iu.test(clean)) {
      return true;
    }
  }
  if (companyName) {
    const cardCore = companyCoreTokens(companyName);
    const lineCore = companyCoreTokens(clean);
    if (cardCore.length > 0 && lineCore.length > 0 && cardCore.every((tok) => lineCore.includes(tok)) && !BUILDING_OR_PARK_CLAUSE_RE.test(clean) && !/\d/u.test(clean)) {
      return true;
    }
  }
  return false;
}

function isShortLocalityLine(line: string, companyName?: string, getCompanyNorm?: () => string): boolean {
  if (!line || line.length < 2 || line.length > 50 || /\d/u.test(line)) return false;
  if (NON_ADDRESS_TAIL_LINE_RE.test(line) || PROSE_DESCRIPTION_RE.test(line) || /[@/:;!?"]/u.test(line)) return false;
  if (isCompanyLineForWindow(line, companyName, getCompanyNorm)) return false;
  const words = line.split(/\s+/u).filter(Boolean);
  return words.length >= 1 && words.length <= 5 && /^[\p{Lu}]/u.test(line);
}

const FOREIGN_RELATION_LINE_RE =
  /\b(?:(?:exclusive\s+(?:[\p{L}]+\s+){0,2})?(?:agent|distributor|representative|dealer|reseller|stockist|importer|wholesaler)\s+for\b|(?:our|local|regional|uk|us|eu)\s+(?:distributor|agent|representative|dealer|partner)\s*[:\-–—]|representative\s+office\s+of\b|supplier\s+to\b|(?:general)?vertretung\s+f[üu]r\b|vertrieb\s+f[üu]r\b|repr[ée]sentant(?:\s+exclusif)?\s+(?:de|du|d'|pour)\b|distributeur(?:\s+exclusif)?\s+(?:de|du|d'|pour)\b|distributore(?:\s+esclusivo)?\s+(?:di|per)\b|rappresentante(?:\s+esclusivo)?\s+(?:di|per)\b|distribuidor(?:\s+exclusivo)?\s+(?:de|para)\b|parent\s+(?:company|organisation|organization|firm|group)\b|subsidiary\s+(?:of|:)|on\s+behalf\s+of\b|issued\s+by\b|prepared\s+by\b|distributed\s+by\b)/iu;

const FOREIGN_LEGAL_ENTITY_RE =
  /\b(?:gmbh(?:\s*&\s*co\.?\s*kg)?|mbh|ohg|e\.?\s?k\.?|limited|ltd\.?|plc\.?|inc\.?|llc|llp|corp\.?|b\.\s*v\.?|n\.\s*v\.?|s\.?\s*p\.?\s*a\.?|s\.?\s*r\.?\s*l\.?|s\.?\s*a\.?\s*r\.?\s*l\.?|s\.?\s*a\.?\s*s\.?|s\.?\s*l\.?u?\.?|pty\.?\s*ltd\.?)(?=$|[\s,.;)])/iu;

function lineNamesForeignCompany(
  line: string,
  companyName?: string,
  getCompanyNorm?: () => string,
): boolean {
  if (!line) return false;
  if (FOREIGN_RELATION_LINE_RE.test(line)) return true;
  if (!FOREIGN_LEGAL_ENTITY_RE.test(line)) return false;
  if (!companyName) return false;
  // Ignore own company name or trading/group legal entity sharing the card's primary brand token
  if (isLeadingCompanyClause(line, companyName, getCompanyNorm)) return false;
  const cardCore = companyCoreTokens(companyName);
  const lineCore = companyCoreTokens(line);
  if (cardCore.length > 0 && cardCore.every((tok) => lineCore.includes(tok))) return false;
  if (cardCore.length > 0 && cardCore[0]!.length >= 3 && lineCore.includes(cardCore[0]!)) return false;
  return true;
}

type PostalAnchorKind = 'strong' | 'postcode_only' | 'comma_line' | 'inline_full';

const FR_PROSE_NOISE_RE =
  /\b(?:en\s+cours|sur\s+place|par\s+route|route\s+\d{1,3}\b|au\s+capital|produit|produits|stock\s+de|livraison|certification|transport\s+par|cover\s+route|visit\s+our|expected|yearly|par\s+jour|par\s+an|p\.?\s*o\.?\s*box)\b/iu;

const FR_STREET_PREFIX_RE =
  /^(?:(?:\d{1,5}[A-Za-z]?(?:\s*(?:bis|ter)\b)?(?:\s*[-/,]\s*\d{1,5}[A-Za-z]?)?)\s*,?\s*(?:rue|avenue|av\.?|boulevard|bd\.?|blvd\.?|chemin|all[ée]e|impasse|place|cours|quai|faubourg|route|square|passage|voie|rond-point|esplanade|lot\.?|parc)\b|(?:rue|avenue|av\.?|boulevard|bd\.?|blvd\.?|chemin|all[ée]e|impasse|quai|faubourg|square|passage|voie|rond-point|esplanade|z\.?i\.?|z\.?a\.?|zac|parc\s+d['’]activit|zone\s+(?:industrielle|d['’]activit)|b\.?p\.?|cs\s+\d|place\s+\p{Lu}|cours\s+\p{Lu}|route\s+(?:de|du|des|d['’]|nationale|d[ée]partementale))\b)/iu;

function hasNonFrStrongPostcode(text: string): boolean {
  return CA_POSTCODE_RE.test(text) || UK_FULL_POSTCODE_RE.test(text) || IE_EIRCODE_RE.test(text) || BR_POSTCODE_RE.test(text);
}

function isFrPoBoxDigit5(seg: string, matchIndex: number): boolean {
  const before = seg.slice(Math.max(0, matchIndex - 20), matchIndex);
  return /\b(?:p\.?\s*o\.?\s*box|box)\s*$/iu.test(before);
}

function isFrInlineStreetStart(prefix: string): boolean {
  const cleaned = prefix.replace(LEADING_ADDRESS_LABEL_RE, '').replace(/^[,\s\-–—]+|[,\s\-–—]+$/gu, '').trim();
  if (!cleaned || cleaned.length > 140) return false;
  if (FR_PROSE_NOISE_RE.test(cleaned)) return false;
  if (/\b(?:p\.?\s*o\.?\s*box|box)\s*$/iu.test(cleaned)) return false;
  if (FR_STREET_PREFIX_RE.test(cleaned)) return true;
  // Allow "<Building/Industrial Park>, <HouseNo Street>" or "<Building> - <HouseNo Street>" where the final clause starts with a French street prefix.
  const clauses = cleaned.split(/(?:,\s*|\s+[-–—]\s+)/u).map((c) => c.trim()).filter(Boolean);
  if (clauses.length >= 2 && FR_STREET_PREFIX_RE.test(clauses[clauses.length - 1]!)) {
    return true;
  }
  return false;
}

const IE_NON_ADDRESS_DASH_START_RE =
  /^(?:branches?|offices?|sales\s+office|locations?|services?|sectors?|products?|specialt(?:y|ies)|categories|regions?|areas?|distributors?|agents?|representatives?|partners?|sister\s+company|regional\s+rep|proud\s+sponsor|sponsor)\b/iu;

const IE_NON_ADDRESS_DASH_WORD_RE =
  /\b(?:machinery|equipment|agricultural|agri|sales\s+office|branch|branches|department|dept|division|services|solutions|products|manufacturing|engineering|sponsor|member|partner|sister\s+company|regional\s+rep|distributor|agent|dealer|contact|team|desk|hours|dairy|beef|tillage)\b/iu;

function normalizeIeCountyKey(part: string): string | undefined {
  if (DUBLIN_DISTRICT_RE.test(part)) return 'dublin';
  if (isIeCountyToken(part, true)) {
    return part.toLowerCase().replace(/^(?:co\.?|county)\s+/u, '').trim();
  }
  return undefined;
}

function detectPostalAnchorLine(
  lines: readonly string[],
  idx: number,
  fourDigitCountryContext: boolean,
  nlCountryContext = false,
  ieCountryContext = false,
  frCountryContext = false,
): PostalAnchorKind | undefined {
  const line = lines[idx]!;
  if (line.length < 4 || line.length > 220) return undefined;
  if (NON_ADDRESS_TAIL_LINE_RE.test(line) || NON_POSTCODE_PREFIX_RE.test(line) || PROSE_DESCRIPTION_RE.test(line)) {
    return undefined;
  }
  if (/@|https?:\/\/|www\./iu.test(line) || /^\+?[\d\s()./-]{7,}$/u.test(line)) return undefined;
  const wordCount = line.split(/\s+/u).length;
  if (wordCount > 24) return undefined;

  const hasComma = line.includes(',');
  const hasSpacedDash = line.includes(' - ');

  // 1) Unambiguous national alphanumeric/hyphenated postcodes (UK, IE, CA, BR, JP)
  if (UK_FULL_POSTCODE_RE.test(line) || IE_EIRCODE_RE.test(line) || CA_POSTCODE_RE.test(line) || BR_POSTCODE_RE.test(line)) {
    const onlyPostcode = /^(?:[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}|[A-Z]\d[A-Z]\s*\d[A-Z]\d|\d{2}\.?\d{3}-\s?\d{3}|[A-Z]\d{2}\s*[A-Z0-9]{4})$/iu.test(line);
    if (onlyPostcode) return 'postcode_only';
    if (hasSpacedDash && IE_EIRCODE_RE.test(line)) return 'strong';
    return hasComma ? 'comma_line' : 'strong';
  }
  const jpLineClean = line.replace(JP_ADDR_LABEL_PREFIX_RE, '').normalize('NFKC').trim();
  if (/^〒[ \t]?\d{3}-?\d{4}$/u.test(jpLineClean)) {
    return 'postcode_only';
  }
  if (
    JP_MARKED_POSTCODE_RE.test(jpLineClean) ||
    JP_PREFECTURE_RE.test(jpLineClean) ||
    (JP_KANA_RE.test(jpLineClean) && JP_UNMARKED_POSTCODE_RE.test(jpLineClean) && /[都道府県市区町村]/u.test(jpLineClean)) ||
    (JP_UNMARKED_POSTCODE_RE.test(jpLineClean) && /\bJapan\b/iu.test(jpLineClean))
  ) {
    return 'strong';
  }
  if (wordCount > 18) return undefined;

  // 1b) Irish addresses without Eircode ("... - Dublin 24", "- Dublin 12", "... - Co Cork", standalone "Co Westmeath")
  const ieCleanLine = line.replace(/^-\s+/u, '').trim();
  if ((DUBLIN_DISTRICT_RE.test(ieCleanLine) || isIeCountyToken(ieCleanLine, false)) && idx > 0) {
    return 'strong';
  }
  if (hasSpacedDash && !ieCleanLine.includes(':') && !IE_NON_ADDRESS_DASH_START_RE.test(ieCleanLine)) {
    const dashParts = ieCleanLine.split(/\s+-\s+/u).map((p) => p.trim()).filter(Boolean);
    const tailDash = dashParts[dashParts.length - 1] ?? '';
    const tailIsIe =
      DUBLIN_DISTRICT_RE.test(tailDash) ||
      isIeCountyToken(tailDash, false) ||
      (ieCountryContext && isIeCountyToken(tailDash, true));
    if (dashParts.length >= 2 && tailIsIe) {
      // Reject multi-county branch lists like "Dublin 2 - Galway - Cork", while allowing "Cork - Co Cork".
      const distinctCounties = new Set<string>();
      for (const p of dashParts) {
        const key = normalizeIeCountyKey(p);
        if (key) distinctCounties.add(key);
      }
      const prefix = dashParts.slice(0, -1).join(' - ');
      const prefixHasStreet =
        /\d/u.test(prefix) ||
        BUILDING_OR_PARK_CLAUSE_RE.test(prefix) ||
        UK_STREET_OR_ESTATE_RE.test(prefix) ||
        /\bp\.?\s*o\.?\s*box\b/iu.test(prefix);
      const prevLineHasStreet =
        line.startsWith('- ') &&
        idx > 0 &&
        (looksLikeStreetLineWithNumber(lines[idx - 1]!) ||
          BUILDING_OR_PARK_CLAUSE_RE.test(lines[idx - 1]!) ||
          UK_STREET_OR_ESTATE_RE.test(lines[idx - 1]!));
      const prefixIsBusinessNoise = IE_NON_ADDRESS_DASH_WORD_RE.test(prefix) && !prefixHasStreet;
      if (
        distinctCounties.size <= 1 &&
        !prefixIsBusinessNoise &&
        (dashParts.length >= 3 || prefixHasStreet || prevLineHasStreet)
      ) {
        return 'strong';
      }
    }
  }
  // Dutch postcode anchor when Dutch context/evidence is present OR unambiguous non-directional start-of-segment NL postcode+city
  const nl = matchDutchPostcode(line);
  if (nl) {
    const lineHasUsZip = /(?:^|[,\s])([A-Z]{2})\s+\d{5}(?:-\d{4})?(?:\s*,?\s*(?:USA?|United\s+States))?$/u.exec(line);
    if (!lineHasUsZip || !US_STATES.has(lineHasUsZip[1]!)) {
      const afterNl = line.slice(nl.index + nl[0]!.length).split(/[\n,;]/u)[0]?.trim().toLowerCase() ?? '';
      const lineSegs = line.split(/\s*,\s*/u).map((s) => s.trim()).filter(Boolean);
      const localNlEvidence =
        nlCountryContext ||
        /\bNL-[1-9]\d{3}/u.test(line) ||
        NL_MAJOR_CITIES.has(afterNl) ||
        lines.some((l) => NL_COUNTRY_WORD_RE.test(l) || NL_STREET_OR_POBOX_RE.test(l)) ||
        isNonDirectionalNlPostcodeSegment(lineSegs, nl);
      if (localNlEvidence) {
        return hasComma ? 'comma_line' : 'strong';
      }
    }
  }

  // 2) Dirty UK postcode tail on a comma-separated line
  if (hasComma) {
    const commaParts = line.split(/\s*,\s*/u).filter(Boolean);
    if (commaParts.length >= 2 && UK_DIRTY_POSTCODE_TAIL_RE.test(commaParts[commaParts.length - 1]!)) {
      return 'comma_line';
    }
  }

  // 3) Polish / Portuguese / Spaced 5-digit (SE/CZ/SK) postcode + capitalized city
  const pl = /^(?:PL-)?\d{2}-\d{3}\s+(\p{Lu}[\p{L}\s.'’-]{1,50})$/u.exec(line);
  if (pl && !isNonCityUnitPhrase(pl[1]!)) return 'strong';
  if (hasComma) {
    const commaPl = /,\s*(?:PL-)?\d{2}-\d{3}\s+(\p{Lu}[\p{L}\s.'’-]{1,50})(?:,\s*[\p{L}\s.'’-]{2,32})?$/u.exec(line);
    if (commaPl && !isNonCityUnitPhrase(commaPl[1]!)) return 'comma_line';
  }
  const pt = /^(?:PT-)?\d{4}-\d{3}\s+(\p{Lu}[\p{L}\s.'’/-]{1,50})$/u.exec(line);
  if (pt && !isNonCityUnitPhrase(pt[1]!)) return 'strong';
  const ptInline = /(?:,\s*|\s+)(?:PT-)?\d{4}-\d{3}\s+(\p{Lu}[\p{L}\s.'’/-]{1,50})$/u.exec(line);
  if (ptInline && !isNonCityUnitPhrase(ptInline[1]!)) return 'inline_full';
  const sp5 = /^(?:(?:SE|S|CZ|SK)-)?\d{3}\s\d{2}\s+(\p{Lu}[\p{L}\s.'’–—-]{1,50}(?:\s+\d{1,2})?)$/u.exec(line);
  if (sp5 && !isNonCityUnitPhrase(sp5[1]!)) return 'strong';
  if (hasComma) {
    const commaSp5 = /,\s*(?:(?:SE|S|CZ|SK)-)?\d{3}\s\d{2}\s+(\p{Lu}[\p{L}\s.'’–—-]{1,50})/u.exec(line);
    if (commaSp5 && !isNonCityUnitPhrase(commaSp5[1]!)) return 'comma_line';
  }

  // 3b) French spaced 5-digit postcode ("75 009 Paris") or mid-line French postcode ("9, boulevard Malesherbes 75008 Paris")
  const frSpaced = /^(?:(?:F|FR)-)?(?:0[1-9]|[1-8]\d|9[0-8])\s\d{3}\s+(\p{Lu}[\p{L}\s.'’()-]{1,50}(?:\s+[Cc][Ee][Dd][Ee][Xx](?:\s+\d{1,2})?)?)$/u.exec(line);
  if (frSpaced && !isNonCityUnitPhrase(frSpaced[1]!)) {
    const prevFr = idx > 0 && (FR_STREET_MARKER_RE.test(lines[idx - 1]!) || looksLikeStreetLineWithNumber(lines[idx - 1]!));
    if (frCountryContext || prevFr) return 'strong';
  }
  if (FR_STREET_MARKER_RE.test(line) && !FR_PROSE_NOISE_RE.test(line)) {
    const frInline = /(?:\s|[-–—]\s*)(?:(?:F|FR)-)?(?:0[1-9]|[1-8]\d|9[0-8])\d{3}(?:\s+(\p{Lu}[\p{L}\s.'’()/–—-]{1,50}(?:\s+[Cc][Ee][Dd][Ee][Xx](?:\s+\d{1,2})?)?)|$)/u.exec(line);
    if (frInline && !isFrPoBoxDigit5(line, frInline.index) && (!frInline[1] || !isNonCityUnitPhrase(frInline[1]))) {
      const prefix = line.slice(0, frInline.index).trim();
      const blockText = lines.join('\n');
      const hasFrAnchorContext =
        frCountryContext ||
        /\b(?:F|FR)-(?:0[1-9]|[1-8]\d|9[0-8])\d{3}\b/u.test(line) ||
        /\b(?:france|cedex)\b/iu.test(blockText);
      const streetOk =
        isFrInlineStreetStart(prefix) &&
        (hasFrAnchorContext || FR_EXCLUSIVE_STREET_MARKER_RE.test(prefix));
      if (streetOk && !hasNonFrStrongPostcode(blockText)) {
        return 'inline_full';
      }
    }
  }

  // 4) ISO-prefixed European 4/5-digit postcode + capitalized city ("D-10115 Berlin", "F-69001 Lyon", "CH-8001 Zürich")
  const isoPc = /^(?:DE|FR|IT|ES|AT|CH|FL|LI|BE|LU|DK|NO|SE|FI|FIN|HU|SI|[DFIEABLNSH])-\d{4,5}\s+(\p{Lu}[\p{L}\s.'’()/–—-]{1,60})$/u.exec(line);
  if (isoPc && !isNonCityUnitPhrase(isoPc[1]!)) return 'strong';

  // 5) Continental European 5-digit postcode + capitalized city ("80331 München", "69001 Lyon", "87100 – Limoges", "11379 - Los Barrios (Cádiz)", "46760 (Valencia)")
  const pc5 = /^(\d{5})\s*(?:[-–—]\s+|\s+)\(?(\p{Lu}[\p{L}\s.'’()/–—-]{1,65})\)?$/u.exec(line);
  if (pc5 && pc5[1] !== '00000' && !isNonCityUnitPhrase(pc5[2]!)) {
    return 'strong';
  }
  if (hasComma) {
    const commaPc5 = /,\s*(?:[A-Z]{1,2}-)?\d{5}\s*(?:[-–—]\s+|\s+)\(?(\p{Lu}[\p{L}\s.'’()-]{1,50})\)?/u.exec(line);
    if (commaPc5 && !isNonCityUnitPhrase(commaPc5[1]!)) {
      return 'comma_line';
    }
  }
  // 5b) Single-line period-separated European street + 5-digit postcode + city ("C/ Industria 10. Polígono Norte. 28001 Madrid")
  const periodPc5 = /\.\s+(?:[A-Z]{1,2}-)?\d{5}\s*(?:[-–—]\s+|\s+)(\p{Lu}[\p{L}\s.'’()-]{1,50})/u.exec(line);
  if (periodPc5 && !isNonCityUnitPhrase(periodPc5[1]!) && (ES_STREET_MARKER_RE.test(line) || FR_STREET_MARKER_RE.test(line) || IT_STREET_MARKER_RE.test(line) || DE_STREET_MARKER_RE.test(line))) {
    return 'inline_full';
  }

  // 6) US state (2-letter or full state name) + ZIP / AU state + 4-digit postcode
  const usSeg = /(?:^|,\s*)[\p{L}][\p{L}\s.'-]{1,40},?\s+([A-Za-z]{2})\s+\d{5}(?:-\d{4})?(?:\s*,?\s*(?:USA?|United\s+States))?$/u.exec(line);
  if (usSeg && US_STATES.has(usSeg[1]!.toUpperCase())) {
    return hasComma && line.split(',').length >= 3 ? 'comma_line' : 'strong';
  }
  if (matchUsFullStateZip(line)) {
    return hasComma && line.split(',').length >= 3 ? 'comma_line' : 'strong';
  }
  const auSeg = /(?:^|,\s*)[\p{L}][\p{L}\s.'-]{1,40},?\s+(NSW|VIC|QLD|SA|WA|TAS|ACT|NT)\s+\d{4}(?:\s*,?\s*Australia)?$/u.exec(line);
  if (auSeg) {
    return hasComma && line.split(',').length >= 3 ? 'comma_line' : 'strong';
  }

  // 7) 4-digit European/AU/NZ postcode + capitalized city (requires street, country, or non-year 4-digit context)
  const pc4 = /^([1-9]\d{3})\s+(\p{Lu}[\p{L}\s.'’()-]{1,45})$/u.exec(line);
  if (pc4 && !isNonCityUnitPhrase(pc4[2]!)) {
    const pcNum = Number(pc4[1]);
    const prevIsStreet = idx > 0 && (looksLikeStreetLineWithNumber(lines[idx - 1]!) || BUILDING_OR_PARK_CLAUSE_RE.test(lines[idx - 1]!));
    const nextCountry = idx + 1 < lines.length ? explicitCountryCode(lines[idx + 1]) : undefined;
    const nextIs4DigitCountry = Boolean(nextCountry && DIGIT4_POSTCODE_COUNTRIES.has(nextCountry));
    const notLikelyYear = pcNum < 1850 || pcNum > 2035;
    if (prevIsStreet || nextIs4DigitCountry || (fourDigitCountryContext && notLikelyYear)) {
      return 'strong';
    }
  }
  if (fourDigitCountryContext && hasComma) {
    const commaPc4 = /^([1-9]\d{3})\s+(\p{Lu}[\p{L}\s.'’–—-]{1,45}),\s*(.+)$/u.exec(line);
    if (commaPc4 && !isNonCityUnitPhrase(commaPc4[2]!) && (/\d/u.test(commaPc4[3]!) || BUILDING_OR_PARK_CLAUSE_RE.test(commaPc4[3]!) || /(?<![\p{L}])(?:u\.|út|utca|tér|körút|krt\.|köz)(?![\p{L}])/iu.test(commaPc4[3]!))) {
      return 'comma_line';
    }
  }

  // 8) Turkish "<District> / <Province>" line when corroborated by Turkish street markers
  const trSlash = /[/\-–—]\s*([\p{L}]{3,20})\s*$/u.exec(line);
  if (trSlash && lookupTurkishProvince(trSlash[1])) {
    const hasTrStreet = TR_STREET_MARKER_RE.test(line) || (idx > 0 && TR_STREET_MARKER_RE.test(lines[idx - 1]!));
    if (hasTrStreet) return hasComma ? 'comma_line' : 'strong';
  }

  // 9) Single-line comma-separated street address fallback (no postcode, requires digits + street marker, or street + explicit trailing country)
  if (hasComma && !/[a-z]{3}\.$/u.test(line) && wordCount <= 16) {
    const commaParts = line.split(/\s*,\s*/u).filter(Boolean);
    const tailHasExplicitCountry = commaParts.length >= 3 && Boolean(explicitCountryCode(commaParts[commaParts.length - 1]));
    const hasStreetWord = /\b(?:road|rd|street|st|way|lane|drive|avenue|close|court|park|estate|straße|str\.|weg|straat|laan|rue|via|viale|piazza|corso|calle|avenida|mah\.?|mahallesi|cad\.?|caddesi|sokak|sk\.?|osb)\b/iu.test(line);
    if (hasStreetWord && ((lines.length === 1 && /\d/u.test(line)) || tailHasExplicitCountry)) {
      return 'comma_line';
    }
  }

  return undefined;
}

function extractAnchoredAddressSlice(
  lines: readonly string[],
  anchorIdx: number,
  anchorKind: PostalAnchorKind,
  companyName?: string,
  getCompanyNorm?: () => string,
): string | undefined {
  let start = anchorIdx;
  let end = anchorIdx;

  const anchorLine = lines[anchorIdx]!;
  const anchorJpClean = anchorLine.replace(JP_ADDR_LABEL_PREFIX_RE, '').normalize('NFKC').trim();
  const anchorIsJpPostcodeOnly = anchorKind === 'postcode_only' && /^〒[ \t]?\d{3}-?\d{4}$/u.test(anchorJpClean);
  const anchorIsJpStrong =
    anchorKind === 'strong' &&
    (JP_MARKED_POSTCODE_RE.test(anchorJpClean) || JP_PREFECTURE_RE.test(anchorJpClean));

  // Extend downward at most 2 lines for standalone region/county, explicit country, or JP prefecture following 〒 postcode
  for (let step = 0; step < 2 && end + 1 < lines.length; step += 1) {
    const next = lines[end + 1]!;
    if (NON_ADDRESS_TAIL_LINE_RE.test(next) || /@|https?:\/\/|www\./iu.test(next)) break;
    if (anchorIsJpPostcodeOnly && step === 0) {
      const nextJpClean = next.replace(JP_ADDR_LABEL_PREFIX_RE, '').normalize('NFKC').trim();
      if (nextJpClean.length <= 120 && JP_PREFECTURE_RE.test(nextJpClean)) {
        end += 1;
        break;
      }
    }
    if (next.length > 48) break;
    const cc = !/\d/u.test(next) ? explicitCountryCode(next) : undefined;
    if (cc && next.length <= 28) {
      end += 1;
      break;
    }
    if (step === 0 && (isUkCounty(next) || CA_PROVINCES.has(next.toLowerCase()) || AU_STATE_NAMES.has(next.toLowerCase()) || lookupTurkishProvince(next))) {
      end += 1;
      continue;
    }
    break;
  }

  // A full inline or comma_line that already includes street+city+postcode does not need upward expansion
  if (lineNamesForeignCompany(anchorLine, companyName, getCompanyNorm)) return undefined;
  if (anchorIdx > 0 && FOREIGN_RELATION_LINE_RE.test(lines[anchorIdx - 1]!)) return undefined;
  if (anchorIsJpStrong) {
    if (JP_PREFECTURE_RE.test(anchorJpClean) && anchorIdx > 0) {
      const prevJpClean = lines[anchorIdx - 1]!.replace(JP_ADDR_LABEL_PREFIX_RE, '').normalize('NFKC').trim();
      if (/^〒[ \t]?\d{3}-?\d{4}$/u.test(prevJpClean)) start = anchorIdx - 1;
    }
    return lines.slice(start, end + 1).join('\n');
  }
  if (anchorKind === 'inline_full') {
    return lines.slice(start, end + 1).join('\n');
  }
  const prevBeforeAnchorIsBuildingOrStreet =
    anchorIdx > 0 &&
    !NON_ADDRESS_TAIL_LINE_RE.test(lines[anchorIdx - 1]!) &&
    !PROSE_DESCRIPTION_RE.test(lines[anchorIdx - 1]!) &&
    !/@|https?:\/\/|www\./iu.test(lines[anchorIdx - 1]!) &&
    !isCompanyLineForWindow(lines[anchorIdx - 1]!, companyName, getCompanyNorm) &&
    (BUILDING_OR_PARK_CLAUSE_RE.test(lines[anchorIdx - 1]!) || looksLikeStreetLineWithNumber(lines[anchorIdx - 1]!));
  if (
    anchorKind === 'comma_line' &&
    !anchorLine.startsWith(',') &&
    !prevBeforeAnchorIsBuildingOrStreet &&
    anchorLine.split(',').length >= 2 &&
    (BUILDING_OR_PARK_CLAUSE_RE.test(anchorLine) || /\d/u.test(anchorLine.split(',')[0]!))
  ) {
    return lines.slice(start, end + 1).join('\n');
  }

  // Extend upward up to 4 lines to collect locality, street, and building/unit lines while stopping cleanly at company/header/prose/person lines
  let hasStreetWithNum = anchorKind === 'comma_line' && !anchorLine.startsWith(',') && looksLikeStreetLineWithNumber(anchorLine);
  let hasStreetKeyword = anchorKind === 'comma_line' && !anchorLine.startsWith(',') && BUILDING_OR_PARK_CLAUSE_RE.test(anchorLine);
  let onlyPoBoxSoFar = false;

  for (let j = anchorIdx - 1; j >= Math.max(0, anchorIdx - 4); j -= 1) {
    const prev = lines[j]!;
    if (!prev || prev.length > 100) break;
    if (lineNamesForeignCompany(prev, companyName, getCompanyNorm)) return undefined;
    if (NON_ADDRESS_TAIL_LINE_RE.test(prev) || NON_POSTCODE_PREFIX_RE.test(prev) || PROSE_DESCRIPTION_RE.test(prev)) break;
    if (/@|https?:\/\/|www\./iu.test(prev)) break;
    if (SECTION_OR_CONTACT_HEADER_LINE_RE.test(prev)) break;
    if (isCompanyLineForWindow(prev, companyName, getCompanyNorm)) break;
    if (detectPostalAnchorLine(lines, j, false)) break;

    const prevNumStreet = looksLikeStreetLineWithNumber(prev);
    const prevBuildingOrStreet = BUILDING_OR_PARK_CLAUSE_RE.test(prev);
    const prevIsPoBox = /^(?:postfach|case\s+postale|casella\s+postale|p\.?\s*o\.?\s*box|box|b\.?p\.?|postbus|postboks)\s+\S/iu.test(prev);

    if (hasStreetWithNum) {
      if (prevBuildingOrStreet || (onlyPoBoxSoFar && prevNumStreet)) {
        start = j;
        onlyPoBoxSoFar = false;
        continue;
      }
      break;
    }

    if (prevNumStreet) {
      start = j;
      hasStreetWithNum = true;
      hasStreetKeyword = true;
      onlyPoBoxSoFar = prevIsPoBox;
      continue;
    }
    if (prevBuildingOrStreet) {
      start = j;
      hasStreetKeyword = true;
      continue;
    }
    if (!hasStreetKeyword && (anchorKind === 'postcode_only' || j === anchorIdx - 1) && isShortLocalityLine(prev, companyName, getCompanyNorm)) {
      start = j;
      continue;
    }
    if (hasStreetKeyword && j > 0 && BUILDING_OR_PARK_CLAUSE_RE.test(lines[j - 1]!) && isShortLocalityLine(prev, companyName, getCompanyNorm)) {
      start = j;
      continue;
    }
    break;
  }

  if (start > 0 && lineNamesForeignCompany(lines[start - 1]!, companyName, getCompanyNorm)) {
    return undefined;
  }

  const slice = lines.slice(start, end + 1);
  if (slice.length === 0) return undefined;
  // A bare postcode_only line with no surrounding locality/street/country is too weak to emit
  if (anchorKind === 'postcode_only' && slice.length === 1) return undefined;
  return slice.join('\n');
}

/** Bounded subtree length & digit probe: exits early on deep/large wrapper trees in O(maxNodes). */
function probeCompactBlock(el: Element, maxChars = 500, maxNodes = 64): { len: number; hasDigit: boolean } | undefined {
  let len = 0;
  let nodes = 0;
  let hasDigit = false;
  const stack: Node[] = [el];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    nodes += 1;
    if (nodes > maxNodes) return undefined;
    if (cur.nodeType === 3) {
      const txt = cur.textContent ?? '';
      len += txt.length;
      if (len > maxChars) return undefined;
      if (!hasDigit && /\d/u.test(txt)) hasDigit = true;
    } else if (cur.nodeType === 1) {
      const childEl = cur as Element;
      if (SKIP_TEXT_TAGS.has(childEl.localName)) continue;
      for (let c = childEl.lastChild; c; c = c.previousSibling) stack.push(c);
    }
  }
  return { len, hasDigit };
}

function hasDirectNonWhitespaceText(el: Element): boolean {
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 3 && /\S/u.test(c.textContent ?? '')) return true;
  }
  return false;
}

function findUnlabeledAddressCandidate(
  node: Element,
  ownedEls: readonly Element[],
  owned: (el: Element) => boolean,
  companyName: string,
  getCompanyNorm: () => string,
  fourDigitCountryContext: boolean,
  nlCountryContext: boolean,
  ieCountryContext: boolean,
  frCountryContext: boolean,
  nordicCountryContext: boolean,
  checkBudget?: () => void,
): string | undefined {
  const isInsideDialogOrQuote = (el: Element): boolean => {
    for (let anc: Element | null = el; anc && anc !== node; anc = anc.parentElement) {
      const tag = anc.localName;
      if (tag === 'blockquote' || anc.classList.contains('modal') || anc.getAttribute('role') === 'dialog') {
        return true;
      }
    }
    return false;
  };

  const hasForeignPrecedingSibling = (el: Element): boolean => {
    let prev = el.previousElementSibling;
    for (let step = 0; step < 2 && prev; step += 1, prev = prev.previousElementSibling) {
      const txt = (prev.textContent ?? '').replace(/\s+/gu, ' ').trim();
      if (!txt) continue;
      if (lineNamesForeignCompany(txt, companyName, getCompanyNorm)) return true;
      // Stop climbing past a heading or own company line
      if (/^h[1-6]$/u.test(prev.localName)) break;
    }
    return false;
  };

  // Phase 6a: Compact owned block elements (deepest/most-specific first by scanning compact blocks <= 500 chars)
  const blockCandidates: Array<{ el: Element; textLen: number }> = [];
  for (let idx = 0; idx < ownedEls.length; idx += 1) {
    if (checkBudget && (idx & 63) === 0) checkBudget();
    const el = ownedEls[idx]!;
    const tag = el.localName;
    if (tag !== 'p' && tag !== 'div' && tag !== 'li' && tag !== 'dd' && tag !== 'td' && tag !== 'figcaption' && tag !== 'pre') continue;
    // Skip pure single-child wrapper divs so deep layout nesting cannot trigger O(N*depth) scans.
    if (tag === 'div' && el.children.length === 1 && !hasDirectNonWhitespaceText(el)) continue;
    if (isInsideDialogOrQuote(el)) continue;
    const probed = probeCompactBlock(el, 500, 64);
    if (!probed || probed.len < 8) continue;
    if (!probed.hasDigit && !(ieCountryContext && ((el.textContent ?? '').includes(' - ') || /\b(?:co\.?|county)\s+[a-z]/iu.test(el.textContent ?? '')))) continue;
    blockCandidates.push({ el, textLen: probed.len });
  }
  blockCandidates.sort((a, b) => a.textLen - b.textLen);

  for (const { el } of blockCandidates) {
    checkBudget?.();
    if (hasForeignPrecedingSibling(el)) continue;
    const lines = elementLines(el, undefined, undefined, owned, checkBudget)
      .split('\n')
      .map((l) => l.replace(/\s+/gu, ' ').trim())
      .filter(Boolean);
    if (lines.length === 0 || lines.length > 14) continue;
    // Prefer stronger postal anchors over mid-line inline_full anchors within the same block.
    for (const preferInline of [false, true]) {
      for (let i = 0; i < lines.length; i += 1) {
        const kind = detectPostalAnchorLine(lines, i, fourDigitCountryContext, nlCountryContext, ieCountryContext, frCountryContext);
        if (!kind || (kind === 'inline_full') !== preferInline) continue;
        const slice = extractAnchoredAddressSlice(lines, i, kind, companyName, getCompanyNorm);
        if (slice) {
          let outSlice = slice;
          const sliceLines = outSlice.split('\n');
          // If Phase 6a matched a 1-line postcode+city block with no street, prepend an immediately preceding owned street sibling.
          if (sliceLines.length === 1 && kind === 'strong' && !BUILDING_OR_PARK_CLAUSE_RE.test(sliceLines[0]!) && !sliceLines[0]!.includes(',')) {
            const prevSib = el.previousElementSibling;
            if (prevSib && owned(prevSib) && !isInsideDialogOrQuote(prevSib) && !hasForeignPrecedingSibling(prevSib)) {
              const prevLines = elementLines(prevSib, undefined, undefined, owned, checkBudget)
                .split('\n')
                .map((l) => l.replace(/\s+/gu, ' ').trim())
                .filter(Boolean);
              const prevTxt = prevLines.join('\n');
              if (
                prevTxt.length >= 4 &&
                prevTxt.length <= 140 &&
                prevLines.length <= 3 &&
                prevLines.some((l) => looksLikeStreetLineWithNumber(l) || BUILDING_OR_PARK_CLAUSE_RE.test(l))
              ) {
                outSlice = `${prevTxt}\n${outSlice}`;
              }
            }
          }
          const lastSliceLine = outSlice.split('\n').pop() ?? '';
          const hasTrailingCountry = !/\d/u.test(lastSliceLine) && Boolean(explicitCountryCode(lastSliceLine));
          if (!hasTrailingCountry) {
            const nextSib = el.nextElementSibling;
            if (nextSib && owned(nextSib) && !isInsideDialogOrQuote(nextSib)) {
              const sibText = (nextSib.textContent ?? '').replace(/\s+/gu, ' ').trim();
              if (sibText.length >= 2 && sibText.length <= 36 && !/\d/u.test(sibText) && explicitCountryCode(sibText)) {
                return `${outSlice}\n${sibText}`;
              }
            }
          }
          return outSlice;
        }
      }
    }
  }

  // Phase 6b: Cross-element postal-code-anchored window over card lines (preserve foreign-relation intro lines so third-party address blocks are rejected)
  checkBudget?.();
  const cardText = elementLines(
    node,
    undefined,
    undefined,
    (el) => {
      if (el.localName === 'blockquote' || el.classList.contains('modal') || el.getAttribute('role') === 'dialog') {
        return false;
      }
      if (owned(el)) return true;
      const txt = (el.textContent ?? '').replace(/\s+/gu, ' ').trim();
      return txt.length <= 160 && FOREIGN_RELATION_LINE_RE.test(txt);
    },
    checkBudget,
  );
  if (!/[\d０-９]/u.test(cardText) && !(ieCountryContext && (cardText.includes(' - ') || /\b(?:co\.?|county)\s+[a-z]/iu.test(cardText)))) return undefined;
  const cardLines = cardText
    .split('\n')
    .map((l) => l.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  for (const preferInline of [false, true]) {
    for (let i = 0; i < cardLines.length; i += 1) {
      const kind = detectPostalAnchorLine(cardLines, i, fourDigitCountryContext, nlCountryContext, ieCountryContext, frCountryContext);
      if (!kind || (kind === 'inline_full') !== preferInline) continue;
      const slice = extractAnchoredAddressSlice(cardLines, i, kind, companyName, getCompanyNorm);
      if (slice) return slice;
    }
  }
  // Phase 6c: Nordic compact "<Street+Number/PO Box> / <Capitalized City or Country>" (or standalone Finnish street+number) without postal code
  if (nordicCountryContext) {
    const nordicSlashRe =
      /^(?:(?:PL|PB|Box|Postboks)\s+\d{1,6}|[\p{Lu}][\p{L}\s.'’-]{2,55}\s+\d{1,5}(?:\s*[-–—]\s*\d{1,5})?(?:\s?[A-Za-z])?)\s*\/\s*([\p{Lu}][\p{L}\s.'’,-]{1,40})$/u;
    for (const line of cardLines) {
      if (line.length < 7 || line.length > 120 || line.includes(':') || /@|https?:\/\/|www\./iu.test(line) || NON_ADDRESS_TAIL_LINE_RE.test(line)) continue;
      const m = nordicSlashRe.exec(line);
      if (m && !/\d/u.test(m[1]!) && !NORDIC_NON_CITY_ROLE_RE.test(m[1]!.trim()) && !isCompanyLineForWindow(line, companyName, getCompanyNorm)) {
        return line;
      }
    }
    const fiStreetOnlyRe = /^[\p{Lu}][\p{L}\s.'’-]{2,45}(?:katu|tie|kuja|polku|väylä|raitti|taival|ranta|bulevardi|luoma|kallio|rinne|kaari|mäki)\s+\d{1,5}(?:\s*[-–—]\s*\d{1,5})?(?:\s?[A-Za-z])?$/u;
    for (const line of cardLines) {
      if (line.length < 6 || line.length > 65 || line.includes(':') || /@|https?:\/\/|www\./iu.test(line) || NON_ADDRESS_TAIL_LINE_RE.test(line)) continue;
      if (fiStreetOnlyRe.test(line) && !isCompanyLineForWindow(line, companyName, getCompanyNorm)) {
        return line;
      }
    }
  }
  return undefined;
}

function normContainsToken(haystack: string, needle: string): boolean {
  const hayNorm = foldTurkish(haystack).replace(/[^a-z0-9]+/gu, ' ').trim();
  const needleNorm = foldTurkish(needle).replace(/[^a-z0-9]+/gu, ' ').trim();
  if (!needleNorm) return true;
  if (` ${hayNorm} `.includes(` ${needleNorm} `)) return true;
  if (/\d/u.test(needleNorm)) {
    const hayCompact = hayNorm.replace(/\s+/gu, '');
    const needleCompact = needleNorm.replace(/\s+/gu, '');
    if (needleCompact.length >= 4 && hayCompact.includes(needleCompact)) return true;
  }
  return false;
}

const LABEL_TAGS_FOR_ADDR = new Set(['dt', 'th', 'strong', 'b', 'label', 'td']);
const MAP_MARKER_CLASS_RE = /(?:map-marker|map-pin|location-dot|icon-location|fa-map-marker|fa-location)/iu;
const LABEL_OR_TITLE_CLASS_RE = /(?:label|title)/iu;
const ADDR_BOX_CLASS_RE = /(?:^|\s)(?:address|member-address|company-address|adr|cn-address|address-block)(?=$|\s)/u;
const MEMBER_COUNTRY_CLASS_RE = /(?:^|\s)member-country(?=$|\s)/u;

export interface ExtractedDirectoryCardAddressResult {
  address?: DirectoryAddress;
  rawCandidate?: string;
  parseOptions?: ParseDirectoryCardAddressOptions;
}

/** Extract and parse the member's full address, also returning raw candidate & options for optional async refinement. */
export function extractDirectoryCardAddressWithContext(
  options: ExtractDirectoryCardAddressOptions,
): ExtractedDirectoryCardAddressResult {
  const { node, pageUrl, owned, companyName, modalAddressBlock, phoneCountryHint, secretariatFingerprints, checkBudget } = options;
  checkBudget?.();
  let cachedCompanyNorm = options.companyNorm;
  const getCompanyNorm = () => (cachedCompanyNorm ??= normalizeCompanyName(companyName));
  const catalogSingleCountry = options.catalogSingleCountry !== undefined
    ? (options.catalogSingleCountry ?? undefined)
    : (() => {
        const directory = findAssociationDirectoryByDomain(pageUrl);
        return directory?.internationalMembers === false && directory.countryIso !== 'EU'
          ? directory.countryIso
          : undefined;
      })();
  const pageTldCountryHint = extractPageTldCountry(pageUrl);
  const pageLangHint = node.ownerDocument?.documentElement?.getAttribute('lang')?.trim() || undefined;

  const ownedEls: readonly Element[] = options.ownedElements ?? (() => {
    const acc: Element[] = [];
    const walk = (cur: Element) => {
      for (let child = cur.firstElementChild; child; child = child.nextElementSibling) {
        if (SKIP_TEXT_TAGS.has(child.localName)) continue;
        if (owned(child)) acc.push(child);
        walk(child);
      }
    };
    walk(node);
    return acc;
  })();

  const explicitCountryAttr =
    node.getAttribute('data-country') ??
    node.getAttribute('data-country-name') ??
    ownedEls.find((el) => {
      const cls = el.getAttribute('class');
      return Boolean((cls && MEMBER_COUNTRY_CLASS_RE.test(cls)) || el.getAttribute('itemprop') === 'addressCountry');
    })?.textContent ??
    undefined;

  let rawCandidate: string | undefined;
  let fallbackStreet: string | undefined;
  let fallbackCombinedLocality: string | undefined;
  let fallbackCity: string | undefined;
  let fallbackRegion: string | undefined;
  let fallbackPostalCode: string | undefined;
  let explicitCountry = explicitCountryAttr;

  const allowNordicBy =
    pageTldCountryHint === 'DK' ||
    pageTldCountryHint === 'NO' ||
    catalogSingleCountry === 'DK' ||
    catalogSingleCountry === 'NO' ||
    Boolean(pageLangHint && /^(?:da|nb|nn|no)\b/iu.test(pageLangHint));
  const allowRomanceCp =
    Boolean(pageTldCountryHint && ['ES', 'FR', 'IT', 'MX', 'PT', 'AR', 'BE', 'CH'].includes(pageTldCountryHint)) ||
    Boolean(catalogSingleCountry && ['ES', 'FR', 'IT', 'MX', 'PT', 'AR', 'BE', 'CH'].includes(catalogSingleCountry)) ||
    Boolean(pageLangHint && /^(?:es|fr|it|pt)\b/iu.test(pageLangHint));
  const allowItalianCap =
    pageTldCountryHint === 'IT' ||
    catalogSingleCountry === 'IT' ||
    Boolean(pageLangHint && /^it\b/iu.test(pageLangHint));

  const isWeakLabeledAddressValid = (val: string): boolean => {
    if (TRADE_SHOW_BOOTH_RE.test(val) && !/\b\d{4,5}\b/u.test(val) && !UK_FULL_POSTCODE_RE.test(val) && !CA_POSTCODE_RE.test(val)) {
      return false;
    }
    if (PROSE_DESCRIPTION_RE.test(val)) return false;
    const probe = parseDirectoryCardAddress(val, {
      companyName,
      companyNorm: options.companyNorm,
      explicitCountry,
      phoneCountryHint,
      catalogSingleCountry,
      pageTldCountryHint,
      pageLangHint,
    });
    if (!probe) return false;
    return Boolean(probe.postalCode || (probe.country && probe.city) || (probe.streetNumber && probe.city));
  };

  // 1) Table row (`<tr>` card): collect aligned address columns and deduplicate companion city/postcode/region already present in Address/Combined
  if (node.localName === 'tr') {
    const cells = [...node.children].filter((c) => c.localName === 'td' || c.localName === 'th');
    const rowHasColspan = cells.some((c) => Number(c.getAttribute('colspan') || 1) > 1);
    const table = !rowHasColspan ? node.closest('table') : null;
    const headers: readonly string[] = table
      ? (options.tableHeadersCache?.get(table) ?? (() => {
          const headerCells = getDirectoryTableHeaderCells(table);
          const computed = headerCells.some((h) => Number(h.getAttribute('colspan') || 1) > 1)
            ? []
            : headerCells.map((h) => foldTurkish((h.textContent ?? '').replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '').replace(/\s+/gu, ' ').trim()));
          options.tableHeadersCache?.set(table, computed);
          return computed;
        })())
      : [];
    if (headers.length > 0) {
      type ColKind = 'address' | 'street' | 'combined' | 'city' | 'region' | 'postcode' | 'country';
      const cols: Array<{ kind: ColKind; val: string; flatVal: string; isLocation: boolean }> = [];
      headers.forEach((rawHeader, idx) => {
        const h = foldTurkish(rawHeader);
        const cell = cells[idx];
        if (!cell || !owned(cell)) return;
        const val = elementLines(cell, undefined, undefined, owned, checkBudget).trim();
        if (!val) return;
        const flatVal = val.replace(/\s+/gu, ' ').trim();
        const mlKind = classifyDirectoryLabel(rawHeader, {
          tableHeader: true,
          allowNordicBy,
          allowRomanceCp: true,
          pageLangHint,
          pageTldCountryHint,
          valueHint: flatVal,
        });
        if (mlKind === 'fax' || mlKind === 'phone' || mlKind === 'email' || mlKind === 'website' || mlKind === 'person' || mlKind === 'title' || mlKind === 'company') {
          return;
        }
        if (ADDRESS_FIELD_LABEL_RE.test(h) || mlKind === 'address') {
          const isLocation = /^(?:location|standort)\s*[:\-–—]?$/iu.test(h);
          if (isLocation && TRADE_SHOW_BOOTH_RE.test(flatVal) && !/\b\d{4,5}\b/u.test(flatVal) && !UK_FULL_POSTCODE_RE.test(flatVal)) {
            return;
          }
          cols.push({ kind: 'address', val, flatVal, isLocation });
        } else if (STREET_FIELD_LABEL_RE.test(h) || mlKind === 'street') {
          cols.push({ kind: 'street', val, flatVal, isLocation: false });
          fallbackStreet ??= flatVal;
        } else if (isCombinedLocalityLabel(h)) {
          cols.push({ kind: 'combined', val, flatVal, isLocation: false });
          fallbackCombinedLocality ??= flatVal;
        } else if (isCityFieldLabel(h, allowNordicBy) || mlKind === 'city') {
          cols.push({ kind: 'city', val, flatVal, isLocation: false });
          fallbackCity ??= flatVal;
        } else if (REGION_FIELD_LABEL_RE.test(h) || mlKind === 'region') {
          if (isNonGeoStatusOrMacroRegion(flatVal)) return;
          cols.push({ kind: 'region', val, flatVal, isLocation: false });
          fallbackRegion ??= flatVal;
        } else if (isPostcodeFieldLabel(h, true, flatVal, allowItalianCap) || (mlKind === 'postalCode' && isPlausiblePostalCodeValue(flatVal))) {
          cols.push({ kind: 'postcode', val, flatVal, isLocation: false });
          fallbackPostalCode ??= flatVal;
        } else if (COUNTRY_FIELD_LABEL_RE.test(h) || mlKind === 'country') {
          if (!explicitCountryCode(flatVal)) return;
          cols.push({ kind: 'country', val, flatVal, isLocation: false });
          explicitCountry ??= flatVal;
        }
      });
      const nonCountryCols = cols.filter((c) => c.kind !== 'country');
      const onlyMacroRegion =
        nonCountryCols.length === 1 &&
        nonCountryCols[0]!.kind === 'region' &&
        MACRO_REGION_ONLY_RE.test(nonCountryCols[0]!.flatVal);
      if (onlyMacroRegion) {
        fallbackRegion = undefined;
      } else if (nonCountryCols.length > 0) {
        const addrCol = cols.find((c) => c.kind === 'address');
        const combinedCol = cols.find((c) => c.kind === 'combined');
        const tableAddrParts: string[] = [];
        if (addrCol) {
          // Only deduplicate a companion column when parsing the Address column itself already extracts that same field,
          // so dirty street cells (e.g. "Avda. de Vigo, 10" or "Barrio Portela s/n, 36416 (Mos)") keep their structured columns.
          const hasCompanionLocality = cols.some((c) => c !== addrCol && (c.kind === 'city' || c.kind === 'postcode' || c.kind === 'region'));
          const addrProbe = hasCompanionLocality
            ? parseDirectoryCardAddress(addrCol.val, {
                companyName,
                companyNorm: options.companyNorm,
                explicitCountry,
                phoneCountryHint,
                catalogSingleCountry,
                pageTldCountryHint,
                pageLangHint,
              })
            : undefined;
          const matchesField = (extracted: string | undefined, colVal: string): boolean => {
            if (!extracted) return false;
            return normContainsToken(extracted, colVal) && normContainsToken(colVal, extracted);
          };
          tableAddrParts.push(addrCol.val);
          for (const col of cols) {
            if (col === addrCol) continue;
            if (col.kind === 'city' && matchesField(addrProbe?.city, col.flatVal)) continue;
            if (col.kind === 'postcode' && matchesField(addrProbe?.postalCode, col.flatVal)) continue;
            if (col.kind === 'region' && matchesField(addrProbe?.region, col.flatVal)) continue;
            if (col.kind === 'country' && normContainsToken(addrCol.flatVal, col.flatVal)) continue;
            tableAddrParts.push(col.val);
          }
        } else {
          for (const col of cols) {
            if (
              combinedCol &&
              col !== combinedCol &&
              (col.kind === 'city' || col.kind === 'region' || col.kind === 'postcode') &&
              normContainsToken(combinedCol.flatVal, col.flatVal)
            ) {
              continue;
            }
            tableAddrParts.push(col.val);
          }
        }
        if (tableAddrParts.length > 0) {
          rawCandidate = tableAddrParts.join('\n');
        }
      }
    }
  }

  // 2) Same-card modal address section (e.g. Bootstrap modal with <h2>Address</h2>)
  if (!rawCandidate && modalAddressBlock) {
    rawCandidate = elementLines(modalAddressBlock, undefined, ADDRESS_FIELD_LABEL_RE, undefined, checkBudget);
  }

  // 3) Schema.org microdata
  if (!rawCandidate) {
    const micro = ownedEls.find((el) =>
      el.getAttribute('itemprop') === 'address' ||
      /\/PostalAddress$/iu.test(el.getAttribute('itemtype') ?? ''),
    );
    if (micro) {
      let streetAddress: string | undefined;
      let locality: string | undefined;
      let region: string | undefined;
      let postal: string | undefined;
      let country: string | undefined;
      for (const el of ownedEls) {
        if (!micro.contains(el)) continue;
        const prop = el.getAttribute('itemprop');
        if (prop === 'streetAddress') streetAddress ??= elementLines(el, undefined, undefined, owned, checkBudget).replace(/\s+/gu, ' ').trim();
        else if (prop === 'addressLocality') locality ??= el.textContent?.trim();
        else if (prop === 'addressRegion') region ??= el.textContent?.trim();
        else if (prop === 'postalCode') postal ??= el.textContent?.trim();
        else if (prop === 'addressCountry') country ??= el.textContent?.trim();
      }
      if (streetAddress && (locality || region || postal)) {
        // Strip redundant trailing locality duplicated inside streetAddress in O(n) time (no regex backtracking)
        let cleanStreet = streetAddress;
        if (locality && locality.length >= 2) {
          const locTrim = locality.trim();
          const trimmedEnd = cleanStreet.trimEnd();
          if (locTrim.length >= 2 && trimmedEnd.length > locTrim.length) {
            const tail = trimmedEnd.slice(trimmedEnd.length - locTrim.length);
            if (tail.toLowerCase() === locTrim.toLowerCase()) {
              let cut = trimmedEnd.length - locTrim.length;
              let sepCount = 0;
              while (cut > 0) {
                const ch = trimmedEnd[cut - 1]!;
                if (ch === ',' || ch === ';' || ch === '-' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
                  cut -= 1;
                  sepCount += 1;
                } else {
                  break;
                }
              }
              if (sepCount > 0 && cut >= 3) {
                const candidate = trimmedEnd.slice(0, cut).trim();
                if (candidate.length >= 3) cleanStreet = candidate;
              }
            }
          }
        }
        rawCandidate = [cleanStreet, locality, region, postal, country].filter(Boolean).join('\n');
      } else {
        rawCandidate = elementLines(micro, undefined, undefined, owned, checkBudget);
      }
      fallbackCity ??= locality;
      fallbackRegion ??= region;
      fallbackPostalCode ??= postal;
      explicitCountry ??= country;
    }
  }

  // 3b) Inline multilingual multi-label splitting (e.g. "Regione: Piemonte Provincia: TO Città: Torino CAP: 10121 Indirizzo: Via ...")
  // Handles multiple "Label: Value" pairs on the same line or concatenated without whitespace, and strips trailing Fax/Tel/Email labels.
  // Skip when the card already provides a clean dedicated <address> / .address container without colons (handled directly by Phase 5).
  const hasCleanDedicatedAddressEl =
    !rawCandidate &&
    node.localName !== 'tr' &&
    ownedEls.some((el) => {
      const isDedicated =
        el.localName === 'address' ||
        (() => {
          const cls = el.getAttribute('class');
          return Boolean(cls && ADDR_BOX_CLASS_RE.test(cls));
        })();
      if (!isDedicated) return false;
      const txt = (el.textContent ?? '').trim();
      return txt.length >= 8 && !/[:：]/u.test(txt);
    });
  if (!rawCandidate && !hasCleanDedicatedAddressEl && node.localName !== 'tr') {
    const inlineAddrSources: string[] = [];
    const seenInlineBlocks = new Set<string>();
    const rootsForInline: Element[] = [node, ...(options.extraRoots ?? [])];
    for (const r of rootsForInline) {
      const text = elementLines(r, undefined, undefined, owned, checkBudget);
      if (text && /[:：]/u.test(text)) {
        const compact = text.slice(0, 1800);
        if (!seenInlineBlocks.has(compact)) {
          seenInlineBlocks.add(compact);
          inlineAddrSources.push(compact);
        }
      }
    }
    let inlineStreet: string | undefined;
    let inlineAddress: string | undefined;
    let inlineCity: string | undefined;
    let inlinePostal: string | undefined;
    let inlineRegion: string | undefined;
    let inlineProvince: string | undefined;
    let inlineCountry: string | undefined;
    let addrFieldKinds = 0;

    for (const src of inlineAddrSources) {
      const fields = splitInlineMultilingualFields(src, {
        allowNordicBy,
        allowRomanceCp,
        pageLangHint,
        pageTldCountryHint,
      });
      if (fields.length === 0) continue;
      const addrFields = fields.filter((f) =>
        f.kind === 'address' || f.kind === 'street' || f.kind === 'postalCode' ||
        f.kind === 'city' || f.kind === 'region' || f.kind === 'country',
      );
      if (addrFields.length < 2 && !(addrFields.length === 1 && fields.length >= 2)) continue;
      for (const f of addrFields) {
        const cleanVal = f.kind === 'address'
          ? f.value
              .split('\n')
              .map((line) => line.replace(/[ \t]+/gu, ' ').trim())
              .filter(Boolean)
              .join('\n')
          : f.value.replace(/\s+/gu, ' ').trim();
        if (!cleanVal || cleanVal.length > 220) continue;
        if (f.kind === 'street' && !inlineStreet) {
          inlineStreet = cleanVal;
          addrFieldKinds += 1;
        } else if (f.kind === 'address' && !inlineAddress) {
          const isLocationLabel = /^(?:location|standort|ubicación|ubicacion|localisation|localização|localizacao)$/iu.test(f.label);
          if (isLocationLabel && TRADE_SHOW_BOOTH_RE.test(cleanVal) && !/\b\d{4,5}\b/u.test(cleanVal) && !UK_FULL_POSTCODE_RE.test(cleanVal) && !CA_POSTCODE_RE.test(cleanVal)) {
            continue;
          }
          inlineAddress = cleanVal;
          addrFieldKinds += 1;
        } else if (f.kind === 'postalCode' && !inlinePostal) {
          if (!isPlausiblePostalCodeValue(cleanVal)) continue;
          inlinePostal = cleanVal;
          addrFieldKinds += 1;
        } else if (f.kind === 'city' && !inlineCity) {
          if (isNonGeoStatusOrMacroRegion(cleanVal)) continue;
          inlineCity = cleanVal;
          addrFieldKinds += 1;
        } else if (f.kind === 'region') {
          if (isNonGeoStatusOrMacroRegion(cleanVal)) continue;
          if (/^prov/iu.test(f.label)) {
            if (!inlineProvince) { inlineProvince = cleanVal; addrFieldKinds += 1; }
          } else if (!inlineRegion) {
            inlineRegion = cleanVal;
            addrFieldKinds += 1;
          }
        } else if (f.kind === 'country' && !inlineCountry) {
          if (!explicitCountryCode(cleanVal)) continue;
          inlineCountry = cleanVal;
          addrFieldKinds += 1;
        }
      }
      if (addrFieldKinds >= 2) break;
    }

    const bestInlineRegion = inlineProvince ?? inlineRegion;
    if (addrFieldKinds >= 2 && (inlineAddress || inlineStreet || inlinePostal || inlineCity)) {
      const stripRedundantCityTail = (streetVal: string | undefined): string | undefined => {
        if (!streetVal || !inlineCity || inlineCity.length < 2) return streetVal;
        let trimmed = streetVal.trimEnd();
        // Strip optional trailing " - Region" (bounded to last 32 chars, strictly O(1) anchored check)
        const tailWinStart = Math.max(0, trimmed.length - 32);
        const tailWin = trimmed.slice(tailWinStart);
        const lastDash = Math.max(tailWin.lastIndexOf('-'), tailWin.lastIndexOf('–'), tailWin.lastIndexOf('—'));
        if (lastDash >= 0) {
          const afterDash = tailWin.slice(lastDash + 1).trim();
          if (/^[\p{L}][\p{L}\s]{1,23}$/u.test(afterDash)) {
            trimmed = trimmed.slice(0, tailWinStart + lastDash).trimEnd();
          }
        }
        // Strip optional trailing " (XX)" 2-letter province code (strictly O(1))
        if (trimmed.length >= 5 && trimmed.endsWith(')') && /^\([A-Z]{2}\)$/u.test(trimmed.slice(-4))) {
          trimmed = trimmed.slice(0, -4).trimEnd();
        }
        const cityTrim = inlineCity.trim();
        if (trimmed.length > cityTrim.length && trimmed.slice(trimmed.length - cityTrim.length).toLowerCase() === cityTrim.toLowerCase()) {
          let cut = trimmed.length - cityTrim.length;
          let sepCount = 0;
          while (cut > 0) {
            const ch = trimmed[cut - 1]!;
            if (ch === ',' || ch === ';' || ch === '-' || ch === ' ' || ch === '\t') {
              cut -= 1;
              sepCount += 1;
            } else {
              break;
            }
          }
          if (sepCount > 0 && cut >= 4) {
            const stripped = trimmed.slice(0, cut).trim();
            if (stripped.length >= 4) return stripped;
          }
        }
        return streetVal;
      };
      const cleanInlineAddress = stripRedundantCityTail(inlineAddress);
      const cleanInlineStreet = stripRedundantCityTail(inlineStreet);
      if (cleanInlineStreet) fallbackStreet ??= cleanInlineStreet;
      if (inlinePostal) {
        const brPc = BR_POSTCODE_RE.exec(inlinePostal);
        if (brPc) {
          fallbackPostalCode ??= `${brPc[1]!}${brPc[2]!}-${brPc[3]!.trim()}`;
        } else if (inlinePostal.length <= 16 && !/\s+\p{Lu}\p{Ll}/u.test(inlinePostal)) {
          fallbackPostalCode ??= inlinePostal;
        }
      }
      if (inlineCity) fallbackCity ??= inlineCity;
      if (bestInlineRegion) fallbackRegion ??= bestInlineRegion;
      if (inlineCountry) explicitCountry ??= inlineCountry;
      const orderedParts: string[] = [];
      if (cleanInlineAddress && cleanInlineStreet && cleanInlineAddress !== cleanInlineStreet) {
        orderedParts.push(cleanInlineAddress, cleanInlineStreet);
      } else if (cleanInlineAddress) {
        orderedParts.push(cleanInlineAddress);
      } else if (cleanInlineStreet) {
        orderedParts.push(cleanInlineStreet);
      }
      const inlineAddrProbe = cleanInlineAddress && (inlineCity || inlinePostal || bestInlineRegion)
        ? parseDirectoryCardAddress(cleanInlineAddress, {
            companyName,
            companyNorm: options.companyNorm,
            explicitCountry: inlineCountry ?? explicitCountry,
            phoneCountryHint,
            catalogSingleCountry,
            pageTldCountryHint,
            pageLangHint,
          })
        : undefined;
      const addrAlreadyHasCity = Boolean(inlineAddrProbe?.city && inlineCity && foldTurkish(inlineAddrProbe.city) === foldTurkish(inlineCity));
      const addrAlreadyHasPostal = Boolean(inlineAddrProbe?.postalCode && inlinePostal && inlineAddrProbe.postalCode.replace(/\s+/gu, '') === inlinePostal.replace(/\s+/gu, ''));
      const addrAlreadyHasRegion = Boolean(
        inlineAddrProbe?.region &&
        bestInlineRegion &&
        (foldTurkish(inlineAddrProbe.region) === foldTurkish(bestInlineRegion) ||
          US_STATE_NAMES.get(bestInlineRegion.toLowerCase()) === inlineAddrProbe.region.toUpperCase() ||
          CA_PROVINCES.get(bestInlineRegion.toLowerCase()) === inlineAddrProbe.region.toUpperCase()),
      );
      const isUsLabeledTuple = Boolean(
        !inlineCountry &&
        bestInlineRegion &&
        inlinePostal &&
        /^\d{5}(?:-\d{4})?$/u.test(inlinePostal) &&
        (US_STATES.has(bestInlineRegion.toUpperCase()) || US_STATE_NAMES.has(bestInlineRegion.toLowerCase())) &&
        (!pageTldCountryHint || pageTldCountryHint === 'US'),
      );
      if (isUsLabeledTuple) {
        const usLocLine = [
          addrAlreadyHasCity ? undefined : inlineCity,
          [
            addrAlreadyHasRegion ? undefined : bestInlineRegion,
            addrAlreadyHasPostal ? undefined : inlinePostal,
          ].filter(Boolean).join(' ') || undefined,
        ].filter(Boolean).join(', ');
        if (usLocLine) orderedParts.push(usLocLine);
      } else {
        const pcCity = [
          addrAlreadyHasPostal ? undefined : inlinePostal,
          addrAlreadyHasCity ? undefined : inlineCity,
        ].filter(Boolean).join(' ');
        if (pcCity) orderedParts.push(pcCity);
        if (bestInlineRegion && !addrAlreadyHasRegion) orderedParts.push(bestInlineRegion);
      }
      if (inlineCountry) orderedParts.push(inlineCountry);
      if (orderedParts.length > 0) {
        rawCandidate = orderedParts.join('\n');
      }
    } else if (addrFieldKinds === 1 && (inlineAddress || inlineStreet)) {
      const singleVal = inlineAddress ?? inlineStreet!;
      if (isWeakLabeledAddressValid(singleVal)) {
        rawCandidate = singleVal;
      }
    }
  }

  // 4) Explicit labeled rows (dt/dd, th/td, 2-cell key-value td, h2-h4 address heading, strong/b/label/span.label) inside card
  const labeledAddrParts: string[] = [];
  let hasLabeledNonCountry = false;
  for (let idx = 0; idx < ownedEls.length; idx += 1) {
    if (checkBudget && (idx & 63) === 0) checkBudget();
    const label = ownedEls[idx]!;
    const tag = label.localName;
    const isHeadingLabel = tag === 'h2' || tag === 'h3' || tag === 'h4';
    const cls = label.getAttribute('class') ?? '';
    if (!LABEL_TAGS_FOR_ADDR.has(tag) && !isHeadingLabel && !(cls && LABEL_OR_TITLE_CLASS_RE.test(cls))) continue;
    if (tag === 'td' && (node.localName === 'tr' || label.parentElement?.children.length !== 2 || label.parentElement.firstElementChild !== label)) {
      continue;
    }
    const rawLabel = (label.textContent ?? '').replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '').replace(/\s+/gu, ' ').trim();
    if (!rawLabel || rawLabel.length > 36) continue;
    const unwrappedLabel = rawLabel.startsWith('[') && rawLabel.endsWith(']') && rawLabel.length > 2
      ? rawLabel.slice(1, -1).trim()
      : rawLabel;
    const foldedLabel = foldTurkish(unwrappedLabel);
    const mlLabelKind = classifyDirectoryLabel(unwrappedLabel, {
      allowNordicBy,
      allowRomanceCp,
      pageLangHint,
      pageTldCountryHint,
    });
    if (isHeadingLabel) {
      if (!rawCandidate && (ADDRESS_FIELD_LABEL_RE.test(foldedLabel) || mlLabelKind === 'address')) {
        const val = readLabeledValue(label, node, owned, checkBudget, companyName, getCompanyNorm);
        if (val && isWeakLabeledAddressValid(val)) rawCandidate = val;
      }
      continue;
    }
    const isWeakSource = tag === 'td' || /^(?:location|standort)\s*[:\-–—]?$/iu.test(foldedLabel);
    if (ADDRESS_FIELD_LABEL_RE.test(foldedLabel) || mlLabelKind === 'address') {
      if (!rawCandidate) {
        const val = readLabeledValue(label, node, owned, checkBudget, companyName, getCompanyNorm);
        if (val && (!isWeakSource || isWeakLabeledAddressValid(val))) rawCandidate = val;
      }
    } else if (!fallbackStreet && (STREET_FIELD_LABEL_RE.test(foldedLabel) || mlLabelKind === 'street')) {
      const val = readLabeledValue(label, node, owned, checkBudget, companyName, getCompanyNorm)?.replace(/\s+/gu, ' ').trim();
      if (val) {
        fallbackStreet = val;
        labeledAddrParts.push(val);
        hasLabeledNonCountry = true;
      }
    } else if (!fallbackCombinedLocality && isCombinedLocalityLabel(foldedLabel)) {
      const val = readLabeledValue(label, node, owned, checkBudget, companyName, getCompanyNorm)?.replace(/\s+/gu, ' ').trim();
      if (val) {
        fallbackCombinedLocality = val;
        labeledAddrParts.push(val);
        hasLabeledNonCountry = true;
      }
    } else if (!fallbackCity && (isCityFieldLabel(foldedLabel, allowNordicBy) || mlLabelKind === 'city')) {
      const val = readLabeledValue(label, node, owned, checkBudget, companyName, getCompanyNorm)?.replace(/\s+/gu, ' ').trim();
      if (val) {
        fallbackCity = val;
        labeledAddrParts.push(val);
        hasLabeledNonCountry = true;
      }
    } else if (!fallbackRegion && (REGION_FIELD_LABEL_RE.test(foldedLabel) || mlLabelKind === 'region')) {
      const val = readLabeledValue(label, node, owned, checkBudget, companyName, getCompanyNorm)?.replace(/\s+/gu, ' ').trim();
      if (val && !isNonGeoStatusOrMacroRegion(val)) {
        fallbackRegion = val;
        labeledAddrParts.push(val);
        hasLabeledNonCountry = true;
      }
    } else if (!fallbackPostalCode && (POSTCODE_FIELD_LABEL_RE.test(foldedLabel) || CP_POSTCODE_LABEL_RE.test(foldedLabel) || mlLabelKind === 'postalCode')) {
      const val = readLabeledValue(label, node, owned, checkBudget, companyName, getCompanyNorm)?.replace(/\s+/gu, ' ').trim();
      if (
        val &&
        isPlausiblePostalCodeValue(val) &&
        (isPostcodeFieldLabel(foldedLabel, allowRomanceCp, val, allowItalianCap) || (mlLabelKind === 'postalCode' && !CP_POSTCODE_LABEL_RE.test(foldedLabel)))
      ) {
        fallbackPostalCode = val;
        labeledAddrParts.push(val);
        hasLabeledNonCountry = true;
      }
    } else if (!explicitCountry && (COUNTRY_FIELD_LABEL_RE.test(foldedLabel) || mlLabelKind === 'country')) {
      const val = readLabeledValue(label, node, owned, checkBudget, companyName, getCompanyNorm)?.replace(/\s+/gu, ' ').trim();
      if (val && explicitCountryCode(val)) {
        explicitCountry = val;
        labeledAddrParts.push(val);
      }
    }
  }
  if (!rawCandidate && hasLabeledNonCountry && labeledAddrParts.length > 0) {
    rawCandidate = labeledAddrParts.join('\n');
  }

  // Inline plain-text "<Label>: <Value>" fallback for locality/province when not wrapped in <strong>/<label>
  if (!fallbackRegion || !fallbackCity) {
    for (const el of ownedEls) {
      if (el.localName !== 'p' && el.localName !== 'li' && el.localName !== 'div' && el.localName !== 'span') continue;
      if (!probeCompactBlock(el, 120, 32) || el.firstElementChild) continue;
      const line = (el.textContent ?? '').replace(/\s+/gu, ' ').trim();
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0 || colonIdx > 24 || line.length > 80) continue;
      const key = foldTurkish(line.slice(0, colonIdx).trim());
      const val = line.slice(colonIdx + 1).trim();
      if (!val || isNonGeoStatusOrMacroRegion(val)) continue;
      if (!fallbackRegion && REGION_FIELD_LABEL_RE.test(key)) fallbackRegion = val;
      else if (!fallbackCity && isCityFieldLabel(key, allowNordicBy)) fallbackCity = val;
    }
  }

  // 5) Semantic address elements (including hCard .adr/.cn-address/.address-block) & map-marker containers
  if (!rawCandidate) {
    for (const el of ownedEls) {
      const cls = el.getAttribute('class');
      const isAddrTag = el.localName === 'address' || Boolean(cls && ADDR_BOX_CLASS_RE.test(cls));
      const isMarker = !isAddrTag && Boolean(cls && MAP_MARKER_CLASS_RE.test(cls));
      if (!isAddrTag && !isMarker) continue;
      const isMarkerEl = isMarker && (el.localName === 'i' || el.localName === 'svg' || (el.localName === 'span' && Boolean(cls && /icon/iu.test(cls))));
      let target: Element = el;
      if (isMarkerEl) {
        let host: Element | null = null;
        for (let cur: Element | null = el.parentElement; cur && cur !== node; cur = cur.parentElement) {
          const t = cur.localName;
          if (t === 'li' || t === 'p' || t === 'div' || t === 'dd' || t === 'td') {
            host = cur;
            break;
          }
        }
        target = host ?? el.parentElement ?? el;
      }
      if (!owned(target)) continue;
      const extracted = elementLines(target, undefined, undefined, owned, checkBudget).trim();
      if (!extracted) continue;
      rawCandidate = extracted;
      for (const sub of ownedEls) {
        if (!target.contains(sub)) continue;
        const subCls = sub.getAttribute('class');
        if (!subCls) continue;
        if (!fallbackCity && /(?:^|\s)locality(?=$|\s)/u.test(subCls)) fallbackCity = sub.textContent?.trim() || undefined;
        else if (!fallbackRegion && /(?:^|\s)region(?=$|\s)/u.test(subCls)) fallbackRegion = sub.textContent?.trim() || undefined;
        else if (!fallbackPostalCode && /(?:^|\s)postal-code(?=$|\s)/u.test(subCls)) fallbackPostalCode = sub.textContent?.trim() || undefined;
        else if (!explicitCountry && /(?:^|\s)country-name(?=$|\s)/u.test(subCls)) explicitCountry = sub.textContent?.trim() || undefined;
      }
      break;
    }
  }

  // 6) Postal-code-anchored unlabeled address block locator (compact blocks + cross-element owned line window)
  if (!rawCandidate) {
    const fourDigitHint = Boolean(
      (phoneCountryHint && DIGIT4_POSTCODE_COUNTRIES.has(phoneCountryHint)) ||
      (catalogSingleCountry && DIGIT4_POSTCODE_COUNTRIES.has(catalogSingleCountry)) ||
      (pageTldCountryHint && DIGIT4_POSTCODE_COUNTRIES.has(pageTldCountryHint)),
    );
    const nlHint = hasDutchEvidence('', {
      companyName,
      phoneCountryHint,
      catalogSingleCountry,
      pageTldCountryHint,
      pageLangHint,
    });
    const ieHint = phoneCountryHint === 'IE' || catalogSingleCountry === 'IE' || pageTldCountryHint === 'IE';
    const frHint =
      phoneCountryHint === 'FR' ||
      catalogSingleCountry === 'FR' ||
      pageTldCountryHint === 'FR' ||
      Boolean(pageLangHint?.toLowerCase().startsWith('fr'));
    const nordicHint = Boolean(
      (pageTldCountryHint && ['FI', 'SE', 'NO', 'DK'].includes(pageTldCountryHint)) ||
      (phoneCountryHint && ['FI', 'SE', 'NO', 'DK'].includes(phoneCountryHint)) ||
      (catalogSingleCountry && ['FI', 'SE', 'NO', 'DK'].includes(catalogSingleCountry)) ||
      (pageLangHint && /^(?:fi|sv|da|nb|nn|no)\b/iu.test(pageLangHint)),
    );
    rawCandidate = findUnlabeledAddressCandidate(
      node,
      ownedEls,
      owned,
      companyName,
      getCompanyNorm,
      fourDigitHint,
      nlHint,
      ieHint,
      frHint,
      nordicHint,
      checkBudget,
    );
  }

  if (!rawCandidate && (fallbackStreet || fallbackCombinedLocality || fallbackCity || fallbackRegion || fallbackPostalCode)) {
    const pcCity = fallbackCombinedLocality ?? ([fallbackPostalCode, fallbackCity].filter(Boolean).join(' ') || undefined);
    rawCandidate = [fallbackStreet, pcCity, fallbackRegion, explicitCountry].filter(Boolean).join('\n');
  }
  if (!rawCandidate) return {};

  const parseOptions: ParseDirectoryCardAddressOptions = {
    companyName,
    companyNorm: options.companyNorm,
    explicitCountry,
    fallbackCity,
    fallbackRegion,
    fallbackPostalCode,
    phoneCountryHint,
    catalogSingleCountry,
    pageTldCountryHint,
    pageLangHint,
  };
  const parsed = parseDirectoryCardAddress(rawCandidate, parseOptions);
  if (!parsed) return { rawCandidate, parseOptions };

  if (secretariatFingerprints && secretariatFingerprints.size > 0) {
    const fp = addressSecretariatFingerprint(parsed);
    if (fp && secretariatFingerprints.has(fp)) return {};
  }
  return { address: parsed, rawCandidate, parseOptions };
}

/** Extract and parse the member's full address within the card's owned DOM boundary. */
export function extractDirectoryCardAddress(options: ExtractDirectoryCardAddressOptions): DirectoryAddress | undefined {
  return extractDirectoryCardAddressWithContext(options).address;
}

/** Shared deterministic tables & helpers reused by the optional libpostal mapper to keep口径 100% consistent. */
export const DIRECTORY_ADDRESS_HELPERS = {
  UK_CONSTITUENT,
  CA_PROVINCES,
  AU_STATES,
  AU_STATE_NAMES,
  US_STATES,
  US_STATE_NAMES,
  BR_STATES,
  BR_STATE_NAMES,
  NL_PROVINCE_ABBR,
  CITY_STATE_COUNTRIES,
  UK_FULL_POSTCODE_RE,
  UK_EC_WC_INVALID_RE,
  UK_DIRTY_POSTCODE_TAIL_RE,
  IE_EIRCODE_RE,
  CA_POSTCODE_RE,
  BR_POSTCODE_RE,
  PL_POSTCODE_RE,
  PT_POSTCODE_RE,
  SPACED_5_POSTCODE_RE,
  ISO_POSTAL_PREFIX_COUNTRY,
  ISO_POSTAL_PREFIX_RE,
  DE_STREET_MARKER_RE,
  FR_STREET_MARKER_RE,
  IT_STREET_MARKER_RE,
  ES_STREET_MARKER_RE,
  PL_STREET_MARKER_RE,
  FI_STREET_MARKER_RE,
  SE_STREET_MARKER_RE,
  TR_STREET_MARKER_RE,
  UK_STREET_OR_ESTATE_RE,
  PROSE_DESCRIPTION_RE,
  LEADING_ADDRESS_LABEL_RE,
  NON_ADDRESS_TAIL_LINE_RE,
  PLACEHOLDER_ADDRESS_RE,
  DUBLIN_DISTRICT_RE,
  STANDALONE_GERMAN_OT_SEGMENT_RE,
  DIGIT5_POSTCODE_COUNTRIES,
  DIGIT4_POSTCODE_COUNTRIES,
  NON_LEADING_ZERO_DIGIT4_COUNTRIES,
  SPACED5_POSTCODE_COUNTRIES,
  AMBIGUOUS_STATE_ABBR_SET,
  hasConflictingEuropeanCity,
  foldTurkish,
  lookupTurkishProvince,
  explicitCountryCode,
  cleanRawAddressText,
  isOrganizationNameOnly,
  stripLeadingNonStreetClauses,
  stripGermanOrtsteilFromCity,
  splitStreetAndNumber,
  finalizeAddress,
  extractTurkishPostcode,
  isUkCounty,
  isLikelyUkPostTown,
  hasDutchEvidence,
  matchDutchPostcode,
  isNonDirectionalNlPostcodeSegment,
  isIeCountyToken,
  matchUsFullStateZip,
  lookupBrState,
} as const;
