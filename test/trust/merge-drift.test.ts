/**
 * The judge for guarded policy drift after the user merges the trusted branch in. A guarded file
 * whose new identity is the one the start tip holds is that merge. Every other drifted name still
 * drifts, and so does everything when the start tip cannot be read.
 */
import { describe, expect, it } from 'vitest';
import { CHECKOUT_START_NAME, EMPTY_SUBMODULES_NAME, SPARSE_STATE_NAME } from '../../src/deps/worktree.js';
import { ACCEPTED_DEBT_NAME } from '../../src/trust/debt-pin.js';
import { HISTORY_HEAD_NAME } from '../../src/trust/history-pin.js';
import { MAIN_TIP_NAME } from '../../src/trust/main-tip-pin.js';
import { driftAfterMerge, isGuardedFilePinName } from '../../src/trust/merge-drift.js';

const A = 'v4:' + 'a'.repeat(64);
const B = 'v4:' + 'b'.repeat(64);
const C = 'v4:' + 'c'.repeat(64);
const RESERVED = [SPARSE_STATE_NAME, EMPTY_SUBMODULES_NAME, CHECKOUT_START_NAME, HISTORY_HEAD_NAME, ACCEPTED_DEBT_NAME, MAIN_TIP_NAME];

describe('driftAfterMerge', () => {
  it('accepts a guarded file whose new identity is the one at the start tip', () => {
    expect(driftAfterMerge(['.usabl-evidence.json'], { '.usabl-evidence.json': B }, { '.usabl-evidence.json': B })).toEqual([]);
  });

  it('keeps a guarded file that differs from the start tip, and accepts the others', () => {
    const next = { '.usabl-evidence.json': B, '.usabl-waivers.json': C };
    const atStart = { '.usabl-evidence.json': B, '.usabl-waivers.json': A };
    expect(driftAfterMerge(['.usabl-evidence.json', '.usabl-waivers.json'], next, atStart)).toEqual(['.usabl-waivers.json']);
  });

  it('matches an absent file only with an absent file', () => {
    // Gone now and at the start tip: the merge removed it, as main did.
    expect(driftAfterMerge(['policy/old.json'], {}, {})).toEqual([]);
    // Gone now, held at the start tip, or the other way round: still drift.
    expect(driftAfterMerge(['policy/old.json'], {}, { 'policy/old.json': A })).toEqual(['policy/old.json']);
    expect(driftAfterMerge(['policy/new.json'], { 'policy/new.json': A }, {})).toEqual(['policy/new.json']);
  });

  it('exempts nothing when the start tip could not be read', () => {
    expect(driftAfterMerge(['.usabl-evidence.json'], { '.usabl-evidence.json': B }, null)).toEqual(['.usabl-evidence.json']);
  });

  it('never exempts the checkout state, the history head, the accepted debt or the main tip', () => {
    for (const name of RESERVED) {
      expect(isGuardedFilePinName(name)).toBe(false);
      expect(driftAfterMerge([name], { [name]: B }, { [name]: B })).toEqual([name]);
    }
    // Nor any other name under .git, where git stores no file.
    expect(driftAfterMerge(['.git/config'], { '.git/config': B }, { '.git/config': B })).toEqual(['.git/config']);
    expect(isGuardedFilePinName('.usabl-evidence.json')).toBe(true);
  });

  it('returns the paths that still drift sorted, whatever order they came in', () => {
    expect(driftAfterMerge(['b.json', 'a.json'], { 'a.json': A, 'b.json': A }, { 'a.json': B, 'b.json': B })).toEqual(['a.json', 'b.json']);
  });
});
