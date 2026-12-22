import { productTerms, readProductIntent } from '../product-intent';

export function industrialRetailFilter(filters: unknown): boolean {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) return false;
  const f = filters as Record<string, unknown>;
  if (typeof f.exclude_consumer_retail === 'boolean') return f.exclude_consumer_retail;
  const buyer = f.buyer_spec as Record<string, unknown> | undefined;
  const scope = f.product_scope as Record<string, unknown> | undefined;
  if (scope?.strictBuyerRoles !== true && Array.isArray(buyer?.selected_roles) && !buyer.selected_roles.length) return false;
  const selected = [scope?.selectedBuyerRoles, buyer?.selected_roles, buyer?.target_roles, buyer?.trade_side,
    f.selected_roles, f.target_roles, f.buyer_roles, f.trade_side].flatMap(productTerms).flatMap(role => role.split(/[+/、,，]/u)).filter(role => role.trim());
  // An industry alone does not rule out retail procurement or commercial end users.
  if (!selected.length || selected.some(role => /^(?:any|all|none|不限|无偏好)$/iu.test(role.trim()))) return false;
  if (selected.some(role => /^(?:retail(?:er|ers|_private_label)?|private_label|brand(?:_sourcing|_owner)?|e_?commerce(?:_seller)?|零售(?:商)?|电商(?:卖家)?|自有品牌|品牌商)$/iu
    .test(role.trim().replace(/[ -]/gu, '_')))) return false;
  const seller = f.seller_profile as { industry?: unknown } | undefined;
  const terms = [...productTerms(seller?.industry), ...productTerms(f.industry), ...productTerms(f.sub_industry),
    ...productTerms(f.product), ...readProductIntent(f).confirmed_products].join(' ');
  if (/restaurant|food.service|catering|hospitality|retail|餐饮|商超|零售/iu.test(terms)) return false;
  return /industrial|machinery|compressor|compressed air|chiller|laser|pump|inverter|drive|automation|manufactur|industrial equipment|工业|机械|激光|冷水机|空压机|压缩机|变频|水泵/iu.test(terms);
}

export function consumerRetailReason(name: string, types: readonly string[] = []): 'food_service' | 'consumer_retail' | null {
  // An industrial distributor can legitimately be a Places store or use “Supermarket” as its brand.
  if (/\b(?:industrial|engineering|automation|compressors?|machinery|inverters?|pneumatic|hydraulic|wholesale|distributors?)\b/iu.test(name)) return null;
  if (types.some(t => ['restaurant', 'cafe', 'bar', 'fast_food_restaurant', 'meal_takeaway'].includes(t)) ||
      /\b(?:restaurant|bistro|café|coffee shop|catering equipment .*store)\b/iu.test(name)) return 'food_service';
  if (types.some(t => ['supermarket', 'grocery_store', 'convenience_store', 'department_store', 'shopping_mall'].includes(t)) ||
      /\b(?:grocery|convenience store|supermarket|retail store|shopping (?:mall|centre))\b/iu.test(name) ||
      (types.includes('store') && /\b(?:retail|catering|kitchenware|grocer|outlet)\b/iu.test(name))) return 'consumer_retail';
  return null;
}
