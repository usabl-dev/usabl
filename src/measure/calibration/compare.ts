/**
 * The token comparison between usabl's side and a reader's side of one case, and the lower bound
 * on agreement.
 *
 * Both sides are normalized with the voicing lane's own `normalizeClauses`, one utterance at a time.
 * A phrase is present only on word boundaries, and a phrase negated by the voicing lane's own rule
 * (`negatedAt`) does not count, so "checked" is not met by "not checked" and "saved" is not met by
 * "Changes could not be saved". That rule reads inside one utterance and one clause.
 * usabl names roles the way Chromium does; a reader names them in its own words, read through a
 * fixed list per reader.
 *
 * Measurement only. Nothing on the run or gate path imports this module.
 */
import { negatedAt, normalizeClauses, normalizeToken, type NormalizedClauses } from '../../voicing/normalize.js';
import type { CalibrationCase, CorpusFixture } from './corpus.js';
import type { CapturedStep } from './source.js';

/**
 * Role words per reader, keyed by ARIA role. Orca's list is the one the Phase 0 spike fixed before
 * it measured, from the AT-SPI role names Orca speaks. A reader with no list is read literally, and
 * the report says so. A list is reviewed against a real capture before it is added.
 */
export const READER_ROLE_WORDS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  orca: {
    button: ['button', 'push button', 'toggle button'],
    link: ['link'],
    heading: ['heading'],
    // Not 'text': that word is in many names, such as "Copy text", and would read as a role.
    textbox: ['entry', 'edit'],
    checkbox: ['check box'],
    dialog: ['dialog'],
  },
};

