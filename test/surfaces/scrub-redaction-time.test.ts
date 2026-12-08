/**
 * The time to scrub page text grows in proportion to its length, even when the text is dense with
 * credential-shaped strings or with near misses built to make a pattern read the same run again
 * and again. Page text is chosen by whoever controls the page, so a pattern whose cost grows with
 * the square of the text would let one page stall a scan.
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
import { scrubString } from '../../src/surfaces/scrub.js';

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
  ['ordinary prose', (length) => repeatTo(['The button has no accessible name, and the heading order skips a level. '], length)],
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
function growthRatio(build: (length: number) => string, shortLength: number, trials: number): number {
  const short = build(shortLength);
  const long = build(shortLength * 10);
  const tenShort = fastestMs(trials, () => {
    for (let piece = 0; piece < 10; piece += 1) scrubString(short);
  });
  const oneLong = fastestMs(trials, () => scrubString(long));
  return oneLong / tenShort;
}

// Linear scrubbing measures a ratio near 1 and the old JWT search measured near 10. Under a load
// above 20 on eight cores the linear ratio was seen as high as 1.9, so 4 leaves room on both sides.
const MAX_GROWTH_RATIO = 4;

// A dense 1 MB page scrubbed in about 0.5 s on that loaded machine. Ten seconds is twenty times
// that, so only a real regression reaches it, never a busy machine.
const DENSE_PAGE_LIMIT_MS = 10_000;

// Generous on purpose: the limits above decide the outcome, never the test timeout.
const TIME_BUDGET_MS = 120_000;

describe('scrub time on credential-dense text', () => {
  it('grows in proportion to the text for every shape', { timeout: TIME_BUDGET_MS }, () => {
    scrubString(densePage(10_000));
    for (const [name, build] of SHAPES) {
      expect(growthRatio(build, 10_000, 5), name).toBeLessThan(MAX_GROWTH_RATIO);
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
    expect(growthRatio(densePage, 100_000, 3)).toBeLessThan(MAX_GROWTH_RATIO);
    // Fast is worth nothing if a value got through. Read past the invisible characters too.
    expect(scrubbed.split(ZWSP).join('')).not.toContain(POISON);
    expect(scrubbed).toContain('[REDACTED]');
  });
});
