/**
 * The Stop hook reads the bypass file and the receipt in .usabl. Neither is read through a symbolic
 * link. When the bypass file is itself a link, whether it leads out of the repository, dangles, leads
 * into a Git folder, or stays inside the repository, the bypass is not taken, nothing is removed, and
 * the stop runs its checks. When .usabl or the receipt is a link of any kind, there is no receipt and
 * the stop runs its checks.
 *
 * Real git in a temporary folder and the real hook. buildDeps is replaced so no browser starts.
 * The fake check runner counts its scans and reports one barrier on the home screen while
 * state.barrier is set, so a stop that runs its checks blocks.
 */
import { execFileSync } from 'node:child_process';
import { rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { loadReceipt, makeReceiptFs } from '../../src/surfaces/receipt-store.js';
import { makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { memoryPinStore } from '../support/memory-pin-store.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({ barrier: false, scans: 0 }));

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
            state.scans += 1;
            const scanned = await fake.checkRunner.scan(screen);
            return { ...scanned, drafts: (state.barrier ? [homeBarrier] : []) as typeof scanned.drafts };
          },
        },
      };
    },
  };
});

const { makeStopHookRunnerPorts, runStopHookFromStdin } = await import('../../src/surfaces/stop-hook-runner.js');

const config: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [{ id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] }],
  guardedPaths: [],
};

const BYPASS = '2026-12-21T00:00:00.000Z\n';

