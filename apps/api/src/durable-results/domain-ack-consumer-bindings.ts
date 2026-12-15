import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { acceptedProjectionSchemasFor } from './durable-result-strategy';
import {
  parseDurableExecutionReceipt,
  type DurableExecutionReceipt,
} from './durable-execution-receipt';
import { ExecutionControlError } from '../execution-budget/execution-control-error';
import {
  DomainAckService,
  PostgresDomainAckRepository,
  validateDomainAckRawIdentity,
  type DomainAckApplyResult,
  type DomainAckRecord,
  type DomainAckTransaction,
} from './domain-ack';

export interface DomainAckProductConsumerBinding {
  readonly producerId: string;
  readonly consumer: string;
  readonly domainAggregateType: string;
  readonly identity: string;
  readonly resultStrategy: DurableExecutionReceipt['resultStrategy'];
  readonly resultSchema: string;
}

export const DOMAIN_ACK_PRODUCT_CONSUMER_BINDINGS = Object.freeze([
  { producerId: 'contact_email.find.hunter', consumer: 'EnrichmentDomainCommitter.commitContact', domainAggregateType: 'ContactEnrichmentExecution', identity: 'execution-contact-and-original-operation', resultStrategy: 'artifact_reference', resultSchema: 'contact-email-find-hunter/v1' },
  { producerId: 'contact_email.find.prospeo', consumer: 'EnrichmentDomainCommitter.commitContact', domainAggregateType: 'ContactEnrichmentExecution', identity: 'execution-contact-and-original-operation', resultStrategy: 'artifact_reference', resultSchema: 'contact-email-find-prospeo/v1' },
  { producerId: 'contact_email.verify.millionverifier', consumer: 'EnrichmentDomainCommitter.commitContact', domainAggregateType: 'ContactEnrichmentExecution', identity: 'execution-contact-and-original-operation', resultStrategy: 'typed_projection', resultSchema: 'contact-email-verify-millionverifier/v1' },
  { producerId: 'contact_email.verify.emailable', consumer: 'EnrichmentDomainCommitter.commitContact', domainAggregateType: 'ContactEnrichmentExecution', identity: 'execution-contact-and-original-operation', resultStrategy: 'typed_projection', resultSchema: 'contact-email-verify-emailable/v1' },
  { producerId: 'contact_email.verify.zerobounce', consumer: 'EnrichmentDomainCommitter.commitContact', domainAggregateType: 'ContactEnrichmentExecution', identity: 'execution-contact-and-original-operation', resultStrategy: 'typed_projection', resultSchema: 'contact-email-verify-zerobounce/v1' },
  { producerId: 'market.candidates.generate', consumer: 'MarketCandidateGenerationService.apply', domainAggregateType: 'MarketCandidateGeneration', identity: 'generation-id-and-terminal-consumption-version', resultStrategy: 'typed_projection', resultSchema: 'market-candidates-generation/v1' },
  { producerId: 'companies_house.search', consumer: 'CompanyRegistryDiscoveryProvider', domainAggregateType: 'CanonicalCompany', identity: 'company-registry-number', resultStrategy: 'typed_projection', resultSchema: 'companies-house-search/v3' },
  { producerId: 'crawl4ai.fetch', consumer: 'WebCrawlKnowledgeSource', domainAggregateType: 'KnowledgeSource', identity: 'source-url-and-content-hash', resultStrategy: 'artifact_reference', resultSchema: 'crawl4ai-fetch/v1' },
  { producerId: 'crawl4ai.render', consumer: 'RenderedPageCapture', domainAggregateType: 'KnowledgeSource', identity: 'source-url-and-render-hash', resultStrategy: 'artifact_reference', resultSchema: 'crawl4ai-render/v1' },
  { producerId: 'gleif.fetch', consumer: 'LegalEntityEnrichment', domainAggregateType: 'CanonicalCompany', identity: 'lei', resultStrategy: 'typed_projection', resultSchema: 'gleif-fetch/v2' },
  { producerId: 'vies.check', consumer: 'VatRegistryEnrichment', domainAggregateType: 'CanonicalCompany', identity: 'eu-vat-id', resultStrategy: 'typed_projection', resultSchema: 'vies-check/v2' },
  { producerId: 'google_patents.search', consumer: 'PatentCacheBrokerScanner', domainAggregateType: 'PatentEvidence', identity: 'publicationNumber', resultStrategy: 'typed_projection', resultSchema: 'google-patents-search/v1' },
  { producerId: 'http.get', consumer: 'GenericHttpArtifactConsumer', domainAggregateType: 'ExternalArtifact', identity: 'url-and-content-hash', resultStrategy: 'artifact_reference', resultSchema: 'http-get/v1' },
  { producerId: 'web_origin.resolve', consumer: 'CompanyWebOriginResolver', domainAggregateType: 'CanonicalCompany', identity: 'domain-and-seed-url', resultStrategy: 'typed_projection', resultSchema: 'web-origin-resolve/v1' },
  { producerId: 'inpi_rne.search', consumer: 'CompanyRegistryDiscoveryProvider', domainAggregateType: 'CanonicalCompany', identity: 'siren-or-siret', resultStrategy: 'typed_projection', resultSchema: 'inpi-rne-search/v2' },
  { producerId: 'mapyourshow.fetch', consumer: 'TradeFairDiscoveryProvider', domainAggregateType: 'CanonicalCompany', identity: 'show-exhibitor-id', resultStrategy: 'typed_projection', resultSchema: 'mapyourshow-fetch/v1' },
  { producerId: 'openfda.search', consumer: 'OpenFdaDiscoveryProvider', domainAggregateType: 'ProductRegistrationEvidence', identity: 'registration-or-k-number', resultStrategy: 'typed_projection', resultSchema: 'openfda-search/v1' },
  // 获客 vNext W4：OpenCorporates 注册库（公司注册号 → CanonicalCompany 的产品侧绑定；
  // 发现 run 内的公司回执走 DISCOVERY_GOVERNED_COMPANY_ACK_BINDINGS 的 RawSourceRecord 分区）。
  { producerId: 'opencorporates.search', consumer: 'CompanyRegistryDiscoveryProvider', domainAggregateType: 'CanonicalCompany', identity: 'company-registry-number', resultStrategy: 'typed_projection', resultSchema: 'opencorporates-search/v1' },
  { producerId: 'osm.overpass', consumer: 'GeoDiscoveryProvider', domainAggregateType: 'LocationEvidence', identity: 'osm-element-id', resultStrategy: 'typed_projection', resultSchema: 'osm-overpass/v1' },
  { producerId: 'samgov.search', consumer: 'SamGovDiscoveryProvider', domainAggregateType: 'FederalContractEvidence', identity: 'uei-or-award-id', resultStrategy: 'typed_projection', resultSchema: 'samgov-search/v1' },
  { producerId: 'sanctions.download', consumer: 'SanctionsScreeningCache', domainAggregateType: 'SanctionsDataset', identity: 'dataset-source-and-published-date', resultStrategy: 'artifact_reference', resultSchema: 'sanctions-download/v1' },
  { producerId: 'searxng.search', consumer: 'SearchDiscoveryProvider', domainAggregateType: 'SearchResultEvidence', identity: 'result-url-and-query-digest', resultStrategy: 'typed_projection', resultSchema: 'searxng-search/v1' },
  // WEB-1：deepseek.search 是模型联网搜索的可选执行器（与 searxng 同形投影：url+title）。
  { producerId: 'deepseek.search', consumer: 'SearchDiscoveryProvider', domainAggregateType: 'SearchResultEvidence', identity: 'result-url-and-query-digest', resultStrategy: 'typed_projection', resultSchema: 'deepseek-search/v1' },
  { producerId: 'serper.search', consumer: 'SearchDiscoveryProvider', domainAggregateType: 'SearchResultEvidence', identity: 'result-url-and-query-digest', resultStrategy: 'typed_projection', resultSchema: 'serper-search/v1' },
  { producerId: 'brave.search', consumer: 'SearchDiscoveryProvider', domainAggregateType: 'SearchResultEvidence', identity: 'result-url-and-query-digest', resultStrategy: 'typed_projection', resultSchema: 'brave-search/v1' },
  { producerId: 'exa.search', consumer: 'SearchDiscoveryProvider', domainAggregateType: 'SearchResultEvidence', identity: 'result-url-and-query-digest', resultStrategy: 'typed_projection', resultSchema: 'exa-search/v1' },
  { producerId: 'google_places.search', consumer: 'SearchDiscoveryProvider', domainAggregateType: 'LocationEvidence', identity: 'google-place-id', resultStrategy: 'typed_projection', resultSchema: 'google-places-search/v1' },
  { producerId: 'google_places.discover', consumer: 'GooglePlacesDiscoveryProvider', domainAggregateType: 'LocationEvidence', identity: 'google-place-id', resultStrategy: 'typed_projection', resultSchema: 'google-places-discover/v1' },
  { producerId: 'social.search', consumer: 'SocialPresenceContactAdapter', domainAggregateType: 'SearchResultEvidence', identity: 'result-url-and-query-digest', resultStrategy: 'typed_projection', resultSchema: 'social-search/v1' },
  { producerId: 'social.search_serper', consumer: 'SocialPresenceContactAdapter', domainAggregateType: 'SearchResultEvidence', identity: 'result-url-and-query-digest', resultStrategy: 'typed_projection', resultSchema: 'social-search-serper/v1' },
  { producerId: 'social.search_exa_people', consumer: 'SocialPresenceContactAdapter', domainAggregateType: 'SearchResultEvidence', identity: 'result-url-and-query-digest', resultStrategy: 'typed_projection', resultSchema: 'social-search-exa-people/v1' },
  { producerId: 'social.fetch', consumer: 'SocialPresenceContactAdapter', domainAggregateType: 'ExternalPageEvidence', identity: 'url-and-content-digest', resultStrategy: 'typed_projection', resultSchema: 'social-fetch/v1' },
  { producerId: 'smtp.rcpt_probe', consumer: 'EmailVerificationProvider', domainAggregateType: 'EmailVerification', identity: 'normalized-email-hash', resultStrategy: 'typed_projection', resultSchema: 'smtp-probe-verdict/v1' },
  { producerId: 'ted.search', consumer: 'TedTenderDiscoveryProvider', domainAggregateType: 'TenderEvidence', identity: 'ted-notice-id', resultStrategy: 'typed_projection', resultSchema: 'ted-search/v1' },
  { producerId: 'tradefair.algolia', consumer: 'TradeFairDiscoveryProvider', domainAggregateType: 'CanonicalCompany', identity: 'event-exhibitor-id', resultStrategy: 'typed_projection', resultSchema: 'tradefair-algolia/v1' },
  { producerId: 'wikidata.entity', consumer: 'WikidataEntityResolver', domainAggregateType: 'CanonicalCompany', identity: 'wikidata-qid', resultStrategy: 'typed_projection', resultSchema: 'wikidata-entity/v1' },
  { producerId: 'wikidata.sparql', consumer: 'WikidataTaxonomyResolver', domainAggregateType: 'TaxonomyEvidence', identity: 'query-digest-and-qid', resultStrategy: 'typed_projection', resultSchema: 'wikidata-sparql/v1' },
  { producerId: 'company_understanding.extract_claims', consumer: 'UnderstandingActivities.extractClaims', domainAggregateType: 'Claim', identity: 'claim-type-and-statement-digest', resultStrategy: 'typed_projection', resultSchema: 'understanding-claims/v1' },
  { producerId: 'company_understanding.extract_offerings', consumer: 'UnderstandingActivities.extractOfferings', domainAggregateType: 'Offering', identity: 'company-and-offering-name', resultStrategy: 'typed_projection', resultSchema: 'understanding-offerings/v1' },
  { producerId: 'seller_document.analyze', consumer: 'SellerDocumentAiAnalyzer.analyze', domainAggregateType: 'SellerDocument', identity: 'document-id-and-parse-revision', resultStrategy: 'typed_projection', resultSchema: 'seller-document-analyze/v1' },
  { producerId: 'company_understanding.extract_profile', consumer: 'UnderstandingActivities.extractAndPersistProfile', domainAggregateType: 'CompanyProfile', identity: 'company-id', resultStrategy: 'typed_projection', resultSchema: 'understanding-profile/v1' },
  { producerId: 'contact.read_image', consumer: 'PublicWebDiscoveryProvider.discoverContacts', domainAggregateType: 'Contact', identity: 'source-page-and-image-digest', resultStrategy: 'typed_projection', resultSchema: 'contact-read-image/v1' },
  { producerId: 'contact.find_decision_makers', consumer: 'DecisionMakerProvider.extract', domainAggregateType: 'Contact', identity: 'source-page-and-person-name', resultStrategy: 'typed_projection', resultSchema: 'contact-decision-makers/v1' },
  { producerId: 'discovery.extract_page_person_contacts', consumer: 'PagePersonContactModelExtractor.extract', domainAggregateType: 'Contact', identity: 'source-page-and-person-name', resultStrategy: 'typed_projection', resultSchema: 'discovery-extract-page-person-contacts/v1' },
  { producerId: 'discovery.extract_company', consumer: 'PublicWebDiscoveryProvider.mineDomain', domainAggregateType: 'CanonicalCompany', identity: 'domain', resultStrategy: 'typed_projection', resultSchema: 'discovery-extract-company/v1' },
  { producerId: 'discovery.classify_trade_role', consumer: 'WebsiteProfileProvider.classify', domainAggregateType: 'CanonicalCompany', identity: 'company-id-and-operation', resultStrategy: 'typed_projection', resultSchema: 'discovery-classify-trade-role/v1' },
  { producerId: 'discovery.extract_list', consumer: 'DirectoryDiscoveryProvider.extractList', domainAggregateType: 'CanonicalCompany', identity: 'directory-source-and-company-name', resultStrategy: 'typed_projection', resultSchema: 'discovery-extract-list/v1' },
  { producerId: 'discovery.extract_directory_members', consumer: 'DirectoryDiscoveryProvider.extractDirectoryMembers', domainAggregateType: 'CanonicalCompany', identity: 'directory-source-and-company-name', resultStrategy: 'typed_projection', resultSchema: 'discovery-extract-directory-members/v1' },
  { producerId: 'discovery.qualify_fit', consumer: 'FitJudge.upsertLeadFit', domainAggregateType: 'Lead', identity: 'workspace-icp-company', resultStrategy: 'typed_projection', resultSchema: 'fit-judgment/v1' },
  { producerId: 'discovery.query_plan', consumer: 'IcpService.generateQueryPlan', domainAggregateType: 'DiscoveryQueryPlan', identity: 'icp-id', resultStrategy: 'typed_projection', resultSchema: 'icp-query-plan/v1' },
  { producerId: 'icp.design', consumer: 'IcpService.generateFromCompany', domainAggregateType: 'IcpDefinition', identity: 'company-id-and-icp-version', resultStrategy: 'typed_projection', resultSchema: 'icp-design/v1' },
  { producerId: 'outreach.first_contact_draft', consumer: 'OutreachDraftService.generate', domainAggregateType: 'LeadOutreachDraft', identity: 'receipt-derived-draft-id-and-version', resultStrategy: 'typed_projection', resultSchema: 'outreach-first-contact-draft/v1' },
  { producerId: 'taxonomy.normalize', consumer: 'TaxonomyResolver', domainAggregateType: 'TermAlias', identity: 'taxonomy-kind-and-normalized-term', resultStrategy: 'typed_projection', resultSchema: 'taxonomy-code/v2' },
  // NAICS 官方原始码精修只在查询计划生成后调用，结果写进本空间这份仍为 DRAFT 的新计划（不写平台 TermAlias）。
  // 仅为与其他任务的登记口径一致而保留：当前租户通路走预算旁路、不产生持久回执，精修不调用 domain ack；
  // 去重由 execution_operation（producer=taxonomy.refine_naics）承担。
  { producerId: 'taxonomy.refine_naics', consumer: 'IcpService.generateQueryPlanForRequest', domainAggregateType: 'DiscoveryQueryPlan', identity: 'query-plan-id', resultStrategy: 'typed_projection', resultSchema: 'taxonomy-code/v1' },
  // M2.1：计划回执的「域」是 gain-saas 的 revision（plan 只能作为 DRAFT revision 存在）；
  // ACK 在回调交付成功后落本侧账本，domainAckKey=jobId、revision=回执摘要。
  { producerId: 'campaign.plan', consumer: 'CampaignPlanningActivities.deliverCampaignPlanRevision', domainAggregateType: 'CampaignRevision', identity: 'job-id-and-result-digest', resultStrategy: 'typed_projection', resultSchema: 'campaign-plan/v1' },
] as const satisfies readonly DomainAckProductConsumerBinding[]);

