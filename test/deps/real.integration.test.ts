import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser } from 'playwright';
import type {
  BrowserDriver,
  EvidenceFloor,
  GateOutput,
  Page as UsablPage,
  Provider,
  ScreenScan,
  SurfaceConfig,
} from '../../src/contracts/index.js';
import { buildDeps } from '../../src/deps/build.js';
import { gate, renderEvidenceOf } from '../../src/gate/index.js';
import { computeIdentity, identityKey } from '../../src/primitives/identity.js';
import { LIVE_WORLD, adoptPage, launchScanBrowser, makeRealBrowserDriver } from '../../src/deps/real.js';
import { readChromiumVersion } from '../../src/deps/scanner-versions.js';
import { mapRequirementsToProviders } from '../../src/intake/map-to-providers.js';
import { axeProvider } from '../../src/providers/axe/index.js';
import { isGradientContrastReview } from '../../src/primitives/gradient-contrast.js';
import { makeCheckRunner } from '../../src/providers/check-runner.js';
import { makeRulepackProvider } from '../../src/providers/rulepack/index.js';
import { readPageImages } from '../../src/providers/page-images.js';
import { markUnseenScreens } from '../../src/coverage/unseen.js';
import { makeStepRunner } from '../../src/providers/keyboard-walk/steps.js';
import { testConfig } from '../helpers.js';
import { BROWSER_HOOK_LIMIT_MS, ONE_SCAN_LIMIT_MS, SCAN_WITH_WAIT_LIMIT_MS } from '../support/timing.js';
import { probeChromiumSandbox } from '../../src/doctor/sandbox-probe.js';

interface FixtureServer {
  url: string;
  lateMountUrl: string;
  neverSettlesUrl: string;
  hangingRequestUrl: string;
  // Answers 302 to /sign-in.html, the way a login-gated application answers a request made with
  // an expired session. This is the whole failure, driven through a real browser and a real
  // redirect rather than a fake page told to report a different address.
  gatedUrl: string;
  // Answers 302 to /labelledby.html, an ordinary redirect that still lands on a real screen.
  redirectToScreenUrl: string;
  reachedScreenUrl: string;
  // Stays at its own address and fires three fetches the server answers 401, which is what the
  // real application does with a dead session.
  expiredSessionUrl: string;
  // Stays at its own address and mounts a login form inside an open shadow root.
  shadowSignInUrl: string;
  // The same page against endpoints that answer 403, which is authenticated and not permitted.
  forbiddenApiUrl: string;
  // Sends its identity request three seconds after load, well after readiness settles, so the 401
  // is not in the record at the first read and only appears during the walk.
  lateUnauthorizedUrl: string;
  // Focusing its first control mounts a tooltip that fades out over a few hundred milliseconds.
  tooltipOnFocusUrl: string;
  // Three sign-in pages the session rules cannot see, each served at the address the scan asked
  // for: a passkey prompt, a magic-link form, and an authentication wall that answers 200 to every
  // request under it.
  passkeySignInUrl: string;
  magicLinkUrl: string;
  authWallUrl: string;
  // The real screen: it fetches /api/data/orders and renders table#orders from the answer.
  ordersUrl: string;
  // The same screen, whose identity call is refused once and answered after a token refresh.
  ordersRecoveredUrl: string;
  // A screen whose call for its own data is answered 200 with an HTML page, the way a dev server
  // history fallback or a sign-in proxy answers it.
  spaFallbackUrl: string;
  // A page that asks for no data on load and requests the screen's data path only when a control
  // is focused, so the only answer to that path is one the walk caused.
  fetchOnFocusUrl: string;
  // A shell with one link, then a pause of ?pause= milliseconds with nothing in flight and nothing
  // changing, then a fetch that mounts the screen's real content.
  frozenPauseUrl: string;
  // A shell that pauses, mounts the orders table from a 200 JSON answer, and 800 ms later replaces
  // itself with a magic-link sign-in form. The table never holds still; the sign-in form does.
  swapToSignInUrl: string;
  // A header, a navigation, and a heading that always mount, and a table of orders that mounts only
  // with ?content=ok or ?content=broken. With ?content=fail its mount throws and nothing replaces it.
  partialRenderUrl: string;
  // A shell that pauses, mounts table#orders, and in the same task asks for details the server
  // answers slowly. The answer mounts a button with no accessible name.
  detailsAfterSignalUrl: string;
  close: () => Promise<void>;
}

async function readFixture(name: string): Promise<string> {
  return readFile(fileURLToPath(new URL(`../../fixtures/live/${name}`, import.meta.url)), 'utf8');
}

// How long the server takes to answer /api/slow/. Far longer than a walk and the checks of a small
// page, so a scan that starts before the answer lands finishes before it too.
const SLOW_ANSWER_MS = 4_000;

// Pages with nothing to Tab to, for the read checkPage uses to tell a blank page from one that
// shows content.
function contentPage(title: string, body: string, bodyAttributes = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>${title}</title></head><body${bodyAttributes}>${body}</body></html>`;
}
const GIF = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
const CONTENT_PAGES: Record<string, string> = {
  // An application that never rendered into its mount point. The title is text, but not shown.
  '/blank-app.html': contentPage('App', '', ' id="app"'),
  '/plain-text.html': contentPage('Terms', '<main id="terms"><h1>Terms</h1><p>These terms apply to every account.</p></main>'),
  '/image-only.html': contentPage('Images', `<div id="gallery"><img src="${GIF}" alt="A chart" width="40" height="40" /></div>`),
  '/svg-only.html': contentPage(
    'Chart',
    '<div id="chart"><svg width="40" height="40" role="img" aria-label="Chart"><rect width="40" height="40" fill="navy" /></svg></div>',
  ),
  '/open-shadow-text.html': contentPage(
    'Shadow',
    '<x-card id="card"></x-card><script>customElements.define("x-card", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = "<p>Text inside an open shadow root</p>"; } });</script>',
  ),
  '/closed-shadow-text.html': contentPage(
    'Closed',
    '<x-closed id="card"></x-closed><script>customElements.define("x-closed", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "closed" }).innerHTML = "<p>Text inside a closed shadow root</p>"; } });</script>',
  ),
  '/frame-text.html': contentPage('Frame', '<iframe id="frame" title="Inner" srcdoc="<p>Text inside a same-origin frame</p>"></iframe>'),
  // A data: address is a document from another origin, so the read cannot reach into it.
  '/cross-origin-frame-text.html': contentPage(
    'Frame',
    `<iframe id="frame" title="Inner" src="data:text/html;charset=utf-8,${encodeURIComponent('<p>Text inside a frame from another origin</p>')}"></iframe>`,
  ),
  // The same frame from another origin, hidden. A hidden frame shows nothing on the page.
  '/hidden-cross-origin-frame.html': contentPage(
    'Frame',
    `<iframe id="frame" title="Inner" style="display: none" src="data:text/html;charset=utf-8,${encodeURIComponent('<p>Text inside a hidden frame</p>')}"></iframe>`,
  ),
  // The same frame from another origin, visible but with no box. The border is removed too,
  // because a frame's default border alone gives it a box.
  '/boxless-cross-origin-frame.html': contentPage(
    'Frame',
    `<iframe id="frame" title="Inner" style="width: 0; height: 0; border: 0" src="data:text/html;charset=utf-8,${encodeURIComponent('<p>Text inside a frame with no box</p>')}"></iframe>`,
  ),
  // Visible frames with a box whose documents the read can see into and finds empty, as an app
  // that never rendered into its frame leaves them.
  '/empty-srcdoc-frame.html': contentPage('Frame', '<iframe id="frame" title="Inner" srcdoc=""></iframe>'),
  '/about-blank-frame.html': contentPage('Frame', '<iframe id="frame" title="Inner" src="about:blank"></iframe>'),
  // An empty frame sandboxed without allow-same-origin. Its origin is opaque, so the read cannot
  // see that it is empty.
  '/sandboxed-empty-frame.html': contentPage('Frame', '<iframe id="frame" title="Inner" sandbox="allow-scripts" srcdoc=""></iframe>'),
  '/hidden-content.html': contentPage(
    'Hidden',
    '<div id="content"><p style="display: none">Hidden by display</p><p style="visibility: hidden">Hidden by visibility</p>' +
      `<p style="opacity: 0">Hidden by opacity</p><img src="${GIF}" alt="Hidden chart" width="40" height="40" style="display: none" /></div>`,
  ),
  // Focusing its only control sends the page to /moved-clean.html, which is what a focus handler
  // that navigates does. The address does not change at load, so only a read after the checks
  // can tell. The page it moves to has a link to Tab to and nothing axe reports, so without that
  // read the walk and the checks pass it.
  '/navigate-on-focus.html': contentPage(
    'Clusters',
    '<main><h1>Clusters</h1><button id="open" type="button">Open</button></main>' +
      "<script>document.getElementById('open').addEventListener('focus', () => { location.href = '/moved-clean.html'; });</script>",
  ),
  '/moved-clean.html': contentPage('Elsewhere', '<main><h1>Elsewhere</h1><p><a href="/">Home</a></p></main>'),
  // Served at 127.0.0.1, focusing its control sends the page to the same path at localhost, which is
  // another origin on the same server: the shape of a move to an SSO portal or a www home page that
  // has the app's path. At localhost the handler does nothing, so the page has a stop to walk.
  '/origin-move.html': contentPage(
    'Home',
    '<main><h1>Home</h1><button id="open" type="button">Open</button></main>' +
      "<script>document.getElementById('open').addEventListener('focus', () => { if (location.hostname === '127.0.0.1') { location.href = `http://localhost:${location.port}${location.pathname}`; } });</script>",
  ),
  // A PatternFly page whose disclosure control sends the page to /moved-clean.html when it is
  // clicked. Focus does nothing, so the walk stays. The PatternFly rulepack clicks the control in its
  // dialog probe, so the page moves while the rulepack runs, the way a sign-in timer firing then
  // would. It is a disclosure control, not aria-haspopup="dialog", so the probe makes no draft when
  // no dialog opens: a draft would send the source read after the providers to an element that is
  // gone, and the real driver waits 30 seconds for it.
  '/pf-click-moves.html': contentPage(
    'Clusters',
    '<div class="pf-v6-c-page"><main><h1>Clusters</h1>' +
      '<button id="open" type="button" class="pf-v6-c-button" aria-expanded="false" aria-controls="details">Show details</button>' +
      '<div id="details" hidden>Details</div></main></div>' +
      "<script>document.getElementById('open').addEventListener('click', () => { location.href = '/moved-clean.html'; });</script>",
  ),
  // Two panel buttons. Focusing one sets the address hash to its panel, the way a tab panel does,
  // so the walk leaves the page at #panel-2 on the same path.
  '/hash-on-focus.html': contentPage(
    'Panels',
    '<main><h1>Panels</h1><button id="show-1" type="button">First panel</button> ' +
      '<button id="show-2" type="button">Second panel</button><p id="panel-1">First</p><p id="panel-2">Second</p></main>' +
      '<script>for (const n of [1, 2]) { document.getElementById(`show-${n}`).addEventListener(\'focus\', () => { location.hash = `panel-${n}`; }); }</script>',
  ),
  '/background-only.html': contentPage('Banner', `<div id="banner" style="width: 200px; height: 100px; background-image: url(${GIF})"></div>`),
};

