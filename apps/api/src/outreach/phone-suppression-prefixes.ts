import { getCountryCallingCode, parsePhoneNumberFromString } from 'libphonenumber-js/max';
import metadata from 'libphonenumber-js/metadata.max.json';
import examples from 'libphonenumber-js/examples.mobile.json';

// libphonenumber-js v4 metadata, source/metadata.js: nationalPrefix,
// nationalPrefixForParsing and nationalPrefixTransformRule. International
// parsing uses the first plan of a shared calling code (e.g. NANP).
function dialingPrefixes() {
  if (metadata.version !== 4) throw new Error('Unsupported phone numbering plan metadata');
  const plans = new Map<string, { prefixes: Set<string>; areaCode?: string }>();
  for (const [cc, countries] of Object.entries(metadata.country_calling_codes)) {
    const prefixes = new Set(['0']); // explicit (0) in imported international numbers
    for (const country of countries) {
      const trunk = metadata.countries[country]?.[5];
      if (trunk) prefixes.add(trunk);
    }
    const primary = countries[0]!;
    const plan = metadata.countries[primary]!;
    const pattern: string | undefined = plan[7] || undefined;
    const transform: string | undefined = plan[8] || undefined;
    const areaCode = transform && /^(\d+)\$1$/u.exec(transform)?.[1];
    plans.set(cc, { prefixes, areaCode });
    if (!pattern) continue;
    // Literal alternatives include long access codes such as 180020.
    if (/^\d+(?:\|\d+)*$/u.test(pattern)) {
      for (const prefix of pattern.split('|')) prefixes.add(prefix);
      continue;
    }
    // Area-code rewrites are handled by formatNational below. For carrier
    // selection ($2), the plan captures the subscriber along with the prefix.
    if (transform && transform !== '$2') continue;
    const subscriber = transform ? examples[primary] : '';
    const matches = new RegExp('^(?:' + pattern + ')$', 'u');
    // The pinned max plans use up to five digits for variable carrier codes.
    // Expand once, never per request, using only the library's own patterns.
    for (let length = 1; length <= 5; length++) {
      for (let n = 0; n < 10 ** length; n++) {
        const prefix = String(n).padStart(length, '0');
        if (!matches.test(prefix + subscriber)) continue;
        // Coalesce five-digit carrier ranges into anchored SQL LIKE patterns.
        // Keep the full subscriber in the predicate even for a 50-number batch.
        prefixes.add(length === 5 ? prefix.slice(0, 3) + '__' : prefix);
      }
    }
  }
  // Same pre-2019 mobile marker as parseNormalizedPhoneNumber.
  plans.get(getCountryCallingCode('MX'))!.prefixes.add('1');
  return plans;
}

const prefixesByCallingCode = dialingPrefixes();

export function phoneSuppressionPrefixes(value: string) {
  const prefixes = new Set([value]);
  const parsed = parsePhoneNumberFromString(value);
  const cc = parsed?.countryCallingCode;
  const plan = cc && prefixesByCallingCode.get(cc);
  if (!parsed || !cc || !plan) return { cc, prefixes };
  const national = value.slice(cc.length + 1);
  // Some plans insert a local area code when parsing a short subscriber.
  if (plan.areaCode && national.startsWith(plan.areaCode)) {
    const local = '+' + cc + national.slice(plan.areaCode.length);
    if (parsePhoneNumberFromString(local)?.number === value) prefixes.add(local);
  }
  const formatted = parsed.formatNational().replace(/\D/gu, '');
  if (formatted) prefixes.add('+' + cc + formatted);
  for (const prefix of plan.prefixes) {
    if (value.length + prefix.length <= 16) prefixes.add('+' + cc + prefix + national);
    // Argentina, for instance, formats +54 9 ... as 0<area> 15 ... .
    if (formatted.startsWith(prefix) && !formatted.endsWith(national)) {
      prefixes.add('+' + cc + formatted.slice(prefix.length));
    }
  }
  return { cc, prefixes };
}
