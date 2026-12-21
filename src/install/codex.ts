/**
 * Codex hooks install generator for `usabl install --codex`.
 * It wires a Stop hook in .codex/hooks.json that runs `npm exec --no -- usabl stop-hook --codex`,
 * with a `timeout` and the same limit passed to the runner, so usabl answers before Codex ends the
 * hook. The file has the same shape as Claude Code's settings, so this parses and merges as
 * claude.ts does: it adds the usabl Stop hook, keeps every other hook and key, and refuses when the
 * file is unparseable or holds a Stop hook it cannot recognize, rather than risk a double run or
 * clobbering an operator's own hook.
 *
 * Codex runs a project hook only after each developer trusts it, and it ties that trust to the
 * whole hook entry: its command, its name, and its timeout. So the entry is fixed, and the
 * installer never changes it unless the timeout needs to change. usabl never writes Codex's trust
 * state.
 */
import { MIN_HOST_TIMEOUT_SECONDS, parseTimeoutSeconds, STOP_HOOK_TIMEOUT_ENV } from '../surfaces/stop-hook-deadline.js';
import type { InstallFs, InstallResult } from './index.js';

export const CODEX_HOOKS_PATH = '.codex/hooks.json';

// Codex also reads hooks declared inline in this file. usabl does not parse TOML.
export const CODEX_CONFIG_TOML_PATH = '.codex/config.toml';

/** The `timeout` usabl install --codex writes for the Stop hook, in seconds. */
export const CODEX_STOP_TIMEOUT_SECONDS = 600;

// The command in the words a person reads in a message. The hook itself is codexStopHookCommand.
export const CODEX_STOP_HOOK_DISPLAY = 'npm exec --no -- usabl stop-hook --codex';

/**
 * The name Codex lists the hook by in /hooks, where a developer reviews it before trusting it.
 * Codex reads it from the hook's optional statusMessage, and lists a hook without one as
 * "Unnamed hook". Codex's trust covers the name as well as the command, so a change to this text
 * makes every developer trust the hook again.
 */
export const CODEX_STOP_HOOK_NAME = 'usabl accessibility check';

// The first usabl version that knows usabl stop-hook --codex. An older usabl exits 2 for it.
export const CODEX_STOP_MIN_USABL_VERSION = '0.3.1';

/**
 * The notice the hook command prints when usabl did not do its check. Codex shows a
 * systemMessage as a warning, and it would not show a line on stderr, so the command prints this
 * inside one JSON object and exits 0. The stop goes on, and the person sees that nothing was checked.
 *
 * The fallback runs whenever the command before it exits with a code other than 0: npm not found in
 * the shell Codex runs the hook in, usabl not installed in the project, an older usabl that does not
 * know --codex and exits 2, and a usabl that started and then failed. In each cause usabl did not
 * do its check, so the text says usabl failed. When npm is not found, usabl never started. The
 * text then says to run npm install, which fixes a usabl that is missing or too old when the
 * project lists a usabl that knows usabl stop-hook --codex (CODEX_STOP_MIN_USABL_VERSION or
 * later), and then usabl doctor. Doctor's row for a wired Codex hook covers the other causes: a
 * project that does not list usabl, where npx usabl doctor downloads usabl and reports the hook as
 * wired, npm not found in the hook's shell, and a usabl that starts and fails. One case stays
 * open: a project that pins an older usabl. npm install keeps that usabl, its doctor has no row
 * for the Codex hook, and the person has to raise the pin.
 *
 * The text is short so the whole command fits the screen where Codex shows a hook for review. That
 * screen shows at most three lines of the command and cuts the rest, and a person should be able
 * to read the whole command they are asked to trust.
 *
 * This text is part of the hook command, and so is every other part of codexStopHookCommand.
 * Codex ties a developer's trust to the exact command text. A change to any of it makes every
 * developer approve the hook again with /hooks, and Codex skips the hook, and shows nothing, until
 * they do. It is a constant of its own, not the not-installed line the other hosts share, so a
 * rewording there cannot change this command.
 *
 * It holds only letters, spaces, commas, periods, and hyphens, so every shell reads the command the
 * same way, it needs no escape in JSON or inside a single-quoted shell word, and a person can read
 * the command as Codex shows it.
 */
export const CODEX_HOOK_NOT_RUN_TEXT = 'NOT verified - usabl failed. Run npm install, then usabl doctor.';

