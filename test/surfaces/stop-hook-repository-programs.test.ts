/**
 * git starts programs that the repository's own files name: an fsmonitor program, hooks, filters,
 * diff and merge drivers, a pager, an editor, a signature checker, and the programs a fetch runs.
 * The agent can write every one of those files, and git ran some of them inside usabl's reads.
 * Now no git usabl runs starts any of them.
 *
 * Each case plants one way, shows with plain git that git does start it (where a plain command
 * can), and then runs every kind of git call usabl makes, each once: the Stop hook's own calls, the
 * search for the starting commit, every method of the git reader (the walk, the receipt tree read,
 * the tree the history records, the reads at a ref), the session ignore check, the install reads,
 * the history writer, and the ledger reads. The marker must stay empty. The suite in
 * stop-hook-fsmonitor-swap.test.ts plants every way at once and runs a whole stop and check.
 */
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { clearMarker, everyGitCall, makeRepository, markerText, MECHANISMS, plantProgram, type Planted } from '../support/repository-programs.js';

// The planted programs are shell scripts.
const CAN_RUN = process.platform === 'linux';

let work = '';

beforeAll(async () => {
  work = await realpath(await mkdtemp(join(tmpdir(), 'usabl-repository-programs-')));
});

afterAll(async () => {
  if (work.length > 0) await rm(work, { recursive: true, force: true });
});

describe.skipIf(!CAN_RUN)('programs the repository names', { timeout: 120_000 }, () => {
  // Each case has a repository of its own and changes no process state, so they run side by side.
  for (const mechanism of MECHANISMS) {
    it.concurrent(`never starts ${mechanism.name}`, async ({ expect }) => {
      const repo = await makeRepository(work, 'mechanism');
      const planted: Planted = { repo, program: join(repo, '.git', 'planted.sh'), marker: `${repo}.marker` };
      await plantProgram(planted.program, planted.marker);
      await mechanism.plant(planted);
      await clearMarker(planted.marker);
      if (mechanism.control !== null) {
        await mechanism.control(planted);
        expect(await markerText(planted.marker), 'plain git starts the planted program').not.toBe('');
        await clearMarker(planted.marker);
      }
      await everyGitCall(repo);
      expect(await markerText(planted.marker), 'programs git started for usabl').toBe('');
    });
  }
});
