import { isContactFreeTextBounded, isSecretFreeTextBounded } from './raw-source-field-contract';

export interface GooglePlaceDetails {
  address?: string;
  phone?: string;
  latitude?: number;
  longitude?: number;
  rating?: number;
  ratingCount?: number;
  reviews?: string[];
}

export const PLACE_DETAIL_KEYS = ['address', 'phone', 'latitude', 'longitude', 'rating', 'ratingCount', 'reviews'] as const;

/** Bounded business fields only. A bad optional field must not lose a company. */
export function placeDetails(value: GooglePlaceDetails): GooglePlaceDetails {
  const details: GooglePlaceDetails = {};
  if (isSecretFreeTextBounded(value.address, 1024)) details.address = value.address;
  if (typeof value.phone === 'string' && /^\+?[0-9][0-9 ().-]{4,38}$/u.test(value.phone)) details.phone = value.phone;
  for (const [key, min, max] of [
    ['latitude', -90, 90], ['longitude', -180, 180], ['rating', 0, 5], ['ratingCount', 0, 2147483647],
  ] as const) {
    const n = value[key];
    if (typeof n === 'number' && n >= min && n <= max && (key !== 'ratingCount' || Number.isInteger(n))) details[key] = n;
  }
  if (Array.isArray(value.reviews)) {
    const reviews = value.reviews.slice(0, 5).filter(text => isContactFreeTextBounded(text, 1024));
    if (reviews.length) details.reviews = reviews;
  }
  return details;
}

export function validPlaceDetails(value: Record<string, unknown>): boolean {
  const safe = placeDetails(value);
  return PLACE_DETAIL_KEYS.every(key => !(key in value) || JSON.stringify(value[key]) === JSON.stringify(safe[key]));
}
