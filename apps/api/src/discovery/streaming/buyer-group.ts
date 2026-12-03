import { normalizeCompanyName } from '../identity';
import { hasProductTerm } from '../product-intent';
import { isContactFreeText } from '../raw-source-provider-normalizer';
import { companyWebsiteSource, type CompanyOverviewPage } from '../website-profile/company-overview';
import type { BuyerSourceEvidence, BuyerWebsitePage } from './buyer-qualification';
import type { PurchasingGroupEvidence } from './qualification-evidence';

export interface BuyerGroupInput {
  readonly name: string;
  readonly displayName?: string;
  readonly domain: string;
  readonly country: string | null;
  readonly partnerBrands?: readonly string[];
  readonly products?: readonly string[];
  readonly summary?: string | null;
}

export interface ControlLink extends PurchasingGroupEvidence {
  /** Companies House number of the controlled subject; registrationNumber is the UK controller's number. */
  readonly subjectNumber: string;
}

const GROUP_HINT = /\b(?:formerly|subsidiary|sales (?:arm|division)|part of (?:the|our)|group company)\b|子公司|集团成员/iu;
const REGIONAL_SUFFIX = /\s+(?:group|uk|u k|gb|holdings?|limited|ltd)$/u;

function brandKey(name: string): string {
  let key = normalizeCompanyName(name);
  while (REGIONAL_SUFFIX.test(key)) key = key.replace(REGIONAL_SUFFIX, '');
  return key;
}

/** A related name only wins a lookup slot. It is never a purchasing or ownership identity. */
export function groupCheckHints(buyer: BuyerGroupInput, runNames: ReadonlySet<string>) {
  const key = normalizeCompanyName(buyer.displayName ?? buyer.name);
  const words = key.split(' ');
  const possibleBranch = words.some((_, index) => index >= 2 && runNames.has(words.slice(0, index).join(' ')));
  const ownName = brandKey(buyer.name);
  const namedBrand = buyer.partnerBrands?.some(brand => {
    const key = brandKey(brand);
    return key.length >= 3 && (ownName === key || ownName.startsWith(key + ' '));
  });
  return { possibleBranch, priority: Boolean(possibleBranch || namedBrand ||
    /\b(?:uk|group|holdings?)\b/iu.test([buyer.name, buyer.displayName].join(' ')) ||
    GROUP_HINT.test([buyer.name, buyer.displayName, buyer.summary].join(' '))) };
}

function hasBrand(text: string, brand: string): boolean {
  return (' ' + normalizeCompanyName(text) + ' ').includes(' ' + brand + ' ');
}

/** A majority owner must also be identified as the brand of the candidate's target products. */
export function controlledBrand(buyer: BuyerGroupInput, chain: readonly ControlLink[], terms: readonly string[]):
  BuyerSourceEvidence['controlledBrand'] {
  const products = buyer.products?.filter(product =>
    product.length <= 150 && isContactFreeText(product) && hasProductTerm(product, terms)) ?? [];
  if (!products.length) return undefined;
  for (const owner of chain) {
    const brand = brandKey(owner.name);
    if (brand.length < 3) continue;
    const paired = terms.some(term => hasProductTerm(buyer.summary ?? '', [
      brand + ' ' + term, term + ' by ' + brand, term + ' from ' + brand,
    ]));
    const partner = paired && buyer.partnerBrands?.some(name => brandKey(name) === brand);
    // A rebranded sales unit can still have the former distributor's profile. Require the new
    // brand in both its published display name and its own website profile as well as the PSC.
    const currentName = buyer.displayName?.split(/\bformerly\b/iu);
    const formerName = normalizeCompanyName(buyer.name).split(' ')[0] ?? '';
    const rebrand = currentName?.length === 2 && formerName.length >= 3 && hasBrand(currentName[1]!, formerName) &&
      hasBrand(currentName[0]!, brand) && !hasBrand(buyer.name, brand) && hasBrand(buyer.summary ?? '', brand);
    if (partner || rebrand) return { controller: owner, basis: partner ? 'partner_brand' : 'rebranded_site',
      brand, product: products[0]! };
  }
  return undefined;
}

