import { ProviderIdentityError } from './providers/provider-output-error';
import type { ModelResult } from './types';

export const ACQUISITION_WEB_SEARCH_TASK = 'discovery.web_search_candidates';
export const ACQUISITION_WEB_SEARCH_DEFAULT_MODEL = 'gpt-6.2-sol';
export const ACQUISITION_WEB_SEARCH_MODELS = [
  ACQUISITION_WEB_SEARCH_DEFAULT_MODEL,
  'gpt-6.2-astra',
  'gpt-6-luna',
] as const;

export function isAcquisitionWebSearchModel(model: string | undefined): boolean {
  return ACQUISITION_WEB_SEARCH_MODELS.some(allowed => model === allowed);
}

export function assertAcquisitionWebSearchRequest(task: string, model: string | undefined): void {
  if (task === ACQUISITION_WEB_SEARCH_TASK && !isAcquisitionWebSearchModel(model)) {
    throw new Error('ACQUISITION_WEB_SEARCH_MODEL_INVALID');
  }
}

export function assertAcquisitionWebSearchResponse(
  task: string, requestedModel: string | undefined, result: ModelResult<unknown>,
): void {
  if (task !== ACQUISITION_WEB_SEARCH_TASK) return;
  if (
    result.model !== requestedModel ||
    result.modelResolutionSource !== 'upstream_response' ||
    !result.reportedModel
  ) {
    throw new ProviderIdentityError('ACQUISITION_WEB_SEARCH_MODEL_UNPROVEN', result.usage, {
      provider: result.provider,
      model: result.model,
      reportedModel: result.reportedModel,
      modelResolutionSource: result.modelResolutionSource,
      callCount: result.callCount,
      webSearch: result.webSearch,
    });
  }
}
