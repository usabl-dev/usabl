/**
 * Floor entries saved with source markers, on each surface that says a floor entry was not seen.
 * Such an entry matches nothing, so no surface suggests pruning it: each one names `usabl baseline`.
 * An entry without markers keeps its own text, also beside a marked one.
 *
 * Every Result here is built from what the gate returns for a floor, so the surfaces read the fields
 * a run gives them. The overlay's functions are cut out of its client source and run on the payload
 * the host sends, with a stand-in document, so no browser starts.
 */
import { describe, expect, it } from 'vitest';
import type { FloorEntry, Result } from '../../src/contracts/index.js';
import { gate } from '../../src/gate/index.js';
import { formatSummary } from '../../src/output/summary.js';
import { overlayClientSource } from '../../src/surfaces/overlay-client.js';
import { projectOverlay } from '../../src/surfaces/overlay-host.js';
import { projectPrComment } from '../../src/surfaces/pr-comment.js';
import { floorOf, gateInputFor } from '../history/helpers.js';

const entry = (path: string, count = 1, rule = 'color-contrast'): FloorEntry => ({
  screenId: 'settings', layer: 'axe', rule,
  elementKey: `settings|${rule}|struct:unknown:${path}`, identityBasis: 'structural', count,
});
const MARKED = entry('p[data-source-line="15"]');
const MARKED_TOO = entry('li[data-source-line="7"]', 2);
const PLAIN = entry('.tools>p', 3);
const PLAIN_OTHER_RULE = entry('.tools>a', 4, 'link-name');

/** The Result of a run that saw none of these entries on a screen that showed it rendered. */
function resultFor(entries: FloorEntry[], version: 1 | 2 | 3 = 3): Result {
  const gated = gate(gateInputFor(floorOf(entries, version), [], ['settings']));
  return {
    schemaVersion: 'usabl.result.v1',
    verdict: gated.verdict,
    summary: gated.summary,
    screens: [],
    coverage: { changedFiles: [], affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: false },
    findings: gated.findings,
    receipt: null,
    dirtyGuardedPaths: [],
    exitCode: gated.exitCode,
    accessibilityVerdict: gated.accessibilityVerdict,
    accessibilityExitCode: gated.accessibilityExitCode,
    paidDownCount: gated.findings.filter((finding) => finding.status === 'fixed').length,
    floorHeadroom: gated.floorHeadroom,
    floorUnconfirmed: gated.floorUnconfirmed,
  };
}

const ONE = '1 floor entry was saved with source markers, so it matches nothing, and usabl baseline records those barriers again.';
const TWO = '2 floor entries were saved with source markers, so they match nothing, and usabl baseline records those barriers again.';
const PRUNE_NOTE = 'If they were fixed, run usabl floor prune to re-arm the floor.';
const closing = (count: number): string => `floor entries not observed this run: ${count} (if they were fixed, run usabl floor prune to re-arm)`;

describe('the terminal', () => {
  const linesOf = (result: Result): string[] => formatSummary(result).split('\n').map((line) => line.trim());

  it('names baseline and never prune when every entry is marked', () => {
    const lines = linesOf(resultFor([MARKED, MARKED_TOO]));
    expect(lines).toContain('floor entries saved with source markers: 2 entries');
    expect(lines).toContain(TWO);
    expect(lines).toContain('settings - color-contrast: 2 entries');
    expect(lines).toContain('floor entries not observed this run: 2 (saved with source markers, so they match nothing; run usabl baseline to record those barriers again)');
    expect(lines.join('\n')).not.toMatch(/floor prune|floor ahead of this run:/);
  });

  it('gives each group its own text in a mixed list', () => {
    const lines = linesOf(resultFor([MARKED, PLAIN_OTHER_RULE]));
    expect(lines).toContain('floor ahead of this run: 1 entry');
    expect(lines).toContain(PRUNE_NOTE);
    expect(lines).toContain('settings - link-name: floor records 4, this run saw 0');
    expect(lines.filter((line) => line.includes('floor records 4') || line.includes('floor records 1'))).toHaveLength(1);
    expect(lines).toContain(ONE);
    expect(lines).toContain('settings - color-contrast: 1 entry');
    expect(lines).toContain(closing(1));
    expect(lines).toContain('floor entries not observed this run: 1 (saved with source markers, so it matches nothing; run usabl baseline to record those barriers again)');
  });

  it('names every count an unmarked entry could hold when a marked one shares its screen and rule', () => {
    const lines = linesOf(resultFor([MARKED, PLAIN]));
    expect(lines).toContain('floor ahead of this run: 1 entry');
    expect(lines).toContain('settings - color-contrast: floor records 1 or 3, this run saw 0');
    expect(lines).toContain(ONE);
    // With equal counts there is nothing to tell apart.
    expect(linesOf(resultFor([MARKED, entry('.tools>p')]))).toContain('settings - color-contrast: floor records 1, this run saw 0');
  });

  it('keeps an entry this run saw some barriers at apart from a marked one on its screen and rule', () => {
    const base = resultFor([MARKED]);
    const partly = { screenId: 'settings', rule: 'color-contrast', recorded: 3, observed: 1 };
    for (const floorHeadroom of [[partly, ...base.floorHeadroom], [...base.floorHeadroom, partly]]) {
      const lines = linesOf({ ...base, floorHeadroom });
      expect(lines).toContain('floor ahead of this run: 1 entry');
      expect(lines).toContain('settings - color-contrast: floor records 3, this run saw 1');
      expect(lines).toContain('floor entries saved with source markers: 1 entry');
      expect(lines).toContain('settings - color-contrast: 1 entry');
    }
  });

  it('says it in the closing line for a floor whose counts are placeholders', () => {
    const lines = linesOf(resultFor([MARKED, PLAIN], 1));
    expect(lines).toContain(closing(1));
    expect(lines.filter((line) => line.includes('saved with source markers'))).toHaveLength(1);
  });

  it('keeps the text of unmarked entries exactly', () => {
    const out = formatSummary(resultFor([PLAIN, PLAIN_OTHER_RULE]));
    expect(out).toContain([
      '  floor ahead of this run: 2 entries',
      '    This run observed fewer deterministic accessibility barriers at these identities than the floor records.',
      `    ${PRUNE_NOTE}`,
      '    If the page shows less content today, nothing needs to change.',
      '    settings - color-contrast: floor records 3, this run saw 0',
      '    settings - link-name: floor records 4, this run saw 0',
    ].join('\n'));
    expect(out).toContain(`  ${closing(2)}`);
    expect(out).not.toContain('source markers');
  });
});

