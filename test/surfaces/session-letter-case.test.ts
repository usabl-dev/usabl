/**
 * A saved session that git tracks under a name in another letter case. macOS and Windows read
 * .USABL/session/storage-state.json and .usabl/session/storage-state.json as one file by default, and git
 * keeps the name as it was committed. A session git tracks is the repository's and not the person's own.
 * So every command that asks git about the session gets the same answer for such a name: git tracks it.
 *
 * Real git in a temporary folder, the real session read, and the real check, baseline, doctor, session and
 * Stop hook code. The check runner is a stand-in for the app: account A sees a page with one accessibility
 * barrier, and any other session sees a clean page. So the result shows which session a run used.
 *
 * The file system is a stand-in too. usabl reads .GIT to see whether letter case counts, so the project is
 * a linked worktree, whose .git is a file, with a hard link to it at .GIT. git ignores that second name, or
 * usabl would see a file that changes while it checks. The committed session is on disk under the name
 * usabl uses, as such a file system would find it.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, link, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Draft, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps, makeFakePage } from '../../src/deps/fakes.js';
import { gitIgnoreState } from '../../src/deps/session.js';
import { runSession } from '../../src/session/index.js';
import { memoryPinStore } from '../support/memory-pin-store.js';
import { makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({
  // Who the browser of each scan was signed in as, or 'nobody'.
  scannedAs: [] as string[],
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
        env: {},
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
const COMMITTED = '.USABL/session/storage-state.json';
// The long s, which such a file system reads as s, and git's own case matching does not.
const LONG_S = `.u${String.fromCodePoint(0x17f)}abl/session/storage-state.json`;
const sessionOf = (account: string): string =>
  JSON.stringify({
    cookies: [{ name: 'sid', value: account, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
    origins: [],
  });

// The reason every command gives. It holds only fixed text, so never the name git holds.
const TRACKED =
  `git already tracks ${SESSION} under a name in another letter case, and this file system reads both names as one file, so the session in it would be committed. ` +
  `Run git rm --cached ":(icase)${SESSION}", commit the removal, and sign in again with usabl session. ` +
  'If git says that no file matches, go to the top folder of the repository, list the names git holds with git -c core.quotepath=off ls-files, ' +
  `and find the one that ends with ${SESSION} in another letter case. Run git rm --cached with that name in that folder, commit the removal, and sign in again with usabl session.`;

describe('a saved session git tracks under another letter case', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;
  let tree: string;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  }

  // A checkout of a branch that commits `files`, with this session on disk and a change to the screen.
  async function checkoutOf(files: Record<string, string>, session: string | null): Promise<void> {
    git(h.project, 'switch', '-q', '-c', 'change');
    await h.put(h.project, files);
    git(h.project, 'add', '-fA');
    git(h.project, 'commit', '-q', '--allow-empty', '-m', 'change');
    git(h.project, 'switch', '-q', 'main');
    git(h.project, 'worktree', 'add', '-q', tree, 'change');
    await link(join(tree, '.git'), join(tree, '.GIT'));
    for (const file of Object.keys(files)) await rm(join(tree, file.split('/')[0] ?? file), { recursive: true });
    if (session !== null) {
      await h.put(tree, { [SESSION]: session });
      await chmod(join(tree, SESSION), 0o600);
    }
    await h.put(tree, { 'src/App.tsx': 'export const App = 2;\n' });
  }

  // Runs a command as the installed one does: a refusal leaves main() as an error, and its message is
  // printed with the exit code for it.
  async function run(...args: string[]): Promise<{ code: number; out: string }> {
    state.scannedAs = [];
    const { exitCodeForUncaught } = await import('../../src/cli.js');
    return h.run(tree, args).catch((err: unknown) => ({ code: exitCodeForUncaught(err), out: (err as Error).message }));
  }

  async function stop(): Promise<Record<string, unknown>> {
    state.scannedAs = [];
    let stdout = '';
    await runStopHookFromStdin(JSON.stringify({ session_id: 'letter-case', stop_hook_active: false }), {
      ...makeStopHookRunnerPorts({ startDir: tree, env: {} }),
      pins: memoryPinStore(),
      stdoutWrite: async (text: string) => {
        stdout += text;
      },
      stderrWrite: async () => {},
    });
    return JSON.parse(stdout) as Record<string, unknown>;
  }

  async function sessionRow(): Promise<string> {
    const lines = (await run('doctor')).out.split('\n');
    const row = lines.findIndex((line) => line.includes('authenticated session'));
    return lines.slice(row, row + 2).join('\n');
  }

  // No page was loaded, nothing says verified, and nothing prints the name git holds or the session.
  function expectNothingChecked(text: string): void {
    expect(state.scannedAs, text).toEqual([]);
    expect(text).not.toMatch(/\bverified\b|No new accessibility barriers found by automated checks\./iu);
    expect(text).not.toContain('.USABL');
    expect(text).not.toContain('fake-account');
    expect(existsSync(join(tree, '.usabl/receipt.json'))).toBe(false);
  }

  beforeEach(async () => {
    h = await makeProjectLinks('usabl-letter-case-');
    tree = join(h.base, 'tree');
    git(h.project, 'init', '-q', '-b', 'main');
    await h.put(h.project, {
      '.gitignore': '.usabl/\n/.GIT\n',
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

  it('leaves the session of a person as it is when git tracks none', async () => {
    await checkoutOf({}, sessionOf('fake-account-a'));

    const checked = await run('check');

    expect(state.scannedAs).toEqual(['fake-account-a']);
    expect(checked.code, checked.out).toBe(1);
    // The stand-in changes nothing the check compares, so the barrier is the only result.
    expect(checked.out).not.toContain('gap');
    expect((await stop())['decision']).toBe('block');
    expect(state.scannedAs).toEqual(['fake-account-a']);
    expect(await sessionRow()).toContain('git cannot commit it');
  });

  it.each([COMMITTED, '.usabl/Session/storage-state.json', LONG_S])('gives no verdict from usabl check when git tracks %s', async (name) => {
    await checkoutOf({ [name]: sessionOf('fake-account-b') }, sessionOf('fake-account-b'));

    const checked = await run('check');

    expectNothingChecked(checked.out);
    expect(checked.code, checked.out).toBe(4);
    expect(checked.out).toBe(`usabl will not use the saved session: ${TRACKED}`);
  });

  it('gives the same reason from usabl baseline, and writes no floor', async () => {
    await checkoutOf({ [COMMITTED]: sessionOf('fake-account-b') }, sessionOf('fake-account-b'));

    const baseline = await run('baseline');

    expectNothingChecked(baseline.out);
    expect(baseline.code, baseline.out).toBe(4);
    expect(baseline.out).toContain(TRACKED);
    expect(existsSync(join(tree, '.usabl-evidence.json'))).toBe(false);
  });

  it('blocks a stop with the same reason', async () => {
    await checkoutOf({ [COMMITTED]: sessionOf('fake-account-b') }, sessionOf('fake-account-b'));

    const answer = await stop();

    expectNothingChecked(JSON.stringify(answer));
    expect(answer['decision']).toBe('block');
    expect(String(answer['reason'])).toContain(`Why: usabl will not use the saved session: ${TRACKED}`);
  });

  it('is named by usabl doctor with the same reason', async () => {
    await checkoutOf({ [COMMITTED]: sessionOf('fake-account-b') }, sessionOf('fake-account-b'));

    const row = await sessionRow();

    expect(row).toContain('drifted');
    expect(row).toContain(TRACKED);
    expect(row).not.toContain('git cannot commit it');
    expect(row).not.toContain('.USABL');
  });

  it('is named by usabl doctor when USABL_STORAGE_STATE names it, without its path', async () => {
    await checkoutOf({ [COMMITTED]: sessionOf('fake-account-b') }, sessionOf('fake-account-b'));
    vi.stubEnv('USABL_STORAGE_STATE', join(tree, SESSION));

    const row = await sessionRow();

    expect(row).toContain('drifted');
    // A run refuses a tracked file with nothing to compare it with, and doctor gives that refusal alone.
    expect(row).toContain('usabl will not use the session file USABL_STORAGE_STATE names: git tracks it, or a link on its path, and usabl found no commit on the trusted branch to compare it with.');
    expect(row).not.toContain(tree);
    expect(row).not.toContain('git cannot commit it');
  });

  it.each([
    { when: 'before it opens a browser', during: false },
    { when: 'at the save, when git tracks the file by then', during: true },
  ])('is not written over by usabl session, $when', async ({ during }) => {
    await checkoutOf({ [COMMITTED]: sessionOf('fake-account-b') }, sessionOf('fake-account-b'));
    if (during) git(tree, 'rm', '-q', '--cached', '--', COMMITTED);
    const lines: string[] = [];
    let opened = 0;

    const code = await runSession({
      cwd: tree,
      configPath: 'usabl.config.json',
      loadConfig: async () => config,
      gitIgnoreState,
      openBrowser: async () => {
        opened += 1;
        return {
          page: null,
          storageState: async () => JSON.parse(sessionOf('fake-account-a')) as unknown,
          whenClosed: () => new Promise(() => {}),
          close: async () => {},
        };
      },
      waitForConfirmation: async () => {
        git(tree, 'reset', '-q');
        return 'confirmed';
      },
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
    });

    // The file git tracks does not hold the person's session.
    expect(await readFile(join(tree, SESSION), 'utf8')).toBe(sessionOf('fake-account-b'));
    expect(code).toBe(2);
    expect(opened).toBe(during ? 1 : 0);
    expect(lines.at(-1)).toBe(
      during ? `usabl: nothing was saved. ${TRACKED}` : `usabl: no browser was opened, because a session cannot be saved here. ${TRACKED}`,
    );
  });

  it('names a step that works, and the session is used after it', async () => {
    await checkoutOf({ [COMMITTED]: sessionOf('fake-account-b') }, sessionOf('fake-account-b'));
    const step = /Run (git rm --cached [^,]*), commit the removal/u.exec((await run('check')).out)?.[1] ?? 'false';

    // As a person types it in a shell. The step for the usual name finds nothing here.
    expect(() => execFileSync('sh', ['-c', `git rm --cached ${SESSION}`], { cwd: tree, stdio: 'ignore' })).toThrow();
    expect(execFileSync('sh', ['-c', step], { cwd: tree, encoding: 'utf8' })).toBe(`rm '${COMMITTED}'\n`);
    git(tree, 'commit', '-q', '-m', 'remove');
    await h.put(tree, { [SESSION]: sessionOf('fake-account-a') });

    const checked = await run('check');

    expect(state.scannedAs, checked.out).toEqual(['fake-account-a']);
    expect(checked.code).toBe(1);
  });

  it('names a step that works for a name git does not match without regard to case', async () => {
    await checkoutOf({ [LONG_S]: sessionOf('fake-account-b') }, sessionOf('fake-account-b'));
    expect((await run('check')).out).toContain(TRACKED);

    expect(() => execFileSync('sh', ['-c', `git rm --cached ":(icase)${SESSION}"`], { cwd: tree, stdio: 'ignore' })).toThrow();
    const list = /names git holds with (git .* ls-files),/u.exec(TRACKED)?.[1] ?? 'false';
    expect(execFileSync('sh', ['-c', list], { cwd: tree, encoding: 'utf8' }).split('\n')).toContain(LONG_S);
    // Without the setting git prints the name in an escaped form, which git rm does not find.
    expect(execFileSync('sh', ['-c', 'git ls-files'], { cwd: tree, encoding: 'utf8' })).not.toContain(LONG_S);
    execFileSync('sh', ['-c', `git rm -q --cached "${LONG_S}"`], { cwd: tree });

    const checked = await run('check');
    expect(checked.out).not.toContain('git already tracks');
    expect(state.scannedAs, checked.out).toEqual(['fake-account-b']);
  });
});
