/**
 * The judge's head checkout, run the way the generated workflow runs it. The test reads the step
 * "Checkout pull request head as data" from the workflow `usabl install --ci` writes, does what
 * actions/checkout does with its inputs (fetch, check out the head, and set up submodules when
 * the step asks), then runs `usabl check --ci --trusted-ref <base>` in that clone, as the judge
 * does.
 *
 * actions/checkout passes the step's fetch-depth to `git submodule update` as --depth when it is
 * above 0. The step sets fetch-depth 0, so each submodule is cloned with full history and holds
 * the commit the base records too. A shallow submodule clone lacks that commit, so a bump there
 * stays a coverage gap.
 *
 * Real git in a temporary folder, real submodules over the file protocol, the real CLI, and the
 * fake browser the Stop hook tests use: buildDeps is replaced so no browser starts, and the check
 * runner records what it scanned.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs } from '../../src/install/index.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';
import { fakeGit } from './fake-git.js';

const state = vi.hoisted(() => ({ affected: [] as string[], scanned: [] as string[] }));

vi.mock('../../src/run.js', async (importOriginal) => {
  const engine = await importOriginal<typeof import('../../src/run.js')>();
  const { recordAffected } = await import('../support/record-affected.js');
  return { ...engine, run: recordAffected(engine.run, state.affected) };
});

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
const { installCi } = await import('../../src/install/history-ci.js');
const { gateWorkflowFor, REQUIRED_GATE_SCRIPT, USABL_GATE_WORKFLOW_PATH } = await import('../../src/install/ci.js');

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

const APP = 'export const App = () => <label htmlFor="n">Name</label>;\n';
const JUDGE_CHECKOUT = 'Checkout pull request head as data';
const BUILD_CHECKOUT = 'Checkout pull request head';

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
async function sourceRepo(name: string, files: Record<string, string>, before: (path: string) => void = () => {}): Promise<string> {
  const path = join(home, name);
  await mkdir(path);
  gitIn(path, 'init', '-q', '-b', 'main');
  for (const [file, text] of Object.entries(files)) await write(file, text, path);
  before(path);
  gitIn(path, 'add', '-A');
  gitIn(path, 'commit', '-q', '-m', name);
  return path;
}

/** The library repository: one screen file, ui/Lib.tsx, which the lib screen maps to as lib/ui/Lib.tsx. */
function libSource(before: (path: string) => void = () => {}): Promise<string> {
  return sourceRepo('lib-source', { 'ui/Lib.tsx': 'export const Lib = 1;\n', 'README.md': 'lib\n' }, before);
}

/** Commits a change to `file` in the source repository at `source`. */
async function changeSource(source: string, file: string): Promise<void> {
  await write(file, 'export const Changed = 2;\n', source);
  gitIn(source, 'commit', '-q', '-am', `change ${file}`);
}

/**
 * main holds what `before` adds, then a feature branch changes src/Other.tsx in one commit. The
 * base is main's commit, as the pull request event names it.
 */
async function setUp(before: () => Promise<void> = async () => {}): Promise<string> {
  git('init', '-q', '-b', 'main');
  await write('.gitignore', '.usabl/\n');
  await write('usabl.config.json', JSON.stringify(config, null, 2) + '\n');
  await write('src/App.tsx', APP);
  await write('src/Other.tsx', 'export const Other = 1;\n');
  await before();
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('switch', '-q', '-c', 'feature');
  await write('src/Other.tsx', 'export const Other = 2;\n');
  git('commit', '-q', '-am', 'change the other screen');
  return git('rev-parse', 'main').trim();
}

function memoryFs(files: Record<string, string>): InstallFs & { store: Record<string, string> } {
  const store = { ...files };
  return {
    readFile: async (path) => store[path] ?? null,
    glob: async (patterns) => Object.keys(store).filter((f) => patterns.some((p) => matchGlob(p, f))),
    writeFile: async (path, contents) => {
      store[path] = contents;
    },
    store,
  };
}

/** The gate `usabl install --ci` writes for this repository, given the files at its root. */
async function generatedGate(): Promise<string> {
  const files: Record<string, string> = { 'usabl.config.json': JSON.stringify(config) };
  const gitmodules = git('show', 'HEAD:.gitmodules');
  if (gitmodules !== '') files['.gitmodules'] = gitmodules;
  const fs = memoryFs(files);
  await installCi(fs, { kind: 'placeholder', reason: 'this test has no build record' }, fakeGit('main'));
  return fs.store[USABL_GATE_WORKFLOW_PATH] ?? '';
}

