/**
 * CLI surface helpers that parse flags and project a gated Result.
 * This module formats output only.
 * It must never run checks, decide a verdict, or mutate the Result.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { GitReader, Result } from '../contracts/index.js';
import { formatSummary } from '../output/summary.js';
import { scrubPublishedResult } from './scrub.js';
import type { StopHookHost } from './stop-hook-deadline.js';

// The one integration each install run wires. Exactly one per invocation.
export type InstallTarget = 'browser' | 'overlay' | 'claude' | 'claude-skill' | 'cursor' | 'codex' | 'codex-skill' | 'ci' | 'docs-ci' | 'branch-rule';

// The flags that name an install target, in the order the refusal message lists them.
// --ci is dual-purpose: it keeps its CI-mode meaning on check and only names a target
// under the install command, so it appears here for target counting as well. --docs-ci is
// a distinct target from --ci: it wires the docs gate, which builds and serves the rendered
// documentation rather than the app dev server. --claude-skill is a distinct target from
// --claude: --claude wires the Stop hook that gates continuation, while --claude-skill writes
// the on-demand /usabl-check skill the assistant runs during implementation. --codex is
// dual-purpose like --cursor: it names the Codex Stop hook target under install, and the Codex
// protocol on stop-hook.
// --codex-skill is a distinct target from --codex, as --claude-skill is from --claude: it
// writes the usabl-check and usabl-fix skills for Codex.
export const INSTALL_TARGET_FLAGS = [
  '--browser',
  '--overlay',
  '--claude',
  '--claude-skill',
  '--cursor',
  '--codex',
  '--codex-skill',
  '--ci',
  '--docs-ci',
  '--branch-rule',
] as const;

export interface CliOptions {
  // The command name as typed. CLI_COMMANDS in ./cli-commands.ts lists every command usabl knows;
  // a name it does not list is refused before any command runs.
  command: string;
  // Where in argv the parser read the command word. Absent when no word named a command, so the
  // command is the default check. A command that reads its own arguments removes the word at this
  // position, never the first token that has the same text, which could be a flag's value.
  commandIndex?: number;
  staticOnly: boolean;
  // Render the docs artifacts as an accessible HTML page instead of JSON.
  // Only the docs command reads this; every other command ignores it.
  html: boolean;
  // Document every in-scope surface, not only the ones the change touched. Only the docs command
  // reads this; every other command ignores it.
  all: boolean;
  // Select the docs-manifest onboarding for `usabl init --docs`. Only the init command
  // reads this; every other command ignores it.
  docs: boolean;
  trustedRef: string | null;
  json: boolean;
  ci: boolean;
  configPath: string;
  selfCheck: boolean;
  force: boolean;
  // Init-only: the app folder to draft, relative to the repository root, from `--app <dir>`.
  // Absent unless the flag was given.
  app?: string;
  enforceCheck: 'accessibility' | 'policy' | 'policy-refs' | null;
  floorSubcommand: 'prune' | null;
  // Baseline-only: write a partial floor from only the cleanly scanned screens instead of
  // refusing when coverage is incomplete. Every other command ignores this.
  partial: boolean;
  // Floor-prune-only: also remove absent floor entries this run cannot confirm were fixed, because
  // nothing shows their part of the page rendered. Every other command ignores this.
  unconfirmed: boolean;
  driftSubcommand: 'routes' | 'design' | null;
  // `usabl history record` scans main and writes a record to --out; `usabl history append <file>`
  // adds that record to the local history branch. Every other command ignores these three.
  historySubcommand: 'record' | 'append' | null;
  historyFile: string | null;
  outPath: string | null;
  // `usabl debt ledger`: how long accessibility barriers stay open. `usabl debt overdue`: the
  // overdue debt report the scheduled main-branch check prints. `usabl debt policy [on|off]`: show or
  // set the overdue debt policy. Null for plain `usabl debt`.
  debtSubcommand: 'ledger' | 'overdue' | 'policy' | null;
  // `usabl debt policy on|off`. Absent when no word followed policy, which shows the policy.
  debtPolicyAction?: 'on' | 'off';
  // Baseline-only: `--due <date>`, as typed. When the accepted debt must be fixed. Absent unless
  // the flag was given.
  due?: string;
  // The single install target for `usabl install`, or null when this is not an install
  // run or when zero or several target flags were given (installRefusal handles those).
  installTarget: InstallTarget | null;
  // The host whose protocol `stop-hook` answers in. 'cursor' emits Cursor's followup_message
  // protocol instead of Claude's decision: block, and 'codex' speaks Claude's protocol with Codex's
  // words. Set by --cursor or --codex on the stop-hook command, and 'claude' otherwise. Null when
  // stop-hook got both, which name two hosts: the command then refuses (STOP_HOOK_HOST_CONFLICT).
  stopHookHost: StopHookHost | null;
  // check-only: run the judge's browser. Chromium's sandbox required, service workers blocked, and
  // every request outside the trusted origins aborted, so a blocked screen is a coverage gap.
  isolatedBrowser: boolean;
  // check-only: check what the Stop hook checks, every change since the branch left the trusted
  // branch plus uncommitted changes, and bind the same starting commit into the receipt.
  branchScope: boolean;
  // brief-only: the task's files from `--files <path> [<path> ...]`. Null when the flag was not
  // given, which means the changed files git reports.
  files: string[] | null;
  // verify-only: the subcommand, such as `sensitivity`. Null when none was given.
  verifySubcommand: string | null;
  // verify-only: --app, which also runs the catalog on the configured surfaces. On init, --app takes
  // a folder instead and is read into `app`.
  verifyApp: boolean;
  // verify-only: the surface ids from `--screen <id> [<id> ...]`. Null when the flag was not given.
  screens: string[] | null;
  // verify-calibration-only: recorded capture files from `--transcripts <file> [<file> ...]`. Null
  // when the flag was not given.
  transcripts: string[] | null;
}

// The value flags of serve-build, extract-build, and import. Those commands parse their own
// arguments.
const BUILD_COMMAND_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--dir',
  '--host',
  '--port',
  '--archive',
  '--into',
  '--frame',
  '--owner',
  '--min-target',
]);

function isFlag(value: string): boolean {
  return value.startsWith('-');
}

// Resolve the one install target from the flags actually seen. Only the install command
// consumes these as targets, so `check --ci` never becomes an install run. Zero or several
// targets resolve to null on purpose; installRefusal turns that into an honest refusal
// rather than half-wiring an integration.
function resolveInstallTarget(
  command: string,
  seen: {
    browser: boolean;
    overlay: boolean;
    claude: boolean;
    claudeSkill: boolean;
    cursor: boolean;
    codex: boolean;
    codexSkill: boolean;
    ci: boolean;
    docsCi: boolean;
    branchRule: boolean;
  },
): InstallTarget | null {
  if (command !== 'install') {
    return null;
  }
  const selected: InstallTarget[] = [];
  if (seen.browser) selected.push('browser');
  if (seen.overlay) {
    selected.push('overlay');
  }
  if (seen.claude) {
    selected.push('claude');
  }
  if (seen.claudeSkill) {
    selected.push('claude-skill');
  }
  if (seen.cursor) {
    selected.push('cursor');
  }
  if (seen.codex) {
    selected.push('codex');
  }
  if (seen.codexSkill) {
    selected.push('codex-skill');
  }
  if (seen.ci) {
    selected.push('ci');
  }
  if (seen.docsCi) {
    selected.push('docs-ci');
  }
  if (seen.branchRule) {
    selected.push('branch-rule');
  }
  return selected.length === 1 ? (selected[0] ?? null) : null;
}

export function parseCliArgs(argv: string[]): CliOptions {
  let command: 'check' | 'comment' | 'enforce' | 'floor' | 'drift' | string = 'check';
  let staticOnly = false;
  let html = false;
  let all = false;
  let docs = false;
  let trustedRef: string | null = null;
  let json = false;
  let ci = false;
  let configPath = 'usabl.config.json';
  let selfCheck = false;
  let force = false;
  let app: string | undefined;
  let enforceCheck: CliOptions['enforceCheck'] = null;
  let floorSubcommand: 'prune' | null = null;
  let partial = false;
  let unconfirmed = false;
  let driftSubcommand: 'routes' | 'design' | null = null;
  let historySubcommand: 'record' | 'append' | null = null;
  let historyFile: string | null = null;
  let outPath: string | null = null;
  let debtSubcommand: 'ledger' | 'overdue' | 'policy' | null = null;
  let debtPolicyAction: 'on' | 'off' | undefined;
  let due: string | undefined;
  // Install target flags are tracked separately from the command so the exactly-one rule
  // can be enforced after parsing. --ci reuses the existing `ci` boolean below.
  let overlay = false;
  let claude = false;
  let claudeSkill = false;
  let cursor = false;
  let codex = false;
  let codexSkill = false;
  let docsCi = false;
  let branchRule = false;
  let browser = false;
  let isolatedBrowser = false;
  let branchScope = false;
  let files: string[] | null = null;
  let verifySubcommand: string | null = null;
  let verifyApp = false;
  let screens: string[] | null = null;
  let transcripts: string[] | null = null;
  let commandIndex: number | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) {
      continue;
    }
    if (!isFlag(token)) {
      if (command === 'enforce' && (token === 'accessibility' || token === 'policy' || token === 'policy-refs')) {
        enforceCheck = token;
        continue;
      }
      if (command === 'floor' && token === 'prune') {
        floorSubcommand = 'prune';
        continue;
      }
      if (command === 'drift' && (token === 'routes' || token === 'design')) {
        driftSubcommand = token;
        continue;
      }
      if (command === 'import') {
        // `usabl import figma <file key>`: the import command reads its own words, so a file key
        // is never taken for a command name.
        continue;
      }
      if (command === 'history' && historySubcommand === null && (token === 'record' || token === 'append')) {
        historySubcommand = token;
        continue;
      }
      if (command === 'history' && historySubcommand === 'append' && historyFile === null) {
        historyFile = token;
        continue;
      }
      if (command === 'debt' && debtSubcommand === null && (token === 'ledger' || token === 'overdue' || token === 'policy')) {
        debtSubcommand = token;
        continue;
      }
      if (command === 'debt' && debtSubcommand === 'policy' && debtPolicyAction === undefined && (token === 'on' || token === 'off')) {
        debtPolicyAction = token;
        continue;
      }
      if (command === 'verify' && verifySubcommand === null) {
        // Any word, so an unknown subcommand is refused by name instead of read as a command.
        verifySubcommand = token;
        continue;
      }
      command = token;
      commandIndex = index;
      if (command !== 'enforce') {
        enforceCheck = null;
      }
      if (command !== 'floor') {
        floorSubcommand = null;
      }
      if (command !== 'drift') {
        driftSubcommand = null;
      }
      if (command !== 'history') {
        historySubcommand = null;
        historyFile = null;
      }
      if (command !== 'debt') {
        debtSubcommand = null;
        debtPolicyAction = undefined;
      }
      if (command !== 'verify') {
        verifySubcommand = null;
      }
      continue;
    }
    if (token === '--static-only') {
      staticOnly = true;
      continue;
    }
    if (token === '--html') {
      html = true;
      continue;
    }
    if (token === '--all') {
      // docs-only: document the whole app instead of the change.
      all = true;
      continue;
    }
    if (token === '--docs') {
      // init-only: draft a usabl.docs.json for the detected docs format.
      docs = true;
      continue;
    }
    if (token === '--partial') {
      // baseline-only: floor only the cleanly scanned screens instead of refusing on gaps.
      partial = true;
      continue;
    }
    if (token === '--unconfirmed') {
      // floor-prune-only: remove absent entries the run cannot confirm were fixed, on purpose.
      unconfirmed = true;
      continue;
    }
    if (token === '--docs-ci') {
      // install-only target: wire the docs gate workflow.
      docsCi = true;
      continue;
    }
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--ci') {
      ci = true;
      continue;
    }
    if (token === '--isolated-browser') {
      isolatedBrowser = true;
      continue;
    }
    if (token === '--branch-scope') {
      branchScope = true;
      continue;
    }
    if (token === '--self-check') {
      selfCheck = true;
      continue;
    }
    if (token === '--overlay') {
      overlay = true;
      continue;
    }
    if (token === '--claude') {
      claude = true;
      continue;
    }
    if (token === '--claude-skill') {
      // install-only target: write the on-demand /usabl-check skill file. Distinct from
      // --claude, which wires the Stop hook. Exact-match so it never shadows --claude.
      claudeSkill = true;
      continue;
    }
    if (token === '--cursor') {
      // install-only target: write the Cursor /usabl-check command and UI rule.
      cursor = true;
      continue;
    }
    if (token === '--codex') {
      // install target: write the Codex Stop hook. On stop-hook: answer in Codex's protocol.
      codex = true;
      continue;
    }
    if (token === '--codex-skill') {
      // install-only target: write the usabl-check and usabl-fix skills for Codex. Distinct from
      // --codex, which wires the Stop hook. Exact-match so it never shadows --codex.
      codexSkill = true;
      continue;
    }
    if (token === '--browser') {
      browser = true;
      continue;
    }
    if (token === '--branch-rule') {
      branchRule = true;
      continue;
    }
    if (token === '--force') {
      // Init-only overwrite of draft policy files. This is not a gate bypass.
      force = true;
      continue;
    }
    if (token === '--app' && command === 'verify') {
      // verify-only: also run the catalog on the app's own screens. It takes no value here.
      verifyApp = true;
      continue;
    }
    if (token === '--screen') {
      // verify-only: every id up to the next flag is a surface id to measure.
      const values: string[] = [];
      while (index + 1 < argv.length) {
        const value = argv[index + 1];
        if (value === undefined || isFlag(value)) {
          break;
        }
        values.push(value);
        index += 1;
      }
      if (values.length === 0) {
        throw new Error('--screen requires at least one surface id, such as --screen settings');
      }
      screens = [...(screens ?? []), ...values];
      continue;
    }
    if (token === '--transcripts') {
      // verify-calibration-only: every path up to the next flag is a recorded capture file.
      const values: string[] = [];
      while (index + 1 < argv.length) {
        const value = argv[index + 1];
        if (value === undefined || isFlag(value)) {
          break;
        }
        values.push(value);
        index += 1;
      }
      if (values.length === 0) {
        throw new Error('--transcripts requires at least one file, such as --transcripts orca-run-1.json');
      }
      transcripts = [...(transcripts ?? []), ...values];
      continue;
    }
    if (token === '--app') {
      // init-only: draft the config for one app folder in a repository that holds several.
      const value = argv[index + 1];
      if (value === undefined || isFlag(value)) {
        throw new Error('--app requires a value: the app folder, relative to the repository root');
      }
      app = value;
      index += 1;
      continue;
    }
    if (token === '--trusted-ref') {
      const value = argv[index + 1];
      if (value === undefined || isFlag(value)) {
        throw new Error('--trusted-ref requires a value, such as --trusted-ref origin/main');
      }
      trustedRef = value;
      index += 1;
      continue;
    }
    if (token === '--files') {
      // brief-only: every path up to the next flag is a file of the task. A path is never taken for
      // a command name or a subcommand.
      const values: string[] = [];
      while (index + 1 < argv.length) {
        const value = argv[index + 1];
        if (value === undefined || isFlag(value)) {
          break;
        }
        values.push(value);
        index += 1;
      }
      if (values.length === 0) {
        throw new Error('--files requires at least one path, such as --files src/App.tsx');
      }
      files = [...(files ?? []), ...values];
      continue;
    }
    if (token === '--due') {
      // baseline-only: when the debt this baseline accepts must be fixed. Checked by the command.
      const value = argv[index + 1];
      if (value === undefined || isFlag(value)) {
        throw new Error('--due requires a value: a date such as 2027-03-01');
      }
      due = value;
      index += 1;
      continue;
    }
    if (token === '--out') {
      const value = argv[index + 1];
      if (value === undefined || isFlag(value)) {
        throw new Error('--out requires a value');
      }
      outPath = value;
      index += 1;
      continue;
    }
    if (BUILD_COMMAND_VALUE_FLAGS.has(token)) {
      // serve-build and extract-build read these with their own strict parsers. Here the value is
      // only stepped over, so a path such as "--dir build" is never taken for a command name.
      const value = argv[index + 1];
      if (value !== undefined && !isFlag(value)) {
        index += 1;
      }
      continue;
    }
    if (token === '--config') {
      const value = argv[index + 1];
      if (value === undefined || isFlag(value)) {
        throw new Error('--config requires a value, such as --config usabl.config.json');
      }
      configPath = value;
      index += 1;
    }
  }

  const installTarget = resolveInstallTarget(command, { browser, overlay, claude, claudeSkill, cursor, codex, codexSkill, ci, docsCi, branchRule });
  // --cursor or --codex on stop-hook switches the output protocol. On install, each is consumed
  // as a target flag and stopHookHost stays 'claude' so the two uses never collide.
  const stopHookHost = command === 'stop-hook' ? stopHookHostFrom(cursor, codex) : 'claude';

  return {
    command,
    ...(commandIndex === undefined ? {} : { commandIndex }),
    staticOnly,
    html,
    all,
    docs,
    trustedRef,
    json,
    ci,
    configPath,
    selfCheck,
    force,
    ...(app === undefined ? {} : { app }),
    enforceCheck,
    floorSubcommand,
    partial,
    unconfirmed,
    driftSubcommand,
    historySubcommand,
    historyFile,
    outPath,
    debtSubcommand,
    ...(debtPolicyAction === undefined ? {} : { debtPolicyAction }),
    ...(due === undefined ? {} : { due }),
    installTarget,
    stopHookHost,
    isolatedBrowser,
    branchScope,
    files,
    verifySubcommand,
    verifyApp,
    screens,
    transcripts,
  };
}

// The host a stop-hook command answers for. Both flags name two hosts, and no answer can be right
// for both, so that is null.
function stopHookHostFrom(cursor: boolean, codex: boolean): StopHookHost | null {
  if (cursor && codex) {
    return null;
  }
  return cursor ? 'cursor' : codex ? 'codex' : 'claude';
}

/**
 * What `usabl stop-hook --cursor --codex` prints, on one line, before it exits 1. Exit 1 is a failed
 * hook that does not block in Claude Code, in Cursor, or in Codex, and the stop goes on. It must
 * never exit 2, which blocks in all three and would hold the person in a loop.
 */
