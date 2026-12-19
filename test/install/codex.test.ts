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
  tomlTurnsHooksOff,
  writeCodex,
} from '../../src/install/codex.js';
import { STOP_HOOK_TIMEOUT_ENV } from '../../src/surfaces/stop-hook-deadline.js';
import { quotedOffInputs, TOML_BACKSLASH } from './codex-hooks-off-inputs.js';

// The notice the command prints when the usabl Stop hook did not finish, typed out in full.
const NOTICE =
  'NOT verified - the usabl Stop hook did not finish, so this stop was not checked. ' +
  'Check that npm is found in the shell Codex runs hooks in, that usabl is installed in this project, ' +
  'and that the installed usabl is new enough to run usabl stop-hook --codex. Then run usabl doctor. ' +
  'If doctor finds nothing wrong, run usabl check --self-check in a terminal and read what it prints.';

// The command for a limit of 600 seconds, typed out in full. It is not built from the source's
// constants, so a change to any of them shows here. Codex asks every developer to trust a changed
// command again, so this string must not change without a release note that says so.
const PINNED_600 =
  'USABL_STOP_HOOK_TIMEOUT=600 npm_config_loglevel=silent npm exec --no -- usabl stop-hook --codex || echo ' +
  `'{"systemMessage":"NOT verified - the usabl Stop hook did not finish, so this stop was not checked. Check that npm is found in the shell Codex runs hooks in, that usabl is installed in this project, and that the installed usabl is new enough to run usabl stop-hook --codex. Then run usabl doctor. If doctor finds nothing wrong, run usabl check --self-check in a terminal and read what it prints."}'`;

// The same command for a limit of 900 seconds, typed out in full.
const PINNED_900 =
  'USABL_STOP_HOOK_TIMEOUT=900 npm_config_loglevel=silent npm exec --no -- usabl stop-hook --codex || echo ' +
  `'{"systemMessage":"NOT verified - the usabl Stop hook did not finish, so this stop was not checked. Check that npm is found in the shell Codex runs hooks in, that usabl is installed in this project, and that the installed usabl is new enough to run usabl stop-hook --codex. Then run usabl doctor. If doctor finds nothing wrong, run usabl check --self-check in a terminal and read what it prints."}'`;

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

// The trust steps every write and update message gives, typed out in full.
const TRUST_STEPS =
  'Codex runs the hook only after you approve it. Start Codex in this repository. ' +
  'Codex loads a project\'s hooks only in a project you trust. Then run /hooks, review the usabl Stop hook, and trust it. ' +
  'Each developer does this once for each clone of the repository. ' +
  'Until then Codex skips the hook, shows nothing when it stops, and nothing is checked. ' +
  'Codex prints a warning when it starts if a hook needs review. The approval lasts across usabl upgrades. ' +
  "Codex asks again when the hook's command or timeout changes, when its place among the Stop hooks in this file changes, " +
  'or when the repository moves to another folder.';

function expectTrustSteps(message: string): void {
  expect(message).toContain(TRUST_STEPS);
  expect(message).not.toContain('on their own machine');
  expect(message).not.toContain('only when');
}

// The line every write, update, and already-wired message ends with when .codex/config.toml turns
// hooks off, typed out in full.
const HOOKS_OFF_WARNING =
  'Warning: .codex/config.toml sets hooks or codex_hooks to false. Under [features], that setting turns Codex hooks off, ' +
  'and Codex then does not run the usabl Stop hook. Remove the line, or set it to true.';

// The refusal for a Stop list that has an entry with no hooks, typed out in full.
const EMPTY_ENTRY_REFUSAL =
  "Refusing to change .codex/hooks.json: its Stop list has an entry with no hooks. Codex ties its trust to a hook's place " +
  'in that list, so usabl adds its hook only to an empty list. Remove the entry, then run usabl install --codex again.';

