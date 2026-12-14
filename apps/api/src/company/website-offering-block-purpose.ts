import { isEligibleSellerOfferingUrl, sellerProductRole } from '../adapters/site-links';
import {
  extractModelCodes,
  extractQuantities,
  readCachedPageLines,
} from './claim-evidence-grounding';
import type { ExtractedWebsiteOffering } from './website-claim-evidence';

type CachedPageLine = ReturnType<typeof readCachedPageLines>['lines'][number];

export type WebsiteOfferingBlockPurpose =
  | 'product_body'
  | 'standalone_tech_table'
  | 'news_with_product_link'
  | 'esg_tested_material'
  | 'news_list'
  | 'homepage_news_headline'
  | 'trade_show_demo'
  | 'historical_business';

export interface WebsiteOfferingBlockAssessment {
  readonly purpose: WebsiteOfferingBlockPurpose;
  /** Whether structured product specifications/attributes may be attached from this block. */
  readonly allowSpecs: boolean;
  /** Whether the candidate itself should be rejected as non-product (e.g. tested packaging container or bygone founding activity). */
  readonly rejectAsNonProduct: boolean;
  readonly reason?: string;
}

const INVISIBLE = /[\u00ad\u200b\u2060\ufeff]/gu;
const PLACEHOLDER_ORIGIN = 'https://seller-site.invalid';

const NON_PRODUCT_LINK_PATH_RE =
  /(?:^|[/_-])(?:news(?:room)?|press(?:[-_]releases?)?|media(?:[-_](?:center|releases?))?|blogs?|articles?|insights?|events?|live|actualit[eé]s?|aktuelles|notizie|noticias(?:[-_]corporativas)?|sostenibilit[aà]|sostenibilidad|sustainability|nachhaltigkeit|durabilit[eé]|esg|csr|ppwr|about(?:[-_]us)?|company|corporate|quienes[-_]somos|sobre[-_][\p{L}]+|a[-_]propos|chi[-_]siamo|la[-_]nostra[-_]storia|history|story|geschichte|histoire|historia|investors?|careers?|jobs?|karriere|contact(?:[-_]us)?|contacto|contatti|kontakt|legal|privacy|impressum|cookies?|webinar|whitepaper|brochure|report|rapporto|新闻|资讯|动态|招聘|联系|关于)(?=$|[/._-])/iu;

const PRODUCT_DETAIL_LINK_PATH_RE =
  /(?:^|\/)(?:products?|product[-_]detail|produkte?|produits?|productos?|prodotti|machines?|maschinen|macchine|maquinas|models?|mod[eè]les?|modelos?|series?|s[eé]ries?|equipment|systems?|systeme|syst[eè]mes|sistemas|sistemi|solutions?|l[öo]sungen|soluciones|soluzioni|catalog(?:ue|o)?|centros?[-_]de[-_]mecanizado|machining[-_]centers?|gearboxes?|mixers?|rectificadoras?|grinders?|lathes?|tornos?|lavadoras?|washers?|dryers?|presses?|presse|pumps?|valves?|motors?|robots?|grippers?|sensors?|drives?|heat[-_]exchangers?|packaging[-_]machines?|blister|cartoners?|fillers?|lines?|linee|cnc|sku|item|产品|产品中心|型号|机型|设备)\/[^/?#]{2,}/iu;

const LOCALE_ROOT_ONLY_RE = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/?)?$/iu;

