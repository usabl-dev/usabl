/**
 * The overdue debt policy's rule, owned by the gate.
 *
 * Accepted debt is overdue once the clock reaches its deadline. The deadlines are gate input, built
 * from the policy, the floor, and the debt history (src/history/policy.ts), and the gate compares
 * them with its own `now`, as it compares a waiver's expiry. So the same tree, floor, history, and
 * date give the same answer.
 *
 * Accepted overdue debt blocks on a screen the change is known to affect. It produces a warning
 * on other screens, including additional screens that usabl checks for shared code.
 *
 * An unknown age is never read as "not overdue". With maxAgeDays set, accepted debt the debt history
 * has no first-seen time for may be overdue, so on a screen the run checked it is a coverage gap
 * that says why the age is unknown. On any other screen it is not mentioned.
 *
 * The rule can only make a run stricter. A deadline counts only for an identity the floor the gate
 * judges with still holds, at a count above zero, so a deadline never accepts a barrier. Debt this
 * run showed fixed, and debt a live waiver covers, is not overdue: the change fixed it, or a person
 * accepted it again with an expiry in a reviewed commit.
 *
 * Screen ids and rule names only. An element key carries page text, so it never leaves this unit.
 */
import type { CoverageGap, DebtDeadline, DebtDeadlineSource, FloorEntry, OverdueDebt, OverdueDebtEntry } from '../contracts/index.js';
import { EVIDENCE_FLOOR_PATH } from '../evidence/floor.js';
import { identityKey } from '../primitives/identity.js';
import { compareCodeUnits } from '../primitives/sortKey.js';

const DAY_MS = 24 * 60 * 60 * 1000;

interface Earliest {
  due: string;
  source: DebtDeadlineSource;
  firstSeen: string | null;
}

export interface OverdueInput {
  // The floor entries that accept debt: count above zero, and not an entry the gate reads as a gap.
  entries: readonly FloorEntry[];
  deadlines: readonly DebtDeadline[];
  now: string;
  // Screens with a known connection to this change. Additional scans do not expand this set.
  checkedScreens: ReadonlySet<string>;
  // The identities this run showed fixed, by identityKey.
  fixed: ReadonlySet<string>;
  // When the earliest live waiver that covers the entry ends, or null when none covers it.
  waivedUntil: (entry: FloorEntry) => string | null;
  // The identities whose age is unknown with maxAgeDays set, by identityKey. Absent means none.
  ageUnknown?: ReadonlySet<string>;
}

/**
 * What the rule found: the overdue debt, and the accepted debt on a checked screen whose age is
 * unknown, which may be overdue. The second never reaches the Result as a list. The gate turns it
 * into one coverage gap (ageUnknownGap).
 */
export interface OverdueOutcome {
  overdue: OverdueDebt;
  ageUnknown: { barriers: number; screens: number };
}

export function overdueDebtOf(input: OverdueInput): OverdueOutcome {
  // The earliest deadline per identity. Ties keep the source that sorts first, so the answer does
  // not depend on the order the deadlines arrived in.
  const earliest = new Map<string, Earliest>();
  for (const deadline of input.deadlines) {
    const key = identityKey(deadline);
    const seen = earliest.get(key);
    const better =
      seen === undefined ||
      deadline.due < seen.due ||
      (deadline.due === seen.due && compareCodeUnits(deadline.source, seen.source) < 0);
    if (better) earliest.set(key, { due: deadline.due, source: deadline.source, firstSeen: deadline.firstSeen });
  }

  const blocking: OverdueDebtEntry[] = [];
  const elsewhere: OverdueDebtEntry[] = [];
  let nextDue: string | null = null;
  let unknownBarriers = 0;
  const unknownScreens = new Set<string>();
  const nowMs = Date.parse(input.now);
  for (const entry of input.entries) {
    const key = identityKey(entry);
    const deadline = earliest.get(key);
    const ageUnknown = input.ageUnknown?.has(key) === true;
    if ((deadline === undefined && !ageUnknown) || input.fixed.has(key)) continue;
    const checked = input.checkedScreens.has(entry.screenId);
    // A live waiver covers it, so it does not block now. When the waiver ends it counts again, and a
    // run then may block or have a gap, so on a checked screen the end is the next time that matters.
    // The run did not see this debt, so no waived finding carries the waiver into the receipt.
    const waivedUntil = input.waivedUntil(entry);
    if (waivedUntil !== null) {
      if (checked && (nextDue === null || waivedUntil < nextDue)) nextDue = waivedUntil;
      continue;
    }
    // Text order is time order for ISO-8601 UTC, which the input check holds every value to.
    if (deadline !== undefined && deadline.due <= input.now) {
      const ageDays = deadline.firstSeen === null ? null : Math.max(0, Math.floor((nowMs - Date.parse(deadline.firstSeen)) / DAY_MS));
      const overdue = { screenId: entry.screenId, rule: entry.rule, barriers: entry.count, due: deadline.due, source: deadline.source, ageDays };
      (checked ? blocking : elsewhere).push(overdue);
      continue;
    }
    // Not overdue by any deadline the run knows. With its age unknown, maxAgeDays may still make it
    // overdue, so on a checked screen it is a gap, never a pass. On any other screen it could at
    // most warn, so it is left out: the tracking line already says why the age is unknown.
    if (ageUnknown) {
      if (checked) {
        unknownBarriers += entry.count;
        unknownScreens.add(entry.screenId);
      }
      continue;
    }
    if (deadline !== undefined && checked && (nextDue === null || deadline.due < nextDue)) nextDue = deadline.due;
  }
  return {
    overdue: { blocking: byScreenAndRule(blocking), elsewhere: byScreenAndRule(elsewhere), nextDue },
    ageUnknown: { barriers: unknownBarriers, screens: unknownScreens.size },
  };
}

