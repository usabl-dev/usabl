/**
 * `usabl verify sensitivity` and `usabl verify calibration`, run through main() in a real
 * temporary folder, where .usabl or the file each writes in it is a symbolic link. A link that
 * leads out of the folder the command runs in is refused: nothing is written outside, the command
 * exits 4 as it does for any write it could not make, and the message names the link and what to
 * do. Each checks the path before it measures or captures, so a long run is not wasted. Each replaces
 * the whole file and does not read it first, so a link that stays inside is refused too: the file it
 * leads to may not be one usabl wrote.
 *
 * The browser work is replaced: level 1 returns fixed measurements, usabl's side of calibration
 * returns a fixed capture, and the reader side is two synthetic recorded files.
 */
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CALIBRATION_CORPUS, CALIBRATION_CORPUS_VERSION, corpusHash } from '../../src/measure/calibration/corpus.js';
import { CAPTURE_FILE_SCHEMA } from '../../src/measure/calibration/recorded.js';
import { CALIBRATION_REPORT_PATH } from '../../src/measure/calibration/report.js';
import type { Capture } from '../../src/measure/calibration/source.js';
import { SENSITIVITY_ATTESTATION_PATH } from '../../src/measure/sensitivity/attestation.js';
import type { EntryMeasurement } from '../../src/measure/sensitivity/runner.js';
import { DANGLING, LEADS_OUT, NEXT_STEP, makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

// level1Runs counts the sensitivity measurements and captures counts usabl's calibration captures.
// onWork runs once, inside the next measurement or capture: it stands in for a change made during the run.
const state = vi.hoisted(() => {
  const hoisted = {
    level1Runs: 0,
    captures: 0,
    onWork: null as null | (() => Promise<void>),
    async work(): Promise<void> {
      const { onWork } = hoisted;
      hoisted.onWork = null;
      await onWork?.();
    },
  };
  return hoisted;
});

vi.mock('../../src/deps/build.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/build.js')>();
  return {
    ...original,
    readCoreVersions: async () => ({
      runnerVersion: '0.3.0-test',
      scannerVersions: { axeCore: '4.13.0', playwright: '1.62.1', chromium: 'revision-1' },
    }),
  };
});

vi.mock('../../src/measure/sensitivity/level1.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/measure/sensitivity/level1.js')>();
  const { SENSITIVITY_CATALOG: catalog } = await import('../../src/measure/sensitivity/catalog.js');
  return {
    ...original,
    runLevel1: async (): Promise<EntryMeasurement[]> => {
      state.level1Runs += 1;
      await state.work();
      return catalog.map((entry) => ({ entry: entry.id, screen: entry.level1Screen, outcome: 'caught', rules: [...entry.expectedRules].slice(0, 1), reason: null }));
    },
  };
});

vi.mock('../../src/measure/calibration/usabl-source.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/measure/calibration/usabl-source.js')>();
  return {
    ...original,
    makeUsablSource: () => ({
      id: 'usabl',
      capture: async () => {
        state.captures += 1;
        await state.work();
        return { kind: 'captured', capture: fakeUsablCapture() };
      },
    }),
  };
});

// usabl's side for every fixture: the case words when the page should satisfy the case.
function fakeUsablCapture(): Capture {
  return {
    reader: { name: 'usabl', version: '0.3.0-test' },
    speechDispatcher: null,
    basis: 'usabl',
    environment: { os: null, browser: 'fake', readerSettings: null, loadAverage: null },
    fixtures: CALIBRATION_CORPUS.map((fixture) => ({
      fixtureId: fixture.id,
      steps: fixture.steps.map((_, step) => ({
        step,
        utterances: fixture.cases
          .filter((entry) => entry.afterStep === step && entry.usablSide === 'transcript' && entry.pageShouldSatisfy)
          .flatMap((entry) => [...entry.phrases, ...entry.roles])
          .map((text) => ({ text, atMs: null })),
        windowEndMs: null,
      })),
    })),
  };
}

// A synthetic recorded run that says the case words. It measures no screen reader.
function syntheticFile(run: number): string {
  return JSON.stringify({
    schemaVersion: CAPTURE_FILE_SCHEMA,
    corpusVersion: CALIBRATION_CORPUS_VERSION,
    corpusHash: corpusHash(CALIBRATION_CORPUS),
    basis: 'synthetic',
    note: 'synthetic test data: written by a test, measures no screen reader',
    reader: { name: 'orca', version: null },
    speechDispatcher: null,
    capturedAt: null,
    run,
    environment: { os: null, browser: null, readerSettings: null, loadAverage: null },
    fixtures: CALIBRATION_CORPUS.map((fixture) => ({
      fixtureId: fixture.id,
      steps: fixture.steps.map((_, step) => ({
        step,
        utterances: fixture.cases
          .filter((entry) => entry.afterStep === step && entry.pageShouldSatisfy && entry.match === 'all')
          .flatMap((entry) => [...entry.phrases, ...entry.roles])
          .map((text) => ({ text, atMs: 100 + run })),
        windowEndMs: 1500,
      })),
    })),
  });
}

const TRANSCRIPTS = { 'run-1.json': syntheticFile(1), 'run-2.json': syntheticFile(2) };

const COMMANDS = [
  {
    name: 'verify sensitivity',
    args: ['verify', 'sensitivity'],
    file: SENSITIVITY_ATTESTATION_PATH,
    setup: {} as Record<string, string>,
    notWritten: 'so no attestation was written',
  },
  {
    name: 'verify calibration',
    args: ['verify', 'calibration', '--transcripts', 'run-1.json', 'run-2.json'],
    file: CALIBRATION_REPORT_PATH,
    setup: TRANSCRIPTS,
    notWritten: 'so no report was written',
  },
];

