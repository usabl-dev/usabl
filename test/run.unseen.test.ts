/**
 * Cover for the second half of issue #152: usabl scanned a login-gated application with no
 * session, measured three blank documents, and minted `regression` from three generic axe rules
 * with `coverage.gaps: []`. Findings produced on a page the engine never saw are not weak
 * evidence, they are not evidence, so they must never reach the gate.
 */
import { describe, it, expect } from 'vitest';
import { run } from '../src/run.js';
import { runBaseline } from '../src/baseline/index.js';
import { makeFakeDeps } from '../src/deps/fakes.js';
import { makeCheckRunner } from '../src/providers/check-runner.js';
import { makeStepRunner } from '../src/providers/keyboard-walk/steps.js';
import { testConfig } from './helpers.js';
import type { Draft, ScreenScan, TranscriptStop } from '../src/contracts/index.js';

const config = testConfig({
  surfaces: [
    { id: 'overview', url: 'http://127.0.0.1:4200/overview', files: ['fixtures/app/src/OverviewPage.tsx'] },
    { id: 'jobs', url: 'http://127.0.0.1:4200/jobs', files: ['fixtures/app/src/JobsPage.tsx'] },
    { id: 'inventories', url: 'http://127.0.0.1:4200/inventories', files: ['fixtures/app/src/InventoriesPage.tsx'] },
  ],
});

const guardOk = { files: { 'usabl.config.json': '{}' }, headContents: { 'usabl.config.json': '{}' } };

const changedAll = [
  { code: 'M', path: 'fixtures/app/src/OverviewPage.tsx' },
  { code: 'M', path: 'fixtures/app/src/JobsPage.tsx' },
  { code: 'M', path: 'fixtures/app/src/InventoriesPage.tsx' },
];

// The path a live blank page actually reports for the document body. Verified against a running
// dev server whose backend was down: every one of fifty tab presses left focus here.
const BODY_PATH = 'html > body:nth-child(2)';

const bodyOnlyStops: TranscriptStop[] = [{ index: 0, elementPath: BODY_PATH, announcement: [], onBody: true }];

const realStops = (path: string): TranscriptStop[] => [{ index: 0, elementPath: path, announcement: [] }];

// The three rules axe fires on an empty document. They carry no accessible name, so each keys on
// the structural basis and every screen produces the same key once the screen id is set aside.
const BLANK_PAGE_RULES = ['aria-required-children', 'landmark-one-main', 'page-has-heading-one'];

function draft(screenId: string, rule: string, overrides: Partial<Draft> = {}): Draft {
  return {
    rule,
    layer: 'axe',
    severity: 'serious',
    evidenceClass: 'deterministic',
    screenId,
    elementPath: 'html',
    elementName: null,
    role: null,
    whatUserExperiences: '',
    why: '',
    fix: '',
    evidence: {},
    confidence: 'fail',
    ...overrides,
  };
}

function blankScreen(screenId: string): ScreenScan {
  const surface = config.surfaces.find((s) => s.id === screenId);
  return {
    screenId,
    url: surface?.url ?? '',
    stops: bodyOnlyStops,
    drafts: BLANK_PAGE_RULES.map((rule) => draft(screenId, rule)),
    gaps: [],
    applicability: [],
    reachedSelectorPresent: null,
  };
}

const blankRun = {
  ...guardOk,
  changed: changedAll,
  scans: {
    overview: blankScreen('overview'),
    jobs: blankScreen('jobs'),
    inventories: blankScreen('inventories'),
  },
};

