import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDependencyVersion } from '../../src/deps/scanner-versions.js';
import { describe, expect, it } from 'vitest';
import type { CoverageGap, Draft, Requirement, RequirementBundle, Result } from '../../src/contracts/index.js';
import { InputRefusedError } from '../../src/intake/input-refusal.js';
import {
  assertUsablVerdict,
  checkPage,
  loadProjectIntake,
  requirementGapsForPage,
  summarizePageCheck,
} from '../../src/surfaces/playwright-helper.js';

const draft = (over: Partial<Draft>): Draft => ({
  rule: 'color-contrast',
  layer: 'axe',
  severity: 'serious',
  evidenceClass: 'deterministic',
  screenId: 'page',
  elementPath: 'button',
  elementName: null,
  role: null,
  whatUserExperiences: 'text is hard to read',
  why: 'contrast below 4.5:1',
  fix: 'raise contrast',
  evidence: {},
  confidence: 'fail',
  ...over,
});

const gap = (over: Partial<CoverageGap> = {}): CoverageGap => ({
  ref: 'provider:pf-rulepack',
  state: 'not-covered',
  reason: 'provider pf-rulepack failed: boom',
  ...over,
});

const baseResult = (over: Partial<Result>): Result => ({
  schemaVersion: 'usabl.result.v1',
  verdict: 'verified',
  summary: 'verified: 0 gating finding(s)',
  screens: [],
  coverage: {
    changedFiles: [],
    affected: [],
    unresolvedFiles: [],
    gaps: [],
    nothingToCheck: false,
  },
  findings: [],
  receipt: null,
  dirtyGuardedPaths: [],
  exitCode: 0,
  accessibilityVerdict: null,
  accessibilityExitCode: 0,
  paidDownCount: 0,
  floorHeadroom: [],
  floorUnconfirmed: [],
  ...over,
});

const pageScope = '1 screen as loaded, size not recorded, axe-core ' + readDependencyVersion('axe-core') + '.';
const manual = `Check by hand
Tab to every control. Look for visible focus. Try Enter and Space on buttons.
Zoom to 400%. Check text reflow and reach. Test target size and spacing.
usabl checked the screens as they loaded. It did not check what appears only after a click or key press, except what a flow, a voice requirement, or its own keyboard, menu, and dialog checks test. Open the rest and check it.
Check headings, link purpose and alt text. Match names to visible labels.
https://usabl-dev.github.io/usabl/manual-checks.html`;

describe('assertUsablVerdict', () => {
  it('passes when verdict is in the allowed list', () => {
    const outcome = assertUsablVerdict(baseResult({ verdict: 'verified', exitCode: 0 }), ['verified']);

    expect(outcome.passed).toBe(true);
    expect(outcome.verdict).toBe('verified');
    expect(outcome.exitCode).toBe(0);
  });

  it('fails when verdict is not allowed', () => {
    const outcome = assertUsablVerdict(
      baseResult({ verdict: 'regression', summary: 'regression: 1 new deterministic finding(s)', exitCode: 1 }),
      ['verified'],
    );

    expect(outcome.passed).toBe(false);
    expect(outcome.verdict).toBe('regression');
    expect(outcome.exitCode).toBe(1);
  });

  it('allows not_covered when callers opt into that verdict', () => {
    const outcome = assertUsablVerdict(
      baseResult({ verdict: 'not_covered', summary: 'not_covered: unresolved surfaces', exitCode: 3 }),
      ['verified', 'not_covered'],
    );

    expect(outcome.passed).toBe(true);
    expect(outcome.verdict).toBe('not_covered');
  });

  it('returns a scrubbed safeResult for egress', () => {
    const outcome = assertUsablVerdict(
      baseResult({
        verdict: 'regression',
        exitCode: 1,
        findings: [
          {
            rule: 'color-contrast',
            layer: 'axe',
            severity: 'serious',
            evidenceClass: 'deterministic',
            screenId: 'clusters',
            elementPath: 'button',
            elementName: 'Save',
            role: 'button',
            whatUserExperiences: 'token=SECRETPOISON in page text',
            why: 'token=SECRETPOISON in explanation',
            fix: 'raise contrast',
            evidence: {},
            confidence: 'fail',
            elementKey: 'k',
            identityBasis: 'name',
            status: 'new',
          },
        ],
      }),
      ['verified'],
    );

    expect(JSON.stringify(outcome.safeResult)).not.toContain('SECRETPOISON');
  });
});

