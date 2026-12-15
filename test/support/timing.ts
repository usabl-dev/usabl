/**
 * One budget for every test that waits on a real out-of-process thing: a spawned subprocess
 * (`npm run ...`) or a launched browser. These tests are the only ones whose outcome a busy
 * machine can change, because their clock is the wall clock, not a virtual one.
 *
 * The policy, decided once here rather than tuned per test:
 *   - A real-process test gets a budget generous enough that machine load cannot decide the
 *     outcome. The assertion (does it fail closed, does it wait for the right signal) is
 *     correct regardless of load; only the wall-clock ceiling ever caused a red, so the ceiling
 *     is set high enough that a full suite and a browser running alongside cannot reach it.
 *   - A pure-logic or fake-timer test keeps its default or virtual budget. `vi.useFakeTimers`
 *     advances a virtual clock, so those tests are immune to load and must not inherit this
 *     number; doing so would only hide a genuine hang behind a long timeout.
 *
 * If a real-process test ever needs a tighter budget on purpose, it says so at the test with
 * the reason, so the next person does not raise it blindly. The default is this shared value.
 *
 * Tests that launch Chromium use the limits below, one per kind of test. Some older files keep a
 * larger limit of their own, chosen on purpose and named at the test.
 *
 * The number is deliberately far above the few seconds these operations take when idle. A
 * genuine hang then costs this long to surface, which is the right trade for a handful of
 * out-of-process tests: a slow failure beats a flaky one in a suite whose whole product claim
 * is that a green result is proof.
 */
export const REAL_PROCESS_BUDGET_MS = 60_000;

/*
 * Time limits for tests that launch Chromium or wait out a real product timer.
 *
 * The rule: a limit is at least three times the longest time the test took on this machine
 * during a full parallel run, rounded up to the limit for its kind. A runner three times slower
 * then still passes, so a red means the product is wrong, not that the machine was busy.
 *
 * A test that would need more than 60 seconds by this rule does not get a larger limit here. A
 * large limit would hide a slow product path. Such a test keeps the limit it has and is named
 * for a later look. The one exception is a test that repeats a scan the product bounds, several
 * times on purpose. It sets its own limit by the same rule, in a named constant at the test that
 * says how many scans it runs and how long they took.
 *
 * Use the constant for the kind of test, not a new number.
 */

/** A beforeAll or afterAll that launches or closes Chromium, or starts or stops the page server beside it. */
export const BROWSER_HOOK_LIMIT_MS = 30_000;

/**
 * A test that opens one page in a launched browser and runs one scan or a few page reads. Measured
 * at up to 15.1 seconds on a heavily loaded machine. Three times that is 45.3 seconds, so the limit
 * is 50 seconds.
 */
export const ONE_SCAN_LIMIT_MS = 50_000;

/**
 * A test that scans a page and also waits: for a readiness signal, for content that mounts late,
 * for a readiness budget to run out, or for a second scan. Measured at up to 20 seconds.
 */
export const SCAN_WITH_WAIT_LIMIT_MS = 60_000;

/** A test with no browser that waits out a real product timer of up to three seconds. */
export const REAL_TIMER_WAIT_LIMIT_MS = 15_000;
