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
