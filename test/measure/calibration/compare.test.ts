/**
 * The token comparison: word boundaries, negation, role words per reader, the four categories in
 * both directions, an empty transcript, and the lower bound on agreement.
 */
import { describe, expect, it } from 'vitest';
import type { CalibrationCase, CorpusFixture } from '../../../src/measure/calibration/corpus.js';
import { compareCase, lowerBound95, phrasePresent, rolePresent } from '../../../src/measure/calibration/compare.js';
import type { CapturedStep } from '../../../src/measure/calibration/source.js';
import { normalizeToken, obligationSatisfied } from '../../../src/voicing/normalize.js';

function fixtureWith(cases: CalibrationCase[]): CorpusFixture {
  return { id: 'fx', title: 'Fixture', body: '', steps: [{ do: 'tab' }], cases };
}

function textCase(phrases: string[], roles: string[] = []): CalibrationCase {
  return { class: 'focus-name', afterStep: 0, phrases, roles, match: 'all', usablSide: 'transcript', pageShouldSatisfy: true };
}

function said(...texts: string[]): CapturedStep {
  return { step: 0, utterances: texts.map((text) => ({ text, atMs: null })), windowEndMs: null };
}

describe('phrasePresent', () => {
  it('matches whole words only', () => {
    expect(phrasePresent('changes saved', 'saved')).toBe(true);
    expect(phrasePresent('unsaved changes', 'saved')).toBe(false);
    expect(phrasePresent('save changes button', 'save changes')).toBe(true);
  });

  it('does not count a state word right after not', () => {
    expect(phrasePresent('subscribe check box not checked', 'checked')).toBe(false);
    expect(phrasePresent('subscribe check box not checked', 'not checked')).toBe(true);
    expect(phrasePresent('mute toggle button pressed', 'pressed')).toBe(true);
    expect(phrasePresent('mute toggle button not pressed', 'pressed')).toBe(false);
  });

  it('does not count a state word right after partially', () => {
    expect(phrasePresent('subscribe check box partially checked', 'checked')).toBe(false);
    expect(phrasePresent('options toggle button partially pressed', 'pressed')).toBe(false);
    expect(phrasePresent('menu partially expanded', 'expanded')).toBe(false);
  });

  // The matcher reads up to three words before a phrase, inside one utterance and one clause, and
  // it reads English only. Known limits are kept as tests so a change to them is seen.
  it('does not count "checked" after "not yet", because three words back are read', () => {
    expect(phrasePresent('box not yet checked', 'checked')).toBe(false);
  });

  it('still counts "checked" after "nicht", because other languages are not handled here', () => {
    expect(phrasePresent('box nicht checked', 'checked')).toBe(true);
  });

  it('does not count "checked" after "not" in already normalized text, which has no clause ends', () => {
    expect(phrasePresent('is not checked', 'checked')).toBe(false);
  });

  it('counts a phrase that starts a new sentence or a new utterance after "not"', () => {
    const meets = (phrase: string, ...texts: string[]) => compareCase(fixtureWith([textCase([phrase])]), 0, said(...texts), undefined, 'orca').usabl;
    expect(meets('checked', 'It is not. Checked')).toBe(true);
    expect(meets('button', 'NOT', 'button')).toBe(true);
    expect(meets('saved', 'Changes could not be saved')).toBe(false);
  });

  it('normalizes the phrase the same way as the text', () => {
    expect(phrasePresent('3 new messages', '3 New Messages!')).toBe(true);
  });

  // Calibration read negation only before checked, pressed, and expanded, and the voice lane read
  // only "not". So "Changes not saved" met "saved" here and not in the lane, and "partially checked"
  // met "checked" in the lane and not here. Both now read the one list in the voicing normalizer, for
  // every phrase.
  it.each([
    ['saved', 'Changes not saved', false],
    ['saved', 'Partially saved', false],
    ['checked', 'partially checked', false],
    ['checked', "Box isn't checked", false],
    ['checked', `Box isn${String.fromCodePoint(0x02bc)}t checked`, false],
    ['saved', "Draft wasn't saved", false],
    ['save', 'Cannot save', false],
    ['checked', 'Box un-checked', false],
    ['compliant', 'Non-compliant', false],
    ['checked', 'Box pre-checked', true],
    ['cannot save', 'Cannot save', true],
    ['do not disturb', 'Do not disturb', true],
    ['checked', 'box not yet checked', false],
    ['saved', 'Changes could not be saved', false],
    ['saved', 'No changes saved', false],
  ])('reads %j in %j the same way as the voice lane', (phrase, text, expected) => {
    expect(phrasePresent(normalizeToken(text), phrase)).toBe(expected);
    expect(obligationSatisfied([phrase], [{ text }])).toBe(expected);
  });

  // The text is what a page says, with its punctuation, read through the step comparison. Already
  // normalized text has lost the comma that ends the negated clause.
  it('finds a later use of a phrase after a negated one', () => {
    const later = (phrase: string, text: string) => compareCase(fixtureWith([textCase([phrase])]), 0, said(text), undefined, 'orca').usabl;
    expect(later('saved', 'Not saved, then saved')).toBe(true);
    expect(later('x x', 'Not x, x x')).toBe(true);
  });

  it('never finds anything in empty text', () => {
    expect(phrasePresent('', 'save')).toBe(false);
  });
});

