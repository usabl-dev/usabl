/**
 * When the app is at the repository root, the workspace source scan lists the source files of the
 * root package with a glob that starts at the root. That glob walked all of node_modules, where an
 * install holds thousands of source files, and only dropped them after it listed them. The scan
 * now lists the root's own folders and never walks node_modules. A workspace package that the
 * install links into node_modules is still found through its own folder.
 */
import { describe, expect, it } from 'vitest';
import type { FsGlob, PathKind, UsablConfig } from '../../src/contracts/index.js';
import { computeCoverage } from '../../src/coverage/planner.js';
import { packageSourceFiles } from '../../src/coverage/workspace-packages.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';

const config: UsablConfig = {
  appBaseUrl: 'http://localhost:5173',
  uiFileGlobs: ['src/**/*.tsx'],
  discovery: { routerFile: 'src/router.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};

// A root app with workspaces. It declares @mono/ui and not @mono/web, so a change to both makes the
// planner scan the root package's sources for an import of @mono/web. The install holds a package
// with many source files, and a copy of @mono/ui where npm links it.
function tree(): Record<string, string> {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'app', private: true, workspaces: ['packages/*'], dependencies: { '@mono/ui': 'workspace:*' } }),
    'src/router.tsx': '',
    'src/App.tsx': "import { Button } from '@mono/ui';\nexport function App() { return Button; }",
    'vite.config.ts': 'export default {};',
    'packages/ui/package.json': JSON.stringify({ name: '@mono/ui' }),
    'packages/ui/src/Button.tsx': 'export function Button() { return null; }',
    'packages/web/package.json': JSON.stringify({ name: '@mono/web' }),
    'packages/web/src/Home.tsx': 'export function Home() { return null; }',
    'node_modules/@mono/ui/package.json': JSON.stringify({ name: '@mono/ui' }),
    'node_modules/@mono/ui/src/Button.tsx': 'export function Button() { return null; }',
    '.cache/build.js': 'export {};',
  };
  for (let index = 0; index < 300; index += 1) files[`node_modules/big-lib/src/part${index}.js`] = 'module.exports = 1;';
  return files;
}

// The fake file system, with the folder listing the real one has, and a record of every path a
// glob listed or a read asked for.
function recordingFs(files: Record<string, string>): { fs: FsGlob; seen: Set<string> } {
  const base = makeFakeDeps({ files }).fs;
  const seen = new Set<string>();
  const note = (paths: string[]): string[] => {
    for (const found of paths) seen.add(found);
    return paths;
  };
  const fs: FsGlob = {
    ...base,
    readFile: async (path) => {
      seen.add(path);
      return base.readFile(path);
    },
    glob: async (patterns) => note(await base.glob(patterns)),
    globUnder: async (folder, patterns) => note(await base.globUnder!(folder, patterns)),
    folderKinds: async (folder) => {
      const prefix = folder === '' ? '' : `${folder}/`;
      const kinds = new Map<string, PathKind>();
      for (const file of Object.keys(files)) {
        if (!file.startsWith(prefix)) continue;
        const [name, ...rest] = file.slice(prefix.length).split('/');
        kinds.set(name!, rest.length === 0 ? 'file' : 'folder');
      }
      return kinds.size === 0 ? null : [...kinds.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    },
  };
  return { fs, seen };
}

describe('the workspace source scan of a root app', () => {
  it('never lists a file in node_modules', async () => {
    const { fs, seen } = recordingFs(tree());
    await computeCoverage(fs, config, ['packages/ui/src/Button.tsx', 'packages/web/src/Home.tsx']);
    expect([...seen].filter((path) => path.split('/').includes('node_modules'))).toEqual([]);
  });

  it('still finds the workspace package the app depends on, through its own folder', async () => {
    const { fs } = recordingFs(tree());
    const coverage = await computeCoverage(fs, config, ['packages/ui/src/Button.tsx', 'packages/web/src/Home.tsx']);
    expect(coverage.gaps.map((gap) => gap.ref)).toEqual(['packages/ui/src/Button.tsx']);
    expect(coverage.gaps[0]?.reason).toContain('the app at the repository root');
  });

  it('lists the source files of the root package the way the real glob does, without node_modules', async () => {
    const { fs } = recordingFs(tree());
    expect(await packageSourceFiles(fs, '')).toEqual([
      'packages/ui/src/Button.tsx',
      'packages/web/src/Home.tsx',
      'src/App.tsx',
      'src/router.tsx',
      'vite.config.ts',
    ]);
  });

  it('lists the same files the old way when the reader cannot list a folder', async () => {
    const files = tree();
    const fs = makeFakeDeps({ files }).fs;
    expect(fs.folderKinds).toBeUndefined();
    expect(await packageSourceFiles(fs, '')).toEqual([
      '.cache/build.js',
      'packages/ui/src/Button.tsx',
      'packages/web/src/Home.tsx',
      'src/App.tsx',
      'src/router.tsx',
      'vite.config.ts',
    ]);
  });
});
