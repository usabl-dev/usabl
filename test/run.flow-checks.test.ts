/**
 * Flow requirements at the run level, through the real check runner, step runner, providers, and
 * gate, with a scripted page.
 *
 * Two ways a flow used to pass without looking. The capture runs for the life of the page, so the
 * drain a flow took before its first step held speech that an earlier check caused, and the flow
 * counted it. And a step the driver could not run, such as a click with no selector, ran as
 * nothing, so the flow judged a page its steps never touched.
 */
import { describe, expect, it } from 'vitest';
import { run } from '../src/run.js';
import type { Deps, Page, Provider, Step, UsablConfig } from '../src/contracts/index.js';
import { makeFakeDeps, makeFakePage } from '../src/deps/fakes.js';
import { mapRequirementsToProviders } from '../src/intake/map-to-providers.js';
import { makeCheckRunner } from '../src/providers/check-runner.js';
import { formatSummary } from '../src/output/summary.js';
import { LOADED_ONLY_LINES } from '../src/output/verdict-line.js';
import { makeStepRunner } from '../src/providers/keyboard-walk/steps.js';

const SCREEN_URL = 'http://app.test/accounts';

const config: UsablConfig = {
  appBaseUrl: 'http://app.test',
  uiFileGlobs: ['fixtures/app/src/**'],
  discovery: { routerFile: 'fixtures/app/src/App.tsx', wideBlastGlobs: [] },
  surfaces: [{ id: 'accounts', url: SCREEN_URL, files: ['fixtures/app/src/AccountsPage.tsx'] }],
  guardedPaths: ['usabl.config.json'],
};

// A page with a Save button. The walk lands on it, then on the body. A click on #save writes
// "Saved" into the live record when the page is set to announce it.
function savePage(live: string[], announces: boolean): Page {
  let cursor = -1;
  const stops = [{ path: '#save', node: { name: 'Save', role: 'button', states: {} } }];
  const at = () => stops[cursor] ?? { path: 'body', node: null };
  return makeFakePage({
    currentUrl: async () => SCREEN_URL,
    tab: async () => {
      cursor += 1;
    },
    click: async (selector) => {
      if (selector === '#save' && announces) live.push('Saved');
    },
    activePath: async () => at().path,
    activeNode: async () => at().node,
    drainAnnouncements: async () => live.splice(0, live.length),
  });
}

// An earlier check that ends with an announcement it never drained, such as a probe whose click
// the page answered with a status message.
function earlierCheck(live: string[]): Provider {
  return {
    id: 'earlier-check',
    layer: 'axe',
    capabilities: ['live'],
    run: async () => {
      live.push('Saved');
      return [];
    },
  };
}

function flowProviders(steps: Step[]): Provider[] {
  return mapRequirementsToProviders({
    version: 1,
    requirements: [
      {
        id: 'save-announces',
        kind: 'flow',
        surface: 'accounts',
        description: 'Saving announces that the change was saved.',
        approved: true,
        assertion: { type: 'flow', steps, expectedAnnouncement: 'Saved' },
      },
    ],
  });
}

function depsFor(page: Page, providers: Provider[]): Deps {
  const files = { 'usabl.config.json': '{}' };
  const base = makeFakeDeps({
    files,
    headContents: files,
    writeTree: 'tree-flow-checks',
    changed: [{ code: 'M', path: 'fixtures/app/src/AccountsPage.tsx' }],
  });
  return {
    ...base,
    checkRunner: makeCheckRunner({
      browser: { open: async () => page, close: async () => {} },
      providers,
      config,
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 6,
    }),
  };
}

