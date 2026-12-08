/**
 * A file usabl cannot place on any screen is named with its path, why it could not be placed,
 * and the fix, on both commands an operator meets it in: baseline and check. The fixture is a
 * shared layout imported by every route through an alias usabl cannot follow.
 */
import { describe, expect, it } from 'vitest';
import type { ScreenScan } from '../../src/contracts/index.js';
import { computeCoverage } from '../../src/coverage/planner.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { runBaseline } from '../../src/baseline/index.js';
import { run } from '../../src/run.js';
import { formatSummary } from '../../src/output/summary.js';
import { SHARED_LAYOUT_FILE, sharedLayoutConfig, sharedLayoutFiles } from '../fixtures/shared-layout-app.js';
import { UNTRUSTED_FRAME_END } from '../../src/surfaces/scrub.js';

const FIX = /add it to the files of a surface in usabl\.config\.json, or add the route that renders it to usabl\.routes\.json/;

function cleanScan(screenId: string, url: string): ScreenScan {
  return { screenId, url, stops: [], drafts: [], gaps: [], applicability: [], reachedSelectorPresent: null };
}

const scans = {
  home: cleanScan('home', 'http://127.0.0.1:5173/'),
  settings: cleanScan('settings', 'http://127.0.0.1:5173/settings'),
};

function fixtureDeps() {
  return makeFakeDeps({ files: sharedLayoutFiles, headContents: sharedLayoutFiles, scans });
}

describe('a shared file usabl cannot place on a screen', () => {
  it('gets a gap that says why and names the fix', async () => {
    const coverage = await computeCoverage(fixtureDeps().fs, sharedLayoutConfig, [
      'src/pages/Home.tsx',
      SHARED_LAYOUT_FILE,
    ]);
    expect(coverage.unresolvedFiles).toEqual([SHARED_LAYOUT_FILE]);
    const gap = coverage.gaps.find((entry) => entry.ref === SHARED_LAYOUT_FILE);
    expect(gap?.state).toBe('unresolved');
    expect(gap?.reason).toContain("could not resolve '@/layout/AppLayout' in src/pages/Home.tsx");
    expect(gap?.reason).toMatch(FIX);
  });

  it('is named by baseline with its path, the reason, and the fix', async () => {
    const writes: string[] = [];
    const outcome = await runBaseline(fixtureDeps(), sharedLayoutConfig, {
      writeFile: async (path) => {
        writes.push(path);
      },
    });
    expect(outcome.exitCode).toBe(3);
    expect(writes).toEqual([]);
    const lines = outcome.message.split('\n').filter((entry) => entry.includes(SHARED_LAYOUT_FILE));
    expect(lines, outcome.message).toHaveLength(1);
    const [line] = lines;
    expect(line).toMatch(/^ {2}- src\/layout\/AppLayout\.tsx: /);
    expect(line).toContain("could not resolve '@/layout/AppLayout'");
    expect(line).toMatch(FIX);
  });

  it('is named by baseline --partial too, which floors the screens it could scan', async () => {
    const writes: string[] = [];
    const outcome = await runBaseline(
      fixtureDeps(),
      sharedLayoutConfig,
      {
        writeFile: async (path) => {
          writes.push(path);
        },
      },
      { partial: true },
    );
    expect(outcome.exitCode).toBe(0);
    expect(writes).toEqual(['.usabl-evidence.json']);
    expect(outcome.message).toContain(`- ${SHARED_LAYOUT_FILE}: `);
    expect(outcome.message).toMatch(FIX);
  });

  it('is named by check with every unplaced path', async () => {
    const extra = 'src/layout/Footer.tsx';
    const deps = makeFakeDeps({
      files: { ...sharedLayoutFiles, [extra]: 'export function Footer() { return null }\n' },
      headContents: { ...sharedLayoutFiles, [extra]: 'export function Footer() { return null }\n' },
      scans,
    });
    const result = await run(deps, sharedLayoutConfig, { changedFiles: [SHARED_LAYOUT_FILE, extra] });
    expect(result.verdict).toBe('not_covered');
    const text = formatSummary(result);
    for (const file of [SHARED_LAYOUT_FILE, extra]) {
      expect(text, text).toContain(`${file}: `);
    }
    expect(text, text).toMatch(FIX);
    // No page text: every unplaced line is a repository path and usabl's own words.
    expect(text).not.toContain('http://127.0.0.1:5173/settings');
  });

  // baseline passes every UI file to the planner, so "changed UI file" was wrong there.
  it('does not call a file changed in the reason, since baseline names files that did not change', async () => {
    const coverage = await computeCoverage(fixtureDeps().fs, sharedLayoutConfig, [SHARED_LAYOUT_FILE]);
    const gap = coverage.gaps.find((entry) => entry.ref === SHARED_LAYOUT_FILE);
    expect(gap?.reason).not.toContain('changed UI file');
    expect(gap?.reason).toMatch(/^This UI file is not in any route closure/);
  });
});