/** Whether the reader has a role word list. */
export function readerHasRoleWords(reader: string): boolean {
  return READER_ROLE_WORDS[reader] !== undefined;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether a phrase occurs in normalized text, on word boundaries. Plain text that is already
 * normalized is read as one clause, since it no longer shows where a clause ends.
 */
export function phrasePresent(normalized: NormalizedClauses | string, phrase: string): boolean {
  const clauses: NormalizedClauses = typeof normalized === 'string' ? { text: normalized, clauseStarts: [0] } : normalized;
  const normalizedText = clauses.text;
  const wanted = normalizeToken(phrase);
  if (wanted.length === 0 || normalizedText.length === 0) {
    return false;
  }
  // Word boundaries by spaces, since normalized text holds only words and single spaces. This works
  // for every script, where \b would not.
  const pattern = new RegExp(`(?<=^| )${escapeRegExp(wanted)}(?= |$)`, 'gu');
  // Every match is tried, overlapping ones too, so a negated match cannot hide a later one that is not.
  for (let match = pattern.exec(normalizedText); match !== null; match = pattern.exec(normalizedText)) {
    if (!negatedAt(clauses, match.index)) {
      return true;
    }
    pattern.lastIndex = match.index + 1;
  }
  return false;
}

/** Whether a role is spoken, in usabl's role names or in the reader's own words. */
export function rolePresent(reader: string, normalized: NormalizedClauses | string, role: string): boolean {
  const list = reader === 'usabl' ? undefined : READER_ROLE_WORDS[reader]?.[role];
  const spoken = list ?? [role];
  return spoken.some((word) => phrasePresent(normalized, word));
}

// Each utterance keeps its edges, so the negation rule does not read across them.
function stepText(step: CapturedStep): NormalizedClauses {
  return normalizeClauses(step.utterances.map((utterance) => utterance.text));
}

/** usabl's side: spoken, not spoken, a gap, or absent because the rule never ran. */
export type UsablVerdict = boolean | 'gap' | 'absent';
/** The reader's side: spoken, not spoken, or missing because there is no capture for the step. */
export type ReaderVerdict = boolean | 'missing';
/**
 * both: both sides say the words were spoken. reader-only: the reader said them and usabl did not,
 * which would be a false red. usabl-only: usabl says they were spoken and the reader did not say
 * them, which would be a false green, the worse one. neither: both say not spoken.
 */
export type AgreementCategory = 'both' | 'reader-only' | 'usabl-only' | 'neither';

export interface CaseComparison {
  fixtureId: string;
  caseIndex: number;
  usabl: UsablVerdict;
  reader: ReaderVerdict;
  // Null when either side has no decision, so it never counts as agreement.
  category: AgreementCategory | null;
  // Per phrase and role. A side that did not read words, such as a rule outcome, is null.
  items: Array<{ item: string; usabl: boolean | null; reader: boolean | null }>;
}

function combine(match: CalibrationCase['match'], hits: boolean[]): boolean {
  if (hits.length === 0) return false;
  return match === 'all' ? hits.every(Boolean) : hits.some(Boolean);
}

function itemHits(entry: CalibrationCase, reader: string, text: NormalizedClauses): boolean[] {
  return [...entry.phrases.map((phrase) => phrasePresent(text, phrase)), ...entry.roles.map((name) => rolePresent(reader, text, name))];
}

function usablVerdict(entry: CalibrationCase, step: CapturedStep | undefined, hits: boolean[] | null): UsablVerdict {
  if (entry.usablSide === 'transcript') {
    return hits === null ? 'gap' : combine(entry.match, hits);
  }
  if (step === undefined) return 'gap';
  const outcome = step.rules?.[entry.usablSide];
  if (outcome === undefined) return 'absent';
  if (outcome === 'gap') return 'gap';
  // No finding means the rule says the user hears it: the change, or a role at the stop.
  return outcome === 'quiet';
}

function categoryOf(usabl: UsablVerdict, reader: ReaderVerdict): AgreementCategory | null {
  if (typeof usabl !== 'boolean' || typeof reader !== 'boolean') return null;
  if (usabl && reader) return 'both';
  if (reader) return 'reader-only';
  if (usabl) return 'usabl-only';
  return 'neither';
}

/** Compares one case on one run. Either step may be absent when its source could not capture it. */
export function compareCase(
  fixture: CorpusFixture,
  caseIndex: number,
  usablStep: CapturedStep | undefined,
  readerStep: CapturedStep | undefined,
  reader: string,
): CaseComparison {
  const entry = fixture.cases[caseIndex];
  if (entry === undefined) {
    throw new Error(`fixture ${fixture.id} has no case ${caseIndex}`);
  }
  const labels = [...entry.phrases, ...entry.roles.map((name) => `role ${name}`)];
  const usablHits =
    entry.usablSide === 'transcript' && usablStep !== undefined && usablStep.undecided === undefined
      ? itemHits(entry, 'usabl', stepText(usablStep))
      : null;
  const readerHits = readerStep === undefined ? null : itemHits(entry, reader, stepText(readerStep));
  const usabl = usablVerdict(entry, usablStep, usablHits);
  const readerSide: ReaderVerdict = readerHits === null ? 'missing' : combine(entry.match, readerHits);
  return {
    fixtureId: fixture.id,
    caseIndex,
    usabl,
    reader: readerSide,
    category: categoryOf(usabl, readerSide),
    items: labels.map((item, index) => ({ item, usabl: usablHits?.[index] ?? null, reader: readerHits?.[index] ?? null })),
  };
}

function binomialTail(k: number, n: number, p: number): number {
  // P(X >= k) for X ~ Binomial(n, p), summed in log space so large n stays finite.
  let total = 0;
  for (let i = k; i <= n; i += 1) {
    total += Math.exp(logChoose(n, i) + i * Math.log(p) + (n - i) * Math.log1p(-p));
  }
  return total;
}

function logChoose(n: number, k: number): number {
  let result = 0;
  for (let i = 1; i <= k; i += 1) {
    result += Math.log(n - k + i) - Math.log(i);
  }
  return result;
}

/**
 * The one-sided 95% lower bound on a share of k agreeing out of n (Clopper-Pearson): the smallest
 * true rate under which seeing k or more agree has at least a 5% chance. Null when n is 0.
 */
export function lowerBound95(k: number, n: number): number | null {
  if (n === 0) return null;
  if (k === 0) return 0;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 60; i += 1) {
    const mid = (low + high) / 2;
    if (binomialTail(k, n, mid) < 0.05) low = mid;
    else high = mid;
  }
  return low;
}
