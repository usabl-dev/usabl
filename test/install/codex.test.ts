/**
 * The Codex hooks generator writes .codex/hooks.json and merges into it the way the Claude
 * generator merges .claude/settings.json: it adds the usabl Stop hook, keeps everything else, and
 * refuses when the file does not parse or holds a Stop hook it does not recognize. Codex runs a
 * project hook only after each developer trusts it, and ties that trust to the exact command and
 * timeout, so the command is pinned here byte for byte, and every message that writes the file
 * says how to trust the hook.
 */
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs } from '../../src/install/index.js';
import {
  CODEX_CONFIG_TOML_PATH,
  CODEX_HOOK_NOT_RUN_TEXT,
  CODEX_HOOKS_PATH,
  CODEX_STOP_HOOK_COMMAND,
  codexStopHookCommand,
  isUsablCodexStopCommand,
  planCodex,
  tomlDeclaresHooks,
  writeCodex,
} from '../../src/install/codex.js';
import { STOP_HOOK_TIMEOUT_ENV } from '../../src/surfaces/stop-hook-deadline.js';

// The command for a limit of 600 seconds, typed out in full. It is not built from the source's
// constants, so a change to any of them shows here. Codex asks every developer to trust a changed
// command again, so this string must not change without a release note that says so.
const PINNED_600 =
  'USABL_STOP_HOOK_TIMEOUT=600 npm_config_loglevel=silent npm exec --no -- usabl stop-hook --codex || echo ' +
  `'{"systemMessage":"NOT verified - the usabl Stop hook could not run, so nothing was checked on this stop. usabl is not installed in this project, or it could not start. Install usabl in this project, then run usabl doctor."}'`;

// The file usabl writes to a project with none, typed out in full.
const CANONICAL_FILE = `{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": ${JSON.stringify(PINNED_600)},
            "timeout": 600
          }
        ]
      }
    ]
  }
}
`;

function memoryFs(files: Record<string, string>): InstallFs & { store: Record<string, string> } {
  const store = { ...files };
  return {
    readFile: async (path) => store[path] ?? null,
    glob: async (patterns) => Object.keys(store).filter((f) => patterns.some((p) => matchGlob(p, f))),
    writeFile: async (path, contents) => {
      store[path] = contents;
    },
    store,
  };
}

