/**
 * The guard reads a glob entry one path part at a time to ask whether the pattern could match some
 * path below a link or a folder. A wrong "no" would let a link inside the glob part of an entry
 * pass unseen, so every answer is checked against the matcher itself: below each path, every
 * short path made from a set of names is tried.
 */
import { describe, expect, it } from 'vitest';
import { globMatcher } from '../../src/primitives/match-glob.js';
import { globStates, stateAt } from '../../src/trust/glob-states.js';

const PATTERNS = [
  'policies/**/*.json',
  '*/policy.json',
  'policies/*.json',
  'design/reqs/**',
  '{a,b}/x/*.json',
  '.github/workflows/*.yml',
  '**/*.json',
  'a/**/b/**/c.json',
  'policies/{x,y}',
  'p*/q*/r.json',
];

const NAMES = ['a', 'b', 'c.json', 'p.json', '.h', 'policy.json', 'x', 'y', 'reqs', 'sub', 'ci.yml', 'q1'];

// Every path of one to three names from NAMES.
function suffixes(): string[] {
  const found: string[] = [];
  let level = [''];
  for (let depth = 0; depth < 3; depth += 1) {
    const next: string[] = [];
    for (const head of level) {
      for (const name of NAMES) next.push(head === '' ? name : `${head}/${name}`);
    }
    found.push(...next);
    level = next;
  }
  return found;
}

const BELOW = suffixes();

const STARTS = [
  '',
  'policies',
  'policies/sub',
  'policies/sub/x',
  'policies/.hidden',
  'x1',
  'x1/deeper',
  'design',
  'design/reqs',
  'design/reqs/sub',
  'a',
  'a/x',
  'b/x',
  'c/x',
  '.github',
  '.github/workflows',
  'node_modules',
  'node_modules/.pnpm',
  'a/b',
  'pa/qb',
];

describe('globStates', () => {
  for (const pattern of PATTERNS) {
    it(`never says nothing below can match when the matcher matches something below, for ${pattern}`, () => {
      const states = globStates(pattern);
      const matchesFile = globMatcher(pattern, { dot: false });
      const matchesBeneath = globMatcher(`${pattern}/**`, { dot: false });
      for (const start of STARTS) {
        const somethingBelow = BELOW.some((rest) => {
          const path = start === '' ? rest : `${start}/${rest}`;
          return matchesFile(path) || matchesBeneath(path);
        });
        if (somethingBelow) {
          expect(states.canMatchBelow(stateAt(states, start)), `${pattern} below ${start}`).toBe(true);
        }
      }
    });
  }

  it('says nothing below can match where the pattern cannot reach', () => {
    const cases: Array<[string, string]> = [
      ['policies/*.json', 'policies/sub'],
      ['policies/*.json', 'policies/sub/x'],
      ['policies/**/*.json', 'policies/.hidden'],
      ['policies/**/*.json', 'other'],
      ['*/policy.json', 'x1/deeper'],
      ['{a,b}/x/*.json', 'c/x'],
      ['.github/workflows/*.yml', '.github/other'],
      ['**/*.json', 'node_modules/.pnpm'],
    ];
    for (const [pattern, start] of cases) {
      const states = globStates(pattern);
      expect(states.canMatchBelow(stateAt(states, start)), `${pattern} below ${start}`).toBe(false);
    }
  });

  it('says something below can match through a link inside the glob part', () => {
    const cases: Array<[string, string]> = [
      ['policies/**/*.json', 'policies/sub'],
      ['policies/**/*.json', 'policies/sub/deeper'],
      ['*/policy.json', 'x1'],
      ['{a,b}/x/*.json', 'b/x'],
      ['**/*.json', 'node_modules/react'],
    ];
    for (const [pattern, start] of cases) {
      const states = globStates(pattern);
      expect(states.canMatchBelow(stateAt(states, start)), `${pattern} below ${start}`).toBe(true);
    }
  });

  it('gives equal keys for equal states and different keys otherwise', () => {
    const states = globStates('policies/**/*.json');
    expect(states.key(stateAt(states, 'policies/a'))).toBe(states.key(stateAt(states, 'policies/b/c')));
    expect(states.key(stateAt(states, 'policies'))).not.toBe(states.key(stateAt(states, 'other')));
  });
});
