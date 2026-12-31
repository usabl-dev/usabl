import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { Receipt } from '../../src/contracts/index.js';
import { RECEIPT_DIR, RECEIPT_PATH, loadReceipt, receiptToSave, saveReceipt } from '../../src/surfaces/receipt-store.js';

class MemoryReceiptFs {
  private readonly files = new Map<string, string>();
  readonly createdDirs: string[] = [];

  async readFile(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }

  async writeFile(path: string, contents: string): Promise<void> {
    this.files.set(path, contents);
  }

  async mkdir(path: string): Promise<void> {
    this.createdDirs.push(path);
  }

  writeRaw(path: string, contents: string): void {
    this.files.set(path, contents);
  }

  fileKeys(): string[] {
    return [...this.files.keys()];
  }
}

const receiptFixture: Receipt = {
  schemaVersion: 2,
  historyHead: null,
  sourceTree: 'tree-123',
  baseRevision: null,
  policyHash: 'hash-abc',
  runnerVersion: '0.0.0-test',
  scannerVersions: { axeCore: '4.13.0', playwright: '1.62.1', chromium: 'revision-123' },
  surfaces: ['cli'],
  coverage: { checked: ['clusters'], notCovered: [] },
  applicability: [],
  verdict: 'verified',
  findingsSummary: { new: 0, carried: 0, fixed: 0, unverified: 0 },
  activeWaivers: 0,
  mintedAt: '2026-08-23T00:00:00.000Z',
};

