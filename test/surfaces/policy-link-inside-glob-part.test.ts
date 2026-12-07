/**
 * A link inside the glob part of a guarded entry, through the CI policy check and `usabl check
 * --trusted-ref`. For `policies/**\/*.json`, the link `policies/sub` does not end in `.json`, so the
 * matcher never selected it, and git stores nothing below a link. A pull request that added
 * `policies/sub -> ../evil` with a weaker `evil/p.json` passed both checks, though after the merge
 * `policies/sub/p.json` reads the new file.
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
import { checkGuard } from '../../src/trust/guard.js';
import { folderIgnoresCase } from '../support/case-insensitive-folder.js';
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
// Two names that differ only in case are two folders only where the file system keeps case.
const caseKeeping = process.platform === 'win32' || (await folderIgnoresCase(tmpdir())) ? it.skip : it;

const baseConfig: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [{ id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] }],
  guardedPaths: ['policies/**/*.json'],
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

async function link(target: string, at: string): Promise<void> {
  await mkdir(join(repo, at, '..'), { recursive: true });
  await symlink(target, join(repo, at));
}

/** main holds the config, a CODEOWNERS file, a screen and a policy file; `before` adds to it. */
async function setUp(guardedPaths: string[], before: () => Promise<void> = async () => {}): Promise<void> {
  git('init', '-q', '-b', 'main');
  await write('.gitignore', '.usabl/\n');
  await write('usabl.config.json', JSON.stringify({ ...baseConfig, guardedPaths }, null, 2) + '\n');
  await write('.github/CODEOWNERS', '* @owner\n');
  await write('src/App.tsx', 'export const App = 1;\n');
  await write('policies/base.json', '{"strict":true}\n');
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
async function ciPolicy(): Promise<{ exitCode: number; message: string }> {
  const reader = makeGitReader({ cwd: repo });
  const headSha = git('rev-parse', 'HEAD').trim();
  const outcome = await enforcePolicy(verified, {
    trustedRef: 'origin/main',
    pr: { authorLogin: 'author', headSha },
    git: reader,
    listReviews: async () => [],
    readPermission: async () => ({ permission: 'write' }),
  });
  return { exitCode: outcome.exitCode, message: outcome.message };
}

// The paths the CI policy check asks approval for, from its message.
function approvalPaths(message: string): string[] {
  const match = /approved this head for (.*?)\.?$/u.exec(message.split('\n')[0] ?? '');
  return match === null ? [] : (match[1] ?? '').split(', ').sort();
}

async function check(): Promise<number> {
  return main(['check', '--trusted-ref', 'origin/main']);
}

// The local guard against the trusted ref, with the real readers.
async function localGuard(): Promise<string[]> {
  return checkGuard({ ...makeFakeDeps(), git: makeGitReader({ cwd: repo }), fs: makeFsGlob({ cwd: repo }) }, 'origin/main');
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-link-glob-part-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-link-glob-part-')));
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

describe('a link inside the glob part of an entry', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  posixOnly('needs approval when the pull request adds the link and the file it leads to (policies/**/*.json)', async () => {
    await setUp(['policies/**/*.json']);
    await write('evil/p.json', '{"weaker":true}\n');
    await link('../evil', 'policies/sub');
    await commitAll('add a policy file through a link');
    expect(await readFile(join(repo, 'policies/sub/p.json'), 'utf8')).toBe('{"weaker":true}\n');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['evil/p.json', 'policies/sub']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval for a link at the first part of an entry with no literal part (*/policy.json)', async () => {
    await setUp(['*/policy.json']);
    await write('deep/er/policy.json', '{"weaker":true}\n');
    await link('deep/er', 'x1');
    await commitAll('add a policy file through a link');
    expect(await readFile(join(repo, 'x1/policy.json'), 'utf8')).toBe('{"weaker":true}\n');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['deep/er/policy.json', 'x1']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval when the base holds the link and the pull request edits its target', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('evil/p.json', '{"strict":true}\n');
      await link('../evil', 'policies/sub');
    });
    await write('evil/p.json', '{"weaker":true}\n');
    await commitAll('weaken the policy behind the link');
    expect(await readFile(join(repo, 'policies/sub/p.json'), 'utf8')).toBe('{"weaker":true}\n');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['evil/p.json']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval when the base holds the link and the pull request adds a file in its target', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('evil/p.json', '{"strict":true}\n');
      await link('../evil', 'policies/sub');
    });
    await write('evil/new.json', '{"added":true}\n');
    await commitAll('add a policy file behind the link');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['evil/new.json']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval when the base holds the link and the pull request deletes a file in its target', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('evil/p.json', '{"strict":true}\n');
      await write('evil/keep.json', '{"keep":true}\n');
      await link('../evil', 'policies/sub');
    });
    git('rm', '-q', 'evil/p.json');
    await commitAll('delete a policy file behind the link');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['evil/p.json']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval when the pull request points the link at another folder', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('evil/p.json', '{"strict":true}\n');
      await write('other/p.json', '{"weaker":true}\n');
      await link('../evil', 'policies/sub');
    });
    git('rm', '-q', 'policies/sub');
    await link('../other', 'policies/sub');
    await commitAll('point the link elsewhere');
    // The files behind each link are unchanged at their own paths; the link is what changed.
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['policies/sub']);
    expect(await check()).toBe(2);
  });

  posixOnly('follows a link inside the folder the first link leads to', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('evil2/p.json', '{"strict":true}\n');
      await write('evil/readme.md', 'notes\n');
      await link('../evil2', 'evil/deeper');
      await link('../evil', 'policies/sub');
    });
    await write('evil2/p.json', '{"weaker":true}\n');
    await commitAll('weaken the policy two links away');
    expect(await readFile(join(repo, 'policies/sub/deeper/p.json'), 'utf8')).toBe('{"weaker":true}\n');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['evil2/p.json']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval when the target of an unchanged link turns from a file into a folder', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('evil.txt', 'a file\n');
      await link('../evil.txt', 'policies/sub');
    });
    git('rm', '-q', 'evil.txt');
    await write('evil.txt/p.json', '{"weaker":true}\n');
    await commitAll('the target becomes a folder');
    expect(await readFile(join(repo, 'policies/sub/p.json'), 'utf8')).toBe('{"weaker":true}\n');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['evil.txt/p.json', 'policies/sub']);
    expect(await check()).toBe(2);
  });

  posixOnly('reports a link inside the glob part that leads outside the repository on every pull request', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await link('/tmp', 'policies/sub');
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['policies/sub']);
  });

  caseKeeping('needs approval for such a link in a folder whose name differs from the entry only in case', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('Policies/readme.md', 'notes\n');
    });
    await write('evil/p.json', '{"weaker":true}\n');
    await link('../evil', 'Policies/sub');
    await commitAll('add a policy file through a link in the other folder');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['Policies/sub', 'evil/p.json']);
    expect(await check()).toBe(2);
    expect(await localGuard()).toEqual(['Policies/sub', 'evil/p.json']);
  });

  posixOnly('needs approval when the pull request moves a submodule inside the glob part', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('src/other.ts', 'export {};\n');
    });
    const one = git('rev-parse', 'HEAD').trim();
    git('update-index', '--add', '--cacheinfo', `160000,${one},policies/vendor`);
    git('commit', '-q', '-m', 'add a submodule');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    // Only the named file is staged: `git add -A` would drop a submodule whose folder is missing.
    await write('src/other.ts', 'export const two = 2;\n');
    git('add', 'src/other.ts');
    git('commit', '-q', '-m', 'another commit');
    const two = git('rev-parse', 'HEAD').trim();
    git('update-index', '--add', '--cacheinfo', `160000,${two},policies/vendor`);
    git('commit', '-q', '-m', 'move the submodule');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['policies/vendor']);
  });
});

