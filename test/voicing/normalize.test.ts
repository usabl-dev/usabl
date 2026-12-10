import { describe, expect, it } from 'vitest';
import { normalizeToken, obligationSatisfied } from '../../src/voicing/normalize.js';

describe('normalizeToken', () => {
  it('normalizes punctuation and case for matching', () => {
    expect(normalizeToken('Save Changes!')).toBe('save changes');
  });

  it('collapses repeated whitespace and trims boundaries', () => {
    expect(normalizeToken('  Save   Changes  ')).toBe('save changes');
  });

  it('maps null to an empty token', () => {
    expect(normalizeToken(null)).toBe('');
  });

  it('keeps plain role text stable', () => {
    expect(normalizeToken('dialog')).toBe('dialog');
  });
});

// Invisible format characters, written as code points so the test reads the same in any editor.
const SOFT_HYPHEN = String.fromCodePoint(0xad);
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);

describe('normalizeToken removes invisible format characters', () => {
  // A reader skips these characters, and a page cannot be seen to hold them. Each one became a space
  // and split the word, so "un" and a soft hyphen before "checked" held the whole word "checked".
  it.each([
    ['soft hyphen', 0xad],
    ['zero width space', 0x200b],
    ['zero width non-joiner', 0x200c],
    ['zero width joiner', 0x200d],
    ['left-to-right mark', 0x200e],
    ['right-to-left mark', 0x200f],
    ['word joiner', 0x2060],
    ['first strong isolate', 0x2068],
    ['zero width no-break space', 0xfeff],
    ['combining grapheme joiner', 0x34f],
    ['variation selector 16', 0xfe0f],
    ['Hangul filler', 0x3164],
  ])('removes the %s inside a word', (_label, point) => {
    expect(normalizeToken(`un${String.fromCodePoint(point)}checked`)).toBe('unchecked');
  });

  it('does not take un, a soft hyphen, and checked for a required "checked"', () => {
    expect(obligationSatisfied(['checked'], [{ text: `Box un${SOFT_HYPHEN}checked` }])).toBe(false);
    expect(obligationSatisfied(['checked'], [{ text: `Box un${ZERO_WIDTH_SPACE}checked` }])).toBe(false);
  });

  it('takes a word that a soft hyphen splits for the whole word', () => {
    expect(obligationSatisfied(['gespeichert'], [{ text: `Ge${SOFT_HYPHEN}speichert` }])).toBe(true);
  });
});

describe('matching words in any script', () => {
  it('keeps letters, digits, and marks in every script', () => {
    expect(normalizeToken('削除')).toBe('削除');
    expect(normalizeToken('Ligne supprimée !')).toBe('ligne supprimée');
    expect(normalizeToken('हटाया गया')).toBe('हटाया गया');
  });

  it('matches a non-Latin token only when the announcement holds it', () => {
    expect(obligationSatisfied(['削除'], [{ text: '行を削除しました' }])).toBe(true);
    // A token that compared as empty used to be found in every announcement, so this passed on
    // words that never said it.
    expect(obligationSatisfied(['削除'], [{ text: '保存しました' }])).toBe(false);
  });

  it('still matches whole words only in a script written with spaces', () => {
    expect(obligationSatisfied(['gelöscht'], [{ text: 'Zeile ungelöscht' }])).toBe(false);
    expect(obligationSatisfied(['gelöscht'], [{ text: 'Zeile gelöscht' }])).toBe(true);
  });

  // Han, Hiragana, Katakana, Thai, Lao, Khmer, and Myanmar are written without spaces between
  // words, so a word boundary rule would miss every phrase inside a longer run. Where a script like
  // that meets the match, the match counts as it did before whole words, which is a stated limit:
  // a negated or longer word still satisfies the shorter one.
  it('keeps matching inside a run of a script written without spaces, as a stated limit', () => {
    expect(obligationSatisfied(['削除'], [{ text: '未削除' }])).toBe(true);
    expect(obligationSatisfied(['บันทึก'], [{ text: 'ไม่บันทึกแล้ว' }])).toBe(true);
  });

  it('keeps matching where a word meets a script written without spaces', () => {
    expect(obligationSatisfied(['ok'], [{ text: '削除ok' }])).toBe(true);
    expect(obligationSatisfied(['削除'], [{ text: 'abc削除' }])).toBe(true);
  });
});
