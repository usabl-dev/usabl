import { describe, expect, it, vi } from 'vitest';
import type {
  ApiResponse,
  AxNode,
  Draft,
  Page,
  Provider,
  ProviderOutput,
  ReadinessOutcome,
  ReadinessProbe,
  RuleApplicability,
  SurfaceConfig,
} from '../../src/contracts/index.js';
import { markUnseenScreens } from '../../src/coverage/unseen.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeCheckRunner } from '../../src/providers/check-runner.js';
import { renderEvidenceOf } from '../../src/gate/index.js';
import { makeStepRunner } from '../../src/providers/keyboard-walk/steps.js';
import { makeKeyboardWalkProvider } from '../../src/providers/keyboard-walk/index.js';
import { testConfig } from '../helpers.js';

const SCREEN = { id: 'clusters', url: 'http://127.0.0.1:5173/clusters' };

interface ScriptedPageSpec {
  activePaths: string[];
  activeNodes: Array<AxNode | null>;
  onClose?: () => void;
}

function readAt<T>(values: T[], index: number, fallback: T): T {
  return values[index] ?? fallback;
}

async function makeScriptedPage(spec: ScriptedPageSpec): Promise<Page> {
  const deps = makeFakeDeps();
  const page = await deps.browser.open(SCREEN.url);
  let cursor = -1;
  const currentIndex = (): number => (cursor < 0 ? 0 : cursor);

  return Object.assign(page, {
    tab: async () => {
      cursor += 1;
    },
    activePath: async () => readAt(spec.activePaths, currentIndex(), '#first'),
    activeNode: async () => readAt(spec.activeNodes, currentIndex(), null),
    drainAnnouncements: async () => [],
    close: async () => {
      spec.onClose?.();
    },
  });
}

function makeDraft(rule: string): Draft {
  return {
    rule,
    layer: 'fake',
    severity: 'serious',
    evidenceClass: 'deterministic',
    screenId: SCREEN.id,
    elementPath: '#first',
    elementName: 'Save',
    role: 'button',
    whatUserExperiences: 'A button has no accessible name',
    why: 'AT users hear an unlabeled control',
    fix: 'Add an accessible name to the button',
    evidence: {},
    confidence: 'fail',
  };
}

