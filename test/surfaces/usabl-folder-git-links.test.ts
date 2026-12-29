/**
 * The files usabl keeps in .usabl, and the evidence floor, where .usabl or the floor is a link into
 * the repository's own Git folder. Such a link stays inside the project folder, but the files there are
 * git's own and not usabl's. usabl bypass and usabl baseline refuse with exit 2, the Stop hook
 * neither takes nor removes a bypass file there, a receipt save says NOT saved, and usabl session
 * saves nothing. Every file in the Git folder stays byte for byte with its mode.
 *
 * Real git in a temporary folder. buildDeps is replaced so no browser starts, and the fake check
 * runner finds no barrier.
 */
import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { runSession } from '../../src/session/index.js';
import { testConfig } from '../helpers.js';
import { makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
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

const INTO_GIT = 'a symbolic link that leads into a Git folder (.git)';
const GIT_FILE = 'other text\n';

describe('.usabl and the floor behind a link into the Git folder', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;

  function git(...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd: h.project,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  }

  // Every file in .git/info and the Git config, with its mode and bytes, so any change shows.
  // git itself rewrites the index during a check, so the rest of .git is left out.
  async function gitFolder(): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    const info = join(h.project, '.git', 'info');
    const paths = [...(await readdir(info)).sort().map((name) => join(info, name)), join(h.project, '.git', 'config')];
    for (const path of paths) {
      const stats = await lstat(path);
      found[relative(h.project, path)] = `${(stats.mode & 0o7777).toString(8)} ${await readFile(path, 'utf8')}`;
    }
    return found;
  }

  // A repository where git ignores .usabl and .usabl is a link to a folder in the Git folder.
  // The link is made after the commit and ignored, so a check runs instead of refusing the link.
  beforeEach(async () => {
    h = await makeProjectLinks('usabl-folder-git-links-');
    git('init', '-q', '-b', 'main');
    await h.put(h.project, {
      '.gitignore': '.usabl\n',
      'usabl.config.json': `${JSON.stringify(config, null, 2)}\n`,
      'src/App.tsx': 'export const App = 1;\n',
    });
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    await h.put(h.project, { '.git/info/notes.txt': GIT_FILE });
    await chmod(join(h.project, '.git', 'info', 'notes.txt'), 0o755);
    await h.link('.usabl', join('.git', 'info'));
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it('usabl bypass refuses and writes nothing in the Git folder', async () => {
    const before = await gitFolder();
    const { code, out } = await h.run(h.project, ['bypass']);
    expect(await gitFolder()).toEqual(before);
    expect(code).toBe(2);
    expect(out).toContain(`.usabl/bypass-once sits below .usabl, which is ${INTO_GIT}`);
    expect(out).toContain('usabl bypass never writes into a Git folder through a project path');
    expect(out).not.toContain('BYPASS set');
  });

  it('the Stop hook neither takes nor removes a bypass file in the Git folder', async () => {
    await h.put(h.project, { '.git/info/bypass-once': '2026-12-21T00:00:00.000Z\n' });
    const before = await gitFolder();
    const said: string[] = [];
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
    expect(await gitFolder()).toEqual(before);
    expect(said.join('')).not.toContain('BYPASS consumed');
  });

  it('usabl check saves no receipt in the Git folder and says NOT saved', async () => {
    await h.put(h.project, { 'src/App.tsx': 'export const App = 2;\n' });
    const before = await gitFolder();
    const { out } = await h.run(h.project, ['check']);
    expect(await gitFolder()).toEqual(before);
    expect(out).toContain('NOT saved');
    expect(out).toContain('.usabl is a symbolic link');
  });

  it('usabl session saves nothing in the Git folder and opens no browser', async () => {
    const before = await gitFolder();
    const lines: string[] = [];
    const opened: string[] = [];
    const code = await runSession({
      cwd: h.project,
      configPath: 'usabl.config.json',
      loadConfig: async () => testConfig({ appBaseUrl: 'http://127.0.0.1:5173/' }),
      gitIgnoreState: async () => 'ignored',
      openBrowser: async (url) => {
        opened.push(url);
        throw new Error('no browser in this test');
      },
      waitForConfirmation: async () => 'confirmed',
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
    });
    expect(await gitFolder()).toEqual(before);
    expect(code).toBe(2);
    expect(opened).toEqual([]);
    expect(lines.join('\n')).toContain(`sits below .usabl, which is ${INTO_GIT}`);
    expect((await stat(join(h.project, '.git', 'info'))).isDirectory()).toBe(true);
  });

  it('usabl baseline refuses a floor that is a link to the Git config, before it scans', async () => {
    await h.link('.usabl-evidence.json', join('.git', 'config'));
    const before = await gitFolder();
    const { code, out } = await h.run(h.project, ['baseline']);
    expect(await gitFolder()).toEqual(before);
    expect(code).toBe(2);
    expect(out).toContain(`.usabl-evidence.json is ${INTO_GIT}`);
    expect(out).toContain('usabl baseline never writes into a Git folder through a project path');
  });

  it('usabl bypass refuses a .usabl link to a plain folder named git as a link, never as a Git folder', async () => {
    await mkdir(join(h.project, 'git'));
    await unlink(join(h.project, '.usabl'));
    await h.link('.usabl', 'git');
    const { code, out } = await h.run(h.project, ['bypass']);
    expect(code).toBe(2);
    expect(out).toContain('because .usabl is a symbolic link.');
    expect(out).not.toContain('Git folder');
    expect(await h.tree(join(h.project, 'git'))).toEqual({});
  });
});
