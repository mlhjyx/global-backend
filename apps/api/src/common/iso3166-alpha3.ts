// The code-only entry avoids registering every translated country name at startup.
import { alpha3ToAlpha2 } from 'i18n-iso-countries/index';
import { isIso3166Alpha2 } from './iso3166';

/** ISO 3166-1 codes plus source aliases for the UK and Kosovo. Never infer a default country. */
export function normalizeIsoCountryCode(raw: string | null | undefined): string | undefined {
  const code = raw?.trim().toUpperCase();
  if (!code || !/^[A-Z]{2,3}$/u.test(code)) return undefined;
  if (code === 'UK') return 'GB';
  if (code === 'XKX' || code === 'UNK') return 'XK';
  const alpha2 = code.length === 2 ? code : alpha3ToAlpha2(code);
  return alpha2 && isIso3166Alpha2(alpha2) ? alpha2 : undefined;
}