describe.each(COMMANDS)('usabl $name with a symbolic link in the .usabl folder', { timeout: REAL_PROCESS_BUDGET_MS }, (c) => {
  const STAYS_INSIDE = `usabl ${c.name} writes only inside the folder it runs in`;
  let h: ProjectLinks;
  // The work the command did before it stopped: measurements for one, captures for the other.
  const measured = (): number => state.level1Runs + state.captures;

  beforeEach(async () => {
    state.level1Runs = 0;
    state.captures = 0;
    state.onWork = null;
    // Each file holds the date it was made, so two runs compare only on a fixed clock.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T00:00:00.000Z'));
    h = await makeProjectLinks('usabl-verify-links-');
    await h.put(h.project, c.setup);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await h.cleanup();
  });

  it('refuses when .usabl is a link to a folder out of the project', async () => {
    await h.link('.usabl', h.outside);

    const { code, out } = await h.run(h.project, c.args);

    expect(await h.tree(h.outside)).toEqual({});
    expect(code).toBe(4);
    expect(out).toContain(c.notWritten);
    expect(out).toContain(`${c.file} sits below .usabl, which is ${LEADS_OUT}`);
    expect(out).toContain(STAYS_INSIDE);
    expect(out).toContain(`Replace .usabl with a real folder inside this folder, ${NEXT_STEP}`);
    expect(measured()).toBe(0);
  });

  it('refuses when the file is a link to an existing file out of the project', async () => {
    await h.put(h.outside, { 'keep.json': '{"keep":"these bytes"}\n' });
    await h.link(c.file, join(h.outside, 'keep.json'));

    const { code, out } = await h.run(h.project, c.args);

    expect(await h.tree(h.outside)).toEqual({ 'keep.json': '{"keep":"these bytes"}\n' });
    expect(code).toBe(4);
    expect(out).toContain(`${c.file} is ${LEADS_OUT}`);
    expect(out).toContain(STAYS_INSIDE);
    expect(measured()).toBe(0);
  });

  it('refuses when the file is a link to a path out of the project that does not exist', async () => {
    await h.link(c.file, join(h.outside, 'created.json'));

    const { code, out } = await h.run(h.project, c.args);

    expect(await h.tree(h.outside)).toEqual({});
    expect(code).toBe(4);
    expect(out).toContain(`${c.file} is ${DANGLING}`);
    expect(measured()).toBe(0);
  });

  // The whole message for a link that stays inside, where the subject says what is a link.
  const linkedInside = (subject: string, step: string): string =>
    `usabl: ${c.name} could not run, ${c.notWritten}: ${subject} a symbolic link to another place in this folder. ` +
    `usabl ${c.name} writes this file only as a real file, never through a link, so it stopped and wrote nothing. ` +
    `${step}, or remove the link, ${NEXT_STEP}.\n`;

  // Two links that stay inside, each to a file usabl did not write.
  const INSIDE = [
    {
      name: 'the file is a link to another file in the project',
      put: async () => {
        await h.put(h.project, { 'tools/other-file.txt': 'other text\n' });
        await h.link(c.file, join('..', 'tools', 'other-file.txt'));
      },
      message: linkedInside(`${c.file} is`, `Replace ${c.file} with a real file`),
    },
    {
      name: '.usabl is a link to a folder in the project that holds a file of that name',
      put: async () => {
        await h.put(h.project, { [c.file.replace('.usabl', 'cache')]: '{"keep":"these bytes"}\n' });
        await h.link('.usabl', 'cache');
      },
      message: linkedInside(`${c.file} sits below .usabl, which is`, 'Replace .usabl with a real folder'),
    },
  ];

  it.each(INSIDE)('refuses before the run when $name, and keeps that file', async ({ put, message }) => {
    await put();
    const before = await h.tree(h.project);

    const { code, out } = await h.run(h.project, c.args);

    expect(await h.tree(h.project)).toEqual(before);
    expect(code).toBe(4);
    expect(out).toBe(message);
    expect(measured()).toBe(0);
  });

  it.each(INSIDE)('refuses the write too when, after the run started, $name', async ({ put, message }) => {
    let before: Record<string, string> = {};
    state.onWork = async () => {
      await put();
      before = await h.tree(h.project);
    };

    const { code, out } = await h.run(h.project, c.args);

    expect(measured()).toBeGreaterThan(0);
    expect(await h.tree(h.project)).toEqual(before);
    expect(code).toBe(4);
    expect(out).toBe(message);
  });

  it('refuses the write too, after the run made .usabl a link out of the project', async () => {
    state.onWork = () => h.link('.usabl', h.outside);

    const { code, out } = await h.run(h.project, c.args);

    expect(measured()).toBeGreaterThan(0);
    expect(await h.tree(h.outside)).toEqual({});
    expect(code).toBe(4);
    expect(out).toContain(`usabl: ${c.name} could not run, ${c.notWritten}: `);
    expect(out).toContain(`${c.file} sits below .usabl, which is ${LEADS_OUT}`);
  });

  it('replaces a real file, as before', async () => {
    await h.put(h.project, { [c.file]: '{}\n' });
    const { code } = await h.run(h.project, c.args);
    expect(code).toBe(0);
    expect((await h.tree(h.project))[c.file]).not.toBe('{}\n');
  });

  it('in a tree with no links writes the file as before', async () => {
    const { code } = await h.run(h.project, c.args);
    expect(code).toBe(0);
    expect((await h.tree(h.project))[c.file]).toBeDefined();
    expect(measured()).toBeGreaterThan(0);
  });
});
