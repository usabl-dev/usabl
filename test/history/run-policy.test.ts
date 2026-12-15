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
import { evaluateStopDecision } from '../../src/surfaces/stop-hook.js';
import { projectOverlay } from '../../src/surfaces/overlay-host.js';
import { parseResultDocument } from '../../src/intake/result-document.js';
import { serializeRecord, type HistoryRecord } from '../../src/history/record.js';
import type { CoverageGap, DebtPolicyConfig, Deps, Draft, EvidenceFloor, HistoryReader, Result, ScreenScan, UsablConfig } from '../../src/contracts/index.js';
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

function depsFor(opts: {
  floor: EvidenceFloor;
  drafts: Draft[];
  changed?: string;
  history?: HistoryReader;
  now?: string;
  waivers?: unknown;
  reached?: boolean | null;
}): Deps {
  const policy: Record<string, string> = { 'usabl.config.json': '{}', '.usabl-evidence.json': JSON.stringify(opts.floor) };
  if (opts.waivers !== undefined) policy['.usabl-waivers.json'] = JSON.stringify(opts.waivers);
  const deps = makeFakeDeps({
    files: policy,
    headContents: policy,
    changed: [{ code: 'M', path: opts.changed ?? 'fixtures/app/src/ClustersPage.tsx' }],
    now: opts.now ?? NOW,
    scans: {
      clusters: scanOf(
        'clusters',
        opts.drafts.filter((draft) => draft.screenId === 'clusters'),
        opts.reached === undefined ? {} : { reachedSelectorPresent: opts.reached },
      ),
      jobs: scanOf('jobs', []),
    },
  });
  return opts.history === undefined ? deps : { ...deps, history: opts.history };
}

function historyOf(records: HistoryRecord[], over: { shallow?: boolean; refs?: Record<string, string> } = {}): HistoryReader {
  const writer = makeFakeHistory({
    refs: over.refs ?? { 'origin/usabl/history': 'h1', HEAD: COMMIT_B },
    main: { [COMMIT_B]: [COMMIT_A] },
    commits: { h1: { '2026-09.jsonl': records.map((record) => `${serializeRecord(record)}\n`).join('') } },
  }).writer;
  return over.shallow === undefined ? writer : { ...writer, isShallow: async () => over.shallow === true };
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
    const result = await run(depsFor({ floor: DUE_PAST, drafts: [dialogAt(1)], changed: 'fixtures/app/src/JobsPage.tsx' }), ON);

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

  it('hides private screen and rule labels in every overdue notice', async () => {
    const blocked = await run(depsFor({ floor: DUE_PAST, drafts: [dialogAt(1)] }), ON);
    const overdue = blocked.overdueDebt!;
    const entry = { ...overdue.blocking[0]!, screenId: '/orders?code=abc', rule: 'policy/token/example' };
    const result = { ...blocked, overdueDebt: { ...overdue, blocking: [entry] } };
    const notices = [
      projectPrComment(result, ON),
      formatSummary(result),
      evaluateStopDecision(result, { stopHookActive: false }).message,
      projectOverlay(result).overdueDebt?.lines.join('\n') ?? '',
    ];
    for (const notice of notices) {
      expect(notice).toContain('a rule id that is not shown');
      expect(notice).not.toContain(entry.screenId);
      expect(notice).not.toContain(entry.rule);
    }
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

    const elsewhere = await run(depsFor({ floor: DUE_PAST, drafts: [dialogAt(1)], changed: 'fixtures/app/src/JobsPage.tsx' }), ON);
    const warning = 'Warning: 1 accessibility barrier outside the known affected screens is overdue. This does not block the change.';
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

describe('a live waiver over overdue debt the run did not see', () => {
  const ON = withPolicy({ enforce: true });
  const WAIVER_END = '2026-11-15T00:00:00.000Z';
  const WAIVERS = {
    version: 1,
    waivers: [{
      rule: DIALOG.rule, surface: 'clusters', scope: '*', reason: 'vendor fix due', owner: 'team', approvedBy: 'lead',
      created: '2026-10-01T00:00:00.000Z', expires: WAIVER_END,
    }],
  };
  const LATER = '2026-11-20T00:00:00.000Z';

  it('binds the waiver end in the receipt, so the receipt stops verifying when a fresh run would block', async () => {
    // Due 2026-10-01, so overdue now. The accessibility barrier is absent with nothing to show its
    // part of the page rendered, so it is not claimed fixed, and only the waiver keeps it from blocking.
    const deps = depsFor({ floor: DUE_PAST, drafts: [], waivers: WAIVERS, reached: null });
    const result = await run(deps, ON);
    const receipt = result.receipt!;

    expect(result.verdict).toBe('verified');
    expect(receipt.debtDueAt).toBe(WAIVER_END);
    expect((await verifyReceipt(deps, ON, receipt, receipt.sourceTree)).valid).toBe(true);
    const after = await verifyReceipt({ ...deps, clock: () => LATER }, ON, receipt, receipt.sourceTree);
    expect(after.failedFields).toContain('debtDueAt');
    const fresh = await run(depsFor({ floor: DUE_PAST, drafts: [], waivers: WAIVERS, reached: null, now: LATER }), ON);
    expect(fresh.verdict).toBe('regression');
  });

  it('binds the waiver end for debt of unknown age as well', async () => {
    const maxAge = withPolicy({ enforce: true, maxAgeDays: 30 });
    const deps = depsFor({ floor: floorOf([DIALOG]), drafts: [], waivers: WAIVERS, reached: null });
    const result = await run(deps, maxAge);

    expect(result.verdict).toBe('verified');
    expect(result.receipt?.debtDueAt).toBe(WAIVER_END);
    const fresh = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [], waivers: WAIVERS, reached: null, now: LATER }), maxAge);
    expect(fresh.verdict).toBe('not_covered');
  });
});

