import type { BuyerProof } from './buyer-verification';

type BuyerRole = BuyerProof['primaryRole'];

// Several distinct search terms share a purchase relationship. Keep the term for routing.
const SEARCH_TO_BUYER = {
  distributor: 'distributor',
  wholesaler: 'distributor',
  installer: 'project_contractor',
  epc: 'project_contractor',
  developer: 'project_contractor',
  oem: 'oem_integrator',
  factory_direct: 'end_user_factory',
} as const satisfies Record<string, BuyerRole>;
export type SearchRole = keyof typeof SEARCH_TO_BUYER;

const REFERENCE_ALIASES = {
  retail_private_label: ['retailer', 'retailers', '零售商', '零售连锁', '零售连锁与自有品牌'],
  brand_sourcing: ['品牌商找代工', '品牌找代工'],
  ecommerce_seller: ['电商卖家', '电商卖家与网店品牌'],
  converter_processor: ['加工转化'],
  aftermarket_service: ['售后维修', '售后维修与服务网络'],
  institution_public: ['机构采购', '公共采购', '机构与公共采购'],
  commercial_bulk: ['商用批量与租赁运营', '租赁运营商'],
  trading_agent: ['采购代理', '贸易商与采购代理'],
} satisfies Record<Exclude<BuyerRole, (typeof SEARCH_TO_BUYER)[SearchRole]>, string[]>;

type Mapping = { role: BuyerRole; search?: SearchRole };
export type LegacyBuyerRoleReview = { index: number | null; reason: 'missing' | 'invalid' | 'unrecognized' };

/** Resolve the historical trade-side value only. Never use this as proof or a strict selection. */
export function createLegacyBuyerRoleMapper(aliases: ReadonlyMap<string, SearchRole>) {
  const dictionary = new Map<string, Mapping>();
  for (const role of Object.keys(REFERENCE_ALIASES) as (keyof typeof REFERENCE_ALIASES)[]) {
    for (const alias of [role, ...REFERENCE_ALIASES[role]]) dictionary.set(alias, { role });
  }
  for (const [alias, search] of aliases) dictionary.set(alias, { role: SEARCH_TO_BUYER[search], search });
  // The old search table grouped project integration with whole-machine OEMs.
  for (const term of ['system_integrator', '系统集成商', '工程总承包', 'project_contractor']) {
    dictionary.set(term, { role: 'project_contractor', search: 'epc' });
  }
  dictionary.set('项目开发', { role: 'project_contractor', search: 'developer' });
  dictionary.set('工程安装', { role: 'project_contractor', search: 'installer' });
  dictionary.set('整机配套', { role: 'oem_integrator', search: 'oem' });
  for (const term of ['终端工厂自用', '终端工厂直采']) {
    dictionary.set(term, { role: 'end_user_factory', search: 'factory_direct' });
  }

  return (attributes: unknown) => {
    const attrs = attributes as { buyer_spec?: { trade_side?: unknown }; trade_side?: unknown } | null;
    const inner = attrs?.buyer_spec?.trade_side;
    // Match the historical COALESCE. An explicitly empty or malformed value needs review.
    const source = inner != null ? 'buyer_spec.trade_side' as const : 'trade_side' as const;
    const raw = inner ?? attrs?.trade_side;
    const values = Array.isArray(raw) ? raw : [raw];
    const roles = new Set<BuyerRole>();
    const routes = new Set<SearchRole>();
    const unrouted = new Set<BuyerRole>();
    const review: LegacyBuyerRoleReview[] = [];
    if (!values.length) review.push({ index: null, reason: 'missing' });
    for (const [i, value] of values.entries()) {
      const index = Array.isArray(raw) ? i : null;
      if (value == null || (typeof value === 'string' && !value.trim())) {
        review.push({ index, reason: 'missing' });
        continue;
      }
      if (typeof value !== 'string') {
        review.push({ index, reason: 'invalid' });
        continue;
      }
      const parts = value.normalize('NFKC').toLowerCase().split(/[+,、/]/u)
        .map(part => dictionary.get(part.trim().replace(/[\s-]+/gu, '_')));
      // Reject the whole phrase if a qualifier, negation or unknown token is present.
      if (!parts.every((part): part is Mapping => !!part)) {
        review.push({ index, reason: 'unrecognized' });
        continue;
      }
      for (const { role, search } of parts) {
        roles.add(role);
        if (search) routes.add(search);
        else unrouted.add(role);
      }
    }
    // Raw text stays in the original profile. The field and array index identify it for review.
    return {
      source, roles: [...roles], routes: [...routes], unrouted: [...unrouted], review,
      status: review.length ? 'needs_review' as const : 'mapped' as const,
    };
  };
}
