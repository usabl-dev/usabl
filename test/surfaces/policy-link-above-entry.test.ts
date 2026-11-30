/**
 * A pull request that adds a link above a literal guarded entry redirects that entry. With
 * `guardedPaths: ['a/policy']` and nothing at `a/policy` on the base, a head that commits
 * `stuff/policy/p.json` and the link `a -> stuff` makes `a/policy` resolve to the new file after
 * the merge. git stores nothing below a link, so a listing under `a/policy` found nothing at
 * either ref, and the CI policy check passed with no approval. Now each ref is looked up one part
 * at a time, as the local guard looks up the working tree: the first part that is a link, a
 * submodule, or a file is compared too. A link with the same text and the same target on both
 * sides is no change.
 *
 * Real git in a temporary folder. The CI path is enforcePolicy with the real git reader and no
 * reviews; usabl check --trusted-ref runs the real CLI with the fake browser the Stop hook tests use.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Result, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { listDivergedGuardedPathsAtRefs } from '../../src/trust/guard.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

vi.mock('../../src/deps/build.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/build.js')>();
  return {
    ...original,
    buildDeps: async (_config: UsablConfig, options: { cwd?: string } = {}): Promise<Deps> => {
      const cwd = options.cwd ?? process.cwd();
      return { ...makeFakeDeps(), git: makeGitReader({ cwd }), fs: makeFsGlob({ cwd }) };
    },
  };
});

const { main } = await import('../../src/cli.js');
const { enforcePolicy } = await import('../../src/surfaces/policy-enforce.js');

const posixOnly = process.platform === 'win32' ? it.skip : it;

const baseConfig: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [{ id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] }],
  guardedPaths: ['a/policy'],
};

const verified: Result = {
  schemaVersion: 'usabl.result.v1',
  verdict: 'verified',
  summary: 'verified',
  screens: [],
  coverage: { changedFiles: [], affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: false },
  findings: [],
  receipt: null,
  dirtyGuardedPaths: [],
  exitCode: 0,
  accessibilityVerdict: 'verified',
  accessibilityExitCode: 0,
  paidDownCount: 0,
  floorHeadroom: [],
  floorUnconfirmed: [],
};

let repo = '';
let home = '';
let originalCwd = '';
const savedEnv: Record<string, string | undefined> = {};

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

async function write(path: string, text: string): Promise<void> {
  await mkdir(join(repo, path, '..'), { recursive: true });
  await writeFile(join(repo, path), text);
}

/** main holds the config, a CODEOWNERS file and a screen; `before` adds to it. Then a branch. */
async function setUp(config: UsablConfig = baseConfig, before: () => Promise<void> = async () => {}): Promise<void> {
  git('init', '-q', '-b', 'main');
  await write('.gitignore', '.usabl/\n');
  await write('usabl.config.json', JSON.stringify(config, null, 2) + '\n');
  await write('.github/CODEOWNERS', '* @owner\n');
  await write('src/App.tsx', 'export const App = 1;\n');
  await before();
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('switch', '-q', '-c', 'feature');
}

