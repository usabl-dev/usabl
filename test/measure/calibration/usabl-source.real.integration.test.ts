/**
 * usabl's side of the calibration in real Chromium: every corpus page is driven, two runs give the
 * same words and the same rule outcomes (the two-run bound for usabl is zero), and the silent
 * change rule's outcome is recorded per action step.
 *
 * This measures usabl only. It says nothing about what a screen reader says.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDriver } from '../../../src/contracts/index.js';
import { makeRealBrowserDriver } from '../../../src/deps/real.js';
import { CALIBRATION_CORPUS } from '../../../src/measure/calibration/corpus.js';
import type { Capture } from '../../../src/measure/calibration/source.js';
import { makeUsablSource } from '../../../src/measure/calibration/usabl-source.js';

// Each page loads and settles after every step, up to the settle cap, twice. The budget is set well
// above that, so machine load cannot decide the outcome.
const BROWSER_BUDGET_MS = 600_000;

describe.skipIf(process.env.USABL_INTEGRATION !== '1')('the calibration corpus through usabl in Chromium', { timeout: BROWSER_BUDGET_MS }, () => {
  let driver: BrowserDriver;
  const runs: Capture[] = [];

  beforeAll(async () => {
    driver = makeRealBrowserDriver();
    const source = makeUsablSource({ browser: driver, engineVersion: 'test', browserVersion: null });
    for (const run of [1, 2]) {
      const outcome = await source.capture(CALIBRATION_CORPUS, run);
      if (outcome.kind !== 'captured') throw new Error(`usabl could not capture: ${outcome.detail}`);
      runs.push(outcome.capture);
    }
  }, BROWSER_BUDGET_MS);

  afterAll(async () => {
    await driver.close();
  });

  function step(run: number, fixtureId: string, index: number) {
    return runs[run]?.fixtures.find((fixture) => fixture.fixtureId === fixtureId)?.steps.find((entry) => entry.step === index);
  }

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

  it('gives the same words and rule outcomes in both runs', () => {
    const shape = (capture: Capture | undefined) =>
      capture?.fixtures.map((fixture) => ({
        id: fixture.fixtureId,
        steps: fixture.steps.map((entry) => ({ words: entry.utterances.map((utterance) => utterance.text), rules: entry.rules ?? {}, undecided: entry.undecided ?? null })),
      }));
    expect(shape(runs[1])).toEqual(shape(runs[0]));
  });

  it('records the transcript words at a Tab stop', () => {
    const words = step(0, 'f01-button-name', 0)?.utterances.map((utterance) => utterance.text) ?? [];
    expect(words).toContain('Save changes');
    expect(words).toContain('button');
  });

  it("records the silent change rule's outcome on action steps only", () => {
    expect(step(0, 'f08-status-polite', 0)?.rules).toBeUndefined();
    expect(step(0, 'f08-status-polite', 1)?.rules?.['silent-change']).toBe('quiet');
    expect(step(0, 'f13-status-not-live', 1)?.rules?.['silent-change']).toBe('finding');
    expect(step(0, 'f21-silent-save', 1)?.rules?.['silent-change']).toBe('finding');
    expect(step(0, 'f22-delete-moves-focus', 1)?.rules?.['silent-change']).toBe('quiet');
  });

  it('records no stop role outcome, because that rule is not on this branch', () => {
    for (const fixture of runs[0]?.fixtures ?? []) {
      for (const entry of fixture.steps) expect(entry.rules?.['stop-role']).toBeUndefined();
    }
  });
});
