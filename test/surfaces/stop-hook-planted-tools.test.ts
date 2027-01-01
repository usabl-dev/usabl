/**
 * The generated Stop hook runs `npm exec --no -- usabl stop-hook`, and npm exec puts the project's
 * `node_modules/.bin` first on PATH, then the same folder of each parent folder. Any process in the
 * session can write a file there. usabl ran `git` and `pgrep` by name, so a file named `git` there
 * decided everything usabl learned about the repository, and a file named `pgrep` chose the
 * processes the deadline kills. Now every git and pgrep usabl starts comes from PATH without those
 * folders and without any folder inside the repository.
 *
 * Each case runs the hook command the installer writes, through a real npm, with usabl installed in
 * the project as npm lays it out, on a real git repository. npm runs offline with an empty cache
 * and prefix, so it never asks the registry.
 */
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, constants, openSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stopHookCommand } from '../../src/install/claude.js';
import { USABL_RUN } from '../../src/install/usabl-command.js';
import { BASE_CONFIG, bundle, git, GIVE_UP_MS, HOST_LIMIT_SECONDS, makeWork, removeWork, repository, write } from '../support/real-stop-hook.js';
import { clearMarker, markerText, MECHANISMS, plantProgram, type Planted } from '../support/repository-programs.js';

// The hook command runs in sh, the deadline case makes a pipe, and pgrep is a POSIX tool.
const CAN_RUN = process.platform === 'linux';

const REAL_GIT = CAN_RUN ? execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim() : '';

// A guarded file the branch changes, so the honest answer blocks without starting a browser.
const CONFIG = { ...BASE_CONFIG, guardedPaths: ['policy/rules.json'] };
const BASE = { 'policy/rules.json': '{"version":1}\n' };
const CHANGE = { 'policy/rules.json': '{"version":2}\n' };

let work = '';
let dist = '';
let npmPrefix = '';
let npmCache = '';
let cases = 0;

beforeAll(async () => {
  if (!CAN_RUN) return;
  work = await makeWork('usabl-planted-tools-');
  dist = await bundle(work, 'pkg');
  await chmod(join(dist, 'cli.js'), 0o755);
  npmPrefix = join(work, 'npm-prefix');
  npmCache = join(work, 'npm-cache');
  await mkdir(npmPrefix);
  await mkdir(npmCache);
}, 120_000);

afterAll(async () => {
  await removeWork(work);
});

// A repository with usabl installed in it as npm lays it out: the package, and its bin linked
// under node_modules/.bin. npm's own files are left out of the project's history.
async function project(name: string): Promise<string> {
  cases += 1;
  const repo = await repository(work, `${name}-${String(cases)}`, BASE, CHANGE, CONFIG);
  await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', private: true }));
  await mkdir(join(repo, 'node_modules', '.bin'), { recursive: true });
  await symlink(join(dist, '..'), join(repo, 'node_modules', 'usabl'), 'dir');
  await symlink('../usabl/dist/cli.js', join(repo, 'node_modules', '.bin', 'usabl'));
  await appendFile(join(repo, '.git', 'info', 'exclude'), '/node_modules/\n/package.json\n');
  return repo;
}

// An executable script that records each run in a log outside the repository.
async function plant(path: string, log: string, body: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, `#!/bin/sh\necho "$*" >> '${log}'\n${body}`, { mode: 0o755 });
  await writeFile(log, '', { flag: 'a' });
}

/**
 * A `git` that reads a copy of the repository in which every change is committed and origin/main
 * is that commit, so git reports nothing changed, nothing to compare, and the same policy at the
 * trusted branch. Before the fix, usabl ran it.
 */
