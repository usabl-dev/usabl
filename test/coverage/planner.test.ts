import { describe, it, expect } from 'vitest';
import { computeCoverage } from '../../src/coverage/planner.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import type { UsablConfig } from '../../src/contracts/index.js';
import { UNTRUSTED_FRAME_END } from '../../src/surfaces/scrub.js';

const ESC = '\u001b';

const fsOf = (files: Record<string, string>) => makeFakeDeps({ files }).fs;

const baseConfig: UsablConfig = {
  appBaseUrl: 'http://localhost:3000',
  uiFileGlobs: ['src/**/*.tsx'],
  discovery: { routerFile: 'src/router.tsx', wideBlastGlobs: ['src/App.tsx'] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};

describe('runtime imports outside the UI globs', () => {
  const app = {
    'usabl.routes.json': JSON.stringify({ routes: [
      { screenId: 'dashboard', url: '/dashboard', entryFile: 'src/Dashboard.tsx' },
      { screenId: 'settings', url: '/settings', entryFile: 'src/Settings.tsx' },
    ] }),
    'src/router.tsx': "import Dashboard from './Dashboard'; import Settings from './Settings';",
    'src/App.tsx': "import './router'; import Header from './Header';",
    'src/Header.tsx': "import { account } from './shell-labels';",
    'src/shell-labels.ts': "export const account = '';",
    'src/Dashboard.tsx': "import { refresh } from './labels';",
    'src/Settings.tsx': 'export default function Settings() {}',
    'src/labels.ts': "export const refresh = '';",
  };

  it('finds the changed label through the route and checks the other screen without assigning it debt', async () => {
    const plan = await computeCoverage(fsOf(app), baseConfig, ['src/labels.ts']);
    expect(plan.affected.map(screen => screen.screenId)).toEqual(['dashboard']);
    expect(plan.additionalScreens?.map(screen => screen.screenId)).toEqual(['settings']);
    expect(plan.gaps).toEqual([]);
    expect(plan.nothingToCheck).toBe(false);
  });

  it('follows shell imports even when neither route imports the header', async () => {
    const plan = await computeCoverage(fsOf(app), baseConfig, ['src/shell-labels.ts']);
    expect(plan.nothingToCheck).toBe(false);
    expect(plan.affected).toEqual([]);
    expect(plan.additionalScreens?.map(screen => screen.screenId)).toEqual(['dashboard', 'settings']);
    expect(plan.gaps).toEqual([]);
  });

  it('follows a multiline re-export to a translation file', async () => {
    const fs = fsOf({ ...app, 'src/labels.ts': "export {\n default as refresh\n} from './locale.json';", 'src/locale.json': '""' });
    const plan = await computeCoverage(fs, baseConfig, ['src/locale.json']);
    expect(plan.affected.map(screen => screen.screenId)).toEqual(['dashboard']);
    expect(plan.gaps).toEqual([]);
  });

  it('keeps type-only imports, comments and unrelated modules idle', async () => {
    const fs = fsOf({
      ...app,
      'src/Dashboard.tsx': "import type { Label } from './labels'; // import { value } from './unused'",
      'src/unused.ts': 'export const value = 1;',
    });
    const plan = await computeCoverage(fs, baseConfig, ['src/labels.ts', 'src/unused.ts', 'README.md']);
    expect(plan.nothingToCheck).toBe(true);
  });

  it('discloses ambiguous runtime imports and still checks the registered screens', async () => {
    const fs = fsOf({ ...app, 'src/labels.js': 'export const refresh = "Refresh";' });
    const plan = await computeCoverage(fs, baseConfig, ['src/labels.ts']);
    expect(plan.unresolvedFiles).toContain('src/labels.ts');
    expect(plan.affected).toEqual([]);
    expect(plan.additionalScreens).toHaveLength(2);
  });

  it.each([
    ["import labels = require('./labels');", 'src/labels.ts'],
    ["import './test/labels';", 'src/test/labels.ts'],
    ["import { label } from './labels.test';", 'src/labels.test.ts'],
  ])('follows the runtime edge in %s', async (source, file) => {
    const fs = fsOf({ ...app, 'src/Dashboard.tsx': source, [file]: "export const label = '';" });
    const plan = await computeCoverage(fs, baseConfig, [file]);
    expect(plan.affected.map(screen => screen.screenId)).toEqual(['dashboard']);
    expect(plan.gaps).toEqual([]);
  });

  it('limits unknown runtime paths to plausible app files', async () => {
    const fs = fsOf({ ...app, 'src/Dashboard.tsx': 'const label = import(locale);' });
    const idle = await computeCoverage(fs, baseConfig, ['README.md', 'api/handler.ts', 'test/example.test.ts']);
    expect(idle.nothingToCheck).toBe(true);
    const possible = await computeCoverage(fs, baseConfig, ['src/labels.ts']);
    expect(possible.unresolvedFiles).toContain('src/labels.ts');
  });

  it('scans shared UI dependencies when a glob loads the component', async () => {
    const fs = fsOf({
      ...app,
      'src/Dashboard.tsx': "const pages = import.meta.glob('./pages/*.tsx');",
      'src/pages/Page.tsx': "import { refresh } from '../labels';",
    });
    const plan = await computeCoverage(fs, baseConfig, ['src/labels.ts']);
    expect(plan.additionalScreens).toHaveLength(2);
    expect(plan.affected).toEqual([]);
  });

  it.each([
    ["import '/src/strings.ts';", 'src/strings.ts', "export { refresh } from './labels';"],
    ["const pages = import.meta.glob('./pages/*.ts');", 'src/pages/Page.ts', "import { refresh } from '../labels';"],
  ])('follows possible runtime imports through a non-UI file in %s', async (source, via, next) => {
    const fs = fsOf({ ...app, 'src/Dashboard.tsx': source, [via]: next });
    const plan = await computeCoverage(fs, baseConfig, ['src/labels.ts']);
    expect(plan.nothingToCheck).toBe(false);
    expect(plan.unresolvedFiles).toContain('src/labels.ts');
    expect(plan.affected).toEqual([]);
    expect(plan.additionalScreens).toHaveLength(2);
  });

  it.each(['src/labels.json', 'src/labels/index.json'])('keeps an extensionless translation import in scope for %s', async file => {
    const files: Record<string, string> = { ...app, [file]: '{"refresh":""}' };
    delete files['src/labels.ts'];
    const plan = await computeCoverage(fsOf(files), baseConfig, [file]);
    expect(plan.nothingToCheck).toBe(false);
    expect(plan.additionalScreens).toHaveLength(2);
    expect(plan.unresolvedFiles).toContain(file);
  });

  it('keeps a deleted label in scope when the same import now loads a directory index', async () => {
    const files: Record<string, string> = { ...app, 'src/labels/index.ts': "export const refresh = '';" };
    delete files['src/labels.ts'];
    const plan = await computeCoverage(fsOf(files), baseConfig, ['src/labels.ts']);
    expect(plan.unresolvedFiles).toContain('src/labels.ts');
    expect(plan.affected).toEqual([]);
    expect(plan.additionalScreens).toHaveLength(2);
  });

  it('does not connect a missing relative asset to a backend module with the same name', async () => {
    const fs = fsOf({ ...app, 'src/Dashboard.tsx': "import './assets/logo.svg';", 'api/logo.ts': '' });
    const plan = await computeCoverage(fs, baseConfig, ['api/logo.ts']);
    expect(plan.nothingToCheck).toBe(true);
  });

  it('discloses an unresolved Vite root when a root-relative import could load a label', async () => {
    const fs = fsOf({ ...app, 'src/Dashboard.tsx': "import { refresh } from '/src/labels.ts';" });
    const plan = await computeCoverage(fs, baseConfig, ['src/labels.ts']);
    expect(plan.unresolvedFiles).toContain('src/labels.ts');
    expect(plan.additionalScreens).toHaveLength(2);
  });
});

describe('computeCoverage', () => {
  it('makes a changed path that ends with a slash a gap when a glob could match a file in it, because it names a folder of unknown files', async () => {
    const cov = await computeCoverage(fsOf({ 'src/router.tsx': '' }), baseConfig, ['src/third_party/lib/', 'docs/notes.md']);

    expect(cov.nothingToCheck).toBe(false);
    expect(cov.unresolvedFiles).toEqual(['src/third_party/lib/']);
    expect(cov.gaps).toHaveLength(1);
    expect(cov.gaps[0]?.ref).toBe('src/third_party/lib/');
    expect(cov.gaps[0]?.state).toBe('unresolved');
    expect(cov.gaps[0]?.reason).toMatch(/names a folder, not a file/u);
    expect(cov.gaps[0]?.reason).not.toMatch(/submodule/u);
    expect(cov.affected).toEqual([]);
  });

  it('names a submodule in the folder gap only when the list also holds the gitlink path itself', async () => {
    const cov = await computeCoverage(fsOf({ 'src/router.tsx': '' }), baseConfig, ['src/third_party/lib', 'src/third_party/lib/']);

    expect(cov.unresolvedFiles).toEqual(['src/third_party/lib/']);
    expect(cov.gaps).toHaveLength(1);
    expect(cov.gaps[0]?.reason).not.toMatch(/^This changed path ends with a slash/u);
    expect(cov.gaps[0]?.reason).toMatch(/submodule/u);
  });

  it('gives a folder path with no gitlink beside it a gap that does not speak of a submodule', async () => {
    const cov = await computeCoverage(fsOf({ 'src/router.tsx': '' }), baseConfig, ['src/pages/', 'src/docs/']);

    expect(cov.nothingToCheck).toBe(false);
    expect(cov.unresolvedFiles).toEqual(['src/pages/', 'src/docs/']);
    expect(cov.gaps.map((gap) => gap.ref)).toEqual(['src/pages/', 'src/docs/']);
    for (const gap of cov.gaps) {
      expect(gap.state).toBe('unresolved');
      expect(gap.reason).toMatch(/^This changed path ends with a slash, so it names a folder, not a file\./u);
      expect(gap.reason).not.toMatch(/submodule/u);
    }
    expect(cov.affected).toEqual([]);
  });

  it('ignores co-located test and spec files that match a broad UI glob', async () => {
    const cov = await computeCoverage(fsOf({ 'src/router.tsx': '' }), baseConfig, [
      'src/pages/Deployments.test.tsx',
      'src/pages/Clusters.spec.tsx',
    ]);

    expect(cov.nothingToCheck).toBe(true);
    expect(cov.unresolvedFiles).toEqual([]);
    expect(cov.gaps).toEqual([]);
  });

  it('ignores UI files under a test directory', async () => {
    const cov = await computeCoverage(fsOf({ 'src/router.tsx': '' }), baseConfig, [
      'src/pages/__tests__/Deployments.tsx',
      'src/test/fixture.tsx',
      'test/browser/demo.tsx',
    ]);

    expect(cov.nothingToCheck).toBe(true);
  });

  it('returns nothingToCheck when no UI files changed', async () => {
    const cov = await computeCoverage(fsOf({ 'src/router.tsx': '' }), baseConfig, ['docs/README.md']);
    expect(cov.nothingToCheck).toBe(true);
    expect(cov.gaps).toHaveLength(0);
  });

  it('classifies a changed .tsx file as UI under a {ts,tsx} brace glob rather than a false green', async () => {
    // The common React glob src/**/*.{ts,tsx} must agree with discovery. If matchGlob
    // could not expand the brace group, App.tsx would be dropped from uiFiles, the run
    // would report nothingToCheck, and the exit code would be a silent green.
    const braceConfig: UsablConfig = {
      ...baseConfig,
      uiFileGlobs: ['src/**/*.{ts,tsx}'],
      discovery: { routerFile: 'src/router.tsx', wideBlastGlobs: ['src/**/*.{ts,tsx}'] },
    };
    const cov = await computeCoverage(fsOf({ 'src/router.tsx': '' }), braceConfig, ['src/App.tsx']);
    expect(cov.nothingToCheck).toBe(false);
  });

  it('maps a changed UI file to an affected screen via the sidecar route manifest', async () => {
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({
        routes: [{ screenId: 'clusters', url: '/clusters', entryFile: 'src/ClustersPage.tsx' }],
      }),
      'src/ClustersPage.tsx': `export default function ClustersPage() {}`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/ClustersPage.tsx']);
    expect(cov.nothingToCheck).toBe(false);
    expect(cov.affected.some((s) => s.screenId === 'clusters' && s.provenance === 'route-graph')).toBe(true);
    expect(cov.unresolvedFiles).toHaveLength(0);
    expect(cov.gaps).toHaveLength(0);
  });

  it('uses manual surface url override for route-mapped screen variants', async () => {
    const cfg: UsablConfig = {
      ...baseConfig,
      surfaces: [
        {
          id: 'clusters',
          url: 'http://localhost:3000/clusters?variant=fixed',
          files: ['src/ClustersPage.tsx'],
          // The url differs from the route's own, so the config has to say the two are one screen.
          overridesDiscoveredRoute: true,
        },
      ],
    };
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({
        routes: [{ screenId: 'clusters', url: '/clusters', entryFile: 'src/ClustersPage.tsx' }],
      }),
      'src/ClustersPage.tsx': `export default function ClustersPage() {}`,
    });
    const cov = await computeCoverage(fs, cfg, ['src/ClustersPage.tsx']);
    expect(cov.affected).toContainEqual(
      expect.objectContaining({
        screenId: 'clusters',
        url: 'http://localhost:3000/clusters?variant=fixed',
        provenance: 'route-graph',
      }),
    );
  });

  it('rejects sidecar routes that point at a different origin', async () => {
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({
        routes: [{ screenId: 'clusters', url: 'https://evil.example/p', entryFile: 'src/ClustersPage.tsx' }],
      }),
      'src/ClustersPage.tsx': `export default function ClustersPage() {}`,
    });

    await expect(computeCoverage(fs, baseConfig, ['src/ClustersPage.tsx'])).rejects.toThrow(/url/i);
  });

  it('populates a gap with a reason for a UI file that maps to no screen', async () => {
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({ routes: [] }),
      'src/Orphan.tsx': `export default function Orphan() {}`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/Orphan.tsx']);
    expect(cov.unresolvedFiles).toContain('src/Orphan.tsx');
    expect(cov.gaps).toHaveLength(1);
    expect(cov.gaps[0]!.state).toBe('unresolved');
    expect(cov.gaps[0]!.reason).not.toBe('');
  });

  it('wide-blast: a changed global file touches every known route', async () => {
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({
        routes: [
          { screenId: 'clusters', url: '/clusters', entryFile: 'src/ClustersPage.tsx' },
          { screenId: 'alerts', url: '/alerts', entryFile: null },
        ],
      }),
      'src/App.tsx': `export default function App() {}`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/App.tsx']);
    expect(cov.affected).toHaveLength(2);
    expect(cov.affected.every((s) => s.provenance === 'wide-blast')).toBe(true);
  });

  it('keeps manual surfaces additive when wide-blast already queued discovered routes', async () => {
    const cfg: UsablConfig = {
      ...baseConfig,
      surfaces: [{ id: 'admin', url: '/admin', files: ['src/App.tsx'] }],
    };
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({
        routes: [{ screenId: 'home', url: '/home', entryFile: 'src/Home.tsx' }],
      }),
      'src/App.tsx': `export default function App() {}`,
      'src/Home.tsx': `export default function Home() {}`,
    });
    const cov = await computeCoverage(fs, cfg, ['src/App.tsx']);
    expect(cov.affected).toHaveLength(2);
    expect(cov.affected.some((s) => s.screenId === 'home' && s.provenance === 'wide-blast')).toBe(true);
    expect(cov.affected.some((s) => s.screenId === 'admin' && s.provenance === 'manual')).toBe(true);
    expect(cov.unresolvedFiles).toEqual([]);
    expect(cov.gaps).toEqual([]);
  });

  it('never plans a fallback route whose derived id fails the grammar, and records it as a gap', async () => {
    // No sidecar, so discovery falls back to the router source. One route literal carries a bidi
    // control and another a blank braille cell. Neither may become a screen id, because the id
    // would key the floor, findings, waivers, and the receipt. Wide blast would have queued them,
    // so each is a skipped gap the gate reads as not covered, with the position and code point of
    // the refused character and never the id itself.
    const fs = fsOf({
      'src/router.tsx': `
        export const App = () => (
          <Routes>
            <Route path="/clusters" element={<Clusters />} />
            <Route path="/acct\u202eadmin" element={<Admin />} />
            <Route path="/docs\u2800private" element={<Docs />} />
          </Routes>
        );
      `,
      'src/App.tsx': `export default function App() {}`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/App.tsx']);

    expect(cov.affected.map((screen) => screen.screenId)).toEqual(['clusters']);
    expect(cov.affected.some((screen) => screen.screenId.includes('\u202e'))).toBe(false);
    expect(cov.affected.some((screen) => screen.screenId.includes('\u2800'))).toBe(false);
    expect(cov.unresolvedFiles).toEqual([]);
    expect(cov.gaps.map((gap) => [gap.ref, gap.state])).toEqual([
      ['/acct\u202eadmin', 'skipped'],
      ['/docs\u2800private', 'skipped'],
    ]);
    expect(cov.gaps[0]?.reason).toContain('at position 5: U+202E');
    expect(cov.gaps[0]?.reason).not.toContain('\u202e');
    expect(cov.gaps[1]?.reason).toContain('at position 5: U+2800');
    expect(cov.gaps[1]?.reason).toMatch(/usabl\.routes\.json/);
  });

  it('queues every route after a regular expression that a comment blanker would misread', async () => {
    // A reverted comment-blanking fix read /[//]/ as a line comment and dropped the route on the
    // rest of that line, and the run came back verified with that screen never scanned.
    const fs = fsOf({
      'src/router.tsx': [
        "const slashes = /[//]/; export const router = createBrowserRouter([{ path: '/first' },",
        "  { path: '/second' }]);",
      ].join('\n'),
      'src/App.tsx': `export default function App() {}`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/App.tsx']);
    expect(cov.affected.map((screen) => screen.screenId).sort()).toEqual(['first', 'second']);
    expect(cov.gaps).toEqual([]);
  });

  it('records a router file that does not parse as a gap that names the file', async () => {
    const fs = fsOf({
      'src/router.tsx': `export const App = () => <Routes><Route path="/a" ></Routes>;`,
      'src/App.tsx': `export default function App() {}`,
    });
    const cfg: UsablConfig = { ...baseConfig, surfaces: [{ id: 'login', url: '/login', files: ['src/App.tsx'] }] };
    const cov = await computeCoverage(fs, cfg, ['src/App.tsx']);
    // The manual surface is still planned, but the run cannot read as complete without the router.
    expect(cov.affected.map((screen) => screen.screenId)).toEqual(['login']);
    expect(cov.gaps.map((gap) => [gap.ref, gap.state])).toEqual([['src/router.tsx', 'skipped']]);
    expect(cov.gaps[0]?.reason).toMatch(/does not parse/);
    expect(cov.gaps[0]?.reason).toMatch(/usabl\.routes\.json/);
  });

  it('records a route path it cannot resolve as a gap with the file and line', async () => {
    const fs = fsOf({
      'src/router.tsx': [
        "import { ROUTES } from './paths';",
        'export const App = () => (',
        '  <Routes>',
        '    <Route path="/known" element={<Known />} />',
        '    <Route path={ROUTES.hidden} element={<Hidden />} />',
        '  </Routes>',
        ');',
      ].join('\n'),
      'src/App.tsx': `export default function App() {}`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/App.tsx']);
    expect(cov.affected.map((screen) => screen.screenId)).toEqual(['known']);
    expect(cov.gaps.map((gap) => [gap.ref, gap.state])).toEqual([['src/router.tsx:5', 'skipped']]);
  });

  describe('a route config list rendered through map, with no sidecar', () => {
    // The router is src/App.tsx, and a change to it is a wide-blast change.
    const appConfig: UsablConfig = { ...baseConfig, discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: ['src/App.tsx'] } };
    const app = (list: string, mapped: string): string =>
      [
        "import { Routes, Route } from 'react-router-dom';",
        "import { Home } from './Home';",
        "import { Beta } from './Beta';",
        '',
        `const routes = ${list};`,
        '',
        'export function App() {',
        '  return (',
        `    <Routes>{${mapped}.map((r) => <Route key={r.path} path={r.path} element={r.element} />)}</Routes>`,
        '  );',
        '}',
      ].join('\n');
    const list = "[{ path: '/', element: <Home /> }, { path: '/beta', element: <Beta />, enabled: false }]";

    it('records a list that passes through filter as a skipped gap with the file and line', async () => {
      // usabl does not run the filter, so it cannot tell that /beta is left out. The routes it read
      // are queued, and the run cannot read as covered.
      const fs = fsOf({ 'src/App.tsx': app(list, 'routes.filter((r) => r.enabled !== false)') });
      const cov = await computeCoverage(fs, appConfig, ['src/App.tsx']);
      expect(cov.gaps.map((gap) => [gap.ref, gap.state])).toEqual([['src/App.tsx:9', 'skipped']]);
      expect(cov.gaps[0]?.reason).toContain('filter');
      expect(cov.gaps[0]?.reason).toMatch(/usabl\.routes\.json/);
    });

    it('records a list flattened with reduce as a skipped gap', async () => {
      const fs = fsOf({ 'src/App.tsx': app(list, 'routes.reduce((all, r) => [...all, r], [])') });
      const cov = await computeCoverage(fs, appConfig, ['src/App.tsx']);
      expect(cov.gaps.map((gap) => [gap.ref, gap.state])).toEqual([['src/App.tsx:9', 'skipped']]);
      expect(cov.gaps[0]?.reason).toContain('reduce');
    });

    it('queues a plain mapped list with no gap, because nothing was assumed', async () => {
      const fs = fsOf({ 'src/App.tsx': app(list, 'routes') });
      const cov = await computeCoverage(fs, appConfig, ['src/App.tsx']);
      expect(cov.affected.map((screen) => screen.screenId)).toEqual(['root', 'beta']);
      expect(cov.gaps).toEqual([]);
    });
  });

  it('reports both the skipped route and the unresolved file when the only fallback route is unusable', async () => {
    const fs = fsOf({
      'src/router.tsx': `export const App = () => <Routes><Route path="/acct\u202eadmin" element={<Admin />} /></Routes>;`,
      'src/App.tsx': `export default function App() {}`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/App.tsx']);

    expect(cov.affected).toEqual([]);
    expect(cov.unresolvedFiles).toEqual(['src/App.tsx']);
    expect(cov.gaps.map((gap) => gap.state)).toEqual(['skipped', 'unresolved']);
  });

  it('reports an unusable fallback route when an app change needs additional scans', async () => {
    const fs = fsOf({
      'src/router.tsx': `export const App = () => <Routes><Route path="/acct\u202eadmin" element={<Admin />} /></Routes>;`,
      'src/pages/Other.tsx': `export default function Other() {}`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/pages/Other.tsx']);

    expect(cov.affected).toEqual([]);
    expect(cov.gaps.map((gap) => gap.state)).toEqual(['skipped', 'unresolved']);
  });

  it('records unresolved coverage when wide-blast matches and no routes exist', async () => {
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({ routes: [] }),
      'src/App.tsx': `export default function App() {}`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/App.tsx']);
    expect(cov.nothingToCheck).toBe(false);
    expect(cov.affected).toEqual([]);
    expect(cov.unresolvedFiles).toEqual(['src/App.tsx']);
    expect(cov.gaps).toHaveLength(1);
    expect(cov.gaps[0]!.state).toBe('unresolved');
    expect(cov.gaps[0]!.reason).not.toBe('');
  });

  it('uses manual surfaces when wide-blast matches and no routes exist', async () => {
    const cfg: UsablConfig = {
      ...baseConfig,
      surfaces: [{ id: 'login', url: '/login', files: ['src/App.tsx'] }],
    };
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({ routes: [] }),
      'src/App.tsx': `export default function App() {}`,
    });
    const cov = await computeCoverage(fs, cfg, ['src/App.tsx']);
    expect(cov.affected.some((s) => s.screenId === 'login' && s.provenance === 'manual')).toBe(true);
    expect(cov.unresolvedFiles).toEqual([]);
    expect(cov.gaps).toEqual([]);
  });

  it('manual surface config is an additive fallback', async () => {
    const cfg: UsablConfig = {
      ...baseConfig,
      surfaces: [{ id: 'login', url: '/login', files: ['src/LoginPage.tsx'] }],
    };
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({ routes: [] }),
      'src/LoginPage.tsx': `export default function LoginPage() {}`,
    });
    const cov = await computeCoverage(fs, cfg, ['src/LoginPage.tsx']);
    expect(cov.affected.some((s) => s.screenId === 'login' && s.provenance === 'manual')).toBe(true);
  });

  it('does not infer route-graph attribution from router-fallback routes', async () => {
    const fs = fsOf({
      'src/router.tsx': `export const App = () => <Routes><Route path="/clusters" element={<ClustersPage />} /></Routes>;`,
      'src/Child.tsx': `export default function Child() {}`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/Child.tsx']);
    expect(cov.affected).toEqual([]);
    expect(cov.unresolvedFiles).toEqual(['src/Child.tsx']);
    expect(cov.gaps).toHaveLength(1);
    expect(cov.gaps[0]!.state).toBe('unresolved');
    expect(cov.gaps[0]!.reason).not.toBe('');
  });

  it('maps a changed file reachable via an alias import chain to an affected screen', async () => {
    const fs = fsOf({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { paths: { '@/*': ['src/*'] } },
      }),
      'usabl.routes.json': JSON.stringify({
        routes: [{ screenId: 'clusters', url: '/clusters', entryFile: 'src/ClustersPage.tsx' }],
      }),
      'src/ClustersPage.tsx': `import { Table } from '@/components/Table';`,
      'src/components/Table.tsx': `export function Table() {}`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/components/Table.tsx']);
    expect(cov.unresolvedFiles).toEqual([]);
    expect(cov.affected.some((s) => s.screenId === 'clusters' && s.provenance === 'route-graph')).toBe(true);
  });

  it('refuses a config whose surfaces share one id instead of scanning one screen and reporting two', async () => {
    // The affected-screen map is keyed by surface id. Two screens under one id means the second
    // is dropped from the scan while its changed file still counts as mapped, so the run reports
    // both changed screens as covered when only one was ever opened. Config parsing rejects this,
    // but computeCoverage takes a UsablConfig value from any caller, so it refuses here too.
    const cfg: UsablConfig = {
      ...baseConfig,
      surfaces: [
        { id: 'settings', url: '/settings/profile', files: ['src/Profile.tsx'] },
        { id: 'settings', url: '/settings/billing', files: ['src/Billing.tsx'] },
      ],
    };
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({ routes: [] }),
      'src/Profile.tsx': `export default function Profile() {}`,
      'src/Billing.tsx': `export default function Billing() {}`,
    });

    await expect(computeCoverage(fs, cfg, ['src/Profile.tsx', 'src/Billing.tsx'])).rejects.toThrow(
      /surfaces\[1\]\.id/,
    );
  });

  it('refuses a config with a blank surface id', async () => {
    const cfg: UsablConfig = { ...baseConfig, surfaces: [{ id: '  ', url: '/login', files: ['src/LoginPage.tsx'] }] };
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({ routes: [] }),
      'src/LoginPage.tsx': `export default function LoginPage() {}`,
    });

    await expect(computeCoverage(fs, cfg, ['src/LoginPage.tsx'])).rejects.toThrow(
      /surfaces\[0\]\.id contains a character that is not allowed, at position 1: U\+0020/,
    );
  });

  // Three sources mint screen ids into one identity space: operator surfaces, discovered routes,
  // and docs manifest pages. Downstream the id alone keys floor identity, finding identity, waiver
  // matching, and applicability, so one id standing for two screens does not only drop a screen
  // from the scan, it lets one screen's floor entry absorb the other's new barrier.
  const routeAndSurface = (routeUrl: string, surfaceUrl: string, overrides?: boolean): {
    cfg: UsablConfig;
    fs: ReturnType<typeof fsOf>;
  } => ({
    cfg: {
      ...baseConfig,
      surfaces: [
        {
          id: 'shared',
          url: surfaceUrl,
          files: ['src/Billing.tsx'],
          ...(overrides === undefined ? {} : { overridesDiscoveredRoute: overrides }),
        },
      ],
    },
    fs: fsOf({
      'usabl.routes.json': JSON.stringify({
        routes: [{ screenId: 'shared', url: routeUrl, entryFile: 'src/Profile.tsx' }],
      }),
      'src/Profile.tsx': `export default function Profile() {}`,
      'src/Billing.tsx': `export default function Billing() {}`,
    }),
  });

  const changedPair = ['src/Profile.tsx', 'src/Billing.tsx'];

  // A url does not determine which screen renders. Servers keep percent spellings distinct, and a
  // redirect can send two requests for one url to two different screens. So an identical url is
  // refused exactly like a differing one: nothing about the url is treated as evidence.
  const sharedIdPairs: Array<[string, string, string]> = [
    ['a different path', '/settings/profile', 'http://localhost:3000/settings/billing'],
    ['a query parameter', '/app?screen=profile', 'http://localhost:3000/app?screen=billing'],
    ['a hash route', '/app#/profile', 'http://localhost:3000/app#/billing'],
    ['a trailing slash', '/app', 'http://localhost:3000/app/'],
    ['userinfo', '/app', 'http://someone@localhost:3000/app'],
    ['a percent-encoded unreserved character', '/users/alice', 'http://localhost:3000/users/%61lice'],
    ['percent escape hex case', '/users/%7Ealice', 'http://localhost:3000/users/%7ealice'],
    ['nothing at all, an identical url', '/app', 'http://localhost:3000/app'],
  ];

  it.each(sharedIdPairs)(
    'refuses an undeclared surface that takes a route screen id and differs by %s',
    async (_label, routeUrl, surfaceUrl) => {
      const { cfg, fs } = routeAndSurface(routeUrl, surfaceUrl);
      await expect(computeCoverage(fs, cfg, changedPair)).rejects.toThrow(
        /is also the screen id of the discovered route/,
      );
    },
  );

  it.each(sharedIdPairs)(
    'accepts the same pair once the surface declares the override, differing by %s',
    async (_label, routeUrl, surfaceUrl) => {
      const { cfg, fs } = routeAndSurface(routeUrl, surfaceUrl, true);
      await expect(computeCoverage(fs, cfg, changedPair)).resolves.toBeDefined();
    },
  );

  it('names the declaration to add when it refuses a taken screen id', async () => {
    const { cfg, fs } = routeAndSurface('/app?screen=profile', 'http://localhost:3000/app?screen=billing');
    let message = '';
    try {
      await computeCoverage(fs, cfg, changedPair);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('surfaces[0].id');
    expect(message).toContain('overridesDiscoveredRoute');
    expect(message).toMatch(/does not compare the two urls/);
  });

  it('refuses a declaration that overrides no route in an authored sidecar', async () => {
    const cfg: UsablConfig = {
      ...baseConfig,
      surfaces: [
        { id: 'typo', url: '/typo', files: ['src/Billing.tsx'], overridesDiscoveredRoute: true },
      ],
    };
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({
        routes: [{ screenId: 'shared', url: '/app', entryFile: 'src/Profile.tsx' }],
      }),
      'src/Profile.tsx': `export default function Profile() {}`,
      'src/Billing.tsx': `export default function Billing() {}`,
    });
    await expect(computeCoverage(fs, cfg, changedPair)).rejects.toThrow(
      /has no route with the screen id "typo"/,
    );
  });

  it('keeps a declaration when routes came from router text rather than an authored sidecar', async () => {
    // Router-text discovery recovers paths, not ownership, so an id missing from it proves
    // nothing. This is also the shape the trust overlay leaves behind when it suppresses a
    // diverged usabl.routes.json: refusing here would throw away a run that can still report.
    const cfg: UsablConfig = {
      ...baseConfig,
      surfaces: [
        { id: 'manual-id', url: '/manual', files: ['src/LoginPage.tsx'], overridesDiscoveredRoute: true },
      ],
    };
    const fs = fsOf({
      'src/router.tsx': `export const App = () => <Routes><Route path="/unrelated" element={<Unrelated />} /></Routes>;`,
      'src/LoginPage.tsx': `export default function LoginPage() {}`,
    });
    const cov = await computeCoverage(fs, cfg, ['src/LoginPage.tsx']);
    expect(cov.affected.some((s) => s.screenId === 'manual-id')).toBe(true);
  });

  it('refuses a docs page id that is also a surface id', async () => {
    // run() concatenates app coverage and docs coverage. One id across both means a floor entry
    // for the app screen can absorb a genuinely new docs barrier and read it as carried.
    const cfg: UsablConfig = {
      ...baseConfig,
      surfaces: [{ id: 'shared', url: '/app', files: ['src/Billing.tsx'] }],
    };
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({ routes: [] }),
      'usabl.docs.json': JSON.stringify({
        format: 'asciibinder', docsBaseUrl: 'http://localhost:4000', builtRoot: 'build',
        buildCommand: null, sharedGlobs: [],
        pages: [{ pageId: 'shared', url: '/guide', assemblyFile: 'docs/guide.adoc', sources: [] }],
      }),
      'src/Billing.tsx': `export default function Billing() {}`,
    });
    await expect(computeCoverage(fs, cfg, ['src/Billing.tsx'])).rejects.toThrow(
      /also a surfaces\[\]\.id/,
    );
  });

  it('checks page ids against a docs manifest the caller already parsed, without reading it again', async () => {
    // run() parses usabl.docs.json once and hands the result here. The check must hold against
    // that manifest, so the file system below has no usabl.docs.json at all.
    const cfg: UsablConfig = {
      ...baseConfig,
      surfaces: [{ id: 'shared', url: '/app', files: ['src/Billing.tsx'] }],
    };
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({ routes: [] }),
      'src/Billing.tsx': `export default function Billing() {}`,
    });
    const parsed = {
      format: 'asciibinder', docsBaseUrl: 'http://localhost:4000', builtRoot: 'build',
      buildCommand: null, sharedGlobs: [],
      pages: [{ pageId: 'shared', url: '/guide', assemblyFile: 'docs/guide.adoc', sources: [] }],
    };
    await expect(computeCoverage(fs, cfg, ['src/Billing.tsx'], parsed)).rejects.toThrow(
      /also a surfaces\[\]\.id/,
    );
  });

  it('refuses a docs page id that is also a discovered route screen id', async () => {
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({
        routes: [{ screenId: 'shared', url: '/app', entryFile: 'src/Profile.tsx' }],
      }),
      'usabl.docs.json': JSON.stringify({
        format: 'asciibinder', docsBaseUrl: 'http://localhost:4000', builtRoot: 'build',
        buildCommand: null, sharedGlobs: [],
        pages: [{ pageId: 'shared', url: '/guide', assemblyFile: 'docs/guide.adoc', sources: [] }],
      }),
      'src/Profile.tsx': `export default function Profile() {}`,
    });
    await expect(computeCoverage(fs, baseConfig, ['src/Profile.tsx'])).rejects.toThrow(
      /also the screen id of a discovered route/,
    );
  });

  it('checks identity even when no app UI file changed, because docs still scan', async () => {
    // The idle return comes after the identity check for exactly this case: a floor entry keyed by
    // a shared id absorbs a docs finding whether or not this planner found app work to do.
    const cfg: UsablConfig = {
      ...baseConfig,
      surfaces: [{ id: 'shared', url: '/app', files: [] }],
    };
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({ routes: [] }),
      'usabl.docs.json': JSON.stringify({
        format: 'asciibinder', docsBaseUrl: 'http://localhost:4000', builtRoot: 'build',
        buildCommand: null, sharedGlobs: [],
        pages: [{ pageId: 'shared', url: '/guide', assemblyFile: 'docs/guide.adoc', sources: [] }],
      }),
    });
    await expect(computeCoverage(fs, cfg, ['README.md'])).rejects.toThrow(/also a surfaces\[\]\.id/);
  });

  it('scrubs the urls it repeats back when it refuses a taken screen id', async () => {
    // The message quotes a route url, which is only checked for being a string. It reaches stderr
    // and the stop hook before a Result exists, so nothing downstream scrubs it.
    const cfg: UsablConfig = {
      ...baseConfig,
      surfaces: [{ id: 'settings', url: 'http://localhost:3000/billing', files: ['src/Billing.tsx'] }],
    };
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({
        routes: [{ screenId: 'settings', url: `/profile${ESC}]0;OWNED\u0007${UNTRUSTED_FRAME_END}`, entryFile: 'src/Profile.tsx' }],
      }),
      'src/Profile.tsx': `export default function Profile() {}`,
      'src/Billing.tsx': `export default function Billing() {}`,
    });

    let message = '';
    try {
      await computeCoverage(fs, cfg, changedPair);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('surfaces[0].id');
    expect(message).not.toContain(ESC);
    expect(message).not.toContain('OWNED');
    expect(message).not.toContain(UNTRUSTED_FRAME_END);
  });

  it('queues every screen that reaches a changed file, including through an ambiguous import', async () => {
    // Widget.tsx is imported by name from screen a, and by './Widget' from screen b, where
    // Widget.vue also matches. Dropping the ambiguous edge mapped the change to screen a only, and
    // screen b, which may well render Widget.tsx, was never scanned and left no gap.
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({
        routes: [
          { screenId: 'a', url: '/a', entryFile: 'src/A.tsx' },
          { screenId: 'b', url: '/b', entryFile: 'src/B.tsx' },
        ],
      }),
      'src/A.tsx': `import { Widget } from './Widget.tsx';`,
      'src/B.tsx': `import { Widget } from './Widget';`,
      'src/Widget.tsx': `export const Widget = 1;`,
      'src/Widget.vue': `<template><div /></template>`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/Widget.tsx']);
    expect(cov.affected.map((screen) => screen.screenId)).toEqual(['a']);
    expect(cov.additionalScreens?.map(screen => screen.screenId)).toContain('b');
    expect(cov.unresolvedFiles).toEqual([]);
  });

  it('scans for either candidate of an ambiguous import and keeps the unresolved change visible', async () => {
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({
        routes: [{ screenId: 'page', url: '/page', entryFile: 'src/Page.tsx' }],
      }),
      'src/Page.tsx': `import { Widget } from './Widget';`,
      'src/Widget.tsx': `export const Widget = 1;`,
      'src/Widget.vue': `<template><div /></template>`,
      'src/Orphan.tsx': `export const Orphan = 1;`,
    });
    for (const changed of ['src/Widget.tsx', 'src/Widget.vue']) {
      const cov = await computeCoverage(fs, { ...baseConfig, uiFileGlobs: ['src/**/*.tsx', 'src/**/*.vue'] }, [changed]);
      expect(cov.affected).toEqual([]);
      expect(cov.additionalScreens?.map(screen => screen.screenId)).toContain('page');
      expect(cov.unresolvedFiles).toEqual([changed]);
    }
    // The ambiguity stays disclosed in the gap of a changed file that maps to no screen.
    const orphan = await computeCoverage(fs, baseConfig, ['src/Orphan.tsx']);
    expect(orphan.unresolvedFiles).toEqual(['src/Orphan.tsx']);
    expect(orphan.gaps[0]?.reason).toContain('src/Widget.tsx, src/Widget.vue');
    expect(orphan.gaps[0]?.reason).toContain('more than one file');
  });

  // A monorepo app's own tsconfig sets its aliases. Reading only the root config resolved the
  // app's @/ imports into the root src folder, so a changed component the app renders mapped to
  // no screen.
  it('checks the app route when root and app configs map its alias to different folders', async () => {
    const fs = fsOf({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
      'packages/admin/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
      'usabl.routes.json': JSON.stringify({
        routes: [{ screenId: 'home', url: '/home', entryFile: 'packages/admin/src/Home.tsx' }],
      }),
      'packages/admin/src/router.tsx': '',
      'packages/admin/src/Home.tsx': `import { Card } from '@/components/Card';`,
      'packages/admin/src/components/Card.tsx': `export const Card = 1;`,
    });
    const config: UsablConfig = {
      ...baseConfig,
      uiFileGlobs: ['packages/admin/src/**/*.tsx'],
      discovery: { routerFile: 'packages/admin/src/router.tsx', wideBlastGlobs: [] },
    };
    const cov = await computeCoverage(fs, config, ['packages/admin/src/components/Card.tsx']);
    expect(cov.unresolvedFiles).toEqual(['packages/admin/src/components/Card.tsx']);
    expect(cov.affected).toEqual([]);
    expect(cov.additionalScreens?.map(screen => screen.screenId)).toEqual(['home']);
  });

  // The tsconfig and the Vite config of an app can sit in different folders. Reading only the
  // nearest folder that holds either one dropped the other, so a screen that imports a shared file
  // through an alias was left out while the change still mapped to another screen.
  const sharedCardConfig: UsablConfig = {
    ...baseConfig,
    uiFileGlobs: ['apps/web/src/**/*.tsx', 'legacy/**/*.tsx'],
    discovery: { routerFile: 'apps/web/src/router.tsx', wideBlastGlobs: [] },
  };
  const sharedCardFiles = {
    'usabl.routes.json': JSON.stringify({
      routes: [
        { screenId: 'home', url: '/home', entryFile: 'apps/web/src/Home.tsx' },
        { screenId: 'settings', url: '/settings', entryFile: 'apps/web/src/Settings.tsx' },
      ],
    }),
    'apps/web/src/router.tsx': '',
    'apps/web/src/Home.tsx': `import { Card } from '@/components/Card';`,
    'apps/web/src/Settings.tsx': `import { Card } from './components/Card';`,
    'apps/web/src/components/Card.tsx': `export const Card = 1;`,
  };

  it('reads the root tsconfig paths when the app folder holds only a Vite config', async () => {
    const fs = fsOf({
      ...sharedCardFiles,
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['apps/web/src/*'] } } }),
      'apps/web/vite.config.ts': `import tsconfigPaths from 'vite-tsconfig-paths';\nexport default { plugins: [tsconfigPaths({ root: '../..' })] };`,
    });
    const cov = await computeCoverage(fs, sharedCardConfig, ['apps/web/src/components/Card.tsx']);
    expect(cov.unresolvedFiles).toEqual([]);
    expect(cov.affected.map((screen) => screen.screenId).sort()).toEqual(['home', 'settings']);
  });

  it('reads the root Vite aliases when the app folder holds only a tsconfig', async () => {
    const fs = fsOf({
      ...sharedCardFiles,
      'apps/web/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
      'vite.config.ts': `export default { root: 'apps/web', resolve: { alias: { '@': './apps/web/src' } } };`,
    });
    const cov = await computeCoverage(fs, sharedCardConfig, ['apps/web/src/components/Card.tsx']);
    expect(cov.unresolvedFiles).toEqual([]);
    expect(cov.affected.map((screen) => screen.screenId).sort()).toEqual(['home', 'settings']);
  });

  // When the app configs and the root configs map one prefix to different folders, usabl cannot
  // tell which one the build uses. It follows both and says so.
  it('follows every folder an alias maps to and discloses that it resolved more than one way', async () => {
    const fs = fsOf({
      ...sharedCardFiles,
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['legacy/*'] } } }),
      'apps/web/vite.config.ts': `export default { resolve: { alias: { '@': './src' } } };`,
      'legacy/components/Card.tsx': `export const Card = 1;`,
    });
    for (const changed of ['apps/web/src/components/Card.tsx', 'legacy/components/Card.tsx']) {
      const cov = await computeCoverage(fs, sharedCardConfig, [changed]);
      expect(cov.unresolvedFiles).toEqual(changed.startsWith('legacy/') ? [changed] : []);
      expect(cov.additionalScreens?.map(screen => screen.screenId)).toContain('home');
      expect(cov.discoveryNotes).toHaveLength(1);
      expect(cov.discoveryNotes?.[0]?.ref).toBe('apps/web/src/Home.tsx');
      expect(cov.discoveryNotes?.[0]?.reason).toContain("'@/components/Card'");
      expect(cov.discoveryNotes?.[0]?.reason).toContain('apps/web/src/components/Card.tsx, legacy/components/Card.tsx');
      expect(cov.discoveryNotes?.[0]?.reason).toContain('more than one way');
    }
  });

  it('includes alias diagnostics when an unresolved file imports through a broken alias', async () => {
    const fs = fsOf({
      'usabl.routes.json': JSON.stringify({ routes: [] }),
      'src/Orphan.tsx': `import { Foo } from '@/components/Foo';`,
    });
    const cov = await computeCoverage(fs, baseConfig, ['src/Orphan.tsx']);
    expect(cov.gaps[0]!.reason).toContain('Discovery detail');
    expect(cov.gaps[0]!.reason).toContain('alias mapping');
    expect(cov.gaps[0]!.reason).toContain('src/Orphan.tsx');
  });
});

