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
 * Every credential-shaped value is low entropy and assembled at run time.
 */
import { describe, expect, it } from 'vitest';
import type { Result } from '../../src/contracts/index.js';
import { scrubOutboundData, scrubPublishedResult, scrubString } from '../../src/surfaces/scrub.js';

const POISON = 'SECRETPOISON';
const ZWSP = String.fromCodePoint(0x200b);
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
function repeatTo(units: readonly string[], length: number, ending = ''): string {
  let text = '';
  for (let i = 0; text.length < length; i += 1) {
    text += units[i % units.length];
  }
  return text + ending;
}

// Each shape the scrubber has to stay linear on. The near misses are one long run in which a JWT
// can start after every hyphen and never finds the dot it needs.
const SHAPES: ReadonlyArray<readonly [string, (length: number) => string]> = [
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
  ['a long run of escaped equals signs after a parameter name', (length) => `orders?token${repeatTo(['%3D'], length)}`],
  ['a long run of double escaped equals signs after a parameter name', (length) => `orders?token${repeatTo(['%253D'], length)}`],
  ['credential-like parameters back to back', (length) => repeatTo(['?token%3Dx', '&session=y', ';jsessionid=z', '#access_token=w', '%3Fapi_key/v'], length)],
  ['a query value that runs over many marks', (length) => `orders?token=${repeatTo(['a?b;c'], length)}`],
  ['ordinary prose', (length) => repeatTo(['The button has no accessible name, and the heading order skips a level. '], length)],
];

// The shapes for the search that finds a URL in text. A URL scheme can start after every dot or
// hyphen in a run like a.a.a, and each start reads the rest of the run looking for a colon.
const URL_SHAPES: ReadonlyArray<readonly [string, (length: number) => string]> = [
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

// Every exported function that page text reaches, each with the shapes for the patterns it applies.
// scrubString applies every credential pattern. The other two apply them too, through scrubString,
// and add the URL search, so they get the URL shapes.
const SCRUBS: ReadonlyArray<readonly [string, (text: string) => unknown, typeof SHAPES]> = [
  ['scrubString', scrubString, SHAPES],
  ['scrubOutboundData', (text) => scrubOutboundData({ reason: text }), URL_SHAPES],
  ['scrubPublishedResult', (text) => scrubPublishedResult(resultCarrying(text)), URL_SHAPES],
];

// The dense page: every credential shape and near miss above, one after another.
function densePage(length: number): string {
  const shapes = SHAPES.filter(([name]) => name !== 'ordinary prose');
  return shapes.map(([, build]) => build(Math.ceil(length / shapes.length))).join('\n');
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

/** How many times longer one long text takes than ten short pieces of the same total length. */
function growthRatio(
  build: (length: number) => string,
  scrub: (text: string) => unknown,
  shortLength: number,
  trials: number,
): number {
  const short = build(shortLength);
  const long = build(shortLength * 10);
  const tenShort = fastestMs(trials, () => {
    for (let piece = 0; piece < 10; piece += 1) scrub(short);
  });
  const oneLong = fastestMs(trials, () => scrub(long));
  return oneLong / tenShort;
}

// Linear scrubbing measures a ratio near 1. The old JWT search measured 11.2 and the old URL search
// 10.5. Under a load above 20 on eight cores the linear ratio was seen as high as 1.9, so 4 leaves
// room on both sides.
const MAX_GROWTH_RATIO = 4;

// The dense 1 MB page below took 0.6 to 0.9 s through scrubString under a load of 11 to 19 on eight
// cores, and 1.2 to 1.9 s under a load of 34. With the quoted value and URL parameter shapes added,
// it took 0.8 to 1.8 s under a load of 27 to 30. Ten seconds is about five times the slowest.
// The limit only catches a gross regression; the growth ratio is the real guard.
const DENSE_PAGE_LIMIT_MS = 10_000;

// Generous on purpose: the limits above decide the outcome, never the test timeout.
const TIME_BUDGET_MS = 120_000;

describe('scrub time on credential-dense text', () => {
  it('grows in proportion to the text for every shape and every scrub page text reaches', { timeout: TIME_BUDGET_MS }, () => {
    for (const [scrubName, scrub, shapes] of SCRUBS) {
      scrub(densePage(10_000));
      for (const [name, build] of shapes) {
        expect(growthRatio(build, scrub, 10_000, 3), `${scrubName}: ${name}`).toBeLessThan(MAX_GROWTH_RATIO);
      }
    }
  });

  it('scrubs a dense 1 MB page within the limit, in proportion to its length', { timeout: TIME_BUDGET_MS }, () => {
    const page = densePage(1_000_000);
    expect(page.length).toBeGreaterThanOrEqual(1_000_000);

    let scrubbed = '';
    const ms = fastestMs(3, () => {
      scrubbed = scrubString(page);
    });

    expect(ms).toBeLessThan(DENSE_PAGE_LIMIT_MS);
    expect(growthRatio(densePage, scrubString, 100_000, 3)).toBeLessThan(MAX_GROWTH_RATIO);
    // Fast is worth nothing if a value got through. Read past the invisible characters too.
    expect(scrubbed.split(ZWSP).join('')).not.toContain(POISON);
    expect(scrubbed).toContain('[REDACTED]');
  });
});
