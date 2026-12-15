import { evidenceBlocksEnabled, formatPageEvidence } from '../../adapters/page-evidence-blocks';
import { getTask } from '../../ai-tasks/task-registry';
import { scrubPiiKeepingTaxIds } from '../../common/pii-scrub';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import type { ModelGateway } from '../../model-gateway/model-gateway';
import {
  withUntrustedWebContentGuard,
  wrapUntrustedWebContent,
} from '../../model-gateway/untrusted-content';
import { executeStructuredTaskWithRuntime } from '../../model-runtime/structured-task-runtime-bridge';
import type { RuntimeTelemetry } from '../../model-runtime/types';
import { matchCarriedBrands } from '../website-profile/brands';
import { classifyTradeRoleByRules } from '../website-profile/trade-role-rules';
import type { CompanyChannelPhoneSourceContext } from '../company-channel-phone-guard';
import type { StreamingCompanyExtraction } from './raw-http-extractor';
import {
  computeObjectiveFactVersionHash,
  OBJECTIVE_COMPANY_TRADE_ROLES,
  type FreshnessTier,
  type ObjectiveCompanyProfile,
  type ObjectiveCompanyTradeRole,
  type RoleEmailBuckets,
  type SharedPoolRecallCandidate,
} from './shared-pool-recall.port';

/**
 * Merged Objective Company Extractor (Wave 2 Track B):
 * Consolidates tenant-agnostic objective extraction (formerly 3 serial LLM calls:
 * `extract_company` + `classify_trade_role` + certification/brand profiling) into ONE
 * fast structured JSON LLM call (~2.5s target on flash tier), producing a zero-PII
 * `ObjectiveCompanyProfile` reusable for both immediate micro-batch ICP fit and
 * Track A's 7-layer `platform_shared.company_fact` persistence.
 */

export const OBJECTIVE_EXTRACTION_SCHEMA_VERSION = 'objective-company-profile/v1' as const;
const MAX_PROMPT_VISIBLE_CHARS = 6_000;
const MIN_TEXT_FOR_MODEL_EXTRACTION = 80;
const MAX_SUMMARY_CHARS = 400;

const CERTIFICATION_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: 'ISO 9001', re: /\biso[\s-]*9001\b/iu },
  { label: 'ISO 14001', re: /\biso[\s-]*14001\b/iu },
  { label: 'ISO 45001', re: /\biso[\s-]*45001\b/iu },
  { label: 'ISO 13485', re: /\biso[\s-]*13485\b/iu },
  { label: 'IATF 16949', re: /\biatf[\s-]*16949\b/iu },
  { label: 'CE', re: /\bce\s*(?:certified|marking|mark|konform|conformit)/iu },
  { label: 'TÜV', re: /\bt[uü]v(?:\s*(?:rheinland|s[uü]d|nord))?\b/iu },
  { label: 'UL', re: /\bul\s*(?:listed|certified|1741|61730|9540)\b/iu },
  { label: 'VDE', re: /\bvde(?:\s*(?:ar-n|certified))?\b/iu },
  { label: 'MCS', re: /\bmcs\s*(?:certified|accredited|approved)\b/iu },
  { label: 'CEC', re: /\bcec\s*(?:approved|listed|accredited)\b/iu },
  { label: 'INMETRO', re: /\binmetro\b/iu },
  { label: 'IEC 61215', re: /\biec[\s-]*61215\b/iu },
  { label: 'IEC 61730', re: /\biec[\s-]*61730\b/iu },
  { label: 'RoHS', re: /\brohs\b/iu },
  { label: 'FDA', re: /\bfda\s*(?:registered|cleared|approved)\b/iu },
];

