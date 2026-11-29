/**
 * Zero-dependency Vitest v4 reporter that fails closed when a Vitest run
 * executes 0 real test cases (`passed + failed === 0`), or — when
 * `VITEST_REQUIRE_EVERY_FILE=1` is set on targeted suite invocations — when any
 * targeted spec file skips all of its tests.
 */
export default class NonEmptyVitestReporter {
  onTestRunEnd(testModules) {
    let executed = 0;
    const zeroExecutedModules = [];

    for (const mod of testModules ?? []) {
      let modExecuted = 0;
      const tests = mod?.children?.allTests?.() ?? [];
      for (const testCase of tests) {
        const state = testCase?.result?.()?.state;
        if (state === "passed" || state === "failed") {
          executed += 1;
          modExecuted += 1;
        }
      }
      if (modExecuted === 0) {
        zeroExecutedModules.push(mod?.moduleId ?? "<unknown>");
      }
    }

    const requireEveryFile = process.env.VITEST_REQUIRE_EVERY_FILE === "1";
    if (
      executed === 0 ||
      (requireEveryFile && zeroExecutedModules.length > 0)
    ) {
      process.exitCode = 1;
      console.error(
        `[ZERO_TESTS_GUARD] vitest executed=${executed}, allSkippedModules=${JSON.stringify(zeroExecutedModules)}`,
      );
    }
  }
}
