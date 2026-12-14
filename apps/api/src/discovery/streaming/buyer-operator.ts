import { domainToASCII } from 'node:url';
import { parse } from 'tldts';
import { isBlockedNonCompanyDomain } from '../../shared-facts/entity-graph-types';
import { normalizeCompanyName } from '../identity';
import { companyWebsiteSource } from '../website-profile/company-overview';
import type { BuyerWebsitePage } from './buyer-qualification';
import { companyRegistration, readWebsiteIdentity } from './qualification-evidence';
import { ukRegistrationNumber } from './website-registration';

interface OperatorRegistration {
  readonly scheme: 'ch' | 'siren';
  readonly number: string;
}

export interface BuyerOperatorEvidence extends OperatorRegistration {
  readonly url: string;
  readonly observedAt: string;
  readonly statement: 'trading_name' | 'site_operator';
}

// Additional hosted tenant roots used only by the same-domain seat rule.
const HOSTED_BUYER_PLATFORM_DOMAINS = new Set([
  'mybigcommerce.com', 'bigcommerce.com', 'odoo.com', 'company.site',
  'squarespace.com', 'weebly.com', 'jimdosite.com', 'blogspot.co.uk',
]);

export function buyerRegistrableDomain(domain?: string | null): string | null {
  if (!domain) return null;
  const host = domainToASCII(domain.trim().toLowerCase().replace(/\.$/u, ''));
  if (!host || isBlockedNonCompanyDomain(host)) return null;
  const suffix = parse(host, { allowPrivateDomains: true });
  return suffix.domain && suffix.isIcann && !suffix.isPrivate && !suffix.isIp &&
    !HOSTED_BUYER_PLATFORM_DOMAINS.has(suffix.domain) && !isBlockedNonCompanyDomain(suffix.domain) ? suffix.domain : null;
}

