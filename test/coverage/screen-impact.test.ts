import { describe, expect, it } from 'vitest';
import type { Draft, EvidenceFloor, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeBrief } from '../../src/brief/index.js';
import { formatBrief } from '../../src/output/brief.js';
import { formatSummary } from '../../src/output/summary.js';
import { computeCoverage } from '../../src/coverage/planner.js';
import { scrubPublishedResult } from '../../src/surfaces/scrub.js';
import { projectPrComment } from '../../src/surfaces/pr-comment.js';
import { parseResultDocument } from '../../src/intake/result-document.js';
import { projectOverlay } from '../../src/surfaces/overlay-host.js';
import { run } from '../../src/run.js';
import { dialogAt, entryFor, floorOf, scanOf } from '../history/helpers.js';

const origin = 'http://127.0.0.1:5173';
const routes = [
  { screenId: 'help', url: '/help', entryFile: 'src/Help.tsx' },
  { screenId: 'home', url: '/home', entryFile: 'src/Home.tsx' },
];
const config: UsablConfig = {
  appBaseUrl: origin,
  uiFileGlobs: ['src/**/*.tsx'],
  discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: ['src/App.tsx'] },
  surfaces: [
    { id: 'home', url: origin + '/account', overridesDiscoveredRoute: true, files: ['src/Home.tsx'] },
    { id: 'menu', url: origin + '/menu', files: [] },
  ],
  guardedPaths: ['usabl.config.json', 'usabl.routes.json'],
  debtPolicy: { enforce: true },
};
const barrier = dialogAt(1, { screenId: 'home' });
const due = floorOf([{ ...entryFor(barrier, 1), due: '2026-10-01T00:00:00.000Z' }]);

function fixture(floor: EvidenceFloor = floorOf([]), home: Draft[] = [], reached = true) {
  const files = {
    'usabl.routes.json': JSON.stringify({ routes }),
    'usabl.config.json': JSON.stringify(config),
    '.usabl-evidence.json': JSON.stringify(floor),
    'src/App.tsx': "import './Header';",
    'src/Header.tsx': "import Action from './Action'; export const Header = () => <header><Action /></header>;",
    'src/Help.tsx': "import Action from './Action'; export const Help = () => <Action label='Help' />;",
    'src/Home.tsx': 'export const Home = () => <main>Account</main>;',
    'src/Action.tsx': 'export default ({ label }) => <button aria-label={label} />;',
  };
  return makeFakeDeps({
    files, headContents: files, now: '2026-10-28T00:00:00.000Z',
    scans: {
      home: scanOf('home', home, { url: origin + '/account', reachedSelectorPresent: reached }),
      help: scanOf('help', []),
      menu: scanOf('menu', []),
    },
  });
}

