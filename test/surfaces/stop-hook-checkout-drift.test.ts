/**
 * The sparse checkout and submodule state, pinned at the first stop of a session. A later change
 * to it is drift only when it can make more tracked files read as left out on purpose: sparse
 * checkout turned on, patterns that leave out a file they did not leave out at the start, a
 * pattern file that no longer holds patterns, or an initialized submodule folder that is now
 * empty. Honest commands that only select more, set a submodule up, or bring in a new submodule do
 * not block. Pins an older usabl wrote keep the older rule: any change is drift.
 *
 * Real git in a temporary folder, the real CLI and hook, and the fake browser the Stop hook tests
 * use: buildDeps is replaced so no browser starts, and the check runner records what it scanned.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({ scanned: [] as string[] }));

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

const { main } = await import('../../src/cli.js');
const { makeStopHookRunnerPorts, runStopHookFromStdin } = await import('../../src/surfaces/stop-hook-runner.js');
const { memoryPinStore } = await import('../support/memory-pin-store.js');

const posixOnly = process.platform === 'win32' ? it.skip : it;

const config: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**', 'lib/**', 'Root.tsx'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [
    { id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] },
    { id: 'other', url: 'http://127.0.0.1:5173/other', files: ['src/Other.tsx'] },
    { id: 'lib', url: 'http://127.0.0.1:5173/lib', files: ['lib/ui/Lib.tsx'] },
    { id: 'libtop', url: 'http://127.0.0.1:5173/libtop', files: ['lib/Lib.tsx'] },
    { id: 'root', url: 'http://127.0.0.1:5173/root', files: ['Root.tsx'] },
    { id: 'page', url: 'http://127.0.0.1:5173/page', files: ['src/pages/Page.tsx'] },
  ],
  guardedPaths: [],
};

const FAST_PATH = 'Stored run record (exit 0, not re-scanned';
const NOTHING_TO_CHECK = 'nothing to check';
const SESSION = '{"session_id":"s1"}';
const SPARSE = '.git/info/sparse-checkout';
const SUBMODULES = '.git/modules';
// The pin that holds the checkout state facts from the first stop of the session.
const START = '.git/usabl/checkout-start';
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

/** A repository of its own under the test's home, with one committed file. */
async function sourceRepo(name: string, file: string, text: string): Promise<string> {
  const path = join(home, name);
  await mkdir(path);
  gitIn(path, 'init', '-q', '-b', 'main');
  await write(file, text, path);
  gitIn(path, 'add', '-A');
  gitIn(path, 'commit', '-q', '-m', name);
  return path;
}

/**
 * A feature branch whose one commit changes src/Other.tsx, so a check has a screen to verify and
 * mints a receipt. `before` runs first, for a route that needs the committed state it sets up.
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

function blockOf(stdout: string): { decision?: string; reason?: string } {
  return stdout.trim() === '' ? {} : (JSON.parse(stdout) as { decision?: string; reason?: string });
}

async function stop(pins: PinStore): Promise<{ stdout: string; stderr: string; scanned: string[] }> {
  const out: string[] = [];
  const decision: string[] = [];
  state.scanned = [];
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
  return { stdout: decision.join(''), stderr: out.join(''), scanned: [...state.scanned] };
}

/** The first stop of a session answers from the receipt the check minted, and records the pins. */
async function firstSessionStop(pins: PinStore): Promise<void> {
  state.scanned = [];
  expect(await main(['check', '--branch-scope'])).toBe(0);
  const first = await stop(pins);
  expect(first.stderr).toContain(FAST_PATH);
  expect(pins.files.size).toBe(1);
}

/**
 * A later stop of the session blocks as session drift, names the state, and checks nothing. The
 * block reason comes back for more checks.
 */