export const STOP_HOOK_HOST_CONFLICT =
  'stop-hook got both --cursor and --codex, so it cannot tell which assistant\'s hook format to answer in, ' +
  'and nothing was checked on this stop. Keep only the flag for the assistant that runs this hook.';

export function installRefusal(opts: Pick<CliOptions, 'command' | 'installTarget'>): { exitCode: 2; message: string } | null {
  // Only the install command has a target to resolve. Everything else passes through.
  if (opts.command !== 'install') {
    return null;
  }
  // Exactly one target is wired per run. Zero or several is ambiguous, so refuse and name
  // every valid target flag rather than half-wire an integration the operator did not choose.
  if (opts.installTarget !== null) {
    return null;
  }
  return {
    exitCode: 2,
    message: `install needs exactly one target flag. Choose one of: ${INSTALL_TARGET_FLAGS.join(', ')}`,
  };
}

// The config file the Stop hook reads, at the project root.
export const ROOT_CONFIG = 'usabl.config.json';

/**
 * --branch-scope is a local check with the Stop hook's scope. The CI gate and a check with a
 * trusted ref have their own scope and policy reads, so a combination is refused, never merged.
 *
 * `root` is the repository root, so a check from a subfolder can name the root config by a path
 * such as ../usabl.config.json. The two paths must match as written, without following links, so
 * a link elsewhere that points at the root file is still another file. With `realOf`, the real
 * paths, with every link followed, must match too, so `x/../usabl.config.json` with `x` a link out
 * of the repository, which matches on paper and opens a file outside, is refused as well.
 */
