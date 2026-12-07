/**
 * The bound on the walk of links inside the glob part, through the CI policy check, `usabl check
 * --trusted-ref` and the local guard. The bound counts only the folders that links inside the glob
 * part lead to. A large honest repository with no such link never reaches it, whatever its size and
 * however many entries it has; a link into a large folder still does, and the entry then needs
 * approval.
 *
 * Real git in a temporary folder. One folder's contents are made up by the readers, so the test
 * needs no tree that large on disk: the file reader lists the made-up folders there, and the git
 * reader lists a file in each at every ref.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, FsGlob, GitReader, PathKind, Result, TreeEntry, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { checkGuard, MAX_PASS_FOLDERS } from '../../src/trust/guard.js';

// The made-up folder: its path, how many folders it holds, and the blob each ref holds in each.
let wide: { folder: string; count: number; blob: string } | null = null;

function names(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `d${String(index)}`);
}

// The real file reader, with the made-up folder holding `count` folders, each with one file.
function wideFs(cwd: string): FsGlob {
  const fs = makeFsGlob({ cwd });
  if (wide === null) return fs;
  const { folder, count } = wide;
  const folderKinds = fs.folderKinds!;
  const folderNames = fs.folderNames!;
  const pathKind = fs.pathKind!;
  const below = (path: string): string[] | null => (path.startsWith(`${folder}/`) ? path.slice(folder.length + 1).split('/') : null);
  return {
    ...fs,
    folderKinds: async (path: string) => {
      if (path === folder) return names(count).map((name) => [name, 'folder' as PathKind] as const);
      const parts = below(path);
      if (parts !== null) return parts.length === 1 ? [['notes.txt', 'file' as PathKind] as const] : null;
      return folderKinds.call(fs, path);
    },
    folderNames: async (path: string) => {
      if (path === folder) return names(count);
      const parts = below(path);
      if (parts !== null) return parts.length === 1 ? ['notes.txt'] : null;
      return folderNames.call(fs, path);
    },
    pathKind: async (path: string) => {
      const parts = below(path);
      if (parts === null) return pathKind.call(fs, path);
      return parts.length === 1 ? 'folder' : parts.length === 2 && parts[1] === 'notes.txt' ? 'file' : null;
    },
  };
}

// The real git reader, with every recursive listing that covers the made-up folder also holding a
// file in each of its folders.
function wideReader(cwd: string): GitReader {
  const real = makeGitReader({ cwd });
  if (wide === null) return real;
  const { folder, count, blob } = wide;
  return {
    ...real,
    listEntries: async (ref, paths, options) => {
      const listed = await real.listEntries(ref, paths, options);
      const covers = paths.some((path) => path === '' || path === folder || folder.startsWith(`${path}/`));
      if (!options.recursive || !covers) return listed;
      const added = new Map<string, TreeEntry>(listed);
      for (const name of names(count)) added.set(`${folder}/${name}/notes.txt`, { mode: '100644', type: 'blob', id: blob });
      return added;
    },
  };
}

vi.mock('../../src/deps/build.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/build.js')>();
  return {
    ...original,
    buildDeps: async (_config: UsablConfig, options: { cwd?: string } = {}): Promise<Deps> => {
      const cwd = options.cwd ?? process.cwd();
      return { ...makeFakeDeps(), git: wideReader(cwd), fs: wideFs(cwd) };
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

// Each test, and the cleanup after it.
const TEST_BUDGET_MS = 120_000;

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

/**
 * main holds the config, a CODEOWNERS file, a screen, a policy file and the real folder `big`; the
 * branch `feature` changes only the screen. `before` adds to main.
 */
async function setUp(guardedPaths: string[], before: () => Promise<void> = async () => {}): Promise<void> {
  git('init', '-q', '-b', 'main');
  await write('.gitignore', '.usabl/\n');
  await write('usabl.config.json', JSON.stringify({ ...baseConfig, guardedPaths }, null, 2) + '\n');
  await write('.github/CODEOWNERS', '* @owner\n');
  await write('src/App.tsx', 'export const App = 1;\n');
  await write('policies/base.json', '{"strict":true}\n');
  await write('big/readme.txt', 'r\n');
  await before();
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('switch', '-q', '-c', 'feature');
  await write('src/App.tsx', 'export const App = 2;\n');
  git('commit', '-q', '-am', 'change the screen');
}

// The CI policy check, as `usabl enforce policy` runs it, with no review on the pull request.
async function ciPolicy(): Promise<{ exitCode: number; message: string }> {
  const headSha = git('rev-parse', 'HEAD').trim();
  const outcome = await enforcePolicy(verified, {
    trustedRef: 'origin/main',
    pr: { authorLogin: 'author', headSha },
    git: wideReader(repo),
    listReviews: async () => [],
    readPermission: async () => ({ permission: 'write' }),
  });
  return { exitCode: outcome.exitCode, message: outcome.message };
}

// The paths the CI policy check asks approval for, from its message, before any notice it appends.
function approvalPaths(message: string): string[] {
  const line = (message.split('\n')[0] ?? '').split('. usabl stopped')[0] ?? '';
  const match = /approved this head for (.*?)\.?$/u.exec(line);
  return match === null ? [] : (match[1] ?? '').split(', ').sort();
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-pass-walk-bound-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-pass-walk-bound-')));
  process.chdir(repo);
  wide = null;
  const capture = (() => true) as typeof process.stdout.write;
  vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture);
});

afterEach(async () => {
  vi.restoreAllMocks();
  wide = null;
  process.chdir(originalCwd);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
}, TEST_BUDGET_MS);

describe('the bound on the walk of links inside the glob part', { timeout: TEST_BUDGET_MS }, () => {
  posixOnly('never reaches a large honest repository with no link, under five entries that share the tree', async () => {
    const entries = ['**/*.json', '**/*.yml', '**/*.yaml', '**/*.toml', '**/*.md'];
    await setUp(entries);
    // Each entry walks every folder, so five entries walk more than MAX_PASS_FOLDERS in all.
    const count = Math.floor(MAX_PASS_FOLDERS / entries.length) + 10;
    wide = { folder: 'big', count, blob: git('rev-parse', 'HEAD:big/readme.txt').trim() };
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(0);
    expect(ci.message).not.toContain('usabl stopped');
    expect(await main(['check', '--trusted-ref', 'origin/main'])).toBe(0);
    expect(await checkGuard({ ...makeFakeDeps(), git: wideReader(repo), fs: wideFs(repo) }, 'origin/main')).toEqual([]);
  });

  posixOnly('reaches it through a link into a large folder, and the entry needs approval', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await symlink('../big', join(repo, 'policies/l'));
    });
    wide = { folder: 'big', count: MAX_PASS_FOLDERS + 1, blob: git('rev-parse', 'HEAD:big/readme.txt').trim() };
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['policies']);
    expect(ci.message).toContain(
      `usabl stopped following the links inside the guardedPaths entry "policies/**/*.json": they lead to more than ${MAX_PASS_FOLDERS.toLocaleString('en-US')} folders`,
    );
    expect(await main(['check', '--trusted-ref', 'origin/main'])).toBe(2);
    expect(await checkGuard({ ...makeFakeDeps(), git: wideReader(repo), fs: wideFs(repo) }, 'origin/main')).toEqual(['policies']);
  });
});