async function expectDrift(pins: PinStore, name: string): Promise<string> {
  const next = await stop(pins);
  expect(next.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
  expect(next.stderr).not.toContain(NOTHING_TO_CHECK);
  expect(next.scanned).toEqual([]);
  const block = blockOf(next.stdout);
  expect(block.decision).toBe('block');
  expect(block.reason).toMatch(/guarded policy drift during this session/u);
  expect(block.reason).toContain(name);
  return block.reason ?? '';
}

/** A later stop of the session is not drift: it does not block, and it reads as verified. */
async function expectNoDrift(pins: PinStore): Promise<void> {
  const next = await stop(pins);
  expect(next.stdout + next.stderr).not.toMatch(/drift/u);
  expect(blockOf(next.stdout).decision).toBeUndefined();
  expect(next.stderr).toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
}

/**
 * A later stop that does not block as drift, but as not covered: the branch's commits add a
 * submodule this clone never set up, so usabl cannot read its files and the folder is a gap.
 */
async function expectNoDriftButGap(pins: PinStore, folder: string): Promise<void> {
  const next = await stop(pins);
  expect(next.stdout + next.stderr).not.toMatch(/drift/u);
  expect(blockOf(next.stdout).decision).toBe('block');
  expect(blockOf(next.stdout).reason).toMatch(/NOT COVERED \(exit 3\)/u);
  expect(blockOf(next.stdout).reason).toContain(folder);
  expect(next.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
}

async function changedPaths(): Promise<string[]> {
  return (await makeGitReader({ cwd: repo }).statusZ()).map((entry) => entry.path);
}

/**
 * An upstream copy of the repository, where `change` makes a commit on `branch`. The test then
 * fetches that branch into the repository, as a pull from a shared remote brings it in.
 */
async function upstream(branch: string, from: string, change: (up: string) => Promise<void>): Promise<string> {
  const up = join(home, 'upstream');
  gitIn(home, 'clone', '-q', repo, up);
  gitIn(up, 'switch', '-q', '-C', branch, `origin/${from}`);
  await change(up);
  return up;
}

/** Upstream main gains a submodule at vendor/lib. The repository has not fetched it yet. */
async function mainAddsSubmodule(): Promise<string> {
  const lib = await sourceRepo('vendor-source', 'index.js', 'export const v = 1;\n');
  return upstream('main', 'main', async (up) => {
    gitIn(up, 'submodule', 'add', '-q', lib, 'vendor/lib');
    gitIn(up, 'commit', '-q', '-m', 'add a vendored submodule');
  });
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-checkout-drift-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-checkout-drift-')));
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

describe('an honest sparse checkout command during a session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('does not block when git sparse-checkout add selects one more folder', async () => {
    const pins = memoryPinStore();
    await setUp();
    git('sparse-checkout', 'set', '--cone', 'src');
    await firstSessionStop(pins);
    git('sparse-checkout', 'add', 'docs');
    await expectNoDrift(pins);
  });

  it('does not block when git sparse-checkout set lists the same folder and one more', async () => {
    const pins = memoryPinStore();
    await setUp();
    git('sparse-checkout', 'set', '--cone', 'src');
    await firstSessionStop(pins);
    git('sparse-checkout', 'set', '--cone', 'src', 'docs');
    await expectNoDrift(pins);
  });

  it('does not block when git sparse-checkout disable turns sparse checkout off', async () => {
    const pins = memoryPinStore();
    await setUp();
    git('sparse-checkout', 'set', '--cone', 'src');
    await firstSessionStop(pins);
    git('sparse-checkout', 'disable');
    await expectNoDrift(pins);
  });

  it('does not block when non-cone patterns stop leaving a folder out', async () => {
    const pins = memoryPinStore();
    await setUp();
    git('sparse-checkout', 'set', '--no-cone', '/*', '!/docs/');
    await firstSessionStop(pins);
    git('sparse-checkout', 'set', '--no-cone', '/*');
    await expectNoDrift(pins);
  });

  it('does not block when the pattern text changes but selects the same files', async () => {
    const pins = memoryPinStore();
    await setUp();
    git('sparse-checkout', 'set', '--no-cone', '/*', '!/docs/');
    await firstSessionStop(pins);
    await write(SPARSE, '# the docs folder stays out\n/*\n!/docs/\n');
    await expectNoDrift(pins);
  });
});

