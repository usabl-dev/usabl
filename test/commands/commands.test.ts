import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runBaselineCommand } from '../../src/commands/baseline.js';
import { runCheckCommand } from '../../src/commands/check.js';
import { runInitCommand } from '../../src/commands/init.js';
import { runInstallCommand } from '../../src/commands/install.js';
import { runSessionCommand } from '../../src/commands/session.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { SESSION_STATE_PATH } from '../../src/deps/session.js';
import * as browser from '../../src/install/browser.js';
import { OVERLAY_DRAFT } from '../../src/install/overlay.js';
import * as session from '../../src/session/index.js';
import { parseCliArgs } from '../../src/surfaces/cli.js';
import { UNTRUSTED_FRAME_END, UNTRUSTED_FRAME_START } from '../../src/surfaces/scrub.js';
import { makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { BASE_CONFIG, git } from '../support/real-stop-hook.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const close = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('../../src/deps/build.js', async (original) => ({
  ...await original<typeof import('../../src/deps/build.js')>(),
  buildDeps: async () => {
    const deps = makeFakeDeps();
    return { ...deps, git: makeGitReader(), fs: makeFsGlob(), browser: { ...deps.browser, close } };
  },
}));

const configPath = 'usabl.config.json';
const baseline = { configPath, trustedRef: null, partial: false };
const init = { docs: false, force: false };
const missing = 'usabl: usabl.config.json not found. Run "usabl init" to draft it, or pass --config <path>.\n';

