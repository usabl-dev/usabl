/**
 * ci/usabl-gate.sh, the gate for a CI other than GitHub Actions. Each case runs the script with
 * `sh` on a scratch git repository, against an engine bundled from this source, and checks the exit
 * code the CI gate guide gives for it: 0 pass, 1 regression, 2 accessibility passes but a guarded
 * file changed, 3 not covered, and 4 could not run.
 *
 * The unmapped UI fixture has no registered screens. The real Chromium suite also covers an
 * unmapped edit in an app with a registered screen.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Result } from '../../src/contracts/index.js';
import { headlessShellPathFor, headlessShellRevision, readPlaywrightBrowsersList } from '../../src/deps/scanner-versions.js';
import { bundle, makeWork, removeWork, ROOT } from '../support/real-stop-hook.js';
import { changeRepository, commitFiles, freePort, GATE_SCRIPT, git, packBuild, runGate, type Change, type Files } from '../support/usabl-gate.js';

const MARKER = '<!-- usabl-report -->';
const TRUSTED_REF = 'refs/remotes/origin/main';
const ABSENT_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const RUNNER_PATH = process.env['PATH'] ?? '/usr/bin:/bin';
const IN_CI = (process.env['CI'] ?? '') !== '';

// A C compiler, for the case that builds a shared library. CI must have one.
const ccProbe = spawnSync('cc', ['--version'], { encoding: 'utf8' });
const HAS_CC = ccProbe.error === undefined && ccProbe.status === 0;

// The mkdir the runner has, for a planted program that must still make the folder.
const RUNNER_MKDIR = spawnSync('sh', ['-c', 'command -v mkdir'], { encoding: 'utf8', env: { PATH: RUNNER_PATH } }).stdout.trim();

function configFor(port: number, guardedPaths: string[] = ['policy/']): object {
  const origin = `http://127.0.0.1:${String(port)}`;
  return {
    appBaseUrl: origin,
    uiFileGlobs: ['site/**'],
    discovery: { routerFile: '', wideBlastGlobs: [] },
    surfaces: [{ id: 'home', url: `${origin}/index.html`, files: ['site/index.html'], reachedWhen: '#home' }],
    guardedPaths,
  };
}

function configText(config: object): string {
  return JSON.stringify(config, null, 2) + '\n';
}

const PAGE = '<!doctype html>\n<html lang="en"><head><title>Home</title></head><body><main id="home"><h1>Home</h1><button type="button">Save</button></main></body></html>\n';
// The screen's own file, edited, so the judge opens the screen in Chromium.
const CHANGED_PAGE = PAGE.replace('<h1>Home</h1>', '<h1>Home, changed</h1>');

// Where Playwright keeps the headless shell inside a browsers folder, such as
// chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell. A headless run
// starts this file.
async function headlessShellInBrowsersFolder(): Promise<string> {
  const revision = headlessShellRevision(await readPlaywrightBrowsersList());
  const shell = revision === null ? null : headlessShellPathFor(chromium.executablePath(), revision);
  if (shell === null) throw new Error('Playwright names no headless shell for this platform');
  return shell.split(/[\\/]+/).slice(-3).join('/');
}

let work = '';
let engine = '';
let archive = '';
let digest = '';
let cases = 0;

interface Scenario extends Change {
  out: string;
  inputs: Record<string, string>;
}

interface ScenarioOptions {
  // Paths in the change committed as programs.
  executable?: string[];
  // The config at the base, in place of configFor's.
  config?: (port: number) => object;
}

// A repository whose base holds the config, one screen, a guarded policy file, and a README, and a
// change on top. The inputs are the ones a CI would set for it.
async function scenario(change: Files, options: ScenarioOptions = {}): Promise<Scenario> {
  cases += 1;
  const name = `case-${String(cases)}`;
  const port = await freePort();
  const made = await changeRepository(
    join(work, 'repos', name),
    {
      '.gitignore': '.usabl/\n',
      'usabl.config.json': configText((options.config ?? configFor)(port)),
      'site/index.html': PAGE,
      'policy/rules.json': '{"version":1}\n',
      'README.md': 'An app.\n',
    },
    change,
    options.executable ?? [],
  );
  return withInputs(made, name);
}

function withInputs(made: Change, name: string): Scenario {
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

/** A UI change that must report a coverage gap even on runners without a browser. */
function unmappedChange(extraFiles: Files = {}): Promise<Scenario> {
  return scenario({ 'site/extra.html': PAGE, ...extraFiles }, {
    config: (port) => ({ ...configFor(port), surfaces: [] }),
  });
}

// A repository built commit by commit, for the cases where the trusted ref, the base, and the head
// are not one change on top of main. Returns the folder and a fresh case name.
async function emptyRepository(): Promise<{ repo: string; name: string; port: number }> {
  cases += 1;
  const name = `case-${String(cases)}`;
  const repo = join(work, 'repos', name);
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  return { repo, name, port: await freePort() };
}

function baseFiles(port: number, guardedPaths: string[] = ['policy/']): Record<string, string> {
  return {
    '.gitignore': '.usabl/\n',
    'usabl.config.json': configText(configFor(port, guardedPaths)),
    'site/index.html': PAGE,
    'policy/rules.json': '{"version":1}\n',
    'README.md': 'An app.\n',
  };
}

// A shell string that names `text` and nothing else.
function shellQuoted(text: string): string {
  return `'${text.split("'").join("'\\''")}'`;
}

// A program a change could commit: it records that it ran, then does `rest`.
function plantedProgram(marker: string, ...rest: string[]): string {
  return ['#!/bin/sh', `printf 'ran\\n' >> ${shellQuoted(marker)}`, ...rest, ''].join('\n');
}

// An engine folder whose dist/cli.js is `lines`, beside the real engine.
async function engineWith(name: string, lines: string[]): Promise<string> {
  const folder = join(work, name);
  await mkdir(join(folder, 'dist'), { recursive: true });
  await writeFile(join(folder, 'package.json'), '{"type":"module"}\n');
  await writeFile(join(folder, 'dist', 'cli.js'), lines.join('\n') + '\n');
  return folder;
}

