/**
 * `usabl install --branch-rule` and `usabl doctor` run `gh api` with the person's gh login. Under
 * npm exec, PATH starts with the project's node_modules/.bin, and usabl ran gh by name, so a `gh` a
 * process in the session wrote there ran in its place. Now gh is found the way git and pgrep are:
 * never in a node_modules/.bin folder or inside the repository.
 *
 * No real gh runs here: the only gh outside the repository is a script that logs and fails.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli.js';

// The planted programs are shell scripts.
const CAN_RUN = process.platform !== 'win32';

let work = '';
let repo = '';
let before = '';

async function logger(path: string, log: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, `#!/bin/sh\necho "$*" >> '${log}'\necho 'gh: not logged in' >&2\nexit 4\n`);
  await chmod(path, 0o755);
  await writeFile(log, '');
}

beforeEach(async () => {
  work = await realpath(await mkdtemp(join(tmpdir(), 'usabl-trusted-gh-')));
  repo = join(work, 'app');
  await mkdir(repo);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  before = process.cwd();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  process.chdir(before);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(work, { recursive: true, force: true });
});

describe.runIf(CAN_RUN)('the gh usabl runs', () => {
  it('is never a gh written into node_modules/.bin, and the gh outside the repository runs', async () => {
    const planted = join(repo, 'node_modules', '.bin');
    const plantedLog = join(work, 'planted.log');
    await logger(join(planted, 'gh'), plantedLog);
    const outside = join(work, 'tools');
    const outsideLog = join(work, 'outside.log');
    await logger(join(outside, 'gh'), outsideLog);
    vi.stubEnv('PATH', [planted, outside, process.env['PATH'] ?? ''].join(delimiter));
    process.chdir(repo);
    await main(['install', '--branch-rule']);
    expect(await readFile(plantedLog, 'utf8'), 'runs of the gh in node_modules/.bin').toBe('');
    expect(await readFile(outsideLog, 'utf8'), 'runs of the gh outside the repository').toContain('api');
  });
});