// Everything in the command after the time limit. Codex runs it with the session's shell and -c
// (bash, zsh, or sh), or with $SHELL -lc (or /bin/sh -lc) when the session has no detected shell,
// so it uses only syntax that bash, zsh, and sh read the same way, and needs no login profile: one
// level of single quotes and no backslash. npm exec --no runs the usabl installed in the project,
// or a global one, and never downloads a package. npm's own output is silenced. usabl's stop-hook
// command exits 0 when it answers, so the echo runs only when the command did not exit 0: usabl
// did not start, or it started and failed. It is written out here, not built from the prefix the
// other hosts share, so no change elsewhere can move it.
const CODEX_STOP_RUN =
  `npm_config_loglevel=silent npm exec --no -- usabl stop-hook --codex || echo '{"systemMessage":"${CODEX_HOOK_NOT_RUN_TEXT}"}'`;

/**
 * The Stop hook command for a time limit in seconds. It sets USABL_STOP_HOOK_TIMEOUT to the same
 * number as the hook's `timeout`, and the runner plans its own deadline to it (see
 * stop-hook-deadline.ts). Codex documents no variable that names the limit.
 */
export function codexStopHookCommand(seconds: number): string {
  return `USABL_STOP_HOOK_TIMEOUT=${seconds} ${CODEX_STOP_RUN}`;
}

// The Stop hook command usabl writes.
export const CODEX_STOP_HOOK_COMMAND = codexStopHookCommand(CODEX_STOP_TIMEOUT_SECONDS);

// Why an update is needed, for read-only callers (doctor). add-missing: the file has no usabl Stop
// hook. timeout: the usabl hook's time limit is one usabl cannot plan to; timeoutProblem says why.
// There is no older command form to migrate: this is the first Codex hook usabl writes. A missing
// name is never a reason on its own.
export type CodexUpdateReason = 'add-missing' | 'timeout';

/**
 * Why usabl cannot plan to a usabl Codex Stop hook's time limit.
 *   missing: the hook has no `timeout` that is a number.
 *   below-minimum: the timeout, or the limit in the command, is below the runner's minimum.
 *   unmatchable: the timeout is above 999999 seconds or not whole seconds. usabl refuses.
 *   mismatch: the limit in the command differs from the timeout.
 */
export type CodexTimeoutProblem = 'missing' | 'below-minimum' | 'unmatchable' | 'mismatch';

// Why a refusal happened, for read-only callers. inline-hooks: .codex/config.toml declares hooks,
// which usabl cannot read. unmatchable: the usabl hook's timeout is one usabl cannot match.
// empty-stop-entry: the file has no usabl hook, and its Stop list has an entry with no hooks.
export type CodexRefusalCause = 'inline-hooks' | 'unmatchable' | 'empty-stop-entry' | 'other';

// hooksTurnedOff: .codex/config.toml sets hooks or codex_hooks to false (see tomlTurnsHooksOff).
// The installer still writes the hook, and its message warns that Codex may not run it.
// linkedWorktree: the folder is inside a linked Git worktree, where Codex reads the hooks file of
// the main checkout instead of this one. It is true only when the probe said so.
// addsName: an update that rewrites an existing usabl hook also gives it the name, since it had no
// statusMessage. It is false for a new hook, which has the name already.
export type CodexPlan =
  | { action: 'write'; path: string; contents: string; hooksTurnedOff: boolean; linkedWorktree: boolean }
  | {
      action: 'update';
      path: string;
      contents: string;
      reason: CodexUpdateReason;
      timeoutProblem?: CodexTimeoutProblem;
      addsName: boolean;
      hooksTurnedOff: boolean;
      linkedWorktree: boolean;
    }
  | { action: 'already-wired'; path: string; hooksTurnedOff: boolean; linkedWorktree: boolean }
  | { action: 'refuse'; path: string; reason: string; cause: CodexRefusalCause };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The limit a usabl Codex Stop hook command sets, or null when the command is not usabl's own.
 * Recognition is exact: the whole command, untrimmed, must be the form codexStopHookCommand writes
 * for a whole number of seconds. Anything else, such as an extra flag, a redirect, or added spaces,
 * is a person's own command, and usabl must not rewrite it, so it falls through to the refusal.
 */
export function codexStopHookCommandLimit(command: string): number | null {
  const prefix = 'USABL_STOP_HOOK_TIMEOUT=';
  if (!command.startsWith(prefix)) {
    return null;
  }
  const rest = command.slice(prefix.length);
  const space = rest.indexOf(' ');
  if (space < 0 || rest.slice(space + 1) !== CODEX_STOP_RUN) {
    return null;
  }
  const text = rest.slice(0, space);
  const seconds = parseTimeoutSeconds(text);
  return seconds !== null && String(seconds) === text ? seconds : null;
}

