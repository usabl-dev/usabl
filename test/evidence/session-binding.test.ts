import { describe, expect, it } from 'vitest';
import { hashSession, isSessionHash, NO_SESSION, receiptSessionProblem } from '../../src/evidence/session-binding.js';

const contents = (value: string): unknown => ({ cookies: [{ name: 'sid', value, expires: -1 }], origins: [] });

describe('the session a receipt records', () => {
  it('is none, or a hash that follows the contents and not their order', () => {
    expect(hashSession(null)).toBe(NO_SESSION);
    const hash = hashSession(contents('one'));
    expect(isSessionHash(hash)).toBe(true);
    expect(hash).not.toBe(NO_SESSION);
    expect(hashSession({ origins: [], cookies: [{ expires: -1, value: 'one', name: 'sid' }] })).toBe(hash);
    expect(hashSession(contents('two'))).not.toBe(hash);
    // An empty state is still a session, and not the same as none.
    expect(hashSession({})).not.toBe(NO_SESSION);
  });

  it('is null for contents that have no hash, and never a value two sessions share', () => {
    expect(hashSession(JSON.parse('{"cookies":[{"expires":1e999}]}'))).toBeNull();
  });

  it('answers only a stop with the same session, and gives a reason with no hash in it', () => {
    const one = hashSession(contents('one')) ?? '';
    const two = hashSession(contents('two')) ?? '';
    expect(receiptSessionProblem(NO_SESSION, NO_SESSION)).toBeNull();
    expect(receiptSessionProblem(one, one)).toBeNull();
    for (const [recorded, current] of [
      [undefined, NO_SESSION],
      [undefined, one],
      [undefined, undefined],
      [one, undefined],
      [one, null],
      [NO_SESSION, null],
      [NO_SESSION, one],
      [one, NO_SESSION],
      [one, two],
    ] as const) {
      const problem = receiptSessionProblem(recorded, current);
      expect(problem).not.toBeNull();
      expect(problem).not.toMatch(/[0-9a-f]{8}/u);
    }
  });
});
