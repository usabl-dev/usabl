/**
 * The voice lane and calibration read page text: the names a page gives its controls, its live
 * text, and a reader's transcript. Each must read it in time that grows with its length, on every
 * shape below, even when the shape is built to make a pattern read the same run again at each place
 * in it. Whoever controls the page chooses the text, so a pattern whose time grows with the square
 * of the text would let one page hold the voice lane for minutes.
 *
 * Each check compares one text of 1,000,000 characters with ten texts of 100,000 characters of the
 * same shape. Text read in time that grows with its length takes about the same time either way,
 * and text whose time grows with the square takes about ten times longer as one piece. That ratio
 * does not depend on how fast or how busy the machine is, so it is the real guard.
 *
 * A timer cannot fire while a pattern holds its thread, so each shape is timed in a worker thread
 * while this thread keeps a deadline. A shape that runs past it ends the worker and fails by name,
 * so a slow pattern fails the test instead of holding the run.
 */
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';
import type { TimeReply, TimeRequest } from '../support/voice-time-worker.js';

const WORKER_ENTRY = fileURLToPath(new URL('../support/voice-time-worker.ts', import.meta.url));

// Characters written as code points so the test reads the same in any editor.
const EN_DASH = String.fromCodePoint(0x2013);
const EM_DASH = String.fromCodePoint(0x2014);
const ELLIPSIS = String.fromCodePoint(0x2026);
const NBSP = String.fromCodePoint(0xa0);
const RIGHT_DOUBLE_QUOTE = String.fromCodePoint(0x201d);
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);
const SOFT_HYPHEN = String.fromCodePoint(0xad);
// "Delete" in Han characters. Each place in a run of them is a word edge, so it matches there.
const DELETE_IN_HAN = String.fromCodePoint(0x524a, 0x9664);

/** The unit repeated to the given length. */
function fill(unit: string, length: number): string {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, Math.ceil(length));
}

type Shape = readonly [name: string, required: string, build: (length: number) => string];

// Each shape the voice lane has to stay linear on. A long run of closing brackets or of white space
// made the old clause pattern read the rest of the run at each place in it. A clause that holds the
// required word many times made the old negation rule read the clause up to each match, and many
// clauses made it read every clause start before each match.
const SHAPES: readonly Shape[] = [
  ['a run of closing brackets', 'saved', (length) => `Saved ${fill(')', length)} x`],
  ['a run of closing quotes after a mark, with no white space after it', 'saved', (length) => `Saved.${fill(`"${RIGHT_DOUBLE_QUOTE}`, length)}x`],
  ['a run of spaces', 'saved', (length) => `Saved${fill(' ', length)}x`],
  ['a run of mixed white space', 'saved', (length) => `Saved${fill(` \t\n${NBSP}`, length)}x`],
  ['a long run of spaces on each side of one dash', 'saved', (length) => `Not${fill(' ', length / 2)}${EN_DASH}${fill(' ', length / 2)}saved`],
  ['a long run of spaces before a dash with no space after it', 'saved', (length) => `Saved${fill(' ', length)}-x`],
  ['many spaced dashes', 'saved', (length) => `Not ${fill(` - ${EN_DASH} ${EM_DASH}`, length)} saved`],
  ['a run of ellipses', 'saved', (length) => `Saved ${fill(ELLIPSIS, length)} x`],
  ['an ellipsis, then a run of closing brackets', 'saved', (length) => `Saved${ELLIPSIS}${fill(')', length)}x`],
  ['many ellipses with spaces', 'saved', (length) => `Not ${fill(`${ELLIPSIS} `, length)}saved`],
  ['a negated required word many times in one clause', 'saved', (length) => fill('not saved ', length)],
  ['a negated required word many times in short clauses', 'saved', (length) => fill('Not saved. ', length)],
  [
    'a negating word before a long run of a script written without spaces',
    DELETE_IN_HAN,
    (length) => `not ${fill(DELETE_IN_HAN, length)}`,
  ],
  // The other patterns that read page text: the negating prefix, the invisible characters, and the
  // punctuation that normalizing turns into a space.
  ['negating prefixes joined by hyphens', 'checked', (length) => fill('un-non-', length)],
  ['invisible characters between letters', 'saved', (length) => `Saved ${fill(`s${ZERO_WIDTH_SPACE}${SOFT_HYPHEN}`, length)}`],
  ['a run of punctuation', 'saved', (length) => `Saved ${fill('#%&*', length)} x`],
];

// The mixed text puts the shapes last first, so the voice lane reads every negated match before the
// first match that counts.
const ALL_SHAPES: readonly Shape[] = [
  ...SHAPES,
  [
    'every shape above, one after another',
    'saved',
    (length) => [...SHAPES].reverse().map(([, , shape]) => shape(length / SHAPES.length)).join(' '),
  ],
];

const SHORT_LENGTH = 100_000;
const LONG_LENGTH = SHORT_LENGTH * 10;
const TRIALS = 3;

// Linear reading measures a ratio near 1, and reading whose time grows with the square near 10. The
// scrub time test chose 4 for the same comparison, from ratios seen up to 1.9 under a load above 20.
const MAX_GROWTH_RATIO = 4;

// Each shape, both readings, all trials, took 0.5 to 18.5 seconds under loads from 7 to 26 on eight
// cores. The shapes with many short clauses take longest. With the old clause pattern and negation
// rule, 10 shapes did not finish in 60 seconds or more, and one more grew 8.9 times. The deadline is
// about six times the slowest shape. It only stops a slow pattern from holding the run; the growth
// ratio is the real guard.
const SHAPE_DEADLINE_MS = 120_000;

let workerCode = '';

beforeAll(async () => {
  const bundled = await build({
    entryPoints: [WORKER_ENTRY],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
    logLevel: 'silent',
  });
  workerCode = bundled.outputFiles[0]?.text ?? '';
}, 60_000);

/** Times one shape in a new worker thread. Null when the worker did not answer by the deadline. */
async function timeInWorker(request: TimeRequest): Promise<TimeReply | null> {
  const worker = new Worker(workerCode, { eval: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<TimeReply | null>((resolve, reject) => {
      timer = setTimeout(() => resolve(null), SHAPE_DEADLINE_MS);
      worker.once('message', (reply: TimeReply) => resolve(reply));
      worker.once('error', reject);
      worker.postMessage(request);
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

describe('voice matching time on page text built to be slow', () => {
  it('bundles the worker', () => {
    expect(workerCode.length).toBeGreaterThan(0);
  });

  // The test limit only backs up the deadline, which decides the outcome.
  it.each(ALL_SHAPES)(
    'reads %s in time that grows with its length',
    async (name, required, shape) => {
      const short = shape(SHORT_LENGTH);
      const long = shape(LONG_LENGTH);
      expect(long.length).toBeGreaterThanOrEqual(LONG_LENGTH);
      const reply = await timeInWorker({ required, short, long, trials: TRIALS });
      expect(reply, `${name}: no answer within ${SHAPE_DEADLINE_MS} ms`).not.toBeNull();
      for (const [reading, times] of Object.entries(reply ?? {})) {
        expect(times.oneLongMs / times.tenShortMs, `${name}, ${reading}`).toBeLessThan(MAX_GROWTH_RATIO);
      }
    },
    SHAPE_DEADLINE_MS + 30_000,
  );
});
