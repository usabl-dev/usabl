/**
 * usabl init and usabl install, run through main() in a real git repository, where a path they
 * write is a symbolic link into the repository's own Git folder: to a file there, or to the Git
 * config. Such a link stays inside the project folder and its target exists, but the files in a Git
 * folder are git's own and not usabl's. Each command refuses it, leaves the target byte for byte with its mode, and names the link.
 * usabl doctor reads the row as unknown.
 *
 * The home folder is empty and gh is a stand-in that fails, as in install-links-cli.test.ts.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, stat } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_SETTINGS_PATH } from '../../src/install/claude.js';
import { CODEX_CONFIG_TOML_PATH, CODEX_HOOKS_PATH } from '../../src/install/codex.js';
import { NEXT_STEP, makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

vi.mock('../../src/doctor/sandbox-probe.js', () => ({ probeChromiumSandbox: async () => 'available' }));

const INTO_GIT = 'a symbolic link that leads into a Git folder (.git)';
// A file in the Git folder that usabl did not write. Its mode is not the usual one, so a new file shows.
const GIT_FILE = 'other text\n';
const GIT_CONFIG_LINE = '[usabl-test]\n\tkeep = yes\n';

const APP: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'web', dependencies: { react: '18.0.0', 'react-router-dom': '6.0.0' } }),
  'vite.config.ts': "import { defineConfig } from 'vite'\nexport default defineConfig({ server: { port: 5173 } })\n",
  'index.html': '<div id="root"></div>\n',
  'src/main.tsx': 'import "./App"\n',
  'src/Other.tsx': 'export const X = 1;\n',
  'src/App.tsx':
    "import { createBrowserRouter } from 'react-router-dom'\nimport { Home } from './pages/Home'\n\n" +
    "export const router = createBrowserRouter([{ path: '/home', element: <Home /> }])\n",
  'src/pages/Home.tsx': 'export function Home() { return null }\n',
};

describe('init and install with a link into the Git folder', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;
  let gitFile: string;
  let gitConfig: string;

  beforeEach(async () => {
    h = await makeProjectLinks('usabl-git-folder-links-');
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: h.project, stdio: 'ignore' });
    gitFile = join(h.project, '.git', 'info', 'notes.txt');
    gitConfig = join(h.project, '.git', 'config');
    await h.put(h.project, { '.git/info/notes.txt': GIT_FILE });
    await chmod(gitFile, 0o755);
    await h.put(h.project, { '.git/config': `${await readFile(gitConfig, 'utf8')}${GIT_CONFIG_LINE}` });
    const tools = join(h.base, 'tools');
    await h.put(tools, { gh: "#!/bin/sh\necho 'gh: not logged in' >&2\nexit 4\n" });
    await chmod(join(tools, 'gh'), 0o755);
    await mkdir(join(h.base, 'home'));
    vi.stubEnv('PATH', [tools, process.env['PATH'] ?? ''].join(delimiter));
    vi.stubEnv('HOME', join(h.base, 'home'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await h.cleanup();
  });

  async function snapshot(path: string): Promise<{ bytes: string; mode: number }> {
    return { bytes: await readFile(path, 'utf8'), mode: (await stat(path)).mode & 0o7777 };
  }

  it('usabl init --force refuses usabl.config.json that is a link to a file in the Git folder', async () => {
    await h.put(h.project, APP);
    await h.link('usabl.config.json', join('.git', 'info', 'notes.txt'));
    const before = await snapshot(gitFile);
    const gitBefore = await h.tree(join(h.project, '.git'));

    const { code, out } = await h.run(h.project, ['init', '--force']);

    expect(await snapshot(gitFile)).toEqual(before);
    expect(await h.tree(join(h.project, '.git'))).toEqual(gitBefore);
    expect(code).toBe(2);
    expect(out).toContain(`usabl.config.json is ${INTO_GIT}`);
    expect(out).toContain('usabl init never writes into a Git folder through a project path');
    expect(out).toContain(`Replace usabl.config.json with a real file inside this folder, ${NEXT_STEP}`);
    expect(out).not.toMatch(/^Wrote /m);
  });

  it('usabl init refuses usabl.routes.json that is a link to the Git config, and writes neither file', async () => {
    await h.put(h.project, APP);
    await h.link('usabl.routes.json', join('.git', 'config'));
    const before = await snapshot(gitConfig);

    const { code, out } = await h.run(h.project, ['init', '--force']);

    expect(await snapshot(gitConfig)).toEqual(before);
    expect(code).toBe(2);
    expect(out).toContain(`usabl.routes.json is ${INTO_GIT}`);
    expect((await h.tree(h.project))['usabl.config.json']).toBeUndefined();
  });

  it('usabl install --codex refuses when .codex is a link to a folder in the Git folder', async () => {
    await h.link('.codex', join('.git', 'info'));
    const before = await h.tree(join(h.project, '.git'));

    const { code, out } = await h.run(h.project, ['install', '--codex']);

    expect(await h.tree(join(h.project, '.git'))).toEqual(before);
    expect(await snapshot(gitFile)).toEqual({ bytes: GIT_FILE, mode: 0o755 });
    expect(code).toBe(2);
    // The target reads .codex/config.toml before it writes .codex/hooks.json, so the read is refused
    // first and the message names that file.
    expect(out).toContain(`${CODEX_CONFIG_TOML_PATH} sits below .codex, which is ${INTO_GIT}`);
    expect(out).toContain('usabl install never reads or writes a Git folder through a project path');
    expect(out).toContain(`Replace .codex with a real folder inside this folder, ${NEXT_STEP}`);
  });

  it('usabl install --claude refuses when the settings file is a link to the Git config', async () => {
    await h.link(CLAUDE_SETTINGS_PATH, join('..', '.git', 'config'));
    const before = await snapshot(gitConfig);

    const { code, out } = await h.run(h.project, ['install', '--claude']);

    expect(await snapshot(gitConfig)).toEqual(before);
    expect(code).toBe(2);
    expect(out).toContain(`${CLAUDE_SETTINGS_PATH} is ${INTO_GIT}`);
  });

  it('usabl doctor reads the row as unknown and does not read a file in the Git folder', async () => {
    await h.link(CODEX_HOOKS_PATH, join('..', '.git', 'info', 'notes.txt'));

    const { code, out } = await h.run(h.project, ['doctor']);

    expect(code).toBe(0);
    const lines = out.split('\n');
    const at = lines.findIndex((line) => line.includes('codex stop hook'));
    expect(lines[at]).toContain('[unknown]');
    expect(lines[at + 1]).toContain(`${CODEX_HOOKS_PATH} is ${INTO_GIT}`);
    expect(lines[at + 1]).toContain('usabl never reads a Git folder through a project path');
  });

  it('usabl install --codex still works through a link to a plain folder named .github', async () => {
    await mkdir(join(h.project, '.github', 'codex'), { recursive: true });
    await h.link('.codex', join('.github', 'codex'));

    const { code } = await h.run(h.project, ['install', '--codex']);

    expect(code).toBe(0);
    expect((await h.tree(join(h.project, '.github', 'codex')))['hooks.json']).toBeDefined();
  });
});
