/**
 * The CLI command table: every command, what it does, and every flag it takes.
 * Help text and the check that refuses an unknown flag both read this table, so a command or flag
 * the table does not describe cannot be run, and help cannot fall behind the parser.
 * This module formats text only. It must never run a check or decide a verdict.
 */
import { neutralize } from '../primitives/neutralize.js';
import { parseCliArgs } from './cli.js';

export interface CliFlag {
  name: string;
  // The placeholder for the value the flag takes, when it takes one.
  value?: string;
  // Set when the flag takes every value up to the next flag, such as --files a.tsx b.tsx.
  manyValues?: boolean;
  help: string;
}

export interface CliCommand {
  name: string;
  usage: string;
  summary: string;
  flags: readonly CliFlag[];
}

export const HELP_FLAGS: readonly string[] = ['--help', '-h'];

const CONFIG_FLAG: CliFlag = {
  name: '--config',
  value: '<path>',
  help: 'Read the config from this file. Default: usabl.config.json.',
};

const TRUSTED_REF_FLAG: CliFlag = {
  name: '--trusted-ref',
  value: '<git-ref>',
  help: 'Read policy files from this git ref, not from the working tree.',
};

const STATIC_ONLY_FLAG: CliFlag = {
  name: '--static-only',
  help: 'Run no live browser checks. Each one is reported as a gap.',
};

