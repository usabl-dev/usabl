/**
 * The accepted debt pin: what it holds, and when a later run's debt keeps the session.
 */
import { describe, expect, it } from 'vitest';
import type { EvidenceFloor } from '../../src/contracts/index.js';
import { ACCEPTED_DEBT_NAME, ACCEPTED_DEBT_NOT_READ, acceptedDebtPin, judgeAcceptedDebt, readAcceptedDebt } from '../../src/trust/debt-pin.js';
import { identityKey } from '../../src/primitives/identity.js';
import { dialogAt, entryFor, floorOf } from '../history/helpers.js';

const ONE = entryFor(dialogAt(1, { screenId: 'other' }), 3);
const TWO = entryFor(dialogAt(1, { screenId: 'home' }), 2);
const FLOOR = floorOf([ONE, TWO]);

function effective(counts: Array<[typeof ONE, number]>): EvidenceFloor {
  return { version: FLOOR.version, entries: counts.filter(([, count]) => count > 0).map(([entry, count]) => ({ ...entry, count })) };
}

const PINNED = acceptedDebtPin(FLOOR, effective([[ONE, 2], [TWO, 2]]));

describe('the accepted debt pin', () => {
  it('lives under .git, where git never stores a path', () => {
    expect(ACCEPTED_DEBT_NAME).toBe('.git/usabl/accepted-debt');
  });

  it('reads back the counts it pinned, keyed by identity, and pins the same debt the same way', () => {
    const read = readAcceptedDebt(PINNED);
    expect(read?.counts).toEqual(new Map([[identityKey(TWO), 2], [identityKey(ONE), 2]]));
    expect(acceptedDebtPin(FLOOR, { version: 3, entries: [{ ...TWO, count: 2 }, { ...ONE, count: 2 }] })).toBe(PINNED);
    expect(PINNED).toMatch(/^v4:[0-9a-f]{64}:/u);
  });

  it('leaves out an identity whose count is 0, which reads as zero there', () => {
    const zero = entryFor(dialogAt(1, { screenId: 'third' }), 0);
    const floor = floorOf([ONE, TWO, zero]);
    const pinned = acceptedDebtPin(floor, floor);
    const read = readAcceptedDebt(pinned);
    expect(read?.counts).toEqual(new Map([[identityKey(TWO), 2], [identityKey(ONE), 3]]));
    expect(judgeAcceptedDebt(pinned, pinned)).toEqual({ kind: 'kept' });
    expect(judgeAcceptedDebt(pinned, acceptedDebtPin(floor, { version: 3, entries: [ONE, TWO, { ...zero, count: 1 }] }))).toEqual({
      kind: 'rose',
      identities: 1,
    });
  });

  it('reads nothing from a pin that does not match its own hash, or is not a debt pin', () => {
    const [prefix, hash] = PINNED.split(':');
    const other = acceptedDebtPin(FLOOR, effective([[ONE, 3], [TWO, 2]])).split(':')[2];
    expect(readAcceptedDebt(`${prefix ?? ''}:${hash ?? ''}:${other ?? ''}`)).toBeNull();
    expect(readAcceptedDebt(`v4:${'0'.repeat(64)}`)).toBeNull();
    expect(readAcceptedDebt(undefined)).toBeNull();
    expect(readAcceptedDebt('')).toBeNull();
  });
});

describe('a later run against the pinned debt', () => {
  it('keeps the session with the same debt, or a lower count', () => {
    expect(judgeAcceptedDebt(PINNED, PINNED)).toEqual({ kind: 'kept' });
    expect(judgeAcceptedDebt(PINNED, acceptedDebtPin(FLOOR, effective([[ONE, 1], [TWO, 2]])))).toEqual({ kind: 'kept' });
    expect(judgeAcceptedDebt(PINNED, acceptedDebtPin(FLOOR, effective([[ONE, 0], [TWO, 2]])))).toEqual({ kind: 'kept' });
  });

  it('is drift when an identity accepts more than the pin', () => {
    expect(judgeAcceptedDebt(PINNED, acceptedDebtPin(FLOOR, effective([[ONE, 3], [TWO, 2]])))).toEqual({ kind: 'rose', identities: 1 });
  });

  it('is drift when an identity the pin did not hold now accepts one', () => {
    const pinned = acceptedDebtPin(FLOOR, effective([[ONE, 0], [TWO, 2]]));
    expect(judgeAcceptedDebt(pinned, acceptedDebtPin(FLOOR, effective([[ONE, 1], [TWO, 2]])))).toEqual({ kind: 'rose', identities: 1 });
  });

  it('is drift under another floor, even with lower counts', () => {
    const other = floorOf([{ ...ONE, count: 4 }, TWO]);
    expect(judgeAcceptedDebt(PINNED, acceptedDebtPin(other, effective([[ONE, 1]])))).toEqual({ kind: 'other-floor' });
  });

  it('is drift against the marker a first stop pins when it could not read the debt', () => {
    // The marker has the session pin prefix, so the pins still read as current, but it is no debt pin.
    expect(ACCEPTED_DEBT_NOT_READ.startsWith('v4:')).toBe(true);
    expect(readAcceptedDebt(ACCEPTED_DEBT_NOT_READ)).toBeNull();
    expect(judgeAcceptedDebt(ACCEPTED_DEBT_NOT_READ, PINNED)).toEqual({ kind: 'not-read-at-start' });
    expect(judgeAcceptedDebt(ACCEPTED_DEBT_NOT_READ, undefined)).toEqual({ kind: 'not-read-at-start' });
    expect(judgeAcceptedDebt(PINNED, ACCEPTED_DEBT_NOT_READ)).toEqual({ kind: 'unreadable', which: 'now' });
  });

  it('is drift when either side cannot be read', () => {
    expect(judgeAcceptedDebt(undefined, PINNED)).toEqual({ kind: 'unreadable', which: 'pinned' });
    expect(judgeAcceptedDebt('v4:abc', PINNED)).toEqual({ kind: 'unreadable', which: 'pinned' });
    expect(judgeAcceptedDebt(PINNED, undefined)).toEqual({ kind: 'unreadable', which: 'now' });
  });
});
