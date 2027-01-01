/**
 * A finding's table row is read on the page the provider judged, before a later provider changes
 * the page. axe and the PatternFly rulepack name an element by its place among its siblings, so a
 * probe that inserts a detail row moves every row below it, and a row read after that would name
 * the control one row up. These tests stand in a fake page whose rows move when something clicks.
 */
import { describe, expect, it } from 'vitest';
import type { Draft, ElementTarget, Page, Provider, ProviderContext, RowContextRead } from '../../src/contracts/index.js';
import { makeFakePage } from '../../src/deps/fakes.js';
import { runProviders } from '../../src/providers/index.js';
import { attachRowScopeToDrafts, readDraftRowsNow, ROW_READ_KEY, ROW_TARGET_KEY } from '../../src/providers/row-scope.js';
import { probeDialogs, probeMenus } from '../../src/providers/rulepack/probes.js';
import { SEL } from '../../src/providers/rulepack/selectors.js';
import { testConfig } from '../helpers.js';

const SCREEN = { id: 'jobs', url: 'http://app.test/jobs' };
const GAMMA_PATH = 'tr:nth-child(3) > td:nth-child(3) > button';

function draft(over: Partial<Draft> = {}): Draft {
  return {
    rule: 'button-name', layer: 'axe', severity: 'critical', evidenceClass: 'deterministic',
    screenId: SCREEN.id, elementPath: GAMMA_PATH, elementName: null,
    role: null, whatUserExperiences: '', why: '', fix: '', evidence: {}, confidence: 'fail',
    ...over,
  };
}

const keyed = (key: string): RowContextRead => ({
  kind: 'keyed',
  table: '[["label","Jobs"]]',
  source: 'header',
  key,
  role: 'button',
  path: 'td:nth-child(3) > button:nth-child(1)',
  otherKeys: ['alpha', 'beta', 'gamma'].filter((other) => other !== key),
  otherTables: [],
});

/**
 * A page with rows alpha, beta, and gamma. A click inserts a detail row under alpha, so the third
 * row is beta from then on. Every row read is counted.
 */
function movingRows(): { page: Page; reads: () => number; clicks: () => number } {
  let clicks = 0;
  let reads = 0;
  const page = makeFakePage({
    click: async () => {
      clicks += 1;
    },
    rowContext: async (target: ElementTarget) => {
      reads += 1;
      if (target !== GAMMA_PATH) return { kind: 'unreadable', reason: 'element-missing' };
      return keyed(clicks === 0 ? 'gamma' : 'beta');
    },
  });
  return { page, reads: () => reads, clicks: () => clicks };
}

function rowOf(d: Draft): unknown {
  return d.evidence.extra?.[ROW_READ_KEY];
}

function rowScopeOf(d: Draft): Record<string, unknown> {
  const scope = d.evidence.extra?.['rowScope'];
  if (typeof scope !== 'object' || scope === null) throw new Error('expected a row scope');
  return scope as Record<string, unknown>;
}

describe('readDraftRowsNow', () => {
  it('reads the row now and keeps it when the rows move before the late read', async () => {
    const { page, reads } = movingRows();
    const [read] = await readDraftRowsNow(page, [draft()]);
    expect(rowOf(read!)).toMatchObject({ kind: 'scoped' });
    await page.click('button[aria-expanded]');

    const late = await attachRowScopeToDrafts(page, SCREEN, [read!]);
    const [atScan] = (await attachRowScopeToDrafts(movingRows().page, SCREEN, [draft()])).drafts;
    // The row is gamma's, as it was when the draft was made, not beta's, which the path names now.
    expect(rowScopeOf(late.drafts[0]!)).toEqual(rowScopeOf(atScan!));
    expect(late.gaps).toEqual([]);
    // The late read does not read a row the draft already carries, so the read moved, it did not
    // double.
    expect(reads()).toBe(1);
  });

  it('gives the same row scope as the late read on a page that holds still', async () => {
    const { page } = movingRows();
    const early = await attachRowScopeToDrafts(page, SCREEN, await readDraftRowsNow(page, [draft()]));
    const late = await attachRowScopeToDrafts(page, SCREEN, [draft()]);
    expect(early).toEqual(late);
  });

  it('carries a read that fails as its reason, and the late pass marks the draft unverified', async () => {
    const page = makeFakePage({
      rowContext: async () => {
        throw new Error('target closed');
      },
    });
    const [read] = await readDraftRowsNow(page, [draft()]);
    expect(rowOf(read!)).toEqual({ kind: 'unkeyed', reason: 'read-failed' });
    const out = await attachRowScopeToDrafts(makeFakePage(), SCREEN, [read!]);
    expect(out.drafts[0]!.confidence).toBe('unverified');
    expect(out.drafts[0]!.evidence.extra?.['rowScope']).toBeUndefined();
    expect(out.gaps).toHaveLength(1);
  });

  it('reads by the target a provider left, and a target that is not one as a failed read', async () => {
    const seen: ElementTarget[] = [];
    const page = makeFakePage({
      rowContext: async (target) => {
        seen.push(target);
        return { kind: 'none' };
      },
    });
    const target = [['#frame'], ['button']];
    const [good, bad] = await readDraftRowsNow(page, [
      draft({ evidence: { extra: { [ROW_TARGET_KEY]: target } } }),
      draft({ evidence: { extra: { [ROW_TARGET_KEY]: 'not a target' } } }),
    ]);
    expect(seen).toEqual([target]);
    expect(rowOf(good!)).toEqual({ kind: 'none' });
    expect(rowOf(bad!)).toEqual({ kind: 'unkeyed', reason: 'read-failed' });
    // The target stays for the late pass, which removes both keys from the draft.
    expect(good!.evidence.extra?.[ROW_TARGET_KEY]).toEqual(target);
  });

  it('leaves a preview draft and a draft that already carries a row as they are', async () => {
    const { page, reads } = movingRows();
    const preview = draft({ evidenceClass: 'preview' });
    const carried = draft({ evidence: { extra: { [ROW_READ_KEY]: { kind: 'none' } } } });
    const out = await readDraftRowsNow(page, [preview, carried]);
    expect(out).toEqual([preview, carried]);
    expect(reads()).toBe(0);
  });
});

