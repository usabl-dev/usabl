/**
 * Something else where usabl keeps the saved session: a file or a link at .usabl or .usabl/session, or a
 * link at the session file that leads nowhere. git ignores the folder that holds the session, and may
 * delete an ignored file to put a committed one in its place. So usabl does not read such an entry as no
 * session: a stop blocks once, and usabl check ends with no verdict. The entry can be there and not be in
 * git's index, so who made it does not count.
 *
 * Real git in a temporary folder, the real hook and its real ports, the real session read, and the real
 * check command. The check runner is a stand-in for
 * the app: account A sees a page with one accessibility barrier, and account B and a visitor with no
 * session see a clean page. So the result shows which session a run used.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Draft, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps, makeFakePage } from '../../src/deps/fakes.js';
import { makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { memoryPinStore } from '../support/memory-pin-store.js';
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

const SESSION = '.usabl/session/storage-state.json';
const sessionOf = (account: string): string =>
  JSON.stringify({
    cookies: [{ name: 'sid', value: account, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
    origins: [],
  });
const LEVER = 'a person can run usabl bypass.';

interface Stop {
  // Everything the hook wrote.
  text: string;
  // The one JSON object on stdout.
  answer: Record<string, unknown>;
}

describe('something else where usabl keeps the saved session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync(
      'git',
      ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', '-c', 'protocol.file.allow=always', ...args],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
  }

  async function saveSession(account = 'fake-account-a'): Promise<void> {
    await h.put(h.project, { [SESSION]: sessionOf(account) });
    await chmod(join(h.project, SESSION), 0o600);
  }

  async function changeScreen(): Promise<void> {
    await h.put(h.project, { 'src/App.tsx': 'export const App = 2;\n' });
  }

  // A branch named change commits what `commit` puts in place, and main is checked out again.
  async function commitOnBranch(commit: () => Promise<void>): Promise<void> {
    git(h.project, 'switch', '-q', '-c', 'change');
    await commit();
    git(h.project, 'add', '-fA');
    git(h.project, 'commit', '-q', '--allow-empty', '-m', 'change');
    git(h.project, 'switch', '-q', 'main');
  }

  // A person saves a session on main and checks that branch out.
  async function checkoutOver(commit: () => Promise<void>): Promise<void> {
    await commitOnBranch(commit);
    await saveSession();
    git(h.project, 'checkout', '-q', 'change');
    await changeScreen();
  }

  function sessionThere(): boolean {
    try {
      lstatSync(join(h.project, SESSION));
      return true;
    } catch {
      return false;
    }
  }

  async function stop(options: { host?: 'claude' | 'codex' | 'cursor'; active?: boolean } = {}): Promise<Stop> {
    state.scannedAs = [];
    let stdout = '';
    let stderr = '';
    const host = options.host ?? 'claude';
    const real = makeStopHookRunnerPorts({ startDir: h.project, env: {}, host });
    const input = host === 'cursor' ? { loop_count: options.active === true ? 1 : 0 } : { stop_hook_active: options.active === true };
    await runStopHookFromStdin(
      JSON.stringify({ ...input, session_id: 'session-place' }),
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
    return { text: stdout + stderr, answer: JSON.parse(stdout) as Record<string, unknown> };
  }

  async function check(): Promise<{ code: number; out: string }> {
    state.scannedAs = [];
    // A refusal leaves main() as an error, and the installed command prints its message and takes its
    // exit code from exitCodeForUncaught.
    const { exitCodeForUncaught } = await import('../../src/cli.js');
    return h.run(h.project, ['check']).catch((err: unknown) => ({ code: exitCodeForUncaught(err), out: (err as Error).message }));
  }

  // The reason every surface gives, with what is there and where.
  const why = (what: string, at: string): string =>
    `usabl cannot look for a saved session, because ${what} is at ${at}. usabl keeps the session in a folder there. ` +
    `If git put ${what.replace('a ', 'the ')} in place, it may have deleted a saved session to do so. ` +
    `Remove ${what.replace('a ', 'the ')}, with git rm if git tracks it. Then run usabl session again if a screen here needs a sign-in.`;

  // No page was loaded, no receipt was saved, and nothing says verified.
  function expectNothingChecked(text: string): void {
    expect(state.scannedAs, text).toEqual([]);
    expect(text).not.toMatch(/\bverified\b|No new accessibility barriers found by automated checks\./iu);
    expect(text).not.toContain('stop hook error');
    expect(text).not.toContain('fake-account');
    expect(existsSync(join(h.project, '.usabl/receipt.json'))).toBe(false);
  }

  function expectReason(reason: string, what: string, at: string): void {
    expect(reason).toMatch(/^NO PASS - something other than a real folder is where usabl keeps the saved session, so usabl loaded no page, checked nothing on this stop, and saved no run record\./u);
    expect(reason).toContain(`Why: ${why(what, at)}`);
    expect(reason).toContain('Next: tell the user');
    expect(reason).toContain('This clears when');
    // The person has to remove what is there, so the line for a file with a session in it is wrong here.
    expect(reason).not.toContain('Do not delete the file');
    // usabl bypass writes in .usabl, so it cannot work while .usabl itself is not a folder.
    if (at === '.usabl') expect(reason).not.toContain('usabl bypass');
    else expect(reason).toContain(LEVER);
    expect(reason).not.toContain('UNTRUSTED TEXT');
  }

  // The stop blocks once, and the next one goes through and says the same.
  async function expectStopRefused(what: string, at: string): Promise<void> {
    const blocked = await stop();
    expectNothingChecked(blocked.text);
    expect(blocked.answer['decision'], blocked.text).toBe('block');
    expectReason(String(blocked.answer['reason']), what, at);

    const continued = await stop({ active: true });
    expectNothingChecked(continued.text);
    expect(Object.keys(continued.answer)).toEqual(['systemMessage']);
    expectReason(String(continued.answer['systemMessage']), what, at);
    expect(String(continued.answer['systemMessage'])).toContain('usabl let this stop through without blocking again (continuation already active).');
  }

  // The same for a stop, and usabl check gives no verdict.
  async function expectRefused(what: string, at: string): Promise<void> {
    await expectStopRefused(what, at);

    const checked = await check();
    expect(checked.code, checked.out).toBe(4);
    expectNothingChecked(checked.out);
    expect(checked.out).toContain(why(what, at));
  }

  // The runs went on with no session, as they do when nobody saved one.
  async function expectSignedOut(): Promise<void> {
    const stopped = await stop();
    expect(state.scannedAs, stopped.text).toEqual(['nobody']);
    expect(String(stopped.answer['systemMessage'])).toMatch(/^No new accessibility barriers found by automated checks\./u);
    await expectCheckSignedOut();
  }

  async function expectCheckSignedOut(): Promise<void> {
    const checked = await check();
    expect(checked.code, checked.out).toBe(0);
    expect(state.scannedAs).toEqual(['nobody']);
  }

  // A git first on PATH that runs these shell lines, and then the real git.
  async function gitStandIn(lines: string): Promise<void> {
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const tools = join(h.base, 'tools');
    await mkdir(tools);
    await writeFile(join(tools, 'git'), `#!/bin/sh\n${lines}\nexec '${real}' "$@"\n`);
    await chmod(join(tools, 'git'), 0o755);
    vi.stubEnv('PATH', [tools, process.env['PATH'] ?? ''].join(delimiter));
  }

  async function sessionRow(): Promise<string> {
    const { out } = await h.run(h.project, ['doctor']);
    const lines = out.split('\n');
    const row = lines.findIndex((line) => line.includes('authenticated session'));
    return lines.slice(row, row + 2).join('\n');
  }

  beforeEach(async () => {
    state.env = {};
    // usabl doctor reads the real environment, and its session row differs in CI.
    vi.stubEnv('CI', undefined);
    h = await makeProjectLinks('usabl-session-place-');
    git(h.project, 'init', '-q', '-b', 'main');
    await h.put(h.project, {
      '.gitignore': '.usabl/\n',
      'usabl.config.json': `${JSON.stringify(config, null, 2)}\n`,
      'src/App.tsx': 'export const App = 1;\n',
    });
    git(h.project, 'add', '-A');
    git(h.project, 'commit', '-q', '-m', 'init');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await h.cleanup();
  });

  it('keeps the session through a checkout that commits nothing there, and finds the barrier signed in', async () => {
    await checkoutOver(async () => {});

    expect(sessionThere()).toBe(true);
    expect((await stop()).answer['decision']).toBe('block');
    expect(state.scannedAs).toEqual(['fake-account-a']);
    expect((await check()).code).toBe(1);
    expect(state.scannedAs).toEqual(['fake-account-a']);
  });

  describe.each(['.usabl', '.usabl/session'])('a file at %s', (at) => {
    it('stops every run when git put it in the place of a saved session', async () => {
      await checkoutOver(async () => h.put(h.project, { [at]: 'x\n' }));
      expect(sessionThere()).toBe(false);

      await expectRefused('a file', at);
    });

    it('stops every run when git does not track it', async () => {
      await changeScreen();
      await h.put(h.project, { [at]: 'x\n' });

      await expectRefused('a file', at);
    });

    it.each(['codex', 'cursor'] as const)('gives a %s stop the same answer', async (host) => {
      await checkoutOver(async () => h.put(h.project, { [at]: 'x\n' }));

      const blocked = await stop({ host });
      expectNothingChecked(blocked.text);
      expectReason(String(blocked.answer[host === 'cursor' ? 'followup_message' : 'reason']), 'a file', at);

      const continued = await stop({ host, active: true });
      expectNothingChecked(continued.text);
      expect(Object.keys(continued.answer)).toEqual(host === 'cursor' ? [] : ['systemMessage']);
      expect(continued.text).toContain(why('a file', at));
    });

    it('leaves a run that signs in with USABL_STORAGE_STATE as it is', async () => {
      await h.put(h.outside, { 'b.json': sessionOf('fake-account-b') });
      await checkoutOver(async () => h.put(h.project, { [at]: 'x\n' }));
      state.env = { USABL_STORAGE_STATE: join(h.outside, 'b.json') };

      expect(String((await stop()).answer['systemMessage'])).toMatch(/^No new accessibility barriers found by automated checks\./u);
      expect(state.scannedAs).toEqual(['fake-account-b']);
      expect((await check()).code).toBe(0);
      expect(state.scannedAs).toEqual(['fake-account-b']);
    });

    it('stops the hook with CI set too, and leaves usabl check in CI as it is', async () => {
      await checkoutOver(async () => h.put(h.project, { [at]: 'x\n' }));
      state.env = { CI: 'true' };

      await expectStopRefused('a file', at);
      await expectCheckSignedOut();
    });

    it('is named by usabl doctor, which does not say that a run scans signed out', async () => {
      await checkoutOver(async () => h.put(h.project, { [at]: 'x\n' }));

      const row = await sessionRow();

      expect(row).toContain('[drifted]');
      expect(row).toContain(`${why('a file', at)} Until it is removed, "usabl check" stops with no verdict.`);
      expect(row).not.toContain('signed out');
    });

    it('is not named by usabl doctor with CI set, where usabl check scans signed out', async () => {
      await checkoutOver(async () => h.put(h.project, { [at]: 'x\n' }));
      vi.stubEnv('CI', 'true');

      const row = await sessionRow();

      expect(row).toContain('[missing]');
      expect(row).toContain('usabl will scan signed out');
    });

    it('stops nothing once the person removes it with git rm, and a new session is used', async () => {
      await checkoutOver(async () => h.put(h.project, { [at]: 'x\n' }));
      git(h.project, 'rm', '-q', '--', at);

      await expectSignedOut();

      await saveSession();
      expect((await stop()).answer['decision']).toBe('block');
      expect(state.scannedAs).toEqual(['fake-account-a']);
    });
  });

  // Where a link in the project's main folder or in .usabl can lead. The project folder has a committed
  // file and no session.
  const targets = [
    { name: 'nowhere', target: () => join(h.project, 'gone') },
    { name: 'a folder in the project', target: () => join(h.project, 'cache') },
    { name: 'a folder out of the project', target: () => h.outside },
  ];

  // What a branch commits, on disk and not in git's index.
  const fromCommit = [
    { name: 'git restore', take: () => void git(h.project, 'restore', '--source=change', '.') },
    {
      name: 'git reset',
      take: () => {
        git(h.project, 'checkout', '-q', 'change');
        git(h.project, 'reset', '-q', 'main');
      },
    },
  ];

  describe.each(['.usabl', '.usabl/session'])('a link at %s that git tracks', (at) => {
    // One check of all the surfaces per target, after a real checkout.
    it.each(targets)('stops every run when git put it in the place of a saved session and it leads to $name', async ({ target }) => {
      await checkoutOver(async () => {
        await h.put(h.project, { 'cache/notes.txt': 'x\n' });
        await h.link(at, target());
      });
      expect(sessionThere()).toBe(false);

      await expectRefused('a symbolic link', at);
    });

    it('stops every run when it is staged and not committed', async () => {
      await changeScreen();
      await h.link(at, 'gone');
      git(h.project, 'add', '-f', '--', at);

      await expectRefused('a symbolic link', at);
    });

    it.each(['codex', 'cursor'] as const)('gives a %s stop the same answer', async (host) => {
      await checkoutOver(async () => h.link(at, 'gone'));

      const blocked = await stop({ host });
      expectNothingChecked(blocked.text);
      expectReason(String(blocked.answer[host === 'cursor' ? 'followup_message' : 'reason']), 'a symbolic link', at);

      const continued = await stop({ host, active: true });
      expectNothingChecked(continued.text);
      expect(Object.keys(continued.answer)).toEqual(host === 'cursor' ? [] : ['systemMessage']);
      expect(continued.text).toContain(why('a symbolic link', at));
    });

    it.each(targets)('stops the hook with CI set too when it leads to $name', async ({ target }) => {
      await checkoutOver(async () => {
        await h.put(h.project, { 'cache/notes.txt': 'x\n' });
        await h.link(at, target());
      });
      state.env = { CI: 'true' };

      await expectStopRefused('a symbolic link', at);
    });

    it('leaves a run that signs in with USABL_STORAGE_STATE as it is, and usabl check in CI', async () => {
      await h.put(h.outside, { 'b.json': sessionOf('fake-account-b') });
      await checkoutOver(async () => h.link(at, 'gone'));

      state.env = { CI: 'true' };
      await expectCheckSignedOut();

      state.env = { USABL_STORAGE_STATE: join(h.outside, 'b.json') };
      expect(String((await stop()).answer['systemMessage'])).toMatch(/^No new accessibility barriers found by automated checks\./u);
      expect(state.scannedAs).toEqual(['fake-account-b']);
      expect((await check()).code).toBe(0);
      expect(state.scannedAs).toEqual(['fake-account-b']);
    });

    it('is named by usabl doctor when it leads to a folder in the project', async () => {
      await checkoutOver(async () => {
        await h.put(h.project, { 'cache/notes.txt': 'x\n' });
        await h.link(at, join(h.project, 'cache'));
      });

      const row = await sessionRow();

      expect(row).toContain('[drifted]');
      expect(row).toContain(`${why('a symbolic link', at)} Until it is removed, "usabl check" stops with no verdict.`);
      expect(row).not.toContain('signed out');
    });

    it('stops nothing once the person removes it with git rm, and a new session is used', async () => {
      await checkoutOver(async () => h.link(at, 'gone'));
      git(h.project, 'rm', '-q', '--', at);

      await expectSignedOut();

      await saveSession();
      expect((await stop()).answer['decision']).toBe('block');
      expect(state.scannedAs).toEqual(['fake-account-a']);
    });
  });

  describe('a committed file below .usabl', () => {
    async function commitFileBelow(): Promise<void> {
      await checkoutOver(async () => h.put(h.project, { '.usabl/notes.txt': 'x\n' }));
    }

    it('leaves the saved session in place, and the session is used', async () => {
      await commitFileBelow();

      expect(sessionThere()).toBe(true);
      expect((await stop()).answer['decision']).toBe('block');
      expect(state.scannedAs).toEqual(['fake-account-a']);
      expect((await check()).code).toBe(1);
      expect(state.scannedAs).toEqual(['fake-account-a']);
    });

    it('stops nothing when there is no session', async () => {
      await commitFileBelow();
      await rm(join(h.project, '.usabl/session'), { recursive: true });

      await expectSignedOut();
    });
  });

  it('stops every run when a submodule at .usabl holds a link at its session folder', async () => {
    const library = join(h.base, 'library');
    await h.put(library, { 'README.md': 'x\n' });
    git(library, 'init', '-q', '-b', 'main');
    execFileSync('ln', ['-s', 'gone', join(library, 'session')]);
    git(library, 'add', '-A');
    git(library, 'commit', '-q', '-m', 'library');
    git(h.project, 'submodule', '--quiet', 'add', '-f', library, '.usabl');
    git(h.project, 'commit', '-q', '-m', 'submodule');
    await changeScreen();

    await expectRefused('a symbolic link', '.usabl/session');
  });

  it('says that usabl bypass works only where it does', async () => {
    await changeScreen();
    await h.put(h.project, { '.usabl': 'x\n' });
    await expect(h.run(h.project, ['bypass'])).rejects.toThrow();

    git(h.project, 'clean', '-q', '-fx', '--', '.usabl');
    await h.put(h.project, { '.usabl/session': 'x\n' });
    expect((await h.run(h.project, ['bypass'])).code).toBe(0);
    expect((await stop()).text).toContain('BYPASS consumed');
  });

  describe.each(['.usabl', '.usabl/session'])('a link at %s that is not in the index', (at) => {
    it.each([...targets, { name: 'a file', target: () => join(h.project, 'cache/notes.txt') }])(
      'stops every run when nobody committed it and it leads to $name',
      async ({ target }) => {
        await h.put(h.project, { 'cache/notes.txt': 'x\n' });
        git(h.project, 'add', '-A');
        git(h.project, 'commit', '-q', '-m', 'cache');
        await changeScreen();
        await h.link(at, target());

        await expectRefused('a symbolic link', at);
      },
    );

    it.each(fromCommit)('stops every run when $name put it in the place of a saved session', async ({ take }) => {
      await commitOnBranch(async () => h.link(at, 'gone'));
      await saveSession();
      take();
      await changeScreen();
      expect(sessionThere()).toBe(false);
      expect(git(h.project, 'ls-files', '--', at)).toBe('');

      await expectRefused('a symbolic link', at);
    });

    it('stops every run when a session is behind it', async () => {
      await h.put(h.project, { '.gitignore': '.usabl\ncache/\n' });
      git(h.project, 'commit', '-q', '-a', '-m', 'ignore');
      await changeScreen();
      await h.put(h.project, { 'cache/session/storage-state.json': sessionOf('fake-account-b') });
      await h.link(at, join(h.project, at === '.usabl' ? 'cache' : 'cache/session'));
      expect(sessionThere()).toBe(true);

      await expectRefused('a symbolic link', at);

      const row = await sessionRow();
      expect(row).toContain('[drifted]');
      expect(row).toContain(why('a symbolic link', at));
    });
  });

  describe('a link at the session file that leads nowhere', () => {
    const WHY =
      `usabl cannot look for a saved session, because a symbolic link that leads nowhere is at ${SESSION}. usabl keeps the session in a file there. ` +
      'If git put the symbolic link in place, it may have deleted a saved session to do so. ' +
      'Remove the symbolic link, with git rm if git tracks it. Then run usabl session again if a screen here needs a sign-in.';

    async function expectFileStopRefused(): Promise<void> {
      for (const active of [false, true]) {
        const result = await stop({ active });
        expectNothingChecked(result.text);
        const reason = String(result.answer[active ? 'systemMessage' : 'reason']);
        expect(reason, result.text).toContain(`NO PASS - usabl did not use the saved session at ${SESSION}, so it loaded no page`);
        expect(reason).toContain(`Why: ${WHY}`);
        expect(reason).toContain('Next: tell the user what needs to be removed');
        expect(reason).toContain('This clears when nothing is there, or a session file usabl can use.');
        expect(reason).not.toContain('Do not delete the file');
        expect(reason).toContain(LEVER);
      }
    }

    async function expectFileRefused(): Promise<void> {
      await expectFileStopRefused();
      const checked = await check();
      expect(checked.code, checked.out).toBe(4);
      expectNothingChecked(checked.out);
      expect(checked.out).toContain(WHY);
    }

    it('stops every run when git put it in the place of a saved session', async () => {
      await checkoutOver(async () => h.link(SESSION, 'gone.json'));
      expect(lstatSync(join(h.project, SESSION)).isSymbolicLink()).toBe(true);

      await expectFileRefused();
    });

    it.each(fromCommit)('stops every run when $name put it there and it is not in the index', async ({ take }) => {
      await commitOnBranch(async () => h.link(SESSION, 'gone.json'));
      await saveSession();
      take();
      await changeScreen();
      expect(git(h.project, 'ls-files', '--', SESSION)).toBe('');

      await expectFileRefused();
    });

    it.each(['gone.json', 'storage-state.json', '../../src/App.tsx/inner'])('stops every run when nobody committed it and it leads to %s', async (target) => {
      await changeScreen();
      await h.link(SESSION, target);

      await expectFileRefused();
    });

    it('stops the hook with CI set too, and leaves usabl check in CI as it is', async () => {
      await checkoutOver(async () => h.link(SESSION, 'gone.json'));
      state.env = { CI: 'true' };

      await expectFileStopRefused();
      await expectCheckSignedOut();
    });

    it('leaves a run that signs in with USABL_STORAGE_STATE as it is', async () => {
      await h.put(h.outside, { 'b.json': sessionOf('fake-account-b') });
      await checkoutOver(async () => h.link(SESSION, 'gone.json'));
      state.env = { USABL_STORAGE_STATE: join(h.outside, 'b.json') };

      expect(String((await stop()).answer['systemMessage'])).toMatch(/^No new accessibility barriers found by automated checks\./u);
      expect((await check()).code).toBe(0);
      expect(state.scannedAs).toEqual(['fake-account-b']);
    });
  });

  it('asks git nothing about the place of the session, with real folders, nothing, a file, or a link there', async () => {
    await changeScreen();
    const log = join(h.base, 'git.log');
    await gitStandIn(`printf '%s\\n' "$*" >> '${log}'`);
    // The questions both runs asked git about a path in .usabl that the session needs.
    const asked = async (): Promise<string[]> => {
      await rm(log, { force: true });
      await check();
      await stop();
      return (await readFile(log, 'utf8')).split('\n').filter((line) => / -- (\S*\/)?\.usabl(\/session(\/storage-state\.json)?)?$/u.test(line));
    };

    expect(await asked()).toEqual([]);
    await mkdir(join(h.project, '.usabl/session'), { recursive: true });
    expect(await asked()).toEqual([]);
    await h.link(SESSION, 'gone.json');
    expect(await asked()).toEqual([]);
    for (const at of ['.usabl/session', '.usabl']) {
      await rm(join(h.project, at), { recursive: true });
      await h.link(at, 'gone');
      expect(await asked()).toEqual([]);
      await rm(join(h.project, at));
      await h.put(h.project, { [at]: 'x\n' });
      expect(await asked()).toEqual([]);
    }

    // A real session file is still asked about, so the lines above look for the right commands.
    await rm(join(h.project, '.usabl'));
    await saveSession();
    expect(await asked()).toContain(`ls-files --error-unmatch -- ${SESSION}`);
  });
});
