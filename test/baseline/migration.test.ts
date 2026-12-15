/**
 * `usabl baseline` is the command that replaces an old floor. The gaps the gate raises because the
 * committed floor is old, the version 1 placeholder counts and the version 2 floor that predates
 * row keys, are about that floor, so they must not stop the baseline that replaces it. A real
 * measurement gap still does.
 */
import { describe, expect, it } from 'vitest';
import type { Deps, Draft, ScreenScan } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { runBaseline } from '../../src/baseline/index.js';
import { parseEvidenceFloor } from '../../src/evidence/floor.js';
import { run } from '../../src/run.js';
import { testConfig } from '../helpers.js';

function buttonInRow(row: string): Draft {
  return {
    rule: 'pf-icon-button-name', layer: 'pf', severity: 'serious', evidenceClass: 'deterministic',
    screenId: 'clusters', elementPath: 'main > table > tbody > tr > td > button', elementName: null, role: 'button',
    whatUserExperiences: '', why: '', fix: '',
    evidence: { extra: { rowScope: { table: '0000000000000000', row, role: 'button', path: 'td:nth-child(2)>button:nth-child(1)' } } },
    confidence: 'fail',
  };
}

const named: Draft = {
  rule: 'color-contrast', layer: 'axe', severity: 'serious', evidenceClass: 'deterministic',
  screenId: 'clusters', elementPath: 'main > p', elementName: 'Save', role: 'button',
  whatUserExperiences: '', why: '', fix: '', evidence: { name: { value: 'Save', source: 'ax-tree', fromTree: true } },
  confidence: 'fail',
};