export function branchScopeRefusal(
  opts: Pick<CliOptions, 'branchScope' | 'configPath' | 'ci' | 'trustedRef' | 'isolatedBrowser'>,
  cwd: string,
  root: string = cwd,
  realOf?: (path: string) => string | null,
): { exitCode: 2; message: string } | null {
  if (!opts.branchScope) {
    return null;
  }
  // The Stop hook plans from usabl.config.json at the root, so a receipt from a check planned with
  // another file would answer a stop that file does not describe.
  const rootConfig = resolve(root, ROOT_CONFIG);
  if (resolve(cwd, opts.configPath) !== rootConfig && resolve(cwd) !== resolve(root) && opts.configPath === ROOT_CONFIG) {
    // From a subfolder, the default name points at a file in that folder, not at the root file.
    return {
      exitCode: 2,
      message:
        `--branch-scope reads ${ROOT_CONFIG} at the project root, the file the Stop hook reads, but this run is in a ` +
        `subfolder, where that name means another file. To fix: run it from the project root, or pass ` +
        `--config ${relative(cwd, rootConfig)}.`,
    };
  }
  // The real path is read from the path as typed: resolve() would drop `x/..` as text, while
  // opening the file follows `x` first.
  const asTyped = isAbsolute(opts.configPath) ? opts.configPath : `${cwd}${sep}${opts.configPath}`;
  if (resolve(cwd, opts.configPath) !== rootConfig || (realOf !== undefined && realOf(asTyped) !== realOf(rootConfig))) {
    return {
      exitCode: 2,
      message:
        `--branch-scope cannot be combined with --config naming another file. The Stop hook reads ${ROOT_CONFIG} ` +
        'at the project root, and a run record from this check answers the next stop, so the check must read the same ' +
        `file. Drop --config to check the branch with ${ROOT_CONFIG}, or drop --branch-scope.`,
    };
  }
  const conflict = opts.ci
    ? '--ci'
    : opts.trustedRef !== null
      ? '--trusted-ref'
      : opts.isolatedBrowser
        ? '--isolated-browser'
        : null;
  if (conflict === null) {
    return null;
  }
  return {
    exitCode: 2,
    message:
      `--branch-scope cannot be combined with ${conflict}. --branch-scope runs the local check a Stop hook runs, ` +
      `and ${conflict} belongs to a CI check. Drop ${conflict} to check the branch locally, or drop --branch-scope.`,
  };
}

