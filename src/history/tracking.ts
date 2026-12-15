/**
 * The floor a run is judged against, and the debt counts the run reports.
 *
 * A pull request is judged against the base commit's floor, minus every fix the history confirmed
 * on main up to the base commit. When tracking is off for any reason, the floor is the committed
 * floor, unchanged, and the counts say tracking is off and why.
 *
 * This unit folds and counts. It must never decide a verdict.
 */
import type { DebtStatus, DebtTrackingOff, EvidenceFloor, FloorHeadroom, HistoryReader, MainTipDebt } from '../contracts/index.js';
import { TRUNCATED_WALK_RULE } from '../gate/index.js';
import { FLOOR_VERSION } from '../primitives/identity.js';
import { stricterFloor } from '../trust/stricter-floor.js';
import { off, readHistory, type HistoryRead } from './read.js';
import { GIVE_A_READER, READER_CANNOT_ANSWER, SHALLOW_UNKNOWN_DETAIL } from './shallow-text.js';
import { trackDebt, type TrackedIdentity } from './track.js';

export interface DebtTracking {
  // The floor as committed.
  floor: EvidenceFloor;
  // The floor the run is judged against. The committed floor when tracking is off.
  effectiveFloor: EvidenceFloor;
  read: HistoryRead;
  // Per identity, when tracking is on. Empty when it is off.
  identities: TrackedIdentity[];
  // The debt at the tip of the trusted branch, when the run was asked to judge it. Absent otherwise.
  mainTip?: MainTipDebt;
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
 * base usabl cannot resolve, an old floor, and a shallow clone turn tracking off. A shallow clone
 * also gives the gate a gap reason (historyUnappliedReason), so it never passes on the committed floor.
 *
 * A floor from before row keys (version 1 or 2) is not tracked. Its collapsed entries count rows
 * together, so an observation there cannot say which row was fixed, and the gate already asks for a
 * new baseline when such a floor meets a keyed row.
 *
 * `mainTip` is the tip of the trusted branch, given when the base is behind it. CI judges a pull
 * request against that tip, so it applies the fixes main confirmed up to it. The floor is then
 * lowered by those fixes too, from the same read of the history, and the effective floor is the
 * stricter of the two (see src/trust/stricter-floor.ts): it never accepts more than the floor at the
 * base, at any identity. When the history cannot be read at the tip, the floor is the base's, and
 * `mainTip` says the tip was not judged and why. With tracking off at the base, nothing lowers the
 * floor at the tip either.
 */
export async function loadDebtTracking(
  reader: HistoryReader | undefined,
  floor: EvidenceFloor,
  baseRef: string,
  options: { unreadable?: 'fail' | 'off'; mainTip?: string | undefined } = {},
): Promise<DebtTracking> {
  const mainTip = options.mainTip;
  const read = await readHistory(reader, baseRef, mainTip);
  if (read.kind === 'off' && read.cause === 'unreadable' && options.unreadable !== 'off') {
    throw new HistoryUnreadableError(unreadableMessage(reader?.ref ?? 'the history ref', read.detail));
  }
  // Nothing at the tip lowered the floor: there was no history to read there, or none was asked.
  const unlowered = mainTip === undefined ? {} : { mainTip: { commit: mainTip, judged: true, lowered: 0, detail: null } };
  if (read.kind === 'off') {
    const notJudged = mainTip === undefined ? undefined : tipNotJudged(read.cause, read.detail);
    const tip =
      mainTip === undefined || notJudged === undefined
        ? unlowered
        : { mainTip: { commit: mainTip, judged: false, lowered: 0, detail: notJudged } };
    return { floor, effectiveFloor: floor, read, identities: [], ...tip };
  }
  if (floor.version < FLOOR_VERSION && floor.entries.length > 0) {
    return { floor, effectiveFloor: floor, read: off('old-floor', read.head), identities: [], ...unlowered };
  }
  const track = trackDebt(floor, read.records);
  const tip = read.tip;
  if (tip === undefined) {
    return { floor, effectiveFloor: track.floor, read, identities: track.identities, ...unlowered };
  }
  if (tip.kind === 'not-judged') {
    return {
      floor,
      effectiveFloor: track.floor,
      read,
      identities: track.identities,
      mainTip: { commit: tip.commit, judged: false, lowered: 0, detail: tip.detail },
    };
  }
  const judged = stricterFloor(track.floor, trackDebt(floor, tip.records).floor);
  return {
    floor,
    effectiveFloor: judged.floor,
    read,
    identities: track.identities,
    mainTip: { commit: tip.commit, judged: true, lowered: judged.lowered, detail: null },
  };
}

// Why the tip of the trusted branch was not judged, for the causes where a history exists and could
// not be applied there. The other causes have no history to apply, so nothing at the tip was lowered.
const TIP_NOT_JUDGED: Partial<Record<DebtTrackingOff, string>> = {
  'no-base': 'usabl could not resolve the base commit for the debt history',
  shallow: 'this clone is shallow, so usabl could not tell which debt history records apply',
};

// A reader that cannot answer isShallow may be reading a full clone, where "this clone is shallow"
// is false and git fetch --unshallow fails, so the detail names the reader, as the gap reason does.
const TIP_READER_CANNOT_ANSWER =
  `${READER_CANNOT_ANSWER} Without that, usabl could not tell which debt history records apply at the tip of ` +
  `the trusted branch. ${GIVE_A_READER}`;

function tipNotJudged(cause: DebtTrackingOff, detail: string | null): string | undefined {
  if (cause === 'shallow' && detail === SHALLOW_UNKNOWN_DETAIL) return TIP_READER_CANNOT_ANSWER;
  return TIP_NOT_JUDGED[cause];
}

/**
 * The coverage gap reason the gate gets when a debt history exists and this run could not apply it,
 * or null when it read the history or there is none. Only a shallow clone gives one today. The run
 * then judges with the committed floor, which may still accept an accessibility barrier main
 * confirmed fixed, so a finding that floor accepts must not pass. See GateInput.debtHistoryUnapplied.
 *
 * The other causes stay as they were. With no history, or no reader, there are no records to apply.
 * An unreadable history fails the run. An old floor cannot be matched to the records at all, and
 * the gate already asks for a new baseline when it meets a keyed row. A base usabl cannot resolve
 * is how a library caller's run without git looks, so it stays a run without history.
 */
export function historyUnappliedReason(read: HistoryRead): string | null {
  if (read.kind !== 'off' || read.cause !== 'shallow') return null;
  // A reader that cannot answer isShallow may be reading a full clone, where git fetch --unshallow
  // fails, so the reason names the reader and what a library caller passes instead.
  if (read.detail === SHALLOW_UNKNOWN_DETAIL) {
    return (
      `${READER_CANNOT_ANSWER} Without that, usabl cannot tell which debt history records apply, so this run cannot ` +
      'tell whether the accessibility barriers it found that the evidence floor accepts are still accepted debt or ' +
      `new. ${GIVE_A_READER}`
    );
  }
  return (
    'This clone is shallow, so git cannot list every commit of main and usabl cannot tell which debt history ' +
    'records apply. Those records say which fixes main confirmed, so this run cannot tell whether the accessibility ' +
    'barriers it found that the evidence floor accepts are still accepted debt or new. Fetch the full history with ' +
    'git fetch --unshallow, or check out with fetch-depth: 0, then run usabl again.'
  );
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
    ...(tracking.mainTip === undefined ? {} : { mainTip: tracking.mainTip }),
  };
}
