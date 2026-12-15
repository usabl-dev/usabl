/**
 * The one negation rule, read the same way by the voice lane and by calibration. A match does not
 * count when a negating word comes up to three words before it, inside the same announcement and
 * the same clause. Only the word right before was read, so "Changes could not be saved" met
 * "saved", the most common way a page says a save failed.
 *
 * One text is live text. Several texts are one stop: the name, the role, then the states.
 * Calibration reads the same texts as utterances, which carry no kind, so it reads a required "on"
 * or "off" from every word.
 */
import { describe, expect, it } from 'vitest';
import type { AnnouncementToken } from '../../src/contracts/index.js';
import type { CorpusFixture } from '../../src/measure/calibration/corpus.js';
import { compareCase } from '../../src/measure/calibration/compare.js';
import { obligationSatisfied } from '../../src/voicing/normalize.js';

// Characters written as code points so the test reads the same in any editor.
const SOFT_HYPHEN = String.fromCodePoint(0xad);
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);
const MODIFIER_APOSTROPHE = String.fromCodePoint(0x2bc);
const MODIFIER_PRIME = String.fromCodePoint(0x2b9);
const RIGHT_QUOTE = String.fromCodePoint(0x2019);
const EN_DASH = String.fromCodePoint(0x2013);
const UNICODE_HYPHEN = String.fromCodePoint(0x2010);
const NON_BREAKING_HYPHEN = String.fromCodePoint(0x2011);
const EM_DASH = String.fromCodePoint(0x2014);
const ELLIPSIS = String.fromCodePoint(0x2026);
const MODIFIER_TURNED_COMMA = String.fromCodePoint(0x2bb);

function tokens(texts: string[]): AnnouncementToken[] {
  if (texts.length === 1) {
    return [{ kind: 'live', text: texts[0] ?? '', fromTree: false, source: 'attribute' }];
  }
  return texts.map((text, index) => ({ kind: index === 0 ? 'name' : index === 1 ? 'role' : 'state', text, fromTree: true, source: 'ax-tree' }));
}

function calibrationMeets(required: string, texts: string[]): unknown {
  const fixture: CorpusFixture = {
    id: 'fx',
    title: 'Fixture',
    body: '',
    steps: [{ do: 'tab' }],
    cases: [{ class: 'state', afterStep: 0, phrases: [required], roles: [], match: 'all', usablSide: 'transcript', pageShouldSatisfy: true }],
  };
  const step = { step: 0, utterances: texts.map((text) => ({ text, atMs: null })), windowEndMs: null };
  return compareCase(fixture, 0, step, undefined, 'orca').usabl;
}

type Case = [required: string, texts: string[], meets: boolean];

// A page that says the opposite of the required words. None of these meets.
const negated: Case[] = [
  ['checked', ["Box isn't checked"], false],
  ['checked', [`Box isn${RIGHT_QUOTE}t checked`], false],
  ['checked', [`Box isn${MODIFIER_APOSTROPHE}t checked`], false],
  ['saved', ["Draft wasn't saved"], false],
  ['save', ["You can't save"], false],
  ['save', ["You won't save"], false],
  ['save', ['Cannot save'], false],
  ['save', ['Can not save'], false],
  ['checked', ["ISN'T CHECKED"], false],
  ['checked', ['Box un-checked'], false],
  ['checked', [`Box un${UNICODE_HYPHEN}checked`], false],
  ['checked', [`Box un${NON_BREAKING_HYPHEN}checked`], false],
  ['compliant', ['Non-compliant'], false],
  ['deleted', ['non-deleted rows'], false],
  ['saved', ['Partially saved'], false],
  ['checked', ['partially checked'], false],
  ['saved', ['Changes not saved'], false],
  // Read only one word back, each of these met.
  ['saved', ["Couldn't be saved"], false],
  ['saved', ['Changes could not be saved'], false],
  ['saved', ['Your changes have not been saved'], false],
  ['deleted', ['The file could not be deleted'], false],
  ['saved', ['Changes cannot be saved'], false],
  ['checked', ['not yet checked'], false],
  ['sent', ['Message not yet sent'], false],
  ['saved', ['Draft was not successfully saved'], false],
  // "no", "never", and "nothing" were not negating words.
  ['saved', ['No changes saved'], false],
  ['saved', ['Nothing was saved'], false],
  ['saved', ['Never saved'], false],
  // An invisible format character split the word.
  ['checked', [`un${SOFT_HYPHEN}checked`], false],
  ['checked', [`un${ZERO_WIDTH_SPACE}checked`], false],
  // A word in the name of a switch is not its state.
  ['on', ['Turn on Wi-Fi', 'switch', 'focusable', 'focused', 'off'], false],
  ['off', ['Turn off alerts', 'switch', 'focusable', 'focused', 'on'], false],
];