describe('a flow requirement and speech from before its first step', () => {
  it('does not pass on an announcement an earlier check caused when its own steps announce nothing', async () => {
    // The text was heard only before the flow's first step. An earlier check may have changed the
    // page, so whether the flow's steps announce it is unknown: a gap, never a pass or a fail.
    const live: string[] = [];
    const providers = [earlierCheck(live), ...flowProviders([{ do: 'tab' }])];
    const r = await run(depsFor(savePage(live, true), providers), config);
    expect(r.findings.filter((f) => f.rule === 'intake:save-announces').map((f) => f.confidence)).toEqual(['unverified']);
    expect(r.verdict).not.toBe('verified');
    expect(r.verdict).not.toBe('regression');
  });

  it('still fails when nothing announced the expected text, before the flow or during it', async () => {
    const live: string[] = [];
    const r = await run(depsFor(savePage(live, false), flowProviders([{ do: 'click', selector: '#save' }])), config);
    expect(r.findings.filter((f) => f.rule === 'intake:save-announces').map((f) => f.confidence)).toEqual(['fail']);
    expect(r.verdict).toBe('regression');
  });

  it('still passes a flow whose own step announces, after an earlier check announced the same text', async () => {
    const live: string[] = [];
    const providers = [earlierCheck(live), ...flowProviders([{ do: 'click', selector: '#save' }])];
    const r = await run(depsFor(savePage(live, true), providers), config);
    expect(r.findings.filter((f) => f.rule === 'intake:save-announces')).toEqual([]);
    expect(r.coverage.gaps).toEqual([]);
    expect(r.verdict).toBe('verified');
  });
});

describe('the words a pass prints about what it did not check', () => {
  it('are the same with a passing flow and with none, because the Result does not say which ran', async () => {
    const withFlow = await run(depsFor(savePage([], true), flowProviders([{ do: 'click', selector: '#save' }])), config);
    const withNone = await run(depsFor(savePage([], true), []), config);
    for (const r of [withFlow, withNone]) {
      expect(r.verdict).toBe('verified');
      expect(formatSummary(r)).toContain(LOADED_ONLY_LINES.map((line) => `  ${line}`).join('\n'));
      expect(formatSummary(r)).toContain('  screens checked: 1 (accounts)');
    }
  });
});

describe('a flow requirement with a step the driver cannot run', () => {
  // The walk lands on Save, then on the body. An earlier check clicked Save, which renamed it
  // "Saved" and left focus on it. A flow step that runs as nothing leaves focus there, so the flow
  // read the expected text as the focused control's name and passed.
  function savedFocusPage(): { page: Page; earlier: Provider } {
    let cursor = -1;
    let saved = false;
    const at = () => (saved ? { path: '#save', node: { name: 'Saved', role: 'button', states: {} } } : cursor === 0 ? { path: '#save', node: { name: 'Save', role: 'button', states: {} } } : { path: 'body', node: null });
    const page = makeFakePage({
      currentUrl: async () => SCREEN_URL,
      tab: async () => {
        cursor += 1;
      },
      activePath: async () => at().path,
      activeNode: async () => at().node,
    });
    const earlier: Provider = {
      id: 'earlier-check',
      layer: 'axe',
      capabilities: ['live'],
      run: async () => {
        saved = true;
        return [];
      },
    };
    return { page, earlier };
  }

  it('is not covered, and the gap names the step and what it is missing', async () => {
    const { page, earlier } = savedFocusPage();
    const r = await run(depsFor(page, [earlier, ...flowProviders([{ do: 'click' }])]), config);
    expect(r.findings.filter((f) => f.rule === 'intake:save-announces')).toEqual([]);
    const gap = r.coverage.gaps.find((g) => g.ref === 'provider:intake:save-announces');
    expect(gap?.state).toBe('not-covered');
    expect(gap?.reason).toContain('step 0 (click): a click step needs a selector');
    expect(r.verdict).toBe('not_covered');
  });

  it('is a gap, not a pass, when a step leaves focus where an earlier check put it', async () => {
    // Escape runs, but changes nothing. Focus stays on the control the earlier check renamed
    // "Saved", so its name is not evidence of anything the flow did.
    const { page, earlier } = savedFocusPage();
    const r = await run(depsFor(page, [earlier, ...flowProviders([{ do: 'press', key: 'Escape' }])]), config);
    expect(r.findings.filter((f) => f.rule === 'intake:save-announces').map((f) => f.confidence)).toEqual(['unverified']);
    expect(r.verdict).not.toBe('verified');
  });

  it('still passes the same flow with its selector written', async () => {
    const live: string[] = [];
    const r = await run(depsFor(savePage(live, true), flowProviders([{ do: 'click', selector: '#save' }])), config);
    expect(r.coverage.gaps).toEqual([]);
    expect(r.verdict).toBe('verified');
  });
});
