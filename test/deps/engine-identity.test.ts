/**
 * The engine identity a receipt binds (`runnerVersion`) must change when the source parser changes.
 * `@babel/parser` reads route files and import edges, so its output decides which screens a change
 * touches. It is a dependency in node_modules, so the engine hash over usabl's own files does not
 * cover it, and `scannerVersions` names only axe-core, Playwright, and Chromium.
 */
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ parserVersion: '7.29.11', yamlVersion: '4.3.2' }));

vi.mock('../../src/deps/scanner-versions.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/scanner-versions.js')>();
  return {
    ...original,
    readDependencyVersion: (name: string): string => {
      if (name === '@babel/parser') return state.parserVersion;
      if (name === 'js-yaml') return state.yamlVersion;
      return original.readDependencyVersion(name);
    },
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

describe('the engine identity and the YAML parser', () => {
  it('changes when only the version used to read requirements changes', async () => {
    const before = (await readCoreVersions()).runnerVersion;
    state.yamlVersion = '4.3.1';
    try {
      expect((await readCoreVersions()).runnerVersion).not.toBe(before);
    } finally {
      state.yamlVersion = '4.3.2';
    }
  });

  it('refuses to reuse an identity when the YAML parser version is unavailable', async () => {
    state.yamlVersion = 'unknown';
    try {
      await expect(readCoreVersions()).rejects.toThrow(/js-yaml.*reinstall the dependencies/);
    } finally {
      state.yamlVersion = '4.3.2';
    }
  });
});
