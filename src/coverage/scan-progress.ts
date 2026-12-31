/**
 * How far a run is, one screen at a time, for a caller that shows it to a person.
 *
 * It is one way. The run hands out counts and the screen id, never the scan itself, and reads
 * nothing back, so a caller cannot change what the run decides. It never decides a verdict.
 */
import type { EvidenceFloor, ScreenScan } from '../contracts/index.js';
import { deterministicCountsByIdentity } from '../gate/index.js';
import { boundField } from '../output/bounded-text.js';
import { hasKnownLimits } from '../output/notes.js';
import { identitySchemeFor } from '../primitives/identity.js';
import { scrubString } from '../surfaces/scrub.js';
import { markUnseenScreens } from './unseen.js';

type ScreenState =
  | { state: 'started' }
  | {
      state: 'finished';
      // The accessibility barriers on this screen, counted as the Result lists them: once for each
      // identity, recorded and waived ones included, advisory ones left out.
      problems: number;
      // Undecided checks, including any the team has already reviewed.
      undecided: number;
      // Whether part of this screen, or all of it, was not checked.
      hasGap: boolean;
      // A listed region was not checked. No note text leaves the scan.
      knownLimits: boolean;
    };

export type ScanProgress = {
  // The planned id, from the config, the routes or the docs manifest. Never text from the page.
  screenId: string;
  // Which screen of the run this is, from 1, and how many the run scans.
  number: number;
  total: number;
} & ScreenState;

/**
 * Deliver events in order without making a scan wait on a caller. A baseline shares one
 * reporter across both scans. After a failure, drop queued events and warn only once.
 */
export function progressReporter<T>(report: (event: T) => void): (event: T) => void {
  let pending: Promise<unknown> | undefined;
  let listening = true;
  const failed = (error: unknown): void => {
    listening = false;
    let reason = 'it gave no readable error';
    try {
      reason = boundField(scrubString(error instanceof Error ? error.message : String(error)), 'gapReason');
    } catch {
      // Anything can be thrown, and a value that cannot become text must not end the run either.
    }
    process.emitWarning(`usabl stopped reporting progress, because the progress callback failed: ${reason}. The check goes on.`);
  };
  const send = (event: T): Promise<unknown> | undefined => {
    if (!listening) return;
    try {
      const returned: unknown = report(event);
      if (returned instanceof Promise) return returned.catch(failed);
    } catch (error) {
      failed(error);
    }
  };
  return (event) => {
    pending = pending === undefined ? send(event) : pending.then(() => send(event));
  };
}

/** A scan that ends the run gets no finish. The Result says why. */
export function scanProgress(
  report: ((progress: ScanProgress) => void) | undefined,
  planned: ReadonlyArray<{ screenId: string }>,
  floor: EvidenceFloor,
): { started(index: number): void; finished(index: number, scan: ScreenScan): void } {
  const send = report === undefined ? undefined : progressReporter(report);
  const tell = (index: number, stateOf: () => ScreenState): void => {
    // Build the event here so an error in the count reaches the run as an engine error.
    send?.({ screenId: planned[index]!.screenId, number: index + 1, total: planned.length, ...stateOf() });
  };
  return {
    started: (index) => tell(index, () => ({ state: 'started' })),
    finished: (index, scan) =>
      tell(index, () => {
        // The run's own rule for a page it never saw, so a blank page never reads as barriers here.
        const { screens } = markUnseenScreens([scan]);
        const { drafts, gaps } = screens[0]!;
        // The gate's own count, under the keys it compares this floor with.
        const scheme = identitySchemeFor(floor);
        const problems = deterministicCountsByIdentity(drafts.filter((draft) => draft.confidence === 'fail'), scheme).size;
        const undecided = deterministicCountsByIdentity(drafts, scheme).size - problems;
        return { state: 'finished', problems, undecided, hasGap: gaps.length > 0, knownLimits: hasKnownLimits({ screens }) };
      }),
  };
}
