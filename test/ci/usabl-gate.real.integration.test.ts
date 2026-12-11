/**
 * ci/usabl-gate.sh on the screen this repository's own gate judges, end to end in real Chromium.
 * Gated behind USABL_INTEGRATION=1 like the other real-browser suites, because the judge launches
 * Chromium with its sandbox on.
 *
 * Each case is a scratch repository whose base holds this repository's own config, with only the
 * origin moved to a free port, and whose head adds the self-gate screen. The build archive holds
 * the head's fixtures/live folder, packed the way build-app packs a build. The script unpacks it,
 * serves it, and runs the judge. The clean screen must pass with exit 0. The same screen with its
 * field's label taken away must block with exit 1, a regression, also when Chromium is only in the
 * folder PLAYWRIGHT_BROWSERS_PATH names, as in Playwright's own container image.
 */
import { readFileSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Result, UsablConfig } from '../../src/contracts/index.js';
import { bundle, makeWork, removeWork, ROOT } from '../support/real-stop-hook.js';
import { changeRepository, freePort, packBuild, runGate, type Files } from '../support/usabl-gate.js';

const SCREEN_FILE = 'fixtures/live/self-gate-screen.html';
const SHARED_FILE = 'fixtures/live/shared.css';
const CONFIG_ORIGIN = 'http://127.0.0.1:5173';
const LABEL = '<label for="release-name">Release name</label>\n    ';

let work = '';
let engine = '';
let cases = 0;

// The browsers folder the runner installed Chromium in: the folder above chromium-<revision> in the
// path Playwright gives for it.
function browsersFolder(): string {
  const parts = chromium.executablePath().split('/');
  let index = parts.length - 1;
  while (index > 0 && !/^chromium(?:_[a-z0-9._-]+_special)?-\d+$/i.test(parts[index] ?? '')) index -= 1;
  if (index === 0) throw new Error('Playwright names no Chromium folder');
  return parts.slice(0, index).join('/');
}

async function runScreen(screen: string, options: { env?: Record<string, string>; changeUnmappedFile?: boolean } = {}): Promise<{ code: number | null; stdout: string; stderr: string; result: Result }> {
  cases += 1;
  const name = `case-${String(cases)}`;
  const port = await freePort();
  const config = await readFile(join(ROOT, 'usabl.config.json'), 'utf8');
  expect(config).toContain(CONFIG_ORIGIN);
  const policy = JSON.parse(config.split(CONFIG_ORIGIN).join(`http://127.0.0.1:${String(port)}`)) as UsablConfig;
  const base: Files = { '.gitignore': '.usabl/\n' };
  let changed: Files = { [SCREEN_FILE]: screen };
  if (options.changeUnmappedFile) {
    policy.uiFileGlobs = [...policy.uiFileGlobs, SHARED_FILE];
    base[SCREEN_FILE] = screen;
    changed = { [SHARED_FILE]: 'h1 { font-weight: bold; }\n' };
  }
  base['usabl.config.json'] = JSON.stringify(policy);
  const made = await changeRepository(join(work, 'repos', name), base, changed);
  const archive = join(work, `${name}-build.tar`);
  const digest = packBuild(join(made.repo, 'fixtures', 'live'), archive);
  const out = join(work, 'out', name);
  const run = await runGate(made.repo, {
    USABL_BASE: made.base,
    USABL_HEAD: made.head,
    USABL_TRUSTED_REF: 'refs/remotes/origin/main',
    USABL_ENGINE: engine,
    USABL_BUILD_ARCHIVE: archive,
    USABL_BUILD_SHA256: digest,
    USABL_OUT: out,
    ...options.env,
  });
  const result = JSON.parse(readFileSync(join(out, 'usabl-result.json'), 'utf8')) as Result;
  expect(result.judge).toMatchObject({ isolatedBrowser: true, blockedRequests: 0, buildDigest: digest });
  return { ...run, result };
}

describe.skipIf(process.env['USABL_INTEGRATION'] !== '1')('ci/usabl-gate.sh in real Chromium', { timeout: 240_000 }, () => {
  let clean = '';

  beforeAll(async () => {
    work = await makeWork('usabl-gate-real-');
    await bundle(work, 'engine');
    engine = join(work, 'engine');
    await mkdir(join(work, 'out'));
    clean = await readFile(join(ROOT, SCREEN_FILE), 'utf8');
    expect(clean).toContain(LABEL);
  }, 240_000);

  afterAll(async () => {
    await removeWork(work);
  });

  it('passes the clean self-gate screen with exit 0, verified', async () => {
    const run = await runScreen(clean);
    expect(run.code, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toMatch(/usabl gate: pass\./);
    expect(run.result.verdict).toBe('verified');
    expect(run.result.coverage.affected.map((screen) => screen.screenId)).toEqual(['self-gate']);
    expect(run.result.findings).toEqual([]);
  });

  it('blocks the screen with an unlabeled field with exit 1, a regression', async () => {
    const run = await runScreen(clean.replace(LABEL, ''));
    expect(run.code, run.stdout + run.stderr).toBe(1);
    expect(run.stdout).toMatch(/usabl gate: block \(exit 1\)/);
    expect(run.result.accessibilityVerdict).toBe('regression');
    expect(run.result.findings.some((finding) => finding.status === 'new')).toBe(true);
  });

  it('scans the registered screen and keeps a gap for an unmapped UI file', async () => {
    const run = await runScreen(clean, { changeUnmappedFile: true });
    expect(run.code, run.stdout + run.stderr).toBe(3);
    expect(run.result.accessibilityVerdict).toBe('not_covered');
    expect(run.result.coverage.unresolvedFiles).toContain(SHARED_FILE);
    expect(run.result.coverage.affected).toEqual([]);
    expect(run.result.coverage.additionalScreens?.map(screen => screen.screenId)).toEqual(['self-gate']);
    expect(run.result.screens).toMatchObject([{ screenId: 'self-gate', reachedSelectorPresent: true, gaps: [] }]);
    const stops = run.result.screens[0]?.stops ?? [];
    expect(stops.some(stop => stop.announcement.some(token => token.kind === 'name' && token.text === 'Release name'))).toBe(true);
  });

  it("blocks the same screen with exit 1 when Chromium is only in PLAYWRIGHT_BROWSERS_PATH, as in Playwright's own image", async () => {
    // HOME holds no Chromium, and PLAYWRIGHT_BROWSERS_PATH names the folder the runner installed it
    // in, as Playwright's image sets it to /ms-playwright.
    const home = join(work, 'home-without-chromium');
    await mkdir(home);
    const run = await runScreen(clean.replace(LABEL, ''), { env: { HOME: home, PLAYWRIGHT_BROWSERS_PATH: browsersFolder() } });
    expect(run.code, run.stdout + run.stderr).toBe(1);
    expect(run.stdout).toMatch(/usabl gate: block \(exit 1\)/);
    expect(run.result.accessibilityVerdict).toBe('regression');
  });
});