describe('summarizePageCheck with preview drafts', () => {
  const failure = draft({ rule: 'image-alt', confidence: 'fail' });
  const incomplete = draft({ rule: 'color-contrast', confidence: 'unverified' });

  it('keeps the output byte for byte when every draft is deterministic', () => {
    const result = summarizePageCheck([failure, incomplete], [gap()]);

    expect(JSON.stringify(result)).toBe(
      JSON.stringify({
        verdict: 'regression',
        failures: [failure],
        needsReview: [incomplete],
        gaps: [gap()],
        drafts: [failure, incomplete],
        summary: [
          'regression: 1 blocking, 1 needs review, 1 gap(s)',
          'Check by hand',
          'Check focus, reflow at 400% zoom, content after clicks, names and alt text.',
          'https://usabl-dev.github.io/usabl/manual-checks.html',
        ].join('\n'),
      }),
    );
  });

  it('lists preview drafts as advisory, with their own summary line, and leaves the verdict to deterministic evidence', () => {
    const previewMiss = draft({ rule: 'intake:save-voices/missing-announcement', layer: 'voicing', evidenceClass: 'preview', confidence: 'unverified' });
    const previewFail = draft({ rule: 'deque/some-rule', layer: 'deque', evidenceClass: 'preview', confidence: 'fail' });

    const result = summarizePageCheck([previewMiss, previewFail], []);

    expect(result.verdict).toBe('verified');
    expect(result.failures).toEqual([]);
    expect(result.needsReview).toEqual([]);
    expect(result.advisory).toEqual([previewMiss, previewFail]);
    expect(result.drafts).toEqual([previewMiss, previewFail]);
    expect(result.summary).toBe(
      'No new accessibility barriers found by automated checks.\n' + pageScope + '\nAutomated checks: 0 blocking, 0 needs review, 0 gap(s)\nadvisory: 1 preview finding(s) and 1 preview check(s) usabl could not judge, shown for review and never counted in the verdict\n' + manual,
    );
  });

  it('never counts a preview draft usabl could not judge as a finding in the advisory line', () => {
    const previewGap = draft({ rule: 'voicing/stop-no-role', layer: 'voicing', evidenceClass: 'preview', confidence: 'unverified' });
    const previewFail = draft({ rule: 'voicing/stop-no-role', layer: 'voicing', evidenceClass: 'preview', confidence: 'fail' });

    expect(summarizePageCheck([previewGap, previewGap], []).summary).toBe(
      'No new accessibility barriers found by automated checks.\n' + pageScope + '\nAutomated checks: 0 blocking, 0 needs review, 0 gap(s)\nadvisory: 0 preview finding(s) and 2 preview check(s) usabl could not judge, shown for review and never counted in the verdict\n' + manual,
    );
    expect(summarizePageCheck([previewFail], []).summary).toBe(
      'No new accessibility barriers found by automated checks.\n' + pageScope + '\nAutomated checks: 0 blocking, 0 needs review, 0 gap(s)\nadvisory: 1 preview finding(s), shown for review and never counted in the verdict\n' + manual,
    );
  });

  it('does not let a preview draft hide a deterministic failure', () => {
    const previewMiss = draft({ layer: 'voicing', evidenceClass: 'preview', confidence: 'unverified' });

    const result = summarizePageCheck([previewMiss, failure], []);

    expect(result.verdict).toBe('regression');
    expect(result.failures).toEqual([failure]);
    expect(result.advisory).toEqual([previewMiss]);
  });
});

