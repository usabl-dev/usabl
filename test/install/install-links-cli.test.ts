/**
 * usabl install and usabl doctor, run through main() in a real temporary folder, where a path
 * install reads or writes is a symbolic link, or sits below one. A link that leads out of the
 * folder the command runs in is refused: install writes nothing through it and exits 2, and the
 * doctor row is unknown, never wired. A link that stays inside the folder works as a real file or
 * folder does. Each install target runs the same cases from one table.
 *
 * The home folder is empty and gh is a stand-in that fails, so no test reads a setting of the
 * developer. The sandbox probe answers at once instead of starting Chromium.
 */
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli.js';
import { CLAUDE_FIX_SKILL_PATH, CLAUDE_SKILL_CONTENTS, CLAUDE_SKILL_PATH } from '../../src/install/claude-skill.js';
import { CLAUDE_SETTINGS_PATH } from '../../src/install/claude.js';
import { CODEX_CHECK_SKILL_CONTENTS, CODEX_CHECK_SKILL_PATH, CODEX_FIX_SKILL_PATH } from '../../src/install/codex-skill.js';
import { CODEX_CONFIG_TOML_PATH, CODEX_HOOKS_PATH } from '../../src/install/codex.js';
import { CURSOR_COMMAND_PATH, CURSOR_HOOKS_JSON_PATH, CURSOR_RULE_PATH, CURSOR_STOP_SCRIPT_PATH } from '../../src/install/cursor.js';
import { ENGINE_REF_PLACEHOLDER, GITMODULES_PATH, USABL_DOCS_GATE_WORKFLOW_PATH, USABL_GATE_WORKFLOW_PATH } from '../../src/install/ci.js';
import { USABL_HISTORY_WORKFLOW_PATH } from '../../src/install/history-ci.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

vi.mock('../../src/doctor/sandbox-probe.js', () => ({ probeChromiumSandbox: async () => 'available' }));

// What every refusal of a path that leads out of the folder says, whatever the target.
const STAYS_INSIDE = 'usabl install reads and writes only inside the folder it runs in';
const LEADS_OUT = 'a symbolic link that leads out of this folder';
const DANGLING = 'a symbolic link to a path that does not exist';
// On Linux and macOS a backslash is an ordinary character in a file name.
const BACKSLASH_IS_A_NAME = sep === '/';
const WEBPACK_PLAIN = "module.exports = { mode: 'development' };\n";
const WEBPACK_WIRED =
  "const { UsablWebpackPlugin } = require('usabl/webpack');\n" +
  "module.exports = { mode: 'development', plugins: [new UsablWebpackPlugin({ cwd: __dirname })] };\n";
const NEXT_STEP = 'then run the command again';

interface Target {
  flag: string;
  // The file each case puts a link at, or below a link.
  file: string;
  // The folder above the file that the folder cases make a link, or null when the file sits at the
  // root of the project.
  folder: string | null;
  // The start of the doctor row's label for this target.
  row: string;
  // Files the project needs before the install runs, such as package.json for the overlay.
  setup?: Record<string, string>;
  // What the file holds in the case where the file is a link that stays inside the project.
  seed: string;
}

const VITE_APP = { 'package.json': JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: { vite: '^6.0.0' } }) };