describe('runProviders reads rows before a provider changes the page', () => {
  const ctxFor = (page: Page): ProviderContext => ({ page, screen: SCREEN, config: testConfig() });

  it('reads the rows of a provider that only reads the page before a provider that clicks runs', async () => {
    const { page } = movingRows();
    const reader: Provider = { id: 'reader', layer: 'axe', capabilities: ['live'], run: async () => [draft()] };
    const clicker: Provider = {
      id: 'clicker',
      layer: 'pf',
      capabilities: ['live'],
      mutatesPageState: true,
      run: async (ctx) => {
        await ctx.page.click('button[aria-expanded]');
        return [];
      },
    };
    // The clicker is listed first, and runs last, as every provider that changes the page does.
    const result = await runProviders([clicker, reader], ctxFor(page), ['live']);
    const [atScan] = await readDraftRowsNow(movingRows().page, [draft()]);
    expect(rowOf(result.drafts[0]!)).toEqual(rowOf(atScan!));
  });

  it('reads the rows of a provider that changes the page when it returns, before a later provider runs', async () => {
    // A flow judges the page as its last step left it. A later flow that moves the rows must not
    // change which row the earlier flow's draft is keyed by.
    const { page, reads } = movingRows();
    const flowA: Provider = { id: 'flow-a', layer: 'flow', capabilities: ['live'], mutatesPageState: true, navigatesOnPurpose: true, run: async () => [draft()] };
    const flowB: Provider = {
      id: 'flow-b',
      layer: 'flow',
      capabilities: ['live'],
      mutatesPageState: true,
      navigatesOnPurpose: true,
      run: async (ctx) => {
        await ctx.page.click('#sort');
        return [];
      },
    };
    const result = await runProviders([flowA, flowB], ctxFor(page), ['live']);
    const [atScan] = await readDraftRowsNow(movingRows().page, [draft()]);
    expect(rowOf(result.drafts[0]!)).toEqual(rowOf(atScan!));
    expect(reads()).toBe(1);
  });

  it('does not read again a row a provider that changes the page already carries', async () => {
    const { page, reads } = movingRows();
    const carried = draft({ evidence: { extra: { [ROW_READ_KEY]: { kind: 'none' } } } });
    const changer: Provider = { id: 'changer', layer: 'pf', capabilities: ['live'], mutatesPageState: true, run: async () => [carried] };
    const result = await runProviders([changer], ctxFor(page), ['live']);
    expect(result.drafts).toEqual([carried]);
    expect(reads()).toBe(0);
  });
});

