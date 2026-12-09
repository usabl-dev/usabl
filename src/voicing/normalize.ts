/**
 * Voicing comparator helpers for obligation matching only.
 * This unit normalizes comparator inputs, then checks required phrases.
 * It must never rewrite finding display text or mint any verdict signal.
 */
import type { AnnouncementToken } from '../contracts/index.js';

const MODIFIER_APOSTROPHE = String.fromCodePoint(0x02bc);

/**
 * Words usabl says only as a state, which names also often hold: "on" and "off" for a switch, as
 * in a switch named "Turn on alerts". A required phrase that is exactly one of these is met only by
 * a state of the stop that says it, never by the name or live text, so a switch that is off and
 * named "Turn on alerts" does not meet "on". A longer phrase that holds the word reads every word
 * of the stop, as any other phrase does.
 */
export const STATE_ONLY_WORDS: readonly string[] = ['on', 'off'];

/**
 * The one negation rule. The voice lane and calibration both read it, for every phrase. English
 * only. Missing a match is the safe side: it gives a finding, never a pass.
 *
 * - words: a match right after one of these does not count, so "not checked" does not meet
 *   "checked". "partially" is here because a reader can say "partially checked" for a mixed box,
 *   and a page can say "Partially saved".
 * - contractionStems: a match right after one of these joined to "t" by an apostrophe does not
 *   count. Normalizing turns the apostrophe in "isn't" into a space, so "isn't" compares as the
 *   two words "isn t". The modifier letter apostrophe is a letter, so "isnʼt" keeps it and stays one
 *   word. Only these stems count, so "Column T" and "Plan T" are not read as contractions.
 * - hyphenPrefixes: one of these joined by a hyphen to the word after it says the opposite of that
 *   word, as in "un-checked" and "Non-compliant". normalizeToken joins the two into one word, so
 *   "un-checked" compares as "unchecked" and the plain word is not a whole word there. A prefix
 *   that does not negate, such as "pre" in "pre-checked", is not here and splits at the hyphen.
 */
export const NEGATION: Readonly<{ words: readonly string[]; contractionStems: readonly string[]; hyphenPrefixes: readonly string[] }> = {
  words: ['not', 'partially', 'cannot'],
  contractionStems: [
    'isn',
    'wasn',
    'aren',
    'weren',
    'don',
    'doesn',
    'didn',
    'can',
    'couldn',
    'won',
    'wouldn',
    'shouldn',
    'hasn',
    'haven',
    'hadn',
    'mustn',
    'needn',
    'ain',
  ],
  hyphenPrefixes: ['un', 'non'],
};

// Whether the word at index in words negates what follows it: a negating word, the "t" of a
// contraction typed with an apostrophe that normalizing made a space, or a contraction typed with
// the modifier letter apostrophe.
function negatingWord(words: readonly string[], index: number): boolean {
  const word = words[index];
  if (word === undefined) {
    return false;
  }
  if (NEGATION.words.includes(word)) {
    return true;
  }
  if (word === 't') {
    const stem = words[index - 1];
    return stem !== undefined && NEGATION.contractionStems.includes(stem);
  }
  const ending = `${MODIFIER_APOSTROPHE}t`;
  return word.endsWith(ending) && NEGATION.contractionStems.includes(word.slice(0, -ending.length));
}

// The hyphen, the Unicode hyphen, and the non-breaking hyphen.
const HYPHENS = ['-', String.fromCodePoint(0x2010), String.fromCodePoint(0x2011)].join('');

// A negating prefix that starts a word and is joined by a hyphen to a letter, digit, or mark.
const NEGATING_PREFIX_HYPHEN = new RegExp(
  `(?<![\\p{L}\\p{N}\\p{M}])(${NEGATION.hyphenPrefixes.join('|')})[${HYPHENS}](?=[\\p{L}\\p{N}\\p{M}])`,
  'gu',
);

// Characters a reader skips and a page cannot be seen to hold: the soft hyphen, the zero width
// space and joiners, the word joiner, the bidi marks, the variation selectors, and the like. Each
// one became a space and split the word, so "un" and a soft hyphen before "checked" held the whole
// word "checked". Removing them only joins pieces into longer words, so it can add a miss, never a
// pass.
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

