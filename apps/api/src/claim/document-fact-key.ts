// Only merge literal bilingual equivalents. Preserve case-sensitive model and
// unit symbols, signs, conditions, qualifiers and every non-translated token.
const labels = new Map([
  ['额定功率', 'rated power'],
  ['最大功率', 'maximum power'],
  ['峰值功率', 'peak power'],
  ['开路电压', 'open circuit voltage'],
  ['短路电流', 'short circuit current'],
  ['额定电压', 'rated voltage'],
  ['额定电流', 'rated current'],
  ['工作温度', 'operating temperature'],
  ['组件效率', 'module efficiency'],
  ['质保期', 'warranty period'],
  ['重量', 'weight'],
  ['工作压力', 'operating pressure'],
  ['公称直径', 'nominal diameter'],
]);
export function documentFactKey(value: string) {
  let key = value
    .normalize('NFC')
    .trim()
    .replace(/[。.]$/u, '')
    .replace(/：/gu, ':');
  for (const [cn, en] of labels) {
    key = key.replaceAll(cn, en).replace(new RegExp('\\b' + en + '\\b', 'giu'), en);
  }
  return key.replace(/\s*:\s*/gu, ':').replace(/\s+/gu, ' ');
}
