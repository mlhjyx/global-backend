import { normalizeCompanyName } from '../identity';
import type { BUYER_ROLES } from '../buyer-verification';
import { hasProductTerm } from '../product-intent';
import { SALE_SIGNAL } from './buyer-qualification';

export type BuyerActivity = 'sale' | 'sourcing' | 'integration' | 'use' | 'contract' | 'unknown';

// Determine who is acting separately from what they do. The same agency
// language can support a buying mandate or describe a sale for a supplier.
const MANDATE = /\b(?:on behalf of|on (?:their|his|her|its) behalf|on (?:our |the )?(?:clients?|customers?)['’]s? behalf|na zlecenie|w imieniu|im auftrag|im namen (?:unserer|der)|pour le compte de|por cuenta de|per conto di)\b|受[^，。；]{0,20}委托|受托|采购代理|代采|(?:替|代表|代)(?:客户|买家|供应商|厂家)|に代わって|の代わりに|代理購入|調達代行|(?<!見積)依頼を受け/iu;
const THIRD_PARTY_SALE = /\b(?:on (?:consignment|commission)|sales agents?|as (?:an? |the )?agents? for|consignment sales?|auf kommissionsbasis|en consignation|sold by (?!the (?:box|case|pack|unit|metre|meter|pair|roll|pallet)\b)|third.party (?:vendors?|sellers?)|independent sellers?)\b|寄售|代销|代售|第三方卖家|委託販売|(?<![零无免])佣金/iu;
// A platform acting as a seller of record is different from a link to
// another sales channel. A pricing unit is not the name of a seller.
const MARKETPLACE_OWNER = /\b(?:third.party|independent|multiple) (?:vendors?|sellers?)\b|\b(?:(?:members?|vendors?|sellers?|multi[- ]vendor) marketplace|marketplace for|marktplatz für|place de marché pour)\b|入驻(?:商家|商户|卖家)|第三方卖家|出店者一覧/iu;
const CONDITION = /\b(?:used(?! (?:to|in|for|by|with|as)\b)|second[- ]hand|pre[- ]owned|refurbished|reconditioned|surplus|gebraucht\w*|segunda mano|seconda mano|occasion|usat[oaie]|usad[oa]s?)\b|二手|翻新|中古/iu;
const ENABLES_OTHERS = /\b(?:help|assist|enable|support|allow|teach|train|encourage|advise|invite|let)(?:s|ing)? (?:[\p{L}-]+ ){0,3}(?:dealers?|vendors?|retailers?|others|distributors?|resellers?|partners?|customers?|clients?) (?:to )?(?:sell|buy|distribute|resell|use|source|purchase|procure|market)\b|(?:帮助|支持|协助|教会|允许)(?:其|我们的?)?(?:合作伙伴|客户|经销商|买家)(?:采购|购买|销售|经销|使用)/iu;
// A first-person main clause cannot supply the subject of a relative
// clause. Allow modifiers up to the action without crossing another
// relative, an explicit first-person subject or a conjunction.
const RELATIVE_ACTION = /\b(?:who|which|that)\s+(?:(?!(?:who|which|that|we|our|and|but|or)\b)[\p{L}-]+\s+){0,5}?(?:(?:sell|buy|stock|resell|install)(?:s|ing)?|(?:purchas|procur|sourc|distribut|us|integrat|consum|operat|incorporat|provid|assembl)(?:e|es|ing)|suppl(?:y|ies|ying)|offer(?:s|ing)?)\b/iu;
const COMMISSIONED = /\b(?:appointed|engaged|retained|hired) us as (?:its |their |the )?(?:buying|purchasing|procurement|sourcing) agent for\b|\b(?:hire[ds]?|appoint(?:s|ed)?|engage[ds]?|instruct(?:s|ed)?|commission(?:s|ed)?) us to (?:source|purchase|buy|procure)\b|委托(?:本公司|我司|我们|我方)(?:为[^，。；、]{1,16}?)?(?:直接|统一|集中|批量)?(?:采购|代购|代采|购入)/iu;

// Relative predicates inherit the owner of their antecedent. A
// first-person clause after a parenthesis or conjunction starts afresh.
function outsideRelative(prefix: string): boolean {
  // Use the innermost subject. Earlier predicates such as "we host"
  // cannot own a second business introduced later in the sentence.
  const match = Array.from(prefix.matchAll(new RegExp(RELATIVE_ACTION, 'giu'))).at(-1);
  if (!match) return false;
  const head = prefix.slice(0, match.index).replace(/[,\s]+$/u, '');
  const rest = prefix.slice(match.index + match[0].length);
  if (/\b(?:we|our company) (?:also |directly )?(?:sell|stock|distribute|use|supply|purchase|buy|integrate|procure|source)s?\b/iu.test(rest)) return false;
  if (/^(?:our (?:own )?(?:company|business|shop|store|factory|plant|team)|本公司)$/iu.test(head)) return false;
  const self = /\bwe (?:are|own|operate|run|manage|have) (.+)$/iu.exec(head)?.[1];
  if (!self || /\b(?:for|in|of|with|to|at|by|from|other|another|third[ -]party|partner|clients?|customers?|their)\b|['’]s\b/iu.test(self)) return true;
  return !/^(?:[\p{L}\p{N}-]+ ){0,4}(?:manufacturer|dealer|distributor|wholesaler|supplier|retailer|shop|store|plant|factory|business|company)$/iu.test(self);
}

function commissionedPurchase(clause: string, terms: readonly string[]) {
  const appointment = COMMISSIONED.exec(clause);
  if (!appointment || !clause.slice(0, appointment.index).trim() || !currentBusinessClause(clause) ||
      /(?:安排|联系|协助|帮助|要求|转委托|让|由|自行)/u.test(appointment[0]) ||
      /\b(?:nobody|no one|if|whether|unless)\b|未(?:曾)?委托|没有委托|如(?:果)?[^，。]*委托|并未委托/iu.test(clause)) return false;
  const object = clause.slice(appointment.index + appointment[0].length).trim();
  return object.split(/\s+and\s+|和|及|与|、/iu).some(part => {
    const item = part.trim().replace(/^(?:(?:the|some|new|bulk|custom|high-grade|a batch of|[\d,]+) ){1,3}|^(?:一批|多批|各类|多种|一组|大量|[零一二三四五六七八九十百千万两0-9]+(?:件|套|台|箱|吨|个|只|米|卷))/iu, '');
    return terms.some(term => item.toLowerCase().startsWith(term.toLowerCase()) &&
      hasProductTerm(item, [term]) && directObject(part, term));
  });
}

const BUYING_ACTION = /\b(?:buy|buys|buying|procure|procures|procurement|source|sourcing|purchas(?:e|es|ing)|outsource|outsourcing|tender|beschaffen|einkauf|kaufen|acquistiamo|achetons|compramos)\b|采购|外购|委托生产|外包|招标|购入|购买|代采|購入|調達|買い付け|仕入れ/iu;
const OWN_UNIT = /(?:工場|店舗|部門|部|直営店|ショップ|事業所|サイト|倉庫)$/u;
const AFFILIATED = /(?:提携|委託|加盟|パートナー|顧客|取引先|お客様|広告主|販売代理|会員|出展者|出店者|ユーザー)/u;

function purchasingForClient(clause: string) {
  // Only remove the indirect object from the subject check. The item and
  // purchase verb must still be present in the original, unmodified text.
  return clause.replace(/(?:为|替|代表|代)[^。；，、！？]{0,16}?(?:客户|买家|委托方)(?=(?:直接|统一|集中|批量)?(?:采购|购入|代采))/gu, '');
}

// A venue, route or service provider does not own the verb. Check
// first-person and legal names against the subject-bearing text only.
function actorText(clause: string, companyName?: string) {
  const named = companyName && companyName.trim().length > 2 && hasProductTerm(clause, [companyName])
    ? clause.toLowerCase().replaceAll(companyName.toLowerCase(), '本公司') : clause;
  // Leading first-party shop copy has no preceding external actor.
  if (/^在(?:我们|我司|本公司)的(?:在线|网上|自营)?(?:商城|网店|商店)(?:销售|出售|供应)/u.test(named)) return named;
  return named.replace(/(?:在|通过|从|经由|借助|使用|利用|于)(?:我们|本公司|我司|本店|本厂|我厂)(?:的|运营的|提供的|搭建的|管理的)?(?:线上|在线|交易|电商|网上)?(?:市场|平台|商城|网站|网店|商店|门店|店铺|渠道|仓库|系统|软件|服务)/gu, '')
    .replace(/\b(?:at|in|on|through|via|using|from) (?:our|本公司)(?:['’]s)? (?:[\p{L}-]+ ){0,2}(?:marketplace|shop|store|website|platform|warehouse|facility|system|software)\b/giu, '');
}

function outsideActor(statement: string, companyName?: string): boolean {
  // In a possessive, the head after the owner determines who acted. Use
  // the same checks for a legal name and for a first-person description.
  const name = companyName?.normalize('NFKC').trim().toLowerCase();
  const text = name && name.length > 2
    ? statement.toLowerCase().replaceAll(name, '当社')
    : statement.toLowerCase();
  if (/(?:当社['’]s|our) (?:[\p{L}-]+ ){0,2}(?:partners?|customers?|members?|distributors?|clients?|vendors?|users?|franchisees?) (?:\w+ ){0,3}(?:sell|stock|distribute|source|buy|supply|use|procure|resell)\w*\b/iu.test(text)) return true;
  // The channel operator may be the only reference to the candidate.
  // Check the subject separately from the channel used to sell the item.
  const channel = /(?:通过|经由|借助|在)(?:由)?(?:当社|我们|我司|本公司)(?:所)?(?:运营|管理|搭建|开设)的(?:商城|网店|平台|电商|网上商店)|\b(?:through|via|on|in) our (?:own )?(?:online |web )?(?:shop|store|marketplace)\b/iu;
  for (const sentence of text.split(/[。！？.!?;\n]/u)) {
    const operator = channel.exec(sentence);
    if (operator && !/\bwe\b|当社|我们|我司|本公司/iu.test(sentence.replace(channel, ''))) return true;
  }
  for (const part of purchasingForClient(text).split(/[。！？，,;；、]/u)) {
    // A recipient introduced by 向/给 and a predicative title after 是 do
    // not introduce a new actor. Retain the actor on either side of them.
    const subjects = part
      .replace(/(?:从|向|给|为)[^。；，、]{0,14}?(?:客户|供应商|经销商|批发商|零售商|买家)(?=经销|批发|供应|销售|采购|提供)/gu, '')
      .replace(/(?:我们|本公司|我司|当社)是[^。；，、]{0,10}?(?:经销商|分销商|供应商|代理商)(?=向|给|为|销售|批发)/gu, '');
    if (/(?:的|我司|我们|本公司|本厂|我厂|当社)(?:入驻)?(?:客户|供应商|合作伙伴|广告主|经销商|加盟商|代理商|加盟店|商家)(?:向|在|正|已|从|将|也|通过|负责|采购|销售|批发|经销|使用)/u.test(subjects)) return true;
    // In Japanese は/が/も introduce actors. A bare で or から can express
    // a location, means or source, without changing an explicit subject.
    if (/(?:お客様|顧客|取引先|広告主|代理店|パートナー|委託先|得意先|クライアント|加盟店|会員|出展者|出店者|ユーザー)(?:の[^。、]{1,20})?(?:は|も|が|では)(?:(?:[^。、]{0,18}(?:で|から|にて))?\s*$|[^。、]{0,90}(?:仕入|販売|卸|調達|使用))/u.test(part)) return true;
    // A comma after a topic particle leaves the subject open. In
    // contrast, a complete description of a feature has its own predicate.
    if (!/(?:販売|売っ|卸|調達|購入|仕入|使用|製造|買い付け)|(?:は|が|も)\s*$/u.test(part)) continue;
    for (const match of part.matchAll(/(?:当社|弊社)の([^。、はがも]{1,30}?)(?:では|は|が|も)/gu)) {
      const unit = match[1]!;
      if (/^(?:強み|特徴|特色|方針|魅力)$/u.test(unit)) continue;
      if (AFFILIATED.test(unit) || unit.includes('の') || !OWN_UNIT.test(unit)) return true;
    }
  }
  return false;
}

// A withdrawal applies to the item following the negative predicate.
// "Spare parts for X" and "used X" do not withdraw the offer of new X.
function withdrawnItem(object: string, phrase: string) {
  return object.split(/[,，;；]|\b(?:and|or|but)\b/iu).some(item =>
    hasProductTerm(item, [phrase]) && !/(?:\brent(?:als?|ed)?\b|\blease\b|租赁|出租|レンタル)/iu.test(item) && !CONDITION.test(item) && directObject(item, phrase));
}

// Check the surrounding statement on the original page too. A model can copy a true substring
// while omitting a leading negation. A seller's product list is never itself buyer evidence.
export function buyerStatement(text: string, quote: string, phrase: string, basis?: BuyerActivity, companyName?: string) {
  const at = text.indexOf(quote);
  if (at < 0) return '';
  // Attribution and word boundaries are checked outside the model span.
  // A quote beginning inside direct speech does not identify its speaker.
  const left = text.slice(0, at);
  const right = text.slice(at + quote.length);
  if (/["“„«‹「『‘]\s*$/u.test(left) || /^["“„«‹「『‘]/u.test(quote) ||
      /(?:testimonials?|témoignage|entrevista|advertiser|customer story|客户访谈|客户评价)[^.!?。！？]{0,110}["“„«‹「『‘]/iu.test(quote)) return '';
  if (quote.endsWith(phrase) && /^\p{Dash_Punctuation}\p{L}/u.test(right)) return '';
  const prefix = text.slice(0, at).split(/[。！？.!?;\n]/u).at(-1) ?? '';
  const suffix = /[。！？.!?;]$/u.test(quote) ? '' : text.slice(at + quote.length).split(/[。！？.!?;\n]/u)[0] ?? '';
  const statement = (prefix + quote + suffix).trim();
  if (/(?:去年|往年|过去|曾经|以前).{0,60}(?:今年|现已|目前|现在)(?:只|仅|不再|已停|改为)/u.test(statement)) return '';
  if (/\b(?:says?|said|states?|wrote|claimed|testified|writes?|reported)\s*[:,]\s*["“«]|(?:客户|用户|供应商)(?:表示|说|称)[：:]/iu.test(statement)) return '';
  // An excerpt from somebody else's quotation still starts with "we".
  if (/\b(?:said|stated|claimed|reported|declared|testified|writes?|explained|announced)\b[^.!?]*[,:“"«]\s*["“«]?\s*$/iu.test(prefix)) return '';
  if (/\b(?:testimonials?|quoted?|review|customer (?:says|writes)|statement is (?:false|incorrect))\b[^.!?]*:\s*["“']?\s*$/iu.test(prefix)) return '';
  // Keep qualifiers omitted by a short excerpt, without letting a separate
  // negative statement about some other product invalidate the first one.
  if (/\b(?:myth|false|incorrect) that\b|\b(?:archived|withdrawn|retired|discontinued)\b|过往案例|已撤回|停止经营/iu.test(statement)) return '';
  // Test the actual subject, including words outside a cropped quote.
  // A customer/vendor remains a separate party even when the candidate
  // appears in a possessive, a location or a subordinate relative clause.
  if (outsideActor(statement, companyName) || ENABLES_OTHERS.test(statement)) return '';
  const itemAt = quote.indexOf(phrase);
  if (itemAt >= 0 && outsideRelative(actorText((prefix + quote.slice(0, itemAt)).split(/[。！？.!?;\n]/u).at(-1)!, companyName))) return '';
  if (basis === 'sourcing' && CONDITION.test(statement)) return '';
  if (basis === 'sale' && (MANDATE.test(statement) || THIRD_PARTY_SALE.test(statement) || MARKETPLACE_OWNER.test(statement))) return '';
  // A clipped noun in an unspaced language can change the item itself.
  // Do not accept a substring ending between two Han characters as the
  // complete commercial object. A complete sentence can still be cited.
  if (quote.endsWith(phrase) && /\p{Script=Han}$/u.test(phrase) &&
      /^\p{Script=Han}/u.test(suffix)) return '';
  const next = text.slice(at + quote.length, at + quote.length + 150);
  if (/^\s*[。.!]?\s*(?:correction|retraction|this (?:entire )?(?:range|product|offer|line)|these (?:products|offers))\b[^.!?]{0,65}\b(?:withdrawn|discontinued|no longer)\b/iu.test(next)) return '';
  const correction = next.replace(/^[\s.!?。]+/u, '').split(/[.!?。]/u)[0] ?? '';
  if (withdrawnItem(correction, phrase) &&
      /(?:\b(?:withdrawn|discontinued|no longer|ended|ceased|stopped)\b|已撤销|停止销售|不再)/iu.test(correction)) return '';
  // Check conflicting evidence before any clause may independently pass.
  // A qualifier can refer back to the same item without repeating its name.
  const limitation = /^(?:these|those|they|it|this|available|offered|we only (?:do|provide) this)\b/iu;
  const exclusive = /\b(?:rent(?:al)? only|used only|second[- ]hand only)\b|仅限租赁|仅供展示/iu;
  const agencyOnly = /\bonly (?:do this )?for (?:our )?(?:clients?|customers?)\b/iu;
  if (basis !== 'sourcing' && (agencyOnly.test(statement) || (limitation.test(correction) && agencyOnly.test(correction)))) return '';
  if (exclusive.test(statement) || (limitation.test(correction) && exclusive.test(correction))) return '';
  const denied = /\b(?:(?:cannot|can['’]t|do(?:es)? (?:not|no longer)|do(?:es)?n['’]t|never|no longer) (?:sell|stock|distribute|use|supply|offer|purchase)|(?:are|is) not (?:selling|stocking|distributing|using|supplying|offering|purchasing))\b|不(?:再)?(?:对外|直接|自行|面向市场)?(?:销售|出售|经营|经销|使用|供应|采购)/iu;
  for (const part of [...statement.split(/[,，。;.!?]|(?:\bbut\b|但是)/iu), correction]) {
    if (basis === 'sale' && /\b(?:it|they|these|those) (?:are|is) (?:not|no longer) for sale\b/iu.test(part)) return '';
    const negative = denied.exec(part);
    if (!negative) continue;
    // Negation must apply to this action. Buying for internal use and
    // explicitly declining to resell are compatible observations.
    const negated: BuyerActivity = /\b(?:us(?:e|ing))\b|使用/iu.test(negative[0]) ? 'use' :
      /\bpurchas(?:e|ing)\b|采购/iu.test(negative[0]) ? 'sourcing' : 'sale';
    if (basis && basis !== negated) continue;
    const object = part.slice(negative.index + negative[0].length).trim();
    if (!object || withdrawnItem(object, phrase) || /^(?:(?:it|them|those|these|this|that|any of them)\b|(?:该|此|上述|这些|这种|任何)?(?:整机|主机|设备|该产品|它们|本体)(?:$|[，。！和及与、]))/iu.test(object)) return '';
  }
  if (basis === 'sale') {
    const withdrawal = /\bwe (?:(?:stopped|ceased) (?:selling|distributing|supplying)|no longer (?:sell|supply|distribute|stock|offer))\b|(?:我司|我们|本公司)(?:已停止|不再)(?:销售|供应)/iu;
    for (const line of text.split(/[。！？.!?;\n]/u)) {
      const stop = withdrawal.exec(line);
      if (stop && withdrawnItem(line.slice(stop.index + stop[0].length), phrase)) return '';
    }
  }
  return statement;
}

// A page can describe multiple parties and products. Keep the predicate, its
// subject and the commercial object in one statement. Unsupported syntax
// stays pending rather than being inferred from a product name alone.
export function currentBusinessClause(clause: string): boolean {
  const actors = purchasingForClient(clause).replace(/(?:从|向|给)[^。；，、]{0,14}?(?:客户|供应商|经销商|批发商|零售商|买家)(?=经销|批发|供应|销售|采购|提供)/gu, '');
  return !(
    /\b(?:no longer|never|not(?! only\b)|formerly|ceased|discontinued|used to|might|would|could|plans? to|intends? to|second[- ]hand|pre[- ]owned|previously|nicht|kein(?:e|en|er)?|geen|jamais|non (?:più|siamo|vendiamo)|não|no (?:somos|vendemos)|ya no)\b|不再|不经销|不销售|并非|未曾|从未|曾经|已退出|停止(?:生产|销售|供应|经营)|计划(?:销售|采购)|评估中|停产|二手|当社の(?:広告主|顧客|取引先)|していません|取り扱っていません/iu.test(clause) ||
    /\b(?:ne|n['’])\s*.{0,48}\b(?:pas|plus|jamais)\b|\b(?:case study|customer story|for reference only|how to|technical help|site navigation|sitemap|glossary)\b|客户案例|仅供参考|网站地图/iu.test(clause) ||
    /\b(?:our|their|the|a) (?:customers?|clients?|users?|partners?|suppliers?|competitors?|third part(?:y|ies)) (?:\w+\s+){0,3}(?:sell|buy|use|supply|install|distribute|source|purchase|integrate)\w*\b|(?:客户|合作伙伴|供应商|他们|她们|对方|第三方)(?:正在|已经|主要|负责)?(?:采购|使用|销售|经销|供应|安装)/iu.test(actors)
  );
}

// Evidence must describe the item sold, not a service, manual or accessory
// for that item. Use the approved term, not the model's freely chosen span.
export function directObject(clause: string, term: string): boolean {
  const clean = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const line = clean(clause);
  const product = clean(term);
  if (!product) return false;
  for (let pos = line.indexOf(product); pos >= 0; pos = line.indexOf(product, pos + product.length)) {
    if (/^[a-z0-9]/iu.test(product) && pos && /[\p{Script=Latin}\p{N}]/u.test(line[pos - 1]!)) continue;
    const remainder = line.slice(pos + product.length).replace(/^(?:整机|主机|产品|系列)+/u, '');
    // An unspaced noun may be a modifier of the item actually offered.
    // Require a word boundary or a grammatical connector, including when
    // the model copied the entire statement rather than just the stem.
    if (/[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]$/u.test(product) &&
        /^[\p{Script=Han}\p{Script=Katakana}]/u.test(remainder) &&
        !/^(?:及|与|和|并|等|在|向|给|为|由|可|用于|检查|检测|加工|制作|砌筑|裁成|生产|制造|组装|完成|现货|批发|销售|供应|经销|代理|采购|を|に|が|は|で|と|も|や)/u.test(remainder)) continue;
    // Compare the original token, before punctuation normalization. A
    // hyphen joining a new noun is not a boundary after the target term.
    if (/^\p{Script=Latin}/u.test(product) && clause.split(/(?<=\p{L})\p{Dash_Punctuation}(?=\p{L})/u)
      .slice(0, -1).some(part => (' ' + clean(part)).endsWith(' ' + product))) continue;
    const before = line.slice(0, pos).trimEnd();
    if (outsideRelative(before) && !/\bwhich\b.+\b(?:sells|distributes|supplies|uses)\b/iu.test(before)) continue;
    // A product used by the recipient is not the item shipped to them.
    if (/(?:给|向)[^ ]{0,16}(?:使用|采用|用)$/u.test(before) ||
        /^を(?:使う|使用する|用いる|使っている)[^ ]{1,24}(?:に|へ)/u.test(remainder)) continue;
    const after = line.slice(pos + product.length).replace(/^s\b/u, '').trimStart();
    // A reference object ("belts for machines") is different from the
    // traded object. Include an explicit dealer/contractor declaration.
    const reference = /\b(?:for|about|covering|compatible with|suitable for|designed for|für|pour|para|per|voor|über|sobre|sulle|over)\b(?: [\p{L}\p{N}]+){0,3}$/u;
    if (reference.test(before) &&
        !/\b(?:dealer|distributor|reseller|agent|partner|supplier|händler|fachhändler|vertriebspartner|contractor|installer|tender) (?:for|für)\b/u.test(before)) continue;
    if (/\b(?:alternatives? to|substitutes? for|instead of|rather than|compared (?:to|with)|to (?:fit|carry|protect|support|service|repair|maintain|clean)|on (?:existing|customer supplied))$|用于[^，。]{0,10}$/iu.test(before)) continue;
    if (/\b(?:guide|manual|book|photo|postcards?|parts?|accessories|spares?|repairs?|service|history|training|article|course)s? (?:of|on|in|to|about|for)\b/iu.test(before)) continue;
    if (/^(?:(?:operator |replacement |spare |service )?(?:repair kits?|kits? for|ersatzteile?|zubehör|parts?|manuals?|handbooks?|guides?|training|accessories|repairs?|maintenance|services?)\b|replacement\b|专用|(?:的)?(?:配件|备件|零件|替换|附件|耗材|维修|保养|说明书|防尘罩|保护套|外壳|包装盒)|用の|の使い方)/iu.test(after)) continue;
    if (/(?:に関する|の記事|的配件|维修服务|保养文章)/u.test(after)) continue;
    // A second noun after a preposition can name the equipment served.
    if (/\b(?:sell|supply|stock|distribut\w*)\s+.+\s+of(?:\s+\w+){0,2}$/iu.test(before) &&
        !/\b(?:units?|range|selection|variety|stock|distributors?|suppliers?|brands?|catalogue|line|wholesalers?) of\b/iu.test(before)) continue;
    return true;
  }
  return false;
}

// Applies to both prose and catalogues. These are not new-product
// offers by the site operator, even if they include a checkout action.
function excludedOffer(text: string) {
  return MARKETPLACE_OWNER.test(text) || /^(?:marketplace|marktplatz|place de marché)$/iu.test(text.trim()) || THIRD_PARTY_SALE.test(text) || CONDITION.test(text) || MANDATE.test(text) || ENABLES_OTHERS.test(text) ||
    /\(location\)|\b(?:classifieds|for (?:hire|rent|lease)|rentals?|rent only|lease only|miete|mieten|alquiler|location uniquement|louer|noleggio)\b|出租|租赁|レンタル/iu.test(text);
}

// Ownership may be disclosed above or below the listing, even across
// headings. Condition and rental qualifiers belong to the offer itself.
export function ownedOfferContext(page: string, statement: string): boolean {
  const layout = page.normalize('NFKC').replace(/[^\S\r\n]+/gu, ' ');
  return !!statement.trim() && !excludedOffer(statement) &&
    !MARKETPLACE_OWNER.test(layout) && !THIRD_PARTY_SALE.test(layout) &&
    !/^[ \t]*(?:marketplace|marktplatz|place de marché)[.:：]?[ \t]*$/imu.test(layout);
}

// Quoted first person may belong to a named shop on a hosting site.
// Attribution can be in a heading outside the model's excerpt. Check
// the original layout before any direct or two-page offer can qualify.
export function merchantAttribution(page: string, quote: string): boolean {
  const lines = page.normalize('NFKC').replace(/\s+/gu, gap => /[\r\n]/u.test(gap) ? '\n' : ' ').trim();
  const at = lines.replace(/\n/gu, ' ').indexOf(quote);
  if (at < 0) return false;
  const prefix = lines.slice(0, at).trimEnd().split('\n').at(-1) ?? '';
  const sellerHeading = /(?:^|\s)(?:(?:featured|independent|third.party|participating) )?(?:seller|merchant|vendor|exhibitor|storefront)\s*[:：]\s*\S|(?:入驻商家|入驻商户|商户|参展商|实际销售方|供货方)\s*[:：]\s*\S/iu;
  if (sellerHeading.test(prefix) || sellerHeading.test(quote)) return true;
  // This applies only to statements explicitly covering the whole site.
  return /\b(?:all|every) (?:orders?|offers?|products?|listings?|items?|sales?) (?:are|is) [^.!?\n]{0,72}\bby (?:the |our )?(?:individual|third.party|independent|participating) (?:sellers?|merchants?|vendors?)\b|(?:所有|全部)(?:商品|订单|产品)[^。\n]{0,12}由(?:各|入驻|独立|第三方)?(?:商户|卖家|商家)(?:负责|发货|销售|开票)/iu.test(lines);
}

// Only use an adjacent order control when the intervening lines are fields
// of this item. Whitespace-normalized text alone loses the boundary between
// neighbouring cards. Keep one character per gap to preserve quote offsets.
export function catalogOffer(original: string, quote: string, terms: readonly string[], statement: string): boolean {
  const layout = original.normalize('NFKC').replace(/\s+/gu, gap => /[\r\n]/u.test(gap) ? '\n' : ' ').trim();
  const offset = layout.replace(/\n/gu, ' ').indexOf(quote);
  if (offset < 0) return false;
  // Resolve a delimited card in its original row before considering adjacent
  // lines. A second title is never a continuation of a card.
  const section = layout.slice(offset, offset + quote.length);
  const firstLine = section.split('\n')[0]!;
  const inline = / [|·—•/»›-] /u.test(firstLine);
  const local = inline ? firstLine : section;
  const context = inline ? layout.slice(layout.lastIndexOf('\n', offset - 1) + 1,
    layout.indexOf('\n', offset) < 0 ? layout.length : layout.indexOf('\n', offset)) : statement;
  const startOfLine = layout.lastIndexOf('\n', offset - 1) + 1;
  const endOfLine = layout.indexOf('\n', offset + quote.length);
  const cardContext = inline ? context : layout.slice(startOfLine, endOfLine < 0 ? undefined : endOfLine);
  const priorLine = layout.slice(0, startOfLine).trimEnd().split('\n').at(-1) ?? '';
  if (excludedOffer(priorLine) || /(?:testimonials?|previously sold|archived products|sold by|out of production|不再出售|历史商品)\s*[:：]?$/iu.test(priorLine)) return false;
  if (!currentBusinessClause(cardContext) || !ownedOfferContext(layout, cardContext)) return false;
  const rows = local.split(/\n| [|·—•/»›-] /u);
  if (rows.length > 1 && !hasProductTerm(rows[0]!, terms) &&
      /\b(?:online|store|shop|onlineshop|boutique|tienda|negozio)\b/iu.test(rows[0]!)) rows.shift();
  // Some catalogues repeat the item's code in a field below its title.
  // A code above the title is only usable if this same item repeats it.
  if (rows.length >= 3 && !hasProductTerm(rows[0]!, terms) && hasProductTerm(rows[1]!, terms)) {
    const marker = /\b(?=[A-Z\d-]*\d)[A-Z\d-]{5,}$/iu.exec(rows[0]!)?.[0];
    if (marker && rows.slice(2).some(row => row.endsWith(marker) && /^(?:SKU|Part No|Model)\b/iu.test(row))) rows.shift();
  }
  const title = rows[0]!;
  if (!terms.some(term => hasProductTerm(title, [term]) && directObject(title, term))) return false;
  // A reference to a different business, a how-to or a repair kit cannot
  // become the site's own offer just because there is a price nearby.
  if (/\b(?:customers?|clients?|partners?|guides?|reviews?|manuals?|repair|training|spare parts?|case study|tutorial|accessories|used|rentals?|lease|rental|retired|archived|withdrawn|fulfilled by|third.party seller)\b|客户|维修|教程|配件/iu.test(cardContext)) return false;
  const action = /^(?:add to (?:cart|basket)|buy now|shop now|order online|available to order|in den warenkorb|jetzt kaufen|ajouter au panier|aggiungi al carrello|añadir al carrito|加入购物车|立即购买)[.!]?$/iu;
  const price = /^(?:(?:price|precio|from|unit price|prix(?: ttc)?)\s*:?\s*)?(?:(?:[£€$¥]|&(?:pound|euro);|USD|GBP|EUR)\s*\d[\d,.]*|\d[\d,.]*\s*(?:[£€$¥]|USD|GBP|EUR))(?:\s*(?:(?:ex|inkl?\.?|incl?\.?|zzgl\.?)\s*(?:VAT|tax|MwSt\.?)|each|iva inclus[ao]|iva incluido))?$/iu;
  const code = /^(?:sku|model|modelo|codice|artikel-nr\.?|part no\.?|item no\.?|r[eé]f\.?)\s*[:#-]?\s*[\p{L}\d._/-]+$/iu;
  const identity = /\b(?:sku|model)\s*[:#-]?\s*[\p{L}\d._/-]+|\b[a-z]{1,10}[- ]?\d{2,}[a-z]{0,8}\b/iu;
  if (rows.length === 1) {
    const line = title.split(/[!?;]|\.(?:\s|$)/u)[0]!;
    if (/,\s+\p{L}/u.test(line)) return false;
    return terms.some(term => hasProductTerm(line, [term])) &&
      (identity.test(line) || /[£€$¥]\s*\d/u.test(line)) &&
      /\b(?:add to (?:cart|basket)|buy now|order online|unit price|available to order)\b/iu.test(line);
  }
  let identified = identity.test(title);
  const amount = /^(?:[£€$¥]|&(?:pound|euro);|USD|GBP|EUR)\s*\d[\d.,]*/iu;
  let offered = false;
  for (const row of rows.slice(1)) {
    if (identified && (price.test(row) || (amount.test(row) && /\bcurrent price is\b/iu.test(row)))) return true;
    // Availability may be part of a card but cannot serve as its
    // purchase action. Keep scanning this card for a price or checkout.
    if (/^(?:sofort lieferbar|auf lager|en stock|disponibile|in stock)[.!]?$/iu.test(row)) continue;
    if (action.test(row)) offered = true;
    else if (price.test(row)) { identified = true; offered = true; }
    else if (code.test(row) || /^[a-z]{1,10}-\d{2,}[a-z\d]*$/iu.test(row)) identified = true;
    else return false;
  }
  return offered && identified && (identity.test(title) || rows.some(row => code.test(row) || action.test(row)));
}

// Keep an offer's head noun across the whole coordinated list. In
// "offers calibration of A, B and C" none of the three is the offer.
// Only transparent quantity/range heads can introduce merchandise.
function indirectOffer(items: string, terms: readonly string[]) {
  // Keep external manufacturers and recipients outside the merchandise
  // noun phrase. A list of firms is not a stock list.
  const goods = items.split(/\s+(?:from|for|to|by|supplied by|as (?:an?|the))\s+/iu)[0]!;
  if (/\b(?:suppliers?|manufacturers?|producers?|vendors?|exporters?|distributors?|dealers?|wholesalers?|compan(?:y|ies)|firms?)\b/iu.test(goods)) return true;
  if (/\b(?:directory|directories|listings?)\s+of\b/iu.test(goods)) return true;
  const objects = items.split(/\s+(?:of|on|about|for|concerning|regarding|to)\s+/iu);
  for (const head of objects.slice(0, -1)) {
    if (hasProductTerm(head, terms)) return false;
    if (!/\b(?:range|selection|variety|stock|brands?|catalog(?:ue)?|assortment|discounts?|line|collection|series|units?|sets?|packs?)$/iu.test(head)) return true;
  }
  return false;
}

// Product lists often have a single governing subject and verb. Keep
// the governed list intact, but do not carry it across a new sentence,
// a third-party attribution, or a service for the product.
function ownedRange(statement: string, terms: readonly string[], companyName?: string) {
  if (outsideActor(statement, companyName)) return false;
  for (const part of statement.split(/[。！？!?;\n]|\.(?:\s|$)/u)) {
    const line = part.trim();
    if (!currentBusinessClause(line) || excludedOffer(line)) continue;
    const subject = actorText(line, companyName);
    if (/\bSKU\b/iu.test(line)) continue; // The SKU path requires a corresponding offer.
    const offer = /^(?:our (?:wholesale |retail |online )?(?:catalogue|catalog|shop|store|product range) (?:includes|lists|offers|features)|(?:we are|本公司 (?:is|are)) (?:(?:an?|the) )?(?:(?:established|authori[sz]ed|leading|certified|wholesale) )?(?:suppliers?|distributors?|dealers?) (?:of|for)|da noi (?:puoi|potete) trovare (?:tutta )?la gamma di)\s+(.+)$/iu.exec(subject);
    const collection = /^our (?:[\p{L}-]+ ){0,2}(?:range|collection|selection) of (.+?) (?:is|are) (?:available to order|on sale)\b/iu.exec(subject);
    const items = offer?.[1] ?? collection?.[1];
    // A directory sells listings, not the products of its members.
    if (!items || indirectOffer(items, terms) || /\b(?:manufacturers?|suppliers?|dealers?|vendors?|providers?|distributors?|directories|consulting|consultancy|advice|support|courses?|training|guides?)\b/iu.test(items) || /\b(?:for|about|without|compatible with|replacement|except|excluding|but|by|who|that|which|they|only our own|manufactured in.house|parts?|repairs?|accessories|manuals?|services?)\b/iu.test(items)) continue;
    if (items.split(/,|\band\b/iu).some(item => terms.some(term =>
      hasProductTerm(item, [term]) && directObject(item, term)))) return true;
  }
  return false;
}

// An explicitly excluded condition applies to both a first-person and
// a legal-name subject. Scope each veto to the relevant activity.
export function eligibleActivityContext(statement: string, basis: BuyerActivity) {
  if (basis === 'sale' && (excludedOffer(statement) ||
      /\b(?:de segunda mano|usad[oa]s?|aluguer|aluguel)\b|本厂自产|本公司自产/iu.test(statement))) return false;
  if (basis === 'integration' && /\b(?:fornit[ei] dal cliente|dal cliente|per clienti)\b|お客様|客先|受託|予定|ません|ない/iu.test(statement)) return false;
  return true;
}

// Keep the subject of a new sales predicate separate from the preceding
// offer. Bare coordinated verbs share a subject and stay together.
function saleClauses(statement: string, terms: readonly string[]) {
  // A relative pronoun ends the subject search: in "A and B which
  // offer ...", B is still an object of the earlier verb. An ampersand
  // can instead join words in a single subject, as in "A & B sells ...".
  // A direct object can open with a quote or bracket. List punctuation
  // and examples such as "(including ...)" continue the existing offer.
  const newSubject = /\band\s+(?!(?:also\s+)?(?:sells?|resells?|offers?|suppl(?:y|ies)|stocks?|distributes?|provides?)\b)(?=((?:(?!(?:and|but|that|which|who)\b)[\p{L}\d'’&-]+\s+){1,6}(?:sells?|resells?|offers?|suppl(?:y|ies)|stocks?|distributes?|provides?))\s+(?:[\p{Ps}\p{Pi}"']+\s*)?(?!(?:and|or|including|such\s+as)\b)[\p{L}\p{N}])/giu;
  // A destination can follow a modified product name. Otherwise require
  // the full noun, not a suffix of "UK Medical supplies". A second named
  // object belongs to the new seller even if the whole head coincides.
  const supplies = terms.filter(term => /\S\s+supplies$/iu.test(term));
  return statement.replace(newSubject, (and: string, head: string, offset: number) => {
    const nouns = supplies.filter(term => hasProductTerm(head, [term]));
    if (!/\bsupplies$/iu.test(head) || !nouns.length) return '; ';
    const tail = statement.slice(offset + and.length + head.length).split(/[,.;!?。！？；\n]|\b(?:and|or)\b/iu, 1)[0]!;
    if (hasProductTerm(tail, terms)) return '; ';
    return /^\s+(?:across|throughout|in|at|to|for|from|on|with|by|through)\s+/iu.test(tail) ||
      nouns.some(term => hasProductTerm(term, [head])) ? and : '; ';
  })
    .split(/[。！？!?;；\n]|\.(?:\s|$)/u)
    .map(part => coordinatedSale(part.trim(), terms)).join('; ');
}

// Project only an adjacent pair of verbs onto the sale. The confirmed item
// must start their shared object. A service on a different item, a third
// party or a later predicate cannot supply that object. Keep the source
// quote intact for attribution, negation and offer restrictions.
function coordinatedSale(statement: string, terms: readonly string[]) {
  const pair = /^(we|our (?:company|shop|store)) (?:also )?(sells?|suppl(?:y|ies)|distributes?|services?|repairs?|maintains?) and (?:also )?(sells?|suppl(?:y|ies)|distributes?|services?|repairs?|maintains?) /iu.exec(statement);
  if (!pair) return statement;
  const service = /^(?:service|repair|maintain)/iu;
  const reversed = service.test(pair[2]!);
  if (reversed === service.test(pair[3]!)) return statement;
  const object = statement.slice(pair[0].length);
  if (/\bonly (?:rent|lease) (?:them|it|these|those)\b/iu.test(object)) return '';
  if (reversed) {
    // Keep existing sale-last coverage, except for a component of another item.
    const [head, rest] = object.split(/\s+with\s+/iu);
    return rest && !hasProductTerm(head!, terms) && hasProductTerm(rest, terms) ? '' : statement;
  }
  const item = object.replace(/^(?:the |our |new ){1,2}/iu, '').toLowerCase();
  return terms.some(term => item.startsWith(term.toLowerCase()) && hasProductTerm(item, [term]))
    ? pair[1] + ' ' + pair[2] + ' ' + object : statement;
}

export function buyerActivitySupported(statement: string, terms: readonly string[],
  basis: BuyerActivity | undefined, companyName?: string,
  source?: { original: string; quote: string; role: typeof BUYER_ROLES[number] }): boolean {
  if (!basis || basis === 'unknown') return false;
  if (!eligibleActivityContext(statement, basis)) return false;
  if (source && companyName && terms.length === 1) {
    const local = namedProductActivity(source.original, source.quote, terms[0]!, companyName, source.role, basis);
    if (local !== undefined) return local;
  }
  const predicates = basis === 'sale' ? saleClauses(statement, terms) : statement;
  if (basis === 'sale' && ownedRange(predicates, terms, companyName)) return true;
  // In an ordered purchase and resale, the second clause may omit the
  // purchased item. Bind the target to the first verb, never to a recipient
  // or to a second object introduced after the comma.
  if (basis === 'sale' && /购入|采购|仕入れ/u.test(statement) && !outsideActor(statement, companyName)) {
    for (const sentence of statement.split(/[。！？.!?;\n]/u)) {
      if (!currentBusinessClause(sentence)) continue;
      const [purchase, sale] = sentence.split(/[，,、]/u);
      if (!purchase || !sale) continue;
      const zh = /(?:我们|我司|本公司)[^，,。]{0,24}?(?:购入|采购)(.+)$/u.exec(purchase);
      if (zh && /^(?:再|然后|并)?(?:批发|分销|转售|销售)给/u.test(sale)) {
        const item = zh[1]!.replace(/(?:整机|主机|产品|系列)$/u, '');
        if (terms.some(term => item.endsWith(term) && hasProductTerm(item, [term]) && directObject(item, term))) return true;
      }
      const ja = /(?:当社|当店|弊社)(?:は|が|では)([^を、]+)を(?:[^を、]{1,20}から)?仕入れ$/u.exec(purchase);
      if (ja && /^[^をはがも、]{0,25}(?:販売|卸し|卸売)/u.test(sale) &&
          terms.some(term => ja[1]!.endsWith(term) && hasProductTerm(ja[1]!, [term]) && directObject(ja[1]!, term))) return true;
    }
  }
  // Only the immediately preceding sentence may provide the object of a
  // first-party pronoun. Never carry a product across an intervening noun.
  if ((basis === 'use' || basis === 'sale' || basis === 'integration' || basis === 'contract') && currentBusinessClause(statement)) {
    const sentences = statement.split(/(?:[.!?]\s+|[。！？])/u);
    const [object, action] = sentences.map(part => part.trim());
    if (object && action && terms.some(term => hasProductTerm(object, [term]) && directObject(object, term))) {
      if (basis === 'use' && !outsideActor(statement, companyName)) {
        // The named plant must buy this exact article and then use it
        // on its own line. A destination at a customer's site is not enough.
        const purchase = /^our (?:own )?(?:factory|plant|foundry|mill|workshop) (?:buys|purchases|sources) (.+)$/iu.exec(object);
        if (purchase && terms.some(term => term.toLowerCase() === purchase[1]!.toLowerCase()) &&
            /^we (?:install|fit|use|consume|process) them (?:in|on|at) our own (?:[\p{L}-]+ ){0,2}(?:lines?|factory|plant|production|workshop)\b/iu.test(action)) return true;
        const order = /^(?:本厂|我厂|本公司|我们)(?:每[周月年]|定期|直接|批量)?(?:采购|购入|购买)(.+)$/u.exec(object);
        const use = /^(?:车间|我们|本厂|我厂)(?:把|将)(?:这批|该批|这些|上述)([^，。]{1,20}?)(?:装上|送入|装入|用于|用在|投入)(?:本厂|我厂|自有|我们的)/u.exec(action);
        if (order && use && order[1]!.endsWith(use[1]!) && terms.includes(order[1]!)) return true;
      }
      const owned = /^(?:our (?:new |wholesale |retail )?(?:range|catalogue|catalog|line|selection)(?:\s*:| (?:includes|features|contains)\b)|notre (?:gamme|collection) comprend\b|nossa (?:linha|gama) inclui\b|la nostra gamma comprende\b)/iu;
      const resale = /^(?:we (?:(?:buy|source) (?:them|these) (?:directly )?from [^.;!?]{1,50} and )?(?:resell|sell|supply|distribute|offer) (?:them|these (?:products|items|models))\b|nous les (?:vendons|revendons|distribuons)\b|nós (?:as|os) compramos e revendemos\b|(?:li|le) acquistiamo e (?:li|le) rivendiamo\b)/iu;
      const bought = /^(?:we (?:buy|purchase|source)|nous achetons|wir kaufen)\b/iu;
      const used = /^(?:we (?:use|process|consume) (?:them|these products)\b|nous les (?:utilisons|transformons)\b|wir (?:verwenden|nutzen) sie\b|diese (?:verwenden|nutzen) wir\b)/iu;
      const integrated = /^(?:wir integrieren sie in|we (?:integrate|incorporate|assemble|fit) (?:them|these (?:items|parts|components)) (?:into|in|to))\b/iu;
      const contracted = /^we (?:install|commission) (?:them|these (?:products|units)) (?:for|at|in)\b/iu;
      if (basis === 'sale' && owned.test(object) && resale.test(action)) return true;
      if (bought.test(object) && ((basis === 'use' && used.test(action)) ||
          (basis === 'integration' && integrated.test(action)) || (basis === 'contract' && contracted.test(action)))) return true;
    }
  }
  // A commission explicitly assigns the action to its recipient. Do
  // not fall through to a looser clause match for an unrelated object.
  if (basis === 'sourcing' && COMMISSIONED.test(statement)) {
    // Keep independent statements available. An unrelated mandate may
    // not turn a different purchase into agency work.
    return statement.split(/[。！？.!?;\n]|,\s+(?:and )?(?=we\b)/iu).some(sentence =>
      COMMISSIONED.test(sentence) ? commissionedPurchase(sentence, terms) :
        roleSupported('trading_agent', sentence, basis) && buyerActivitySupported(sentence, terms, basis, companyName));
  }
  // Omitted subjects may be carried within a purchase sentence only when
  // the leading clause names the agent and explicitly accepts a mandate.
  if (basis === 'sourcing') {
    for (const sentence of statement.split(/[。！？.!?;\n]/u)) {
      if (!MANDATE.test(sentence) || !currentBusinessClause(sentence)) continue;
      const [agent, purchase] = sentence.split(/[，、,]/u);
      if (!agent || !purchase || !MANDATE.test(agent) || !/(?:我们|我司|本公司|当社は|弊社は)/u.test(agent)) continue;
      if (/(?:客户|商家|他们|顾客|供应商|店舗|お客様|取引先)(?:自行|直接|负责|が|は|も)|(?:由|让|请|要求).{1,16}(?:采购|购买)/u.test(purchase)) continue;
      if (BUYING_ACTION.test(purchase) && terms.some(term =>
        hasProductTerm(purchase, [term]) && directObject(purchase, term))) return true;
    }
  }
  const clauses = predicates.replace(/\bnot only\b(.+?)\bbut also\b/giu, '$1 and ').split(/[。！？!?;；\n]|\.(?:\s|$)|,\s*(?:and|or)\s+|\b(?:whereas|while|but|however|although|and (?=we |they |our |publish|provide|(?:(?:\p{L}+ly|also) ){0,3}(?:repair|service|rent|maintain)\b)|und (?=wir |sie |unsere |beraten|berichten|reparieren|vermieten|veröffentlichen)|et (?=nous |ils |elles |nos |publions|réparons|louons)|y (?=publicamos)|e (?=pubbli|publica)|en (?=wij |schrijven))\b|，|,(?=\p{Script=Han})|但(?:是)?|而(?=我们|客户)|并(?:发布|介绍)|、/iu);
  return clauses.some(raw => {
    const clause = raw.trim();
    if (!clause || !currentBusinessClause(clause)) return false;
    // When a full article and a shorter form overlap, do not let the short
    // form evade the qualifier governing the complete noun phrase.
    const hits = terms.filter(t => hasProductTerm(clause, [t]));
    const bound = hits.filter(t => !hits.some(longer => longer.length > t.length && hasProductTerm(longer, [t])));
    if (!bound.length) return false;
    const unit = /(?:当社|弊社)の([^。、はがも]{1,24}?)(?:では|から|にて|は|が|も|で)/u.exec(clause)?.[1];
    const operatingUnit = !!unit && !AFFILIATED.test(unit) && !unit.includes('の') && OWN_UNIT.test(unit);
    const subjects = actorText(clause, companyName);
    const firstPerson = /\b(?:we|wir|nous|somos|siamo|wij|jesteśmy|vendemos|vendiamo|distribuimos|integramos|fornecemos|utilizamos|compramos|instalamos|prowadzimy)\b|\b(?:our|notre|unsere|onze) (?:company|business|stores?|shop|plant|factories|factory|production|own|assembly|products?|range|team|group|procurement|purchasing|municipal|city|firma|société|entreprise|bedrijf)(?!\p{L})|\bour (?:\p{L}+ ){1,2}(?:shop|store|company|factory|plant|business)\b|我们|本公司|我司|我厂|本厂|本店|(?:当社|弊社|当店)(?:グループ)?(?:[はがで]|にて)/iu.test(subjects);
    const legalName = companyName && normalizeCompanyName(companyName);
    const ownName = !!companyName && companyName.trim().length > 2 &&
      (!!legalName && legalName.includes(' ') &&
        normalizeCompanyName(subjects).startsWith(legalName + ' ') &&
        /\b(?:is|are|supplies|sells|distributes)\b/iu.test(clause.slice(legalName.length).trimStart().split(' ')[0]!));
    const passiveProduction = /\bour\b[^.!?;]{1,60}\b(?:is|are) (?:fitted|assembled|built|equipped|manufactured) with\b/iu.test(clause);
    const actor = firstPerson || operatingUnit || ownName || passiveProduction ||
      /^(?:(?:en|in) (?:[\p{L}-]+ ){1,3})?(?:(?:nós )?distribuímos|disponemos de|commercializziamo|distribuiamo|forniamo|offriamo|proponiamo|nous proposons|suministramos)\b/iu.test(clause);
    if (/\b(?:recommend|advise|invite|encourage|teach|ask)\b.{0,60}\b(?:to|that|who)\b/iu.test(clause)) return false;
    let objectClause = clause;
    if (basis === 'sale') {
      if (/^our (?:sister|parent|partner) company\b/iu.test(clause)) return false;
      // Each sales predicate governs its own items. A related service
      // elsewhere on the page cannot veto or establish the offer.
      // Do not borrow an earlier sale or a company role when an
      // intervening service predicate governs the named object.
      const actions = Array.from(clause.matchAll(/(?<service>维修|维保|修理|保养|出租|\b(?:repairs?|services?|maintains?|rents?)\b)|经销|批发|分销|转售|销售|供应|零售|\b(?:sells?|suppl(?:y|ies)|stocks?|distributes?|resells?|offers?)\b/giu));
      if (actions.some((action, index) => action.groups?.service &&
          hasProductTerm(clause.slice(action.index + action[0].length, actions[index + 1]?.index), bound))) return false;
      const offers = clause.split(/\band\s+(?=(?:also )?(?:retail|wholesale|offers?|sells?|supply|supplies|stocks?|keeps?|provides?|distributes?|lists?|features?|includes?|carry|carries|retails|wholesales)\b)/iu);
      const head = offers[0]!.trim();
      const firstParty = /\bwe\s+(?:also\s+)?(?:offer|sell|supply|stock|provide|distribute|list|feature|include|carry|retail|wholesale)\s+(.+)/iu.exec(head);
      const primary = firstParty || /\b(?:lists?|includes?|features?|offers?|stocks?|provides?|sells?|supply|supplies|distributes?|carry|carries|retails|wholesales)\s+(.+)/iu.exec(head);
      // A conjunction still inside a service-led head has no verified
      // subject for the later sale. Shared verbs were separated above.
      if (primary && /\b(?:services?|repairs?|maintains?)\b.+\band\b/iu.test(head.slice(0, primary.index))) return false;
      // A merchant declaration governs its own product list even when
      // a second sales verb takes a different object.
      const declaration = /^(we) are (?:(?:an?|the) )?(?:(?!(?:of|for|with|at|to|by|and|the|a|an)\b)[\p{L}-]+ ){0,3}(?:distributors?|dealers?|suppliers?) (?:of|for) (.+)$/iu.exec(head);
      const merchantObject = (value: string) => {
        const object = value.replace(/^(?:direct(?:ly)? |wholesale )?to [^:]+:\s*/iu, '');
        return !indirectOffer(object, bound) && bound.some(term =>
          hasProductTerm(object, [term]) && directObject(object, term));
      };
      // A second predicate can share an explicit first-party subject,
      // but cannot inherit it through a relative clause or change of actor.
      // Listing a product is not the same action as trading it.
      if (offers.length > 1 && declaration && merchantObject(declaration[2]!)) return true;
      if (primary && merchantObject(primary[1]!)) {
        objectClause = head;
      } else if (offers.length > 1) {
        const subject = declaration ?? /^(we|our (?:company|store|shop))\s+(?:also\s+)?(?:offers?|sells?|supply|supplies|provides?|services?|repairs?|maintains?|stocks?|distributes?)\b/iu.exec(head);
        if (!subject || offers.length !== 2 || outsideRelative(head) ||
            /\b(?:who|that|which|they|them|whose|customers?|partners?|clients?|dealers?|vendors?)\b/iu.test(declaration?.[2] ?? head)) return false;
        const next = offers[1]!.trim().replace(/^also\s+/iu, '');
        const predicate = /^(retail|wholesale|offers?|sells?|supply|supplies|stocks?|distributes?|carry|carries|retails|wholesales)\s+(.+)$/iu.exec(next);
        if (!predicate || !merchantObject(predicate[2]!)) return false;
        if (/^(?:retail|wholesale)$/iu.test(predicate[1]!) && !hasProductTerm(head, bound)) return false;
        objectClause = subject[1] + ' ' + next;
      } else if (primary && hasProductTerm(primary[1]!, bound)) return false;
    }
    if (!bound.some(term => directObject(objectClause, term))) return false;
    if (basis === 'sale') {
      // A first-party offer heading is a complete declaration. Avoid
      // transferring a third party's sale or a request for guidance.
      if (/^(?:[\p{L}\d-]+ ){1,10}for sale[.!]?$/iu.test(clause) &&
          !/\b(?:customers?|clients?|partners?|how|where|find|looking|posted|other|advertis\w*|listings?|auctions?|review|guide)\b/iu.test(clause)) return true;
      // A recipient's trade designation is not a sales predicate. Use
      // the same subject text for trade titles and generic sale signals.
      // A product can itself "offer" a feature. When the product
      // precedes the relative predicate, require the sale in the main
      // clause. A shop "which sells" the product keeps its predicate.
      const relative = RELATIVE_ACTION.exec(objectClause);
      const main = relative && objectClause.slice(0, relative.index);
      const seller = (main && hasProductTerm(main, bound) ? main : objectClause)
        .replace(/(?:给|为|向|替)[^，,。；;]{0,12}?(?:经销商|分销商|代理商|批发商|零售商)/gu, '')
        .replace(/\b(?:for|to|from|by)\s+(?:[\p{L}-]+\s+){0,4}(?:distributors?|wholesalers?|dealers?|retailers?|resellers?|stockists?|suppliers?|agents?)\b/giu, '');
      const trade = /\b(?:certified agents?|suppliers?|wholesal(?:e|ers?)|retailers?|resellers?|distributors?|stockists?|authori[sz]ed dealers?|distributeurs?|distribuidor(?:es)?|(?:fach)?händler|grossisti|distributori|fornitore|dystrybutorem)\b|经销商|分销商|販売店/iu.test(seller);
      if (!actor && !(trade && /^(?:as (?:an? |the )?|authori[sz]ed |official |exclusive |leading |the (?:premier|leading|exclusive) )/iu.test(seller))) return false;
      return trade || SALE_SIGNAL.test(seller) ||
        /\b(?:offers?|provides?|retails|wholesales|launched (?:a |our )?(?:whole )?new (?:range|line) of|revendemos|revendons|führen|vendons|vente|distribuímos|disponemos de|commercializziamo|distribuiamo|forniamo|offriamo|proponiamo|proposons|suministramos|vendemos|distribuimos|vertrieb|vertreiben|verkaufen|bieten|liefern|verkopen|vendita|vendiamo|fornecemos)\b|sprzedaż|经销|分销|批发|销售|供应|零售|販売|卸売|卸して/iu.test(seller);
    }
    if (!actor) return false;
    if (basis === 'sourcing') return BUYING_ACTION.test(clause);
    if (basis === 'contract') return /\b(?:epc|contractors?|contracted|install(?:s|ing|ers?)?|commission(?:ing)?|project developers?|installieren|installons|installiamo)\b|总包|承包|工程交付|负责安装|承接/iu.test(clause);
    if (basis === 'use') return /\b(?:use|uses|using|operate|operates|employ|consume|equipped with|verwenden|nutzen|utilisons|utilizziamo|utilizamos)\b|使用|采用|自用|消耗|配备|(?:工厂|生产线|本厂|车间)用|を(?:原料|材料)として使/iu.test(clause);
    return /\b(?:fit(?:ted|ting)?|install(?:ed|ing)?|integrat(?:e|ed|es|ing)|integrieren|integramos|installa|incorporat(?:e|ed|es|ing)|assembl(?:e|es|ed|ing)|convert|process|einbauen|verbaut|installieren|intégrons|installons|instalamos)\b|装配|配套|集成|安装|加工/iu.test(clause);
  });
}

// Check attribution on the source as well as on an excerpt. A heading
// can identify the speaker of both the introduction and the order.
export function hostedPurchase(page: string, quote: string): boolean {
  const at = page.indexOf(quote);
  if (at < 0) return true;
  const before = page.slice(0, at);
  return /\b(?:case stud(?:y|ies)|(?:client|customer|merchant|member|vendor|buyer) (?:profile|story|spotlight|testimonial)|guest post)\b|客户(?:故事|案例|访谈|自述)|商户介绍|会员风采/iu.test(before + quote);
}

// Only the operator's own business can identify a role. A beneficiary,
// upstream source or end market is not part of that identity.
function operatorBusiness(text: string): string {
  // Preserve copular 为 and dates. Stop at actual service recipients.
  if (/(?:我们|我司|本公司)(?:服务|承接|负责)|(?:运维|审计|保洁)服务|为[^，。]{1,32}提供/u.test(text)) return '';
  const owner = text.replace(/从\s*\d{4}\s*年(?:起|开始)?/gu, '').split(/\b(?:for|on behalf of|from|to suit|to fit|serving|supporting)\b|(?:专门)?为(?=[^，。,]*(?:采购|代购|经营|服务))|向|从|给/iu)[0]!.trim();
  if (/\b(?:association|coalition|pool|syndicate|franchise network|directory|portal|platform|marketplace|agency|project management|consult\w*|magazine|advertis\w*|software|forum|website)\b|平台|协会|名录|软件|广告|咨询|代运营/u.test(owner.toLowerCase())) return '';
  return owner;
}

export function attributedPurchase(page: string, quote: string, terms: readonly string[],
  role: typeof BUYER_ROLES[number], basis: BuyerActivity, companyName: string): boolean {
  if (!terms.length || (basis !== 'sourcing' && basis !== 'contract')) return false;
  if (hostedPurchase(page, quote)) return false;
  const boundary = /[。！？;\n]|[.!?](?:\s|$)/u;
  const preceding = page.slice(0, page.indexOf(quote)).trimEnd();
  const previous = /[。！？.!?]$/u.test(preceding)
    ? preceding.slice(0, -1).split(boundary).at(-1)?.trim() : undefined;
  const sentences = quote.split(boundary).map(part => part.trim()).filter(Boolean);
  const own = /^(?:we (?:are|run|operate|own|manage|sell|deliver|produce|manufacture|act)\b|at our\b|our company\b|(?:我们|本公司|我司|本厂|我厂))/iu;
  const delegated = /\b(?:their|hired by|on behalf of|(?:customer|client|owner|member|partner)s?(?:['’]s?)? (?:account|budget|funds?|shops?)|(?:for|(?:ordered|purchased|procured|bought|paid for) by) (?:the |our |independent )?(?:clients?|customers?|retailers?|members?|partners?|owners?)|listing fee)\b|客户自行|客户总部|受托|受.{1,20}委托|(?:为|替|代表).{1,12}(?:代购|采购|订购)/iu;
  for (const [index, line] of sentences.entries()) {
    if (!currentBusinessClause(line) || outsideActor(line, companyName)) continue;
    const target = terms.find(term => hasProductTerm(line, [term]) && directObject(line, term));
    if (!target) continue;
    const identity = index ? sentences[index - 1] : previous;
    const name = companyName.trim();
    const named = identity && name.length > 2 && identity.toLowerCase().startsWith(name.toLowerCase()) &&
      /^(?:\s+(?:is|runs|operates|owns|manages|sells|delivers|produces|manufactures)\b|\s*(?:是|在|经营|主营|设有|运营))/iu.test(identity.slice(name.length));
    const trusted = identity && identity.length <= 240 && (own.test(identity) || named) && currentBusinessClause(identity) &&
      !outsideActor(identity, companyName) ? identity : '';
    if (role === 'trading_agent') {
      // A mandate requires an external principal and an order made for
      // that principal. An internal purchasing policy proves neither.
      if (/^we act for .+?\b(?:purchasing|procurement|sourcing) mandates?\b/iu.test(trusted) &&
          /\bwe (?:source|purchase|procure)\b/iu.test(line) &&
          /\bplace (?:purchase )?orders? in (?:each |our |the )?(?:client|customer|principal)s?['’]s? name\b/iu.test(line) &&
          buyerActivitySupported(line, [target], 'sourcing', companyName)) return true;
      continue;
    }
    if (delegated.test(line) || MANDATE.test(line) || COMMISSIONED.test(line)) continue;
    if (/\b(?:for (?:participating|affiliated|franchisee|member|independent)\b|(?:on|from|using) (?:the )?(?!our )[\p{L}-]+ (?:account|funds)|consulting team|software portal)\b|(?:替|帮|受托|代表|为入驻)[^，。]{0,20}(?:采购|购买|代购)/iu.test(line)) continue;
    const business = operatorBusiness(named ? trusted.slice(name.length) : trusted);
    if (['retail_private_label', 'ecommerce_seller', 'distributor'].includes(role) &&
        /\b(?:staff|employee|internal use|own consumption|our (?:[\p{L}-]+ ){0,3}(?:factory|plant|mill))\b|员工|内部自用|本厂自用/iu.test(line)) continue;
    if (role === 'project_contractor' && (!identity || business)) {
      const selected = /^(?:for [^,;]{1,45}? )?our (?:engineers|team|project managers) (?:size|select|specify) (?:the )?(.+?) and our (?:[\p{L}-]+ ){0,2}(?:team|office|department) (?:buys|purchases|procures|orders) them\b/iu.exec(line);
      if (selected && hasProductTerm(selected[1]!, [target]) && directObject(selected[1]!, target) &&
          /\bprojects?\b/iu.test(business + ' ' + line)) return true;
    }
    if (basis === 'contract' || !business || !roleSupported(role, business, basis)) continue;
    const team = /^our (?:[\p{L}-]+ ){0,3}(?:office|department|team|division) (?:buys|orders|sources|purchases|procures) (.+)$/iu.exec(line);
    const branch = /(?:^|[,，])(?:总部|采购部|采购团队|采购中心|(?:本馆|本院|本校|本公司|本厂|我司)(?:行政|后勤|物资|采购)部)[^，,。]{0,20}?(?:采购|购买|订购)([^，,。]+)/u.exec(line);
    const mill = role === 'converter_processor' && /^our mill (?:buys|orders|sources|purchases|procures) (.+)$/iu.exec(line);
    const direct = team?.[1] ?? branch?.[1] ?? (mill && mill[1]);
    if (direct) {
      if (/\b(?:clients?|customers?|partners?|suppliers?|members?)\b|客户|合作方|校方|商户|对方/iu.test(line.slice(0, line.indexOf(direct)))) continue;
      if (hasProductTerm(direct, [target]) && directObject(direct, target)) return true;
      continue;
    }
    if ((own.test(line) || /^we (?:buy|order|purchase|source|procure)\b/iu.test(line)) &&
        buyerActivitySupported(line, [target], basis, companyName)) return true;
  }
  return false;
}

// Where two roles share an action (e.g. public and private procurement), the
// source must also support the distinguishing part of the asserted role.
export function roleSupported(role: typeof BUYER_ROLES[number], statement: string, basis: BuyerActivity) {
  // The commissioning party's industry does not classify its agent.
  if (basis === 'sourcing' && role !== 'trading_agent' && (COMMISSIONED.test(statement) ||
      MANDATE.test(statement) || /\b(?:hired|engaged|appointed|commissioned) by\b/iu.test(statement))) return false;
  if (basis === 'sourcing' && role !== 'trading_agent') {
    // Exclude the trade of the supplier and the type of the recipient.
    statement = statement.replace(/\bab werk\b/giu, '').replace(/(?:从|向|为|给)[^，,。]{1,20}?(?=(?:批量|直接|定期|统一)?(?:采购|购入|购买|提供|订购))/gu, '')
      .replace(/\b(?:negotiate )?factory prices?\b|\bto fit\b/giu, '')
      .replace(/\bfrom [^.,;]+?(?= for |[.,;]|$)/giu, '')
      .replace(/\bfor (?!resale|distribution|retail\b|our\b|commercial use\b|[^.,;]*\b(?:projects?|at our|in our)\b)[^.,;]+/giu, '');
    if (role === 'retail_private_label') statement = statement.replace(/\bonline (?:shops?|stores?)\b/giu, '');
    if (role === 'end_user_factory' && /(?:拉伸|成形|挤压|轧制)/u.test(statement) && !/工厂|本厂|车间|生产线/u.test(statement)) return false;
  }
  switch (role) {
    case 'institution_public':
      if (/\b(?:for|to|on behalf of) (?:a |the )?(?:public |municipal )?(?:hospital|school|university|government|council)\b/iu.test(statement)) return false;
      return /\b(?:public|publicly funded|municipal|government|state|council|authority|public tender|school|university|hospital)\b|公共|政府|市政|医院|大学|学校|公益机构|图书馆/iu.test(statement);
    case 'trading_agent':
      // Keep the subject of a mandate until the buyer is explicitly
      // restated. Inspection and purchasing may share the same agent.
      if (/\b(?:we|our company|our (?:\w+ ){0,2}(?:office|team|department))\b[^.!?;]*\bto (?:\w+ ){1,6}and act as\b|\bon our behalf\b/iu.test(statement)) return false;
      if (statement.split(/[。.!?;；]|[,，]\s*(?=(?:and )?we\b|我司|本公司|我们)|\band (?=we\b|act as (?:an? |the )?(?:agent|broker)\b)/iu).some(part =>
        /(?:我们|本公司|我司|我方|本厂|我厂)[^受，,。]{0,8}委托(?!本公司|我司|我们|我方).+?(?:采购|代购|代采|购入|购买)|\b(?:we|our company|our (?:[\p{L}]+ ){0,2}(?:team|office|department)) (?:[\p{L}]+ ){0,3}(?:retain(?:s|ed)?|hire[ds]?|appoint(?:s|ed)?|engage[ds]?|instruct(?:s|ed)?|ask(?:ed)?|commission(?:s|ed)?)\b.+?\b(?:purchase|source|buy|procure|procurement)\b/iu.test(part))) return false;
      return basis === 'sourcing' && (COMMISSIONED.test(statement) || MANDATE.test(statement) ||
        /\b(?:agents?|agency|broker|intermediar(?:y|ies))\b|代理|受托/iu.test(statement));
    case 'commercial_bulk':
      return /\b(?:bulk|commercial|hotels?|restaurants?|(?:fitness|sports) clubs?|clinics?|fleet|facilities|facilities management|operators?)\b|批量|商用|酒店|餐饮|团餐|诊所|健身房|车队|出租机队|租赁业务/iu.test(statement);
    case 'end_user_factory':
      return /\b(?:factory|factories|plant|foundry|bakery|production|manufactur\w*|assembly|processing|brewery|refinery|mill|workshop|packaging lines?|fahrzeugmontage|werk|fabrik|usine|atelier|abfülllinie|zakład|produkcji|stabilimento)\b|工厂|生产|产线|车间|本厂|工場|製造/iu.test(statement);
    case 'ecommerce_seller':
      return /\b(?:online|shop|loja|cart|basket|stock|e-?commerce|buy now|order online|delivery|onlineshop|warenkorb|boutique en ligne|panier|carrito|carrello)\b|在线|加入购物车|网店|商城|电商|网上商店|在售|通販|オンラインショップ/iu.test(statement);
    case 'retail_private_label':
      statement = statement.replace(/(?:维修|修理|服务|保养|美容)门店|\b(?:service|repair|body) shops?\b/giu, '');
      return /\b(?:retail\w*|store[s]?|supermarket[s]?|own brand|private label|shops?|collection)\b|零售|自有品牌|商超|门店/iu.test(statement);
    case 'brand_sourcing':
      return /\b(?:brand|private label|contract manufactur\w*|outsourc\w*)\b|自有品牌|贴牌|委外|代工/iu.test(statement);
    case 'aftermarket_service':
      return /\b(?:service|replacement[s]?|aftermarket|maintenance|repairs?|spares?|parts?)\b|售后|维修|配件|备件/iu.test(statement);
    case 'converter_processor':
      return /\b(?:process\w*|convert\w*|transform\w*|extrusion|recycl\w*|fabricat\w*)\b|加工|转化|制造|成形|拉伸|挤压|轧制/iu.test(statement);
    case 'project_contractor':
      return basis === 'contract' || /\b(?:epc|projects?|contract\w*|install\w*|commission\w*)\b|项目|工程|承包|安装/iu.test(statement);
    case 'oem_integrator':
      return /\b(?:manufactur\w*|assembl\w*|build\w*|integrat\w*|integrieren|integramos|installa|incorporat\w*|fit(?:ted|ting)?|oem)\b|装配|制造|集成|组装|自社製/iu.test(statement);
    case 'distributor':
      return basis === 'sale' || /\b(?:distribut\w*|resale|resell\w*|wholesal\w*|dealers?|import\w*)\b|经销|分销|转售|批发/iu.test(statement);
  }
}

/** Short CJK clauses can contain a full subject, action and product. All other
 * source, business and item checks still apply to these compact excerpts. */
export function usableEvidenceLength(text: string) {
  return text.length >= 12 || (text.length >= 6 && /\p{Script=Han}/u.test(text));
}

// When a generic alias omits a use qualifier, look for a connection to the
// intended use. A training model, illustration or toy cannot establish it.
export function consistentProductUse(phrase: string, statement: string, products: readonly string[]) {
  if (products.some(product => hasProductTerm(phrase, [product]))) return true;
  const abbreviated = products.filter(product => hasProductTerm(product, [phrase]));
  if (!abbreviated.length) return true;
  if (/\b(?:toy|replica|miniature|illustration|simulator)s?\b|玩具|教学模型|仿制品/iu.test(statement)) return false;
  return abbreviated.some(product => {
    const qualifier = product.toLowerCase().replace(phrase.toLowerCase(), '').trim();
    if (!qualifier || hasProductTerm(statement, [qualifier])) return true;
    if (/^(?:industrial|工业|工業)$/iu.test(qualifier)) {
      return /\b(?:factory|production line|industrial|plant)\b|生产线|工厂|车间|制造/iu.test(statement);
    }
    // A multi-word product line may carry a model number or non-mandatory
    // specification. Do not turn the seller's full specification into a hard gate.
    if (/\p{Script=Han}/u.test(qualifier)) return false;
    return !/^[a-z]{3,}$/iu.test(qualifier) || /\b(?:commercial|professional|standard|new)\b/iu.test(qualifier);
  });
}

// Only reconstitute a layout if the cited text covers entire source
// rows. Newlines matter: adjacent rows may name different articles.
function citedRows(page: string, quote: string): string[] {
  const rows = page.normalize('NFKC').split(/\r?\n/u).map(row => row.trim().replace(/\s+/gu, ' '));
  for (const [at, first] of rows.entries()) {
    if (!first || (first !== quote && !quote.startsWith(first + ' '))) continue;
    const selected: string[] = [];
    for (let index = at; index < rows.length; index++) {
      const row = rows[index]!;
      if (!row) break;
      selected.push(row);
      const span = selected.join(' ');
      if (span === quote) return selected;
      // An excerpt may stop after a complete sentence inside the last row.
      // Do not accept a product cut off before a modifier or accessory.
      if (span.startsWith(quote + ' ') && /[.。!?]$/u.test(quote)) {
        const last = row.slice(0, row.length - (span.length - quote.length));
        return last ? [...selected.slice(0, -1), last] : [];
      }
      if (!quote.startsWith(span + ' ')) break;
    }
  }
  return [];
}

// The legal name has to govern the predicate, not merely occur elsewhere
// on a product page. Only use a complete line from the original source.
function namedProductActivity(original: string, quote: string, phrase: string,
  company: string, role: typeof BUYER_ROLES[number], basis: BuyerActivity): boolean | undefined {
  if (company.trim().length < 3 || citedRows(original, quote).length !== 1) return;
  const line = quote.toLowerCase();
  const name = company.normalize('NFKC').trim().toLowerCase();
  const pos = line.indexOf(name);
  if (pos < 0 || !/^(?:l['’]|(?:la|le|el|a|o|die|der|das|il|lo|zakład) )?$/iu.test(line.slice(0, pos))) return;
  if (!currentBusinessClause(quote) || outsideActor(quote, company) ||
      !roleSupported(role, quote, basis) || MANDATE.test(quote) || COMMISSIONED.test(quote) ||
      !eligibleActivityContext(quote, basis)) return false;
  if (basis === 'sale' && !ownedOfferContext(original, quote)) return false;
  const action = line.slice(pos + name.length);
  const at = action.indexOf(phrase.toLowerCase());
  if (at < 0 || /\b(?:no|non|nicht|keine?|nunca|não|pas|ne|nie|sans|sin|senza|ohne|solo|soltanto)\b|不再|并未|していません|仅提供/u.test(action)) return false;
  const verb = action.slice(0, at).trim();
  const rest = action.slice(at + phrase.length);
  // In a request for suppliers, the article is the object of the
  // solicitation. Keep "parts for [article]" outside that exception.
  const solicitation = /^sucht (?:für (?:die |das |den )?[\p{L}-]+ )?(?:neue )?lieferanten für$/iu.test(verb);
  if (!directObject(solicitation ? action.slice(at) : quote, phrase)) return false;
  if (basis === 'sale') {
    const sells = /^(?:distribuye|distribui|vende|distribue|vend|verkauft|vertreibt|distribuisce|sprzedaje)(?: los| las| les| des| os| as| i| le)?$/iu.test(verb) ||
      /^(?:向[^。，,]{1,16})?(?:批发|经销|销售|供应)$/u.test(verb);
    if (!sells && /^(?:sells|supplies|distributes)$/iu.test(verb)) return;
    return sells && (role === 'distributor' || (role === 'ecommerce_seller' &&
      /\b(?:loja|shop|tienda|online|boutique|negozio|sklep)\b|网店|商城/iu.test(rest)));
  }
  if (basis === 'integration' && role === 'oem_integrator') {
    return (/^(?:installa|installiert|installe|integra|integriert|monta|montiert)$/iu.test(verb) &&
      /\b(?:su|sul|sulla|sui|dans|en|in|auf|sur|nella|nel)\b/iu.test(rest) &&
      /\b(?:ogni|nostr[aeio]|propri[aeio]|unsere\w*|chaque|nos|notre|cada|nuestro)\b/iu.test(rest)) ||
      (/^(?:は|が)[^。、]{1,55}に$/u.test(verb) && /^を(?:標準で|直接)?(?:組み込|搭載|装着|取り付)/u.test(rest));
  }
  if (role !== 'end_user_factory') return false;
  const facility = /\b(?:usine|atelier|werk|fabrik|produktion|produkcji|zakład|stabilimento|fábrica|línea|abfülllinie)\b/iu;
  if (!facility.test(line.slice(0, pos) + action)) return false;
  if (basis === 'use') return /^(?:utilise|utiliza|utilizza|verwendet|nutzt|usa|używa)(?: du| des| de la| le| la| les)?$/iu.test(verb);
  return basis === 'sourcing' && (/^(?:kauft|beschafft|bestellt|zamawia|kupuje|achète(?: du| de la| des)?|compra|acquista)$/iu.test(verb) ||
    (solicitation && /\bangebote\b/iu.test(rest)));
}

/** Only a separate first-party excerpt may establish an otherwise unknown
 * translation. Co-occurrence, the model's rationale and a second offer do not. */
export function sourceNamesEquivalent(quote: string, phrase: string, terms: readonly string[],
  statement: string, original: string) {
  if (!phrase || !currentBusinessClause(statement)) return false;
  if (/\b(?:customer|partner|supplier|client) (?:says?|claims?|suggests?|calls?)\b|据称|客户称/iu.test(statement)) return false;
  const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();
  const rows = citedRows(original, quote);
  const text = normalize(quote);
  const context = normalize(rows.length ? quote : statement);
  const name = normalize(phrase);
  // A cropped definition must not discard the head or suffix of a noun,
  // nor turn part of another party's statement into a first-party label.
  const at = context.indexOf(text);
  if (at < 0 || context.slice(0, at).trim() || !/^[.。!！\s]*$/u.test(context.slice(at + text.length))) return false;
  const language = (field: string) => {
    const key = normalize(field).replace(/名$/u,'');
    return [
      ['en','english','anglais','englisch','ingles','inglés','inglese','英文','英语','英語'],
      ['de','deutsch','german','德文'], ['fr','français','french','法文'],
      ['it','italiano','italian'], ['es','español','spanish'], ['pt','português','portuguese'],
      ['zh','中文','chinese'], ['ja','日本語','日文','japanese'], ['pl','polski','polish'],
      ['nl','nederlands','dutch'], ['tr','türkçe','turkish'], ['ko','한국어','korean'], ['ar','العربية','arabic'],
    ].find(group => group.includes(key))?.[0];
  };
  // Both headers must be different languages, and both complete names
  // must occupy the same row. Never pair names across a flattened table.
  if (rows.length > 1) {
    // Ignore the caption only when independent column headers follow it.
    // An identified item definition is also a complete row on its own.
    const start = rows.findIndex(row => row.includes('|'));
    if (start < 0) {
      const entry = rows.filter(row => hasProductTerm(row, [name]));
      if (entry.length !== 1 || !/^(?:lot|los|item|art\.?|pos\.?|sku|model)\s*[\p{L}\d-]+\s*:/iu.test(entry[0]!)) return false;
      return sourceNamesEquivalent(entry[0]!, phrase, terms, entry[0]!, entry[0]!);
    }
    const [headers, ...entries] = rows.slice(start).map(row => normalize(row).split(/\s*\|\s*/u));
    if (!headers || headers.length !== 2 || entries.some(row => row.length !== 2)) return false;
    const [left, right] = headers.map(language);
    if (!left || !right || left === right) return false;
    const matching = entries.filter(cells => cells.includes(name));
    return matching.length === 1 && terms.some(term => normalize(term) !== name && matching[0]!.includes(normalize(term)));
  }
  const label = (value: string) => {
    const match = /^([^:]+):\s*$/u.exec(value);
    return match ? language(match[1]!) : undefined;
  };
  const connects = (a: string, b: string) => {
    const start = text.indexOf(a);
    const end = text.indexOf(b, start + a.length);
    if (start < 0 || end < 0 || a === b) return false;
    const prefix = text.slice(0, start).trim();
    const bridge = text.slice(start + a.length, end).trim();
    const suffix = text.slice(end + b.length).trim().replace(/[.。!！]$/u, '').trim();
    const productLabel = /^(?:in our (?:export |product )?(?:catalogue|catalog|glossary),|(?:our )?(?:product name|product|item name|trade name|商品名|产品名称|品名)\s*:)?$/iu.test(prefix);
    // In quoted prose require both a recognized definition context
    // and a complete pair. Never accept an arbitrary attribution or a
    // trailing correction. Multiple definitions must be unambiguous.
    if (/[«「“]$/u.test(prefix)) {
      const pairs = text.split(/,\s*(?=中文品名|英文品名|日文品名)/u);
      const relevant = pairs.filter(pair => pair.includes(a) || pair.includes(b));
      if (relevant.length !== 1) return false;
      const pair = relevant[0]!;
      const match = /^(?:en (?:la|nuestro|nuestra|el) (?:lista de precios|catálogo|ficha técnica|glosario),\s*|la (?:désignation|référence) française |la (?:voce|denominazione) italiana |(?:中文|英文|日文)品名)[«「“]\s*([^»」”]+?)\s*[»」”]\s*(?:equivale a|correspond à (?:la désignation |l.appellation )?anglaise|è riportat[ao] in inglese come|对应(?:英文|中文|英语|日文)(?:品名|名称))\s*[«「“]\s*([^»」”]+?)\s*[»」”][.。]?$/iu.exec(pair);
      return !!match && match[1] === a && match[2] === b;
    }
    if (bridge === '=') {
      const lines = text.split(/\.\s+(?=(?:lot|los|item|art\.?|pos\.?|sku|model)\s*[\p{L}\d-]+\s*:)/iu);
      const relevant = lines.filter(entry => entry.includes(a) || entry.includes(b));
      if (relevant.length !== 1) return false;
      const fields = relevant[0]!.replace(/^(?:lot|los|item|art\.?|pos\.?|sku|model)\s*[\p{L}\d-]+\s*:\s*/iu, '').replace(/\.$/u, '').split(/\s*=\s*/u);
      return fields.length === 2 && fields[0] === a && fields[1] === b && relevant[0]!.includes(':');
    }
    if (/^(?:即|又称|也称|又名|亦称|别名为)$/u.test(bridge)) {
      const authored = /^(?:我们|我司|本公司)(?:(?:供应|销售|批发|经销|生产)的|(?:产品)?(?:说明书|目录|规格书)(?:注明|说明|标明)[:,]?)$/u.test(prefix);
      return (authored || productLabel) && (!suffix || /^,(?:可|支持|现货|接受)/u.test(suffix));
    }
    if (suffix === ')') {
      const field = bridge.startsWith('(') ? bridge.slice(1).trim() : undefined;
      if (field === undefined) return false;
      // No free-standing parenthetical pair without a field label.
      return productLabel && (!!label(field) || (!!prefix && !field));
    }
    if (suffix) return false;
    const first = label(prefix);
    const second = label(bridge.replace(/^[|;,·/]\s*/u, ''));
    if (first && second) return first !== second && /^[|;,·/]/u.test(bridge);
    const translated = /^is the (.+?) (?:term|name|translation) for$/iu.exec(bridge);
    if (translated) return productLabel && !!language(translated[1]!);
    if (/^(?:is also known as|is another name for|also called|is synonymous with)$/iu.test(bridge)) return productLabel;
    return bridge === 'as' && /^(?:our |the )?(?:product |technical )?(?:specification|catalogue|catalog|glossary|datasheet) (?:identifies|defines|lists|names)$/iu.test(prefix);
  };
  return terms.some(term => {
    const product = normalize(term);
    return connects(name, product) || connects(product, name);
  });
}
