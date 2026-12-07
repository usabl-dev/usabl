/**
 * Trailing slashes are trimmed with a loop, never with a regular expression such as one or more
 * `/` before the end, which retries from every position of a long run that is not at the end, so
 * its time grows with the square of the run.
 */
import { describe, expect, it } from 'vitest';
import { trimTrailingSlashes } from '../../src/primitives/trailing-text.js';

describe('trimTrailingSlashes', () => {
  it('gives what the regular expression gives, for every short name of slashes, letters and spaces', () => {
    const letters = ['a', '/', ' ', '.'];
    let names = [''];
    const all = [''];
    for (let length = 1; length <= 7; length += 1) {
      names = names.flatMap((name) => letters.map((letter) => name + letter));
      all.push(...names);
    }
    for (const name of all) {
      expect(trimTrailingSlashes(name)).toBe(name.replace(/\/+$/u, ''));
    }
  });
});
