/**
 * The overdue debt policy end to end through run(), the gate, the receipt, and the text surfaces.
 *
 * Two properties. With no policy set, or with enforce false, every verdict, every output, and every
 * receipt is what it was before the policy existed, byte for byte. With the policy on, overdue debt
 * blocks a pull request that touches its screen and is a warning on every other one, and the receipt
 * binds the next deadline.
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { run } from '../../src/run.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { verifyReceipt } from '../../src/evidence/receipt.js';
import { canonicalize } from '../../src/primitives/canonical.js';
import { formatSummary } from '../../src/output/summary.js';
import { projectPrComment } from '../../src/surfaces/pr-comment.js';
import { parseResultDocument } from '../../src/intake/result-document.js';
import { serializeRecord, type HistoryRecord } from '../../src/history/record.js';
import type { DebtPolicyConfig, Deps, Draft, EvidenceFloor, HistoryReader, ScreenScan, UsablConfig } from '../../src/contracts/index.js';
import { COMMIT_A, COMMIT_B, dialogAt, entryFor, floorOf, fullScreen, makeFakeHistory, recordOf, scanOf } from './helpers.js';

const NOW = '2026-10-28T00:00:00.000Z';

const config: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['fixtures/app/src/**'],
  discovery: { routerFile: 'fixtures/app/src/App.tsx', wideBlastGlobs: [] },
  surfaces: [
    { id: 'clusters', url: 'http://127.0.0.1:5173/clusters', files: ['fixtures/app/src/ClustersPage.tsx'] },
    { id: 'jobs', url: 'http://127.0.0.1:5173/jobs', files: ['fixtures/app/src/JobsPage.tsx'] },
  ],
  guardedPaths: ['usabl.config.json'],
};

function withPolicy(debtPolicy: DebtPolicyConfig): UsablConfig {
  return { ...config, debtPolicy };
}

const DIALOG = entryFor(dialogAt(1), 1);

function depsFor(opts: { floor: EvidenceFloor; drafts: Draft[]; changed?: string; history?: HistoryReader; now?: string }): Deps {
  const policy = { 'usabl.config.json': '{}', '.usabl-evidence.json': JSON.stringify(opts.floor) };
  const deps = makeFakeDeps({
    files: policy,
    headContents: policy,
    changed: [{ code: 'M', path: opts.changed ?? 'fixtures/app/src/ClustersPage.tsx' }],
    now: opts.now ?? NOW,
    scans: {
      clusters: scanOf('clusters', opts.drafts.filter((draft) => draft.screenId === 'clusters')),
      jobs: scanOf('jobs', []),
    },
  });
  return opts.history === undefined ? deps : { ...deps, history: opts.history };
}

function historyOf(records: HistoryRecord[]) {
  return makeFakeHistory({
    refs: { 'origin/usabl/history': 'h1', HEAD: COMMIT_B },
    main: { [COMMIT_B]: [COMMIT_A] },
    commits: { h1: { '2026-09.jsonl': records.map((record) => `${serializeRecord(record)}\n`).join('') } },
  }).writer;
}

const DUE_PAST = floorOf([{ ...DIALOG, due: '2026-10-01T00:00:00.000Z' }]);
const DUE_FUTURE = floorOf([{ ...DIALOG, due: '2026-12-01T00:00:00.000Z' }]);

describe('with no overdue debt policy', () => {
  // The golden scenarios, run again with the policy block present and off. Each Result must be the
  // committed golden file byte for byte.
  const golden: UsablConfig = {
    appBaseUrl: 'http://127.0.0.1:5173', uiFileGlobs: ['fixtures/app/src/**'],
    discovery: { routerFile: 'fixtures/app/src/App.tsx', wideBlastGlobs: [] },
    surfaces: [{ id: 'clusters', url: 'http://127.0.0.1:5173/clusters', files: ['fixtures/app/src/ClustersPage.tsx'] }],
    guardedPaths: ['usabl.config.json'],
  };
  const fail: Draft = {
    rule: 'color-contrast', layer: 'axe', severity: 'serious', evidenceClass: 'deterministic',
    screenId: 'clusters', elementPath: 'button', elementName: 'Save', role: 'button',
    whatUserExperiences: 'Low contrast', why: 'ratio 2:1', fix: 'Raise to 4.5:1',
    evidence: { name: { value: 'Save', source: 'ax-tree', fromTree: true } }, confidence: 'fail',
  };
  const scan = (drafts: Draft[]): ScreenScan => ({ screenId: 'clusters', url: golden.surfaces[0]!.url, stops: [], drafts, gaps: [], applicability: [], reachedSelectorPresent: null });
  const guardOk = { files: { 'usabl.config.json': '{}' }, headContents: { 'usabl.config.json': '{}' }, writeTree: 'tree-fixed', now: '2026-08-19T00:00:00.000Z' };
  const scenarios: Record<string, () => ReturnType<typeof makeFakeDeps>> = {
    idle: () => makeFakeDeps({ ...guardOk, changed: [{ code: 'M', path: 'README.md' }] }),
    verified: () => makeFakeDeps({ ...guardOk, changed: [{ code: 'M', path: 'fixtures/app/src/ClustersPage.tsx' }], scans: { clusters: scan([]) } }),
    regression: () => makeFakeDeps({ ...guardOk, changed: [{ code: 'M', path: 'fixtures/app/src/ClustersPage.tsx' }], scans: { clusters: scan([fail]) } }),
    not_covered: () => makeFakeDeps({ ...guardOk, changed: [{ code: 'M', path: 'fixtures/app/src/Orphan.tsx' }] }),
    approval_required: () => makeFakeDeps({ files: { 'usabl.config.json': '{"x":1}' }, headContents: { 'usabl.config.json': '{}' }, writeTree: 'tree-fixed', now: guardOk.now, changed: [{ code: 'M', path: 'usabl.config.json' }] }),
  };

  for (const [name, mkDeps] of Object.entries(scenarios)) {
    it(`gives the golden ${name} Result byte for byte with the policy block off`, async () => {
      const expected = (await readFile(new URL(`../../fixtures/golden/${name}.json`, import.meta.url), 'utf8')).trim();
      for (const debtPolicy of [undefined, { enforce: false }, { enforce: false, maxAgeDays: 1 }]) {
        const result = await run(mkDeps(), debtPolicy === undefined ? golden : { ...golden, debtPolicy });
        expect(canonicalize(result)).toBe(expected);
      }
    });
  }

  it('reads due dates and history ages without changing any verdict, output, or receipt', async () => {
    const history = historyOf([recordOf(floorOf([DIALOG]), [fullScreen('clusters', [[DIALOG, 1]])], { time: '2026-01-01T00:00:00.000Z' })]);
    for (const changed of ['fixtures/app/src/ClustersPage.tsx', 'fixtures/app/src/JobsPage.tsx']) {
      const plain = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)], changed, history }), config);
      for (const debtPolicy of [undefined, { enforce: false, maxAgeDays: 1 }]) {
        const cfg = debtPolicy === undefined ? config : withPolicy(debtPolicy);
        const dated = await run(depsFor({ floor: DUE_PAST, drafts: [dialogAt(1)], changed, history }), cfg);
        expect(canonicalize(dated)).toBe(canonicalize(plain));
        expect(formatSummary(dated)).toBe(formatSummary(plain));
        expect(projectPrComment(dated, cfg)).toBe(projectPrComment(plain, config));
        expect('overdueDebt' in dated).toBe(false);
        expect(dated.receipt === null || !('debtDueAt' in dated.receipt)).toBe(true);
      }
    }
  });
});

describe('with the overdue debt policy on', () => {
  const ON = withPolicy({ enforce: true });

  it('blocks a pull request that touches the screen with debt past its due date', async () => {
    const result = await run(depsFor({ floor: DUE_PAST, drafts: [dialogAt(1)] }), ON);

    expect(result.verdict).toBe('regression');
    expect(result.exitCode).toBe(1);
    expect(result.receipt).toBeNull();
    expect(result.overdueDebt?.blocking).toEqual([
      { screenId: 'clusters', rule: DIALOG.rule, barriers: 1, due: '2026-10-01T00:00:00.000Z', source: 'due-date', ageDays: null },
    ]);
    // A Result document with the policy block reads back as it was written.
    expect(parseResultDocument(JSON.parse(JSON.stringify(result))).overdueDebt).toEqual(result.overdueDebt);
  });

  it('warns, and does not block, a pull request that touches another screen', async () => {
    const result = await run(depsFor({ floor: DUE_PAST, drafts: [], changed: 'fixtures/app/src/JobsPage.tsx' }), ON);

    expect(result.verdict).toBe('verified');
    expect(result.overdueDebt?.elsewhere).toHaveLength(1);
    expect(result.summary).toContain('1 overdue accessibility barrier on other screens, not blocking');
    expect(result.receipt?.debtDueAt).toBeNull();
  });

  it('blocks on maxAgeDays, counted from when main first saw the barrier', async () => {
    const seen = recordOf(floorOf([DIALOG]), [fullScreen('clusters', [[DIALOG, 1]])], { time: '2026-09-01T00:00:00.000Z' });
    const history = historyOf([seen]);
    const old = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)], history }), withPolicy({ enforce: true, maxAgeDays: 30 }));
    const young = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)], history }), withPolicy({ enforce: true, maxAgeDays: 90 }));

    expect(old.verdict).toBe('regression');
    expect(old.overdueDebt?.blocking[0]).toMatchObject({ source: 'max-age', ageDays: 57, due: '2026-10-01T00:00:00.000Z' });
    expect(young.verdict).toBe('verified');
    expect(young.receipt?.debtDueAt).toBe('2026-11-30T00:00:00.000Z');
  });

  it('sets no deadline with enforce true and neither maxAgeDays nor a due date', async () => {
    const result = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)] }), ON);

    expect(result.verdict).toBe('verified');
    expect(result.overdueDebt).toEqual({ blocking: [], elsewhere: [], nextDue: null });
  });

  it('binds the next deadline in the receipt, which stops verifying once the clock reaches it', async () => {
    const deps = depsFor({ floor: DUE_FUTURE, drafts: [dialogAt(1)] });
    const result = await run(deps, ON);
    const receipt = result.receipt!;

    expect(result.verdict).toBe('verified');
    expect(receipt.debtDueAt).toBe('2026-12-01T00:00:00.000Z');
    const before = await verifyReceipt(deps, ON, receipt, receipt.sourceTree);
    const after = await verifyReceipt({ ...deps, clock: () => '2026-12-01T00:00:00.000Z' }, ON, receipt, receipt.sourceTree);
    expect(before.valid).toBe(true);
    expect(after.failedFields).toContain('debtDueAt');
  });

  it('does not verify a receipt minted without the policy, so turning it on costs one full run', async () => {
    const deps = depsFor({ floor: DUE_FUTURE, drafts: [dialogAt(1)] });
    const off = await run(deps, config);
    const receipt = off.receipt!;

    expect('debtDueAt' in receipt).toBe(false);
    expect((await verifyReceipt(deps, config, receipt, receipt.sourceTree)).valid).toBe(true);
    expect((await verifyReceipt(deps, ON, receipt, receipt.sourceTree)).failedFields).toEqual(['debtDueAt']);
  });

  it('restores the plain run when turned off again', async () => {
    const plain = await run(depsFor({ floor: DUE_PAST, drafts: [dialogAt(1)] }), config);
    const off = await run(depsFor({ floor: DUE_PAST, drafts: [dialogAt(1)] }), withPolicy({ enforce: false }));

    expect(canonicalize(off)).toBe(canonicalize(plain));
    expect(off.verdict).toBe('verified');
  });

  it('shows the overdue debt in the pull request comment and the terminal summary, without element keys', async () => {
    const blocked = await run(depsFor({ floor: DUE_PAST, drafts: [dialogAt(1)] }), ON);
    const comment = projectPrComment(blocked, ON);
    const summary = formatSummary(blocked);

    expect(comment).toContain('### Overdue accessibility debt');
    expect(comment).toContain(`overdue: \`clusters, ${DIALOG.rule}: 1 accessibility barrier, due 2026-10-01 (the due date on its floor entry)\``);
    expect(comment).toContain('To accept them again, run usabl baseline --due');
    expect(summary).toContain('This change touches a screen with overdue accessibility debt. It is blocked.');
    expect(summary).not.toContain('This change adds an accessibility barrier.');
    expect(summary).toContain('overdue accessibility debt on screens this change touches (blocks this run):');
    expect(summary).toContain(`- screen clusters, rule ${DIALOG.rule}: 1 accessibility barrier, due 2026-10-01`);
    expect(JSON.stringify(blocked.overdueDebt)).not.toContain(DIALOG.elementKey!);

    const elsewhere = await run(depsFor({ floor: DUE_PAST, drafts: [], changed: 'fixtures/app/src/JobsPage.tsx' }), ON);
    const warning = 'Warning: 1 accessibility barrier on screens this change does not touch is overdue. This does not block the change.';
    expect(projectPrComment(elsewhere, ON)).toContain(warning);
    expect(projectPrComment(elsewhere, ON)).not.toContain('### Overdue accessibility debt');
    expect(formatSummary(elsewhere)).toContain(warning);

    const idle = await run(depsFor({ floor: DUE_PAST, drafts: [], changed: 'README.md' }), ON);
    expect(idle.verdict).toBeNull();
    expect(projectPrComment(idle, ON)).toContain(warning);
  });

  it('reads the policy from the trusted configuration when the change edits it', async () => {
    // A change that turns the policy off edits a guarded file, so it needs approval, and the run is
    // judged with the trusted configuration, where the policy is still on.
    const trusted = JSON.stringify({ ...ON });
    const edited = JSON.stringify({ ...config, debtPolicy: { enforce: false } });
    const deps = makeFakeDeps({
      files: { 'usabl.config.json': edited, '.usabl-evidence.json': JSON.stringify(DUE_PAST) },
      headContents: { 'usabl.config.json': trusted, '.usabl-evidence.json': JSON.stringify(DUE_PAST) },
      refContents: { 'origin/main': { 'usabl.config.json': trusted, '.usabl-evidence.json': JSON.stringify(DUE_PAST) } },
      changed: [{ code: 'M', path: 'usabl.config.json' }, { code: 'M', path: 'fixtures/app/src/ClustersPage.tsx' }],
      now: NOW,
      scans: { clusters: scanOf('clusters', [dialogAt(1)]), jobs: scanOf('jobs', []) },
    });
    const result = await run(deps, withPolicy({ enforce: false }), { trustedRef: 'origin/main' });

    expect(result.verdict).toBe('approval_required');
    expect(result.accessibilityVerdict).toBe('regression');
  });
});
