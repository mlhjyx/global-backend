import { extractQuantities } from '../company/claim-evidence-grounding';

interface AttributeRule {
  label: RegExp;
  dimensions?: readonly string[];
  value?: RegExp;
  valueBeforeLabel?: boolean;
}

const NUMBER = String.raw`[+−-]?\d[\d,.]*`;
const CURRENCY = String.raw`(?:USD|EUR|CNY|RMB|GBP|JPY|CAD|AUD|HKD|US\$|CN¥|[\$€£¥]|美元|欧元|人民币|港元|日元|元)`;
const PRICE = new RegExp(
  String.raw`^(?:${CURRENCY}\s*${NUMBER}|${NUMBER}\s*(?:万|千)?\s*${CURRENCY})(?![\dA-Za-z])`,
  'iu',
);

const ATTRIBUTES = {
  price: {
    label: /\b(?:pric(?:e|ing)|unit\s+cost|costs|how\s+much\s+does.+?\s+cost)\b|价格|单价|售价|报价|多少钱/giu,
    value: PRICE,
  },
  payment: {
    label: /\bpayment\s+(?:terms?|methods?)\b|付款(?:条件|条款|方式)|支付(?:条件|条款|方式)/giu,
    value: /^(?:\d+(?:\.\d+)?\s*%\s*(?:deposit|prepay(?:ment)?|T\/T|预付|定金)|T\/T\b|L\/C\b|letter of credit\b|net\s+\d+\b|款到发货|货到付款|信用证|电汇)/iu,
  },
  noise: {
    label: /\b(?:noise(?:\s+(?:level|rating))?|sound\s+(?:pressure(?:\s+level)?|level)|how\s+loud)\b|(?:工作)?噪[声音](?:水平|等级)?|声压级|多响/giu,
    dimensions: ['noise'],
  },
  weight: {
    label: /\b(?:weight|weighs|how\s+heavy)\b|重量|净重|多重/giu,
    dimensions: ['mass', 'mass_lb'],
  },
  temperature: {
    label: /\b(?:operating|working|ambient)\s+temp(?:erature)?(?:\s+range)?\b|(?:工作|运行|使用)温度(?:范围)?/giu,
    dimensions: ['temperature', 'temperature_f'],
  },
  warranty: {
    label: /\b(?:warrant(?:y|ies)(?:\s+(?:period|duration))?|guarantee\s+period)\b|质保(?:期|年限)?|保修(?:期|年限)?/giu,
    dimensions: ['time_day', 'time_month'],
    valueBeforeLabel: true,
  },
  efficiency: {
    label: /\befficiency\b|效率/giu,
    dimensions: ['percent'],
  },
  orderQuantity: {
    label: /\b(?:MOQ|minimum\s+order(?:\s+quantity)?)\b|最[小低]起订量|起订量/giu,
    dimensions: ['count'],
    value: /^\d+\s*[x×]\s*\d+\s*(?:GP|HQ|HC)\b/iu,
  },
  leadTime: {
    label: /\b(?:lead[ -]time|delivery\s+(?:time|period))\b|交货(?:周期|期)|交付(?:周期|期)|交期/giu,
    dimensions: ['time_day', 'time_month'],
  },
} satisfies Record<string, AttributeRule>;

export type SellerDocumentAttribute = keyof typeof ATTRIBUTES;

