/**
 * The pull request comment on a run whose design requirements did not load. In CI the judge loads
 * them only at the base, so a pull request that changes no guarded file did not break them and
 * has nothing a code owner can approve. On an idle run the gate passes such a pull request, and the
 * comment used to say "Policy changed", "Merge still needs a CODEOWNERS user approval", and
 * "blocked: yes" all the same. It now says what is true: the requirements at the base do not load,
 * what this run checked, and that every pull request that changes a UI file is blocked until the
 * base is repaired.
 *
 * Each Result here comes from run() and the gate, so the comment reads the words the gate writes.
 */
import { describe, expect, it } from 'vitest';
import type { Result, ScreenScan } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { run } from '../../src/run.js';
import { projectPrComment } from '../../src/surfaces/pr-comment.js';
import { testConfig } from '../helpers.js';

const config = testConfig({ requirements: 'requirements/' });
const configJson = JSON.stringify({
  appBaseUrl: config.appBaseUrl,
  uiFileGlobs: config.uiFileGlobs,
  discovery: config.discovery,
  surfaces: config.surfaces,
  requirements: 'requirements/',
  guardedPaths: config.guardedPaths,
});
const brokenYaml = ['version: 1', 'requirements:', '  - id: welcome-heading', '  broken: [1, 2', ''].join('\n');
const goodYaml = [
  'version: 1',
  'requirements:',
  '  - id: welcome-heading',
  '    kind: content',
  '    surface: clusters',
  '    description: welcome heading',
  '    assertion:',
  '      type: content',
  '      selector: h1',
  '      expectedText: Welcome',
  '    approved: true',
  '',
].join('\n');

function emptyScan(): ScreenScan {
  return {
    screenId: 'clusters',
    url: 'http://127.0.0.1:5173/clusters',
    stops: [],
    drafts: [],
    gaps: [],
    applicability: [],
    reachedSelectorPresent: null,
  };
}

const UI_FILE = 'fixtures/app/src/ClustersPage.tsx';
const WAIVERS = '.usabl-waivers.json';

// The base (HEAD) holds `yaml` as the requirements file. `changedGuarded` adds a waiver ledger the
// base does not have, which is a change to a guarded file.
async function resultFor(options: { yaml: string; changed: string[]; changedGuarded?: boolean }): Promise<Result> {
  const committed = { 'usabl.config.json': configJson, 'requirements/home.yaml': options.yaml };
  const working = options.changedGuarded === true ? { ...committed, [WAIVERS]: '{"version":1,"waivers":[]}' } : committed;
  const deps = makeFakeDeps({
    files: working,
    headContents: { ...committed },
    changed: options.changed.map((path) => ({ code: 'M', path })),
    scans: { clusters: emptyScan() },
  });
  return run(deps, config);
}

const BASE_LINE = 'The design requirements at the base do not load';
const EVERY_UI_CHANGE = 'Every pull request that changes a UI file is blocked until the requirements at the base are repaired';

describe('the comment on an idle run whose base requirements do not load', () => {
  it('does not say policy changed, an approval is needed, or the merge is blocked by this change', async () => {
    const result = await resultFor({ yaml: brokenYaml, changed: ['README.md'] });
    // The run the investigation found: idle, approval_required, and no guarded file changed.
    expect(result.verdict).toBe('approval_required');
    expect(result.coverage.nothingToCheck).toBe(true);

    const markdown = projectPrComment(result);

    expect(markdown).not.toContain('Policy changed');
    expect(markdown).not.toContain('CODEOWNERS user approval');
    expect(markdown).not.toContain('- blocked: yes');
  });

  it('says the base requirements do not load, nothing was checked, and every UI change is blocked', async () => {
    const markdown = projectPrComment(await resultFor({ yaml: brokenYaml, changed: ['README.md'] }));

    expect(markdown.split('\n')[1]).toBe('## usabl report: APPROVAL REQUIRED, the requirements at the base do not load');
    expect(markdown).toContain(BASE_LINE);
    expect(markdown).toContain('No UI file changed, so nothing was checked on this run');
    expect(markdown).toContain('This pull request changed no guarded file');
    expect(markdown).toContain(EVERY_UI_CHANGE);
    expect(markdown).toContain(
      '- blocked: not by this change. The requirements at the base block every pull request that changes a UI file',
    );
    // The file and the loader's reason are still in the coverage gaps.
    expect(markdown).toContain('requirements/home.yaml');
  });

  it('keeps the approval line when a guarded file changed too, and adds the requirements line', async () => {
    const markdown = projectPrComment(await resultFor({ yaml: brokenYaml, changed: ['README.md', WAIVERS], changedGuarded: true }));

    expect(markdown).toContain('Policy changed. Accessibility on this run: **IDLE**.');
    expect(markdown).toContain('CODEOWNERS user approval');
    expect(markdown).toContain(BASE_LINE);
    expect(markdown).toContain(EVERY_UI_CHANGE);
    expect(markdown).toContain('- blocked: yes');
  });
});

describe('the comment on a run that changes a UI file while the base requirements do not load', () => {
  it('says the run checked no screen and is blocked with every other UI change, not that policy changed', async () => {
    const result = await resultFor({ yaml: brokenYaml, changed: [UI_FILE] });
    expect(result.accessibilityVerdict).toBe('not_covered');

    const markdown = projectPrComment(result);

    expect(markdown).not.toContain('Policy changed');
    expect(markdown).not.toContain('CODEOWNERS user approval');
    expect(markdown).toContain(BASE_LINE);
    expect(markdown).toContain('so no screen was checked on this run');
    expect(markdown).toContain('Accessibility on this run: **NOT COVERED**');
    expect(markdown).toContain(
      'Every pull request that changes a UI file, this one included, is blocked until the requirements at the base are repaired',
    );
    expect(markdown).toContain('- blocked: yes');
  });
});

describe('the comment when the requirements load', () => {
  it('keeps the approval line for a guarded change and says nothing about the requirements', async () => {
    const markdown = projectPrComment(await resultFor({ yaml: goodYaml, changed: ['README.md', WAIVERS], changedGuarded: true }));

    expect(markdown.split('\n')[1]).toBe('## usabl report: APPROVAL REQUIRED');
    expect(markdown).toContain('Policy changed. Accessibility on this run: **IDLE**.');
    expect(markdown).not.toContain(BASE_LINE);
  });
});
