interface MagicRule {
  mime: string;
  matches(head: Buffer): boolean;
}

const MAGIC_RULES: MagicRule[] = [
  { mime: 'image/jpeg', matches: (h) => h.length >= 3 && h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff },
  {
    mime: 'image/png',
    matches: (h) => h.length >= 8 && h.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    mime: 'image/webp',
    matches: (h) =>
      h.length >= 12 && h.subarray(0, 4).toString('latin1') === 'RIFF' && h.subarray(8, 12).toString('latin1') === 'WEBP',
  },
  { mime: 'application/pdf', matches: (h) => h.subarray(0, 5).toString('latin1') === '%PDF-' },
  {
    // docx/pptx/xlsx 都是 zip 容器；细分交解析器，这里挡住"扩展名撒谎"的非 zip 载荷
    mime: 'application/zip',
    matches: (h) => h.length >= 4 && h[0] === 0x50 && h[1] === 0x4b && (h[2] === 0x03 || h[2] === 0x05 || h[2] === 0x07),
  },
  {
    // mp4：4-11 字节应为 ftyp box
    mime: 'video/mp4',
    matches: (h) => h.length >= 8 && h.subarray(4, 8).toString('latin1') === 'ftyp',
  },
];

/** 魔数嗅探（不信 Content-Type）。未识别返回 null，调用方按 rejected 处理。 */
export function sniffMime(head: Buffer): string | null {
  for (const rule of MAGIC_RULES) {
    if (rule.matches(head)) return rule.mime;
  }
  return null;
}

/** 声明的 MIME 与嗅探结果是否相容（zip 容器族共用 application/zip 魔数）。 */
export function mimeMatchesSniffed(declared: string, sniffed: string | null): boolean {
  if (sniffed === null) {
    // 纯文本类无魔数：只允许显式声明的 text 白名单
    return declared === 'text/plain' || declared === 'text/markdown';
  }
  if (sniffed === 'application/zip') {
    return declared.startsWith('application/vnd.openxmlformats-officedocument.');
  }
  return declared === sniffed;
}
