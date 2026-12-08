/**
 * `usabl debt` with the overdue debt policy, and `usabl debt overdue`, the report the scheduled
 * main-branch check prints. With the policy off, `usabl debt` prints what it always printed. With it
 * on, it lists the overdue accessibility debt by screen and rule. `usabl debt overdue` exits 1 when
 * any debt is overdue, so the scheduled check shows it, and decides no pull request.
 */
import { describe, expect, it } from 'vitest';
import { runDebt, runOverdue } from '../../src/history/report.js';
import { serializeRecord } from '../../src/history/record.js';
import type { Waiver } from '../../src/contracts/index.js';
import { COMMIT_A, COMMIT_B, dialogAt, entryFor, floorOf, fullScreen, makeFakeHistory, recordOf } from './helpers.js';

const NOW = '2026-10-28T00:00:00.000Z';
const DIALOG = entryFor(dialogAt(1), 1);
const FLOOR = floorOf([DIALOG]);
const DUE_PAST = JSON.stringify(floorOf([{ ...DIALOG, due: '2026-10-01T00:00:00.000Z' }]));

function history(lines?: string) {
  const seen = recordOf(FLOOR, [fullScreen('clusters', [[DIALOG, 1]])], { time: '2026-09-01T00:00:00.000Z' });
  return makeFakeHistory({
    refs: { 'origin/usabl/history': 'h1', HEAD: COMMIT_B },
    main: { [COMMIT_B]: [COMMIT_A] },
    commits: { h1: { '2026-09.jsonl': lines ?? `${serializeRecord(seen)}\n` } },
  }).writer;
}

const WAIVER: Waiver = {
  rule: DIALOG.rule, surface: 'clusters', scope: '*', reason: 'vendor fix due', owner: 'team', approvedBy: 'lead',
  created: '2026-10-01T00:00:00.000Z', expires: '2026-11-15T00:00:00.000Z',
};

describe('usabl debt with the overdue debt policy', () => {
  it('prints exactly what it printed before when the policy is off', async () => {
    const before = await runDebt(history(), async () => DUE_PAST, 'HEAD', NOW);
    for (const policy of [undefined, { enforce: false }, { enforce: false, maxAgeDays: 1 }]) {
      const after = await runDebt(history(), async () => DUE_PAST, 'HEAD', NOW, { policy, waivers: [] });
      expect(after).toEqual(before);
    }
  });

  it('lists the overdue accessibility debt by screen and rule when the policy is on', async () => {
    const outcome = await runDebt(history(), async () => DUE_PAST, 'HEAD', NOW, { policy: { enforce: true }, waivers: [] });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.text).toContain('The overdue debt policy is on.');
    expect(outcome.text).toContain(`Overdue: 1 accessibility barrier.`);
    expect(outcome.text).toContain(`- clusters, ${DIALOG.rule}: 1 accessibility barrier, open 57 days, due 2026-10-01 (the due date on its floor entry)`);
    expect(JSON.parse(outcome.json).overdue.elsewhere).toHaveLength(1);
    expect(outcome.text).not.toContain(DIALOG.elementKey!);
  });

  it('says nothing is overdue when the policy sets no deadline', async () => {
    const outcome = await runDebt(history(), async () => JSON.stringify(FLOOR), 'HEAD', NOW, { policy: { enforce: true }, waivers: [] });

    expect(outcome.text).toContain('it sets no deadline, so nothing is overdue');
    expect(outcome.text).toContain('Overdue: none.');
  });
});

describe('usabl debt overdue', () => {
  it('exits 1 and lists the debt when some is overdue', async () => {
    const outcome = await runOverdue(history(), async () => JSON.stringify(FLOOR), 'HEAD', NOW, { policy: { enforce: true, maxAgeDays: 30 }, waivers: [] });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.text).toContain('usabl debt overdue: 1 accessibility barrier is overdue on main.');
    expect(outcome.text).toContain(`- clusters, ${DIALOG.rule}: 1 accessibility barrier, open 57 days, due 2026-10-01 (past debtPolicy.maxAgeDays)`);
    expect(outcome.text).toContain('decides no pull request');
  });

  it('exits 0 when nothing is overdue', async () => {
    const outcome = await runOverdue(history(), async () => JSON.stringify(FLOOR), 'HEAD', NOW, { policy: { enforce: true, maxAgeDays: 90 }, waivers: [] });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.text).toContain('usabl debt overdue: no accessibility debt is overdue on main.');
  });

  it('does not count debt a live waiver covers', async () => {
    const outcome = await runOverdue(history(), async () => DUE_PAST, 'HEAD', NOW, { policy: { enforce: true }, waivers: [WAIVER] });

    expect(outcome.exitCode).toBe(0);
  });

  it('exits 0 and says so when the policy is off', async () => {
    const outcome = await runOverdue(history(), async () => DUE_PAST, 'HEAD', NOW, { policy: undefined, waivers: [] });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.text).toContain('The overdue debt policy is off.');
  });

  it('says maxAgeDays could not be applied when tracking is off', async () => {
    const outcome = await runOverdue(undefined, async () => JSON.stringify(FLOOR), 'HEAD', NOW, { policy: { enforce: true, maxAgeDays: 30 }, waivers: [] });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.text).toContain('maxAgeDays needs the debt history');
  });

  it('fails with exit 4 when the history exists and cannot be read, rather than report nothing overdue', async () => {
    const outcome = await runOverdue(history('{ not a record\n'), async () => JSON.stringify(FLOOR), 'HEAD', NOW, { policy: { enforce: true, maxAgeDays: 30 }, waivers: [] });

    expect(outcome.exitCode).toBe(4);
    expect(outcome.text).toContain('could not be read');
  });
});
