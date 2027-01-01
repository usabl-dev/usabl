/**
 * The debt history head, pinned at the first stop of a session. Records on the history branch
 * close slots in the accepted debt. A local agent can move the local history ref or overwrite a
 * record's object, and a removed record gives a slot back, so a new accessibility barrier at that
 * identity would read as carried. A later stop blocks as drift when the head is gone, is no longer
 * the pinned head or a descendant of it, or cannot be read. A damaged record fails the run (exit 4,
 * no verdict) instead of turning tracking off. Honest moves do not block: a fetch that adds a
 * record, and a first fetch of the history during the session.
 *
 * Real git in a temporary folder, the real CLI, the real Stop hook, and the real history reader.
 * buildDeps is replaced so no browser starts: the check runner returns the drafts each test sets.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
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
import { dialogAt, entryFor, floorOf, fullScreen, recordOf } from '../history/helpers.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({ affected: [] as string[], scanned: [] as string[], drafts: [] as unknown[] }));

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
const FAST_PATH = 'Stored run record (exit 0, not re-scanned';
const RUN_DID_NOT_FINISH = 'the run did not finish, so it proved nothing about this change';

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

async function write(path: string, text: string, base: string = repo): Promise<void> {
  await mkdir(join(base, path, '..'), { recursive: true });
  await writeFile(join(base, path), text);
}

/** Appends one record of a full scan of main that saw `count` dialogs, on the local history branch. */
async function appendScan(cwd: string, count: number, time: string): Promise<void> {
  // Each copy of the repository has the same main commit.
  const mainCommit = gitIn(repo, 'rev-parse', 'main');
  const record = recordOf(FLOOR, [fullScreen('other', [[ENTRY, count]])], { commit: mainCommit, time, sourceTree: 'tree-main' });
  const appended = await appendRecord(makeHistoryGit({ cwd, ref: 'usabl/history' }), serializeRecord(record));
  expect(appended.exitCode).toBe(0);
}

/**
 * main holds the config, two screens, and the floor; with `history`, two scans of main confirm a
 * fix and origin/usabl/history names them, as a fetch leaves it. The feature branch changes the
 * other screen, so each check scans it.
 */
async function setUp(history = true, guardedPaths = config.guardedPaths): Promise<void> {
  git('init', '-q', '-b', 'main');
  await write('.gitignore', '.usabl/\n');
  await write('usabl.config.json', JSON.stringify({ ...config, guardedPaths }, null, 2) + '\n');
  await write('.usabl-evidence.json', JSON.stringify(FLOOR, null, 2) + '\n');
  await write('src/App.tsx', 'export const App = 1;\n');
  await write('src/Other.tsx', 'export const Other = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  if (history) {
    await appendScan(repo, 1, '2026-11-01T00:00:00.000Z');
    await appendScan(repo, 1, '2026-11-02T00:00:00.000Z');
    git('update-ref', HISTORY_REF, 'usabl/history');
  }
  git('switch', '-q', '-c', 'feature');
  await write('src/Other.tsx', 'export const Other = 2;\n');
  git('commit', '-q', '-am', 'change the other screen');
}

/** A copy of the repository whose own usabl/history branch gains a record, as CI pushes one. */
async function upstreamWithRecord(seed: boolean): Promise<string> {
  const up = join(home, 'upstream');
  gitIn(home, 'clone', '-q', '--no-local', repo, up);
  if (seed) {
    await appendScan(up, 1, '2026-11-01T00:00:00.000Z');
    await appendScan(up, 1, '2026-11-02T00:00:00.000Z');
  } else {
    gitIn(up, 'fetch', '-q', 'origin', `+${HISTORY_REF}:refs/heads/usabl/history`);
  }
  await appendScan(up, 1, '2026-11-03T00:00:00.000Z');
  return up;
}

/** Fetches the history branch from `up` into origin/usabl/history, as git fetch origin does. */
function fetchHistory(up: string): void {
  git('fetch', '-q', up, `+refs/heads/usabl/history:${HISTORY_REF}`);
}

function blockOf(stdout: string): { decision?: string; reason?: string } {
  return stdout.trim() === '' ? {} : (JSON.parse(stdout) as { decision?: string; reason?: string });
}

type Ports = ReturnType<typeof makeStopHookRunnerPorts>;

