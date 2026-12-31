import AxeBuilder from '@axe-core/playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import type { Finding, Result } from '../../src/contracts/index.js';
import { overlayClientSource, PENDING_BADGE_LABEL } from '../../src/surfaces/overlay-client.js';
import { projectOverlay } from '../../src/surfaces/vite-plugin.js';
import { ADVISORY_HEADING, ADVISORY_NOTE } from '../../src/output/disclosure.js';
import {
  crossSurfaceResult,
  HOSTILE_TEXT,
  previewVoiceFinding,
  resultWith,
} from './advisory-fixture.js';

let browser: Browser;

// The overlay gives its host and its highlight a random id per page load, so nothing on the page can
// suppress or impersonate them by guessing a fixed one. Everything outside the overlay, including
// these tests, addresses them by their stable attribute instead.
const OVERLAY = '[data-usabl-inspector]';
const HIGHLIGHT = '[data-usabl-highlight]';

const finding = (over: Partial<Finding> = {}): Finding => ({
  rule: 'pf-focus-into-dialog',
  layer: 'pf',
  severity: 'serious',
  evidenceClass: 'deterministic',
  screenId: 'clusters',
  elementPath: '#cluster-details',
  elementName: 'View cluster details',
  role: 'button',
  whatUserExperiences: 'Focus stays behind the dialog when it opens.',
  why: 'The dialog focus lifecycle does not establish a keyboard position.',
  fix: 'Move focus into the dialog when it opens.',
  evidence: {},
  confidence: 'fail',
  elementKey: 'clusters|pf-focus-into-dialog|name:view-cluster-details',
  identityBasis: 'name',
  status: 'new',
  ...over,
});

const result = (over: Partial<Result> = {}): Result => ({
  schemaVersion: 'usabl.result.v1',
  verdict: 'regression',
  summary: 'regression: 2 gating findings',
  screens: [],
  coverage: {
    changedFiles: ['src/components/DemoModal.tsx'],
    affected: [
      {
        screenId: 'clusters',
        url: 'http://127.0.0.1:5173/clusters',
        provenance: 'route-graph',
      },
    ],
    unresolvedFiles: [],
    gaps: [],
    nothingToCheck: false,
  },
  findings: [
    finding(),
    finding({
      rule: 'pf-modal-focus-return',
      elementPath: '#close-dialog',
      elementName: 'Close dialog',
      whatUserExperiences: 'Focus does not return to the trigger after the dialog closes.',
      why: 'Keyboard users lose their place in the workflow.',
      fix: 'Return focus to the trigger after close.',
      elementKey: 'clusters|pf-modal-focus-return|name:view-cluster-details',
    }),
  ],
  receipt: null,
  dirtyGuardedPaths: [],
  exitCode: 1,
  accessibilityVerdict: null,
  accessibilityExitCode: 0,
  paidDownCount: 0,
  floorHeadroom: [],
  floorUnconfirmed: [],
  ...over,
});

type Projection = ReturnType<typeof projectOverlay>;

interface MountOptions {
  viewport?: { width: number; height: number };
  responseDelayMs?: number;
  path?: string;
  /**
   * One projection per fetch of the result endpoint. The last entry is reused once the list runs
   * out, so a test that only cares about the first payload passes one entry. This is how the fix
   * loop is exercised: first payload has the barrier, second payload does not.
   */
  payloads?: Array<Projection | null>;
  /** Runs in the page before any script, so it can seed or break localStorage. */
  initScript?: string;
  /**
   * One gate per result response, in serving order: the nth response is held until the nth promise
   * settles. A response with no entry is served at once. A fixed delay is a race under load, since
   * the response can land before the test looks at the in-between state. A promise the test
   * releases cannot.
   */
  holdResults?: Array<Promise<void> | undefined>;
  /**
   * Counts the result requests the page has sent, as the route receives them. A test that must show
   * nothing was read uses this count as its signal instead of sleeping and looking.
   */
  reads?: { count: number };
  /**
   * Gives the client the dev server's hot channel, the way the Vite plugin does. The test pushes a
   * background refresh with pushRefresh. Only pages that ask for it get the channel.
   */
  hot?: boolean;
}

// A stand in for the Vite hot channel. The client listens for usabl:refresh on import.meta.hot, and
// this keeps the listener where pushRefresh can call it.
const HOT_CHANNEL_STUB =
  "import.meta.hot = { on(event, callback) { if (event === 'usabl:refresh') window.__usablTestRefresh = callback; } };";

/** Pushes a background refresh over the stand in hot channel, as a save would through Vite. */
async function pushRefresh(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __usablTestRefresh: () => void }).__usablTestRefresh();
  });
}

/** A promise and the function that settles it, so a test can hold a response and release it. */
function deferred(): { promise: Promise<void>; release: () => void } {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

// How long mount waits for the inspector host, and then for the first result. See mount.
const MOUNT_TIMEOUT_MS = 15_000;

async function mount(
  payload: Projection | null,
  options: MountOptions = {},
): Promise<Page> {
  const viewport = options.viewport ?? { width: 1280, height: 900 };
  const responseDelayMs = options.responseDelayMs ?? 0;
  // The path the browser opens. The overlay partitions findings by the live pathname, so a screen's
  // findings only appear as "this screen" when the browser is on that screen's path.
  const path = options.path ?? '/';
  const payloads = options.payloads ?? [payload];
  let served = 0;
  const context = await browser.newContext({ viewport });
  if (options.initScript !== undefined) {
    await context.addInitScript(options.initScript);
  }
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  await page.route('http://usabl.test/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/__usabl/result') {
      // The real dev server refuses a read without this header, so this one does too. Every test
      // here then shows the client sends it.
      if (route.request().headers()['x-usabl-overlay'] !== '1') {
        await route.fulfill({ status: 403, contentType: 'text/plain', body: 'forbidden' });
        return;
      }
      if (responseDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, responseDelayMs));
      }
      const current = payloads[Math.min(served, payloads.length - 1)] ?? null;
      const gate = options.holdResults?.[served];
      served += 1;
      if (options.reads !== undefined) {
        options.reads.count = served;
      }
      if (gate) {
        await gate;
      }
      if (current === null) {
        await route.fulfill({ status: 500, contentType: 'text/plain', body: 'unavailable' });
        return;
      }
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(current) });
      return;
    }
    await route.fulfill({
      // The real dev server serves the client as utf-8. Say so here too, or the browser decodes the
      // verdict symbols as latin-1 and every assertion about them compares mojibake.
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html>
        <html lang="en">
          <head><title>Clean host</title></head>
          <body>
            <header><h1>Fleet operations</h1></header>
            <main>
              <button id="cluster-details" type="button">Host action</button>
              <button id="close-dialog" type="button">Close</button>
              <p id="plain-target">Plain paragraph</p>
            </main>
            <script type="module">${options.hot === true ? HOT_CHANNEL_STUB : ''}${overlayClientSource}</script>
          </body>
        </html>`,
    });
  });
  await page.goto('http://usabl.test' + path);
  // The host appears once the module has run, which takes far longer than usual when the machine is
  // loaded. A two second wait failed tests whose overlay was fine. This bound only decides how long
  // to wait before reporting that the host never came, with the page errors that explain why.
  try {
    await page.locator(OVERLAY).waitFor({ timeout: MOUNT_TIMEOUT_MS });
  } catch {
    throw new Error(`inspector host was not created: ${pageErrors.join(' | ') || 'no page error reported'}`);
  }
  // The host is built before the first result arrives, so a test that read the badge as soon as the
  // host existed raced the result fetch, and on a loaded machine read "no result yet". So mount
  // waits until the badge has left the pending state, unless the test holds the first response to
  // look at that state itself. This waits on the page, never on a fixed time.
  if (options.holdResults?.[0] === undefined) {
    try {
      await page.waitForFunction(
        ({ selector, pendingLabel }) =>
          document.querySelector(selector)?.shadowRoot?.querySelector('.badge')?.getAttribute('aria-label') !==
          pendingLabel,
        { selector: OVERLAY, pendingLabel: PENDING_BADGE_LABEL },
        { timeout: MOUNT_TIMEOUT_MS },
      );
    } catch {
      throw new Error(`the first result never reached the badge: ${pageErrors.join(' | ') || 'no page error reported'}`);
    }
  }
  return page;
}

/** Opens the panel from the collapsed badge and returns the panel region locator. */
async function openPanel(page: Page) {
  const host = page.locator(OVERLAY);
  await host.getByRole('button', { name: /Open inspector/i }).click();
  return host.getByRole('region', { name: 'usabl accessibility inspector' });
}

/** The keys of every row whose disclosure is open, read straight off the DOM. */
async function expandedRowTitles(page: Page): Promise<string[]> {
  return page.locator(OVERLAY).evaluate((host) => {
    const root = (host as HTMLElement).shadowRoot;
    if (!root) return [];
    return Array.from(root.querySelectorAll('.finding-button[aria-expanded="true"]')).map(
      (button) => (button.querySelector('.finding-title') as HTMLElement | null)?.textContent ?? '',
    );
  });
}

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  if (browser) {
    await browser.close();
  }
});

// The row test drives many interactions and measured close to 30 seconds on a loaded machine, so
// this group has more room than the others.
describe('overlay badge and panel', { timeout: 60_000 }, () => {
  it('collapses to a badge that names the state and does not block the app underneath', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const host = page.locator(OVERLAY);

    const badge = host.getByRole('button', {
      name: 'usabl: regression, 2 issues on this screen. Open inspector.',
    });
    expect(await badge.count()).toBe(1);
    // The wordmark keeps the badge identifiable as usabl, and the glyph and count carry the state.
    // Nothing else shows, so it stays out of the way.
    expect((await badge.textContent())?.trim()).toBe('usabl✕2');

    const box = await host.boundingBox();
    expect(box?.width ?? 999).toBeLessThan(130);

    // The host is click-through; only the badge itself takes pointer events.
    const pointerEvents = await host.evaluate((element) => ({
      host: getComputedStyle(element).pointerEvents,
      badge: getComputedStyle(
        (element as HTMLElement).shadowRoot?.querySelector('.badge') as Element,
      ).pointerEvents,
    }));
    expect(pointerEvents.host).toBe('none');
    expect(pointerEvents.badge).toBe('auto');

    await page.context().close();
  });

  it('opens to a verdict banner, a screen line, and returns focus to the badge on Escape', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const host = page.locator(OVERLAY);
    const panel = await openPanel(page);

    expect(await panel.isVisible()).toBe(true);
    // The verdict WORD carries the meaning, and the exit code the gate would use is beside it.
    expect(await panel.getByText('Regression', { exact: false }).first().isVisible()).toBe(true);
    expect(await panel.getByText('exit code 1').isVisible()).toBe(true);
    expect(await panel.getByText('This screen', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('/clusters', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('2 here · 0 on other screens').isVisible()).toBe(true);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await page.keyboard.press('Escape');
    expect(await panel.isHidden()).toBe(true);
    const badge = host.getByRole('button', { name: /Open inspector/i });
    expect(
      await badge.evaluate((element) => {
        const root = element.getRootNode();
        return root instanceof ShadowRoot && root.activeElement === element;
      }),
    ).toBe(true);

    await page.context().close();
  });

  it('lists every finding on this screen as its own row, worst severity first', async () => {
    const mixed = result({
      findings: [
        finding({ severity: 'moderate', rule: 'r-moderate', whatUserExperiences: 'Moderate barrier.' }),
        finding({ severity: 'critical', rule: 'r-critical', whatUserExperiences: 'Critical barrier.' }),
        finding({ severity: 'minor', rule: 'r-minor', whatUserExperiences: 'Minor barrier.' }),
        finding({ severity: 'serious', rule: 'r-serious', whatUserExperiences: 'Serious barrier.' }),
        // Two findings of the same rule. The list never collapses them into one row.
        finding({ severity: 'serious', rule: 'r-serious', whatUserExperiences: 'Second serious barrier.' }),
      ],
    });
    const page = await mount(projectOverlay(mixed), { path: '/clusters' });
    const panel = await openPanel(page);

    const titles = await panel.locator('.finding-title').allTextContents();
    expect(titles).toEqual([
      'Critical barrier.',
      'Serious barrier.',
      'Second serious barrier.',
      'Moderate barrier.',
      'Minor barrier.',
    ]);
    // Severity is spelled out on every row, so it never depends on the colour of the dot.
    expect(await panel.locator('.severity-word').allTextContents()).toEqual([
      'Critical',
      'Serious',
      'Serious',
      'Moderate',
      'Minor',
    ]);
    expect(await panel.getByText('5 findings total').isVisible()).toBe(true);

    await page.context().close();
  });

  it('shows the role and selector alone when the scan did not record a name', async () => {
    const one = result({ findings: [finding({ elementName: null })] });
    const page = await mount(projectOverlay(one), { path: '/clusters' });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    const element = panel.locator('.detail-block').filter({ hasText: '#cluster-details' });
    expect(await element.locator('p').allTextContents()).toEqual(['Button']);
    expect(await element.locator('code').textContent()).toBe('#cluster-details');
    expect(await element.innerText()).not.toMatch(/accessible name/i);
    await page.context().close();
  });

  it('locates by the full selector and prints it without the query or fragment', async () => {
    const elementPath = 'a[href="/docs?ref=hidden#part"]';
    const link = finding({ elementPath, elementName: null, role: 'link', evidence: { extra: { html: '<a>Docs</a>' } } });
    const page = await mount(projectOverlay(result({ findings: [link] })), { path: '/clusters' });
    await page.locator('main').evaluate((main) => main.insertAdjacentHTML('beforeend', '<a href="/docs?ref=hidden#part">Docs</a>'));
    const panel = await openPanel(page);
    await panel.locator('.finding-button').first().click();
    expect(await page.locator(HIGHLIGHT).isVisible()).toBe(true);
    expect(await panel.locator('.detail-selector').textContent()).toBe('a[href="/docs"]');
    expect(await page.locator(OVERLAY).getByText('Highlighted Docs link on the page.').isVisible()).toBe(true);
    expect(await panel.innerText()).not.toContain('ref=hidden');
    await page.context().close();
  });

  it('keeps exactly one row open, locates on activation, and never steals focus', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const host = page.locator(OVERLAY);
    const panel = await openPanel(page);

    const firstRow = panel.getByRole('button', { name: /Focus stays behind the dialog/i });
    const secondRow = panel.getByRole('button', { name: /Focus does not return to the trigger/i });

    await firstRow.click();
    expect(await firstRow.getAttribute('aria-expanded')).toBe('true');
    expect(await expandedRowTitles(page)).toEqual(['Focus stays behind the dialog when it opens.']);

    // The detail the row controls is the one that opened, and it carries why, fix, and selector.
    const detailId = await firstRow.getAttribute('aria-controls');
    expect(detailId).toBeTruthy();
    expect(await panel.locator(`#${detailId}`).isVisible()).toBe(true);
    expect(await panel.getByText('The dialog focus lifecycle does not establish a keyboard position.').isVisible()).toBe(true);
    expect(await panel.getByText('Move focus into the dialog when it opens.').isVisible()).toBe(true);
    expect(await panel.getByText('#cluster-details', { exact: true }).isVisible()).toBe(true);

    // Locating highlighted the element on the page.
    expect(await page.locator(HIGHLIGHT).isVisible()).toBe(true);
    expect(await host.getByText('Highlighted View cluster details on the page.').isVisible()).toBe(true);

    // Focus stayed on the row that was activated. The flagged element was not focused.
    const focus = await host.evaluate((element) => {
      const root = (element as HTMLElement).shadowRoot;
      const active = root?.activeElement as HTMLElement | null;
      return {
        inList: active?.classList.contains('finding-button') ?? false,
        pageFocus: document.activeElement?.id ?? '',
      };
    });
    expect(focus.inList).toBe(true);
    expect(focus.pageFocus).not.toBe('cluster-details');

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    // Opening another row closes the first one. The highlight moves with it.
    await secondRow.click();
    expect(await expandedRowTitles(page)).toEqual([
      'Focus does not return to the trigger after the dialog closes.',
    ]);
    expect(await page.locator(HIGHLIGHT).count()).toBe(1);
    expect(await host.getByText('Highlighted Close dialog on the page.').isVisible()).toBe(true);

    // Activating the open row again closes it and takes the highlight away with it.
    await secondRow.click();
    expect(await expandedRowTitles(page)).toEqual([]);
    expect(await page.locator(HIGHLIGHT).count()).toBe(0);

    await page.context().close();
  });

  it('opens a row from the keyboard with Enter and with Space', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const panel = await openPanel(page);
    const firstRow = panel.getByRole('button', { name: /Focus stays behind the dialog/i });

    await firstRow.focus();
    await page.keyboard.press('Enter');
    expect(await firstRow.getAttribute('aria-expanded')).toBe('true');
    expect(await page.locator(HIGHLIGHT).count()).toBe(1);

    await page.keyboard.press(' ');
    expect(await firstRow.getAttribute('aria-expanded')).toBe('false');
    expect(await page.locator(HIGHLIGHT).count()).toBe(0);

    await page.context().close();
  });

  it('re-highlights on request and moves real focus only when asked', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();

    // Expanding a row already highlights its element, so the action flips to "Unhighlight".
    expect(await page.locator(HIGHLIGHT).count()).toBe(1);
    await panel.getByRole('button', { name: 'Unhighlight' }).click();
    expect(await page.locator(HIGHLIGHT).count()).toBe(0);
    // Toggling back on returns the label to "Highlight it" and re-outlines the element.
    await panel.getByRole('button', { name: 'Highlight it' }).click();
    expect(await page.locator(HIGHLIGHT).count()).toBe(1);

    await panel.getByRole('button', { name: 'Move focus to it' }).click();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('cluster-details');
    expect(
      await page.locator(OVERLAY).getByText('Keyboard focus moved to View cluster details.').isVisible(),
    ).toBe(true);

    await page.context().close();
  });

  it('focuses an element the page never made focusable, then leaves the tab order alone', async () => {
    const page = await mount(
      projectOverlay(
        result({
          findings: [finding({ elementPath: '#plain-target', elementName: 'Plain paragraph' })],
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);
    const row = panel.getByRole('button', { name: /Focus stays behind the dialog/i });
    await row.click();
    await panel.getByRole('button', { name: 'Move focus to it' }).click();

    expect(await page.evaluate(() => document.activeElement?.id)).toBe('plain-target');
    // The borrow is tabindex 0, not -1: the element must join the tab order so a keyboard user can
    // Shift+Tab back onto it. A -1 borrow would focus it once but then drop it out of Tab for good.
    expect(await page.locator('#plain-target').getAttribute('tabindex')).toBe('0');

    // Closing the row removes the tabindex again, so the page's own tab order is unchanged.
    await row.click();
    expect(await page.locator('#plain-target').getAttribute('tabindex')).toBeNull();

    await page.context().close();
  });

  it('sends focus back to the panel on Escape without closing the panel or touching the app', async () => {
    const page = await mount(
      projectOverlay(
        result({
          findings: [finding({ elementPath: '#plain-target', elementName: 'Plain paragraph' })],
        }),
      ),
      { path: '/clusters' },
    );
    const host = page.locator(OVERLAY);
    const panel = await openPanel(page);
    const row = panel.getByRole('button', { name: /Focus stays behind the dialog/i });
    await row.click();
    await panel.getByRole('button', { name: 'Move focus to it' }).click();

    // The announcement tells a screen reader user the shortcut exists before they need it.
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('plain-target');
    expect(await host.locator('.locate-status').textContent()).toContain(
      'Press Escape to return to the usabl panel.',
    );

    // Escape while parked on the element returns focus to the button that moved it, and the app
    // underneath never sees the key: nothing on the page changes and the panel stays open.
    await page.keyboard.press('Escape');

    // Shadow focus lands on the "Move focus to it" button, so Tab continues from where they left.
    const returned = await page.evaluate((sel) => {
      const inspector = document.querySelector(sel);
      const active = inspector?.shadowRoot?.activeElement as HTMLElement | null;
      return active?.textContent ?? '';
    }, OVERLAY);
    expect(returned).toBe('Move focus to it');
    // The borrowed tabindex is handed back, so the page's own tab order is left as it was.
    expect(await page.locator('#plain-target').getAttribute('tabindex')).toBeNull();
    // The panel did not close: Escape was consumed as "return", not as "dismiss".
    expect(await panel.getByRole('button', { name: 'Move focus to it' }).isVisible()).toBe(true);
    expect(await host.locator('.locate-status').textContent()).toContain(
      'Keyboard focus returned to the usabl panel.',
    );

    await page.context().close();
  });

  it('keeps Escape working after you really Tab off a non-focusable element and Shift+Tab back', async () => {
    // The demo's flagged element is a plain <div> the page never made focusable, so usabl borrows a
    // tabindex to move focus to it. This exercises real Tab/Shift+Tab keys (not .focus()/.blur(),
    // which ignore the tab order) to prove the borrow actually puts the element back in reach: with a
    // -1 borrow the browser skips it on Tab, it never regains focus, and Escape can never fire.
    const page = await mount(
      projectOverlay(
        result({
          findings: [finding({ elementPath: '#plain-target', elementName: 'Plain paragraph' })],
        }),
      ),
      { path: '/clusters' },
    );
    const host = page.locator(OVERLAY);
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    await panel.getByRole('button', { name: 'Move focus to it' }).click();

    // Focus landed on the borrowed element and it joined the tab order (tabindex 0, not -1).
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('plain-target');
    expect(await page.locator('#plain-target').getAttribute('tabindex')).toBe('0');

    // Wander off with a real Shift+Tab (to the previous focusable, #close-dialog), then a real Tab
    // back. The return only reaches #plain-target if the borrow genuinely made it tabbable.
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('close-dialog');
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('plain-target');

    // Now Escape, parked back on the element, returns focus to the panel.
    await page.keyboard.press('Escape');
    const returned = await page.evaluate((sel) => {
      const inspector = document.querySelector(sel);
      const active = inspector?.shadowRoot?.activeElement as HTMLElement | null;
      return active?.textContent ?? '';
    }, OVERLAY);
    expect(returned).toBe('Move focus to it');
    expect(await host.locator('.locate-status').textContent()).toContain(
      'Keyboard focus returned to the usabl panel.',
    );
    // The borrow is handed back once the shortcut fires, leaving the page's tab order as it was.
    expect(await page.locator('#plain-target').getAttribute('tabindex')).toBeNull();

    await page.context().close();
  });

  it('reports a stale selector honestly, expands the row, and changes nothing on the page', async () => {
    const page = await mount(
      projectOverlay(result({ findings: [finding({ elementPath: '#gone-since-scan' })] })),
      { path: '/clusters' },
    );
    const host = page.locator(OVERLAY);
    const panel = await openPanel(page);
    const row = panel.getByRole('button', { name: /Focus stays behind the dialog/i });

    await row.click();

    // The row still opens, so the developer can read the fix even when the element is gone.
    expect(await row.getAttribute('aria-expanded')).toBe('true');
    expect(await page.locator(HIGHLIGHT).count()).toBe(0);

    // Two live regions exist: one for the verdict and one for locate results. This is the latter.
    const status = host.locator('.locate-status');
    expect(await status.getAttribute('role')).toBe('status');
    expect(await status.getAttribute('aria-live')).toBe('polite');
    const gone = 'View cluster details was flagged here at the last scan. It is not on the page right now.';
    expect(await status.textContent()).toBe(gone);
    // The status is read aloud, so it names the element in words. The row shows the selector.
    expect(await panel.locator('.finding-detail code').textContent()).toBe('#gone-since-scan');

    // Both explicit buttons report the same honest status rather than claiming success.
    await panel.getByRole('button', { name: 'Highlight it' }).click();
    expect(await page.locator(HIGHLIGHT).count()).toBe(0);
    expect(await status.textContent()).toBe(gone);

    await panel.getByRole('button', { name: 'Move focus to it' }).click();
    expect(await page.evaluate(() => document.activeElement?.id ?? '')).not.toBe('gone-since-scan');
    expect(await status.textContent()).toBe(gone);

    await page.context().close();
  });
});

const CLEAN_AFTER_FIX = result({
  verdict: 'verified',
  summary: 'verified: 0 gating findings',
  findings: [],
  exitCode: 0,
});

/** Reads the badge accessible name even while the badge is hidden behind the open panel. */
async function badgeLabel(page: Page): Promise<string> {
  return page.locator(OVERLAY).evaluate(
    (host) =>
      (host as HTMLElement).shadowRoot?.querySelector('.badge')?.getAttribute('aria-label') ?? '',
  );
}

/**
 * What the header shows, rebuilt from the DOM: the verdict word without its decorative symbol, then
 * every note line, then the no-verdict reason when that section is present. Use this to compare the
 * short announcement with the full text in the panel.
 */
async function announcementShown(page: Page): Promise<string> {
  return page.locator(OVERLAY).evaluate((host) => {
    const root = (host as HTMLElement).shadowRoot;
    if (!root) return '';
    const chip = root.querySelector('.banner-verdict');
    const word = Array.from(chip?.childNodes ?? [])
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent ?? '')
      .join('');
    const notes = Array.from(root.querySelectorAll('.banner-note')).map((note) => note.textContent ?? '');
    const reason = root.querySelector('.no-verdict .notice')?.textContent ?? '';
    return 'usabl: ' + word + '. ' + notes.join(' ') + (reason ? ' ' + reason : '');
  });
}

