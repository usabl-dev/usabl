/**
 * The accepted debt, pinned at the first stop of a session. Records on the debt history close slots
 * in the accepted debt. After the first stop, a local agent can make a record stop applying, or add
 * one that marks an identity intermittent, without moving the history head backward. The count the
 * floor accepts at an identity then rises, and a new accessibility barrier there reads as carried.
 * A later stop compares the accepted debt its run judged with against the pinned one, and blocks
 * as drift when it rose. A lower count is not drift: CI confirmed a fix, and the pin keeps it.
 *
 * Real git in a temporary folder, the real CLI, the real Stop hook, and the real history reader.
 * buildDeps is replaced so no browser starts: the check runner returns the drafts each test sets.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Draft, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { appendRecord } from '../../src/history/append.js';
import { makeHistoryGit } from '../../src/history/git.js';
import { serializeRecord } from '../../src/history/record.js';
import type { SessionPinStore } from '../../src/surfaces/session-pin-store.js';
import type { StopHookDeadlinePort } from '../../src/surfaces/stop-hook-deadline.js';
import { dialogAt, entryFor, floorOf, fullScreen, recordOf } from '../history/helpers.js';
import { recordAffected } from '../support/record-affected.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({
  scanned: [] as string[],
  drafts: [] as unknown[],
  scanThrows: false,
  onScan: null as null | (() => Promise<void>),
}));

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
            if (state.onScan !== null) await state.onScan();
            if (state.scanThrows) throw new Error('the browser did not start');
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

// The floor accepts two dialogs at one identity on the other screen. Two scans of main that saw
// one close the second slot, so two dialogs on the branch are a regression with the history, and
// carried debt without it.
const DIALOG = dialogAt(1, { screenId: 'other' });
const ENTRY = entryFor(DIALOG, 2);
const FLOOR = floorOf([ENTRY]);
const ONE_DIALOG = [DIALOG];
const TWO_DIALOGS = [DIALOG, dialogAt(2, { screenId: 'other' })];

const HISTORY_REF = 'refs/remotes/origin/usabl/history';
const HISTORY_PIN = '.git/usabl/history-head';
const DEBT_PIN = '.git/usabl/accepted-debt';
const FAST_PATH = 'Stored run record (exit 0, not re-scanned';
const RUN_FAILED = 'RUN FAILED';
// The month file of the debt history the records are appended to.
const MONTH = '2026-11.jsonl';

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

/** Appends one record of a full scan of `commit` that saw `count` dialogs, on the local history branch. */
async function appendScan(count: number, time: string, commit: string, floor = FLOOR, sourceTree = 'tree-main'): Promise<void> {
  const record = recordOf(floor, [fullScreen('other', [[ENTRY, count]])], { commit, time, sourceTree });
  const appended = await appendRecord(makeHistoryGit({ cwd: repo, ref: 'usabl/history' }), serializeRecord(record));
  expect(appended.exitCode).toBe(0);
}

/** Moves origin/usabl/history forward by one record, as a fetch of a record CI pushed does. */
async function pushRecord(count: number, time: string, commit: string): Promise<void> {
  git('branch', '-f', 'usabl/history', HISTORY_REF);
  await appendScan(count, time, commit);
  git('update-ref', HISTORY_REF, 'usabl/history');
}

interface Main {
  a: string;
  m: string;
  b: string;
}

/**
 * main is A (config, floor, screens), then M and B on top. `scans` are the records of main CI wrote
 * before the session, each at A with the count it saw, and origin/usabl/history names them, as a
 * fetch leaves it. The feature branch starts at B and changes the other screen, so each check scans it.
 */
async function setUp(
  options: { scans?: number[]; history?: boolean; floor?: typeof FLOOR; committed?: typeof FLOOR; guardedPaths?: string[] } = {},
): Promise<Main> {
  git('init', '-q', '-b', 'main');
  await write('.gitignore', '.usabl/\n');
  await write('usabl.config.json', JSON.stringify({ ...config, guardedPaths: options.guardedPaths ?? [] }, null, 2) + '\n');
  await write('.usabl-evidence.json', JSON.stringify(options.committed ?? FLOOR, null, 2) + '\n');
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
  git('add', '-A');
  git('commit', '-q', '-m', 'b');
  const b = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  if (options.history ?? true) {
    let day = 1;
    for (const count of options.scans ?? [1, 1]) {
      await appendScan(count, `2026-11-0${String(day)}T00:00:00.000Z`, a, options.floor ?? options.committed ?? FLOOR);
      day += 1;
    }
    git('update-ref', HISTORY_REF, 'usabl/history');
  }
  git('switch', '-q', '-c', 'feature');
  await write('src/Other.tsx', 'export const Other = 2;\n');
  git('commit', '-q', '-am', 'change the other screen');
  return { a, m, b };
}

