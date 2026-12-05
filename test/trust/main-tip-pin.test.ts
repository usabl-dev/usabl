/**
 * The tip of the trusted branch in the session pins, and the judgment of a later stop's tip. A fetch
 * moves the tip forward. Anything else that moves it, or a stop that cannot compare policy with a tip
 * an earlier stop could compare it with, is drift.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { judgeMainTip, MAIN_TIP_NAME, mainTipPin, readMainTipPin, startTipFor } from '../../src/trust/main-tip-pin.js';

const T1 = '1'.repeat(40);
const T2 = '2'.repeat(40);

describe('the main tip pin', () => {
  it('lives under .git, where git never stores a path, and has the session pin prefix', () => {
    expect(MAIN_TIP_NAME).toBe('.git/usabl/main-tip');
    expect(mainTipPin({ commit: T1, policyJudged: true, start: T1 })).toMatch(/^v4:[0-9a-f]{64}:/u);
  });

  it('reads back what it pinned, and refuses anything else', () => {
    expect(readMainTipPin(mainTipPin({ commit: T1, policyJudged: true, start: T1 }))).toEqual({ commit: T1, policyJudged: true, start: T1 });
    expect(readMainTipPin(mainTipPin({ commit: T2, policyJudged: false, start: T1 }))).toEqual({ commit: T2, policyJudged: false, start: T1 });
    const pin = mainTipPin({ commit: T1, policyJudged: true, start: T1 });
    expect(readMainTipPin(undefined)).toBeNull();
    expect(readMainTipPin(pin.replace(/^v4:[0-9a-f]{64}/u, `v4:${'0'.repeat(64)}`))).toBeNull();
    expect(readMainTipPin(`v4:${'0'.repeat(64)}:`)).toBeNull();
    expect(readMainTipPin('v4:accepted-debt-not-read')).toBeNull();
    // A pin of other text with a matching hash is still not a main tip pin.
    expect(readMainTipPin(mainTipPin({ commit: 'not a commit', policyJudged: true, start: null }))).toBeNull();
  });

  it('pins the first tip a session sees', () => {
    expect(judgeMainTip(undefined, { commit: T1, policyJudged: true, start: T1 }, null)).toEqual({ kind: 'pin' });
    expect(judgeMainTip(undefined, null, null)).toEqual({ kind: 'kept' });
  });

  it('keeps the same tip, and pins it again once policy there could be compared', () => {
    const judged = mainTipPin({ commit: T1, policyJudged: true, start: T1 });
    const notJudged = mainTipPin({ commit: T1, policyJudged: false, start: T1 });
    expect(judgeMainTip(judged, { commit: T1, policyJudged: true, start: T1 }, null)).toEqual({ kind: 'kept' });
    expect(judgeMainTip(notJudged, { commit: T1, policyJudged: false, start: T1 }, null)).toEqual({ kind: 'kept' });
    expect(judgeMainTip(notJudged, { commit: T1, policyJudged: true, start: T1 }, null)).toEqual({ kind: 'pin' });
  });

  it('pins a tip that a fetch moved forward', () => {
    const pinned = mainTipPin({ commit: T1, policyJudged: true, start: T1 });
    expect(judgeMainTip(pinned, { commit: T2, policyJudged: true, start: T1 }, true)).toEqual({ kind: 'pin' });
  });

  it('is drift when the tip moved back, was rewritten, or the move cannot be read', () => {
    const pinned = mainTipPin({ commit: T1, policyJudged: true, start: T1 });
    expect(judgeMainTip(pinned, { commit: T2, policyJudged: true, start: T1 }, false)).toEqual({ kind: 'drift', cause: 'moved' });
    expect(judgeMainTip(pinned, { commit: T2, policyJudged: true, start: T1 }, null)).toEqual({ kind: 'drift', cause: 'unreadable' });
  });

  it('is drift when the trusted branch is gone, or the pin cannot be read', () => {
    expect(judgeMainTip(mainTipPin({ commit: T1, policyJudged: true, start: T1 }), null, null)).toEqual({ kind: 'drift', cause: 'gone' });
    expect(judgeMainTip('v4:garbage', { commit: T1, policyJudged: true, start: T1 }, null)).toEqual({ kind: 'drift', cause: 'unreadable' });
  });

  it('is drift when an earlier stop compared policy with the tip and this one cannot', () => {
    const pinned = mainTipPin({ commit: T1, policyJudged: true, start: T1 });
    expect(judgeMainTip(pinned, { commit: T1, policyJudged: false, start: T1 }, null)).toEqual({ kind: 'drift', cause: 'not-judged' });
    expect(judgeMainTip(pinned, { commit: T2, policyJudged: false, start: T1 }, true)).toEqual({ kind: 'drift', cause: 'not-judged' });
    // A session that could never compare it keeps going, with the notice on every stop.
    const never = mainTipPin({ commit: T1, policyJudged: false, start: T1 });
    expect(judgeMainTip(never, { commit: T2, policyJudged: false, start: T1 }, true)).toEqual({ kind: 'pin' });
  });
});

describe('the start tip in the main tip pin', () => {
  it('reads back a start tip or null, and refuses anything else there', () => {
    expect(readMainTipPin(mainTipPin({ commit: T2, policyJudged: true, start: null }))).toEqual({ commit: T2, policyJudged: true, start: null });
    expect(readMainTipPin(mainTipPin({ commit: T2, policyJudged: true, start: 'main' }))).toBeNull();
    // A pin of three fields, without the start tip, is not read.
    const text = JSON.stringify(['main tip', T1, true]);
    const hash = createHash('sha256').update(`usabl session pin\n${text}`, 'utf8').digest('hex');
    expect(readMainTipPin(`v4:${hash}:${Buffer.from(text, 'utf8').toString('base64')}`)).toBeNull();
  });

  it('is set only by the stop that creates the session pins, and carried unchanged by every later pin', () => {
    expect(startTipFor(undefined, T1, true)).toBe(T1);
    // A tip first pinned at a later stop has no start tip.
    expect(startTipFor(undefined, T1, false)).toBeNull();
    const first = mainTipPin({ commit: T1, policyJudged: true, start: T1 });
    expect(startTipFor(first, T2, false)).toBe(T1);
    const later = mainTipPin({ commit: T2, policyJudged: true, start: null });
    expect(startTipFor(later, T1, false)).toBeNull();
    // A pin that cannot be read gives no start tip.
    expect(startTipFor('v4:garbage', T1, false)).toBeNull();
  });

  it('pins again when only the start tip differs, so it is never lost', () => {
    const pinned = mainTipPin({ commit: T1, policyJudged: true, start: null });
    expect(judgeMainTip(pinned, { commit: T1, policyJudged: true, start: null }, null)).toEqual({ kind: 'kept' });
    expect(judgeMainTip(pinned, { commit: T1, policyJudged: true, start: T1 }, null)).toEqual({ kind: 'pin' });
  });
});
