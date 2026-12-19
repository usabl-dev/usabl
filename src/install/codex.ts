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
 * exact command text and timeout. So the command is fixed, and the installer never changes it
 * unless the timeout needs to change. usabl never writes Codex's trust state.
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
 * The notice the hook command prints when usabl could not run. Codex shows a systemMessage as a
 * warning, and it would not show a line on stderr, so the command prints this inside one JSON
 * object and exits 0. The stop goes on, and the person sees that nothing was checked.
 *
 * This text is part of the hook command, and so is every other part of codexStopHookCommand.
 * Codex ties a developer's trust to the exact command text. A change to any of it makes every
 * developer approve the hook again with /hooks, and Codex skips the hook, and shows nothing, until
 * they do. It is a constant of its own, not the not-installed line the other hosts share, so a
 * rewording there cannot change this command.
 *
 * It holds only letters, digits, spaces, and the characters . , - so it needs no escape in JSON
 * or inside a single-quoted shell word, and a person can read the command as Codex shows it.
 */
export const CODEX_HOOK_NOT_RUN_TEXT =
  'NOT verified - the usabl Stop hook could not run, so nothing was checked on this stop. ' +
  'usabl is not installed in this project, or it could not start. ' +
  'Install usabl in this project, then run usabl doctor.';

// Everything in the command after the time limit. Codex runs it with the user's login shell
// ($SHELL -lc, or /bin/sh), so it uses only syntax that bash, zsh, and sh read the same way: one
// level of single quotes and no backslash. npm exec --no runs the usabl installed in the project,
// or a global one, and never downloads a package. npm's own output is silenced. usabl's stop-hook
// command exits 0 when it answers, so the echo runs only when usabl did not run. It is written out
// here, not built from the prefix the other hosts share, so no change elsewhere can move it.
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
// There is no older command form to migrate: this is the first Codex hook usabl writes.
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
export type CodexRefusalCause = 'inline-hooks' | 'unmatchable' | 'other';

export type CodexPlan =
  | { action: 'write'; path: string; contents: string }
  | { action: 'update'; path: string; contents: string; reason: CodexUpdateReason; timeoutProblem?: CodexTimeoutProblem }
  | { action: 'already-wired'; path: string }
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

function canonicalStopEntry(): { hooks: Array<{ type: string; command: string; timeout: number }> } {
  return { hooks: [{ type: 'command', command: CODEX_STOP_HOOK_COMMAND, timeout: CODEX_STOP_TIMEOUT_SECONDS }] };
}

function draftContents(): string {
  return `${JSON.stringify({ hooks: { Stop: [canonicalStopEntry()] } }, null, 2)}\n`;
}

// What to do once the hook is in the file. Codex skips a hook nobody trusted, and says nothing
// when it does, so a person who stops here would believe the hook runs.
const TRUST_STEPS =
  'Codex runs the hook only after you approve it: start Codex in this repository, run /hooks, review the usabl Stop hook, and trust it. ' +
  'Each developer does this once on their own machine. Until then Codex skips the hook, shows nothing when it stops, and nothing is checked. ' +
  'The approval lasts across usabl upgrades. Codex asks again only when the hook\'s command or timeout changes, ' +
  'or when another Stop hook is added before it in this file.';

function manualStep(): string {
  return [
    `Add this Stop hook to ${CODEX_HOOKS_PATH} by hand:`,
    `  "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": ${JSON.stringify(CODEX_STOP_HOOK_COMMAND)}, "timeout": ${CODEX_STOP_TIMEOUT_SECONDS} } ] } ] }`,
    'Then start Codex in this repository, run /hooks, and trust the usabl Stop hook. Codex skips it until you do.',
  ].join('\n');
}

// The same hook as a TOML table for .codex/config.toml. The command holds no backslash and no
// control character, and its only double quotes become \" in JSON, so JSON.stringify gives a valid
// TOML basic string for it.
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
    '',
    `Or move the hooks in ${CODEX_CONFIG_TOML_PATH} to ${CODEX_HOOKS_PATH}, then run usabl install --codex again.`,
    'Then start Codex in this repository, run /hooks, and trust the usabl Stop hook. Codex skips it until you do.',
  ].join('\n');
}

function refuse(reason: string, cause: CodexRefusalCause = 'other'): CodexPlan {
  return { action: 'refuse', path: CODEX_HOOKS_PATH, reason: `${reason}\n${manualStep()}`, cause };
}