const MARKDOWN_LINK_RE = /\[([^\]\n]{1,160})\]\(\s*<?([^\s>)"']+)>(?:\s+"[^"\n]*")?\s*\)|\[([^\]\n]{1,160})\]\(\s*([^\s)"']+)(?:\s+"[^"\n]*")?\s*\)/gu;
const BARE_URL_RE = /\bhttps?:\/\/[^\s<>)"']+/gu;

const NEWS_OR_LIVE_URL_PATH_RE =
  /(?:^|[/_-])(?:news(?:room)?|press(?:[-_]releases?)?|media(?:[-_](?:center|releases?))?|actualit[eé]s?|aktuelles|notizie|noticias(?:[-_]corporativas)?|live|blog|journal|magazine|stories|insights|新闻|资讯|动态|媒体)(?=$|[/._-])/iu;

const ESG_OR_SUSTAINABILITY_URL_PATH_RE =
  /(?:^|[/_-])(?:sostenibilit[aà]|sostenibilidad|sustainability|nachhaltigkeit|durabilit[eé]|esg|csr|green[-_]packaging|sustainable[-_]packaging|可持续发展|环保报告)(?=$|[/._-])/iu;

const HISTORY_OR_ABOUT_URL_PATH_RE =
  /(?:^|[/_-])(?:(?:la[-_])?nostra[-_]storia|history|story|geschichte|histoire|historia|heritage|timeline|milestones?|quienes[-_]somos|chi[-_]siamo|about(?:[-_]us)?|sobre[-_][\p{L}]+|a[-_]propos|(?:u|ue|ü)ber[-_][\p{L}]+|company|corporate|il[-_]gruppo|le[-_]groupe)(?=$|[/._-])/iu;

// Explicit framing that materials were tested/trialed on machines rather than being machine specs.
const TESTED_ON_EQUIPMENT_MATERIAL_RE =
  /(?:\b(?:materials?\s+(?:we\s+have\s+|that\s+were\s+|previously\s+)?test(?:ed|ing)\s+on\s+(?:our\s+)?(?:machines?|equipment|lines?)|test(?:ed|ing)\s+(?:sustainable|recyclable|compostable|mono[- ]?material|packaging)\s+materials?|packaging\s+material\s+test(?:s|ing|ed)?|trial(?:ed|ing)?\s+(?:packaging\s+)?(?:films?|substrates?|materials?)\s+on\b|material\s+compatibility\s+(?:test|trial)\s+(?:table|matrix|log|report)|materiali\s+(?:sostenibili|riciclabili|compostabili|monomateriale|innovativi)?\s*(?:che\s+abbiamo\s+)?testat[oi]\s+sulle\s+nostre\s+macchine|fondato\s+su\s+testing|nuovi\s+materiali\s+e\s+nuove\s+sfide\s+di\s+packaging|(?:nachhaltige|recycelbare|verpackungs)?materialien\b[^.\n]{0,45}\b(?:auf\s+unseren\s+maschinen\s+)?getestet|materialtests?\s+(?:auf|an)\s+(?:unseren\s+)?maschinen|verpackungstests?|mat[eé]riaux\s+(?:durables|recyclables|d['’]emballage)?\s*(?:que\s+nous\s+avons\s+)?test[eé]s?\s+sur\s+nos\s+machines|essais?\s+de\s+mat[eé]riaux\s+d['’]emballage|materiales\s+(?:sostenibles|reciclables|de\s+envasado)?\s*(?:que\s+hemos\s+)?probad[oa]s?\s+en\s+nuestras\s+m[aá]quinas|pruebas?\s+de\s+materiales\s+de\s+envasado)\b|(?:(?:在|于)(?:我[司们]的?)?(?:设备|机器|产线|机组)上?(?:进行过?|完成过?)?(?:试机|测试|验证|试用)(?:过的?)?(?:包装|环保|可降解|单一)?材料|(?:包装|环保|试机|测试)材料(?:测试|试验|试机)(?:表|清单|记录|汇总)|已(?:测试|试机|验证)的?(?:包装|可持续|环保)材料))/iu;

const ESG_SECTION_CONTEXT_RE =
  /(?:\b(?:sostenibilit[aà]|sostenibilidad|sustainability(?:\s+report)?|rapporto\s+di\s+sostenibilit[aà]|nachhaltigkeit(?:sbericht)?|durabilit[eé]|d[eé]veloppement\s+durable|esg(?:\s+report)?|ppwr|packaging\s+pi[uù]\s+sostenibile|sustainable\s+packaging|materiali\s+sostenibili|economia\s+circolare|circular\s+economy|carbon\s+footprint|scope\s+[123]\s+emissions?)\b|(?:可持续发展(?:报告)?|ESG\s*(?:报告|数据|指标)?|环保包材|可降解包材|循环经济|碳足迹|碳排放|温室气体))/iu;

const PACKAGING_SUBSTRATE_PAIR_RE =
  /\b(?:PET\/PET|HDPE\/HDPE|LDPE\/LDPE|PLA\/PLA|R-?PET(?:\/R-?PET)?|PP\/PP|PE\/PE|ALU\/ALU|PVC[- ]?free|PP\s+MONOMATERIALE|mono[- ]?material[e]?\s+(?:PP|PE|PET|film|pouch|tray|cap|bottle|tappi|flaconi)|PBAT|PBS|PHA|BOPP|kraft\s+paper)\b/iu;

const PACKAGING_SUBSTRATE_TOKEN_RE =
  /\b(?:PET|HDPE|LDPE|LLDPE|PLA|PP|PE|PVC|EVOH|ALU|PAPER|CARDBOARD|FOIL|FILM|BIOPLASTIC|CELLULOSE|KRAFT|MONOMATERIALE?)\b|(?:聚乳酸|聚丙烯|聚乙烯|铝箔|牛皮纸|单材质|可降解膜|复合膜|生物基薄膜)/giu;

const ESG_TABLE_HEADER_RE =
  /(?:\b(?:tested\s+(?:packaging\s+)?materials?|material\s+test|trial\s+(?:film|substrate|material|result)|recyclability|esg\s+(?:metric|target|kpi)|scope\s+[123]|co2e?|emissions?|sustainability\s+target)\b|(?:测试材料|试机材料|试机结果|可回收率|碳排放|环保指标|ESG\s*指标))/iu;

const PURE_PACKAGING_CONTAINER_NOUN_RE =
  /(?:\b(?:flaconi|tappi|bottiglie|bottles?|caps?|pouches?|sachets?|trays?|films?|foils?|cartons?|blister\s+films?|wrappers?|containers?|lids?|sleeves?|substrates?|laminates?|monomaterial[e]?)\b|(?:塑料瓶|瓶盖|软包袋|薄膜|铝箔|包装袋|托盘|包材|基材|单材质包装))/iu;

const MACHINE_OR_EQUIPMENT_NOUN_RE =
  /(?:\b(?:macchin\w*|monoblocc\w*|termoformat\w*|machines?|machinery|equipment|lines?|linee|systems?|sistemi|press(?:es|a|e)?|fillers?|cartoners?|packers?|wrappers?|sealers?|labelers?|blister\s+(?:machine|line|monobloc)|moulding|molding|extruders?|robot\w*|units?|mixers?|grinders?|lathes?|centros?|gearboxes?|washers?|dryers?|service|ricondizionat\w*|refurbished)\b|(?:设备|机器|机型|产线|生产线|包装机|灌装机|封口机|贴标机|热成型机|系统|机组|服务))/iu;

const TECH_SPEC_TABLE_UNIT_RE =
  /\b(?:\d+(?:[.,]\d+)?\s*(?:mm|cm|m|µm|um|kg|kgs|g|t|nm|kn|kw|mw|w|hp|bar|mpa|kpa|psi|rpm|hz|khz|mhz|v|kv|a|ma|arcmin|°c|db|l\/min|l\/h|m³\/h|m3\/h|pcs\/min|bpm)|ip\d{2}|iso\s*\d{3,5}|din\s*\d{3,5}|3-a\b|ehedg|eje\s*[xyz]|axis\s*[xyz]|torque|backlash|ratio|spindle|stroke|travel|capacity|output|pressure|voltage|power|speed)\b|(?:主轴|行程|扭矩|转速|精度|功率|压力|产能|电压|负载|重复定位)/iu;

const TECH_SPEC_HEADING_RE =
  /^(?:#{1,6}\s+)?(?:technical\s+(?:data|specifications?|specs?|parameters?)|specifications?|spec\s+sheet|technische\s+daten|especificaciones\s+t[eé]cnicas|datos\s+t[eé]cnicos|specifiche\s+tecniche|dati\s+tecnici|caract[eé]ristiques\s+techniques|技术参数(?:表)?|规格参数(?:表)?|产品参数|主要技术指标)\s*[:：]?\s*$/iu;

const TRADE_SHOW_DEMO_RE =
  /(?:(?<![\p{L}\p{N}_])(?:(?:will\s+)?(?:present|showcase|exhibit|demonstrate|unveil|display|debut|preview)(?:s|ed|ing)?(?![\p{L}\p{N}_])[^.\n]{0,85}(?<![\p{L}\p{N}_])(?:at|during|in)\s+(?:the\s+)?(?:(?:[A-Z0-9][A-Za-z0-9&\- ]{1,30}\s+20\d{2})(?![\p{L}\p{N}_])|(?:trade\s+(?:show|fair)|exhibition|expo|messe|booth|stand|hall)(?![\p{L}\p{N}_]))|(?:booth|stand|hall)\s+[A-Z0-9][A-Z0-9.-]{0,12}(?![\p{L}\p{N}_])[^.\n]{0,85}(?<![\p{L}\p{N}_])(?:demo|demonstration|showcase|exhibit|display|live\s+run|cell|setup|config)|(?:trade[- ]?show|exhibition|fair|expo)\s+(?:demo|demonstration|prototype|showcase|display)\s+(?:unit|cell|configuration|setup|machine|line)|(?:presentar[aá]|exhibir[aá]|expondr[aá]n?|mostrar[aá]|cierra|participaci[oó]n)(?![\p{L}\p{N}_])[^.\n]{0,75}(?<![\p{L}\p{N}_])(?:en\s+(?:la\s+feria\s+)?(?:[A-Z]{2,}[A-Za-z0-9 -]{0,24}\s+20\d{2}|BIEMH|EMO|IMTS|AMB|CCMT|MACH|CIMT|feria)|feria(?![\p{L}\p{N}_]))|(?:a|alla\s+fiera|in\s+fiera|siglato\s+a)\s+(?:BrauBeviale|Fruit\s+Attraction|Gulfood\s+Manufacturing|TECNA|Interpack|Drinktec|Hannover\s+Messe|EMO|K\s+20\d{2}|[A-Z][A-Za-z0-9& -]{2,28}\s+20\d{2}\s+(?:con|per|presenta))(?![\p{L}\p{N}_])|(?:pr[äa]sentiert|zeigt|stellt)(?![\p{L}\p{N}_])[^.\n]{0,75}(?<![\p{L}\p{N}_])(?:auf\s+der\s+(?:Messe|Fachmesse)|in\s+Halle\s+\d+|Stand\s+[A-Z0-9]+|EMO|AMB|Hannover\s+Messe|Automatica|Fakuma|EuroBLECH)(?![\p{L}\p{N}_])|Messe(?:exponat|demo|vorf[üu]hrung|konfiguration)|(?:pr[eé]sentera|exposera|d[eé]voilera)(?![\p{L}\p{N}_])[^.\n]{0,75}(?<![\p{L}\p{N}_])(?:au\s+salon|sur\s+(?:le\s+)?stand|Global\s+Industrie|EMO|Pollutec|CFIA|All4Pack)(?![\p{L}\p{N}_]))|(?:(?:将于|将在|携|携带)[^。\n]{0,35}(?:亮相|参展|展出|展示|首发|演示)[^。\n]{0,45}(?:展(?:会|览会)?|博览会|工博会|展位|展台|号馆)|(?:展会|展览|现场)(?:演示|展示|展机|样机)(?:配置|方案|机型|单元|样机)|展台号|展位号))/iu;

const NEWS_SECTION_HEADING_RE =
  /(?:^(?:#{1,6}\s+)?(?:latest\s+)?(?:news(?:\s+(?:journal|room|feed|&?\s*events?|and\s+events?|&?\s*updates?))?|press\s+releases?|in\s+the\s+news|recent\s+articles?|from\s+our\s+blog|actualit[eé]s(?:\s+et\s+communiqu[eé]s\s+de\s+presse)?|derni[eè]res\s+actualit[eé]s|communiqu[eé]s\s+de\s+presse|noticias(?:\s+del\s+sector)?|[uú]ltimas\s+noticias|aktuelles|neuigkeiten|pressemitteilungen|ultime\s+notizie|news\s+ed\s+eventi|comunicati\s+stampa|(?:ver\s+)?machine\s+of\s+the\s+month(?:\s+anteriores)?|最新(?:新闻|资讯|动态)|新闻(?:中心|资讯|动态|快讯)|媒体报道|公司动态|行业资讯|月度机型)\b|\b(?:news\s+journal|lee\s+nuestro\s+[uú]ltimo\s+iNews|dieser\s+artikel\s+erschien\s+urspr[üu]nglich)\b)/iu;

const PRODUCT_CATALOG_SECTION_HEADING_RE =
  /^(?:#{1,6}\s+)?(?:our\s+products?|products?|product\s+(?:range|portfolio|catalog(?:ue)?|lines?)|unsere\s+produkte|produkte|nos\s+produits|produits|nuestros\s+productos|productos|centros\s+de\s+mecanizado|i\s+nostri\s+prodotti|prodotti|产品中心|产品系列|主打产品|核心产品)\s*$/iu;

const MONTHLY_ARCHIVE_TOKEN_RE = /(?:^|[^\d])(?:0?[1-9]|1[0-2])\/20\d{2}/gu;
const MONTHLY_ARCHIVE_LEAD_RE = /^(?:0?[1-9]|1[0-2])\/20\d{2}\s*\S/u;

const NEWS_LINE_EVENT_OR_PRESS_RE =
  /(?:\b(?:trade\s+(?:show|fair)|exhibition|feria|fiera|fachmesse|messe|salon|webinar|webinaire|techday|opentunity|press\s+release|communiqu[eé]\s+de\s+presse|case\s+study\s*:|caso\s+de\s+[eé]xito\s*:|customer\s+story\s*:|announces?\b|wins?\s+(?:an?\s+)?(?:award|prize|contract)|signs?\s+(?:an?\s+)?(?:agreement|partnership|deal)|opens?\s+new\s+(?:office|plant|facility)|celebran?\s+el\s+[eé]xito|cierra\s+\w+\s+20\d{2}|premio\s+a\s+la\s+innovaci[oó]n|firman?\s+un\s+acuerdo|establecen\s+una\s+alianza|nuestra\s+alianza|participa\s+en\s+el\s+proyecto|proyectos?\s+(?:clave|apoyados|HAZITEK|CDTI|I\+D\+I)|aniversario|navidad|nuevo\s+distribuidor\s+oficial|plan\s+renove|jornadas\s+de\s+puertas\s+abiertas|gagne\s+en\s+flexibilit[eé]|choisit\s+\w+\s+pour|ouvre\s+de\s+nouveaux\s+bureaux|[eé]tendent\s+leur\s+partenariat|vous\s+donne\s+rendez-vous|r[eé]ussite\s+sans\s+pr[eé]c[eé]dent|record\s+de\s+tri|sceglie\s+(?:una|ancora)\b|siglato\s+a\b|nuovo\s+accordo\s+per\s+la\s+fornitura|completata\s+presso\s+lo\s+stabilimento|acquisita\s+la\s+nuova|presentazione\s+del\b|dieser\s+artikel\s+erschien|bilanz|jahresergebnis|en\s+la\s+feria|en\s+(?:IMTS|AMB|BIEMH|EMO|CCMT|CIMT|MACH)\b|a\s+(?:BrauBeviale|Fruit\s+Attraction|Gulfood|TECNA)\b|IMTEX\s+FORMING|Expo\s+Manufactura|Global\s+Industrie)\b|\b(?:le\s+\d{1,2}\s+(?:janvier|f[eé]vrier|mars|avril|mai|juin|juillet|ao[uû]t|septembre|octobre|novembre|d[eé]cembre)|dal\s+\d{1,2}\s+al\s+\d{1,2}\s+\w+|del\s+\d{1,2}\s+al\s+\d{1,2}\s+de\s+\w+|\d{1,2}\.\s*[-–—]\s*\d{1,2}\.\s*(?:januar|februar|m[äa]rz|april|mai|juni|juli|august|september|oktober|november|dezember)|(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2},?\s+20\d{2}|20\d{2}-\d{2}-\d{2})\b|(?:20\d{2}年\d{1,2}月\d{1,2}日|签约|中标|荣获|斩获|达成(?:战略)?合作|亮相|参展|开幕|圆满落幕|案例分享|客户案例|新品发布(?:会|新闻)|媒体报道))/iu;

const EDITORIAL_QUESTION_HEADLINE_RE =
  /(?:\b(?:comment\s+choisir|how\s+to\s+choose|which\s+\w+[^?\n]{0,40}\s+is\s+right|wie\s+w[äa]hlt\s+man|c[oó]mo\s+elegir|come\s+scegliere)\s*\?|(?:如何选择|怎么选|选型指南)[？?]$)/iu;

const SELF_NEWS_OR_CASE_HEADLINE_RE =
  /(?:^[A-Z0-9][A-Z0-9\s-]{2,24}_\s*\S|^VE\s+LA\s+LUZ\b|\b(?:vuelve\s+a\s+confiar\s+en|mejora\s+su\s+competitividad\s+con|potencia\s+su\s+producci[oó]n\s+con|consigue\s+nuevos\s+clientes\s+gracias|gagne\s+en\s+flexibilit[eé]\s+gr[âa]ce|sceglie\s+(?:una|ancora)\b|porta\s+la\s+cella\b[^\n]{0,30}\ba\s+piena\s+capacit[aà])\b)/iu;

const HISTORY_SECTION_CONTEXT_RE =
  /(?:\b(?:our\s+history|company\s+history|corporate\s+history|historical\s+timeline|la\s+nostra\s+storia|nuestra\s+historia|notre\s+histoire|unsere\s+geschichte|innovazione\s+continua\s+dal\s+(?:18|19)\d{2}|founded\s+in\s+(?:18|19)\d{2}|la\s+guerra\s+e\s+la\s+liberazione|verso\s+il\s+centenario|small\s+mechanical\s+workshop|piccola\s+officina\s+meccanica)\b|(?:发展历程|历史沿革|百年历程|公司历史|企业历史|创业史|建厂初期|百年前))/iu;

const HISTORICAL_YEAR_RE = /(?<![A-Za-z0-9-])(?:18\d{2}|19\d{2})(?![A-Za-z0-9-])/gu;
const STANDARD_OR_MODEL_BEFORE_YEAR_RE =
  /\b(?:iso|din|en|iec|astm|asme|ansi|gb|jis|ieee|model|modello|modelo|type|typ|serie|series|zvl|pcr|s|t|z|c|x|m|f|p|g|r|b|h|l|v|d|k|n|a|e|w)\s*[-/]?\s*$/iu;

const HISTORICAL_MILESTONE_PHRASE_RE =
  /(?:\b(?:si\s+concentra,\s*inizialmente|inizialmente|originally\s+(?:started|focused|repaired|manufactured|produced|operated|built)|initially\s+(?:focused|repaired|manufactured|produced|operated|built)|in\s+(?:its|our)\s+early\s+years|when\s+(?:it\s+was\s+)?founded|formerly\s+(?:repaired|manufactured|produced|offered|operated)|(?:il\s+)?(?:primo\s+)?prototipo(?:\s+della)?|first\s+prototype|primi\s+mulini|primera\s+m[aá]quina|primer\s+centro|primeras\s+soluciones|lanzamiento\s+del\s+programa|anni\s+(?:Cinquanta|Sessanta|Settanta|Ottanta|Novanta|[’']?[56789]0)|(?:18|19)\d0s|materiale\s+bellico|wartime\s+production|discontinued|no\s+longer\s+(?:offered|manufactured|produced))\b|(?:百年前|创业初期|建厂初期|成立初期|早期(?:主要)?(?:从事|经营|主营|生产|修理|维修)|最初(?:仅|主要)?(?:从事|主营|修理|维修)|曾(?:从事|主营|生产)|首台样机|初代原型|已停产|不再提供))/iu;

const BYGONE_FOUNDING_ACTIVITY_RE =
  /(?:\b(?:si\s+concentra,\s*inizialmente|originally\s+(?:focused\s+on|repaired|operated\s+as\s+a\s+repair)|initially\s+(?:focused\s+on|repaired|operated\s+as\s+a\s+repair)|in\s+(?:its|our)\s+early\s+years\s+[^.\n]{0,40}\b(?:repaired|rebuilt|serviced|made)|formerly\s+(?:repaired|operated\s+as)|materiale\s+bellico|wartime\s+production|discontinued|no\s+longer\s+(?:offered|manufactured|produced|available))\b|(?:(?:百年前|创业初期|建厂初期|成立初期|早期)[^。\n]{0,25}(?:修理|维修|修配|代工|铁匠铺|小作坊)|最初仅从事|早期曾从事|已停产|现已不再(?:生产|提供)))/iu;

function cleanLine(text: string): string {
  return text.replace(INVISIBLE, '').trim();
}

function isHomepageUrl(sourceUrl?: string | null): boolean {
  if (!sourceUrl) return false;
  try {
    const path = decodeURIComponent(new URL(sourceUrl).pathname);
    return LOCALE_ROOT_ONLY_RE.test(path);
  } catch {
    return false;
  }
}

function urlPathname(sourceUrl?: string | null): string {
  if (!sourceUrl) return '';
  try {
    return decodeURIComponent(new URL(sourceUrl).pathname);
  } catch {
    return '';
  }
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^www\./u, '');
}

function findLineRange(
  lines: readonly CachedPageLine[],
  startChar: number,
  endChar: number,
): { startIdx: number; endIdx: number } {
  let startIdx = 0;
  let endIdx = Math.max(0, lines.length - 1);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.start <= startChar && startChar <= l.end) startIdx = i;
    if (l.start < endChar && endChar <= l.end + 1) {
      endIdx = i;
      break;
    }
    if (l.start >= endChar) {
      endIdx = Math.max(startIdx, i - 1);
      break;
    }
  }
  if (endIdx < startIdx) endIdx = startIdx;
  return { startIdx, endIdx };
}

function collectNonEmptyWindow(
  lines: readonly CachedPageLine[],
  startIdx: number,
  endIdx: number,
  beforeCount: number,
  afterCount: number,
): { before: string[]; inside: string[]; after: string[] } {
  const before: string[] = [];
  for (let i = startIdx - 1; i >= 0 && before.length < beforeCount; i--) {
    const t = cleanLine(lines[i]!.text);
    if (t) before.unshift(t);
  }
  const inside: string[] = [];
  for (let i = startIdx; i <= endIdx && i < lines.length; i++) {
    const t = cleanLine(lines[i]!.text);
    if (t) inside.push(t);
  }
  const after: string[] = [];
  for (let i = endIdx + 1; i < lines.length && after.length < afterCount; i++) {
    const t = cleanLine(lines[i]!.text);
    if (t) after.push(t);
  }
  return { before, inside, after };
}

function extractImmediateCardText(
  lines: readonly CachedPageLine[],
  startIdx: number,
  endIdx: number,
): string {
  const parts: string[] = [];
  let lo = startIdx;
  for (let steps = 0; lo > 0 && steps < 2; steps++) {
    const prev = cleanLine(lines[lo - 1]!.text);
    if (!prev || /^#{1,6}\s/u.test(prev)) break;
    lo -= 1;
  }
  let hi = endIdx;
  for (let steps = 0; hi + 1 < lines.length && steps < 2; steps++) {
    const next = cleanLine(lines[hi + 1]!.text);
    if (!next || /^#{1,6}\s/u.test(next)) break;
    hi += 1;
  }
  for (let i = lo; i <= hi; i++) {
    const t = cleanLine(lines[i]!.text);
    if (t) parts.push(t);
  }
  return parts.join('\n').slice(0, 1200);
}

function isProductDetailUrl(
  rawUrl: string,
  offering: ExtractedWebsiteOffering,
  rawQuote: string,
  sourceUrl?: string | null,
): boolean {
  const trimmed = rawUrl.trim().replace(/[),.;:!?]+$/u, '');
  if (!trimmed || trimmed.startsWith('#') || /^(?:mailto:|tel:|javascript:)/iu.test(trimmed)) {
    return false;
  }
  let parsed: URL;
  try {
    const base = sourceUrl && /^https?:\/\//iu.test(sourceUrl) ? sourceUrl : PLACEHOLDER_ORIGIN;
    parsed = new URL(trimmed, base);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (sourceUrl && /^https?:\/\//iu.test(sourceUrl) && /^https?:\/\//iu.test(trimmed)) {
    try {
      const sourceHost = normalizeHost(new URL(sourceUrl).hostname);
      const targetHost = normalizeHost(parsed.hostname);
      if (sourceHost && targetHost && sourceHost !== targetHost) return false;
    } catch {
      return false;
    }
  }
  let path: string;
  try {
    path = decodeURIComponent(parsed.pathname);
  } catch {
    path = parsed.pathname;
  }
  if (!path || LOCALE_ROOT_ONLY_RE.test(path)) return false;
  if (NON_PRODUCT_LINK_PATH_RE.test(path)) return false;
  const fullUrl = parsed.toString();
  if (!isEligibleSellerOfferingUrl(fullUrl)) return false;
  if (PRODUCT_DETAIL_LINK_PATH_RE.test(path)) return true;
  if (sellerProductRole(fullUrl) === 'detail') return true;
  const modelCodes = extractModelCodes(`${offering.name} ${rawQuote}`);
  if (modelCodes.size > 0) {
    const slugNorm = path.toLowerCase().replace(/[^a-z0-9]+/gu, '');
    for (const code of modelCodes) {
      const codeNorm = code.toLowerCase().replace(/[^a-z0-9]+/gu, '');
      if (codeNorm.length >= 3 && slugNorm.includes(codeNorm)) return true;
    }
  }
  return false;
}

function hasExplicitProductDetailLink(
  cardText: string,
  offering: ExtractedWebsiteOffering,
  rawQuote: string,
  sourceUrl?: string | null,
): boolean {
  const candidates = new Set<string>();
  MARKDOWN_LINK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MARKDOWN_LINK_RE.exec(cardText)) !== null) {
    const url = m[2] ?? m[4];
    if (url) candidates.add(url);
  }
  BARE_URL_RE.lastIndex = 0;
  while ((m = BARE_URL_RE.exec(cardText)) !== null) {
    candidates.add(m[0]!);
  }
  for (const url of candidates) {
    if (isProductDetailUrl(url, offering, rawQuote, sourceUrl)) return true;
  }
  return false;
}

function flattenOfferingAttrStrings(attrs: Record<string, unknown> | undefined): string[] {
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) return [];
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      const t = v.trim();
      if (t) out.push(t);
    } else if (Array.isArray(v)) {
      for (const item of v) walk(item);
    }
  };
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'selectedByUser' || k === 'selectionStatus' || k === 'verifiedSupply' || k === 'updatedAt') continue;
    walk(v);
  }
  return out;
}

function hasPackagingSubstrateSignal(text: string): boolean {
  if (!text) return false;
  if (PACKAGING_SUBSTRATE_PAIR_RE.test(text)) return true;
  const matches = new Set<string>();
  PACKAGING_SUBSTRATE_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PACKAGING_SUBSTRATE_TOKEN_RE.exec(text)) !== null) {
    matches.add(m[0]!.toLowerCase());
  }
  return matches.size >= 2;
}

