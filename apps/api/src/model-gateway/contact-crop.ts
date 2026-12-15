import type { VisionReviewImage } from './types';

export const CONTACT_CROP_WIDTH = 1024;
export const CONTACT_CROP_HEIGHT = 240;

/** Only one re-encoded PNG strip. Never accept a document page for this task. */
export function assertContactCrop(count: number, image: VisionReviewImage): void {
  const bytes = image.bytes;
  if (count !== 1 || image.mimeType !== 'image/png' || bytes.byteLength < 33 ||
      bytes.byteLength > 512 * 1024) throw new Error('VISION_REVIEW_IMAGE_INVALID');
  const header = Buffer.from(bytes.subarray(12, 24));
  const width = header.readUInt32BE(4);
  const height = header.readUInt32BE(8);
  if (header.toString('ascii', 0, 4) !== 'IHDR' || !width || !height ||
      width > CONTACT_CROP_WIDTH || height > CONTACT_CROP_HEIGHT || width < height * 1.6) {
    throw new Error('VISION_REVIEW_IMAGE_INVALID');
  }
}
