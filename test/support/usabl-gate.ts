/**
 * Runs ci/usabl-gate.sh, the gate for a CI other than GitHub Actions, the way a CI step runs it:
 * `sh` with plain environment variables, in a checkout of a scratch git repository, against an
 * engine bundled from this source into a folder outside the checkout.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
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

async function writeAll(root: string, files: Record<string, string>): Promise<void> {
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
 * A repository whose main branch holds `base`, with refs/remotes/origin/main naming it as a fetch
 * from the server would, and a change branch, checked out, that commits `change` on top.
 */
export async function changeRepository(repo: string, base: Record<string, string>, change: Record<string, string>): Promise<Change> {
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  await writeAll(repo, base);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(repo, 'switch', '-q', '-c', 'change');
  await writeAll(repo, change);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'change');
  return { repo, base: git(repo, 'rev-parse', 'main'), head: git(repo, 'rev-parse', 'HEAD') };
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
 * Runs the script with `sh` in `cwd`. The environment holds only PATH, HOME, and the inputs, so
 * nothing from the test runner, such as a GIT_DIR, reaches git. A run that does not end inside
 * `limitMs` is stopped and reported, never left behind.
 */
export function runGate(cwd: string, inputs: Record<string, string>, args: string[] = [], limitMs = 150_000): Promise<GateRun> {
  const env: Record<string, string> = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: process.env['HOME'] ?? '/' };
  for (const name of ['PLAYWRIGHT_BROWSERS_PATH', 'LANG']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return new Promise((resolve) => {
    const child = spawn('sh', [GATE_SCRIPT, ...args], { cwd, env: { ...env, ...inputs }, stdio: ['ignore', 'pipe', 'pipe'] });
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
