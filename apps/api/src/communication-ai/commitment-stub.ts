/** A deterministic fixture for the isolated host. Never infer a deadline or make a promise. */
export function extractCommitmentStub(text: string) {
  for (const part of text.split(/(?<=[。！？.!?])\s*|[\r\n]+/u)) {
    const quote = part.trim();
    if (!quote || quote.length > 400 || /[?？]|(?:拒绝|推迟|考虑|待定|可能|未必|如果|不|暂缓|取消|也许|能否|是否)|\b(?:not|maybe|might|if|unless|cannot|cancel|possibly|never)\b/iu.test(quote)) continue;
    const en = /^(?:i|we)(?:['’]ll| will)\s+(?:send|confirm|share|deliver|provide|submit|review|reply|pay|check|ship|follow up)\b/iu;
    const zh = /^(?:我们|我|我方)(?:会|将|承诺|保证|计划|下周|周[一二三四五六日天]|明天|后天|今天).*(?:确认|发送|发给|提供|报价|交付|安排|回复|付款|发货|核对)/u;
    if (!en.test(quote) && !zh.test(quote)) continue;
    const dates = quote.match(/\b(?:next week|tomorrow|today|(?:next )?(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)|\d{4}-\d\d-\d\d)\b|(?:下|本)周[一二三四五六日天]?|周[一二三四五六日天]|明天|后天|今天|\d{1,2}月\d{1,2}[日号]/giu);
    return { kind: 'candidate', quote, dateHint: dates?.length === 1 && !/\b(?:last|previous|invoice dated|order dated)\b|上周|发票日期|订单日期/iu.test(quote) ? dates[0] : null };
  }
  return { kind: 'none' };
}
