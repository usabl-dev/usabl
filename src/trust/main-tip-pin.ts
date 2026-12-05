/**
 * The tip of the trusted branch in the session pins, and the judgment of a later stop's tip.
 *
 * CI judges a pull request against the tip of the trusted branch. A stop on a branch that is behind
 * that tip judges the debt main confirmed there, and compares guarded policy with it, so the stop
 * blocks where CI would. Both checks read the tip from origin's branch in this clone. An agent that
 * moved that ref back after the first stop would make them judge an older tip, or none, and a later
 * stop would pass where CI blocks. So the first stop pins the tip, and whether it could compare
 * guarded policy with it, and every later stop judges its own tip against the pin.
 *
 * A fetch only moves the tip forward, so a tip the pinned one is an ancestor of is kept and pinned
 * again. Everything else is drift: a tip that moved back or was rewritten, a trusted branch that is
 * gone, a pin that cannot be read, and a stop that cannot compare policy with the tip when an earlier
 * stop of the session could. A session that could never compare it keeps going, and each stop says so.
 *
 * The pin also holds the session's start tip: the tip the stop that created the session pins found.
 * Every later pin carries it unchanged, and a tip first pinned at a later stop has none (null). A
 * guarded file the user merged in from the trusted branch is judged against the start tip (see
 * merge-drift.ts), never against a later tip, which a commit an agent wrote on top of it could be.
 *
 * This unit judges only. The Stop hook asks git whether one tip is an ancestor of the other, and
 * decides what to say.
 */
import { createHash } from 'node:crypto';

/** The name the tip is pinned under. git never stores a path under .git. */
export const MAIN_TIP_NAME = '.git/usabl/main-tip';

const LABEL = 'main tip';
const PIN = /^v4:([0-9a-f]{64}):([A-Za-z0-9+/]*={0,2})$/u;
// A full commit id, SHA-1 or SHA-256.
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/**
 * The tip a stop judged, whether it could compare guarded policy with it, and the session's start
 * tip, or null when the stop that created the session pins pinned no tip.
 */
export interface MainTip {
  commit: string;
  policyJudged: boolean;
  start: string | null;
}

// `v4:`, a hash of a fixed label and the text, then the text in base64, as the accepted debt pin.
function pinOfText(text: string): string {
  const hash = createHash('sha256').update(`usabl session pin\n${text}`, 'utf8').digest('hex');
  return `v4:${hash}:${Buffer.from(text, 'utf8').toString('base64')}`;
}

export function mainTipPin(tip: MainTip): string {
  return pinOfText(JSON.stringify([LABEL, tip.commit, tip.policyJudged, tip.start]));
}

/** The tip a pin holds, or null when it is not a main tip pin in the exact shape mainTipPin writes. */
export function readMainTipPin(stored: string | undefined): MainTip | null {
  const match = stored === undefined ? null : PIN.exec(stored);
  if (match === null) return null;
  const text = Buffer.from(match[2] ?? '', 'base64').toString('utf8');
  if (pinOfText(text) !== stored) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 4 || parsed[0] !== LABEL) return null;
  const [, commit, policyJudged, start] = parsed as unknown[];
  if (typeof commit !== 'string' || !COMMIT_ID.test(commit) || typeof policyJudged !== 'boolean') return null;
  if (start !== null && (typeof start !== 'string' || !COMMIT_ID.test(start))) return null;
  return { commit, policyJudged, start };
}

/**
 * The start tip for the tip a stop pins now. The stop that creates the session pins (`firstStop`)
 * sets it to the tip it found. Every later stop carries the stored one unchanged, so a stop that
 * pins a tip where the session had none, or whose stored pin cannot be read, gives null.
 */
export function startTipFor(pinned: string | undefined, commit: string, firstStop: boolean): string | null {
  if (firstStop) return commit;
  return readMainTipPin(pinned)?.start ?? null;
}

/** Why a later stop's tip does not keep the session. */
export type MainTipDrift = 'moved' | 'gone' | 'not-judged' | 'unreadable';

export type MainTipJudgment = { kind: 'kept' } | { kind: 'pin' } | { kind: 'drift'; cause: MainTipDrift };

/**
 * Judges this stop's tip (`now`, null when this stop found no trusted branch) against the pinned one.
 * `pinnedIsAncestor` is git's answer to whether the pinned tip is an ancestor of `now`, or null when
 * it was not asked or could not answer. `pin` means pin `now`: there was no pin yet, a fetch moved
 * the tip forward, or policy can now be compared where it could not before.
 */
export function judgeMainTip(pinned: string | undefined, now: MainTip | null, pinnedIsAncestor: boolean | null): MainTipJudgment {
  if (pinned === undefined) return now === null ? { kind: 'kept' } : { kind: 'pin' };
  const before = readMainTipPin(pinned);
  if (before === null) return { kind: 'drift', cause: 'unreadable' };
  if (now === null) return { kind: 'drift', cause: 'gone' };
  if (before.commit !== now.commit) {
    if (pinnedIsAncestor === null) return { kind: 'drift', cause: 'unreadable' };
    if (!pinnedIsAncestor) return { kind: 'drift', cause: 'moved' };
  }
  if (before.policyJudged && !now.policyJudged) return { kind: 'drift', cause: 'not-judged' };
  const same = before.commit === now.commit && before.policyJudged === now.policyJudged && before.start === now.start;
  return same ? { kind: 'kept' } : { kind: 'pin' };
}
