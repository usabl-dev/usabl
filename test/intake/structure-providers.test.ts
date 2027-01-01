import { describe, expect, it, vi } from 'vitest';
import type { AxNode, AxTreeNode, BoxLimit, Draft, ElementRef, Page, Provider, Requirement } from '../../src/contracts/index.js';
import { DESIGN_AX_TREE_NODE_LIMIT } from '../../src/deps/ax-tree.js';
import { makeFakePage } from '../../src/deps/fakes.js';
import { designCheckProvider } from '../../src/intake/structure-providers.js';
import { runProviders } from '../../src/providers/index.js';
import { draftsOf, gapsOf, testConfig } from '../helpers.js';

const SCREEN = { id: 'users', url: 'http://127.0.0.1/users' };

// The whole accessibility tree a browser would build from these nodes.
function treeOf(nodes: readonly AxNode[]): AxTreeNode[] {
  return nodes.map((node, index) => ({
    nodeId: index + 1,
    parentId: null,
    role: node.role,
    name: node.name,
    ignored: false,
    states: {},
    busy: false,
    controls: [],
  }));
}

function pageWith(nodes: Record<string, AxNode>, overrides: Partial<Page> = {}): Page {
  const refs: ElementRef[] = Object.keys(nodes).map((selector) => ({ selector }));
  return makeFakePage({
    queryAll: async () => refs,
    axAt: async (s: string) => nodes[s] ?? null,
    countEverywhere: async () => refs.length,
    designAxTree: async () => ({ kind: 'tree', nodes: treeOf(Object.values(nodes)) }),
    ...overrides,
  });
}

function req(assertion: Requirement['assertion']): Requirement {
  return { id: `r-${assertion.type}`, kind: assertion.type, surface: 'users', description: 'd', assertion, approved: true };
}

async function run(r: Requirement, page: Page): Promise<Draft[]> {
  const provider = designCheckProvider(r);
  if (provider === null) throw new Error('no provider');
  const output = await provider.run({ page, screen: SCREEN, config: testConfig() });
  expect(gapsOf(output)).toEqual([]);
  return draftsOf(output);
}

const button = (name: string | null): AxNode => ({ name, role: 'button', states: {} });

describe('designCheckProvider', () => {
  it('builds a provider for each design kind and none for the others', () => {
    expect(designCheckProvider(req({ type: 'name', target: { role: 'button', name: 'R' } }))?.layer).toBe('intake-name');
    expect(designCheckProvider(req({ type: 'heading', name: 'H', level: 1 }))?.layer).toBe('intake-heading');
    expect(designCheckProvider(req({ type: 'landmark', role: 'main' }))?.layer).toBe('intake-landmark');
    expect(designCheckProvider(req({ type: 'focus-order', sequence: ['A', 'B'] }))?.layer).toBe('intake-focus-order');
    expect(
      designCheckProvider(req({ type: 'target-size', target: { role: 'button', name: 'R' }, minCssPx: 24 }))?.layer,
    ).toBe('intake-target-size');
    expect(designCheckProvider(req({ type: 'content', selector: 'h1', expectedText: 'x' }))).toBeNull();
    expect(designCheckProvider(req({ type: 'doc', artifact: 'alt-text-manifest' }))).toBeNull();
  });

  it('names the provider by the requirement id and asks only for a live page', () => {
    const provider = designCheckProvider(req({ type: 'name', target: { role: 'button', name: 'R' } }));
    expect(provider?.id).toBe('intake:r-name');
    expect(provider?.capabilities).toEqual(['live']);
  });

  it('reports nothing on another surface and does not touch the page', async () => {
    const queryAll = vi.fn(async () => [] as ElementRef[]);
    const provider = designCheckProvider(req({ type: 'landmark', role: 'main' }));
    const output = await provider!.run({ page: makeFakePage({ queryAll }), screen: { id: 'other', url: 'x' }, config: testConfig() });
    expect(draftsOf(output)).toEqual([]);
    expect(queryAll).not.toHaveBeenCalled();
  });

  it('emits drafts only, each a deterministic intake draft for its requirement', async () => {
    const drafts = await run(req({ type: 'name', target: { role: 'button', name: 'Refresh' } }), pageWith({}));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      rule: 'intake:r-name',
      layer: 'intake-name',
      evidenceClass: 'deterministic',
      screenId: 'users',
      confidence: 'fail',
    });
    expect(Object.keys(drafts[0] ?? {})).not.toContain('verdict');
    expect(Object.keys(drafts[0] ?? {})).not.toContain('status');
  });
});

