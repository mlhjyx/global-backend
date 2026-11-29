import type {
  MarketBuyingCommitteeRoles,
  MarketD3OutreachPosture,
  MarketRegion,
  MarketRule,
  PackManifest,
} from "../pack-manifest";

/**
 * Tier 0 全球 195 国 ISO-3166-1 alpha-2 开箱即用基线（193 联合国成员国 + PS + VA）。
 * 任何国家无需写硬编码即可获得默认国名、本地名、区域、语言、ccTLD、区号与 D3 合规姿态。
 */
export type Tier0CountryTuple = readonly [
  iso2: string,
  englishName: string,
  localName: string,
  region: MarketRegion,
  language: string,
  ccTld: string,
  callingCode: string,
];

export const EU_EEA_MARKET_CODES: ReadonlySet<string> = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE",
  "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO",
]);

export const STRICT_DACH_OPT_IN_CODES: ReadonlySet<string> = new Set(["DE", "AT", "CH"]);
export const CONSENT_REQUIRED_MARKET_CODES: ReadonlySet<string> = new Set(["CA", "AE", "SA"]);
export const WARM_MANUAL_WHATSAPP_MARKET_CODES: ReadonlySet<string> = new Set([
  "BR", "MX", "CO", "CL", "PE", "AR", "IN", "ID", "MY", "TH", "VN", "PH", "ZA",
]);

export const DEFAULT_LEGAL_PAGE_PATHS: readonly string[] = Object.freeze([
  "/about",
  "/team",
  "/leadership",
  "/contact",
  "/imprint",
  "/impressum",
]);

export const DEFAULT_BUYING_COMMITTEE_ROLES: MarketBuyingCommitteeRoles = Object.freeze({
  sourcing: ["Head of Sourcing", "Sourcing Manager", "Procurement", "Head of Purchasing", "Buyer"],
  technical: ["Technical Manager", "Head of Engineering", "Director Product Management", "CTO"],
  executive: ["Managing Director", "Founder", "Owner", "CEO"],
  assistant: ["Procurement Specialist", "Purchasing Coordinator", "Executive Assistant"],
});

