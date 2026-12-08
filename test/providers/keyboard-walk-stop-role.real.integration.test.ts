import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CoverageGap, Draft, Page } from '../../src/contracts/index.js';
import { adoptPage, makeRealBrowserDriver } from '../../src/deps/real.js';
import { KEYBOARD_WALL_CLOCK_MS } from '../../src/providers/core-stack.js';
import { makeKeyboardWalkProvider } from '../../src/providers/keyboard-walk/index.js';
import { STOP_ROLE_REREAD_CAP_MS, STOP_ROLE_REREAD_WAIT_MS, STOP_ROLE_RULE } from '../../src/providers/keyboard-walk/stop-role.js';
import { checkPage, summarizePageCheck } from '../../src/surfaces/playwright-helper.js';
import { draftsOf, gapsOf, testConfig } from '../helpers.js';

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
  // A role that arrives after focus, and focus that moves after the stop. The test makes each change
  // from the walk's own wait, so it lands after the first read of the stop and before the second on
  // any machine. Page timers counted from focus did not: on this shared machine, at a load average of
  // 16 to 23, the first read came more than 200 ms after focus, and the second more than 600 ms.
  '/late-role': page('<div tabindex="0" id="late">Card</div><button type="button">After</button>' + ARRIVE_SCRIPT),
  '/focus-moves': page(
    '<div tabindex="0" id="mover">Card</div><button type="button" id="next">Next</button>' +
      `<script>window.usablTestMove = () => document.getElementById('next').focus();</script>`,
  ),
  '/sixty-cards': page(Array.from({ length: 60 }, (_, i) => `<div tabindex="0" class="card">Card ${i + 1}</div>`).join('')),
  // A host with a role, then focus inside its closed shadow root, which the walk cannot read.
  '/unreadable-focus': page(
    '<x-box tabindex="0" role="group" aria-label="Box"></x-box><button type="button">After</button>' +
      closedElement('x-box', '<button type="button">Alpha</button><button type="button">Beta</button>'),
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
}

// The walk as every live scan runs it: the shipped time budget, a stop cap above every fixture.
async function walk(opened: Page, stopRole = true, wallClockMs = KEYBOARD_WALL_CLOCK_MS): Promise<Walked> {
  const provider = makeKeyboardWalkProvider({ tabCap: 100, wallClockMs, now: Date.now, stopRole });
  const output = await provider.run({ page: opened, screen: SCREEN, config: testConfig() });
  return { drafts: draftsOf(output), gaps: gapsOf(output), complete: !Array.isArray(output) && output.walk?.complete === true };
}

const ruleDrafts = (walked: Walked): Draft[] => walked.drafts.filter((draft) => draft.rule === STOP_ROLE_RULE);
const walkOwn = (walked: Walked): Array<[string, string]> =>
  walked.drafts.filter((draft) => draft.rule !== STOP_ROLE_RULE).map((draft) => [draft.rule, draft.elementPath]);
const outcome = (draft: Draft): [string, unknown] => [draft.confidence, draft.evidence.extra?.['reason'] ?? null];

