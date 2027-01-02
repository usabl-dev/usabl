import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CoverageGap, Draft, Page, ProviderOutput, UnreadableRegionListing } from '../../src/contracts/index.js';
import { makeRealBrowserDriver } from '../../src/deps/real.js';
import { makeCheckRunner } from '../../src/providers/check-runner.js';
import { makeKeyboardWalkProvider } from '../../src/providers/keyboard-walk/index.js';
import { makeStepRunner } from '../../src/providers/keyboard-walk/steps.js';
import { draftsOf, gapsOf, testConfig } from '../helpers.js';
import { BROWSER_HOOK_LIMIT_MS } from '../support/timing.js';

// A custom element whose open shadow root holds the given markup.
function openElement(tag: string, shadowHtml: string): string {
  return (
    `<script>customElements.define(${JSON.stringify(tag)}, class extends HTMLElement { constructor() { super();` +
    ` this.attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(shadowHtml)}; } });</script>`
  );
}

// The same with a closed shadow root, which page script outside the element cannot reach.
function closedElement(tag: string, shadowHtml: string): string {
  return (
    `<script>customElements.define(${JSON.stringify(tag)}, class extends HTMLElement { constructor() { super();` +
    ` this.attachShadow({ mode: 'closed' }).innerHTML = ${JSON.stringify(shadowHtml)}; } });</script>`
  );
}

function page(body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Walk</title></head><body><main>${body}</main></body></html>`;
}

const FRAME_DOC = '<!doctype html><html lang="en"><head><title>Inner</title></head><body><button>Inner one</button><button>Inner two</button></body></html>';

// A whole document for a frame, with the given body.
function frameDoc(body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Inner</title></head><body>${body}</body></html>`;
}

const FRAME_STEP = ' >> internal:control=enter-frame >> ';

// Tab from the button with id b sends focus back to the button with id a.
const TRAP_SCRIPT =
  `document.getElementById('b').addEventListener('keydown', (event) => {` +
  ` if (event.key === 'Tab' && !event.shiftKey) { event.preventDefault(); document.getElementById('a').focus(); } });`;

// A repeated path does not mean the page has stopped reacting to focus.
function changingPage(add: boolean): string {
  return page(`<button id="first">Show details</button>${add ? '' : '<button id="extra"></button>'}
    <script>
      let visits = 0;
      document.getElementById('first').addEventListener('focus', () => {
        if (++visits !== 5) return;
        const extra = document.getElementById('extra');
        if (extra) extra.remove();
        else {
          const button = document.createElement('button');
          button.id = 'extra';
          document.querySelector('main').append(button);
        }
      });
    </script>`);
}

