/**
 * The transcript says "not checked" and "not pressed" for a control in that state. Read as whole
 * words, "not checked" holds "checked", so a required "checked" would pass on a box that is not
 * checked. A word said right after "not" does not count. Missing a match is the safe side: it gives
 * a finding, never a pass.
 */
import { describe, expect, it } from 'vitest';
import type { AnnouncementToken } from '../../src/contracts/index.js';
import { obligationSatisfied } from '../../src/voicing/normalize.js';

const name = (text: string): AnnouncementToken => ({ kind: 'name', text, fromTree: true, source: 'ax-tree' });
const role = (text: string): AnnouncementToken => ({ kind: 'role', text, fromTree: true, source: 'ax-tree' });
const state = (text: string): AnnouncementToken => ({ kind: 'state', text, fromTree: true, source: 'ax-tree' });
const live = (text: string): AnnouncementToken => ({ kind: 'live', text, fromTree: false, source: 'attribute' });

describe('obligationSatisfied does not count a word said right after "not"', () => {
  it('does not take "not checked" for a required "checked"', () => {
    expect(obligationSatisfied(['checked'], [name('Subscribe'), role('checkbox'), state('not checked')])).toBe(false);
  });

  it('takes "not checked" for a required "not checked"', () => {
    expect(obligationSatisfied(['not checked'], [name('Subscribe'), role('checkbox'), state('not checked')])).toBe(true);
  });

  it('does not take "not saved" in live text for a required "saved"', () => {
    expect(obligationSatisfied(['saved'], [live('Changes not saved')])).toBe(false);
  });

  it('still counts the word when "not" is only the end of the word before it', () => {
    expect(obligationSatisfied(['checked'], [name('Knot'), state('checked')])).toBe(true);
  });

  it('still counts a later use of the word that does not come after "not"', () => {
    expect(obligationSatisfied(['saved'], [live('Draft not saved, then saved')])).toBe(true);
  });
});

// The right single quote and the modifier letter apostrophe, written as code points so the test
// reads the same in any editor.
const RIGHT_QUOTE = String.fromCodePoint(0x2019);
const MODIFIER_APOSTROPHE = String.fromCodePoint(0x02bc);

describe('obligationSatisfied does not count a word said right after a contraction of "not" or "cannot"', () => {
  // Normalizing turns "isn't" into "isn t", so the word before the match was "t" and the match
  // counted. These are the most common negations in interface text.
  it.each([
    ['checked', "Box isn't checked"],
    ['checked', `Box isn${RIGHT_QUOTE}t checked`],
    ['checked', `Box isn${MODIFIER_APOSTROPHE}t checked`],
    ['saved', "Draft wasn't saved"],
    ['save', "You can't save"],
    ['save', 'Cannot save'],
  ])('does not take %j in %j', (required, text) => {
    expect(obligationSatisfied([required], [live(text)])).toBe(false);
  });

  it.each([
    ["isn't checked", "Box isn't checked"],
    ['cannot save', 'Cannot save'],
  ])('takes %j in %j when the requirement names the negation', (required, text) => {
    expect(obligationSatisfied([required], [live(text)])).toBe(true);
  });

  it('still counts a word after a word that only ends in t', () => {
    expect(obligationSatisfied(['saved'], [live('Draft sent, saved')])).toBe(true);
    expect(obligationSatisfied(['checked'], [name('Cat'), state('checked')])).toBe(true);
  });

  // Every English contraction of "not" whose stem ends in "n", typed with the plain apostrophe and
  // with the modifier letter apostrophe.
  it.each([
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
  ])('does not take a word right after %s\'t', (stem) => {
    expect(obligationSatisfied(['saved'], [live(`It ${stem}'t saved`)])).toBe(false);
    expect(obligationSatisfied(['saved'], [live(`It ${stem}${MODIFIER_APOSTROPHE}t saved`)])).toBe(false);
  });

  // The rarer contractions were left off the fixed list of stems, so each of these met "save".
  it.each([
    ['save', "You mightn't save"],
    ['save', "You shan't save"],
    ['save', "I daren't save"],
    ['save', "You oughtn't save"],
  ])('does not take %j in %j', (required, text) => {
    expect(obligationSatisfied([required], [live(text)])).toBe(false);
  });

  // Any word that ended in "n" followed by the word "t" read as a contraction, so a name such as a
  // spreadsheet's "Column T" stopped the word after it. Only the stems of real contractions count.
  it.each([
    ['selected', 'Column T selected'],
    ['saved', 'Plan T saved'],
    ['saved', 'Option T saved'],
    ['saved', `Plan${MODIFIER_APOSTROPHE}t saved`],
  ])('takes %j in %j, where the word before t is not a contraction', (required, text) => {
    expect(obligationSatisfied([required], [live(text)])).toBe(true);
  });
});

describe('obligationSatisfied does not count a word that a negating prefix is joined to by a hyphen', () => {
  // The hyphen became a space, so "un-checked" held the whole word "checked" and a page that said
  // the opposite passed.
  it.each([
    ['checked', 'Box un-checked'],
    ['checked', 'Box Un-checked'],
    ['compliant', 'Non-compliant'],
    ['deleted', 'non-deleted rows'],
  ])('does not take %j in %j', (required, text) => {
    expect(obligationSatisfied([required], [live(text)])).toBe(false);
  });

  it('takes the hyphenated word itself, written with or without the hyphen', () => {
    expect(obligationSatisfied(['non-compliant'], [live('Non-compliant')])).toBe(true);
    expect(obligationSatisfied(['noncompliant'], [live('Non-compliant')])).toBe(true);
    expect(obligationSatisfied(['un-checked'], [state('unchecked')])).toBe(true);
  });

  it('keeps a prefix that does not negate working as before', () => {
    expect(obligationSatisfied(['checked'], [live('Box pre-checked')])).toBe(true);
    expect(obligationSatisfied(['checked'], [live('Box re-checked')])).toBe(true);
    expect(obligationSatisfied(['pre-checked'], [live('Box pre-checked')])).toBe(true);
  });

  it('reads the prefix only as a whole word', () => {
    expect(obligationSatisfied(['compliant'], [live('Fun-compliant')])).toBe(true);
  });
});

describe('obligationSatisfied does not count a word said right after "partially"', () => {
  // A reader can say "partially checked" for a mixed box, and a page can say "Partially saved".
  it('does not take "partially checked" or "Partially saved" for the plain word', () => {
    expect(obligationSatisfied(['checked'], [name('Select all'), live('partially checked')])).toBe(false);
    expect(obligationSatisfied(['saved'], [live('Partially saved')])).toBe(false);
  });
});
