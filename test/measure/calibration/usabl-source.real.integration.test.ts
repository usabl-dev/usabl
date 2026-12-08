/**
 * usabl's side of the calibration in real Chromium: every corpus page is driven twice, and the
 * silent change rule's outcome is recorded per action step.
 *
 * Machine load must not decide the result. A step whose settle wait hit the cap is marked
 * undecided, and a rule outcome there may be a gap. Such a step is left out of the comparison
 * between runs, and the test prints which steps they were and the load at the time, so a
 * difference caused by load is seen rather than hidden. Every step decided in both runs must give
 * the same words and the same rule outcome.
 *
 * This measures usabl only. It says nothing about what a screen reader says.
 */
import { loadavg } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDriver } from '../../../src/contracts/index.js';
import { makeRealBrowserDriver } from '../../../src/deps/real.js';
import { CALIBRATION_CORPUS } from '../../../src/measure/calibration/corpus.js';
import type { Capture, CapturedStep, RuleOutcome } from '../../../src/measure/calibration/source.js';
import { makeUsablSource } from '../../../src/measure/calibration/usabl-source.js';

// Each page loads and settles after every step, up to the settle cap, twice. The budget is set well
// above the worst case (every step at the cap), so machine load cannot decide the outcome.
const BROWSER_BUDGET_MS = 1_200_000;

describe.skipIf(process.env.USABL_INTEGRATION !== '1')('the calibration corpus through usabl in Chromium', { timeout: BROWSER_BUDGET_MS }, () => {
  let driver: BrowserDriver;
  const runs: Capture[] = [];
  const loads: number[] = [];

  beforeAll(async () => {
    driver = makeRealBrowserDriver();
    const source = makeUsablSource({ browser: driver, engineVersion: 'test', browserVersion: null });
    for (const run of [1, 2]) {
      loads.push(loadavg()[0] ?? 0);
      const outcome = await source.capture(CALIBRATION_CORPUS, run);
      if (outcome.kind !== 'captured') throw new Error(`usabl could not capture: ${outcome.detail}`);
      runs.push(outcome.capture);
    }
  }, BROWSER_BUDGET_MS);

  afterAll(async () => {
    await driver.close();
  });

  function step(run: number, fixtureId: string, index: number): CapturedStep | undefined {
    return runs[run]?.fixtures.find((fixture) => fixture.fixtureId === fixtureId)?.steps.find((entry) => entry.step === index);
  }

  function steps(): Array<{ id: string; index: number }> {
    return CALIBRATION_CORPUS.flatMap((fixture) => fixture.steps.map((_, index) => ({ id: fixture.id, index })));
  }

  const decided = (entry: CapturedStep | undefined): entry is CapturedStep => entry !== undefined && entry.undecided === undefined;

  it('drives every corpus page, with one step record per corpus step', () => {
    for (const capture of runs) {
      expect(capture.fixtures.map((fixture) => fixture.fixtureId)).toEqual(CALIBRATION_CORPUS.map((fixture) => fixture.id));
      for (const fixture of capture.fixtures) {
        expect(fixture.failed, fixture.fixtureId).toBeUndefined();
        const corpus = CALIBRATION_CORPUS.find((entry) => entry.id === fixture.fixtureId);
        expect(fixture.steps.map((entry) => entry.step)).toEqual(corpus?.steps.map((_, index) => index));
      }
    }
  });

  it('gives the same words in both runs on every step decided in both, and says which steps were not', () => {
    const undecided: string[] = [];
    const differing: string[] = [];
    for (const { id, index } of steps()) {
      const first = step(0, id, index);
      const second = step(1, id, index);
      if (!decided(first) || !decided(second)) {
        undecided.push(`${id} step ${index}: run 1 ${first?.undecided ?? 'decided'}, run 2 ${second?.undecided ?? 'decided'}`);
        continue;
      }
      const words = (entry: CapturedStep) => entry.utterances.map((utterance) => utterance.text);
      if (JSON.stringify(words(first)) !== JSON.stringify(words(second))) {
        differing.push(`${id} step ${index}: ${JSON.stringify(words(first))} then ${JSON.stringify(words(second))}`);
      }
    }
    console.info(
      `calibration usabl runs: load average ${loads.map((load) => load.toFixed(1)).join(' then ')}; ` +
        `${undecided.length} of ${steps().length} steps undecided in a run${undecided.length > 0 ? `: ${undecided.join('; ')}` : ''}; ` +
        `${differing.length} decided steps with different words${differing.length > 0 ? `: ${differing.join('; ')}` : ''}`,
    );
    expect(differing).toEqual([]);
  });

  it('gives the same rule outcome in both runs wherever both runs decided it', () => {
    const differing: string[] = [];
    for (const { id, index } of steps()) {
      const first = step(0, id, index)?.rules?.['silent-change'];
      const second = step(1, id, index)?.rules?.['silent-change'];
      if (first === undefined || second === undefined || first === 'gap' || second === 'gap') continue;
      if (first !== second) differing.push(`${id} step ${index}: ${first} then ${second}`);
    }
    expect(differing).toEqual([]);
  });

  it('records the transcript words at a Tab stop', () => {
    const words = step(0, 'f01-button-name', 0)?.utterances.map((utterance) => utterance.text) ?? [];
    expect(words).toContain('Save changes');
    expect(words).toContain('button');
  });

  it('does not take visible text beside an unnamed button as its name', () => {
    const words = step(0, 'f14-icon-button-noname', 0)?.utterances.map((utterance) => utterance.text) ?? [];
    expect(words).toContain('button');
    expect(words).not.toContain('Open menu');
  });

  it("records the silent change rule's outcome on action steps only, a gap only where the page did not settle", () => {
    const expected: Array<[string, RuleOutcome]> = [
      ['f08-status-polite', 'quiet'],
      ['f13-status-not-live', 'finding'],
      ['f21-silent-save', 'finding'],
      ['f22-delete-moves-focus', 'quiet'],
    ];
    for (const run of [0, 1]) {
      expect(step(run, 'f08-status-polite', 0)?.rules).toBeUndefined();
      for (const [id, outcome] of expected) {
        const entry = step(run, id, 1);
        const seen = entry?.rules?.['silent-change'];
        if (seen === 'gap') {
          // Under load the settle wait can hit its cap; the rule then says it cannot judge.
          expect(entry?.undecided, `${id} run ${run + 1}`).toBeDefined();
        } else {
          expect(seen, `${id} run ${run + 1}`).toBe(outcome);
        }
      }
    }
  });

  it('records no stop role outcome, because that rule is not on this branch', () => {
    for (const fixture of runs[0]?.fixtures ?? []) {
      for (const entry of fixture.steps) expect(entry.rules?.['stop-role']).toBeUndefined();
    }
  });
});
