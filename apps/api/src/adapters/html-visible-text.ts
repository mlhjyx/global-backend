const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  commat: '@',
  period: '.',
  colon: ':',
  plus: '+',
  lowbar: '_',
  hyphen: '-',
  dash: '-',
});

/**
 * 单遍 HTML 实体解码（`info&#64;acme.de` / `&#105;nfo&commat;…` / `&#x40;` 是常见防爬编码）。
 * 单正则单遍替换，避免 `&amp;lt;` 二次反转义。
 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:([a-z]+)|#(\d+)|#x([0-9a-f]+));/giu,
    (match, name?: string, dec?: string, hex?: string) => {
      if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? match;
      const code = dec ? Number.parseInt(dec, 10) : hex ? Number.parseInt(hex, 16) : Number.NaN;
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    },
  );
}

/**
 * 渲染 HTML → 可见文本（确定性抽取器输入；实体解码、script/style/注释先剥掉）。
 * 结束标签按浏览器容错形态匹配（`</script >` / `</script foo="x">`）——这不是 HTML
 * 消毒器（输出只喂正则抽取、绝不回渲成 HTML），但要剥干净以免脚本体混进文本抽取
 *（CodeQL js/bad-tag-filter，alert #85）。
 */
export function stripHtml(html: string): string {
  return decodeHtmlEntities(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script[^>]*>/giu, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style[^>]*>/giu, ' ')
    .replace(/<!--[\s\S]*?--!?>/gu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\s+/gu, ' ');
}