describe('summarizePageCheck', () => {
  it('includes the screen count, viewport and scanner beside manual checks', () => {
    const { summary } = summarizePageCheck([], [], { width: 920, height: 640 });
    expect(summary).toMatch(/1 screen as loaded, 920 × 640, axe-core \d+\.\d+\.\d+\./);
    expect(summary).toContain('Check by hand');
    expect(summarizePageCheck([], []).summary).toContain('1 screen as loaded, size not recorded, axe-core');
  });

  it('reports verified when there are no drafts and no gaps', () => {
    const result = summarizePageCheck([], []);

    expect(result.verdict).toBe('verified');
    expect(result.failures).toEqual([]);
    expect(result.needsReview).toEqual([]);
    expect(result.gaps).toEqual([]);
    expect(result.drafts).toEqual([]);
  });

  it('reports regression when any draft has fail confidence', () => {
    const failure = draft({ rule: 'image-alt', confidence: 'fail' });

    const result = summarizePageCheck([failure], []);

    expect(result.verdict).toBe('regression');
    expect(result.failures).toEqual([failure]);
    expect(result.needsReview).toEqual([]);
  });

  it('reports not_covered when only unverified drafts are present', () => {
    const incomplete = draft({ rule: 'color-contrast', confidence: 'unverified' });

    const result = summarizePageCheck([incomplete], []);

    expect(result.verdict).toBe('not_covered');
    expect(result.failures).toEqual([]);
    expect(result.needsReview).toEqual([incomplete]);
  });

  it('reports not_covered when a provider gap exists even with clean drafts', () => {
    const result = summarizePageCheck([], [gap()]);

    expect(result.verdict).toBe('not_covered');
    expect(result.gaps).toHaveLength(1);
  });

  it('lets a fail confidence draft outrank unverified drafts and gaps', () => {
    const failure = draft({ rule: 'button-name', confidence: 'fail' });
    const incomplete = draft({ rule: 'color-contrast', confidence: 'unverified' });

    const result = summarizePageCheck([failure, incomplete], [gap()]);

    expect(result.verdict).toBe('regression');
    expect(result.failures).toEqual([failure]);
    expect(result.needsReview).toEqual([incomplete]);
    expect(result.gaps).toHaveLength(1);
  });

  it('summarizes the counts that set the verdict', () => {
    const result = summarizePageCheck(
      [draft({ confidence: 'fail' }), draft({ confidence: 'unverified' })],
      [gap()],
    );

    expect(result.summary).toContain('regression');
    expect(result.summary).toContain('1 blocking');
    expect(result.summary).toContain('1 needs review');
    expect(result.summary).toContain('1 gap');
  });
});