export function ciRefusal(opts: Pick<CliOptions, 'ci' | 'trustedRef'>): { exitCode: 2; message: string } | null {
  // CI must pin a trusted ref so a PR cannot edit policy and self-accept in one run.
  return opts.ci && opts.trustedRef === null
    ? { exitCode: 2, message: 'CI mode requires --trusted-ref <git-ref>, such as --trusted-ref origin/main' }
    : null;
}

const REPORT_LABEL = '  accessibility report:';
const REPORT_INDENT = '    ';
const REPORT_WIDTH = 80;

function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

// Wraps the report sentences at 80 columns under the "accessibility report:" label, so a count of
// any width still fits a terminal.
function wrapReport(text: string): string[] {
  const lines: string[] = [];
  let line = REPORT_LABEL;
  for (const word of text.split(' ')) {
    if (line.length + 1 + word.length > REPORT_WIDTH) {
      lines.push(line);
      line = `${REPORT_INDENT}${word}`;
    } else {
      line = `${line} ${word}`;
    }
  }
  lines.push(line);
  return lines;
}

/**
 * What the run measured on the screens this change touches. A screen that failed to open, or was
 * not seen, is still in the Result's screens, as a scan with a gap. Only a scan with no gap was
 * opened and measured, which is the same test the run uses for the screens a receipt covers.
 */
