/**
 * Every git and pgrep usabl runs is found on PATH without the folders a process in the session can
 * write through npm or the project: each node_modules/.bin folder, each folder inside the
 * repository, and the current folder. The rest of PATH keeps its order.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitProcess, trustedProcess, trustedToolPath } from '../../src/deps/git-environment.js';
import { HOOK_NAMES } from '../support/hook-names.js';

const POSIX = process.platform !== 'win32';

let work = '';
let repo = '';

beforeEach(async () => {
  work = await realpath(await mkdtemp(join(tmpdir(), 'usabl-tool-path-')));
  repo = join(work, 'app');
  await mkdir(join(repo, '.git'), { recursive: true });
  await mkdir(join(repo, 'src', 'deep'), { recursive: true });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(work, { recursive: true, force: true });
});

async function tool(folder: string, name: string): Promise<string> {
  await mkdir(folder, { recursive: true });
  const path = join(folder, name);
  await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return path;
}

describe('trustedToolPath', () => {
  it('drops every node_modules/.bin folder and keeps the rest in order', () => {
    const entries = [
      join(repo, 'node_modules', '.bin'),
      join(work, 'node_modules', '.bin'),
      '/usr/local/bin',
      '/opt/node_modules/.bin',
      '/usr/bin',
      '/opt/node_modules/.bin/',
      '/bin',
    ];
    expect(trustedToolPath(entries.join(delimiter), [repo])).toEqual(['/usr/local/bin', '/usr/bin', '/bin']);
  });

  it('drops empty and relative entries, which name the folder a process runs in', () => {
    const value = ['', '/usr/bin', '.', 'bin', './node', '/bin', ''].join(delimiter);
    expect(trustedToolPath(value, [repo])).toEqual(['/usr/bin', '/bin']);
  });

  it('drops entries inside the repository found above a subfolder, before git runs', () => {
    const value = [join(repo, 'bin'), join(repo, 'src', 'tools'), join(repo), '/usr/bin'].join(delimiter);
    expect(trustedToolPath(value, [join(repo, 'src', 'deep')])).toEqual(['/usr/bin']);
  });

  it('drops entries inside the current folder when no repository is above it', async () => {
    const plain = join(work, 'plain');
    await mkdir(join(plain, 'bin'), { recursive: true });
    expect(trustedToolPath([join(plain, 'bin'), '/usr/bin'].join(delimiter), [plain])).toEqual(['/usr/bin']);
  });

  it.runIf(POSIX)('reads each entry by its real path, so a link or .. cannot name a folder inside from outside', async () => {
    await mkdir(join(repo, 'tools', 'bin'), { recursive: true });
    await symlink(join(repo, 'tools'), join(work, 'tools-link'), 'dir');
    // A link to a folder that does not exist yet is read through as well.
    await symlink(join(repo, 'later'), join(work, 'later-link'), 'dir');
    await symlink(join(repo, 'node_modules'), join(work, 'modules-link'), 'dir');
    const value = [
      join(work, 'tools-link', 'bin'),
      join(work, 'later-link', 'bin'),
      `${work}/other/../app/bin`,
      join(work, 'modules-link', '.bin'),
      '/usr/bin',
    ].join(delimiter);
    expect(trustedToolPath(value, [repo])).toEqual(['/usr/bin']);
  });

  it.runIf(POSIX)('reads a link before the .. that follows it, as the kernel does', async () => {
    // repo/lnk names repo/a/b, so repo/lnk/../../x is repo/x to the kernel, inside the repository.
    // Folding the .. first reads it as work/x, outside.
    await mkdir(join(repo, 'a', 'b'), { recursive: true });
    await mkdir(join(repo, 'x'), { recursive: true });
    await symlink(join(repo, 'a', 'b'), join(repo, 'lnk'), 'dir');
    const value = [`${repo}/lnk/../../x`, '/usr/bin'].join(delimiter);
    expect(trustedToolPath(value, [repo])).toEqual(['/usr/bin']);
  });

  it.runIf(POSIX)('reads a link outside the repository before a .. into it, and keeps an honest .. outside', async () => {
    // work/out names repo/src/deep, so work/out/.. is repo/src.
    await symlink(join(repo, 'src', 'deep'), join(work, 'out'), 'dir');
    await mkdir(join(work, 'tools', 'bin'), { recursive: true });
    const value = [`${work}/out/..`, `${work}/tools/bin/../bin`, '/usr/bin'].join(delimiter);
    expect(trustedToolPath(value, [repo])).toEqual([`${work}/tools/bin/../bin`, '/usr/bin']);
  });

  it('keeps a folder outside the repository whose name starts with the repository name', () => {
    const value = [`${repo}-tools/bin`, join(work, 'app.old', 'bin'), join(work, 'node_modules', 'bin')].join(delimiter);
    expect(trustedToolPath(value, [repo])).toEqual([`${repo}-tools/bin`, join(work, 'app.old', 'bin'), join(work, 'node_modules', 'bin')]);
  });

  it('splits on the delimiter it is given, so a Windows PATH keeps its drive letters whole', () => {
    // The default is path.delimiter: a colon here, a semicolon on Windows.
    expect(trustedToolPath(['/usr/bin', '/bin'].join(delimiter), [repo])).toEqual(['/usr/bin', '/bin']);
    expect(trustedToolPath(`/usr/bin;${join(repo, 'node_modules', '.bin')};/bin`, [repo], ';')).toEqual(['/usr/bin', '/bin']);
    // Split on a colon, a Windows entry falls apart into pieces that are not absolute.
    expect(trustedToolPath('C:\\Git\\cmd', [repo], ';')).toEqual(POSIX ? [] : ['C:\\Git\\cmd']);
  });
});

describe.runIf(POSIX)('trustedProcess', () => {
  it('finds git in the first kept folder and passes the same PATH to git', async () => {
    const planted = join(repo, 'node_modules', '.bin');
    await tool(planted, 'git');
    const kept = join(work, 'system', 'bin');
    const git = await tool(kept, 'git');
    vi.stubEnv('PATH', [planted, kept, '/usr/bin'].join(delimiter));
    vi.stubEnv('GIT_DIR', join(work, 'decoy'));
    const found = gitProcess(repo);
    expect(found.file).toBe(git);
    expect(found.env['PATH']).toBe([kept, '/usr/bin'].join(delimiter));
    expect(found.env['GIT_DIR']).toBeUndefined();
  });

  it('fails as a missing git when only a dropped folder holds git, and never falls back to it', async () => {
    const planted = join(repo, 'node_modules', '.bin');
    await tool(planted, 'git');
    await tool(join(repo, 'bin'), 'git');
    vi.stubEnv('PATH', [planted, join(repo, 'bin'), join(work, 'empty')].join(delimiter));
    expect(() => gitProcess(repo)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => trustedProcess('pgrep', [repo])).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  it('passes over a file in a kept folder that is a link into the repository', async () => {
    const planted = await tool(join(repo, 'tools'), 'git');
    const linked = join(work, 'linked');
    await mkdir(linked);
    await symlink(planted, join(linked, 'git'));
    const kept = join(work, 'system', 'bin');
    const git = await tool(kept, 'git');
    vi.stubEnv('PATH', [linked, kept].join(delimiter));
    expect(gitProcess(repo).file).toBe(git);
  });

  it('skips a file that cannot run', async () => {
    const plain = join(work, 'plain');
    await mkdir(plain);
    await writeFile(join(plain, 'pgrep'), 'not a program\n', { mode: 0o644 });
    await mkdir(join(work, 'folder-named', 'pgrep'), { recursive: true });
    const kept = join(work, 'system', 'bin');
    const pgrep = await tool(kept, 'pgrep');
    vi.stubEnv('PATH', [plain, join(work, 'folder-named'), kept].join(delimiter));
    expect(trustedProcess('pgrep', [repo]).file).toBe(pgrep);
  });

  it('gives git the settings that turn off every program the repository names, over the host settings', async () => {
    const kept = join(work, 'system', 'bin');
    await tool(kept, 'git');
    vi.stubEnv('PATH', kept);
    vi.stubEnv('GIT_CONFIG_PARAMETERS', "'core.fsmonitor=/tmp/host-monitor'");
    vi.stubEnv('GIT_PAGER', 'less');
    const env = gitProcess(repo).env;
    const settings = env['GIT_CONFIG_PARAMETERS'] ?? '';
    expect(settings).not.toContain('host-monitor');
    for (const setting of ["'core.fsmonitor='", "'core.hooksPath=/dev/null'", "'gc.auto=0'", "'maintenance.auto=false'"]) {
      expect(settings).toContain(setting);
    }
    // Every hook name in the test list is turned off in config, and no other.
    const hooks = [...settings.matchAll(/'hook\.([a-z0-9-]+)\.enabled=false'/gu)].map((match) => match[1]).sort();
    expect(hooks).toEqual([...HOOK_NAMES].sort());
    expect({ protocol: env['GIT_ALLOW_PROTOCOL'], lazy: env['GIT_NO_LAZY_FETCH'], pager: env['GIT_PAGER'], editor: env['GIT_EDITOR'] }).toEqual({
      protocol: 'none',
      lazy: '1',
      pager: 'cat',
      editor: ':',
    });
    // pgrep gets none of them.
    await tool(kept, 'pgrep');
    expect(trustedProcess('pgrep', [repo]).env['GIT_CONFIG_PARAMETERS']).toBeUndefined();
  });

  it('turns off only hook names the git here knows', () => {
    for (const name of HOOK_NAMES) {
      const listed = spawnSync('git', ['hook', 'list', name], { cwd: work, encoding: 'utf8' });
      expect(listed.stderr, name).not.toMatch(/unknown hook/u);
    }
  });

  it('reads PATH again for each command', async () => {
    const first = await tool(join(work, 'first'), 'git');
    vi.stubEnv('PATH', join(work, 'first'));
    expect(gitProcess(repo).file).toBe(first);
    const second = await tool(join(work, 'second'), 'git');
    vi.stubEnv('PATH', join(work, 'second'));
    expect(gitProcess(repo).file).toBe(second);
  });
});

/**
 * The switch that keeps git from running a hook set in config. A hook set with
 * hook.<friendly-name>.command runs even with core.hooksPath=/dev/null, so usabl sets
 * hook.<event>.enabled=false for every hook event, and git turns off every hook for an event set
 * that way, whatever its friendly name. git learned hooks set in config in 2.54, and this test
 * settles the switch for the git it runs on: the git in CI's check job on every run.
 */