const DISCOVERY_GOVERNED_COMPANY_ACK_BINDINGS = Object.freeze([
  { producerId: 'tradefair.algolia', consumer: 'TradeFairDiscoveryProvider', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'tradefair-algolia/v1' },
  { producerId: 'discovery.extract_company', consumer: 'PublicWebDiscoveryProvider.mineDomain', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'discovery-extract-company/v1' },
  { producerId: 'discovery.extract_list', consumer: 'DirectoryDiscoveryProvider.extractList', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'discovery-extract-list/v1' },
  { producerId: 'discovery.extract_directory_members', consumer: 'DirectoryDiscoveryProvider.extractDirectoryMembers', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'discovery-extract-directory-members/v1' },
  { producerId: 'directory.parse_cards', consumer: 'DiscoveryActivities.executeQuery', domainAggregateType: 'RawSourceRecord', identity: 'run-query-page-card-digest', resultStrategy: 'typed_projection', resultSchema: 'directory-listing/v1' },
  // 结构化直连源（lineage v3）的回执来自 ToolBroker 持久投影（typed_projection）。
  { producerId: 'wikidata.sparql', consumer: 'WikidataDiscoveryProvider', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'wikidata-sparql/v1' },
  { producerId: 'osm.overpass', consumer: 'OsmDiscoveryProvider', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'osm-overpass/v1' },
  { producerId: 'ted.search', consumer: 'TedDiscoveryProvider', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'ted-search/v1' },
  { producerId: 'openfda.search', consumer: 'OpenFdaDiscoveryProvider', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'openfda-search/v1' },
  { producerId: 'opencorporates.search', consumer: 'OpenCorporatesDiscoveryProvider', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'opencorporates-search/v1' },
  // 获客 vNext W4 第二源：Companies House 公司注册发现（与联系人向 companies_house.search 的
  // 产品侧绑定（CanonicalCompany）并存：发现 run 内的公司回执走本 RawSourceRecord 分区）。
  { producerId: 'companies_house.search', consumer: 'CompaniesHouseRegistryDiscoveryProvider', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'companies-house-search/v3' },
  // A 方案（local_query）：回执由 registry 适配器确定性构造（无物理调用，成本 0）。
  { producerId: 'registry.query', consumer: 'RegistryFrameDiscoveryProvider', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'registry-query/v1' },
  // Batch 1.4-B（local_query）：本地已审渠道库 `source_channel_record` 零出网回执。
  { producerId: 'channel_catalog.query', consumer: 'ChannelCatalogDiscoveryProvider', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'channel-catalog-query/v1' },
  // WEB-1：模型联网搜索的公司回执来自结构确认任务的持久投影（任务 id 即 producer）。
  { producerId: 'discovery.web_search_candidates', consumer: 'ModelWebSearchDiscoveryProvider', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'discovery-web-search-candidates/v1' },
  // Google Places 独立发现源：回执来自 google_places.discover 工具结算（与 public_web 辅助调用 google_places.search 分区隔离）。
  { producerId: 'google_places.discover', consumer: 'GooglePlacesDiscoveryProvider', domainAggregateType: 'RawSourceRecord', identity: 'run-provider-operation-result-digest', resultStrategy: 'typed_projection', resultSchema: 'google-places-discover/v1' },
] as const satisfies readonly DomainAckProductConsumerBinding[]);