function touchedScreenReport(result: Result): string[] {
  const total = result.screens.length;
  const measured = result.screens.filter((screen) => screen.gaps.length === 0).length;
  const unmeasured = total - measured;
  if (unmeasured === 0) {
    return [
      '  accessibility report: the screens this change touches were still scanned.',
      '    Any accessibility barriers found there are listed above.',
    ];
  }
  const why = (subject: string): string =>
    `${subject} did not open or ${unmeasured === 1 ? 'was' : 'were'} not fully measured. ` +
    'The "not evaluated" lines above say why.';
  if (measured === 0) {
    return wrapReport(`no screen was measured. ${why(`${countOf(total, 'screen')} this change touches`)}`);
  }
  return wrapReport(
    `${measured} of the ${total} screens this change touches ${measured === 1 ? 'was' : 'were'} scanned. ` +
      `Any accessibility barriers found there are listed above. ${why(countOf(unmeasured, 'screen'))}`,
  );
}

/**
 * The next step for a local run that needs approval. On a pull request a code owner approves the
 * change, and the comment there says so. A local run has no pull request, and its most common
 * cause is a new user whose drafted policy files are not committed yet, so it says what clears the
 * state and what the run still reported. It reads the Result and never changes the verdict.
 *
 * `policyRef` is what the run compared policy with. `usabl check --branch-scope` compares it with
 * the commit where the branch left the trusted branch, as CI does, so a committed file still
 * counts as changed there, and committing it is not the way out.
 */
