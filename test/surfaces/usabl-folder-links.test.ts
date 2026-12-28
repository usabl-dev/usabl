/**
 * The files usabl keeps in the .usabl folder of the project, where .usabl or a file in it is a
 * symbolic link. usabl bypass writes the bypass file, the Stop hook reads and removes it, and
 * usabl check and the Stop hook save the receipt there. None of them writes or removes a file
 * through a link that leads out of the project: usabl bypass refuses with exit 2, the Stop hook
 * does not take a bypass from outside the project, and a receipt save says NOT saved. A link
 * that stays inside is refused too: what it leads to can be a file usabl bypass did not write.
 *
 * Real git in a temporary folder and the real CLI and hook. buildDeps is replaced so no browser
 * starts, and the fake check runner finds no barrier.
 */
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { DANGLING, LEADS_OUT, NEXT_STEP, makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { memoryPinStore } from '../support/memory-pin-store.js';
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

const { makeStopHookRunnerPorts, runStopHookFromStdin } = await import('../../src/surfaces/stop-hook-runner.js');

const config: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [{ id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] }],
  guardedPaths: [],
};

const BYPASS_SET = 'NOT verified - BYPASS set for the next stop only.';
const BYPASS_CONSUMED = 'BYPASS consumed';
const STAYS_INSIDE = 'usabl bypass writes only inside the folder it runs in';

