import { createHash } from 'node:crypto';
import {
  CompanyDiscoveryAdapter,
  CompanyDiscoveryQuery,
  ContactDiscoveryAdapter,
  ContactDiscoveryContext,
  ContactDiscoveryResult,
  DiscoveryOptions,
  DiscoveryResult,
  ExecutionContext,
  ProviderCompanyRecord,
  ProviderContactRecord,
  SourceClass,
} from '../provider-contract';
import {
  OpenFdaEstablishment,
  OPENFDA_LICENSE,
  OPENFDA_ATTRIBUTION,
  FDA_REGISTRATION_DISCLAIMER,
} from '../../adapters/openfda-api';
import type { OpenFdaSearchInput, OpenFdaSearchOutput } from '../../tools/source-tools';
import type { ExecutionBroker } from '../../tools/tool-contract';
import { ToolDurableResultProjectionError } from '../../tools/tool-broker';
import { companyIdentity } from '../identity';
import { BudgetOperationReplayError } from '../../tools/budget-store';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import {
  DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
  buildDiscoveryCompanyResultLineage,
  createDiscoveryCompanyReceiptCollector,
  isDiscoveryCompanyLineageInvalid,
} from '../company-discovery-lineage';
import {
  isNonCommercialBuyerName,
  tenderRegulatoryExtendedAttributesEnabled,
} from '../tender-buyer-filter';
import { buildOpenFdaRegistrationContactRecords } from '../tender-regulatory-contacts';

const PARSER_VERSION = 'openfda/v1';
const REG_QUERY_BASE = 'https://api.fda.gov/device/registrationlisting.json?search=registration.registration_number:';
/** 持久投影 openfda-search/v1 的 establishments 数上限（超出即整包被投影拒绝）。 */
const OPENFDA_DURABLE_ESTABLISHMENTS_MAX = 50;
const DEFAULT_LIMIT = 100;
// FDA registration_number 由 FDA 全局分配（非国别税号）→ scheme 不按国别限定。
const FDA_ID_SCHEME = 'fda-reg';

/**
 * openFDA 器械注册发现与官方联络人 Provider（归 public_intelligence 类）：
 *  - 公司发现（L0）：器械注册记录 → 候选公司记录，扩展属性（k_number / reg_expiry_date_year /
 *    proprietary_name / 街道邮编 / company_roles / specification_developer）受
 *    `TENDER_REGULATORY_EXTENDED_ATTRIBUTES_ENABLED` 开关保护（默认关），在 F1 放开 Raw 白名单前与 main 保持一致；
 *  - 联系人发现（L2，`ContactDiscoveryAdapter`）：对已物化且带 `fda.registration_number` 的公司精准回查注册记录，
 *    读取企业内部官方联络人 `owner_operator.official_correspondent`（严格排除 `us_agent` 与第三方代办 `subaccount_company_name`），
 *    经租户发现流程统一落联系人层并标注 `source_type='regulatory'`。
 * 文案红线：`attributes.fda.disclaimer` 恒标注「注册≠核准」。
 */
export class OpenFdaDiscoveryProvider implements CompanyDiscoveryAdapter, ContactDiscoveryAdapter {
  readonly key = 'openfda';
  readonly classes: SourceClass[] = ['public_intelligence'];
  readonly companyResultLineage = DISCOVERY_COMPANY_RESULT_LINEAGE_V1;

  constructor(private readonly deps?: { broker?: ExecutionBroker }) {}

  private emptyLineage(): DiscoveryResult {
    return {
      records: [],
      costCents: 0,
      lineage: buildDiscoveryCompanyResultLineage({
        providerKey: 'openfda',
        recordCount: 0,
        observations: [],
      }),
    };
  }

