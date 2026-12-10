/**
 * usabl's side of the calibration in real Chromium: every corpus page is driven twice, and the
 * silent change rule's outcome is recorded per action step.
 *
 * The test cannot pass on nothing. Every Tab step must be decided in both runs: a Tab on these
 * pages leaves nothing to wait for, so an undecided Tab step means the machine could not run the
 * check, and the test fails and names it. An action step whose settle wait hit the cap is marked
 * undecided, and its rule outcome may be a gap; it is listed with the load at the time and left out
 * of the comparison. Every step decided in both runs must give the same words and the same rule
 * outcome, a gap included. The test prints usabl's repeatability as the report computes it, which
 * counts undecided marks, so a difference caused by load is seen rather than hidden.
 *
 * This measures usabl only. It says nothing about what a screen reader says.
 */
import { loadavg } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDriver } from '../../../src/contracts/index.js';
import { makeRealBrowserDriver } from '../../../src/deps/real.js';
import { CALIBRATION_CORPUS } from '../../../src/measure/calibration/corpus.js';
import { buildCalibrationReport } from '../../../src/measure/calibration/report.js';
import type { Capture, CapturedStep, RuleOutcome } from '../../../src/measure/calibration/source.js';
import { makeUsablSource } from '../../../src/measure/calibration/usabl-source.js';
import { BROWSER_HOOK_LIMIT_MS } from '../../support/timing.js';
import { checkUsablRuns } from './usabl-runs.js';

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
  }, BROWSER_HOOK_LIMIT_MS);

  function step(run: number, fixtureId: string, index: number): CapturedStep | undefined {
    return runs[run]?.fixtures.find((fixture) => fixture.fixtureId === fixtureId)?.steps.find((entry) => entry.step === index);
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

  it('decides every Tab step in both runs, and gives the same words and rule outcome on every step decided in both', () => {
    const check = checkUsablRuns(CALIBRATION_CORPUS, runs);
    const usabl = buildCalibrationReport({ date: 'test', engineVersion: 'test', corpus: CALIBRATION_CORPUS, usablRuns: runs, readers: [], unavailable: [] }).usabl;
    const list = (items: string[]) => (items.length > 0 ? `: ${items.join('; ')}` : '');
    console.info(
      `calibration usabl runs: load average ${loads.map((load) => load.toFixed(1)).join(' then ')}; ` +
        `${check.undecidedTabSteps.length} of ${check.tabSteps} Tab steps undecided in a run${list(check.undecidedTabSteps)}; ` +
        `${check.undecided.length} of ${check.steps} steps undecided in a run${list(check.undecided)}; ` +
        `${check.differingWords.length} decided steps with different words${list(check.differingWords)}; ` +
        `${check.differingRules.length} decided steps with a different rule outcome${list(check.differingRules)}; ` +
        `usabl repeatable as the report computes it: ${String(usabl.repeatable)}${list(usabl.differingFixtures)}`,
    );
    expect(check.problems).toEqual([]);
  });

  it('records the transcript words at a Tab stop', () => {
    const entry = step(0, 'f01-button-name', 0);
    expect(decided(entry), 'f01 step 0 decided in run 1').toBe(true);
    const words = entry?.utterances.map((utterance) => utterance.text) ?? [];
    expect(words).toContain('Save changes');
    expect(words).toContain('button');
  });

  it('does not take visible text beside an unnamed button as its name', () => {
    const entry = step(0, 'f14-icon-button-noname', 0);
    expect(decided(entry), 'f14 step 0 decided in run 1').toBe(true);
    const words = entry?.utterances.map((utterance) => utterance.text) ?? [];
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
