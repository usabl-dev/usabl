/**
 * A shallow clone that has a debt history branch, judged through the two paths that wrap the history
 * reader: the CI judge (`usabl check --trusted-ref`) and the Stop hook. git cannot list every commit
 * of main in a shallow clone, so usabl cannot tell which history records apply. A plain run ends as
 * a coverage gap there. Both wrapped paths read the history with their own reader, and a reader that
 * did not pass on the shallow question read the history cut at the shallow line as complete: a
 * change a full clone blocks verified, with a receipt.
 *
 * Real git in a temporary folder, the real CLI, the real Stop hook, and the real history reader.
 * buildDeps is replaced so no browser starts: the check runner returns the drafts each test sets.
 */
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DebtPolicyConfig, Deps, Draft, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { appendRecord } from '../../src/history/append.js';
import { makeHistoryGit } from '../../src/history/git.js';
import { serializeRecord } from '../../src/history/record.js';
import { RECEIPT_PATH } from '../../src/surfaces/receipt-store.js';
import { dialogAt, entryFor, floorOf, fullScreen, recordOf } from '../history/helpers.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const NOW = '2026-10-28T00:00:00.000Z';

const state = vi.hoisted(() => ({ drafts: [] as unknown[] }));

vi.mock('../../src/deps/build.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/build.js')>();
  const { makeHistoryGit: historyAt } = await import('../../src/history/git.js');
  return {
    ...original,
    buildDeps: async (_config: UsablConfig, options: { cwd?: string } = {}): Promise<Deps> => {
      const cwd = options.cwd ?? process.cwd();
      const fake = makeFakeDeps({ now: '2026-10-28T00:00:00.000Z' });
      return {
        ...fake,
        git: makeGitReader({ cwd }),
        fs: makeFsGlob({ cwd }),
        history: historyAt({ cwd }),
        checkRunner: {
          scan: async (screen) => {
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

// The floor accepts two dialogs at one identity on the other screen. Main saw one dialog there on
// 2026-09-01 (at A) and on 2026-10-20 (at B). Both records close the second slot, and the first one
// dates the debt. A shallow file at M cuts A off main's line, so only the record at B is on it.
const DIALOG = dialogAt(1, { screenId: 'other' });
const ENTRY = entryFor(DIALOG, 2);
const FLOOR = floorOf([ENTRY]);
const ONE_DIALOG = [DIALOG];
const TWO_DIALOGS = [DIALOG, dialogAt(2, { screenId: 'other' })];

const HISTORY_REF = 'refs/remotes/origin/usabl/history';
const SHALLOW_ADVICE = /git fetch --unshallow[\s\S]*fetch-depth: 0/u;

let repo = '';
let home = '';
let originalCwd = '';
let printed: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

async function write(path: string, text: string): Promise<void> {
  await mkdir(join(repo, path, '..'), { recursive: true });
  await writeFile(join(repo, path), text);
}

async function appendScan(commit: string, time: string): Promise<void> {
  const record = recordOf(FLOOR, [fullScreen('other', [[ENTRY, 1]])], { commit, time, sourceTree: `tree-${commit.slice(0, 7)}` });
  const appended = await appendRecord(makeHistoryGit({ cwd: repo, ref: 'usabl/history' }), serializeRecord(record));
  expect(appended.exitCode).toBe(0);
}

/**
 * main is A (config, floor, screens), then M and B. origin/usabl/history holds the two scans of
 * main. The feature branch starts at B and changes the other screen. With `shallow`, a .git/shallow
 * file names M, as a clone with a short depth leaves it.
 */
async function setUp(debtPolicy: DebtPolicyConfig | undefined, shallow: boolean): Promise<void> {
  git('init', '-q', '-b', 'main');
  await write('.gitignore', '.usabl/\n');
  await write('usabl.config.json', JSON.stringify(debtPolicy === undefined ? config : { ...config, debtPolicy }, null, 2) + '\n');
  await write('.usabl-evidence.json', JSON.stringify(FLOOR, null, 2) + '\n');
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
  await appendScan(a, '2026-09-01T00:00:00.000Z');
  await appendScan(b, '2026-10-20T00:00:00.000Z');
  git('update-ref', HISTORY_REF, 'usabl/history');
  git('switch', '-q', '-c', 'feature');
  await write('src/Other.tsx', 'export const Other = 2;\n');
  git('commit', '-q', '-am', 'change the other screen');
  if (shallow) {
    await writeFile(join(repo, '.git/shallow'), `${m}\n`);
    expect(git('rev-list', '--count', b)).toBe('2');
  }
}

async function check(...args: string[]): Promise<{ code: number; text: string }> {
  printed = [];
  const code = await main(['check', ...args]);
  return { code, text: printed.join('') };
}

async function stop(): Promise<{ decision: string | undefined; reason: string; text: string }> {
  const out: string[] = [];
  const decision: string[] = [];
  const ports = {
    ...makeStopHookRunnerPorts({ startDir: repo, env: {} }),
    pins: memoryPinStore(),
    stdoutWrite: async (text: string) => {
      decision.push(text);
    },
    stderrWrite: async (text: string) => {
      out.push(text);
    },
  };
  await runStopHookFromStdin(JSON.stringify({ session_id: 's1', stop_hook_active: false }), ports);
  const stdout = decision.join('');
  const block = stdout.trim() === '' ? {} : (JSON.parse(stdout) as { decision?: string; reason?: string });
  return { decision: block.decision, reason: block.reason ?? '', text: stdout + out.join('') };
}

async function receiptWritten(): Promise<boolean> {
  return access(join(repo, RECEIPT_PATH)).then(
    () => true,
    () => false,
  );
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-shallow-paths-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-shallow-paths-')));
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

// Policy on: one dialog, accepted debt first seen on 2026-09-01, so 57 days old on 2026-10-28 and
// past maxAgeDays. Cut at M, its age cannot be known. Policy off: two dialogs, and main confirmed the
// second slot fixed twice, so the second dialog is new. Cut at M, usabl cannot tell.
const CASES: Array<{ name: string; debtPolicy: DebtPolicyConfig | undefined; drafts: Draft[] }> = [
  { name: 'policy on with maxAgeDays, debt of unknown age on a touched screen', debtPolicy: { enforce: true, maxAgeDays: 30 }, drafts: ONE_DIALOG },
  { name: 'policy off, a finding the committed floor carries', debtPolicy: undefined, drafts: TWO_DIALOGS },
];

describe('the CI judge in a shallow clone with a debt history branch', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  for (const { name, debtPolicy, drafts } of CASES) {
    it(`blocks in a full clone (${name})`, async () => {
      state.drafts = drafts;
      await setUp(debtPolicy, false);
      const ran = await check('--trusted-ref', 'origin/main');
      expect(ran.code, ran.text).toBe(1);
    });

    it(`ends as the shallow clone gap, with no receipt (${name})`, async () => {
      state.drafts = drafts;
      await setUp(debtPolicy, true);
      const ran = await check('--trusted-ref', 'origin/main');
      expect(ran.text).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
      expect(ran.code, ran.text).toBe(3);
      expect(ran.text).toMatch(/This clone is shallow/u);
      expect(ran.text).toMatch(SHALLOW_ADVICE);
      expect(ran.text).not.toMatch(/^\s*receipt: /mu);
      expect(await receiptWritten()).toBe(false);
    });
  }
});

describe('the Stop hook in a shallow clone with a debt history branch', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  for (const { name, debtPolicy, drafts } of CASES) {
    it(`blocks in a full clone (${name})`, async () => {
      state.drafts = drafts;
      await setUp(debtPolicy, false);
      const stopped = await stop();
      expect(stopped.decision, stopped.text).toBe('block');
      expect(stopped.text).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
      // A gap blocks too, so this proves the full clone read the history: the block is the
      // regression, not the shallow clone gap, nor the gap for a reader that cannot say whether
      // the clone is shallow.
      expect(stopped.reason).not.toMatch(/clone is shallow/iu);
    });

    it(`ends as the shallow clone gap at the first stop, with no receipt (${name})`, async () => {
      state.drafts = drafts;
      await setUp(debtPolicy, true);
      const stopped = await stop();
      expect(stopped.text).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
      expect(stopped.decision, stopped.text).toBe('block');
      expect(stopped.reason).toMatch(/This clone is shallow/u);
      expect(stopped.reason).toMatch(SHALLOW_ADVICE);
      expect(await receiptWritten()).toBe(false);
    });
  }
});
