/**
 * `usabl session` saves a credential, the signed-in storage state, below .usabl/session. When
 * .usabl or .usabl/session is a symbolic link that leads out of the project, the session is not
 * saved there: the command exits 2 before it opens a browser, names the link, and says what to do,
 * so nobody signs in for a session that cannot be saved. A link at the file itself is replaced,
 * never followed, as before. A folder link that stays inside works as a real folder does.
 *
 * The browser is a fake, as in session.test.ts.
 */
import { lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_STATE_PATH } from '../../src/deps/session.js';
import { runSession, type SessionBrowser, type SessionDeps } from '../../src/session/index.js';
import { testConfig } from '../helpers.js';
import { DANGLING, LEADS_OUT, NEXT_STEP, makeProjectLinks, type ProjectLinks } from '../support/project-links.js';

const SIGNED_IN = {
  cookies: [{ name: 'sid', value: 'SECRETPOISON', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }],
  origins: [],
};

const STAYS_INSIDE = 'usabl session writes only inside the folder it runs in';

interface Harness {
  deps: SessionDeps;
  printed: () => string;
  opened: string[];
}

function harness(cwd: string): Harness {
  const lines: string[] = [];
  const opened: string[] = [];
  const browser: SessionBrowser = {
    page: null,
    storageState: async () => SIGNED_IN,
    whenClosed: () => new Promise(() => {}),
    close: async () => {},
  };
  return {
    opened,
    printed: () => lines.join('\n'),
    deps: {
      cwd,
      configPath: 'usabl.config.json',
      loadConfig: async () => testConfig({ appBaseUrl: 'http://127.0.0.1:5173/' }),
      gitIgnoreState: async () => 'ignored',
      openBrowser: async (url) => {
        opened.push(url);
        return browser;
      },
      waitForConfirmation: async () => 'confirmed',
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
    },
  };
}

describe('usabl session with a symbolic link in the session path', () => {
  let h: ProjectLinks;

  beforeEach(async () => {
    h = await makeProjectLinks('usabl-session-links-');
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it.each([
    { folder: '.usabl', at: '.usabl' },
    { folder: '.usabl/session', at: '.usabl/session' },
  ])('refuses when $at is a link to a folder out of the project, before it opens a browser', async ({ at }) => {
    await h.put(h.outside, { 'keep.txt': 'keep\n' });
    await h.link(at, h.outside);
    const s = harness(h.project);

    const code = await runSession(s.deps);

    expect(await h.tree(h.outside)).toEqual({ 'keep.txt': 'keep\n' });
    expect(code).toBe(2);
    expect((await stat(h.outside)).mode & 0o777).not.toBe(0o700);
    expect(s.opened).toEqual([]);
    expect(s.printed()).toContain(`sits below ${at}, which is ${LEADS_OUT}`);
    expect(s.printed()).toContain(STAYS_INSIDE);
    expect(s.printed()).toContain(`Replace ${at} with a real folder inside this folder, ${NEXT_STEP}`);
    expect(s.printed()).not.toContain('SECRETPOISON');
  });

  it('refuses when .usabl is a link to a folder out of the project that does not exist', async () => {
    await h.link('.usabl', join(h.outside, 'gone'));
    const s = harness(h.project);

    const code = await runSession(s.deps);

    expect(await h.tree(h.outside)).toEqual({});
    expect(code).toBe(2);
    expect(s.opened).toEqual([]);
    expect(s.printed()).toContain(`sits below .usabl, which is ${DANGLING}`);
  });

  it('replaces a link at the session file that leads to an existing file out of the project, and never writes that file', async () => {
    await h.put(h.outside, { 'cookies.json': 'keep these bytes\n' });
    await h.link(SESSION_STATE_PATH, join(h.outside, 'cookies.json'));
    const s = harness(h.project);

    const code = await runSession(s.deps);

    expect(await h.tree(h.outside)).toEqual({ 'cookies.json': 'keep these bytes\n' });
    expect(code).toBe(0);
    const saved = await lstat(join(h.project, SESSION_STATE_PATH));
    expect(saved.isFile()).toBe(true);
    expect(saved.mode & 0o777).toBe(0o600);
  });

  it('replaces a link at the session file to a path out of the project that does not exist', async () => {
    await h.link(SESSION_STATE_PATH, join(h.outside, 'created.json'));
    const s = harness(h.project);

    const code = await runSession(s.deps);

    expect(await h.tree(h.outside)).toEqual({});
    expect(code).toBe(0);
    expect((await lstat(join(h.project, SESSION_STATE_PATH))).isFile()).toBe(true);
  });

  it('saves through a .usabl link that stays inside the project, at 0600 in a 0700 folder', async () => {
    await h.put(h.project, { 'cache/usabl/.keep': '' });
    await h.link('.usabl', join('cache', 'usabl'));
    const s = harness(h.project);

    expect(await runSession(s.deps)).toBe(0);

    const file = join(h.project, 'cache', 'usabl', 'session', 'storage-state.json');
    expect(JSON.parse((await h.tree(join(h.project, 'cache')))['usabl/session/storage-state.json'] ?? '{}')).toEqual(SIGNED_IN);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(h.project, 'cache', 'usabl', 'session'))).mode & 0o777).toBe(0o700);
    expect(s.printed()).toContain(`Saved the session to ${SESSION_STATE_PATH}.`);
    expect(await h.tree(h.outside)).toEqual({});
  });

  it('in a tree with no links saves the session as before', async () => {
    const s = harness(h.project);
    expect(await runSession(s.deps)).toBe(0);
    expect(JSON.parse((await h.tree(h.project))[SESSION_STATE_PATH] ?? '{}')).toEqual(SIGNED_IN);
    expect(s.opened).toEqual(['http://127.0.0.1:5173']);
    expect(s.printed()).not.toContain('symbolic link');
  });
});
