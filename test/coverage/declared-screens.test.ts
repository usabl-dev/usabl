import { describe, expect, it } from 'vitest';
import type { UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { computeCoverage } from '../../src/coverage/planner.js';
import { runBaseline } from '../../src/baseline/index.js';
import { recordMainScan } from '../../src/history/record-run.js';
import { run } from '../../src/run.js';

const origin = 'http://localhost:3000';
const button = 'src/Action.tsx';
const routes = [
  { screenId: 'home', url: '/', entryFile: 'src/Home.tsx' },
  { screenId: 'help', url: '/help', entryFile: 'src/Help.tsx' },
];
const fs = makeFakeDeps({ files: {
  'usabl.routes.json': JSON.stringify({ routes }),
  'src/Home.tsx': 'export const Home = () => <h1>Home</h1>;',
  'src/Help.tsx': "import Action from './Action';\nexport const Help = () => <Action label='Contact support'/>;",
  [button]: 'export default function Action({label}) {return <button aria-label={label} />}',
} }).fs;
const config: UsablConfig = {
  appBaseUrl: origin,
  uiFileGlobs: ['src/**/*.tsx'],
  discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: ['src/base.css'] },
  surfaces: [
    { id: 'home', url: origin + '/?view=account', overridesDiscoveredRoute: true, files: [button] },
    { id: 'menu-open', url: origin + '/?menu=open', files: ['shared/menu.css', button] },
    { id: 'menu-empty', url: origin + '/?menu=empty', files: [] },
  ],
  guardedPaths: ['usabl.config.json'],
};