describe('rolePresent', () => {
  it('reads usabl role names literally', () => {
    expect(rolePresent('usabl', 'email address textbox', 'textbox')).toBe(true);
    expect(rolePresent('usabl', 'email address entry', 'textbox')).toBe(false);
  });

  it("reads Orca's own role words", () => {
    expect(rolePresent('orca', 'email address entry', 'textbox')).toBe(true);
    expect(rolePresent('orca', 'subscribe check box', 'checkbox')).toBe(true);
    expect(rolePresent('orca', 'save changes push button', 'button')).toBe(true);
    expect(rolePresent('orca', 'save draft', 'button')).toBe(false);
  });

  it('does not read the word "text" in a name as a textbox role', () => {
    expect(rolePresent('orca', 'copy text push button', 'textbox')).toBe(false);
  });

  // Known limit, kept as a test: Orca says "edit" for some text fields, so a name that holds the
  // word "edit" still reads as a textbox role. The word list stays until a real capture shows
  // which words Orca uses.
  it('still reads "edit" in a name as a textbox role', () => {
    expect(rolePresent('orca', 'edit draft push button', 'textbox')).toBe(true);
  });

  it('reads a reader with no word list literally', () => {
    expect(rolePresent('nvda', 'save changes button', 'button')).toBe(true);
    expect(rolePresent('nvda', 'subscribe check box', 'checkbox')).toBe(false);
  });
});

