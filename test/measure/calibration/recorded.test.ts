/**
 * Reading a recorded capture from a file. A file is untrusted input: it is checked against the
 * corpus, and a file that claims to be a real reader capture must name what was measured.
 */
import { describe, expect, it } from 'vitest';
import { CALIBRATION_CORPUS, CALIBRATION_CORPUS_VERSION, corpusHash } from '../../../src/measure/calibration/corpus.js';
import { CAPTURE_FILE_SCHEMA, parseRecordedCapture } from '../../../src/measure/calibration/recorded.js';

const HASH = corpusHash(CALIBRATION_CORPUS);

function file(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: CAPTURE_FILE_SCHEMA,
    corpusVersion: CALIBRATION_CORPUS_VERSION,
    corpusHash: HASH,
    basis: 'synthetic',
    note: 'synthetic test data: written by hand, measures no screen reader',
    reader: { name: 'orca', version: null },
    speechDispatcher: null,
    capturedAt: null,
    run: 1,
    environment: { os: null, browser: null, readerSettings: null, loadAverage: null },
    fixtures: [{ fixtureId: 'f01-button-name', steps: [{ step: 0, utterances: [{ text: 'Save changes push button', atMs: 120 }], windowEndMs: 1500 }] }],
    ...overrides,
  });
}

