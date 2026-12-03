/**
 * The git reader keys each entry it lists at a ref by the name's bytes, so two names that are not
 * valid UTF-8 and decode to the same text are two entries, and each can be read again by its key.
 * With `fold`, a lookup also finds every name in the folder that a checkout ignoring case opens for
 * the path, each under its own name.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeGitReader } from '../../src/deps/git.js';
import { nameFromBytes, REPLACEMENT_CHARACTER } from '../../src/primitives/tree-names.js';
import { folderIgnoresCase } from '../support/case-insensitive-folder.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

// The Kelvin sign, which folds to k, and policy with a composed o acute.
const KELVIN = String.fromCodePoint(0x212a);
const COMPOSED = `p${String.fromCodePoint(0xf3)}licy`;

const linuxOnly = process.platform === 'linux' ? it : it.skip;
const caseKeeping = process.platform === 'win32' || (await folderIgnoresCase(tmpdir())) ? it.skip : it;

let repo = '';

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
}

async function write(path: string | Buffer, text: string): Promise<void> {
  const full = typeof path === 'string' ? join(repo, path) : Buffer.concat([Buffer.from(repo + '/'), path]);
  await writeFile(full, text);
}

beforeEach(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-git-name-keys-')));
  git('init', '-q', '-b', 'main');
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('names that are not valid UTF-8', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  linuxOnly('are two entries, each read by its own key', async () => {
    await mkdir(join(repo, 'policy'));
    await write(Buffer.from('policy/p\xff.json', 'latin1'), 'one\n');
    await write(Buffer.from('policy/p\xfe.json', 'latin1'), 'two\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    const reader = makeGitReader({ cwd: repo });
    const ff = nameFromBytes(Buffer.from('policy/p\xff.json', 'latin1'));
    const fe = nameFromBytes(Buffer.from('policy/p\xfe.json', 'latin1'));
    const listed = await reader.listEntries('HEAD', ['policy'], { recursive: true, text: 'blobs' });
    expect([...listed.keys()].sort()).toEqual([fe, ff].sort());
    expect(listed.get(ff)?.text).toBe('one\n');
    expect(listed.get(fe)?.text).toBe('two\n');
    expect(await reader.show('HEAD', ff)).toBe('one\n');
    expect(await reader.show('HEAD', fe)).toBe('two\n');
    expect(await reader.lsFiles('HEAD', 'policy')).toEqual([fe, ff].sort());
    // The lossy text names neither file.
    expect(await reader.show('HEAD', `policy/p${REPLACEMENT_CHARACTER}.json`)).toBeNull();
  });
});

describe('a lookup with fold', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  caseKeeping('finds every name in the folder that folds to the part, under its own name', async () => {
    await mkdir(join(repo, 'a/policy'), { recursive: true });
    await mkdir(join(repo, 'A/POLICY'), { recursive: true });
    await mkdir(join(repo, 'b'));
    await write('a/policy/p.json', 'p\n');
    await write('A/POLICY/q.json', 'q\n');
    await write('b/x.json', 'x\n');
    await symlink('b', join(repo, KELVIN));
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    const reader = makeGitReader({ cwd: repo });
    const folded = await reader.listEntries('HEAD', ['a', 'a/policy', 'k'], { recursive: false, fold: true, text: 'links' });
    expect([...folded.keys()].sort()).toEqual(['A', 'A/POLICY', 'a', 'a/policy', KELVIN].sort());
    expect(folded.get(KELVIN)).toMatchObject({ mode: '120000', text: 'b' });
    // Without fold, only the exact names.
    const exact = await reader.listEntries('HEAD', ['a', 'a/policy', 'k'], { recursive: false });
    expect([...exact.keys()].sort()).toEqual(['a', 'a/policy']);
  });

  it('finds the decomposed form of a composed name', async () => {
    const composed = COMPOSED;
    await mkdir(join(repo, composed.normalize('NFD')));
    await write(`${composed.normalize('NFD')}/p.json`, 'p\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    const reader = makeGitReader({ cwd: repo });
    const folded = await reader.listEntries('HEAD', [composed], { recursive: false, fold: true });
    expect([...folded.keys()]).toEqual([composed.normalize('NFD')]);
  });
});
