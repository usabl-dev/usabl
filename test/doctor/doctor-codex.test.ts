/**
 * usabl doctor reports the Codex Stop hook in .codex/hooks.json with the states the Claude Code
 * row has. usabl cannot see whether Codex trusts the hook, and Codex skips a hook nobody trusted
 * without a word, so even the wired row says how to check trust. Every other wired row keeps an
 * empty next step.
 */
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs } from '../../src/install/index.js';
import { CODEX_CONFIG_TOML_PATH, CODEX_HOOKS_PATH, CODEX_STOP_HOOK_COMMAND, codexStopHookCommand } from '../../src/install/codex.js';
import { collectDoctorReport, formatDoctorReport, type DoctorDeps, type SurfaceReport } from '../../src/doctor/index.js';

const LABEL = 'codex stop hook (.codex/hooks.json)';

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

async function codexRow(files: Record<string, string>): Promise<SurfaceReport> {
  const found = (await reports(files)).find((r) => r.id === 'codex-stop-hook');
  if (found === undefined) {
    throw new Error('no codex stop hook report');
  }
  return found;
}

function hooksFile(hook: Record<string, unknown>): Record<string, string> {
  return { [CODEX_HOOKS_PATH]: `${JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] } }, null, 2)}\n` };
}

describe('doctor and the Codex Stop hook', () => {
  it('reports the hook usabl writes as wired, and says usabl cannot see trust', async () => {
    const row = await codexRow(hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: 600 }));
    expect(row.label).toBe(LABEL);
    expect(row.state).toBe('wired');
    expect(row.nextStep).toContain('usabl cannot see whether Codex trusts this hook');
    expect(row.nextStep).toContain('Codex skips a hook it does not trust');
    expect(row.nextStep).toContain('run /hooks in Codex');
  });

  it('prints the wired row with its next step, and every other wired row with no action', async () => {
    const all = await reports(hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: 600 }));
    for (const row of all) {
      if (row.state === 'wired' && row.id !== 'codex-stop-hook') {
        expect(row.nextStep).toBe('');
      }
    }
    const text = formatDoctorReport(all);
    expect(text).toContain(`  [wired] ${LABEL}\n      usabl cannot see whether Codex trusts this hook`);
  });

  it('reports no file as missing, with the install command', async () => {
    const row = await codexRow({});
    expect(row.state).toBe('missing');
    expect(row.nextStep).toContain('usabl install --codex');
  });

  it('reports a file with no usabl Stop hook as missing', async () => {
    const row = await codexRow({ [CODEX_HOOKS_PATH]: '{"hooks": {}}\n' });
    expect(row.state).toBe('missing');
    expect(row.nextStep).toContain(`${CODEX_HOOKS_PATH} exists but has no usabl Stop hook`);
    expect(row.nextStep).toContain('usabl install --codex');
  });

  for (const [name, hook, words] of [
    ['no timeout', { type: 'command', command: CODEX_STOP_HOOK_COMMAND }, 'sets no timeout'],
    ['a limit below the minimum', { type: 'command', command: codexStopHookCommand(30), timeout: 30 }, 'below 60 seconds'],
    ['a timeout that does not match the command', { type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: 900 }, 'does not match USABL_STOP_HOOK_TIMEOUT'],
  ] as const) {
    it(`reports ${name} as drifted, and says the fix needs trust again`, async () => {
      const row = await codexRow(hooksFile(hook));
      expect(row.state).toBe('drifted');
      expect(row.nextStep).toContain(words);
      expect(row.nextStep).toContain('usabl install --codex');
      expect(row.nextStep).toContain('Codex treats a changed hook as a new one');
      expect(row.nextStep).toContain('/hooks');
    });
  }

  it('reports a timeout usabl cannot match as drifted', async () => {
    const row = await codexRow(hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: 600.5 }));
    expect(row.state).toBe('drifted');
    expect(row.nextStep).toContain('usabl cannot match');
  });

  it('reports a Stop hook usabl does not recognize as unknown', async () => {
    const row = await codexRow(hooksFile({ type: 'command', command: 'echo stop' }));
    expect(row.state).toBe('unknown');
    expect(row.nextStep).toContain('usabl install --codex');
  });

  it('reports hooks declared in config.toml as unknown, and says why', async () => {
    const row = await codexRow({ [CODEX_CONFIG_TOML_PATH]: '[[hooks.Stop]]\n' });
    expect(row.state).toBe('unknown');
    expect(row.nextStep).toContain(`${CODEX_CONFIG_TOML_PATH} declares hooks`);
    expect(row.nextStep).toContain('usabl install --codex');
  });

  it('names no other host in any next step', async () => {
    const cases: Array<Record<string, string>> = [
      {},
      { [CODEX_HOOKS_PATH]: '{}\n' },
      hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND }),
      hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: 600.5 }),
      hooksFile({ type: 'command', command: 'echo stop' }),
      { [CODEX_CONFIG_TOML_PATH]: '[hooks]\n' },
      hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: 600 }),
    ];
    for (const files of cases) {
      const row = await codexRow(files);
      for (const word of ['.claude', '.cursor', 'Claude', 'Cursor', 'install --claude', 'install --cursor']) {
        expect(row.nextStep).not.toContain(word);
      }
    }
  });
});