export function localApprovalNextSteps(
  result: Result,
  policyRef: 'last-commit' | 'starting-commit' = 'last-commit',
): string[] {
  if (result.verdict !== 'approval_required') {
    return [];
  }
  if (policyRef === 'starting-commit') {
    const lines = [
      '  next: usabl compared these guarded files with the commit where this',
      '    branch left the trusted branch, as CI compares them with the base of',
      '    the pull request. A file committed on this branch still counts as',
      '    changed, so committing it again does not clear this. On the pull',
      '    request, a code owner approves it. If the change was unintended, put',
      '    the file back as it is at that commit.',
    ];
    if (result.coverage.nothingToCheck) {
      lines.push('  accessibility report: none yet. No UI file changed, so no screen was', '    scanned.');
    } else if (result.screens.length > 0) {
      lines.push(...touchedScreenReport(result));
    }
    return lines;
  }
  const lines = [
    '  next: usabl trusts policy files only after they are committed.',
    '    Review the guarded paths above, then commit them. On a pull request,',
    '    a code owner approves them there.',
  ];
  if (result.coverage.nothingToCheck) {
    lines.push(
      '  accessibility report: none yet. No UI file changed, so no screen was',
      '    scanned. After you commit the policy files, run usabl baseline. It',
      '    scans every mapped screen and records the accessibility barriers it',
      '    finds in .usabl-evidence.json.',
    );
  } else if (result.screens.length > 0) {
    lines.push(...touchedScreenReport(result));
  }
  return lines;
}