describe('makeCheckRunner', () => {
  it.each(['before', 'during', 'unreadable'])('withholds evidence when script is detected %s checks without a signal', async (when) => {
    const page = await makeScriptedPage({ activePaths: [], activeNodes: [] });
    const inspect = vi.fn().mockResolvedValue(true);
    if (when === 'during') inspect.mockResolvedValueOnce(false);
    if (when === 'unreadable') inspect.mockRejectedValueOnce(new Error('private browser message'));
    Object.assign(page, { hasAppScript: inspect });
    const run = vi.fn(async () => [makeDraft('unconfirmed')]);
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [{ id: 'live', layer: 'fake', capabilities: ['live'], run }],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);
    expect(run).toHaveBeenCalledTimes(when === 'during' ? 1 : 0);
    expect(scan).toMatchObject({
      stops: [], drafts: [], notes: [], applicability: [],
      gaps: [{ ref: 'readiness:clusters', state: 'not-covered', reason: expect.stringContaining('reachedWhen') }],
    });
    expect(scan.gaps[0]?.reason).not.toContain('private browser message');
  });

  it('records transcript stops, provider drafts, and capability-denied gaps', async () => {
    const page = await makeScriptedPage({
      activePaths: ['#first', '#second', '#first'],
      activeNodes: [
        { name: 'Save', role: 'button', states: {} },
        { name: 'Cancel', role: 'button', states: {} },
        { name: 'Save', role: 'button', states: {} },
      ],
    });
    const allowedDraft = makeDraft('allowed-provider-rule');
    const allowedProvider: Provider = {
      id: 'allowed-live',
      layer: 'fake',
      capabilities: ['live'],
      run: async (): Promise<Draft[]> => [allowedDraft],
    };
    const deniedRun = vi.fn(async (): Promise<Draft[]> => [makeDraft('should-not-run')]);
    const deniedProvider: Provider = {
      id: 'needs-net',
      layer: 'fake',
      capabilities: ['network'],
      run: deniedRun,
    };
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [allowedProvider, deniedProvider],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(deniedRun).not.toHaveBeenCalled();
    expect(scan.drafts).toEqual([allowedDraft]);
    expect(scan.stops.length).toBeGreaterThan(0);
    expect(scan.gaps).toEqual([
      {
        ref: 'provider:needs-net',
        state: 'capability-denied',
        reason: 'provider needs-net denied capability: network',
      },
    ]);
  });

  it('skips row scope for a preview draft, so an element it cannot find again adds no gap', async () => {
    // A preview finding never moves the verdict. If its element could not be found again, a row
    // scope gap would still take the screen out of the cleanly scanned set, and a preview finding
    // alone would turn a verified run into not covered.
    const page = Object.assign(
      await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] }),
      { rowContext: async () => ({ kind: 'unreadable', reason: 'element-missing' }) as const },
    );
    const preview: Draft = { ...makeDraft('deque:own-rule'), layer: 'deque', evidenceClass: 'preview', elementPath: '#gone' };
    const engine: Provider = {
      id: 'deque',
      layer: 'deque',
      capabilities: ['live'],
      run: async (): Promise<Draft[]> => [preview],
    };
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [engine],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.gaps).toEqual([]);
    expect(scan.drafts).toEqual([preview]);
  });

  it('still adds the row scope gap for a deterministic draft on the same page', async () => {
    const page = Object.assign(
      await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] }),
      { rowContext: async () => ({ kind: 'unreadable', reason: 'element-missing' }) as const },
    );
    const gating: Draft = { ...makeDraft('button-name'), layer: 'axe', elementPath: '#gone' };
    const preview: Draft = { ...makeDraft('deque:own-rule'), layer: 'deque', evidenceClass: 'preview', elementPath: '#gone' };
    const both: Provider = {
      id: 'both',
      layer: 'fake',
      capabilities: ['live'],
      run: async (): Promise<Draft[]> => [gating, preview],
    };
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [both],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]?.reason).toContain('rule button-name');
    expect(scan.drafts).toEqual([{ ...gating, confidence: 'unverified' }, preview]);
  });

  it('carries a provider note onto the scan, and a screen with only a note has no gaps', async () => {
    // A design-system pack that finds its markup only inside frames or shadow roots says so in a
    // note. The screen still counts as cleanly scanned, because the note never becomes a gap.
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    const note = {
      ref: 'provider:rhds-rulepack/out-of-document',
      reason: '3 RHDS element(s) sit inside frames or shadow roots, which the RHDS rulepack does not read, so the RHDS rules did not check them.',
    };
    const pack: Provider = {
      id: 'rhds-rulepack',
      layer: 'rhds',
      capabilities: ['live'],
      run: async (): Promise<ProviderOutput> => ({ drafts: [], gaps: [], notes: [note] }),
    };
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [pack],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.notes).toEqual([note]);
    expect(scan.gaps).toEqual([]);
    expect(scan.drafts).toEqual([]);
  });

  it('carries provider applicability onto the scan', async () => {
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    const entry: RuleApplicability = {
      screenId: SCREEN.id,
      layer: 'fake',
      rule: 'video-caption',
      outcome: 'inapplicable',
      elementCount: 0,
    };
    const reporter: Provider = {
      id: 'reporter',
      layer: 'fake',
      capabilities: ['live'],
      run: async (): Promise<ProviderOutput> => ({ drafts: [], applicability: [entry] }),
    };
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [reporter],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.applicability).toEqual([entry]);
    expect(scan.drafts).toEqual([]);
    expect(scan.gaps).toEqual([]);
  });

  it('makes a screen not covered when the isolated browser blocked any of its requests', async () => {
    // A blocked script or stylesheet can remove the very control that carries a barrier, so the
    // page that was measured is not the page users get. That is never a pass: the screen is a
    // coverage gap that names the origin, while its drafts are still reported.
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    Object.assign(page, {
      blockedRequests: async () => ['https://cdn.example', 'https://evil.example'],
    });
    const draft = makeDraft('still-reported');
    const provider: Provider = {
      id: 'reporter',
      layer: 'fake',
      capabilities: ['live'],
      run: async (): Promise<Draft[]> => [draft],
    };
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [provider],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.drafts).toEqual([draft]);
    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]?.state).toBe('not-covered');
    expect(scan.gaps[0]?.ref).toBe(SCREEN.url);
    expect(scan.gaps[0]?.reason).toContain('https://cdn.example');
    expect(scan.gaps[0]?.reason).toContain('https://evil.example');
    expect(scan.gaps[0]?.reason).toContain('judge.allowOrigins');
  });

  it('adds no gap when the isolated browser blocked nothing', async () => {
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    Object.assign(page, { blockedRequests: async () => [] });
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });
    expect((await runner.scan(SCREEN)).gaps).toEqual([]);
  });

  it('turns provider throws into not-covered gaps and closes the page', async () => {
    let closeCalls = 0;
    const page = await makeScriptedPage({
      activePaths: ['#first', '#first'],
      activeNodes: [{ name: 'Save', role: 'button', states: {} }, { name: 'Save', role: 'button', states: {} }],
      onClose: () => {
        closeCalls += 1;
      },
    });
    const thrower: Provider = {
      id: 'thrower',
      layer: 'fake',
      capabilities: ['live'],
      run: async (): Promise<Draft[]> => {
        throw new Error('provider exploded');
      },
    };
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [thrower],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.drafts).toEqual([]);
    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]).toMatchObject({
      ref: 'provider:thrower',
      state: 'not-covered',
    });
    expect(scan.gaps[0]?.reason).toContain('provider exploded');
    expect(closeCalls).toBe(1);
  });

  it('threads the scan profile into the provider context and defaults to app', async () => {
    const seen: Array<string | undefined> = [];
    const spy: Provider = {
      id: 'profile-spy',
      layer: 'fake',
      capabilities: ['live'],
      run: async (ctx): Promise<Draft[]> => {
        seen.push(ctx.profile);
        return [];
      },
    };
    const runnerFor = (page: Page) =>
      makeCheckRunner({
        browser: { open: async () => page, close: async () => {} },
        providers: [spy],
        config: testConfig(),
        allowedCapabilities: ['live'],
        stepRunner: makeStepRunner(),
      });

    const docsPage = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    await runnerFor(docsPage).scan({ ...SCREEN, profile: 'docs' });
    expect(seen).toEqual(['docs']);

    seen.length = 0;
    const appPage = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    await runnerFor(appPage).scan(SCREEN);
    expect(seen).toEqual(['app']);
  });

  it('returns a not-covered gap when the page never becomes ready', async () => {
    const page = await makeScriptedPage({ activePaths: ['#first'], activeNodes: [null] });
    const runner = makeCheckRunner({
      browser: {
        open: async (): Promise<Page> =>
          Object.assign(page, {
            gotoReady: async (): Promise<void> => {
              throw new Error('page did not stop changing within 15000ms');
            },
          }),
        close: async () => {},
      },
      providers: [],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    // A page that never settled is disclosed, never scanned and reported as clean.
    expect(scan.stops).toEqual([]);
    expect(scan.applicability).toEqual([]);
    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]).toMatchObject({ ref: SCREEN.url, state: 'not-covered' });
    expect(scan.gaps[0]?.reason).toContain('page did not stop changing');
  });

  it.each([
    ["browserType.launch: Executable doesn't exist at /example/chrome", 'usabl install --browser'],
    ['browserType.launch: missing system library', 'missing system library'],
  ])('names the browser check when Chromium fails to start: %s', async (message, detail) => {
    const runner = makeCheckRunner({
      browser: {
        open: async () => { throw new Error(message); },
        close: async () => {},
      },
      providers: [],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);
    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]).toMatchObject({ ref: SCREEN.url, state: 'not-covered' });
    expect(scan.gaps[0]?.reason).toContain('usabl doctor');
    expect(scan.gaps[0]?.reason).toContain(detail);
  });

  it('names surfaces[].url as the fix when nothing answers at a surface url', async () => {
    const runner = makeCheckRunner({
      browser: {
        open: async (): Promise<Page> => {
          throw new Error(`page.goto: net::ERR_CONNECTION_REFUSED at ${SCREEN.url}`);
        },
        close: async () => {},
      },
      providers: [],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.drafts).toEqual([]);
    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]).toMatchObject({ ref: SCREEN.url, state: 'not-covered' });
    const reason = scan.gaps[0]?.reason ?? '';
    expect(reason).toMatch(/^screen failed to open: nothing answered at /);
    expect(reason).toContain('Start the app');
    expect(reason).toContain('set surfaces[].url for screen clusters in usabl.config.json');
    expect(reason).not.toContain('appBaseUrl');
    expect(reason).toContain('ERR_CONNECTION_REFUSED');
  });

  // The browser's message ends with "at <url>", and the reason already names the url, so it printed
  // twice. The reason keeps the browser's error code and names the url once.
  it('names the url once when nothing answered', async () => {
    const runner = makeCheckRunner({
      browser: {
        open: async (): Promise<Page> => {
          throw new Error(`page.goto: net::ERR_CONNECTION_REFUSED at ${SCREEN.url}\nCall log:\n  - navigating to "${SCREEN.url}"`);
        },
        close: async () => {},
      },
      providers: [],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });
    const reason = (await runner.scan(SCREEN)).gaps[0]?.reason ?? '';
    expect(reason.split(SCREEN.url)).toHaveLength(2);
    expect(reason).toContain('The browser said net::ERR_CONNECTION_REFUSED.');
  });

  it('names no setting when the runner cannot tell where the screen url came from', async () => {
    const runner = makeCheckRunner({
      browser: {
        open: async (): Promise<Page> => {
          throw new Error(`page.goto: net::ERR_CONNECTION_REFUSED at ${SCREEN.url}`);
        },
        close: async () => {},
      },
      providers: [],
      config: testConfig({ surfaces: [] }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    const reason = scan.gaps[0]?.reason ?? '';
    expect(reason).toMatch(/^screen failed to open: nothing answered at /);
    expect(reason).toContain('Start the app');
    expect(reason).toContain('or fix the URL configured for this screen.');
    expect(reason).not.toContain('appBaseUrl');
    expect(reason).not.toContain('surfaces[]');
    expect(reason).toContain('ERR_CONNECTION_REFUSED');
  });

  it('returns a not-covered gap when browser.open throws and never rejects', async () => {
    const runner = makeCheckRunner({
      browser: {
        open: async (): Promise<Page> => {
          throw new Error('open failed');
        },
        close: async () => {},
      },
      providers: [],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    await expect(runner.scan(SCREEN)).resolves.toEqual({
      screenId: SCREEN.id,
      url: SCREEN.url,
      stops: [],
      drafts: [],
      // Nothing was opened, so nothing is known about which rules applied here.
      applicability: [],
      notes: [],
      // Nothing rendered, so no reachability claim is made either way.
      reachedSelectorPresent: null,
      reachedWhenSelector: null,
      gaps: [
        {
          ref: SCREEN.url,
          state: 'not-covered',
          reason: 'screen failed to open: open failed',
        },
      ],
    });
  });

  it('makes no reachability claim when the surface declares no reachedWhen', async () => {
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.reachedSelectorPresent).toBeNull();
    expect(scan.reachedWhenSelector).toBeNull();
  });

  it('records reachedSelectorPresent true when a declared reachedWhen matches the DOM', async () => {
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    // queryAll returns one match for the declared selector, so the screen provably rendered.
    Object.assign(page, { queryAll: async () => [{ selector: 'main#app-root' }] });
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig({
        surfaces: [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: 'main#app-root' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.reachedSelectorPresent).toBe(true);
    expect(scan.reachedWhenSelector).toBe('main#app-root');
  });

  it('records reachedSelectorPresent false when a declared reachedWhen matches nothing', async () => {
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    // queryAll returns no matches, so the element the operator said proves the load was absent.
    Object.assign(page, { queryAll: async () => [] });
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig({
        surfaces: [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: 'main#app-root' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.reachedSelectorPresent).toBe(false);
    expect(scan.reachedWhenSelector).toBe('main#app-root');
  });

  it('records whether a declared readiness response arrived, and names it', async () => {
    for (const [responses, seen] of [
      [[{ url: 'http://127.0.0.1:5173/api/clusters', status: 200, contentType: 'application/json', sentBeforeWalk: true }], true],
      [[{ url: 'http://127.0.0.1:5173/api/clusters', status: 401, contentType: 'application/json', sentBeforeWalk: true }], false],
      [[], false],
    ] as const) {
      const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
      Object.assign(page, { apiResponses: async () => responses });
      const runner = makeCheckRunner({
        browser: { open: async () => page, close: async () => {} },
        providers: [],
        config: testConfig({
          appBaseUrl: 'http://127.0.0.1:5173',
          surfaces: [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: { response: '/api/clusters' } }],
        }),
        allowedCapabilities: ['live'],
        stepRunner: makeStepRunner(),
      });

      const scan = await runner.scan(SCREEN);

      expect(scan.reachedResponseSeen).toBe(seen);
      expect(scan.reachedWhenResponse).toBe('/api/clusters');
      // No selector was declared, so no selector claim is made.
      expect(scan.reachedSelectorPresent).toBeNull();
    }
  });

  it('does not count a declared response that a check caused, only traffic sent before the walk', async () => {
    // A page with no data responses at load, where a provider's run then fires the declared path
    // and is answered 200. That request is usabl's doing, not the screen loading.
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    let walkStarted = false;
    const responses: ApiResponse[] = [];
    Object.assign(page, {
      markWalkStart: async () => {
        walkStarted = true;
      },
      apiResponses: async () => responses.map((response) => ({ ...response })),
    });
    const clickingProvider: Provider = {
      id: 'clicks-something',
      layer: 'fake',
      capabilities: ['live'],
      run: async (): Promise<Draft[]> => {
        responses.push({
          url: 'http://127.0.0.1:5173/api/clusters',
          status: 200,
          contentType: 'application/json',
          sentBeforeWalk: !walkStarted,
        });
        return [];
      },
    };
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [clickingProvider],
      config: testConfig({
        appBaseUrl: 'http://127.0.0.1:5173',
        surfaces: [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: { response: '/api/clusters' } }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(walkStarted).toBe(true);
    expect(scan.reachedResponseSeen).toBe(false);
  });

  it('does not count a declared response the page sent on load that was answered only during the walk', async () => {
    // The request went out before the walk and its answer arrived after the walk began. Whatever
    // that answer mounted, the walk ran without it, so the screen's data was not there when usabl
    // checked it. The real readiness wait holds the walk while such a request is in flight, so this
    // only happens when the budget runs out first.
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    let walkStarted = false;
    Object.assign(page, {
      markWalkStart: async () => {
        walkStarted = true;
      },
      apiResponses: async () =>
        walkStarted
          ? [{ url: 'http://127.0.0.1:5173/api/clusters', status: 200, contentType: 'application/json', sentBeforeWalk: true }]
          : [],
    });
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig({
        appBaseUrl: 'http://127.0.0.1:5173',
        surfaces: [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: { response: '/api/clusters' } }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(walkStarted).toBe(true);
    expect(scan.reachedResponseSeen).toBe(false);
  });

  it('asks readiness to wait only for a declared selector, under the signal cap', async () => {
    // The fake readiness does not wait, so the test reads the probe the runner handed it and asks
    // it directly, the way the real driver does once the page has settled.
    const probes: Array<ReadinessProbe | undefined> = [];
    let contentMounted = false;
    const pageFor = async (): Promise<Page> => {
      const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
      return Object.assign(page, {
        gotoReady: async (readyWhen?: ReadinessProbe): Promise<void> => {
          probes.push(readyWhen);
        },
        queryAll: async () => (contentMounted ? [{ selector: 'table#clusters' }] : []),
      });
    };
    const runnerFor = (reachedWhen: SurfaceConfig['reachedWhen'], signalTimeoutMs?: number) =>
      makeCheckRunner({
        browser: { open: pageFor, close: async () => {} },
        providers: [],
        config: testConfig({
          surfaces: [{ id: SCREEN.id, url: SCREEN.url, files: [], ...(reachedWhen === undefined ? {} : { reachedWhen }) }],
          ...(signalTimeoutMs === undefined ? {} : { signalTimeoutMs }),
        }),
        allowedCapabilities: ['live'],
        stepRunner: makeStepRunner(),
      });

    await runnerFor(undefined).scan(SCREEN);
    // A response stays seen once it arrived, so it cannot say the screen is still showing its
    // data. It never holds or ends the wait.
    await runnerFor({ response: '/api/clusters' }).scan(SCREEN);
    await runnerFor('table#clusters').scan(SCREEN);
    await runnerFor({ selector: 'table#clusters', response: '/api/clusters' }, 4_000).scan(SCREEN);

    expect(probes[0]).toBeUndefined();
    expect(probes[1]).toBeUndefined();
    const probe = probes[2];
    expect(probe?.timeoutMs).toBe(15_000);
    expect(probes[3]?.timeoutMs).toBe(4_000);
    // Shell only: the selector has not held, so readiness keeps waiting.
    await expect(probe?.holds()).resolves.toBe(false);
    contentMounted = true;
    await expect(probe?.holds()).resolves.toBe(true);
  });

  it('stops the readiness wait at once on a page that is plainly not this screen', async () => {
    // A redirect to a page with a password field is a sign-in page whatever the signal says, so
    // waiting the whole cap for the screen's content would only delay the gap.
    const probes: Array<ReadinessProbe | undefined> = [];
    const page = await makeScriptedPage({ activePaths: ['#first'], activeNodes: [null] });
    Object.assign(page, {
      gotoReady: async (readyWhen?: ReadinessProbe): Promise<void> => {
        probes.push(readyWhen);
      },
      currentUrl: async () => 'http://127.0.0.1:5173/sign-in',
      countEverywhere: async () => 1,
      queryAll: async () => [],
    });
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig({
        surfaces: [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: 'table#clusters' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    await expect(probes[0]?.holds()).resolves.toBe(true);
    expect(scan.gaps[0]?.reason).toContain('redirected away');
  });

  it('ends the screen as a gap with no walk when the selector did not hold within the cap', async () => {
    // The wait ran out with the declared selector absent. Walking and checking a page that does
    // not show the screen's content would only produce evidence about some other page.
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    let walkStarted = false;
    let tabs = 0;
    Object.assign(page, {
      markWalkStart: async () => {
        walkStarted = true;
      },
      tab: async () => {
        tabs += 1;
      },
      queryAll: async () => [],
    });
    const providerRun = vi.fn(async (): Promise<Draft[]> => [makeDraft('should-not-run')]);
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [{ id: 'checks', layer: 'fake', capabilities: ['live'], run: providerRun }],
      config: testConfig({
        surfaces: [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: 'table#clusters' }],
        signalTimeoutMs: 4_000,
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(walkStarted).toBe(false);
    expect(tabs).toBe(0);
    expect(providerRun).not.toHaveBeenCalled();
    expect(scan.stops).toEqual([]);
    expect(scan.drafts).toEqual([]);
    expect(scan.reachedSelectorPresent).toBe(false);
    const reasons = markUnseenScreens([scan]).screens[0]?.gaps.map((gap) => gap.reason) ?? [];
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('table#clusters');
    expect(reasons[0]).toContain('4000');
    expect(reasons[0]).toContain('signalTimeoutMs');
  });

  it('never reads a timed-out signal as held render evidence, even when the selector appears just after', async () => {
    // The gate pays down a floored barrier when the screen's signal held. A signal the readiness
    // wait reported as timed-out did not hold, whatever a later read of the selector finds.
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    let mounted = false;
    Object.assign(page, {
      gotoReady: async (readyWhen?: ReadinessProbe): Promise<ReadinessOutcome> => {
        await readyWhen?.holds();
        mounted = true;
        return { signal: 'timed-out' };
      },
      queryAll: async () => (mounted ? [{ selector: 'table#clusters' }] : []),
    });
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig({ surfaces: [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: 'table#clusters' }] }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(renderEvidenceOf([scan]).get(SCREEN.id)?.signalHeld).toBe(false);
  });

  it('ends the screen as a gap when the cap ran out, even if the selector appears just after', async () => {
    // The selector mounts after the cap ran out and before the landing read. The page was not
    // settled when it appeared, so a walk and checks run then would grade a moving page. The
    // readiness outcome decides, whatever the landing read says.
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    let mounted = false;
    let walkStarted = false;
    Object.assign(page, {
      gotoReady: async (readyWhen?: ReadinessProbe): Promise<ReadinessOutcome> => {
        // The real wait asked the probe at settled moments and it never held, then the cap ran out.
        expect(await readyWhen?.holds()).toBe(false);
        mounted = true;
        return { signal: 'timed-out' };
      },
      markWalkStart: async () => {
        walkStarted = true;
      },
      queryAll: async () => (mounted ? [{ selector: 'table#clusters' }] : []),
    });
    const providerRun = vi.fn(async (): Promise<Draft[]> => [makeDraft('should-not-run')]);
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [{ id: 'checks', layer: 'fake', capabilities: ['live'], run: providerRun }],
      config: testConfig({
        surfaces: [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: 'table#clusters' }],
        signalTimeoutMs: 4_000,
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(walkStarted).toBe(false);
    expect(providerRun).not.toHaveBeenCalled();
    expect(scan.stops).toEqual([]);
    expect(scan.reachedSelectorPresent).toBe(false);
    const reasons = markUnseenScreens([scan]).screens[0]?.gaps.map((gap) => gap.reason) ?? [];
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('table#clusters');
    expect(reasons[0]).toContain('4000');
  });

  it('does not count a selector that held before the walk and was gone after the checks', async () => {
    // The selector held before the walk and was gone after it, so the walk or a check changed
    // the page. The part holds only when it held at both moments.
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    let walkStarted = false;
    Object.assign(page, {
      markWalkStart: async () => {
        walkStarted = true;
      },
      queryAll: async () => (walkStarted ? [] : [{ selector: 'table#clusters' }]),
    });
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig({
        surfaces: [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: 'table#clusters' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(walkStarted).toBe(true);
    expect(scan.reachedSelectorPresent).toBe(false);
  });

  it('reads a reachedWhen that throws in the DOM as absent, not a scan failure', async () => {
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    // A malformed selector makes the browser query throw. It cannot match, so it reads as absent
    // and the scan still completes rather than failing the whole screen.
    Object.assign(page, {
      queryAll: async () => {
        throw new Error('invalid selector');
      },
    });
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig({
        surfaces: [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: ':::bad' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.reachedSelectorPresent).toBe(false);
    expect(scan.gaps).toEqual([]);
  });
});

describe('makeCheckRunner and the walk record', () => {
  // The keyboard walk hands its stops to the caller for checkPage's blank-page check. The CLI reads
  // its own transcript, so the scan it builds must be exactly the scan it built before.
  it('builds the same scan of a blank page with the keyboard walk as without it', async () => {
    const blankPage = async (): Promise<Page> =>
      Object.assign(await makeScriptedPage({ activePaths: ['#app', '#app', '#app'], activeNodes: [null, null, null] }), {
        activeElementIs: async (selector: string) => selector === 'body',
      });
    const scanWith = async (providers: Provider[]) =>
      makeCheckRunner({
        browser: { open: async () => blankPage(), close: async () => {} },
        providers,
        config: testConfig(),
        allowedCapabilities: ['live'],
        stepRunner: makeStepRunner(),
        transcriptTabCap: 3,
      }).scan(SCREEN);

    const withWalk = await scanWith([makeKeyboardWalkProvider({ tabCap: 5 })]);
    const withoutWalk = await scanWith([]);

    expect(withWalk).toStrictEqual(withoutWalk);
    expect('walk' in withWalk).toBe(false);
    expect(withWalk.stops).toEqual([{ index: 0, elementPath: '#app', announcement: [], onBody: true }]);
  });
});

describe('makeCheckRunner and what a body-only page shows', () => {
  // The CLI reads a screen whose walk stayed on the body as not covered whatever it shows, so it
  // never reads what the page shows, and its scan keeps the shape it has on main.
  it('does not read what a blank page shows, and adds no field to the scan', async () => {
    const read = vi.fn(async () => true);
    const page = Object.assign(await makeScriptedPage({ activePaths: ['#app', '#app', '#app'], activeNodes: [null, null, null] }), {
      activeElementIs: async (selector: string) => selector === 'body',
      pageShowsContent: read,
    });
    const scan = await makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 3,
    }).scan(SCREEN);

    expect(read).not.toHaveBeenCalled();
    expect(Object.keys(scan).sort()).toEqual(
      ['applicability', 'drafts', 'gaps', 'notes', 'reachedSelectorPresent', 'reachedWhenSelector', 'screenId', 'stops', 'url'],
    );
  });
});

describe('makeCheckRunner and a page that leaves its screen during the checks', () => {
  // The CLI reads the address once at load to judge how the page loaded. A page can still move
  // after that: a focus handler navigates, or an auth timer sends it to a sign-in page. With no
  // reachedWhen selector nothing else would notice, and the checks would measure the other page.
  const SIGN_IN = 'http://127.0.0.1:5173/sign-in';

  // A scripted page whose address is `before` until the first Tab, and `after` from then on.
  async function movingPage(before: string, after: () => Promise<string>): Promise<Page> {
    const page = await makeScriptedPage({ activePaths: ['#first', '#second', '#first'], activeNodes: [null, null, null] });
    let moved = false;
    const tab = page.tab.bind(page);
    return Object.assign(page, {
      tab: async () => {
        moved = true;
        await tab();
      },
      currentUrl: async () => (moved ? after() : before),
    });
  }

  // A provider that reports one accessibility barrier only on the sign-in page.
  const signInBarrier = (page: Page): Provider => ({
    id: 'fake-axe',
    layer: 'fake',
    capabilities: ['live'],
    run: async (): Promise<Draft[]> => ((await page.currentUrl()) === SIGN_IN ? [makeDraft('sign-in-rule')] : []),
  });

  async function scanOf(page: Page, providers: Provider[], surfaces?: SurfaceConfig[], screen = SCREEN) {
    const scan = await makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers,
      config: testConfig(surfaces === undefined ? {} : { surfaces }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    }).scan(screen);
    // The unseen pass runs over collected scans after the page is closed. It must not add or
    // remove anything here, so the scan is read as the gate would read it.
    return markUnseenScreens([scan]).screens[0]!;
  }

  function expectLeftScreen(scan: Awaited<ReturnType<typeof scanOf>>, ref = SCREEN.url) {
    // Checked first, so a scan with no gap fails on the line that says it would read verified.
    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]?.ref).toBe(ref);
    expect(scan.gaps[0]?.state).toBe('not-covered');
    expect(scan.drafts).toEqual([]);
    expect(scan.stops).toEqual([]);
    expect(scan.applicability).toEqual([]);
    expect(scan.notes).toEqual([]);
  }

  it('does not verify a screen whose page moves to a clean page on the first Tab', async () => {
    const page = await movingPage(SCREEN.url, async () => 'http://127.0.0.1:5173/elsewhere');

    const scan = await scanOf(page, [signInBarrier(page)]);

    expectLeftScreen(scan);
    const reason = scan.gaps[0]?.reason ?? '';
    expect(reason).toContain('left');
    expect(reason).toContain('http://127.0.0.1:5173/clusters');
    expect(reason).toContain('http://127.0.0.1:5173/elsewhere');
    expect(reason).toContain('sign in again');
    expect(reason).toContain('on focus or on a timer');
    // A tab panel's fragment no longer leaves the screen, so the advice is about route parts.
    expect(reason).toContain('configure the screen url with');
    expect(reason).not.toContain('tab panels');
  });

  it('reports no finding from the page it moved to when that page carries an accessibility barrier', async () => {
    const page = await movingPage(SCREEN.url, async () => SIGN_IN);

    const scan = await scanOf(page, [signInBarrier(page)]);

    expectLeftScreen(scan);
    expect(scan.gaps[0]?.reason).toContain(SIGN_IN);
  });

  it('names both addresses without their query or fragment', async () => {
    const page = await movingPage(`${SCREEN.url}?token=SECRETPOISON`, async () => `${SIGN_IN}?token=SECRETPOISON#state=SECRETPOISON`);

    const scan = await scanOf(page, []);

    expectLeftScreen(scan);
    expect(scan.gaps[0]?.reason).not.toContain('SECRETPOISON');
  });

  it('still verifies a page that stays on its address, and keeps its findings', async () => {
    // A read-only provider stands in for the checks. The real keyboard walk provider would read this
    // scripted page's cycling focus as a walk cut short, which is a gap of its own.
    const page = await movingPage(SCREEN.url, async () => SCREEN.url);
    const finds: Provider = {
      id: 'fake-axe',
      layer: 'fake',
      capabilities: ['live'],
      run: async (): Promise<Draft[]> => [makeDraft('axe-rule')],
    };

    const scan = await scanOf(page, [finds]);

    expect(scan.gaps).toEqual([]);
    expect(scan.stops.length).toBeGreaterThan(0);
    expect(scan.drafts.map((draft) => draft.rule)).toEqual(['axe-rule']);
  });

  it('still verifies a page whose query changes during the walk while its path and fragment stay', async () => {
    const page = await movingPage(`${SCREEN.url}?tab=a#/list`, async () => `${SCREEN.url}?tab=b#/list`);

    const scan = await scanOf(page, []);

    expect(scan.gaps).toEqual([]);
    expect(scan.stops.length).toBeGreaterThan(0);
  });

  it('compares with the address the page loaded at, so a redirect on load is not a move', async () => {
    const page = await movingPage(`${SCREEN.url}/overview`, async () => `${SCREEN.url}/overview`);

    const scan = await scanOf(page, []);

    expect(scan.gaps).toEqual([]);
  });

  it('still verifies a page whose tab panel sets the hash during the walk', async () => {
    // A plain fragment is a place on the page, not a route, when the screen's url has none. A tab
    // panel that sets #tab-2, gains a fragment, changes one, or drops one stays on the screen.
    for (const [before, after] of [
      [SCREEN.url, `${SCREEN.url}#tab-2`],
      [`${SCREEN.url}#tab-1`, `${SCREEN.url}#tab-2`],
      [`${SCREEN.url}#section`, SCREEN.url],
    ] as const) {
      const page = await movingPage(before, async () => after);

      const scan = await scanOf(page, []);

      expect(scan.gaps).toEqual([]);
      expect(scan.stops.length).toBeGreaterThan(0);
    }
  });

  it('does not verify a page whose hash route changes during the walk', async () => {
    // A fragment that starts with #/ or #! is a hash route: the whole screen lives there.
    for (const [before, after] of [
      [`${SCREEN.url}#/clusters`, `${SCREEN.url}#/login`],
      [`${SCREEN.url}#!/a`, `${SCREEN.url}#!/b`],
      [SCREEN.url, `${SCREEN.url}#/login`],
    ] as const) {
      const page = await movingPage(before, async () => after);

      const scan = await scanOf(page, []);

      expectLeftScreen(scan);
    }
  });

  it('reads every fragment as a route for a screen whose url has a plain fragment', async () => {
    // An app that routes with plain fragments is configured that way, as /app#clusters. On such a
    // screen a fragment change is leaving it.
    const screen = { id: 'app-clusters', url: 'http://127.0.0.1:5173/app#clusters' };
    const page = await movingPage(screen.url, async () => 'http://127.0.0.1:5173/app#login');

    const scan = await scanOf(page, [], undefined, screen);

    expectLeftScreen(scan, screen.url);
  });

  it('does not catch a plain fragment route on a screen configured without a fragment', async () => {
    // The limit, held here so a change to it is a decision. /app gaining #login reads as a tab
    // panel would. A reachedWhen selector that the sign-in page lacks is what catches it.
    const screen = { id: 'app', url: 'http://127.0.0.1:5173/app' };
    const page = await movingPage(screen.url, async () => 'http://127.0.0.1:5173/app#login');

    const scan = await scanOf(page, [], undefined, screen);

    expect(scan.gaps).toEqual([]);
  });

  it('does not verify a screen whose address cannot be read after the checks', async () => {
    for (const after of [async () => '', async (): Promise<string> => Promise.reject(new Error('page closed'))]) {
      const page = await movingPage(SCREEN.url, after);

      const scan = await scanOf(page, [signInBarrier(page)]);

      expectLeftScreen(scan);
      expect(scan.gaps[0]?.reason).toContain('could not report its address');
    }
  });

  it('does not verify a screen whose address could not be read at load', async () => {
    const page = await movingPage('', async () => SCREEN.url);

    const scan = await scanOf(page, []);

    expectLeftScreen(scan);
    expect(scan.gaps[0]?.reason).toContain('could not report its address');
  });

  it('still verifies a tab panel that sets the hash on a screen with a reachedWhen selector', async () => {
    const page = await movingPage(SCREEN.url, async () => `${SCREEN.url}#tab-2`);
    Object.assign(page, { queryAll: async () => [{ selector: 'header nav' }] });

    const scan = await scanOf(page, [], [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: 'header nav' }]);

    expect(scan.gaps).toEqual([]);
    expect(scan.reachedSelectorPresent).toBe(true);
  });

  it('does not verify a move to another path even when a selector both pages match held', async () => {
    // A selector that a shared header matches is on the sign-in page too, so it held before and
    // after the walk. The address is read whatever the selector, so the move is still a gap.
    const page = await movingPage(SCREEN.url, async () => 'http://127.0.0.1:5173/login');
    Object.assign(page, { queryAll: async () => [{ selector: 'header nav' }] });

    const scan = await scanOf(page, [signInBarrier(page)], [{ id: SCREEN.id, url: SCREEN.url, files: [], reachedWhen: 'header nav' }]);

    expectLeftScreen(scan);
    expect(scan.gaps[0]?.reason).toContain('http://127.0.0.1:5173/login');
  });

  it('does not verify a page that moves to another origin at the same path', async () => {
    // An SSO portal root, or a www home page after the session ends, has the path of the app root.
    const screen = { id: 'home', url: 'https://app.example.com/' };
    const page = await movingPage(screen.url, async () => 'https://login.example.com/');

    const scan = await scanOf(page, [], undefined, screen);

    expectLeftScreen(scan, screen.url);
    expect(scan.gaps[0]?.reason).toContain('https://login.example.com/');
  });

  it('reads the query as part of the route for a screen whose url has one', async () => {
    const screen = { id: 'admin-clusters', url: 'http://127.0.0.1:5173/admin.php?page=clusters' };
    const page = await movingPage(screen.url, async () => 'http://127.0.0.1:5173/admin.php?page=login');

    const scan = await scanOf(page, [], undefined, screen);

    expectLeftScreen(scan, screen.url);
    expect(scan.gaps[0]?.reason).not.toContain('page=');
  });

  it('reports the late refusal, not the move, when both happened', async () => {
    const page = await movingPage(SCREEN.url, async () => SIGN_IN);
    let walked = false;
    Object.assign(page, {
      markWalkStart: async () => {
        walked = true;
      },
      unauthorizedApiRequests: async () => (walked ? ['http://127.0.0.1:5173/api/me'] : []),
    });

    const scan = await makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [signInBarrier(page)],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      sessionConfigured: true,
    }).scan(SCREEN);

    expect(scan.drafts).toEqual([]);
    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]?.reason).toContain('401');
  });
});

describe('makeCheckRunner and where the address is read when a provider acts on the page', () => {
  // Flow and voice requirements click and type, and a flow may move the route on purpose. The
  // address is read before the first provider that may move the page on purpose, so an intended
  // move after that point does not drop the findings taken on the screen before it. A provider that
  // acts on the page but never means to leave it, such as the PatternFly probes, runs before that
  // read, so a move while it runs is still leaving.
  const HASH_SCREEN = { id: 'clusters', url: 'http://127.0.0.1:5173/#/clusters' };

  async function hashPage(): Promise<{ page: Page; go: (url: string) => void }> {
    const page = await makeScriptedPage({ activePaths: ['#first', '#second', '#first'], activeNodes: [null, null, null] });
    let address = HASH_SCREEN.url;
    Object.assign(page, { currentUrl: async () => address });
    return {
      page,
      go: (url: string) => {
        address = url;
      },
    };
  }

  const readOnly: Provider = {
    id: 'fake-axe',
    layer: 'fake',
    capabilities: ['live'],
    run: async (): Promise<Draft[]> => [makeDraft('axe-rule')],
  };

  // A flow that activates the Settings link, which moves the hash route on purpose.
  const routingFlow = (go: (url: string) => void): Provider => ({
    id: 'intake-flow',
    layer: 'flow',
    capabilities: ['live'],
    mutatesPageState: true,
    navigatesOnPurpose: true,
    run: async (): Promise<Draft[]> => {
      go('http://127.0.0.1:5173/#/settings');
      return [];
    },
  });

  // A provider like the PatternFly rulepack: it clicks and presses Escape, and never means to move
  // the page. `during` runs inside its run, so a test can move the page while it runs.
  const prober = (during: () => void = () => {}): Provider => ({
    id: 'pf-rulepack',
    layer: 'pf',
    capabilities: ['live'],
    mutatesPageState: true,
    run: async (): Promise<Draft[]> => {
      during();
      return [makeDraft('pf-rule')];
    },
  });

  async function scanWith(page: Page, providers: Provider[], surfaces?: SurfaceConfig[]) {
    const scan = await makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers,
      config: testConfig(surfaces === undefined ? {} : { surfaces }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    }).scan(HASH_SCREEN);
    return markUnseenScreens([scan]).screens[0]!;
  }

  // A flow or voice contract that reports a marker draft only when the page is at `route`, so a test
  // can see on which route it ran. A requirement checked on the wrong page would count for this one.
  const passesOnlyAt = (id: string, layer: string, page: Page, route: string): Provider => ({
    id,
    layer,
    capabilities: ['live'],
    mutatesPageState: true,
    navigatesOnPurpose: true,
    run: async (): Promise<Draft[]> => ((await page.currentUrl()) === route ? [makeDraft(`${id}-passed`)] : []),
  });

  it('skips a later flow when an earlier flow moved the route, and names the flow that moved it', async () => {
    const { page, go } = await hashPage();
    const later = passesOnlyAt('intake:flow-save', 'intake-flow', page, 'http://127.0.0.1:5173/#/settings');

    const scan = await scanWith(page, [readOnly, prober(), routingFlow(go), later]);

    expect(scan.drafts.map((draft) => draft.rule).sort()).toEqual(['axe-rule', 'pf-rule']);
    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]).toMatchObject({ ref: 'provider:intake:flow-save', state: 'not-covered' });
    expect(scan.gaps[0]?.reason).toContain('intake-flow');
    expect(scan.gaps[0]?.reason).toContain('intake:flow-save');
  });

  it('skips a later voice contract the same way', async () => {
    const { page, go } = await hashPage();
    const contract = passesOnlyAt('intake:voice-save', 'voicing', page, 'http://127.0.0.1:5173/#/settings');

    const scan = await scanWith(page, [readOnly, routingFlow(go), contract]);

    expect(scan.drafts.map((draft) => draft.rule)).toEqual(['axe-rule']);
    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]).toMatchObject({ ref: 'provider:intake:voice-save', state: 'not-covered' });
  });

  it('runs a later flow when the earlier flow left the route where it was', async () => {
    const { page } = await hashPage();
    const stays: Provider = { ...routingFlow(() => {}), id: 'intake:flow-open' };
    const later = passesOnlyAt('intake:flow-save', 'intake-flow', page, HASH_SCREEN.url);

    const scan = await scanWith(page, [readOnly, stays, later]);

    expect(scan.gaps).toEqual([]);
    expect(scan.drafts.map((draft) => draft.rule).sort()).toEqual(['axe-rule', 'intake:flow-save-passed']);
  });

  it('keeps the findings on a screen whose own selector a flow removes when it moves the route on purpose, and gaps that flow', async () => {
    // The selector is read where the address is, before the flow, so the flow's intended move does
    // not make the whole screen a gap. It is read again at the end, and it is gone, so the flow's own
    // result is not confirmed to be on this screen: the flow gets a gap. That is the cost of guarding
    // the last flow: a last flow that leaves the screen's own content behind cannot verify.
    const { page, go } = await hashPage();
    let flowRan = false;
    Object.assign(page, { queryAll: async () => (flowRan ? [] : [{ selector: 'table#clusters' }]) });
    const flow = routingFlow((url) => {
      flowRan = true;
      go(url);
    });

    const scan = await scanWith(page, [readOnly, prober(), flow], [{ id: HASH_SCREEN.id, url: HASH_SCREEN.url, files: [], reachedWhen: 'table#clusters' }]);

    expect(scan.reachedSelectorPresent).toBe(true);
    expect(scan.drafts.map((draft) => draft.rule).sort()).toEqual(['axe-rule', 'pf-rule']);
    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]).toMatchObject({ ref: 'provider:intake-flow', state: 'not-covered' });
  });

  it('drops the last flow result and gaps it when the content is swapped at the same address while it runs', async () => {
    // No 401 and no address change: the app swaps a sign-in form in while the only flow runs. The
    // selector held at the read point and is gone at the end.
    const { page } = await hashPage();
    let flowRan = false;
    Object.assign(page, { queryAll: async () => (flowRan ? [] : [{ selector: 'table#clusters' }]) });
    const flow: Provider = {
      id: 'intake:flow-save',
      layer: 'intake-flow',
      capabilities: ['live'],
      mutatesPageState: true,
      navigatesOnPurpose: true,
      run: async (): Promise<Draft[]> => {
        flowRan = true;
        return [makeDraft('intake:flow-save-passed')];
      },
    };

    const scan = await scanWith(page, [readOnly, prober(), flow], [{ id: HASH_SCREEN.id, url: HASH_SCREEN.url, files: [], reachedWhen: 'table#clusters' }]);

    expect(scan.drafts.map((draft) => draft.rule).sort()).toEqual(['axe-rule', 'pf-rule']);
    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]).toMatchObject({ ref: 'provider:intake:flow-save', state: 'not-covered' });
    expect(scan.gaps[0]?.reason).toContain('table#clusters');
  });

  it('skips the second flow when the selector is gone after the first', async () => {
    const { page } = await hashPage();
    let firstRan = false;
    Object.assign(page, { queryAll: async () => (firstRan ? [] : [{ selector: 'table#clusters' }]) });
    const first: Provider = {
      id: 'intake:flow-open',
      layer: 'intake-flow',
      capabilities: ['live'],
      mutatesPageState: true,
      navigatesOnPurpose: true,
      run: async (): Promise<Draft[]> => {
        firstRan = true;
        return [makeDraft('intake:flow-open-passed')];
      },
    };
    const second = passesOnlyAt('intake:flow-save', 'intake-flow', page, HASH_SCREEN.url);

    const scan = await scanWith(page, [readOnly, first, second], [{ id: HASH_SCREEN.id, url: HASH_SCREEN.url, files: [], reachedWhen: 'table#clusters' }]);

    expect(scan.drafts.map((draft) => draft.rule)).toEqual(['axe-rule']);
    const skipped = scan.gaps.find((gap) => gap.ref === 'provider:intake:flow-save');
    expect(skipped?.state).toBe('not-covered');
    expect(skipped?.reason).toContain('intake:flow-open');
    // The first flow is the last that ran, and the selector is gone at the end too, so its own
    // result is not confirmed either.
    expect(scan.gaps.map((gap) => gap.ref).sort()).toEqual(['provider:intake:flow-open', 'provider:intake:flow-save']);
  });

  it('still verifies a last flow that keeps the selector', async () => {
    const { page } = await hashPage();
    Object.assign(page, {
      queryAll: async () => [{ selector: 'table#clusters' }],
      observeScreen: async () => ({ forms: 1, dialogs: 0, expandables: 0, pictures: 0, media: 0, tables: 0, width: 800, height: 600 }),
    });
    const flow = passesOnlyAt('intake:flow-save', 'intake-flow', page, HASH_SCREEN.url);

    const scan = await scanWith(page, [readOnly, prober(), flow], [{ id: HASH_SCREEN.id, url: HASH_SCREEN.url, files: [], reachedWhen: 'table#clusters' }]);

    expect(scan.gaps).toEqual([]);
    expect(scan.seenOnScreen?.forms).toBe(1);
    expect(scan.drafts.map((draft) => draft.rule).sort()).toEqual(['axe-rule', 'intake:flow-save-passed', 'pf-rule']);
  });

  it('leaves a flow-free scan as it was: a selector gone after the providers makes the screen unseen', async () => {
    const { page } = await hashPage();
    let rowsRead = false;
    Object.assign(page, {
      queryAll: async () => (rowsRead ? [] : [{ selector: 'table#clusters' }]),
      rowContext: async () => {
        rowsRead = true;
        return { kind: 'none' } as const;
      },
    });

    const scan = await scanWith(page, [readOnly, prober()], [{ id: HASH_SCREEN.id, url: HASH_SCREEN.url, files: [], reachedWhen: 'table#clusters' }]);

    expect(scan.reachedSelectorPresent).toBe(false);
    expect(scan.drafts).toEqual([]);
    expect(scan.gaps).toHaveLength(1);
  });

  it('still fails the selector when it is gone before the flows run', async () => {
    const { page, go } = await hashPage();
    let probed = false;
    Object.assign(page, { queryAll: async () => (probed ? [] : [{ selector: 'table#clusters' }]) });

    const scan = await scanWith(
      page,
      [readOnly, prober(() => (probed = true)), routingFlow(go)],
      [{ id: HASH_SCREEN.id, url: HASH_SCREEN.url, files: [], reachedWhen: 'table#clusters' }],
    );

    expect(scan.reachedSelectorPresent).toBe(false);
    expect(scan.drafts).toEqual([]);
    expect(scan.gaps).toHaveLength(1);
  });

  it('reads at the end of the scan when the only flow is written for another screen', async () => {
    // The flow for screen settings runs here and reports nothing. It must not move the read point,
    // so a move during the row read after the providers is still seen.
    const { page, go } = await hashPage();
    const elsewhere: Provider = {
      ...routingFlow(() => {}),
      id: 'intake:flow-settings',
      appliesBeforeScan: () => ({ applies: false, why: 'the requirement names another screen' }),
    };
    Object.assign(page, {
      rowContext: async () => {
        go('http://127.0.0.1:5173/#/login');
        return { kind: 'none' } as const;
      },
    });

    const scan = await scanWith(page, [readOnly, elsewhere]);

    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]?.reason).toContain('at the end of the scan');
    expect(scan.drafts).toEqual([]);
  });

  it('names the flow the address was read before', async () => {
    const { page, go } = await hashPage();
    const tab = page.tab.bind(page);
    Object.assign(page, {
      tab: async () => {
        go('http://127.0.0.1:5173/#/login');
        await tab();
      },
    });

    const scan = await scanWith(page, [readOnly, routingFlow(go)]);

    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]?.reason).toContain('before intake-flow ran');
  });

  it('keeps the axe and rulepack findings taken before a hash-routed flow that moves the route on purpose', async () => {
    const { page, go } = await hashPage();
    page.hasAppScript = async () => (await page.currentUrl()) !== HASH_SCREEN.url;

    const scan = await scanWith(page, [routingFlow(go), prober(), readOnly]);

    expect(scan.gaps).toEqual([]);
    expect(scan.drafts.map((draft) => draft.rule).sort()).toEqual(['axe-rule', 'pf-rule']);
  });

  it('does not verify a page that a provider acting on it moved, with no flow present', async () => {
    // A probe click that navigates, or anything else that moves the page while the rulepack runs.
    const { page, go } = await hashPage();

    const scan = await scanWith(page, [readOnly, prober(() => go('http://127.0.0.1:5173/#/login'))]);

    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]?.reason).toContain('left its screen');
    expect(scan.drafts).toEqual([]);
  });

  it('does not verify a page that a sign-in timer moves while the rulepack runs, with a flow present', async () => {
    // The timer fires while the probes run, before any flow. The flow then moves the route on
    // purpose, which would hide the earlier move if the address were read only before the probes.
    const { page, go } = await hashPage();

    const scan = await scanWith(page, [routingFlow(go), prober(() => go('http://127.0.0.1:5173/#/login')), readOnly]);

    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]?.reason).toContain('http://127.0.0.1:5173/#/login');
    expect(scan.drafts).toEqual([]);
  });

  it('still does not verify a page that a timer moves during the walk, with a flow present', async () => {
    const { page, go } = await hashPage();
    const tab = page.tab.bind(page);
    Object.assign(page, {
      tab: async () => {
        go('http://127.0.0.1:5173/#/login');
        await tab();
      },
    });

    const scan = await scanWith(page, [routingFlow(go), readOnly]);

    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]?.reason).toContain('left its screen');
    expect(scan.drafts).toEqual([]);
  });

  it('does not verify a page that a read-only provider moved, with a flow present', async () => {
    const { page, go } = await hashPage();
    const moving: Provider = {
      ...readOnly,
      run: async (): Promise<Draft[]> => {
        go('http://127.0.0.1:5173/#/login');
        return [makeDraft('axe-rule')];
      },
    };

    const scan = await scanWith(page, [routingFlow(go), moving]);

    expect(scan.gaps).toHaveLength(1);
    expect(scan.drafts).toEqual([]);
  });

  it('reads the address after every provider when none acts on the page', async () => {
    const { page, go } = await hashPage();
    const moving: Provider = {
      ...readOnly,
      run: async (): Promise<Draft[]> => {
        go('http://127.0.0.1:5173/#/login');
        return [makeDraft('axe-rule')];
      },
    };

    const scan = await scanWith(page, [readOnly, moving]);

    expect(scan.gaps).toHaveLength(1);
    expect(scan.drafts).toEqual([]);
  });

  it('reads the address at the very end on a screen with no flow or voice contract', async () => {
    // No provider may move the page on purpose, so the read waits for everything, including the
    // row read after the providers. The page moves during that row read, after the rulepack ran, so
    // only a read at the very end sees it.
    const { page, go } = await hashPage();
    Object.assign(page, {
      rowContext: async () => {
        go('http://127.0.0.1:5173/#/login');
        return { kind: 'none' } as const;
      },
    });

    const scan = await scanWith(page, [readOnly, prober()]);

    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]?.reason).toContain('left its screen');
    expect(scan.drafts).toEqual([]);
  });
});

