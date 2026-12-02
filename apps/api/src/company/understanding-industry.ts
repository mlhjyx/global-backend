const ACTIVITY_LABELS = {
  manufacturing: '制造',
  service: '服务',
  distribution: '经销',
  utility: '公用事业供应',
} as const;

const EQUIPMENT_INDUSTRIES = [
  { code: '27', alias: /工业自动化|变频器|伺服驱动|\b(?:industrial automation|variable (?:frequency|speed) drives?|servo drives?|inverters?)\b/iu },
  { code: '28', alias: /激光切割(?:机|设备|装备)|冷水机|空压机|空气压缩机|空气压缩设备|空气与气体压缩设备|工业阀门|不锈钢泵|泵及供水系统|\b(?:laser cutting (?:machines?|equipment)|chillers?|air compressors?|industrial valves?|centrifugal pumps?|stainless steel pumps?)\b/iu },
] as const;

export function describeWebsiteIndustry(raw: string, activity: string | undefined): string {
  const industry = raw.trim();
  if (!industry || !activity || !Object.hasOwn(ACTIVITY_LABELS, activity)) return industry;
  const label = ACTIVITY_LABELS[activity as keyof typeof ACTIVITY_LABELS];
  if (industry.endsWith(label)) return industry;
  return `${industry.slice(0, 490).trimEnd()}（${label}）`;
}

export function isNonManufacturingIndustry(raw: string): boolean {
  const activity = /（(制造|服务|经销|公用事业供应)）$/u.exec(raw)?.[1];
  if (activity) return activity !== ACTIVITY_LABELS.manufacturing;
  return /加工服务|维修服务|经销|批发|公用事业|\b(?:fabrication services?|repair services?|distribut(?:or|ion)|wholesal(?:er|e)|utilities)\b/iu.test(raw);
}

/** The seller's business activity takes precedence over the product's downstream use. */
export function suggestEquipmentIndustry(raw: string): '27' | '28' | null {
  if (isNonManufacturingIndustry(raw)) return null;

  // Prefer the first named area when the seller describes several business lines.
  const matches = EQUIPMENT_INDUSTRIES.flatMap(({ code, alias }) => {
    const index = raw.search(alias);
    return index >= 0 ? [{ code, index }] : [];
  });
  return matches.sort((a, b) => a.index - b.index)[0]?.code ?? null;
}
