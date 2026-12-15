import { describe, expect, it } from 'vitest';
import type { Result } from '../../src/contracts/index.js';
import { overlayClientSource } from '../../src/surfaces/overlay-client.js';
import { projectOverlay } from '../../src/surfaces/overlay-host.js';

/**
 * The overlay client's own screen and gap matching, run on what the host really sends it.
 *
 * The host scrubs the Result before the client sees it, so a screen url and a gap ref that held a
 * credential-like value now hold the redaction mark. The browser's live location still holds the
 * value. These tests cut the matching functions out of the client source and run them on the
 * projection, so they hold the code the browser runs, not a copy of it.
 */

const MATCHING = ['normalizePath', 'pathnameOf', 'locationKeyOf', 'matchesAcrossMarks', 'locationMatchScore', 'namesAScreen', 'gapsForScreen', 'partitionByScreen'];

function clientFunction(name: string): string {
  // Each top-level function in the client starts at two spaces and ends at the first line that is
  // exactly two spaces and a closing brace.
  const start = overlayClientSource.indexOf(`\n  function ${name}(`);
  if (start < 0) {
    throw new Error(`the overlay client has no function ${name}`);
  }
  const end = overlayClientSource.indexOf('\n  }\n', start);
  return overlayClientSource.slice(start + 1, end + 4);
}

interface Partition {
  matched: boolean;
  currentScreenId: string | null;
  gap: { ref: string } | null;
  unattributedGaps: number;
}

const client = new Function(`${MATCHING.map(clientFunction).join('\n')}\nreturn { normalizePath, partitionByScreen };`)() as {
  normalizePath: (path: string) => string;
  partitionByScreen: (payload: unknown, currentPath: string, currentLocation: string) => Partition;
};

/** Runs the client's partition as it runs on the live page at this url. */
function onLivePage(payload: unknown, liveUrl: string): Partition {
  const live = new URL(liveUrl);
  // The same key liveLocationKey builds from window.location.
  const location = client.normalizePath(live.pathname) + live.search + live.hash;
  return client.partitionByScreen(payload, live.pathname, location);
}

function resultWith(
  affected: Array<{ screenId: string; url: string }>,
  gapRefs: string[],
): Result {
  return {
    schemaVersion: 'usabl.result.v1',
    verdict: 'not_covered',
    summary: 'not covered: a screen was not checked',
    screens: [],
    coverage: {
      changedFiles: ['src/agenda.tsx'],
      affected: affected.map((screen) => ({ ...screen, provenance: 'route-graph' as const })),
      unresolvedFiles: [],
      gaps: gapRefs.map((ref) => ({
        ref,
        state: 'not-covered' as const,
        reason: 'usabl did not see this screen, so its findings were dropped.',
      })),
      nothingToCheck: false,
    },
    findings: [],
    receipt: null,
    dirtyGuardedPaths: [],
    exitCode: 1,
    accessibilityVerdict: null,
    accessibilityExitCode: 0,
    paidDownCount: 0,
    floorHeadroom: [],
    floorUnconfirmed: [],
  };
}

const ORIGIN = 'http://127.0.0.1:5173';

