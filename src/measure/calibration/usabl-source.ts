/**
 * usabl's own side of the calibration: each corpus page driven in Chromium by the same step runner
 * voice requirements use, with the settle wait after each step and the silent change rule
 * watching. The words are the transcript's tokens; the rule outcomes are what the rule decided.
 *
 * Measurement only. Nothing on the run or gate path imports this module.
 */
import { createServer, type Server } from 'node:http';
import type { BrowserDriver, Step, TranscriptStop } from '../../contracts/index.js';
import { makeRealBrowserDriver } from '../../deps/real.js';
import { makeStepRunner } from '../../providers/keyboard-walk/steps.js';
import { scrubString } from '../../surfaces/scrub.js';
import { isActionStep, makeSilentChangeWatch, type StepObserver } from '../../voicing/silent-change.js';
import { fixturePage, type CorpusFixture } from './corpus.js';
import type { Capture, CapturedFixture, CaptureSource, RuleOutcome } from './source.js';

export interface CorpusServer {
  urlOf(fixtureId: string): string;
  close(): Promise<void>;
}

/** Serves the corpus pages on loopback, one path per fixture id. */
export async function serveCorpus(corpus: readonly CorpusFixture[]): Promise<CorpusServer> {
  const pages = new Map(corpus.map((fixture) => [fixture.id, fixturePage(fixture)]));
  const server: Server = createServer((request, response) => {
    const id = (request.url ?? '/').split('?')[0]?.slice(1) ?? '';
    const html = pages.get(id);
    if (html === undefined) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(html);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('the calibration corpus server has no port');
  }
  const base = `http://127.0.0.1:${address.port}`;
  return {
    urlOf: (fixtureId) => `${base}/${fixtureId}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Wraps the silent change watch so each action step's outcome is known by step: no new draft is
 * quiet, a new failing draft is a finding, and anything else is a gap.
 */
function watchWithOutcomes(): { observer: StepObserver; outcomes: Map<number, RuleOutcome> } {
  const watch = makeSilentChangeWatch();
  const outcomes = new Map<number, RuleOutcome>();
  let seen = 0;
  const record = (step: Step, index: number): void => {
    if (!isActionStep(step)) return;
    const drafts = watch.drafts('calibration');
    const fresh = drafts.slice(seen);
    seen = drafts.length;
    outcomes.set(index, fresh.length === 0 ? 'quiet' : fresh.some((draft) => draft.confidence === 'fail') ? 'finding' : 'gap');
  };
  return {
    outcomes,
    observer: {
      start: (drain) => watch.start(drain),
      before: (page, step, index) => watch.before(page, step, index),
      async after(page, step, index, window) {
        await watch.after(page, step, index, window);
        record(step, index);
      },
      threw(step, index, error) {
        watch.threw(step, index, error);
        record(step, index);
      },
    },
  };
}

export interface UsablSourceOptions {
  // The browser to drive. Default: a real Chromium, closed at the end of each capture.
  browser?: BrowserDriver;
  engineVersion: string;
  browserVersion: string | null;
}

export function makeUsablSource(options: UsablSourceOptions): CaptureSource {
  return {
    id: 'usabl',
    async capture(corpus) {
      const server = await serveCorpus(corpus);
      const driver = options.browser ?? makeRealBrowserDriver();
      const fixtures: CapturedFixture[] = [];
      try {
        for (const fixture of corpus) {
          fixtures.push(await captureFixture(driver, server.urlOf(fixture.id), fixture));
        }
      } finally {
        if (options.browser === undefined) await driver.close();
        await server.close();
      }
      const capture: Capture = {
        reader: { name: 'usabl', version: options.engineVersion },
        speechDispatcher: null,
        basis: 'usabl',
        environment: { os: process.platform, browser: options.browserVersion === null ? null : `Chromium ${options.browserVersion}`, readerSettings: null, loadAverage: null },
        fixtures,
      };
      return { kind: 'captured', capture };
    },
  };
}

// The same windows the voicing lane refuses to judge: a page still changing, a drain that cannot
// say what was heard, or focus that could not be read.
function undecidedReason(stop: TranscriptStop): string | null {
  if (stop.unsettled !== undefined) return 'the page had not settled';
  if (stop.drainUndecidable !== undefined) return 'the announcements could not be decided';
  if (stop.focusUnreadable !== undefined) return 'focus could not be read';
  return null;
}

async function captureFixture(driver: BrowserDriver, url: string, fixture: CorpusFixture): Promise<CapturedFixture> {
  let page;
  try {
    page = await driver.open(url);
    await page.gotoReady();
    const { observer, outcomes } = watchWithOutcomes();
    const stops = await makeStepRunner({ settleAfterEachStep: true, observer }).run(page, fixture.steps);
    return {
      fixtureId: fixture.id,
      steps: stops.map((stop) => {
        const outcome = outcomes.get(stop.index);
        const undecided = undecidedReason(stop);
        return {
          ...(undecided === null ? {} : { undecided }),
          step: stop.index,
          utterances: stop.announcement.flatMap((token) => (token.text === null || token.text.trim() === '' ? [] : [{ text: token.text, atMs: null }])),
          windowEndMs: null,
          ...(outcome === undefined ? {} : { rules: { 'silent-change': outcome } }),
        };
      }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { fixtureId: fixture.id, steps: [], failed: scrubString(message.split('\n')[0] ?? 'the fixture could not be driven') };
  } finally {
    await page?.close().catch(() => undefined);
  }
}
