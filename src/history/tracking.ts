/**
 * The floor a run is judged against, and the debt counts the run reports.
 *
 * A pull request is judged against the base commit's floor, minus every fix the history confirmed
 * on main up to the base commit. When tracking is off for any reason, the floor is the committed
 * floor, unchanged, and the counts say tracking is off and why.
 *
 * This unit folds and counts. It must never decide a verdict.
 */
import type { DebtStatus, EvidenceFloor, FloorHeadroom, HistoryReader } from '../contracts/index.js';
import { TRUNCATED_WALK_RULE } from '../gate/index.js';
import { FLOOR_VERSION } from '../primitives/identity.js';
import { off, readHistory, type HistoryRead } from './read.js';
import { trackDebt, type TrackedIdentity } from './track.js';

export interface DebtTracking {
  // The floor as committed.
  floor: EvidenceFloor;
  // The floor the run is judged against. The committed floor when tracking is off.
  effectiveFloor: EvidenceFloor;
  read: HistoryRead;
  // Per identity, when tracking is on. Empty when it is off.
  identities: TrackedIdentity[];
}

/**
 * Thrown when the history branch exists and cannot be read: a damaged or missing object, a file
 * that is not a file, or a record that does not parse. The run then has no verdict (exit 4).
 */
export class HistoryUnreadableError extends Error {
  override name = 'HistoryUnreadableError';
}

/**
 * The floor a run is judged against, and what the history said.
 *
 * A history that exists and cannot be read throws HistoryUnreadableError, unless `unreadable` is
 * 'off', as `usabl debt` asks. Turning tracking off there gave back every slot the history had
 * closed, so an agent that overwrote one record object in .git/objects, or appended a record that
 * does not parse, made a regression read as carried debt. Only a history that does not exist, a
 * base usabl cannot resolve, and an old floor turn tracking off.
 *
 * A floor from before row keys (version 1 or 2) is not tracked. Its collapsed entries count rows
 * together, so an observation there cannot say which row was fixed, and the gate already asks for a
 * new baseline when such a floor meets a keyed row.
 */
export async function loadDebtTracking(
  reader: HistoryReader | undefined,
  floor: EvidenceFloor,
  baseRef: string,
  options: { unreadable?: 'fail' | 'off' } = {},
): Promise<DebtTracking> {
  const read = await readHistory(reader, baseRef);
  if (read.kind === 'off' && read.cause === 'unreadable' && options.unreadable !== 'off') {
    throw new HistoryUnreadableError(unreadableMessage(reader?.ref ?? 'the history ref', read.detail));
  }
  if (read.kind === 'off') return { floor, effectiveFloor: floor, read, identities: [] };
  if (floor.version < FLOOR_VERSION && floor.entries.length > 0) {
    return { floor, effectiveFloor: floor, read: off('old-floor', read.head), identities: [] };
  }
  const track = trackDebt(floor, read.records);
  return { floor, effectiveFloor: track.floor, read, identities: track.identities };
}

// What happened, what it means, and what to do. The detail is text usabl wrote or a parser
// refusal that names a file, a line, and a field, never a value read from a record.
function unreadableMessage(ref: string, detail: string | null): string {
  return (
    `The debt history at ${ref} could not be read (${detail ?? 'no reason given'}). Its records say which fixes ` +
    'main confirmed, so usabl cannot tell which accessibility barriers the floor still accepts, and this run has no ' +
    'verdict. CI reads the history ref it fetches. Run git fsck to find a damaged object, then fetch the history ' +
    'again with git fetch origin +refs/heads/usabl/history:refs/remotes/origin/usabl/history. If the record on the ' +
    'branch itself is bad, fix or remove it there, or delete the usabl/history branch so the next scan of main ' +
    'starts a new history.'
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

function total(counts: readonly number[]): number {
  return counts.reduce((sum, count) => sum + count, 0);
}

// The accessibility barriers a floor accepts. An entry an earlier version wrote for a keyboard walk
// that was cut short is not one: the gate reads it as a gap that asks for the floor to be
// rewritten, so it is left out of every debt count.
function barrierCount(floor: EvidenceFloor): number {
  return total(floor.entries.filter((entry) => entry.rule !== TRUNCATED_WALK_RULE).map((entry) => entry.count));
}

/**
 * The counts a run reports about its debt. `headroom` is the gate's own floorHeadroom, computed
 * against the effective floor, so what it calls fewer than accepted is what this run fixed of the
 * debt it accepted. `now` is the run's clock value, so the ages are the same for the same date.
 */
export function debtStatusOf(tracking: DebtTracking, headroom: readonly FloorHeadroom[], now: string): DebtStatus {
  const floorBarriers = barrierCount(tracking.floor);
  const acceptedBarriers = barrierCount(tracking.effectiveFloor);
  const fixedThisRun = Math.min(acceptedBarriers, total(headroom.map((entry) => Math.max(0, entry.recorded - entry.observed))));
  const nowMs = Date.parse(now);
  let oldestOpenDays: number | null = null;
  let intermittent = 0;
  for (const identity of tracking.identities) {
    if (identity.accepted === 0 || identity.entry.rule === TRUNCATED_WALK_RULE) continue;
    if (identity.state === 'intermittent') intermittent += identity.accepted;
    if (identity.firstSeen === null || !Number.isFinite(nowMs)) continue;
    const days = Math.max(0, Math.floor((nowMs - Date.parse(identity.firstSeen)) / DAY_MS));
    oldestOpenDays = oldestOpenDays === null ? days : Math.max(oldestOpenDays, days);
  }
  const read = tracking.read;
  return {
    tracking: read.kind === 'on' ? 'on' : 'off',
    off: read.kind === 'off' ? { cause: read.cause, detail: read.detail } : null,
    historyHead: read.head,
    floorBarriers,
    acceptedBarriers,
    confirmedFixed: floorBarriers - acceptedBarriers,
    fixedThisRun,
    remaining: acceptedBarriers - fixedThisRun,
    oldestOpenDays,
    intermittent,
  };
}