export function isUsablCodexStopCommand(command: string): boolean {
  return codexStopHookCommandLimit(command) !== null;
}

function isUsablHook(hook: unknown): hook is Record<string, unknown> {
  return isRecord(hook) && hook['type'] === 'command' && typeof hook['command'] === 'string' && isUsablCodexStopCommand(hook['command']);
}

/** Why usabl cannot plan to this usabl hook's limit, or null when it can. */
export function codexStopHookTimeoutProblem(hook: Record<string, unknown>): CodexTimeoutProblem | null {
  const command = typeof hook['command'] === 'string' ? hook['command'] : '';
  const timeout = hook['timeout'];
  if (typeof timeout !== 'number' || !Number.isFinite(timeout)) {
    return 'missing';
  }
  const commandLimit = codexStopHookCommandLimit(command);
  if (timeout < MIN_HOST_TIMEOUT_SECONDS || (commandLimit !== null && commandLimit < MIN_HOST_TIMEOUT_SECONDS)) {
    return 'below-minimum';
  }
  if (isUnmatchableTimeout(timeout)) {
    return 'unmatchable';
  }
  return commandLimit === timeout ? null : 'mismatch';
}

// A timeout at or above the minimum that no limit usabl reads can equal: not whole seconds, or
// more than six digits. Rewriting it would change a limit the person chose, so usabl keeps it.
function isUnmatchableTimeout(timeout: unknown): timeout is number {
  return (
    typeof timeout === 'number' &&
    Number.isFinite(timeout) &&
    timeout >= MIN_HOST_TIMEOUT_SECONDS &&
    parseTimeoutSeconds(String(timeout)) === null
  );
}

// True for a limit usabl can write in both places: whole seconds the runner reads, at or above
// the minimum.
function usableLimit(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_HOST_TIMEOUT_SECONDS &&
    parseTimeoutSeconds(String(value)) !== null
  );
}

/**
 * The limit a rewrite gives a usabl hook. The hook's `timeout` is the limit Codex enforces, so a
 * usable one is kept and the command is made to match it. Without one, a usable limit in the
 * command is kept. Otherwise the default.
 */
function rewriteLimit(hook: Record<string, unknown>): number {
  const timeout = hook['timeout'];
  if (usableLimit(timeout)) {
    return timeout;
  }
  const commandLimit = codexStopHookCommandLimit(typeof hook['command'] === 'string' ? hook['command'] : '');
  return usableLimit(commandLimit) ? commandLimit : CODEX_STOP_TIMEOUT_SECONDS;
}

function canonicalStopEntry(): { hooks: Array<{ type: string; command: string; timeout: number; statusMessage: string }> } {
  return {
    hooks: [{ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: CODEX_STOP_TIMEOUT_SECONDS, statusMessage: CODEX_STOP_HOOK_NAME }],
  };
}

function draftContents(): string {
  return `${JSON.stringify({ hooks: { Stop: [canonicalStopEntry()] } }, null, 2)}\n`;
}

// What to do once the hook is in the file. Codex skips a hook nobody trusted, and says nothing
// when it does, so a person who stops here would believe the hook runs. Codex keys its trust by
// the path of this file and the hook's place in its Stop list, so trust is needed for each clone.
const TRUST_STEPS =
  'Codex runs the hook only after you approve it. Start Codex in this repository. ' +
  'Codex loads a project\'s hooks only in a project you trust. Then run /hooks, review the usabl Stop hook, and trust it. ' +
  'Each developer does this once for each clone of the repository. ' +
  'Until then Codex skips the hook, shows nothing when it stops, and nothing is checked. ' +
  'Codex prints a warning when it starts if a hook needs review. The approval lasts across usabl upgrades. ' +
  "Codex asks again when the hook's command, name, or timeout changes, when its place among the Stop hooks in this file changes, " +
  'or when the repository moves to another folder.';

// The line a write, update, or already-wired message gives in a linked Git worktree, before any
// hooks-off warning. In a linked worktree Codex reads the main checkout's hooks file, so a hook
// that exists only here does not run, and Codex shows nothing.
const LINKED_WORKTREE_NOTE =
  "Note: this folder is a linked Git worktree. Codex does not read a linked worktree's own hooks file. " +
  'It reads the one in the main checkout. So Codex runs the hook in this worktree only after the main checkout has ' +
  `${CODEX_HOOKS_PATH} with the hook. Commit the file and bring it into the main checkout.`;

