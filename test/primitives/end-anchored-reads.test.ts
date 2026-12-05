/**
 * A regular expression that repeats a character class and is anchored only at the end, such as one
 * or more `/` before the end, retries from every position of a long run of that class that is not
 * at the end. Its time grows with the square of the run. CODEOWNERS lines and file names are text
 * a change can write, so each read below must take time that grows with the length of the text.
 */
import { describe, expect, it } from 'vitest';
import { isStoryFile, isTestNamedFile } from '../../src/coverage/test-files.js';
import { compileCodeownersPattern, readCodeownersLine, stripCodeownersComment } from '../../src/primitives/match-codeowners.js';

// Each read takes a few milliseconds in linear time. The quadratic reads took seconds.
const BUDGET_MS = 500;

function timed<T>(read: () => T): { value: T; ms: number } {
  const started = performance.now();
  const value = read();
  return { value, ms: performance.now() - started };
}

const SLASHES = `a${'/'.repeat(30_000)}b`;

describe('reads of text that ends in a repeated character', () => {
  it('reads a CODEOWNERS line with a long run of slashes in its pattern in linear time', () => {
    const read = timed(() => readCodeownersLine(`/${SLASHES} @owner`));
    expect(read.value.kind).not.toBe('blank');
    expect(read.ms).toBeLessThan(BUDGET_MS);
  });

  it('compiles a CODEOWNERS pattern with a long run of slashes in linear time', () => {
    const read = timed(() => compileCodeownersPattern(SLASHES));
    expect(read.value.ok).toBe(false);
    expect(read.ms).toBeLessThan(BUDGET_MS);
  });

  it('names the token around a # in a CODEOWNERS line after a long word in linear time', () => {
    const read = timed(() => stripCodeownersComment(`${'a'.repeat(50_000)} b#c`));
    expect(read.value).toEqual({ ok: false, token: 'b#c' });
    expect(read.ms).toBeLessThan(BUDGET_MS);
  });

  it('reads a file name that holds .test. and .stories. many times in linear time', () => {
    const test = timed(() => isTestNamedFile(`${'.test.'.repeat(20_000)}/x`));
    expect(test.value).toBe(false);
    expect(test.ms).toBeLessThan(BUDGET_MS);
    const story = timed(() => isStoryFile(`${'.stories.'.repeat(15_000)}/x`));
    expect(story.value).toBe(false);
    expect(story.ms).toBeLessThan(BUDGET_MS);
    const base = timed(() => isTestNamedFile(`${'.spec.'.repeat(20_000)}/x`, true));
    expect(base.value).toBe(false);
    expect(base.ms).toBeLessThan(BUDGET_MS);
  });

  it('still reads test and story names as before', () => {
    expect(isTestNamedFile('src/Button.test.tsx')).toBe(true);
    expect(isTestNamedFile('src/setupTests.ts')).toBe(true);
    expect(isTestNamedFile('setupTests.ts')).toBe(true);
    expect(isTestNamedFile('src/test-utils.tsx')).toBe(true);
    expect(isTestNamedFile('src/Button.stories.tsx')).toBe(true);
    expect(isTestNamedFile('src/Button.stories.tsx', true)).toBe(false);
    expect(isTestNamedFile('src/Button.spec.ts', true)).toBe(true);
    expect(isTestNamedFile('src/a.test.')).toBe(false);
    expect(isTestNamedFile('src/a.test.x/Button.tsx')).toBe(false);
    expect(isTestNamedFile('src/mysetupTests.ts')).toBe(false);
    expect(isStoryFile('src/Button.stories.tsx')).toBe(true);
    expect(isStoryFile('src/a.stories.x/Button.tsx')).toBe(false);
  });
});