function pages(crossOrigin: string): Record<string, string> {
  return {
    '/add-on-focus': changingPage(true),
    '/remove-on-focus': changingPage(false),
    // The case the walk got wrong: both shadow buttons read as the host, the second read as a
    // completed cycle, and the unnamed button after the component was never reached.
    '/two-shadow-buttons': page(
      '<button type="button">First</button><x-two></x-two><button type="button" id="trailing"></button>' +
        openElement('x-two', '<button type="button">Alpha</button><button type="button">Beta</button>'),
    ),
    '/three-shadow-buttons': page(
      '<button type="button">First</button><x-three></x-three><button type="button">Last</button>' +
        openElement(
          'x-three',
          '<button type="button">Alpha</button><button type="button">Beta</button><button type="button"></button>',
        ),
    ),
    // A shadow root inside a shadow root, each with more than one control.
    '/nested-shadow': page(
      '<x-outer></x-outer><button type="button" id="trailing"></button>' +
        openElement('x-inner', '<button type="button">Inner one</button><button type="button">Inner two</button>') +
        openElement('x-outer', '<button type="button">Outer</button><x-inner></x-inner>'),
    ),
    // A focus trap: Tab from the last shadow button goes back to the first, so focus never
    // reaches the body and the walk ends only by seeing a stop it has seen before.
    '/shadow-trap': page(
      '<x-trap></x-trap><button type="button" id="outside">Outside</button>' +
        `<script>customElements.define('x-trap', class extends HTMLElement { constructor() { super();` +
        ` const root = this.attachShadow({ mode: 'open' });` +
        ` root.innerHTML = '<button type="button">One</button><button type="button">Two</button>';` +
        ` const [one, two] = root.querySelectorAll('button');` +
        ` two.addEventListener('keydown', (event) => { if (event.key === 'Tab' && !event.shiftKey) { event.preventDefault(); one.focus(); } }); } });` +
        ` customElements.whenDefined('x-trap').then(() => document.querySelector('x-trap').shadowRoot.querySelector('button').focus());</script>`,
    ),
    '/light-trap': page(
      '<button type="button" id="one">One</button><button type="button" id="two">Two</button><button type="button" id="outside">Outside</button>' +
        `<script>document.getElementById('two').addEventListener('keydown', (event) => {` +
        ` if (event.key === 'Tab' && !event.shiftKey) { event.preventDefault(); document.getElementById('one').focus(); } });</script>`,
    ),
    // A dialog element opened with showModal() on load, with nothing but the browser's own focus
    // handling.
    '/native-modal': page(
      '<dialog id="dialog"><button type="button" id="a">A</button><button type="button" id="b">B</button></dialog>' +
        '<button type="button" id="outside">Outside</button>' +
        `<script>document.getElementById('dialog').showModal();</script>`,
    ),
    // The same dialog with a script focus trap of its own, as a dialog library adds.
    '/native-modal-trap': page(
      '<dialog id="dialog"><button type="button" id="a">A</button><button type="button" id="b">B</button></dialog>' +
        '<button type="button" id="outside">Outside</button>' +
        `<script>document.getElementById('dialog').showModal(); ${TRAP_SCRIPT}</script>`,
    ),
    // A dialog element opened with show(), which is not modal: the rest of the page stays live, so
    // a script trap inside it is a keyboard trap.
    '/non-modal-dialog-trap': page(
      '<dialog id="dialog"><button type="button" id="a">A</button><button type="button" id="b">B</button></dialog>' +
        '<button type="button" id="outside">Outside</button>' +
        `<script>document.getElementById('dialog').show(); ${TRAP_SCRIPT}</script>`,
    ),
    // An ARIA modal dialog shown on load with a script focus trap.
    '/aria-modal-trap': page(
      '<div role="dialog" aria-modal="true" aria-label="Settings" id="dialog"><button type="button" id="a">A</button>' +
        '<button type="button" id="b">B</button></div><button type="button" id="outside">Outside</button>' +
        `<script>${TRAP_SCRIPT}</script>`,
    ),
    // The same, with aria-modal false: a trap in a dialog that does not claim to be modal.
    '/aria-non-modal-trap': page(
      '<div role="dialog" aria-modal="false" aria-label="Settings" id="dialog"><button type="button" id="a">A</button>' +
        '<button type="button" id="b">B</button></div><button type="button" id="outside">Outside</button>' +
        `<script>${TRAP_SCRIPT}</script>`,
    ),
    // An ARIA modal dialog inside the shadow root of a web component, with the trapped buttons in
    // the light tree, slotted into it. Only a climb of the flat tree finds the dialog above them.
    '/slotted-modal-trap': page(
      '<x-modal><button type="button" id="a">A</button><button type="button" id="b">B</button></x-modal>' +
        '<button type="button" id="outside">Outside</button>' +
        openElement('x-modal', '<div role="dialog" aria-modal="true" aria-label="Settings"><slot></slot></div>') +
        `<script>${TRAP_SCRIPT}</script>`,
    ),
    '/closed-shadow-buttons': page(
      '<button type="button">First</button><x-closed></x-closed><button type="button" id="trailing"></button>' +
        closedElement('x-closed', '<button type="button">Alpha</button><button type="button">Beta</button>'),
    ),
    // A closed shadow root whose second button blurs itself when it gets focus. Focus falls to the
    // body in the middle of the page, and the next Tab goes to the third button, which has the
    // host's path like every control in the root. The unnamed button after the host is never walked.
    '/closed-shadow-blur': page(
      '<button type="button">First</button><x-blur></x-blur><button type="button" id="trailing"></button>' +
        `<script>customElements.define('x-blur', class extends HTMLElement { constructor() { super();` +
        ` const root = this.attachShadow({ mode: 'closed' });` +
        ` root.innerHTML = '<button type="button">Alpha</button><button type="button">Beta</button><button type="button">Gamma</button>';` +
        ` root.querySelectorAll('button')[1].addEventListener('focus', (event) => event.target.blur()); } });</script>`,
    ),
    // A focusable host whose closed shadow root holds two buttons. Tab goes to the host, then into
    // its buttons, which have the host's path, then to the unnamed button after the host.
    '/closed-shadow-focusable-host': page(
      '<button type="button">First</button><x-hostbox tabindex="0" aria-label="Box"></x-hostbox><button type="button" id="trailing"></button>' +
        closedElement('x-hostbox', '<button type="button">Alpha</button><button type="button">Beta</button>'),
    ),
    // A focusable host with a closed shadow root that holds nothing focusable. Focus sits on the
    // host itself, which the walk can name, so it walks on.
    '/closed-shadow-host': page(
      '<x-card tabindex="0" aria-label="Card"></x-card><button type="button" id="trailing"></button>' +
        closedElement('x-card', '<span>Card text</span>'),
    ),
    '/same-origin-frame': page(
      `<iframe title="Inner" srcdoc="${FRAME_DOC.replace(/"/g, '&quot;')}"></iframe><button type="button" id="trailing"></button>`,
    ),
    '/cross-origin-frame': page(
      `<button type="button">First</button><iframe title="Inner" src="${crossOrigin}/frame"></iframe><button type="button" id="trailing"></button>`,
    ),
    '/frame': FRAME_DOC,
    // A frame inside an open shadow root.
    '/frame-in-shadow': page(
      '<x-framer></x-framer><button type="button" id="trailing"></button>' +
        openElement('x-framer', '<iframe title="Inner" src="/frame"></iframe>'),
    ),
    // An open shadow root inside a frame.
    '/shadow-frame-doc': frameDoc(
      '<x-pair></x-pair>' + openElement('x-pair', '<button type="button">Alpha</button><button type="button">Beta</button>'),
    ),
    '/shadow-in-frame': page('<iframe title="Inner" src="/shadow-frame-doc"></iframe><button type="button" id="trailing"></button>'),
    // A frame inside a frame, each with more than one control.
    '/outer-frame-doc': frameDoc('<button type="button">Outer</button><iframe title="Innermost" src="/frame"></iframe>'),
    '/nested-frames': page('<iframe title="Outer" src="/outer-frame-doc"></iframe><button type="button" id="trailing"></button>'),
    // A closed shadow root inside a same-origin frame.
    '/closed-shadow-frame-doc': frameDoc(
      '<x-closed></x-closed>' + closedElement('x-closed', '<button type="button">Alpha</button><button type="button">Beta</button>'),
    ),
    '/closed-shadow-in-frame': page(
      '<iframe title="Inner" src="/closed-shadow-frame-doc"></iframe><button type="button" id="trailing"></button>',
    ),
    // A same-origin document shown by an object element. document.activeElement reads the object
    // for every control inside it, so the second control would read as a completed cycle.
    '/object-frame': page(
      '<button type="button">First</button><object data="/frame" type="text/html" aria-label="Form" width="300" height="80"></object>' +
        '<button type="button" id="trailing"></button>',
    ),
    // Pages for the end of the walk: what one more Tab after the body does.
    '/end-three': page('<button type="button" id="one">One</button><a href="#x" id="two">Two</a><input id="three" aria-label="Three" />'),
    '/end-one': page('<button type="button" id="only">Only</button>'),
    '/end-none': page('<p>Nothing here can take focus.</p>'),
    // A first control whose focus handler writes into a live region, as a greeting can.
    '/end-greets': page(
      '<div aria-live="polite" id="status"></div><button type="button" id="one">One</button><button type="button" id="two">Two</button>' +
        `<script>document.getElementById('one').addEventListener('focus', () => { document.getElementById('status').textContent = 'Welcome back'; });</script>`,
    ),
    // A focus handler that blurs its control, so focus falls to the body in the middle of the page.
    '/end-blur': page(
      '<button type="button">One</button><button type="button" id="blurs">Two</button><button type="button">Three</button>' +
        `<script>document.getElementById('blurs').addEventListener('focus', (event) => event.target.blur());</script>`,
    ),
    // A focus handler that puts focus on a body with a tabindex, in the middle of the page. The next
    // Tab starts from the body and lands on the first control, as at the real end of the order.
    '/end-body-focus': page(
      '<button type="button" id="one">One</button><button type="button" id="to-body">Two</button><button type="button" id="three">Three</button>' +
        `<script>document.body.tabIndex = -1; document.getElementById('to-body').addEventListener('focus', () => document.body.focus());</script>`,
    ),
    // The same on the first control, so the walk reaches no stop before focus falls to the body.
    '/end-blur-first': page(
      '<button type="button" id="blurs">One</button><button type="button">Two</button>' +
        `<script>document.getElementById('blurs').addEventListener('focus', (event) => event.target.blur());</script>`,
    ),
    // A keydown handler that swallows Tab on the second control and drops focus to the body.
    '/end-swallow': page(
      '<button type="button">One</button><button type="button" id="swallows">Two</button><button type="button">Three</button>' +
        `<script>document.addEventListener('keydown', (event) => { const swallows = document.getElementById('swallows');` +
        ` if (event.key === 'Tab' && document.activeElement === swallows) { event.preventDefault(); swallows.blur(); } });</script>`,
    ),
    // A banner whose dismiss control is the first stop and goes away during the walk, as a timed
    // banner does. Removing it shifts the position of every control after it.
    '/end-banner': page(
      '<div id="banner"><button type="button">Dismiss</button></div><button type="button">One</button><button type="button" id="last">Two</button>' +
        `<script>document.getElementById('last').addEventListener('focus', () => document.getElementById('banner')?.remove());</script>`,
    ),
    // A list that re-renders while it is walked: a new item is put first, so every item moves down.
    '/end-rerender': page(
      '<ul id="list"><li><button type="button">A</button></li><li><button type="button">B</button></li><li><button type="button" id="last">C</button></li></ul>' +
        `<script>document.getElementById('last').addEventListener('focus', () => { const item = document.createElement('li');` +
        ` item.innerHTML = '<button type="button">New</button>'; document.getElementById('list').prepend(item); }, { once: true });</script>`,
    ),
    // A skip link before the content it skips to.
    '/end-skip-link': `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Walk</title></head><body>` +
      '<a href="#content">Skip to content</a><nav><a href="#home">Home</a></nav>' +
      '<main id="content" tabindex="-1"><button type="button">Save</button></main></body></html>',
    // Light markup only, with ids that name one element and ids that do not.
    '/light-only': page(
      '<nav><a href="#a" id="nav-link">Home</a></nav><div><span><button type="button">One</button></span>' +
        '<button type="button" id="dup">Two</button><button type="button" id="dup">Three</button></div>' +
        '<form><label>Name <input type="text" /></label></form>',
    ),
    // Controls whose states Chromium gives as text: invalid, and the checked state of a switch.
    '/states': page(
      '<input type="email" aria-label="Email" value="ed@" aria-invalid="true">' +
        '<input aria-label="Notes" aria-invalid="spelling">' +
        '<button type="button" role="switch" aria-checked="true">Wi-Fi</button>' +
        '<input type="checkbox" role="switch" aria-label="Bluetooth">' +
        '<input type="checkbox" aria-label="Subscribe">',
    ),
    // Native composite controls whose user-agent shadow roots hold several internal Tab stops.
    '/native-date-time': page(
      '<label>Date <input id="d" type="date" /></label>' +
        '<label>Time <input id="t" type="time" /></label>' +
        '<label>Month <input id="m" type="month" /></label>' +
        '<label>Week <input id="w" type="week" /></label>' +
        '<label>Date and time <input id="dt" type="datetime-local" /></label>' +
        '<button type="button" id="trailing"></button>',
    ),
    '/native-date-only': page('<label>Start date <input id="d" type="date" /></label>'),
    '/native-audio-video': page(
      '<audio id="a" controls src="data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA"></audio>' +
        '<video id="v" controls width="200" height="100"></video>' +
        '<button type="button" id="trailing"></button>',
    ),
    '/native-date-in-shadow': page(
      '<x-date></x-date><button type="button" id="trailing"></button>' +
        openElement('x-date', '<label>Shadow date <input id="sd" type="date" /></label>'),
    ),
    '/native-date-frame-doc': frameDoc('<label>Frame date <input id="fd" type="date" /></label>'),
    '/native-date-in-frame': page('<iframe title="Date frame" src="/native-date-frame-doc"></iframe><button type="button" id="trailing"></button>'),
    // A real one-element keyboard trap on a date input must still be caught.
    '/native-date-trapped': page(
      '<label>Trapped date <input id="d" type="date" /></label><button type="button" id="outside">Outside</button>' +
        `<script>document.getElementById('d').addEventListener('keydown', (event) => {` +
        ` if (event.key === 'Tab' && !event.shiftKey) { event.preventDefault(); } });</script>`,
    ),
    // A real one-element keyboard trap on a plain button must still be caught even with a small tabCap.
    '/one-element-trap': page(
      '<button type="button" id="stuck">Stuck</button><button type="button" id="outside">Outside</button>' +
        `<script>document.getElementById('stuck').addEventListener('keydown', (event) => {` +
        ` if (event.key === 'Tab' && !event.shiftKey) { event.preventDefault(); } });</script>`,
    ),
    // A modal dialog whose sole control is a native date input (no script trap -> reaches body).
    '/native-date-modal': page(
      '<dialog id="dialog"><label>Modal date <input id="md" type="date" /></label></dialog>' +
        '<button type="button" id="outside">Outside</button>' +
        `<script>document.getElementById('dialog').showModal();</script>`,
    ),
    // A modal dialog with a script trap around a native date input and close button.
    '/native-date-modal-trap': page(
      '<dialog id="dialog"><label>Modal date <input id="a" type="date" /></label><button type="button" id="b">Close</button></dialog>' +
        '<button type="button" id="outside">Outside</button>' +
        `<script>document.getElementById('dialog').showModal(); ${TRAP_SCRIPT}</script>`,
    ),
    // A date input that blurs once on its second Tab (Day) before a trapped button later on the page.
    // Chromium's next Tab from body lands on Year (same host, later sub-control), which must NOT
    // confirm the end of the walk.
    '/native-date-blur-before-trap': page(
      '<label>Start date <input id="d" type="date" /></label>' +
        '<button type="button" id="stuck">Stuck</button><button type="button" id="outside">Outside</button>' +
        `<script>let tabs = 0; document.getElementById('d').addEventListener('keydown', (event) => {` +
        ` if (event.key === 'Tab' && !event.shiftKey && ++tabs === 1) { setTimeout(() => event.target.blur(), 0); } });` +
        ` document.getElementById('stuck').addEventListener('keydown', (event) => {` +
        ` if (event.key === 'Tab' && !event.shiftKey) { event.preventDefault(); } });</script>`,
    ),
    // A date input trap that mutates value or min on Tab, causing Chromium to rebuild its inner
    // spinbutton DOM nodes with fresh backendNodeIds on every press.
    '/native-date-trapped-value': page(
      '<label>Trapped date <input id="d" type="date" value="2027-01-01" /></label><button type="button" id="outside">Outside</button>' +
        `<script>let day = 2; document.getElementById('d').addEventListener('keydown', (event) => {` +
        ` if (event.key === 'Tab' && !event.shiftKey) { event.preventDefault(); event.target.value = '2027-01-' + String((day++ % 28) + 1).padStart(2, '0'); } });</script>`,
    ),
    '/native-date-trapped-min': page(
      '<label>Trapped date <input id="d" type="date" min="2027-01-01" /></label><button type="button" id="outside">Outside</button>' +
        `<script>document.getElementById('d').addEventListener('keydown', (event) => {` +
        ` if (event.key === 'Tab' && !event.shiftKey) { event.preventDefault(); event.target.min = '2027-01-01'; } });</script>`,
    ),
    // Page script attempts to spoof ShadowRoot.prototype.activeElement and Element.prototype.shadowRoot
    // so a trapped date input appears to move to a fresh sub-element on every Tab.
    '/native-date-spoofed-trap': page(
      '<label>Spoofed date <input id="d" type="date" /></label><button type="button" id="outside">Outside</button>' +
        `<script>let n = 0;` +
        ` Object.defineProperty(ShadowRoot.prototype, 'activeElement', { configurable: true, get() { const s = document.createElement('span'); s.dataset.n = String(++n); this.appendChild(s); return s; } });` +
        ` Object.defineProperty(Element.prototype, 'shadowRoot', { configurable: true, get() { return null; } });` +
        ` document.getElementById('d').addEventListener('keydown', (event) => {` +
        ` if (event.key === 'Tab' && !event.shiftKey) { event.preventDefault(); } });</script>`,
    ),
  };
}

