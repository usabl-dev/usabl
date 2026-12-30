/**
 * Floor entries saved with source markers in their keys, in the commands that write the floor and in
 * the debt history. Such an entry matches nothing, so nothing here may read its absence as a fix.
 */
import { describe, expect, it } from 'vitest';
import type { Draft, FloorEntry, ScreenScan } from '../../src/contracts/index.js';
import { runBaseline } from '../../src/baseline/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { runFloorPrune } from '../../src/floor/prune.js';
import { buildRecord } from '../../src/history/record.js';
import { testConfig } from '../helpers.js';
import { COMMIT_A, floorOf, POLICY, SCANNERS } from '../history/helpers.js';

const contrastAt = (elementPath: string): Draft => ({
  rule: 'color-contrast', layer: 'axe', severity: 'serious', evidenceClass: 'deterministic',
  screenId: 'clusters', elementPath, elementName: null, role: null,
  whatUserExperiences: 'Text is hard to read', why: '', fix: 'Raise the contrast', evidence: {}, confidence: 'fail',
});

const entryWith = (path: string, over: Partial<FloorEntry> = {}): FloorEntry => ({
  screenId: 'clusters', layer: 'axe', rule: 'color-contrast',
  elementKey: `clusters|color-contrast|struct:unknown:${path}`, identityBasis: 'structural', count: 1,
  ...over,
});

const MARKED = entryWith('p[data-source-line="15"]');
const PLAIN = entryWith('.tools>p');
const GONE = entryWith('.gone>p');

// A screen that showed it rendered, so an absent entry reads as fixed, or one that did not.
const scanWith = (drafts: Draft[], rendered = true): ScreenScan => ({
  screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', stops: [], drafts, gaps: [], applicability: [],
  reachedSelectorPresent: rendered ? true : null,
});

function depsWith(entries: FloorEntry[], scan: ScreenScan): ReturnType<typeof makeFakeDeps> {
  const files = {
    'usabl.config.json': '{}',
    'fixtures/app/src/ClustersPage.tsx': 'export {};\n',
    '.usabl-evidence.json': JSON.stringify(floorOf(entries)),
  };
  return makeFakeDeps({ files, headContents: files, scans: { clusters: scan } });
}

class MemoryFs {
  contents: string | null = null;
  async writeFile(_path: string, contents: string): Promise<void> {
    this.contents = contents;
  }
  entries(): FloorEntry[] {
    return (JSON.parse(this.contents ?? '{"entries":[]}') as { entries: FloorEntry[] }).entries;
  }
}

const SAVED_WITH_MARKERS =
  '1 floor entry on screen clusters (color-contrast) was saved with source markers, so it matches no accessibility barrier. ' +
  'Run usabl baseline to record what is there again.';

describe('usabl floor prune and entries saved with source markers', () => {
  it.each([[{}], [{ unconfirmed: true }]])('keeps one and names baseline, options %o', async (options) => {
    for (const rendered of [true, false]) {
      const fs = new MemoryFs();
      const outcome = await runFloorPrune(depsWith([MARKED], scanWith([contrastAt('.tools > p')], rendered)), testConfig(), fs, options);
      expect(outcome).toMatchObject({ exitCode: 0, wrote: false, prunedCount: 0, loweredCount: 0, keptUnconfirmedCount: 0, removedUnconfirmedCount: 0 });
      expect(outcome.message).toContain(SAVED_WITH_MARKERS);
      expect(outcome.message).not.toContain('floor prune');
    }
  });

  it('still removes an entry that is gone beside one it keeps', async () => {
    const fs = new MemoryFs();
    const outcome = await runFloorPrune(depsWith([MARKED, PLAIN, GONE], scanWith([contrastAt('.tools > p')])), testConfig(), fs);
    expect(outcome.prunedCount).toBe(1);
    expect(fs.entries()).toEqual([PLAIN, MARKED]);
    expect(outcome.message).toContain(SAVED_WITH_MARKERS);
  });
});

describe('usabl baseline and entries saved with source markers', () => {
  it('replaces one with what the scan found, even on a screen it cannot show rendered', async () => {
    for (const rendered of [true, false]) {
      const fs = new MemoryFs();
      const outcome = await runBaseline(depsWith([MARKED], scanWith([contrastAt('.tools > p')], rendered)), testConfig(), fs);
      expect(outcome.exitCode).toBe(0);
      expect(fs.entries()).toEqual([PLAIN]);
      expect(outcome.message).toContain('left out 1 floor entry that was saved with source markers, because it matches no accessibility barrier.');
      expect(outcome.message).not.toContain('due date');
      expect(outcome.message).not.toContain('floor prune');
    }
  });

  it('says so when an entry it leaves out had a due date', async () => {
    const due = '2027-03-01T00:00:00.000Z';
    const marked = { ...MARKED, due };
    const said = '1 of them had a due date, and the new entries do not keep it.';
    const plainRun = await runBaseline(depsWith([marked], scanWith([contrastAt('.tools > p')])), testConfig(), new MemoryFs());
    expect(plainRun.message).toContain(said);
    const withDue = await runBaseline(depsWith([marked], scanWith([contrastAt('.tools > p')])), testConfig(), new MemoryFs(), { due });
    expect(withDue.message).not.toContain(said);
  });

  it('says nothing about source markers when no entry has one', async () => {
    const outcome = await runBaseline(depsWith([PLAIN], scanWith([contrastAt('.tools > p')])), testConfig(), new MemoryFs());
    expect(outcome.message).not.toContain('source markers');
  });
});

describe('the debt history and entries saved with source markers', () => {
  it('records no observation for one, so its absence never counts as a fix', () => {
    const record = buildRecord({
      time: '2026-10-28T00:00:00.000Z', commit: COMMIT_A, sourceTree: 'tree-a', policyHash: POLICY,
      runnerVersion: '0.3.0-test', scannerVersions: SCANNERS, floor: floorOf([MARKED, GONE]), screens: [scanWith([])],
    });
    // The other absent entry is recorded, so the screen itself was read.
    expect(record.screens[0]!.identities.map((identity) => identity.count)).toEqual([0]);
  });
});
