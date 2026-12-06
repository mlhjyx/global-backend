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
  companyNorm?: string;
  modalAddressBlock?: Element;
  phoneCountryHint?: string;
  catalogSingleCountry?: string | null;
  secretariatFingerprints?: ReadonlySet<string>;
  tableHeadersCache?: WeakMap<Element, readonly string[]>;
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
/** Malformed or outward-only UK postcode tokens at the tail of a UK address so invalid postcodes are stripped rather than emitted. */
const UK_DIRTY_POSTCODE_TAIL_RE =
  /^(?:[A-Z]{1,2}\s*\d[A-Z]{2}|[A-Z]\d{3}\s*\d[A-Z]{2}|(?:EC[1-4]|WC[12])\s*\d[A-Z]{2}|[A-PR-UWYZ][A-HK-Y]?\d[A-Z\d]?)$/iu;

const IE_EIRCODE_RE = /\b([AC-FHKNPRTV-Y]\d{2}|D6W)\s*([0-9AC-FHKNPRTV-Y]{4})\b/iu;
const CA_POSTCODE_RE = /\b([ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTVWXYZ])\s?(\d[ABCEGHJ-NPRSTVWXYZ]\d)\b/iu;
const NL_POSTCODE_RE = /\b([1-9]\d{3})\s?([A-Z]{2})\b/u;
const BR_POSTCODE_RE = /\b(\d{5})-(\d{3})\b/u;
const PL_POSTCODE_RE = /\b(\d{2}-\d{3})\b/u;
const PT_POSTCODE_RE = /\b(\d{4}-\d{3})\b/u;

const LEADING_ADDRESS_LABEL_RE =
  /^(?:(?:(?:head|registered|main|corporate|branch|business|company|postal|mailing|factory|plant|works|central|uk|us|eu|production|manufacturing|street|office)\s+){0,3}(?:address|office|headquarters|hq|site|plant|location|premises|anschrift|hausanschrift|postanschrift|firmensitz|hauptsitz|hauptverwaltung|zentrale|stammhaus|standort(?:\s+[\p{L}\p{N}.'’-]{1,24})?|werk(?:\s+[\p{L}\p{N}.'’-]{1,20})?|(?:zweig)?niederlassung(?:\s+[\p{L}.'’-]{1,24})?|betriebsstätte(?:\s+[\p{L}.'’-]{1,24})?|adresse|si[èe]ge(?:\s+social)?|endere[cç]o|morada|sede(?:\s+legale|\s+operativa)?|adres(?:i)?|açık\s+adres|merkez(?:\s+ofis|\s+adres(?:i)?)?|fabrika(?:\s+adres(?:i)?)?|iletişim\s+adresi|indirizzo|direcci[óo]n|domicilio)\s*[:\-–—]+\s*)/iu;

const PLACEHOLDER_ADDRESS_RE =
  /^(?:no\s+(?:address|location|information|data)(?:\s+provided|\s+available)?|not\s+(?:provided|available|applicable|specified)|n\/?a|none|null|tbc|tba|[-–—.]+)[.!\s]*$/iu;

const NON_ADDRESS_TAIL_LINE_RE =
  /^(?:(?:tel|phone|telefon|telefone|telefoon|t[ée]l|gsm|cep|mob(?:ile)?|fax|telefax|faks|e-?mail|mail|e-?posta|correo|courriel|web(?:\s*site|seite)?|site|url|homepage)\b\s*[:.\-–—]?|(?:https?:\/\/|www\.)\S+)/iu;

const PROSE_DESCRIPTION_RE =
  /\b(?:is\s+a\b|are\s+a\b|was\s+founded|founded\s+in|established\s+in|speciali[sz](?:es|ing)\s+in|leading\s+(?:provider|manufacturer|supplier|global)|we\s+(?:provide|offer|manufacture|design|deliver)|ist\s+ein(?:e)?\b|wurde\s+\d{4}\s+gegr[üu]ndet|bietet\b|entwickelt\b)/iu;

