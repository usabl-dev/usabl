import { describe, expect, it } from 'vitest';
import type { Result } from '../../src/contracts/index.js';
import { STALE_REGION_LISTING_NOTE_REF, UNREAD_REGION_NOTE_REF } from '../../src/output/notes.js';
import { describeVerdict, formatVerdictLine, formatVerdictWord } from '../../src/output/verdict-line.js';

const baseResult = (over: Partial<Result>): Result => ({
  schemaVersion: 'usabl.result.v1',
  verdict: 'verified',
  summary: 'verified: 0 gating finding(s)',
  screens: [],
  coverage: {
    changedFiles: [],
    affected: [],
    unresolvedFiles: [],
    gaps: [],
    nothingToCheck: false,
  },
  findings: [],
  receipt: null,
  dirtyGuardedPaths: [],
  exitCode: 0,
  accessibilityVerdict: null,
  accessibilityExitCode: 0,
  paidDownCount: 0,
  floorHeadroom: [],
  floorUnconfirmed: [],
  ...over,
});

it.each(['screens', 'findings'])('ignores a non-array %s list in a supplied result', field => {
  const line = describeVerdict(baseResult({ [field]: { length: 1 } }));
  expect(line.report?.heading).toBe('Check by hand');
  expect(line.report?.screens).toEqual([]);
});

const STATES: Array<{ name: string; result: Result; word: string; exit: number }> = [
  { name: 'verified', result: baseResult({}), word: 'No new accessibility barriers found by automated checks.', exit: 0 },
  { name: 'regression', result: baseResult({ verdict: 'regression', exitCode: 1 }), word: 'REGRESSION', exit: 1 },
  { name: 'not_covered', result: baseResult({ verdict: 'not_covered', exitCode: 3 }), word: 'NOT COVERED', exit: 3 },
  {
    name: 'approval_required',
    result: baseResult({ verdict: 'approval_required', exitCode: 2 }),
    word: 'APPROVAL REQUIRED',
    exit: 2,
  },
  {
    name: 'idle',
    result: baseResult({ verdict: null, exitCode: 0, coverage: { ...baseResult({}).coverage, nothingToCheck: true } }),
    word: 'NO VERDICT: IDLE',
    exit: 0,
  },
  { name: 'crash', result: baseResult({ verdict: null, exitCode: 4 }), word: 'NO VERDICT: RUN FAILED', exit: 4 },
  // A null verdict on a run that had something to check and did not crash. Only a Result composed
  // outside run() has this shape, and it proved nothing, so it is neither idle nor a pass.
  { name: 'no verdict', result: baseResult({ verdict: null, exitCode: 0 }), word: 'NO VERDICT', exit: 0 },
];

