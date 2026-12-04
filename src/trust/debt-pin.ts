/**
 * The accepted debt in the session pins, and the judgment of a later run's.
 *
 * Records on the debt history close slots in the accepted debt: the effective floor a run judges
 * with is the committed floor, lowered at each identity where main confirmed a fix. The history
 * head pin (history-pin.ts) catches a head that is rewound, rewritten, or loses a record. It does
 * not catch a record that stops applying while the head stays, for example when a .git/shallow file
 * or an overwritten main commit cuts the scanned commit off main's line, nor a forward record that
 * marks an identity intermittent and gives its full floor count back. Each of those raises the
 * count the floor accepts at an identity, so a new accessibility barrier there reads as carried
 * and a stop passes where CI blocks.
 *
 * So the Stop hook pins the accepted debt its run judged with: the hash of the committed floor and
 * the accepted count at each identity of the effective floor. A later stop compares the debt its
 * own run judged with against the pin. The debt kept the session when it is under the same floor
 * and no identity accepts more than the pin: a lower count is a fix CI confirmed. Everything else
 * is drift: a higher count, an identity the pin did not hold, another floor, or a pin or a debt that
 * cannot be read. Only records CI adds can raise a count honestly, by marking an identity
 * intermittent, and that blocks too; the person deletes the pin file when it was meant.
 *
 * This unit judges only. The Stop hook decides when to pin and what to say.
 */
import { createHash } from 'node:crypto';
import type { EvidenceFloor } from '../contracts/index.js';
import { floorHashOf } from '../history/record.js';
import { identityKey } from '../primitives/identity.js';
import { compareCodeUnits } from '../primitives/sortKey.js';

/** The name the accepted debt is pinned under. git never stores a path under .git. */
export const ACCEPTED_DEBT_NAME = '.git/usabl/accepted-debt';

/**
 * Pinned in place of the debt when the first stop of a session could not read it, for example
 * because the debt history could not be read. It is never a debt pin, so every later run judged
 * against it is drift, and the session cannot start with no debt pinned. It has the session pin
 * format's prefix, so the pins still read as current.
 */
export const ACCEPTED_DEBT_NOT_READ = 'v4:accepted-debt-not-read';

const LABEL = 'accepted debt';
const PIN = /^v4:([0-9a-f]{64}):([A-Za-z0-9+/]*={0,2})$/u;

/** What a pin holds: the committed floor's hash, and the accepted count per identity key. */
export interface AcceptedDebt {
  floor: string;
  counts: Map<string, number>;
}

// `v4:`, a hash of a fixed label and the text, then the text in base64, as the other session pins
// that carry facts are written. The text is JSON of short strings and whole numbers.
function pinOfText(text: string): string {
  const hash = createHash('sha256').update(`usabl session pin\n${text}`, 'utf8').digest('hex');
  return `v4:${hash}:${Buffer.from(text, 'utf8').toString('base64')}`;
}

/**
 * The pin for the debt a run judged with: `floor` as committed, and `effective`, the floor the gate
 * compared the run with. Identities are sorted by code unit, so the same debt always pins the same.
 * An entry with count 0 accepts nothing, so it is left out: an identity the pin does not hold
 * counts as zero when a later run is judged.
 */
export function acceptedDebtPin(floor: EvidenceFloor, effective: EvidenceFloor): string {
  const counts = effective.entries
    .filter((entry) => entry.count > 0)
    .map((entry): [string, number] => [identityKey(entry), entry.count])
    .sort((a, b) => compareCodeUnits(a[0], b[0]));
  return pinOfText(JSON.stringify([LABEL, floorHashOf(floor), counts]));
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * The debt a pin holds, or null when it is not an accepted debt pin that matches its own hash, or
 * its text is not in the exact shape acceptedDebtPin writes.
 */
export function readAcceptedDebt(stored: string | undefined): AcceptedDebt | null {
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
  if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== LABEL || typeof parsed[1] !== 'string') return null;
  const list: unknown = parsed[2];
  if (!Array.isArray(list)) return null;
  const counts = new Map<string, number>();
  let last: string | null = null;
  for (const item of list) {
    if (!Array.isArray(item) || item.length !== 2) return null;
    const [key, count] = item as unknown[];
    if (typeof key !== 'string' || !isCount(count)) return null;
    // Sorted and unique, as acceptedDebtPin writes them.
    if (last !== null && compareCodeUnits(last, key) >= 0) return null;
    counts.set(key, count);
    last = key;
  }
  return { floor: parsed[1], counts };
}

/** How a later run's debt compares with the pinned debt. */
export type DebtJudgment =
  | { kind: 'kept' }
  // The number of identities that accept more than the pin, counting ones the pin did not hold.
  | { kind: 'rose'; identities: number }
  | { kind: 'other-floor' }
  | { kind: 'unreadable'; which: 'pinned' | 'now' }
  // The first stop of the session could not read the debt, so nothing can be compared with it.
  | { kind: 'not-read-at-start' };

/**
 * Judges the debt a run judged with (`now`) against the pinned debt. Kept only when both read, the
 * floor is the same, and no identity accepts more than the pin, an identity the pin does not hold
 * counting as zero there. Every other answer is drift.
 */
export function judgeAcceptedDebt(pinned: string | undefined, now: string | undefined): DebtJudgment {
  if (pinned === ACCEPTED_DEBT_NOT_READ) return { kind: 'not-read-at-start' };
  const before = readAcceptedDebt(pinned);
  if (before === null) return { kind: 'unreadable', which: 'pinned' };
  const after = readAcceptedDebt(now);
  if (after === null) return { kind: 'unreadable', which: 'now' };
  if (before.floor !== after.floor) return { kind: 'other-floor' };
  let identities = 0;
  for (const [key, count] of after.counts) {
    if (count > (before.counts.get(key) ?? 0)) identities += 1;
  }
  return identities === 0 ? { kind: 'kept' } : { kind: 'rose', identities };
}