/** Words indicating a UK segment is a street, building or industrial park rather than a Post Town. */
const UK_STREET_OR_ESTATE_RE =
  /\b(?:road|rd|street|way|lane|ln|drive|dr|avenue|ave|close|court|ct|place|pl|terrace|crescent|grove|gardens|mews|walk|rise|row|mead|end|gate|yard|wharf|quay|approach|parade|boulevard|blvd|highway|motorway|bypass|circus|square|sq|industrial\s+estate|trading\s+estate|business\s+(?:park|centre|center)|technology\s+park|science\s+park|enterprise\s+park|retail\s+park|commercial\s+park|office\s+park|estate|park|works|mill|mills|studios|house|building|buildings|chambers|tower|towers|plaza|centre|center|complex|campus|farm|barn|cottage|lodge|manor|hall|grange|heights|point|units?|suite|floor|level|block)\b|\bst\.?$|^(?:unit|suite|apt|flat|floor|level|block|bldg|po\s+box)\b|^\d+\s+[a-z]/iu;

const TR_STREET_MARKER_RE =
  /\b(?:mah\.?|mahalle(?:si)?|mh\.?|cad\.?|cadde(?:si)?|cd\.?|sk\.?|sok\.?|sokak|blv\.?|bulvar[ıi]?|osb|o\.s\.b\.?|organize\s+sanayi|san\.?\s*(?:ve\s*)?tic|sanayi\s+sitesi|sitesi|iş\s*merkezi|plaza|blok|kat\b|daire\b|[kd]\s*:\s*\d|no\s*[:.]?\s*\d|küme\s*evler|mevkii|yolu|civar[ıi])\b/iu;

export const TR_STREET_ENDPOINT_RE =
  /^(.*(?:\b(?:no|nr|numara|kap[ıi]|daire|kat|[kd])\s*[:.]?\s*\d[A-Za-z0-9]{0,15}(?:\s*[/-]\s*[A-Za-z0-9]{1,15}){0,4}(?:\s+[A-Za-z](?=\s))?|\b(?:mah\.?|mahalle(?:si)?|mh\.?|cad\.?|cadde(?:si)?|cd\.?|sk\.?|sok\.?|sokak|blv\.?|bulvar[ıi]?|yol[u]?|osb|o\.s\.b\.?|organize\s+sanayi(?:\s+b[öo]lgesi)?|sanayi\s+sitesi|sitesi|iş\s*merkezi|merkezi|plaza|kule(?:leri)?|rezidans|iş\s*han[ıi]|han[ıi]|blok(?:lar[ıi])?|apt\.?|apartman[ıi]|kamp[üu]s[üu]?|teknokent|teknopark)\.?))(?:[,/]\s*|\s+(?:[,/]\s*)?)([\p{L}][\p{L}\s-]{1,32})$/iu;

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
  const ch0 = trimmed.charAt(0);
  if ((ch0 === 't' || ch0 === 'T') && (/^(?:t[üu]rkiye|turkey|turkiye|tr)$/iu.test(foldTurkish(trimmed)) || /^t[üu]rkiye$/iu.test(trimmed))) return 'TR';
  if (/^(?:u\.?k\.?|g\.?b\.?|great\s+britain|united\s+kingdom)$/iu.test(trimmed)) return 'GB';
  if (/^(?:usa|u\.?s\.?a\.?|united\s+states(?:\s+of\s+america)?)$/iu.test(trimmed)) return 'US';
  if (/^(?:ireland|republic\s+of\s+ireland|eire|éire)$/iu.test(trimmed)) return 'IE';
  if (/^(?:the\s+netherlands|netherlands|nederland|holland)$/iu.test(trimmed)) return 'NL';
  return normalizeCountryValue(trimmed) ?? undefined;
}