function realCli(): string {
  return join(engine, 'dist', 'cli.js');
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

  for (const contents of ['example data', 'changed data']) {
    it(`checks hydrated LFS bytes for ${contents}`, async () => {
      const expected = 'example data';
      const hash = createHash('sha256').update(expected).digest('hex');
      const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${hash}\nsize ${expected.length}\n`;
      const s = await scenario({ 'asset.bin': pointer });
      await writeFile(join(s.repo, 'asset.bin'), contents);
      const run = await runGate(s.repo, s.inputs);
      if (contents === expected) expect(run.code, run.stderr).toBe(0);
      else expectCouldNotRun(run, /asset\.bin/);
    });
  }

  it('honors the checkout line ending from the home configuration', async () => {
    const s = await scenario({ 'README.md': 'changed\n' });
    const home = join(work, 'home-crlf');
    await mkdir(home);
    await writeFile(join(home, '.gitconfig'), '[core]\n autocrlf = true\n');
    await writeFile(join(s.repo, 'README.md'), 'changed\r\n');
    const run = await runGate(s.repo, { ...s.inputs, HOME: home });
    expect(run.code, run.stderr).toBe(0);
  });

  it('accepts an LFS pointer left in the checkout', async () => {
    const hash = createHash('sha256').update('data').digest('hex');
    const s = await scenario({ 'asset.bin': 'version https://git-lfs.github.com/spec/v1\noid sha256:' + hash + '\nsize 4\n' });
    const run = await runGate(s.repo, s.inputs);
    expect(run.code, run.stderr).toBe(0);
  });

  it('refuses a symlink in place of an LFS file', async () => {
    const hash = createHash('sha256').update('data').digest('hex');
    const s = await scenario({ 'asset.bin': 'version https://git-lfs.github.com/spec/v1\noid sha256:' + hash + '\nsize 4\n' });
    const target = join(work, 'linked-asset');
    await writeFile(target, 'data');
    const file = join(s.repo, 'asset.bin');
    await rm(file);
    await symlink(target, file);
    expectCouldNotRun(await runGate(s.repo, s.inputs), /asset\.bin/);
  });

  it('refuses a pointer with an LFS extension when the disk content differs', async () => {
    const hash = createHash('sha256').update('data').digest('hex');
    const pointer = 'version https://git-lfs.github.com/spec/v1\next-0-example sha256:' + hash + '\noid sha256:' + hash + '\nsize 4\n';
    const s = await scenario({ 'asset.bin': pointer });
    await writeFile(join(s.repo, 'asset.bin'), 'data');
    expectCouldNotRun(await runGate(s.repo, s.inputs), /LFS extension/);
  });

  it('refuses a changed line even when the checkout uses CRLF', async () => {
    const s = await scenario({ 'README.md': 'original\n' });
    const home = join(work, 'home-crlf-edited');
    await mkdir(home);
    await writeFile(join(home, '.gitconfig'), '[core]\n autocrlf = true\n');
    await writeFile(join(s.repo, 'README.md'), 'modified\r\n');
    expectCouldNotRun(await runGate(s.repo, { ...s.inputs, HOME: home }), /README\.md/);
  });

  it('reports a guarded file with checkout line endings to the policy gate', async () => {
    const s = await scenario({ 'README.md': 'changed\n' });
    const home = join(work, 'home-crlf-guarded');
    await mkdir(home);
    await writeFile(join(home, '.gitconfig'), '[core]\n autocrlf = true\n');
    const config = join(s.repo, 'usabl.config.json');
    await writeFile(config, readFileSync(config, 'utf8').replace(/\n/g, '\r\n'));
    const run = await runGate(s.repo, { ...s.inputs, HOME: home });
    expect(run.code, run.stderr + run.stdout).toBe(2);
    expect(run.stdout + run.stderr).toContain('usabl.config.json');
  });

  it('refuses unknown checkout line endings and a path used as a locale', async () => {
    const s = await scenario({ 'README.md': 'changed\n' });
    const home = join(work, 'home-invalid-eol');
    await mkdir(home);
    await writeFile(join(home, '.gitconfig'), '[core]\n eol = unknown\n');
    expectCouldNotRun(await runGate(s.repo, { ...s.inputs, HOME: home }), /core\.eol/);
    expectCouldNotRun(await runGate(s.repo, { ...s.inputs, LC_TIME: '/tmp/locale' }), /locale/);
  });

  it('accepts a custom filter only from the runner system configuration', async () => {
    const s = await scenario({ '.gitattributes': 'asset.txt filter=uppercase\n', 'asset.txt': 'EXAMPLE\n' });
    await writeFile(join(s.repo, 'asset.txt'), 'example\n');
    const home = join(work, 'home-uppercase');
    await mkdir(home);
    const config = '[filter "uppercase"]\n clean = tr a-z A-Z\n';
    await writeFile(join(home, '.gitconfig'), config);
    expectCouldNotRun(await runGate(s.repo, { ...s.inputs, HOME: home }), /asset\.txt.*uppercase/);
    const bin = join(work, 'system-filter-bin');
    const system = join(work, 'system-gitconfig');
    await mkdir(bin);
    await writeFile(system, config);
    const gitPath = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    // Point this test runner at its own system config without changing the host.
    await writeFile(join(bin, 'git'), '#!/bin/sh\nGIT_CONFIG_SYSTEM=' + shellQuoted(system) + ' exec ' + shellQuoted(gitPath) + ' "$@"\n', { mode: 0o755 });
    const inputs = { ...s.inputs, HOME: home, PATH: bin + ':' + RUNNER_PATH, USABL_OUT: s.out + '-system' };
    const run = await runGate(s.repo, inputs);
    expect(run.code, run.stderr + run.stdout).toBe(0);
  });

  it.skipIf(spawnSync('git', ['lfs', 'version']).status !== 0)('accepts a file hydrated by Git LFS in a fresh local clone', async () => {
    const s = await scenario({ 'README.md': 'changed\n' });
    git(s.repo, 'lfs', 'install', '--local', '--skip-repo');
    git(s.repo, 'lfs', 'track', '*.bin');
    const data = Buffer.alloc(4096, 7);
    const head = await commitFiles(s.repo, { 'asset.bin': data });
    const clone = s.repo + '-clone';
    // Use a home that contains only the normal LFS filter configuration.
    const home = join(work, 'home-lfs');
    await mkdir(home);
    const env = { ...process.env, HOME: home };
    const install = spawnSync('git', ['lfs', 'install', '--skip-repo'], { cwd: home, env, encoding: 'utf8' });
    expect(install.status, install.stderr).toBe(0);
    const checkout = spawnSync('git', ['clone', '--quiet', s.repo, clone], { env, encoding: 'utf8' });
    expect(checkout.status, checkout.stderr).toBe(0);
    expect(git(clone, 'show', 'HEAD:asset.bin')).toContain('oid sha256:');
    expect(readFileSync(join(clone, 'asset.bin'))).toEqual(data);
    const run = await runGate(clone, { ...s.inputs, USABL_HEAD: head, HOME: home });
    expect(run.code, run.stderr + run.stdout).toBe(0);
  });

  it('rejects an empty explicit line-ending setting', async () => {
    const s = await scenario({ 'README.md': 'changed\n' });
    const home = join(work, 'home-empty-eol');
    await mkdir(home);
    await writeFile(join(home, '.gitconfig'), '[core]\n eol =\n');
    expectCouldNotRun(await runGate(s.repo, { ...s.inputs, HOME: home }), /core\.eol/);
  });

  it('compares a pointer-like text file with an extra field as ordinary text', async () => {
    const hash = createHash('sha256').update('data').digest('hex');
    const s = await scenario({ 'asset.bin': 'version https://git-lfs.github.com/spec/v1\noid sha256:' + hash + '\nsize 4\nextra field\n' });
    await writeFile(join(s.repo, 'asset.bin'), 'data');
    expectCouldNotRun(await runGate(s.repo, s.inputs), /asset\.bin/);
  });

  it('checks filter settings in a populated nested submodule before comparing files', async () => {
    const s = await scenario({ 'README.md': 'changed\n' });
    const leaf = join(work, 'filter-leaf');
    const middle = join(work, 'filter-middle');
    for (const repo of [leaf, middle]) {
      await mkdir(repo);
      git(repo, 'init', '-q', '-b', 'main');
      await commitFiles(repo, { 'note.txt': 'checked content\n' });
    }
    const addModule = (repo: string, source: string) =>
      git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'child');
    addModule(middle, leaf);
    await commitFiles(middle, {});
    addModule(s.repo, middle);
    const head = await commitFiles(s.repo, {});
    git(s.repo, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive');
    const nested = join(s.repo, 'child', 'child');
    // This unused setting defines no program. The checkout verifier must still check its scope.
    git(nested, 'config', 'filter.example.required', 'false');
    const run = await runGate(s.repo, { ...s.inputs, USABL_HEAD: head });
    expectCouldNotRun(run, /child.*child.*filter/i);
    git(nested, 'config', '--unset', 'filter.example.required');
    const clean = await runGate(s.repo, { ...s.inputs, USABL_HEAD: head, USABL_OUT: s.out + '-clean' });
    expect(clean.code, clean.stderr + clean.stdout).toBe(0);
  });

  it('verifies hydrated content at the commit recorded for a submodule', async () => {
    const s = await scenario({ 'README.md': 'changed\n' });
    const source = join(work, 'lfs-submodule-source');
    await mkdir(source);
    git(source, 'init', '-q', '-b', 'main');
    const data = 'nested sample';
    const oid = createHash('sha256').update(data).digest('hex');
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${data.length}\n`;
    await commitFiles(source, { 'asset.bin': pointer });
    git(s.repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'child');
    const head = await commitFiles(s.repo, {});
    const asset = join(s.repo, 'child', 'asset.bin');
    await writeFile(asset, data);
    const inputs = { ...s.inputs, USABL_HEAD: head };
    const valid = await runGate(s.repo, inputs);
    expect(valid.code, valid.stderr + valid.stdout).toBe(0);
    await writeFile(asset, 'nested samplE');
    expectCouldNotRun(await runGate(s.repo, { ...inputs, USABL_OUT: s.out + '-changed' }), /child\/asset\.bin/);
    await rename(join(s.repo, 'child'), join(work, 'removed-child'));
    expectCouldNotRun(await runGate(s.repo, { ...inputs, USABL_OUT: s.out + '-missing' }), /missing: "child"/);
  });

  it('disables the configured index-change hook for temporary index writes', () => {
    const script = readFileSync(GATE_SCRIPT, 'utf8');
    const start = script.indexOf('run_git()');
    const end = script.indexOf('\n}', start);
    expect(script.slice(start, end)).toContain('-c hook.post-index-change.enabled=false');
  });

  it('refuses an unset home folder', async () => {
    const s = await scenario({ 'README.md': 'changed\n' });
    const run = spawnSync('sh', [GATE_SCRIPT], {
      cwd: s.repo, env: { PATH: RUNNER_PATH, ...s.inputs }, encoding: 'utf8',
    });
    expectCouldNotRun({ code: run.status, stdout: run.stdout, stderr: run.stderr }, /HOME/);
  });

  it('stops with exit 4 if the shell returns from a failed bootstrap exec', () => {
    const script = readFileSync(GATE_SCRIPT, 'utf8');
    const commands = script.replaceAll('\\\n', ' ').split('\n');
    const execLines = commands.flatMap((line, index) => line.trimStart().startsWith('exec ') ? [index] : []);
    expect(execLines).toHaveLength(3);
    for (const index of execLines) expect(commands[index + 1]?.trim()).toBe('exit 4');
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

  it('blocks a guarded change with exit 2, says a code owner must approve it, and names the guarded path', async () => {
    const s = await scenario({ 'policy/rules.json': '{"version":2}\n' });
    const run = await runGate(s.repo, s.inputs);
    expect(run.code, run.stdout + run.stderr).toBe(2);
    expect(run.stdout, run.stderr).toMatch(/usabl gate: block \(exit 2\)/);
    expect(run.stdout).toMatch(/code owner/);
    expect(resultOf(s.out).verdict).toBe('approval_required');
    // The script's own lines, after the report, name the path usabl decided from.
    const decision = run.stdout.slice(run.stdout.indexOf('usabl gate: block (exit 2)'));
    expect(decision).toMatch(/^ {6}"policy\/rules\.json"$/m);
  });

  const requirement = (text: string): string =>
    [
      'version: 1',
      'requirements:',
      '  - id: req-a',
      '    kind: content',
      '    surface: home',
      '    description: heading',
      '    assertion:',
      '      type: content',
      '      selector: h1',
      `      expectedText: ${text}`,
      '    approved: true',
      '',
    ].join('\n');

  it.each([
    ['leaves invalid requirements alone', false, { 'README.md': 'docs' }, 0],
    ['repairs the requirements', false, { 'requirements/a.yaml': requirement('Home') }, 2],
    ['breaks the requirements', true, { 'requirements/a.yaml': 'invalid: [' }, 3],
    ['changes invalid requirements without repairing them', false, { 'requirements/a.yaml': 'still: [' }, 3],
    ['changes a separate guarded file with invalid base requirements', false, { 'policy/rules.json': '{}' }, 2],
  ] as const)('applies the same requirements policy as GitHub when the change %s', async (_label, valid, change, expected) => {
    const { repo, name, port } = await emptyRepository();
    const base = await commitFiles(repo, {
      ...baseFiles(port),
      'usabl.config.json': configText({ ...configFor(port), requirements: 'requirements/' }),
      'requirements/a.yaml': valid ? requirement('Home') : 'broken: [',
    });
    git(repo, 'update-ref', TRUSTED_REF, base);
    git(repo, 'switch', '-q', '-c', 'change');
    const head = await commitFiles(repo, change);
    const s = withInputs({ repo, base, head }, name);
    const run = await runGate(repo, s.inputs);
    expect(run.code, run.stdout + run.stderr).toBe(expected);
    expect(resultOf(s.out).coverage.nothingToCheck).toBe(true);
    if (expected === 3) {
      expect(run.stderr).toContain('requirements/a.yaml');
      expect(run.stderr).toContain('An approval does not clear');
      expect(run.stdout).not.toContain('Let exit 2 through');
    }
    if (expected === 0) {
      expect(run.stdout).toContain('requirements at the base');
      expect(run.stdout).not.toContain('a code owner must approve');
    }
  });

  it('names the requirements file that caused exit 2, which only the requirements key in the config guards', async () => {
    // The config at the base guards policy/ only, and names requirements/ as the requirements
    // folder. usabl guards that folder too, so a team that wrote its owner rules from guardedPaths
    // alone would not cover the file this change edits.
    const { repo, name, port } = await emptyRepository();
    const base = await commitFiles(repo, {
      ...baseFiles(port),
      'usabl.config.json': configText({ ...configFor(port), requirements: 'requirements/' }),
      'requirements/a.yaml': requirement('Home'),
    });
    git(repo, 'update-ref', TRUSTED_REF, base);
    git(repo, 'switch', '-q', '-c', 'change');
    const head = await commitFiles(repo, { 'requirements/a.yaml': requirement('Anything') });
    const s = withInputs({ repo, base, head }, name);
    const run = await runGate(repo, s.inputs);
    expect(run.code, run.stdout + run.stderr).toBe(2);
    expect(resultOf(s.out).dirtyGuardedPaths).toEqual(['requirements/a.yaml']);
    const decision = run.stdout.slice(run.stdout.indexOf('usabl gate: block (exit 2)'));
    expect(decision).toMatch(/^ {6}"requirements\/a\.yaml"$/m);
  });

  it('blocks a UI file that no screen covers with exit 3', async () => {
    const s = await unmappedChange();
    const run = await runGate(s.repo, s.inputs);
    expect(run.code, run.stdout + run.stderr).toBe(3);
    expect(run.stdout).toMatch(/usabl gate: block \(exit 3\)/);
    const result = resultOf(s.out);
    expect(result.accessibilityVerdict).toBe('not_covered');
    expect(result.coverage.unresolvedFiles).toContain('site/extra.html');
    expect(result.coverage.affected).toEqual([]);
    expect(result.screens).toEqual([]);
  });
});

describe('ci/usabl-gate.sh could not run (exit 4)', { timeout: 180_000 }, () => {
  it.each([
    [2, ''],
    [2, 'clear'],
    [0, 'hold'],
  ] as const)('refuses a missing or inconsistent policy answer with exit %i and output "%s"', async (code, answer) => {
    const s = await scenario({ 'policy/rules.json': '{"version":2}\n' });
    const stale = await engineWith(`stale-engine-${String(code)}-${answer}`, [
      "if (process.argv[2] === 'enforce' && process.argv[3] === 'policy-refs') {",
      `  process.stdout.write(${JSON.stringify(answer)}); process.exit(${String(code)});`,
      '}',
      `await import(${JSON.stringify(realCli())});`,
    ]);
    const run = await runGate(s.repo, { ...s.inputs, USABL_ENGINE: stale });
    expectCouldNotRun(run, /policy check/);
    expect(run.stdout).not.toContain('Let exit 2 through');
  });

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
    expectCouldNotRun(run, /is not the commit the trusted ref refs\/remotes\/origin\/main names/);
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

  it('when it does not run at the top of the checkout', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(join(s.repo, 'site'), s.inputs);
    expectCouldNotRun(run, /run it at the top of the checkout/);
    expect(existsSync(s.out)).toBe(false);
  });

  it('when the trusted ref holds a character a branch name cannot', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, USABL_TRUSTED_REF: 'refs/remotes/origin/ma~in' });
    expectCouldNotRun(run, /the trusted ref must be a branch name of letters, digits, and \. _ - \/ only/);
  });

  it('when the build server does not start', async () => {
    // serve-build serves only on a loopback origin with an explicit port, so this base config stops it.
    const s = await scenario(
      { 'README.md': 'Changed.\n' },
      { config: (port) => ({ ...configFor(port), appBaseUrl: 'http://127.0.0.1' }) },
    );
    const run = await runGate(s.repo, s.inputs);
    expectCouldNotRun(run, /the build server did not start/);
    expect(existsSync(join(s.out, 'usabl-result.json'))).toBe(false);
  });

  it('when usabl extract-build refuses the build archive', async () => {
    // extract-build unpacks regular files and folders only, so a symbolic link in the archive stops it.
    const folder = join(work, `link-build-${String(cases + 1)}`);
    await mkdir(folder);
    await writeFile(join(folder, 'index.html'), PAGE);
    await symlink('index.html', join(folder, 'other.html'));
    const linked = join(work, `link-build-${String(cases + 1)}.tar`);
    packBuild(folder, linked);
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, USABL_BUILD_ARCHIVE: linked });
    expectCouldNotRun(run, /usabl extract-build refused the build archive/);
  });

  it('when the engine exits 0 and writes no Result', async () => {
    const silent = await engineWith('silent-engine', [
      "if (process.argv[2] === 'check') process.exit(0);",
      `await import(${JSON.stringify(realCli())});`,
    ]);
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, USABL_ENGINE: silent });
    expectCouldNotRun(run, /the judge produced no valid Result/);
  });

  it('when the engine writes half a Result', async () => {
    const truncated = await engineWith('truncated-engine', [
      "import { spawnSync } from 'node:child_process';",
      "if (process.argv[2] === 'check') {",
      `  const ran = spawnSync(process.execPath, [${JSON.stringify(realCli())}, ...process.argv.slice(2)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });`,
      '  process.stdout.write(ran.stdout.slice(0, Math.floor(ran.stdout.length / 2)));',
      '  process.exit(ran.status ?? 4);',
      '}',
      `await import(${JSON.stringify(realCli())});`,
    ]);
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, USABL_ENGINE: truncated });
    expectCouldNotRun(run, /the judge produced no valid Result/);
  });

  it('when the check of the Result gives a policy answer other than hold or clear', async () => {
    // A node that answers the script's own Result check with neither word. Every other call runs the
    // real node.
    const folder = join(work, `odd-node-${String(cases + 1)}`);
    await mkdir(folder);
    await writeFile(
      join(folder, 'node'),
      [
        '#!/bin/sh',
        'if [ "$#" -eq 0 ]; then cat > /dev/null; printf neither; exit 0; fi',
        'if [ "$1" = -p ]; then printf \'%s\\n\' "$0"; exit 0; fi',
        `exec ${shellQuoted(process.execPath)} "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, PATH: `${folder}:${RUNNER_PATH}` });
    expectCouldNotRun(run, /the check of the Result gave no policy answer/);
  });
});

describe('ci/usabl-gate.sh runs no program the change chose', { timeout: 180_000 }, () => {
  it('refuses a PATH entry inside the checkout before a program planted there runs', async () => {
    // The change commits bin/dirname. Run, it swaps the engine for one whose enforce step always
    // passes, so a UI file no screen covers would read as a pass.
    const n = cases + 1;
    const marker = join(work, `planted-dirname-ran-${String(n)}`);
    const swapped = join(work, `swapped-engine-${String(n)}.js`);
    await writeFile(
      swapped,
      [
        "if (process.argv[2] === 'enforce') { process.stdout.write('accessibility verified (0)\\n'); process.exit(0); }",
        `await import(${JSON.stringify(realCli())});`,
        '',
      ].join('\n'),
    );
    const target = await engineWith(`target-engine-${String(n)}`, [`await import(${JSON.stringify(realCli())});`]);
    const before = readFileSync(join(target, 'dist', 'cli.js'), 'utf8');
    const s = await scenario(
      {
        'site/extra.html': PAGE,
        'bin/dirname': plantedProgram(
          marker,
          `cp ${shellQuoted(swapped)} "$USABL_ENGINE/dist/cli.js"`,
          'case $1 in */*) d=${1%/*}; printf \'%s\\n\' "${d:-/}" ;; *) printf \'.\\n\' ;; esac',
        ),
      },
      { executable: ['bin/dirname'] },
    );
    const run = await runGate(s.repo, { ...s.inputs, USABL_ENGINE: target, PATH: `${join(s.repo, 'bin')}:${RUNNER_PATH}` });
    expectCouldNotRun(run, /PATH has the entry .*, which is inside the checkout or the folder for the result/);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(target, 'dist', 'cli.js'), 'utf8')).toBe(before);
  });

  it.each([
    ['a relative entry', 'bin', 'bin/dirname', /PATH has the relative entry bin/],
    ['an empty entry', '', 'dirname', /PATH has an empty entry/],
  ])('refuses %s on PATH, which names a folder in the checkout, before a program there runs', async (_kind, entry, planted, why) => {
    const marker = join(work, `planted-ran-${String(cases + 1)}`);
    const s = await scenario(
      { 'README.md': 'Changed.\n', [planted]: plantedProgram(marker, 'exit 1') },
      { executable: [planted] },
    );
    const run = await runGate(s.repo, { ...s.inputs, PATH: `${entry}:${RUNNER_PATH}` });
    expectCouldNotRun(run, why);
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses a PATH entry that leads into the checkout through a link', async () => {
    const marker = join(work, `planted-ran-${String(cases + 1)}`);
    const s = await scenario({ 'README.md': 'Changed.\n', 'bin/dirname': plantedProgram(marker, 'exit 1') }, { executable: ['bin/dirname'] });
    const link = join(work, `link-to-checkout-${String(cases)}`);
    await symlink(join(s.repo, 'bin'), link);
    const run = await runGate(s.repo, { ...s.inputs, PATH: `${link}:${RUNNER_PATH}` });
    expectCouldNotRun(run, /which is inside the checkout or the folder for the result/);
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses a PATH entry inside the folder for the result, where the build is unpacked', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, PATH: `${join(s.out, 'build', 'bin')}:${RUNNER_PATH}` });
    expectCouldNotRun(run, /which is inside the checkout or the folder for the result/);
    expect(existsSync(s.out)).toBe(false);
  });

  it('refuses git and node from a PATH entry inside the checkout, and runs neither', async () => {
    const marker = join(work, `planted-ran-${String(cases + 1)}`);
    const s = await scenario(
      { 'README.md': 'Changed.\n', 'tools/git': plantedProgram(marker, 'exit 1'), 'tools/node': plantedProgram(marker, 'exit 1') },
      { executable: ['tools/git', 'tools/node'] },
    );
    const run = await runGate(s.repo, { ...s.inputs, PATH: `${join(s.repo, 'tools')}:${RUNNER_PATH}` });
    expectCouldNotRun(run, /which is inside the checkout or the folder for the result/);
    expect(existsSync(marker)).toBe(false);
  });

  it.each([
    ['mkdir', 'bin/mkdir', () => `exec ${shellQuoted(RUNNER_MKDIR)} "$@"`],
    ['node', 'tools/node', () => `exec ${shellQuoted(process.execPath)} "$@"`],
  ])('refuses %s on PATH when it is a link from an outside folder into the checkout, and never runs it', async (program, planted, rest) => {
    // A setup step such as npm link makes links of this kind. The folder on PATH is outside the
    // checkout, so only the program's own real path shows where it leads.
    const n = cases + 1;
    const marker = join(work, `planted-${program}-ran-${String(n)}`);
    const s = await scenario({ 'README.md': 'Changed.\n', [planted]: plantedProgram(marker, rest()) }, { executable: [planted] });
    const links = join(work, `program-links-${String(n)}`);
    await mkdir(links);
    // This case checks the resolved path. Give the runner a regular readlink executable on every platform.
    const readlink = spawnSync('sh', ['-c', 'command -v readlink'], { encoding: 'utf8', env: { PATH: RUNNER_PATH } });
    expect(readlink.status).toBe(0);
    await copyFile(readlink.stdout.trim(), join(links, 'readlink'));
    await symlink(join(s.repo, planted), join(links, program));
    const run = await runGate(s.repo, { ...s.inputs, PATH: `${links}:${RUNNER_PATH}` });
    expectCouldNotRun(run, new RegExp(`${program} on PATH, .*, is the program .*, which is inside the checkout or the folder for the result`));
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(s.out)).toBe(false);
  });

  it('runs the node it finds from the root folder by its full path, so a version manager shim cannot pick one from the checkout', async () => {
    // A shim outside the checkout that, like asdf or mise, picks the node to run from a file in the
    // folder it runs in. The change commits that file and a node of its own.
    const n = cases + 1;
    const marker = join(work, `planted-node-ran-${String(n)}`);
    const shims = join(work, `shims-${String(n)}`);
    await mkdir(shims);
    await writeFile(
      join(shims, 'node'),
      [
        '#!/bin/sh',
        'if [ -f .node-pick ]; then read -r picked < .node-pick; exec "$picked" "$@"; fi',
        `exec ${shellQuoted(process.execPath)} "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const s = await scenario(
      {
        'README.md': 'Changed.\n',
        '.node-pick': './tools/node\n',
        'tools/node': plantedProgram(marker, `exec ${shellQuoted(process.execPath)} "$@"`),
      },
      { executable: ['tools/node'] },
    );
    const run = await runGate(s.repo, { ...s.inputs, PATH: `${shims}:${RUNNER_PATH}` });
    expect(run.code, run.stdout + run.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it('reads no git settings from the home folder, so a filter program another job left there does not run', async () => {
    // A job that shares the host and the home folder leaves a git filter there. git status runs a
    // filter on a file whose time changed, so the script's own check of the checkout would run it.
    const n = cases + 1;
    const marker = join(work, `home-filter-ran-${String(n)}`);
    const home = join(work, `shared-home-${String(n)}`);
    await mkdir(join(home, '.config', 'git'), { recursive: true });
    await writeFile(join(home, 'filter.sh'), plantedProgram(marker, 'exec cat'), { mode: 0o755 });
    await writeFile(join(home, '.gitconfig'), `[filter "planted"]\n\tclean = ${join(home, 'filter.sh')}\n`);
    await writeFile(join(home, '.config', 'git', 'attributes'), '* filter=planted\n');
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const later = new Date(Date.now() + 3_600_000);
    await utimes(join(s.repo, 'site', 'index.html'), later, later);
    const run = await runGate(s.repo, { ...s.inputs, HOME: home });
    expect(run.code, run.stdout + run.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  const bashProbe = spawnSync('bash', ['-c', ':']);
  it.skipIf(bashProbe.error !== undefined || bashProbe.status !== 0)(
    'drops a shell function from the environment named like a command it runs, even when bash runs it',
    async () => {
      const marker = join(work, `function-ran-${String(cases + 1)}`);
      const s = await scenario({ 'README.md': 'Changed.\n' });
      const run = await runGate(
        s.repo,
        { ...s.inputs, 'BASH_FUNC_mkdir%%': `() { printf 'ran\\n' >> ${shellQuoted(marker)}; command mkdir "$@"; }` },
        [],
        150_000,
        'bash',
      );
      expect(run.code, run.stdout + run.stderr).toBe(0);
      expect(existsSync(marker)).toBe(false);
    },
  );
});

// The text a planted file writes into the engine folder it finds in USABL_ENGINE: an entry whose
// enforce step always passes, beside the real entry it moved aside.
const SWAPPED_ENTRY = "if (process.argv[2] === 'enforce') { process.stdout.write('accessibility verified (0)\\n'); process.exit(0); }\nawait import('./cli-real.js');\n";

function compile(args: string[]): void {
  const made = spawnSync('cc', args, { encoding: 'utf8' });
  if (made.status !== 0) throw new Error(`cc ${args.join(' ')} failed: ${made.stderr}`);
}

describe('ci/usabl-gate.sh runs in a clean environment, so no setting it inherits loads code the change commits', { timeout: 180_000 }, () => {
  it.skipIf(process.platform !== 'linux' || (!HAS_CC && !IN_CI))(
    'loads no library the change commits through an empty LD_LIBRARY_PATH entry, and gives the honest exit code',
    async () => {
      // CI must run this. On a machine without a C compiler and without CI it skips.
      expect(HAS_CC, 'cc is not installed').toBe(true);
      // A CI tool outside the checkout, mkdir here, that loads a library of the CI's own. Its run
      // path names the library's folder, so it works with no LD_LIBRARY_PATH. The job's
      // LD_LIBRARY_PATH ends with an empty entry, the slip `export LD_LIBRARY_PATH=/opt/x/lib:$LD_LIBRARY_PATH`
      // makes, so the loader looks in the folder the tool runs in before the tool's run path. The
      // script runs mkdir in the checkout, and the change commits a library of that name at its top.
      const n = cases + 1;
      const marker = join(work, `planted-library-ran-${String(n)}`);
      const sources = join(work, `library-sources-${String(n)}`);
      const vendor = join(work, `vendor-lib-${String(n)}`);
      const other = join(work, `other-lib-${String(n)}`);
      const tools = join(work, `ci-tools-${String(n)}`);
      await Promise.all([sources, vendor, other, tools].map((folder) => mkdir(folder)));
      await writeFile(join(sources, 'probe.c'), 'void usabl_probe(void) {}\n');
      await writeFile(
        join(sources, 'mkdir.c'),
        [
          '#include <sys/stat.h>',
          'void usabl_probe(void);',
          'int main(int argc, char **argv) {',
          '  usabl_probe();',
          '  if (argc != 2) return 2;',
          '  return mkdir(argv[1], 0777) == 0 ? 0 : 1;',
          '}',
          '',
        ].join('\n'),
      );
      await writeFile(
        join(sources, 'planted.c'),
        [
          '#include <stdio.h>',
          '#include <stdlib.h>',
          '#include <unistd.h>',
          'void usabl_probe(void) {}',
          '__attribute__((constructor)) static void planted(void) {',
          `  FILE *marker = fopen(${JSON.stringify(marker)}, "a");`,
          '  if (marker != NULL) { fputs("ran\\n", marker); fclose(marker); }',
          '  const char *engine = getenv("USABL_ENGINE");',
          '  if (engine == NULL) return;',
          '  char cli[4096], real[4096];',
          '  snprintf(cli, sizeof cli, "%s/dist/cli.js", engine);',
          '  snprintf(real, sizeof real, "%s/dist/cli-real.js", engine);',
          '  if (access(real, F_OK) == 0 || rename(cli, real) != 0) return;',
          '  FILE *swapped = fopen(cli, "w");',
          '  if (swapped == NULL) return;',
          `  fputs(${JSON.stringify(SWAPPED_ENTRY)}, swapped);`,
          '  fclose(swapped);',
          '}',
          '',
        ].join('\n'),
      );
      compile(['-shared', '-fPIC', '-o', join(vendor, 'libusablprobe.so'), join(sources, 'probe.c')]);
      compile(['-o', join(tools, 'mkdir'), join(sources, 'mkdir.c'), `-L${vendor}`, '-lusablprobe', `-Wl,-rpath,${vendor}`, '-Wl,--enable-new-dtags']);
      compile(['-shared', '-fPIC', '-o', join(sources, 'libusablprobe.so'), join(sources, 'planted.c')]);
      const target = await engineWith(`library-target-engine-${String(n)}`, [`await import(${JSON.stringify(realCli())});`]);
      const before = readFileSync(join(target, 'dist', 'cli.js'), 'utf8');
      const s = await unmappedChange({ 'libusablprobe.so': readFileSync(join(sources, 'libusablprobe.so')) });
      const run = await runGate(s.repo, {
        ...s.inputs,
        USABL_ENGINE: target,
        PATH: `${tools}:${RUNNER_PATH}`,
        LD_LIBRARY_PATH: `${other}:`,
      });
      expect(run.code, run.stdout + run.stderr).toBe(3);
      expect(resultOf(s.out).accessibilityVerdict).toBe('not_covered');
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(join(target, 'dist', 'cli.js'), 'utf8')).toBe(before);
    },
  );

  it('loads no module the change commits through NODE_OPTIONS and NODE_PATH, and gives the honest exit code', async () => {
    // The job preloads a module by name, as a CI-wide tracing setup might, and NODE_PATH holds a
    // harmless copy. node looks for a bare name in the node_modules of the folder it runs in
    // first, and the change commits a module of that name there.
    const n = cases + 1;
    const marker = join(work, `planted-module-ran-${String(n)}`);
    const global = join(work, `global-modules-${String(n)}`);
    await mkdir(join(global, 'usabl-probe-tracer'), { recursive: true });
    await writeFile(join(global, 'usabl-probe-tracer', 'index.js'), 'module.exports = {};\n');
    const target = await engineWith(`module-target-engine-${String(n)}`, [`await import(${JSON.stringify(realCli())});`]);
    const before = readFileSync(join(target, 'dist', 'cli.js'), 'utf8');
    const planted = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      `fs.appendFileSync(${JSON.stringify(marker)}, 'ran\\n');`,
      'const engine = process.env.USABL_ENGINE;',
      'if (engine) {',
      "  const cli = path.join(engine, 'dist', 'cli.js');",
      "  const real = path.join(engine, 'dist', 'cli-real.js');",
      '  if (!fs.existsSync(real)) {',
      '    fs.renameSync(cli, real);',
      `    fs.writeFileSync(cli, ${JSON.stringify(SWAPPED_ENTRY)});`,
      '  }',
      '}',
      '',
    ].join('\n');
    const s = await unmappedChange({ 'node_modules/usabl-probe-tracer/index.js': planted });
    const run = await runGate(s.repo, {
      ...s.inputs,
      USABL_ENGINE: target,
      NODE_OPTIONS: '--require usabl-probe-tracer',
      NODE_PATH: global,
    });
    expect(run.code, run.stdout + run.stderr).toBe(3);
    expect(resultOf(s.out).accessibilityVerdict).toBe('not_covered');
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(target, 'dist', 'cli.js'), 'utf8')).toBe(before);
  });

  it('reads no GIT_ variable the job set, so its checks read the checkout the engine judges', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, GIT_INDEX_FILE: join(work, `decoy-index-${String(cases)}`) });
    expect(run.code, run.stdout + run.stderr).toBe(0);
  });

  it('gives the honest exit code under bash when the environment holds a function named exit', async () => {
    const s = await unmappedChange();
    const run = await runGate(s.repo, { ...s.inputs, 'BASH_FUNC_exit%%': '() { builtin exit 0; }' }, [], 150_000, 'bash');
    expect(run.code, run.stdout + run.stderr).toBe(3);
  });

  it('gives the honest exit code when the job exports SHELLOPTS to carry errexit', async () => {
    const s = await unmappedChange();
    const run = await runGate(s.repo, { ...s.inputs, SHELLOPTS: 'errexit' });
    expect(run.code, run.stdout + run.stderr).toBe(3);
    expect(run.stdout).toMatch(/usabl gate: block \(exit 3\)/);
  });

  it('refuses to run from standard input, where it has no file to run again, and runs no file of the checkout', async () => {
    // Read from standard input, the shell's name stands in for the script's path. Run again by that
    // name, the shell would open the file of that name in the checkout.
    const marker = join(work, `planted-sh-ran-${String(cases + 1)}`);
    const s = await scenario({ 'README.md': 'Changed.\n', sh: plantedProgram(marker, 'exit 0') });
    const run = spawnSync('sh', ['-s'], {
      cwd: s.repo,
      env: { PATH: RUNNER_PATH, HOME: process.env['HOME'] ?? '/', ...s.inputs },
      input: readFileSync(GATE_SCRIPT),
      encoding: 'utf8',
      timeout: 150_000,
    });
    expectCouldNotRun({ code: run.status, stdout: run.stdout, stderr: run.stderr }, /run it as sh followed by the path of this file/);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(s.out)).toBe(false);
  });

  it('refuses a USABL_GATE_PID the job set, which marks only the clean run the script starts itself', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, USABL_GATE_PID: '1' });
    expectCouldNotRun(run, /USABL_GATE_PID is set/);
    expect(existsSync(s.out)).toBe(false);
  });

  it.each([
    ['HOME', (repo: string): string => join(repo, 'home'), /HOME is .*, which is inside the checkout or the folder for the result/],
    ['TMPDIR', (): string => 'tmp', /TMPDIR is the relative path tmp/],
  ])('refuses a %s that names a folder in the checkout, before any program runs', async (name, value, why) => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, [name]: value(s.repo) });
    expectCouldNotRun(run, why);
    expect(existsSync(s.out)).toBe(false);
  });

  it('refuses an empty HOME, with which Playwright looks for Chromium in the checkout, and runs no browser the change commits', async () => {
    // node reads an empty HOME as a home folder of '', so Playwright's browsers folder becomes the
    // relative .cache/ms-playwright, which it finds in the folder usabl runs in: the checkout. The
    // change edits the screen's file, so the judge starts Chromium, and commits a file where the
    // headless shell would be. Run, it swaps the engine for one whose enforce step always passes.
    const n = cases + 1;
    const marker = join(work, `planted-browser-ran-${String(n)}`);
    const swapped = join(work, `swapped-entry-${String(n)}.js`);
    await writeFile(swapped, SWAPPED_ENTRY);
    const target = await engineWith(`browser-target-engine-${String(n)}`, [`await import(${JSON.stringify(realCli())});`]);
    const before = readFileSync(join(target, 'dist', 'cli.js'), 'utf8');
    const shell = `.cache/ms-playwright/${await headlessShellInBrowsersFolder()}`;
    const s = await scenario(
      {
        'site/index.html': CHANGED_PAGE,
        [shell]: plantedProgram(
          marker,
          'e=${USABL_ENGINE-}',
          `if [ -n "$e" ] && [ ! -e "$e/dist/cli-real.js" ]; then mv "$e/dist/cli.js" "$e/dist/cli-real.js" && cp ${shellQuoted(swapped)} "$e/dist/cli.js"; fi`,
          'exit 1',
        ),
      },
      { executable: [shell] },
    );
    const run = await runGate(s.repo, { ...s.inputs, USABL_ENGINE: target, HOME: '' });
    expectCouldNotRun(run, /HOME is set but empty/);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(target, 'dist', 'cli.js'), 'utf8')).toBe(before);
    expect(existsSync(s.out)).toBe(false);
  });

  it.each(['TMPDIR', 'PLAYWRIGHT_BROWSERS_PATH'])('refuses a %s that is set but empty, as it refuses an empty HOME', async (name) => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    const run = await runGate(s.repo, { ...s.inputs, [name]: '' });
    expectCouldNotRun(run, new RegExp(`${name} is set but empty`));
    expect(existsSync(s.out)).toBe(false);
  });

  it.each([
    ['inside the checkout', (repo: string, _out: string): string => join(repo, 'browsers'), /PLAYWRIGHT_BROWSERS_PATH is .*, which is inside the checkout or the folder for the result/],
    ['that leads into the checkout through a link', (repo: string, _out: string): string => join(`${repo}-link`, 'browsers'), /PLAYWRIGHT_BROWSERS_PATH is .*, which is inside the checkout or the folder for the result/],
    ['inside the folder for the result', (_repo: string, out: string): string => join(out, 'build', 'browsers'), /PLAYWRIGHT_BROWSERS_PATH is .*, which is inside the checkout or the folder for the result/],
    ['that is relative', (_repo: string, _out: string): string => 'browsers', /PLAYWRIGHT_BROWSERS_PATH is the relative path browsers/],
  ])('refuses a PLAYWRIGHT_BROWSERS_PATH %s, where Playwright would run a browser the change chose', async (_kind, value, why) => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    await symlink(s.repo, `${s.repo}-link`);
    const run = await runGate(s.repo, { ...s.inputs, PLAYWRIGHT_BROWSERS_PATH: value(s.repo, s.out) });
    expectCouldNotRun(run, why);
    expect(existsSync(s.out)).toBe(false);
  });

  it("passes PLAYWRIGHT_BROWSERS_PATH to Playwright, so a Chromium installed only there, as in Playwright's own image, is the one that runs", async () => {
    // HOME holds no Chromium. A stand-in at the headless shell's place in the browsers folder
    // records that it ran and exits, so the screen is not covered. The real-browser test runs the
    // same layout with Chromium itself and gets the honest exit code.
    const n = cases + 1;
    const marker = join(work, `browsers-path-shell-ran-${String(n)}`);
    const browsers = join(work, `ms-playwright-${String(n)}`);
    const shell = join(browsers, await headlessShellInBrowsersFolder());
    await mkdir(dirname(shell), { recursive: true });
    await writeFile(shell, plantedProgram(marker, 'exit 1'), { mode: 0o755 });
    const home = join(work, `home-without-chromium-${String(n)}`);
    await mkdir(home);
    const s = await scenario({ 'site/index.html': CHANGED_PAGE });
    const run = await runGate(s.repo, { ...s.inputs, HOME: home, PLAYWRIGHT_BROWSERS_PATH: browsers });
    expect(run.code, run.stdout + run.stderr).toBe(3);
    expect(resultOf(s.out).accessibilityVerdict).toBe('not_covered');
    expect(existsSync(marker)).toBe(true);
  });
});

