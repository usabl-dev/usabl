/**
 * The session file USABL_STORAGE_STATE names. usabl signs in with it when git does not track it, or when it
 * is the same as on the trusted branch. A tracked file that differs, or that usabl cannot compare, is
 * refused: a stop blocks once, and usabl check and usabl baseline end with no verdict. A link git tracks on
 * the way to the file follows the same rule, and so does a file in another working tree of the repository. A
 * file tracked in a repository this one is a submodule of is refused, and so is one tracked in a repository inside this one. Any other file is used as it is.
 *
 * Real git in a temporary folder, the real hook and its real ports, the real session read, and the real
 * check, baseline and doctor commands. The check runner is a stand-in for the app: account A sees a page
 * with one accessibility barrier, and any other account and a visitor with no session see a clean page. So
 * the result shows which session a run used.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, link, mkdir, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Draft, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps, makeFakePage } from '../../src/deps/fakes.js';
import { memoryPinStore } from '../support/memory-pin-store.js';
import { makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({
  // Who the browser of each scan was signed in as, or 'nobody'.
  scannedAs: [] as string[],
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
      let account = 'nobody';
      const real = await original.buildDeps(config, {
        ...options,
        env: state.env,
        browserFor: (browser) => {
          account = browser.storageState?.contents.cookies[0]?.value ?? 'nobody';
          return { open: async () => makeFakePage({}), close: async () => {} };
        },
      });
      const fake = makeFakeDeps();
      return {
        ...real,
        scannerVersions: fake.scannerVersions,
        checkRunner: {
          scan: async (screen) => {
            state.scannedAs.push(account);
            return { ...(await fake.checkRunner.scan(screen)), drafts: account === 'fake-account-a' ? [barrier] : [] };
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

const FILE = 'private-auth/state.json';
const sessionOf = (account: string): string =>
  `${JSON.stringify(
    {
      cookies: [{ name: 'sid', value: account, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
      origins: [],
    },
    null,
    2,
  )}\n`;
const ACCOUNT_A = sessionOf('fake-account-a');
const ACCOUNT_B = sessionOf('fake-account-b');
const NO_SESSION = '{"cookies":[],"origins":[]}\n';

const REFUSED = 'usabl will not use the session file USABL_STORAGE_STATE names: ';
const TRACKED = `${REFUSED}git tracks it, or a link on its path, and `;
const CHANGED = `${TRACKED}it is not the same as on the trusted branch.`;
const NO_BASE = `${TRACKED}usabl found no commit on the trusted branch to compare it with.`;
const INNER = `${REFUSED}a repository inside this one tracks it, or a link on its path, and usabl compares only the files of this repository.`;
const SUPERPROJECT =
  `${REFUSED}it, or a link on its path, is tracked in the repository this one is a submodule of, and usabl compares only the files of this repository. ` +
  'Keep the session file outside both repositories';
const FILTERED =
  `${REFUSED}git tracks it, and a git filter is set for it, so the bytes on disk are not the bytes git stores. ` +
  'usabl does not run git filters, so it cannot compare them. Keep the session file outside the repository';
const NO_ANSWER = `${REFUSED}git gave no clear answer about it.`;
const NEXT = 'oint USABL_STORAGE_STATE at ';

describe('the session file USABL_STORAGE_STATE names', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  }

  function commitAll(message: string): void {
    git(h.project, 'add', '-fA');
    git(h.project, 'commit', '-q', '--allow-empty', '-m', message);
  }

  // The remote's main branch is where the local one is now.
  function publishMain(): void {
    git(h.project, 'update-ref', 'refs/remotes/origin/main', 'main');
    git(h.project, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  }

  async function changeScreen(): Promise<void> {
    await h.put(h.project, { 'src/App.tsx': 'export const App = 2;\n' });
  }

  // main holds what `base` puts in place.
  async function onMain(base: () => Promise<void>): Promise<void> {
    await base();
    commitAll('base');
    publishMain();
  }

  // The branch `change` commits what `commit` writes. `person` then writes on main, the branch is checked
  // out, and the screen changes.
  async function checkoutChange(commit: () => Promise<void>, person: () => Promise<void> = async () => {}): Promise<void> {
    git(h.project, 'switch', '-q', '-c', 'change');
    await commit();
    commitAll('change');
    git(h.project, 'switch', '-q', 'main');
    await person();
    git(h.project, 'checkout', '-q', 'change');
    await changeScreen();
  }

  const putSession = (text: string, path = FILE) => async (): Promise<void> => h.put(h.project, { [path]: text });

  async function stop(options: { host?: 'claude' | 'codex' | 'cursor'; active?: boolean } = {}): Promise<{ text: string; answer: Record<string, unknown> }> {
    state.scannedAs = [];
    let stdout = '';
    let stderr = '';
    const host = options.host ?? 'claude';
    const input = host === 'cursor' ? { loop_count: options.active === true ? 1 : 0 } : { stop_hook_active: options.active === true };
    await runStopHookFromStdin(
      JSON.stringify({ ...input, session_id: 'session-variable' }),
      {
        ...makeStopHookRunnerPorts({ startDir: h.project, env: {}, host }),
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
    return { text: stdout + stderr, answer: (stdout === '' ? {} : JSON.parse(stdout)) as Record<string, unknown> };
  }

  // Runs a command as the installed one does: a refusal leaves main() as an error, and its message is
  // printed with the exit code for it.
  async function run(...args: string[]): Promise<{ code: number; out: string }> {
    state.scannedAs = [];
    const { exitCodeForUncaught } = await import('../../src/cli.js');
    return h.run(h.project, args).catch((err: unknown) => ({ code: exitCodeForUncaught(err), out: (err as Error).message }));
  }

  // No page was loaded, no receipt was saved, nothing says verified, and nothing names the path or what is
  // in the file.
  function expectNothingChecked(text: string): void {
    expect(text).not.toMatch(/\bverified\b|No new accessibility barriers found by automated checks\./iu);
    expect(state.scannedAs, text).toEqual([]);
    expect(text).not.toContain('stop hook error');
    expect(text).not.toContain('private-auth');
    expect(text).not.toContain('state.json');
    expect(text).not.toContain('fake-account');
    expect(existsSync(join(h.project, '.usabl/receipt.json'))).toBe(false);
  }

  function expectStopReason(reason: string, why: string): void {
    expect(reason).toMatch(/^NO PASS - usabl did not use the session file USABL_STORAGE_STATE names, so it loaded no page, checked nothing on this stop, and saved no run record\./u);
    expect(reason).toContain(`Why: ${why}`);
    expect(reason).toContain(NEXT);
    expect(reason).toContain('Next: tell the user');
    expect(reason).toContain('Do not unset USABL_STORAGE_STATE');
    expect(reason).toContain('This clears when');
    expect(reason).toContain('a person can run usabl bypass.');
    expect(reason).not.toContain('UNTRUSTED TEXT');
  }

  async function expectRefused(why: string): Promise<void> {
    const blocked = await stop();
    expectNothingChecked(blocked.text);
    expect(blocked.answer['decision'], blocked.text).toBe('block');
    expectStopReason(String(blocked.answer['reason']), why);

    const continued = await stop({ active: true });
    expectNothingChecked(continued.text);
    expect(Object.keys(continued.answer)).toEqual(['systemMessage']);
    expectStopReason(String(continued.answer['systemMessage']), why);

    const checked = await run('check');
    expectNothingChecked(checked.out);
    expect(checked.code, checked.out).toBe(4);
    expect(checked.out).toContain(why);
    expect(checked.out).toContain(NEXT);
  }

  // Every run signed in as account A, and found the barrier on its page.
  async function expectSignedInAsA(): Promise<void> {
    const stopped = await stop();
    expect(state.scannedAs, stopped.text).toEqual(['fake-account-a']);
    expect(stopped.answer['decision'], stopped.text).toBe('block');

    const checked = await run('check');
    expect(state.scannedAs, checked.out).toEqual(['fake-account-a']);
    expect(checked.code, checked.out).toBe(1);
  }

  async function sessionRow(): Promise<string> {
    vi.stubEnv('USABL_STORAGE_STATE', state.env['USABL_STORAGE_STATE']);
    const lines = (await run('doctor')).out.split('\n');
    const row = lines.findIndex((line) => line.includes('authenticated session'));
    return lines.slice(row, row + 2).join('\n');
  }

  beforeEach(async () => {
    vi.stubEnv('CI', undefined);
    h = await makeProjectLinks('usabl-session-variable-');
    git(h.project, 'init', '-q', '-b', 'main');
    await h.put(h.project, {
      '.gitignore': '.usabl/\nprivate-auth\n',
      'usabl.config.json': `${JSON.stringify(config, null, 2)}\n`,
      'src/App.tsx': 'export const App = 1;\n',
    });
    git(h.project, 'add', '-A');
    git(h.project, 'commit', '-q', '-m', 'init');
    publishMain();
    state.env = { USABL_STORAGE_STATE: join(h.project, FILE) };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await h.cleanup();
  });

  describe('a file git does not track', () => {
    it('is used when git ignores it, through a checkout that commits nothing there', async () => {
      await checkoutChange(async () => {}, putSession(ACCOUNT_A));

      await expectSignedInAsA();
    });

    it('is used when git does not ignore it', async () => {
      await h.put(h.project, { 'elsewhere.json': ACCOUNT_A });
      await changeScreen();
      state.env = { USABL_STORAGE_STATE: join(h.project, 'elsewhere.json') };

      await expectSignedInAsA();
    });

    it('is used with no trusted branch to compare with', async () => {
      git(h.project, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
      await putSession(ACCOUNT_A)();
      await changeScreen();

      await expectSignedInAsA();
    });

    it('is used in a submodule that does not track it', async () => {
      const library = join(h.base, 'library');
      await h.put(library, { 'README.md': 'x\n' });
      git(library, 'init', '-q', '-b', 'main');
      git(library, 'add', '-A');
      git(library, 'commit', '-q', '-m', 'library');
      await onMain(async () => {
        git(h.project, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, 'library');
      });
      await writeFile(join(h.project, '.git/modules/library/info/exclude'), 'state.json\n');
      await h.put(h.project, { 'library/state.json': ACCOUNT_A });
      await changeScreen();
      state.env = { USABL_STORAGE_STATE: join(h.project, 'library/state.json') };

      await expectSignedInAsA();
    });

    it('is used through a link git does not track', async () => {
      await h.put(h.project, { 'private-auth/real/state.json': ACCOUNT_A });
      await h.link(FILE, 'real/state.json');
      await changeScreen();

      await expectSignedInAsA();
    });
  });

  describe('a file outside the repository', () => {
    it('is used, also when the branch tracks a path with the same name', async () => {
      await h.put(h.outside, { [FILE]: ACCOUNT_A });
      await checkoutChange(putSession(NO_SESSION));
      state.env = { USABL_STORAGE_STATE: join(h.outside, FILE) };

      await expectSignedInAsA();
    });

    it('is used when another repository tracks it', async () => {
      await h.put(h.outside, { 'state.json': ACCOUNT_A });
      git(h.outside, 'init', '-q', '-b', 'main');
      git(h.outside, 'add', '-A');
      git(h.outside, 'commit', '-q', '-m', 'session');
      await changeScreen();
      state.env = { USABL_STORAGE_STATE: join(h.outside, 'state.json') };

      await expectSignedInAsA();
    });

    it('is used from a folder that is in no repository', async () => {
      const { resolveStorageState } = await import('../../src/deps/session.js');
      await h.put(h.outside, { 'state.json': ACCOUNT_A });

      const found = await resolveStorageState({ env: { USABL_STORAGE_STATE: join(h.outside, 'state.json') }, cwd: h.outside });

      expect(found?.contents.cookies[0]?.value).toBe('fake-account-a');
    });
  });

  describe('a tracked file the trusted branch does not hold', () => {
    it.each([
      { name: 'a session with no cookies', text: NO_SESSION },
      { name: 'another session', text: ACCOUNT_B },
      { name: 'text that is not JSON', text: 'x\n' },
    ])('stops every run when it holds $name', async ({ text }) => {
      await checkoutChange(putSession(text), putSession(ACCOUNT_A));
      expect(readFileSync(join(h.project, FILE), 'utf8')).toBe(text);

      await expectRefused(CHANGED);
    });

    it('stops usabl baseline, and no floor is written', async () => {
      await checkoutChange(putSession(NO_SESSION), putSession(ACCOUNT_A));

      const baseline = await run('baseline');

      expectNothingChecked(baseline.out);
      expect(baseline.code, baseline.out).toBe(4);
      expect(baseline.out).toContain(CHANGED);
      expect(existsSync(join(h.project, '.usabl-evidence.json'))).toBe(false);
    });

    it.each(['codex', 'cursor'] as const)('gives a %s stop the same answer', async (host) => {
      await checkoutChange(putSession(NO_SESSION), putSession(ACCOUNT_A));

      const blocked = await stop({ host });

      expectNothingChecked(blocked.text);
      expectStopReason(String(blocked.answer[host === 'cursor' ? 'followup_message' : 'reason']), CHANGED);
    });

    it('stops every run when the path has a relative form', async () => {
      await checkoutChange(putSession(NO_SESSION), putSession(ACCOUNT_A));
      state.env = { USABL_STORAGE_STATE: `src/../${FILE}` };

      const checked = await run('check');

      expectNothingChecked(checked.out);
      expect(checked.code, checked.out).toBe(4);
      expect(checked.out).toContain(CHANGED);
    });

    it('counts a staged file as tracked', async () => {
      await putSession(NO_SESSION)();
      git(h.project, 'add', '-f', '--', FILE);
      await changeScreen();

      await expectRefused(CHANGED);
    });

    it('stops every run when a folder is at the path', async () => {
      await checkoutChange(putSession('x\n', `${FILE}/inner`));

      await expectRefused(CHANGED);
    });

    it('stops every run when a file is where a folder of the path belongs', async () => {
      await checkoutChange(putSession('x\n', 'private-auth'), putSession(ACCOUNT_A));

      await expectRefused(CHANGED);
    });
  });

  describe('a test session the trusted branch holds', () => {
    beforeEach(async () => {
      await onMain(putSession(ACCOUNT_A));
    });

    it('is used when the change leaves it as it is', async () => {
      await checkoutChange(async () => {});

      await expectSignedInAsA();
    });

    it('is used with the line endings a checkout on Windows writes', async () => {
      await checkoutChange(async () => {});
      await putSession(ACCOUNT_A.replaceAll('\n', '\r\n'))();

      await expectSignedInAsA();
    });

    it('is used when the trusted branch changed it after this branch left it', async () => {
      git(h.project, 'switch', '-q', '-c', 'change');
      git(h.project, 'switch', '-q', 'main');
      await onMain(putSession(ACCOUNT_B));
      git(h.project, 'switch', '-q', 'change');
      await changeScreen();

      await expectSignedInAsA();
    });

    it('stops every run when the branch holds another one', async () => {
      await checkoutChange(putSession(ACCOUNT_B));

      await expectRefused(CHANGED);
    });

    it('compares the file on disk, committed or not', async () => {
      await putSession(NO_SESSION)();
      await changeScreen();

      await expectRefused(CHANGED);
    });

    it('compares the file on disk when its index entry has the skip-worktree flag', async () => {
      git(h.project, 'update-index', '--skip-worktree', '--', FILE);
      await putSession(NO_SESSION)();
      await changeScreen();

      await expectRefused(CHANGED);
    });

    it('stops every run when the branch tracks a link at that path', async () => {
      await checkoutChange(async () => {
        await rm(join(h.project, FILE));
        await h.put(h.project, { 'other.json': NO_SESSION });
        await h.link(FILE, '../other.json');
      });

      await expectRefused(CHANGED);
    });
  });

  it('compares a test session git LFS keeps by its content', async () => {
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(ACCOUNT_A).digest('hex')}\nsize ${ACCOUNT_A.length}\n`;
    await onMain(putSession(pointer));
    // What the LFS checkout puts on disk.
    await putSession(ACCOUNT_A)();
    await changeScreen();
    await expectSignedInAsA();

    await putSession(ACCOUNT_B)();
    await rm(join(h.project, '.usabl'), { recursive: true, force: true });
    await expectRefused(CHANGED);
  });

  describe('a link on the path', () => {
    it.each([
      { name: 'outside the repository', target: () => join(h.outside, 'b.json') },
      { name: 'in the repository', target: () => join(h.project, 'src/b.json') },
      { name: 'nowhere', target: () => join(h.project, 'gone.json') },
    ])('stops every run when only the branch tracks a link at the file that leads $name', async ({ target }) => {
      await h.put(h.outside, { 'b.json': ACCOUNT_B });
      await checkoutChange(async () => {
        await h.put(h.project, { 'src/b.json': ACCOUNT_B });
        await h.link(FILE, target());
      }, putSession(ACCOUNT_A));

      await expectRefused(CHANGED);
    });

    it('stops every run when only the branch tracks a link at the folder', async () => {
      await h.put(h.outside, { 'state.json': ACCOUNT_B });
      await checkoutChange(async () => h.link('private-auth', h.outside), putSession(ACCOUNT_A));

      await expectRefused(CHANGED);
    });

    it('follows a link outside the repository to a tracked file', async () => {
      await checkoutChange(putSession(NO_SESSION));
      execFileSync('ln', ['-s', join(h.project, 'private-auth'), join(h.outside, 'auth')]);
      state.env = { USABL_STORAGE_STATE: join(h.outside, 'auth/state.json') };

      await expectRefused(CHANGED);
    });

    it('is used when the trusted branch holds the same link and it leads to a file of the person', async () => {
      await h.put(h.outside, { 'state.json': ACCOUNT_A });
      await onMain(async () => h.link(FILE, join(h.outside, 'state.json')));
      await checkoutChange(async () => {});

      await expectSignedInAsA();
    });

    it('stops every run when the link has another target than on the trusted branch', async () => {
      await h.put(h.outside, { 'a.json': ACCOUNT_A, 'b.json': ACCOUNT_B });
      await onMain(async () => h.link(FILE, join(h.outside, 'a.json')));
      await checkoutChange(async () => {
        await rm(join(h.project, FILE));
        await h.link(FILE, join(h.outside, 'b.json'));
      });

      await expectRefused(CHANGED);
    });
  });

  it.each([
    { name: 'in the index', untrack: false },
    { name: 'only in HEAD', untrack: true },
  ])('stops every run when git holds the file $name under another letter case, on a file system that ignores it', async ({ untrack }) => {
    // The file system is a stand-in, as in session-letter-case.test.ts: a linked worktree, whose .git is a
    // file, with a hard link to it at .GIT, and the committed file on disk under the name usabl was given.
    git(h.project, 'switch', '-q', '-c', 'change');
    await h.put(h.project, { 'PRIVATE-auth/state.json': NO_SESSION, '.gitignore': '.usabl/\nprivate-auth\n/.GIT\n' });
    commitAll('change');
    git(h.project, 'switch', '-q', 'main');
    const tree = join(h.base, 'tree');
    git(h.project, 'worktree', 'add', '-q', tree, 'change');
    await link(join(tree, '.git'), join(tree, '.GIT'));
    await rm(join(tree, 'PRIVATE-auth'), { recursive: true });
    if (untrack) git(tree, 'rm', '-q', '--cached', '--', 'PRIVATE-auth/state.json');
    await h.put(tree, { [FILE]: NO_SESSION });
    state.env = { USABL_STORAGE_STATE: join(tree, FILE) };
    h.project = tree;
    await changeScreen();

    await expectRefused(CHANGED);
  });

  describe('a tracked file usabl cannot compare', () => {
    beforeEach(async () => {
      await onMain(putSession(ACCOUNT_A));
      await changeScreen();
    });

    it('stops every run when git records no trusted branch', async () => {
      git(h.project, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
      git(h.project, 'update-ref', '-d', 'refs/remotes/origin/main');

      await expectRefused(NO_BASE);
      const { out } = await run('check');
      expect(out).toContain('usabl check --trusted-ref');
      // There is no remote, so its default branch cannot be recorded.
      expect(out).not.toContain('set-head');
    });

    it.each([
      { command: 'ls-files', why: NO_ANSWER },
      { command: 'merge-base', why: NO_BASE },
    ])('stops usabl check when git $command fails', async ({ command, why }) => {
      const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      const tools = join(h.base, 'tools');
      await mkdir(tools);
      await writeFile(join(tools, 'git'), `#!/bin/sh\nfor word in "$@"; do [ "$word" = ${command} ] && exit 128; done\nexec '${real}' "$@"\n`);
      await chmod(join(tools, 'git'), 0o755);
      vi.stubEnv('PATH', [tools, process.env['PATH'] ?? ''].join(delimiter));

      const checked = await run('check');

      expectNothingChecked(checked.out);
      expect(checked.code, checked.out).toBe(4);
      expect(checked.out).toContain(why);
    });

    it('stops every run when a repository inside this one tracks the file', async () => {
      await h.put(h.project, { 'private-auth/inner/state.json': ACCOUNT_A });
      const inner = join(h.project, 'private-auth/inner');
      git(inner, 'init', '-q', '-b', 'main');
      git(inner, 'add', '-A');
      git(inner, 'commit', '-q', '-m', 'inner');
      state.env = { USABL_STORAGE_STATE: join(inner, 'state.json') };

      await expectRefused(INNER);
    });

    it('offers to record the default branch when there is a remote', async () => {
      git(h.project, 'remote', 'add', 'origin', 'https://example.invalid/app.git');
      git(h.project, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
      git(h.project, 'update-ref', '-d', 'refs/remotes/origin/main');

      const { out } = await run('check');

      expect(out).toContain(NO_BASE);
      // The step that works for any repository comes first.
      const steps = ['usabl check --trusted-ref', 'fetch all branches of origin with their full history', 'git remote set-head origin --auto'].map((step) => out.indexOf(step));
      expect(steps).not.toContain(-1);
      expect(steps).toEqual([...steps].sort((a, b) => a - b));
    });

    it('says that git cannot read the trusted ref, as a run with any other session does', async () => {
      const { out, code } = await run('check', '--trusted-ref', 'no-such-ref');

      expect(code, out).toBe(4);
      expect(state.scannedAs).toEqual([]);
      expect(out).toContain('git cannot read no-such-ref. usabl reads trusted policy from that ref.');
      expect(out).not.toContain(REFUSED);
    });
  });

  describe('a file with a git filter', () => {
    beforeEach(async () => {
      await onMain(async () => h.put(h.project, { '.gitattributes': `${FILE} filter=lock\n`, [FILE]: 'the stored bytes\n' }));
      await changeScreen();
    });

    it('stops every run, and the filter program does not run', async () => {
      const marker = join(h.base, 'filter-ran');
      git(h.project, 'config', 'filter.lock.smudge', `touch '${marker}'; cat`);
      git(h.project, 'config', 'filter.lock.clean', `touch '${marker}'; cat`);
      await putSession(ACCOUNT_A)();

      await expectRefused(FILTERED);

      expect(existsSync(marker)).toBe(false);
    });

    it('is named as changed when the stored bytes changed', async () => {
      await checkoutChange(putSession('other stored bytes\n'));
      await putSession(ACCOUNT_A)();

      await expectRefused(CHANGED);
    });
  });

  describe('a file that is in HEAD and not in the index', () => {
    it('stops every run when it differs from the trusted branch', async () => {
      await checkoutChange(putSession(NO_SESSION));
      git(h.project, 'rm', '-q', '--cached', '--', FILE);

      await expectRefused(CHANGED);
    });

    it('is used when it is the same as on the trusted branch', async () => {
      await onMain(putSession(ACCOUNT_A));
      git(h.project, 'rm', '-q', '--cached', '--', FILE);
      await changeScreen();

      await expectSignedInAsA();
    });

    it('is not asked about in a repository with no commits', async () => {
      const { resolveStorageState } = await import('../../src/deps/session.js');
      const fresh = join(h.base, 'fresh');
      await h.put(fresh, { 'state.json': ACCOUNT_A });
      git(fresh, 'init', '-q', '-b', 'main');

      const found = await resolveStorageState({ env: { USABL_STORAGE_STATE: join(fresh, 'state.json') }, cwd: fresh });

      expect(found?.contents.cookies[0]?.value).toBe('fake-account-a');
    });
  });

  describe('a file in another working tree of the repository', () => {
    // Runs from here on work in the linked worktree. The variable still names the file in the first one.
    async function workInTree(branch: string, from: string): Promise<void> {
      const tree = join(h.base, 'tree');
      git(h.project, 'worktree', 'add', '-q', '-b', branch, tree, from);
      h.project = tree;
      await changeScreen();
    }

    it('stops every run when it differs from the trusted branch', async () => {
      await checkoutChange(putSession(NO_SESSION));
      await workInTree('follow-up', 'change');

      await expectRefused(CHANGED);
    });

    it('is used when it is the same as on the trusted branch', async () => {
      await onMain(putSession(ACCOUNT_A));
      await workInTree('follow-up', 'main');

      await expectSignedInAsA();
    });

    it('is compared with the commit where that tree left the trusted branch', async () => {
      await onMain(putSession(ACCOUNT_A));
      git(h.project, 'switch', '-q', '-c', 'older');
      git(h.project, 'switch', '-q', 'main');
      await onMain(putSession(ACCOUNT_B));
      git(h.project, 'switch', '-q', 'older');
      await workInTree('follow-up', 'main');

      await expectSignedInAsA();
    });

    it('is used when git does not track it there', async () => {
      await putSession(ACCOUNT_A)();
      await workInTree('follow-up', 'main');

      await expectSignedInAsA();
    });

    it.each([
      { name: 'the same', text: ACCOUNT_A, why: null },
      { name: 'different', text: NO_SESSION, why: CHANGED },
    ])('follows the same rule in a linked worktree inside this folder, when the file is $name', async ({ text, why }) => {
      await onMain(putSession(ACCOUNT_A));
      const inner = join(h.project, '.usabl-trees/one');
      git(h.project, 'worktree', 'add', '-q', '-b', 'inner', inner, 'main');
      await h.put(inner, { [FILE]: text });
      git(inner, 'commit', '-q', '--allow-empty', '-a', '-m', 'inner');
      await writeFile(join(h.project, '.git/info/exclude'), '.usabl-trees/\n');
      await changeScreen();
      state.env = { USABL_STORAGE_STATE: join(inner, FILE) };

      if (why === null) await expectSignedInAsA();
      else await expectRefused(why);
    });
  });

  describe('a file in the repository this one is a submodule of', () => {
    // A repository that holds the app as a submodule, and the session file, on its own trusted branch. Runs
    // work in the submodule.
    let outer: string;

    beforeEach(async () => {
      outer = join(h.base, 'outer');
      await mkdir(outer);
      git(outer, 'init', '-q', '-b', 'main');
      git(outer, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', h.project, 'app');
      await h.put(outer, { [FILE]: ACCOUNT_A });
      git(outer, 'add', '-fA');
      git(outer, 'commit', '-q', '-m', 'outer');
      git(outer, 'update-ref', 'refs/remotes/origin/main', 'main');
      git(outer, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
      state.env = { USABL_STORAGE_STATE: join(outer, FILE) };
      h.project = join(outer, 'app');
      git(h.project, 'remote', 'set-head', 'origin', 'main');
    });

    it('stops every run', async () => {
      await changeScreen();

      await expectRefused(SUPERPROJECT);
    });

    it('stops usabl check with a trusted ref', async () => {
      await changeScreen();

      const checked = await run('check', '--trusted-ref', 'origin/main');

      expectNothingChecked(checked.out);
      expect(checked.code, checked.out).toBe(4);
      expect(checked.out).toContain(SUPERPROJECT);
    });

    it.each([
      { name: 'inside that repository', tree: () => join(outer, 'trees/app'), perTree: true },
      { name: 'outside that repository', tree: () => join(h.base, 'tree'), perTree: true },
      { name: 'outside that repository, with one config for every tree', tree: () => join(h.base, 'tree'), perTree: false },
    ])('stops every run in a linked worktree of the submodule $name', async ({ tree, perTree }) => {
      if (perTree) {
        // What git sparse-checkout does to the config of a submodule.
        const worktree = git(h.project, 'config', 'core.worktree').trim();
        git(h.project, 'config', 'extensions.worktreeConfig', 'true');
        git(h.project, 'config', '--worktree', 'core.worktree', worktree);
        git(h.project, 'config', '--local', '--unset', 'core.worktree');
      }
      git(h.project, 'worktree', 'add', '-q', '-b', 'follow-up', tree(), 'HEAD');
      h.project = tree();
      await changeScreen();

      await expectRefused(SUPERPROJECT);
    });

    it('is used when git does not track it there', async () => {
      await h.put(outer, { 'own.json': ACCOUNT_A });
      await changeScreen();
      state.env = { USABL_STORAGE_STATE: join(outer, 'own.json') };

      await expectSignedInAsA();
    });
  });

  it('uses a file that a repository around this one tracks, when this one is not its submodule', async () => {
    git(h.base, 'init', '-q', '-b', 'main');
    await h.put(h.base, { 'state.json': ACCOUNT_A });
    git(h.base, 'add', 'state.json');
    git(h.base, 'commit', '-q', '-m', 'around');
    await changeScreen();
    state.env = { USABL_STORAGE_STATE: join(h.base, 'state.json') };

    await expectSignedInAsA();
  });

  describe('a clone where git records no default branch of origin', () => {
    // The remote's default branch is main. The clone holds only the branch master, with another session.
    beforeEach(async () => {
      await onMain(putSession(ACCOUNT_A));
      git(h.project, 'switch', '-q', '-c', 'master');
      await putSession(ACCOUNT_B)();
      commitAll('change');
      git(h.project, 'switch', '-q', 'main');
    });

    async function workInClone(make: (from: string, clone: string) => void): Promise<void> {
      const clone = join(h.base, 'clone');
      make(`file://${h.project}`, clone);
      expect(git(clone, 'for-each-ref', '--format=%(refname)', 'refs/remotes').trim()).toBe('refs/remotes/origin/master');
      h.project = clone;
      state.env = { USABL_STORAGE_STATE: join(clone, FILE) };
      await changeScreen();
    }

    it('stops every run in a checkout of one commit', async () => {
      await workInClone((from, clone) => {
        git(h.base, 'init', '-q', '-b', 'start', clone);
        git(clone, 'remote', 'add', 'origin', from);
        git(clone, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', '+master:refs/remotes/origin/master');
        git(clone, 'checkout', '-q', '-B', 'master', 'refs/remotes/origin/master');
      });

      await expectRefused(NO_BASE);
    });

    it('stops every run in a clone of one branch', async () => {
      await workInClone((from, clone) => git(h.base, 'clone', '-q', '--single-branch', '--branch', 'master', from, clone));

      await expectRefused(NO_BASE);
    });
  });

  it('follows the parent folder of a link target, as the system does', async () => {
    await checkoutChange(async () => h.put(h.project, { [FILE]: NO_SESSION, 'private-auth/deep/x.txt': 'x\n' }));
    await h.put(h.outside, { 'state.json': ACCOUNT_A });
    execFileSync('ln', ['-s', join(h.project, 'private-auth/deep'), join(h.outside, 'jump')]);
    // The system opens private-auth/state.json, and never the file beside the link.
    state.env = { USABL_STORAGE_STATE: `${h.outside}/jump/../state.json` };

    await expectRefused(CHANGED);
  });

  it('does not read a plain file as the link the trusted branch holds', async () => {
    const text = JSON.stringify(JSON.parse(ACCOUNT_B));
    await onMain(async () => h.link(FILE, text));
    await checkoutChange(async () => {
      await rm(join(h.project, FILE));
      await putSession(text)();
    });

    await expectRefused(CHANGED);
  });

  it('compares the size a git LFS pointer names', async () => {
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(ACCOUNT_A).digest('hex')}\nsize ${ACCOUNT_A.length + 1}\n`;
    await onMain(putSession(pointer));
    await putSession(ACCOUNT_A)();
    await changeScreen();

    await expectRefused(CHANGED);
  });

  it('ends a run of the dev overlay before it starts the engine', async () => {
    const { makeConfigBackedOverlayRun } = await import('../../src/surfaces/overlay-host.js');
    const { SavedSessionRefused } = await import('../../src/deps/session.js');
    await checkoutChange(putSession(NO_SESSION));
    let started = 0;
    const overlay = makeConfigBackedOverlayRun(
      { cwd: h.project },
      {
        makeBrowser: () => ({ driver: () => ({}), close: async () => {} }) as never,
        runEngine: async () => {
          started += 1;
          return { screens: [] } as never;
        },
      },
    );

    const outcome = await overlay.run().catch((error: unknown) => error);

    expect(outcome).toBeInstanceOf(SavedSessionRefused);
    expect((outcome as Error).message).toContain(CHANGED);
    expect(started).toBe(0);
  });

  describe('in CI', () => {
    const TRUSTED = ['check', '--ci', '--trusted-ref', 'origin/main'];

    it.each([
      { name: 'CI', args: ['check'] },
      { name: 'CI with a trusted ref', args: TRUSTED },
    ])('signs in with a file outside the checkout in $name', async ({ args }) => {
      await h.put(h.outside, { 'state.json': ACCOUNT_A });
      await checkoutChange(putSession(NO_SESSION));
      state.env = { CI: 'true', USABL_STORAGE_STATE: join(h.outside, 'state.json') };

      const checked = await run(...args);

      expect(state.scannedAs, checked.out).toEqual(['fake-account-a']);
      expect(checked.code, checked.out).toBe(1);
    });

    it('signs in with a file in the checkout that git does not track, with a trusted ref', async () => {
      await checkoutChange(async () => {}, putSession(ACCOUNT_A));
      state.env = { ...state.env, CI: 'true' };

      const checked = await run(...TRUSTED);

      expect(state.scannedAs, checked.out).toEqual(['fake-account-a']);
      expect(checked.code, checked.out).toBe(1);
    });

    it('signs in with a tracked file only while it is the same as at the trusted ref', async () => {
      await onMain(putSession(ACCOUNT_A));
      // The trusted ref is what counts, so no default branch of origin is needed.
      git(h.project, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
      await checkoutChange(async () => {});
      state.env = { ...state.env, CI: 'true' };
      const same = await run(...TRUSTED);
      expect(state.scannedAs, same.out).toEqual(['fake-account-a']);
      expect(same.code, same.out).toBe(1);

      await putSession(NO_SESSION)();
      commitAll('change the session');
      const changed = await run(...TRUSTED);

      expectNothingChecked(changed.out);
      expect(changed.code, changed.out).toBe(4);
      expect(changed.out).toContain(CHANGED);
    });
  });

  describe('usabl doctor', () => {
    it.each([
      { name: 'a tracked file the trusted branch does not hold', commit: putSession(ACCOUNT_B) },
      { name: 'a tracked link at the folder', commit: async () => h.link('private-auth', h.outside) },
    ])('says that a run refuses $name', async ({ commit }) => {
      await h.put(h.outside, { 'state.json': ACCOUNT_B });
      await checkoutChange(commit, putSession(ACCOUNT_A));

      const row = await sessionRow();

      expect(row).toContain('[drifted]');
      expect(row).toContain(CHANGED);
      expect(row).toContain('"usabl check" stops with no verdict until then.');
      expect(row).not.toContain('private-auth');
    });

    it.each([
      { name: 'a link that leads nowhere', commit: async () => h.link(FILE, 'gone.json') },
      { name: 'a folder', commit: putSession('x\n', `${FILE}/inner`) },
      { name: 'text that is not JSON', commit: putSession('x\n') },
      {
        name: 'a session that has expired',
        commit: putSession(JSON.stringify({ cookies: [{ name: 'sid', value: 'x', domain: '127.0.0.1', path: '/', expires: 1 }], origins: [] })),
      },
    ])('gives the refusal and nothing else for $name', async ({ commit }) => {
      await checkoutChange(commit);

      const row = await sessionRow();

      expect(row).toContain('[drifted]');
      const step = row.slice(row.indexOf(REFUSED));
      expect(step.startsWith(CHANGED), row).toBe(true);
      expect(step.trimEnd().endsWith('"usabl check" stops with no verdict until then.'), row).toBe(true);
      expect(row).not.toContain('unset');
      expect(row).not.toContain('already tracks');
    });

    it('does not say so for a tracked file that is the same as on the trusted branch', async () => {
      await onMain(putSession(ACCOUNT_A));
      await changeScreen();

      const row = await sessionRow();

      expect(row).toContain('git already tracks');
      expect(row).not.toContain('will not use');
    });
  });
});