const VALUE_QUESTION = /^\s*(?:what\s+(?:is|are)\b|what['’]s\b|how\s+(?:much|heavy|loud|long)\b|compare\b)|是多少|多少[？?\s]*$|多久|多少钱|多重|多响|多大/u;
const NON_VALUE_QUESTION = /^\s*(?:how\s+(?:do|does|can|should|to)\b|why\b|what\s+affects\b|explain\b|describe\b)|如何|怎样|为什么/iu;
const VALUE_PREFIX = /^\s*(?:[:=|–—]\s*)*(?:(?:is|are|of|at|up to|at most|at least|less than|about|from)\b\s*|为\s*|是\s*|约\s*|不超过\s*|低于\s*)?(?:[<>=~≤≥≈]\s*)*/iu;
const LABEL_UNIT = /^\s*(?:\(([^|()]{1,16})\)|\|\s*([^|]{1,16})\s*\|)/u;
const BARE_CELL = /^\s*[:=|]?\s*([+−-]?\d[\d,.]*(?:\s*[~–至]\s*[+−-]?\d[\d,.]*)?)\s*(?:\([^()]*\)\s*)*(?:\||$)/u;
export const SHORT_FIELD_MODIFIER = /^(?:(?:max(?:imum)?|min(?:imum)?|standard|unit|acoustic|operating|net|gross)\s+)*(?:的\s*)?$/iu;
const PRECEDING_DURATION = /([\d,.]+[\s-]*(?:years?|yrs?|months?|weeks?|days?|年|个月|月|周|天))(?:\s+(?:standard|limited|product))?\s*$/iu;

export function requestedDocumentAttributes(query: string, modelNames: readonly string[]): SellerDocumentAttribute[] {
  const normalized = query.normalize('NFKC').trim();
  if (NON_VALUE_QUESTION.test(normalized)) return [];
  const asksForValue = VALUE_QUESTION.test(normalized.toLowerCase());
  return (Object.keys(ATTRIBUTES) as SellerDocumentAttribute[]).filter((attribute) => {
    const { label } = ATTRIBUTES[attribute];
    if (asksForValue) return normalized.search(label) !== -1;
    // Support a plain field or a model followed by the field, e.g. "AB-123 max efficiency".
    return Array.from(normalized.matchAll(label)).some((match) => {
      const before = normalized.slice(0, match.index).toLowerCase();
      const model = modelNames.find((name) => before.startsWith(name.toLowerCase()));
      const modifier = model ? before.slice(model.length).trimStart() : before;
      return SHORT_FIELD_MODIFIER.test(modifier) && /^[\s?？]*$/u.test(
        normalized.slice(match.index + match[0].length),
      );
    });
  });
}

export function documentEvidenceClauses(text: string): string[] {
  return text.split(/[。；;!?！？\n]+|\.(?=\s|$)|,(?=\s)/u);
}

function normalizeNoiseUnit(value: string): string {
  return value.replace(/(?<![A-Za-z])db(\(a\)|a)?(?![A-Za-z0-9])/giu, (_unit, weighting: string | undefined) =>
    weighting ? 'dBA' : 'dB',
  );
}

function matchesValue(rule: AttributeRule, value: string): boolean {
  if (rule.value?.test(value)) return true;
  if (!rule.dimensions || !/^[+−-]?\d/u.test(value)) return false;
  const normalized = normalizeNoiseUnit(value);
  return extractQuantities(normalized).some((quantity) =>
    normalized.startsWith(quantity.raw) && rule.dimensions?.includes(quantity.dimension),
  );
}

/** A section title can name the field without asserting a value. */
export function mentionsDocumentField(text: string, fields: readonly SellerDocumentAttribute[]): boolean {
  return fields.some((field) => text.search(ATTRIBUTES[field].label) !== -1);
}

export function hasDocumentAttributeValue(
  clause: string,
  attribute: SellerDocumentAttribute,
): boolean {
  const rule: AttributeRule = ATTRIBUTES[attribute];
  const text = clause.normalize('NFKC');
  for (const match of text.matchAll(rule.label)) {
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    const value = after.replace(/^\s*\(MOQ\)/iu, '').replace(VALUE_PREFIX, '');
    if (matchesValue(rule, value)) return true;

    // Tables can store the unit in the field label or in its own cell.
    const unit = after.match(LABEL_UNIT);
    const cell = unit && after.slice(unit[0].length).match(BARE_CELL);
    if (cell && matchesValue(rule, `${cell[1]} ${(unit[1] ?? unit[2]).trim()}`)) return true;

    const preceding = rule.valueBeforeLabel ? before.match(PRECEDING_DURATION) : null;
    if (preceding && matchesValue(rule, preceding[1])) return true;
  }
  // A physical dimension can nominate a passage in an unknown language.
  // The model still decides its meaning. Do not infer a warranty or lead
  // time from a duration, or efficiency from an arbitrary percentage.
  if (attribute === 'weight' || attribute === 'temperature' || attribute === 'noise') {
    if (text.search(rule.label) !== -1) return false;
    return extractQuantities(normalizeNoiseUnit(text)).some((q) => rule.dimensions?.includes(q.dimension));
  }
  return false;
}
