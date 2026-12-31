/**
 * A submodule that a change removes or moves. Its gitlink holds the commit it recorded, and every
 * file of that commit leaves the old path, so each screen those files map to is planned. When
 * usabl cannot read that commit (the clone lacks it, or the submodule was never set up), the
 * change is a coverage gap. A gitlink that moves to a new commit at the same path is a change to
 * every file that differs between the two commits it recorded, and a gitlink a change adds is a
 * change to every file of the commit it records.
 *
 * Real git in a temporary folder, real submodules added over the file protocol, the real CLI and
 * Stop hook, and the fake browser the Stop hook tests use: buildDeps is replaced so no browser
 * starts, and the check runner records what it scanned.
 */
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({ affected: [] as string[], scanned: [] as string[] }));

vi.mock('../../src/deps/build.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/build.js')>();
  return {
    ...original,
    buildDeps: async (_config: UsablConfig, options: { cwd?: string } = {}): Promise<Deps> => {
      const cwd = options.cwd ?? process.cwd();
      const fake = makeFakeDeps();
      return {
        ...fake,
        git: makeGitReader({ cwd }),
        fs: makeFsGlob({ cwd }),
        checkRunner: {
          scan: async (screen) => {
            state.scanned.push(screen.id);
            return fake.checkRunner.scan(screen);
          },
        },
      };
    },
  };
});

vi.mock('../../src/run.js', async (importOriginal) => {
  const engine = await importOriginal<typeof import('../../src/run.js')>();
  const { recordAffected } = await import('../support/record-affected.js');
  return { ...engine, run: recordAffected(engine.run, state.affected) };
});

const { main } = await import('../../src/cli.js');
const { makeStopHookRunnerPorts, runStopHookFromStdin } = await import('../../src/surfaces/stop-hook-runner.js');
const { memoryPinStore } = await import('../support/memory-pin-store.js');

const config: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  // The library's screen folders only, so its other files (a README, a nested .gitmodules) are
  // listed as changed but are not UI files.
  uiFileGlobs: ['src/**', 'lib/ui/**', 'lib/inner/ui/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [
    { id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] },
    { id: 'other', url: 'http://127.0.0.1:5173/other', files: ['src/Other.tsx'] },
    { id: 'lib', url: 'http://127.0.0.1:5173/lib', files: ['lib/ui/Lib.tsx'] },
    { id: 'nested', url: 'http://127.0.0.1:5173/nested', files: ['lib/inner/ui/Inner.tsx'] },
  ],
  guardedPaths: [],
};

const allScreens = ['home', 'lib', 'nested', 'other'];
const FAST_PATH = 'Stored run record (exit 0, not re-scanned';
const SESSION = '{"session_id":"s1"}';
const NOT_COVERED = /NOT COVERED \(exit 3\)/u;
const APP = 'export const App = () => <label htmlFor="n">Name</label>;\n';

type PinStore = ReturnType<typeof memoryPinStore>;

let repo = '';
let home = '';
let originalCwd = '';
const savedEnv: Record<string, string | undefined> = {};

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', '-c', 'protocol.file.allow=always', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function git(...args: string[]): string {
  return gitIn(repo, ...args);
}

async function write(path: string, text: string, base: string = repo): Promise<void> {
  await mkdir(join(base, path, '..'), { recursive: true });
  await writeFile(join(base, path), text);
}

/** A repository of its own under the test's home, with the files given, in one commit. */
async function sourceRepo(name: string, files: Record<string, string>): Promise<string> {
  const path = join(home, name);
  await mkdir(path);
  gitIn(path, 'init', '-q', '-b', 'main');
  for (const [file, text] of Object.entries(files)) await write(file, text, path);
  gitIn(path, 'add', '-A');
  gitIn(path, 'commit', '-q', '-m', name);
  return path;
}

/** The library repository: one screen file, ui/Lib.tsx, which the lib screen maps to as lib/ui/Lib.tsx. */
function libSource(): Promise<string> {
  return sourceRepo('lib-source', { 'ui/Lib.tsx': 'export const Lib = 1;\n', 'README.md': 'lib\n' });
}

/**
 * A feature branch whose one commit changes src/Other.tsx, so a check has a screen to verify and
 * mints a receipt. `before` runs on main before its first commit, to add a submodule.
 */
