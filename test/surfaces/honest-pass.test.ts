import { globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Result } from '../../src/contracts/index.js';
import { parseResultDocument } from '../../src/intake/result-document.js';
import { formatSummary } from '../../src/output/summary.js';
import { renderDocsHtml } from '../../src/surfaces/docs-html.js';
import { projectOverlay } from '../../src/surfaces/overlay-host.js';
import { assertUsablVerdict, summarizePageCheck } from '../../src/surfaces/playwright-helper.js';
import { projectPrComment } from '../../src/surfaces/pr-comment.js';
import { projectSelfCheck } from '../../src/surfaces/self-check.js';
import { evaluateStopDecision, formatStoredReceiptAllow } from '../../src/surfaces/stop-hook.js';

const load = (path: string): Result => JSON.parse(readFileSync(path, 'utf8'));
const saved = globSync('fixtures/**/*.json', { exclude: ['**/node_modules/**'] })
  .filter(path => readFileSync(path, 'utf8').includes('"usabl.result.v1"'))
  .filter(path => load(path).verdict === 'verified');
const clean = 'No new accessibility barriers found by automated checks.';
const seenOnScreen = { forms: 1, dialogs: 1, expandables: 1, pictures: 1, tables: 0, media: 2, tabStops: 4, width: 800, height: 600 };

function outputs(result: Result) {
  const overlay = projectOverlay(result);
  return {
    playwright: assertUsablVerdict(result, ['verified']).summary,
    terminal: formatSummary(result),
    comment: projectPrComment(result),
    panel: JSON.stringify(overlay.report) ?? '',
    stop: evaluateStopDecision(result, { stopHookActive: false }).message,
    assistant: projectSelfCheck(result).message,
    docs: renderDocsHtml([], result),
  };
}

function check(text: string) {
  expect(text).toContain('Check by hand');
  expect(text).toContain('400%');
  expect(text).toContain('manual-checks');
  expect(text).not.toMatch(/\bverified\b|It can proceed|passed every check|\breceipt\b/i);
}

describe('pass reports', () => {
  it('runs the parts tracker proof in the integration suite', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(scripts['test:integration']).toContain('test/surfaces/honest-pass.real.integration.test.ts');
  });

  it('names the stored outcome without ruling out waivers', () => {
    const message = formatStoredReceiptAllow('tree');
    expect(message.split('\n')[0]).toContain('No blocking accessibility barriers on that scan.');
    expect(message).toContain('Check by hand');
  });

  it.each(['stop', 'assistant'] as const)('keeps the person’s instructions outside the screen frame in %s', surface => {
    const result = load('fixtures/golden/verified.json');
    result.screens[0]!.seenOnScreen = seenOnScreen;
    const text = outputs(result)[surface];
    expect(text).toContain('Check by hand\nThese checks are for a person. Pass them on. Do not report them as done.\n[BEGIN UNTRUSTED TEXT');
  });

  it('reads every saved pass, including results with no observations', () => {
    expect(saved).toContain('fixtures/golden/verified.json');
    for (const path of saved) {
      const result = load(path);
      for (const text of Object.values(outputs(result))) {
        check(text);
        expect(text).toContain(clean);
      }
      expect(result.verdict).toBe('verified');
    }
    check(formatStoredReceiptAllow('tree'));
    check(summarizePageCheck([], []).summary);
    const snapshots: Record<string, string> = JSON.parse(readFileSync('fixtures/golden-surfaces/no-advisory.json', 'utf8'));
    const passes = Object.entries(snapshots).filter(([key]) => /^(golden-verified|verified-)/u.test(key));
    expect(passes.length).toBeGreaterThan(0);
    for (const [, text] of passes) check(text);
  });

  it('keeps all counts in JSON and limits the display to ten screen ids', () => {
    const result = load('fixtures/golden/verified.json');
    result.screens = Array.from({ length: 12 }, (_, i) => ({ ...result.screens[0]!, screenId: 'page' + i, seenOnScreen }));
    const parsed = parseResultDocument(result);
    expect(parsed.screens[11]?.seenOnScreen).toEqual(seenOnScreen);
    for (const text of Object.values(outputs(parsed))) {
      check(text);
      expect(text).toContain('800');
      expect(text).toContain('page9');
      expect(text).not.toContain('page10:');
      expect(text).toContain('2 more');
      expect(text).toContain('4 Tab stops');
      expect(text.match(/Check headings/g)).toHaveLength(1);
      expect(text.match(/Test target size/g)).toHaveLength(1);
      expect(text.match(/Tab to every control/g)).toHaveLength(1);
      expect(text).toContain('1 dialog');
      expect(text).toContain('2 audio or video');
    }
    expect(() => parseResultDocument({ ...result, screens: [{ ...result.screens[0], seenOnScreen: { ...seenOnScreen, forms: -1 } }] })).toThrow();
  });

  it('drops malformed counts from a caller without exposing them as instructions', () => {
    const result = load('fixtures/golden/verified.json');
    result.screens[0]!.seenOnScreen = { ...seenOnScreen, tabStops: 'malformed count' as unknown as number };
    for (const text of Object.values(outputs(result))) {
      check(text);
      expect(text).not.toContain('malformed count');
    }
  });

  it('names a waived failure and separates carried failures from checks left to a person', () => {
    const result = load('fixtures/golden/verified.json');
    const finding = load('fixtures/golden/regression.json').findings[0]!;
    result.receipt!.waiverExpiresAt = '2027-03-01T00:00:00.000Z';
    result.receipt!.activeWaivers = 1;
    result.findings = [{ ...finding, status: 'waived' }];
    for (const text of Object.values(outputs(result))) {
      check(text);
      expect(text).toContain('1 new accessibility barrier found, accepted until 2027-03-01. It does not block.');
      expect(text).not.toContain(clean);
    }
    result.findings = [{ ...finding, status: 'carried' }, { ...finding, status: 'carried', confidence: 'unverified' }];
    result.receipt!.activeWaivers = 0;
    for (const text of Object.values(outputs(result))) {
      expect(text).toContain('1 known accessibility barrier remains');
      expect(text).toContain('1 check from before still needs a person');
    }
  });

  it.each(['regression', 'not_covered'])('gives shorter advice after a %s', state => {
    for (const text of Object.values(outputs(load('fixtures/golden/' + state + '.json')))) check(text);
  });
});