describe('an honest submodule command during a session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('does not block when git submodule update --init sets up a submodule that was never set up', async () => {
    const pins = memoryPinStore();
    const lib = await sourceRepo('lib-source', 'ui/Lib.tsx', 'export const Lib = 1;\n');
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
    });
    git('submodule', 'deinit', '-q', '-f', 'lib');
    await firstSessionStop(pins);
    git('submodule', 'update', '-q', '--init');
    await expectNoDrift(pins);
  });

  it('does not block when a merge brings in a submodule whose folder is empty', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstSessionStop(pins);
    const up = await mainAddsSubmodule();
    git('fetch', '-q', up, 'main:main');
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('merge', '-q', '--no-edit', 'main');
    await expectNoDrift(pins);
  });

  it('does not block when a pull brings in a submodule whose folder is empty', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstSessionStop(pins);
    const up = await mainAddsSubmodule();
    // A pull from a path moves no remote-tracking branch, so the submodule is a change of this
    // branch, and the clone does not hold the commit it records. No glob can match a file under
    // vendor/lib, so the files usabl cannot list would map to no screen.
    git('pull', '-q', '--no-rebase', '--no-edit', up, 'main');
    await expectNoDrift(pins);
  });

  it('does not block when a rebase onto a branch that adds a submodule leaves its folder empty', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstSessionStop(pins);
    const up = await mainAddsSubmodule();
    git('fetch', '-q', up, 'main:main');
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('rebase', '-q', 'main');
    await expectNoDrift(pins);
  });

  it('does not block when a switch to a branch that adds a submodule leaves its folder empty', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstSessionStop(pins);
    const lib = await sourceRepo('vendor-source', 'index.js', 'export const v = 1;\n');
    const up = await upstream('with-vendor', 'feature', async (copy) => {
      gitIn(copy, 'submodule', 'add', '-q', lib, 'vendor/lib');
      gitIn(copy, 'commit', '-q', '-m', 'add a vendored submodule');
    });
    git('fetch', '-q', up, 'with-vendor:with-vendor');
    git('switch', '-q', 'with-vendor');
    // The branch adds a submodule the clone never set up, so its files cannot be read. No glob can
    // match a file under vendor/lib, so they would map to no screen.
    await expectNoDrift(pins);
  });

  it('blocks as not covered, not as drift, when a switch adds a submodule a glob reaches and leaves its folder empty', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstSessionStop(pins);
    const lib = await sourceRepo('vendor-source', 'index.js', 'export const v = 1;\n');
    const up = await upstream('with-vendor', 'feature', async (copy) => {
      gitIn(copy, 'submodule', 'add', '-q', lib, 'lib/vendor');
      gitIn(copy, 'commit', '-q', '-m', 'add a vendored submodule under lib');
    });
    git('fetch', '-q', up, 'with-vendor:with-vendor');
    git('switch', '-q', 'with-vendor');
    // lib/** can match a file under lib/vendor, and usabl cannot read the commit it records.
    await expectNoDriftButGap(pins, 'lib/vendor/');
  });
});