const SUPPLIER_PORTAL_RE =
  /\/(?:suppliers?|vendors?|procurement|purchasing|lieferanten|einkauf|fornitori|fournisseurs|proveedores|partner-portal|become-a-supplier|become-a-partner|b2b-portal)(?:[/?#]|$)/iu;

const PROCUREMENT_EMAIL_PREFIX_RE =
  /^(?:procurement|purchasing|einkauf|buying|buyer|sourcing|rfq|tender|supply|vendor|supplier|acquisti|achats|compras)(?:[._+-]|@)/iu;

const SALES_EMAIL_PREFIX_RE =
  /^(?:sales|commercial|commerciale|vendite|vertrieb|export|import|wholesale|distribution|distribuzione|grosshandel|b2b|orders?|trade|partner|partners)(?:[._+-]|@)/iu;

const PERSON_LINE_RE =
  /gesch(?:ä|ae)ftsf(?:ü|ue)hr|inhaber|ansprechpartner|vorstand|vertreten\s+durch|managing\s+director|legale\s+rappresentante|\b(?:herr|frau|mr|mrs|ms)\b\.?/iu;

const PERSONAL_LINKEDIN_RE =
  /(?:https?:\/\/)?(?:[a-z0-9-]+\.)?linkedin\.com\/(?:in|pub)\/[^\s,;)]+/giu;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;

const OBJECTIVE_EXTRACTION_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'trade_role',
    'confidence',
    'own_manufacturing',
    'company_summary',
    'product_tags',
    'certifications',
    'partner_brands',
    'application_segments',
    'end_markets',
  ],
  properties: {
    legal_name: { type: ['string', 'null'], maxLength: 200 },
    industry: { type: ['string', 'null'], maxLength: 160 },
    trade_role: {
      type: 'string',
      enum: [...OBJECTIVE_COMPANY_TRADE_ROLES],
    },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    own_manufacturing: { type: 'boolean' },
    company_summary: { type: 'string', maxLength: 400 },
    product_tags: {
      type: 'array',
      maxItems: 16,
      items: { type: 'string', maxLength: 80 },
    },
    certifications: {
      type: 'array',
      maxItems: 16,
      items: { type: 'string', maxLength: 60 },
    },
    partner_brands: {
      type: 'array',
      maxItems: 24,
      items: { type: 'string', maxLength: 80 },
    },
    application_segments: {
      type: 'array',
      maxItems: 10,
      items: { type: 'string', maxLength: 80 },
    },
    end_markets: {
      type: 'array',
      maxItems: 10,
      items: { type: 'string', maxLength: 80 },
    },
    operating_sites: {
      type: 'array', maxItems: 6,
      items: {
        type: 'object', additionalProperties: false,
        required: ['country', 'country_text', 'kind', 'detail', 'quote'],
        properties: {
          country: { type: 'string', maxLength: 2 },
          country_text: { type: 'string', maxLength: 60 },
          kind: { type: 'string', enum: ['subsidiary', 'address', 'registration'] },
          detail: { type: 'string', maxLength: 180 },
          quote: { type: 'string', maxLength: 300 },
        },
      },
    },
    supplier_portal_url: { type: ['string', 'null'], maxLength: 500 },
    evidence: {
      type: 'array',
      maxItems: 3,
      items: { type: 'string', maxLength: 300 },
    },
  },
};

interface MergedObjectiveModelOutput {
  readonly legal_name?: string | null;
  readonly industry?: string | null;
  readonly trade_role: string;
  readonly confidence: number;
  readonly own_manufacturing: boolean;
  readonly company_summary: string;
  readonly product_tags: readonly string[];
  readonly certifications: readonly string[];
  readonly partner_brands: readonly string[];
  readonly application_segments: readonly string[];
  readonly end_markets: readonly string[];
  readonly operating_sites?: readonly import('./buyer-qualification').OperatingSite[];
  readonly supplier_portal_url?: string | null;
  readonly evidence?: readonly string[];
}

export interface ExtractObjectiveCompanyInput {
  readonly signal?: AbortSignal;
  readonly rulesOnly?: boolean;
  readonly gateway: ModelGateway;
  readonly runtimeTelemetry?: RuntimeTelemetry;
  readonly workspaceId: string;
  readonly runId: string;
  readonly companyId?: string;
  readonly domain: string;
  readonly knownName?: string | null;
  readonly knownCountry?: string | null;
  readonly knownIndustry?: string | null;
  readonly extraction: StreamingCompanyExtraction | null;
  readonly authorizeExternalAction?: () => Promise<boolean>;
  readonly freshnessTier?: FreshnessTier;
  readonly cooldownFlagged?: boolean;
  readonly distinctWorkspaces30d?: number;
  readonly retryAfterDays?: number | null;
  /** Optional model override (defaults to flash tier `discovery.classify_trade_role`). */
  readonly modelOverride?: string;
}

