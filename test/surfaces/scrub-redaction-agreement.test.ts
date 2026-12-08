/**
 * The JWT search that skips a run after a miss must redact exactly what the old search redacted,
 * in both readings and through the whole egress scrub. Inputs are generated from a fixed seed, so a
 * run is the same every time, and kept short so the old search finishes. Equal output is a stronger
 * demand than "redacts at least as much": nothing is lost, and ordinary text keeps every byte.
 */
import { describe, expect, it } from 'vitest';
import { neutralize } from '../../src/primitives/neutralize.js';
import { redactSecrets, removeFrameMarkers, scrubString } from '../../src/surfaces/scrub.js';
import { referenceRedactSecrets } from '../support/redaction-reference.js';

// A small fixed-seed generator, so every run tests the same cases.
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)] as T;
}

const ZWSP = String.fromCodePoint(0x200b);
const JOINER = String.fromCodePoint(0x200d);
const SOFT_HYPHEN = String.fromCodePoint(0x00ad);
const TAG_A = String.fromCodePoint(0xe0061);
const POISON = 'SECRETPOISON';

// Pieces that build JWT runs, near misses, and the boundaries around them. The JWT prefixes are
// joined at run time so no token-shaped string sits in the source.
const JWT_PIECES = [
  'ey' + 'J', 'ey' + 'J', 'ey' + 'J', 'ey' + 'Jhb' + 'Gci', 'ey' + 'J0eX' + 'Ai', 'ey' + 'Jra' + 'WQi',
  'a', 'Z', '9', '_', '-', '-', '--', '.', '.', '..', ' ', '/', '=', '"', 'POISON', 'abcdef',
  ZWSP, JOINER, SOFT_HYPHEN, TAG_A, '\u0000', '\n',
];

// Every other credential shape, so the JWT patterns are checked alongside the spans they merge with.
const MIXED_PIECES = [
  ...JWT_PIECES,
  'token', 'password', 'secret', 'Authorization: ', 'bearer ', 'storageState', ': ', '=', ' = ',
  "'", '"', '//', '\\', '\\/', '@', 'http:', 'g' + 'hp_', 'git' + 'hub_pat_', 'AAAAAAAAAA', POISON,
  '\t', '\u001b[31m', 'é', '\u{1F600}',
];

function generate(random: () => number, pieces: readonly string[], maxPieces: number): string {
  const count = 1 + Math.floor(random() * maxPieces);
  let text = '';
  for (let i = 0; i < count; i += 1) {
    text += pick(random, pieces);
  }
  return text;
}

// Twelve thousand short scrubs, each run twice. They take a few seconds on an idle machine and
// several times that on a loaded one, so the default five seconds would decide the outcome.
const AGREEMENT_BUDGET_MS = 60_000;

function referenceScrubString(text: string): string {
  return removeFrameMarkers(referenceRedactSecrets(neutralize(referenceRedactSecrets(text))));
}

describe('JWT redaction agreement with the old search', () => {
  it('redacts exactly what the old search did on generated JWT runs and near misses', { timeout: AGREEMENT_BUDGET_MS }, () => {
    const random = generator(0x6734);
    let redacted = 0;
    for (let i = 0; i < 6000; i += 1) {
      const text = generate(random, JWT_PIECES, 60);
      const expected = referenceRedactSecrets(text);
      expect(redactSecrets(text), JSON.stringify(text)).toBe(expected);
      expect(scrubString(text), JSON.stringify(text)).toBe(referenceScrubString(text));
      if (expected !== text) redacted += 1;
    }
    // The generator has to reach the patterns, or agreement would prove nothing.
    expect(redacted).toBeGreaterThan(600);
  });

  it('redacts exactly what the old search did on generated text with every credential shape', { timeout: AGREEMENT_BUDGET_MS }, () => {
    const random = generator(0x2171);
    let redacted = 0;
    for (let i = 0; i < 6000; i += 1) {
      const text = generate(random, MIXED_PIECES, 80);
      const expected = referenceRedactSecrets(text);
      expect(redactSecrets(text), JSON.stringify(text)).toBe(expected);
      expect(scrubString(text), JSON.stringify(text)).toBe(referenceScrubString(text));
      if (expected !== text) redacted += 1;
    }
    expect(redacted).toBeGreaterThan(600);
  });

  it('keeps ordinary text byte for byte', () => {
    const prose = 'The button has no accessible name, and the heading order skips a level. ';
    const persian = `نمی${String.fromCodePoint(0x200c)}خواهم`;
    for (const text of [prose.repeat(200), `${persian} ${prose}`.repeat(50), 'eyJ-state-in-a-query'.repeat(40)]) {
      expect(redactSecrets(text)).toBe(text);
      expect(scrubString(text)).toBe(referenceScrubString(text));
    }
  });
});