/** Treat a same-site title that corroborates an explicit rebrand as review evidence. */
export function websiteGroupBrandForReview(page: BuyerWebsitePage, buyer: BuyerGroupInput,
  terms: readonly string[]): BuyerSourceEvidence['groupBrandForReview'] {
  const title = page.title?.trim();
  if (!title || title.length > 160 || !isContactFreeText(title) || !companyWebsiteSource(page.url, buyer.domain)) return undefined;
  const changedName = buyer.displayName?.split(/\bformerly\b/iu);
  if (changedName?.length !== 2) return undefined;
  const legalName = normalizeCompanyName(buyer.name);
  const formerBrand = legalName.split(' ')[0] ?? '';
  const previousNames = [legalName, formerBrand].filter(name => name.length >= 4);
  const currentWords = normalizeCompanyName(changedName[0]!).split(' ');
  const brand = currentWords.slice(0, 2).join(' ');
  if (currentWords.length < 2 || hasBrand(buyer.name, brand)) return undefined;

  const titleWords = normalizeCompanyName(title);
  const namesBoth = (titleWords + ' ').startsWith(brand + ' ') && previousNames.some(name =>
    hasBrand(changedName[1]!, name) && hasBrand(title, name));
  const suppliesTarget = buyer.products?.some(product => hasProductTerm(product, terms)) || hasProductTerm(page.text, terms);
  return namesBoth && suppliesTarget ? { url: page.url, quote: title, observedAt: page.fetchedAt } : undefined;
}

/** Corroborate group affiliation with the candidate's own published wording. */
export function websiteGroupAffiliation(pages: readonly BuyerWebsitePage[], buyer: BuyerGroupInput,
  declaredParent?: PurchasingGroupEvidence): BuyerSourceEvidence['websiteGroupAffiliation'] {
  const ownName = brandKey(buyer.name);
  const namesOwnGroup = (name: string) => {
    const brand = brandKey(name);
    return brand.length >= 3 && (ownName === brand || ownName.startsWith(brand + ' '));
  };
  if (declaredParent && namesOwnGroup(declaredParent.name)) return declaredParent;

  for (const page of pages) {
    if (!companyWebsiteSource(page.url, buyer.domain)) continue;
    const quote = websiteGroupQuote(page.text, namesOwnGroup) ??
      (page.readGroupNarrative ? websiteGroupQuote(page.readGroupNarrative(), namesOwnGroup) : undefined);
    if (quote) return { url: page.url, observedAt: page.fetchedAt, quote };
  }
  return undefined;
}