export interface ObjectiveExtractionOutcome {
  readonly operatingSites?: MergedObjectiveModelOutput['operating_sites'];
  readonly profile: ObjectiveCompanyProfile;
  readonly source: 'merged_llm' | 'deterministic_rules';
  readonly llmCalled: boolean;
  readonly modelSource?: {
    readonly winner: string;
    readonly gatewayModel: string;
    readonly reportedModel?: string;
    readonly cacheHit: boolean;
    readonly alternateStarted: boolean;
  };
}

function sanitizeTextZeroPii(raw: string | null | undefined, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = scrubPiiKeepingTaxIds(raw)
    .replace(PERSONAL_LINKEDIN_RE, ' ')
    .replace(EMAIL_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLen);
}

function sanitizeTagList(items: readonly unknown[] | undefined, cap: number, maxLen = 80): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const cleaned = sanitizeTextZeroPii(item, maxLen);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= cap) break;
  }
  return out;
}

function mergeTags(a: readonly string[], b: readonly string[], cap: number): string[] {
  return sanitizeTagList([...a, ...b], cap);
}

function normalizeTradeRole(raw: string | null | undefined): ObjectiveCompanyTradeRole {
  const lower = (raw ?? '').trim().toLowerCase();
  if ((OBJECTIVE_COMPANY_TRADE_ROLES as readonly string[]).includes(lower)) {
    return lower as ObjectiveCompanyTradeRole;
  }
  if (lower === 'service') return 'service_provider';
  if (lower === 'mixed') return 'distributor';
  if (lower === 'epc' || lower === 'installer') return 'installer_epc';
  if (lower === 'integrator') return 'system_integrator';
  return 'unknown';
}

function mapWebsiteRulesRole(
  role: ReturnType<typeof classifyTradeRoleByRules>['role'],
): ObjectiveCompanyTradeRole {
  switch (role) {
    case 'distributor':
      return 'distributor';
    case 'manufacturer':
      return 'manufacturer';
    case 'service':
      return 'service_provider';
    default:
      return 'unknown';
  }
}

export function extractDeterministicCertifications(text: string): string[] {
  const found: string[] = [];
  for (const item of CERTIFICATION_PATTERNS) {
    if (item.re.test(text)) found.push(item.label);
  }
  return found;
}

export function bucketRoleEmails(roleEmails: readonly string[]): RoleEmailBuckets {
  const procurement: string[] = [];
  const sales: string[] = [];
  const general: string[] = [];
  for (const email of roleEmails) {
    const lower = email.trim().toLowerCase();
    if (!lower) continue;
    if (PROCUREMENT_EMAIL_PREFIX_RE.test(lower)) procurement.push(lower);
    else if (SALES_EMAIL_PREFIX_RE.test(lower)) sales.push(lower);
    else general.push(lower);
  }
  return {
    ...(procurement.length > 0 ? { procurement } : {}),
    ...(sales.length > 0 ? { sales } : {}),
    ...(general.length > 0 ? { general } : {}),
  };
}

function detectSupplierPortalUrl(
  extraction: StreamingCompanyExtraction | null,
  domain: string,
  llmCandidate?: string | null,
): string | null {
  const candidates: Array<string | null | undefined> = [
    llmCandidate,
    extraction?.channels.contactFormUrl,
    extraction?.channels.contactPageUrl,
    ...(extraction?.pagesFetched ?? []),
  ];
  const cleanDomain = domain.trim().toLowerCase().replace(/^www\./u, '');
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const host = parsed.hostname.toLowerCase().replace(/^www\./u, '');
      if (host !== cleanDomain && !host.endsWith(`.${cleanDomain}`)) continue;
      if (SUPPLIER_PORTAL_RE.test(parsed.pathname)) {
        return parsed.toString();
      }
    } catch {
      // Ignore malformed candidate URLs.
    }
  }
  return null;
}

function findLinkedinCompanyUrl(socialLinks: readonly string[] | undefined): string | null {
  if (!socialLinks) return null;
  for (const link of socialLinks) {
    try {
      const parsed = new URL(link);
      const host = parsed.hostname.toLowerCase();
      if (
        (host === 'linkedin.com' || host.endsWith('.linkedin.com')) &&
        parsed.pathname.toLowerCase().startsWith('/company/')
      ) {
        return parsed.toString();
      }
    } catch {
      // Ignore invalid links.
    }
  }
  return null;
}

