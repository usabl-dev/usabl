/**
 * A voice contract's draft carries the table row its stop's element had at the stop, so a later step
 * of the same contract that moves the rows cannot change which row the draft is keyed by.
 */
import { describe, expect, it } from 'vitest';
import type { ElementTarget, InteractionContract, Page, RowContextRead, TranscriptStop } from '../../src/contracts/index.js';
import { makeFakePage } from '../../src/deps/fakes.js';
import { makeStepRunner } from '../../src/providers/keyboard-walk/steps.js';
import { attachRowScopeToDrafts, ROW_READ_KEY } from '../../src/providers/row-scope.js';
import { carryStopRow, readingStopRows, type StopRow } from '../../src/voicing/stop-rows.js';
import { makeVirtualSrProvider } from '../../src/voicing/virtual-sr-provider.js';
import { draftsOf, testConfig } from '../helpers.js';

const SCREEN = { id: 'jobs', url: 'http://app.test/jobs' };
const NAMES = ['alpha', 'beta', 'gamma'];
const buttonAt = (n: number): string => `tbody > tr:nth-child(${String(n)}) > td:nth-child(3) > button`;
const keyed = (key: string): RowContextRead => ({
  kind: 'keyed', table: '[["label","Jobs"]]', source: 'header', key, role: 'button',
  path: 'td:nth-child(3) > button:nth-child(1)', otherKeys: NAMES.filter((other) => other !== key), otherTables: [],
});
const rowAt = (rows: readonly string[], target: ElementTarget): RowContextRead => {
  const key = rows[Number(/tr:nth-child\((\d+)\)/.exec(String(target))?.[1] ?? '0') - 1];
  return key !== undefined && NAMES.includes(key) ? keyed(key) : { kind: 'none' };
};

const CONTRACT: InteractionContract = {
  contractId: 'pick',
  surfaceId: 'jobs',
  task: 'Pick a job',
  steps: [{ do: 'tab' }, { do: 'click', selector: '#alpha-details' }],
  obligations: [{ class: 'named-target', afterStep: 0, requiredTokens: ['open'], mustAnnounce: false }],
};

/**
 * Step 0 focuses gamma's unnamed button. Step 1 clicks alpha's Show details, which inserts a detail
 * row under alpha when `moves` is set, so gamma's place names beta's row from then on. Every row
 * read is counted.
 */
function jobsPage(moves: boolean): { page: Page; reads: () => number } {
  const state = { rows: [...NAMES], focus: 'body' };
  let reads = 0;
  const page = makeFakePage({
    tab: async () => {
      state.focus = buttonAt(3);
    },
    click: async (selector) => {
      if (moves) state.rows = ['alpha', 'detail', 'beta', 'gamma'];
      state.focus = selector;
    },
    activePath: async () => state.focus,
    activeNode: async () => ({ name: null, role: 'button', states: {} }),
    rowContext: async (target) => {
      reads += 1;
      return rowAt(state.rows, target);
    },
  });
  return { page, reads: () => reads };
}

async function contractDrafts(page: Page) {
  const stopRows = new Map<number, StopRow>();
  const provider = makeVirtualSrProvider([CONTRACT], makeStepRunner({ settleAfterEachStep: true, observer: readingStopRows(stopRows) }), { stopRows });
  return draftsOf(await provider.run({ page, screen: SCREEN, config: { ...testConfig(), promotedObligations: ['named-target'] } }));
}

function rowScopes(drafts: Awaited<ReturnType<typeof contractDrafts>>): unknown[] {
  return drafts.filter((d) => d.evidenceClass === 'deterministic').map((d) => d.evidence.extra?.['rowScope']);
}

