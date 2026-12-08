/**
 * The agreement report: counts per class and reader in both directions, the two-run bound, and
 * the rules that keep a number off a class that has no real, repeatable reader data.
 *
 * Every reader capture in this file is synthetic and labeled so. No test here builds a capture
 * that claims to come from a real screen reader.
 */
import { describe, expect, it } from 'vitest';
import type { CalibrationCase, CorpusFixture } from '../../../src/measure/calibration/corpus.js';
import {
  buildCalibrationReport,
  formatCalibrationSummary,
  referenceLine,
  serializeCalibrationReport,
  type ReaderInput,
} from '../../../src/measure/calibration/report.js';
import type { Capture, CapturedFixture, RuleOutcome } from '../../../src/measure/calibration/source.js';

function nameCase(phrase: string, pageShouldSatisfy: boolean): CalibrationCase {
  return { class: 'focus-name', afterStep: 0, phrases: [phrase], roles: [], match: 'all', usablSide: 'transcript', pageShouldSatisfy };
}

const CORPUS: CorpusFixture[] = [
  { id: 'a', title: 'A', body: '', steps: [{ do: 'tab' }], cases: [nameCase('save', true)] },
  { id: 'b', title: 'B', body: '', steps: [{ do: 'tab' }], cases: [nameCase('open', true)] },
  { id: 'c', title: 'C', body: '', steps: [{ do: 'tab' }], cases: [nameCase('menu', false)] },
  {
    id: 'd',
    title: 'D',
    body: '',
    steps: [{ do: 'tab' }],
    cases: [{ class: 'stop-role', afterStep: 0, phrases: [], roles: ['button'], match: 'any', usablSide: 'stop-role', pageShouldSatisfy: true }],
  },
];

function fixture(id: string, words: string[], rules?: Partial<Record<'silent-change' | 'stop-role', RuleOutcome>>): CapturedFixture {
  return {
    fixtureId: id,
    steps: [{ step: 0, utterances: words.map((text) => ({ text, atMs: null })), windowEndMs: null, ...(rules === undefined ? {} : { rules }) }],
  };
}

function usablRun(overrides: Partial<Record<string, string[]>> = {}): Capture {
  return {
    reader: { name: 'usabl', version: '0.3.0-test' },
    speechDispatcher: null,
    basis: 'usabl',
    environment: { os: null, browser: 'test', readerSettings: null, loadAverage: null },
    fixtures: [
      fixture('a', overrides.a ?? ['save', 'button']),
      fixture('b', overrides.b ?? ['open', 'button']),
      fixture('c', overrides.c ?? ['button']),
      fixture('d', ['button']),
    ],
  };
}

function syntheticRun(words: Record<string, string[]>): Capture {
  return {
    reader: { name: 'orca', version: 'synthetic' },
    speechDispatcher: null,
    basis: 'synthetic',
    environment: { os: null, browser: null, readerSettings: null, loadAverage: null },
    fixtures: Object.entries(words).map(([id, said]) => fixture(id, said)),
  };
}

function reader(runs: Capture[]): ReaderInput {
  return { origin: 'recorded', files: runs.map((_, index) => ({ label: `run-${index + 1}.json`, sha256: `${index}`.repeat(64) })), runs };
}

const AGREEING = { a: ['save push button'], b: ['open push button'], c: ['push button'], d: ['push button'] };

function build(usabl: Capture[], readers: ReaderInput[]) {
  return buildCalibrationReport({
    date: '2026-12-08T00:00:00.000Z',
    engineVersion: '0.3.0-test',
    corpus: CORPUS,
    usablRuns: usabl,
    readers,
    unavailable: [{ source: 'orca', reason: 'not-implemented', detail: 'not built yet' }],
  });
}

