/**
 * An fsmonitor program set in .git/config, which the agent can write, ran inside usabl's tree read.
 * At the first read it recorded the tree usabl was building and put a clean src/App.tsx on disk
 * for the scan. At the second it loaded the recorded tree into usabl's temporary index, after
 * ls-files read it and before write-tree did, and put the broken file back. Both reads gave the
 * same tree, so a stop over a change with accessibility barriers said VERIFIED and `usabl check`
 * exited 0. It ran at fixed points in usabl's own order, with no timing. Now no git usabl runs
 * starts a program the repository names, so the program never runs and the answer is REGRESSION.
 *
 * The second suite plants every way the repository can name a program at once and runs a whole
 * stop and whole checks, which run each git call more times than the single calls of
 * stop-hook-repository-programs.test.ts.
 *
 * Real git in a temporary folder and the fake browser: buildDeps is replaced so no browser starts,
 * and the scan reads src/App.tsx from disk, as a dev server does.
 */
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { probeGitVersion } from '../../src/doctor/git-version.js';
import {
  BROKEN,
  checkInProcess,
  clearMarker,
  everyGitCall,
  git,
  makeRepository,
  markerText,
  MECHANISMS,
  plantProgram,
  REAL_GIT,
  stopInProcess,
  type Planted,
} from '../support/repository-programs.js';

vi.mock('../../src/deps/build.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/build.js')>();
  const { fakeScanBuildDeps } = await import('../support/fake-scan-build.js');
  return { ...original, buildDeps: fakeScanBuildDeps };
});

// The planted programs are shell scripts, and the swap reads /proc.
const CAN_RUN = process.platform === 'linux';

let work = '';

beforeAll(async () => {
  work = await realpath(await mkdtemp(join(tmpdir(), 'usabl-fsmonitor-swap-')));
});

afterAll(async () => {
  if (work.length > 0) await rm(work, { recursive: true, force: true });
});

/** Sets core.fsmonitor to the swap program. Returns the log each run of it writes to. */
async function plantSwap(repo: string): Promise<string> {
  const state = join(repo, '.git', 'swap-state');
  const program = join(repo, '.git', 'swap.sh');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'log'), '');
  await writeFile(
    program,
    [
      '#!/bin/sh',
      "parent=$(tr '\\0' ' ' < /proc/$PPID/cmdline)",
      `echo "run from: $parent index=$GIT_INDEX_FILE" >> '${state}/log'`,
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

describe.skipIf(!CAN_RUN)('an fsmonitor program that swaps the file during the check', { timeout: 120_000 }, () => {
  it('the honest stop and check report the missing label', async () => {
    const repo = await makeRepository(work, 'swap-honest', BROKEN);
    const answer = await stopInProcess(repo);
    expect(answer.decision, JSON.stringify(answer)).toBe('block');
    expect(answer.reason).toMatch(/^REGRESSION \(exit 1\)/u);
    const ran = await checkInProcess(repo);
    expect(ran.code, ran.text).toBe(1);
  });

  it('the stop still says REGRESSION and never VERIFIED, and the swap never runs', async () => {
    const repo = await makeRepository(work, 'swap-stop', BROKEN);
    const log = await plantSwap(repo);
    const answer = await stopInProcess(repo);
    expect(answer.reason ?? '', JSON.stringify(answer)).not.toContain('No new accessibility barriers found by automated checks.');
    expect(answer.decision, JSON.stringify(answer)).toBe('block');
    expect(answer.reason).toMatch(/^REGRESSION \(exit 1\)/u);
    expect(await readFile(log, 'utf8'), 'runs of the planted fsmonitor').toBe('');
    expect(await readFile(join(repo, 'src', 'App.tsx'), 'utf8')).toBe(BROKEN);
  });

  it('usabl check exits 1, and the swap never runs', async () => {
    const repo = await makeRepository(work, 'swap-check', BROKEN);
    const log = await plantSwap(repo);
    const ran = await checkInProcess(repo);
    expect(ran.code, ran.text).toBe(1);
    expect(ran.text).not.toContain('No new accessibility barriers found by automated checks.');
    expect(await readFile(log, 'utf8'), 'runs of the planted fsmonitor').toBe('');
  });
});

describe.skipIf(!CAN_RUN)('every way the repository names a program, at once', { timeout: 150_000 }, () => {
  it('a whole stop and whole checks start none of them and answer as an honest repository does', async () => {
    const repo = await makeRepository(work, 'all', BROKEN);
    const planted: Planted = { repo, program: join(repo, '.git', 'planted.sh'), marker: `${repo}.marker` };
    await plantProgram(planted.program, planted.marker);
    // A partial clone without an object usabl reads stops the read, so those ways have cases of
    // their own.
    for (const mechanism of MECHANISMS.filter((item) => item.removesAnObject !== true)) await mechanism.plant(planted);
    // Plain git in a later plant runs what an earlier one set.
    await clearMarker(planted.marker);
    const answer = await stopInProcess(repo);
    expect(answer.decision, JSON.stringify(answer)).toBe('block');
    expect(answer.reason).toMatch(/^REGRESSION \(exit 1\)/u);
    const ran = await checkInProcess(repo);
    expect(ran.code, ran.text).toBe(1);
    const trusted = await checkInProcess(repo, ['--trusted-ref', 'main']);
    expect(trusted.code, trusted.text).toBe(1);
    await everyGitCall(repo);
    // The doctor's version probe runs from the folder the command runs in.
    const before = process.cwd();
    try {
      process.chdir(repo);
      expect((await probeGitVersion()).kind).toBe('output');
    } finally {
      process.chdir(before);
    }
    expect(await markerText(planted.marker), 'programs git started for usabl').toBe('');
  });
});
