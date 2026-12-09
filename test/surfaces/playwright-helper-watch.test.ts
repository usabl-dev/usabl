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
  return { url: () => url } as unknown as PwPage;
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

    expect(asText(result, root)).toMatchInlineSnapshot(`"{"verdict":"verified","failures":[],"needsReview":[],"gaps":[],"drafts":[],"summary":"verified: 0 blocking, 0 needs review, 0 gap(s)","notes":[],"project":{"root":"<root>","configFound":true}}"`);
  });

  it('on a page with a control that has no name and a stop with no role', async () => {
    adopted.page = scriptedPage([
      { path: '#icon', name: '', role: 'button' },
      { path: '#card', name: '', role: 'generic' },
    ]);
    const root = await project();

    const result = await checkPage(pwPage(), { projectRoot: root, tabCap: 10 });

    expect(asText(result, root)).toMatchInlineSnapshot(`"{"verdict":"regression","failures":[{"rule":"keyboard-walk-unnamed-interactive","layer":"walk","severity":"serious","evidenceClass":"deterministic","screenId":"page","elementPath":"#icon","elementName":null,"role":"button","whatUserExperiences":"An interactive element has no accessible name; screen-reader users hear only the role.","why":"A button reached via Tab has no accessible name in the AX tree.","fix":"Add aria-label or visible text to the element.","evidence":{"role":{"value":"button","source":"ax-tree","fromTree":true}},"confidence":"fail"}],"needsReview":[],"gaps":[],"drafts":[{"rule":"keyboard-walk-unnamed-interactive","layer":"walk","severity":"serious","evidenceClass":"deterministic","screenId":"page","elementPath":"#icon","elementName":null,"role":"button","whatUserExperiences":"An interactive element has no accessible name; screen-reader users hear only the role.","why":"A button reached via Tab has no accessible name in the AX tree.","fix":"Add aria-label or visible text to the element.","evidence":{"role":{"value":"button","source":"ax-tree","fromTree":true}},"confidence":"fail"},{"rule":"voicing/stop-no-role","layer":"voicing","severity":"serious","evidenceClass":"preview","screenId":"page","elementPath":"#card","elementName":null,"role":"generic","whatUserExperiences":"Whether a screen reader user hears a role at Tab stop 2 is unknown.","why":"usabl could not judge the stop: the read that tells a scroll container from other content failed.","fix":"Check this stop by hand with a screen reader.","evidence":{"role":{"value":"generic","source":"ax-tree","fromTree":true},"extra":{"stop":2,"reason":"scroll read failed"}},"confidence":"unverified"}],"summary":"regression: 1 blocking, 0 needs review, 0 gap(s) advisory: 0 preview finding(s) and 1 preview check(s) usabl could not judge, shown for review and never counted in the verdict","advisory":[{"rule":"voicing/stop-no-role","layer":"voicing","severity":"serious","evidenceClass":"preview","screenId":"page","elementPath":"#card","elementName":null,"role":"generic","whatUserExperiences":"Whether a screen reader user hears a role at Tab stop 2 is unknown.","why":"usabl could not judge the stop: the read that tells a scroll container from other content failed.","fix":"Check this stop by hand with a screen reader.","evidence":{"role":{"value":"generic","source":"ax-tree","fromTree":true},"extra":{"stop":2,"reason":"scroll read failed"}},"confidence":"unverified"}],"notes":[],"project":{"root":"<root>","configFound":true}}"`);
  });

  it('on a labeled page that is not at its screen', async () => {
    adopted.page = scriptedPage([{ path: '#save', name: 'Save', role: 'button' }], {
      currentUrl: async () => 'http://127.0.0.1:5173/login',
    });
    const root = await project();

    const result = await checkPage(pwPage('http://127.0.0.1:5173/login'), { screenId: 'clusters', projectRoot: root, tabCap: 10 });

    expect(asText(result, root)).toMatchInlineSnapshot(`"{"verdict":"not_covered","failures":[],"needsReview":[],"gaps":[{"ref":"landing:clusters","state":"not-covered","reason":"checkPage was told this page is screen clusters, at http://127.0.0.1:5173/clusters, and the page is at http://127.0.0.1:5173/login. Only the path and the fragment are compared, so a test on another host or port still matches. The page is not that screen, so usabl did not check it and reports no findings for it. If the session expired, sign in again before the check. If the screen moved, correct its url in usabl.config.json or pass expectedUrl. Addresses are shown without their sign-in credentials, query string, or fragment, because any of them can carry a token, so two addresses that differ only in the fragment look the same here."}],"drafts":[],"summary":"not_covered: 0 blocking, 0 needs review, 1 gap(s)","notes":[],"project":{"root":"<root>","configFound":true}}"`);
  });
});
