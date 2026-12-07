/**
 * The guard's answer for links inside the glob part of an entry does not depend on the order in
 * which a listing gives its paths. Here the same repository is checked with the real readers and
 * with readers that give every listing in reverse order, and the answers must be the same.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { Deps, FsGlob, GitReader, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { checkGuard, computeSessionPins, guardScopeAtRefs } from '../../src/trust/guard.js';

const execFileAsync = promisify(execFile);
const posixOnly = process.platform === 'win32' ? it.skip : it;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function write(root: string, path: string, contents: string): Promise<void> {
  await mkdir(join(root, path, '..'), { recursive: true });
  await writeFile(join(root, path), contents);
}

async function link(root: string, target: string, at: string): Promise<void> {
  await mkdir(join(root, at, '..'), { recursive: true });
  await symlink(target, join(root, at));
}

const config: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['policies/**/*.json', '*/policy.json'],
};

function reversedMap<K, V>(map: Map<K, V>): Map<K, V> {
  return new Map([...map].reverse());
}

// The real git reader, with every tree listing given in reverse order.
function reversedReader(root: string): GitReader {
  const real = makeGitReader({ cwd: root });
  return {
    ...real,
    listEntries: async (ref, paths, options) => reversedMap(await real.listEntries(ref, [...paths].reverse(), options)),
    lsFilesUnder: async (ref, prefixes) => (await real.lsFilesUnder(ref, prefixes)).reverse(),
  };
}

// The real file reader, with every listing given in reverse order.
function reversedFs(root: string): FsGlob {
  const real = makeFsGlob({ cwd: root });
  return {
    ...real,
    glob: async (patterns) => (await real.glob(patterns)).reverse(),
    globUnder: async (folder, patterns) => (await real.globUnder!(folder, patterns)).reverse(),
    folderNames: async (path) => {
      const names = await real.folderNames!(path);
      return names === null ? null : Object.freeze([...names].reverse());
    },
  };
}

describe('links inside the glob part of an entry, read in any order', { timeout: 60_000 }, () => {
  let root = '';

  afterEach(async () => {
    if (root !== '') await rm(root, { recursive: true, force: true });
  });

  posixOnly('gives the same answer when every listing comes in reverse order', async () => {
    root = await mkdtemp(join(tmpdir(), 'usabl-link-glob-order-'));
    await git(root, ['init', '--initial-branch=main']);
    await git(root, ['config', 'user.name', 'Test User']);
    await git(root, ['config', 'user.email', 'test@example.com']);
    await write(root, 'usabl.config.json', JSON.stringify(config));
    await write(root, 'src/App.tsx', 'export {}\n');
    await write(root, 'policies/base.json', '{}\n');
    for (const name of ['a', 'b', 'c']) {
      await write(root, `t${name}/p.json`, '{"strict":true}\n');
      await link(root, `../t${name}`, `policies/${name}`);
    }
    await git(root, ['add', '-A']);
    await git(root, ['commit', '-m', 'base']);
    await git(root, ['branch', 'trusted']);
    for (const name of ['d', 'e', 'f']) {
      await write(root, `t${name}/p.json`, '{"weaker":true}\n');
      await link(root, `../t${name}`, `policies/${name}`);
    }
    await write(root, 'deep/er/policy.json', '{"weaker":true}\n');
    await link(root, 'deep/er', 'x1');
    await write(root, 'tb/p.json', '{"weaker":true}\n');
    await git(root, ['add', '-A']);
    await git(root, ['commit', '-m', 'head']);
    await write(root, 'tc/p.json', '{"weaker":true}\n');

    const plain: Deps = { ...makeFakeDeps(), git: makeGitReader({ cwd: root }), fs: makeFsGlob({ cwd: root }) };
    const reversed: Deps = { ...makeFakeDeps(), git: reversedReader(root), fs: reversedFs(root) };

    const ci = await guardScopeAtRefs(plain.git, 'trusted', 'HEAD');
    expect(ci.diverged).toEqual([
      'deep/er/policy.json',
      'policies/d',
      'policies/e',
      'policies/f',
      'tb/p.json',
      'td/p.json',
      'te/p.json',
      'tf/p.json',
      'x1',
    ]);
    expect(await guardScopeAtRefs(reversed.git, 'trusted', 'HEAD')).toEqual(ci);

    const local = await checkGuard(plain, 'trusted');
    expect(local).toEqual([...ci.diverged, 'tc/p.json'].sort());
    expect(await checkGuard(reversed, 'trusted')).toEqual(local);

    const pins = await computeSessionPins(plain, config);
    expect(Object.keys(pins)).toContain('policies/d');
    expect(await computeSessionPins(reversed, config)).toEqual(pins);
  });
});
