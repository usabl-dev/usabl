/**
 * The session file `usabl session` saves, and how a run picks it up.
 *
 * The file is a credential. A run loads it only when git ignores it, so a session can never ride
 * into a commit, a pull request, or a CI checkout, and no message ever carries what is in it. The
 * fixture values are low entropy on purpose (SECRETPOISON), because CI scans the whole history for
 * secrets and a real-looking token would trip it.
 */
import { execFile } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SESSION_STATE_PATH,
  SavedSessionRefused,
  STORAGE_STATE_ENV_VAR,
  gitIgnoreState,
  resolveStorageStatePath,
  sessionIgnoreProblem,
  type GitIgnoreState,
} from '../../src/deps/session.js';

const execFileAsync = promisify(execFile);
const NOW_MS = Date.UTC(2026, 9, 29);
const LIVE_STATE = JSON.stringify({
  cookies: [{ name: 'sid', value: 'SECRETPOISON', domain: '127.0.0.1', path: '/', expires: -1 }],
  origins: [],
});
const EXPIRED_STATE = JSON.stringify({
  cookies: [{ name: 'sid', value: 'SECRETPOISON', domain: '127.0.0.1', path: '/', expires: NOW_MS / 1000 - 60 }],
  origins: [],
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function workspace(state: string | null, mode = 0o600): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'usabl-session-file-'));
  dirs.push(dir);
  if (state !== null) {
    await mkdir(join(dir, '.usabl', 'session'), { recursive: true });
    await writeFile(join(dir, SESSION_STATE_PATH), state);
    await chmod(join(dir, SESSION_STATE_PATH), mode);
  }
  return dir;
}

function resolveIn(
  cwd: string,
  ignore: GitIgnoreState,
  extra: { env?: Record<string, string>; warnings?: string[]; trustedRef?: string } = {},
): Promise<string | null> {
  return resolveStorageStatePath({
    env: extra.env ?? {},
    now: NOW_MS,
    cwd,
    ...(extra.trustedRef === undefined ? {} : { trustedRef: extra.trustedRef }),
    gitIgnoreState: async () => ignore,
    warn: (line) => extra.warnings?.push(line),
  });
}

