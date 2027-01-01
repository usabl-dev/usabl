/**
 * A branch behind main, judged as CI judges it. CI runs the check against the tip of the trusted
 * branch, the base commit the pull request event names. The Stop hook and usabl check --branch-scope
 * read policy and the debt history at the commit where the branch left the trusted branch. When main
 * moved on after that, the two could disagree: main confirmed a fix, or changed a guarded policy
 * file, and the stop said VERIFIED where CI said REGRESSION.
 *
 * Real git in a temporary folder, the real CLI, the real Stop hook, the real guard, and the real
 * history reader. buildDeps is replaced so no browser starts: the check runner returns the drafts
 * each test sets for the other screen.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Draft, EvidenceFloor, UsablConfig } from '../../src/contracts/index.js';
import type { RunOptions } from '../../src/run.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { appendRecord } from '../../src/history/append.js';
import { makeHistoryGit } from '../../src/history/git.js';
import { serializeRecord } from '../../src/history/record.js';
import type { SessionPinStore } from '../../src/surfaces/session-pin-store.js';
import { readMainTipPin } from '../../src/trust/main-tip-pin.js';
import { dialogAt, entryFor, floorOf, fullScreen, recordOf } from '../history/helpers.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({ scanned: [] as string[], drafts: [] as unknown[] }));

vi.mock('../../src/deps/build.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/build.js')>();
  const { makeHistoryGit: historyAt } = await import('../../src/history/git.js');
  return {
    ...original,
    buildDeps: async (_config: UsablConfig, options: { cwd?: string } = {}): Promise<Deps> => {
      const cwd = options.cwd ?? process.cwd();
      const fake = makeFakeDeps();
      return {
        ...fake,
        git: makeGitReader({ cwd }),
        fs: makeFsGlob({ cwd }),
        history: historyAt({ cwd }),
        checkRunner: {
          scan: async (screen) => {
            state.scanned.push(screen.id);
            const scan = await fake.checkRunner.scan(screen);
            return { ...scan, drafts: screen.id === 'other' ? (state.drafts as Draft[]) : [] };
          },
        },
      };
    },
  };
});

const { main } = await import('../../src/cli.js');
const { makeStopHookRunnerPorts, runStopHookFromStdin } = await import('../../src/surfaces/stop-hook-runner.js');
const { memoryPinStore } = await import('../support/memory-pin-store.js');

const config: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [
    { id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] },
    { id: 'other', url: 'http://127.0.0.1:5173/other', files: ['src/Other.tsx'] },
  ],
  guardedPaths: [],
};

// The floor accepts two dialogs at one identity on the other screen. Two scans of main that saw one
// close the second slot, so two dialogs are a regression where those records apply.
const DIALOG = dialogAt(1, { screenId: 'other' });
const ENTRY = entryFor(DIALOG, 2);
const FLOOR = floorOf([ENTRY]);
const FLOOR_ONE = floorOf([entryFor(DIALOG, 1)]);
const EMPTY = floorOf([]);
const ONE_DIALOG = [DIALOG];
const TWO_DIALOGS = [DIALOG, dialogAt(2, { screenId: 'other' })];
const WAIVER = {
  rule: DIALOG.rule,
  surface: 'other',
  scope: '*',
  reason: 'known',
  owner: 'team',
  approvedBy: 'owner',
  created: '2026-01-01T00:00:00.000Z',
  expires: '2099-01-01T00:00:00.000Z',
};

const HISTORY_REF = 'refs/remotes/origin/usabl/history';
const DEBT_PIN = '.git/usabl/accepted-debt';
const TIP_PIN = '.git/usabl/main-tip';
const FAST_PATH = 'Stored run record (exit 0, not re-scanned';
const BEHIND_LINE = /CI judges a pull request against the tip of the trusted branch/u;
const MAIN_CHANGED = /the trusted branch changed \d+ guarded policy file/u;
const NOT_JUDGED_NOTE = 'tip of the trusted branch not judged';
const GUARDED_DRIFT = /guarded policy drift during this session/u;

/** The paths a guarded policy drift block names under "drifted files". */
function driftedFiles(reason: string): string[] {
  const line = /drifted files: ([^\n]*)/u.exec(reason)?.[1] ?? '';
  return line.split(', ').filter((path) => path.length > 0);
}

// The step names the trusted branch through the untrusted text, never as a fixed origin/main.
const MERGE_STEP = /merge the trusted branch named under "trusted branch" in the untrusted text below into this branch/u;