// The first segment of a TOML key as written, with the quotes of a quoted key taken off, and the
// rest after the first dot. Only what the line test below needs; it is not a TOML parser.
function splitTomlKey(text: string): { first: string; rest: string } {
  const trimmed = text.trim();
  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    const end = trimmed.indexOf(quote, 1);
    if (end < 0) {
      return { first: trimmed, rest: '' };
    }
    const after = trimmed.slice(end + 1).trim();
    return { first: trimmed.slice(1, end), rest: after.startsWith('.') ? after.slice(1) : after };
  }
  const dot = trimmed.indexOf('.');
  return dot < 0 ? { first: trimmed, rest: '' } : { first: trimmed.slice(0, dot).trim(), rest: trimmed.slice(dot + 1) };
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
 * [hooks.state...], does not count. A line inside a multi-line string can match too, and then the
 * installer refuses: when in doubt, refuse.
 */
export function tomlDeclaresHooks(text: string): boolean {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      const header = /^\[\[?([^\]]*)\]/.exec(line);
      const key = splitTomlKey(header?.[1] ?? line.replace(/^\[+/, ''));
      if (key.first === 'hooks' && !isTrustState(key.rest)) {
        return true;
      }
      continue;
    }
    const assignment = line.indexOf('=');
    const key = splitTomlKey(assignment < 0 ? line : line.slice(0, assignment));
    if (key.first === 'hooks' && !isTrustState(key.rest)) {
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

export async function planCodex(fs: InstallFs): Promise<CodexPlan> {
  const toml = await fs.readFile(CODEX_CONFIG_TOML_PATH);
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
    return { action: 'write', path: CODEX_HOOKS_PATH, contents: draftContents() };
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
  // written file. Only the usabl hook's command and timeout, or a new Stop entry, change.
  const updated = structuredClone(parsed) as Record<string, unknown>;
  const updatedHooks = isRecord(updated['hooks']) ? (updated['hooks'] as Record<string, unknown>) : {};
  updated['hooks'] = updatedHooks;
  const updatedStop = Array.isArray(updatedHooks['Stop']) ? (updatedHooks['Stop'] as unknown[]) : [];
  updatedHooks['Stop'] = updatedStop;
  const owned = usablHooks(updatedStop)[0];
  if (owned === undefined) {
    // The file has no other Stop hook (that was refused above), so usabl's is the only one, and no
    // hook sits before it to move its place in the list.
    updatedStop.push(canonicalStopEntry());
  } else {
    const seconds = rewriteLimit(owned);
    owned['command'] = codexStopHookCommand(seconds);
    owned['timeout'] = seconds;
  }

  if (JSON.stringify(updated) === JSON.stringify(parsed)) {
    return { action: 'already-wired', path: CODEX_HOOKS_PATH };
  }
  const problem = original === undefined ? null : codexStopHookTimeoutProblem(original);
  return {
    action: 'update',
    path: CODEX_HOOKS_PATH,
    contents: `${JSON.stringify(updated, null, 2)}\n`,
    reason: owned === undefined ? 'add-missing' : 'timeout',
    ...(problem === null ? {} : { timeoutProblem: problem }),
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

export async function writeCodex(fs: InstallFs, plan: CodexPlan): Promise<InstallResult> {
  if (plan.action === 'write') {
    await fs.writeFile(plan.path, plan.contents);
    return {
      exitCode: 0,
      action: 'written',
      path: plan.path,
      message:
        `Wrote ${plan.path} to run the usabl Stop hook (${CODEX_STOP_HOOK_DISPLAY}).${limitNote(plan.contents)} ` +
        `${TRUST_STEPS} Review this file before you commit it.`,
    };
  }
  if (plan.action === 'update') {
    // A changed command or timeout is a new hook to Codex, so the message says the hook is off
    // until each developer trusts it again. Without that line a person would believe it still runs.
    const change =
      plan.reason === 'timeout'
        ? ' This change sets the usabl hook\'s command and timeout to match, so Codex treats it as a new hook: it is off until each developer approves it again.'
        : ' This change adds the usabl hook, so it is off until each developer approves it.';
    await fs.writeFile(plan.path, plan.contents);
    return {
      exitCode: 0,
      action: 'written',
      path: plan.path,
      message:
        `Updated the live ${plan.path} to run the usabl Stop hook (${CODEX_STOP_HOOK_DISPLAY}).${limitNote(plan.contents)} ` +
        `${TRUST_STEPS}${change} Review the diff before you commit it.`,
    };
  }
  if (plan.action === 'already-wired') {
    return {
      exitCode: 0,
      action: 'already-wired',
      path: plan.path,
      message:
        `${plan.path} already runs the usabl Stop hook (${CODEX_STOP_HOOK_DISPLAY}). No change. ` +
        'usabl cannot see whether Codex trusts the hook. To check, start Codex in this repository and run /hooks.',
    };
  }
  return { exitCode: 2, action: 'refused', path: plan.path, message: plan.reason };
}
