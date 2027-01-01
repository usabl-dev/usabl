/**
 * The inspector used with a keyboard and read through the accessibility tree, in real Chromium.
 *
 * These tests ask what a person who does not use a mouse meets: where focus is after each step,
 * whether the focused control can be seen, what each control is called, and what is announced.
 * They read Chromium's accessibility tree. They do not run a screen reader.
 */
import AxeBuilder from '@axe-core/playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContextOptions, type Locator, type Page } from 'playwright';
import type { Finding, Result } from '../../src/contracts/index.js';
import { overlayClientSource, PENDING_BADGE_LABEL } from '../../src/surfaces/overlay-client.js';
import { projectOverlay } from '../../src/surfaces/overlay-host.js';
import { finding as baseFinding, resultWith } from './advisory-fixture.js';

const OVERLAY = '[data-usabl-inspector]';
const HIGHLIGHT = '[data-usabl-highlight]';
const LONG_WAIT = { timeout: 15_000 };
const SCREENS = ['orders', 'people', 'settings'];

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

afterEach(async () => {
  for (const context of browser.contexts()) await context.close();
});

afterAll(async () => {
  await browser?.close();
});

/** A finding of the axe contrast check, which records markup and a ratio, and no role or name. */
const contrast = (id: string, text: string, over: Partial<Finding> = {}): Finding =>
  baseFinding({
    rule: 'color-contrast',
    screenId: 'orders',
    elementPath: `#${id}`,
    elementName: null,
    role: null,
    whatUserExperiences:
      'Ensure the contrast between foreground and background colors meets WCAG 2 AA minimum contrast ratio thresholds',
    why: 'Text with low contrast is hard to read.',
    fix: 'Raise the contrast.',
    evidence: { extra: { html: `<a id="${id}" href="/${id}">${text}</a>`, axeData: { contrastRatio: 2.05 } } },
    elementKey: `orders|color-contrast|${id}`,
    identityBasis: 'structural',
    ...over,
  });

const onScreen = (screenId: string, index = 0): Finding =>
  contrast(`${screenId}-${index}`, `${screenId} ${index}`, { screenId, elementKey: `${screenId}|color-contrast|${index}` });

const orders = [contrast('dashboard', 'Dashboard'), contrast('reports', 'Reports')];

/** A run over three screens. Orders holds the given findings, people two, and settings one. */
const threeScreens = (here: Finding[] = orders, over: Partial<Result> = {}): Result =>
  resultWith([...here, onScreen('people', 0), onScreen('people', 1), onScreen('settings')], {
    verdict: 'regression',
    exitCode: 1,
    coverage: {
      changedFiles: ['src/app.tsx'],
      affected: SCREENS.map((screenId) => ({
        screenId,
        url: `http://127.0.0.1:5173/${screenId}`,
        provenance: 'route-graph',
      })),
      unresolvedFiles: [],
      gaps: [],
      nothingToCheck: false,
    },
    ...over,
  });

/** An app that answers a click on a same-origin link in place, as a single-page app does. */
const IN_PAGE_ROUTER = `<script>
  document.addEventListener('click', (event) => {
    const link = event.composedPath().find((node) => node.tagName === 'A' && node.getAttribute('href'));
    if (!link) return;
    event.preventDefault();
    history.pushState({}, '', new URL(link.href).pathname);
  });
</script>`;

interface AppOptions extends BrowserContextOptions {
  path?: string;
  /** One result per read. The last one is used again. */
  results?: Result[];
  head?: string;
  body?: string;
  htmlAttributes?: string;
  /** Holds the nth result until its promise settles. */
  hold?: Array<Promise<void> | undefined>;
}