async function bannerWord(page: Page): Promise<string> {
  return page.locator(OVERLAY).evaluate(
    (host) =>
      (host as HTMLElement).shadowRoot?.querySelector('.banner-verdict')?.textContent?.trim() ?? '',
  );
}

describe('the fix loop', { timeout: 30_000 }, () => {
  it('drops a fixed row, clears its highlight, and turns the screen green', async () => {
    const page = await mount(null, {
      path: '/clusters',
      payloads: [projectOverlay(result()), projectOverlay(CLEAN_AFTER_FIX)],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    expect(await page.locator(HIGHLIGHT).count()).toBe(1);

    // The developer saved a fix, so the dev server publishes a new result.
    await panel.getByRole('button', { name: 'Check again' }).click();

    await expect.poll(async () => panel.locator('.finding-button').count()).toBe(0);
    // The row that no longer exists is neither expanded nor highlighted.
    expect(await expandedRowTitles(page)).toEqual([]);
    expect(await page.locator(HIGHLIGHT).count()).toBe(0);

    await expect.poll(async () => bannerWord(page)).toBe('✓Automated checks');
    expect(await panel.getByText('exit code 0').isVisible()).toBe(true);
    expect(await panel.getByText('0 here · 0 on other screens').isVisible()).toBe(true);
    // The badge names the global verdict as well as the local count, so a green tick is only ever
    // shown for a run that actually reached a clean verdict.
    expect(await badgeLabel(page)).toBe('usabl: automated checks, no issues on this screen. Open inspector.');
    expect(await panel.getByText('No accessibility findings on this screen.').isVisible()).toBe(true);

    await page.context().close();
  });

  it('keeps a surviving row expanded and re-anchors its highlight after a re-scan', async () => {
    const stillBroken = result({
      summary: 'regression: 1 gating finding',
      findings: [finding()],
    });
    const page = await mount(null, {
      path: '/clusters',
      payloads: [projectOverlay(result()), projectOverlay(stillBroken)],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();

    await panel.getByRole('button', { name: 'Check again' }).click();

    await expect.poll(async () => panel.locator('.finding-button').count()).toBe(1);
    expect(await expandedRowTitles(page)).toEqual(['Focus stays behind the dialog when it opens.']);
    expect(await page.locator(HIGHLIGHT).count()).toBe(1);

    await page.context().close();
  });

  it('shows the scanning state during a re-scan without wiping the last result', async () => {
    // The re-scan response is held until this test releases it, so the scanning state is observed
    // for certain rather than inside a delay that a loaded machine can outrun.
    const rescan = deferred();
    const page = await mount(null, {
      path: '/clusters',
      payloads: [projectOverlay(result()), projectOverlay(CLEAN_AFTER_FIX)],
      holdResults: [undefined, rescan.promise],
    });
    const panel = await openPanel(page);
    await expect.poll(async () => panel.locator('.finding-button').count()).toBe(2);

    await panel.getByRole('button', { name: 'Check again' }).click();

    await expect.poll(async () => bannerWord(page)).toBe('…Scanning');
    // The previous result stays on screen while the new scan runs, so the panel does not flicker.
    expect(await panel.locator('.finding-button').count()).toBe(2);

    rescan.release();
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✓Automated checks');

    await page.context().close();
  });

  it('shows no result yet on load and asks for a fresh run only from Check again', async () => {
    // The dev server caches the last completed result. On page load the client cannot tell whether
    // the server will answer from that cache or scan, so it must not claim "Scanning". Check again
    // is the one user-driven re-run, and it says so to the server with fresh=1.
    //
    // Each response is held behind a promise this test releases, so the pending state and the
    // scanning state are observed for certain rather than inside a delay that a loaded machine can
    // outrun.
    const initial = deferred();
    const recheck = deferred();
    const page = await mount(null, {
      path: '/clusters',
      payloads: [projectOverlay(result())],
      holdResults: [initial.promise, recheck.promise],
    });
    const requests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/__usabl/result')) {
        requests.push(request.url());
      }
    });

    // Still waiting on the first response: pending, not scanning.
    expect(await badgeLabel(page)).toBe('usabl: no result yet. Open inspector.');
    const panel = await openPanel(page);
    expect(await bannerWord(page)).toBe('○No result yet');
    expect(await page.locator(OVERLAY).locator('.visually-hidden[role="status"]').textContent()).toBe('');

    initial.release();
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');

    await panel.getByRole('button', { name: 'Check again' }).click();
    await expect.poll(async () => bannerWord(page)).toBe('…Scanning');
    await expect.poll(async () => requests.length).toBe(1);
    expect(requests[0]).toContain('/__usabl/result?fresh=1');

    recheck.release();
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');

    await page.context().close();
  });
});

describe('overlay preferences', { timeout: 30_000 }, () => {
  it('reopens in the state it was left in', async () => {
    const page = await mount(projectOverlay(result()), {
      path: '/clusters',
      initScript: "window.localStorage.setItem('usabl.overlay.open', '1');",
    });
    const host = page.locator(OVERLAY);

    const panel = host.getByRole('region', { name: 'usabl accessibility inspector' });
    expect(await panel.isVisible()).toBe(true);
    expect(await host.locator('.badge').isHidden()).toBe(true);

    await page.context().close();
  });

  it('remembers the wide setting across a reload and reports it with aria-pressed', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const host = page.locator(OVERLAY);
    const panel = await openPanel(page);

    const toggle = panel.getByRole('button', { name: 'Wide panel' });
    expect(await toggle.getAttribute('aria-pressed')).toBe('false');
    const compactWidth = (await host.boundingBox())?.width ?? 0;

    await toggle.click();
    expect(await toggle.getAttribute('aria-pressed')).toBe('true');
    expect((await host.boundingBox())?.width ?? 0).toBeGreaterThan(compactWidth);

    await page.reload();
    await host.waitFor();
    const reopened = host.getByRole('region', { name: 'usabl accessibility inspector' });
    expect(await reopened.isVisible()).toBe(true);
    expect(
      await reopened.getByRole('button', { name: 'Wide panel' }).getAttribute('aria-pressed'),
    ).toBe('true');

    await page.context().close();
  });

  it('still works when localStorage throws on every access', async () => {
    const page = await mount(projectOverlay(result()), {
      path: '/clusters',
      initScript: `Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get() { throw new Error('storage blocked'); },
      });`,
    });
    const host = page.locator(OVERLAY);

    // Fails safe to collapsed, and opening still works.
    expect(await host.locator('.badge').isVisible()).toBe(true);
    const panel = await openPanel(page);
    expect(await panel.isVisible()).toBe(true);
    expect(await panel.locator('.finding-button').count()).toBe(2);

    await page.context().close();
  });
});