describe('unseen screens', () => {
  it('refuses the run when every affected screen is blank (issue #152)', async () => {
    const r = await run(makeFakeDeps(blankRun), config);

    // No accessibility verdict is honest when nothing was measured.
    expect(r.verdict).toBeNull();
    expect(r.accessibilityVerdict).toBeNull();
    expect(r.exitCode).toBe(4);
    expect(r.accessibilityExitCode).toBe(4);
    expect(r.summary).toContain('never saw the application');
    // Refusal is not idle. Idle means no UI-touching files changed, which is a legitimate state.
    expect(r.coverage.nothingToCheck).toBe(false);
    // The blank-page rules must not survive as findings, and no floor draft can be built from them.
    expect(r.findings).toEqual([]);
    expect(r.screens.flatMap((screen) => screen.drafts)).toEqual([]);
    // Every screen is disclosed, with a reason a human can act on.
    expect(r.coverage.gaps).toHaveLength(3);
    for (const gap of r.coverage.gaps) {
      expect(gap.reason).not.toBe('');
      expect(gap.reason).toContain('did not see');
    }
    expect(r.receipt).toBeNull();
  });

  it('drops drafts and records one gap for a body-only screen', async () => {
    const deps = makeFakeDeps({
      ...guardOk,
      changed: changedAll,
      scans: {
        overview: blankScreen('overview'),
        // Two screens that were really walked, so the whole run is not refused.
        jobs: { screenId: 'jobs', url: config.surfaces[1]!.url, stops: realStops('button:nth-child(1)'), drafts: [], gaps: [], applicability: [], reachedSelectorPresent: null },
        inventories: {
          screenId: 'inventories',
          url: config.surfaces[2]!.url,
          stops: realStops('a:nth-child(3)'),
          drafts: [],
          gaps: [],
          applicability: [],
          reachedSelectorPresent: null,
        },
      },
    });

    const r = await run(deps, config);

    expect(r.verdict).toBe('not_covered');
    expect(r.exitCode).toBe(3);
    const overview = r.screens.find((screen) => screen.screenId === 'overview');
    expect(overview?.drafts).toEqual([]);
    expect(overview?.gaps).toHaveLength(1);
    expect(overview?.gaps[0]?.state).toBe('not-covered');
    expect(overview?.gaps[0]?.reason).toContain('keyboard stop');
    expect(overview?.gaps[0]?.reason).toContain('did not see');
    // The screens usabl did walk keep their own outcome.
    expect(r.screens.filter((screen) => screen.gaps.length > 0)).toHaveLength(1);
  });

  it('keeps drafts on screens at distinct URLs that measured identically', async () => {
    // Two different URLs that carry the same barrier produce byte-identical finding identities. That
    // is real coverage, not a blank page: a templated route, a shared app shell, and two pages with
    // the same barrier all look like this. The removed duplicate-render heuristic wrongly dropped
    // both. With positive reachability, identical drafts across URLs are kept and still gate.
    const cloned = (screenId: string): ScreenScan => ({
      screenId,
      url: config.surfaces.find((s) => s.id === screenId)?.url ?? '',
      stops: realStops('button:nth-child(1)'),
      drafts: [
        draft(screenId, 'color-contrast', {
          elementPath: 'button',
          elementName: 'Save',
          role: 'button',
          evidence: { name: { value: 'Save', source: 'ax-tree', fromTree: true } },
        }),
      ],
      gaps: [],
      applicability: [],
      reachedSelectorPresent: null,
    });
    const deps = makeFakeDeps({
      ...guardOk,
      changed: changedAll,
      scans: {
        overview: cloned('overview'),
        jobs: cloned('jobs'),
        inventories: {
          screenId: 'inventories',
          url: config.surfaces[2]!.url,
          stops: realStops('a:nth-child(3)'),
          drafts: [],
          gaps: [],
          applicability: [],
          reachedSelectorPresent: null,
        },
      },
    });

    const r = await run(deps, config);

    // Both screens are seen, their drafts survive, and a real barrier gates.
    expect(r.verdict).toBe('regression');
    for (const screenId of ['overview', 'jobs']) {
      const screen = r.screens.find((s) => s.screenId === screenId);
      expect(screen?.drafts).toHaveLength(1);
      expect(screen?.gaps).toEqual([]);
    }
    expect(r.screens.find((s) => s.screenId === 'inventories')?.gaps).toEqual([]);
    expect(r.coverage.gaps).toEqual([]);
  });

  it('still reports regression when a real barrier sits beside an unseen screen', async () => {
    // Precedence stays as it is: a genuine new barrier is the actionable answer even when another
    // screen was never seen. The gap is still disclosed on the screen it belongs to.
    const barrier = draft('jobs', 'color-contrast', {
      elementPath: 'button',
      elementName: 'Save',
      role: 'button',
      evidence: { name: { value: 'Save', source: 'ax-tree', fromTree: true } },
    });
    const deps = makeFakeDeps({
      ...guardOk,
      changed: changedAll,
      scans: {
        overview: blankScreen('overview'),
        jobs: {
          screenId: 'jobs',
          url: config.surfaces[1]!.url,
          stops: realStops('button:nth-child(1)'),
          drafts: [barrier],
          gaps: [],
          applicability: [],
          reachedSelectorPresent: null,
        },
        inventories: {
          screenId: 'inventories',
          url: config.surfaces[2]!.url,
          stops: realStops('a:nth-child(3)'),
          drafts: [],
          gaps: [],
          applicability: [],
          reachedSelectorPresent: null,
        },
      },
    });

    const r = await run(deps, config);

    expect(r.verdict).toBe('regression');
    expect(r.exitCode).toBe(1);
    expect(r.findings.filter((f) => f.status === 'new').map((f) => f.rule)).toEqual(['color-contrast']);
    expect(r.coverage.gaps).toHaveLength(1);
  });

  it('leaves a screen that was really walked alone', async () => {
    const deps = makeFakeDeps({
      ...guardOk,
      changed: changedAll,
      scans: {
        overview: {
          screenId: 'overview',
          url: config.surfaces[0]!.url,
          stops: realStops('button:nth-child(1)'),
          drafts: [draft('overview', 'landmark-one-main')],
          gaps: [],
          applicability: [],
          reachedSelectorPresent: null,
        },
        jobs: { screenId: 'jobs', url: config.surfaces[1]!.url, stops: realStops('a:nth-child(2)'), drafts: [], gaps: [], applicability: [], reachedSelectorPresent: null },
        inventories: {
          screenId: 'inventories',
          url: config.surfaces[2]!.url,
          stops: realStops('a:nth-child(3)'),
          drafts: [],
          gaps: [],
          applicability: [],
          reachedSelectorPresent: null,
        },
      },
    });

    const r = await run(deps, config);

    expect(r.verdict).toBe('regression');
    expect(r.coverage.gaps).toEqual([]);
    expect(r.screens.find((s) => s.screenId === 'overview')?.drafts).toHaveLength(1);
  });

  it('does not call two clean screens duplicates of each other', async () => {
    // Two screens with no findings share an empty identity set. That is the absence of evidence,
    // not evidence they are the same page, so a clean run must still verify.
    const deps = makeFakeDeps({
      ...guardOk,
      changed: changedAll,
      scans: {
        overview: {
          screenId: 'overview',
          url: config.surfaces[0]!.url,
          stops: realStops('button:nth-child(1)'),
          drafts: [],
          gaps: [],
          applicability: [],
          reachedSelectorPresent: null,
        },
        jobs: { screenId: 'jobs', url: config.surfaces[1]!.url, stops: realStops('a:nth-child(2)'), drafts: [], gaps: [], applicability: [], reachedSelectorPresent: null },
        inventories: {
          screenId: 'inventories',
          url: config.surfaces[2]!.url,
          stops: realStops('a:nth-child(3)'),
          drafts: [],
          gaps: [],
          applicability: [],
          reachedSelectorPresent: null,
        },
      },
    });

    const r = await run(deps, config);

    expect(r.verdict).toBe('verified');
    expect(r.coverage.gaps).toEqual([]);
  });

  it('never mints verified with a receipt for a body-only screen whose reachedWhen matched the app shell', async () => {
    // A reachedWhen aimed at a persistent app shell element (header, nav, footer) matches on every
    // route, including a login wall or a screen that threw on mount while the shell survived. That
    // screen is still body-only, so it was never reached. The run must not mint verified for it. This
    // guards the receipt-level false green: a matched shell selector must not cancel the body-only
    // gap. Two genuinely walked screens sit beside it so the run does not take the refuse-all path.
    // The blank document carries no failing drafts, which is the reviewer's proven false green: with
    // the bug the run mints verified with a receipt, exit 0. axe firing nothing on a bare shell is
    // exactly the login-wall case the body-only floor exists to catch.
    const bodyOnlyButShellMatched: ScreenScan = {
      screenId: 'overview',
      url: config.surfaces[0]!.url,
      stops: bodyOnlyStops,
      drafts: [],
      gaps: [],
      applicability: [],
      // The operator pointed reachedWhen at header.app-shell, which the surviving shell still carries.
      reachedSelectorPresent: true,
      reachedWhenSelector: 'header.app-shell',
    };
    const deps = makeFakeDeps({
      ...guardOk,
      changed: changedAll,
      scans: {
        overview: bodyOnlyButShellMatched,
        jobs: { screenId: 'jobs', url: config.surfaces[1]!.url, stops: realStops('a:nth-child(2)'), drafts: [], gaps: [], applicability: [], reachedSelectorPresent: null },
        inventories: {
          screenId: 'inventories',
          url: config.surfaces[2]!.url,
          stops: realStops('a:nth-child(3)'),
          drafts: [],
          gaps: [],
          applicability: [],
          reachedSelectorPresent: null,
        },
      },
    });

    const r = await run(deps, config);

    // The body-only screen is not covered, so the run cannot verify and mints no receipt.
    expect(r.verdict).not.toBe('verified');
    expect(r.receipt).toBeNull();
    expect(r.verdict).toBe('not_covered');
    expect(r.exitCode).toBe(3);
    const overview = r.screens.find((s) => s.screenId === 'overview');
    expect(overview?.drafts).toEqual([]);
    const gap = overview?.gaps.find((g) => g.state === 'not-covered');
    expect(gap?.reason).toContain('keyboard stop');
  });
});

