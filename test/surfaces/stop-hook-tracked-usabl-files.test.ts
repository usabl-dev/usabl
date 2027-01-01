/**
 * The files usabl keeps in .usabl are the person's own, and the Stop hook uses them only when they are.
 * usabl bypass is how a person lets one stop through, and it writes a real file git does not track, in a
 * real folder. So the Stop hook takes no bypass through a symbolic link, wherever the link leads, none git tracks, and
 * none git cannot answer about. A file or a link in .usabl that usabl cannot read is no bypass and no
 * receipt, and never ends the checks.
 *
 * A saved session usabl refuses to use is different. A check without it proves nothing about a screen
 * that needs a sign-in. So the stop loads no page, uses and saves no receipt, and blocks once.
 *
 * Real git in a temporary folder, the real hook and its real ports, and the real session read. The
 * check runner is a stand-in that finds one accessibility barrier on the home screen, so a stop
 * whose checks ran blocks, and a stop that was let through does not. One case runs the real
 * stop-hook command in a process of its own.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { chmod, link, lstat, mkdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Draft, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps, makeFakePage } from '../../src/deps/fakes.js';
import { makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { memoryPinStore } from '../support/memory-pin-store.js';
import { answerOf, bundle, makeWork, removeWork, stop as stopProcess } from '../support/real-stop-hook.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({
  scanned: [] as string[],
  barrier: true,
  // Whether the last run opened its browser signed in, or null when no run started.
  signedIn: null as boolean | null,
  // The environment the session read sees, with nothing from the machine the test runs on.
  env: {} as Record<string, string>,
}));

const barrier: Draft = {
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
    buildDeps: async (config: UsablConfig, options: Parameters<typeof original.buildDeps>[1] = {}): Promise<Deps> => {
      // The real session read, git, and files, with no browser, and no session or CI from the machine.
      const real = await original.buildDeps(config, {
        ...options,
        env: state.env,
        browserFor: (browser) => {
          state.signedIn = browser.storageState !== undefined;
          return { open: async () => makeFakePage({}), close: async () => {} };
        },
      });
      const fake = makeFakeDeps();
      return {
        ...real,
        scannerVersions: fake.scannerVersions,
        checkRunner: {
          scan: async (screen) => {
            state.scanned.push(screen.id);
            return { ...(await fake.checkRunner.scan(screen)), drafts: state.barrier ? [barrier] : [] };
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

const BYPASS = '.usabl/bypass-once';
const SESSION = '.usabl/session/storage-state.json';
const STAMP = '2026-12-22T00:00:00.000Z\n';
const TAKEN = 'NO PASS - BYPASS consumed for this stop only.';
const IGNORED = `Note: usabl ignored ${BYPASS} on this stop, because git tracks it`;
// The note for a bypass behind a link, with the part of the path that is the link.
const linked = (at: string): string => `Note: usabl ignored ${BYPASS} on this stop, because ${at === BYPASS ? 'it' : at} is a symbolic link.`;
const NOT_ANSWERED = `Note: usabl ignored ${BYPASS} on this stop, because git did not answer whether it tracks the file.`;
const NOT_READ = `Note: usabl could not read ${BYPASS}, so it took no bypass on this stop.`;
// How the answer of a stop opens when usabl refuses the saved session, and the reasons it gives.
const SESSION_REFUSED = `NO PASS - usabl did not use the saved session at ${SESSION}, so it loaded no page, checked nothing on this stop, and saved no run record.`;
const SESSION_TRACKED = `git already tracks ${SESSION}`;
const SESSION_NOT_IGNORED = `git does not ignore ${SESSION}`;
const SESSION_NOT_CONFIRMED = `usabl could not confirm that git ignores ${SESSION}`;
const SESSION_NOT_READ = `usabl cannot read the saved session at ${SESSION}`;
const SESSION_DEAD_LINK = `because a symbolic link that leads nowhere is at ${SESSION}.`;
// How it opens, and the reason, when a link is where the session's folder belongs.
const PLACE_REFUSED = 'NO PASS - something other than a real folder is where usabl keeps the saved session, so usabl loaded no page, checked nothing on this stop, and saved no run record.';
const linkedFolder = (at: string): string => `because a symbolic link is at ${at}.`;
const HOOK_ERROR = 'stop hook error';
// A value a session file would hold. Nothing may print it.
const COOKIE = 'usabl-fake-cookie-value';
const STORAGE_STATE = JSON.stringify({ cookies: [{ name: 'sid', value: COOKIE, expires: -1 }], origins: [] });

interface Stop {
  stdout: string;
  stderr: string;
  // The one JSON object on stdout, or null when stdout is empty.
  answer: Record<string, unknown> | null;
}

describe('files in .usabl that git tracks', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync(
      'git',
      ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', '-c', 'protocol.file.allow=always', ...args],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
  }

  // A repository with the config and one screen, and a change to the screen that is not committed, so
  // a stop has something to check. `commit` runs before the commit, and its files are added even when
  // git ignores them.
  async function repository(commit: () => Promise<string[] | void> = async () => {}, folder = h.project): Promise<void> {
    await mkdir(folder, { recursive: true });
    git(folder, 'init', '-q', '-b', 'main');
    await h.put(folder, {
      '.gitignore': '.usabl\n',
      'usabl.config.json': `${JSON.stringify(config, null, 2)}\n`,
      'src/App.tsx': 'export const App = 1;\n',
    });
    const forced = (await commit()) ?? [];
    git(folder, 'add', '-A');
    if (forced.length > 0) git(folder, 'add', '-f', '--', ...forced);
    git(folder, 'commit', '-q', '-m', 'init');
    await h.put(folder, { 'src/App.tsx': 'export const App = 2;\n' });
  }

  async function stop(options: { host?: 'claude' | 'codex' | 'cursor'; active?: boolean; folder?: string } = {}): Promise<Stop> {
    state.scanned = [];
    state.signedIn = null;
    let stdout = '';
    let stderr = '';
    const host = options.host ?? 'claude';
    const real = makeStopHookRunnerPorts({ startDir: options.folder ?? h.project, env: {}, host });
    const input = host === 'cursor' ? { loop_count: options.active === true ? 1 : 0 } : { stop_hook_active: options.active === true };
    await runStopHookFromStdin(
      JSON.stringify({ ...input, session_id: 'tracked-files' }),
      {
        ...real,
        pins: memoryPinStore(),
        stdoutWrite: async (text: string) => {
          stdout += text;
        },
        stderrWrite: async (text: string) => {
          stderr += text;
        },
      },
      { host },
    );
    return { stdout, stderr, answer: stdout.trim() === '' ? null : (JSON.parse(stdout) as Record<string, unknown>) };
  }

  // Nothing in .usabl let the stop through, and it blocked.
  function expectBlocked(result: Stop): void {
    expect(result.stdout + result.stderr).not.toContain('BYPASS consumed');
    expect(result.stdout + result.stderr).not.toContain(HOOK_ERROR);
    expect(result.answer?.['decision'], result.stdout).toBe('block');
  }

  // The checks ran, found the barrier, and the stop blocked on it.
  function expectChecked(result: Stop): void {
    expectBlocked(result);
    expect(state.scanned, result.stdout).toEqual(['home']);
    expect(String(result.answer?.['reason'])).toContain('The field has no name');
  }

  // A run that signs in with the variable reads no saved session. Without it, a file or a link at .usabl
  // or .usabl/session stops the run: test/surfaces/stop-hook-session-place.test.ts.
  async function signInWithVariable(): Promise<void> {
    await h.put(h.outside, { 'state.json': STORAGE_STATE });
    state.env = { USABL_STORAGE_STATE: join(h.outside, 'state.json') };
  }

  // A repository where .usabl is a submodule with these files, and a change to the screen.
  async function usablSubmodule(files: Record<string, string>): Promise<void> {
    const library = join(h.base, 'library');
    await h.put(library, files);
    git(library, 'init', '-q', '-b', 'main');
    git(library, 'add', '-A');
    git(library, 'commit', '-q', '-m', 'library');
    await repository(async () => {
      git(h.project, 'submodule', '--quiet', 'add', '-f', library, '.usabl');
    });
  }

  // A git first on PATH that fails when it is asked about a file in .usabl, and is the real git for
  // everything else.
  async function gitThatFailsFor(pattern: string): Promise<void> {
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const tools = join(h.base, 'tools');
    await mkdir(tools);
    await writeFile(
      join(tools, 'git'),
      `#!/bin/sh\ncase "$*" in *${pattern}*) echo 'fatal: stand-in failure' >&2; exit 128;; esac\nexec '${real}' "$@"\n`,
    );
    await chmod(join(tools, 'git'), 0o755);
    vi.stubEnv('PATH', [tools, process.env['PATH'] ?? ''].join(delimiter));
  }

  beforeEach(async () => {
    state.barrier = true;
    state.env = {};
    h = await makeProjectLinks('usabl-tracked-');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await h.cleanup();
  });

  describe('a bypass file git tracks', () => {
    it('is not taken when it is committed: the checks run, the stop blocks, and the file stays', async () => {
      await repository(async () => {
        await h.put(h.project, { [BYPASS]: STAMP });
        return [BYPASS];
      });

      const result = await stop();

      expectChecked(result);
      expect(await readFile(join(h.project, BYPASS), 'utf8')).toBe(STAMP);
      expect(result.stderr).toContain(IGNORED);
      expect(result.stderr).toContain('Next: remove it from git with git rm, and commit the removal.');
      // The next stop does the same.
      expectChecked(await stop());
    });

    it('is not taken when it is staged and not committed', async () => {
      await repository();
      await h.put(h.project, { [BYPASS]: STAMP });
      git(h.project, 'add', '-f', '--', BYPASS);

      const result = await stop();

      expectChecked(result);
      expect(result.stderr).toContain(IGNORED);
      expect(await readFile(join(h.project, BYPASS), 'utf8')).toBe(STAMP);
    });

    it('is not taken when .usabl is a submodule that holds a committed file', async () => {
      await usablSubmodule({ 'bypass-once': STAMP });

      const result = await stop();

      expectChecked(result);
      expect(result.stderr).toContain(IGNORED);
      expect(await readFile(join(h.project, BYPASS), 'utf8')).toBe(STAMP);
    });

    it('is not taken when the folder it is in holds committed files that read as a Git folder', async () => {
      await repository(async () => {
        await h.put(h.project, {
          [BYPASS]: STAMP,
          '.usabl/HEAD': 'ref: refs/heads/main\n',
          '.usabl/config': '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n',
          '.usabl/objects/.keep': '',
          '.usabl/refs/.keep': '',
        });
        return ['.usabl'];
      });

      const result = await stop();

      expectChecked(result);
      expect(result.stderr).toContain(IGNORED);
    });

    it('is not taken on a file system that ignores letter case when git tracks it under another case', async () => {
      await repository(async () => {
        await h.put(h.project, { '.USABL/bypass-once': STAMP });
        return ['.USABL/bypass-once'];
      });
      // A linked worktree has a .git file, so a hard link gives it a second name, as a file system
      // that ignores letter case answers for .GIT. The bypass file is on disk under the usual name.
      const tree = join(h.base, 'tree');
      git(h.project, 'worktree', 'add', '-q', '-b', 'side', tree);
      await link(join(tree, '.git'), join(tree, '.GIT'));
      await rm(join(tree, '.USABL'), { recursive: true });
      await h.put(tree, { [BYPASS]: STAMP, 'src/App.tsx': 'export const App = 2;\n' });

      const result = await stop({ folder: tree });

      expect(result.stdout + result.stderr).not.toContain('BYPASS consumed');
      expect(result.stdout + result.stderr).toContain(IGNORED);
      expect(result.answer?.['decision']).toBe('block');
      expect(await readFile(join(tree, BYPASS), 'utf8')).toBe(STAMP);
    });

    it.each([
      { name: 'a pattern', file: '.usabl/*' },
      { name: 'an option', file: '--error-unmatch' },
    ])('is judged by its own name, never by $name git could read', async ({ file }) => {
      await repository(async () => {
        await h.put(h.project, { [file]: STAMP });
        return [file];
      });
      await h.put(h.project, { [BYPASS]: STAMP });

      expect((await stop()).stderr).toContain(TAKEN);
    });
  });

  describe('a bypass file behind a symbolic link', () => {
    // The checks ran or the stop blocked as not covered. Either way nothing was taken or removed, and
    // the note names the link and the step.
    async function expectLeft(result: Stop, at: string, real: string): Promise<void> {
      expectBlocked(result);
      expect(result.stderr).toContain(linked(at));
      expect(result.stderr).toContain(at === BYPASS ? `Next: remove the link at ${BYPASS}.` : `Next: replace ${at} with a real folder.`);
      expect((await lstat(join(h.project, at))).isSymbolicLink()).toBe(true);
      expect(await readFile(real, 'utf8')).toBe(STAMP);
    }

    it('is not taken when .usabl is a committed link to a folder that holds a committed file', async () => {
      await signInWithVariable();
      await repository(async () => {
        await h.put(h.project, { 'cache/usabl/bypass-once': STAMP });
        await h.link('.usabl', join('cache', 'usabl'));
        return ['.usabl'];
      });

      const result = await stop();

      expectChecked(result);
      await expectLeft(result, '.usabl', join(h.project, 'cache/usabl/bypass-once'));
    });

    it('is not taken when .usabl is a committed link to a folder in the project git does not track', async () => {
      await signInWithVariable();
      await repository(async () => {
        await h.put(h.project, { '.gitignore': '.usabl\nnode_modules/\n' });
        await h.link('.usabl', join('node_modules', 'some-package'));
        return ['.usabl'];
      });
      await h.put(h.project, { 'node_modules/some-package/bypass-once': STAMP });

      await expectLeft(await stop(), '.usabl', join(h.project, 'node_modules/some-package/bypass-once'));
    });

    it('is not taken when .usabl is a link nobody committed, and the checks run', async () => {
      await signInWithVariable();
      await repository(async () => h.put(h.project, { '.gitignore': '.usabl\ncache/\n' }));
      await h.link('.usabl', 'cache');
      await h.put(h.project, { 'cache/bypass-once': STAMP });

      const result = await stop();

      expectChecked(result);
      await expectLeft(result, '.usabl', join(h.project, 'cache/bypass-once'));
    });

    it.each([
      { name: 'inside the project, committed', committed: true, target: () => '../notes.txt', real: () => join(h.project, 'notes.txt') },
      { name: 'inside the project, not committed', committed: false, target: () => '../notes.txt', real: () => join(h.project, 'notes.txt') },
      { name: 'outside the project, committed', committed: true, target: () => join(h.outside, 'notes.txt'), real: () => join(h.outside, 'notes.txt') },
      { name: 'outside the project, not committed', committed: false, target: () => join(h.outside, 'notes.txt'), real: () => join(h.outside, 'notes.txt') },
    ])('is not taken when it is itself a link to a file $name', async ({ committed, target, real }) => {
      await h.put(h.outside, { 'notes.txt': STAMP });
      await repository(async () => {
        await h.put(h.project, { 'notes.txt': STAMP });
        if (!committed) return [];
        await h.link(BYPASS, target());
        return [BYPASS];
      });
      if (!committed) await h.link(BYPASS, target());

      const result = await stop();

      expectChecked(result);
      await expectLeft(result, BYPASS, real());
      expect(await readlink(join(h.project, BYPASS))).toBe(target());
    });

    it.each([
      { name: 'into the Git folder', target: () => join('.git', 'marker'), folder: () => join(h.project, '.git', 'marker') },
      { name: 'out of the project', target: () => join(h.outside, 'state'), folder: () => join(h.outside, 'state') },
    ])('is not taken when .usabl is a committed link that leads $name', async ({ target, folder }) => {
      await signInWithVariable();
      await repository(async () => {
        await h.link('.usabl', target());
        return ['.usabl'];
      });
      await h.put(folder(), { 'bypass-once': STAMP });

      await expectLeft(await stop(), '.usabl', join(folder(), 'bypass-once'));
    });

    it.skipIf(process.platform === 'win32')('is never opened, so a pipe there is not a file usabl refused to read', async () => {
      await signInWithVariable();
      await repository(async () => h.put(h.project, { '.gitignore': '.usabl\ncache/\n' }));
      await h.put(h.project, { 'cache/.keep': '' });
      await h.link('.usabl', 'cache');
      execFileSync('mkfifo', [join(h.project, 'cache', 'bypass-once')]);

      const result = await stop();

      expectChecked(result);
      expect(result.stderr).toContain(linked('.usabl'));
      expect(result.stdout + result.stderr).not.toContain('not regular files');
    });

    it('says nothing when .usabl is a link and no bypass file is there', async () => {
      await signInWithVariable();
      await repository(async () => h.put(h.project, { '.gitignore': '.usabl\ncache/\n' }));
      await h.put(h.project, { 'cache/.keep': '' });
      await h.link('.usabl', 'cache');

      const result = await stop();

      expectChecked(result);
      expect(result.stderr).not.toContain(BYPASS);
    });

    it('is named on a verified stop too, after the verdict line', async () => {
      await signInWithVariable();
      state.barrier = false;
      await repository(async () => h.put(h.project, { '.gitignore': '.usabl\ncache/\n' }));
      await h.link('.usabl', 'cache');
      await h.put(h.project, { 'cache/bypass-once': STAMP });

      const shown = String((await stop()).answer?.['systemMessage']);

      expect(state.scanned).toEqual(['home']);
      expect(shown).toMatch(/^No new accessibility barriers found by automated checks\./);
      expect(shown).toContain(linked('.usabl'));
    });
  });

  describe('the message about a bypass file git tracks', () => {
    async function committed(): Promise<void> {
      await repository(async () => {
        await h.put(h.project, { [BYPASS]: STAMP });
        return [BYPASS];
      });
    }

    it.each(['claude', 'codex'] as const)('reaches the person on a %s stop that verified, and the verdict line stays first', async (host) => {
      state.barrier = false;
      await committed();

      const result = await stop({ host });

      expect(state.scanned).toEqual(['home']);
      const shown = String(result.answer?.['systemMessage']);
      expect(shown.startsWith('No new accessibility barriers found by automated checks.')).toBe(true);
      expect(shown).toContain(IGNORED);
      expect(shown.indexOf(IGNORED)).toBeGreaterThan(shown.indexOf('VERIFIED'));
      expect(result.answer).not.toHaveProperty('decision');
    });

    it('goes to stderr on a Cursor stop, which still answers with one empty object', async () => {
      state.barrier = false;
      await committed();

      const result = await stop({ host: 'cursor' });

      expect(state.scanned).toEqual(['home']);
      expect(result.stdout).toBe('{}\n');
      expect(result.stderr).toContain(IGNORED);
    });

    it('blocks a Cursor stop with a barrier, and says it on stderr', async () => {
      await committed();

      const result = await stop({ host: 'cursor' });

      expect(String(result.answer?.['followup_message'])).toContain('The field has no name');
      expect(result.stderr).toContain(IGNORED);
    });

    it('does not block a stop with nothing to check, and says so to the person', async () => {
      await committed();
      await h.put(h.project, { 'src/App.tsx': 'export const App = 1;\n' });

      const result = await stop();

      expect(state.scanned).toEqual([]);
      const shown = String(result.answer?.['systemMessage']);
      expect(shown).toContain('NO VERDICT: IDLE');
      expect(shown).toContain(IGNORED);
    });

    it('is shown when a continuation is let through', async () => {
      await committed();

      const result = await stop({ active: true });

      expect(state.scanned).toEqual(['home']);
      const shown = String(result.answer?.['systemMessage']);
      expect(shown).toContain('NO PASS');
      expect(shown).toContain(IGNORED);
    });
  });

  describe('a bypass file git does not track', () => {
    // Exactly what a stop that takes a bypass writes.
    async function expectTaken(folder = h.project): Promise<void> {
      const result = await stop({ folder });
      expect(result.stdout).toBe(`${JSON.stringify({ systemMessage: TAKEN })}\n`);
      expect(result.stderr).toBe(`${TAKEN}\n`);
      expect(state.scanned).toEqual([]);
      await expect(lstat(join(folder, BYPASS))).rejects.toMatchObject({ code: 'ENOENT' });
    }

    it('is taken and removed, and the next stop checks', async () => {
      await repository();
      expect((await h.run(h.project, ['bypass'])).code).toBe(0);

      await expectTaken();
      expectChecked(await stop());
    });

    it('is taken when git does not ignore it', async () => {
      await repository(async () => h.put(h.project, { '.gitignore': 'dist\n' }));
      await h.put(h.project, { [BYPASS]: STAMP });

      await expectTaken();
    });

    it('is taken after the person removed it from git', async () => {
      await repository(async () => {
        await h.put(h.project, { [BYPASS]: STAMP });
        return [BYPASS];
      });
      git(h.project, 'rm', '-q', '--', BYPASS);
      expect((await h.run(h.project, ['bypass'])).code).toBe(0);

      await expectTaken();
    });

    it('is taken next to a tracked file whose name differs in letter case, where case is kept', async () => {
      await repository(async () => {
        await h.put(h.project, { '.USABL/bypass-once': STAMP });
        return ['.USABL/bypass-once'];
      });
      await h.put(h.project, { [BYPASS]: STAMP });

      await expectTaken();
    });

    it('is taken when .usabl is a submodule', async () => {
      await usablSubmodule({ 'README.md': 'state\n' });
      await h.put(h.project, { [BYPASS]: STAMP });

      await expectTaken();
    });

    it('is taken in a linked worktree and in a folder outside any repository, as before', async () => {
      await repository();
      const tree = join(h.base, 'tree');
      git(h.project, 'worktree', 'add', '-q', '-b', 'side', tree);
      await h.put(tree, { [BYPASS]: STAMP });
      await expectTaken(tree);

      const plain = join(h.base, 'plain');
      await h.put(plain, { [BYPASS]: STAMP });
      await expectTaken(plain);
    });
  });

  it('takes no bypass when git cannot answer, keeps the file, and runs the checks', async () => {
    await repository();
    await h.put(h.project, { [BYPASS]: STAMP });
    await gitThatFailsFor('bypass-once');

    const result = await stop();

    expectChecked(result);
    expect(result.stderr).toContain(NOT_ANSWERED);
    expect(await readFile(join(h.project, BYPASS), 'utf8')).toBe(STAMP);
  });

  describe('something else at a path in .usabl', () => {
    it.each(['committed', 'not committed'])('.usabl as a regular file, %s, is no bypass and no receipt, and never ends the checks', async (how) => {
      await signInWithVariable();
      if (how === 'committed') {
        await repository(async () => {
          await h.put(h.project, { '.usabl': 'text\n' });
          return ['.usabl'];
        });
      } else {
        await repository();
        await h.put(h.project, { '.usabl': 'text\n' });
      }

      const result = await stop();
      expectChecked(result);
      // There is no bypass file, so nothing is said about one.
      expect(result.stderr).not.toContain('could not read');
      expect(result.stderr).not.toContain(BYPASS);

      state.barrier = false;
      const verified = await stop();
      expect(state.scanned).toEqual(['home']);
      expect(String(verified.answer?.['systemMessage'])).toMatch(/^No new accessibility barriers found by automated checks\./);
      expect(verified.stderr).toContain('NOT saved');
      expect(verified.stderr).not.toContain('could not read');
    });

    it.each([
      { name: 'a folder at the bypass file', files: { [`${BYPASS}/inner`]: 'x\n' } },
      { name: 'a folder at the receipt', files: { '.usabl/receipt.json/inner': 'x\n' } },
      { name: 'a regular file at the session folder', files: { '.usabl/session': 'x\n' } },
    ])('$name does not end the checks', async ({ files }) => {
      await signInWithVariable();
      await repository(async () => {
        await h.put(h.project, files);
        return Object.keys(files);
      });

      const result = await stop();
      expectChecked(result);
      expect(result.stderr).not.toContain('could not read');
    });

    // git tracks each of these links, and usabl cannot hash what it leads to, so the stop blocks as not
    // covered. The target of each link is from the folder the link is in.
    const FAR = 'x'.repeat(300);
    it.each([
      { name: 'the bypass file is a link to itself', path: BYPASS, target: 'bypass-once' },
      { name: 'the bypass file is a link with a name too long to open', path: BYPASS, target: FAR },
      { name: '.usabl is a link to itself', path: '.usabl', target: '.usabl' },
      { name: '.usabl is a link with a name too long to open', path: '.usabl', target: FAR },
      { name: 'the session file is a link to itself', path: SESSION, target: 'storage-state.json' },
      { name: 'the session file is a link with a name too long to open', path: SESSION, target: FAR },
      { name: 'the receipt is a link to itself', path: '.usabl/receipt.json', target: 'receipt.json' },
      { name: 'the receipt is a link with a name too long to open', path: '.usabl/receipt.json', target: FAR },
    ])('a committed link does not let the stop through when $name', async ({ path, target }) => {
      await repository(async () => {
        await h.link(path, target);
        return [path];
      });

      expectBlocked(await stop());
    });

    it.skipIf(typeof process.getuid !== 'function' || process.getuid() === 0).each(['.usabl', BYPASS, SESSION, '.usabl/receipt.json'])(
      'a committed link at %s to a place usabl may not open does not let the stop through',
      async (path) => {
        const closed = join(h.outside, 'closed');
        await h.put(closed, { 'inner/bypass-once': STAMP });
        await chmod(closed, 0o000);
        try {
          await repository(async () => {
            await h.link(path, join(closed, 'inner'));
            return [path];
          });

          expectBlocked(await stop());
        } finally {
          await chmod(closed, 0o700);
        }
      },
    );

    it.skipIf(typeof process.getuid !== 'function' || process.getuid() === 0)('says so when it cannot read a bypass file', async () => {
      await repository();
      await h.put(h.project, { [BYPASS]: STAMP });
      await chmod(join(h.project, BYPASS), 0o000);

      const result = await stop();

      expectChecked(result);
      expect(result.stderr).toContain(NOT_READ);
      expect((await lstat(join(h.project, BYPASS))).isFile()).toBe(true);
    });
  });

  describe('a saved session usabl refuses to use', () => {
    // A session in another folder, which a link can lead to.
    const REAL = 'cache/usabl/session/storage-state.json';
    const NOT_ROOT = typeof process.getuid === 'function' && process.getuid() !== 0;

    async function committedSession(): Promise<void> {
      await repository(async () => {
        await h.put(h.project, { [SESSION]: STORAGE_STATE });
        return [SESSION];
      });
    }

    async function ignoredSession(): Promise<void> {
      await repository(async () => h.put(h.project, { '.gitignore': '.usabl\ncache/\n' }));
      await h.put(h.project, { [SESSION]: STORAGE_STATE });
      await chmod(join(h.project, SESSION), 0o600);
    }

    const cases: { name: string; why: string; notRoot?: boolean; make: () => Promise<void> }[] = [
      { name: 'git tracks it, committed', why: SESSION_TRACKED, make: committedSession },
      {
        name: 'git tracks it, staged and not committed',
        why: SESSION_TRACKED,
        make: async () => {
          await ignoredSession();
          git(h.project, 'add', '-f', '--', SESSION);
        },
      },
      {
        name: 'it is a committed link to a session',
        why: SESSION_TRACKED,
        make: async () => {
          await repository(async () => {
            await h.put(h.project, { '.gitignore': '.usabl\ncache/\n' });
            await h.link(SESSION, join('..', '..', REAL));
            return [SESSION];
          });
          await h.put(h.project, { [REAL]: STORAGE_STATE });
        },
      },
      {
        name: 'it is a committed link that leads nowhere',
        why: SESSION_DEAD_LINK,
        make: async () => {
          await repository(async () => {
            await h.link(SESSION, 'gone.json');
            return [SESSION];
          });
        },
      },
      {
        name: 'the repository has no line that ignores it',
        why: SESSION_NOT_IGNORED,
        make: async () => {
          await repository(async () => h.put(h.project, { '.gitignore': 'dist\n' }));
          await h.put(h.project, { [SESSION]: STORAGE_STATE });
        },
      },
      {
        name: 'a committed .gitignore in .usabl stops git from ignoring it',
        why: SESSION_NOT_IGNORED,
        make: async () => {
          await repository(async () => {
            await h.put(h.project, { '.gitignore': '.usabl/*\n', '.usabl/.gitignore': '!session/\n!session/**\n' });
            return ['.usabl/.gitignore'];
          });
          await h.put(h.project, { [SESSION]: STORAGE_STATE });
        },
      },
      {
        name: '.usabl is a committed link to a folder with a session git does not track',
        why: linkedFolder('.usabl'),
        make: async () => {
          await repository(async () => {
            await h.put(h.project, { '.gitignore': '.usabl\ncache/\n' });
            await h.link('.usabl', join('cache', 'usabl'));
            return ['.usabl'];
          });
          await h.put(h.project, { [REAL]: STORAGE_STATE });
        },
      },
      {
        name: '.usabl is a committed link to a folder with a session git tracks',
        why: linkedFolder('.usabl'),
        make: async () => {
          await repository(async () => {
            await h.put(h.project, { [REAL]: STORAGE_STATE });
            await h.link('.usabl', join('cache', 'usabl'));
            return ['.usabl'];
          });
        },
      },
      {
        name: '.usabl/session is a link nobody committed',
        why: linkedFolder('.usabl/session'),
        make: async () => {
          await repository(async () => h.put(h.project, { '.gitignore': '.usabl\ncache/\n' }));
          await h.put(h.project, { [REAL]: STORAGE_STATE });
          await h.link('.usabl/session', join('..', 'cache', 'usabl', 'session'));
        },
      },
      {
        name: '.usabl is a submodule that holds a session',
        why: SESSION_NOT_CONFIRMED,
        make: async () => usablSubmodule({ 'session/storage-state.json': STORAGE_STATE }),
      },
      {
        name: '.usabl is a submodule entry nobody cloned, and the session is the person\'s',
        why: SESSION_NOT_CONFIRMED,
        make: async () => {
          await repository();
          git(h.project, 'update-index', '--add', '--cacheinfo', `160000,${git(h.project, 'rev-parse', 'HEAD').trim()},.usabl`);
          git(h.project, 'commit', '-q', '-m', 'entry');
          await h.put(h.project, { [SESSION]: STORAGE_STATE });
        },
      },
      {
        name: 'git fails when it is asked about it',
        why: SESSION_NOT_CONFIRMED,
        make: async () => {
          await ignoredSession();
          await gitThatFailsFor('storage-state');
        },
      },
      {
        name: 'its mode lets nobody read it',
        why: SESSION_NOT_READ,
        notRoot: true,
        make: async () => {
          await ignoredSession();
          await chmod(join(h.project, SESSION), 0o000);
        },
      },
      {
        name: 'a committed folder is at its path',
        why: SESSION_NOT_READ,
        make: async () => {
          await repository(async () => {
            await h.put(h.project, { [`${SESSION}/inner`]: 'x\n' });
            return [`${SESSION}/inner`];
          });
        },
      },
      {
        name: 'it is a link nobody committed that leads to itself',
        why: SESSION_DEAD_LINK,
        make: async () => {
          await repository();
          await h.link(SESSION, 'storage-state.json');
        },
      },
      {
        name: 'it is a link nobody committed that leads nowhere',
        why: SESSION_DEAD_LINK,
        make: async () => {
          await repository();
          await h.link(SESSION, 'gone.json');
        },
      },
      {
        name: '.usabl is a link nobody committed that leads to itself',
        why: linkedFolder('.usabl'),
        make: async () => {
          await repository();
          await h.link('.usabl', '.usabl');
        },
      },
      {
        name: 'the CI variable is set',
        why: 'because this run is in CI',
        make: async () => {
          await ignoredSession();
          state.env = { CI: 'true' };
        },
      },
    ];

    // No page was loaded, no browser was made, no receipt was used or saved, and nothing says verified.
    function expectNothingChecked(result: Stop): void {
      const all = result.stdout + result.stderr;
      expect(state.scanned, all).toEqual([]);
      expect(state.signedIn, all).toBeNull();
      expect(all).not.toMatch(/\bverified\b|No new accessibility barriers found by automated checks\./iu);
      expect(all).not.toContain('stored run record');
      expect(all).not.toContain(HOOK_ERROR);
      expect(all).not.toContain(COOKIE);
    }

    function expectRefused(reason: string, why: string): void {
      const opens = why === linkedFolder('.usabl') || why === linkedFolder('.usabl/session') ? PLACE_REFUSED : SESSION_REFUSED;
      expect(reason.startsWith(opens), reason).toBe(true);
      expect(reason).toContain(why);
      expect(reason).toContain('Next: tell the user');
      expect(reason).toContain('This clears when');
      // usabl bypass writes in .usabl, so it is offered only where that is a real folder.
      const folder = lstatSync(join(h.project, '.usabl'), { throwIfNoEntry: false });
      const lever = expect(reason);
      if (folder === undefined || folder.isDirectory()) lever.toContain('a person can run usabl bypass.');
      else lever.not.toContain('usabl bypass');
      // Every word is usabl's own, so there is no value to frame.
      expect(reason).not.toContain('UNTRUSTED TEXT');
    }

    // The check finds no barrier here, so a stop that goes on has another answer, and the case fails.
    it.each(cases.filter((entry) => entry.notRoot !== true || NOT_ROOT))('blocks once and checks nothing when $name', async ({ why, make }) => {
      state.barrier = false;
      await make();

      const blocked = await stop();

      expectNothingChecked(blocked);
      expect(blocked.answer?.['decision'], blocked.stdout + blocked.stderr).toBe('block');
      expectRefused(String(blocked.answer?.['reason']), why);
      expect(existsSync(join(h.project, '.usabl/receipt.json'))).toBe(false);

      const continued = await stop({ active: true });

      expectNothingChecked(continued);
      expect(continued.answer).not.toHaveProperty('decision');
      const shown = String(continued.answer?.['systemMessage']);
      expectRefused(shown, why);
      expect(shown).toContain('usabl let this stop through without blocking again (continuation already active).');
      expect(existsSync(join(h.project, '.usabl/receipt.json'))).toBe(false);
    });

    it('blocks when git tracks it under another letter case, on a file system that ignores case', async () => {
      state.barrier = false;
      await repository(async () => {
        await h.put(h.project, { '.USABL/session/storage-state.json': STORAGE_STATE });
        return ['.USABL/session/storage-state.json'];
      });
      // The same stand-in for such a file system as for the bypass file above.
      const tree = join(h.base, 'tree');
      git(h.project, 'worktree', 'add', '-q', '-b', 'side', tree);
      await link(join(tree, '.git'), join(tree, '.GIT'));
      await rm(join(tree, '.USABL'), { recursive: true });
      await h.put(tree, { [SESSION]: STORAGE_STATE, 'src/App.tsx': 'export const App = 2;\n' });

      const result = await stop({ folder: tree });

      expectNothingChecked(result);
      expectRefused(String(result.answer?.['reason']), SESSION_TRACKED);
    });

    it('names the step for a submodule, where git gives no answer', async () => {
      await usablSubmodule({ 'session/storage-state.json': STORAGE_STATE });

      expect(String((await stop()).answer?.['reason'])).toContain(
        'git also gives no answer about a file in a submodule. If .usabl or .usabl/session is one, replace it with a real folder.',
      );
    });

    it.each([
      ...(NOT_ROOT ? [{ name: 'a session usabl cannot read', why: SESSION_NOT_READ, make: async () => chmod(join(h.project, SESSION), 0o000) }] : []),
      {
        name: 'a session behind a link',
        why: linkedFolder('.usabl/session'),
        make: async () => {
          await rm(join(h.project, '.usabl/session'), { recursive: true });
          await h.link('.usabl/session', join('..', 'cache', 'usabl', 'session'));
        },
      },
    ])('uses no stored run record that matches the tree next to $name', async ({ why, make }) => {
      state.barrier = false;
      await ignoredSession();
      await h.put(h.project, { [REAL]: STORAGE_STATE });
      expect((await stop()).stderr).toMatch(/^No new accessibility barriers found by automated checks\./);
      // Nothing git sees changes below, so this receipt answers the next stop when the session is fine.
      const stored = await stop();
      expect(state.scanned).toEqual([]);
      expect(stored.stderr).toContain('stored run record');
      const receipt = await readFile(join(h.project, '.usabl/receipt.json'), 'utf8');
      await make();

      for (const active of [false, true]) {
        const result = await stop({ active });
        expectNothingChecked(result);
        expectRefused(String(result.answer?.[active ? 'systemMessage' : 'reason']), why);
      }
      expect(await readFile(join(h.project, '.usabl/receipt.json'), 'utf8')).toBe(receipt);
    });

    it('answers a Codex stop as it answers Claude Code', async () => {
      state.barrier = false;
      await committedSession();

      const blocked = await stop({ host: 'codex' });
      expectNothingChecked(blocked);
      expect(blocked.answer?.['decision']).toBe('block');
      expectRefused(String(blocked.answer?.['reason']), SESSION_TRACKED);

      const continued = await stop({ host: 'codex', active: true });
      expectNothingChecked(continued);
      expect(Object.keys(continued.answer ?? {})).toEqual(['systemMessage']);
      expectRefused(String(continued.answer?.['systemMessage']), SESSION_TRACKED);
    });

    it('answers a Cursor stop with a follow-up message, and lets the next one through', async () => {
      state.barrier = false;
      await committedSession();

      const blocked = await stop({ host: 'cursor' });
      expectNothingChecked(blocked);
      expect(Object.keys(blocked.answer ?? {})).toEqual(['followup_message']);
      expectRefused(String(blocked.answer?.['followup_message']), SESSION_TRACKED);

      const continued = await stop({ host: 'cursor', active: true });
      expectNothingChecked(continued);
      expect(continued.stdout).toBe('{}\n');
      expectRefused(continued.stderr, SESSION_TRACKED);
    });

    it('lets one stop through on a bypass, and blocks the next', async () => {
      await committedSession();
      expect((await h.run(h.project, ['bypass'])).code).toBe(0);

      expect((await stop()).answer).toEqual({ systemMessage: TAKEN });
      expectRefused(String((await stop()).answer?.['reason']), SESSION_TRACKED);
    });
  });

  describe('a saved session of the person', () => {
    it.each([
      { name: 'a file git ignores', linkTo: null },
      { name: 'a link git ignores, to a file outside the project', linkTo: () => join(h.outside, 'state.json') },
      { name: 'a link git ignores, to a file inside the project', linkTo: () => join('..', '..', 'cache', 'state.json') },
    ])('is used when it is $name, with nothing said', async ({ linkTo }) => {
      state.barrier = false;
      await repository(async () => h.put(h.project, { '.gitignore': '.usabl\ncache/\n' }));
      await h.put(h.outside, { 'state.json': STORAGE_STATE });
      await h.put(h.project, { 'cache/state.json': STORAGE_STATE });
      if (linkTo === null) await h.put(h.project, { [SESSION]: STORAGE_STATE });
      else await h.link(SESSION, linkTo());
      await chmod(join(h.project, SESSION), 0o600);

      const result = await stop();

      expect(state.scanned).toEqual(['home']);
      expect(state.signedIn).toBe(true);
      expect(result.stderr).toMatch(/^No new accessibility barriers found by automated checks\./);
      expect(result.stderr).not.toContain('saved session');
    });

    it.each([
      { name: 'expired', text: JSON.stringify({ cookies: [{ name: 'sid', value: COOKIE, expires: 1 }], origins: [] }), says: 'has expired' },
      { name: 'not JSON', text: COOKIE, says: 'is not JSON' },
    ])('that is $name ends the hook with an error, as before', async ({ text, says }) => {
      state.barrier = false;
      await repository();
      await h.put(h.project, { [SESSION]: text });

      const result = await stop();

      expect(state.scanned).toEqual([]);
      expect(result.answer).not.toHaveProperty('decision');
      expect(result.stderr).toContain(HOOK_ERROR);
      expect(result.stderr).toContain(says);
      expect(result.stdout + result.stderr).not.toContain(COOKIE);
    });

    it('that is not there leaves the stop signed out, as before', async () => {
      state.barrier = false;
      await repository();

      const result = await stop();

      expect(state.scanned).toEqual(['home']);
      expect(state.signedIn).toBe(false);
      expect(result.stderr).toMatch(/^No new accessibility barriers found by automated checks\./);
      expect(result.stderr).not.toContain('saved session');
    });
  });

  describe('usabl bypass', () => {
    const SET = 'BYPASS set for the next stop only';
    const REFUSED = 'usabl bypass set no bypass and wrote nothing, because git tracks';

    it.each(['committed', 'staged'])('refuses a %s bypass file and leaves its bytes', async (how) => {
      await repository(async () => {
        if (how === 'staged') return [];
        await h.put(h.project, { [BYPASS]: 'keep these bytes\n' });
        return [BYPASS];
      });
      if (how === 'staged') {
        await h.put(h.project, { [BYPASS]: 'keep these bytes\n' });
        git(h.project, 'add', '-f', '--', BYPASS);
      }

      const { code, out } = await h.run(h.project, ['bypass']);

      expect(code).toBe(2);
      expect(out).toContain(`${REFUSED} ${BYPASS}.`);
      expect(out).toContain('Remove the file from git with git rm, commit the removal, then run the command again.');
      expect(out).not.toContain(SET);
      expect(await readFile(join(h.project, BYPASS), 'utf8')).toBe('keep these bytes\n');
    });

    it('refuses a tracked file that is gone from the folder, and writes nothing', async () => {
      await repository(async () => {
        await h.put(h.project, { [BYPASS]: STAMP });
        return [BYPASS];
      });
      await rm(join(h.project, '.usabl'), { recursive: true });

      const { code, out } = await h.run(h.project, ['bypass']);

      expect(code).toBe(2);
      expect(out).toContain(`${REFUSED} ${BYPASS}.`);
      await expect(lstat(join(h.project, '.usabl'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it.each([
      { name: 'a folder git tracks', ignore: '.usabl\n' },
      { name: 'a folder git ignores', ignore: '.usabl\ncache/\n' },
    ])('refuses when .usabl is a link to $name inside the project, and writes nothing', async ({ ignore }) => {
      await repository(async () => {
        await h.put(h.project, { '.gitignore': ignore, 'cache/README.md': 'state\n' });
        await h.link('.usabl', 'cache');
      });

      const { code, out } = await h.run(h.project, ['bypass']);

      expect(code).toBe(2);
      expect(out).toContain('usabl bypass set no bypass and wrote nothing, because .usabl is a symbolic link.');
      expect(out).toContain('Replace .usabl with a real folder, then run the command again.');
      expect(out).not.toContain(SET);
      expect(Object.keys(await h.tree(join(h.project, 'cache')))).toEqual(['README.md']);
    });

    it('refuses when the bypass file is a link to a file inside the project, and leaves both', async () => {
      await repository(async () => h.put(h.project, { 'notes.txt': 'keep these bytes\n' }));
      await h.link(BYPASS, '../notes.txt');

      const { code, out } = await h.run(h.project, ['bypass']);

      expect(code).toBe(2);
      expect(out).toContain(`usabl bypass set no bypass and wrote nothing, because ${BYPASS} is a symbolic link.`);
      expect(out).toContain(`Remove the link at ${BYPASS}, then run the command again.`);
      expect(out).not.toContain(SET);
      expect(await readFile(join(h.project, 'notes.txt'), 'utf8')).toBe('keep these bytes\n');
      expect(await readlink(join(h.project, BYPASS))).toBe('../notes.txt');
    });

    it('refuses in a subfolder of the repository too', async () => {
      await repository(async () => {
        await h.put(h.project, { [`app/${BYPASS}`]: STAMP });
        return [`app/${BYPASS}`];
      });

      const { code, out } = await h.run(join(h.project, 'app'), ['bypass']);

      expect(code).toBe(2);
      expect(out).toContain(`${REFUSED} ${BYPASS}.`);
    });

    it('refuses when git cannot answer, and writes nothing', async () => {
      await repository();
      await gitThatFailsFor('bypass-once');

      const { code, out } = await h.run(h.project, ['bypass']);

      expect(code).toBe(2);
      expect(out).toContain(`usabl bypass set no bypass and wrote nothing, because git did not answer whether it tracks ${BYPASS}.`);
      await expect(lstat(join(h.project, '.usabl'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('sets the bypass outside a repository, as before', async () => {
      const { code, out } = await h.run(h.project, ['bypass']);

      expect(code).toBe(0);
      expect(out).toBe('NO PASS - BYPASS set for the next stop only.\n');
      expect((await lstat(join(h.project, BYPASS))).isFile()).toBe(true);
    });
  });

  it('the real stop-hook command does not take a committed bypass file', async () => {
    const work = await makeWork('usabl-tracked-process-');
    try {
      const dist = await bundle(work, 'real');
      const repo = join(work, 'repo');
      await repository(async () => {
        await h.put(repo, { [BYPASS]: STAMP });
        return [BYPASS];
      }, repo);

      const run = await stopProcess(dist, repo, { env: { CI: undefined, USABL_STORAGE_STATE: undefined } });

      // No app answers on the config's address, so the check that ran is a coverage gap, which blocks.
      expect(answerOf(run)?.['decision'], run.stdout + run.stderr).toBe('block');
      expect(run.stdout + run.stderr).not.toContain('BYPASS consumed');
      expect(run.stderr).toContain(IGNORED);
      expect(await readFile(join(repo, BYPASS), 'utf8')).toBe(STAMP);

      // The same command takes a file git does not track.
      git(repo, 'rm', '-q', '--', BYPASS);
      await h.put(repo, { [BYPASS]: STAMP });
      const taken = await stopProcess(dist, repo, { env: { CI: undefined, USABL_STORAGE_STATE: undefined } });
      expect(answerOf(taken)).toEqual({ systemMessage: TAKEN });
    } finally {
      await removeWork(work);
    }
  }, 120_000);

  it('the real stop-hook command blocks on a committed session, saves no receipt, and lets a continuation through', async () => {
    const work = await makeWork('usabl-tracked-session-');
    try {
      const dist = await bundle(work, 'real');
      const repo = join(work, 'repo');
      await repository(async () => {
        await h.put(repo, { [SESSION]: STORAGE_STATE });
        return [SESSION];
      }, repo);

      const env = { CI: undefined, USABL_STORAGE_STATE: undefined };
      const run = await stopProcess(dist, repo, { env });
      expect(answerOf(run)?.['decision'], run.stdout + run.stderr).toBe('block');
      expect(String(answerOf(run)?.['reason'])).toContain(SESSION_REFUSED);

      const continued = await stopProcess(dist, repo, { env, active: true });
      expect(answerOf(continued), continued.stdout + continued.stderr).not.toHaveProperty('decision');
      expect(String(answerOf(continued)?.['systemMessage'])).toContain(SESSION_REFUSED);

      expect(run.stdout + run.stderr + continued.stdout + continued.stderr).not.toContain(COOKIE);
      expect(existsSync(join(repo, '.usabl/receipt.json'))).toBe(false);
    } finally {
      await removeWork(work);
    }
  }, 120_000);
});