function isMarkdownTableLine(line: string): boolean {
  const t = cleanLine(line);
  if (!t || !t.includes('|')) return false;
  const pipeCount = (t.match(/\|/gu) ?? []).length;
  return pipeCount >= 2 || (/^\|.+\|$/u.test(t) && pipeCount >= 2);
}

function findEnclosingMarkdownTable(
  lines: readonly CachedPageLine[],
  startIdx: number,
  endIdx: number,
): { headerLine: string; tableLines: string[]; startLine: number } | null {
  let hasTableInside = false;
  for (let i = startIdx; i <= endIdx && i < lines.length; i++) {
    if (isMarkdownTableLine(lines[i]!.text)) {
      hasTableInside = true;
      break;
    }
  }
  if (!hasTableInside) return null;
  let lo = startIdx;
  while (lo > 0 && isMarkdownTableLine(lines[lo - 1]!.text)) lo -= 1;
  let hi = endIdx;
  while (hi + 1 < lines.length && isMarkdownTableLine(lines[hi + 1]!.text)) hi += 1;
  const tableLines: string[] = [];
  for (let i = lo; i <= hi; i++) tableLines.push(cleanLine(lines[i]!.text));
  const hasSeparator = tableLines.some((l) => /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/u.test(l));
  if (!hasSeparator && tableLines.length < 3) return null;
  return { headerLine: tableLines[0] ?? '', tableLines, startLine: lo };
}

