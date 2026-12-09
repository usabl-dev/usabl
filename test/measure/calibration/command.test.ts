/**
 * `usabl verify calibration`: with no reader capture it says so and claims nothing; with recorded
 * files it writes the report; two runs on the same recorded corpus give the same numbers.
 *
 * Every recorded file here is synthetic, says so in its basis and its note, and measures no screen
 * reader. usabl's side is a fixed fake, so these tests need no browser.
 */
import { describe, expect, it } from 'vitest';
import { runVerifyCalibration, type VerifyCalibrationPorts } from '../../../src/measure/calibration/command.js';
import { CALIBRATION_CORPUS, CALIBRATION_CORPUS_VERSION, corpusHash } from '../../../src/measure/calibration/corpus.js';
import { CAPTURE_FILE_SCHEMA } from '../../../src/measure/calibration/recorded.js';
import { CALIBRATION_REPORT_PATH } from '../../../src/measure/calibration/report.js';
import { notImplementedSource, type Capture, type CaptureSource } from '../../../src/measure/calibration/source.js';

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

// A synthetic reader that says the case words, in Orca's role words, when the page should satisfy the case.
function syntheticFile(run: number, dropFixture: string | null = null, corpus: Record<string, unknown> = {}): string {
  const orcaWords: Record<string, string> = { button: 'push button', textbox: 'entry', checkbox: 'check box' };
  return JSON.stringify({
    schemaVersion: CAPTURE_FILE_SCHEMA,
    corpusVersion: CALIBRATION_CORPUS_VERSION,
    corpusHash: corpusHash(CALIBRATION_CORPUS),
    ...corpus,
    basis: 'synthetic',
    note: 'synthetic test data: written by a test, measures no screen reader',
    reader: { name: 'orca', version: null },
    speechDispatcher: null,
    capturedAt: null,
    run,
    environment: { os: null, browser: null, readerSettings: null, loadAverage: null },
    fixtures: CALIBRATION_CORPUS.filter((fixture) => fixture.id !== dropFixture).map((fixture) => ({
      fixtureId: fixture.id,
      steps: fixture.steps.map((_, step) => ({
        step,
        utterances: fixture.cases
          .filter((entry) => entry.afterStep === step && entry.pageShouldSatisfy && entry.match === 'all')
          .flatMap((entry) => [...entry.phrases, ...entry.roles.map((role) => orcaWords[role] ?? role)])
          // Two real runs never share every timing, so each run's timing differs here too.
          .map((text) => ({ text, atMs: 100 + run })),
        windowEndMs: 1500,
      })),
    })),
  });
}

interface Harness {
  ports: VerifyCalibrationPorts;
  out: string[];
  err: string[];
  written: Map<string, string>;
  usablCalls: number[];
}