function scan(drafts: Draft[], gaps: ScreenScan['gaps'] = []): ScreenScan {
  return { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', stops: [], drafts, gaps, applicability: [], reachedSelectorPresent: null };
}

function depsWith(floor: unknown, scans: ScreenScan[]): Deps {
  const files = {
    'usabl.config.json': '{}',
    'fixtures/app/src/ClustersPage.tsx': 'export {};\n',
    '.usabl-evidence.json': JSON.stringify(floor),
  };
  const base = makeFakeDeps({ files, headContents: files });
  let calls = 0;
  return { ...base, checkRunner: { scan: async () => scans[Math.min(calls++, scans.length - 1)]! } };
}

async function baseline(deps: Deps) {
  let written: string | null = null;
  const outcome = await runBaseline(deps, testConfig(), { writeFile: async (_p, c) => { written = c; } });
  return { outcome, written: written as string | null };
}

// An icon button with no name that sits in no table row, so it keys by count under every scheme.
const buttonOutsideRows: Draft = {
  rule: 'pf-icon-button-name', layer: 'pf', severity: 'serious', evidenceClass: 'deterministic',
  screenId: 'clusters', elementPath: 'main > header > button', elementName: null, role: 'button',
  whatUserExperiences: '', why: '', fix: '', evidence: {}, confidence: 'fail',
};

const A = 'aaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbb';

describe('baseline over an old floor', () => {
  it('replaces a version 2 floor with keyed rows by a complete version 3 floor', async () => {
    const v2 = { version: 2, entries: [{ screenId: 'clusters', layer: 'pf', rule: 'pf-icon-button-name', elementKey: null, identityBasis: 'count', count: 2 }] };
    const { outcome, written } = await baseline(depsWith(v2, [scan([buttonInRow(A), buttonInRow(B)])]));
    expect(outcome.exitCode).toBe(0);
    const floor = parseEvidenceFloor(JSON.parse(written ?? ''));
    expect(floor.version).toBe(3);
    expect(floor.scope).toBeUndefined();
    expect(floor.entries.map((e) => e.identityBasis)).toEqual(['row', 'row']);
  });

  it('replaces a version 1 floor with placeholder counts by a complete version 3 floor', async () => {
    const v1 = { version: 1, entries: [{ screenId: 'clusters', layer: 'axe', rule: 'color-contrast', elementKey: 'clusters|color-contrast|name:save', identityBasis: 'name', count: 1 }] };
    const { outcome, written } = await baseline(depsWith(v1, [scan([named])]));
    expect(outcome.exitCode).toBe(0);
    const floor = parseEvidenceFloor(JSON.parse(written ?? ''));
    expect(floor.version).toBe(3);
    expect(floor.scope).toBeUndefined();
    expect(floor.entries).toHaveLength(1);
  });

  it('still refuses when a screen has a measurement gap, whatever the old floor is', async () => {
    const v2 = { version: 2, entries: [{ screenId: 'clusters', layer: 'pf', rule: 'pf-icon-button-name', elementKey: null, identityBasis: 'count', count: 2 }] };
    const gap = [{ ref: 'http://127.0.0.1:5173/clusters', state: 'not-covered' as const, reason: 'page rendered nothing' }];
    const { outcome, written } = await baseline(depsWith(v2, [scan([buttonInRow(A)], gap)]));
    expect(outcome.exitCode).toBe(3);
    expect(written).toBeNull();
  });

  it('refuses on a measurement gap whose ref happens to be the floor file name', async () => {
    // Only the gate knows which gaps come from comparing against the floor. A check runner can name
    // any ref, so a ref equal to the floor file name must not make a measurement gap disappear.
    const v2 = { version: 2, entries: [{ screenId: 'clusters', layer: 'pf', rule: 'pf-icon-button-name', elementKey: null, identityBasis: 'count', count: 2 }] };
    const gap = [{ ref: '.usabl-evidence.json', state: 'not-covered' as const, reason: 'the scanner could not finish this screen' }];
    const { outcome, written } = await baseline(depsWith(v2, [scan([buttonInRow(A)], gap)]));
    expect(outcome.exitCode).toBe(3);
    expect(written).toBeNull();
  });

  it('does not carry an unconfirmed version 2 count entry into a version 3 floor as a count', async () => {
    // The version 2 entry counted icon buttons in every table row as one identity. This run did not
    // see them and has nothing to show that part of the page rendered, so the entry is unconfirmed.
    const v2 = { version: 2, entries: [{ screenId: 'clusters', layer: 'pf', rule: 'pf-icon-button-name', elementKey: null, identityBasis: 'count', count: 2 }] };
    const { outcome, written } = await baseline(depsWith(v2, [scan([named])]));

    // Whatever floor is on disk after the baseline, a new icon button with no name outside any table
    // row is debt nobody recorded. It must not read as carried.
    const onDisk = written ?? JSON.stringify(v2);
    const later = makeFakeDeps({
      files: { 'usabl.config.json': '{}', 'fixtures/app/src/ClustersPage.tsx': 'export {};\n', '.usabl-evidence.json': onDisk },
      headContents: { 'usabl.config.json': '{}', 'fixtures/app/src/ClustersPage.tsx': 'export {};\n', '.usabl-evidence.json': onDisk },
      changed: [{ code: 'M', path: 'fixtures/app/src/ClustersPage.tsx' }],
      scans: { clusters: scan([named, buttonOutsideRows]) },
    });
    const result = await run(later, testConfig());
    if (written !== null) {
      const newButton = result.findings.find((finding) => finding.rule === 'pf-icon-button-name');
      expect(newButton?.status).toBe('new');
      expect(result.verdict).not.toBe('verified');
    }

    // The entry ends as a refusal that names the screen and rule and the two ways forward.
    expect(outcome.exitCode).toBe(3);
    expect(written).toBeNull();
    expect(outcome.message).toContain('screen clusters (pf-icon-button-name)');
    expect(outcome.message).toContain('reachedWhen');
    expect(outcome.message).toContain('usabl floor prune --unconfirmed');
  });

  it('refuses a carried version 2 name entry the same way', async () => {
    const v2 = {
      version: 2,
      entries: [{ screenId: 'clusters', layer: 'pf', rule: 'pf-button-label', elementKey: 'clusters|pf-button-label|name:edit', identityBasis: 'name', count: 3 }],
    };
    const { outcome, written } = await baseline(depsWith(v2, [scan([named])]));
    expect(outcome.exitCode).toBe(3);
    expect(written).toBeNull();
    expect(outcome.message).not.toContain('name:edit');
  });

  it('still carries an unconfirmed entry of a version 3 floor, whose keys already tell rows apart', async () => {
    const entry = { screenId: 'clusters', layer: 'pf', rule: 'pf-icon-button-name', elementKey: null, identityBasis: 'count', count: 2 };
    const { outcome, written } = await baseline(depsWith({ version: 3, entries: [entry] }, [scan([named])]));
    expect(outcome.exitCode).toBe(0);
    expect(parseEvidenceFloor(JSON.parse(written ?? '')).entries).toContainEqual(entry);
  });

  it('refuses on that gap with no old floor at all', async () => {
    const gap = [{ ref: '.usabl-evidence.json', state: 'not-covered' as const, reason: 'the scanner could not finish this screen' }];
    const { outcome, written } = await baseline(depsWith({ version: 3, entries: [] }, [scan([named], gap)]));
    expect(outcome.exitCode).toBe(3);
    expect(written).toBeNull();
  });
});
