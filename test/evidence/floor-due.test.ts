/**
 * A floor entry may carry `due`, the date `usabl baseline --due` wrote for when that accepted debt
 * must be fixed. It is an ISO-8601 UTC timestamp, compared with the run's clock as text, as a
 * waiver's expiry is. An entry without it keeps the shape it always had.
 */
import { describe, expect, it } from 'vitest';
import { parseEvidenceFloor } from '../../src/evidence/floor.js';
import { InputRefusedError } from '../../src/intake/input-refusal.js';

const entry = {
  screenId: 'clusters',
  layer: 'axe',
  rule: 'color-contrast',
  elementKey: 'clusters|color-contrast|name:save',
  identityBasis: 'name',
  count: 4,
};

describe('a floor entry due date', () => {
  it('is carried through when it is an ISO-8601 UTC timestamp', () => {
    const parsed = parseEvidenceFloor({ version: 3, entries: [{ ...entry, due: '2027-03-01T00:00:00.000Z' }] });
    expect(parsed.entries[0]).toEqual({ ...entry, due: '2027-03-01T00:00:00.000Z' });
  });

  it('is left off an entry that has none', () => {
    const parsed = parseEvidenceFloor({ version: 3, entries: [entry] });
    expect('due' in parsed.entries[0]!).toBe(false);
  });

  it.each(['2027-03-01', '2027-02-30T00:00:00.000Z', 20270301, null])('refuses %j, naming the field', (due) => {
    let error: unknown;
    try {
      parseEvidenceFloor({ version: 3, entries: [{ ...entry, due }] });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(InputRefusedError);
    expect((error as InputRefusedError).field).toBe('entries[0].due');
    expect((error as Error).message).toContain('must be an ISO-8601 UTC timestamp');
  });
});