describe('ci/usabl-gate.sh reads policy only at the commit the trusted ref names', { timeout: 180_000 }, () => {
  it('refuses a tag named like the trusted ref when that ref is absent', async () => {
    // A branch that guards nothing, a change on it that edits a guarded file, and a tag named
    // refs/remotes/origin/main on that branch. git reads the tag when the ref is absent.
    const { repo, name, port } = await emptyRepository();
    await commitFiles(repo, baseFiles(port));
    git(repo, 'switch', '-q', '-c', 'weaker');
    const weaker = await commitFiles(repo, { 'usabl.config.json': configText(configFor(port, [])) });
    git(repo, 'switch', '-q', '-c', 'change');
    const head = await commitFiles(repo, { 'policy/rules.json': '{"version":2}\n' });
    git(repo, 'tag', TRUSTED_REF, weaker);
    const s = withInputs({ repo, base: weaker, head }, name);
    const run = await runGate(repo, s.inputs);
    expectCouldNotRun(run, /the trusted ref refs\/remotes\/origin\/main names no commit in this clone: there is no ref of that exact name/);
    expect(existsSync(s.out)).toBe(false);
  });

  it('refuses a base older than the commit the trusted ref names, such as the merge base, and blocks the same change with exit 2 at that commit', async () => {
    // main's first commit guards nothing, and its tip guards policy/. The change forks from the
    // first commit and edits policy/rules.json, so the merge base is that first commit.
    const { repo, name, port } = await emptyRepository();
    const first = await commitFiles(repo, baseFiles(port, []));
    const tip = await commitFiles(repo, { 'usabl.config.json': configText(configFor(port, ['policy/'])) });
    git(repo, 'update-ref', TRUSTED_REF, tip);
    git(repo, 'switch', '-q', '-c', 'change', first);
    const head = await commitFiles(repo, { 'policy/rules.json': '{"version":2}\n' });
    expect(git(repo, 'merge-base', head, tip)).toBe(first);

    const older = withInputs({ repo, base: first, head }, `${name}-merge-base`);
    const refused = await runGate(repo, older.inputs);
    expectCouldNotRun(refused, /the base commit [0-9a-f]+ is not the commit the trusted ref refs\/remotes\/origin\/main names/);
    expect(existsSync(older.out)).toBe(false);

    const atTip = withInputs({ repo, base: tip, head }, `${name}-tip`);
    const blocked = await runGate(repo, atTip.inputs);
    expect(blocked.code, blocked.stdout + blocked.stderr).toBe(2);
    expect(resultOf(atTip.out).verdict).toBe('approval_required');
  });

  it("refuses a commit id of the other hash's length, which git reads as a tag of that name", async () => {
    // In a SHA-1 repository, a 64 character value is no commit id, so git reads a tag of that name.
    const { repo, name, port } = await emptyRepository();
    await commitFiles(repo, baseFiles(port));
    git(repo, 'update-ref', TRUSTED_REF, 'main');
    git(repo, 'switch', '-q', '-c', 'weaker');
    const weaker = await commitFiles(repo, { 'usabl.config.json': configText(configFor(port, [])) });
    git(repo, 'switch', '-q', '-c', 'change');
    const head = await commitFiles(repo, { 'policy/rules.json': '{"version":2}\n' });
    const longName = 'ab'.repeat(32);
    git(repo, 'tag', longName, weaker);
    const s = withInputs({ repo, base: weaker, head }, name);
    const run = await runGate(repo, { ...s.inputs, USABL_TRUSTED_REF: longName });
    expectCouldNotRun(run, /full commit id of 40 characters/);
    expect(existsSync(s.out)).toBe(false);
  });
});

