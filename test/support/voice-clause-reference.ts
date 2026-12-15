/**
 * The clause split and the negation reading the voice lane used before they stopped reading text
 * again at each place in it, kept as they were so tests can require the new code to give the same
 * answers. Tests only. The pattern here takes time that grows with the square of a long run of
 * closing brackets or of white space, and the negation reading takes time that grows with the
 * square of a clause that holds many matches, so a test calls them only on short text.
 *
 * The code is the old `CLAUSE_END`, `normalizeClauses`, `negatingWord`, and `negatedAt` from
 * `src/voicing/normalize.ts`, with their comments shortened. Two pieces come from the code under
 * test, because neither one changed: the rule itself, `NEGATION`, and `normalizeToken`.
 */
import { NEGATION, normalizeToken, type NormalizedClauses } from '../../src/voicing/normalize.js';

const APOSTROPHE_LETTERS: readonly string[] = [String.fromCodePoint(0x02bc), String.fromCodePoint(0x02bb)];

const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

function charClass(chars: readonly string[]): string {
  return chars.map((char) => char.replace(/[\\\]^-]/gu, '\\$&')).join('');
}

const CLOSERS = `\\p{Pe}\\p{Pf}"'`;

/** Clause punctuation, then any closing quotes or brackets, then white space; or a spaced dash. */
export const REFERENCE_CLAUSE_END = new RegExp(
  `(?<=[${charClass(NEGATION.clauseEnds)}][${CLOSERS}]*)\\s+|\\s+[${charClass(NEGATION.clauseDashes)}]\\s+`,
  'u',
);

export function referenceNormalizeClauses(texts: ReadonlyArray<string | null>): NormalizedClauses {
  let text = '';
  const clauseStarts: number[] = [];
  for (const raw of texts) {
    if (raw === null) {
      continue;
    }
    for (const part of raw.replace(DEFAULT_IGNORABLE, '').split(REFERENCE_CLAUSE_END)) {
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
  return APOSTROPHE_LETTERS.some((apostrophe) => {
    const ending = `${apostrophe}t`;
    return word.endsWith(ending) && NEGATION.contractionStems.includes(word.slice(0, -ending.length));
  });
}

/** Whether a match that starts at index is negated, read as the old rule read it. */
export function referenceNegatedAt(clauses: NormalizedClauses, index: number): boolean {
  let start = 0;
  for (const clauseStart of clauses.clauseStarts) {
    if (clauseStart > index) {
      break;
    }
    start = clauseStart;
  }
  const before = clauses.text.slice(start, index).trim();
  if (before.length === 0) {
    return false;
  }
  const words = before.split(' ');
  for (let at = words.length - 1; at >= 0 && at >= words.length - NEGATION.window; at -= 1) {
    if (NEGATION.stopWords.includes(words[at] ?? '')) {
      return false;
    }
    if (negatingWord(words, at)) {
      return true;
    }
  }
  return false;
}
