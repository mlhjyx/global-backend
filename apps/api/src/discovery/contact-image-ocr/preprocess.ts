import { CONTACT_CROP_HEIGHT, CONTACT_CROP_WIDTH } from '../../model-gateway/contact-crop';
import { MAX_CONTACT_IMAGE_DIMENSION, MAX_CONTACT_IMAGE_PIXELS } from './config';
import { loadSharp } from './sharp-loader';
import { isSafeRasterizableSvg } from './svg-text';

export interface PreprocessContactImageOptions {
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
  const maxOutW = Math.min(opts.maxOutputWidth ?? CONTACT_CROP_WIDTH, CONTACT_CROP_WIDTH);
  const maxOutH = Math.min(opts.maxOutputHeight ?? CONTACT_CROP_HEIGHT, CONTACT_CROP_HEIGHT);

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

  // 只输出联系条前景。去边后再缩放，丢弃原图元数据，不合成文字或附带网页。
  const scaleFactor = Math.min(origH < 32 ? 4 : 2, maxOutW / origW, maxOutH / origH);
  const out = await sharp(uprightGreyBuf)
    .trim({ threshold: 8 })
    .resize({ width: Math.round(origW * scaleFactor), height: Math.round(origH * scaleFactor), fit: 'inside' })
    .png()
    .toBuffer({ resolveWithObject: true });
  if (out.info.width < out.info.height * 1.6 || out.data.length > 512 * 1024) {
    throw new Error('invalid_contact_crop');
  }
  return { pngBytes: out.data, scaleFactor, inverted, width: out.info.width, height: out.info.height };
}