describe('name requirement', () => {
  const r = req({ type: 'name', target: { role: 'button', name: 'Refresh' } });

  it('passes when one element has the role and name', async () => {
    expect(await run(r, pageWith({ '#r': button('Refresh') }))).toEqual([]);
  });

  it('fails with a plain message when no element has them', async () => {
    const drafts = await run(r, pageWith({ '#r': button(null) }));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.whatUserExperiences).toBe('There is no button named "Refresh" on this screen.');
    expect(drafts[0]?.confidence).toBe('fail');
  });

  it('is unconfirmed, never a fail, when the accessibility tree answer could not be read', async () => {
    const page = pageWith({}, { designAxTree: async () => ({ kind: 'unreadable' }) });
    const drafts = await run(r, page);
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.why).toBe(
      'The browser gave an accessibility tree usabl could not read, so it cannot make sure that no other button is named "Refresh", and it does not guess.',
    );
    expect(drafts[0]?.whatUserExperiences).not.toContain('There is no button');
  });

  it('is unconfirmed, and names the hidden character, when the page name differs only by a no-break space', async () => {
    const drafts = await run(r, pageWith({ '#r': button('Refresh ') }));
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.whatUserExperiences).not.toContain('There is no button');
    expect(drafts[0]?.why).toBe(
      'A button on this screen is named "Refresh" followed by a no-break space, and the design names it "Refresh". The two names differ only in white space that cannot be seen, so usabl cannot tell whether this is the button the design means, and it does not guess.',
    );
    expect(drafts[0]?.elementPath).toBe('#r');
  });

  it('names a no-break space in the design name, and where it is', async () => {
    const save = req({ type: 'name', target: { role: 'button', name: 'Save draft' } });
    const drafts = await run(save, pageWith({ '#s': button('Save draft') }));
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.why).toContain('is named "Save draft", and the design names it "Save", a no-break space, then "draft".');
    expect(drafts[0]?.whatUserExperiences).toBe(
      'Whether the screen has the button the design names "Save", a no-break space, then "draft" is unknown.',
    );
  });

  it('counts every element whose name differs only in white space, and still does not guess', async () => {
    const drafts = await run(r, pageWith({ '#a': button('Refresh '), '#b': button('　Refresh') }));
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.why).toContain('2 buttons on this screen have names that differ from "Refresh" only in white space that cannot be seen');
    expect(drafts[0]?.elementPath).toBe('body');
  });

  it('is unconfirmed, never a pass, when two elements have the name', async () => {
    const drafts = await run(r, pageWith({ '#a': button('Refresh'), '#b': button('Refresh') }));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('2 buttons on this screen are named "Refresh"');
  });

  it('is unconfirmed, never a fail, when candidates sit where usabl cannot read them', async () => {
    const page = pageWith({ '#d': button('Delete') }, { countEverywhere: async () => 2 });
    const drafts = await run(r, page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('shadow root or a frame');
  });

  it('is unconfirmed, never a pass, when the accessibility tree has a second element the document search cannot read', async () => {
    // A second Refresh button in a closed shadow root: the tree has it, the document query does not.
    const page = pageWith(
      { '#r': button('Refresh') },
      { designAxTree: async () => ({ kind: 'tree', nodes: treeOf([button('Refresh'), button('Refresh')]) }) },
    );
    const drafts = await run(r, page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('2 buttons on this screen are named "Refresh"');
  });

  it('is unconfirmed, never a fail, when the tree has the element and the document search does not', async () => {
    const page = pageWith(
      {},
      { designAxTree: async () => ({ kind: 'tree', nodes: treeOf([button('Refresh')]) }) },
    );
    const drafts = await run(r, page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toBe(
      'The page\'s accessibility tree has 1 button named "Refresh", and usabl found 0 it can read in the page document, so it cannot tell which element the design means, and it does not guess.',
    );
  });

  it('is unconfirmed, and names the limit, when the accessibility tree has more nodes than usabl reads', async () => {
    const page = pageWith(
      { '#r': button('Refresh') },
      { designAxTree: async () => ({ kind: 'over-limit', limit: DESIGN_AX_TREE_NODE_LIMIT }) },
    );
    const drafts = await run(r, page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toBe(
      `The page's accessibility tree has more than ${DESIGN_AX_TREE_NODE_LIMIT} nodes, the most usabl reads for a design check, so it cannot make sure that no other button is named "Refresh", and it does not guess.`,
    );
    expect(drafts[0]?.evidence.extra).toMatchObject({ nodeLimit: DESIGN_AX_TREE_NODE_LIMIT });
    expect(drafts[0]?.fix).toContain(`usabl reads at most ${DESIGN_AX_TREE_NODE_LIMIT} accessibility tree nodes`);
  });
});

describe('the accessibility tree the design checks read', () => {
  const nameReq = (id: string, name: string): Requirement => ({ ...req({ type: 'name', target: { role: 'button', name } }), id });
  const providersOf = (requirements: Requirement[]): Provider[] =>
    requirements.map((r) => {
      const provider = designCheckProvider(r);
      if (provider === null) throw new Error('no provider');
      return provider;
    });

  it('is read once per page state, however many requirements check that screen', async () => {
    const designAxTree = vi.fn(async () => ({ kind: 'tree' as const, nodes: treeOf([button('Refresh'), button('Save')]) }));
    const page = pageWith({ '#r': button('Refresh'), '#s': button('Save') }, { designAxTree });
    const result = await runProviders(
      providersOf([nameReq('r-refresh', 'Refresh'), nameReq('r-save', 'Save'), req({ type: 'landmark', role: 'main' })]),
      { page, screen: SCREEN, config: testConfig() },
      ['live'],
    );
    expect(result.gaps).toEqual([]);
    expect(designAxTree).toHaveBeenCalledTimes(1);
  });

  it('is read again after the focus order walk, because the walk changes the page', async () => {
    const designAxTree = vi.fn(async () => ({ kind: 'tree' as const, nodes: treeOf([button('Refresh')]) }));
    const page = tabbingPage(['Refresh'], {
      queryAll: async () => [{ selector: '#r' }],
      axAt: async () => button('Refresh'),
      countEverywhere: async () => 1,
      designAxTree,
    });
    const result = await runProviders(
      providersOf([nameReq('r-before', 'Refresh'), req({ type: 'focus-order', sequence: ['Refresh'] }), nameReq('r-after', 'Refresh')]),
      { page, screen: SCREEN, config: testConfig() },
      ['live'],
    );
    expect(result.gaps).toEqual([]);
    expect(result.drafts).toEqual([]);
    expect(designAxTree).toHaveBeenCalledTimes(2);
  });

  it('is read again after a target size check, because its scroll can make page script change the page', async () => {
    const designAxTree = vi.fn(async () => ({ kind: 'tree' as const, nodes: treeOf([button('Refresh')]) }));
    const page = pageWith(
      { '#r': button('Refresh') },
      { designAxTree, boundingBox: async () => ({ width: 44, height: 44, fragments: 1, unmeasurable: [] }) },
    );
    const result = await runProviders(
      providersOf([req({ type: 'target-size', target: { role: 'button', name: 'Refresh' }, minCssPx: 24 }), nameReq('r-after', 'Refresh')]),
      { page, screen: SCREEN, config: testConfig() },
      ['live'],
    );
    expect(result.gaps).toEqual([]);
    expect(result.drafts).toEqual([]);
    expect(designAxTree).toHaveBeenCalledTimes(2);
  });

  it('is never the read the silent change rule makes, which has a time budget', async () => {
    const fullAxTree = vi.fn(async () => ({ kind: 'over-budget' as const, limit: 'time' as const }));
    const page = pageWith({ '#r': button('Refresh') }, { fullAxTree });
    expect(await run(req({ type: 'name', target: { role: 'button', name: 'Refresh' } }), page)).toEqual([]);
    expect(fullAxTree).not.toHaveBeenCalled();
  });
});

describe('heading requirement', () => {
  const r = req({ type: 'heading', name: 'Users', level: 1 });
  const heading = (level: unknown): AxNode => ({ name: 'Users', role: 'heading', states: { level } });

  it('passes at the right level', async () => {
    expect(await run(r, pageWith({ '#h': heading(1) }))).toEqual([]);
  });

  it('fails at the wrong level and says both levels', async () => {
    const drafts = await run(r, pageWith({ '#h': heading(2) }));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.whatUserExperiences).toBe('The heading "Users" is level 2. The design says level 1.');
    expect(drafts[0]?.elementPath).toBe('#h');
    expect(drafts[0]?.evidence.extra).toEqual({ expectedLevel: 1, actualLevel: 2 });
  });

  it('fails when no heading has the name', async () => {
    const drafts = await run(r, pageWith({ '#p': { name: 'Users', role: 'paragraph', states: {} } }));
    expect(drafts[0]?.whatUserExperiences).toBe('There is no heading named "Users" on this screen.');
    expect(drafts[0]?.confidence).toBe('fail');
  });

  it('is unconfirmed when the level cannot be read', async () => {
    const drafts = await run(r, pageWith({ '#h': heading(undefined) }));
    expect(drafts[0]?.confidence).toBe('unverified');
  });

  it('is unconfirmed when two headings have the name, whatever their levels', async () => {
    const drafts = await run(r, pageWith({ '#a': heading(1), '#b': heading(2) }));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
  });
});

describe('landmark requirement', () => {
  const nav: AxNode = { name: 'Primary', role: 'navigation', states: {} };

  it('passes when the landmark exists and checks its name when one is given', async () => {
    const page = pageWith({ '#n': nav });
    expect(await run(req({ type: 'landmark', role: 'navigation' }), page)).toEqual([]);
    expect(await run(req({ type: 'landmark', role: 'navigation', name: 'Primary' }), page)).toEqual([]);
    const wrongName = await run(req({ type: 'landmark', role: 'navigation', name: 'Footer links' }), page);
    expect(wrongName[0]?.whatUserExperiences).toBe('There is no navigation area named "Footer links" on this screen.');
    const missing = await run(req({ type: 'landmark', role: 'main' }), page);
    expect(missing[0]?.whatUserExperiences).toBe('There is no main content area on this screen.');
  });

  it('passes an unnamed landmark requirement when the role appears more than once', async () => {
    const page = pageWith({ '#a': nav, '#b': { ...nav, name: 'Secondary' } });
    expect(await run(req({ type: 'landmark', role: 'navigation' }), page)).toEqual([]);
  });

  it('counts a region or a form only when it has an accessible name', async () => {
    const unnamed = pageWith({
      '#r': { name: null, role: 'region', states: {} },
      '#f': { name: '  ', role: 'form', states: {} },
    });
    expect(await run(req({ type: 'landmark', role: 'region' }), unnamed)).toHaveLength(1);
    expect(await run(req({ type: 'landmark', role: 'form' }), unnamed)).toHaveLength(1);
    const named = pageWith({ '#r': { name: 'Usage', role: 'region', states: {} } });
    expect(await run(req({ type: 'landmark', role: 'region' }), named)).toEqual([]);
  });

  it('is unconfirmed when the landmark is missing and candidates sit out of reach', async () => {
    const page = pageWith({}, { countEverywhere: async () => 1 });
    const drafts = await run(req({ type: 'landmark', role: 'main' }), page);
    expect(drafts[0]?.confidence).toBe('unverified');
  });

  it('is unconfirmed, never a fail, when only the accessibility tree has the landmark', async () => {
    const main: AxNode = { name: null, role: 'main', states: {} };
    const page = pageWith({}, { designAxTree: async () => ({ kind: 'tree', nodes: treeOf([main]) }) });
    const drafts = await run(req({ type: 'landmark', role: 'main' }), page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
  });

  it('is unconfirmed, never a fail, and names the limit, when the tree has more nodes than usabl reads', async () => {
    const page = pageWith({}, { designAxTree: async () => ({ kind: 'over-limit', limit: DESIGN_AX_TREE_NODE_LIMIT }) });
    const drafts = await run(req({ type: 'landmark', role: 'main' }), page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toBe(
      `usabl found none in the page document. The page's accessibility tree has more than ${DESIGN_AX_TREE_NODE_LIMIT} nodes, the most usabl reads for a design check, so it cannot make sure there is none.`,
    );
  });

  it('is unconfirmed, never a fail, when the accessibility tree answer could not be read', async () => {
    const page = pageWith({}, { designAxTree: async () => ({ kind: 'unreadable' }) });
    const drafts = await run(req({ type: 'landmark', role: 'main' }), page);
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.why).toBe(
      'usabl found none in the page document. The browser gave an accessibility tree usabl could not read, so it cannot make sure there is none.',
    );
  });
});

// A page whose Tab order visits the given names, then reaches the body, then goes back to the first
// name, as Chromium does.
function tabbingPage(names: Array<string | null>, overrides: Partial<Page> = {}): Page {
  let cursor = -1;
  const onBody = (): boolean => cursor < 0 || cursor === names.length;
  return makeFakePage({
    focusBody: async () => {
      cursor = -1;
    },
    tab: async () => {
      cursor = (cursor + 1) % (names.length + 1);
    },
    activeElementIs: async (sel: string) => sel === 'body' && onBody(),
    activeNode: async () => {
      if (onBody()) return null;
      const name = names[cursor];
      return name === null ? null : { name: name ?? null, role: 'button', states: {} };
    },
    activePath: async () => (onBody() ? 'body' : `#stop-${cursor}`),
    ...overrides,
  });
}

// One place focus can be after a Tab: a control with a path, a node key, and a name, or the body.
type Stop = { path: string; key: string | null; name: string; subKey?: string | null } | 'body';

// A page where each Tab moves focus to the next entry of a script, whatever the page holds. It
// models pages whose scripts move focus: a handler that blurs a control, one that stops Tab, and a
// list that renders again. After the script runs out, focus stays on the body.
function scriptedPage(script: readonly Stop[]): Page {
  let cursor = -1;
  const at = (): Stop => (cursor < 0 ? 'body' : (script[cursor] ?? 'body'));
  return makeFakePage({
    focusBody: async () => {
      cursor = -1;
    },
    tab: async () => {
      cursor += 1;
    },
    activeElementIs: async (sel: string) => sel === 'body' && at() === 'body',
    activeNode: async () => {
      const stop = at();
      return stop === 'body' ? null : { name: stop.name, role: 'button', states: {} };
    },
    activePath: async () => {
      const stop = at();
      return stop === 'body' ? 'body' : stop.path;
    },
    activeElementKey: async () => {
      const stop = at();
      return stop === 'body' ? null : stop.key;
    },
    activeSubFocusKey: async () => {
      const stop = at();
      return stop === 'body' ? null : (stop.subKey ?? null);
    },
  });
}

const stop = (path: string, name: string, key: string | null = null, subKey: string | null = null): Stop => ({ path, key, name, subKey });

// Focus never returns to the body: it cycles through the same stops, like a focus trap.
function cyclingPage(names: string[]): Page {
  let cursor = -1;
  const at = (): number => cursor % names.length;
  return makeFakePage({
    focusBody: async () => {
      cursor = -1;
    },
    tab: async () => {
      cursor += 1;
    },
    activeElementIs: async () => false,
    activeNode: async () => (cursor >= 0 ? { name: names[at()] ?? null, role: 'button', states: {} } : null),
    activePath: async () => `#trap-${at()}`,
  });
}

describe('focus order requirement', () => {
  const r = req({ type: 'focus-order', sequence: ['Create user', 'Refresh', 'Actions for alice'] });

  it('passes when focus reaches the names in order, with other stops between', async () => {
    const page = tabbingPage(['Skip to content', 'Create user', 'Refresh', 'Filter', 'Actions for alice']);
    expect(await run(r, page)).toEqual([]);
  });

  it('reads each name with the one white space rule the name check uses: ASCII white space only', async () => {
    const one = req({ type: 'focus-order', sequence: ['Refresh'] });
    expect(await run(one, tabbingPage([' Refresh\n']))).toEqual([]);
    // A no-break space is not ASCII white space, so it is part of the name, for both checks. Each
    // check then asks for review and names the character, because a person cannot see it.
    const focus = await run(one, tabbingPage(['Refresh ']));
    expect(focus[0]?.confidence).toBe('unverified');
    expect(focus[0]?.why).toContain('"Refresh" followed by a no-break space');
    expect(focus[0]?.evidence.extra).toMatchObject({ heard: ['Refresh '] });
    const name = await run(req({ type: 'name', target: { role: 'button', name: 'Refresh' } }), pageWith({ '#r': button('Refresh ') }));
    expect(name[0]?.confidence).toBe('unverified');
    expect(name[0]?.why).toContain('"Refresh" followed by a no-break space');
  });

  it('fails and says which name focus never reached', async () => {
    const drafts = await run(r, tabbingPage(['Actions for alice', 'Create user', '']));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('fail');
    expect(drafts[0]?.whatUserExperiences).toBe(
      'Focus never reached "Refresh". The design puts it after "Create user". Focus went: Actions for alice, Create user, (no name).',
    );
  });

  it('fails and says which names came in the wrong order', async () => {
    const drafts = await run(r, tabbingPage(['Refresh', 'Create user', 'Actions for alice']));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.whatUserExperiences).toBe(
      'Focus reached "Refresh" before "Create user". The design puts "Create user" first. Focus went: Refresh, Create user, Actions for alice.',
    );
  });

  it('keeps a constant element path, so the finding has one identity from run to run', async () => {
    const drafts = await run(r, tabbingPage(['Refresh', 'Create user']));
    expect(drafts[0]?.elementPath).toBe('body');
    expect(drafts[0]?.evidence.extra).toMatchObject({ expected: r.assertion.type === 'focus-order' ? r.assertion.sequence : [] });
  });

  it('is unconfirmed when a listed name is on more than one focus stop', async () => {
    const form = req({ type: 'focus-order', sequence: ['Name', 'Email', 'Submit'] });
    const drafts = await run(form, tabbingPage(['Name', 'Submit', 'Email', 'Submit']));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('"Submit" is on 2 focus stops');
  });

  // A name on two stops is an open question only when the rest of the check passes. A name that
  // focus never reaches fails, as it does everywhere else in this check.
  it('fails when a name is missing, even when another name is on two focus stops', async () => {
    const drafts = await run(req({ type: 'focus-order', sequence: ['Save', 'Export'] }), tabbingPage(['Save', 'Save']));
    expect(drafts.map((d) => d.confidence)).toEqual(['fail']);
    expect(drafts[0]?.whatUserExperiences).toBe(
      'Focus never reached "Export". The design puts it after "Save". Focus went: Save, Save.',
    );
  });

  it('fails when the order is wrong on every reading, even when a name is on two focus stops', async () => {
    const drafts = await run(req({ type: 'focus-order', sequence: ['Save', 'Export'] }), tabbingPage(['Export', 'Save', 'Save']));
    expect(drafts.map((d) => d.confidence)).toEqual(['fail']);
    expect(drafts[0]?.whatUserExperiences).toContain('Focus reached "Export" before "Save".');
  });

  // Every design of up to three distinct names from a small alphabet, against every Tab walk of up
  // to four stops, compared with a brute-force reading of the rule. Each name takes one of its exact
  // stops, or, with none, a stop whose name differs from it only in hidden white space and that is
  // no name's exact stop. The check fails when no strictly increasing choice exists. It passes when
  // one exists and every name has exactly one exact stop. Otherwise it is needs review.
  it('matches a brute-force reading of the rule on every small case, so a missing name always fails', async () => {
    const NBSP = ' ';
    const ZWSP = '​';
    // "B" with a zero width space is a design name only, so plain "B" in a walk is its near stop.
    const designAlphabet = ['A', `A${NBSP}`, `B${ZWSP}`];
    const walkAlphabet = ['A', `A${NBSP}`, 'B', `B${ZWSP}`];
    const loose = (name: string): string => name.replace(/[ ​]/g, '');
    const sequences = (alphabet: readonly string[], max: number, distinct: boolean): string[][] => {
      const out: string[][] = [[]];
      let layer: string[][] = [[]];
      for (let length = 1; length <= max; length += 1) {
        layer = layer.flatMap((prefix) =>
          alphabet.filter((name) => !distinct || !prefix.includes(name)).map((name) => [...prefix, name]),
        );
        out.push(...layer);
      }
      return out;
    };
    const expected = (design: readonly string[], walk: readonly string[]): Draft['confidence'] | 'pass' => {
      const exact = design.map((wanted) => walk.flatMap((name, stop) => (name === wanted ? [stop] : [])));
      const taken = new Set(exact.flat());
      const choices = design.map((wanted, index) =>
        (exact[index] ?? []).length > 0
          ? (exact[index] ?? [])
          : walk.flatMap((name, stop) => (!taken.has(stop) && loose(name) === loose(wanted) ? [stop] : [])),
      );
      const feasible = (index: number, previous: number): boolean =>
        index === design.length || (choices[index] ?? []).some((stop) => stop > previous && feasible(index + 1, stop));
      if (!feasible(0, -1)) return 'fail';
      return exact.every((at) => at.length === 1) ? 'pass' : 'unverified';
    };
    const designs = sequences(designAlphabet, 3, true).filter((design) => design.length > 0);
    const walks = sequences(walkAlphabet, 4, false);
    const started = Date.now();
    let cases = 0;
    const wrong: string[] = [];
    const config = testConfig();
    for (const design of designs) {
      const provider = designCheckProvider(req({ type: 'focus-order', sequence: design }));
      if (provider === null) throw new Error('no provider');
      for (const walk of walks) {
        cases += 1;
        const output = await provider.run({ page: tabbingPage(walk), screen: SCREEN, config });
        if (gapsOf(output).length > 0) wrong.push(`${JSON.stringify(design)} with ${JSON.stringify(walk)}: a gap`);
        const drafts = draftsOf(output);
        const got = drafts.length === 0 ? 'pass' : (drafts[0]?.confidence ?? 'none');
        const want = expected(design, walk);
        const missing = design.some((wanted) => !walk.some((name) => loose(name) === loose(wanted)));
        if (got !== want || (missing && got !== 'fail') || drafts.length > 1) {
          wrong.push(`${JSON.stringify(design)} with ${JSON.stringify(walk)}: got ${got}, want ${want}`);
        }
      }
    }
    expect(cases).toBe(designs.length * walks.length);
    expect(cases).toBe(15 * 341);
    expect({ wrong: wrong.length, first: wrong.slice(0, 5) }).toEqual({ wrong: 0, first: [] });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('is unconfirmed, never a pass or a fail, when focus cycles without reaching the end of the page', async () => {
    // A focus trap, or a part of the page that rendered again: the walk never reached the end, so
    // the rest of the order is unknown.
    for (const sequence of [['Reject', 'Accept'], ['Accept', 'Reject']]) {
      const drafts = await run(req({ type: 'focus-order', sequence }), cyclingPage(['Accept', 'Reject']));
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.confidence).toBe('unverified');
      expect(drafts[0]?.why).toContain('focus went back to a control the walk had already reached');
    }
  });

  it('passes when one more Tab after the body goes back to a control it walked', async () => {
    const page = scriptedPage([
      stop('#s0', 'Create user', 'k0'),
      stop('#s1', 'Refresh', 'k1'),
      stop('#s2', 'Actions for alice', 'k2'),
      'body',
      stop('#s0', 'Create user', 'k0'),
    ]);
    expect(await run(r, page)).toEqual([]);
  });

  it('is unconfirmed, never a fail, when a control blurs itself and the next Tab lands on a new control', async () => {
    // "Refresh" blurs itself when it gets focus, so focus falls to the body in the middle of the page.
    const page = scriptedPage([stop('#s0', 'Create user', 'k0'), 'body', stop('#s2', 'Actions for alice', 'k2')]);
    const drafts = await run(r, page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('one more Tab did not go back to a control the walk had already reached');
    expect(drafts[0]?.evidence.extra).toMatchObject({ heard: ['Create user'] });
  });

  it('is unconfirmed, never a fail, when a script puts focus on the body itself in the middle of the page', async () => {
    // A script focuses a body with a tabindex after "Refresh". The next Tab then starts from the
    // body and lands on the first control, which looks like the end of the focus order, so the walk
    // would read two of the three names and fail the order on a control it never reached.
    const page = scriptedPage([stop('#s0', 'Create user', 'k0'), stop('#s1', 'Refresh', 'k1'), 'body', stop('#s0', 'Create user', 'k0')]);
    page.bodyHoldsFocus = async () => page.activeElementIs('body');
    const drafts = await run(r, page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toBe(
      'After 2 focus stop(s), a script moved focus to the document body itself, so the next Tab starts again from the top of the page and the walk cannot tell where the focus order ends. The rest of the order was not read.',
    );
    expect(drafts[0]?.evidence.extra).toMatchObject({ heard: ['Create user', 'Refresh'] });
  });

  it('is unconfirmed, never a fail, when a script stops Tab and focus stays on the body', async () => {
    const page = scriptedPage([stop('#s0', 'Create user', 'k0'), 'body', 'body']);
    const drafts = await run(r, page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
  });

  it('keeps walking when a list renders again and a new element takes a walked path', async () => {
    // The browser gives each element its own key, so a new element at a walked path is a new stop.
    const page = scriptedPage([
      stop('#row-0', 'Create user', 'k0'),
      stop('#row-1', 'Refresh', 'k1'),
      stop('#row-0', 'Actions for alice', 'k2'),
      'body',
      stop('#row-0', 'Actions for alice', 'k2'),
    ]);
    expect(await run(r, page)).toEqual([]);
  });

  it('walks past distinct user-agent shadow sub-stops on a composite control without reporting a cycle', async () => {
    const page = scriptedPage([
      stop('#s0', 'Create user', 'k0', 'ua-0.0'),
      stop('#s0', 'Create user', 'k0', 'ua-0.1'),
      stop('#s0', 'Create user', 'k0', 'ua-0.2'),
      stop('#s1', 'Refresh', 'k1'),
      stop('#s2', 'Actions for alice', 'k2'),
      'body',
      stop('#s0', 'Create user', 'k0', 'ua-0.0'),
    ]);
    expect(await run(r, page)).toEqual([]);
  });

  it('still cuts the walk short when focus repeats the same user-agent shadow sub-stop', async () => {
    const page = scriptedPage([
      stop('#s0', 'Create user', 'k0', 'ua-0.0'),
      stop('#s0', 'Create user', 'k0', 'ua-0.0'),
      stop('#s0', 'Create user', 'k0', 'ua-0.0'),
    ]);
    const drafts = await run(r, page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('focus went back to a control the walk had already reached');
  });

  it('returns unverified rather than a false failure when a composite control blurs mid-field before later stops', async () => {
    const page = scriptedPage([
      stop('#s0', 'Create user', 'k0', 'ua-0.0'),
      stop('#s0', 'Create user', 'k0', 'ua-0.1'),
      'body',
      stop('#s0', 'Create user', 'k0', 'ua-0.2'),
    ]);
    const drafts = await run(r, page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('one more Tab did not go back');
  });

  it('cuts the focus order walk short after 30 distinct sub-stops inside one browser control', async () => {
    const page = scriptedPage(
      Array.from({ length: 35 }, (_, idx) => stop('#s0', 'Create user', 'k0', `ua-0.${idx}`)),
    );
    const drafts = await run(r, page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('pressed Tab 30 times inside one browser control');
  });

  it('records a new stop when a different element with a new key takes the same path as a composite control', async () => {
    const page = scriptedPage([
      stop('#row-0', 'Create user', 'k0', 'ua-0.0'),
      stop('#row-0', 'Refresh', 'k1', 'ua-0.1'),
      stop('#row-2', 'Actions for alice', 'k2'),
      'body',
      stop('#row-0', 'Create user', 'k0', 'ua-0.0'),
    ]);
    expect(await run(r, page)).toEqual([]);
  });

  it('is unconfirmed, never a fail, when a walked path comes back and the browser gives no key', async () => {
    const page = scriptedPage([
      stop('#row-0', 'Create user'),
      stop('#row-1', 'Refresh'),
      stop('#row-0', 'Actions for alice'),
      'body',
    ]);
    const drafts = await run(r, page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
  });

  it('puts focus back on the body after it confirms the end', async () => {
    const calls: string[] = [];
    const base = tabbingPage(['Create user', 'Refresh', 'Actions for alice']);
    const page: Page = {
      ...base,
      focusBody: async () => {
        calls.push('focusBody');
        await base.focusBody();
      },
      tab: async () => {
        calls.push('tab');
        await base.tab();
      },
    };
    expect(await run(r, page)).toEqual([]);
    // Four Tabs reach the three controls and the body, and one more confirms the end.
    expect(calls).toEqual(['focusBody', 'tab', 'tab', 'tab', 'tab', 'tab', 'focusBody']);
  });

  it('is unconfirmed when a focus stop cannot be read', async () => {
    const drafts = await run(r, tabbingPage(['Create user', null, 'Refresh', 'Actions for alice']));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
  });

  it('is unconfirmed when focus goes where usabl cannot read it', async () => {
    const page = tabbingPage(['Create user', 'Refresh'], {
      activeFocusUnreadable: async () => 'closed-shadow-root',
    });
    const drafts = await run(r, page);
    expect(drafts[0]?.confidence).toBe('unverified');
  });

  it('is unconfirmed when the walk runs out of stops, never a pass', async () => {
    let cursor = -1;
    const tab = vi.fn(async () => {
      cursor += 1;
    });
    const endless = makeFakePage({
      focusBody: async () => {
        cursor = -1;
      },
      tab,
      activeElementIs: async () => false,
      activeNode: async () => ({ name: cursor === 0 ? 'Create user' : `Item ${cursor}`, role: 'button', states: {} }),
      activePath: async () => `#item-${cursor}`,
    });
    const drafts = await run(req({ type: 'focus-order', sequence: ['Create user', 'Item 5'] }), endless);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(tab).toHaveBeenCalledTimes(200);
  });

  it('starts from the top of the page', async () => {
    const calls: string[] = [];
    const base = tabbingPage(['Create user', 'Refresh', 'Actions for alice']);
    const page: Page = {
      ...base,
      focusBody: async () => {
        calls.push('focusBody');
        await base.focusBody();
      },
      tab: async () => {
        calls.push('tab');
        await base.tab();
      },
    };
    await run(r, page);
    expect(calls[0]).toBe('focusBody');
  });

  it('needs the page as it loaded and does not say it changes the page', () => {
    const provider = designCheckProvider(r);
    expect(provider?.requiresPristinePage).toBe(true);
    expect(provider?.mutatesPageState).toBeUndefined();
  });
});

// A name that differs from the design only in white space a person cannot see gets needs review
// that names the character, in every check that looks a name up, never a bare "there is no" fail.
// Zero width characters are covered too, because \s does not match them.
describe('hidden white space in every check that looks a name up', () => {
  const HIDDEN: ReadonlyArray<[string, string]> = [
    [' ', 'a no-break space'],
    ['​', 'a zero width space'],
    ['⁠', 'a word joiner'],
  ];
  const sameButFor = (word: string, design: string): string =>
    `is named "${design}" followed by ${word}, and the design names it "${design}". The two names differ only in white space that cannot be seen`;

  for (const [character, word] of HIDDEN) {
    const label = `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;

    it(`asks for review on a name check that differs by ${label}`, async () => {
      const drafts = await run(req({ type: 'name', target: { role: 'button', name: 'Refresh' } }), pageWith({ '#r': button(`Refresh${character}`) }));
      expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
      expect(drafts[0]?.why).toContain(`A button on this screen ${sameButFor(word, 'Refresh')}`);
    });

    it(`asks for review on a heading check that differs by ${label}`, async () => {
      const page = pageWith({ '#h': { name: `Users${character}`, role: 'heading', states: { level: 1 } } });
      const drafts = await run(req({ type: 'heading', name: 'Users', level: 1 }), page);
      expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
      expect(drafts[0]?.whatUserExperiences).not.toContain('There is no heading');
      expect(drafts[0]?.why).toContain(`A heading on this screen ${sameButFor(word, 'Users')}`);
      expect(drafts[0]?.elementPath).toBe('#h');
    });

    it(`asks for review on a named landmark check that differs by ${label}`, async () => {
      const page = pageWith({ '#n': { name: `Primary${character}`, role: 'navigation', states: {} } });
      const drafts = await run(req({ type: 'landmark', role: 'navigation', name: 'Primary' }), page);
      expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
      expect(drafts[0]?.whatUserExperiences).not.toContain('There is no navigation area');
      expect(drafts[0]?.why).toContain(`A navigation area on this screen ${sameButFor(word, 'Primary')}`);
    });

    it(`asks for review on a focus order check that differs by ${label}`, async () => {
      const drafts = await run(req({ type: 'focus-order', sequence: ['Create user', 'Refresh'] }), tabbingPage(['Create user', `Refresh${character}`]));
      expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
      expect(drafts[0]?.whatUserExperiences).not.toContain('Focus never reached');
      expect(drafts[0]?.why).toContain(`A focus stop ${sameButFor(word, 'Refresh')}`);
    });
  }

  it('finds a zero width character inside a word, and names where it is', async () => {
    const drafts = await run(req({ type: 'name', target: { role: 'button', name: 'Refresh' } }), pageWith({ '#r': button('Re​fresh') }));
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.why).toContain('is named "Re", a zero width space, then "fresh", and the design names it "Refresh".');
  });

  it('still fails a focus order whose name differs in visible text', async () => {
    const drafts = await run(req({ type: 'focus-order', sequence: ['Create user', 'Refresh'] }), tabbingPage(['Create user', 'Reload']));
    expect(drafts.map((d) => d.confidence)).toEqual(['fail']);
  });

  // A near match is only a tentative position. The rest of the check still runs, so a name that is
  // missing or an order that is wrong fails, whichever stop the near match turns out to be.
  const NBSP = ' ';
  const ZWSP = '​';

  it('still fails a focus order that is wrong elsewhere when one stop differs only in white space', async () => {
    const r = req({ type: 'focus-order', sequence: ['Create user', 'Delete', 'Refresh'] });
    const drafts = await run(r, tabbingPage(['Delete', 'Create user', `Refresh${NBSP}`]));
    expect(drafts.map((d) => d.confidence)).toEqual(['fail']);
    expect(drafts[0]?.whatUserExperiences).toContain('Focus reached "Delete" before "Create user".');
  });

  it('still fails a focus order with a missing name when another stop differs only in white space', async () => {
    const r = req({ type: 'focus-order', sequence: ['Refresh', 'Export'] });
    const drafts = await run(r, tabbingPage([`Refresh${NBSP}`, 'Create user']));
    expect(drafts.map((d) => d.confidence)).toEqual(['fail']);
    expect(drafts[0]?.whatUserExperiences).toContain('Focus never reached "Export". The design puts it after "Refresh".');
  });

  it('never lets two design names share one focus stop', async () => {
    // The only stop near "Save" plus a no-break space is the stop already matched to "Save".
    const exact = await run(req({ type: 'focus-order', sequence: ['Save', `Save${NBSP}`] }), tabbingPage(['Save']));
    expect(exact.map((d) => d.confidence)).toEqual(['fail']);
    expect(exact[0]?.whatUserExperiences).toContain(`Focus never reached "Save${NBSP}". The design puts it after "Save".`);
    // Two names that are each near the one stop cannot both be that stop.
    const near = await run(req({ type: 'focus-order', sequence: [`Save${NBSP}`, `Save${ZWSP}`] }), tabbingPage(['Save']));
    expect(near.map((d) => d.confidence)).toEqual(['fail']);
    expect(near[0]?.whatUserExperiences).toContain(`Focus never reached "Save${ZWSP}".`);
  });

  it('asks for review when some choice of the near stops passes, even if another choice fails', async () => {
    const r = req({ type: 'focus-order', sequence: ['Name', 'Refresh', 'Submit'] });
    const drafts = await run(r, tabbingPage([`Refresh${NBSP}`, 'Name', `Refresh${ZWSP}`, 'Submit']));
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.why).toContain('2 focus stops have names that differ from "Refresh" only in white space that cannot be seen');
  });

  // A person who approves the result must see every guess it rests on, not only the first.
  it('names every design name that rests on a near stop, in design order, with the true count', async () => {
    const drafts = await run(
      req({ type: 'focus-order', sequence: ['Save', 'Delete'] }),
      tabbingPage([`Save${NBSP}`, `Delete${NBSP}`]),
    );
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.why).toBe(
      'Focus stops have names that differ from 2 names in the design only in white space that cannot be seen: ' +
        '"Save" by a stop named "Save" followed by a no-break space; "Delete" by a stop named "Delete" followed by a no-break space. ' +
        'usabl cannot tell whether these are the controls the design means, and it does not guess.',
    );
    expect(drafts[0]?.evidence.extra).toMatchObject({ sameButForWhiteSpace: 2, nearDesignNames: 2 });
  });

  it('names each near stop of one design name, and says how many were left out', async () => {
    const drafts = await run(
      req({ type: 'focus-order', sequence: ['Save', 'Delete'] }),
      tabbingPage([`Save${NBSP}`, `Delete${NBSP}`, `Delete${ZWSP}`, `Delete${NBSP}${NBSP}`, `Delete${ZWSP}${ZWSP}`, `Delete${NBSP}${ZWSP}`]),
    );
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.why).toContain(
      '"Delete" by stops named "Delete" followed by a no-break space or "Delete" followed by a zero width space or ' +
        '"Delete", a no-break space, then a no-break space, or 2 more. usabl cannot tell',
    );
    expect(drafts[0]?.evidence.extra).toMatchObject({ sameButForWhiteSpace: 6, nearDesignNames: 2 });
  });

  it('bounds the list of near design names, and says how many were left out', async () => {
    const design = Array.from({ length: 17 }, (_, index) => `Name ${index + 1}`);
    const drafts = await run(req({ type: 'focus-order', sequence: design }), tabbingPage(design.map((name) => `${name}${NBSP}`)));
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    const why = drafts[0]?.why ?? '';
    expect(why).toContain('differ from 17 names in the design');
    expect(why).toContain('"Name 15" by a stop named "Name 15" followed by a no-break space; and 2 more names. usabl cannot tell');
    expect(why).not.toContain('"Name 16"');
    expect(drafts[0]?.evidence.extra).toMatchObject({ sameButForWhiteSpace: 17, nearDesignNames: 17 });
  });

  it('names the near stops too when a name is also on two focus stops', async () => {
    const drafts = await run(
      req({ type: 'focus-order', sequence: ['Save', 'Delete'] }),
      tabbingPage(['Save', 'Save', `Delete${NBSP}`]),
    );
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.why).toContain('"Save" is on 2 focus stops');
    expect(drafts[0]?.why).toContain('A focus stop is named "Delete" followed by a no-break space, and the design names it "Delete".');
    expect(drafts[0]?.evidence.extra).toMatchObject({ sameButForWhiteSpace: 1, nearDesignNames: 1 });
  });

  it('names every design name that is on more than one focus stop, in design order', async () => {
    const drafts = await run(req({ type: 'focus-order', sequence: ['Save', 'Delete'] }), tabbingPage(['Save', 'Save', 'Delete', 'Delete']));
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.why).toBe(
      '2 names in the design are each on more than one focus stop: "Save" on 2, "Delete" on 2. ' +
        'usabl cannot tell which stop the design means for each, and it does not guess.',
    );
  });

  it('keeps the one-name wording when only one design name is on more than one focus stop', async () => {
    const drafts = await run(req({ type: 'focus-order', sequence: ['Save', 'Delete'] }), tabbingPage(['Save', 'Save', 'Delete']));
    expect(drafts[0]?.why).toBe('"Save" is on 2 focus stops, so usabl cannot tell which one the design means, and it does not guess.');
  });

  it('bounds the list of design names on more than one focus stop, and says how many were left out', async () => {
    const design = Array.from({ length: 17 }, (_, index) => `Name ${index + 1}`);
    const drafts = await run(req({ type: 'focus-order', sequence: design }), tabbingPage(design.flatMap((name) => [name, name])));
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    const why = drafts[0]?.why ?? '';
    expect(why).toContain('17 names in the design are each on more than one focus stop: "Name 1" on 2,');
    expect(why).toContain('"Name 15" on 2, and 2 more names. usabl cannot tell');
    expect(why).not.toContain('"Name 16"');
  });

  // Two design names that each differ from a stop only in hidden white space can both be near the
  // same stops. The count is of stops, so a stop near two names counts once.
  it('counts a near stop once when it is near two design names', async () => {
    const THIN = ' ';
    const drafts = await run(req({ type: 'focus-order', sequence: [`A${NBSP}B`, `A${THIN}B`] }), tabbingPage(['A B', 'A B']));
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.evidence.extra).toMatchObject({ sameButForWhiteSpace: 2, nearDesignNames: 2 });
  });

  it('still fails a heading whose name differs only in white space when its level differs', async () => {
    const page = pageWith({ '#h': { name: `Users${NBSP}`, role: 'heading', states: { level: 3 } } });
    const drafts = await run(req({ type: 'heading', name: 'Users', level: 1 }), page);
    expect(drafts.map((d) => d.confidence)).toEqual(['fail']);
    expect(drafts[0]?.whatUserExperiences).toBe(
      'The heading named "Users" followed by a no-break space is level 3. The design names it "Users" and says level 1.',
    );
    expect(drafts[0]?.elementPath).toBe('#h');
    expect(drafts[0]?.evidence.extra).toEqual({ expectedLevel: 1, actualLevel: 3 });
  });

  it('asks for review on a heading near match when one of them could be at the right level', async () => {
    const page = pageWith({
      '#a': { name: `Users${NBSP}`, role: 'heading', states: { level: 3 } },
      '#b': { name: `Users${ZWSP}`, role: 'heading', states: { level: 1 } },
    });
    const drafts = await run(req({ type: 'heading', name: 'Users', level: 1 }), page);
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
  });
});

describe('target size requirement', () => {
  const r = req({ type: 'target-size', target: { role: 'button', name: 'Refresh' }, minCssPx: 24 });

  // One box with nothing that stops usabl measuring it, unless the case says otherwise.
  function sized(box: { width: number; height: number; fragments?: number; unmeasurable?: BoxLimit[] } | null): Page {
    const read = box === null ? null : { fragments: 1, unmeasurable: [], ...box };
    return pageWith({ '#r': button('Refresh') }, { boundingBox: async () => read });
  }

  it.each([
    ['rotated-or-skewed', 'rotated or skewed'],
    ['clip-path', 'clip-path'],
    ['mask', 'mask'],
    ['overflow-clipped', 'hides or scrolls its overflow'],
    ['outside-viewport', 'past the edge of the viewport'],
    ['hit-test-missed', "part of the control's box cannot be hit"],
    ['size-changed-on-scroll', 'the control changed size when it was scrolled into view'],
  ] as const)('is unconfirmed, never a pass, when the box read says %s', async (limit, reason) => {
    // A box large enough to pass, so only the limit can keep it from passing.
    const drafts = await run(r, sized({ width: 44, height: 44, unmeasurable: [limit] }));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain(reason);
    expect(drafts[0]?.evidence.extra).toMatchObject({ unmeasurable: [limit] });
  });

  it('names every limit the box read found, in a fixed order', async () => {
    const drafts = await run(r, sized({ width: 44, height: 44, unmeasurable: ['clip-path', 'rotated-or-skewed'] }));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.why).toMatch(/rotated or skewed.*clip-path/u);
  });

  it('is unconfirmed, never a pass, when the box read names a limit the check has no words for', async () => {
    // A limit added to the box read alone must still stop a pass.
    const alone = await run(r, sized({ width: 44, height: 44, unmeasurable: ['some-new-limit' as BoxLimit] }));
    expect(alone.map((d) => d.confidence)).toEqual(['unverified']);
    const drafts = await run(r, sized({ width: 44, height: 44, unmeasurable: ['some-new-limit' as BoxLimit, 'clip-path'] }));
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.why).toMatch(/clip-path.*a reason usabl has no description for \(some-new-limit\)/u);
    expect(drafts[0]?.evidence.extra).toMatchObject({ unmeasurable: ['clip-path', 'some-new-limit'] });
  });

  it('names a missed hit test last, after the shapes it lists by name', async () => {
    const drafts = await run(r, sized({ width: 44, height: 44, unmeasurable: ['hit-test-missed', 'overflow-clipped'] }));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.why).toMatch(/hides or scrolls its overflow.*cannot be hit/u);
    expect(drafts[0]?.evidence.extra).toMatchObject({ unmeasurable: ['overflow-clipped', 'hit-test-missed'] });
  });

  it('is unconfirmed, never a pass, when only the hit test missed and the box is large enough', async () => {
    // The box read alone would pass: the hit test is the last gate before a pass.
    const drafts = await run(r, sized({ width: 60, height: 60, unmeasurable: ['hit-test-missed'] }));
    expect(drafts.map((d) => d.confidence)).toEqual(['unverified']);
    expect(drafts[0]?.why).toContain('does not take pointer events');
    expect(drafts[0]?.why).toContain('partly off the page');
  });

  it('is unconfirmed, never a pass, when the element is laid out in more than one box', async () => {
    // An inline link that wraps onto two lines: the union of its boxes is large, each box may not be.
    const drafts = await run(r, sized({ width: 120, height: 40, fragments: 2 }));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('laid out in 2 boxes');
  });

  it('passes at or above the minimum in both directions', async () => {
    expect(await run(r, sized({ width: 24, height: 32 }))).toEqual([]);
  });

  it('fails below the minimum and names the size', async () => {
    const drafts = await run(r, sized({ width: 16, height: 16 }));
    expect(drafts[0]?.whatUserExperiences).toBe('"Refresh" is 16 by 16 CSS pixels. The design asks for at least 24.');
    expect(drafts[0]?.elementPath).toBe('#r');
  });

  // The box read skips the hit test for a box too small to hold its points and adds no limit, so
  // the size compare decides: such a box fails on size, never reads as needs review.
  it('fails a 1 pixel and a zero-area control with the size reason', async () => {
    const thin = await run(r, sized({ width: 1, height: 44 }));
    expect(thin).toHaveLength(1);
    expect(thin[0]?.confidence).not.toBe('unverified');
    expect(thin[0]?.whatUserExperiences).toBe('"Refresh" is 1 by 44 CSS pixels. The design asks for at least 24.');
    const empty = await run(r, sized({ width: 0, height: 0 }));
    expect(empty).toHaveLength(1);
    expect(empty[0]?.confidence).not.toBe('unverified');
    expect(empty[0]?.whatUserExperiences).toBe('"Refresh" is 0 by 0 CSS pixels. The design asks for at least 24.');
  });

  it('compares the measured size and never shows a failing size as the minimum', async () => {
    const drafts = await run(r, sized({ width: 23.96, height: 30 }));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.evidence.extra).toMatchObject({ width: 23.96, height: 30 });
    expect(drafts[0]?.whatUserExperiences).toBe('"Refresh" is 23.9 by 30 CSS pixels. The design asks for at least 24.');
  });

  it('is unconfirmed, never a fail, when the element is missing, so the name check reports the absence', async () => {
    const drafts = await run(r, pageWith({}));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.whatUserExperiences).toBe(
      'Whether the button named "Refresh" is at least 24 CSS pixels is unknown: no button on this screen has that name.',
    );
  });

  it('is unconfirmed when two elements have the name', async () => {
    const page = pageWith({ '#a': button('Refresh'), '#b': button('Refresh') }, { boundingBox: async () => ({ width: 1, height: 1, fragments: 1, unmeasurable: [] }) });
    const drafts = await run(r, page);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
  });

  it('is unconfirmed when the size cannot be read', async () => {
    const drafts = await run(r, sized(null));
    expect(drafts[0]?.confidence).toBe('unverified');
  });

  it('only reads the page and does not need it as it loaded', () => {
    const provider = designCheckProvider(r);
    expect(provider?.mutatesPageState).toBeUndefined();
    expect(provider?.requiresPristinePage).toBeUndefined();
  });
});
