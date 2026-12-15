/**
 * Runs ci/usabl-gate.sh, the gate for a CI other than GitHub Actions, the way a CI step runs it:
 * `sh` with plain environment variables, in a checkout of a scratch git repository, against an
 * engine bundled from this source into a folder outside the checkout.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { ROOT } from './real-stop-hook.js';

/** The script under test, as the engine's repository holds it. */
export const GATE_SCRIPT = join(ROOT, 'ci', 'usabl-gate.sh');

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@usabl.invalid', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** File contents by path: text, or bytes for a file such as a compiled library. */
export type Files = Record<string, string | Uint8Array>;

async function writeAll(root: string, files: Files): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
}

export interface Change {
  repo: string;
  base: string;
  head: string;
}

/**
 * Writes `files` into the checkout, makes each path in `executable` a program, and commits every
 * change on the branch that is checked out. Returns the new commit.
 */
export async function commitFiles(repo: string, files: Files, executable: readonly string[] = []): Promise<string> {
  await writeAll(repo, files);
  for (const path of executable) {
    await chmod(join(repo, path), 0o755);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'commit');
  return git(repo, 'rev-parse', 'HEAD');
}

/**
 * A repository whose main branch holds `base`, with refs/remotes/origin/main naming it as a fetch
 * from the server would, and a change branch, checked out, that commits `change` on top. Each path
 * in `executable` is committed as a program.
 */
export async function changeRepository(
  repo: string,
  base: Files,
  change: Files,
  executable: readonly string[] = [],
): Promise<Change> {
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  const baseCommit = await commitFiles(repo, base);
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(repo, 'switch', '-q', '-c', 'change');
  const head = await commitFiles(repo, change, executable);
  return { repo, base: baseCommit, head };
}

/** A tar archive of `dir`, packed the way the generated build-app job packs a build. */
export function packBuild(dir: string, archive: string): string {
  execFileSync('tar', ['--create', '--exclude=./.usabl', '--file', archive, '--directory', dir, '.'], { stdio: 'ignore' });
  return createHash('sha256').update(readFileSync(archive)).digest('hex');
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address !== null && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export interface GateRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs the script with `sh`, or the shell given, in `cwd`. The environment holds only PATH, HOME,
 * and the inputs, so nothing from the test runner, such as a GIT_DIR, reaches git. An input named
 * PATH or HOME replaces the runner's. A run that does not end inside `limitMs` is stopped and
 * reported, never left behind.
 */
export function runGate(
  cwd: string,
  inputs: Record<string, string>,
  args: string[] = [],
  limitMs = 150_000,
  shell = 'sh',
): Promise<GateRun> {
  const env: Record<string, string> = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: process.env['HOME'] ?? '/' };
  for (const name of ['PLAYWRIGHT_BROWSERS_PATH', 'LANG']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return new Promise((resolve) => {
    const child = spawn(shell, [GATE_SCRIPT, ...args], { cwd, env: { ...env, ...inputs }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      stderr += `\n[the test stopped the script after ${String(limitMs)} ms]`;
      child.kill('SIGTERM');
    }, limitMs);
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}
