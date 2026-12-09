/**
 * A search that skips a run after a miss finds exactly what the plain search finds only while its
 * pattern, its start, and its run agree. That agreement was proven for the texts written below. An
 * edit to any one of them makes this test fail, so whoever makes it has to look at all three again:
 * every match must begin where the start matches, every character the start takes must be one the
 * run takes, and the character the pattern needs after its run must be one the run never takes.
 * Then update the agreement test's reference if the output was meant to change, and this list.
 */
import { describe, expect, it } from 'vitest';
import { searchesThatSkipMisses } from '../../src/surfaces/scrub.js';

// Joined at run time so no token-shaped string sits in the source.
const JWT_OPEN = 'ey' + 'J';
const JWT_THREE = String.raw`\b(${JWT_OPEN}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b`;
const JWT_TWO = String.raw`\b${JWT_OPEN}[A-Za-z0-9_-]{6,}\.${JWT_OPEN}[A-Za-z0-9_-]*`;
const URL_IN_TEXT = String.raw`\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>${'`'}]+`;

/** The source and the flags, in sorted order, of a regular expression written as text. */
function parts(written: string): { source: string; flags: string } {
  const end = written.lastIndexOf('/');
  return { source: written.slice(1, end), flags: sorted(written.slice(end + 1)) };
}

function sorted(flags: string): string {
  return [...flags].sort().join('');
}

describe('searches that skip a run after a miss', () => {
  it('keeps each pattern beside the start and the run its skip was proven for', () => {
    expect(searchesThatSkipMisses()).toStrictEqual([
      {
        pattern: `/${JWT_THREE}/g`,
        start: String.raw`/\b${JWT_OPEN}/g`,
        attempt: `/${JWT_THREE}/y`,
        run: '/[A-Za-z0-9_-]*/y',
      },
      {
        pattern: `/${JWT_TWO}/g`,
        start: String.raw`/\b${JWT_OPEN}/g`,
        attempt: `/${JWT_TWO}/y`,
        run: '/[A-Za-z0-9_-]*/y',
      },
      {
        pattern: `/${URL_IN_TEXT}/gi`,
        start: String.raw`/\b[a-z]/gi`,
        attempt: `/${URL_IN_TEXT}/iy`,
        run: '/[a-z0-9+.-]*/iy',
      },
    ]);
  });

  it('builds the start, the attempt, and the run with the flags of the pattern', () => {
    for (const search of searchesThatSkipMisses()) {
      const pattern = parts(search.pattern);
      const own = pattern.flags.replace(/[gy]/g, '');
      expect(parts(search.attempt).source, search.pattern).toBe(pattern.source);
      expect(parts(search.attempt).flags, search.pattern).toBe(sorted(`${own}y`));
      expect(parts(search.start).flags, search.pattern).toBe(sorted(`${own}g`));
      expect(parts(search.run).flags, search.pattern).toBe(sorted(`${own}y`));
    }
  });
});