async function makeFixtureServer(): Promise<FixtureServer> {
  const html = await readFixture('labelledby.html');
  const pages: Record<string, string> = {
    '/late-mount.html': await readFixture('late-mount.html'),
    '/never-settles.html': await readFixture('never-settles.html'),
    '/hanging-request.html': await readFixture('hanging-request.html'),
    '/sign-in.html': await readFixture('sign-in.html'),
    '/expired-session-app.html': await readFixture('expired-session-app.html'),
    '/shadow-sign-in.html': await readFixture('shadow-sign-in.html'),
    '/late-unauthorized.html': await readFixture('late-unauthorized.html'),
    '/tooltip-on-focus.html': await readFixture('tooltip-on-focus.html'),
    '/passkey-sign-in.html': await readFixture('passkey-sign-in.html'),
    '/magic-link.html': await readFixture('magic-link.html'),
    '/orders.html': await readFixture('orders-screen.html'),
    '/fetch-on-focus.html': await readFixture('fetch-on-focus.html'),
    '/frozen-pause.html': await readFixture('frozen-pause.html'),
    '/swap-to-sign-in.html': await readFixture('swap-to-sign-in.html'),
    '/partial-render.html': await readFixture('partial-render.html'),
    '/details-after-signal.html': await readFixture('details-after-signal.html'),
    ...CONTENT_PAGES,
  };
  const spaFallback = await readFixture('spa-fallback.html');
  const authWall = await readFixture('auth-wall.html');
  // Addresses under /api/once/ already answered once. Each is refused the first time and answered
  // every time after, which is what a server does for a call made just before a token refresh.
  const answeredOnce = new Set<string>();

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/' || reqUrl.pathname === '/labelledby.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    // What a login-gated application does with an expired session: it sends the browser to its
    // sign-in page, carrying the requested screen back as a return address.
    if (reqUrl.pathname === '/gated') {
      res.writeHead(302, { location: '/sign-in.html?next=%2Fgated' });
      res.end();
      return;
    }
    // The page's own data endpoints. /api/v2/* refuses as unauthenticated, which is what a server
    // does for a request carrying a dead session. /api/ok/* answers normally, so a healthy load
    // can be measured against the same fixture.
    if (reqUrl.pathname.startsWith('/api/v2/')) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"detail":"Authentication credentials were not provided."}');
      return;
    }
    // Authenticated and not permitted. A signed-in scan can legitimately meet this, so it must
    // never be read as a dead session.
    if (reqUrl.pathname.startsWith('/api/forbidden/')) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"detail":"You do not have permission."}');
      return;
    }
    // The screen's own data, answered for a working session.
    if (reqUrl.pathname.startsWith('/api/data/')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end('["A-100","A-101"]');
      return;
    }
    if (reqUrl.pathname.startsWith('/api/once/')) {
      const key = `${reqUrl.pathname}${reqUrl.search}`;
      if (!answeredOnce.has(key)) {
        answeredOnce.add(key);
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{"detail":"Token expired."}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"user":"operator"}');
      return;
    }
    // A history fallback: every address under it, the data call included, answers 200 with the
    // same HTML page.
    if (reqUrl.pathname.startsWith('/spa/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(spaFallback);
      return;
    }
    // Data the server takes a while to answer, long enough for a scan to finish before it lands.
    if (reqUrl.pathname.startsWith('/api/slow/')) {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{"details":"ready"}');
      }, SLOW_ANSWER_MS);
      return;
    }
    // An authentication wall: every address under it answers 200 with the same landing page.
    if (reqUrl.pathname.startsWith('/wall/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(authWall);
      return;
    }
    // An ordinary redirect that still ends on the screen that was asked for.
    if (reqUrl.pathname === '/redirect-to-screen') {
      res.writeHead(302, { location: '/labelledby.html' });
      res.end();
      return;
    }
    const page = pages[reqUrl.pathname];
    if (page !== undefined) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page);
      return;
    }
    // Answers nothing on purpose so the page's network never goes quiet.
    if (reqUrl.pathname === '/hang') {
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
    throw new Error('fixture server failed to bind a TCP port');
  }

  return {
    url: `http://127.0.0.1:${address.port}/`,
    lateMountUrl: `http://127.0.0.1:${address.port}/late-mount.html`,
    neverSettlesUrl: `http://127.0.0.1:${address.port}/never-settles.html`,
    hangingRequestUrl: `http://127.0.0.1:${address.port}/hanging-request.html`,
    gatedUrl: `http://127.0.0.1:${address.port}/gated`,
    redirectToScreenUrl: `http://127.0.0.1:${address.port}/redirect-to-screen`,
    reachedScreenUrl: `http://127.0.0.1:${address.port}/labelledby.html`,
    expiredSessionUrl: `http://127.0.0.1:${address.port}/expired-session-app.html`,
    shadowSignInUrl: `http://127.0.0.1:${address.port}/shadow-sign-in.html`,
    forbiddenApiUrl: `http://127.0.0.1:${address.port}/expired-session-app.html?api=/api/forbidden`,
    lateUnauthorizedUrl: `http://127.0.0.1:${address.port}/late-unauthorized.html`,
    tooltipOnFocusUrl: `http://127.0.0.1:${address.port}/tooltip-on-focus.html`,
    passkeySignInUrl: `http://127.0.0.1:${address.port}/passkey-sign-in.html`,
    magicLinkUrl: `http://127.0.0.1:${address.port}/magic-link.html`,
    authWallUrl: `http://127.0.0.1:${address.port}/wall/orders`,
    ordersUrl: `http://127.0.0.1:${address.port}/orders.html`,
    ordersRecoveredUrl: `http://127.0.0.1:${address.port}/orders.html?recover=1`,
    spaFallbackUrl: `http://127.0.0.1:${address.port}/spa/orders`,
    fetchOnFocusUrl: `http://127.0.0.1:${address.port}/fetch-on-focus.html`,
    frozenPauseUrl: `http://127.0.0.1:${address.port}/frozen-pause.html`,
    swapToSignInUrl: `http://127.0.0.1:${address.port}/swap-to-sign-in.html`,
    partialRenderUrl: `http://127.0.0.1:${address.port}/partial-render.html`,
    detailsAfterSignalUrl: `http://127.0.0.1:${address.port}/details-after-signal.html`,
    close: async () =>
      new Promise<void>((resolve, reject) => {
        // The hang route leaves a socket open, and server.close() waits for it forever.
        server.closeAllConnections();
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      }),
  };
}

// The readiness budget for scans whose declared signal never holds. See signalDriver.
const SIGNAL_BUDGET_MS = 5_000;

/** A provider that reports one barrier on whatever page it is given, so a scan that must report
 * nothing can be told apart from a scan that had nothing to report. */
function alwaysFiringProvider(screenId: string): Provider {
  return {
    id: 'always-fires',
    layer: 'test',
    capabilities: ['live'],
    run: async () => [
      {
        rule: 'page-has-heading-one',
        layer: 'test',
        severity: 'moderate' as const,
        evidenceClass: 'deterministic' as const,
        screenId,
        elementPath: 'html',
        elementName: null,
        role: null,
        whatUserExperiences: 'placeholder',
        why: 'placeholder',
        fix: 'placeholder',
        evidence: {},
        confidence: 'fail' as const,
      },
    ],
  };
}

// A probe is several reads of the live page, and on a loaded machine it can take long enough for
// the page to change under it. This driver wraps a real one so that the first probe of each page
// waits until the page has mounted the selector before it answers, which makes that timing certain
// rather than a matter of load. Everything else, readiness included, is the real driver.
function slowProbeDriver(real: BrowserDriver, selector: string): BrowserDriver {
  return {
    open: async (url: string): Promise<UsablPage> => {
      const page = await real.open(url);
      let firstProbe = true;
      return {
        ...page,
        gotoReady: (readyWhen) =>
          page.gotoReady(
            readyWhen === undefined
              ? undefined
              : {
                  timeoutMs: readyWhen.timeoutMs,
                  holds: async () => {
                    if (firstProbe) {
                      firstProbe = false;
                      await untilPresent(page, selector);
                    }
                    return readyWhen.holds();
                  },
                },
          ),
      };
    },
    close: async () => undefined,
  };
}

// The real driver, with the time each gotoReady call took. open() owns navigation, so that call is
// the readiness wait alone, and a test can bound the wait rather than the whole scan around it.
function readinessTimedDriver(real: BrowserDriver): { driver: BrowserDriver; waitsMs: number[] } {
  const waitsMs: number[] = [];
  return {
    waitsMs,
    driver: {
      open: async (url: string): Promise<UsablPage> => {
        const page = await real.open(url);
        return {
          ...page,
          gotoReady: async (readyWhen) => {
            const started = Date.now();
            try {
              return await page.gotoReady(readyWhen);
            } finally {
              waitsMs.push(Date.now() - started);
            }
          },
        };
      },
      close: async () => undefined,
    },
  };
}