function blockOf(stdout: string): { decision?: string; reason?: string } {
  return stdout.trim() === '' ? {} : (JSON.parse(stdout) as { decision?: string; reason?: string });
}

async function stop(
  pins: SessionPinStore,
  session = 's1',
  active = false,
  deadline: StopHookDeadlinePort | null = null,
): Promise<{ stdout: string; stderr: string; scanned: string[]; affected: string[] }> {
  const out: string[] = [];
  const decision: string[] = [];
  const affected: string[] = [];
  state.scanned = [];
  const base = makeStopHookRunnerPorts({ startDir: repo, env: {} });
  const run = recordAffected(base.runEngine, affected);
  let pending: ReturnType<typeof run> | undefined;
  const ports = {
    ...base,
    runEngine: (...args: Parameters<typeof run>) => {
      pending = run(...args);
      return pending;
    },
    ...(deadline === null ? {} : { deadline }),
    pins,
    stdoutWrite: async (text: string) => {
      decision.push(text);
    },
    stderrWrite: async (text: string) => {
      out.push(text);
    },
  };
  await runStopHookFromStdin(JSON.stringify({ session_id: session, stop_hook_active: active }), ports);
  // The deadline lets the hook answer while its engine is finishing. Drain it before the next stop.
  if (deadline !== null) await pending;
  return { stdout: decision.join(''), stderr: out.join(''), scanned: [...state.scanned], affected };
}

async function check(): Promise<{ code: number; text: string }> {
  printed = [];
  state.scanned = [];
  const code = await main(['check', '--branch-scope']);
  return { code, text: printed.join('') };
}

function storedPins(pins: PinStore): Record<string, string> {
  return JSON.parse([...pins.files.values()][0] ?? '{}') as Record<string, string>;
}

/** The first stop of the session: it records the pins, checks the screen, and blocks on the regression. */
async function firstStopRegression(pins: PinStore): Promise<void> {
  state.drafts = TWO_DIALOGS;
  const first = await stop(pins);
  expect(first.affected).toEqual(['other']);
  expect(first.scanned).toEqual(['other', 'home']);
  const block = blockOf(first.stdout);
  expect(block.decision).toBe('block');
  expect(block.reason).toMatch(/REGRESSION/u);
}

/**
 * A later stop runs the check, then blocks as accepted debt drift and keeps the debt pin. Pins judged
 * before the run, such as a history head that moved forward, are recorded as on any stop.
 */
