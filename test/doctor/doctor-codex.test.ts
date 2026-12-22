/**
 * usabl doctor reports the Codex Stop hook in .codex/hooks.json with the states the Claude Code
 * row has. usabl cannot see whether Codex trusts the hook, and Codex skips a hook nobody trusted
 * without a word, so even the wired row says how to check trust. Every other wired row keeps an
 * empty next step.
 */
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs } from '../../src/install/index.js';
import {
  CODEX_CONFIG_TOML_PATH,
  CODEX_HOOK_NOT_RUN_TEXT,
  CODEX_HOOKS_PATH,
  CODEX_STOP_HOOK_COMMAND,
  CODEX_STOP_HOOK_NAME,
  CODEX_STOP_MIN_USABL_VERSION,
  codexStopHookCommand,
} from '../../src/install/codex.js';
import { collectDoctorReport, formatDoctorReport, type DoctorDeps, type SurfaceReport } from '../../src/doctor/index.js';
import { quotedOffInputs } from '../install/codex-hooks-off-inputs.js';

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

async function reports(files: Record<string, string>, extra: Partial<DoctorDeps> = {}): Promise<SurfaceReport[]> {
  const deps: DoctorDeps = {
    fs: readOnlyFs(files),
    readWorkflow: (path) => readOnlyFs(files).readFile(path),
    gh: { getJson: async () => null },
    configPath: 'usabl.config.json',
    probePlaywrightChromium: async () => 'wired',
    probeChromiumSandbox: async () => 'available',
    env: {},
    ...extra,
  };
  return collectDoctorReport(deps);
}

