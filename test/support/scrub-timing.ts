/**
 * The texts and the timings of the scrub time test, and the worker that runs them.
 *
 * The test runs each timing in a worker thread built from this file, and waits for it with a
 * deadline. A scrub is synchronous, so in the test's own thread a scrub that stopped growing in
 * proportion to its text would hold the thread, and no test timeout could end it. In a worker, the
 * deadline ends it and the test fails with the name of the shape. The test imports this file in
 * its own thread only for the names of the shapes and scrubs.
 *
 * Every credential-shaped value is low entropy and assembled at run time.
 */
import { parentPort, workerData } from 'node:worker_threads';
import type { Result } from '../../src/contracts/index.js';
import { scrubOutboundData, scrubPublishedResult, scrubString } from '../../src/surfaces/scrub.js';

export const POISON = 'SECRETPOISON';
export const ZWSP = String.fromCodePoint(0x200b);
const JWT_OPEN = ['ey', 'J'].join('');

// One of each credential shape the scrubber redacts, back to back.
const CREDENTIALS = [
  `token=${POISON}1234 `,
  `password=${POISON} `,
  `secret: "${POISON} two" `,
  `Authorization: Bearer ${POISON}\n`,
  [JWT_OPEN, 'hbGci', POISON, '.', JWT_OPEN, POISON, '.', POISON, ' '].join(''),
  `https://user:${POISON}@proxy.example/ `,
  ['gh', 'p_', POISON.repeat(3), ' '].join(''),
  `storageState: ${POISON}\n`,
];

const spreadByInvisible = (text: string): string => [...text].join(ZWSP);

/** Whole units, repeated until the text is at least the given length. */
export function repeatTo(units: readonly string[], length: number, ending = ''): string {
  let text = '';
  for (let i = 0; text.length < length; i += 1) {
    text += units[i % units.length];
  }
  return text + ending;
}

type Shapes = ReadonlyArray<readonly [string, (length: number) => string]>;

// The shape with the most parameter marks for its length, one in every four characters. A cost
// that each mark adds in proportion to the rest of the text shows here more than anywhere.
export const SHORT_PARAMETERS = 'short ordinary parameters back to back';

// The shapes of the URL parameter search: runs of escapes after one name, parameters back to back,
// a value that runs over many marks, and marks escaped twice, each one a piece of its own.
const PARAMETER_SHAPES: Shapes = [
  ['a long run of escaped equals signs after a parameter name', (length) => `orders?token${repeatTo(['%3D'], length)}`],
  ['a long run of double escaped equals signs after a parameter name', (length) => `orders?token${repeatTo(['%253D'], length)}`],
  ['credential-like parameters back to back', (length) => repeatTo(['?token%3Dx', '&session=y', ';jsessionid=z', '#access_token=w', '%3Fapi_key/v'], length)],
  ['a query value that runs over many marks', (length) => `orders?token=${repeatTo(['a?b;c'], length)}`],
  ['a long run of double escaped question marks', (length) => repeatTo(['%253Fa'], length)],
  [SHORT_PARAMETERS, (length) => repeatTo(['?a=1'], length)],
];

// Each shape the scrubber has to stay linear on. The near misses are one long run in which a JWT
// can start after every hyphen and never finds the dot it needs.
export const SHAPES: Shapes = [
  ['a JWT near miss run', (length) => repeatTo([`${JWT_OPEN}abcdef-`], length)],
  ['a JWT near miss run split by invisible characters', (length) => repeatTo([`${JWT_OPEN}${ZWSP}abcdef-`], length)],
  ['a JWT near miss run that ends in one dot', (length) => repeatTo([`${JWT_OPEN}abcdef-`], length, '.x')],
  ['back-to-back credentials', (length) => repeatTo(CREDENTIALS, length)],
  ['back-to-back credentials split by invisible characters', (length) => repeatTo(CREDENTIALS.map(spreadByInvisible), length)],
  ['quoted values that never close', (length) => repeatTo([`password="${POISON} `, `secret='${POISON} `], length)],
  ['a long run of escaped quotes in a quoted value', (length) => `password="${repeatTo(['\\"'], length)}`],
  ['keys whose values are runs of escaped quotes', (length) => repeatTo(['password="\\"\\"\\" ', "secret='\\'\\' "], length)],
  ['an unclosed quote before a long text', (length) => `password="${repeatTo(['The button has no name. '], length)}`],
  ['an unclosed quote before a long text with line breaks', (length) => `password="${repeatTo(['The button has no name.\n'], length)}`],
  ...PARAMETER_SHAPES,
  ['ordinary prose', (length) => repeatTo(['The button has no accessible name, and the heading order skips a level. '], length)],
];