describe('the Stop hook with a file link at the bypass file or the receipt', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;

  function git(...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd: h.project,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  }

  async function stop(): Promise<{ said: string; scans: number }> {
    const said: string[] = [];
    state.scans = 0;
    const real = makeStopHookRunnerPorts({ startDir: h.project, env: {} });
    await runStopHookFromStdin('{}', {
      ...real,
      pins: memoryPinStore(),
      stdoutWrite: async (text: string) => {
        said.push(text);
      },
      stderrWrite: async (text: string) => {
        said.push(text);
      },
    });
    return { said: said.join(''), scans: state.scans };
  }

  // A stop that ran its checks, found the barrier, and blocked, with no bypass and no verdict.
  function expectChecked(result: { said: string; scans: number }): void {
    expect(result.scans).toBeGreaterThan(0);
    expect(result.said).not.toContain('BYPASS');
    expect(result.said).toContain('"decision":"block"');
    expect(result.said).not.toMatch(/No new accessibility barriers found by automated checks\./);
  }

  // A repository where git ignores .usabl and the screen's file has a change, so a stop checks it.
  beforeEach(async () => {
    state.barrier = false;
    h = await makeProjectLinks('usabl-file-links-hook-');
    git('init', '-q', '-b', 'main');
    await h.put(h.project, {
      // cache holds the files the inside links point to, so adding them does not change the tree.
      '.gitignore': '.usabl\ncache/\n',
      'usabl.config.json': `${JSON.stringify(config, null, 2)}\n`,
      'src/App.tsx': 'export const App = 1;\n',
    });
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    await h.put(h.project, { 'src/App.tsx': 'export const App = 2;\n' });
  });

  afterEach(async () => {
    await h.cleanup();
  });

  describe('the bypass file', () => {
    it('is not taken when it is a link to an existing file out of the repository', async () => {
      await h.put(h.outside, { 'bypass-once': BYPASS });
      await h.link('.usabl/bypass-once', join(h.outside, 'bypass-once'));
      const before = await h.tree(h.outside);
      state.barrier = true;

      const result = await stop();

      expect(await h.tree(h.outside)).toEqual(before);
      expectChecked(result);
      // The link is left where it is.
      expect((await h.tree(join(h.project, '.usabl')))['bypass-once']).toBe(`-> ${join(h.outside, 'bypass-once')}`);
    });

    it('is not taken when it is a link into the Git folder', async () => {
      await h.put(h.project, { '.git/info/bypass-once': BYPASS });
      await h.link('.usabl/bypass-once', join('..', '.git', 'info', 'bypass-once'));
      state.barrier = true;

      const result = await stop();

      expect((await h.tree(join(h.project, '.git', 'info')))['bypass-once']).toBe(BYPASS);
      expectChecked(result);
    });

    it('is not taken when it is a link that dangles', async () => {
      await h.link('.usabl/bypass-once', join(h.outside, 'gone'));
      state.barrier = true;

      const result = await stop();

      expect(await h.tree(h.outside)).toEqual({});
      expectChecked(result);
    });

    it('is not taken when it is a link that stays inside the repository, and the link and its file stay', async () => {
      await h.put(h.project, { 'cache/bypass-once': BYPASS });
      await h.link('.usabl/bypass-once', join('..', 'cache', 'bypass-once'));
      state.barrier = true;

      const result = await stop();

      expectChecked(result);
      expect(result.said).toContain('usabl ignored .usabl/bypass-once on this stop, because it is a symbolic link.');
      expect((await h.tree(join(h.project, '.usabl')))['bypass-once']).toBe(`-> ${join('..', 'cache', 'bypass-once')}`);
      expect((await h.tree(join(h.project, 'cache')))['bypass-once']).toBe(BYPASS);
    });
  });

  describe('the receipt', () => {
    // A verified stop saves a receipt, and the next stop of the same tree answers from it.
    async function savedReceipt(): Promise<string> {
      state.barrier = false;
      const first = await stop();
      expect(first.scans).toBeGreaterThan(0);
      const receipt = (await h.tree(join(h.project, '.usabl')))['receipt.json'];
      expect(receipt).toBeDefined();
      return receipt ?? '';
    }

    it('answers from a real receipt file without a scan, as before', async () => {
      await savedReceipt();
      const second = await stop();
      expect(second.scans).toBe(0);
    });

    // The stored receipt is moved to target and replaced by a link there. The barrier appears after
    // the receipt was saved, so the answer shows whether a stop used it.
    async function moveReceipt(root: string, target: string, link: string): Promise<void> {
      const receipt = await savedReceipt();
      await h.put(root, { [target]: receipt });
      await unlink(join(h.project, '.usabl', 'receipt.json'));
      await h.link('.usabl/receipt.json', link);
      state.barrier = true;
    }

    it('reads a receipt behind a link out of the repository as no receipt, and runs its checks', async () => {
      await moveReceipt(h.outside, 'receipt.json', join(h.outside, 'receipt.json'));
      const before = await h.tree(h.outside);

      const second = await stop();

      expect(await h.tree(h.outside)).toEqual(before);
      expectChecked(second);
    });

    it('reads a receipt behind a link into the Git folder as no receipt, and runs its checks', async () => {
      await moveReceipt(h.project, '.git/receipt.json', join('..', '.git', 'receipt.json'));

      expectChecked(await stop());
    });

    it('reads a receipt behind a link that stays inside the repository as no receipt, and runs its checks', async () => {
      await moveReceipt(h.project, 'cache/receipt.json', join('..', 'cache', 'receipt.json'));

      expectChecked(await stop());
      expect(await loadReceipt(makeReceiptFs(h.project))).toBeNull();
    });

    it('reads a receipt as no receipt when .usabl is a link to a folder inside the repository, and runs its checks', async () => {
      const receipt = await savedReceipt();
      await rm(join(h.project, '.usabl'), { recursive: true });
      await h.put(h.project, { 'cache/usabl/receipt.json': receipt });
      await h.link('.usabl', join('cache', 'usabl'));
      state.barrier = true;

      expectChecked(await stop());
      expect(await loadReceipt(makeReceiptFs(h.project))).toBeNull();
    });

    it('loads a real receipt file through the receipt store', async () => {
      await savedReceipt();
      expect(await loadReceipt(makeReceiptFs(h.project))).toMatchObject({ verdict: 'verified' });
    });
  });
});