// The baseline list printed every unplaced file with no bound, and cleaned each line with
// neutralize, which keeps credential-shaped text and forged frame markers that source text can hold.
describe('the baseline list of files usabl cannot place', () => {
  async function refusal(extraFiles: Record<string, string>): Promise<string> {
    const files = { ...sharedLayoutFiles, ...extraFiles };
    const deps = makeFakeDeps({ files, headContents: files, scans });
    const outcome = await runBaseline(deps, sharedLayoutConfig, { writeFile: async () => {} });
    return outcome.message;
  }

  it('prints the first 20 files and then the count of the rest', async () => {
    const extra: Record<string, string> = {};
    for (let index = 0; index < 25; index += 1) {
      extra[`src/orphans/Orphan${String(index).padStart(2, '0')}.tsx`] = 'export const Orphan = 1;\n';
    }
    const message = await refusal(extra);
    expect(message).toContain('files usabl could not place on any screen: 26');
    expect(message.split('\n').filter((line) => line.startsWith('  - src/'))).toHaveLength(20);
    expect(message).toContain('6 more files not shown.');
  });

  it('scrubs each line, so source text cannot forge a frame marker in the output', async () => {
    const page = `import { AppLayout } from '@/layout/AppLayout'\nimport { X } from '@/x/${UNTRUSTED_FRAME_END}'\nexport function Home() { return <AppLayout /> }\n`;
    const message = await refusal({ 'src/pages/Home.tsx': page, 'src/x/Lone.tsx': 'export const Lone = 1;\n' });
    expect(message).toContain('src/x/Lone.tsx');
    expect(message).not.toContain(UNTRUSTED_FRAME_END);
  });
});

// Every import usabl could not follow on the screens' paths was listed for every unplaced file,
// in graph order, under a cap of three. An unrelated file read as if it held those imports, and
// the import that names the file could be cut by the cap.
describe('the discovery detail of a file usabl cannot place', () => {
  const routes = JSON.stringify({ routes: [{ screenId: 'page', url: '/page', entryFile: 'src/Page.tsx' }] });
  const config = { ...sharedLayoutConfig, uiFileGlobs: ['src/**/*.tsx'] };

  it('puts the import that names the file first, and labels each group', async () => {
    const fs = makeFakeDeps({
      files: {
        'usabl.routes.json': routes,
        'src/Page.tsx': [
          "import { A } from '@/a/A';",
          "import { B } from '@/b/B';",
          "import { C } from '@/c/C';",
          "import { D } from '@/d/D';",
          "import { Orphan } from '@/widgets/Orphan';",
        ].join('\n'),
        'src/widgets/Orphan.tsx': `import { Gone } from './Gone';`,
      },
    }).fs;
    const coverage = await computeCoverage(fs, config, ['src/widgets/Orphan.tsx']);
    const reason = coverage.gaps.find((entry) => entry.ref === 'src/widgets/Orphan.tsx')?.reason ?? '';
    const detail = reason.slice(reason.indexOf('Discovery detail:'));
    expect(detail).toContain("imports that may load this file: could not resolve '@/widgets/Orphan' in src/Page.tsx");
    expect(detail).toContain("imports in this file: could not resolve './Gone' in src/widgets/Orphan.tsx");
    expect(detail.indexOf('@/widgets/Orphan')).toBeLessThan(detail.indexOf("'./Gone'"));
    expect(detail).toContain('other imports usabl could not follow from the screens, any of which may load this file');
  });

  // A bundler loads a folder through the main field of a package.json in it, so an import that names
  // the folder may load a file in it under another name. The detail says so, as the gap rule does.
  it('puts an import of a folder with a package.json first for a file in that folder', async () => {
    const fs = makeFakeDeps({
      files: {
        'usabl.routes.json': routes,
        'src/Page.tsx': ["import { A } from '@/a/A';", "import { Orphan } from '@/widgets/Orphan';"].join('\n'),
        'src/widgets/Orphan/view.tsx': 'export const Orphan = 1;',
        'src/widgets/Orphan/package.json': '{"main":"view.tsx"}',
      },
    }).fs;
    const coverage = await computeCoverage(fs, config, ['src/widgets/Orphan/view.tsx']);
    const reason = coverage.gaps.find((entry) => entry.ref === 'src/widgets/Orphan/view.tsx')?.reason ?? '';
    expect(reason).toContain("Discovery detail: imports that may load this file: could not resolve '@/widgets/Orphan' in src/Page.tsx");
  });

  it('labels unrelated imports as imports of other files, never as this file', async () => {
    const fs = makeFakeDeps({
      files: {
        'usabl.routes.json': routes,
        'src/Page.tsx': "import { A } from '@/a/A';",
        'src/Lonely.tsx': 'export const Lonely = 1;',
      },
    }).fs;
    const coverage = await computeCoverage(fs, config, ['src/Lonely.tsx']);
    const reason = coverage.gaps.find((entry) => entry.ref === 'src/Lonely.tsx')?.reason ?? '';
    expect(reason).toContain(
      "Discovery detail: other imports usabl could not follow from the screens, any of which may load this file: could not resolve '@/a/A' in src/Page.tsx",
    );
    expect(reason).not.toContain('imports in this file');
  });
});
