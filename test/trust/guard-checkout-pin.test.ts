/**
 * The session pins also carry the local checkout state: the sparse checkout settings and pattern
 * file, and the submodule folders that are empty. The working tree walk reads a missing file as
 * left out on purpose under that state, and the state moves only through files the agent can write,
 * so the Stop hook must see a change to it during a session as drift, as it sees a changed guarded
 * file. A state that does not change, and the default state, change no pin.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { computeSessionPins, diffSessionPins } from '../../src/trust/guard.js';

// The judgment of a changed state, which test/deps/git-checkout-drift.test.ts tests with real git.
// Here it stands in so each test sets its answer, and records each call.
// The check of the start reading against git stands in the same way: by default it agrees.
const judge = vi.hoisted(() => ({
  drift: undefined as undefined | ((start: string, now: string, names: readonly string[]) => Promise<string[]>),
  matches: async (_facts: string): Promise<boolean> => true,
  checked: [] as string[],
}));

vi.mock('../../src/trust/checkout-drift.js', () => ({
  checkoutDrift: async (_git: unknown, start: string, now: string, names: readonly string[]): Promise<string[]> => {
    if (judge.drift === undefined) throw new Error('no judgment set for this test');
    return judge.drift(start, now, names);
  },
  startReadingMatchesGit: async (_git: unknown, facts: string): Promise<boolean> => {
    judge.checked.push(facts);
    return judge.matches(facts);
  },
}));

afterEach(() => {
  judge.drift = undefined;
  judge.matches = async () => true;
  judge.checked = [];
});

const config: UsablConfig = {
  appBaseUrl: 'https://app.example.test',
  uiFileGlobs: ['src/**/*.tsx'],
  discovery: { routerFile: 'src/router.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};

const SPARSE = '.git/info/sparse-checkout';
const SUBMODULES = '.git/modules';
const headContents = { 'usabl.config.json': '{"guardedPaths":["usabl.config.json"]}' };

function pinsWith(checkoutState?: Record<string, string>, guardedPaths: string[] = config.guardedPaths) {
  return computeSessionPins(makeFakeDeps({ headContents, files: headContents, ...(checkoutState === undefined ? {} : { checkoutState }) }), {
    ...config,
    guardedPaths,
  });
}

describe('the checkout state in the session pins', () => {
  it('adds no pin for the default state', async () => {
    const pins = await pinsWith();
    expect(Object.keys(pins)).not.toContain(SPARSE);
    expect(Object.keys(pins)).not.toContain(SUBMODULES);
    expect(diffSessionPins(pins, await pinsWith({}))).toEqual([]);
  });

  it('pins each state by name, in the current pin format', async () => {
    const pins = await pinsWith({ [SPARSE]: '[["",true,"true",["file","aa"]]]', [SUBMODULES]: '["lib"]' });
    expect(pins[SPARSE]).toMatch(/^v4:[0-9a-f]{64}$/u);
    expect(pins[SUBMODULES]).toMatch(/^v4:[0-9a-f]{64}$/u);
  });

  it('reads a state that does not change as no drift', async () => {
    const state = { [SPARSE]: '[["",true,"true",["file","aa"]]]' };
    expect(diffSessionPins(await pinsWith(state), await pinsWith(state))).toEqual([]);
  });

  it('reads sparse checkout turned on, other patterns, and an emptied submodule folder as drift', async () => {
    const before = await pinsWith();
    expect(diffSessionPins(before, await pinsWith({ [SPARSE]: '[["",true,"",["file","aa"]]]' }))).toEqual([SPARSE]);
    const sparse = await pinsWith({ [SPARSE]: '[["",true,"",["file","aa"]]]' });
    expect(diffSessionPins(sparse, await pinsWith({ [SPARSE]: '[["",true,"",["file","bb"]]]' }))).toEqual([SPARSE]);
    expect(diffSessionPins(sparse, await pinsWith({ [SPARSE]: '[["",true,"",["folder"]]]' }))).toEqual([SPARSE]);
    expect(diffSessionPins(before, await pinsWith({ [SUBMODULES]: '["lib"]' }))).toEqual([SUBMODULES]);
  });

  it('keeps a guarded path of the same name: a change to either one is drift', async () => {
    const guarded = [...config.guardedPaths, SPARSE];
    const state = { [SPARSE]: '[["",true,"",["file","aa"]]]' };
    const before = await pinsWith(state, guarded);
    expect(Object.keys(before)).toContain(SPARSE);
    expect(diffSessionPins(before, await pinsWith(state, guarded))).toEqual([]);
    expect(diffSessionPins(before, await pinsWith({ [SPARSE]: '[["",true,"",["file","bb"]]]' }, guarded))).toEqual([SPARSE]);
    expect(diffSessionPins(before, await pinsWith({}, guarded))).toEqual([SPARSE]);
    // The guarded path alone, with no checkout state, pins as it did before.
    const alone = await pinsWith({}, guarded);
    expect(diffSessionPins(alone, await computeSessionPins(makeFakeDeps({ headContents, files: headContents }), { ...config, guardedPaths: guarded }))).toEqual([]);
  });

  it('pins the guarded files as before when the checkout state is the default', async () => {
    const pins = await pinsWith();
    expect(Object.keys(pins).sort()).toEqual(
      Object.keys(await computeSessionPins(makeFakeDeps({ headContents, files: headContents }), config)).sort(),
    );
    expect(Object.keys(pins)).toContain('usabl.config.json');
  });
});

const START = '.git/usabl/checkout-start';
const START_FACTS = '{"format":1,"start":true}';
const NOW_FACTS = '{"format":1,"start":false}';

interface DriftCall {
  start: string;
  now: string;
  names: string[];
}

/**
 * Pins with checkout state facts. `drift` stands in for checkoutDrift and records each call.
 */
function factPins(
  options: {
    state?: Record<string, string>;
    facts?: string;
    previous?: Record<string, string> | null;
    drift?: (names: readonly string[]) => string[];
    guardedPaths?: string[];
    calls?: DriftCall[];
  } = {},
) {
  const calls = options.calls ?? [];
  const deps = makeFakeDeps({
    headContents,
    files: headContents,
    ...(options.state === undefined ? {} : { checkoutState: options.state }),
    checkoutFacts: options.facts ?? START_FACTS,
  });
  judge.drift = async (start, now, names) => {
    calls.push({ start, now, names: [...names] });
    if (options.drift === undefined) throw new Error('git could not answer');
    return options.drift(names);
  };
  return computeSessionPins(deps, { ...config, guardedPaths: options.guardedPaths ?? config.guardedPaths }, { previous: options.previous ?? null });
}

const SPARSE_ON = { [SPARSE]: '[["",true,"true",["file","aa"]]]' };
const SPARSE_MORE = { [SPARSE]: '[["",true,"true",["file","bb"]]]' };

describe('the checkout state facts from the first stop of a session', () => {
  it('are stored at the first stop as a pin of their own that holds them, and change no other pin', async () => {
    const pins = await factPins({ state: SPARSE_ON });
    expect(pins[START]).toMatch(/^v4:[0-9a-f]{64}:[A-Za-z0-9+/]+=*$/u);
    expect(Buffer.from((pins[START] ?? '').split(':')[2] ?? '', 'base64').toString('utf8')).toBe(START_FACTS);
    const { [START]: _start, ...rest } = pins;
    expect(rest).toEqual(await pinsWith(SPARSE_ON));
    expect(Object.keys(pins)).toEqual(Object.keys(pins).sort());
  });

  it("are stored only after usabl's reading of the start patterns is checked against git", async () => {
    await factPins({ state: SPARSE_ON });
    expect(judge.checked).toEqual([START_FACTS]);
  });

  it('are not stored when usabl reads the start patterns otherwise than git, so any change is drift', async () => {
    judge.matches = async () => false;
    const calls: DriftCall[] = [];
    const first = await factPins({ state: SPARSE_ON });
    expect(Object.keys(first)).not.toContain(START);
    // Every other pin is what it is when the check agrees.
    expect(first).toEqual(await pinsWith(SPARSE_ON));
    const later = await factPins({ state: SPARSE_MORE, facts: NOW_FACTS, previous: first, drift: () => [], calls });
    expect(calls).toEqual([]);
    expect(diffSessionPins(first, later)).toEqual([SPARSE]);
  });

  it('are not stored when the check against git throws', async () => {
    judge.matches = async () => {
      throw new Error('git could not answer');
    };
    expect(Object.keys(await factPins({ state: SPARSE_ON }))).not.toContain(START);
  });

  it('are not checked against git on a later stop', async () => {
    const first = await factPins({ state: SPARSE_ON });
    judge.checked = [];
    await factPins({ state: SPARSE_MORE, facts: NOW_FACTS, previous: first, drift: () => [] });
    expect(judge.checked).toEqual([]);
  });

  it('are kept on later stops, so every stop of the session judges a change from the first one', async () => {
    const first = await factPins({ state: SPARSE_ON });
    const later = await factPins({ state: SPARSE_ON, facts: NOW_FACTS, previous: first });
    expect(later[START]).toBe(first[START]);
    expect(diffSessionPins(first, later)).toEqual([]);
  });

  it('let a change the reader judges as not drift through, and keep the first pin for it', async () => {
    const calls: DriftCall[] = [];
    const first = await factPins({ state: SPARSE_ON });
    const later = await factPins({ state: SPARSE_MORE, facts: NOW_FACTS, previous: first, drift: () => [], calls });
    expect(calls).toEqual([{ start: START_FACTS, now: NOW_FACTS, names: [SPARSE] }]);
    expect(later[SPARSE]).toBe(first[SPARSE]);
    expect(diffSessionPins(first, later)).toEqual([]);
  });

  it('let a state that went back to the default, or a name new to the session, through when the reader says so', async () => {
    const first = await factPins({ state: SPARSE_ON });
    const off = await factPins({ state: { [SUBMODULES]: '["vendor/lib"]' }, facts: NOW_FACTS, previous: first, drift: () => [] });
    expect(off[SPARSE]).toBe(first[SPARSE]);
    expect(Object.keys(off)).not.toContain(SUBMODULES);
    expect(diffSessionPins(first, off)).toEqual([]);
  });

  it('report a change the reader judges as drift, by its name', async () => {
    const first = await factPins({ state: SPARSE_ON });
    const later = await factPins({ state: { ...SPARSE_MORE, [SUBMODULES]: '["lib"]' }, facts: NOW_FACTS, previous: first, drift: () => [SUBMODULES] });
    expect(diffSessionPins(first, later)).toEqual([SUBMODULES]);
  });

  it('read every change as drift when the reader cannot decide', async () => {
    const first = await factPins({ state: SPARSE_ON });
    const later = await factPins({ state: { ...SPARSE_MORE, [SUBMODULES]: '["lib"]' }, facts: NOW_FACTS, previous: first });
    expect(diffSessionPins(first, later)).toEqual([SUBMODULES, SPARSE].sort());
  });

  it('ask the reader nothing when the state did not change', async () => {
    const calls: DriftCall[] = [];
    const first = await factPins({ state: SPARSE_ON });
    await factPins({ state: SPARSE_ON, facts: NOW_FACTS, previous: first, drift: () => [], calls });
    expect(calls).toEqual([]);
  });

  it('keep the older rule for pins an older usabl wrote: no facts are added, and any change is drift', async () => {
    const calls: DriftCall[] = [];
    const { [START]: _start, ...older } = await factPins({ state: SPARSE_ON });
    const same = await factPins({ state: SPARSE_ON, facts: NOW_FACTS, previous: older, drift: () => [], calls });
    expect(Object.keys(same)).not.toContain(START);
    expect(diffSessionPins(older, same)).toEqual([]);
    const changed = await factPins({ state: SPARSE_MORE, facts: NOW_FACTS, previous: older, drift: () => [], calls });
    expect(diffSessionPins(older, changed)).toEqual([SPARSE]);
    expect(calls).toEqual([]);
  });

  it('read every change as drift when the stored facts do not match their own pin', async () => {
    const calls: DriftCall[] = [];
    const first = await factPins({ state: SPARSE_ON });
    const [hash] = (first[START] ?? '').split(':').slice(1);
    const forged = { ...first, [START]: `v4:${hash ?? ''}:${Buffer.from('{"format":1,"other":true}').toString('base64')}` };
    const later = await factPins({ state: SPARSE_MORE, facts: NOW_FACTS, previous: forged, drift: () => [], calls });
    expect(calls).toEqual([]);
    expect(later[START]).toBe(forged[START]);
    expect(diffSessionPins(forged, later)).toEqual([SPARSE]);
  });

  it('never let a change through for a name that is also a guarded path', async () => {
    const guardedPaths = [...config.guardedPaths, SPARSE];
    const first = await factPins({ state: SPARSE_ON, guardedPaths });
    const later = await factPins({ state: SPARSE_MORE, facts: NOW_FACTS, previous: first, drift: () => [], guardedPaths });
    expect(diffSessionPins(first, later)).toEqual([SPARSE]);
  });

  it('still report a changed guarded file next to a change that is not drift', async () => {
    const first = await factPins({ state: SPARSE_ON });
    const edited = { 'usabl.config.json': '{"guardedPaths":[]}' };
    judge.drift = async () => [];
    const later = await computeSessionPins(
      makeFakeDeps({ headContents: edited, files: edited, checkoutState: SPARSE_MORE, checkoutFacts: NOW_FACTS }),
      config,
      { previous: first },
    );
    expect(diffSessionPins(first, later)).toEqual(['usabl.config.json']);
  });

  it('are not stored when the caller gives no session, so pins compare as they did before', async () => {
    const pins = await computeSessionPins(makeFakeDeps({ headContents, files: headContents, checkoutState: SPARSE_ON, checkoutFacts: START_FACTS }), config);
    expect(Object.keys(pins)).not.toContain(START);
    expect(pins).toEqual(await pinsWith(SPARSE_ON));
  });
});