describe.runIf(POSIX)('the hook switch', () => {
  // Plain git, as a person runs it: no git setting or variable from the host.
  const plainEnvironment = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.startsWith('GIT_')) env[key] = value;
    }
    return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  };

  // Writes an index and moves a ref, which runs the post-index-change and reference-transaction
  // hooks. Exit codes do not matter, only what git starts.
  const writeIndexAndRef = (file: string, env: NodeJS.ProcessEnv): void => {
    const run = (args: string[]): void => {
      spawnSync(file, args, { cwd: repo, env: { ...env, GIT_INDEX_FILE: join(repo, '.git', 'switch-index') }, stdio: 'ignore', timeout: 30_000 });
    };
    run(['read-tree', 'HEAD']);
    run(['update-ref', 'refs/usabl-switch', 'HEAD']);
  };

  it('stops a hook set in config under a friendly name, for every hook event', async ({ skip }) => {
    const plain = plainEnvironment();
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, env: plain, encoding: 'utf8' }).trim();
    // The folder beforeEach makes holds an empty .git folder, which is no repository.
    await rm(repo, { recursive: true, force: true });
    await mkdir(repo);
    const version = git('version');
    git('init', '-q', '-b', 'main');
    await writeFile(join(repo, 'App.tsx'), 'export const App = 1;\n');
    git('add', '-A');
    git('-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'init');
    const marker = join(work, 'hook.log');
    const program = join(work, 'hook.sh');
    await writeFile(program, `#!/bin/sh\necho "$*" >> '${marker}'\nexit 0\n`, { mode: 0o755 });
    git('config', 'hook.planted.command', `${program} config-hook`);
    for (const name of HOOK_NAMES) git('config', '--add', 'hook.planted.event', name);

    await writeFile(marker, '');
    writeIndexAndRef('git', plain);
    if ((await readFile(marker, 'utf8')) === '') {
      skip(`${version} ran no hook set in config for plain git, so the switch has nothing to stop here. git runs hooks set in config from 2.54.`);
    }

    await writeFile(marker, '');
    const usabl = gitProcess(repo);
    writeIndexAndRef(usabl.file, usabl.env);
    expect(await readFile(marker, 'utf8'), `hooks set in config that ${version} ran for usabl`).toBe('');
  });
});
