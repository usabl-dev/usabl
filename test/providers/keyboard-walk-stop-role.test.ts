import { describe, expect, it } from 'vitest';
import type { AxNode, Draft, Page, ProviderOutput, StopElementFacts, UsablConfig } from '../../src/contracts/index.js';
import { makeFakePage } from '../../src/deps/fakes.js';
import { makeCoreProviders } from '../../src/providers/core-stack.js';
import { makeKeyboardWalkProvider, type KeyboardWalkProviderOptions } from '../../src/providers/keyboard-walk/index.js';
import {
  STOP_ROLE_CLASS,
  STOP_ROLE_REREAD_CAP_MS,
  STOP_ROLE_REREAD_WAIT_MS,
  STOP_ROLE_RULE,
} from '../../src/providers/keyboard-walk/stop-role.js';
import { ROW_READ_KEY } from '../../src/providers/row-scope.js';
import { draftsOf, gapsOf, testConfig } from '../helpers.js';

const SCREEN = { id: 'cards', url: 'http://127.0.0.1:5173/cards' };
const BODY_PATH = 'html > body:nth-child(2)';
// A name that holds an email address. It is page text, and no draft of this rule may carry it.
const PRIVATE_NAME = 'ana@example.com';

const PLAIN: StopElementFacts = { frame: false, scrolls: false, scrollSetUp: false };

// One Tab stop of a scripted page. `later` is what the page shows once the walk has waited at this
// stop: a role that arrived, or focus that moved.
interface ScriptedStop {
  path: string;
  node: AxNode | null;
  element?: StopElementFacts | null;
  later?: { path?: string; node?: AxNode | null };
}

const generic = (path: string, extra: Partial<ScriptedStop> = {}): ScriptedStop => ({
  path,
  node: { name: PRIVATE_NAME, role: 'generic', states: {} },
  ...extra,
});
const button = (path: string, name: string | null = 'Save'): ScriptedStop => ({ path, node: { name, role: 'button', states: {} } });

interface Scripted {
  page: Page;
  calls: Map<string, number>;
  waits: number[];
}

// A page whose Tab order is the stops, then the body, then the first stop again, as in Chromium. Each
// page method counts its calls, so a test can tell how many reads one walk made.
function scriptedPage(stops: ScriptedStop[], clock?: { advance: (ms: number) => void }): Scripted {
  let cursor = -1;
  let waited = false;
  const calls = new Map<string, number>();
  const waits: number[] = [];
  const count = (name: string) => calls.set(name, (calls.get(name) ?? 0) + 1);
  const index = () => (cursor > stops.length ? (cursor - stops.length - 1) % (stops.length + 1) : cursor);
  const stop = () => stops[index()];
  const onBody = () => index() === stops.length;
  const page = makeFakePage({
    focusBody: async () => {
      count('focusBody');
      cursor = -1;
    },
    tab: async () => {
      count('tab');
      cursor += 1;
      waited = false;
    },
    activePath: async () => {
      count('activePath');
      if (onBody()) return BODY_PATH;
      const current = stop();
      return waited && current?.later?.path !== undefined ? current.later.path : (current?.path ?? '');
    },
    activeNode: async () => {
      count('activeNode');
      if (onBody()) return null;
      const current = stop();
      return waited && current?.later !== undefined && 'node' in current.later ? (current.later.node ?? null) : (current?.node ?? null);
    },
    activeElementKey: async () => {
      count('activeElementKey');
      return onBody() ? null : `node-${index()}`;
    },
    activeFocusUnreadable: async () => {
      count('activeFocusUnreadable');
      return null;
    },
    activeElementIs: async (selector: string) => {
      count('activeElementIs');
      return selector === 'body' && onBody();
    },
    activeModalDialogs: async () => {
      count('activeModalDialogs');
      return [];
    },
    activeStopFacts: async () => {
      count('activeStopFacts');
      const current = stop();
      return { modals: [], element: current?.element === undefined ? PLAIN : current.element };
    },
    focusedRowContext: async () => {
      count('focusedRowContext');
      return { kind: 'none' };
    },
    drainAnnouncements: async () => {
      count('drainAnnouncements');
      return [];
    },
  });
  // The walk's wait. It moves the page on to what it shows later, and the clock by the wait.
  const sleep = async (ms: number) => {
    waits.push(ms);
    waited = true;
    clock?.advance(ms);
  };
  return { page: Object.assign(page, { sleep }), calls, waits };
}