/** Opens the app with the inspector in it, waits for the first result, and opens the panel. */
async function openApp(options: AppOptions = {}): Promise<{ page: Page; host: Locator }> {
  const { path = '/orders', results = [threeScreens()], head = '', body = '', htmlAttributes = '', hold = [], ...context } = options;
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, ...context })).newPage();
  let reads = 0;
  await page.route('http://usabl.test/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/__usabl/result') {
      const read = reads;
      reads += 1;
      await hold[read];
      const result = results[Math.min(read, results.length - 1)] as Result;
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(projectOverlay(result)) });
      return;
    }
    await route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html ${htmlAttributes || 'lang="en"'}><head><title>Parts</title>${head}</head><body>
        <h1>Parts</h1>
        <nav><a id="dashboard" href="/orders">Dashboard</a> <a id="reports" href="/reports">Reports</a></nav>
        <main><button id="save" type="button">Save</button> <input id="search" aria-label="Search"><p id="plain">Plain</p></main>
        ${body}
        <script type="module">
          import.meta.hot = { on(event, callback) { if (event === 'usabl:refresh') window.__pushRefresh = callback; } };
          ${overlayClientSource}
        </script></body></html>`,
    });
  });
  await page.goto('http://usabl.test' + path);
  const host = page.locator(OVERLAY);
  await host.waitFor(LONG_WAIT);
  if (!hold[0]) await firstResult(page);
  await host.getByRole('button', { name: /Open inspector/ }).press('Enter');
  return { page, host };
}

async function firstResult(page: Page): Promise<void> {
  await expect
    .poll(() => page.locator(OVERLAY).locator('.badge').getAttribute('aria-label'), LONG_WAIT)
    .not.toBe(PENDING_BADGE_LABEL);
}

/** A save, as the dev server reports it. */
async function startSave(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { __pushRefresh: () => void }).__pushRefresh());
}

async function save(page: Page): Promise<void> {
  const banner = page.locator(OVERLAY).locator('.banner');
  await startSave(page);
  await expect.poll(() => banner.getAttribute('data-state'), LONG_WAIT).not.toBe('scanning');
}

/** What has keyboard focus: an app element by id, or a part of the panel by its text or name. */
async function focused(page: Page): Promise<string> {
  return page.evaluate((selector) => {
    const active = document.activeElement;
    if (!active || active === document.body) return 'body';
    const host = document.querySelector(selector);
    if (active !== host) return '#' + active.id;
    const inner = host.shadowRoot?.activeElement;
    if (!inner) return 'panel: nothing';
    if (inner.matches('.panel, .badge')) return inner.className;
    return `${inner.tagName.toLowerCase()}: ${inner.getAttribute('aria-label') ?? inner.textContent ?? ''}`;
  }, OVERLAY);
}

/** Starts a record of every message a live region of the inspector gets. */
async function listen(page: Page): Promise<() => Promise<string[]>> {
  await page.locator(OVERLAY).evaluate((host) => {
    const heard: string[] = [];
    (window as unknown as { __heard: string[] }).__heard = heard;
    for (const region of Array.from(host.shadowRoot?.querySelectorAll('[role="status"]') ?? [])) {
      new MutationObserver(() => {
        if (region.textContent) heard.push(region.textContent);
      }).observe(region, { childList: true, characterData: true, subtree: true });
    }
  });
  return () => page.evaluate(() => (window as unknown as { __heard: string[] }).__heard);
}

/**
 * How many pixels of the focused control and its outline are cut off on each side, by the window or
 * by a box that scrolls or hides what does not fit. An empty string means all of it shows.
 */
async function hiddenPart(host: Locator): Promise<string> {
  return host.evaluate((element) => {
    const active = element.shadowRoot?.activeElement;
    if (!active) return 'no focus in the panel';
    const style = getComputedStyle(active);
    if (style.outlineStyle === 'none') return 'no outline';
    const reach = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    const own = active.getBoundingClientRect();
    const cut = { left: 0, right: 0, top: 0, bottom: 0 };
    const within = (left: number, top: number, right: number, bottom: number): void => {
      cut.left = Math.max(cut.left, left - (own.left - reach));
      cut.top = Math.max(cut.top, top - (own.top - reach));
      cut.right = Math.max(cut.right, own.right + reach - right);
      cut.bottom = Math.max(cut.bottom, own.bottom + reach - bottom);
    };
    within(0, 0, window.innerWidth, window.innerHeight);
    for (let box = active.parentElement; box; box = box.parentElement) {
      if (getComputedStyle(box).overflowY === 'visible') continue;
      const edge = box.getBoundingClientRect();
      const left = edge.left + box.clientLeft;
      const top = edge.top + box.clientTop;
      within(left, top, left + box.clientWidth, top + box.clientHeight);
    }
    return Object.entries(cut)
      .filter(([, pixels]) => pixels > 0.5)
      .map(([side, pixels]) => `${side} ${Math.round(pixels)}`)
      .join(', ');
  });
}

const row = (host: Locator, index: number): Locator => host.locator('.finding-button').nth(index);
const goTo = (host: Locator, screenId: string): Locator => host.locator(`.elsewhere-link[href="/${screenId}"]`);

describe('following a link to another screen', { timeout: 60_000 }, () => {
  const verified = threeScreens([], {
    verdict: 'verified',
    exitCode: 0,
    accessibilityVerdict: 'verified',
    accessibilityExitCode: 0,
    findings: [contrast('dashboard', 'Dashboard', { status: 'carried' })],
  });

  it.each([
    ['/people', 'orders', verified, threeScreens(), '1 finding on this screen is recorded already and does not block this run. It is listed under Recorded, not blocking.'],
    ['/orders', 'people', threeScreens(), verified, 'usabl found 2 accessibility barriers on this screen. Fix them first.'],
  ] as const)('clears the arrival message after a save on the link from %s to %s', async (path, screen, before, after, message) => {
    const { page, host } = await openApp({ path, body: IN_PAGE_ROUTER, results: [before, after] });
    await goTo(host, screen).press('Enter');
    const strip = host.locator('.locate-status');
    expect(await strip.textContent()).toBe(`Now on ${screen}. ${message}`);
    await save(page);
    expect(await host.locator('.banner').getAttribute('data-state')).toBe(after.verdict);
    expect(await strip.textContent()).toBe('');
  });

  it('keeps the destination through a save while a new page is loading', async () => {
    const { page, host } = await openApp({
      body: `<script>
        document.addEventListener('click', (event) => {
          if (event.composedPath().some((node) => node.tagName === 'A')) {
            setTimeout(() => window.__pushRefresh(), 0);
          }
        });
      </script>`,
    });
    // The save redraws the panel before it requests the result. Hold the page until then.
    const refresh = page.waitForRequest('**/__usabl/result');
    await page.route('**/people', async (route) => {
      await refresh;
      await route.fallback();
    });
    await goTo(host, 'people').press('Enter');
    await page.waitForURL('**/people');
    await firstResult(page);
    expect(await focused(page)).toBe('h3: Findings on this screen');
    expect(await host.locator('.locate-status').textContent()).toContain('Now on people.');
  });

  it('focuses the new results after a redirect adds a trailing slash', async () => {
    const { page, host } = await openApp();
    await page.route('**/people', (route) => route.fulfill({
      contentType: 'text/html',
      body: '<script>location.replace("/people/")</script>',
    }));
    await goTo(host, 'people').press('Enter');
    await page.waitForURL('**/people/');
    await firstResult(page);
    expect(await focused(page)).toBe('h3: Findings on this screen');
    expect(await host.locator('.locate-status').textContent()).toContain('Now on people.');
  });

  async function focusAfterThreeSaves(page: Page): Promise<string[]> {
    const stops = [];
    for (let count = 0; count < 3; count += 1) {
      await save(page);
      stops.push(await focused(page));
    }
    return stops;
  }

  it('announces arrival once for a link followed during a scan and keeps focus through three saves', async () => {
    let finish = (): void => {};
    const scan = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { page, host } = await openApp({ body: IN_PAGE_ROUTER, hold: [undefined, scan] });
    const heard = await listen(page);
    await startSave(page);
    expect(await host.locator('.banner').getAttribute('data-state')).toBe('scanning');
    await goTo(host, 'people').press('Enter');
    expect(page.url()).toBe('http://usabl.test/people');
    finish();
    await expect.poll(() => focused(page), LONG_WAIT).toBe('h3: Findings on this screen');
    await goTo(host, 'settings').focus();
    expect.soft(await focusAfterThreeSaves(page)).toEqual(Array(3).fill('a: Go to this screen: settings'));
    expect(await heard()).toEqual([
      'Now on people. usabl found 2 accessibility barriers on this screen. Fix them first.',
    ]);
  });

  for (const saves of [0, 3]) {
    it(`ignores a cancelled link through ${saves} saves and a reload`, async () => {
      const { page, host } = await openApp({
        body: `<script>document.addEventListener('click', (event) => event.preventDefault());</script>`,
      });
      const heard = await listen(page);
      await goTo(host, 'people').press('Enter');
      expect(page.url()).toBe('http://usabl.test/orders');
      if (saves) {
        expect.soft(await focusAfterThreeSaves(page)).toEqual(Array(3).fill('a: Go to this screen: people'));
      }
      expect.soft(await heard()).toEqual([]);
      await page.reload();
      await firstResult(page);
      expect(await focused(page)).toBe('body');
    });
  }

  it('keeps focus on the results when the app changes screen in place, and says so once', async () => {
    const { page, host } = await openApp({ body: IN_PAGE_ROUTER });
    const heard = await listen(page);
    await goTo(host, 'people').focus();
    await page.keyboard.press('Enter');

    await expect.poll(() => page.url()).toBe('http://usabl.test/people');
    expect(await focused(page)).toBe('h3: Findings on this screen');
    expect(await heard()).toEqual([
      'Now on people. usabl found 2 accessibility barriers on this screen. Fix them first.',
    ]);
  });

  it('puts focus on the results when the link loads a new page, and says so when the result arrives', async () => {
    let arrive = (): void => {};
    const result = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const { page, host } = await openApp({ hold: [undefined, result] });
    await goTo(host, 'people').focus();
    await page.keyboard.press('Enter');

    // The new page has no result yet, and focus is already where the result will be.
    await page.waitForURL('**/people');
    await expect.poll(() => focused(page), LONG_WAIT).toBe('h3: Loading result');
    const heard = await listen(page);
    arrive();
    await expect.poll(() => focused(page), LONG_WAIT).toBe('h3: Findings on this screen');
    expect(await heard()).toEqual([
      'Now on people. usabl found 2 accessibility barriers on this screen. Fix them first.',
    ]);
  });

  it('ignores a cancelled link when a later navigation goes to its destination', async () => {
    const { page, host } = await openApp({
      body: `<script>document.addEventListener('click', (event) => event.preventDefault());</script>`,
    });
    await goTo(host, 'people').press('Enter');
    expect(page.url()).toBe('http://usabl.test/orders');
    await page.goto('http://usabl.test/people');
    await firstResult(page);
    expect(await focused(page)).toBe('body');
  });

  it('leaves focus alone on a page load that no link in the panel started', async () => {
    const { page, host } = await openApp();
    await goTo(host, 'people').focus();
    await page.goto('http://usabl.test/people');
    await firstResult(page);
    expect(await host.locator('.panel').isVisible()).toBe(true);
    expect(await focused(page)).toBe('body');
  });

  it('gives each link the name of its screen, after the words that show', async () => {
    const { host } = await openApp();
    await expect(host.getByRole('link').evaluateAll((links) => links.map((link) => link.textContent))).resolves.toEqual([
      'Go to this screen',
      'Go to this screen',
      'How to check by hand',
    ]);
    expect(await host.getByRole('link', { name: 'Go to this screen: people', exact: true }).count()).toBe(1);
    expect(await host.getByRole('link', { name: 'Go to this screen: settings', exact: true }).count()).toBe(1);
  });
});

describe('the focused control shows whole', { timeout: 90_000 }, () => {
  it('paints the bottom of the focus ring over the open detail', async () => {
    const { page, host } = await openApp();
    const title = row(host, 0);
    await title.press('Enter');
    // The detail can cover the outline even when the list leaves room for it.
    const { x, y, color } = await title.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const middle = box.bottom + parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth) / 2;
      return { x: Math.floor(box.left + box.width / 2), y: Math.floor(middle), color: style.outlineColor };
    });
    const pixel = await page.screenshot({ clip: { x, y, width: 1, height: 1 } });
    const painted = await page.evaluate(async (png) => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + png;
      await image.decode();
      const context = document.createElement('canvas').getContext('2d')!;
      context.drawImage(image, 0, 0);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return `rgb(${r}, ${g}, ${b})`;
    }, pixel.toString('base64'));
    expect(painted).toBe(color);
  });

  const many = [...orders, ...Array.from({ length: 10 }, (_, index) => contrast(`extra-${index}`, `Extra link ${index}`))];
  const dark = '<meta name="color-scheme" content="dark"><style>body { background: #111; color: #eee; }</style>';

  for (const [zoom, viewport] of [
    ['100', { width: 1280, height: 900 }],
    ['200', { width: 640, height: 450 }],
  ] as const) {
    for (const colorScheme of ['light', 'dark'] as const) {
      it(`at ${zoom} percent zoom in ${colorScheme}, on each Tab stop in both directions and on each opened row`, async () => {
        const { page, host } = await openApp({
          viewport,
          colorScheme,
          reducedMotion: 'reduce',
          head: colorScheme === 'dark' ? dark : '',
          results: [threeScreens(many)],
        });
        const cut: string[] = [];
        const look = async (step: string): Promise<void> => {
          const hidden = await hiddenPart(host);
          if (hidden) cut.push(`${step}, ${await focused(page)}: ${hidden}`);
        };
        const stops = await host.locator('.panel button, .panel a').count();
        for (let stop = 0; stop < stops; stop += 1) {
          await page.keyboard.press('Tab');
          await look('Tab');
        }
        for (let stop = 1; stop < stops; stop += 1) {
          await page.keyboard.press('Shift+Tab');
          await look('Shift+Tab');
        }
        // Opening a row closes the open row above it, which moves everything after it up.
        for (let index = 0; index < many.length; index += 1) {
          await row(host, index).focus();
          await page.keyboard.press('Enter');
          await look('Enter');
        }
        expect(cut).toEqual([]);
      });
    }
  }
});

describe('a route change in the app while the panel is open', { timeout: 60_000 }, () => {
  const go = (page: Page, path: string): Promise<void> => page.evaluate((to) => history.pushState({}, '', to), path);

  it('moves focus from a finding that is not on the new screen to the new results, and says why once', async () => {
    const { page, host } = await openApp();
    const heard = await listen(page);
    await row(host, 1).focus();
    await go(page, '/people');

    expect(await focused(page)).toBe('h3: Findings on this screen');
    expect(await heard()).toEqual([
      'Now on people. The finding you were on is not listed here. '
        + 'usabl found 2 accessibility barriers on this screen. Fix them first.',
    ]);
  });

  it('keeps focus on a finding and on a control that the new screen has too', async () => {
    const shared = (screenId: string): Finding =>
      contrast('dashboard', 'Dashboard', { rule: 'shared', whatUserExperiences: 'Shared barrier.', screenId, elementKey: null });
    const { page, host } = await openApp({ results: [threeScreens([shared('orders'), shared('people'), orders[1]!])] });
    await host.locator('.finding-button', { hasText: 'Shared barrier' }).focus();
    const before = await focused(page);
    expect(before).toContain('Shared barrier');
    await go(page, '/people');
    expect(await focused(page)).toBe(before);

    await host.getByRole('button', { name: 'Wide panel' }).focus();
    await go(page, '/orders');
    expect(await focused(page)).toBe('button: Wide panel');
    await goTo(host, 'settings').focus();
    await go(page, '/people');
    expect(await focused(page)).toBe('a: Go to this screen: settings');
  });

  it('changes nothing in the panel when the page stays on the same screen', async () => {
    const { page, host } = await openApp();
    await row(host, 0).click();
    await host.getByRole('button', { name: 'Move focus to it' }).focus();
    const heard = await listen(page);
    await page.evaluate(() => history.replaceState({ scroll: 10 }, ''));
    await go(page, '/orders?sort=name');

    expect(await focused(page)).toBe('button: Move focus to it');
    expect(await row(host, 0).getAttribute('aria-expanded')).toBe('true');
    expect(await page.locator(HIGHLIGHT).count()).toBe(1);
    expect(await heard()).toEqual([]);
  });

  it('updates the arrival strip when moving between two unscanned pages', async () => {
    const { page, host } = await openApp();
    await row(host, 0).focus();
    await go(page, '/help');
    expect(await host.locator('.locate-status').textContent()).toContain('Now on /help');
    await go(page, '/about');
    expect(await host.locator('.screen-path').textContent()).toBe('/about');
    expect(await host.locator('.locate-status').textContent()).not.toContain('Now on /help');
    await page.locator('#search').focus();
    await go(page, '/help');
    expect(await host.locator('.screen-path').textContent()).toBe('/help');
    expect(await host.locator('.locate-status').textContent()).toBe('');
  });

  it('clears the arrival strip after a full page load when a later save changes the verdict', async () => {
    const clean = threeScreens([], { verdict: 'verified', exitCode: 0 });
    const regressed = threeScreens([
      contrast('people-0', 'People link', { screenId: 'people', elementPath: '#people-0' }),
    ]);
    const { page, host } = await openApp({ results: [clean, clean, regressed] });
    await goTo(host, 'people').click();
    await page.waitForURL((url) => url.pathname === '/people');
    await firstResult(page);
    await expect.poll(() => host.locator('.locate-status').textContent(), LONG_WAIT).toContain('Now on people');
    await save(page);
    await expect.poll(() => host.locator('.banner').textContent(), LONG_WAIT).toContain('Regression');
    expect(await host.locator('.locate-status').textContent()).toBe('');
  });

  it('leaves focus alone when a full-page link redirects to a different destination', async () => {
    const { page, host } = await openApp({ results: [threeScreens([])] });
    await page.route('**/people', (route) => route.fulfill({
      contentType: 'text/html',
      body: '<script>location.replace("/login")</script>',
    }));
    await goTo(host, 'people').press('Enter');
    await page.waitForURL('**/login');
    await firstResult(page);
    await expect.poll(() => host.locator('.screen-path').textContent(), LONG_WAIT).toBe('/login');
    expect(await host.locator('.locate-status').textContent()).toBe('');
    expect(await focused(page)).toBe('body');
  });

  it('never takes focus from the app or opens a closed panel', async () => {
    const { page, host } = await openApp();
    await page.locator('#search').focus();
    await go(page, '/people');
    expect(await focused(page)).toBe('#search');

    await host.locator('.panel').focus();
    await page.keyboard.press('Escape');
    expect(await focused(page)).toBe('badge');
    await go(page, '/orders');
    expect(await focused(page)).toBe('badge');
    expect(await host.locator('.panel').isVisible()).toBe(false);
  });

  it('stops when the page changes its route each time something takes focus', async () => {
    const { page, host } = await openApp({
      body: `<script>
        window.changes = 0;
        document.addEventListener('focusin', () => {
          window.changes += 1;
          if (window.changes < 200) history.replaceState({}, '', window.changes % 2 ? '/settings' : '/orders');
        });
      </script>`,
    });
    await row(host, 0).focus();
    await go(page, '/people');
    expect(await page.evaluate(() => (window as unknown as { changes: number }).changes)).toBeLessThan(10);
    expect(await focused(page)).toMatch(/^(h3|button|a): /);
  });

  it('keeps the way back from the flagged element through a save and a change of query', async () => {
    const { page, host } = await openApp();
    await row(host, 0).click();
    await host.getByRole('button', { name: 'Move focus to it' }).click();
    expect(await focused(page)).toBe('#dashboard');
    await save(page);
    await go(page, '/orders?sort=name');
    expect(await focused(page)).toBe('#dashboard');

    await page.keyboard.press('Escape');
    expect(await focused(page)).toBe('button: Move focus to it');
    expect(await host.locator('.locate-status').textContent()).toBe('Keyboard focus returned to the usabl panel.');
  });

  it('gives Escape back to the page once the finding is gone, and leaves focus on the element', async () => {
    const plain = contrast('plain', 'Plain', { evidence: {} });
    const { page, host } = await openApp({ results: [threeScreens([plain]), threeScreens([])] });
    await row(host, 0).click();
    await host.getByRole('button', { name: 'Move focus to it' }).click();
    expect(await focused(page)).toBe('#plain');
    await save(page);
    // The paragraph takes focus only through the tabindex usabl lent it.
    expect(await focused(page)).toBe('#plain');
    await page.keyboard.press('Escape');
    expect(await focused(page)).toBe('#plain');
    expect(await host.locator('.locate-status').textContent()).toBe('');
    await page.locator('#search').focus();
    expect(await page.locator('#plain').getAttribute('tabindex')).toBeNull();
  });
});

/** A finding for a button with no name, as axe records it. The selector is long, as real ones are. */
const unnamedButton = (line: number, over: Partial<Finding> = {}): Finding =>
  baseFinding({
    rule: 'button-name',
    severity: 'critical',
    screenId: 'orders',
    elementPath: `tr:nth-child(${line}) > td[data-source-line="20"] > button`,
    elementName: null,
    role: null,
    whatUserExperiences: 'Ensure buttons have discernible text',
    evidence: { extra: { html: '<button type="button" class="icon"></button>' } },
    elementKey: `orders|button-name|${line}`,
    ...over,
  });

const silentChange = baseFinding({
  rule: 'voicing/silent-change',
  layer: 'voicing',
  evidenceClass: 'preview',
  screenId: 'orders',
  elementPath: '#save',
  elementName: null,
  role: 'button',
  whatUserExperiences:
    "The page changed outside the control's own state after step 0. No live region message was seen and focus did not "
    + 'move to a new place, so a screen reader user may not know that anything changed. The check does not run a screen '
    + 'reader, so it cannot say what one announced. Step 0 was: click on button "Save".',
  evidence: {},
  elementKey: 'orders|silent-change|save',
});

describe('what the findings are called', { timeout: 60_000 }, () => {
  const names = (host: Locator): Promise<string[]> =>
    host.getByRole('heading', { level: 5 }).getByRole('button').evaluateAll((buttons) =>
      buttons.map((button) => (button as HTMLElement).innerText.replace(/\s+/g, ' ').trim()),
    );

  it('starts each name with the element and the problem, and keeps it short', async () => {
    const { host } = await openApp({ results: [threeScreens([...orders, unnamedButton(1), silentChange])] });
    expect(await names(host)).toEqual([
      'Button: no accessible name CRITICAL',
      'Dashboard link: contrast 2.05 to 1 SERIOUS',
      'Reports link: contrast 2.05 to 1 SERIOUS',
      'Button: page changed with no message seen SERIOUS',
    ]);
    const first = host.getByRole('button', { name: 'Dashboard link: contrast 2.05 to 1 Serious', exact: true });
    expect(await first.count()).toBe(1);

    // The long text is one step away, inside the finding.
    await row(host, 3).click();
    const detail = host.locator('.finding-detail:not([hidden])');
    expect(await detail.getByRole('heading', { name: 'What a user experiences' }).count()).toBe(1);
    expect(await detail.textContent()).toContain('so a screen reader user may not know that anything changed');
  });

  it('numbers the findings that would have the same name', async () => {
    const { host } = await openApp({ results: [threeScreens([unnamedButton(1), unnamedButton(2), unnamedButton(3), ...orders])] });
    expect((await names(host)).slice(0, 4)).toEqual([
      'Button (1 of 3): no accessible name CRITICAL',
      'Button (2 of 3): no accessible name CRITICAL',
      'Button (3 of 3): no accessible name CRITICAL',
      'Dashboard link: contrast 2.05 to 1 SERIOUS',
    ]);
  });

  it('makes each finding a heading under its group, and the parts of its detail headings under that', async () => {
    const { host } = await openApp({ results: [threeScreens([...orders, silentChange])] });
    await row(host, 0).click();
    const outline = await host.getByRole('heading').evaluateAll((headings) =>
      headings.map((heading) => `${heading.tagName} ${(heading.textContent ?? '').trim()}`),
    );
    expect(outline).toEqual([
      'H2 usabl accessibility inspector',
      'H3 Findings on this screen',
      'H4 Findings that block this run',
      'H5 Dashboard link: contrast 2.05 to 1Serious',
      'H6 What a user experiences',
      'H6 Why this matters',
      'H6 How to fix it',
      'H6 Element',
      'H5 Reports link: contrast 2.05 to 1Serious',
      'H4 Advisory (non-gating)',
      'H5 Button: page changed with no message seenSerious',
      'H3 On other screens',
      'H3 Check by hand',
      'H3 Coverage',
    ]);
  });

  it('says nothing about a name that usabl did not read', async () => {
    const { host } = await openApp();
    await row(host, 0).click();
    const element = host.locator('.finding-detail:not([hidden]) .detail-block', { hasText: 'Element' }).last();
    expect((await element.innerText()).split(/\n+/)).toEqual(['ELEMENT', 'Dashboard link', '#dashboard']);
    expect(await host.evaluate((node) => node.shadowRoot?.textContent)).not.toContain('No accessible name');
  });

  it('says the element in words, and leaves the selector to the text of the finding', async () => {
    const { page, host } = await openApp({
      results: [threeScreens([unnamedButton(1), contrast('missing-link', 'Archive'), ...orders])],
      body: '<table><tr><td data-source-line="20"><button type="button"></button></td></tr></table>',
      reducedMotion: 'reduce',
    });
    const heard = await listen(page);
    await row(host, 0).click();
    await host.getByRole('button', { name: 'Move focus to it' }).click();
    await page.keyboard.press('Escape');
    await row(host, 1).click();
    const messages = await heard();
    expect(messages).toEqual([
      'Highlighted button on the page.',
      'Keyboard focus moved to button. Press Escape to return to the usabl panel.',
      'Keyboard focus returned to the usabl panel.',
      'Archive link was flagged here at the last scan. It is not on the page right now.',
    ]);
    expect(await host.locator('.finding-detail:not([hidden]) code').textContent()).toBe('#missing-link');
  });
});

describe('the panel at 400 percent zoom', { timeout: 60_000 }, () => {
  for (const height of [640, 256]) {
    it(`fits a window of 320 by ${height} CSS pixels, with every control in reach`, async () => {
      const { page, host } = await openApp({
        viewport: { width: 320, height },
        reducedMotion: 'reduce',
        results: [threeScreens([unnamedButton(1), unnamedButton(2), ...orders, silentChange])],
      });
      const outside = await host.evaluate((element) => {
        const root = element.shadowRoot as ShadowRoot;
        const panel = (root.querySelector('.panel') as HTMLElement).getBoundingClientRect();
        return Array.from(root.querySelectorAll('.panel *'))
          .filter((node) => {
            const box = node.getBoundingClientRect();
            return box.width > 0 && (box.left < panel.left || box.right > panel.right);
          })
          .map((node) => `${node.className}: ${(node.textContent ?? '').slice(0, 30)}`);
      });
      expect(outside).toEqual([]);

      const cut: string[] = [];
      for (let stop = await host.locator('.panel button, .panel a').count(); stop > 0; stop -= 1) {
        await page.keyboard.press('Tab');
        const hidden = await hiddenPart(host);
        if (hidden) cut.push(`${await focused(page)}: ${hidden}`);
      }
      expect(cut).toEqual([]);

      // The text after the last control can be reached from the keyboard too.
      const coverage = host.getByRole('heading', { name: 'Coverage' });
      for (let press = 0; press < 12 && !(await showsWhole(coverage)); press += 1) {
        await page.keyboard.press('PageDown');
        await page.waitForTimeout(100);
      }
      expect(await showsWhole(coverage)).toBe(true);
    });
  }
});

/** Whether the panel shows the whole element now, not only the page. */
async function showsWhole(element: Locator): Promise<boolean> {
  return element.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const top = (node.getRootNode() as ShadowRoot).elementFromPoint(box.left + 2, box.top + 2);
    const bottom = (node.getRootNode() as ShadowRoot).elementFromPoint(box.left + 2, box.bottom - 2);
    return node.contains(top) && node.contains(bottom);
  });
}

describe('messages while the developer works', { timeout: 60_000 }, () => {
  it('keeps whole emoji when shortening names, details and announcements', async () => {
    const elementName = 'a'.repeat(79) + '😀 more';
    const why = 'b'.repeat(1999) + '😀 more';
    const prefix = 'usabl: No verdict. usabl finished without a verdict, so nothing on this screen is proven. ';
    const summary = 'c'.repeat(299 - prefix.length) + '😀 more';
    const { page, host } = await openApp({
      results: [
        threeScreens([contrast('dashboard', 'Dashboard', { elementName, why })]),
        threeScreens([], { verdict: null, exitCode: 4, summary }),
      ],
    });
    await row(host, 0).press('Enter');
    expect.soft(await host.locator('.locate-status').textContent()).toContain('a'.repeat(79) + '…');
    expect.soft(await host.locator('.finding-detail').first().textContent()).toContain('b'.repeat(1999) + ' [shortened for display]');
    const heard = await listen(page);
    await save(page);
    expect(await heard()).toContain(prefix + 'c'.repeat(299 - prefix.length) + '… The panel has the rest.');
  });

  it('says nothing on a save that changes nothing, and one short message when the result changes', async () => {
    const recorded = contrast('plain', 'Plain', { status: 'carried' });
    const before = threeScreens([...orders, recorded]);
    const { page, host } = await openApp({ results: [before, before, before, threeScreens([orders[0]!, recorded])] });
    await row(host, 0).click();
    const heard = await listen(page);
    await save(page);
    await save(page);
    expect(await heard()).toEqual([]);

    await save(page);
    expect(await heard()).toEqual([
      'usabl: Regression. usabl found 1 accessibility barrier on this screen. Fix it first. 1 recorded finding on this screen.',
    ]);
  });

  it('answers Check again, also when the result is the same', async () => {
    const { page, host } = await openApp();
    const heard = await listen(page);
    await host.getByRole('button', { name: 'Check again' }).focus();
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await heard()).length, LONG_WAIT).toBe(2);
    expect(await heard()).toEqual([
      'usabl: Scanning. usabl is scanning the screens your change affects.',
      'usabl: Regression. usabl found 2 accessibility barriers on this screen. Fix them first.',
    ]);
  });

  it('cuts a long reason in the message and keeps it whole in the panel', async () => {
    const reason = 'the page did not answer in time. '.repeat(40).trim();
    const { page, host } = await openApp({
      results: [threeScreens(), threeScreens([], { verdict: null, exitCode: 4, summary: reason })],
    });
    const heard = await listen(page);
    await save(page);
    const [message, ...rest] = await heard();
    expect(rest).toEqual([]);
    expect(message).toMatch(/^usabl: No verdict\. .*… The panel has the rest\.$/);
    expect(message?.length).toBeLessThanOrEqual(330);
    expect(await host.locator('.no-verdict').textContent()).toContain(reason);
  });

  it('adds no status regions on redraw and announces the count only on Show more', async () => {
    const many = Array.from({ length: 90 }, (_, index) => onScreen('orders', index));
    const { page, host } = await openApp({ results: [threeScreens(many)] });
    const heard = await listen(page);
    const statuses = await host.locator('[role="status"]').elementHandles();
    await save(page);
    expect(await host.locator('.more-note').textContent()).toBe('Showing 40 of 90 findings on this screen.');
    expect(await host.locator('[role="status"]').evaluateAll((nodes, initial) =>
      nodes.filter((node) => !initial.includes(node)).length, statuses)).toBe(0);
    expect(await heard()).toEqual([]);
    await host.getByRole('button', { name: 'Show 40 more' }).press('Enter');
    await save(page);
    expect(await heard()).toEqual(['Showing 80 of 90 findings on this screen.']);
  });

  it('says that the outline is gone, and how many findings show after Show more', async () => {
    const many = Array.from({ length: 95 }, (_, index) => contrast(`extra-${index}`, `Extra link ${index}`));
    const { page, host } = await openApp({ results: [threeScreens([orders[0]!, ...many])] });
    await row(host, 0).click();
    await host.getByRole('button', { name: 'Unhighlight' }).click();
    expect(await host.locator('.locate-status').textContent()).toBe('Highlight removed.');

    const heard = await listen(page);
    await host.getByRole('button', { name: 'Show 40 more' }).click();
    await host.getByRole('button', { name: 'Show 16 more' }).click();
    expect(await heard()).toEqual([
      'Showing 80 of 96 findings on this screen.',
      'Showing all 96 findings.',
    ]);
  });
});

describe('the panel on any page', { timeout: 60_000 }, () => {
  /** The font and the size of the text in each part of the panel. */
  const text = (host: Locator): Promise<string[]> =>
    host.evaluate((element) =>
      ['.panel', 'h2', '.icon-button', '.banner-note', '.finding-name', '.severity-word', '.screen-token'].map((part) => {
        const node = element.shadowRoot?.querySelector(part);
        const style = getComputedStyle(node as Element);
        return `${part} ${style.fontFamily.split(',')[0]} ${style.fontSize} ${style.direction} ${style.letterSpacing === 'normal' || part === 'h2' || part === '.severity-word'}`;
      }),
    );

  it('keeps its own font, size and direction, whatever the page sets', async () => {
    const plain = [
      '.panel system-ui 16px ltr true',
      'h2 system-ui 15px ltr true',
      '.icon-button system-ui 13px ltr true',
      '.banner-note system-ui 13px ltr true',
      '.finding-name system-ui 14px ltr true',
      '.severity-word system-ui 12px ltr true',
      '.screen-token system-ui 12px ltr true',
    ];
    expect(await text((await openApp()).host)).toEqual(plain);
    const page = '<style>html { font-size: 62.5%; } * { font-family: Georgia, serif !important; letter-spacing: 3px !important; }</style>';
    const { host } = await openApp({ head: page, htmlAttributes: 'lang="ar" dir="rtl"' });
    expect(await text(host)).toEqual(plain);
    expect(await host.getAttribute('dir')).toBe('ltr');
  });

  it('keeps the panel left to right when a page forces every element right to left', async () => {
    const { host } = await openApp({ head: '<style>* { direction: rtl !important }</style>' });
    expect(await host.evaluate((node) => getComputedStyle(node).direction)).toBe('ltr');
    expect(await host.locator('.panel').evaluate((node) => getComputedStyle(node).direction)).toBe('ltr');
  });

  it('says that its text is English on a page in another language', async () => {
    const { host } = await openApp({ htmlAttributes: 'lang="de"' });
    expect(await host.getAttribute('lang')).toBe('en');
  });

  it('keeps an Escape that closes the panel away from the page', async () => {
    const { page, host } = await openApp({
      body: `<script>window.escapes = 0; document.addEventListener('keydown', (event) => { if (event.key === 'Escape') window.escapes += 1; });</script>`,
    });
    const escapes = (): Promise<number> => page.evaluate(() => (window as unknown as { escapes: number }).escapes);
    await row(host, 0).focus();
    await page.keyboard.press('Escape');
    expect(await host.locator('.panel').isVisible()).toBe(false);
    expect(await escapes()).toBe(0);
    // With the panel closed, Escape is the page's own key.
    await page.keyboard.press('Escape');
    expect(await escapes()).toBe(1);
  });

  it('shows the pressed control in forced colors, and a focus ring that stands out in the header', async () => {
    const colors = (host: Locator, part: string): Promise<string> =>
      host.evaluate((element, selector) => {
        const style = getComputedStyle(element.shadowRoot?.querySelector(selector) as Element);
        return `${style.color} on ${style.backgroundColor}`;
      }, part);
    const { host, page } = await openApp({ forcedColors: 'active' });
    await host.getByRole('button', { name: 'Wide panel' }).click();
    expect(await colors(host, '.width-toggle')).not.toBe(await colors(host, '.dock-toggle'));

    const scan = await new AxeBuilder({ page }).include(OVERLAY).analyze();
    expect(scan.violations).toEqual([]);

    const normal = await openApp();
    await normal.page.keyboard.press('Tab');
    expect(await focused(normal.page)).toBe('button: Check again');
    const ring = await normal.host.evaluate(
      (element) => getComputedStyle(element.shadowRoot?.activeElement as Element).outlineColor,
    );
    expect(ring).toBe('rgb(255, 255, 255)');
  });

  it('loses no text with the text spacing of WCAG 1.4.12', async () => {
    for (const width of [1280, 320]) {
      const { host } = await openApp({ viewport: { width, height: 900 }, results: [threeScreens([...orders, silentChange])] });
      await row(host, 0).click();
      const lost = await host.evaluate((element) => {
        const root = element.shadowRoot as ShadowRoot;
        const style = document.createElement('style');
        style.textContent = `* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; }
          p { margin-bottom: 2em !important; }`;
        root.appendChild(style);
        const panel = (root.querySelector('.panel') as HTMLElement).getBoundingClientRect();
        return Array.from(root.querySelectorAll('.panel *'))
          .filter((node) => {
            const box = node.getBoundingClientRect();
            const cut = getComputedStyle(node).overflowX === 'hidden' && node.scrollWidth > node.clientWidth;
            return box.width > 0 && (cut || box.left < panel.left || box.right > panel.right);
          })
          .map((node) => `${width} ${node.className}: ${(node.textContent ?? '').slice(0, 30)}`);
      });
      expect(lost).toEqual([]);
    }
  });
});

describe('scrolling the panel', { timeout: 60_000 }, () => {
  const many = Array.from({ length: 30 }, (_, index) => contrast(`extra-${index}`, `Extra link ${index}`));

  it('goes on from the end of the findings to the rest of the panel, from the keyboard', async () => {
    const { page, host } = await openApp({ results: [threeScreens(many)] });
    await row(host, 29).focus();
    const coverage = host.getByRole('heading', { name: 'Coverage' });
    for (let press = 0; press < 12 && !(await showsWhole(coverage)); press += 1) {
      await page.keyboard.press('PageDown');
      await page.waitForTimeout(150);
    }
    expect(await showsWhole(coverage)).toBe(true);
  });

  it('is a named Tab stop only when nothing in the results takes focus', async () => {
    const { page, host } = await openApp({ results: [threeScreens([])] });
    const results = host.getByRole('group', { name: 'Results' });
    expect(await results.count()).toBe(0);
    await goTo(host, 'people').focus();

    const noVerdict = resultWith([], { verdict: null, exitCode: 1, summary: 'Configuration check failed.' });
    const { page: quiet, host: quietHost } = await openApp({ path: '/clusters', results: [noVerdict] });
    for (let stop = 0; stop < 5; stop += 1) await quiet.keyboard.press('Tab');
    expect(await quietHost.getByRole('group', { name: 'Results' }).evaluate((node) => node.matches(':focus'))).toBe(true);
    expect(await hiddenPart(quietHost)).toBe('');
    await page.close();
  });

  it('moves focus from the Results group to the panel heading when the body becomes empty', async () => {
    const noVerdict = resultWith([], { verdict: null, exitCode: 1, summary: 'Configuration check failed.' });
    const idle = resultWith([], {
      verdict: null, exitCode: 0,
      coverage: { ...noVerdict.coverage, affected: [], changedFiles: [], nothingToCheck: true },
    });
    const { page, host } = await openApp({ path: '/clusters', results: [noVerdict, idle] });
    for (let stop = 0; stop < 5; stop += 1) await page.keyboard.press('Tab');
    expect(await focused(page)).toBe('div: Results');
    await save(page);
    expect(await host.locator('.panel-body').getAttribute('tabindex')).toBeNull();
    expect(await focused(page)).toBe('h2: usabl accessibility inspector');
  });

  it('moves focus from the Results group to the heading when the first finding appears', async () => {
    const noVerdict = resultWith([], { verdict: null, exitCode: 1, summary: 'Configuration check failed.' });
    const { page, host } = await openApp({ path: '/clusters', results: [noVerdict, resultWith([baseFinding()])] });
    for (let stop = 0; stop < 5; stop += 1) await page.keyboard.press('Tab');
    expect(await focused(page)).toBe('div: Results');
    await save(page);
    expect(await host.locator('.finding-button').count()).toBe(1);
    expect(await focused(page)).toBe('h3: Findings on this screen');
    await page.keyboard.press('Tab');
    expect(await row(host, 0).evaluate((node) => node.matches(':focus'))).toBe(true);
  });

  it('keeps the pages the reader asked for through a save', async () => {
    const entries = Array.from({ length: 90 }, (_, index) => contrast(`link-${index}`, `Link ${index}`));
    const { page, host } = await openApp({ results: [threeScreens(entries)] });
    await host.getByRole('button', { name: 'Show 40 more' }).click();
    const list = host.locator('.finding-scroll');
    const position = await list.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
      return node.scrollTop;
    });
    await page.locator('#search').focus();
    await save(page);
    expect(await host.locator('.finding-button').count()).toBe(80);
    expect(await list.evaluate((node) => node.scrollTop)).toBe(position);
  });

  it('keeps the list where the reader left it through a save', async () => {
    const { page, host } = await openApp({ results: [threeScreens(many)] });
    const list = host.locator('.finding-scroll');
    await list.evaluate((node) => {
      node.scrollTop = 600;
    });
    await page.locator('#search').focus();
    await save(page);
    expect(await list.evaluate((node) => node.scrollTop)).toBe(600);
  });
});
