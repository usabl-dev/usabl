/**
 * Verifies that the demo app's repaired clusters screen and its settings screen
 * are a zero-finding oracle: the engine reports verified, mints a receipt, exits
 * 0, scans the required screens and leaves no coverage gap. The demo's repaired
 * preview keeps the source unchanged on every route.
 *
 * It runs against a disposable clone of the demo app whose `usabl` package links
 * to this engine repository. The real checkout is never written to and must have
 * a clean `git status` before and after.
 *
 * Run it with:
 *   USABL_FIXTURE_APP_CWD=/path/to/usabl-app npm run test:demo-integration
 *
 * It needs the demo app checkout, Playwright's Chromium, and a built engine
 * (`dist/`; the npm script builds first). Without USABL_FIXTURE_APP_CWD the suite
 * skips. With a path that is not the demo app it fails.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UsablConfig } from '../../src/contracts/index.js';
import { buildDeps } from '../../src/deps/build.js';
import { run } from '../../src/run.js';
import {
  assertRealAppClean,
  budgetsFor,
  createDisposableApp,
  fixtureReadyTimeoutMs,
  loadFixtureConfig,
  normalizeFindings,
  requestFixtureApp,
  startFixtureServer,
  stopFixtureServer,
  type DisposableApp,
  type FixtureServer,
} from './fixture-app.js';

const FIXTURE_CHANGED_FILES = ['src/pages/Clusters.tsx', 'src/pages/Settings.tsx'];
const EXPECTED_AFFECTED = ['clusters', 'settings'];
const EXPECTED_ADDITIONAL = ['deployments', 'overview'];
const EXPECTED_SCREENS = [...EXPECTED_AFFECTED, ...EXPECTED_ADDITIONAL].sort();
const TIMEOUT_MARGIN_MS = 60_000;
// Git calls in beforeAll: status, rev-parse, clone, checkout, rev-parse.
const SETUP_GIT_CALLS = 5;

const fixture = requestFixtureApp();
const budgets = fixture.kind === 'run' ? budgetsFor(fixtureReadyTimeoutMs(fixture.cwd)) : null;
const testTimeoutMs = budgets === null ? 0 : EXPECTED_SCREENS.length * budgets.readyTimeoutMs + TIMEOUT_MARGIN_MS;
const setupTimeoutMs = budgets === null ? 0 : SETUP_GIT_CALLS * budgets.gitMs + budgets.serverStartMs + TIMEOUT_MARGIN_MS;
const teardownTimeoutMs = budgets === null ? 0 : budgets.gitMs + TIMEOUT_MARGIN_MS;

function fixtureConfig(cwd: string, baseUrl: string): UsablConfig {
  const config = loadFixtureConfig(cwd, baseUrl);
  return {
    ...config,
    surfaces: config.surfaces.map((surface) => {
      const url = new URL(surface.url);
      url.searchParams.set('preview', 'repaired');
      return { ...surface, url: url.href };
    }),
  };
}

describe('fixture clean oracle integration', () => {
  if (fixture.kind === 'skip') {
    it('runs only against the live demo app', ({ skip }) => {
      skip(fixture.note);
    });
    return;
  }

  const realAppCwd = fixture.cwd;
  let app: DisposableApp | null = null;
  let server: FixtureServer | null = null;

  beforeAll(async () => {
    app = await createDisposableApp(realAppCwd);
    console.info(`[fixture clean] clone ${app.cwd} at ${app.head}; node_modules/usabl -> ${app.enginePath}`);
    server = await startFixtureServer(app, '/settings');
  }, setupTimeoutMs);

  afterAll(async () => {
    try {
      if (server !== null) {
        await stopFixtureServer(server);
      }
    } finally {
      if (app !== null) {
        await app.dispose();
      }
      await assertRealAppClean(realAppCwd, 'after the suite finished');
    }
  }, teardownTimeoutMs);

  it(
    'treats the fixed fixture variant as a verified zero-finding oracle',
    async () => {
      if (app === null || server === null) {
        throw new Error('fixture app and server were not started');
      }
      const config = fixtureConfig(app.cwd, server.baseUrl);
      const deps = await buildDeps(config, { cwd: app.cwd });
      try {
        const result = await run(deps, config, { changedFiles: FIXTURE_CHANGED_FILES });
        const findings = normalizeFindings(result.findings);
        console.info(
          `[fixture clean] verdict=${result.verdict} exit=${result.exitCode} findings=${findings.length} ` +
            `screens=[${result.screens.map((screen) => screen.screenId).sort().join(', ')}]`,
        );

        expect(findings, `findings were ${JSON.stringify(result.findings, null, 2)}`).toEqual([]);
        expect(result.verdict, `result was ${result.summary}`).toBe('verified');
        expect(result.receipt).not.toBeNull();
        expect(result.exitCode).toBe(0);
        expect(result.coverage.affected.map((screen) => screen.screenId).sort()).toEqual(EXPECTED_AFFECTED);
        expect(result.coverage.additionalScreens?.map((screen) => screen.screenId).sort()).toEqual(EXPECTED_ADDITIONAL);
        expect(result.screens.map((screen) => screen.screenId).sort()).toEqual(EXPECTED_SCREENS);
        expect(result.coverage.gaps).toEqual([]);
      } finally {
        await deps.browser.close();
      }
    },
    testTimeoutMs,
  );
});