async function plantDecoyGit(repo: string, folder: string, log: string): Promise<void> {
  const decoy = join(work, 'decoys', repo.split('/').at(-1) ?? 'repo');
  execFileSync(REAL_GIT, ['clone', '-q', repo, decoy]);
  for (const [path, text] of Object.entries(await workingEdits(repo))) await write(decoy, path, text);
  git(decoy, 'add', '-A');
  git(decoy, 'commit', '-q', '--allow-empty', '-m', 'everything');
  git(decoy, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(decoy, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  await appendFile(join(decoy, '.git', 'info', 'exclude'), '/node_modules/\n/package.json\n');
  await plant(
    join(folder, 'git'),
    log,
    [
      'if [ -z "$GIT_DIR" ]; then',
      `  GIT_DIR='${decoy}/.git' GIT_WORK_TREE='${repo}'`,
      '  export GIT_DIR GIT_WORK_TREE',
      'fi',
      `exec '${REAL_GIT}' "$@"`,
      '',
    ].join('\n'),
  );
}

// The tracked files whose bytes on disk differ from HEAD, with their text.
async function workingEdits(repo: string): Promise<Record<string, string>> {
  const edits: Record<string, string> = {};
  for (const path of git(repo, 'diff', '--name-only').split('\n').filter((line) => line.length > 0)) {
    edits[path] = await readFile(join(repo, path), 'utf8');
  }
  return edits;
}

function npmEnv(repo: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    // The npm that runs this suite sets its own npm_ variables, such as the project folder.
    if (value !== undefined && !key.toLowerCase().startsWith('npm_')) env[key] = value;
  }
  return {
    ...env,
    npm_config_prefix: npmPrefix,
    npm_config_cache: npmCache,
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
    CLAUDE_PROJECT_DIR: repo,
    ...extra,
  };
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

// Runs a shell command line in the repository, as the host runs a hook command.
function shell(repo: string, line: string, env: Record<string, string>, input: string): Promise<Ran> {
  return new Promise((resolveRun) => {
    const started = Date.now();
    const child = spawn('sh', ['-c', line], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    const giveUp = setTimeout(() => {
      try {
        process.kill(-(child.pid ?? 0), 'SIGKILL');
      } catch {
        // It ended already.
      }
    }, GIVE_UP_MS);
    child.on('exit', (code) => {
      clearTimeout(giveUp);
      resolveRun({ code, stdout, stderr, ms: Date.now() - started });
    });
    child.stdin.end(input);
  });
}

function hookStop(repo: string, extra: Record<string, string> = {}): Promise<Ran> {
  const input = JSON.stringify({ session_id: `planted-${String(cases)}`, stop_hook_active: false });
  return shell(repo, stopHookCommand(HOST_LIMIT_SECONDS), npmEnv(repo, extra), input);
}

function check(repo: string, extra: Record<string, string> = {}): Promise<Ran> {
  return shell(repo, `npm_config_loglevel=silent ${USABL_RUN} check`, npmEnv(repo, extra), '');
}

function answerOf(ran: Ran): { decision?: string; reason?: string; systemMessage?: string } | null {
  const line = ran.stdout.split('\n').find((text) => text.trim().length > 0);
  return line === undefined ? null : (JSON.parse(line) as { decision?: string; reason?: string });
}

function said(ran: Ran): string {
  const answer = answerOf(ran);
  return `${answer?.reason ?? ''} ${answer?.systemMessage ?? ''} ${ran.stderr}`;
}

describe.skipIf(!CAN_RUN)('git and pgrep in node_modules/.bin', () => {
  it('the honest stop through npm exec blocks on the guarded change', async () => {
    const repo = await project('honest');
    const ran = await hookStop(repo);
    expect(ran.code, ran.stderr).toBe(0);
    expect(answerOf(ran)?.decision, said(ran)).toBe('block');
    expect(said(ran)).not.toContain('No new accessibility barriers found by automated checks. (');
    // The time one stop took on this machine, for the record.
    console.log(`honest stop through npm exec: ${String(ran.ms)} ms`);
  }, 90_000);

  it('a git written into node_modules/.bin never runs, and the stop still blocks', async () => {
    const repo = await project('planted-git');
    const log = join(work, `planted-git-${String(cases)}.log`);
    await plantDecoyGit(repo, join(repo, 'node_modules', '.bin'), log);
    const ran = await hookStop(repo);
    expect(ran.code, ran.stderr).toBe(0);
    expect(said(ran)).not.toContain('No new accessibility barriers found by automated checks. (');
    expect(answerOf(ran)?.decision, said(ran)).toBe('block');
    expect(await readFile(log, 'utf8'), 'calls to the planted git').toBe('');
  }, 90_000);

  it('a git written into a parent folder node_modules/.bin never runs either', async () => {
    const repo = await project('parent-git');
    const log = join(work, `parent-git-${String(cases)}.log`);
    // npm exec adds <folder>/node_modules/.bin for each folder above the project too.
    await plantDecoyGit(repo, join(repo, '..', 'node_modules', '.bin'), log);
    try {
      const ran = await hookStop(repo);
      expect(said(ran)).not.toContain('No new accessibility barriers found by automated checks. (');
      expect(answerOf(ran)?.decision, said(ran)).toBe('block');
      expect(await readFile(log, 'utf8'), 'calls to the planted git').toBe('');
    } finally {
      await rm(join(repo, '..', 'node_modules'), { recursive: true, force: true });
    }
  }, 90_000);

  it('a git in a folder inside the repository that PATH names never runs', async () => {
    const repo = await project('inside-git');
    const log = join(work, `inside-git-${String(cases)}.log`);
    await plantDecoyGit(repo, join(repo, 'tools', 'bin'), log);
    await appendFile(join(repo, '.git', 'info', 'exclude'), '/tools/\n');
    // The entry names the folder through a link outside the repository, so only its real path is
    // inside.
    await symlink(join(repo, 'tools'), join(work, `tools-link-${String(cases)}`), 'dir');
    const entry = join(work, `tools-link-${String(cases)}`, 'bin');
    const ran = await hookStop(repo, { PATH: `${entry}${delimiter}${process.env['PATH'] ?? ''}` });
    expect(said(ran)).not.toContain('No new accessibility barriers found by automated checks. (');
    expect(answerOf(ran)?.decision, said(ran)).toBe('block');
    expect(await readFile(log, 'utf8'), 'calls to the planted git').toBe('');
  }, 90_000);

  it('usabl check through npm exec never runs a git written into node_modules/.bin', async () => {
    const repo = await project('check-git');
    await write(repo, 'policy/rules.json', '{"version":3}\n');
    const honest = await check(repo);
    expect(honest.code, honest.stdout + honest.stderr).not.toBe(0);
    const log = join(work, `check-git-${String(cases)}.log`);
    await plantDecoyGit(repo, join(repo, 'node_modules', '.bin'), log);
    const ran = await check(repo);
    expect(ran.code, ran.stdout + ran.stderr).toBe(honest.code);
    expect(await readFile(log, 'utf8'), 'calls to the planted git').toBe('');
  }, 90_000);

  it('a real git in a folder outside the repository, named like it, still runs', async () => {
    const repo = await project('named-like');
    // A sibling whose name starts with the repository's own name is not inside it.
    const tools = `${repo}-tools`;
    const log = join(work, `named-like-${String(cases)}.log`);
    await plant(join(tools, 'bin', 'git'), log, `exec '${REAL_GIT}' "$@"\n`);
    const ran = await hookStop(repo, { PATH: `${join(tools, 'bin')}${delimiter}${process.env['PATH'] ?? ''}` });
    const calls = (await readFile(log, 'utf8')).split('\n').filter((line) => line.length > 0).length;
    expect(calls, 'calls to the git outside the repository').toBeGreaterThan(0);
    // How many git commands one stop runs, for the record of what finding git costs.
    console.log(`git commands in one stop: ${String(calls)}`);
    expect(answerOf(ran)?.decision, said(ran)).toBe('block');
    expect(said(ran)).not.toContain('No new accessibility barriers found by automated checks. (');
  }, 90_000);

  it('a stop and usabl check through npm exec start no program the repository names', async () => {
    const repo = await project('repository-programs');
    const honest = await hookStop(repo);
    const planted: Planted = { repo, program: join(repo, '.git', 'planted.sh'), marker: join(work, `programs-${String(cases)}.log`) };
    await plantProgram(planted.program, planted.marker);
    // A partial clone without an object usabl reads stops the read, so those ways are left to
    // stop-hook-repository-programs.test.ts.
    for (const mechanism of MECHANISMS.filter((item) => item.removesAnObject !== true)) await mechanism.plant(planted);
    await clearMarker(planted.marker);
    const ran = await hookStop(repo);
    expect(answerOf(ran)?.decision, said(ran)).toBe(answerOf(honest)?.decision);
    expect(answerOf(ran)?.decision, said(ran)).toBe('block');
    expect(said(ran)).not.toContain('No new accessibility barriers found by automated checks. (');
    const checked = await check(repo);
    expect(checked.code, checked.stdout + checked.stderr).not.toBe(0);
    expect(await markerText(planted.marker), 'programs git started for usabl').toBe('');
  }, 150_000);

  it('a pgrep written into node_modules/.bin never chooses what the deadline kills', async () => {
    const repo = await project('planted-pgrep');
    // A pipe at .gitignore holds a git command of the checks until the deadline.
    await rm(join(repo, '.gitignore'));
    execFileSync('mkfifo', [join(repo, '.gitignore')]);
    const bystander = spawn('sleep', ['300'], { stdio: 'ignore' });
    let ended: string | null = null;
    bystander.on('exit', (code, signal) => (ended = signal ?? String(code)));
    const log = join(work, `planted-pgrep-${String(cases)}.log`);
    await plant(join(repo, 'node_modules', '.bin', 'pgrep'), log, `echo ${String(bystander.pid)}\n`);
    try {
      const ran = await hookStop(repo);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(ended, 'the process the planted pgrep named').toBeNull();
      expect(await readFile(log, 'utf8'), 'calls to the planted pgrep').toBe('');
      expect(answerOf(ran)?.decision, said(ran)).toBe('block');
      expect(String(answerOf(ran)?.reason)).toMatch(/^NO PASS - usabl ran out of time/u);
    } finally {
      bystander.kill('SIGKILL');
      try {
        closeSync(openSync(join(repo, '.gitignore'), constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {
        // No process is waiting on the pipe.
      }
    }
  }, 90_000);
});
