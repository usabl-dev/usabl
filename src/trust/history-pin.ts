/**
 * The debt history head in the session pins, and the judgment of a later head.
 *
 * Records on the usabl/history branch close slots in the accepted debt. A local agent can move the
 * local origin/usabl/history ref or write new commits, and a record that goes away gives its slot
 * back, so a new accessibility barrier at that identity reads as carried. The first stop of a
 * session pins the head. A later head keeps the session going only when it is the pinned head, or
 * the pinned head was "none", or it descends from the pinned head one parent at a time and still
 * holds every record the pinned head held: CI appends records and never removes one. Every other
 * head is drift: a ref that is gone, a rewind, a rewrite, a merge on the way, a record dropped or
 * changed, a commit that cannot be read, or a walk longer than MAX_HISTORY_WALK commits.
 *
 * Each commit on the walk is read from objects checked against their ids. git reads commit parents
 * as stored, so an overwritten commit could name the pinned head as its parent.
 *
 * This unit judges only. The pin format and the drift comparison are in guard.ts.
 */
import type { HistoryReader } from '../contracts/index.js';
import { isHistoryFile } from '../history/record.js';

/** The name the history head is pinned under. git never stores a path under .git. */
export const HISTORY_HEAD_NAME = '.git/usabl/history-head';

/** The pinned value when the history ref does not exist. */
export const NO_HISTORY = 'none';

/**
 * The most commits a later stop walks from the head back to the pinned head. Each scan of main
 * appends one, so this is far more than one session sees. Past it, the head reads as drift.
 */
export const MAX_HISTORY_WALK = 1000;

// The first read takes this many commits; each later read takes four times as many.
const FIRST_WINDOW = 16;

/**
 * The head of the history ref: its commit id, checked against the id, or NO_HISTORY when the ref
 * does not exist. Throws when the ref names a commit that cannot be read.
 */
export async function readHistoryHead(history: HistoryReader): Promise<string> {
  return (await history.resolveCommit(history.ref)) ?? NO_HISTORY;
}

/**
 * Whether `head` keeps the session's history: the pinned head itself, any head after "none", or a
 * descendant within MAX_HISTORY_WALK commits that still holds every record of the pinned head. Any
 * failure to read is false. `limit` is for tests.
 */
export async function historyKept(history: HistoryReader, pinned: string, head: string, limit = MAX_HISTORY_WALK): Promise<boolean> {
  if (pinned === head || pinned === NO_HISTORY) return true;
  if (head === NO_HISTORY) return false;
  try {
    return (await descends(history, head, pinned, limit)) && (await recordsKept(history, pinned, head));
  } catch {
    return false;
  }
}

// Walks from `head` through checked commits, one parent at a time, looking for `pinned`. A root
// commit, a merge, or more than `limit` steps ends the walk unfound.
async function descends(history: HistoryReader, head: string, pinned: string, limit: number): Promise<boolean> {
  const { commitParents, listCommits } = history;
  if (commitParents === undefined || listCommits === undefined) return false;
  let known = new Map<string, string[]>();
  let window = FIRST_WINDOW;
  let at = head;
  for (let step = 0; step < limit; step += 1) {
    let parents = known.get(at);
    if (parents === undefined) {
      // git lists the commits it would walk, which only says what to read. Each one is checked,
      // and only the parents its checked bytes name are followed.
      const listed = await listCommits.call(history, at, Math.min(window, limit - step + 1));
      known = await commitParents.call(history, [at, ...listed]);
      window *= 4;
      parents = known.get(at);
    }
    if (parents === undefined || parents.length !== 1) return false;
    at = parents[0] ?? '';
    if (at === pinned) return true;
  }
  return false;
}

// Every history file at the pinned head is still there at the head, and starts with what it held.
async function recordsKept(history: HistoryReader, pinned: string, head: string): Promise<boolean> {
  const now = new Set((await history.listFiles(head)).filter(isHistoryFile));
  for (const file of (await history.listFiles(pinned)).filter(isHistoryFile)) {
    if (!now.has(file)) return false;
    const before = await history.readFile(pinned, file);
    const after = await history.readFile(head, file);
    if (before === null || after === null || !after.startsWith(before)) return false;
  }
  return true;
}
