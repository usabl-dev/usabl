/**
 * The lines the floor commands print about entries saved with source markers in their keys.
 *
 * Such an entry matches no finding (isSourceMarked), so its absence from a run is not evidence that
 * anything was fixed. `usabl floor prune` keeps it and names `usabl baseline`, the command that
 * records what is on the page now. Screens and rules are named, never an element key, because a key
 * carries page text.
 */
import type { FloorEntry } from '../contracts/index.js';
import { HIDDEN_RULE_ID_REASON, printedRuleId, printedScreen, shownRuleId } from '../surfaces/scrub.js';
import { groupByScreen, plural } from './unconfirmed.js';

/** One sentence per screen for the entries prune keeps because they match nothing. */
export function keptSourceMarkedLines(entries: readonly FloorEntry[]): string[] {
  const screens = groupByScreen(entries);
  const lines = screens.map((screen) => {
    const one = screen.entries === 1;
    return (
      `${plural(screen.entries, 'floor entry', 'floor entries')} on screen ${printedScreen(screen.screenId)} ` +
      `(${[...screen.rules].sort().map(printedRuleId).join(', ')}) ${one ? 'was' : 'were'} saved with source markers, ` +
      `so ${one ? 'it matches' : 'they match'} no accessibility barrier. Run usabl baseline to record what is there again.`
    );
  });
  const anyHidden = screens.some((screen) => [...screen.rules].some((rule) => shownRuleId(rule) === null));
  return anyHidden ? [...lines, HIDDEN_RULE_ID_REASON] : lines;
}

/**
 * What baseline says about the entries of the floor it replaces that it left out. A due date is tied
 * to an entry's key, so it cannot follow to the new entry, and a deadline is never dropped quietly.
 */
export function leftOutSourceMarkedLines(entries: readonly FloorEntry[], dueSet: boolean): string[] {
  if (entries.length === 0) return [];
  const one = entries.length === 1;
  const withDue = entries.filter((entry) => entry.due !== undefined).length;
  return [
    `left out ${plural(entries.length, 'floor entry', 'floor entries')} that ${one ? 'was' : 'were'} saved with source markers, ` +
      `because ${one ? 'it matches' : 'they match'} no accessibility barrier.`,
    ...(withDue === 0 || dueSet
      ? []
      : [
          `${withDue} of them had a due date, and the new entries do not keep it. Add the date to those entries by hand, ` +
            'or run usabl baseline with --due to set one date on every entry it writes.',
        ]),
  ];
}
