/**
 * The session pins carry the debt history head under one name: the commit origin/usabl/history
 * names at the first stop of a session, or "none". A later head is drift unless it is the pinned
 * head or a descendant of it whose history files still hold every record the pinned head held. Each
 * commit on the way is read from objects checked against their ids, never from parents as git
 * stores them, and past MAX_HISTORY_WALK commits the walk stops and reads as drift.
 *
 * Real git in a temporary folder and the real history reader. The guarded files come from the fake
 * git reader, so only the history pin moves.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Deps, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeHistoryGit } from '../../src/history/git.js';
import { computeSessionPins, diffSessionPins, pinnedHistoryHead, type SessionPins } from '../../src/trust/guard.js';
import { HISTORY_HEAD_NAME, MAX_HISTORY_WALK } from '../../src/trust/history-pin.js';

const config: UsablConfig = {
  appBaseUrl: 'https://app.example.test',
  uiFileGlobs: ['src/**/*.tsx'],
  discovery: { routerFile: 'src/router.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};
const headContents = { 'usabl.config.json': '{"guardedPaths":["usabl.config.json"]}' };
const REF = 'refs/remotes/origin/usabl/history';

let repo = '';

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
  }).trim();
}

function gitInput(input: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'ignore'] }).trim();
}

function deps(over: Partial<Deps> = {}): Deps {
  return { ...makeFakeDeps({ headContents, files: headContents }), history: makeHistoryGit({ cwd: repo }), ...over };
}

function firstPins(over: Partial<Deps> = {}, guardedPaths = config.guardedPaths): Promise<SessionPins> {
  return computeSessionPins(deps(over), { ...config, guardedPaths }, { previous: null });
}

function laterPins(previous: SessionPins, over: Partial<Deps> = {}, guardedPaths = config.guardedPaths): Promise<SessionPins> {
  return computeSessionPins(deps(over), { ...config, guardedPaths }, { previous });
}

/** The drift the later stop sees against the pins of the first stop. */
async function driftAfter(previous: SessionPins): Promise<string[]> {
  return diffSessionPins(previous, await laterPins(previous));
}

/** A history commit on top of `parent` (or a root commit) whose month file holds these lines. */
function historyCommit(parent: string | null, lines: string[]): string {
  const blob = gitInput(`${lines.join('\n')}\n`, 'hash-object', '-w', '--stdin');
  const tree = gitInput(`100644 blob ${blob}\t2026-11.jsonl\n`, 'mktree');
  return git('commit-tree', tree, ...(parent === null ? [] : ['-p', parent]), '-m', 'usabl history: scan');
}

async function forgeObject(id: string, type: string, content: Buffer): Promise<void> {
  const path = join(repo, '.git/objects', id.slice(0, 2), id.slice(2));
  await chmod(path, 0o644);
  await writeFile(path, deflateSync(Buffer.concat([Buffer.from(`${type} ${String(content.length)}\0`), content])));
}

let first = '';
let second = '';

