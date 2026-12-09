/**
 * Real Chromium: a finding's table row is the row it was in when the check judged it, even when a
 * later provider changes the table before the scan ends.
 *
 * Gated behind USABL_INTEGRATION=1 like the other browser tests, because it launches Chromium.
 *
 * The page lists three jobs, alpha, beta, and gamma, keyed by a row header. Each row has an actions
 * button. Alpha also has a disclosure control (aria-expanded with aria-controls). The PatternFly
 * dialog probe clicks every such control, and when no dialog opens it leaves the control open. On
 * some pages that inserts a detail row under alpha, so beta and gamma each move down one place.
 *
 * axe names an element by its place among its siblings. A row read made after the probe would find
 * gamma's button by that name in beta's place and key it as beta. With a floor that accepts the
 * button in alpha and in beta, a change that fixes beta and breaks gamma would then read as carried
 * and the run as verified. It must block.
 */
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDriver, Deps, Result, UsablConfig } from '../../src/contracts/index.js';
import { runBaseline } from '../../src/baseline/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeRealBrowserDriver } from '../../src/deps/real.js';
import { parseEvidenceFloor } from '../../src/evidence/floor.js';
import { makeCheckRunner } from '../../src/providers/check-runner.js';
import { makeCoreProviders } from '../../src/providers/core-stack.js';
import { makeStepRunner } from '../../src/providers/keyboard-walk/steps.js';
import { run } from '../../src/run.js';
import { BROWSER_HOOK_LIMIT_MS } from '../support/timing.js';

const BROKEN = '<button type="button"><svg aria-hidden="true" width="12" height="12"></svg></button>';
const named = (name: string): string => `<button type="button" aria-label="Open ${name}">Open</button>`;

/**
 * What the disclosure in alpha's row does when it is clicked.
 * - `stable`: it only flips aria-expanded. Nothing in the table moves.
 * - `insert-row-id`: it inserts a detail row that carries the id aria-controls names.
 * - `insert-row`: it inserts a detail row; the id aria-controls names is on an element inside it.
 * - `unhide-row`: the detail row is in the page from the start, hidden, as PatternFly's own
 *   expandable row is, and the click shows it.
 * - `remove-row`: it removes alpha's row from the table.
 * - `reverse-rows`: it reverses the order of the body rows.
 */
type Toggle = 'stable' | 'insert-row-id' | 'insert-row' | 'unhide-row' | 'remove-row' | 'reverse-rows';

const SCRIPT = `
function toggleDetails(button, mode) {
  if (button.getAttribute('aria-expanded') === 'true') return;
  button.setAttribute('aria-expanded', 'true');
  const row = button.closest('tr');
  const body = row.parentElement;
  if (mode === 'insert-row-id' || mode === 'insert-row') {
    const detail = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 3;
    if (mode === 'insert-row-id') {
      detail.id = 'alpha-details';
      cell.textContent = 'Alpha details';
    } else {
      cell.innerHTML = '<div id="alpha-details">Alpha details</div>';
    }
    detail.append(cell);
    row.after(detail);
  } else if (mode === 'unhide-row') {
    document.getElementById('alpha-details').closest('tr').hidden = false;
  } else if (mode === 'remove-row') {
    row.remove();
  } else if (mode === 'reverse-rows') {
    for (const each of Array.from(body.children).reverse()) body.append(each);
  }
}`;

