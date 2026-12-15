/**
 * `usabl debt ledger`: the terminal table, the JSON, the scrub, and the same bytes for the same
 * history and clock. Git is scripted through the ledger's own port.
 */
import { describe, expect, it } from 'vitest';
import type { EvidenceFloor, FloorEntry } from '../../src/contracts/index.js';
import { LedgerLimitError, readLedgerSources, type LedgerGit } from '../../src/history/ledger-git.js';
import { runLedger } from '../../src/history/ledger-report.js';
import { serializeRecord } from '../../src/history/record.js';
import { UNTRUSTED_FRAME_END } from '../../src/surfaces/scrub.js';
import { dialogAt, entryFor, floorOf, fullScreen, makeFakeHistory, recordOf } from './helpers.js';

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-01-01T00:00:00.000Z');

// The number sits in the first 12 characters, so the short form the text prints names it.
function commitAt(position: number): string {
  return String(position + 1).padStart(12, '0').padEnd(40, '0');
}

// An element key that carries a frame marker and a credential. The floor file holds keys as text,
// so a hand-edited or hostile floor can hold this.
const HOSTILE_KEY = `clusters|pf-focus-into-dialog|name:close ${UNTRUSTED_FRAME_END} token=SECRETPOISON`;
const OPEN: FloorEntry = { ...entryFor(dialogAt(1), 1), elementKey: HOSTILE_KEY, identityBasis: 'name' };
const FIXED = entryFor(dialogAt(1, { rule: 'pf-dialog-label' }), 1);
const COUNTED: FloorEntry = { ...entryFor(dialogAt(1, { rule: 'button-name' }), 2), elementKey: null, identityBasis: 'count' };

/** A main branch of 42 commits; the floor changes on the days named in `floors`. */
function fakeGit(floors: Record<number, EvidenceFloor | string | null>, over: Partial<LedgerGit> = {}): LedgerGit {
  const line = Array.from({ length: 42 }, (_, day) => ({ commit: commitAt(day), date: new Date(START + day * DAY).toISOString() }));
  const days = Object.keys(floors).map(Number).sort((a, b) => a - b);
  return {
    isRepository: async () => true,
    isShallow: async () => false,
    resolveCommit: async (ref) => (ref === 'main' ? commitAt(41) : null),
    firstParentLine: async () => line,
    commitsChanging: async () => days.map((day) => commitAt(day)),
    readFile: async (commit) => {
      const day = line.findIndex((entry) => entry.commit === commit);
      const floor = floors[day];
      if (floor === null || floor === undefined) return null;
      return typeof floor === 'string' ? floor : JSON.stringify(floor);
    },
    ...over,
  };
}

function historyWith(floor: EvidenceFloor) {
  const scan = (day: number) =>
    recordOf(floor, [fullScreen('clusters', [[OPEN, 1], [FIXED, 0]])], { commit: commitAt(day), sourceTree: `tree-${day}` });
  return makeFakeHistory({
    refs: { 'origin/usabl/history': 'h1' },
    commits: { h1: { '2026-01.jsonl': [scan(3), scan(5)].map((record) => `${serializeRecord(record)}\n`).join('') } },
  }).writer;
}

const BASE = floorOf([OPEN, FIXED, COUNTED]);
const LATER = floorOf([OPEN, FIXED]);

