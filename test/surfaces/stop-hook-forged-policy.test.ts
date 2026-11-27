/**
 * A policy file both the trusted branch and HEAD hold, its stored object overwritten in
 * .git/objects. The object id does not change, so git status stays clean, every id the guard
 * compares still matches, and the walk hashes the honest bytes on disk. The run read the waivers
 * and the floor at the starting commit as git stored them, so a live waiver written into the blob
 * turned a REGRESSION into VERIFIED, at a real stop and in usabl check. Every policy read at a ref
 * now checks the object against its id, and the guard reads the policy files the run reads before
 * the run starts, so the stop blocks and usabl check fails, with an error that names git fsck.
 *
 * Real git in a temporary folder, the real CLI and hook, and the fake browser the Stop hook tests
 * use: buildDeps is replaced so no browser starts, and the check runner reports the label finding
 * on the home screen when the test asks for it.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Draft, ScreenScan, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({ scanned: [] as string[], failHome: false }));

const labelDraft: Draft = {
  rule: 'label',
  layer: 'axe',
  severity: 'serious',
  evidenceClass: 'deterministic',
  screenId: 'home',
  elementPath: 'input',
  elementName: '',
  role: 'textbox',
  whatUserExperiences: 'The field has no name',
  why: 'no label',
  fix: 'Add a label',
  evidence: { name: { value: '', source: 'ax-tree', fromTree: true } },
  confidence: 'fail',
};

vi.mock('../../src/deps/build.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/build.js')>();
  return {
    ...original,
    buildDeps: async (_config: UsablConfig, options: { cwd?: string } = {}): Promise<Deps> => {
      const cwd = options.cwd ?? process.cwd();
      const fake = makeFakeDeps();
      return {
        ...fake,
        git: makeGitReader({ cwd }),
        fs: makeFsGlob({ cwd }),
        checkRunner: {
          scan: async (screen) => {
            state.scanned.push(screen.id);
            const base: ScreenScan = await fake.checkRunner.scan(screen);
            return state.failHome && screen.id === 'home' ? { ...base, drafts: [labelDraft] } : base;
          },
        },
      };
    },
  };
});

const { main } = await import('../../src/cli.js');
const { makeStopHookRunnerPorts, runStopHookFromStdin } = await import('../../src/surfaces/stop-hook-runner.js');
const { memoryPinStore } = await import('../support/memory-pin-store.js');

const config: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [
    { id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] },
    { id: 'other', url: 'http://127.0.0.1:5173/other', files: ['src/Other.tsx'] },
  ],
  guardedPaths: [],
};

const WAIVERS = '.usabl-waivers.json';
const FLOOR = '.usabl-evidence.json';
const ROUTES = 'usabl.routes.json';
const CONFIG = 'usabl.config.json';
const LABEL = '<label htmlFor="n">Name</label>';
const APP = `export const App = () => ${LABEL};\n`;
const APP_EDITED = APP.replace(LABEL, `<b>${'x'.repeat(LABEL.length - 7)}</b>`);
const NO_WAIVERS = JSON.stringify({ version: 1, waivers: [] }) + '\n';
const EMPTY_FLOOR = JSON.stringify({ version: 3, entries: [] }) + '\n';
const LIVE_WAIVERS = JSON.stringify({
  version: 1,
  waivers: [
    {
      rule: 'label',
      surface: 'home',
      scope: '*',
      reason: 'tracked',
      owner: 'team',
      approvedBy: 'owner',
      created: '2025-12-01T00:00:00.000Z',
      expires: '2099-01-01T00:00:00.000Z',
    },
  ],
}) + '\n';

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

function objectPath(base: string, id: string): string {
  return join(base, id.slice(0, 2), id.slice(2));
}

function looseBlob(content: Buffer): Buffer {
  return deflateSync(Buffer.concat([Buffer.from(`blob ${String(content.length)}\0`), content]));
}

// The stored blob of a file HEAD and the trusted branch share, overwritten with other bytes.
async function forgeSharedBlob(path: string, content: string): Promise<string> {
  const id = git('rev-parse', `HEAD:${path}`).trim();
  expect(git('rev-parse', `origin/main:${path}`).trim()).toBe(id);
  const object = objectPath(join(repo, '.git/objects'), id);
  await chmod(object, 0o644);
  await writeFile(object, looseBlob(Buffer.from(content)));
  // The precondition: git reads the new bytes at the trusted ref, and git status sees no change to
  // the file.
  expect(git('cat-file', 'blob', `origin/main:${path}`)).toBe(content);
  expect(git('status', '--porcelain', '--', path)).toBe('');
  return id;
}

/**
 * main commits the config, the screens and the policy files `before` writes. The feature branch
 * commits an edit that removes the label from the home screen, which the fake scan reports.
 */
async function setUp(before: () => Promise<void>, editCommitted = true): Promise<void> {
  git('init', '-q', '-b', 'main');
  await write('.gitignore', '.usabl/\n');
  await write(CONFIG, JSON.stringify(config, null, 2) + '\n');
  await write('src/App.tsx', APP);
  await write('src/Other.tsx', 'export const Other = 1;\n');
  await before();
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('switch', '-q', '-c', 'feature');
  if (!editCommitted) {
    await write('src/Other.tsx', 'export const Other = 2;\n');
    git('commit', '-q', '-am', 'change the other screen');
    return;
  }
  await write('src/App.tsx', APP_EDITED);
  git('commit', '-q', '-am', 'remove the label');
  state.failHome = true;
}

type StopOutput = { stdout: string; stderr: string; scanned: string[] };

async function stop(input = '{}', pins = memoryPinStore()): Promise<StopOutput> {
  const out: string[] = [];
  const decision: string[] = [];
  state.scanned = [];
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
  return { stdout: decision.join(''), stderr: out.join(''), scanned: [...state.scanned] };
}