// The last line of a write, update, or already-wired message when .codex/config.toml turns hooks
// off. A line test cannot tell which table the line is in, so it says "Under [features]".
const HOOKS_TURNED_OFF_WARNING =
  `Warning: ${CODEX_CONFIG_TOML_PATH} sets hooks or codex_hooks to false. Under [features], that setting turns Codex hooks off, ` +
  'and Codex then does not run the usabl Stop hook. Remove the line, or set it to true.';

function manualStep(): string {
  return [
    `Add this Stop hook to ${CODEX_HOOKS_PATH} by hand:`,
    `  "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": ${JSON.stringify(CODEX_STOP_HOOK_COMMAND)}, "timeout": ${CODEX_STOP_TIMEOUT_SECONDS}, "statusMessage": ${JSON.stringify(CODEX_STOP_HOOK_NAME)} } ] } ] }`,
    'Then start Codex in this repository, run /hooks, and trust the usabl Stop hook. Codex skips it until you do.',
  ].join('\n');
}

// The same hook as a TOML table for .codex/config.toml. The command holds no backslash and no
// control character, and its only double quotes become \" in JSON, so JSON.stringify gives a valid
// TOML basic string for it. The name holds only letters and spaces.
function tomlManualStep(): string {
  return [
    `Add this Stop hook to ${CODEX_CONFIG_TOML_PATH} by hand:`,
    '',
    '[[hooks.Stop]]',
    '',
    '[[hooks.Stop.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(CODEX_STOP_HOOK_COMMAND)}`,
    `timeout = ${CODEX_STOP_TIMEOUT_SECONDS}`,
    `statusMessage = ${JSON.stringify(CODEX_STOP_HOOK_NAME)}`,
    '',
    'Then start Codex in this repository, run /hooks, and trust the usabl Stop hook. Codex skips it until you do.',
  ].join('\n');
}

// A refusal ends with the manual step, except for a Stop entry with no hooks: a hook added by hand
// after that entry would recreate the case refused, so that refusal ends after its own sentence.
function refuse(reason: string, cause: CodexRefusalCause = 'other'): CodexPlan {
  const message = cause === 'empty-stop-entry' ? reason : `${reason}\n${manualStep()}`;
  return { action: 'refuse', path: CODEX_HOOKS_PATH, reason: message, cause };
}

// The first segment of a TOML key as written, with the quotes of a quoted key taken off, and the
// rest after the first dot. `escaped` is true when a double-quoted first segment holds a
// backslash: an escape such as \u006f can decode to a letter, so the segment may name hooks
// without spelling it. A single-quoted segment is a literal string, and TOML reads no escape in
// it, so it names hooks only when its text is exactly hooks, and `escaped` is false for it.
// Only what the line test below needs; it is not a TOML parser.
function splitTomlKey(text: string): { first: string; rest: string; escaped: boolean } {
  const trimmed = text.trim();
  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    const end = trimmed.indexOf(quote, 1);
    if (end < 0) {
      return { first: trimmed, rest: '', escaped: quote === '"' && trimmed.includes('\\') };
    }
    const first = trimmed.slice(1, end);
    const after = trimmed.slice(end + 1).trim();
    return { first, rest: after.startsWith('.') ? after.slice(1) : after, escaped: quote === '"' && first.includes('\\') };
  }
  const dot = trimmed.indexOf('.');
  return dot < 0
    ? { first: trimmed, rest: '', escaped: false }
    : { first: trimmed.slice(0, dot).trim(), rest: trimmed.slice(dot + 1), escaped: false };
}

// True when a key names hooks, or may: hooks itself outside the trust state table, or a
// double-quoted first segment with a backslash.
function namesHooks(key: { first: string; rest: string; escaped: boolean }): boolean {
  return key.escaped || (key.first === 'hooks' && !isTrustState(key.rest));
}

// One segment of a TOML key as written, with the quotes of a quoted segment taken off. `escaped`
// is true for a double-quoted segment that holds a backslash, which may decode to any name.
interface TomlKeySegment {
  text: string;
  escaped: boolean;
}

