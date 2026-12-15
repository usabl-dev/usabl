/**
 * Through run(): a finding's table row is the row of the element the check judged, even when the
 * rows move later in the same scan. Each case has a floor that accepts the accessibility barrier in
 * one row, and a page where a check judges a control in row gamma and the rows then move, so the
 * control's place names alpha's or beta's row by the end of the scan. The accessibility barrier in
 * gamma is new and must block. Keyed as the row now at its old place, it would read as carried.
 */
import { describe, expect, it } from 'vitest';
import type { Deps, Draft, ElementTarget, Page, Provider, Requirement, Result, RowContextRead, UsablConfig } from '../src/contracts/index.js';
import { makeFakeDeps, makeFakePage } from '../src/deps/fakes.js';
import { mapRequirementsToProviders } from '../src/intake/map-to-providers.js';
import { computeIdentity } from '../src/primitives/identity.js';
import { makeCheckRunner } from '../src/providers/check-runner.js';
import { makeStepRunner } from '../src/providers/keyboard-walk/steps.js';
import { attachRowScopeToDrafts } from '../src/providers/row-scope.js';
import { probeDialogs } from '../src/providers/rulepack/probes.js';
import { SEL } from '../src/providers/rulepack/selectors.js';
import { run } from '../src/run.js';

const URL = 'http://app.test/jobs';
const SCREEN = { id: 'jobs', url: URL };
const NAMES = ['alpha', 'beta', 'gamma'];

const keyed = (key: string): RowContextRead => ({
  kind: 'keyed',
  table: '[["label","Jobs"]]',
  source: 'header',
  key,
  role: 'button',
  path: 'td:nth-child(3) > button:nth-child(1)',
  otherKeys: NAMES.filter((other) => other !== key),
  otherTables: [],
});

/** The button in the third cell of body row n, named by its place, as axe and the probes name it. */
const buttonAt = (n: number): string => `tbody > tr:nth-child(${String(n)}) > td:nth-child(3) > button`;

/** The rows of a fake table, in order. A row that is not one of the three jobs has no key. */
function rowAt(rows: readonly string[], target: ElementTarget): RowContextRead {
  const n = Number(/tr:nth-child\((\d+)\)/.exec(String(target))?.[1] ?? '0');
  const key = rows[n - 1];
  return key !== undefined && NAMES.includes(key) ? keyed(key) : { kind: 'none' };
}

const config = (promoted: string[] = []): UsablConfig => ({
  appBaseUrl: 'http://app.test',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
  surfaces: [{ id: 'jobs', url: URL, files: ['src/JobsPage.tsx'] }],
  guardedPaths: ['usabl.config.json'],
  ...(promoted.length > 0 ? { promotedObligations: promoted } : {}),
});

function depsFor(cfg: UsablConfig, providers: Provider[], page: Page, floorJson: string): Deps {
  const files = { 'usabl.config.json': '{}', 'src/JobsPage.tsx': 'export {};\n', '.usabl-evidence.json': floorJson };
  const base = makeFakeDeps({ files, headContents: files, changed: [{ code: 'M', path: 'src/JobsPage.tsx' }] });
  return {
    ...base,
    checkRunner: makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers,
      config: cfg,
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 2,
    }),
  };
}

/** A floor that accepts each of these rules once, on the button in the named row. */
async function floorAccepting(row: string, rules: Array<{ layer: string; rule: string }>): Promise<string> {
  const page = makeFakePage({ rowContext: async () => keyed(row) });
  const drafts: Draft[] = rules.map(({ layer, rule }) => ({
    rule, layer, severity: 'serious', evidenceClass: 'deterministic', screenId: 'jobs', elementPath: buttonAt(1),
    elementName: null, role: null, whatUserExperiences: '', why: '', fix: '', evidence: {}, confidence: 'fail',
  }));
  const scoped = (await attachRowScopeToDrafts(page, SCREEN, drafts)).drafts;
  const entries = scoped.map((d) => {
    const id = computeIdentity(d);
    return { screenId: 'jobs', layer: d.layer, rule: d.rule, elementKey: id.elementKey, identityBasis: id.identityBasis, count: 1 };
  });
  return JSON.stringify({ version: 3, entries });
}

function statusOf(result: Result, rule: string): string[] {
  return result.findings.filter((f) => f.rule === rule && f.identityBasis === 'row').map((f) => f.status);
}