describe('the Codex Stop hook command', () => {
  it('is fixed, byte for byte, for 600 seconds', () => {
    expect(codexStopHookCommand(600)).toBe(PINNED_600);
    expect(CODEX_STOP_HOOK_COMMAND).toBe(PINNED_600);
  });

  it('is fixed, byte for byte, for 900 seconds', () => {
    expect(codexStopHookCommand(900)).toBe(PINNED_900);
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

  it('prints a notice that names what to check, and needs no escape in JSON or in a single-quoted shell word', () => {
    expect(CODEX_HOOK_NOT_RUN_TEXT).toBe(NOTICE);
    // Only letters, spaces, commas, periods, and hyphens, so every shell reads the command the same
    // way and the echoed text is valid JSON.
    expect(NOTICE).toMatch(/^[A-Za-z .,-]+$/);
    expect(CODEX_HOOK_NOT_RUN_TEXT).toMatch(/^[A-Za-z .,-]+$/);
    expect(CODEX_HOOK_NOT_RUN_TEXT.startsWith('NOT verified - ')).toBe(true);
    const echoed = CODEX_STOP_HOOK_COMMAND.slice(CODEX_STOP_HOOK_COMMAND.indexOf("'") + 1, CODEX_STOP_HOOK_COMMAND.lastIndexOf("'"));
    expect(JSON.parse(echoed)).toEqual({ systemMessage: CODEX_HOOK_NOT_RUN_TEXT });
  });

  it('is recognized only in its exact form', () => {
    expect(isUsablCodexStopCommand(PINNED_600)).toBe(true);
    expect(isUsablCodexStopCommand(PINNED_900)).toBe(true);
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
    expect(result.message).toBe(
      'Wrote .codex/hooks.json to run the usabl Stop hook (npm exec --no -- usabl stop-hook --codex). ' +
        "The hook's timeout is 600 seconds, and USABL_STOP_HOOK_TIMEOUT in its command matches it, so usabl answers before Codex ends the hook. " +
        `${TRUST_STEPS} Review this file before you commit it.`,
    );
    expectTrustSteps(result.message);
    expect(result.message).not.toContain('Warning:');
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
    // Every value and the key order survive. The input is already two-space JSON, so it also keeps
    // every byte: the file is the old one with the Stop hook added.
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
    expect(stopHooks(fs.store[CODEX_HOOKS_PATH] ?? '')).toEqual([{ type: 'command', command: PINNED_900, timeout: 900 }]);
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
    ['a Stop entry with only a matcher', '{"hooks": {"Stop": [{"matcher": "x"}]}}\n', EMPTY_ENTRY_REFUSAL],
    ['a Stop entry with an empty hooks list', '{"hooks": {"Stop": [{"hooks": []}]}}\n', EMPTY_ENTRY_REFUSAL],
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

  it.each([
    ['only a matcher', '{"hooks": {"Stop": [{"matcher": "x"}]}}\n'],
    ['an empty hooks list', '{"hooks": {"Stop": [{"hooks": []}]}}\n'],
  ])('refuses a Stop list whose entry has %s, because adding after it would move the hook later', async (_name, contents) => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: contents });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'refuse', path: CODEX_HOOKS_PATH });
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 2, action: 'refused' });
    expect(result.message.startsWith(`${EMPTY_ENTRY_REFUSAL}\nAdd this Stop hook to .codex/hooks.json by hand:\n`)).toBe(true);
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(contents);
  });

  it.each([
    ['only a matcher', '{"hooks": {"Stop": [{"matcher": "x"}]}}\n'],
    ['an empty hooks list', '{"hooks": {"Stop": [{"hooks": []}]}}\n'],
  ])('gives the refusal for a Stop entry with %s its own cause', async (_name, contents) => {
    const plan = await planCodex(memoryFs({ [CODEX_HOOKS_PATH]: contents }));
    expect(plan).toMatchObject({ action: 'refuse', path: CODEX_HOOKS_PATH, cause: 'empty-stop-entry' });
  });

  it('is already wired when an entry with no hooks comes before the usabl hook', async () => {
    const contents = fileWith({ Stop: [{ matcher: 'x' }, { hooks: [{ type: 'command', command: PINNED_600, timeout: 600 }] }] });
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: contents });
    const plan = await planCodex(fs);
    expect(plan.action).toBe('already-wired');
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 0, action: 'already-wired' });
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
    // Codex's documented switch for hooks, under [features]. It declares no hook.
    '[features]\nhooks = true\n',
    '[features]\nhooks = false\n',
    '[features]\nhooks=false\n',
    '[features]\n  hooks   =   true   # on\n',
    'hooks = false # off\n',
  ])('does not count %j', (text) => {
    expect(tomlDeclaresHooks(text)).toBe(false);
  });

  it.each(["hooks = 'false'\n", 'hooks = falsey\n', 'hooks.Stop = false\n'])('still counts %j, which is not the switch', (text) => {
    expect(tomlDeclaresHooks(text)).toBe(true);
  });

  // A double-quoted key with a backslash could hold an escape that decodes to hooks, such as
  // \u006f for o. The backslash is built with String.fromCharCode so no escape in this file can drop it.
  const BACKSLASH = String.fromCharCode(92);
  const ESCAPED_HOOKS = `"ho${BACKSLASH}u006fks"`;

  it.each([
    [`[${ESCAPED_HOOKS}]\n`, 'a table header'],
    [`[[${ESCAPED_HOOKS}.Stop]]\n`, 'a table array header'],
    [`${ESCAPED_HOOKS}.Stop = []\n`, 'a dotted key line'],
    [`${ESCAPED_HOOKS} = true\n`, 'a key line set to true'],
  ])('counts %j, a quoted key with a backslash in %s, as a declaration', (text) => {
    expect(ESCAPED_HOOKS).toHaveLength(12);
    expect([...ESCAPED_HOOKS]).toEqual(['"', 'h', 'o', BACKSLASH, 'u', '0', '0', '6', 'f', 'k', 's', '"']);
    expect(BACKSLASH.charCodeAt(0)).toBe(92);
    expect(text).toContain(BACKSLASH);
    expect(tomlDeclaresHooks(text)).toBe(true);
  });

  // A single-quoted TOML key is a literal string: TOML reads no escape in it, so a backslash there
  // is only a backslash, and the key names hooks only when its text is exactly hooks.
  const LITERAL_ESCAPED = `'ho${BACKSLASH}u006fks'`;

  it.each([
    [`[${ESCAPED_HOOKS}]\n`, 'a double-quoted table header', true],
    [`${ESCAPED_HOOKS}.Stop = []\n`, 'a double-quoted key at the start of a line', true],
    [`[${LITERAL_ESCAPED}]\n`, 'a single-quoted table header', false],
    [`[[${LITERAL_ESCAPED}.Stop]]\n`, 'a single-quoted table array header', false],
    [`${LITERAL_ESCAPED}.Stop = []\n`, 'a single-quoted key at the start of a line', false],
    [`${LITERAL_ESCAPED} = true\n`, 'a single-quoted key line set to true', false],
  ])('reads %j, a key with a backslash in %s, as a declaration: %s', (text, _where, declares) => {
    expect(LITERAL_ESCAPED).toHaveLength(12);
    expect([...LITERAL_ESCAPED]).toEqual(["'", 'h', 'o', BACKSLASH, 'u', '0', '0', '6', 'f', 'k', 's', "'"]);
    expect(text).toContain(BACKSLASH);
    expect(tomlDeclaresHooks(text)).toBe(declares);
  });

  it.each(["['hooks']\n", "[['hooks'.Stop]]\n", "['hooks'.Stop]\n", "'hooks'.Stop = []\n", "'hooks' = { Stop = [] }\n"])(
    'counts %j, a single-quoted key that is exactly hooks, as a declaration',
    (text) => {
      expect(tomlDeclaresHooks(text)).toBe(true);
    },
  );

  it.each(["['hooks'.state]\n", "'hooks'.state.\"k\".trusted_hash = \"abc\"\n"])(
    'does not count %j, the trust state under a single-quoted hooks key',
    (text) => {
      expect(tomlDeclaresHooks(text)).toBe(false);
    },
  );

  it('prints the hook as TOML with no offer to move the hooks to hooks.json', async () => {
    const fs = memoryFs({ [CODEX_CONFIG_TOML_PATH]: '[[hooks.Stop]]\n' });
    const result = await writeCodex(fs, await planCodex(fs));
    expect(result.exitCode).toBe(2);
    const tail = [
      'Add this Stop hook to .codex/config.toml by hand:',
      '',
      '[[hooks.Stop]]',
      '',
      '[[hooks.Stop.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(PINNED_600)}`,
      'timeout = 600',
      '',
      'Then start Codex in this repository, run /hooks, and trust the usabl Stop hook. Codex skips it until you do.',
    ].join('\n');
    expect(result.message.endsWith(`\n${tail}`)).toBe(true);
    expect(result.message).not.toContain('move the hooks');
    expect(result.message).not.toContain('run usabl install --codex again');
  });

  it.each(['[features]\nhooks = true\n', '[features]\nhooks = false\n'])('writes the hook when config.toml holds %j', async (toml) => {
    const fs = memoryFs({ [CODEX_CONFIG_TOML_PATH]: toml });
    const plan = await planCodex(fs);
    expect(plan.action).toBe('write');
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 0, action: 'written', path: CODEX_HOOKS_PATH });
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(CANONICAL_FILE);
    expect(fs.store[CODEX_CONFIG_TOML_PATH]).toBe(toml);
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