const SKIP_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'button', 'svg']);
const BLOCK_LINE_TAGS = new Set(['p', 'div', 'li', 'tr', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

export function elementLines(
  el: Element,
  skipElement?: Element,
  skipHeadingLabelRe?: RegExp,
  allowElement?: (candidate: Element) => boolean,
): string {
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
    if (elem !== el && allowElement && !allowElement(elem)) return;
    if (tag === 'br') {
      chunks.push('\n');
      return;
    }
    if (skipHeadingLabelRe && /^h[1-6]$/u.test(tag) && skipHeadingLabelRe.test(foldTurkish((elem.textContent ?? '').trim()))) {
      return;
    }
    const isBlock = BLOCK_LINE_TAGS.has(tag);
    if (isBlock) chunks.push('\n');
    for (let child = elem.firstChild; child; child = child.nextSibling) walk(child);
    if (isBlock) chunks.push('\n');
  };
  walk(el);
  return chunks.join('');
}

function cleanRawAddressText(input: string, companyName?: string, companyNorm?: string): string | undefined {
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
  if (companyName && kept.length === 1 && Math.abs(joined.length - companyName.length) <= 16) {
    const a = normalizeCompanyName(joined);
    const b = companyNorm ?? normalizeCompanyName(companyName);
    if (a && b && a === b) return undefined;
  }
  return joined;
}

const BUILDING_OR_PARK_CLAUSE_RE =
  /\b(?:house|building|buildings|bldg|tower|towers|plaza|court|chambers|hall|manor|lodge|cottage|barn|farm|works|mill|mills|foundry|studios|wharf|quay|yard|park|estate|campus|centre|center|complex|village|hub|mews|offices|unit|units|suite|suites|floor|level|block|blok|pavilion|po\s+box|p\.?o\.?\s+box|postfach|road|rd|street|st|way|lane|ln|drive|dr|avenue|ave|close|place|pl|terrace|crescent|grove|gardens|walk|rise|row|gate|square|sq|boulevard|blvd|highway|approach|parade|straße|strasse|str\.|weg|platz|allee|ring|damm|ufer|gasse|chaussee|industriepark|gewerbepark|gewerbegebiet|technologiepark|büropark|haus|gebäude|halle|rue|chemin|cours|voie|zone\s+industrielle|via|viale|piazza|corso|zona\s+industriale|calle|avenida|pol[íi]gono\s+industrial|straat|laan|bedrijvenpark|industrieterrein|mah\.?|mahalle(?:si)?|mh\.?|cad\.?|cadde(?:si)?|cd\.?|sk\.?|sok\.?|sokak|blv\.?|bulvar[ıi]?|osb|o\.s\.b\.?|organize\s+sanayi|sanayi\s+sitesi|sitesi|iş\s*merkezi|ticaret\s*merkezi|iş\s*han[ıi]|teknokent|teknopark|kamp[üu]s[üu]?)\b|^(?:office|room|apt|flat)\s+[A-Za-z0-9]|^(?!main\b|head\b|uk\b|us\b|eu\b|branch\b|production\b|manufacturing\b)[\p{L}\s]{3,}\s+factory$/iu;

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
  if (!trimmed || BUILDING_OR_PARK_CLAUSE_RE.test(trimmed)) return false;
  if (!companyName || Math.abs(trimmed.length - companyName.length) > 20) return false;
  const plain = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (plain(trimmed) === plain(companyName)) return true;
  // Do not reject a single-word town name (e.g. "Chester") as a city when the company is "CHESTER (UK) LIMITED"
  if (!/\s/u.test(trimmed) && /\s/u.test(companyName.trim())) return false;
  const segNorm = normalizeCompanyName(trimmed);
  const compNorm = getCompanyNorm ? getCompanyNorm() : normalizeCompanyName(companyName);
  return Boolean(segNorm && compNorm && segNorm === compNorm);
}

