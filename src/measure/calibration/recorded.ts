/**
 * A capture recorded to a file: one run of one reader over the corpus. The file is untrusted
 * input. It is checked against the corpus, and every string in it is data, never instructions.
 *
 * A file says what its words are. `synthetic` is written by hand or by a test and measures no
 * screen reader. `reader` claims a real screen reader run, so it must name the reader version,
 * the speech-dispatcher version (null when there was none), when it ran, and the machine. usabl's
 * own side is never read from a file: it is always captured live.
 *
 * A file names the corpus it was made for, by version and hash. A file that names another corpus,
 * or none, is refused, so a capture taken on older pages by mistake is not scored. The check rests
 * on whoever made the file: it catches a mistake, not a forgery. A file with the current version
 * and hash typed in is scored, whatever pages it was captured on.
 *
 * Measurement only. Nothing on the run or gate path imports this module.
 */
import { createHash } from 'node:crypto';
import { CALIBRATION_CORPUS_VERSION, corpusHash, type CorpusFixture } from './corpus.js';
import type { Capture, CapturedFixture, CapturedStep, CaptureEnvironment } from './source.js';

export const CAPTURE_FILE_SCHEMA = 'usabl.calibration-capture.v1';

const READER_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_TEXT = 2000;
const MAX_UTTERANCES = 500;

export type ParsedCapture = { ok: true; capture: Capture; run: number; capturedAt: string | null } | { ok: false; message: string };

class Refusal extends Error {}

function refuse(message: string): never {
  throw new Refusal(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableString(value: unknown, field: string, max = 200): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > max) refuse(`${field} must be a short string or null`);
  return value;
}

function nullableNumber(value: unknown, field: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) refuse(`${field} must be a number of zero or more, or null`);
  return value;
}

function environmentOf(value: unknown): CaptureEnvironment {
  if (!isRecord(value)) refuse('environment must be an object');
  return {
    os: nullableString(value.os, 'environment.os'),
    browser: nullableString(value.browser, 'environment.browser'),
    readerSettings: nullableString(value.readerSettings, 'environment.readerSettings'),
    loadAverage: nullableNumber(value.loadAverage, 'environment.loadAverage'),
  };
}

function stepOf(value: unknown, fixture: CorpusFixture): CapturedStep {
  if (!isRecord(value)) refuse(`a step of ${fixture.id} must be an object`);
  if ('rules' in value || 'undecided' in value) refuse('a recorded reader step carries no rule outcomes or undecided marks; those come from usabl only');
  const step = value.step;
  if (typeof step !== 'number' || !Number.isInteger(step) || step < 0 || step >= fixture.steps.length) {
    refuse(`fixture ${fixture.id} has steps 0 to ${fixture.steps.length - 1}`);
  }
  if (!Array.isArray(value.utterances) || value.utterances.length > MAX_UTTERANCES) {
    refuse(`utterances of ${fixture.id} step ${step} must be a list of at most ${MAX_UTTERANCES}`);
  }
  const utterances = value.utterances.map((utterance) => {
    if (!isRecord(utterance) || typeof utterance.text !== 'string' || utterance.text.length > MAX_TEXT) {
      refuse(`each utterance of ${fixture.id} step ${step} needs text of at most ${MAX_TEXT} characters`);
    }
    return { text: utterance.text, atMs: nullableNumber(utterance.atMs, 'atMs') };
  });
  return { step, utterances, windowEndMs: nullableNumber(value.windowEndMs, 'windowEndMs') };
}

// The full SHA-256. A shorter hash would reach the comparison and name the same corpus twice.
const HEX_HASH = /^[0-9a-f]{64}$/;

/** Refuses a file made for a corpus other than this one, and says which corpus each is. */
function checkCorpus(body: Record<string, unknown>, corpus: readonly CorpusFixture[]): void {
  const hash = corpusHash(corpus);
  const current = `the current corpus is version ${CALIBRATION_CORPUS_VERSION}, hash ${hash.slice(0, 12)}`;
  const version = body.corpusVersion;
  const named = body.corpusHash;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || typeof named !== 'string') {
    refuse(
      `the file does not name the corpus it was made for (corpusVersion, a whole number, and corpusHash, the corpus SHA-256 in hex), and ${current}. ` +
        'Capture again on the current corpus',
    );
  }
  if (!HEX_HASH.test(named)) {
    // The value is not repeated: it is untrusted text and may not be a hash at all.
    refuse(`the file's corpusHash is malformed: it must be the corpus SHA-256 as 64 lowercase hex characters, and ${current}. Capture again on the current corpus`);
  }
  if (version !== CALIBRATION_CORPUS_VERSION || named !== hash) {
    refuse(
      `the file was made for corpus version ${version}, hash ${named.slice(0, 12)}, and ${current}. ` +
        'A file made for another corpus is not scored against this one. Capture again on the current corpus',
    );
  }
}

