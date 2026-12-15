/**
 * `debtPolicy` is the one lever of the overdue debt policy: enforce on or off, and an optional
 * maxAgeDays. The loader refuses anything else plainly, before any run, because a misspelled key
 * would otherwise read as a policy that is off.
 */
import { describe, expect, it } from 'vitest';
import { parseUsablConfig } from '../../src/intake/config.js';

const BASE = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};

function parse(debtPolicy: unknown): ReturnType<typeof parseUsablConfig> {
  return parseUsablConfig(JSON.stringify({ ...BASE, debtPolicy }));
}

describe('parseUsablConfig debtPolicy', () => {
  it('is absent when the config does not name it', () => {
    expect(parseUsablConfig(JSON.stringify(BASE)).debtPolicy).toBeUndefined();
    expect('debtPolicy' in parseUsablConfig(JSON.stringify(BASE))).toBe(false);
  });

  it('reads enforce on its own, and with maxAgeDays', () => {
    expect(parse({ enforce: true }).debtPolicy).toEqual({ enforce: true });
    expect(parse({ enforce: false }).debtPolicy).toEqual({ enforce: false });
    expect(parse({ enforce: true, maxAgeDays: 90 }).debtPolicy).toEqual({ enforce: true, maxAgeDays: 90 });
  });

  it.each([
    [{}, 'debtPolicy.enforce must be true or false'],
    [{ enforce: 'true' }, 'debtPolicy.enforce must be true or false'],
    [{ enforce: true, maxAgeDays: 0 }, 'debtPolicy.maxAgeDays must be a whole number of days from 1 to 36500'],
    [{ enforce: true, maxAgeDays: 1.5 }, 'debtPolicy.maxAgeDays must be a whole number of days from 1 to 36500'],
    [{ enforce: true, maxAgeDays: 36501 }, 'debtPolicy.maxAgeDays must be a whole number of days from 1 to 36500'],
    [{ enforce: true, maxAgeDay: 30 }, 'debtPolicy has an unknown key "maxAgeDay". The keys it accepts are enforce, maxAgeDays.'],
    [[], 'debtPolicy must be an object'],
    [null, 'debtPolicy must be an object'],
  ])('refuses %j', (value, message) => {
    expect(() => parse(value)).toThrow(message);
  });
});
