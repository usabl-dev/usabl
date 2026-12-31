import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CoverageGap, Draft, Page, TranscriptStop } from '../../src/contracts/index.js';
import { adoptPage, makeRealBrowserDriver } from '../../src/deps/real.js';
import { KEYBOARD_WALL_CLOCK_MS } from '../../src/providers/core-stack.js';
import { makeKeyboardWalkProvider } from '../../src/providers/keyboard-walk/index.js';
import { STOP_ROLE_CLASS, STOP_ROLE_RULE } from '../../src/providers/keyboard-walk/stop-role.js';
import { attachRowScopeToDrafts, readFocusedRow, ROW_READ_KEY } from '../../src/providers/row-scope.js';
import { checkPage, summarizePageCheck } from '../../src/surfaces/playwright-helper.js';
import { draftsOf, gapsOf, testConfig } from '../helpers.js';
import { BROWSER_HOOK_LIMIT_MS } from '../support/timing.js';

function page(body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Stops</title></head><body><main>${body}</main></body></html>`;
}

function openElement(tag: string, shadowHtml: string): string {
  return (
    `<script>customElements.define(${JSON.stringify(tag)}, class extends HTMLElement { constructor() { super();` +
    ` this.attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(shadowHtml)}; } });</script>`
  );
}

function closedElement(tag: string, shadowHtml: string): string {
  return (
    `<script>customElements.define(${JSON.stringify(tag)}, class extends HTMLElement { constructor() { super();` +
    ` this.attachShadow({ mode: 'closed' }).innerHTML = ${JSON.stringify(shadowHtml)}; } });</script>`
  );
}

const LINES = Array.from({ length: 30 }, (_, i) => `line ${i + 1} of the listing`).join('\n');
const WIDE = 'a table cell with a great deal of text that does not wrap '.repeat(8);
const TALL = Array.from({ length: 30 }, (_, i) => `<p>Paragraph ${i + 1}</p>`).join('');
const FRAME_STEP = ' >> internal:control=enter-frame >> ';

// A whole document for a srcdoc frame, which has the page's own origin, with the given body.
function frameDoc(body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Inner</title></head><body>${body}</body></html>`;
}