const TARGETS: Target[] = [
  { flag: '--overlay', file: 'vite.config.ts', folder: null, row: 'dev overlay plugin', setup: VITE_APP, seed: 'export default {};\n' },
  { flag: '--claude', file: CLAUDE_SETTINGS_PATH, folder: '.claude', row: 'claude stop hook', seed: '{}\n' },
  { flag: '--claude-skill', file: CLAUDE_SKILL_PATH, folder: '.claude/skills', row: `claude usabl-check skill (${CLAUDE_SKILL_PATH})`, seed: CLAUDE_SKILL_CONTENTS },
  { flag: '--cursor', file: CURSOR_HOOKS_JSON_PATH, folder: '.cursor', row: 'cursor stop hook', seed: '{}\n' },
  { flag: '--codex', file: CODEX_HOOKS_PATH, folder: '.codex', row: 'codex stop hook', seed: '{}\n' },
  { flag: '--codex-skill', file: CODEX_CHECK_SKILL_PATH, folder: '.agents', row: `codex usabl-check skill (${CODEX_CHECK_SKILL_PATH})`, seed: CODEX_CHECK_SKILL_CONTENTS },
  { flag: '--ci', file: USABL_GATE_WORKFLOW_PATH, folder: '.github/workflows', row: 'ci gate workflow', seed: 'name: usabl\n' },
  { flag: '--docs-ci', file: USABL_DOCS_GATE_WORKFLOW_PATH, folder: '.github/workflows', row: 'ci docs gate workflow', seed: 'name: usabl docs\n' },
];

