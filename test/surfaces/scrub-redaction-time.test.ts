/**
 * The time to scrub page text grows in proportion to its length on each shape below, even when the
 * text is dense with credential-shaped strings or with near misses built to make a pattern or the
 * URL search read the same run again and again. Page text is chosen by whoever controls the page,
 * so a pattern whose cost grows with the square of the text would let one page stall a scan.
 *
 * Each check compares one long text with ten short pieces that add up to the same length. Text
 * scrubbed in proportion to its length takes about the same time either way, and text whose cost
 * grows with the square takes about ten times longer as one piece. That ratio does not depend on
 * how fast or how busy the machine is, so it is the real guard. The one wall-clock limit below is
 * a backstop set far above the measured time.
 *
 * Each timing runs in a worker thread, and the test waits for it with a deadline. A scrub is
 * synchronous, so a scrub whose cost grew with the square of a megabyte text would otherwise hold
 * the test's own thread for many minutes, past every test timeout, and the run would end with a
 * job time limit instead of a failure that names the shape. The texts and the timings themselves
 * are in test/support/scrub-timing.ts.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DENSE_PAGE,
  SCRUBS,
  SHORT_PARAMETERS,
  TIMING_WORKER,
  type ScrubName,
  type TimingAnswer,
  type TimingRequest,
} from '../support/scrub-timing.js';

// Linear scrubbing measures a ratio near 1. The old JWT search measured 11.2 and the old URL search
// 10.5. Under a load above 20 on eight cores the linear ratio was seen as high as 1.9, so 4 leaves
// room on both sides.
const MAX_GROWTH_RATIO = 4;

// The dense 1 MB page below took 0.6 to 0.9 s through scrubString under a load of 11 to 19 on eight
// cores, and 1.2 to 1.9 s under a load of 34. With the quoted value and URL parameter shapes added,
// it took 0.8 to 1.8 s under a load of 27 to 30, and with the runs of escaped marks and short
// parameters added, 0.8 s under a load of 17. Ten seconds is about five times the slowest.
// The limit only catches a gross regression; the growth ratio is the real guard.
const DENSE_PAGE_LIMIT_MS = 10_000;

// How long one timing may run in its worker before the test fails with its name. The longest
// timing, one megabyte of short parameters against ten 100 KB pieces, three times each, took 6 s
// under a load of 17. A cost that grows with the square of the text takes minutes.
const TIMING_DEADLINE_MS = 90_000;

// Generous on purpose: the deadline above and the limits decide the outcome, never the test
// timeout. Each test makes many timings, and each one has its own deadline.
const TIME_BUDGET_MS = 900_000;

let work = '';
let workerFile = '';

// The worker runs the timings from a bundle of the support file, built with the package's own
// build tool, because a worker thread cannot load TypeScript the way the test runner does.
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'usabl-scrub-timing-'));
  const { build } = await import('tsup');
  await build({
    entry: { 'scrub-timing': fileURLToPath(new URL('../support/scrub-timing.ts', import.meta.url)) },
    outDir: work,
    format: ['esm'],
    outExtension: () => ({ js: '.mjs' }),
    target: 'node22',
    dts: false,
    clean: false,
    silent: true,
    config: false,
  });
  workerFile = join(work, 'scrub-timing.mjs');
}, 120_000);

afterAll(async () => {
  if (work.length > 0) await rm(work, { recursive: true, force: true });
});

/** A worker that runs one timing at a time, each with a deadline. */
class TimingWorker {
  private readonly worker = new Worker(workerFile, { workerData: { role: TIMING_WORKER } });