export const TIER0_COUNTRY_BASELINES: readonly Tier0CountryTuple[] = Object.freeze([
  // A (11)
  ["AD", "Andorra", "Andorra", "EUROPE_NON_EU", "ca", ".ad", "+376"],
  ["AE", "UAE", "الإمارات العربية المتحدة", "MEA", "ar", ".ae", "+971"],
  ["AF", "Afghanistan", "افغانستان", "APAC", "fa", ".af", "+93"],
  ["AG", "Antigua and Barbuda", "Antigua and Barbuda", "LATAM", "en", ".ag", "+1"],
  ["AL", "Albania", "Shqipëria", "EUROPE_NON_EU", "sq", ".al", "+355"],
  ["AM", "Armenia", "Հայաստան", "EUROPE_NON_EU", "hy", ".am", "+374"],
  ["AO", "Angola", "Angola", "MEA", "pt", ".ao", "+244"],
  ["AR", "Argentina", "Argentina", "LATAM", "es", ".ar", "+54"],
  ["AT", "Austria", "Österreich", "EU", "de", ".at", "+43"],
  ["AU", "Australia", "Australia", "APAC", "en", ".au", "+61"],
  ["AZ", "Azerbaijan", "Azərbaycan", "EUROPE_NON_EU", "az", ".az", "+994"],
  // B (17)
  ["BA", "Bosnia and Herzegovina", "Bosna i Hercegovina", "EUROPE_NON_EU", "bs", ".ba", "+387"],
  ["BB", "Barbados", "Barbados", "LATAM", "en", ".bb", "+1"],
  ["BD", "Bangladesh", "বাংলাদেশ", "APAC", "bn", ".bd", "+880"],
  ["BE", "Belgium", "België", "EU", "nl", ".be", "+32"],
  ["BF", "Burkina Faso", "Burkina Faso", "MEA", "fr", ".bf", "+226"],
  ["BG", "Bulgaria", "България", "EU", "bg", ".bg", "+359"],
  ["BH", "Bahrain", "البحرين", "MEA", "ar", ".bh", "+973"],
  ["BI", "Burundi", "Burundi", "MEA", "fr", ".bi", "+257"],
  ["BJ", "Benin", "Bénin", "MEA", "fr", ".bj", "+229"],
  ["BN", "Brunei", "Brunei Darussalam", "APAC", "ms", ".bn", "+673"],
  ["BO", "Bolivia", "Bolivia", "LATAM", "es", ".bo", "+591"],
  ["BR", "Brazil", "Brasil", "LATAM", "pt", ".br", "+55"],
  ["BS", "Bahamas", "The Bahamas", "LATAM", "en", ".bs", "+1"],
  ["BT", "Bhutan", "འབྲུག་ཡུལ", "APAC", "dz", ".bt", "+975"],
  ["BW", "Botswana", "Botswana", "MEA", "en", ".bw", "+267"],
  ["BY", "Belarus", "Беларусь", "EUROPE_NON_EU", "be", ".by", "+375"],
  ["BZ", "Belize", "Belize", "LATAM", "en", ".bz", "+501"],
  // C (15)
  ["CA", "Canada", "Canada", "NORTH_AMERICA", "en", ".ca", "+1"],
  ["CD", "DR Congo", "République démocratique du Congo", "MEA", "fr", ".cd", "+243"],
  ["CF", "Central African Republic", "République centrafricaine", "MEA", "fr", ".cf", "+236"],
  ["CG", "Republic of the Congo", "République du Congo", "MEA", "fr", ".cg", "+242"],
  ["CH", "Switzerland", "Schweiz", "EUROPE_NON_EU", "de", ".ch", "+41"],
  ["CI", "Côte d'Ivoire", "Côte d'Ivoire", "MEA", "fr", ".ci", "+225"],
  ["CL", "Chile", "Chile", "LATAM", "es", ".cl", "+56"],
  ["CM", "Cameroon", "Cameroun", "MEA", "fr", ".cm", "+237"],
  ["CN", "China", "中国", "APAC", "zh", ".cn", "+86"],
  ["CO", "Colombia", "Colombia", "LATAM", "es", ".co", "+57"],
  ["CR", "Costa Rica", "Costa Rica", "LATAM", "es", ".cr", "+506"],
  ["CU", "Cuba", "Cuba", "LATAM", "es", ".cu", "+53"],
  ["CV", "Cabo Verde", "Cabo Verde", "MEA", "pt", ".cv", "+238"],
  ["CY", "Cyprus", "Κύπρος", "EU", "el", ".cy", "+357"],
  ["CZ", "Czechia", "Česko", "EU", "cs", ".cz", "+420"],
  // D (6)
  ["DE", "Germany", "Deutschland", "EU", "de", ".de", "+49"],
  ["DJ", "Djibouti", "Djibouti", "MEA", "fr", ".dj", "+253"],
  ["DK", "Denmark", "Danmark", "EU", "da", ".dk", "+45"],
  ["DM", "Dominica", "Dominica", "LATAM", "en", ".dm", "+1"],
  ["DO", "Dominican Republic", "República Dominicana", "LATAM", "es", ".do", "+1"],
  ["DZ", "Algeria", "الجزائر", "MEA", "ar", ".dz", "+213"],
  // E (6)
  ["EC", "Ecuador", "Ecuador", "LATAM", "es", ".ec", "+593"],
  ["EE", "Estonia", "Eesti", "EU", "et", ".ee", "+372"],
  ["EG", "Egypt", "مصر", "MEA", "ar", ".eg", "+20"],
  ["ER", "Eritrea", "إرتريا", "MEA", "ti", ".er", "+291"],
  ["ES", "Spain", "España", "EU", "es", ".es", "+34"],
  ["ET", "Ethiopia", "ኢትዮጵያ", "MEA", "am", ".et", "+251"],
  // F (4)
  ["FI", "Finland", "Suomi", "EU", "fi", ".fi", "+358"],
  ["FJ", "Fiji", "Fiji", "APAC", "en", ".fj", "+679"],
  ["FM", "Micronesia", "Micronesia", "APAC", "en", ".fm", "+691"],
  ["FR", "France", "France", "EU", "fr", ".fr", "+33"],
  // G (12)
  ["GA", "Gabon", "Gabon", "MEA", "fr", ".ga", "+241"],
  ["GB", "UK", "United Kingdom", "EUROPE_NON_EU", "en", ".uk", "+44"],
  ["GD", "Grenada", "Grenada", "LATAM", "en", ".gd", "+1"],
  ["GE", "Georgia", "საქართველო", "EUROPE_NON_EU", "ka", ".ge", "+995"],
  ["GH", "Ghana", "Ghana", "MEA", "en", ".gh", "+233"],
  ["GM", "Gambia", "The Gambia", "MEA", "en", ".gm", "+220"],
  ["GN", "Guinea", "Guinée", "MEA", "fr", ".gn", "+224"],
  ["GQ", "Equatorial Guinea", "Guinea Ecuatorial", "MEA", "es", ".gq", "+240"],
  ["GR", "Greece", "Ελλάδα", "EU", "el", ".gr", "+30"],
  ["GT", "Guatemala", "Guatemala", "LATAM", "es", ".gt", "+502"],
  ["GW", "Guinea-Bissau", "Guiné-Bissau", "MEA", "pt", ".gw", "+245"],
  ["GY", "Guyana", "Guyana", "LATAM", "en", ".gy", "+592"],
  // H (4)
  ["HN", "Honduras", "Honduras", "LATAM", "es", ".hn", "+504"],
  ["HR", "Croatia", "Hrvatska", "EU", "hr", ".hr", "+385"],
  ["HT", "Haiti", "Haïti", "LATAM", "fr", ".ht", "+509"],
  ["HU", "Hungary", "Magyarország", "EU", "hu", ".hu", "+36"],
  // I (8)
  ["ID", "Indonesia", "Indonesia", "APAC", "id", ".id", "+62"],
  ["IE", "Ireland", "Éire", "EU", "en", ".ie", "+353"],
  ["IL", "Israel", "ישראל", "MEA", "he", ".il", "+972"],
  ["IN", "India", "भारत", "APAC", "en", ".in", "+91"],
  ["IQ", "Iraq", "العراق", "MEA", "ar", ".iq", "+964"],
  ["IR", "Iran", "ایران", "MEA", "fa", ".ir", "+98"],
  ["IS", "Iceland", "Ísland", "EUROPE_NON_EU", "is", ".is", "+354"],
  ["IT", "Italy", "Italia", "EU", "it", ".it", "+39"],
  // J (3)
  ["JM", "Jamaica", "Jamaica", "LATAM", "en", ".jm", "+1"],
  ["JO", "Jordan", "الأردن", "MEA", "ar", ".jo", "+962"],
  ["JP", "Japan", "日本", "APAC", "ja", ".jp", "+81"],
  // K (10)
  ["KE", "Kenya", "Kenya", "MEA", "en", ".ke", "+254"],
  ["KG", "Kyrgyzstan", "Кыргызстан", "APAC", "ky", ".kg", "+996"],
  ["KH", "Cambodia", "កម្ពុជា", "APAC", "km", ".kh", "+855"],
  ["KI", "Kiribati", "Kiribati", "APAC", "en", ".ki", "+686"],
  ["KM", "Comoros", "Comores", "MEA", "fr", ".km", "+269"],
  ["KN", "Saint Kitts and Nevis", "Saint Kitts and Nevis", "LATAM", "en", ".kn", "+1"],
  ["KP", "North Korea", "조선민주주의인민공화국", "APAC", "ko", ".kp", "+850"],
  ["KR", "South Korea", "대한민국", "APAC", "ko", ".kr", "+82"],
  ["KW", "Kuwait", "الكويت", "MEA", "ar", ".kw", "+965"],
  ["KZ", "Kazakhstan", "Қазақстан", "APAC", "kk", ".kz", "+7"],
  // L (11)
  ["LA", "Laos", "ລາວ", "APAC", "lo", ".la", "+856"],
  ["LB", "Lebanon", "لبنان", "MEA", "ar", ".lb", "+961"],
  ["LC", "Saint Lucia", "Saint Lucia", "LATAM", "en", ".lc", "+1"],
  ["LI", "Liechtenstein", "Liechtenstein", "EUROPE_NON_EU", "de", ".li", "+423"],
  ["LK", "Sri Lanka", "ශ්‍රී ලංකාව", "APAC", "si", ".lk", "+94"],
  ["LR", "Liberia", "Liberia", "MEA", "en", ".lr", "+231"],
  ["LS", "Lesotho", "Lesotho", "MEA", "en", ".ls", "+266"],
  ["LT", "Lithuania", "Lietuva", "EU", "lt", ".lt", "+370"],
  ["LU", "Luxembourg", "Lëtzebuerg", "EU", "fr", ".lu", "+352"],
  ["LV", "Latvia", "Latvija", "EU", "lv", ".lv", "+371"],
  ["LY", "Libya", "ليبيا", "MEA", "ar", ".ly", "+218"],
  // M (18)
  ["MA", "Morocco", "المغرب", "MEA", "fr", ".ma", "+212"],
  ["MC", "Monaco", "Monaco", "EUROPE_NON_EU", "fr", ".mc", "+377"],
  ["MD", "Moldova", "Moldova", "EUROPE_NON_EU", "ro", ".md", "+373"],
  ["ME", "Montenegro", "Crna Gora", "EUROPE_NON_EU", "sr", ".me", "+382"],
  ["MG", "Madagascar", "Madagasikara", "MEA", "fr", ".mg", "+261"],
  ["MH", "Marshall Islands", "Marshall Islands", "APAC", "en", ".mh", "+692"],
  ["MK", "North Macedonia", "Северна Македонија", "EUROPE_NON_EU", "mk", ".mk", "+389"],
  ["ML", "Mali", "Mali", "MEA", "fr", ".ml", "+223"],
  ["MM", "Myanmar", "မြန်မာ", "APAC", "my", ".mm", "+95"],
  ["MN", "Mongolia", "Монгол улс", "APAC", "mn", ".mn", "+976"],
  ["MR", "Mauritania", "موريتانيا", "MEA", "ar", ".mr", "+222"],
  ["MT", "Malta", "Malta", "EU", "mt", ".mt", "+356"],
  ["MU", "Mauritius", "Mauritius", "MEA", "en", ".mu", "+230"],
  ["MV", "Maldives", "ދިވެހިރާއްޖެ", "APAC", "dv", ".mv", "+960"],
  ["MW", "Malawi", "Malawi", "MEA", "en", ".mw", "+265"],
  ["MX", "Mexico", "México", "LATAM", "es", ".mx", "+52"],
  ["MY", "Malaysia", "Malaysia", "APAC", "ms", ".my", "+60"],
  ["MZ", "Mozambique", "Moçambique", "MEA", "pt", ".mz", "+258"],
  // N (9)
  ["NA", "Namibia", "Namibia", "MEA", "en", ".na", "+264"],
  ["NE", "Niger", "Niger", "MEA", "fr", ".ne", "+227"],
  ["NG", "Nigeria", "Nigeria", "MEA", "en", ".ng", "+234"],
  ["NI", "Nicaragua", "Nicaragua", "LATAM", "es", ".ni", "+505"],
  ["NL", "Netherlands", "Nederland", "EU", "nl", ".nl", "+31"],
  ["NO", "Norway", "Norge", "EUROPE_NON_EU", "no", ".no", "+47"],
  ["NP", "Nepal", "नेपाल", "APAC", "ne", ".np", "+977"],
  ["NR", "Nauru", "Nauru", "APAC", "en", ".nr", "+674"],
  ["NZ", "New Zealand", "New Zealand", "APAC", "en", ".nz", "+64"],
  // O (1)
  ["OM", "Oman", "عُمان", "MEA", "ar", ".om", "+968"],
  // P (10)
  ["PA", "Panama", "Panamá", "LATAM", "es", ".pa", "+507"],
  ["PE", "Peru", "Perú", "LATAM", "es", ".pe", "+51"],
  ["PG", "Papua New Guinea", "Papua New Guinea", "APAC", "en", ".pg", "+675"],
  ["PH", "Philippines", "Pilipinas", "APAC", "en", ".ph", "+63"],
  ["PK", "Pakistan", "پاکستان", "APAC", "ur", ".pk", "+92"],
  ["PL", "Poland", "Polska", "EU", "pl", ".pl", "+48"],
  ["PS", "Palestine", "فلسطين", "MEA", "ar", ".ps", "+970"],
  ["PT", "Portugal", "Portugal", "EU", "pt", ".pt", "+351"],
  ["PW", "Palau", "Palau", "APAC", "en", ".pw", "+680"],
  ["PY", "Paraguay", "Paraguay", "LATAM", "es", ".py", "+595"],
  // Q (1)
  ["QA", "Qatar", "قطر", "MEA", "ar", ".qa", "+974"],
  // R (4)
  ["RO", "Romania", "România", "EU", "ro", ".ro", "+40"],
  ["RS", "Serbia", "Србија", "EUROPE_NON_EU", "sr", ".rs", "+381"],
  ["RU", "Russia", "Россия", "EUROPE_NON_EU", "ru", ".ru", "+7"],
  ["RW", "Rwanda", "Rwanda", "MEA", "rw", ".rw", "+250"],
  // S (18)
  ["SA", "Saudi Arabia", "المملكة العربية السعودية", "MEA", "ar", ".sa", "+966"],
  ["SB", "Solomon Islands", "Solomon Islands", "APAC", "en", ".sb", "+677"],
  ["SC", "Seychelles", "Seychelles", "MEA", "en", ".sc", "+248"],
  ["SD", "Sudan", "السودان", "MEA", "ar", ".sd", "+249"],
  ["SE", "Sweden", "Sverige", "EU", "sv", ".se", "+46"],
  ["SG", "Singapore", "Singapore", "APAC", "en", ".sg", "+65"],
  ["SI", "Slovenia", "Slovenija", "EU", "sl", ".si", "+386"],
  ["SK", "Slovakia", "Slovensko", "EU", "sk", ".sk", "+421"],
  ["SL", "Sierra Leone", "Sierra Leone", "MEA", "en", ".sl", "+232"],
  ["SM", "San Marino", "San Marino", "EUROPE_NON_EU", "it", ".sm", "+378"],
  ["SN", "Senegal", "Sénégal", "MEA", "fr", ".sn", "+221"],
  ["SO", "Somalia", "Soomaaliya", "MEA", "so", ".so", "+252"],
  ["SR", "Suriname", "Suriname", "LATAM", "nl", ".sr", "+597"],
  ["SS", "South Sudan", "South Sudan", "MEA", "en", ".ss", "+211"],
  ["ST", "Sao Tome and Principe", "São Tomé e Príncipe", "MEA", "pt", ".st", "+239"],
  ["SV", "El Salvador", "El Salvador", "LATAM", "es", ".sv", "+503"],
  ["SY", "Syria", "سوريا", "MEA", "ar", ".sy", "+963"],
  ["SZ", "Eswatini", "Eswatini", "MEA", "en", ".sz", "+268"],
  // T (12)
  ["TD", "Chad", "Tchad", "MEA", "fr", ".td", "+235"],
  ["TG", "Togo", "Togo", "MEA", "fr", ".tg", "+228"],
  ["TH", "Thailand", "ประเทศไทย", "APAC", "th", ".th", "+66"],
  ["TJ", "Tajikistan", "Тоҷикистон", "APAC", "tg", ".tj", "+992"],
  ["TL", "Timor-Leste", "Timor-Leste", "APAC", "pt", ".tl", "+670"],
  ["TM", "Turkmenistan", "Türkmenistan", "APAC", "tk", ".tm", "+993"],
  ["TN", "Tunisia", "تونس", "MEA", "ar", ".tn", "+216"],
  ["TO", "Tonga", "Tonga", "APAC", "en", ".to", "+676"],
  ["TR", "Turkey", "Türkiye", "MEA", "tr", ".tr", "+90"],
  ["TT", "Trinidad and Tobago", "Trinidad and Tobago", "LATAM", "en", ".tt", "+1"],
  ["TV", "Tuvalu", "Tuvalu", "APAC", "en", ".tv", "+688"],
  ["TZ", "Tanzania", "Tanzania", "MEA", "sw", ".tz", "+255"],
  // U (5)
  ["UA", "Ukraine", "Україна", "EUROPE_NON_EU", "uk", ".ua", "+380"],
  ["UG", "Uganda", "Uganda", "MEA", "en", ".ug", "+256"],
  ["US", "United States", "United States", "NORTH_AMERICA", "en", ".us", "+1"],
  ["UY", "Uruguay", "Uruguay", "LATAM", "es", ".uy", "+598"],
  ["UZ", "Uzbekistan", "Oʻzbekiston", "APAC", "uz", ".uz", "+998"],
  // V (5)
  ["VA", "Vatican City", "Città del Vaticano", "EUROPE_NON_EU", "it", ".va", "+379"],
  ["VC", "Saint Vincent and the Grenadines", "Saint Vincent and the Grenadines", "LATAM", "en", ".vc", "+1"],
  ["VE", "Venezuela", "Venezuela", "LATAM", "es", ".ve", "+58"],
  ["VN", "Vietnam", "Việt Nam", "APAC", "vi", ".vn", "+84"],
  ["VU", "Vanuatu", "Vanuatu", "APAC", "en", ".vu", "+678"],
  // W (1)
  ["WS", "Samoa", "Samoa", "APAC", "en", ".ws", "+685"],
  // Y (1)
  ["YE", "Yemen", "اليمن", "MEA", "ar", ".ye", "+967"],
  // Z (3)
  ["ZA", "South Africa", "South Africa", "MEA", "en", ".za", "+27"],
  ["ZM", "Zambia", "Zambia", "MEA", "en", ".zm", "+260"],
  ["ZW", "Zimbabwe", "Zimbabwe", "MEA", "en", ".zw", "+263"],
]);

