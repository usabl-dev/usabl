/**
 * The history reader reads the history branch from objects checked against their ids. git returns
 * an object as stored, so a record blob overwritten in .git/objects, loose or packed, read as other
 * records, and a ref that named a missing commit or an object of another type read as no history
 * at all. Each now stops the read with an error that names the object. A run judged against the
 * history fails (no verdict) instead of turning tracking off. No history at all stays tracking off.
 */
import { execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendRecord } from '../../src/history/append.js';
import { makeHistoryGit } from '../../src/history/git.js';
import { readHistory } from '../../src/history/read.js';
import { serializeRecord } from '../../src/history/record.js';
import { loadDebtTracking } from '../../src/history/tracking.js';
import { dialogAt, entryFor, floorOf, fullScreen, recordOf } from './helpers.js';

const ENTRY = entryFor(dialogAt(1), 2);
const FLOOR = floorOf([ENTRY]);
const REF = 'refs/remotes/origin/usabl/history';
const MONTH = '2026-11.jsonl';

let repo = '';

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

async function forgeObject(id: string, type: string, content: Buffer): Promise<void> {
  const path = join(repo, '.git/objects', id.slice(0, 2), id.slice(2));
  await chmod(path, 0o644);
  await writeFile(path, deflateSync(Buffer.concat([Buffer.from(`${type} ${String(content.length)}\0`), content])));
}

const reader = () => makeHistoryGit({ cwd: repo });

beforeEach(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-history-checked-')));
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  const commit = git('rev-parse', 'main');
  for (const time of ['2026-11-01T00:00:00.000Z', '2026-11-02T00:00:00.000Z']) {
    const record = recordOf(FLOOR, [fullScreen('clusters', [[ENTRY, 1]])], { commit, time });
    expect((await appendRecord(makeHistoryGit({ cwd: repo, ref: 'usabl/history' }), serializeRecord(record))).exitCode).toBe(0);
  }
  git('update-ref', REF, 'usabl/history');
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

/** The month file's blob forged to hold only its first record, which parses. */
async function forgeFirstRecordOnly(): Promise<void> {
  const id = git('rev-parse', `${REF}:${MONTH}`);
  await forgeObject(id, 'blob', Buffer.from(`${git('cat-file', 'blob', id).split('\n')[0] ?? ''}\n`));
  expect(git('cat-file', 'blob', id).split('\n')).toHaveLength(1);
}

async function expectRunFails(detail: RegExp): Promise<void> {
  const read = await readHistory(reader(), 'main');
  expect(read).toMatchObject({ kind: 'off', cause: 'unreadable' });
  expect(read.kind === 'off' ? read.detail : '').toMatch(detail);
  await expect(loadDebtTracking(reader(), FLOOR, 'main')).rejects.toThrow(/debt history/u);
}

describe('the history read from checked objects', () => {
  it('reads an honest history with both records, and confirms the fix', async () => {
    const tracking = await loadDebtTracking(reader(), FLOOR, 'main');
    expect(tracking.read).toMatchObject({ kind: 'on', head: git('rev-parse', REF) });
    expect(tracking.read.kind === 'on' ? tracking.read.records : []).toHaveLength(2);
    expect(tracking.effectiveFloor.entries[0]?.count).toBe(1);
  });

  it('refuses a record blob overwritten in a loose object', async () => {
    await forgeFirstRecordOnly();
    await expectRunFails(/git fsck/u);
  });

  it('refuses a record blob overwritten in a pack', async () => {
    await forgeFirstRecordOnly();
    git('repack', '-a', '-d', '-q');
    git('prune-packed');
    expect(git('count-objects', '-v')).toMatch(/^count: 0$/mu);
    await expectRunFails(/git fsck/u);
  });

  it('refuses a record whose object is of another type', async () => {
    await forgeObject(git('rev-parse', `${REF}:${MONTH}`), 'tree', Buffer.alloc(0));
    await expectRunFails(/is a tree, where a blob was named/u);
  });

  it('refuses a history file that is a folder', async () => {
    // The empty tree, from mktree with no input, stands where the month file was.
    const folder = git('mktree');
    const top = execFileSync('git', ['mktree'], { cwd: repo, encoding: 'utf8', input: `040000 tree ${folder}\t${MONTH}\n` }).trim();
    git('update-ref', REF, git('commit-tree', top, '-p', REF, '-m', 'scan'));
    await expectRunFails(/2026-11\.jsonl/u);
  });

  it('refuses a ref that names a commit git cannot find, or a tree', async () => {
    const head = git('rev-parse', REF);
    await rm(join(repo, '.git/objects', head.slice(0, 2), head.slice(2)));
    await expectRunFails(/cannot/u);
    git('update-ref', REF, git('rev-parse', 'main^{tree}'));
    await expectRunFails(/names a tree, not a commit/u);
  });

  it('refuses a history commit overwritten with other bytes', async () => {
    await forgeObject(git('rev-parse', REF), 'commit', Buffer.from(`tree ${git('rev-parse', 'main^{tree}')}\n\nforged\n`));
    await expectRunFails(/git fsck/u);
  });

  it('keeps tracking off, with no error, when there is no history ref', async () => {
    git('update-ref', '-d', REF);
    const tracking = await loadDebtTracking(reader(), FLOOR, 'main');
    expect(tracking.read).toMatchObject({ kind: 'off', cause: 'no-history' });
    expect(tracking.effectiveFloor).toEqual(FLOOR);
  });
});

describe('which records apply to the base', () => {
  it('reads the ancestry of the base from commits, not from a commit-graph file', async () => {
    // main gains two commits after the scanned one, so the records apply through the middle one.
    git('commit', '-q', '--allow-empty', '-m', 'middle');
    const middle = git('rev-parse', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'last');
    // A commit-graph written in a copy where the middle commit has no parent, then copied in. git
    // reads parents from that file before the commit objects.
    const copy = await realpath(await mkdtemp(join(tmpdir(), 'usabl-history-graph-')));
    try {
      await cp(join(repo, '.git'), join(copy, '.git'), { recursive: true });
      const body = git('cat-file', 'commit', middle).replace(/\nparent [0-9a-f]+/u, '');
      const object = join(copy, '.git/objects', middle.slice(0, 2), middle.slice(2));
      await chmod(object, 0o644);
      await writeFile(object, deflateSync(Buffer.concat([Buffer.from(`commit ${String(body.length + 1)}\0`), Buffer.from(`${body}\n`)])));
      execFileSync('git', ['-c', 'core.commitGraph=true', 'commit-graph', 'write', '--reachable'], { cwd: copy, stdio: 'ignore' });
      await mkdir(join(repo, '.git/objects/info'), { recursive: true });
      await cp(join(copy, '.git/objects/info/commit-graph'), join(repo, '.git/objects/info/commit-graph'));
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
    // The precondition: git, reading the file, no longer reaches the scanned commit from main.
    expect(git('rev-list', '--count', 'main')).toBe('2');
    const tracking = await loadDebtTracking(reader(), FLOOR, 'main');
    expect(tracking.read.kind === 'on' ? tracking.read.records : []).toHaveLength(2);
    expect(tracking.effectiveFloor.entries[0]?.count).toBe(1);
  });
});
