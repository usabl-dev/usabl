/**
 * The clause split the voice lane used before it stopped reading a run of text again at each place
 * in it, kept as it was so tests can require the new code to give the same answers. Tests only. The
 * pattern here takes time that grows with the square of a long run of closing brackets or of white
 * space, so a test calls it only on short text.
 *
 * The code is the old `CLAUSE_END` and `normalizeClauses` from `src/voicing/normalize.ts`, with
 * their comments shortened. Two pieces come from the code under test, because neither one changed:
 * the rule itself, `NEGATION`, and `normalizeToken`.
 */
import { NEGATION, normalizeToken, type NormalizedClauses } from '../../src/voicing/normalize.js';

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
