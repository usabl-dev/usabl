/**
 * Guarded policy drift after the user merges the trusted branch in.
 *
 * A stop on a branch behind the trusted branch blocks when main changed guarded policy after the
 * branch left it, and says to merge the trusted branch in. That merge changes guarded files during
 * the session, which the session pins report as drift, so the honest next step blocked again until
 * a person deleted the pin file. A guarded file whose new identity is the one the session's start
 * tip holds is that merge, so it is not drift.
 *
 * The start tip is the tip the stop that created the session pins found (see main-tip-pin.ts),
 * never a later one: a later tip can be a commit an agent wrote on top of the start tip and pointed
 * origin's branch at, with a weaker policy. Accepting a file at the start tip's identity cannot pass
 * a policy CI would not: after a real merge the starting commit is a descendant of the start tip, so
 * the guard at the starting commit still reports any file the merge left at another value.
 *
 * The rule holds to these limits:
 * - It covers guarded file paths only. The checkout state names, the checkout start, the history
 *   head, the accepted debt and the main tip keep their own rules, and so does any other name under
 *   .git, where git stores no file.
 * - Identities are compared in the format the session pins use. An absent file matches only an
 *   absent file.
 * - When the start tip could not be read (`atStart` null), nothing is exempt.
 *
 * Pure. It judges pins only and never decides a verdict.
 */
import { CHECKOUT_START_NAME, EMPTY_SUBMODULES_NAME, SPARSE_STATE_NAME } from '../deps/worktree.js';
import { ACCEPTED_DEBT_NAME } from './debt-pin.js';
import type { SessionPins } from './guard.js';
import { HISTORY_HEAD_NAME } from './history-pin.js';
import { MAIN_TIP_NAME } from './main-tip-pin.js';

const OWN_RULES: ReadonlySet<string> = new Set([
  SPARSE_STATE_NAME,
  EMPTY_SUBMODULES_NAME,
  CHECKOUT_START_NAME,
  HISTORY_HEAD_NAME,
  ACCEPTED_DEBT_NAME,
  MAIN_TIP_NAME,
]);

/** Whether a session pin name is a guarded file path, which this rule may judge. */
export function isGuardedFilePinName(name: string): boolean {
  return !OWN_RULES.has(name) && name !== '.git' && !name.startsWith('.git/');
}

/**
 * The drifted names that still drift. `next` holds this stop's pins, and `atStart` the guarded file
 * identities at the start tip, in the session pin format, or null when they could not be read.
 */
export function driftAfterMerge(drifted: readonly string[], next: SessionPins, atStart: SessionPins | null): string[] {
  const still = drifted.filter((name) => {
    if (atStart === null || !isGuardedFilePinName(name)) return true;
    const now = Object.hasOwn(next, name) ? next[name] : undefined;
    const start = Object.hasOwn(atStart, name) ? atStart[name] : undefined;
    return now !== start;
  });
  return [...new Set(still)].sort();
}
