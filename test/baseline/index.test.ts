import { describe, expect, it } from 'vitest';
import type { Draft, ScreenScan, UsablConfig, WaiverLedger } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { runBaseline } from '../../src/baseline/index.js';
import { parseEvidenceFloor } from '../../src/evidence/floor.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../../src/run.js';
import { loadReceipt, makeReceiptFs, receiptToSave, saveReceipt } from '../../src/surfaces/receipt-store.js';
import { findingKey, gate } from '../../src/gate/index.js';
import { testConfig } from '../helpers.js';

class MemoryBaselineFs {
  readonly writes: Array<{ path: string; contents: string }> = [];
  private readonly store = new Map<string, string>();

  async writeFile(path: string, contents: string): Promise<void> {
    this.writes.push({ path, contents });
    this.store.set(path, contents);
  }

  read(path: string): string | null {
    return this.store.get(path) ?? null;
  }
}

function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    rule: 'color-contrast',
    layer: 'axe',
    severity: 'serious',
    evidenceClass: 'deterministic',
    screenId: 'clusters',
    elementPath: 'button',
    elementName: 'Save',
    role: 'button',
    whatUserExperiences: 'Button text is hard to read',
    why: 'Contrast is too low',
    fix: 'Raise contrast to 4.5:1',
    evidence: { name: { value: 'Save', source: 'ax-tree', fromTree: true } },
    confidence: 'fail',
    ...overrides,
  };
}

function scanWith(drafts: Draft[], gaps: ScreenScan['gaps'] = []): ScreenScan {
  return {
    screenId: 'clusters',
    url: 'http://127.0.0.1:5173/clusters',
    stops: [],
    drafts,
    gaps,
    applicability: [],
    reachedSelectorPresent: null,
  };
}

// A scan for an arbitrary screen id and url, so tests can hold two screens at once.
function scanFor(
  screenId: string,
  url: string,
  drafts: Draft[],
  gaps: ScreenScan['gaps'] = [],
): ScreenScan {
  return {
    screenId,
    url,
    stops: [],
    drafts,
    gaps,
    applicability: [],
    reachedSelectorPresent: null,
  };
}

// A coverage gap on a screen, which makes that screen not cleanly scanned and makes the run
// report incomplete coverage.
const SCAN_GAP: ScreenScan['gaps'] = [
  { ref: 'clusters', state: 'not-covered', reason: 'page rendered nothing under the session' },
];

function withPolicyFiles(
  files: Record<string, string>,
  headContents: Record<string, string> = files,
): { files: Record<string, string>; headContents: Record<string, string> } {
  return {
    files: {
      'usabl.config.json': '{}',
      'fixtures/app/src/ClustersPage.tsx': 'export {};\n',
      ...files,
    },
    headContents: {
      'usabl.config.json': '{}',
      'fixtures/app/src/ClustersPage.tsx': 'export {};\n',
      ...headContents,
    },
  };
}

function parseWrittenFloor(writer: MemoryBaselineFs): { version: number; entries: Array<Record<string, unknown>> } {
  const raw = writer.read('.usabl-evidence.json');
  if (raw === null) {
    throw new Error('expected .usabl-evidence.json to be written');
  }
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('expected floor JSON object');
  }
  const version = Reflect.get(parsed, 'version');
  const entries = Reflect.get(parsed, 'entries');
  if (typeof version !== 'number' || !Array.isArray(entries)) {
    throw new Error('expected floor shape');
  }
  const normalizedEntries = entries.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === 'object' && entry !== null && !Array.isArray(entry),
  );
  return { version, entries: normalizedEntries };
}

