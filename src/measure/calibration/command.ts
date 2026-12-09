/**
 * `usabl verify calibration`: compares usabl's transcript of the calibration corpus with what
 * screen readers said on the same pages, and writes the agreement report.
 *
 * Reader words come from live sources (Orca, and later NVDA and VoiceOver) and from recorded
 * capture files named with --transcripts. With no reader words at all it says so, writes nothing,
 * claims no agreement, and exits 3 without starting a browser. It exits 0 when it wrote the
 * report, 2 for a bad file or option, and 4 when it could not run. It mints no verdict and no
 * receipt.
 */
import { createHash } from 'node:crypto';
import { openRegularFile } from '../../deps/regular-file.js';
import { scrubString } from '../../surfaces/scrub.js';
import { CALIBRATION_CORPUS } from './corpus.js';
import { captureContentKey, parseRecordedCapture } from './recorded.js';
import {
  buildCalibrationReport,
  CALIBRATION_REPORT_PATH,
  CALIBRATION_RUNS,
  formatCalibrationSummary,
  serializeCalibrationReport,
  type CalibrationInput,
  type ReaderInput,
} from './report.js';
import type { Capture, CaptureSource } from './source.js';

export { CALIBRATION_RUNS };
export const MAX_CAPTURE_FILE_BYTES = 5 * 1024 * 1024;

/**
 * Reads one capture file. A named pipe or a device is refused at once, so it cannot block the
 * command or fill memory, and a file over the size limit is refused before it is read.
 */
export async function readCaptureFile(path: string): Promise<string> {
  const handle = await openRegularFile(path);
  try {
    const { size } = await handle.stat();
    if (size > MAX_CAPTURE_FILE_BYTES) {
      throw new Error(`the file is larger than ${MAX_CAPTURE_FILE_BYTES} bytes`);
    }
    return (await handle.readFile()).toString('utf8');
  } finally {
    await handle.close();
  }
}

export interface VerifyCalibrationOptions {
  transcripts: readonly string[] | null;
  json: boolean;
}

export interface VerifyCalibrationPorts {
  now(): string;
  engineVersion(): Promise<string>;
  readFile(path: string): Promise<string>;
  // The live reader sources for this machine. A source that cannot run says why.
  readerSources(): CaptureSource[];
  // usabl's own side. Built only once there are reader words to compare with.
  usablSource(): CaptureSource;
  writeReport(path: string, text: string): Promise<void>;
  stdout(text: string): void;
  stderr(text: string): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error);
}

function readerKey(capture: Capture): string {
  return JSON.stringify([capture.reader.name, capture.reader.version, capture.basis, capture.speechDispatcher]);
}

type Loaded = { ok: true; readers: ReaderInput[] } | { ok: false; message: string };

async function loadRecorded(paths: readonly string[], ports: VerifyCalibrationPorts): Promise<Loaded> {
  const groups = new Map<string, Array<{ run: number; capture: Capture; label: string; sha256: string }>>();
  // A file with the same content as another apart from its run number is one run copied, not a
  // second run, so it would make the two-run bound pass on nothing.
  const contents = new Map<string, string>();
  for (const path of paths) {
    let text: string;
    try {
      text = await ports.readFile(path);
    } catch (error) {
      return { ok: false, message: `${path}: could not read the file: ${errorMessage(error)}` };
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_CAPTURE_FILE_BYTES) {
      return { ok: false, message: `${path}: the file is larger than ${MAX_CAPTURE_FILE_BYTES} bytes` };
    }
    const parsed = parseRecordedCapture(text, CALIBRATION_CORPUS);
    if (!parsed.ok) {
      return { ok: false, message: `${path}: ${parsed.message}` };
    }
    const key = readerKey(parsed.capture);
    const group = groups.get(key) ?? [];
    if (group.some((entry) => entry.run === parsed.run)) {
      return { ok: false, message: `${path}: another file already holds run ${parsed.run} of this reader` };
    }
    if (group.length >= CALIBRATION_RUNS) {
      // A run left out could be the one that disagrees, so a third run is refused, never dropped.
      return { ok: false, message: `${path}: a reader takes at most ${CALIBRATION_RUNS} runs, and this is one more` };
    }
    const content = captureContentKey(parsed);
    const copied = contents.get(content);
    if (copied !== undefined) {
      return { ok: false, message: `${path}: holds the same capture as ${copied} apart from the run number, so it is not a second run` };
    }
    contents.set(content, path);
    group.push({ run: parsed.run, capture: parsed.capture, label: path, sha256: createHash('sha256').update(text).digest('hex') });
    groups.set(key, group);
  }
  const readers = [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, group]) => {
      const runs = [...group].sort((a, b) => a.run - b.run);
      return {
        origin: 'recorded' as const,
        files: runs.map((entry) => ({ label: entry.label, sha256: entry.sha256 })),
        runs: runs.map((entry) => entry.capture),
      };
    });
  return { ok: true, readers };
}

export async function runVerifyCalibration(options: VerifyCalibrationOptions, ports: VerifyCalibrationPorts): Promise<number> {
  const loaded = await loadRecorded(options.transcripts ?? [], ports);
  if (!loaded.ok) {
    ports.stderr(`usabl: ${scrubString(loaded.message)}. No report was written.\n`);
    return 2;
  }
  const readers: ReaderInput[] = [...loaded.readers];
  const unavailable: CalibrationInput['unavailable'] = [];

  try {
    for (const source of ports.readerSources()) {
      const runs: Capture[] = [];
      for (let run = 1; run <= CALIBRATION_RUNS; run += 1) {
        const outcome = await source.capture(CALIBRATION_CORPUS, run);
        if (outcome.kind === 'unavailable') {
          const detail = run === 1 ? outcome.detail : `run ${run} of ${CALIBRATION_RUNS}: ${outcome.detail}`;
          unavailable.push({ source: source.id, reason: outcome.reason, detail: scrubString(detail) });
          break;
        }
        runs.push(outcome.capture);
      }
      if (runs.length > 0) readers.push({ origin: 'live', files: [], runs });
    }

    if (readers.length === 0) {
      const lines = ['usabl: No screen reader capture is available, so no agreement was measured and no report was written.'];
      for (const entry of unavailable) lines.push(`  ${entry.source}: ${entry.reason.replace(/-/g, ' ')}: ${entry.detail}`);
      lines.push('  To compare recorded captures, pass them with --transcripts <file> [<file> ...].');
      ports.stderr(`${lines.map(scrubString).join('\n')}\n`);
      return 3;
    }

    const usabl = ports.usablSource();
    const usablRuns: Capture[] = [];
    for (let run = 1; run <= CALIBRATION_RUNS; run += 1) {
      const outcome = await usabl.capture(CALIBRATION_CORPUS, run);
      if (outcome.kind === 'unavailable') {
        ports.stderr(`usabl: verify calibration could not capture usabl's own side, so no report was written: ${scrubString(outcome.detail)}\n`);
        return 4;
      }
      usablRuns.push(outcome.capture);
    }

    const report = buildCalibrationReport({
      date: ports.now(),
      engineVersion: await ports.engineVersion(),
      corpus: CALIBRATION_CORPUS,
      usablRuns,
      readers,
      unavailable,
    });
    const text = serializeCalibrationReport(report);
    await ports.writeReport(CALIBRATION_REPORT_PATH, text);
    ports.stdout(options.json ? text : formatCalibrationSummary(report, CALIBRATION_REPORT_PATH));
    return 0;
  } catch (error) {
    ports.stderr(`usabl: verify calibration could not run, so no report was written: ${scrubString(errorMessage(error))}\n`);
    return 4;
  }
}