describe('the PatternFly probes read each control row before they act on it', () => {
  it('reads the row of each dialog trigger before its own click', async () => {
    // Two controls promise a dialog and open none. Each control's row is read before the probe
    // clicks it, so a click that moves its own row cannot change the row its drafts carry.
    let clicks = 0;
    const rowsAtRead: number[] = [];
    const page = makeFakePage({
      queryAll: async (selector: string) => (selector.includes('aria-haspopup') ? [{ selector: '#first' }, { selector: '#second' }] : []),
      axAt: async () => ({ name: 'Open', role: 'button', states: {} }),
      getAttribute: async (_selector: string, name: string) => (name === 'aria-haspopup' ? 'dialog' : null),
      click: async () => {
        clicks += 1;
      },
      rowContext: async () => {
        rowsAtRead.push(clicks);
        return { kind: 'none' };
      },
    });
    const drafts = await probeDialogs({ page, screen: SCREEN, config: testConfig() });
    expect(drafts).toHaveLength(2);
    expect(drafts.every((d) => rowOf(d) !== undefined)).toBe(true);
    expect(rowsAtRead).toEqual([0, 1]);
  }, 30_000);

  /**
   * A table whose rows alpha, beta, and gamma each hold one control at the same place. Activating a
   * row's control opens a popup; Escape closes it and moves that row to the top. Gamma's popup takes
   * no focus, so the probe reports gamma's control, and closing it moves gamma's row away from the
   * place the control's path names. Every row read is counted.
   */
  function rowsMoveOnClose(popup: string): { page: Page; reads: () => number } {
    let rows = ['alpha', 'beta', 'gamma'];
    let opened: string | null = null;
    let toggle = '';
    let reads = 0;
    const at = (target: ElementTarget): number => Number(/tr:nth-child\((\d+)\)/.exec(String(target))?.[1] ?? '0');
    const page = makeFakePage({
      queryAll: async (selector: string) =>
        selector === SEL.dialogTrigger || selector === SEL.menuToggle
          ? [1, 2, 3].map((n) => ({ selector: `tbody > tr:nth-child(${String(n)}) > td:nth-child(3) > button` }))
          : selector === popup && opened !== null
            ? [{ selector: '#popup' }]
            : [],
      getAttribute: async (selector: string, name: string) =>
        name === 'aria-haspopup'
          ? (popup === SEL.dialog ? 'dialog' : 'menu')
          : name === 'aria-expanded'
            ? (opened !== null && selector === toggle ? 'true' : 'false')
            : null,
      click: async (selector: string) => {
        opened = rows[at(selector) - 1] ?? null;
      },
      axAt: async selector => ({ name: 'Edit', role: selector === '#popup' ? 'dialog' : 'button', states: {} }),
      activeElementWithin: async () => opened !== 'gamma',
      activeElementIs: async () => true,
      focus: async selector => { toggle = selector; return true; },
      menuItemState: async () => opened === 'gamma' ? 'missed' : 'reached',
      press: async key => {
        if (key === 'Enter') opened = rows[at(toggle) - 1] ?? null;
        if (key !== 'Escape') return;
        const closing = opened;
        if (closing === null) return;
        rows = [closing, ...rows.filter((row) => row !== closing)];
        opened = null;
      },
      rowContext: async (target: ElementTarget) => {
        reads += 1;
        return keyed(rows[at(target) - 1] ?? '');
      },
    });
    return { page, reads: () => reads };
  }

  async function rowScopeIn(key: string, d: Draft): Promise<Record<string, unknown>> {
    const page = makeFakePage({ rowContext: async () => keyed(key) });
    return rowScopeOf((await attachRowScopeToDrafts(page, SCREEN, [{ ...d, evidence: {} }])).drafts[0]!);
  }

  it('keys a dialog probe draft by the row of the trigger it clicked, when closing the dialog moves that row', async () => {
    const { page, reads } = rowsMoveOnClose(SEL.dialog);
    const drafts = await probeDialogs({ page, screen: SCREEN, config: testConfig() });
    expect(drafts.map((d) => d.rule)).toEqual(['pf-focus-into-dialog']);
    const out = await attachRowScopeToDrafts(page, SCREEN, drafts);
    expect(out.gaps).toEqual([]);
    for (const d of out.drafts) expect(rowScopeOf(d)).toEqual(await rowScopeIn('gamma', d));
    // One read per trigger the probe clicked, before the click, and none after it.
    expect(reads()).toBe(3);
  }, 60_000);

  it('keys a menu probe draft by the row of the toggle it opened, when closing the menu moves that row', async () => {
    const { page, reads } = rowsMoveOnClose(SEL.menu);
    const drafts = await probeMenus({ page, screen: SCREEN, config: testConfig() });
    expect(drafts.map((d) => d.rule)).toEqual(['pf-kebab-expanded-state']);
    const out = await attachRowScopeToDrafts(page, SCREEN, drafts);
    expect(out.gaps).toEqual([]);
    expect(rowScopeOf(out.drafts[0]!)).toEqual(await rowScopeIn('gamma', out.drafts[0]!));
    expect(reads()).toBe(3);
  }, 60_000);
});