describe('requirementGapsForPage', () => {
  const content = (id: string, surface: string): Requirement => ({
    id,
    kind: 'content',
    surface,
    description: id,
    assertion: { type: 'content', selector: 'h1', expectedText: 'Clusters' },
    approved: true,
  });
  const bundle = (...requirements: Requirement[]): RequirementBundle => ({ version: 1, requirements });
  const known = new Set(['clusters', 'reports']);

  it('reports no gap for a requirement on this page, which its provider checks', () => {
    expect(requirementGapsForPage(bundle(content('heading', 'clusters')), 'clusters', known)).toEqual([]);
  });

  it('reports no gap for a requirement on another known surface when this page is a known surface', () => {
    expect(requirementGapsForPage(bundle(content('heading', 'clusters')), 'reports', known)).toEqual([]);
  });

  it('reports every runtime requirement as a gap when the page is not labeled with a surface', () => {
    const gaps = requirementGapsForPage(
      bundle(content('heading', 'clusters'), content('title', 'reports')),
      'page',
      known,
    );
    expect(gaps.map((gap) => gap.ref)).toEqual(['requirement:heading', 'requirement:title']);
    expect(gaps.every((gap) => gap.state === 'not-covered')).toBe(true);
    expect(gaps[0]?.reason).toContain('screenId');
  });

  it('reports a requirement whose surface matches no configured or discovered surface', () => {
    const gaps = requirementGapsForPage(bundle(content('heading', 'clustrs')), 'clusters', known);
    expect(gaps).toEqual([
      {
        ref: 'requirement:heading',
        state: 'not-covered',
        reason:
          'requirement heading names surface clustrs, which matches no configured or discovered surface, so it was not checked',
      },
    ]);
  });

  it('reports a voice requirement whose surface matches no configured or discovered surface', () => {
    const voice: Requirement = {
      id: 'delete-row-announces',
      kind: 'voice',
      surface: 'clustrs',
      description: 'Deleting a row announces the deletion',
      assertion: {
        type: 'voice',
        steps: [{ do: 'click', selector: '#delete' }],
        obligations: [{ class: 'live-polite', afterStep: 0, requiredTokens: ['deleted'], mustAnnounce: true }],
      },
      approved: true,
    };
    expect(requirementGapsForPage(bundle(voice), 'clusters', known).map((gap) => gap.ref)).toEqual([
      'requirement:delete-row-announces',
    ]);
    expect(requirementGapsForPage(bundle(voice), 'page', known).map((gap) => gap.ref)).toEqual([
      'requirement:delete-row-announces',
    ]);
  });

  it('reports a design check whose surface matches nothing, approved or not', () => {
    const heading: Requirement = {
      id: 'figma-users-heading-1',
      kind: 'heading',
      surface: 'usrs',
      description: 'The heading "Users" is level 1, as in the design.',
      assertion: { type: 'heading', name: 'Users', level: 1 },
      approved: true,
    };
    // An unapproved one is a gap too: nothing checked it, even as a preview.
    const draftOnly: Requirement = { ...heading, id: 'figma-users-heading-2', approved: false };
    expect(requirementGapsForPage(bundle(heading, draftOnly), 'clusters', known).map((gap) => gap.ref)).toEqual([
      'requirement:figma-users-heading-1',
      'requirement:figma-users-heading-2',
    ]);
    expect(requirementGapsForPage(bundle({ ...heading, surface: 'clusters' }), 'clusters', known)).toEqual([]);
  });

  it('treats a page labeled with a requirement surface as known even when config does not list it', () => {
    // The page is the requirement's surface, so the requirement runs here and nothing is a guess.
    expect(requirementGapsForPage(bundle(content('heading', 'settings')), 'settings', known)).toEqual([]);
  });

  it('never reports a doc requirement, which is not a runtime check', () => {
    const doc: Requirement = {
      id: 'manifest',
      kind: 'doc',
      surface: 'nowhere',
      description: 'manifest',
      assertion: { type: 'doc', artifact: 'alt-text-manifest' },
      approved: true,
    };
    expect(requirementGapsForPage(bundle(doc), 'page', known)).toEqual([]);
  });

  it('reports every runtime requirement as a gap for an unlabeled page, even when a surface is named page', () => {
    // An unlabeled call is not any surface. If it read as the surface "page", the requirement
    // for clusters would fall out of scope with no gap, and nothing would have checked it.
    const withPageSurface = new Set(['page', 'clusters']);
    const gaps = requirementGapsForPage(
      bundle(content('heading', 'clusters'), content('page-title', 'page')),
      null,
      withPageSurface,
    );
    expect(gaps.map((gap) => gap.ref)).toEqual(['requirement:heading', 'requirement:page-title']);
    expect(gaps[0]?.reason).toContain('not labeled');
  });
});