  async discoverCompanies(
    query: CompanyDiscoveryQuery,
    ctx: ExecutionContext,
    _opts?: DiscoveryOptions,
  ): Promise<DiscoveryResult> {
    const filters = query.filters ?? {};
    const productCodes = readProductCodes(filters);
    if (!productCodes.length) return this.emptyLineage();

    if (!this.deps?.broker) {
      console.warn('[openfda] broker unavailable, fail-closed (no raw egress)');
      return this.emptyLineage();
    }

    const collector = createDiscoveryCompanyReceiptCollector({
      providerKey: 'openfda',
      producerId: 'openfda.search',
      parentOnDurableReceipt: ctx.onDurableReceipt,
    });
    collector.markExpectedInvocation();
    let establishments: OpenFdaEstablishment[];
    try {
      const res = await this.deps.broker.invoke<OpenFdaSearchInput, OpenFdaSearchOutput>(
        'openfda.search',
        {
          kind: 'registration',
          params: {
            productCodes,
            isoCountry: readIsoCountry(filters),
            importerOnly: readImporterOnly(filters),
            establishmentTypes: readEstablishmentTypes(filters),
            limit: DEFAULT_LIMIT,
            maxRecords: Math.min(
              query.limit ?? OPENFDA_DURABLE_ESTABLISHMENTS_MAX,
              OPENFDA_DURABLE_ESTABLISHMENTS_MAX,
            ),
          },
        },
        { ...ctx, onDurableReceipt: collector.onDurableReceipt, purpose: 'discovery' },
      );
      establishments = res.data.establishments ?? [];
    } catch (err) {
      if (collector.isForwardingFailure(err) || isDiscoveryCompanyLineageInvalid(err)) {
        throw err;
      }
      if (err instanceof BudgetOperationReplayError) throw err;
      if (err instanceof ToolDurableResultProjectionError) collector.markInvocationFailed();

      console.warn(`[openfda] discover failed: ${String(err).slice(0, 150)}`);
      const observation = collector.finish([]);
      return {
        records: [],
        costCents: 0,
        lineage: buildDiscoveryCompanyResultLineage({
          providerKey: 'openfda',
          recordCount: 0,
          observations: [observation],
        }),
      };
    }

    const now = new Date().toISOString();
    const dedup = new Map<string, ProviderCompanyRecord>();
    for (const est of establishments) {
      if (isNonCommercialBuyerName(est.name)) continue;
      const rec = mapEstablishmentToRecord(est, now);
      const key = companyIdentity({
        name: rec.name,
        country: rec.country,
        identifier: rec.identifier,
      }).dedupeKey;
      if (!dedup.has(key)) dedup.set(key, rec);
    }
    const records = [...dedup.values()];
    const observation = collector.finish(records.map((_, index) => index));
    const lineage = buildDiscoveryCompanyResultLineage({
      providerKey: 'openfda',
      recordCount: records.length,
      observations: [observation],
    });
    return {
      records,
      costCents: 0,
      ...(lineage ? { lineage } : {}),
    };
  }

  /**
   * L2 联系人发现（真实租户发现流程消费方）：
   * 仅对已通过 Raw 校验并物化出 `fda.registration_number` 的公司按注册号精准回查，
   * 抽取 `owner_operator.official_correspondent` 并经 `contact-discovery-core` 落联系人层（`source_type='regulatory'`）。
   */
  async discoverContacts(
    company: {
      fdaRegistrationNumber?: string;
      name: string;
      domain?: string;
      country?: string;
    },
    ctx: ExecutionContext,
    _sellerCtx?: ContactDiscoveryContext,
  ): Promise<ContactDiscoveryResult> {
    const regNo = company.fdaRegistrationNumber?.trim();
    if (!regNo || !/^\d{1,32}$/u.test(regNo)) {
      return { contacts: [], costCents: 0 };
    }
    if (!this.deps?.broker) {
      return { contacts: [], costCents: 0 };
    }
    try {
      const res = await this.deps.broker.invoke<OpenFdaSearchInput, OpenFdaSearchOutput>(
        'openfda.search',
        {
          kind: 'registration',
          params: {
            registrationNumber: regNo,
            limit: 5,
            maxRecords: 5,
          },
        },
        { ...ctx, purpose: 'discovery' },
      );
      const matched = (res.data.establishments ?? []).filter(
        (est) => est.registrationNumber?.trim() === regNo,
      );
      if (!matched.length) return { contacts: [], costCents: 0 };

      const observedAt = new Date().toISOString();
      const seen = new Set<string>();
      const contacts: ProviderContactRecord[] = [];
      for (const est of matched) {
        for (const record of extractOpenFdaEstablishmentContacts(est, observedAt)) {
          const dedupe = record.externalId ?? record.fullName.toLowerCase();
          if (seen.has(dedupe)) continue;
          seen.add(dedupe);
          contacts.push(record);
        }
      }
      return { contacts, costCents: 0 };
    } catch (err) {
      if (isExecutionControlError(err) || err instanceof BudgetOperationReplayError) throw err;
      if (err instanceof Error && err.message === 'DOMAIN_ACK_CONSUMER_BINDING_MISSING') throw err;
      console.warn(`[openfda] contact discover failed: ${String(err).slice(0, 120)}`);
      return { contacts: [], costCents: 0 };
    }
  }
}

