/**
 * `usabl session` then `usabl check` on an app with a real login, end to end.
 *
 * The app is a small local server: a sign-in form that sets a session cookie after a form post,
 * and an orders screen that redirects to the form without that cookie. The orders screen has one
 * known accessibility barrier, a button with no name, that the sign-in page does not have. So a
 * finding on it proves the scan ran signed in.
 *
 * The session is captured through the real browser path with the person replaced by code: the test
 * fills the form and confirms. Everything after that is the real CLI: check reads the saved file
 * from the repository, and doctor reads its git state and mode from the real repository and disk.
 *
 * The cookie value is low entropy on purpose (SECRETPOISON), because CI scans the whole history for
 * secrets. It is also the string every assertion looks for in the output, and must never find.
 *
 * Gated behind USABL_INTEGRATION=1 like the other browser tests, because it launches Chromium.
 */
import { execFile } from 'node:child_process';
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { chromium, type Page } from 'playwright';
import { main } from '../../src/cli.js';
import { gitIgnoreState, SESSION_STATE_PATH } from '../../src/deps/session.js';
import { openSessionBrowser, runSession, type SessionBrowser } from '../../src/session/index.js';
import { loadConfig } from '../../src/cli.js';

const execFileAsync = promisify(execFile);
const COOKIE = 'sid=SECRETPOISON';

const SIGN_IN = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Sign in</title></head>
<body><main><h1>Sign in</h1>
<form method="post" action="/login">
  <label for="user">User name</label><input id="user" name="user" autocomplete="username">
  <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password">
  <button type="submit">Sign in</button>
</form></main></body></html>`;

const ORDERS = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Orders</title></head>
<body><main><h1>Orders</h1>
<table id="orders"><caption>Open orders</caption><thead><tr><th scope="col">Order</th></tr></thead><tbody><tr><td>1001</td></tr></tbody></table>
<button type="button" class="icon-only"></button>
</main></body></html>`;