describe('a .codex/config.toml that turns hooks off', () => {
  it.each([
    'hooks = false\n',
    'codex_hooks = false\n',
    'features.hooks = false\n',
    'features.codex_hooks = false\n',
    'features = { hooks = false }\n',
    'features = { codex_hooks = false }\n',
    '[features]\nhooks = false\n',
    '[features]\n  hooks=false   # off for now\n',
    'model = "o3"\n\n[features]\ncodex_hooks = false\n',
  ])('is found in %j', (text) => {
    expect(tomlTurnsHooksOff(text)).toBe(true);
  });

  it.each([
    '',
    'model = "o3"\n',
    'hooks = true\n',
    '[features]\nhooks = true\n',
    'features.hooks = true\n',
    'features = { hooks = true }\n',
    '# hooks = false\n',
    '[features]\n# hooks = false\n',
    '  # codex_hooks = false\n',
  ])('is not found in %j', (text) => {
    expect(tomlTurnsHooksOff(text)).toBe(false);
  });

  const off = { [CODEX_CONFIG_TOML_PATH]: '[features]\nhooks = false\n' };

  it('still writes the hook, and adds the warning as the last line of the message', async () => {
    const fs = memoryFs({ ...off });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'write', hooksTurnedOff: true });
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 0, action: 'written', path: CODEX_HOOKS_PATH });
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(CANONICAL_FILE);
    expect(result.message).toBe(
      'Wrote .codex/hooks.json to run the usabl Stop hook (npm exec --no -- usabl stop-hook --codex). ' +
        "The hook's timeout is 600 seconds, and USABL_STOP_HOOK_TIMEOUT in its command matches it, so usabl answers before Codex ends the hook. " +
        `${TRUST_STEPS} Review this file before you commit it.\n${HOOKS_OFF_WARNING}`,
    );
  });

  it('adds the warning to an update', async () => {
    const fs = memoryFs({ ...off, [CODEX_HOOKS_PATH]: '{"hooks": {}}\n' });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'update', reason: 'add-missing', hooksTurnedOff: true });
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 0, action: 'written' });
    expect(result.message.endsWith(`Review the diff before you commit it.\n${HOOKS_OFF_WARNING}`)).toBe(true);
    expectTrustSteps(result.message);
  });

  it('adds the warning to an already-wired file', async () => {
    const fs = memoryFs({ ...off, [CODEX_HOOKS_PATH]: CANONICAL_FILE });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'already-wired', hooksTurnedOff: true });
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 0, action: 'already-wired' });
    expect(result.message).toBe(
      '.codex/hooks.json already runs the usabl Stop hook (npm exec --no -- usabl stop-hook --codex). No change. ' +
        `usabl cannot see whether Codex trusts the hook. To check, start Codex in this repository and run /hooks.\n${HOOKS_OFF_WARNING}`,
    );
  });

  it('adds no warning when config.toml sets hooks to true, or has no such line', async () => {
    for (const toml of ['[features]\nhooks = true\n', 'model = "o3"\n']) {
      for (const hooksJson of [undefined, '{"hooks": {}}\n', CANONICAL_FILE]) {
        const fs = memoryFs({ [CODEX_CONFIG_TOML_PATH]: toml, ...(hooksJson === undefined ? {} : { [CODEX_HOOKS_PATH]: hooksJson }) });
        const plan = await planCodex(fs);
        expect(plan).toMatchObject({ hooksTurnedOff: false });
        const result = await writeCodex(fs, plan);
        expect(result.exitCode).toBe(0);
        expect(result.message).not.toContain('Warning:');
        expect(result.message).not.toContain('\n');
      }
    }
  });
});