describe('receipt-store', () => {
  it('round-trips a saved receipt', async () => {
    const fs = new MemoryReceiptFs();

    await saveReceipt(fs, receiptFixture);
    const loaded = await loadReceipt(fs);

    expect(loaded).toEqual(receiptFixture);
    expect(fs.fileKeys()).toEqual([RECEIPT_PATH]);
    expect(fs.createdDirs).toContain(RECEIPT_DIR);
  });

  it('returns null when the receipt file is missing', async () => {
    const fs = new MemoryReceiptFs();
    await expect(loadReceipt(fs)).resolves.toBeNull();
  });

  it('returns null when receipt json is corrupt', async () => {
    const fs = new MemoryReceiptFs();
    fs.writeRaw(RECEIPT_PATH, '{"schemaVersion":1,');
    await expect(loadReceipt(fs)).resolves.toBeNull();
  });

  it('rejects a stored receipt missing the required applicability field', async () => {
    // applicability is a required Receipt field, so the runtime validator must enforce it too.
    // An older receipt written before the field existed is stale (its sourceTree will not match
    // current code anyway), so rejecting it is fail-safe: the hook discloses and re-checks.
    const fs = new MemoryReceiptFs();
    const { applicability: _dropped, ...withoutApplicability } = receiptFixture;
    fs.writeRaw(RECEIPT_PATH, JSON.stringify(withoutApplicability));
    await expect(loadReceipt(fs)).resolves.toBeNull();
  });

  it('rejects a stored receipt whose applicability rows are malformed', async () => {
    const fs = new MemoryReceiptFs();
    fs.writeRaw(
      RECEIPT_PATH,
      JSON.stringify({ ...receiptFixture, applicability: [{ screenId: 'clusters', applied: 'lots' }] }),
    );
    await expect(loadReceipt(fs)).resolves.toBeNull();
  });

  // A count is a whole number, zero or more. JSON can carry a fraction, a negative number, and,
  // through an exponent too large for a double, Infinity, so each of these must read as no receipt.
  const badCounts: Array<[string, string]> = [
    ['a fractional new count', '"findingsSummary":{"new":0.5,"carried":0,"fixed":0,"unverified":0}'],
    ['a negative carried count', '"findingsSummary":{"new":0,"carried":-1,"fixed":0,"unverified":0}'],
    ['an infinite fixed count', '"findingsSummary":{"new":0,"carried":0,"fixed":1e400,"unverified":0}'],
    ['a fractional unverified count', '"findingsSummary":{"new":0,"carried":0,"fixed":0,"unverified":1.5}'],
    ['a negative activeWaivers count', '"activeWaivers":-2'],
    ['a fractional applied count', '"applicability":[{"screenId":"clusters","applied":1.5,"abstained":0}]'],
    ['a negative abstained count', '"applicability":[{"screenId":"clusters","applied":1,"abstained":-1}]'],
    ['an unsafe integer applied count', '"applicability":[{"screenId":"clusters","applied":9007199254740993,"abstained":0}]'],
  ];
  for (const [name, field] of badCounts) {
    it(`rejects a stored run record with ${name}`, async () => {
      const fs = new MemoryReceiptFs();
      const key = field.slice(1, field.indexOf('"', 1));
      const base = JSON.stringify({ ...receiptFixture, [key]: null });
      fs.writeRaw(RECEIPT_PATH, base.replace(`"${key}":null`, field));
      await expect(loadReceipt(fs)).resolves.toBeNull();
    });
  }

  it('accepts whole counts of zero and more', async () => {
    const fs = new MemoryReceiptFs();
    const receipt: Receipt = {
      ...receiptFixture,
      applicability: [{ screenId: 'clusters', applied: 3, abstained: 0 }],
      findingsSummary: { new: 0, carried: 2, fixed: 1, unverified: 0 },
      activeWaivers: 4,
    };
    await saveReceipt(fs, receipt);
    await expect(loadReceipt(fs)).resolves.toEqual(receipt);
  });

  it('round-trips a receipt that names engine versions', async () => {
    const fs = new MemoryReceiptFs();
    const withEngines: Receipt = {
      ...receiptFixture,
      scannerVersions: { ...receiptFixture.scannerVersions, engines: { deque: '4.11.2', evinced: '3.9.0' } },
    };

    await saveReceipt(fs, withEngines);

    expect(await loadReceipt(fs)).toEqual(withEngines);
  });

  it('rejects a stored receipt whose engine versions are malformed', async () => {
    for (const engines of [['4.11.2'], { deque: 4 }, 'deque', null]) {
      const fs = new MemoryReceiptFs();
      fs.writeRaw(
        RECEIPT_PATH,
        JSON.stringify({ ...receiptFixture, scannerVersions: { ...receiptFixture.scannerVersions, engines } }),
      );
      expect(await loadReceipt(fs)).toBeNull();
    }
  });

  it('saves the accepted debt the run judged with, and loads it back', async () => {
    const fs = new MemoryReceiptFs();
    const debt = `v4:${'0'.repeat(64)}:e30=`;
    const receipt = receiptToSave({ verdict: 'verified', receipt: receiptFixture }, { ci: false, acceptedDebt: debt });
    expect(receipt).toEqual({ ...receiptFixture, acceptedDebt: debt });
    expect(receiptToSave({ verdict: 'verified', receipt: receiptFixture }, { ci: false })).toEqual(receiptFixture);
    expect(receiptToSave({ verdict: 'verified', receipt: receiptFixture }, { ci: true, acceptedDebt: debt })).toBeNull();

    await saveReceipt(fs, receipt ?? receiptFixture);
    expect(await loadReceipt(fs)).toEqual({ ...receiptFixture, acceptedDebt: debt });
  });

  it('rejects a stored receipt whose accepted debt is not text', async () => {
    const fs = new MemoryReceiptFs();
    fs.writeRaw(RECEIPT_PATH, JSON.stringify({ ...receiptFixture, acceptedDebt: 7 }));

    expect(await loadReceipt(fs)).toBeNull();
  });

  it('saves the session the run used in a copy, never in the result, and loads it back', async () => {
    const fs = new MemoryReceiptFs();
    const result = { verdict: 'verified' as const, receipt: { ...receiptFixture } };
    for (const sessionHash of ['none', '0'.repeat(64)]) {
      const receipt = receiptToSave(result, { ci: false, sessionHash });
      expect(receipt).toEqual({ ...receiptFixture, sessionHash });
      expect(result.receipt).toEqual(receiptFixture);

      await saveReceipt(fs, receipt ?? receiptFixture);
      expect(await loadReceipt(fs)).toEqual({ ...receiptFixture, sessionHash });
    }
    expect(receiptToSave(result, { ci: false, sessionHash: null })).toEqual(receiptFixture);
  });

  it('rejects a stored receipt whose session is not one usabl records', async () => {
    const fs = new MemoryReceiptFs();
    for (const sessionHash of ['', 'None', '0'.repeat(63), '0'.repeat(65), `${'0'.repeat(64)}\n`, 'A'.repeat(64), null, 0, {}]) {
      fs.writeRaw(RECEIPT_PATH, JSON.stringify({ ...receiptFixture, sessionHash }));
      expect(await loadReceipt(fs), JSON.stringify(sessionHash)).toBeNull();
    }
  });

  it('keeps .usabl state ignored by git', async () => {
    const gitignorePath = new URL('../../.gitignore', import.meta.url);
    const gitignore = await readFile(gitignorePath, 'utf8');

    expect(gitignore).toContain('.usabl/');
  });
});