beforeEach(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-history-pin-unit-')));
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  first = historyCommit(null, ['one']);
  second = historyCommit(first, ['one', 'two']);
  git('update-ref', REF, second);
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('the history head pin', () => {
  it('adds one pin, which names the head and changes nothing else', async () => {
    const pins = await firstPins();
    const without = await computeSessionPins(makeFakeDeps({ headContents, files: headContents }), config, { previous: null });
    expect(Object.keys(pins).filter((name) => !(name in without))).toEqual([HISTORY_HEAD_NAME]);
    for (const name of Object.keys(without)) expect(pins[name]).toBe(without[name]);
    expect(pins[HISTORY_HEAD_NAME]).toMatch(new RegExp(`^v4:[0-9a-f]{64}:${second}:${second}$`, 'u'));
    expect(await driftAfter(pins)).toEqual([]);
  });

  it('adds no pin when the run has no history reader', async () => {
    const pins = await computeSessionPins(makeFakeDeps({ headContents, files: headContents }), config, { previous: null });
    expect(Object.keys(pins)).not.toContain(HISTORY_HEAD_NAME);
  });

  it('pins "none" when the ref does not exist, and none again is not drift', async () => {
    git('update-ref', '-d', REF);
    const pins = await firstPins();
    expect(pins[HISTORY_HEAD_NAME]).toMatch(/^v4:[0-9a-f]{64}:none:none$/u);
    expect(await driftAfter(pins)).toEqual([]);
  });

  it('reads a ref that appears after "none" as no drift, and pins the new head', async () => {
    git('update-ref', '-d', REF);
    const pins = await firstPins();
    git('update-ref', REF, second);
    const next = await laterPins(pins);
    expect(diffSessionPins(pins, next)).toEqual([]);
    git('update-ref', REF, first);
    expect(await driftAfter(next)).toEqual([HISTORY_HEAD_NAME]);
  });

  it('reads a descendant that appends a record as no drift', async () => {
    const pins = await firstPins();
    git('update-ref', REF, historyCommit(second, ['one', 'two', 'three']));
    expect(await driftAfter(pins)).toEqual([]);
  });

  it('reads a rewind, a deleted ref, and an unrelated head as drift', async () => {
    const pins = await firstPins();
    git('update-ref', REF, first);
    expect(await driftAfter(pins)).toEqual([HISTORY_HEAD_NAME]);
    git('update-ref', '-d', REF);
    expect(await driftAfter(pins)).toEqual([HISTORY_HEAD_NAME]);
    git('update-ref', REF, historyCommit(null, ['one', 'two']));
    expect(await driftAfter(pins)).toEqual([HISTORY_HEAD_NAME]);
  });

  it('reads a descendant that drops or changes a record as drift', async () => {
    const pins = await firstPins();
    git('update-ref', REF, historyCommit(second, ['one']));
    expect(await driftAfter(pins)).toEqual([HISTORY_HEAD_NAME]);
    git('update-ref', REF, historyCommit(second, ['one', 'TWO', 'three']));
    expect(await driftAfter(pins)).toEqual([HISTORY_HEAD_NAME]);
  });

  it('reads a merge on the way as drift', async () => {
    const pins = await firstPins();
    const side = historyCommit(null, ['one', 'two']);
    const tree = git('rev-parse', `${second}^{tree}`);
    git('update-ref', REF, git('commit-tree', tree, '-p', second, '-p', side, '-m', 'merge'));
    expect(await driftAfter(pins)).toEqual([HISTORY_HEAD_NAME]);
  });

  it('does not trust parents as stored: a forged commit that names the pinned head is drift', async () => {
    const pins = await firstPins();
    const older = historyCommit(null, ['one']);
    const body = git('cat-file', 'commit', older);
    await forgeObject(older, 'commit', Buffer.from(`${body.replace(/^tree ([0-9a-f]+)\n/u, `tree $1\nparent ${second}\n`)}\n`));
    // The precondition: git reads the forged parent.
    expect(git('rev-parse', `${older}^`)).toBe(second);
    await writeFile(join(repo, '.git', REF), `${older}\n`);
    expect(await driftAfter(pins)).toEqual([HISTORY_HEAD_NAME]);
  });

  it('reads a head commit git cannot read as drift at a later stop, and refuses it at the first', async () => {
    const pins = await firstPins();
    await forgeObject(second, 'commit', Buffer.from('tree 0000\n'));
    expect(await driftAfter(pins)).toEqual([HISTORY_HEAD_NAME]);
    await expect(firstPins()).rejects.toThrow(/git fsck/u);
  });

  it('stops the walk after MAX_HISTORY_WALK commits and reads the head past it as drift', async () => {
    const pins = await firstPins();
    // One fast-import process writes the chain of commits on top of the pinned head. A commit with
    // no file command keeps its parent's tree, so every record is kept; only the distance differs.
    const commands: string[] = [];
    for (let index = 1; index <= MAX_HISTORY_WALK + 1; index += 1) {
      const parent = index === 1 ? second : `:${String(index - 1)}`;
      commands.push(`commit refs/heads/chain\nmark :${String(index)}\ncommitter usabl <usabl@localhost> 0 +0000\ndata 4\nscan\nfrom ${parent}\n`);
    }
    gitInput(commands.join('\n'), 'fast-import', '--quiet');
    const chain = git('rev-list', '--max-count=2', 'refs/heads/chain').split('\n');
    expect(git('rev-list', '--count', `${second}..refs/heads/chain`)).toBe(String(MAX_HISTORY_WALK + 1));
    git('update-ref', REF, chain[1] ?? '');
    expect(await driftAfter(pins)).toEqual([]);
    git('update-ref', REF, chain[0] ?? '');
    expect(await driftAfter(pins)).toEqual([HISTORY_HEAD_NAME]);
  });

  it('pins the head now when the stored pins an older usabl wrote have no history pin', async () => {
    const older = await firstPins();
    delete older[HISTORY_HEAD_NAME];
    git('update-ref', REF, first);
    const next = await laterPins(older);
    expect(diffSessionPins(older, next)).toEqual([]);
    expect(next[HISTORY_HEAD_NAME]).toContain(`:${first}:${first}`);
  });

  it('reads a stored history pin that does not match its own hash as drift', async () => {
    const pins = await firstPins();
    const stored = pins[HISTORY_HEAD_NAME] ?? '';
    const forged = { ...pins, [HISTORY_HEAD_NAME]: stored.replace(`:${second}:${second}`, `:${first}:${first}`) };
    git('update-ref', REF, first);
    expect(diffSessionPins(forged, await laterPins(forged))).toEqual([HISTORY_HEAD_NAME]);
  });

  it('reads a stored pin equal to the drift value for "not a history pin" as drift', async () => {
    const pins = await firstPins();
    // The value a later stop pins when the stored history pin is not one: here, any other text.
    const notAHistoryPin = (await laterPins({ ...pins, [HISTORY_HEAD_NAME]: 'v4:not a history pin' }))[HISTORY_HEAD_NAME] ?? '';
    expect(notAHistoryPin).toMatch(/^v4:[0-9a-f]{64}$/u);
    const planted = { ...pins, [HISTORY_HEAD_NAME]: notAHistoryPin };
    git('update-ref', REF, historyCommit(null, ['one', 'two']));
    const next = await laterPins(planted);
    expect(next[HISTORY_HEAD_NAME]).toBe(notAHistoryPin);
    expect(diffSessionPins(planted, next)).toEqual([HISTORY_HEAD_NAME]);
  });

  it('gives back the head the pins judged, and none for pins that hold no history pin of their own', async () => {
    const pins = await firstPins();
    expect(pinnedHistoryHead(pins)).toBe(second);
    git('update-ref', REF, historyCommit(second, ['one', 'two', 'three']));
    const next = await laterPins(pins);
    expect(pinnedHistoryHead(next)).toBe(git('rev-parse', REF));
    git('update-ref', '-d', REF);
    expect(pinnedHistoryHead(await firstPins())).toBe('none');
    // A drift value, no history reader, and a guarded path of the same name give nothing back.
    expect(pinnedHistoryHead(await laterPins(next))).toBeNull();
    expect(pinnedHistoryHead(await computeSessionPins(makeFakeDeps({ headContents, files: headContents }), config, { previous: null }))).toBeNull();
    expect(pinnedHistoryHead(await firstPins({}, [...config.guardedPaths, HISTORY_HEAD_NAME]))).toBeNull();
  });

  it('keeps any change as drift when a guarded path has the same name', async () => {
    const guarded = [...config.guardedPaths, HISTORY_HEAD_NAME];
    const pins = await firstPins({}, guarded);
    git('update-ref', REF, historyCommit(second, ['one', 'two', 'three']));
    expect(diffSessionPins(pins, await laterPins(pins, {}, guarded))).toEqual([HISTORY_HEAD_NAME]);
  });
});