function sameRegistration(left: OperatorRegistration, right: OperatorRegistration): boolean {
  return left.scheme === right.scheme && left.number === right.number;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function registration(scheme: unknown, number: unknown): OperatorRegistration | undefined {
  if (typeof number !== 'string') return undefined;
  if (scheme === 'ch' && ukRegistrationNumber(number) === number && !/^(?:BR|FC|SF|NF|OE)/u.test(number)) {
    return { scheme, number };
  }
  if (scheme === 'siren' && /^\d{9}$/u.test(number)) return { scheme, number };
  return undefined;
}

export function boundRegistration(attributes: unknown): OperatorRegistration | undefined {
  const ch = registration('ch', companyRegistration(attributes));
  const oc = record(record(attributes).opencorporates);
  return ch ?? (oc.jurisdiction_code === 'fr' ? registration('siren', oc.company_number) : undefined);
}

export function readBuyerOperator(value: unknown, domain: string | null): BuyerOperatorEvidence | undefined {
  const proof = record(value);
  const key = registration(proof.scheme, proof.number);
  if (!key || typeof proof.url !== 'string' || !companyWebsiteSource(proof.url, domain) ||
      typeof proof.observedAt !== 'string' || !Number.isFinite(Date.parse(proof.observedAt)) ||
      (proof.statement !== 'trading_name' && proof.statement !== 'site_operator')) return undefined;
  return { ...key, url: proof.url, observedAt: proof.observedAt, statement: proof.statement };
}

const TRADING = /\b(?:ltd|limited|llp|plc|gmbh|sarl|sas|sa)\s*[,.-]?\s+(?:trading as|t\/a)\s+/giu;
const OPERATOR = /\b(?:company name\s*:|(?:this|the) (?:website|site|store) (?:is )?(?:operated|provided) by|seller\s*:)\s*/giu;

export function websiteBuyerOperator(pages: readonly BuyerWebsitePage[], domain: string,
  ...candidateNames: Array<string | undefined>): BuyerOperatorEvidence | undefined {
  const names = [...new Set(candidateNames.map(name => normalizeCompanyName(name ?? '')).filter(name => name.length >= 4))];
  const proofs: BuyerOperatorEvidence[] = [];
  for (const page of pages) {
    if (!page.legalText || !companyWebsiteSource(page.url, domain)) continue;
    const text = page.legalText.normalize('NFKC').replace(/\s+/gu, ' ');
    const facts = readWebsiteIdentity(text);
    const ch = facts.registrationNumbers.length === 1 && facts.registeredCountries.includes('GB')
      ? registration('ch', facts.registrationNumbers[0]) : undefined;
    const siren = facts.sirens?.length === 1 ? registration('siren', facts.sirens[0]) : undefined;
    const key = ch && !siren ? ch : !ch ? siren : undefined;
    if (!key) continue;
    for (const [pattern, statement] of [[TRADING, 'trading_name'], [OPERATOR, 'site_operator']] as const) {
      for (const hit of text.matchAll(pattern)) {
        const after = normalizeCompanyName(text.slice(hit.index + hit[0].length, hit.index + hit[0].length + 120));
        const alias = after.split(' ').slice(0, 2).join(' ');
        if (!names.some(name => (' ' + after + ' ').startsWith(' ' + name + ' ') ||
            (statement === 'trading_name' && alias.length >= 7 && (' ' + name + ' ').includes(' ' + alias + ' ')))) continue;
        proofs.push({ ...key, url: page.url, observedAt: page.fetchedAt, statement });
        break;
      }
    }
  }
  const first = proofs[0];
  return first && proofs.every(proof => sameRegistration(proof, first)) ? first : undefined;
}

interface BuyerSide {
  readonly domain: string | null;
  readonly attributes?: unknown;
  readonly operator?: BuyerOperatorEvidence;
  readonly mergedRegistrations?: readonly OperatorRegistration[];
}

export interface RegistrableBuyerMatch {
  readonly domain: string;
  readonly registration?: OperatorRegistration;
  readonly sources: readonly { host: string; url?: string; registration?: OperatorRegistration }[];
}

export function readMergedBuyerRegistrations(value: unknown, domain: string): OperatorRegistration[] {
  const match = record(value);
  if (match.domain !== domain || !Array.isArray(match.sources)) return [];
  return match.sources.slice(0, 2).flatMap(value => {
    const source = record(value);
    if (typeof source.host !== 'string' || buyerRegistrableDomain(source.host) !== domain) return [];
    const key = record(source.registration);
    const registered = registration(key.scheme, key.number);
    return registered ? [registered] : [];
  });
}

function registryUrl(key: OperatorRegistration): string {
  return key.scheme === 'ch'
    ? 'https://find-and-update.company-information.service.gov.uk/company/' + key.number
    : 'https://annuaire-entreprises.data.gouv.fr/entreprise/' + key.number;
}

export function registrableBuyerRelation(left: BuyerSide, right: BuyerSide):
  { match: RegistrableBuyerMatch } | { distinct: true } | undefined {
  if (!left.domain || !right.domain || left.domain === right.domain) return undefined;
  const domain = buyerRegistrableDomain(left.domain);
  if (!domain || domain !== buyerRegistrableDomain(right.domain)) return undefined;

  const a = boundRegistration(left.attributes) ?? left.operator;
  const rightRegistration = boundRegistration(right.attributes) ?? right.operator;
  const mergedRegistration = right.mergedRegistrations?.find(key => key.scheme === a?.scheme);
  const b = rightRegistration?.scheme === a?.scheme ? rightRegistration : mergedRegistration ?? rightRegistration;
  // Different identifiers in the same register prove different legal entities.
  // Identifiers from different schemes can also be issued to the same entity.
  if (a && b && a.scheme === b.scheme && !sameRegistration(a, b)) return { distinct: true };

  const evidence = (host: string, operator: BuyerOperatorEvidence | undefined, key?: OperatorRegistration) => ({ host,
    ...(key ? { registration: { scheme: key.scheme, number: key.number },
      url: operator && sameRegistration(key, operator) ? operator.url : registryUrl(key) } : {}),
  });
  return { match: {
    domain,
    ...(a && b && sameRegistration(a, b) ? { registration: { scheme: a.scheme, number: a.number } } : {}),
    sources: [evidence(left.domain, left.operator, a), evidence(right.domain, right.operator, rightRegistration)],
  } };
}