/** The with: block of the judge's head checkout in a gate workflow. */
function judgeCheckout(workflow: string): Record<string, unknown> {
  return checkoutStep(workflow, 'usabl-scan', JUDGE_CHECKOUT);
}

/** The with: block of the build-app checkout, whose tree is built and served to the judge. */
function buildCheckout(workflow: string): Record<string, unknown> {
  return checkoutStep(workflow, 'build-app', BUILD_CHECKOUT);
}

function checkoutStep(workflow: string, job: string, name: string): Record<string, unknown> {
  const parsed = load(workflow) as { jobs: Record<string, { steps: Array<{ name?: string; with?: Record<string, unknown> }> }> };
  const step = parsed.jobs[job]?.steps.find((candidate) => candidate.name === name);
  if (step?.with === undefined) throw new Error(`no "${name}" step in ${job}`);
  return step.with;
}

/** The build-app checkout of the head, made the way actions/checkout makes it, into a new folder. */
function buildTree(workflow: string): string {
  const into = join(home, 'build');
  checkoutAsActionsDoes(buildCheckout(workflow), `file://${repo}`, git('rev-parse', 'HEAD').trim(), into);
  return into;
}

/** What usabl-required decides when build-app failed and so the judge and the comment were skipped. */
function requiredGateAfterFailedBuild(): number {
  const run = spawnSync(process.execPath, ['-e', REQUIRED_GATE_SCRIPT], {
    env: {
      EVENT_NAME: 'pull_request',
      ENGINE_RESULT: 'success',
      BUILD_RESULT: 'failure',
      SCAN_RESULT: 'skipped',
      COMMENT_RESULT: 'skipped',
      POLICY_RESULT: 'success',
      ACCESSIBILITY_VERDICT: '',
    },
    encoding: 'utf8',
  });
  return run.status ?? -1;
}

/**
 * What actions/checkout does with these inputs for a commit ref: fetch every branch and tag with
 * full history when fetch-depth is 0 (or the commit alone at that depth otherwise), check the
 * commit out, then, when submodules is true or recursive, sync and set up the submodules with the
 * same depth.
 */
function checkoutAsActionsDoes(inputs: Record<string, unknown>, url: string, sha: string, into: string): void {
  const depth = Number(inputs['fetch-depth'] ?? 1);
  const submodules = inputs['submodules'];
  gitIn(home, 'init', '-q', into);
  gitIn(into, 'remote', 'add', 'origin', url);
  if (depth > 0) {
    gitIn(into, 'fetch', '-q', '--no-tags', '--prune', '--no-recurse-submodules', `--depth=${depth}`, 'origin', sha);
  } else {
    gitIn(into, 'fetch', '-q', '--prune', '--no-recurse-submodules', 'origin', '+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*');
  }
  gitIn(into, 'checkout', '-q', '--force', sha);
  if (submodules === true || submodules === 'recursive') {
    const recursive = submodules === 'recursive' ? ['--recursive'] : [];
    gitIn(into, 'submodule', 'sync', ...recursive);
    gitIn(into, 'submodule', 'update', '-q', '--init', '--force', ...(depth > 0 ? [`--depth=${depth}`] : []), ...recursive);
  }
}

/** Run the judge in the clone and record both the file mappings and the actual scans. */
async function judge(workflow: string, base: string): Promise<{ code: number; affected: string[]; scanned: string[] }> {
  const ci = join(home, 'ci');
  checkoutAsActionsDoes(judgeCheckout(workflow), `file://${repo}`, git('rev-parse', 'HEAD').trim(), ci);
  process.chdir(ci);
  state.scanned = [];
  state.affected.length = 0;
  const code = await main(['check', '--ci', '--trusted-ref', base]);
  return { code, affected: [...state.affected].sort(), scanned: [...state.scanned].sort() };
}

const allScreens = ['home', 'lib', 'nested', 'other'];