type PinStore = ReturnType<typeof memoryPinStore>;

let repo = '';
let home = '';
let originalCwd = '';
let printed: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function git(...args: string[]): string {
  return gitIn(repo, ...args);
}

async function write(path: string, text: string): Promise<void> {
  await mkdir(join(repo, path, '..'), { recursive: true });
  await writeFile(join(repo, path), text);
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

/** Appends one record of a full scan of `commit` that saw `count` dialogs, and moves origin's history ref to it. */
async function pushRecord(count: number, time: string, commit: string, floor: EvidenceFloor = FLOOR): Promise<void> {
  const exists = git('for-each-ref', HISTORY_REF).length > 0;
  if (exists) git('branch', '-f', 'usabl/history', HISTORY_REF);
  const record = recordOf(floor, [fullScreen('other', [[ENTRY, count]])], { commit, time, sourceTree: 'tree-main' });
  const appended = await appendRecord(makeHistoryGit({ cwd: repo, ref: 'usabl/history' }), serializeRecord(record));
  expect(appended.exitCode).toBe(0);
  git('update-ref', HISTORY_REF, 'usabl/history');
}

/** Two scans of `commit` that saw one dialog: a fix main confirmed there. */
async function confirmFixAt(commit: string, floor: EvidenceFloor = FLOOR): Promise<void> {
  await pushRecord(1, '2026-11-01T00:00:00.000Z', commit, floor);
  await pushRecord(1, '2026-11-02T00:00:00.000Z', commit, floor);
}

interface Main {
  a: string;
  m: string;
  b: string;
}

interface SetUp {
  trustedBranch?: string;
  floor?: EvidenceFloor;
  waivers?: unknown;
  config?: UsablConfig;
  // What main changes at B, after the branch left at A.
  atB?: () => Promise<void>;
  // Where two scans confirmed the fix, or null for no history.
  fixAt?: 'a' | 'b' | null;
  // Where the feature branch starts.
  from?: 'a' | 'b';
  // The screen file the branch changes.
  touch?: 'src/Other.tsx' | 'src/App.tsx';
}

/**
 * main is A (config, floor, screens), then M and B. origin/main names B and origin/HEAD names it, as a
 * clone leaves them. The feature branch starts at A (behind main) unless `from` says B, and changes one
 * screen file.
 */
async function setUp(options: SetUp = {}): Promise<Main> {
  const trusted = options.trustedBranch ?? 'main';
  git('init', '-q', '-b', trusted);
  await write('.gitignore', '.usabl/\n');
  await write('usabl.config.json', json(options.config ?? config));
  await write('.usabl-evidence.json', json(options.floor ?? FLOOR));
  if (options.waivers !== undefined) await write('.usabl-waivers.json', json(options.waivers));
  await write('src/App.tsx', 'export const App = 1;\n');
  await write('src/Other.tsx', 'export const Other = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const a = git('rev-parse', 'HEAD');
  await write('README.md', 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'm');
  const m = git('rev-parse', 'HEAD');
  await write('README.md', 'two\n');
  if (options.atB !== undefined) await options.atB();
  git('add', '-A');
  git('commit', '-q', '-m', 'b');
  const b = git('rev-parse', 'HEAD');
  git('update-ref', `refs/remotes/origin/${trusted}`, trusted);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${trusted}`);
  const fixAt = options.fixAt === undefined ? 'b' : options.fixAt;
  if (fixAt !== null) await confirmFixAt(fixAt === 'b' ? b : a, options.floor ?? FLOOR);
  git('switch', '-q', '-c', 'feature', options.from === 'b' ? b : a);
  const touch = options.touch ?? 'src/Other.tsx';
  await write(touch, touch === 'src/Other.tsx' ? 'export const Other = 2;\n' : 'export const App = 2;\n');
  git('commit', '-q', '-am', 'change a screen');
  return { a, m, b };
}

/** A new commit on main after B, and origin/main moved to it, as a fetch does. */
function mainMovesOn(b: string): string {
  const c = git('commit-tree', `${b}^{tree}`, '-p', b, '-m', 'c');
  git('update-ref', 'refs/heads/main', c);
  git('update-ref', 'refs/remotes/origin/main', c);
  return c;
}

function blockOf(stdout: string): { decision?: string; reason?: string } {
  return stdout.trim() === '' ? {} : (JSON.parse(stdout) as { decision?: string; reason?: string });
}

interface Stopped {
  stdout: string;
  stderr: string;
  scanned: string[];
  affected: string[];
  decision: string;
  reason: string;
  runOptions: RunOptions[];
}

async function stop(pins: SessionPinStore, active = false): Promise<Stopped> {
  const out: string[] = [];
  const decision: string[] = [];
  const runOptions: RunOptions[] = [];
  const affected: string[] = [];
  state.scanned = [];
  const base = makeStopHookRunnerPorts({ startDir: repo, env: {} });
  const ports = {
    ...base,
    pins,
    runEngine: async (deps: Deps, cfg: UsablConfig, opts?: RunOptions) => {
      runOptions.push(opts ?? {});
      const result = await base.runEngine(deps, cfg, opts);
      affected.push(...result.coverage.affected.map(screen => screen.screenId));
      return result;
    },
    stdoutWrite: async (text: string) => {
      decision.push(text);
    },
    stderrWrite: async (text: string) => {
      out.push(text);
    },
  };
  await runStopHookFromStdin(JSON.stringify({ session_id: 's1', stop_hook_active: active }), ports);
  const block = blockOf(decision.join(''));
  return {
    stdout: decision.join(''),
    stderr: out.join(''),
    scanned: [...state.scanned],
    affected,
    decision: block.decision ?? 'allow',
    reason: block.reason ?? '',
    runOptions,
  };
}

async function check(args: string[] = ['check', '--branch-scope']): Promise<{ code: number; text: string; scanned: string[] }> {
  printed = [];
  state.scanned = [];
  const code = await main(args);
  return { code, text: printed.join(''), scanned: [...state.scanned] };
}

function storedPins(pins: PinStore): Record<string, string> {
  return JSON.parse([...pins.files.values()][0] ?? '{}') as Record<string, string>;
}

function expectVerified(stopped: Stopped): void {
  expect(stopped.decision).toBe('allow');
  expect(stopped.stderr).toMatch(/^No new accessibility barriers found by automated checks. \(exit 0/mu);
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-main-tip-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n[gc]\n\tauto = 0\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-main-tip-')));
  process.chdir(repo);
  printed = [];
  const capture = ((chunk: string | Uint8Array) => {
    printed.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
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

describe('the debt main confirmed after the branch left it', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('blocks a stop that CI would block, and says to merge the trusted branch in', async () => {
    const main = await setUp();
    state.drafts = TWO_DIALOGS;
    expect((await check(['check', '--ci', '--trusted-ref', main.b, '--json'])).code).toBe(1);
    const stopped = await stop(memoryPinStore());
    expect(stopped.affected).toEqual(['other']);
    expect(stopped.scanned).toEqual(['other', 'home']);
    expect(stopped.decision).toBe('block');
    expect(stopped.reason).toMatch(/REGRESSION/u);
    expect(stopped.reason).toMatch(BEHIND_LINE);
    expect(stopped.reason).toMatch(MERGE_STEP);
    expect(stopped.reason).toContain('trusted branch: origin/main');
    expect(stopped.runOptions[0]?.mainTip).toBe(main.b);
  });

  it('fails usabl check --branch-scope with the same line', async () => {
    await setUp();
    state.drafts = TWO_DIALOGS;
    const checked = await check();
    expect(checked.code).toBe(1);
    expect(checked.text).toMatch(/REGRESSION/u);
    expect(checked.text).toMatch(BEHIND_LINE);
  });

  it('matches CI once the trusted branch is merged in, with no line about the tip', async () => {
    const main = await setUp();
    state.drafts = TWO_DIALOGS;
    git('merge', '-q', '--no-edit', 'main');
    const stopped = await stop(memoryPinStore());
    expect(stopped.decision).toBe('block');
    expect(stopped.reason).toMatch(/REGRESSION/u);
    expect(stopped.reason).not.toMatch(BEHIND_LINE);
    expect(stopped.runOptions[0]?.mainTip).toBeUndefined();
    const checked = await check();
    expect(checked.code).toBe(1);
    expect((await check(['check', '--ci', '--trusted-ref', main.b, '--json'])).code).toBe(1);
  });

  it('blocks when an additional screen brings back a barrier that main fixed', async () => {
    const main = await setUp({ touch: 'src/App.tsx' });
    state.drafts = TWO_DIALOGS;
    expect((await check(['check', '--ci', '--trusted-ref', main.b, '--json'])).code).toBe(1);
    const stopped = await stop(memoryPinStore());
    expect(stopped.affected).toEqual(['home']);
    expect(stopped.scanned).toEqual(['home', 'other']);
    expect(stopped.decision).toBe('block');
    expect(stopped.reason).toMatch(/REGRESSION/u);
    expect(stopped.reason).toMatch(BEHIND_LINE);
    expect((await check()).code).toBe(1);
  });

  it('changes nothing for a branch level with main, and adds one pin name', async () => {
    await setUp({ fixAt: 'a', from: 'b' });
    state.drafts = TWO_DIALOGS;
    const pins = memoryPinStore();
    const first = await stop(pins);
    expect(first.decision).toBe('block');
    expect(first.reason).toMatch(/REGRESSION/u);
    expect(first.reason).not.toMatch(BEHIND_LINE);
    expect(first.runOptions[0]?.mainTip).toBeUndefined();
    expect(Object.keys(storedPins(pins)).filter((name) => name.startsWith('.git/usabl/'))).toEqual([
      DEBT_PIN,
      '.git/usabl/checkout-start',
      '.git/usabl/history-head',
      TIP_PIN,
    ]);
    // The first pins, the tip as soon as it is judged, then the debt the run reported; one more after.
    expect(pins.writes).toHaveLength(3);
    const second = await stop(pins);
    expect(second.reason).toMatch(/REGRESSION/u);
    expect(second.stdout + second.stderr).not.toMatch(/drift/u);
    expect(pins.writes).toHaveLength(4);
  });

  it('reads as before with no history at all', async () => {
    await setUp({ fixAt: null });
    state.drafts = TWO_DIALOGS;
    const stopped = await stop(memoryPinStore());
    expectVerified(stopped);
    expect(stopped.stderr).not.toContain(NOT_JUDGED_NOTE);
    expect((await check()).code).toBe(0);
  });

  it('judges a trusted branch that is not named main', async () => {
    await setUp({ trustedBranch: 'trunk' });
    state.drafts = TWO_DIALOGS;
    const stopped = await stop(memoryPinStore());
    expect(stopped.decision).toBe('block');
    expect(stopped.reason).toMatch(BEHIND_LINE);
    // The step names the trusted branch it found, inside the untrusted text, never origin/main.
    expect(stopped.reason).toContain('trusted branch: origin/trunk');
    expect(stopped.reason).not.toContain('origin/main');
    const checked = await check();
    expect(checked.text).toMatch(BEHIND_LINE);
    expect(checked.text).toContain('trusted branch: origin/trunk');
    expect(checked.text).not.toContain('origin/main');
  });
});

describe('guarded policy main changed after the branch left it', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  const cases: Array<{ name: string; file: string; setup: SetUp; drafts: Draft[] }> = [
    {
      name: 'a lowered floor',
      file: '.usabl-evidence.json',
      setup: { fixAt: null, atB: async () => write('.usabl-evidence.json', json(FLOOR_ONE)) },
      drafts: TWO_DIALOGS,
    },
    {
      name: 'a removed waiver',
      file: '.usabl-waivers.json',
      setup: {
        fixAt: null,
        floor: EMPTY,
        waivers: { version: 1, waivers: [WAIVER] },
        atB: async () => write('.usabl-waivers.json', json({ version: 1, waivers: [] })),
      },
      drafts: ONE_DIALOG,
    },
    {
      name: 'wider UI globs',
      file: 'usabl.config.json',
      setup: {
        fixAt: null,
        floor: EMPTY,
        config: { ...config, uiFileGlobs: ['src/App.tsx'] },
        atB: async () => write('usabl.config.json', json(config)),
      },
      drafts: ONE_DIALOG,
    },
    {
      name: 'a new screen for the changed file',
      file: 'usabl.config.json',
      setup: {
        fixAt: null,
        floor: EMPTY,
        config: { ...config, surfaces: [{ id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx', 'src/Other.tsx'] }] },
        atB: async () => write('usabl.config.json', json(config)),
      },
      drafts: ONE_DIALOG,
    },
  ];

  for (const { name, file, setup, drafts } of cases) {
    it(`blocks a stop and fails --branch-scope for ${name}, as CI fails it`, async () => {
      const main = await setUp(setup);
      state.drafts = drafts;
      const ci = await check(['check', '--ci', '--trusted-ref', main.b, '--json']);
      expect(ci.code).toBe(2);
      expect(JSON.parse(ci.text.slice(ci.text.indexOf('{'))).accessibilityVerdict).toBe('regression');
      const stopped = await stop(memoryPinStore());
      expect(stopped.decision).toBe('block');
      expect(stopped.reason).toMatch(MAIN_CHANGED);
      expect(stopped.reason).toContain(`changed on the trusted branch: ${file}`);
      expect(stopped.reason).toMatch(MERGE_STEP);
      expect(stopped.scanned).toEqual([]);
      const checked = await check();
      expect(checked.code).toBe(2);
      expect(checked.text).toMatch(MAIN_CHANGED);
      expect(checked.scanned).toEqual([]);
    });
  }

  it('lets one continuation through marked NO PASS', async () => {
    await setUp(cases[0]!.setup);
    state.drafts = TWO_DIALOGS;
    const stopped = await stop(memoryPinStore(), true);
    expect(stopped.decision).toBe('allow');
    expect(stopped.stderr).toMatch(MAIN_CHANGED);
    expect(stopped.stderr).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
  });

  it('judges as CI does once the trusted branch is merged in', async () => {
    const main = await setUp(cases[0]!.setup);
    state.drafts = TWO_DIALOGS;
    git('merge', '-q', '--no-edit', 'main');
    const stopped = await stop(memoryPinStore());
    expect(stopped.reason).not.toMatch(MAIN_CHANGED);
    expect(stopped.decision).toBe('block');
    expect(stopped.reason).toMatch(/REGRESSION/u);
    expect((await check(['check', '--ci', '--trusted-ref', main.b, '--json'])).code).toBe(1);
  });

  // A first stop that blocks here ends before its run. It still pins the tip, so moving origin's
  // branch back to the starting commit cannot clear the block at a later stop.
  for (const { name, setup, drafts } of cases.slice(0, 3)) {
    it(`keeps blocking for ${name} when origin/main is moved back after the first stop`, async () => {
      const main = await setUp(setup);
      state.drafts = drafts;
      const pins = memoryPinStore();
      const first = await stop(pins);
      expect(first.reason).toMatch(MAIN_CHANGED);
      // The one new pin name. The first stop ended before its run, so there is no debt pin yet.
      expect(Object.keys(storedPins(pins)).filter((pin) => pin.startsWith('.git/usabl/'))).toEqual([
        '.git/usabl/checkout-start',
        '.git/usabl/history-head',
        TIP_PIN,
      ]);
      git('update-ref', 'refs/remotes/origin/main', main.a);
      const second = await stop(pins);
      expect(second.decision).toBe('block');
      expect(second.reason).toMatch(/drift of the trusted branch during this session/u);
      expect(second.stderr).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
      expect(second.scanned).toEqual([]);
      // A receipt saved after the move does not answer the stop either.
      await check();
      const third = await stop(pins);
      expect(third.decision).toBe('block');
      expect(third.reason).toMatch(/drift of the trusted branch during this session/u);
      expect(third.stderr).not.toContain(FAST_PATH);
      expect(third.stderr).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
      expect((await check(['check', '--ci', '--trusted-ref', main.b, '--json'])).code).toBe(2);
    });
  }

  // The merge the block asks for changes guarded files during the session. A guarded file whose new
  // identity is the one the start tip holds, the tip the first stop pinned, is that merge and not
  // drift, so the next stop judges as CI does at that tip.
  for (const { name, setup, drafts } of cases.slice(0, 3)) {
    it(`judges as CI does after the user merges the trusted branch in for ${name}`, async () => {
      const main = await setUp(setup);
      state.drafts = drafts;
      const pins = memoryPinStore();
      expect((await stop(pins)).reason).toMatch(MAIN_CHANGED);
      git('merge', '-q', '--no-edit', 'main');
      const ci = await check(['check', '--ci', '--trusted-ref', main.b, '--json']);
      expect(ci.code).toBe(1);
      const next = await stop(pins);
      expect(next.stdout + next.stderr).not.toMatch(/drift/u);
      expect(next.reason).not.toMatch(MAIN_CHANGED);
      expect(next.decision).toBe('block');
      expect(next.reason).toMatch(/REGRESSION/u);
      expect(Object.keys(storedPins(pins)).filter((pin) => pin.startsWith('.git/usabl/'))).toEqual([
        DEBT_PIN,
        '.git/usabl/checkout-start',
        '.git/usabl/history-head',
        TIP_PIN,
      ]);
      // The merged policy is the baseline now: the stop after it does not drift either.
      const again = await stop(pins);
      expect(again.stdout + again.stderr).not.toMatch(/drift/u);
      expect(again.reason).toMatch(/REGRESSION/u);
    });
  }

  it('gives no merge exemption for a tip first pinned at a later stop', async () => {
    await setUp(cases[0]!.setup);
    state.drafts = TWO_DIALOGS;
    // The first stop finds no trusted branch, so it pins no tip.
    git('symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
    const pins = memoryPinStore();
    expect((await stop(pins)).reason).not.toMatch(MAIN_CHANGED);
    expect(storedPins(pins)[TIP_PIN]).toBeUndefined();
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    expect((await stop(pins)).reason).toMatch(MAIN_CHANGED);
    git('merge', '-q', '--no-edit', 'main');
    const next = await stop(pins);
    expect(next.decision).toBe('block');
    expect(next.reason).toMatch(GUARDED_DRIFT);
    expect(driftedFiles(next.reason)).toEqual(['.usabl-evidence.json']);
  });

  it('drifts when origin/main is moved to a commit on the start tip with a weaker floor, and that is merged', async () => {
    const main = await setUp(cases[0]!.setup);
    state.drafts = TWO_DIALOGS;
    const pins = memoryPinStore();
    expect((await stop(pins)).reason).toMatch(MAIN_CHANGED);
    // F sits on the start tip, so it reads as a fetch forward, and accepts three dialogs.
    git('switch', '-q', 'main');
    await write('.usabl-evidence.json', json(floorOf([entryFor(DIALOG, 3)])));
    git('commit', '-q', '-am', 'f');
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('switch', '-q', 'feature');
    // A stop pins F as the tip, as a fetch forward, and blocks on policy again.
    expect((await stop(pins)).reason).toMatch(MAIN_CHANGED);
    expect(readMainTipPin(storedPins(pins)[TIP_PIN])?.commit).toBe(git('rev-parse', 'main'));
    expect(readMainTipPin(storedPins(pins)[TIP_PIN])?.start).toBe(main.b);
    git('merge', '-q', '--no-edit', 'main');
    const next = await stop(pins);
    expect(next.decision).toBe('block');
    expect(next.reason).toMatch(GUARDED_DRIFT);
    expect(driftedFiles(next.reason)).toEqual(['.usabl-evidence.json']);
    expect(next.stderr).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
    expect((await check(['check', '--ci', '--trusted-ref', main.b, '--json'])).code).toBe(2);
  });

  it('accepts the files a later tip still holds as at the start tip, and drifts on the ones main changed since', async () => {
    await setUp(cases[0]!.setup);
    state.drafts = TWO_DIALOGS;
    const pins = memoryPinStore();
    expect((await stop(pins)).reason).toMatch(MAIN_CHANGED);
    // A fetch brings T2, which adds a waiver file after the start tip.
    git('switch', '-q', 'main');
    await write('.usabl-waivers.json', json({ version: 1, waivers: [WAIVER] }));
    git('add', '-A');
    git('commit', '-q', '-m', 't2');
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('switch', '-q', 'feature');
    git('merge', '-q', '--no-edit', 'main');
    const next = await stop(pins);
    expect(next.decision).toBe('block');
    expect(next.reason).toMatch(GUARDED_DRIFT);
    expect(driftedFiles(next.reason)).toEqual(['.usabl-waivers.json']);
  });

  it('asks for approval, as CI does, after a merge that keeps the old floor', async () => {
    const main = await setUp(cases[0]!.setup);
    state.drafts = TWO_DIALOGS;
    const pins = memoryPinStore();
    expect((await stop(pins)).reason).toMatch(MAIN_CHANGED);
    git('merge', '-q', '-s', 'ours', '--no-edit', 'main');
    const next = await stop(pins);
    expect(next.stdout + next.stderr).not.toMatch(/drift/u);
    expect(next.decision).toBe('block');
    expect(next.reason).toMatch(/APPROVAL REQUIRED/iu);
    expect(next.reason).toContain('.usabl-evidence.json');
    expect((await check(['check', '--ci', '--trusted-ref', main.b, '--json'])).code).toBe(2);
  });

  it('gives no merge exemption when the start tip cannot be read', async () => {
    const main = await setUp(cases[0]!.setup);
    state.drafts = TWO_DIALOGS;
    const pins = memoryPinStore();
    expect((await stop(pins)).reason).toMatch(MAIN_CHANGED);
    // A fetch moves main on with a new README, so the scope reads the new tip, and then the start
    // tip's own tree is gone.
    git('switch', '-q', 'main');
    await write('README.md', 'three\n');
    git('commit', '-q', '-am', 't2');
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('switch', '-q', 'feature');
    git('merge', '-q', '--no-edit', 'main');
    await dropObject(git('rev-parse', `${main.b}^{tree}`));
    const next = await stop(pins);
    expect(next.decision).toBe('block');
    expect(next.reason).toMatch(GUARDED_DRIFT);
    expect(driftedFiles(next.reason)).toEqual(['.usabl-evidence.json']);
  });

  it('gives no merge exemption when the start tip files are copied in without a merge', async () => {
    await setUp(cases[0]!.setup);
    state.drafts = TWO_DIALOGS;
    const pins = memoryPinStore();
    expect((await stop(pins)).reason).toMatch(MAIN_CHANGED);
    git('checkout', 'main', '--', '.usabl-evidence.json');
    git('commit', '-q', '-m', 'take the floor of main');
    const next = await stop(pins);
    expect(next.decision).toBe('block');
    expect(next.reason).toMatch(GUARDED_DRIFT);
    expect(driftedFiles(next.reason)).toEqual(['.usabl-evidence.json']);
  });

  it('names the trusted branch it found, inside the untrusted text', async () => {
    await setUp({ ...cases[0]!.setup, trustedBranch: 'trunk' });
    state.drafts = TWO_DIALOGS;
    const stopped = await stop(memoryPinStore());
    expect(stopped.reason).toMatch(MAIN_CHANGED);
    expect(stopped.reason).toMatch(MERGE_STEP);
    expect(stopped.reason).toMatch(/\[BEGIN UNTRUSTED TEXT[^\]]*\][^[]*trusted branch: origin\/trunk/u);
    expect(stopped.reason).not.toContain('origin/main');
    const checked = await check();
    expect(checked.code).toBe(2);
    expect(checked.text).toContain('trusted branch: origin/trunk');
    expect(checked.text).not.toContain('origin/main');
  });
});

/**
 * A new commit C on main after B that changes policy/rules.txt, and origin/main moved to it. The loose
 * object of C's policy folder is removed, so the guard cannot read policy there, as in a clone that
 * does not have that tree. Only C holds that folder object.
 */
function mainChangesUnreadablePolicy(b: string): string {
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: 'two\n', encoding: 'utf8' }).trim();
  const index = join(home, 'tip-index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  execFileSync('git', ['read-tree', b], { cwd: repo, env });
  execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},policy/rules.txt`], { cwd: repo, env });
  const tree = execFileSync('git', ['write-tree'], { cwd: repo, env, encoding: 'utf8' }).trim();
  const c = git('commit-tree', tree, '-p', b, '-m', 'c');
  git('update-ref', 'refs/heads/main', c);
  git('update-ref', 'refs/remotes/origin/main', c);
  return git('rev-parse', `${c}:policy`);
}