function fixturesOf(value: unknown, corpus: readonly CorpusFixture[]): CapturedFixture[] {
  if (!Array.isArray(value)) refuse('fixtures must be a list');
  const byId = new Map(corpus.map((fixture) => [fixture.id, fixture]));
  const seen = new Set<string>();
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.fixtureId !== 'string') refuse('each fixture needs a fixtureId');
    const fixture = byId.get(entry.fixtureId);
    if (fixture === undefined) refuse('a fixtureId is not in the calibration corpus');
    if (seen.has(fixture.id)) refuse(`fixture ${fixture.id} appears twice`);
    seen.add(fixture.id);
    if (!Array.isArray(entry.steps)) refuse(`steps of ${fixture.id} must be a list`);
    const steps = entry.steps.map((step) => stepOf(step, fixture));
    if (new Set(steps.map((step) => step.step)).size !== steps.length) refuse(`fixture ${fixture.id} repeats a step`);
    const failed = entry.failed === undefined ? undefined : nullableString(entry.failed, 'failed', MAX_TEXT);
    return { fixtureId: fixture.id, steps, ...(failed === undefined || failed === null ? {} : { failed }) };
  });
}

/**
 * What a parsed file says, apart from its run number, in a fixed order: fixtures by id and steps by
 * index. Two files with the same key are one run copied, never two runs.
 */
export function captureContentKey(parsed: Extract<ParsedCapture, { ok: true }>): string {
  const fixtures = [...parsed.capture.fixtures]
    .sort((a, b) => (a.fixtureId < b.fixtureId ? -1 : a.fixtureId > b.fixtureId ? 1 : 0))
    .map((fixture) => ({ ...fixture, steps: [...fixture.steps].sort((a, b) => a.step - b.step) }));
  return createHash('sha256')
    .update(JSON.stringify({ capturedAt: parsed.capturedAt, capture: { ...parsed.capture, fixtures } }))
    .digest('hex');
}

/** Reads one recorded capture file. Never throws; a bad file is a refusal with a reason. */
export function parseRecordedCapture(text: string, corpus: readonly CorpusFixture[]): ParsedCapture {
  try {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      refuse('the file is not JSON');
    }
    if (!isRecord(body)) refuse('the file must hold one JSON object');
    if (body.schemaVersion !== CAPTURE_FILE_SCHEMA) refuse(`schemaVersion must be ${CAPTURE_FILE_SCHEMA}`);
    checkCorpus(body, corpus);
    if (body.basis !== 'reader' && body.basis !== 'synthetic') {
      refuse('basis must be "reader" or "synthetic"; usabl\'s own side is always captured live, never read from a file');
    }
    const basis = body.basis;
    if (!isRecord(body.reader) || typeof body.reader.name !== 'string' || !READER_NAME.test(body.reader.name) || body.reader.name === 'usabl') {
      refuse('reader.name must be a lowercase id such as orca, and not usabl');
    }
    const reader = { name: body.reader.name, version: nullableString(body.reader.version, 'reader.version') };
    if (!('speechDispatcher' in body)) refuse('speechDispatcher must be present: the version, or null when there was none');
    const speechDispatcher = nullableString(body.speechDispatcher, 'speechDispatcher');
    const capturedAt = nullableString(body.capturedAt, 'capturedAt');
    const run = body.run;
    if (run !== 1 && run !== 2) refuse('run must be 1 or 2: a reader takes at most 2 runs');
    const environment = environmentOf(body.environment);
    if (basis === 'reader') {
      // A real capture must say what was measured, or it cannot back anything.
      if (reader.version === null) refuse('a reader capture must name the reader version');
      if (capturedAt === null) refuse('a reader capture must say when it ran');
      if (environment.os === null || environment.browser === null) refuse('a reader capture must name the operating system and the browser');
    }
    return { ok: true, run, capturedAt, capture: { reader, speechDispatcher, basis, environment, fixtures: fixturesOf(body.fixtures, corpus) } };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, message: error.message };
    throw error;
  }
}
