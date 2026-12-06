import { MAX_CONTACT_IMAGE_DIMENSION, MAX_CONTACT_IMAGE_PIXELS } from './config';
import { loadSharp } from './sharp-loader';
import { isSafeRasterizableSvg } from './svg-text';

/**
 * 联系图片 OCR 前处理（基于仓内既有 `sharp`）：
 *  1) 透明图智能铺底：若非透明前景像素偏亮（暗色页脚上的白色文字 PNG），铺黑底后反相为白底黑字；
 *     否则直接铺白底；
 *  2) 暗底浅字自动反相：检测全图/边缘平均亮度，暗底（< 115）自动 `.negate()` 转为白底黑字；
 *  3) 自适应放大：网页联系图常见 11–18px 小字，按原始高度 2×–4× Lanczos3 放大至 ~90–140px 行高；
 *  4) 灰度 + 对比度拉伸（normalize upper=90 把浅灰底压到纯白，避免与白底画布接缝被 Docling 误判成图片框）+
 *     可选二值化（threshold）+ 四周白边留白 + 顶部非数字锚点行，避免 Docling 布局检测跳过或误判纯数字 TSV。
 */

export interface PreprocessContactImageOptions {
  /** 是否执行硬阈值二值化（默认 false：灰度+归一化交给 Tesseract 内部 Otsu 二值化，保细笔画）。 */
  readonly binarize?: boolean;
  /** 二值化阈值（仅 `binarize: true` 时生效，默认 175）。 */
  readonly threshold?: number;
  /** 四周留白像素（默认 72px，确保 Docling 布局模型把窄条识别为文本行）。 */
  readonly paddingPx?: number;
  /** 最大输出宽/高保护。 */
  readonly maxOutputWidth?: number;
  readonly maxOutputHeight?: number;
}

export interface PreprocessedContactImage {
  readonly pngBytes: Buffer;
  readonly scaleFactor: number;
  readonly inverted: boolean;
  readonly width: number;
  readonly height: number;
}

async function detectLightInkOnTransparent(bytes: Buffer): Promise<boolean> {
  try {
    const sharp = await loadSharp();
    const { data, info } = await sharp(bytes, { limitInputPixels: MAX_CONTACT_IMAGE_PIXELS })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.channels < 4) return false;
    let opaqueCount = 0;
    let lumaSum = 0;
    const step = Math.max(1, Math.floor((info.width * info.height) / 4096));
    for (let px = 0; px < info.width * info.height; px += step) {
      const i = px * info.channels;
      const alpha = data[i + 3] ?? 0;
      if (alpha < 64) continue;
      opaqueCount += 1;
      const r = data[i] ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      lumaSum += 0.299 * r + 0.587 * g + 0.114 * b;
    }
    if (opaqueCount === 0) return false;
    const opaqueRatio = opaqueCount / Math.max(1, Math.ceil((info.width * info.height) / step));
    // 只有明显存在透明背景（不透明像素占比 < 85%）且前景墨迹很亮（均值 > 175）时，判定为白字透明 PNG。
    return opaqueRatio < 0.85 && lumaSum / opaqueCount > 175;
  } catch {
    return false;
  }
}

