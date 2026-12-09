import { describe, expect, it } from 'vitest';
import type {
  AxNode,
  Draft,
  ElementTarget,
  EvidenceFloor,
  Page,
  ProviderOutput,
  RowContextRead,
  RowUnreadable,
  StopElementFacts,
  UsablConfig,
} from '../../src/contracts/index.js';
import { makeFakePage } from '../../src/deps/fakes.js';
import { gate } from '../../src/gate/index.js';
import { computeIdentity } from '../../src/primitives/identity.js';
import { makeCoreProviders } from '../../src/providers/core-stack.js';
import { makeKeyboardWalkProvider, type KeyboardWalkProviderOptions } from '../../src/providers/keyboard-walk/index.js';
import {
  STOP_ROLE_CLASS,
  STOP_ROLE_REREAD_BUDGET_MS,
  STOP_ROLE_REREAD_WAIT_MS,
  STOP_ROLE_RULE,
  walkPathTarget,
} from '../../src/providers/keyboard-walk/stop-role.js';
import { attachRowScopeToDrafts, readFocusedRow, ROW_READ_KEY, ROW_TARGET_KEY } from '../../src/providers/row-scope.js';
import { draftsOf, gapsOf, testConfig } from '../helpers.js';

const SCREEN = { id: 'cards', url: 'http://127.0.0.1:5173/cards' };
const BODY_PATH = 'html > body:nth-child(2)';
// A name that holds an email address. It is page text, and no draft of this rule may carry it.
const PRIVATE_NAME = 'ana@example.com';
const SHADOW = ' >> ';
const FRAME = ' >> internal:control=enter-frame >> ';

const PLAIN: StopElementFacts = { frame: false, scrolls: false, scrollSetUp: false };

// One Tab stop of a scripted page. `later` is what a read of the stop's element by its path gives
// once the walk has ended: a role that arrived, an element that left, or a read that failed. Left
// out, the element is still there as it was at the stop.
interface ScriptedStop {
  path: string;
  node: AxNode | null;
  element?: StopElementFacts | null;
  // `replaced`: the path now names a new element, put where the one the walk reached was.
  later?: { node?: AxNode | null; unreadable?: RowUnreadable; throws?: true; replaced?: true };
}

const generic = (path: string, extra: Partial<ScriptedStop> = {}): ScriptedStop => ({
  path,
  node: { name: PRIVATE_NAME, role: 'generic', states: {} },
  ...extra,
});
const button = (path: string, name: string | null = 'Save'): ScriptedStop => ({ path, node: { name, role: 'button', states: {} } });
const arrived: ScriptedStop['later'] = { node: { name: 'Open card', role: 'button', states: {} } };

// The target a walk path names, as the Page contract spells it: one entry per document, split at a
// frame, and in each one the selectors split at a shadow root.
const targetOf = (path: string): ElementTarget => path.split(FRAME).map((level) => level.split(SHADOW));

interface Scripted {
  page: Page;
  calls: Map<string, number>;
  // Every page call and every wait, in order.
  log: string[];
  waits: number[];
  targets: ElementTarget[];
}