export function projectCli(
  result: Result,
  // A note for the verdict line's brackets, in usabl's own words, such as the one for a check
  // that read the branch's own policy. It changes the text only, never the verdict or the JSON.
  options: { verdictNote?: string } = {},
): { exitCode: number; text: string; json: string } {
  // Scrub before any egress so page text and credential-shaped values cannot hijack output. This
  // text and this JSON are what CI publishes, so URLs also lose their query and fragment.
  const safe = scrubPublishedResult(result);
  return {
    exitCode: safe.exitCode,
    text: formatSummary(safe, options.verdictNote),
    json: JSON.stringify(safe, null, 2),
  };
}

/**
 * The changed files of a check with a trusted ref. The merge-base diff covers a CI checkout, and
 * the status paths keep local changes in scope. A listing that fails throws, so the check stops
 * with an error and never runs on a list it could not read. The Stop hook lists its changes with
 * this same function, so a stop and CI cannot list different files for the same branch.
 */
export async function listChangedFiles(
  git: Pick<GitReader, 'diffNameOnly' | 'statusZ'>,
  trustedRef: string,
): Promise<string[]> {
  const diffNames = await git.diffNameOnly(trustedRef);
  const statusPaths = (await git.statusZ()).map((entry) => entry.path);
  return mergeChangedPaths(diffNames, statusPaths);
}

export function mergeChangedPaths(diffNames: string[], statusPaths: string[]): string[] {
  const changed = new Set<string>();
  for (const path of diffNames) {
    if (path.length > 0) {
      changed.add(path);
    }
  }
  for (const path of statusPaths) {
    if (path.length > 0) {
      changed.add(path);
    }
  }
  return [...changed].sort();
}