export async function preprocessContactImageForOcr(
  bytes: Buffer,
  format: 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'tiff' | 'svg',
  opts: PreprocessContactImageOptions = {},
): Promise<PreprocessedContactImage> {
  const paddingPx = opts.paddingPx ?? 72;
  const maxOutW = opts.maxOutputWidth ?? 2400;
  const maxOutH = opts.maxOutputHeight ?? 800;

  const sharp = await loadSharp();
  let workingBytes = bytes;
  if (format === 'svg') {
    const svgText = bytes.toString('utf8');
    if (!isSafeRasterizableSvg(svgText)) {
      throw new Error('unsafe_svg_content');
    }
    // 先按 72 DPI 读取原生尺寸，再动态限幅安全光栅化密度，确保光栅化产物严格受 4MP 与单边上限约束（M1）
    const baseMeta = await sharp(bytes, { density: 72, limitInputPixels: MAX_CONTACT_IMAGE_PIXELS }).metadata();
    const baseW = Math.max(1, baseMeta.width ?? 200);
    const baseH = Math.max(1, baseMeta.height ?? 32);
    if (
      baseW > MAX_CONTACT_IMAGE_DIMENSION ||
      baseH > MAX_CONTACT_IMAGE_DIMENSION ||
      baseW * baseH > MAX_CONTACT_IMAGE_PIXELS
    ) {
      throw new Error(`decompression_bomb_pixels:${baseW}x${baseH}`);
    }
    const maxScaleByPixels = Math.sqrt(MAX_CONTACT_IMAGE_PIXELS / (baseW * baseH));
    const maxScaleByDim = Math.min(MAX_CONTACT_IMAGE_DIMENSION / baseW, MAX_CONTACT_IMAGE_DIMENSION / baseH);
    const safeDensity = Math.max(72, Math.min(288, Math.floor(72 * Math.min(maxScaleByPixels, maxScaleByDim))));
    const raster = await sharp(bytes, { density: safeDensity, limitInputPixels: MAX_CONTACT_IMAGE_PIXELS })
      .png()
      .toBuffer({ resolveWithObject: true });
    if (
      raster.info.width > MAX_CONTACT_IMAGE_DIMENSION ||
      raster.info.height > MAX_CONTACT_IMAGE_DIMENSION ||
      raster.info.width * raster.info.height > MAX_CONTACT_IMAGE_PIXELS
    ) {
      throw new Error(`decompression_bomb_pixels:svg_raster=${raster.info.width}x${raster.info.height}`);
    }
    workingBytes = raster.data;
  }

  const meta = await sharp(workingBytes, { limitInputPixels: MAX_CONTACT_IMAGE_PIXELS }).metadata();
  const origW = Math.max(1, meta.width ?? 200);
  const origH = Math.max(1, meta.height ?? 32);

  let lightOnTransparent = false;
  if (meta.hasAlpha) {
    lightOnTransparent = await detectLightInkOnTransparent(workingBytes);
  }

  const flattenedGreyBuf = await sharp(workingBytes, { limitInputPixels: MAX_CONTACT_IMAGE_PIXELS })
    .flatten({
      background: lightOnTransparent ? { r: 0, g: 0, b: 0 } : { r: 255, g: 255, b: 255 },
    })
    .greyscale()
    .toBuffer();

  // 铺底后检查亮度：透明白字铺黑底或原本就是暗底白字页脚 → 先物化反相为白底黑字，再做放大与归一化。
  // （sharp 单条链内部固定顺序会把 normalize 排在 negate 之前，因此必须分两步物化反相结果。）
  let inverted = false;
  let uprightGreyBuf = flattenedGreyBuf;
  if (lightOnTransparent) {
    uprightGreyBuf = await sharp(flattenedGreyBuf).negate({ alpha: false }).toBuffer();
    inverted = true;
  } else {
    const stats = await sharp(flattenedGreyBuf).stats();
    const meanLuma = stats.channels[0]?.mean ?? 255;
    if (meanLuma < 115) {
      uprightGreyBuf = await sharp(flattenedGreyBuf).negate({ alpha: false }).toBuffer();
      inverted = true;
    }
  }

  // 自适应放大倍数（小字号网页条图放大至 Tesseract 最佳识别区 90–140px 行高）
  const desiredScale = origH < 28 ? 4 : origH < 56 ? 3 : origH < 110 ? 2 : 1.5;

  const clampedScale = Math.min(desiredScale, maxOutW / origW, maxOutH / origH);
  const scaleFactor = Math.max(1, clampedScale);
  const targetW = Math.max(1, Math.round(origW * scaleFactor));
  const targetH = Math.max(1, Math.round(origH * scaleFactor));

  let pipeline = sharp(uprightGreyBuf);
  if (scaleFactor > 1.01) {
    pipeline = pipeline.resize({
      width: targetW,
      height: targetH,
      kernel: sharp.kernel.lanczos3,
      fit: 'fill',
    });
  }

  // upper=90：白底黑字联系条的背景占 75%–95%，把第 90 百分位映射到纯白 255，
  // 既拉高灰底低对比度 JPEG 的文字对比度，又消除条图边缘与纯白画布的色差接缝（防止 Docling 误判为 <!-- image -->）。
  pipeline = pipeline.normalize({ lower: 1, upper: 90 });

  if (opts.binarize) {
    pipeline = pipeline.threshold(opts.threshold ?? 175);
  }

  // 注意：
  // 1) 不写 300 DPI 元数据——Docling 会按 72/DPI 缩放 PNG 到 PDF 坐标，写 300 DPI 会把小图反缩 4.17× 导致漏识；
  // 2) 顶部合成非数字锚点行 "CONTACT"——避免纯数字电话图（如 "+33 1 42 68 53 00"）触发 Docling
  //    Tesseract CLI 解析器用 pandas 读取 TSV 时将 text 列误判为 float64（如 "33.0 1.0 0.0"）。
  //    锚点词在 cleanDoclingOcrOutput 中被剥离，不污染业务抽取。
  const stripBuf = await pipeline.png({ compressionLevel: 6 }).toBuffer();
  const headerH = 56;
  const canvasW = targetW + paddingPx * 2;
  const canvasH = targetH + paddingPx * 2 + headerH;
  const anchorBgSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasW}" height="${canvasH}"><rect width="100%" height="100%" fill="#ffffff"/><text x="${paddingPx}" y="${paddingPx + 32}" font-family="DejaVu Sans, sans-serif" font-size="32" fill="#000000">CONTACT</text></svg>`;

  const out = await sharp(Buffer.from(anchorBgSvg, 'utf8'))
    .composite([{ input: stripBuf, left: paddingPx, top: paddingPx + headerH }])
    .png({ compressionLevel: 6 })
    .toBuffer({ resolveWithObject: true });

  return {
    pngBytes: out.data,
    scaleFactor,
    inverted,
    width: out.info.width,
    height: out.info.height,
  };
}

/** 清理 Docling Markdown 输出里的占位注释、前处理锚点行、标题符号与 Markdown 转义，还原纯文本供抽取器解析。 */
export function cleanDoclingOcrOutput(markdown: string): string {
  if (!markdown) return '';
  return markdown
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/^\s*#{1,6}\s+/gmu, '')
    .replace(/^\s*CONTACT\s*$/gmu, '')
    .replace(/\\([@._+\-()[\]*])/gu, '$1')
    .replace(/\*\*|__/gu, '')
    .replace(/[ \t]+/gu, ' ')
    .replace(/\n{2,}/gu, '\n')
    .trim();
}