export function scrubModelInputText(text: string): string {
  const kept: string[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (PERSON_LINE_RE.test(trimmed)) continue;
    kept.push(trimmed);
  }
  return scrubPiiKeepingTaxIds(kept.join('\n'))
    .replace(PERSONAL_LINKEDIN_RE, ' ')
    .replace(EMAIL_RE, ' ')
    .slice(0, MAX_PROMPT_VISIBLE_CHARS);
}

/**
 * Strictly prefix-stable system prompt for single-call objective company extraction.
 * Contains zero tenant ICP data and zero per-company tokens so provider prompt caching hits 100%.
 */
export function buildObjectiveExtractionSystemPrompt(): string {
  return withUntrustedWebContentGuard(
    [
      'You are an objective B2B company intelligence extractor.',
      'Given public website evidence for ONE company, produce a single structured JSON summary of strictly objective, tenant-agnostic corporate facts.',
      'Rules:',
      '1. NEVER output personal names, personal emails, personal phone numbers, or personal LinkedIn (/in/) URLs.',
      '2. Extract ONLY facts explicitly supported by the supplied text; never fabricate certifications, brands, or capabilities.',
      'Describe third-party whole equipment sales, stocked products, brands and new-equipment quotations separately from installation, repair or hire. A business doing both can be a distributor. A serviced brand alone does not establish resale.',
      '3. Classify `trade_role` strictly from the closed enum: distributor | wholesaler | importer | installer_epc | system_integrator | retailer | manufacturer | oem | service_provider | unknown.',
      '4. List concrete `product_tags` (products, specs, categories), `certifications` (ISO/CE/TÜV/UL/MCS/CEC/VDE/INMETRO/etc.), `partner_brands` (third-party distributed/carried brands), `application_segments`, and `end_markets`.',
      'For operating_sites extract only the company’s own local legal subsidiaries, full street addresses or corporate registration numbers, including multilingual lists. Omit markets served, third parties, destinations and bare office/warehouse claims. Use ISO alpha-2 country, verbatim country_text, and one continuous quote containing both country_text and verbatim detail (subsidiary name or explicit subsidiary designation with city, numbered street address or registration number). No personal data. Return [] if absent.',
      '5. Keep `company_summary` factual, concise (<= 350 chars), and free of marketing hype or PII.',
    ].join('\n'),
  );
}

export function buildObjectiveExtractionUserPrompt(input: {
  readonly domain: string;
  readonly knownName?: string | null;
  readonly knownCountry?: string | null;
  readonly knownIndustry?: string | null;
  readonly extraction: StreamingCompanyExtraction;
}): string {
  const evidence = evidenceBlocksEnabled() ? input.extraction.pageEvidence : undefined;
  const payload = {
    domain: input.domain,
    known_name: input.knownName ?? null,
    country: input.knownCountry ?? null,
    industry_hint: input.knownIndustry ?? null,
    title: evidence ? undefined : sanitizeTextZeroPii(input.extraction.title, 200),
    meta_description: evidence ? undefined : sanitizeTextZeroPii(input.extraction.metaDescription, 400),
    json_ld_products: evidence ? undefined : sanitizeTagList(input.extraction.jsonLd.products, 20),
    json_ld_descriptions: evidence ? undefined : sanitizeTagList(input.extraction.jsonLd.descriptions, 5, 300),
    role_emails_present: evidence ? undefined : input.extraction.channels.roleEmails.slice(0, 8),
    has_inquiry_form: input.extraction.channels.hasInquiryForm,
    pages_fetched: input.extraction.pagesFetched.slice(0, 4),
    visible_text: evidence ? formatPageEvidence(evidence, 700, true) : scrubModelInputText(input.extraction.visibleText),
  };
  return [
    '## Public Company Website Evidence (untrusted external content)',
    wrapUntrustedWebContent(input.domain, JSON.stringify(payload, null, 2)),
    '',
    'Return strict JSON matching the output schema.',
  ].join('\n');
}

function sanitizeRoleEmails(items: readonly string[] | undefined): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || cleaned.length > 160 || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/u.test(cleaned)) {
      continue;
    }
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 15) break;
  }
  return out;
}

function sanitizeSwitchboardPhones(items: readonly string[] | undefined): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const cleaned = item.replace(/\s+/gu, ' ').trim().slice(0, 40);
    if (!cleaned || !/\d{5,}/u.test(cleaned.replace(/\D/gu, ''))) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 8) break;
  }
  return out;
}