describe('makeCheckRunner page images for the docs generator', () => {
  function imagePage(page: Page): Page {
    return Object.assign(page, {
      queryAll: async (selector: string) =>
        selector.includes('img') ? [{ selector: '#logo' }, { selector: '#chart' }] : [],
      axAt: async (selector: string): Promise<AxNode | null> =>
        selector === '#logo' ? { name: 'Company logo', role: 'img', states: {} } : null,
    });
  }

  it('reads the images on the screen only when the caller asks for them', async () => {
    const page = imagePage(await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] }));
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      collectPageImages: true,
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.images).toEqual([
      { elementPath: '#logo', name: 'Company logo', role: 'img', decorative: false },
      { elementPath: '#chart', name: null, role: null, decorative: false },
    ]);
    expect(scan.imagesNotListed).toBeUndefined();
  });

  it('leaves a gating scan exactly as it was when nobody asked for images', async () => {
    const page = imagePage(await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] }));
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
    });

    const scan = await runner.scan(SCREEN);

    expect('images' in scan).toBe(false);
    expect('imagesNotListed' in scan).toBe(false);
  });

  it('adds no gap and keeps the scan when the image read fails', async () => {
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [null, null] });
    Object.assign(page, {
      queryAll: async (selector: string) => {
        if (selector.includes('img')) throw new Error('page went away');
        return [];
      },
    });
    const runner = makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [],
      config: testConfig(),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      collectPageImages: true,
    });

    const scan = await runner.scan(SCREEN);

    expect(scan.gaps).toEqual([]);
    expect(scan.stops.length).toBeGreaterThan(0);
    expect('images' in scan).toBe(false);
  });
});

describe('screen observations', () => {
  it.each([false, true])('reads once after the checks and before close, read failure %s', async (fails) => {
    const order: string[] = [];
    const page = await makeScriptedPage({ activePaths: ['#first', '#first'], activeNodes: [], onClose: () => order.push('close') });
    const counts = { forms: 1, dialogs: 0, expandables: 2, pictures: 1, media: 1, tables: 0, width: 800, height: 600 };
    Object.assign(page, { observeScreen: async () => {
      order.push('read');
      if (fails) throw new Error('private message');
      return counts;
    } });
    const scan = await makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers: [{ id: 'live', layer: 'fake', capabilities: ['live'], run: async () => {
        order.push('check');
        return [makeDraft('checked')];
      } }],
      config: testConfig(), allowedCapabilities: ['live'], stepRunner: makeStepRunner(),
    }).scan(SCREEN);
    expect(order).toEqual(['check', 'read', 'close']);
    expect(scan.seenOnScreen).toEqual(fails ? undefined : { ...counts, tabStops: 1 });
    expect(scan.gaps).toEqual([]);
    expect(scan.drafts).toHaveLength(1);
  });
});
