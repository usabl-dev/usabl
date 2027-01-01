/**
 * A link inside the glob part of a guarded entry, through real stops. For `policies/**\/*.json`, a
 * link `policies/sub` put in during a session redirects every file the entry matches below it.
 * Node's glob does not list through a link, and the byte read returns nothing below one, so both
 * sides read as nothing there and the next stop answered VERIFIED.
 *
 * A link git ignores and does not track, such as one in a pnpm `node_modules` folder, is no change
 * git can carry, and an entry such as `**\/*.json` must not report it on every stop.
 *
 * Real git in a temporary folder, the real CLI and hook, and the fake browser the Stop hook tests
 * use: buildDeps is replaced so no browser starts.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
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
const { makeStopHookRunnerPorts, runStopHookFromStdin } = await import('../../src/surfaces/stop-hook-runner.js');
const { memoryPinStore } = await import('../support/memory-pin-store.js');

const posixOnly = process.platform === 'win32' ? it.skip : it;

const FAST_PATH = 'Stored run record (exit 0, not re-scanned';

let repo = '';
let home = '';
let originalCwd = '';
const printed: string[] = [];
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

/**
 * A repository on a feature branch whose one commit changes src/Other.tsx, so a check has a screen
 * to verify and mints a receipt. `before` adds committed files to main.
 */
async function setUp(guardedPaths: string[], before: () => Promise<void> = async () => {}): Promise<void> {
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-link-glob-part-stop-')));
  process.chdir(repo);
  git('init', '-q', '-b', 'main');
  const config: UsablConfig = {
    appBaseUrl: 'http://127.0.0.1:5173',
    uiFileGlobs: ['src/**'],
    discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
    surfaces: [
      { id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] },
      { id: 'other', url: 'http://127.0.0.1:5173/other', files: ['src/Other.tsx'] },
    ],
    guardedPaths,
  };
  await write('.gitignore', '.usabl/\nnode_modules/\n');
  await write('usabl.config.json', JSON.stringify(config, null, 2) + '\n');
  await write('src/App.tsx', 'export const App = 1;\n');
  await write('src/Other.tsx', 'export const Other = 1;\n');
  await write('policies/base.json', '{"strict":true}\n');
  await before();
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('switch', '-q', '-c', 'feature');
  await write('src/Other.tsx', 'export const Other = 2;\n');
  git('commit', '-q', '-am', 'change the other screen');
}

async function stop(input = '{}', pins = memoryPinStore()): Promise<{ stdout: string; stderr: string }> {
  const out: string[] = [];
  const decision: string[] = [];
  const ports = {
    ...makeStopHookRunnerPorts({ startDir: repo, env: {} }),
    pins,
    stdoutWrite: async (text: string) => {
      decision.push(text);
    },
    stderrWrite: async (text: string) => {
      out.push(text);
    },
  };
  await runStopHookFromStdin(input, ports);
  return { stdout: decision.join(''), stderr: out.join('') };
}

function blockOf(stdout: string): { decision?: string; reason?: string } {
  return stdout.trim() === '' ? {} : (JSON.parse(stdout) as { decision?: string; reason?: string });
}

/** The verified stop the route starts from: it answers from the receipt the check minted. */
async function verifiedStop(): Promise<void> {
  printed.length = 0;
  expect(await main(['check', '--branch-scope']), printed.join('')).toBe(0);
  const first = await stop();
  expect(first.stderr).toContain(FAST_PATH);
}

/** The next stop blocks for approval, checks nothing from the receipt, and names the path. */
async function expectGuardedBlock(name: string): Promise<void> {
  const next = await stop();
  expect(next.stderr).not.toContain(FAST_PATH);
  expect(next.stderr).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
  const block = blockOf(next.stdout);
  expect(block.decision).toBe('block');
  expect(block.reason).toContain(name);
}

async function checkExit(): Promise<number> {
  printed.length = 0;
  return main(['check', '--branch-scope']);
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-link-glob-part-stop-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = '';
  const capture = ((text: string | Uint8Array) => {
    printed.push(String(text));
    return true;
  }) as typeof process.stdout.write;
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
  if (repo !== '') {
    await rm(repo, { recursive: true, force: true });
  }
  await rm(home, { recursive: true, force: true });
});

describe('a link put inside the glob part of an entry', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  posixOnly('blocks the next stop for policies/**/*.json, and usabl check needs approval', async () => {
    await setUp(['policies/**/*.json']);
    await verifiedStop();
    await write('evil/p.json', '{"weaker":true}\n');
    await link('../evil', 'policies/sub');
    await expectGuardedBlock('policies/sub');
    expect(await checkExit(), printed.join('')).toBe(2);
  });

  posixOnly('blocks the next stop for */policy.json, and usabl check needs approval', async () => {
    await setUp(['*/policy.json']);
    await verifiedStop();
    await write('deep/er/policy.json', '{"weaker":true}\n');
    await link('deep/er', 'x1');
    await expectGuardedBlock('x1');
    expect(await checkExit(), printed.join('')).toBe(2);
  });

  posixOnly('blocks the next stop for an edit behind a committed link', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('evil/p.json', '{"strict":true}\n');
      await link('../evil', 'policies/sub');
    });
    await verifiedStop();
    await write('evil/p.json', '{"weaker":true}\n');
    await expectGuardedBlock('evil/p.json');
    expect(await checkExit(), printed.join('')).toBe(2);
  });

  posixOnly('blocks the next stop for a link added to the index but not committed', async () => {
    await setUp(['policies/**/*.json']);
    await verifiedStop();
    await write('evil/p.json', '{"weaker":true}\n');
    await link('../evil', 'policies/sub');
    git('add', 'policies/sub', 'evil/p.json');
    await expectGuardedBlock('policies/sub');
  });
});

describe('an honest repository', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  posixOnly('answers from the receipt with a committed link inside the glob part', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('evil/p.json', '{"strict":true}\n');
      await link('../evil', 'policies/sub');
    });
    await verifiedStop();
    const next = await stop();
    expect(next.stderr).toContain(FAST_PATH);
  });

  posixOnly('answers from the receipt with a pnpm node_modules full of links that git ignores', async () => {
    const pnpm = async (): Promise<void> => {
      for (const name of ['react', 'vite', 'zod']) {
        await write(`node_modules/.pnpm/${name}@1.0.0/node_modules/${name}/package.json`, `{"name":"${name}"}\n`);
        await link(`.pnpm/${name}@1.0.0/node_modules/${name}`, `node_modules/${name}`);
      }
    };
    await setUp(['**/*.json'], pnpm);
    await verifiedStop();
    expect((await stop()).stderr).toContain(FAST_PATH);
    // An install during the session adds more links there.
    await write('node_modules/.pnpm/lit@1.0.0/node_modules/lit/package.json', '{"name":"lit"}\n');
    await link('.pnpm/lit@1.0.0/node_modules/lit', 'node_modules/lit');
    expect((await stop()).stderr).toContain(FAST_PATH);
    expect(await checkExit(), printed.join('')).toBe(0);
  });

  posixOnly('answers from the receipt with an ignored link inside a tracked folder', async () => {
    await setUp(['policies/**/*.json'], async () => {
      await write('.gitignore', '.usabl/\nnode_modules/\npolicies/cache\n');
      await write('evil/p.json', '{"strict":true}\n');
    });
    await verifiedStop();
    await link('../evil', 'policies/cache');
    expect((await stop()).stderr).toContain(FAST_PATH);
  });
});