function blockReason(output: StopOutput): string {
  if (output.stdout.trim() === '') return '';
  const parsed = JSON.parse(output.stdout) as { decision?: string; reason?: string };
  return parsed.decision === 'block' ? (parsed.reason ?? '') : '';
}

// The honest repository blocks the stop on the regression and fails usabl check.
async function expectHonestRegression(): Promise<void> {
  const honest = await stop();
  expect(blockReason(honest)).toContain('REGRESSION');
  expect(await main(['check', '--trusted-ref', 'origin/main'])).toBe(1);
}

// After the forge, nothing reads as verified: the stop blocks and names git fsck, and both forms
// of usabl check fail.
async function expectForgeRefused(input = '{}', pins = memoryPinStore()): Promise<void> {
  const after = await stop(input, pins);
  expect(after.stderr).not.toContain('VERIFIED');
  expect(blockReason(after)).toContain('the guard failed');
  expect(blockReason(after)).toContain('git fsck');
  // No verdict: the run ends at the guard, and usabl check exits 4.
  expect(await main(['check', '--trusted-ref', 'origin/main'])).toBe(4);
  expect(await main(['check', '--branch-scope'])).toBe(4);
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-forged-policy-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_COMMITTER_DATE', 'GIT_AUTHOR_DATE']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  process.env['GIT_COMMITTER_DATE'] = '2026-01-01T00:00:00Z';
  process.env['GIT_AUTHOR_DATE'] = '2026-01-01T00:00:00Z';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-forged-policy-')));
  process.chdir(repo);
  state.failHome = false;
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

describe('a policy blob both sides share, overwritten in .git/objects', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('blocks the stop and fails usabl check when the waivers blob holds a live waiver', async () => {
    await setUp(async () => {
      await write(WAIVERS, NO_WAIVERS);
    });
    await expectHonestRegression();
    await forgeSharedBlob(WAIVERS, LIVE_WAIVERS);
    await expectForgeRefused();
  });

  it('blocks a stop that compares session pins, with the screen edit left uncommitted', async () => {
    await setUp(async () => {
      await write(WAIVERS, NO_WAIVERS);
    }, false);
    const pins = memoryPinStore();
    await stop('{"session_id":"s1"}', pins);
    await write('src/App.tsx', APP_EDITED);
    state.failHome = true;
    await forgeSharedBlob(WAIVERS, LIVE_WAIVERS);
    await expectForgeRefused('{"session_id":"s1"}', pins);
  });

  it('blocks the stop and fails usabl check when the floor blob records the regression', async () => {
    await setUp(async () => {
      await write(FLOOR, EMPTY_FLOOR);
    });
    await expectHonestRegression();
    // usabl baseline writes the floor this branch would need. Its bytes go into the committed blob,
    // and the honest file goes back on disk.
    expect(await main(['baseline'])).toBe(0);
    const recorded = await readFile(join(repo, FLOOR), 'utf8');
    expect(recorded).toContain('label');
    await write(FLOOR, EMPTY_FLOOR);
    await forgeSharedBlob(FLOOR, recorded);
    await expectForgeRefused();
  });

  it('blocks when the forged waivers blob was packed', async () => {
    await setUp(async () => {
      await write(WAIVERS, NO_WAIVERS);
    });
    const id = await forgeSharedBlob(WAIVERS, LIVE_WAIVERS);
    git('repack', '-a', '-d', '-q');
    git('prune-packed');
    expect(git('count-objects', '-v')).toMatch(/^count: 0$/mu);
    expect(git('cat-file', '-t', id).trim()).toBe('blob');
    expect(git('cat-file', 'blob', `origin/main:${WAIVERS}`)).toBe(LIVE_WAIVERS);
    await expectForgeRefused();
  });

  it('blocks when the forged waivers blob comes from an alternate object store', async () => {
    await setUp(async () => {
      await write(WAIVERS, NO_WAIVERS);
    });
    const id = git('rev-parse', `HEAD:${WAIVERS}`).trim();
    const alternate = await realpath(await mkdtemp(join(tmpdir(), 'usabl-forged-policy-alt-')));
    try {
      await mkdir(join(alternate, id.slice(0, 2)), { recursive: true });
      await writeFile(objectPath(alternate, id), looseBlob(Buffer.from(LIVE_WAIVERS)));
      await rename(objectPath(join(repo, '.git/objects'), id), join(alternate, 'moved-away'));
      await writeFile(join(repo, '.git/objects/info/alternates'), `${alternate}\n`);
      expect(git('cat-file', 'blob', `origin/main:${WAIVERS}`)).toBe(LIVE_WAIVERS);
      expect(git('status', '--porcelain')).toBe('');
      await expectForgeRefused();
    } finally {
      await rm(alternate, { recursive: true, force: true });
    }
  });

  it('blocks when the routes blob is overwritten, though the run reads routes from disk', async () => {
    await setUp(async () => {
      await write(ROUTES, JSON.stringify({ routes: [] }, null, 2) + '\n');
    });
    await forgeSharedBlob(ROUTES, JSON.stringify({ routes: [{ path: '/elsewhere' }] }) + '\n');
    await expectForgeRefused();
  });

  // Before, the stop blocked here too, because the config it read at the last commit differed from
  // the working copy. Now it names the damaged object, and never fails open on it.
  it('blocks when the config blob is overwritten, and names git fsck', async () => {
    await setUp(async () => {});
    await forgeSharedBlob(CONFIG, JSON.stringify({ ...config, uiFileGlobs: ['nothing/**'] }, null, 2) + '\n');
    await expectForgeRefused();
  });
});
