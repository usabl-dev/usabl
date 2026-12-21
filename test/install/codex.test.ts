/**
 * The Codex hooks generator writes .codex/hooks.json and merges into it the way the Claude
 * generator merges .claude/settings.json: it adds the usabl Stop hook, keeps everything else, and
 * refuses when the file does not parse or holds a Stop hook it does not recognize. Codex runs a
 * project hook only after each developer trusts it, and ties that trust to the exact command, name,
 * and timeout, so the command and the name are pinned here byte for byte, and every message that
 * writes the file says how to trust the hook.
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

// The notice the command prints when usabl did not do its check, typed out in full.
const NOTICE = 'NOT verified - usabl failed. Run npm install, then usabl doctor.';

// The command for a limit of 600 seconds, typed out in full. It is not built from the source's
// constants, so a change to any of them shows here. Codex asks every developer to trust a changed
// command again, so this string must not change without a release note that says so.
const PINNED_600 =
  'USABL_STOP_HOOK_TIMEOUT=600 npm_config_loglevel=silent npm exec --no -- usabl stop-hook --codex || echo ' +
  `'{"systemMessage":"NOT verified - usabl failed. Run npm install, then usabl doctor."}'`;

// The same command for a limit of 900 seconds, typed out in full.
const PINNED_900 =
  'USABL_STOP_HOOK_TIMEOUT=900 npm_config_loglevel=silent npm exec --no -- usabl stop-hook --codex || echo ' +
  `'{"systemMessage":"NOT verified - usabl failed. Run npm install, then usabl doctor."}'`;

// The name Codex lists the hook by in /hooks. Codex reads it from the hook's statusMessage.
const NAME = 'usabl accessibility check';

// The file usabl writes to a project with none, typed out in full.
const CANONICAL_FILE = `{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": ${JSON.stringify(PINNED_600)},
            "timeout": 600,
            "statusMessage": "usabl accessibility check"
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

// Codex 0.179.0 shows at most three lines of a hook's command on the screen where a developer
// reviews the hook before trusting it (MAX_COMMAND_DETAIL_LINES in
// codex-rs/tui/src/bottom_pane/hooks_browser_view.rs), and cuts the rest. It wraps the command at
// word boundaries, first fit. In an 80 column terminal each line holds 66 characters: 80 less an
// inset of 4 and a label column of 10, as read in the Codex source. A live run at 80 columns with
// the limit 999999 showed a first line of exactly 66 characters, whole. A command longer than
// three lines cannot be read in full before a developer trusts it.
const REVIEW_LINE_WIDTH = 66;
const REVIEW_MAX_LINES = 3;

// Wrap text at spaces, first fit: each word goes on the current line if it fits, else it starts a
// new one. It throws on a word longer than the width, which this wrap could not place.
function wrapFirstFit(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (word.length > width) {
      throw new Error(`a word is longer than ${width} characters: ${word}`);
    }
    if (line.length === 0) {
      line = word;
    } else if (line.length + 1 + word.length <= width) {
      line = `${line} ${word}`;
    } else {
      lines.push(line);
      line = word;
    }
  }
  lines.push(line);
  return lines;
}

// The trust steps every write and update message gives, typed out in full.
const TRUST_STEPS =
  'Codex runs the hook only after you approve it. Start Codex in this repository. ' +
  'Codex loads a project\'s hooks only in a project you trust. Then run /hooks, review the usabl Stop hook, and trust it. ' +
  'Each developer does this once for each clone of the repository. ' +
  'Until then Codex skips the hook, shows nothing when it stops, and nothing is checked. ' +
  'Codex prints a warning when it starts if a hook needs review. The approval lasts across usabl upgrades. ' +
  "Codex asks again when the hook's command, name, or timeout changes, when its place among the Stop hooks in this file changes, " +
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

  it('prints a notice that says usabl failed and names npm install and usabl doctor, and needs no escape in JSON or in a single-quoted shell word', () => {
    expect(CODEX_HOOK_NOT_RUN_TEXT).toBe(NOTICE);
    // Only letters, spaces, commas, periods, and hyphens, so every shell reads the command the same
    // way and the echoed text is valid JSON.
    expect(NOTICE).toMatch(/^[A-Za-z .,-]+$/);
    expect(CODEX_HOOK_NOT_RUN_TEXT).toMatch(/^[A-Za-z .,-]+$/);
    expect(CODEX_HOOK_NOT_RUN_TEXT.startsWith('NOT verified - ')).toBe(true);
    const echoed = CODEX_STOP_HOOK_COMMAND.slice(CODEX_STOP_HOOK_COMMAND.indexOf("'") + 1, CODEX_STOP_HOOK_COMMAND.lastIndexOf("'"));
    expect(JSON.parse(echoed)).toEqual({ systemMessage: CODEX_HOOK_NOT_RUN_TEXT });
  });

  it('fits the Codex review screen in three lines, for the default limit and the largest one usabl accepts', () => {
    for (const seconds of [600, 999999]) {
      const lines = wrapFirstFit(codexStopHookCommand(seconds), REVIEW_LINE_WIDTH);
      expect(lines.length).toBeLessThanOrEqual(REVIEW_MAX_LINES);
      expect(lines.join(' ')).toBe(codexStopHookCommand(seconds));
    }
    expect(wrapFirstFit(PINNED_600, REVIEW_LINE_WIDTH)).toEqual([
      'USABL_STOP_HOOK_TIMEOUT=600 npm_config_loglevel=silent npm exec',
      `--no -- usabl stop-hook --codex || echo '{"systemMessage":"NOT`,
      `verified - usabl failed. Run npm install, then usabl doctor."}'`,
    ]);
    expect(wrapFirstFit(codexStopHookCommand(999999), REVIEW_LINE_WIDTH)).toEqual([
      'USABL_STOP_HOOK_TIMEOUT=999999 npm_config_loglevel=silent npm exec',
      `--no -- usabl stop-hook --codex || echo '{"systemMessage":"NOT`,
      `verified - usabl failed. Run npm install, then usabl doctor."}'`,
    ]);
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
    expect(merged.hooks['Stop']).toEqual([{ hooks: [{ type: 'command', command: PINNED_600, timeout: 600, statusMessage: NAME }] }]);
    // Every value and the key order survive. The input is already two-space JSON, so it also keeps
    // every byte: the file is the old one with the Stop hook added.
    const expected = fileWith(
      {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre', timeout: 5 }] }],
        Stop: [{ hooks: [{ type: 'command', command: PINNED_600, timeout: 600, statusMessage: NAME }] }],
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

  it('rewrites a usabl hook with no timeout so the timeout and the command match, names it, and says trust is needed again', async () => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: stopWith({ type: 'command', command: PINNED_600 }) });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'update', reason: 'timeout', timeoutProblem: 'missing', addsName: true });
    const result = await writeCodex(fs, plan);
    expect(stopHooks(fs.store[CODEX_HOOKS_PATH] ?? '')).toEqual([{ type: 'command', command: PINNED_600, timeout: 600, statusMessage: NAME }]);
    expectTrustSteps(result.message);
    expect(result.message).toContain(
      ' This change sets the usabl hook\'s command and timeout to match, and names the hook "usabl accessibility check", ' +
        'so Codex treats it as a new hook: it is off until each developer approves it again.',
    );
  });

  it('keeps a timeout a person raised and makes the command match it', async () => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: stopWith({ type: 'command', command: PINNED_600, timeout: 900 }) });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'update', reason: 'timeout', timeoutProblem: 'mismatch' });
    await writeCodex(fs, plan);
    expect(stopHooks(fs.store[CODEX_HOOKS_PATH] ?? '')).toEqual([{ type: 'command', command: PINNED_900, timeout: 900, statusMessage: NAME }]);
  });

  it('raises a limit below the minimum in both places to the default', async () => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: stopWith({ type: 'command', command: codexStopHookCommand(30), timeout: 30 }) });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'update', reason: 'timeout', timeoutProblem: 'below-minimum' });
    await writeCodex(fs, plan);
    expect(stopHooks(fs.store[CODEX_HOOKS_PATH] ?? '')).toEqual([{ type: 'command', command: PINNED_600, timeout: 600, statusMessage: NAME }]);
  });

  it('keeps every other field of the usabl hook and its entry, its own name included, when it rewrites the timeout', async () => {
    const fs = memoryFs({
      [CODEX_HOOKS_PATH]: fileWith({ Stop: [{ matcher: 'ignored', hooks: [{ type: 'command', command: PINNED_600, statusMessage: 'Checking' }] }] }),
    });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'update', reason: 'timeout', timeoutProblem: 'missing', addsName: false });
    const result = await writeCodex(fs, plan);
    const parsed = JSON.parse(fs.store[CODEX_HOOKS_PATH] ?? '') as { hooks: { Stop: unknown[] } };
    expect(parsed.hooks.Stop).toEqual([
      { matcher: 'ignored', hooks: [{ type: 'command', command: PINNED_600, statusMessage: 'Checking', timeout: 600 }] },
    ]);
    expect(result.message).toContain(
      ' This change sets the usabl hook\'s command and timeout to match, so Codex treats it as a new hook: it is off until each developer approves it again.',
    );
    expect(result.message).not.toContain('names the hook');
  });

  it('keeps an empty name a person set when it rewrites the timeout', async () => {
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: stopWith({ type: 'command', command: PINNED_600, statusMessage: '' }) });
    const plan = await planCodex(fs);
    expect(plan).toMatchObject({ action: 'update', reason: 'timeout', addsName: false });
    await writeCodex(fs, plan);
    expect(stopHooks(fs.store[CODEX_HOOKS_PATH] ?? '')).toEqual([{ type: 'command', command: PINNED_600, statusMessage: '', timeout: 600 }]);
  });

  // Codex ties trust to the whole hook entry, the name included, so adding a name to a hook that
  // is otherwise right would switch it off for every developer until they trust it again.
  it.each([
    ['no name', { type: 'command', command: PINNED_600, timeout: 600 }],
    ['the name usabl writes', { type: 'command', command: PINNED_600, timeout: 600, statusMessage: NAME }],
    ['a name a person chose', { type: 'command', command: PINNED_600, timeout: 600, statusMessage: 'Accessibility gate' }],
    ['the name before the command', { statusMessage: NAME, type: 'command', command: PINNED_600, timeout: 600 }],
  ])('is already wired for a right usabl hook with %s, and never rewrites it only for the name', async (_name, hook) => {
    const contents = stopWith(hook);
    const fs = memoryFs({ [CODEX_HOOKS_PATH]: contents });
    const plan = await planCodex(fs);
    expect(plan.action).toBe('already-wired');
    const result = await writeCodex(fs, plan);
    expect(result).toMatchObject({ exitCode: 0, action: 'already-wired' });
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(contents);
  });

  it.each([
    ['a project with no file', {}],
    ['a file with another event\'s hooks', { [CODEX_HOOKS_PATH]: fileWith({ PreToolUse: [{ hooks: [{ type: 'command', command: 'echo pre' }] }] }) }],
    ['a usabl hook with no timeout and no name', { [CODEX_HOOKS_PATH]: stopWith({ type: 'command', command: PINNED_600 }) }],
    ['a usabl hook with no timeout and its own name', { [CODEX_HOOKS_PATH]: stopWith({ type: 'command', command: PINNED_600, statusMessage: 'Checking' }) }],
  ])('changes nothing on a second run after it wrote %s', async (_name, files: Record<string, string>) => {
    const fs = memoryFs(files);
    expect((await writeCodex(fs, await planCodex(fs))).action).toBe('written');
    const after = fs.store[CODEX_HOOKS_PATH];
    const again = await planCodex(fs);
    expect(again.action).toBe('already-wired');
    expect((await writeCodex(fs, again)).action).toBe('already-wired');
    expect(fs.store[CODEX_HOOKS_PATH]).toBe(after);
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
    expect(result.message).toContain(
      `  "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": ${JSON.stringify(PINNED_600)}, "timeout": 600, "statusMessage": "usabl accessibility check" } ] } ] }`,
    );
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
    // The refusal ends after its own sentence. A hook added by hand after the empty entry would
    // recreate the case it refuses, so it gives no manual step.
    expect(result.message).toBe(EMPTY_ENTRY_REFUSAL);
    expect(result.message).not.toContain('by hand');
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
      'statusMessage = "usabl accessibility check"',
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
    const table = [
      '[[hooks.Stop]]',
      '',
      '[[hooks.Stop.hooks]]',
      'type = "command"',
      `command = ${JSON.stringify(PINNED_600)}`,
      'timeout = 600',
      'statusMessage = "usabl accessibility check"',
    ].join('\n');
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
