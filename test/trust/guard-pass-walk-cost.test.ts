/**
 * The cost of the walk of links inside the glob part of an entry. Links that lead into the same
 * folders, and entries that share a prefix, must not make the walk list those folders again, and
 * a walk that would list more folders than MAX_PASS_FOLDERS in one check stops and reports the
 * entry, so a code owner must approve.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Deps, FsGlob, GitReader, PathKind, TreeEntry, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { checkGuard, guardScopeAtRefs, MAX_PASS_FOLDERS } from '../../src/trust/guard.js';

const posixOnly = process.platform === 'win32' ? it.skip : it;

// Far above the second or two each call takes after the fix, and below what the trees took before
// it on a busy machine, so a return to the old cost fails here.
const CALL_CEILING_MS = 30_000;

function git(root: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test User', '-c', 'user.email=test@example.com', ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  }).trim();
}

function write(root: string, path: string, contents: string): void {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), contents);
}

function link(root: string, target: string, at: string): void {
  mkdirSync(join(root, at, '..'), { recursive: true });
  symlinkSync(target, join(root, at));
}

function config(guardedPaths: string[]): UsablConfig {
  return {
    appBaseUrl: 'http://127.0.0.1:5173',
    uiFileGlobs: ['src/**'],
    discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
    surfaces: [],
    guardedPaths,
  };
}

// A repository on main with the tree `build` makes, the branch `trusted` there, and one commit on
// top that changes only a screen file. `afterCommit` then changes the working tree.
function repository(root: string, guardedPaths: string[], build: () => void, afterCommit: () => void = () => {}): void {
  git(root, ['init', '-q', '--initial-branch=main']);
  write(root, 'usabl.config.json', JSON.stringify(config(guardedPaths)));
  write(root, 'src/App.tsx', 'export const App = 1;\n');
  write(root, '.gitignore', '.usabl/\n');
  build();
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  git(root, ['branch', 'trusted']);
  write(root, 'src/App.tsx', 'export const App = 2;\n');
  git(root, ['commit', '-q', '-am', 'change the screen']);
  afterCommit();
}

interface Counts {
  folderReads: Map<string, number>;
  ignoreQuestions: number;
}

// The real readers, counting each typed folder read by path and each batch question to git about
// ignored paths.
function countingDeps(root: string): { deps: Deps; counts: Counts } {
  const counts: Counts = { folderReads: new Map(), ignoreQuestions: 0 };
  const fs = makeFsGlob({ cwd: root });
  const realGit = makeGitReader({ cwd: root });
  const folderKinds = fs.folderKinds;
  const ignoredAmong = realGit.ignoredAmong;
  const countedFs: FsGlob = {
    ...fs,
    ...(folderKinds === undefined
      ? {}
      : {
          folderKinds: async (path: string) => {
            counts.folderReads.set(path, (counts.folderReads.get(path) ?? 0) + 1);
            return folderKinds.call(fs, path);
          },
        }),
  };
  const countedGit: GitReader = {
    ...realGit,
    ...(ignoredAmong === undefined
      ? {}
      : {
          ignoredAmong: async (paths: readonly string[]) => {
            counts.ignoreQuestions += 1;
            return ignoredAmong.call(realGit, paths);
          },
        }),
  };
  return { deps: { ...makeFakeDeps(), git: countedGit, fs: countedFs }, counts };
}

// The most times any one folder was read.
function mostReads(counts: Counts): number {
  return Math.max(0, ...counts.folderReads.values());
}

async function timed<T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const start = performance.now();
  const value = await run();
  return { value, ms: performance.now() - start };
}

// Each test, and the cleanup after it, which deletes a tree up to 1,500 folders deep.
const TEST_BUDGET_MS = 240_000;

describe('the cost of the walk of links inside the glob part', { timeout: TEST_BUDGET_MS }, () => {
  let root = '';

  afterEach(async () => {
    if (root !== '') await rm(root, { recursive: true, force: true });
    root = '';
  }, TEST_BUDGET_MS);

  async function newRoot(): Promise<string> {
    root = await mkdtemp(join(tmpdir(), 'usabl-pass-walk-cost-'));
    return root;
  }

  posixOnly('reads each folder once for 60 links into a chain 1,500 folders deep and 5 entries', async () => {
    const at = await newRoot();
    const entries = ['policies/**/*.json', 'policies/**/*.yml', 'policies/**/*.yaml', 'policies/**/*.md', 'policies/**/*.txt'];
    repository(at, entries, () => {
      let path = 't';
      for (let depth = 1; depth <= 1500; depth += 1) {
        path += '/d';
        if (depth <= 60) link(at, `../${path}`, `policies/l${String(depth)}`);
      }
      write(at, `${path}/p.json`, 'deep\n');
    });
    const { deps, counts } = countingDeps(at);
    const local = await timed(() => checkGuard(deps, 'trusted'));
    expect(local.value).toEqual([]);
    expect(mostReads(counts)).toBe(1);
    expect(local.ms).toBeLessThan(CALL_CEILING_MS);
    const ci = await timed(() => guardScopeAtRefs(makeGitReader({ cwd: at }), 'trusted', 'HEAD'));
    expect(ci.value.diverged).toEqual([]);
    expect(ci.ms).toBeLessThan(CALL_CEILING_MS);
  });

  posixOnly('reads each folder once for 1,000 links shared by 21 entries under one prefix', async () => {
    const at = await newRoot();
    const entries = [...Array.from({ length: 20 }, (_, k) => `policies/**/*.a${String(k)}`), 'policies/**/*.json'];
    repository(at, entries, () => {
      for (let index = 0; index < 1000; index += 1) {
        write(at, `t/f${String(index)}/p.json`, `${String(index)}\n`);
        link(at, `../t/f${String(index)}`, `policies/l${String(index)}`);
      }
    });
    const { deps, counts } = countingDeps(at);
    const local = await timed(() => checkGuard(deps, 'trusted'));
    expect(local.value).toEqual([]);
    expect(mostReads(counts)).toBe(1);
    expect(local.ms).toBeLessThan(CALL_CEILING_MS);
    const ci = await timed(() => guardScopeAtRefs(makeGitReader({ cwd: at }), 'trusted', 'HEAD'));
    expect(ci.value.diverged).toEqual([]);
    expect(ci.ms).toBeLessThan(CALL_CEILING_MS);
  });

  posixOnly('asks git about ignored paths once per level for 300 new links each to a folder 3 deep', async () => {
    const at = await newRoot();
    repository(
      at,
      ['policies/**/*.json'],
      () => write(at, 'policies/base.json', '{}\n'),
      () => {
        for (let index = 0; index < 300; index += 1) {
          write(at, `u/f${String(index)}/a/b/p.json`, `${String(index)}\n`);
          link(at, `../u/f${String(index)}`, `policies/n${String(index)}`);
        }
      },
    );
    const { deps, counts } = countingDeps(at);
    const local = await timed(() => checkGuard(deps, 'trusted'));
    // Every new link and every file behind it is reported: they are new policy.
    expect(local.value).toHaveLength(600);
    expect(local.value).toContain('policies/n0');
    expect(local.value).toContain('u/f0/a/b/p.json');
    expect(mostReads(counts)).toBe(1);
    // The prefix, then each of the three levels below the links, and no more.
    expect(counts.ignoreQuestions).toBeLessThanOrEqual(5);
    expect(local.ms).toBeLessThan(CALL_CEILING_MS);
    const ci = await timed(() => guardScopeAtRefs(makeGitReader({ cwd: at }), 'trusted', 'HEAD'));
    expect(ci.value.diverged).toEqual([]);
    expect(ci.ms).toBeLessThan(CALL_CEILING_MS);
  });

  posixOnly('reads each folder once for 60 links into a chain 300 folders deep and 1 entry', async () => {
    const at = await newRoot();
    repository(at, ['policies/**/*.json'], () => {
      let path = 't';
      for (let depth = 1; depth <= 300; depth += 1) {
        path += '/d';
        if (depth <= 60) link(at, `../${path}`, `policies/l${String(depth)}`);
      }
      write(at, `${path}/p.json`, 'deep\n');
    });
    const { deps, counts } = countingDeps(at);
    const local = await timed(() => checkGuard(deps, 'trusted'));
    expect(local.value).toEqual([]);
    expect(mostReads(counts)).toBe(1);
    expect(local.ms).toBeLessThan(CALL_CEILING_MS);
    const ci = await timed(() => guardScopeAtRefs(makeGitReader({ cwd: at }), 'trusted', 'HEAD'));
    expect(ci.value.diverged).toEqual([]);
    expect(ci.ms).toBeLessThan(CALL_CEILING_MS);
  });

  posixOnly('still reports an edit behind a link deep in a shared chain', async () => {
    const at = await newRoot();
    let deepest = 't';
    repository(at, ['policies/**/*.json', 'policies/**/*.yml'], () => {
      for (let depth = 1; depth <= 40; depth += 1) {
        deepest += '/d';
        if (depth <= 10) link(at, `../${deepest}`, `policies/l${String(depth)}`);
      }
      write(at, `${deepest}/p.json`, '{"strict":true}\n');
    });
    write(at, `${deepest}/p.json`, '{"weaker":true}\n');
    git(at, ['commit', '-q', '-am', 'weaken']);
    const { deps, counts } = countingDeps(at);
    expect(await checkGuard(deps, 'trusted')).toEqual([`${deepest}/p.json`]);
    expect(mostReads(counts)).toBe(1);
    expect((await guardScopeAtRefs(makeGitReader({ cwd: at }), 'trusted', 'HEAD')).diverged).toEqual([`${deepest}/p.json`]);
  });
});

