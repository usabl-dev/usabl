/**
 * ci/usabl-gate.sh, the gate for a CI other than GitHub Actions. Each case runs the script with
 * `sh` on a scratch git repository, against an engine bundled from this source, and checks the exit
 * code the CI gate guide gives for it: 0 pass, 1 regression, 2 accessibility passes but a guarded
 * file changed, 3 not covered, and 4 could not run.
 *
 * No case here opens a page in a browser. A change with no UI file is nothing to check, a guarded
 * change with no UI file is decided without a scan, and a UI file no screen covers is not covered
 * before any screen opens. Every case that cannot run stops before the engine checks anything. The
 * real-browser cases, a verified screen and a regression, are in usabl-gate.real.integration.test.ts.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Result } from '../../src/contracts/index.js';
import { bundle, makeWork, removeWork, ROOT } from '../support/real-stop-hook.js';
import { changeRepository, freePort, GATE_SCRIPT, git, packBuild, runGate, type Change } from '../support/usabl-gate.js';

const MARKER = '<!-- usabl-report -->';
const TRUSTED_REF = 'refs/remotes/origin/main';
const ABSENT_COMMIT = '0123456789abcdef0123456789abcdef01234567';

function configFor(port: number): object {
  const origin = `http://127.0.0.1:${String(port)}`;
  return {
    appBaseUrl: origin,
    uiFileGlobs: ['site/**'],
    discovery: { routerFile: '', wideBlastGlobs: [] },
    surfaces: [{ id: 'home', url: `${origin}/index.html`, files: ['site/index.html'], reachedWhen: '#home' }],
    guardedPaths: ['policy/'],
  };
}

const PAGE = '<!doctype html>\n<html lang="en"><head><title>Home</title></head><body><main id="home"><h1>Home</h1></main></body></html>\n';

let work = '';
let engine = '';
let archive = '';
let digest = '';
let cases = 0;

interface Scenario extends Change {
  out: string;
  inputs: Record<string, string>;
}

// A repository whose base holds the config, one screen, a guarded policy file, and a README, and a
// change on top. The inputs are the ones a CI would set for it.
async function scenario(change: Record<string, string>): Promise<Scenario> {
  cases += 1;
  const name = `case-${String(cases)}`;
  const port = await freePort();
  const made = await changeRepository(
    join(work, 'repos', name),
    {
      '.gitignore': '.usabl/\n',
      'usabl.config.json': JSON.stringify(configFor(port), null, 2) + '\n',
      'site/index.html': PAGE,
      'policy/rules.json': '{"version":1}\n',
      'README.md': 'An app.\n',
    },
    change,
  );
  const out = join(work, 'out', name);
  return {
    ...made,
    out,
    inputs: {
      USABL_BASE: made.base,
      USABL_HEAD: made.head,
      USABL_TRUSTED_REF: TRUSTED_REF,
      USABL_ENGINE: engine,
      USABL_BUILD_ARCHIVE: archive,
      USABL_OUT: out,
    },
  };
}

function resultOf(out: string): Result {
  return JSON.parse(readFileSync(join(out, 'usabl-result.json'), 'utf8')) as Result;
}

// A run the script could not complete exits 4, says so, and never says pass.
function expectCouldNotRun(run: { code: number | null; stdout: string; stderr: string }, why: RegExp): void {
  expect(run.code, run.stdout + run.stderr).toBe(4);
  expect(run.stderr).toMatch(/usabl gate: could not run \(exit 4\)/);
  expect(run.stderr).toMatch(why);
  expect(run.stdout).not.toMatch(/usabl gate: pass/);
}

beforeAll(async () => {
  work = await makeWork('usabl-gate-');
  await bundle(work, 'engine');
  engine = join(work, 'engine');
  await mkdir(join(work, 'out'));
  await mkdir(join(work, 'build'));
  await writeFile(join(work, 'build', 'index.html'), PAGE);
  archive = join(work, 'usabl-app-build.tar');
  digest = packBuild(join(work, 'build'), archive);
}, 240_000);

afterAll(async () => {
  await removeWork(work);
});

describe('ci/usabl-gate.sh exit codes', { timeout: 180_000 }, () => {
  it('passes a change that touches no UI file, with exit 0, and writes the Result and the report', async () => {
    const s = await scenario({ 'README.md': 'An app, now documented.\n' });
    const run = await runGate(s.repo, s.inputs);
    expect(run.code, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toMatch(/usabl gate: pass\. Accessibility and policy both pass for this head\./);
    const result = resultOf(s.out);
    expect(result.coverage.nothingToCheck).toBe(true);
    expect(result.verdict).toBeNull();
    // The Result records the judge's isolated browser and the digest of the archive the script read.
    expect(result.judge).toMatchObject({ isolatedBrowser: true, buildDigest: digest });
    const report = readFileSync(join(s.out, 'usabl-comment.md'), 'utf8');
    expect(report.startsWith(MARKER)).toBe(true);
    expect(run.stdout).toContain(MARKER);
  });

  it('takes its inputs from arguments as well as from plain environment variables', async () => {
    const s = await scenario({ 'README.md': 'An app, now documented.\n' });
    const run = await runGate(s.repo, {}, [
      '--base', s.base,
      '--head', s.head,
      '--trusted-ref', TRUSTED_REF,
      '--engine', engine,
      '--build', archive,
      '--out', s.out,
      '--build-sha256', digest,
    ]);
    expect(run.code, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toMatch(/usabl gate: pass/);
  });

  it('blocks a guarded change with exit 2, and says a code owner must approve it', async () => {
    const s = await scenario({ 'policy/rules.json': '{"version":2}\n' });
    const run = await runGate(s.repo, s.inputs);
    expect(run.code, run.stdout + run.stderr).toBe(2);
    expect(run.stdout).toMatch(/usabl gate: block \(exit 2\)/);
    expect(run.stdout).toMatch(/code owner/);
    expect(resultOf(s.out).verdict).toBe('approval_required');
  });

  it('blocks a UI file that no screen covers with exit 3', async () => {
    const s = await scenario({ 'site/extra.html': PAGE });
    const run = await runGate(s.repo, s.inputs);
    expect(run.code, run.stdout + run.stderr).toBe(3);
    expect(run.stdout).toMatch(/usabl gate: block \(exit 3\)/);
    expect(resultOf(s.out).accessibilityVerdict).toBe('not_covered');
  });
});

describe('ci/usabl-gate.sh could not run (exit 4)', { timeout: 180_000 }, () => {
  it('when the base commit is not in the clone, before the engine runs', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, USABL_BASE: ABSENT_COMMIT });
    expectCouldNotRun(run, /the base commit 0123456789abcdef0123456789abcdef01234567 is not in this clone/);
    expect(existsSync(s.out)).toBe(false);
  });

  it('when the trusted ref names no commit', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, USABL_TRUSTED_REF: 'refs/remotes/origin/missing' });
    expectCouldNotRun(run, /the trusted ref refs\/remotes\/origin\/missing names no commit in this clone/);
    expect(existsSync(s.out)).toBe(false);
  });

  it('in a shallow clone, even when both commits and the trusted ref are there', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const shallow = join(work, 'repos', `shallow-${String(cases)}`);
    git(work, 'clone', '-q', '--depth', '1', '--no-single-branch', `file://${s.repo}`, shallow);
    expect(git(shallow, 'rev-parse', '--is-shallow-repository')).toBe('true');
    expect(git(shallow, 'rev-parse', 'HEAD')).toBe(s.head);
    expect(git(shallow, 'rev-parse', TRUSTED_REF)).toBe(s.base);
    const run = await runGate(shallow, s.inputs);
    expectCouldNotRun(run, /this clone is shallow/);
    expect(existsSync(s.out)).toBe(false);
  });

  it('when an input is missing', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const { USABL_HEAD: _head, ...inputs } = s.inputs;
    const run = await runGate(s.repo, inputs);
    expectCouldNotRun(run, /the head commit is not set: give USABL_HEAD or --head/);
  });

  it('when the checkout is not at the head commit', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    git(s.repo, 'switch', '-q', 'main');
    const run = await runGate(s.repo, s.inputs);
    expectCouldNotRun(run, /the checkout is at .*, not at the head commit/);
  });

  it('when the base commit is not on the trusted ref', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    // The head is on the change branch, not on main, so policy at it is not trusted.
    const run = await runGate(s.repo, { ...s.inputs, USABL_BASE: s.head });
    expectCouldNotRun(run, /is not on the trusted ref/);
    expect(existsSync(s.out)).toBe(false);
  });

  it('when the trusted ref is a short name git could read as a tag or a branch', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, USABL_TRUSTED_REF: 'origin/main' });
    expectCouldNotRun(run, /must be a full ref name that starts with refs\//);
  });

  it('when the checkout holds a change git does not ignore', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    await writeFile(join(s.repo, 'site', 'built.html'), PAGE);
    const run = await runGate(s.repo, s.inputs);
    expectCouldNotRun(run, /the checkout has changes git does not ignore/);
  });

  it('when the engine is inside the checkout, and never runs it', async () => {
    const planted = join(work, `planted-engine-ran-${String(cases + 1)}`);
    const s = await scenario({ 'tools/usabl/dist/cli.js': `require('node:fs').writeFileSync(${JSON.stringify(planted)}, 'ran');\n` });
    const run = await runGate(s.repo, { ...s.inputs, USABL_ENGINE: join(s.repo, 'tools', 'usabl') });
    expectCouldNotRun(run, /the engine is inside the checkout/);
    expect(existsSync(planted)).toBe(false);
  });

  it('when the folder for the result is inside the checkout', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, USABL_OUT: join(s.repo, 'usabl-out') });
    expectCouldNotRun(run, /the folder for the result is inside the checkout/);
    expect(existsSync(join(s.repo, 'usabl-out'))).toBe(false);
  });

  it('when the folder for the result already exists', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    await mkdir(s.out);
    const run = await runGate(s.repo, s.inputs);
    expectCouldNotRun(run, /could not make the folder for the result/);
  });

  it('when the build archive does not match the digest the build job gave', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, USABL_BUILD_SHA256: '0'.repeat(64) });
    expectCouldNotRun(run, /the build archive does not match USABL_BUILD_SHA256/);
  });

  it('on a Result that does not record the isolated browser, even when enforce would pass it', async () => {
    // An engine that runs the real check, then drops the judge block from the Result it prints.
    // usabl enforce accessibility passes that Result, so only the script's own check stops it.
    const forged = join(work, 'forged-engine');
    await mkdir(join(forged, 'dist'), { recursive: true });
    await writeFile(join(forged, 'package.json'), '{"type":"module"}\n');
    const real = join(engine, 'dist', 'cli.js');
    await writeFile(
      join(forged, 'dist', 'cli.js'),
      [
        "import { spawnSync } from 'node:child_process';",
        "if (process.argv[2] === 'check') {",
        `  const ran = spawnSync(process.execPath, [${JSON.stringify(real)}, ...process.argv.slice(2)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });`,
        '  const result = JSON.parse(ran.stdout);',
        '  delete result.judge;',
        '  process.stdout.write(JSON.stringify(result));',
        '  process.exit(ran.status ?? 4);',
        '}',
        `await import(${JSON.stringify(real)});`,
        '',
      ].join('\n'),
    );
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, USABL_ENGINE: forged });
    expectCouldNotRun(run, /the Result does not record the isolated browser/);
    // The forged Result really is one enforce accessibility passes.
    const enforced = spawnSync(process.execPath, [real, 'enforce', 'accessibility'], { input: readFileSync(join(s.out, 'usabl-result.json')), encoding: 'utf8' });
    expect(enforced.status).toBe(0);
  });
});

const probe = spawnSync('shellcheck', ['--version'], { encoding: 'utf8' });
const HAS_SHELLCHECK = probe.error === undefined && probe.status === 0;
const IN_CI = (process.env['CI'] ?? '') !== '';

describe('ci/usabl-gate.sh as a file', () => {
  it.skipIf(!HAS_SHELLCHECK && !IN_CI)('passes shellcheck as POSIX sh, with no code left out', () => {
    // CI must run this. On a machine without shellcheck and without CI it skips.
    expect(HAS_SHELLCHECK, 'shellcheck is not installed').toBe(true);
    const checked = spawnSync('shellcheck', ['--norc', '--shell', 'sh', '--severity', 'style', GATE_SCRIPT], { encoding: 'utf8' });
    expect(checked.stdout + checked.stderr).toBe('');
    expect(checked.status).toBe(0);
  });

  it('starts with a POSIX sh line', () => {
    expect(readFileSync(GATE_SCRIPT, 'utf8').split('\n')[0]).toBe('#!/bin/sh');
  });

  it('is printed in the CI gate guide byte for byte', () => {
    const guide = readFileSync(join(ROOT, 'docs', 'guides', 'ci-gate.md'), 'utf8');
    const begin = '<!-- usabl-gate.sh begins -->\n\n```sh\n';
    const end = '```\n\n<!-- usabl-gate.sh ends -->';
    const start = guide.indexOf(begin);
    const stop = guide.indexOf(end);
    expect(start).toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(start);
    expect(guide.slice(start + begin.length, stop)).toBe(readFileSync(GATE_SCRIPT, 'utf8'));
  });
});
