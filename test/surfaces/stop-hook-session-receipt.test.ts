/**
 * A stored receipt answers a stop only for the session its run used. The same tree can show other pages to
 * another session, so a receipt says nothing about what another session, or a run with none, would see.
 *
 * Real git in a temporary folder, the real hook and its real ports, the real session read, and the real
 * check command. The check runner is a stand-in for the app: account A sees a page with one
 * accessibility barrier, and account B and a visitor with no session see a clean page.
 */
import { execFileSync } from 'node:child_process';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Draft, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps, makeFakePage } from '../../src/deps/fakes.js';
import { canonicalHash } from '../../src/primitives/canonical.js';
import { makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { memoryPinStore } from '../support/memory-pin-store.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({
  // Who the browser of each scan was signed in as, or 'nobody'.
  scannedAs: [] as string[],
  // The environment the session read sees, with nothing from the machine the test runs on.
  env: {} as Record<string, string>,
}));

const barrier: Draft = {
  rule: 'label',
  layer: 'axe',
  severity: 'serious',
  evidenceClass: 'deterministic',
  screenId: 'home',
  elementPath: 'input',
  elementName: '',
  role: 'textbox',
  whatUserExperiences: 'The field has no name',
  why: 'no label',
  fix: 'Add a label',
  evidence: { name: { value: '', source: 'ax-tree', fromTree: true } },
  confidence: 'fail',
};

vi.mock('../../src/deps/build.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/build.js')>();
  return {
    ...original,
    buildDeps: async (config: UsablConfig, options: Parameters<typeof original.buildDeps>[1] = {}): Promise<Deps> => {
      let account = 'nobody';
      const real = await original.buildDeps(config, {
        ...options,
        env: state.env,
        browserFor: (browser) => {
          account = browser.storageState?.contents.cookies[0]?.value ?? 'nobody';
          return { open: async () => makeFakePage({}), close: async () => {} };
        },
      });
      const fake = makeFakeDeps();
      return {
        ...real,
        scannerVersions: fake.scannerVersions,
        checkRunner: {
          scan: async (screen) => {
            state.scannedAs.push(account);
            return { ...(await fake.checkRunner.scan(screen)), drafts: account === 'fake-account-a' ? [barrier] : [] };
          },
        },
      };
    },
  };
});

const { makeStopHookRunnerPorts, runStopHookFromStdin } = await import('../../src/surfaces/stop-hook-runner.js');

const config: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [{ id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] }],
  guardedPaths: [],
};

