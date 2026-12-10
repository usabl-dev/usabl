/**
 * The words for accessibility debt, written once and printed by the pull request comment and by
 * `usabl debt`.
 *
 * The debt line tells a developer what this change did to the accepted debt and what is left: how
 * many barriers it fixes, how many remain, how long the oldest has been open, and how many come
 * and go on their own. A barrier this run did not see counts as fixed in this change until main
 * confirms it.
 *
 * The tracking line says when automatic tracking is off, why, and how to turn it on. The cause is a
 * closed word set and the sentence is written here; the only carried text is the detail, which the
 * caller prints as a value.
 *
 * Every count is carried by a Result, so it prints only as a whole number (../output/carried).
 *
 * This unit formats text only. It must never decide a verdict.
 */
import type { DebtStatus, DebtTrackingOff, OverdueDebt, OverdueDebtEntry } from '../contracts/index.js';
import { printedRuleId, printedScreen } from '../surfaces/scrub.js';
import { ownEntry, wholeNumberText } from './carried.js';
import { GIVE_A_READER, READER_CANNOT_ANSWER, SHALLOW_UNKNOWN_DETAIL } from '../history/shallow-text.js';

function barriers(count: number): string {
  return `${wholeNumberText(count)} accessibility barrier${count === 1 ? '' : 's'}`;
}

function days(count: number): string {
  return `${wholeNumberText(count)} day${count === 1 ? '' : 's'}`;
}

/**
 * The debt line, or null when the floor holds no debt and the change fixed none, which is the case
 * on most repositories and needs no line. `subject` names the change, for example "This PR".
 */
export function debtSentence(debt: DebtStatus, subject: string): string | null {
  if (debt.floorBarriers === 0 && debt.fixedThisRun === 0) return null;
  const fixed = debt.fixedThisRun === 0 ? `${subject} fixes no accessibility barriers.` : `${subject} fixes ${barriers(debt.fixedThisRun)}.`;
  let remain =
    debt.remaining === 0 ? ' None remain.' : ` ${wholeNumberText(debt.remaining)} remain${debt.remaining === 1 ? 's' : ''}`;
  if (debt.remaining > 0) {
    remain += debt.oldestOpenDays === null ? '.' : `; the oldest has been open ${days(debt.oldestOpenDays)}.`;
  }
  const intermittent =
    debt.intermittent === 0 ? '' : ` ${wholeNumberText(debt.intermittent)} ${debt.intermittent === 1 ? 'is' : 'are'} intermittent.`;
  return `${fixed}${remain}${intermittent}`;
}

const HOW_TO_TURN_ON =
  'To turn it on, run usabl install --ci and merge the usabl-history workflow it writes. That workflow scans main ' +
  'and records what it saw on the usabl/history branch.';

const OFF_SENTENCES: Record<DebtTrackingOff, string> = {
  'no-reader': `Automatic debt tracking is off: this run was not given a history reader, so fixed accessibility barriers keep their slot in the accepted debt until someone runs usabl floor prune.`,
  'no-history':
    'Automatic debt tracking is off: there is no usabl/history branch, so fixed accessibility barriers keep their slot ' +
    'in the accepted debt until someone runs usabl floor prune. A local run cannot tell a deleted history ref from one ' +
    'that was never fetched; CI reads the history ref it fetches, so its verdict can be stricter. If the branch exists ' +
    `on the remote, fetch it with git fetch origin usabl/history. ${HOW_TO_TURN_ON}`,
  unreadable:
    'Automatic debt tracking is off: the usabl/history branch could not be read, so this run used the evidence floor as ' +
    'committed. Fix or remove the record named in the detail, or delete the branch so the next scan of main starts a new history.',
  'old-floor':
    'Automatic debt tracking is off: the evidence floor predates row keys (version 1 or 2), so the history cannot be ' +
    'matched to it. Run usabl baseline to write a version 3 floor, then review and merge it.',
  'no-base':
    'Automatic debt tracking is off: usabl could not resolve the base commit, so it cannot tell which history records ' +
    'apply. Fetch the base branch with its history (fetch-depth: 0) before the check.',
  shallow:
    'Automatic debt tracking is off: this clone is shallow, so git cannot list every commit of main and usabl cannot ' +
    'tell which history records apply. A change that shows an accessibility barrier the evidence floor accepts is a ' +
    'coverage gap until you fetch the full history with git fetch --unshallow, or check out with fetch-depth: 0.',
};