/** A pull request that bumps lib to a commit that edits its screen file. */
async function bumpLibScreen(gitmodulesShallow = false): Promise<string> {
  const lib = await libSource();
  const base = await setUp(async () => {
    git('submodule', 'add', '-q', `file://${lib}`, 'lib');
    if (gitmodulesShallow) git('config', '-f', '.gitmodules', 'submodule.lib.shallow', 'true');
  });
  await changeSource(lib, 'ui/Lib.tsx');
  gitIn(join(repo, 'lib'), 'pull', '-q', 'origin', 'main');
  git('add', 'lib');
  git('commit', '-q', '-m', 'bump the library');
  return base;
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-ci-submodules-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-ci-submodules-')));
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

describe('the judge checkout the generated gate writes, in a repository with submodules', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('plans the screen a bump of a submodule a glob reaches changes, and passes', async () => {
    const base = await bumpLibScreen();
    expect(await judge(await generatedGate(), base)).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('plans the screen of a nested submodule a bump moves, and passes', async () => {
    const inner = await sourceRepo('inner-source', { 'ui/Inner.tsx': 'export const Inner = 1;\n' });
    const lib = await libSource((path) => {
      gitIn(path, 'submodule', 'add', '-q', `file://${inner}`, 'inner');
    });
    const base = await setUp(async () => {
      git('submodule', 'add', '-q', `file://${lib}`, 'lib');
      git('submodule', 'update', '-q', '--init', '--recursive');
    });
    await changeSource(inner, 'ui/Inner.tsx');
    gitIn(join(lib, 'inner'), 'pull', '-q', 'origin', 'main');
    gitIn(lib, 'add', 'inner');
    gitIn(lib, 'commit', '-q', '-m', 'bump the inner library');
    gitIn(join(repo, 'lib'), 'pull', '-q', 'origin', 'main');
    git('add', 'lib');
    git('commit', '-q', '-m', 'bump the library');
    expect(await judge(await generatedGate(), base)).toEqual({ code: 0, affected: ['nested', 'other'], scanned: allScreens });
  });

  it('plans the screen of a submodule a pull request adds, and passes', async () => {
    const base = await setUp();
    const lib = await libSource();
    git('submodule', 'add', '-q', `file://${lib}`, 'lib');
    git('commit', '-q', '-m', 'add the library');
    expect(await judge(await generatedGate(), base)).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('keeps fetch-depth 0, the full history a submodule clone needs for the base commit', async () => {
    await bumpLibScreen();
    expect(judgeCheckout(await generatedGate())).toMatchObject({ 'fetch-depth': 0, submodules: 'recursive' });
  });

  it('stays a coverage gap when the submodule clone is shallow and lacks the base commit', async () => {
    // .gitmodules asks for a shallow clone, which git honors even under fetch-depth 0. The clone
    // then holds the head's commit and not the base's, so usabl cannot say what the bump changed.
    // It checks the files of the commit it can read and keeps the folder a gap: NOT COVERED.
    const base = await bumpLibScreen(true);
    expect(await judge(await generatedGate(), base)).toEqual({ code: 3, affected: ['lib', 'other'], scanned: allScreens });
    expect(gitIn(join(home, 'ci', 'lib'), 'rev-parse', '--is-shallow-repository').trim()).toBe('true');
  });

  it('builds from a checkout that holds the submodule file the judge plans', async () => {
    const base = await bumpLibScreen();
    const workflow = await generatedGate();
    expect(await readFile(join(buildTree(workflow), 'lib/ui/Lib.tsx'), 'utf8')).toBe('export const Changed = 2;\n');
    expect(await judge(workflow, base)).toEqual({ code: 0, affected: ['lib', 'other'], scanned: allScreens });
  });

  it('builds from a checkout that holds a nested submodule file', async () => {
    const inner = await sourceRepo('inner-source', { 'ui/Inner.tsx': 'export const Inner = 1;\n' });
    const lib = await libSource((path) => {
      gitIn(path, 'submodule', 'add', '-q', `file://${inner}`, 'inner');
    });
    await setUp(async () => {
      git('submodule', 'add', '-q', `file://${lib}`, 'lib');
      git('submodule', 'update', '-q', '--init', '--recursive');
    });
    expect(await readFile(join(buildTree(await generatedGate()), 'lib/inner/ui/Inner.tsx'), 'utf8')).toBe('export const Inner = 1;\n');
  });

  it('fails the build checkout for a submodule it cannot fetch, so the gate stays red', async () => {
    await bumpLibScreen();
    // A private repository without a token reads to git like one that is not there.
    git('config', '-f', '.gitmodules', 'submodule.lib.url', `file://${join(home, 'no-such-repository')}`);
    git('commit', '-q', '-am', 'point the library at a repository CI cannot read');
    const workflow = await generatedGate();
    expect(() => buildTree(workflow)).toThrow();
    expect(requiredGateAfterFailedBuild()).toBe(1);
  });

  it('is a coverage gap in a judge checkout without the submodule setting, as before', async () => {
    const base = await bumpLibScreen();
    expect(await judge(gateWorkflowFor('main'), base)).toEqual({ code: 3, affected: ['other'], scanned: allScreens });
  });
});