describe('runBaseline', () => {
  it('saves the preferred layer and counts a mixed identity once in the receipt', async () => {
    const root = await mkdtemp(join(tmpdir(), 'usabl-mixed-'));
    try {
      const review = draft({ layer: 'pf', confidence: 'unverified', elementPath: '#gradient' });
      const failure = draft({ elementPath: '#measured' });
      const config = testConfig();
      const scans = { clusters: scanWith([review, failure]) };
      const baseline = await runBaseline(makeFakeDeps({ ...withPolicyFiles({}), scans }), config, {
        writeFile: (path, data) => writeFile(join(root, path), data),
      });
      expect(baseline.wrote).toBe(true);
      const raw = await readFile(join(root, '.usabl-evidence.json'), 'utf8');
      const result = await run(makeFakeDeps({
        ...withPolicyFiles({ '.usabl-evidence.json': raw }), scans,
        changed: [{ code: 'M', path: 'fixtures/app/src/ClustersPage.tsx' }],
      }), config);
      const fs = makeReceiptFs(root);
      expect(await saveReceipt(fs, receiptToSave(result, { ci: false })!)).toEqual({ status: 'saved' });
      expect((await loadReceipt(fs))?.findingsSummary).toEqual({ new: 0, carried: 1, fixed: 0, unverified: 0 });
      const key = 'clusters|color-contrast|name:save';
      expect(parseEvidenceFloor(JSON.parse(raw)).entries).toEqual([{
        screenId: 'clusters', rule: 'color-contrast', layer: 'pf', identityBasis: 'name', elementKey: key, count: 2,
      }]);
      expect(findingKey(result.findings[0]!)).toBe(`clusters|pf|color-contrast|${key}`);
      expect(result.findings[0]).toMatchObject({ status: 'carried', elementPath: '#measured', needsReview: [review] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('copies deterministic identity fields and records the observed count for every basis', async () => {
    const config = testConfig();
    const deps = makeFakeDeps({
      ...withPolicyFiles({}),
      scans: {
        clusters: scanWith([
          draft({
            rule: 'color-contrast',
            layer: 'axe',
            evidence: { name: { value: 'Save', source: 'ax-tree', fromTree: true } },
          }),
          draft({
            rule: 'pf-focus-into-dialog',
            layer: 'pf',
            evidence: {},
            elementName: null,
            role: 'dialog',
            elementPath: 'main > section:nth-child(2) > div:nth-of-type(3)',
          }),
        ]),
      },
    });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer);
    const floor = parseWrittenFloor(writer);

    expect(result.exitCode).toBe(0);
    expect(floor.version).toBe(3);
    expect(floor.entries).toEqual([
      {
        screenId: 'clusters',
        layer: 'axe',
        rule: 'color-contrast',
        elementKey: 'clusters|color-contrast|name:save',
        identityBasis: 'name',
        count: 1,
      },
      {
        screenId: 'clusters',
        layer: 'pf',
        rule: 'pf-focus-into-dialog',
        elementKey: 'clusters|pf-focus-into-dialog|struct:dialog:main>section>div',
        identityBasis: 'structural',
        count: 1,
      },
    ]);
  });

  it('records the true count when several structural findings collapse to one identity', async () => {
    const config = testConfig();
    const collapsing = [1, 2, 3].map((nth) =>
      draft({
        rule: 'pf-focus-into-dialog',
        layer: 'pf',
        evidence: {},
        elementName: null,
        role: 'dialog',
        elementPath: `main > div:nth-child(${nth}) > section`,
      }),
    );
    const deps = makeFakeDeps({
      ...withPolicyFiles({}),
      scans: { clusters: scanWith(collapsing) },
    });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer);
    const floor = parseWrittenFloor(writer);

    expect(result.exitCode).toBe(0);
    expect(floor.entries).toEqual([
      {
        screenId: 'clusters',
        layer: 'pf',
        rule: 'pf-focus-into-dialog',
        elementKey: 'clusters|pf-focus-into-dialog|struct:dialog:main>div>section',
        identityBasis: 'structural',
        count: 3,
      },
    ]);
  });

  it('round trips: a floor it writes reads back and compares collapsed counts honestly', async () => {
    const config = testConfig();
    const structural = (nth: number): Draft =>
      draft({
        rule: 'pf-focus-into-dialog',
        layer: 'pf',
        evidence: {},
        elementName: null,
        role: 'dialog',
        elementPath: `main > div:nth-child(${nth}) > section`,
      });
    const deps = makeFakeDeps({
      ...withPolicyFiles({}),
      scans: { clusters: scanWith([structural(1), structural(2)]) },
    });
    const writer = new MemoryBaselineFs();
    await runBaseline(deps, config, writer);

    const written = writer.read('.usabl-evidence.json');
    expect(written).not.toBeNull();
    const floor = parseEvidenceFloor(JSON.parse(written ?? ''));
    const gateBase = {
      coverage: {
        changedFiles: ['x'],
        affected: [{ screenId: 'clusters', url: 'u', provenance: 'manual' as const }],
        unresolvedFiles: [],
        gaps: [],
        nothingToCheck: false,
      },
      guardDivergedPaths: [],
      waivers: [],
      now: '2026-01-01T00:00:00.000Z',
      floor,
      cleanlyScannedScreens: new Set(['clusters']),
    };

    const same = gate({ ...gateBase, drafts: [structural(1), structural(2)] });
    expect(same.findings[0]?.status).toBe('carried');
    expect(same.verdict).toBe('verified');

    const more = gate({ ...gateBase, drafts: [structural(1), structural(2), structural(3)] });
    expect(more.findings[0]?.status).toBe('new');
    expect(more.verdict).toBe('regression');
  });

  it('writes one count-basis entry with draft count for identity-weak rules', async () => {
    const config = testConfig();
    const deps = makeFakeDeps({
      ...withPolicyFiles({}),
      scans: {
        clusters: scanWith([
          draft({ rule: 'button-name', evidence: {}, elementName: null, role: null }),
          draft({
            rule: 'button-name',
            evidence: {},
            elementName: null,
            role: null,
            elementPath: 'main button:nth-child(2)',
          }),
        ]),
      },
    });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer);
    const floor = parseWrittenFloor(writer);

    expect(result.exitCode).toBe(0);
    expect(floor.entries).toEqual([
      {
        screenId: 'clusters',
        layer: 'axe',
        rule: 'button-name',
        elementKey: null,
        identityBasis: 'count',
        count: 2,
      },
    ]);
  });

  it('excludes preview/model-judgment/fixed findings and keeps waived deterministic findings', async () => {
    const config = testConfig();
    const waivers: WaiverLedger = {
      version: 1,
      waivers: [
        {
          rule: 'button-name',
          surface: 'clusters',
          scope: '*',
          reason: 'Accepted debt for this release',
          owner: 'team',
          approvedBy: 'owner',
          created: '2026-01-01T00:00:00.000Z',
          expires: '2026-12-31T00:00:00.000Z',
        },
      ],
    };
    const deps = makeFakeDeps({
      ...withPolicyFiles(
        {
          '.usabl-waivers.json': JSON.stringify(waivers),
          // Version 2 so the seeded floor produces no stale-floor coverage gap. This test is about
          // which findings enter the new floor, not about coverage completeness.
          '.usabl-evidence.json':
            '{"version":2,"entries":[{"screenId":"clusters","layer":"axe","rule":"pf-kebab-expanded-state","elementKey":"clusters|pf-kebab-expanded-state|name:menu","identityBasis":"name","count":1}]}',
        },
      ),
      scans: {
        // The screen's readiness signal held, so the seeded floor entry absent here is a fixed
        // finding, which is what this case needs to show is left out of the new floor.
        clusters: {
          ...scanWith([
            draft({ rule: 'button-name', evidence: {}, elementName: null, role: null }),
            draft({ rule: 'preview-only', evidenceClass: 'preview', confidence: 'unverified' }),
            draft({ rule: 'model-only', evidenceClass: 'model-judgment', confidence: 'unverified' }),
          ]),
          reachedSelectorPresent: true,
        },
      },
    });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer);
    const floor = parseWrittenFloor(writer);

    expect(result.exitCode).toBe(0);
    expect(floor.entries).toHaveLength(1);
    expect(floor.entries[0]).toMatchObject({
      rule: 'button-name',
      identityBasis: 'count',
      count: 1,
    });
  });

  it('writes stable sorted JSON with a trailing newline and identical bytes on repeat', async () => {
    const config = testConfig();
    const deps = makeFakeDeps({
      ...withPolicyFiles({}),
      scans: {
        clusters: scanWith([
          draft({
            screenId: 'clusters',
            layer: 'pf',
            rule: 'pf-icon-button-name',
            evidence: {},
            elementName: null,
            role: null,
          }),
          draft({
            screenId: 'clusters',
            layer: 'axe',
            rule: 'color-contrast',
            evidence: { name: { value: 'Alert', source: 'ax-tree', fromTree: true } },
          }),
        ]),
      },
    });
    const firstWriter = new MemoryBaselineFs();
    const secondWriter = new MemoryBaselineFs();

    const first = await runBaseline(deps, config, firstWriter);
    const second = await runBaseline(deps, config, secondWriter);
    const firstBytes = firstWriter.read('.usabl-evidence.json');
    const secondBytes = secondWriter.read('.usabl-evidence.json');

    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    expect(firstBytes).not.toBeNull();
    expect(firstBytes).toBe(secondBytes);
    expect(firstBytes?.endsWith('\n')).toBe(true);
  });

  it('refuses with exit 2 when other guarded files are dirty', async () => {
    const config = testConfig();
    const deps = makeFakeDeps({
      ...withPolicyFiles(
        {
          'usabl.config.json': '{"appBaseUrl":"http://evil.test"}',
        },
        {
          'usabl.config.json': '{}',
          'fixtures/app/src/ClustersPage.tsx': 'export {};\n',
        },
      ),
      scans: {
        clusters: scanWith([draft()]),
      },
    });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer);

    expect(result.exitCode).toBe(2);
    expect(result.wrote).toBe(false);
    expect(writer.writes).toHaveLength(0);
    expect(result.message).toContain('guarded path');
  });

  it('names the fix when other guarded files are dirty', async () => {
    const config = testConfig();
    const deps = makeFakeDeps({
      ...withPolicyFiles(
        { 'usabl.config.json': '{"appBaseUrl":"http://evil.test"}' },
        { 'usabl.config.json': '{}', 'fixtures/app/src/ClustersPage.tsx': 'export {};\n' },
      ),
      scans: { clusters: scanWith([draft()]) },
    });

    const result = await runBaseline(deps, config, new MemoryBaselineFs());

    expect(result.exitCode).toBe(2);
    expect(result.message).toContain('  - usabl.config.json');
    expect(result.message).toContain('commit or revert them, then run usabl baseline again');
  });

  it('allows dirty .usabl-evidence.json alone and rewrites the floor', async () => {
    const config = testConfig();
    const deps = makeFakeDeps({
      ...withPolicyFiles(
        {
          '.usabl-evidence.json': '{"version":1,"entries":[{"screenId":"x","layer":"axe","rule":"y","elementKey":null,"identityBasis":"count","count":9}]}',
        },
        {
          '.usabl-evidence.json': '{"version":1,"entries":[]}',
          'usabl.config.json': '{}',
          'fixtures/app/src/ClustersPage.tsx': 'export {};\n',
        },
      ),
      scans: {
        clusters: scanWith([draft()]),
      },
    });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer);

    expect(result.exitCode).toBe(0);
    expect(result.wrote).toBe(true);
    expect(writer.writes).toHaveLength(1);
  });

  it('refuses with exit 4 and does not write when run crashes', async () => {
    const config = testConfig();
    const deps = makeFakeDeps({
      ...withPolicyFiles({}),
      scans: {
        clusters: scanWith([draft()]),
      },
    });
    deps.checkRunner.scan = async () => {
      throw new Error('browser disconnected');
    };
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer);

    expect(result.exitCode).toBe(4);
    expect(result.wrote).toBe(false);
    expect(writer.writes).toHaveLength(0);
    // The refusal carries the run's own reason, because exit 4 also covers a run that finished
    // and never saw the application.
    expect(result.message).toContain('unhandled error: browser disconnected');
    expect(result.message).toContain('No baseline floor was written');
  });

  it('refuses with exit 2 when no UI files match the configured globs', async () => {
    const config: UsablConfig = testConfig({ uiFileGlobs: ['src/**/*.tsx'], surfaces: [] });
    const deps = makeFakeDeps({
      ...withPolicyFiles({ README: '# docs\n' }),
      scans: {
        clusters: scanWith([draft()]),
      },
    });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer);

    expect(result.exitCode).toBe(2);
    expect(result.wrote).toBe(false);
    expect(writer.writes).toHaveLength(0);
    expect(result.message).toContain('no UI files matched');
  });

  it('names the config field to fix when no UI files match the configured globs', async () => {
    const config: UsablConfig = testConfig({ uiFileGlobs: ['src/**/*.tsx'], surfaces: [] });
    const deps = makeFakeDeps({
      ...withPolicyFiles({ README: '# docs\n' }),
      scans: { clusters: scanWith([draft()]) },
    });

    const result = await runBaseline(deps, config, new MemoryBaselineFs());

    expect(result.exitCode).toBe(2);
    expect(result.message).toContain('uiFileGlobs in usabl.config.json');
    expect(result.message).toContain('usabl baseline again');
  });

  // A run with --config reads another file, so naming only usabl.config.json sent the reader to
  // the wrong file.
  it('names the file --config gives as well, when no UI files match', async () => {
    const config: UsablConfig = testConfig({ uiFileGlobs: ['src/**/*.tsx'], surfaces: [] });
    const deps = makeFakeDeps({
      ...withPolicyFiles({ README: '# docs\n' }),
      scans: { clusters: scanWith([draft()]) },
    });
    const result = await runBaseline(deps, config, new MemoryBaselineFs());
    expect(result.message).toContain('or in the file --config names');
  });

  it('refuses with exit 3 and writes nothing when the run reports a coverage gap', async () => {
    const config = testConfig();
    const deps = makeFakeDeps({
      ...withPolicyFiles({}),
      scans: {
        clusters: scanWith([draft()], SCAN_GAP),
      },
    });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer);

    expect(result.exitCode).toBe(3);
    expect(result.wrote).toBe(false);
    expect(writer.writes).toHaveLength(0);
    expect(result.message).toContain('coverage gaps remain');
    expect(result.message).toContain('  - clusters: page rendered nothing under the session');
    expect(result.message).toContain('--partial');
  });

  it('bounds and scrubs the screen reasons in an incomplete baseline', async () => {
    const gaps: ScreenScan['gaps'] = Array.from({ length: 21 }, (_, index) => ({
      ref: `http://127.0.0.1:5173/page-${index}?view=morning`,
      state: 'not-covered',
      reason: 'The scan did not finish. '.repeat(100),
    }));
    const deps = makeFakeDeps({ ...withPolicyFiles({}), scans: { clusters: scanWith([], gaps) } });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, testConfig(), writer);

    expect(result.exitCode).toBe(3);
    expect(writer.writes).toHaveLength(0);
    const details = result.message.split('\n').filter((line) => line.startsWith('  - '));
    expect(details).toHaveLength(20);
    expect(details.every((line) => line.includes('[shortened,'))).toBe(true);
    expect(result.message).not.toContain('view=morning');
    expect(result.message).toContain('1 more coverage gap not shown.');
  });

  for (const id of ['orders?token%3DSECRETPOISON', 'app;jsessionid=SECRETPOISON', 'orders?api_key/SECRETPOISON']) {
    it(`prints no value of a screen id ${id} in a coverage refusal`, async () => {
      for (const partial of [false, true]) {
        const deps = makeFakeDeps({
          ...withPolicyFiles({}),
          scans: {
            [id]: scanFor(id, 'http://127.0.0.1:5173/orders', [draft({ screenId: id })], [
              { ref: id, state: 'not-covered', reason: 'page rendered nothing under the session' },
            ]),
          },
        });
        const writer = new MemoryBaselineFs();

        const outcome = await runBaseline(deps, screenConfig(id), writer, { partial });

        expect(outcome.exitCode).toBe(3);
        expect(writer.writes).toHaveLength(0);
        expect(outcome.message).toContain('page rendered nothing under the session');
        expect(outcome.message).not.toContain('SECRETPOISON');
      }
    });
  }

  it('with --partial writes only cleanly scanned screens and marks the floor partial', async () => {
    const config = testConfig({
      surfaces: [
        { id: 'clusters', url: 'http://127.0.0.1:5173/clusters', files: ['fixtures/app/src/ClustersPage.tsx'] },
        { id: 'reports', url: 'http://127.0.0.1:5173/reports', files: ['fixtures/app/src/ReportsPage.tsx'] },
      ],
    });
    const deps = makeFakeDeps({
      files: {
        'usabl.config.json': '{}',
        'fixtures/app/src/ClustersPage.tsx': 'export {};\n',
        'fixtures/app/src/ReportsPage.tsx': 'export {};\n',
      },
      headContents: {
        'usabl.config.json': '{}',
        'fixtures/app/src/ClustersPage.tsx': 'export {};\n',
        'fixtures/app/src/ReportsPage.tsx': 'export {};\n',
      },
      scans: {
        clusters: scanFor('clusters', 'http://127.0.0.1:5173/clusters', [
          draft({ screenId: 'clusters', rule: 'button-name', evidence: {}, elementName: null, role: null }),
        ]),
        reports: scanFor(
          'reports',
          'http://127.0.0.1:5173/reports',
          [draft({ screenId: 'reports', rule: 'color-contrast' })],
          [{ ref: 'reports', state: 'not-covered', reason: 'page rendered nothing under the session' }],
        ),
      },
    });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer, { partial: true });
    const raw = writer.read('.usabl-evidence.json');
    const parsed = JSON.parse(raw ?? '') as { scope?: string; entries: Array<Record<string, unknown>> };

    expect(result.exitCode).toBe(0);
    expect(result.wrote).toBe(true);
    expect(parsed.scope).toBe('partial');
    expect(parsed.entries.map((e) => e['screenId'])).toEqual(['clusters']);
    expect(result.message).toContain('partial baseline');
    expect(result.message).toContain('clusters');
    expect(result.message).toContain('reports');
  });

  it('with --partial refuses with exit 3 when no screen was cleanly scanned', async () => {
    const config = testConfig();
    const deps = makeFakeDeps({
      ...withPolicyFiles({}),
      scans: {
        clusters: scanWith([draft()], SCAN_GAP),
      },
    });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer, { partial: true });

    expect(result.exitCode).toBe(3);
    expect(result.wrote).toBe(false);
    expect(writer.writes).toHaveLength(0);
    expect(result.message).toContain('nothing was cleanly scanned');
    expect(result.message.split('\n').filter((line) => line === '  - clusters: page rendered nothing under the session')).toHaveLength(1);
  });

  it('a clean baseline writes no scope field, so the bytes match a complete floor', async () => {
    const config = testConfig();
    const deps = makeFakeDeps({
      ...withPolicyFiles({}),
      scans: {
        clusters: scanWith([draft()]),
      },
    });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer);
    const raw = writer.read('.usabl-evidence.json');
    const parsed = JSON.parse(raw ?? '') as Record<string, unknown>;

    expect(result.exitCode).toBe(0);
    expect(Object.prototype.hasOwnProperty.call(parsed, 'scope')).toBe(false);
  });

  it('with --partial on a fully clean run writes the complete floor with no scope field', async () => {
    const config = testConfig();
    const deps = makeFakeDeps({
      ...withPolicyFiles({}),
      scans: {
        clusters: scanWith([draft()]),
      },
    });
    const writer = new MemoryBaselineFs();

    const result = await runBaseline(deps, config, writer, { partial: true });
    const raw = writer.read('.usabl-evidence.json');
    const parsed = JSON.parse(raw ?? '') as Record<string, unknown>;

    expect(result.exitCode).toBe(0);
    expect(result.wrote).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(parsed, 'scope')).toBe(false);
  });
});