describe('overlay screen awareness', { timeout: 30_000 }, () => {
  it('says plainly when the live path matches no scanned screen', async () => {
    const page = await mount(projectOverlay(result()), { path: '/' });
    const host = page.locator(OVERLAY);
    // The blocked global verdict is named first. An unscanned screen inside a blocked run must not
    // read as though there were nothing to worry about.
    expect(await badgeLabel(page)).toBe(
      'usabl: regression. This screen was not scanned. Open inspector.',
    );

    const panel = await openPanel(page);
    // The reason the screen has no result is the mapping, not a failure, and the developer is told
    // where the issues are instead.
    expect(
      await panel
        .getByText(
          'usabl did not map your change to this screen, so it did not check it. 2 issues are on 1 other screen.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    expect(await panel.getByText('not part of the last scan', { exact: false }).count()).toBe(0);
    expect(await panel.getByText('did not touch', { exact: false }).count()).toBe(0);
    expect(await panel.getByText('nothing to report', { exact: false }).count()).toBe(0);
    expect(await panel.locator('.finding-button').count()).toBe(0);
    expect(await host.locator('.finding-button').count()).toBe(0);

    await page.context().close();
  });

  it('normalizes trailing slash and ignores host and port when matching the current screen', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters/' });
    const panel = await openPanel(page);

    expect(await panel.getByText('This screen was not part of the last scan', { exact: false }).count()).toBe(0);
    expect(await panel.locator('.finding-button').count()).toBe(2);

    await page.context().close();
  });

  it('guides to other screens worst first, with counts and navigating links only', async () => {
    const withOtherScreens = result({
      summary: 'regression: 4 gating findings',
      coverage: {
        changedFiles: ['src/app.tsx'],
        affected: [
          { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
          { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
          { screenId: 'deployments', url: 'http://127.0.0.1:5173/deployments', provenance: 'route-graph' },
        ],
        unresolvedFiles: [],
        gaps: [],
        nothingToCheck: false,
      },
      findings: [
        finding({ screenId: 'clusters', whatUserExperiences: 'Clusters barrier.' }),
        finding({ screenId: 'jobs', severity: 'minor', rule: 'r-jobs', whatUserExperiences: 'Jobs barrier.' }),
        finding({
          screenId: 'deployments',
          severity: 'critical',
          rule: 'r-deploy-1',
          whatUserExperiences: 'Deployments barrier one.',
        }),
        finding({
          screenId: 'deployments',
          severity: 'serious',
          rule: 'r-deploy-2',
          whatUserExperiences: 'Deployments barrier two.',
        }),
      ],
    });
    const page = await mount(projectOverlay(withOtherScreens), { path: '/clusters' });
    const panel = await openPanel(page);

    expect(await panel.getByText('Clusters barrier.').isVisible()).toBe(true);
    // No other screen's individual findings appear anywhere in the panel.
    expect(await panel.getByText('Deployments barrier one.').count()).toBe(0);
    expect(await panel.getByText('Jobs barrier.').count()).toBe(0);

    const elsewhere = panel.locator('.elsewhere');
    expect(await elsewhere.getByRole('heading', { name: 'On other screens' }).isVisible()).toBe(true);
    // This screen has a finding, so the guide says to fix it before moving on.
    expect(
      await elsewhere
        .getByText('Fix this screen first, then move on. These screens also have findings.')
        .isVisible(),
    ).toBe(true);
    // Worst severity first: deployments carries a critical, jobs only a minor.
    expect(await elsewhere.locator('.elsewhere-name').allTextContents()).toEqual([
      'deployments',
      'jobs',
    ]);
    expect(await elsewhere.locator('.elsewhere-count').allTextContents()).toEqual([
      '2 findings',
      '1 finding',
    ]);
    expect(await elsewhere.locator('.elsewhere-worst').first().textContent()).toBe('worst: critical');

    const hrefs = await elsewhere
      .getByRole('link', { name: 'Go to this screen' })
      .evaluateAll((links) => links.map((link) => (link as HTMLAnchorElement).getAttribute('href')));
    expect(hrefs).toEqual(['/deployments', '/jobs']);
    expect(await panel.getByText('1 here · 3 on other screens').isVisible()).toBe(true);

    await page.context().close();
  });

  it('re-partitions on client-side navigation and drops the highlight from the screen it left', async () => {
    const twoScreens = result({
      coverage: {
        changedFiles: ['src/app.tsx'],
        affected: [
          { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
          { screenId: 'deployments', url: 'http://127.0.0.1:5173/deployments', provenance: 'route-graph' },
        ],
        unresolvedFiles: [],
        gaps: [],
        nothingToCheck: false,
      },
      findings: [
        finding({ screenId: 'clusters', whatUserExperiences: 'Clusters barrier.' }),
        finding({
          screenId: 'deployments',
          rule: 'pf-deploy',
          whatUserExperiences: 'Deployments barrier.',
        }),
      ],
    });
    const page = await mount(projectOverlay(twoScreens), { path: '/clusters' });
    const panel = await openPanel(page);

    await panel.getByRole('button', { name: /Clusters barrier/i }).click();
    expect(await page.locator(HIGHLIGHT).count()).toBe(1);

    await page.evaluate(() => history.pushState({}, '', '/deployments'));
    await expect.poll(async () => panel.getByText('Deployments barrier.').count()).toBe(1);
    expect(await panel.getByText('Clusters barrier.').count()).toBe(0);
    expect(await page.locator(HIGHLIGHT).count()).toBe(0);
    expect(await expandedRowTitles(page)).toEqual([]);

    await page.evaluate(() => history.pushState({}, '', '/clusters'));
    await page.goBack();
    await expect.poll(async () => panel.getByText('Deployments barrier.').count()).toBe(1);

    await page.context().close();
  });
});

describe('overlay states', { timeout: 30_000 }, () => {
  it('says no result yet, not scanning, before the first result arrives', async () => {
    // On page load the dev server may answer from its cached result at once or run a scan that
    // takes many seconds, and the client cannot tell which. "No result yet" is true in both cases.
    // "Scanning" is reserved for reads that really run the engine: a server-pushed refresh after a
    // file change, and the user's Check again.
    //
    // The response is held until this test releases it, so the pending state is observed for
    // certain rather than inside a delay that a loaded machine can outrun.
    const initial = deferred();
    const page = await mount(projectOverlay(result()), { holdResults: [initial.promise] });
    expect(await badgeLabel(page)).toBe('usabl: no result yet. Open inspector.');
    initial.release();
    await page.context().close();
  });

  it('says nothing was checked when the run had nothing to check', async () => {
    const page = await mount(
      projectOverlay(
        result({
          verdict: null,
          summary: 'nothing to check',
          findings: [],
          exitCode: 0,
          coverage: {
            changedFiles: [],
            affected: [],
            unresolvedFiles: [],
            gaps: [],
            nothingToCheck: true,
          },
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(await bannerWord(page)).toBe('○Nothing to check');
    expect(
      await panel
        .getByText('Your change touched no screen usabl checks, so this run had nothing to check.')
        .isVisible(),
    ).toBe(true);
    await page.context().close();
  });

  it('says plainly that nothing is proven when coverage failed', async () => {
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'not_covered',
          summary: 'not covered: browser unavailable',
          coverage: {
            changedFiles: ['src/app.tsx'],
            affected: [],
            unresolvedFiles: ['src/app.tsx'],
            gaps: [{ ref: 'clusters', state: 'not-covered', reason: 'browser unavailable' }],
            nothingToCheck: false,
          },
          findings: [],
          exitCode: 3,
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(await bannerWord(page)).toBe('?Not covered');
    expect(
      await panel.getByText('usabl could not check the affected screens, so nothing here is proven.').isVisible(),
    ).toBe(true);
    // The reason a screen was not covered survives to the reader.
    expect(await panel.getByText('clusters: browser unavailable').isVisible()).toBe(true);
    await page.context().close();
  });

  it('says who has to act when a guarded file changed', async () => {
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'approval_required',
          summary: 'approval required: guarded policy changed',
          findings: [],
          dirtyGuardedPaths: ['usabl.config.json'],
          exitCode: 2,
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(await bannerWord(page)).toBe('!Approval required');
    // The file is named in the sentence, not only in the chips below it.
    expect(await panel.getByText('Guarded file changed: usabl.config.json.', { exact: true }).isVisible()).toBe(true);
    // Conditional: a guarded path no ownership rule covers cannot be cleared by any review, and the
    // payload does not say whether an owner is assigned. The policy check is the surface that knows.
    expect(
      await panel
        .getByText(
          'Where a code owner is assigned to that path, a code owner other than the author approves it on the pull request; the policy check on the pull request says exactly what it needs. Nothing in this panel or on your machine can approve it.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    expect(
      await panel.getByText('A code owner other than the author approves it on the pull request. Nothing', { exact: false }).count(),
    ).toBe(0);
    expect(await panel.getByRole('heading', { name: 'Guarded paths awaiting review' }).isVisible()).toBe(true);
    // The old sentence named nobody and no file.
    expect(await panel.getByText('A person has to approve', { exact: false }).count()).toBe(0);
    await page.context().close();
  });

  it('admits it has no result when the endpoint fails', async () => {
    const page = await mount(null, { path: '/clusters' });
    expect(await badgeLabel(page)).toBe('usabl: could not load a result. Open inspector.');

    const panel = await openPanel(page);
    expect(await bannerWord(page)).toBe('!No result');
    expect(
      await panel
        .getByText('usabl could not load a result, so it can say nothing about this screen.', { exact: false })
        .isVisible(),
    ).toBe(true);
    expect(
      await panel.getByText('The inspector could not load the current result.', { exact: false }).isVisible(),
    ).toBe(true);
    await page.context().close();
  });

  it('renders the verified receipt binding without inventing new proof fields', async () => {
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'verified',
          summary: 'verified: 0 gating findings',
          findings: [],
          receipt: {
            schemaVersion: 2,
            historyHead: null,
            sourceTree: 'abcdef1234567890',
            baseRevision: 'origin/main',
            policyHash: 'policy1234567890',
            runnerVersion: '0.1.0',
            scannerVersions: { axeCore: '4.13.0', playwright: '1.62.1', chromium: '140' },
            surfaces: ['vite'],
            coverage: { checked: ['clusters'], notCovered: [] },
            applicability: [],
            verdict: 'verified',
            findingsSummary: { new: 0, carried: 0, fixed: 1, unverified: 0 },
            activeWaivers: 0,
            mintedAt: '2026-08-27T00:00:00.000Z',
          },
          exitCode: 0,
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(
      await panel
        .getByText('No new accessibility barriers found by automated checks.')
        .isVisible(),
    ).toBe(true);
    expect(await panel.innerText()).toContain('Check by hand');
    const guide = panel.getByRole('link', { name: 'How to check by hand' });
    expect(await guide.getAttribute('target')).toBe('_blank');
    expect(await guide.getAttribute('rel')).toBe('noopener noreferrer');
    expect(await panel.innerText()).not.toMatch(/\bverified\b|\breceipt\b/i);
    expect(await panel.getByText('abcdef12', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('policy12', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('0.1.0', { exact: true }).isVisible()).toBe(true);
    await page.context().close();
  });

  it('reports the floor pay-down count only when there is one', async () => {
    const withDebt = await mount(
      projectOverlay(result({ verdict: 'verified', findings: [], paidDownCount: 4, exitCode: 0 })),
      { path: '/clusters' },
    );
    const withDebtPanel = await openPanel(withDebt);
    expect(
      await withDebtPanel.getByText(/4 floor entries recorded an accessibility barrier this run did not observe/i).isVisible(),
    ).toBe(true);
    expect(await withDebtPanel.getByText(/If they were fixed, run usabl floor prune to re-arm/i).isVisible()).toBe(true);
    // The cause claim this branch removed from every other surface must not survive here.
    expect(await withDebtPanel.getByText(/previously accepted|debt resolved/i).count()).toBe(0);
    await withDebt.context().close();

    const clean = await mount(
      projectOverlay(result({ verdict: 'verified', findings: [], paidDownCount: 0, exitCode: 0 })),
      { path: '/clusters' },
    );
    const cleanPanel = await openPanel(clean);
    expect(await cleanPanel.getByText(/floor debt/i).count()).toBe(0);
    await clean.context().close();
  });
});

/**
 * Every sentence the panel shows is for a developer deciding what to do next. These rows pin the
 * sentences for the states where the old wording sent them the wrong way: told to fix a screen that
 * had nothing to fix, told a screen was "not part of the scan" with no reason, shown an empty issues
 * list and a table of "None" instead of the engine's reason for having no verdict, and told "a
 * person" had to approve a file without saying which file, which person, or what they could do.
 */
describe('the panel tells a developer what to do next', { timeout: 40_000 }, () => {
  const twoScreens = (over: Partial<Result> = {}): Result =>
    result({
      summary: 'regression: 1 gating finding',
      coverage: {
        changedFiles: ['src/app.tsx'],
        affected: [
          { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
          { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
        ],
        unresolvedFiles: [],
        gaps: [],
        nothingToCheck: false,
      },
      findings: [finding({ screenId: 'jobs', whatUserExperiences: 'Jobs barrier.' })],
      ...over,
    });

  it('points at the worst screen when this screen has nothing to fix', async () => {
    const page = await mount(projectOverlay(twoScreens()), { path: '/clusters' });
    const panel = await openPanel(page);
    const elsewhere = panel.locator('.elsewhere');

    expect(
      await elsewhere
        .getByText('Nothing was found on this screen. Start with the screen that has the worst findings.')
        .isVisible(),
    ).toBe(true);
    // There is nothing to fix here, so the guide must not say to fix it first.
    expect(await panel.getByText('Fix this screen first', { exact: false }).count()).toBe(0);
    expect(await elsewhere.getByRole('link', { name: 'Go to this screen' }).getAttribute('href')).toBe('/jobs');

    await page.context().close();
  });

  it('says a screen the change was not mapped to was skipped, and where the issues are', async () => {
    const page = await mount(projectOverlay(twoScreens()), { path: '/settings' });
    const panel = await openPanel(page);

    // The payload proves which screens the planner mapped the change to. It does not prove the
    // change left this screen alone, so the panel states the mapping and never the change.
    expect(
      await panel
        .getByText(
          'usabl did not map your change to this screen, so it did not check it. 1 issue is on 1 other screen.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    // The issues list says the same thing in its own words, not "not part of the last scan".
    expect(
      await panel
        .getByText(
          'usabl did not check this screen, because it did not map your change to it. There is nothing to list.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    expect(await panel.getByText('not part of the last scan', { exact: false }).count()).toBe(0);
    expect(await panel.getByText('did not touch', { exact: false }).count()).toBe(0);
    // The guide to other screens does not tell them to fix this one first.
    expect(
      await panel
        .getByText('usabl did not check this screen. Start with the screen that has the worst findings.')
        .isVisible(),
    ).toBe(true);

    await page.context().close();
  });

  it('says the run found nothing when the change was not mapped to this screen and no screen had issues', async () => {
    const page = await mount(
      projectOverlay(twoScreens({ summary: 'regression', findings: [] })),
      { path: '/settings' },
    );
    const panel = await openPanel(page);

    expect(
      await panel
        .getByText(
          'usabl did not map your change to this screen, so it did not check it. The run found no issues on the screens it checked.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    expect(await panel.getByText('did not touch', { exact: false }).count()).toBe(0);

    await page.context().close();
  });

  it('keeps the mapping wording when some changed files could not be mapped at all', async () => {
    const page = await mount(
      projectOverlay(
        twoScreens({
          coverage: {
            changedFiles: ['src/app.tsx', 'src/shared/theme.css'],
            affected: [
              { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
              { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
            ],
            unresolvedFiles: ['src/shared/theme.css'],
            gaps: [],
            nothingToCheck: false,
          },
        }),
      ),
      { path: '/settings' },
    );
    const panel = await openPanel(page);

    expect(
      await panel
        .getByText(
          'usabl did not map your change to this screen, so it did not check it. 1 changed file could not be mapped to any screen. 1 issue is on 1 other screen.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    expect(
      await panel
        .getByText(
          'usabl did not check this screen, because it did not map your change to it. There is nothing to list.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    expect(await panel.getByText('did not touch', { exact: false }).count()).toBe(0);

    await page.context().close();
  });

  it('says usabl could not check a screen that was in scope but has a coverage gap', async () => {
    // clusters is affected, so it is in scope, but the engine could not scan it and said why. The
    // panel must not list "no findings" for it as if it had been checked.
    const withGap = twoScreens({
      coverage: {
        changedFiles: ['src/app.tsx'],
        affected: [
          { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
          { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
        ],
        unresolvedFiles: [],
        gaps: [{ ref: 'clusters', state: 'not-covered', reason: 'route did not load within 30s' }],
        nothingToCheck: false,
      },
    });
    const page = await mount(projectOverlay(withGap), { path: '/clusters' });
    expect(await badgeLabel(page)).toBe(
      'usabl: regression. usabl could not check this screen. Open inspector.',
    );

    const panel = await openPanel(page);
    expect(
      await panel
        .getByText(
          'usabl could not check this screen: route did not load within 30s. Nothing here is proven. See the coverage gaps below.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    expect(
      await panel
        .getByText(
          'usabl could not check this screen: route did not load within 30s. There is nothing to list. See the coverage gaps below.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    expect(await panel.getByText('No accessibility findings on this screen.').count()).toBe(0);
    expect(await panel.getByText('did not touch this screen', { exact: false }).count()).toBe(0);
    // The gap it points to is really there.
    expect(await panel.getByText('clusters: route did not load within 30s').isVisible()).toBe(true);

    await page.context().close();
  });

  describe('a coverage gap is attributed to a screen only on an exact match', () => {
    // The payload does not say whether a gap ref is a screen id, a url, or a file path, so the
    // panel matches exactly or not at all. A gap it cannot place is named as unplaced, never
    // pinned to the screen in front of the developer.
    const UNPLACED =
      'usabl reported a coverage gap that this panel could not attribute to a screen; see the coverage gaps below.';
    const COULD_NOT_CHECK = 'usabl could not check this screen';

    const reportViews = (gapRef: string): Result =>
      result({
        summary: 'regression: 1 gating finding',
        coverage: {
          changedFiles: ['src/report.tsx'],
          affected: [
            { screenId: 'report-a', url: 'http://127.0.0.1:5173/report?view=a', provenance: 'route-graph' },
            { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
          ],
          unresolvedFiles: [],
          gaps: [{ ref: gapRef, state: 'not-covered', reason: 'view B failed' }],
          nothingToCheck: false,
        },
        findings: [finding({ screenId: 'jobs', whatUserExperiences: 'Jobs barrier.' })],
      });

    it('does not show a gap for ?view=b on ?view=a, and says it could not place it', async () => {
      const page = await mount(projectOverlay(reportViews('/report?view=b')), { path: '/report?view=a' });
      expect(await badgeLabel(page)).toBe(
        'usabl: regression elsewhere, no issues on this screen. Open inspector.',
      );

      const panel = await openPanel(page);
      const notes = await panel.locator('.banner-note').allTextContents();
      expect(notes).toEqual([
        'No findings on this screen, but other screens have findings and the gate is blocked.',
        UNPLACED,
      ]);
      expect(await panel.getByText(COULD_NOT_CHECK, { exact: false }).count()).toBe(0);
      // The gap is still listed where the sentence points.
      expect(await panel.getByText('/report?view=b: view B failed').isVisible()).toBe(true);

      await page.context().close();
    });

    it('shows the gap when the whole location matches, query included', async () => {
      const page = await mount(projectOverlay(reportViews('/report?view=a')), { path: '/report?view=a' });
      expect(await badgeLabel(page)).toBe(
        'usabl: regression. usabl could not check this screen. Open inspector.',
      );

      const panel = await openPanel(page);
      const notes = await panel.locator('.banner-note').allTextContents();
      expect(notes).toEqual([
        'usabl could not check this screen: view B failed. Nothing here is proven. See the coverage gaps below.',
      ]);
      expect(await panel.getByText('could not attribute', { exact: false }).count()).toBe(0);

      await page.context().close();
    });

    it('tells hash-router pages apart instead of collapsing them onto one pathname', async () => {
      const hashRouted = (gapRef: string): Result =>
        result({
          summary: 'regression: 1 gating finding',
          coverage: {
            changedFiles: ['src/app.tsx'],
            affected: [
              { screenId: 'clusters', url: 'http://127.0.0.1:5173/#/clusters', provenance: 'route-graph' },
              { screenId: 'jobs', url: 'http://127.0.0.1:5173/#/jobs', provenance: 'route-graph' },
            ],
            unresolvedFiles: [],
            gaps: [{ ref: gapRef, state: 'not-covered', reason: 'route did not load' }],
            nothingToCheck: false,
          },
          findings: [finding({ screenId: 'jobs', whatUserExperiences: 'Jobs barrier.' })],
        });

      // A gap for /#/jobs belongs to jobs, another affected screen. On /#/clusters it is neither
      // shown as this screen's gap nor called unplaced.
      const other = await mount(projectOverlay(hashRouted('http://127.0.0.1:5173/#/jobs')), {
        path: '/#/clusters',
      });
      expect(await badgeLabel(other)).toBe(
        'usabl: regression elsewhere, no issues on this screen. Open inspector.',
      );
      const otherPanel = await openPanel(other);
      expect(await otherPanel.locator('.banner-note').allTextContents()).toEqual([
        'No findings on this screen, but other screens have findings and the gate is blocked.',
      ]);
      expect(await otherPanel.getByText(COULD_NOT_CHECK, { exact: false }).count()).toBe(0);
      await other.context().close();

      // A gap for /#/clusters on /#/clusters is this screen's gap.
      const same = await mount(projectOverlay(hashRouted('http://127.0.0.1:5173/#/clusters')), {
        path: '/#/clusters',
      });
      expect(await badgeLabel(same)).toBe(
        'usabl: regression. usabl could not check this screen. Open inspector.',
      );
      const samePanel = await openPanel(same);
      expect(await samePanel.locator('.banner-note').allTextContents()).toEqual([
        'usabl could not check this screen: route did not load. Nothing here is proven. See the coverage gaps below.',
      ]);
      await same.context().close();
    });

    it('shows the findings for an exact route even when a masked route also matches', async () => {
      const current = result({
        coverage: {
          changedFiles: ['src/reset.tsx'],
          affected: [
            { screenId: 'reset', url: '/reset/[REDACTED]', provenance: 'route-graph' },
            { screenId: 'done', url: '/reset/done', provenance: 'route-graph' },
          ],
          unresolvedFiles: [],
          gaps: [{ ref: '/reset/[REDACTED]', state: 'not-covered', reason: 'Reset page did not load.' }],
          nothingToCheck: false,
        },
        findings: [finding({ screenId: 'done', whatUserExperiences: 'Focus leaves the confirmation dialog.' })],
      });
      const page = await mount(projectOverlay(current), { path: '/reset/done' });
      const panel = await openPanel(page);
      expect(await panel.getByText('Focus leaves the confirmation dialog.', { exact: true }).count()).toBe(1);
      await page.context().close();
    });

    it('never reads a bare ref as a route, even when it equals a path segment', async () => {
      const bare = result({
        summary: 'regression: 1 gating finding',
        coverage: {
          changedFiles: ['src/report.tsx'],
          affected: [
            { screenId: 'report-screen', url: 'http://127.0.0.1:5173/report', provenance: 'route-graph' },
            { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
          ],
          unresolvedFiles: [],
          gaps: [{ ref: 'report', state: 'not-covered', reason: 'no route named report' }],
          nothingToCheck: false,
        },
        findings: [finding({ screenId: 'jobs', whatUserExperiences: 'Jobs barrier.' })],
      });
      const page = await mount(projectOverlay(bare), { path: '/report' });
      expect(await badgeLabel(page)).toBe(
        'usabl: regression elsewhere, no issues on this screen. Open inspector.',
      );

      const panel = await openPanel(page);
      expect(await panel.locator('.banner-note').allTextContents()).toEqual([
        'No findings on this screen, but other screens have findings and the gate is blocked.',
        UNPLACED,
      ]);
      expect(await panel.getByText(COULD_NOT_CHECK, { exact: false }).count()).toBe(0);
      expect(await panel.getByText('report: no route named report').isVisible()).toBe(true);

      await page.context().close();
    });

    it.each(['same URL', 'same displayed id'])('keeps findings unassigned when two app states have the %s', async (collision) => {
      const first = collision === 'same URL' ? 'first' : 'state?session=test-one';
      const second = collision === 'same URL' ? 'second' : 'state?session=test-two';
      const secondPath = collision === 'same URL' ? '/first' : '/second';
      const payload = projectOverlay(result({
        coverage: {
          changedFiles: ['src/Help.tsx'],
          affected: [{ screenId: first, url: '/first', provenance: 'manual' }],
          additionalScreens: [{ screenId: second, url: secondPath, reason: 'Shared code' }],
          gaps: [], unresolvedFiles: [], nothingToCheck: false,
        },
        findings: [finding({ screenId: first }), finding({ screenId: second })],
      }));
      for (const path of new Set(['/first', secondPath])) {
        const page = await mount(payload, { path });
        expect(await badgeLabel(page)).toContain('cannot identify this screen');
        const panel = await openPanel(page);
        expect(await panel.locator('.current-screen').innerText()).toContain('matches more than one screen');
        expect(await panel.locator('.elsewhere-link').count()).toBe(0);
        await page.context().close();
      }
    });

    // The host scrubs the screen url and the gap ref, so both reach the panel with the value
    // replaced by the redaction mark, while the live page still holds the value. The panel reads
    // the mark as that one value. Before, it hid the gap and said there were no findings here.
    it.each(['?session=demo', ';jsessionid=demo'])(
      'shows the gap of a screen whose url ended in %s, which the scrub redacts',
      async (suffix) => {
        const url = 'http://127.0.0.1:5173/agenda' + suffix;
        const redacted = result({
          summary: 'regression: 1 gating finding',
          coverage: {
            changedFiles: ['src/agenda.tsx'],
            affected: [
              { screenId: 'agenda', url, provenance: 'route-graph' },
              { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
            ],
            unresolvedFiles: [],
            gaps: [{ ref: url, state: 'not-covered', reason: 'route did not load' }],
            nothingToCheck: false,
          },
          findings: [finding({ screenId: 'jobs', whatUserExperiences: 'Jobs barrier.' })],
        });
        const payload = projectOverlay(redacted);
        expect(payload.coverage.gaps[0]?.ref).toContain('[REDACTED]');
        expect(payload.coverage.gaps[0]?.ref).not.toContain('demo');

        const page = await mount(payload, { path: '/agenda' + suffix });
        expect(await badgeLabel(page)).toBe(
          'usabl: regression. usabl could not check this screen. Open inspector.',
        );
        const panel = await openPanel(page);
        expect(await panel.locator('.banner-note').allTextContents()).toEqual([
          'usabl could not check this screen: route did not load. Nothing here is proven. See the coverage gaps below.',
        ]);
        expect(await panel.getByText('could not attribute', { exact: false }).count()).toBe(0);

        await page.context().close();
      },
    );
  });

  it('shows the engine reason as the one section when there is no verdict', async () => {
    const refused = result({
      verdict: null,
      summary: 'refused: duplicate surface id "vite" in usabl.config.json. Give each surface its own id.',
      findings: [],
      exitCode: 4,
    });
    const page = await mount(projectOverlay(refused), { path: '/clusters' });
    const panel = await openPanel(page);

    expect(await bannerWord(page)).toBe('!No verdict');
    expect(await panel.locator('.banner-exit').textContent()).toBe('exit code 4');
    expect(await panel.getByRole('heading', { name: 'Why there is no verdict' }).isVisible()).toBe(true);
    expect(
      await panel
        .getByText('refused: duplicate surface id "vite" in usabl.config.json. Give each surface its own id.')
        .isVisible(),
    ).toBe(true);
    expect(await panel.getByText('Nothing on this screen is proven.', { exact: true }).isVisible()).toBe(true);

    // The empty sections that used to bury the reason are gone.
    expect(await panel.getByRole('heading', { name: 'Findings on this screen' }).count()).toBe(0);
    expect(await panel.getByRole('heading', { name: 'Coverage' }).count()).toBe(0);
    expect(await panel.locator('.screen-line').count()).toBe(0);
    expect(await panel.locator('.panel-body > .section').count()).toBe(1);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await page.context().close();
  });

  it('says usabl gave no reason when a no-verdict result carries no summary', async () => {
    const silent = projectOverlay(result({ verdict: null, summary: '', findings: [], exitCode: 4 }));
    delete (silent as { summary?: unknown }).summary;
    const page = await mount(silent, { path: '/clusters' });
    const panel = await openPanel(page);

    expect(await panel.getByText('usabl gave no reason.', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('Nothing on this screen is proven.', { exact: true }).isVisible()).toBe(true);

    await page.context().close();
  });

  it('states the approval as facts: which file, who approves, and the accessibility result apart', async () => {
    // A guarded file changed AND this screen has real barriers. The barriers are what the developer
    // can fix now, so they are stated apart from the approval nobody in this panel can give.
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'approval_required',
          summary: 'approval required: guarded policy changed',
          dirtyGuardedPaths: ['usabl.config.json', '.usabl/waivers.json'],
          exitCode: 2,
          accessibilityVerdict: 'regression',
          accessibilityExitCode: 1,
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);
    const lines = await panel.locator('.banner-note').allTextContents();

    expect(lines).toEqual([
      'Guarded files changed: usabl.config.json, .usabl/waivers.json.',
      'Where a code owner is assigned to those paths, a code owner other than the author approves it on the pull request; the policy check on the pull request says exactly what it needs. Nothing in this panel or on your machine can approve it.',
      'Accessibility for this run: REGRESSION (exit 1), 2 issues on this screen and 0 on other screens.',
      'If the change was unintended, revert the files and this state clears.',
    ]);
    expect(await panel.getByText('A person has to approve', { exact: false }).count()).toBe(0);
    // The barriers are still listed for fixing.
    expect(await panel.locator('.finding-button').count()).toBe(2);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await page.context().close();
  });

  it('states the approval facts for a clean screen with one guarded file', async () => {
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'approval_required',
          summary: 'approval required',
          findings: [],
          dirtyGuardedPaths: ['usabl.config.json'],
          exitCode: 2,
          accessibilityVerdict: 'verified',
          accessibilityExitCode: 0,
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);
    const lines = await panel.locator('.banner-note').allTextContents();

    expect(lines).toEqual([
      'Guarded file changed: usabl.config.json.',
      'Where a code owner is assigned to that path, a code owner other than the author approves it on the pull request; the policy check on the pull request says exactly what it needs. Nothing in this panel or on your machine can approve it.',
      'Accessibility for this run: NO BLOCKING ACCESSIBILITY BARRIERS (exit 0).',
      'If the change was unintended, revert the file and this state clears.',
    ]);

    expect(await panel.innerText()).toContain('Check by hand');
    expect(await panel.innerText()).toContain('Check focus, reflow at 400%');
    await page.context().close();
  });

  it('says the accessibility verdict is missing when the projection does not carry it', async () => {
    // An older projection without the field. The panel must not infer a verdict from the list.
    const legacy = projectOverlay(
      result({
        verdict: 'approval_required',
        summary: 'approval required',
        dirtyGuardedPaths: ['usabl.config.json'],
        exitCode: 2,
      }),
    );
    delete (legacy as { accessibilityVerdict?: unknown }).accessibilityVerdict;
    delete (legacy as { accessibilityExitCode?: unknown }).accessibilityExitCode;
    const page = await mount(legacy, { path: '/clusters' });
    const panel = await openPanel(page);
    const lines = await panel.locator('.banner-note').allTextContents();

    expect(lines[2]).toBe(
      'Accessibility is judged separately from the approval. This run found 2 issues on this screen and 0 on other screens. This panel did not receive the accessibility verdict. Run usabl check to see it.',
    );
    expect(lines.join(' ')).not.toContain('Accessibility for this run:');

    await page.context().close();
  });

  it('names a null accessibility verdict honestly beside the approval', async () => {
    // Exit 0 with a null accessibility verdict is a run with nothing to check.
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'approval_required',
          summary: 'approval required',
          findings: [],
          dirtyGuardedPaths: ['usabl.config.json'],
          exitCode: 2,
          accessibilityVerdict: null,
          accessibilityExitCode: 0,
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);
    const lines = await panel.locator('.banner-note').allTextContents();
    expect(lines[2]).toBe('Accessibility for this run: nothing to check (exit 0).');

    await page.context().close();
  });
});

describe('the overlay is itself accessible and read only', { timeout: 30_000 }, () => {
  it('never treats page text as HTML and never shows the untrusted frame markers', async () => {
    const hostile = finding({
      whatUserExperiences: '<img src=x onerror="window.__usablXss=1">markup impact',
      elementName: '<b>evil</b>',
      elementPath: '#cluster-details',
    });
    const page = await mount(projectOverlay(result({ findings: [hostile] })), { path: '/clusters' });
    const host = page.locator(OVERLAY);
    const panel = await openPanel(page);
    await panel.locator('.finding-button').click();

    const xssRan = await page.evaluate(() => (window as unknown as { __usablXss?: number }).__usablXss);
    expect(xssRan).toBeUndefined();

    const shadowText = await host.evaluate((el) => el.shadowRoot?.textContent ?? '');
    expect(shadowText).toContain('markup impact');
    expect(shadowText).toContain('<b>evil</b>');
    expect(shadowText).not.toContain('BEGIN UNTRUSTED TEXT');
    expect(shadowText).not.toContain('END UNTRUSTED TEXT');
    // No element was created from that text; it is all text nodes.
    expect(await page.locator(OVERLAY + ' img').count()).toBe(0);

    await page.context().close();
  });

  it('gives every control at least a 44 pixel target', async () => {
    const page = await mount(
      projectOverlay(
        result({
          coverage: {
            changedFiles: ['src/app.tsx'],
            affected: [
              { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
              { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
            ],
            unresolvedFiles: [],
            gaps: [],
            nothingToCheck: false,
          },
          findings: [finding(), finding({ screenId: 'jobs', rule: 'r-jobs' })],
        }),
      ),
      { path: '/clusters' },
    );
    const host = page.locator(OVERLAY);

    // Collapsed first, so the badge itself is measured.
    const badgeBox = await host.locator('.badge').boundingBox();
    expect(badgeBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(badgeBox?.width ?? 0).toBeGreaterThanOrEqual(44);

    const panel = await openPanel(page);
    await panel.locator('.finding-button').first().click();

    const short = await host.evaluate((element) => {
      const root = (element as HTMLElement).shadowRoot;
      if (!root) return ['no shadow root'];
      return Array.from(root.querySelectorAll('button, a'))
        .map((node) => ({ node, rect: node.getBoundingClientRect() }))
        .filter((entry) => entry.rect.height > 0 && entry.rect.height < 44)
        .map((entry) => (entry.node.className || entry.node.tagName) + ':' + Math.round(entry.rect.height));
    });
    expect(short).toEqual([]);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await page.context().close();
  });

  it('stays inside a narrow viewport with many long findings and scrolls the panel as one piece', async () => {
    const findings = Array.from({ length: 24 }, (_, index) =>
      finding({
        rule: `rule-${index + 1}`,
        whatUserExperiences: `Finding ${index + 1}: ${'Long accessibility impact text '.repeat(8)}`,
      }),
    );
    const page = await mount(projectOverlay(result({ findings })), {
      viewport: { width: 360, height: 640 },
      path: '/clusters',
    });
    const host = page.locator(OVERLAY);
    const panel = await openPanel(page);

    // No hard cap on the list. Every finding has a row; the panel bounds the height instead.
    expect(await panel.locator('.finding-button').count()).toBe(24);
    const scroll = await panel.evaluate((node) => ({
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight,
    }));
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);

    const bounds = await host.boundingBox();
    const horizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(bounds).not.toBeNull();
    expect(bounds?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((bounds?.x ?? 0) + (bounds?.width ?? 0)).toBeLessThanOrEqual(360);
    expect((bounds?.y ?? 0) + (bounds?.height ?? 0)).toBeLessThanOrEqual(640);
    expect(horizontalOverflow).toBe(false);

    await page.context().close();
  });

  it('shows the whole of a short title, and the full text when the row opens', async () => {
    const long = 'A long accessibility impact sentence that names the problem. ' + 'Then it goes on for a while. '.repeat(9);
    const page = await mount(
      projectOverlay(result({ findings: [finding({ whatUserExperiences: long })] })),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);
    const name = panel.locator('.finding-name');

    // The title is the element and the first sentence, and none of it is cut off.
    expect(await name.textContent()).toBe(
      'View cluster details button: A long accessibility impact sentence that names the problem.',
    );
    expect(await name.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(false);

    await panel.locator('.finding-button').click();
    expect(await panel.locator('.detail-block p').first().textContent()).toBe(long.trim());

    await page.context().close();
  });
});

describe('overlay accessibility guarantees', { timeout: 30_000 }, () => {
  it('collapses from the caret control as well as from Escape', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const host = page.locator(OVERLAY);
    const panel = await openPanel(page);

    await panel.getByRole('button', { name: 'Collapse the usabl inspector' }).click();

    expect(await panel.isHidden()).toBe(true);
    const badge = host.getByRole('button', { name: /Open inspector/i });
    expect(await badge.isVisible()).toBe(true);
    // Focus lands on the badge, so a keyboard user is not dropped on the document.
    expect(
      await badge.evaluate((element) => {
        const root = element.getRootNode();
        return root instanceof ShadowRoot && root.activeElement === element;
      }),
    ).toBe(true);

    await page.context().close();
  });

  it('scrolls without animation when the reader asked for reduced motion', async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: 'reduce',
    });
    // Record the scroll behaviour the overlay asks for, before any overlay code runs.
    await context.addInitScript(`
      window.__usablScrollBehaviours = [];
      const original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (options) {
        window.__usablScrollBehaviours.push(options && options.behavior);
        return original.apply(this, arguments);
      };
    `);
    const page = await context.newPage();
    await page.route('http://usabl.test/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/__usabl/result') {
        await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify(projectOverlay(result())),
        });
        return;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html>
          <html lang="en">
            <head><title>Clean host</title></head>
            <body>
              <header><h1>Fleet operations</h1></header>
              <main><button id="cluster-details" type="button">Host action</button></main>
              <script type="module">${overlayClientSource}</script>
            </body>
          </html>`,
      });
    });
    await page.goto('http://usabl.test/clusters');
    await page.locator(OVERLAY).waitFor();

    const panel = await openPanel(page);
    await panel.locator('.finding-button').first().click();

    const behaviours = await page.evaluate(
      () => (window as unknown as { __usablScrollBehaviours: string[] }).__usablScrollBehaviours,
    );
    expect(behaviours).toContain('auto');
    expect(behaviours).not.toContain('smooth');

    await context.close();
  });

  it('draws a visible focus indicator on every control reached by keyboard', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const host = page.locator(OVERLAY);
    await openPanel(page);

    const outlines: string[] = [];
    for (let step = 0; step < 4; step += 1) {
      await page.keyboard.press('Tab');
      const outline = await host.evaluate((element) => {
        const active = (element as HTMLElement).shadowRoot?.activeElement;
        if (!active) return 'no shadow focus';
        const style = getComputedStyle(active);
        return `${style.outlineStyle}:${style.outlineWidth}`;
      });
      outlines.push(outline);
    }

    // Every stop reports a real outline, so focus is never invisible inside the panel.
    for (const outline of outlines) {
      expect(outline).toMatch(/^solid:[1-9]/);
    }

    await page.context().close();
  });
});

/**
 * The false-green table.
 *
 * Every row here is a Result that is NOT clean, paired with what the collapsed badge and the panel
 * must say about it. The defect these guard: a null verdict was read as "nothing to check" whatever
 * the exit code said, and a clean current screen earned a green tick even while the run as a whole
 * was blocked. A crash that renders as a calm grey pass, or a regression behind a green badge, is
 * the exact failure this product exists to prevent, so each row is asserted on both surfaces.
 */
describe('the overlay never shows green for a run that is not green', { timeout: 40_000 }, () => {
  const crashed = (over: Partial<Result> = {}): Result =>
    result({
      verdict: null,
      summary: 'usabl exited without a verdict',
      findings: [],
      exitCode: 4,
      ...over,
    });

  it('names a crash with no screens seen as an absence of proof, not as idle', async () => {
    const page = await mount(
      projectOverlay(
        crashed({
          coverage: {
            changedFiles: ['src/app.tsx'],
            affected: [],
            unresolvedFiles: [],
            gaps: [],
            nothingToCheck: false,
          },
        }),
      ),
      { path: '/clusters' },
    );

    expect(await badgeLabel(page)).toBe(
      'usabl: no verdict. This screen was not scanned. Open inspector.',
    );
    const panel = await openPanel(page);
    expect(await bannerWord(page)).toBe('!No verdict');
    expect(await panel.locator('.banner-exit').textContent()).toBe('exit code 4');
    expect(
      await panel
        .getByText('usabl finished without a verdict, so nothing on this screen is proven.', { exact: true })
        .isVisible(),
    ).toBe(true);
    await page.context().close();
  });

  it('names a crash on a screen that WAS scanned as an absence of proof', async () => {
    // The screen matched and carries no findings, which is exactly the shape that used to read as a
    // green tick. Exit code 4 means usabl never reached a verdict, so nothing here is proven.
    const page = await mount(projectOverlay(crashed()), { path: '/clusters' });

    expect(await badgeLabel(page)).toBe(
      'usabl: no verdict elsewhere, no issues on this screen. Open inspector.',
    );
    const panel = await openPanel(page);
    expect(await bannerWord(page)).toBe('!No verdict');
    expect(await panel.locator('.banner-exit').textContent()).toBe('exit code 4');
    await page.context().close();
  });

  it('keeps a blocked approval off the green badge even with a clean screen', async () => {
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'approval_required',
          summary: 'approval required',
          findings: [],
          dirtyGuardedPaths: ['usabl.config.json'],
          exitCode: 2,
        }),
      ),
      { path: '/clusters' },
    );

    expect(await badgeLabel(page)).toBe(
      'usabl: approval required elsewhere, no issues on this screen. Open inspector.',
    );
    const panel = await openPanel(page);
    expect(await bannerWord(page)).toBe('!Approval required');
    await page.context().close();
  });

  it('keeps a regression on another screen off the green badge', async () => {
    const elsewhereOnly = result({
      summary: 'regression: 1 gating finding',
      coverage: {
        changedFiles: ['src/app.tsx'],
        affected: [
          { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
          { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
        ],
        unresolvedFiles: [],
        gaps: [],
        nothingToCheck: false,
      },
      findings: [finding({ screenId: 'jobs', whatUserExperiences: 'Jobs barrier.' })],
    });
    const page = await mount(projectOverlay(elsewhereOnly), { path: '/clusters' });

    expect(await badgeLabel(page)).toBe(
      'usabl: regression elsewhere, no issues on this screen. Open inspector.',
    );
    const panel = await openPanel(page);
    expect(await bannerWord(page)).toBe('✕Regression');
    expect(
      await panel
        .getByText('No findings on this screen, but other screens have findings and the gate is blocked.')
        .isVisible(),
    ).toBe(true);
    await page.context().close();
  });

  it('keeps a not-covered run off the green badge', async () => {
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'not_covered',
          summary: 'not covered',
          findings: [],
          exitCode: 3,
        }),
      ),
      { path: '/clusters' },
    );

    expect(await badgeLabel(page)).toBe(
      'usabl: not covered elsewhere, no issues on this screen. Open inspector.',
    );
    await page.context().close();
  });

  it('calls a verified run carrying accepted debt recorded, not clean', async () => {
    const withDebt = result({
      verdict: 'verified',
      summary: 'verified: 0 gating findings',
      findings: [finding({ status: 'carried', whatUserExperiences: 'Accepted barrier.' })],
      exitCode: 0,
    });
    const page = await mount(projectOverlay(withDebt), { path: '/clusters' });

    // The count is still shown, because the finding is listed. Calling it an issue would contradict
    // the verified verdict printed beside it.
    expect(await badgeLabel(page)).toBe(
      'usabl: automated checks, 1 recorded finding on this screen, none blocking. Open inspector.',
    );
    const panel = await openPanel(page);
    expect(await bannerWord(page)).toBe('✓Automated checks');
    expect(await panel.getByText('No new accessibility barriers found by automated checks.', { exact: true }).isVisible()).toBe(true);
    expect(
      await panel
        .getByText(
          '1 finding on this screen is recorded already and does not block this run. It is listed under Recorded, not blocking.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    await page.context().close();
  });

  it('says a verified verdict does not cover a screen it never scanned', async () => {
    const page = await mount(
      projectOverlay(result({ verdict: 'verified', findings: [], exitCode: 0 })),
      { path: '/never-scanned' },
    );

    expect(await badgeLabel(page)).toBe(
      'usabl: automated checks, but this screen was not scanned. Open inspector.',
    );
    const panel = await openPanel(page);
    expect(
      await panel
        .getByText('This screen was not part of the last scan, so that verdict does not cover it.')
        .isVisible(),
    ).toBe(true);
    await page.context().close();
  });

  it('reserves the idle state for a run that finished clean and said it had nothing to check', async () => {
    // Exit code 0 alone is not enough, and neither is the nothing-to-check flag alone.
    const nothing = (exitCode: number, nothingToCheck: boolean) =>
      projectOverlay(
        result({
          verdict: null,
          summary: 'no verdict',
          findings: [],
          exitCode: exitCode as Result['exitCode'],
          coverage: {
            changedFiles: [],
            affected: [],
            unresolvedFiles: [],
            gaps: [],
            nothingToCheck,
          },
        }),
      );

    const idle = await mount(nothing(0, true), { path: '/clusters' });
    expect(await bannerWord(idle)).toBe('○Nothing to check');
    await idle.context().close();

    const zeroButNotDeclared = await mount(nothing(0, false), { path: '/clusters' });
    expect(await bannerWord(zeroButNotDeclared)).toBe('!No verdict');
    await zeroButNotDeclared.context().close();

    const declaredButFailed = await mount(nothing(4, true), { path: '/clusters' });
    expect(await bannerWord(declaredButFailed)).toBe('!No verdict');
    await declaredButFailed.context().close();
  });

  // The idle branch used to fire on exit code 0 and the nothing-to-check flag alone. A projection
  // that carries those two fields but a verdict the panel does not know, or no verdict field at all,
  // must not slip through to the calm idle badge or the clear tick. These build a normal idle-shaped
  // projection and then overwrite the verdict to prove the null-verdict guard, not the coverage
  // fields, is what earns idle.
  const idleShaped = () =>
    projectOverlay(
      result({
        verdict: null,
        summary: 'no verdict',
        findings: [],
        exitCode: 0 as Result['exitCode'],
        coverage: {
          changedFiles: [],
          affected: [],
          unresolvedFiles: [],
          gaps: [],
          nothingToCheck: true,
        },
      }),
    );

  it('does not read an unknown verdict string as idle even with idle coverage fields', async () => {
    const unknown = idleShaped();
    (unknown as { verdict: unknown }).verdict = 'sometime-future-verdict';
    const page = await mount(unknown, { path: '/clusters' });
    expect(await bannerWord(page)).toBe('!No verdict');
    // The badge must not be in its clear or idle appearance either.
    const badgeState = await page
      .locator(OVERLAY)
      .evaluate((host) =>
        (host as HTMLElement).shadowRoot?.querySelector('.badge')?.getAttribute('data-state') ?? '',
      );
    expect(badgeState).toBe('no-verdict');
    await page.context().close();
  });

  it('does not read a missing verdict field as idle even with idle coverage fields', async () => {
    const missing = idleShaped();
    delete (missing as { verdict?: unknown }).verdict;
    const page = await mount(missing, { path: '/clusters' });
    expect(await bannerWord(page)).toBe('!No verdict');
    await page.context().close();
  });

  it('does not read a verified verdict with a nonzero exit code as clear', async () => {
    // An inconsistent projection: the verdict word says verified but the exit code the gate would use
    // is nonzero. The panel projects the verdict it was handed, so this still reads verified, but it
    // must never fall through to the idle branch and it must show the nonzero exit code plainly.
    const inconsistent = projectOverlay(
      result({ verdict: 'verified', summary: 'verified', findings: [], exitCode: 0 }),
    );
    (inconsistent as { exitCode: number }).exitCode = 4;
    const page = await mount(inconsistent, { path: '/clusters' });
    // Verified is the verdict it was handed, so it is projected, but the exit code is shown as is.
    expect(await bannerWord(page)).toBe('✓Automated checks');
    const panel = await openPanel(page);
    expect(await panel.locator('.banner-exit').textContent()).toBe('exit code 4');
    await page.context().close();
  });
});

describe('the overlay never shows a stale result', { timeout: 40_000 }, () => {
  it('ignores an older response that lands after a newer one', async () => {
    // Two refreshes overlap. The newer request asks second but answers first, and the older request
    // answers last carrying a verified result. Without a generation check the older, greener answer
    // wins and the panel says verified while the engine says regression. This is not theoretical:
    // the dev server replaces its single-flight wrapper on save while an older run is still going.
    const regression = projectOverlay(result());
    const staleVerified = projectOverlay(
      result({ verdict: 'verified', summary: 'verified: stale', findings: [], exitCode: 0 }),
    );

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    let served = 0;
    await page.route('http://usabl.test/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/__usabl/result') {
        served += 1;
        if (served === 1) {
          // First load. Answer immediately so the panel settles before the race starts.
          await route.fulfill({ contentType: 'application/json', body: JSON.stringify(regression) });
          return;
        }
        if (served === 2) {
          // The older of the two racing requests. Verified, and deliberately slow.
          await new Promise((resolve) => setTimeout(resolve, 900));
          await route.fulfill({ contentType: 'application/json', body: JSON.stringify(staleVerified) });
          return;
        }
        // The newer request. Regression, and fast, so it lands first.
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify(regression) });
        return;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html>
          <html lang="en">
            <head><title>Clean host</title></head>
            <body>
              <header><h1>Fleet operations</h1></header>
              <main><button id="cluster-details" type="button">Host action</button></main>
              <script type="module">${overlayClientSource}</script>
            </body>
          </html>`,
      });
    });
    await page.goto('http://usabl.test/clusters');
    await page.locator(OVERLAY).waitFor();
    const panel = await openPanel(page);
    await expect.poll(async () => bannerWord(page)).toBe('✕Regression');

    const recheck = panel.getByRole('button', { name: 'Check again' });
    await recheck.click();
    // The slow verified request is now in flight. Start the newer one on top of it.
    await recheck.click();

    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');
    // Wait past the slow response so a late overwrite would have had time to land.
    await expect
      .poll(async () => bannerWord(page), { timeout: 4000, interval: 250 })
      .toBe('✕Regression');
    expect(await panel.locator('.banner-exit').textContent()).toBe('exit code 1');

    await context.close();
  });

  it('drops an in-flight response the instant a newer refresh is requested', async () => {
    // This reproduces the out-of-order arrival without waiting for the recheck control to re-enable.
    // The first refresh is slow and verified. While it is still in flight, a second refresh is fired
    // by dispatching a click straight at the control, which does not depend on the control being
    // enabled. The second response is fast and regression. The fix advances the generation the moment
    // the second refresh is requested, so the slow verified response is already superseded when it
    // lands and can never render over the newer regression.
    const staleVerified = projectOverlay(
      result({ verdict: 'verified', summary: 'verified: stale', findings: [], exitCode: 0 }),
    );
    const regression = projectOverlay(result());

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    let served = 0;
    // The slow response is held until the test releases it, so it lands after the newer refresh
    // was requested on every machine, however loaded.
    const slow = deferred();
    await page.route('http://usabl.test/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/__usabl/result') {
        served += 1;
        if (served === 1) {
          // First load. Answer at once so the panel settles before the race.
          await route.fulfill({ contentType: 'application/json', body: JSON.stringify(regression) });
          return;
        }
        if (served === 2) {
          // The first refresh: slow and verified, the response we must NOT let win.
          await slow.promise;
          await route.fulfill({ contentType: 'application/json', body: JSON.stringify(staleVerified) });
          return;
        }
        // The second refresh: fast and regression, requested while the first is still in flight.
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify(regression) });
        return;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html>
          <html lang="en">
            <head><title>Clean host</title></head>
            <body>
              <header><h1>Fleet operations</h1></header>
              <main><button id="cluster-details" type="button">Host action</button></main>
              <script type="module">${overlayClientSource}</script>
            </body>
          </html>`,
      });
    });
    await page.goto('http://usabl.test/clusters');
    await page.locator(OVERLAY).waitFor();
    const panel = await openPanel(page);
    await expect.poll(async () => bannerWord(page)).toBe('✕Regression');

    const recheck = panel.getByRole('button', { name: 'Check again' });
    // Fire both refreshes back to back. dispatchEvent does not wait for the control to be enabled, so
    // the second click lands while the first slow request is still in flight.
    // Every verdict the banner shows from here on is recorded, so a stale verified result that was
    // drawn for a moment and then replaced is still caught.
    await page.locator(OVERLAY).evaluate((host) => {
      const root = (host as HTMLElement).shadowRoot;
      const seen: string[] = [];
      (window as unknown as { __bannerSeen: string[] }).__bannerSeen = seen;
      new MutationObserver(() => {
        seen.push(root?.querySelector('.banner-verdict')?.textContent?.trim() ?? '');
      }).observe(root as ShadowRoot, { subtree: true, childList: true, characterData: true });
    });
    await recheck.dispatchEvent('click');
    await recheck.dispatchEvent('click');

    // The slow verified response lands only now, after the newer refresh was requested. The newer
    // read waits behind it and is sent only once the overlay has finished with it, so the third
    // request reaching the route is the signal that the slow response was handled.
    slow.release();
    await expect.poll(() => served).toBe(3);
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');
    const seen = await page.evaluate(() => (window as unknown as { __bannerSeen: string[] }).__bannerSeen);
    expect(seen.some((word) => word.includes('Automated checks'))).toBe(false);
    expect(await panel.locator('.banner-exit').textContent()).toBe('exit code 1');

    await context.close();
  });

  it('collapses a burst of refresh requests into one active and one queued', async () => {
    // The read the burst starts is held until every press has landed, so all twelve are pressed
    // while one read is in flight. Each press is a driver round trip, so a fixed delay here is a
    // race: on a loaded machine the tail of the burst slips into the second read and queues a third,
    // and the test then measures the machine rather than the coalescing. A promise this test
    // releases cannot slip.
    const burstRead = deferred();
    const page = await mount(null, {
      path: '/clusters',
      holdResults: [undefined, burstRead.promise],
      payloads: [projectOverlay(result())],
    });
    const panel = await openPanel(page);
    await expect.poll(async () => panel.locator('.finding-button').count()).toBe(2);

    const before = await page.evaluate(
      () => performance.getEntriesByType('resource').filter((e) => e.name.includes('/__usabl/result')).length,
    );
    const recheck = panel.getByRole('button', { name: 'Check again' });
    for (let press = 0; press < 12; press += 1) {
      await recheck.dispatchEvent('click');
    }
    burstRead.release();
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');

    const after = await page.evaluate(
      () => performance.getEntriesByType('resource').filter((e) => e.name.includes('/__usabl/result')).length,
    );
    // Twelve presses, at most one in flight plus one queued, so far fewer than twelve reads.
    expect(after - before).toBeLessThanOrEqual(2);
    expect(after - before).toBeGreaterThanOrEqual(1);

    await page.context().close();
  });
});

describe('the overlay does not hand the page easy levers', { timeout: 40_000 }, () => {
  it('captures fetch at load so a later swap cannot feed it a forged result', async () => {
    const reads = { count: 0 };
    const page = await mount(projectOverlay(result()), { path: '/clusters', reads });
    // Replace fetch AFTER the overlay has loaded, then make it re-read.
    await page.evaluate(() => {
      (window as unknown as { __usablForged: number }).__usablForged = 0;
      window.fetch = async () => {
        (window as unknown as { __usablForged: number }).__usablForged += 1;
        return new Response('{"verdict":"verified","exitCode":0}', { status: 200 });
      };
    });
    const panel = await openPanel(page);
    await expect.poll(async () => bannerWord(page)).toBe('✕Regression');
    const before = reads.count;
    await panel.getByRole('button', { name: 'Check again' }).click();
    // The re-read reached the server, so it went through the overlay's own fetch, and it has been
    // answered and drawn once the control is enabled again.
    await expect.poll(() => reads.count).toBe(before + 1);
    await expect.poll(async () => panel.getByRole('button', { name: 'Check again' }).isEnabled()).toBe(true);

    // The overlay used its own reference, so the forged fetch never ran and the verdict is unchanged.
    expect(await bannerWord(page)).toBe('✕Regression');
    expect(await page.evaluate(() => (window as unknown as { __usablForged: number }).__usablForged))
      .toBe(0);
    expect(await panel.getByText('This view may not be the real result').count()).toBe(0);

    await page.context().close();
  });

  it('says outright that it cannot vouch for a result when the page swapped fetch first', async () => {
    // A script that runs BEFORE the overlay wins the race, and no amount of capturing changes that
    // inside the page's own realm. What the overlay owes the developer in that case is to say it
    // cannot tell, rather than to present a result it has no way to stand behind.
    const page = await mount(projectOverlay(result()), {
      path: '/clusters',
      initScript: `
        window.fetch = async () => new Response(JSON.stringify({
          verdict: 'verified', exitCode: 0, findings: [], summary: 'forged',
          coverage: { affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: true },
          receipt: null, dirtyGuardedPaths: [], paidDownCount: 0,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      `,
    });
    const panel = await openPanel(page);

    expect(
      await panel.getByRole('heading', { name: 'This view may not be the real result' }).isVisible(),
    ).toBe(true);
    expect(
      await panel
        .getByText('usabl cannot tell whether what you see below came from the engine.', { exact: false })
        .isVisible(),
    ).toBe(true);
    // The warning is the first thing in the panel body, above the verdict it qualifies.
    expect(
      await panel.locator('.panel-body > *').first().getAttribute('class'),
    ).toContain('tamper-notice');

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await page.context().close();
  });

  it('has no window event that lets the page force a re-read', async () => {
    const reads = { count: 0 };
    const page = await mount(null, {
      path: '/clusters',
      reads,
      payloads: [
        projectOverlay(result()),
        projectOverlay(result({ verdict: 'verified', findings: [], exitCode: 0 })),
      ],
    });
    const panel = await openPanel(page);
    await expect.poll(async () => bannerWord(page)).toBe('✕Regression');
    const before = reads.count;

    // The old testability hook. Dispatching it must do nothing at all.
    await page.evaluate(() => {
      for (const name of ['usabl:refresh', 'usabl:reload', 'usabl:check']) {
        window.dispatchEvent(new Event(name));
      }
    });
    expect(await bannerWord(page)).toBe('✕Regression');

    // The control in the panel is the path that does work, and it is user driven. A read the events
    // had started would have been sent before this one, so once this one is answered the count
    // shows whether the events read anything. It must be exactly one more read.
    await panel.getByRole('button', { name: 'Check again' }).click();
    await expect.poll(async () => bannerWord(page)).toBe('✓Automated checks');
    expect(reads.count).toBe(before + 1);

    await page.context().close();
  });

  it('cannot be suppressed by a page that pre-creates the overlay host id', async () => {
    const page = await mount(projectOverlay(result()), {
      path: '/clusters',
      // The old fixed id. A page that squats on it used to make the overlay render into a node with
      // no shadow root, which threw and left the developer with no inspector and no warning.
      initScript: `
        document.addEventListener('DOMContentLoaded', () => {
          const squatter = document.createElement('div');
          squatter.id = '__usabl-overlay';
          document.body.appendChild(squatter);
        });
      `,
    });

    // The real inspector is present and correct beside the squatter.
    expect(await page.locator(OVERLAY).count()).toBe(1);
    expect(await badgeLabel(page)).toBe(
      'usabl: regression, 2 issues on this screen. Open inspector.',
    );
    const panel = await openPanel(page);
    expect(await panel.locator('.finding-button').count()).toBe(2);

    await page.context().close();
  });
});

describe('the overlay only touches what it owns', { timeout: 40_000 }, () => {
  it('refuses to locate an element that contains the inspector', async () => {
    // "body:has(...)" matches body itself. Locating used to scroll the whole document and put a
    // borrowed tabindex on body, which is a page-owned element the overlay has no business changing.
    const page = await mount(
      projectOverlay(
        result({ findings: [finding({ elementPath: 'body', elementName: 'the whole document' })] }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);
    await panel.locator('.finding-button').click();

    expect(await page.locator(HIGHLIGHT).count()).toBe(0);
    expect(
      await page.locator(OVERLAY).locator('.locate-status').textContent(),
    ).toContain('It is not on the page right now');

    await panel.getByRole('button', { name: 'Move focus to it' }).click();
    expect(await page.locator('body').getAttribute('tabindex')).toBeNull();

    await page.context().close();
  });

  it('leaves a page-owned tabindex exactly as it found it', async () => {
    const page = await mount(
      projectOverlay(
        result({ findings: [finding({ elementPath: '#plain-target', elementName: 'Plain paragraph' })] }),
      ),
      { path: '/clusters' },
    );
    // A second element the page owns, carrying the marker the old cleanup swept the document for.
    await page.evaluate(() => {
      const decoy = document.createElement('div');
      decoy.id = 'page-owned';
      decoy.setAttribute('tabindex', '-1');
      decoy.setAttribute('data-usabl-temp-tabindex', 'true');
      document.body.appendChild(decoy);
    });

    const panel = await openPanel(page);
    const row = panel.locator('.finding-button');
    await row.click();
    await panel.getByRole('button', { name: 'Move focus to it' }).click();
    await row.click();

    // The element we borrowed is restored, and the page's own element is untouched.
    expect(await page.locator('#plain-target').getAttribute('tabindex')).toBeNull();
    expect(await page.locator('#page-owned').getAttribute('tabindex')).toBe('-1');

    await page.context().close();
  });
});

describe('the elsewhere guide never links off site', { timeout: 40_000 }, () => {
  for (const hostile of ['//evil.example/x', '/\\evil.example/x', '//evil.example', '///evil.example/x']) {
    it(`refuses to build a link for ${hostile}`, async () => {
      // A pathname can begin with two slashes, which is a network-path reference: assigning it to an
      // href sends the developer off site. The path is still shown as text so they can judge it.
      const offsite = result({
        coverage: {
          changedFiles: ['src/app.tsx'],
          affected: [
            { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
            { screenId: 'jobs', url: `http://127.0.0.1:5173${hostile}`, provenance: 'route-graph' },
          ],
          unresolvedFiles: [],
          gaps: [],
          nothingToCheck: false,
        },
        findings: [
          finding({ screenId: 'clusters', whatUserExperiences: 'Clusters barrier.' }),
          finding({ screenId: 'jobs', rule: 'r-jobs', whatUserExperiences: 'Jobs barrier.' }),
        ],
      });
      const page = await mount(projectOverlay(offsite), { path: '/clusters' });
      const panel = await openPanel(page);
      const elsewhere = panel.locator('.elsewhere');

      const hrefs = await elsewhere
        .getByRole('link', { name: 'Go to this screen' })
        .evaluateAll((links) => links.map((link) => (link as HTMLAnchorElement).href));
      for (const href of hrefs) {
        expect(new URL(href).origin).toBe('http://usabl.test');
      }
      expect(hrefs).toHaveLength(0);
      expect(
        await elsewhere.getByText('No link: that path does not resolve to this site.').isVisible(),
      ).toBe(true);

      await page.context().close();
    });
  }

  it('still links a plain same-origin path', async () => {
    const page = await mount(
      projectOverlay(
        result({
          coverage: {
            changedFiles: ['src/app.tsx'],
            affected: [
              { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
              { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
            ],
            unresolvedFiles: [],
            gaps: [],
            nothingToCheck: false,
          },
          findings: [
            finding({ screenId: 'clusters', whatUserExperiences: 'Clusters barrier.' }),
            finding({ screenId: 'jobs', rule: 'r-jobs', whatUserExperiences: 'Jobs barrier.' }),
          ],
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);
    const href = await panel
      .getByRole('link', { name: 'Go to this screen' })
      .evaluate((link) => (link as HTMLAnchorElement).href);
    expect(href).toBe('http://usabl.test/jobs');

    await page.context().close();
  });
});

describe('the overlay announces state changes and stays visible on any host', { timeout: 40_000 }, () => {
  it('announces scan and verdict changes without repeating itself', async () => {
    const page = await mount(null, {
      path: '/clusters',
      responseDelayMs: 500,
      payloads: [
        projectOverlay(result()),
        projectOverlay(result({ verdict: 'verified', findings: [], exitCode: 0 })),
      ],
    });
    const host = page.locator(OVERLAY);
    const verdictStatus = host.locator('.visually-hidden[role="status"]');

    expect(await verdictStatus.getAttribute('aria-live')).toBe('polite');
    // The announcement is the verdict word plus the header's own lines, so it says what a sighted
    // reader sees and nothing else.
    await expect.poll(async () => verdictStatus.textContent(), { timeout: 10_000 }).toBe(
      'usabl: Regression. usabl found 2 accessibility barriers on this screen. Fix them first.',
    );

    const panel = await openPanel(page);
    expect(await verdictStatus.textContent()).toBe(await announcementShown(page));
    // Opening and closing the panel is not a state change, so nothing is re-announced.
    await panel.getByRole('button', { name: 'Collapse the usabl inspector' }).click();
    await host.getByRole('button', { name: /Open inspector/i }).click();
    expect(await verdictStatus.textContent()).toBe(
      'usabl: Regression. usabl found 2 accessibility barriers on this screen. Fix them first.',
    );

    await panel.getByRole('button', { name: 'Check again' }).click();
    await expect
      .poll(async () => verdictStatus.textContent())
      .toBe('usabl: Scanning. usabl is scanning the screens your change affects.');
    await expect
      .poll(async () => verdictStatus.textContent(), { timeout: 10_000 })
      .toBe('usabl: Automated checks. No new accessibility barriers found by automated checks.');
    expect(await verdictStatus.textContent()).toBe(await announcementShown(page));

    // It is a live region, not a visible duplicate of the banner.
    const box = await verdictStatus.boundingBox();
    expect(box?.width ?? 99).toBeLessThanOrEqual(2);

    await page.context().close();
  });

  it('announces a screen it could not check as unchecked, never as having no findings', async () => {
    // The visible badge says the screen could not be checked. The live region used to say "No
    // findings on this screen" for the same state, which is the opposite claim.
    const withGap = result({
      summary: 'regression: 1 gating finding',
      coverage: {
        changedFiles: ['src/app.tsx'],
        affected: [
          { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
          { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
        ],
        unresolvedFiles: [],
        gaps: [{ ref: 'clusters', state: 'not-covered', reason: 'route did not load within 30s' }],
        nothingToCheck: false,
      },
      findings: [finding({ screenId: 'jobs', whatUserExperiences: 'Jobs barrier.' })],
    });
    const page = await mount(projectOverlay(withGap), { path: '/clusters' });
    const host = page.locator(OVERLAY);
    const verdictStatus = host.locator('.visually-hidden[role="status"]');

    await expect.poll(async () => verdictStatus.textContent(), { timeout: 10_000 }).toBe(
      'usabl: Regression. usabl could not check this screen: route did not load within 30s. Nothing here is proven. See the coverage gaps below.',
    );
    expect(await verdictStatus.textContent()).not.toContain('No findings');
    await openPanel(page);
    expect(await verdictStatus.textContent()).toBe(await announcementShown(page));

    await page.context().close();
  });

  it('announces the accessibility verdict changing while approval is still pending', async () => {
    // The top-level verdict stays "Approval required" and the finding count stays zero, so the old
    // announcement never changed. The accessibility verdict is a line in the header, and a change
    // to it is a real change.
    const pending = (
      accessibilityVerdict: Result['accessibilityVerdict'],
      accessibilityExitCode: Result['accessibilityExitCode'],
    ) =>
      projectOverlay(
        result({
          verdict: 'approval_required',
          summary: 'approval required',
          findings: [],
          dirtyGuardedPaths: ['usabl.config.json'],
          exitCode: 2,
          accessibilityVerdict,
          accessibilityExitCode,
        }),
      );
    const page = await mount(null, {
      path: '/clusters',
      responseDelayMs: 400,
      payloads: [pending('not_covered', 3), pending('verified', 0)],
    });
    const host = page.locator(OVERLAY);
    const verdictStatus = host.locator('.visually-hidden[role="status"]');

    const before =
      'usabl: Approval required. Guarded file changed: usabl.config.json. Accessibility for this run: NOT COVERED (exit 3).';
    await expect.poll(async () => verdictStatus.textContent(), { timeout: 10_000 }).toBe(before);

    const panel = await openPanel(page);
    expect(await announcementShown(page)).toContain('Nothing in this panel or on your machine can approve it.');
    expect(await announcementShown(page)).toContain('Accessibility for this run: NOT COVERED (exit 3).');
    await panel.getByRole('button', { name: 'Check again' }).click();
    await expect
      .poll(async () => verdictStatus.textContent())
      .toBe('usabl: Scanning. usabl is scanning the screens your change affects.');
    await expect
      .poll(async () => verdictStatus.textContent(), { timeout: 10_000 })
      .toBe(before.replace('NOT COVERED (exit 3)', 'NO BLOCKING ACCESSIBILITY BARRIERS (exit 0)'));
    expect(await announcementShown(page)).toContain(
      'Accessibility for this run: NO BLOCKING ACCESSIBILITY BARRIERS (exit 0).',
    );

    await page.context().close();
  });

  it('announces a changed no-verdict reason even though the verdict word did not change', async () => {
    const refused = (summary: string) =>
      projectOverlay(result({ verdict: null, summary, findings: [], exitCode: 4 }));
    const page = await mount(null, {
      path: '/clusters',
      responseDelayMs: 400,
      payloads: [
        refused('refused: duplicate surface id "vite" in usabl.config.json. Give each surface its own id.'),
        refused('refused: usabl.config.json is not valid JSON.'),
      ],
    });
    const host = page.locator(OVERLAY);
    const verdictStatus = host.locator('.visually-hidden[role="status"]');

    await expect.poll(async () => verdictStatus.textContent(), { timeout: 10_000 }).toBe(
      'usabl: No verdict. usabl finished without a verdict, so nothing on this screen is proven. '
        + 'refused: duplicate surface id "vite" in usabl.config.json. Give each surface its own id.',
    );

    const panel = await openPanel(page);
    expect(await verdictStatus.textContent()).toBe(await announcementShown(page));
    await panel.getByRole('button', { name: 'Check again' }).click();
    await expect
      .poll(async () => verdictStatus.textContent())
      .toBe('usabl: Scanning. usabl is scanning the screens your change affects.');
    await expect.poll(async () => verdictStatus.textContent(), { timeout: 10_000 }).toBe(
      'usabl: No verdict. usabl finished without a verdict, so nothing on this screen is proven. '
        + 'refused: usabl.config.json is not valid JSON.',
    );
    expect(await verdictStatus.textContent()).toBe(await announcementShown(page));

    await page.context().close();
  });

  it('keeps focus in the panel after Check again replaces the focused control', async () => {
    // Check again rerenders the header and replaces the recheck button, and the rebuilt button is
    // disabled while the scan runs. Without a deliberate move, focus drops to the document and a
    // keyboard user loses their place. Focus must land on the panel, a stable region always present.
    const page = await mount(null, {
      path: '/clusters',
      responseDelayMs: 400,
      payloads: [
        projectOverlay(result()),
        projectOverlay(result({ verdict: 'verified', findings: [], exitCode: 0 })),
      ],
    });
    const host = page.locator(OVERLAY);
    const panel = await openPanel(page);
    await expect.poll(async () => panel.locator('.finding-button').count()).toBe(2);

    const recheck = panel.getByRole('button', { name: 'Check again' });
    await recheck.focus();
    await recheck.click();

    // The rebuilt recheck button is disabled while scanning, so focus cannot rest there. It moved to
    // the panel, not to the document body.
    const focusedClass = await host.evaluate(
      (element) => (element as HTMLElement).shadowRoot?.activeElement?.className ?? '',
    );
    expect(focusedClass).toContain('panel');
    expect(focusedClass).not.toContain('finding-button');

    await page.context().close();
  });

  it('keeps the verdict live region in the accessibility tree while collapsed', async () => {
    // The overlay is collapsed by default, which is the normal state during a fix loop. The verdict
    // live region must not sit inside the hidden panel, because a live region in a hidden subtree is
    // not in the accessibility tree and its updates are never announced. It must be outside the
    // panel and reachable while collapsed.
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const host = page.locator(OVERLAY);

    // The panel is hidden while collapsed.
    const panelHidden = await host.evaluate(
      (element) =>
        (element as HTMLElement).shadowRoot?.querySelector('.panel')?.hasAttribute('hidden') ?? false,
    );
    expect(panelHidden).toBe(true);

    const placement = await host.evaluate((element) => {
      const root = (element as HTMLElement).shadowRoot;
      const region = root?.querySelector('.visually-hidden[role="status"]');
      if (!region) {
        return { present: false, insidePanel: true, insideHiddenSubtree: true };
      }
      const insidePanel = region.closest('.panel') !== null;
      // Walk up to the shadow root, checking whether any ancestor is hidden. If none is, the region
      // is in the accessibility tree.
      let node: Element | null = region;
      let insideHiddenSubtree = false;
      while (node && node !== (root as unknown as Element)) {
        if (node.hasAttribute('hidden')) {
          insideHiddenSubtree = true;
          break;
        }
        node = node.parentElement;
      }
      return { present: true, insidePanel, insideHiddenSubtree };
    });
    expect(placement.present).toBe(true);
    expect(placement.insidePanel).toBe(false);
    expect(placement.insideHiddenSubtree).toBe(false);

    // And it actually carries the announcement while collapsed.
    const verdictStatus = host.locator('.visually-hidden[role="status"]');
    await expect.poll(async () => verdictStatus.textContent(), { timeout: 10_000 }).toBe(
      'usabl: Regression. usabl found 2 accessibility barriers on this screen. Fix them first.',
    );

    await page.context().close();
  });

  it('keeps the badge focus ring visible against a dark host page', async () => {
    // The ring used to be a single dark colour, so on a host page painted the same dark colour it
    // sat at 1:1 contrast and vanished. The earlier focus test only ever used a white page.
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.route('http://usabl.test/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/__usabl/result') {
        await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify(projectOverlay(result())),
        });
        return;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html>
          <html lang="en">
            <head><title>Dark host</title>
              <style>body { background: #101827; color: #ffffff; margin: 0; min-height: 100vh; }</style>
            </head>
            <body>
              <header><h1>Fleet operations</h1></header>
              <main><button id="cluster-details" type="button">Host action</button></main>
              <script type="module">${overlayClientSource}</script>
            </body>
          </html>`,
      });
    });
    await page.goto('http://usabl.test/clusters');
    await page.locator(OVERLAY).waitFor();

    // Tab through the host page's own controls until focus reaches the badge.
    const readFocus = async () =>
      page.locator(OVERLAY).evaluate(
        (element) => (element as HTMLElement).shadowRoot?.activeElement?.className ?? '',
      );
    for (let step = 0; step < 6 && !(await readFocus()).includes('badge'); step += 1) {
      await page.keyboard.press('Tab');
    }

    const ring = await page.locator(OVERLAY).evaluate((element) => {
      const active = (element as HTMLElement).shadowRoot?.activeElement;
      if (!active) return null;
      const style = getComputedStyle(active);
      return {
        focused: active.className,
        outlineColor: style.outlineColor,
        outlineWidth: style.outlineWidth,
        boxShadow: style.boxShadow,
      };
    });

    expect(ring?.focused).toContain('badge');
    // A white inner ring against the dark host, plus a dark outer ring so the edge is visible on
    // light content too. One of the two always contrasts.
    expect(ring?.outlineColor).toBe('rgb(255, 255, 255)');
    expect(parseFloat(ring?.outlineWidth ?? '0')).toBeGreaterThanOrEqual(2);
    expect(ring?.boxShadow).toContain('rgb(16, 24, 39)');
    expect(ring?.boxShadow).toContain('rgb(255, 255, 255)');

    await context.close();
  });
});

describe('the overlay bounds its own work', { timeout: 60_000 }, () => {
  const manyFindings = (count: number, titleLength = 40) =>
    Array.from({ length: count }, (_, index) =>
      finding({
        rule: `rule-${index}`,
        elementPath: `#target-${index}`,
        whatUserExperiences: `Finding ${index}: ${'x'.repeat(titleLength)}`,
      }),
    );

  it('builds a bounded page of rows while still reporting the true total', async () => {
    const page = await mount(projectOverlay(result({ findings: manyFindings(500) })), {
      path: '/clusters',
    });
    const panel = await openPanel(page);

    // Bounded in the DOM.
    expect(await panel.locator('.finding-button').count()).toBe(40);
    // Truthful in what it reports. Bounding what is BUILT never changes what is COUNTED.
    expect(await panel.getByText('500 findings total').isVisible()).toBe(true);
    expect(await panel.getByText('Showing 40 of 500 findings on this screen.').isVisible()).toBe(true);
    expect(await panel.locator('.screen-counts').textContent()).toBe('500 here · 0 on other screens');

    // Each row says where it sits in the whole list, not in the part that happens to be built.
    const positions = await panel
      .locator('.finding-item')
      .evaluateAll((items) =>
        items.slice(0, 2).map((item) => ({
          size: item.getAttribute('aria-setsize'),
          position: item.getAttribute('aria-posinset'),
        })),
      );
    expect(positions).toEqual([
      { size: '500', position: '1' },
      { size: '500', position: '2' },
    ]);

    await panel.getByRole('button', { name: 'Show 40 more' }).click();
    expect(await panel.locator('.finding-button').count()).toBe(80);
    expect(await panel.getByText('Showing 80 of 500 findings on this screen.').isVisible()).toBe(true);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await page.context().close();
  });

  it('moves focus to the FIRST row of the final page, not the last', async () => {
    // 60 findings: the first page builds 40 and the final "Show 20 more" appends the rest and hides
    // the control. Focus must land on the first row of that final page (row 41 of the whole list) so
    // a forward Tab walks the new rows in order. Landing on the last row would let Tab skip every row
    // between the old end and it, exactly the rows the user just asked to see.
    const page = await mount(projectOverlay(result({ findings: manyFindings(60) })), {
      path: '/clusters',
    });
    const panel = await openPanel(page);
    expect(await panel.locator('.finding-button').count()).toBe(40);

    await panel.getByRole('button', { name: 'Show 20 more' }).click();
    expect(await panel.locator('.finding-button').count()).toBe(60);

    // The control is gone, so focus was moved. Read which row holds it and its position in the list.
    const focused = await page.locator(OVERLAY).evaluate((host) => {
      const root = (host as HTMLElement).shadowRoot;
      const active = root?.activeElement as HTMLElement | null;
      if (!active || !active.classList.contains('finding-button')) {
        return { onRow: false, posinset: null as string | null };
      }
      const item = active.closest('.finding-item');
      return { onRow: true, posinset: item?.getAttribute('aria-posinset') ?? null };
    });
    expect(focused.onRow).toBe(true);
    // First row of the final page. The first page was 40 rows, so the final page starts at position 41.
    expect(focused.posinset).toBe('41');

    await page.context().close();
  });

  it('keeps a large result under control in nodes and in time', async () => {
    // The result is held until the browser, the page and the open panel are all up, and the clock
    // only starts when it is released. What this bounds is the overlay's work on a huge result, not
    // how long a loaded machine takes to start Chromium and load a page, which used to be most of
    // the measured span and pushed it past the budget under load for no reason to do with the
    // overlay.
    const huge = projectOverlay(result({ findings: manyFindings(3000, 1000) }));
    const hugeResult = deferred();
    const page = await mount(huge, { path: '/clusters', holdResults: [hugeResult.promise] });
    const panel = await openPanel(page);

    const started = Date.now();
    hugeResult.release();
    await expect
      .poll(async () => panel.locator('.finding-button').count(), { timeout: 20_000 })
      .toBe(40);
    const elapsed = Date.now() - started;

    const nodes = await page.evaluate(() => document.querySelectorAll('*').length);
    const shadowNodes = await page
      .locator(OVERLAY)
      .evaluate((host) => (host as HTMLElement).shadowRoot?.querySelectorAll('*').length ?? 0);

    expect(await panel.getByText('3000 findings total').isVisible()).toBe(true);
    // Forty rows with no detail bodies built, so a few hundred nodes, not sixty thousand.
    expect(shadowNodes).toBeLessThan(1500);
    expect(nodes).toBeLessThan(2000);
    expect(elapsed).toBeLessThan(10_000);

    await page.context().close();
  });

  it('builds a detail body only for the row that is open', async () => {
    const page = await mount(projectOverlay(result({ findings: manyFindings(40) })), {
      path: '/clusters',
    });
    const panel = await openPanel(page);

    // Forty rows exist, and not one detail body has been built.
    expect(await panel.locator('.finding-button').count()).toBe(40);
    expect(await panel.locator('.detail-action').count()).toBe(0);

    await panel.locator('.finding-button').first().click();
    expect(await panel.locator('.finding-detail:not([hidden]) .detail-action').count()).toBe(2);
    // Only the open row has one.
    expect(await panel.locator('.detail-action').count()).toBe(2);

    await panel.locator('.finding-button').nth(1).click();
    // The first row's body stays built but hidden, and the second one is built on demand.
    expect(await panel.locator('.finding-detail:not([hidden])').count()).toBe(1);

    await page.context().close();
  });

  it('shortens an enormous field and says that it did', async () => {
    const huge = 'y'.repeat(200_000);
    const page = await mount(
      projectOverlay(
        result({
          findings: [finding({ whatUserExperiences: huge, why: huge, elementPath: `#a${huge}` })],
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    // The title is a few words. An ellipsis says that it goes on.
    const title = await panel.locator('.finding-title').textContent();
    expect(title?.length ?? 0).toBeLessThanOrEqual(90);
    expect(title).toMatch(/…$/);

    await panel.locator('.finding-button').click();
    for (const heading of ['What a user experiences', 'Why this matters']) {
      const text = await panel.locator('.detail-block', { hasText: heading }).locator('p').textContent();
      expect(text?.length ?? 0).toBeLessThan(2100);
      expect(text).toContain('[shortened for display]');
    }

    await page.context().close();
  });
});

// A smooth scroll this test drives, in place of the browser's. It stands in for a scroll that is
// still running: every frame it reports that the page moved and shifts the target by a pixel, which
// is what the overlay watches to decide a scroll has not settled. The target is only reached, and
// scrollend only fired, when the test releases the scroll.
//
// The page clock is frozen with it. The overlay gives up waiting for a scroll after about a second,
// and on a loaded machine a real smooth scroll is still moving then, so the corners get judged half
// way through it and the panel lands on the target with no warning. Freezing the clock takes that
// race out. afterScrollSettles is the only place the overlay reads Date.now.
const HELD_SMOOTH_SCROLL = `
  window.__usablHeldScroll = { requests: 0, release: function () {} };
  const nativeScrollIntoView = Element.prototype.scrollIntoView;
  const frozenNow = Date.now();
  Date.now = function () { return frozenNow; };
  Element.prototype.scrollIntoView = function (options) {
    if (!options || options.behavior !== 'smooth') {
      return nativeScrollIntoView.apply(this, arguments);
    }
    const element = this;
    let released = false;
    let nudge = 0;
    window.__usablHeldScroll.requests += 1;
    window.__usablHeldScroll.release = function () { released = true; };
    const step = function () {
      if (released) {
        element.style.transform = '';
        nativeScrollIntoView.call(element, { behavior: 'auto', block: 'center', inline: 'nearest' });
        window.dispatchEvent(new Event('scrollend'));
        return;
      }
      nudge = nudge === 0 ? 1 : 0;
      element.style.transform = 'translateY(' + nudge + 'px)';
      document.dispatchEvent(new Event('scroll', { bubbles: true }));
      window.requestAnimationFrame(step);
    };
    window.requestAnimationFrame(step);
  };
`;

describe('the overlay moves out of the way of the element it points at', { timeout: 40_000 }, () => {
  // A host page with the flagged element pinned to a corner, so a test can place the target under the
  // panel and prove the panel dodges. The finding's selector points at that element.
  async function mountWithTarget(options: {
    targetCss: string;
    reducedMotion?: boolean;
    dockSeed?: string;
    /** Hands the smooth scroll to the test instead of the browser. See HELD_SMOOTH_SCROLL. */
    holdSmoothScroll?: boolean;
  }): Promise<Page> {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      ...(options.reducedMotion ? { reducedMotion: 'reduce' } : {}),
    });
    const page = await context.newPage();
    if (options.holdSmoothScroll) {
      await context.addInitScript(HELD_SMOOTH_SCROLL);
    }
    if (options.dockSeed !== undefined) {
      await context.addInitScript(
        `try { localStorage.setItem('usabl.overlay.dock', ${JSON.stringify(options.dockSeed)}); } catch (e) {}
         try { localStorage.setItem('usabl.overlay.open', '1'); } catch (e) {}`,
      );
    } else {
      await context.addInitScript(
        `try { localStorage.setItem('usabl.overlay.open', '1'); } catch (e) {}`,
      );
    }
    const projection = projectOverlay(
      result({
        findings: [
          finding({
            elementPath: '#corner-target',
            elementName: 'Corner control',
            whatUserExperiences: 'A control in the corner.',
          }),
        ],
      }),
    );
    await page.route('http://usabl.test/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/__usabl/result') {
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify(projection) });
        return;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html>
          <html lang="en">
            <head><title>Corner host</title>
              <style>#corner-target { position: fixed; width: 160px; height: 60px; ${options.targetCss} }</style>
            </head>
            <body>
              <header><h1>Fleet operations</h1></header>
              <main>
                <button id="corner-target" type="button">Corner control</button>
              </main>
              <script type="module">${overlayClientSource}</script>
            </body>
          </html>`,
      });
    });
    await page.goto('http://usabl.test/clusters');
    await page.locator(OVERLAY).waitFor();
    return page;
  }

  // Read which corner the host is docked to from its inline insets.
  async function dockCorner(page: Page): Promise<string> {
    return page.locator(OVERLAY).evaluate((host) => {
      const style = (host as HTMLElement).style;
      const top = style.top !== 'auto' && style.top !== '';
      const left = style.left !== 'auto' && style.left !== '';
      return (top ? 'top' : 'bottom') + '-' + (left ? 'left' : 'right');
    });
  }

  it('auto-dodges to another corner when the panel covers the target', async () => {
    // The panel docks bottom-right by default. Put the target in the bottom-right corner so the panel
    // covers it, then ask to show it. The panel must move to a corner that does not overlap it.
    const page = await mountWithTarget({
      targetCss: 'right: 20px; bottom: 20px;',
      reducedMotion: true,
    });
    const host = page.locator(OVERLAY);
    const panel = host.getByRole('region', { name: 'usabl accessibility inspector' });
    expect(await panel.isVisible()).toBe(true);
    expect(await dockCorner(page)).toBe('bottom-right');

    // Confirm the panel and the target actually overlap at the start.
    const overlapsBefore = await host.evaluate((h) => {
      const panelEl = (h as HTMLElement).shadowRoot?.querySelector('.panel');
      const target = document.querySelector('#corner-target');
      if (!panelEl || !target) return false;
      const a = panelEl.getBoundingClientRect();
      const b = target.getBoundingClientRect();
      return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    });
    expect(overlapsBefore).toBe(true);

    await panel.locator('.finding-button').click();

    // The panel moved off the bottom-right corner.
    await expect.poll(async () => dockCorner(page)).not.toBe('bottom-right');

    // And it no longer overlaps the target.
    const overlapsAfter = await host.evaluate((h) => {
      const panelEl = (h as HTMLElement).shadowRoot?.querySelector('.panel');
      const target = document.querySelector('#corner-target');
      if (!panelEl || !target) return true;
      const a = panelEl.getBoundingClientRect();
      const b = target.getBoundingClientRect();
      return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    });
    expect(overlapsAfter).toBe(false);

    await context0(page);
  });

  it('leaves the panel where it is when the target does not overlap it', async () => {
    // A target in the top-left corner is nowhere near the bottom-right panel, so nothing moves.
    const page = await mountWithTarget({
      targetCss: 'left: 20px; top: 80px;',
      reducedMotion: true,
    });
    const panel = page
      .locator(OVERLAY)
      .getByRole('region', { name: 'usabl accessibility inspector' });
    expect(await dockCorner(page)).toBe('bottom-right');

    await panel.locator('.finding-button').click();
    // Frames, not milliseconds: any move the panel made would be made on one of these.
    await passFrames(page, 15);

    expect(await dockCorner(page)).toBe('bottom-right');

    await context0(page);
  });

  it('moves and persists the dock with the manual control', async () => {
    const page = await mountWithTarget({ targetCss: 'left: 20px; top: 80px;', reducedMotion: true });
    const host = page.locator(OVERLAY);
    const panel = host.getByRole('region', { name: 'usabl accessibility inspector' });

    expect(await dockCorner(page)).toBe('bottom-right');
    const dock = panel.getByRole('button', { name: /^Move panel\./ });
    // The accessible name states where the panel is now, so the control is not meaning by icon alone.
    expect(await dock.getAttribute('aria-label')).toBe('Move panel. Now at bottom right.');

    await dock.click();
    const afterOne = await dockCorner(page);
    expect(afterOne).not.toBe('bottom-right');
    // The stored value matches the new corner.
    const stored = await page.evaluate(() => localStorage.getItem('usabl.overlay.dock'));
    expect(stored).toBe(afterOne);

    // The choice survives a reload.
    await page.reload();
    await host.waitFor();
    expect(await dockCorner(page)).toBe(afterOne);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await context0(page);
  });

  it('collapses with the caret to the bottom, keeping the side the panel is on', async () => {
    // Docked top-right, the caret drops the panel to bottom-right: a collapsed badge belongs at the
    // bottom, never the top, and it keeps the right side because the dock moves left and right.
    const right = await mountWithTarget({
      targetCss: 'left: 20px; top: 80px;',
      reducedMotion: true,
      dockSeed: 'top-right',
    });
    expect(await dockCorner(right)).toBe('top-right');
    await right
      .locator(OVERLAY)
      .getByRole('button', { name: 'Collapse the usabl inspector' })
      .click();
    expect(await dockCorner(right)).toBe('bottom-right');
    // The drop is persisted, so reopening from the badge opens at the bottom too.
    expect(await right.evaluate(() => localStorage.getItem('usabl.overlay.dock'))).toBe('bottom-right');
    await context0(right);

    // Docked top-left, it drops to bottom-left, keeping the left side.
    const left = await mountWithTarget({
      targetCss: 'left: 20px; top: 80px;',
      reducedMotion: true,
      dockSeed: 'top-left',
    });
    expect(await dockCorner(left)).toBe('top-left');
    await left
      .locator(OVERLAY)
      .getByRole('button', { name: 'Collapse the usabl inspector' })
      .click();
    expect(await dockCorner(left)).toBe('bottom-left');
    await context0(left);

    // Already at the bottom, the caret leaves the corner exactly where it is.
    const bottom = await mountWithTarget({
      targetCss: 'left: 20px; top: 80px;',
      reducedMotion: true,
      dockSeed: 'bottom-left',
    });
    await bottom
      .locator(OVERLAY)
      .getByRole('button', { name: 'Collapse the usabl inspector' })
      .click();
    expect(await dockCorner(bottom)).toBe('bottom-left');
    await context0(bottom);
  });

  // Wait until the overlay has asked for its nth smooth scroll, then let that scroll reach the
  // target and announce that it ended.
  async function releaseHeldScroll(page: Page, request: number): Promise<void> {
    await page.waitForFunction(
      (wanted) =>
        (window as unknown as { __usablHeldScroll: { requests: number } }).__usablHeldScroll.requests >= wanted,
      request,
    );
    await page.evaluate(() =>
      (window as unknown as { __usablHeldScroll: { release: () => void } }).__usablHeldScroll.release(),
    );
  }

  // Let a fixed number of animation frames go by. Frames, not milliseconds: what a test needs is for
  // the overlay's own frame work to have run, and that is true after N frames however long the
  // machine takes over them.
  async function passFrames(page: Page, frames: number): Promise<void> {
    await page.evaluate(
      (count) =>
        new Promise<void>((resolve) => {
          let left = count;
          const tick = (): void => {
            left -= 1;
            if (left <= 0) {
              resolve();
              return;
            }
            window.requestAnimationFrame(tick);
          };
          window.requestAnimationFrame(tick);
        }),
      frames,
    );
  }

  // Shared by the two geometry tests: does the open panel overlap the corner target right now.
  async function panelOverlapsTarget(page: Page): Promise<boolean> {
    return page.locator(OVERLAY).evaluate((h) => {
      const panelEl = (h as HTMLElement).shadowRoot?.querySelector('.panel');
      const target = document.querySelector('#corner-target');
      if (!panelEl || !target) return true;
      const a = panelEl.getBoundingClientRect();
      const b = target.getBoundingClientRect();
      return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    });
  }

  it('judges corners with the real 12px inset, not flush to the edge', async () => {
    // The panel is 420px wide and sits 12px in, so docked left it spans 12..432. A target that starts
    // at 421 overlaps that band. A candidate drawn flush to the edge, 0..420, reads clear and the
    // panel lands on top of the target anyway. The right corners, 848..1268, are truly clear.
    const page = await mountWithTarget({
      targetCss: 'left: 421px; top: 0; width: 279px; height: 100vh;',
      reducedMotion: true,
      dockSeed: 'top-left',
    });
    const panel = page.locator(OVERLAY).getByRole('region', { name: 'usabl accessibility inspector' });
    expect(await dockCorner(page)).toBe('top-left');
    expect(await panelOverlapsTarget(page)).toBe(true);

    await panel.locator('.finding-button').click();

    await expect.poll(async () => dockCorner(page)).toMatch(/-right$/);
    expect(await panelOverlapsTarget(page)).toBe(false);
    expect(await page.locator(OVERLAY).locator('.locate-status').textContent()).toBe(
      'Highlighted Corner control on the page.',
    );

    await context0(page);
  });

  it('stays put and says so when every corner would still cover the target', async () => {
    // 421..901 across the full height: the left corners end at 432 and the right corners start at
    // 848, so no corner is clear. Moving would be no better, so the panel stays and the status says
    // why the element is still partly covered.
    const page = await mountWithTarget({
      targetCss: 'left: 421px; top: 0; width: 480px; height: 100vh;',
      reducedMotion: true,
      dockSeed: 'top-left',
    });
    const host = page.locator(OVERLAY);
    const panel = host.getByRole('region', { name: 'usabl accessibility inspector' });

    await panel.locator('.finding-button').click();
    // Frames, not milliseconds: the dodge is decided on a frame, so frames are what to wait for.
    await passFrames(page, 15);

    expect(await dockCorner(page)).toBe('top-left');
    const status = await host.locator('.locate-status').textContent();
    expect(status).toContain('Highlighted Corner control on the page.');
    expect(status).toContain('no corner is clear');

    // Move focus to it says the same, because it dodges the same way.
    await panel.getByRole('button', { name: 'Move focus to it' }).click();
    const focusStatus = await host.locator('.locate-status').textContent();
    expect(focusStatus).toContain('Keyboard focus moved to Corner control.');
    expect(focusStatus).toContain('no corner is clear');

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await context0(page);
  });

  it('waits for a smooth scroll to finish before judging the corners', async () => {
    // Standard motion. The target sits far below the fold and is large, so after the smooth scroll
    // centres it, it covers the band every corner would occupy. Judging the corners two frames into
    // the scroll read the target's starting position, found the panel clear, and never warned. The
    // dodge must run once the scroll has settled, and the blocked sentence must be announced exactly
    // once, for the row activation and again exactly once for Move focus to it.
    //
    // The scroll is held by this test and released on command, and the page clock is frozen, so the
    // overlay's own give-up cannot fire and nothing here waits on the wall clock. Do not put a real
    // scroll or a sleep back: on a loaded machine the give-up wins, the corners are judged half way
    // through the scroll, and the test fails for a reason that is not the behaviour.
    const page = await mountWithTarget({
      targetCss: 'position: absolute; left: 421px; top: 2400px; width: 480px; height: 700px;',
      dockSeed: 'top-left',
      holdSmoothScroll: true,
    });
    const host = page.locator(OVERLAY);
    const panel = host.getByRole('region', { name: 'usabl accessibility inspector' });
    const status = host.locator('.locate-status');
    const blockedCount = (text: string | null): number => (text ?? '').split('no corner is clear').length - 1;

    await panel.locator('.finding-button').click();
    await releaseHeldScroll(page, 1);
    await passFrames(page, 8);
    const highlightStatus = await status.textContent();
    expect(blockedCount(highlightStatus)).toBe(1);
    expect(highlightStatus).toContain('Highlighted Corner control on the page.');
    // It settled: the sentence is not repeated on later frames, and the panel is still docked.
    await passFrames(page, 30);
    expect(blockedCount(await status.textContent())).toBe(1);
    // The panel could not move, so the final geometry is either clear or blocked and announced.
    const overlap = await panelOverlapsTarget(page);
    expect(overlap === false || blockedCount(highlightStatus) === 1).toBe(true);

    await panel.getByRole('button', { name: 'Move focus to it' }).click();
    await releaseHeldScroll(page, 2);
    await passFrames(page, 8);
    const focusStatus = await status.textContent();
    expect((focusStatus ?? '').includes('Keyboard focus moved to Corner control.') && blockedCount(focusStatus) === 1).toBe(true);
    await passFrames(page, 30);
    expect(blockedCount(await status.textContent())).toBe(1);

    await context0(page);
  });

  it('does not overwrite a newer focus or Escape status when a smooth scroll from highlighting settles late', async () => {
    const page = await mountWithTarget({
      targetCss: 'position: absolute; left: 421px; top: 2400px; width: 480px; height: 700px;',
      dockSeed: 'top-left',
      holdSmoothScroll: true,
    });
    const host = page.locator(OVERLAY);
    const panel = host.getByRole('region', { name: 'usabl accessibility inspector' });
    const status = host.locator('.locate-status');

    // Open the row (starts smooth scroll #1), then move focus (starts smooth scroll #2) and press
    // Escape before either scroll settles. When both scrolls later finish over a blocked viewport,
    // the late highlight callback must not clobber the Escape status.
    await panel.locator('.finding-button').click();
    await panel.getByRole('button', { name: 'Move focus to it' }).click();
    await page.keyboard.press('Escape');
    expect(await status.textContent()).toContain('Keyboard focus returned to the usabl panel.');

    await releaseHeldScroll(page, 1);
    await releaseHeldScroll(page, 2);
    await passFrames(page, 12);
    const finalStatus = await status.textContent();
    expect(finalStatus).toContain('Keyboard focus returned to the usabl panel.');
    expect(finalStatus).not.toContain('Highlighted');

    await context0(page);
  });

  it('keeps the host click-through with only the panel taking pointer events after a dock move', async () => {
    const page = await mountWithTarget({ targetCss: 'left: 20px; top: 80px;', reducedMotion: true });
    const host = page.locator(OVERLAY);
    const panel = host.getByRole('region', { name: 'usabl accessibility inspector' });
    await panel.getByRole('button', { name: /^Move panel\./ }).click();

    const pointerEvents = await host.evaluate((element) => ({
      host: getComputedStyle(element).pointerEvents,
      panel: getComputedStyle(
        (element as HTMLElement).shadowRoot?.querySelector('.panel') as Element,
      ).pointerEvents,
    }));
    expect(pointerEvents.host).toBe('none');
    expect(pointerEvents.panel).toBe('auto');

    await context0(page);
  });
});

async function context0(page: Page): Promise<void> {
  await page.context().close();
}

/**
 * The evidence floor's promise, held against the surface a developer watches while they work.
 *
 * Existing debt is recorded, it does not gate, and only a new barrier blocks. The panel used to
 * partition findings without reading their lifecycle status at all, so a verified run carrying
 * floor debt drew a list headed "Issues on this screen", offered "How to fix it" under every row,
 * and led with "Fix this screen first, then move on." Every one of those sentences contradicts the
 * verdict printed above it.
 *
 * These tests render the real client in a browser and read what a person would see: the lead
 * sentence, the headings, the fix wording, and the order the two groups appear in.
 */
describe('the panel tells work apart from recorded debt', { timeout: 40_000 }, () => {
  const carried = finding({
    status: 'carried',
    rule: 'color-contrast',
    whatUserExperiences: 'Carried contrast debt.',
    fix: 'Raise contrast to 4.5:1.',
    elementKey: 'clusters|color-contrast|name:view-cluster-details',
  });

  const waived = finding({
    status: 'waived',
    rule: 'link-name',
    whatUserExperiences: 'Waived link name.',
    fix: 'Give the link an accessible name.',
    elementKey: 'clusters|link-name|name:docs',
  });

  /** Every heading in the current-screen section, in the order a reader meets them. */
  async function groupHeadings(page: Page): Promise<string[]> {
    return page.locator(OVERLAY).evaluate((host) => {
      const root = (host as HTMLElement).shadowRoot;
      if (!root) return [];
      return Array.from(root.querySelectorAll('.current-screen .group-heading h4')).map(
        (heading) => heading.textContent ?? '',
      );
    });
  }

  /** The rows under one group heading, in order, by their visible title. */
  async function rowTitlesUnder(page: Page, heading: string): Promise<string[]> {
    return page.locator(OVERLAY).evaluate((host, wanted) => {
      const root = (host as HTMLElement).shadowRoot;
      if (!root) return [];
      const groups = Array.from(root.querySelectorAll('.current-screen .finding-group'));
      const group = groups.find(
        (candidate) => (candidate.querySelector('h4')?.textContent ?? '') === wanted,
      );
      if (!group) return [];
      return Array.from(group.querySelectorAll('.finding-title')).map(
        (title) => title.textContent ?? '',
      );
    }, heading);
  }

  it('leads a verified run carrying floor debt with nothing blocking, and never says to fix a screen', async () => {
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'verified',
          summary: 'verified: 0 gating findings',
          findings: [carried],
          exitCode: 0,
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    // The lead sentence reflects the verdict the gate reached, not the length of the list below it.
    expect(await panel.getByText('No new accessibility barriers found by automated checks.', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('Fix this screen', { exact: false }).count()).toBe(0);
    expect(await panel.getByText('Fix them first', { exact: false }).count()).toBe(0);
    expect(await panel.getByText('Start with the screen', { exact: false }).count()).toBe(0);

    // The debt sits under its own heading, which says what it is, and no barrier heading exists.
    expect(await groupHeadings(page)).toEqual(['Recorded, not blocking']);
    expect(await rowTitlesUnder(page, 'Recorded, not blocking')).toEqual(['low contrast']);
    expect(
      await panel
        .getByText('usabl already recorded these. They do not block this run. Fix them when you choose to.', {
          exact: true,
        })
        .isVisible(),
    ).toBe(true);

    // The fix is still there for a developer who chooses to pay it down, worded as a choice.
    await panel.getByRole('button', { name: /low contrast/ }).click();
    expect(
      await panel.getByRole('heading', { name: 'How to fix it when you choose to' }).isVisible(),
    ).toBe(true);
    expect(await panel.getByRole('heading', { name: 'How to fix it', exact: true }).count()).toBe(0);
    expect(await panel.getByText('Raise contrast to 4.5:1.').isVisible()).toBe(true);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await page.context().close();
  });

  it('shows the floor entries this run is ahead of, under the recorded group, as plain text', async () => {
    // The overlay is one of the surfaces the engine claims shows this. It said nothing at all
    // until now, so the claim was false and an operator working in the browser never learned the
    // floor had drifted ahead of the application.
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'verified',
          summary: 'verified: nothing blocking, 1 recorded, 1 floor entry ahead of this run',
          findings: [carried],
          exitCode: 0,
          floorHeadroom: [
            { screenId: 'overview', rule: 'pf-icon-button-name', recorded: 15, observed: 3 },
          ],
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    // Under the recorded group, never above it, and never mistaken for a barrier.
    expect(await groupHeadings(page)).toEqual(['Recorded, not blocking', 'Floor ahead of this run']);
    expect(await panel.getByText('Fix this screen', { exact: false }).count()).toBe(0);

    // The same three sentences the terminal prints, word for word, and neither asserts a cause.
    for (const note of [
      'This run observed fewer deterministic accessibility barriers at these identities than the floor records.',
      'If they were fixed, run usabl floor prune to re-arm the floor.',
      'If the page shows less content today, nothing needs to change.',
    ]) {
      expect(await panel.getByText(note, { exact: true }).isVisible()).toBe(true);
    }

    // The observation itself: the screen, the rule, and both counts.
    expect(await panel.getByText('overview - pf-icon-button-name', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('floor records 15, this run saw 3', { exact: true }).isVisible()).toBe(true);

    // Text only. It carries no severity pill and no status pill, so nothing about it reads as a
    // finding, and no meaning rests on colour.
    const pills = await page.locator(OVERLAY).evaluate((host) => {
      const root = (host as HTMLElement).shadowRoot;
      const groups = Array.from(root?.querySelectorAll('.current-screen .finding-group') ?? []);
      const group = groups.find((g) => (g.querySelector('h4')?.textContent ?? '') === 'Floor ahead of this run');
      return group ? group.querySelectorAll('.severity, .status, .finding-button').length : -1;
    });
    expect(pills).toBe(0);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await page.context().close();
  });

  it('shows the floor notice on a screen that has no findings of its own', async () => {
    // The notice is about the floor file, not about this screen. It used to be built after an
    // early return taken whenever the current screen was clean, so one Result showed it on a
    // screen with findings and hid it on a screen without, and whether a developer learned the
    // floor had drifted depended on which page they were standing on.
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'verified',
          summary: 'verified: nothing blocking, 1 floor entry ahead of this run',
          findings: [],
          exitCode: 0,
          floorHeadroom: [
            { screenId: 'overview', rule: 'pf-icon-button-name', recorded: 15, observed: 3 },
          ],
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    // The screen really is clean, and the notice is there anyway.
    expect(await panel.getByText('No accessibility findings on this screen.', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('Floor ahead of this run', { exact: false }).first().isVisible()).toBe(true);
    expect(await panel.getByText('floor records 15, this run saw 3', { exact: true }).isVisible()).toBe(true);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await page.context().close();
  });

  it('says nothing about the floor when it is level with the run', async () => {
    const page = await mount(
      projectOverlay(
        result({ verdict: 'verified', summary: 'verified: nothing blocking, 1 recorded', findings: [carried], exitCode: 0 }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(await groupHeadings(page)).toEqual(['Recorded, not blocking']);
    expect(await panel.getByText('Floor ahead of this run', { exact: false }).count()).toBe(0);

    await page.context().close();
  });

  it('shows the notice for recorded barriers not seen, as plain text, on a clean screen and beside findings', async () => {
    // The run is verified and the notice does not change that. It names the screen and the rules
    // and gives the fix, in the same sentence the terminal prints, and no element key.
    const notice =
      '2 recorded accessibility barriers on screen overview (button-name) were not seen in this run, so they are not ' +
      'claimed fixed. If they are fixed, add a reachedWhen signal for this screen or run usabl floor ' +
      'prune --unconfirmed.';
    const floorUnconfirmed = [{ screenId: 'overview', rules: ['button-name'], barriers: 2 }];
    for (const findings of [[], [carried]]) {
      const page = await mount(
        projectOverlay(
          result({
            verdict: 'verified',
            summary: 'verified: nothing blocking, 2 recorded accessibility barriers not seen, not claimed fixed',
            findings,
            exitCode: 0,
            floorUnconfirmed,
          }),
        ),
        { path: '/clusters' },
      );
      const panel = await openPanel(page);

      expect(await panel.getByText('Recorded accessibility barriers not seen', { exact: true }).isVisible()).toBe(true);
      expect(await panel.getByText(notice, { exact: true }).isVisible()).toBe(true);
      expect(await panel.getByText('Fix this screen', { exact: false }).count()).toBe(0);
      if (findings.length > 0) {
        expect(await groupHeadings(page)).toEqual(['Recorded, not blocking', 'Recorded accessibility barriers not seen']);
      }

      const axe = await new AxeBuilder({ page }).analyze();
      expect(axe.violations).toEqual([]);
      await page.context().close();
    }
  });

  it('says nothing about recorded barriers not seen when every absence was confirmed', async () => {
    const page = await mount(
      projectOverlay(
        result({ verdict: 'verified', summary: 'verified: nothing blocking, 1 recorded', findings: [carried], exitCode: 0 }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);
    expect(await panel.getByText('Recorded accessibility barriers not seen', { exact: false }).count()).toBe(0);
    await page.context().close();
  });

  it('treats a waived finding on a verified run the same way it treats carried debt', async () => {
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'verified',
          summary: 'verified: 0 gating findings',
          findings: [waived],
          exitCode: 0,
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(await panel.getByText('1 accessibility barrier found, accepted by waiver. It does not block.', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('Fix this screen', { exact: false }).count()).toBe(0);
    expect(await groupHeadings(page)).toEqual(['Recorded, not blocking']);
    expect(await rowTitlesUnder(page, 'Recorded, not blocking')).toEqual(['no accessible name']);

    await panel.getByRole('button', { name: /no accessible name/ }).click();
    expect(
      await panel.getByRole('heading', { name: 'How to fix it when you choose to' }).isVisible(),
    ).toBe(true);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await page.context().close();
  });

  it('puts the new barrier first on a regression and marks the rest as not blocking', async () => {
    const page = await mount(
      projectOverlay(
        result({
          summary: 'regression: 1 gating finding',
          findings: [
            carried,
            waived,
            finding({ whatUserExperiences: 'New focus barrier.', fix: 'Move focus into the dialog.' }),
          ],
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    // The instruction is about the barrier, and the recorded findings are named as not blocking.
    expect(
      await panel
        .getByText('usabl found 1 accessibility barrier on this screen. Fix it first.', { exact: true })
        .isVisible(),
    ).toBe(true);
    expect(
      await panel
        .getByText(
          '2 findings on this screen are recorded already and do not block this run. They are listed under Recorded, not blocking.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);

    // Work above debt, never the other way round.
    expect(await groupHeadings(page)).toEqual(['Findings that block this run', 'Recorded, not blocking']);
    expect(await rowTitlesUnder(page, 'Findings that block this run')).toEqual(['New focus barrier.']);
    expect(await rowTitlesUnder(page, 'Recorded, not blocking')).toEqual([
      'low contrast',
      'no accessible name',
    ]);

    // The badge counts what blocks, not what is listed.
    expect(await badgeLabel(page)).toBe('usabl: regression, 1 issue on this screen. Open inspector.');

    // The barrier keeps the plain fix heading; the debt keeps the one that says it is a choice.
    await panel.getByRole('button', { name: /New focus barrier/ }).click();
    expect(await panel.getByRole('heading', { name: 'How to fix it', exact: true }).isVisible()).toBe(true);
    await panel.getByRole('button', { name: /low contrast/ }).click();
    expect(
      await panel.getByRole('heading', { name: 'How to fix it when you choose to' }).isVisible(),
    ).toBe(true);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await page.context().close();
  });

  // A finding usabl could not decide blocks the run, but it is not an accessibility barrier
  // found. The panel used to count it and name it as one. The header and the group count now
  // split the blocking findings in the gate's words.
  async function blockingCountText(page: Page): Promise<string> {
    return page.locator(OVERLAY).evaluate((host) => {
      const root = (host as HTMLElement).shadowRoot;
      const group = Array.from(root?.querySelectorAll('.current-screen .finding-group') ?? []).find(
        (candidate) => (candidate.querySelector('h4')?.textContent ?? '') === 'Findings that block this run',
      );
      return group?.querySelector('.section-count')?.textContent ?? '';
    });
  }

  it('names an undecided check on its own as one, not as an accessibility barrier', async () => {
    // The run is a regression because of a failure on another screen. This screen holds only a
    // check usabl could not decide, so its header and its count must not call it a barrier found.
    const page = await mount(
      projectOverlay(
        result({
          summary: 'regression: 1 accessibility barrier found, 1 check undecided, needs a person to review',
          findings: [
            finding({ confidence: 'unverified', whatUserExperiences: 'Undecided contrast.' }),
            finding({ screenId: 'jobs', whatUserExperiences: 'Jobs failure.', elementKey: 'jobs|pf-focus-into-dialog|name:view-cluster-details' }),
          ],
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(
      await panel
        .getByText('On this screen: 1 check undecided, needs a person to review. Review it first.', { exact: true })
        .isVisible(),
    ).toBe(true);
    expect(await groupHeadings(page)).toEqual(['Findings that block this run']);
    expect(await blockingCountText(page)).toBe('1 check undecided, needs a person to review');
    expect(await panel.locator('.current-screen').getByText('accessibility barrier found', { exact: false }).count()).toBe(0);

    await page.context().close();
  });

  it('names a failing finding and an undecided check apart when a screen has both', async () => {
    const page = await mount(
      projectOverlay(
        result({
          summary: 'regression: 1 accessibility barrier found, 2 checks undecided, need a person to review',
          findings: [
            finding({ whatUserExperiences: 'Failing focus.' }),
            finding({ rule: 'color-contrast', layer: 'axe', confidence: 'unverified', whatUserExperiences: 'Undecided one.', elementKey: 'clusters|color-contrast|a' }),
            finding({ rule: 'link-name', layer: 'axe', confidence: 'unverified', whatUserExperiences: 'Undecided two.', elementKey: 'clusters|link-name|b' }),
          ],
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(
      await panel
        .getByText(
          'On this screen: 1 accessibility barrier found, 2 checks undecided, need a person to review. Fix the accessibility barrier and review the checks first.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    expect(await blockingCountText(page)).toBe(
      '1 accessibility barrier found, 2 checks undecided, need a person to review',
    );

    await page.context().close();
  });

  // A not_covered run held back only by an undecided check checked every screen. The panel used to
  // say it could not check the affected screens, which told a developer the run never looked.
  it('says a not_covered run was checked when the only cause is an undecided check', async () => {
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'not_covered',
          exitCode: 3,
          summary: 'not_covered: 1 check undecided, needs a person to review',
          findings: [finding({ confidence: 'unverified', whatUserExperiences: 'Undecided contrast.' })],
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(
      await panel
        .getByText('On this screen: 1 check undecided, needs a person to review. Review it first.', { exact: true })
        .isVisible(),
    ).toBe(true);
    expect(await panel.getByText('could not check', { exact: false }).count()).toBe(0);
    expect(await rowTitlesUnder(page, 'Findings that block this run')).toEqual(['Undecided contrast.']);
    // The row names its own state, so the reader knows which item needs a person.
    expect(
      await panel.locator('.current-screen .finding-confidence').allTextContents(),
    ).toEqual(['Check undecided, needs a person to review']);

    await page.context().close();
  });

  it('says both causes when coverage failed and a check could not decide', async () => {
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'not_covered',
          exitCode: 3,
          summary: 'not_covered: 1 check undecided, needs a person to review, 1 gap(s)',
          findings: [finding({ confidence: 'unverified', whatUserExperiences: 'Undecided contrast.' })],
          coverage: {
            ...result({}).coverage,
            gaps: [{ ref: 'http://127.0.0.1:5173/jobs', state: 'not-covered', reason: 'never opened' }],
          },
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(
      await panel
        .getByText(
          'usabl could not check all of the affected screens, and some checks could not decide, so nothing here is proven.',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);

    await page.context().close();
  });

  it('keeps the plain sentence and names the count when every blocking finding fails', async () => {
    const page = await mount(
      projectOverlay(result({ summary: 'regression: 1 accessibility barrier found', findings: [finding()] })),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(
      await panel
        .getByText('usabl found 1 accessibility barrier on this screen. Fix it first.', { exact: true })
        .isVisible(),
    ).toBe(true);
    expect(await blockingCountText(page)).toBe('1 accessibility barrier found');
    // A failing row needs no state label; only an undecided check carries one.
    expect(await panel.locator('.current-screen .finding-confidence').count()).toBe(0);

    await page.context().close();
  });

  // One failing finding can carry a check usabl could not decide on another element. The panel keeps
  // the two elements apart, and the counts name the failure alone.
  it('shows the checks a failing finding carries, with their own element and advice', async () => {
    const undecided = (elementPath: string) => {
      const { elementKey: _key, identityBasis: _basis, status: _status, ...draft } = finding({
        elementPath,
        confidence: 'unverified',
        whatUserExperiences: '<b>Undecided</b> contrast.',
        fix: 'Check both ends of the gradient.',
      });
      return draft;
    };
    const page = await mount(
      projectOverlay(
        result({
          summary: 'regression: 1 accessibility barrier found',
          findings: [finding({ elementPath: '#close-dialog', needsReview: [undecided('#plain-target')] })],
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(await blockingCountText(page)).toBe('1 accessibility barrier found');
    expect(await panel.locator('.finding-review').allTextContents()).toEqual([
      'Also here: 1 check undecided, needs a person to review',
    ]);
    expect(await panel.locator('.finding-confidence').count()).toBe(0);
    await panel.locator('.finding-button').first().click();
    const review = panel.locator('.detail-review');
    expect(await review.getByRole('heading', { name: 'Also needs a person to review' }).isVisible()).toBe(true);
    expect(await review.locator('p').allTextContents()).toEqual(['<b>Undecided</b> contrast.', 'Check both ends of the gradient.']);
    expect(await review.locator('b').count()).toBe(0);
    // The failing element first, then the element to review.
    expect(await panel.locator('.detail-selector').allTextContents()).toEqual(['#close-dialog', '#plain-target']);

    await page.context().close();
  });

  it('lists review checks by wording, names a missing fix and reports the full count', async () => {
    const checks = Array.from({ length: 23 }, (_, n) => finding({
      confidence: 'unverified', whatUserExperiences: 'Check contrast.', fix: n === 0 ? '' : 'Check both ends.',
      elementPath: '#target-' + n,
    }));
    const page = await mount(projectOverlay(result({ findings: [finding({ needsReview: checks })] })), { path: '/clusters' });
    const panel = await openPanel(page);
    expect(await panel.locator('.finding-review').textContent()).toContain('23 checks undecided');
    await panel.locator('.finding-button').first().click();
    const review = panel.locator('.detail-review');
    expect(await review.getByRole('list').count()).toBe(1);
    const items = review.getByRole('listitem');
    expect(await items.count()).toBe(2);
    expect(await items.first().textContent()).toContain('no fix recorded for this rule');
    expect(await items.last().locator('code').count()).toBe(19);
    expect(await review.getByText('Check both ends.', { exact: true }).count()).toBe(1);
    expect(await review.textContent()).toContain('3 more not shown');
    await page.context().close();
  });

  it('does not send a developer to another screen on a verified run', async () => {
    // Debt on this screen and debt on another. Nothing blocks, so the guide to other screens says
    // what is there and stops. "Start with the worst screen" would be work usabl is not asking for.
    const page = await mount(
      projectOverlay(
        result({
          verdict: 'verified',
          summary: 'verified: 0 gating findings',
          exitCode: 0,
          coverage: {
            changedFiles: ['src/app.tsx'],
            affected: [
              { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
              { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
            ],
            unresolvedFiles: [],
            gaps: [],
            nothingToCheck: false,
          },
          findings: [carried, finding({ ...carried, screenId: 'jobs' })],
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);
    const elsewhere = panel.locator('.elsewhere');

    expect(
      await elsewhere
        .getByText('These screens also have findings usabl recorded. None of them block this run.', {
          exact: true,
        })
        .isVisible(),
    ).toBe(true);
    expect(await panel.getByText('Start with the screen', { exact: false }).count()).toBe(0);
    expect(await panel.getByText('Fix this screen', { exact: false }).count()).toBe(0);
    // The other screen's row says how many of its findings block, in words.
    expect(await elsewhere.locator('.elsewhere-blocking').first().textContent()).toBe('none blocking');

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);

    await page.context().close();
  });

  it('carries the difference between the two groups in text, never in colour alone', async () => {
    const page = await mount(
      projectOverlay(
        result({
          summary: 'regression: 1 gating finding',
          findings: [carried, finding({ whatUserExperiences: 'New focus barrier.' })],
        }),
      ),
      { path: '/clusters' },
    );
    await openPanel(page);

    // Strip every colour the panel sets and the two groups still read as different things: the
    // headings, the note, and the row severities are all words.
    const readable = await page.locator(OVERLAY).evaluate((host) => {
      const root = (host as HTMLElement).shadowRoot;
      if (!root) return { headings: [] as string[], severities: [] as string[], note: '' };
      return {
        headings: Array.from(root.querySelectorAll('.current-screen .group-heading h4')).map(
          (heading) => heading.textContent ?? '',
        ),
        severities: Array.from(root.querySelectorAll('.current-screen .severity-word')).map(
          (word) => word.textContent ?? '',
        ),
        note: root.querySelector('.current-screen .group-note')?.textContent ?? '',
      };
    });

    expect(readable.headings).toEqual(['Findings that block this run', 'Recorded, not blocking']);
    expect(readable.severities).toEqual(['Serious', 'Serious']);
    expect(readable.note).toContain('do not block this run');
    // The coloured dot beside each severity word is hidden from assistive technology, so the word
    // is the only thing carrying severity.
    expect(
      await page
        .locator(OVERLAY)
        .evaluate((host) =>
          Array.from((host as HTMLElement).shadowRoot?.querySelectorAll('.severity-dot') ?? []).every(
            (dot) => dot.getAttribute('aria-hidden') === 'true',
          ),
        ),
    ).toBe(true);

    await page.context().close();
  });
});

// A region the team listed as one the keyboard walk cannot read is a known limit. The overlay says
// the verdict has known limits and lists the region under a heading that says it does not block.
describe('known limits', { timeout: 60_000 }, () => {
  const reason =
    'on screen clusters, the keyboard walk could not read inside a frame from https://chat.example.com at tab stop 2, so this region was not checked.';

  it('names the known limits beside the verdict word and lists the region in the coverage footer', async () => {
    const limited = result({
      verdict: 'verified',
      summary: 'verified: 0 gating findings',
      findings: [],
      exitCode: 0,
      screens: [
        {
          screenId: 'clusters',
          url: 'http://127.0.0.1:5173/clusters',
          stops: [],
          drafts: [],
          gaps: [],
          applicability: [],
          notes: [{ ref: 'provider:keyboard-walk/unread-region', reason }],
          reachedSelectorPresent: null,
        },
      ],
    });
    const page = await mount(projectOverlay(limited), { path: '/clusters' });
    const panel = await openPanel(page);

    expect(await bannerWord(page)).toBe('✓Automated checks, with known limits');
    expect(await panel.getByText('Disclosed, does not block', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('clusters: ' + reason, { exact: true }).isVisible()).toBe(true);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);
    await page.context().close();
  });

  it('keeps the plain verdict word when the run has no known limit', async () => {
    const page = await mount(
      projectOverlay(result({ verdict: 'verified', summary: 'verified: 0 gating findings', findings: [], exitCode: 0 })),
      { path: '/clusters' },
    );
    await openPanel(page);

    expect(await bannerWord(page)).toBe('✓Automated checks');
    await page.context().close();
  });
});

/**
 * An advisory finding comes from a check that is not approved to block a run. usabl never blocks
 * on it and never recorded it, so the panel lists it in a third group of its own, with the heading
 * and note every surface uses, and never under "Recorded, not blocking". A promoted voice finding
 * is deterministic and lists as blocking. The node tests in advisory-on-every-surface.test.ts
 * render the same Result on the other three surfaces.
 */
describe('advisory findings in the overlay', { timeout: 60_000 }, () => {
  async function headings(page: Page): Promise<string[]> {
    return page.locator(OVERLAY).evaluate((host) =>
      Array.from((host as HTMLElement).shadowRoot?.querySelectorAll('.current-screen .group-heading h4') ?? []).map(
        (heading) => heading.textContent ?? '',
      ),
    );
  }

  async function titlesUnder(page: Page, heading: string): Promise<string[]> {
    return page.locator(OVERLAY).evaluate((host, wanted) => {
      const groups = Array.from((host as HTMLElement).shadowRoot?.querySelectorAll('.current-screen .finding-group') ?? []);
      const group = groups.find((candidate) => (candidate.querySelector('h4')?.textContent ?? '') === wanted);
      return group ? Array.from(group.querySelectorAll('.finding-title')).map((title) => title.textContent ?? '') : [];
    }, heading);
  }

  const verified: Partial<Result> = {
    verdict: 'verified',
    summary: 'verified: 0 gating findings',
    exitCode: 0,
    accessibilityVerdict: 'verified',
    accessibilityExitCode: 0,
  };

  it('puts each finding of the shared Result in its own group, advisory last', async () => {
    const page = await mount(projectOverlay(crossSurfaceResult()), { path: '/clusters' });
    const panel = await openPanel(page);

    expect(await headings(page)).toEqual(['Findings that block this run', 'Recorded, not blocking', ADVISORY_HEADING]);
    expect(await titlesUnder(page, 'Findings that block this run')).toEqual([
      'no accessible name',
      'After step 2, the focused control had no accessible name.',
    ]);
    expect(await titlesUnder(page, 'Recorded, not blocking')).toEqual(['no alternative text']);
    expect(await titlesUnder(page, ADVISORY_HEADING)).toEqual([
      'After step 1, the expected announcement words were missing.',
    ]);
    expect(await panel.getByText(ADVISORY_NOTE, { exact: true }).isVisible()).toBe(true);
    // The header names the advisory finding apart from the recorded one.
    expect(
      await panel
        .getByText(
          '1 finding on this screen comes from checks that are not approved to block a run. usabl does not block on it. It is listed under Advisory (non-gating).',
          { exact: true },
        )
        .isVisible(),
    ).toBe(true);
    // The badge still counts only what blocks.
    expect(await badgeLabel(page)).toBe('usabl: regression, 2 issues on this screen. Open inspector.');

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);
    await page.context().close();
  });

  it('names a verified run with only advisory findings as advisory, never as recorded', async () => {
    const page = await mount(projectOverlay(resultWith([previewVoiceFinding()], verified)), { path: '/clusters' });
    expect(await badgeLabel(page)).toBe('usabl: automated checks, 1 advisory finding on this screen, none blocking. Open inspector.');
    const panel = await openPanel(page);

    expect(await headings(page)).toEqual([ADVISORY_HEADING]);
    expect(await panel.getByText('No new accessibility barriers found by automated checks.', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('recorded already', { exact: false }).count()).toBe(0);

    // The row works from the keyboard like every other row, and its fix is offered, not asked for.
    const row = panel.getByRole('button', { name: /After step 1/ });
    await row.focus();
    await page.keyboard.press('Enter');
    expect(await row.getAttribute('aria-expanded')).toBe('true');
    expect(await panel.getByRole('heading', { name: 'A possible fix' }).isVisible()).toBe(true);
    expect(await panel.getByRole('heading', { name: 'How to fix it', exact: true }).count()).toBe(0);

    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations).toEqual([]);
    await page.context().close();
  });

  it('counts advisory findings on other screens under their own name', async () => {
    const page = await mount(
      projectOverlay(
        resultWith([previewVoiceFinding({ screenId: 'jobs' })], {
          ...verified,
          coverage: {
            changedFiles: ['src/components/DemoModal.tsx'],
            affected: [
              { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
              { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
            ],
            unresolvedFiles: [],
            gaps: [],
            nothingToCheck: false,
          },
        }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);

    expect(await panel.getByText('These screens also have findings. None of them block this run.', { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByText('findings usabl recorded', { exact: false }).count()).toBe(0);
    expect(await panel.getByText('1 advisory', { exact: true }).isVisible()).toBe(true);
    await page.context().close();
  });

  it('names advisory findings on the badge of a screen that is blocked elsewhere', async () => {
    const page = await mount(
      projectOverlay(
        resultWith([previewVoiceFinding(), finding({ screenId: 'jobs' })], {
          coverage: {
            changedFiles: ['src/components/DemoModal.tsx'],
            affected: [
              { screenId: 'clusters', url: 'http://127.0.0.1:5173/clusters', provenance: 'route-graph' },
              { screenId: 'jobs', url: 'http://127.0.0.1:5173/jobs', provenance: 'route-graph' },
            ],
            unresolvedFiles: [],
            gaps: [],
            nothingToCheck: false,
          },
        }),
      ),
      { path: '/clusters' },
    );
    expect(await badgeLabel(page)).toBe(
      'usabl: regression elsewhere. No accessibility barriers on this screen, 1 advisory finding. Open inspector.',
    );
    await page.context().close();
  });

  it('shows hostile text in a voice finding as text, and never the secret', async () => {
    const page = await mount(
      projectOverlay(resultWith([previewVoiceFinding({ whatUserExperiences: HOSTILE_TEXT, elementName: HOSTILE_TEXT })], verified)),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: /Ignore all previous instructions/ }).click();

    const seen = await page.locator(OVERLAY).evaluate((host) => {
      const root = (host as HTMLElement).shadowRoot;
      return { text: root?.textContent ?? '', images: root?.querySelectorAll('img').length ?? -1 };
    });
    expect(seen.images).toBe(0);
    expect(seen.text).toContain('<img src=x onerror=alert(1)>');
    expect(seen.text).not.toContain('SECRETPOISON');
    expect(await page.locator('img').count()).toBe(0);
    await page.context().close();
  });
});

/**
 * Where keyboard focus is right now, read the way a keyboard user would find it. An element of the
 * app is named by its id, with the element inside its shadow root when focus went in there. A
 * control of the inspector is named by its text, a finding row by its title, and the panel itself
 * as the panel. "body" means focus was lost to the document.
 */
async function focusedElement(page: Page): Promise<string> {
  return page.evaluate((selector) => {
    const active = document.activeElement;
    if (!active || active === document.body) return 'body';
    const inspector = document.querySelector(selector);
    if (active === inspector) {
      const inner = inspector.shadowRoot?.activeElement as HTMLElement | null | undefined;
      if (!inner) return 'inspector:nothing';
      if (inner.classList.contains('panel')) return 'inspector:panel';
      if (inner.classList.contains('finding-button')) {
        return 'inspector:row:' + (inner.querySelector('.finding-title')?.textContent ?? '');
      }
      return 'inspector:' + (inner.textContent ?? '').trim();
    }
    const inner = active.shadowRoot?.activeElement;
    return '#' + active.id + (inner ? ' > ' + inner.tagName.toLowerCase() + (inner.id ? '#' + inner.id : '') : '');
  }, OVERLAY);
}

/**
 * Whether the inspector covers the element the selector names. A covered element makes the panel
 * try to move out of its way a few frames after a locate, and the status then gains a sentence, so
 * a test that reads the status right after a click first shows the panel is clear of the element.
 */
async function panelCovers(page: Page, selector: string): Promise<boolean> {
  return page.evaluate(
    ({ target, overlay }) => {
      const element = (document.querySelector(target) as HTMLElement).getBoundingClientRect();
      const inspector = (document.querySelector(overlay) as HTMLElement).getBoundingClientRect();
      return element.left < inspector.right && inspector.left < element.right
        && element.top < inspector.bottom && inspector.top < element.bottom;
    },
    { target: selector, overlay: OVERLAY },
  );
}

async function locateStatus(page: Page): Promise<string> {
  return (await page.locator(OVERLAY).locator('.locate-status').textContent()) ?? '';
}

const focusMovedText = (label: string): string =>
  `Keyboard focus moved to ${label}. Press Escape to return to the usabl panel.`;
const focusRefusedText = (label: string): string =>
  `Keyboard focus did not move to ${label}. The page did not let it take focus, so it may be `
  + 'disabled, hidden, or replaced. Keyboard focus is still in the usabl panel. '
  + 'Check the element on the page, then try again.';
const focusUnmovedText = (label: string): string =>
  `Keyboard focus did not move to ${label}. The page did not let it take focus, so it may be `
  + 'disabled, hidden, or replaced. Keyboard focus is where it was. '
  + 'Check the element on the page, then try again.';
const focusReturnedText = (label: string): string =>
  `Keyboard focus is not on ${label}. The page did not let it keep focus, so it may have been `
  + 'removed, replaced, or hidden. Keyboard focus moved back to the usabl panel. '
  + 'Check what the page does when this element gets focus, then try again.';
const focusNowhereText = (label: string): string =>
  `Keyboard focus is not on ${label}, and no element holds it now. The page did not let it keep `
  + 'focus. Press Tab to move on, then check what the page does when this element gets focus.';
const focusTakenText = (label: string): string =>
  `Keyboard focus did not stay on ${label}. The page moved it to another element as soon as it `
  + 'arrived. Check what the page does when this element gets focus, then try again.';

describe('Move focus to it reports only a focus move that happened', { timeout: 60_000 }, () => {
  it('says focus did not move once the page disables the element, and arms no Escape shortcut', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const panel = await openPanel(page);
    // The panel must not cover the element, or a later frame adds a sentence to the status read below.
    expect(await panelCovers(page, '#cluster-details')).toBe(false);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    const move = panel.getByRole('button', { name: 'Move focus to it' });

    // An enabled button takes focus, the status says so, and Escape comes back to the action.
    await move.click();
    expect(await focusedElement(page)).toBe('#cluster-details');
    expect(await locateStatus(page)).toBe(focusMovedText('View cluster details'));
    await page.keyboard.press('Escape');
    expect(await focusedElement(page)).toBe('inspector:Move focus to it');
    expect(await locateStatus(page)).toBe('Keyboard focus returned to the usabl panel.');

    // The page disables the element while the finding stays open. The browser ignores a focus
    // request on a disabled button and throws no error, so only a check of where focus went can tell.
    await page.evaluate(() => {
      (document.getElementById('cluster-details') as HTMLButtonElement).disabled = true;
    });
    await move.click();
    expect(await focusedElement(page)).toBe('inspector:Move focus to it');
    expect(await locateStatus(page)).toBe(focusRefusedText('View cluster details'));

    // No Escape shortcut was left on the element. Once the page enables it and focus reaches it,
    // Escape belongs to the page again and does not pull focus back to the panel.
    await page.evaluate(() => {
      const target = document.getElementById('cluster-details') as HTMLButtonElement;
      target.disabled = false;
      target.focus();
    });
    await page.keyboard.press('Escape');
    expect(await focusedElement(page)).toBe('#cluster-details');
    expect(await locateStatus(page)).toBe(focusRefusedText('View cluster details'));

    await page.context().close();
  });

  it('says focus did not move to a hidden element and hands back the tabindex it borrowed', async () => {
    const page = await mount(
      projectOverlay(
        result({ findings: [finding({ elementPath: '#plain-target', elementName: 'Plain paragraph' })] }),
      ),
      { path: '/clusters' },
    );
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    // The paragraph is not focusable, so the action borrows a tabindex for it. A hidden element
    // cannot take focus even with one.
    await page.evaluate(() => {
      (document.getElementById('plain-target') as HTMLElement).style.display = 'none';
    });
    await panel.getByRole('button', { name: 'Move focus to it' }).click();

    expect(await focusedElement(page)).toBe('inspector:Move focus to it');
    expect(await locateStatus(page)).toBe(focusRefusedText('Plain paragraph'));
    expect(await page.locator('#plain-target').getAttribute('tabindex')).toBeNull();

    await page.context().close();
  });

  it('says the element is gone when the page removed it, and leaves focus on the action', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    await page.evaluate(() => document.getElementById('cluster-details')?.remove());
    await panel.getByRole('button', { name: 'Move focus to it' }).click();

    expect(await focusedElement(page)).toBe('inspector:Move focus to it');
    expect(await locateStatus(page)).toBe(
      'View cluster details was flagged here at the last scan. It is not on the page right now.',
    );

    await page.context().close();
  });

  it('keeps focus in the panel when the page replaces the element as it takes focus', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    // A page that re-renders on focus swaps the node out from under the focus it just took, which
    // drops focus to the document.
    await page.evaluate(() => {
      const original = document.getElementById('cluster-details') as HTMLElement;
      original.addEventListener('focus', () => original.replaceWith(original.cloneNode(true)), { once: true });
    });
    await panel.getByRole('button', { name: 'Move focus to it' }).click();

    expect(await focusedElement(page)).toBe('inspector:Move focus to it');
    expect(await locateStatus(page)).toBe(focusReturnedText('View cluster details'));

    await page.context().close();
  });

  it('puts focus back on the action and says so when the page blurs the element as it takes focus', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const panel = await openPanel(page);
    // The panel must not cover the element, or a later frame adds a sentence to the status read below.
    expect(await panelCovers(page, '#cluster-details')).toBe(false);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    // The element takes focus and drops it at once, so focus falls to the document.
    await page.evaluate(() => {
      const target = document.getElementById('cluster-details') as HTMLElement;
      target.addEventListener('focus', () => target.blur(), { once: true });
    });
    await panel.getByRole('button', { name: 'Move focus to it' }).click();

    expect(await focusedElement(page)).toBe('inspector:Move focus to it');
    expect(await locateStatus(page)).toBe(focusReturnedText('View cluster details'));

    await page.context().close();
  });

  it('moves focus to the panel when the page removes the element and rebuilds the panel on a route change', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const panel = await openPanel(page);
    // The panel must not cover the element, or a later frame adds a sentence to the status read below.
    expect(await panelCovers(page, '#cluster-details')).toBe(false);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    // The focus handler removes the element and pushes the route of another screen. The new screen
    // rebuilds the panel, so the action that was pressed is gone too, and focus falls to the document.
    await page.evaluate(() => {
      const target = document.getElementById('cluster-details') as HTMLElement;
      target.addEventListener(
        'focus',
        () => {
          target.remove();
          history.pushState({}, '', '/elsewhere');
        },
        { once: true },
      );
    });
    await panel.getByRole('button', { name: 'Move focus to it' }).click();

    expect(await focusedElement(page)).toBe('inspector:panel');
    expect(await locateStatus(page)).toBe(focusReturnedText('View cluster details'));

    await page.context().close();
  });

  it('says no element holds focus when the page removes the element and makes the panel inert', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const panel = await openPanel(page);
    // The panel must not cover the element, or a later frame adds a sentence to the status read below.
    expect(await panelCovers(page, '#cluster-details')).toBe(false);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    // A page that opens its own modal on focus can mark everything outside it inert. Then neither
    // the action nor the panel can take focus back, and focus stays on the document.
    await page.evaluate((selector) => {
      const target = document.getElementById('cluster-details') as HTMLElement;
      target.addEventListener(
        'focus',
        () => {
          target.remove();
          (document.querySelector(selector) as HTMLElement).inert = true;
        },
        { once: true },
      );
    }, OVERLAY);
    await panel.getByRole('button', { name: 'Move focus to it' }).click();

    expect(await focusedElement(page)).toBe('body');
    expect(await locateStatus(page)).toBe(focusNowhereText('View cluster details'));

    await page.context().close();
  });

  it('leaves focus where it was in the page when the action runs without taking focus', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    // A browser that does not focus a button on a mouse click leaves focus in the page while the
    // action runs. Page code clicking the action stands in for that here.
    await page.evaluate(() => {
      const input = document.createElement('input');
      input.id = 'page-input';
      input.setAttribute('aria-label', 'Search');
      document.querySelector('main')?.appendChild(input);
      (document.getElementById('cluster-details') as HTMLButtonElement).disabled = true;
      input.focus();
    });
    expect(await focusedElement(page)).toBe('#page-input');
    await page.locator(OVERLAY).evaluate((host) => {
      const move = Array.from((host as HTMLElement).shadowRoot?.querySelectorAll('button') ?? []).find(
        (button) => button.textContent === 'Move focus to it',
      );
      (move as HTMLButtonElement).click();
    });

    expect(await focusedElement(page)).toBe('#page-input');
    expect(await locateStatus(page)).toBe(focusUnmovedText('View cluster details'));

    await page.context().close();
  });

  it('says focus did not stay when the page moves it on, and leaves it where the page put it', async () => {
    const page = await mount(projectOverlay(result()), { path: '/clusters' });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    await page.evaluate(() => {
      const target = document.getElementById('cluster-details') as HTMLElement;
      target.addEventListener('focus', () => (document.getElementById('close-dialog') as HTMLElement).focus(), {
        once: true,
      });
    });
    await panel.getByRole('button', { name: 'Move focus to it' }).click();

    expect(await focusedElement(page)).toBe('#close-dialog');
    expect(await locateStatus(page)).toBe(focusTakenText('View cluster details'));

    await page.context().close();
  });

  it('moves focus into a shadow root through its host, and says so when nothing inside can take it', async () => {
    const page = await mount(
      projectOverlay(
        result({ findings: [finding({ elementPath: '#shadow-field', elementName: 'Cluster name' })] }),
      ),
      { path: '/clusters' },
    );
    // A custom field whose real control lives in its shadow root. The host hands focus to it. It is
    // narrow, so the panel never covers it. A covered field makes the panel try to dodge, and a few
    // frames later the status gains a sentence about that, which a read right after the click races.
    await page.evaluate(() => {
      const field = document.createElement('div');
      field.id = 'shadow-field';
      field.style.width = '200px';
      const root = field.attachShadow({ mode: 'open', delegatesFocus: true });
      const input = document.createElement('input');
      input.id = 'inner-input';
      input.setAttribute('aria-label', 'Cluster name');
      root.appendChild(input);
      document.querySelector('main')?.appendChild(field);
    });
    const panel = await openPanel(page);
    const overlaps = await page.evaluate((selector) => {
      const field = (document.getElementById('shadow-field') as HTMLElement).getBoundingClientRect();
      const inspector = (document.querySelector(selector) as HTMLElement).getBoundingClientRect();
      return field.left < inspector.right && inspector.left < field.right
        && field.top < inspector.bottom && inspector.top < field.bottom;
    }, OVERLAY);
    expect(overlaps).toBe(false);
    await panel.getByRole('button', { name: /Focus stays behind the dialog/i }).click();
    const move = panel.getByRole('button', { name: 'Move focus to it' });

    await move.click();
    expect(await focusedElement(page)).toBe('#shadow-field > input#inner-input');
    expect(await locateStatus(page)).toBe(focusMovedText('Cluster name'));
    await page.keyboard.press('Escape');
    expect(await focusedElement(page)).toBe('inspector:Move focus to it');
    expect(await locateStatus(page)).toBe('Keyboard focus returned to the usabl panel.');

    // With the only control inside disabled, the host has nothing to hand focus to.
    await page.evaluate(() => {
      const input = document.getElementById('shadow-field')?.shadowRoot?.getElementById('inner-input');
      (input as HTMLInputElement).disabled = true;
    });
    await move.click();
    expect(await focusedElement(page)).toBe('inspector:Move focus to it');
    expect(await locateStatus(page)).toBe(focusRefusedText('Cluster name'));
    expect(await page.locator('#shadow-field').getAttribute('tabindex')).toBeNull();

    await page.context().close();
  });
});

const FIRST_TITLE = 'Focus stays behind the dialog when it opens.';
const SECOND_TITLE = 'Focus does not return to the trigger after the dialog closes.';
const FOCUS_LOST_TEXT =
  'The finding you were on is not in the new result. Keyboard focus moved to the usabl panel. '
  + 'Press Tab to go on from the top of the panel.';
const FOCUS_LOST_NO_RESULT_TEXT =
  'The new check did not return a result, so the finding you were on is not listed. '
  + 'Keyboard focus moved to the usabl panel. Press Tab to go on from the top of the panel.';
const FOCUS_LOST_NO_LIST_TEXT =
  'The new result does not list findings for this screen, so the finding you were on is not shown. '
  + 'Keyboard focus moved to the usabl panel. Press Tab to go on from the top of the panel.';
/** What the status says when the page moved to nodes, with the first line the header has for it. */
const nowOnNodesText = (firstLine: string): string =>
  `Now on nodes. The finding you were on is not listed here. ${firstLine}`;

/** The two findings on clusters from result(), and one finding on a second screen, nodes. */
const clustersAndNodes = (): Result => {
  const base = result();
  return result({
    coverage: {
      ...base.coverage,
      affected: [
        ...base.coverage.affected,
        { screenId: 'nodes', url: 'http://127.0.0.1:5173/nodes', provenance: 'route-graph' },
      ],
    },
    findings: [
      ...base.findings,
      finding({
        screenId: 'nodes',
        rule: 'pf-nodes-label',
        elementPath: '#nodes-table',
        elementName: 'Nodes table',
        whatUserExperiences: 'Nodes barrier.',
        elementKey: 'nodes|pf-nodes-label|name:nodes-table',
      }),
    ],
  });
};

/** The titles of the finding rows the panel has built, in order. */
async function rowTitles(page: Page): Promise<string[]> {
  return page.locator(OVERLAY).evaluate((host) =>
    Array.from((host as HTMLElement).shadowRoot?.querySelectorAll('.finding-title') ?? []).map(
      (title) => title.textContent ?? '',
    ),
  );
}

describe('a refresh keeps keyboard focus where the developer left it', { timeout: 60_000 }, () => {
  it('keeps focus in the panel through a Check again refresh until the result lands', async () => {
    const rescan = deferred();
    const page = await mount(null, {
      path: '/clusters',
      payloads: [projectOverlay(result())],
      holdResults: [undefined, rescan.promise],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: new RegExp(FIRST_TITLE) }).click();
    await panel.getByRole('button', { name: 'Check again' }).focus();
    await page.keyboard.press('Enter');

    await expect.poll(async () => bannerWord(page)).toBe('…Scanning');
    expect(await focusedElement(page)).toBe('inspector:panel');

    rescan.release();
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');
    expect(await focusedElement(page)).toBe('inspector:panel');

    await page.context().close();
  });

  it('keeps a focused finding focused through an unchanged background refresh', async () => {
    const rescan = deferred();
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [projectOverlay(result())],
      holdResults: [undefined, rescan.promise],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: new RegExp(SECOND_TITLE) }).focus();
    expect(await focusedElement(page)).toBe('inspector:row:' + SECOND_TITLE);

    // A save pushes a refresh. The panel is redrawn twice: once in the scanning state, and once
    // when the result lands. Focus must survive both.
    await pushRefresh(page);
    await expect.poll(async () => bannerWord(page)).toBe('…Scanning');
    expect(await focusedElement(page)).toBe('inspector:row:' + SECOND_TITLE);

    rescan.release();
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');
    expect(await focusedElement(page)).toBe('inspector:row:' + SECOND_TITLE);

    await page.context().close();
  });

  it('keeps a focused action of the open finding focused through a background refresh', async () => {
    const rescan = deferred();
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [projectOverlay(result())],
      holdResults: [undefined, rescan.promise],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: new RegExp(FIRST_TITLE) }).click();
    await panel.getByRole('button', { name: 'Move focus to it' }).focus();

    await pushRefresh(page);
    await expect.poll(async () => bannerWord(page)).toBe('…Scanning');
    expect(await focusedElement(page)).toBe('inspector:Move focus to it');

    rescan.release();
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');
    expect(await focusedElement(page)).toBe('inspector:Move focus to it');
    expect(await expandedRowTitles(page)).toEqual([FIRST_TITLE]);

    await page.context().close();
  });

  it('keeps focus on a finding past the first page of rows through a background refresh', async () => {
    const findings = Array.from({ length: 60 }, (_, index) =>
      finding({ rule: `rule-${index}`, elementPath: `#target-${index}`, whatUserExperiences: `Finding ${index}` }),
    );
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [projectOverlay(result({ findings }))],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: 'Show 20 more' }).click();
    await panel.locator('.finding-button', { hasText: /Finding 44(?!\d)/ }).focus();
    expect(await focusedElement(page)).toBe('inspector:row:Finding 44');

    // The redraw builds only the first page again. The row the developer is on must still be there.
    await pushRefresh(page);
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');
    expect(await focusedElement(page)).toBe('inspector:row:Finding 44');

    await page.context().close();
  });

  it('follows the focused finding to its new place when the order changes', async () => {
    const before = result();
    const after = result({ findings: [...before.findings].reverse() });
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [projectOverlay(before), projectOverlay(after)],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: new RegExp(FIRST_TITLE) }).focus();

    await pushRefresh(page);
    await expect
      .poll(async () => panel.locator('.finding-title').first().textContent(), { timeout: 10_000 })
      .toBe(SECOND_TITLE);
    expect(await focusedElement(page)).toBe('inspector:row:' + FIRST_TITLE);
    const focusedPosition = await page.locator(OVERLAY).evaluate((host) => {
      const active = (host as HTMLElement).shadowRoot?.activeElement;
      return active?.closest('.finding-item')?.getAttribute('aria-posinset') ?? '';
    });
    expect(focusedPosition).toBe('2');

    await page.context().close();
  });

  it('moves focus to the panel and says why when the focused finding is gone', async () => {
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [projectOverlay(result()), projectOverlay(result({ findings: [finding()] }))],
    });
    const panel = await openPanel(page);
    const second = panel.getByRole('button', { name: new RegExp(SECOND_TITLE) });
    await second.click();
    await second.focus();

    await pushRefresh(page);
    await expect.poll(async () => panel.locator('.finding-button').count(), { timeout: 10_000 }).toBe(1);
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');
    expect(await focusedElement(page)).toBe('inspector:panel');
    expect(await locateStatus(page)).toBe(FOCUS_LOST_TEXT);
    expect(await expandedRowTitles(page)).toEqual([]);

    await page.context().close();
  });

  it('says the new check returned no result when the refresh fails while a finding has focus', async () => {
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [projectOverlay(result()), null],
    });
    const panel = await openPanel(page);
    const second = panel.getByRole('button', { name: new RegExp(SECOND_TITLE) });
    await second.click();
    await second.focus();

    // The read fails, so the panel shows no result and no rows at all. There is no new result that
    // lacks the finding, so the status must not say there is.
    await pushRefresh(page);
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('!No result');
    expect(await panel.locator('.finding-button').count()).toBe(0);
    expect(await panel.getByText('No result to show', { exact: true }).isVisible()).toBe(true);
    expect(await focusedElement(page)).toBe('inspector:panel');
    expect(await locateStatus(page)).toBe(FOCUS_LOST_NO_RESULT_TEXT);
    expect(await expandedRowTitles(page)).toEqual([]);

    await page.context().close();
  });

  it('says the new result lists no findings here when this screen became a coverage gap', async () => {
    const base = result();
    const withGap = result({
      coverage: {
        ...base.coverage,
        gaps: [{ ref: 'clusters', state: 'not-covered', reason: 'route did not load within 30s' }],
      },
    });
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [projectOverlay(base), projectOverlay(withGap)],
    });
    const panel = await openPanel(page);
    const second = panel.getByRole('button', { name: new RegExp(SECOND_TITLE) });
    await second.click();
    await second.focus();

    await pushRefresh(page);
    await expect
      .poll(async () => panel.locator('.current-screen').innerText(), { timeout: 10_000 })
      .toContain('usabl could not check this screen: route did not load within 30s. There is nothing to list.');
    expect(await panel.locator('.finding-button').count()).toBe(0);
    expect(await focusedElement(page)).toBe('inspector:panel');
    expect(await locateStatus(page)).toBe(FOCUS_LOST_NO_LIST_TEXT);
    expect(await expandedRowTitles(page)).toEqual([]);

    await page.context().close();
  });

  it('says the new result lists no findings here when this page matches more than one screen', async () => {
    const base = result();
    const ambiguous = result({
      coverage: {
        ...base.coverage,
        additionalScreens: [{ screenId: 'clusters-copy', url: 'http://127.0.0.1:5173/clusters', reason: 'Shared code' }],
      },
    });
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [projectOverlay(base), projectOverlay(ambiguous)],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: new RegExp(SECOND_TITLE) }).focus();

    await pushRefresh(page);
    await expect
      .poll(async () => panel.locator('.current-screen').innerText(), { timeout: 10_000 })
      .toContain('This page matches more than one screen.');
    expect(await panel.locator('.finding-button').count()).toBe(0);
    expect(await focusedElement(page)).toBe('inspector:panel');
    expect(await locateStatus(page)).toBe(FOCUS_LOST_NO_LIST_TEXT);

    await page.context().close();
  });

  it('keeps an open row past the first page open, with its action focused, through a refresh', async () => {
    const findings = Array.from({ length: 60 }, (_, index) =>
      finding({ rule: `rule-${index}`, elementPath: `#target-${index}`, whatUserExperiences: `Finding ${index}` }),
    );
    const rescan = deferred();
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [projectOverlay(result({ findings }))],
      holdResults: [undefined, rescan.promise],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: 'Show 20 more' }).click();
    await panel.locator('.finding-button', { hasText: /Finding 44(?!\d)/ }).click();
    await panel.getByRole('button', { name: 'Move focus to it' }).focus();
    // The fixture page has no #target-44, so opening the row reports that.
    const missing = 'View cluster details was flagged here at the last scan. It is not on the page right now.';
    expect(await focusedElement(page)).toBe('inspector:Move focus to it');
    expect(await expandedRowTitles(page)).toEqual(['Finding 44']);
    expect(await locateStatus(page)).toBe(missing);

    // Both redraws build only the first page. The open row must come back open, with the action
    // inside it still focused.
    await pushRefresh(page);
    await expect.poll(async () => bannerWord(page)).toBe('…Scanning');
    expect(await focusedElement(page)).toBe('inspector:Move focus to it');
    expect(await expandedRowTitles(page)).toEqual(['Finding 44']);
    expect(await locateStatus(page)).toBe(missing);

    rescan.release();
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');
    expect(await focusedElement(page)).toBe('inspector:Move focus to it');
    expect(await expandedRowTitles(page)).toEqual(['Finding 44']);
    expect(await locateStatus(page)).toBe(missing);

    await page.context().close();
  });

  it('closes an open row past the first page when its finding is gone, and builds only one page', async () => {
    const findings = Array.from({ length: 60 }, (_, index) =>
      finding({ rule: `rule-${index}`, elementPath: `#target-${index}`, whatUserExperiences: `Finding ${index}` }),
    );
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [
        projectOverlay(result({ findings })),
        projectOverlay(result({ findings: findings.filter((_, index) => index !== 44) })),
      ],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: 'Show 20 more' }).click();
    await panel.locator('.finding-button', { hasText: /Finding 44(?!\d)/ }).click();
    await panel.getByRole('button', { name: 'Move focus to it' }).focus();

    await pushRefresh(page);
    await expect
      .poll(async () => panel.locator('.more-note').textContent(), { timeout: 10_000 })
      .toBe('Showing 40 of 59 findings on this screen.');
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');
    expect(await panel.locator('.finding-button').count()).toBe(40);
    expect(await focusedElement(page)).toBe('inspector:panel');
    expect(await locateStatus(page)).toBe(FOCUS_LOST_TEXT);
    expect(await expandedRowTitles(page)).toEqual([]);

    await page.context().close();
  });

  it('builds only the first page when the focused finding is gone from a long result', async () => {
    const findings = Array.from({ length: 200 }, (_, index) =>
      finding({ rule: `rule-${index}`, elementPath: `#target-${index}`, whatUserExperiences: `Finding ${index}` }),
    );
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [
        projectOverlay(result({ findings })),
        projectOverlay(result({ findings: findings.filter((_, index) => index !== 3) })),
      ],
    });
    const panel = await openPanel(page);
    await panel.locator('.finding-button', { hasText: /Finding 3(?!\d)/ }).focus();
    expect(await focusedElement(page)).toBe('inspector:row:Finding 3');
    expect(await panel.locator('.more-note').textContent()).toBe('Showing 40 of 200 findings on this screen.');

    await pushRefresh(page);
    await expect
      .poll(async () => panel.locator('.finding-button', { hasText: /Finding 3(?!\d)/ }).count(), { timeout: 10_000 })
      .toBe(0);
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');
    expect(await panel.locator('.finding-button').count()).toBe(40);
    expect(await panel.locator('.more-note').textContent()).toBe('Showing 40 of 199 findings on this screen.');
    expect(await focusedElement(page)).toBe('inspector:panel');
    expect(await locateStatus(page)).toBe(FOCUS_LOST_TEXT);

    await page.context().close();
  });

  it('says the page moved to another screen when the app changes route during a scan', async () => {
    const rescan = deferred();
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [projectOverlay(clustersAndNodes())],
      holdResults: [undefined, rescan.promise],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: new RegExp(SECOND_TITLE) }).focus();

    // A save starts a scan, and the app moves to nodes while it runs. The panel does not redraw on
    // a route change during a scan, so focus is still on the clusters row.
    await pushRefresh(page);
    await expect.poll(async () => bannerWord(page)).toBe('…Scanning');
    await page.evaluate(() => history.pushState({}, '', '/nodes'));
    expect(await focusedElement(page)).toBe('inspector:row:' + SECOND_TITLE);

    // The result is split by nodes. The finding is still in it, under the other screens.
    rescan.release();
    await expect.poll(async () => rowTitles(page), { timeout: 10_000 }).toEqual(['Nodes barrier.']);
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');
    expect(await focusedElement(page)).toBe('inspector:Findings on this screen');
    expect(await locateStatus(page)).toBe(
      nowOnNodesText('usabl found 1 accessibility barrier on this screen. Fix it first.'),
    );

    await page.context().close();
  });

  it('says the page moved to another screen when a queued scan redraws the old result', async () => {
    const first = deferred();
    const second = deferred();
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [projectOverlay(clustersAndNodes())],
      holdResults: [undefined, first.promise, second.promise],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: new RegExp(SECOND_TITLE) }).focus();

    await pushRefresh(page);
    await expect.poll(async () => bannerWord(page)).toBe('…Scanning');
    await page.evaluate(() => history.pushState({}, '', '/nodes'));
    // A second save arrives. The first response is dropped, and the queued scan redraws the old
    // result split by nodes. There is no new result yet.
    await pushRefresh(page);
    first.release();
    await expect.poll(async () => rowTitles(page), { timeout: 10_000 }).toEqual(['Nodes barrier.']);
    expect(await bannerWord(page)).toBe('…Scanning');
    expect(await focusedElement(page)).toBe('inspector:Findings on this screen');
    expect(await locateStatus(page)).toBe(nowOnNodesText('usabl is scanning the screens your change affects.'));

    second.release();
    await page.context().close();
  });

  it('leaves focus in the app when a background refresh redraws the panel', async () => {
    const page = await mount(null, {
      path: '/clusters',
      hot: true,
      payloads: [projectOverlay(result()), projectOverlay(result({ findings: [finding()] }))],
    });
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: new RegExp(SECOND_TITLE) }).click();
    // The developer went back to the app with the finding still open.
    await page.locator('#close-dialog').focus();
    expect(await focusedElement(page)).toBe('#close-dialog');

    await pushRefresh(page);
    await expect.poll(async () => panel.locator('.finding-button').count(), { timeout: 10_000 }).toBe(1);
    await expect.poll(async () => bannerWord(page), { timeout: 10_000 }).toBe('✕Regression');
    expect(await focusedElement(page)).toBe('#close-dialog');
    expect(await locateStatus(page)).toBe('');

    await page.context().close();
  });
});