// A link inside the glob part that leads to a folder holding more folders than the walk lists
// behind links in one check. The working tree and the refs are the real ones, with that folder's
// contents made up by the readers, so the test needs no tree that large on disk.
describe('a walk past MAX_PASS_FOLDERS folders', { timeout: TEST_BUDGET_MS }, () => {
  let root = '';

  afterEach(async () => {
    if (root !== '') await rm(root, { recursive: true, force: true });
    root = '';
  }, TEST_BUDGET_MS);

  const big = 'big';
  const names = (): string[] => Array.from({ length: MAX_PASS_FOLDERS + 1 }, (_, index) => `d${String(index)}`);

  // The real file reader, with `big` holding MAX_PASS_FOLDERS + 1 empty folders.
  function wideFs(at: string): FsGlob {
    const fs = makeFsGlob({ cwd: at });
    const folderKinds = fs.folderKinds!;
    const kindOf = fs.pathKind!;
    return {
      ...fs,
      folderKinds: async (path: string) => {
        if (path === big) return names().map((name) => [name, 'folder' as PathKind] as const);
        if (path.startsWith(`${big}/`)) return [];
        return folderKinds.call(fs, path);
      },
      folderNames: async (path: string) => {
        if (path === big) return names();
        if (path.startsWith(`${big}/`)) return [];
        return fs.folderNames!.call(fs, path);
      },
      pathKind: async (path: string) => (path.startsWith(`${big}/`) ? 'folder' : kindOf.call(fs, path)),
    };
  }

  // The real git reader, with each ref also holding a file in each of those folders.
  function wideReader(at: string): GitReader {
    const real = makeGitReader({ cwd: at });
    return {
      ...real,
      listEntries: async (ref, paths, options) => {
        const listed = await real.listEntries(ref, paths, options);
        if (!options.recursive || !paths.includes(big)) return listed;
        const added = new Map<string, TreeEntry>(listed);
        for (const name of names()) {
          added.set(`${big}/${name}/notes.txt`, { mode: '100644', type: 'blob', id: '0123456789abcdef0123456789abcdef01234567' });
        }
        return added;
      },
    };
  }

  posixOnly('reports the entry as changed, locally and in CI, with a notice that names it', async () => {
    root = await mkdtemp(join(tmpdir(), 'usabl-pass-walk-bound-'));
    const at = root;
    repository(at, ['policies/**/*.json'], () => {
      write(at, 'policies/base.json', '{}\n');
      write(at, `${big}/readme.md`, 'r\n');
      link(at, `../${big}`, 'policies/l');
    });
    const deps: Deps = { ...makeFakeDeps(), git: makeGitReader({ cwd: at }), fs: wideFs(at) };
    expect(await checkGuard(deps, 'trusted')).toEqual(['policies']);
    const ci = await guardScopeAtRefs(wideReader(at), 'trusted', 'HEAD');
    expect(ci.diverged).toEqual(['policies']);
    expect(ci.readWide.join('\n')).toContain(
      `usabl stopped following the links inside the guardedPaths entry "policies/**/*.json": they lead to more than ${MAX_PASS_FOLDERS.toLocaleString('en-US')} folders`,
    );
  });

  posixOnly('lists the same tree with no report when it is within the bound', async () => {
    root = await mkdtemp(join(tmpdir(), 'usabl-pass-walk-bound-'));
    const at = root;
    repository(at, ['policies/**/*.json'], () => {
      write(at, 'policies/base.json', '{}\n');
      write(at, `${big}/readme.md`, 'r\n');
      link(at, `../${big}`, 'policies/l');
    });
    const deps: Deps = { ...makeFakeDeps(), git: makeGitReader({ cwd: at }), fs: makeFsGlob({ cwd: at }) };
    expect(await checkGuard(deps, 'trusted')).toEqual([]);
    const ci = await guardScopeAtRefs(makeGitReader({ cwd: at }), 'trusted', 'HEAD');
    expect(ci.diverged).toEqual([]);
    expect(ci.readWide).toEqual([]);
  });
});
