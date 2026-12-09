/**
 * The overdue debt policy in the gate. With deadlines given, accepted debt whose deadline has passed
 * blocks a run that checks its screen and is a warning on every other run. Without deadlines the
 * gate decides exactly as it did before the policy existed.
 */
import { describe, expect, it } from 'vitest';
import type { DebtAgeUnknown, DebtDeadline, Draft, GateInput } from '../../src/contracts/index.js';
import { gate } from '../../src/gate/index.js';
import { InputRefusedError } from '../../src/intake/input-refusal.js';
import { coverageFor, dialogAt, entryFor, floorOf, gateInputFor } from '../history/helpers.js';

const NOW = '2026-10-28T00:00:00.000Z';
const PAST = '2026-10-01T00:00:00.000Z';
const FUTURE = '2026-12-01T00:00:00.000Z';
const DIALOG = entryFor(dialogAt(1), 1);
const FLOOR = floorOf([DIALOG]);

function deadline(due: string, over: Partial<DebtDeadline> = {}): DebtDeadline {
  return {
    screenId: DIALOG.screenId, rule: DIALOG.rule, elementKey: DIALOG.elementKey,
    due, source: 'due-date', firstSeen: '2026-09-01T00:00:00.000Z', ...over,
  };
}

function input(drafts: Draft[], screens: string[], deadlines?: DebtDeadline[]): GateInput {
  const base = gateInputFor(FLOOR, drafts, screens);
  return deadlines === undefined ? base : { ...base, debtDeadlines: deadlines };
}