describe('describeVerdict', () => {
  for (const state of STATES) {
    it(`names ${state.name} with its word, exit code, and one sentence`, () => {
      const line = describeVerdict(state.result);

      expect(line.word).toBe(state.word);
      expect(line.exitCode).toBe(state.exit);
      expect(line.symbol.length).toBeGreaterThan(0);
      // One sentence: ends with a period and fits inside 80 columns under a two-space indent.
      expect(line.meaning.endsWith('.')).toBe(true);
      expect(line.meaning.length).toBeLessThanOrEqual(78);
      expect(formatVerdictWord(line)).toBe(`${state.word} (exit ${state.exit})`);
      expect(formatVerdictLine(line)).toBe(`${line.symbol} ${state.word} (exit ${state.exit})`);
    });
  }

  it('gives every state a different word and a different symbol', () => {
    const lines = STATES.map((state) => describeVerdict(state.result));

    expect(new Set(lines.map((line) => line.word)).size).toBe(STATES.length);
    // Idle and a failed run share the NO VERDICT prefix on purpose; the symbol still differs.
    expect(new Set(lines.map((line) => line.symbol)).size).toBe(STATES.length);
  });

  it('never lets idle, a failed run, or a run with no verdict name the word verified', () => {
    for (const name of ['idle', 'crash', 'no verdict']) {
      const state = STATES.find((entry) => entry.name === name)!;
      const line = describeVerdict(state.result);
      const text = `${formatVerdictLine(line)} ${line.meaning}`.toLowerCase();

      expect(line.noVerdict).toBe(true);
      expect(text).not.toContain('verified');
      expect(text).toContain('no verdict');
    }
  });

  it('tells a failed run apart from idle', () => {
    const idle = describeVerdict(STATES[4]!.result);
    const crash = describeVerdict(STATES[5]!.result);

    expect(crash.word).toContain('RUN FAILED');
    expect(crash.word).not.toContain('IDLE');
    expect(idle.word).toContain('IDLE');
    expect(idle.word).not.toContain('FAILED');
    expect(crash.meaning).not.toBe(idle.meaning);
  });

  it('reads idle only when there was nothing to check', () => {
    // A null verdict with nothingToCheck false is a run that had something to check and reached no
    // verdict. Printing IDLE there told the reader nothing UI-touching changed, which is the
    // opposite of what happened.
    for (const exitCode of [0, 1, 2, 3] as const) {
      const line = describeVerdict(baseResult({ verdict: null, exitCode }));

      expect(line.word).toBe('NO VERDICT');
      expect(line.word).not.toContain('IDLE');
      expect(line.meaning).toBe('usabl did not reach a verdict, so the run proved nothing about this change.');
      expect(line.noVerdict).toBe(true);
    }
  });

  it('reads the exit code before the verdict so a crash with any verdict shape is a failed run', () => {
    const line = describeVerdict(baseResult({ verdict: null, exitCode: 4, summary: 'unhandled error: boom' }));

    expect(line.word).toBe('NO VERDICT: RUN FAILED');
    expect(line.exitCode).toBe(4);
  });

  // A region the team listed as one the keyboard walk cannot read is a known limit. A verified run
  // with one is still verified, but the first line a reader sees must not read as a full check.
  describe('a run with a region the keyboard walk could not read, listed as a known limit', () => {
    const LIMIT = { ref: UNREAD_REGION_NOTE_REF, reason: 'on screen home, the keyboard walk could not read inside a frame.' };
    const screen = (notes: Array<{ ref: string; reason: string }>) => ({
      screenId: 'home',
      url: 'http://localhost:5173/',
      stops: [],
      drafts: [],
      gaps: [],
      applicability: [],
      notes,
      reachedSelectorPresent: null,
      reachedWhenSelector: null,
    });

    it('says so in the verdict line and the meaning of a verified run', () => {
      const line = describeVerdict(baseResult({ screens: [screen([LIMIT])] }));

      expect(line.word).toBe('No new accessibility barriers found by automated checks.');
      expect(formatVerdictWord(line)).toBe('No new accessibility barriers found by automated checks. (exit 0, with known limits)');
      expect(formatVerdictLine(line)).toBe('✔ No new accessibility barriers found by automated checks. (exit 0, with known limits)');
      // The owner's wording. It is longer than the 78 columns the other meanings fit, so it wraps
      // on a narrow terminal, and it says whose list the unchecked parts come from.
      expect(line.meaning).toBe('Parts your team listed as known limits were not checked. 1 screen as loaded, size not recorded, axe-core version not recorded.');
    });

    it('keeps the note a caller passes after the known limits', () => {
      const line = describeVerdict(baseResult({ screens: [screen([LIMIT])] }));

      expect(formatVerdictWord(line, 'advisory')).toBe('No new accessibility barriers found by automated checks. (exit 0, with known limits, advisory)');
    });

    it('does not mark a run whose notes are about something else, nor a stale listing', () => {
      const other = describeVerdict(
        baseResult({
          screens: [
            screen([
              { ref: 'provider:deque', reason: 'only axe rules ran.' },
              { ref: STALE_REGION_LISTING_NOTE_REF, reason: 'a listing matched no region.' },
            ]),
          ],
        }),
      );

      expect(formatVerdictWord(other)).toBe('No new accessibility barriers found by automated checks. (exit 0)');
      expect(other.meaning).toBe('1 screen as loaded, size not recorded, axe-core version not recorded.');
    });

    it('marks a blocked run too, without changing what its meaning says', () => {
      const line = describeVerdict(baseResult({ verdict: 'regression', exitCode: 1, screens: [screen([LIMIT])] }));

      expect(formatVerdictWord(line)).toBe('REGRESSION (exit 1, with known limits)');
      expect(line.meaning).toBe('This change adds an accessibility barrier. It is blocked until fixed.');
    });
  });

  it('uses no colour: the line carries no escape sequence in any state', () => {
    for (const state of STATES) {
      const line = describeVerdict(state.result);
      expect(`${formatVerdictLine(line)} ${line.meaning}`).not.toContain("\u001b");
    }
  });
});

