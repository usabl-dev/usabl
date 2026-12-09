/**
 * The wrappers that build a git or history reader from another one pass on every method of the
 * reader, the optional ones included. A run reads a missing optional method as a weaker reader, and
 * a wrapper that forwards methods by hand drops the next one added to the interface without a word.
 * The CI judge and the Stop hook each wrapped the history reader and dropped isShallow, so a shallow
 * clone's cut history read as complete and a change a full clone blocks verified.
 *
 * The member lists below are checked against the interfaces by the type checker: a member added to
 * GitReader or HistoryReader fails `tsc` here until it is listed, and then fails this test until
 * every wrapper passes it on.
 */
import { describe, expect, it } from 'vitest';
import type { Deps, GitReader, HistoryReader } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { depsAtCommit, gitReaderAtCommit, historyReaderAtCommit } from '../../src/deps/pinned-ref.js';
import { historyAtHead } from '../../src/surfaces/stop-hook-runner.js';

type Member = 'value' | 'method';

const HISTORY_MEMBERS = {
  ref: 'value',
  resolveCommit: 'method',
  listFiles: 'method',
  readFile: 'method',
  isAncestor: 'method',
  ancestorsAmong: 'method',
  commitsAfter: 'method',
  commitParents: 'method',
  listCommits: 'method',
  isShallow: 'method',
} as const satisfies Record<keyof HistoryReader, Member>;

const GIT_MEMBERS = {
  writeTree: 'method',
  indexedTree: 'method',
  show: 'method',
  blobSize: 'method',
  commitOf: 'method',
  listEntries: 'method',
  statusZ: 'method',
  diffNameOnly: 'method',
  checkoutState: 'method',
  checkoutFacts: 'method',
  sparseRepository: 'method',
  lsTree: 'method',
  lsFiles: 'method',
  lsFilesUnder: 'method',
  headRef: 'method',
  ignores: 'method',
  ignoredAmong: 'method',
  tracksFileMode: 'method',
} as const satisfies Record<keyof GitReader, Member>;

const HISTORY_REF = 'origin/usabl/history';
// A name no wrapper reads in place of another, so every call reaches the inner reader as made.
const OTHER = 'refs/heads/other';
const ARGS: unknown[] = [OTHER, ['src/a.ts'], { recursive: false }];

/** A reader with every member, each method recording that it was called on the reader itself. */
function fullReader<T>(members: Readonly<Record<string, Member>>): { reader: T; calls: string[] } {
  const calls: string[] = [];
  const reader: Record<string, unknown> = {};
  for (const [key, kind] of Object.entries(members)) {
    reader[key] =
      kind === 'value'
        ? HISTORY_REF
        : function (this: unknown): Promise<unknown> {
            calls.push(this === reader ? key : `${key} (called on another object)`);
            return Promise.resolve({ answeredBy: key });
          };
  }
  return { reader: reader as T, calls };
}

async function expectEveryMemberPassedOn(members: Readonly<Record<string, Member>>, wrap: (inner: unknown) => unknown): Promise<void> {
  const { reader, calls } = fullReader<Record<string, unknown>>(members);
  const wrapped = wrap(reader) as Record<string, unknown>;
  const missing: string[] = [];
  for (const [key, kind] of Object.entries(members)) {
    if (kind === 'value') {
      if (wrapped[key] !== reader[key]) missing.push(key);
      continue;
    }
    const method = wrapped[key];
    if (typeof method !== 'function') {
      missing.push(key);
      continue;
    }
    const before = calls.length;
    const answer: unknown = await (method as (...args: unknown[]) => unknown).apply(wrapped, ARGS);
    expect(calls.slice(before), key).toEqual([key]);
    expect(answer, key).toEqual({ answeredBy: key });
  }
  expect(missing).toEqual([]);
}

describe('reader wrappers pass on every member of the reader', () => {
  it('historyReaderAtCommit, which the CI judge reads the history through', async () => {
    await expectEveryMemberPassedOn(HISTORY_MEMBERS, (inner) => historyReaderAtCommit(inner as HistoryReader, 'origin/main', 'c'.repeat(40)));
  });

  it('depsAtCommit, for its history reader and its git reader', async () => {
    const deps = (history: unknown, git: unknown): Deps => ({ ...makeFakeDeps(), history: history as HistoryReader, git: git as GitReader });
    const { reader: git } = fullReader<GitReader>(GIT_MEMBERS);
    await expectEveryMemberPassedOn(HISTORY_MEMBERS, (inner) => depsAtCommit(deps(inner, git), 'origin/main', 'c'.repeat(40)).history);
    const { reader: history } = fullReader<HistoryReader>(HISTORY_MEMBERS);
    await expectEveryMemberPassedOn(GIT_MEMBERS, (inner) => depsAtCommit(deps(history, inner), 'origin/main', 'c'.repeat(40)).git);
  });

  it('gitReaderAtCommit, which the CI judge reads trusted files through', async () => {
    await expectEveryMemberPassedOn(GIT_MEMBERS, (inner) => gitReaderAtCommit(inner as GitReader, 'origin/main', 'c'.repeat(40)));
  });

  it('historyAtHead, which the Stop hook reads the history through', async () => {
    await expectEveryMemberPassedOn(HISTORY_MEMBERS, (inner) => historyAtHead(inner as HistoryReader, 'd'.repeat(40)));
  });

  it('leaves an optional method out only when the inner reader has none', () => {
    const bare: HistoryReader = {
      ref: HISTORY_REF,
      resolveCommit: async () => null,
      listFiles: async () => [],
      readFile: async () => null,
      isAncestor: async () => false,
    };
    for (const wrapped of [historyReaderAtCommit(bare, 'origin/main', 'c'.repeat(40)), historyAtHead(bare, 'd'.repeat(40))]) {
      expect(Object.keys(wrapped).sort()).toEqual(['isAncestor', 'listFiles', 'readFile', 'ref', 'resolveCommit']);
    }
  });
});
