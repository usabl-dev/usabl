/**
 * The agreement report: counts per class and reader in both directions, the two-run bound, and
 * the rules that keep a number off a class that has no real, repeatable reader data.
 *
 * Most reader captures in this file are synthetic and labeled so. To test the path that makes a
 * reference line, some tests build captures in memory with basis "reader" (testReaderRun). They
 * name a reader that does not exist, test-reader, and are never written to a file.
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

// Test only, in memory: a capture shaped like a real reader's, so the path that makes a reference
// line can be tested. It is never written to a file and names a reader that does not exist.
function testReaderRun(words: Record<string, string[]>): Capture {
  return { ...syntheticRun(words), reader: { name: 'test-reader', version: '0-test' }, basis: 'reader' };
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
    // In cases, like every count the summary prints: three cases, two runs each.
    expect(name?.directions).toEqual({ both: 2, readerOnly: 0, usablOnly: 0, neither: 1 });
    // No field counts (case, run) pairs beside the case counts.
    expect(name).not.toHaveProperty('verdictAgreement');
    expect(name).not.toHaveProperty('oneSidedCases');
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
    expect(name?.directions).toEqual({ both: 0, readerOnly: 1, usablOnly: 1, neither: 1 });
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
    expect(name?.status).toBe('agreement-against-label');
    expect(name?.caseAgreement).toBeNull();
  });

  it('gives no number for a class with no reader data', () => {
    const report = build([usablRun(), usablRun()], [reader([syntheticRun({ d: ['push button'] }), syntheticRun({ d: ['push button'] })])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.status).toBe('no-reader-data');
    expect(name?.caseAgreement).toBeNull();
    expect(name?.directions).toBeNull();
  });

  it('gives no number for a rule class whose rule is not present', () => {
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(AGREEING)])]);
    const stop = report.readers[0]?.classes.find((entry) => entry.class === 'stop-role');
    expect(stop?.status).toBe('no-usabl-data');
    expect(stop?.directions).toBeNull();
    expect(stop?.caseAgreement).toBeNull();
  });

  it('gives no number from one run, because the two-run bound is not measured', () => {
    const report = build([usablRun()], [reader([syntheticRun(AGREEING)])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.status).toBe('one-run');
    expect(name?.directions).toBeNull();
    expect(name?.caseAgreement).toBeNull();
  });

  it('marks a reader past the two-run bound as not repeatable, with no number', () => {
    const drift = { ...AGREEING, a: ['push button'], b: ['push button'] };
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(drift)])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.status).toBe('not-repeatable');
    expect(name?.repeatability).toEqual({ runs: 2, changedCases: 2, bound: 1 });
    expect(name?.directions).toBeNull();
    expect(name?.caseAgreement).toBeNull();
  });

  it('keeps a reader within the two-run bound', () => {
    const drift = { ...AGREEING, a: ['push button'] };
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(drift)])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.status).toBe('synthetic');
    expect(name?.repeatability?.changedCases).toBe(1);
    // a was both in run 1 and usabl-only in run 2, so it counts under each: a case counts under
    // every category it had in any run.
    expect(name?.directions).toEqual({ both: 2, readerOnly: 0, usablOnly: 1, neither: 1 });
  });

  it('counts cases that changed, so two cases flipping in opposite directions break the bound', () => {
    // Run 1: a agrees, b does not. Run 2: a does not, b agrees. The agree count is 2 in both runs.
    const first = { ...AGREEING, b: ['push button'] };
    const second = { ...AGREEING, a: ['push button'] };
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(first), syntheticRun(second)])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.repeatability?.changedCases).toBe(2);
    expect(name?.status).toBe('not-repeatable');
  });

  it('counts a case missing in one run as changed', () => {
    const second = { a: AGREEING.a, b: AGREEING.b, d: AGREEING.d };
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(second)])]);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.repeatability?.changedCases).toBe(1);
    expect(name?.status).toBe('incomplete');
  });

  it('refuses more runs than the fixed number per source', () => {
    const runs = [syntheticRun(AGREEING), syntheticRun(AGREEING), syntheticRun(AGREEING)];
    expect(() => build([usablRun(), usablRun()], [reader(runs)])).toThrow('at most 2 runs');
    expect(() => build([usablRun(), usablRun(), usablRun()], [reader(runs.slice(0, 2))])).toThrow('at most 2 runs');
  });

  it('marks every class not repeatable when usabl differs between runs', () => {
    const report = build([usablRun(), usablRun({ a: ['saved', 'button'] })], [reader([syntheticRun(AGREEING), syntheticRun(AGREEING)])]);
    expect(report.usabl.repeatable).toBe(false);
    expect(report.usabl.differingFixtures).toEqual(['a']);
    const name = report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
    expect(name?.status).toBe('not-repeatable');
  });

  it('never gives a synthetic capture a reference line, where the same words from a reader get one', () => {
    const synthetic = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(AGREEING)])]);
    for (const entry of synthetic.readers[0]?.classes ?? []) {
      expect(entry.reference).toBeNull();
    }
    expect(synthetic.readers[0]?.basis).toBe('synthetic');
    const real = build([usablRun(), usablRun()], [reader([testReaderRun(AGREEING), testReaderRun(AGREEING)])]);
    expect(real.readers[0]?.classes.find((entry) => entry.class === 'focus-name')?.reference).not.toBeNull();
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

  it('says the corpus check and the two-run bound on recorded files rest on whoever made them, and not for a live capture', () => {
    const runs = [syntheticRun(AGREEING), syntheticRun(AGREEING)];
    const recorded = formatCalibrationSummary(build([usablRun(), usablRun()], [reader(runs)]), '.usabl/calibration.json');
    expect(recorded).toContain(
      'usabl cannot see how recorded files were made, so the corpus check and the two-run bound rest on whoever made the files: they catch a mistake, not a forgery.',
    );
    const live = formatCalibrationSummary(build([usablRun(), usablRun()], [{ origin: 'live', files: [], runs }]), '.usabl/calibration.json');
    expect(live).not.toContain('whoever made the files');
  });

  it('counts the cases with no usabl data on a rule class whose rule is not present', () => {
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(AGREEING)])]);
    expect(report.readers[0]?.classes.find((entry) => entry.class === 'stop-role')?.undecidedByCase).toEqual({
      readerMissing: 0,
      usablUndecided: 0,
      usablAbsent: 1,
    });
    const line = formatCalibrationSummary(report, '.usabl/calibration.json').split('\n').find((entry) => entry.includes('stop-role')) ?? '';
    expect(line).toContain('1 case not decided in every run (by case: reader missing 0, usabl undecided 0, no usabl data 1)');
  });

  it('names each source that could not capture', () => {
    const report = build([usablRun(), usablRun()], [reader([syntheticRun(AGREEING), syntheticRun(AGREEING)])]);
    expect(formatCalibrationSummary(report, '.usabl/calibration.json')).toContain('orca: not implemented: not built yet');
  });
});

describe('referenceLine', () => {
  it('names the reader, its version, the case count, and the bound', () => {
    expect(referenceLine({ name: 'orca', version: '49.7' }, { agree: 9, total: 9, lowerBound95: 0.7169 }, { origin: 'live', files: [] })).toBe(
      'Orca 49.7, live capture: 9 of 9 cases agree in every run, one-sided 95% lower bound 71%',
    );
  });

  it('marks a recorded file with the start of its hash', () => {
    const files = [
      { label: 'a.json', sha256: 'abcdef1234567890'.repeat(4) },
      { label: 'b.json', sha256: '0123456789abcdef'.repeat(4) },
    ];
    expect(referenceLine({ name: 'orca', version: '49.7' }, { agree: 9, total: 9, lowerBound95: 0.7169 }, { origin: 'recorded', files })).toBe(
      'Orca 49.7, recorded files sha256 abcdef123456 0123456789ab: 9 of 9 cases agree in every run, one-sided 95% lower bound 71%',
    );
  });
});

// The path that makes a reference line, with in-memory test-only reader captures (testReaderRun).
// Each refusal below must leave the class with no number and no reference line.
describe('the measured path', () => {
  function focusName(report: ReturnType<typeof build>) {
    return report.readers[0]?.classes.find((entry) => entry.class === 'focus-name');
  }

  it('gives a measured class with complete, decided evidence a reference line', () => {
    const report = build([usablRun(), usablRun()], [reader([testReaderRun(AGREEING), testReaderRun(AGREEING)])]);
    const name = focusName(report);
    expect(name?.status).toBe('measured');
    expect(name?.caseAgreement).toMatchObject({ agree: 3, total: 3 });
    expect(name?.decidedShouldFail).toBe(1);
    expect(name?.reference).toBe(
      'test-reader 0-test, recorded files sha256 000000000000 111111111111: 3 of 3 cases agree in every run, one-sided 95% lower bound 36%',
    );
    const text = formatCalibrationSummary(report, '.usabl/calibration.json');
    expect(text).toContain('recorded files sha256 000000000000 111111111111');
    expect(text).toContain('1 should-fail case decided in every run');
    expect(text).toContain('cases treated as independent');
  });

  it('counts both one-sided directions in cases, the same unit as the should-fail count', () => {
    // usabl speaks "menu" on c, a should-fail case, in both runs; the reader does not.
    const usabl = usablRun({ c: ['menu', 'button'] });
    const report = build([usabl, usabl], [reader([testReaderRun(AGREEING), testReaderRun(AGREEING)])]);
    const name = focusName(report);
    expect(name?.status).toBe('measured');
    expect(name?.directions).toEqual({ both: 2, readerOnly: 0, usablOnly: 1, neither: 0 });
    const line = formatCalibrationSummary(report, '.usabl/calibration.json').split('\n').find((entry) => entry.includes('focus-name')) ?? '';
    expect(line).toContain('in any run, the reader said it and usabl did not in 0 of 3 cases');
    expect(line).toContain('in any run, usabl said it and the reader did not in 1 of 3 cases');
    expect(line).toContain('1 should-fail case decided in every run');
  });

  it('never prints a one-sided count beside the should-fail count as if it were a share of it', () => {
    // c, a should-fail case: usabl says "menu" in both runs and the reader does not. a: the reader
    // leaves out "save" in run 2 only. Two cases are one-sided in some run, and one case should fail.
    const usabl = usablRun({ c: ['menu', 'button'] });
    const report = build([usabl, usabl], [reader([testReaderRun(AGREEING), testReaderRun({ ...AGREEING, a: ['push button'] })])]);
    const name = focusName(report);
    expect(name?.status).toBe('measured');
    expect(name?.directions).toEqual({ both: 2, readerOnly: 0, usablOnly: 2, neither: 0 });
    const line = formatCalibrationSummary(report, '.usabl/calibration.json').split('\n').find((entry) => entry.includes('focus-name')) ?? '';
    expect(line).toContain('in any run, usabl said it and the reader did not in 2 of 3 cases');
    expect(line).toContain('1 should-fail case decided in every run');
    expect(line).not.toContain('(should-fail cases decided');
  });

  it('refuses a class whose reader left a case out', () => {
    const words = { a: AGREEING.a, b: AGREEING.b, d: AGREEING.d };
    const report = build([usablRun(), usablRun()], [reader([testReaderRun(words), testReaderRun(words)])]);
    const name = focusName(report);
    expect(name?.status).toBe('incomplete');
    expect(name?.reference).toBeNull();
    expect(name?.caseAgreement).toBeNull();
    expect(name?.undecidedCases).toBe(1);
    const line = formatCalibrationSummary(report, '.usabl/calibration.json').split('\n').find((entry) => entry.includes('focus-name')) ?? '';
    expect(line).toContain('no number');
    expect(line).toContain('1 case not decided in every run (by case: reader missing 1, usabl undecided 0, no usabl data 0)');
  });

  it('refuses a class where usabl decided nothing, and never reads 0 of 0 as measured', () => {
    const undecided: Capture = {
      ...usablRun(),
      fixtures: usablRun().fixtures.map((entry) => ({ ...entry, steps: entry.steps.map((step) => ({ ...step, undecided: 'the page had not settled' })) })),
    };
    const report = build([undecided, undecided], [reader([testReaderRun(AGREEING), testReaderRun(AGREEING)])]);
    const name = focusName(report);
    expect(name?.status).toBe('incomplete');
    expect(name?.reference).toBeNull();
    expect(formatCalibrationSummary(report, '.usabl/calibration.json')).not.toContain('0 of 0');
  });

  it('refuses a class with no should-fail case', () => {
    const corpus = CORPUS.filter((entry) => entry.id !== 'c');
    const report = buildCalibrationReport({
      date: 'test',
      engineVersion: 'test',
      corpus,
      usablRuns: [usablRun(), usablRun()],
      readers: [reader([testReaderRun(AGREEING), testReaderRun(AGREEING)])],
      unavailable: [],
    });
    const name = focusName(report);
    expect(name?.status).toBe('no-should-fail-case');
    expect(name?.reference).toBeNull();
  });

  it('refuses a class where both sides agree against the label', () => {
    const words = { ...AGREEING, a: ['push button'] };
    const report = build([usablRun({ a: ['button'] }), usablRun({ a: ['button'] })], [reader([testReaderRun(words), testReaderRun(words)])]);
    const name = focusName(report);
    expect(name?.status).toBe('agreement-against-label');
    expect(name?.reference).toBeNull();
    const line = formatCalibrationSummary(report, '.usabl/calibration.json').split('\n').find((entry) => entry.includes('focus-name')) ?? '';
    expect(line).toContain('a case 0');
  });

  it('refuses a class where both sides agree against the label in one run only, and lists the case', () => {
    // Run 1: both sides say "menu" on c, which should fail. Run 2: the reader does not.
    const usabl = usablRun({ c: ['menu', 'button'] });
    const report = build([usabl, usabl], [reader([testReaderRun({ ...AGREEING, c: ['menu push button'] }), testReaderRun(AGREEING)])]);
    const name = focusName(report);
    expect(name?.status).toBe('agreement-against-label');
    expect(name?.labels.agreedAgainstLabel).toEqual(['c case 0 in run 1 only']);
    expect(name?.reference).toBeNull();
    const line = formatCalibrationSummary(report, '.usabl/calibration.json').split('\n').find((entry) => entry.includes('focus-name')) ?? '';
    expect(line).toContain('both sides agreed against the label on c case 0 in run 1 only');
  });

  it('lists agreement against the label when the class has no number for another reason', () => {
    // c: both sides say "menu" in both runs. a: the reader left it out, so the class is incomplete.
    const usabl = usablRun({ c: ['menu', 'button'] });
    const words = { b: AGREEING.b, c: ['menu push button'], d: AGREEING.d };
    const report = build([usabl, usabl], [reader([testReaderRun(words), testReaderRun(words)])]);
    expect(focusName(report)?.status).toBe('incomplete');
    const line = formatCalibrationSummary(report, '.usabl/calibration.json').split('\n').find((entry) => entry.includes('focus-name')) ?? '';
    expect(line).toContain('both sides agreed against the label on c case 0');
  });

  it('refuses a class past the two-run bound', () => {
    const first = { ...AGREEING, b: ['push button'] };
    const second = { ...AGREEING, a: ['push button'] };
    const report = build([usablRun(), usablRun()], [reader([testReaderRun(first), testReaderRun(second)])]);
    expect(focusName(report)?.status).toBe('not-repeatable');
    expect(focusName(report)?.reference).toBeNull();
  });

  it('refuses more runs than the fixed number', () => {
    const runs = [testReaderRun(AGREEING), testReaderRun(AGREEING), testReaderRun(AGREEING)];
    expect(() => build([usablRun(), usablRun()], [reader(runs)])).toThrow('at most 2 runs');
  });
});