function isStandaloneKeyValueTechSpecBlock(
  lines: readonly CachedPageLine[],
  startIdx: number,
  endIdx: number,
): boolean {
  // Check if immediately preceded (within 6 non-empty lines) by an explicit technical spec heading
  // and surrounded by short structured key: value spec rows with technical units.
  let foundHeading = false;
  let checked = 0;
  for (let i = startIdx; i >= 0 && checked < 8; i--) {
    const t = cleanLine(lines[i]!.text);
    if (!t) continue;
    checked += 1;
    if (TECH_SPEC_HEADING_RE.test(t)) {
      foundHeading = true;
      break;
    }
  }
  if (!foundHeading) return false;
  let kvSpecLines = 0;
  for (let i = Math.max(0, startIdx - 4); i <= Math.min(lines.length - 1, endIdx + 4); i++) {
    const t = cleanLine(lines[i]!.text);
    if (!t || t.length > 160) continue;
    if (/^[-*•·]?\s*[^:：]{2,40}[:：]\s*.+$/u.test(t) && (TECH_SPEC_TABLE_UNIT_RE.test(t) || extractQuantities(t).length > 0)) {
      kvSpecLines += 1;
    }
  }
  return kvSpecLines >= 2;
}

function isPurePackagingContainerName(name: string): boolean {
  const clean = cleanLine(name);
  if (!clean) return false;
  return PURE_PACKAGING_CONTAINER_NOUN_RE.test(clean) && !MACHINE_OR_EQUIPMENT_NOUN_RE.test(clean);
}