function pageHtml(toggle: Toggle, broken: { alpha: boolean; beta: boolean; gamma: boolean }): string {
  const disclosure = `<button type="button" aria-expanded="false" aria-controls="alpha-details" onclick="toggleDetails(this, '${toggle}')">Show details</button>`;
  const row = (name: 'alpha' | 'beta' | 'gamma', lead: string): string =>
    `<tr><td>${lead}</td><th scope="row">${name}</th><td>${broken[name] ? BROKEN : named(name)}</td></tr>`;
  const hiddenDetail = toggle === 'unhide-row' ? '<tr hidden><td colspan="3"><div id="alpha-details">Alpha details</div></td></tr>' : '';
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Jobs</title><script>${SCRIPT}</script></head>
  <body>
    <main class="pf-v6-c-page__main">
      <h1>Jobs</h1>
      <table aria-label="Jobs">
        <thead><tr><th scope="col">Details</th><th scope="col">Name</th><th scope="col">Actions</th></tr></thead>
        <tbody>${row('alpha', disclosure)}${hiddenDetail}${row('beta', '')}${row('gamma', '')}</tbody>
      </table>
    </main>
  </body>
</html>`;
}

/**
 * A page where each row's Edit button opens a dialog. The dialog of the broken row takes no focus.
 * Escape closes the dialog, returns focus to its button, and moves that row to the top of the
 * table, so the place the button had now holds another row's button.
 */
function dialogPageHtml(broken: 'beta' | 'gamma'): string {
  const row = (name: string): string =>
    `<tr><td></td><th scope="row">${name}</th><td><button type="button" aria-haspopup="dialog" onclick="openEdit(this)">Edit</button></td></tr>`;
  const script = `
function openEdit(button) {
  const row = button.closest('tr');
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-label', 'Edit job');
  dialog.innerHTML = '<button type="button">Done</button>';
  document.body.append(dialog);
  if (row.querySelector('th').textContent !== '${broken}') dialog.querySelector('button').focus();
  const close = (event) => {
    if (event.key !== 'Escape') return;
    document.removeEventListener('keydown', close);
    dialog.remove();
    row.parentElement.prepend(row);
    button.focus();
  };
  document.addEventListener('keydown', close);
}`;
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Jobs</title><script>${script}</script></head>
  <body>
    <main class="pf-v6-c-page__main">
      <h1>Jobs</h1>
      <table aria-label="Jobs">
        <thead><tr><th scope="col">Details</th><th scope="col">Name</th><th scope="col">Actions</th></tr></thead>
        <tbody>${row('alpha')}${row('beta')}${row('gamma')}</tbody>
      </table>
    </main>
  </body>
</html>`;
}

interface Fixture {
  origin: string;
  set(path: string, html: string): string;
  close(): Promise<void>;
}

