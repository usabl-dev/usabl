/**
 * Real Chromium: the source attributes the overlay plugins add in development do not change what a
 * finding is keyed by. Each page is built from source files the plugin's own transform marks, so the
 * same page exists with the attributes and without them.
 *
 * Gated behind USABL_INTEGRATION=1 like the other browser tests, because it launches Chromium.
 */
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import type { Deps, Draft, Result, UsablConfig } from '../../src/contracts/index.js';
import { runBaseline } from '../../src/baseline/index.js';
import { runAxeInIsolatedWorld } from '../../src/deps/axe-world.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeRealBrowserDriver } from '../../src/deps/real.js';
import { computeIdentity } from '../../src/primitives/identity.js';
import { readRenderedSourceFromExtra } from '../../src/primitives/rendered-source.js';
import { makeCheckRunner } from '../../src/providers/check-runner.js';
import { axeProvider } from '../../src/providers/axe/index.js';
import { makeKeyboardWalkProvider } from '../../src/providers/keyboard-walk/index.js';
import { makeStepRunner } from '../../src/providers/keyboard-walk/steps.js';
import { run } from '../../src/run.js';
import { injectJsxSourceAttributes } from '../../src/surfaces/vite-jsx-source.js';
import { BROWSER_HOOK_LIMIT_MS } from '../support/timing.js';

// Each test runs up to four full scans.
const BUDGET_MS = 180_000;
const SETTINGS = 'src/pages/Settings.tsx';
const EXTRA = 'src/components/Extra.tsx';

type Plugin = 'on' | 'off';

// The markup of one source file, as the dev server would serve it. The JSX here is plain markup, so
// what the file returns is also what the page holds.
function rendered(file: string, code: string, plugin: Plugin): string {
  const served = plugin === 'on' ? injectJsxSourceAttributes(code, file) : code;
  return served.slice(served.indexOf('(<') + 1, served.lastIndexOf('>)') + 1);
}

interface Sources {
  settings: string;
  extra: string;
}