// The key at the start of `text`, one segment per dot, and the text after it. Each segment is bare,
// single-quoted, or double-quoted, with spaces allowed around each dot. Null when `text` does not
// start with a key. Only what the line tests below need; it is not a TOML parser.
function readTomlKey(text: string): { segments: TomlKeySegment[]; rest: string } | null {
  const segments: TomlKeySegment[] = [];
  let at = 0;
  for (;;) {
    while (text[at] === ' ' || text[at] === '\t') {
      at += 1;
    }
    const quote = text[at];
    if (quote === "'") {
      const end = text.indexOf("'", at + 1);
      if (end < 0) {
        return null;
      }
      segments.push({ text: text.slice(at + 1, end), escaped: false });
      at = end + 1;
    } else if (quote === '"') {
      let end = at + 1;
      let escaped = false;
      while (end < text.length && text[end] !== '"') {
        if (text[end] === '\\') {
          escaped = true;
          end += 1;
        }
        end += 1;
      }
      if (end >= text.length) {
        return null;
      }
      segments.push({ text: text.slice(at + 1, end), escaped });
      at = end + 1;
    } else {
      const bare = /^[A-Za-z0-9_-]+/.exec(text.slice(at));
      if (bare === null) {
        return null;
      }
      segments.push({ text: bare[0], escaped: false });
      at += bare[0].length;
    }
    while (text[at] === ' ' || text[at] === '\t') {
      at += 1;
    }
    if (text[at] !== '.') {
      return { segments, rest: text.slice(at) };
    }
    at += 1;
  }
}

// True when a key segment is this name, or may be: a double-quoted segment with a backslash.
function segmentIs(segment: TomlKeySegment | undefined, name: string): boolean {
  return segment !== undefined && (segment.escaped || segment.text === name);
}

// True when a key segment names the hooks feature, by its name or by its older name.
function namesHooksFeature(segment: TomlKeySegment | undefined): boolean {
  return segmentIs(segment, 'hooks') || segmentIs(segment, 'codex_hooks');
}

// True for a line whose whole key is hooks, bare or quoted, set to true or false. It is Codex's
// documented switch for hooks under [features], not a hook declaration.
function isHooksSwitchLine(line: string): boolean {
  const key = readTomlKey(line);
  const only = key !== null && key.segments.length === 1 ? key.segments[0] : undefined;
  return only !== undefined && !only.escaped && only.text === 'hooks' && /^=\s*(?:true|false)\s*(?:#.*)?$/.test(key?.rest ?? '');
}

// True when a key path names Codex's trust state, [hooks.state...], which is not a declaration.
function isTrustState(rest: string): boolean {
  return splitTomlKey(rest).first === 'state';
}

/**
 * True when .codex/config.toml may declare hooks inline. Codex loads hooks from both files when a
 * folder declares them in both, so a usabl hook in hooks.json would run next to a Stop hook usabl
 * cannot see. usabl has no TOML parser, so it tests each line: a table header whose key starts
 * with hooks, or a key at the start of a line that starts with hooks. The trust state table,
 * [hooks.state...], does not count, and neither does a line whose whole key is hooks, bare or
 * quoted, set to true or false, which is the switch under [features]. A double-quoted first key segment with a backslash counts,
 * since it may decode to hooks. A single-quoted one is a literal string with no escapes, so it
 * counts only when its text is exactly hooks. A line inside a multi-line string can match too, and
 * then the installer refuses: when in doubt, refuse.
 */
export function tomlDeclaresHooks(text: string): boolean {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      const header = /^\[\[?([^\]]*)\]/.exec(line);
      if (namesHooks(splitTomlKey(header?.[1] ?? line.replace(/^\[+/, '')))) {
        return true;
      }
      continue;
    }
    if (isHooksSwitchLine(line)) {
      continue;
    }
    const assignment = line.indexOf('=');
    if (namesHooks(splitTomlKey(assignment < 0 ? line : line.slice(0, assignment)))) {
      return true;
    }
  }
  return false;
}

