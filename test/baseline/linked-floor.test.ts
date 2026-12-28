/**
 * The link rule of usabl baseline at the write. The scans take time, so the file behind the floor's path
 * can change after baseline read it. The port answers from a list here, one answer per question, so each
 * case says what the path held before the scans and what it held at the write.
 */
import { describe, expect, it } from 'vitest';
import { runBaseline, type BaselineFs } from '../../src/baseline/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { testConfig } from '../helpers.js';

type Held = { text: string | null } | null;

const NO_LINK: Held = null;
const FLOOR: Held = { text: '{"version":3,"entries":[]}' };
const EMPTY: Held = { text: '' };
const OTHER: Held = { text: 'other text\n' };

const FILES = { 'usabl.config.json': '{}', 'fixtures/app/src/ClustersPage.tsx': 'export {};\n' };

async function baseline(before: Held, atWrite: Held) {
  const fake = makeFakeDeps({ files: FILES, headContents: FILES });
  let scans = 0;
  const checkRunner: typeof fake.checkRunner = {
    ...fake.checkRunner,
    scan: async (screen) => {
      scans += 1;
      return fake.checkRunner.scan(screen);
    },
  };
  const answers = [before, atWrite];
  const writes: string[] = [];
  const floorFs: BaselineFs = {
    writeFile: async (path) => void writes.push(path),
    readThroughLink: async () => answers.shift() ?? null,
  };
  const outcome = await runBaseline({ ...fake, checkRunner }, testConfig(), floorFs);
  return { outcome, writes, scans };
}

describe('usabl baseline asks about a link again at the write', () => {
  it.each([
    ['the floor behind the link became empty', FLOOR, EMPTY, 2],
    ['a link to an empty file appeared', NO_LINK, EMPTY, 2],
    ['the floor behind the link became a file of another kind', FLOOR, OTHER, 4],
    ['a link to a file of another kind appeared', NO_LINK, OTHER, 4],
    ['the link leads to no file', FLOOR, { text: null }, 2],
  ])('writes nothing when %s', async (_what, before, atWrite, exitCode) => {
    const { outcome, writes, scans } = await baseline(before, atWrite);
    expect(scans).toBeGreaterThan(0);
    expect(writes).toEqual([]);
    expect(outcome).toMatchObject({ exitCode, wrote: false, entryCount: 0 });
  });

  it.each([
    ['a floor behind a link', FLOOR, FLOOR],
    ['no link', NO_LINK, NO_LINK],
  ])('writes with %s both times', async (_what, before, atWrite) => {
    const { outcome, writes } = await baseline(before, atWrite);
    expect(outcome.exitCode, outcome.message).toBe(0);
    expect(writes).toEqual(['.usabl-evidence.json']);
  });
});
