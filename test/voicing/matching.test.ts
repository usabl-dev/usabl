import { describe, expect, it } from 'vitest';
import type { AnnouncementToken } from '../../src/contracts/index.js';
import { obligationSatisfied } from '../../src/voicing/normalize.js';

const name = (text: string): AnnouncementToken => ({
  kind: 'name',
  text,
  fromTree: true,
  source: 'ax-tree',
});

const role = (text: string): AnnouncementToken => ({ kind: 'role', text, fromTree: true, source: 'ax-tree' });

const state = (text: string): AnnouncementToken => ({ kind: 'state', text, fromTree: true, source: 'ax-tree' });

const live = (text: string): AnnouncementToken => ({
  kind: 'live',
  text,
  fromTree: false,
  source: 'attribute',
});

describe('obligationSatisfied', () => {
  it('ignores punctuation differences in observed text', () => {
    expect(obligationSatisfied(['cluster deleted successfully'], [name('Cluster deleted, successfully.')])).toBe(true);
  });

  it('matches required phrases that span adjacent tokens', () => {
    expect(obligationSatisfied(['confirm deletion'], [name('Confirm'), name('deletion')])).toBe(true);
  });

  it('uses live tokens when toasts only arrive as live announcements', () => {
    expect(obligationSatisfied(['Cluster deleted'], [name('Delete'), live('Cluster deleted successfully')])).toBe(true);
  });

  it('keeps genuine misses as misses', () => {
    expect(obligationSatisfied(['Cluster deleted'], [name('Loading')])).toBe(false);
  });

  it('requires every required token to be present', () => {
    expect(obligationSatisfied(['Cluster deleted', 'success'], [live('Cluster deleted')])).toBe(false);
    expect(obligationSatisfied(['Cluster deleted', 'success'], [live('Cluster deleted'), live('Alert: success')])).toBe(
      true,
    );
  });
});

describe('obligationSatisfied matches whole words only', () => {
  // A substring match read the opposite word as the required one, so a page that said the
  // opposite of what a user must hear passed.
  it('does not take "unchecked" for a required "checked"', () => {
    expect(obligationSatisfied(['checked'], [name('Subscribe'), state('unchecked')])).toBe(false);
  });

  it('does not take "undeleted" for a required "deleted"', () => {
    expect(obligationSatisfied(['deleted'], [live('Row undeleted')])).toBe(false);
  });

  it('does not take "unsaved" for a required "saved"', () => {
    expect(obligationSatisfied(['saved'], [live('You have unsaved changes')])).toBe(false);
  });

  it('does not take the start of a longer word for a required word', () => {
    expect(obligationSatisfied(['check'], [state('checked')])).toBe(false);
  });

  it('still matches a phrase that spans two announcements', () => {
    expect(obligationSatisfied(['updates checkbox'], [name('Subscribe to updates'), role('checkbox')])).toBe(true);
  });

  it('finds a whole word after a part-word use of it earlier in the text', () => {
    expect(obligationSatisfied(['saved'], [live('Unsaved changes were saved')])).toBe(true);
  });
});

describe('obligationSatisfied reads a required "on" or "off" only from the state of the stop', () => {
  // A switch says "on" or "off", and names often hold those words, as in "Turn on Wi-Fi". Read
  // from the whole stop, a switch that is off and named "Turn on Wi-Fi" met a required "on".
  const stop = (label: string, words: string) => [name(label), role('switch'), state('focusable'), state('focused'), state(words)];

  it('does not take "on" in the name of a switch that is off', () => {
    expect(obligationSatisfied(['on'], stop('Turn on Wi-Fi', 'off'))).toBe(false);
  });

  it('does not take "off" in the name of a switch that is on', () => {
    expect(obligationSatisfied(['off'], stop('Turn off alerts', 'on'))).toBe(false);
  });

  it('takes the state of the switch, in any case', () => {
    expect(obligationSatisfied(['on'], stop('Turn on Wi-Fi', 'on'))).toBe(true);
    expect(obligationSatisfied(['Off'], stop('Dark mode', 'off'))).toBe(true);
  });

  it('does not take "on" from live text or from text with no kind', () => {
    expect(obligationSatisfied(['on'], [name('Dark mode'), live('Dark mode on')])).toBe(false);
    expect(obligationSatisfied(['on'], [{ text: 'on' }])).toBe(false);
  });

  it('reads a longer phrase that holds "on" from every word, as before', () => {
    expect(obligationSatisfied(['dark mode on'], [name('Dark mode'), live('Dark mode on')])).toBe(true);
    expect(obligationSatisfied(['turn on'], stop('Turn on Wi-Fi', 'off'))).toBe(true);
  });
});
