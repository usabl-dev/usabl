/**
 * The engine identity a receipt binds (`runnerVersion`) must change when the source parser changes.
 * `@babel/parser` reads route files and import edges, so its output decides which screens a change
 * touches. It is a dependency in node_modules, so the engine hash over usabl's own files does not
 * cover it, and `scannerVersions` names only axe-core, Playwright, and Chromium.
 */
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ parserVersion: '7.29.11' }));

vi.mock('../../src/deps/scanner-versions.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/scanner-versions.js')>();
  return {
    ...original,
    readDependencyVersion: (name: string): string =>
      name === '@babel/parser' ? state.parserVersion : original.readDependencyVersion(name),
    // No browser is started to read the Chromium version.
    readScannerVersions: async () => ({ axeCore: '4.13.0', playwright: '1.62.1', chromium: '151.0.7922.34' }),
  };
});

const { readCoreVersions } = await import('../../src/deps/build.js');

describe('the engine identity and the source parser', () => {
  it('changes when the parser version changes', async () => {
    state.parserVersion = '7.29.11';
    const before = (await readCoreVersions()).runnerVersion;
    state.parserVersion = '7.30.0';
    const after = (await readCoreVersions()).runnerVersion;

    expect(after).not.toBe(before);
  });

  it('stays the same for the same parser version', async () => {
    state.parserVersion = '7.29.11';
    const first = (await readCoreVersions()).runnerVersion;
    const second = (await readCoreVersions()).runnerVersion;

    expect(second).toBe(first);
  });

  it('refuses to name an engine whose parser version cannot be read', async () => {
    state.parserVersion = 'unknown';
    await expect(readCoreVersions()).rejects.toThrow(/@babel\/parser/);
    state.parserVersion = '7.29.11';
  });

  it('says what to do when the parser version cannot be read', async () => {
    state.parserVersion = 'unknown';
    await expect(readCoreVersions()).rejects.toThrow(/reinstall the dependencies/);
    state.parserVersion = '7.29.11';
  });
});
