import { createServer, type Server } from 'node:http';
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page as PwPage } from 'playwright';
import { backendNodeIdForSelector } from '../../src/deps/real.js';
import { BROWSER_HOOK_LIMIT_MS, ONE_SCAN_LIMIT_MS } from '../support/timing.js';

// The lookup as it was before it stopped fetching the whole document. It is kept here only as the
// reference the current lookup is compared with, selector by selector, on the same page.
async function referenceLookup(cdp: CDPSession, selector: string): Promise<number | null> {
  const documentTree = (await cdp.send('DOM.getDocument', { depth: -1 })) as { root?: { nodeId?: unknown } };
  const rootNodeId = documentTree.root?.nodeId;
  if (typeof rootNodeId !== 'number') {
    return null;
  }
  const queried = (await cdp.send('DOM.querySelector', { nodeId: rootNodeId, selector })) as { nodeId?: unknown };
  if (typeof queried.nodeId !== 'number' || queried.nodeId === 0) {
    return null;
  }
  const described = (await cdp.send('DOM.describeNode', { nodeId: queried.nodeId })) as { node?: { backendNodeId?: unknown } };
  return typeof described.node?.backendNodeId === 'number' ? described.node.backendNodeId : null;
}

type Lookup = (cdp: CDPSession, selector: string) => Promise<number | null>;
type Outcome = { kind: 'node'; backendNodeId: number; mark: string | null } | { kind: 'none' } | { kind: 'throws' };

// What one lookup gave, with the data-k mark of the node it found, so a match is checked against
// the element the page meant and not only against the other lookup.
async function outcome(cdp: CDPSession, lookup: Lookup, selector: string): Promise<Outcome> {
  let backendNodeId: number | null;
  try {
    backendNodeId = await lookup(cdp, selector);
  } catch {
    return { kind: 'throws' };
  }
  if (backendNodeId === null) {
    return { kind: 'none' };
  }
  const described = (await cdp.send('DOM.describeNode', { backendNodeId })) as { node?: { attributes?: string[] } };
  const attributes = described.node?.attributes ?? [];
  const at = attributes.indexOf('data-k');
  return { kind: 'node', backendNodeId, mark: at >= 0 ? (attributes[at + 1] ?? null) : null };
}

// Runs both lookups on every selector, in both orders, and returns what the current lookup gave.
// The test fails on the first selector where the two differ.
async function compareAll(cdp: CDPSession, selectors: readonly string[]): Promise<Record<string, Outcome>> {
  const results: Record<string, Outcome> = {};
  for (const selector of selectors) {
    const before = await outcome(cdp, referenceLookup, selector);
    const current = await outcome(cdp, backendNodeIdForSelector, selector);
    const after = await outcome(cdp, referenceLookup, selector);
    expect({ selector, current }).toEqual({ selector, current: before });
    expect({ selector, current }).toEqual({ selector, current: after });
    results[selector] = current;
  }
  return results;
}

const node = (mark: string): { kind: 'node'; mark: string } => ({ kind: 'node', mark });

