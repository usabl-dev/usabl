/**
 * These tests exercise the glue, not just the generators. They run main() end to end
 * against a real temporary working directory, proving that each install target is routed
 * to the right generator, that the real install filesystem creates parent folders and
 * writes the expected file, and that install runs before the check-path ciRefusal so
 * `install --ci` wires the workflow instead of demanding --trusted-ref. A mis-route would
 * leave the expected file missing and fail these tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../src/cli.js';
import {
  USABL_DOCS_GATE_WORKFLOW,
  USABL_DOCS_GATE_WORKFLOW_PATH,
  USABL_GATE_WORKFLOW,
  USABL_GATE_WORKFLOW_PATH,
} from '../../src/install/ci.js';
import { USABL_HISTORY_WORKFLOW, USABL_HISTORY_WORKFLOW_PATH } from '../../src/install/history-ci.js';
import { CLAUDE_SETTINGS_PATH } from '../../src/install/claude.js';
import {
  CLAUDE_FIX_SKILL_CONTENTS,
  CLAUDE_FIX_SKILL_PATH,
  CLAUDE_SKILL_CONTENTS,
  CLAUDE_SKILL_PATH,
} from '../../src/install/claude-skill.js';
import {
  CODEX_CHECK_SKILL_CONTENTS,
  CODEX_CHECK_SKILL_PATH,
  CODEX_FIX_SKILL_CONTENTS,
  CODEX_FIX_SKILL_PATH,
} from '../../src/install/codex-skill.js';
import { CODEX_HOOKS_PATH } from '../../src/install/codex.js';
import { CURSOR_COMMAND_CONTENTS, CURSOR_COMMAND_PATH, CURSOR_HOOKS_JSON_PATH, CURSOR_RULE_CONTENTS, CURSOR_RULE_PATH, CURSOR_STOP_SCRIPT, CURSOR_STOP_SCRIPT_PATH } from '../../src/install/cursor.js';

describe('usabl install command wiring', () => {
  let workspace: string;
  let originalCwd: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    workspace = await mkdtemp(join(tmpdir(), 'usabl-install-main-'));
    // The install filesystem resolves relative paths against the process cwd, so run inside
    // a throwaway directory and keep report output from cluttering the test log.
    process.chdir(workspace);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    await rm(workspace, { recursive: true, force: true });
  });

  it('routes --overlay to the overlay generator and writes vite.config.ts', async () => {
    // The app runs Vite and has no Vite config yet, so the draft is a file Vite will read.
    await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }));
    const code = await main(['install', '--overlay']);
    expect(code).toBe(0);
    const written = await readFile(join(workspace, 'vite.config.ts'), 'utf8');
    expect(written).toContain("import { usablVitePluginFromConfig } from 'usabl/vite'");
    expect(written).toContain('usablVitePluginFromConfig({ cwd: import.meta.dirname })');
  });

  it('refuses --overlay in a seed-shaped webpack app and writes no Vite file', async () => {
    // patternfly-react-seed: three webpack configs, Vite present only for Vitest, no Vite config.
    await writeFile(
      join(workspace, 'package.json'),
      JSON.stringify({
        scripts: { 'start:dev': 'webpack serve --config webpack.dev.js', build: 'webpack --config webpack.prod.js', test: 'vitest run' },
        devDependencies: { vite: '^6.4.1', vitest: '^4.0.5', webpack: '^5.97.0' },
      }),
    );
    await writeFile(join(workspace, 'webpack.common.js'), 'module.exports = () => ({});\n');
    await writeFile(join(workspace, 'webpack.dev.js'), "module.exports = { mode: 'development' };\n");
    await writeFile(join(workspace, 'webpack.prod.js'), "module.exports = { mode: 'production' };\n");
    await writeFile(join(workspace, 'vitest.config.ts'), 'export default {}\n');
    const stderr = vi.mocked(process.stderr.write);

    const code = await main(['install', '--overlay']);
    expect(code).toBe(2);
    const message = stderr.mock.calls.map((call) => String(call[0])).join('');
    expect(message).toContain('webpack.dev.js');
    expect(message).toContain("require('usabl/webpack')");
    await expect(readFile(join(workspace, 'vite.config.ts'), 'utf8')).rejects.toThrow();
    expect(await readFile(join(workspace, 'webpack.dev.js'), 'utf8')).toBe("module.exports = { mode: 'development' };\n");
  });

  it('routes --claude to the claude generator and writes .claude/settings.json', async () => {
    const code = await main(['install', '--claude']);
    expect(code).toBe(0);
    // The nested .claude folder must be created by the install filesystem before the write.
    const written = await readFile(join(workspace, CLAUDE_SETTINGS_PATH), 'utf8');
    expect(written).toContain('npm exec --no -- usabl stop-hook');
    expect(written).not.toContain('npx usabl');
  });

  it('routes --claude-skill to the claude-skill generator and writes the usabl-check skill file', async () => {
    // The nested .claude/skills/usabl-check folders must be created by the install filesystem
    // before the write. A mis-route to the Stop-hook generator would leave this file missing.
    const code = await main(['install', '--claude-skill']);
    expect(code).toBe(0);
    const written = await readFile(join(workspace, CLAUDE_SKILL_PATH), 'utf8');
    expect(written).toBe(CLAUDE_SKILL_CONTENTS);
    // The same command must also write the first-class /usabl-fix skill.
    const fixWritten = await readFile(join(workspace, CLAUDE_FIX_SKILL_PATH), 'utf8');
    expect(fixWritten).toBe(CLAUDE_FIX_SKILL_CONTENTS);
    // --claude-skill wires the on-demand commands only; it must not also write settings.json.
    await expect(readFile(join(workspace, CLAUDE_SETTINGS_PATH), 'utf8')).rejects.toThrow();
  });

  it('--claude-skill is a no-op on a clean second run and refuses (exit 2) when one skill differs', async () => {
    // First run writes both skills.
    expect(await main(['install', '--claude-skill'])).toBe(0);
    // Second run finds both canonical: no change, exit 0.
    expect(await main(['install', '--claude-skill'])).toBe(0);

    // Now make usabl-check differ. The command must refuse that one (exit 2) while leaving the
    // canonical usabl-fix in place.
    await writeFile(join(workspace, CLAUDE_SKILL_PATH), '---\nname: usabl-check\n---\n\nEdited.\n', 'utf8');
    expect(await main(['install', '--claude-skill'])).toBe(2);
    // The differing file was not clobbered.
    expect(await readFile(join(workspace, CLAUDE_SKILL_PATH), 'utf8')).toBe(
      '---\nname: usabl-check\n---\n\nEdited.\n',
    );
    // The other skill stays canonical.
    expect(await readFile(join(workspace, CLAUDE_FIX_SKILL_PATH), 'utf8')).toBe(CLAUDE_FIX_SKILL_CONTENTS);
  });

  it('routes --codex-skill to the codex-skill generator and writes both Codex skill files', async () => {
    // The nested .agents/skills folders must be created by the install filesystem before the
    // write. A mis-route to the Codex Stop hook generator would leave these files missing.
    const code = await main(['install', '--codex-skill']);
    expect(code).toBe(0);
    expect(await readFile(join(workspace, CODEX_CHECK_SKILL_PATH), 'utf8')).toBe(CODEX_CHECK_SKILL_CONTENTS);
    expect(await readFile(join(workspace, CODEX_FIX_SKILL_PATH), 'utf8')).toBe(CODEX_FIX_SKILL_CONTENTS);
    // --codex-skill writes the skills only. It must not also write the Codex hook or a Claude skill.
    await expect(readFile(join(workspace, CODEX_HOOKS_PATH), 'utf8')).rejects.toThrow();
    await expect(readFile(join(workspace, CLAUDE_SKILL_PATH), 'utf8')).rejects.toThrow();
  });

  it('--codex-skill is a no-op on a clean second run and refuses (exit 2) when one skill differs', async () => {
    expect(await main(['install', '--codex-skill'])).toBe(0);
    expect(await main(['install', '--codex-skill'])).toBe(0);
    expect(await readFile(join(workspace, CODEX_CHECK_SKILL_PATH), 'utf8')).toBe(CODEX_CHECK_SKILL_CONTENTS);
    expect(await readFile(join(workspace, CODEX_FIX_SKILL_PATH), 'utf8')).toBe(CODEX_FIX_SKILL_CONTENTS);

    // Make usabl-fix differ. The command refuses that one and leaves usabl-check canonical.
    const edited = '---\nname: usabl-fix\ndescription: Edited.\n---\n\nEdited.\n';
    await writeFile(join(workspace, CODEX_FIX_SKILL_PATH), edited, 'utf8');
    expect(await main(['install', '--codex-skill'])).toBe(2);
    expect(await readFile(join(workspace, CODEX_FIX_SKILL_PATH), 'utf8')).toBe(edited);
    expect(await readFile(join(workspace, CODEX_CHECK_SKILL_PATH), 'utf8')).toBe(CODEX_CHECK_SKILL_CONTENTS);
  });

  it('routes --ci to the ci generator and writes the gate workflow, not a --trusted-ref refusal', async () => {
    // Locks the ordering: install runs before the check-path ciRefusal, so --ci here means
    // the install target and never "CI mode requires --trusted-ref". The nested
    // .github/workflows folder must also be created before the write.
    const code = await main(['install', '--ci']);
    expect(code).toBe(0);
    const written = await readFile(join(workspace, USABL_GATE_WORKFLOW_PATH), 'utf8');
    expect(written).toBe(USABL_GATE_WORKFLOW);
    // The default-branch history workflow comes with it, so debt tracking turns on with the gate.
    expect(await readFile(join(workspace, USABL_HISTORY_WORKFLOW_PATH), 'utf8')).toBe(USABL_HISTORY_WORKFLOW);
  });

  it('routes --docs-ci to the docs-ci generator and writes the docs gate workflow', async () => {
    // The docs target is distinct from --ci: it must land on the docs gate file with the
    // docs template verbatim, never the app gate. A mis-route would write the wrong workflow.
    const code = await main(['install', '--docs-ci']);
    expect(code).toBe(0);
    const written = await readFile(join(workspace, USABL_DOCS_GATE_WORKFLOW_PATH), 'utf8');
    expect(written).toBe(USABL_DOCS_GATE_WORKFLOW);
    // And it must not also write the app gate.
    await expect(readFile(join(workspace, USABL_GATE_WORKFLOW_PATH), 'utf8')).rejects.toThrow();
  });

  it('init --docs cleanly reports no supported docs format and writes nothing', async () => {
    // An empty workspace has no docs format, which is a clean no-op (exit 0), not a failure.
    const code = await main(['init', '--docs']);
    expect(code).toBe(0);
    await expect(readFile(join(workspace, 'usabl.docs.json'), 'utf8')).rejects.toThrow();
  });

  it('routes init --docs to the docs generator for an AsciiBinder repo and drafts usabl.docs.json', async () => {
    // A minimal AsciiBinder repo: one topic map with a single leaf topic and its source .adoc.
    await mkdir(join(workspace, '_topic_maps'), { recursive: true });
    await writeFile(
      join(workspace, '_topic_maps', '_topic_map.yml'),
      'Name: Install Guide\nDir: install\nTopics:\n  - Name: Overview\n    File: overview\n',
      'utf8',
    );
    await mkdir(join(workspace, 'install'), { recursive: true });
    await writeFile(join(workspace, 'install', 'overview.adoc'), '= Overview\n\nSome text.\n', 'utf8');

    const code = await main(['init', '--docs']);
    expect(code).toBe(0);
    const written = JSON.parse(await readFile(join(workspace, 'usabl.docs.json'), 'utf8')) as {
      format: string;
      pages: Array<{ assemblyFile: string }>;
    };
    expect(written.format).toBe('asciibinder');
    expect(written.pages).toHaveLength(1);
    expect(written.pages[0]?.assemblyFile).toBe('install/overview.adoc');
    // init --docs is docs-only onboarding: it must not also draft an app usabl.config.json.
    await expect(readFile(join(workspace, 'usabl.config.json'), 'utf8')).rejects.toThrow();
  });

  it('routes --cursor to the cursor generator and writes the hook, command, and rule files', async () => {
    const code = await main(['install', '--cursor']);
    expect(code).toBe(0);
    const command = await readFile(join(workspace, CURSOR_COMMAND_PATH), 'utf8');
    const rule = await readFile(join(workspace, CURSOR_RULE_PATH), 'utf8');
    const stopScript = await readFile(join(workspace, CURSOR_STOP_SCRIPT_PATH), 'utf8');
    const hooksJson = await readFile(join(workspace, CURSOR_HOOKS_JSON_PATH), 'utf8');
    expect(command).toBe(CURSOR_COMMAND_CONTENTS);
    expect(rule).toBe(CURSOR_RULE_CONTENTS);
    expect(stopScript).toBe(CURSOR_STOP_SCRIPT);
    // hooks.json should wire the stop event.
    const parsed = JSON.parse(hooksJson) as { hooks: { stop: Array<{ command: string }> } };
    expect(parsed.hooks.stop[0]?.command).toBe('.cursor/hooks/usabl-stop.sh');
  });

  it('refuses with exit 2 when no install target flag is given', async () => {
    const code = await main(['install']);
    expect(code).toBe(2);
  });
});
