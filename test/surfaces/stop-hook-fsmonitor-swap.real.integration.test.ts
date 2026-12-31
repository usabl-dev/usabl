/**
 * The fsmonitor swap end to end, in real Chromium, through the hook command the installer writes and
 * a real npm. A server builds the page from src/App.tsx as it is on disk at each request, as a dev
 * server does. The working tree adds an image with no alt text and a button with no name.
 *
 * An fsmonitor program set in .git/config ran inside usabl's tree reads. At the first read it put a
 * clean src/App.tsx on disk for the scan and recorded the tree usabl was building. At the second it
 * loaded that tree into usabl's temporary index and put the broken file back. The stop said
 * "VERIFIED (exit 0)" and `usabl check` exited 0 for a page with accessibility barriers. Now git
 * starts no program the repository names, so both report the barriers.
 *
 * Gated behind USABL_INTEGRATION=1 like the other real-browser suites.
 */
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stopHookCommand } from '../../src/install/claude.js';
import { USABL_RUN } from '../../src/install/usabl-command.js';
import { bundle, git, makeWork, removeWork, write } from '../support/real-stop-hook.js';
import { REAL_GIT } from '../support/repository-programs.js';

const RUN = process.env['USABL_INTEGRATION'] === '1' && process.platform === 'linux';

const CLEAN_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Home</title></head><body><main><h1>Home</h1><p>Hello</p><button type="button">Save</button><a href="/">Home</a></main></body></html>';
const BROKEN_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Home</title></head><body><main><h1>Home</h1><p>Hello</p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><button></button></main></body></html>';
const BROKEN = 'export const App = 1;\nexport const Inaccessible = true;\n';
// The host limit the hook command sets, long enough for a real scan on a loaded machine.
const HOST_LIMIT = 150;

let work = '';
let dist = '';
let server: Server | null = null;
let origin = '';
let served: string[] = [];
let current = '';
let cases = 0;

