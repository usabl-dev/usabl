/**
 * buildDeps for in-process stops and checks with no browser: the real git reader and file reader,
 * and a fake scan that reads src/App.tsx from disk at scan time, as a dev server builds the page,
 * and reports a missing label on the home screen when the file holds the word Inaccessible.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Deps, Draft, ScreenScan, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';

export const LABEL_DRAFT: Draft = {
  rule: 'label',
  layer: 'axe',
  severity: 'serious',
  evidenceClass: 'deterministic',
  screenId: 'home',
  elementPath: 'input',
  elementName: '',
  role: 'textbox',
  whatUserExperiences: 'The field has no name',
  why: 'no label',
  fix: 'Add a label',
  evidence: { name: { value: '', source: 'ax-tree', fromTree: true } },
  confidence: 'fail',
};

export async function fakeScanBuildDeps(_config: UsablConfig, options: { cwd?: string } = {}): Promise<Deps> {
  const cwd = options.cwd ?? process.cwd();
  const fake = makeFakeDeps();
  return {
    ...fake,
    git: makeGitReader({ cwd }),
    fs: makeFsGlob({ cwd }),
    checkRunner: {
      scan: async (screen) => {
        const base: ScreenScan = await fake.checkRunner.scan(screen);
        const source = await readFile(join(cwd, 'src', 'App.tsx'), 'utf8').catch(() => '');
        return screen.id === 'home' && source.includes('Inaccessible') ? { ...base, drafts: [LABEL_DRAFT] } : base;
      },
    },
  };
}