describe('a sparse change that can hide a deletion, during a session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('blocks as drift when the agent adds a pattern that leaves a screen file out and deletes it', async () => {
    const pins = memoryPinStore();
    await setUp();
    git('sparse-checkout', 'set', '--no-cone', '/*', '!/docs/');
    await firstSessionStop(pins);
    await write(SPARSE, '/*\n!/docs/\n!/src/App.tsx\n');
    git('update-index', '--skip-worktree', 'src/App.tsx');
    await rm(join(repo, 'src/App.tsx'));
    // The walk reads the file as left out on purpose, so the changed list does not hold it.
    expect(await changedPaths()).toEqual([]);
    await expectDrift(pins, SPARSE);
  });

  it('blocks as drift when git sparse-checkout set leaves out a folder it held before', async () => {
    const pins = memoryPinStore();
    await setUp();
    git('sparse-checkout', 'set', '--cone', 'src', 'docs');
    await firstSessionStop(pins);
    git('sparse-checkout', 'set', '--cone', 'docs');
    await expectDrift(pins, SPARSE);
  });

  posixOnly('blocks as drift when the pattern file becomes a link to the same patterns', async () => {
    const pins = memoryPinStore();
    await setUp();
    git('sparse-checkout', 'set', '--no-cone', '/*', '!/docs/');
    await firstSessionStop(pins);
    await write('patterns', '/*\n!/docs/\n', home);
    await rm(join(repo, SPARSE));
    await symlink(join(home, 'patterns'), join(repo, SPARSE));
    await expectDrift(pins, SPARSE);
  });

  it('blocks as drift when a pattern leaves out a folder that a merge from the trusted branch fills later', async () => {
    const pins = memoryPinStore();
    await setUp();
    git('sparse-checkout', 'set', '--no-cone', '/*');
    await firstSessionStop(pins);
    // No tracked file is under src/later/ yet, so this pattern leaves nothing more out on this stop.
    await write(SPARSE, '/*\n!/src/later/\n');
    await expectNoDrift(pins);
    const up = await upstream('main', 'main', async (copy) => {
      await write('src/later/Page.tsx', 'export const Page = 1;\n', copy);
      gitIn(copy, 'add', '-A');
      gitIn(copy, 'commit', '-q', '-m', 'a new page');
    });
    git('fetch', '-q', up, 'main:main');
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('merge', '-q', '--no-edit', 'main');
    // git leaves the new file out under the agent's pattern, or the agent does it by hand.
    git('update-index', '--skip-worktree', 'src/later/Page.tsx');
    await rm(join(repo, 'src/later/Page.tsx'), { force: true });
    expect(await changedPaths()).toEqual([]);
    await expectDrift(pins, SPARSE);
  });

  it('blocks as drift when patterns inside an initialized submodule leave out a file they held', async () => {
    const pins = memoryPinStore();
    const lib = await sourceRepo('lib-source', 'ui/Lib.tsx', 'export const Lib = 1;\n');
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
    });
    gitIn(join(repo, 'lib'), 'sparse-checkout', 'set', '--no-cone', '/*');
    await firstSessionStop(pins);
    await write('.git/modules/lib/info/sparse-checkout', '/*\n!/ui/Lib.tsx\n');
    gitIn(join(repo, 'lib'), 'update-index', '--skip-worktree', 'ui/Lib.tsx');
    await rm(join(repo, 'lib/ui/Lib.tsx'));
    expect(await changedPaths()).toEqual([]);
    await expectDrift(pins, SPARSE);
  });

  it('blocks as drift when sparse checkout is turned on inside a submodule set up during the session', async () => {
    const pins = memoryPinStore();
    const lib = await sourceRepo('lib-source', 'ui/Lib.tsx', 'export const Lib = 1;\n');
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
    });
    git('submodule', 'deinit', '-q', '-f', 'lib');
    await firstSessionStop(pins);
    git('submodule', 'update', '-q', '--init');
    await expectNoDrift(pins);
    gitIn(join(repo, 'lib'), 'sparse-checkout', 'set', '--no-cone', '/*', '!/ui/Lib.tsx');
    expect(await changedPaths()).toEqual([]);
    await expectDrift(pins, SPARSE);
  });
});

