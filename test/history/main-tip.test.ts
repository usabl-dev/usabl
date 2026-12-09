/**
 * The debt history read at the tip of the trusted branch as well as at the base commit, from one
 * read. CI judges a pull request against the tip of the trusted branch, so the records that apply
 * there are the ones CI applies. The records that apply at the base must stay exactly the ones a run
 * without the tip applies, so the floor a stop reports for the base does not change.
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HistoryReader } from '../../src/contracts/index.js';
import { appendRecord } from '../../src/history/append.js';
import { makeHistoryGit } from '../../src/history/git.js';
import { readHistory } from '../../src/history/read.js';
import { serializeRecord } from '../../src/history/record.js';
import { debtStatusOf, loadDebtTracking } from '../../src/history/tracking.js';
import { COMMIT_A, COMMIT_B, COMMIT_C, dialogAt, entryFor, floorOf, fullScreen, makeFakeHistory, recordOf } from './helpers.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const DIALOG = entryFor(dialogAt(1), 2);
const FLOOR = floorOf([DIALOG]);

function scan(count: number, commit: string, time: string) {
  return recordOf(FLOOR, [fullScreen('clusters', [[DIALOG, count]])], { commit, time, sourceTree: `tree-${commit.slice(0, 6)}` });
}

function lines(...records: ReturnType<typeof scan>[]): string {
  return records.map((record) => `${serializeRecord(record)}\n`).join('');
}

let repo = '';
let home = '';
const savedHome = process.env['HOME'];

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function commit(message: string, parents: string[]): string {
  return git('commit-tree', git('write-tree'), ...parents.flatMap((p) => ['-p', p]), '-m', message);
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-main-tip-history-home-')));
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n[gc]\n\tauto = 0\n');
  process.env['HOME'] = home;
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-main-tip-history-')));
  git('init', '-q', '-b', 'main');
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = savedHome;
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

/**
 * main: A, B, then M merges a side line S1 (from A), then C and D. X is a commit off main. Records sit
 * on every one of them, and on a commit this clone does not have.
 */
interface Ids {
  a: string;
  b: string;
  s1: string;
  m: string;
  c: string;
  d: string;
  x: string;
}

async function history(): Promise<Ids> {
  const a = commit('a', []);
  const b = commit('b', [a]);
  const s1 = commit('s1', [a]);
  const m = commit('m', [b, s1]);
  const c = commit('c', [m]);
  const d = commit('d', [c]);
  const x = commit('x', [b]);
  git('update-ref', 'refs/heads/main', d);
  const ids = { a, b, s1, m, c, d, x };
  const writer = makeHistoryGit({ cwd: repo, ref: 'usabl/history' });
  let day = 10;
  for (const id of [...Object.values(ids), 'e'.repeat(40)]) {
    const appended = await appendRecord(writer, serializeRecord(scan(1, id, `2026-11-${String(day)}T00:00:00.000Z`)));
    expect(appended.exitCode).toBe(0);
    day += 1;
  }
  git('update-ref', 'refs/remotes/origin/usabl/history', 'usabl/history');
  return ids;
}

function commitsOf(records: { commit: string }[]): string[] {
  return records.map((record) => record.commit);
}

describe('reading the history at the tip of the trusted branch', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('gives the base exactly the records a read without the tip gives, and the tip the records a read at the tip gives', async () => {
    const ids = await history();
    const reader = makeHistoryGit({ cwd: repo });
    for (const base of [ids.a, ids.b, ids.m, ids.c, ids.d]) {
      const both = await readHistory(reader, base, ids.d);
      const alone = await readHistory(makeHistoryGit({ cwd: repo }), base);
      const atTip = await readHistory(makeHistoryGit({ cwd: repo }), ids.d);
      expect(both.kind).toBe('on');
      if (both.kind !== 'on' || alone.kind !== 'on' || atTip.kind !== 'on') continue;
      expect(commitsOf(both.records)).toEqual(commitsOf(alone.records));
      expect(both.tip).toEqual({ kind: 'judged', commit: ids.d, records: atTip.records });
    }
  });

  it('turns tracking off in a clone whose .git/shallow file cuts main at C, and says why', async () => {
    // The cut drops the records on A, B, S1, and M while the status would still say on. Without
    // them two absences can release debt an older record would have marked intermittent.
    const ids = await history();
    await writeFile(join(repo, '.git/shallow'), `${ids.c}\n`);
    expect(await makeHistoryGit({ cwd: repo }).isShallow!()).toBe(true);
    for (const read of [
      await readHistory(makeHistoryGit({ cwd: repo }), ids.c, ids.d),
      await readHistory(makeHistoryGit({ cwd: repo }), ids.c),
      await readHistory(makeHistoryGit({ cwd: repo }), ids.d),
    ]) {
      expect(read).toMatchObject({ kind: 'off', cause: 'shallow' });
      expect(read.kind === 'off' ? read.detail : null).toContain('shallow');
    }
  });

  it('judges a tip that is not a descendant of the base on its own, and leaves the base as a read without it', async () => {
    const ids = await history();
    const both = await readHistory(makeHistoryGit({ cwd: repo }), ids.c, ids.x);
    const alone = await readHistory(makeHistoryGit({ cwd: repo }), ids.c);
    const atTip = await readHistory(makeHistoryGit({ cwd: repo }), ids.x);
    if (both.kind !== 'on' || alone.kind !== 'on' || atTip.kind !== 'on') throw new Error('history off');
    expect(commitsOf(both.records)).toEqual(commitsOf(alone.records));
    expect(both.tip).toEqual({ kind: 'judged', commit: ids.x, records: atTip.records });
  });

  it('reads the base as before and says the tip was not judged when the walk from the tip fails', async () => {
    const ids = await history();
    const real = makeHistoryGit({ cwd: repo });
    const failing: HistoryReader = {
      ...real,
      ref: real.ref,
      resolveCommit: (name) => real.resolveCommit(name),
      listFiles: (at) => real.listFiles(at),
      readFile: (at, path) => real.readFile(at, path),
      isAncestor: (c, of) => real.isAncestor(c, of),
      ancestorsAmong: (commits, of) => (of === ids.d ? Promise.reject(new Error('git rev-list exited 128')) : real.ancestorsAmong!(commits, of)),
    };
    const both = await readHistory(failing, ids.b, ids.d);
    const alone = await readHistory(makeHistoryGit({ cwd: repo }), ids.b);
    if (both.kind !== 'on' || alone.kind !== 'on') throw new Error('history off');
    expect(commitsOf(both.records)).toEqual(commitsOf(alone.records));
    expect(both.tip).toMatchObject({ kind: 'not-judged', commit: ids.d });
  });

  it('does not read the tip when none is given', async () => {
    const ids = await history();
    const read = await readHistory(makeHistoryGit({ cwd: repo }), ids.b);
    expect(read.kind === 'on' ? read.tip : 'off').toBeUndefined();
  });
});

