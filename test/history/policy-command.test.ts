/**
 * `usabl debt policy on|off` writes the one lever of the overdue debt policy, so nobody edits JSON
 * by hand. It changes only debtPolicy.enforce, keeps every other key and maxAgeDays, and refuses a
 * config it cannot read.
 */
import { describe, expect, it } from 'vitest';
import { parseUsablConfig } from '../../src/intake/config.js';
import { dueDateFrom, setDebtPolicy } from '../../src/history/policy.js';
import { parseCliArgs } from '../../src/surfaces/cli.js';

const BASE = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};

function text(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

describe('setDebtPolicy', () => {
  it('turns the policy on, adding the block after every other key', () => {
    const outcome = setDebtPolicy(text(BASE), true);

    expect(outcome.kind).toBe('changed');
    if (outcome.kind !== 'changed') return;
    expect(outcome.text).toBe(text({ ...BASE, debtPolicy: { enforce: true } }));
    expect(parseUsablConfig(outcome.text).debtPolicy).toEqual({ enforce: true });
    expect(outcome.message).toContain('Turned the overdue debt policy on');
    expect(outcome.message).toContain('Nothing is overdue until');
    expect(outcome.message).not.toMatch(/\bbarriers\b(?<!accessibility barriers)/);
  });

  it('turns it off and keeps maxAgeDays, so turning it on again restores the same deadline', () => {
    const outcome = setDebtPolicy(text({ ...BASE, debtPolicy: { enforce: true, maxAgeDays: 90 } }), false);

    expect(outcome.kind).toBe('changed');
    if (outcome.kind !== 'changed') return;
    expect(parseUsablConfig(outcome.text).debtPolicy).toEqual({ enforce: false, maxAgeDays: 90 });
    expect(outcome.message).toContain('Turned the overdue debt policy off');
  });

  it('names maxAgeDays when it is set', () => {
    const outcome = setDebtPolicy(text({ ...BASE, debtPolicy: { enforce: false, maxAgeDays: 30 } }), true);

    expect(outcome.kind === 'changed' ? outcome.message : '').toContain('older than 30 days');
  });

  it('changes nothing when the policy is already in that state', () => {
    expect(setDebtPolicy(text({ ...BASE, debtPolicy: { enforce: true } }), true).kind).toBe('unchanged');
    expect(setDebtPolicy(text(BASE), false).kind).toBe('unchanged');
  });

  it('says when it rewrote a file that was not in its own format', () => {
    const outcome = setDebtPolicy(JSON.stringify(BASE), true);

    expect(outcome.kind === 'changed' ? outcome.message : '').toContain('review the whole diff');
  });

  it('refuses a config it cannot read, and writes nothing', () => {
    expect(setDebtPolicy('{ not json', true).kind).toBe('refused');
    expect(setDebtPolicy(text({ ...BASE, debtPolicy: { enforce: 'yes' } }), true).kind).toBe('refused');
  });
});

describe('dueDateFrom', () => {
  it('reads a day as the start of that day in UTC, and a full timestamp as it is', () => {
    expect(dueDateFrom('2027-03-01')).toBe('2027-03-01T00:00:00.000Z');
    expect(dueDateFrom('2027-03-01T12:30:00.000Z')).toBe('2027-03-01T12:30:00.000Z');
  });

  it.each(['2027-02-30', '2027-3-1', 'next week', '2027-03-01T12:30:00Z', '', '0000-01-01', '0000-01-01T00:00:00.000Z'])('refuses %j', (value) => {
    expect(dueDateFrom(value)).toBeNull();
  });
});

describe('parsing usabl debt policy and usabl baseline --due', () => {
  it('reads the policy subcommand and its word', () => {
    expect(parseCliArgs(['debt', 'policy', 'on'])).toMatchObject({ command: 'debt', debtSubcommand: 'policy', debtPolicyAction: 'on' });
    expect(parseCliArgs(['debt', 'policy', 'off'])).toMatchObject({ command: 'debt', debtSubcommand: 'policy', debtPolicyAction: 'off' });
    expect(parseCliArgs(['debt', 'policy'])).toMatchObject({ command: 'debt', debtSubcommand: 'policy' });
    expect(parseCliArgs(['debt', 'policy']).debtPolicyAction).toBeUndefined();
    expect(parseCliArgs(['debt', 'overdue'])).toMatchObject({ command: 'debt', debtSubcommand: 'overdue' });
  });

  it('reads --due for baseline, and leaves it off every other run', () => {
    expect(parseCliArgs(['baseline', '--due', '2027-03-01']).due).toBe('2027-03-01');
    expect('due' in parseCliArgs(['baseline'])).toBe(false);
    expect(() => parseCliArgs(['baseline', '--due'])).toThrow('--due requires a value');
  });
});
