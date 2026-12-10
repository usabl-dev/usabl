/**
 * Voicing comparator helpers for obligation matching only.
 * This unit normalizes comparator inputs, then checks required phrases.
 * It must never rewrite finding display text or mint any verdict signal.
 */
import type { AnnouncementToken } from '../contracts/index.js';

// Letters a page can type as the apostrophe of a contraction: the modifier letter apostrophe and
// the modifier letter turned comma. Normalizing keeps letters, so "isnʼt" stays one word.
const APOSTROPHE_LETTERS: readonly string[] = [String.fromCodePoint(0x02bc), String.fromCodePoint(0x02bb)];

/**
 * Words usabl says only as a state, which names also often hold: "on" and "off" for a switch, as
 * in a switch named "Turn on alerts". A required phrase that is exactly one of these is met only by
 * a state of the stop that says it, never by the name or live text, so a switch that is off and
 * named "Turn on alerts" does not meet "on". A longer phrase that holds the word reads every word
 * of the stop, as any other phrase does.
 */
export const STATE_ONLY_WORDS: readonly string[] = ['on', 'off'];

/**
 * The one negation rule. The voice lane and calibration both read it, for every phrase, through
 * negatedAt. English only. Missing a match is the safe side: it gives a finding, never a pass.
 *
 * A match does not count when a negating word comes up to `window` words before it. Reading stays
 * inside the announcement that holds the start of the match, and inside its clause, and it stops at
 * a word in `stopWords`. So "Changes could not be saved" does not meet "saved", while a checkbox
 * named "Do not notify" still says "checked", "Not a member? Your draft is saved" still meets
 * "saved", and "not only saved but synced" still meets "synced".
 *
 * - words: the negating words. "not checked" does not meet "checked". "partially" is here because
 *   a reader can say "partially checked" for a mixed box, and a page can say "Partially saved".
 * - contractionStems: one of these joined to "t" by an apostrophe is a negating word. Normalizing
 *   turns the apostrophe in "isn't" into a space, so "isn't" compares as the two words "isn t". The
 *   modifier letter apostrophe and the modifier letter turned comma are letters, so "isnʼt" keeps
 *   one and stays one word. Only these stems count, so "Column T" and "Plan T" are not read as
 *   contractions.
 * - hyphenPrefixes: one of these joined by a hyphen to the word after it says the opposite of that
 *   word, as in "un-checked" and "Non-compliant". normalizeToken joins the two into one word, so
 *   "un-checked" compares as "unchecked" and the plain word is not a whole word there. A prefix
 *   that does not negate, such as "pre" in "pre-checked", is not here and splits at the hyphen.
 * - window: how many words before the match are read.
 * - stopWords: reading stops at one of these.
 * - clauseEnds: one of these followed by white space in the raw text ends a clause. A closing quote
 *   or bracket can come between the mark and the white space, as in (Not now.) Saved. Normalizing
 *   removes them, so normalizeClauses splits the raw text there first.
 * - clauseDashes: one of these with white space on both sides ends a clause, as in "No connection",
 *   then a spaced dash, then "changes saved". A dash with no white space beside it does not.
 */
export const NEGATION: Readonly<{
  words: readonly string[];
  contractionStems: readonly string[];
  hyphenPrefixes: readonly string[];
  window: number;
  stopWords: readonly string[];
  clauseEnds: readonly string[];
  clauseDashes: readonly string[];
}> = {
  words: ['not', 'partially', 'cannot', 'unable', 'no', 'never', 'nothing'],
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
    'mightn',
    'shan',
    'daren',
    'oughtn',
  ],
  hyphenPrefixes: ['un', 'non'],
  window: 3,
  stopWords: ['but'],
  // The last is the ellipsis character. Three periods end a clause through the period.
  clauseEnds: ['.', ',', ';', ':', '?', '!', String.fromCodePoint(0x2026)],
  // The hyphen, the en dash, and the em dash.
  clauseDashes: ['-', String.fromCodePoint(0x2013), String.fromCodePoint(0x2014)],
};

// Whether a word negates what follows it: a negating word, the "t" of a contraction typed with an
// apostrophe that normalizing made a space, whose stem is the word before it, or a contraction
// typed with an apostrophe letter.
function negatingWord(word: string, wordBefore: string | undefined): boolean {
  if (NEGATION.words.includes(word)) {
    return true;
  }
  if (word === 't') {
    return wordBefore !== undefined && NEGATION.contractionStems.includes(wordBefore);
  }
  return APOSTROPHE_LETTERS.some((apostrophe) => {
    const ending = `${apostrophe}t`;
    return word.endsWith(ending) && NEGATION.contractionStems.includes(word.slice(0, -ending.length));
  });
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
// word "checked". Removing them joins the pieces on each side into one longer word. That can add a
// miss, where a page used a zero width space as a word break, and it can also make a split word
// whole, so "Ge", a soft hyphen, and "speichert" now meets "gespeichert".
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

// Characters listed inside a regular expression character class.
function charClass(chars: readonly string[]): string {
  return chars.map((char) => char.replace(/[\\\]^-]/gu, '\\$&')).join('');
}

// A closing bracket, a closing quote, or a straight quote, which can follow a clause mark.
const CLOSERS = `\\p{Pe}\\p{Pf}"'`;

// The end of a clause in raw text: clause punctuation, then any closing quotes or brackets, then
// white space; or a dash with white space on both sides. Page text is untrusted, so the pattern must
// read each place in the text a fixed number of times. The punctuation and the closers are part of
// the match, since normalizing removes them anyway, so nothing looks back over a run of closers. A
// dash is read only from the first white space of a run. Before, a long run of closing brackets or
// of spaces was read again at each place in it, and 80,000 of them took 16 to 33 seconds.
const CLAUSE_END = new RegExp(
  `[${charClass(NEGATION.clauseEnds)}][${CLOSERS}]*\\s+|(?<!\\s)\\s+[${charClass(NEGATION.clauseDashes)}]\\s+`,
  'u',
);