export function defaultD3OutreachPostureForCountry(countryCode: string): MarketD3OutreachPosture {
  const cc = countryCode.trim().toUpperCase();
  if (CONSENT_REQUIRED_MARKET_CODES.has(cc)) {
    return {
      emailPolicy: "CONSENT_REQUIRED",
      strictPersonalEmailConsent: true,
      requiresArticle14Notice: false,
      requiresLiaRecord: false,
      manualOutboundWhatsappAllowed: false,
      complianceTag: `${cc}:CONSENT_REQUIRED`,
    };
  }
  if (cc === "GB") {
    return {
      emailPolicy: "LEGITIMATE_INTEREST_STRICT",
      requiresArticle14Notice: true,
      requiresLiaRecord: true,
      requiresCorporateSubscriberCheck: true,
      manualOutboundWhatsappAllowed: false,
      complianceTag: "UK:PECR_CORPORATE_LI+ART14",
    };
  }
  if (STRICT_DACH_OPT_IN_CODES.has(cc)) {
    return {
      emailPolicy: "LEGITIMATE_INTEREST_STRICT",
      strictPersonalEmailConsent: true,
      requiresArticle14Notice: true,
      requiresLiaRecord: true,
      manualOutboundWhatsappAllowed: false,
      complianceTag: `${cc}:UWG_STRICT_LINKEDIN_FIRST+ART14`,
    };
  }
  if (EU_EEA_MARKET_CODES.has(cc)) {
    return {
      emailPolicy: "LEGITIMATE_INTEREST_STRICT",
      requiresArticle14Notice: true,
      requiresLiaRecord: true,
      manualOutboundWhatsappAllowed: false,
      complianceTag: `${cc}:GDPR_LI+ART14`,
    };
  }
  if (cc === "US") {
    return {
      emailPolicy: "ALLOWED_WITH_FOOTER",
      requiresArticle14Notice: false,
      requiresLiaRecord: false,
      manualOutboundWhatsappAllowed: false,
      complianceTag: "US:CAN_SPAM_FOOTER",
    };
  }
  if (WARM_MANUAL_WHATSAPP_MARKET_CODES.has(cc)) {
    return {
      emailPolicy: "ALLOWED_WITH_FOOTER",
      requiresArticle14Notice: false,
      requiresLiaRecord: false,
      manualOutboundWhatsappAllowed: true,
      complianceTag: `${cc}:B2B_FOOTER+WA_MANUAL_4GUARD`,
    };
  }
  return {
    emailPolicy: "ALLOWED_WITH_FOOTER",
    requiresArticle14Notice: false,
    requiresLiaRecord: false,
    manualOutboundWhatsappAllowed: false,
    complianceTag: `${cc}:B2B_FOOTER`,
  };
}

