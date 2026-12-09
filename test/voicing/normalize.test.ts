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
