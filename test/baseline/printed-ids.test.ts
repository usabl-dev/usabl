/**
 * How baseline, floor, and debt messages print a screen id, a rule id, and an element key.
 *
 * Every printed screen id is scrubbed, printed without its URL parameters when one of them has a
 * credential-like name, and cut to the screen id limit with the usual note. Every printed rule id
 * goes through the one function that decides whether a rule id is shown. The identity itself is
 * never cut: the floor and the JSON keep it whole.
 */
import { describe, expect, it } from 'vitest';
import type { Deps, Draft, EvidenceFloor, FloorEntry, ScreenScan, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { runBaseline } from '../../src/baseline/index.js';
import { keptUnconfirmedLines, removedUnconfirmedLines } from '../../src/floor/unconfirmed.js';
import { off } from '../../src/history/read.js';
import { debtReport, formatDebtReport } from '../../src/history/report.js';
import { shownRuleId } from '../../src/surfaces/scrub.js';
import { TEXT_CAPS } from '../../src/output/bounded-text.js';
import { testConfig } from '../helpers.js';

describe('printed requirement rule ids', () => {
  it('shows a final part that names the requirement', () => {
    for (const rule of ['intake:auth-login', 'intake:password-reset', 'intake:zip-code']) {
      expect(shownRuleId(rule)).toBe(rule);
    }
  });
});

const POISON = 'SECRETPOISON';
const FRAME_END = '[END UNTRUSTED TEXT]';
const LONG_ID = `orders/${'a'.repeat(10_000)}`;
// A made-up value the scrub has no pattern for, so only the rule id check and the screen id rule
// keep it out of a message. Built in two parts so no secret scan reads it as a credential.
const VALUE = 'Q7v' + 'K2mZp9';
const LONG_RULE = 'x'.repeat(5_000);

class MemoryBaselineFs {
  readonly writes: Array<{ path: string; contents: string }> = [];
  async writeFile(path: string, contents: string): Promise<void> {
    this.writes.push({ path, contents });
  }
}

const POLICY = { 'usabl.config.json': '{}', 'fixtures/app/src/ClustersPage.tsx': 'export {};\n' };

function contrast(screenId: string, path: string, rule = 'color-contrast'): Draft {
  return {
    rule, layer: 'axe', severity: 'serious', evidenceClass: 'deterministic',
    screenId, elementPath: path, elementName: null, role: null,
    whatUserExperiences: '', why: '', fix: '', evidence: {}, confidence: 'fail',
  };
}

function scanOf(screenId: string, drafts: Draft[], gaps: ScreenScan['gaps'] = []): ScreenScan {
  return { screenId, url: 'http://127.0.0.1:5173/orders', stops: [], drafts, gaps, applicability: [], reachedSelectorPresent: null };
}

function configFor(ids: string[]): UsablConfig {
  return testConfig({ surfaces: ids.map((id) => ({ id, url: 'http://127.0.0.1:5173/orders', files: ['fixtures/app/src/ClustersPage.tsx'] })) });
}

/** Deps that return, for each screen, the next scan in its list on each call. */
function depsScanning(scans: Record<string, ScreenScan[]>): Deps {
  const base = makeFakeDeps({ files: POLICY, headContents: POLICY });
  const calls = new Map<string, number>();
  return {
    ...base,
    checkRunner: {
      scan: async (screen: { id: string }) => {
        const list = scans[screen.id] ?? [];
        const call = calls.get(screen.id) ?? 0;
        calls.set(screen.id, call + 1);
        return list[Math.min(call, list.length - 1)]!;
      },
    },
  } as Deps;
}

/** The longest line in a message. */
function longestLine(message: string): number {
  return Math.max(...message.split('\n').map((line) => line.length));
}

describe('baseline messages', () => {
  it('cuts a 10,000 character screen id in the credential key refusal', async () => {
    const id = `${LONG_ID}?token=x`;
    const deps = depsScanning({ [id]: [scanOf(id, [contrast(id, 'main > p')])] });

    const outcome = await runBaseline(deps, configFor([id]), new MemoryBaselineFs());

    expect(outcome.exitCode).toBe(2);
    expect(outcome.message).toContain('[shortened,');
    expect(longestLine(outcome.message)).toBeLessThan(400);
  });

  it('scrubs the screens a partial report lists, and hides their credential parameters', async () => {
    const covered = `orders/secret:${POISON}`;
    const skipped = `orders?code=${POISON}`;
    const deps = depsScanning({
      [covered]: [scanOf(covered, [contrast(covered, 'main > p')])],
      [skipped]: [scanOf(skipped, [], [{ ref: skipped, state: 'not-covered', reason: 'page rendered nothing' }])],
    });

    const outcome = await runBaseline(deps, configFor([covered, skipped]), new MemoryBaselineFs(), { partial: true });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.message).toContain('covered 1 cleanly scanned screen: orders/secret:[REDACTED].');
    expect(outcome.message).toContain('skipped 1 screen with coverage gaps: orders.');
    expect(outcome.message).not.toContain(POISON);
  });

  it('cuts a 10,000 character screen id in a partial report and keeps it whole in the floor', async () => {
    const skipped = 'reports';
    const deps = depsScanning({
      [LONG_ID]: [scanOf(LONG_ID, [contrast(LONG_ID, 'main > p')])],
      [skipped]: [scanOf(skipped, [], [{ ref: skipped, state: 'not-covered', reason: 'page rendered nothing' }])],
    });
    const writer = new MemoryBaselineFs();

    const outcome = await runBaseline(deps, configFor([LONG_ID, skipped]), writer, { partial: true });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.message).toContain('[shortened,');
    expect(longestLine(outcome.message)).toBeLessThan(400);
    expect(writer.writes[0]?.contents).toContain(LONG_ID);
  });

  it('prints the stability line with the shared rule id check and the printed screen id', async () => {
    const id = `orders/secret:${POISON}`;
    const rule = `api_key/${POISON}`;
    const deps = depsScanning({
      [id]: [
        scanOf(id, [contrast(id, 'main > p:nth-child(1)', rule), contrast(id, 'main > p:nth-child(2)', rule)]),
        scanOf(id, [contrast(id, 'main > p:nth-child(1)', rule)]),
      ],
    });

    const outcome = await runBaseline(deps, configFor([id]), new MemoryBaselineFs());

    expect(outcome.message).toContain('intermittent');
    expect(outcome.message).toContain('  - screen orders/secret:[REDACTED], a rule id that is not shown: 1');
    expect(outcome.message).toContain('a rule id that is not shown: it has characters a rule id does not use');
    expect(outcome.message).not.toContain(POISON);
  });

  it('prints a coverage gap ref without a credential parameter and cut to its limit', async () => {
    for (const id of [`orders?code=${POISON}`, `orders?sig=${POISON}`]) {
      const deps = depsScanning({ [id]: [scanOf(id, [], [{ ref: id, state: 'not-covered', reason: 'page rendered nothing' }])] });

      const outcome = await runBaseline(deps, configFor([id]), new MemoryBaselineFs());

      expect(outcome.exitCode).toBe(3);
      expect(outcome.message).toContain('  - orders: page rendered nothing');
      expect(outcome.message).not.toContain(POISON);
    }
  });
});

