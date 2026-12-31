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
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Draft, ScreenScan, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({
  scanned: [] as string[],
  failHome: false,
  // Runs once, when the run lists the requirement files at the trusted ref, before the listing.
  // It stands for another process that writes to .git/objects at that moment.
  beforeListing: null as null | (() => Promise<void>),
}));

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
      const git = makeGitReader({ cwd });
      const listFiles = git.lsFiles.bind(git);
      git.lsFiles = async (ref, prefix) => {
        const hook = state.beforeListing;
        if (hook !== null) {
          state.beforeListing = null;
          await hook();
        }
        return listFiles(ref, prefix);
      };
      return {
        ...fake,
        git,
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
async function setUp(before: () => Promise<void>, editCommitted = true, committedConfig: UsablConfig = config): Promise<void> {
  git('init', '-q', '-b', 'main');
  await write('.gitignore', '.usabl/\n');
  await write(CONFIG, JSON.stringify(committedConfig, null, 2) + '\n');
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
  expect(after.stderr).not.toContain('No new accessibility barriers found by automated checks.');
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
  state.beforeListing = null;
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

function requirement(id: string, surface: string): string {
  return (
    `version: 1\nrequirements:\n  - id: ${id}\n    kind: content\n    surface: ${surface}\n` +
    '    description: The heading names the screen.\n    assertion:\n      type: content\n      selector: h1\n' +
    '      expectedText: Home\n    approved: true\n'
  );
}

describe('a tree only the trusted side holds, swapped after the guard read it', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // The requirements folder is config/reqs. bad.yaml names a screen that does not exist, so the
  // honest run is NOT COVERED. The branch changes config/notes.txt, so only the trusted commit
  // holds its config tree, while config/reqs is the same on both sides. The swap rewrites that
  // config tree to name a real tree that holds only a.yaml. It lands when the run lists the
  // requirement files, after the guard read the same tree. The listing took trees as stored, so
  // bad.yaml was left out and the stop said VERIFIED.
  it('keeps the honest listing, so the stop blocks NOT COVERED and usabl check exits 3', async () => {
    const withRequirements: UsablConfig = { ...config, requirements: 'config/reqs' };
    await setUp(
      async () => {
        await write('config/notes.txt', 'one\n');
        await write('config/reqs/a.yaml', requirement('heading', 'home'));
        await write('config/reqs/bad.yaml', requirement('missing', 'nosuch'));
      },
      false,
      withRequirements,
    );
    await write('config/notes.txt', 'two\n');
    git('commit', '-q', '-am', 'change the notes');
    const trustedConfigTree = git('rev-parse', 'origin/main:config').trim();
    expect(git('rev-parse', 'HEAD:config').trim()).not.toBe(trustedConfigTree);
    expect(git('rev-parse', 'HEAD:config/reqs').trim()).toBe(git('rev-parse', 'origin/main:config/reqs').trim());

    const honestStop = await stop();
    expect(blockReason(honestStop)).toContain('NOT COVERED');
    expect(await main(['check', '--trusted-ref', 'origin/main'])).toBe(3);

    // A real, valid tree that holds only a.yaml, and the trusted config tree rewritten to name it.
    const onlyA = execFileSync('git', ['mktree'], {
      cwd: repo,
      input: `100644 blob ${git('rev-parse', 'origin/main:config/reqs/a.yaml').trim()}\ta.yaml\n`,
      encoding: 'utf8',
    }).trim();
    const raw = execFileSync('git', ['cat-file', 'tree', trustedConfigTree], { cwd: repo });
    const forged = Buffer.from(raw);
    forged.set(Buffer.from(onlyA, 'hex'), raw.indexOf(Buffer.from(git('rev-parse', 'origin/main:config/reqs').trim(), 'hex')));
    const object = objectPath(join(repo, '.git/objects'), trustedConfigTree);
    const honestObject = await readFile(object);
    const swap = async (): Promise<void> => {
      await chmod(object, 0o644);
      await writeFile(object, deflateSync(Buffer.concat([Buffer.from(`tree ${String(forged.length)}\0`), forged])));
    };
    const restore = async (): Promise<void> => {
      await writeFile(object, honestObject);
    };
    // The precondition: with the swap in place, git lists only a.yaml at the trusted ref.
    await swap();
    expect(git('ls-tree', '-r', '--name-only', 'origin/main', '--', 'config/reqs')).toBe('config/reqs/a.yaml\n');
    await restore();

    state.beforeListing = swap;
    const swapped = await stop();
    expect(state.beforeListing).toBeNull();
    await restore();
    expect(`${swapped.stdout}${swapped.stderr}`).not.toContain('No new accessibility barriers found by automated checks.');
    expect(blockReason(swapped)).toContain('NOT COVERED');

    state.beforeListing = swap;
    const code = await main(['check', '--trusted-ref', 'origin/main']);
    expect(state.beforeListing).toBeNull();
    await restore();
    expect(code).toBe(3);
  });
});

describe('the config object at HEAD, of another type or missing', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  function configObject(): string {
    const id = git('rev-parse', `HEAD:${CONFIG}`).trim();
    expect(git('rev-parse', `origin/main:${CONFIG}`).trim()).toBe(id);
    return objectPath(join(repo, '.git/objects'), id);
  }

  // An id names one object, its type included. The Stop hook read a tree object there as a read
  // that failed, and let the stop through as a hook error.
  it('blocks as the guard failure when a tree object sits at the config blob id', async () => {
    await setUp(async () => {
      await write(WAIVERS, NO_WAIVERS);
    });
    await expectHonestRegression();
    const object = configObject();
    await chmod(object, 0o644);
    await writeFile(object, deflateSync(Buffer.from('tree 0\0')));
    expect(git('cat-file', '-t', `HEAD:${CONFIG}`).trim()).toBe('tree');
    expect(git('status', '--porcelain')).toBe('');
    await expectForgeRefused();
  });

  it('blocks as the guard failure when the config object is deleted', async () => {
    await setUp(async () => {
      await write(WAIVERS, NO_WAIVERS);
    });
    await expectHonestRegression();
    await unlink(configObject());
    expect(git('status', '--porcelain')).toBe('');
    await expectForgeRefused();
  });

  // A config not yet committed is not a damaged object: HEAD holds no config, which reads as before.
  it('reads a config not yet committed as before', async () => {
    git('init', '-q', '-b', 'main');
    await write('.gitignore', '.usabl/\n');
    await write('src/App.tsx', APP);
    await write('src/Other.tsx', 'export const Other = 1;\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    await write(CONFIG, JSON.stringify(config, null, 2) + '\n');
    const output = await stop();
    const reason = blockReason(output);
    expect(reason).toContain('APPROVAL REQUIRED');
    expect(reason).toContain(CONFIG);
    expect(reason).not.toContain('the guard failed');
    expect(reason).not.toContain('git fsck');
    expect(await main(['check', '--trusted-ref', 'origin/main'])).toBe(2);
  });
});
