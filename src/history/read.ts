/**
 * Reads the debt history for a run.
 *
 * The history is read through an injected HistoryReader, as git objects at the fetched history
 * branch, never from a working tree, so a pull request cannot write its own history. Only records
 * written at the base commit or one of its ancestors apply: a pull request is judged against the
 * base commit's floor, minus the fixes confirmed on main up to the base commit.
 *
 * A missing history, one usabl cannot read, or any failure while reading is an `off` result with
 * its cause, never a throw. For a missing history the caller judges against the floor as
 * committed, which is the behavior of a run without history, and says automatic tracking is off
 * and why. A history that exists and cannot be read is `unreadable`, with a detail that names the
 * file or the object; see loadDebtTracking for what a run does with it.
 *
 * This unit reads. It must never decide a verdict.
 */
import type { DebtTrackingOff, HistoryReader } from '../contracts/index.js';
import { MissingCommitError, MissingObjectError, ObjectMismatchError } from '../deps/worktree.js';
import { HistoryObjectError, HistoryRefusedError, isHistoryFile, parseHistoryFile, type HistoryRecord } from './record.js';

/**
 * The records that apply at the tip of the trusted branch, read with the base's. `not-judged` when
 * they could not be read there; the records at the base are then the ones a read without the tip
 * gives, and `detail` says what failed.
 */
export type TipRead =
  | { kind: 'judged'; commit: string; records: HistoryRecord[] }
  | { kind: 'not-judged'; commit: string; detail: string };

export type HistoryRead =
  | { kind: 'off'; cause: DebtTrackingOff; detail: string | null; head: string | null }
  | { kind: 'on'; head: string; base: string; records: HistoryRecord[]; tip?: TipRead };

const SHALLOW_DETAIL =
  'this clone is shallow, so git cannot list every commit of main and usabl cannot tell which history records ' +
  'apply. Fetch the full history with git fetch --unshallow, or check out with fetch-depth: 0.';

const SHALLOW_UNKNOWN_DETAIL =
  'the history reader could not tell whether this clone is shallow, so usabl cannot tell which history records ' +
  'apply. Read the history with a reader that answers isShallow, in a full clone.';

export function off(cause: DebtTrackingOff, head: string | null, detail: string | null = null): HistoryRead {
  return { kind: 'off', cause, detail, head };
}

/**
 * The records that apply to a run whose base is `baseRef`, oldest first. Never throws: every
 * failure is an `off` result with its cause.
 *
 * With `mainTip`, the tip of the trusted branch, the result also carries the records that apply
 * there, as `tip`. The history is read once. The walk starts at the tip, and the records at the base
 * are those at the tip minus the ones on commits main gained after the base, which git lists. That
 * holds only when the base is an ancestor of the tip, so the walk also looks for the base, and when
 * it is not found the base is walked on its own, as without a tip. A failure while reading at the tip
 * never fails the read: the tip is `not-judged`, and the base is read as without a tip.
 */
