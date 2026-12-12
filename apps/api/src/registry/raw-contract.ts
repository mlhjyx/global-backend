import { isValidAuAbn, isValidBrCnpj } from './open-data-cleaners';

/** The two corporate-only projections in scripts/frames/frames. Source URLs identify
 * the dataset, never the company's own website. Keep the SQL allowlist in sync. */
export const REGISTRY_FRAME_PARSER = 'registry-frame/v1';
export const REGISTRY_FRAME_KEYS = [
  'attributes', 'country', 'externalId', 'identifier', 'license', 'name', 'provenance', 'region',
] as const;

export const REGISTRY_FRAME_CONTRACTS = [
  {
    scheme: 'au_abn',
    country: 'AU',
    frameKey: 'au_abr_abn',
    policyDomain: 'registry_frame:au_abr_abn',
    license: 'CC-BY-3.0-AU',
    sourceUrl: 'https://data.gov.au/data/dataset/abn-bulk-extract',
    naceVersion: 'AU-ABN-KW',
    sourceKeys: ['entityType', 'gstStatus', 'matchRule', 'matchedTradingName'],
    validNumber: (value: string) => /^[0-9]{11}$/u.test(value) && isValidAuAbn(value),
  },
  {
    scheme: 'br_cnpj',
    country: 'BR',
    frameKey: 'br_rfb_cnpj',
    policyDomain: 'registry_frame:br_rfb_cnpj',
    license: 'CC-BY-ND-3.0',
    sourceUrl: 'https://dados.gov.br/dados/conjuntos-dados/cadastro-nacional-da-pessoa-juridica---cnpj',
    naceVersion: 'BR-CNAE-2.0',
    sourceKeys: ['cnae', 'naturezaJuridica', 'porte', 'tradeName'],
    validNumber: (value: string) => /^[0-9]{14}$/u.test(value) && isValidBrCnpj(value),
  },
] as const;

export function registryFrameContract(scheme: unknown) {
  return REGISTRY_FRAME_CONTRACTS.find(contract => contract.scheme === scheme);
}