// The required words, said and not negated. Each of these meets.
const meets: Case[] = [
  ['saved', ['Changes saved'], true],
  ['checked', ['Box pre-checked'], true],
  ['checked', ['Box re-checked'], true],
  ['compliant', ['Fun-compliant'], true],
  // A negating word in the name does not reach the state: the window stays inside one announcement.
  ['checked', ['Do not notify', 'checkbox', 'focusable', 'focused', 'checked'], true],
  ['checked', ['Not now', 'checkbox', 'checked'], true],
  ['checked', ["Don't show again", 'checkbox', 'focusable', 'focused', 'checked'], true],
  ['checked', ['Never ask again', 'checkbox', 'focusable', 'focused', 'checked'], true],
  ['checked', ['No email', 'checkbox', 'checked'], true],
  ['button', ['NOT', 'button'], true],
  // The window stops at the end of a clause and at "but".
  ['saved', ['Not a member? Your draft is saved'], true],
  ['saved', ["Don't forget: changes saved"], true],
  ['saved', ['Do not close this window. Changes saved'], true],
  ['saved', ['Changes saved, not synced'], true],
  ['synced', ['not only saved but synced'], true],
  ['saved', ['No errors found and changes saved'], true],
  ['saved', ['Not all fields were required; saved'], true],
  ['saved', ['Saved. No further action needed'], true],
  // "t" is a contraction only after the stem of a real one.
  ['selected', ['Column T selected'], true],
  ['saved', ['Plan T saved'], true],
  ['saved', ['Option T saved'], true],
  // A requirement that names the negation.
  ['not checked', ['Box', 'checkbox', 'not checked'], true],
  ['cannot save', ['Cannot save'], true],
  ['not available', ['Item not available'], true],
  ["isn't checked", ["Box isn't checked"], true],
  ['non-compliant', ['Non-compliant'], true],
  ['gespeichert', [`Ge${SOFT_HYPHEN}speichert`], true],
  ['undo', ['Changes saved. Undo'], true],
  ['unlock', ['Un-lock'], true],
  ['on', ['Dark mode', 'switch', 'focusable', 'focused', 'on'], true],
];

// Known limits, kept as tests so a change to them is seen. Each is stated in docs/ground-truth.md
// section 7.5. These meet, though the page says the opposite: only "-", the Unicode hyphen, and the
// non-breaking hyphen join "un" or "non" to the word, "de" is not a negating prefix, a contraction
// needs an apostrophe the rule reads, and a word in a name meets every requirement but "on" and "off".
const wrongPasses: Case[] = [
  ['saved', ['un_saved'], true],
  ['checked', [`Box un${EN_DASH}checked`], true],
  ['selected', ['Row de-selected'], true],
  ['checked', ['Box isnt checked'], true],
  ['checked', [`Box isn${MODIFIER_PRIME}t checked`], true],
  ['checked', ['Show checked items', 'checkbox', 'focusable', 'focused', 'not checked'], true],
];

// These miss, though the page says the words: "not" three words back reaches past "only", a
// hyphen joins "non" to the word, and a hyphen joins "UN" as if it were the prefix "un". A miss is
// the safe side: it gives a finding, never a pass.
const wrongMisses: Case[] = [
  ['saved', ['not only saved but synced'], false],
  ['non compliant', ['Non-compliant'], false],
  ['non-compliant', [`Non${EN_DASH}compliant`], false],
  ['UN Habitat', ['UN-Habitat'], false],
];

describe('the negation rule reads up to three words back, inside one announcement and one clause', () => {
  const all = [...negated, ...meets, ...wrongPasses, ...wrongMisses];

  it('holds every case of the matcher probe', () => {
    expect(all).toHaveLength(72);
  });

  it.each(all)('in the voice lane, %j in %j meets: %s', (required, texts, expected) => {
    expect(obligationSatisfied([required], tokens(texts))).toBe(expected);
  });

  // Calibration's utterances carry no kind, so it reads "on" in the name of a switch that is off.
  const wordsOnly = new Set(['Turn on Wi-Fi', 'Turn off alerts']);
  it.each(all)('in calibration, %j in %j meets: %s', (required, texts, expected) => {
    const nameHoldsState = wordsOnly.has(texts[0] ?? '');
    expect(calibrationMeets(required, texts)).toBe(nameHoldsState ? true : expected);
  });
});