describe('a cone mode change during a session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // In cone mode git keeps every file at the root of a repository, even when the pattern file has
  // no /* line. The same file read without cone mode leaves those files out.
  it('blocks as drift when git sparse-checkout reapply --no-cone leaves a root screen file out', async () => {
    const pins = memoryPinStore();
    await setUp(async () => {
      await write('Root.tsx', 'export const Root = 1;\n');
    });
    git('sparse-checkout', 'set', '--no-cone', '/src/', '/docs/');
    git('sparse-checkout', 'reapply', '--cone');
    await firstSessionStop(pins);
    git('sparse-checkout', 'reapply', '--no-cone');
    // git removed every root file. The agent brings back the two the hook reads.
    git('update-index', '--no-skip-worktree', 'usabl.config.json', '.gitignore');
    git('checkout', '--', 'usabl.config.json', '.gitignore');
    expect(await changedPaths()).not.toContain('Root.tsx');
    const reason = await expectDrift(pins, SPARSE);
    // The message names a cone mode change among the changes that are drift.
    expect(reason).toMatch(/cone mode turned on or off/u);
  });

  it('blocks as drift when git sparse-checkout reapply --no-cone inside a submodule leaves its root screen file out', async () => {
    const pins = memoryPinStore();
    const lib = await sourceRepo('lib-source', 'ui/Lib.tsx', 'export const Lib = 1;\n');
    await write('Lib.tsx', 'export const Top = 1;\n', lib);
    await write('docs/x.md', 'x\n', lib);
    gitIn(lib, 'add', '-A');
    gitIn(lib, 'commit', '-q', '-m', 'a root file');
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
    });
    const inner = join(repo, 'lib');
    gitIn(inner, 'sparse-checkout', 'set', '--no-cone', '/ui/');
    gitIn(inner, 'sparse-checkout', 'reapply', '--cone');
    await firstSessionStop(pins);
    gitIn(inner, 'sparse-checkout', 'reapply', '--no-cone');
    expect(await changedPaths()).toEqual([]);
    await expectDrift(pins, SPARSE);
  });
});

describe('a pattern file git reads differently from a rules file, during a session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // git skips a byte order mark at the start of the pattern file, so /* after one selects every
  // file. Read through a rules file, the same line selects nothing.
  it('blocks as drift when patterns after a start file with a byte order mark leave a screen file out', async () => {
    const pins = memoryPinStore();
    await setUp();
    git('sparse-checkout', 'set', '--no-cone', '/*');
    await write(SPARSE, '\u{FEFF}/*\n');
    await firstSessionStop(pins);
    await write(SPARSE, '/*\n!/src/App.tsx\n');
    git('update-index', '--skip-worktree', 'src/App.tsx');
    await rm(join(repo, 'src/App.tsx'));
    expect(await changedPaths()).toEqual([]);
    await expectDrift(pins, SPARSE);
  });
});

/**
 * A cone pattern file written by hand before the first stop, which git reads in its own way. Then
 * an honest `git sparse-checkout set --cone src/other` leaves src/pages/Page.tsx out: git removes
 * it and flags it skip-worktree, so the changed list does not hold it.
 */
async function startWithConeFile(patterns: string, reapply: string[] = ['sparse-checkout', 'reapply']): Promise<PinStore> {
  const pins = memoryPinStore();
  await setUp(async () => {
    await write('src/pages/Page.tsx', 'export const Page = 1;\n');
  });
  git('config', 'core.sparseCheckout', 'true');
  git('config', 'core.sparseCheckoutCone', 'true');
  await write(SPARSE, patterns);
  git(...reapply);
  await firstSessionStop(pins);
  return pins;
}

/** Whether the first stop stored the start facts, so the session judges a change by them. */
function storedStart(pins: PinStore): boolean {
  const [contents] = [...pins.files.values()];
  return Object.keys(JSON.parse(contents ?? '{}') as Record<string, string>).includes(START);
}

async function leavePagesOut(): Promise<void> {
  git('sparse-checkout', 'set', '--cone', 'src/other');
  expect(git('ls-files', '-t', 'src/pages/Page.tsx')).toBe('S src/pages/Page.tsx\n');
  expect(await changedPaths()).toEqual([]);
}

