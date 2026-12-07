import { ambientProcessEnv } from '../execution-limits/execution-envelope';

/**
 * 是否在 TED / openFDA 公司发现 Raw 载荷中输出扩展属性（`total_value`、`notice_title`、
 * `winner_size`、`reg_expiry_date_year`、`k_number`、`company_roles` 等）。
 *
 * 默认关闭（false）：在 F1 放开 `raw-source-provider-normalizer.ts` 白名单及数据库镜像校验之前，
 * 保持与 main 一致的 Raw 字段集合，避免 TED / openFDA 发现记录被清洗层拒收。
 */
export function tenderRegulatoryExtendedAttributesEnabled(
  env: NodeJS.ProcessEnv = ambientProcessEnv(),
): boolean {
  const raw = (env.TENDER_REGULATORY_EXTENDED_ATTRIBUTES_ENABLED ?? '').trim().toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'on';
}

const PRIVATE_CORPORATE_SUFFIX_RE =
  /\b(?:LLC|L\.L\.C\.|L\.P\.|LP|LLP|INC\.?|INCORPORATED|CORP\.?|CORPORATION|LTD\.?|LIMITED|GMBH|MBH|KG|OHG|AG|SE|S\.A\.|SA|S\.A\.S\.|SAS|S\.A\.R\.L\.|SARL|S\.R\.L\.|SRL|S\.P\.A\.|SPA|SP\.\s*Z\s*O\.O\.|B\.V\.|BV|N\.V\.|NV|PLC|PTY|PVT|CO\.|COMPANY)\b/iu;

const PLACEHOLDER_NAME_RE =
  /^(?:see\s+(?:details|attached|attachment|below|solicitation|list|schedule|award|notice)|refer\s+to\s+(?:attached|attachment|solicitation|details)|multiple\s+award(?:ee)?s?|various(?:\s+(?:vendors|contractors|suppliers|awardees|companies))?|tbd|tba|n\/a|none|unknown|not\s+(?:applicable|available|specified|disclosed)|redacted|confidential|withheld|pending|null|undefined|unlisted|awardee\s+list|all\s+offerors|to\s+be\s+determined|no\s+award(?:ee)?)\b|\bsee\s+details\s+below\b/iu;

const EXPLICIT_GOV_CORP_RE =
  /\b(?:federal\s+prison\s+industries|unicor|tennessee\s+valley\s+authority|united\s+states\s+postal\s+service|u\.?\s*s\.?\s+postal\s+service)\b/iu;

const GOVERNMENT_ENTITY_RE =
  /^(?:county|city|town|village|borough|township|state|commonwealth|province|municipality|prefecture|district|parish)\s+of\b|\b(?:county\s+of|city\s+of|state\s+of|commonwealth\s+of|municipality\s+of|government\s+of|republic\s+of|kingdom\s+of|united\s+states\s+government|u\.?\s*s\.?\s+(?:army|navy|air\s+force|marine\s+corps|coast\s+guard|space\s+force|department\s+of|gov(?:ernment)?)|army\s+corps\s+of\s+engineers|corps\s+of\s+engineers|defense\s+logistics\s+agency|department\s+of\s+(?:defense|veterans|energy|health|homeland|transportation|agriculture|commerce|interior|justice|labor|state|treasury|education|housing|the\s+(?:army|navy|air\s+force|interior|treasury))|dept\.?\s+of\s+[a-z]|general\s+services\s+administration|national\s+aeronautics|social\s+security\s+administration|veterans\s+affairs|ministry\s+of|ministerium|minist[èe]re|gmina\s+|urz[ąa]d\s+|stadtverwaltung|landkreis\s+|commune\s+de\s+|comune\s+di\s+|ayuntamiento\s+de\s+|gemeente\s+|municipio\s+de\s+|port\s+authority|transit\s+authority|housing\s+authority|water\s+authority|public\s+(?:authority|works\s+department|utility\s+district|housing)|municipal\s+(?:authority|district|government|corporation)|police\s+department|fire\s+department|sheriff(?:'s)?\s+office|office\s+of\s+the\s+(?:governor|mayor|attorney\s+general)|internal\s+revenue\s+service|environmental\s+protection\s+agency|food\s+and\s+drug\s+administration|centers\s+for\s+disease\s+control)\b/iu;

const ACADEMIC_ENTITY_RE =
  /\b(?:university\s+of|state\s+university|technical\s+university|polytechnic\s+university|regents\s+of\s+the\s+university|board\s+of\s+(?:regents|trustees|education)|trustees\s+of\s+(?:the\s+)?(?:university|college)|community\s+college|school\s+district|unified\s+school|independent\s+school|public\s+schools?|elementary\s+school|high\s+school|universit[äaé]t|universit[ée]|uniwersytet|universidade?|politechnika|hochschule)\b/iu;

const TRAILING_ACADEMIC_RE = /\b(?:university|college)\s*$/iu;

/**
 * 判断组织名称是否属于政府/军方/公办院校/占位符等非商业实体，避免把机关、高校或占位词建成私营买家公司。
 */
export function isNonCommercialBuyerName(raw: string | null | undefined): boolean {
  const name = (raw ?? '').replace(/\s+/gu, ' ').trim();
  if (!name || !/\p{L}{2}/u.test(name)) return true;
  if (PLACEHOLDER_NAME_RE.test(name)) return true;
  if (EXPLICIT_GOV_CORP_RE.test(name)) return true;
  if (GOVERNMENT_ENTITY_RE.test(name)) return true;
  if (ACADEMIC_ENTITY_RE.test(name)) return true;
  if (TRAILING_ACADEMIC_RE.test(name) && !PRIVATE_CORPORATE_SUFFIX_RE.test(name)) return true;
  return false;
}