// A value of false, then the end of the line, a comment, or the comma or brace of an inline table.
const FALSE_VALUE = /^=\s*false\s*(?:[,}#]|$)/;

// True when an inline table, the text after its opening brace, may set the hooks feature to false.
// It tries a key after the brace and after each comma, even a comma inside a string, so it may find
// a key that is not there, and then the installer only warns.
function inlineTurnsHooksOff(body: string): boolean {
  for (let at = 0; at >= 0; at = body.indexOf(',', at + 1)) {
    const key = readTomlKey(at === 0 ? body : body.slice(at + 1));
    if (key !== null && key.segments.length === 1 && namesHooksFeature(key.segments[0]) && FALSE_VALUE.test(key.rest)) {
      return true;
    }
  }
  return false;
}

/**
 * True when a line of .codex/config.toml that is not a comment sets hooks or codex_hooks to false.
 * Under [features], that turns Codex hooks off, and Codex then runs no hook from hooks.json. TOML
 * reads a quoted key as the same key, so each key segment is read as written: bare, single-quoted,
 * or double-quoted. A line counts when its key is hooks or codex_hooks, alone or after features, and
 * its value is false, or when features is given an inline table that holds such a key set to false.
 * A double-quoted segment with a backslash counts as a match, since it may decode to the name.
 * This is a line test, not a TOML parser: it cannot tell which table a bare hooks = false sits in,
 * so the messages that use it say "Under [features]". When in doubt it answers true, and then the
 * installer only prints a warning.
 */
export function tomlTurnsHooksOff(text: string): boolean {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#') || line.startsWith('[')) {
      continue;
    }
    const key = readTomlKey(line);
    if (key === null) {
      continue;
    }
    const [first, second] = key.segments;
    const length = key.segments.length;
    const switchKey = (length === 1 && namesHooksFeature(first)) || (length === 2 && segmentIs(first, 'features') && namesHooksFeature(second));
    if (switchKey && FALSE_VALUE.test(key.rest)) {
      return true;
    }
    const inline = /^=\s*\{(.*)$/.exec(key.rest);
    if (length === 1 && segmentIs(first, 'features') && inline !== null && inlineTurnsHooksOff(inline[1] ?? '')) {
      return true;
    }
  }
  return false;
}

// Read the Stop hooks and count usabl's own and everything else. Anything under Stop that is not
// usabl's own command (a person's command, or a hook usabl does not understand) counts as other.
function classifyStop(stop: unknown[]): { usabl: number; other: number } | null {
  let usabl = 0;
  let other = 0;
  for (const entry of stop) {
    if (!isRecord(entry)) {
      return null;
    }
    const entryHooks = entry['hooks'];
    if (entryHooks === undefined) {
      continue;
    }
    if (!Array.isArray(entryHooks)) {
      return null;
    }
    for (const hook of entryHooks) {
      if (!isRecord(hook)) {
        return null;
      }
      if (isUsablHook(hook)) {
        usabl += 1;
      } else {
        other += 1;
      }
    }
  }
  return { usabl, other };
}

// The usabl Stop hooks, in order.
function usablHooks(stop: unknown[]): Array<Record<string, unknown>> {
  const found: Array<Record<string, unknown>> = [];
  for (const entry of stop) {
    if (!isRecord(entry) || !Array.isArray(entry['hooks'])) {
      continue;
    }
    for (const hook of entry['hooks']) {
      if (isUsablHook(hook)) {
        found.push(hook);
      }
    }
  }
  return found;
}

/**
 * What planCodex may ask beyond the project's files. linkedWorktree answers whether the folder is
 * inside a linked Git worktree, or null when it cannot tell. Without it, no worktree is assumed.
 */
export interface CodexProbes {
  linkedWorktree?: () => Promise<boolean | null>;
}