// A screen with nothing to Tab to has a walk that stays on the body. In the CLI no readiness signal
// can tell a page that rendered from one that did not, so the screen is not covered whatever the
// signal says.
describe('a body-only screen is not covered whatever its readiness signal says', () => {
  const walked = {
    jobs: { screenId: 'jobs', url: config.surfaces[1]!.url, stops: realStops('a:nth-child(2)'), drafts: [], gaps: [], applicability: [], reachedSelectorPresent: null },
    inventories: { screenId: 'inventories', url: config.surfaces[2]!.url, stops: realStops('a:nth-child(3)'), drafts: [], gaps: [], applicability: [], reachedSelectorPresent: null },
  };

  function bodyOnlyScreen(readiness: Partial<ScreenScan>): ScreenScan {
    return {
      screenId: 'overview',
      url: config.surfaces[0]!.url,
      stops: bodyOnlyStops,
      drafts: [],
      gaps: [],
      applicability: [],
      reachedSelectorPresent: null,
      ...readiness,
    };
  }

  async function runWith(overview: ScreenScan) {
    return run(makeFakeDeps({ ...guardOk, changed: changedAll, scans: { overview, ...walked } }), config);
  }

  it('does not cover a blank page whose selector names its empty mount point and held', async () => {
    const r = await runWith(bodyOnlyScreen({ reachedSelectorPresent: true, reachedWhenSelector: '#app' }));

    expect(r.verdict).toBe('not_covered');
    expect(r.exitCode).toBe(3);
    expect(r.receipt).toBeNull();
    const gap = r.screens.find((s) => s.screenId === 'overview')?.gaps.find((g) => g.state === 'not-covered');
    expect(gap?.reason).toContain('keyboard stop');
  });

  it('does not cover a blank page whose declared selector did not hold', async () => {
    const r = await runWith(bodyOnlyScreen({ reachedSelectorPresent: false, reachedWhenSelector: 'main article' }));

    expect(r.verdict).toBe('not_covered');
    expect(r.receipt).toBeNull();
    const gap = r.screens.find((s) => s.screenId === 'overview')?.gaps.find((g) => g.state === 'not-covered');
    expect(gap?.reason).toContain('main article');
  });

  it('does not cover a blank page whose only signal is a response that arrived', async () => {
    const r = await runWith(bodyOnlyScreen({ reachedResponseSeen: true, reachedWhenResponse: '/api/overview' }));

    expect(r.verdict).toBe('not_covered');
    expect(r.receipt).toBeNull();
  });
});