function isLeadingCompanyClause(clause: string, companyName?: string, getCompanyNorm?: () => string): boolean {
  const trimmed = clause.trim();
  if (!trimmed || BUILDING_OR_PARK_CLAUSE_RE.test(trimmed)) return false;
  if (isOrganizationNameOnly(trimmed, companyName, getCompanyNorm)) return true;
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

    // Never strip a physical building, estate, park, unit, or street clause
    if (BUILDING_OR_PARK_CLAUSE_RE.test(head)) break;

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

    // 5) Member's own company name or explicit corporate legal-entity addressee ("... Ltd", "... LLP", "... GmbH")
    const headWithoutDiv = head.replace(/\(\s*(?:a\s+)?(?:trading\s+)?division\s+of\s+[^)]+\)/giu, '').trim();
    if (isLeadingCompanyClause(headWithoutDiv, companyName, getCompanyNorm) ||
        (!/\d/u.test(headWithoutDiv) && EXPLICIT_LEGAL_ENTITY_END_RE.test(headWithoutDiv))) {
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
  const stripped = trimmed
    .replace(/(?:[\s,/;–—-]*\(|[\s,/;–—-]+)?(?:OT\.?(?=\s)|[Oo]rtsteil\b)\s*[\p{L}\p{N}\s.'’-]{1,60}?\)?$/u, '')
    .trim();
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

  // Continental / BR post-positioned number ("Hauptstraße 12a", "Av. Central, 1000")
  if (country && ['DE', 'NL', 'BE', 'AT', 'CH', 'IT', 'ES', 'PT', 'BR', 'PL', 'SE', 'NO', 'DK', 'FI', 'TR'].includes(country)) {
    if (clauses.length === 2 && /^\d+[A-Za-z]?(?:[/-]\d+[A-Za-z]?)?$/u.test(clauses[1]!) && /\p{L}/u.test(clauses[0]!)) {
      return { street: cleaned, streetNumber: clauses[1]! };
    }
    const postMatch = /^([\p{L}][\p{L}\p{N}\s.'’-]{2,}?)\s+(\d{1,5}[A-Za-z]?(?:[/-]\d{1,4}[A-Za-z]?)?)$/u.exec(lastClause);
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
  const streetNumber = parts.streetNumber?.trim() || undefined;
  const city = parts.city?.replace(/[.,;:\s]+$/gu, '').trim() || undefined;
  const region = parts.region?.replace(/[.,;:\s]+$/gu, '').trim() || undefined;
  // Rule 7: if the address field before locality only repeats the institution/company name without a street, street is omitted.
  if (street && isOrganizationNameOnly(street, companyName, getCompanyNorm) && !streetNumber) {
    street = undefined;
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
  // Match 5-digit valid Turkish postal codes (plate 01..81 + 3 digits), excluding door/unit/room numbers and numbered streets.
  const re = /(?:^|[\s,;(/])((?:0[1-9]|[1-7]\d|8[01])\d{3})(?=$|[\s,;)/])/gu;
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
    const pkPrefix = /(\b(?:pk|p\.k\.|posta\s+kodu)\s*[:.]?\s*)$/iu.exec(foldTurkish(before));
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
  // Official Turkish district (ilçe) names never contain hyphens; "<Semt> - <İlçe>" separates neighborhood from district.
  const hyphenSplit = /^(.+?)\s*[-–—]\s*([\p{L}]{2,24})$/u.exec(trimmed);
  if (hyphenSplit) {
    const semt = hyphenSplit[1]!.trim();
    const ilce = turkishTitleCase(hyphenSplit[2]!);
    const combinedStreet = streetPrefix
      ? (/[.,/-]$/u.test(streetPrefix) ? `${streetPrefix} ${semt}` : `${streetPrefix} ${semt}`)
      : semt;
    return { streetOut: combinedStreet.trim(), districtOut: ilce };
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
          const prev = work[work.length - 1]!.replace(/\b\d{5}\b/gu, '').replace(/\s+/gu, ' ').trim();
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
  const postalCode = bodyPc ?? (options.fallbackPostalCode && /^(?:0[1-9]|[1-7]\d|8[01])\d{3}$/u.test(options.fallbackPostalCode) ? options.fallbackPostalCode : undefined);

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

/** Parse a cleaned or raw address text into a contract-validated DirectoryAddress. */
export function parseDirectoryCardAddress(
  rawInput: string,
  options: ParseDirectoryCardAddressOptions = {},
): DirectoryAddress | undefined {
  const raw = cleanRawAddressText(rawInput, options.companyName, options.companyNorm);
  if (!raw) return undefined;
  if (PROSE_DESCRIPTION_RE.test(raw)) return undefined;

  // Split period-separated UK country tokens (e.g. "... Hertfordshire. U.K., EN6 ...") without stripping abbreviation periods
  const segments = raw
    .replace(/\.\s+(?=(?:U\.?K\.?|United\s+Kingdom|Great\s+Britain|England|Scotland|Wales|Northern\s+Ireland)(?:$|[\s,;]))/giu, ', ')
    .split(/[\n,;]+/u)
    .map((s) => s.replace(/\s+/gu, ' ').trim())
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

  const caMatch = !ukPostcode && !iePostcode ? CA_POSTCODE_RE.exec(raw) : null;
  const caPostcode = caMatch ? `${caMatch[1]!.toUpperCase()} ${caMatch[2]!.toUpperCase()}` : undefined;
  if (caPostcode) country ??= 'CA';

  const brMatch = !ukPostcode ? BR_POSTCODE_RE.exec(raw) : null;
  const brPostcode = brMatch ? `${brMatch[1]!}-${brMatch[2]!}` : undefined;
  if (brPostcode) country ??= 'BR';

  // Trailing explicit country name in segments (e.g. "Italy", "United Kingdom", "GB", "USA")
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
  if (!country && /\bSingapore\b/iu.test(raw) && /\b\d{6}\b/u.test(raw)) {
    country = 'SG';
  }

  if (!country && /\b(?:D|DE)-\d{5}\b/u.test(raw)) {
    country = 'DE';
  }

  // Dutch postcode ("1234 AB Town")
  const nlMatch = !country || country === 'NL' ? NL_POSTCODE_RE.exec(raw) : null;
  if (nlMatch && !['SA', 'SD', 'SS'].includes(nlMatch[2]!) && !AU_STATES.has(nlMatch[2]!)) {
    country ??= 'NL';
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
    // Handle US state + 5/9-digit ZIP segments (including single-line "<Street> <City> <ST> <ZIP> USA")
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
      const cs = /^([\p{L}\s.'-]{1,60}?)\s+([A-Z]{2})\s+(\d{5}(?:-\d{4})?)$/u.exec(segNoUsa);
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
      const brCityState = /^([\p{L}\s.'-]{1,60}?)\s*[-/]\s*([A-Z]{2})$/u.exec(work[work.length - 1]!);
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
  } else {
    // Continental Europe (DE, IT, FR, ES, BE, AT, CH, PL, PT, ...) & TW
    const isFourDigitCountry = country !== undefined && ['BE', 'AT', 'CH', 'DK', 'NO', 'LU', 'HU', 'SI'].includes(country);
    const plMatch = country === 'PL' ? PL_POSTCODE_RE.exec(raw) : null;
    const ptMatch = country === 'PT' ? PT_POSTCODE_RE.exec(raw) : null;
    if (plMatch) postalCode = plMatch[1];
    if (ptMatch) postalCode = ptMatch[1];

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
      // "<Street> - <5-digit postcode>"
      if (!isFourDigitCountry) {
        const streetDashPc = /^(.+?)\s+[-–—]\s+(?:[A-Z]{1,2}-)?(\d{5})$/u.exec(seg);
        if (streetDashPc) {
          postalCode = streetDashPc[2]!;
          work[i] = streetDashPc[1]!.trim();
          break;
        }
        const pcCity5 = /^(?:[A-Z]{1,2}-)?(\d{5})(?:\s+([\p{L}][\p{L}\s.'’()/–—-]{0,80}))?$/u.exec(seg);
        if (pcCity5 && !(i === 0 && work.length > 1 && UK_STREET_OR_ESTATE_RE.test(pcCity5[2] ?? ''))) {
          postalCode = pcCity5[1]!;
          if (pcCity5[2]) city = pcCity5[2].trim();
          work.splice(i, 1);
          break;
        }
      } else {
        const pcCity4 = /^(?:[A-Z]{1,2}-)?(\d{4})(?:\s+([\p{L}][\p{L}\s.'’-]{0,80}))?$/u.exec(seg);
        if (pcCity4 && i > 0) {
          postalCode = pcCity4[1]!;
          if (pcCity4[2]) city = pcCity4[2].trim();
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

    // Remaining locality segment after/before postcode (e.g. "<City> <2-letter province>" or "<Locality>, <Province>")
    if (!city && work.length > 0) {
      const tail = work[work.length - 1]!;
      const itProv = /^([\p{L}][\p{L}\s.'’-]{1,40}?)\s+\(?([A-Z]{2})\)?$/u.exec(tail);
      if (country === 'IT' && itProv) {
        city = itProv[1]!.trim();
        region = itProv[2]!;
        work.pop();
      } else if (!/\d/u.test(tail) && !UK_STREET_OR_ESTATE_RE.test(tail) && !isOrganizationNameOnly(tail, options.companyName)) {
        if (postalCode && work.length >= 2 && !/\d/u.test(work[work.length - 2]!) && !isOrganizationNameOnly(work[work.length - 2]!, options.companyName)) {
          region = work.pop()!;
          city = work.pop()!;
        } else {
          city = work.pop()!;
        }
      }
    } else if (city && country === 'IT' && work.length > 0 && !/\d/u.test(work[work.length - 1]!)) {
      const last = work[work.length - 1]!;
      if (!/^via\b|^viale\b|^piazza\b|^corso\b/iu.test(last) && !isOrganizationNameOnly(last, options.companyName)) {
        region = work.pop()!;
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
      tag === 'footer' ||
      tag === 'header' ||
      el.getAttribute('role') === 'contentinfo' ||
      el.classList.contains('site-footer') ||
      el.classList.contains('site-header');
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

function readLabeledValue(labelEl: Element, cardRoot: Element, owned?: (el: Element) => boolean): string | undefined {
  if (labelEl.localName === 'dt') {
    const dd = labelEl.nextElementSibling;
    return dd?.localName === 'dd' && (!owned || owned(dd)) ? elementLines(dd, undefined, undefined, owned) : undefined;
  }
  if (labelEl.localName === 'th') {
    const td = labelEl.nextElementSibling;
    return td?.localName === 'td' && (!owned || owned(td)) ? elementLines(td, undefined, undefined, owned) : undefined;
  }
  const parent = labelEl.parentElement;
  if (!parent || parent === cardRoot || (owned && !owned(parent))) return undefined;
  const inline = elementLines(parent, labelEl, undefined, owned).trim();
  if (inline) return inline;
  const sib = parent.nextElementSibling;
  return sib && cardRoot.contains(sib) && (!owned || owned(sib)) ? elementLines(sib, undefined, undefined, owned) : undefined;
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
const ADDR_BOX_CLASS_RE = /(?:^|\s)(?:address|member-address)(?=$|\s)/u;
const MEMBER_COUNTRY_CLASS_RE = /(?:^|\s)member-country(?=$|\s)/u;

/** Extract and parse the member's full address within the card's owned DOM boundary. */
export function extractDirectoryCardAddress(options: ExtractDirectoryCardAddressOptions): DirectoryAddress | undefined {
  const { node, pageUrl, owned, companyName, modalAddressBlock, phoneCountryHint, secretariatFingerprints } = options;
  const catalogSingleCountry = options.catalogSingleCountry !== undefined
    ? (options.catalogSingleCountry ?? undefined)
    : (() => {
        const directory = findAssociationDirectoryByDomain(pageUrl);
        return directory?.internationalMembers === false && directory.countryIso !== 'EU'
          ? directory.countryIso
          : undefined;
      })();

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
  let fallbackCity: string | undefined;
  let fallbackRegion: string | undefined;
  let fallbackPostalCode: string | undefined;
  let explicitCountry = explicitCountryAttr;

  // 1) Table row (`<tr>` card): read aligned columns when row has no colspan misalignment
  if (node.localName === 'tr') {
    const cells = [...node.children].filter((c) => c.localName === 'td' || c.localName === 'th');
    const rowHasColspan = cells.some((c) => Number(c.getAttribute('colspan') || 1) > 1);
    const table = !rowHasColspan ? node.closest('table') : null;
    const headers: readonly string[] = table
      ? (options.tableHeadersCache?.get(table) ?? (() => {
          const thEls = [...table.querySelectorAll('thead th, tr:first-child > th')];
          const computed = thEls.some((h) => Number(h.getAttribute('colspan') || 1) > 1)
            ? []
            : thEls.map((h) => foldTurkish((h.textContent ?? '').replace(/\s+/gu, ' ').trim()));
          options.tableHeadersCache?.set(table, computed);
          return computed;
        })())
      : [];
    if (headers.length > 0) {
      headers.forEach((rawHeader, idx) => {
        const h = foldTurkish(rawHeader);
        const cell = cells[idx];
        if (!cell || !owned(cell)) return;
        const val = elementLines(cell, undefined, undefined, owned).trim();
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
      rawCandidate = elementLines(micro, undefined, undefined, owned);
      fallbackCity ??= locality;
      fallbackRegion ??= region;
      fallbackPostalCode ??= postal;
      explicitCountry ??= country;
    }
  }

  // 4) Explicit labeled rows (dt/dd, th/td, strong/b/label/span.label) inside card (also fills fallbackCity / fallbackRegion)
  for (const label of ownedEls) {
    const cls = label.getAttribute('class') ?? '';
    if (!LABEL_TAGS_FOR_ADDR.has(label.localName) && !(cls && LABEL_OR_TITLE_CLASS_RE.test(cls))) continue;
    const rawLabel = (label.textContent ?? '').replace(/\s+/gu, ' ').trim();
    if (!rawLabel || rawLabel.length > 36) continue;
    const foldedLabel = foldTurkish(rawLabel);
    if (!rawCandidate && ADDRESS_FIELD_LABEL_RE.test(foldedLabel)) {
      rawCandidate = readLabeledValue(label, node, owned);
    } else if (!fallbackCity && CITY_FIELD_LABEL_RE.test(foldedLabel)) {
      fallbackCity = readLabeledValue(label, node, owned)?.replace(/\s+/gu, ' ').trim();
    } else if (!fallbackRegion && REGION_FIELD_LABEL_RE.test(foldedLabel)) {
      fallbackRegion = readLabeledValue(label, node, owned)?.replace(/\s+/gu, ' ').trim();
    } else if (!fallbackPostalCode && POSTCODE_FIELD_LABEL_RE.test(foldedLabel)) {
      fallbackPostalCode = readLabeledValue(label, node, owned)?.replace(/\s+/gu, ' ').trim();
    } else if (!explicitCountry && COUNTRY_FIELD_LABEL_RE.test(foldedLabel)) {
      explicitCountry = readLabeledValue(label, node, owned)?.replace(/\s+/gu, ' ').trim();
    }
  }

  // Inline plain-text "<Label>: <Value>" fallback for locality/province when not wrapped in <strong>/<label>
  if (!fallbackRegion || !fallbackCity) {
    for (const el of ownedEls) {
      if (el.localName !== 'p' && el.localName !== 'li' && el.localName !== 'div' && el.localName !== 'span') continue;
      if (el.firstElementChild) continue;
      const line = (el.textContent ?? '').replace(/\s+/gu, ' ').trim();
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0 || colonIdx > 24 || line.length > 80) continue;
      const key = foldTurkish(line.slice(0, colonIdx).trim());
      const val = line.slice(colonIdx + 1).trim();
      if (!val) continue;
      if (!fallbackRegion && REGION_FIELD_LABEL_RE.test(key)) fallbackRegion = val;
      else if (!fallbackCity && CITY_FIELD_LABEL_RE.test(key)) fallbackCity = val;
    }
  }

  // 5) Semantic address elements & map-marker containers
  if (!rawCandidate) {
    for (const el of ownedEls) {
      const cls = el.getAttribute('class');
      const isAddrTag = el.localName === 'address' || Boolean(cls && ADDR_BOX_CLASS_RE.test(cls));
      const isMarker = !isAddrTag && Boolean(cls && MAP_MARKER_CLASS_RE.test(cls));
      if (!isAddrTag && !isMarker) continue;
      const target = isMarker && (el.localName === 'i' || el.localName === 'svg' || (el.localName === 'span' && Boolean(cls && /icon/iu.test(cls))))
        ? (el.parentElement ?? el)
        : el;
      if (!owned(target)) continue;
      rawCandidate = elementLines(target, undefined, undefined, owned);
      break;
    }
  }

  // 6) Short unlabeled address paragraph inside card details
  if (!rawCandidate) {
    for (const p of ownedEls) {
      if (p.localName !== 'p') continue;
      let inDialog = false;
      for (let anc: Element | null = p; anc && anc !== node; anc = anc.parentElement) {
        if (anc.classList.contains('modal') || anc.getAttribute('role') === 'dialog') { inDialog = true; break; }
      }
      if (inDialog) continue;
      const text = elementLines(p, undefined, undefined, owned);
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
    companyNorm: options.companyNorm,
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