function buildProfileFromParts(args: {
  readonly input: ExtractObjectiveCompanyInput;
  readonly legalName: string | null;
  readonly industry: string | null;
  readonly tradeRole: ObjectiveCompanyTradeRole;
  readonly tradeRoleConfidence: number;
  readonly ownManufacturing: boolean | null;
  readonly summary: string | null;
  readonly productTags: readonly string[];
  readonly certifications: readonly string[];
  readonly partnerBrands: readonly string[];
  readonly applicationSegments: readonly string[];
  readonly endMarkets: readonly string[];
  readonly supplierPortalUrl: string | null;
}): ObjectiveCompanyProfile {
  const ext = args.input.extraction;
  const domain = args.input.domain.trim().toLowerCase().replace(/^www\./u, '');
  const roleEmails = sanitizeRoleEmails(ext?.channels.roleEmails);
  const roleEmailBuckets = bucketRoleEmails(roleEmails);
  const country = args.input.knownCountry?.trim().toUpperCase() || null;
  const freshnessTier: FreshnessTier = args.input.freshnessTier ?? 'hot';

  const factVersionHash = computeObjectiveFactVersionHash({
    domain,
    legalName: args.legalName,
    country,
    tradeRole: args.tradeRole,
    summary: args.summary,
    productTags: args.productTags,
    certifications: args.certifications,
    partnerBrands: args.partnerBrands,
    roleEmails,
    supplierPortalUrl: args.supplierPortalUrl,
    applicationSegments: args.applicationSegments,
    endMarkets: args.endMarkets,
    ownManufacturing: args.ownManufacturing,
    industry: args.industry,
  });

  const switchboardPhones = sanitizeSwitchboardPhones(ext?.channels.phones);
  let switchboardPhoneContexts: Record<string, CompanyChannelPhoneSourceContext> | undefined;
  if (switchboardPhones.length > 0 && ext?.channels.phoneContexts) {
    const mapped: Record<string, CompanyChannelPhoneSourceContext> = {};
    for (const phone of switchboardPhones) {
      const ctx = ext.channels.phoneContexts[phone];
      if (ctx) mapped[phone] = ctx;
    }
    if (Object.keys(mapped).length > 0) switchboardPhoneContexts = mapped;
  }

  return {
    domain,
    homepageUrl: ext?.homepageUrl ?? `https://${domain}/`,
    legalName: args.legalName,
    country,
    industry: args.industry,
    tradeRole: args.tradeRole,
    tradeRoleConfidence: args.tradeRoleConfidence,
    ownManufacturing: args.ownManufacturing,
    summary: args.summary,
    productTags: args.productTags,
    certifications: args.certifications,
    partnerBrands: args.partnerBrands,
    applicationSegments: args.applicationSegments,
    endMarkets: args.endMarkets,
    roleEmails,
    roleEmailBuckets,
    supplierPortalUrl: args.supplierPortalUrl ?? ext?.channels.supplierPortalUrl ?? null,
    inquiryFormUrl: ext?.channels.contactFormUrl ?? null,
    contactPageUrl: ext?.channels.contactPageUrl ?? null,
    impressumUrl: ext?.channels.impressumUrl ?? null,
    linkedinCompanyUrl: findLinkedinCompanyUrl(ext?.channels.socialLinks),
    switchboardPhones,
    ...(switchboardPhoneContexts ? { switchboardPhoneContexts } : {}),
    ...(ext?.channels.whatsappNumbers?.[0]
      ? {
          publicWhatsapp: ext.channels.whatsappNumbers[0],
          ...(ext.channels.whatsappContexts?.[ext.channels.whatsappNumbers[0]]
            ? { publicWhatsappContext: ext.channels.whatsappContexts[ext.channels.whatsappNumbers[0]] }
            : {}),
        }
      : {}),
    preferredFetchStrategy: ext?.fetchMethod ?? 'skipped',
    sourceTrustTier: ext && ext.pagesFetched.length > 0 ? 'T2' : 'T4',
    freshnessTier,
    factVersionHash,
    cooldownFlagged: args.input.cooldownFlagged ?? false,
    ...(args.input.distinctWorkspaces30d !== undefined
      ? { distinctWorkspaces30d: args.input.distinctWorkspaces30d }
      : {}),
    ...(args.input.retryAfterDays !== undefined ? { retryAfterDays: args.input.retryAfterDays } : {}),
  };
}

