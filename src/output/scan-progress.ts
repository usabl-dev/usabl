/** The terminal line for one scanned screen. Text only: it never mints a verdict. */
import type { ScanProgress } from '../coverage/scan-progress.js';
import { printedScreen } from '../surfaces/scrub.js';

/**
 * One plain line for a screen that finished, or null for one that has only started. `scan` is set by
 * a command that scans twice. The count is of what is on the screen, recorded barriers included, so
 * the line says what was found and never whether it blocks. A screen with a gap says that first and
 * never reads as one without a barrier.
 */
export function scanProgressLine(progress: ScanProgress & { scan?: 1 | 2 }): string | null {
  if (progress.state === 'started') return null;
  const { problems, undecided } = progress;
  const said: string[] = [];
  if (progress.hasGap) said.push('not fully checked');
  if (problems > 0) {
    said.push(`${problems} accessibility barrier${problems === 1 ? '' : 's'} observed (includes any recorded or waived)`);
  }
  if (undecided > 0) said.push(`${undecided} automated check${undecided === 1 ? ' was' : 's were'} undecided`);
  if (said.length === 0) said.push('automated checks found no confirmed accessibility barriers');
  if (progress.knownLimits) said.push('with known limits');
  const scan = progress.scan === undefined ? '' : `scan ${progress.scan} of 2, `;
  return `${scan}screen ${progress.number} of ${progress.total}, ${printedScreen(progress.screenId)}: ${said.join(', ')}`;
}
