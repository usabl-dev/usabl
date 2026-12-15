/**
 * `usabl baseline --due <date>` records when the debt it accepts must be fixed. Every entry the
 * baseline writes from its scans gets that date. Without --due, an entry keeps the due date its
 * identity had on the floor being replaced, so a plain re-baseline never drops a deadline without
 * a word in the diff.
 */
import { describe, expect, it } from 'vitest';
import type { Draft, ScreenScan } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { runBaseline } from '../../src/baseline/index.js';
import { testConfig } from '../helpers.js';

class MemoryBaselineFs {
  private readonly store = new Map<string, string>();

  async writeFile(path: string, contents: string): Promise<void> {
    this.store.set(path, contents);
  }

  floor(): { entries: Array<Record<string, unknown>> } {
    return JSON.parse(this.store.get('.usabl-evidence.json') ?? 'null') as { entries: Array<Record<string, unknown>> };
  }
}

function draft(name: string): Draft {
  return {
    rule: 'color-contrast', layer: 'axe', severity: 'serious', evidenceClass: 'deterministic',
    screenId: 'clusters', elementPath: 'button', elementName: name, role: 'button',
    whatUserExperiences: 'Button text is hard to read', why: 'Contrast is too low', fix: 'Raise contrast to 4.5:1',
    evidence: { name: { value: name, source: 'ax-tree', fromTree: true } }, confidence: 'fail',
  };
}

function scanWith(drafts: Draft[]): ScreenScan {
  return { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', stops: [], drafts, gaps: [], applicability: [], reachedSelectorPresent: null };
}

function depsWith(floor: unknown | null) {
  const files: Record<string, string> = {
    'usabl.config.json': '{}',
    'fixtures/app/src/ClustersPage.tsx': 'export {};\n',
    ...(floor === null ? {} : { '.usabl-evidence.json': `${JSON.stringify(floor, null, 2)}\n` }),
  };
  return makeFakeDeps({ files, headContents: files, scans: { clusters: scanWith([draft('Save'), draft('Open')]) } });
}

const SAVE = { screenId: 'clusters', layer: 'axe', rule: 'color-contrast', elementKey: 'clusters|color-contrast|name:save', identityBasis: 'name', count: 1 };

describe('usabl baseline --due', () => {
  it('writes the due date on every entry it accepts', async () => {
    const writer = new MemoryBaselineFs();
    const outcome = await runBaseline(depsWith(null), testConfig(), writer, { due: '2027-03-01T00:00:00.000Z' });

    expect(outcome.exitCode).toBe(0);
    expect(writer.floor().entries.map((entry) => entry['due'])).toEqual(['2027-03-01T00:00:00.000Z', '2027-03-01T00:00:00.000Z']);
    expect(outcome.message).toContain('due 2027-03-01T00:00:00.000Z');
  });

  it('writes no due field without --due, so the floor bytes stay as before', async () => {
    const writer = new MemoryBaselineFs();
    await runBaseline(depsWith(null), testConfig(), writer);

    expect(writer.floor().entries.every((entry) => !('due' in entry))).toBe(true);
  });

  it('keeps the due date an identity had on the floor it replaces when --due is not given', async () => {
    const writer = new MemoryBaselineFs();
    await runBaseline(depsWith({ version: 3, entries: [{ ...SAVE, due: '2027-01-15T00:00:00.000Z' }] }), testConfig(), writer);

    const byKey = new Map(writer.floor().entries.map((entry) => [entry['elementKey'], entry['due']]));
    expect(byKey.get('clusters|color-contrast|name:save')).toBe('2027-01-15T00:00:00.000Z');
    expect(byKey.get('clusters|color-contrast|name:open')).toBeUndefined();
  });

  it('replaces an earlier due date when --due names a new one, which is how debt is accepted again', async () => {
    const writer = new MemoryBaselineFs();
    await runBaseline(
      depsWith({ version: 3, entries: [{ ...SAVE, due: '2027-01-15T00:00:00.000Z' }] }),
      testConfig(),
      writer,
      { due: '2027-06-01T00:00:00.000Z' },
    );

    expect(writer.floor().entries.map((entry) => entry['due'])).toEqual(['2027-06-01T00:00:00.000Z', '2027-06-01T00:00:00.000Z']);
  });

  // A due date does not make a floor safe to commit. The floor with its due dates is checked for a
  // credential-like URL parameter name before it is written, so --due is refused the same way, and
  // the refusal prints no value and no due line.
  it('still refuses an element key with a credential-like URL parameter name, and writes nothing', async () => {
    const link: Draft = {
      ...draft('Report'),
      rule: 'link-name', role: 'link', elementName: null, evidence: {},
      elementPath: 'main > a[href$="report?session=SECRETPOISON"]',
    };
    const files = { 'usabl.config.json': '{}', 'fixtures/app/src/ClustersPage.tsx': 'export {};\n' };
    const deps = makeFakeDeps({ files, headContents: files, scans: { clusters: scanWith([link]) } });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, testConfig(), writer, { due: '2027-03-01T00:00:00.000Z' });

    expect(outcome.exitCode).toBe(2);
    expect(outcome.wrote).toBe(false);
    expect(writer.floor()).toBeNull();
    expect(outcome.message).toContain('refused: no baseline floor was written.');
    expect(outcome.message).toContain('"session"');
    expect(outcome.message).not.toContain('SECRETPOISON');
    expect(outcome.message).not.toContain('2027-03-01');
  });

  it('leaves the due date of an entry it carries without seeing, and says which entries got the new date', async () => {
    // The scans do not see Close, and nothing shows its part of the page rendered, so the entry is
    // carried at its recorded count. This baseline did not accept that debt again, so --due leaves it.
    const close = { ...SAVE, elementKey: 'clusters|color-contrast|name:close', due: '2027-01-15T00:00:00.000Z' };
    const writer = new MemoryBaselineFs();
    const outcome = await runBaseline(
      depsWith({ version: 3, entries: [SAVE, close] }),
      testConfig(),
      writer,
      { due: '2027-06-01T00:00:00.000Z' },
    );

    const byKey = new Map(writer.floor().entries.map((entry) => [entry['elementKey'], entry['due']]));
    expect(byKey.get('clusters|color-contrast|name:close')).toBe('2027-01-15T00:00:00.000Z');
    expect(byKey.get('clusters|color-contrast|name:save')).toBe('2027-06-01T00:00:00.000Z');
    expect(outcome.message).toContain(
      'the 2 entries this baseline wrote from its scans are due 2027-06-01T00:00:00.000Z. The 1 entry carried from the ' +
        'floor it replaces keeps the due date it had, or none.',
    );
  });
});