function startApp(): Promise<Server> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const signedIn = (req.headers.cookie ?? '').split(/;\s*/).includes(COOKIE);
    if (req.method === 'POST' && url.pathname === '/login') {
      req.resume();
      req.on('end', () => {
        res.writeHead(303, { location: '/orders', 'set-cookie': `${COOKIE}; Path=/; HttpOnly; SameSite=Lax` });
        res.end();
      });
      return;
    }
    if (url.pathname === '/login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(SIGN_IN);
      return;
    }
    if (url.pathname === '/' || url.pathname === '/orders') {
      if (!signedIn) {
        res.writeHead(302, { location: '/login' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(ORDERS);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd });
}

interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

describe.skipIf(process.env.USABL_INTEGRATION !== '1')('usabl session on an app with a login', { timeout: 180_000 }, () => {
  let app: Server;
  let base: string;
  let repo: string;
  let originalCwd: string;
  let stdout: string[];
  let stderr: string[];

  beforeAll(async () => {
    app = await startApp();
    base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    repo = await mkdtemp(join(tmpdir(), 'usabl-session-login-'));
    await mkdir(join(repo, 'src'));
    await writeFile(join(repo, '.gitignore'), '.usabl/\n');
    await writeFile(join(repo, 'src', 'App.tsx'), "import { Orders } from './Orders'\nexport const App = () => <Orders />\n");
    await writeFile(join(repo, 'src', 'Orders.tsx'), 'export const Orders = () => <main />\n');
    await writeFile(
      join(repo, 'usabl.config.json'),
      `${JSON.stringify(
        {
          appBaseUrl: base,
          uiFileGlobs: ['src/**'],
          discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
          surfaces: [{ id: 'orders', url: `${base}/orders`, files: ['src/Orders.tsx'], reachedWhen: '#orders' }],
          guardedPaths: [],
        },
        null,
        2,
      )}\n`,
    );
    await git(repo, 'init', '--quiet');
    await git(repo, 'config', 'user.name', 'usabl test');
    await git(repo, 'config', 'user.email', 'test@usabl.invalid');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '--quiet', '-m', 'seed');
    // The change under check touches the orders screen.
    await appendFile(join(repo, 'src', 'Orders.tsx'), '// changed\n');
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => app.close(() => resolve()));
    await rm(repo, { recursive: true, force: true });
  });

  beforeEach(() => {
    // These cases are local runs. A CI runner sets CI, and a run in CI never loads the saved file.
    vi.stubEnv('CI', undefined);
    originalCwd = process.cwd();
    process.chdir(repo);
    stdout = [];
    stderr = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
  });

  async function cli(argv: string[]): Promise<Captured> {
    stdout.length = 0;
    stderr.length = 0;
    const code = await main(argv);
    return { code, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  // A person, replaced by code: sign in through the form, wait for the signed-in screen, confirm.
  async function signIn(browser: SessionBrowser): Promise<'confirmed'> {
    const page = browser.page as Page;
    await page.goto(`${base}/login`);
    await page.fill('#user', 'ada');
    await page.fill('#password', 'not-a-real-password');
    await page.click('button[type="submit"]');
    await page.waitForSelector('#orders');
    return 'confirmed';
  }

  it('scans the signed-in screen after usabl session, and the sign-in page before it', async () => {
    // Before: no session, so the scan lands on the sign-in page and the screen is a gap.
    const before = await cli(['check', '--json']);
    const signedOut = JSON.parse(before.stdout) as { findings: Array<{ rule: string }>; coverage: { gaps: Array<{ screenId?: string }> } };
    expect(signedOut.findings.some((finding) => finding.rule === 'button-name')).toBe(false);
    expect(signedOut.coverage.gaps.length).toBeGreaterThan(0);

    const lines: string[] = [];
    const saved = await runSession({
      cwd: repo,
      configPath: 'usabl.config.json',
      loadConfig: (path) => loadConfig(path, () => {}),
      gitIgnoreState,
      openBrowser: (url, options) => openSessionBrowser(url, { ...options, headless: true }),
      waitForConfirmation: signIn,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
    });
    expect(saved, lines.join('\n')).toBe(0);
    expect((await stat(join(repo, SESSION_STATE_PATH))).mode & 0o777).toBe(0o600);
    expect((await stat(join(repo, '.usabl', 'session'))).mode & 0o777).toBe(0o700);
    expect(await readFile(join(repo, SESSION_STATE_PATH), 'utf8')).toContain('SECRETPOISON');
    expect(lines.join('\n')).not.toContain('SECRETPOISON');

    // After: check finds the saved session itself and scans the orders screen signed in.
    const after = await cli(['check', '--json']);
    const signedIn = JSON.parse(after.stdout) as {
      findings: Array<{ rule: string; screenId: string }>;
      coverage: { gaps: unknown[] };
    };
    expect(signedIn.findings.some((finding) => finding.rule === 'button-name' && finding.screenId === 'orders')).toBe(true);
    expect(signedIn.coverage.gaps).toEqual([]);
    for (const run of [before, after]) {
      expect(run.stdout + run.stderr).not.toContain('SECRETPOISON');
    }

    // Doctor on the same repository: ignored, owner-only, live.
    const healthy = await cli(['doctor']);
    expect(healthy.stdout).toMatch(/\[wired\] authenticated session/);
    expect(healthy.stdout).not.toContain('SECRETPOISON');
  });

  it('doctor flags the session file once it has mode 0644', async () => {
    await chmod(join(repo, SESSION_STATE_PATH), 0o644);
    try {
      const report = await cli(['doctor']);
      expect(report.stdout).toMatch(/\[drifted\] authenticated session/);
      expect(report.stdout).toContain(`chmod 600 ${SESSION_STATE_PATH}`);
      expect(report.stdout).not.toContain('SECRETPOISON');
    } finally {
      await chmod(join(repo, SESSION_STATE_PATH), 0o600);
    }
  });

  it('doctor flags the session file once git would commit it, and check refuses to use it', async () => {
    await writeFile(join(repo, '.gitignore'), '');
    try {
      const report = await cli(['doctor']);
      expect(report.stdout).toMatch(/\[drifted\] authenticated session/);
      expect(report.stdout).toContain('.usabl/');
      expect(report.stdout).toContain('.gitignore');

      await expect(main(['check', '--json'])).rejects.toThrow(/git does not ignore/);
      expect(stdout.join('') + stderr.join('')).not.toContain('SECRETPOISON');
    } finally {
      await writeFile(join(repo, '.gitignore'), '.usabl/\n');
    }
  });
});

/**
 * The command line of each browser this test process started, as one text. Playwright starts the browser
 * as a direct child and talks to it over a pipe. Chromium can rewrite its own command line into one text
 * with spaces, so a test looks for a flag in the text and never for one exact entry. Linux only: it
 * reads /proc.
 */
async function browserCommandLines(): Promise<string[]> {
  const lines: string[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const status = await readFile(`/proc/${entry}/stat`, 'utf8');
      // The parent id is the second field after the command name, which ends at the last ')'.
      if (Number(status.slice(status.lastIndexOf(')') + 2).split(' ')[1]) !== process.pid) continue;
      const line = await readFile(`/proc/${entry}/cmdline`, 'utf8');
      if (line.includes('--remote-debugging-pipe')) lines.push(line);
    } catch {
      // A process that ended while this read ran is not one of ours any more.
      continue;
    }
  }
  return lines;
}

