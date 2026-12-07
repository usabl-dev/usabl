/**
 * The reader pinned to the trusted commit keeps every method of the reader it wraps. A method it
 * drops reads as one the reader does not have, so a check run with `--trusted-ref` behaved unlike
 * one without: dropping `ignores` made the guard stop on every folder git ignores that it may not
 * read.
 */
import { describe, expect, it } from 'vitest';
import { makeGitReader } from '../../src/deps/git.js';
import { gitReaderAtCommit } from '../../src/deps/pinned-ref.js';

describe('gitReaderAtCommit', () => {
  it('keeps every method of the git reader it wraps', () => {
    const git = makeGitReader({ cwd: process.cwd() });
    const pinned = gitReaderAtCommit(git, 'origin/main', 'a'.repeat(40));
    expect(Object.keys(pinned).sort()).toEqual(Object.keys(git).sort());
  });

  it('asks the wrapped reader what git ignores, with the path as given', async () => {
    const asked: string[] = [];
    const git = { ...makeGitReader({ cwd: process.cwd() }), ignores: async (path: string) => (asked.push(path), path === 'pgdata') };
    const pinned = gitReaderAtCommit(git, 'origin/main', 'a'.repeat(40));
    await expect(pinned.ignores?.('pgdata')).resolves.toBe(true);
    await expect(pinned.ignores?.('origin/main')).resolves.toBe(false);
    expect(asked).toEqual(['pgdata', 'origin/main']);
  });

  it('asks the wrapped reader what git ignores among many paths, with the paths as given', async () => {
    const asked: string[][] = [];
    const git = {
      ...makeGitReader({ cwd: process.cwd() }),
      ignoredAmong: async (paths: readonly string[]) => (asked.push([...paths]), new Set(paths.filter((path) => path === 'pgdata'))),
    };
    const pinned = gitReaderAtCommit(git, 'origin/main', 'a'.repeat(40));
    await expect(pinned.ignoredAmong?.(['origin/main', 'pgdata'])).resolves.toEqual(new Set(['pgdata']));
    expect(asked).toEqual([['origin/main', 'pgdata']]);
  });
});
