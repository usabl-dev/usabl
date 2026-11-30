/**
 * The tree the history of main scans records. It came from `git add -A` into a temporary index,
 * which ran the clean filter program the repository named. Now it is HEAD's tree when the walk reads
 * no change against HEAD, and otherwise the tree of the bytes on disk, and no git command converts a
 * file, so no filter program runs.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeGitReader } from '../../src/deps/git.js';

let repo = '';

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

beforeEach(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-indexed-tree-')));
  git('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'App.tsx'), 'export const App = 1;\n');
  await writeFile(join(repo, 'Lines.tsx'), 'export const a = 1;\nexport const b = 2;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('indexedTree', { timeout: 30_000 }, () => {
  it("is HEAD's tree for a clean checkout", async () => {
    expect(await makeGitReader({ cwd: repo }).indexedTree()).toBe(git('rev-parse', 'HEAD^{tree}'));
  });

  it("is HEAD's tree when only line endings differ, as a checkout on another runner writes them", async () => {
    await writeFile(join(repo, 'Lines.tsx'), 'export const a = 1;\r\nexport const b = 2;\r\n');
    expect(await makeGitReader({ cwd: repo }).indexedTree()).toBe(git('rev-parse', 'HEAD^{tree}'));
  });

  it('is the tree of the bytes on disk when a file changed', async () => {
    await writeFile(join(repo, 'App.tsx'), 'export const App = 2;\n');
    await writeFile(join(repo, 'New.tsx'), 'export const New = 1;\n');
    const reader = makeGitReader({ cwd: repo });
    const tree = await reader.indexedTree();
    expect(tree).not.toBe(git('rev-parse', 'HEAD^{tree}'));
    expect(tree).toBe(await reader.writeTree());
  });

  it.runIf(process.platform !== 'win32')('runs no clean filter program the repository names', async () => {
    const log = `${repo}.filter-log`;
    const program = join(repo, '.git', 'clean.sh');
    await writeFile(program, `#!/bin/sh\necho clean >> '${log}'\nexec cat\n`);
    await chmod(program, 0o755);
    await writeFile(log, '');
    git('config', 'filter.planted.clean', program);
    await writeFile(join(repo, '.git', 'info', 'attributes'), '* filter=planted\n');
    await writeFile(join(repo, 'App.tsx'), 'export const App = 2;\n');
    await makeGitReader({ cwd: repo }).indexedTree();
    expect(await readFile(log, 'utf8')).toBe('');
  });

  it('asks for a first commit in a repository with no commits', async () => {
    const empty = await realpath(await mkdtemp(join(tmpdir(), 'usabl-indexed-tree-empty-')));
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: empty });
      await writeFile(join(empty, 'App.tsx'), 'export const App = 1;\n');
      await expect(makeGitReader({ cwd: empty }).indexedTree()).rejects.toThrow(/Make a first commit/u);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});