describe('floor and debt messages', () => {
  const screen = { screenId: LONG_ID, entries: 1, barriers: 2, rules: new Set(['color-contrast']) };

  it('cuts a long screen id in the kept and removed lines of floor prune and baseline', () => {
    for (const line of [...keptUnconfirmedLines([screen]), ...removedUnconfirmedLines([screen])]) {
      expect(line).toContain('[shortened,');
      expect(line.length).toBeLessThan(TEXT_CAPS.screenId + 600);
    }
  });

  it('hides a credential-like rule id and a 5,000 character rule id in the kept lines', () => {
    for (const rule of [`api_key/${VALUE}`, LONG_RULE]) {
      const text = keptUnconfirmedLines([{ screenId: 'orders', entries: 1, barriers: 1, rules: new Set([rule]) }]).join('\n');
      expect(text).toContain('on screen orders (a rule id that is not shown)');
      expect(text).toContain('a rule id that is not shown: it has characters a rule id does not use');
      expect(text).not.toContain(VALUE);
      expect(longestLine(text)).toBeLessThan(600);
    }
  });

  it('prints a screen id without its credential parameters in the kept and removed lines', () => {
    const lines = [
      ...keptUnconfirmedLines([{ ...screen, screenId: `orders?code=${VALUE}` }]),
      ...removedUnconfirmedLines([{ ...screen, screenId: `orders?code=${VALUE}` }]),
    ];
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('on screen orders (color-contrast)');
    expect(lines[1]).toContain('on screen orders was removed');
    expect(lines.join('\n')).not.toContain(VALUE);
  });

  it('hides a credential-like rule id, a 5,000 character rule id, and a credential parameter in the usabl debt rows', () => {
    const entries: FloorEntry[] = [
      { screenId: `orders?code=${VALUE}`, layer: 'axe', rule: 'label', elementKey: null, identityBasis: 'count', count: 1 },
      { screenId: 'orders', layer: 'axe', rule: `api_key/${VALUE}`, elementKey: null, identityBasis: 'count', count: 1 },
      { screenId: 'orders', layer: 'axe', rule: LONG_RULE, elementKey: null, identityBasis: 'count', count: 1 },
    ];
    const floor: EvidenceFloor = { version: 3, entries };
    const report = debtReport({ floor, effectiveFloor: floor, read: off('no-history', null), identities: [] }, '2026-11-10T00:00:00.000Z');

    const text = formatDebtReport(report);

    const rows = text.split('\n').filter((line) => line.startsWith('- orders'));
    expect(rows).toHaveLength(3);
    expect(rows.filter((row) => row.startsWith('- orders, a rule id that is not shown: 1 barrier'))).toHaveLength(2);
    expect(rows).toContainEqual(expect.stringMatching(/^- orders, label: 1 barrier/u));
    expect(text).toContain('a rule id that is not shown: it has characters a rule id does not use');
    expect(text).not.toContain(VALUE);
    expect(longestLine(text)).toBeLessThan(600);
    expect(report.rows.map((row) => row.rule)).toContain(LONG_RULE);
  });

  it('cuts a long screen id in the usabl debt rows', () => {
    const entry: FloorEntry = { screenId: LONG_ID, layer: 'axe', rule: 'label', elementKey: null, identityBasis: 'count', count: 1 };
    const floor: EvidenceFloor = { version: 3, entries: [entry] };
    const report = debtReport({ floor, effectiveFloor: floor, read: off('no-history', null), identities: [] }, '2026-11-10T00:00:00.000Z');

    const text = formatDebtReport(report);

    const row = text.split('\n').find((line) => line.startsWith('- orders/'));
    expect(row).toContain('[shortened,');
    expect(row?.length).toBeLessThan(TEXT_CAPS.screenId + 200);
    expect(report.rows[0]?.screenId).toBe(LONG_ID);
  });
});