describe('loadProjectIntake', () => {
  async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'usabl-intake-'));
    try {
      await run(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('is a gap that names the root when the caller passed a projectRoot that has no usabl.config.json', async () => {
    await withDir(async (dir) => {
      const intake = await loadProjectIntake(dir, true);
      expect(intake.project).toEqual({ root: dir, configFound: false });
      expect(intake.gaps).toHaveLength(1);
      expect(intake.gaps[0]).toMatchObject({ ref: 'usabl.config.json', state: 'not-covered' });
      expect(intake.gaps[0]?.reason).toContain(dir);
    });
  });

  it('stays silent when the default root has no usabl.config.json, and says which root it read', async () => {
    await withDir(async (dir) => {
      const intake = await loadProjectIntake(dir, false);
      expect(intake.gaps).toEqual([]);
      expect(intake.requirements).toEqual({ version: 1, requirements: [] });
      expect(intake.project).toEqual({ root: dir, configFound: false });
    });
  });

  it('names the refused requirements file as the gap ref', async () => {
    await withDir(async (dir) => {
      const config = {
        appBaseUrl: 'http://127.0.0.1:5173',
        uiFileGlobs: ['src/**'],
        discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
        surfaces: [{ id: 'clusters', url: 'http://127.0.0.1:5173/clusters', files: ['src/Clusters.tsx'] }],
        guardedPaths: [],
        requirements: 'design',
      };
      await writeFile(join(dir, 'usabl.config.json'), JSON.stringify(config));
      await mkdir(join(dir, 'design'));
      await writeFile(join(dir, 'design', 'broken.yaml'), 'version: 1\nrequirements: [1, 2\n');
      const intake = await loadProjectIntake(dir, true);
      expect(intake.requirements).toBeNull();
      expect(intake.gaps.map((gap) => gap.ref)).toEqual(['design/broken.yaml']);
      expect(intake.gaps[0]?.state).toBe('not-covered');
    });
  });

  it('does not search parent directories for a config', async () => {
    await withDir(async (dir) => {
      const config = {
        appBaseUrl: 'http://127.0.0.1:5173',
        uiFileGlobs: ['src/**'],
        discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
        surfaces: [{ id: 'clusters', url: 'http://127.0.0.1:5173/clusters', files: ['src/Clusters.tsx'] }],
        guardedPaths: [],
      };
      await writeFile(join(dir, 'usabl.config.json'), JSON.stringify(config));
      const child = await mkdtemp(join(dir, 'child-'));
      const intake = await loadProjectIntake(child, true);
      expect(intake.project).toEqual({ root: child, configFound: false });
      expect(intake.gaps.map((gap) => gap.ref)).toEqual(['usabl.config.json']);

      const parent = await loadProjectIntake(dir, true);
      expect(parent.project).toEqual({ root: dir, configFound: true });
      expect(parent.gaps).toEqual([]);
    });
  });
});

describe('checkPage refuses a screenId outside the id grammar', () => {
  // The id is checked before checkPage reads the project or touches the page, so a page that
  // throws on every call shows nothing ran.
  const untouchedPage = new Proxy(
    {},
    {
      get() {
        throw new Error('checkPage used the page before it checked screenId');
      },
    },
  ) as Parameters<typeof checkPage>[0];

  const refused: Array<[string, unknown]> = [
    ['a zero-width space', 'leakme\u200b'],
    ['a right-to-left override', 'leakme\u202e'],
    ['a space', 'leak me'],
    ['an empty id', ''],
    ['a value that is not a string', 7],
  ];

  for (const [name, screenId] of refused) {
    it(`refuses ${name}, naming the field and never the value`, async () => {
      const err = await checkPage(untouchedPage, { screenId: screenId as string }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(err).toBeInstanceOf(InputRefusedError);
      expect((err as InputRefusedError).field).toBe('screenId');
      expect((err as InputRefusedError).message).toContain('screenId');
      expect((err as InputRefusedError).message).not.toContain('leak');
    });
  }
});