async function stop(
  pins: PinStore,
  session = 's1',
  wrap: (ports: Ports) => Ports = (ports) => ports,
): Promise<{ stdout: string; stderr: string; scanned: string[]; affected: string[] }> {
  const out: string[] = [];
  const decision: string[] = [];
  state.scanned = [];
  state.affected.length = 0;
  const ports = {
    ...wrap(makeStopHookRunnerPorts({ startDir: repo, env: {} })),
    pins,
    stdoutWrite: async (text: string) => {
      decision.push(text);
    },
    stderrWrite: async (text: string) => {
      out.push(text);
    },
  };
  await runStopHookFromStdin(JSON.stringify({ session_id: session }), ports);
  return { stdout: decision.join(''), stderr: out.join(''), scanned: [...state.scanned], affected: [...state.affected] };
}

/** The first stop of the session: it records the pins, checks the screen, and blocks on the regression. */
async function firstStopRegression(pins: PinStore): Promise<void> {
  state.drafts = TWO_DIALOGS;
  const first = await stop(pins);
  expect(pins.files.size).toBe(1);
  expect(first.affected).toEqual(['other']);
  expect(first.scanned).toEqual(['other', 'home']);
  const block = blockOf(first.stdout);
  expect(block.decision).toBe('block');
  expect(block.reason).toMatch(/REGRESSION/u);
}

/** A later stop blocks as session drift, names the history pin, and checks nothing. */
async function expectHistoryDrift(pins: PinStore): Promise<void> {
  const before = [...pins.files.values()];
  const next = await stop(pins);
  expect(next.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
  expect(next.scanned).toEqual([]);
  const block = blockOf(next.stdout);
  expect(block.decision).toBe('block');
  expect(block.reason).toMatch(/drift during this session/u);
  expect(block.reason).toMatch(/debt history/u);
  expect(block.reason).toContain(HISTORY_PIN);
  // The pins are kept, so the next stop blocks the same way.
  expect([...pins.files.values()]).toEqual(before);
  expect(blockOf((await stop(pins)).stdout).decision).toBe('block');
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

/** A later stop fails the run: it never reads as verified, and it says the run proved nothing. */
async function expectRunFailed(pins: PinStore): Promise<void> {
  const next = await stop(pins);
  expect(next.stdout + next.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
  expect(next.stdout + next.stderr).not.toMatch(/drift/u);
  expect(next.stderr).toContain(RUN_DID_NOT_FINISH);
  expect(next.stderr).toMatch(/debt history/u);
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

const MONTH = '2026-11.jsonl';

/** The month file's blob forged to hold only its first record: one scan, so no fix is confirmed. */
async function forgeRecordBlob(): Promise<void> {
  const id = git('rev-parse', `${HISTORY_REF}:${MONTH}`);
  const honest = git('cat-file', 'blob', id);
  await forgeObject(id, 'blob', Buffer.from(`${honest.split('\n')[0] ?? ''}\n`));
  // The precondition: git returns the forged bytes, and they parse as one record.
  expect(git('cat-file', 'blob', `${HISTORY_REF}:${MONTH}`).split('\n')).toHaveLength(1);
}

async function check(): Promise<{ code: number; text: string }> {
  printed = [];
  state.scanned = [];
  state.affected.length = 0;
  const code = await main(['check', '--branch-scope']);
  return { code, text: printed.join('') };
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-history-pin-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-history-pin-')));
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

describe('the history ref moved during a session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('blocks as drift when the ref is rewound to an older history commit', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstStopRegression(pins);
    git('update-ref', HISTORY_REF, git('rev-parse', `${HISTORY_REF}~1`));
    await expectHistoryDrift(pins);
  });

  it('blocks as drift when the ref is deleted', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstStopRegression(pins);
    git('update-ref', '-d', HISTORY_REF);
    await expectHistoryDrift(pins);
  });

  it('blocks as drift when a new commit on top of the head drops a record', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstStopRegression(pins);
    // A real commit whose parent is the pinned head, holding the tree of the first record only.
    const head = git('rev-parse', HISTORY_REF);
    const tree = git('rev-parse', `${HISTORY_REF}~1^{tree}`);
    git('update-ref', HISTORY_REF, git('commit-tree', tree, '-p', head, '-m', 'usabl history: scan'));
    await expectHistoryDrift(pins);
  });

  it('blocks as drift when an older commit is rewritten to name the pinned head as its parent', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstStopRegression(pins);
    // git reads commit parents as stored: the older commit now claims to descend from the head.
    const head = git('rev-parse', HISTORY_REF);
    const older = git('rev-parse', `${HISTORY_REF}~1`);
    const body = git('cat-file', 'commit', older);
    await forgeObject(older, 'commit', Buffer.from(`${body.replace(/^tree ([0-9a-f]+)\n/u, `tree $1\nparent ${head}\n`)}\n`));
    expect(git('rev-list', '--count', older)).toBe('2');
    // git update-ref reads the commit and refuses it, so the ref file is written as an agent can.
    await write(`.git/${HISTORY_REF}`, `${older}\n`);
    await expectHistoryDrift(pins);
  });
});