export const CLI_COMMANDS: readonly CliCommand[] = [
  {
    name: 'check',
    usage: 'usabl check [options]',
    summary: 'Check the screens your change touches and print the verdict.',
    flags: [
      { name: '--json', help: 'Print the full result as JSON instead of text.' },
      { name: '--self-check', help: 'Print an advisory result. Exits 0 for any result, 2 or 4 if it cannot run.' },
      STATIC_ONLY_FLAG,
      {
        name: '--trusted-ref',
        value: '<git-ref>',
        help: 'Read policy from this git ref and check the files changed since it.',
      },
      { name: '--ci', help: 'Run as the CI gate. Needs --trusted-ref.' },
      {
        name: '--isolated-browser',
        help: 'Scan as the CI judge: sandbox required, other origins blocked.',
      },
      {
        name: '--branch-scope',
        help: 'Check what the Stop hook checks: all changes on this branch.',
      },
      CONFIG_FLAG,
    ],
  },
  {
    name: 'brief',
    usage: 'usabl brief [--files <path> ...] [options]',
    summary: 'List the screens a task reaches, their checks, and what done means.',
    flags: [
      {
        name: '--files',
        value: '<path> [<path> ...]',
        manyValues: true,
        help: "The task's files. Default: the changed files git reports.",
      },
      { name: '--json', help: 'Print the brief as JSON instead of text.' },
      CONFIG_FLAG,
    ],
  },
  {
    name: 'init',
    usage: 'usabl init [options]',
    summary: 'Draft usabl.config.json and usabl.routes.json from your code.',
    flags: [
      { name: '--docs', help: 'Draft usabl.docs.json for a docs repository instead.' },
      { name: '--force', help: 'Replace draft files that already exist.' },
      { name: '--app', value: '<dir>', help: 'Draft one app folder of a monorepo, such as packages/web.' },
    ],
  },
  {
    name: 'baseline',
    usage: 'usabl baseline [options]',
    summary: 'Scan every mapped screen twice and draft .usabl-evidence.json.',
    flags: [
      {
        name: '--partial',
        help: 'Record only the screens that scanned cleanly instead of refusing on gaps.',
      },
      {
        name: '--due',
        value: '<date>',
        help: 'Record when the accepted debt must be fixed, such as 2027-03-01.',
      },
      TRUSTED_REF_FLAG,
      CONFIG_FLAG,
    ],
  },
  {
    name: 'session',
    usage: 'usabl session [options]',
    summary: 'Sign in once in a browser and save the session scans use.',
    flags: [CONFIG_FLAG],
  },
  {
    name: 'floor',
    usage: 'usabl floor prune [options]',
    summary: 'Lower or remove floor entries for accessibility barriers now gone.',
    flags: [
      {
        name: '--unconfirmed',
        help: 'Also remove absent entries this run cannot confirm were fixed.',
      },
      TRUSTED_REF_FLAG,
      CONFIG_FLAG,
    ],
  },
  {
    name: 'drift',
    usage: 'usabl drift routes|design [options]',
    summary: 'Compare routes with the router, or requirements with the design.',
    flags: [CONFIG_FLAG],
  },
  {
    name: 'import',
    usage: 'usabl import figma <file key> --frame <Frame>=<surface> --out <file>',
    summary: 'Draft requirements from the accessibility notes in a Figma file.',
    flags: [
      {
        name: '--frame',
        value: '<Frame>=<surface>',
        help: 'A Figma frame and the surface id it is. Give one for each frame.',
      },
      { name: '--out', value: '<file>', help: 'The new requirements file. It is never overwritten.' },
      { name: '--owner', value: '<name>', help: 'The owner each requirement records. Default: design.' },
      {
        name: '--min-target',
        value: '<css px>',
        help: 'Also draft a target size check for each button, at this size.',
      },
    ],
  },
  {
    name: 'debt',
    usage: 'usabl debt [ledger|overdue|policy [on|off]] [options]',
    summary: 'List the accessibility debt that remains, by screen and rule.',
    flags: [
      { name: '--json', help: 'Print the debt, or the ledger, as JSON instead of text.' },
      {
        name: '--out',
        value: '<file>',
        help: 'For ledger: also write the full ledger as JSON to this file.',
      },
      {
        name: '--trusted-ref',
        value: '<git-ref>',
        help: 'Read the floor from this git ref. For ledger, default: HEAD.',
      },
      {
        ...CONFIG_FLAG,
        help: 'Read and write the policy here. Default: usabl.config.json.',
      },
    ],
  },
  {
    name: 'history',
    usage: 'usabl history record|append [options]',
    summary: 'Write a scan of main to the debt history branch. CI runs this.',
    flags: [
      { name: '--out', value: '<file>', help: 'For record: the file to write the record to.' },
      TRUSTED_REF_FLAG,
      CONFIG_FLAG,
    ],
  },
  {
    name: 'serve-build',
    usage: 'usabl serve-build --dir <dir> --trusted-ref <ref> | --port <port>',
    summary: 'Serve a built app on loopback for the CI judge.',
    flags: [
      { name: '--dir', value: '<dir>', help: 'The built app directory to serve.' },
      {
        name: '--trusted-ref',
        value: '<git-ref>',
        help: 'Bind the loopback origin of appBaseUrl in usabl.config.json at this ref.',
      },
      { name: '--port', value: '<port>', help: 'Bind this port instead of reading a trusted ref.' },
      { name: '--host', value: '<host>', help: 'With --port: the host to bind. Default: 127.0.0.1.' },
    ],
  },
  {
    name: 'extract-build',
    usage: 'usabl extract-build --archive <file> --into <dir>',
    summary: 'Check and unpack a build archive for the CI judge.',
    flags: [
      { name: '--archive', value: '<file>', help: 'The tar archive the build job wrote.' },
      { name: '--into', value: '<dir>', help: 'A new, empty directory to unpack into.' },
    ],
  },
  {
    name: 'doctor',
    usage: 'usabl doctor [options]',
    summary: 'Report what is set up and what is missing. Writes nothing.',
    flags: [CONFIG_FLAG],
  },
  {
    name: 'install',
    usage: 'usabl install <one target flag> [options]',
    summary: 'Set up one integration. Name exactly one target flag.',
    flags: [
      { name: '--browser', help: 'Install the Chromium revision used by usabl.' },
      { name: '--overlay', help: 'Target: the browser overlay in the Vite or webpack dev server.' },
      { name: '--claude', help: 'Target: the Claude Code Stop hook.' },
      { name: '--claude-skill', help: 'Target: the /usabl-check and /usabl-fix skills.' },
      { name: '--cursor', help: 'Target: the Cursor stop hook, command, and rule.' },
      { name: '--codex', help: 'Target: the Codex Stop hook in .codex/hooks.json.' },
      { name: '--codex-skill', help: 'Target: the usabl-check and usabl-fix skills for Codex.' },
      { name: '--ci', help: 'Target: the pull request gate for GitHub Actions.' },
      { name: '--docs-ci', help: 'Target: the docs gate for GitHub Actions.' },
      {
        name: '--branch-rule',
        help: 'Target: confirm the branch rule requires the usabl checks. Writes nothing.',
      },
      {
        name: '--config',
        value: '<path>',
        help: 'Read uiFileGlobs for the Cursor rule from this config file.',
      },
    ],
  },
  {
    name: 'docs',
    usage: 'usabl docs [options]',
    summary: 'Print the design intake and transcript artifacts of a run as JSON.',
    flags: [
      { name: '--all', help: 'Document every in-scope screen, not only the screens this change touches.' },
      { name: '--html', help: 'Print them as one HTML page instead.' },
      STATIC_ONLY_FLAG,
      CONFIG_FLAG,
    ],
  },
  {
    name: 'comment',
    usage: 'usabl comment [options] < usabl-result.json',
    summary: 'Turn a JSON result on stdin into a pull request comment.',
    flags: [CONFIG_FLAG],
  },
  {
    name: 'enforce',
    usage: 'usabl enforce accessibility|policy|policy-refs [options] < result.json',
    summary: 'Turn a JSON result on stdin into a CI status for the CI workflow.',
    flags: [
      {
        name: '--trusted-ref',
        value: '<git-ref>',
        help: 'Use a trusted ref for policy and a full base commit ID for policy-refs.',
      },
    ],
  },
  {
    name: 'stop-hook',
    usage: 'usabl stop-hook [options] < hook-input.json',
    summary: 'The command the Claude Code, Cursor, and Codex stop hooks run.',
    flags: [
      { name: '--cursor', help: "Answer in Cursor's hook format." },
      { name: '--codex', help: "Answer in Codex's hook format." },
    ],
  },
  {
    name: 'bypass',
    usage: 'usabl bypass',
    summary: 'Let the stop hook allow the next stop once. Changes no verdict.',
    flags: [],
  },
  {
    name: 'verify',
    usage: 'usabl verify sensitivity|calibration [options]',
    summary: 'Measure checks: injected defects, or screen reader agreement.',
    flags: [
      {
        name: '--app',
        help: 'sensitivity: also run the catalog on the configured surfaces. Slow.',
      },
      {
        name: '--screen',
        value: '<id> [<id> ...]',
        manyValues: true,
        help: 'sensitivity, with --app: only these surface ids. Default: all.',
      },
      {
        name: '--transcripts',
        value: '<file> [<file> ...]',
        manyValues: true,
        help: 'calibration: recorded screen reader captures to compare.',
      },
      { name: '--json', help: 'Print the attestation or report as JSON, not a summary.' },
      CONFIG_FLAG,
    ],
  },
  {
    name: 'help',
    usage: 'usabl help [command]',
    summary: 'Print this help, or the help for one command.',
    flags: [],
  },
];