describe.skipIf(process.env.USABL_INTEGRATION !== '1' || process.platform !== 'linux')(
  'the sandbox of the running browser usabl session opened',
  { timeout: 60_000 },
  () => {
    let app: Server;
    let base: string;

    beforeAll(async () => {
      app = await startApp();
      base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => app.close(() => resolve()));
    });

    it('has no --no-sandbox on its command line', async () => {
      const warnings: string[] = [];
      const browser = await openSessionBrowser(base, { browserSandbox: 'require', warn: (line) => warnings.push(line), headless: true });
      try {
        const lines = await browserCommandLines();
        expect(lines).toHaveLength(1);
        expect(lines[0]).not.toContain('--no-sandbox');
        expect(warnings).toEqual([]);
      } finally {
        await browser.close();
      }
    });

    // The control: the same read finds the flag on a browser that runs without the sandbox.
    it('shows --no-sandbox when the system could not start the sandbox', async () => {
      const warnings: string[] = [];
      const browser = await openSessionBrowser(base, {
        browserSandbox: 'auto',
        warn: (line) => warnings.push(line),
        headless: true,
        launch: async (launch) => {
          if (launch.chromiumSandbox) throw new Error('No usable sandbox!');
          return chromium.launch(launch);
        },
      });
      try {
        const lines = await browserCommandLines();
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('--no-sandbox');
        expect(warnings).toHaveLength(1);
      } finally {
        await browser.close();
      }
    });
  },
);