export async function readHistory(reader: HistoryReader | undefined, baseRef: string, mainTip?: string): Promise<HistoryRead> {
  if (reader === undefined) return off('no-reader', null);
  let head: string | null;
  try {
    head = await reader.resolveCommit(reader.ref);
  } catch (err) {
    return off('unreadable', null, readFailure(err) ?? `git could not resolve ${reader.ref}`);
  }
  if (head === null) return off('no-history', null);

  // A shallow clone cannot list every commit of main, so records on commits past its cut would not
  // apply, and the run would still say tracking is on. Without them, two absences can release debt
  // that an older record would have marked intermittent. So tracking is off, with its own cause. It
  // is checked before the base, because a shallow clone can also lack the base. The run does not
  // fall back to the committed floor quietly: the gate gets a gap for any finding that floor
  // accepts (see historyUnappliedReason in tracking.ts). CI checks out with fetch-depth 0. A reader
  // that cannot answer is read as shallow, never as a full clone: a wrapper that dropped the method
  // made the CI judge and the Stop hook read a cut history as complete. A failed answer is unreadable.
  if (reader.isShallow === undefined) return off('shallow', head, SHALLOW_UNKNOWN_DETAIL);
  try {
    if ((await reader.isShallow()) === true) return off('shallow', head, SHALLOW_DETAIL);
  } catch (err) {
    return off('unreadable', head, readFailure(err) ?? 'git could not tell whether this clone is shallow');
  }

  let base: string | null;
  try {
    base = await reader.resolveCommit(baseRef);
  } catch {
    base = null;
  }
  if (base === null) return off('no-base', head);

  const records: HistoryRecord[] = [];
  try {
    const files = (await reader.listFiles(head)).filter(isHistoryFile).sort();
    for (const file of files) {
      const text = await reader.readFile(head, file);
      if (text === null) return off('unreadable', head, `${file} is listed but could not be read`);
      records.push(...parseHistoryFile(text, file));
    }
    const commits = [...new Set(records.map((record) => record.commit))];
    if (mainTip === undefined) {
      const applies = await ancestorsAmong(reader, commits, base);
      return { kind: 'on', head, base, records: records.filter((record) => applies.has(record.commit)) };
    }
    const atTip = await readAtTip(reader, commits, base, mainTip);
    const applies = atTip.atBase ?? (await ancestorsAmong(reader, commits, base));
    return { kind: 'on', head, base, records: records.filter((record) => applies.has(record.commit)), tip: tipRead(atTip, records) };
  } catch (err) {
    if (err instanceof HistoryRefusedError) return off('unreadable', head, err.message);
    return off('unreadable', head, readFailure(err) ?? `git could not read ${reader.ref}`);
  }
}

interface AtTip {
  // The tip as a commit id, or the name given when it did not resolve.
  commit: string;
  // The record commits at the tip, or the reason they could not be read.
  applies: Set<string> | { failed: string };
  // The record commits at the base, when the walk from the tip gave them. Null means walk the base.
  atBase: Set<string> | null;
}

/**
 * The record commits that apply at the tip, and at the base when the base is on the tip's line. A
 * failure is kept as the reason, never thrown, so the base is still read as without a tip.
 */
async function readAtTip(reader: HistoryReader, commits: string[], base: string, mainTip: string): Promise<AtTip> {
  let tip: string | null;
  try {
    tip = await reader.resolveCommit(mainTip);
  } catch (err) {
    return { commit: mainTip, applies: { failed: readFailure(err) ?? `git could not resolve ${mainTip}` }, atBase: null };
  }
  if (tip === null) return { commit: mainTip, applies: { failed: `git has no commit ${mainTip}` }, atBase: null };
  try {
    // The base is looked for too, so the walk tells whether it is on the tip's line.
    const found = await ancestorsAmong(reader, [...new Set([...commits, base])], tip);
    const applies = new Set(commits.filter((commit) => found.has(commit)));
    if (!found.has(base) || reader.commitsAfter === undefined) return { commit: tip, applies, atBase: null };
    const gained = await reader.commitsAfter(tip, base);
    return { commit: tip, applies, atBase: new Set([...applies].filter((commit) => !gained.has(commit))) };
  } catch (err) {
    return { commit: tip, applies: { failed: readFailure(err) ?? `git could not walk main from ${tip}` }, atBase: null };
  }
}

function tipRead(atTip: AtTip, records: HistoryRecord[]): TipRead {
  const applies = atTip.applies;
  return applies instanceof Set
    ? { kind: 'judged', commit: atTip.commit, records: records.filter((record) => applies.has(record.commit)) }
    : { kind: 'not-judged', commit: atTip.commit, detail: applies.failed };
}

// The record commits on the base's line. A reader that answers for many commits walks main once and
// stops once it has found them all; any other is asked one commit at a time.
async function ancestorsAmong(reader: HistoryReader, commits: string[], base: string): Promise<Set<string>> {
  if (reader.ancestorsAmong !== undefined) return reader.ancestorsAmong(commits, base);
  const found = new Set<string>();
  for (const commit of commits) {
    if (await reader.isAncestor(commit, base)) found.add(commit);
  }
  return found;
}

/**
 * The reason a checked read gives, for an error whose text usabl wrote: it names the object or the
 * file and what to run, and never holds text read from the repository's files. Null for any other.
 */
export function readFailure(err: unknown): string | null {
  const known =
    err instanceof ObjectMismatchError ||
    err instanceof MissingObjectError ||
    err instanceof MissingCommitError ||
    err instanceof HistoryObjectError;
  return known ? err.message : null;
}
