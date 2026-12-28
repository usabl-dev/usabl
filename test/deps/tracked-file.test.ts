/**
 * What trackedFile answers for one path, with real git in a temporary folder. The Stop
 * hook and usabl bypass act on the answer: test/surfaces/stop-hook-tracked-usabl-files.test.ts.
 */
import { execFileSync } from 'node:child_process';
import { chmod, link, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { trackedFile } from '../../src/deps/tracked-file.js';
import { makeProjectLinks, type ProjectLinks } from '../support/project-links.js';

const PATH = '.state/once';

describe('trackedFile', () => {
  let h: ProjectLinks;

  function git(...args: string[]): void {
    execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], { cwd: h.project, stdio: 'ignore' });
  }

  async function answer(): Promise<string> {
    return trackedFile(h.project, PATH);
  }

  beforeEach(async () => {
    h = await makeProjectLinks('usabl-tracked-file-');
    git('init', '-q', '-b', 'main');
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it('follows the index as a file is added, deleted from the folder, and taken out of git', async () => {
    expect(await answer()).toBe('untracked');
    await h.put(h.project, { [PATH]: 'x\n' });
    expect(await answer()).toBe('untracked');
    git('add', '--', PATH);
    expect(await answer()).toBe('tracked');
    await rm(join(h.project, '.state'), { recursive: true });
    expect(await answer()).toBe('tracked');
    git('rm', '-q', '--cached', '--', PATH);
    expect(await answer()).toBe('untracked');
  });

  it('reads the path as one exact name, never as a pattern', async () => {
    await h.put(h.project, { '.state/on?e': 'x\n', '.state/other': 'x\n' });
    git('add', '-A');
    expect(await answer()).toBe('untracked');
    expect(await trackedFile(h.project, '.state/o*')).toBe('untracked');
    expect(await trackedFile(h.project, ':(glob)**')).toBe('untracked');
    expect(await trackedFile(h.project, '.state/on?e')).toBe('tracked');
  });

  it('compares names without letter case only where the file system ignores it', async () => {
    await h.put(h.project, { '.STATE/Once': 'x\n' });
    git('add', '-A');
    expect(await answer()).toBe('untracked');

    // A second name for a .git file, as a file system that ignores letter case answers for .GIT.
    const tree = join(h.base, 'tree');
    git('commit', '-q', '-m', 'init');
    git('worktree', 'add', '-q', '-b', 'side', tree);
    await link(join(tree, '.git'), join(tree, '.GIT'));
    expect(await trackedFile(tree, PATH)).toBe('tracked');
  });

  it('says outside with no repository above, and unknown when git cannot read the one there is', async () => {
    expect(await trackedFile(h.outside, PATH)).toBe('outside');
    await h.put(h.project, { [PATH]: 'x\n' });
    git('add', '--', PATH);
    await writeFile(join(h.project, '.git', 'index'), 'not an index');
    expect(await answer()).toBe('unknown');
  });

  it.skipIf(typeof process.getuid !== 'function' || process.getuid() === 0)('says unknown when a folder on the way cannot be opened', async () => {
    await h.put(h.project, { [PATH]: 'x\n' });
    await chmod(join(h.project, '.state'), 0o000);
    try {
      expect(await answer()).toBe('unknown');
    } finally {
      await chmod(join(h.project, '.state'), 0o700);
    }
  });
});