describe('the overlay places a gap on a screen whose url held a redacted value', () => {
  // Each suffix is one the scrub redacts. Before this matching, every one of them hid the gap of a
  // screen usabl did not see, and the panel then said there were no findings on this screen.
  const REDACTED_SUFFIXES = [
    '?session=demo',
    '?token=abc',
    '?token=SECRETPOISON',
    '?api_key=abc',
    '#access_token=abc',
    ';jsessionid=abc',
    '?sessionsPerPage=20',
    '?signature_date=2024-01-01',
    '?secretary=bob',
    '?password=x',
    '?secret=x',
  ];

  it.each(REDACTED_SUFFIXES)('shows the gap for /agenda%s on that page, and places it', (suffix) => {
    const url = `${ORIGIN}/agenda${suffix}`;
    const payload = projectOverlay(resultWith([{ screenId: 'agenda', url }], [url]));
    const ref = payload.coverage.gaps[0]?.ref ?? '';
    // The case is only worth holding if the scrub really changed the ref.
    expect(ref).toContain('[REDACTED]');
    expect(payload.coverage.affected[0]?.url).toBe(ref);

    const partition = onLivePage(payload, url);
    expect(partition.matched).toBe(true);
    expect(partition.currentScreenId).toBe('agenda');
    expect(partition.gap?.ref).toBe(ref);
    expect(partition.unattributedGaps).toBe(0);
  });

  it.each(['/reset/done', '/reset/a/b/settings'])('prefers the exact screen and gap at %s', (path) => {
    const marked = '/reset/[REDACTED]';
    const affected = [
      { screenId: 'reset', url: marked },
      { screenId: 'specific', url: path },
    ];
    for (const screens of [affected, [...affected].reverse()]) {
      const payload = resultWith(screens, [marked, path]);
      const partition = onLivePage(payload, ORIGIN + path);
      expect(partition.currentScreenId).toBe('specific');
      expect(partition.gap?.ref).toBe(path);
    }
  });

  it.each(['/reset/done', '/reset/done/[REDACTED]'])('keeps a gap on its own affected screen when %s wins', (specific) => {
    const masked = '/reset/[REDACTED]';
    const affected = [
      { screenId: 'reset', url: masked },
      { screenId: 'specific', url: specific },
    ];
    for (const screens of [affected, [...affected].reverse()]) {
      const payload = resultWith(screens, [masked]);
      const current = onLivePage(payload, ORIGIN + specific.replace('[REDACTED]', 'details'));
      expect(current.currentScreenId).toBe('specific');
      expect(current.gap).toBeNull();
      expect(current.unattributedGaps).toBe(0);
      expect(onLivePage(payload, ORIGIN + '/reset/start').gap?.ref).toBe(masked);
    }
  });

  it.each([
    ['/reset/[REDACTED]?view=one', '/reset/done?view=two', '/reset/done?view=one', '/reset/done?view=two'],
    ['/reset/[REDACTED]#one', '/reset/done#two', '/reset/done#one', '/reset/done#two'],
    ['/reset/done?view=[REDACTED]', '/reset/done?view=two', '/reset/done?view=one', '/reset/done?view=two'],
    ['/reset/done#[REDACTED]', '/reset/done#two', '/reset/done#one', '/reset/done#two'],
    ['/reset/[REDACTED]', '/reset/done', '/reset/start?tab=one', '/reset/done?tab=one'],
  ])('places the gap from %s only on its matching page', (masked, specific, liveMasked, liveSpecific) => {
    const affected = [{ screenId: 'masked', url: masked }, { screenId: 'specific', url: specific }];
    for (const screens of [affected, [...affected].reverse()]) {
      const payload = resultWith(screens, [masked]);
      const own = onLivePage(payload, ORIGIN + liveMasked);
      expect(own.currentScreenId).toBe('masked');
      expect(own.gap?.ref).toBe(masked);
      const other = onLivePage(payload, ORIGIN + liveSpecific);
      expect(other.currentScreenId).toBe('specific');
      expect(other.gap).toBeNull();
      expect(other.unattributedGaps).toBe(0);
    }
  });

  it('still tells ?view=b apart from ?view=a, which hold no mark', () => {
    const views = (gapRef: string) =>
      projectOverlay(
        resultWith(
          [
            { screenId: 'report-a', url: `${ORIGIN}/report?view=a` },
            { screenId: 'jobs', url: `${ORIGIN}/jobs` },
          ],
          [gapRef],
        ),
      );

    const other = onLivePage(views('/report?view=b'), `${ORIGIN}/report?view=a`);
    expect(other.currentScreenId).toBe('report-a');
    expect(other.gap).toBeNull();
    expect(other.unattributedGaps).toBe(1);

    const same = onLivePage(views('/report?view=a'), `${ORIGIN}/report?view=a`);
    expect(same.gap?.ref).toBe('/report?view=a');
    expect(same.unattributedGaps).toBe(0);
  });

  it('reads a mark as one value only, never as another parameter or the hash', () => {
    const url = `${ORIGIN}/agenda?session=demo`;
    const payload = projectOverlay(resultWith([{ screenId: 'agenda', url }], [url]));

    // The screen is the same path, but these pages differ from the gap in more than the value.
    expect(onLivePage(payload, `${ORIGIN}/agenda?session=demo&view=a`).gap).toBeNull();
    expect(onLivePage(payload, `${ORIGIN}/agenda?session=demo#top`).gap).toBeNull();
    expect(onLivePage(payload, `${ORIGIN}/agenda?other=demo`).gap).toBeNull();
    // A page that differs only in the removed value gets the gap: shown where it may not belong,
    // never hidden.
    expect(onLivePage(payload, `${ORIGIN}/agenda?session=other`).gap?.ref).toBe(payload.coverage.gaps[0]?.ref);
  });

  it('keeps the rest of a redacted location exact', () => {
    const url = `${ORIGIN}/agenda?session=demo&view=a`;
    const payload = projectOverlay(
      resultWith([{ screenId: 'agenda', url }], [`${ORIGIN}/agenda?session=demo&view=b`]),
    );
    const partition = onLivePage(payload, url);
    expect(partition.currentScreenId).toBe('agenda');
    expect(partition.gap).toBeNull();
    // No affected screen is at view=b, so the panel says it could not place the gap.
    expect(partition.unattributedGaps).toBe(1);
  });

  it('places a redacted gap of another screen on that screen, not as unplaced', () => {
    const agenda = `${ORIGIN}/agenda?session=demo`;
    const payload = projectOverlay(
      resultWith(
        [
          { screenId: 'agenda', url: agenda },
          { screenId: 'jobs', url: `${ORIGIN}/jobs` },
        ],
        [agenda],
      ),
    );
    const partition = onLivePage(payload, `${ORIGIN}/jobs`);
    expect(partition.currentScreenId).toBe('jobs');
    expect(partition.gap).toBeNull();
    expect(partition.unattributedGaps).toBe(0);
  });

  it('matches a path parameter in the screen url to the live path', () => {
    const url = `${ORIGIN}/agenda;jsessionid=abc`;
    const payload = projectOverlay(
      resultWith(
        [
          { screenId: 'agenda', url },
          { screenId: 'jobs', url: `${ORIGIN}/jobs` },
        ],
        [],
      ),
    );
    expect(onLivePage(payload, url).currentScreenId).toBe('agenda');
    expect(onLivePage(payload, `${ORIGIN}/agenda;jsessionid=other`).currentScreenId).toBe('agenda');
    expect(onLivePage(payload, `${ORIGIN}/agendas`).currentScreenId).toBeNull();
    expect(onLivePage(payload, `${ORIGIN}/jobs`).currentScreenId).toBe('jobs');
  });
});
