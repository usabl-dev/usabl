/**
 * The overdue debt policy: the deadlines a run hands the gate, and the one config edit that turns
 * the policy on or off.
 *
 * Off unless a team turns it on, with no default deadline. With `debtPolicy.enforce` true, accepted
 * debt is overdue once it is older than `maxAgeDays`, counted from when main first saw it, or once
 * the due date `usabl baseline --due` wrote on its floor entry has passed. Either or both can be
 * set; the earlier deadline counts. With neither, nothing is overdue.
 *
 * This unit builds deadlines and edits text. It never decides whether anything is overdue: the gate
 * compares each deadline with its own clock (src/gate/overdue.ts), as it does a waiver's expiry.
 */
import type { DebtDeadline, DebtPolicyConfig, EvidenceFloor } from '../contracts/index.js';
import { parseUsablConfig } from '../intake/config.js';
import { assertIso8601Utc } from '../primitives/iso8601.js';
import { identityKey } from '../primitives/identity.js';
import { compareCodeUnits } from '../primitives/sortKey.js';
import type { TrackedIdentity } from './track.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whether the policy is on. Only an explicit `enforce: true` turns it on. */
export function policyOn(policy: DebtPolicyConfig | undefined): policy is DebtPolicyConfig {
  return policy?.enforce === true;
}

/**
 * The deadlines for a run, or undefined when the policy is off. Undefined is what keeps a run
 * without the policy exactly as it was: the gate is handed no deadlines at all.
 *
 * `floor` is the floor as committed, which holds the due dates. `identities` are the tracked
 * identities of the debt history, which hold when main first saw each barrier; with tracking off
 * there are none, and maxAgeDays sets no deadline. The gate uses a deadline only for an identity
 * the floor it judges with still holds.
 */
export function debtDeadlines(
  policy: DebtPolicyConfig | undefined,
  floor: EvidenceFloor,
  identities: readonly TrackedIdentity[],
): DebtDeadline[] | undefined {
  if (!policyOn(policy)) return undefined;
  const firstSeen = new Map<string, string>();
  for (const identity of identities) {
    if (identity.firstSeen !== null) firstSeen.set(identityKey(identity.entry), identity.firstSeen);
  }
  const deadlines: DebtDeadline[] = [];
  for (const entry of floor.entries) {
    const seen = firstSeen.get(identityKey(entry)) ?? null;
    const base = { screenId: entry.screenId, rule: entry.rule, elementKey: entry.elementKey, firstSeen: seen };
    if (entry.due !== undefined) deadlines.push({ ...base, due: entry.due, source: 'due-date' });
    if (policy.maxAgeDays !== undefined && seen !== null) {
      const at = Date.parse(seen);
      if (Number.isFinite(at)) {
        deadlines.push({ ...base, due: new Date(at + policy.maxAgeDays * DAY_MS).toISOString(), source: 'max-age' });
      }
    }
  }
  // A fixed order, so the same floor and history always hand the gate the same list.
  return deadlines.sort(
    (a, b) =>
      compareCodeUnits(identityKey(a), identityKey(b)) || compareCodeUnits(a.due, b.due) || compareCodeUnits(a.source, b.source),
  );
}

/**
 * A due date as `usabl baseline --due` takes it: a day (2027-03-01), read as the start of that day
 * in UTC, or a full ISO-8601 UTC timestamp. Null for anything else, including a day that does not
 * exist.
 */
export function dueDateFrom(text: string): string | null {
  const value = /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00.000Z` : text;
  try {
    assertIso8601Utc(value, '--due');
    return value;
  } catch {
    return null;
  }
}

/** What the policy does, in one sentence, for `usabl debt policy`, `usabl debt`, and doctor. */
export function policySentence(policy: DebtPolicyConfig | undefined, dueDates: number): string {
  if (!policyOn(policy)) {
    return 'The overdue debt policy is off. Overdue accessibility debt never blocks; usabl debt shows its age.';
  }
  const deadlines: string[] = [];
  if (policy.maxAgeDays !== undefined) {
    deadlines.push(`accessibility debt older than ${policy.maxAgeDays} day${policy.maxAgeDays === 1 ? '' : 's'}`);
  }
  if (dueDates > 0) {
    deadlines.push(`accessibility debt past the due date on its floor entry (${dueDates} entr${dueDates === 1 ? 'y has' : 'ies have'} one)`);
  }
  if (deadlines.length === 0) {
    return (
      'The overdue debt policy is on, but it sets no deadline, so nothing is overdue. Set debtPolicy.maxAgeDays ' +
      'in usabl.config.json, or run usabl baseline --due <date> to give the accepted debt a due date.'
    );
  }
  return (
    `The overdue debt policy is on. Overdue means ${deadlines.join(', or ')}. A pull request that touches a screen ` +
    'with overdue debt is blocked; every other run gets a warning.'
  );
}

export type DebtPolicyEdit =
  | { kind: 'changed'; text: string; message: string }
  | { kind: 'unchanged'; message: string }
  | { kind: 'refused'; message: string };

/**
 * usabl.config.json with debtPolicy.enforce set to `enforce`. Every other key, and maxAgeDays, is
 * kept. The file is read with the config parser first, so a config usabl cannot run with is refused
 * and nothing is written. The result is written in usabl's own format, two spaces, as `usabl init`
 * writes it; when the file was in another format, the message says the whole diff needs a review.
 */
export function setDebtPolicy(raw: string, enforce: boolean): DebtPolicyEdit {
  let current;
  try {
    current = parseUsablConfig(raw);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return { kind: 'refused', message: `usabl.config.json could not be read, so nothing was written. ${why}` };
  }
  const word = enforce ? 'on' : 'off';
  if ((current.debtPolicy?.enforce ?? false) === enforce) {
    return { kind: 'unchanged', message: `The overdue debt policy is already ${word}. Nothing was written.` };
  }
  const root = JSON.parse(raw) as Record<string, unknown>;
  const block = typeof root['debtPolicy'] === 'object' && root['debtPolicy'] !== null ? (root['debtPolicy'] as Record<string, unknown>) : {};
  root['debtPolicy'] = { ...block, enforce };
  const text = `${JSON.stringify(root, null, 2)}\n`;
  const reformatted = `${JSON.stringify(JSON.parse(raw), null, 2)}\n` !== raw;
  const next = parseUsablConfig(text).debtPolicy;
  const lines = [
    `Turned the overdue debt policy ${word} in usabl.config.json.`,
    enforce
      ? next?.maxAgeDays === undefined
        ? 'Nothing is overdue until you set debtPolicy.maxAgeDays or run usabl baseline --due <date>. Then a pull request that touches a screen with overdue accessibility debt is blocked, and every other run gets a warning.'
        : `Accessibility debt older than ${next.maxAgeDays} days, or past a due date on its floor entry, is overdue. A pull request that touches its screen is blocked, and every other run gets a warning.`
      : 'Overdue accessibility debt no longer blocks. usabl debt still shows its age.',
    'usabl.config.json is a guarded file, so commit this change on its own for review.',
    ...(reformatted ? ['The file was not in the two-space format usabl writes, so review the whole diff before you commit it.'] : []),
  ];
  return { kind: 'changed', text, message: lines.join(' ') };
}
