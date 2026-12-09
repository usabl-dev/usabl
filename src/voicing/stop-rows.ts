/**
 * The table row of the element that has focus at each stop of an interaction contract, read at the
 * stop. A later step of the same contract can insert, remove, or sort table rows, and a stop's path
 * names its element by its place. Read after the contract, the path can then name a control in
 * another row, and a new accessibility barrier could read as one the floor accepts in that row.
 */
import type { Draft, Page, TranscriptStop } from '../contracts/index.js';
import { type CarriedRow, readElementRow, withCarriedRow } from '../providers/row-scope.js';
import type { StepObserver } from './silent-change.js';

/** One stop's row, with the focus path it was read at. */
export interface StopRow {
  path: string;
  row: CarriedRow;
}

/** Each stop's row, by stop index. */
export type StopRows = ReadonlyMap<number, StopRow>;

/**
 * A step observer that reads the row of the focused element right after each stop is read, and
 * then hands each call on to the next observer. It reads by the focus path, the same way a read
 * after the contract finds the element, so a page that holds still gets the same row either way.
 */
export function readingStopRows(rows: Map<number, StopRow>, next?: StepObserver): StepObserver {
  return {
    start: (drain) => next?.start(drain),
    before: async (page, step, index) => next?.before(page, step, index),
    after: async (page: Page, step, index, window) => {
      let path: string | null = null;
      try {
        path = await page.activePath();
      } catch {
        path = null;
      }
      rows.set(index, { path: path ?? '', row: path === null ? { kind: 'unkeyed', reason: 'read-failed' } : await readElementRow(page, path) });
      await next?.after(page, step, index, window);
    },
    threw: (step, index, error) => next?.threw(step, index, error),
  };
}

/**
 * The draft with the row read at its stop. With no rows, the draft is left for the read when its
 * provider returns. A stop with no row read, or one read where focus no longer was, carries a
 * failed read, which the scan discloses as a gap, never a row.
 */
export function carryStopRow(draft: Draft, stop: TranscriptStop, rows: StopRows | undefined): Draft {
  if (rows === undefined) return draft;
  const read = rows.get(stop.index);
  return withCarriedRow(draft, read !== undefined && read.path === stop.elementPath ? read.row : { kind: 'unkeyed', reason: 'read-failed' });
}