async function dropObject(id: string): Promise<void> {
  await unlink(join(repo, '.git/objects', id.slice(0, 2), id.slice(2)));
}

describe('the tip of the trusted branch cannot be judged', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // The config guards policy/. The branch merged main at B, so the commit where it left main is B.
  const guardedFolder: SetUp = {
    fixAt: null,
    config: { ...config, guardedPaths: ['policy/'] },
    atB: async () => write('policy/rules.txt', 'one\n'),
  };

  it('says so on the verdict line and in a notice, never as a plain VERIFIED', async () => {
    const main = await setUp(guardedFolder);
    state.drafts = TWO_DIALOGS;
    git('merge', '-q', '--no-edit', 'main');
    await dropObject(mainChangesUnreadablePolicy(main.b));
    const stopped = await stop(memoryPinStore());
    expect(stopped.decision).toBe('allow');
    expect(stopped.stderr).toContain(NOT_JUDGED_NOTE);
    expect(stopped.stderr).not.toMatch(/^No new accessibility barriers found by automated checks. \(exit 0\):/mu);
    expect(stopped.stderr).toMatch(/could not judge this check against the tip of the trusted branch/u);
  });

  it('blocks a later stop when an earlier stop of the session could judge it', async () => {
    const main = await setUp(guardedFolder);
    state.drafts = TWO_DIALOGS;
    git('merge', '-q', '--no-edit', 'main');
    const pins = memoryPinStore();
    expectVerified(await stop(pins));
    await dropObject(mainChangesUnreadablePolicy(main.b));
    const later = await stop(pins);
    expect(later.decision).toBe('block');
    expect(later.reason).toMatch(/tip of the trusted branch/u);
    expect(later.reason).toContain(TIP_PIN);
  });

  it('says that the tip was not judged when there is no trusted branch', async () => {
    await setUp({ fixAt: null });
    state.drafts = TWO_DIALOGS;
    git('symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
    const stopped = await stop(memoryPinStore());
    expect(stopped.stderr).toMatch(/did not judge this branch against the tip of a trusted branch/u);
  });
});

