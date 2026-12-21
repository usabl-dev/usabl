/**
 * The probe that tells whether a folder is inside a linked Git worktree, run against real git in
 * temporary folders. Codex reads a linked worktree's hooks from the main checkout, so install and
 * doctor need this answer. The probe answers null when it cannot tell, never false.
 *
 * The test's own git commands read no Git settings of the developer: GIT_CONFIG_GLOBAL and
 * GIT_CONFIG_SYSTEM name an empty file, the template folder is empty, and the identity is set
 * with -c.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isLinkedGitWorktree } from '../../src/deps/linked-git-worktree.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const execFileAsync = promisify(execFile);

let base = '';
let emptyConfig = '';
let emptyTemplates = '';

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync('git', ['-c', 'user.name=Test User', '-c', 'user.email=test@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_SYSTEM: emptyConfig,
      GIT_TEMPLATE_DIR: emptyTemplates,
    },
  });
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'usabl-linked-worktree-')));
  emptyConfig = join(base, 'empty.gitconfig');
  await writeFile(emptyConfig, '');
  emptyTemplates = join(base, 'templates');
  await mkdir(emptyTemplates);
  await mkdir(join(base, 'main', 'sub'), { recursive: true });
  await git(join(base, 'main'), 'init', '-q');
  await git(join(base, 'main'), 'commit', '-q', '--allow-empty', '-m', 'base');
  await git(join(base, 'main'), 'worktree', 'add', '-q', join(base, 'linked'));
  await mkdir(join(base, 'linked', 'sub'));
  await mkdir(join(base, 'plain'));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('isLinkedGitWorktree with real git', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('answers false in a new repository', async () => {
    expect(await isLinkedGitWorktree(join(base, 'main'))).toBe(false);
  });

  it('answers false in a subfolder of a new repository', async () => {
    expect(await isLinkedGitWorktree(join(base, 'main', 'sub'))).toBe(false);
  });

  it('answers true in a linked worktree made with git worktree add', async () => {
    expect(await isLinkedGitWorktree(join(base, 'linked'))).toBe(true);
  });

  it('answers true in a subfolder of a linked worktree', async () => {
    expect(await isLinkedGitWorktree(join(base, 'linked', 'sub'))).toBe(true);
  });

  it('answers null in a folder that is not a repository', async () => {
    expect(await isLinkedGitWorktree(join(base, 'plain'))).toBeNull();
  });
});
