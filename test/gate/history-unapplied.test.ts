/**
 * The gate when a debt history exists and the run could not apply it, as in a shallow clone. The
 * floor it judges with is then the committed floor, which may still accept an accessibility barrier
 * main confirmed fixed. A finding that floor accepts is a coverage gap. Nothing else changes.
 */
import { describe, expect, it } from 'vitest';
import type { GateInput } from '../../src/contracts/index.js';
import { gate } from '../../src/gate/index.js';
import { InputRefusedError } from '../../src/intake/input-refusal.js';
import { dialogAt, entryFor, floorOf, gateInputFor } from '../history/helpers.js';

const FLOOR = floorOf([entryFor(dialogAt(1), 1)]);
const REASON = 'This clone is shallow. Fetch the full history.';

function input(drafts: GateInput['drafts'], reason?: unknown): GateInput {
  const base = gateInputFor(FLOOR, drafts, ['clusters']);
  return reason === undefined ? base : { ...base, debtHistoryUnapplied: reason as string };
}

describe('the gate with a debt history it could not apply', () => {
  it('is not covered when a finding is accepted by the committed floor', () => {
    const out = gate(input([dialogAt(1)], REASON));

    expect(out.verdict).toBe('not_covered');
    expect(out.exitCode).toBe(3);
    expect(out.floorGaps).toEqual([{ ref: '.usabl-evidence.json', state: 'not-covered', reason: REASON }]);
    expect(out.findings.map((finding) => finding.status)).toEqual(['carried']);
  });

  it('decides as before when no finding is accepted by the floor', () => {
    for (const drafts of [[], [{ ...dialogAt(1), rule: 'button-name', layer: 'axe' as const }]]) {
      const without = gate(input(drafts));
      const withReason = gate(input(drafts, REASON));
      expect(withReason).toEqual(without);
    }
  });

  it('keeps a regression a regression', () => {
    const out = gate(input([dialogAt(1), { ...dialogAt(1), rule: 'button-name', layer: 'axe' }], REASON));

    expect(out.verdict).toBe('regression');
    expect(out.floorGaps).toHaveLength(1);
  });

  it.each([[''], ['  '], [7]])('refuses a reason of %j', (reason) => {
    expect(() => gate(input([dialogAt(1)], reason))).toThrow(InputRefusedError);
  });
});