function harness(files: Record<string, string>, live: CaptureSource[] = [notImplementedSource('orca', 'not built here')]): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const written = new Map<string, string>();
  const usablCalls: number[] = [];
  const ports: VerifyCalibrationPorts = {
    now: () => '2026-12-08T00:00:00.000Z',
    engineVersion: async () => '0.3.0-test',
    readFile: async (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT: no such file ${path}`);
      return text;
    },
    readerSources: () => live,
    usablSource: () => ({
      id: 'usabl',
      async capture(_corpus, run) {
        usablCalls.push(run);
        return { kind: 'captured', capture: fakeUsablCapture() };
      },
    }),
    writeReport: async (path, text) => {
      written.set(path, text);
    },
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  };
  return { ports, out, err, written, usablCalls };
}

describe('usabl verify calibration with no reader capture', () => {
  it('says so plainly, writes nothing, claims no agreement, and never starts usabl', async () => {
    const h = harness({});
    const code = await runVerifyCalibration({ transcripts: null, json: false }, h.ports);
    expect(code).toBe(3);
    const text = h.err.join('');
    expect(text).toContain('No screen reader capture is available, so no agreement was measured');
    expect(text).toContain('orca: not implemented: not built here');
    expect(h.out.join('')).toBe('');
    expect(text).not.toMatch(/\d+ of \d+|\d+%/);
    expect(h.written.size).toBe(0);
    expect(h.usablCalls).toEqual([]);
  });
});

describe('usabl verify calibration with recorded files', () => {
  const files = { 'run-1.json': syntheticFile(1), 'run-2.json': syntheticFile(2) };

  it('writes the report and labels synthetic numbers on every line', async () => {
    const h = harness(files);
    const code = await runVerifyCalibration({ transcripts: ['run-1.json', 'run-2.json'], json: false }, h.ports);
    expect(code).toBe(0);
    expect(h.usablCalls).toEqual([1, 2]);
    const report = JSON.parse(h.written.get(CALIBRATION_REPORT_PATH) ?? '{}') as {
      readers: Array<{ basis: string; files: Array<{ label: string; sha256: string }>; classes: Array<{ class: string; status: string; reference: string | null }> }>;
    };
    expect(report.readers).toHaveLength(1);
    expect(report.readers[0]?.basis).toBe('synthetic');
    expect(report.readers[0]?.files.map((file) => file.label)).toEqual(['run-1.json', 'run-2.json']);
    expect(report.readers[0]?.files[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.readers[0]?.classes.every((entry) => entry.reference === null)).toBe(true);
    const stopRole = report.readers[0]?.classes.find((entry) => entry.class === 'stop-role');
    expect(stopRole?.status).toBe('no-usabl-data');
    const summary = h.out.join('');
    expect(summary).toContain('SYNTHETIC DATA');
    for (const line of summary.split('\n').filter((entry) => /\d+ of \d+ cases/.test(entry))) {
      expect(line).toContain('synthetic, not a measurement');
    }
  });

  it('two runs on the same recorded corpus give the same numbers', async () => {
    const first = harness(files);
    const second = harness(files);
    expect(await runVerifyCalibration({ transcripts: ['run-1.json', 'run-2.json'], json: false }, first.ports)).toBe(0);
    expect(await runVerifyCalibration({ transcripts: ['run-1.json', 'run-2.json'], json: false }, second.ports)).toBe(0);
    expect(first.written.get(CALIBRATION_REPORT_PATH)).toBe(second.written.get(CALIBRATION_REPORT_PATH));
    expect(first.out.join('')).toBe(second.out.join(''));
  });

  it('prints the report itself with --json', async () => {
    const h = harness(files);
    expect(await runVerifyCalibration({ transcripts: ['run-1.json', 'run-2.json'], json: true }, h.ports)).toBe(0);
    expect(h.out.join('')).toBe(h.written.get(CALIBRATION_REPORT_PATH));
  });

  it('counts a fixture the reader file left out as missing, not as agreement', async () => {
    const h = harness({ 'run-1.json': syntheticFile(1, 'f14-icon-button-noname'), 'run-2.json': syntheticFile(2, 'f14-icon-button-noname') });
    expect(await runVerifyCalibration({ transcripts: ['run-1.json', 'run-2.json'], json: false }, h.ports)).toBe(0);
    const report = JSON.parse(h.written.get(CALIBRATION_REPORT_PATH) ?? '{}') as {
      readers: Array<{ classes: Array<{ class: string; readerMissing: number }> }>;
    };
    expect(report.readers[0]?.classes.find((entry) => entry.class === 'focus-name')?.readerMissing).toBe(2);
  });

  it('refuses a bad file by name and writes nothing', async () => {
    const h = harness({ 'bad.json': '{"schemaVersion":"nope"}' });
    expect(await runVerifyCalibration({ transcripts: ['bad.json'], json: false }, h.ports)).toBe(2);
    expect(h.err.join('')).toContain('bad.json');
    expect(h.written.size).toBe(0);
  });

  it('refuses files made for an earlier corpus with exit 2, names both corpora, and writes nothing', async () => {
    const old = { corpusVersion: 1, corpusHash: 'deadbeef'.repeat(8) };
    const h = harness({ 'run-1.json': syntheticFile(1, null, old), 'run-2.json': syntheticFile(2, null, old) });
    expect(await runVerifyCalibration({ transcripts: ['run-1.json', 'run-2.json'], json: false }, h.ports)).toBe(2);
    const text = h.err.join('');
    expect(text).toContain('run-1.json');
    expect(text).toContain('made for corpus version 1, hash deadbeefdead');
    expect(text).toContain(`the current corpus is version ${CALIBRATION_CORPUS_VERSION}, hash ${corpusHash(CALIBRATION_CORPUS).slice(0, 12)}`);
    expect(h.written.size).toBe(0);
    expect(h.usablCalls).toEqual([]);
  });

  it('refuses a missing file', async () => {
    const h = harness({});
    expect(await runVerifyCalibration({ transcripts: ['gone.json'], json: false }, h.ports)).toBe(2);
    expect(h.written.size).toBe(0);
  });

  it('says the corpus check and the two-run bound on recorded files rest on whoever made them', async () => {
    const h = harness(files);
    expect(await runVerifyCalibration({ transcripts: ['run-1.json', 'run-2.json'], json: false }, h.ports)).toBe(0);
    expect(h.out.join('')).toContain('the corpus check and the two-run bound rest on whoever made the files: they catch a mistake, not a forgery');
  });

  it('refuses two files with the same content apart from the run number, and writes nothing', async () => {
    const copy = JSON.parse(syntheticFile(1)) as Record<string, unknown>;
    copy.run = 2;
    // Key order and fixture order do not make a copy different.
    copy.fixtures = [...(copy.fixtures as unknown[])].reverse();
    const sorted = Object.fromEntries(Object.entries(copy).sort(([a], [b]) => (a < b ? -1 : 1)));
    const h = harness({ 'a.json': syntheticFile(1), 'b.json': JSON.stringify(sorted) });
    expect(await runVerifyCalibration({ transcripts: ['a.json', 'b.json'], json: false }, h.ports)).toBe(2);
    const text = h.err.join('');
    expect(text).toContain('b.json');
    expect(text).toContain('a.json');
    expect(text).toContain('apart from the run number');
    expect(h.written.size).toBe(0);
    expect(h.usablCalls).toEqual([]);
  });

  it('refuses more runs of one reader than the fixed number, and never drops one', async () => {
    const h = harness({ 'a.json': syntheticFile(1), 'b.json': syntheticFile(2), 'c.json': syntheticFile(3) });
    expect(await runVerifyCalibration({ transcripts: ['a.json', 'b.json', 'c.json'], json: false }, h.ports)).toBe(2);
    expect(h.err.join('')).toContain('at most 2 runs');
    expect(h.written.size).toBe(0);
    expect(h.usablCalls).toEqual([]);
  });

  it('refuses two files that claim the same run of the same reader', async () => {
    const h = harness({ 'a.json': syntheticFile(1), 'b.json': syntheticFile(1) });
    expect(await runVerifyCalibration({ transcripts: ['a.json', 'b.json'], json: false }, h.ports)).toBe(2);
    expect(h.written.size).toBe(0);
  });
});
