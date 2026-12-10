/**
 * Runs in a worker thread for the voice matching time test, so the test's own thread keeps a
 * deadline and can end a worker that a slow pattern holds. The test bundles this file and starts
 * it. For each request it times the voice lane and calibration's reading on one shape of text: ten
 * short texts, then one text ten times as long.
 */
import { parentPort } from 'node:worker_threads';
import { phrasePresent } from '../../src/measure/calibration/compare.js';
import { normalizeClauses, obligationSatisfied } from '../../src/voicing/normalize.js';

export interface TimeRequest {
  readonly required: string;
  readonly short: string;
  readonly long: string;
  readonly trials: number;
}

/** The fastest of the trials, in milliseconds, for ten short texts and for one long text. */
export interface ReadTimes {
  readonly tenShortMs: number;
  readonly oneLongMs: number;
}

export interface TimeReply {
  readonly lane: ReadTimes;
  readonly calibration: ReadTimes;
}

function fastestMs(trials: number, run: () => void): number {
  let fastest = Number.POSITIVE_INFINITY;
  for (let trial = 0; trial < trials; trial += 1) {
    const start = performance.now();
    run();
    fastest = Math.min(fastest, performance.now() - start);
  }
  return fastest;
}

function readTimes(request: TimeRequest, read: (text: string) => unknown): ReadTimes {
  // One read first, so the code is compiled before either time is taken.
  read(request.short);
  const tenShortMs = fastestMs(request.trials, () => {
    for (let piece = 0; piece < 10; piece += 1) read(request.short);
  });
  const oneLongMs = fastestMs(request.trials, () => read(request.long));
  return { tenShortMs, oneLongMs };
}

const port = parentPort;
if (port !== null) {
  port.on('message', (request: TimeRequest) => {
    const reply: TimeReply = {
      lane: readTimes(request, (text) => obligationSatisfied([request.required], [{ kind: 'live', text }])),
      calibration: readTimes(request, (text) => phrasePresent(normalizeClauses([text]), request.required)),
    };
    port.postMessage(reply);
  });
}