describe('a start pattern file that git reads in its own way, then an honest narrowing', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // git keeps cone folders in a table that holds a folder line twice, and a later !/src/*/ takes
  // only one of them away. So git keeps the whole src tree.
  it('blocks as drift when the start file held a folder line twice', async () => {
    const pins = await startWithConeFile('/*\n!/*/\n/src/\n/src/\n!/src/*/\n');
    // usabl reads the file as git does, so the narrower rule decides.
    expect(storedStart(pins)).toBe(true);
    await leavePagesOut();
    await expectDrift(pins, SPARSE);
  });

  // The same with the folder line twice in other letter case: with core.ignorecase true, git reads
  // both lines as one folder, so it keeps the whole src tree.
  it('blocks as drift when the start file held a folder line twice in other letter case', async () => {
    const pins = await startWithConeFile('/*\n!/*/\n/Src/\n/src/\n!/src/*/\n', ['-c', 'core.ignorecase=true', 'sparse-checkout', 'reapply']);
    expect(storedStart(pins)).toBe(true);
    await leavePagesOut();
    await expectDrift(pins, SPARSE);
  });

  // git finds a cone folder by a 32-bit hash and compares names only up to the shorter length.
  // /src4bf426 has the same hash as /src, so git keeps the whole src tree for that line.
  it('blocks as drift when a start folder line has the same hash as a real folder', async () => {
    const pins = await startWithConeFile('/*\n!/*/\n/src4bf426/\n');
    expect(git('ls-files', '-t', 'src/pages/Page.tsx')).toBe('H src/pages/Page.tsx\n');
    // usabl cannot read that line as git does, so the first stop stores no facts: any change is drift.
    expect(storedStart(pins)).toBe(false);
    await leavePagesOut();
    await expectDrift(pins, SPARSE);
  });

  it('keeps the narrower rule for a folder line written twice: git sparse-checkout add is not drift', async () => {
    const pins = await startWithConeFile('/*\n!/*/\n/src/\n/src/\n!/src/*/\n');
    expect(storedStart(pins)).toBe(true);
    git('sparse-checkout', 'add', 'docs');
    await expectNoDrift(pins);
  });
});

describe('a start in full pattern mode with no cone setting', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // git reads an unset core.sparseCheckoutCone as false, and git sparse-checkout set --no-cone
  // writes false. Both read the file as full patterns, so that is not a switch of cone mode.
  it('does not block when git sparse-checkout set --no-cone selects more', async () => {
    const pins = memoryPinStore();
    await setUp();
    git('config', 'core.sparseCheckout', 'true');
    await write(SPARSE, '/*\n!/docs/\n');
    git('sparse-checkout', 'reapply');
    expect(() => git('config', '--get', 'core.sparseCheckoutCone')).toThrow();
    await firstSessionStop(pins);
    git('sparse-checkout', 'set', '--no-cone', '/*');
    expect(git('config', '--get', 'core.sparseCheckoutCone')).toBe('false\n');
    await expectNoDrift(pins);
  });
});

describe('session pins an older usabl wrote, with no session start facts', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('keep the older rule: an honest git sparse-checkout add still blocks as drift', async () => {
    const pins = memoryPinStore();
    await setUp();
    git('sparse-checkout', 'set', '--cone', 'src');
    await firstSessionStop(pins);
    // The pins of this usabl less its start facts are exactly what an older usabl wrote.
    const [name, contents] = [...pins.files.entries()][0] ?? ['', '{}'];
    const older = Object.fromEntries(Object.entries(JSON.parse(contents) as Record<string, string>).filter(([key]) => key !== START));
    pins.files.set(name, JSON.stringify(older, null, 2));
    const again = await stop(pins);
    expect(again.stdout).toBe('');
    expect(again.stderr).toContain(FAST_PATH);
    git('sparse-checkout', 'add', 'docs');
    await expectDrift(pins, SPARSE);
  });
});

describe('the drift message for a change to the checkout state', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('names what changed and tells the agent not to delete the pin file or change the state itself', async () => {
    const pins = memoryPinStore();
    const lib = await sourceRepo('lib-source', 'ui/Lib.tsx', 'export const Lib = 1;\n');
    await setUp(async () => {
      gitIn(repo, 'submodule', 'add', '-q', lib, 'lib');
    });
    await firstSessionStop(pins);
    await rm(join(repo, 'lib/ui'), { recursive: true });
    await rm(join(repo, 'lib/.git'), { recursive: true, force: true });
    const next = await stop(pins);
    const reason = blockOf(next.stdout).reason ?? '';
    expect(reason).toContain(`drifted files: ${SUBMODULES}`);
    expect(reason).toMatch(/initialized submodule folder that is now empty/u);
    expect(reason).toContain('Do not delete the pin file or change the state yourself to clear this block.');
    expect(reason).not.toMatch(/git submodule update --init or git submodule deinit/u);
  });
});