describe('a crashed screen whose body has an id', () => {
  // The path of a body with an id is that id, so the blank-page detector that read the path tail
  // never saw this body. The scan is built by the real check runner and step runner over a page
  // that answers as Chromium does for <body id="app"> with nothing to focus: every Tab leaves focus
  // on the body, and the body's path is #app.
  async function crashedScan(): Promise<ScreenScan> {
    const fakes = makeFakeDeps();
    const runner = makeCheckRunner({
      browser: {
        open: async (url) =>
          Object.assign(await fakes.browser.open(url), {
            activePath: async () => '#app',
            activeElementIs: async (selector: string) => selector === 'body',
          }),
        close: async () => {},
      },
      providers: [],
      config,
      allowedCapabilities: ['live'],
      stepRunner: makeStepRunner(),
      transcriptTabCap: 3,
    });
    return runner.scan({ id: 'overview', url: config.surfaces[0]!.url });
  }

  it('never reads verified', async () => {
    const scan = await crashedScan();
    expect(scan.stops.map((stop) => stop.elementPath)).toEqual(['#app']);

    const deps = makeFakeDeps({
      ...guardOk,
      changed: changedAll,
      scans: {
        overview: scan,
        jobs: { screenId: 'jobs', url: config.surfaces[1]!.url, stops: realStops('a:nth-child(2)'), drafts: [], gaps: [], applicability: [], reachedSelectorPresent: null },
        inventories: { screenId: 'inventories', url: config.surfaces[2]!.url, stops: realStops('a:nth-child(3)'), drafts: [], gaps: [], applicability: [], reachedSelectorPresent: null },
      },
    });

    const r = await run(deps, config);

    expect(r.verdict).toBe('not_covered');
    expect(r.receipt).toBeNull();
    const gap = r.screens.find((s) => s.screenId === 'overview')?.gaps.find((g) => g.state === 'not-covered');
    expect(gap?.reason).toContain('keyboard stop');
  });
});

