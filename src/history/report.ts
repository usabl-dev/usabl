/**
 * `usabl debt`: the accessibility debt that remains, by screen and rule, with when each was first
 * seen on main, how old it is, which way it is going, and which barriers are intermittent.
 *
 * It scans nothing and decides nothing. It reads the committed floor and the history branch, folds
 * them the way a run does, and prints what is left. With tracking off it still lists the floor, and
 * says why the dates are missing and how to turn tracking on.
 *
 * Screen ids and rules come from the floor, which the operator committed, and still go through the
 * scrubber before they are printed. No element key is ever printed, because a key carries page
 * text.
 */
import type {
  DebtPolicyConfig,
  DebtStatus,
  EvidenceFloor,
  HistoryReader,
  OverdueDebt,
  OverdueDebtEntry,
  Waiver,
} from '../contracts/index.js';
import { EMPTY_FLOOR, parseEvidenceFloor } from '../evidence/floor.js';
import { TRUNCATED_WALK_RULE, waiverMatchesFinding } from '../gate/index.js';
import { overdueDebtOf } from '../gate/overdue.js';
import { overdueFacts, overdueLabels } from '../output/debt.js';
import { debtAgeUnknown, debtDeadlines, policyOn, policySentence } from './policy.js';
import { identityKey } from '../primitives/identity.js';
import { compareCodeUnits } from '../primitives/sortKey.js';
import { trackingOffSentence } from '../output/debt.js';
import { HIDDEN_RULE_ID_REASON, printedRuleId, printedScreen, scrubString, shownRuleId } from '../surfaces/scrub.js';
import { debtStatusOf, loadDebtTracking, type DebtTracking } from './tracking.js';

export type DebtTrend = 'falling' | 'rising' | 'steady' | 'no data';

export interface DebtRow {
  screenId: string;
  rule: string;
  barriers: number;
  firstSeen: string | null; // YYYY-MM-DD
  ageDays: number | null;
  trend: DebtTrend;
  intermittent: number; // barriers in this group whose fix came back on an unchanged tree
}

export interface DebtReport {
  status: DebtStatus;
  rows: DebtRow[];
  // Only when the overdue debt policy is on: what it says, and the overdue debt on main. Absent
  // otherwise, so a report without the policy is the report usabl printed before it.
  // `ageUnknown` counts the accepted accessibility barriers that have no first-seen date while
  // tracking is on and maxAgeDays is set: main never fully scanned their screen, so maxAgeDays sets
  // them no deadline.
  policy?: { sentence: string; overdue: OverdueDebt; maxAgeWithoutHistory: boolean; ageUnknown: number };
}

/** What `usabl debt` reads beside the floor and the history: the policy and the waivers. */
export interface DebtPolicyInputs {
  policy: DebtPolicyConfig | undefined;
  waivers: readonly Waiver[];
}

/**
 * The overdue debt on main under the policy, or undefined when the policy is off. Main checks no
 * screen for a pull request here, so every overdue entry is in `elsewhere`. The rule is the gate's
 * own (src/gate/overdue.ts), with the same deadlines a run hands the gate and the gate's waiver
 * match, so this report and a pull request agree on what is overdue.
 */
function policyReport(tracking: DebtTracking, inputs: DebtPolicyInputs, now: string): DebtReport['policy'] {
  if (!policyOn(inputs.policy)) return undefined;
  const deadlines = debtDeadlines(inputs.policy, tracking.floor, tracking.identities) ?? [];
  const active = inputs.waivers.filter((waiver) => waiver.expires > now);
  const { overdue } = overdueDebtOf({
    entries: tracking.effectiveFloor.entries.filter((entry) => entry.count > 0 && entry.rule !== TRUNCATED_WALK_RULE),
    deadlines,
    now,
    checkedScreens: new Set(),
    fixed: new Set(),
    // Main checks no screen here, so the end of a waiver is never a next time to bind. Only whether
    // one covers the entry now matters.
    waivedUntil: (entry) => active.find((waiver) => waiverMatchesFinding(waiver, entry))?.expires ?? null,
  });
  const dueDates = tracking.floor.entries.filter((entry) => entry.due !== undefined).length;
  return {
    sentence: policySentence(inputs.policy, dueDates),
    overdue,
    maxAgeWithoutHistory: inputs.policy.maxAgeDays !== undefined && tracking.read.kind === 'off',
    ageUnknown: tracking.read.kind === 'on' ? barriersWithNoAge(inputs.policy, tracking) : 0,
  };
}