describe('known consumers and additional app scans', () => {
  it('finds a new barrier in the undeclared shared header without blaming a changed file for it', async () => {
    const result = await run(fixture(floorOf([]), [barrier]), config, { changedFiles: ['src/Action.tsx'] });
    expect(result.verdict).toBe('regression');
    expect(result.coverage.affected.map(s => s.screenId)).toEqual(['help']);
    expect(result.coverage.additionalScreens?.map(s => [s.screenId, s.url])).toEqual([
      ['home', origin + '/account'], ['menu', origin + '/menu'],
    ]);
    const finding = result.findings.find(f => f.screenId === 'home' && f.status === 'new');
    expect(finding).toBeDefined();
    expect(finding?.appSource).toBeUndefined();
    expect(projectOverlay(result).coverage.additionalScreens?.map(s => s.screenId)).toEqual(['home', 'menu']);
    expect(parseResultDocument(JSON.parse(JSON.stringify(result))).coverage).toEqual(result.coverage);
  });

  it('records every checked screen on the receipt and warns about overdue debt on an additional screen', async () => {
    const result = await run(fixture(due, [barrier]), config, { changedFiles: ['src/Help.tsx'] });
    expect(result.verdict).toBe('verified');
    expect(result.screens.map(s => s.screenId).sort()).toEqual(['help', 'home', 'menu']);
    expect(result.receipt?.coverage.checked).toEqual(['help', 'home', 'menu']);
    expect(result.coverage.affected.map(s => s.screenId)).toEqual(['help']);
    expect(result.overdueDebt?.blocking).toEqual([]);
    expect(result.overdueDebt?.elsewhere.map(d => d.screenId)).toEqual(['home']);
    for (const report of [formatSummary(result), projectPrComment(result)]) {
      expect(report).toContain('2 additional app screens');
      expect(report).toContain('outside the known affected screens');
    }
  });

  it('blocks overdue debt when the same change directly affects its screen', async () => {
    const result = await run(fixture(due, [barrier]), config, { changedFiles: ['src/Help.tsx', 'src/Home.tsx'] });
    expect(result.verdict).toBe('regression');
    expect(result.overdueDebt?.blocking.map(d => d.screenId)).toEqual(['home']);
    expect(result.coverage.additionalScreens?.map(s => s.screenId)).toEqual(['menu']);
  });

  it('keeps a failed readiness check on an additional screen as a coverage gap', async () => {
    const result = await run(fixture(floorOf([]), [barrier], false), config, { changedFiles: ['src/Help.tsx'] });
    expect(result.verdict).toBe('not_covered');
    expect(result.coverage.gaps).toContainEqual(expect.objectContaining({
      ref: origin + '/account', state: 'not-covered', reason: expect.stringContaining('reachedWhen'),
    }));
    expect(result.findings.filter(f => f.screenId === 'home')).toEqual([]);
    expect(result.receipt).toBeNull();
  });

  it('scans the inventory but preserves an unresolved source', async () => {
    const result = await run(fixture(), config, { changedFiles: ['src/Unplaced.tsx'] });
    expect(result.coverage.affected).toEqual([]);
    expect(result.screens.map(s => s.screenId).sort()).toEqual(['help', 'home', 'menu']);
    expect(result.coverage.unresolvedFiles).toEqual(['src/Unplaced.tsx']);
    expect(result.verdict).toBe('not_covered');
  });

  it('keeps additional scans in the brief without claiming that each changed file reached them', async () => {
    const { fs, git } = fixture();
    const brief = await makeBrief({ fs, git, config, changedFiles: ['src/Action.tsx', 'src/Help.tsx'] });
    const home = brief.screens.find(screen => screen.id === 'home');
    expect(home?.reachedBy).toEqual([]);
    expect(home?.scanReason).toBeTruthy();
    expect(formatBrief(brief)).toContain('File mappings identify 1 as affected');
    expect(brief.screens.find(screen => screen.id === 'help')?.reachedBy.map(reach => reach.file)).toEqual(['src/Action.tsx', 'src/Help.tsx']);
  });

  it('preserves explicit global scope and leaves unrelated files idle', async () => {
    const global = await run(fixture(due, [barrier]), config, { changedFiles: ['src/App.tsx'] });
    expect(global.coverage.affected.map(s => s.screenId).sort()).toEqual(['help', 'home', 'menu']);
    expect(global.overdueDebt?.blocking.map(d => d.screenId)).toEqual(['home']);
    expect(global.coverage.additionalScreens).toBeUndefined();
    const idle = await run(fixture(), config, { changedFiles: ['README.md'] });
    expect(idle.coverage.nothingToCheck).toBe(true);
    expect(idle.screens).toEqual([]);
  });

  it('keeps a docs-only edit scoped to the page that includes its source', async () => {
    const pages = ['install', 'reference'].map(pageId => ({
      pageId, url: '/' + pageId + '.html', assemblyFile: 'docs/' + pageId + '.adoc',
      sources: ['docs/' + pageId + '.adoc'],
    }));
    const files = {
      'usabl.config.json': JSON.stringify(config),
      'usabl.routes.json': JSON.stringify({ routes }),
      'usabl.docs.json': JSON.stringify({
        format: 'asciidoc-modular', docsBaseUrl: origin, builtRoot: 'build', buildCommand: 'build-docs', pages, sharedGlobs: [],
      }),
    };
    const deps = makeFakeDeps({ files, headContents: files, scans: { install: scanOf('install', []) } });
    const result = await run(deps, config, { changedFiles: ['docs/install.adoc'] });
    expect(result.screens.map(screen => screen.screenId)).toEqual(['install']);
    expect(result.coverage.additionalScreens).toBeUndefined();
    expect(result.receipt?.coverage.checked).toEqual(['install']);
  });

  it('can read a published result when private screen ids have the same display text', async () => {
    const result = await run(fixture(), config, { changedFiles: ['src/Action.tsx'] });
    const coverage = {
      ...result.coverage,
      affected: [{ screenId: 'account?token=test-one', url: origin + '/one', provenance: 'manual' as const }],
      additionalScreens: [{ screenId: 'account?token=test-two', url: origin + '/two', reason: 'Shared code' }],
    };
    const published = scrubPublishedResult({ ...result, coverage });
    expect(published.coverage.affected[0]?.screenId).toBe(published.coverage.additionalScreens?.[0]?.screenId);
    expect(parseResultDocument(published).coverage).toEqual(published.coverage);
  });

  it('does not assign debt to a screen reached only through an ambiguous import', async () => {
    for (const imports of ["import Widget from './Widget';", "import Widget from './Widget';\nimport Exact from './Widget.tsx';"]) {
      const files = {
        'usabl.routes.json': JSON.stringify({ routes }),
        'usabl.config.json': JSON.stringify(config),
        '.usabl-evidence.json': JSON.stringify(due),
        'src/Home.tsx': imports,
        'src/Help.tsx': "import Action from './Action.tsx';",
        'src/Widget.tsx': "import Action from './Action.tsx';", 'src/Widget.jsx': 'export default 1;', 'src/Action.tsx': 'export default 2;',
      };
      const deps = makeFakeDeps({
        files, headContents: files, now: '2026-10-28T00:00:00.000Z',
        scans: { home: scanOf('home', [barrier]), help: scanOf('help', []), menu: scanOf('menu', []) },
      });
      const result = await run(deps, config, { changedFiles: ['src/Action.tsx'] });
      const both = imports.includes('./Widget.tsx');
      expect(result.coverage.affected.map(screen => screen.screenId).sort()).toEqual(both ? ['help', 'home'] : ['help']);
      expect(result.overdueDebt?.blocking.map(entry => entry.screenId)).toEqual(both ? ['home'] : []);
      expect(result.verdict).toBe(both ? 'regression' : 'verified');
      if (!both) expect(result.findings.find(finding => finding.screenId === 'home')?.appSource).toBeUndefined();
    }
  });

  it('checks other app screens even when a changed path can only be placed as a folder gap', async () => {
    const plan = await computeCoverage(fixture().fs, config, ['src/']);
    expect(plan.affected).toEqual([]);
    expect(plan.additionalScreens?.map(screen => screen.screenId)).toEqual(['help', 'home', 'menu']);
    expect(plan.unresolvedFiles).toContain('src/');
  });

  it('keeps a test-folder component in scope when an unavailable app alias could load it', async () => {
    const changed = 'src/tests/Fixtures.tsx';
    for (const readsAlias of [true, false]) {
      const files = {
        'usabl.routes.json': JSON.stringify({ routes }),
        'usabl.config.json': JSON.stringify(config),
        'tsconfig.json': JSON.stringify({ extends: './generated/aliases.json' }),
        'src/Home.tsx': readsAlias ? "import Note from '@/live/status';" : 'export default 1;',
        'src/Help.tsx': 'export default 1;',
        [changed]: 'export default () => <button>Book</button>;',
      };
      const plan = await computeCoverage(makeFakeDeps({ files }).fs, config, [changed]);
      expect(plan.nothingToCheck).toBe(!readsAlias);
      if (readsAlias) {
        expect(plan.unresolvedFiles).toEqual([changed]);
        expect(plan.additionalScreens?.map(screen => screen.screenId)).toEqual(['help', 'home', 'menu']);
      } else {
        expect(plan.excludedFiles?.map(file => file.ref)).toEqual([changed]);
      }
    }
  });
});