function websiteGroupQuote(text: string, namesOwnGroup: (name: string) => boolean): string | undefined {
  const ownBrands = /\bwe (?:sell|supply|offer|distribute)\b[^.!?\n]{0,110}?\bour group(?:['’]s)? (?:own )?brands?\b/iu.exec(text)?.[0];
  if (ownBrands && isContactFreeText(ownBrands) && !/\b(?:rather than|instead of|except)\b/iu.test(ownBrands)) {
    return ownBrands;
  }

  for (const mention of text.matchAll(/\b(?:the|our) ([\p{L}\d][\p{L}\d &'-]{1,50}?) group\b/giu)) {
    if (!namesOwnGroup(mention[1]!) || !isContactFreeText(mention[0])) continue;
    const before = text.slice(Math.max(0, mention.index - 100), mention.index);
    const after = text.slice(mention.index + mention[0].length, mention.index + mention[0].length + 300);
    if (/\b(?:(?:dealer|reseller|distributor|supplier|customer|partner) (?:of|for|to)|independent of|not (?:part|a member) of)\s*$/iu.test(before)) continue;
    const heading = /(?:^|\n)[ \t]*$/u.test(before) && /^[ \t]*(?:\n|$)/u.test(after);
    const membership = /\bwe (?:belong to|are (?:part|a member|a division|a subsidiary) of)\s*$/iu.test(before);
    const narrative = /\b(?:we|our)\b/iu.test(after) && /\b(?:manufactur(?:e|es|ed|er|ing)|built|builds?)\b/iu.test(after);
    if (heading || membership || narrative) return mention[0];
  }
  return undefined;
}

/** First-party about page speaks as the named manufacturing group and identifies the local sales team. */
export function websiteGroupMaker(page: CompanyOverviewPage, buyer: BuyerGroupInput, terms: readonly string[],
  declaredParent?: PurchasingGroupEvidence, productPages: readonly CompanyOverviewPage[] = [page]):
  BuyerSourceEvidence['groupManufacturing'] {
  if (!companyWebsiteSource(page.url, buyer.domain) || !(buyer.products?.some(p => hasProductTerm(p, terms)) ||
    hasProductTerm(page.text, terms))) return undefined;
  const lines = page.text.split(/\n+/u).map(s => s.trim()).filter(Boolean);
  if (declaredParent) {
    const parent = brandKey(declaredParent.name);
    const maker = lines.flatMap(line => line.split(/(?<=[.!?])\s+/u)).find(line =>
      line.length <= 300 && isContactFreeText(line) && hasProductTerm(line, terms) &&
      normalizeCompanyName(line).startsWith(parent + ' ') &&
      /^(?:group )?(?:manufactures?|produces?|is (?:a|the) manufacturer of)\b/u.test(normalizeCompanyName(line).slice(parent.length + 1)));
    if (maker) return { relationship: declaredParent, manufacturing: { url: page.url, observedAt: page.fetchedAt, quote: maker } };
  }
  for (let i = 0; i < lines.length; i++) {
    const heading = /^(?:the |our )?([\p{L}\d][\p{L}\d &'-]{1,50}?) group$/iu.exec(lines[i]!);
    if (!heading) continue;
    const brand = brandKey(heading[1]!);
    if (brand.length < 3 || !hasBrand(buyer.name, brand)) continue;
    const nearby = lines.slice(i + 1, i + 10);
    const localName = normalizeCompanyName(buyer.name).split(' ').slice(0, 2).join(' ');
    const local = nearby.find(line => line.length <= 160 && /\b(?:team|division|subsidiary|sales (?:office|arm))\b/iu.test(line) &&
      hasBrand(line.replace(/\b(?:[A-Z]\.){2,}/gu, abbreviation => abbreviation.replace(/\./gu, '')), localName));
    const maker = nearby.flatMap(line => line.split(/(?<=[.!?])\s+/u)).find(sentence =>
      sentence.length <= 300 && hasBrand(sentence, brand) &&
      /\bmanufactur(?:es|ing|er)\b/iu.test(sentence) && /\b(?:our|we)\b/iu.test(sentence) &&
      !/\b(?:not|formerly|previously|supplier of|customers? (?:who|that))\b/iu.test(sentence) &&
      (hasProductTerm(sentence, terms) || sameManufacturingField(sentence, nearby, terms, productPages)));
    if (local && maker && isContactFreeText(local) && isContactFreeText(maker)) {
      const source = { url: page.url, observedAt: page.fetchedAt };
      return { relationship: { ...source, quote: lines[i] + ' / ' + local }, manufacturing: { ...source, quote: maker } };
    }
  }
  return undefined;
}

function sameManufacturingField(statement: string, localCopy: string[], terms: readonly string[],
  productPages: readonly CompanyOverviewPage[]): boolean {
  const field = /\bmanufacturing\b[^.!?]{0,30}?\bin ([a-z-]+ [a-z-]+) (?:for|since|at)\b/iu.exec(statement)?.[1];
  if (!field) return false;
  const stems = (s: string) => (s.toLowerCase().match(/[a-z]+/gu) ?? []).map(word =>
    word.replace(/s$/u, '').replace(/^([a-z]{4,})(?:ed|or|er)$/u, '$1'));
  const words = stems(field);
  const target = terms.some(term => {
    const product = stems(term);
    const head = product.at(-1);
    if (!head || !words.includes(head)) return false;
    if (words.every(word => product.includes(word))) return true;
    // A narrower ICP can omit a category modifier used on the supplier's own catalogue
    // (e.g. "screw compressors", catalogue "air compressors", group field "compressed air").
    const modifier = field.split(' ').find(word => !stems(word).includes(head));
    const noun = term.toLowerCase().match(/[a-z]+$/u)?.[0]?.replace(/s$/u, '');
    return Boolean(modifier && noun && productPages.some(p => hasProductTerm(p.text, [modifier + ' ' + noun])));
  });
  return target && localCopy.some(line => !line.includes(statement) && hasProductTerm(line, [field]) &&
    /\bour (?:product range|sales|products)\b/iu.test(line));
}
