/**
 * Which floor entries a run did not see were saved with source markers in their keys, and the words
 * every surface prints for them.
 *
 * Such an entry matches nothing (isSourceMarked), so its absence is not a fix and pruning is the
 * wrong step: `usabl baseline` is the one that records what is on the page. The gate lists it with
 * the other entries the floor is ahead of. A headroom entry names a screen and a rule only, but the
 * gate also makes one `fixed` finding for each entry it saw nothing at, and that finding holds the
 * key, so the marked entries are counted there.
 *
 * An entry on `floorUnconfirmed` has no finding and no key on the Result, so it cannot be told apart
 * here and keeps its own notice.
 *
 * This unit formats text only. It must never decide a verdict. A Result can be composed outside the
 * engine, so each field is checked before it is read.
 */
import type { Finding, FloorHeadroom, Result } from '../contracts/index.js';
import { isSourceMarked } from '../primitives/identity.js';

export const SOURCE_MARKED_HEADING = 'floor entries saved with source markers';

/** The one sentence for a group of marked entries. */
export function sourceMarkedNotice(count: number): string {
  const one = count === 1;
  return (
    `${count} floor ${one ? 'entry was' : 'entries were'} saved with source markers, so ${one ? 'it matches' : 'they match'} nothing, ` +
    'and usabl baseline records those barriers again.'
  );
}

/** Headroom for entries without markers, and marked entries counted by screen and rule. */
export interface HeadroomSplit {
  // recorded is a text such as "1 or 3" when a marked entry shares the screen and rule and the
  // Result does not say which recorded count is whose.
  unmarked: Array<Omit<FloorHeadroom, 'recorded'> & { recorded: number | string }>;
  marked: Array<{ screenId: string; rule: string; entries: number }>;
}

const groupKey = (value: { screenId: unknown; rule: unknown }): string => JSON.stringify([value.screenId, value.rule]);

function isMarkedFinding(finding: Finding): boolean {
  const value: unknown = finding;
  if (value === null || typeof value !== 'object') return false;
  return finding.status === 'fixed' && typeof finding.elementKey === 'string' && isSourceMarked(finding);
}

function markedFindings(result: Result): Finding[] {
  const findings: unknown = result.findings;
  return Array.isArray(findings) ? (findings as Finding[]).filter(isMarkedFinding) : [];
}

/** The floor headroom, with the entries saved with source markers taken out and counted apart. */
export function splitHeadroom(result: Result): HeadroomSplit {
  const headroom = result.floorHeadroom ?? [];
  const markedCounts = new Map<string, number>();
  for (const finding of markedFindings(result)) {
    markedCounts.set(groupKey(finding), (markedCounts.get(groupKey(finding)) ?? 0) + 1);
  }
  const split: HeadroomSplit = { unmarked: [], marked: [] };
  const seen = new Set<string>();
  for (const entry of headroom) {
    const key = groupKey(entry);
    const markedHere = markedCounts.get(key) ?? 0;
    // A marked entry matches nothing, so only an entry this run saw nothing at can be one.
    if (markedHere === 0 || entry.observed !== 0) {
      split.unmarked.push(entry);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    const absent = headroom.filter((other) => other.observed === 0 && groupKey(other) === key);
    const entries = Math.min(markedHere, absent.length);
    split.marked.push({ screenId: entry.screenId, rule: entry.rule, entries });
    const counts = [...new Set(absent.map((other) => other.recorded))].sort((a, b) => a - b);
    const recorded = counts.length === 1 ? counts[0]! : counts.join(' or ');
    for (let left = absent.length - entries; left > 0; left -= 1) split.unmarked.push({ ...entry, recorded });
  }
  return split;
}

/** The floor entries this run did not observe, split the same way. Only a whole number is split. */
export function splitNotObserved(result: Result): { unmarked: number; marked: number } {
  const total = result.paidDownCount;
  if (!Number.isInteger(total) || total <= 0) return { unmarked: total, marked: 0 };
  const marked = Math.min(markedFindings(result).length, total);
  return { unmarked: total - marked, marked };
}

/** The closing line the terminal and the pull request comment print for the marked entries. */
export function sourceMarkedNotObservedLine(count: number): string {
  return (
    `floor entries not observed this run: ${count} (saved with source markers, so ${count === 1 ? 'it matches' : 'they match'} nothing; ` +
    'run usabl baseline to record those barriers again)'
  );
}