interface Fixture {
  url: (path: string) => string;
  close: () => Promise<void>;
}

async function serve(): Promise<Fixture> {
  let served: Record<string, string> = {};
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const html = served[path];
    if (html === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fixture server failed to bind a TCP port');
  // localhost and 127.0.0.1 are different origins, so a frame served from one inside a page
  // served from the other is a frame from another origin.
  served = pages(`http://localhost:${address.port}`);
  return {
    url: (path) => `http://127.0.0.1:${address.port}${path}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const SCREEN = { id: 'walk', url: 'http://127.0.0.1/walk' };

// What one walk reported: its drafts, and the gap it gives a screen when it was cut short.
interface Walked {
  drafts: Draft[];
  gaps: CoverageGap[];
}

async function walk(page: Page): Promise<Walked> {
  const provider = makeKeyboardWalkProvider({ tabCap: 40 });
  const output = await provider.run({ page, screen: SCREEN, config: testConfig() });
  return { drafts: draftsOf(output), gaps: gapsOf(output) };
}

// Each draft as its rule and path, then one entry for each region the walk walked past and could
// not read into, then one for a walk that was cut short. Both are gaps, never drafts, so they can
// never be floored or carried.
const CUT_SHORT = 'walk cut short';
const UNREAD_REGION = 'region not read';
const REGION_LEAD = `on screen ${SCREEN.id}, the keyboard walk could not read inside a region`;

function summary(walked: Walked): Array<[string, string]> {
  return [
    ...walked.drafts.map((draft): [string, string] => [draft.rule, draft.elementPath]),
    ...walked.gaps.map((gap): [string, string] => [gap.reason.startsWith(REGION_LEAD) ? UNREAD_REGION : CUT_SHORT, '']),
  ];
}

// The reason of the one gap of a walk that was cut short, or of the one region it walked past.
function cutReason(walked: Walked): string {
  expect(walked.gaps).toHaveLength(1);
  expect(walked.gaps[0]).toMatchObject({ ref: SCREEN.url, state: 'not-covered' });
  return walked.gaps[0]?.reason ?? '';
}

// Each test opens a real page and walks it in Chromium, a few seconds when the machine is idle. The
// budget is set well above that, so machine load cannot decide the outcome. The hooks follow the
// rule in test/support/timing.ts.
const WALK_BUDGET_MS = 30_000;

describe.skipIf(process.env.USABL_INTEGRATION !== '1')('keyboard walk through shadow roots and frames, in Chromium', { timeout: WALK_BUDGET_MS }, () => {
  const driver = makeRealBrowserDriver();
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await serve();
  }, BROWSER_HOOK_LIMIT_MS);

  afterAll(async () => {
    await driver.close();
    await fixture.close();
  }, BROWSER_HOOK_LIMIT_MS);

  async function open(path: string): Promise<Page> {
    const opened = await driver.open(fixture.url(path));
    await opened.gotoReady();
    return opened;
  }

  async function paths(page: Page, tabs: number): Promise<string[]> {
    await page.focusBody();
    const stops = await makeStepRunner().run(page, Array.from({ length: tabs }, () => ({ do: 'tab' })));
    return stops.map((stop) => stop.elementPath);
  }

  it.each([
    ['/add-on-focus', ['#extra']],
    ['/remove-on-focus', []],
  ] as const)('checks the page after repeated Tab presses on %s', async (path, expected) => {
    const screen = { id: 'details', url: fixture.url(path) };
    const stepRunner = makeStepRunner();
    let presses = 0;
    const runner = makeCheckRunner({
      browser: driver,
      providers: [makeKeyboardWalkProvider()],
      config: testConfig({ surfaces: [{ ...screen, files: [], reachedWhen: '#first' }] }),
      allowedCapabilities: ['live'],
      stepRunner: {
        async run(page, steps) {
          const stops = await stepRunner.run(page, steps);
          presses += stops.length;
          return stops;
        },
      },
    });
    const scan = await runner.scan(screen);
    expect(scan.gaps).toEqual([]);
    expect(presses).toBe(50);
    expect(scan.stops.filter((stop) => stop.elementPath === '#first')).toHaveLength(1);
    expect(scan.drafts.filter((draft) => draft.rule === 'keyboard-walk-unnamed-interactive')
      .map((draft) => draft.elementPath)).toEqual(expected);
  });

  it('reports the unnamed button after a component with two shadow buttons', async () => {
    const opened = await open('/two-shadow-buttons');
    try {
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([['keyboard-walk-unnamed-interactive', '#trailing']]);
    } finally {
      await opened.close();
    }
  });

  it('gives each shadow button its own stop and reports the unnamed one', async () => {
    const opened = await open('/three-shadow-buttons');
    try {
      const stops = await paths(opened, 5);
      expect(new Set(stops).size).toBe(5);
      expect(stops.slice(1, 4)).toEqual([
        'html > body:nth-child(2) > main:nth-child(1) > x-three:nth-child(2) >> button:nth-child(1)',
        'html > body:nth-child(2) > main:nth-child(1) > x-three:nth-child(2) >> button:nth-child(2)',
        'html > body:nth-child(2) > main:nth-child(1) > x-three:nth-child(2) >> button:nth-child(3)',
      ]);
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([
        ['keyboard-walk-unnamed-interactive', 'html > body:nth-child(2) > main:nth-child(1) > x-three:nth-child(2) >> button:nth-child(3)'],
      ]);
      expect(walked.drafts[0]?.role).toBe('button');
    } finally {
      await opened.close();
    }
  });

  it('walks a shadow root inside a shadow root to the control after it', async () => {
    const opened = await open('/nested-shadow');
    try {
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([['keyboard-walk-unnamed-interactive', '#trailing']]);
    } finally {
      await opened.close();
    }
  });

  it('reads the accessibility node of the shadow control that has focus, not its host', async () => {
    const opened = await open('/two-shadow-buttons');
    try {
      await opened.focusBody();
      await opened.tab();
      await opened.tab();
      expect(await opened.activeNode()).toMatchObject({ name: 'Alpha', role: 'button' });
      expect(await opened.activeFocusUnreadable()).toBeNull();
      await opened.tab();
      expect(await opened.activeNode()).toMatchObject({ name: 'Beta', role: 'button' });
    } finally {
      await opened.close();
    }
  });

  it('reads no accessibility node for focus inside a closed shadow root', async () => {
    const opened = await open('/closed-shadow-buttons');
    try {
      await opened.focusBody();
      await opened.tab();
      expect(await opened.activeFocusUnreadable()).toBeNull();
      await opened.tab();
      expect(await opened.activeFocusUnreadable()).toBe('closed-shadow-root');
      expect(await opened.activeNode()).toBeNull();
    } finally {
      await opened.close();
    }
  });

  // A focus trap the walk read as a completed cycle: it reported nothing, so the screen read as
  // covered while the Outside button after the trap was never reached.
  it('reports a keyboard trap inside a shadow root and ends with a truncation gap', async () => {
    const opened = await open('/shadow-trap');
    try {
      const stops = await paths(opened, 4);
      expect(stops[0]).toBe(stops[2]);
      expect(stops[0]).not.toBe(stops[1]);
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([
        ['keyboard-walk-trap', stops[0]],
        [CUT_SHORT, ''],
      ]);
      expect(walked.drafts[0]).toMatchObject({ severity: 'critical', confidence: 'fail', evidenceClass: 'deterministic', elementName: null });
      expect(walked.drafts[0]?.evidence.extra?.['cycle']).toEqual([stops[0], stops[1]]);
      expect(cutReason(walked)).toContain('controls after the trap were never walked');
    } finally {
      await opened.close();
    }
  });

  it('reports a keyboard trap in the light tree and ends with a truncation gap', async () => {
    const opened = await open('/light-trap');
    try {
      const stops = await paths(opened, 3);
      expect(stops).toEqual(['#one', '#two', '#one']);
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([
        ['keyboard-walk-trap', '#one'],
        [CUT_SHORT, ''],
      ]);
      expect(walked.drafts[0]?.evidence.extra?.['cycle']).toEqual(['#one', '#two']);
      // The trapped buttons are named One and Two. No page text reaches the drafts or the gap.
      expect(JSON.stringify(walked)).not.toMatch(/One|Two/);
    } finally {
      await opened.close();
    }
  });

  // A dialog opened with showModal() and no script trap lets Tab leave the document after its last
  // control, so focus reaches the body and the walk ends complete. The content behind the dialog is
  // inert then: out of reach of the keyboard and left out of the accessibility tree.
  it('walks a dialog opened with showModal() to the body when no script keeps focus in it', async () => {
    const opened = await open('/native-modal');
    try {
      const stops = await paths(opened, 2);
      expect(stops).toEqual(['#b', 'html > body:nth-child(2)']);
      expect(summary(await walk(opened))).toEqual([]);
    } finally {
      await opened.close();
    }
  });

  for (const [path, dialog] of [
    ['/native-modal-trap', '#dialog'],
    ['/aria-modal-trap', '#dialog'],
    ['/slotted-modal-trap', 'html > body:nth-child(2) > main:nth-child(1) > x-modal:nth-child(1) >> div:nth-child(1)'],
  ] as const) {
    it(`ends with a gap and no trap when focus cycles inside an open modal dialog (${path})`, async () => {
      const opened = await open(path);
      try {
        await opened.focusBody();
        await opened.tab();
        expect(await opened.activeModalDialogs()).toEqual([dialog]);
        const walked = await walk(opened);
        expect(summary(walked)).toEqual([[CUT_SHORT, '']]);
        expect(cutReason(walked)).toContain('inside one open modal dialog');
        expect(cutReason(walked)).toContain('the rest of the page was not walked');
      } finally {
        await opened.close();
      }
    });
  }

  for (const path of ['/non-modal-dialog-trap', '/aria-non-modal-trap']) {
    it(`reports a keyboard trap inside a dialog that is not modal (${path})`, async () => {
      const opened = await open(path);
      try {
        await opened.focusBody();
        await opened.tab();
        expect(await opened.activeModalDialogs()).toEqual([]);
        const walked = await walk(opened);
        expect(summary(walked)).toEqual([
          ['keyboard-walk-trap', '#a'],
          [CUT_SHORT, ''],
        ]);
        expect(walked.drafts[0]?.evidence.extra?.['cycle']).toEqual(['#a', '#b']);
      } finally {
        await opened.close();
      }
    });
  }

  // A region the walk cannot read into used to end the walk, so the unnamed button after it was never
  // reached. The walk now counts the region as one stop it could not read and walks on.
  it('walks past a closed shadow root that holds focus and reports the unnamed button after it', async () => {
    const opened = await open('/closed-shadow-buttons');
    try {
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([
        ['keyboard-walk-unnamed-interactive', '#trailing'],
        [UNREAD_REGION, ''],
      ]);
      expect(cutReason(walked)).toContain('closed shadow root');
      expect(cutReason(walked)).toContain('at tab stop 2');
    } finally {
      await opened.close();
    }
  });

  it('walks past a focusable host whose closed shadow root holds no focus', async () => {
    const opened = await open('/closed-shadow-host');
    try {
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([['keyboard-walk-unnamed-interactive', '#trailing']]);
    } finally {
      await opened.close();
    }
  });

  it('walks the controls of a same-origin frame and the control after it', async () => {
    const opened = await open('/same-origin-frame');
    try {
      const stops = await paths(opened, 3);
      expect(new Set(stops).size).toBe(3);
      expect(stops[0]).toContain('iframe:nth-child(1) >> internal:control=enter-frame >> ');
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([['keyboard-walk-unnamed-interactive', '#trailing']]);
    } finally {
      await opened.close();
    }
  });

  it('walks past a frame from another origin and reports the unnamed button after it', async () => {
    const opened = await open('/cross-origin-frame');
    try {
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([
        ['keyboard-walk-unnamed-interactive', '#trailing'],
        [UNREAD_REGION, ''],
      ]);
      // The frame is named by the origin of its address, the name a listing in the config uses.
      expect(cutReason(walked)).toContain('a frame from http://localhost:');
      expect(cutReason(walked)).toContain('{"frameOrigin": "http://localhost:');
    } finally {
      await opened.close();
    }
  });

  it('walks a frame inside a shadow root to the control after it', async () => {
    const opened = await open('/frame-in-shadow');
    try {
      const stops = await paths(opened, 2);
      expect(new Set(stops).size).toBe(2);
      for (const stop of stops) expect(stop).toContain(' >> iframe:nth-child(1)' + FRAME_STEP);
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([['keyboard-walk-unnamed-interactive', '#trailing']]);
    } finally {
      await opened.close();
    }
  });

  it('walks a shadow root inside a frame to the control after it', async () => {
    const opened = await open('/shadow-in-frame');
    try {
      const stops = await paths(opened, 2);
      expect(new Set(stops).size).toBe(2);
      for (const stop of stops) {
        expect(stop).toContain(FRAME_STEP);
        expect(stop.indexOf(' >> button:nth-child(')).toBeGreaterThan(stop.indexOf(FRAME_STEP));
      }
      await opened.focusBody();
      await opened.tab();
      expect(await opened.activeNode()).toMatchObject({ name: 'Alpha', role: 'button' });
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([['keyboard-walk-unnamed-interactive', '#trailing']]);
    } finally {
      await opened.close();
    }
  });

  it('walks a frame inside a frame to the control after it', async () => {
    const opened = await open('/nested-frames');
    try {
      const stops = await paths(opened, 3);
      expect(new Set(stops).size).toBe(3);
      expect(stops[0]?.split(FRAME_STEP)).toHaveLength(2);
      expect(stops[1]?.split(FRAME_STEP)).toHaveLength(3);
      expect(stops[2]?.split(FRAME_STEP)).toHaveLength(3);
      await opened.focusBody();
      await opened.tab();
      await opened.tab();
      expect(await opened.activeNode()).toMatchObject({ name: 'Inner one', role: 'button' });
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([['keyboard-walk-unnamed-interactive', '#trailing']]);
    } finally {
      await opened.close();
    }
  });

  it('walks past a closed shadow root inside a frame to the button after the frame', async () => {
    const opened = await open('/closed-shadow-in-frame');
    try {
      await opened.focusBody();
      await opened.tab();
      expect(await opened.activeFocusUnreadable()).toBe('closed-shadow-root');
      expect(await opened.activeNode()).toBeNull();
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([
        ['keyboard-walk-unnamed-interactive', '#trailing'],
        [UNREAD_REGION, ''],
      ]);
      expect(cutReason(walked)).toContain('closed shadow root');
    } finally {
      await opened.close();
    }
  });

  it('walks past the frame of an object element and reports the unnamed button after it', async () => {
    const opened = await open('/object-frame');
    try {
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([
        ['keyboard-walk-unnamed-interactive', '#trailing'],
        [UNREAD_REGION, ''],
      ]);
      // An object frame is named by the origin of its data address, as an iframe is by its src.
      expect(cutReason(walked)).toContain('a frame from http://127.0.0.1:');
      // Wherever the object's controls sit in the tab order, a stop inside them reads as unreadable.
      await opened.focusBody();
      const reasons: Array<string | null> = [];
      for (let i = 0; i < 4; i += 1) {
        await opened.tab();
        reasons.push(await opened.activeFocusUnreadable());
      }
      expect(reasons[0]).toBeNull();
      expect(reasons).toContain('frame-unreadable');
    } finally {
      await opened.close();
    }
  });

  // A region the team lists for the screen in usabl.config.json is a known limit: a note, not a
  // gap. The name the browser reads must be the name the listing uses, or the listing never matches.
  async function walkListed(page: Page, unreadableRegions: UnreadableRegionListing[]): Promise<ProviderOutput> {
    const provider = makeKeyboardWalkProvider({ tabCap: 40 });
    const config = { ...testConfig(), keyboardWalk: { perSurface: { [SCREEN.id]: { unreadableRegions } } } };
    const output = await provider.run({ page, screen: SCREEN, config });
    return Array.isArray(output) ? { drafts: output } : output;
  }

  it('names a frame from another origin by its origin, and reads it as a known limit once it is listed', async () => {
    const opened = await open('/cross-origin-frame');
    try {
      const frameOrigin = new URL(fixture.url('/')).origin.replace('127.0.0.1', 'localhost');
      await opened.focusBody();
      await opened.tab();
      await opened.tab();
      expect(await opened.activeUnreadRegion()).toEqual({ kind: 'frame', origin: frameOrigin });

      const listed = await walkListed(opened, [{ frameOrigin }]);
      expect(gapsOf(listed)).toEqual([]);
      expect(listed.notes?.map((note) => note.ref)).toEqual(['provider:keyboard-walk/unread-region']);
      expect(listed.notes?.[0]?.reason).toContain(`a frame from ${frameOrigin}`);
      expect(draftsOf(listed).map((draft) => [draft.rule, draft.elementPath])).toEqual([['keyboard-walk-unnamed-interactive', '#trailing']]);

      const other = await walkListed(opened, [{ frameOrigin: 'https://chat.example.com' }]);
      expect(gapsOf(other)).toHaveLength(1);
      expect(other.notes?.map((note) => note.ref)).toEqual(['provider:keyboard-walk/stale-region-listing']);
    } finally {
      await opened.close();
    }
  });

  it('names a closed shadow root by the tag of its host, and reads it as a known limit once it is listed', async () => {
    const opened = await open('/closed-shadow-buttons');
    try {
      await opened.focusBody();
      await opened.tab();
      await opened.tab();
      expect(await opened.activeUnreadRegion()).toEqual({ kind: 'shadow-host', tag: 'x-closed' });

      const listed = await walkListed(opened, [{ shadowHost: 'x-closed' }]);
      expect(gapsOf(listed)).toEqual([]);
      expect(listed.notes?.[0]?.reason).toContain('a closed shadow root in a x-closed element');
    } finally {
      await opened.close();
    }
  });

  // The Tab after the body lands in the same region again, at the host's path. Read as the end of
  // the page, the walk read as complete, the listed region left no gap, and the unnamed button
  // after the host was never walked: a screen read verified with a control nobody checked.
  it('is cut short when a control inside a listed closed shadow root blurs itself', async () => {
    const opened = await open('/closed-shadow-blur');
    try {
      const listed = await walkListed(opened, [{ shadowHost: 'x-blur' }]);
      expect(listed.walk?.complete).toBe(false);
      const gaps = gapsOf(listed);
      expect(gaps).toHaveLength(1);
      expect(gaps[0]?.reason).toContain('the keyboard walk was cut short');
      expect(gaps[0]?.reason).toContain('one more Tab did not go back to a control the keyboard walk had already reached');
      expect(listed.notes?.map((note) => note.ref)).toEqual(['provider:keyboard-walk/unread-region']);
    } finally {
      await opened.close();
    }
  });

  // The host is a readable stop, and the buttons inside its closed root have the host's path. The
  // walk read that repeat as a keyboard trap at fail, with focus not trapped.
  it('claims no keyboard trap when Tab goes from a focusable host into its closed shadow root', async () => {
    const opened = await open('/closed-shadow-focusable-host');
    try {
      await opened.focusBody();
      await opened.tab();
      await opened.tab();
      expect(await opened.activeFocusUnreadable()).toBeNull();
      await opened.tab();
      expect(await opened.activeFocusUnreadable()).toBe('closed-shadow-root');

      const walked = await walk(opened);
      expect(walked.drafts.map((draft) => draft.rule)).not.toContain('keyboard-walk-trap');
      const reasons = walked.gaps.filter((gap) => !gap.reason.startsWith(REGION_LEAD)).map((gap) => gap.reason);
      expect(reasons).toEqual([expect.stringContaining('the keyboard walk was cut short')]);

      const listed = await walkListed(opened, [{ shadowHost: 'x-hostbox' }]);
      expect(listed.walk?.complete).toBe(false);
      expect(draftsOf(listed).map((draft) => draft.rule)).not.toContain('keyboard-walk-trap');
      expect(gapsOf(listed)).toEqual([expect.objectContaining({ reason: expect.stringContaining('the keyboard walk was cut short') })]);
    } finally {
      await opened.close();
    }
  });

  it('names a closed shadow root inside a same-origin frame by the tag of its host', async () => {
    const opened = await open('/closed-shadow-in-frame');
    try {
      await opened.focusBody();
      await opened.tab();
      expect(await opened.activeUnreadRegion()).toEqual({ kind: 'shadow-host', tag: 'x-closed' });
    } finally {
      await opened.close();
    }
  });

  it('reads no region where focus can be read', async () => {
    const opened = await open('/closed-shadow-buttons');
    try {
      await opened.focusBody();
      await opened.tab();
      expect(await opened.activeUnreadRegion()).toBeNull();
    } finally {
      await opened.close();
    }
  });

  // What Chromium does when Tab is pressed after the last tabbable control. The walk confirms its
  // end with one more Tab, so this records the browser behaviour that rule rests on. Each entry is
  // the path of the focused element, or 'BODY' when the body has focus.
  async function tabTrail(page: Page, tabs: number): Promise<string[]> {
    await page.focusBody();
    const trail: string[] = [];
    for (let i = 0; i < tabs; i += 1) {
      await page.tab();
      trail.push((await page.activeElementIs('body')) ? 'BODY' : await page.activePath());
    }
    return trail;
  }

  it('Chromium: after the last of three controls, Tab goes to the body, and the next Tab goes back to the first control', async () => {
    const opened = await open('/end-three');
    try {
      expect(await tabTrail(opened, 6)).toEqual(['#one', '#two', '#three', 'BODY', '#one', '#two']);
    } finally {
      await opened.close();
    }
  });

  it('Chromium: with one control, Tab goes to the body, and the next Tab goes back to that control', async () => {
    const opened = await open('/end-one');
    try {
      expect(await tabTrail(opened, 4)).toEqual(['#only', 'BODY', '#only', 'BODY']);
    } finally {
      await opened.close();
    }
  });

  it('Chromium: with no control, every Tab leaves focus on the body', async () => {
    const opened = await open('/end-none');
    try {
      expect(await tabTrail(opened, 3)).toEqual(['BODY', 'BODY', 'BODY']);
    } finally {
      await opened.close();
    }
  });

  // The end of the walk is confirmed by one more Tab, which must land on a stop already walked.
  // Focus that falls to the body in the middle of the page fails that check.
  for (const path of ['/end-blur', '/end-blur-first', '/end-swallow']) {
    it(`ends with a truncation gap when a handler drops focus to the body mid page (${path})`, async () => {
      const opened = await open(path);
      try {
        const walked = await walk(opened);
        expect(summary(walked)).toEqual([[CUT_SHORT, '']]);
        expect(cutReason(walked)).toContain('one more Tab');
      } finally {
        await opened.close();
      }
    });
  }

  // The end rule tells the two ways focus reaches the body apart by whether the body itself holds
  // focus. This records that Chromium gives the two different answers.
  it('Chromium: no element holds focus after the last control, and the body holds it after a script focuses it', async () => {
    const end = await open('/end-three');
    try {
      await end.focusBody();
      for (let i = 0; i < 4; i += 1) {
        await end.tab();
      }
      expect(await end.activeElementIs('body')).toBe(true);
      expect(await end.bodyHoldsFocus()).toBe(false);
    } finally {
      await end.close();
    }
    const scripted = await open('/end-body-focus');
    try {
      await scripted.focusBody();
      await scripted.tab();
      await scripted.tab();
      expect(await scripted.activeElementIs('body')).toBe(true);
      expect(await scripted.bodyHoldsFocus()).toBe(true);
      await scripted.tab();
      expect(await scripted.activePath()).toBe('#one');
    } finally {
      await scripted.close();
    }
  });

  it('ends with a truncation gap when a script puts focus on the body itself mid page', async () => {
    const opened = await open('/end-body-focus');
    try {
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([[CUT_SHORT, '']]);
      expect(cutReason(walked)).toContain('document body itself');
    } finally {
      await opened.close();
    }
  });

  // Ordinary pages whose walk must still end complete.
  for (const path of ['/end-three', '/end-one', '/end-none', '/end-banner', '/end-rerender', '/end-skip-link']) {
    it(`ends complete on an ordinary page (${path})`, async () => {
      const opened = await open(path);
      try {
        expect(summary(await walk(opened))).toEqual([]);
      } finally {
        await opened.close();
      }
    });
  }

  // The walk runs before flows and voice contracts on the same page. A flow starts from wherever
  // focus is, so the walk must leave the page as it found it: focus on the body, and nothing its
  // own Tabs caused left in the capture.
  it('leaves focus on the body after a complete walk, so a flow whose first step is a Tab lands on the first control', async () => {
    const opened = await open('/end-three');
    try {
      expect(summary(await walk(opened))).toEqual([]);
      const flow = await makeStepRunner().run(opened, [{ do: 'tab' }]);
      expect(flow.map((stop) => stop.elementPath)).toEqual(['#one']);
    } finally {
      await opened.close();
    }
  });

  it('leaves nothing its own Tabs announced for the next check to hear', async () => {
    const opened = await open('/end-greets');
    try {
      expect(summary(await walk(opened))).toEqual([]);
      expect(await opened.drainAnnouncements()).toEqual([]);
    } finally {
      await opened.close();
    }
  });

  // Chromium gives invalid as the text "true" and a switch the checked state of a checkbox. Read
  // as booleans, invalid was never said, and a switch said "checked" where a reader says "on".
  it('says invalid, and on or off for a switch, from the states Chromium gives', async () => {
    const opened = await open('/states');
    try {
      await opened.focusBody();
      const stops = await makeStepRunner().run(opened, Array.from({ length: 5 }, () => ({ do: 'tab' })));
      const words = stops.map((stop) => stop.announcement.filter((token) => token.kind !== 'live').map((token) => token.text));
      expect(words[0]).toEqual(expect.arrayContaining(['Email', 'textbox', 'invalid']));
      expect(words[1]).toEqual(expect.arrayContaining(['Notes', 'textbox', 'invalid']));
      expect(words[2]).toEqual(expect.arrayContaining(['Wi-Fi', 'switch', 'on']));
      expect(words[2]).not.toContain('checked');
      expect(words[3]).toEqual(expect.arrayContaining(['Bluetooth', 'switch', 'off']));
      expect(words[3]).not.toContain('not checked');
      expect(words[4]).toEqual(expect.arrayContaining(['Subscribe', 'checkbox', 'not checked']));
      expect(words[4]).not.toContain('invalid');
    } finally {
      await opened.close();
    }
  });

  it('keeps the path of every element outside shadow roots and frames as it was', async () => {
    const opened = await open('/light-only');
    try {
      // The path a selector read gives each element is the one stop paths used before shadow
      // roots and frames were followed. A Tab stop on the same element must give the same path.
      const expected = (await opened.queryAll('a, button, input')).map((ref) => ref.selector);
      expect(expected).toHaveLength(5);
      expect(await paths(opened, 5)).toEqual(expected);
    } finally {
      await opened.close();
    }
  });

  // Native composite controls (date/time inputs and media players) have several internal Tab stops
  // inside Chromium's user-agent shadow root while document.activeElement stays on the host.
  it('walks past date, time, month, week, and datetime-local inputs without reporting a trap', async () => {
    const opened = await open('/native-date-time');
    try {
      expect(summary(await walk(opened))).toEqual([['keyboard-walk-unnamed-interactive', '#trailing']]);
    } finally {
      await opened.close();
    }
  });

  it('ends complete when a native date input is the only control on the page', async () => {
    const opened = await open('/native-date-only');
    try {
      expect(summary(await walk(opened))).toEqual([]);
    } finally {
      await opened.close();
    }
  });

  it('walks past audio and video controls without reporting a trap', async () => {
    const opened = await open('/native-audio-video');
    try {
      expect(summary(await walk(opened))).toEqual([['keyboard-walk-unnamed-interactive', '#trailing']]);
    } finally {
      await opened.close();
    }
  });

  it('walks past a native date input inside an open shadow root and inside a same-origin frame', async () => {
    for (const route of ['/native-date-in-shadow', '/native-date-in-frame']) {
      const opened = await open(route);
      try {
        expect(summary(await walk(opened))).toEqual([['keyboard-walk-unnamed-interactive', '#trailing']]);
      } finally {
        await opened.close();
      }
    }
  });

  it('still catches a real one-element keyboard trap on a date input or plain button even with a small tabCap', async () => {
    for (const [route, expectedPath] of [
      ['/native-date-trapped', '#d'],
      ['/one-element-trap', '#stuck'],
    ] as const) {
      const opened = await open(route);
      try {
        const provider = makeKeyboardWalkProvider({ tabCap: 3 });
        const output = await provider.run({ page: opened, screen: SCREEN, config: testConfig() });
        const walked = { drafts: draftsOf(output), gaps: gapsOf(output) };
        expect(summary(walked)).toEqual([
          ['keyboard-walk-trap', expectedPath],
          [CUT_SHORT, ''],
        ]);
      } finally {
        await opened.close();
      }
    }
  });

  it('walks a native modal dialog containing only a date input to completion, and reads a script-trapped modal with a date input as a modal dialog', async () => {
    const nativeModal = await open('/native-date-modal');
    try {
      expect(summary(await walk(nativeModal))).toEqual([]);
    } finally {
      await nativeModal.close();
    }
    const trappedModal = await open('/native-date-modal-trap');
    try {
      const walked = await walk(trappedModal);
      expect(summary(walked)).toEqual([[CUT_SHORT, '']]);
      expect(cutReason(walked)).toContain('modal dialog');
    } finally {
      await trappedModal.close();
    }
  });

  it('does not confirm the end of the walk when a date input blurs mid-field before later controls', async () => {
    const opened = await open('/native-date-blur-before-trap');
    try {
      const walked = await walk(opened);
      expect(summary(walked)).toEqual([[CUT_SHORT, '']]);
      expect(cutReason(walked)).toContain('one more Tab did not go back');
    } finally {
      await opened.close();
    }
  });

  it('still catches a real date input trap when the handler mutates value, mutates min, or spoofs shadow prototypes', async () => {
    for (const route of ['/native-date-trapped-value', '/native-date-trapped-min', '/native-date-spoofed-trap']) {
      const opened = await open(route);
      try {
        const provider = makeKeyboardWalkProvider({ tabCap: 3 });
        const output = await provider.run({ page: opened, screen: SCREEN, config: testConfig() });
        const walked = { drafts: draftsOf(output), gaps: gapsOf(output) };
        expect(summary(walked)).toEqual([
          ['keyboard-walk-trap', '#d'],
          [CUT_SHORT, ''],
        ]);
      } finally {
        await opened.close();
      }
    }
  });
});
