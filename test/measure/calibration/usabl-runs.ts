/**
 * The checks the browser test runs on usabl's two runs of the calibration corpus, kept apart from
 * the browser so they can be tested on captures built in memory.
 *
 * Every Tab step must be decided in both runs. A Tab on these pages starts no script and no timer,
 * so nothing on the page is left to wait for. A Tab step left undecided (the six second settle cap
 * hit, the announcements not decided, or focus not read) means the machine could not run the
 * check, and the test fails and says so rather than pass on fewer steps. An action step may be undecided under load (f11 waits 400 ms on purpose), so it is listed
 * and left out of the comparison. Every step decided in both runs must give the same words and the
 * same rule outcome, a gap included.
 */
import type { CorpusFixture } from '../../../src/measure/calibration/corpus.js';
import type { Capture, CapturedStep } from '../../../src/measure/calibration/source.js';

export interface UsablRunCheck {
  steps: number;
  tabSteps: number;
  // Every step undecided in a run, Tab steps included, with the reason per run.
  undecided: string[];
  undecidedTabSteps: string[];
  differingWords: string[];
  differingRules: string[];
  // Anything here fails the test.
  problems: string[];
}

function stepOf(run: Capture | undefined, fixtureId: string, index: number): CapturedStep | undefined {
  return run?.fixtures.find((fixture) => fixture.fixtureId === fixtureId)?.steps.find((entry) => entry.step === index);
}

const decided = (entry: CapturedStep | undefined): entry is CapturedStep => entry !== undefined && entry.undecided === undefined;

export function checkUsablRuns(corpus: readonly CorpusFixture[], runs: readonly Capture[]): UsablRunCheck {
  const all = corpus.flatMap((fixture) => fixture.steps.map((step, index) => ({ id: fixture.id, index, tab: step.do === 'tab' })));
  const undecided: string[] = [];
  const undecidedTabSteps: string[] = [];
  const differingWords: string[] = [];
  const differingRules: string[] = [];
  for (const { id, index, tab } of all) {
    const first = stepOf(runs[0], id, index);
    const second = stepOf(runs[1], id, index);
    if (!decided(first) || !decided(second)) {
      const why = `run 1 ${first?.undecided ?? (first === undefined ? 'missing' : 'decided')}, run 2 ${second?.undecided ?? (second === undefined ? 'missing' : 'decided')}`;
      undecided.push(`${id} step ${index}: ${why}`);
      if (tab) undecidedTabSteps.push(`Tab step ${id} step ${index} undecided: ${why}`);
      continue;
    }
    const words = (entry: CapturedStep) => entry.utterances.map((utterance) => utterance.text);
    if (JSON.stringify(words(first)) !== JSON.stringify(words(second))) {
      differingWords.push(`${id} step ${index}: ${JSON.stringify(words(first))} then ${JSON.stringify(words(second))}`);
    }
    // A gap on a decided step is an outcome like any other, so it is compared, never skipped.
    const firstRule = first.rules?.['silent-change'] ?? 'none';
    const secondRule = second.rules?.['silent-change'] ?? 'none';
    if (firstRule !== secondRule) differingRules.push(`${id} step ${index}: ${firstRule} then ${secondRule}`);
  }
  return {
    steps: all.length,
    tabSteps: all.filter((entry) => entry.tab).length,
    undecided,
    undecidedTabSteps,
    differingWords,
    differingRules,
    problems: [...undecidedTabSteps, ...differingWords, ...differingRules],
  };
}