/**
 * 一条 establishment → ProviderCompanyRecord（联系人单独走联系人层，us_agent 永不读入）。
 * 新增的 8 个扩展属性键受 `TENDER_REGULATORY_EXTENDED_ATTRIBUTES_ENABLED` 开关保护（默认关），
 * 确保在 F1 放开 Raw 白名单前与 main 输出一致，不被清洗层拒收。
 */
export function mapEstablishmentToRecord(
  est: OpenFdaEstablishment,
  now: string,
  opts?: { extendedAttributes?: boolean },
): ProviderCompanyRecord {
  const includeExtended = opts?.extendedAttributes ?? tenderRegulatoryExtendedAttributesEnabled();
  const idValue = est.registrationNumber?.trim() || undefined;
  const fda = prune({
    registration_number: idValue,
    fei_number: est.feiNumber,
    status_code: est.statusCode,
    ...(includeExtended
      ? {
          reg_expiry_date_year: est.regExpiryDateYear,
          k_number: est.kNumber,
          proprietary_name: est.proprietaryNames?.length ? est.proprietaryNames : undefined,
          address_line_1: est.addressLine1,
          address_line_2: est.addressLine2,
          postal_code: est.postalCode,
          company_roles: est.companyRoles?.length ? est.companyRoles : undefined,
          specification_developer: est.isSpecificationDeveloper ? true : undefined,
        }
      : {}),
    city: est.city,
    state_code: est.stateCode,
    establishment_types: est.establishmentTypes.length ? est.establishmentTypes : undefined,
    initial_importer: est.initialImporter,
    product_codes: est.productCodes.length ? est.productCodes : undefined,
    device_facts: est.deviceFacts,
    owner_operator_numbers: est.ownerOperatorNumbers.length ? est.ownerOperatorNumbers : undefined,
    created_date: est.createdDate,
    license: OPENFDA_LICENSE,
    attribution: OPENFDA_ATTRIBUTION,
    disclaimer: FDA_REGISTRATION_DISCLAIMER,
  });
  const idKey = idValue ?? `${est.name}:${est.country ?? ''}`;
  return {
    externalId: `openfda:${idKey}`,
    name: est.name,
    country: est.country,
    industry: est.deviceFacts?.medicalSpecialtyDescription,
    attributes: {
      fda,
      products: est.deviceNames.length ? est.deviceNames : est.productCodes,
    },
    identifier: idValue ? { scheme: FDA_ID_SCHEME, value: idValue } : undefined,
    license: OPENFDA_LICENSE,
    provenance: {
      sourceUrl: idValue ? `${REG_QUERY_BASE}${idValue}` : 'https://open.fda.gov/apis/device/registrationlisting/',
      fetchedAt: now,
      contentHash: createHash('sha256').update(`openfda:${idKey}:${est.name}`).digest('hex'),
      parserVersion: PARSER_VERSION,
    },
  };
}

/**
 * 抽取 openFDA 注册企业的内部官方联络人（`owner_operator.official_correspondent`）。
 * 绝不读取 `us_agent` 或外部机构 `subaccount_company_name`。
 */
export function extractOpenFdaEstablishmentContacts(
  est: OpenFdaEstablishment,
  observedAt?: string,
): ProviderContactRecord[] {
  return buildOpenFdaRegistrationContactRecords(est, { observedAt });
}

// ── filters 读取（多别名容错；csv 或数组）────────────────────────────────
function readProductCodes(filters: Record<string, unknown>): string[] {
  return csvList(filters.product_code ?? filters.product_codes ?? filters._fdaProductCodes ?? filters.fda_product_code)
    .map((c) => c.toUpperCase());
}

function readIsoCountry(filters: Record<string, unknown>): string | undefined {
  const v = filters.iso_country ?? filters.country ?? filters._countryCode;
  if (typeof v === 'string' && /^[A-Za-z]{2}$/.test(v.trim())) return v.trim().toUpperCase();
  return undefined;
}

function readImporterOnly(filters: Record<string, unknown>): boolean {
  const v = filters.importer_only ?? filters.initial_importer;
  return v === true || v === 'true' || v === 'Y' || v === 1;
}

function readEstablishmentTypes(filters: Record<string, unknown>): string[] | undefined {
  const list = csvList(filters.establishment_type ?? filters.establishment_types);
  return list.length ? list : undefined;
}

function csvList(v: unknown): string[] {
  if (v == null) return [];
  if (Array.isArray(v))
    return v
      .filter((x) => x != null)
      .map((x) => String(x).trim())
      .filter(Boolean);
  return String(v)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function prune(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, val]) => val != null));
}