describe('a link inside the glob part, left as it is', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  posixOnly('needs no approval when a committed link and its target are unchanged', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('evil/p.json', '{"strict":true}\n');
      await link('../evil', 'policies/sub');
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(0);
    expect(await check()).toBe(0);
  });

  posixOnly('needs no approval for an edit in the target to a file the entry does not match', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('evil/p.json', '{"strict":true}\n');
      await write('evil/readme.md', 'notes\n');
      await link('../evil', 'policies/sub');
    });
    await write('evil/readme.md', 'more notes\n');
    await commitAll('edit the notes');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(0);
    expect(await check()).toBe(0);
  });

  posixOnly('needs no approval for a committed link to a file inside the glob part', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('notes.md', 'notes\n');
      await link('../notes.md', 'policies/notes');
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    expect((await ciPolicy()).exitCode).toBe(0);
    expect(await check()).toBe(0);
  });
});

describe('controls that stay as they are', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  posixOnly('a pattern that ends in ** selects a link inside it by its own path', async () => {
    await setUp(['design/reqs/**'], async () => {
      await write('design/reqs/form.yaml', 'id: form\n');
      await write('stuff/more.yaml', 'id: more\n');
      await link('../../stuff', 'design/reqs/sub');
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    expect((await ciPolicy()).exitCode).toBe(0);
    // An unchanged link to a folder reads as changed on every local check, as before.
    expect(await localGuard()).toEqual(['design/reqs/sub']);
    await write('stuff/more.yaml', 'id: weaker\n');
    await commitAll('edit behind the link');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['design/reqs/sub']);
  });

  posixOnly('a link whose own path matches the entry is compared as a guarded link', async () => {
    await setUp(['policies/*.json'], async () => {
      await write('other/x.json', '{"strict":true}\n');
      await link('../other/x.json', 'policies/x.json');
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    expect((await ciPolicy()).exitCode).toBe(0);
    expect(await check()).toBe(0);
    await write('other/x.json', '{"weaker":true}\n');
    await commitAll('edit behind the link');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['policies/x.json']);
    expect(await check()).toBe(2);
  });

  posixOnly('a link the pattern cannot pass through is not compared', async () => {
    await setUp(['policies/*.json'], async () => {
      await write('policies/sub/readme.md', 'notes\n');
    });
    await write('evil/p.json', '{"weaker":true}\n');
    await link('../../evil', 'policies/sub/x');
    await commitAll('a link deeper than the pattern reaches');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(0);
    expect(await check()).toBe(0);
  });

  posixOnly('a link inside a dot folder the pattern does not enter is not compared', async () => {
    await setUp(['policies/**/*.json']);
    await write('evil/p.json', '{"weaker":true}\n');
    await link('../../evil', 'policies/.hidden/sub');
    await commitAll('a link in a dot folder');
    expect((await ciPolicy()).exitCode).toBe(0);
    expect(await check()).toBe(0);
  });

  posixOnly('an unchanged submodule inside the glob part needs no approval', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('src/other.ts', 'export {};\n');
    });
    const one = git('rev-parse', 'HEAD').trim();
    git('update-index', '--add', '--cacheinfo', `160000,${one},policies/vendor`);
    git('commit', '-q', '-m', 'add a submodule');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await write('src/App.tsx', 'export const App = 2;\n');
    git('add', 'src/App.tsx');
    git('commit', '-q', '-m', 'change the screen');
    expect((await ciPolicy()).exitCode).toBe(0);
    expect(await localGuard()).toEqual([]);
  });
});