describe('usabl install and doctor with symbolic links', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let base: string;
  let project: string;
  let outside: string;
  let originalCwd: string;
  let stdout: string[];
  let stderr: string[];

  beforeEach(async () => {
    originalCwd = process.cwd();
    base = await realpath(await mkdtemp(join(tmpdir(), 'usabl-install-links-')));
    project = join(base, 'project');
    outside = join(base, 'outside');
    await mkdir(project);
    await mkdir(outside);
    await mkdir(join(base, 'home'));
    const tools = join(base, 'tools');
    await mkdir(tools);
    await writeFile(join(tools, 'gh'), "#!/bin/sh\necho 'gh: not logged in' >&2\nexit 4\n");
    await chmod(join(tools, 'gh'), 0o755);
    vi.stubEnv('PATH', [tools, process.env['PATH'] ?? ''].join(delimiter));
    vi.stubEnv('HOME', join(base, 'home'));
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

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
    await rm(base, { recursive: true, force: true });
  });

  async function put(root: string, files: Record<string, string> = {}): Promise<void> {
    for (const [path, contents] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), contents);
    }
  }

  // A link at a path in the project, made after the folder above it exists.
  async function link(path: string, target: string): Promise<void> {
    await mkdir(dirname(join(project, path)), { recursive: true });
    await symlink(target, join(project, path));
  }

  async function run(folder: string, args: string[]): Promise<{ code: number; out: string }> {
    stdout = [];
    stderr = [];
    process.chdir(folder);
    const code = await main(args);
    process.chdir(originalCwd);
    return { code, out: stdout.join('') + stderr.join('') };
  }

  // Every file below a folder, as paths from that folder, with their bytes.
  async function tree(root: string): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    const walk = async (folder: string): Promise<void> => {
      for (const name of await readdir(folder)) {
        const path = join(folder, name);
        const stats = await lstat(path);
        if (stats.isDirectory()) await walk(path);
        else if (stats.isFile()) found[relative(root, path)] = await readFile(path, 'utf8');
      }
    };
    await walk(root);
    return found;
  }

  // The files a target writes in a fresh folder with no links, with a real engine pin in place of
  // the placeholder, so doctor reads them as wired.
  async function wiredFiles(target: Target): Promise<Record<string, string>> {
    const reference = join(base, 'reference');
    await mkdir(reference);
    await put(reference, target.setup);
    expect((await run(reference, ['install', target.flag])).code).toBe(0);
    const files = await tree(reference);
    for (const path of Object.keys(target.setup ?? {})) delete files[path];
    for (const [path, contents] of Object.entries(files)) files[path] = contents.split(ENGINE_REF_PLACEHOLDER).join('a'.repeat(40));
    await rm(reference, { recursive: true, force: true });
    return files;
  }

  // The doctor row for a target, as its two lines.
  function doctorRow(out: string, row: string): { state: string; step: string } {
    const lines = out.split('\n');
    const at = lines.findIndex((line) => / {2}\[(wired|missing|drifted|unknown)\] /.test(line) && line.includes(row));
    expect(at, `no doctor row for ${row}`).toBeGreaterThanOrEqual(0);
    return { state: /\[(\w+)\]/.exec(lines[at] ?? '')?.[1] ?? '', step: lines[at + 1] ?? '' };
  }

  describe.each(TARGETS)('install $flag', (target) => {
    it.skipIf(target.folder === null)('refuses when the folder above the file is a link out of the project', async () => {
      const folder = target.folder ?? '';
      await put(project, target.setup);
      await link(folder, outside);
      const { code, out } = await run(project, ['install', target.flag]);
      expect(code).toBe(2);
      expect(await readdir(outside)).toEqual([]);
      expect(out).toContain(folder);
      expect(out).toContain(LEADS_OUT);
      expect(out).toContain(STAYS_INSIDE);
      expect(out).toContain(NEXT_STEP);
      expect(out).not.toMatch(/^Wrote /m);
    });

    it.skipIf(target.folder === null)('refuses when the folder above the file is a dangling link', async () => {
      const folder = target.folder ?? '';
      await put(project, target.setup);
      await link(folder, join(outside, 'gone'));
      const { code, out } = await run(project, ['install', target.flag]);
      expect(code).toBe(2);
      expect(await readdir(outside)).toEqual([]);
      expect(out).toContain(`sits below ${folder}, which is ${DANGLING}`);
      expect(out).toContain(STAYS_INSIDE);
    });

    it('doctor reports the row unknown when the file is a dangling link', async () => {
      await put(project, target.setup);
      await link(target.file, join(outside, 'gone.json'));
      const { code, out } = await run(project, ['doctor']);
      expect(code).toBe(0);
      const row = doctorRow(out, target.row);
      expect(row.state).toBe('unknown');
      expect(row.step).toContain(`${target.file} is ${DANGLING}`);
      expect(row.step).toContain('usabl does not read');
      expect(await readdir(outside)).toEqual([]);
    });

    it('refuses when the file is a link to an existing file out of the project', async () => {
      await put(project, target.setup);
      const outsideFile = join(outside, 'settings.json');
      await writeFile(outsideFile, '{"keep":"these bytes"}\n');
      await link(target.file, outsideFile);
      const { code, out } = await run(project, ['install', target.flag]);
      expect(code).toBe(2);
      expect(await readFile(outsideFile, 'utf8')).toBe('{"keep":"these bytes"}\n');
      expect(out).toContain(`${target.file} is ${LEADS_OUT}`);
      expect(out).toContain(STAYS_INSIDE);
      expect(out).toContain(NEXT_STEP);
    });

    it('refuses when the file is a dangling link whose target is out of the project', async () => {
      await put(project, target.setup);
      const missing = join(outside, 'created-by-install.json');
      await link(target.file, missing);
      const { code, out } = await run(project, ['install', target.flag]);
      expect(code).toBe(2);
      await expect(lstat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readdir(outside)).toEqual([]);
      expect(out).toContain(`${target.file} is a symbolic link to a path that does not exist`);
      expect(out).toContain(STAYS_INSIDE);
      expect(out).toContain(NEXT_STEP);
    });

    it.skipIf(target.folder === null)('works through a folder link that stays inside the project', async () => {
      const folder = target.folder ?? '';
      // The same install in a folder with no links, for the output and the bytes to match.
      const plain = join(base, 'plain');
      await mkdir(plain);
      await put(plain, target.setup);
      const expected = await run(plain, ['install', target.flag]);

      await put(project, target.setup);
      await mkdir(join(project, 'store', folder), { recursive: true });
      await link(folder, relative(dirname(join(project, folder)), join(project, 'store', folder)));
      const actual = await run(project, ['install', target.flag]);
      expect(actual).toEqual(expected);
      expect(await readFile(join(project, 'store', target.file), 'utf8')).toBe(await readFile(join(plain, target.file), 'utf8'));
      expect((await lstat(join(project, folder))).isSymbolicLink()).toBe(true);
    });

    it('works through a file link that stays inside the project', async () => {
      const plain = join(base, 'plain');
      await mkdir(plain);
      await put(plain, { ...target.setup, [target.file]: target.seed });
      const expected = await run(plain, ['install', target.flag]);

      await put(project, { ...target.setup, 'store/real-file': target.seed });
      await link(target.file, relative(dirname(join(project, target.file)), join(project, 'store/real-file')));
      const actual = await run(project, ['install', target.flag]);
      expect(actual).toEqual(expected);
      expect(await readFile(join(project, 'store/real-file'), 'utf8')).toBe(await readFile(join(plain, target.file), 'utf8'));
      expect((await lstat(join(project, target.file))).isSymbolicLink()).toBe(true);
    });

    it('doctor reports the row unknown when the right files sit behind a link out of the project', async () => {
      const files = await wiredFiles(target);
      await put(project, target.setup);
      if (target.folder === null) {
        await put(outside, { [target.file]: files[target.file] ?? '' });
        await link(target.file, join(outside, target.file));
      } else {
        const below = Object.fromEntries(
          Object.entries(files)
            .filter(([path]) => path.startsWith(`${target.folder}/`))
            .map(([path, contents]) => [path.slice((target.folder ?? '').length + 1), contents]),
        );
        await put(outside, below);
        for (const [path, contents] of Object.entries(files)) {
          if (!path.startsWith(`${target.folder}/`)) await put(project, { [path]: contents });
        }
        await link(target.folder, outside);
      }
      const before = await tree(outside);
      const { code, out } = await run(project, ['doctor']);
      expect(code).toBe(0);
      const row = doctorRow(out, target.row);
      expect(row.state).toBe('unknown');
      expect(row.step).toContain(target.folder ?? target.file);
      expect(row.step).toContain(LEADS_OUT);
      expect(row.step).toContain('usabl does not read');
      expect(await tree(outside)).toEqual(before);
    });
  });

  it('install --codex-skill works when .agents/skills is a link to ../.claude/skills', async () => {
    await mkdir(join(project, '.claude/skills'), { recursive: true });
    await link('.agents/skills', '../.claude/skills');
    const { code } = await run(project, ['install', '--codex-skill']);
    expect(code).toBe(0);
    expect(await readFile(join(project, '.claude/skills/usabl-check/SKILL.md'), 'utf8')).toBe(CODEX_CHECK_SKILL_CONTENTS);
  });

  it('install --codex refuses a relative link that climbs out of the project', async () => {
    await link('.codex', '../outside');
    const { code, out } = await run(project, ['install', '--codex']);
    expect(code).toBe(2);
    expect(await readdir(outside)).toEqual([]);
    expect(out).toContain(`sits below .codex, which is ${LEADS_OUT}`);
  });

  it('install --claude-skill lists the skill it wrote before it refused the second one', async () => {
    await link('.claude/skills/usabl-fix', outside);
    const { code, out } = await run(project, ['install', '--claude-skill']);
    expect(code).toBe(2);
    expect(await readFile(join(project, CLAUDE_SKILL_PATH), 'utf8')).toBe(CLAUDE_SKILL_CONTENTS);
    expect(await readdir(outside)).toEqual([]);
    expect(out).toContain(`${CLAUDE_FIX_SKILL_PATH} sits below .claude/skills/usabl-fix, which is ${LEADS_OUT}`);
    expect(out).toContain(`Before it stopped, usabl install wrote ${CLAUDE_SKILL_PATH}.`);
  });

  it('install --codex-skill lists the skill it wrote before it refused the second one', async () => {
    await link('.agents/skills/usabl-fix', outside);
    const { code, out } = await run(project, ['install', '--codex-skill']);
    expect(code).toBe(2);
    expect(await readFile(join(project, CODEX_CHECK_SKILL_PATH), 'utf8')).toBe(CODEX_CHECK_SKILL_CONTENTS);
    expect(await readdir(outside)).toEqual([]);
    expect(out).toContain(`${CODEX_FIX_SKILL_PATH} sits below .agents/skills/usabl-fix, which is ${LEADS_OUT}`);
    expect(out).toContain(`Before it stopped, usabl install wrote ${CODEX_CHECK_SKILL_PATH}.`);
  });

  it('install --ci lists the gate it wrote before it refused the history workflow', async () => {
    const outsideFile = join(outside, 'history.yml');
    await writeFile(outsideFile, 'name: keep\n');
    await link(USABL_HISTORY_WORKFLOW_PATH, outsideFile);
    const { code, out } = await run(project, ['install', '--ci']);
    expect(code).toBe(2);
    expect(await readFile(outsideFile, 'utf8')).toBe('name: keep\n');
    expect(await readFile(join(project, USABL_GATE_WORKFLOW_PATH), 'utf8')).toContain('usabl');
    expect(out).toContain(`${USABL_HISTORY_WORKFLOW_PATH} is ${LEADS_OUT}`);
    expect(out).toContain(`Before it stopped, usabl install wrote ${USABL_GATE_WORKFLOW_PATH}.`);
  });

  it('install --codex refuses a link that leads to itself', async () => {
    await link(CODEX_HOOKS_PATH, 'hooks.json');
    const { code, out } = await run(project, ['install', '--codex']);
    expect(code).toBe(2);
    expect(out).toContain(`${CODEX_HOOKS_PATH} is a symbolic link usabl cannot follow to its end`);
    expect(out).toContain(STAYS_INSIDE);
  });

  it.skipIf(!BACKSLASH_IS_A_NAME)('a --config flag with backslashes never reads a link out through them', async () => {
    const wired = (await wiredFiles(TARGETS[0]!))['vite.config.ts'] ?? '';
    const scripts = { 'package.json': JSON.stringify({ scripts: { dev: 'vite --config x\\..\\vite.shared.ts' }, devDependencies: { vite: '^6.0.0' } }) };
    const plain = join(base, 'plain');
    await mkdir(plain);
    await put(plain, scripts);
    const expectedDoctor = doctorRow((await run(plain, ['doctor'])).out, 'dev overlay plugin');
    const expectedInstall = await run(plain, ['install', '--overlay']);

    await put(project, scripts);
    await put(outside, { 'vite.shared.ts': wired });
    await link('vite.shared.ts', join(outside, 'vite.shared.ts'));
    const doctor = doctorRow((await run(project, ['doctor'])).out, 'dev overlay plugin');
    expect(doctor.state).not.toBe('wired');
    expect(doctor).toEqual(expectedDoctor);
    const install = await run(project, ['install', '--overlay']);
    expect(install.out).not.toContain('already wires');
    expect(install).toEqual(expectedInstall);
    expect(await readFile(join(outside, 'vite.shared.ts'), 'utf8')).toBe(wired);
  });

  it.skipIf(!BACKSLASH_IS_A_NAME)('a webpack config name with backslashes is read as that one file', async () => {
    const name = 'webpack.q\\..\\other.js';
    const plain = join(base, 'plain');
    await mkdir(plain);
    await put(plain, { [name]: WEBPACK_PLAIN });
    const expectedDoctor = doctorRow((await run(plain, ['doctor'])).out, 'dev overlay plugin');
    const expectedInstall = await run(plain, ['install', '--overlay']);

    await put(project, { [name]: WEBPACK_PLAIN });
    await put(outside, { 'other.js': WEBPACK_WIRED });
    await link('other.js', join(outside, 'other.js'));
    expect(doctorRow((await run(project, ['doctor'])).out, 'dev overlay plugin')).toEqual(expectedDoctor);
    expect(await run(project, ['install', '--overlay'])).toEqual(expectedInstall);
    expect(await readFile(join(outside, 'other.js'), 'utf8')).toBe(WEBPACK_WIRED);
  });

  it.skipIf(!BACKSLASH_IS_A_NAME)('a wired webpack config whose name holds a backslash reads as wired, as before', async () => {
    await put(project, { 'webpack.a\\b.js': WEBPACK_WIRED });
    expect(doctorRow((await run(project, ['doctor'])).out, 'dev overlay plugin').state).toBe('wired');
    const { code, out } = await run(project, ['install', '--overlay']);
    expect(code).toBe(0);
    expect(out).toContain('webpack.a\\b.js already wires the usabl overlay plugin');
  });

  it.skipIf(!BACKSLASH_IS_A_NAME)('a webpack config named webpack.x\\..\\..\\y.js is refused as a config usabl will not edit, as before', async () => {
    const name = 'webpack.x\\..\\..\\y.js';
    await put(project, { [name]: WEBPACK_PLAIN });
    const { code, out } = await run(project, ['install', '--overlay']);
    expect(code).toBe(2);
    expect(out).toContain(`Found webpack. Refusing to edit ${name}: usabl cannot prove a lossless insertion into an existing webpack config.`);
    expect(out).not.toContain('leads out of this folder');
    const row = doctorRow((await run(project, ['doctor'])).out, 'dev overlay plugin');
    expect(row).toEqual({
      state: 'drifted',
      step: `      ${name} is the webpack config but does not wire the overlay. Run "usabl install --overlay" for the exact two lines, or add them by hand.`,
    });
  });

  it('a .codex link to a regular file inside reads as no hooks file, as before', async () => {
    await writeFile(join(project, 'afile'), 'text\n');
    await link('.codex', 'afile');
    const row = doctorRow((await run(project, ['doctor'])).out, 'codex stop hook');
    expect(row).toEqual({
      state: 'missing',
      step: '      No .codex/hooks.json. Run "usabl install --codex" to wire the usabl Stop hook, then trust it with /hooks in Codex.',
    });
    // The write fails in mkdir with EEXIST at the real path, because .codex is not a folder, and
    // main() throws. Nothing is written.
    process.chdir(project);
    await expect(main(['install', '--codex'])).rejects.toMatchObject({ code: expect.stringMatching(/^(EEXIST|ENOTDIR)$/) });
    process.chdir(originalCwd);
    expect(await readFile(join(project, 'afile'), 'utf8')).toBe('text\n');
    expect((await readdir(project)).sort()).toEqual(['.codex', 'afile']);
  });

  it('doctor reports the required check unknown when .github/workflows is a link out', async () => {
    const gate = 'name: gate\non: pull_request\njobs:\n  usabl-required:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n';
    await put(outside, { 'a.yml': gate, 'b.yml': gate });
    await link('.github/workflows', outside);
    const row = doctorRow((await run(project, ['doctor'])).out, 'required check');
    expect(row.state).toBe('unknown');
    expect(row.step).toContain(`sits below .github/workflows, which is ${LEADS_OUT}`);
    expect(row.step).not.toContain('a.yml, .github/workflows/b.yml');
  });

  it('doctor reports the history workflow row unknown when the file is a link out', async () => {
    const files = await wiredFiles(TARGETS.find((target) => target.flag === '--ci')!);
    await put(outside, { 'history.yml': files[USABL_HISTORY_WORKFLOW_PATH] ?? '' });
    await link(USABL_HISTORY_WORKFLOW_PATH, join(outside, 'history.yml'));
    const row = doctorRow((await run(project, ['doctor'])).out, 'ci history workflow');
    expect(row.state).toBe('unknown');
    expect(row.step).toContain(`${USABL_HISTORY_WORKFLOW_PATH} is ${LEADS_OUT}`);
  });

  it.each([CURSOR_RULE_PATH, CURSOR_STOP_SCRIPT_PATH])('install --cursor refuses %s as a link to a file out of the project', async (path) => {
    const outsideFile = join(outside, 'kept.txt');
    await writeFile(outsideFile, 'kept\n');
    await link(path, outsideFile);
    const { code, out } = await run(project, ['install', '--cursor']);
    expect(code).toBe(2);
    expect(await readFile(outsideFile, 'utf8')).toBe('kept\n');
    expect(out).toContain(`${path} is ${LEADS_OUT}`);
  });

  it('install --codex refuses .codex/config.toml as a link to a file out of the project', async () => {
    const outsideFile = join(outside, 'config.toml');
    await writeFile(outsideFile, '[features]\n');
    await link(CODEX_CONFIG_TOML_PATH, outsideFile);
    const { code, out } = await run(project, ['install', '--codex']);
    expect(code).toBe(2);
    expect(await readFile(outsideFile, 'utf8')).toBe('[features]\n');
    expect(out).toContain(`${CODEX_CONFIG_TOML_PATH} is ${LEADS_OUT}`);
    await expect(lstat(join(project, CODEX_HOOKS_PATH))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('install --ci refuses .gitmodules as a link to a file out of the project', async () => {
    const outsideFile = join(outside, 'modules');
    await writeFile(outsideFile, '[submodule "x"]\n');
    await link(GITMODULES_PATH, outsideFile);
    const { code, out } = await run(project, ['install', '--ci']);
    expect(code).toBe(2);
    expect(await readFile(outsideFile, 'utf8')).toBe('[submodule "x"]\n');
    expect(out).toContain(`${GITMODULES_PATH} is ${LEADS_OUT}`);
    await expect(lstat(join(project, USABL_GATE_WORKFLOW_PATH))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // Every file an install target writes, or reads as its own setting.
  it.each([
    ['--overlay', 'vite.config.ts'],
    ['--claude', CLAUDE_SETTINGS_PATH],
    ['--claude-skill', CLAUDE_SKILL_PATH],
    ['--claude-skill', CLAUDE_FIX_SKILL_PATH],
    ['--cursor', CURSOR_HOOKS_JSON_PATH],
    ['--cursor', CURSOR_STOP_SCRIPT_PATH],
    ['--cursor', CURSOR_COMMAND_PATH],
    ['--cursor', CURSOR_RULE_PATH],
    ['--codex', CODEX_HOOKS_PATH],
    ['--codex', CODEX_CONFIG_TOML_PATH],
    ['--codex-skill', CODEX_CHECK_SKILL_PATH],
    ['--codex-skill', CODEX_FIX_SKILL_PATH],
    ['--ci', USABL_GATE_WORKFLOW_PATH],
    ['--ci', USABL_HISTORY_WORKFLOW_PATH],
    ['--docs-ci', USABL_DOCS_GATE_WORKFLOW_PATH],
  ])('install %s leaves an empty file behind a link at %s as it was, and puts no config text in any file there', async (flag, path) => {
    const config = {
      appBaseUrl: 'http://127.0.0.1:5173',
      uiFileGlobs: ['config-text/**'],
      discovery: { routerFile: '', wideBlastGlobs: [] },
      surfaces: [{ id: 'config-text', url: 'http://127.0.0.1:5173/', files: ['config-text/App.tsx'] }],
      guardedPaths: [],
    };
    await put(project, { ...VITE_APP, 'usabl.config.json': JSON.stringify(config) });
    await link(path, relative(dirname(join(project, path)), join(project, 'work/notes.txt')));
    for (const contents of ['', '\n', '{}', '[]']) {
      await put(project, { 'work/notes.txt': contents });
      await run(project, ['install', flag]);
      const after = await readFile(join(project, 'work/notes.txt'), 'utf8');
      if (contents !== '{}') expect(after).toBe(contents);
      expect(after).not.toContain('config-text');
    }
  });
});