function fileWith(hooks: unknown, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ ...extra, hooks }, null, 2)}\n`;
}

function stopWith(hook: Record<string, unknown>): string {
  return fileWith({ Stop: [{ hooks: [hook] }] });
}

function stopHooks(raw: string): Array<Record<string, unknown>> {
  const parsed = JSON.parse(raw) as { hooks?: { Stop?: Array<{ hooks?: Array<Record<string, unknown>> }> } };
  return (parsed.hooks?.Stop ?? []).flatMap((entry) => entry.hooks ?? []);
}

// The three trust steps, in the order every write and update message gives them.
const TRUST_ORDER = ['run /hooks, review the usabl Stop hook, and trust it', 'Each developer does this once', 'The approval lasts across usabl upgrades'];

function expectTrustSteps(message: string): void {
  const positions = TRUST_ORDER.map((part) => message.indexOf(part));
  for (const position of positions) {
    expect(position).toBeGreaterThanOrEqual(0);
  }
  expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  expect(message).toContain('Until then Codex skips the hook, shows nothing when it stops, and nothing is checked.');
  expect(message).toContain("Codex asks again only when the hook's command or timeout changes, or when another Stop hook is added before it in this file.");
}

describe('the Codex Stop hook command', () => {
  it('is fixed, byte for byte, for 600 seconds', () => {
    expect(codexStopHookCommand(600)).toBe(PINNED_600);
    expect(CODEX_STOP_HOOK_COMMAND).toBe(PINNED_600);
  });

  it('sets the variable the runner reads, and runs usabl with --codex through npm exec --no', () => {
    expect(CODEX_STOP_HOOK_COMMAND.startsWith(`${STOP_HOOK_TIMEOUT_ENV}=600 `)).toBe(true);
    expect(CODEX_STOP_HOOK_COMMAND).toContain(' npm exec --no -- usabl stop-hook --codex || ');
    expect(CODEX_STOP_HOOK_COMMAND).not.toContain('npx');
  });

  it('has one level of single quotes and no backslash, so a person can read it in /hooks', () => {
    expect(CODEX_STOP_HOOK_COMMAND).not.toContain('\\');
    expect(CODEX_STOP_HOOK_COMMAND.split("'")).toHaveLength(3);
    expect(CODEX_STOP_HOOK_COMMAND).not.toMatch(/[`$!]/);
  });

  it('prints a notice that needs no escape in JSON or in a single-quoted shell word', () => {
    expect(CODEX_HOOK_NOT_RUN_TEXT).toMatch(/^[A-Za-z0-9 .,-]+$/);
    expect(CODEX_HOOK_NOT_RUN_TEXT.startsWith('NOT verified - ')).toBe(true);
    const echoed = CODEX_STOP_HOOK_COMMAND.slice(CODEX_STOP_HOOK_COMMAND.indexOf("'") + 1, CODEX_STOP_HOOK_COMMAND.lastIndexOf("'"));
    expect(JSON.parse(echoed)).toEqual({ systemMessage: CODEX_HOOK_NOT_RUN_TEXT });
  });

  it('is recognized only in its exact form', () => {
    expect(isUsablCodexStopCommand(PINNED_600)).toBe(true);
    expect(isUsablCodexStopCommand(codexStopHookCommand(900))).toBe(true);
    for (const other of [
      ` ${PINNED_600}`,
      `${PINNED_600} `,
      `${PINNED_600} >/dev/null`,
      PINNED_600.replace('--codex', '--codex --verbose'),
      PINNED_600.replace('=600', '=0600'),
      PINNED_600.replace('=600', '=$X'),
      'npm exec --no -- usabl stop-hook --codex',
      'usabl stop-hook --codex',
    ]) {
      expect(isUsablCodexStopCommand(other)).toBe(false);
    }
  });
});