describe('compareCase', () => {
  const fixture = fixtureWith([textCase(['save changes'], ['button'])]);

  it('both: usabl and the reader say every word', () => {
    const result = compareCase(fixture, 0, said('Save changes', 'button'), said('Save changes push button'), 'orca');
    expect(result.usabl).toBe(true);
    expect(result.reader).toBe(true);
    expect(result.category).toBe('both');
  });

  it('reader-only: the reader said it and usabl did not', () => {
    const result = compareCase(fixture, 0, said('Save changes', 'generic'), said('Save changes push button'), 'orca');
    expect(result.category).toBe('reader-only');
    expect(result.items).toEqual([
      { item: 'save changes', usabl: true, reader: true },
      { item: 'role button', usabl: false, reader: true },
    ]);
  });

  it('usabl-only: usabl said it and the reader did not', () => {
    const result = compareCase(fixture, 0, said('Save changes', 'button'), said('Save changes'), 'orca');
    expect(result.category).toBe('usabl-only');
  });

  it('neither: both miss a word', () => {
    const result = compareCase(fixture, 0, said('Save', 'button'), said('Save push button'), 'orca');
    expect(result.category).toBe('neither');
  });

  it('an empty reader transcript is a reader that said nothing, not missing data', () => {
    const result = compareCase(fixture, 0, said('Save changes', 'button'), said(), 'orca');
    expect(result.reader).toBe(false);
    expect(result.category).toBe('usabl-only');
  });

  it('an empty usabl transcript is usabl saying nothing', () => {
    const result = compareCase(fixture, 0, said(), said('Save changes push button'), 'orca');
    expect(result.usabl).toBe(false);
    expect(result.category).toBe('reader-only');
  });

  it('a usabl window that decides nothing is a gap, never agreement', () => {
    const result = compareCase(fixture, 0, { ...said('Save changes', 'button'), undecided: 'the page had not settled' }, said('Save changes push button'), 'orca');
    expect(result.usabl).toBe('gap');
    expect(result.category).toBeNull();
  });

  it('no reader step is missing data and gets no category', () => {
    const result = compareCase(fixture, 0, said('Save changes', 'button'), undefined, 'orca');
    expect(result.reader).toBe('missing');
    expect(result.category).toBeNull();
  });

  it('any: one spoken role is enough', () => {
    const anyCase: CalibrationCase = { ...textCase([], ['button', 'link']), match: 'any' };
    const result = compareCase(fixtureWith([anyCase]), 0, said('Read', 'link'), said('Read link'), 'orca');
    expect(result.category).toBe('both');
  });

  describe('rule classes take usabl side from the rule', () => {
    const ruleCase: CalibrationCase = {
      class: 'silent-change',
      afterStep: 0,
      phrases: ['draft saved'],
      roles: [],
      match: 'all',
      usablSide: 'silent-change',
      pageShouldSatisfy: false,
    };
    const ruleFixture = fixtureWith([ruleCase]);
    const withRule = (outcome: 'finding' | 'quiet' | 'gap' | null): CapturedStep => ({
      ...said('Draft saved'),
      ...(outcome === null ? {} : { rules: { 'silent-change': outcome } }),
    });

    it('a finding means usabl says the change was not heard', () => {
      const result = compareCase(ruleFixture, 0, withRule('finding'), said('Draft saved'), 'orca');
      expect(result.usabl).toBe(false);
      expect(result.category).toBe('reader-only');
    });

    it('quiet means usabl says it was heard, even when the reader was silent', () => {
      const result = compareCase(ruleFixture, 0, withRule('quiet'), said(), 'orca');
      expect(result.usabl).toBe(true);
      expect(result.category).toBe('usabl-only');
    });

    it('a gap is never agreement', () => {
      const result = compareCase(ruleFixture, 0, withRule('gap'), said(), 'orca');
      expect(result.usabl).toBe('gap');
      expect(result.category).toBeNull();
    });

    it('a rule that did not run is absent, never agreement', () => {
      const result = compareCase(ruleFixture, 0, withRule(null), said(), 'orca');
      expect(result.usabl).toBe('absent');
      expect(result.category).toBeNull();
    });
  });
});

describe('lowerBound95', () => {
  it('gives the one-sided 95% Clopper-Pearson lower bound', () => {
    expect(lowerBound95(9, 9)).toBeCloseTo(0.7169, 3);
    expect(lowerBound95(4, 4)).toBeCloseTo(0.4729, 3);
    expect(lowerBound95(1, 1)).toBeCloseTo(0.05, 3);
    expect(lowerBound95(8, 9)).toBeCloseTo(0.5709, 3);
    expect(lowerBound95(9, 10)).toBeCloseTo(0.6058, 3);
    expect(lowerBound95(0, 3)).toBe(0);
  });

  it('has no bound with no cases', () => {
    expect(lowerBound95(0, 0)).toBeNull();
  });
});