function isStrongNewsFeedIndicatorLine(line: string): boolean {
  const t = cleanLine(line);
  if (!t || t.length < 10) return false;
  if (MONTHLY_ARCHIVE_LEAD_RE.test(t)) return true;
  if (NEWS_LINE_EVENT_OR_PRESS_RE.test(t)) return true;
  if (EDITORIAL_QUESTION_HEADLINE_RE.test(t)) return true;
  if (SELF_NEWS_OR_CASE_HEADLINE_RE.test(t)) return true;
  if (TRADE_SHOW_DEMO_RE.test(t)) return true;
  return false;
}

function isTruncatedTeaserLine(line: string): boolean {
  const t = cleanLine(line);
  return t.length >= 45 && /(?:\.{3}|…)$/u.test(t) && !/(?:etc|usw|ecc)\.\.\.$/iu.test(t);
}

function countHistoricalYears(text: string): number {
  const years = new Set<string>();
  HISTORICAL_YEAR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HISTORICAL_YEAR_RE.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 24), m.index);
    if (STANDARD_OR_MODEL_BEFORE_YEAR_RE.test(before)) continue;
    years.add(m[0]!);
  }
  return years.size;
}

export function classifyWebsiteOfferingBlockPurpose(input: {
  offering: ExtractedWebsiteOffering;
  pageText: string;
  startChar: number;
  endChar: number;
  rawQuote: string;
  sourceUrl?: string | null;
}): WebsiteOfferingBlockAssessment {
  const { offering, pageText, startChar, endChar, rawQuote, sourceUrl } = input;
  const { lines } = readCachedPageLines(pageText);
  const { startIdx, endIdx } = findLineRange(lines, startChar, endChar);
  const cleanQuote = cleanLine(rawQuote);
  const path = urlPathname(sourceUrl);
  const cardText = extractImmediateCardText(lines, startIdx, endIdx);

  const window16 = collectNonEmptyWindow(lines, startIdx, endIdx, 16, 4);
  const precedingContext = window16.before.join('\n');
  const localBlockAndBefore = `${precedingContext}\n${window16.inside.join('\n')}`;

  const attrStrings = flattenOfferingAttrStrings(offering.attributes);
  const quoteAndAttrs = [cleanQuote, offering.name, ...attrStrings].join(' ; ');
  const materialAttrText = flattenOfferingAttrStrings(
    offering.attributes && 'materials' in offering.attributes
      ? { materials: offering.attributes.materials }
      : undefined,
  ).join(' ; ');

  // 1. ESG / Sustainability / Tested-Packaging-Materials block (checked BEFORE generic table override
  //    so an ESG tested-materials table is never mistaken for a product technical specification table).
  const tableInfo = findEnclosingMarkdownTable(lines, startIdx, endIdx);
  const hasTestedMaterialFraming = TESTED_ON_EQUIPMENT_MATERIAL_RE.test(localBlockAndBefore);
  const hasEsgContext =
    ESG_OR_SUSTAINABILITY_URL_PATH_RE.test(path) || ESG_SECTION_CONTEXT_RE.test(localBlockAndBefore);
  const hasSubstrateInItem =
    hasPackagingSubstrateSignal(cleanQuote) ||
    hasPackagingSubstrateSignal(materialAttrText) ||
    hasPackagingSubstrateSignal(quoteAndAttrs);
  const isEsgOrMaterialTestTable =
    Boolean(tableInfo) &&
    (ESG_TABLE_HEADER_RE.test(tableInfo!.headerLine) ||
      TESTED_ON_EQUIPMENT_MATERIAL_RE.test(
        collectNonEmptyWindow(lines, tableInfo!.startLine, tableInfo!.startLine, 6, 0).before.join('\n'),
      ) ||
      (hasEsgContext && hasPackagingSubstrateSignal(tableInfo!.tableLines.join('\n'))));

  if (
    isEsgOrMaterialTestTable ||
    (hasTestedMaterialFraming && hasSubstrateInItem) ||
    (hasEsgContext && hasSubstrateInItem && !TECH_SPEC_TABLE_UNIT_RE.test(cleanQuote))
  ) {
    return {
      purpose: 'esg_tested_material',
      allowSpecs: false,
      rejectAsNonProduct: isPurePackagingContainerName(offering.name),
      reason: 'esg_or_tested_packaging_materials_block',
    };
  }

  // 2. Positive Override A: News / article / homepage card with an EXPLICIT link to a product/model detail page.
  if (hasExplicitProductDetailLink(cardText, offering, cleanQuote, sourceUrl)) {
    return {
      purpose: 'news_with_product_link',
      allowSpecs: true,
      rejectAsNonProduct: false,
      reason: 'explicit_product_detail_link',
    };
  }

  // 3. Positive Override B: Standalone technical specification table (Markdown table or structured spec block).
  if (tableInfo && TECH_SPEC_TABLE_UNIT_RE.test(tableInfo.tableLines.join('\n'))) {
    return {
      purpose: 'standalone_tech_table',
      allowSpecs: true,
      rejectAsNonProduct: false,
      reason: 'standalone_markdown_tech_table',
    };
  }
  if (isStandaloneKeyValueTechSpecBlock(lines, startIdx, endIdx)) {
    return {
      purpose: 'standalone_tech_table',
      allowSpecs: true,
      rejectAsNonProduct: false,
      reason: 'standalone_structured_tech_spec_block',
    };
  }

  // 4. Trade-show / Exhibition demo configuration (even on a homepage or mixed page).
  if (TRADE_SHOW_DEMO_RE.test(cleanQuote) || TRADE_SHOW_DEMO_RE.test(window16.inside.join('\n'))) {
    return {
      purpose: 'trade_show_demo',
      allowSpecs: false,
      rejectAsNonProduct: false,
      reason: 'trade_show_demo_configuration',
    };
  }

  // 5. News list / Press release / Monthly archive / Homepage reprinted news headline feed.
  const isNewsUrl = NEWS_OR_LIVE_URL_PATH_RE.test(path);
  const insideJoined = window16.inside.join('\n');
  const monthlyTokenCount = (insideJoined.match(MONTHLY_ARCHIVE_TOKEN_RE) ?? []).length;
  if (MONTHLY_ARCHIVE_LEAD_RE.test(cleanQuote) || monthlyTokenCount >= 2) {
    return {
      purpose: 'news_list',
      allowSpecs: false,
      rejectAsNonProduct: false,
      reason: 'monthly_archive_feed_entry',
    };
  }

  if (isNewsUrl) {
    return {
      purpose: 'news_list',
      allowSpecs: false,
      rejectAsNonProduct: false,
      reason: 'news_or_live_page_without_product_link_or_tech_table',
    };
  }

  const window8 = collectNonEmptyWindow(lines, startIdx, endIdx, 8, 8);
  let beforeStrong = 0;
  let beforeTeaser = 0;
  for (const line of window8.before) {
    if (isStrongNewsFeedIndicatorLine(line)) beforeStrong += 1;
    else if (isTruncatedTeaserLine(line)) beforeTeaser += 1;
  }
  let insideStrong = 0;
  let insideTeaser = 0;
  for (const line of window8.inside) {
    if (isStrongNewsFeedIndicatorLine(line)) insideStrong += 1;
    else if (isTruncatedTeaserLine(line)) insideTeaser += 1;
  }
  let afterStrong = 0;
  let afterTeaser = 0;
  for (const line of window8.after) {
    if (isStrongNewsFeedIndicatorLine(line)) afterStrong += 1;
    else if (isTruncatedTeaserLine(line)) afterTeaser += 1;
  }
  const strongNewsCount = beforeStrong + insideStrong + afterStrong;
  const totalNewsCount = strongNewsCount + beforeTeaser + insideTeaser + afterTeaser;
  // Never let a news feed that starts BELOW a product showcase bleed backwards onto earlier product cards.
  const newsFeedAlreadyStarted = beforeStrong > 0 || insideStrong > 0;

  // Check if an explicit news-section heading precedes this block (without a newer product-catalog heading).
  let hasNewsSectionHeading = false;
  for (let i = window16.before.length - 1; i >= 0; i--) {
    const line = window16.before[i]!;
    if (PRODUCT_CATALOG_SECTION_HEADING_RE.test(line)) break;
    if (NEWS_SECTION_HEADING_RE.test(line)) {
      hasNewsSectionHeading = true;
      break;
    }
  }

  const selfLooksLikeNewsHeadline =
    EDITORIAL_QUESTION_HEADLINE_RE.test(cleanQuote) ||
    SELF_NEWS_OR_CASE_HEADLINE_RE.test(cleanQuote) ||
    NEWS_LINE_EVENT_OR_PRESS_RE.test(cleanQuote);

  if (
    (newsFeedAlreadyStarted && strongNewsCount >= 2 && totalNewsCount >= 3) ||
    (hasNewsSectionHeading && newsFeedAlreadyStarted && strongNewsCount >= 1) ||
    (selfLooksLikeNewsHeadline && strongNewsCount >= 2)
  ) {
    return {
      purpose: isHomepageUrl(sourceUrl) ? 'homepage_news_headline' : 'news_list',
      allowSpecs: false,
      rejectAsNonProduct: false,
      reason: 'news_headline_feed_cluster',
    };
  }

  // 6. Corporate history / founding-era business block.
  const window6 = collectNonEmptyWindow(lines, startIdx, endIdx, 6, 4);
  const historyContextText = [...window6.before, ...window6.inside, ...window6.after].join('\n');
  const isHistoryContext =
    HISTORY_OR_ABOUT_URL_PATH_RE.test(path) ||
    HISTORY_SECTION_CONTEXT_RE.test(precedingContext) ||
    countHistoricalYears(historyContextText) >= 2;
  const quoteIsHistoricalMilestone =
    HISTORICAL_MILESTONE_PHRASE_RE.test(cleanQuote) ||
    countHistoricalYears(cleanQuote) >= 1;

  if (isHistoryContext && quoteIsHistoricalMilestone) {
    const isBygone = BYGONE_FOUNDING_ACTIVITY_RE.test(cleanQuote);
    return {
      purpose: 'historical_business',
      allowSpecs: false,
      rejectAsNonProduct: isBygone,
      reason: isBygone ? 'bygone_founding_era_business' : 'historical_milestone_not_current_spec',
    };
  }

  return {
    purpose: 'product_body',
    allowSpecs: true,
    rejectAsNonProduct: false,
  };
}