export async function planCodex(fs: InstallFs, probes: CodexProbes = {}): Promise<CodexPlan> {
  // Asked only for a plan that writes or confirms the hook. Only a plain true counts.
  const inLinkedWorktree = async (): Promise<boolean> => (await probes.linkedWorktree?.()) === true;
  const toml = await fs.readFile(CODEX_CONFIG_TOML_PATH);
  const hooksTurnedOff = toml !== null && tomlTurnsHooksOff(toml);
  if (toml !== null && tomlDeclaresHooks(toml)) {
    return {
      action: 'refuse',
      path: CODEX_CONFIG_TOML_PATH,
      reason:
        `Refusing to change ${CODEX_HOOKS_PATH}: ${CODEX_CONFIG_TOML_PATH} declares hooks, and usabl cannot read TOML, so it cannot ` +
        'tell whether a Stop hook is there. Codex loads hooks from both files, so two Stop hooks could both run. ' +
        `usabl left both files as they are.\n${tomlManualStep()}`,
      cause: 'inline-hooks',
    };
  }

  const raw = await fs.readFile(CODEX_HOOKS_PATH);
  if (raw === null) {
    return { action: 'write', path: CODEX_HOOKS_PATH, contents: draftContents(), hooksTurnedOff, linkedWorktree: await inLinkedWorktree() };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return refuse(`Refusing to merge into ${CODEX_HOOKS_PATH}: it is not valid JSON.`);
  }
  if (!isRecord(parsed)) {
    return refuse(`Refusing to merge into ${CODEX_HOOKS_PATH}: its top level is not a JSON object.`);
  }
  const hooks = parsed['hooks'];
  if (hooks !== undefined && !isRecord(hooks)) {
    return refuse(`Refusing to merge into ${CODEX_HOOKS_PATH}: "hooks" is not a JSON object.`);
  }
  const stop = isRecord(hooks) ? hooks['Stop'] : undefined;
  if (stop !== undefined && !Array.isArray(stop)) {
    return refuse(`Refusing to merge into ${CODEX_HOOKS_PATH}: "hooks.Stop" is not a JSON array.`);
  }

  const counts = Array.isArray(stop) ? classifyStop(stop) : { usabl: 0, other: 0 };
  if (counts === null) {
    return refuse(`Refusing to merge into ${CODEX_HOOKS_PATH}: its Stop hook shape is not one usabl can safely edit.`);
  }
  if (counts.other > 0) {
    // Codex runs every matching hook, and launches them at the same time, so a second Stop hook
    // would run beside usabl's. The person decides how the two fit together.
    return refuse(
      `Refusing to change ${CODEX_HOOKS_PATH}: it already has a Stop hook usabl does not recognize. Two Stop hooks would both run.`,
    );
  }
  if (counts.usabl > 1) {
    // Collapsing several usabl hooks to one could drop a field a person set, and leaving them
    // reports already wired while two hooks both run.
    return refuse(
      `Refusing to change ${CODEX_HOOKS_PATH}: it has more than one usabl Stop hook, and two would both run. Reconcile them to a single usabl Stop hook by hand.`,
    );
  }
  // The usabl hook as the person wrote it, read before anything is changed.
  const original = Array.isArray(stop) ? usablHooks(stop)[0] : undefined;
  if (original === undefined && Array.isArray(stop) && stop.length > 0) {
    // Every entry here has no hooks, since another Stop hook was refused above. Codex keys trust
    // by the hook's place in this list, so a usabl hook added after such an entry would move, and
    // be switched off, once the entry is removed.
    return refuse(
      `Refusing to change ${CODEX_HOOKS_PATH}: its Stop list has an entry with no hooks. Codex ties its trust to a hook's place ` +
        'in that list, so usabl adds its hook only to an empty list. Remove the entry, then run usabl install --codex again.',
      'empty-stop-entry',
    );
  }
  const ownedTimeout = original?.['timeout'];
  if (isUnmatchableTimeout(ownedTimeout)) {
    // The number is the person's own setting from this file, not page text.
    const reason =
      `Refusing to change ${CODEX_HOOKS_PATH}: the usabl Stop hook's "timeout" is ${ownedTimeout}, which is not a whole ` +
      `number of seconds from ${MIN_HOST_TIMEOUT_SECONDS} to 999999, so usabl cannot pass the same limit to its own deadline. ` +
      'usabl left the file as it is. Set "timeout" to whole seconds, then run usabl install --codex again.';
    return refuse(reason, 'unmatchable');
  }

  // Build the merged object without touching the original, so a refusal never leaves a half
  // written file. Only the usabl hook's command, timeout, and missing name, or a new Stop entry,
  // change.
  const updated = structuredClone(parsed) as Record<string, unknown>;
  const updatedHooks = isRecord(updated['hooks']) ? (updated['hooks'] as Record<string, unknown>) : {};
  updated['hooks'] = updatedHooks;
  const updatedStop = Array.isArray(updatedHooks['Stop']) ? (updatedHooks['Stop'] as unknown[]) : [];
  updatedHooks['Stop'] = updatedStop;
  const owned = usablHooks(updatedStop)[0];
  if (owned === undefined) {
    // The Stop list is empty (anything else was refused above), so usabl's is the only entry, and
    // no entry sits before it to move its place in the list.
    updatedStop.push(canonicalStopEntry());
  } else {
    const seconds = rewriteLimit(owned);
    owned['command'] = codexStopHookCommand(seconds);
    owned['timeout'] = seconds;
  }

  // The name is added only after this comparison. Codex ties trust to the name too, so adding one
  // to a hook that is otherwise right would switch it off for every developer, and that hook is
  // left as it is. A hook rewritten for its timeout needs trust again anyway, so it gets the name
  // then, unless it has a statusMessage of its own, which is kept.
  if (JSON.stringify(updated) === JSON.stringify(parsed)) {
    return { action: 'already-wired', path: CODEX_HOOKS_PATH, hooksTurnedOff, linkedWorktree: await inLinkedWorktree() };
  }
  const addsName = owned !== undefined && !Object.hasOwn(owned, 'statusMessage');
  if (addsName) {
    owned['statusMessage'] = CODEX_STOP_HOOK_NAME;
  }
  const problem = original === undefined ? null : codexStopHookTimeoutProblem(original);
  return {
    action: 'update',
    path: CODEX_HOOKS_PATH,
    contents: `${JSON.stringify(updated, null, 2)}\n`,
    reason: owned === undefined ? 'add-missing' : 'timeout',
    ...(problem === null ? {} : { timeoutProblem: problem }),
    addsName,
    hooksTurnedOff,
    linkedWorktree: await inLinkedWorktree(),
  };
}