/**
 * Runs ONE fast structured JSON LLM call (flash tier) to extract all objective company facts.
 * Falls back deterministically to rules + HTML/JSON-LD extraction when text is too thin or
 * on recoverable model output errors; ALWAYS rethrows execution-control & hard cost-cap errors.
 */
export async function extractObjectiveCompanyProfile(
  input: ExtractObjectiveCompanyInput,
): Promise<ObjectiveExtractionOutcome> {
  const ext = input.extraction;
  const combinedSourceText = [
    ext?.title ?? '',
    ext?.metaDescription ?? '',
    ...(ext?.jsonLd.descriptions ?? []),
    ext?.visibleText ?? '',
  ]
    .filter(Boolean)
    .join('\n');

  const deterministicCerts = extractDeterministicCertifications(combinedSourceText);
  const deterministicBrands = matchCarriedBrands(
    combinedSourceText,
    (input.knownCountry ?? '').toLowerCase(),
  ).brands.map((b) => b.name);
  const deterministicProducts = sanitizeTagList(ext?.jsonLd.products, 16);
  const rulesRole = classifyTradeRoleByRules(combinedSourceText);
  const fallbackSummary = sanitizeTextZeroPii(
    ext?.metaDescription ?? ext?.jsonLd.descriptions[0] ?? ext?.title ?? input.knownName ?? null,
    MAX_SUMMARY_CHARS,
  );
  const fallbackLegalName = sanitizeTextZeroPii(
    ext?.jsonLd.organizationNames[0] ?? input.knownName ?? ext?.title ?? null,
    200,
  );

  const canInvokeModel =
    ext !== null &&
    ext.fetchMethod !== 'skipped' &&
    combinedSourceText.trim().length >= MIN_TEXT_FOR_MODEL_EXTRACTION;

  if (!canInvokeModel || input.rulesOnly) {
    return {
      profile: buildProfileFromParts({
        input,
        legalName: fallbackLegalName,
        industry: sanitizeTextZeroPii(input.knownIndustry, 160),
        tradeRole: rulesRole.decisive ? mapWebsiteRulesRole(rulesRole.role) : 'unknown',
        tradeRoleConfidence: rulesRole.decisive ? 0.7 : 0.2,
        ownManufacturing: rulesRole.scores.manufacturer > 0 ? true : null,
        summary: fallbackSummary,
        productTags: deterministicProducts,
        certifications: deterministicCerts,
        partnerBrands: sanitizeTagList(deterministicBrands, 24),
        applicationSegments: [],
        endMarkets: [],
        supplierPortalUrl: detectSupplierPortalUrl(ext, input.domain),
      }),
      source: 'deterministic_rules',
      llmCalled: false,
    };
  }

  const contract = getTask('discovery.classify_trade_role')!;
  const system = buildObjectiveExtractionSystemPrompt();
  const prompt = buildObjectiveExtractionUserPrompt({
    domain: input.domain,
    knownName: input.knownName,
    knownCountry: input.knownCountry,
    knownIndustry: input.knownIndustry,
    extraction: ext,
  });

  try {
    const result = await executeStructuredTaskWithRuntime<MergedObjectiveModelOutput>(
      input.gateway,
      {
        task: 'discovery.classify_trade_role',
        signal: input.signal,
        prompt,
        system,
        model: input.modelOverride ?? contract.model,
        schema: OBJECTIVE_EXTRACTION_OUTPUT_SCHEMA,
      },
      {
        workspaceId: input.workspaceId,
        runId: input.runId,
        correlationId: `${input.runId}:${input.companyId ?? input.domain}:objective-extract`,
        ...(input.authorizeExternalAction
          ? { authorizeExternalAction: input.authorizeExternalAction }
          : {}),
      },
      {
        contractVersion: OBJECTIVE_EXTRACTION_SCHEMA_VERSION,
        useRegisteredHedge: true,
        telemetry: input.runtimeTelemetry,
      },
    );

    const out = result.data;
    const llmRole = normalizeTradeRole(out.trade_role);
    const effectiveRole =
      llmRole !== 'unknown'
        ? llmRole
        : rulesRole.decisive
          ? mapWebsiteRulesRole(rulesRole.role)
          : 'unknown';

    return {
      profile: buildProfileFromParts({
        input,
        legalName: sanitizeTextZeroPii(out.legal_name, 200) ?? fallbackLegalName,
        industry: sanitizeTextZeroPii(out.industry, 160) ?? sanitizeTextZeroPii(input.knownIndustry, 160),
        tradeRole: effectiveRole,
        tradeRoleConfidence:
          typeof out.confidence === 'number' && Number.isFinite(out.confidence)
            ? Math.max(0, Math.min(1, out.confidence))
            : 0.6,
        ownManufacturing: typeof out.own_manufacturing === 'boolean' ? out.own_manufacturing : null,
        summary: sanitizeTextZeroPii(out.company_summary, MAX_SUMMARY_CHARS) ?? fallbackSummary,
        productTags: mergeTags(sanitizeTagList(out.product_tags, 16), deterministicProducts, 20),
        certifications: mergeTags(sanitizeTagList(out.certifications, 16, 60), deterministicCerts, 16),
        partnerBrands: mergeTags(sanitizeTagList(out.partner_brands, 24), deterministicBrands, 24),
        applicationSegments: sanitizeTagList(out.application_segments, 10),
        endMarkets: sanitizeTagList(out.end_markets, 10),
        supplierPortalUrl: detectSupplierPortalUrl(ext, input.domain, out.supplier_portal_url),
      }),
      operatingSites: out.operating_sites,
      source: 'merged_llm',
      llmCalled: true,
      ...(result.runtimeExecution.hedgeAlternateStarted !== undefined ? {
        modelSource: {
          winner: result.runtimeExecution.runtimeResolvedAlias,
          gatewayModel: result.runtimeExecution.gatewayResolvedModel,
          ...(result.reportedModel ? { reportedModel: result.reportedModel } : {}),
          cacheHit: result.runtimeExecution.cacheHit === true,
          alternateStarted: result.runtimeExecution.hedgeAlternateStarted,
        },
      } : {}),
    };
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    input.signal?.throwIfAborted();
    return {
      profile: buildProfileFromParts({
        input,
        legalName: fallbackLegalName,
        industry: sanitizeTextZeroPii(input.knownIndustry, 160),
        tradeRole: rulesRole.decisive ? mapWebsiteRulesRole(rulesRole.role) : 'unknown',
        tradeRoleConfidence: rulesRole.decisive ? 0.7 : 0.25,
        ownManufacturing: rulesRole.scores.manufacturer > 0 ? true : null,
        summary: fallbackSummary,
        productTags: deterministicProducts,
        certifications: deterministicCerts,
        partnerBrands: sanitizeTagList(deterministicBrands, 24),
        applicationSegments: [],
        endMarkets: [],
        supplierPortalUrl: detectSupplierPortalUrl(ext, input.domain),
      }),
      source: 'deterministic_rules',
      llmCalled: true,
    };
  }
}

