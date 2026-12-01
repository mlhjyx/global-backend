import { scrubPii } from "./pii-scrub";

export const MAX_EVIDENCE_SNAPSHOT_CODE_POINTS = 20_000;
export const MAX_EVIDENCE_METADATA_CODE_POINTS = 512;
export const MAX_EVIDENCE_DISPLAY_URL_CODE_POINTS = 2_048;

const SENSITIVE_QUERY_KEY =
  /(?:^|[_-])(token|key|secret|signature|password|passwd|auth|authorization|credential|jwt|session|code)(?:$|[_-])/i;

function isSensitiveQueryKey(key: string): boolean {
  const boundaryNormalized = key
    .normalize("NFKC")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
  return SENSITIVE_QUERY_KEY.test(boundaryNormalized);
}

function codePoints(text: string): string[] {
  return Array.from(text);
}

function stripControlCharacters(text: string): string {
  return codePoints(text)
    .filter((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return (
        codePoint === 0x09 ||
        codePoint === 0x0a ||
        (codePoint >= 0x20 && codePoint !== 0x7f)
      );
    })
    .join("");
}

/** Normalize the persisted/model-visible corpus once; quote matching is exact after this point. */
export function normalizeEvidenceText(rawText: string): string {
  const normalized = stripControlCharacters(
    scrubPii(rawText).normalize("NFC").replace(/\r\n?/g, "\n"),
  )
    .split("\n")
    .map((line) => line.replace(/[^\S\n]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return codePoints(normalized)
    .slice(0, MAX_EVIDENCE_SNAPSHOT_CODE_POINTS)
    .join("");
}

/** Free-text provenance metadata follows the same PII/control-character policy as corpus text. */
export function sanitizeEvidenceMetadataText(
  rawText: string | undefined,
): string | undefined {
  if (!rawText) return undefined;
  const normalized = normalizeEvidenceText(rawText);
  if (!normalized) return undefined;
  return codePoints(normalized)
    .slice(0, MAX_EVIDENCE_METADATA_CODE_POINTS)
    .join("");
}

function sanitizeUrlPathSegment(segment: string): string {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // Keep malformed percent encoding display-only and still scrub visible PII.
  }
  const scrubbed = scrubPii(decoded);
  return scrubbed === decoded ? segment : encodeURIComponent(scrubbed);
}

/** Display-only URL: credentials, fragments, PII and sensitive query values are not retained. */
export function sanitizeEvidenceUrl(
  rawUrl: string | undefined,
): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    url.username = "";
    url.password = "";
    url.hash = "";
    url.pathname = url.pathname
      .split("/")
      .map(sanitizeUrlPathSegment)
      .join("/");
    const sanitizedQuery = new URLSearchParams();
    for (const [key, value] of url.searchParams.entries()) {
      sanitizedQuery.append(
        scrubPii(key),
        isSensitiveQueryKey(key) ? "[redacted]" : scrubPii(value),
      );
    }
    url.search = sanitizedQuery.toString();
    const serialized = url.toString();
    return codePoints(serialized).length <=
      MAX_EVIDENCE_DISPLAY_URL_CODE_POINTS
      ? serialized
      : undefined;
  } catch {
    return undefined;
  }
}
