import { parseRegister } from '../website-profile/impressum';

export interface WebsiteIdentity {
  registrationNumbers: string[];
  registeredCountries: string[];
  germanRegisters?: string[];
  germanRegisterKeys?: string[];
  sirens?: string[];
  sirets?: string[];
  /** A brand site linked from the company's homepage needs registry name corroboration. */
  linkedBrandDomain?: string;
}

export function ukRegistrationNumber(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const number = value.trim().toUpperCase();
  if (/^\d{6,8}$/u.test(number)) return number.padStart(8, '0');
  return /^[A-Z]{2}\d{6}$/u.test(number) ? number : null;
}

const UK_LABEL = /\b(?:(?:company|co\.?)\s+(?:(?:registration|reg\.?)\s*)?(?:number|no\.?)|(?:company\s+)?reg(?:istration)?\.?\s*(?:number|no\.?)|registered\s+(?:company\s+)?(?:number|no\.?)|(?:registered|incorporated)\s+(?:company\s+)?in\s+(?:england(?:\s*(?:&|and)\s*wales)?|scotland|northern ireland|wales)(?:\s*[,;.-]?\s*(?:under\s+)?(?:company\s+)?(?:number|no\.?))?)\s*[:#.]?\s*([a-z]{2}\d{6}|\d{6,8})\b/giu;

export function readRegistrationMarks(text: string): Omit<WebsiteIdentity, 'registeredCountries'> {
  const uk = new Set<string>(), sirens = new Set<string>(), sirets = new Set<string>();
  for (const match of text.matchAll(UK_LABEL)) {
    if (/\b(?:vat|tax|charity|licence|vehicle)\s*$/iu.test(text.slice(Math.max(0, match.index! - 15), match.index))) continue;
    uk.add(ukRegistrationNumber(match[1])!);
  }
  for (const m of text.matchAll(/\b(SIREN|SIRET)\s*(?:n[°ºo.]\s*)?[:#-]?\s*(\d{3}[ .]?\d{3}[ .]?\d{3})(?:[ .]?(\d{5}))?(?!\d)/giu)) {
    const siren = m[2]!.replace(/[ .]/gu, '');
    if (m[1]!.toUpperCase() === 'SIRET') {
      if (!m[3]) continue;
      sirets.add(siren + m[3]);
    } else if (m[3]) continue;
    sirens.add(siren);
  }
  const register = parseRegister(text);
  return { registrationNumbers: [...uk], ...(register ? { germanRegisters: [register.type + register.number.replace(/\s/gu, '')],
    ...(register.key ? { germanRegisterKeys: [register.key] } : {}) } : {}),
    ...(sirens.size ? { sirens: [...sirens] } : {}), ...(sirets.size ? { sirets: [...sirets] } : {}) };
}

export function storedWebsiteIdentity(value: unknown): Partial<WebsiteIdentity> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const output: Partial<WebsiteIdentity> = {};
  const formats = {
    registrationNumbers: /^(?:\d{8}|[A-Z]{2}\d{6})$/u,
    registeredCountries: /^[A-Z]{2}$/u,
    germanRegisters: /^HR[AB]\d{1,6}[A-Z]{0,2}$/u,
    germanRegisterKeys: /^de-hr[ab]:[a-z0-9]+(?:-[a-z0-9]+)*:\d{1,6}[a-z]{0,2}$/u,
    sirens: /^\d{9}$/u, sirets: /^\d{14}$/u,
  };
  for (const key of Object.keys(formats) as (keyof typeof formats)[]) {
    const raw = input[key];
    if (!Array.isArray(raw) || raw.length > 16) continue;
    const valid = raw.filter((v): v is string => typeof v === 'string' && v.length <= 100 && formats[key].test(v));
    if (valid.length) output[key] = [...new Set(valid)];
  }
  return Object.keys(output).length ? output : undefined;
}