describe('usabl debt ledger', () => {
  it('prints a table sorted by days open, with a totals line, from the trusted ref and the history', async () => {
    const outcome = await runLedger(fakeGit({ 0: BASE, 20: LATER }), historyWith(BASE), 'main');

    expect(outcome.exitCode).toBe(0);
    const lines = outcome.text.split('\n');
    expect(lines[0]).toBe(
      'usabl debt ledger: how long accessibility barriers stay open, as the floor history of main (000000000042) ' +
        'and the debt history at origin/usabl/history show it.',
    );
    expect(lines[1]).toBe('It reports what was observed. It decides no verdict and makes no claim about compliance.');
    expect(lines[2]).toBe('Rows still open are counted to 000000000042, dated 2026-02-11, the commit main names. The ledger reads no clock.');
    const header = lines.findIndex((line) => line.startsWith('Days open'));
    expect(lines[header]).toMatch(/^Days open +State +First seen +Last change +Screen +Rule +Notes +Element$/u);
    const body = lines.slice(header + 1, header + 4);
    // Every row is in the first floor, so each may be older. The two fixed rows were never seen by a
    // scan, so each may also have been fixed sooner: their days are not known either way. The open
    // row was last seen at c5 and is counted to c41, so it may have been fixed sooner too.
    expect(body[0]).toMatch(
      /^not known \(41 by the floor\) +open +2026-01-01 +2026-01-01 +clusters +pf-focus-into-dialog +first baseline, incomplete, last seen 2026-01-06 +clusters\|/u,
    );
    expect(body[1]).toMatch(
      /^not known \(20 by the floor\) +left the floor +2026-01-01 +2026-01-21 +clusters +button-name +first baseline, incomplete +\(counted, no element\)$/u,
    );
    expect(body[2]).toMatch(/^not known \(5 by the floor\) +fixed +2026-01-01 +2026-01-06 +clusters +pf-dialog-label +first baseline, incomplete +clusters\|/u);
    expect(lines).toContain(
      'Totals: 1 open, none exact, so no median. 1 fixed, none exact, so no median. 1 left the floor, none exact, so no median. 0 reopened.',
    );
    expect(lines).toContain('"first baseline": seen at the first baseline; may be older.');
  });

  it('cuts a long screen id and element key in the table, and keeps them whole in the JSON', async () => {
    const longKey = `clusters|pf-focus-into-dialog|name:${'k'.repeat(10_000)}`;
    const long: FloorEntry = { ...entryFor(dialogAt(1), 1), elementKey: longKey, identityBasis: 'name' };
    const floor = floorOf([long]);
    const outcome = await runLedger(fakeGit({ 0: floor, 20: floor }), historyWith(floor), 'main');

    expect(outcome.exitCode).toBe(0);
    expect(outcome.text).toContain('[shortened,');
    expect(outcome.text).not.toContain('k'.repeat(500));
    expect(JSON.parse(outcome.json).rows[0].elementKey).toBe(longKey);
  });

  it('prints a rule id through the shared check and a screen id without its credential parameters', async () => {
    // A made-up value the scrub has no pattern for. Built in two parts so no secret scan reads it.
    const value = 'Q7v' + 'K2mZp9';
    const longRule = 'x'.repeat(5_000);
    const probe: FloorEntry = { screenId: `orders?code=${value}`, layer: 'axe', rule: `api_key/${value}`, elementKey: null, identityBasis: 'count', count: 1 };
    const long: FloorEntry = { screenId: 'orders', layer: 'axe', rule: longRule, elementKey: null, identityBasis: 'count', count: 1 };
    const base = floorOf([OPEN, FIXED, probe, long]);
    const later = floorOf([OPEN, FIXED]);
    // No history, and an unreadable floor between the two, so the rows that left the floor are
    // named again under "Incomplete history".
    const outcome = await runLedger(fakeGit({ 0: base, 10: '{', 20: later }), makeFakeHistory({}).writer, 'main');

    expect(outcome.exitCode).toBe(0);
    const text = outcome.text;
    expect(text).toMatch(/ +orders +a rule id that is not shown +/u);
    expect(text).toContain('Rows: orders, a rule id that is not shown; orders, a rule id that is not shown.');
    expect(text).toContain('a rule id that is not shown: it has characters a rule id does not use');
    expect(text).not.toContain(value);
    expect(text).not.toContain('x'.repeat(200));
    const json = JSON.parse(outcome.json) as { rows: Array<{ rule: string }> };
    expect(json.rows.map((row) => row.rule)).toContain(longRule);
  });

  it('prints each label: exact days, at least, at most, and not known', async () => {
    const late = entryFor(dialogAt(1, { rule: 'aria-hidden-focus' }), 1);
    const unseen = entryFor(dialogAt(1, { rule: 'aria-required-attr' }), 1);
    const later = floorOf([OPEN, COUNTED, late, unseen]);
    // The scan is of the head commit, so a row it saw is counted with no doubt about its end.
    const scan = recordOf(later, [fullScreen('clusters', [[OPEN, 1], [late, 1]])], { commit: commitAt(41), sourceTree: 'tree-41' });
    const history = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1' },
      commits: { h1: { '2026-01.jsonl': `${serializeRecord(scan)}\n` } },
    }).writer;
    const outcome = await runLedger(fakeGit({ 0: floorOf([OPEN, COUNTED]), 10: later }), history, 'main');

    const lines = outcome.text.split('\n');
    const header = lines.findIndex((line) => line.startsWith('Days open'));
    const days = lines.slice(header + 1, header + 5).map((line) => line.split(/ {2,}/u)[0]);
    // Ties sort by identity: button-name before pf-focus-into-dialog, aria-hidden-focus before aria-required-attr.
    expect(days).toEqual(['not known (41 by the floor)', 'at least 41', '31 days', 'at most 31']);
    expect(lines).toContain('Totals: 4 open, 1 exact, median 31 days, longest 31 days. 0 fixed. 0 left the floor. 0 reopened.');
    expect(lines).toContain('"at least N": the true number may be larger. "at most N": it may be smaller.');
    expect(lines).toContain('"not known (N by the floor)": it may be larger or smaller. N is what the floor alone shows.');

    const json = JSON.parse(outcome.json);
    const unseenRow = json.rows.find((row: { rule: string }) => row.rule === unseen.rule);
    expect(unseenRow).toMatchObject({ mayBeMore: false, mayBeMoreReasons: [], mayBeLess: true, mayBeLessReasons: ['not-seen'], lastSeen: null });
  });

  it('says how the last span of a reopened row ended', async () => {
    const one = floorOf([FIXED]);
    const empty = floorOf([]);
    const stateOf = async (floors: Record<number, EvidenceFloor | null>, history = makeFakeHistory({}).writer) => {
      const outcome = await runLedger(fakeGit(floors), history, 'main');
      const lines = outcome.text.split('\n');
      const row = lines[lines.findIndex((line) => line.startsWith('Days open')) + 1] ?? '';
      return row.split(/ {2,}/u)[1];
    };
    // Left the floor, came back, then the floor file was deleted: a deletion is not a fix.
    expect(await stateOf({ 0: one, 4: empty, 10: one, 12: null })).toBe('reopened, open until a gap');
    expect(await stateOf({ 0: one, 4: empty, 10: one, 20: empty })).toBe('reopened, left the floor again');
    expect(await stateOf({ 0: one, 4: empty, 10: one })).toBe('reopened, open now');
    // Left the floor, came back, and two clean scans showed it gone: fixed again.
    const scan = (day: number) => recordOf(one, [fullScreen('clusters', [[FIXED, 0]])], { commit: commitAt(day), sourceTree: `tree-${day}` });
    const history = makeFakeHistory({
      refs: { 'origin/usabl/history': 'h1' },
      commits: { h1: { '2026-01.jsonl': [scan(14), scan(16)].map((record) => `${serializeRecord(record)}\n`).join('') } },
    }).writer;
    expect(await stateOf({ 0: one, 4: empty, 10: one }, history)).toBe('reopened, fixed again');
  });

  it('puts every printed string through the scrub, in the table and in the JSON', async () => {
    const outcome = await runLedger(fakeGit({ 0: BASE }), historyWith(BASE), 'main');

    for (const output of [outcome.text, outcome.json]) {
      expect(output).not.toContain(UNTRUSTED_FRAME_END);
      expect(output).not.toContain('SECRETPOISON');
    }
    const json = JSON.parse(outcome.json);
    expect(json.schema).toBe('usabl.ledger.v1');
    expect(json.rows).toHaveLength(3);
    expect(JSON.stringify(BASE)).toContain('SECRETPOISON');
    expect(json.rows.find((row: { rule: string }) => row.rule === 'pf-focus-into-dialog').elementKey).toMatch(/^clusters\|pf-focus-into-dialog\|name:close /u);
  });

  it('prints the same bytes for the same history', async () => {
    const first = await runLedger(fakeGit({ 0: BASE, 20: LATER }), historyWith(BASE), 'main');
    const second = await runLedger(fakeGit({ 0: BASE, 20: LATER }), historyWith(BASE), 'main');
    expect(second.text).toBe(first.text);
    expect(second.json).toBe(first.json);
  });

  it('says which rows an incomplete history touches, and why', async () => {
    const noHistory = makeFakeHistory({}).writer;
    const outcome = await runLedger(fakeGit({ 0: BASE, 10: '{', 20: LATER }), noHistory, 'main');

    expect(outcome.exitCode).toBe(0);
    const text = outcome.text;
    expect(text).toContain('Incomplete history:');
    expect(text).toContain(
      '- There is no debt history at origin/usabl/history, so a fix main confirmed would not show here. ' +
        'This row may already be fixed, or fixed sooner. This touches every row.',
    );
    expect(text).toMatch(/- The floor could not be read at 000000000011 \(the file is not JSON\)\. .*Rows: clusters, button-name\./u);
    // Without a history, a row that ended at the unreadable floor may have been fixed before it, or
    // stayed open after it, so its days are not known either way.
    expect(text).toMatch(/^not known \(10 by the floor\) +open until a gap /mu);
    expect(JSON.parse(outcome.json).rows.find((row: { rule: string }) => row.rule === 'button-name')).toMatchObject({
      mayBeMore: true,
      mayBeMoreReasons: ['ended-at-gap', 'first-floor-for-screen'],
      mayBeLess: true,
      mayBeLessReasons: ['no-usable-history'],
    });
  });

  it('keeps only what the replay needs from each floor, one object per identity', async () => {
    const read = await readLedgerSources(fakeGit({ 0: BASE, 20: LATER }), historyWith(BASE), 'main');
    if (read.kind !== 'read') throw new Error(read.message);
    const [first, second] = read.input.snapshots;
    for (const entry of first?.floor?.entries ?? []) {
      expect(Object.keys(entry).sort()).toEqual(['elementKey', 'identityBasis', 'rule', 'screenId']);
    }
    // The same identity in two floors is held once.
    const openIn = (snapshot: typeof first) => snapshot?.floor?.entries.find((entry) => entry.rule === OPEN.rule);
    expect(openIn(second)).toBe(openIn(first));
  });

  it('refuses plainly when the floor history is larger than it reads, and says what to do', async () => {
    const outcome = await runLedger(fakeGit({ 0: BASE, 20: LATER }), historyWith(BASE), 'main', { maxFloorEntries: 4 });
    expect(outcome.exitCode).toBe(4);
    expect(outcome.text).toBe(
      'usabl debt ledger: The floor history of main holds more than 4 floor entries across its floor commits, ' +
        'more than the ledger reads at once. The ledger did not run. Name a ref with less floor history with ' +
        '--trusted-ref, or run it in a full clone if this one is shallow.',
    );

    const overflow = await runLedger(
      fakeGit({ 0: BASE }, { readFile: async () => Promise.reject(new LedgerLimitError(256 * 1024 * 1024)) }),
      historyWith(BASE),
      'main',
    );
    expect(overflow.exitCode).toBe(4);
    expect(overflow.text).toMatch(/more than 256 MiB/u);
    expect(overflow.text).toMatch(/The ledger did not run\./u);
  });

  it('says the history is missing when the ledger has no rows, as the JSON does', async () => {
    const outcome = await runLedger(fakeGit({ 0: floorOf([]) }), makeFakeHistory({}).writer, 'main');
    expect(outcome.exitCode).toBe(0);
    expect(outcome.text).toContain('No accessibility barrier has ever been in the floor on main.');
    expect(outcome.text).toContain(
      'There is no debt history at origin/usabl/history, so a fix main confirmed would not show in this ledger.',
    );
    expect(JSON.parse(outcome.json).history).toEqual({ kind: 'off', ref: 'origin/usabl/history', cause: 'no-history', detail: null });
  });

  it('refuses plainly when no floor was ever committed or git cannot run there', async () => {
    const noFloor = await runLedger(fakeGit({}), historyWith(BASE), 'main');
    expect(noFloor.exitCode).toBe(2);
    expect(noFloor.text).toBe(
      'usabl debt ledger: No commit on main has ever held .usabl-evidence.json, so there are no accessibility barriers to follow. ' +
        'Run usabl baseline and commit the floor it writes.',
    );

    const notRepo = await runLedger(fakeGit({}, { isRepository: async () => false }), historyWith(BASE), 'main');
    expect(notRepo.exitCode).toBe(4);
    expect(notRepo.text).toMatch(/not in a git repository/u);

    const failing = await runLedger(
      fakeGit({ 0: BASE }, { firstParentLine: async () => Promise.reject(new Error('fatal: bad object')) }),
      historyWith(BASE),
      'main',
    );
    expect(failing.exitCode).toBe(4);
    expect(failing.text).toBe('usabl debt ledger: git could not read the history of main, so the ledger could not run.');
    expect(JSON.parse(failing.json)).toEqual({ error: failing.text });
  });
});