// A page whose Tab order is the stops, then the body, then the first stop again, as in Chromium. Each
// page method counts its calls and logs them, so a test can tell how many reads one walk made and
// where. `clock` moves on each Tab, each wait, and each read by path, by the times given.
function scriptedPage(
  stops: ScriptedStop[],
  clock?: { advance: (ms: number) => void; tabMs?: number; readMs?: number },
): Scripted {
  let cursor = -1;
  const calls = new Map<string, number>();
  const log: string[] = [];
  const waits: number[] = [];
  const targets: ElementTarget[] = [];
  const count = (name: string) => {
    calls.set(name, (calls.get(name) ?? 0) + 1);
    log.push(name);
  };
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
      clock?.advance(clock.tabMs ?? 0);
    },
    activePath: async () => {
      count('activePath');
      if (onBody()) return BODY_PATH;
      return stop()?.path ?? '';
    },
    activeNode: async () => {
      count('activeNode');
      if (onBody()) return null;
      return stop()?.node ?? null;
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
    axAtTarget: async (target: ElementTarget) => {
      count('axAtTarget');
      targets.push(target);
      clock?.advance(clock.readMs ?? 0);
      const at = stops.findIndex((candidate) => candidate.path !== '' && JSON.stringify(targetOf(candidate.path)) === JSON.stringify(target));
      const found = stops[at];
      if (found === undefined) return { kind: 'unreadable', reason: 'element-missing' };
      if (found.later?.throws === true) throw new Error('the browser could not read the element');
      if (found.later?.unreadable !== undefined) return { kind: 'unreadable', reason: found.later.unreadable };
      // The same key activeElementKey gave at the stop, unless a new element took the old one's place.
      const key = found.later?.replaced === true ? `node-new-${at}` : `node-${at}`;
      return { kind: 'node', key, node: found.later !== undefined && 'node' in found.later ? (found.later.node ?? null) : found.node };
    },
    focusedRowContext: async () => {
      count('focusedRowContext');
      return { kind: 'none' };
    },
    rowContext: async () => {
      count('rowContext');
      return { kind: 'none' };
    },
    rowContextAtKey: async () => {
      count('rowContextAtKey');
      return { kind: 'none' };
    },
    drainAnnouncements: async () => {
      count('drainAnnouncements');
      return [];
    },
  });
  // The walk's wait. It moves the clock by the wait.
  const sleep = async (ms: number) => {
    waits.push(ms);
    log.push('sleep');
    clock?.advance(ms);
  };
  return { page: Object.assign(page, { sleep }), calls, log, waits, targets };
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
const outcomes = (output: ProviderOutput): unknown[][] => ruleDrafts(output).map((draft) => [draft.elementPath, draft.confidence, reasonOf(draft) ?? null]);

