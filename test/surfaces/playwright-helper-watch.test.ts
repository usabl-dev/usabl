/**
 * checkPage with and without a watch of the test's own actions, on a scripted page. The page
 * adoption is replaced with a fake page and the provider list is cut to the keyboard walk, so the
 * result depends on nothing but checkPage's own code. Without a watch, checkPage must give exactly
 * the result it gave before the watch existed: the goldens below were taken from main before the
 * watch was added. The real-browser cases are in playwright-watch.real.integration.test.ts.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Page as PwPage } from 'playwright';
import type { Page } from '../../src/contracts/index.js';
import { makeFakePage } from '../../src/deps/fakes.js';
import { actionWatchFor, type ActionWatchSession } from '../../src/voicing/action-watch.js';
import type { WatchRecords } from '../../src/voicing/watched-actions.js';

const adopted = vi.hoisted((): { page: Page | null; adoptions: number } => ({ page: null, adoptions: 0 }));

vi.mock('../../src/deps/real.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/deps/real.js')>();
  return {
    ...actual,
    adoptPage: async () => {
      if (adopted.page === null) {
        throw new Error('the test did not script a page');
      }
      adopted.adoptions += 1;
      return adopted.page;
    },
  };
});

vi.mock('../../src/providers/core-stack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/providers/core-stack.js')>();
  return {
    ...actual,
    makeScanProviders: (...args: Parameters<typeof actual.makeScanProviders>) =>
      actual.makeScanProviders(...args).filter((provider) => provider.id === 'keyboard-walk'),
  };
});

const { checkPage } = await import('../../src/surfaces/playwright-helper.js');

const PAGE_URL = 'http://127.0.0.1:5173/clusters';
const BODY_PATH = '#app';

// A page whose focus order is the given stops, then the body, then the first stop again.
function scriptedPage(stops: Array<{ path: string; name: string; role: string }>, overrides: Partial<Page> = {}): Page {
  let cursor = -1;
  const at = (): { path: string; name: string; role: string } | null => {
    if (cursor < 0 || stops.length === 0) {
      return null;
    }
    const index = cursor % (stops.length + 1);
    return index === stops.length ? null : (stops[index] ?? null);
  };
  return makeFakePage({
    currentUrl: async () => PAGE_URL,
    focusBody: async () => {
      cursor = -1;
    },
    tab: async () => {
      cursor += 1;
    },
    activePath: async () => at()?.path ?? BODY_PATH,
    activeElementIs: async (selector) => selector === 'body' && at() === null,
    activeNode: async () => {
      const stop = at();
      return stop === null ? null : { name: stop.name, role: stop.role, states: {} };
    },
    ...overrides,
  });
}

function pwPage(url = PAGE_URL): PwPage {
  return { url: () => url, viewportSize: () => ({ width: 1024, height: 768 }) } as unknown as PwPage;
}

const dirs: string[] = [];

async function project(reachedWhen?: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'usabl-checkpage-watch-'));
  dirs.push(dir);
  const config = {
    appBaseUrl: 'http://127.0.0.1:5173',
    uiFileGlobs: ['src/**'],
    discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
    surfaces: [{ id: 'clusters', url: PAGE_URL, files: ['src/clusters.tsx'], ...(reachedWhen === undefined ? {} : { reachedWhen }) }],
    guardedPaths: [],
  };
  await writeFile(join(dir, 'usabl.config.json'), JSON.stringify(config, null, 2));
  return dir;
}

afterEach(async () => {
  adopted.page = null;
  adopted.adoptions = 0;
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

// The result as text, with the temporary project folder named the same on every run.
function asText(result: unknown, root: string): string {
  return JSON.stringify(result).split(JSON.stringify(root).slice(1, -1)).join('<root>');
}

describe('checkPage without a watch gives the result it gave before the watch existed', () => {
  it('on a page with one named control', async () => {
    adopted.page = scriptedPage([{ path: '#save', name: 'Save', role: 'button' }]);
    const root = await project();

    const result = await checkPage(pwPage(), { projectRoot: root, tabCap: 10 });

    expect(asText(result, root)).toMatchInlineSnapshot(`"{"verdict":"verified","failures":[],"needsReview":[],"gaps":[],"drafts":[],"summary":"No new accessibility barriers found by automated checks. 1 screen as loaded, 1024 × 768, axe-core 4.13.0. Automated checks: 0 blocking, 0 needs review, 0 gap(s) Check by hand Tab to every control. Look for visible focus. Try Enter and Space on buttons. Zoom to 400%. Check text reflow and reach. Test target size and spacing. usabl checked the screens as they loaded. It did not check what appears only after a click or key press, except what a flow, a voice requirement, or its own keyboard, menu, and dialog checks test. Open the rest and check it. Check headings, link purpose and alt text. Match names to visible labels. https://usabl-dev.github.io/usabl/manual-checks.html","notes":[],"project":{"root":"<root>","configFound":true}}"`);
  });

  it('on a page with a control that has no name and a stop with no role', async () => {
    adopted.page = scriptedPage([
      { path: '#icon', name: '', role: 'button' },
      { path: '#card', name: '', role: 'generic' },
    ]);
    const root = await project();

    const result = await checkPage(pwPage(), { projectRoot: root, tabCap: 10 });

    expect(asText(result, root)).toMatchInlineSnapshot(`"{"verdict":"regression","failures":[{"rule":"keyboard-walk-unnamed-interactive","layer":"walk","severity":"serious","evidenceClass":"deterministic","screenId":"page","elementPath":"#icon","elementName":null,"role":"button","whatUserExperiences":"An interactive element has no accessible name; screen-reader users hear only the role.","why":"A button reached via Tab has no accessible name in the AX tree.","fix":"Add aria-label or visible text to the element.","evidence":{"role":{"value":"button","source":"ax-tree","fromTree":true}},"confidence":"fail"}],"needsReview":[],"gaps":[],"drafts":[{"rule":"keyboard-walk-unnamed-interactive","layer":"walk","severity":"serious","evidenceClass":"deterministic","screenId":"page","elementPath":"#icon","elementName":null,"role":"button","whatUserExperiences":"An interactive element has no accessible name; screen-reader users hear only the role.","why":"A button reached via Tab has no accessible name in the AX tree.","fix":"Add aria-label or visible text to the element.","evidence":{"role":{"value":"button","source":"ax-tree","fromTree":true}},"confidence":"fail"},{"rule":"voicing/stop-no-role","layer":"voicing","severity":"serious","evidenceClass":"preview","screenId":"page","elementPath":"#card","elementName":null,"role":"generic","whatUserExperiences":"Whether a screen reader user hears a role at Tab stop 2 is unknown.","why":"usabl could not judge the stop: the read that tells a scroll container from other content failed.","fix":"Check this stop by hand with a screen reader.","evidence":{"role":{"value":"generic","source":"ax-tree","fromTree":true},"extra":{"stop":2,"reason":"scroll read failed"}},"confidence":"unverified"}],"summary":"regression: 1 blocking, 0 needs review, 0 gap(s) advisory: 0 preview finding(s) and 1 preview check(s) usabl could not judge, shown for review and never counted in the verdict Check by hand Check focus, reflow at 400% zoom, content after clicks, names and alt text. https://usabl-dev.github.io/usabl/manual-checks.html","advisory":[{"rule":"voicing/stop-no-role","layer":"voicing","severity":"serious","evidenceClass":"preview","screenId":"page","elementPath":"#card","elementName":null,"role":"generic","whatUserExperiences":"Whether a screen reader user hears a role at Tab stop 2 is unknown.","why":"usabl could not judge the stop: the read that tells a scroll container from other content failed.","fix":"Check this stop by hand with a screen reader.","evidence":{"role":{"value":"generic","source":"ax-tree","fromTree":true},"extra":{"stop":2,"reason":"scroll read failed"}},"confidence":"unverified"}],"notes":[],"project":{"root":"<root>","configFound":true}}"`);
  });

  it('on a labeled page that is not at its screen', async () => {
    adopted.page = scriptedPage([{ path: '#save', name: 'Save', role: 'button' }], {
      currentUrl: async () => 'http://127.0.0.1:5173/login',
    });
    const root = await project();

    const result = await checkPage(pwPage('http://127.0.0.1:5173/login'), { screenId: 'clusters', projectRoot: root, tabCap: 10 });

    expect(asText(result, root)).toMatchInlineSnapshot(`"{"verdict":"not_covered","failures":[],"needsReview":[],"gaps":[{"ref":"landing:clusters","state":"not-covered","reason":"checkPage was told this page is screen clusters, at http://127.0.0.1:5173/clusters, and the page is at http://127.0.0.1:5173/login. Only the path and the fragment are compared, so a test on another host or port still matches. The page is not that screen, so usabl did not check it and reports no findings for it. If the session expired, sign in again before the check. If the screen moved, correct its url in usabl.config.json or pass expectedUrl. Addresses are shown without their sign-in credentials, query string, or fragment, because any of them can carry a token, so two addresses that differ only in the fragment look the same here."}],"drafts":[],"summary":"not_covered: 0 blocking, 0 needs review, 1 gap(s) Check by hand Check focus, reflow at 400% zoom, content after clicks, names and alt text. https://usabl-dev.github.io/usabl/manual-checks.html","notes":[],"project":{"root":"<root>","configFound":true}}"`);
  });
});

const FINDING_CHANGE = { added: { StaticText: 1 }, removed: {}, changed: {}, addedNames: ['Saved'] };

// One silent action and one the watch could not judge.
const TWO_ACTIONS: WatchRecords = {
  actions: [
    { number: 1, input: 'click', path: '#save', role: 'button', controlLeftPage: false, outcome: { kind: 'finding', change: FINDING_CHANGE } },
    { number: 2, input: 'Enter', path: '#next', role: 'button', controlLeftPage: false, outcome: { kind: 'gap', reason: 'stale baseline', detail: null } },
  ],
  overflow: 0,
  unobservedChanges: 0,
};

// A watch session that records when it was stopped, with fixed records.
function fakeSession(page: PwPage, records: WatchRecords, order: string[] = []): ActionWatchSession & { stops: number } {
  const session = {
    page,
    stops: 0,
    settled: async () => true,
    stop: async () => {
      session.stops += 1;
      order.push('stop');
      return records;
    },
  };
  return session;
}

describe('checkPage with a watch of the test\'s own actions', () => {
  it('throws for a watch started on a different page, before it reads the project or touches the page', async () => {
    adopted.page = scriptedPage([{ path: '#save', name: 'Save', role: 'button' }]);
    const session = fakeSession(pwPage(), TWO_ACTIONS);

    await expect(checkPage(pwPage(), { projectRoot: await project(), watch: actionWatchFor(session) })).rejects.toThrow(/different page/);
    expect(session.stops).toBe(0);
    expect(adopted.adoptions).toBe(0);
  });

  it('throws for a watch that watchActions did not return', async () => {
    adopted.page = scriptedPage([{ path: '#save', name: 'Save', role: 'button' }]);
    const page = pwPage();
    const forged = { settled: async () => true, stop: async () => undefined };

    await expect(checkPage(page, { projectRoot: await project(), watch: forged })).rejects.toThrow(/watchActions/);
    expect(adopted.adoptions).toBe(0);
  });

  it('refuses a watch already passed to an earlier checkPage call, before it reads the project or touches the page', async () => {
    adopted.page = scriptedPage([{ path: '#save', name: 'Save', role: 'button' }]);
    const page = pwPage();
    const root = await project();
    const watch = actionWatchFor(fakeSession(page, TWO_ACTIONS));

    const first = await checkPage(page, { screenId: 'clusters', projectRoot: root, tabCap: 10, watch });
    expect(first.advisory).toHaveLength(2);
    const adoptions = adopted.adoptions;

    // Reporting the same records again would count each action twice.
    await expect(checkPage(page, { screenId: 'clusters', projectRoot: root, tabCap: 10, watch })).rejects.toThrow(
      /already passed to an earlier checkPage call/,
    );
    expect(adopted.adoptions).toBe(adoptions);
  });

  it('reports the records once on a retry when the earlier call with the watch returned no result, and refuses a report after that', async () => {
    // No scripted page: the first call stops the watch, then fails when it adopts the page.
    adopted.page = null;
    const page = pwPage();
    const root = await project();
    const session = fakeSession(page, TWO_ACTIONS);
    const watch = actionWatchFor(session);

    await expect(checkPage(page, { screenId: 'clusters', projectRoot: root, tabCap: 10, watch })).rejects.toThrow(/did not script a page/);
    expect(session.stops).toBe(1);

    // The failed call reported nothing, so the retry reports the records.
    adopted.page = scriptedPage([{ path: '#save', name: 'Save', role: 'button' }]);
    const retried = await checkPage(page, { screenId: 'clusters', projectRoot: root, tabCap: 10, watch });
    expect(retried.observed).toEqual({ actions: 2, judged: 1, gaps: 1 });
    expect(retried.advisory?.map((draft) => draft.elementPath)).toEqual(['#save', '#next']);
    const adoptions = adopted.adoptions;

    // That call returned a result, so a third report would count each action twice.
    await expect(checkPage(page, { screenId: 'clusters', projectRoot: root, tabCap: 10, watch })).rejects.toThrow(
      /already passed to an earlier checkPage call that returned a result/,
    );
    expect(adopted.adoptions).toBe(adoptions);
  });

  it('refuses a watch that another checkPage call is still using', async () => {
    adopted.page = scriptedPage([{ path: '#save', name: 'Save', role: 'button' }]);
    const page = pwPage();
    const root = await project();
    let release: (records: WatchRecords) => void = () => undefined;
    const session = {
      page,
      settled: async () => true,
      stop: () =>
        new Promise<WatchRecords>((resolve) => {
          release = resolve;
        }),
    };
    const watch = actionWatchFor(session);

    const first = checkPage(page, { screenId: 'clusters', projectRoot: root, tabCap: 10, watch });
    await expect(checkPage(page, { screenId: 'clusters', projectRoot: root, tabCap: 10, watch })).rejects.toThrow(/in use by another checkPage call/);
    release(TWO_ACTIONS);
    expect((await first).observed).toEqual({ actions: 2, judged: 1, gaps: 1 });
  });

  it('stops the watch before it adopts the page and before any provider presses a key', async () => {
    const order: string[] = [];
    adopted.page = scriptedPage([{ path: '#save', name: 'Save', role: 'button' }], {
      tab: async () => {
        order.push('tab');
      },
    });
    const page = pwPage();
    const session = fakeSession(page, TWO_ACTIONS, order);

    await checkPage(page, { projectRoot: await project(), tabCap: 3, watch: actionWatchFor(session) });

    expect(order[0]).toBe('stop');
    expect(order.filter((entry) => entry === 'stop')).toHaveLength(1);
    expect(order).toContain('tab');
  });

  it('adds one preview draft per action it could not call quiet, as advisory, and reports what it observed', async () => {
    adopted.page = scriptedPage([{ path: '#save', name: 'Save', role: 'button' }]);
    const page = pwPage();

    const result = await checkPage(page, { screenId: 'clusters', projectRoot: await project(), tabCap: 10, watch: actionWatchFor(fakeSession(page, TWO_ACTIONS)) });

    // Preview drafts never decide: the page reads as its deterministic checks found it.
    expect(result.verdict).toBe('verified');
    expect(result.failures).toEqual([]);
    expect(result.needsReview).toEqual([]);
    expect(result.advisory?.map((draft) => [draft.rule, draft.confidence, draft.elementPath, draft.screenId])).toEqual([
      ['voicing/silent-change', 'fail', '#save', 'clusters'],
      ['voicing/silent-change', 'unverified', '#next', 'clusters'],
    ]);
    expect(result.observed).toEqual({ actions: 2, judged: 1, gaps: 1 });
    // checkPage's scrub puts the summary on one line, as it does the advisory line today.
    expect(result.summary).toBe(
      [
        'No new accessibility barriers found by automated checks. 1 screen as loaded, 1024 × 768, axe-core 4.13.0. Automated checks: 0 blocking, 0 needs review, 0 gap(s)',
        'advisory: 1 preview finding(s) and 1 preview check(s) usabl could not judge, shown for review and never counted in the verdict',
        'Check by hand Tab to every control. Look for visible focus. Try Enter and Space on buttons. Zoom to 400%. Check text reflow and reach. Test target size and spacing. usabl checked the screens as they loaded. It did not check what appears only after a click or key press, except what a flow, a voice requirement, or its own keyboard, menu, and dialog checks test. Open the rest and check it. Check headings, link purpose and alt text. Match names to visible labels. https://usabl-dev.github.io/usabl/manual-checks.html',
        'watched actions: 2 action(s) observed, 1 judged, 1 not judged; preview, never counted in the verdict',
      ].join(' '),
    );
  });

  it('reads 0 actions observed, never clean, when the test performed none', async () => {
    adopted.page = scriptedPage([{ path: '#save', name: 'Save', role: 'button' }]);
    const page = pwPage();

    const result = await checkPage(page, {
      projectRoot: await project(),
      tabCap: 10,
      watch: actionWatchFor(fakeSession(page, { actions: [], overflow: 0, unobservedChanges: 0 })),
    });

    expect(result.observed).toEqual({ actions: 0, judged: 0, gaps: 0 });
    expect(result.advisory).toBeUndefined();
    expect(result.summary).toContain('0 actions observed');
  });

  it('drops the watch drafts with every other draft on a page that is not its screen, and still reports what it observed', async () => {
    adopted.page = scriptedPage([{ path: '#save', name: 'Save', role: 'button' }], {
      currentUrl: async () => 'http://127.0.0.1:5173/login',
    });
    const page = pwPage('http://127.0.0.1:5173/login');

    const result = await checkPage(page, { screenId: 'clusters', projectRoot: await project(), tabCap: 10, watch: actionWatchFor(fakeSession(page, TWO_ACTIONS)) });

    expect(result.verdict).toBe('not_covered');
    expect(result.drafts).toEqual([]);
    expect(result.advisory).toBeUndefined();
    expect(result.gaps.map((gap) => gap.ref)).toEqual(['landing:clusters']);
    expect(result.observed).toEqual({ actions: 2, judged: 1, gaps: 1 });
    expect(result.summary).toContain('dropped');
  });
});