// A changed path that ends with a slash names a folder whose changed files usabl could not list,
// such as a submodule whose recorded commit this clone cannot read. It is a gap only when a file
// in that folder could count: a glob that decides planning could match a path under it, or a
// file usabl plans by name sits in it. When none can, nothing in it maps to a screen.
describe('a folder path that no glob can reach', () => {
  const config = (overrides: Partial<UsablConfig> = {}): UsablConfig => ({
    ...baseConfig,
    uiFileGlobs: ['src/**/*.tsx'],
    discovery: { routerFile: 'src/router.tsx', wideBlastGlobs: [] },
    ...overrides,
  });
  const router = { 'src/router.tsx': '' };

  it('stays a gap when a glob with ** at its start could match a file in the folder', async () => {
    const cov = await computeCoverage(fsOf(router), config({ uiFileGlobs: ['**/*.tsx'] }), ['lib', 'lib/']);

    expect(cov.nothingToCheck).toBe(false);
    expect(cov.unresolvedFiles).toEqual(['lib/']);
    expect(cov.gaps.map((gap) => gap.ref)).toEqual(['lib/']);
  });

  it('is nothing to check when every glob starts in another folder', async () => {
    for (const folder of ['lib', 'vendor/lib']) {
      const cov = await computeCoverage(fsOf(router), config(), [folder, `${folder}/`, 'docs/notes.md']);

      expect(cov.nothingToCheck).toBe(true);
      expect(cov.unresolvedFiles).toEqual([]);
      expect(cov.gaps).toEqual([]);
      expect(cov.affected).toEqual([]);
      // The folder is disclosed, so a reader sees that usabl could not list it and why that is fine.
      expect(cov.excludedFiles?.map((file) => file.ref)).toEqual([`${folder}/`]);
      expect(cov.excludedFiles?.[0]?.reason).toMatch(/No uiFileGlobs or discovery.wideBlastGlobs pattern/u);
    }
  });

  it('stays a gap when one choice of a brace set starts in the folder', async () => {
    const cov = await computeCoverage(fsOf(router), config({ uiFileGlobs: ['{src,lib}/**/*.tsx'] }), ['lib', 'lib/']);

    expect(cov.nothingToCheck).toBe(false);
    expect(cov.unresolvedFiles).toEqual(['lib/']);
  });

  it('stays a gap for a removed submodule inside a folder a glob reaches', async () => {
    const cov = await computeCoverage(fsOf(router), config(), ['src/vendor', 'src/vendor/']);

    expect(cov.nothingToCheck).toBe(false);
    expect(cov.unresolvedFiles).toEqual(['src/vendor/']);
    expect(cov.gaps[0]?.reason).toMatch(/submodule/u);
    expect(cov.excludedFiles).toBeUndefined();
  });

  it('stays a gap when a glob names the folder in another case', async () => {
    const cov = await computeCoverage(fsOf(router), config({ uiFileGlobs: ['lib/**/*.tsx'] }), ['Lib', 'Lib/']);

    expect(cov.unresolvedFiles).toEqual(['Lib/']);
  });

  it('stays a gap when a glob reaches inside the folder, or the folder sits inside a glob', async () => {
    for (const [glob, folder] of [
      ['lib/ui/**', 'lib/'],
      ['vendor/**', 'vendor/lib/'],
      ['vendor', 'vendor/'],
      ['/vendor/**', 'vendor/'],
      ['./vendor/**', 'vendor/'],
    ] as const) {
      const cov = await computeCoverage(fsOf(router), config({ uiFileGlobs: [glob] }), [folder]);

      expect(cov.unresolvedFiles, `${glob} with ${folder}`).toEqual([folder]);
    }
  });

  it('stays a gap when a wide blast glob could match a file in the folder', async () => {
    const cov = await computeCoverage(fsOf(router), config({ discovery: { routerFile: 'src/router.tsx', wideBlastGlobs: ['theme/**'] } }), [
      'theme/',
    ]);

    expect(cov.unresolvedFiles).toEqual(['theme/']);
  });

  it('stays a gap when the router file or a surface file sits in the folder', async () => {
    const routed = await computeCoverage(fsOf({}), config({ discovery: { routerFile: 'app/routes.tsx', wideBlastGlobs: [] } }), ['app/']);
    expect(routed.unresolvedFiles).toEqual(['app/']);

    const listed = await computeCoverage(
      fsOf(router),
      config({ surfaces: [{ id: 'vendor', url: 'http://localhost:3000/vendor', files: ['vendor/lib/Page.tsx'] }] }),
      ['vendor/lib/'],
    );
    expect(listed.unresolvedFiles).toEqual(['vendor/lib/']);
  });

  it('reads the router file and surface files as exact paths, with . and .. resolved', async () => {
    const app = { 'vendor/app/package.json': JSON.stringify({ dependencies: { x: '1' } }) };
    const climbs = await computeCoverage(
      fsOf(app),
      config({ uiFileGlobs: ['src/**'], discovery: { routerFile: 'src/../vendor/app/routes.tsx', wideBlastGlobs: [] } }),
      ['vendor/'],
    );
    expect(climbs.unresolvedFiles).toEqual(['vendor/']);

    const braces = { '{a,b}/package.json': JSON.stringify({ dependencies: { x: '1' } }) };
    const routed = await computeCoverage(
      fsOf(braces),
      config({ uiFileGlobs: ['src/**'], discovery: { routerFile: '{a,b}/routes.tsx', wideBlastGlobs: [] } }),
      ['{a,b}/'],
    );
    expect(routed.unresolvedFiles).toEqual(['{a,b}/']);

    const listed = await computeCoverage(
      fsOf({ ...router, ...braces }),
      config({ surfaces: [{ id: 'v', url: 'http://localhost:3000/v', files: ['{a,b}/Page.tsx'] }] }),
      ['{a,b}/'],
    );
    expect(listed.unresolvedFiles).toEqual(['{a,b}/']);
  });

  it('stays a gap when the folder of a glob, with .. resolved, sits in the folder', async () => {
    const app = { ...router, 'vendor/app/package.json': JSON.stringify({ dependencies: { x: '1' } }) };
    const cov = await computeCoverage(fsOf(app), config({ uiFileGlobs: ['src/../vendor/app/src/**'] }), ['vendor/']);

    expect(cov.unresolvedFiles).toEqual(['vendor/']);
  });

  it('plans a folder path quickly when the router file name holds many brace groups', async () => {
    const routerFile = `${'{a,b}'.repeat(18)}/routes.tsx`;
    const start = performance.now();
    const cov = await computeCoverage(fsOf({}), config({ discovery: { routerFile, wideBlastGlobs: [] } }), ['vendor/']);
    const ms = performance.now() - start;

    expect(cov.unresolvedFiles).toEqual([]);
    expect(cov.excludedFiles?.map((file) => file.ref)).toEqual(['vendor/']);
    expect(ms).toBeLessThan(1000);
  });

  it('plans quickly when a glob, a named file, or a folder path holds a long run of slashes', async () => {
    const slashes = '/'.repeat(50_000);
    const cases: [Partial<UsablConfig>, string][] = [
      [{ uiFileGlobs: [`${slashes}x`] }, 'vendor/'],
      [{ uiFileGlobs: [`x${slashes}y/**`] }, 'vendor/'],
      [{ uiFileGlobs: [`${slashes}x${slashes}/**`] }, 'vendor/'],
      [{ discovery: { routerFile: `x${slashes}y.tsx`, wideBlastGlobs: [`x${slashes}y`] } }, 'vendor/'],
      [{ surfaces: [{ id: 'v', url: 'http://localhost:3000/v', files: [`${slashes}x`] }] }, 'vendor/'],
      [{}, `${slashes}x/`],
    ];
    for (const [overrides, folder] of cases) {
      const start = performance.now();
      const cov = await computeCoverage(fsOf(router), config(overrides), [folder]);
      const ms = performance.now() - start;

      expect(cov.unresolvedFiles.length + (cov.excludedFiles?.length ?? 0), folder.slice(-4)).toBe(1);
      expect(ms, JSON.stringify(overrides).slice(0, 40)).toBeLessThan(1000);
    }
  });

  it('reads the workspace patterns once for every folder path, not once for each', async () => {
    // The other planning steps read the root package.json too, a fixed number of times, so the
    // count for 200 folder paths must equal the count for one.
    const readsFor = async (count: number): Promise<number> => {
      let reads = 0;
      const trusted = async (file: string): Promise<string | null> => {
        if (file === 'package.json' || file === 'pnpm-workspace.yaml') reads += 1;
        return file === 'package.json' ? JSON.stringify({ private: true, workspaces: ['packages/*'] }) : null;
      };
      const folders = Array.from({ length: count }, (_, index) => [`tools/t${String(index)}`, `tools/t${String(index)}/`]).flat();
      const cov = await computeCoverage(fsOf(router), config(), folders, undefined, trusted);
      expect(cov.nothingToCheck).toBe(true);
      expect(cov.excludedFiles).toHaveLength(count);
      return reads;
    };

    expect(await readsFor(200)).toBe(await readsFor(1));
  });

  it('stays a gap when a docs manifest is active, since any folder can hold a changed .adoc file', async () => {
    const docs = {
      format: 'asciidoc-modular',
      docsBaseUrl: 'http://127.0.0.1:0',
      builtRoot: 'build/html',
      buildCommand: 'make html',
      pages: [{ pageId: 'guide', url: '/guide/index.html', assemblyFile: 'assemblies/guide.adoc', sources: ['modules/guide.adoc'] }],
      sharedGlobs: ['images/**'],
    };
    const cov = await computeCoverage(fsOf({ ...router, 'usabl.docs.json': JSON.stringify(docs) }), config(), ['vendor/lib/']);

    expect(cov.unresolvedFiles).toEqual(['vendor/lib/']);
  });

  it('stays a gap when a workspace pattern could reach the folder, and is nothing to check when none can', async () => {
    const files = { ...router, 'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }) };

    const inPackages = await computeCoverage(fsOf(files), config(), ['packages/ui/']);
    expect(inPackages.unresolvedFiles).toEqual(['packages/ui/']);

    const inPackage = await computeCoverage(fsOf(files), config(), ['packages/ui/vendor/']);
    expect(inPackage.unresolvedFiles).toEqual(['packages/ui/vendor/']);

    const outside = await computeCoverage(fsOf(files), config(), ['vendor/lib/']);
    expect(outside.unresolvedFiles).toEqual([]);
    expect(outside.nothingToCheck).toBe(true);
  });

  it('stays a gap when the workspace root cannot be read', async () => {
    const cov = await computeCoverage(fsOf({ ...router, 'package.json': '[' }), config(), ['vendor/lib/']);

    expect(cov.unresolvedFiles).toEqual(['vendor/lib/']);
  });

  it('reads the workspace patterns at the trusted ref too', async () => {
    const trusted = async (file: string): Promise<string | null> =>
      file === 'package.json' ? JSON.stringify({ private: true, workspaces: ['vendor/*'] }) : null;
    const cov = await computeCoverage(fsOf(router), config(), ['vendor/lib/'], undefined, trusted);

    expect(cov.unresolvedFiles).toEqual(['vendor/lib/']);
  });
});

// The reason a person reads in the Stop hook block, the terminal summary and the pull request
// comment is cut at 400 characters, so the steps that clear the gap must come first and fit.
describe('the reason for a submodule folder usabl could not read', () => {
  it('leads with what to do, fits uncut, and names each way to clear it', async () => {
    const cov = await computeCoverage(fsOf({ 'src/router.tsx': '' }), baseConfig, ['src/lib', 'src/lib/']);
    const reason = cov.gaps[0]?.reason ?? '';

    expect(reason.length).toBeLessThan(400);
    expect(reason).toContain('git submodule update --init --recursive');
    expect(reason).toContain('git submodule absorbgitdirs');
    expect(reason).toMatch(/In CI, check out submodules/u);
    expect(reason).toMatch(/^Run git submodule update --init --recursive/u);
    expect(reason).toMatch(/could not read a commit/u);
  });
});