async function setUp(before: () => Promise<void> = async () => {}): Promise<void> {
  git('init', '-q', '-b', 'main');
  await write('.gitignore', '.usabl/\n');
  await write('usabl.config.json', JSON.stringify(config, null, 2) + '\n');
  await write('src/App.tsx', APP);
  await write('src/Other.tsx', 'export const Other = 1;\n');
  await write('docs/Guide.md', 'guide\n');
  await before();
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('switch', '-q', '-c', 'feature');
  await write('src/Other.tsx', 'export const Other = 2;\n');
  git('commit', '-q', '-am', 'change the other screen');
}

async function withLibAt(path: string): Promise<void> {
  const lib = await libSource();
  await setUp(async () => {
    gitIn(repo, 'submodule', 'add', '-q', lib, path);
  });
}

function blockOf(stdout: string): { decision?: string; reason?: string } {
  return stdout.trim() === '' ? {} : (JSON.parse(stdout) as { decision?: string; reason?: string });
}

async function stop(pins: PinStore): Promise<{ stdout: string; stderr: string; scanned: string[]; affected: string[] }> {
  const out: string[] = [];
  const decision: string[] = [];
  state.scanned = [];
  state.affected.length = 0;
  const ports = {
    ...makeStopHookRunnerPorts({ startDir: repo, env: {} }),
    pins,
    stdoutWrite: async (text: string) => {
      decision.push(text);
    },
    stderrWrite: async (text: string) => {
      out.push(text);
    },
  };
  await runStopHookFromStdin(SESSION, ports);
  return { stdout: decision.join(''), stderr: out.join(''), scanned: [...state.scanned].sort(), affected: [...state.affected].sort() };
}

/** The first stop of a session answers from the receipt the check minted, and records the pins. */
async function firstSessionStop(pins: PinStore): Promise<void> {
  state.scanned = [];
  state.affected.length = 0;
  expect(await main(['check', '--branch-scope'])).toBe(0);
  const first = await stop(pins);
  expect(first.stderr).toContain(FAST_PATH);
}

/** A later stop that scanned the screens given, did not block, and reads as verified. */
async function expectVerified(pins: PinStore, screens: string[]): Promise<void> {
  const next = await stop(pins);
  expect(next.affected).toEqual(screens);
  expect(next.scanned).toEqual(allScreens);
  expect(next.stdout + next.stderr).not.toMatch(/drift/u);
  expect(blockOf(next.stdout)).toEqual({});
  expect(next.stderr).toMatch(/^No new accessibility barriers found by automated checks. \(exit 0\)/mu);
}

/** What `usabl check --branch-scope` exits with, and the screens it scanned. */
async function branchCheck(): Promise<{ code: number; scanned: string[]; affected: string[] }> {
  state.scanned = [];
  state.affected.length = 0;
  const code = await main(['check', '--branch-scope']);
  return { code, scanned: [...state.scanned].sort(), affected: [...state.affected].sort() };
}