async function commitAll(message: string): Promise<void> {
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

// The CI policy check, as `usabl enforce policy` runs it: the head commit against the trusted ref,
// with no review on the pull request.
async function ciPolicy(): Promise<{ diverged: string[]; exitCode: number }> {
  const reader = makeGitReader({ cwd: repo });
  const headSha = git('rev-parse', 'HEAD').trim();
  const outcome = await enforcePolicy(verified, {
    trustedRef: 'origin/main',
    pr: { authorLogin: 'author', headSha },
    git: reader,
    listReviews: async () => [],
    readPermission: async () => ({ permission: 'write' }),
  });
  return { diverged: await listDivergedGuardedPathsAtRefs(reader, 'origin/main', headSha), exitCode: outcome.exitCode };
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-link-above-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-link-above-')));
  process.chdir(repo);
  const capture = (() => true) as typeof process.stdout.write;
  vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture);
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe('a pull request that adds a link above a literal guarded entry', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  posixOnly('needs approval in the CI policy check and in usabl check --trusted-ref', async () => {
    await setUp();
    await write('stuff/policy/p.json', '{"weaker":true}\n');
    await symlink('stuff', join(repo, 'a'));
    await commitAll('add a policy file through a link');
    // After the merge, a/policy resolves to the new file.
    expect(await readFile(join(repo, 'a/policy/p.json'), 'utf8')).toBe('{"weaker":true}\n');
    // The link, and the file it leads the entry to.
    await expect(ciPolicy()).resolves.toEqual({ diverged: ['a', 'stuff/policy/p.json'], exitCode: 2 });
    expect(await main(['check', '--trusted-ref', 'origin/main'])).toBe(2);
  });

  posixOnly('needs approval for a link two parts above the entry', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/b/policy'] });
    await write('stuff/b/policy/p.json', '{"weaker":true}\n');
    await symlink('stuff', join(repo, 'a'));
    await commitAll('add a policy file through a link');
    await expect(ciPolicy()).resolves.toEqual({ diverged: ['a', 'stuff/b/policy/p.json'], exitCode: 2 });
  });

  posixOnly('needs approval for a link above the requirements folder', async () => {
    await setUp({ ...baseConfig, guardedPaths: [], requirements: 'design/reqs' });
    await write('stuff/reqs/form.yaml', 'id: form\n');
    await symlink('stuff', join(repo, 'design'));
    await commitAll('add requirements through a link');
    await expect(ciPolicy()).resolves.toEqual({ diverged: ['design', 'stuff/reqs/form.yaml'], exitCode: 2 });
  });

  posixOnly('needs approval when the link above the entry changes its target', async () => {
    await setUp(baseConfig, async () => {
      await write('stuff/policy/p.json', '{"strict":true}\n');
      await write('other/policy/p.json', '{"weaker":true}\n');
      await symlink('stuff', join(repo, 'a'));
    });
    await rm(join(repo, 'a'));
    await symlink('other', join(repo, 'a'));
    await commitAll('point the link elsewhere');
    await expect(ciPolicy()).resolves.toEqual({ diverged: ['a'], exitCode: 2 });
  });

  it('needs approval for a submodule above the entry', async () => {
    await setUp();
    git('update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},a`);
    git('commit', '-q', '-m', 'add a submodule where the guarded folder would be');
    await expect(ciPolicy()).resolves.toEqual({ diverged: ['a'], exitCode: 2 });
  });

  it('needs approval for a file above the entry', async () => {
    await setUp();
    await write('a', 'a file where the guarded folder would be\n');
    await commitAll('add a file above the entry');
    await expect(ciPolicy()).resolves.toEqual({ diverged: ['a'], exitCode: 2 });
  });

  // The link's target folder holds the entry's files, so a change there is a change to the entry.
  posixOnly('needs approval when the folder a committed link above the entry points at changes', async () => {
    await setUp(baseConfig, async () => {
      await write('stuff/policy/p.json', '{"strict":true}\n');
      await symlink('stuff', join(repo, 'a'));
    });
    await write('stuff/policy/p.json', '{"weaker":true}\n');
    await commitAll('weaken the policy through the link');
    await expect(ciPolicy()).resolves.toEqual({ diverged: ['a', 'stuff/policy/p.json'], exitCode: 2 });
  });
});

describe('an honest pull request', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('needs no approval when no link is involved', async () => {
    await setUp(baseConfig, async () => {
      await write('a/policy/p.json', '{"strict":true}\n');
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ diverged: [], exitCode: 0 });
  });

  posixOnly('needs no approval when a committed link above the entry is unchanged', async () => {
    await setUp(baseConfig, async () => {
      await write('stuff/policy/p.json', '{"strict":true}\n');
      await symlink('stuff', join(repo, 'a'));
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ diverged: [], exitCode: 0 });
  });
});
