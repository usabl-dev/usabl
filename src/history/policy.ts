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
import type { DebtAgeUnknown, DebtDeadline, DebtPolicyConfig, DebtTrackingOff, EvidenceFloor } from '../contracts/index.js';
import { parseUsablConfig } from '../intake/config.js';
import { assertIso8601Utc } from '../primitives/iso8601.js';
import { identityKey } from '../primitives/identity.js';
import { compareCodeUnits } from '../primitives/sortKey.js';
import type { HistoryRead } from './read.js';
import { GIVE_A_READER, READER_CANNOT_ANSWER, SHALLOW_UNKNOWN_DETAIL } from './shallow-text.js';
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
 * identities of the debt history, which hold when main first saw each accessibility barrier; with
 * tracking off there are none, and maxAgeDays sets no deadline. Those identities are what
 * debtAgeUnknown lists, so the gate never reads a missing age as "not overdue". The gate uses a
 * deadline only for an identity the floor it judges with still holds.
 */
export function debtDeadlines(
  policy: DebtPolicyConfig | undefined,
  floor: EvidenceFloor,
  identities: readonly TrackedIdentity[],
): DebtDeadline[] | undefined {
  if (!policyOn(policy)) return undefined;
  const firstSeen = firstSeenTimes(identities);
  const deadlines: DebtDeadline[] = [];
  for (const entry of floor.entries) {
    const seen = firstSeen.get(identityKey(entry)) ?? null;
    const base = { screenId: entry.screenId, rule: entry.rule, elementKey: entry.elementKey, firstSeen: seen };
    if (entry.due !== undefined) deadlines.push({ ...base, due: entry.due, source: 'due-date' });
    if (policy.maxAgeDays !== undefined && seen !== null) {
      deadlines.push({ ...base, due: new Date(Date.parse(seen) + policy.maxAgeDays * DAY_MS).toISOString(), source: 'max-age' });
    }
  }
  // A fixed order, so the same floor and history always hand the gate the same list.
  return deadlines.sort(
    (a, b) =>
      compareCodeUnits(identityKey(a), identityKey(b)) || compareCodeUnits(a.due, b.due) || compareCodeUnits(a.source, b.source),
  );
}

// When main first saw each identity, for the identities whose time reads as a time. An identity
// left out has no known age.
function firstSeenTimes(identities: readonly TrackedIdentity[]): Map<string, string> {
  const firstSeen = new Map<string, string>();
  for (const identity of identities) {
    if (identity.firstSeen !== null && Number.isFinite(Date.parse(identity.firstSeen))) {
      firstSeen.set(identityKey(identity.entry), identity.firstSeen);
    }
  }
  return firstSeen;
}

/**
 * The accepted identities whose age this run cannot tell, and why, or undefined when there are
 * none or the age does not matter: the policy is off, or it sets no maxAgeDays. With only due dates
 * no history is needed. The gate makes such an identity on a checked screen a coverage gap.
 *
 * `tracking` is the run's read of the debt history. With tracking off for any cause, no identity
 * has an age. With tracking on, an identity has none when no full scan of main ever saw it.
 */
export function debtAgeUnknown(
  policy: DebtPolicyConfig | undefined,
  floor: EvidenceFloor,
  tracking: { read: HistoryRead; identities: readonly TrackedIdentity[] },
): DebtAgeUnknown | undefined {
  if (!policyOn(policy) || policy.maxAgeDays === undefined) return undefined;
  const firstSeen = firstSeenTimes(tracking.identities);
  const identities = floor.entries
    .filter((entry) => !firstSeen.has(identityKey(entry)))
    .map((entry) => ({ screenId: entry.screenId, rule: entry.rule, elementKey: entry.elementKey }))
    .sort((a, b) => compareCodeUnits(identityKey(a), identityKey(b)));
  if (identities.length === 0) return undefined;
  return { reason: ageUnknownReason(tracking.read), identities };
}

// Why the age is unknown, and what to do, for each way the history can be off. Each says the real
// cause, because the fix differs: start the history, fetch it, or rewrite the floor.
const AGE_UNKNOWN_OFF: Record<DebtTrackingOff, string> = {
  'no-reader':
    'This run was not given a debt history reader, and the age comes from the debt history. Run usabl from its ' +
    'command line, which reads the usabl/history branch.',
  'no-history':
    'There is no usabl/history branch, and the age comes from the debt history, which records when main first saw ' +
    'each accessibility barrier. Run usabl install --ci and merge the usabl-history workflow it writes, or fetch the ' +
    'branch with git fetch origin usabl/history if it exists on the remote.',
  unreadable:
    'The usabl/history branch could not be read, and the age comes from it. Run usabl debt to see which record ' +
    'failed, then fix or remove it.',
  'old-floor':
    'The evidence floor predates row keys, so the debt history cannot be matched to it. Run usabl baseline to write ' +
    'a version 3 floor, then review and merge it.',
  'no-base':
    'usabl could not resolve the base commit, so it cannot tell which debt history records apply. Fetch the base ' +
    'branch with its history (fetch-depth: 0) before the check.',
  shallow:
    'This clone is shallow, so usabl cannot tell which debt history records apply. Fetch the full history with git ' +
    'fetch --unshallow, or check out with fetch-depth: 0, then run usabl again.',
};

