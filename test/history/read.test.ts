/**
 * Reading the history for a run. Every way the history can be missing or wrong is an off result
 * with its cause, never a throw.
 */
import { describe, expect, it } from 'vitest';
import { readHistory } from '../../src/history/read.js';
import { serializeRecord } from '../../src/history/record.js';
import { COMMIT_A, COMMIT_B, COMMIT_C, dialogAt, entryFor, floorOf, fullScreen, makeFakeHistory, recordOf } from './helpers.js';

const DIALOG = entryFor(dialogAt(1), 2);
const FLOOR = floorOf([DIALOG]);

function lines(...records: ReturnType<typeof recordOf>[]): string {
  return records.map((record) => `${serializeRecord(record)}\n`).join('');
}

function run(count: number, over: Parameters<typeof recordOf>[2] = {}) {
  return recordOf(FLOOR, [fullScreen('clusters', [[DIALOG, count]])], over);
}

describe('readHistory', () => {
  it('is off with no reader, and says so', async () => {
    expect(await readHistory(undefined, 'HEAD')).toEqual({ kind: 'off', cause: 'no-reader', detail: null, head: null });
  });

  it('is off when there is no history branch', async () => {
    const store = makeFakeHistory({ main: { [COMMIT_A]: [] }, refs: { HEAD: COMMIT_A } });

    expect(await readHistory(store.writer, 'HEAD')).toMatchObject({ kind: 'off', cause: 'no-history' });
  });

  it('is off when the base commit cannot be resolved', async () => {
    const store = makeFakeHistory({ refs: { 'origin/usabl/history': 'h1' }, commits: { h1: {} } });

    expect(await readHistory(store.writer, 'origin/main')).toMatchObject({ kind: 'off', cause: 'no-base', head: 'h1' });
  });

  it('is off in a shallow clone, which cannot list every commit of main', async () => {
    // A shallow clone stops the walk of main at its cut, so older records would drop out while the
    // status still said on. Without them a pair of absences can release debt an older record would
    // have marked intermittent.
    const store = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1', HEAD: COMMIT_A },
      main: { [COMMIT_A]: [] },
      commits: { h1: { '2026-10.jsonl': lines(run(1)) } },
    });
    const reader = { ...store.writer, isShallow: async () => true };

    const read = await readHistory(reader, 'HEAD');

    // Its own cause, so no surface says the base could not be resolved when it could.
    expect(read).toMatchObject({ kind: 'off', cause: 'shallow', head: 'h1' });
    expect(read.kind === 'off' ? read.detail : null).toContain('shallow');
  });

  it('says shallow even when the base cannot be resolved in the shallow clone', async () => {
    const store = makeFakeHistory({ refs: { 'origin/usabl/history': 'h1' }, commits: { h1: {} } });
    const reader = { ...store.writer, isShallow: async () => true };

    expect(await readHistory(reader, 'origin/main')).toMatchObject({ kind: 'off', cause: 'shallow', head: 'h1' });
  });

  it('is off with no history branch in a shallow clone, as in a full one', async () => {
    const store = makeFakeHistory({ main: { [COMMIT_A]: [] }, refs: { HEAD: COMMIT_A } });
    const reader = { ...store.writer, isShallow: async () => true };

    expect(await readHistory(reader, 'HEAD')).toMatchObject({ kind: 'off', cause: 'no-history' });
  });

  // A reader that cannot say whether the clone is shallow, such as one a wrapper built and that did
  // not pass the question on, must not read as a full clone. The history walk would stop at a cut
  // nobody knows about, and the run would still say tracking is on.
  it('reads a reader that cannot say whether the clone is shallow as shallow', async () => {
    const store = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1', HEAD: COMMIT_A },
      main: { [COMMIT_A]: [] },
      commits: { h1: { '2026-10.jsonl': lines(run(1)) } },
    });
    const { isShallow: _isShallow, ...reader } = store.writer as typeof store.writer & { isShallow?: unknown };

    const read = await readHistory(reader, 'HEAD');

    expect(read).toMatchObject({ kind: 'off', cause: 'shallow', head: 'h1' });
    expect(read.kind === 'off' ? read.detail : null).toContain('could not tell whether this clone is shallow');
  });

  it('is off with no history branch when the reader cannot say whether the clone is shallow', async () => {
    const store = makeFakeHistory({ main: { [COMMIT_A]: [] }, refs: { HEAD: COMMIT_A } });
    const { isShallow: _isShallow, ...reader } = store.writer as typeof store.writer & { isShallow?: unknown };

    expect(await readHistory(reader, 'HEAD')).toMatchObject({ kind: 'off', cause: 'no-history' });
  });

  it('is unreadable, never a full clone, when the shallow question fails', async () => {
    const store = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1', HEAD: COMMIT_A },
      main: { [COMMIT_A]: [] },
      commits: { h1: { '2026-10.jsonl': lines(run(1)) } },
    });
    const reader = {
      ...store.writer,
      isShallow: async (): Promise<boolean> => {
        throw new Error('git rev-parse failed');
      },
    };

    expect(await readHistory(reader, 'HEAD')).toMatchObject({ kind: 'off', cause: 'unreadable', head: 'h1' });
  });

  it('reads a clone that is not shallow as before', async () => {
    const store = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1', HEAD: COMMIT_A },
      main: { [COMMIT_A]: [] },
      commits: { h1: { '2026-10.jsonl': lines(run(1)) } },
    });
    const reader = { ...store.writer, isShallow: async () => false };

    expect(await readHistory(reader, 'HEAD')).toMatchObject({ kind: 'on', head: 'h1' });
  });

  it('is off, naming the file and line, when one record cannot be read', async () => {
    const store = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1', HEAD: COMMIT_A },
      main: { [COMMIT_A]: [] },
      commits: { h1: { '2026-10.jsonl': `${lines(run(1))}{"schema":"usabl.history.v1"}\n` } },
    });

    expect(await readHistory(store.writer, 'HEAD')).toEqual({
      kind: 'off', cause: 'unreadable', head: 'h1',
      detail: '2026-10.jsonl line 2.time is missing',
    });
  });

  it('reads only records at the base commit or its ancestors, in file and line order', async () => {
    const store = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1', 'origin/main': COMMIT_B },
      main: { [COMMIT_B]: [COMMIT_A], [COMMIT_C]: [COMMIT_B, COMMIT_A] },
      commits: {
        h1: {
          '2026-09.jsonl': lines(run(2, { commit: COMMIT_A, time: '2026-09-30T00:00:00.000Z' })),
          '2026-10.jsonl': lines(run(1, { commit: COMMIT_B, time: '2026-10-01T00:00:00.000Z' }), run(1, { commit: COMMIT_C, time: '2026-10-02T00:00:00.000Z' })),
          'README.md': 'not a history file',
        },
      },
    });

    const read = await readHistory(store.writer, 'origin/main');

    expect(read.kind).toBe('on');
    if (read.kind !== 'on') return;
    expect(read.records.map((record) => record.commit)).toEqual([COMMIT_A, COMMIT_B]);
  });

  it('asks a reader that can answer for many commits once, with each record commit once', async () => {
    const store = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1', 'origin/main': COMMIT_B },
      main: { [COMMIT_B]: [COMMIT_A] },
      commits: {
        h1: {
          '2026-10.jsonl': lines(
            run(2, { commit: COMMIT_A, time: '2026-10-01T00:00:00.000Z' }),
            run(1, { commit: COMMIT_C, time: '2026-10-02T00:00:00.000Z' }),
            run(1, { commit: COMMIT_A, time: '2026-10-03T00:00:00.000Z' }),
          ),
        },
      },
    });
    const asked: Array<{ commits: string[]; of: string }> = [];
    const reader = {
      ...store.writer,
      isAncestor: async () => {
        throw new Error('a reader that answers for many commits is not asked one at a time');
      },
      ancestorsAmong: async (commits: readonly string[], of: string) => {
        asked.push({ commits: [...commits], of });
        return new Set(commits.filter((commit) => commit === of || commit === COMMIT_A));
      },
    };

    const read = await readHistory(reader, 'origin/main');

    expect(asked).toEqual([{ commits: [COMMIT_A, COMMIT_C], of: COMMIT_B }]);
    expect(read.kind).toBe('on');
    if (read.kind !== 'on') return;
    expect(read.records.map((record) => record.time)).toEqual(['2026-10-01T00:00:00.000Z', '2026-10-03T00:00:00.000Z']);
  });
});