describe('screen mappings declared by the app', () => {
  it('combines the file list with a direct import and opens each configured URL', async () => {
    const { affected, gaps } = await computeCoverage(fs, config, [button]);
    expect(affected.map(s => s.screenId).sort()).toEqual(['help', 'home', 'menu-open']);
    expect(affected).toContainEqual({ screenId: 'home', url: origin + '/?view=account', provenance: 'manual' });
    expect(affected).toContainEqual({ screenId: 'menu-open', url: origin + '/?menu=open', provenance: 'manual' });
    expect(affected.find(s => s.screenId === 'help')?.provenance).toBe('route-graph');
    expect(gaps).toEqual([]);
  });

  it('counts a file explicitly listed outside the general UI file patterns', async () => {
    const coverage = await computeCoverage(fs, config, ['shared/menu.css']);
    expect(coverage.nothingToCheck).toBe(false);
    expect(coverage.affected).toContainEqual({ screenId: 'menu-open', url: origin + '/?menu=open', provenance: 'manual' });
    expect(coverage.gaps).toEqual([]);
  });

  it('keeps a gap for an unreadable submodule that contains a route entry outside the UI patterns', async () => {
    const entry = 'vendor/ui/Bookings.tsx';
    const deps = makeFakeDeps({ files: {
      'usabl.routes.json': JSON.stringify({ routes: [{ screenId: 'bookings', url: '/bookings', entryFile: entry }] }),
      [entry]: 'export const Bookings = () => <h1>Bookings</h1>;',
    } });
    const policy = { ...config, surfaces: [] };
    const exact = await computeCoverage(deps.fs, policy, [entry]);
    expect(exact.affected.map(screen => screen.screenId)).toEqual(['bookings']);
    const folder = await computeCoverage(deps.fs, policy, ['vendor/ui', 'vendor/ui/']);
    expect(folder.nothingToCheck).toBe(false);
    expect(folder.gaps.map(gap => gap.ref)).toEqual(['vendor/ui/']);
  });

  it('includes exact route files, surface files and global files in full scans', async () => {
    const entry = 'vendor/[accounts]/Page.tsx';
    const deps = makeFakeDeps({ files: {
      'usabl.routes.json': JSON.stringify({ routes: [{ screenId: 'bookings', url: '/bookings', entryFile: entry }] }),
      [entry]: 'export const Page = () => <h1>Accounts</h1>;',
      'shared/menu.css': 'button { color: black; }',
      'src/base.css': 'html { color: black; }',
    } });
    const policy = { ...config, surfaces: [{ id: 'menu-open', url: origin + '/?menu=open', files: ['shared/menu.css'] }] };
    const result = await run(deps, policy, { fullScan: true });
    expect([...result.coverage.changedFiles].sort()).toEqual([entry, 'shared/menu.css', 'src/base.css'].sort());
  });

  it('checks every registered state on both baseline scans and in main history', async () => {
    const routePolicy = [...routes, { screenId: 'legal', url: '/legal', entryFile: null }];
    const files = {
      'usabl.routes.json': JSON.stringify({ routes: routePolicy }),
      'usabl.config.json': JSON.stringify(config),
      'src/Home.tsx': 'export const Home = () => <h1>Home</h1>;',
      'src/Help.tsx': 'export const Help = () => <h1>Help</h1>;',
    };
    const deps = makeFakeDeps({ files, headContents: files });
    const scans: string[] = [];
    const scan = deps.checkRunner.scan.bind(deps.checkRunner);
    deps.checkRunner.scan = async target => {
      scans.push(target.id);
      return scan(target);
    };
    const expected = ['help', 'home', 'legal', 'menu-empty', 'menu-open'];
    const floor = await runBaseline(deps, config, { writeFile: async () => {} });
    expect(floor.exitCode).toBe(0);
    expect(scans.slice(0, expected.length).sort()).toEqual(expected);
    expect(scans.slice(expected.length).sort()).toEqual(expected);
    const history = await recordMainScan(deps, config);
    expect(history.exitCode).toBe(0);
    expect(history.record?.screens.map(s => s.screenId).sort()).toEqual(expected);
  });

  it('checks a registered docs page with no listed sources on a full scan', async () => {
    const docs = {
      format: 'asciidoc-modular', docsBaseUrl: origin + '/docs', builtRoot: 'build', buildCommand: null,
      pages: [{ pageId: 'guide', url: '/guide.html', assemblyFile: 'guide.adoc', sources: [] }], sharedGlobs: [],
    };
    const files = { 'usabl.docs.json': JSON.stringify(docs) };
    const deps = makeFakeDeps({ files, headContents: files });
    const result = await run(deps, { ...config, surfaces: [] }, { fullScan: true });
    expect(result.coverage.affected.map(screen => screen.screenId)).toEqual(['guide']);
    expect(result.screens.map(screen => screen.screenId)).toEqual(['guide']);
  });

  it('returns a guarded-file refusal when the local route manifest cannot be read for history', async () => {
    const policy = { ...config, guardedPaths: [...config.guardedPaths, 'usabl.routes.json'] };
    const files = { 'usabl.config.json': JSON.stringify(policy), 'usabl.routes.json': JSON.stringify({ routes }) };
    const deps = makeFakeDeps({
      files: { ...files, 'usabl.routes.json': '{' },
      headContents: files,
      refContents: { main: files },
    });
    const record = await recordMainScan(deps, policy, { trustedRef: 'main' });
    expect(record.exitCode).toBe(2);
    expect(record.record).toBeNull();
    expect(record.result?.dirtyGuardedPaths).toContain('usabl.routes.json');
  });

  it('reports the same mapping for a route reached by a declared file and a page edit in either order', async () => {
    const changes = ['shared/menu.css', 'src/Home.tsx'];
    const policy = { ...config, surfaces: [{ ...config.surfaces[0]!, files: [changes[0]!] }] };
    const first = await computeCoverage(fs, policy, changes);
    const second = await computeCoverage(fs, policy, [...changes].reverse());
    expect(first.affected).toEqual(second.affected);
    expect(first.affected[0]?.provenance).toBe('route-graph');
  });

  it('uses the declared URL and includes each configured state for a global file', async () => {
    const coverage = await computeCoverage(fs, config, ['src/base.css']);
    expect(coverage.affected.map(s => s.screenId).sort()).toEqual(['help', 'home', 'menu-empty', 'menu-open']);
    expect(coverage.affected.find(s => s.screenId === 'home')?.url).toBe(origin + '/?view=account');
    expect(coverage.gaps).toEqual([]);
  });

  it.each(['package.json', 'package-lock.json'])('keeps the full dependency scope when one screen lists %s', async file => {
    const files = {
      'usabl.routes.json': JSON.stringify({ routes }),
      'package.json': JSON.stringify({ dependencies: { react: '19.1.0' } }),
      'package-lock.json': '{}',
      'src/Home.tsx': 'export function Home() {}',
      'src/Help.tsx': 'export function Help() {}',
    };
    const deps = makeFakeDeps({ files });
    const policy = { ...config, surfaces: [{ id: 'about', url: origin + '/about', files: [file] }] };
    const coverage = await computeCoverage(deps.fs, policy, [file], null, async path => path === 'package.json'
      ? JSON.stringify({ dependencies: { react: '19.0.0' } }) : null);
    expect(coverage.affected.map(s => s.screenId).sort()).toEqual(['about', 'help', 'home']);
    expect(coverage.affected.every(s => s.provenance === 'wide-blast' && s.reason?.includes(file))).toBe(true);
  });

  it('never lets change order decide which URL an overriding surface uses', async () => {
    const direct = { ...config, surfaces: [
      { id: 'help', url: origin + '/help?view=contact', files: [button], overridesDiscoveredRoute: true },
    ] };
    for (const changes of [[button, 'src/Help.tsx'], ['src/Help.tsx', button]]) {
      const coverage = await computeCoverage(fs, direct, changes);
      expect(coverage.affected.filter(s => s.screenId === 'help').map(s => s.url)).toEqual([origin + '/help?view=contact']);
    }
  });
});