async function walk(
  scripted: Scripted,
  options: KeyboardWalkProviderOptions = {},
  config: UsablConfig = testConfig(),
): Promise<ProviderOutput> {
  const sleep = (scripted.page as Page & { sleep: (ms: number) => Promise<void> }).sleep;
  const provider = makeKeyboardWalkProvider({ stopRole: true, sleep, ...options });
  const output = await provider.run({ page: scripted.page, screen: SCREEN, config });
  return Array.isArray(output) ? { drafts: output } : output;
}

const ruleDrafts = (output: ProviderOutput): Draft[] => draftsOf(output).filter((draft) => draft.rule === STOP_ROLE_RULE);
const walkDrafts = (output: ProviderOutput): Draft[] => draftsOf(output).filter((draft) => draft.rule !== STOP_ROLE_RULE);
const reasonOf = (draft: Draft | undefined): unknown => draft?.evidence.extra?.['reason'];

describe('voicing/stop-no-role in the keyboard walk', () => {
  it('reports a focusable element with the generic role, with the stop and role as its only evidence', async () => {
    const scripted = scriptedPage([button('#save'), generic('#card')]);

    const output = await walk(scripted);

    expect(ruleDrafts(output)).toEqual([
      {
        rule: STOP_ROLE_RULE,
        layer: 'voicing',
        severity: 'serious',
        evidenceClass: 'preview',
        screenId: SCREEN.id,
        elementPath: '#card',
        elementName: null,
        role: 'generic',
        whatUserExperiences: expect.any(String),
        why: expect.any(String),
        fix: 'Use a native control, or give the element the role it acts as, so a screen reader can say what it is.',
        evidence: { role: { value: 'generic', source: 'ax-tree', fromTree: true }, extra: { stop: 2 } },
        confidence: 'fail',
      },
    ]);
    // The walk record keeps what each stop said, for checkPage's blank-page check, and is never a
    // draft. No draft holds the name.
    expect(JSON.stringify(draftsOf(output))).not.toContain(PRIVATE_NAME);
    expect(gapsOf(output)).toEqual([]);
    // A preview draft takes no row read.
    expect(scripted.calls.get('focusedRowContext') ?? 0).toBe(0);
    // A role that has not arrived after the wait is a finding: the stop was read twice.
    expect(scripted.waits).toEqual([STOP_ROLE_REREAD_WAIT_MS]);
  });

  it('reports the none and presentation roles too', async () => {
    const output = await walk(
      scriptedPage([
        { path: '#a', node: { name: null, role: 'none', states: {} } },
        { path: '#b', node: { name: null, role: 'presentation', states: {} } },
      ]),
    );

    expect(ruleDrafts(output).map((draft) => [draft.elementPath, draft.role, draft.confidence])).toEqual([
      ['#a', 'none', 'fail'],
      ['#b', 'presentation', 'fail'],
    ]);
  });

  it('says nothing about a stop the walk itself judges, or a stop with a role', async () => {
    const output = await walk(
      scriptedPage([button('#named'), button('#unnamed', null), { path: '#gone', node: null }, { path: '#link', node: { name: null, role: 'link', states: {} } }]),
    );

    expect(ruleDrafts(output)).toEqual([]);
    expect(walkDrafts(output).map((draft) => [draft.rule, draft.elementPath])).toEqual([
      ['keyboard-walk-unnamed-interactive', '#unnamed'],
      ['keyboard-walk-unconfirmed-focus', '#gone'],
      ['keyboard-walk-unnamed-interactive', '#link'],
    ]);
  });

  it('reports a node whose role read came back empty as a gap', async () => {
    const output = await walk(scriptedPage([{ path: '#odd', node: { name: null, role: null, states: {} } }]));

    const [draft] = ruleDrafts(output);
    expect(draft).toMatchObject({ confidence: 'unverified', evidenceClass: 'preview', role: null, elementPath: '#odd' });
    expect(reasonOf(draft)).toBe('role read empty');
    expect(draft?.evidence.extra?.['stop']).toBe(1);
  });

  it('never reports a scroll container or a frame, and reports a scroller that does not overflow as a gap', async () => {
    const scripted = scriptedPage([
      generic('#code', { element: { frame: false, scrolls: true, scrollSetUp: true } }),
      generic('#frame', { element: { frame: true, scrolls: false, scrollSetUp: false } }),
      generic('#empty-scroller', { element: { frame: false, scrolls: false, scrollSetUp: true } }),
      generic('#unread', { element: null }),
    ]);

    const output = await walk(scripted);

    expect(ruleDrafts(output).map((draft) => [draft.elementPath, draft.confidence, reasonOf(draft)])).toEqual([
      ['#empty-scroller', 'unverified', 'scroller without overflow'],
      ['#unread', 'unverified', 'scroll read failed'],
    ]);
    // None of these stops is read again.
    expect(scripted.waits).toEqual([]);
  });

  it('reads a failing stop again once, and reports a role that arrived as a gap, never a pass', async () => {
    const scripted = scriptedPage([generic('#late', { later: { node: { name: null, role: 'button', states: {} } } })]);

    const output = await walk(scripted);

    const [draft] = ruleDrafts(output);
    expect(draft).toMatchObject({ confidence: 'unverified', role: 'generic', elementPath: '#late' });
    expect(reasonOf(draft)).toBe('role arrived after focus');
    expect(scripted.waits).toEqual([STOP_ROLE_REREAD_WAIT_MS]);
  });

  it('reports focus that moved before the second read as a gap', async () => {
    const scripted = scriptedPage([generic('#moves', { later: { path: '#elsewhere', node: { name: 'Next', role: 'button', states: {} } } })]);

    const output = await walk(scripted);

    const [draft] = ruleDrafts(output);
    expect(draft).toMatchObject({ confidence: 'unverified', role: 'generic', elementPath: '#moves' });
    expect(reasonOf(draft)).toBe('focus moved before re-read');
  });

  it('caps the waits of one walk, and reports each failing stop after the cap as a gap', async () => {
    const reReads = STOP_ROLE_REREAD_CAP_MS / STOP_ROLE_REREAD_WAIT_MS;
    const stops = Array.from({ length: reReads + 2 }, (_, i) => generic(`#card-${i}`));
    const scripted = scriptedPage(stops);

    const output = await walk(scripted);

    const drafts = ruleDrafts(output);
    expect(drafts).toHaveLength(reReads + 2);
    expect(drafts.slice(0, reReads).every((draft) => draft.confidence === 'fail')).toBe(true);
    expect(drafts.slice(reReads).map(reasonOf)).toEqual(['role not re-read', 'role not re-read']);
    expect(scripted.waits.reduce((sum, ms) => sum + ms, 0)).toBe(STOP_ROLE_REREAD_CAP_MS);
    expect(gapsOf(output)).toEqual([]);
  });

  it('adds the time of each second read to the walk deadline, so the rule cannot cut the walk short', async () => {
    let time = 0;
    const clock = { advance: (ms: number) => (time += ms) };
    const stops = Array.from({ length: 8 }, (_, i) => generic(`#card-${i}`));
    const scripted = scriptedPage(stops, clock);

    // Only the waits move this clock. Without the rule the walk spends no time at all, so a deadline
    // that does not grow by each wait would cut it short after the fourth.
    const output = await walk(scripted, { wallClockMs: 1_000, now: () => time });

    expect(gapsOf(output)).toEqual([]);
    expect(output.walk?.complete).toBe(true);
    expect(ruleDrafts(output)).toHaveLength(8);
  });

  it('gives the same drafts on two walks of the same page', async () => {
    const stops = [button('#save'), generic('#card'), generic('#late', { later: { node: { name: null, role: 'button', states: {} } } })];

    const first = await walk(scriptedPage(stops));
    const second = await walk(scriptedPage(stops));

    expect(draftsOf(second)).toEqual(draftsOf(first));
  });

  it('leaves the walk own drafts and gaps as they are without the rule', async () => {
    const stops = [button('#save'), generic('#card'), button('#unnamed', null), { path: '#gone', node: null }, generic('#late', { later: { node: { name: null, role: 'button', states: {} } } })];

    const withRule = await walk(scriptedPage(stops));
    const without = await walk(scriptedPage(stops), { stopRole: false });

    expect(walkDrafts(withRule)).toEqual(draftsOf(without));
    expect(gapsOf(withRule)).toEqual(gapsOf(without));
    expect(ruleDrafts(without)).toEqual([]);
  });

  it('runs no rule and makes no new read when the option is left out', async () => {
    const scripted = scriptedPage([generic('#card')]);
    const provider = makeKeyboardWalkProvider();

    const output = await provider.run({ page: scripted.page, screen: SCREEN, config: testConfig() });

    expect(ruleDrafts(Array.isArray(output) ? { drafts: output } : output)).toEqual([]);
    expect(scripted.calls.get('activeStopFacts') ?? 0).toBe(0);
    expect(scripted.calls.get('activeModalDialogs')).toBe(1);
  });

  it('makes no added read on a stop that passes: the stop facts replace the modal dialog read', async () => {
    const stops = [button('#one'), button('#two'), button('#three')];
    const withRule = scriptedPage(stops);
    const without = scriptedPage(stops);

    await walk(withRule);
    await walk(without, { stopRole: false });

    const total = (calls: Map<string, number>) => [...calls.values()].reduce((sum, n) => sum + n, 0);
    expect(total(withRule.calls)).toBe(total(without.calls));
    expect(withRule.calls.get('activeStopFacts')).toBe(3);
    expect(withRule.calls.get('activeModalDialogs') ?? 0).toBe(0);
    expect(withRule.waits).toEqual([]);
  });

  it('gates only when a person promotes the stop-role class, and then reads the row at the stop', async () => {
    const promoted = scriptedPage([generic('#card'), generic('#empty-scroller', { element: { frame: false, scrolls: false, scrollSetUp: true } })]);
    const output = await walk(promoted, {}, testConfig({ promotedObligations: [STOP_ROLE_CLASS] }));

    expect(ruleDrafts(output).map((draft) => [draft.evidenceClass, draft.confidence])).toEqual([
      ['deterministic', 'fail'],
      ['deterministic', 'unverified'],
    ]);
    for (const draft of ruleDrafts(output)) {
      expect(draft.evidence.extra?.[ROW_READ_KEY]).toBeDefined();
    }
    expect(promoted.calls.get('focusedRowContext')).toBe(2);

    // The contract class focus-role is calibrated apart, so it does not promote this rule.
    const contractClass = await walk(scriptedPage([generic('#card')]), {}, testConfig({ promotedObligations: ['focus-role'] }));
    expect(ruleDrafts(contractClass).map((draft) => draft.evidenceClass)).toEqual(['preview']);
  });

  it('runs on every live scan through the core provider stack', async () => {
    const walkProvider = makeCoreProviders({ wallClockMs: 15_000 }).find((provider) => provider.id === 'keyboard-walk');
    const scripted = scriptedPage([generic('#card', { element: { frame: false, scrolls: false, scrollSetUp: true } })]);

    const output = await walkProvider?.run({ page: scripted.page, screen: SCREEN, config: testConfig() });

    expect(ruleDrafts(Array.isArray(output) ? { drafts: output } : (output ?? { drafts: [] })).map(reasonOf)).toEqual(['scroller without overflow']);
  });
});
