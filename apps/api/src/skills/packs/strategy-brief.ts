import type { PackManifest } from "./pack-manifest";

export interface StrategyContextSelectors {
  readonly industries?: readonly string[];
  readonly markets?: readonly string[];
  readonly motions?: readonly string[];
}

export function packMatchesSelectors(
  manifest: PackManifest,
  selectors: StrategyContextSelectors,
): boolean {
  const tags = manifest.tags;
  if (!tags) return true; // 无标签 = 通用包（合规/数据源边界等）
  const intersects = (
    packValues: readonly string[] | undefined,
    selected: readonly string[] | undefined,
  ): boolean =>
    packValues !== undefined &&
    selected !== undefined &&
    packValues.some((value) => selected.includes(value));
  const anyTagged =
    (tags.industries?.length ?? 0) + (tags.markets?.length ?? 0) + (tags.motions?.length ?? 0) > 0;
  if (!anyTagged) return true;
  return (
    intersects(tags.industries, selectors.industries) ||
    intersects(tags.markets, selectors.markets) ||
    intersects(tags.motions, selectors.motions)
  );
}
