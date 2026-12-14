import { XMLParser } from 'fast-xml-parser';
import sharp from 'sharp';
import { documentCommand, inDocumentQueue, InvalidDocument, transcribe, type ReaderOptions } from './document-reader';
import { formatDocPageMarker } from './chunker';

type Item = Record<string, unknown>;
const children = (item: Item, key: string) => (Array.isArray(item[key]) ? (item[key] as Item[]) : []);
function collect(items: Item[], tag: string): Item[][] {
  return items.flatMap((item) =>
    Object.keys(item).flatMap((k) => (k === tag ? [children(item, k)] : collect(children(item, k), tag))),
  );
}
function text(items: Item[]): string {
  return items
    .map((item) =>
      Object.keys(item)
        .map((key) => {
          if (key === '#text') return String(item[key]);
          const nested = text(children(item, key));
          return nested + (key === 'p' || key === 'tr' ? '\n' : key === 'tc' ? '\t' : '');
        })
        .join(''),
    )
    .join('');
}

// Never extract archive paths to disk. Read only allowlisted entries, bounding inflated bytes.
export async function readOffice(file: string, mime: string, options: ReaderOptions) {
  const entries = (await documentCommand('unzip', ['-Z1', file], options.signal)).toString().split(/\r?\n/u);
  const kind = mime.includes('wordprocessingml') ? 'word' : mime.includes('presentationml') ? 'ppt' : 'xl';
  const pattern = {
    word: /^word\/document\.xml$/u,
    ppt: /^ppt\/slides\/slide\d+\.xml$/u,
    xl: /^xl\/worksheets\/sheet\d+\.xml$/u,
  }[kind];
  const files = entries.filter((n) => pattern.test(n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const images = entries.filter((n) => n.startsWith(kind + '/media/') && /^[a-z]+\/media\/[\w.-]+$/iu.test(n));
  if (!files.length || files.length + images.length > 300) throw new InvalidDocument('DOCUMENT_INVALID');
  let remaining = 100 * 1024 * 1024;
  async function entry(name: string) {
    const data = await documentCommand('unzip', ['-p', file, name], options.signal, 16 * 1024 * 1024);
    remaining -= data.length;
    if (remaining < 0) throw new InvalidDocument('DOCUMENT_TOO_LARGE');
    return data;
  }
  async function xml(name: string) {
    const raw = (await entry(name)).toString();
    if (/<!DOCTYPE|<!ENTITY/iu.test(raw)) throw new InvalidDocument('DOCUMENT_INVALID');
    return new XMLParser({
      preserveOrder: true,
      removeNSPrefix: true,
      ignoreAttributes: false,
      parseTagValue: false,
      trimValues: false,
      maxNestedTags: 80,
    }).parse(raw) as Item[];
  }
  const strings =
    kind === 'xl' && entries.includes('xl/sharedStrings.xml')
      ? collect(await xml('xl/sharedStrings.xml'), 'si').map(text)
      : [];
  const output: string[] = [];
  for (const [idx, name] of files.entries()) {
    const doc = await xml(name);
    const content =
      kind !== 'xl'
        ? text(doc)
        : collect(doc, 'row')
            .map((row) =>
              row
                .filter((c) => c.c)
                .map((c) => {
                  const attr = c[':@'] as Item | undefined;
                  const raw = text(children(c, 'c').filter((x) => x.v || x.is));
                  const value = attr?.['@_t'] === 's' ? strings[Number(raw)] : raw;
                  return String(attr?.['@_r'] ?? '') + '=' + (value ?? '');
                })
                .join('\t'),
            )
            .join('\n');
    output.push(
      formatDocPageMarker(idx + 1, { sourceKind: 'text_layer' }) + '\n' + content.replace(/<!--/gu, '&lt;!--'),
    );
  }
  for (const [idx, name] of images.entries()) {
    const page = files.length + idx + 1;
    const data = await entry(name);
    try {
      output.push(
        await inDocumentQueue(options, async () => {
          if (!/\.(png|jpe?g|gif|tiff?|webp)$/iu.test(name)) throw new Error('UNSUPPORTED_IMAGE');
          const bytes = await sharp(data, { limitInputPixels: 40_000_000 })
            .resize(1800, 1800, { fit: 'inside', withoutEnlargement: true })
            .jpeg()
            .toBuffer();
          if (bytes.length > 1_500_000) throw new Error('IMAGE_TOO_LARGE');
          return transcribe(bytes, page, '', options);
        }),
      );
    } catch {
      options.signal?.throwIfAborted();
      options.metrics.failedPages.push(page);
    }
  }
  return { markdown: output.join('\n\n'), totalPages: files.length + images.length };
}
