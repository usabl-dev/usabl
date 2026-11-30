/**
 * The local guard reads the policy text the run reads at the trusted ref: the ledgers and the
 * requirement files. The git reader checks each object against its id, so a policy blob both sides
 * share, overwritten in .git/objects, stops the guard with an error that names git fsck. The ids
 * the guard compares still match there, so before, the guard passed and the run read the new text.
 * An honest repository reads as before.
 *
 * Real git and the real file reader in a temporary folder.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Deps, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { checkGuard } from '../../src/trust/guard.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const config: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['policy/**'],
  requirements: 'requirements',
};

let repo = '';
let home = '';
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

async function forgeBlob(path: string, content: string): Promise<void> {
  const id = git('rev-parse', `trusted:${path}`).trim();
  expect(git('rev-parse', `HEAD:${path}`).trim()).toBe(id);
  const object = join(repo, '.git/objects', id.slice(0, 2), id.slice(2));
  await chmod(object, 0o644);
  await writeFile(object, deflateSync(Buffer.concat([Buffer.from(`blob ${String(content.length)}\0`), Buffer.from(content)])));
  expect(git('cat-file', 'blob', `trusted:${path}`)).toBe(content);
}

function deps(): Deps {
  return { ...makeFakeDeps(), git: makeGitReader({ cwd: repo }), fs: makeFsGlob({ cwd: repo }) };
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-guard-text-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-guard-text-')));
  git('init', '-q', '-b', 'main');
  await write('usabl.config.json', JSON.stringify(config, null, 2) + '\n');
  await write('.usabl-waivers.json', '{"version":1,"waivers":[]}\n');
  await write('.usabl-evidence.json', '{"version":3,"entries":[]}\n');
  await write('requirements/form.yaml', 'id: form\n');
  await write('policy/p.json', '{"strict":true}\n');
  await write('src/App.tsx', 'export const App = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('branch', 'trusted');
  await write('src/App.tsx', 'export const App = 2;\n');
  git('commit', '-q', '-am', 'change the screen');
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe('the local guard reads the policy text at the trusted ref', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('finds nothing changed in an honest repository', async () => {
    await expect(checkGuard(deps(), 'trusted')).resolves.toEqual([]);
    await expect(checkGuard(deps())).resolves.toEqual([]);
  });

  it.each([
    ['the waivers', '.usabl-waivers.json', '{"version":1,"waivers":[{"rule":"label"}]}\n'],
    ['the floor', '.usabl-evidence.json', '{"version":3,"entries":[{"rule":"label"}]}\n'],
    ['the config', 'usabl.config.json', '{"guardedPaths":[]}\n'],
    ['a requirement file', 'requirements/form.yaml', 'id: weaker\n'],
  ])('stops on %s overwritten in .git/objects', async (_label, path, content) => {
    await forgeBlob(path, content);
    await expect(checkGuard(deps(), 'trusted')).rejects.toThrow(/git fsck/u);
    await expect(checkGuard(deps())).rejects.toThrow(/git fsck/u);
  });
});