describe('a quoted key in .codex/config.toml that turns hooks off', () => {
  it.each(quotedOffInputs())('is found in %j', (text) => {
    expect(tomlTurnsHooksOff(text)).toBe(true);
  });

  it.each([
    `features."ho${TOML_BACKSLASH}u006fks" = false\n`,
    `"fe${TOML_BACKSLASH}u0061tures".hooks = false\n`,
    `features = { "codex${TOML_BACKSLASH}u005fhooks" = false }\n`,
    `[features]\n"ho${TOML_BACKSLASH}u006fks" = false\n`,
  ])('is found in %j, where a double-quoted segment holds a backslash', (text) => {
    expect(text).toContain(TOML_BACKSLASH);
    expect(TOML_BACKSLASH.charCodeAt(0)).toBe(92);
    expect(tomlTurnsHooksOff(text)).toBe(true);
  });

  it.each([
    'hooks = true\n',
    '"hooks" = true\n',
    "'hooks' = true\n",
    '[features]\n"hooks" = true\n',
    'features."hooks" = true\n',
    'features = { "hooks" = true }\n',
    '[hooks.state]\n',
    '[hooks.state."/repo/.codex/hooks.json:stop:0:0"]\ntrusted_hash = "abc"\n',
    "['hooks'.state]\n",
    '# "hooks" = false\n',
    "  # features.'codex_hooks' = false\r\n",
    'other.hooks = false\n',
    '"other".hooks = false\n',
    "other.'codex_hooks' = false\n",
    'features.hooks_extra = false\n',
    'features."hooks_extra" = false\n',
    'features = { hooks_extra = false }\n',
    '"hooks_extra" = false\n',
    'features.hooks = "false"\n',
  ])('is not found in %j', (text) => {
    expect(tomlTurnsHooksOff(text)).toBe(false);
  });

  it.each(['"hooks" = false\n', "'hooks' = true\n", '[features]\n"hooks" = false # off\n', "[features]\r\n  'hooks'=true\r\n"])(
    'reads %j, whose whole key is hooks, as the switch and not as a hook declaration',
    (text) => {
      expect(tomlDeclaresHooks(text)).toBe(false);
    },
  );

  it.each(quotedOffInputs())('writes the hook with the hooks-off warning when config.toml holds %j', async (toml) => {
    const fs = memoryFs({ [CODEX_CONFIG_TOML_PATH]: toml });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'write', hooksTurnedOff: true });
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 0, action: 'written', path: CODEX_HOOKS_PATH });
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(CANONICAL_FILE);
    expect(result.message.endsWith(`\n${HOOKS_OFF_WARNING}`)).toBe(true);
  });
});

