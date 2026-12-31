/**
 * Detects scripts/regression/*.test.mjs files that are not executed in .github/workflows/ci.yml
 * (ignoring commented-out YAML lines and explicitly documented local-only candidate E2E tests).
 */
export function findOrphanRegressionTests(paths, ciYamlText, localOnlyTests = new Set()) {
  const activeCiLines = String(ciYamlText || '')
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n');
  const orphans = [];
  for (const path of paths) {
    if (!/^scripts\/regression\/[^/]+\.test\.mjs$/.test(path)) continue;
    if (localOnlyTests.has(path)) continue;
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`(?:^|[\\s'"])${escaped}(?:$|[\\s'"])`).test(activeCiLines)) {
      orphans.push(path);
    }
  }
  return orphans;
}