describe('the saved session file', () => {
  it('is loaded when it exists and git ignores it', async () => {
    const cwd = await workspace(LIVE_STATE);
    await expect(resolveIn(cwd, 'ignored')).resolves.toBe(join(cwd, SESSION_STATE_PATH));
  });

  it('is not looked for when there is none, so the run scans signed out as before', async () => {
    const cwd = await workspace(null);
    await expect(resolveIn(cwd, 'ignored')).resolves.toBeNull();
  });

  it('gives way to USABL_STORAGE_STATE, which the operator named on purpose', async () => {
    const cwd = await workspace(LIVE_STATE);
    const other = join(cwd, 'other-state.json');
    await writeFile(other, LIVE_STATE);
    await expect(resolveIn(cwd, 'not-ignored', { env: { [STORAGE_STATE_ENV_VAR]: other } })).resolves.toBe(other);
  });

  it('stops the run when git would commit it, and says what to add to .gitignore', async () => {
    const cwd = await workspace(LIVE_STATE);
    const failure = resolveIn(cwd, 'not-ignored');
    await expect(failure).rejects.toThrow(SESSION_STATE_PATH);
    await expect(failure).rejects.toThrow('.usabl/');
    await expect(failure).rejects.toThrow('.gitignore');
    await expect(failure).rejects.not.toThrow('SECRETPOISON');
  });

  it('stops the run when git already tracks it, and names the command that untracks it', async () => {
    const cwd = await workspace(LIVE_STATE);
    const failure = resolveIn(cwd, 'tracked');
    await expect(failure).rejects.toThrow(`git rm --cached ${SESSION_STATE_PATH}`);
    await expect(failure).rejects.not.toThrow('SECRETPOISON');
  });

  it('stops the run when usabl cannot ask git, rather than load a file git might commit', async () => {
    const cwd = await workspace(LIVE_STATE);
    await expect(resolveIn(cwd, 'unknown')).rejects.toThrow(/could not confirm/i);
  });

  it('stops the run on an expired session and names the command that saves a new one', async () => {
    const cwd = await workspace(EXPIRED_STATE);
    const failure = resolveIn(cwd, 'ignored');
    await expect(failure).rejects.toThrow('usabl session');
    await expect(failure).rejects.not.toThrow('SECRETPOISON');
  });

  it('stops the run on a file that is not JSON without quoting it', async () => {
    const cwd = await workspace('sid=SECRETPOISON');
    const failure = resolveIn(cwd, 'ignored');
    await expect(failure).rejects.toThrow(/not JSON/);
    await expect(failure).rejects.not.toThrow('SECRETPOISON');
  });

  // The Stop hook blocks on this error and lets a stop go on after any other, so the type decides.
  // The error still prints as "Error: " and its message, as before.
  it.each(['tracked', 'tracked-other-case', 'not-ignored', 'unknown'] as const)('is refused with its own error when git answers %s', async (state) => {
    const cwd = await workspace(LIVE_STATE);
    const error: unknown = await resolveIn(cwd, state).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SavedSessionRefused);
    expect((error as SavedSessionRefused).refusal).toBe(state);
    expect(String(error)).toMatch(/^Error: usabl will not use the saved session: /);
  });

  it('is refused with its own error when usabl cannot read it', async () => {
    const cwd = await workspace(null);
    await mkdir(join(cwd, SESSION_STATE_PATH), { recursive: true });
    const error: unknown = await resolveIn(cwd, 'ignored').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SavedSessionRefused);
    expect(String(error)).toMatch(/^Error: usabl cannot read the saved session at /);
  });

  it.each([
    ['expired', EXPIRED_STATE],
    ['not JSON', 'sid=SECRETPOISON'],
  ])('raises a plain error when it is %s, because it is the person\'s own', async (_name, state) => {
    const cwd = await workspace(state);
    const error: unknown = await resolveIn(cwd, 'ignored').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SavedSessionRefused);
  });

  it.each(['gone.json', 'storage-state.json', '../../notes.txt/inner'])('is refused when it is a link that leads nowhere, to %s, whoever made it', async (target) => {
    const cwd = await workspace(null);
    await mkdir(join(cwd, '.usabl', 'session'), { recursive: true });
    await writeFile(join(cwd, 'notes.txt'), 'x');
    await symlink(target, join(cwd, SESSION_STATE_PATH));
    for (const state of ['ignored', 'tracked', 'not-ignored', 'unknown'] as const) {
      const error: unknown = await resolveIn(cwd, state).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(SavedSessionRefused);
      expect((error as SavedSessionRefused).refusal).toBe('dead-link');
      expect(String(error)).toContain(`a symbolic link that leads nowhere is at ${SESSION_STATE_PATH}.`);
      expect(String(error)).not.toContain('inner');
    }
    await expect(resolveIn(cwd, 'ignored', { trustedRef: 'main' })).resolves.toBeNull();
    await expect(resolveIn(cwd, 'ignored', { env: { CI: 'true' } })).resolves.toBeNull();
  });

  it('is loaded when it is a link to a session file, and git ignores the link', async () => {
    const cwd = await workspace(null);
    await mkdir(join(cwd, '.usabl', 'session'), { recursive: true });
    await writeFile(join(cwd, 'state.json'), LIVE_STATE, { mode: 0o600 });
    await symlink('../../state.json', join(cwd, SESSION_STATE_PATH));
    await expect(resolveIn(cwd, 'ignored')).resolves.toBe(join(cwd, SESSION_STATE_PATH));
  });

  it.each(['.usabl', '.usabl/session'])('is refused when a link is at %s with a session behind it, whatever git says', async (path) => {
    const cwd = await workspace(null);
    await mkdir(join(cwd, 'cache', 'session'), { recursive: true });
    await writeFile(join(cwd, 'cache', 'session', 'storage-state.json'), LIVE_STATE, { mode: 0o600 });
    if (path === '.usabl/session') await mkdir(join(cwd, '.usabl'));
    await symlink(join(cwd, path === '.usabl' ? 'cache' : 'cache/session'), join(cwd, path));
    for (const state of ['ignored', 'tracked', 'not-ignored', 'unknown'] as const) {
      const error: unknown = await resolveIn(cwd, state).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(SavedSessionRefused);
      expect((error as SavedSessionRefused).refusal).toBe('not-a-folder');
      expect(String(error)).toContain(`a symbolic link is at ${path}.`);
    }
  });

  it.each(['.usabl', '.usabl/session'])('is refused with its own error when a file is at %s, whatever git says', async (path) => {
    const cwd = await workspace(null);
    await mkdir(join(cwd, path, '..'), { recursive: true });
    await writeFile(join(cwd, path), 'SECRETPOISON');
    for (const state of ['ignored', 'tracked', 'not-ignored', 'unknown'] as const) {
      const error: unknown = await resolveIn(cwd, state).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(SavedSessionRefused);
      expect((error as SavedSessionRefused).refusal).toBe('not-a-folder');
      expect(String(error)).toContain(`a file is at ${path}.`);
      expect(String(error)).not.toContain('SECRETPOISON');
    }
    // These runs never use a saved session, so nothing about it stops them. A stop is never such a run.
    await expect(resolveIn(cwd, 'ignored', { trustedRef: 'main' })).resolves.toBeNull();
    await expect(resolveIn(cwd, 'ignored', { env: { CI: 'true' } })).resolves.toBeNull();
    const stop: unknown = await resolveStorageStatePath({ env: { CI: 'true' }, now: NOW_MS, cwd, strictSavedSession: true }).catch((err: unknown) => err);
    expect((stop as SavedSessionRefused).refusal).toBe('not-a-folder');
  });

  it('warns, with the fix, when other users on the machine can read it', async () => {
    const cwd = await workspace(LIVE_STATE, 0o644);
    const warnings: string[] = [];
    await expect(resolveIn(cwd, 'ignored', { warnings })).resolves.toBe(join(cwd, SESSION_STATE_PATH));
    expect(warnings.join('\n')).toContain(`chmod 600 ${SESSION_STATE_PATH}`);
    expect(warnings.join('\n')).not.toContain('SECRETPOISON');
  });
});

