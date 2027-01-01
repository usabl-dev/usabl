/**
 * usabl check and usabl baseline print one line on standard error for each screen they finish.
 * Standard output, the JSON, the exit code and the receipt stay as they are without the lines, and
 * nothing prints them for a reader that is not a person at a terminal: the JSON output, the
 * advisory check an assistant runs, and the Stop hook.
 *
 * The real CLI and hook in a real git repository. buildDeps is replaced so no browser starts, and
 * state.silent takes the callback away from the run, which gives each command as it was without it.
 */
import { execFileSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({ silent: false, asked: [] as boolean[], barrier: true }));

const barrier = {
  rule: 'color-contrast', layer: 'axe', severity: 'serious', evidenceClass: 'deterministic', screenId: 'home',
  elementPath: 'button', elementName: 'Save', role: 'button', whatUserExperiences: 'Save is hard to read',
  why: 'contrast too low', fix: 'Increase contrast', confidence: 'fail',
  evidence: { name: { value: 'Save', source: 'ax-tree', fromTree: true } },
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
        // A fixed clock, so two runs of one tree can be compared byte for byte.
        clock: () => '2027-01-01T00:00:00.000Z',
        git: makeGitReader({ cwd }),
        fs: makeFsGlob({ cwd }),
        checkRunner: {
          scan: async (screen) => {
            const scanned = await fake.checkRunner.scan(screen);
            return { ...scanned, drafts: (state.barrier && screen.id === 'home' ? [barrier] : []) as typeof scanned.drafts };
          },
        },
      };
    },
  };
});

vi.mock('../../src/run.js', async (importOriginal) => {
  const engine = await importOriginal<typeof import('../../src/run.js')>();
  const asGiven = (opts: import('../../src/run.js').RunOptions = {}): import('../../src/run.js').RunOptions => {
    state.asked.push(opts.onScreen !== undefined);
    const { onScreen: _onScreen, ...rest } = opts;
    return state.silent ? rest : opts;
  };
  return {
    ...engine,
    run: (deps, config, opts) => engine.run(deps, config, asGiven(opts)),
    runWithFloorGaps: (deps, config, opts) => engine.runWithFloorGaps(deps, config, asGiven(opts)),
  } satisfies typeof engine;
});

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

const CHECK_LINES = [
  'usabl: screen 1 of 2, home: 1 accessibility barrier observed (includes any recorded or waived)',
  'usabl: screen 2 of 2, other: automated checks found no confirmed accessibility barriers',
];

