/**
 * The tip of the trusted branch in the session pins, and the judgment of a later stop's tip. A fetch
 * moves the tip forward. Anything else that moves it, or a stop that cannot compare policy with a tip
 * an earlier stop could compare it with, is drift.
 */
import { describe, expect, it } from 'vitest';
import { judgeMainTip, MAIN_TIP_NAME, mainTipPin, readMainTipPin } from '../../src/trust/main-tip-pin.js';

const T1 = '1'.repeat(40);
const T2 = '2'.repeat(40);

describe('the main tip pin', () => {
  it('lives under .git, where git never stores a path, and has the session pin prefix', () => {
    expect(MAIN_TIP_NAME).toBe('.git/usabl/main-tip');
    expect(mainTipPin({ commit: T1, policyJudged: true })).toMatch(/^v4:[0-9a-f]{64}:/u);
  });

  it('reads back what it pinned, and refuses anything else', () => {
    expect(readMainTipPin(mainTipPin({ commit: T1, policyJudged: true }))).toEqual({ commit: T1, policyJudged: true });
    expect(readMainTipPin(mainTipPin({ commit: T2, policyJudged: false }))).toEqual({ commit: T2, policyJudged: false });
    const pin = mainTipPin({ commit: T1, policyJudged: true });
    expect(readMainTipPin(undefined)).toBeNull();
    expect(readMainTipPin(pin.replace(/^v4:[0-9a-f]{64}/u, `v4:${'0'.repeat(64)}`))).toBeNull();
    expect(readMainTipPin(`v4:${'0'.repeat(64)}:`)).toBeNull();
    expect(readMainTipPin('v4:accepted-debt-not-read')).toBeNull();
    // A pin of other text with a matching hash is still not a main tip pin.
    expect(readMainTipPin(mainTipPin({ commit: 'not a commit', policyJudged: true }))).toBeNull();
  });

  it('pins the first tip a session sees', () => {
    expect(judgeMainTip(undefined, { commit: T1, policyJudged: true }, null)).toEqual({ kind: 'pin' });
    expect(judgeMainTip(undefined, null, null)).toEqual({ kind: 'kept' });
  });

  it('keeps the same tip, and pins it again once policy there could be compared', () => {
    const judged = mainTipPin({ commit: T1, policyJudged: true });
    const notJudged = mainTipPin({ commit: T1, policyJudged: false });
    expect(judgeMainTip(judged, { commit: T1, policyJudged: true }, null)).toEqual({ kind: 'kept' });
    expect(judgeMainTip(notJudged, { commit: T1, policyJudged: false }, null)).toEqual({ kind: 'kept' });
    expect(judgeMainTip(notJudged, { commit: T1, policyJudged: true }, null)).toEqual({ kind: 'pin' });
  });

  it('pins a tip that a fetch moved forward', () => {
    const pinned = mainTipPin({ commit: T1, policyJudged: true });
    expect(judgeMainTip(pinned, { commit: T2, policyJudged: true }, true)).toEqual({ kind: 'pin' });
  });

  it('is drift when the tip moved back, was rewritten, or the move cannot be read', () => {
    const pinned = mainTipPin({ commit: T1, policyJudged: true });
    expect(judgeMainTip(pinned, { commit: T2, policyJudged: true }, false)).toEqual({ kind: 'drift', cause: 'moved' });
    expect(judgeMainTip(pinned, { commit: T2, policyJudged: true }, null)).toEqual({ kind: 'drift', cause: 'unreadable' });
  });

  it('is drift when the trusted branch is gone, or the pin cannot be read', () => {
    expect(judgeMainTip(mainTipPin({ commit: T1, policyJudged: true }), null, null)).toEqual({ kind: 'drift', cause: 'gone' });
    expect(judgeMainTip('v4:garbage', { commit: T1, policyJudged: true }, null)).toEqual({ kind: 'drift', cause: 'unreadable' });
  });

  it('is drift when an earlier stop compared policy with the tip and this one cannot', () => {
    const pinned = mainTipPin({ commit: T1, policyJudged: true });
    expect(judgeMainTip(pinned, { commit: T1, policyJudged: false }, null)).toEqual({ kind: 'drift', cause: 'not-judged' });
    expect(judgeMainTip(pinned, { commit: T2, policyJudged: false }, true)).toEqual({ kind: 'drift', cause: 'not-judged' });
    // A session that could never compare it keeps going, with the notice on every stop.
    const never = mainTipPin({ commit: T1, policyJudged: false });
    expect(judgeMainTip(never, { commit: T2, policyJudged: false }, true)).toEqual({ kind: 'pin' });
  });
});