describe('the gate with the overdue debt policy', () => {
  it('blocks a run that checks the screen of overdue debt, naming the screen, rule, age, and due date', () => {
    const out = gate(input([dialogAt(1)], ['clusters'], [deadline(PAST)]));

    expect(out.verdict).toBe('regression');
    expect(out.accessibilityVerdict).toBe('regression');
    expect(out.exitCode).toBe(1);
    expect(out.overdueDebt).toEqual({
      blocking: [{ screenId: 'clusters', rule: DIALOG.rule, barriers: 1, due: PAST, source: 'due-date', ageDays: 57 }],
      elsewhere: [],
      nextDue: null,
    });
    expect(out.summary).toBe('regression: 1 overdue accessibility barrier on a screen this change touches, 1 recorded');
    // The finding stays carried: the floor still accepts it. The policy only adds the block.
    expect(out.findings.map((finding) => finding.status)).toEqual(['carried']);
  });

  it('warns, and does not block, a run that does not check that screen', () => {
    const jobs: Draft = { ...dialogAt(1), screenId: 'jobs' };
    const out = gate({ ...input([], ['jobs'], [deadline(PAST)]), drafts: [], coverage: coverageFor(['jobs']) });

    expect(out.verdict).toBe('verified');
    expect(out.overdueDebt?.blocking).toEqual([]);
    expect(out.overdueDebt?.elsewhere).toEqual([
      { screenId: 'clusters', rule: DIALOG.rule, barriers: 1, due: PAST, source: 'due-date', ageDays: 57 },
    ]);
    expect(out.summary).toBe('verified: nothing blocking, 1 overdue accessibility barrier on other screens, not blocking');
    expect(jobs.screenId).toBe('jobs');
  });

  it('warns on a run with nothing to check', () => {
    const idle = input([], [], [deadline(PAST)]);
    const out = gate({ ...idle, coverage: { ...idle.coverage, affected: [], nothingToCheck: true } });

    expect(out.verdict).toBeNull();
    expect(out.exitCode).toBe(0);
    expect(out.overdueDebt?.elsewhere).toHaveLength(1);
    expect(out.summary).toBe('nothing to check (no UI-touching files); 1 overdue accessibility barrier on other screens, not blocking');
  });

  it('does not block before the deadline, and names the deadline a receipt must bind', () => {
    const out = gate(input([dialogAt(1)], ['clusters'], [deadline(FUTURE)]));

    expect(out.verdict).toBe('verified');
    expect(out.overdueDebt).toEqual({ blocking: [], elsewhere: [], nextDue: FUTURE });
    expect(out.summary).toBe('verified: nothing blocking, 1 recorded');
  });

  it('counts the deadline as passed at the exact moment it is reached', () => {
    const out = gate(input([dialogAt(1)], ['clusters'], [deadline(NOW)]));

    expect(out.verdict).toBe('regression');
  });

  it('uses the earlier of two deadlines for one identity', () => {
    const out = gate(input([dialogAt(1)], ['clusters'], [deadline(FUTURE), deadline(PAST, { source: 'max-age' })]));

    expect(out.overdueDebt?.blocking[0]).toMatchObject({ due: PAST, source: 'max-age' });
  });

  it('does not block when this change fixes the overdue accessibility barrier', () => {
    const out = gate(input([], ['clusters'], [deadline(PAST)]));

    expect(out.verdict).toBe('verified');
    expect(out.overdueDebt).toEqual({ blocking: [], elsewhere: [], nextDue: null });
  });

  it('does not block or warn about overdue debt a live waiver covers', () => {
    const base = input([dialogAt(1)], ['clusters'], [deadline(PAST)]);
    const out = gate({
      ...base,
      waivers: [{
        rule: DIALOG.rule, surface: 'clusters', scope: '*', reason: 'vendor fix due', owner: 'team', approvedBy: 'lead',
        created: '2026-10-01T00:00:00.000Z', expires: '2026-11-15T00:00:00.000Z',
      }],
    });

    expect(out.verdict).toBe('verified');
    expect(out.overdueDebt?.blocking).toEqual([]);
    expect(out.overdueDebt?.elsewhere).toEqual([]);
    // When the waiver ends the debt blocks again, so that is the time a receipt must bind.
    expect(out.overdueDebt?.nextDue).toBe('2026-11-15T00:00:00.000Z');
  });

  it('names the end of the earliest live waiver over debt on a checked screen, not one that already ended', () => {
    const waiver = (expires: string) => ({
      rule: DIALOG.rule, surface: 'clusters', scope: '*', reason: 'r', owner: 'o', approvedBy: 'a', created: '2026-10-01T00:00:00.000Z', expires,
    });
    const base = input([], ['clusters'], [deadline(PAST)]);
    const out = gate({
      ...base,
      renderEvidence: new Map(),
      waivers: [waiver('2026-10-20T00:00:00.000Z'), waiver('2026-12-15T00:00:00.000Z'), waiver('2026-11-15T00:00:00.000Z')],
    });

    expect(out.verdict).toBe('verified');
    expect(out.overdueDebt?.nextDue).toBe('2026-11-15T00:00:00.000Z');
  });

  it('ignores a deadline for an identity the floor does not hold, so a deadline never accepts anything', () => {
    const stray = deadline(PAST, { elementKey: 'clusters|pf-focus-into-dialog|struct:other', rule: DIALOG.rule });
    const withStray = gate(input([dialogAt(1)], ['clusters'], [stray]));

    expect(withStray.verdict).toBe('verified');
    expect(withStray.overdueDebt).toEqual({ blocking: [], elsewhere: [], nextDue: null });
  });

  it('never turns a blocked run into a pass', () => {
    const newBarrier: Draft = { ...dialogAt(1), rule: 'button-name', layer: 'axe' };
    for (const deadlines of [[deadline(PAST)], [deadline(FUTURE)], []]) {
      const out = gate(input([dialogAt(1), newBarrier], ['clusters'], deadlines));
      expect(out.verdict).toBe('regression');
    }
    const gapped = input([dialogAt(1)], ['clusters'], [deadline(FUTURE)]);
    const notCovered = gate({ ...gapped, coverage: { ...gapped.coverage, gaps: [{ ref: 'clusters', state: 'not-covered', reason: 'gap' }] } });
    expect(notCovered.verdict).toBe('not_covered');
  });

  it('carries the overdue block through approval_required', () => {
    const out = gate({ ...input([dialogAt(1)], ['clusters'], [deadline(PAST)]), guardDivergedPaths: ['usabl.config.json'] });

    expect(out.verdict).toBe('approval_required');
    expect(out.accessibilityVerdict).toBe('regression');
    expect(out.overdueDebt?.blocking).toHaveLength(1);
  });

  it('decides exactly as before when no deadlines are given', () => {
    for (const drafts of [[dialogAt(1)], []]) {
      const without = gate(input(drafts, ['clusters']));
      expect('overdueDebt' in without).toBe(false);
      expect(without.summary).not.toContain('overdue');
    }
    const idle = input([], []);
    const idleOut = gate({ ...idle, coverage: { ...idle.coverage, affected: [], nothingToCheck: true } });
    expect(idleOut).toEqual({
      verdict: null, findings: [], exitCode: 0, summary: 'nothing to check (no UI-touching files)',
      floorGaps: [], floorHeadroom: [], floorUnconfirmed: [], accessibilityVerdict: null, accessibilityExitCode: 0,
    });
  });

  it('gives the same answer whatever order the deadlines arrive in', () => {
    const list = [deadline(FUTURE), deadline(PAST, { source: 'max-age' })];
    expect(gate(input([dialogAt(1)], ['clusters'], list))).toEqual(gate(input([dialogAt(1)], ['clusters'], [...list].reverse())));
  });

  it.each([
    [{ due: '2026-10-01' }, 'debtDeadlines[0].due'],
    [{ source: 'someday' }, 'debtDeadlines[0].source'],
    [{ firstSeen: 'yesterday' }, 'debtDeadlines[0].firstSeen'],
    [{ screenId: 'Clusters Page' }, 'debtDeadlines[0].screenId'],
    [{ elementKey: 7 }, 'debtDeadlines[0].elementKey'],
  ])('refuses a deadline with %j, naming the field', (over, field) => {
    let error: unknown;
    try {
      gate(input([dialogAt(1)], ['clusters'], [{ ...deadline(PAST), ...(over as object) } as DebtDeadline]));
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(InputRefusedError);
    expect((error as InputRefusedError).field).toBe(field);
  });

  it('refuses deadlines that are not a list', () => {
    expect(() => gate({ ...input([dialogAt(1)], ['clusters']), debtDeadlines: {} as unknown as DebtDeadline[] })).toThrow(InputRefusedError);
  });

  it('compares with the injected clock only', () => {
    const out = gate({ ...input([dialogAt(1)], ['clusters'], [deadline(FUTURE)]), now: '2026-12-02T00:00:00.000Z' });
    expect(out.verdict).toBe('regression');
    expect(NOW < FUTURE).toBe(true);
  });
});

describe('the gate with accepted debt whose age is unknown', () => {
  const WHY = 'There is no usabl/history branch. Start one.';
  const UNKNOWN: DebtAgeUnknown = {
    reason: WHY,
    identities: [{ screenId: DIALOG.screenId, rule: DIALOG.rule, elementKey: DIALOG.elementKey }],
  };

  function withUnknown(drafts: Draft[], screens: string[], deadlines: DebtDeadline[] = [], unknown: unknown = UNKNOWN): GateInput {
    return { ...input(drafts, screens, deadlines), debtAgeUnknown: unknown as DebtAgeUnknown };
  }

  it('is not covered on a screen the run checked, with a gap that names the policy, the cause, and what to do', () => {
    const out = gate(withUnknown([dialogAt(1)], ['clusters']));

    expect(out.verdict).toBe('not_covered');
    expect(out.exitCode).toBe(3);
    expect(out.floorGaps).toEqual([{
      ref: '.usabl-evidence.json',
      state: 'not-covered',
      reason:
        'The overdue debt policy is on with debtPolicy.maxAgeDays, but usabl could not tell how old the accepted debt is ' +
        'for 1 accessibility barrier on a screen this change touches, so this run cannot tell whether that debt is overdue. ' +
        `${WHY} Or fix those accessibility barriers in this change, or waive the rule on that screen with an expiry in a reviewed commit.`,
    }]);
    expect(out.summary).toBe('not_covered: nothing blocking, 1 recorded, 1 gap(s)');
  });

  it('is not covered when a due date is still ahead, because the age could set an earlier deadline', () => {
    const out = gate(withUnknown([dialogAt(1)], ['clusters'], [deadline(FUTURE)]));

    expect(out.verdict).toBe('not_covered');
  });

  it('blocks on a due date that has passed, with no gap', () => {
    const out = gate(withUnknown([dialogAt(1)], ['clusters'], [deadline(PAST)]));

    expect(out.verdict).toBe('regression');
    expect(out.floorGaps).toEqual([]);
  });

  it('gives no gap and no warning on a screen the run did not check', () => {
    const out = gate({ ...withUnknown([], ['jobs']), coverage: coverageFor(['jobs']) });

    expect(out.verdict).toBe('verified');
    expect(out.floorGaps).toEqual([]);
    expect(out.summary).toBe('verified: nothing blocking');
  });

  it('gives no gap on a run with nothing to check', () => {
    const idle = withUnknown([], []);
    const out = gate({ ...idle, coverage: { ...idle.coverage, affected: [], nothingToCheck: true } });

    expect(out.verdict).toBeNull();
    expect(out.exitCode).toBe(0);
  });

  it('gives no gap when the run shows the accessibility barrier fixed', () => {
    const out = gate(withUnknown([], ['clusters']));

    expect(out.verdict).toBe('verified');
    expect(out.floorGaps).toEqual([]);
  });

  it('ignores an identity the floor does not hold', () => {
    const stray: DebtAgeUnknown = { reason: WHY, identities: [{ screenId: 'clusters', rule: DIALOG.rule, elementKey: 'clusters|other' }] };
    const out = gate(withUnknown([dialogAt(1)], ['clusters'], [], stray));

    expect(out.verdict).toBe('verified');
  });

  it.each([
    [{ reason: '', identities: [] }, 'debtAgeUnknown.reason'],
    [{ reason: WHY, identities: {} }, 'debtAgeUnknown.identities'],
    [{ reason: WHY, identities: [{ screenId: 'Clusters Page', rule: 'r', elementKey: null }] }, 'debtAgeUnknown.identities[0].screenId'],
    [{ reason: WHY, identities: [{ screenId: 'clusters', rule: 7, elementKey: null }] }, 'debtAgeUnknown.identities[0].rule'],
    [{ reason: WHY, identities: [{ screenId: 'clusters', rule: 'r', elementKey: 7 }] }, 'debtAgeUnknown.identities[0].elementKey'],
  ])('refuses %j, naming the field', (unknown, field) => {
    let error: unknown;
    try {
      gate(withUnknown([dialogAt(1)], ['clusters'], [], unknown));
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(InputRefusedError);
    expect((error as InputRefusedError).field).toBe(field);
  });
});
