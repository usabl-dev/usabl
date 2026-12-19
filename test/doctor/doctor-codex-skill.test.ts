/**
 * usabl doctor reports each Codex skill on its own row, as it does each Claude skill. The rows
 * read the same plan usabl install --codex-skill uses: the canonical file is wired, no file is
 * missing, and a file that differs is drifted, never wired. Each next step names the Codex
 * install command. The Codex rows sit right after the Codex Stop hook row, and they never change
 * what the Claude skill rows say.
 */
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs } from '../../src/install/index.js';
import {
  CODEX_CHECK_SKILL_CONTENTS,
  CODEX_CHECK_SKILL_PATH,
  CODEX_FIX_SKILL_CONTENTS,
  CODEX_FIX_SKILL_PATH,
} from '../../src/install/codex-skill.js';
import {
  CLAUDE_FIX_SKILL_CONTENTS,
  CLAUDE_FIX_SKILL_PATH,
  CLAUDE_SKILL_CONTENTS,
  CLAUDE_SKILL_PATH,
} from '../../src/install/claude-skill.js';
import { collectDoctorReport, formatDoctorReport, type DoctorDeps, type SurfaceReport } from '../../src/doctor/index.js';

function readOnlyFs(files: Record<string, string>): InstallFs {
  return {
    readFile: async (path) => files[path] ?? null,
    glob: async (patterns) => Object.keys(files).filter((f) => patterns.some((p) => matchGlob(p, f))),
    writeFile: async () => {
      throw new Error('doctor must never write');
    },
  };
}

async function reports(files: Record<string, string>): Promise<SurfaceReport[]> {
  const deps: DoctorDeps = {
    fs: readOnlyFs(files),
    readWorkflow: (path) => readOnlyFs(files).readFile(path),
    gh: { getJson: async () => null },
    configPath: 'usabl.config.json',
    probePlaywrightChromium: async () => 'wired',
    probeChromiumSandbox: async () => 'available',
    env: {},
  };
  return collectDoctorReport(deps);
}

function row(all: SurfaceReport[], id: string): SurfaceReport {
  const found = all.find((r) => r.id === id);
  if (found === undefined) {
    throw new Error(`no report ${id}`);
  }
  return found;
}

const SKILLS = [
  {
    name: 'usabl-check',
    id: 'codex-skill:usabl-check',
    label: 'codex usabl-check skill (.agents/skills/usabl-check/SKILL.md)',
    path: CODEX_CHECK_SKILL_PATH,
    contents: CODEX_CHECK_SKILL_CONTENTS,
    missing: 'No usabl-check skill. Run "usabl install --codex-skill" to write it.',
    drifted:
      '.agents/skills/usabl-check/SKILL.md is present but is not the canonical usabl-check skill. ' +
      'Reconcile it by hand, or delete it and run "usabl install --codex-skill".',
  },
  {
    name: 'usabl-fix',
    id: 'codex-skill:usabl-fix',
    label: 'codex usabl-fix skill (.agents/skills/usabl-fix/SKILL.md)',
    path: CODEX_FIX_SKILL_PATH,
    contents: CODEX_FIX_SKILL_CONTENTS,
    missing: 'No usabl-fix skill. Run "usabl install --codex-skill" to write it.',
    drifted:
      '.agents/skills/usabl-fix/SKILL.md is present but is not the canonical usabl-fix skill. ' +
      'Reconcile it by hand, or delete it and run "usabl install --codex-skill".',
  },
] as const;