  run(request: TimingRequest, label: string): Promise<TimingAnswer> {
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        this.worker.off('message', onMessage);
        this.worker.off('error', onError);
        this.worker.off('exit', onExit);
      };
      const onMessage = (answer: TimingAnswer): void => {
        done();
        resolve(answer);
      };
      const onError = (error: Error): void => {
        done();
        reject(new Error(`${label}: the timing worker failed: ${error.message}`));
      };
      const onExit = (code: number): void => {
        done();
        reject(new Error(`${label}: the timing worker ended with code ${code} before it answered`));
      };
      const timer = setTimeout(() => {
        done();
        void this.worker.terminate();
        reject(new Error(`${label}: the scrub did not finish within ${TIMING_DEADLINE_MS / 1000} s, so its time does not grow in proportion to the text`));
      }, TIMING_DEADLINE_MS);
      this.worker.on('message', onMessage);
      this.worker.on('error', onError);
      this.worker.on('exit', onExit);
      this.worker.postMessage(request);
    });
  }

  async ratio(scrub: ScrubName, text: string, shortLength: number): Promise<number> {
    const label = `${scrub}: ${text}, one ${shortLength * 10} character text against ten of ${shortLength}`;
    const answer = await this.run({ kind: 'ratio', scrub, text, shortLength, trials: 3 }, label);
    return answer.value;
  }

  stop(): Promise<number> {
    return this.worker.terminate();
  }
}

describe('scrub time on credential-dense text', () => {
  it('grows in proportion to the text for every shape and every scrub page text reaches', { timeout: TIME_BUDGET_MS }, async () => {
    const worker = new TimingWorker();
    try {
      for (const [scrubName, , shapes] of SCRUBS) {
        await worker.run({ kind: 'time', text: DENSE_PAGE, length: 10_000, trials: 1 }, `${scrubName}: warm up`);
        for (const [name] of shapes) {
          expect(await worker.ratio(scrubName, name, 10_000), `${scrubName}: ${name}`).toBeLessThan(MAX_GROWTH_RATIO);
        }
      }
    } finally {
      await worker.stop();
    }
  });

  it('scrubs a dense 1 MB page within the limit, in proportion to its length', { timeout: TIME_BUDGET_MS }, async () => {
    const worker = new TimingWorker();
    try {
      // The ratio at 100 KB first, so a cost that grows with the square fails here, by name,
      // before the megabyte page is scrubbed at all.
      expect(await worker.ratio('scrubString', DENSE_PAGE, 10_000), 'the dense page at 100 KB').toBeLessThan(MAX_GROWTH_RATIO);

      const answer = await worker.run({ kind: 'time', text: DENSE_PAGE, length: 1_000_000, trials: 3 }, 'the dense 1 MB page');
      expect(answer.checked?.length).toBeGreaterThanOrEqual(1_000_000);
      expect(answer.value, 'the dense 1 MB page, in ms').toBeLessThan(DENSE_PAGE_LIMIT_MS);
      expect(await worker.ratio('scrubString', DENSE_PAGE, 100_000), 'the dense page at 1 MB').toBeLessThan(MAX_GROWTH_RATIO);
      // Fast is worth nothing if a value got through.
      expect(answer.checked?.leaked).toBe(false);
      expect(answer.checked?.redacted).toBe(true);
    } finally {
      await worker.stop();
    }
  });

  // A cost that grows with the square can be small beside the linear cost at 100 KB, as when each
  // parameter mark starts one fast native scan of the rest of the text. Ten times the text makes it
  // ten times larger against the linear cost, so the URL parameter search is also held at a
  // megabyte, on the shape with the most marks for its length.
  it('grows in proportion to the text for the URL parameter search at a megabyte', { timeout: TIME_BUDGET_MS }, async () => {
    const worker = new TimingWorker();
    try {
      expect(await worker.ratio('scrubString', SHORT_PARAMETERS, 10_000), `${SHORT_PARAMETERS} at 100 KB`).toBeLessThan(MAX_GROWTH_RATIO);
      expect(await worker.ratio('scrubString', SHORT_PARAMETERS, 100_000), `${SHORT_PARAMETERS} at 1 MB`).toBeLessThan(MAX_GROWTH_RATIO);
    } finally {
      await worker.stop();
    }
  });
});