// The pull request gate runs the code under review (npm run dev) before the trusted judge scans it,
// so that code can write the saved session file and its own .gitignore can ignore it. The judge
// must scan signed out, not in a state the pull request chose.
describe.skipIf(process.env.USABL_INTEGRATION !== '1')('the CI gate and a saved session the pull request wrote', { timeout: 180_000 }, () => {
  let app: Server;
  let repo: string;
  let originalCwd: string;
  let stdout: string[];
  let stderr: string[];

  beforeAll(async () => {
    app = await startApp();
    const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    repo = await mkdtemp(join(tmpdir(), 'usabl-session-ci-'));
    await mkdir(join(repo, 'src'));
    await writeFile(join(repo, 'src', 'App.tsx'), "import { Orders } from './Orders'\nexport const App = () => <Orders />\n");
    await writeFile(join(repo, 'src', 'Orders.tsx'), 'export const Orders = () => <main />\n');
    await writeFile(
      join(repo, 'usabl.config.json'),
      `${JSON.stringify(
        {
          appBaseUrl: base,
          uiFileGlobs: ['src/**'],
          discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
          surfaces: [{ id: 'orders', url: `${base}/orders`, files: ['src/Orders.tsx'], reachedWhen: '#orders' }],
          guardedPaths: [],
        },
        null,
        2,
      )}\n`,
    );
    await git(repo, 'init', '--quiet', '--initial-branch=main');
    await git(repo, 'config', 'user.name', 'usabl test');
    await git(repo, 'config', 'user.email', 'test@usabl.invalid');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '--quiet', '-m', 'base');
    // The pull request ignores usabl's folder and changes the orders screen.
    await git(repo, 'checkout', '--quiet', '-b', 'pr');
    await writeFile(join(repo, '.gitignore'), '.usabl/\n');
    await appendFile(join(repo, 'src', 'Orders.tsx'), '// changed\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '--quiet', '-m', 'pr');
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => app.close(() => resolve()));
    await rm(repo, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.stubEnv('CI', 'true');
    vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request');
    vi.stubEnv('USABL_STORAGE_STATE', undefined);
    originalCwd = process.cwd();
    process.chdir(repo);
    stdout = [];
    stderr = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
  });

  async function gate(): Promise<Captured> {
    stdout.length = 0;
    stderr.length = 0;
    const code = await main(['check', '--ci', '--trusted-ref', 'main', '--json']);
    return { code, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  interface Verdict {
    verdict: string;
    findings: Array<{ rule: string; screenId: string }>;
    coverage: { gaps: Array<{ reason: string }> };
  }

  it('scans signed out whether or not the pull request wrote a saved session, and says why', async () => {
    const without = await gate();
    const signedOut = JSON.parse(without.stdout) as Verdict;
    expect(without.code).toBe(3);
    expect(signedOut.verdict).toBe('not_covered');
    expect(signedOut.coverage.gaps.some((gap) => /sign-in page/.test(gap.reason))).toBe(true);
    expect(without.stderr).not.toMatch(/saved session/);

    await mkdir(join(repo, '.usabl', 'session'), { recursive: true, mode: 0o700 });
    await writeFile(
      join(repo, SESSION_STATE_PATH),
      JSON.stringify({
        cookies: [{ name: 'sid', value: 'SECRETPOISON', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }],
        origins: [],
      }),
      { mode: 0o600 },
    );
    expect(await gitIgnoreState(repo, SESSION_STATE_PATH)).toBe('ignored');

    const withFile = await gate();
    const stillSignedOut = JSON.parse(withFile.stdout) as Verdict;
    expect(withFile.code).toBe(3);
    expect(stillSignedOut.verdict).toBe('not_covered');
    expect(stillSignedOut.findings.some((finding) => finding.rule === 'button-name')).toBe(false);
    expect(stillSignedOut.coverage.gaps.some((gap) => /sign-in page/.test(gap.reason))).toBe(true);
    expect(withFile.stderr.match(/saved session/g)).toHaveLength(1);
    for (const run of [without, withFile]) {
      expect(run.stdout + run.stderr).not.toContain('SECRETPOISON');
    }
  });
});

// A small app with a sign-in form and the orders screen at one address.
describe.skipIf(process.env.USABL_INTEGRATION !== '1')('a session file in the repository that USABL_STORAGE_STATE names', { timeout: 180_000 }, () => {
  const FILE = 'auth/state.json';
  let app: Server;
  let repo: string;
  let originalCwd: string;

  beforeAll(async () => {
    app = createServer((req, res) => {
      const signedIn = (req.headers.cookie ?? '').split(/;\s*/).includes(COOKIE);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(signedIn ? ORDERS : SIGN_IN.replace(/ {2}<label for="password">.*\n/u, ''));
    });
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    repo = await mkdtemp(join(tmpdir(), 'usabl-session-variable-'));
    await mkdir(join(repo, 'src'));
    await writeFile(join(repo, '.gitignore'), '.usabl/\nauth/\n');
    await writeFile(join(repo, 'src', 'App.tsx'), "import { Orders } from './Orders'\nexport const App = () => <Orders />\n");
    await writeFile(join(repo, 'src', 'Orders.tsx'), 'export const Orders = () => <main />\n');
    await writeFile(
      join(repo, 'usabl.config.json'),
      `${JSON.stringify({
        appBaseUrl: base,
        uiFileGlobs: ['src/**'],
        discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
        surfaces: [{ id: 'orders', url: `${base}/orders`, files: ['src/Orders.tsx'] }],
        guardedPaths: [],
      })}\n`,
    );
    await git(repo, 'init', '--quiet', '--initial-branch=main');
    await git(repo, 'config', 'user.name', 'usabl test');
    await git(repo, 'config', 'user.email', 'test@usabl.invalid');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '--quiet', '-m', 'base');
    await git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
    await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    // The branch tracks a session file at the path the variable names.
    await git(repo, 'checkout', '--quiet', '-b', 'change');
    await mkdir(join(repo, 'auth'));
    await writeFile(join(repo, FILE), '{"cookies":[],"origins":[]}\n');
    await git(repo, 'add', '--force', '.');
    await git(repo, 'commit', '--quiet', '-m', 'change');
    await git(repo, 'checkout', '--quiet', 'main');
    await mkdir(join(repo, 'auth'), { recursive: true });
    await writeFile(
      join(repo, FILE),
      JSON.stringify({
        cookies: [{ name: 'sid', value: 'SECRETPOISON', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }],
        origins: [],
      }),
      { mode: 0o600 },
    );
    await appendFile(join(repo, 'src', 'Orders.tsx'), '// changed\n');
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => app.close(() => resolve()));
    await rm(repo, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.stubEnv('CI', undefined);
    vi.stubEnv('USABL_STORAGE_STATE', join(repo, FILE));
    originalCwd = process.cwd();
    process.chdir(repo);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
  });

  it('signs in with a file git does not track, and refuses a tracked one the trusted branch does not hold', async () => {
    const printed: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      printed.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    expect(await main(['check'])).toBe(1);
    expect(printed.join('')).toContain('button-name');

    await git(repo, 'checkout', '--quiet', 'change');
    printed.length = 0;
    const outcome = await main(['check']).then(
      (code) => `exit ${String(code)}: ${printed.join('')}`,
      (error: unknown) => (error as Error).message,
    );

    expect(outcome).toContain('usabl will not use the session file USABL_STORAGE_STATE names');
    expect(outcome).not.toContain('SECRETPOISON');
  });
});
