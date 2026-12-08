/**
 * The overdue debt policy's rule, owned by the gate.
 *
 * Accepted debt is overdue once the clock reaches its deadline. The deadlines are gate input, built
 * from the policy, the floor, and the debt history (src/history/policy.ts), and the gate compares
 * them with its own `now`, as it compares a waiver's expiry. So the same tree, floor, history, and
 * date give the same answer.
 *
 * Overdue debt on a screen the run checked blocks the run. Overdue debt anywhere else is a warning.
 * There is no way to block every run: debt on a screen nobody touched is not the change's to fix.
 *
 * The rule can only make a run stricter. A deadline counts only for an identity the floor the gate
 * judges with still holds, at a count above zero, so a deadline never accepts a barrier. Debt this
 * run showed fixed, and debt a live waiver covers, is not overdue: the change fixed it, or a person
 * accepted it again with an expiry in a reviewed commit.
 *
 * Screen ids and rule names only. An element key carries page text, so it never leaves this unit.
 */
import type { DebtDeadline, DebtDeadlineSource, FloorEntry, OverdueDebt, OverdueDebtEntry } from '../contracts/index.js';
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
  // The screens this run checked.
  checkedScreens: ReadonlySet<string>;
  // The identities this run showed fixed, by identityKey.
  fixed: ReadonlySet<string>;
  // Whether a live waiver covers the entry.
  waived: (entry: FloorEntry) => boolean;
}

export function overdueDebtOf(input: OverdueInput): OverdueDebt {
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
  const nowMs = Date.parse(input.now);
  for (const entry of input.entries) {
    const key = identityKey(entry);
    const deadline = earliest.get(key);
    if (deadline === undefined || input.fixed.has(key) || input.waived(entry)) continue;
    const checked = input.checkedScreens.has(entry.screenId);
    // Text order is time order for ISO-8601 UTC, which the input check holds every value to.
    if (deadline.due > input.now) {
      if (checked && (nextDue === null || deadline.due < nextDue)) nextDue = deadline.due;
      continue;
    }
    const ageDays = deadline.firstSeen === null ? null : Math.max(0, Math.floor((nowMs - Date.parse(deadline.firstSeen)) / DAY_MS));
    const overdue = { screenId: entry.screenId, rule: entry.rule, barriers: entry.count, due: deadline.due, source: deadline.source, ageDays };
    (checked ? blocking : elsewhere).push(overdue);
  }
  return { blocking: byScreenAndRule(blocking), elsewhere: byScreenAndRule(elsewhere), nextDue };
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

/** The summary clause for overdue debt on screens this run did not check, or null when there is none. */
export function overdueWarningClause(overdue: OverdueDebt | undefined): string | null {
  if (overdue === undefined || overdue.elsewhere.length === 0) return null;
  const count = total(overdue.elsewhere);
  return `${count} overdue accessibility barrier${count === 1 ? '' : 's'} on other screens, not blocking`;
}
