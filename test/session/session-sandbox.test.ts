/**
 * The browser `usabl session` opens follows the sandbox rules of a scan. It asks for Chromium's sandbox
 * by name. When this system cannot start the sandbox, browserSandbox decides: "auto" starts the browser
 * without it and says so before the app opens, and "require" opens nothing and saves nothing.
 *
 * The launcher is a stand-in that writes down what usabl does and in which order. The real browser's
 * command line is read in test/session/session-login.integration.test.ts.
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import type { BrowserSandboxPolicy } from '../../src/contracts/index.js';
import { openSessionBrowser, runSession, type SessionLaunch } from '../../src/session/index.js';
import { parseConfigText } from '../../src/intake/load-config.js';
import { testConfig } from '../helpers.js';

const APP = 'http://127.0.0.1:5173';
const NO_SANDBOX = 'browserType.launch: Target page, context or browser has been closed\n[err] No usable sandbox! Update your kernel.';
const NOT_INSTALLED = "browserType.launch: Executable doesn't exist at /home/someone/chrome";
const TODAYS_MESSAGE = /^usabl session could not open a browser window\. It needs a desktop session/u;

describe('the sandbox of the browser usabl session opens', () => {
  let cwd: string;
  // What happened, in order: each launch, each page opened, and each line printed.
  let events: string[];

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'usabl-session-sandbox-'));
    events = [];
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  function browser(): Browser {
    const page = {
      on: () => undefined,
      goto: async (url: string) => {
        events.push(`open ${url}`);
      },
    };
    const context = {
      on: () => undefined,
      newPage: async () => page,
      pages: () => [page],
      storageState: async () => ({ cookies: [{ name: 'sid', value: 'SECRETPOISON' }], origins: [] }),
    };
    return { on: () => undefined, newContext: async () => context, close: async () => undefined } as unknown as Browser;
  }

  // Launches a browser, or fails with the message given for a launch with or without the sandbox.
  function launcher(fails: { with?: string; without?: string } = {}): (launch: SessionLaunch) => Promise<Browser> {
    return async (launch) => {
      events.push(`launch ${JSON.stringify(launch)}`);
      const message = launch.chromiumSandbox ? fails.with : fails.without;
      if (message !== undefined) throw new Error(message);
      return browser();
    };
  }

  async function session(launch: (launch: SessionLaunch) => Promise<Browser>, browserSandbox?: BrowserSandboxPolicy): Promise<number> {
    return runSession({
      cwd,
      configPath: 'usabl.config.json',
      // The policy goes through the real config reader, as the text of a config file.
      loadConfig: async () => parseConfigText(JSON.stringify({ ...testConfig({ appBaseUrl: APP }), browserSandbox })),
      gitIgnoreState: async () => 'ignored',
      openBrowser: (url, options) => openSessionBrowser(url, { ...options, launch }),
      waitForConfirmation: async () => 'confirmed',
      out: (line) => events.push(`out ${line}`),
      err: (line) => events.push(`err ${line}`),
    });
  }

  const launches = (): string[] => events.filter((event) => event.startsWith('launch '));
  const errors = (): string[] => events.filter((event) => event.startsWith('err '));
  const WITH = 'launch {"headless":false,"chromiumSandbox":true}';
  const WITHOUT = 'launch {"headless":false,"chromiumSandbox":false}';

  it.each([undefined, 'auto', 'require'] as const)('asks for the sandbox by name when browserSandbox is %s', async (policy) => {
    expect(await session(launcher(), policy)).toBe(0);

    expect(launches()).toEqual([WITH]);
    expect(errors()).toEqual([]);
    expect(events).toContain(`open ${APP}`);
  });

  it.each([undefined, 'auto'] as const)('says that the sandbox is off before the app opens when browserSandbox is %s', async (policy) => {
    expect(await session(launcher({ with: NO_SANDBOX }), policy)).toBe(0);

    expect(launches()).toEqual([WITH, WITHOUT]);
    expect(errors()).toHaveLength(1);
    const warning = errors()[0]!;
    expect(warning).toContain('usabl: warning: Chromium could not start its sandbox on this system, so this browser runs without it.');
    expect(warning).toContain('usabl doctor');
    expect(events.indexOf(warning)).toBeLessThan(events.indexOf(`open ${APP}`));
  });

  it('opens no page and saves nothing when browserSandbox is require, and exits 4', async () => {
    expect(await session(launcher({ with: NO_SANDBOX }), 'require')).toBe(4);

    expect(launches()).toEqual([WITH]);
    expect(events.filter((event) => event.startsWith('open '))).toEqual([]);
    expect(await readdir(cwd)).toEqual([]);
    expect(errors()).toHaveLength(1);
    const refusal = errors()[0]!;
    expect(refusal).toContain('no browser was opened and no session was saved');
    expect(refusal).toContain('browserSandbox to "require"');
    expect(refusal).toContain('usabl doctor');
    expect(refusal).not.toContain('scan');
  });

  it.each(['auto', 'require'] as const)('does not try again after another launch failure when browserSandbox is %s', async (policy) => {
    await expect(session(launcher({ with: NOT_INSTALLED }), policy)).rejects.toThrow(TODAYS_MESSAGE);

    expect(launches()).toEqual([WITH]);
    expect(errors()).toEqual([]);
    expect(await readdir(cwd)).toEqual([]);
  });

  it('gives the same message when the launch without the sandbox fails too', async () => {
    await expect(session(launcher({ with: NO_SANDBOX, without: 'Missing X server or $DISPLAY' }), 'auto')).rejects.toThrow(TODAYS_MESSAGE);

    expect(launches()).toEqual([WITH, WITHOUT]);
    expect(events.filter((event) => event.startsWith('open '))).toEqual([]);
  });
});
