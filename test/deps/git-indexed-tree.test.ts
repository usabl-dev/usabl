/**
 * The tree the history of main scans records. It came from `git add -A` into a temporary index,
 * which ran the clean filter program the repository named. Now it is HEAD's tree when the walk reads
 * no change against HEAD, and otherwise the tree of the bytes on disk, and no git command converts a
 * file, so no filter program runs.
 */
import { execFileSync, spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeGitReader } from '../../src/deps/git.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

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

// A python3 that can map a file, for the memory map test. Without one the test is skipped.
const hasPython = ((): boolean => {
  try {
    execFileSync('python3', ['-c', 'import mmap'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const withMemoryMap = process.platform === 'win32' || !hasPython ? it.skip : it;

describe('the tree indexedTree records', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // The changed list keeps a hash by the file's times. A write through a memory map to a page that
  // is already dirty moves neither time, so the cached hash says the file is unchanged when its
  // bytes changed. The recorded tree must come from the bytes, never from that cache.
  withMemoryMap('is the tree of the bytes on disk when a stale cached hash reads the file unchanged', async () => {
    const path = join(repo, 'Mapped.tsx');
    await writeFile(path, 'A'.repeat(4096));
    git('add', 'Mapped.tsx');
    git('commit', '-q', '-m', 'a mapped file');
    const headTree = git('rev-parse', 'HEAD^{tree}');
    // Maps the file and writes one byte at an offset for each line "<offset> <letter>" on stdin.
    const mapper = spawn(
      'python3',
      [
        '-c',
        'import mmap,os,sys\nfd=os.open(sys.argv[1],os.O_RDWR)\nm=mmap.mmap(fd,4096)\nfor line in sys.stdin:\n  at,letter=line.split()\n  m[int(at):int(at)+1]=letter.encode()\n  print("ok",flush=True)',
        path,
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const lines: string[] = [];
    mapper.stdout.on('data', (chunk: Buffer) => lines.push(...chunk.toString('utf8').split('\n').filter((line) => line.length > 0)));
    const mapWrite = async (at: number, letter: string): Promise<void> => {
      mapper.stdin.write(`${String(at)} ${letter}\n`);
      await new Promise<void>((resolve) => {
        const check = (): void => {
          if (lines.shift() !== undefined) resolve();
          else setTimeout(check, 20);
        };
        check();
      });
    };
    try {
      let shown = false;
      // The kernel can write the page back between the two writes, which moves the times. Then
      // the case did not happen, so it is tried again on another byte.
      for (let attempt = 0; attempt < 3 && !shown; attempt += 1) {
        // The same byte again: the page is dirty and the bytes still match HEAD.
        await mapWrite(attempt, 'A');
        // Past the two-second window, so the changed list keeps the hash in its cache.
        await new Promise((resolve) => setTimeout(resolve, 2500));
        const reader = makeGitReader({ cwd: repo });
        expect(await reader.statusZ()).toEqual([]);
        const times = await stat(path, { bigint: true });
        await mapWrite(attempt, 'C');
        const after = await stat(path, { bigint: true });
        if (after.mtimeNs !== times.mtimeNs || after.ctimeNs !== times.ctimeNs) {
          await mapWrite(attempt, 'A');
          continue;
        }
        shown = true;
        const recorded = await reader.indexedTree();
        expect(recorded).not.toBe(headTree);
        expect(recorded).toBe(await makeGitReader({ cwd: repo }).writeTree());
      }
      expect(shown, 'a second write through the map kept both file times in one of three tries').toBe(true);
    } finally {
      mapper.stdin.end();
      mapper.kill();
    }
  });
});