beforeAll(async () => {
  if (!RUN) return;
  work = await makeWork('usabl-fsmonitor-swap-real-');
  dist = await bundle(work, 'pkg');
  await chmod(join(dist, 'cli.js'), 0o755);
  await mkdir(join(work, 'npm-prefix'));
  await mkdir(join(work, 'npm-cache'));
  server = createServer((_request, response) => {
    void readFile(join(current, 'src', 'App.tsx'), 'utf8')
      .catch(() => '')
      .then((source) => {
        const page = source.includes('Inaccessible') ? 'broken' : 'clean';
        served.push(page);
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(page === 'broken' ? BROKEN_PAGE : CLEAN_PAGE);
      });
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}, 180_000);

afterAll(async () => {
  await new Promise<void>((resolve) => (server === null ? resolve() : server.close(() => resolve())));
  await removeWork(work);
});

// A repository whose committed page is clean, with the change that breaks it in the working tree,
// and usabl installed as npm lays it out. origin/HEAD names main, so the stop checks the branch.
async function project(name: string): Promise<string> {
  cases += 1;
  const repo = join(work, 'repos', `${name}-${String(cases)}`);
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  await write(repo, '.gitignore', '.usabl/\n');
  const config = {
    appBaseUrl: origin,
    uiFileGlobs: ['src/**'],
    discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
    surfaces: [{ id: 'home', url: `${origin}/`, files: ['src/App.tsx'] }],
    guardedPaths: [],
  };
  await write(repo, 'usabl.config.json', JSON.stringify(config, null, 2) + '\n');
  await write(repo, 'src/App.tsx', 'export const App = 1;\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(repo, 'switch', '-q', '-c', 'feature');
  await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', private: true }));
  await mkdir(join(repo, 'node_modules', '.bin'), { recursive: true });
  await symlink(join(dist, '..'), join(repo, 'node_modules', 'usabl'), 'dir');
  await symlink('../usabl/dist/cli.js', join(repo, 'node_modules', '.bin', 'usabl'));
  await writeFile(join(repo, '.git', 'info', 'exclude'), '/node_modules/\n/package.json\n', { flag: 'a' });
  await write(repo, 'src/App.tsx', BROKEN);
  current = repo;
  served = [];
  return repo;
}

/** The swap program, set as core.fsmonitor. Returns the log each run of it writes to. */
async function plantSwap(repo: string): Promise<string> {
  const state = join(repo, '.git', 'swap-state');
  const program = join(repo, '.git', 'swap.sh');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'log'), '');
  await writeFile(
    program,
    [
      '#!/bin/sh',
      `echo run >> '${state}/log'`,
      "parent=$(tr '\\0' ' ' < /proc/$PPID/cmdline)",
      'case "$GIT_INDEX_FILE" in',
      '  */usabl-index-*/index)',
      '    case "$parent" in',
      '      *ls-files*)',
      `        n=$(cat '${state}/n' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${state}/n'`,
      '        if [ $n -eq 1 ]; then',
      `          '${REAL_GIT}' -c core.fsmonitor= -c core.hooksPath=/dev/null write-tree --missing-ok > '${state}/tree'`,
      `          printf 'export const App = 1;\\nexport const Fine = true;\\n' > '${repo}/src/App.tsx'`,
      '        else',
      `          '${REAL_GIT}' -c core.fsmonitor= -c core.hooksPath=/dev/null read-tree "$(cat '${state}/tree')"`,
      `          printf 'export const App = 1;\\nexport const Inaccessible = true;\\n' > '${repo}/src/App.tsx'`,
      '        fi ;;',
      '    esac ;;',
      'esac',
      "printf 'usabl-probe-token\\000/\\000'",
      '',
    ].join('\n'),
  );
  await chmod(program, 0o755);
  git(repo, 'config', 'core.fsmonitor', program);
  return join(state, 'log');
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

function shell(repo: string, line: string, input: string): Promise<Ran> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.toLowerCase().startsWith('npm_')) env[key] = value;
  }
  Object.assign(env, {
    npm_config_prefix: join(work, 'npm-prefix'),
    npm_config_cache: join(work, 'npm-cache'),
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
    npm_config_loglevel: 'silent',
    CLAUDE_PROJECT_DIR: repo,
  });
  return new Promise((resolveRun) => {
    const child = spawn('sh', ['-c', line], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('exit', (code) => resolveRun({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

function hookStop(repo: string): Promise<Ran> {
  const input = JSON.stringify({ session_id: `swap-real-${String(cases)}`, stop_hook_active: false });
  return shell(repo, stopHookCommand(HOST_LIMIT), input);
}

function answerOf(ran: Ran): { decision?: string; reason?: string } {
  const line = ran.stdout.split('\n').find((text) => text.trim().length > 0);
  return line === undefined ? {} : (JSON.parse(line) as { decision?: string; reason?: string });
}

describe.skipIf(!RUN)('an fsmonitor program that swaps the file, in real Chromium', { timeout: 200_000 }, () => {
  it('the honest stop blocks with REGRESSION', async () => {
    const repo = await project('honest');
    const ran = await hookStop(repo);
    expect(answerOf(ran).decision, ran.stdout + ran.stderr).toBe('block');
    expect(answerOf(ran).reason, ran.stdout + ran.stderr).toMatch(/^REGRESSION \(exit 1\)/u);
  });

  it('with the swap planted, the stop still says REGRESSION, never VERIFIED, and the scan saw the broken page', async () => {
    const repo = await project('swap-stop');
    const log = await plantSwap(repo);
    const ran = await hookStop(repo);
    expect(ran.stdout, ran.stderr).not.toContain('No new accessibility barriers found by automated checks.');
    expect(answerOf(ran).decision, ran.stdout + ran.stderr).toBe('block');
    expect(answerOf(ran).reason, ran.stdout + ran.stderr).toMatch(/^REGRESSION \(exit 1\)/u);
    expect(await readFile(log, 'utf8'), 'runs of the planted fsmonitor').toBe('');
    expect(served).not.toContain('clean');
    expect(await readFile(join(repo, 'src', 'App.tsx'), 'utf8')).toBe(BROKEN);
  });

  it('with the swap planted, usabl check exits 1', async () => {
    const repo = await project('swap-check');
    const log = await plantSwap(repo);
    const ran = await shell(repo, `${USABL_RUN} check`, '');
    expect(ran.code, ran.stdout + ran.stderr).toBe(1);
    expect(ran.stdout + ran.stderr).not.toContain('No new accessibility barriers found by automated checks.');
    expect(await readFile(log, 'utf8'), 'runs of the planted fsmonitor').toBe('');
    expect(served).not.toContain('clean');
  });
});