describe('with maxAgeDays and accepted debt whose age usabl cannot tell', () => {
  const MAX_AGE = withPolicy({ enforce: true, maxAgeDays: 30 });
  const SEEN = recordOf(floorOf([DIALOG]), [fullScreen('clusters', [[DIALOG, 1]])], { time: '2026-09-01T00:00:00.000Z' });
  const LEAD =
    'The overdue debt policy is on with debtPolicy.maxAgeDays, but usabl could not tell how old the accepted debt is ' +
    'for 1 accessibility barrier on a screen this change touches, so this run cannot tell whether that debt is overdue. ';
  const TAIL = ' Or fix those accessibility barriers in this change, or waive the rule on that screen with an expiry in a reviewed commit.';

  function ageGap(result: Result): CoverageGap | undefined {
    return result.coverage.gaps.find((gap) => gap.reason.startsWith('The overdue debt policy is on'));
  }

  it('is a coverage gap in a shallow clone, where a full clone blocks', async () => {
    const full = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)], history: historyOf([SEEN]) }), MAX_AGE);
    const shallow = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)], history: historyOf([SEEN], { shallow: true }) }), MAX_AGE);

    expect(full.verdict).toBe('regression');
    expect(shallow.verdict).toBe('not_covered');
    expect(shallow.exitCode).toBe(3);
    expect(shallow.receipt).toBeNull();
    expect(ageGap(shallow)).toEqual({
      ref: '.usabl-evidence.json',
      state: 'not-covered',
      reason:
        `${LEAD}This clone is shallow, so usabl cannot tell which debt history records apply. Fetch the full history ` +
        `with git fetch --unshallow, or check out with fetch-depth: 0, then run usabl again.${TAIL}`,
    });
  });

  it('names the reader, not a shallow clone, when the reader cannot say whether the clone is shallow', async () => {
    const { isShallow: _isShallow, ...unknown } = historyOf([SEEN]);
    const result = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)], history: unknown }), MAX_AGE);

    expect(result.verdict).toBe('not_covered');
    expect(result.receipt).toBeNull();
    expect(ageGap(result)?.reason).toBe(
      `${LEAD}usabl could not tell whether this clone is shallow, because the debt history reader it was given does ` +
        'not answer isShallow. Without that, usabl cannot tell which debt history records apply, so it cannot tell how ' +
        "old the accepted debt is. Give run() a history reader that answers isShallow, such as the one usabl's command " +
        `line uses.${TAIL}`,
    );
    expect(result.coverage.gaps.map((gap) => gap.reason).join('\n')).not.toContain('This clone is shallow');
  });

  it('is a coverage gap with no history branch, and says how to start one', async () => {
    const none = historyOf([], { refs: { HEAD: COMMIT_B } });
    const result = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)], history: none }), MAX_AGE);

    expect(result.verdict).toBe('not_covered');
    expect(result.receipt).toBeNull();
    expect(ageGap(result)?.reason).toBe(
      `${LEAD}There is no usabl/history branch, and the age comes from the debt history, which records when main first ` +
        'saw each accessibility barrier. Run usabl install --ci and merge the usabl-history workflow it writes, or fetch ' +
        `the branch with git fetch origin usabl/history if it exists on the remote.${TAIL}`,
    );
    expect(result.summary).toContain('1 gap(s)');
  });

  it.each([
    ['no history reader', () => depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)] }), 'This run was not given a debt history reader'],
    [
      'a floor from before row keys',
      () => depsFor({ floor: floorOf([DIALOG], 2), drafts: [dialogAt(1)], history: historyOf([SEEN]) }),
      'The evidence floor predates row keys',
    ],
    [
      'a base usabl cannot resolve',
      () => depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)], history: historyOf([SEEN], { refs: { 'origin/usabl/history': 'h1' } }) }),
      'usabl could not resolve the base commit',
    ],
    [
      'a history in which main never fully scanned the screen',
      () =>
        depsFor({
          floor: floorOf([DIALOG]),
          drafts: [dialogAt(1)],
          history: historyOf([recordOf(floorOf([DIALOG]), [fullScreen('jobs', [])], { time: '2026-01-01T00:00:00.000Z' })]),
        }),
      'No full scan of main in the debt history has seen that accessibility debt on its screen',
    ],
  ])('is a coverage gap with %s, naming that cause', async (_name, deps, cause) => {
    const result = await run(deps(), MAX_AGE);

    expect(result.verdict).toBe('not_covered');
    expect(ageGap(result)?.reason).toContain(`${LEAD}${cause}`);
  });

  it('still blocks on a due date that has passed, whatever the age', async () => {
    const result = await run(depsFor({ floor: DUE_PAST, drafts: [dialogAt(1)] }), MAX_AGE);

    expect(result.verdict).toBe('regression');
    expect(ageGap(result)).toBeUndefined();
  });

  it('needs no history with due dates only', async () => {
    const result = await run(depsFor({ floor: DUE_FUTURE, drafts: [dialogAt(1)] }), withPolicy({ enforce: true }));

    expect(result.verdict).toBe('verified');
    expect(result.coverage.gaps).toEqual([]);
    expect(result.receipt?.debtDueAt).toBe('2026-12-01T00:00:00.000Z');
  });

  it('gives no gap and no warning for a screen the change does not touch', async () => {
    // Debt on a screen nobody touched never blocks. Its unknown age is not said again here: the
    // tracking line already says tracking is off and why.
    const result = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)], changed: 'fixtures/app/src/JobsPage.tsx' }), MAX_AGE);

    expect(result.verdict).toBe('verified');
    expect(result.coverage.gaps).toEqual([]);
    expect(result.summary).toBe('verified: nothing blocking, 1 recorded');
  });

  it('gives no gap when the change fixes the accessibility barrier', async () => {
    const result = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [] }), MAX_AGE);

    expect(result.verdict).toBe('verified');
    expect(result.coverage.gaps).toEqual([]);
  });

  it('changes nothing with the policy off', async () => {
    for (const changed of ['fixtures/app/src/ClustersPage.tsx', 'fixtures/app/src/JobsPage.tsx']) {
      const plain = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)], changed }), config);
      const off = await run(depsFor({ floor: floorOf([DIALOG]), drafts: [dialogAt(1)], changed }), withPolicy({ enforce: false, maxAgeDays: 30 }));
      expect(canonicalize(off)).toBe(canonicalize(plain));
    }
  });
});