function srcdoc(html: string): string {
  return html.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

// A page function the test calls to give the element with id late a role and a name.
const ARRIVE_SCRIPT =
  `<script>window.usablTestArrive = () => { const late = document.getElementById('late');` +
  ` late.setAttribute('role', 'button'); late.setAttribute('aria-label', 'Open card'); };</script>`;

// Every fixture the spec names, by path. Each is walked in real Chromium.
const PAGES: Record<string, string> = {
  '/div-no-role': page('<button type="button">Save</button><div tabindex="0" id="card">Card</div>'),
  '/div-button-unnamed': page('<button type="button">Save</button><div role="button" tabindex="0" id="unnamed"></div>'),
  '/icon-button': page(
    '<button type="button" id="icon"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M2 2h12v12H2z" /></svg></button>',
  ),
  '/labeled-button': page('<button type="button" aria-label="Close">x</button>'),
  '/shadow-button': page('<x-panel></x-panel>' + openElement('x-panel', '<button type="button">Inner</button>')),
  '/image-link': page(
    '<a href="#home"><img alt="Home" width="16" height="16" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" /></a>',
  ),
  '/browser-scroller': page(`<div id="scroller" style="overflow: auto; height: 60px">${TALL}</div>`),
  '/pre-scroller': page(`<pre tabindex="0" style="overflow: auto; height: 60px; margin: 0">${LINES}</pre>`),
  '/table-wrapper': page(
    `<div tabindex="0" style="overflow-x: auto; width: 200px"><table><tr><td style="white-space: nowrap">${WIDE}</td></tr></table></div>`,
  ),
  '/empty-scroller': page('<div tabindex="0" id="empty" style="overflow: auto; height: 200px"><p>Short</p></div>'),
  '/contenteditable': page('<div contenteditable="true" id="notes">Notes</div>'),
  '/frame': page('<iframe tabindex="0" title="Partner" srcdoc="<p>Partner content</p>"></iframe>'),
  // A role that arrives after focus. The test makes the change from the role check's own wait after
  // the walk, so it lands after the read at the stop and before the read by path on any machine.
  // Page timers counted from focus did not: on this shared machine, at a load average of 16 to 23,
  // the first read came more than 200 ms after focus.
  '/late-role': page('<div tabindex="0" id="late">Card</div><button type="button">After</button>' + ARRIVE_SCRIPT),
  // A generic card in an open shadow root, and a scroller and a generic card in a same-origin frame.
  '/shadow-card': page('<x-card></x-card>' + openElement('x-card', '<div tabindex="0" id="inner">Card</div>')),
  '/frame-scroller': page(
    `<iframe title="Partner" srcdoc="${srcdoc(
      frameDoc(`<div tabindex="0" id="scroller" style="overflow: auto; height: 60px">${TALL}</div><div tabindex="0" id="card">Card</div>`),
    )}"></iframe>`,
  ),
  // A page that moves focus on its own timer, 150 ms after a generic card takes focus. The test
  // drives page time with Playwright's clock, so the timer fires only when the test lets page time
  // pass, never because the machine is slow.
  '/timer-moves-focus': page(
    '<div tabindex="0" id="card">Card</div><button type="button" id="a">A</button><button type="button" id="b">B</button>' +
      '<button type="button" id="c">C</button>' +
      `<script>document.getElementById('card').addEventListener('focus', () => setTimeout(() => document.getElementById('c').focus(), 150));</script>`,
  ),
  '/sixty-cards': page(Array.from({ length: 60 }, (_, i) => `<div tabindex="0" class="card">Card ${i + 1}</div>`).join('')),
  // A host with a role, then focus inside its closed shadow root, which the walk cannot read.
  '/unreadable-focus': page(
    '<x-box tabindex="0" role="group" aria-label="Box"></x-box><button type="button">After</button>' +
      closedElement('x-box', '<button type="button">Alpha</button><button type="button">Beta</button>'),
  ),
  // A keyed table with a card that has no role in each row. Each card's path names its row by position.
  '/keyed-rows': page(
    '<table id="hosts"><caption>Hosts</caption><tbody>' +
      '<tr data-row-key="host-a"><th scope="row">host-a</th><td><div tabindex="0">Card</div></td></tr>' +
      '<tr data-row-key="host-b"><th scope="row">host-b</th><td><div tabindex="0">Card</div></td></tr>' +
      '</tbody></table>',
  ),
  // Not in the spec's list: the elements whose role strings the ground truth records.
  '/roles': page(
    '<pre tabindex="0" id="pre">Short</pre><section tabindex="0" id="section">Text</section>' +
      '<div contenteditable="true" id="editable">Notes</div>',
  ),
};

interface Fixture {
  url: (path: string) => string;
  close: () => Promise<void>;
}

async function serve(): Promise<Fixture> {
  const server: Server = createServer((req, res) => {
    const html = PAGES[new URL(req.url ?? '/', 'http://127.0.0.1').pathname];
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
  return {
    url: (path) => `http://127.0.0.1:${address.port}${path}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const SCREEN = { id: 'stops', url: 'http://127.0.0.1/stops' };

interface Walked {
  drafts: Draft[];
  gaps: CoverageGap[];
  complete: boolean;
  stops: TranscriptStop[];
}

// A clock that never moves. A walk on it is bounded by its stop cap alone, and the role check's reads
// after the walk by nothing, so machine load cannot cut either short.
const STILL_CLOCK = (): number => 0;

function walkedOf(output: Awaited<ReturnType<ReturnType<typeof makeKeyboardWalkProvider>['run']>>): Walked {
  return {
    drafts: draftsOf(output),
    gaps: gapsOf(output),
    complete: !Array.isArray(output) && output.walk?.complete === true,
    stops: Array.isArray(output) ? [] : (output.walk?.stops ?? []),
  };
}

// The walk as every live scan runs it: the shipped time budget, a stop cap above every fixture. A
// test that must not depend on machine speed passes the still clock.
async function walk(opened: Page, stopRole = true, wallClockMs = KEYBOARD_WALL_CLOCK_MS, now: () => number = Date.now): Promise<Walked> {
  const provider = makeKeyboardWalkProvider({ tabCap: 100, wallClockMs, now, stopRole });
  return walkedOf(await provider.run({ page: opened, screen: SCREEN, config: testConfig() }));
}

const ruleDrafts = (walked: Walked): Draft[] => walked.drafts.filter((draft) => draft.rule === STOP_ROLE_RULE);
const walkOwn = (walked: Walked): Array<[string, string]> =>
  walked.drafts.filter((draft) => draft.rule !== STOP_ROLE_RULE).map((draft) => [draft.rule, draft.elementPath]);
const outcome = (draft: Draft): [string, unknown] => [draft.confidence, draft.evidence.extra?.['reason'] ?? null];

// Each walk takes a few seconds on an idle machine. The budget is set well above that, so machine
// load cannot decide the outcome.
const TEST_BUDGET_MS = 90_000;
// The tests that walk many pages, or one page many times, get more.
const LONG_TEST_BUDGET_MS = 600_000;
const COMPARE_WALL_CLOCK_MS = 120_000;

describe.skipIf(process.env.USABL_INTEGRATION !== '1')('voicing/stop-no-role on real keyboard stops, in Chromium', { timeout: TEST_BUDGET_MS }, () => {
  const driver = makeRealBrowserDriver();
  let fixture: Fixture;
  let browser: Browser;

  beforeAll(async () => {
    fixture = await serve();
    browser = await chromium.launch({ headless: true });
  }, BROWSER_HOOK_LIMIT_MS);

  afterAll(async () => {
    await browser.close();
    await driver.close();
    await fixture.close();
  }, BROWSER_HOOK_LIMIT_MS);

  async function open(path: string): Promise<Page> {
    const opened = await driver.open(fixture.url(path));
    await opened.gotoReady();
    return opened;
  }

  async function walkPath(path: string, stopRole = true, wallClockMs = KEYBOARD_WALL_CLOCK_MS, now: () => number = Date.now): Promise<Walked> {
    const opened = await open(path);
    try {
      return await walk(opened, stopRole, wallClockMs, now);
    } finally {
      await opened.close();
    }
  }

  it('reports a div with tabindex and no role, and the walk own name rule stays silent', async () => {
    const walked = await walkPath('/div-no-role');
    expect(ruleDrafts(walked).map((draft) => [draft.elementPath, draft.role, draft.evidenceClass, ...outcome(draft)])).toEqual([
      ['#card', 'generic', 'preview', 'fail', null],
    ]);
    expect(ruleDrafts(walked)[0]?.evidence).toEqual({
      role: { value: 'generic', source: 'ax-tree', fromTree: true },
      extra: { stop: 2 },
    });
    expect(walkOwn(walked)).toEqual([]);
    expect(walked.gaps).toEqual([]);
  });

  it('leaves an unnamed control with a role to the walk own rule', async () => {
    for (const path of ['/div-button-unnamed', '/icon-button']) {
      const walked = await walkPath(path);
      expect(ruleDrafts(walked)).toEqual([]);
      expect(walkOwn(walked).map(([rule]) => rule)).toEqual(['keyboard-walk-unnamed-interactive']);
    }
  });

  it('says nothing about a named button, a named button in an open shadow root, or a link named by its image', async () => {
    for (const path of ['/labeled-button', '/shadow-button', '/image-link']) {
      const walked = await walkPath(path);
      expect(ruleDrafts(walked)).toEqual([]);
      expect(walkOwn(walked)).toEqual([]);
      expect(walked.complete).toBe(true);
    }
  });

  it('reads the shadow button through its open root', async () => {
    const opened = await open('/shadow-button');
    try {
      await opened.focusBody();
      await opened.tab();
      expect(await opened.activePath()).toContain(' >> ');
      expect(await opened.activeNode()).toMatchObject({ name: 'Inner', role: 'button' });
    } finally {
      await opened.close();
    }
  });

  it('never reports a scroll container, whatever its tabindex', async () => {
    for (const path of ['/browser-scroller', '/pre-scroller', '/table-wrapper']) {
      const walked = await walkPath(path);
      expect(ruleDrafts(walked)).toEqual([]);
      expect(walked.complete).toBe(true);
    }
  });

  it('stops on the overflow region Chromium focuses on its own, and reads it as a scroller', async () => {
    const opened = await open('/browser-scroller');
    try {
      await opened.focusBody();
      await opened.tab();
      expect(await opened.activePath()).toBe('#scroller');
      expect((await opened.activeNode())?.role).toBe('generic');
      expect((await opened.activeStopFacts()).element).toEqual({ frame: false, scrolls: true, scrollSetUp: true });
    } finally {
      await opened.close();
    }
  });

  it('reports a generic scroller with nothing to scroll as a gap', async () => {
    const walked = await walkPath('/empty-scroller');
    expect(ruleDrafts(walked).map((draft) => [draft.elementPath, ...outcome(draft)])).toEqual([
      ['#empty', 'unverified', 'scroller without overflow'],
    ]);
  });

  it('reports a contenteditable div with no role as a gap, because its spoken role is not measured', async () => {
    const walked = await walkPath('/contenteditable');
    expect(ruleDrafts(walked).map((draft) => [draft.elementPath, draft.role, ...outcome(draft)])).toEqual([
      ['#notes', 'generic', 'unverified', 'editable region, spoken role not measured'],
    ]);
  });

  it('records the role strings Chromium reports for pre, section, and a contenteditable div', async () => {
    const opened = await open('/roles');
    try {
      await opened.focusBody();
      const roles: Array<string | null> = [];
      for (let i = 0; i < 3; i += 1) {
        await opened.tab();
        roles.push((await opened.activeNode())?.role ?? null);
      }
      expect(roles).toEqual(['generic', 'generic', 'generic']);
    } finally {
      await opened.close();
    }
  });

  it('says nothing about an iframe stop', async () => {
    const opened = await open('/frame');
    try {
      await opened.focusBody();
      await opened.tab();
      expect((await opened.activeStopFacts()).element?.frame).toBe(true);
      const walked = await walk(opened);
      expect(ruleDrafts(walked)).toEqual([]);
    } finally {
      await opened.close();
    }
  });

  // Walks a page through adoptPage, the real Page a checkPage caller gets, with a wait that first
  // runs a script in the page. The role check waits once, after the walk and before it reads the
  // failing stops again by their paths, so the script runs between those two reads.
  async function walkWithChange(path: string, script: string): Promise<Walked> {
    const context = await browser.newContext();
    try {
      const pwPage = await context.newPage();
      await pwPage.goto(fixture.url(path), { waitUntil: 'load' });
      const adopted = await adoptPage(pwPage);
      const sleep = async (ms: number): Promise<void> => {
        await pwPage.evaluate(script);
        await new Promise((resolve) => setTimeout(resolve, ms));
      };
      const provider = makeKeyboardWalkProvider({ tabCap: 100, wallClockMs: COMPARE_WALL_CLOCK_MS, now: STILL_CLOCK, stopRole: true, sleep });
      return walkedOf(await provider.run({ page: adopted, screen: SCREEN, config: testConfig() }));
    } finally {
      await context.close();
    }
  }

  it('reports a role that arrives before the read after the walk as a gap, and one that arrives later as a finding', async () => {
    const early = await walkWithChange('/late-role', 'window.usablTestArrive()');
    expect(ruleDrafts(early).map((draft) => [draft.elementPath, ...outcome(draft)])).toEqual([['#late', 'unverified', 'role arrived after focus']]);
    const late = await walkWithChange('/late-role', 'setTimeout(window.usablTestArrive, 5000)');
    expect(ruleDrafts(late).map((draft) => [draft.elementPath, ...outcome(draft)])).toEqual([['#late', 'fail', null]]);
  });

  it('reports a stop whose element left, whose path names two elements, or whose element was replaced, as a gap', async () => {
    const gone = await walkWithChange('/late-role', "document.getElementById('late').remove()");
    expect(ruleDrafts(gone).map((draft) => [draft.elementPath, ...outcome(draft)])).toEqual([['#late', 'unverified', 'element not found']]);
    const twice = await walkWithChange('/late-role', "{ const late = document.getElementById('late'); late.after(late.cloneNode(true)); }");
    expect(ruleDrafts(twice).map((draft) => [draft.elementPath, ...outcome(draft)])).toEqual([['#late', 'unverified', 'element not unique']]);
    // The copy has the same id and no role, but it is not the element the walk reached.
    const replaced = await walkWithChange('/late-role', "{ const late = document.getElementById('late'); late.replaceWith(late.cloneNode(true)); }");
    expect(ruleDrafts(replaced).map((draft) => [draft.elementPath, ...outcome(draft)])).toEqual([['#late', 'unverified', 'element changed']]);
  });

  it('reads a stop again by its path through an open shadow root and a same-origin frame', async () => {
    const shadow = await walkPath('/shadow-card');
    expect(ruleDrafts(shadow).map((draft) => [draft.elementPath.split(' >> ').at(-1), ...outcome(draft)])).toEqual([['#inner', 'fail', null]]);
    expect(ruleDrafts(shadow)[0]?.elementPath).toContain('x-card:nth-child(1) >> #inner');
    // The scroller in the frame is not reported. The card after it is, read again inside the frame.
    const framed = await walkPath('/frame-scroller');
    expect(ruleDrafts(framed).map((draft) => [draft.elementPath.split(FRAME_STEP)[1], ...outcome(draft)])).toEqual([['#card', 'fail', null]]);
    expect(framed.complete).toBe(true);
  });

  it('reports a stop in a frame that went to another origin as a gap', async () => {
    const walked = await walkWithChange(
      '/frame-scroller',
      "new Promise((resolve) => { const frame = document.querySelector('iframe'); frame.addEventListener('load', resolve, { once: true }); frame.removeAttribute('srcdoc'); frame.src = 'data:text/html,<p>Elsewhere</p>'; })",
    );
    expect(ruleDrafts(walked).map((draft) => [draft.elementPath.split(FRAME_STEP)[1], ...outcome(draft)])).toEqual([['#card', 'unverified', 'element not reachable']]);
  });

  it('reads the row of a promoted stop from its element after the walk, so rows a later provider reorders cannot move it', async () => {
    const context = await browser.newContext();
    try {
      const pwPage = await context.newPage();
      await pwPage.goto(fixture.url('/keyed-rows'), { waitUntil: 'load' });
      const adopted = await adoptPage(pwPage);
      const provider = makeKeyboardWalkProvider({ tabCap: 100, wallClockMs: COMPARE_WALL_CLOCK_MS, now: STILL_CLOCK, stopRole: true });
      const config = testConfig({ promotedObligations: [STOP_ROLE_CLASS] });
      const drafts = ruleDrafts(walkedOf(await provider.run({ page: adopted, screen: SCREEN, config })));
      expect(drafts.map((draft) => [draft.evidenceClass, ...outcome(draft)])).toEqual([
        ['deterministic', 'fail', null],
        ['deterministic', 'fail', null],
      ]);

      // A later provider puts row B before row A, so the path of each stop names the card of the other row.
      await pwPage.evaluate("{ const body = document.querySelector('tbody'); const rows = body.querySelectorAll('tr'); body.insertBefore(rows[1], rows[0]); }");
      const scoped = await attachRowScopeToDrafts(adopted, SCREEN, drafts);

      const rowOf = async (key: string): Promise<Record<string, string>> => {
        await pwPage.focus(`tr[data-row-key="${key}"] div`);
        const read = await readFocusedRow(adopted);
        if (read.kind !== 'scoped') throw new Error(`expected a row scope for ${key}`);
        return read.rowScope;
      };
      const rowA = await rowOf('host-a');
      const rowB = await rowOf('host-b');
      expect(rowA).not.toEqual(rowB);
      expect(scoped.gaps).toEqual([]);
      expect(scoped.drafts.map((draft) => [draft.confidence, draft.evidence.extra?.['rowScope']])).toEqual([
        ['fail', rowA],
        ['fail', rowB],
      ]);
      // Read by path now, as row scope did before, the first stop would take row B's identity.
      const withoutRow = drafts.map((draft) => {
        const { [ROW_READ_KEY]: _row, ...extra } = draft.evidence.extra ?? {};
        return { ...draft, evidence: { ...draft.evidence, extra } };
      });
      const byPath = await attachRowScopeToDrafts(adopted, SCREEN, withoutRow);
      expect(byPath.drafts.map((draft) => draft.evidence.extra?.['rowScope'])).toEqual([rowB, rowA]);
    } finally {
      await context.close();
    }
  });

  it('reports each of sixty cards with one wait, and the walk completes', async () => {
    const walked = await walkPath('/sixty-cards', true, COMPARE_WALL_CLOCK_MS, STILL_CLOCK);
    const drafts = ruleDrafts(walked);
    expect(drafts.map(outcome)).toEqual(Array.from({ length: 60 }, () => ['fail', null]));
    expect(drafts.map((draft) => draft.evidence.extra?.['stop'])).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    expect(walked.complete).toBe(true);
    expect(walked.gaps).toEqual([]);
  });

  const PAGE_CLOCK_START = Date.UTC(2026, 0, 1);
  // Far more than any page load takes, so the paused time is still ahead of the running clock.
  const PAGE_CLOCK_LOAD_MS = 600_000;

  // Walks the page whose own timer moves focus, with Playwright's clock in charge of page time. Page
  // time passes only in the role check's wait, by the length of that wait; between two presses of
  // Tab it does not pass, as on a fast machine.
  async function walkOnPageClock(path: string, stopRole: boolean): Promise<Walked> {
    const context = await browser.newContext();
    try {
      const pwPage = await context.newPage();
      // Installed, the clock still runs on its own. Paused after the load, page time passes only when
      // the test runs it on.
      await pwPage.clock.install({ time: PAGE_CLOCK_START });
      await pwPage.goto(fixture.url(path), { waitUntil: 'load' });
      await pwPage.clock.pauseAt(PAGE_CLOCK_START + PAGE_CLOCK_LOAD_MS);
      const adopted = await adoptPage(pwPage);
      const sleep = async (ms: number): Promise<void> => {
        await pwPage.clock.runFor(ms);
      };
      const provider = makeKeyboardWalkProvider({ tabCap: 100, wallClockMs: COMPARE_WALL_CLOCK_MS, now: STILL_CLOCK, stopRole, sleep });
      return walkedOf(await provider.run({ page: adopted, screen: SCREEN, config: testConfig() }));
    } finally {
      await context.close();
    }
  }

  it('walks the same stops with and without the rule on a page that moves focus on its own timer', async () => {
    const withRule = await walkOnPageClock('/timer-moves-focus', true);
    const without = await walkOnPageClock('/timer-moves-focus', false);
    expect(withRule.stops).toEqual(without.stops);
    expect(walkOwn(withRule)).toEqual(walkOwn(without));
    expect(withRule.gaps).toEqual(without.gaps);
    // The walk reached every control, so the timer did not skip any.
    expect(without.stops.map((stop) => stop.elementPath).slice(0, 4)).toEqual(['#card', '#a', '#b', '#c']);
    expect(ruleDrafts(withRule).map((draft) => [draft.elementPath, ...outcome(draft)])).toEqual([['#card', 'fail', null]]);
  });

  it('leaves a stop whose focus is unreadable to the walk own truncation gap', async () => {
    const walked = await walkPath('/unreadable-focus');
    expect(ruleDrafts(walked)).toEqual([]);
    expect(walked.complete).toBe(false);
    expect(walked.gaps.some((gap) => gap.reason.includes('the keyboard walk was cut short'))).toBe(true);
  });

  it('gives the same findings and evidence on two walks of the same page', async () => {
    for (const path of ['/div-no-role', '/empty-scroller', '/sixty-cards']) {
      const first = await walkPath(path, true, COMPARE_WALL_CLOCK_MS, STILL_CLOCK);
      const second = await walkPath(path, true, COMPARE_WALL_CLOCK_MS, STILL_CLOCK);
      expect(ruleDrafts(second)).toEqual(ruleDrafts(first));
    }
  }, LONG_TEST_BUDGET_MS);

  it('leaves the walk own drafts, gaps, and stops unchanged on every fixture', async () => {
    const counts: Record<string, number> = {};
    for (const path of Object.keys(PAGES)) {
      // The still clock, so a busy machine cannot cut one of the two walks short and make them
      // differ for a reason that has nothing to do with the rule. The page whose own timer moves
      // focus is walked on the paused page clock: on real page time its timer fires wherever the
      // machine's speed puts it, so two walks differ with the rule or without it.
      const onPageClock = path === '/timer-moves-focus';
      const withRule = onPageClock ? await walkOnPageClock(path, true) : await walkPath(path, true, COMPARE_WALL_CLOCK_MS, STILL_CLOCK);
      const without = onPageClock ? await walkOnPageClock(path, false) : await walkPath(path, false, COMPARE_WALL_CLOCK_MS, STILL_CLOCK);
      expect(ruleDrafts(without)).toEqual([]);
      expect(walkOwn(withRule), path).toEqual(walkOwn(without));
      expect(withRule.gaps.map((gap) => gap.reason), path).toEqual(without.gaps.map((gap) => gap.reason));
      expect(withRule.stops, path).toEqual(without.stops);
      counts[path] = walkOwn(without).length;
    }
    // The comparison covered fixtures where the walk reports something of its own, so equal lists
    // are not two empty lists everywhere.
    expect(counts['/div-button-unnamed']).toBe(1);
    expect(counts['/icon-button']).toBe(1);
    expect(Object.values(counts).reduce((sum, n) => sum + n, 0)).toBe(2);
  }, LONG_TEST_BUDGET_MS);

  describe('checkPage', () => {
    let projectRoot: string;

    beforeAll(async () => {
      projectRoot = await mkdtemp(join(tmpdir(), 'usabl-stop-role-'));
      await writeFile(
        join(projectRoot, 'usabl.config.json'),
        JSON.stringify({ appBaseUrl: fixture.url('/'), uiFileGlobs: [], discovery: { routerFile: '', wideBlastGlobs: [] }, surfaces: [], guardedPaths: [] }),
      );
    });

    afterAll(async () => {
      await rm(projectRoot, { recursive: true, force: true });
    });

    it('lists the finding as advisory, with its own summary line, and leaves the verdict as it was', async () => {
      const context = await browser.newContext();
      try {
        const pwPage = await context.newPage();
        await pwPage.goto(fixture.url('/div-no-role'), { waitUntil: 'domcontentloaded' });
        const result = await checkPage(pwPage, { projectRoot });

        expect(result.advisory?.map((draft) => [draft.rule, draft.elementPath, draft.evidenceClass])).toEqual([[STOP_ROLE_RULE, '#card', 'preview']]);
        expect(result.failures.filter((draft) => draft.rule === STOP_ROLE_RULE)).toEqual([]);
        expect(result.needsReview.filter((draft) => draft.rule === STOP_ROLE_RULE)).toEqual([]);
        const withoutRule = summarizePageCheck(
          result.drafts.filter((draft) => draft.rule !== STOP_ROLE_RULE),
          result.gaps,
        );
        expect(result.verdict).toBe(withoutRule.verdict);
        expect(result.failures.map((draft) => draft.rule)).toEqual(withoutRule.failures.map((draft) => draft.rule));
        // checkPage scrubs the result on the way out, which puts the summary on one line.
        const advisory = 'advisory: 1 preview finding(s), shown for review and never counted in the verdict';
        expect(result.summary).toContain(advisory + ' Check by hand');
        expect(result.summary.replace(advisory + ' ', '')).toBe(withoutRule.summary.replaceAll('\n', ' '));
      } finally {
        await context.close();
      }
    });
  });
});
