import type { ChannelManifestDocument } from '@global/contracts';
import { manifestSha256, parseChannelManifest } from '../connector/channel-manifest';

export interface DeclarativeRegistryBulkEntry {
  readonly id: string;
  readonly country: string;
  readonly region: string;
  readonly scheme: string;
  readonly label: string;
  readonly manifest: ChannelManifestDocument;
  readonly manifestSha256: string;
}

function defineBulkEntry(
  meta: { id: string; country: string; region: string; scheme: string; label: string },
  rawManifest: ChannelManifestDocument,
): DeclarativeRegistryBulkEntry {
  const manifest = parseChannelManifest(rawManifest);
  return Object.freeze({
    ...meta,
    manifest,
    manifestSha256: manifestSha256(manifest),
  });
}

/**
 * 欧亚及全球主流政府开放工商库 + 行业协会批量快照声明式 `bulk_dump_stream` 清单目录。
 * 全部通过 `channel-manifest/v1` 校验，强制 `personalData: false` 并以 `skipFilters` 剔除自然人个体户。
 */
export const REGISTRY_BULK_MANIFESTS: readonly DeclarativeRegistryBulkEntry[] = Object.freeze([
  defineBulkEntry(
    {
      id: 'gb_companies_house',
      country: 'GB',
      region: 'Europe',
      scheme: 'gb_crn',
      label: 'UK Companies House BasicCompanyData CSV Bulk Dump',
    },
    {
      driver: 'bulk_dump_stream',
      meta: {
        name: 'UK Companies House BasicCompanyData',
        version: 1,
        category: 'directory',
        docsUrl: 'https://download.companieshouse.gov.uk/en_output.html',
        description: 'Official UK corporate registry open CSV snapshot (OGL-UK-3.0); excludes CareOf/street PII.',
      },
      transport: {
        baseUrl: 'https://download.companieshouse.gov.uk',
        responseType: 'bulk_stream',
        allowedHosts: ['download.companieshouse.gov.uk'],
      },
      bulkDump: {
        format: 'csv',
        compression: 'none',
        delimiter: ',',
        scheme: 'gb_crn',
        frameKey: 'gb_companies_house',
        defaultCountry: 'GB',
        naceVersion: 'UK-SIC-2007',
        sourceKind: 'public_registry',
        checkpointIntervalRows: 2000,
        maxMemoryRows: 500,
        piiPolicy: 'strip_and_audit',
        fields: {
          regNumber: 'CompanyNumber',
          name: 'CompanyName',
          status: 'CompanyStatus',
          legalForm: 'CompanyCategory',
          city: 'RegAddress.PostTown',
          region: 'RegAddress.County',
          postalCode: 'RegAddress.PostCode',
          nace: 'SICCode.SicText_1',
          attributes: { ukSic: 'SICCode.SicText_1' },
        },
        statusMap: {
          active: 'active',
          'active - proposal to strike off': 'active',
          dissolved: 'dissolved',
          liquidation: 'liquidation',
          receivership: 'liquidation',
          administration: 'liquidation',
          'converted / closed': 'unknown',
        },
        legalFormMap: {
          'private limited company': 'ltd',
          'public limited company': 'plc',
          'limited liability partnership': 'llp',
          'limited partnership': 'lp',
        },
      },
      governance: {
        license: 'OGL-UK-3.0',
        tosUrl: 'https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/',
        robotsPolicy: 'B',
        personalData: false,
        allowedPurpose: ['discovery', 'enrichment'],
      },
    },
  ),

  defineBulkEntry(
    {
      id: 'fr_sirene',
      country: 'FR',
      region: 'Europe',
      scheme: 'fr_siren',
      label: 'France INSEE SIRENE StockUniteLegale CSV Bulk Dump',
    },
    {
      driver: 'bulk_dump_stream',
      meta: {
        name: 'France INSEE SIRENE Open Registry',
        version: 1,
        category: 'directory',
        docsUrl: 'https://www.data.gouv.fr/fr/datasets/base-sirene-des-entreprises-et-de-leurs-etablissements-siren-siret/',
        description: 'Official French INSEE SIRENE corporate register (Etalab-2.0); skips natural-person sole proprietors (1000).',
      },
      transport: {
        baseUrl: 'https://files.data.gouv.fr',
        responseType: 'bulk_stream',
        allowedHosts: ['files.data.gouv.fr'],
      },
      bulkDump: {
        format: 'csv',
        compression: 'none',
        delimiter: ';',
        scheme: 'fr_siren',
        frameKey: 'fr_sirene',
        defaultCountry: 'FR',
        naceVersion: 'NAF-rev2',
        sourceKind: 'public_registry',
        checkpointIntervalRows: 2000,
        maxMemoryRows: 500,
        piiPolicy: 'strip_and_audit',
        skipFilters: [
          { field: 'categorieJuridiqueUniteLegale', equals: ['1000'] },
        ],
        fields: {
          regNumber: 'siren',
          name: 'denominationUniteLegale',
          status: 'etatAdministratifUniteLegale',
          legalForm: 'categorieJuridiqueUniteLegale',
          city: 'libelleCommuneEtablissement',
          postalCode: 'codePostalEtablissement',
          nace: 'activitePrincipaleUniteLegale',
          attributes: {
            categorieJuridique: 'categorieJuridiqueUniteLegale',
            diffusionCommerciale: 'diffusionCommerciale',
          },
        },
        statusMap: { a: 'active', c: 'dissolved', f: 'dissolved' },
        legalFormMap: { '5710': 'sas', '5499': 'sarl', '5599': 'sa' },
      },
      governance: {
        license: 'Etalab-2.0',
        tosUrl: 'https://www.etalab.gouv.fr/licence-ouverte-open-licence/',
        robotsPolicy: 'B',
        personalData: false,
        allowedPurpose: ['discovery', 'enrichment'],
      },
    },
  ),

  defineBulkEntry(
    {
      id: 'au_abr_abn',
      country: 'AU',
      region: 'Oceania',
      scheme: 'au_abn',
      label: 'Australia ABR ABN Bulk Extract CSV',
    },
    {
      driver: 'bulk_dump_stream',
      meta: {
        name: 'Australia ABR ABN Bulk Extract (CSV)',
        version: 1,
        category: 'directory',
        docsUrl: 'https://data.gov.au/data/dataset/abn-bulk-extract',
        description: 'Official Australian Business Register CSV extract (CC-BY-3.0-AU); skips IND sole traders and family trusts.',
      },
      transport: {
        baseUrl: 'https://data.gov.au',
        responseType: 'bulk_stream',
        allowedHosts: ['data.gov.au'],
      },
      bulkDump: {
        format: 'csv',
        compression: 'none',
        delimiter: ',',
        scheme: 'au_abn',
        frameKey: 'au_abr_abn',
        defaultCountry: 'AU',
        naceVersion: 'AU-ABN-KW',
        sourceKind: 'public_registry',
        checkpointIntervalRows: 2000,
        maxMemoryRows: 500,
        piiPolicy: 'strip_and_audit',
        skipFilters: [
          { field: 'EntityType', equals: ['IND', 'FPT', 'SMF', 'DIT'] },
        ],
        fields: {
          regNumber: 'Abn',
          name: 'LegalName',
          status: 'Status',
          legalForm: 'EntityType',
          region: 'State',
          postalCode: 'Postcode',
          nace: 'NaceCode',
          attributes: {
            entityType: 'EntityType',
            gstStatus: 'GstStatus',
            acn: 'Acn',
          },
        },
        statusMap: { act: 'active', can: 'dissolved' },
        legalFormMap: { prv: 'pty_ltd', pub: 'ltd', cop: 'coop', oie: 'inc', lpt: 'lp' },
      },
      governance: {
        license: 'CC-BY-3.0-AU',
        tosUrl: 'https://creativecommons.org/licenses/by/3.0/au/',
        robotsPolicy: 'B',
        personalData: false,
        allowedPurpose: ['discovery', 'enrichment'],
      },
    },
  ),

  defineBulkEntry(
    {
      id: 'au_abr_abn_xml',
      country: 'AU',
      region: 'Oceania',
      scheme: 'au_abn',
      label: 'Australia ABR ABN Bulk Extract Native XML',
    },
    {
      driver: 'bulk_dump_stream',
      meta: {
        name: 'Australia ABR ABN Bulk Extract (XML)',
        version: 1,
        category: 'directory',
        docsUrl: 'https://data.gov.au/data/dataset/abn-bulk-extract',
        description: 'Official ABR native XML bulk stream; skips IND natural-person sole traders.',
      },
      transport: {
        baseUrl: 'https://data.gov.au',
        responseType: 'bulk_stream',
        allowedHosts: ['data.gov.au'],
      },
      bulkDump: {
        format: 'xml',
        compression: 'none',
        xmlRecordTag: 'ABR',
        scheme: 'au_abn',
        frameKey: 'au_abr_abn',
        defaultCountry: 'AU',
        sourceKind: 'public_registry',
        checkpointIntervalRows: 1000,
        maxMemoryRows: 500,
        piiPolicy: 'strip_and_audit',
        skipFilters: [
          { field: 'EntityTypeInd', equals: ['IND', 'FPT', 'SMF'] },
        ],
        fields: {
          regNumber: 'ABN',
          name: 'NonIndividualNameText',
          status: 'ABNStatus',
          legalForm: 'EntityTypeInd',
          region: 'State',
          postalCode: 'Postcode',
        },
        statusMap: { act: 'active', can: 'dissolved' },
        legalFormMap: { prv: 'pty_ltd', pub: 'ltd' },
      },
      governance: {
        license: 'CC-BY-3.0-AU',
        tosUrl: 'https://creativecommons.org/licenses/by/3.0/au/',
        robotsPolicy: 'B',
        personalData: false,
        allowedPurpose: ['discovery', 'enrichment'],
      },
    },
  ),

  defineBulkEntry(
    {
      id: 'br_rfb_cnpj',
      country: 'BR',
      region: 'South America',
      scheme: 'br_cnpj',
      label: 'Brazil Receita Federal CNPJ Open Data CSV',
    },
    {
      driver: 'bulk_dump_stream',
      meta: {
        name: 'Brazil RFB CNPJ Open Data',
        version: 1,
        category: 'directory',
        docsUrl: 'https://dados.gov.br/dados/conjuntos-dados/cadastro-nacional-da-pessoa-juridica---cnpj',
        description: 'Official Brazilian CNPJ corporate open dataset (CC-BY-ND-3.0); skips MEI & 2135 individual entrepreneurs.',
      },
      transport: {
        baseUrl: 'https://dados.gov.br',
        responseType: 'bulk_stream',
        allowedHosts: ['dados.gov.br'],
      },
      bulkDump: {
        format: 'csv',
        compression: 'none',
        delimiter: ',',
        scheme: 'br_cnpj',
        frameKey: 'br_rfb_cnpj',
        defaultCountry: 'BR',
        naceVersion: 'BR-CNAE-2.0',
        sourceKind: 'public_registry',
        checkpointIntervalRows: 2000,
        maxMemoryRows: 500,
        piiPolicy: 'strip_and_audit',
        skipFilters: [
          { field: 'NaturezaJuridica', equals: ['2135'] },
        ],
        fields: {
          regNumber: 'Cnpj',
          name: 'RazaoSocial',
          status: 'SituacaoCadastral',
          legalForm: 'NaturezaJuridica',
          city: 'Municipio',
          region: 'Uf',
          postalCode: 'Cep',
          nace: 'CnaePrincipal',
          attributes: {
            cnae: 'CnaePrincipal',
            porte: 'Porte',
            tradeName: 'NomeFantasia',
          },
        },
        statusMap: { '02': 'active', '03': 'unknown', '04': 'unknown', '08': 'dissolved', '01': 'dissolved' },
        legalFormMap: { '2046': 'sa', '2054': 'sa', '2062': 'ltda', '2143': 'coop', '2305': 'eireli' },
      },
      governance: {
        license: 'CC-BY-ND-3.0',
        tosUrl: 'https://creativecommons.org/licenses/by-nd/3.0/deed.pt_BR',
        robotsPolicy: 'B',
        personalData: false,
        allowedPurpose: ['discovery', 'enrichment'],
      },
    },
  ),

  defineBulkEntry(
    {
      id: 'gleif_leis',
      country: 'GLOBAL',
      region: 'Global',
      scheme: 'lei',
      label: 'GLEIF LEI Golden Copy JSON / JSONL Stream',
    },
    {
      driver: 'bulk_dump_stream',
      meta: {
        name: 'GLEIF LEI Golden Copy',
        version: 1,
        category: 'directory',
        docsUrl: 'https://www.gleif.org/en/lei-data/gleif-golden-copy/download-the-golden-copy',
        description: 'Global Legal Entity Identifier Foundation open dataset (CC0-1.0) for cross-border corporate alignment.',
      },
      transport: {
        baseUrl: 'https://goldencopy.gleif.org',
        responseType: 'bulk_stream',
        allowedHosts: ['goldencopy.gleif.org', 'api.gleif.org'],
      },
      bulkDump: {
        format: 'jsonl',
        compression: 'none',
        jsonRecordsPath: 'data',
        scheme: 'lei',
        frameKey: 'gleif_leis',
        sourceKind: 'public_registry',
        checkpointIntervalRows: 2000,
        maxMemoryRows: 500,
        piiPolicy: 'strip_and_audit',
        fields: {
          regNumber: 'attributes.lei',
          lei: 'attributes.lei',
          name: 'attributes.entity.legalName.name',
          country: 'attributes.entity.legalAddress.country',
          status: 'attributes.entity.status',
          legalForm: 'attributes.entity.legalForm.id',
          city: 'attributes.entity.legalAddress.city',
          postalCode: 'attributes.entity.legalAddress.postalCode',
        },
        statusMap: { active: 'active', inactive: 'dissolved', merged: 'unknown', retired: 'dissolved' },
      },
      governance: {
        license: 'CC0-1.0',
        tosUrl: 'https://www.gleif.org/en/about-lei/terms-of-use',
        robotsPolicy: 'B',
        personalData: false,
        allowedPurpose: ['discovery', 'enrichment'],
      },
    },
  ),

  defineBulkEntry(
    {
      id: 'jp_nta_corporate',
      country: 'JP',
      region: 'Asia',
      scheme: 'jp_cn',
      label: 'Japan NTA Corporate Number (国税庁 法人番号) Open CSV Bulk Dump',
    },
    {
      driver: 'bulk_dump_stream',
      meta: {
        name: 'Japan NTA Corporate Number Registry',
        version: 1,
        category: 'directory',
        docsUrl: 'https://www.houjin-bangou.nta.go.jp/download/',
        description: 'Official National Tax Agency Japan Corporate Number open CSV bulk download; corporate entities only.',
      },
      transport: {
        baseUrl: 'https://www.houjin-bangou.nta.go.jp',
        responseType: 'bulk_stream',
        allowedHosts: ['www.houjin-bangou.nta.go.jp'],
      },
      bulkDump: {
        format: 'csv',
        compression: 'none',
        delimiter: ',',
        scheme: 'jp_cn',
        frameKey: 'jp_nta_corporate',
        defaultCountry: 'JP',
        sourceKind: 'public_registry',
        checkpointIntervalRows: 2000,
        maxMemoryRows: 500,
        piiPolicy: 'strip_and_audit',
        skipFilters: [
          // 101=国の機関, 201=地方公共団体（跳过政府机关，保留 301 株式会社 / 302 有限会社 / 305 合同会社等企业法人）
          { field: 'kind', equals: ['101', '201'] },
        ],
        fields: {
          regNumber: 'corporateNumber',
          name: 'name',
          status: 'status',
          legalForm: 'kind',
          region: 'prefectureName',
          city: 'cityName',
          postalCode: 'postCode',
          attributes: {
            englishName: 'enName',
            corporateKind: 'kind',
          },
        },
        statusMap: { active: 'active', '01': 'active', closed: 'dissolved', '21': 'dissolved' },
        legalFormMap: {
          '301': 'kk',
          '302': 'yk',
          '303': 'gomei',
          '304': 'goshi',
          '305': 'gk',
          '401': 'foreign_corp',
        },
      },
      governance: {
        license: 'Public-Data-License-1.0',
        tosUrl: 'https://www.houjin-bangou.nta.go.jp/riyo-kiyaku/',
        robotsPolicy: 'B',
        personalData: false,
        allowedPurpose: ['discovery', 'enrichment'],
      },
    },
  ),

  defineBulkEntry(
    {
      id: 'us_sam',
      country: 'US',
      region: 'North America',
      scheme: 'us_uei',
      label: 'US SAM.gov Federal Entity Registry JSON / JSONL Stream',
    },
    {
      driver: 'bulk_dump_stream',
      meta: {
        name: 'US SAM.gov Entity Registry',
        version: 1,
        category: 'tender',
        docsUrl: 'https://sam.gov/content/entity-registration',
        description: 'Official US GSA SAM.gov registered federal supplier dataset (public domain).',
      },
      transport: {
        baseUrl: 'https://api.sam.gov',
        responseType: 'bulk_stream',
        allowedHosts: ['api.sam.gov'],
      },
      bulkDump: {
        format: 'jsonl',
        compression: 'none',
        jsonRecordsPath: 'entityData',
        scheme: 'us_uei',
        frameKey: 'us_sam',
        defaultCountry: 'US',
        sourceKind: 'public_registry',
        checkpointIntervalRows: 2000,
        maxMemoryRows: 500,
        piiPolicy: 'strip_and_audit',
        fields: {
          regNumber: 'entityRegistration.ueiSAM',
          name: 'entityRegistration.legalBusinessName',
          status: 'entityRegistration.registrationStatus',
          legalForm: 'entityRegistration.entityStructureDesc',
          city: 'entityRegistration.physicalAddress.city',
          region: 'entityRegistration.physicalAddress.stateOrProvinceCode',
          postalCode: 'entityRegistration.physicalAddress.zipCode',
        },
        statusMap: { active: 'active', inactive: 'dissolved', submitted: 'unknown' },
        legalFormMap: { llc: 'llc', corporation: 'inc', partnership: 'partnership' },
      },
      governance: {
        license: 'public-domain',
        tosUrl: 'https://open.gsa.gov/terms-and-conditions',
        robotsPolicy: 'B',
        personalData: false,
        allowedPurpose: ['discovery', 'enrichment'],
      },
    },
  ),

  defineBulkEntry(
    {
      id: 'association_directory_bulk_jsonl',
      country: 'GLOBAL',
      region: 'Global',
      scheme: 'assoc_member',
      label: '8-Country Solar & Industry Association Directory JSONL Snapshot Loader',
    },
    {
      driver: 'bulk_dump_stream',
      meta: {
        name: '8-Country Association Directory Bulk Snapshot',
        version: 1,
        category: 'association',
        docsUrl: 'https://www.solarpowereurope.org/membership/meet-our-members',
        description: 'Streaming zero-PII JSONL loader for pre-fetched 8-country association member directory exports.',
      },
      transport: {
        baseUrl: 'https://www.solarpowereurope.org',
        responseType: 'bulk_stream',
        allowedHosts: ['www.solarpowereurope.org'],
      },
      bulkDump: {
        format: 'jsonl',
        compression: 'none',
        scheme: 'assoc_member',
        sourceKind: 'public_directory',
        checkpointIntervalRows: 500,
        maxMemoryRows: 500,
        piiPolicy: 'strip_and_audit',
        fields: {
          regNumber: 'memberId',
          name: 'name',
          website: 'website',
          country: 'country',
          city: 'city',
          industry: 'industry',
          products: 'products',
          keywords: 'keywords',
          roleEmail: 'email',
          phone: 'phone',
          attributes: {
            associationSlug: 'associationSlug',
            sourceDirectory: 'sourceDirectory',
          },
        },
      },
      governance: {
        license: 'Public association directory corporate facts reuse only',
        tosUrl: 'https://www.solarpowereurope.org/',
        robotsPolicy: 'A',
        personalData: false,
        allowedPurpose: ['discovery'],
      },
    },
  ),
]);

export function findRegistryBulkManifest(id: string): DeclarativeRegistryBulkEntry | undefined {
  const norm = id.trim().toLowerCase();
  return REGISTRY_BULK_MANIFESTS.find((entry) => entry.id === norm);
}

export function listRegistryBulkManifestIds(): string[] {
  return REGISTRY_BULK_MANIFESTS.map((entry) => entry.id);
}