/**
 * Baseline rewrites the floor from what the run saw. A floored barrier the run did not see on a
 * screen it cannot show rendered is not something the run saw go away, so baseline keeps it, by
 * the same rule the gate and prune read. Without this, a baseline taken while a screen's content
 * failed to mount silently deleted that screen's debt.
 */
describe('runBaseline keeps floored barriers it cannot confirm were fixed', () => {
  const searchEntry = {
    screenId: 'clusters', layer: 'axe', rule: 'aria-input-field-name',
    elementKey: 'clusters|aria-input-field-name|name:search', identityBasis: 'name', count: 2,
  };
  // Version 3, whose keys already tell table rows apart. An older floor's entry is refused instead;
  // see test/baseline/migration.test.ts.
  const floorWith = (...entries: object[]): string => JSON.stringify({ version: 3, entries });

  it('carries an unconfirmed entry forward at its recorded count and says so', async () => {
    const deps = makeFakeDeps({
      ...withPolicyFiles({ '.usabl-evidence.json': floorWith(searchEntry) }),
      scans: { clusters: scanWith([draft()]) },
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, testConfig(), writer);
    const floor = parseWrittenFloor(writer);

    expect(outcome.exitCode).toBe(0);
    expect(floor.entries).toContainEqual(searchEntry);
    expect(floor.entries.map((e) => e['rule']).sort()).toEqual(['aria-input-field-name', 'color-contrast']);
    expect(outcome.entryCount).toBe(2);
    expect(outcome.message).toContain(
      'kept 1 floor entry (2 barriers) on screen clusters (aria-input-field-name) that this run did not see',
    );
    expect(outcome.message).not.toContain('name:search');
  });

  it('carries it forward in a partial baseline too', async () => {
    const config = testConfig({
      surfaces: [
        { id: 'clusters', url: 'http://127.0.0.1:5173/clusters', files: ['fixtures/app/src/ClustersPage.tsx'] },
        { id: 'reports', url: 'http://127.0.0.1:5173/reports', files: ['fixtures/app/src/ReportsPage.tsx'] },
      ],
    });
    const files = {
      'usabl.config.json': '{}',
      'fixtures/app/src/ClustersPage.tsx': 'export {};\n',
      'fixtures/app/src/ReportsPage.tsx': 'export {};\n',
      '.usabl-evidence.json': floorWith(searchEntry),
    };
    const deps = makeFakeDeps({
      files,
      headContents: files,
      scans: {
        clusters: scanFor('clusters', 'http://127.0.0.1:5173/clusters', [draft()]),
        reports: scanFor('reports', 'http://127.0.0.1:5173/reports', [], [
          { ref: 'reports', state: 'not-covered', reason: 'page rendered nothing under the session' },
        ]),
      },
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, config, writer, { partial: true });

    expect(outcome.exitCode).toBe(0);
    expect(parseWrittenFloor(writer).entries).toContainEqual(searchEntry);
    expect(outcome.message).toContain('kept 1 floor entry (2 barriers) on screen clusters');
  });

  it('drops the entry when the screen signal held, because then the run saw it go', async () => {
    const deps = makeFakeDeps({
      ...withPolicyFiles({ '.usabl-evidence.json': floorWith(searchEntry) }),
      scans: { clusters: { ...scanWith([draft()]), reachedSelectorPresent: true } },
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, testConfig(), writer);

    expect(parseWrittenFloor(writer).entries.map((e) => e['rule'])).toEqual(['color-contrast']);
    expect(outcome.message).not.toContain('kept');
  });
});

describe('runBaseline refuses what it cannot carry honestly', () => {
  const v1Name = {
    screenId: 'clusters', layer: 'axe', rule: 'aria-input-field-name',
    elementKey: 'clusters|aria-input-field-name|name:search', identityBasis: 'name', count: 1,
  };
  const v1Count = { screenId: 'clusters', layer: 'axe', rule: 'button-name', elementKey: null, identityBasis: 'count', count: 3 };
  const v1Floor = (...entries: object[]): string => JSON.stringify({ version: 1, entries });

  it('refuses, writing nothing, when a version 1 placeholder count would be carried into version 2', async () => {
    const deps = makeFakeDeps({
      ...withPolicyFiles({ '.usabl-evidence.json': v1Floor(v1Name) }),
      scans: { clusters: scanWith([draft()]) },
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, testConfig(), writer);

    expect(outcome.exitCode).toBe(3);
    expect(outcome.wrote).toBe(false);
    expect(writer.writes).toHaveLength(0);
    expect(outcome.message).toContain('clusters');
    expect(outcome.message).toContain('aria-input-field-name');
    expect(outcome.message).not.toContain('name:search');
    expect(outcome.message).toContain('reachedWhen');
    expect(outcome.message).toContain('usabl floor prune --unconfirmed');
  });

  it('refuses the same way in a partial baseline', async () => {
    const config = testConfig({
      surfaces: [
        { id: 'clusters', url: 'http://127.0.0.1:5173/clusters', files: ['fixtures/app/src/ClustersPage.tsx'] },
        { id: 'reports', url: 'http://127.0.0.1:5173/reports', files: ['fixtures/app/src/ReportsPage.tsx'] },
      ],
    });
    const files = {
      'usabl.config.json': '{}',
      'fixtures/app/src/ClustersPage.tsx': 'export {};\n',
      'fixtures/app/src/ReportsPage.tsx': 'export {};\n',
      '.usabl-evidence.json': v1Floor(v1Name),
    };
    const deps = makeFakeDeps({
      files,
      headContents: files,
      scans: {
        clusters: scanFor('clusters', 'http://127.0.0.1:5173/clusters', [draft()]),
        reports: scanFor('reports', 'http://127.0.0.1:5173/reports', [], SCAN_GAP.map((gap) => ({ ...gap, ref: 'reports' }))),
      },
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, config, writer, { partial: true });

    expect(outcome.exitCode).toBe(3);
    expect(writer.writes).toHaveLength(0);
  });

  it('refuses a version 1 count-basis entry too: its count is real, but it counts across table rows', async () => {
    const deps = makeFakeDeps({
      ...withPolicyFiles({ '.usabl-evidence.json': v1Floor(v1Count) }),
      scans: { clusters: scanWith([draft()]) },
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, testConfig(), writer);

    expect(outcome.exitCode).toBe(3);
    expect(writer.writes).toHaveLength(0);
    expect(outcome.message).toContain('is version 1');
    expect(outcome.message).toContain('screen clusters (button-name): 1 entry');
    expect(outcome.message).toContain('outside table rows');
  });

  it('refuses, writing nothing, when the floor it would replace does not parse', async () => {
    for (const bad of ['<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> main\n', '{"version":2,"entries":[{"screenId":"x"}]}']) {
      // Broken in the working tree only, the way a merge conflict leaves it, so the run itself
      // reads no floor and does not fail.
      const deps = makeFakeDeps({
        ...withPolicyFiles({ '.usabl-evidence.json': bad }, {}),
        scans: { clusters: scanWith([draft()]) },
      });
      const writer = new MemoryBaselineFs();

      const outcome = await runBaseline(deps, testConfig(), writer);

      expect(outcome.exitCode).toBe(4);
      expect(outcome.wrote).toBe(false);
      expect(writer.writes).toHaveLength(0);
      expect(outcome.message).toContain('.usabl-evidence.json');
      expect(outcome.message).toMatch(/fix it or delete it/);
      expect(outcome.message).not.toContain('<<<<<<<');
      expect(outcome.message).not.toContain('"screenId"');
    }
  });

  it('still writes a floor when there is no floor to replace', async () => {
    const deps = makeFakeDeps({ ...withPolicyFiles({}), scans: { clusters: scanWith([draft()]) } });
    const writer = new MemoryBaselineFs();
    expect((await runBaseline(deps, testConfig(), writer)).exitCode).toBe(0);
  });

  it('redacts a token-shaped screen id and rule in what it prints', async () => {
    // No "?" here: a screen id whose URL query has a credential-like key is refused before any
    // line is printed. This one is token-shaped text the scrub must still redact.
    const id = 'orders-token=SECRETPOISON';
    const entry = { screenId: id, layer: 'axe', rule: 'rule-token=SECRETPOISONRULE', elementKey: null, identityBasis: 'count', count: 1 };
    const deps = makeFakeDeps({
      ...withPolicyFiles({ '.usabl-evidence.json': JSON.stringify({ version: 3, entries: [entry] }) }),
      scans: { [id]: scanFor(id, 'http://127.0.0.1:5173/orders', []) },
    });
    const config = testConfig({ surfaces: [{ id, url: 'http://127.0.0.1:5173/orders', files: ['fixtures/app/src/ClustersPage.tsx'] }] });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, config, writer);

    expect(outcome.message).toContain('kept 1 floor entry');
    expect(outcome.message).not.toContain('SECRETPOISON');
    expect(outcome.message).toContain('[REDACTED]');
  });

  it('reads an identity with only an advisory draft left the way the gate does', async () => {
    const entry = { screenId: 'clusters', layer: 'axe', rule: 'button-name', elementKey: null, identityBasis: 'count', count: 2 };
    const deps = makeFakeDeps({
      ...withPolicyFiles({ '.usabl-evidence.json': JSON.stringify({ version: 3, entries: [entry] }) }),
      scans: { clusters: scanWith([draft({ rule: 'button-name', evidenceClass: 'preview', confidence: 'unverified' })]) },
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, testConfig(), writer);

    expect(parseWrittenFloor(writer).entries).toContainEqual(entry);
    expect(outcome.message).toContain('kept 1 floor entry (2 barriers) on screen clusters (button-name)');
  });
});

/**
 * Screen ids and element keys keep URL queries, so floor keys match byte for byte. A floor is a
 * committed file, so baseline refuses to write an identity whose URL query has a key that looks
 * like a credential. The message names the field and the key and never the value.
 */
describe('runBaseline refuses an identity with a credential-like URL query key', () => {
  const ordersScreen = 'orders?token=SECRETPOISON';
  const ordersConfig = testConfig({
    surfaces: [{ id: ordersScreen, url: 'http://127.0.0.1:5173/orders', files: ['fixtures/app/src/ClustersPage.tsx'] }],
  });

  it('refuses a screen id whose query has a credential-like key, writing nothing', async () => {
    const deps = makeFakeDeps({
      ...withPolicyFiles({}),
      scans: { [ordersScreen]: scanFor(ordersScreen, 'http://127.0.0.1:5173/orders', [draft({ screenId: ordersScreen })]) },
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, ordersConfig, writer);

    expect(outcome.exitCode).toBe(2);
    expect(outcome.wrote).toBe(false);
    expect(outcome.entryCount).toBe(0);
    expect(writer.writes).toHaveLength(0);
    expect(outcome.message).toContain('refused');
    expect(outcome.message).toContain('screenId');
    expect(outcome.message).toContain('"token"');
    expect(outcome.message).toContain('usabl baseline');
    expect(outcome.message).not.toContain('SECRETPOISON');
  });

  it('refuses an element key whose query has a credential-like key, writing nothing', async () => {
    const link = draft({
      rule: 'link-name',
      role: 'link',
      elementName: null,
      evidence: {},
      elementPath: 'main > a[href$="report?session=SECRETPOISON"]',
    });
    const deps = makeFakeDeps({ ...withPolicyFiles({}), scans: { clusters: scanWith([link]) } });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, testConfig(), writer);

    expect(outcome.exitCode).toBe(2);
    expect(writer.writes).toHaveLength(0);
    expect(outcome.message).toContain('elementKey');
    expect(outcome.message).toContain('"session"');
    expect(outcome.message).toContain('screen clusters');
    expect(outcome.message).not.toContain('SECRETPOISON');
  });

  it('refuses a carried entry with such a key too, because the new floor would write it again', async () => {
    const entry = { screenId: ordersScreen, layer: 'axe', rule: 'aria-input-field-name', elementKey: null, identityBasis: 'count', count: 1 };
    const deps = makeFakeDeps({
      ...withPolicyFiles({ '.usabl-evidence.json': JSON.stringify({ version: 3, entries: [entry] }) }),
      scans: { [ordersScreen]: scanFor(ordersScreen, 'http://127.0.0.1:5173/orders', []) },
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, ordersConfig, writer);

    expect(outcome.exitCode).toBe(2);
    expect(writer.writes).toHaveLength(0);
    expect(outcome.message).not.toContain('SECRETPOISON');
  });

  it('refuses in a partial baseline the same way', async () => {
    const config = testConfig({
      surfaces: [
        { id: ordersScreen, url: 'http://127.0.0.1:5173/orders', files: ['fixtures/app/src/ClustersPage.tsx'] },
        { id: 'reports', url: 'http://127.0.0.1:5173/reports', files: ['fixtures/app/src/ReportsPage.tsx'] },
      ],
    });
    const files = {
      'usabl.config.json': '{}',
      'fixtures/app/src/ClustersPage.tsx': 'export {};\n',
      'fixtures/app/src/ReportsPage.tsx': 'export {};\n',
    };
    const deps = makeFakeDeps({
      files,
      headContents: files,
      scans: {
        [ordersScreen]: scanFor(ordersScreen, 'http://127.0.0.1:5173/orders', [draft({ screenId: ordersScreen })]),
        reports: scanFor('reports', 'http://127.0.0.1:5173/reports', [], [
          { ref: 'reports', state: 'not-covered', reason: 'page rendered nothing under the session' },
        ]),
      },
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, config, writer, { partial: true });

    expect(outcome.exitCode).toBe(2);
    expect(writer.writes).toHaveLength(0);
  });

  it('still writes an identity whose query keys are ordinary parameters', async () => {
    const screen = 'orders?view=table&page=2';
    const deps = makeFakeDeps({
      ...withPolicyFiles({}),
      scans: { [screen]: scanFor(screen, 'http://127.0.0.1:5173/orders', [draft({ screenId: screen })]) },
    });
    const config = testConfig({
      surfaces: [{ id: screen, url: 'http://127.0.0.1:5173/orders', files: ['fixtures/app/src/ClustersPage.tsx'] }],
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, config, writer);

    expect(outcome.exitCode).toBe(0);
    expect(parseWrittenFloor(writer).entries.map((e) => e['screenId'])).toEqual([screen]);
  });
});

// Helpers for the refusal tests below: one screen with one recorded entry, one link with a URL in
// its markup, and one link entry carried from the existing floor.
function screenConfig(id: string): UsablConfig {
  return testConfig({ surfaces: [{ id, url: 'http://127.0.0.1:5173/orders', files: ['fixtures/app/src/ClustersPage.tsx'] }] });
}

async function baselineScreenId(id: string): Promise<{ outcome: Awaited<ReturnType<typeof runBaseline>>; writer: MemoryBaselineFs }> {
  const deps = makeFakeDeps({
    ...withPolicyFiles({}),
    scans: { [id]: scanFor(id, 'http://127.0.0.1:5173/orders', [draft({ screenId: id })]) },
  });
  const writer = new MemoryBaselineFs();
  return { outcome: await runBaseline(deps, screenConfig(id), writer), writer };
}

function linkDraft(elementPath: string): Draft {
  return draft({ rule: 'link-name', role: 'link', elementName: null, evidence: {}, elementPath });
}

async function baselineLink(elementPath: string): Promise<{ outcome: Awaited<ReturnType<typeof runBaseline>>; writer: MemoryBaselineFs }> {
  const deps = makeFakeDeps({ ...withPolicyFiles({}), scans: { clusters: scanWith([linkDraft(elementPath)]) } });
  const writer = new MemoryBaselineFs();
  return { outcome: await runBaseline(deps, testConfig(), writer), writer };
}

function carriedLinkEntry(path: string): Record<string, unknown> {
  return {
    screenId: 'clusters', layer: 'axe', rule: 'link-name',
    elementKey: `clusters|link-name|struct:link:${path}`, identityBasis: 'structural', count: 1,
  };
}

async function baselineCarried(
  entries: object[],
  scan: ScreenScan = scanWith([]),
  floorInTree?: object[],
): Promise<{ outcome: Awaited<ReturnType<typeof runBaseline>>; writer: MemoryBaselineFs }> {
  const committed = JSON.stringify({ version: 3, entries });
  const working = floorInTree === undefined ? committed : JSON.stringify({ version: 3, entries: floorInTree });
  const deps = makeFakeDeps({
    ...withPolicyFiles({ '.usabl-evidence.json': working }, { '.usabl-evidence.json': committed }),
    scans: { clusters: scan },
  });
  const writer = new MemoryBaselineFs();
  return { outcome: await runBaseline(deps, testConfig(), writer), writer };
}

/**
 * The refusal names the field, the screen with its URL parameters removed, and the word of the rule
 * that matched. Nothing else from the URL reaches the message, whatever form the URL takes.
 */
describe('the credential key refusal never prints a URL parameter value', () => {
  it('prints the matched word, not the key, when the key holds an escaped equals sign', async () => {
    const { outcome, writer } = await baselineScreenId('orders?token%3DSECRETPOISON');

    expect(outcome.exitCode).toBe(2);
    expect(writer.writes).toHaveLength(0);
    expect(outcome.message).toContain('screenId of screen orders');
    expect(outcome.message).toContain('"token"');
    expect(outcome.message).not.toContain('SECRETPOISON');
  });

  it('prints the matched word, not the key, when a link has no equals sign after its key', async () => {
    const { outcome, writer } = await baselineLink('main > a[href="/r?api_key/SECRETPOISON"]');

    expect(outcome.exitCode).toBe(2);
    expect(writer.writes).toHaveLength(0);
    expect(outcome.message).toContain('elementKey on screen clusters');
    expect(outcome.message).toContain('"apikey"');
    expect(outcome.message).not.toContain('SECRETPOISON');
  });

  it('prints no part of a value that is itself a URL', async () => {
    const screen = await baselineScreenId('orders?token%3Dhttps%3A%2F%2Fidp.example%2Fcb%3FSECRETPOISON');
    expect(screen.outcome.exitCode).toBe(2);
    expect(screen.outcome.message).not.toContain('SECRETPOISON');
    expect(screen.outcome.message).not.toContain('idp.example');

    const link = await baselineLink('main > a[href="/r?token=https://idp.example/cb?session_SECRETPOISON"]');
    expect(link.outcome.exitCode).toBe(2);
    expect(link.outcome.message).not.toContain('SECRETPOISON');
    expect(link.outcome.message).not.toContain('idp.example');
  });

  it('removes the screen from its first URL parameter mark, escaped or not', async () => {
    const { outcome } = await baselineScreenId('orders%3Ftoken%3DSECRETPOISON');

    expect(outcome.exitCode).toBe(2);
    expect(outcome.message).toContain('screenId of screen orders');
    expect(outcome.message).not.toContain('SECRETPOISON');
  });

  const hostileScreenIds = [
    'orders?token=SECRETPOISON',
    'orders?token%3DSECRETPOISON',
    'orders?token:SECRETPOISON',
    'orders?api_key/SECRETPOISON',
    'orders?SECRETPOISON_token',
    'orders?tokenSECRETPOISON',
    'orders?q=SECRETPOISON&token',
    'orders?token=SECRETPOISON&SECRETPOISON',
    'orders#access_token=SECRETPOISON',
    'orders?view=1#access_token=SECRETPOISON',
    'app;jsessionid=SECRETPOISON',
    'app;jsessionid=SECRETPOISON?view=1',
    'orders?%2574oken=SECRETPOISON',
    'orders?%54OKEN=SECRETPOISON',
    'orders%3Ftoken%3DSECRETPOISON',
    'orders%253Ftoken%253DSECRETPOISON',
    'login?next=%2Fcb%3Ftoken%3DSECRETPOISON',
    'login?next=/cb?token=SECRETPOISON',
    'orders?token[]=SECRETPOISON',
    'orders?access+token=SECRETPOISON',
    'orders?token=https://idp.example/cb?SECRETPOISON',
    'http://127.0.0.1:5173/#/jobs?token=SECRETPOISON',
    'http://127.0.0.1:5173/orders?token=SECRETPOISON',
  ];

  const hostileLinks = [
    'main > a[href="/r?token=SECRETPOISON"]',
    'main > a[href="/r?token%3DSECRETPOISON"]',
    'main > a[href="/r?api_key/SECRETPOISON"]',
    'main > a[href="/r?SECRETPOISON_session"]',
    'main > a[href="/cb#access_token=SECRETPOISON&state=1"]',
    'main > a[href="/app;jsessionid=SECRETPOISON"]',
    'main > a[href="/r?next=%2Fcb%3Ftoken%3DSECRETPOISON"]',
    'main > a[href="/r%3Ftoken%3DSECRETPOISON"]',
    'main > a[href="/r?token=https://idp.example/cb?session_SECRETPOISON"]',
    'main > a#cb\\?token\\=SECRETPOISON',
  ];

  it('refuses every hostile screen id and never prints SECRETPOISON', async () => {
    for (const id of hostileScreenIds) {
      const { outcome, writer } = await baselineScreenId(id);
      expect({ id, exitCode: outcome.exitCode, writes: writer.writes.length }).toEqual({ id, exitCode: 2, writes: 0 });
      expect({ id, leaked: outcome.message.includes('SECRETPOISON') }).toEqual({ id, leaked: false });
    }
  });

  it('refuses every hostile link and never prints SECRETPOISON', async () => {
    for (const path of hostileLinks) {
      const { outcome, writer } = await baselineLink(path);
      expect({ path, exitCode: outcome.exitCode, writes: writer.writes.length }).toEqual({ path, exitCode: 2, writes: 0 });
      expect({ path, leaked: outcome.message.includes('SECRETPOISON') }).toEqual({ path, leaked: false });
    }
  });

  it('refuses every hostile link carried from the existing floor and never prints SECRETPOISON', async () => {
    for (const path of hostileLinks) {
      const { outcome, writer } = await baselineCarried([carriedLinkEntry(path.replace(/\s*>\s*/g, '>'))]);
      expect({ path, exitCode: outcome.exitCode, writes: writer.writes.length }).toEqual({ path, exitCode: 2, writes: 0 });
      expect({ path, leaked: outcome.message.includes('SECRETPOISON') }).toEqual({ path, leaked: false });
    }
  });
});

/**
 * Screen ids are written by the team in its own config, so the full rule applies. Element keys come
 * from page markup through axe selectors, so only the long words apply: the short words there
 * mostly match ordinary links, and a refusal would force a markup change before any baseline.
 */
describe('which credential-like keys the baseline refuses', () => {
  for (const key of ['sort_key', 'sortKey', 'keyId', 'promo_code']) {
    it(`refuses a screen id with the key ${key}`, async () => {
      const { outcome, writer } = await baselineScreenId(`list?${key}=name`);

      expect(outcome.exitCode).toBe(2);
      expect(writer.writes).toHaveLength(0);
    });

    it(`writes an element key with the key ${key}`, async () => {
      const { outcome } = await baselineLink(`main > a[href="/list?${key}=name"]`);

      expect(outcome.exitCode).toBe(0);
    });
  }

  it('writes an element key with a short word such as code, and refuses one with a long word', async () => {
    expect((await baselineLink('main > a[href="/p?code=AB12"]')).outcome.exitCode).toBe(0);
    expect((await baselineLink('main > a[href="/p?access_token=SECRETPOISON"]')).outcome.exitCode).toBe(2);
  });
});

/**
 * An entry this run recorded is cleared by a change to the page or the config. An entry carried
 * from the existing floor is one this run did not see, so a change to the page does not clear it.
 */
describe('the credential key refusal gives advice that clears it', () => {
  const credentialPath = 'main>a[href="/r?token=SECRETPOISON"]';
  const otherDebt = {
    screenId: 'clusters', layer: 'axe', rule: 'aria-input-field-name',
    elementKey: 'clusters|aria-input-field-name|name:search', identityBasis: 'name', count: 2,
  };

  it('tells the person to change the page for an element key this run recorded', async () => {
    const { outcome } = await baselineLink('main > a[href="/r?token=SECRETPOISON"]');

    expect(outcome.message).toContain('recorded by this run');
    expect(outcome.message).toContain('Fix that accessibility barrier');
    expect(outcome.message).not.toContain('carried from the existing floor');
  });

  it('tells the person how to clear an element key carried from the existing floor', async () => {
    const { outcome } = await baselineCarried([carriedLinkEntry(credentialPath), otherDebt]);

    expect(outcome.exitCode).toBe(2);
    expect(outcome.message).toContain('carried from the existing floor');
    expect(outcome.message).toContain('reachedWhen');
    expect(outcome.message).toContain('delete that one entry from .usabl-evidence.json');
    expect(outcome.message).toContain('a code owner reviews that change');
    expect(outcome.message).not.toContain('Fix that accessibility barrier');
    expect(outcome.message).not.toContain('floor prune --unconfirmed');
    expect(outcome.message).not.toContain('SECRETPOISON');
  });

  it('clears when that one entry is deleted from the floor, and keeps the other debt', async () => {
    const { outcome, writer } = await baselineCarried([carriedLinkEntry(credentialPath), otherDebt], scanWith([]), [otherDebt]);

    expect(outcome.exitCode).toBe(0);
    expect(parseWrittenFloor(writer).entries).toEqual([otherDebt]);
  });

  it('clears when a reachedWhen signal shows the screen rendered and the barrier is gone', async () => {
    const { outcome, writer } = await baselineCarried(
      [carriedLinkEntry(credentialPath)],
      { ...scanWith([]), reachedSelectorPresent: true },
    );

    expect(outcome.exitCode).toBe(0);
    expect(writer.read('.usabl-evidence.json')).not.toContain('SECRETPOISON');
  });

  it('tells the person to rename a screen id in the floor too, so its carried debt is kept', async () => {
    const id = 'orders?token=SECRETPOISON';
    const entry = { screenId: id, layer: 'axe', rule: 'aria-input-field-name', elementKey: `${id}|aria-input-field-name|name:search`, identityBasis: 'name', count: 2 };
    const deps = makeFakeDeps({
      ...withPolicyFiles({ '.usabl-evidence.json': JSON.stringify({ version: 3, entries: [entry] }) }),
      scans: { [id]: scanFor(id, 'http://127.0.0.1:5173/orders', []) },
    });

    const outcome = await runBaseline(deps, screenConfig(id), new MemoryBaselineFs());

    expect(outcome.exitCode).toBe(2);
    expect(outcome.message).toContain('replace the old id with the new one');
    expect(outcome.message).not.toContain('SECRETPOISON');
  });

  it('clears when the screen id is renamed in the config and the floor together, and keeps the debt', async () => {
    const renamed = { screenId: 'orders', layer: 'axe', rule: 'aria-input-field-name', elementKey: 'orders|aria-input-field-name|name:search', identityBasis: 'name', count: 2 };
    const old = { ...renamed, screenId: 'orders?token=SECRETPOISON', elementKey: 'orders?token=SECRETPOISON|aria-input-field-name|name:search' };
    const deps = makeFakeDeps({
      ...withPolicyFiles(
        { '.usabl-evidence.json': JSON.stringify({ version: 3, entries: [renamed] }) },
        { '.usabl-evidence.json': JSON.stringify({ version: 3, entries: [old] }) },
      ),
      scans: { orders: scanFor('orders', 'http://127.0.0.1:5173/orders', []) },
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, screenConfig('orders'), writer);

    expect(outcome.exitCode).toBe(0);
    expect(parseWrittenFloor(writer).entries).toEqual([renamed]);
  });
});

/**
 * An older floor can hold an entry under a screen id with a URL parameter, and this run may not see
 * that entry. The refusal for a version 1 or version 2 floor runs before the credential key check,
 * so it must not print the parameters either.
 */
describe('the older floor refusals never print a URL parameter value', () => {
  async function baselineOverOldFloor(
    version: 1 | 2,
    ids: string[],
  ): Promise<{ outcome: Awaited<ReturnType<typeof runBaseline>>; writer: MemoryBaselineFs }> {
    const entries = ids.map((id) => ({
      screenId: id, layer: 'axe', rule: 'aria-input-field-name',
      elementKey: `${id}|aria-input-field-name|name:search`, identityBasis: 'name', count: 2,
    }));
    const deps = makeFakeDeps({
      ...withPolicyFiles({ '.usabl-evidence.json': JSON.stringify({ version, entries }) }),
      scans: Object.fromEntries(ids.map((id) => [id, scanFor(id, 'http://127.0.0.1:5173/orders', [])])),
    });
    const config = testConfig({
      surfaces: ids.map((id) => ({ id, url: 'http://127.0.0.1:5173/orders', files: ['fixtures/app/src/ClustersPage.tsx'] })),
    });
    const writer = new MemoryBaselineFs();
    return { outcome: await runBaseline(deps, config, writer), writer };
  }

  for (const version of [1, 2] as const) {
    for (const id of ['orders?token%3DSECRETPOISON', 'app;jsessionid=SECRETPOISON', 'orders?api_key/SECRETPOISON']) {
      it(`refuses a version ${version} floor with an entry under ${id} without printing the value`, async () => {
        const { outcome, writer } = await baselineOverOldFloor(version, [id]);

        expect(outcome.exitCode).toBe(3);
        expect(outcome.message).toContain(`is version ${version}`);
        expect(outcome.message).toContain('(aria-input-field-name): 1 entry');
        expect(JSON.stringify(outcome)).not.toContain('SECRETPOISON');
        expect(writer.writes).toHaveLength(0);
      });
    }
  }

  it('prints one line, with how many ids it stands for, when screen ids differ only in their parameters', async () => {
    const { outcome } = await baselineOverOldFloor(2, ['orders?tab=open', 'orders?tab=closed']);

    expect(outcome.exitCode).toBe(3);
    expect(outcome.message).toContain(
      '  - screen orders, 2 screen ids that differ only in their URL parameters (aria-input-field-name): 2 entries',
    );
    expect(outcome.message).toContain('each screen is shown without its URL parameters');
    expect(outcome.message).not.toContain('tab=');
  });

  it('names a screen id that starts with a URL parameter without printing it', async () => {
    const { outcome } = await baselineOverOldFloor(1, ['?token=SECRETPOISON']);

    expect(outcome.exitCode).toBe(3);
    expect(outcome.message).toContain('  - screen (the id starts with a URL parameter) (aria-input-field-name): 1 entry');
    expect(JSON.stringify(outcome)).not.toContain('SECRETPOISON');
  });
});

/**
 * A rule id comes from the committed floor, so a floor edited by hand or written by another engine
 * can put anything there. Every baseline refusal prints a rule id only when it has the shape of one
 * and holds no credential-like word. Otherwise it prints a fixed phrase and says once why.
 */
describe('the baseline refusals never print a rule id that can hold a value', () => {
  const HIDDEN = 'a rule id that is not shown';
  const HOSTILE_RULES = ['api_key/SECRETPOISON', 'x?token%3DSECRETPOISON', 'r;jsessionid=SECRETPOISON'];

  async function baselineOverOldFloor(
    version: 1 | 2,
    rules: string[],
  ): Promise<{ outcome: Awaited<ReturnType<typeof runBaseline>>; writer: MemoryBaselineFs }> {
    const entries = rules.map((rule) => ({
      screenId: 'clusters', layer: 'axe', rule, elementKey: `clusters|${rule}|name:search`, identityBasis: 'name', count: 2,
    }));
    const deps = makeFakeDeps({
      ...withPolicyFiles({ '.usabl-evidence.json': JSON.stringify({ version, entries }) }),
      scans: { clusters: scanWith([]) },
    });
    const writer = new MemoryBaselineFs();
    return { outcome: await runBaseline(deps, testConfig(), writer), writer };
  }

  // A carried link entry whose element key holds a credential-like word, so the credential key
  // refusal prints a line for its rule. The value in the key is not the poison, so only the rule
  // can print it.
  function carriedEntry(rule: string): Record<string, unknown> {
    return {
      screenId: 'clusters', layer: 'axe', rule,
      elementKey: `clusters|${rule}|struct:link:main>a[href="/r?token=x"]`, identityBasis: 'structural', count: 1,
    };
  }

  for (const rule of HOSTILE_RULES) {
    for (const version of [1, 2] as const) {
      it(`refuses a version ${version} floor with rule ${rule} without printing it`, async () => {
        const { outcome, writer } = await baselineOverOldFloor(version, [rule]);

        expect(JSON.stringify(outcome)).not.toContain('SECRETPOISON');
        expect(outcome.exitCode).toBe(3);
        expect(outcome.wrote).toBe(false);
        expect(writer.writes).toHaveLength(0);
        expect(outcome.message).toContain(`is version ${version}`);
        expect(outcome.message).toContain(`  - screen clusters (${HIDDEN}): 1 entry`);
      });
    }

    it(`refuses a carried credential key with rule ${rule} without printing it`, async () => {
      const { outcome, writer } = await baselineCarried([carriedEntry(rule)]);

      expect(JSON.stringify(outcome)).not.toContain('SECRETPOISON');
      expect(outcome.exitCode).toBe(2);
      expect(outcome.wrote).toBe(false);
      expect(writer.writes).toHaveLength(0);
      expect(outcome.message).toContain(`  - elementKey on screen clusters, ${HIDDEN}, carried from the existing floor: "token"`);
    });
  }

  it('says once why a rule id is not shown', async () => {
    const old = await baselineOverOldFloor(2, HOSTILE_RULES);
    const carried = await baselineCarried(HOSTILE_RULES.map(carriedEntry));

    for (const { outcome } of [old, carried]) {
      expect(outcome.message.split('\n').filter((line) => line.startsWith(`${HIDDEN}:`))).toHaveLength(1);
      expect(JSON.stringify(outcome)).not.toContain('SECRETPOISON');
    }
    expect(old.outcome.message).toContain(`  - screen clusters (3 rule ids that are not shown): 3 entries`);
    // Grouped by the real rule id: three hidden rule ids on one screen print three lines.
    expect(carried.outcome.message.split('\n').filter((line) => line.includes(`, ${HIDDEN}, carried`))).toHaveLength(3);
  });

  it('prints an ordinary rule id as before', async () => {
    const old = await baselineOverOldFloor(1, ['aria-input-field-name', 'voicing/stop-no-role']);
    expect(old.outcome.message).toContain('  - screen clusters (aria-input-field-name, voicing/stop-no-role): 2 entries');
    expect(old.outcome.message).not.toContain(HIDDEN);

    const carried = await baselineCarried([carriedEntry('aria-input-field-name'), carriedEntry('voicing/stop-no-role')]);
    expect(carried.outcome.message).toContain('  - elementKey on screen clusters, rule aria-input-field-name, carried from the existing floor: "token"');
    expect(carried.outcome.message).toContain('  - elementKey on screen clusters, rule voicing/stop-no-role, carried from the existing floor: "token"');
    expect(carried.outcome.message).not.toContain(HIDDEN);
  });

  it('does not print a rule id of 5,000 characters', async () => {
    const rule = 'a'.repeat(5000);
    const old = await baselineOverOldFloor(2, [rule]);
    const carried = await baselineCarried([carriedEntry(rule)]);

    expect(old.outcome.exitCode).toBe(3);
    expect(carried.outcome.exitCode).toBe(2);
    for (const { outcome, writer } of [old, carried]) {
      expect(outcome.wrote).toBe(false);
      expect(writer.writes).toHaveLength(0);
      expect(outcome.message).toContain(HIDDEN);
      expect(outcome.message).not.toContain('a'.repeat(121));
    }
  });
});