/**
 * Ports whose run sees the history ref rewound one commit, as a process the agent left running
 * could do after the pins are judged, and put back once the run ends, so the next stop sees the
 * pinned head again.
 */
function rewoundDuringRun(ports: Ports): Ports {
  return {
    ...ports,
    runEngine: async (...args) => {
      const head = git('rev-parse', HISTORY_REF);
      git('update-ref', HISTORY_REF, git('rev-parse', `${HISTORY_REF}~1`));
      try {
        return await ports.runEngine(...args);
      } finally {
        git('update-ref', HISTORY_REF, head);
      }
    },
  };
}

describe('the history ref moved after the pins are judged', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('runs a later stop against the head the pins judged, so a rewind during the run is no pass', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstStopRegression(pins);
    const raced = await stop(pins, 's1', rewoundDuringRun);
    expect(raced.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
    expect(raced.affected).toEqual(['other']);
    expect(raced.scanned).toEqual(['other', 'home']);
    const block = blockOf(raced.stdout);
    expect(block.decision).toBe('block');
    expect(block.reason).toMatch(/REGRESSION/u);
  });

  it('runs the first stop against the head the pins recorded, so a rewind during the run is no pass', async () => {
    const pins = memoryPinStore();
    await setUp();
    state.drafts = TWO_DIALOGS;
    const raced = await stop(pins, 's1', rewoundDuringRun);
    expect(raced.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
    expect(raced.affected).toEqual(['other']);
    expect(raced.scanned).toEqual(['other', 'home']);
    const block = blockOf(raced.stdout);
    expect(block.decision).toBe('block');
    expect(block.reason).toMatch(/REGRESSION/u);
  });

  it('checks a stored receipt against the head the pins judged, not the ref as it is later', async () => {
    await setUp();
    state.drafts = TWO_DIALOGS;
    const head = git('rev-parse', HISTORY_REF);
    const older = git('rev-parse', `${HISTORY_REF}~1`);
    // A check run while the ref is rewound mints a receipt that binds the older head.
    git('update-ref', HISTORY_REF, older);
    expect((await check()).code).toBe(0);
    git('update-ref', HISTORY_REF, head);
    // The pins of the first stop record the honest head. The ref is rewound again after that, before
    // the stored receipt is checked.
    const raced = await stop(memoryPinStore(), 's1', (ports) => ({
      ...ports,
      findStartingCommit: async () => {
        const start = await ports.findStartingCommit?.();
        git('update-ref', HISTORY_REF, older);
        if (start === undefined) throw new Error('the ports find no starting commit');
        return start;
      },
    }));
    expect(raced.stderr).not.toContain(FAST_PATH);
    expect(raced.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
    expect(raced.affected).toEqual(['other']);
    expect(raced.scanned).toEqual(['other', 'home']);
    expect(blockOf(raced.stdout).reason).toMatch(/REGRESSION/u);
  });

  it('fails the run, with no verdict, when a guarded path has the history pin name', async () => {
    // The pins then hold a hash of both texts, with no head the run can read back.
    await setUp(true, [HISTORY_PIN]);
    state.drafts = ONE_DIALOG;
    const first = await stop(memoryPinStore());
    expect(first.stdout + first.stderr).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
    expect(first.stderr).toContain(RUN_DID_NOT_FINISH);
    expect(first.stderr).toMatch(/guardedPaths/u);
  });
});

describe('a damaged record during a session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('fails the run when a record blob is overwritten in a loose object', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstStopRegression(pins);
    await forgeRecordBlob();
    await expectRunFailed(pins);
  });

  it('fails the run when a record blob is overwritten in a pack', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstStopRegression(pins);
    await forgeRecordBlob();
    // git repack copies the loose object's bytes into the pack under the same id, and prune-packed
    // removes the loose copy, so the forged bytes now live only in the pack.
    git('repack', '-a', '-d', '-q');
    git('prune-packed');
    expect(git('count-objects', '-v')).toMatch(/^count: 0$/mu);
    await expectRunFailed(pins);
  });

  it('fails the run when a record names an object of another type', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstStopRegression(pins);
    await forgeObject(git('rev-parse', `${HISTORY_REF}:${MONTH}`), 'tree', Buffer.alloc(0));
    await expectRunFailed(pins);
  });
});