describe('the saved session file in a gated run', () => {
  // In a pull request run, the code under review starts the app before the trusted judge scans it,
  // so a file in the checkout can have been written by that code. Only the variable, which the
  // trusted workflow sets from a secret, may sign the judge in.
  it('is never loaded when a trusted ref is set, and the run says so once', async () => {
    const cwd = await workspace(LIVE_STATE);
    const warnings: string[] = [];
    await expect(resolveIn(cwd, 'ignored', { warnings, trustedRef: 'main' })).resolves.toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('trusted ref');
    expect(warnings[0]).toContain(STORAGE_STATE_ENV_VAR);
    expect(warnings[0]).not.toContain('SECRETPOISON');
  });

  it('is never loaded in CI, and the run says so once', async () => {
    const cwd = await workspace(LIVE_STATE);
    const warnings: string[] = [];
    await expect(resolveIn(cwd, 'ignored', { warnings, env: { CI: 'true' } })).resolves.toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('CI');
    expect(warnings[0]).toContain(STORAGE_STATE_ENV_VAR);
    expect(warnings[0]).not.toContain('SECRETPOISON');
  });

  it('is not judged at all in a gated run, so a tracked file neither signs in nor stops the run', async () => {
    const cwd = await workspace(LIVE_STATE);
    await expect(resolveIn(cwd, 'tracked', { env: { CI: '1' } })).resolves.toBeNull();
    await expect(resolveIn(cwd, 'not-ignored', { trustedRef: 'origin/main' })).resolves.toBeNull();
  });

  it('says nothing when there is no saved file to skip', async () => {
    const cwd = await workspace(null);
    const warnings: string[] = [];
    await expect(resolveIn(cwd, 'ignored', { warnings, trustedRef: 'main', env: { CI: 'true' } })).resolves.toBeNull();
    expect(warnings).toEqual([]);
  });

  it('still uses USABL_STORAGE_STATE, which the trusted workflow sets', async () => {
    const cwd = await workspace(LIVE_STATE);
    const other = join(cwd, 'other-state.json');
    await writeFile(other, LIVE_STATE);
    const warnings: string[] = [];
    await expect(
      resolveIn(cwd, 'ignored', { warnings, trustedRef: 'main', env: { CI: 'true', [STORAGE_STATE_ENV_VAR]: other } }),
    ).resolves.toBe(other);
    expect(warnings).toEqual([]);
  });

  it('is loaded as before when CI is unset, empty, or false and no trusted ref is set', async () => {
    const cwd = await workspace(LIVE_STATE);
    for (const env of [{}, { CI: '' }, { CI: 'false' }, { CI: '0' }]) {
      await expect(resolveIn(cwd, 'ignored', { env })).resolves.toBe(join(cwd, SESSION_STATE_PATH));
    }
  });
});