describe('the pull request comment', () => {
  it('names baseline and never prune when every entry is marked', () => {
    const out = projectPrComment(resultFor([MARKED, MARKED_TOO]));
    expect(out).toContain('- floor entries not observed this run: 2 (saved with source markers, so they match nothing; run usabl baseline to record those barriers again)');
    expect(out).not.toContain('floor prune');
  });

  it('gives each group its own line in a mixed list, and keeps the unmarked line exactly', () => {
    const mixed = projectPrComment(resultFor([MARKED, PLAIN]));
    expect(mixed).toContain(`- ${closing(1)}`);
    expect(mixed).toContain('- floor entries not observed this run: 1 (saved with source markers,');
    const plain = projectPrComment(resultFor([PLAIN, PLAIN_OTHER_RULE]));
    expect(plain).toContain(`- ${closing(2)}`);
    expect(plain).not.toContain('source markers');
  });
});

describe('the overlay panel', () => {
  interface Node {
    text: string[];
    appendChild(child: Node): void;
  }
  const make = (_tag: string, _className: string, text?: unknown): Node => {
    const node: Node = {
      text: text === undefined ? [] : [String(text)],
      appendChild: (child) => void node.text.push(...child.text),
    };
    return node;
  };
  const constant = (name: string): string => {
    const start = overlayClientSource.indexOf(`\n  const ${name} = `);
    return overlayClientSource.slice(start, overlayClientSource.indexOf(';\n', start) + 2);
  };
  const clientFunction = (name: string): string => {
    const start = overlayClientSource.indexOf(`\n  function ${name}(`);
    if (start < 0) throw new Error(`the overlay client has no function ${name}`);
    return overlayClientSource.slice(start, overlayClientSource.indexOf('\n  }\n', start) + 5);
  };
  const FUNCTIONS = ['renderFloorHeadroom', 'renderFloorSourceMarked', 'renderFloorUnconfirmed', 'appendFloorGroups', 'renderFloorPaidDown'];
  const load = (): { appendFloorGroups: (parent: Node, payload: unknown) => void; renderFloorPaidDown: (payload: unknown) => Node | null } =>
    new Function(
      'make',
      `${['HEADROOM_HEADING', 'HEADROOM_NOTE', 'UNCONFIRMED_HEADING'].map(constant).join('')}${FUNCTIONS.map(clientFunction).join('')}
       return { appendFloorGroups, renderFloorPaidDown };`,
    )(make) as ReturnType<typeof load>;

  function shown(result: Result): { groups: string[]; closing: string[] } {
    const client = load();
    const payload = projectOverlay(result);
    const parent = make('div', '');
    client.appendFloorGroups(parent, payload);
    return { groups: parent.text, closing: client.renderFloorPaidDown(payload)?.text ?? [] };
  }

  const notObserved = (count: number): string =>
    `${count} floor ${count === 1 ? 'entry' : 'entries'} recorded an accessibility barrier this run did not observe on a cleanly scanned screen. ${PRUNE_NOTE}`;

  it('names baseline and never prune when every entry is marked', () => {
    const { groups, closing: end } = shown(resultFor([MARKED, MARKED_TOO]));
    expect(groups).toEqual(['Floor entries saved with source markers', '2 entries', TWO, 'settings - color-contrast', '2 entries']);
    expect(end).toEqual(['Floor entries not observed this run', TWO]);
  });

  it('gives each group its own text in a mixed list', () => {
    const { groups, closing: end } = shown(resultFor([MARKED, PLAIN_OTHER_RULE]));
    expect(groups).toEqual([
      'Floor ahead of this run', '1 entry',
      'This run observed fewer deterministic accessibility barriers at these identities than the floor records.',
      PRUNE_NOTE,
      'If the page shows less content today, nothing needs to change.',
      'settings - link-name', 'floor records 4, this run saw 0',
      'Floor entries saved with source markers', '1 entry', ONE, 'settings - color-contrast', '1 entry',
    ]);
    expect(end).toEqual(['Floor entries not observed this run', notObserved(1), ONE]);
  });

  it('keeps the text and the payload of unmarked entries', () => {
    const result = resultFor([PLAIN, PLAIN_OTHER_RULE]);
    const payload = projectOverlay(result);
    expect(payload.floorHeadroom).toEqual(result.floorHeadroom);
    expect(payload).not.toHaveProperty('floorSourceMarked');
    const { groups, closing: end } = shown(result);
    expect(groups.join('\n')).not.toContain('source markers');
    expect(end).toEqual(['Floor entries not observed this run', notObserved(2)]);
  });
});