describe('honest history during a session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('does not block when a fetch brings in a new record', async () => {
    const pins = memoryPinStore();
    await setUp();
    await firstStopRegression(pins);
    fetchHistory(await upstreamWithRecord(false));
    await expectRegressionNoDrift(pins);
    // The pins now name the new head, so a rewind to the head of the first stop is drift.
    git('update-ref', HISTORY_REF, git('rev-parse', `${HISTORY_REF}~1`));
    await expectHistoryDrift(pins);
  });

  it('does not block when the history is fetched for the first time during the session', async () => {
    const pins = memoryPinStore();
    await setUp(false);
    state.drafts = TWO_DIALOGS;
    const first = await stop(pins);
    expect(first.stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
    fetchHistory(await upstreamWithRecord(true));
    await expectRegressionNoDrift(pins);
  });

  it('does not block, and reads as before, with no history at all', async () => {
    const pins = memoryPinStore();
    await setUp(false);
    state.drafts = TWO_DIALOGS;
    expect((await stop(pins)).stderr).toMatch(/^No new accessibility barriers found by automated checks\./mu);
    const next = await stop(pins);
    expect(next.stdout + next.stderr).not.toMatch(/drift/u);
    expect(next.stderr).toContain(FAST_PATH);
    expect(Object.keys(JSON.parse([...pins.files.values()][0] ?? '{}') as object)).toContain(HISTORY_PIN);
  });
});

describe('receipts and usabl check', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('does not answer a new session from a receipt minted before the history was rewound', async () => {
    await setUp();
    state.drafts = ONE_DIALOG;
    expect((await check()).code).toBe(0);
    expect((await stop(memoryPinStore(), 's1')).stderr).toContain(FAST_PATH);
    git('update-ref', HISTORY_REF, git('rev-parse', `${HISTORY_REF}~1`));
    const fresh = await stop(memoryPinStore(), 's2');
    expect(fresh.stderr).not.toContain(FAST_PATH);
    expect(fresh.affected).toEqual(['other']);
    expect(fresh.scanned).toEqual(['other', 'home']);
  });

  it('fails usabl check with exit 4 and no verdict when a record blob is overwritten', async () => {
    await setUp();
    state.drafts = TWO_DIALOGS;
    expect((await check()).code).toBe(1);
    await forgeRecordBlob();
    const damaged = await check();
    expect(damaged.code).toBe(4);
    expect(damaged.text).not.toMatch(/^(?:No new accessibility barriers found by automated checks\.|Stored run record \(exit 0)/mu);
    expect(damaged.text).toMatch(/debt history/u);
    expect(damaged.text).toMatch(/git fsck/u);
  });

  it('fails usabl check with exit 4 when the history ref names a commit git cannot find', async () => {
    await setUp();
    state.drafts = TWO_DIALOGS;
    const id = git('rev-parse', HISTORY_REF);
    await rm(objectFile(id), { force: true });
    expect((await check()).code).toBe(4);
  });

  it('says a local run cannot tell a deleted history ref from one never fetched', async () => {
    await setUp();
    state.drafts = TWO_DIALOGS;
    git('update-ref', '-d', HISTORY_REF);
    const deleted = await check();
    // The stated limit: with no pins, a local check cannot see the deletion. CI reads the fetched ref.
    expect(deleted.code).toBe(0);
    expect(deleted.text).toMatch(/cannot tell a deleted history ref from one that was never fetched/u);
    expect(deleted.text).toMatch(/CI reads the history ref it fetches/u);
  });
});