function parsedStop(parsed: Record<string, unknown>): unknown[] {
  const hooks = parsed['hooks'];
  const stop = isRecord(hooks) ? hooks['Stop'] : undefined;
  return Array.isArray(stop) ? stop : [];
}

// What the hook's time limit is for, in the words an install message carries.
function limitNote(contents: string): string {
  let seconds = CODEX_STOP_TIMEOUT_SECONDS;
  try {
    const parsed: unknown = JSON.parse(contents);
    const hook = isRecord(parsed) ? usablHooks(parsedStop(parsed))[0] : undefined;
    if (hook !== undefined && typeof hook['timeout'] === 'number') {
      seconds = hook['timeout'];
    }
  } catch {
    // The plan wrote these contents, so they parse. The default is the fallback all the same.
  }
  return (
    ` The hook's timeout is ${seconds} seconds, and ${STOP_HOOK_TIMEOUT_ENV} in its command matches it, ` +
    'so usabl answers before Codex ends the hook.'
  );
}

// The lines that end a message: the linked worktree note, then the hooks-off warning, each only
// when it applies.
function endLines(plan: { hooksTurnedOff: boolean; linkedWorktree: boolean }): string {
  return (plan.linkedWorktree ? `\n${LINKED_WORKTREE_NOTE}` : '') + (plan.hooksTurnedOff ? `\n${HOOKS_TURNED_OFF_WARNING}` : '');
}

export async function writeCodex(fs: InstallFs, plan: CodexPlan): Promise<InstallResult> {
  if (plan.action === 'write') {
    await fs.writeFile(plan.path, plan.contents);
    return {
      exitCode: 0,
      action: 'written',
      path: plan.path,
      message:
        `Wrote ${plan.path} to run the usabl Stop hook (${CODEX_STOP_HOOK_DISPLAY}).${limitNote(plan.contents)} ` +
        `${TRUST_STEPS} Review this file before you commit it.${endLines(plan)}`,
    };
  }
  if (plan.action === 'update') {
    // A changed command, name, or timeout is a new hook to Codex, so the message says the hook is
    // off until each developer trusts it again. Without that line a person would believe it still runs.
    const named = plan.addsName ? `, and names the hook "${CODEX_STOP_HOOK_NAME}"` : '';
    const change =
      plan.reason === 'timeout'
        ? ` This change sets the usabl hook's command and timeout to match${named}, so Codex treats it as a new hook: it is off until each developer approves it again.`
        : ' This change adds the usabl hook, so it is off until each developer approves it.';
    await fs.writeFile(plan.path, plan.contents);
    return {
      exitCode: 0,
      action: 'written',
      path: plan.path,
      message:
        `Updated the live ${plan.path} to run the usabl Stop hook (${CODEX_STOP_HOOK_DISPLAY}).${limitNote(plan.contents)} ` +
        `${TRUST_STEPS}${change} Review the diff before you commit it.${endLines(plan)}`,
    };
  }
  if (plan.action === 'already-wired') {
    return {
      exitCode: 0,
      action: 'already-wired',
      path: plan.path,
      message:
        `${plan.path} already runs the usabl Stop hook (${CODEX_STOP_HOOK_DISPLAY}). No change. ` +
        'usabl cannot see whether Codex trusts the hook. To check, start Codex in this repository and run /hooks.' +
        endLines(plan),
    };
  }
  return { exitCode: 2, action: 'refused', path: plan.path, message: plan.reason };
}