describe('baseline against unseen screens', () => {
  const baselineConfig = config;
  const baselineFiles = {
    'usabl.config.json': '{}',
    'fixtures/app/src/OverviewPage.tsx': 'export {};\n',
    'fixtures/app/src/JobsPage.tsx': 'export {};\n',
    'fixtures/app/src/InventoriesPage.tsx': 'export {};\n',
  };

  // One screen is unseen (a body-only blank page, which becomes a coverage gap), the other two are
  // clean. Overview contributes nothing to any floor.
  const unseenAndCleanScans = {
    overview: blankScreen('overview'),
    jobs: {
      screenId: 'jobs',
      url: baselineConfig.surfaces[1]!.url,
      stops: realStops('button:nth-child(1)'),
      drafts: [draft('jobs', 'color-contrast', { elementPath: 'button', elementName: 'Save', role: 'button' })],
      gaps: [],
      applicability: [],
      reachedSelectorPresent: null,
    },
    inventories: {
      screenId: 'inventories',
      url: baselineConfig.surfaces[2]!.url,
      stops: realStops('a:nth-child(3)'),
      drafts: [],
      gaps: [],
      applicability: [],
      reachedSelectorPresent: null,
    },
  };

  it('refuses by default when a screen is unseen, and writes nothing', async () => {
    const written: Record<string, string> = {};
    const deps = makeFakeDeps({
      files: baselineFiles,
      headContents: baselineFiles,
      scans: unseenAndCleanScans,
    });

    const outcome = await runBaseline(deps, baselineConfig, {
      writeFile: async (path, contents) => {
        written[path] = contents;
      },
    });

    // A floor accepts existing debt, so a run that did not see every screen must not mint one.
    expect(outcome.wrote).toBe(false);
    expect(outcome.exitCode).toBe(3);
    expect(outcome.message).toContain('coverage gaps remain');
    expect(written).toEqual({});
  });

  it('with --partial writes a floor from only the cleanly scanned screens', async () => {
    const written: Record<string, string> = {};
    const deps = makeFakeDeps({
      files: baselineFiles,
      headContents: baselineFiles,
      scans: unseenAndCleanScans,
    });

    const outcome = await runBaseline(
      deps,
      baselineConfig,
      {
        writeFile: async (path, contents) => {
          written[path] = contents;
        },
      },
      { partial: true },
    );

    expect(outcome.wrote).toBe(true);
    expect(outcome.exitCode).toBe(0);
    const floor = JSON.parse(written['.usabl-evidence.json'] ?? '{}');
    expect(floor.scope).toBe('partial');
    // The unseen overview contributes nothing. Only the clean jobs screen has a barrier to floor.
    expect(floor.entries.map((entry: { screenId: string }) => entry.screenId)).toEqual(['jobs']);
    expect(outcome.message).toContain('partial baseline');
  });

  it('shows why each unseen screen was missed and writes no floor', async () => {
    const written: Record<string, string> = {};
    const deps = makeFakeDeps({
      files: baselineFiles,
      headContents: baselineFiles,
      scans: {
        overview: blankScreen('overview'),
        jobs: {
          ...blankScreen('jobs'),
          url: 'http://127.0.0.1:4200/jobs?view=morning#weekly',
          stops: realStops('button'),
          reachedSelectorPresent: false,
          reachedWhenSelector: '#job-list',
        },
        inventories: blankScreen('inventories'),
      },
    });

    const outcome = await runBaseline(deps, baselineConfig, {
      writeFile: async (path, contents) => {
        written[path] = contents;
      },
    });

    expect(outcome.wrote).toBe(false);
    expect(outcome.exitCode).toBe(4);
    expect(outcome.message).toContain('never saw the application');
    expect(outcome.message).toMatch(/\/overview[^\n]*Every keyboard stop stayed on the document body/);
    expect(outcome.message).toMatch(/\/jobs[^\n]*Nothing matched reachedWhen selector #job-list/);
    expect(outcome.message).toMatch(/\/inventories[^\n]*Every keyboard stop stayed on the document body/);
    expect(outcome.message).not.toContain('view=morning');
    expect(outcome.message).not.toContain('weekly');
    expect(outcome.message).not.toContain('..');
    expect(outcome.message).toContain('No baseline floor was written.');
    expect(written).toEqual({});
  });

  it('bounds long gap reasons and counts the screens omitted from the list', async () => {
    const surfaces = Array.from({ length: 21 }, (_, i) => ({
      id: `page-${i}`,
      url: `http://127.0.0.1:4200/page-${i}`,
      files: ['fixtures/app/src/OverviewPage.tsx'],
    }));
    const scans = Object.fromEntries(surfaces.map(({ id, url }) => [id, {
      ...blankScreen(id),
      url,
      stops: realStops('button'),
      reachedSelectorPresent: false,
      reachedWhenSelector: '#view-' + 'pending'.repeat(80),
    }]));
    const files = { 'usabl.config.json': '{}', 'fixtures/app/src/OverviewPage.tsx': 'export {};\n' };
    const outcome = await runBaseline(
      makeFakeDeps({ files, headContents: files, scans }),
      testConfig({ surfaces }),
      { writeFile: async () => { throw new Error('unexpected floor write'); } },
    );

    expect(outcome.exitCode).toBe(4);
    const reasons = outcome.message.split('\n').filter((line) => line.includes('Nothing matched reachedWhen'));
    expect(reasons).toHaveLength(20);
    expect(reasons.every((line) => line.includes('[shortened,'))).toBe(true);
    expect(outcome.message).toContain('1 more coverage gap not shown.');
  });
});