describe('a voice contract reads the row at each stop', () => {
  it('keys each window draft by the row its element had at the stop, after a later step inserts a row above it', async () => {
    const { page } = jobsPage(true);
    const drafts = await contractDrafts(page);
    expect(drafts.filter((d) => d.evidenceClass === 'deterministic').map((d) => d.rule)).toEqual(['voicing/missing-name', 'voicing/missing-announcement']);
    const late = await attachRowScopeToDrafts(page, SCREEN, drafts);
    const gamma = (await attachRowScopeToDrafts(makeFakePage({ rowContext: async () => keyed('gamma') }), SCREEN, [{ ...drafts[0]!, evidence: {} }])).drafts[0]!.evidence.extra?.['rowScope'];
    expect(rowScopes(late.drafts)).toEqual([gamma, gamma]);
    expect(late.gaps).toEqual([]);
  });

  it('gives the same row scope as the read after the contract on a page that holds still', async () => {
    const stopRead = await contractDrafts(jobsPage(false).page);
    const { page } = jobsPage(false);
    const plain = makeVirtualSrProvider([CONTRACT], makeStepRunner({ settleAfterEachStep: true }));
    const lateOnly = draftsOf(await plain.run({ page, screen: SCREEN, config: { ...testConfig(), promotedObligations: ['named-target'] } }));
    expect(lateOnly.every((d) => d.evidence.extra?.[ROW_READ_KEY] === undefined)).toBe(true);
    const a = await attachRowScopeToDrafts(page, SCREEN, stopRead);
    const b = await attachRowScopeToDrafts(page, SCREEN, lateOnly);
    expect(a).toEqual(b);
  });

  it('reads one row per stop, and the read after the contract reads none again', async () => {
    const { page, reads } = jobsPage(true);
    const drafts = await contractDrafts(page);
    expect(reads()).toBe(2);
    await attachRowScopeToDrafts(page, SCREEN, drafts);
    expect(reads()).toBe(2);
  });
});

describe('carryStopRow', () => {
  const stop: TranscriptStop = { index: 0, elementPath: buttonAt(3), announcement: [] };
  const draft = {
    rule: 'voicing/missing-name', layer: 'voicing', severity: 'serious' as const, evidenceClass: 'deterministic' as const,
    screenId: 'jobs', elementPath: buttonAt(3), elementName: null, role: null, whatUserExperiences: '', why: '', fix: '',
    evidence: {}, confidence: 'fail' as const,
  };

  it('leaves the draft for the read at return when no rows were recorded', () => {
    expect(carryStopRow(draft, stop, undefined)).toEqual(draft);
  });

  it('carries a failed read when the row was read where focus no longer was, or not read at all', () => {
    const elsewhere = new Map<number, StopRow>([[0, { path: buttonAt(2), row: { kind: 'none' } }]]);
    expect(carryStopRow(draft, stop, elsewhere).evidence.extra?.[ROW_READ_KEY]).toEqual({ kind: 'unkeyed', reason: 'read-failed' });
    expect(carryStopRow(draft, stop, new Map()).evidence.extra?.[ROW_READ_KEY]).toEqual({ kind: 'unkeyed', reason: 'read-failed' });
  });

  it('leaves a preview draft as it is', () => {
    const preview = { ...draft, evidenceClass: 'preview' as const, confidence: 'unverified' as const };
    expect(carryStopRow(preview, stop, new Map())).toEqual(preview);
  });
});

describe('readingStopRows', () => {
  it('reads the row before it hands the stop on, and a focus path that cannot be read is a failed read', async () => {
    const order: string[] = [];
    const rows = new Map<number, StopRow>();
    const next = {
      start: () => order.push('start'),
      before: async () => {
        order.push('before');
      },
      after: async () => {
        order.push('after');
      },
      threw: () => order.push('threw'),
    };
    const observer = readingStopRows(rows, next);
    const page = makeFakePage({
      activePath: async () => {
        throw new Error('target closed');
      },
      rowContext: async () => {
        order.push('row');
        return { kind: 'none' };
      },
    });
    observer.start(null);
    await observer.before(page, { do: 'tab' }, 0);
    await observer.after(page, { do: 'tab' }, 0, { settle: null, drain: null });
    observer.threw({ do: 'tab' }, 1, new Error('x'));
    expect(order).toEqual(['start', 'before', 'after', 'threw']);
    expect(rows.get(0)).toEqual({ path: '', row: { kind: 'unkeyed', reason: 'read-failed' } });
  });
});
