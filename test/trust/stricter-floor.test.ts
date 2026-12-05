/**
 * The stricter of two effective floors: the floor a run judged at the commit where the branch left
 * the trusted branch, lowered to the count the floor accepts at the trusted branch's tip wherever
 * that is lower. The gate judges with it, so it must never accept more than the floor at the start,
 * at any identity, and must never drop an entry the gate reads as a gap.
 *
 * The property tests draw floors from a fixed seed, so a failure always comes back the same way.
 */
import { describe, expect, it } from 'vitest';
import type { EvidenceFloor, FloorEntry } from '../../src/contracts/index.js';
import { TRUNCATED_WALK_RULE } from '../../src/gate/index.js';
import { identityKey } from '../../src/primitives/identity.js';
import { stricterFloor } from '../../src/trust/stricter-floor.js';

// A small linear congruential generator: the same seed gives the same floors on every machine.
function random(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 2 ** 32;
  };
}

function entry(screen: string, rule: string, elementKey: string | null, count: number): FloorEntry {
  return { screenId: screen, layer: 'axe', rule, elementKey, identityBasis: elementKey === null ? 'count' : 'name', count };
}

const SCREENS = ['home', 'other', 'jobs'];
const RULES = ['button-name', 'image-alt', 'label', TRUNCATED_WALK_RULE];
const KEYS = [null, 'a', 'b'];

// A floor with unique identities, as the floor parser allows, with counts from 0 to 4.
function floorFrom(next: () => number, version: 1 | 2 | 3 = 3): EvidenceFloor {
  const entries = new Map<string, FloorEntry>();
  const size = Math.floor(next() * 8);
  for (let i = 0; i < size; i += 1) {
    const candidate = entry(
      SCREENS[Math.floor(next() * SCREENS.length)] ?? 'home',
      RULES[Math.floor(next() * RULES.length)] ?? 'label',
      KEYS[Math.floor(next() * KEYS.length)] ?? null,
      Math.floor(next() * 5),
    );
    entries.set(identityKey(candidate), candidate);
  }
  return { version, entries: [...entries.values()] };
}

// The tip's floor: some of the start's identities at any count, and some others.
function tipFrom(start: EvidenceFloor, next: () => number): EvidenceFloor {
  const entries = start.entries.filter(() => next() < 0.7).map((e) => ({ ...e, count: Math.floor(next() * 5) }));
  return { version: start.version, entries: [...entries, ...floorFrom(next).entries.filter((e) => !start.entries.some((s) => identityKey(s) === identityKey(e)))] };
}

function counts(floor: EvidenceFloor): Map<string, number> {
  return new Map(floor.entries.map((e) => [identityKey(e), e.count]));
}

describe('stricterFloor', () => {
  it('never accepts more than the start at any identity, and holds only the start identities', () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const next = random(seed);
      const start = floorFrom(next);
      const tip = tipFrom(start, next);
      const { floor } = stricterFloor(start, tip);
      const before = counts(start);
      for (const judged of floor.entries) {
        const key = identityKey(judged);
        expect(before.has(key)).toBe(true);
        expect(judged.count).toBeLessThanOrEqual(before.get(key) ?? -1);
      }
      expect(floor.version).toBe(start.version);
    }
  });

  it('takes the lower count at each identity, and treats an identity the tip does not hold as zero', () => {
    for (let seed = 501; seed <= 1000; seed += 1) {
      const next = random(seed);
      const start = floorFrom(next);
      const tip = tipFrom(start, next);
      const { floor, lowered } = stricterFloor(start, tip);
      const atTip = counts(tip);
      const judged = counts(floor);
      let expectedLowered = 0;
      for (const e of start.entries) {
        const key = identityKey(e);
        if (e.rule === TRUNCATED_WALK_RULE) {
          // An entry for a cut short walk is a gap, never debt, so it is kept as it is.
          expect(judged.get(key)).toBe(e.count);
          continue;
        }
        const want = Math.min(e.count, atTip.get(key) ?? 0);
        if (want < e.count) expectedLowered += 1;
        if (want === e.count) expect(judged.get(key)).toBe(e.count);
        else if (want > 0) expect(judged.get(key)).toBe(want);
        else expect(judged.has(key)).toBe(false);
      }
      expect(lowered).toBe(expectedLowered);
    }
  });

  it('keeps every entry for a keyboard walk that was cut short, so its gap stays', () => {
    const cut = entry('home', TRUNCATED_WALK_RULE, null, 1);
    const start: EvidenceFloor = { version: 3, entries: [cut, entry('home', 'label', 'a', 2)] };
    const { floor } = stricterFloor(start, { version: 3, entries: [] });
    expect(floor.entries).toEqual([cut]);
  });

  it('returns the start floor itself when the tip accepts as much or more everywhere', () => {
    for (let seed = 1001; seed <= 1200; seed += 1) {
      const start = floorFrom(random(seed));
      const tip: EvidenceFloor = { version: start.version, entries: start.entries.map((e) => ({ ...e, count: e.count + 1 })) };
      const judged = stricterFloor(start, tip);
      expect(judged.floor).toBe(start);
      expect(judged.lowered).toBe(0);
      expect(stricterFloor(start, start).floor).toBe(start);
    }
  });

  it('keeps the order and the scope of the start floor', () => {
    const start: EvidenceFloor = {
      version: 3,
      scope: 'partial',
      entries: [entry('jobs', 'label', 'b', 3), entry('home', 'label', 'a', 2), entry('other', 'image-alt', null, 1)],
    };
    const tip: EvidenceFloor = { version: 3, entries: [entry('home', 'label', 'a', 1), entry('jobs', 'label', 'b', 3), entry('other', 'image-alt', null, 1)] };
    const { floor, lowered } = stricterFloor(start, tip);
    expect(floor.scope).toBe('partial');
    expect(floor.entries.map((e) => [e.screenId, e.count])).toEqual([
      ['jobs', 3],
      ['home', 1],
      ['other', 1],
    ]);
    expect(lowered).toBe(1);
  });

  it('is idempotent and does not depend on the order of the tip entries', () => {
    for (let seed = 1201; seed <= 1400; seed += 1) {
      const next = random(seed);
      const start = floorFrom(next);
      const tip = tipFrom(start, next);
      const once = stricterFloor(start, tip).floor;
      expect(stricterFloor(once, tip).floor.entries).toEqual(once.entries);
      const reversed = stricterFloor(start, { ...tip, entries: [...tip.entries].reverse() }).floor;
      expect(reversed.entries).toEqual(once.entries);
    }
  });
});