describe('doctor and the Codex skills', () => {
  for (const skill of SKILLS) {
    describe(skill.name, () => {
      it('reports the canonical file as wired, with no next step', async () => {
        const found = row(await reports({ [skill.path]: skill.contents }), skill.id);
        expect(found).toEqual({ id: skill.id, label: skill.label, state: 'wired', nextStep: '' });
      });

      it('reports no file as missing, with the Codex install command', async () => {
        const found = row(await reports({}), skill.id);
        expect(found).toEqual({ id: skill.id, label: skill.label, state: 'missing', nextStep: skill.missing });
      });

      it('reports a file that differs as drifted, never wired', async () => {
        const found = row(await reports({ [skill.path]: `---\nname: ${skill.name}\ndescription: Edited.\n---\n\nEdited.\n` }), skill.id);
        expect(found).toEqual({ id: skill.id, label: skill.label, state: 'drifted', nextStep: skill.drifted });
      });
    });
  }

  it('reports the Claude skill text at a Codex path as drifted', async () => {
    // The Claude skill has an allowed-tools line and names Claude, so it is not the Codex skill.
    const all = await reports({ [CODEX_CHECK_SKILL_PATH]: CLAUDE_SKILL_CONTENTS, [CODEX_FIX_SKILL_PATH]: CLAUDE_FIX_SKILL_CONTENTS });
    expect(row(all, 'codex-skill:usabl-check').state).toBe('drifted');
    expect(row(all, 'codex-skill:usabl-fix').state).toBe('drifted');
  });

  it('does not read the Claude skill files as the Codex skills', async () => {
    const all = await reports({ [CLAUDE_SKILL_PATH]: CLAUDE_SKILL_CONTENTS, [CLAUDE_FIX_SKILL_PATH]: CLAUDE_FIX_SKILL_CONTENTS });
    expect(row(all, 'claude-skill:usabl-check').state).toBe('wired');
    expect(row(all, 'claude-skill:usabl-fix').state).toBe('wired');
    expect(row(all, 'codex-skill:usabl-check').state).toBe('missing');
    expect(row(all, 'codex-skill:usabl-fix').state).toBe('missing');
  });

  it('does not change the Claude skill rows when the Codex skills are wired', async () => {
    const codexWired = { [CODEX_CHECK_SKILL_PATH]: CODEX_CHECK_SKILL_CONTENTS, [CODEX_FIX_SKILL_PATH]: CODEX_FIX_SKILL_CONTENTS };
    const claudeIds = ['claude-skill:usabl-check', 'claude-skill:usabl-fix'];
    const claudeRows = (all: SurfaceReport[]) => claudeIds.map((id) => row(all, id));

    // With no Claude skill files, the Claude rows stay missing with their own install command.
    const missingRows = claudeRows(await reports(codexWired));
    expect(missingRows).toEqual(claudeRows(await reports({})));
    expect(missingRows).toEqual([
      {
        id: 'claude-skill:usabl-check',
        label: 'claude usabl-check skill (.claude/skills/usabl-check/SKILL.md)',
        state: 'missing',
        nextStep: 'No usabl-check skill. Run "usabl install --claude-skill" to write it.',
      },
      {
        id: 'claude-skill:usabl-fix',
        label: 'claude usabl-fix skill (.claude/skills/usabl-fix/SKILL.md)',
        state: 'missing',
        nextStep: 'No usabl-fix skill. Run "usabl install --claude-skill" to write it.',
      },
    ]);

    // With a differing Claude skill, the Claude row stays drifted with its own install command.
    const claudeDrifted = { [CLAUDE_SKILL_PATH]: '---\nname: usabl-check\n---\n\nEdited.\n' };
    const driftedRows = claudeRows(await reports({ ...codexWired, ...claudeDrifted }));
    expect(driftedRows).toEqual(claudeRows(await reports(claudeDrifted)));
    expect(driftedRows[0]?.nextStep).toBe(
      '.claude/skills/usabl-check/SKILL.md is present but is not the canonical usabl-check skill. ' +
        'Reconcile it by hand, or delete it and run "usabl install --claude-skill".',
    );
  });

  it('lists the two Codex skill rows right after the Codex Stop hook row', async () => {
    const ids = (await reports({})).map((r) => r.id);
    const at = ids.indexOf('codex-stop-hook');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(ids.slice(at, at + 3)).toEqual(['codex-stop-hook', 'codex-skill:usabl-check', 'codex-skill:usabl-fix']);
    // Each Codex skill is reported once.
    expect(ids.filter((id) => id.startsWith('codex-skill:'))).toEqual(['codex-skill:usabl-check', 'codex-skill:usabl-fix']);
  });

  it('prints a wired Codex skill row with no action line', async () => {
    const text = formatDoctorReport(await reports({ [CODEX_CHECK_SKILL_PATH]: CODEX_CHECK_SKILL_CONTENTS }));
    expect(text).toContain('  [wired] codex usabl-check skill (.agents/skills/usabl-check/SKILL.md)\n      no action\n');
    expect(text).toContain(
      '  [missing] codex usabl-fix skill (.agents/skills/usabl-fix/SKILL.md)\n' +
        '      No usabl-fix skill. Run "usabl install --codex-skill" to write it.\n',
    );
  });
});