describe('planCodex and writeCodex', () => {
  it('writes the canonical file to a project with none, and says how to trust the hook', async () => {
    const fs = memoryFs({});
    const plan = await planCodex(fs);
    expect(plan.action).toBe('write');
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 0, action: 'written', path: CODEX_HOOKS_PATH });
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(CANONICAL_FILE);
    expect(result.message).toContain('600 seconds');
    expect(result.message).toContain('Codex runs the hook only after you approve it: start Codex in this repository');
    expectTrustSteps(result.message);
    expect(result.message).toContain('Review this file before you commit it.');
  });

  it('is already wired once the file holds the hook, and says usabl cannot see trust', async () => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: CANONICAL_FILE });
    const plan = await planCodex(fs);
    expect(plan.action).toBe('already-wired');
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 0, action: 'already-wired' });
    expect(result.message).toContain('No change.');
    expect(result.message).toContain('usabl cannot see whether Codex trusts the hook.');
    expect(result.message).toContain('/hooks');
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(CANONICAL_FILE);
  });

  it('adds the hook to a file with none, keeping a description and every other hook', async () => {
    const existing = fileWith(
      { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre', timeout: 5 }] }] },
      { description: 'Team hooks' },
    );
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: existing });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'update', reason: 'add-missing' });
    const result = await writeCodex(fs, plan);
    expect(result.exitCode).toBe(0);
    const merged = JSON.parse(fs.store[CODEX_HOOKS_PATH] ?? '') as Record<string, unknown> & { hooks: Record<string, unknown> };
    expect(merged['description']).toBe('Team hooks');
    expect(merged.hooks['PreToolUse']).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre', timeout: 5 }] }]);
    expect(merged.hooks['Stop']).toEqual([{ hooks: [{ type: 'command', command: PINNED_600, timeout: 600 }] }]);
    // Every byte the person wrote stays where it was: the file is the old one with the Stop hook added.
    const expected = fileWith(
      {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre', timeout: 5 }] }],
        Stop: [{ hooks: [{ type: 'command', command: PINNED_600, timeout: 600 }] }],
      },
      { description: 'Team hooks' },
    );
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(expected);
    expectTrustSteps(result.message);
    expect(result.message).toContain('This change adds the usabl hook, so it is off until each developer approves it.');
    expect(result.message).toContain('Review the diff before you commit it.');
  });

  it('adds the hook as the only entry under an empty Stop list', async () => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: fileWith({ Stop: [] }) });
    const result = await writeCodex(fs, await planCodex(fs));
    expect(result.exitCode).toBe(0);
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(CANONICAL_FILE);
  });

  it('rewrites a usabl hook with no timeout so the timeout and the command match, and says trust is needed again', async () => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: stopWith({ type: 'command', command: PINNED_600 }) });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'update', reason: 'timeout', timeoutProblem: 'missing' });
    const result = await writeCodex(fs, plan);
    expect(stopHooks(fs.store[CODEX_HOOKS_PATH] ?? '')).toEqual([{ type: 'command', command: PINNED_600, timeout: 600 }]);
    expectTrustSteps(result.message);
    expect(result.message).toContain('so Codex treats it as a new hook: it is off until each developer approves it again.');
  });

  it('keeps a timeout a person raised and makes the command match it', async () => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: stopWith({ type: 'command', command: PINNED_600, timeout: 900 }) });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'update', reason: 'timeout', timeoutProblem: 'mismatch' });
    await writeCodex(fs, plan);
    expect(stopHooks(fs.store[CODEX_HOOKS_PATH] ?? '')).toEqual([{ type: 'command', command: codexStopHookCommand(900), timeout: 900 }]);
  });

  it('raises a limit below the minimum in both places to the default', async () => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: stopWith({ type: 'command', command: codexStopHookCommand(30), timeout: 30 }) });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'update', reason: 'timeout', timeoutProblem: 'below-minimum' });
    await writeCodex(fs, plan);
    expect(stopHooks(fs.store[CODEX_HOOKS_PATH] ?? '')).toEqual([{ type: 'command', command: PINNED_600, timeout: 600 }]);
  });

  it('keeps every other field of the usabl hook and its entry when it rewrites the timeout', async () => {
    const fs = memoryFs({
      [CODEX_HOOKS_PATH]: fileWith({ Stop: [{ matcher: 'ignored', hooks: [{ type: 'command', command: PINNED_600, statusMessage: 'Checking' }] }] }),
    });
    await writeCodex(fs, await planCodex(fs));
    const parsed = JSON.parse(fs.store[CODEX_HOOKS_PATH] ?? '') as { hooks: { Stop: unknown[] } };
    expect(parsed.hooks.Stop).toEqual([
      { matcher: 'ignored', hooks: [{ type: 'command', command: PINNED_600, statusMessage: 'Checking', timeout: 600 }] },
    ]);
  });

  const refusals: Array<[string, string, string]> = [
    ['not JSON', '{not json', 'it is not valid JSON'],
    ['a top level that is not an object', '[]\n', 'its top level is not a JSON object'],
    ['"hooks" that is not an object', '{"hooks": []}\n', '"hooks" is not a JSON object'],
    ['"hooks.Stop" that is not an array', '{"hooks": {"Stop": {}}}\n', '"hooks.Stop" is not a JSON array'],
    ['a Stop entry of the wrong shape', '{"hooks": {"Stop": [1]}}\n', 'its Stop hook shape is not one usabl can safely edit'],
    ['a Stop hook usabl does not recognize', stopWith({ type: 'command', command: 'echo stop' }), 'already has a Stop hook usabl does not recognize'],
    ['a changed usabl command', stopWith({ type: 'command', command: `${PINNED_600} `, timeout: 600 }), 'already has a Stop hook usabl does not recognize'],
    [
      'two usabl Stop hooks',
      fileWith({ Stop: [{ hooks: [{ type: 'command', command: PINNED_600, timeout: 600 }] }, { hooks: [{ type: 'command', command: PINNED_600, timeout: 600 }] }] }),
      'more than one usabl Stop hook',
    ],
    ['a timeout usabl cannot match', stopWith({ type: 'command', command: PINNED_600, timeout: 600.5 }), 'which is not a whole number of seconds from 60 to 999999'],
    ['a timeout above 999999 seconds', stopWith({ type: 'command', command: PINNED_600, timeout: 1_000_000 }), 'which is not a whole number of seconds from 60 to 999999'],
  ];

  it.each(refusals)('refuses %s, leaves the file as it was, and prints the manual step', async (_name, contents, reason) => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: contents });
    const result = await writeCodex(fs, await planCodex(fs));
    expect(result).toMatchObject({ exitCode: 2, action: 'refused' });
    expect(result.message).toContain(reason);
    expect(result.message).toContain(`Add this Stop hook to ${CODEX_HOOKS_PATH} by hand:`);
    expect(result.message).toContain(JSON.stringify(PINNED_600));
    expect(result.message).toContain('run /hooks, and trust the usabl Stop hook');
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(contents);
  });
});