/** What `usabl check --trusted-ref origin/main`, the CI scan, exits with, and the screens it scanned. */
async function trustedRefCheck(): Promise<{ code: number; scanned: string[]; affected: string[] }> {
  state.scanned = [];
  state.affected.length = 0;
  const code = await main(['check', '--trusted-ref', 'origin/main']);
  return { code, scanned: [...state.scanned].sort(), affected: [...state.affected].sort() };
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-removed-submodule-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-removed-submodule-')));
  process.chdir(repo);
  const capture = (() => true) as typeof process.stdout.write;
  vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture);
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe('a commit that removes or moves a submodule', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('plans the screens of a removed submodule (git rm and a commit)', async () => {
    const pins = memoryPinStore();
    await withLibAt('lib');
    await firstSessionStop(pins);
    git('rm', '-q', 'lib');
    git('commit', '-q', '-m', 'drop the vendored library');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual([
      '.gitmodules',
      'lib',
      'lib/README.md',
      'lib/ui/Lib.tsx',
      'src/Other.tsx',
    ]);
    await expectVerified(pins, ['lib', 'other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
    expect(await trustedRefCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('plans the screens of a submodule a commit moves outside uiFileGlobs, with its new folder emptied', async () => {
    const pins = memoryPinStore();
    await withLibAt('lib');
    await firstSessionStop(pins);
    await mkdir(join(repo, 'third_party'));
    git('mv', 'lib', 'third_party/lib');
    git('commit', '-q', '-m', 'move the vendored library');
    await rm(join(repo, 'third_party/lib'), { recursive: true, force: true });
    await mkdir(join(repo, 'third_party/lib'));
    await expectVerified(pins, ['lib', 'other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('stays not covered when a commit moves a submodule into uiFileGlobs, and plans its old screens too', async () => {
    const pins = memoryPinStore();
    await withLibAt('lib');
    await firstSessionStop(pins);
    git('mv', 'lib', 'src/lib');
    git('commit', '-q', '-m', 'move the vendored library');
    await rm(join(repo, 'src/lib'), { recursive: true, force: true });
    await mkdir(join(repo, 'src/lib'));
    const next = await stop(pins);
    expect(blockOf(next.stdout).reason).toMatch(NOT_COVERED);
    expect(next.stderr).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
    expect(next.affected).toEqual(['lib', 'other']);
    expect(next.scanned).toEqual(allScreens);
    expect(blockOf(next.stdout).decision).toBe('block');
    expect(await branchCheck()).toEqual({ code: 3, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('is a coverage gap when the clone never set up the removed submodule, so its commit is not there', async () => {
    const pins = memoryPinStore();
    await withLibAt('lib');
    // The state of a clone that never ran git submodule update --init: an empty folder, and no
    // repository for the submodule under .git/modules.
    git('submodule', 'deinit', '-q', '-f', 'lib');
    await rm(join(repo, '.git/modules/lib'), { recursive: true, force: true });
    await firstSessionStop(pins);
    git('rm', '-q', 'lib');
    git('commit', '-q', '-m', 'drop the vendored library');
    const next = await stop(pins);
    expect(blockOf(next.stdout).reason).toMatch(NOT_COVERED);
    expect(next.stderr).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
    expect(blockOf(next.stdout).reason).toContain('lib/');
    expect(blockOf(next.stdout).reason).toMatch(/submodule/u);
    expect(blockOf(next.stdout).decision).toBe('block');
    expect(await branchCheck()).toEqual({ code: 3, affected: ['other'], scanned: allScreens });
    expect(await trustedRefCheck()).toEqual({ code: 3, affected: ['other'], scanned: allScreens });
  });

  it('plans the screens of a submodule inside the removed one', async () => {
    const pins = memoryPinStore();
    const inner = await sourceRepo('inner-source', { 'ui/Inner.tsx': 'export const Inner = 1;\n' });
    const lib = await libSource();
    gitIn(lib, 'submodule', 'add', '-q', inner, 'inner');
    gitIn(lib, 'commit', '-q', '-m', 'add the inner library');
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
      gitIn(repo, 'submodule', 'update', '-q', '--init', '--recursive');
    });
    await firstSessionStop(pins);
    git('rm', '-q', 'lib');
    git('commit', '-q', '-m', 'drop the vendored library');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual([
      '.gitmodules',
      'lib',
      'lib/.gitmodules',
      'lib/README.md',
      'lib/inner',
      'lib/inner/ui/Inner.tsx',
      'lib/ui/Lib.tsx',
      'src/Other.tsx',
    ]);
    await expectVerified(pins, ['lib', 'nested', 'other']);
  });

  it('passes when the removed submodule holds no screen file', async () => {
    const pins = memoryPinStore();
    const tool = await sourceRepo('tool-source', { 'bin/run.sh': 'echo run\n' });
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', tool, 'tools/runner');
    });
    await firstSessionStop(pins);
    git('rm', '-q', 'tools/runner');
    git('commit', '-q', '-m', 'drop the runner');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual([
      '.gitmodules',
      'src/Other.tsx',
      'tools/runner',
      'tools/runner/bin/run.sh',
    ]);
    await expectVerified(pins, ['other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['other'], scanned: allScreens });
  });
});

describe('a working tree change that removes a submodule', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('plans the screens of a submodule git rm removes and nothing commits yet', async () => {
    const pins = memoryPinStore();
    await withLibAt('lib');
    await firstSessionStop(pins);
    git('rm', '-q', 'lib');
    const listed = (await makeGitReader({ cwd: repo }).statusZ()).map((entry) => `${entry.code} ${entry.path}`);
    expect(listed).toEqual(['M .gitmodules', 'D lib', 'D lib/README.md', 'D lib/ui/Lib.tsx']);
    await expectVerified(pins, ['lib', 'other']);
    // The plain check reads only the working tree, so it plans the lib screen and no other.
    state.scanned = [];
    state.affected.length = 0;
    expect(await main(['check'])).toBe(0);
    expect(state.affected).toEqual(['lib']);
    expect([...state.scanned].sort()).toEqual(allScreens);
  });
});

/**
 * A linked worktree of the repository, on a branch of its own, that alone set up the lib
 * submodule: git keeps that repository under the worktree's own git folder, not the common one.
 * The main checkout drops its own copy, as a clone that never set the submodule up. The test runs
 * from the linked worktree and returns to the main checkout after.
 */
async function inLinkedWorktree(run: () => Promise<void>): Promise<void> {
  const lib = await libSource();
  await setUp(async () => {
    gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
  });
  git('submodule', 'deinit', '-q', '-f', 'lib');
  await rm(join(repo, '.git/modules/lib'), { recursive: true, force: true });
  const linked = join(home, 'linked');
  git('worktree', 'add', '-q', linked, '-b', 'agent');
  gitIn(linked, 'submodule', 'update', '-q', '--init');
  const mainCheckout = repo;
  repo = await realpath(linked);
  process.chdir(repo);
  try {
    await run();
  } finally {
    process.chdir(mainCheckout);
    repo = mainCheckout;
  }
}

describe('a submodule a linked worktree set up and a change removes', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('plans its screens when a commit in the linked worktree removes it', async () => {
    await inLinkedWorktree(async () => {
      const pins = memoryPinStore();
      await firstSessionStop(pins);
      git('rm', '-q', 'lib');
      git('commit', '-q', '-m', 'drop the vendored library');
      expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual([
        '.gitmodules',
        'lib',
        'lib/README.md',
        'lib/ui/Lib.tsx',
        'src/Other.tsx',
      ]);
      await expectVerified(pins, ['lib', 'other']);
      expect(await branchCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
    });
  });

  it('plans its screens when git rm removes it in the linked worktree and nothing commits yet', async () => {
    await inLinkedWorktree(async () => {
      const pins = memoryPinStore();
      await firstSessionStop(pins);
      git('rm', '-q', 'lib');
      const listed = (await makeGitReader({ cwd: repo }).statusZ()).map((entry) => `${entry.code} ${entry.path}`);
      expect(listed).toEqual(['M .gitmodules', 'D lib', 'D lib/README.md', 'D lib/ui/Lib.tsx']);
      await expectVerified(pins, ['lib', 'other']);
    });
  });
});

describe('a commit that moves a submodule to another commit', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('plans the screen a bump to a commit that edits it changes', async () => {
    const pins = memoryPinStore();
    const lib = await libSource();
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
    });
    await firstSessionStop(pins);
    await write('ui/Lib.tsx', 'export const Lib = 2;\n', lib);
    gitIn(lib, 'commit', '-q', '-am', 'change the library screen');
    gitIn(join(repo, 'lib'), 'pull', '-q', 'origin', 'main');
    git('add', 'lib');
    git('commit', '-q', '-m', 'bump the vendored library');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual(['lib', 'lib/ui/Lib.tsx', 'src/Other.tsx']);
    expect(await makeGitReader({ cwd: repo }).statusZ()).toEqual([]);
    await expectVerified(pins, ['lib', 'other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
    expect(await trustedRefCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('plans the screen a bump to a commit that deletes it removes', async () => {
    const pins = memoryPinStore();
    const lib = await libSource();
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
    });
    await firstSessionStop(pins);
    gitIn(lib, 'rm', '-q', 'ui/Lib.tsx');
    gitIn(lib, 'commit', '-q', '-m', 'delete the library screen');
    gitIn(join(repo, 'lib'), 'pull', '-q', 'origin', 'main');
    git('add', 'lib');
    git('commit', '-q', '-m', 'bump the vendored library');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual(['lib', 'lib/ui/Lib.tsx', 'src/Other.tsx']);
    await expectVerified(pins, ['lib', 'other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
    expect(await trustedRefCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('plans the screens of a submodule removed and replaced by another repository at the same path', async () => {
    const pins = memoryPinStore();
    await withLibAt('lib');
    await firstSessionStop(pins);
    git('rm', '-q', 'lib');
    git('commit', '-q', '-m', 'drop the vendored library');
    const other = await sourceRepo('other-source', { 'README.md': 'other\n' });
    // git keeps the removed submodule's repository under .git/modules/lib, so the new one needs
    // another name.
    git('submodule', 'add', '-q', '--name', 'lib2', other, 'lib');
    git('commit', '-q', '-m', 'add another library at the same path');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual([
      '.gitmodules',
      'lib',
      'lib/README.md',
      'lib/ui/Lib.tsx',
      'src/Other.tsx',
    ]);
    await expectVerified(pins, ['lib', 'other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
    expect(await trustedRefCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('lists the changed files and plans nothing more when a bump changes only files outside uiFileGlobs', async () => {
    const pins = memoryPinStore();
    const lib = await libSource();
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
    });
    await firstSessionStop(pins);
    await write('README.md', 'lib 2\n', lib);
    gitIn(lib, 'commit', '-q', '-am', 'change the library readme');
    gitIn(join(repo, 'lib'), 'pull', '-q', 'origin', 'main');
    git('add', 'lib');
    git('commit', '-q', '-m', 'bump the vendored library');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual(['lib', 'lib/README.md', 'src/Other.tsx']);
    await expectVerified(pins, ['other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['other'], scanned: allScreens });
  });

  it('is a coverage gap when the clone lacks the commit the trusted side recorded, and plans the files of the new one', async () => {
    const pins = memoryPinStore();
    const lib = await libSource();
    const known = gitIn(lib, 'rev-parse', 'HEAD').trim();
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
    });
    // main records a library commit the clone never fetched.
    await write('ui/Lib.tsx', 'export const Lib = 9;\n', lib);
    gitIn(lib, 'commit', '-q', '-am', 'a commit the clone never fetches');
    const unfetched = gitIn(lib, 'rev-parse', 'HEAD').trim();
    git('switch', '-q', 'main');
    git('update-index', '--cacheinfo', `160000,${unfetched},lib`);
    git('commit', '-q', '-m', 'record a library commit the clone lacks');
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('switch', '-q', '-C', 'feature', 'main');
    await write('src/Other.tsx', 'export const Other = 5;\n');
    // Not commit -a, which would record the commit the library folder holds.
    git('add', 'src/Other.tsx');
    git('commit', '-q', '-m', 'change the other screen');
    // The folder is emptied, as a clone that has not checked the submodule out, so the first stop
    // reads the recorded commit as not set up. Its repository stays under .git/modules/lib.
    git('submodule', 'deinit', '-q', '-f', 'lib');
    await firstSessionStop(pins);
    git('update-index', '--cacheinfo', `160000,${known},lib`);
    git('commit', '-q', '-m', 'move the library to a commit the clone holds');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual([
      'lib',
      'lib/',
      'lib/README.md',
      'lib/ui/Lib.tsx',
      'src/Other.tsx',
    ]);
    const next = await stop(pins);
    expect(blockOf(next.stdout).decision).toBe('block');
    expect(blockOf(next.stdout).reason).toMatch(NOT_COVERED);
    expect(blockOf(next.stdout).reason).toContain('lib/');
    expect(next.stderr).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
    expect(next.affected).toEqual(['lib', 'other']);
    expect(next.scanned).toEqual(allScreens);
    expect(await branchCheck()).toEqual({ code: 3, affected: ['lib', 'other'], scanned: allScreens });
    expect(await trustedRefCheck()).toEqual({ code: 3, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('is a coverage gap when the new commit cannot be read, and plans the files of the old one', async () => {
    const pins = memoryPinStore();
    await withLibAt('lib');
    await firstSessionStop(pins);
    // A commit of the outer repository, which the library's repository does not hold.
    const absent = git('rev-parse', 'main').trim();
    git('update-index', '--cacheinfo', `160000,${absent},lib`);
    git('commit', '-q', '-m', 'record a library commit nobody has');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual([
      'lib',
      'lib/',
      'lib/README.md',
      'lib/ui/Lib.tsx',
      'src/Other.tsx',
    ]);
    // The files on disk are still the ones the first stop checked, so a stop now answers from its
    // receipt. An edit moves the tree, and the stop checks again.
    await write('src/Other.tsx', 'export const Other = 6;\n');
    const next = await stop(pins);
    expect(blockOf(next.stdout).decision).toBe('block');
    expect(blockOf(next.stdout).reason).toMatch(NOT_COVERED);
    expect(next.stderr).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
    expect(next.affected).toEqual(['lib', 'other']);
    expect(next.scanned).toEqual(allScreens);
    expect(await branchCheck()).toEqual({ code: 3, affected: ['lib', 'other'], scanned: allScreens });
    expect(await trustedRefCheck()).toEqual({ code: 3, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('plans the screens a bump of a submodule inside the bumped one changes', async () => {
    const pins = memoryPinStore();
    const inner = await sourceRepo('inner-source', { 'ui/Inner.tsx': 'export const Inner = 1;\n' });
    const lib = await libSource();
    gitIn(lib, 'submodule', 'add', '-q', inner, 'inner');
    gitIn(lib, 'commit', '-q', '-m', 'add the inner library');
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
      gitIn(repo, 'submodule', 'update', '-q', '--init', '--recursive');
    });
    await firstSessionStop(pins);
    await write('ui/Inner.tsx', 'export const Inner = 2;\n', inner);
    gitIn(inner, 'commit', '-q', '-am', 'change the inner screen');
    gitIn(join(lib, 'inner'), 'pull', '-q', 'origin', 'main');
    gitIn(lib, 'add', 'inner');
    gitIn(lib, 'commit', '-q', '-m', 'bump the inner library');
    gitIn(join(repo, 'lib'), 'pull', '-q', 'origin', 'main');
    gitIn(join(repo, 'lib'), 'submodule', 'update', '-q', '--init');
    git('add', 'lib');
    git('commit', '-q', '-m', 'bump the vendored library');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual([
      'lib',
      'lib/inner',
      'lib/inner/ui/Inner.tsx',
      'src/Other.tsx',
    ]);
    expect(await makeGitReader({ cwd: repo }).statusZ()).toEqual([]);
    await expectVerified(pins, ['nested', 'other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['nested', 'other'], scanned: allScreens });
  });
});

describe('a submodule folder that no longer holds the recorded commit', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('plans the screens of the recorded commit when a fresh repository replaces the folder', async () => {
    const pins = memoryPinStore();
    await withLibAt('lib');
    await firstSessionStop(pins);
    await rm(join(repo, 'lib'), { recursive: true, force: true });
    await mkdir(join(repo, 'lib'));
    gitIn(join(repo, 'lib'), 'init', '-q');
    const listed = (await makeGitReader({ cwd: repo }).statusZ()).map((entry) => `${entry.code} ${entry.path}`);
    expect(listed).toEqual(['D lib/README.md', 'D lib/ui/Lib.tsx']);
    await expectVerified(pins, ['lib', 'other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('plans the screens of the recorded commit when git rm and git submodule add put another repository there', async () => {
    const pins = memoryPinStore();
    await withLibAt('lib');
    await firstSessionStop(pins);
    git('rm', '-q', 'lib');
    const other = await sourceRepo('other-source', { 'README.md': 'other\n' });
    git('submodule', 'add', '-q', '--name', 'lib2', other, 'lib');
    const listed = (await makeGitReader({ cwd: repo }).statusZ()).map((entry) => `${entry.code} ${entry.path}`);
    expect(listed).toContain('D lib/ui/Lib.tsx');
    await expectVerified(pins, ['lib', 'other']);
  });

  it('is a coverage gap when the fresh repository and the clone both lack the recorded commit', async () => {
    const pins = memoryPinStore();
    await withLibAt('lib');
    await firstSessionStop(pins);
    await rm(join(repo, 'lib'), { recursive: true, force: true });
    await rm(join(repo, '.git/modules/lib'), { recursive: true, force: true });
    await mkdir(join(repo, 'lib'));
    gitIn(join(repo, 'lib'), 'init', '-q');
    const listed = (await makeGitReader({ cwd: repo }).statusZ()).map((entry) => `${entry.code} ${entry.path}`);
    expect(listed).toEqual(['D lib/']);
    const next = await stop(pins);
    expect(blockOf(next.stdout).decision).toBe('block');
    expect(blockOf(next.stdout).reason).toMatch(NOT_COVERED);
    expect(next.stderr).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
  });
});

describe('a submodule a linked worktree set up and a commit bumps', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('plans the screen the bump changes, read from the worktree its own git folder holds', async () => {
    await inLinkedWorktree(async () => {
      const pins = memoryPinStore();
      await firstSessionStop(pins);
      const lib = join(home, 'lib-source');
      await write('ui/Lib.tsx', 'export const Lib = 2;\n', lib);
      gitIn(lib, 'commit', '-q', '-am', 'change the library screen');
      gitIn(join(repo, 'lib'), 'pull', '-q', 'origin', 'main');
      git('add', 'lib');
      git('commit', '-q', '-m', 'bump the vendored library');
      expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual(['lib', 'lib/ui/Lib.tsx', 'src/Other.tsx']);
      await expectVerified(pins, ['lib', 'other']);
    });
  });
});

describe('a change that adds a submodule', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('plans the screens of a submodule a commit adds', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstSessionStop(pins);
    const lib = await libSource();
    git('submodule', 'add', '-q', lib, 'lib');
    git('commit', '-q', '-m', 'add the vendored library');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual([
      '.gitmodules',
      'lib',
      'lib/README.md',
      'lib/ui/Lib.tsx',
      'src/Other.tsx',
    ]);
    expect(await makeGitReader({ cwd: repo }).statusZ()).toEqual([]);
    await expectVerified(pins, ['lib', 'other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
    expect(await trustedRefCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('is a coverage gap when a commit adds a gitlink whose commit no repository holds', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstSessionStop(pins);
    // A commit of the outer repository, which no submodule repository holds. The folder is empty,
    // as a submodule that was never set up, so only the committed list can see the change.
    const absent = git('rev-parse', 'main').trim();
    git('update-index', '--add', '--cacheinfo', `160000,${absent},lib`);
    git('commit', '-q', '-m', 'record a library commit nobody has');
    await mkdir(join(repo, 'lib'));
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual(['lib', 'lib/', 'src/Other.tsx']);
    const next = await stop(pins);
    expect(blockOf(next.stdout).decision).toBe('block');
    expect(blockOf(next.stdout).reason).toMatch(NOT_COVERED);
    expect(blockOf(next.stdout).reason).toContain('lib/');
    expect(next.stderr).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
    expect(next.affected).toEqual(['other']);
    expect(next.scanned).toEqual(allScreens);
    expect(await branchCheck()).toEqual({ code: 3, affected: ['other'], scanned: allScreens });
    expect(await trustedRefCheck()).toEqual({ code: 3, affected: ['other'], scanned: allScreens });
  });

  it('passes when the added submodule holds no screen file', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstSessionStop(pins);
    const tool = await sourceRepo('tool-source', { 'bin/run.sh': 'echo run\n' });
    git('submodule', 'add', '-q', tool, 'tools/runner');
    git('commit', '-q', '-m', 'add the runner');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual([
      '.gitmodules',
      'src/Other.tsx',
      'tools/runner',
      'tools/runner/bin/run.sh',
    ]);
    await expectVerified(pins, ['other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['other'], scanned: allScreens });
  });

  it('plans the screens of a submodule inside the added one', async () => {
    const pins = memoryPinStore();
    const inner = await sourceRepo('inner-source', { 'ui/Inner.tsx': 'export const Inner = 1;\n' });
    const lib = await libSource();
    gitIn(lib, 'submodule', 'add', '-q', inner, 'inner');
    gitIn(lib, 'commit', '-q', '-m', 'add the inner library');
    await setUp();
    await firstSessionStop(pins);
    git('submodule', 'add', '-q', lib, 'lib');
    git('submodule', 'update', '-q', '--init', '--recursive');
    git('commit', '-q', '-m', 'add the vendored library');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual([
      '.gitmodules',
      'lib',
      'lib/.gitmodules',
      'lib/README.md',
      'lib/inner',
      'lib/inner/ui/Inner.tsx',
      'lib/ui/Lib.tsx',
      'src/Other.tsx',
    ]);
    await expectVerified(pins, ['lib', 'nested', 'other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['lib', 'nested', 'other'], scanned: allScreens });
  });

  it('plans the screens of a submodule git submodule add adds and nothing commits yet', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstSessionStop(pins);
    const lib = await libSource();
    git('submodule', 'add', '-q', lib, 'lib');
    const listed = (await makeGitReader({ cwd: repo }).statusZ()).map((entry) => `${entry.code} ${entry.path}`);
    expect(listed).toEqual(['A .gitmodules', 'A lib/README.md', 'A lib/ui/Lib.tsx']);
    await expectVerified(pins, ['lib', 'other']);
  });
});

describe('a submodule whose git folder sits inside its own folder', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // git submodule add of a path that already holds a clone keeps that clone's .git folder there,
  // and sets up nothing under .git/modules.
  it('plans the screens of a submodule a commit adds from a repository already cloned into its folder', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstSessionStop(pins);
    const lib = await libSource();
    gitIn(home, 'clone', '-q', lib, join(repo, 'lib'));
    git('submodule', 'add', '-q', lib, 'lib');
    git('commit', '-q', '-m', 'add the vendored library');
    expect((await lstat(join(repo, 'lib', '.git'))).isDirectory()).toBe(true);
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual([
      '.gitmodules',
      'lib',
      'lib/README.md',
      'lib/ui/Lib.tsx',
      'src/Other.tsx',
    ]);
    await expectVerified(pins, ['lib', 'other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
    expect(await trustedRefCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('plans the screen a bump of such a submodule changes', async () => {
    const pins = memoryPinStore();
    const lib = await libSource();
    await setUp(async () => {
      gitIn(home, 'clone', '-q', lib, join(repo, 'lib'));
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
    });
    await firstSessionStop(pins);
    await write('ui/Lib.tsx', 'export const Lib = 2;\n', lib);
    gitIn(lib, 'commit', '-q', '-am', 'change the library screen');
    gitIn(join(repo, 'lib'), 'pull', '-q', 'origin', 'main');
    git('add', 'lib');
    git('commit', '-q', '-m', 'bump the vendored library');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual(['lib', 'lib/ui/Lib.tsx', 'src/Other.tsx']);
    await expectVerified(pins, ['lib', 'other']);
    expect(await branchCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
    expect(await trustedRefCheck()).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
  });
});

// A CI checkout that clones the pull request head with full history and sets up no submodule, then
// runs usabl check --trusted-ref with the base commit. The workflow usabl install ci writes is that
// checkout when the repository had no .gitmodules file at install time; with one, it sets up
// submodules (test/install/ci-submodules-clone.test.ts).
describe('a submodule bump read by a CI checkout that sets up no submodule', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  async function ciCheck(bumped: string, source: string, file: string): Promise<{ code: number; scanned: string[]; affected: string[] }> {
    const tools = await sourceRepo('tools-source', { 'bin/run.sh': 'echo 1\n' });
    const lib = await libSource();
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', tools, 'tools/runner');
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
    });
    const base = git('rev-parse', 'main').trim();
    await write(file, 'changed\n', join(home, source));
    gitIn(join(home, source), 'commit', '-q', '-am', 'bump');
    gitIn(join(repo, bumped), 'pull', '-q', 'origin', 'main');
    git('add', bumped);
    git('commit', '-q', '-m', `bump ${bumped}`);
    const ci = join(home, 'ci');
    gitIn(home, 'clone', '-q', '--no-recurse-submodules', `file://${repo}`, ci);
    gitIn(ci, 'checkout', '-q', git('rev-parse', 'HEAD').trim());
    process.chdir(ci);
    state.scanned = [];
    state.affected.length = 0;
    const code = await main(['check', '--trusted-ref', base]);
    return { code, scanned: [...state.scanned].sort(), affected: [...state.affected].sort() };
  }

  it('passes a bump of a submodule no glob can reach, though the clone cannot read it', async () => {
    expect(await ciCheck('tools/runner', 'tools-source', 'bin/run.sh')).toEqual({ code: 0, affected: ['other'], scanned: allScreens });
  });

  it('is a coverage gap for a bump of a submodule a glob reaches, which the clone cannot read', async () => {
    expect(await ciCheck('lib', 'lib-source', 'ui/Lib.tsx')).toEqual({ code: 3, affected: ['other'], scanned: allScreens });
  });
});

describe('a submodule that a change does not remove', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('lists the same files and passes in an honest repository whose submodule does not change', async () => {
    const pins = memoryPinStore();
    await withLibAt('lib');
    await firstSessionStop(pins);
    await write('src/Other.tsx', 'export const Other = 3;\n');
    git('commit', '-q', '-am', 'change the other screen again');
    expect(await makeGitReader({ cwd: repo }).diffNameOnly('origin/main')).toEqual(['src/Other.tsx']);
    expect(await makeGitReader({ cwd: repo }).statusZ()).toEqual([]);
    await expectVerified(pins, ['other']);
  });
});