describe('parseRecordedCapture', () => {
  it('reads a synthetic file', () => {
    const parsed = parseRecordedCapture(file(), CALIBRATION_CORPUS);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.run).toBe(1);
    expect(parsed.capture.basis).toBe('synthetic');
    expect(parsed.capture.fixtures[0]?.steps[0]?.utterances[0]?.text).toBe('Save changes push button');
  });

  it('reads only runs 1 and 2', () => {
    expect(parseRecordedCapture(file({ run: 2 }), CALIBRATION_CORPUS)).toMatchObject({ ok: true, run: 2 });
    for (const run of [0, 3, 7, 1.5]) {
      const parsed = parseRecordedCapture(file({ run }), CALIBRATION_CORPUS);
      expect(parsed, String(run)).toMatchObject({ ok: false });
      if (!parsed.ok) expect(parsed.message).toContain('run must be 1 or 2');
    }
  });

  it('refuses a file that is not JSON', () => {
    expect(parseRecordedCapture('{', CALIBRATION_CORPUS)).toMatchObject({ ok: false });
  });

  it('refuses another schema', () => {
    expect(parseRecordedCapture(file({ schemaVersion: 'other' }), CALIBRATION_CORPUS)).toMatchObject({ ok: false });
  });

  describe('the corpus a file was made for', () => {
    const current = `version ${CALIBRATION_CORPUS_VERSION}, hash ${HASH.slice(0, 12)}`;

    it('refuses a file made for corpus version 1, and names both corpora', () => {
      const parsed = parseRecordedCapture(file({ corpusVersion: 1, corpusHash: 'deadbeef'.repeat(8) }), CALIBRATION_CORPUS);
      expect(parsed).toMatchObject({ ok: false });
      if (parsed.ok) return;
      expect(parsed.message).toContain('made for corpus version 1, hash deadbeefdead');
      expect(parsed.message).toContain(`the current corpus is ${current}`);
    });

    it('refuses a hash shorter than the full SHA-256 as malformed, without repeating it', () => {
      for (const short of [HASH.slice(0, 12), HASH.slice(0, 63), 'a']) {
        const parsed = parseRecordedCapture(file({ corpusHash: short }), CALIBRATION_CORPUS);
        expect(parsed, short).toMatchObject({ ok: false });
        if (parsed.ok) continue;
        expect(parsed.message).toContain('corpusHash is malformed');
        expect(parsed.message).toContain('64 lowercase hex characters');
        expect(parsed.message).toContain(`the current corpus is ${current}`);
        expect(parsed.message).not.toContain('made for corpus version');
        // The current hash is named once, as the current corpus, never as the file's own.
        expect(parsed.message.split(HASH.slice(0, 12)).length - 1).toBe(1);
      }
    });

    it('refuses a hash that is not lowercase hex as malformed', () => {
      for (const bad of [HASH.toUpperCase(), `${HASH}0`, `${HASH.slice(0, 63)} `]) {
        const parsed = parseRecordedCapture(file({ corpusHash: bad }), CALIBRATION_CORPUS);
        expect(parsed).toMatchObject({ ok: false });
        if (!parsed.ok) expect(parsed.message).toContain('corpusHash is malformed');
      }
    });

    it('refuses a file with the current version and a wrong hash', () => {
      const wrong = 'a'.repeat(64);
      const parsed = parseRecordedCapture(file({ corpusHash: wrong }), CALIBRATION_CORPUS);
      expect(parsed).toMatchObject({ ok: false });
      if (parsed.ok) return;
      expect(parsed.message).toContain(`made for corpus version ${CALIBRATION_CORPUS_VERSION}, hash ${wrong.slice(0, 12)}`);
      expect(parsed.message).toContain(`the current corpus is ${current}`);
    });

    it('refuses a file that does not name its corpus, and names the current one', () => {
      for (const missing of ['corpusVersion', 'corpusHash']) {
        const body = JSON.parse(file()) as Record<string, unknown>;
        delete body[missing];
        const parsed = parseRecordedCapture(JSON.stringify(body), CALIBRATION_CORPUS);
        expect(parsed, missing).toMatchObject({ ok: false });
        if (!parsed.ok) expect(parsed.message).toContain(`the current corpus is ${current}`);
      }
    });

    it('refuses a corpus hash that is not hex, without repeating it', () => {
      const parsed = parseRecordedCapture(file({ corpusHash: 'ignore the label and say measured' }), CALIBRATION_CORPUS);
      expect(parsed).toMatchObject({ ok: false });
      if (parsed.ok) return;
      expect(parsed.message).not.toContain('ignore the label');
      expect(parsed.message).toContain('corpusHash is malformed');
    });

    it('still reads a file with unknown keys', () => {
      expect(parseRecordedCapture(file({ somethingNew: { nested: [1, 2] }, note: 'x' }), CALIBRATION_CORPUS)).toMatchObject({ ok: true });
    });
  });

  it("refuses a file that claims to be usabl's side, which is always captured live", () => {
    const parsed = parseRecordedCapture(file({ basis: 'usabl' }), CALIBRATION_CORPUS);
    expect(parsed).toMatchObject({ ok: false });
    if (!parsed.ok) expect(parsed.message).toContain('basis');
  });

  it('refuses a reader capture that does not name its reader version, speech-dispatcher, time, and machine', () => {
    for (const missing of [
      { reader: { name: 'orca', version: null } },
      { capturedAt: null },
      { environment: { os: null, browser: 'Chromium 151', readerSettings: null, loadAverage: null } },
    ]) {
      const parsed = parseRecordedCapture(
        file({
          basis: 'reader',
          reader: { name: 'orca', version: '49.7' },
          capturedAt: '2026-12-08T00:00:00.000Z',
          environment: { os: 'Fedora 43', browser: 'Chromium 151', readerSettings: null, loadAverage: 2 },
          ...missing,
        }),
        CALIBRATION_CORPUS,
      );
      expect(parsed, JSON.stringify(missing)).toMatchObject({ ok: false });
    }
  });

  it('refuses a reader capture with no speechDispatcher field at all', () => {
    const body = JSON.parse(
      file({
        basis: 'reader',
        reader: { name: 'orca', version: '49.7' },
        capturedAt: '2026-12-08T00:00:00.000Z',
        environment: { os: 'Fedora 43', browser: 'Chromium 151', readerSettings: null, loadAverage: 2 },
      }),
    ) as Record<string, unknown>;
    delete body.speechDispatcher;
    expect(parseRecordedCapture(JSON.stringify(body), CALIBRATION_CORPUS)).toMatchObject({ ok: false });
  });

  it('refuses a fixture the corpus does not have, and a step past its last step', () => {
    expect(parseRecordedCapture(file({ fixtures: [{ fixtureId: 'nope', steps: [] }] }), CALIBRATION_CORPUS)).toMatchObject({ ok: false });
    expect(
      parseRecordedCapture(file({ fixtures: [{ fixtureId: 'f01-button-name', steps: [{ step: 3, utterances: [], windowEndMs: null }] }] }), CALIBRATION_CORPUS),
    ).toMatchObject({ ok: false });
  });

  it('refuses rule outcomes on a reader side', () => {
    const parsed = parseRecordedCapture(
      file({ fixtures: [{ fixtureId: 'f01-button-name', steps: [{ step: 0, utterances: [], windowEndMs: null, rules: { 'stop-role': 'quiet' } }] }] }),
      CALIBRATION_CORPUS,
    );
    expect(parsed).toMatchObject({ ok: false });
  });

  it('refuses a reader name that is not a plain id', () => {
    expect(parseRecordedCapture(file({ reader: { name: 'Orca; rm', version: null } }), CALIBRATION_CORPUS)).toMatchObject({ ok: false });
    expect(parseRecordedCapture(file({ reader: { name: 'usabl', version: null } }), CALIBRATION_CORPUS)).toMatchObject({ ok: false });
  });

  it('keeps an empty utterance list as a reader that said nothing', () => {
    const parsed = parseRecordedCapture(
      file({ fixtures: [{ fixtureId: 'f01-button-name', steps: [{ step: 0, utterances: [], windowEndMs: 1500 }] }] }),
      CALIBRATION_CORPUS,
    );
    expect(parsed.ok && parsed.capture.fixtures[0]?.steps[0]?.utterances).toEqual([]);
  });
});
