/**
 * `usabl check --trusted-ref <name>` reads policy at the commit the name gives when the check
 * starts. The name was read again at each read, so a process that moved the ref between the guard's
 * read and the waivers read made the run read a waiver the guard never compared, and an accessibility
 * barrier the trusted policy does not waive read as a pass.
 *
 * Real git in a temporary folder and the real CLI, with the fake browser: buildDeps is replaced so
 * no browser starts, and the check runner reports one barrier on the home screen.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, GitReader, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

// What the next waivers read does first, and the trusted reads the run made, by ref.
const state = vi.hoisted(() => ({
  beforeWaiversRead: null as null | (() => void),
  waiverReads: [] as string[],
}));

vi.mock('../../src/deps/build.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/build.js')>();
  return {
    ...original,
    buildDeps: async (_config: UsablConfig, options: { cwd?: string } = {}): Promise<Deps> => {
      const cwd = options.cwd ?? process.cwd();
      const fake = makeFakeDeps();
      const real = makeGitReader({ cwd });
      // A second process that moves the ref just before the run reads the waivers.
      const git: GitReader = {
        ...real,
        show: async (ref, path) => {
          if (path === '.usabl-waivers.json') {
            state.waiverReads.push(ref);
            const move = state.beforeWaiversRead;
            state.beforeWaiversRead = null;
            move?.();
          }
          return real.show(ref, path);
        },
      };
      return {
        ...fake,
        git,
        fs: makeFsGlob({ cwd }),
        checkRunner: {
          scan: async (screen) => {
            const scanned = await fake.checkRunner.scan(screen);
            return { ...scanned, drafts: (screen.id === 'home' ? [homeBarrier] : []) as typeof scanned.drafts };
          },
        },
      };
    },
  };
});

const { main } = await import('../../src/cli.js');

const config: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [{ id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] }],
  guardedPaths: [],
};

const homeBarrier = {
  rule: 'color-contrast',
  layer: 'axe',
  severity: 'serious',
  evidenceClass: 'deterministic',
  screenId: 'home',
  elementPath: 'button',
  elementName: 'Save',
  role: 'button',
  whatUserExperiences: 'Save is hard to read',
  why: 'contrast too low',
  fix: 'Increase contrast',
  evidence: { name: { value: 'Save', source: 'ax-tree', fromTree: true } },
  confidence: 'fail',
};

// Live at the fake clock (2026-01-01), so a run that reads it waives the barrier.
const homeWaiver = {
  rule: 'color-contrast',
  surface: 'home',
  scope: '*',
  reason: 'tracked',
  owner: 'team',
  approvedBy: 'owner',
  created: '2025-12-01T00:00:00.000Z',
  expires: '2026-06-01T00:00:00.000Z',
};

let repo = '';
let originalCwd = '';
let stdout: string[] = [];
let stderr: string[] = [];

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

async function write(path: string, text: string): Promise<void> {
  await mkdir(join(repo, path, '..'), { recursive: true });
  await writeFile(join(repo, path), text);
}

async function check(...args: string[]): Promise<{ code: number; out: string }> {
  stdout = [];
  stderr = [];
  const code = await main(['check', ...args]);
  return { code, out: stdout.join('') + stderr.join('') };
}

beforeEach(async () => {
  state.beforeWaiversRead = null;
  state.waiverReads = [];
  originalCwd = process.cwd();
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-trusted-ref-')));
  git('init', '-q', '-b', 'main');
  await write('.gitignore', '.usabl/\n');
  await write('usabl.config.json', JSON.stringify(config, null, 2) + '\n');
  await write('src/App.tsx', 'export const App = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  process.chdir(repo);
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  await rm(repo, { recursive: true, force: true });
});

// A commit on top of the trusted one that adds a live waiver for the home barrier. The working tree
// stays on the feature branch, which never holds it.
async function commitWithWaiver(): Promise<string> {
  git('switch', '-q', '-c', 'waived', 'main');
  await write('.usabl-waivers.json', JSON.stringify({ version: 1, waivers: [homeWaiver] }, null, 2) + '\n');
  git('add', '.usabl-waivers.json');
  git('commit', '-q', '-m', 'waive the barrier');
  const waived = git('rev-parse', 'HEAD');
  git('switch', '-q', 'feature');
  return waived;
}

describe('usabl check --trusted-ref reads one commit', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('fails on the barrier when nothing moves the ref', async () => {
    git('switch', '-q', '-c', 'feature');
    await commitWithWaiver();
    await write('src/App.tsx', 'export const App = 2;\n');
    const ran = await check('--trusted-ref', 'origin/main');
    expect(ran.code, ran.out).toBe(1);
    expect(ran.out).toContain('color-contrast');
  });

  it('still fails on the barrier when the ref moves to a commit with a waiver just before the waivers read', async () => {
    git('switch', '-q', '-c', 'feature');
    const trusted = git('rev-parse', 'main');
    const waived = await commitWithWaiver();
    await write('src/App.tsx', 'export const App = 2;\n');
    state.beforeWaiversRead = () => {
      git('update-ref', 'refs/remotes/origin/main', waived);
    };
    const ran = await check('--trusted-ref', 'origin/main');
    // The move happened during the run.
    expect(git('rev-parse', 'origin/main')).toBe(waived);
    expect(state.waiverReads.length).toBeGreaterThan(0);
    expect(ran.code, ran.out).toBe(1);
    expect(ran.out).toContain('color-contrast');
    // Every trusted read is at the commit the name gave at the start.
    expect(state.waiverReads.every((ref) => ref === trusted)).toBe(true);
    // The output names the ref as typed, never the id it was read at.
    expect(ran.out).not.toContain(trusted);
  });

  it('gives the same error as before for a ref that names no commit', async () => {
    git('switch', '-q', '-c', 'feature');
    await write('src/App.tsx', 'export const App = 2;\n');
    // The change listing reads the ref first and throws, and the command line prints the error.
    await expect(check('--trusted-ref', 'origin/nope')).rejects.toThrow(/^git cannot read origin\/nope\. /u);
  });
});