async function expectDebtDrift(pins: PinStore): Promise<{ reason: string }> {
  const before = storedPins(pins)[DEBT_PIN];
  const next = await stop(pins);
  expect(next.stdout + next.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
  expect(before).toMatch(/^v4:/u);
  expect(next.stderr).not.toContain(FAST_PATH);
  const block = blockOf(next.stdout);
  expect(block.decision).toBe('block');
  expect(block.reason).toMatch(/accepted debt/u);
  expect(block.reason).toMatch(/drift during this session/u);
  expect(block.reason).toContain(DEBT_PIN);
  // The debt pin is kept, so the next stop blocks the same way.
  expect(storedPins(pins)[DEBT_PIN]).toBe(before);
  const again = await stop(pins);
  expect(again.stdout + again.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
  expect(blockOf(again.stdout).reason).toMatch(/accepted debt/u);
  return { reason: block.reason ?? '' };
}

/** A later stop is not drift: it checks the screen and blocks on the regression, as CI would. */
async function expectRegressionNoDrift(pins: PinStore): Promise<void> {
  const next = await stop(pins);
  expect(next.stdout + next.stderr).not.toMatch(/drift/u);
  expect(next.affected).toEqual(['other']);
  expect(next.scanned).toEqual(['other', 'home']);
  const block = blockOf(next.stdout);
  expect(block.decision).toBe('block');
  expect(block.reason).toMatch(/REGRESSION/u);
}

function objectFile(id: string): string {
  return join(repo, '.git/objects', id.slice(0, 2), id.slice(2));
}

// Overwrites a loose object with other bytes under the same id.
async function forgeObject(id: string, type: 'blob' | 'tree' | 'commit', content: Buffer): Promise<void> {
  const path = objectFile(id);
  await chmod(path, 0o644);
  await writeFile(path, deflateSync(Buffer.concat([Buffer.from(`${type} ${String(content.length)}\0`), content])));
}

/** A .git/shallow file that names M, so git reads M as a root and A is no longer on main's line. */
async function shallowAtM(main: Main): Promise<void> {
  await writeFile(join(repo, '.git/shallow'), `${main.m}\n`);
  expect(git('rev-list', '--count', main.b)).toBe('2');
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-debt-pin-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-debt-pin-')));
  process.chdir(repo);
  printed = [];
  state.scanThrows = false;
  state.onScan = null;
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

describe('the accepted debt rose during a session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('blocks as drift when a .git/shallow file cuts the scanned commit off main', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    await firstStopRegression(pins);
    await shallowAtM(main);
    await expectDebtDrift(pins);
  });

  it('blocks as drift when a loose main commit is overwritten with no parent', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    await firstStopRegression(pins);
    const body = git('cat-file', 'commit', main.m);
    await forgeObject(main.m, 'commit', Buffer.from(`${body.replace(/\nparent [0-9a-f]+/u, '')}\n`));
    expect(git('rev-list', '--count', main.b)).toBe('2');
    await expectDebtDrift(pins);
  });

  it('blocks as drift when a forward history commit marks the identity intermittent', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    await firstStopRegression(pins);
    // A record on top of the pinned head that saw two dialogs on the source tree where the earlier
    // records saw one. The head moves forward and keeps every record, so the history pin passes it.
    await pushRecord(2, '2026-11-03T00:00:00.000Z', main.a);
    await expectDebtDrift(pins);
  });

  it('blocks an honest intermittent record CI pushes, and says how to go on when it was meant', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    await firstStopRegression(pins);
    await pushRecord(2, '2026-11-03T00:00:00.000Z', main.a);
    const { reason } = await expectDebtDrift(pins);
    expect(reason).toMatch(/CI reads the history it fetches/u);
    expect(reason).toMatch(/intermittent/u);
    expect(reason).toMatch(/deletes the pin file/u);
    expect(reason).toMatch(/pin fix: delete/u);
    // A branch behind main reads less accepted debt than CI, which judges against main's tip.
    expect(reason).toMatch(/If the user switched to a branch that is behind main, the user merges main into it instead of deleting the pin\./u);
    expect(reason).not.toMatch(/remediat/iu);
    // The recovery step: the user deletes the pin file, and the next stop records new pins. The
    // record gave the slot back on main too, so the two dialogs are carried, as CI reads them.
    pins.files.clear();
    expect((await stop(pins)).stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
  });

  it('lets one continuation through marked NO PASS, keeps the pin, and saves no receipt', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    await firstStopRegression(pins);
    await shallowAtM(main);
    const before = storedPins(pins)[DEBT_PIN];
    const active = await stop(pins, 's1', true);
    expect(active.stdout + active.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
    expect(active.stdout + active.stderr).toMatch(/NO PASS - accepted debt drift/u);
    expect(storedPins(pins)[DEBT_PIN]).toBe(before);
    await expectDebtDrift(pins);
  });

  it('says how many advisory findings the run had when it lets a drift continuation through', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    await firstStopRegression(pins);
    await shallowAtM(main);
    // A preview finding on the scanned screen. It never blocks, so the allow only counts it.
    state.drafts = [
      ...TWO_DIALOGS,
      dialogAt(3, { screenId: 'other', rule: 'intake:dialog-announces/missing-announcement', evidenceClass: 'preview' }),
    ];
    const active = await stop(pins, 's1', true);
    expect(active.stdout + active.stderr).toMatch(/NO PASS - accepted debt drift/u);
    expect(active.stdout + active.stderr).toContain(
      'Advisory (non-gating): usabl also reported 1 finding from checks that are not approved to block a run.',
    );
  });

  it('does not answer a later stop from a receipt minted while the debt was higher', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    await firstStopRegression(pins);
    // An overwritten main commit with no parent cuts the scanned commit off main, so the debt rises.
    // usabl check keeps no pins, so it passes and saves a receipt for this tree. A .git/shallow file
    // no longer does this: a shallow clone with a debt history is a coverage gap, not a pass.
    const body = git('cat-file', 'commit', main.m);
    await forgeObject(main.m, 'commit', Buffer.from(`${body.replace(/\nparent [0-9a-f]+/u, '')}\n`));
    expect(git('rev-list', '--count', main.b)).toBe('2');
    expect((await check()).code).toBe(0);
    await expectDebtDrift(pins);
  });

  it('does not pass usabl check in a clone where a .git/shallow file was written', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    await firstStopRegression(pins);
    await shallowAtM(main);
    // Not covered (exit 3) and no receipt, so no later stop can be answered from one.
    const checked = await check();
    expect(checked.code).toBe(3);
    expect(checked.text).toContain('This clone is shallow');
    await expectDebtDrift(pins);
  });

  it('pins the debt of a receipt that answers the first stop, so a later rise is drift', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    state.drafts = ONE_DIALOG;
    expect((await check()).code).toBe(0);
    const first = await stop(pins);
    expect(first.stderr).toContain(FAST_PATH);
    expect(storedPins(pins)[DEBT_PIN]).toMatch(/^v4:/u);
    await shallowAtM(main);
    state.drafts = TWO_DIALOGS;
    await write('src/Other.tsx', 'export const Other = 3;\n');
    git('commit', '-q', '-am', 'change the other screen again');
    await expectDebtDrift(pins);
  });

  it('does not answer the first stop from a receipt that does not record the accepted debt', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    state.drafts = ONE_DIALOG;
    expect((await check()).code).toBe(0);
    // A receipt an older usabl saved, or one whose field was removed. The first stop runs and pins.
    const path = join(repo, '.usabl/receipt.json');
    const receipt = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    expect(typeof receipt['acceptedDebt']).toBe('string');
    delete receipt['acceptedDebt'];
    await writeFile(path, JSON.stringify(receipt, null, 2));
    const first = await stop(pins);
    expect(first.stderr).not.toContain(FAST_PATH);
    expect(first.affected).toEqual(['other']);
    expect(first.scanned).toEqual(['other', 'home']);
    expect(first.stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
    expect(storedPins(pins)[DEBT_PIN]).toMatch(/^v4:/u);
    await shallowAtM(main);
    state.drafts = TWO_DIALOGS;
    await write('src/Other.tsx', 'export const Other = 3;\n');
    git('commit', '-q', '-am', 'change the other screen again');
    await expectDebtDrift(pins);
  });
});