const PAGES: Record<string, string> = {
  '/plain': `<!doctype html><html lang="en"><head><title>Plain</title></head><body data-k="body">
    <main data-k="main"><h1 id="title" data-k="title">Orders</h1>
      <form data-k="form"><label for="q" data-k="label">Search</label><input id="q" data-k="input">
        <button type="submit" class="act" data-k="submit">Search</button></form>
      <ul data-k="list"><li data-k="li-1">One</li><li data-k="li-2">Two</li><li data-k="li-3">Three</li></ul>
      <button type="button" class="act" data-k="second-act">Export</button>
      <template id="row" data-k="template"><p data-k="template-p">Row</p></template>
      <svg data-k="svg" width="10" height="10" aria-hidden="true"><circle data-k="circle" cx="5" cy="5" r="4"></circle></svg>
    </main></body></html>`,
  '/shadow': `<!doctype html><html lang="en"><head><title>Shadow</title></head><body>
    <div id="open-host" data-k="open-host"><span class="slotted" data-k="slotted">Light child</span></div>
    <div id="closed-host" data-k="closed-host"></div>
    <script>
      const open = document.getElementById('open-host').attachShadow({ mode: 'open' });
      open.innerHTML = '<button id="inner" data-k="open-inner">Inside open</button><slot></slot>';
      const nested = document.createElement('div');
      nested.id = 'nested-host';
      nested.setAttribute('data-k', 'nested-host');
      open.appendChild(nested);
      nested.attachShadow({ mode: 'open' }).innerHTML = '<a id="deep" href="#" data-k="deep">Deep</a>';
      document.getElementById('closed-host').attachShadow({ mode: 'closed' }).innerHTML =
        '<button id="hidden-inner" data-k="closed-inner">Inside closed</button>';
    </script>
    <button id="outer" data-k="outer">Outside</button></body></html>`,
  '/frame': `<!doctype html><html lang="en"><head><title>Frame</title></head><body>
    <button id="outer" data-k="outer">Outside</button>
    <iframe id="child" src="/frame-inner" title="Inner" data-k="iframe"></iframe>
    <iframe id="srcdoc" title="Srcdoc" data-k="srcdoc" srcdoc="<button id=srcdoc-inner data-k=srcdoc-inner>In srcdoc</button>"></iframe>
  </body></html>`,
  '/frame-inner': `<!doctype html><html lang="en"><head><title>Inner</title></head><body>
    <button id="inner" data-k="frame-inner">Inside the frame</button></body></html>`,
  '/replace': `<!doctype html><html lang="en"><head><title>Before</title></head><body>
    <p id="a" data-k="old-a">Old</p><p id="b" data-k="old-b">Only before</p></body></html>`,
  '/after': `<!doctype html><html lang="en"><head><title>After</title></head><body>
    <p id="a" data-k="nav-a">After navigation</p></body></html>`,
};

// A page of several thousand elements, built when the test runs, for the cost measurement.
const LARGE_ROWS = 800;

function largePage(rows: number): string {
  const parts: string[] = [];
  for (let i = 0; i < rows; i += 1) {
    parts.push(
      `<tr data-row="${i}"><td><span class="c">Cell ${i} a</span></td><td><span class="c">Cell ${i} b</span></td>` +
        `<td><a href="#r${i}">Open ${i}</a></td><td><button type="button" class="act-${i}">Act ${i}</button></td></tr>`,
    );
  }
  return `<!doctype html><html lang="en"><head><title>Large</title></head><body><table><tbody>${parts.join('')}</tbody></table></body></html>`;
}