describe('buildCalibrationReport', () => {
  it('counts agreement per class, with fixture-level agreement and its lower bound', () => {
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(AGREEING)])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.status).toBe('synthetic');
    expect(name?.directions).toEqual({ both: 4, readerOnly: 0, usablOnly: 0, neither: 2 });
    expect(name?.verdictAgreement).toEqual({ agree: 6, total: 6 });
    expect(name?.caseAgreement?.agree).toBe(3);
    expect(name?.caseAgreement?.total).toBe(3);
    expect(name?.caseAgreement?.lowerBound95).toBeCloseTo(0.368, 2);
    expect(name?.labels.shouldPass).toBe(2);
    expect(name?.labels.shouldFail).toBe(1);
  });

  it('counts disagreement in each direction', () => {
    // a: usabl says "save", the reader does not (usabl-only). b: the reader says "open", usabl does not (reader-only).
    const usabl = usablRun({ b: ['button'] });
    const words = { ...AGREEING, a: ['push button'] };
    const report = build([usabl, usabl], [reader([syntheticRun(words), syntheticRun(words)])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.directions).toEqual({ both: 0, readerOnly: 2, usablOnly: 2, neither: 2 });
    expect(name?.caseAgreement).toMatchObject({ agree: 1, total: 3 });
    expect(name?.labels.usablMatches).toEqual({ agree: 4, total: 6 });
    expect(name?.labels.readerMatches).toEqual({ agree: 4, total: 6 });
  });

  it('lists agreement on a verdict that contradicts the label', () => {
    // Both sides miss "save" on a page that should satisfy it.
    const usabl = usablRun({ a: ['button'] });
    const words = { ...AGREEING, a: ['push button'] };
    const report = build([usabl, usabl], [reader([syntheticRun(words), syntheticRun(words)])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.labels.agreedAgainstLabel).toEqual(['a case 0']);
  });

  it('gives no number for a class with no reader data', () => {
    const report = build([usablRun(), usablRun()], [reader([syntheticRun({ d: ['push button'] }), syntheticRun({ d: ['push button'] })])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.status).toBe('no-reader-data');
    expect(name?.verdictAgreement).toBeNull();
    expect(name?.caseAgreement).toBeNull();
    expect(name?.directions).toBeNull();
  });

  it('gives no number for a rule class whose rule is not present', () => {
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(AGREEING)])]);
    const stop = report.readers[0]?.classes.find((entry) => entry.class === 'stop-role');
    expect(stop?.status).toBe('no-usabl-data');
    expect(stop?.verdictAgreement).toBeNull();
  });

  it('gives no number from one run, because the two-run bound is not measured', () => {
    const report = build([usablRun()], [reader([syntheticRun(AGREEING)])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.status).toBe('one-run');
    expect(name?.verdictAgreement).toBeNull();
  });

  it('marks a reader past the two-run bound as not repeatable, with no number', () => {
    const drift = { ...AGREEING, a: ['push button'], b: ['push button'] };
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(drift)])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.status).toBe('not-repeatable');
    expect(name?.repeatability).toEqual({ perRun: [{ agree: 3, total: 3 }, { agree: 1, total: 3 }], maxDifference: 2, bound: 1 });
    expect(name?.verdictAgreement).toBeNull();
  });

  it('keeps a reader within the two-run bound', () => {
    const drift = { ...AGREEING, a: ['push button'] };
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(drift)])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.status).toBe('synthetic');
    expect(name?.repeatability?.maxDifference).toBe(1);
  });

  it('marks every class not repeatable when usabl differs between runs', () => {
    const report = build([usablRun(), usablRun({ a: ['saved', 'button'] })], [reader([syntheticRun(AGREEING), syntheticRun(AGREEING)])]);
    expect(report.usabl.repeatable).toBe(false);
    expect(report.usabl.differingFixtures).toEqual(['a']);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.status).toBe('not-repeatable');
  });

  it('never gives a synthetic capture a reference line', () => {
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(AGREEING)])]);
    for (const entry of report.readers[0]?.classes ?? []) {
      expect(entry.reference).toBeNull();
    }
    expect(report.readers[0]?.basis).toBe('synthetic');
  });

  it('serializes the same input to the same bytes', () => {
    const make = () => build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(AGREEING)])]);
    expect(serializeCalibrationReport(make())).toBe(serializeCalibrationReport(make()));
  });
});

describe('formatCalibrationSummary', () => {
  it('says synthetic data measures no screen reader, on every class line with a number', () => {
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(AGREEING)])]);
    const text = formatCalibrationSummary(report, '.usabl/calibration.json');
    expect(text).toContain('SYNTHETIC DATA');
    const numbered = text.split('\n').filter((line) => /\d+ of \d+/.test(line) && line.includes('focus-name'));
    expect(numbered.length).toBeGreaterThan(0);
    for (const line of numbered) expect(line).toContain('synthetic');
    expect(text).not.toMatch(/measured agreement/i);
  });

  it('prints no number for a class with no reader data', () => {
    const report = build([usablRun(), usablRun()], [reader([syntheticRun({ d: ['push button'] }), syntheticRun({ d: ['push button'] })])]);
    const text = formatCalibrationSummary(report, '.usabl/calibration.json');
    const line = text.split('\n').find((entry) => entry.includes('focus-name')) ?? '';
    expect(line).toContain('no reader data');
    expect(line).not.toMatch(/\d+ of \d+|%/);
  });

  it('names each source that could not capture', () => {
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(AGREEING)])]);
    expect(formatCalibrationSummary(report, '.usabl/calibration.json')).toContain('orca: not implemented: not built yet');
  });
});

describe('referenceLine', () => {
  it('names the reader, its version, the case count, and the bound', () => {
    expect(referenceLine({ name: 'orca', version: '49.7' }, { agree: 9, total: 9, lowerBound95: 0.7169 })).toBe(
      'Orca 49.7: 9 of 9 cases agree in every run, one-sided 95% lower bound 71%',
    );
  });
});
