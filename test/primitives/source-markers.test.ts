/**
 * The source attributes the overlay plugins add in development never key a finding, and a floor
 * entry saved with one in its key matches nothing.
 */
import { describe, expect, it } from 'vitest';
import type { Draft, FloorEntry } from '../../src/contracts/index.js';
import { gate } from '../../src/gate/index.js';
import { computeIdentity, isSourceMarked } from '../../src/primitives/identity.js';
import { floorOf, gateInputFor } from '../history/helpers.js';

const contrastAt = (elementPath: string, over: Partial<Draft> = {}): Draft => ({
  rule: 'color-contrast', layer: 'axe', severity: 'serious', evidenceClass: 'deterministic',
  screenId: 'settings', elementPath, elementName: null, role: null,
  whatUserExperiences: 'Text is hard to read', why: '', fix: 'Raise the contrast', evidence: {}, confidence: 'fail',
  ...over,
});

const entryWith = (path: string, over: Partial<FloorEntry> = {}): FloorEntry => ({
  screenId: 'settings', layer: 'axe', rule: 'color-contrast',
  elementKey: `settings|color-contrast|struct:unknown:${path}`, identityBasis: 'structural', count: 1,
  ...over,
});

describe('an entry saved with a source marker', () => {
  it.each([
    ['p[data-source-line="15"]', 'p[data-source-line="15"]'],
    ['.tools > p[data-source-file$="Settings.tsx"][data-source-line="15"]:nth-child(2)', '.tools>p[data-source-file$="Settings.tsx"][data-source-line="15"]'],
    ["p[data-source-line='15']", "p[data-source-line='15']"],
    ['p[data-source-line=15]', 'p[data-source-line=15]'],
  ])('never matches a barrier a caller names %s', (elementPath, savedPath) => {
    const entry = entryWith(savedPath);
    const result = gate(gateInputFor(floorOf([entry]), [contrastAt(elementPath)], ['settings']));
    expect(result.accessibilityVerdict).toBe('regression');
    expect(result.findings.filter((finding) => finding.elementPath === elementPath).map((finding) => finding.status)).toEqual(['new']);
    expect(isSourceMarked(entry)).toBe(true);
  });

  it('is told apart from an entry whose own text only mentions the attribute', () => {
    expect(isSourceMarked(entryWith('p[title="[data-source-line=1]"]'))).toBe(false);
    expect(isSourceMarked(entryWith('#a\\[data-source-line\\=1\\]'))).toBe(false);
    expect(isSourceMarked(entryWith('p[data-source-lines="1"]'))).toBe(false);
    expect(isSourceMarked(entryWith('.tools>p'))).toBe(false);
    expect(isSourceMarked(entryWith('', { elementKey: null, identityBasis: 'count' }))).toBe(false);
    expect(isSourceMarked(entryWith('', { elementKey: 'settings|color-contrast|name:data-source-line', identityBasis: 'name' }))).toBe(false);
  });
});

describe('the key of a finding', () => {
  it('holds no source file or line when a path carries them, and does not move with them', () => {
    const at = (line: number): string | null => computeIdentity(contrastAt(`main > p[data-source-line="${line}"]`)).elementKey;
    expect(at(15)).toBe(at(16));
    expect(at(15)).not.toMatch(/data-source|15/);
    // Told apart from the same path with no marker, so it can fill no slot saved for that path.
    expect(at(15)).not.toBe(computeIdentity(contrastAt('main > p')).elementKey);
  });

  // Keys as floors saved without the plugin hold them. Each must stay byte for byte the same.
  it.each([
    ['.tools > p:nth-child(3)', '.tools>p'],
    ['p[title="a \\"quoted\\" note"]', 'p[title="a\\"quoted\\"note"]'],
    ['a[href$="orders?view=[data-source-line=1]"]', 'a[href$="orders?view=[data-source-line=1]"]'],
    ['#pf-random-id-\\:r39\\: > li:nth-of-type(2) > button[data-testid="x"]', '#pf-random-id-{generated-id}>li>button[data-testid="x"]'],
    ['iframe div:nth-child(2) > p', 'iframediv>p'],
    ['#a\\[data-source-line\\=1\\] > p', '#a\\[data-source-line\\=1\\]>p'],
  ])('for %s is unchanged', (elementPath, savedPath) => {
    expect(computeIdentity(contrastAt(elementPath)).elementKey).toBe(`settings|color-contrast|struct:unknown:${savedPath}`);
  });
});