/**
 * Normalized text, and where each clause starts in it. The text holds only letters, digits, marks,
 * and single spaces, so it no longer shows where an announcement or a clause ends.
 */
export interface NormalizedClauses {
  readonly text: string;
  // Ascending. The first is 0 when the text is not empty.
  readonly clauseStarts: readonly number[];
}

/**
 * Normalizes each text and joins them with one space, the way the matcher reads them, and keeps
 * where each text and each clause in it starts. Each text is one announcement, or one utterance in
 * calibration. A phrase can still run across two of them; only the negation rule reads the edges.
 */
export function normalizeClauses(texts: ReadonlyArray<string | null>): NormalizedClauses {
  let text = '';
  const clauseStarts: number[] = [];
  for (const raw of texts) {
    if (raw === null) {
      continue;
    }
    // Removed before the split as well, so an invisible character cannot end a clause.
    for (const part of raw.replace(DEFAULT_IGNORABLE, '').split(CLAUSE_END)) {
      const normalized = normalizeToken(part);
      if (normalized.length === 0) {
        continue;
      }
      clauseStarts.push(text.length === 0 ? 0 : text.length + 1);
      text = text.length === 0 ? normalized : `${text} ${normalized}`;
    }
  }
  return { text, clauseStarts };
}

// The longest word the negation rule can tell from another: a negating word, a stop word, or a
// contraction stem with an apostrophe letter and "t". A longer word is none of these.
const LONGEST_RULE_WORD = Math.max(
  ...NEGATION.words.map((word) => word.length),
  ...NEGATION.stopWords.map((word) => word.length),
  ...NEGATION.contractionStems.map((stem) => stem.length + 2),
);

// Where each space is in a normalized text, found once for each text the negation rule reads.
const SPACES = new WeakMap<NormalizedClauses, readonly number[]>();

function spacesIn(clauses: NormalizedClauses): readonly number[] {
  const known = SPACES.get(clauses);
  if (known !== undefined) {
    return known;
  }
  const spaces: number[] = [];
  for (let at = clauses.text.indexOf(' '); at >= 0; at = clauses.text.indexOf(' ', at + 1)) {
    spaces.push(at);
  }
  SPACES.set(clauses, spaces);
  return spaces;
}

// How many numbers in an ascending list are at most limit.
function countAtMost(ascending: readonly number[], limit: number): number {
  let low = 0;
  let high = ascending.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((ascending[middle] ?? 0) <= limit) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

const WHITE_SPACE = /\s/u;

/**
 * Whether a match that starts at index in the normalized text is negated by the rule in NEGATION.
 * Up to NEGATION.window words before the match are read, nearest first, inside the clause that
 * holds the start of the match. A match that starts inside a run of a script written without spaces
 * reads the part of the run before it as one word.
 *
 * Page text can hold a match at every word, so each call reads only the few words it needs. It
 * finds the clause and the words by searching lists of where they start, and it reads a word only
 * when it is short enough to be one the rule names. Before, each call read the clause from its
 * start, so a clause of 40,000 characters that said "not saved" again and again took 3.7 seconds.
 */
export function negatedAt(clauses: NormalizedClauses, index: number): boolean {
  const text = clauses.text;
  const clause = countAtMost(clauses.clauseStarts, index);
  let start = clause === 0 ? 0 : (clauses.clauseStarts[clause - 1] ?? 0);
  let end = Math.min(index, text.length);
  // White space at either end is not a word, as trim reads it.
  while (start < end && WHITE_SPACE.test(text[start] ?? '')) {
    start += 1;
  }
  while (end > start && WHITE_SPACE.test(text[end - 1] ?? '')) {
    end -= 1;
  }
  if (end <= start) {
    return false;
  }
  // The words between spaces, nearest first: the window, and one more for the stem of a "t". A word
  // longer than any the rule names is read as an empty word, which no rule names either.
  const spaces = spacesIn(clauses);
  const words: string[] = [];
  for (let next = countAtMost(spaces, end - 1); words.length <= NEGATION.window; next -= 1) {
    const space = next > 0 ? (spaces[next - 1] ?? -1) : -1;
    const wordStart = space >= start ? space + 1 : start;
    words.push(end - wordStart > LONGEST_RULE_WORD ? '' : text.slice(wordStart, end));
    if (wordStart === start) {
      break;
    }
    end = space;
  }
  for (let at = 0; at < words.length && at < NEGATION.window; at += 1) {
    const word = words[at] ?? '';
    if (NEGATION.stopWords.includes(word)) {
      return false;
    }
    if (negatingWord(word, words[at + 1])) {
      return true;
    }
  }
  return false;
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

// Whether the phrase occurs in the text as whole words, and not negated. The transcript says "not
// checked" for a box that is not checked, and that holds the whole word "checked". Both are already
// normalized, so they hold only letters, digits, marks, and single spaces.
function holdsWholePhrase(clauses: NormalizedClauses, phrase: string): boolean {
  const text = clauses.text;
  const first = charAt(phrase, 0);
  const last = charBefore(phrase, phrase.length);
  for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + 1)) {
    const end = at + phrase.length;
    if (isWordEdge(charBefore(text, at), first) && isWordEdge(charAt(text, end), last) && !negatedAt(clauses, at)) {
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
  // Keep where each announcement and clause starts, for the negation rule.
  const haystack = normalizeClauses(announcements.map((token) => token.text));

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