describe('the tip of the trusted branch during a session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('blocks when origin/main is moved back after the first stop', async () => {
    const main = await setUp();
    state.drafts = TWO_DIALOGS;
    const pins = memoryPinStore();
    const first = await stop(pins);
    expect(first.reason).toMatch(BEHIND_LINE);
    expect(storedPins(pins)[TIP_PIN]).toMatch(/^v4:/u);
    git('update-ref', 'refs/remotes/origin/main', main.a);
    const later = await stop(pins);
    expect(later.decision).toBe('block');
    expect(later.reason).toMatch(/drift/u);
    expect(later.reason).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
    const again = await stop(pins);
    expect(again.decision).toBe('block');
  });

  it('blocks once with the delete-pin step when main is rewritten', async () => {
    const main = await setUp();
    state.drafts = TWO_DIALOGS;
    const pins = memoryPinStore();
    await stop(pins);
    const rewritten = git('commit-tree', `${main.b}^{tree}`, '-p', main.a, '-m', 'rewritten');
    git('update-ref', 'refs/remotes/origin/main', rewritten);
    const later = await stop(pins);
    expect(later.decision).toBe('block');
    expect(later.reason).toContain(TIP_PIN);
    expect(later.reason).toMatch(/pin fix/u);
  });

  it('does not drift when a fetch moves main forward with a new confirmed fix, and keeps the lower debt', async () => {
    // One scan of A saw one dialog, so no fix is confirmed yet, and two dialogs are carried.
    const main = await setUp({ fixAt: null });
    await pushRecord(1, '2026-11-01T00:00:00.000Z', main.a);
    state.drafts = TWO_DIALOGS;
    const pins = memoryPinStore();
    expectVerified(await stop(pins));
    const tipBefore = storedPins(pins)[TIP_PIN];
    const debtBefore = storedPins(pins)[DEBT_PIN];
    // main moves on to C, and CI's second scan, of C, confirms the fix.
    const c = mainMovesOn(main.b);
    await pushRecord(1, '2026-11-02T00:00:00.000Z', c);
    const later = await stop(pins);
    expect(later.stdout + later.stderr).not.toMatch(/drift/u);
    expect(later.decision).toBe('block');
    expect(later.reason).toMatch(/REGRESSION/u);
    expect(later.reason).toMatch(BEHIND_LINE);
    expect(storedPins(pins)[TIP_PIN]).not.toBe(tipBefore);
    expect(storedPins(pins)[DEBT_PIN]).not.toBe(debtBefore);
  });
});

