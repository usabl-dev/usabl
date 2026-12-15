/**
 * prepareJudge is what `check --isolated-browser` does around a run: it reads the allowed origins
 * from the trusted ref, checks the build digest it was handed, counts what the browser blocks,
 * and puts the judge block on the Result. The origin set never comes from the head's files when
 * a trusted ref is given.
 */
import { describe, expect, it } from 'vitest';
import type { Result } from '../../src/contracts/index.js';
import { prepareJudge } from '../../src/judge/prepare.js';

const config = (appBaseUrl: string): string =>
  JSON.stringify({
    appBaseUrl,
    uiFileGlobs: ['src/**'],
    discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
    surfaces: [],
    guardedPaths: [],
  });

const result = { schemaVersion: 'usabl.result.v1', exitCode: 0 } as unknown as Result;

describe('prepareJudge', () => {
  it('reads origins from the trusted ref, never from the working tree, when a ref is given', async () => {
    const reads: string[] = [];
    const prepared = await prepareJudge({
      trustedRef: 'origin/main',
      configPath: 'usabl.config.json',
      buildDigestEnv: undefined,
      readAtRef: async (ref, path) => {
        reads.push(`${ref}:${path}`);
        return path === 'usabl.config.json' ? config('http://127.0.0.1:5173') : null;
      },
      readWorking: async () => config('http://evil.example:80'),
      log: () => undefined,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect([...prepared.isolation.allowedOrigins]).toEqual(['http://127.0.0.1:5173']);
    expect(reads).toContain('origin/main:usabl.config.json');
  });

  it('counts blocked requests into the judge block it adds to the Result', async () => {
    const digest = 'b'.repeat(64);
    const prepared = await prepareJudge({
      trustedRef: 'origin/main',
      configPath: 'usabl.config.json',
      buildDigestEnv: digest,
      readAtRef: async (_ref, path) => (path === 'usabl.config.json' ? config('http://127.0.0.1:5173') : null),
      readWorking: async () => null,
      log: () => undefined,
    });
    if (!prepared.ok) throw new Error('expected ok');
    prepared.isolation.onBlocked('https://evil.example/a');
    prepared.isolation.onBlocked('https://evil.example/b');
    expect(prepared.finish(result).judge).toEqual({ isolatedBrowser: true, blockedRequests: 2, buildDigest: digest });
  });

  it('refuses a malformed build digest before anything runs', async () => {
    const prepared = await prepareJudge({
      trustedRef: 'origin/main',
      configPath: 'usabl.config.json',
      buildDigestEnv: 'not-a-digest',
      readAtRef: async () => null,
      readWorking: async () => null,
      log: () => undefined,
    });
    expect(prepared.ok).toBe(false);
  });

  it('allows nothing, and says so, when the trusted ref has no config', async () => {
    const logged: string[] = [];
    const prepared = await prepareJudge({
      trustedRef: 'origin/main',
      configPath: 'usabl.config.json',
      buildDigestEnv: undefined,
      readAtRef: async () => null,
      readWorking: async () => config('http://127.0.0.1:5173'),
      log: (text) => logged.push(text),
    });
    if (!prepared.ok) throw new Error('expected ok');
    expect(prepared.isolation.allowedOrigins.size).toBe(0);
    expect(logged.join('')).toContain('every request will be blocked');
  });

  it('takes every runtime setting from the trusted config and never reads the working one', async () => {
    const reads: string[] = [];
    const trusted = JSON.stringify({ ...JSON.parse(config('http://127.0.0.1:5173')), readyTimeoutMs: 30_000, signalTimeoutMs: 9_000 });
    const prepared = await prepareJudge({
      trustedRef: 'b'.repeat(40),
      configPath: 'usabl.config.json',
      buildDigestEnv: undefined,
      readAtRef: async (_ref, path) => (path === 'usabl.config.json' ? trusted : null),
      readWorking: async (path) => {
        reads.push(path);
        return '{ this is not json';
      },
      log: () => undefined,
    });
    if (!prepared.ok) throw new Error(`expected ok: ${prepared.message}`);
    expect(prepared.config?.readyTimeoutMs).toBe(30_000);
    expect(prepared.config?.signalTimeoutMs).toBe(9_000);
    expect(prepared.config?.appBaseUrl).toBe('http://127.0.0.1:5173');
    expect(reads).toEqual([]);
  });

  it('hands back no config when the trusted ref has none, so the caller strips the head runtime settings', async () => {
    const prepared = await prepareJudge({
      trustedRef: 'origin/main',
      configPath: 'usabl.config.json',
      buildDigestEnv: undefined,
      readAtRef: async () => '{ broken',
      readWorking: async () => config('http://127.0.0.1:5173'),
      log: () => undefined,
    });
    if (!prepared.ok) throw new Error('expected ok');
    expect(prepared.config).toBeNull();
    expect(prepared.isolation.allowedOrigins.size).toBe(0);
  });

  it('uses the working config only when no trusted ref is given, for a local run', async () => {
    const prepared = await prepareJudge({
      trustedRef: null,
      configPath: 'usabl.config.json',
      buildDigestEnv: undefined,
      readAtRef: async () => {
        throw new Error('no ref to read');
      },
      readWorking: async (path) => (path === 'usabl.config.json' ? config('http://127.0.0.1:4000') : null),
      log: () => undefined,
    });
    if (!prepared.ok) throw new Error('expected ok');
    expect([...prepared.isolation.allowedOrigins]).toEqual(['http://127.0.0.1:4000']);
  });

  it('warns about a URL query in the trusted config, as the working-tree loader does, and runs on', async () => {
    // The judge runs on the config from the trusted ref, so this is the config whose URLs it uses
    // in CI. The warning names the field and never the value.
    const trusted = JSON.stringify({
      appBaseUrl: 'http://127.0.0.1:5173',
      uiFileGlobs: ['src/**'],
      discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
      surfaces: [{ id: 'orders', url: 'http://127.0.0.1:5173/orders-judge?token=SECRETPOISON', files: ['src/Orders.tsx'] }],
      guardedPaths: [],
    });
    const logged: string[] = [];
    const prepared = await prepareJudge({
      trustedRef: 'origin/main',
      configPath: 'usabl.config.json',
      buildDigestEnv: undefined,
      readAtRef: async (_ref, path) => (path === 'usabl.config.json' ? trusted : null),
      readWorking: async () => null,
      log: (text) => logged.push(text),
    });

    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.config?.surfaces[0]?.id).toBe('orders');
    const warning = logged.find((line) => line.includes('surfaces[0].url has a query string or a fragment'));
    expect(warning).toBeDefined();
    expect(warning?.endsWith('\n')).toBe(true);
    expect(logged.join('')).not.toContain('SECRETPOISON');
  });
});