describe('the .usabl folder behind a symbolic link', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  }

  // A repository with the config and one screen. extra runs before the commit, so git tracks a link
  // it makes.
  async function repository(folder: string, extra: () => Promise<void> = async () => {}): Promise<void> {
    await mkdir(folder, { recursive: true });
    git(folder, 'init', '-q', '-b', 'main');
    await h.put(folder, {
      '.gitignore': '.usabl/\n',
      'usabl.config.json': `${JSON.stringify(config, null, 2)}\n`,
      'src/App.tsx': 'export const App = 1;\n',
    });
    await extra();
    git(folder, 'add', '-A');
    git(folder, 'commit', '-q', '-m', 'init');
  }

  // A .usabl link out of the project that git ignores and nobody committed, such as one a script
  // made, and a change to the screen's file, so a check runs and saves a receipt. A committed link
  // to a folder outside is refused by the check itself as not covered, before any receipt.
  async function ignoredLinkOut(): Promise<void> {
    await repository(h.project, () => h.put(h.project, { '.gitignore': '.usabl\n' }));
    await h.link('.usabl', h.outside);
    await h.put(h.project, { 'src/App.tsx': 'export const App = 2;\n' });
  }

  async function stop(folder: string): Promise<string> {
    const said: string[] = [];
    const real = makeStopHookRunnerPorts({ startDir: folder, env: {} });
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
    return said.join('');
  }

  beforeEach(async () => {
    h = await makeProjectLinks('usabl-folder-links-');
  });

  afterEach(async () => {
    await h.cleanup();
  });

  describe('usabl bypass', () => {
    it('refuses when .usabl is a link to a folder out of the project', async () => {
      await repository(h.project, () => h.link('.usabl', h.outside));

      const { code, out } = await h.run(h.project, ['bypass']);

      expect(await h.tree(h.outside)).toEqual({});
      expect(code).toBe(2);
      expect(out).toContain(`.usabl/bypass-once sits below .usabl, which is ${LEADS_OUT}`);
      expect(out).toContain(STAYS_INSIDE);
      expect(out).toContain(`Replace .usabl with a real folder inside this folder, ${NEXT_STEP}`);
      expect(out).not.toContain(BYPASS_SET);
    });

    it('refuses when .usabl is a link to a folder out of the project that does not exist', async () => {
      await repository(h.project, () => h.link('.usabl', join(h.outside, 'gone')));

      const { code, out } = await h.run(h.project, ['bypass']);

      expect(await h.tree(h.outside)).toEqual({});
      expect(code).toBe(2);
      expect(out).toContain(`.usabl/bypass-once sits below .usabl, which is ${DANGLING}`);
      expect(out).not.toContain(BYPASS_SET);
    });

    it('refuses when the bypass file is a link to an existing file out of the project', async () => {
      await h.put(h.outside, { 'notes.txt': 'keep these bytes\n' });
      await repository(h.project);
      await h.link('.usabl/bypass-once', join(h.outside, 'notes.txt'));

      const { code, out } = await h.run(h.project, ['bypass']);

      expect(await h.tree(h.outside)).toEqual({ 'notes.txt': 'keep these bytes\n' });
      expect(code).toBe(2);
      expect(out).toContain(`.usabl/bypass-once is ${LEADS_OUT}`);
      expect(out).toContain(`Replace .usabl/bypass-once with a real file inside this folder, ${NEXT_STEP}`);
    });

    it('refuses when the bypass file is a link to a path out of the project that does not exist', async () => {
      await repository(h.project);
      await h.link('.usabl/bypass-once', join(h.outside, 'created'));

      const { code, out } = await h.run(h.project, ['bypass']);

      expect(await h.tree(h.outside)).toEqual({});
      expect(code).toBe(2);
      expect(out).toContain(`.usabl/bypass-once is ${DANGLING}`);
    });

    it('refuses when .usabl is a link that stays inside the project, and the next stop takes no bypass there', async () => {
      await repository(h.project, async () => {
        await h.put(h.project, { 'cache/usabl/.keep': '' });
        await h.link('.usabl', join('cache', 'usabl'));
      });

      const { code, out } = await h.run(h.project, ['bypass']);

      expect(code).toBe(2);
      expect(out).toContain('usabl bypass set no bypass and wrote nothing, because .usabl is a symbolic link.');
      expect(out).toContain('Replace .usabl with a real folder, then run the command again.');
      expect(out).not.toContain(BYPASS_SET);
      expect(Object.keys(await h.tree(join(h.project, 'cache', 'usabl')))).toEqual(['.keep']);

      // A bypass file put there in another way is not taken and not removed.
      await h.put(h.project, { 'cache/usabl/bypass-once': '2026-12-21T00:00:00.000Z\n' });
      const said = await stop(h.project);
      expect(said).not.toContain(BYPASS_CONSUMED);
      expect(said).toContain('usabl ignored .usabl/bypass-once on this stop, because .usabl is a symbolic link.');
      expect(Object.keys(await h.tree(join(h.project, 'cache', 'usabl')))).toEqual(['.keep', 'bypass-once']);
    });

    it('in a tree with no links writes the bypass file, and the next stop takes it', async () => {
      await repository(h.project);
      const { code, out } = await h.run(h.project, ['bypass']);
      expect(code).toBe(0);
      expect(out).toBe(`${BYPASS_SET}\n`);
      expect(Object.keys(await h.tree(join(h.project, '.usabl')))).toEqual(['bypass-once']);
      expect(await stop(h.project)).toContain(BYPASS_CONSUMED);
      expect(await h.tree(join(h.project, '.usabl'))).toEqual({});
    });
  });

  describe('the Stop hook', () => {
    it('neither takes nor removes a bypass file behind a .usabl link out of the project', async () => {
      await h.put(h.outside, { 'bypass-once': '2026-12-21T00:00:00.000Z\n' });
      await repository(h.project, () => h.link('.usabl', h.outside));
      const before = await h.tree(h.outside);

      const said = await stop(h.project);

      expect(await h.tree(h.outside)).toEqual(before);
      expect(said).not.toContain(BYPASS_CONSUMED);
    });

    it('saves no receipt through a .usabl link out of the project, and says NOT saved', async () => {
      await ignoredLinkOut();

      const said = await stop(h.project);

      expect(await h.tree(h.outside)).toEqual({});
      expect(said).toContain('NOT saved');
      expect(said).toContain('.usabl is a symbolic link');
    });
  });

  describe('usabl check', () => {
    it('saves no receipt through a .usabl link out of the project, and says NOT saved', async () => {
      await ignoredLinkOut();

      const { out } = await h.run(h.project, ['check']);

      expect(await h.tree(h.outside)).toEqual({});
      expect(out).toContain('NOT saved');
      expect(out).toContain('.usabl is a symbolic link');
    });

    it('refuses to save the receipt through a .usabl link that stays inside the project too, as before', async () => {
      await repository(h.project, async () => {
        await h.put(h.project, { 'cache/usabl/.keep': '' });
        await h.link('.usabl', join('cache', 'usabl'));
      });
      await h.put(h.project, { 'src/App.tsx': 'export const App = 2;\n' });

      const { out } = await h.run(h.project, ['check']);

      // The receipt store refuses any link at .usabl, inside or out, as it did before.
      expect(out).toContain('NOT saved');
      expect(await h.tree(h.outside)).toEqual({});
    });
  });
});