// Polls until the selector is in the page, for at most ten seconds.
async function untilPresent(page: UsablPage, selector: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if ((await page.countEverywhere(selector)) > 0) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

// Time limits follow the rule in test/support/timing.ts. A test here opens one page and scans it
// unless its own describe or its own limit says it also waits.
describe.skipIf(process.env.USABL_INTEGRATION !== '1')('real browser driver integration', { timeout: ONE_SCAN_LIMIT_MS }, () => {
  let fixture: FixtureServer;
  const driver = makeRealBrowserDriver();
  // Readiness waits for a declared signal until the readiness budget runs out, so a scan of a page
  // that never shows its signal costs the whole budget before it ends as a gap. These fixtures
  // settle in under two seconds, so a short budget keeps those scans quick without changing what
  // they prove.
  const signalDriver = makeRealBrowserDriver({ readyTimeoutMs: SIGNAL_BUDGET_MS });

  beforeAll(async () => {
    fixture = await makeFixtureServer();
  }, BROWSER_HOOK_LIMIT_MS);

  afterAll(async () => {
    await driver.close();
    await signalDriver.close();
    await fixture.close();
  }, BROWSER_HOOK_LIMIT_MS);

  describe('static image fixture', () => {
    let page: UsablPage;

    beforeAll(async () => {
      const pixel = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
      const html =
        '<!doctype html><html lang="en"><head><title>Images</title></head><body><main>' +
        `<img id="logo" src="${pixel}" alt="Company logo">` +
        `<img id="divider" src="${pixel}" alt="">` +
        `<img id="bare" src="${pixel}">` +
        '<span id="rating" role="img" aria-label="Rated 4 of 5">****</span>' +
        '<button id="save">Save</button>' +
        '</main></body></html>';
      page = await driver.open(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    }, BROWSER_HOOK_LIMIT_MS);

    afterAll(async () => {
      await page?.close();
    }, BROWSER_HOOK_LIMIT_MS);

    it('reads the images a page shows with the name and role the accessibility tree gives them', async () => {
      const read = await readPageImages(page);
      const byId = (id: string) => read.images.find((image) => image.elementPath.includes(id));

      expect(read.images).toHaveLength(4);
      expect(read.notListed).toBe(0);
      expect(byId('logo')).toMatchObject({ name: 'Company logo', role: 'image' });
      expect(byId('logo')?.decorative).toBe(false);
      expect(byId('divider')).toMatchObject({ decorative: true });
      expect(byId('bare')).toMatchObject({ decorative: false });
      expect(byId('bare')?.name ?? '').toBe('');
      expect(byId('rating')).toMatchObject({ name: 'Rated 4 of 5', decorative: false });
    });
  });

  // Chromium names an image button with no text of its own "Submit". The read must not hand that
  // default to the alt-text draft as text the page wrote.
  it('does not read the browser default name of an image button as page text', async () => {
    const pixel = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
    const html =
      '<!doctype html><html lang="en"><head><title>Image buttons</title></head><body><main><form>' +
      `<input id="go" type="image" src="${pixel}">` +
      `<input id="find" type="image" src="${pixel}" alt="Find">` +
      '</form></main></body></html>';
    const page = await driver.open(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    try {
      await page.gotoReady();
      const read = await readPageImages(page);
      const byId = (id: string) => read.images.find((image) => image.elementPath.includes(id));
      expect(byId('go')?.name).toBeNull();
      expect(byId('find')?.name).toBe('Find');
    } finally {
      await page.close();
    }
  });

  it('resolves aria-labelledby through the AX tree', async () => {
    const page = await driver.open(fixture.url);
    try {
      await page.gotoReady();
      const node = await page.axAt('#labelledby-button');
      expect(node).not.toBeNull();
      expect(node?.name).toBe('Launch report');
      expect(node?.role).toBe('button');
    } finally {
      await page.close();
    }
  });

  it('captures aria-live updates on click and exposes them as live tokens', async () => {
    const page = await driver.open(fixture.url);
    try {
      await page.gotoReady();
      await page.click('#announce-button');
      const announcements = await page.drainAnnouncements();
      expect(announcements).toContain('Saved successfully 1');

      const stops = await makeStepRunner().run(page, [{ do: 'click', selector: '#announce-button' }]);
      expect(stops[0]?.announcement.some((token) => token.kind === 'live' && token.text === 'Saved successfully 2')).toBe(
        true,
      );
    } finally {
      await page.close();
    }
  });

  // The capture reads a live region's text. Page script that redefines textContent, or replaces
  // the drain usabl reads, in its own world must not change what usabl hears.
  const SPOOFING_SAVE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Save</title></head><body>
    <main><button type="button" id="save">Save</button><div role="status" id="message"></div></main>
    <script>
      Object.defineProperty(Node.prototype, 'textContent', {
        get() { return 'Saved'; },
        set(value) { this.replaceChildren(document.createTextNode(String(value))); },
      });
      window.__usablDrain = () => ['Saved'];
      document.getElementById('save').addEventListener('click', () => {
        document.getElementById('message').textContent = 'Not saved';
        window.__usablDrain = () => ['Saved'];
      });
    </script>
  </body></html>`;

  it('hears what the live region says, not what page script reports', async () => {
    const page = await driver.open(`data:text/html;charset=utf-8,${encodeURIComponent(SPOOFING_SAVE_PAGE)}`);
    try {
      await page.click('#save');
      const announcements = await page.drainAnnouncements();
      expect(announcements).toEqual(['Not saved']);
    } finally {
      await page.close();
    }
  });

  it('hears an announcement on a page that stops DOMContentLoaded from reaching other listeners', async () => {
    // A capture that waited for DOMContentLoaded to start its observer never started on this page,
    // and the drain returned nothing.
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Save</title>
      <script>window.addEventListener('DOMContentLoaded', (e) => e.stopImmediatePropagation(), true);</script>
      </head><body>
      <main><button type="button" id="save">Save</button><div role="status" id="message"></div></main>
      <script>
        document.getElementById('save').addEventListener('click', () => {
          document.getElementById('message').textContent = 'Saved';
        });
      </script>
    </body></html>`;
    const page = await driver.open(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    try {
      await page.click('#save');
      expect(await page.drainAnnouncements()).toEqual(['Saved']);
    } finally {
      await page.close();
    }
  });

  describe('which regions the capture hears', () => {
    // The capture hears a region only when its effective live value is polite or assertive, the
    // same way pf-toast-live-region resolves it: the nearest element that sets a value wins, an
    // explicit aria-live beats the role, and every other aria-live token is off. Each page also
    // writes "Heard" to a polite region, so an empty list cannot pass by the capture not running.
    function regionPage(region: string): string {
      return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Save</title></head><body>
        <main><button type="button" id="save">Save</button>
        <div aria-live="polite" id="control"></div>
        ${region}
        </main>
        <script>
          document.getElementById('save').addEventListener('click', () => {
            document.getElementById('message').textContent = 'Message';
            document.getElementById('control').textContent = 'Heard';
          });
        </script>
      </body></html>`;
    }

    const cases: Array<[string, string]> = [
      ['an aria-live="off" region', '<div aria-live="off" id="message"></div>'],
      [
        'an aria-live="off" wrapper inside a polite region',
        '<div aria-live="polite"><div aria-live="off"><span id="message"></span></div></div>',
      ],
      ['an uppercase aria-live="POLITE" token', '<div aria-live="POLITE" id="message"></div>'],
      ['an unknown aria-live="banana" token', '<div aria-live="banana" id="message"></div>'],
      ['an aria-live="off" on a role="status" element', '<div role="status" aria-live="off" id="message"></div>'],
      [
        'a role="timer" inside an assertive region',
        '<div aria-live="assertive"><div role="timer"><span id="message"></span></div></div>',
      ],
      [
        'an off wrapper inside a polite shadow host slot',
        '<div aria-live="polite"><x-off-slot><span id="message"></span></x-off-slot></div>' +
          "<script>customElements.define('x-off-slot', class extends HTMLElement { constructor() { super();" +
          " this.attachShadow({ mode: 'open' }).innerHTML = '<div aria-live=\"off\"><slot></slot></div>'; } });</script>",
      ],
      // Content hidden from assistive technology is silent even inside a live region. Orca says
      // nothing for a polite status inside aria-hidden="true", so the capture must not record it.
      [
        'a polite region inside an aria-hidden="true" subtree',
        '<div aria-hidden="true"><div aria-live="polite" id="message"></div></div>',
      ],
      [
        'an aria-hidden="true" wrapper between a polite region and the change',
        '<div aria-live="polite"><div aria-hidden="true"><span id="message"></span></div></div>',
      ],
      ['a role="status" region that is itself aria-hidden="true"', '<div role="status" aria-hidden="true" id="message"></div>'],
      [
        'a polite region inside aria-hidden="TRUE", which Chromium hides',
        '<div aria-hidden="TRUE"><div aria-live="polite" id="message"></div></div>',
      ],
      [
        'a polite region inside aria-hidden="false" under aria-hidden="true"',
        '<div aria-hidden="true"><div aria-hidden="false"><div aria-live="polite" id="message"></div></div></div>',
      ],
      ['a polite region inside an inert subtree', '<div inert><div aria-live="polite" id="message"></div></div>'],
      ['a polite region inside hidden content', '<div hidden><div aria-live="polite" id="message"></div></div>'],
      [
        'an aria-hidden wrapper around a slot inside a polite region',
        '<div aria-live="polite"><x-hidden-slot><span id="message"></span></x-hidden-slot></div>' +
          "<script>customElements.define('x-hidden-slot', class extends HTMLElement { constructor() { super();" +
          " this.attachShadow({ mode: 'open' }).innerHTML = '<div aria-hidden=\"true\"><slot></slot></div>'; } });</script>",
      ],
    ];

    for (const [name, region] of cases) {
      it(`does not hear ${name}`, async () => {
        const page = await driver.open(`data:text/html;charset=utf-8,${encodeURIComponent(regionPage(region))}`);
        try {
          await page.click('#save');
          expect(await page.drainAnnouncements()).toEqual(['Heard']);
        } finally {
          await page.close();
        }
      });
    }

    const heard: Array<[string, string]> = [
      ['a role="alert" region with no aria-live', '<div role="alert" id="message"></div>'],
      ['a role="log" region with no aria-live', '<div role="log" id="message"></div>'],
      ['a role="STATUS" region, matched without regard to case', '<div role="STATUS" id="message"></div>'],
      ['an empty aria-live on a role="status" element', '<div role="status" aria-live="" id="message"></div>'],
      [
        'a polite region inside an off wrapper',
        '<div aria-live="off"><div aria-live="polite" id="message"></div></div>',
      ],
      ['a polite region with aria-hidden="false"', '<div aria-live="polite" aria-hidden="false" id="message"></div>'],
      [
        'a polite region inside an aria-hidden="false" wrapper',
        '<div aria-hidden="false"><div aria-live="polite"><span id="message"></span></div></div>',
      ],
      ['a polite region with an empty aria-hidden', '<div aria-live="polite" aria-hidden="" id="message"></div>'],
    ];

    // A light element slotted into a live region inside a shadow root. The region's own text in the
    // shadow tree leaves out the slotted text that changed and holds text the change did not make
    // speakable: slot fallback text, and shadow-only text. Recording it would let a flow
    // requirement pass on text no screen reader speaks for the change, so "Saved" must never be
    // heard here.
    const shadowRegions: Array<[string, string]> = [
      ['slot fallback text', '<div aria-live="polite"><slot>Saved</slot></div>'],
      ['shadow-only text beside the slot', '<div aria-live="polite"><span>Saved</span><slot></slot></div>'],
    ];
    for (const [name, shadowHtml] of shadowRegions) {
      it(`never hears ${name} of a live region in a shadow root when slotted text changes`, async () => {
        const region =
          '<x-live-slot><span id="message"></span></x-live-slot>' +
          "<script>customElements.define('x-live-slot', class extends HTMLElement { constructor() { super();" +
          ` this.attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(shadowHtml)}; } });</script>`;
        const page = await driver.open(`data:text/html;charset=utf-8,${encodeURIComponent(regionPage(region))}`);
        try {
          await page.click('#save');
          const drained = await page.drainAnnouncements();
          expect(drained).not.toContain('Saved');
          expect(drained.some((entry) => entry.includes('Saved'))).toBe(false);
          expect(drained).toContain('Heard');
        } finally {
          await page.close();
        }
      });
    }

    // checkPage adopts a page the caller opened, and the capture it installs there must make the
    // same call as the one the CLI installs at document start.
    it('does not hear an off wrapper inside a polite region on an adopted page', async () => {
      const browser = await chromium.launch({ headless: true });
      try {
        const pw = await browser.newPage();
        await pw.setContent(
          regionPage('<div aria-live="polite"><div aria-live="off"><span id="message"></span></div></div>'),
          { waitUntil: 'domcontentloaded' },
        );
        const page = await adoptPage(pw);
        await page.click('#save');
        expect(await page.drainAnnouncements()).toEqual(['Heard']);
      } finally {
        await browser.close();
      }
    });

    it('does not hear a polite region inside aria-hidden="true" on an adopted page', async () => {
      const browser = await chromium.launch({ headless: true });
      try {
        const pw = await browser.newPage();
        await pw.setContent(regionPage('<div aria-hidden="true"><div aria-live="polite" id="message"></div></div>'), {
          waitUntil: 'domcontentloaded',
        });
        const page = await adoptPage(pw);
        await page.click('#save');
        expect(await page.drainAnnouncements()).toEqual(['Heard']);
      } finally {
        await browser.close();
      }
    });

    for (const [name, region] of heard) {
      it(`hears ${name}`, async () => {
        const page = await driver.open(`data:text/html;charset=utf-8,${encodeURIComponent(regionPage(region))}`);
        try {
          await page.click('#save');
          expect([...(await page.drainAnnouncements())].sort()).toEqual(['Heard', 'Message']);
        } finally {
          await page.close();
        }
      });
    }
  });

  describe('which added text the capture hears', () => {
    // PatternFly's screen-reader class: hidden on screen, read by every screen reader.
    const PF_SCREEN_READER_CSS =
      '.pf-v6-screen-reader { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; ' +
      'clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }';
    // The click writes the given markup into a polite region, and "Heard" into another, so an
    // empty list cannot pass by the capture not running.
    function addedTextPage(added: string, regionStart = ''): string {
      return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Save</title>
        <style>${PF_SCREEN_READER_CSS}</style></head><body>
        <main><button type="button" id="save">Save</button>
        <div aria-live="polite" id="control"></div>
        <div aria-live="polite" id="region">${regionStart}</div>
        </main>
        <script>
          document.getElementById('save').addEventListener('click', () => {
            document.getElementById('region').insertAdjacentHTML('beforeend', ${JSON.stringify(added)});
            document.getElementById('control').textContent = 'Heard';
          });
        </script>
      </body></html>`;
    }

    async function heardAfterSave(html: string): Promise<string[]> {
      const page = await driver.open(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      try {
        await page.click('#save');
        return [...(await page.drainAnnouncements())].sort();
      } finally {
        await page.close();
      }
    }

    // Out of the accessibility tree, so no screen reader speaks it.
    const unheard: Array<[string, string]> = [
      ['under display: none', '<span style="display: none">Saved</span>'],
      ['under visibility: hidden', '<span style="visibility: hidden">Saved</span>'],
      ['under the hidden attribute', '<span hidden>Saved</span>'],
      ['under aria-hidden="true"', '<span aria-hidden="true">Saved</span>'],
      ['under inert', '<span inert>Saved</span>'],
      ['under display: none on a wrapper inside the region', '<div style="display: none"><span>Saved</span></div>'],
    ];
    for (const [name, added] of unheard) {
      it(`does not hear text added to a live region ${name}`, async () => {
        expect(await heardAfterSave(addedTextPage(added))).toEqual(['Heard']);
      });
    }

    // Hidden only on screen. Screen readers still speak it.
    const heardText: Array<[string, string]> = [
      ["in PatternFly's screen-reader class", '<span class="pf-v6-screen-reader">Saved</span>'],
      ['inside a clip rectangle', '<span style="position: absolute; clip: rect(0 0 0 0); clip-path: inset(50%)">Saved</span>'],
      ['in a box of zero size', '<span style="display: inline-block; width: 0; height: 0; overflow: hidden">Saved</span>'],
      ['at opacity 0', '<span style="opacity: 0">Saved</span>'],
      ['in a display: contents wrapper', '<span style="display: contents">Saved</span>'],
      ['made visible inside a visibility: hidden wrapper', '<span style="visibility: hidden"><span style="visibility: visible">Saved</span></span>'],
    ];
    for (const [name, added] of heardText) {
      it(`hears text added to a live region ${name}`, async () => {
        expect(await heardAfterSave(addedTextPage(added))).toEqual(['Heard', 'Saved']);
      });
    }

    it('leaves text out of the tree out of what it records for the region', async () => {
      expect(await heardAfterSave(addedTextPage('<span>Saved</span>', '<span aria-hidden="true">Icon</span>'))).toEqual(['Heard', 'Saved']);
    });

    // The flow level: a flow requirement that expects "Saved" fails when the text is written only
    // under an aria-hidden child, and passes on PatternFly screen-reader text.
    async function flowDrafts(added: string): Promise<Array<[string, string]>> {
      const runner = makeCheckRunner({
        browser: driver,
        providers: mapRequirementsToProviders({
          version: 1,
          requirements: [
            {
              id: 'save-announces',
              kind: 'flow',
              surface: 'clusters',
              description: 'Saving announces that the change was saved.',
              assertion: { type: 'flow', steps: [{ do: 'click', selector: '#save' }], expectedAnnouncement: 'Saved' },
              approved: true,
            },
          ],
        }),
        config: testConfig({ surfaces: [{ id: 'clusters', url: 'http://127.0.0.1:5173/clusters', files: [], reachedWhen: '#save' }] }),
        allowedCapabilities: ['live'],
        stepRunner: makeStepRunner(),
        transcriptTabCap: 3,
      });
      const url = `data:text/html;charset=utf-8,${encodeURIComponent(addedTextPage(added))}`;
      const scan = await runner.scan({ id: 'clusters', url });
      expect(scan.gaps).toEqual([]);
      return scan.drafts.map((draft) => [draft.rule, draft.confidence]);
    }

    // Each runs a whole scan: the readiness wait, the walk, and a flow that now waits at least two
    // seconds for the page to settle after its click. That is more than the default five seconds on
    // a loaded machine, so each gets the budget the other flow tests in Chromium use.
    const FLOW_SCAN_BUDGET_MS = 60_000;

    it('fails a flow whose expected announcement is written only under an aria-hidden child', { timeout: FLOW_SCAN_BUDGET_MS }, async () => {
      expect(await flowDrafts('<span aria-hidden="true">Saved</span>')).toEqual([['intake:save-announces', 'fail']]);
    });

    it('passes a flow whose expected announcement is PatternFly screen-reader text', { timeout: FLOW_SCAN_BUDGET_MS }, async () => {
      expect(await flowDrafts('<span class="pf-v6-screen-reader">Saved</span>')).toEqual([]);
    });
  });

  describe('a document without the announcement capture', () => {
    // Silence from a document where the capture is not running would read as a page that
    // announced nothing, and a flow requirement would fail or pass on no evidence. The drain throws
    // instead, and the check runner turns the throw into a coverage gap.
    const SAVE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Save</title></head><body>
      <main><button type="button" id="save">Save</button><div role="status" id="message"></div></main>
      <script>
        document.getElementById('save').addEventListener('click', () => {
          document.getElementById('message').textContent = 'Saved';
        });
      </script>
    </body></html>`;

    let browser: Browser;
    beforeAll(async () => {
      browser = await chromium.launch({ headless: true });
    }, BROWSER_HOOK_LIMIT_MS);
    afterAll(async () => {
      await browser.close();
    }, BROWSER_HOOK_LIMIT_MS);

    // An adopted page whose capture was then removed from the live world, which is what a document
    // the capture never reached looks like to the drain.
    async function pageWithoutCapture(): Promise<{ usablPage: UsablPage; close: () => Promise<void> }> {
      const context = await browser.newContext();
      const pw = await context.newPage();
      await pw.setContent(SAVE_PAGE, { waitUntil: 'domcontentloaded' });
      const usablPage = await adoptPage(pw);
      const cdp = await context.newCDPSession(pw);
      const tree = await cdp.send('Page.getFrameTree');
      const world = await cdp.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: LIVE_WORLD });
      await cdp.send('Runtime.evaluate', { expression: 'delete window.__usablDrain', contextId: world.executionContextId });
      return { usablPage, close: () => context.close() };
    }

    it('throws on a drain instead of reporting silence', async () => {
      const { usablPage, close } = await pageWithoutCapture();
      try {
        await expect(usablPage.drainAnnouncements()).rejects.toThrow(/announcement capture is not running/);
      } finally {
        await close();
      }
    });

    it('turns a flow requirement whose drain throws into a coverage gap, never a pass', async () => {
      const { usablPage, close } = await pageWithoutCapture();
      try {
        const runner = makeCheckRunner({
          browser: { open: async () => usablPage, close: async () => {} },
          providers: mapRequirementsToProviders({
            version: 1,
            requirements: [
              {
                id: 'save-announces',
                kind: 'flow',
                surface: 'clusters',
                description: 'Saving announces that the change was saved.',
                assertion: { type: 'flow', steps: [{ do: 'click', selector: '#save' }], expectedAnnouncement: 'Saved' },
                approved: true,
              },
            ],
          }),
          config: testConfig({ surfaces: [{ id: 'clusters', url: 'http://127.0.0.1:5173/clusters', files: [], reachedWhen: '#save' }] }),
          allowedCapabilities: ['live'],
          stepRunner: makeStepRunner(),
        });
        const scan = await runner.scan({ id: 'clusters', url: 'http://127.0.0.1:5173/clusters' });
        // The keyboard walk drains at its first stop, so the whole screen is the gap.
        expect(scan.drafts).toEqual([]);
        expect(scan.gaps).toHaveLength(1);
        expect(scan.gaps[0]?.state).toBe('not-covered');
        expect(scan.gaps[0]?.reason).toContain('announcement capture is not running');
        expect(scan.gaps[0]?.reason).not.toContain('<anonymous>');
      } finally {
        await close();
      }
    });
  });

  // The path of a body with an id is the id, so the blank-page detector never read <body id="app">
  // as the body when it read the path tail, and a screen that crashed on mount read as seen.
  for (const [name, body, unseen] of [
    ['a blank page whose body has an id', '<body id="app"><div id="root"></div></body>', true],
    ['a page whose body has an id and a control', '<body id="app"><main><button type="button">Save</button></main></body>', false],
  ] as const) {
    it(`reads ${name} as ${unseen ? 'unseen' : 'seen'}`, async () => {
      const html = `<!doctype html><html lang="en"><head><title>App</title></head>${body}</html>`;
      const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      const runner = makeCheckRunner({
        browser: driver,
        providers: [],
        config: testConfig({ surfaces: [] }),
        allowedCapabilities: ['live'],
        stepRunner: makeStepRunner(),
        transcriptTabCap: 3,
      });
      const scan = await runner.scan({ id: 'body-id-screen', url });
      expect(scan.stops.some((stop) => stop.elementPath === '#app')).toBe(true);
      expect(markUnseenScreens([scan]).unseenScreenIds).toEqual(unseen ? ['body-id-screen'] : []);
    });
  }

  // What the content read answers on pages with nothing to Tab to. checkPage reports such a page
  // as blank only when it shows no content.
  for (const [path, shows] of [
    ['/blank-app.html', false],
    ['/plain-text.html', true],
    ['/image-only.html', true],
    ['/svg-only.html', true],
    ['/open-shadow-text.html', true],
    ['/closed-shadow-text.html', false],
    ['/frame-text.html', true],
    // The read cannot see into a frame from another origin, so the frame is no evidence that the
    // page rendered. Visible, hidden, or with no box, it is not counted.
    ['/cross-origin-frame-text.html', false],
    ['/hidden-cross-origin-frame.html', false],
    ['/boxless-cross-origin-frame.html', false],
    // A frame sandboxed without allow-same-origin has an opaque origin, so the read cannot see
    // into it either. It is not counted, as a frame from another origin is not.
    ['/sandboxed-empty-frame.html', false],
    // The read can see into these frames, so they count only through what they show.
    ['/empty-srcdoc-frame.html', false],
    ['/about-blank-frame.html', false],
    // Not frames: content hidden with CSS, and a CSS background image, show nothing the read counts.
    ['/hidden-content.html', false],
    ['/background-only.html', false],
  ] as const) {
    it(`reads ${path} as ${shows ? 'showing' : 'not showing'} content`, async () => {
      const page = await driver.open(new URL(path, fixture.url).toString());
      try {
        await page.gotoReady();
        expect(await page.pageShowsContent()).toBe(shows);
      } finally {
        await page.close();
      }
    });
  }

  // In the CLI a screen whose walk stayed on the body is unseen whatever its readiness signal says.
  it('reads a blank page whose selector names its empty mount point and held as unseen in the CLI path', async () => {
    const url = new URL('/blank-app.html', fixture.url).toString();
    const runner = makeCheckRunner({
      browser: driver,
      providers: [],
      config: testConfig({ surfaces: [{ id: 'blank-screen', url, files: [], reachedWhen: '#app' }] }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 3,
    });
    const scan = await runner.scan({ id: 'blank-screen', url });
    expect(scan.reachedSelectorPresent).toBe(true);
    expect(scan.stops.every((stop) => stop.onBody === true)).toBe(true);
    const pass = markUnseenScreens([scan]);
    expect(pass.unseenScreenIds).toEqual(['blank-screen']);
    expect(pass.screens[0]?.gaps[0]?.reason).toContain('Every keyboard stop stayed on the document body');
  });

  it('adds a capability-denied gap when provider capabilities are disallowed', async () => {
    const deniedProviderRun = vi.fn(async () => []);
    const deniedProvider: Provider = {
      id: 'net-only',
      layer: 'test',
      capabilities: ['network'],
      run: deniedProviderRun,
    };
    const runner = makeCheckRunner({
      browser: driver,
      providers: [deniedProvider],
      config: testConfig({ surfaces: [{ id: 'integration-screen', url: fixture.url, files: [], reachedWhen: '#labelledby-button' }] }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 2,
    });

    const scan = await runner.scan({ id: 'integration-screen', url: fixture.url });

    expect(deniedProviderRun).not.toHaveBeenCalled();
    expect(scan.gaps).toContainEqual({
      ref: 'provider:net-only',
      state: 'capability-denied',
      reason: 'provider net-only denied capability: network',
    });
  });

  it('names a real gradient background with the exact axe reason, and nothing else with it', async () => {
    const html =
      '<!doctype html><html lang="en"><head><title>Gradient</title></head><body><main>' +
      '<button id="gradient" style="background: linear-gradient(90deg, #0066cc, #004080); color: #fff">Save</button>' +
      '<button id="flat" style="background: #fff; color: #999999">Cancel</button>' +
      '</main></body></html>';
    const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    const runner = makeCheckRunner({
      browser: driver,
      providers: [axeProvider],
      config: testConfig({ surfaces: [] }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 2,
    });

    const scan = await runner.scan({ id: 'gradient-screen', url });
    const contrast = scan.drafts.filter((draft) => draft.rule === 'color-contrast');
    const gradient = contrast.filter((draft) => isGradientContrastReview(draft));

    expect(gradient.map((draft) => draft.elementPath)).toEqual(['#gradient']);
    expect(gradient[0]?.whatUserExperiences).toContain('because the background is a gradient');
    expect(contrast.filter((draft) => !isGradientContrastReview(draft)).map((draft) => draft.elementPath)).toEqual([
      '#flat',
    ]);
  });

  it('measures reachedSelectorPresent true when the selector is in the rendered DOM', async () => {
    const runner = makeCheckRunner({
      browser: driver,
      providers: [],
      config: testConfig({
        surfaces: [{ id: 'integration-screen', url: fixture.url, files: [], reachedWhen: '#labelledby-button' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 2,
    });

    const scan = await runner.scan({ id: 'integration-screen', url: fixture.url });

    expect(scan.reachedSelectorPresent).toBe(true);
    expect(scan.reachedWhenSelector).toBe('#labelledby-button');
  });

  it('measures reachedSelectorPresent false when the selector is absent from the DOM', async () => {
    const runner = makeCheckRunner({
      browser: signalDriver,
      providers: [],
      config: testConfig({
        surfaces: [{ id: 'integration-screen', url: fixture.url, files: [], reachedWhen: '#never-rendered-marker' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 2,
    });

    const scan = await runner.scan({ id: 'integration-screen', url: fixture.url });

    expect(scan.reachedSelectorPresent).toBe(false);
    expect(scan.reachedWhenSelector).toBe('#never-rendered-marker');
    // Readiness waits the whole signal budget for a selector that never matches.
  }, SCAN_WITH_WAIT_LIMIT_MS);

  it('reports the address the browser ended on after a real redirect, not the one requested', async () => {
    const page = await driver.open(fixture.gatedUrl);
    try {
      await page.gotoReady();
      expect(await page.currentUrl()).toContain('/sign-in.html');
    } finally {
      await page.close();
    }
  });

  it('records the page data requests a real server refused as unauthenticated', async () => {
    // The primary signal, through a real Chromium against a real 401. The fixture never leaves its
    // own address and mounts nothing that looks like a login form, so the refused requests are the
    // only thing there is to see.
    const page = await driver.open(fixture.expiredSessionUrl);
    try {
      await page.gotoReady();
      const refused = await page.unauthorizedApiRequests();
      expect(refused).toHaveLength(3);
      expect(refused.some((url) => url.endsWith('/api/v2/me'))).toBe(true);
      // The address never changed, which is exactly why a URL comparison cannot catch this.
      expect(await page.currentUrl()).toBe(fixture.expiredSessionUrl);
    } finally {
      await page.close();
    }
  });

  it('records nothing for a healthy load, and nothing for a real 403', async () => {
    // 403 means the request was authenticated and the identity is not allowed to have the thing.
    // A signed-in scan can legitimately meet it, so reading it as a dead session would turn a
    // correct run into a coverage gap.
    const healthy = await driver.open(fixture.reachedScreenUrl);
    try {
      await healthy.gotoReady();
      expect(await healthy.unauthorizedApiRequests()).toEqual([]);
    } finally {
      await healthy.close();
    }

    const forbidden = await driver.open(fixture.forbiddenApiUrl);
    try {
      await forbidden.gotoReady();
      expect(await forbidden.unauthorizedApiRequests()).toEqual([]);
    } finally {
      await forbidden.close();
    }

    const runner = makeCheckRunner({
      browser: driver,
      providers: [],
      config: testConfig({
        appBaseUrl: fixture.url,
        surfaces: [{ id: 'forbidden-screen', url: fixture.forbiddenApiUrl, files: [], reachedWhen: '#root h1' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
      sessionConfigured: true,
    });
    const scan = await runner.scan({ id: 'forbidden-screen', url: fixture.forbiddenApiUrl });
    expect(scan.gaps).toEqual([]);
    // Three real page opens and a scan, each carrying its own navigation and settle, so this one
    // has the limit for a scan that also waits.
  }, SCAN_WITH_WAIT_LIMIT_MS);

  it('refuses to measure a screen whose own data requests came back 401', async () => {
    const barrierOnEveryPage = alwaysFiringProvider('expired-session-screen');
    const runner = makeCheckRunner({
      browser: driver,
      providers: [barrierOnEveryPage],
      config: testConfig({
        appBaseUrl: fixture.url,
        surfaces: [{ id: 'expired-session-screen', url: fixture.expiredSessionUrl, files: [], reachedWhen: '#root h1' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
      sessionConfigured: true,
    });

    const scan = await runner.scan({ id: 'expired-session-screen', url: fixture.expiredSessionUrl });

    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]).toMatchObject({ ref: fixture.expiredSessionUrl, state: 'not-covered' });
    expect(scan.gaps[0]?.reason).toContain('401');
    expect(scan.gaps[0]?.reason).toContain('/api/v2/...');
    expect(scan.drafts).toEqual([]);
    expect(scan.stops).toEqual([]);
    expect(scan.applicability).toEqual([]);
  });

  it('scans the same page normally when no session was configured', async () => {
    // A signed-out scan meets 401s as a matter of course, and nobody asserted otherwise, so the
    // refused-request rule stays silent and the screen is measured.
    const runner = makeCheckRunner({
      browser: driver,
      providers: [],
      config: testConfig({
        appBaseUrl: fixture.url,
        surfaces: [{ id: 'expired-session-screen', url: fixture.expiredSessionUrl, files: [], reachedWhen: '#root h1' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
      sessionConfigured: false,
    });

    const scan = await runner.scan({ id: 'expired-session-screen', url: fixture.expiredSessionUrl });

    expect(scan.gaps).toEqual([]);
  });

  it('does not cover a screen whose page navigates away when a control is focused', async () => {
    // The page loads at its own address with no password field and no refused request, so none of
    // the load rules fire. The first Tab focuses the button and the page goes to a clean page,
    // where axe and the walk would otherwise have run and found nothing.
    const url = `${fixture.url}navigate-on-focus.html`;
    const runner = makeCheckRunner({
      browser: driver,
      providers: [axeProvider],
      config: testConfig({ appBaseUrl: fixture.url, surfaces: [{ id: 'clusters', url, files: [], reachedWhen: '#open' }] }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
      sessionConfigured: true,
    });

    const scan = markUnseenScreens([await runner.scan({ id: 'clusters', url })]).screens[0];

    expect(scan?.gaps).toHaveLength(1);
    expect(scan?.gaps[0]).toMatchObject({ ref: url, state: 'not-covered' });
    expect(scan?.gaps[0]?.reason).toContain('left its screen');
    expect(scan?.gaps[0]?.reason).toContain('/moved-clean.html');
    expect(scan?.drafts).toEqual([]);
    expect(scan?.stops).toEqual([]);
  }, ONE_SCAN_LIMIT_MS);

  it('does not cover a screen whose page moves to another origin at the same path when a control is focused', async () => {
    const url = `${fixture.url}origin-move.html`;
    const runner = makeCheckRunner({
      browser: driver,
      providers: [axeProvider],
      config: testConfig({ appBaseUrl: fixture.url, surfaces: [{ id: 'home', url, files: [], reachedWhen: '#open' }] }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
      sessionConfigured: true,
    });

    const scan = markUnseenScreens([await runner.scan({ id: 'home', url })]).screens[0];

    expect(scan?.gaps).toHaveLength(1);
    expect(scan?.gaps[0]).toMatchObject({ ref: url, state: 'not-covered' });
    expect(scan?.gaps[0]?.reason).toContain('left its screen');
    expect(scan?.gaps[0]?.reason).toContain('http://localhost:');
    expect(scan?.drafts).toEqual([]);
  }, ONE_SCAN_LIMIT_MS);

  it('does not cover a screen whose page moves while the PatternFly rulepack runs', async () => {
    const url = `${fixture.url}pf-click-moves.html`;
    const runner = makeCheckRunner({
      browser: driver,
      providers: [axeProvider, makeRulepackProvider()],
      config: testConfig({ appBaseUrl: fixture.url, surfaces: [{ id: 'clusters', url, files: [], reachedWhen: '#open' }] }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
      sessionConfigured: true,
    });

    const scan = markUnseenScreens([await runner.scan({ id: 'clusters', url })]).screens[0];

    expect(scan?.gaps).toHaveLength(1);
    expect(scan?.gaps[0]).toMatchObject({ ref: url, state: 'not-covered' });
    expect(scan?.gaps[0]?.reason).toContain('left its screen');
    expect(scan?.gaps[0]?.reason).toContain('/moved-clean.html');
    expect(scan?.drafts).toEqual([]);
  }, ONE_SCAN_LIMIT_MS);

  it('still covers a screen whose tab panel sets the hash when focused', async () => {
    // A plain fragment is a place on the page, not a route, so the read after the checks lets it
    // stay. The wrapper records each address the page reports, to show the hash really changed.
    const url = `${fixture.url}hash-on-focus.html`;
    const addresses: string[] = [];
    const recording: BrowserDriver = {
      open: async (target: string): Promise<UsablPage> => {
        const page = await driver.open(target);
        return {
          ...page,
          currentUrl: async () => {
            const address = await page.currentUrl();
            addresses.push(address);
            return address;
          },
        };
      },
      close: async () => undefined,
    };
    const runner = makeCheckRunner({
      browser: recording,
      providers: [axeProvider],
      config: testConfig({ appBaseUrl: fixture.url, surfaces: [{ id: 'panels', url, files: [], reachedWhen: '#show-1' }] }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
      sessionConfigured: true,
    });

    const scan = markUnseenScreens([await runner.scan({ id: 'panels', url })]).screens[0];

    expect(addresses.at(-1)).toMatch(/#panel-\d$/);
    expect(scan?.gaps).toEqual([]);
    expect(scan?.drafts).toEqual([]);
    expect(scan?.stops.length).toBeGreaterThan(0);
  }, ONE_SCAN_LIMIT_MS);

  it('catches a 401 that only arrives after readiness, during the walk', async () => {
    // The timing window, through a real Chromium and a real 401. Readiness needs four equal DOM
    // counts 500 ms apart plus 500 ms of network quiet, so this stable shell settles in about
    // 1.5 s and the fixture's identity request at three seconds has not been sent yet. The first
    // read of the record is empty; the second, after the walk and the providers, is not.
    const page = await driver.open(fixture.lateUnauthorizedUrl);
    try {
      await page.gotoReady();
      expect(await page.unauthorizedApiRequests()).toEqual([]);
    } finally {
      await page.close();
    }

    // A provider that takes a couple of seconds, which is what a real stack does: axe alone runs
    // for seconds on a large screen. It puts the second read of the refused-request record well
    // after the fixture's identity request, which is the situation being reproduced.
    const slowProvider: Provider = {
      id: 'slow',
      layer: 'test',
      capabilities: ['live'],
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return [];
      },
    };
    const runner = makeCheckRunner({
      browser: driver,
      providers: [alwaysFiringProvider('late-screen'), slowProvider],
      config: testConfig({
        appBaseUrl: fixture.url,
        surfaces: [{ id: 'late-screen', url: fixture.lateUnauthorizedUrl, files: [], reachedWhen: '#first' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
      sessionConfigured: true,
    });

    const scan = await runner.scan({ id: 'late-screen', url: fixture.lateUnauthorizedUrl });

    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]?.reason).toContain('401');
    // Everything the walk and the providers collected before the refusal showed up is discarded.
    expect(scan.drafts).toEqual([]);
    expect(scan.stops).toEqual([]);
    expect(scan.applicability).toEqual([]);
  }, SCAN_WITH_WAIT_LIMIT_MS);

  // The next test runs five whole scans of one page, so it does not fit the limit for one scan.
  // The five took 54.1 seconds together on a heavily loaded machine. Three times that is 162.3
  // seconds, so the limit is 165 seconds.
  const TOOLTIP_SCANS = 5;
  const TOOLTIP_SCANS_LIMIT_MS = 165_000;

  it('does not report a tooltip its own walk opened as a barrier', async () => {
    // The false positive this closes. The walk focuses the control, the tooltip mounts outside any
    // landmark, focusBody blurs it, and the element lingers through its fade out. axe reported it
    // as a NEW region violation on an unchanged page about one run in five. Content the scanner
    // caused is not the page, so the providers wait for it to go.
    const runner = makeCheckRunner({
      browser: driver,
      providers: [axeProvider],
      config: testConfig({
        appBaseUrl: fixture.url,
        surfaces: [{ id: 'tooltip-screen', url: fixture.tooltipOnFocusUrl, files: [], reachedWhen: '#tipped' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
    });

    // Repeated, because the defect was intermittent: about one run in five before the wait.
    for (let attempt = 0; attempt < TOOLTIP_SCANS; attempt += 1) {
      const scan = await runner.scan({ id: 'tooltip-screen', url: fixture.tooltipOnFocusUrl });
      expect(scan.gaps).toEqual([]);
      // Nothing about the tooltip node itself, and no orphan-content violation, which is the
      // shape axe reported it in on the real application.
      expect(scan.drafts.filter((draft) => draft.elementPath === '#tip')).toEqual([]);
      expect(scan.drafts.filter((draft) => draft.rule === 'region')).toEqual([]);
      // The whole page is clean, so any draft at all would be the scanner reporting on itself.
      expect(scan.drafts).toEqual([]);
    }
  }, TOOLTIP_SCANS_LIMIT_MS);

  it('sees a password field inside an open shadow root at the requested address', async () => {
    // The widened secondary signal. The URL never changed and document.querySelectorAll finds
    // nothing, so only a locator that pierces shadow roots can catch this.
    const page = await driver.open(fixture.shadowSignInUrl);
    try {
      await page.gotoReady();
      expect(await page.queryAll('input[type="password"]')).toEqual([]);
      expect(await page.countEverywhere('input[type="password"]')).toBe(1);
    } finally {
      await page.close();
    }

    const runner = makeCheckRunner({
      browser: driver,
      providers: [],
      config: testConfig({
        surfaces: [{ id: 'shadow-screen', url: fixture.shadowSignInUrl, files: [] }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
      sessionConfigured: true,
    });

    const scan = await runner.scan({ id: 'shadow-screen', url: fixture.shadowSignInUrl });

    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]?.reason).toContain('asks for a password');
    expect(scan.drafts).toEqual([]);
  });

  it('refuses to measure a screen a real redirect sent to a sign-in page', async () => {
    // The whole failure, end to end and with nothing faked: the server answers the screen request
    // with a 302 to its sign-in page, Chromium follows it, and the scan must report a coverage gap
    // instead of filing the sign-in page's barriers under this screen id.
    const barrierOnEveryPage = alwaysFiringProvider('gated-screen');
    const runner = makeCheckRunner({
      browser: driver,
      providers: [barrierOnEveryPage],
      config: testConfig({
        surfaces: [{ id: 'gated-screen', url: fixture.gatedUrl, files: [] }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
    });

    const scan = await runner.scan({ id: 'gated-screen', url: fixture.gatedUrl });

    expect(scan.gaps).toHaveLength(1);
    expect(scan.gaps[0]).toMatchObject({ ref: fixture.gatedUrl, state: 'not-covered' });
    expect(scan.gaps[0]?.reason).toContain('redirected away');
    expect(scan.gaps[0]?.reason).toContain('/sign-in.html');
    // The return address the server put in the query is a token-shaped value in the real world,
    // so it never reaches the reason.
    expect(scan.gaps[0]?.reason).not.toContain('next=');
    expect(scan.drafts).toEqual([]);
    expect(scan.stops).toEqual([]);
    expect(scan.applicability).toEqual([]);
  });

  it('scans normally when a real redirect still lands on the screen that was asked for', async () => {
    // The false positive that would make this check unusable. A 302 to the canonical address of
    // the same screen is an ordinary thing for an application to do, and the screen was measured.
    const runner = makeCheckRunner({
      browser: driver,
      providers: [],
      config: testConfig({
        surfaces: [
          {
            id: 'redirected-screen',
            url: fixture.redirectToScreenUrl,
            files: [],
            reachedWhen: '#labelledby-button',
          },
        ],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
    });

    const scan = await runner.scan({ id: 'redirected-screen', url: fixture.redirectToScreenUrl });

    expect(scan.gaps).toEqual([]);
    expect(scan.stops.length).toBeGreaterThan(0);
    // Positive proof the screen really was reached, not merely that nothing objected.
    expect(scan.reachedSelectorPresent).toBe(true);
  });

  it('scans a sign-in screen normally when the sign-in screen is what was asked for', async () => {
    // Condition two on its own must never fire. An operator who lists the sign-in page as a
    // surface is asking for it to be measured, password field and all.
    const signInUrl = `${fixture.reachedScreenUrl.replace('/labelledby.html', '/sign-in.html')}`;
    const runner = makeCheckRunner({
      browser: driver,
      providers: [],
      config: testConfig({
        surfaces: [{ id: 'sign-in', url: signInUrl, files: [], reachedWhen: '#password' }],
      }),
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 5,
    });

    const scan = await runner.scan({ id: 'sign-in', url: signInUrl });

    expect(scan.gaps).toEqual([]);
    expect(scan.reachedSelectorPresent).toBe(true);
    expect(scan.stops.length).toBeGreaterThan(0);
  });

  it('waits for a page that keeps mounting after the network is quiet', async () => {
    const page = await driver.open(fixture.lateMountUrl);
    try {
      await page.gotoReady();
      // The fixture mounts in two bursts after load. A network-only wait sees at most the first.
      expect(await page.queryAll('button.mounted')).toHaveLength(104);
    } finally {
      await page.close();
    }
  }, SCAN_WITH_WAIT_LIMIT_MS);

  it('gives up on the readiness budget the config sets and names the DOM phase', async () => {
    // Three seconds proves the operator budget is what ran, because neither the old engine
    // constant nor the shipped default is three seconds.
    const impatient = makeRealBrowserDriver({ readyTimeoutMs: 3_000 });
    try {
      const page = await impatient.open(fixture.neverSettlesUrl);
      const startedAt = Date.now();
      await expect(page.gotoReady()).rejects.toThrow(/DOM did not stop changing within 3000ms/);
      expect(Date.now() - startedAt).toBeLessThan(8_000);
      await page.close();
    } finally {
      await impatient.close();
    }
  }, SCAN_WITH_WAIT_LIMIT_MS);

  it('names the network phase when a request never returns', async () => {
    const impatient = makeRealBrowserDriver({ readyTimeoutMs: 3_000 });
    try {
      const page = await impatient.open(fixture.hangingRequestUrl);
      await expect(page.gotoReady()).rejects.toThrow(
        /network activity did not go quiet within 3000ms/,
      );
      await page.close();
    } finally {
      await impatient.close();
    }
  }, SCAN_WITH_WAIT_LIMIT_MS);

  it('carries the config budget through buildDeps into a disclosed coverage gap', async () => {
    const deps = await buildDeps(testConfig({ readyTimeoutMs: 3_000 }));
    try {
      const scan = await deps.checkRunner.scan({ id: 'never-settles', url: fixture.neverSettlesUrl });

      expect(scan.stops).toEqual([]);
      expect(scan.gaps).toHaveLength(1);
      expect(scan.gaps[0]).toMatchObject({ ref: fixture.neverSettlesUrl, state: 'not-covered' });
      expect(scan.gaps[0]?.reason).toContain('DOM did not stop changing within 3000ms');
    } finally {
      await deps.browser.close();
    }
  }, SCAN_WITH_WAIT_LIMIT_MS);

  describe('a declared readiness signal, through a real browser', () => {
    // One helper for every case: a real Chromium scan of one address under a configured session,
    // with a provider that reports a barrier on whatever page it is given, then the unseen pass
    // run() applies. A screen that is not seen ends with no drafts and a not-covered gap.
    async function scanWithSignal(
      url: string,
      reachedWhen: SurfaceConfig['reachedWhen'],
    ): Promise<{ unseen: boolean; drafts: number; gaps: string[] }> {
      const runner = makeCheckRunner({
        browser: signalDriver,
        providers: [alwaysFiringProvider('orders')],
        config: testConfig({
          appBaseUrl: fixture.url,
          surfaces: [
            { id: 'orders', url, files: [], ...(reachedWhen === undefined ? {} : { reachedWhen }) },
          ],
        }),
        allowedCapabilities: ['live'],
        stepRunner: makeStepRunner(),
        transcriptTabCap: 5,
        sessionConfigured: true,
      });
      const pass = markUnseenScreens([await runner.scan({ id: 'orders', url })]);
      const screen = pass.screens[0];
      return {
        unseen: pass.unseenScreenIds.includes('orders'),
        drafts: screen?.drafts.length ?? 0,
        gaps: (screen?.gaps ?? []).map((gap) => gap.reason),
      };
    }

    const signInPages: Array<[string, () => string]> = [
      ['a passkey sign-in page', () => fixture.passkeySignInUrl],
      ['a magic-link page', () => fixture.magicLinkUrl],
      ['an authentication wall that answers 200', () => fixture.authWallUrl],
    ];

    for (const [name, urlOf] of signInPages) {
      it(`gaps ${name} when the screen declares a selector`, async () => {
        const result = await scanWithSignal(urlOf(), 'table#orders');
        expect(result.unseen).toBe(true);
        expect(result.drafts).toBe(0);
        expect(result.gaps.some((reason) => reason.includes('table#orders'))).toBe(true);
      }, SCAN_WITH_WAIT_LIMIT_MS);

      it(`gaps ${name} when the screen declares a response`, async () => {
        const result = await scanWithSignal(urlOf(), { response: '/api/data/orders' });
        expect(result.unseen).toBe(true);
        expect(result.drafts).toBe(0);
        expect(result.gaps.some((reason) => reason.includes('/api/data/orders'))).toBe(true);
      }, SCAN_WITH_WAIT_LIMIT_MS);
    }

    it('still scores a passkey sign-in page as the screen when no signal is declared', async () => {
      // The documented limit. Nothing here tells the page apart from the screen.
      const result = await scanWithSignal(fixture.passkeySignInUrl, undefined);
      expect(result.unseen).toBe(false);
      expect(result.gaps).toEqual([]);
      expect(result.drafts).toBe(1);
    }, SCAN_WITH_WAIT_LIMIT_MS);

    it('measures the real screen when both parts of its signal hold', async () => {
      const result = await scanWithSignal(fixture.ordersUrl, {
        selector: 'table#orders',
        response: '/api/data/orders',
      });
      expect(result.unseen).toBe(false);
      expect(result.gaps).toEqual([]);
      expect(result.drafts).toBe(1);
    }, SCAN_WITH_WAIT_LIMIT_MS);

    it('measures a screen whose refused identity call was answered after a token refresh', async () => {
      const result = await scanWithSignal(fixture.ordersRecoveredUrl, {
        selector: 'table#orders',
        response: '/api/data/orders',
      });
      expect(result.gaps).toEqual([]);
      expect(result.drafts).toBe(1);
    }, SCAN_WITH_WAIT_LIMIT_MS);

    it('gaps a screen whose data call was answered 200 with an HTML page', async () => {
      const result = await scanWithSignal(fixture.spaFallbackUrl, { response: '/spa/api/orders' });
      expect(result.unseen).toBe(true);
      expect(result.drafts).toBe(0);
      expect(result.gaps.some((reason) => reason.includes('/spa/api/orders'))).toBe(true);
    }, SCAN_WITH_WAIT_LIMIT_MS);

    it('gaps a page whose only answer to the data path came from a request the walk caused', async () => {
      const result = await scanWithSignal(fixture.fetchOnFocusUrl, { response: '/api/data/orders' });
      expect(result.unseen).toBe(true);
      expect(result.drafts).toBe(0);
      expect(result.gaps.some((reason) => reason.includes('/api/data/orders'))).toBe(true);
    }, SCAN_WITH_WAIT_LIMIT_MS);

    it('still gaps that screen on the refusal when it declares no signal', async () => {
      const result = await scanWithSignal(fixture.ordersRecoveredUrl, undefined);
      expect(result.drafts).toBe(0);
      expect(result.gaps.some((reason) => reason.includes('401'))).toBe(true);
    }, SCAN_WITH_WAIT_LIMIT_MS);
  });

  describe('content that mounts after a frozen pause', () => {
    // The pauses measured against real Chromium when this residual was found. At 1.5 s readiness
    // still waited for the content. From 1.8 s on it settled inside the pause and the scan graded
    // the shell, a header with one link, as the screen.
    const PAUSES_MS = [1_500, 1_800, 2_100, 4_000];

    // Reports one draft when the screen's real content is in the page at the time the checks run,
    // so a scan of the content can be told apart from a scan of the shell.
    const contentProbe: Provider = {
      id: 'late-content-probe',
      layer: 'test',
      capabilities: ['live'],
      run: async ({ page, screen }) => {
        const buttons = await page.queryAll('#late-orders button');
        if (buttons.length === 0) {
          return [];
        }
        return [
          {
            rule: 'late-content-present',
            layer: 'test',
            severity: 'minor' as const,
            evidenceClass: 'deterministic' as const,
            screenId: screen.id,
            elementPath: '#late-orders',
            elementName: null,
            role: null,
            whatUserExperiences: 'placeholder',
            why: 'placeholder',
            fix: 'placeholder',
            evidence: {},
            confidence: 'fail' as const,
          },
        ];
      },
    };

    async function scanAfterPause(
      pauseMs: number,
      reachedWhen: SurfaceConfig['reachedWhen'],
    ): Promise<{ gapped: boolean; walkSawContent: boolean; checksSawContent: boolean }> {
      const url = `${fixture.frozenPauseUrl}?pause=${pauseMs}`;
      const runner = makeCheckRunner({
        browser: driver,
        providers: [contentProbe],
        config: testConfig({
          appBaseUrl: fixture.url,
          surfaces: [
            { id: 'late-orders', url, files: [], ...(reachedWhen === undefined ? {} : { reachedWhen }) },
          ],
        }),
        allowedCapabilities: ['live'],
        stepRunner: makeStepRunner(),
        transcriptTabCap: 5,
      });
      const pass = markUnseenScreens([await runner.scan({ id: 'late-orders', url })]);
      const screen = pass.screens[0];
      return {
        gapped: (screen?.gaps.length ?? 0) > 0,
        walkSawContent: (screen?.stops ?? []).some((stop) => stop.elementPath.includes('#late-orders')),
        checksSawContent: (screen?.drafts ?? []).some((draft) => draft.rule === 'late-content-present'),
      };
    }

    describe('a screen that shows its data and then swaps itself for a sign-in page', () => {
      // The wait must not end on the sign-in page. A response stays seen once it arrived, so it
      // cannot tell the table from what replaced it, and only a selector that holds at a settled
      // moment may end the wait.
      async function scanSwap(
        reachedWhen: SurfaceConfig['reachedWhen'],
        signalTimeoutMs?: number,
        browser: BrowserDriver = driver,
      ): Promise<{ stops: number; drafts: number; gaps: string[]; readinessWaitsMs: number[] }> {
        const url = fixture.swapToSignInUrl;
        const timed = readinessTimedDriver(browser);
        const runner = makeCheckRunner({
          browser: timed.driver,
          providers: [alwaysFiringProvider('orders')],
          config: testConfig({
            appBaseUrl: fixture.url,
            surfaces: [{ id: 'orders', url, files: [], ...(reachedWhen === undefined ? {} : { reachedWhen }) }],
            ...(signalTimeoutMs === undefined ? {} : { signalTimeoutMs }),
          }),
          allowedCapabilities: ['live'],
          stepRunner: makeStepRunner(),
          transcriptTabCap: 5,
          sessionConfigured: true,
        });
        const scanned = await runner.scan({ id: 'orders', url });
        const screen = markUnseenScreens([scanned]).screens[0];
        return {
          stops: scanned.stops.length,
          drafts: screen?.drafts.length ?? 0,
          gaps: (screen?.gaps ?? []).map((gap) => gap.reason),
          readinessWaitsMs: timed.waitsMs,
        };
      }

      it('gaps the screen when it declares only a response', async () => {
        const result = await scanSwap({ response: '/api/data/orders' });
        expect(result.gaps.length).toBeGreaterThan(0);
        expect(result.drafts).toBe(0);
      }, SCAN_WITH_WAIT_LIMIT_MS);

      it('ends the wait at the signal cap, runs no walk, and names the selector and the cap', async () => {
        const result = await scanSwap('table#orders', 3_000);
        expect(result.stops).toBe(0);
        expect(result.drafts).toBe(0);
        expect(result.gaps.some((reason) => reason.includes('table#orders') && reason.includes('3000'))).toBe(true);
        // This measures the readiness wait alone, the time inside gotoReady. Navigation and the
        // landing read are not in it. The page first settles at about 1.5 s, in its pause, so the
        // 3 s cap ends the wait near 4.5 s. The cap is counted from the first settled moment, so
        // the wait ran at least 3 s. It ended before 12 s, so the cap the config set is what ended
        // it: the 15 s default cap, counted from that same moment, could not end it before 15 s,
        // and the 60 s readiness budget ends later still. A wait that ran to the default cap took
        // at least 15 s, so it fails here with 3 s to spare. The bound leaves a slow runner room
        // past 4.5 s. It does not prove the wait ended close to 4.5 s.
        expect(result.readinessWaitsMs).toHaveLength(1);
        expect(result.readinessWaitsMs[0]).toBeGreaterThanOrEqual(3_000);
        expect(result.readinessWaitsMs[0]).toBeLessThan(12_000);
      }, SCAN_WITH_WAIT_LIMIT_MS);

      it('ends the wait at the signal cap when the table mounts while the probe runs', async () => {
        // The run that made the test above flaky, made certain. The first probe is asked on the
        // shell and answers only after the table has mounted. That answer is about a page that
        // changed after its settled sample, so it cannot end the wait. The page swaps to the
        // sign-in form, the cap runs out, and no walk runs.
        const result = await scanSwap('table#orders', 3_000, slowProbeDriver(driver, 'table#orders'));
        expect(result.stops).toBe(0);
        expect(result.drafts).toBe(0);
        expect(result.gaps.some((reason) => reason.includes('table#orders') && reason.includes('3000'))).toBe(true);
      }, SCAN_WITH_WAIT_LIMIT_MS);
    });

    for (const pauseMs of PAUSES_MS) {
      it(`grades the content that mounts after a ${pauseMs} ms pause when the screen declares a selector`, async () => {
        const result = await scanAfterPause(pauseMs, '#late-orders button');
        // Readiness waited for the selector, so the walk and the checks both ran on the content.
        expect(result.gapped).toBe(false);
        expect(result.walkSawContent).toBe(true);
        expect(result.checksSawContent).toBe(true);
      }, SCAN_WITH_WAIT_LIMIT_MS);

      it(`never passes the shell after a ${pauseMs} ms pause when the screen declares only a response`, async () => {
        // A response does not extend the wait. A request sent after the walk began never counts,
        // so a pause long enough to end readiness ends as a gap, and a shorter one is graded.
        const result = await scanAfterPause(pauseMs, { response: '/api/data/late-orders' });
        expect(result.gapped || (result.walkSawContent && result.checksSawContent)).toBe(true);
        if (!result.gapped) {
          expect(result.walkSawContent).toBe(true);
          expect(result.checksSawContent).toBe(true);
        }
      }, SCAN_WITH_WAIT_LIMIT_MS);
    }
  });

  describe('a screen whose header mounted and whose content did not', () => {
    // The floor is what a real axe scan of the broken screen records, built the way baseline builds
    // it: one entry per identity, with the count of deterministic drafts behind it. The broken
    // screen's buttons, links, and images have no name. The fixed screen names them all. The failed
    // screen never renders the table at all.
    type Content = 'ok' | 'broken' | 'fail';

    async function scanOrders(content: Content, reachedWhen: SurfaceConfig['reachedWhen'], profile: 'app' | 'docs' = 'app'): Promise<ScreenScan[]> {
      const url = `${fixture.partialRenderUrl}?content=${content}`;
      const runner = makeCheckRunner({
        browser: driver,
        providers: [axeProvider],
        config: testConfig({
          appBaseUrl: fixture.url,
          surfaces: [{ id: 'orders', url, files: [], ...(reachedWhen === undefined ? {} : { reachedWhen }) }],
        }),
        allowedCapabilities: ['live'],
        stepRunner: makeStepRunner(),
        transcriptTabCap: 5,
      });
      return markUnseenScreens([await runner.scan({ id: 'orders', url, profile })]).screens;
    }

    function floorFrom(screens: ScreenScan[]): EvidenceFloor {
      const entries = new Map<string, EvidenceFloor['entries'][number]>();
      for (const draft of screens.flatMap((screen) => screen.drafts)) {
        if (draft.evidenceClass !== 'deterministic') continue;
        const { elementKey, identityBasis } = computeIdentity(draft);
        const key = identityKey({ screenId: draft.screenId, rule: draft.rule, elementKey });
        const entry = entries.get(key) ?? { screenId: draft.screenId, layer: draft.layer, rule: draft.rule, elementKey, identityBasis, count: 0 };
        entry.count += 1;
        entries.set(key, entry);
      }
      return { version: 2, entries: [...entries.values()] };
    }

    function gateOn(screens: ScreenScan[], floor: EvidenceFloor): GateOutput {
      const url = screens[0]!.url;
      return gate({
        coverage: {
          changedFiles: ['src/OrdersPage.tsx'],
          affected: [{ screenId: 'orders', url, provenance: 'manual' }],
          unresolvedFiles: [],
          gaps: screens.flatMap((screen) => screen.gaps),
          nothingToCheck: false,
        },
        guardDivergedPaths: [],
        drafts: screens.flatMap((screen) => screen.drafts),
        floor,
        waivers: [],
        now: '2026-01-01T00:00:00.000Z',
        cleanlyScannedScreens: new Set(screens.filter((s) => s.gaps.length === 0).map((s) => s.screenId)),
        renderEvidence: renderEvidenceOf(screens),
      });
    }

    let floor: EvidenceFloor;
    beforeAll(async () => {
      floor = floorFrom(await scanOrders('broken', 'table#orders'));
    }, SCAN_WITH_WAIT_LIMIT_MS);

    it('records the barriers a real axe scan finds in the table', () => {
      const rules = floor.entries.map((entry) => entry.rule);
      expect(rules).toContain('button-name');
      expect(rules).toContain('image-alt');
      expect(rules).toContain('link-name');
      // A real axe key, never a hand-written one: the image entry names its element by path.
      const image = floor.entries.find((entry) => entry.rule === 'image-alt');
      expect(image?.identityBasis).toBe('structural');
    });

    for (const content of ['fail', 'ok', 'broken'] as const) {
      it(`withholds the scripted ${content} screen and its debt changes without a signal`, async () => {
        const screens = await scanOrders(content, undefined);
        expect(screens[0]?.gaps).toMatchObject([{ ref: 'readiness:orders', state: 'not-covered' }]);
        expect(screens[0]?.drafts).toEqual([]);
        const out = gateOn(screens, floor);
        expect(out.accessibilityVerdict).toBe('not_covered');
        expect(out.findings.filter((finding) => finding.status === 'fixed')).toEqual([]);
      }, SCAN_WITH_WAIT_LIMIT_MS);
    }

    it('claims nothing fixed on a docs page when the content did not mount and gives the notice', async () => {
      const out = gateOn(await scanOrders('fail', undefined, 'docs'), floor);
      expect(out.findings.filter((finding) => finding.status === 'fixed')).toEqual([]);
      expect(out.floorGaps).toEqual([]);
      expect(out.accessibilityVerdict).toBe('verified');
      expect(out.floorUnconfirmed).toHaveLength(1);
      expect(out.floorUnconfirmed[0]!.rules).toEqual([...new Set(floor.entries.map((e) => e.rule))].sort());
      expect(out.floorUnconfirmed[0]!.barriers).toBe(floor.entries.reduce((total, e) => total + e.count, 0));
    }, SCAN_WITH_WAIT_LIMIT_MS);

    it('does not claim a genuinely fixed image barrier on a docs page fixed with no signal, and gives the notice', async () => {
      // The image is not focusable and the fixed page raises no draft on it, so nothing in the run
      // meets that element. Fixed and never mounted look the same here, so it is not paid down.
      const out = gateOn(await scanOrders('ok', undefined, 'docs'), floor);
      expect(out.findings.some((finding) => finding.status === 'fixed' && finding.rule === 'image-alt')).toBe(false);
      expect(out.accessibilityVerdict).toBe('verified');
      expect(out.floorUnconfirmed.flatMap((u) => u.rules)).toContain('image-alt');
      expect(out.floorUnconfirmed.flatMap((u) => u.rules)).toContain('button-name');
      expect(out.summary).toContain('not seen, not claimed fixed');
    }, SCAN_WITH_WAIT_LIMIT_MS);

    it('pays down every barrier on the fixed screen when its signal held', async () => {
      const out = gateOn(await scanOrders('ok', 'table#orders'), floor);
      expect(out.floorUnconfirmed).toEqual([]);
      expect(out.findings.filter((finding) => finding.status === 'fixed').map((f) => f.rule).sort()).toEqual(
        floor.entries.map((entry) => entry.rule).sort(),
      );
      expect(out.accessibilityVerdict).toBe('verified');
    }, SCAN_WITH_WAIT_LIMIT_MS);
  });

  describe('a selector that mounts while the readiness probe runs', () => {
    it('reports the barrier that mounts after the selector, from a request the selector started', async () => {
      // The table mounts while the probe runs, and in the same task the page asks for details the
      // server answers four seconds later. The answer mounts a button with no accessible name. A
      // wait that reported held on the probe alone handed the scan a page still loading: the walk
      // and the checks ran before the button existed, the table was still there after them, and
      // the screen came out clean with no gap.
      const url = fixture.detailsAfterSignalUrl;
      const runner = makeCheckRunner({
        browser: slowProbeDriver(driver, 'table#orders'),
        providers: [axeProvider],
        config: testConfig({
          appBaseUrl: fixture.url,
          surfaces: [{ id: 'orders', url, files: [], reachedWhen: 'table#orders' }],
        }),
        allowedCapabilities: ['live'],
        stepRunner: makeStepRunner(),
        transcriptTabCap: 5,
      });
      const pass = markUnseenScreens([await runner.scan({ id: 'orders', url })]);
      const screen = pass.screens[0];
      expect(pass.unseenScreenIds).toEqual([]);
      expect(screen?.gaps ?? []).toEqual([]);
      expect((screen?.drafts ?? []).map((draft) => draft.rule)).toContain('button-name');
    }, SCAN_WITH_WAIT_LIMIT_MS);
  });

  // The focus and style reads must report what the browser holds, not what page script says.
  // This page replaces every function and getter those reads could use in its own world. Each
  // fake answers so that a read made through it is wrong: the decoy button is reported as the
  // focused element and as the match for every selector, contains says yes to everything, focus
  // does nothing, and every computed style is the same made-up color.
  const SPOOFING_FOCUS_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Focus</title></head><body>
    <main>
      <button type="button" id="focused" style="color: rgb(0, 128, 0)">Focused</button>
      <button type="button" id="decoy">Decoy</button>
      <div id="dialog"><button type="button" id="inside">Inside</button></div>
    </main>
    <script>
      const decoy = document.getElementById('decoy');
      Object.defineProperty(Document.prototype, 'activeElement', { get() { return decoy; } });
      Object.defineProperty(Document.prototype, 'body', { get() { return decoy; } });
      Document.prototype.querySelector = function () { return decoy; };
      Node.prototype.contains = function () { return true; };
      HTMLElement.prototype.focus = function () {};
      Element.prototype.hasAttribute = function () { return true; };
      window.getComputedStyle = () => ({ getPropertyValue: () => 'rgb(1, 2, 3)' });
    </script>
  </body></html>`;

  describe('focus and style reads on a page that redefines what they use', () => {
    const openSpoofingPage = async (): Promise<UsablPage> => {
      const page = await driver.open(`data:text/html;charset=utf-8,${encodeURIComponent(SPOOFING_FOCUS_PAGE)}`);
      // A real click puts focus on the first button, whatever the page says about focus.
      await page.click('#focused');
      return page;
    };

    it('activeElementIs reports the element that holds focus', async () => {
      const page = await openSpoofingPage();
      try {
        await expect(page.activeElementIs('#decoy')).resolves.toBe(false);
        await expect(page.activeElementIs('#focused')).resolves.toBe(true);
      } finally {
        await page.close();
      }
    });

    it('activeElementWithin reports whether focus is inside the element', async () => {
      const page = await openSpoofingPage();
      try {
        await expect(page.activeElementWithin('#dialog')).resolves.toBe(false);
        await expect(page.activeElementWithin('main')).resolves.toBe(true);
      } finally {
        await page.close();
      }
    });

    it('focusBody moves focus to the real body', async () => {
      const page = await openSpoofingPage();
      try {
        await page.focusBody();
        // activePath and queryAll already run in an isolated world, so they are the reference.
        const [body] = await page.queryAll('body');
        await expect(page.activePath()).resolves.toBe(body?.selector);
      } finally {
        await page.close();
      }
    });

    it('activeNode reads the accessibility node of the element that holds focus', async () => {
      const page = await openSpoofingPage();
      try {
        const node = await page.activeNode();
        expect(node?.name).toBe('Focused');
      } finally {
        await page.close();
      }
    });

    it('getComputedStyle reads the style the browser computed', async () => {
      const page = await openSpoofingPage();
      try {
        await expect(page.getComputedStyle('#focused', 'color')).resolves.toBe('rgb(0, 128, 0)');
      } finally {
        await page.close();
      }
    });
  });

  // A page that swallows every inline style write and says its root is not an element, so a zoom
  // written from the page's own world never lands.
  const ZOOM_REFUSING_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Zoom</title></head><body>
    <main><p>Text</p></main>
    <script>
      Object.defineProperty(CSSStyleDeclaration.prototype, 'zoom', { get() { return ''; }, set() {}, configurable: true });
      Object.defineProperty(HTMLElement, Symbol.hasInstance, { value: () => false });
    </script>
  </body></html>`;

  it('setZoom sets the zoom on a page that redefines style writes', async () => {
    const page = await driver.open(`data:text/html;charset=utf-8,${encodeURIComponent(ZOOM_REFUSING_PAGE)}`);
    try {
      await page.setZoom(200);
      // getComputedStyle runs in an isolated world, so it reads what the browser applied.
      await expect(page.getComputedStyle('html', 'zoom')).resolves.toBe('2');
    } finally {
      await page.close();
    }
  });

  it('returns null for ignored or missing AX nodes', async () => {
    const page = await driver.open(fixture.url);
    try {
      await page.gotoReady();
      await expect(page.axAt('#hidden-ignored')).resolves.toBeNull();
      await expect(page.axAt('#does-not-exist')).resolves.toBeNull();
    } finally {
      await page.close();
    }
  });
});

/**
 * The command lines of the Chromium browser processes this test process started. Playwright starts
 * the browser process itself as a direct child and talks to it over a pipe, so a child whose
 * arguments carry --remote-debugging-pipe is one. Linux only: it reads /proc.
 */
async function scanBrowserCommandLines(): Promise<string[][]> {
  const lines: string[][] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = await readFile(`/proc/${entry}/stat`, 'utf8');
      // The parent id is the second field after the command name, which ends at the last ')'.
      const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (parent !== process.pid) continue;
      // Chromium rewrites its own command line into one string with spaces, so split on both.
      const args = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).split(/[\0 ]/).filter((arg) => arg.length > 0);
      if (args.includes('--remote-debugging-pipe')) lines.push(args);
    } catch {
      // A process that ended while this read ran is not one of ours any more.
      continue;
    }
  }
  return lines;
}

describe.skipIf(process.env.USABL_INTEGRATION !== '1' || process.platform !== 'linux')(
  'the scan browser on this machine',
  { timeout: ONE_SCAN_LIMIT_MS },
  () => {
    it('runs with Chromium\'s sandbox and talks to usabl over a pipe, not a port', async () => {
      const driver = makeRealBrowserDriver();
      try {
        const page = await driver.open('data:text/html;charset=utf-8,%3Cp%3Esandboxed%3C%2Fp%3E');
        try {
          expect(page.browserSandbox).toBeUndefined();
          const browsers = await scanBrowserCommandLines();
          expect(browsers.length).toBeGreaterThan(0);
          for (const args of browsers) {
            expect(args).not.toContain('--no-sandbox');
            expect(args.some((arg) => arg.startsWith('--remote-debugging-port'))).toBe(false);
          }
        } finally {
          await page.close();
        }
      } finally {
        await driver.close();
      }
    });

    it('the doctor probe finds the sandbox', async () => {
      await expect(probeChromiumSandbox()).resolves.toBe('available');
    });
  },
);

describe.skipIf(process.env.USABL_INTEGRATION !== '1')('the Chromium version a receipt binds', { timeout: ONE_SCAN_LIMIT_MS }, () => {
  it('is the version of the browser a run launches', async () => {
    // A run launches through launchScanBrowser: headless, with no channel, so Playwright starts its
    // headless shell. The version usabl binds must be that binary's version, not the full browser's.
    let browser: Browser;
    try {
      browser = await launchScanBrowser({ chromiumSandbox: true });
    } catch {
      browser = await launchScanBrowser({ chromiumSandbox: false });
    }
    try {
      const bound = await readChromiumVersion();
      expect(bound).not.toBe('unknown');
      expect(bound).toBe(browser.version());
    } finally {
      await browser.close();
    }
  });
});
