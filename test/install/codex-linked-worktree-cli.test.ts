/**
 * usabl install --codex and usabl doctor, run through main() in a real linked Git worktree. The
 * plan and doctor tests pass the worktree probe by hand. These prove that the CLI passes the real
 * probe to both commands, so the installer's note and the doctor row both see the worktree.
 *
 * The test's own git commands read no Git settings of the developer: GIT_CONFIG_GLOBAL and
 * GIT_CONFIG_SYSTEM name an empty file, the template folder is empty, and the identity is set
 * with -c. Doctor reads the branch rule with gh, so a gh that logs and fails sits first on PATH.
 */
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli.js';
import { CODEX_HOOKS_PATH, CODEX_STOP_HOOK_COMMAND } from '../../src/install/codex.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

// The sandbox probe starts a real Chromium. This test checks the worktree wiring, so the probe
// answers at once instead.
vi.mock('../../src/doctor/sandbox-probe.js', () => ({ probeChromiumSandbox: async () => 'available' }));

const execFileAsync = promisify(execFile);

// The installer's note in a linked worktree, and the doctor row for a right file there, typed out
// in full.
const LINKED_NOTE =
  "Note: this folder is a linked Git worktree. Codex does not read a linked worktree's own hooks file. " +
  'It reads the one in the main checkout. So Codex runs the hook in this worktree only after the main checkout has ' +
  '.codex/hooks.json with the hook. Commit the file and bring it into the main checkout.';
const LINKED_ROW =
  '  [unknown] codex stop hook (.codex/hooks.json)\n' +
  '      usabl cannot confirm that Codex runs this hook here: this folder is a linked Git worktree. ' +
  "Codex does not read a linked worktree's own hooks file. It reads the one in the main checkout. " +
  'Run usabl doctor in the main checkout, and run /hooks in Codex to check that the hook is trusted.\n';

describe('usabl install --codex and usabl doctor in a real linked Git worktree', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let base: string;
  let originalCwd: string;
  let stdout: string[];

  async function git(cwd: string, ...args: string[]): Promise<void> {
    const emptyConfig = join(base, 'empty.gitconfig');
    await execFileAsync('git', ['-c', 'user.name=Test User', '-c', 'user.email=test@example.invalid', ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_SYSTEM: emptyConfig, GIT_TEMPLATE_DIR: join(base, 'templates') },
    });
  }

  beforeEach(async () => {
    originalCwd = process.cwd();
    base = await realpath(await mkdtemp(join(tmpdir(), 'usabl-codex-worktree-cli-')));
    await writeFile(join(base, 'empty.gitconfig'), '');
    await mkdir(join(base, 'templates'));
    await mkdir(join(base, 'main'));
    await git(join(base, 'main'), 'init', '-q');
    await git(join(base, 'main'), 'commit', '-q', '--allow-empty', '-m', 'base');
    await git(join(base, 'main'), 'worktree', 'add', '-q', join(base, 'linked'));
    const tools = join(base, 'tools');
    await mkdir(tools);
    await writeFile(join(tools, 'gh'), "#!/bin/sh\necho 'gh: not logged in' >&2\nexit 4\n");
    await chmod(join(tools, 'gh'), 0o755);
    vi.stubEnv('PATH', [tools, process.env['PATH'] ?? ''].join(delimiter));
    process.chdir(join(base, 'linked'));
    stdout = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
    await rm(base, { recursive: true, force: true });
  });

  it('install --codex writes the hook and ends its message with the linked worktree note', async () => {
    expect(await main(['install', '--codex'])).toBe(0);
    expect(await readFile(join(base, 'linked', CODEX_HOOKS_PATH), 'utf8')).toContain(JSON.stringify(CODEX_STOP_HOOK_COMMAND));
    expect(stdout.join('').endsWith(`\n${LINKED_NOTE}\n`)).toBe(true);
  });

  it('doctor reports the right file as unknown, with the linked worktree step', async () => {
    expect(await main(['install', '--codex'])).toBe(0);
    stdout = [];
    expect(await main(['doctor'])).toBe(0);
    expect(stdout.join('')).toContain(LINKED_ROW);
  });
});