// The shapes for the search that finds a URL in text. A URL scheme can start after every dot or
// hyphen in a run like a.a.a, and each start reads the rest of the run looking for a colon.
export const URL_SHAPES: Shapes = [
  ['a URL scheme near miss run of dots', (length) => repeatTo(['a.'], length)],
  ['a URL scheme near miss run of hyphens and plus signs', (length) => repeatTo(['A-b+'], length)],
  ['a URL scheme near miss run that ends in a colon', (length) => repeatTo(['a.'], length, ':/')],
  ['URLs with sign-in details and a query, back to back', (length) => repeatTo([`https://user:${POISON}@app.example/?q=${POISON} `], length)],
];

/** A Result that carries the text where page text reaches a published Result. */
function resultCarrying(text: string): Result {
  return {
    schemaVersion: 'usabl.result.v1',
    verdict: 'verified',
    summary: text,
    screens: [],
    coverage: {
      changedFiles: [],
      affected: [],
      unresolvedFiles: [],
      gaps: [{ ref: 'home', state: 'not-covered', reason: text }],
      nothingToCheck: false,
    },
    findings: [],
    receipt: null,
    dirtyGuardedPaths: [],
    exitCode: 0,
    accessibilityVerdict: null,
    accessibilityExitCode: 0,
    paidDownCount: 0,
    floorHeadroom: [],
    floorUnconfirmed: [],
  };
}

export type ScrubName = 'scrubString' | 'scrubOutboundData' | 'scrubPublishedResult';

// Every exported function that page text reaches, each with the shapes for the patterns it applies.
// scrubString applies every credential pattern. The other two apply them too, through scrubString,
// and add the URL search, so they get the URL shapes.
export const SCRUBS: ReadonlyArray<readonly [ScrubName, (text: string) => unknown, Shapes]> = [
  ['scrubString', scrubString, SHAPES],
  ['scrubOutboundData', (text) => scrubOutboundData({ reason: text }), URL_SHAPES],
  ['scrubPublishedResult', (text) => scrubPublishedResult(resultCarrying(text)), URL_SHAPES],
];

/** A page of the given shapes, one after another, each a part of the length. */
function pageOf(shapes: Shapes, length: number): string {
  return shapes.map(([, build]) => build(Math.ceil(length / shapes.length))).join('\n');
}

// The dense page: every credential shape and near miss above, one after another.
export const DENSE_PAGE = 'a dense page';

const PAGES: Readonly<Record<string, (length: number) => string>> = {
  [DENSE_PAGE]: (length) => pageOf(SHAPES.filter(([name]) => name !== 'ordinary prose'), length),
};

function textBuilder(name: string): (length: number) => string {
  const page = PAGES[name];
  if (page !== undefined) return page;
  const shape = [...SHAPES, ...URL_SHAPES].find(([shapeName]) => shapeName === name);
  if (shape === undefined) throw new Error(`no text named ${name}`);
  return shape[1];
}

function scrubNamed(name: ScrubName): (text: string) => unknown {
  const scrub = SCRUBS.find(([scrubName]) => scrubName === name);
  if (scrub === undefined) throw new Error(`no scrub named ${name}`);
  return scrub[1];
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

/** One timing the test asks the worker for. */
export type TimingRequest =
  // How many times longer one long text takes than ten short pieces of the same total length.
  | { kind: 'ratio'; scrub: ScrubName; text: string; shortLength: number; trials: number }
  // The fastest of some scrubString runs on one text, and whether a value got through.
  | { kind: 'time'; text: string; length: number; trials: number };

export interface TimingAnswer {
  value: number;
  /** For a time: the text was long enough, a value was redacted, and no value got through. */
  checked?: { length: number; redacted: boolean; leaked: boolean };
}

export function runTiming(request: TimingRequest): TimingAnswer {
  const build = textBuilder(request.text);
  if (request.kind === 'ratio') {
    const scrub = scrubNamed(request.scrub);
    const short = build(request.shortLength);
    const long = build(request.shortLength * 10);
    const tenShort = fastestMs(request.trials, () => {
      for (let piece = 0; piece < 10; piece += 1) scrub(short);
    });
    const oneLong = fastestMs(request.trials, () => scrub(long));
    return { value: oneLong / tenShort };
  }
  const text = build(request.length);
  let scrubbed = '';
  const ms = fastestMs(request.trials, () => {
    scrubbed = scrubString(text);
  });
  return {
    value: ms,
    // Read past the invisible characters too.
    checked: { length: text.length, redacted: scrubbed.includes('[REDACTED]'), leaked: scrubbed.split(ZWSP).join('').includes(POISON) },
  };
}

// The marker the test puts in workerData, so this file answers only in a worker the test started,
// never in a thread the test runner itself started.
export const TIMING_WORKER = 'usabl scrub timing worker';

const port = parentPort;
if (port !== null && (workerData as { role?: string } | null)?.role === TIMING_WORKER) {
  port.on('message', (request: TimingRequest) => {
    port.postMessage(runTiming(request));
  });
}