export function buildTier0MarketRule(tuple: Tier0CountryTuple): MarketRule {
  const [iso2, englishName, localName, region, language, ccTld, callingCode] = tuple;
  const aliases = Array.from(new Set([iso2, englishName, localName].filter(Boolean)));
  const genericTokens = Array.from(
    new Set(
      [englishName, localName]
        .flatMap((name) => name.toLowerCase().split(/[^a-z0-9]+/u))
        .filter((token) => token.length >= 4),
    ),
  );
  return {
    id: `market-${iso2.toLowerCase()}-tier0`,
    countryCode: iso2,
    tier: 0,
    englishName,
    localName,
    aliases,
    region,
    languages: [language],
    ccTlds: [ccTld],
    callingCode,
    legalSuffixes: ["Ltd", "Limited", "LLC", "Inc", "Corp"],
    legalPagePaths: DEFAULT_LEGAL_PAGE_PATHS,
    vatTaxIdRegexes: [],
    d3OutreachPosture: defaultD3OutreachPostureForCountry(iso2),
    buyingCommitteeRoles: DEFAULT_BUYING_COMMITTEE_ROLES,
    domainLookupHint: englishName,
    ...(genericTokens.length > 0 ? { domainGenericTokens: genericTokens } : {}),
  };
}

export function buildMarketPackManifest(rule: MarketRule): PackManifest {
  const lower = rule.countryCode.toLowerCase();
  return {
    packKey: `market.${lower}`,
    packType: "market",
    version: rule.tier === 1 ? "1.0.0" : "0.1.0",
    title: `${rule.englishName} (${rule.countryCode}) Market Pack (Tier ${rule.tier})`,
    description: `Declarative Tier ${rule.tier} B2B market rules for ${rule.englishName} (${rule.localName}): languages, legal suffixes, disclosure paths, tax IDs, D3 outreach posture, and buying-committee roles.`,
    priorityClass: "market",
    tags: { markets: [rule.countryCode] },
    owner: "OWN-BUYER-BE",
    license: "Proprietary",
    rules: [rule],
    sources: [
      {
        label:
          rule.tier === 1
            ? "GainOS Top-30 Export Market Declarative Registry (ISO-3166-1 + D3 Compliance)"
            : "ISO 3166-1 alpha-2 Baseline Market Registry",
        retrievedAt: "2026-11-29",
      },
    ],
    exitPlan: "Upgrade Tier 0 country to Tier 1 declarative override when export volume justifies rich localization.",
  };
}