/**
 * Overwrites the month blob of the debt history with its first line only, so the history read fails
 * and the run has no verdict. Returns a function that puts the honest bytes back.
 */
async function breakHistoryBlob(): Promise<() => Promise<void>> {
  const id = git('rev-parse', `${HISTORY_REF}:${MONTH}`);
  const raw = await readFile(objectFile(id));
  const honest = git('cat-file', 'blob', id);
  await forgeObject(id, 'blob', Buffer.from(`${honest.split('\n')[0] ?? ''}\n`));
  return async () => {
    await chmod(objectFile(id), 0o644);
    await writeFile(objectFile(id), raw);
  };
}

/** A stop whose run failed: it allows, says so, and is not verified. */
async function expectRunFailed(pins: PinStore): Promise<void> {
  const failed = await stop(pins);
  expect(blockOf(failed.stdout).decision).toBeUndefined();
  expect(failed.stdout + failed.stderr).toContain(RUN_FAILED);
  expect(failed.stdout + failed.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
}

/** A later stop blocks because the first stop could not read the accepted debt, and keeps the marker. */
async function expectNotReadAtStart(pins: PinStore): Promise<void> {
  const before = storedPins(pins)[DEBT_PIN];
  expect(before).toBeDefined();
  expect(before).not.toMatch(/^v4:[0-9a-f]{64}:/u);
  for (let n = 0; n < 2; n += 1) {
    const next = await stop(pins);
    expect(next.stdout + next.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
    const block = blockOf(next.stdout);
    expect(block.decision).toBe('block');
    expect(block.reason).toMatch(/the first stop of this session could not read the accepted debt/u);
    expect(block.reason).toMatch(/git fsck/u);
    expect(block.reason).toMatch(/pin fix: delete/u);
    expect(block.reason).toContain(DEBT_PIN);
    expect(storedPins(pins)[DEBT_PIN]).toBe(before);
  }
}

// Keep the simulated scan running while the hook answers its deadline.
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

/**
 * A deadline whose first timer fires when the test says so. Every later timer has already ended,
 * so the waits after the deadline do not hold the test.
 */
function testDeadline(): { port: StopHookDeadlinePort; fire: () => void } {
  let fire: () => void = () => undefined;
  let timers = 0;
  const port: StopHookDeadlinePort = {
    timeoutSetting: '600',
    elapsedMs: () => 0,
    startTimer: () => {
      timers += 1;
      let end: () => void = () => undefined;
      const expired = new Promise<void>((resolve) => {
        end = resolve;
      });
      if (timers === 1) fire = end;
      else end();
      return { expired, cancel: () => undefined };
    },
    endProcess: async () => undefined,
  };
  return { port, fire: () => fire() };
}

/**
 * The first stop of the session runs out of time while it scans, as with a page that never finishes
 * loading. The stop answers that usabl ran out of time, and the pin store refuses writes after that.
 */
async function firstStopPastDeadline(pins: PinStore): Promise<void> {
  const deadline = testDeadline();
  state.onScan = async () => {
    deadline.fire();
    await settle();
  };
  const first = await stop(pins, 's1', false, deadline.port);
  state.onScan = null;
  expect(first.stdout + first.stderr).toMatch(/usabl ran out of time/u);
  expect(first.stdout + first.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
}

describe('a first stop whose run fails', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('pins the accepted debt when the scan fails, so a later rise is drift', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    state.drafts = TWO_DIALOGS;
    state.scanThrows = true;
    await expectRunFailed(pins);
    expect(storedPins(pins)[DEBT_PIN]).toMatch(/^v4:[0-9a-f]{64}:/u);
    state.scanThrows = false;
    await shallowAtM(main);
    await expectDebtDrift(pins);
  });

  it('does not block an honest stop after a scan that failed for a browser reason', async () => {
    const pins = memoryPinStore();
    await setUp();
    state.drafts = ONE_DIALOG;
    state.scanThrows = true;
    await expectRunFailed(pins);
    state.scanThrows = false;
    const next = await stop(pins);
    expect(next.stdout + next.stderr).not.toMatch(/drift|could not read the accepted debt/u);
    expect(next.stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
    expect(Object.keys(storedPins(pins)).filter((name) => name.startsWith('.git/usabl/'))).toEqual([
      DEBT_PIN,
      '.git/usabl/checkout-start',
      HISTORY_PIN,
      '.git/usabl/main-tip',
    ]);
  });

  it('blocks a later stop when the first could not read the history, even after the history is put back', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    state.drafts = TWO_DIALOGS;
    const restore = await breakHistoryBlob();
    await expectRunFailed(pins);
    await restore();
    await shallowAtM(main);
    await expectNotReadAtStart(pins);
  });

  it('allows a later failed run as before, and passes an honest stop once the pin file is deleted', async () => {
    const pins = memoryPinStore();
    await setUp();
    state.drafts = ONE_DIALOG;
    const restore = await breakHistoryBlob();
    await expectRunFailed(pins);
    // The history still cannot be read: the run fails again, and the stop allows as RUN FAILED.
    await expectRunFailed(pins);
    await restore();
    await expectNotReadAtStart(pins);
    // The recovery step: the user deletes the pin file, and the next stop records new pins.
    pins.files.clear();
    const next = await stop(pins);
    expect(next.stdout + next.stderr).not.toMatch(/drift|could not read the accepted debt/u);
    expect(next.stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
    expect(storedPins(pins)[DEBT_PIN]).toMatch(/^v4:[0-9a-f]{64}:/u);
  });

  it('pins the accepted debt at a first stop that runs out of time during the scan', async () => {
    const pins = memoryPinStore();
    const main = await setUp();
    state.drafts = TWO_DIALOGS;
    await firstStopPastDeadline(pins);
    expect(storedPins(pins)[DEBT_PIN]).toMatch(/^v4:[0-9a-f]{64}:/u);
    await shallowAtM(main);
    await expectDebtDrift(pins);
  });

  it('does not block an honest stop after a first stop that ran out of time', async () => {
    const pins = memoryPinStore();
    await setUp();
    state.drafts = TWO_DIALOGS;
    await firstStopPastDeadline(pins);
    await expectRegressionNoDrift(pins);
    expect(Object.keys(storedPins(pins)).filter((name) => name.startsWith('.git/usabl/'))).toEqual([
      DEBT_PIN,
      '.git/usabl/checkout-start',
      HISTORY_PIN,
      '.git/usabl/main-tip',
    ]);
  });

  it('keeps pinning at the next stop that runs with pins an older usabl wrote', async () => {
    const pins = memoryPinStore();
    await setUp();
    state.drafts = ONE_DIALOG;
    expect((await stop(pins)).stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
    // Pins an older usabl wrote hold no accepted debt pin.
    const [name, text] = [...pins.files.entries()][0] ?? ['', '{}'];
    const older = JSON.parse(text) as Record<string, string>;
    delete older[DEBT_PIN];
    pins.files.set(name, JSON.stringify(older, null, 2));
    // A new edit, so the receipt of the first stop does not answer.
    await write('src/Other.tsx', 'export const Other = 3;\n');
    git('commit', '-q', '-am', 'change the other screen again');
    const restore = await breakHistoryBlob();
    await expectRunFailed(pins);
    expect(storedPins(pins)[DEBT_PIN]).toBeUndefined();
    await restore();
    const next = await stop(pins);
    expect(next.affected).toEqual(['other']);
    expect(next.scanned).toEqual(['other', 'home']);
    expect(next.stdout + next.stderr).not.toMatch(/drift|could not read the accepted debt/u);
    expect(next.stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
    expect(storedPins(pins)[DEBT_PIN]).toMatch(/^v4:[0-9a-f]{64}:/u);
  });
});

describe('honest debt during a session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('does not block an honest later stop, and adds exactly one pin name', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstStopRegression(pins);
    expect(storedPins(pins)[DEBT_PIN]).toMatch(/^v4:/u);
    // The debt pin's name. The checkout start and history head pins were there before it, and the tip
    // of the trusted branch is pinned beside it (see stop-hook-main-tip.test.ts).
    expect(Object.keys(storedPins(pins)).filter((name) => name.startsWith('.git/usabl/'))).toEqual([
      DEBT_PIN,
      '.git/usabl/checkout-start',
      HISTORY_PIN,
      '.git/usabl/main-tip',
    ]);
    await expectRegressionNoDrift(pins);
  });

  it('does not block when CI confirms a fix during the session, and keeps the lower count', async () => {
    const pins = memoryPinStore();
    // One scan of main saw one dialog, so no fix is confirmed yet and two dialogs are carried.
    const main = await setUp({ scans: [1] });
    state.drafts = TWO_DIALOGS;
    expect((await stop(pins)).stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
    const before = storedPins(pins)[DEBT_PIN];
    // CI scans B and sees one dialog again: the fix is confirmed and the count lowers.
    await pushRecord(1, '2026-11-03T00:00:00.000Z', main.b);
    await expectRegressionNoDrift(pins);
    expect(storedPins(pins)[DEBT_PIN]).not.toBe(before);
    // The pin now holds the lower count. A shallow file that drops the record at A leaves one
    // observation, which would give the slot back, so it is drift, not a pass.
    await shallowAtM(main);
    await expectDebtDrift(pins);
  });

  it('does not block, and reads as before, with no history at all', async () => {
    const pins = memoryPinStore();
    await setUp({ history: false });
    state.drafts = TWO_DIALOGS;
    expect((await stop(pins)).stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
    const next = await stop(pins);
    expect(next.stdout + next.stderr).not.toMatch(/drift/u);
    expect(next.stderr).toContain(FAST_PATH);
    expect(storedPins(pins)[DEBT_PIN]).toMatch(/^v4:/u);
  });

  it('does not block with a floor that no history record was written against', async () => {
    const pins = memoryPinStore();
    // The records name another floor, so none of them counts toward a release.
    await setUp({ floor: floorOf([entryFor(DIALOG, 3)]) });
    state.drafts = TWO_DIALOGS;
    expect((await stop(pins)).stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
    const next = await stop(pins);
    expect(next.stdout + next.stderr).not.toMatch(/drift/u);
    expect(next.stderr).toContain(FAST_PATH);
  });

  // A floor entry with count 0 accepts no accessibility barrier. Without debt tracking, the floor
  // the gate judges with is the floor as committed, so the entry reaches the pin.
  const ZERO = entryFor(dialogAt(3, { screenId: 'home' }), 0);

  /** Two honest stops, a new edit so the next stop runs the check again, and one more: none is drift. */
  async function expectHonestStops(pins: PinStore, edit: number): Promise<void> {
    for (let n = 0; n < 2; n += 1) {
      const next = await stop(pins);
      expect(next.stdout + next.stderr).not.toMatch(/drift/u);
      expect(next.stderr).toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
    }
    await write('src/Other.tsx', `export const Other = ${String(edit)};\n`);
    git('commit', '-q', '-am', 'change the other screen again');
    const ran = await stop(pins);
    expect(ran.affected).toEqual(['other']);
    expect(ran.scanned).toEqual(['other', 'home']);
    expect(ran.stdout + ran.stderr).not.toMatch(/drift/u);
    expect(ran.stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
    const after = await stop(pins);
    expect(after.stdout + after.stderr).not.toMatch(/drift/u);
    expect(after.stderr).toContain(FAST_PATH);
  }

  it('does not block with a floor entry of count 0 and no history', async () => {
    const pins = memoryPinStore();
    await setUp({ history: false, committed: floorOf([ENTRY, ZERO]) });
    state.drafts = TWO_DIALOGS;
    await expectHonestStops(pins, 3);
  });

  it('does not block with a floor entry of count 0 after the pin file is deleted', async () => {
    const pins = memoryPinStore();
    await setUp({ history: false, committed: floorOf([ENTRY, ZERO]) });
    state.drafts = TWO_DIALOGS;
    expect((await stop(pins)).stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
    pins.files.clear();
    await expectHonestStops(pins, 4);
  });

  it('does not block with a floor entry of count 0 in a version 2 floor with history', async () => {
    const pins = memoryPinStore();
    await setUp({ committed: floorOf([ENTRY, ZERO], 2) });
    state.drafts = TWO_DIALOGS;
    await expectHonestStops(pins, 5);
  });
});

describe('pin names that a guarded path takes', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('blocks a later stop with its own message when a guarded path has the accepted debt pin name', async () => {
    const pins = memoryPinStore();
    await setUp({ guardedPaths: [DEBT_PIN] });
    state.drafts = ONE_DIALOG;
    await stop(pins);
    const next = await stop(pins);
    expect(next.stdout + next.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
    const block = blockOf(next.stdout);
    expect(block.decision).toBe('block');
    expect(block.reason).toMatch(/guardedPaths/u);
    expect(block.reason).toContain(DEBT_PIN);
  });

  it('says to remove the path from guardedPaths when a guarded path has the history pin name', async () => {
    const pins = memoryPinStore();
    await setUp({ guardedPaths: [HISTORY_PIN] });
    state.drafts = ONE_DIALOG;
    await stop(pins);
    const next = await stop(pins);
    expect(next.stdout + next.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
    const block = blockOf(next.stdout);
    expect(block.decision).toBe('block');
    expect(block.reason).toMatch(/guardedPaths/u);
    expect(block.reason).toContain(HISTORY_PIN);
    expect(block.reason).not.toMatch(/rewound/u);
  });
});

describe('pins the store will not read', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('names the debt history and the accepted debt in the notice', async () => {
    await setUp();
    state.drafts = ONE_DIALOG;
    const refusing: SessionPinStore = {
      ...memoryPinStore(),
      read: async () => ({ status: 'refused', reason: 'the session pin file is a symbolic link', fix: 'delete it.' }),
    };
    const result = await stop(refusing);
    expect(result.stderr).toMatch(/session drift not checked/u);
    expect(result.stderr).toMatch(/debt history/u);
    expect(result.stderr).toMatch(/accepted debt/u);
  });
});