function makeServer(): Promise<Fixture> {
  const pages = new Map<string, string>();
  const server: Server = createServer((req, res) => {
    const html = pages.get((req.url ?? '').split('?')[0] ?? '');
    if (html === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(html);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const origin = `http://127.0.0.1:${port}`;
      resolve({
        origin,
        set: (path, html) => {
          pages.set(path, html);
          return `${origin}${path}`;
        },
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

const PAGE_FILE = 'src/JobsPage.tsx';

// Hashes of the table name and of the row headers alpha and beta. No page text.
const TABLE = '982e4eb4a024fe28';
const ALPHA = 'fac7fc6a9585a659';
const BETA = 'b05076e115281a27';
const rowEntry = (layer: string, rule: string, row: string) => ({
  screenId: 'jobs',
  layer,
  rule,
  elementKey: `jobs|${rule}|row:${JSON.stringify([TABLE, row, 'button', 'td:nth-child(3)>button:nth-child(1)'])}`,
  identityBasis: 'row',
  count: 1,
});
// The floor sorts its entries by key, and beta's hash sorts before alpha's.
const STABLE_FLOOR_ENTRIES = [
  rowEntry('axe', 'button-name', BETA),
  rowEntry('axe', 'button-name', ALPHA),
  rowEntry('pf', 'pf-icon-button-name', BETA),
  rowEntry('pf', 'pf-icon-button-name', ALPHA),
];

describe.skipIf(process.env.USABL_INTEGRATION !== '1')('row read at scan time on real Chromium', () => {
  let fixture: Fixture;
  const driver = makeRealBrowserDriver({ readyTimeoutMs: 20_000 });

  beforeAll(async () => {
    fixture = await makeServer();
  }, BROWSER_HOOK_LIMIT_MS);

  afterAll(async () => {
    await driver.close();
    await fixture.close();
  }, BROWSER_HOOK_LIMIT_MS);

  function configFor(url: string): UsablConfig {
    return {
      appBaseUrl: fixture.origin,
      uiFileGlobs: ['src/**'],
      discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
      surfaces: [{ id: 'jobs', url, files: [PAGE_FILE] }],
      guardedPaths: ['usabl.config.json'],
    };
  }

  function depsFor(config: UsablConfig, floorJson: string | null, browser: BrowserDriver = driver): Deps {
    const files: Record<string, string> = { 'usabl.config.json': '{}', [PAGE_FILE]: 'export {};\n' };
    if (floorJson !== null) files['.usabl-evidence.json'] = floorJson;
    const base = makeFakeDeps({ files, headContents: files, writeTree: 'tree-jobs', changed: [{ code: 'M', path: PAGE_FILE }] });
    return {
      ...base,
      checkRunner: makeCheckRunner({
        browser,
        providers: makeCoreProviders({ keyboardWalk: false }),
        config,
        allowedCapabilities: ['live'],
        stepRunner: makeStepRunner(),
        transcriptTabCap: 8,
      }),
    };
  }

  async function baseline(path: string, toggle: Toggle): Promise<{ exitCode: number; floorJson: string | null }> {
    const url = fixture.set(path, pageHtml(toggle, { alpha: true, beta: true, gamma: false }));
    const config = configFor(url);
    let floorJson: string | null = null;
    const outcome = await runBaseline(depsFor(config, null), config, {
      writeFile: async (_path, contents) => {
        floorJson = contents;
      },
    });
    return { exitCode: outcome.exitCode, floorJson };
  }

  /**
   * The floor of the stable page, where alpha and beta are broken: it accepts the button in row
   * alpha and in row beta. Then a run over the page with the given toggle, where beta is fixed and
   * gamma is broken.
   */
  async function swap(path: string, toggle: Toggle): Promise<{ floorJson: string; result: Result }> {
    const stable = await baseline(`${path}-floor`, 'stable');
    expect(stable.exitCode).toBe(0);
    const floorJson = stable.floorJson ?? '';
    const url = fixture.set(path, pageHtml(toggle, { alpha: true, beta: false, gamma: true }));
    const config = configFor(url);
    const result = await run(depsFor(config, floorJson), config);
    return { floorJson, result };
  }

  it('accepts the button in alpha and in beta, each by its own row, on the stable page', async () => {
    const stable = await baseline('/floor', 'stable');
    expect(stable.exitCode).toBe(0);
    const floor = parseEvidenceFloor(JSON.parse(stable.floorJson ?? ''));
    const buttons = floor.entries.filter((e) => e.rule === 'button-name');
    expect(buttons).toHaveLength(2);
    expect(buttons.every((e) => e.identityBasis === 'row' && e.count === 1)).toBe(true);
    // The exact floor the row read after every provider wrote for this page, before rows were read
    // at scan time. A page that holds still must keep every key, or every committed floor breaks.
    expect(floor.entries).toEqual(STABLE_FLOOR_ENTRIES);
  }, 120_000);

  it('writes the same floor for the page whose probe inserts a detail row as for the stable page', async () => {
    const stable = await baseline('/same-floor-stable', 'stable');
    const moving = await baseline('/same-floor-moving', 'insert-row');
    expect(stable.exitCode).toBe(0);
    expect(moving.exitCode).toBe(0);
    expect(moving.floorJson).toBe(stable.floorJson);
  }, 180_000);

  // Each way the probe's click can change the table. The place gamma's row had when axe ran: the
  // hidden detail row is already in the table then, so gamma is the fourth row there.
  const CASES: Array<{ toggle: Toggle; when: string; gammaAt: number }> = [
    { toggle: 'insert-row', when: 'the probe inserts a detail row with no key above it', gammaAt: 3 },
    { toggle: 'insert-row-id', when: 'the inserted detail row carries an id', gammaAt: 3 },
    { toggle: 'unhide-row', when: 'the detail row was in the page, hidden, before the click', gammaAt: 4 },
    { toggle: 'remove-row', when: 'the probe removes a row', gammaAt: 3 },
    { toggle: 'reverse-rows', when: 'the probe reverses the rows', gammaAt: 3 },
  ];

  for (const { toggle, when, gammaAt } of CASES) {
    it(`blocks the new accessibility barrier in gamma, and only that one, when ${when}`, async () => {
      const out = await swap(`/${toggle}`, toggle);
      expect(out.result.verdict).not.toBe('verified');
      expect(out.result.verdict).toBe('regression');
      expect(out.result.coverage.gaps).toEqual([]);
      const status = (rule: string, status: string) =>
        out.result.findings.filter((f) => f.rule === rule && f.status === status && f.identityBasis === 'row').map((f) => f.elementPath);
      expect(status('button-name', 'new')).toEqual([`tr:nth-child(${String(gammaAt)}) > td:nth-child(3) > button`]);
      expect(status('button-name', 'carried')).toEqual(['tr:nth-child(1) > td:nth-child(3) > button']);
      expect(status('pf-icon-button-name', 'new')).toHaveLength(1);
      expect(status('pf-icon-button-name', 'carried')).toHaveLength(1);
    }, 180_000);
  }

  it('blocks a dialog that takes no focus in gamma when closing each dialog moves its row to the top', async () => {
    // The floor accepts the broken dialog in beta. The change fixes beta and breaks gamma. Closing
    // gamma's dialog moves gamma's row to the top, so the place its button had holds alpha's
    // button by then, and a row read after the probe would key gamma's dialog as alpha's.
    const floorUrl = fixture.set('/dialog-floor', dialogPageHtml('beta'));
    const floorConfig = configFor(floorUrl);
    let floorJson = '';
    const outcome = await runBaseline(depsFor(floorConfig, null), floorConfig, {
      writeFile: async (_path, contents) => {
        floorJson = contents;
      },
    });
    expect(outcome.exitCode).toBe(0);
    const accepted = parseEvidenceFloor(JSON.parse(floorJson)).entries.filter((e) => e.rule === 'pf-focus-into-dialog');
    expect(accepted.map((e) => [e.identityBasis, e.count])).toEqual([['row', 1]]);
    expect(accepted[0]!.elementKey).toContain(`"${BETA}"`);

    const url = fixture.set('/dialog', dialogPageHtml('gamma'));
    const config = configFor(url);
    const result = await run(depsFor(config, floorJson), config);
    const status = (rule: string, status: string) => result.findings.filter((f) => f.rule === rule && f.status === status).length;
    expect(result.verdict).toBe('regression');
    expect(result.coverage.gaps).toEqual([]);
    expect(status('pf-focus-into-dialog', 'new')).toBe(1);
    expect(status('pf-focus-into-dialog', 'carried')).toBe(0);
    // The probe checks that focus returned by the trigger's place. A row that moved to the top when
    // its dialog closed is not at that place any more, so the check fails for the second and third
    // triggers on both pages: beta and gamma, each keyed by its own row, so both are carried.
    expect(status('pf-modal-focus-return', 'new')).toBe(0);
    expect(status('pf-modal-focus-return', 'carried')).toBe(2);
  }, 180_000);

  it('reads each finding row once per scan, on this page and on a sixty-row page', async () => {
    let calls = 0;
    const counting: BrowserDriver = {
      open: async (target) => {
        const real = await driver.open(target);
        return {
          ...real,
          rowContext: async (query) => {
            calls += 1;
            return real.rowContext(query);
          },
        };
      },
      close: async () => {},
    };
    const jobs = fixture.set('/calls-jobs', pageHtml('insert-row', { alpha: true, beta: false, gamma: true }));
    const jobsConfig = configFor(jobs);
    const jobsResult = await run(depsFor(jobsConfig, null, counting), jobsConfig);
    const jobsCalls = calls;

    calls = 0;
    const rows = Array.from({ length: 60 }, (_, index) => {
      const name = `job-${String(index + 1).padStart(2, '0')}`;
      return `<tr><td></td><th scope="row">${name}</th><td>${index % 2 === 0 ? BROKEN : named(name)}</td></tr>`;
    }).join('');
    const sixty = fixture.set(
      '/calls-sixty',
      pageHtml('stable', { alpha: false, beta: false, gamma: false }).replace(/<tbody>.*<\/tbody>/s, `<tbody>${rows}</tbody>`),
    );
    const sixtyConfig = configFor(sixty);
    const sixtyResult = await run(depsFor(sixtyConfig, null, counting), sixtyConfig);
    const sixtyCalls = calls;

    // One read per finding a row can key, as when every row was read after the providers: two
    // buttons and two PatternFly drafts here, thirty of each on the sixty-row page. The dialog
    // probe also reads the row of each control before it clicks it: one, alpha's disclosure, here,
    // and none on the sixty-row page, which has no such control.
    const rowFindings = (result: Result): number => result.findings.filter((f) => f.identityBasis === 'row').length;
    expect(rowFindings(jobsResult)).toBe(4);
    expect(jobsCalls).toBe(5);
    expect(rowFindings(sixtyResult)).toBe(60);
    expect(sixtyCalls).toBe(60);
  }, 240_000);
});