// The accepted accessibility barriers on main whose age is unknown with tracking on: no full scan
// of main has seen them, so maxAgeDays sets them no deadline. Zero without maxAgeDays.
function barriersWithNoAge(policy: DebtPolicyConfig, tracking: DebtTracking): number {
  const open = tracking.effectiveFloor.entries.filter((entry) => entry.count > 0 && entry.rule !== TRUNCATED_WALK_RULE);
  const unknown = debtAgeUnknown(policy, { ...tracking.effectiveFloor, entries: open }, tracking);
  if (unknown === undefined) return 0;
  const keys = new Set(unknown.identities.map((identity) => identityKey(identity)));
  return open.filter((entry) => keys.has(identityKey(entry))).reduce((sum, entry) => sum + entry.count, 0);
}

function ageUnknownNote(barriers: number): string {
  const subject = barriers === 1 ? '1 accessibility barrier has' : `${barriers} accessibility barriers have`;
  return (
    `${subject} no first-seen date, because no full scan of main in the debt history has seen ` +
    `${barriers === 1 ? 'it on its screen' : 'them on their screen'}, so debtPolicy.maxAgeDays was not checked for ` +
    `${barriers === 1 ? 'it' : 'them'}. Only ${barriers === 1 ? 'its due date was' : 'their due dates were'}. The ` +
    'history workflow records the date the next time it scans main with that screen fully checked.'
  );
}

// The lines that list overdue debt by screen and rule. Screen ids and rules are scrubbed; the rest
// are usabl's own words and numbers.
function overdueLines(entries: readonly OverdueDebtEntry[]): string[] {
  return entries.map((entry) => {
    const { screen, rule } = overdueLabels(entry);
    return `- ${screen}, ${rule}: ${overdueFacts(entry)}`;
  });
}

const MAX_AGE_WITHOUT_HISTORY =
  'debtPolicy.maxAgeDays needs the debt history, which knows when main first saw each accessibility barrier. ' +
  'Tracking is off here, so only due dates were checked.';

