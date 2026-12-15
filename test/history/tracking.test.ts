/**
 * The floor a run is judged against. Every way the history can be missing or wrong leaves the
 * floor as committed and says why, so a run without a usable history gives exactly today's
 * verdicts.
 */
import { describe, expect, it } from 'vitest';
import { debtStatusOf, loadDebtTracking } from '../../src/history/tracking.js';
import { serializeRecord } from '../../src/history/record.js';
import { COMMIT_A, COMMIT_B, dialogAt, entryFor, floorOf, fullScreen, makeFakeHistory, recordOf } from './helpers.js';

const DIALOG = entryFor(dialogAt(1), 2);
const FLOOR = floorOf([DIALOG]);

function lines(...records: ReturnType<typeof recordOf>[]): string {
  return records.map((record) => `${serializeRecord(record)}\n`).join('');
}

function run(count: number, over: Parameters<typeof recordOf>[2] = {}) {
  return recordOf(FLOOR, [fullScreen('clusters', [[DIALOG, count]])], over);
}

describe('loadDebtTracking', () => {
  it('judges against the floor as committed when tracking is off', async () => {
    const tracking = await loadDebtTracking(undefined, FLOOR, 'HEAD');

    expect(tracking.effectiveFloor).toBe(FLOOR);
  });

  it('says the tip was not judged because the clone is shallow, not because the base was missing', async () => {
    const store = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1', HEAD: COMMIT_B },
      main: { [COMMIT_B]: [COMMIT_A] },
      commits: { h1: { '2026-10.jsonl': lines(run(1)) } },
    });

    const tracking = await loadDebtTracking({ ...store.writer, isShallow: async () => true }, FLOOR, 'HEAD', { mainTip: COMMIT_B });

    expect(tracking.effectiveFloor).toBe(FLOOR);
    expect(tracking.read).toMatchObject({ kind: 'off', cause: 'shallow' });
    expect(tracking.mainTip).toEqual({
      commit: COMMIT_B, judged: false, lowered: 0,
      detail: 'this clone is shallow, so usabl could not tell which debt history records apply',
    });
  });

  // A reader without isShallow may be reading a full clone, where "this clone is shallow" is not
  // true and its advice fails, so the tip's detail names the reader, as the gap reason does.
  it('says the tip was not judged because the reader cannot say whether the clone is shallow', async () => {
    const store = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1', HEAD: COMMIT_B },
      main: { [COMMIT_B]: [COMMIT_A] },
      commits: { h1: { '2026-10.jsonl': lines(run(1)) } },
    });
    const { isShallow: _isShallow, ...reader } = { ...store.writer, isShallow: async () => false };

    const tracking = await loadDebtTracking(reader, FLOOR, 'HEAD', { mainTip: COMMIT_B });

    expect(tracking.effectiveFloor).toBe(FLOOR);
    expect(tracking.read).toMatchObject({ kind: 'off', cause: 'shallow' });
    expect(tracking.mainTip).toEqual({
      commit: COMMIT_B, judged: false, lowered: 0,
      detail:
        'usabl could not tell whether this clone is shallow, because the debt history reader it was given does not ' +
        'answer isShallow. Without that, usabl could not tell which debt history records apply at the tip of the ' +
        "trusted branch. Give run() a history reader that answers isShallow, such as the one usabl's command line uses.",
    });
  });

  it('does not track a floor from before row keys, and says why', async () => {
    const v2 = floorOf([DIALOG], 2);
    const store = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1', HEAD: COMMIT_B },
      main: { [COMMIT_B]: [COMMIT_A] },
      commits: { h1: { '2026-10.jsonl': lines(run(1, { commit: COMMIT_A, sourceTree: 't1' }), run(1, { commit: COMMIT_B, sourceTree: 't2' })) } },
    });

    const tracking = await loadDebtTracking(store.writer, v2, 'HEAD');

    expect(tracking.effectiveFloor).toBe(v2);
    expect(tracking.read).toMatchObject({ kind: 'off', cause: 'old-floor', head: 'h1' });
  });

  it('lowers the floor by the fixes confirmed up to the base commit', async () => {
    const store = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1', HEAD: COMMIT_B },
      main: { [COMMIT_B]: [COMMIT_A] },
      commits: { h1: { '2026-10.jsonl': lines(run(1, { commit: COMMIT_A, sourceTree: 't1' }), run(1, { commit: COMMIT_B, sourceTree: 't2' })) } },
    });

    const tracking = await loadDebtTracking(store.writer, FLOOR, 'HEAD');

    expect(tracking.effectiveFloor.entries.map((entry) => entry.count)).toEqual([1]);
  });
});

describe('debtStatusOf', () => {
  // An old floor can hold an entry for a keyboard walk that was cut short. The gate reads it as a
  // gap that asks for the floor to be rewritten, never as an accepted accessibility barrier, so the
  // debt counts leave it out too.
  it('leaves an old entry for a cut short keyboard walk out of the debt counts', async () => {
    const truncated = entryFor(dialogAt(2, { rule: 'keyboard-walk-truncated', layer: 'walk' }), 1);
    const tracking = await loadDebtTracking(undefined, floorOf([DIALOG, truncated]), 'HEAD');

    const status = debtStatusOf(tracking, [], '2026-10-28T00:00:00.000Z');

    expect(status).toMatchObject({ floorBarriers: 2, acceptedBarriers: 2, confirmedFixed: 0, remaining: 2 });
  });

  it('counts fixed in this run from the headroom against the effective floor', async () => {
    const store = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1', HEAD: COMMIT_B },
      main: { [COMMIT_B]: [COMMIT_A] },
      commits: { h1: { '2026-10.jsonl': lines(
        run(2, { commit: COMMIT_A, sourceTree: 't0', time: '2026-09-17T00:00:00.000Z' }),
        run(1, { commit: COMMIT_A, sourceTree: 't1', time: '2026-10-01T00:00:00.000Z' }),
        run(1, { commit: COMMIT_B, sourceTree: 't2', time: '2026-10-02T00:00:00.000Z' }),
      ) } },
    });
    const tracking = await loadDebtTracking(store.writer, FLOOR, 'HEAD');

    const status = debtStatusOf(tracking, [{ screenId: 'clusters', rule: DIALOG.rule, recorded: 1, observed: 0 }], '2026-10-28T00:00:00.000Z');

    expect(status).toEqual({
      tracking: 'on', off: null, historyHead: 'h1',
      floorBarriers: 2, acceptedBarriers: 1, confirmedFixed: 1, fixedThisRun: 1, remaining: 0,
      oldestOpenDays: 41, intermittent: 0,
    });
  });
});
