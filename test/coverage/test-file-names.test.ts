import { describe, expect, it } from 'vitest';
import { isStoryFile, isTestNamedFile } from '../../src/coverage/test-files.js';

// The patterns the name checks read before, kept here as the reference. Each is tested on the
// whole path: `[^/]+$` keeps a match inside the last part, and `(^|\/)` reads the start of it.
const STORY = /\.stories\.[^/]+$/u;
const BASE_TEST_NAME = /\.(test|spec)\.[^/]+$/u;
const TEST_NAME = /(\.(test|spec|stories)\.|(^|\/)(setupTests|test-utils)\.)[^/]+$/u;

// The checks on which a file and the reference disagree, so a failure names them.
function disagreements(file: string): string[] {
  const found: string[] = [];
  if (isStoryFile(file) !== STORY.test(file)) found.push(`story: ${JSON.stringify(file)}`);
  if (isTestNamedFile(file) !== TEST_NAME.test(file)) found.push(`test: ${JSON.stringify(file)}`);
  if (isTestNamedFile(file, true) !== BASE_TEST_NAME.test(file)) found.push(`base: ${JSON.stringify(file)}`);
  return found;
}

// A fixed seed, so every run reads the same strings.
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe('the test file name checks', () => {
  it('agree with the patterns they replace on edge cases', () => {
    const cases = [
      '',
      '.stories.',
      'x.stories.',
      'x.stories.ts',
      '.stories.x',
      '.test..spec.',
      '.test..spec.x',
      '.test.',
      'a.test.b',
      'a.spec.',
      'setupTests.',
      'setupTests.ts',
      'asetupTests.ts',
      'src/setupTests.ts',
      'src/asetupTests.ts',
      'test-utils.',
      'test-utils.ts',
      'src/test-utils.tsx',
      'mytest-utils.ts',
      'a.test.ts/b.tsx',
      'a.test.ts/',
      'src/Button.stories.tsx',
      'src/Button.test.tsx',
      'src/Button.spec.tsx',
      'src/Button.tsx',
      '.spec.'.repeat(50),
      '.spec.'.repeat(50) + 'x',
      'a/' + '.spec.'.repeat(50),
    ];
    expect(cases.flatMap(disagreements)).toEqual([]);
    // The cases reach both answers of each check.
    expect(new Set(cases.map((file) => isStoryFile(file)))).toEqual(new Set([true, false]));
    expect(new Set(cases.map((file) => isTestNamedFile(file)))).toEqual(new Set([true, false]));
    expect(new Set(cases.map((file) => isTestNamedFile(file, true)))).toEqual(new Set([true, false]));
  });

  // Strings of single characters rarely spell a whole marker, so a second set also draws the
  // words of the markers and prefixes. Both sets must reach both answers of each check.
  it.each([
    ['letters', [] as string[]],
    ['letters and marker words', ['test', 'spec', 'stories', 'setupTests', 'test-utils', '.test.', '.spec.', '.stories.']],
  ])('agree with the patterns they replace on 20,000 random strings of %s', (_label, words) => {
    const alphabet = ['.', 's', 't', 'e', 'p', 'c', 'o', 'r', 'i', 'u', '/', '-'];
    const random = seeded(20261207);
    const found: string[] = [];
    const answers = { story: new Set<boolean>(), test: new Set<boolean>(), base: new Set<boolean>() };
    for (let index = 0; index < 20000; index++) {
      const length = Math.floor(random() * 24);
      let file = '';
      for (let at = 0; at < length; at++) {
        const fromWords = words.length > 0 && random() < 0.3;
        file += fromWords ? words[Math.floor(random() * words.length)] : alphabet[Math.floor(random() * alphabet.length)];
      }
      found.push(...disagreements(file));
      answers.story.add(isStoryFile(file));
      answers.test.add(isTestNamedFile(file));
      answers.base.add(isTestNamedFile(file, true));
    }
    expect(found).toEqual([]);
    if (words.length > 0) {
      expect(answers).toEqual({ story: new Set([true, false]), test: new Set([true, false]), base: new Set([true, false]) });
    }
  });

  it('read a 200,000 character name in linear time', () => {
    const name = '.spec.'.repeat(Math.ceil(200000 / 6)).slice(0, 200000);
    const start = performance.now();
    isStoryFile(name);
    isTestNamedFile(name);
    isTestNamedFile(name, true);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
