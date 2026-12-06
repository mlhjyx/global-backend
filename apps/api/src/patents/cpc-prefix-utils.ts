/**
 * CPC / IPC 分类号规范化与多级前缀提取纯函数（供离线导入器与在线查询服务共用）。
 *
 * 按 #1307 审查建议 8 与规格 §6.3 第 4 条：
 * GIN 数组索引仅支持整元素等值重叠（&&），因此导入器同时向 `cpc_prefixes` / `ipc_prefixes`
 * 填入 3 位大类（如 `B65`）、4 位小类（如 `B65B`）与斜杠前大组号（如 `B65B5`），查询侧将传入前缀
 * 按相同规则规范化即可在任意层级精确命中 GIN 索引。
 */

export function normalizeClassificationCode(rawCode: string): string | null {
  const compact = rawCode.trim().toUpperCase().replace(/\s+/gu, '');
  if (!compact || !/^[A-HY][0-9]{2}[A-Z]?/u.test(compact)) {
    return null;
  }
  return compact;
}

export function extractClassificationPrefixes(codes: ReadonlyArray<string>): string[] {
  const prefixes = new Set<string>();
  for (const raw of codes) {
    const code = normalizeClassificationCode(raw);
    if (!code) continue;
    if (code.length >= 3) {
      prefixes.add(code.slice(0, 3));
    }
    if (code.length >= 4 && /^[A-HY][0-9]{2}[A-Z]/u.test(code)) {
      prefixes.add(code.slice(0, 4));
    }
    const slashIdx = code.indexOf('/');
    const mainGroup = slashIdx > 0 ? code.slice(0, slashIdx) : code;
    if (mainGroup.length >= 4) {
      prefixes.add(mainGroup);
    }
    prefixes.add(code);
  }
  return [...prefixes].sort();
}

export function normalizeQueryPrefixList(prefixes: ReadonlyArray<string>): string[] {
  const out = new Set<string>();
  for (const raw of prefixes) {
    const clean = raw.trim().toUpperCase().replace(/\s+/gu, '').replace(/\/$/u, '');
    if (clean.length >= 3 && /^[A-HY][0-9]{2}/u.test(clean)) {
      out.add(clean);
    }
  }
  return [...out];
}

export function computePrimaryPrefixCounts(
  primaryCodes: ReadonlyArray<string>,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const raw of primaryCodes) {
    const code = normalizeClassificationCode(raw);
    if (!code) continue;
    const perCodeKeys = new Set<string>();
    if (code.length >= 3) perCodeKeys.add(code.slice(0, 3));
    if (code.length >= 4 && /^[A-HY][0-9]{2}[A-Z]/u.test(code)) {
      perCodeKeys.add(code.slice(0, 4));
    }
    const slashIdx = code.indexOf('/');
    const mainGroup = slashIdx > 0 ? code.slice(0, slashIdx) : code;
    if (mainGroup.length >= 4) perCodeKeys.add(mainGroup);
    for (const key of perCodeKeys) {
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  return counts;
}