describe('a linked Git worktree', () => {
  // The note a write, update, or already-wired message gives in a linked Git worktree, typed out
  // in full. Codex reads a linked worktree's hooks from the main checkout, so without this line a
  // person would believe the hook in this worktree runs.
  const LINKED_NOTE =
    "Note: this folder is a linked Git worktree. Codex does not read a linked worktree's own hooks file. " +
    'It reads the one in the main checkout. So Codex runs the hook in this worktree only after the main checkout has ' +
    '.codex/hooks.json with the hook. Commit the file and bring it into the main checkout.';

  const WROTE =
    'Wrote .codex/hooks.json to run the usabl Stop hook (npm exec --no -- usabl stop-hook --codex). ' +
    "The hook's timeout is 600 seconds, and USABL_STOP_HOOK_TIMEOUT in its command matches it, so usabl answers before Codex ends the hook. " +
    `${TRUST_STEPS} Review this file before you commit it.`;
  const ALREADY =
    '.codex/hooks.json already runs the usabl Stop hook (npm exec --no -- usabl stop-hook --codex). No change. ' +
    'usabl cannot see whether Codex trusts the hook. To check, start Codex in this repository and run /hooks.';

  const linked = { linkedWorktree: async () => true };

  it('marks a write as in a linked worktree, and adds the note after the message', async () => {
    const fs = memoryFs({});
    const plan = await planCodex(fs, linked);
    expect(plan).toMatchObject({ action: 'write', linkedWorktree: true, hooksTurnedOff: false });
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 0, action: 'written', path: CODEX_HOOKS_PATH });
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(CANONICAL_FILE);
    expect(result.message).toBe(`${WROTE}\n${LINKED_NOTE}`);
  });

  it('adds the note to an update', async () => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: '{"hooks": {}}\n' });
    const plan = await planCodex(fs, linked);
    expect(plan).toMatchObject({ action: 'update', reason: 'add-missing', linkedWorktree: true });
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 0, action: 'written' });
    expect(result.message.endsWith(`Review the diff before you commit it.\n${LINKED_NOTE}`)).toBe(true);
  });

  it('adds the note to an already-wired file', async () => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: CANONICAL_FILE });
    const plan = await planCodex(fs, linked);
    expect(plan).toEqual({ action: 'already-wired', path: CODEX_HOOKS_PATH, hooksTurnedOff: false, linkedWorktree: true });
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 0, action: 'already-wired' });
    expect(result.message).toBe(`${ALREADY}\n${LINKED_NOTE}`);
  });

  it('puts the note before the hooks-off warning when both apply', async () => {
    const off = { [CODEX_CONFIG_TOML_PATH]: '[features]\nhooks = false\n' };
    const written = memoryFs({ ...off });
    const writePlan = await planCodex(written, linked);
    expect(writePlan).toMatchObject({ action: 'write', linkedWorktree: true, hooksTurnedOff: true });
    expect((await writeCodex(written, writePlan)).message).toBe(`${WROTE}\n${LINKED_NOTE}\n${HOOKS_OFF_WARNING}`);

    const updated = memoryFs({ ...off, [CODEX_HOOKS_PATH]: '{"hooks": {}}\n' });
    const updateMessage = (await writeCodex(updated, await planCodex(updated, linked))).message;
    expect(updateMessage.endsWith(`Review the diff before you commit it.\n${LINKED_NOTE}\n${HOOKS_OFF_WARNING}`)).toBe(true);

    const wired = memoryFs({ ...off, [CODEX_HOOKS_PATH]: CANONICAL_FILE });
    expect((await writeCodex(wired, await planCodex(wired, linked))).message).toBe(`${ALREADY}\n${LINKED_NOTE}\n${HOOKS_OFF_WARNING}`);
  });

  it.each([
    ['answers false', { linkedWorktree: async (): Promise<boolean | null> => false }],
    ['answers null', { linkedWorktree: async (): Promise<boolean | null> => null }],
    ['is absent from the probes', {}],
    ['is not passed', undefined],
  ] as const)('marks no plan as in a linked worktree, and adds no note, when the probe %s', async (_name, probes) => {
    for (const hooksJson of [undefined, '{"hooks": {}}\n', CANONICAL_FILE]) {
      const fs = memoryFs(hooksJson === undefined ? {} : { [CODEX_HOOKS_PATH]: hooksJson });
      const plan = await planCodex(fs, probes);
      expect(plan).toMatchObject({ linkedWorktree: false });
      const result = await writeCodex(fs, plan);
      expect(result.exitCode).toBe(0);
      expect(result.message).not.toContain('linked Git worktree');
      expect(result.message).not.toContain('\n');
    }
  });
});