describe('gitIgnoreState', () => {
  async function repo(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'usabl-ignore-'));
    dirs.push(dir);
    await execFileAsync('git', ['init', '--quiet'], { cwd: dir });
    return dir;
  }

  it('tells ignored, not ignored, tracked, outside, and not a repository apart', async () => {
    const dir = await repo();
    expect(await gitIgnoreState(dir, SESSION_STATE_PATH)).toBe('not-ignored');

    await writeFile(join(dir, '.gitignore'), '.usabl/\n');
    expect(await gitIgnoreState(dir, SESSION_STATE_PATH)).toBe('ignored');

    await mkdir(join(dir, '.usabl', 'session'), { recursive: true });
    await writeFile(join(dir, SESSION_STATE_PATH), '{}');
    await execFileAsync('git', ['add', '--force', SESSION_STATE_PATH], { cwd: dir });
    expect(await gitIgnoreState(dir, SESSION_STATE_PATH)).toBe('tracked');

    const elsewhere = await mkdtemp(join(tmpdir(), 'usabl-outside-'));
    dirs.push(elsewhere);
    expect(await gitIgnoreState(dir, join(elsewhere, 'state.json'))).toBe('outside');
    expect(await gitIgnoreState(elsewhere, 'state.json')).toBe('unknown');
  });

  // A repository with a commit of these files, checked out in a linked worktree. Its .git is a file, so a
  // hard link gives it a second name, as a file system that ignores letter case answers for .GIT.
  async function worktree(files: string[], options: { ignoresCase: boolean }): Promise<string> {
    const dir = await repo();
    await writeFile(join(dir, '.gitignore'), '.usabl/\n');
    for (const file of files) {
      await mkdir(join(dir, file, '..'), { recursive: true });
      await writeFile(join(dir, file), '{}');
    }
    await execFileAsync('git', ['add', '--force', '--all'], { cwd: dir });
    await execFileAsync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'init'], { cwd: dir });
    const tree = join(dir, '..', `${basename(dir)}-tree`);
    dirs.push(tree);
    await execFileAsync('git', ['worktree', 'add', '--quiet', '--detach', tree], { cwd: dir });
    if (options.ignoresCase) await link(join(tree, '.git'), join(tree, '.GIT'));
    return tree;
  }

  it('finds a file git tracks under a name in another letter case, where the file system ignores case', async () => {
    const tree = await worktree(['.USABL/session/storage-state.json', 'web/.usabl/Session/storage-state.json'], { ignoresCase: true });
    await mkdir(join(tree, 'other'));
    expect(await gitIgnoreState(tree, SESSION_STATE_PATH)).toBe('tracked-other-case');
    expect(await gitIgnoreState(join(tree, 'web'), SESSION_STATE_PATH)).toBe('tracked-other-case');
    // The path of the file the variable names is a full one.
    expect(await gitIgnoreState(tree, join(tree, 'web', SESSION_STATE_PATH))).toBe('tracked-other-case');
    expect(await gitIgnoreState(join(tree, 'other'), SESSION_STATE_PATH)).toBe('ignored');
  });

  it('names a step that works when the package folder itself differs in letter case', async () => {
    const held = 'Web/.USABL/session/storage-state.json';
    const tree = await worktree([held], { ignoresCase: true });
    // The person works in web, which such a file system reads as Web.
    const web = join(tree, 'web');
    await mkdir(web);
    expect(await gitIgnoreState(web, SESSION_STATE_PATH)).toBe('tracked-other-case');
    const message = sessionIgnoreProblem('tracked-other-case', SESSION_STATE_PATH) ?? '';
    const first = /Run (git rm --cached [^,]*), commit/u.exec(message)?.[1] ?? '';
    const list = /names git holds with (git .* ls-files),/u.exec(message)?.[1] ?? '';
    expect(first).toContain(':(icase)');

    // git compares the folder a command runs in letter by letter, so the first step finds nothing.
    await expect(execFileAsync('sh', ['-c', first], { cwd: web })).rejects.toThrow('did not match any files');
    expect((await execFileAsync('sh', ['-c', list || 'false'], { cwd: tree })).stdout.split('\n')).toContain(held);
    await execFileAsync('sh', ['-c', `git rm -q --cached "${held}"`], { cwd: tree });

    expect(await gitIgnoreState(web, SESSION_STATE_PATH)).toBe('ignored');
  });

  it('leaves two names that differ in letter case apart where the file system keeps case', async () => {
    const tree = await worktree(['.USABL/session/storage-state.json'], { ignoresCase: false });
    expect(await gitIgnoreState(tree, SESSION_STATE_PATH)).toBe('ignored');
  });

  it('says that a file git tracks under both names is tracked, so the step for the usual name comes first', async () => {
    const tree = await worktree(['.USABL/session/storage-state.json', SESSION_STATE_PATH], { ignoresCase: true });
    expect(await gitIgnoreState(tree, SESSION_STATE_PATH)).toBe('tracked');
  });

  it('gives no answer, never ignored, when git lists no names or another repository at .usabl holds the file', async () => {
    const dir = await repo();
    await writeFile(join(dir, '.gitignore'), '.usabl/\n');
    await mkdir(join(dir, '.usabl', 'session'), { recursive: true });
    await writeFile(join(dir, SESSION_STATE_PATH), '{}');
    expect(await gitIgnoreState(dir, SESSION_STATE_PATH)).toBe('ignored');

    // A git first on PATH that fails when it is asked for the names in its index, and is the real git for
    // everything else.
    const real = (await execFileAsync('sh', ['-c', 'command -v git'])).stdout.trim();
    const tools = await mkdtemp(join(tmpdir(), 'usabl-tools-'));
    dirs.push(tools);
    await writeFile(join(tools, 'git'), `#!/bin/sh\ncase "$*" in *--cached*) exit 128;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    vi.stubEnv('PATH', [tools, process.env['PATH'] ?? ''].join(delimiter));
    try {
      expect(await gitIgnoreState(dir, SESSION_STATE_PATH)).toBe('unknown');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await gitIgnoreState(dir, SESSION_STATE_PATH)).toBe('ignored');

    // The same answer as for a submodule there.
    const inner = join(dir, '.usabl');
    await execFileAsync('git', ['init', '--quiet'], { cwd: inner });
    expect(await gitIgnoreState(dir, SESSION_STATE_PATH)).toBe('ignored');
    await execFileAsync('git', ['add', '--force', '--all'], { cwd: inner });
    expect(await gitIgnoreState(dir, SESSION_STATE_PATH)).toBe('unknown');
  });
});

describe('sessionIgnoreProblem', () => {
  it('names a step for a name in another letter case that works, and prints only fixed text', () => {
    expect(sessionIgnoreProblem('tracked-other-case', SESSION_STATE_PATH)).toBe(
      `git already tracks ${SESSION_STATE_PATH} under a name in another letter case, and this file system reads both names as one file, so the session in it would be committed. ` +
        `Run git rm --cached ":(icase)${SESSION_STATE_PATH}", commit the removal, and sign in again with usabl session. ` +
        'If git says that no file matches, go to the top folder of the repository, list the names git holds with git -c core.quotepath=off ls-files, ' +
        `and find the one that ends with ${SESSION_STATE_PATH} in another letter case. Run git rm --cached with that name in that folder, commit the removal, and sign in again with usabl session.`,
    );
  });

  it('says each reason git may have given no answer', () => {
    expect(sessionIgnoreProblem('unknown', SESSION_STATE_PATH)).toBe(
      `usabl could not confirm that git ignores ${SESSION_STATE_PATH}: this folder is not a git repository, git is not installed, or git failed, took too long, or gave no clear answer. ` +
        'usabl keeps a session file only where git ignores it. Run usabl from the repository root. If it says this again there, run git status to see whether git works.',
    );
  });
});