/**
 * The tracking line, or null when tracking is on. Also null when the floor holds no debt, because
 * then there is nothing for tracking to do and the line would only be noise.
 */
export function trackingOffSentence(debt: DebtStatus): string | null {
  if (debt.tracking === 'on' || debt.floorBarriers === 0) return null;
  // A reader with no isShallow may be reading a full clone, where git fetch --unshallow fails.
  if (debt.off?.cause === 'shallow' && debt.off.detail === SHALLOW_UNKNOWN_DETAIL) {
    return (
      `Automatic debt tracking is off: ${READER_CANNOT_ANSWER} A change that shows an accessibility barrier the ` +
      `evidence floor accepts is a coverage gap. ${GIVE_A_READER}`
    );
  }
  return ownEntry(OFF_SENTENCES, debt.off?.cause) ?? 'Automatic debt tracking is off.';
}

export function overdueLabels(entry: OverdueDebtEntry): { screen: string; rule: string } {
  return { screen: printedScreen(String(entry.screenId)), rule: printedRuleId(String(entry.rule)) };
}

/**
 * One overdue debt line, without the screen id and the rule, which the caller prints as values
 * because a screen id can come from a route literal in the application: how many
 * accessibility barriers, how long they have been open, and when they were due and why.
 */
export function overdueFacts(entry: OverdueDebtEntry): string {
  const open = entry.ageDays === null ? '' : `, open ${days(entry.ageDays)}`;
  const why = entry.source === 'max-age' ? 'past debtPolicy.maxAgeDays' : 'the due date on its floor entry';
  return `${barriers(entry.barriers)}${open}, due ${String(entry.due).slice(0, 10)} (${why})`;
}

/** What to do about overdue debt that blocks a change, for the sources the entries name. */
export function overdueNextStep(entries: readonly OverdueDebtEntry[]): string {
  const steps = ['Fix them in this change.'];
  if (entries.some((entry) => entry.source === 'due-date')) {
    steps.push('To accept them again, run usabl baseline --due <later date> and merge the reviewed floor.');
  }
  if (entries.some((entry) => entry.source === 'max-age')) {
    steps.push('To allow older debt, raise debtPolicy.maxAgeDays in usabl.config.json in a reviewed change.');
  }
  steps.push('Or waive the rule on that screen with an expiry in a reviewed commit.');
  return steps.join(' ');
}

/**
 * How overdue debt that blocks a change is accepted again, for a reader that must not do it
 * itself, such as a coding agent at the Stop hook: each way is a reviewed change to a guarded
 * file. The ways follow the sources the entries name, as overdueNextStep does.
 */
export function overdueAcceptAgain(entries: readonly OverdueDebtEntry[]): string {
  const ways: string[] = [];
  if (entries.some((entry) => entry.source === 'due-date')) {
    ways.push('runs usabl baseline --due <later date> and merges the reviewed floor');
  }
  if (entries.some((entry) => entry.source === 'max-age')) {
    ways.push('raises debtPolicy.maxAgeDays in usabl.config.json in a reviewed change');
  }
  ways.push('waives the rule on that screen with an expiry in a reviewed commit');
  return (
    `To accept it again instead of fixing it, a person ${ways.join(', or ')}. ` +
    'Those are guarded files, so tell the user and do not edit them yourself.'
  );
}

/**
 * One overdue debt line with its screen and rule, in the form the terminal summary prints, for the
 * overlay. The caller passes an entry from a scrubbed Result.
 */
export function overdueLine(entry: OverdueDebtEntry): string {
  const { screen, rule } = overdueLabels(entry);
  return `screen ${screen}, rule ${rule}: ${overdueFacts(entry)}`;
}

/** The warning line for overdue debt on screens a change does not touch, or null when there is none. */
export function overdueWarningSentence(overdue: OverdueDebt | undefined): string | null {
  if (overdue === undefined || !Array.isArray(overdue.elsewhere) || overdue.elsewhere.length === 0) return null;
  const count = overdue.elsewhere.reduce((sum, entry) => sum + (Number.isInteger(entry.barriers) ? entry.barriers : 0), 0);
  return (
    `Warning: ${barriers(count)} on screens this change does not touch ${count === 1 ? 'is' : 'are'} overdue. ` +
    'This does not block the change. Run usabl debt to see them.'
  );
}