const DOCS_URL = 'https://usabl-dev.github.io/usabl/';

export function findCliCommand(name: string): CliCommand | undefined {
  return CLI_COMMANDS.find((command) => command.name === name);
}

function pad(text: string, width: number): string {
  return text.length >= width ? `${text} ` : text.padEnd(width);
}

// The summary column. It fits the longest command people type by hand, so every summary line
// stays within 80 columns. A longer name, such as the CI-only build commands, is followed by one
// space instead.
const SUMMARY_COLUMN = 11;

export function formatHelp(): string {
  const width = Math.min(Math.max(...CLI_COMMANDS.map((command) => command.name.length)) + 2, SUMMARY_COLUMN);
  return [
    'usabl checks the screens a change touches for accessibility barriers.',
    '',
    'Usage: usabl <command> [options]',
    '       usabl <command> --help',
    '       usabl --version',
    '',
    'Commands:',
    ...CLI_COMMANDS.map((command) => `  ${pad(command.name, width)}${command.summary}`),
    '',
    'With no command, usabl runs check.',
    'Exit codes: 0 verified or nothing to check, 1 regression,',
    '  2 approval required or refused, 3 not covered, 4 run failed.',
    `Docs: ${DOCS_URL}`,
    '',
  ].join('\n');
}

function flagLabel(flag: CliFlag): string {
  return flag.value === undefined ? flag.name : `${flag.name} ${flag.value}`;
}