const SESSION = '.usabl/session/storage-state.json';
const RECEIPT = '.usabl/receipt.json';
const sessionOf = (account: string): Record<string, unknown> => ({
  cookies: [{ name: 'sid', value: account, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
  origins: [],
});
const A = sessionOf('fake-account-a');
const B = sessionOf('fake-account-b');
const NOT_USED = 'Note: The stored run record for this tree did not verify, so this stop ran a full check instead of using it. Why: ';

interface Stop {
  // Everything the hook wrote.
  text: string;
  blocked: boolean;
  // Who each scan of this stop was signed in as. Empty when the stop scanned nothing.
  scannedAs: string[];
}

describe('a stored receipt and the session', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;

  function git(...args: string[]): void {
    execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], { cwd: h.project, stdio: 'ignore' });
  }

  async function saveSession(contents: Record<string, unknown> | string): Promise<void> {
    await h.put(h.project, { [SESSION]: typeof contents === 'string' ? contents : JSON.stringify(contents) });
    await chmod(join(h.project, SESSION), 0o600);
  }

  async function removeSession(): Promise<void> {
    await rm(join(h.project, SESSION));
  }

  async function receipt(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(join(h.project, RECEIPT), 'utf8')) as Record<string, unknown>;
  }

  async function stop(host: 'claude' | 'codex' | 'cursor' = 'claude'): Promise<Stop> {
    state.scannedAs = [];
    let text = '';
    const write = async (chunk: string): Promise<void> => {
      text += chunk;
    };
    const real = makeStopHookRunnerPorts({ startDir: h.project, env: {}, host });
    await runStopHookFromStdin(
      JSON.stringify({ session_id: 'session-receipt', stop_hook_active: false }),
      { ...real, pins: memoryPinStore(), stdoutWrite: write, stderrWrite: write },
      { host },
    );
    return { text, blocked: /"decision":"block"|"followup_message"/.test(text), scannedAs: [...state.scannedAs] };
  }

  function expectStored(result: Stop): void {
    expect(result.scannedAs, result.text).toEqual([]);
    expect(result.text).toContain('Stored run record (exit 0, not re-scanned');
  }

  // The stop scanned as this account, and no stored receipt answered it.
  function expectScanned(result: Stop, account: string): void {
    expect(result.scannedAs, result.text).toEqual([account]);
    expect(result.text).not.toContain('Stored run record (exit 0, not re-scanned');
    expect(result.blocked).toBe(account === 'fake-account-a');
  }

  beforeEach(async () => {
    state.env = {};
    h = await makeProjectLinks('usabl-session-receipt-');
    git('init', '-q', '-b', 'main');
    await h.put(h.project, {
      '.gitignore': '.usabl/\n',
      'usabl.config.json': `${JSON.stringify(config, null, 2)}\n`,
      'src/App.tsx': 'export const App = 1;\n',
    });
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    await h.put(h.project, { 'src/App.tsx': 'export const App = 2;\n' });
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it('answers the next stop with the same session, and with no session both times', async () => {
    expectScanned(await stop(), 'nobody');
    expectStored(await stop());

    await saveSession(B);
    expectScanned(await stop(), 'fake-account-b');
    expectStored(await stop());
  });

  it('answers when the session file holds the same contents in another order and layout', async () => {
    await saveSession(B);
    await stop();
    await saveSession(JSON.stringify({ origins: B['origins'], cookies: B['cookies'] }, null, 4));

    expectStored(await stop());
  });

  it('does not answer from a run with no session once the person saved one', async () => {
    expectScanned(await stop(), 'nobody');
    await saveSession(A);

    const result = await stop();

    expectScanned(result, 'fake-account-a');
    expect(result.text).toContain('The field has no name');
    expect(result.text).toContain(`${NOT_USED}the run record was saved by a run with no session, and this stop has one.`);
  });

  it('does not answer from a signed-in run once the session is gone', async () => {
    await saveSession(B);
    await stop();
    await removeSession();

    const result = await stop();

    expectScanned(result, 'nobody');
    expect(result.text).toContain(`${NOT_USED}the run record was saved by a run with a session, and this stop has none.`);
  });

  it('does not answer from a run with another account', async () => {
    await saveSession(B);
    await stop();
    await saveSession(A);

    const result = await stop();

    expectScanned(result, 'fake-account-a');
    expect(result.text).toContain(`${NOT_USED}the run record was saved by a run with another session than the one this stop has.`);
  });

  it.each([
    { name: 'no session', contents: null },
    { name: 'a session', contents: B },
  ])('does not answer from a receipt with no session field, next to $name, and says why', async ({ contents }) => {
    if (contents !== null) await saveSession(contents);
    await stop();
    const { sessionHash, ...older } = await receipt();
    expect(sessionHash).toBeDefined();
    await writeFile(join(h.project, RECEIPT), JSON.stringify(older));

    const result = await stop();

    expectScanned(result, contents === null ? 'nobody' : 'fake-account-b');
    expect(result.text).toContain(`${NOT_USED}the run record does not record which session its run used.`);
    // That stop saved a receipt with the field, so it cost one full run.
    expectStored(await stop());
  });

  it.each([
    ['an empty text', ''],
    ['another word', 'signed-out'],
    ['a short hash', 'abc123'],
    ['a hash in capitals', canonicalHash(B).toUpperCase()],
    ['null', null],
    ['a number', 0],
    ['a list', ['none']],
  ])('does not answer from a receipt whose session field is %s', async (_name, value) => {
    await stop();
    await writeFile(join(h.project, RECEIPT), JSON.stringify({ ...(await receipt()), sessionHash: value }));

    expectScanned(await stop(), 'nobody');
  });

  it('compares the session of a receipt usabl check saved', async () => {
    expect((await h.run(h.project, ['check'])).code).toBe(0);
    expectStored(await stop());

    await saveSession(B);
    expectScanned(await stop(), 'fake-account-b');
    await rm(join(h.project, RECEIPT));
    expect((await h.run(h.project, ['check'])).code).toBe(0);
    expectStored(await stop());

    await saveSession(A);
    expectScanned(await stop(), 'fake-account-a');
  });

  it('counts the session USABL_STORAGE_STATE names the same way', async () => {
    const file = (name: string): string => join(h.outside, name);
    await h.put(h.outside, { 'a.json': JSON.stringify(A), 'b.json': JSON.stringify(B) });
    expectScanned(await stop(), 'nobody');

    state.env = { USABL_STORAGE_STATE: file('b.json') };
    expectScanned(await stop(), 'fake-account-b');
    expectStored(await stop());

    // The contents count, not where they came from.
    state.env = {};
    await saveSession(B);
    expectStored(await stop());

    state.env = { USABL_STORAGE_STATE: file('a.json') };
    expectScanned(await stop(), 'fake-account-a');

    state.env = {};
    await removeSession();
    expectScanned(await stop(), 'nobody');
  });

  it('never answers from a run whose session usabl cannot hash, and still checks', async () => {
    // JSON can hold a number too large for a double. It reads as Infinity, which has no hash.
    await saveSession(JSON.stringify(B).replace('"expires":-1', '"expires":1e999'));

    expectScanned(await stop(), 'fake-account-b');
    expect(await receipt()).not.toHaveProperty('sessionHash');
    expectScanned(await stop(), 'fake-account-b');
  });

  it('keeps the hash in the receipt file, and out of every output', async () => {
    let printed = '';
    const hashes = [A, B].map((contents) => canonicalHash(contents));
    for (const contents of [B, A]) {
      await saveSession(contents);
      for (const host of ['claude', 'codex', 'cursor'] as const) printed += (await stop(host)).text;
      for (const args of [['check'], ['check', '--json'], ['check', '--self-check'], ['doctor'], ['doctor', '--json']]) {
        printed += (await h.run(h.project, args)).out;
      }
      if (contents === B) {
        // The file holds it, so the search below looks for the right value.
        expect((await receipt())['sessionHash']).toBe(hashes[1]);
        // A stored answer, a verified check, and the result document of one.
        expect(printed).toContain('Stored run record (exit 0, not re-scanned');
        expect(printed).toContain('"verdict": "verified"');
      }
    }

    expect(printed).toContain('The field has no name');
    for (const hash of hashes) {
      expect(printed).not.toContain(hash);
      expect(printed).not.toContain(hash.slice(0, 12));
    }
    expect(printed).not.toContain('sessionHash');
    expect(printed).not.toContain('fake-account');
  });
});