describe('whole commands', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;

  beforeEach(async () => {
    h = await makeProjectLinks('usabl-command-');
    process.chdir(h.project);
    close.mockClear();
  });

  afterEach(async () => h.cleanup());

  async function project() {
    git(h.project, 'init', '-q', '-b', 'main');
    await h.put(h.project, {
      '.gitignore': '.usabl/\n',
      [configPath]: JSON.stringify(BASE_CONFIG),
      'src/App.tsx': 'export const App = 1;\n',
    });
    git(h.project, 'add', '-A');
    git(h.project, 'commit', '-qm', 'initial');
  }

  it('checks both draft paths before it writes the first one', async () => {
    await h.put(h.project, {
      'src/App.tsx': "import { Home } from './Home';\nexport const App = () => <Routes><Route path=\"/home\" element={<Home />} /></Routes>;",
      'src/Home.tsx': 'export const Home = () => <main />;',
    });
    await h.link('usabl.routes.json', h.outside);
    // Force skips the overwrite check, so only the path check can prevent a partial write.
    const result = await runInitCommand({ ...init, force: true });
    expect(result).toMatchObject({
      exitCode: 2, written: [], stdout: '',
      stderr: 'usabl: usabl.routes.json is a symbolic link that leads out of this folder. usabl init writes only inside the folder it runs in, so it stopped and wrote nothing through this path. Replace usabl.routes.json with a real file inside this folder, then run the command again.\n',
    });
    expect(await h.tree(h.outside)).toEqual({});
    expect(Object.keys(await h.tree(h.project))).not.toContain(configPath);
  });

  it('reports actual drafts and keeps an overwrite refusal on stdout', async () => {
    await h.put(h.project, { 'src/App.tsx': 'export const App = 1;' });
    const first = await runInitCommand(init);
    expect(first).toMatchObject({ exitCode: 0, written: [configPath], stderr: '', result: { ok: true } });
    const bytes = await readFile(configPath, 'utf8');
    const again = await runInitCommand(init);
    expect(again).toMatchObject({ exitCode: 2, written: [], stderr: '', result: { refused: [configPath] } });
    expect(again.stdout).toMatch(/^Refusing to overwrite usabl\.config\.json without --force\.\n/);
    expect(await readFile(configPath, 'utf8')).toBe(bytes);
  });

  it('keeps the docs no-op separate from an app draft', async () => {
    expect(await runInitCommand({ ...init, docs: true })).toMatchObject({
      exitCode: 0, written: [], stderr: '',
      stdout: 'No supported docs format detected (looked for a Pantheon titles/*/master.adoc or an AsciiBinder _topic_maps/_topic_map.yml). Nothing written.\n',
    });
  });

  it('refuses a bad date before reading config or starting a scan', async () => {
    expect(await runBaselineCommand({ ...baseline, due: 'invalid' })).toMatchObject({
      exitCode: 2, stdout: '', written: [],
      stderr: 'usabl: --due must be a date such as 2027-03-01, or an ISO-8601 UTC timestamp such as 2027-03-01T00:00:00.000Z. Nothing was scanned or written.\n',
    });
    expect(close).not.toHaveBeenCalled();
  });

  it('writes exactly the measured floor and closes the browser', async () => {
    await project();
    expect(await runBaselineCommand(baseline)).toMatchObject({
      exitCode: 0, written: ['.usabl-evidence.json'], stderr: '', result: { wrote: true, entryCount: 0 },
      stdout: 'wrote 0 floor entries to .usabl-evidence.json.\ndraft only: review and merge this working-tree diff.\nafter merge, matching findings carry; a new identity, or more barriers at a recorded one, gates.\nscanned twice: both scans found the same barriers.\n',
    });
    expect(await readFile('.usabl-evidence.json', 'utf8')).toBe('{\n  "version": 3,\n  "entries": []\n}\n');
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(['baseline', 'check'])('captures the %s config warning without printing it', async (name) => {
    await project();
    await writeFile(configPath, JSON.stringify({ ...BASE_CONFIG, appBaseUrl: BASE_CONFIG.appBaseUrl + '?view=' + name }));
    const result = name === 'baseline' ? await runBaselineCommand(baseline) : await runCheckCommand(parseCliArgs(['check']));
    expect(result.stderr).toContain('appBaseUrl');
    expect(result.stderr).toContain('query');
    expect(result.stderr).not.toContain('?view=');
    expect(process.stderr.write).not.toHaveBeenCalled();
    expect(process.stdout.write).not.toHaveBeenCalled();
  });

  it('captures a baseline link refusal before scanning', async () => {
    await project();
    await h.link('.usabl-evidence.json', h.outside);
    const result = await runBaselineCommand(baseline);
    expect(result).toMatchObject({ exitCode: 2, written: [], result: null, stdout: '' });
    expect(result.stderr).toContain('.usabl-evidence.json is a symbolic link that leads out');
    expect(close).not.toHaveBeenCalled();
    expect(process.stderr.write).not.toHaveBeenCalled();
    expect(await h.tree(h.outside)).toEqual({});
  });

  it('clears the check result and scrubs the error if closing the browser fails', async () => {
    await project();
    await writeFile('src/App.tsx', 'export const App = 2;\n');
    close.mockRejectedValueOnce(new Error('close failed at https://demo:private@proxy.invalid/path?view=private'));
    const stderr = vi.fn();
    const result = await runCheckCommand(parseCliArgs(['check']), { stderr });
    expect(result).toMatchObject({ exitCode: 4, result: null, written: ['.usabl/receipt.json'] });
    expect(result.stdout).toContain('No new accessibility barriers found by automated checks.');
    expect(result.stderr).toContain('close failed');
    expect(result.stderr).not.toContain('private');
    expect(stderr).toHaveBeenCalledWith(result.stderr);
    expect(process.stderr.write).not.toHaveBeenCalled();
  });

  it('refuses an unknown install target without writing workflows', async () => {
    const result = await runInstallCommand({ configPath, installTarget: 'unknown' as never });
    expect(result).toMatchObject({ exitCode: 2, written: [], stdout: '', result: null });
    expect(result.stderr).toContain('target');
    expect(await h.tree(h.project)).toEqual({});
  });

  it('captures browser install output and scrubs split credentials before forwarding it', async () => {
    const entry = pathToFileURL(join(h.project, 'cli.js')).href;
    await h.put(h.project, {
      'node_modules/playwright/package.json': '{"name":"playwright"}',
      'node_modules/playwright/cli.js': `
        process.stdout.write('Download https://demo:pri');
        process.stderr.write('Retry token=private');
        setTimeout(() => process.stdout.write('vate@proxy.invalid/file?view=private\\n'), 50);
      `,
    });
    const install = browser.installChromium;
    vi.spyOn(browser, 'installChromium').mockImplementation((_, output) => install(entry, output));
    const stdout = vi.fn();
    const stderr = vi.fn();
    const result = await runInstallCommand({ configPath, installTarget: 'browser' }, { stdout, stderr });
    expect(result).toMatchObject({ exitCode: 0, written: [], result: null });
    expect(result.stdout).toContain('Download');
    expect(result.stderr).toContain('Retry');
    expect(result.stdout + result.stderr).not.toMatch(/demo:pri|vate@|private/);
    expect(stdout.mock.calls.flat().join('')).toBe(result.stdout);
    expect(stderr.mock.calls.flat().join('')).toBe(result.stderr);
    expect(process.stdout.write).not.toHaveBeenCalled();
    expect(process.stderr.write).not.toHaveBeenCalled();
  });

  it('keeps installer output and writes separate from a repeat install', async () => {
    await writeFile('package.json', '{"scripts":{"dev":"vite"}}');
    const opts = { configPath, installTarget: 'overlay' } as const;
    expect(await runInstallCommand(opts)).toMatchObject({
      exitCode: 0, written: ['vite.config.ts'], stderr: '', result: { action: 'written' },
      stdout: 'Wrote vite.config.ts with the usabl overlay plugin. Review this draft before you merge it.\n',
    });
    expect(await readFile('vite.config.ts', 'utf8')).toBe(OVERLAY_DRAFT);
    expect(await runInstallCommand(opts)).toMatchObject({
      exitCode: 0, written: [], stderr: '', result: { action: 'already-wired' },
      stdout: 'vite.config.ts already wires the usabl overlay plugin. No change.\n',
    });
  });

  it('reports a completed write even when the next skill path is refused', async () => {
    const first = '.agents/skills/usabl-check/SKILL.md';
    await h.link('.agents/skills/usabl-fix/SKILL.md', h.outside);
    const result = await runInstallCommand({ configPath, installTarget: 'codex-skill' });
    expect(result).toMatchObject({ exitCode: 2, stdout: '', written: [first], result: { action: 'refused' } });
    expect(result.stderr).toContain('Before it stopped, usabl install wrote ' + first);
    expect(await readFile(first, 'utf8')).not.toBe('');
    expect(await h.tree(h.outside)).toEqual({});
  });

  it('streams the sign-in prompt before waiting and checks ignore rules again', async () => {
    await project();
    let stdout = '';
    vi.spyOn(session, 'openSessionBrowser').mockResolvedValue({
      page: {}, storageState: async () => ({ cookies: [{}] }), whenClosed: async () => 'last-page-closed', close,
    });
    vi.spyOn(session, 'waitForPerson').mockImplementation(async () => {
      expect(stdout).toContain('press Enter here');
      await writeFile('.gitignore', '');
      return 'confirmed';
    });
    const result = await runSessionCommand({ configPath }, { stdout: (text) => { stdout += text; } });
    expect(stdout).toContain('Opening a browser at http://127.0.0.1:5173.');
    expect(result).toMatchObject({ exitCode: 2, stdout, written: [] });
    expect(result.stderr).toContain('nothing was saved. git does not ignore ' + SESSION_STATE_PATH);
    expect(close).toHaveBeenCalledOnce();
    await expect(readFile(SESSION_STATE_PATH)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports the saved session path without exposing the state', async () => {
    await project();
    const state = { cookies: [], origins: [{ localStorage: [{ name: 'demo', value: 'private fixture' }] }] };
    vi.spyOn(session, 'openSessionBrowser').mockResolvedValue({
      page: {}, storageState: async () => state, whenClosed: async () => 'last-page-closed', close,
    });
    vi.spyOn(session, 'waitForPerson').mockResolvedValue('confirmed');
    const saved = await runSessionCommand({ configPath });
    expect(saved).toMatchObject({ exitCode: 0, stderr: '', written: [SESSION_STATE_PATH], result: { saved: true } });
    expect(JSON.stringify(saved)).not.toContain('private fixture');
    expect(await readFile(SESSION_STATE_PATH, 'utf8')).toBe(JSON.stringify(state, null, 2) + '\n');
    expect(close).toHaveBeenCalledOnce();
  });

  it('uses the supplied session confirmation without reading the terminal', async () => {
    await project();
    const opened = { page: {}, storageState: vi.fn(), whenClosed: vi.fn(), close };
    vi.spyOn(session, 'openSessionBrowser').mockResolvedValue(opened);
    const terminal = vi.spyOn(session, 'waitForPerson').mockResolvedValue('confirmed');
    const confirm = vi.fn(async () => 'browser-closed' as const);
    const result = await runSessionCommand({ configPath, confirm });
    expect(confirm).toHaveBeenCalledWith(opened);
    expect(terminal).not.toHaveBeenCalled();
    expect(opened.storageState).not.toHaveBeenCalled();
    expect(result).toMatchObject({ exitCode: 2, written: [], result: { saved: false } });
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([0, 4])('restores the subfolder after a branch check with exit %i', async (exitCode) => {
    await project();
    git(h.project, 'update-ref', 'refs/remotes/origin/main', 'main');
    git(h.project, 'symbolic-ref', 'refs/remotes/origin/HEAD', exitCode === 0 ? 'refs/remotes/origin/main' : 'refs/remotes/origin/gone');
    git(h.project, 'switch', '-q', '-c', 'feature');
    const start = join(h.project, 'src');
    process.chdir(start);
    await writeFile('App.tsx', 'export const App = 2;\n');
    const opts = { ...parseCliArgs(['check']), branchScope: true, configPath: '../usabl.config.json' };
    for (let attempt = 0; attempt < 2; attempt++) {
      const checked = await runCheckCommand(opts);
      expect(checked.exitCode).toBe(exitCode);
      expect(process.cwd()).toBe(start);
      expect(checked.baseDir).toBe(h.project);
      if (exitCode === 0) {
        expect(checked.written).toEqual(['.usabl/receipt.json']);
        await expect(readFile(join(checked.baseDir, checked.written[0]!), 'utf8')).resolves.toContain('baseRevision');
      } else {
        expect(checked.stderr).toContain('this clone has no commit for it');
        expect(checked.stderr).toContain(UNTRUSTED_FRAME_START + '\ntrusted branch: origin/gone\n');
        expect(checked.stderr).toContain('\n' + UNTRUSTED_FRAME_END + '\n');
        expect(checked.written).toEqual([]);
      }
    }
    await writeFile('package.json', '{"scripts":{"dev":"vite"}}');
    const installed = await runInstallCommand({ configPath, installTarget: 'overlay' });
    expect(installed).toMatchObject({ exitCode: 0, baseDir: start, written: ['vite.config.ts'] });
    expect(await readFile(join(start, 'vite.config.ts'), 'utf8')).toBe(OVERLAY_DRAFT);
    await expect(readFile(join(h.project, 'vite.config.ts'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects conflicting inputs even without CLI dispatch', async () => {
    const install = await runInstallCommand({ configPath, installTarget: null });
    expect(install).toMatchObject({ exitCode: 2, stdout: '', written: [] });
    expect(install.stderr).toContain('needs exactly one target flag');
    const check = await runCheckCommand(parseCliArgs(['check', '--branch-scope', '--ci']));
    expect(check).toMatchObject({ exitCode: 2, stdout: '', written: [] });
    expect(check.stderr).toContain('--branch-scope cannot be combined with --ci');
    expect(await h.tree(h.project)).toEqual({});
  });

  it('returns the gated result and reports only a saved receipt', async () => {
    await project();
    await writeFile('src/App.tsx', 'export const App = 2;\n');
    const opts = parseCliArgs(['check', '--json']);
    const checked = await runCheckCommand(opts);
    expect(checked).toMatchObject({ exitCode: 0, stderr: '', written: ['.usabl/receipt.json'], result: { verdict: 'verified' } });
    expect(checked.stdout).toBe(JSON.stringify(checked.result, null, 2) + '\n');
    expect(close).toHaveBeenCalledOnce();
    await rm('.usabl/receipt.json');
    await h.link('.usabl/receipt.json', h.outside);
    const refused = await runCheckCommand(opts);
    expect(refused).toMatchObject({ exitCode: 0, written: [], stdout: checked.stdout });
    expect(refused.stderr).toContain('NOT saved');
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('returns missing config failures to direct callers without printing', async () => {
    for (const result of [
      await runBaselineCommand(baseline),
      await runCheckCommand(parseCliArgs(['check'])),
      await runSessionCommand({ configPath }),
    ]) {
      expect(result).toMatchObject({ exitCode: 2, stdout: '', stderr: missing, written: [], result: null });
    }
    expect(process.stdout.write).not.toHaveBeenCalled();
    expect(process.stderr.write).not.toHaveBeenCalled();
  });

  it.each([
    [['init', '--app'], '--app requires a value: the app folder, relative to the repository root'],
    [['baseline', '--due'], '--due requires a value: a date such as 2027-03-01'],
    [['install', '--ci', '--cursor'], 'install needs exactly one target flag. Choose one of: --browser, --overlay, --claude, --claude-skill, --cursor, --codex, --codex-skill, --ci, --docs-ci, --branch-rule'],
    [['session', '--config'], '--config requires a value, such as --config usabl.config.json'],
    [['check', '--ci'], 'CI mode requires --trusted-ref <git-ref>, such as --trusted-ref origin/main'],
  ] as const)('rejects %j before touching the project', async (args, message) => {
    expect(await h.run(h.project, [...args])).toMatchObject({ code: 2, stdout: '', stderr: 'usabl: ' + message + '\n' });
    expect(await h.tree(h.project)).toEqual({});
  });
});