function pageOf(sources: Sources, plugin: Plugin): string {
  const extra = rendered(EXTRA, sources.extra, plugin);
  const body = rendered(SETTINGS, sources.settings, plugin).replace(/<Extra[^>]*\/>/, () => extra);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Settings</title></head><body><div id="root">${body}</div></body></html>`;
}

const OLD = (name: string): string => `<p style="color: #aaaaaa">Old ${name}</p>`;

// Three barriers, on lines 6 to 8 of the settings file, and none in the other file.
const BASE: Sources = {
  settings: [
    'export function Settings() {',
    '  return (<main id="settings">',
    '    <h1>Settings</h1>',
    '    <p>All changes apply at once.</p>',
    '    <div class="tools">',
    `      ${OLD('x')}`,
    `      ${OLD('y')}`,
    `      ${OLD('z')}`,
    '      <p>No barrier here</p>',
    '    </div>',
    '    <Extra />',
    '    <button type="button">Save</button>',
    '  </main>);',
    '}',
  ].join('\n'),
  extra: ['export function Extra() {', '  return (<section class="extra"><p>More settings</p><p>Second</p><p>Third</p></section>);', '}'].join('\n'),
};

// The first barrier is removed from the settings file, and a different one is added on the same line
// number of the other file.
const SWAPPED: Sources = {
  settings: BASE.settings.replace(`      ${OLD('x')}`, ''),
  extra: [
    'export function Extra() {',
    '  return (<section class="extra">',
    '    <p>More settings</p>',
    '    <p>Second</p>',
    '',
    '    <p style="color: #bbbbbb">New</p>',
    '',
    '',
    '    <p>Third</p>',
    '  </section>);',
    '}',
  ].join('\n'),
};

const COMMENTED: Sources = { ...BASE, settings: `// one comment\n${BASE.settings}` };

// Elements axe names in other ways: by class, by id, by an attribute of their own, with no class or
// attribute at all, inside a frame, and inside an open shadow root.
const MIXED = [
  'export function Mixed() {',
  '  return (<main id="settings">',
  '    <h1>Mixed</h1>',
  '    <p class="muted" style="color: #aaaaaa">By class</p>',
  '    <p id="by-id" style="color: #aaaaaa">By id</p>',
  '    <p title="note" style="color: #aaaaaa">By attribute</p>',
  '    <ul><li style="color: #aaaaaa">One</li><li style="color: #aaaaaa">Two</li></ul>',
  '    <ol><li><span style="color: #aaaaaa">Deep one</span></li><li><span style="color: #aaaaaa">Deep two</span></li></ol>',
  '    <input type="text" />',
  '    <iframe title="Report" src="/frame"></iframe>',
  '    <div class="host"><template shadowrootmode="open"><section><p style="color: #aaaaaa">In a shadow root</p><p>Plain</p></section></template></div>',
  '  </main>);',
  '}',
].join('\n');
const FRAME = [
  'export function Frame() {',
  '  return (<main>',
  '    <h1>Frame</h1>',
  '    <div><p style="color: #aaaaaa">Framed one</p></div>',
  '    <div><p style="color: #aaaaaa">Framed two</p></div>',
  '  </main>);',
  '}',
].join('\n');

const mixedPage = (plugin: Plugin): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mixed</title></head><body><div id="root">${rendered('src/Mixed.tsx', MIXED, plugin)}</div></body></html>`;
const framePage = (plugin: Plugin): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Frame</title></head><body>${rendered('src/Frame.tsx', FRAME, plugin)}</body></html>`;

const keysOf = (drafts: readonly Draft[]): string[] =>
  drafts.map((draft) => computeIdentity(draft).elementKey ?? `${draft.screenId}|${draft.rule}|count`).sort();

describe.skipIf(process.env.USABL_INTEGRATION !== '1')('source attributes and saved entries on real Chromium', () => {
  const pages = new Map<string, string>();
  const driver = makeRealBrowserDriver({ readyTimeoutMs: 20_000 });
  let server: Server;
  let origin = '';

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(pages.get(req.url ?? '') ?? '');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    origin = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`;
  }, BROWSER_HOOK_LIMIT_MS);

  afterAll(async () => {
    await driver.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }, BROWSER_HOOK_LIMIT_MS);

  function configFor(): UsablConfig {
    return {
      appBaseUrl: origin,
      uiFileGlobs: ['src/**'],
      discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
      surfaces: [{ id: 'settings', url: `${origin}/`, files: [SETTINGS], reachedWhen: { selector: '#settings' } }],
      guardedPaths: ['usabl.config.json'],
    };
  }

  function runnerFor(config: UsablConfig): Deps['checkRunner'] {
    return makeCheckRunner({
      browser: driver,
      providers: [axeProvider, makeKeyboardWalkProvider()],
      config,
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 4,
    });
  }

  function depsFor(config: UsablConfig, floorJson: string | null): Deps {
    const files: Record<string, string> = { 'usabl.config.json': '{}', [SETTINGS]: 'export {};\n' };
    if (floorJson !== null) files['.usabl-evidence.json'] = floorJson;
    const base = makeFakeDeps({ files, headContents: files, writeTree: 'tree', changed: [{ code: 'M', path: SETTINGS }] });
    return { ...base, checkRunner: runnerFor(config) };
  }

  async function saved(html: string): Promise<string> {
    pages.set('/', html);
    let floorJson = '';
    const outcome = await runBaseline(depsFor(configFor(), null), configFor(), {
      writeFile: async (_path, contents) => {
        floorJson = contents;
      },
    });
    expect(outcome.message).toContain('wrote');
    return floorJson;
  }

  async function checked(html: string, floorJson: string): Promise<Result> {
    pages.set('/', html);
    return run(depsFor(configFor(), floorJson), configFor());
  }

  const elementKeys = (floorJson: string): unknown[] =>
    (JSON.parse(floorJson) as { entries: Array<{ elementKey: string | null; count: number }> }).entries.map(({ elementKey, count }) => [elementKey, count]);

  it('saves the same entries with the plugin on and off, in the form they had without it', async () => {
    const off = await saved(pageOf(BASE, 'off'));
    // Written out in full, so a change to the keys of a floor saved without the plugin shows here.
    expect(elementKeys(off)).toEqual([['settings|color-contrast|struct:unknown:.tools>p', 3]]);
    expect(await saved(pageOf(BASE, 'on'))).toBe(off);
  }, BUDGET_MS);

  it.each(['off', 'on'] as const)('blocks a new barrier on the line number of a removed one, plugin %s', async (plugin) => {
    const result = await checked(pageOf(SWAPPED, plugin), await saved(pageOf(BASE, plugin)));
    expect(result.verdict).toBe('regression');
    expect(result.findings.filter((finding) => finding.status === 'new').map((finding) => finding.elementKey)).toEqual([
      'settings|color-contrast|struct:unknown:section>p',
    ]);
  }, BUDGET_MS);

  it.each(['off', 'on'] as const)('still matches after a line is added above the entries, plugin %s', async (plugin) => {
    const result = await checked(pageOf(COMMENTED, plugin), await saved(pageOf(BASE, plugin)));
    expect(result.verdict).toBe('verified');
    expect(result.floorHeadroom).toEqual([]);
  }, BUDGET_MS);

  it('matches a page served without the plugin, and the other way round', async () => {
    expect((await checked(pageOf(BASE, 'off'), await saved(pageOf(BASE, 'on')))).verdict).toBe('verified');
    expect((await checked(pageOf(BASE, 'on'), await saved(pageOf(BASE, 'off')))).verdict).toBe('verified');
  }, BUDGET_MS);

  it('gives the same keys for classes, ids, attributes, bare elements, frames, and shadow roots', async () => {
    const scanOf = async (plugin: Plugin): Promise<Draft[]> => {
      pages.set('/', mixedPage(plugin));
      pages.set('/frame', framePage(plugin));
      const scan = await runnerFor(configFor()).scan({ id: 'settings', url: `${origin}/` });
      expect(scan.gaps).toEqual([]);
      return scan.drafts;
    };
    const off = await scanOf('off');
    const on = await scanOf('on');
    // The frame and the shadow root both hold a barrier, so the comparison covers them.
    expect(off.some((draft) => draft.elementPath.startsWith('iframe '))).toBe(true);
    expect(off.some((draft) => draft.elementPath.startsWith('.host,'))).toBe(true);
    expect(off.length).toBeGreaterThanOrEqual(10);
    expect(keysOf(on)).toEqual(keysOf(off));
    expect(on.map((draft) => draft.elementPath).sort()).toEqual(off.map((draft) => draft.elementPath).sort());
  }, BUDGET_MS);

  it('keeps the source file and line on each finding', async () => {
    pages.set('/', pageOf(BASE, 'on'));
    const scan = await runnerFor(configFor()).scan({ id: 'settings', url: `${origin}/` });
    const sources = scan.drafts.filter((draft) => draft.rule === 'color-contrast').map((draft) => readRenderedSourceFromExtra(draft));
    expect(sources).toEqual([6, 7, 8].map((line) => ({ file: SETTINGS, line })));
  }, BUDGET_MS);

  it('changes nothing the page can see while axe runs', async () => {
    pages.set('/', pageOf(BASE, 'on'));
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${origin}/`);
      const before = await page.content();
      await page.evaluate(() => {
        const seen: string[] = [];
        Reflect.set(window, 'seen', seen);
        new MutationObserver((records) => seen.push(...records.map((record) => record.type))).observe(document, {
          attributes: true, childList: true, characterData: true, subtree: true,
        });
      });
      await runAxeInIsolatedWorld(page, await page.context().newCDPSession(page), {});
      expect(await page.evaluate(() => Reflect.get(window, 'seen') as unknown)).toEqual([]);
      expect(await page.content()).toBe(before);
    } finally {
      await browser.close();
    }
  }, BUDGET_MS);
});
