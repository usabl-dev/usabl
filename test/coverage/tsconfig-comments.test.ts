/**
 * A tsconfig may hold comments and trailing commas, and most real ones hold a comment. usabl read
 * it with JSON.parse, which refuses both, so it read no path aliases from it. A screen that reaches
 * a changed file only through an alias then dropped out of the plan, and when another screen
 * reached the same file by a relative import, the run said nothing about the screen it left out.
 */
import { describe, expect, it } from 'vitest';
import { loadAliasConfig, loadAppAliasConfig, loadBaseUrlDirs } from '../../src/coverage/alias-config.js';
import { computeCoverage } from '../../src/coverage/planner.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { run } from '../../src/run.js';
import type { UsablConfig } from '../../src/contracts/index.js';

const fsOf = (files: Record<string, string>) => makeFakeDeps({ files }).fs;

const config: UsablConfig = {
  appBaseUrl: 'http://localhost:3000',
  uiFileGlobs: ['src/**/*.tsx'],
  discovery: { routerFile: 'src/router.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};

// Home imports the card through the alias. Settings imports it by a relative path.
const app = {
  'usabl.routes.json': JSON.stringify({
    routes: [
      { screenId: 'home', url: '/home', entryFile: 'src/Home.tsx' },
      { screenId: 'settings', url: '/settings', entryFile: 'src/Settings.tsx' },
      { screenId: 'reports', url: '/reports', entryFile: 'src/Reports.tsx' },
    ],
  }),
  'src/router.tsx': '',
  'src/Home.tsx': `import { Card } from '@/components/Card';`,
  'src/Settings.tsx': `import { Card } from './components/Card';`,
  'src/Reports.tsx': `import { Chart } from '@/components/Chart';`,
  'src/components/Card.tsx': `export const Card = 1;`,
  'src/components/Chart.tsx': `export const Chart = 1;`,
};

const COMMENTED_TSCONFIG = `{
  // Created by the app generator.
  "compilerOptions": {
    "baseUrl": ".",
    /* Path aliases. */
    "paths": {
      "@/*": ["src/*"],
    },
  },
}
`;

describe('a tsconfig with comments and trailing commas', () => {
  it('keeps every screen that reaches a changed file through an alias in the plan', async () => {
    const cov = await computeCoverage(fsOf({ ...app, 'tsconfig.json': COMMENTED_TSCONFIG }), config, ['src/components/Card.tsx']);
    expect(cov.gaps).toEqual([]);
    expect(cov.affected.map((screen) => screen.screenId).sort()).toEqual(['home', 'settings']);
  });

  it('maps a changed file that only an alias import reaches to its screen', async () => {
    const cov = await computeCoverage(fsOf({ ...app, 'tsconfig.json': COMMENTED_TSCONFIG }), config, ['src/components/Chart.tsx']);
    expect(cov.unresolvedFiles).toEqual([]);
    expect(cov.affected.map((screen) => screen.screenId)).toEqual(['reports']);
  });

  it('reads the paths of a parent config with comments in an extends chain', async () => {
    const fs = fsOf({
      'tsconfig.base.json': `{ /* shared */ "compilerOptions": { "paths": { "@app/*": ["src/app/*",], }, }, }`,
      'packages/web/tsconfig.json': `{\n  // the app\n  "extends": "../../tsconfig.base.json",\n}`,
    });
    const aliases = await loadAliasConfig(fs, 'packages/web');
    expect(aliases.mappings).toEqual([{ prefix: '@app/', target: 'src/app/' }]);
    expect(aliases.unreadable).toBeUndefined();
  });

  it('reads a baseUrl from a jsconfig with comments', async () => {
    const fs = fsOf({
      'src/router.tsx': '',
      'jsconfig.json': `{\n  // Create React App reads this.\n  "compilerOptions": { "baseUrl": "src", },\n}`,
    });
    expect(await loadBaseUrlDirs(fs, 'src/router.tsx')).toEqual(['src']);
  });

  it('leaves alias keys and targets that hold comment marks alone', async () => {
    const fs = fsOf({
      'tsconfig.json': `{"note": "// not /* a comment */", "compilerOptions": {"paths": {"@app/*": ["src/app/*"], "#/*": ["src/a,}/*"],}}}`,
    });
    const aliases = await loadAliasConfig(fs);
    expect(aliases.mappings).toEqual([
      { prefix: '@app/', target: 'src/app/' },
      { prefix: '#/', target: 'src/a,}/' },
    ]);
  });
});

describe('a tsconfig that is truly broken', () => {
  const BROKEN = `{\n  "compilerOptions": {\n    "paths": { "@/*": ["src/*"] }\n  \n`;

  it('is named as unreadable by the alias loader', async () => {
    const aliases = await loadAppAliasConfig(fsOf({ ...app, 'tsconfig.json': BROKEN }), 'src/router.tsx');
    expect(aliases.mappings).toEqual([]);
    expect(aliases.unreadable).toEqual(['tsconfig.json']);
  });

  it('names a parent config in an extends chain that is broken', async () => {
    const fs = fsOf({
      'tsconfig.base.json': BROKEN,
      'tsconfig.json': `{ "extends": "./tsconfig.base.json" }`,
    });
    expect((await loadAliasConfig(fs)).unreadable).toEqual(['tsconfig.base.json']);
  });

  // The file is a gap, not a note. Every surface prints a note as one that does not block, and a
  // screen this file may leave out of the plan does block.
  it('gives the run a gap that names the file, and no note, so a screen left out is not left out in silence', async () => {
    const cov = await computeCoverage(fsOf({ ...app, 'tsconfig.json': BROKEN }), config, ['src/components/Card.tsx']);
    expect(cov.affected.map((screen) => screen.screenId)).toEqual(['settings']);
    expect(cov.discoveryNotes).toBeUndefined();
    expect(cov.gaps).toHaveLength(1);
    expect(cov.gaps[0]?.ref).toBe('tsconfig.json');
    expect(cov.gaps[0]?.state).toBe('not-covered');
    expect(cov.gaps[0]?.reason).toMatch(/could not read tsconfig\.json/u);
    expect(cov.gaps[0]?.reason).toMatch(/may be left out of the plan/u);
    expect(cov.gaps[0]?.reason).not.toMatch(/does not block/u);
  });

  // A dependency change checks every screen, so the unread aliases leave no screen out, and the
  // file is a note that says so.
  it('stays a note when the run changes no UI file and checks every screen for a dependency change', async () => {
    const files = { ...app, 'tsconfig.json': BROKEN, 'package.json': '{"name":"app","dependencies":{"react":"18.3.1"}}' };
    const cov = await computeCoverage(
      fsOf({ ...files, 'package-lock.json': '{"lockfileVersion":3}' }),
      config,
      ['package-lock.json'],
      undefined,
      async (file) => ({ ...files, 'package-lock.json': '{"lockfileVersion":2}' } as Record<string, string>)[file] ?? null,
    );
    expect(cov.affected.map((screen) => screen.screenId)).toEqual(['home', 'settings', 'reports']);
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes?.map((note) => note.ref)).toEqual(['tsconfig.json']);
    expect(cov.discoveryNotes?.[0]?.reason).toMatch(/no screen was left out/u);
  });

  it('keeps a changed file that only an alias import reaches a gap', async () => {
    const cov = await computeCoverage(fsOf({ ...app, 'tsconfig.json': BROKEN }), config, ['src/components/Chart.tsx']);
    expect(cov.unresolvedFiles).toEqual(['src/components/Chart.tsx']);
    expect(cov.affected).toEqual([]);
  });

  // Home reaches the card only through the alias the broken tsconfig sets, so Home is not in the
  // plan. Settings reaches the card by a relative import, so the card maps to a screen and the plan
  // looks complete. A verified result would claim a change Home renders was checked.
  it('ends a run whose plan may leave out a screen not covered, never verified', async () => {
    const files = { ...app, 'tsconfig.json': BROKEN, 'usabl.config.json': '{}' };
    const deps = makeFakeDeps({ files, headContents: files });
    const result = await run(deps, config, { changedFiles: ['src/components/Card.tsx'] });
    expect(result.coverage.affected.map((screen) => screen.screenId)).toEqual(['settings']);
    expect(result.verdict).toBe('not_covered');
    expect(result.coverage.gaps).toEqual([
      expect.objectContaining({ ref: 'tsconfig.json', state: 'not-covered', reason: expect.stringMatching(/could not read tsconfig\.json/u) }),
    ]);
  });

  it('gives the same gap when the only changed file is one an alias reaches', async () => {
    const cov = await computeCoverage(fsOf({ ...app, 'tsconfig.json': BROKEN }), config, ['src/components/Chart.tsx']);
    expect(cov.gaps.map((gap) => [gap.ref, gap.state])).toEqual([
      ['tsconfig.json', 'not-covered'],
      ['src/components/Chart.tsx', 'unresolved'],
    ]);
  });

  it('adds no gap when no UI file changed', async () => {
    const cov = await computeCoverage(fsOf({ ...app, 'tsconfig.json': BROKEN }), config, ['README.md']);
    expect(cov.nothingToCheck).toBe(true);
    expect(cov.gaps).toEqual([]);
  });

  it('adds no note when every config parses', async () => {
    const cov = await computeCoverage(fsOf({ ...app, 'tsconfig.json': COMMENTED_TSCONFIG }), config, ['src/components/Card.tsx']);
    expect(cov.discoveryNotes).toBeUndefined();
  });
});