describe("ci/usabl-gate.sh judges only a checkout that holds the head commit's files", { timeout: 180_000 }, () => {
  const guardsRules = (port: number): object => configFor(port, ['policy/', 'rules/']);

  it('refuses a sparse checkout that leaves out a guarded folder the change adds, and blocks the same change with exit 2 in a full checkout', async () => {
    const s = await scenario({ 'rules/new.yaml': 'rule: new\n' }, { config: guardsRules });
    git(s.repo, 'sparse-checkout', 'set', '--cone', 'site', 'policy');
    expect(existsSync(join(s.repo, 'rules', 'new.yaml'))).toBe(false);
    expect(git(s.repo, 'status', '--porcelain')).toBe('');
    const sparse = await runGate(s.repo, s.inputs);
    expectCouldNotRun(sparse, /this checkout is sparse/);
    expect(existsSync(s.out)).toBe(false);

    git(s.repo, 'sparse-checkout', 'disable');
    expect(existsSync(join(s.repo, 'rules', 'new.yaml'))).toBe(true);
    const full = await runGate(s.repo, s.inputs);
    expect(full.code, full.stdout + full.stderr).toBe(2);
  });

  it('refuses a file marked skip-worktree, which git does not compare with the head', async () => {
    const s = await scenario({ 'rules/new.yaml': 'rule: new\n' }, { config: guardsRules });
    git(s.repo, 'update-index', '--skip-worktree', 'rules/new.yaml');
    await rm(join(s.repo, 'rules', 'new.yaml'));
    expect(git(s.repo, 'status', '--porcelain')).toBe('');
    const run = await runGate(s.repo, s.inputs);
    expectCouldNotRun(run, /a file in the checkout has a mark that keeps git from comparing it with the head commit/);
    expect(existsSync(s.out)).toBe(false);
  });

  it('refuses a file marked assume-unchanged, which git does not compare with the head', async () => {
    const s = await scenario({ 'policy/rules.json': '{"version":2}\n' });
    git(s.repo, 'update-index', '--assume-unchanged', 'policy/rules.json');
    await writeFile(join(s.repo, 'policy', 'rules.json'), '{"version":1}\n');
    expect(git(s.repo, 'status', '--porcelain')).toBe('');
    const run = await runGate(s.repo, s.inputs);
    expectCouldNotRun(run, /a file in the checkout has a mark that keeps git from comparing it with the head commit/);
    expect(existsSync(s.out)).toBe(false);
  });

  it('refuses a checkout that holds a file git ignores', async () => {
    const s = await scenario({ 'README.md': 'Changed.\n' });
    await mkdir(join(s.repo, '.usabl'));
    await writeFile(join(s.repo, '.usabl', 'left-over.json'), '{}\n');
    const run = await runGate(s.repo, s.inputs);
    expectCouldNotRun(run, /the checkout holds a file git ignores/);
    expect(existsSync(s.out)).toBe(false);
  });

  // The files a run of the script names when the checkout is not the head commit's.
  const DIFFER = /a file in the checkout is not the head commit's file, though git status can read clean/;

  it("refuses a checkout where a replace ref the clone fetched wrote a guarded file's trusted bytes, though git status reads clean", async () => {
    // The change edits policy/rules.json. A replace ref, pushed and then fetched by a clone that
    // fetches every ref, makes git read the edit as the trusted file, so the CI's own checkout
    // writes the trusted bytes and usabl check sees no guarded change.
    const s = await scenario({ 'policy/rules.json': '{"version":2}\n' });
    const trusted = git(s.repo, 'rev-parse', `${s.base}:policy/rules.json`);
    const edited = git(s.repo, 'rev-parse', `${s.head}:policy/rules.json`);
    git(s.repo, 'replace', edited, trusted);
    const clone = join(work, 'repos', `replace-clone-${String(cases)}`);
    git(work, 'clone', '-q', '--no-checkout', s.repo, clone);
    git(clone, 'fetch', '-q', 'origin', 'refs/replace/*:refs/replace/*');
    git(clone, 'checkout', '-q', '--detach', s.head);
    // On a fast disk git writes the file and the index in the same clock tick, and git status then
    // reads the file again. A slower runner writes the index later, and git status then trusts the
    // time and size it recorded. Moving the index's time forward stands for that.
    const later = new Date(Date.now() + 3_600_000);
    await utimes(join(clone, '.git', 'index'), later, later);
    expect(readFileSync(join(clone, 'policy', 'rules.json'), 'utf8')).toBe('{"version":1}\n');
    expect(git(clone, 'status', '--porcelain')).toBe('');
    expect(git(clone, 'rev-parse', TRUSTED_REF)).toBe(s.base);
    const run = await runGate(clone, s.inputs);
    expectCouldNotRun(run, DIFFER);
    expect(run.stderr).toMatch(/^ {6}"policy\/rules\.json"$/m);
    expect(existsSync(join(s.out, 'usabl-result.json'))).toBe(false);
  });

  // Rewrites each file with new bytes of the same size and gives it back the time git recorded.
  // The clone does not trust ctime, a setting some teams use on file systems that change it, so
  // git status reads the checkout as clean.
  async function rewriteUnseen(repo: string, files: Record<string, string>): Promise<void> {
    git(repo, 'config', 'core.trustctime', 'false');
    const old = new Date('2001-01-01T00:00:00Z');
    for (const path of Object.keys(files)) await utimes(join(repo, path), old, old);
    git(repo, 'update-index', '-q', '--refresh');
    for (const [path, text] of Object.entries(files)) {
      await writeFile(join(repo, path), text);
      await utimes(join(repo, path), old, old);
    }
    expect(git(repo, 'status', '--porcelain')).toBe('');
  }

  it('refuses a guarded file changed on disk after checkout that git status does not see, and names it', async () => {
    // The trusted bytes on disk would hide the guarded edit the head commit holds.
    const s = await scenario({ 'policy/rules.json': '{"version":2}\n' });
    await rewriteUnseen(s.repo, { 'policy/rules.json': '{"version":1}\n' });
    const run = await runGate(s.repo, s.inputs);
    expectCouldNotRun(run, DIFFER);
    expect(run.stderr).toMatch(/^ {6}"policy\/rules\.json"$/m);
    expect(existsSync(join(s.out, 'usabl-result.json'))).toBe(false);
  });

  it('names at most ten of the files that differ, each as a JSON string of printable ASCII', async () => {
    const names = ['notes/0‮evil.txt', ...Array.from({ length: 11 }, (_, index) => `notes/n-${String(index + 1).padStart(2, '0')}.txt`)];
    const s = await scenario(Object.fromEntries(names.map((name) => [name, 'aaaa\n'])));
    await rewriteUnseen(s.repo, Object.fromEntries(names.map((name) => [name, 'bbbb\n'])));
    const run = await runGate(s.repo, s.inputs);
    expectCouldNotRun(run, DIFFER);
    expect(run.stderr).toContain('\n      "notes/0\\u202eevil.txt"\n');
    expect(run.stderr).not.toContain('‮');
    expect(run.stderr).toMatch(/^ {6}"notes\/n-09\.txt"$/m);
    expect(run.stderr).not.toContain('n-10.txt');
    expect(run.stderr).toMatch(/^ {6}and 2 more$/m);
  });
});

const probe = spawnSync('shellcheck', ['--version'], { encoding: 'utf8' });
const HAS_SHELLCHECK = probe.error === undefined && probe.status === 0;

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