function getDiscoveryGovernedCompanyAckBinding(
  producerId: string,
): DomainAckProductConsumerBinding {
  const binding = DISCOVERY_GOVERNED_COMPANY_ACK_BINDINGS.find(
    (entry) => entry.producerId === producerId,
  );
  if (!binding) {
    throw new ExecutionControlError('DOMAIN_ACK_CONSUMER_BINDING_MISSING');
  }
  return binding;
}

function isDiscoveryGovernedCompanyProducer(producerId: string): boolean {
  return DISCOVERY_GOVERNED_COMPANY_ACK_BINDINGS.some(
    (entry) => entry.producerId === producerId,
  );
}

export function getDomainAckProductConsumerBinding(
  producerId: string,
): DomainAckProductConsumerBinding {
  const binding = DOMAIN_ACK_PRODUCT_CONSUMER_BINDINGS.find(
    (entry) => entry.producerId === producerId,
  );
  if (!binding) throw new ExecutionControlError('DOMAIN_ACK_CONSUMER_BINDING_MISSING');
  return binding;
}

export function domainAggregateIdForReceipt(
  receipt: DurableExecutionReceipt,
  producerId: string,
): string {
  const bytes = createHash('sha256')
    .update(`${producerId}\0${receipt.operationId}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type DomainAckConsumerApplyResult<TValue> =
  | DomainAckApplyResult<TValue>
  | Readonly<{ status: 'UNRECEIPTED'; value: TValue }>;

export type DomainAckBatchItemState = Readonly<{
  producerId: string;
  status: 'APPLIED' | 'REPLAYED' | 'UNRECEIPTED';
}>;

export type DomainAckConsumerBatchResult<TValue> = Readonly<{
  status: 'APPLIED' | 'REPLAYED' | 'UNRECEIPTED';
  acknowledgements: readonly DomainAckBatchItemState[];
  value: TValue;
}>;

export type DomainAckMaterializationFact = Readonly<{
  producerId: string;
  operationId: string;
  status: 'APPLIED' | 'REPLAYED';
  ack: DomainAckRecord;
}>;

type PartitionedAcknowledgement = Readonly<{
  producerId: string;
  receipt: DurableExecutionReceipt;
  domainAckKey: string;
  domainRevision: string;
}>;

const PARTITION_INPUT_KEYS = Object.freeze([
  'transaction', 'companyAcknowledgements', 'auxiliaryAcknowledgements',
  'apply', 'readback',
] as const);
const ACKNOWLEDGEMENT_KEYS = Object.freeze([
  'producerId', 'receipt', 'domainAckKey', 'domainRevision',
] as const);

function invalidPartitionedInput(): never {
  throw new ExecutionControlError('DOMAIN_ACK_PARTITIONED_INPUT_INVALID');
}

function dataRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) {
      invalidPartitionedInput();
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) invalidPartitionedInput();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const ownKeys = Reflect.ownKeys(value);
    if (
      ownKeys.length !== keys.length ||
      ownKeys.some((key) => typeof key !== 'string' || !keys.includes(key)) ||
      keys.some((key) => {
        const descriptor = descriptors[key];
        return descriptor?.enumerable !== true || !Object.hasOwn(descriptor, 'value');
      })
    ) invalidPartitionedInput();
    return value as Record<string, unknown>;
  } catch (error) {
    if (
      error instanceof ExecutionControlError &&
      error.code === 'DOMAIN_ACK_PARTITIONED_INPUT_INVALID'
    ) throw error;
    return invalidPartitionedInput();
  }
}

function recordValue(record: Record<string, unknown>, key: string): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

function denseArray(value: unknown, maximum: number): readonly unknown[] {
  try {
    if (!Array.isArray(value) || types.isProxy(value)) invalidPartitionedInput();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const length = Object.getOwnPropertyDescriptor(value, 'length')?.value;
    if (!Number.isSafeInteger(length) || length < 0 || length > maximum) {
      invalidPartitionedInput();
    }
    const keys = Reflect.ownKeys(value);
    if (keys.length !== length + 1) invalidPartitionedInput();
    return Object.freeze(Array.from({ length }, (_, index) => {
      const descriptor = descriptors[String(index)];
      if (descriptor?.enumerable !== true || !Object.hasOwn(descriptor, 'value')) {
        invalidPartitionedInput();
      }
      return descriptor.value;
    }));
  } catch (error) {
    if (
      error instanceof ExecutionControlError &&
      error.code === 'DOMAIN_ACK_PARTITIONED_INPUT_INVALID'
    ) throw error;
    return invalidPartitionedInput();
  }
}

function acknowledgementSnapshot(
  value: unknown,
  bindingFor: (producerId: string) => DomainAckProductConsumerBinding,
): PartitionedAcknowledgement {
  const record = dataRecord(value, ACKNOWLEDGEMENT_KEYS);
  const producerId = recordValue(record, 'producerId');
  const domainAckKey = recordValue(record, 'domainAckKey');
  const domainRevision = recordValue(record, 'domainRevision');
  if (
    typeof producerId !== 'string' || producerId.length < 1 || producerId.length > 128 ||
    typeof domainAckKey !== 'string' || typeof domainRevision !== 'string'
  ) invalidPartitionedInput();
  const validDomainAckKey = validateDomainAckRawIdentity(domainAckKey);
  const validDomainRevision = validateDomainAckRawIdentity(domainRevision);
  const receipt = parseDurableExecutionReceipt(recordValue(record, 'receipt'));
  const binding = bindingFor(producerId);
  assertReceiptBinding(binding, receipt);
  return Object.freeze({
    producerId,
    receipt,
    domainAckKey: validDomainAckKey,
    domainRevision: validDomainRevision,
  });
}

function partitionSnapshot(
  value: unknown,
  bindingFor: (producerId: string) => DomainAckProductConsumerBinding,
): readonly PartitionedAcknowledgement[] {
  return Object.freeze(
    denseArray(value, 640).map((item) => acknowledgementSnapshot(item, bindingFor)),
  );
}

function assertReceiptBinding(
  binding: DomainAckProductConsumerBinding,
  receipt: DurableExecutionReceipt,
): void {
  if (
    receipt.resultStrategy !== binding.resultStrategy ||
    !acceptedProjectionSchemasFor(binding.resultSchema).includes(receipt.resultSchema)
  ) {
    throw new ExecutionControlError('DOMAIN_ACK_RECEIPT_BINDING_MISMATCH');
  }
}

async function applyDomainAckConsumerTransactionWithBinding<
  TTransaction,
  TValue,
>(input: {
  readonly service?: DomainAckService<TTransaction>;
  readonly transaction?: TTransaction;
  readonly producerId: string;
  readonly receipt?: DurableExecutionReceipt;
  readonly domainAckKey: string;
  readonly domainRevision: string;
  readonly apply: (transaction: TTransaction) => Promise<TValue>;
}, binding: DomainAckProductConsumerBinding): Promise<DomainAckConsumerApplyResult<TValue>> {
  if (!input.receipt) {
    if (!input.transaction) throw new ExecutionControlError('DOMAIN_ACK_TRANSACTION_REQUIRED');
    return Object.freeze({
      status: 'UNRECEIPTED' as const,
      value: await input.apply(input.transaction),
    });
  }
  assertReceiptBinding(binding, input.receipt);
  const service = input.service ?? (input.transaction
    ? new DomainAckService(
        new PostgresDomainAckRepository(
          input.transaction as unknown as DomainAckTransaction,
        ),
      ) as unknown as DomainAckService<TTransaction>
    : undefined);
  if (!service) throw new ExecutionControlError('DOMAIN_ACK_TRANSACTION_REQUIRED');
  return service.applyWithAck({
    receipt: input.receipt,
    consumer: binding.consumer,
    domainAggregateType: binding.domainAggregateType,
    domainAckKey: input.domainAckKey,
    domainRevision: input.domainRevision,
  }, input.apply);
}

export async function applyDomainAckConsumerTransaction<
  TTransaction,
  TValue,
>(input: {
  readonly service?: DomainAckService<TTransaction>;
  readonly transaction?: TTransaction;
  readonly producerId: string;
  readonly receipt?: DurableExecutionReceipt;
  readonly domainAckKey: string;
  readonly domainRevision: string;
  readonly apply: (transaction: TTransaction) => Promise<TValue>;
}): Promise<DomainAckConsumerApplyResult<TValue>> {
  return applyDomainAckConsumerTransactionWithBinding(
    input,
    getDomainAckProductConsumerBinding(input.producerId),
  );
}

export async function applyDomainAckConsumerTransactions<
  TTransaction extends DomainAckTransaction,
  TValue,
>(input: {
  readonly transaction: TTransaction;
  readonly acknowledgements: readonly Readonly<{
    producerId: string;
    receipt?: DurableExecutionReceipt;
    domainAckKey: string;
    domainRevision: string;
  }>[];
  readonly apply: (transaction: TTransaction) => Promise<TValue>;
  readonly readback: (transaction: TTransaction) => Promise<TValue>;
  /**
   * What a batch that mixes already-applied and fresh receipts (a partial retry)
   * does. 'reject' (default) keeps the fail-closed invariant; 'apply' runs the
   * single apply callback once. Only opt in when the caller's apply is idempotent
   * (the contact stage persists via upsert/merge by identity).
   */
  readonly onMixed?: 'reject' | 'apply';
}): Promise<DomainAckConsumerBatchResult<TValue>> {
  for (const acknowledgement of input.acknowledgements) {
    const binding = getDomainAckProductConsumerBinding(
      acknowledgement.producerId,
    );
    if (acknowledgement.receipt) {
      assertReceiptBinding(binding, acknowledgement.receipt);
    }
  }
  const receipted = input.acknowledgements.filter(
    (item): item is typeof item & { receipt: DurableExecutionReceipt } =>
      item.receipt !== undefined,
  );
  if (
    receipted.length > 0 &&
    receipted.length !== input.acknowledgements.length
  ) {
    throw new ExecutionControlError('DOMAIN_ACK_MIXED_RECEIPT_BATCH');
  }
  if (!receipted.length) {
    return Object.freeze({
      status: 'UNRECEIPTED' as const,
      acknowledgements: Object.freeze(
        input.acknowledgements.map((item) => Object.freeze({
          producerId: item.producerId,
          status: 'UNRECEIPTED' as const,
        })),
      ),
      value: await input.apply(input.transaction),
    });
  }
  const states: DomainAckBatchItemState[] = [];
  for (const acknowledgement of receipted) {
    const result = await applyDomainAckConsumerTransaction({
      transaction: input.transaction,
      ...acknowledgement,
      apply: async () => {
        return undefined;
      },
    });
    states.push(Object.freeze({
      producerId: acknowledgement.producerId,
      status: result.status,
    }));
  }
  const statuses = new Set(states.map((state) => state.status));
  if (statuses.size !== 1 && input.onMixed !== 'apply') {
    throw new ExecutionControlError('DOMAIN_ACK_MIXED_REPLAY_STATE');
  }
  const status = statuses.has('APPLIED') ? 'APPLIED' : 'REPLAYED';
  const value = status === 'APPLIED'
    ? await input.apply(input.transaction)
    : await input.readback(input.transaction);
  return Object.freeze({
    status,
    acknowledgements: Object.freeze(states),
    value,
  });
}

export async function applyPartitionedDomainAckConsumerTransactions<
  TTransaction extends DomainAckTransaction,
  TValue,
>(value: unknown): Promise<Readonly<{
  status: 'APPLIED' | 'REPLAYED';
  companyFacts: readonly DomainAckMaterializationFact[];
  auxiliaryFacts: readonly DomainAckMaterializationFact[];
  value: TValue;
}>> {
  const input = dataRecord(value, PARTITION_INPUT_KEYS);
  const transaction = recordValue(input, 'transaction') as TTransaction;
  const apply = recordValue(input, 'apply');
  const readback = recordValue(input, 'readback');
  if (
    !transaction || typeof transaction !== 'object' ||
    typeof apply !== 'function' || typeof readback !== 'function'
  ) invalidPartitionedInput();
  const company = partitionSnapshot(
    recordValue(input, 'companyAcknowledgements'),
    getDiscoveryGovernedCompanyAckBinding,
  );
  const auxiliary = partitionSnapshot(
    recordValue(input, 'auxiliaryAcknowledgements'),
    getDomainAckProductConsumerBinding,
  );
  if (auxiliary.some(({ producerId }) => isDiscoveryGovernedCompanyProducer(producerId))) {
    invalidPartitionedInput();
  }
  const tagged = [
    ...company.map((acknowledgement) => Object.freeze({
      partition: 'company' as const, acknowledgement,
    })),
    ...auxiliary.map((acknowledgement) => Object.freeze({
      partition: 'auxiliary' as const, acknowledgement,
    })),
  ].sort((left, right) =>
    left.acknowledgement.receipt.operationId.localeCompare(
      right.acknowledgement.receipt.operationId,
    ));
  const operationIds = tagged.map((item) => item.acknowledgement.receipt.operationId);
  if (new Set(operationIds).size !== operationIds.length) invalidPartitionedInput();
  const firstReceipt = tagged[0]?.acknowledgement.receipt;
  if (firstReceipt && tagged.some(({ acknowledgement }) =>
    acknowledgement.receipt.scopeKey !== firstReceipt.scopeKey ||
    acknowledgement.receipt.authorityId !== firstReceipt.authorityId ||
    acknowledgement.receipt.accountId !== firstReceipt.accountId)) {
    invalidPartitionedInput();
  }

  const companyFacts: DomainAckMaterializationFact[] = [];
  const auxiliaryFacts: DomainAckMaterializationFact[] = [];
  for (const item of tagged) {
    const binding = item.partition === 'company'
      ? getDiscoveryGovernedCompanyAckBinding(item.acknowledgement.producerId)
      : getDomainAckProductConsumerBinding(item.acknowledgement.producerId);
    const result = await applyDomainAckConsumerTransactionWithBinding({
      transaction,
      ...item.acknowledgement,
      apply: async () => undefined,
    }, binding);
    if (result.status === 'UNRECEIPTED') invalidPartitionedInput();
    const fact = Object.freeze({
      producerId: item.acknowledgement.producerId,
      operationId: item.acknowledgement.receipt.operationId,
      status: result.status,
      ack: result.ack,
    });
    (item.partition === 'company' ? companyFacts : auxiliaryFacts).push(fact);
  }
  const frozenCompany = Object.freeze(companyFacts);
  const frozenAuxiliary = Object.freeze(auxiliaryFacts);
  const companyStatuses = new Set(frozenCompany.map((fact) => fact.status));
  if (companyStatuses.size > 1) {
    throw new ExecutionControlError('DOMAIN_ACK_MIXED_REPLAY_STATE');
  }
  const status = frozenCompany[0]?.status ?? (
    frozenAuxiliary.length > 0 &&
    frozenAuxiliary.every((fact) => fact.status === 'REPLAYED')
      ? 'REPLAYED'
      : 'APPLIED'
  );
  const callback = status === 'APPLIED' ? apply : readback;
  const resultValue = await (callback as (
    tx: TTransaction,
    companyFacts: readonly DomainAckMaterializationFact[],
    auxiliaryFacts: readonly DomainAckMaterializationFact[],
  ) => Promise<TValue>)(transaction, frozenCompany, frozenAuxiliary);
  return Object.freeze({
    status,
    companyFacts: frozenCompany,
    auxiliaryFacts: frozenAuxiliary,
    value: resultValue,
  });
}