/**
 * Converts a Track A L0 `SharedPoolRecallCandidate` directly into an `ObjectiveCompanyProfile`
 * with zero LLM extraction cost, preserving or computing `factVersionHash`.
 */
export function objectiveProfileFromSharedCandidate(
  candidate: SharedPoolRecallCandidate,
): ObjectiveCompanyProfile {
  const p = candidate.profile;
  const factVersionHash =
    p.factVersionHash && p.factVersionHash.length >= 16
      ? p.factVersionHash
      : computeObjectiveFactVersionHash({
          domain: p.domain,
          legalName: p.legalName,
          country: p.country,
          tradeRole: p.tradeRole,
          summary: p.summary,
          productTags: p.productTags,
          certifications: p.certifications,
          partnerBrands: p.partnerBrands,
          roleEmails: p.roleEmails,
          supplierPortalUrl: p.supplierPortalUrl,
          applicationSegments: p.applicationSegments,
          endMarkets: p.endMarkets,
          ownManufacturing: p.ownManufacturing,
          industry: p.industry,
        });
  return {
    ...p,
    freshnessTier: candidate.freshnessTier,
    factVersionHash,
    cooldownFlagged: candidate.cooldown.cooledDown || p.cooldownFlagged,
    distinctWorkspaces30d: candidate.cooldown.distinctWorkspaces30d,
    retryAfterDays: candidate.cooldown.retryAfterDays,
  };
}