// Each walk takes a few seconds on an idle machine. The sixty-card page waits up to the second-read
// cap on top. The budget is set well above both, so machine load cannot decide the outcome.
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
  });

  afterAll(async () => {
    await browser.close();
    await driver.close();
    await fixture.close();
  });

  async function open(path: string): Promise<Page> {
    const opened = await driver.open(fixture.url(path));
    await opened.gotoReady();
    return opened;
  }

  async function walkPath(path: string, stopRole = true, wallClockMs = KEYBOARD_WALL_CLOCK_MS): Promise<Walked> {
    const opened = await open(path);
    try {
      return await walk(opened, stopRole, wallClockMs);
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

  it('records the outcome for a contenteditable div with no role', async () => {
    const walked = await walkPath('/contenteditable');
    expect(ruleDrafts(walked).map((draft) => [draft.elementPath, draft.role, ...outcome(draft)])).toEqual([
      ['#notes', 'generic', 'fail', null],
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
  // runs a script in the page. The script runs after the first read of the stop and before the
  // second, then the real 300 ms wait follows.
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
      const provider = makeKeyboardWalkProvider({ tabCap: 100, wallClockMs: KEYBOARD_WALL_CLOCK_MS, now: Date.now, stopRole: true, sleep });
      const output = await provider.run({ page: adopted, screen: SCREEN, config: testConfig() });
      return { drafts: draftsOf(output), gaps: gapsOf(output), complete: !Array.isArray(output) && output.walk?.complete === true };
    } finally {
      await context.close();
    }
  }

  it('reports a role that arrives during the wait as a gap, and one that arrives after the second read as a finding', async () => {
    const early = await walkWithChange('/late-role', 'window.usablTestArrive()');
    expect(ruleDrafts(early).map((draft) => [draft.elementPath, ...outcome(draft)])).toEqual([['#late', 'unverified', 'role arrived after focus']]);
    const late = await walkWithChange('/late-role', 'setTimeout(window.usablTestArrive, 5000)');
    expect(ruleDrafts(late).map((draft) => [draft.elementPath, ...outcome(draft)])).toEqual([['#late', 'fail', null]]);
  });

  it('reports focus that moved before the second read as a gap', async () => {
    const walked = await walkWithChange('/focus-moves', 'window.usablTestMove()');
    expect(ruleDrafts(walked).map((draft) => [draft.elementPath, ...outcome(draft)])).toEqual([['#mover', 'unverified', 'focus moved before re-read']]);
  });

  it('reports each of sixty cards, waits no longer than its cap, and the walk completes', async () => {
    const walked = await walkPath('/sixty-cards');
    const drafts = ruleDrafts(walked);
    const reReads = STOP_ROLE_REREAD_CAP_MS / STOP_ROLE_REREAD_WAIT_MS;
    expect(drafts).toHaveLength(60);
    expect(drafts.slice(0, reReads).map(outcome)).toEqual(Array.from({ length: reReads }, () => ['fail', null]));
    expect(drafts.slice(reReads).map(outcome)).toEqual(Array.from({ length: 60 - reReads }, () => ['unverified', 'role not re-read']));
    expect(walked.complete).toBe(true);
    expect(walked.gaps).toEqual([]);
  });

  it('leaves a stop whose focus is unreadable to the walk own truncation gap', async () => {
    const walked = await walkPath('/unreadable-focus');
    expect(ruleDrafts(walked)).toEqual([]);
    expect(walked.complete).toBe(false);
    expect(walked.gaps.some((gap) => gap.reason.includes('the keyboard walk was cut short'))).toBe(true);
  });

  it('gives the same findings and evidence on two walks of the same page', async () => {
    for (const path of ['/div-no-role', '/empty-scroller', '/sixty-cards']) {
      const first = await walkPath(path);
      const second = await walkPath(path);
      expect(ruleDrafts(second)).toEqual(ruleDrafts(first));
    }
  }, LONG_TEST_BUDGET_MS);

  it('leaves the walk own drafts and gaps unchanged on every fixture', async () => {
    const counts: Record<string, [number, number]> = {};
    for (const path of Object.keys(PAGES)) {
      // A budget far above any walk here, so a busy machine cannot cut one of the two walks short
      // and make their gaps differ for a reason that has nothing to do with the rule.
      const withRule = await walkPath(path, true, COMPARE_WALL_CLOCK_MS);
      const without = await walkPath(path, false, COMPARE_WALL_CLOCK_MS);
      expect(ruleDrafts(without)).toEqual([]);
      expect(walkOwn(withRule), path).toEqual(walkOwn(without));
      expect(withRule.gaps.map((gap) => gap.reason), path).toEqual(without.gaps.map((gap) => gap.reason));
      counts[path] = [walkOwn(withRule).length, walkOwn(without).length];
    }
    expect(Object.keys(counts)).toHaveLength(Object.keys(PAGES).length);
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
        expect(result.summary.startsWith(withoutRule.summary)).toBe(true);
        expect(result.summary).toContain('advisory: 1 preview finding(s), shown for review and never counted in the verdict');
      } finally {
        await context.close();
      }
    });
  });
});
