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
const BR_POSTCODE_RE = /\b(\d{5})-(\d{3})\b/u;
const PL_POSTCODE_RE = /\b(\d{2}-\d{3})\b/u;
const PT_POSTCODE_RE = /\b(\d{4}-\d{3})\b/u;
const SPACED_5_POSTCODE_RE = /\b(?:(?:SE|CZ|SK|GR)-)?(\d{3}\s\d{2})\b/u;

const ISO_POSTAL_PREFIX_COUNTRY: Readonly<Record<string, string>> = {
  D: 'DE', DE: 'DE',
  F: 'FR', FR: 'FR',
  I: 'IT', IT: 'IT',
  E: 'ES', ES: 'ES',
  A: 'AT', AT: 'AT',
  CH: 'CH',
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
  /\b(DE|FR|IT|ES|AT|CH|BE|LU|DK|NO|SE|FI|FIN|NL|PL|PT|CZ|SK|HU|SI|[DFIEABLNSH])-(?=\d{4,5}\b|\d{2}-\d{3}\b|\d{4}-\d{3}\b|\d{3}\s\d{2}\b|\d{4}[A-Z]{2}\b)/u;

const DE_STREET_MARKER_RE =
  /(?:straße|strasse|(?<=[\p{L}]{2})str\.?\s*\d|(?<![\p{L}])str\.?\s*\d|(?<![\p{L}])(?:weg|allee|platz|ring|damm|gasse|chaussee|ufer|steige|stieg|kamp|postfach|gewerbegebiet|industriepark|gewerbepark)(?![\p{L}])|(?<![\p{L}])(?:am|im|in\s+der|zum|zur|an\s+der|auf\s+dem)\s+\p{Lu})/iu;
const FR_STREET_MARKER_RE =
  /(?<![\p{L}])(?:rue|avenue|av\.?|boulevard|bd\.?|blvd\.?|chemin|all[ée]e|impasse|place|cours|quai|faubourg|route|cedex|z\.?i\.?|z\.?a\.?|zac|b\.?p\.?)(?![\p{L}])/iu;
const IT_STREET_MARKER_RE =
  /(?<![\p{L}])(?:via|viale|piazza|corso|largo|strada|vicolo|localit[àa]|loc\.|frazione|zona\s+industriale)(?![\p{L}])/iu;
const ES_STREET_MARKER_RE =
  /(?<![\p{L}])(?:calle|c\/|avda\.?|avenida|paseo|pol[íi]gono|pol\.?\s*ind\.?|carretera|ctra\.?)(?![\p{L}])/iu;
const PL_STREET_MARKER_RE =
  /(?<![\p{L}])(?:ul\.|ulica|al\.|aleja|os\.|osiedle)\s+\p{Lu}/iu;
const FI_STREET_MARKER_RE = /(?:katu|tie|kuja|polku)(?![\p{L}])/iu;
const SE_STREET_MARKER_RE = /(?:gatan|v[äa]gen|torg|all[ée]n|gr[äa]nd)(?![\p{L}])/iu;

const CCTLD_COUNTRY_MAP: Readonly<Record<string, string>> = {
  de: 'DE', fr: 'FR', uk: 'GB', it: 'IT', es: 'ES', nl: 'NL', be: 'BE', at: 'AT',
  ch: 'CH', tr: 'TR', au: 'AU', ca: 'CA', br: 'BR', pl: 'PL', pt: 'PT', se: 'SE',
  no: 'NO', dk: 'DK', fi: 'FI', ie: 'IE', cz: 'CZ', sk: 'SK', hu: 'HU', si: 'SI',
  nz: 'NZ', sg: 'SG',
};

const DIGIT5_POSTCODE_COUNTRIES = new Set([
  'DE', 'FR', 'IT', 'ES', 'TR', 'FI', 'US', 'SE', 'MX', 'ID', 'MY', 'TH', 'HR', 'GR', 'UA',
]);
const DIGIT4_POSTCODE_COUNTRIES = new Set([
  'AT', 'CH', 'BE', 'DK', 'NO', 'LU', 'HU', 'SI', 'AU', 'NZ', 'ZA', 'BG', 'CY',
]);
const SPACED5_POSTCODE_COUNTRIES = new Set(['SE', 'CZ', 'SK', 'GR']);

const LEADING_ADDRESS_LABEL_RE =
  /^(?:(?:(?:head|registered|main|corporate|branch|business|company|postal|mailing|factory|plant|works|central|uk|us|eu|production|manufacturing|street|office)\s+){0,3}(?:address|office|headquarters|hq|site|plant|location|premises|anschrift|hausanschrift|postanschrift|firmensitz|hauptsitz|hauptverwaltung|zentrale|stammhaus|kontaktdaten|kontakt|contact\s+details|coordonn[ée]es|standort(?:\s+[\p{L}\p{N}.'’-]{1,24})?|werk(?:\s+[\p{L}\p{N}.'’-]{1,20})?|(?:zweig)?niederlassung(?:\s+[\p{L}.'’-]{1,24})?|betriebsstätte(?:\s+[\p{L}.'’-]{1,24})?|adresse|si[èe]ge(?:\s+social)?|endere[cç]o|morada|sede(?:\s+legale|\s+operativa)?|adres(?:i)?|açık\s+adres|merkez(?:\s+ofis|\s+adres(?:i)?)?|fabrika(?:\s+adres(?:i)?)?|iletişim\s+adresi|indirizzo|direcci[óo]n|domicilio)\s*[:\-–—]+\s*)/iu;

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
const STREET_FIELD_LABEL_RE =
  /^(?:street(?:\s+(?:address|name|line\s*1))?|straße|strasse|str\.?|rue|voie|via|calle|straat|rua|logradouro)\s*[:\-–—]?$/iu;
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
      const cleaned = (cur.textContent ?? '')
        .replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '')
        .replace(/[\u2028\u2029]/gu, '\n')
        .replace(/\u00A0/gu, ' ')
        .replace(/[\r\n\t\f\v]+/gu, ' ');
      chunks.push(cleaned);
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

  rawLines[0] = rawLines[0]!.replace(LEADING_ADDRESS_LABEL_RE, '').trim();
  while (rawLines.length > 0 && (!rawLines[0] || SECTION_OR_CONTACT_HEADER_LINE_RE.test(rawLines[0]))) {
    rawLines.shift();
  }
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
  /(?<=[\p{L}]{2})(?:straße|strasse|str\.|gatan|v[äa]gen|katu|tie)(?![\p{L}])|(?<![\p{L}\p{N}])(?:house|building|buildings|bldg|tower|towers|plaza|court|chambers|hall|manor|lodge|cottage|barn|farm|works|mill|mills|foundry|studios|wharf|quay|yard|park|estate|campus|centre|center|complex|village|hub|mews|offices|unit|units|suite|suites|floor|level|block|blok|pavilion|po\s+box|p\.?o\.?\s+box|postfach|road|rd|street|st|way|lane|ln|drive|dr|avenue|ave|close|place|pl|terrace|crescent|grove|gardens|walk|rise|row|gate|square|sq|boulevard|blvd|highway|approach|parade|straße|strasse|str\.|weg|platz|allee|ring|damm|ufer|gasse|chaussee|industriepark|gewerbepark|gewerbegebiet|technologiepark|büropark|haus|gebäude|halle|rue|chemin|cours|voie|zone\s+industrielle|via|viale|piazza|corso|zona\s+industriale|calle|avenida|pol[íi]gono\s+industrial|straat|laan|bedrijvenpark|industrieterrein|ul\.|ulica|aleja|mah\.?|mahalle(?:si)?|mh\.?|cad\.?|cadde(?:si)?|cd\.?|sk\.?|sok\.?|sokak|blv\.?|bulvar[ıi]?|osb|o\.s\.b\.?|organize\s+sanayi|sanayi\s+sitesi|sitesi|iş\s*merkezi|ticaret\s*merkezi|iş\s*han[ıi]|teknokent|teknopark|kamp[üu]s[üu]?)(?![\p{L}\p{N}])|^(?:office|room|apt|flat)\s+[A-Za-z0-9]|^(?!main\b|head\b|uk\b|us\b|eu\b|branch\b|production\b|manufacturing\b)[\p{L}\s]{3,80}\s+factory$/iu;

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

    // 4b) "<Trading/Division Name>, A Division of <Parent>, <Street>" -> strip both division name and affiliation clause
    if (clauses.length >= 2 && CORPORATE_AFFILIATION_CLAUSE_RE.test(clauses[1]!) && !/\d/u.test(head)) {
      clauses.shift();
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

  // Continental / BR post-positioned number ("Hauptstraße 12a", "Av. Central, 1000", "Straße 8 + 13", "Weg 10 - 12")
  if (country && ['DE', 'NL', 'BE', 'AT', 'CH', 'IT', 'ES', 'PT', 'BR', 'PL', 'SE', 'NO', 'DK', 'FI', 'TR', 'CZ', 'SK', 'HU', 'SI'].includes(country)) {
    if (clauses.length === 2 && /^\d+[A-Za-z]?(?:[/-]\d+[A-Za-z]?)?$/u.test(clauses[1]!) && /\p{L}/u.test(clauses[0]!)) {
      return { street: cleaned, streetNumber: clauses[1]! };
    }
    const postMatch = /^([\p{L}][\p{L}\p{N}\s.'’-]{2,80}[^\s])\s+(\d{1,5}[A-Za-z]?(?:\s{0,2}[-–—/+&]\s{0,2}\d{1,4}[A-Za-z]?)?)$/u.exec(lastClause);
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

  // UK county or dirty UK postcode on UK context
  if (!country && segments.some(isUkCounty)) country = 'GB';
  if (!country && segments.length >= 2 && UK_DIRTY_POSTCODE_TAIL_RE.test(segments[segments.length - 1]!)) {
    const prev = segments[segments.length - 2]!;
    if (isUkCounty(prev) || options.phoneCountryHint === 'GB') country = 'GB';
  }

  // Canadian province / Australian state / US state + ZIP (prioritized over ambiguous 4-digit + 2-letter street/box tokens)
  if (!country) {
    for (const seg of segments.slice(-2)) {
      const lower = seg.toLowerCase();
      if (CA_PROVINCES.has(lower) && lower.length > 2) { country = 'CA'; break; }
      if (AU_STATE_NAMES.has(lower)) { country = 'AU'; break; }
      const auMatch = /\b(NSW|VIC|QLD|TAS|ACT)\s+\d{4}\b/u.exec(seg);
      if (auMatch) { country = 'AU'; break; }
      const usMatch = /(?:^|[,\s])([A-Z]{2})\s+\d{5}(?:-\d{4})?(?:\s+USA?)?$/u.exec(seg);
      if (usMatch && US_STATES.has(usMatch[1]!)) { country = 'US'; break; }
    }
    if (!country && segments.length >= 2) {
      const lastSeg = segments[segments.length - 1]!;
      const prevSeg = segments[segments.length - 2]!;
      if (/^\d{5}(?:-\d{4})?$/u.test(lastSeg) && US_STATES.has(prevSeg.trim())) {
        country = 'US';
      }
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
  const hasDigit5Postcode = segments.some((s) => /^(?:[A-Z]{1,2}-)?\d{5}(?:\s+\p{L}|$)/u.test(s) || /\s[-–—]\s(?:[A-Z]{1,2}-)?\d{5}$/u.test(s));
  const hasDigit4Postcode = !hasDigit5Postcode && segments.some((s) => /^(?:[A-Z]{1,2}-)?[1-9]\d{3}\s+\p{Lu}/u.test(s) || /\b[1-9]\d{3}$/u.test(s));
  const hasSpaced5Postcode = !hasDigit5Postcode && SPACED_5_POSTCODE_RE.test(raw);
  const hasPlPostcode = !hasDigit5Postcode && PL_POSTCODE_RE.test(raw);
  const hasPtPostcode = !hasDigit5Postcode && PT_POSTCODE_RE.test(raw);

  // Unambiguous language-specific street marker + compatible postal code format (works even on .org/.com directories)
  if (!country) {
    if (hasDigit5Postcode) {
      const hasFrPostcodeRange = segments.some((s) => /^(?:(?:F|FR)-)?(?:0[1-9]|[1-8]\d|9[0-8])\d{3}(?:\s+\p{L}|$)/u.test(s));
      if (DE_STREET_MARKER_RE.test(raw)) country = 'DE';
      else if (hasFrPostcodeRange && FR_STREET_MARKER_RE.test(raw)) country = 'FR';
      else if (IT_STREET_MARKER_RE.test(raw)) country = 'IT';
      else if (ES_STREET_MARKER_RE.test(raw) && options.phoneCountryHint !== 'MX' && options.pageTldCountryHint !== 'MX') country = 'ES';
      else if (FI_STREET_MARKER_RE.test(raw)) country = 'FI';
      else if (segments.some((s) => /\b\d{5}\s+[\p{L}\s.'’-]{2,40}\s+\([A-Z]{2}\)$/u.test(s))) country = 'IT';
    } else if (hasSpaced5Postcode && SE_STREET_MARKER_RE.test(raw)) {
      country = 'SE';
    } else if (hasPlPostcode && (PL_STREET_MARKER_RE.test(raw) || segments.some((s) => /^(?:PL-)?\d{2}-\d{3}\s+\p{Lu}/u.test(s)))) {
      country = 'PL';
    }
  }

  const isCountryCompatibleWithPostcode = (cc: string): boolean => {
    if (hasDigit5Postcode) return DIGIT5_POSTCODE_COUNTRIES.has(cc);
    if (hasDigit4Postcode) return DIGIT4_POSTCODE_COUNTRIES.has(cc);
    if (hasSpaced5Postcode) return SPACED5_POSTCODE_COUNTRIES.has(cc);
    if (hasPlPostcode) return cc === 'PL';
    if (hasPtPostcode) return cc === 'PT';
    return true;
  };

  // Phone country hint or reviewed single-country catalog (checked against conflicting postcode formats)
  if (!country && options.phoneCountryHint && isCountryCompatibleWithPostcode(options.phoneCountryHint)) {
    country = options.phoneCountryHint;
  }
  if (!country && options.catalogSingleCountry && isCountryCompatibleWithPostcode(options.catalogSingleCountry)) {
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
  const hasAnyNumericPostcode = hasDigit5Postcode || hasDigit4Postcode || hasSpaced5Postcode || hasPlPostcode || hasPtPostcode;
  if (!country && options.pageTldCountryHint && hasAnyNumericPostcode && isCountryCompatibleWithPostcode(options.pageTldCountryHint)) {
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
    else if (langLower.startsWith('tr')) langCountry = hasDigit5Postcode ? 'TR' : undefined;
    else if (langLower.startsWith('pl')) langCountry = hasPlPostcode ? 'PL' : undefined;
    else if (langLower === 'pt-pt') langCountry = hasPtPostcode ? 'PT' : undefined;
    else if (langLower.startsWith('sv')) langCountry = hasSpaced5Postcode || hasDigit5Postcode ? 'SE' : undefined;
    else if (langLower.startsWith('fi')) langCountry = hasDigit5Postcode ? 'FI' : undefined;
    else if (langLower.startsWith('da')) langCountry = hasDigit4Postcode ? 'DK' : undefined;
    else if (langLower.startsWith('nb') || langLower.startsWith('nn') || langLower === 'no') langCountry = hasDigit4Postcode ? 'NO' : undefined;
    else if (langLower.startsWith('cs')) langCountry = hasSpaced5Postcode ? 'CZ' : undefined;
    else if (langLower.startsWith('sk')) langCountry = hasSpaced5Postcode ? 'SK' : undefined;
    else if (langLower.startsWith('hu')) langCountry = hasDigit4Postcode ? 'HU' : undefined;
    else if (langLower.startsWith('sl')) langCountry = hasDigit4Postcode ? 'SI' : undefined;
    if (langCountry && isCountryCompatibleWithPostcode(langCountry)) {
      country = langCountry;
    }
  }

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
    const pcRe = new RegExp(`(?:\\bNL-)?${nlMatch[1]!}\\s*${nlMatch[2]!}`, 'iu');
    for (let i = work.length - 1; i >= 0; i -= 1) {
      if (pcRe.test(work[i]!)) {
        const after = work[i]!.replace(pcRe, '').trim();
        if (after && /\p{L}/u.test(after) && !city) city = after;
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
    // Continental Europe (DE, IT, FR, ES, BE, AT, CH, PL, PT, SE, CZ, SK, ...) & TW / NZ
    const isFourDigitCountry = country !== undefined && ['BE', 'AT', 'CH', 'DK', 'NO', 'LU', 'HU', 'SI', 'NZ'].includes(country);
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
      } else if (country === 'PT') {
        const ptSeg = /^(?:PT-)?(\d{4}-\d{3})(?:\s+([\p{L}][\p{L}\s.'’()-]{0,60}))?$/u.exec(seg);
        if (ptSeg) {
          postalCode = ptSeg[1]!;
          if (ptSeg[2]) city = ptSeg[2].trim();
          work.splice(i, 1);
          break;
        }
      } else if (country !== undefined && SPACED5_POSTCODE_COUNTRIES.has(country)) {
        const spSeg = /^(?:(?:SE|S|CZ|SK|GR)-)?(\d{3}\s\d{2})(?:\s+([\p{L}][\p{L}\s.'’()-]{0,60}))?$/u.exec(seg);
        if (spSeg) {
          postalCode = spSeg[1]!;
          if (spSeg[2]) city = spSeg[2].trim();
          work.splice(i, 1);
          break;
        }
      }
      // "<Street> - <5-digit postcode>"
      if (!isFourDigitCountry) {
        const streetDashPc = /^(.+?)\s+[-–—]\s+(?:[A-Z]{1,2}-)?(\d{5})$/u.exec(seg);
        if (streetDashPc) {
          postalCode = streetDashPc[2]!;
          work[i] = streetDashPc[1]!.trim();
          break;
        }
        const pcCity5 = /^(?:[A-Z]{1,3}-)?(\d{5})(?:\s+([\p{L}][\p{L}\s.'’()/–—-]{0,80}))?$/u.exec(seg);
        const pc5After = pcCity5?.[2] ?? '';
        const looksLikeLeadingHouseStreet =
          i === 0 &&
          (UK_STREET_OR_ESTATE_RE.test(pc5After) ||
            (!country && /^(?:[NSEW]|NE|NW|SE|SW)\s+\p{Lu}/u.test(pc5After)));
        if (pcCity5 && !looksLikeLeadingHouseStreet) {
          postalCode = pcCity5[1]!;
          if (pcCity5[2]) city = pcCity5[2].trim();
          work.splice(i, 1);
          break;
        }
      } else {
        const pcCity4 = /^(?:[A-Z]{1,2}-)?(\d{4})(?:\s+([\p{L}][\p{L}\s.'’-]{0,80}))?$/u.exec(seg);
        if (pcCity4 && (i > 0 || work.length === 1)) {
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

const NON_POSTCODE_PREFIX_RE =
  /^(?:vat|ust\.?-?id|hrb|hra|abn|acn|siret|siren|cnpj|cpf|p\.?\s?iva|kvk|iso|din|en|iec|astm|reg\.?\s*no|company\s+no|founded|est\.?|since|tel|fax|mob|phone|e-?mail|web)\b/iu;

const NON_CITY_UNIT_WORDS = new Set([
  'employees', 'mitarbeiter', 'mitarbeitern', 'sqm', 'tons', 'tonnen', 'eur', 'usd', 'gbp', 'chf',
  'pieces', 'units', 'parts', 'products', 'produkte', 'customers', 'kunden', 'clients', 'members',
  'mitglieder', 'years', 'jahre', 'jahren', 'kw', 'mw', 'gw', 'kwh', 'mwh', 'rpm', 'bar', 'volt',
  'watt', 'liter', 'liters', 'percent', 'prozent', 'standard', 'standards', 'iso', 'din', 'million',
  'millionen', 'billion', 'thousand', 'tausend', 'euro', 'dollar', 'dollars', 'pounds', 'hours',
  'stunden', 'days', 'tage', 'km', 'kg', 'mm', 'cm', 'm2', 'm3', 'sqft',
]);

const SECTION_OR_CONTACT_HEADER_LINE_RE =
  /^(?:kontaktdaten|kontakt|contact(?:\s+details|\s+info(?:rmation)?)?|address|adresse|anschrift|standort|location|headquarters|hq|zentrale|coordonn[ée]es|contatti|adres(?:i)?|endere[cç]o)\s*:?$/iu;

const POST_NUMBER_STREET_LINE_RE =
  /^[\p{L}][\p{L}\s.'’/-]{2,55}\s+\d{1,5}[A-Za-z]?(?:\s*[-–—/+&]\s*\d{1,5}[A-Za-z]?)?$/u;
const PRE_NUMBER_STREET_LINE_RE =
  /^(?:\d{1,5}[A-Za-z]?(?:\s*[-–—/+&]\s*\d{1,5}[A-Za-z]?)?,?\s+[\p{L}][\p{L}\s.'’-]{2,60}|(?:unit|units|suite|suites|office|floor|level|block|blok|bldg|building|apt|flat|lot|plot|po\s+box|p\.?o\.?\s+box|postfach|b\.?p\.?|c\.?p\.?)\s+[A-Za-z0-9][\w\s./-]{0,30})$/iu;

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
  if (PRE_NUMBER_STREET_LINE_RE.test(line) && (BUILDING_OR_PARK_CLAUSE_RE.test(line) || /^(?:unit|units|suite|suites|po\s+box|p\.?o\.?\s+box|postfach)\b/iu.test(line))) {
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
  /\b(?:(?:exclusive\s+(?:[\p{L}]+\s+){0,2})?(?:agent|distributor|representative|dealer|reseller|stockist|importer|wholesaler)\s+for\b|supplier\s+to\b|(?:general)?vertretung\s+f[üu]r\b|vertrieb\s+f[üu]r\b|repr[ée]sentant(?:\s+exclusif)?\s+(?:de|du|d'|pour)\b|distributeur(?:\s+exclusif)?\s+(?:de|du|d'|pour)\b|distributore(?:\s+esclusivo)?\s+(?:di|per)\b|rappresentante(?:\s+esclusivo)?\s+(?:di|per)\b|distribuidor(?:\s+exclusivo)?\s+(?:de|para)\b|parent\s+(?:company|organisation|organization|firm|group)\b|subsidiary\s+(?:of|:)|on\s+behalf\s+of\b|issued\s+by\b|prepared\s+by\b|distributed\s+by\b)/iu;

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

type PostalAnchorKind = 'strong' | 'postcode_only' | 'comma_line';

function detectPostalAnchorLine(
  lines: readonly string[],
  idx: number,
  fourDigitCountryContext: boolean,
  nlCountryContext = false,
): PostalAnchorKind | undefined {
  const line = lines[idx]!;
  if (line.length < 4 || line.length > 180) return undefined;
  if (NON_ADDRESS_TAIL_LINE_RE.test(line) || NON_POSTCODE_PREFIX_RE.test(line) || PROSE_DESCRIPTION_RE.test(line)) {
    return undefined;
  }
  if (/@|https?:\/\/|www\./iu.test(line) || /^\+?[\d\s()./-]{7,}$/u.test(line)) return undefined;
  const wordCount = line.split(/\s+/u).length;
  if (wordCount > 18) return undefined;

  const hasComma = line.includes(',');

  // 1) Unambiguous national alphanumeric/hyphenated postcodes (UK, IE, CA, BR)
  if (UK_FULL_POSTCODE_RE.test(line) || IE_EIRCODE_RE.test(line) || CA_POSTCODE_RE.test(line) || BR_POSTCODE_RE.test(line)) {
    const onlyPostcode = /^(?:[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}|[A-Z]\d[A-Z]\s*\d[A-Z]\d|\d{5}-\d{3}|[A-Z]\d{2}\s*[A-Z0-9]{4})$/iu.test(line);
    if (onlyPostcode) return 'postcode_only';
    return hasComma ? 'comma_line' : 'strong';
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
  const pt = /^(?:PT-)?\d{4}-\d{3}\s+(\p{Lu}[\p{L}\s.'’-]{1,50})$/u.exec(line);
  if (pt && !isNonCityUnitPhrase(pt[1]!)) return 'strong';
  const sp5 = /^(?:(?:SE|S|CZ|SK)-)?\d{3}\s\d{2}\s+(\p{Lu}[\p{L}\s.'’-]{1,50})$/u.exec(line);
  if (sp5 && !isNonCityUnitPhrase(sp5[1]!)) return 'strong';

  // 4) ISO-prefixed European 4/5-digit postcode + capitalized city ("D-10115 Berlin", "F-69001 Lyon", "CH-8001 Zürich")
  const isoPc = /^(?:DE|FR|IT|ES|AT|CH|BE|LU|DK|NO|SE|FI|FIN|HU|SI|[DFIEABLNSH])-\d{4,5}\s+(\p{Lu}[\p{L}\s.'’()/–—-]{1,60})$/u.exec(line);
  if (isoPc && !isNonCityUnitPhrase(isoPc[1]!)) return 'strong';

  // 5) Continental European 5-digit postcode + capitalized city ("80331 München", "69001 Lyon")
  const pc5 = /^(\d{5})\s+(\p{Lu}[\p{L}\s.'’()/–—-]{1,60})$/u.exec(line);
  if (pc5 && pc5[1] !== '00000' && !isNonCityUnitPhrase(pc5[2]!)) {
    return 'strong';
  }
  if (hasComma && /,\s*(?:[A-Z]{1,2}-)?\d{5}\s+\p{Lu}[\p{L}\s.'’-]{1,50}/u.test(line)) {
    return 'comma_line';
  }

  // 6) US state + ZIP / AU state + 4-digit postcode
  const usSeg = /(?:^|,\s*)[\p{L}][\p{L}\s.'-]{1,40},?\s+([A-Z]{2})\s+\d{5}(?:-\d{4})?(?:\s*,?\s*(?:USA?|United\s+States))?$/u.exec(line);
  if (usSeg && US_STATES.has(usSeg[1]!)) {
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

  // 8) Turkish "<District> / <Province>" line when corroborated by Turkish street markers
  const trSlash = /[/\-–—]\s*([\p{L}]{3,20})\s*$/u.exec(line);
  if (trSlash && lookupTurkishProvince(trSlash[1])) {
    const hasTrStreet = TR_STREET_MARKER_RE.test(line) || (idx > 0 && TR_STREET_MARKER_RE.test(lines[idx - 1]!));
    if (hasTrStreet) return hasComma ? 'comma_line' : 'strong';
  }

  // 9) Single-line comma-separated street address fallback (no postcode, requires digits + street marker)
  if (lines.length === 1 && hasComma && !/[a-z]{3}\.$/u.test(line) && wordCount <= 16 && /\d/u.test(line)) {
    if (/\b(?:road|rd|street|st|way|lane|drive|avenue|close|court|park|estate|straße|str\.|weg|straat|laan|rue|via|calle|avenida|mah\.?|mahallesi|cad\.?|caddesi|sokak|sk\.?|osb)\b/iu.test(line)) {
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

  // Extend downward at most 2 lines for standalone region/county and explicit country
  for (let step = 0; step < 2 && end + 1 < lines.length; step += 1) {
    const next = lines[end + 1]!;
    if (next.length > 48 || NON_ADDRESS_TAIL_LINE_RE.test(next) || /@|https?:\/\/|www\./iu.test(next)) break;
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

  // A comma_line that already includes street+city+postcode does not need upward expansion
  const anchorLine = lines[anchorIdx]!;
  if (lineNamesForeignCompany(anchorLine, companyName, getCompanyNorm)) return undefined;
  if (anchorIdx > 0 && FOREIGN_RELATION_LINE_RE.test(lines[anchorIdx - 1]!)) return undefined;
  if (anchorKind === 'comma_line' && anchorLine.split(',').length >= 2 && (BUILDING_OR_PARK_CLAUSE_RE.test(anchorLine) || /\d/u.test(anchorLine.split(',')[0]!))) {
    return lines.slice(start, end + 1).join('\n');
  }

  // Extend upward up to 4 lines to collect locality, street, and building/unit lines while stopping cleanly at company/header/prose/person lines
  let hasStreetWithNum = anchorKind === 'comma_line' && looksLikeStreetLineWithNumber(anchorLine);
  let hasStreetKeyword = anchorKind === 'comma_line' && BUILDING_OR_PARK_CLAUSE_RE.test(anchorLine);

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

    if (hasStreetWithNum) {
      if (prevBuildingOrStreet) {
        start = j;
        continue;
      }
      break;
    }

    if (prevNumStreet) {
      start = j;
      hasStreetWithNum = true;
      hasStreetKeyword = true;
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

function findUnlabeledAddressCandidate(
  node: Element,
  ownedEls: readonly Element[],
  owned: (el: Element) => boolean,
  companyName: string,
  getCompanyNorm: () => string,
  fourDigitCountryContext: boolean,
  nlCountryContext: boolean,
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

  // Phase 6a: Compact owned block elements (deepest/most-specific first by scanning compact blocks <= 450 chars)
  const blockCandidates: Array<{ el: Element; textLen: number }> = [];
  for (const el of ownedEls) {
    const tag = el.localName;
    if (tag !== 'p' && tag !== 'div' && tag !== 'li' && tag !== 'dd' && tag !== 'td') continue;
    if (isInsideDialogOrQuote(el)) continue;
    const rawLen = (el.textContent ?? '').length;
    if (rawLen < 8 || rawLen > 500) continue;
    if (!/\d/u.test(el.textContent ?? '')) continue;
    blockCandidates.push({ el, textLen: rawLen });
  }
  blockCandidates.sort((a, b) => a.textLen - b.textLen);

  for (const { el } of blockCandidates) {
    if (hasForeignPrecedingSibling(el)) continue;
    const lines = elementLines(el, undefined, undefined, owned)
      .split('\n')
      .map((l) => l.replace(/\s+/gu, ' ').trim())
      .filter(Boolean);
    if (lines.length === 0 || lines.length > 14) continue;
    for (let i = 0; i < lines.length; i += 1) {
      const kind = detectPostalAnchorLine(lines, i, fourDigitCountryContext, nlCountryContext);
      if (!kind) continue;
      const slice = extractAnchoredAddressSlice(lines, i, kind, companyName, getCompanyNorm);
      if (slice) {
        const lastSliceLine = slice.split('\n').pop() ?? '';
        const hasTrailingCountry = !/\d/u.test(lastSliceLine) && Boolean(explicitCountryCode(lastSliceLine));
        if (!hasTrailingCountry) {
          const nextSib = el.nextElementSibling;
          if (nextSib && owned(nextSib) && !isInsideDialogOrQuote(nextSib)) {
            const sibText = (nextSib.textContent ?? '').replace(/\s+/gu, ' ').trim();
            if (sibText.length >= 2 && sibText.length <= 36 && !/\d/u.test(sibText) && explicitCountryCode(sibText)) {
              return `${slice}\n${sibText}`;
            }
          }
        }
        return slice;
      }
    }
  }

  // Phase 6b: Cross-element postal-code-anchored window over card lines (preserve foreign-relation intro lines so third-party address blocks are rejected)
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
  );
  if (!/\d/u.test(cardText)) return undefined;
  const cardLines = cardText
    .split('\n')
    .map((l) => l.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  for (let i = 0; i < cardLines.length; i += 1) {
    const kind = detectPostalAnchorLine(cardLines, i, fourDigitCountryContext, nlCountryContext);
    if (!kind) continue;
    const slice = extractAnchoredAddressSlice(cardLines, i, kind, companyName, getCompanyNorm);
    if (slice) return slice;
  }
  return undefined;
}

const LABEL_TAGS_FOR_ADDR = new Set(['dt', 'th', 'strong', 'b', 'label']);
const MAP_MARKER_CLASS_RE = /(?:map-marker|map-pin|location-dot|icon-location|fa-map-marker|fa-location)/iu;
const LABEL_OR_TITLE_CLASS_RE = /(?:label|title)/iu;
const ADDR_BOX_CLASS_RE = /(?:^|\s)(?:address|member-address)(?=$|\s)/u;
const MEMBER_COUNTRY_CLASS_RE = /(?:^|\s)member-country(?=$|\s)/u;

/** Extract and parse the member's full address within the card's owned DOM boundary. */
export function extractDirectoryCardAddress(options: ExtractDirectoryCardAddressOptions): DirectoryAddress | undefined {
  const { node, pageUrl, owned, companyName, modalAddressBlock, phoneCountryHint, secretariatFingerprints } = options;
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
        else if (!fallbackStreet && STREET_FIELD_LABEL_RE.test(h)) fallbackStreet = val.replace(/\s+/gu, ' ').trim();
        else if (!fallbackCity && CITY_FIELD_LABEL_RE.test(h)) fallbackCity = val.replace(/\s+/gu, ' ').trim();
        else if (!fallbackRegion && REGION_FIELD_LABEL_RE.test(h)) fallbackRegion = val.replace(/\s+/gu, ' ').trim();
        else if (!fallbackPostalCode && POSTCODE_FIELD_LABEL_RE.test(h)) fallbackPostalCode = val.replace(/\s+/gu, ' ').trim();
        else if (!explicitCountry && COUNTRY_FIELD_LABEL_RE.test(h)) explicitCountry = val.replace(/\s+/gu, ' ').trim();
      });
      if (!rawCandidate && (fallbackStreet || fallbackCity || fallbackRegion || fallbackPostalCode)) {
        const pcCity = [fallbackPostalCode, fallbackCity].filter(Boolean).join(' ');
        rawCandidate = [fallbackStreet, pcCity || undefined, fallbackRegion, explicitCountry].filter(Boolean).join('\n');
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
    } else if (!fallbackStreet && STREET_FIELD_LABEL_RE.test(foldedLabel)) {
      fallbackStreet = readLabeledValue(label, node, owned)?.replace(/\s+/gu, ' ').trim();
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
    rawCandidate = findUnlabeledAddressCandidate(node, ownedEls, owned, companyName, getCompanyNorm, fourDigitHint, nlHint);
  }

  if (!rawCandidate && (fallbackStreet || fallbackCity || fallbackRegion || fallbackPostalCode)) {
    const pcCity = [fallbackPostalCode, fallbackCity].filter(Boolean).join(' ');
    rawCandidate = [fallbackStreet, pcCity || undefined, fallbackRegion, explicitCountry].filter(Boolean).join('\n');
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
    pageTldCountryHint,
    pageLangHint,
  });
  if (!parsed) return undefined;

  if (secretariatFingerprints && secretariatFingerprints.size > 0) {
    const fp = addressSecretariatFingerprint(parsed);
    if (fp && secretariatFingerprints.has(fp)) return undefined;
  }
  return parsed;
}