export function formatCommandHelp(command: CliCommand): string {
  const help: CliFlag = { name: '--help', help: 'Print this help. -h works too.' };
  const flags = [...command.flags, help];
  // Each flag's help goes on its own line under the flag, so no line runs past 80 columns.
  return [
    `usabl ${command.name}: ${command.summary}`,
    '',
    `Usage: ${command.usage}`,
    '',
    'Options:',
    ...flags.flatMap((flag) => [`  ${flagLabel(flag)}`, `      ${flag.help}`]),
    '',
  ].join('\n');
}

export type CliPreflight = { kind: 'version' } | { kind: 'help'; text: string } | { kind: 'refuse'; message: string } | null;

const VALUE_FLAGS = new Set(
  CLI_COMMANDS.flatMap((command) => command.flags.filter((flag) => flag.value !== undefined).map((flag) => flag.name)),
);

const MANY_VALUE_FLAGS = new Set(
  CLI_COMMANDS.flatMap((command) => command.flags.filter((flag) => flag.manyValues === true).map((flag) => flag.name)),
);

function unknownCommand(name: string): string {
  return `unknown command: ${neutralize(name)}. Run "usabl help" to list the commands.`;
}

/**
 * What to do before any command runs: print help, refuse, or go on. Help is answered here so that
 * asking for it never loads config, opens a browser, or writes a file. A flag the command does not
 * take is refused rather than ignored, because an ignored flag ran a whole check for a reader who
 * only asked how to use the tool.
 */
export function preflightCli(argv: readonly string[]): CliPreflight {
  if (argv.length === 1 && argv[0] === '--version') return { kind: 'version' };
  const flags: string[] = [];
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (!token.startsWith('-')) {
      positionals.push(token);
      continue;
    }
    flags.push(token);
    // The values of a flag are never commands or help words, even a file named help.
    do {
      const next = argv[index + 1];
      if (!VALUE_FLAGS.has(token) || next === undefined || next.startsWith('-')) break;
      index += 1;
    } while (MANY_VALUE_FLAGS.has(token));
  }

  const helpFlag = flags.some((flag) => HELP_FLAGS.includes(flag));
  const helpWords = positionals.filter((positional) => positional === 'help').length;
  if (helpFlag || helpWords > 0) {
    const topic = positionals.find((positional) => positional !== 'help');
    if (topic === undefined) {
      // `usabl help --help` and `usabl help help` ask about the help command itself.
      const aboutHelp = helpWords > 1 || (helpWords === 1 && helpFlag);
      const help = findCliCommand('help');
      return { kind: 'help', text: aboutHelp && help !== undefined ? formatCommandHelp(help) : formatHelp() };
    }
    const command = findCliCommand(topic);
    return command === undefined
      ? { kind: 'refuse', message: unknownCommand(topic) }
      : { kind: 'help', text: formatCommandHelp(command) };
  }

  let name: string;
  try {
    name = parseCliArgs([...argv]).command;
  } catch {
    // A flag missing its value. The parser's own message says which, so leave it to the caller.
    return null;
  }
  const command = findCliCommand(name);
  if (command === undefined) {
    return { kind: 'refuse', message: unknownCommand(name) };
  }
  const accepted = new Set(command.flags.map((flag) => flag.name));
  const unknown = flags.find((flag) => !accepted.has(flag));
  if (unknown !== undefined) {
    return {
      kind: 'refuse',
      message: `${command.name} does not take ${neutralize(unknown)}. Run "usabl ${command.name} --help" to list its options.`,
    };
  }
  return null;
}