// The page calls between one press of Tab and the next, for each press, with the combined stop read
// named as the modal dialog read it replaces.
function callsBetweenTabs(log: string[]): string[][] {
  const segments: string[][] = [];
  for (const entry of log) {
    if (entry === 'tab') segments.push([]);
    else if (segments.length > 0) segments[segments.length - 1]?.push(entry === 'activeStopFacts' ? 'activeModalDialogs' : entry);
  }
  return segments;
}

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
    // No draft holds the name.
    expect(JSON.stringify(draftsOf(output))).not.toContain(PRIVATE_NAME);
    expect(gapsOf(output)).toEqual([]);
    // A preview draft takes no row read.
    expect(scripted.calls.get('focusedRowContext') ?? 0).toBe(0);
    // The stop was read again by its path, once, after one wait.
    expect(scripted.waits).toEqual([STOP_ROLE_REREAD_WAIT_MS]);
    expect(scripted.targets).toEqual([[['#card']]]);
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

    expect(outcomes(output)).toEqual([
      ['#empty-scroller', 'unverified', 'scroller without overflow'],
      ['#unread', 'unverified', 'scroll read failed'],
    ]);
    // None of these stops is read again, so the walk waits for none.
    expect(scripted.waits).toEqual([]);
    expect(scripted.calls.get('axAtTarget') ?? 0).toBe(0);
  });

  it('reports an editable region with no role as a gap, never a finding', async () => {
    const scripted = scriptedPage([
      { path: '#notes', node: { name: null, role: 'generic', states: { editable: 'richtext' } } },
      { path: '#plain-notes', node: { name: null, role: 'generic', states: { editable: 'plaintext' } } },
    ]);

    const output = await walk(scripted);

    expect(outcomes(output)).toEqual([
      ['#notes', 'unverified', 'editable region, spoken role not measured'],
      ['#plain-notes', 'unverified', 'editable region, spoken role not measured'],
    ]);
    expect(scripted.calls.get('axAtTarget') ?? 0).toBe(0);
  });

  it('makes no wait and no read between two presses of Tab: the same calls as without the rule', async () => {
    const stops = [button('#save'), generic('#card'), generic('#late', { later: arrived }), generic('#other'), button('#last')];
    const withRule = scriptedPage(stops);
    const without = scriptedPage(stops);

    await walk(withRule);
    await walk(without, { stopRole: false });

    expect(callsBetweenTabs(withRule.log).slice(0, -1)).toEqual(callsBetweenTabs(without.log).slice(0, -1));
    // The one wait and the reads by path come after the last press of Tab.
    const lastTab = withRule.log.lastIndexOf('tab');
    expect(withRule.log.indexOf('sleep')).toBeGreaterThan(lastTab);
    expect(withRule.log.indexOf('axAtTarget')).toBeGreaterThan(withRule.log.indexOf('sleep'));
    expect(withRule.waits).toEqual([STOP_ROLE_REREAD_WAIT_MS]);
  });

  it('cuts the walk short at the same stop as without the rule when time runs out', async () => {
    let timeWith = 0;
    let timeWithout = 0;
    const stops = Array.from({ length: 8 }, (_, i) => generic(`#card-${i}`));
    const withRule = scriptedPage(stops, { advance: (ms) => (timeWith += ms), tabMs: 100 });
    const without = scriptedPage(stops, { advance: (ms) => (timeWithout += ms), tabMs: 100 });

    const outWith = await walk(withRule, { wallClockMs: 450, now: () => timeWith });
    const outWithout = await walk(without, { wallClockMs: 450, now: () => timeWithout, stopRole: false });

    expect(outWith.walk?.complete).toBe(false);
    expect(gapsOf(outWith)).toEqual(gapsOf(outWithout));
    expect(outWith.walk?.stops).toEqual(outWithout.walk?.stops);
    // The stops the walk reached are each judged; the rest were never reached.
    expect(ruleDrafts(outWith)).toHaveLength(5);
  });

  it('reads each failing stop again by its path after the walk, and reports a role that arrived as a gap, never a pass', async () => {
    const scripted = scriptedPage([generic('#late', { later: arrived }), generic('#still')]);

    const output = await walk(scripted);

    expect(outcomes(output)).toEqual([
      ['#late', 'unverified', 'role arrived after focus'],
      ['#still', 'fail', null],
    ]);
    // The draft keeps the role the stop had when it took focus.
    expect(ruleDrafts(output)[0]?.role).toBe('generic');
    expect(scripted.waits).toEqual([STOP_ROLE_REREAD_WAIT_MS]);
  });

  it('reports a stop whose element cannot be read again by its path as a gap that names why', async () => {
    const scripted = scriptedPage([
      generic('#gone', { later: { unreadable: 'element-missing' } }),
      generic('#twice', { later: { unreadable: 'element-multiple' } }),
      generic('#frame' + FRAME + '#card', { later: { unreadable: 'frame-unreadable' } }),
      generic('#broken', { later: { unreadable: 'selector-invalid' } }),
      generic('#throws', { later: { throws: true } }),
      generic('#ignored', { later: { node: null } }),
      generic('#no-role', { later: { node: { name: null, role: null, states: {} } } }),
      // A new element with no role now sits at the path. It is not the element the walk reached, so
      // its role says nothing about that one.
      generic('main > div:nth-child(2)', { later: { replaced: true } }),
    ]);

    const output = await walk(scripted);

    expect(outcomes(output)).toEqual([
      ['#gone', 'unverified', 'element not found'],
      ['#twice', 'unverified', 'element not unique'],
      ['#frame' + FRAME + '#card', 'unverified', 'element not reachable'],
      ['#broken', 'unverified', 'element not reachable'],
      ['#throws', 'unverified', 'role read empty'],
      ['#ignored', 'unverified', 'role read empty'],
      ['#no-role', 'unverified', 'role read empty'],
      ['main > div:nth-child(2)', 'unverified', 'element changed'],
    ]);
  });

  it('reports a stop whose element key could not be read as a gap, because the read after the walk cannot be matched to it', async () => {
    const scripted = scriptedPage([generic('#card')]);
    const page = Object.assign(scripted.page, { activeElementKey: async () => null });

    const output = await walk({ ...scripted, page });

    expect(outcomes(output)).toEqual([['#card', 'unverified', 'element changed']]);
  });

  it('reports a stop with no path as a gap, because it cannot be found again', async () => {
    const scripted = scriptedPage([generic('')]);

    const output = await walk(scripted);

    expect(outcomes(output)).toEqual([['tab-stop-0', 'unverified', 'stop has no path']]);
    expect(scripted.calls.get('axAtTarget') ?? 0).toBe(0);
  });

  it('reads a stop in an open shadow root or a same-origin frame by its target', async () => {
    const inShadow = 'x-panel' + SHADOW + 'div:nth-child(1)';
    const inFrame = 'html > body:nth-child(2) > iframe:nth-child(1)' + FRAME + 'x-card' + SHADOW + '#inner';
    const scripted = scriptedPage([generic(inShadow), generic(inFrame)]);

    const output = await walk(scripted);

    expect(outcomes(output)).toEqual([
      [inShadow, 'fail', null],
      [inFrame, 'fail', null],
    ]);
    expect(scripted.targets).toEqual([
      [['x-panel', 'div:nth-child(1)']],
      [['html > body:nth-child(2) > iframe:nth-child(1)'], ['x-card', '#inner']],
    ]);
  });

  it('bounds the time of the second reads, and reports each stop not read in time as a gap', async () => {
    let time = 0;
    const readMs = 1_000;
    const inTime = STOP_ROLE_REREAD_BUDGET_MS / readMs;
    const stops = Array.from({ length: inTime + 2 }, (_, i) => generic(`#card-${i}`));
    const scripted = scriptedPage(stops, { advance: (ms) => (time += ms), readMs });

    const output = await walk(scripted, { now: () => time });

    const drafts = ruleDrafts(output);
    expect(drafts).toHaveLength(inTime + 2);
    expect(drafts.slice(0, inTime).every((draft) => draft.confidence === 'fail')).toBe(true);
    expect(drafts.slice(inTime).map(reasonOf)).toEqual(['role not re-read', 'role not re-read']);
    expect(drafts[inTime]?.why).toContain(`${STOP_ROLE_REREAD_BUDGET_MS} ms`);
    expect(drafts[inTime]?.fix).toContain('by hand');
    expect(scripted.calls.get('axAtTarget')).toBe(inTime);
    expect(gapsOf(output)).toEqual([]);
  });

  it('reports each of sixty cards with one wait, however many stops fail', async () => {
    const stops = Array.from({ length: 60 }, (_, i) => generic(`#card-${i}`));
    const scripted = scriptedPage(stops);

    const output = await walk(scripted, { tabCap: 100 });

    expect(outcomes(output).map(([, confidence]) => confidence)).toEqual(Array.from({ length: 60 }, () => 'fail'));
    expect(scripted.waits).toEqual([STOP_ROLE_REREAD_WAIT_MS]);
    expect(output.walk?.complete).toBe(true);
  });

  it('gives the same drafts on two walks of the same page', async () => {
    const stops = [button('#save'), generic('#card'), generic('#late', { later: arrived })];

    const first = await walk(scriptedPage(stops));
    const second = await walk(scriptedPage(stops));

    expect(draftsOf(second)).toEqual(draftsOf(first));
  });

  it('leaves the walk own drafts, gaps, and stops as they are without the rule', async () => {
    const stops = [button('#save'), generic('#card'), button('#unnamed', null), { path: '#gone', node: null }, generic('#late', { later: arrived })];

    const withRule = await walk(scriptedPage(stops));
    const without = await walk(scriptedPage(stops), { stopRole: false });

    expect(walkDrafts(withRule)).toEqual(draftsOf(without));
    expect(walkDrafts(withRule)).toHaveLength(2);
    expect(gapsOf(withRule)).toEqual(gapsOf(without));
    expect(withRule.walk).toEqual(without.walk);
    expect(ruleDrafts(without)).toEqual([]);
  });

  it('runs no rule and makes no new read when the option is left out', async () => {
    const scripted = scriptedPage([generic('#card')]);
    const provider = makeKeyboardWalkProvider();

    const output = await provider.run({ page: scripted.page, screen: SCREEN, config: testConfig() });

    expect(ruleDrafts(Array.isArray(output) ? { drafts: output } : output)).toEqual([]);
    expect(scripted.calls.get('activeStopFacts') ?? 0).toBe(0);
    expect(scripted.calls.get('axAtTarget') ?? 0).toBe(0);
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

  it('gates only when a person promotes the stop-role class, and reads no row inside the walk', async () => {
    const inShadow = 'x-panel' + SHADOW + 'div:nth-child(1)';
    const stops = [generic('#card'), generic('#empty-scroller', { element: { frame: false, scrolls: false, scrollSetUp: true } }), generic(inShadow), generic('')];
    const promoted = scriptedPage(stops);
    const preview = scriptedPage(stops);
    const output = await walk(promoted, {}, testConfig({ promotedObligations: [STOP_ROLE_CLASS] }));
    await walk(preview);

    expect(ruleDrafts(output).map((draft) => [draft.evidenceClass, draft.confidence])).toEqual([
      ['deterministic', 'fail'],
      ['deterministic', 'unverified'],
      ['deterministic', 'fail'],
      ['deterministic', 'unverified'],
    ]);
    // The row is read after the walk, from the element the read by path confirmed, so a promoted rule
    // adds no read between two presses of Tab and cannot cut the walk short.
    expect(promoted.calls.get('focusedRowContext') ?? 0).toBe(0);
    expect(callsBetweenTabs(promoted.log).slice(0, -1)).toEqual(callsBetweenTabs(preview.log).slice(0, -1));
    const afterWalk = promoted.log.slice(promoted.log.indexOf('sleep'));
    expect(afterWalk).toEqual(['sleep', 'axAtTarget', 'rowContextAtKey', 'axAtTarget', 'rowContextAtKey']);
    expect(promoted.log.lastIndexOf('tab')).toBeLessThan(promoted.log.indexOf('sleep'));
    // Each draft carries its row, so row scope reads nothing by path. A stop confirmed after the walk
    // carries the row read from its element. Any other stop carries why no row was read.
    const extras = ruleDrafts(output).map((draft) => [draft.evidence.extra?.[ROW_TARGET_KEY], draft.evidence.extra?.[ROW_READ_KEY]]);
    expect(extras).toEqual([
      [undefined, { kind: 'none' }],
      [undefined, { kind: 'unkeyed', reason: 'read-failed' }],
      [undefined, { kind: 'none' }],
      [undefined, { kind: 'unkeyed', reason: 'element-missing' }],
    ]);

    // The contract class focus-role is calibrated apart, so it does not promote this rule.
    const contractClass = await walk(scriptedPage([generic('#card')]), {}, testConfig({ promotedObligations: ['focus-role'] }));
    expect(ruleDrafts(contractClass).map((draft) => draft.evidenceClass)).toEqual(['preview']);
  });

  it('makes the same calls and drafts as before when the class is not promoted: no row is read', async () => {
    const stops = [
      button('#save'),
      generic('#card'),
      generic('#late', { later: arrived }),
      generic('#gone', { later: { unreadable: 'element-missing' } }),
      { path: '#notes', node: { name: null, role: 'generic', states: { editable: 'richtext' } } },
      generic('main > div:nth-child(6)', { later: { replaced: true } }),
      generic(''),
    ];
    const scripted = scriptedPage(stops);

    const output = await walk(scripted);

    // After the walk: one wait, then one read by path for each stop that needs it, and nothing else.
    expect(scripted.log.slice(scripted.log.indexOf('sleep'))).toEqual(['sleep', 'axAtTarget', 'axAtTarget', 'axAtTarget', 'axAtTarget']);
    expect(scripted.targets).toEqual([[['#card']], [['#late']], [['#gone']], [['main > div:nth-child(6)']]]);
    for (const name of ['rowContext', 'rowContextAtKey', 'focusedRowContext']) expect(scripted.calls.get(name) ?? 0, name).toBe(0);
    expect(ruleDrafts(output).map((draft) => [draft.elementPath, draft.evidenceClass, draft.confidence, draft.evidence.extra])).toEqual([
      ['#card', 'preview', 'fail', { stop: 2 }],
      ['#late', 'preview', 'unverified', { stop: 3, reason: 'role arrived after focus' }],
      ['#gone', 'preview', 'unverified', { stop: 4, reason: 'element not found' }],
      ['#notes', 'preview', 'unverified', { stop: 5, reason: 'editable region, spoken role not measured' }],
      ['main > div:nth-child(6)', 'preview', 'unverified', { stop: 6, reason: 'element changed' }],
      ['tab-stop-6', 'preview', 'unverified', { stop: 7, reason: 'stop has no path' }],
    ]);
  });

  it('reads the row of a promoted stop at its element after the walk, so a row a later provider moves cannot carry it', async () => {
    // A cell of a keyed table, named by position. A later provider reorders the rows, and the same
    // path then names the cell of another row, where the floor accepted the same accessibility barrier.
    const cell = 'main > table > tbody > tr:nth-child(2) > td:nth-child(3) > div';
    const rowOf = (key: string): RowContextRead => ({
      kind: 'keyed',
      table: '[["attr:id","hosts"]]',
      source: 'attr:data-row-key',
      key,
      role: 'div',
      path: 'td:nth-child(3) > div:nth-child(1)',
      otherKeys: [key === 'host-a' ? 'host-b' : 'host-a'],
      otherTables: [],
    });
    let reordered = false;
    const scripted = scriptedPage([generic(cell)]);
    const page = Object.assign(scripted.page, {
      // By path: the row of whatever cell the path names now.
      rowContext: async () => {
        scripted.log.push('rowContext');
        return rowOf(reordered ? 'host-b' : 'host-a');
      },
      // By key: the row of the element the walk reached, while it is still that element.
      rowContextAtKey: async (_target: ElementTarget, key: string): Promise<RowContextRead> => {
        scripted.log.push('rowContextAtKey');
        return key === 'node-0' && !reordered ? rowOf('host-a') : { kind: 'unreadable', reason: 'element-missing' };
      },
    });

    const output = await walk({ ...scripted, page }, {}, testConfig({ promotedObligations: [STOP_ROLE_CLASS] }));
    // A later provider reorders the rows. Row scope runs after it.
    reordered = true;
    const scoped = await attachRowScopeToDrafts(page, SCREEN, ruleDrafts(output));

    const scopeOf = async (key: string) => {
      const read = await readFocusedRow(makeFakePage({ focusedRowContext: async () => rowOf(key) }));
      if (read.kind !== 'scoped') throw new Error('expected a row scope');
      return read.rowScope;
    };
    const [draft] = scoped.drafts;
    if (draft === undefined) throw new Error('expected one draft');
    // The floor accepted this accessibility barrier in row B only.
    const acceptedInB: Draft = { ...draft, evidence: { ...draft.evidence, extra: { stop: 1, rowScope: await scopeOf('host-b') } } };
    const identity = computeIdentity(acceptedInB);
    const floor: EvidenceFloor = {
      version: 3,
      entries: [{ screenId: SCREEN.id, layer: 'voicing', rule: STOP_ROLE_RULE, elementKey: identity.elementKey, identityBasis: identity.identityBasis, count: 1 }],
    };
    const verdict = gate({
      coverage: { changedFiles: ['src/Hosts.tsx'], affected: [{ screenId: SCREEN.id, url: SCREEN.url, provenance: 'manual' }], unresolvedFiles: [], gaps: scoped.gaps, nothingToCheck: false },
      guardDivergedPaths: [],
      waivers: [],
      now: '2026-01-01T00:00:00.000Z',
      cleanlyScannedScreens: new Set([SCREEN.id]),
      floor,
      drafts: scoped.drafts,
    });

    // The stop sits in row A, which the floor never accepted, so the finding is new and blocks.
    expect(verdict.findings.filter((finding) => finding.rule === STOP_ROLE_RULE).map((finding) => finding.status)).toContain('new');
    expect(verdict.accessibilityVerdict).toBe('regression');
    expect(draft.evidence.extra).toEqual({ stop: 1, rowScope: await scopeOf('host-a') });
    // The row was read once, at the element, before the rows moved, and never again by path.
    expect(scripted.log.filter((entry) => entry === 'rowContextAtKey' || entry === 'rowContext')).toEqual(['rowContextAtKey']);
    expect(scripted.log.indexOf('rowContextAtKey')).toBeGreaterThan(scripted.log.indexOf('axAtTarget'));
  });

  it('reads the row of a promoted stop past a shadow root by its target and key, and row scope reads nothing by path', async () => {
    const inShadow = 'x-panel' + SHADOW + 'div:nth-child(1)';
    const scripted = scriptedPage([generic(inShadow), generic('#late', { later: arrived })]);
    const asked: unknown[] = [];
    const page = Object.assign(scripted.page, {
      rowContextAtKey: async (target: ElementTarget, key: string): Promise<RowContextRead> => {
        asked.push([target, key]);
        return { kind: 'none' };
      },
    });
    const output = await walk({ ...scripted, page }, {}, testConfig({ promotedObligations: [STOP_ROLE_CLASS] }));

    const scoped = await attachRowScopeToDrafts(page, SCREEN, ruleDrafts(output));

    // A role that arrived is still a gap, and it carries the row of its confirmed element too.
    expect(asked).toEqual([
      [[['x-panel', 'div:nth-child(1)']], 'node-0'],
      [[['#late']], 'node-1'],
    ]);
    expect(scripted.calls.get('rowContext') ?? 0).toBe(0);
    expect(scoped.gaps).toEqual([]);
    expect(scoped.drafts.map((draft) => draft.evidence.extra)).toEqual([{ stop: 1 }, { stop: 2, reason: 'role arrived after focus' }]);
  });

  it('reports a promoted finding whose row could not be read at its element as a gap, never a finding with no row', async () => {
    const stops = [generic('#throws'), generic('#moved'), generic('#twin-rows'), generic('#outside')];
    const scripted = scriptedPage(stops);
    const page = Object.assign(scripted.page, {
      rowContextAtKey: async (target: ElementTarget): Promise<RowContextRead> => {
        const selector = (target as string[][])[0]?.[0];
        if (selector === '#throws') throw new Error('the browser could not read the table row of an element');
        if (selector === '#moved') return { kind: 'unreadable', reason: 'element-missing' };
        if (selector === '#twin-rows') return { kind: 'ambiguous', reason: 'row-key-duplicate' };
        return { kind: 'none' };
      },
    });

    const output = await walk({ ...scripted, page }, {}, testConfig({ promotedObligations: [STOP_ROLE_CLASS] }));

    expect(outcomes(output)).toEqual([
      ['#throws', 'unverified', 'row not read'],
      ['#moved', 'unverified', 'row not read'],
      // A row that was read and cannot be told apart stays a finding. Row scope marks it unverified
      // and discloses the rows as a gap.
      ['#twin-rows', 'fail', null],
      ['#outside', 'fail', null],
    ]);
    expect(ruleDrafts(output).map((draft) => draft.evidence.extra?.[ROW_READ_KEY])).toEqual([
      { kind: 'unkeyed', reason: 'read-failed' },
      { kind: 'unkeyed', reason: 'element-missing' },
      { kind: 'unkeyed', reason: 'row-key-duplicate' },
      { kind: 'none' },
    ]);
    expect(ruleDrafts(output)[0]?.why).toContain('could not read the table row');

    const scoped = await attachRowScopeToDrafts(page, SCREEN, ruleDrafts(output));
    expect(scoped.drafts.map((draft) => draft.confidence)).toEqual(['unverified', 'unverified', 'unverified', 'fail']);
    expect(scoped.gaps).toHaveLength(1);
    expect(scripted.calls.get('rowContext') ?? 0).toBe(0);
  });

  it('counts the row reads of a promoted rule in the same bound as the reads by path', async () => {
    let time = 0;
    const readMs = 500;
    const scripted = scriptedPage(
      Array.from({ length: 12 }, (_, i) => generic(`#card-${i}`)),
      { advance: (ms) => (time += ms), readMs },
    );
    const page = Object.assign(scripted.page, {
      rowContextAtKey: async (): Promise<RowContextRead> => {
        time += readMs;
        return { kind: 'none' };
      },
    });

    const output = await walk({ ...scripted, page }, { now: () => time }, testConfig({ promotedObligations: [STOP_ROLE_CLASS] }));

    // Each stop takes two reads of 500 ms, so ten fit in the bound. The rest are gaps that carry no row.
    const inTime = STOP_ROLE_REREAD_BUDGET_MS / (2 * readMs);
    const drafts = ruleDrafts(output);
    expect(drafts.slice(0, inTime).map(reasonOf)).toEqual(Array.from({ length: inTime }, () => undefined));
    expect(drafts.slice(inTime).map(reasonOf)).toEqual(['role not re-read', 'role not re-read']);
    expect(drafts.slice(inTime).map((draft) => draft.evidence.extra?.[ROW_READ_KEY])).toEqual([
      { kind: 'unkeyed', reason: 'read-failed' },
      { kind: 'unkeyed', reason: 'read-failed' },
    ]);
  });

  it('runs on every live scan through the core provider stack', async () => {
    const walkProvider = makeCoreProviders({ wallClockMs: 15_000 }).find((provider) => provider.id === 'keyboard-walk');
    const scripted = scriptedPage([generic('#card', { element: { frame: false, scrolls: false, scrollSetUp: true } })]);

    const output = await walkProvider?.run({ page: scripted.page, screen: SCREEN, config: testConfig() });

    expect(ruleDrafts(Array.isArray(output) ? { drafts: output } : (output ?? { drafts: [] })).map(reasonOf)).toEqual(['scroller without overflow']);
  });
});

describe('walkPathTarget', () => {
  it('splits a walk path at each frame and each shadow root', () => {
    expect(walkPathTarget('#card')).toEqual([['#card']]);
    expect(walkPathTarget('x-panel' + SHADOW + 'button:nth-child(1)')).toEqual([['x-panel', 'button:nth-child(1)']]);
    expect(walkPathTarget('x-host' + SHADOW + 'iframe:nth-child(2)' + FRAME + '#card')).toEqual([['x-host', 'iframe:nth-child(2)'], ['#card']]);
    expect(walkPathTarget('')).toBeNull();
  });

  it('never splits inside an escaped id', () => {
    // CSS.escape writes a space and a > in an id as \  and \>, so the separators never occur there.
    expect(walkPathTarget('#a\\ \\>\\>\\ b')).toEqual([['#a\\ \\>\\>\\ b']]);
  });
});
