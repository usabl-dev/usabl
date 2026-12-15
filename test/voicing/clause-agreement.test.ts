/**
 * The clause split and the negation reading that read each place in the text a fixed number of
 * times must give exactly the answers the old ones gave, so the voice lane and calibration give the
 * same answers as before. Inputs are generated from a fixed seed, so a run is the same every time,
 * and kept short so the old code finishes.
 */
import { describe, expect, it } from 'vitest';
import { negatedAt, normalizeClauses, type NormalizedClauses } from '../../src/voicing/normalize.js';
import { referenceNegatedAt, referenceNormalizeClauses } from '../support/voice-clause-reference.js';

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

// Characters written as code points so the test reads the same in any editor.
const cp = (code: number): string => String.fromCodePoint(code);
const EN_DASH = cp(0x2013);
const EM_DASH = cp(0x2014);
const ELLIPSIS = cp(0x2026);
const NBSP = cp(0xa0);
const RIGHT_QUOTE = cp(0x2019);
const RIGHT_DOUBLE_QUOTE = cp(0x201d);

// Words, every clause mark, closers of each kind, openers, every dash and hyphen, white space of
// each kind, and invisible characters, so the split meets each thing that can end a clause, each
// near miss, and each mix of them.
const PIECES = [
  'Not', 'saved', 'no', 'isn', 't', 'un', 'a', '5', cp(0x524a) + cp(0x9664),
  '.', ',', ';', ':', '?', '!', ELLIPSIS, '...',
  ')', ']', '}', '"', "'", RIGHT_QUOTE, RIGHT_DOUBLE_QUOTE, cp(0xbb), cp(0xff09), cp(0x300d), cp(0x2e29),
  '(', '[', cp(0x201c), cp(0xab),
  '-', EN_DASH, EM_DASH, cp(0x2010), cp(0x2011), cp(0x2212), cp(0x2015),
  ' ', ' ', ' ', '  ', '\t', '\n', NBSP, cp(0x2028), cp(0x3000), cp(0xfeff),
  cp(0x200b), cp(0xad), cp(0x2060),
];

function generatedText(random: () => number): string {
  const count = 1 + Math.floor(random() * 24);
  let text = '';
  for (let index = 0; index < count; index += 1) text += pick(random, PIECES);
  return text;
}

// One to three texts, one in ten of them null, as the lane and calibration pass them.
function generatedTexts(random: () => number): Array<string | null> {
  const count = 1 + Math.floor(random() * 3);
  return Array.from({ length: count }, () => (random() < 0.1 ? null : generatedText(random)));
}

// The sample texts the split was first checked on: each clause end, each near miss, and every mark.
const SAMPLES = [
  `No connection ${EN_DASH} changes saved locally`,
  'No connection - changes saved locally',
  `No connection   ${EM_DASH}   changes saved`,
  'You chose "Not now." Saved',
  '(Not now.) Saved',
  'Not now.)" Saved',
  `Not now${ELLIPSIS} Saved`,
  'Not now. Saved',
  'Not now.\nSaved',
  `Not now.${NBSP}Saved`,
  `No connection${EM_DASH}changes saved`,
  'Invoice No. 5 saved',
  'Not  -  saved  -  ok',
  `A. B, C; D: E? F! G${ELLIPSIS} H`,
];

const COMPARISON_LIMIT_MS = 120_000;

describe('the clause split', () => {
  it('splits each sample text the same way as before', () => {
    for (const text of SAMPLES) {
      expect(normalizeClauses([text]), JSON.stringify(text)).toEqual(referenceNormalizeClauses([text]));
    }
    // The samples hold clause ends, so the comparison reads real splits.
    expect(normalizeClauses([SAMPLES[13] ?? '']).clauseStarts).toHaveLength(8);
  });

  // About 16 seconds under a load of 36, past the 5 second default. The comparison needs this many
  // texts, so the case gets a limit well above its time.
  it('splits 30,000 generated texts the same way as before', { timeout: COMPARISON_LIMIT_MS }, () => {
    const random = generator(20261210);
    let split = 0;
    for (let index = 0; index < 30_000; index += 1) {
      const texts = generatedTexts(random);
      const expected = referenceNormalizeClauses(texts);
      expect(normalizeClauses(texts), JSON.stringify(texts)).toEqual(expected);
      if (expected.clauseStarts.length > texts.filter((text) => text !== null).length) split += 1;
    }
    // Many texts are split inside one text, so the comparison reads real clause ends.
    expect(split).toBeGreaterThan(5_000);
  });
});

const MODIFIER_APOSTROPHE = cp(0x2bc);
const MODIFIER_TURNED_COMMA = cp(0x2bb);
const DELETE_IN_HAN = cp(0x524a) + cp(0x9664);

// Every negating word, the stop word, contraction stems and a lone "t", contractions typed with an
// apostrophe or an apostrophe letter, a stem that is not one, runs of a script written without
// spaces, a word longer than any the rule names, and plain words.
const WORDS = [
  'not', 'no', 'never', 'nothing', 'partially', 'cannot', 'unable', 'but', 'Not', 'NO',
  'isn', 'won', 'can', 'mightn', 'oughtn', 't', 't', "isn't", `won${RIGHT_QUOTE}t`,
  `isn${MODIFIER_APOSTROPHE}t`, `won${MODIFIER_TURNED_COMMA}t`, `Plan${MODIFIER_APOSTROPHE}t`, 'Plan',
  'saved', 'saved', 'checked', 'a', 'be', 'x'.repeat(14), DELETE_IN_HAN, DELETE_IN_HAN.repeat(3),
];

// What comes after a word: mostly a space, sometimes a clause end or a near miss.
const AFTER_WORDS = [' ', ' ', ' ', ' ', ' ', '. ', ', ', ' - ', `${ELLIPSIS} `, '.) ', '  ', '-', ''];

function generatedSentence(random: () => number): string {
  const count = 1 + Math.floor(random() * 12);
  let text = '';
  for (let index = 0; index < count; index += 1) text += pick(random, WORDS) + pick(random, AFTER_WORDS);
  return text;
}

/** The first place where the two readings differ, or null, and how many places the old one negates. */
function compareReadings(clauses: NormalizedClauses): { difference: number | null; negated: number } {
  let negated = 0;
  for (let index = 0; index <= clauses.text.length; index += 1) {
    const expected = referenceNegatedAt(clauses, index);
    if (negatedAt(clauses, index) !== expected) return { difference: index, negated };
    if (expected) negated += 1;
  }
  return { difference: null, negated };
}

describe('the negation reading', () => {
  // A few seconds alone, and well past the 5 second default under load. The case gets a limit
  // well above its time.
  it('reads every place of 10,000 generated texts the same way as before', { timeout: COMPARISON_LIMIT_MS }, () => {
    const random = generator(20261211);
    let negatedTexts = 0;
    for (let index = 0; index < 10_000; index += 1) {
      const texts = Array.from({ length: 1 + Math.floor(random() * 3) }, () => generatedSentence(random));
      const clauses = normalizeClauses(texts);
      const split = compareReadings(clauses);
      expect(split.difference, JSON.stringify(texts)).toBeNull();
      // The same text read as one clause, as calibration reads plain normalized text.
      expect(compareReadings({ text: clauses.text, clauseStarts: [0] }).difference, JSON.stringify(texts)).toBeNull();
      if (split.negated > 0) negatedTexts += 1;
    }
    // Many texts hold a negated word, so the comparison reads real negations.
    expect(negatedTexts).toBeGreaterThan(3_000);
  });
});