describe('hooks declared inline in .codex/config.toml', () => {
  const declaring = [
    '[hooks]\n',
    '[hooks.Stop]\n',
    '[[hooks.Stop]]\n',
    '[[hooks.Stop.hooks]]\ntype = "command"\n',
    '  [ hooks . Stop ]\n',
    '["hooks"]\n',
    'hooks = { Stop = [] }\n',
    'hooks.Stop = []\n',
    'model = "x"\n\n[[hooks.PreToolUse]]\n',
  ];

  it.each(declaring)('counts %j as a declaration', (text) => {
    expect(tomlDeclaresHooks(text)).toBe(true);
  });

  it.each([
    '',
    'model = "o3"\n',
    '[hooks.state."/repo/.codex/hooks.json:stop:0:0"]\ntrusted_hash = "abc"\n',
    '[hooks.state]\n',
    'hooks.state."k".trusted_hash = "abc"\n',
    '[profiles.hooksless]\nmodel = "x"\n',
    'hookset = 1\n',
  ])('does not count %j', (text) => {
    expect(tomlDeclaresHooks(text)).toBe(false);
  });

  it('refuses, writes nothing, and prints the hook as TOML', async () => {
    const toml = 'model = "o3"\n\n[[hooks.PreToolUse]]\nmatcher = "Bash"\n';
    const fs = memoryFs({ [CODEX_CONFIG_TOML_PATH]: toml });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'refuse', cause: 'inline-hooks' });
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 2, action: 'refused' });
    expect(fs.store[CODEX_HOOKS_PATH]).toBeUndefined();
    expect(fs.store[CODEX_CONFIG_TOML_PATH]).toBe(toml);
    expect(result.message).toContain(`${CODEX_CONFIG_TOML_PATH} declares hooks, and usabl cannot read TOML`);
    const table = ['[[hooks.Stop]]', '', '[[hooks.Stop.hooks]]', 'type = "command"', `command = ${JSON.stringify(PINNED_600)}`, 'timeout = 600'].join('\n');
    expect(result.message).toContain(table);
    expect(result.message).toContain('run /hooks, and trust the usabl Stop hook');
  });

  it('prints a command that is a valid TOML basic string: its only escapes are \\"', () => {
    const quoted = JSON.stringify(PINNED_600);
    const escapes = quoted.slice(1, -1).match(/\\./g) ?? [];
    expect(escapes.length).toBeGreaterThan(0);
    expect(new Set(escapes)).toEqual(new Set(['\\"']));
    // No control character, which a TOML basic string would need escaped.
    expect(PINNED_600).not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  it('refuses even when hooks.json already holds the usabl hook, because Codex loads both files', async () => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: CANONICAL_FILE, [CODEX_CONFIG_TOML_PATH]: '[hooks]\n' });
    expect((await planCodex(fs)).action).toBe('refuse');
  });

  it('writes the hook when config.toml holds only trust state', async () => {
    const fs = memoryFs({ [CODEX_CONFIG_TOML_PATH]: '[hooks.state."k"]\ntrusted_hash = "abc"\n' });
    const result = await writeCodex(fs, await planCodex(fs));
    expect(result.exitCode).toBe(0);
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(CANONICAL_FILE);
  });
});