describe('a clause also ends at a spaced dash, an ellipsis, and a closing quote or bracket after a mark', () => {
  // None of these was read as the end of a clause, so the negation before it reached the word
  // after it and a page that said the words missed.
  const ends: Case[] = [
    ['saved', [`No connection ${EN_DASH} changes saved locally`], true],
    ['saved', [`No connection ${EM_DASH} changes saved locally`], true],
    ['saved', ['No connection - changes saved locally'], true],
    ['saved', ['You chose "Not now." Saved'], true],
    ['saved', ['(Not now.) Saved'], true],
    ['saved', [`Not now${ELLIPSIS} Saved`], true],
  ];

  // A dash needs white space on both sides, and a closing quote ends nothing without a mark before
  // it. "No" with no period, as a number sign, is a known limit: it is read as a negating word.
  const notEnds: Case[] = [
    ['saved', [`No connection${EM_DASH}changes saved`], false],
    ['saved', ['No connection -changes saved'], false],
    ['saved', ['You chose "Not now" saved'], false],
    ['saved', ['Invoice No 5 saved'], false],
    ['saved', ['Invoice No. 5 saved'], true],
    ['checked', ['Box un-checked'], false],
  ];

  it.each([...ends, ...notEnds])('in the voice lane, %j in %j meets: %s', (required, texts, expected) => {
    expect(obligationSatisfied([required], tokens(texts))).toBe(expected);
  });

  it.each([...ends, ...notEnds])('in calibration, %j in %j meets: %s', (required, texts, expected) => {
    expect(calibrationMeets(required, texts)).toBe(expected);
  });
});

describe('an ellipsis or a spaced dash inside a negated sentence ends the clause', () => {
  // The rule reads punctuation, not meaning, so these pass although each sentence negates the word.
  // The ground truth names them as passes the rule leaves.
  const cases: Case[] = [
    ['saved', [`Could not${ELLIPSIS} be saved`], true],
    ['saved', ['Could not... be saved'], true],
    ['saved', ['No 1 - 5 saved'], true],
    ['saved', [`No 1 ${EN_DASH} 5 saved`], true],
    ['saved', ['Not Smith - Jones saved'], true],
    ['results', [`No 2023 ${EN_DASH} 2024 results`], true],
  ];

  it.each(cases)('in the voice lane, %j in %j meets: %s', (required, texts, expected) => {
    expect(obligationSatisfied([required], tokens(texts))).toBe(expected);
  });

  it.each(cases)('in calibration, %j in %j meets: %s', (required, texts, expected) => {
    expect(calibrationMeets(required, texts)).toBe(expected);
  });
});

describe('"unable" and "cannot" negate, and the modifier letter turned comma is an apostrophe', () => {
  // "unable" was not a negating word, so a page that said it could not save met "save". The
  // modifier letter turned comma stays a letter when normalizing, so "isnʻt" was one word that no
  // rule read. "cannot" was already a negating word; its row keeps it one.
  const cases: Case[] = [
    ['save', ['Unable to save your changes'], false],
    ['saved', ['Changes cannot be saved'], false],
    ['saved', ['Saved. Unable to sync'], true],
    ['sync', ['Saved. Unable to sync'], false],
    ['checked', [`Box isn${MODIFIER_TURNED_COMMA}t checked`], false],
    ['saved', [`Changes won${MODIFIER_TURNED_COMMA}t be saved`], false],
    ['saved', [`Plan${MODIFIER_TURNED_COMMA}t saved`], true],
  ];

  it.each(cases)('in the voice lane, %j in %j meets: %s', (required, texts, expected) => {
    expect(obligationSatisfied([required], tokens(texts))).toBe(expected);
  });

  it.each(cases)('in calibration, %j in %j meets: %s', (required, texts, expected) => {
    expect(calibrationMeets(required, texts)).toBe(expected);
  });
});

describe('the negation window', () => {
  it('reads a negating word three words back, and not four', () => {
    expect(obligationSatisfied(['saved'], tokens(['Not yet fully saved']))).toBe(false);
    expect(obligationSatisfied(['saved'], tokens(['Not all of the rows saved']))).toBe(true);
  });

  it('reads the stem of a contraction whose t is the third word back', () => {
    expect(obligationSatisfied(['saved'], tokens(["Changes won't ever be saved"]))).toBe(false);
  });

  it('stops at clause punctuation only when white space follows it', () => {
    expect(obligationSatisfied(['saved'], tokens(['Not.saved']))).toBe(false);
    expect(obligationSatisfied(['saved'], tokens(['Not. Saved']))).toBe(true);
  });

  it('does not stop at an invisible character that follows clause punctuation', () => {
    expect(obligationSatisfied(['saved'], tokens([`Not.${String.fromCodePoint(0xfeff)}saved`]))).toBe(false);
  });

  it('stops at the end of an announcement', () => {
    // Focus on a button named "Not now" while a live region says "Saved".
    const stop: AnnouncementToken[] = [
      { kind: 'name', text: 'Not now', fromTree: true, source: 'ax-tree' },
      { kind: 'role', text: 'button', fromTree: true, source: 'ax-tree' },
      { kind: 'live', text: 'Saved', fromTree: false, source: 'attribute' },
    ];
    expect(obligationSatisfied(['saved'], stop)).toBe(true);
  });
});