// Each test opens a page in a launched browser and makes a few lookups, so it gets the limit for
// one scan. The test that times many lookups on a large page keeps its own larger limit.
describe.skipIf(process.env.USABL_INTEGRATION !== '1')('selector lookup against the whole-document reference', { timeout: ONE_SCAN_LIMIT_MS }, () => {
  let server: Server;
  let base: string;
  let browser: Browser;
  let context: BrowserContext;

  beforeAll(async () => {
    const large = largePage(LARGE_ROWS);
    server = createServer((req, res) => {
      const body = req.url === '/large' ? large : PAGES[req.url ?? ''];
      if (body === undefined) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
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
      throw new Error('selector lookup fixture failed to bind');
    }
    base = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext();
  }, BROWSER_HOOK_LIMIT_MS);

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }, BROWSER_HOOK_LIMIT_MS);

  async function open(path: string): Promise<{ pw: PwPage; cdp: CDPSession }> {
    const pw = await context.newPage();
    await pw.goto(`${base}${path}`, { waitUntil: 'load' });
    return { pw, cdp: await context.newCDPSession(pw) };
  }

  it('finds the same node on a plain page, the first of several matches, and nothing for no match', async () => {
    const { pw, cdp } = await open('/plain');
    const results = await compareAll(cdp, [
      '#title',
      'li',
      'ul > li:nth-child(2)',
      '.act',
      'button[type="button"]',
      'body',
      'html',
      '#nope',
      'table td',
      'template',
      'template p',
      'svg',
      'svg circle',
    ]);
    expect(results['#title']).toMatchObject(node('title'));
    expect(results['li']).toMatchObject(node('li-1'));
    expect(results['ul > li:nth-child(2)']).toMatchObject(node('li-2'));
    expect(results['.act']).toMatchObject(node('submit'));
    expect(results['button[type="button"]']).toMatchObject(node('second-act'));
    expect(results['body']).toMatchObject(node('body'));
    expect(results['html']).toMatchObject({ kind: 'node' });
    expect(results['#nope']).toEqual({ kind: 'none' });
    expect(results['table td']).toEqual({ kind: 'none' });
    // A template's content is a separate fragment, so a document query finds the template but
    // never the nodes inside it. Inline SVG is part of the light DOM.
    expect(results['template']).toMatchObject(node('template'));
    expect(results['template p']).toEqual({ kind: 'none' });
    expect(results['svg']).toMatchObject(node('svg'));
    expect(results['svg circle']).toMatchObject(node('circle'));
    await pw.close();
  });

  it('throws for a selector the browser refuses, the same as the reference', async () => {
    const { pw, cdp } = await open('/plain');
    const results = await compareAll(cdp, ['>>', 'div[', ':not(']);
    expect(Object.values(results)).toEqual([{ kind: 'throws' }, { kind: 'throws' }, { kind: 'throws' }]);
    await pw.close();
  });

  it('reaches the light DOM only: hosts and slotted children, never inside an open or closed shadow root', async () => {
    const { pw, cdp } = await open('/shadow');
    const results = await compareAll(cdp, ['#open-host', '.slotted', '#open-host .slotted', '#closed-host', '#inner', '#nested-host', '#deep', '#hidden-inner', 'button', '#outer']);
    expect(results['#open-host']).toMatchObject(node('open-host'));
    expect(results['.slotted']).toMatchObject(node('slotted'));
    expect(results['#open-host .slotted']).toMatchObject(node('slotted'));
    expect(results['#closed-host']).toMatchObject(node('closed-host'));
    expect(results['#inner']).toEqual({ kind: 'none' });
    expect(results['#nested-host']).toEqual({ kind: 'none' });
    expect(results['#deep']).toEqual({ kind: 'none' });
    expect(results['#hidden-inner']).toEqual({ kind: 'none' });
    expect(results['button']).toMatchObject(node('outer'));
    await pw.close();
  });

  it('reaches the top document only: frame elements, never the documents inside them', async () => {
    const { pw, cdp } = await open('/frame');
    await pw.frameLocator('#child').locator('#inner').waitFor();
    await pw.frameLocator('#srcdoc').locator('#srcdoc-inner').waitFor();
    const results = await compareAll(cdp, ['#child', 'iframe', '#srcdoc', '#outer', '#inner', '#srcdoc-inner', 'button']);
    expect(results['#child']).toMatchObject(node('iframe'));
    expect(results['iframe']).toMatchObject(node('iframe'));
    expect(results['#srcdoc']).toMatchObject(node('srcdoc'));
    expect(results['#inner']).toEqual({ kind: 'none' });
    expect(results['#srcdoc-inner']).toEqual({ kind: 'none' });
    expect(results['button']).toMatchObject(node('outer'));
    await pw.close();
  });

  it('finds the new node, never a stale one, when the page replaces its document between two lookups', async () => {
    const { pw, cdp } = await open('/replace');
    const first = await compareAll(cdp, ['#a', '#b', 'p']);
    expect(first['#a']).toMatchObject(node('old-a'));

    // document.open and write replace the whole document in the same frame.
    await pw.evaluate(() => {
      document.open();
      document.write('<!doctype html><html lang="en"><body><p id="a" data-k="new-a">New</p></body></html>');
      document.close();
    });
    const second = await compareAll(cdp, ['#a', '#b', 'p']);
    expect(second['#a']).toMatchObject(node('new-a'));
    expect(second['#b']).toEqual({ kind: 'none' });
    expect(second['p']).toMatchObject(node('new-a'));
    expect((second['#a'] as { backendNodeId: number }).backendNodeId).not.toBe((first['#a'] as { backendNodeId: number }).backendNodeId);

    // A navigation in the same tab replaces the document as well.
    await pw.goto(`${base}/after`, { waitUntil: 'load' });
    const third = await compareAll(cdp, ['#a', '#b']);
    expect(third['#a']).toMatchObject(node('nav-a'));
    expect(third['#b']).toEqual({ kind: 'none' });

    // A script that swaps the root element keeps the document but replaces every node in it.
    await pw.evaluate(() => {
      const root = document.createElement('html');
      root.innerHTML = '<body><p id="a" data-k="swapped-a">Swapped</p></body>';
      document.documentElement.replaceWith(root);
    });
    const fourth = await compareAll(cdp, ['#a', 'body']);
    expect(fourth['#a']).toMatchObject(node('swapped-a'));
    await pw.close();
  });

  it('costs less per lookup than the whole-document fetch on a large page', async () => {
    const { pw, cdp } = await open('/large');
    const elementCount = await pw.evaluate(() => document.getElementsByTagName('*').length);
    expect(elementCount).toBeGreaterThan(5000);

    const LOOKUPS = 20;
    const selectors = Array.from({ length: LOOKUPS }, (_, i) => `button.act-${Math.floor((i * (LARGE_ROWS - 1)) / (LOOKUPS - 1))}`);

    // The time pass uses the session as it is, so counting adds nothing to the time.
    async function timePerLookup(lookup: Lookup): Promise<{ ms: number; ids: Array<number | null> }> {
      const ids: Array<number | null> = [];
      const start = performance.now();
      for (const selector of selectors) {
        ids.push(await lookup(cdp, selector));
      }
      return { ms: (performance.now() - start) / LOOKUPS, ids };
    }

    // The byte pass counts every byte the browser sends back during a lookup: the command answers,
    // and the node events the DOM agent sends to tell the caller about the nodes on the path to a
    // match.
    let bytes = 0;
    let counting = false;
    const counted = {
      send: async (method: string, params: unknown) => {
        const answer: unknown = await cdp.send(method as never, params as never);
        bytes += JSON.stringify(answer).length;
        return answer;
      },
    } as unknown as CDPSession;
    cdp.on('DOM.setChildNodes', (event) => {
      if (counting) {
        bytes += JSON.stringify(event).length;
      }
    });
    async function bytesPerLookup(lookup: Lookup): Promise<number> {
      bytes = 0;
      counting = true;
      for (const selector of selectors) {
        await lookup(counted, selector);
      }
      counting = false;
      return bytes / LOOKUPS;
    }

    // One warm-up lookup each, then the measured passes.
    await referenceLookup(cdp, selectors[0] ?? 'button');
    await backendNodeIdForSelector(cdp, selectors[0] ?? 'button');
    const before = await timePerLookup(referenceLookup);
    const after = await timePerLookup(backendNodeIdForSelector);
    expect(after.ids).toEqual(before.ids);
    expect(after.ids.every((id) => id !== null)).toBe(true);
    const beforeBytes = await bytesPerLookup(referenceLookup);
    const afterBytes = await bytesPerLookup(backendNodeIdForSelector);

    console.log(
      `selector lookup on ${elementCount} elements, ${LOOKUPS} lookups each: ` +
        `before ${before.ms.toFixed(1)} ms and ${Math.round(beforeBytes)} bytes per lookup, ` +
        `after ${after.ms.toFixed(1)} ms and ${Math.round(afterBytes)} bytes per lookup`,
    );
    // Bytes are counted, not timed, so this holds on a loaded machine. The lookup still costs the
    // events for the path to the match, which list the siblings of each node on that path, so the
    // bound is five times less, not a fixed size.
    expect(afterBytes * 5).toBeLessThan(beforeBytes);
    await pw.close();
    // The reference fetches the whole large page forty times, which is the cost this test
    // measures, so the test gets more than the default five seconds.
  }, 180_000);
});