describe('loadDebtTracking with the tip of the trusted branch', () => {
  // main: A then B then C. Two scans confirm the fix at C, after the base B.
  function store(records: string) {
    return makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1' },
      main: { [COMMIT_A]: [], [COMMIT_B]: [COMMIT_A], [COMMIT_C]: [COMMIT_B, COMMIT_A] },
      commits: { h1: { '2026-10.jsonl': records } },
    });
  }

  it('judges with the lower count the tip accepts, and says how many identities it lowered', async () => {
    const fake = store(lines(scan(1, COMMIT_C, '2026-10-01T00:00:00.000Z'), scan(1, COMMIT_C, '2026-10-02T00:00:00.000Z')));
    const atBase = await loadDebtTracking(fake.writer, FLOOR, COMMIT_B);
    expect(atBase.effectiveFloor.entries.map((e) => e.count)).toEqual([2]);
    const tracking = await loadDebtTracking(fake.writer, FLOOR, COMMIT_B, { mainTip: COMMIT_C });
    expect(tracking.effectiveFloor.entries.map((e) => e.count)).toEqual([1]);
    expect(tracking.mainTip).toEqual({ commit: COMMIT_C, judged: true, lowered: 1, detail: null });
    expect(debtStatusOf(tracking, [], '2026-10-03T00:00:00.000Z').mainTip).toEqual(tracking.mainTip);
  });

  it('keeps the floor of the base when the tip marks the identity intermittent', async () => {
    const fake = store(
      lines(
        scan(1, COMMIT_A, '2026-10-01T00:00:00.000Z'),
        scan(1, COMMIT_B, '2026-10-02T00:00:00.000Z'),
        { ...scan(2, COMMIT_C, '2026-10-03T00:00:00.000Z'), sourceTree: `tree-${COMMIT_B.slice(0, 6)}` },
      ),
    );
    const atBase = await loadDebtTracking(fake.writer, FLOOR, COMMIT_B);
    const tracking = await loadDebtTracking(fake.writer, FLOOR, COMMIT_B, { mainTip: COMMIT_C });
    expect(atBase.effectiveFloor.entries.map((e) => e.count)).toEqual([1]);
    expect(tracking.effectiveFloor.entries.map((e) => e.count)).toEqual([1]);
    expect(tracking.mainTip).toMatchObject({ judged: true, lowered: 0 });
  });

  it('leaves the floor as committed, and reports the tip as judged, when there is no history', async () => {
    const fake = makeFakeHistory({ main: { [COMMIT_B]: [COMMIT_A] } });
    const tracking = await loadDebtTracking(fake.writer, FLOOR, COMMIT_B, { mainTip: COMMIT_C });
    expect(tracking.effectiveFloor).toBe(FLOOR);
    expect(tracking.mainTip).toEqual({ commit: COMMIT_C, judged: true, lowered: 0, detail: null });
  });

  it('has no tip status without a tip', async () => {
    const fake = store(lines(scan(1, COMMIT_C, '2026-10-01T00:00:00.000Z')));
    const tracking = await loadDebtTracking(fake.writer, FLOOR, COMMIT_B);
    expect(tracking.mainTip).toBeUndefined();
    expect(debtStatusOf(tracking, [], '2026-10-03T00:00:00.000Z')).not.toHaveProperty('mainTip');
  });
});
