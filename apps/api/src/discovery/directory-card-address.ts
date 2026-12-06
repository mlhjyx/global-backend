import { findAssociationDirectoryByDomain } from './association-directory-catalog';
import { normalizeCountryValue } from './company-normalization';
import { readDirectoryAddress, type DirectoryAddress } from './directory-address-contract';
import { normalizeCompanyName } from './identity';

export interface ExtractDirectoryCardAddressOptions {
  node: Element;
  pageUrl: string;
  owned: (el: Element) => boolean;
  ownedElements?: readonly Element[];
  companyName: string;
  modalAddressBlock?: Element;
  phoneCountryHint?: string;
  catalogSingleCountry?: string;
  secretariatFingerprints?: ReadonlySet<string>;
}

export interface ParseDirectoryCardAddressOptions {
  companyName?: string;
  explicitCountry?: string;
  fallbackCity?: string;
  fallbackRegion?: string;
  fallbackPostalCode?: string;
  phoneCountryHint?: string;
  catalogSingleCountry?: string;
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
  'county armagh', 'armagh', 'county down', 'county fermanagh', 'fermanagh',
  'county londonderry', 'county tyrone', 'tyrone',
]);

const CA_PROVINCES: ReadonlyMap<string, string> = new Map([
  ['alberta', 'AB'], ['ab', 'AB'],
  ['british columbia', 'BC'], ['bc', 'BC'],
  ['manitoba', 'MB'], ['mb', 'MB'],
  ['new brunswick', 'NB'], ['nb', 'NB'],
  ['newfoundland and labrador', 'NL'], ['newfoundland', 'NL'], ['nl', 'NL'],
  ['northwest territories', 'NT'], ['nt', 'NT'],
  ['nova scotia', 'NS'], ['ns', 'NS'],
  ['nunavut', 'NU'], ['nu', 'NU'],
  ['ontario', 'ON'], ['on', 'ON'],
  ['prince edward island', 'PE'], ['pei', 'PE'], ['pe', 'PE'],
  ['quebec', 'QC'], ['québec', 'QC'], ['qc', 'QC'],
  ['saskatchewan', 'SK'], ['sk', 'SK'],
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

const BR_STATES = new Set([
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA',
  'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO',
]);

/** Royal Mail BS7666 strict full UK postcode (enforces sub-district letter on EC1-4 and WC1-2). */
const UK_FULL_POSTCODE_RE =
  /(?:^|[\s,;(])((?:GIR\s*0AA|(?:(?:[A-PR-UWYZ]\d\d?|[A-PR-UWYZ][A-HK-Y]\d\d?|[A-PR-UWYZ]\d[A-HJKPSTUW]|[A-PR-UWYZ][A-HK-Y]\d[ABEHMNPRVWXY]))\s*\d[ABD-HJLNP-UW-Z]{2}))(?=$|[\s,;).])/iu;
const UK_EC_WC_INVALID_RE = /^(?:EC[1-4]|WC[12])\s+\d[A-Z]{2}$/iu;
/** Malformed or outward-only UK postcode tokens at the tail of a UK address (e.g. HP12, PR 7NB, B146 1HQ, WC14PS). */
const UK_DIRTY_POSTCODE_TAIL_RE =
  /^(?:[A-Z]{1,2}\s*\d[A-Z]{2}|[A-Z]\d{3}\s*\d[A-Z]{2}|(?:EC[1-4]|WC[12])\s*\d[A-Z]{2}|[A-PR-UWYZ][A-HK-Y]?\d[A-Z\d]?)$/iu;

const IE_EIRCODE_RE = /\b([AC-FHKNPRTV-Y]\d{2}|D6W)\s*([0-9AC-FHKNPRTV-Y]{4})\b/iu;
const CA_POSTCODE_RE = /\b([ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTVWXYZ])\s?(\d[ABCEGHJ-NPRSTVWXYZ]\d)\b/iu;
const NL_POSTCODE_RE = /\b([1-9]\d{3})\s?([A-Z]{2})\b/u;
const BR_POSTCODE_RE = /\b(\d{5})-(\d{3})\b/u;
const PL_POSTCODE_RE = /\b(\d{2}-\d{3})\b/u;
const PT_POSTCODE_RE = /\b(\d{4}-\d{3})\b/u;

const LEADING_ADDRESS_LABEL_RE =
  /^(?:(?:(?:head|registered|main|corporate|branch|business|company|postal|mailing|factory|plant|works|central|uk|street|office)\s+)*(?:address|office|headquarters|hq|location|premises|anschrift|hausanschrift|postanschrift|firmensitz|hauptsitz|adresse|si[èe]ge(?:\s+social)?|endere[cç]o|morada|sede|adres(?:i)?|açık\s+adres|merkez(?:\s+adres(?:i)?)?|fabrika(?:\s+adres(?:i)?)?|iletişim\s+adresi|indirizzo|direcci[óo]n|domicilio)\s*[:\-–—]+\s*|no\s+address\s+(?=\S))/iu;

const PLACEHOLDER_ADDRESS_RE =
  /^(?:no\s+(?:address|location|information|data)(?:\s+provided|\s+available)?|not\s+(?:provided|available|applicable|specified)|n\/?a|none|null|tbc|tba|[-–—.]+)$/iu;

const NON_ADDRESS_TAIL_LINE_RE =
  /^(?:(?:tel|phone|telefon|telefone|telefoon|t[ée]l|gsm|cep|mob(?:ile)?|fax|telefax|faks|e-?mail|mail|e-?posta|correo|courriel|web(?:\s*site|seite)?|site|url|homepage)\b\s*[:.\-–—]?|(?:https?:\/\/|www\.)\S+)/iu;

const PROSE_DESCRIPTION_RE =
  /\b(?:is\s+a\b|are\s+a\b|was\s+founded|founded\s+in|established\s+in|speciali[sz](?:es|ing)\s+in|leading\s+(?:provider|manufacturer|supplier|global)|we\s+(?:provide|offer|manufacture|design|deliver)|ist\s+ein(?:e)?\b|wurde\s+\d{4}\s+gegr[üu]ndet|bietet\b|entwickelt\b)/iu;

/** Words indicating a UK segment is a street, building or industrial park rather than a Post Town. */
const UK_STREET_OR_ESTATE_RE =
  /\b(?:road|rd|street|st|way|lane|ln|drive|dr|avenue|ave|close|court|ct|place|pl|terrace|crescent|grove|gardens|mews|walk|rise|row|mead|end|gate|yard|wharf|quay|approach|parade|boulevard|blvd|highway|motorway|bypass|circus|square|sq|industrial\s+estate|trading\s+estate|business\s+(?:park|centre|center)|technology\s+park|science\s+park|enterprise\s+park|retail\s+park|commercial\s+park|office\s+park|europa?rk|estate|park|works|mill|mills|studios|house|building|buildings|chambers|tower|towers|plaza|centre|center|complex|campus|farm|barn|cottage|lodge|manor|hall|grange|heights|point|units?|suite|floor|level|block)\b|^(?:unit|suite|apt|flat|floor|level|block|bldg|po\s+box)\b|^\d+\s+[a-z]/iu;
const UK_TOWN_WITH_PARK_OR_HILL_RE =
  /^(?:Brierley\s+Hill|Burgess\s+Hill|burntwood|Cradley\s+Heath|Haywards\s+Heath|Potters\s+Bar|affron\s+Walden|Bishops\s+Cleeve|Bishop's\s+Stortford|Royal\s+Leamington\s+Spa|Leamington\s+Spa|Milton\s+Keynes|Hemel\s+Hempstead|Welwyn\s+Garden\s+City|Letchworth\s+Garden\s+City|Bury\s+St\s+Edmunds|St\s+Neots|St\s+Albans|St\s+Helens|St\s+Ives|St\s+Austell|chapel-en-le-frith|Poulton-Le-Fylde|Newcastle-U-Lyme|Newcastle\s+under\s+Lyme|Newcastle\s+upon\s+Tyne|Kingston\s+upon\s+Thames|Kingston\s+upon\s+Hull|Stratford-upon-Avon|Burton\s+on\s+Trent|Burton-on-Trent|stoke-on-trent|Southend-on-Sea|Weston-super-Mare|Henley-on-Thames|Walton-on-Thames|Sunbury-on-Thames|Ashton-under-Lyne|Watton\s+at\s+Stone)$/iu;

const TR_STREET_MARKER_RE =
  /\b(?:mah\.?|mahalle(?:si)?|cad\.?|cadde(?:si)?|sk\.?|sok\.?|sokak|blv\.?|bulvar[ıi]?|osb|organize\s+sanayi|san\.?\s*(?:ve\s*)?tic|sanayi\s+sitesi|sitesi|iş\s*merkezi|plaza|blok|kat\b|daire\b|no\s*[:.]?\s*\d|küme\s*evler|mevkii|yolu|civar[ıi])\b/iu;

const ADDRESS_FIELD_LABEL_RE =
  /^(?:(?:company|registered|business|head|main|postal|office|factory|merkez|fabrika|iletişim)\s+)?(?:address|anschrift|adresse|endere[cç]o|morada|adres(?:i)?|açık\s+adres|location|sede|indirizzo|direcci[óo]n|domicilio)\s*[:\-–—]?$/iu;
const CITY_FIELD_LABEL_RE =
  /^(?:city|town|locality|post\s*town|ort|stadt|ville|localit[ée]|cidade|munic[íi]pio|plaats|stad|il[çc]e|citt[àa]|ciudad)\s*[:\-–—]?$/iu;
const REGION_FIELD_LABEL_RE =
  /^(?:state|province|region|county|bundesland|provinz|estado|uf|provincie|il|şehir|sehir|provincia)\s*[:\-–—]?$/iu;
const POSTCODE_FIELD_LABEL_RE =
  /^(?:post(?:al)?\s*code|postcode|zip(?:\s*code)?|plz|postleitzahl|code\s*postal|cep|posta\s*kodu|cap|c[óo]digo\s*postal)\s*[:\-–—]?$/iu;
const COUNTRY_FIELD_LABEL_RE =
  /^(?:country|nation|land|pays|pa[íi]s|[üu]lke|paese)\s*[:\-–—]?$/iu;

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
  if (/^(?:t[üu]rkiye|turkey|turkiye|tr)$/iu.test(foldTurkish(trimmed)) || /^t[üu]rkiye$/iu.test(trimmed)) return 'TR';
  if (/^(?:uk|g\.?b\.?|great\s+britain|united\s+kingdom)$/iu.test(trimmed)) return 'GB';
  if (/^(?:usa|u\.?s\.?a\.?|united\s+states(?:\s+of\s+america)?)$/iu.test(trimmed)) return 'US';
  if (/^(?:ireland|republic\s+of\s+ireland|eire|éire)$/iu.test(trimmed)) return 'IE';
  if (/^(?:the\s+netherlands|netherlands|nederland|holland)$/iu.test(trimmed)) return 'NL';
  return normalizeCountryValue(trimmed) ?? undefined;
}

const SKIP_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'button', 'svg']);
const BLOCK_LINE_TAGS = new Set(['p', 'div', 'li', 'tr', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

export function elementLines(el: Element, skipElement?: Element, skipHeadingLabelRe?: RegExp): string {
  const chunks: string[] = [];
  const walk = (cur: Node) => {
    if (cur === skipElement) return;
    if (cur.nodeType === 3) {
      chunks.push((cur.textContent ?? '').replace(/[\r\n\t\f\v]+/gu, ' '));
      return;
    }
    if (cur.nodeType !== 1) return;
    const elem = cur as Element;
    const tag = elem.localName;
    if (SKIP_TEXT_TAGS.has(tag)) return;
    if (tag === 'br') {
      chunks.push('\n');
      return;
    }
    if (skipHeadingLabelRe && /^h[1-6]$/u.test(tag) && skipHeadingLabelRe.test((elem.textContent ?? '').trim())) {
      return;
    }
    const isBlock = BLOCK_LINE_TAGS.has(tag);
    if (isBlock) chunks.push('\n');
    for (const child of elem.childNodes) walk(child);
    if (isBlock) chunks.push('\n');
  };
  walk(el);
  return chunks.join('');
}

function cleanRawAddressText(input: string, companyName?: string): string | undefined {
  const normalized = input
    .normalize('NFKC')
    .replace(/[\r\t\f\v]+/gu, '\n')
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, ' ');
  const rawLines = normalized
    .split('\n')
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  if (rawLines.length === 0) return undefined;

  rawLines[0] = rawLines[0]!.replace(LEADING_ADDRESS_LABEL_RE, '').trim();
  while (rawLines.length > 0 && !rawLines[0]) rawLines.shift();
  if (rawLines.length === 0) return undefined;
  rawLines[0] = rawLines[0]!.replace(LEADING_ADDRESS_LABEL_RE, '').trim();
  while (rawLines.length > 0 && !rawLines[0]) rawLines.shift();
  if (rawLines.length === 0) return undefined;

  const kept: string[] = [];
  for (const line of rawLines) {
    if (NON_ADDRESS_TAIL_LINE_RE.test(line)) break;
    if (/@/u.test(line)) continue;
    kept.push(line);
  }
  while (kept.length > 0 && PLACEHOLDER_ADDRESS_RE.test(kept[kept.length - 1]!)) kept.pop();
  if (kept.length === 0) return undefined;

  const joined = kept.join('\n').trim();
  if (joined.length < 2 || Buffer.byteLength(joined, 'utf8') > 1_000) return undefined;
  if (PLACEHOLDER_ADDRESS_RE.test(joined)) return undefined;
  if (companyName) {
    const a = normalizeCompanyName(joined);
    const b = normalizeCompanyName(companyName);
    if (a && b && a === b) return undefined;
  }
  return joined;
}

function isOrganizationNameOnly(segment: string, companyName?: string): boolean {
  if (!companyName) return false;
  const segNorm = normalizeCompanyName(segment);
  const compNorm = normalizeCompanyName(companyName);
  if (segNorm && compNorm && segNorm === compNorm) return true;
  const plain = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return plain(segment) === plain(companyName);
}

function splitStreetAndNumber(streetBlock: string, country?: string): { street?: string; streetNumber?: string } {
  const cleaned = streetBlock.replace(/^[,\s]+|[,\s]+$/gu, '').replace(/\s+/gu, ' ').trim();
  if (!cleaned) return {};
  const clauses = cleaned.split(/\s*,\s*/u).filter(Boolean);
  const lastClause = clauses[clauses.length - 1]!;

  // Turkish / European explicit No. pattern: "DOSAB Kardelen Sk. No: 18" / "No.18"
  const explicitNo = /^(.*?)\b(?:No|Nr|N°|Numara)\s*[:.]?\s*(\d+[A-Za-z]?(?:[/-]\d+[A-Za-z]?)?)$/iu.exec(lastClause);
  if (explicitNo && explicitNo[1]!.trim()) {
    return { street: cleaned, streetNumber: explicitNo[2]!.trim() };
  }

  // Continental / BR post-positioned number: "Musterstraße 12a", "Av. Paulista, 1000", "Handelstraat 19", "Via Aretina 388"
  if (country && ['DE', 'NL', 'BE', 'AT', 'CH', 'IT', 'ES', 'PT', 'BR', 'PL', 'SE', 'NO', 'DK', 'FI', 'TR'].includes(country)) {
    if (clauses.length === 2 && /^\d+[A-Za-z]?(?:[/-]\d+[A-Za-z]?)?$/u.test(clauses[1]!) && /\p{L}/u.test(clauses[0]!)) {
      return { street: cleaned, streetNumber: clauses[1]! };
    }
    const postMatch = /^([\p{L}][\p{L}\p{N}\s.'’-]{2,}?)\s+(\d{1,5}[A-Za-z]?(?:[/-]\d{1,4}[A-Za-z]?)?)$/u.exec(lastClause);
    if (postMatch && !/\b(?:phase|stage|zone|halle|block|blok|kat)\b$/iu.test(postMatch[1]!.trim())) {
      return { street: cleaned, streetNumber: postMatch[2]! };
    }
  }

  // Anglo / FR pre-positioned number: "18 Industrial Way", "199-201 Newhall Road", "14949 Technology Drive"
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
): DirectoryAddress | undefined {
  let street = parts.street?.replace(/^[,\s\-–—/]+|[,\s\-–—/]+$/gu, '').replace(/\s+/gu, ' ').trim() || undefined;
  const streetNumber = parts.streetNumber?.trim() || undefined;
  // Rule 7: if the address field before locality only repeats the institution/company name without a street, street is omitted.
  if (street && isOrganizationNameOnly(street, companyName) && !streetNumber) {
    street = undefined;
  }
  const candidate: DirectoryAddress = {
    raw,
    ...(street ? { street } : {}),
    ...(streetNumber ? { streetNumber } : {}),
    ...(parts.postalCode ? { postalCode: parts.postalCode } : {}),
    ...(parts.city ? { city: parts.city } : {}),
    ...(parts.region ? { region: parts.region } : {}),
    ...(parts.country ? { country: parts.country } : {}),
  };
  return readDirectoryAddress(candidate);
}

function extractTurkishPostcode(text: string, expectedPlate?: string): { postalCode?: string; rest: string } {
  // Match 5-digit numbers not preceded by No/Kapı/Daire/Kat/Blok/PK/KM/# and not followed by Sokak/Cadde.
  const re = /(?:^|[\s,;(/])((?:0[1-9]|[1-7]\d|8[01])\d{3})(?=$|[\s,;)/])/gu;
  let chosen: { value: string; index: number; fullMatch: string } | undefined;
  for (const m of text.matchAll(re)) {
    const digits = m[1]!;
    const idx = m.index! + (m[0]!.length - digits.length);
    const before = text.slice(Math.max(0, idx - 24), idx);
    const after = text.slice(idx + 5, idx + 28);
    if (/(?:no|nr|n°|numara|kap[ıi]|daire|kat|blok|bina|suite|unit|apt|pk|km|#)\s*[:.\-–—/]?\s*$/iu.test(foldTurkish(before))) {
      continue;
    }
    if (/^\s*\.?\s*(?:sk\.?|sok\.?|sokak|cad\.?|caddesi|blv\.?|bulvar[ıi]?|yolu)\b/iu.test(after)) {
      continue;
    }
    if (expectedPlate && digits.slice(0, 2) !== expectedPlate) {
      continue;
    }
    chosen = { value: digits, index: idx, fullMatch: digits };
  }
  if (!chosen) return { rest: text };
  const rest = (text.slice(0, chosen.index) + ' ' + text.slice(chosen.index + 5))
    .replace(/\s+,/gu, ',')
    .replace(/\s+/gu, ' ')
    .trim();
  return { postalCode: chosen.value, rest };
}

function parseTurkishAddress(
  raw: string,
  segments: string[],
  options: ParseDirectoryCardAddressOptions,
): DirectoryAddress | undefined {
  const work = [...segments];
  // Strip trailing country token ("Türkiye" / "Turkey" / "TR")
  if (work.length > 0 && explicitCountryCode(work[work.length - 1]) === 'TR' && work[work.length - 1]!.length <= 16) {
    work.pop();
  }

  let province: { name: string; plate: string } | undefined;
  let district: string | undefined;

  // 1) Check trailing segments for "<District> / <Province>" or "<District> - <Province>" or standalone "<Province>"
  if (work.length > 0) {
    const tail = work[work.length - 1]!;
    const slashMatch = /^(.*?)\s*[/\-–—]\s*([\p{L}]{3,20})\s*$/u.exec(tail);
    if (slashMatch) {
      const prov = lookupTurkishProvince(slashMatch[2]);
      if (prov) {
        province = prov;
        const left = slashMatch[1]!.trim();
        // Extract trailing 5-digit postcode before district if written "%Z %C/%S" (e.g. "... 06374 Yenimahalle / Ankara")
        const pcInLeft = extractTurkishPostcode(left, prov.plate);
        const leftClean = pcInLeft.rest;
        // District is the final 1-2 capitalized/letter words after street markers or numbers
        const distAfterNo = /^(.*\b(?:no|nr|kap[ıi]|daire|kat|blok)\s*[:.]?\s*\d+[A-Za-z0-9/-]*|[.*,\s]*\b(?:mah\.?|mahallesi|cad\.?|caddesi|sk\.?|sok\.?|sokak|blv\.?|bulvar[ıi]?|osb|sitesi|plaza|merkezi))\s+([\p{L}][\p{L}\s-]{1,28})$/iu.exec(leftClean);
        if (distAfterNo) {
          work[work.length - 1] = distAfterNo[1]!.trim();
          district = turkishTitleCase(distAfterNo[2]!);
        } else if (!TR_STREET_MARKER_RE.test(leftClean) && /^[\p{L}][\p{L}\s-]{1,28}$/u.test(leftClean)) {
          work.pop();
          district = turkishTitleCase(leftClean);
        } else {
          // Last token before "/" as district when preceded by space
          const tokMatch = /^(.*\S)\s+([\p{L}]{2,24})$/u.exec(leftClean);
          if (tokMatch && !/^(?:osb|mah|cad|sok|blv)$/iu.test(foldTurkish(tokMatch[2]!))) {
            work[work.length - 1] = tokMatch[1]!.trim();
            district = turkishTitleCase(tokMatch[2]!);
          } else {
            work[work.length - 1] = leftClean;
          }
        }
        if (pcInLeft.postalCode) {
          const streetJoin = work.join(', ');
          const { street, streetNumber } = splitStreetAndNumber(streetJoin, 'TR');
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
      // Pure province in last segment: "..., Çankaya, Ankara" or "... No: 12 Nilüfer, Bursa" or "..., 16140 Bursa"
      const tailWithoutDigits = tail.replace(/\b\d{5}\b/gu, '').trim();
      const prov = lookupTurkishProvince(tailWithoutDigits);
      if (prov) {
        province = prov;
        work.pop();
        // Check new last segment for district (ilçe)
        if (work.length > 0) {
          const prev = work[work.length - 1]!.replace(/\b\d{5}\b/gu, '').trim();
          if (prev && !TR_STREET_MARKER_RE.test(prev) && /^[\p{L}][\p{L}\s-]{1,28}$/u.test(prev) && !isOrganizationNameOnly(prev, options.companyName)) {
            district = turkishTitleCase(prev);
            work.pop();
          } else {
            const distTail = /^(.*\b(?:no|nr|kap[ıi]|daire|kat|blok)\s*[:.]?\s*\d+[A-Za-z0-9/-]*)\s+([\p{L}]{2,24})$/iu.exec(prev);
            if (distTail) {
              work[work.length - 1] = distTail[1]!.trim();
              district = turkishTitleCase(distTail[2]!);
            }
          }
        }
      } else {
        // Space-separated "... <District> <Province>" at end of last segment
        const endProv = /^(.*\S)\s+([\p{L}]{3,18})$/u.exec(tailWithoutDigits);
        const prov2 = endProv ? lookupTurkishProvince(endProv[2]) : undefined;
        if (prov2) {
          province = prov2;
          const beforeProv = endProv![1]!.replace(/[/\-–—,\s]+$/u, '').trim();
          const distTail = /^(.*\S)\s+([\p{L}]{2,24})$/u.exec(beforeProv);
          if (distTail && TR_STREET_MARKER_RE.test(distTail[1]!)) {
            work[work.length - 1] = distTail[1]!.trim();
            district = turkishTitleCase(distTail[2]!);
          } else if (!TR_STREET_MARKER_RE.test(beforeProv) && /^[\p{L}][\p{L}\s-]{1,28}$/u.test(beforeProv)) {
            work.pop();
            district = turkishTitleCase(beforeProv);
          } else {
            work[work.length - 1] = beforeProv;
          }
        }
      }
    }
  }

  // Only fall back to separate dropdown/column fields when the address body itself gave no province!
  if (!province && options.fallbackRegion) {
    province = lookupTurkishProvince(options.fallbackRegion);
  }
  if (!district && options.fallbackCity) {
    const fbProv = lookupTurkishProvince(options.fallbackCity);
    if (!fbProv || (province && fbProv.name !== province.name)) {
      district = turkishTitleCase(options.fallbackCity);
    }
  }

  const joinedForPc = work.join(', ');
  const { postalCode: bodyPc, rest } = extractTurkishPostcode(raw.replace(/\n/gu, ', '), province?.plate);
  const postalCode = bodyPc ?? (options.fallbackPostalCode && /^(?:0[1-9]|[1-7]\d|8[01])\d{3}$/u.test(options.fallbackPostalCode) ? options.fallbackPostalCode : undefined);

  const cleanedSegments = joinedForPc
    .split(/\s*,\s*/u)
    .map((s) => (postalCode ? s.replace(new RegExp(`\\b${postalCode}\\b`, 'gu'), '') : s).replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  // Make sure district / province names are stripped from the tail of street if still present
  while (cleanedSegments.length > 0) {
    const last = cleanedSegments[cleanedSegments.length - 1]!;
    if ((province && foldTurkish(last) === foldTurkish(province.name)) ||
        (district && foldTurkish(last) === foldTurkish(district))) {
      cleanedSegments.pop();
    } else {
      break;
    }
  }
  void rest;
  const { street, streetNumber } = splitStreetAndNumber(cleanedSegments.join(', '), 'TR');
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

function isLikelyUkPostTown(segment: string, companyName?: string): boolean {
  const cleaned = segment.replace(/^(?:Nr\.?|Near)\s+/iu, '').trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 48) return false;
  if (/\d/u.test(cleaned)) return false;
  if (isOrganizationNameOnly(cleaned, companyName)) return false;
  if (UK_TOWN_WITH_PARK_OR_HILL_RE.test(cleaned)) return true;
  if (UK_STREET_OR_ESTATE_RE.test(cleaned)) return false;
  return /^[\p{L}][\p{L}\s.'’-]*$/u.test(cleaned);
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
    const pcRe = new RegExp(postalCode.replace(/\s+/gu, '\\s*'), 'giu');
    work = work.flatMap((seg) => {
      const stripped = seg.replace(pcRe, '').replace(/^[,\s]+|[,\s]+$/gu, '').trim();
      return stripped ? [stripped] : [];
    });
  } else if (work.length > 0 && UK_DIRTY_POSTCODE_TAIL_RE.test(work[work.length - 1]!)) {
    work.pop();
  }

  // Country or constituent nation may also precede the postcode ("..., West Midlands, UK, CV6 5NX")
  stripTrailingUkCountryAndNation();

  // Check county segment ("Cambs", "Hampshire", "Cumbria", "Gloucestershire", "County Durham", ...)
  if (work.length > 0) {
    const last = work[work.length - 1]!;
    if (isUkCounty(last) || (last.toLowerCase() === 'durham' && work.length >= 2 && isLikelyUkPostTown(work[work.length - 2]!, options.companyName))) {
      region = work.pop()!;
    }
  }

  // Extract Post Town (`city`)
  let city: string | undefined;
  if (work.length > 0) {
    const cand = work[work.length - 1]!;
    // Handle missing comma between street type and well-known town, e.g. "Stella Way Bishops Cleeve"
    const gluedTown = /^(.*\b(?:Way|Road|Street|Lane|Drive|Avenue|Close))\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)$/u.exec(cand);
    if (gluedTown && isLikelyUkPostTown(gluedTown[2]!, options.companyName) && !UK_STREET_OR_ESTATE_RE.test(gluedTown[2]!)) {
      work[work.length - 1] = gluedTown[1]!.trim();
      city = gluedTown[2]!.trim();
    } else if (isLikelyUkPostTown(cand, options.companyName)) {
      city = cand.replace(/^(?:Nr\.?|Near)\s+/iu, '').trim();
      work.pop();
      while (work.length > 0 && work[work.length - 1]!.toLowerCase() === city.toLowerCase()) {
        work.pop();
      }
    }
  }
  if (!city && options.fallbackCity && isLikelyUkPostTown(options.fallbackCity, options.companyName)) {
    city = options.fallbackCity.trim();
  }
  if (!region && options.fallbackRegion) {
    region = options.fallbackRegion.trim();
  }

  const { street, streetNumber } = splitStreetAndNumber(work.join(', '), 'GB');
  return finalizeAddress(raw, {
    street,
    streetNumber,
    postalCode,
    city,
    region,
    country: 'GB',
  }, options.companyName);
}

/** Parse a cleaned or raw address text into a contract-validated DirectoryAddress. */
export function parseDirectoryCardAddress(
  rawInput: string,
  options: ParseDirectoryCardAddressOptions = {},
): DirectoryAddress | undefined {
  const raw = cleanRawAddressText(rawInput, options.companyName);
  if (!raw) return undefined;
  if (PROSE_DESCRIPTION_RE.test(raw)) return undefined;

  const rawSegments = raw
    .split(/[\n,;]+/u)
    .map((s) => s.replace(/\s+/gu, ' ').trim())
    .filter((s) => Boolean(s) && !/^\+\d{1,3}$/u.test(s));
  const segments: string[] = [];
  for (const seg of rawSegments) {
    if (segments.length > 0 && segments[segments.length - 1]!.toLowerCase() === seg.toLowerCase()) continue;
    segments.push(seg);
  }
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

  const caMatch = !ukPostcode && !iePostcode ? CA_POSTCODE_RE.exec(raw) : null;
  const caPostcode = caMatch ? `${caMatch[1]!.toUpperCase()} ${caMatch[2]!.toUpperCase()}` : undefined;
  if (caPostcode) country ??= 'CA';

  const brMatch = !ukPostcode ? BR_POSTCODE_RE.exec(raw) : null;
  const brPostcode = brMatch ? `${brMatch[1]!}-${brMatch[2]!}` : undefined;
  if (brPostcode) country ??= 'BR';

  // Trailing explicit country name in segments (e.g. "Italy", "United Kingdom", "GB", "USA MN55344")
  if (!country && segments.length > 0) {
    const lastSeg = segments[segments.length - 1]!;
    const directTail = explicitCountryCode(lastSeg);
    if (directTail && (lastSeg.length > 2 || ['GB', 'UK', 'US', 'DE', 'FR', 'IT', 'ES', 'NL', 'BE', 'AT', 'CH', 'TR', 'CA', 'AU', 'BR', 'IE', 'SG', 'TW'].includes(lastSeg.toUpperCase()))) {
      // Avoid confusing US/AU/CA/BR 2-letter state codes when preceded by comma on a domestic address without country
      if (lastSeg.length > 2 || segments.length >= 2) {
        country = directTail;
      }
    }
    if (!country) {
      const dashTail = /[-–—]\s*([\p{L}\s]{3,24})$/u.exec(lastSeg);
      if (dashTail) country = explicitCountryCode(dashTail[1]);
    }
    if (!country && /\bUSA\b/u.test(lastSeg)) country = 'US';
    if (!country && /\bIreland\b/iu.test(lastSeg)) country = 'IE';
  }

  // Dutch postcode ("9405 TN Assen")
  const nlMatch = !country || country === 'NL' ? NL_POSTCODE_RE.exec(raw) : null;
  if (nlMatch && !['SA', 'SD', 'SS'].includes(nlMatch[2]!) && !AU_STATES.has(nlMatch[2]!)) {
    country ??= 'NL';
  }

  // Turkish evidence (81 provinces, Turkish street markers, or fallback province)
  if (!country) {
    const tail = segments[segments.length - 1] ?? '';
    const slashProv = /[/\-–—]\s*([\p{L}]{3,20})\s*$/u.exec(tail);
    if ((slashProv && lookupTurkishProvince(slashProv[1])) ||
        lookupTurkishProvince(tail.replace(/\b\d{5}\b/gu, '').trim()) ||
        (TR_STREET_MARKER_RE.test(raw) && (options.phoneCountryHint === 'TR' || lookupTurkishProvince(options.fallbackRegion)))) {
      country = 'TR';
    }
  }

  // UK county or dirty UK postcode on UK context
  if (!country && segments.some(isUkCounty)) country = 'GB';
  if (!country && segments.length >= 2 && UK_DIRTY_POSTCODE_TAIL_RE.test(segments[segments.length - 1]!)) {
    const prev = segments[segments.length - 2]!;
    if (isUkCounty(prev) || options.phoneCountryHint === 'GB') country = 'GB';
  }

  // Canadian province / Australian state
  if (!country) {
    for (const seg of segments.slice(-2)) {
      const lower = seg.toLowerCase();
      if (CA_PROVINCES.has(lower) && lower.length > 2) { country = 'CA'; break; }
      if (AU_STATE_NAMES.has(lower)) { country = 'AU'; break; }
      const auMatch = /\b(NSW|VIC|QLD|TAS|ACT)\s+\d{4}\b/u.exec(seg);
      if (auMatch) { country = 'AU'; break; }
    }
  }

  // Phone country hint or reviewed single-country catalog
  country ??= options.phoneCountryHint ?? options.catalogSingleCountry;

  // Dispatch to specialized TR and GB parsers
  if (country === 'TR') {
    return parseTurkishAddress(raw, segments, options);
  }
  if (country === 'GB') {
    return parseUkAddress(raw, segments, ukPostcode, options);
  }

  // Generic international parser (IE, NL, IT, DE, AT, CH, BE, FR, ES, US, CA, AU, BR, SG, TW, ...)
  const work = [...segments];
  let postalCode: string | undefined = iePostcode ?? caPostcode ?? brPostcode;
  let city: string | undefined;
  let region: string | undefined;

  // Strip trailing standalone country name ("Italy", "Ireland", "Germany", "Canada", "Australia", ...)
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
    if (postalCode) {
      const pcRe = new RegExp(postalCode.replace(/\s+/gu, '\\s*'), 'iu');
      for (let i = work.length - 1; i >= 0; i -= 1) {
        if (pcRe.test(work[i]!)) {
          work[i] = work[i]!.replace(pcRe, '').replace(/\bIreland\b/iu, '').trim();
          if (!work[i]) work.splice(i, 1);
        }
      }
    }
    if (work.length > 0 && !UK_STREET_OR_ESTATE_RE.test(work[work.length - 1]!)) {
      city = work.pop()!;
    }
  } else if (country === 'NL' && nlMatch) {
    postalCode = `${nlMatch[1]!} ${nlMatch[2]!.toUpperCase()}`;
    const pcRe = new RegExp(`${nlMatch[1]!}\\s*${nlMatch[2]!}`, 'iu');
    for (let i = work.length - 1; i >= 0; i -= 1) {
      if (pcRe.test(work[i]!)) {
        const after = work[i]!.replace(pcRe, '').trim();
        if (after && !city) city = after;
        work.splice(i, 1);
        break;
      }
    }
  } else if (country === 'US') {
    // Handle "Eden Prairie, USA MN55344" or "San Francisco, CA 94105-1234"
    for (let i = work.length - 1; i >= 0; i -= 1) {
      const m = /^(?:USA\s+)?([A-Z]{2})?\s*(\d{5}(?:-\d{4})?)$/iu.exec(work[i]!);
      if (m) {
        if (m[1] && US_STATES.has(m[1].toUpperCase())) region = m[1].toUpperCase();
        postalCode = m[2]!;
        work.splice(i, 1);
        break;
      }
      const cs = /^([\p{L}\s.'-]+?)\s+([A-Z]{2})\s+(\d{5}(?:-\d{4})?)$/u.exec(work[i]!);
      if (cs && US_STATES.has(cs[2]!)) {
        city = cs[1]!.trim();
        region = cs[2]!;
        postalCode = cs[3]!;
        work.splice(i, 1);
        break;
      }
    }
    if (!city && work.length > 0 && !/\d/u.test(work[work.length - 1]!)) {
      const cand = work[work.length - 1]!;
      if (US_STATES.has(cand.toUpperCase())) {
        region ??= cand.toUpperCase();
        work.pop();
      }
      if (work.length > 0 && !/\d/u.test(work[work.length - 1]!)) city = work.pop()!;
    }
  } else if (country === 'CA') {
    if (postalCode) {
      const pcRe = new RegExp(postalCode.replace(/\s+/gu, '\\s*'), 'iu');
      for (let i = work.length - 1; i >= 0; i -= 1) {
        if (pcRe.test(work[i]!)) {
          work[i] = work[i]!.replace(pcRe, '').trim();
          if (!work[i]) work.splice(i, 1);
        }
      }
    }
    if (work.length > 0 && CA_PROVINCES.has(work[work.length - 1]!.toLowerCase())) {
      region = work.pop()!;
    }
    if (work.length > 0 && !/\d/u.test(work[work.length - 1]!)) city = work.pop()!;
  } else if (country === 'AU') {
    if (work.length > 0) {
      const auTail = /^(?:([\p{L}\s.'-]+?)\s+)?(NSW|VIC|QLD|SA|WA|TAS|ACT|NT)(?:\s+(\d{4}))?$/u.exec(work[work.length - 1]!);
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
    if (postalCode) {
      const pcRe = new RegExp(postalCode.replace('-', '-?'), 'u');
      for (let i = work.length - 1; i >= 0; i -= 1) {
        if (pcRe.test(work[i]!)) {
          work[i] = work[i]!.replace(pcRe, '').trim();
          if (!work[i]) work.splice(i, 1);
        }
      }
    }
    if (work.length > 0) {
      const brCityState = /^([\p{L}\s.'-]+?)\s*[-/]\s*([A-Z]{2})$/u.exec(work[work.length - 1]!);
      if (brCityState && BR_STATES.has(brCityState[2]!)) {
        city = brCityState[1]!.trim();
        region = brCityState[2]!;
        work.pop();
      } else if (BR_STATES.has(work[work.length - 1]!.toUpperCase())) {
        region = work.pop()!.toUpperCase();
        if (work.length > 0 && !/\d/u.test(work[work.length - 1]!)) city = work.pop()!;
      }
    }
  } else if (country === 'SG') {
    for (let i = work.length - 1; i >= 0; i -= 1) {
      const m = /^(?:Singapore\s*)?(\d{6})$/iu.exec(work[i]!);
      if (m) {
        postalCode = m[1]!;
        city = 'Singapore';
        work.splice(i, 1);
        break;
      }
    }
    city ??= 'Singapore';
  } else {
    // Continental Europe (DE, IT, FR, ES, BE, AT, CH, PL, PT, ...) & TW
    const isFourDigitCountry = country !== undefined && ['BE', 'AT', 'CH', 'DK', 'NO', 'LU', 'HU', 'SI'].includes(country);
    const plMatch = country === 'PL' ? PL_POSTCODE_RE.exec(raw) : null;
    const ptMatch = country === 'PT' ? PT_POSTCODE_RE.exec(raw) : null;
    if (plMatch) postalCode = plMatch[1];
    if (ptMatch) postalCode = ptMatch[1];

    // Scan segments from back to front for postcode + city
    for (let i = work.length - 1; i >= 0; i -= 1) {
      const seg = work[i]!;
      // "<Street> - 20060" (like "Via Provinciale 2/4 - 20060, Pessano con Bornage MI, Italy")
      if (!isFourDigitCountry) {
        const streetDashPc = /^(.+?)\s+[-–—]\s+(?:[A-Z]{1,2}-)?(\d{5})$/u.exec(seg);
        if (streetDashPc) {
          postalCode = streetDashPc[2]!;
          work[i] = streetDashPc[1]!.trim();
          break;
        }
        const pcCity5 = /^(?:[A-Z]{1,2}-)?(\d{5})(?:\s+([\p{L}][\p{L}\s.'’-]*))?$/u.exec(seg);
        if (pcCity5 && !(i === 0 && work.length > 1 && UK_STREET_OR_ESTATE_RE.test(pcCity5[2] ?? ''))) {
          postalCode = pcCity5[1]!;
          if (pcCity5[2]) city = pcCity5[2].trim();
          work.splice(i, 1);
          break;
        }
      } else {
        const pcCity4 = /^(?:[A-Z]{1,2}-)?(\d{4})(?:\s+([\p{L}][\p{L}\s.'’-]*))?$/u.exec(seg);
        if (pcCity4 && i > 0) {
          postalCode = pcCity4[1]!;
          if (pcCity4[2]) city = pcCity4[2].trim();
          work.splice(i, 1);
          break;
        }
        const cityPc4 = /^([\p{L}][\p{L}\s.'’-]*?)\s+(\d{4})$/u.exec(seg);
        if (cityPc4) {
          city = cityPc4[1]!.trim();
          postalCode = cityPc4[2]!;
          work.splice(i, 1);
          break;
        }
      }
    }

    // Remaining locality segment after/before postcode (e.g. "Pessano con Bornage MI" or "Compiobbi, Firenze" or "Veurne")
    if (!city && work.length > 0) {
      const tail = work[work.length - 1]!;
      const itProv = /^([\p{L}][\p{L}\s.'’-]{1,40}?)\s+\(?([A-Z]{2})\)?$/u.exec(tail);
      if (country === 'IT' && itProv) {
        city = itProv[1]!.trim();
        region = itProv[2]!;
        work.pop();
      } else if (!/\d/u.test(tail) && !UK_STREET_OR_ESTATE_RE.test(tail) && !isOrganizationNameOnly(tail, options.companyName)) {
        // Check if there are two locality segments like "Compiobbi, Firenze" after postcode was removed
        if (postalCode && work.length >= 2 && !/\d/u.test(work[work.length - 2]!) && !isOrganizationNameOnly(work[work.length - 2]!, options.companyName)) {
          region = work.pop()!;
          city = work.pop()!;
        } else {
          city = work.pop()!;
        }
      }
    } else if (city && country === 'IT' && work.length > 0 && !/\d/u.test(work[work.length - 1]!)) {
      // e.g. "Via Aretina 388, 50061 Compiobbi, Firenze" -> 50061 Compiobbi gave city="Compiobbi", next segment was "Firenze"
      const last = work[work.length - 1]!;
      if (!/^via\b|^viale\b|^piazza\b|^corso\b/iu.test(last) && !isOrganizationNameOnly(last, options.companyName)) {
        region = work.pop()!;
      }
    }
  }

  city ??= options.fallbackCity?.trim() || undefined;
  region ??= options.fallbackRegion?.trim() || undefined;

  const { street, streetNumber } = splitStreetAndNumber(work.join(', '), country);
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
      tag === 'footer' ||
      tag === 'header' ||
      el.getAttribute('role') === 'contentinfo' ||
      el.getAttribute('data-elementor-type') === 'footer' ||
      el.classList.contains('site-footer') ||
      el.classList.contains('elementor-location-footer');
    if (!isChrome) continue;
    if ([...seenRoots].some((r) => r.contains(el))) continue;
    seenRoots.add(el);
    const text = (el.textContent ?? '').replace(/\s+/gu, ' ').trim();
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

function readLabeledValue(labelEl: Element, cardRoot: Element): string | undefined {
  if (labelEl.localName === 'dt') {
    const dd = labelEl.nextElementSibling;
    return dd?.localName === 'dd' ? elementLines(dd) : undefined;
  }
  if (labelEl.localName === 'th') {
    const td = labelEl.nextElementSibling;
    return td?.localName === 'td' ? elementLines(td) : undefined;
  }
  const parent = labelEl.parentElement;
  if (!parent || parent === cardRoot) return undefined;
  const inline = elementLines(parent, labelEl).trim();
  if (inline) return inline;
  const sib = parent.nextElementSibling;
  return sib && cardRoot.contains(sib) ? elementLines(sib) : undefined;
}

function looksLikeUnlabeledAddressParagraph(text: string): boolean {
  const trimmed = text.replace(/\s+/gu, ' ').trim();
  if (trimmed.length < 8 || trimmed.length > 200) return false;
  if (PROSE_DESCRIPTION_RE.test(trimmed) || /@/u.test(trimmed) || /https?:\/\/|www\./iu.test(trimmed)) return false;
  if (UK_FULL_POSTCODE_RE.test(trimmed) || IE_EIRCODE_RE.test(trimmed) || CA_POSTCODE_RE.test(trimmed) || BR_POSTCODE_RE.test(trimmed)) {
    return true;
  }
  const parts = trimmed.split(/\s*,\s*/u).filter(Boolean);
  if (parts.length >= 2 && UK_DIRTY_POSTCODE_TAIL_RE.test(parts[parts.length - 1]!)) return true;
  if (/[a-z]{3}\.$/u.test(trimmed) || trimmed.split(/\s+/u).length > 16) return false;
  if (parts.length >= 2 && /\d/u.test(trimmed) && /\b(?:road|rd|street|st|way|lane|drive|avenue|close|court|park|estate|straße|str\.|weg|straat|laan|rue|via|calle|avenida|mah\.?|mahallesi|cad\.?|caddesi|sokak|sk\.?|osb)\b/iu.test(trimmed)) {
    return true;
  }
  return false;
}

const LABEL_TAGS_FOR_ADDR = new Set(['dt', 'th', 'strong', 'b', 'label']);
const MAP_MARKER_CLASS_RE = /(?:map-marker|map-pin|location-dot|icon-location|fa-map-marker|fa-location)/iu;
const LABEL_OR_TITLE_CLASS_RE = /(?:label|title)/iu;

/** Extract and parse the member's full address within the card's owned DOM boundary. */
export function extractDirectoryCardAddress(options: ExtractDirectoryCardAddressOptions): DirectoryAddress | undefined {
  const { node, pageUrl, owned, companyName, modalAddressBlock, phoneCountryHint, secretariatFingerprints } = options;
  const catalogSingleCountry = options.catalogSingleCountry ?? (() => {
    const directory = findAssociationDirectoryByDomain(pageUrl);
    return directory?.internationalMembers === false && directory.countryIso !== 'EU'
      ? directory.countryIso
      : undefined;
  })();

  const ownedEls: readonly Element[] = options.ownedElements ?? (() => {
    const acc: Element[] = [];
    const walk = (cur: Element) => {
      for (const child of cur.children) {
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
    ownedEls.find((el) => el.classList.contains('member-country') || el.getAttribute('itemprop') === 'addressCountry')?.textContent ??
    undefined;

  let rawCandidate: string | undefined;
  let fallbackCity: string | undefined;
  let fallbackRegion: string | undefined;
  let fallbackPostalCode: string | undefined;
  let explicitCountry = explicitCountryAttr;

  // 1) Table row (`<tr>` card): read aligned columns
  if (node.localName === 'tr') {
    const cells = [...node.children].filter((c) => c.localName === 'td' || c.localName === 'th');
    const headers = [...(node.closest('table')?.querySelectorAll('thead th, tr:first-child > th') ?? [])].map((h) =>
      (h.textContent ?? '').replace(/\s+/gu, ' ').trim(),
    );
    if (headers.length > 0) {
      headers.forEach((h, idx) => {
        const cell = cells[idx];
        if (!cell) return;
        const val = elementLines(cell).trim();
        if (!val) return;
        if (!rawCandidate && ADDRESS_FIELD_LABEL_RE.test(h)) rawCandidate = val;
        else if (!fallbackCity && CITY_FIELD_LABEL_RE.test(h)) fallbackCity = val.replace(/\s+/gu, ' ').trim();
        else if (!fallbackRegion && REGION_FIELD_LABEL_RE.test(h)) fallbackRegion = val.replace(/\s+/gu, ' ').trim();
        else if (!fallbackPostalCode && POSTCODE_FIELD_LABEL_RE.test(h)) fallbackPostalCode = val.replace(/\s+/gu, ' ').trim();
        else if (!explicitCountry && COUNTRY_FIELD_LABEL_RE.test(h)) explicitCountry = val.replace(/\s+/gu, ' ').trim();
      });
      if (!rawCandidate && (fallbackCity || fallbackRegion || fallbackPostalCode)) {
        rawCandidate = [fallbackPostalCode, fallbackCity, fallbackRegion, explicitCountry].filter(Boolean).join(', ');
      }
    }
  }

  // 2) Same-card modal address section (e.g. Bootstrap modal with <h2>Address</h2>)
  if (!rawCandidate && modalAddressBlock) {
    rawCandidate = elementLines(modalAddressBlock, undefined, ADDRESS_FIELD_LABEL_RE);
  }

  // 3) Schema.org microdata
  if (!rawCandidate) {
    const micro = ownedEls.find((el) => el.getAttribute('itemprop') === 'address');
    if (micro) {
      let locality: string | undefined;
      let region: string | undefined;
      let postal: string | undefined;
      let country: string | undefined;
      for (const el of ownedEls) {
        if (!micro.contains(el)) continue;
        const prop = el.getAttribute('itemprop');
        if (prop === 'addressLocality') locality ??= el.textContent?.trim();
        else if (prop === 'addressRegion') region ??= el.textContent?.trim();
        else if (prop === 'postalCode') postal ??= el.textContent?.trim();
        else if (prop === 'addressCountry') country ??= el.textContent?.trim();
      }
      rawCandidate = elementLines(micro);
      fallbackCity ??= locality;
      fallbackRegion ??= region;
      fallbackPostalCode ??= postal;
      explicitCountry ??= country;
    }
  }

  // 4) Explicit labeled rows (dt/dd, th/td, strong/b/label/span.label) inside card
  if (!rawCandidate) {
    for (const label of ownedEls) {
      const cls = label.getAttribute('class') ?? '';
      if (!LABEL_TAGS_FOR_ADDR.has(label.localName) && !(cls && LABEL_OR_TITLE_CLASS_RE.test(cls))) continue;
      const labelText = (label.textContent ?? '').replace(/\s+/gu, ' ').trim();
      if (!labelText || labelText.length > 36) continue;
      if (!rawCandidate && ADDRESS_FIELD_LABEL_RE.test(labelText)) {
        rawCandidate = readLabeledValue(label, node);
      } else if (!fallbackCity && CITY_FIELD_LABEL_RE.test(labelText)) {
        fallbackCity = readLabeledValue(label, node)?.replace(/\s+/gu, ' ').trim();
      } else if (!fallbackRegion && REGION_FIELD_LABEL_RE.test(labelText)) {
        fallbackRegion = readLabeledValue(label, node)?.replace(/\s+/gu, ' ').trim();
      } else if (!fallbackPostalCode && POSTCODE_FIELD_LABEL_RE.test(labelText)) {
        fallbackPostalCode = readLabeledValue(label, node)?.replace(/\s+/gu, ' ').trim();
      } else if (!explicitCountry && COUNTRY_FIELD_LABEL_RE.test(labelText)) {
        explicitCountry = readLabeledValue(label, node)?.replace(/\s+/gu, ' ').trim();
      }
    }
  }

  // 5) Semantic address elements & map-marker containers
  if (!rawCandidate) {
    for (const el of ownedEls) {
      const cls = el.getAttribute('class') ?? '';
      const isAddrTag = el.localName === 'address' || el.classList.contains('address') || el.classList.contains('member-address');
      const isMarker = !isAddrTag && Boolean(cls) && MAP_MARKER_CLASS_RE.test(cls);
      if (!isAddrTag && !isMarker) continue;
      const target = isMarker && (el.localName === 'i' || el.localName === 'svg' || (el.localName === 'span' && /icon/iu.test(cls)))
        ? (el.parentElement ?? el)
        : el;
      rawCandidate = elementLines(target);
      break;
    }
  }

  // 6) Data attribute fallback (e.g. data-member-address)
  if (!rawCandidate) {
    const attrAddr = node.getAttribute('data-member-address')?.trim();
    if (attrAddr) rawCandidate = attrAddr;
  }

  // 7) Short unlabeled address paragraph inside card details (e.g. <div class="details"><p>..., WA4 4BT</p></div>)
  if (!rawCandidate) {
    for (const p of ownedEls) {
      if (p.localName !== 'p') continue;
      let inDialog = false;
      for (let anc: Element | null = p; anc && anc !== node; anc = anc.parentElement) {
        if (anc.classList.contains('modal') || anc.getAttribute('role') === 'dialog') { inDialog = true; break; }
      }
      if (inDialog) continue;
      const text = elementLines(p);
      if (looksLikeUnlabeledAddressParagraph(text)) {
        rawCandidate = text;
        break;
      }
    }
  }

  if (!rawCandidate && (fallbackCity || fallbackRegion || fallbackPostalCode)) {
    rawCandidate = [fallbackPostalCode, fallbackCity, fallbackRegion, explicitCountry].filter(Boolean).join(', ');
  }
  if (!rawCandidate) return undefined;

  const parsed = parseDirectoryCardAddress(rawCandidate, {
    companyName,
    explicitCountry,
    fallbackCity,
    fallbackRegion,
    fallbackPostalCode,
    phoneCountryHint,
    catalogSingleCountry,
  });
  if (!parsed) return undefined;

  if (secretariatFingerprints && secretariatFingerprints.size > 0) {
    const fp = addressSecretariatFingerprint(parsed);
    if (fp && secretariatFingerprints.has(fp)) return undefined;
  }
  return parsed;
}
