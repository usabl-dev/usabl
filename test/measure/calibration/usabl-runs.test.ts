/**
 * The checks the calibration browser test runs on usabl's two runs, on captures built in memory.
 * The browser test must not pass on nothing: a Tab step left undecided fails it, and a rule gap on a
 * decided step is compared, not skipped.
 */
import { describe, expect, it } from 'vitest';
import type { CorpusFixture } from '../../../src/measure/calibration/corpus.js';
import type { Capture, CapturedStep, RuleOutcome } from '../../../src/measure/calibration/source.js';
import { checkUsablRuns } from './usabl-runs.js';

const CORPUS: CorpusFixture[] = [
  { id: 'a', title: 'A', body: '', steps: [{ do: 'tab' }], cases: [] },
  { id: 'b', title: 'B', body: '', steps: [{ do: 'tab' }, { do: 'activate' }], cases: [] },
];

function run(overrides: { undecided?: string[]; rule?: RuleOutcome; words?: Record<string, string> } = {}): Capture {
  const step = (id: string, index: number, rules?: Partial<Record<'silent-change', RuleOutcome>>): CapturedStep => ({
    step: index,
    utterances: [{ text: overrides.words?.[`${id}:${index}`] ?? `${id} ${index}`, atMs: null }],
    windowEndMs: null,
    ...(rules === undefined ? {} : { rules }),
    ...((overrides.undecided ?? []).includes(`${id}:${index}`) ? { undecided: 'the page had not settled' } : {}),
  });
  return {
    reader: { name: 'usabl', version: 'test' },
    speechDispatcher: null,
    basis: 'usabl',
    environment: { os: null, browser: null, readerSettings: null, loadAverage: null },
    fixtures: [
      { fixtureId: 'a', steps: [step('a', 0)] },
      { fixtureId: 'b', steps: [step('b', 0), step('b', 1, { 'silent-change': overrides.rule ?? 'quiet' })] },
    ],
  };
}

const EVERY_STEP = ['a:0', 'b:0', 'b:1'];

describe('checkUsablRuns', () => {
  it('passes two identical, decided runs', () => {
    expect(checkUsablRuns(CORPUS, [run(), run()]).problems).toEqual([]);
  });

  it('fails when every step was undecided in both runs, so it cannot pass on nothing', () => {
    const check = checkUsablRuns(CORPUS, [run({ undecided: EVERY_STEP }), run({ undecided: EVERY_STEP })]);
    expect(check.problems.length).toBeGreaterThan(0);
  });

  it('fails when one Tab step was undecided in one run, and names it', () => {
    const check = checkUsablRuns(CORPUS, [run(), run({ undecided: ['a:0'] })]);
    expect(check.problems).toEqual(['Tab step a step 0 undecided: run 1 decided, run 2 the page had not settled']);
  });

  it('lists an undecided action step without failing on it', () => {
    const check = checkUsablRuns(CORPUS, [run({ undecided: ['b:1'], rule: 'gap' }), run()]);
    expect(check.problems).toEqual([]);
    expect(check.undecided).toEqual(['b step 1: run 1 the page had not settled, run 2 decided']);
  });

  it('fails when a decided step gives different words in the two runs, and names it', () => {
    const check = checkUsablRuns(CORPUS, [run(), run({ words: { 'a:0': 'a 0 changed' } })]);
    expect(check.differingWords).toEqual(['a step 0: ["a 0"] then ["a 0 changed"]']);
    expect(check.problems).toEqual(['a step 0: ["a 0"] then ["a 0 changed"]']);
  });

  it('compares a rule gap on a decided step instead of skipping it', () => {
    const check = checkUsablRuns(CORPUS, [run({ rule: 'gap' }), run({ rule: 'quiet' })]);
    expect(check.differingRules).toEqual(['b step 1: gap then quiet']);
    expect(check.problems).toEqual(['b step 1: gap then quiet']);
  });
});