async function codexRow(files: Record<string, string>, extra: Partial<DoctorDeps> = {}): Promise<SurfaceReport> {
  const found = (await reports(files, extra)).find((r) => r.id === 'codex-stop-hook');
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

  const WIRED_STEP =
    'usabl cannot see whether Codex trusts this hook, or whether a setting outside this folder turns Codex hooks off. ' +
    'Codex skips a hook it does not trust and shows nothing when it stops. ' +
    'It loads project hooks only in a project you trust. To check, run /hooks in Codex. ' +
    'If Codex still shows "usabl failed" after npm install, check that this project lists usabl 0.3.1 or later ' +
    'and that npm ls usabl shows it installed. The hook runs a usabl that is already installed and never downloads one. ' +
    'Check that npm is found in the shell Codex runs hooks in. ' +
    'Then run usabl check --self-check in a terminal and read what it prints.';
  const HOOKS_OFF_STEP =
    'usabl cannot confirm that Codex runs this hook: .codex/config.toml sets hooks or codex_hooks to false. ' +
    'Under [features], that setting turns Codex hooks off. Remove the line, or set it to true.';
  const WIRED_FILE = hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: 600 });

  it('gives the wired row the step that says what usabl cannot see, in full', async () => {
    const row = await codexRow(WIRED_FILE);
    expect(row).toEqual({ id: 'codex-stop-hook', label: LABEL, state: 'wired', nextStep: WIRED_STEP });
  });

  it('says what to do when Codex still shows the notice after npm install', async () => {
    const row = await codexRow(WIRED_FILE);
    // npx usabl doctor can run a downloaded usabl, so the step asks whether this project has one.
    expect(row.nextStep.endsWith(
      ' If Codex still shows "usabl failed" after npm install, check that this project lists usabl 0.3.1 or later ' +
        'and that npm ls usabl shows it installed. The hook runs a usabl that is already installed and never downloads one. ' +
        'Check that npm is found in the shell Codex runs hooks in. ' +
        'Then run usabl check --self-check in a terminal and read what it prints.',
    )).toBe(true);
    // The version is the first usabl that knows stop-hook --codex. An older pin stays after npm install.
    expect(CODEX_STOP_MIN_USABL_VERSION).toBe('0.3.1');
    // The words the step quotes are the words the notice holds, so a person can match the two.
    expect(CODEX_HOOK_NOT_RUN_TEXT).toContain('usabl failed');
    expect(CODEX_HOOK_NOT_RUN_TEXT).toContain('npm install');
  });

  // Doctor does not report on the name. The installer leaves a right hook as it is, named or not.
  it.each([
    ['no name', {}],
    ['the name usabl writes', { statusMessage: CODEX_STOP_HOOK_NAME }],
    ['a name a person chose', { statusMessage: 'Accessibility gate' }],
  ])('reports a right hook with %s as wired, with the same step', async (_name, extra) => {
    const row = await codexRow(hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: 600, ...extra }));
    expect(row).toEqual({ id: 'codex-stop-hook', label: LABEL, state: 'wired', nextStep: WIRED_STEP });
  });

  it('keeps the row wired when config.toml sets hooks to true under [features]', async () => {
    const row = await codexRow({ ...WIRED_FILE, [CODEX_CONFIG_TOML_PATH]: '[features]\nhooks = true\n' });
    expect(row).toEqual({ id: 'codex-stop-hook', label: LABEL, state: 'wired', nextStep: WIRED_STEP });
  });

  it.each(['[features]\nhooks = false\n', '[features]\ncodex_hooks = false\n', 'features.hooks = false\n'])(
    'reports a right file as unknown, never wired, when config.toml holds %j',
    async (toml) => {
      const row = await codexRow({ ...WIRED_FILE, [CODEX_CONFIG_TOML_PATH]: toml });
      expect(row).toEqual({ id: 'codex-stop-hook', label: LABEL, state: 'unknown', nextStep: HOOKS_OFF_STEP });
    },
  );

  it.each(quotedOffInputs())('reports a right file as unknown, never wired, when config.toml holds the quoted key %j', async (toml) => {
    const row = await codexRow({ ...WIRED_FILE, [CODEX_CONFIG_TOML_PATH]: toml });
    expect(row).toEqual({ id: 'codex-stop-hook', label: LABEL, state: 'unknown', nextStep: HOOKS_OFF_STEP });
  });

  it('keeps the steps of the other states, in full', async () => {
    expect((await codexRow({})).nextStep).toBe(
      'No .codex/hooks.json. Run "usabl install --codex" to wire the usabl Stop hook, then trust it with /hooks in Codex.',
    );
    expect((await codexRow({ [CODEX_HOOKS_PATH]: '{"hooks": {}}\n' })).nextStep).toBe(
      '.codex/hooks.json exists but has no usabl Stop hook. Run "usabl install --codex" to add it, then trust it with /hooks in Codex.',
    );
    expect((await codexRow({ [CODEX_CONFIG_TOML_PATH]: '[[hooks.Stop]]\n' })).nextStep).toBe(
      'usabl cannot confirm the Codex Stop hook: .codex/config.toml declares hooks, and usabl does not read TOML. ' +
        'Check its Stop hooks by hand. "usabl install --codex" prints the usabl Stop hook as TOML to add there.',
    );
    expect((await codexRow(hooksFile({ type: 'command', command: 'echo stop' }))).nextStep).toBe(
      'usabl cannot confirm the Codex Stop hook: .codex/hooks.json has a Stop hook usabl does not recognize or cannot parse. ' +
        'Reconcile it by hand; see "usabl install --codex".',
    );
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
      { ...hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: 600 }), [CODEX_CONFIG_TOML_PATH]: '[features]\nhooks = false\n' },
    ];
    for (const files of cases) {
      const row = await codexRow(files);
      for (const word of ['.claude', '.cursor', 'Claude', 'Cursor', 'install --claude', 'install --cursor']) {
        expect(row.nextStep).not.toContain(word);
      }
    }
  });

  // The step for a right file in a linked Git worktree, typed out in full. Codex reads a linked
  // worktree's hooks from the main checkout, so the file here may not be the one Codex runs.
  const LINKED_STEP =
    'usabl cannot confirm that Codex runs this hook here: this folder is a linked Git worktree. ' +
    "Codex does not read a linked worktree's own hooks file. It reads the one in the main checkout. " +
    'Run usabl doctor in the main checkout, and run /hooks in Codex to check that the hook is trusted.';
  const linked: Partial<DoctorDeps> = { linkedWorktree: async () => true };

  it('reports a right file in a linked Git worktree as unknown, never wired', async () => {
    const row = await codexRow(WIRED_FILE, linked);
    expect(row).toEqual({ id: 'codex-stop-hook', label: LABEL, state: 'unknown', nextStep: LINKED_STEP });
  });

  it('keeps the hooks-off step when hooks are off in a linked Git worktree', async () => {
    const row = await codexRow({ ...WIRED_FILE, [CODEX_CONFIG_TOML_PATH]: '[features]\nhooks = false\n' }, linked);
    expect(row).toEqual({ id: 'codex-stop-hook', label: LABEL, state: 'unknown', nextStep: HOOKS_OFF_STEP });
  });

  // The sentence a missing or drifted row adds in a linked Git worktree, typed out in full.
  const LINKED_SENTENCE =
    'This folder is a linked Git worktree. Codex reads the hooks file of the main checkout, so run usabl doctor there to see what Codex runs.';

  it('keeps the state of a missing or drifted row in a linked Git worktree, and names the main checkout', async () => {
    const plain = [
      {},
      { [CODEX_HOOKS_PATH]: '{"hooks": {}}\n' },
      { [CODEX_HOOKS_PATH]: '{"hooks": {"Stop": [{"matcher": "x"}]}}\n' },
      hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND }),
      hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: 900 }),
      hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: 600.5 }),
    ];
    for (const files of plain) {
      const here = await codexRow(files);
      const row = await codexRow(files, linked);
      expect(['missing', 'drifted']).toContain(row.state);
      expect(row).toEqual({ ...here, nextStep: `${here.nextStep} ${LINKED_SENTENCE}` });
    }
  });

  it.each([
    ['answers false', { linkedWorktree: async (): Promise<boolean | null> => false }],
    ['answers null', { linkedWorktree: async (): Promise<boolean | null> => null }],
  ] as const)('adds no worktree sentence to a missing or drifted row when the probe %s', async (_name, extra) => {
    for (const files of [{}, hooksFile({ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: 900 })]) {
      const row = await codexRow(files, extra);
      expect(row).toEqual(await codexRow(files));
      expect(row.nextStep).not.toContain('linked Git worktree');
    }
  });

  it('adds no worktree sentence to an unknown row in a linked Git worktree', async () => {
    for (const files of [hooksFile({ type: 'command', command: 'echo stop' }), { [CODEX_CONFIG_TOML_PATH]: '[[hooks.Stop]]\n' }]) {
      const row = await codexRow(files, linked);
      expect(row).toEqual(await codexRow(files));
      expect(row.state).toBe('unknown');
    }
  });

  it.each([
    ['answers false', { linkedWorktree: async (): Promise<boolean | null> => false }],
    ['answers null', { linkedWorktree: async (): Promise<boolean | null> => null }],
    ['is left out', {}],
  ] as const)('keeps a right file wired when the worktree probe %s', async (_name, extra) => {
    const row = await codexRow(WIRED_FILE, extra);
    expect(row).toEqual({ id: 'codex-stop-hook', label: LABEL, state: 'wired', nextStep: WIRED_STEP });
  });

  // The step for a Stop list that has an entry with no hooks, typed out in full. The file has no
  // usabl hook, so the row is missing, and the step names the entry that stops the install.
  const EMPTY_ENTRY_STEP =
    '.codex/hooks.json has no usabl Stop hook, and its Stop list has an entry with no hooks. ' +
    'usabl adds its hook only to an empty Stop list. Remove the entry, then run "usabl install --codex", ' +
    'and trust the hook with /hooks in Codex.';

  it.each([
    ['only a matcher', '{"hooks": {"Stop": [{"matcher": "x"}]}}\n'],
    ['an empty hooks list', '{"hooks": {"Stop": [{"hooks": []}]}}\n'],
  ])('reports a Stop list whose entry has %s as missing, and names the entry', async (_name, contents) => {
    const row = await codexRow({ [CODEX_HOOKS_PATH]: contents });
    expect(row).toEqual({ id: 'codex-stop-hook', label: LABEL, state: 'missing', nextStep: EMPTY_ENTRY_STEP });
  });
});
