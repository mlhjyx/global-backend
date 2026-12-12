import { isContactFreeText, isSecretFreeText } from "./raw-source-provider-normalizer";

// Split from raw-source-provider-schema.ts to keep that file under its G9 line budget.
const EXTERNAL_ID = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u;

export function validGenericExternalId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Buffer.byteLength(value, "utf8") <= 256 &&
    EXTERNAL_ID.test(value) &&
    isContactFreeText(value)
  );
}

export function validExternalId(providerKey: string, value: unknown, monitored = false): value is string {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value, "utf8") > 256 ||
    !EXTERNAL_ID.test(value) ||
    !isSecretFreeText(value)
  ) {
    return false;
  }
  // An exact company observation digest can contain a long run of digits.
  if (providerKey === "trade_fair" && monitored) return /^monitored:[0-9a-f]{64}$/u.test(value);
  switch (providerKey) {
    case "registry_frame":
      return /^(?:au_abn:[0-9]{11}|br_cnpj:[0-9]{14})$/u.test(value);
    case "wikidata":
      return /^wikidata:Q[1-9]\d{0,15}$/u.test(value);
    case "openstreetmap":
      return /^osm:(?:node|way|relation)\/\d{1,20}$/u.test(value);
    case "ted":
      return /^ted:\d{1,9}(?:-\d{4})?:\d{1,6}$/u.test(value);
    case "openfda":
      return /^openfda:(?:\d{1,32}|[0-9a-f]{64})$/u.test(value);
    case "opencorporates":
      // 注册号可能含空格/斜杠 → externalId 用包含辖区的确定性摘要（同 openfda 的哈希形态）。
      return /^opencorporates:[0-9a-f]{64}$/u.test(value);
    case "companies_house_registry":
      // UK 注册号：8 位数字或 2 字母前缀 + 6 位（SC/NI/OC/FC…），大写字母数字。
      return /^companies_house_registry:[A-Z0-9]{1,12}$/u.test(value);
    case "channel_catalog":
      return /^channel_catalog:[0-9a-f-]{36}:[0-9a-f-]{36}$/iu.test(value);
    case "google_places":
      return /^google_places:[0-9a-f]{64}$/u.test(value);
    default:
      return validGenericExternalId(value);
  }
}