/**
 * Normalization is comparison-only. It removes punctuation variance so matching can
 * stay honest while later reporting still quotes the raw observed announcement text.
 */
export function normalizeToken(raw: string | null): string {
  if (raw === null) {
    return '';
  }

  // Letters, digits, and combining marks in every script are kept, so a token in any language
  // compares as itself. An ASCII-only rule removed every non-Latin letter, a token such as 削除
  // compared as empty, and an empty token is found in every announcement.
  return raw
    .replace(DEFAULT_IGNORABLE, '')
    .toLowerCase()
    .replace(NEGATING_PREFIX_HYPHEN, '$1')
    .replace(/[^\p{L}\p{N}\p{M}\s]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Whether a match that starts at index is negated by the rule in NEGATION. text is normalized, so
 * it holds only letters, digits, marks, and single spaces. Only what comes right before is read:
 * "not yet checked" still meets "checked", and so does "couldn't be checked".
 */
export function negatedAt(text: string, index: number): boolean {
  if (index < 2 || text[index - 1] !== ' ') {
    return false;
  }
  const words = text.slice(0, index - 1).split(' ');
  return negatingWord(words, words.length - 1);
}

// Scripts written without spaces between words. A word boundary rule would miss every phrase inside
// a longer run of one of them, so where one meets a match, the match counts as it did before
// matching went by whole words. That is a stated limit: "未削除" still satisfies "削除".
const UNSPACED_SCRIPT =
  /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Thai}\p{Script_Extensions=Lao}\p{Script_Extensions=Khmer}\p{Script_Extensions=Myanmar}]$/u;

function isUnspaced(char: string | undefined): boolean {
  return char !== undefined && UNSPACED_SCRIPT.test(char);
}

// The character that ends just before index, read as a whole code point.
function charBefore(text: string, index: number): string | undefined {
  if (index <= 0) {
    return undefined;
  }
  const low = text.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return text.slice(index - 2, index);
    }
  }
  return text.slice(index - 1, index);
}

// The character that starts at index, read as a whole code point.
function charAt(text: string, index: number): string | undefined {
  const point = text.codePointAt(index);
  return point === undefined ? undefined : String.fromCodePoint(point);
}

// One side of a match is a word edge when the text ends there or a space is next to it, or when
// the character next to it or the match's own character there is in a script written without
// spaces.
function isWordEdge(outside: string | undefined, inside: string | undefined): boolean {
  return outside === undefined || outside === ' ' || isUnspaced(outside) || isUnspaced(inside);
}

// Whether the phrase occurs in the text as whole words, and not right after a negating word. The
// transcript says "not checked" for a box that is not checked, and that holds the whole word
// "checked". Both are already normalized, so they hold only letters, digits, marks, and single
// spaces.
function holdsWholePhrase(text: string, phrase: string): boolean {
  const first = charAt(phrase, 0);
  const last = charBefore(phrase, phrase.length);
  for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + 1)) {
    const end = at + phrase.length;
    if (isWordEdge(charBefore(text, at), first) && isWordEdge(charAt(text, end), last) && !negatedAt(text, at)) {
      return true;
    }
  }
  return false;
}

export function obligationSatisfied(required: string[], announcements: Array<{ text: string | null; kind?: AnnouncementToken['kind'] }>): boolean {
  // Compare normalized text on both sides so punctuation and spacing in transcripts
  // cannot fabricate a miss, and cannot hide a real hit.
  // Join with spaces so phrases can match across adjacent announcement tokens.
  // Include all announcement texts here because toast outcomes can arrive only as live tokens.
  const haystack = announcements
    .map((token) => normalizeToken(token.text))
    .filter((token) => token.length > 0)
    .join(' ');

  // Whole words only. A substring match took "unchecked" for "checked" and "unsaved" for "saved",
  // so a page that said the opposite of the required words passed.
  return required.every((token) => {
    const normalized = normalizeToken(token);
    if (normalized.length === 0) {
      return true;
    }
    if (STATE_ONLY_WORDS.includes(normalized)) {
      // A token with no kind is not known to be a state, so it does not count.
      return announcements.some((announcement) => announcement.kind === 'state' && normalizeToken(announcement.text) === normalized);
    }
    return holdsWholePhrase(haystack, normalized);
  });
}