describe('scan progress in the terminal', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;
  const originalTTY = process.stderr.isTTY;

  function git(...args: string[]): void {
    execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], { cwd: h.project, stdio: 'ignore' });
  }

  async function receipt(): Promise<string | undefined> {
    return (await h.tree(join(h.project, '.usabl')).catch(() => ({}) as Record<string, string>))['receipt.json'];
  }

  /** One command as it is, then the same command with no callback handed to the run. */
  async function bothWays(args: string[]) {
    state.silent = false;
    const shown = { ...(await h.run(h.project, args)), receipt: await receipt() };
    state.silent = true;
    const silent = { ...(await h.run(h.project, args)), receipt: await receipt() };
    state.silent = false;
    return { shown, silent };
  }

  beforeEach(async () => {
    process.stderr.isTTY = true;
    state.silent = false;
    state.asked.length = 0;
    state.barrier = true;
    h = await makeProjectLinks('usabl-scan-progress-');
    git('init', '-q', '-b', 'main');
    await h.put(h.project, {
      '.gitignore': '.usabl/\n',
      'usabl.config.json': `${JSON.stringify(config, null, 2)}\n`,
      'src/App.tsx': 'export const App = 1;\n',
      'src/Other.tsx': 'export const Other = 1;\n',
    });
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    await h.put(h.project, { 'src/App.tsx': 'export const App = 2;\n', 'src/Other.tsx': 'export const Other = 2;\n' });
  });

  afterEach(async () => {
    process.stderr.isTTY = originalTTY;
    await h.cleanup();
  });

  it('usabl check prints one plain line for each screen on standard error and changes nothing else', async () => {
    const { shown, silent } = await bothWays(['check']);
    expect(shown.stderr).toBe(`${CHECK_LINES.join('\n')}\n`);
    expect(silent.stderr).toBe('');
    expect(shown.code).toBe(1);
    expect({ ...shown, stderr: '', out: '' }).toEqual({ ...silent, stderr: '', out: '' });
  });

  it('saves the same receipt for a verified check', async () => {
    state.barrier = false;
    const { shown, silent } = await bothWays(['check']);
    expect(shown.code).toBe(0);
    expect(shown.receipt).toBeDefined();
    expect(shown.receipt).toBe(silent.receipt);
    expect(shown.stdout).toBe(silent.stdout);
  });

  it('usabl baseline prints the lines of both scans and says which scan each is from', async () => {
    const { shown, silent } = await bothWays(['baseline']);
    expect(shown.stderr.split('\n')).toEqual([
      'usabl: scan 1 of 2, screen 1 of 2, home: 1 accessibility barrier observed (includes any recorded or waived)',
      'usabl: scan 1 of 2, screen 2 of 2, other: automated checks found no confirmed accessibility barriers',
      'usabl: scan 2 of 2, screen 1 of 2, home: 1 accessibility barrier observed (includes any recorded or waived)',
      'usabl: scan 2 of 2, screen 2 of 2, other: automated checks found no confirmed accessibility barriers',
      '',
    ]);
    expect(silent.stderr).toBe('');
    expect(shown.code).toBe(0);
    expect(shown.stdout).toBe(silent.stdout);
  });

  it.each([[['check']], [['check', '--branch-scope']]])('keeps the verdict and receipt with redirected stderr for %j', async (args) => {
    state.barrier = false;
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    process.stderr.isTTY = false;
    const { shown, silent } = await bothWays(args);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain('No new accessibility barriers found by automated checks.');
    expect(shown.receipt).toBeDefined();
    expect(shown.stderr).toBe('');
    expect(shown).toEqual(silent);
    expect(state.asked).toEqual([false, false]);
  });

  it('writes the same floor with redirected stderr as with a terminal', async () => {
    const path = join(h.project, '.usabl-evidence.json');
    const terminal = await h.run(h.project, ['baseline']);
    const floor = await readFile(path, 'utf8');
    await rm(path);
    process.stderr.isTTY = false;
    const redirected = await h.run(h.project, ['baseline']);
    expect(redirected.code).toBe(0);
    expect(redirected.stdout).toBe(terminal.stdout);
    expect(await readFile(path, 'utf8')).toBe(floor);
    expect(redirected.stderr).toBe('');
    expect(state.asked).toEqual([true, true, false, false]);
  });

  it('prints nothing when the change reaches no screen', async () => {
    git('commit', '-q', '-am', 'nothing left to check');
    const { code, stderr } = await h.run(h.project, ['check']);
    expect(code).toBe(0);
    expect(stderr).toBe('');
  });

  it.each([[['check', '--json']], [['check', '--self-check']], [['check', '--self-check', '--json']]])(
    'asks for no progress and prints none: %j',
    async (args) => {
      const { shown, silent } = await bothWays(args);
      expect(state.asked).toEqual([false, false]);
      expect(shown).toEqual(silent);
      expect(shown.stderr).toBe('');
      if (!args.includes('--self-check')) expect(JSON.parse(shown.stdout)).toMatchObject({ verdict: 'regression' });
    },
  );

  it.each(['claude', 'cursor', 'codex'] as const)('the Stop hook asks for no progress and prints none: %s', async (host) => {
    const said: string[] = [];
    const say = async (text: string): Promise<void> => void said.push(text);
    const ports = {
      ...makeStopHookRunnerPorts({ startDir: h.project, env: {} }),
      pins: memoryPinStore(),
      stdoutWrite: say,
      stderrWrite: say,
    };
    vi.mocked(process.stderr.write).mockClear();

    await runStopHookFromStdin('{}', ports, { host });

    expect(state.asked).toEqual([false]);
    expect(said.join('')).toContain('accessibility barrier');
    expect(said.join('')).not.toMatch(/screen \d+ of \d+/);
    expect(vi.mocked(process.stderr.write)).not.toHaveBeenCalled();
  });

  it('finishes with the same exit code and report when standard error is closed', async () => {
    const before = await h.run(h.project, ['check']);
    const ended: unknown[] = [];
    let failedWrites = 0;
    vi.mocked(process.stderr.write).mockImplementation(() => {
      // What Node does when the reader of a pipe has gone: the write returns, then the stream fails.
      // With nothing listening the emit throws, which is what would end the process.
      process.nextTick(() => {
        failedWrites += 1;
        try {
          process.stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        } catch (error) {
          ended.push(error);
        }
      });
      return false;
    });
    const closed = await h.run(h.project, ['check']);
    expect(failedWrites).toBe(2);
    expect(ended).toEqual([]);
    expect(closed.code).toBe(before.code);
    expect(closed.stdout).toBe(before.stdout);
  });
});