describe('a flow draft, after a later flow moves the rows', () => {
  it('blocks the new accessibility barrier in gamma when a later flow reverses the rows', async () => {
    const state = { rows: [...NAMES] };
    const page = makeFakePage({
      currentUrl: async () => URL,
      click: async () => {
        state.rows = [...state.rows].reverse();
      },
      rowContext: async (target) => rowAt(state.rows, target),
    });
    // Flow A ends with focus on gamma's button and judges it. Flow B then sorts the table.
    const flowA: Provider = {
      id: 'intake:a', layer: 'intake-flow', capabilities: ['live'], mutatesPageState: true, navigatesOnPurpose: true,
      run: async () => [{
        rule: 'intake:a', layer: 'intake-flow', severity: 'serious', evidenceClass: 'deterministic', screenId: 'jobs',
        elementPath: buttonAt(3), elementName: null, role: null, whatUserExperiences: '', why: '', fix: '', evidence: {}, confidence: 'fail',
      }],
    };
    const flowB: Provider = {
      id: 'intake:b', layer: 'intake-flow', capabilities: ['live'], mutatesPageState: true, navigatesOnPurpose: true,
      run: async (ctx) => {
        await ctx.page.click('#sort-by-name');
        return [];
      },
    };
    const floor = await floorAccepting('alpha', [{ layer: 'intake-flow', rule: 'intake:a' }]);
    const result = await run(depsFor(config(), [flowA, flowB], page, floor), config());
    expect(statusOf(result, 'intake:a')).toEqual(['new']);
    expect(result.verdict).toBe('regression');
  });
});

describe('a dialog probe draft, when closing the dialog moves its row', () => {
  it('blocks the new accessibility barrier in gamma when each closed dialog moves its row to the top', async () => {
    // Each row has an Edit button that promises a dialog. Gamma's dialog takes no focus. Closing a
    // dialog moves its row to the top of the table, so gamma's place names alpha's row after it.
    const state = { rows: [...NAMES], opened: null as string | null };
    const page = makeFakePage({
      currentUrl: async () => URL,
      queryAll: async (selector) =>
        selector === SEL.dialogTrigger
          ? [1, 2, 3].map((n) => ({ selector: buttonAt(n) }))
          : selector === SEL.dialog && state.opened !== null
            ? [{ selector: '#edit-dialog' }]
            : [],
      getAttribute: async (_selector, name) => (name === 'aria-haspopup' ? 'dialog' : null),
      click: async (selector) => {
        const key = rowAt(state.rows, selector);
        state.opened = key.kind === 'keyed' ? key.key : null;
      },
      axAt: async selector => selector === '#edit-dialog' && state.opened ? { name: 'Edit', role: 'dialog', states: {} } : null,
      activeElementWithin: async () => state.opened !== 'gamma',
      // Focus returns to each trigger when its dialog closes. The body never holds focus.
      activeElementIs: async (selector) => selector !== 'body',
      press: async () => {
        const opened = state.opened;
        if (opened === null) return;
        state.rows = [opened, ...state.rows.filter((row) => row !== opened)];
        state.opened = null;
      },
      rowContext: async (target) => rowAt(state.rows, target),
    });
    const probe: Provider = {
      id: 'dialog-probe', layer: 'pf', capabilities: ['live'], mutatesPageState: true,
      run: async (ctx) => probeDialogs(ctx),
    };
    const floor = await floorAccepting('alpha', [
      { layer: 'pf', rule: 'pf-focus-into-dialog' },
      { layer: 'pf', rule: 'pf-modal-focus-return' },
    ]);
    const result = await run(depsFor(config(), [probe], page, floor), config());
    expect(statusOf(result, 'pf-focus-into-dialog')).toEqual(['new']);
    expect(statusOf(result, 'pf-modal-focus-return')).toEqual([]);
    expect(result.verdict).toBe('regression');
  }, 60_000);
});

describe('a voice contract draft, after a later step of the same contract moves the rows', () => {
  it('blocks the new accessibility barrier in gamma when a later step inserts a detail row above it', async () => {
    // Step 0 moves focus to gamma's unnamed button. Step 1 clicks alpha's Show details, which
    // inserts a detail row under alpha, so gamma's place names beta's row from then on.
    const state = { rows: [...NAMES], focus: buttonAt(3) };
    const page = makeFakePage({
      currentUrl: async () => URL,
      tab: async () => {
        state.focus = buttonAt(3);
      },
      click: async (selector) => {
        if (selector === '#alpha-details') state.rows = ['alpha', 'detail', 'beta', 'gamma'];
        state.focus = selector;
      },
      activePath: async () => state.focus,
      activeNode: async () => ({ name: null, role: 'button', states: {} }),
      rowContext: async (target) => rowAt(state.rows, target),
      focusedRowContext: async () => rowAt(state.rows, state.focus),
    });
    const requirement: Requirement = {
      id: 'pick',
      kind: 'voice',
      surface: 'jobs',
      description: 'Pick a job',
      approved: true,
      assertion: {
        type: 'voice',
        steps: [{ do: 'tab' }, { do: 'click', selector: '#alpha-details' }],
        obligations: [{ class: 'named-target', afterStep: 0, requiredTokens: [], mustAnnounce: false }],
      },
    };
    const cfg = config(['named-target']);
    const providers = mapRequirementsToProviders({ version: 1, requirements: [requirement] });
    // The floor accepts the missing name in row beta, the row at gamma's old place once the
    // detail row is in.
    const floor = await floorAccepting('beta', [{ layer: 'voicing', rule: 'intake:pick/missing-name' }]);
    const result = await run(depsFor(cfg, providers, page, floor), cfg);
    expect(statusOf(result, 'intake:pick/missing-name')).toEqual(['new']);
    expect(result.verdict).toBe('regression');
  });
});