/**
 * not_covered has two causes, and the meaning says which one held the run.
 *
 * The gate calls a run not_covered when coverage failed (a gap or an unmapped file) or when a new
 * finding could not be decided. The meaning used to say "could not check all of this change" for
 * both, so a run that checked every screen and held one undecided check read as unchecked. The
 * verdict is not chosen here; only the sentence for the verdict the gate wrote.
 */
describe('describeVerdict names what held a not_covered run', () => {
  const undecided: Result['findings'][number] = {
    rule: 'color-contrast',
    layer: 'axe',
    severity: 'serious',
    evidenceClass: 'deterministic',
    screenId: 'clusters',
    elementPath: 'button',
    elementName: 'Save',
    role: 'button',
    whatUserExperiences: '',
    why: '',
    fix: '',
    evidence: {},
    confidence: 'unverified',
    elementKey: 'k',
    identityBasis: 'name',
    status: 'new',
  };
  const gapCoverage = {
    ...baseResult({}).coverage,
    gaps: [{ ref: 'http://127.0.0.1:5173/jobs', state: 'not-covered' as const, reason: 'never opened' }],
  };
  const notCovered = (over: Partial<Result>): Result => baseResult({ verdict: 'not_covered', exitCode: 3, ...over });

  it('keeps the coverage sentence when coverage failed', () => {
    expect(describeVerdict(notCovered({ coverage: gapCoverage })).meaning).toBe(
      'usabl could not check all of this change, so it is blocked as unproven.',
    );
  });

  it('says the change was checked when the only cause is an undecided check', () => {
    const line = describeVerdict(notCovered({ findings: [undecided] }));

    expect(line.meaning).toBe('Checked, but some checks could not decide. A person must review them to pass.');
    expect(line.meaning).not.toContain('could not check');
    expect(line.meaning.length).toBeLessThanOrEqual(78);
  });

  it('says both when coverage failed and a check could not decide', () => {
    const line = describeVerdict(notCovered({ coverage: gapCoverage, findings: [undecided] }));

    expect(line.meaning).toBe('usabl could not check all of this change, and some checks could not decide.');
    expect(line.meaning.length).toBeLessThanOrEqual(78);
  });

  it('keeps the coverage sentence when an undecided check is already recorded debt', () => {
    // Carried uncertainty does not block, so it is not the cause and the sentence does not name it.
    const carried = { ...undecided, status: 'carried' as const };
    expect(describeVerdict(notCovered({ coverage: gapCoverage, findings: [carried] })).meaning).toBe(
      'usabl could not check all of this change, so it is blocked as unproven.',
    );
  });

  it('keeps the coverage sentence when it cannot see either cause', () => {
    expect(describeVerdict(notCovered({})).meaning).toBe(
      'usabl could not check all of this change, so it is blocked as unproven.',
    );
  });
});