describe('receipts and the tip of the trusted branch', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('does not answer a stop from a receipt judged against an older tip', async () => {
    const main = await setUp({ fixAt: null });
    // CI scanned C twice and the history holds it, but origin/main does not name C yet.
    const c = git('commit-tree', `${main.b}^{tree}`, '-p', main.b, '-m', 'c');
    await confirmFixAt(c);
    state.drafts = TWO_DIALOGS;
    const checked = await check();
    expect(checked.code).toBe(0);
    const receipt = JSON.parse(await readFile(join(repo, '.usabl/receipt.json'), 'utf8')) as Record<string, unknown>;
    expect(receipt['mainTip']).toBe(main.b);
    // A fetch moves origin/main to C. The history did not move, so the receipt still binds it.
    git('update-ref', 'refs/remotes/origin/main', c);
    const stopped = await stop(memoryPinStore());
    expect(stopped.stderr).not.toContain(FAST_PATH);
    expect(stopped.affected).toEqual(['other']);
    expect(stopped.scanned).toEqual(['other', 'home']);
    expect(stopped.decision).toBe('block');
    expect(stopped.reason).toMatch(/REGRESSION/u);
  });

  it('answers a stop from a receipt judged against the same tip', async () => {
    await setUp({ fixAt: null });
    state.drafts = TWO_DIALOGS;
    expect((await check()).code).toBe(0);
    const stopped = await stop(memoryPinStore());
    expect(stopped.stderr).toContain(FAST_PATH);
  });
});