function totalBarriers(entries: readonly OverdueDebtEntry[]): number {
  return entries.reduce((sum, entry) => sum + entry.barriers, 0);
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function debtReport(tracking: DebtTracking, now: string, inputs?: DebtPolicyInputs): DebtReport {
  const status = debtStatusOf(tracking, [], now);
  const tracked = new Map(tracking.identities.map((identity) => [identityKey(identity.entry), identity]));
  const groups = new Map<string, { row: DebtRow; first: number; last: number; observed: boolean }>();
  for (const entry of tracking.effectiveFloor.entries) {
    const key = JSON.stringify([entry.screenId, entry.rule]);
    const group = groups.get(key) ?? {
      row: { screenId: entry.screenId, rule: entry.rule, barriers: 0, firstSeen: null, ageDays: null, trend: 'no data', intermittent: 0 },
      first: 0,
      last: 0,
      observed: false,
    };
    group.row.barriers += entry.count;
    const identity = tracked.get(identityKey(entry));
    if (identity !== undefined) {
      if (identity.state === 'intermittent') group.row.intermittent += identity.accepted;
      if (identity.firstSeen !== null && (group.row.firstSeen === null || identity.firstSeen.slice(0, 10) < group.row.firstSeen)) {
        group.row.firstSeen = identity.firstSeen.slice(0, 10);
      }
      if (identity.firstCount !== null && identity.lastCount !== null) {
        group.first += identity.firstCount;
        group.last += identity.lastCount;
        group.observed = true;
      }
    }
    groups.set(key, group);
  }
  const nowMs = Date.parse(now);
  const rows = [...groups.values()].map(({ row, first, last, observed }) => {
    const ageDays =
      row.firstSeen === null || !Number.isFinite(nowMs)
        ? null
        : Math.max(0, Math.floor((nowMs - Date.parse(`${row.firstSeen}T00:00:00.000Z`)) / DAY_MS));
    const trend: DebtTrend = !observed ? 'no data' : last < first ? 'falling' : last > first ? 'rising' : 'steady';
    return { ...row, ageDays, trend };
  });
  // Code units, not the locale, so the printed order is the same on every machine.
  rows.sort((a, b) => (a.screenId === b.screenId ? compareCodeUnits(a.rule, b.rule) : compareCodeUnits(a.screenId, b.screenId)));
  const policy = inputs === undefined ? undefined : policyReport(tracking, inputs, now);
  return policy === undefined ? { status, rows } : { status, rows, policy };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function formatDebtReport(report: DebtReport): string {
  const { status, rows } = report;
  const lines: string[] = [];
  if (rows.length === 0) {
    lines.push('usabl debt: no accessibility debt is accepted. The evidence floor holds no barriers.');
  } else {
    const screens = new Set(rows.map((row) => row.screenId)).size;
    let head = `usabl debt: ${plural(status.remaining, 'accessibility barrier remains', 'accessibility barriers remain')} on ${plural(screens, 'screen', 'screens')}.`;
    if (status.oldestOpenDays !== null) head += ` The oldest has been open ${plural(status.oldestOpenDays, 'day', 'days')}.`;
    if (status.intermittent > 0) head += ` ${status.intermittent} ${status.intermittent === 1 ? 'is' : 'are'} intermittent.`;
    if (status.confirmedFixed > 0) {
      head += ` Main confirmed ${plural(status.confirmedFixed, 'fix', 'fixes')}, so ${status.confirmedFixed === 1 ? 'its slot is' : 'their slots are'} closed.`;
    }
    lines.push(head, '');
    for (const row of rows) {
      const seen = row.firstSeen === null ? 'first seen unknown' : `first seen ${row.firstSeen} (${plural(row.ageDays ?? 0, 'day', 'days')} ago)`;
      const note = row.intermittent > 0 ? `, ${row.intermittent} intermittent` : '';
      // The screen id and rule id come from the committed floor, which a hand edit can fill with
      // anything, so they print the way baseline prints them.
      lines.push(`- ${printedScreen(row.screenId)}, ${printedRuleId(row.rule)}: ${plural(row.barriers, 'barrier', 'barriers')}, ${seen}, trend ${row.trend}${note}`);
    }
    if (rows.some((row) => shownRuleId(row.rule) === null)) lines.push(HIDDEN_RULE_ID_REASON);
  }
  const off = trackingOffSentence(status);
  if (off !== null) {
    lines.push('', off);
    if (status.off?.detail) lines.push(`Detail: ${scrubString(status.off.detail)}`);
  }
  if (report.policy !== undefined) {
    const overdue = report.policy.overdue.elsewhere;
    lines.push('', report.policy.sentence);
    if (report.policy.maxAgeWithoutHistory) lines.push(MAX_AGE_WITHOUT_HISTORY);
    if (report.policy.ageUnknown > 0) lines.push(ageUnknownNote(report.policy.ageUnknown));
    if (overdue.length === 0) {
      lines.push('Overdue: none.');
    } else {
      const count = totalBarriers(overdue);
      lines.push(`Overdue: ${count} accessibility barrier${count === 1 ? '' : 's'}.`, ...overdueLines(overdue));
    }
  }
  if (rows.length > 0) {
    lines.push(
      '',
      'Next: fix the oldest barriers first. A fix closes its slot on its own after two scans of main no longer see it. ' +
        'An intermittent barrier comes and goes with the page content and is not released on its own: fix it, or check ' +
        'the screen against fixed data.',
    );
  }
  return lines.join('\n');
}

export interface DebtCommandOutcome {
  // 1 only from usabl debt overdue, when some accessibility debt is overdue on main.
  exitCode: 0 | 1 | 4;
  text: string;
  json: string;
}

/**
 * Reads the floor through `readFloor` (the trusted ref in CI, the working tree locally) and the
 * history through `reader`, judged as of `baseRef`, and reports.
 */
export async function runDebt(
  reader: HistoryReader | undefined,
  readFloor: () => Promise<string | null>,
  baseRef: string,
  now: string,
  inputs?: DebtPolicyInputs,
): Promise<DebtCommandOutcome> {
  const floor = await readFloorFor('usabl debt', readFloor);
  if (!('entries' in floor)) return floor;
  // A report names an unreadable history and its cause; it decides nothing, so it does not fail.
  const report = debtReport(await loadDebtTracking(reader, floor, baseRef, { unreadable: 'off' }), now, inputs);
  const safe = {
    status: {
      ...report.status,
      off: report.status.off === null ? null : { cause: report.status.off.cause, detail: report.status.off.detail === null ? null : scrubString(report.status.off.detail) },
    },
    rows: report.rows.map((row) => ({ ...row, screenId: scrubString(row.screenId), rule: scrubString(row.rule) })),
    ...(report.policy === undefined
      ? {}
      : { policy: report.policy.sentence, overdue: scrubOverdue(report.policy.overdue) }),
  };
  return { exitCode: 0, text: formatDebtReport(report), json: JSON.stringify(safe, null, 2) };
}

function scrubOverdue(overdue: OverdueDebt): OverdueDebt {
  const entry = (row: OverdueDebtEntry): OverdueDebtEntry => ({ ...row, screenId: scrubString(row.screenId), rule: scrubString(row.rule) });
  return { blocking: overdue.blocking.map(entry), elsewhere: overdue.elsewhere.map(entry), nextDue: overdue.nextDue };
}

/**
 * `usabl debt overdue`: the overdue accessibility debt on main, for the scheduled main-branch check.
 * It exits 1 when any debt is overdue, so the check shows it, and 0 when none is or the policy is
 * off. It scans nothing and decides no pull request: the gate decides those (src/gate/overdue.ts),
 * by the same rule. A history that exists and cannot be read fails it (exit 4), because without the
 * history maxAgeDays sets no deadline and the report would say nothing is overdue.
 */
export async function runOverdue(
  reader: HistoryReader | undefined,
  readFloor: () => Promise<string | null>,
  baseRef: string,
  now: string,
  inputs: DebtPolicyInputs,
): Promise<DebtCommandOutcome> {
  if (!policyOn(inputs.policy)) {
    const message = `usabl debt overdue: ${policySentence(inputs.policy, 0)} Nothing to report.`;
    return { exitCode: 0, text: message, json: JSON.stringify({ policy: 'off', overdue: null }, null, 2) };
  }
  const floor = await readFloorFor('usabl debt overdue', readFloor);
  if (!('entries' in floor)) return floor;
  let tracking: DebtTracking;
  try {
    tracking = await loadDebtTracking(reader, floor, baseRef);
  } catch (error) {
    const message = `usabl debt overdue: ${scrubString(error instanceof Error ? error.message : String(error))}`;
    return { exitCode: 4, text: message, json: JSON.stringify({ error: message }, null, 2) };
  }
  const report = debtReport(tracking, now, inputs);
  const policy = report.policy!;
  const overdue = policy.overdue.elsewhere;
  const count = totalBarriers(overdue);
  const lines = [
    count === 0
      ? 'usabl debt overdue: no accessibility debt is overdue on main.'
      : `usabl debt overdue: ${count} accessibility barrier${count === 1 ? ' is' : 's are'} overdue on main.`,
    ...overdueLines(overdue),
    ...(overdue.some((entry) => shownRuleId(entry.rule) === null) ? [HIDDEN_RULE_ID_REASON] : []),
    '',
    policy.sentence,
    ...(policy.maxAgeWithoutHistory ? [MAX_AGE_WITHOUT_HISTORY] : []),
    ...(policy.ageUnknown > 0 ? [ageUnknownNote(policy.ageUnknown)] : []),
    'This report decides no pull request. The gate blocks a pull request that touches a screen with overdue debt, by the same rule.',
    ...(count === 0 ? [] : ['Next: fix the oldest first, or accept them again in a reviewed change (usabl baseline --due <date>, debtPolicy.maxAgeDays, or a waiver with an expiry).']),
  ];
  return {
    exitCode: count === 0 ? 0 : 1,
    text: lines.join('\n'),
    json: JSON.stringify({ policy: policy.sentence, overdue: scrubOverdue(policy.overdue) }, null, 2),
  };
}

// The floor, or the outcome that says why it could not be read.
async function readFloorFor(command: string, readFloor: () => Promise<string | null>): Promise<EvidenceFloor | DebtCommandOutcome> {
  let text: string | null;
  try {
    text = await readFloor();
  } catch (error) {
    // The file was never read, so its content is not the problem. The reason names the cause,
    // such as a trusted ref that is not in the repository, and the step that clears it.
    const reason = error instanceof Error ? error.message : String(error);
    const message = `${command}: .usabl-evidence.json could not be read, so there is no accepted debt to report. ${scrubString(reason)}`;
    return { exitCode: 4, text: message, json: JSON.stringify({ error: message }, null, 2) };
  }
  try {
    return text === null ? EMPTY_FLOOR : parseEvidenceFloor(JSON.parse(text));
  } catch {
    const message = `${command}: .usabl-evidence.json could not be read, so there is no accepted debt to report. Fix the file, or run usabl baseline to write it again.`;
    return { exitCode: 4, text: message, json: JSON.stringify({ error: message }, null, 2) };
  }
}