/**
 * The coverage gap for accepted debt on a checked screen whose age is unknown, or null when there
 * is none. `reason` is the run's own sentence: why the age is unknown and what to do. Counts only,
 * never a screen id, so the gap carries no text from the application.
 */
export function ageUnknownGap(
  reason: string | undefined,
  ageUnknown: OverdueOutcome['ageUnknown'] | undefined,
): CoverageGap | null {
  if (reason === undefined || ageUnknown === undefined || ageUnknown.barriers === 0) return null;
  const barriers = `${ageUnknown.barriers} accessibility barrier${ageUnknown.barriers === 1 ? '' : 's'}`;
  const screens = ageUnknown.screens === 1 ? 'a screen' : `${ageUnknown.screens} screens`;
  return {
    ref: EVIDENCE_FLOOR_PATH,
    state: 'not-covered',
    reason:
      'The overdue debt policy is on with debtPolicy.maxAgeDays, but usabl could not tell how old the accepted debt is ' +
      `for ${barriers} on ${screens} this change touches, so this run cannot tell whether that debt is overdue. ` +
      `${reason} Or fix those accessibility barriers in this change, or waive the rule on that screen with an expiry ` +
      'in a reviewed commit.',
  };
}

/**
 * One line per screen and rule: the barriers added up, the earliest deadline that passed with its
 * source, and the oldest age. Sorted by code unit, so the list reads the same on every machine.
 */
function byScreenAndRule(entries: readonly OverdueDebtEntry[]): OverdueDebtEntry[] {
  const groups = new Map<string, OverdueDebtEntry>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.screenId, entry.rule]);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { ...entry });
      continue;
    }
    group.barriers += entry.barriers;
    if (entry.due < group.due || (entry.due === group.due && compareCodeUnits(entry.source, group.source) < 0)) {
      group.due = entry.due;
      group.source = entry.source;
    }
    if (entry.ageDays !== null && (group.ageDays === null || entry.ageDays > group.ageDays)) group.ageDays = entry.ageDays;
  }
  return [...groups.values()].sort((a, b) => compareCodeUnits(a.screenId, b.screenId) || compareCodeUnits(a.rule, b.rule));
}

function total(entries: readonly OverdueDebtEntry[]): number {
  return entries.reduce((sum, entry) => sum + entry.barriers, 0);
}

/** The summary clause for overdue debt that blocks this run, or null when there is none. */
export function overdueBlockingClause(overdue: OverdueDebt | undefined): string | null {
  if (overdue === undefined || overdue.blocking.length === 0) return null;
  const count = total(overdue.blocking);
  const screens = new Set(overdue.blocking.map((entry) => entry.screenId)).size;
  return `${count} overdue accessibility barrier${count === 1 ? '' : 's'} on ${screens === 1 ? 'a screen' : 'screens'} this change touches`;
}

/** The summary clause for overdue debt outside the known affected screens. */
export function overdueWarningClause(overdue: OverdueDebt | undefined): string | null {
  if (overdue === undefined || overdue.elsewhere.length === 0) return null;
  const count = total(overdue.elsewhere);
  return `${count} overdue accessibility barrier${count === 1 ? '' : 's'} on other screens, not blocking`;
}
