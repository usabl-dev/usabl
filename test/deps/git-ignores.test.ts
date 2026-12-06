/**
 * The git reader says whether git ignores a path, so the local guard can pass over a folder it
 * may not read only when git ignores it. Any failure reads as not ignored, so the guard then
 * fails closed.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeGitReader } from '../../src/deps/git.js';
import { nameFromBytes } from '../../src/primitives/tree-names.js';

const roots: string[] = [];

async function repo(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'usabl-git-ignores-')));
  roots.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  return root;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

describe('ignores', () => {
  it('says git ignores a folder that .gitignore names, and no other', async () => {
    const root = await repo();
    await writeFile(join(root, '.gitignore'), 'pgdata/\n*.log\n');
    await mkdir(join(root, 'pgdata'), { recursive: true });
    await mkdir(join(root, 'policy'), { recursive: true });
    await mkdir(join(root, 'sub/deeper'), { recursive: true });
    const git = makeGitReader({ cwd: join(root, 'sub/deeper') });
    await expect(git.ignores!('pgdata')).resolves.toBe(true);
    await expect(git.ignores!('policy')).resolves.toBe(false);
    await expect(git.ignores!('sub/deeper')).resolves.toBe(false);
    await expect(git.ignores!('')).resolves.toBe(false);
  });

  it('reads a name that is not valid UTF-8 as not ignored', async () => {
    const root = await repo();
    await writeFile(join(root, '.gitignore'), '*\n');
    const git = makeGitReader({ cwd: root });
    await expect(git.ignores!(nameFromBytes(Buffer.from('p\xff', 'latin1')))).resolves.toBe(false);
  });

  it('reads a folder outside any repository as not ignored', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'usabl-git-ignores-none-')));
    roots.push(root);
    await expect(makeGitReader({ cwd: root }).ignores!('anything')).resolves.toBe(false);
  });
});

describe('ignoredAmong', () => {
  it('gives the same answer as ignores for each path, in one question', async () => {
    const root = await repo();
    await writeFile(join(root, '.gitignore'), 'node_modules/\n*.log\npolicies/cache\n');
    await mkdir(join(root, 'node_modules/.pnpm'), { recursive: true });
    await mkdir(join(root, 'policies'), { recursive: true });
    await mkdir(join(root, 'sub/deeper'), { recursive: true });
    await writeFile(join(root, 'policies/tracked.log'), 'kept\n');
    execFileSync('git', ['add', '-f', 'policies/tracked.log'], { cwd: root });
    const git = makeGitReader({ cwd: join(root, 'sub/deeper') });
    const paths = [
      'node_modules',
      'node_modules/react',
      'policies',
      'policies/cache',
      'policies/new.log',
      'policies/tracked.log',
      'sub/deeper',
      'name with spaces',
      'line\nbreak.log',
      '',
      ':(glob)*',
      nameFromBytes(Buffer.from('p\xff.log', 'latin1')),
    ];
    const ignored = await git.ignoredAmong!(paths);
    expect([...ignored].sort()).toEqual(['line\nbreak.log', 'node_modules', 'node_modules/react', 'policies/cache', 'policies/new.log']);
    for (const path of paths) {
      expect(ignored.has(path), path).toBe(await git.ignores!(path));
    }
  });

  it('reads nothing as ignored outside any repository', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'usabl-git-ignores-none-')));
    roots.push(root);
    expect(await makeGitReader({ cwd: root }).ignoredAmong!(['anything'])).toEqual(new Set());
  });

  it('asks nothing for no paths', async () => {
    const root = await repo();
    expect(await makeGitReader({ cwd: root }).ignoredAmong!([])).toEqual(new Set());
  });
});