const AGE_NOT_SEEN =
  'No full scan of main in the debt history has seen that accessibility debt on its screen, so it has no ' +
  'first-seen date. The history workflow records one the next time it scans main with that screen fully checked.';

// A reader that cannot answer isShallow may be reading a full clone, where git fetch --unshallow
// fails, so the reason names the reader and what a library caller passes instead.
const AGE_UNKNOWN_READER =
  `${READER_CANNOT_ANSWER} Without that, usabl cannot tell which debt history records apply, so it cannot tell ` +
  `how old the accepted debt is. ${GIVE_A_READER}`;

function ageUnknownReason(read: HistoryRead): string {
  if (read.kind === 'on') return AGE_NOT_SEEN;
  return read.detail === SHALLOW_UNKNOWN_DETAIL ? AGE_UNKNOWN_READER : AGE_UNKNOWN_OFF[read.cause];
}

/**
 * A due date as `usabl baseline --due` takes it: a day (2027-03-01), read as the start of that day
 * in UTC, or a full ISO-8601 UTC timestamp. Null for anything else, including a day that does not
 * exist, such as 2027-02-30, or a date in year 0000, which no calendar a person writes has.
 */
export function dueDateFrom(text: string): string | null {
  const value = /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00.000Z` : text;
  if (value.startsWith('0000-')) return null;
  try {
    assertIso8601Utc(value, '--due');
    return value;
  } catch {
    return null;
  }
}

/**
 * Why `usabl baseline --due` refuses a due date that has already passed, or null when it is still
 * ahead of `now`. Debt due at or before now is overdue the moment the floor is merged, so with the
 * policy on every pull request that touches those screens would be blocked at once. A typo in the
 * year does that, so the date is refused rather than stored with a warning that is easy to miss.
 * Both values are ISO-8601 UTC, so text order is time order, as the gate compares them. The message
 * says UTC, because west of UTC in the evening, today's date in UTC is already tomorrow's.
 */
export function pastDueRefusal(due: string, now: string): string | null {
  if (due > now) return null;
  return (
    `--due ${due.slice(0, 10)} has already passed (today is ${now.slice(0, 10)} in UTC). A date is read as midnight UTC. ` +
    'Debt due then is overdue as soon as the floor is merged, so with the overdue debt policy on, every pull request ' +
    'that touches its screens would be blocked. Give a date after today in UTC. Nothing was scanned or written.'
  );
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
 * The config with debtPolicy.enforce set to `enforce`. Every other key, and maxAgeDays, is kept.
 * The file is read with the config parser first, so a config usabl cannot run with is refused and
 * nothing is written. The result is written in usabl's own format, two spaces, as `usabl init`
 * writes it; when the file was in another format, the message says the whole diff needs a review.
 * `path` is the file the caller reads and writes, as it should be printed, so the message names it.
 */
export function setDebtPolicy(raw: string, enforce: boolean, path = 'usabl.config.json'): DebtPolicyEdit {
  let current;
  try {
    current = parseUsablConfig(raw);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return { kind: 'refused', message: `${path} could not be read, so nothing was written. ${why}` };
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
  const maxAge = next?.maxAgeDays;
  const lines = [
    `Turned the overdue debt policy ${word} in ${path}.`,
    enforce
      ? maxAge === undefined
        ? 'Nothing is overdue until you set debtPolicy.maxAgeDays or run usabl baseline --due <date>. Then a pull request that touches a screen with overdue accessibility debt is blocked, and every other run gets a warning.'
        : `Accessibility debt older than ${maxAge} day${maxAge === 1 ? '' : 's'}, or past a due date on its floor entry, is overdue. A pull request that touches its screen is blocked, and every other run gets a warning.`
      : 'Overdue accessibility debt no longer blocks. usabl debt still shows its age.',
    `The usabl config is a guarded file, so commit this change to ${path} on its own for review.`,
    ...(reformatted ? ['The file was not in the two-space format usabl writes, so review the whole diff before you commit it.'] : []),
  ];
  return { kind: 'changed', text, message: lines.join(' ') };
}
