/**
 * CLI command implementation.
 * Check, comment, and self-check project a gated Result from `run()`.
 * `enforce` reads that Result from stdin and exits a CI status. It never
 * calls `gate()`. GitHub review lookup lives here, not in `run()`.
 * `init` writes draft policy only and must return before `loadConfig` / `run`
 * so this process cannot consume files it just generated.
 * The CLI never mints verdicts.
 * Sample `usabl.config.json` URLs (`http://127.0.0.1:5173`) are the fixture app's
 * Vite origin, not a hardcoded engine target. The engine always reads operator config.
 */
import { readStdin } from './surfaces/read-stdin.js';
import { realpath, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { readRegularText } from './deps/regular-file.js';
import { parseWaiverLedger } from './run.js';
import type { Result, UsablConfig } from './contracts/index.js';
import { buildDeps, readCoreVersions, readPackageVersion } from './deps/build.js';
import { makeFsGlob } from './deps/fs.js';
import { trustedSessionBase } from './deps/session-base.js';
import { gitIgnoreState, savedSessionPlaceProblem, variableSourceProblem } from './deps/session.js';
import { isLinkedGitWorktree } from './deps/linked-git-worktree.js';
import { symbolicLinkAt } from './deps/symbolic-link.js';
import { trackedFile } from './deps/tracked-file.js';
import type { BaselineProgress } from './baseline/index.js';
import { runFloorPrune, type FloorPruneFs } from './floor/prune.js';
import { makeGitReader } from './deps/git.js';
import { loadConfig, parseConfigText } from './intake/load-config.js';
import { listChangedFiles, parseCliArgs, STOP_HOOK_HOST_CONFLICT, type CliOptions } from './surfaces/cli.js';
import { preflightCli } from './surfaces/cli-commands.js';
import { runStopHookFromStdin } from './surfaces/stop-hook-runner.js';
import { scrubString } from './surfaces/scrub.js';
import type { ScanProgress } from './coverage/scan-progress.js';
import { scanProgressLine } from './output/scan-progress.js';
import type { InstallFs } from './install/index.js';
import {
  boundedCommand,
  isOutsideProject,
  makeProjectFiles,
  makeProjectWorkflowReader,
  outsideProjectRefusal,
  resolveInsideProject,
} from './install/project-files.js';
import { generateDocs } from './surfaces/docs.js';
import { renderDocsHtml } from './surfaces/docs-html.js';
import { projectPrComment } from './surfaces/pr-comment.js';
import {
  collectReviews,
  enforceAccessibility,
  enforcePolicy,
  enforcePolicyRefs,
  GithubAnswerError,
  parsePullRequestEvent,
  parseResultText,
  type PolicyReview,
} from './surfaces/policy-enforce.js';
import { BYPASS_ONCE_PATH } from './surfaces/receipt-store.js';
import { runRoutesDrift } from './drift/routes.js';
import { runDoctor, type DoctorDeps } from './doctor/index.js';
import { probePlaywrightChromium } from './doctor/playwright-bootstrap.js';
import { readScannerVersions } from './deps/scanner-versions.js';
import { probeChromiumSandbox } from './doctor/sandbox-probe.js';
import { probeGitVersion } from './doctor/git-version.js';
import { appendRecord } from './history/append.js';
import { makeHistoryGit } from './history/git.js';
import { serializeRecord } from './history/record.js';
import { recordMainScan } from './history/record-run.js';
import { runDebt, runOverdue, type DebtPolicyInputs } from './history/report.js';
import { policySentence, setDebtPolicy } from './history/policy.js';
import { EVIDENCE_FLOOR_PATH, parseEvidenceFloor } from './evidence/floor.js';
import { runServeBuild } from './judge/serve-build.js';
import { runExtractBuild } from './judge/extract-build.js';
import { makeBrief, normalizeTaskFiles } from './brief/index.js';
import { formatBrief } from './output/brief.js';
import { runBaselineCommand } from './commands/baseline.js';
import { runCheckCommand } from './commands/check.js';
import { runInitCommand } from './commands/init.js';
import { makeGhReader, runInstallCommand } from './commands/install.js';
import { runSessionCommand } from './commands/session.js';
import { floorThroughLink, isErrnoException, refuseOutsideProject, repositoryRoot } from './commands/project.js';
import type { CommandStreams } from './commands/command.js';

export { exitCodeForUncaught } from './commands/command.js';

// The config loader lives in intake so the stop hook and the overlay host can read config without
// loading every command. Re-exported here for callers that import it from the CLI.
export { loadConfig, parseConfigText };

// A working-tree file as text, or null when it does not exist.
async function readTextOrNull(path: string, name: string = path): Promise<string | null> {
  try {
    return await readRegularText(path, { name });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

// A progress line that could not be written, as when a terminal closes. There is nowhere
// left to say so, and the report on stdout and the exit code still carry the result.
const ignoreLostProgress = (): void => {};

/**
 * Only a terminal gets these lines. A redirected log can change the tree during a scan.
 * Prints one line on stderr for each screen a scan finished. Node reports a failed write later, as
 * an error event that ends the process when nothing listens, so this listens: a lost line must not
 * end the check with exit 1, which reads as a regression.
 */
function printScanProgress(progress: ScanProgress | BaselineProgress): void {
  const line = scanProgressLine(progress);
  if (line === null) return;
  if (!process.stderr.listeners('error').includes(ignoreLostProgress)) process.stderr.on('error', ignoreLostProgress);
  process.stderr.write(`usabl: ${line}\n`);
}

function terminal(): CommandStreams {
  return {
    cli: true,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    ...(process.stderr.isTTY === true ? { onScreen: printScanProgress } : {}),
  };
}

// The config path a command uses when --config is not given.
const DEFAULT_CONFIG_PATH = 'usabl.config.json';

/**
 * Writes a fixed path inside the folder the command runs in, never through a link that leads out.
 * Returns false, after it prints the refusal, when the path leads out, such as when a link was put
 * there after the command checked it.
 */
async function writeInsideProject(command: string, path: string, contents: string): Promise<boolean> {
  try {
    await makeProjectFiles(process.cwd()).writeFile(path, contents);
    return true;
  } catch (error) {
    if (!isOutsideProject(error)) throw error;
    process.stderr.write(`usabl: ${scrubString(outsideProjectRefusal(error, [], boundedCommand(command)))}\n`);
    return false;
  }
}

/**
 * Writes a measurement file, such as the sensitivity attestation, only as a real file inside the folder
 * the command runs in. A path that is a link, or sits below one, throws an error whose message is the
 * full refusal, so the command's own catch prints it and exits as for any write that failed.
 */
async function writeMeasurement(command: string, path: string, contents: string): Promise<void> {
  try {
    await makeProjectFiles(process.cwd(), { realFiles: true }).writeFile(path, contents);
  } catch (error) {
    if (!isOutsideProject(error)) throw error;
    throw new Error(outsideProjectRefusal(error, [], boundedCommand(command)));
  }
}

/**
 * Why usabl bypass does not write its file, or null when it does. The Stop hook takes a bypass only
 * from a real file in a real folder that git does not track, so behind a link, or for a file git tracks
 * or does not answer about, a file here would set no bypass.
 */
async function bypassRefusal(folder: string): Promise<string | null> {
  const nothing = 'usabl bypass set no bypass and wrote nothing, because';
  const purpose = "because a bypass is a person's own choice.";
  const link = await symbolicLinkAt(folder, BYPASS_ONCE_PATH);
  if (link !== null) {
    const step = link === BYPASS_ONCE_PATH ? `Remove the link at ${link}` : `Replace ${link} with a real folder`;
    return `${nothing} ${link} is a symbolic link. The Stop hook takes a bypass only from a real file in a real folder, ${purpose} ${step}, then run the command again.`;
  }
  const rule = `The Stop hook takes a bypass only from a file git does not track, ${purpose}`;
  const tracked = await trackedFile(folder, BYPASS_ONCE_PATH);
  if (tracked === 'tracked') {
    return `${nothing} git tracks ${BYPASS_ONCE_PATH}. ${rule} Remove the file from git with git rm, commit the removal, then run the command again.`;
  }
  if (tracked === 'unknown') {
    return `${nothing} git did not answer whether it tracks ${BYPASS_ONCE_PATH}. ${rule} Run git status here to see why git does not answer, then run the command again.`;
  }
  return null;
}

// How many entries of the working-tree floor carry a due date. Zero when there is no floor or it
// cannot be read; usabl doctor reports a floor that cannot be read.
async function dueDateCount(): Promise<number> {
  try {
    const text = await readTextOrNull('.usabl-evidence.json');
    return text === null ? 0 : parseEvidenceFloor(JSON.parse(text)).entries.filter((entry) => entry.due !== undefined).length;
  } catch {
    return 0;
  }
}

/**
 * The overdue debt policy and the waivers, for usabl debt. Throws when either file exists and
 * cannot be read. No config means no policy, and no waiver file means no waivers.
 */
async function debtPolicyInputs(read: (path: string) => Promise<string | null>, configPath: string): Promise<DebtPolicyInputs> {
  const configText = await read(configPath);
  const policy = configText === null ? undefined : parseConfigText(configText, () => {}).debtPolicy;
  const waiverText = await read('.usabl-waivers.json');
  const waivers = waiverText === null ? [] : parseWaiverLedger(JSON.parse(waiverText)).waivers;
  return { policy, waivers };
}

/**
 * `usabl debt policy` prints the overdue debt policy. `usabl debt policy on|off` writes its one line,
 * debtPolicy.enforce, in usabl.config.json or the file --config names, so nobody edits JSON by hand.
 * It scans nothing.
 */
async function runDebtPolicyCommand(configPath: string, action: 'on' | 'off' | undefined): Promise<number> {
  // The default config is a fixed path in the project, so on and off read and write it only inside
  // this folder: a link that leads out is refused, never read as the config or written through. A
  // file the person names with --config is their choice and is used as named.
  const bounded = action !== undefined && configPath === DEFAULT_CONFIG_PATH;
  if (bounded && (await refuseOutsideProject('usabl debt policy', [configPath])) !== null) return 2;
  let raw: string | null;
  try {
    raw = await readTextOrNull(bounded ? await resolveInsideProject(process.cwd(), configPath) : configPath, configPath);
  } catch (error) {
    process.stderr.write(`usabl: ${scrubString(configPath)} could not be read: ${scrubString(error instanceof Error ? error.message : String(error))}\n`);
    return 4;
  }
  if (raw === null) {
    process.stderr.write(`usabl: there is no ${scrubString(configPath)}. Run usabl init first.\n`);
    return 2;
  }
  if (action === undefined) {
    let config: UsablConfig;
    try {
      config = parseConfigText(raw);
    } catch (error) {
      process.stderr.write(`usabl: ${scrubString(error instanceof Error ? error.message : String(error))}\n`);
      return 2;
    }
    process.stdout.write(`${policySentence(config.debtPolicy, await dueDateCount())}\n`);
    return 0;
  }
  // The path as the person typed it, scrubbed, so the message names the file this command wrote.
  const edit = setDebtPolicy(raw, action === 'on', scrubString(configPath));
  if (edit.kind === 'refused') {
    process.stderr.write(`usabl: ${scrubString(edit.message)}\n`);
    return 2;
  }
  if (edit.kind === 'changed') {
    if (!bounded) {
      await writeFile(configPath, edit.text, 'utf8');
    } else if (!(await writeInsideProject('usabl debt policy', configPath, edit.text))) {
      return 2;
    }
  }
  process.stdout.write(`${edit.message}\n`);
  return 0;
}

// A full commit id, as GitHub writes the pull request head into the event file: exactly 40 or 64
// lowercase hex characters, the same rule as the generated workflow's BASE_SHA check. A shorter
// value can also be a branch name, and git resolves a branch of that name before a commit.
const HEAD_COMMIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

async function runEnforce(opts: CliOptions): Promise<number> {
  try {
    if (opts.enforceCheck === null) {
      process.stderr.write('usabl: enforce requires accessibility, policy or policy-refs\n');
      return 2;
    }
    const result = parseResultText(await readStdin());
    if (opts.enforceCheck === 'accessibility') {
      const outcome = enforceAccessibility(result);
      process.stdout.write(`${outcome.message}\n`);
      return outcome.exitCode;
    }
    if (opts.trustedRef === null) {
      process.stderr.write('usabl: enforce policy requires --trusted-ref\n');
      return 2;
    }
    if (opts.enforceCheck === 'policy-refs') {
      const git = makeGitReader();
      const head = await git.commitOf?.('HEAD');
      if (!head || !HEAD_COMMIT_ID.test(head) || !HEAD_COMMIT_ID.test(opts.trustedRef)) {
        process.stderr.write('usabl: policy-refs needs a checked out head and a full trusted commit id\n');
        return 4;
      }
      const outcome = await enforcePolicyRefs(result, { git, fs: makeFsGlob() }, opts.trustedRef, head);
      // The runner needs an explicit answer. Usage errors also return 2 on older engines.
      const answer = { 0: 'clear', 2: 'hold', 3: 'broken', 4: 'error' }[outcome.exitCode];
      process.stdout.write(`${answer}\n`);
      if (outcome.exitCode === 3 || outcome.exitCode === 4) process.stderr.write(`${outcome.message}\n`);
      return outcome.exitCode;
    }
    const pr = parsePullRequestEvent(readEventPayload());
    if (pr === null) {
      process.stderr.write('usabl: GITHUB_EVENT_PATH must describe a pull request\n');
      return 2;
    }
    // The head SHA goes to git as a ref. A value that is not a commit id could read as an option, a
    // range, or a path, so it is refused here, before any git call. The value is not printed.
    if (!HEAD_COMMIT_ID.test(pr.headSha)) {
      process.stderr.write(
        'usabl: pull_request.head.sha in the event file that GITHUB_EVENT_PATH names is not a full commit id ' +
          '(40 or 64 lowercase hex characters), so usabl did not pass it to git. GitHub writes a full commit id there, ' +
          'so this event file is not one GitHub wrote for a pull request. Check where GITHUB_EVENT_PATH points.\n',
      );
      return 2;
    }
    const outcome = await enforcePolicy(result, {
      trustedRef: opts.trustedRef,
      pr,
      git: makeGitReader(),
      listReviews: () => listPullReviews(pr.number),
      readPermission: (login) => readRepositoryPermission(login),
    });
    process.stdout.write(`${outcome.message}\n`);
    return outcome.exitCode;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`usabl: ${message}\n`);
    return 4;
  }
}

function readEventPayload(): unknown {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (eventPath === undefined || eventPath.length === 0) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(eventPath, 'utf8'));
  } catch {
    return null;
  }
}

async function listPullReviews(pullNumber: number): Promise<PolicyReview[]> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (token === undefined || token.length === 0 || repo === undefined || repo.length === 0) {
    throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required for enforce policy');
  }
  return collectReviews(async (page) => {
    const url = `https://api.github.com/repos/${repo}/pulls/${pullNumber}/reviews?per_page=100&page=${page}`;
    const response = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'usabl',
      },
    });
    if (!response.ok) {
      throw new Error(`GitHub reviews request failed (${response.status})`);
    }
    return response.json();
  });
}

/**
 * One login's permission on this repository, as GitHub's answer body. Any failure throws, and the
 * policy check reads a failed read as no write access. The login is encoded into the path.
 */
async function readRepositoryPermission(login: string): Promise<unknown> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (token === undefined || token.length === 0 || repo === undefined || repo.length === 0) {
    throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required for enforce policy');
  }
  const url = `https://api.github.com/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`;
  const response = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'usabl',
    },
  });
  if (!response.ok) {
    throw new GithubAnswerError(response.status);
  }
  return response.json();
}

// `usabl history record` runs in the default-branch job that scans main and holds read access only.
// `usabl history append` runs in the job that may write the history branch and runs no application
// code. Neither pushes; the workflow pushes, without force.
async function runHistory(opts: CliOptions): Promise<number> {
  if (opts.historySubcommand === 'append') {
    if (opts.historyFile === null) {
      process.stderr.write('usabl: history append requires the record file written by usabl history record\n');
      return 2;
    }
    let text: string;
    try {
      text = await readRegularText(opts.historyFile);
    } catch {
      process.stderr.write('usabl: refused: the record file could not be read. Nothing was appended.\n');
      return 2;
    }
    const outcome = await appendRecord(makeHistoryGit(), text);
    (outcome.exitCode === 0 ? process.stdout : process.stderr).write(`${outcome.message}\n`);
    return outcome.exitCode;
  }
  if (opts.historySubcommand !== 'record') {
    process.stderr.write('usabl: history supports the record and append subcommands\n');
    return 2;
  }
  if (opts.outPath === null) {
    process.stderr.write('usabl: history record requires --out <file>\n');
    return 2;
  }
  const config = await loadConfig(opts.configPath);
  const deps = await buildDeps(config, {
    ...(opts.trustedRef === null ? {} : { trustedRef: opts.trustedRef }),
  });
  try {
    const outcome = await recordMainScan(deps, config, {
      ...(opts.trustedRef === null ? {} : { trustedRef: opts.trustedRef }),
    });
    if (outcome.record !== null) {
      await writeFile(opts.outPath, `${serializeRecord(outcome.record)}\n`, 'utf8');
    }
    (outcome.exitCode === 0 ? process.stdout : process.stderr).write(`${outcome.message}\n`);
    return outcome.exitCode;
  } finally {
    await deps.browser.close();
  }
}

/**
 * `usabl verify sensitivity` and `usabl verify calibration`. The measurement modules are loaded here
 * and nowhere else in the CLI, by a dynamic import, so no other command's code path can reach the
 * mutation browser or the calibration harness.
 */
async function runVerify(opts: CliOptions): Promise<number> {
  if (opts.verifySubcommand !== 'sensitivity' && opts.verifySubcommand !== 'calibration') {
    process.stderr.write(
      'usabl: verify has two subcommands: usabl verify sensitivity and usabl verify calibration. Run "usabl verify --help".\n',
    );
    return 2;
  }
  if (opts.verifySubcommand === 'calibration') {
    if (opts.verifyApp || opts.screens !== null) {
      process.stderr.write('usabl: --app and --screen belong to usabl verify sensitivity. Calibration always runs its own corpus.\n');
      return 2;
    }
    const [{ runVerifyCalibration, readCaptureFile }, { makeUsablSource }, { plannedReaderSources }] = await Promise.all([
      import('./measure/calibration/command.js'),
      import('./measure/calibration/usabl-source.js'),
      import('./measure/calibration/source.js'),
    ]);
    // The report is written only as a real file inside this folder. Its path is checked before the
    // captures run, so a link is refused before any of that work.
    const { CALIBRATION_REPORT_PATH } = await import('./measure/calibration/report.js');
    const refused = await refuseOutsideProject('usabl verify calibration', [CALIBRATION_REPORT_PATH], {
      prefix: 'usabl: verify calibration could not run, so no report was written: ',
      realFiles: true,
    });
    if (refused !== null) return 4;
    return runVerifyCalibration(
      { transcripts: opts.transcripts, json: opts.json },
      {
        now: () => new Date().toISOString(),
        engineVersion: async () => (await readCoreVersions()).runnerVersion,
        readFile: readCaptureFile,
        readerSources: plannedReaderSources,
        usablSource: () => {
          let versions: Promise<Awaited<ReturnType<typeof readCoreVersions>>> | null = null;
          return {
            id: 'usabl',
            async capture(corpus, run) {
              versions ??= readCoreVersions();
              const { runnerVersion, scannerVersions } = await versions;
              return makeUsablSource({ engineVersion: runnerVersion, browserVersion: scannerVersions.chromium }).capture(corpus, run);
            },
          };
        },
        // The write keeps the same rule, for a link put there during the run. It fails the write, so
        // the command says no report was written and exits 4.
        writeReport: (path, text) => writeMeasurement('usabl verify calibration', path, text),
        stdout: (text) => process.stdout.write(text),
        stderr: (text) => process.stderr.write(text),
      },
    );
  }
  if (opts.transcripts !== null) {
    process.stderr.write('usabl: --transcripts belongs to usabl verify calibration.\n');
    return 2;
  }
  const [{ runVerifySensitivity }, { runLevel1 }, { loadLevel2Requirements, runLevel2 }] = await Promise.all([
    import('./measure/sensitivity/command.js'),
    import('./measure/sensitivity/level1.js'),
    import('./measure/sensitivity/level2.js'),
  ]);
  const cwd = process.cwd();
  // The attestation is written only as a real file inside this folder. Its path is checked before the
  // run, which loads many pages, so a link is refused before any of that work.
  const { SENSITIVITY_ATTESTATION_PATH } = await import('./measure/sensitivity/attestation.js');
  const refused = await refuseOutsideProject('usabl verify sensitivity', [SENSITIVITY_ATTESTATION_PATH], {
    prefix: 'usabl: verify sensitivity could not run, so no attestation was written: ',
    realFiles: true,
  });
  if (refused !== null) return 4;
  return runVerifySensitivity(
    { app: opts.verifyApp, screens: opts.screens, json: opts.json },
    {
      now: () => new Date().toISOString(),
      versions: readCoreVersions,
      level1: (now) => runLevel1({ now }),
      loadConfig: () => loadConfig(opts.configPath),
      loadRequirements: (config) => loadLevel2Requirements(config, cwd),
      level2: (config, screens, now) => runLevel2({ config, cwd, screens, now }),
      writeAttestation: (path, text) => writeMeasurement('usabl verify sensitivity', path, text),
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
    },
  );
}

// The CI listing lives beside the other CLI projections so the Stop hook lists the same files
// without importing this entry point.
export { listChangedFiles };

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  // Help and unknown flags are answered before anything runs, so asking how to use a command
  // never loads config, opens a browser, reads stdin, or writes a file.
  const preflight = preflightCli(argv);
  if (preflight?.kind === 'version') {
    process.stdout.write((await readPackageVersion()) + '\n');
    return 0;
  }
  if (preflight?.kind === 'help') {
    process.stdout.write(preflight.text);
    return 0;
  }
  if (preflight !== null) {
    process.stderr.write(`usabl: ${preflight.message}\n`);
    return 2;
  }

  let opts: CliOptions;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`usabl: ${message}\n`);
    return 2;
  }

  if (opts.command === 'stop-hook') {
    // The stable entry point wired into .claude/settings.json, .cursor/hooks.json, and
    // .codex/hooks.json. It reads stdin and hands off to the shared runner, which always returns
    // 0 so a wedged hook can never block continuation through an exit code. --cursor switches
    // the output protocol from Claude's decision: block to Cursor's followup_message, and
    // --codex keeps Claude's protocol with Codex's words.
    if (opts.stopHookHost === null) {
      // Both flags name two hosts. Exit 1 is a failed hook that every host lets the stop go on
      // after; exit 2 would block. stdin is not read, so nothing is checked.
      process.stderr.write(`usabl: ${STOP_HOOK_HOST_CONFLICT}\n`);
      return 1;
    }
    return runStopHookFromStdin(await readStdin(), undefined, { host: opts.stopHookHost });
  }

  if (opts.command === 'init') return (await runInitCommand(opts, terminal())).exitCode;
  if (opts.command === 'baseline') return (await runBaselineCommand(opts, terminal())).exitCode;
  if (opts.command === 'install') return (await runInstallCommand(opts, terminal())).exitCode;
  if (opts.command === 'session') return (await runSessionCommand(opts, terminal())).exitCode;
  if (opts.command === 'check') return (await runCheckCommand(opts, terminal())).exitCode;

  if (opts.command === 'verify') {
    return runVerify(opts);
  }

  if (opts.command === 'import') {
    // The import calls the Figma API. Its code is loaded here and nowhere else in the CLI, by a
    // dynamic import, so no check, gate, or hook path can reach it. It reads its own arguments.
    const { runImportCommand } = await import('./import/figma/cli.js');
    // The command word is removed where the parser read it. The first token with the same text
    // could be a flag's value.
    const commandAt = opts.commandIndex;
    const outcome = await runImportCommand(
      argv.filter((_, index) => index !== commandAt),
      process.env,
    );
    if (outcome.stdout) {
      process.stdout.write(outcome.stdout);
    }
    if (outcome.stderr) {
      process.stderr.write(outcome.stderr);
    }
    return outcome.exitCode;
  }

  // serve-build and extract-build handle a pull request's untrusted build for the CI judge. Each
  // has its own strict parser, so it gets the arguments after the command name.
  if (opts.command === 'serve-build' || opts.command === 'extract-build') {
    const commandAt = argv.indexOf(opts.command);
    const rest = argv.filter((_, index) => index !== commandAt);
    const io = {
      stdout: (text: string) => process.stdout.write(text),
      stderr: (text: string) => process.stderr.write(text),
    };
    if (opts.command === 'extract-build') {
      return runExtractBuild(rest, io);
    }
    // On success the server keeps the process alive until the workflow stops it.
    return (await runServeBuild(rest, io)).exitCode;
  }

  if (opts.command === 'brief') {
    // A brief is a plan for a task. It runs no check. It reads the working tree and git, opens no
    // browser, writes nothing, never calls the gate, and exits 0 whenever it produced a brief. A
    // config or policy read failure throws, the same way it does for check.
    let changedFiles: string[] | undefined;
    if (opts.files !== null) {
      const files = normalizeTaskFiles(opts.files, {
        root: await repositoryRoot(),
        cwd: await realpath(process.cwd()),
      });
      if (!files.ok) {
        process.stderr.write(`usabl: ${scrubString(files.message)}\n`);
        return 2;
      }
      changedFiles = files.files;
    }
    const config = await loadConfig(opts.configPath);
    const brief = await makeBrief({
      fs: makeFsGlob(),
      git: makeGitReader(),
      config,
      ...(changedFiles === undefined ? {} : { changedFiles }),
    });
    process.stdout.write(`${opts.json ? JSON.stringify(brief, null, 2) : formatBrief(brief)}\n`);
    return 0;
  }

  if (opts.command === 'bypass') {
    // The bypass file is written only inside this folder. A link at .usabl or at the file that leads
    // out stops with exit 2 and sets no bypass. The port makes the .usabl folder.
    if ((await refuseOutsideProject('usabl bypass', [BYPASS_ONCE_PATH])) !== null) return 2;
    // The Stop hook ignores a bypass behind a link and one git tracks, so writing one would set nothing.
    const refusal = await bypassRefusal(process.cwd());
    if (refusal !== null) {
      process.stderr.write(`usabl: ${refusal}\n`);
      return 2;
    }
    if (!(await writeInsideProject('usabl bypass', BYPASS_ONCE_PATH, `${new Date().toISOString()}\n`))) return 2;
    process.stdout.write('NO PASS - BYPASS set for the next stop only.\n');
    return 0;
  }

  if (opts.command === 'floor') {
    if (opts.floorSubcommand !== 'prune') {
      process.stderr.write('usabl: floor supports only the prune subcommand\n');
      return 2;
    }
    const config = await loadConfig(opts.configPath);
    // The floor is read and written only inside this folder. A link at it that leads out is refused
    // before the scan, so an outside file is never read as the floor or written.
    if ((await refuseOutsideProject('usabl floor prune', [EVIDENCE_FLOOR_PATH])) !== null) return 2;
    const deps = await buildDeps(config, {
      ...(opts.trustedRef === null ? {} : { trustedRef: opts.trustedRef }),
    });
    try {
      const floorFiles = makeProjectFiles(process.cwd());
      const floorFs: FloorPruneFs = {
        // Read at the floor's real path inside this folder.
        readFile: async (path) => readTextOrNull(await resolveInsideProject(process.cwd(), path), path),
        writeFile: floorFiles.writeFile,
        readThroughLink: floorThroughLink(floorFiles),
      };
      const outcome = await runFloorPrune(deps, config, floorFs, {
        ...(opts.trustedRef === null ? {} : { trustedRef: opts.trustedRef }),
        unconfirmed: opts.unconfirmed,
      });
      if (outcome.exitCode === 0) {
        process.stdout.write(`${outcome.message}\n`);
      } else {
        process.stderr.write(`usabl: ${outcome.message}\n`);
      }
      return outcome.exitCode;
    } finally {
      await deps.browser.close();
    }
  }

  if (opts.command === 'debt' && opts.debtSubcommand === 'ledger') {
    // Measurement only: how long accessibility barriers stay open, read from committed objects.
    // It scans nothing, decides no verdict, and writes a file only when --out names one.
    const ref = opts.trustedRef ?? 'HEAD';
    // Loaded here and nowhere else in the CLI, by a dynamic import, so the process that runs check
    // or enforce in CI never loads the ledger.
    const [{ makeLedgerGit }, { runLedger }] = await Promise.all([import('./history/ledger-git.js'), import('./history/ledger-report.js')]);
    // No clock: open rows are counted to the commit the ref names, so the same repository state
    // always prints the same bytes.
    const outcome = await runLedger(makeLedgerGit(), makeHistoryGit(), ref);
    if (outcome.exitCode !== 0) {
      process.stderr.write(`${opts.json ? outcome.json : outcome.text}\n`);
      return outcome.exitCode;
    }
    if (opts.outPath !== null) {
      await writeFile(opts.outPath, `${outcome.json}\n`, 'utf8');
      process.stderr.write(`Wrote the full ledger to ${scrubString(opts.outPath)}.\n`);
    }
    process.stdout.write(`${opts.json ? outcome.json : outcome.text}\n`);
    return 0;
  }

  if (opts.command === 'debt' && opts.debtSubcommand === 'policy') {
    // Shows the overdue debt policy, or writes its one line in usabl.config.json. Nothing else.
    return runDebtPolicyCommand(opts.configPath, opts.debtPolicyAction);
  }

  if (opts.command === 'debt') {
    // A projection of the floor and the history. It scans nothing and never decides a verdict.
    if (opts.outPath !== null) {
      process.stderr.write('usabl: --out is for usabl debt ledger. usabl debt writes no file; use --json to print its data.\n');
      return 2;
    }
    const git = makeGitReader();
    // Policy files are read at the trusted ref when one is named, and from the working tree otherwise.
    const readPolicyFile = async (path: string): Promise<string | null> =>
      opts.trustedRef !== null ? git.show(opts.trustedRef, path) : readTextOrNull(path);
    const readFloor = (): Promise<string | null> => readPolicyFile('.usabl-evidence.json');
    const now = new Date().toISOString();
    if (opts.debtSubcommand === 'overdue') {
      // The scheduled main-branch check. A policy or waiver file it cannot read is a failure, never
      // a report that nothing is overdue.
      let inputs: DebtPolicyInputs;
      try {
        inputs = await debtPolicyInputs(readPolicyFile, opts.configPath);
      } catch (error) {
        process.stderr.write(`usabl debt overdue: ${scrubString(error instanceof Error ? error.message : String(error))}\n`);
        return 4;
      }
      const outcome = await runOverdue(makeHistoryGit(), readFloor, opts.trustedRef ?? 'HEAD', now, inputs);
      const stream = outcome.exitCode === 4 ? process.stderr : process.stdout;
      stream.write(`${opts.json ? outcome.json : outcome.text}\n`);
      return outcome.exitCode;
    }
    // Plain usabl debt shows the policy when it can read it. It decides nothing, so a config it
    // cannot read leaves the report as it always was; usabl doctor names that problem.
    const inputs = await debtPolicyInputs(readPolicyFile, opts.configPath).catch(() => undefined);
    const outcome = await runDebt(makeHistoryGit(), readFloor, opts.trustedRef ?? 'HEAD', now, inputs);
    const stream = outcome.exitCode === 0 ? process.stdout : process.stderr;
    stream.write(`${opts.json ? outcome.json : outcome.text}\n`);
    return outcome.exitCode;
  }

  if (opts.command === 'history') {
    return runHistory(opts);
  }

  if (opts.command === 'drift') {
    if (opts.driftSubcommand !== 'routes' && opts.driftSubcommand !== 'design') {
      process.stderr.write('usabl: drift supports the routes and design subcommands\n');
      return 2;
    }
    const config = await loadConfig(opts.configPath);
    // drift design calls the Figma API. Its code is loaded only here, by a dynamic import, so no
    // check, gate, or hook path can reach it.
    const outcome =
      opts.driftSubcommand === 'design'
        ? await (await import('./drift/design.js')).runDesignDrift(makeFsGlob(), config, process.env)
        : await runRoutesDrift(makeFsGlob(), config.discovery.routerFile);
    if (outcome.stdout) {
      process.stdout.write(outcome.stdout);
    }
    if (outcome.stderr) {
      process.stderr.write(outcome.stderr);
    }
    return outcome.exitCode;
  }

  if (opts.command === 'doctor') {
    // Doctor is a read-only projection. It reads the working tree and a read-only gh GET,
    // reports each surface state, and always exits 0 because it mints no verdict. The
    // read-only fs writeFile throws so any accidental write fails loudly instead of mutating.
    const globber = makeFsGlob();
    const doctorFs: InstallFs = {
      readFile: globber.readFile,
      glob: globber.glob,
      writeFile: async () => {
        throw new Error('doctor is read-only and never writes');
      },
    };
    // Every file at a fixed path is read as install reads its files: never through a link out of this
    // folder. doctorFs reads only a file the person names, with --config or USABL_STORAGE_STATE.
    const projectFiles = makeProjectFiles(process.cwd());
    // The environment is read here, at the edge, so no collector reaches for a global.
    const deps: DoctorDeps = {
      fs: doctorFs,
      projectFs: { readFile: projectFiles.readFile, glob: projectFiles.glob, writeFile: doctorFs.writeFile },
      // The branch rule reads the gate the way install --branch-rule does, so a folder or a file
      // usabl cannot read at the gate path says so in both commands instead of reading as missing.
      readWorkflow: makeProjectWorkflowReader(process.cwd()),
      gh: makeGhReader(),
      configPath: opts.configPath,
      env: process.env,
      probePlaywrightChromium,
      // The same read "usabl check" binds into a receipt, so doctor reports what the run would see.
      readScannerVersions,
      probeChromiumSandbox: () => probeChromiumSandbox(),
      // Read-only: git --version, so doctor can say when git is older than usabl needs.
      probeGitVersion,
      // Read-only: git rev-parse, so the Codex row can say when Codex reads another checkout's hooks.
      linkedWorktree: () => isLinkedGitWorktree(process.cwd()),
      // Read-only: a git listing of the last commit, so doctor can say a guarded entry names nothing.
      headFiles: (prefix) => makeGitReader().lsFilesUnder('HEAD', [prefix]),
      // Read-only: git ls-files and check-ignore, and a stat for the permission bits.
      sessionFile: {
        ignoreState: (path) => gitIgnoreState(process.cwd(), path),
        placeProblem: async () => (await savedSessionPlaceProblem(process.cwd()))?.message ?? null,
        // The same question a local run asks, with no trusted ref.
        sourceProblem: async (path) => {
          const cwd = process.cwd();
          return (await variableSourceProblem(path, { cwd, trustedBase: trustedSessionBase(cwd) }))?.message ?? null;
        },
        mode: async (path) => {
          try {
            return (await stat(path)).mode;
          } catch {
            return null;
          }
        },
      },
    };
    const outcome = await runDoctor(deps);
    process.stdout.write(outcome.stdout);
    return outcome.exitCode;
  }

  if (opts.command === 'comment') {
    // Comment mode is a pure projection from stdin so CI does not import package internals. The
    // Result is a document someone else wrote, so it is checked against the contract first. One
    // that does not match exits 4 with the reason, and no comment is printed.
    let result: Result;
    try {
      result = parseResultText(await readStdin());
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`usabl: comment did not render. ${message}\n`);
      return 4;
    }
    // Load config best-effort so a repo's noiseBudget applies to the comment. Absent config falls
    // back to the default budget rather than failing the projection.
    let commentConfig: UsablConfig | undefined;
    try {
      commentConfig = await loadConfig(opts.configPath);
    } catch {
      commentConfig = undefined;
    }
    process.stdout.write(projectPrComment(result, commentConfig) + '\n');
    return result.exitCode;
  }

  if (opts.command === 'enforce') {
    return runEnforce(opts);
  }

  if (opts.command === 'docs') {
    // Docs is a generator, not a gate. It projects design-intake and transcript artifacts
    // from a full run and always exits 0. Artifact honesty comes from receipt binding
    // (unverified surfaces carry no evidenceRef), never from a verdict this command invents.
    // --all documents every in-scope surface, not only the ones the change touched.
    const config = await loadConfig(opts.configPath);
    const deps = await buildDeps(config, {
      allowedCapabilities: opts.staticOnly ? [] : ['live'],
      // The alt-text manifest drafts from the page's images when no content requirement covers
      // a screen, so the docs run reads them. Gating runs never do.
      collectPageImages: true,
    });
    try {
      const projected = await generateDocs(deps, config, { all: opts.all });
      // --html renders the same artifacts as one accessible, self-contained page.
      // The page carries the honesty invariant on its face: only receipt-bound
      // cards are shown as verified; everything else is labelled an observation.
      const output = opts.html ? renderDocsHtml(projected.artifacts, projected.result) : projected.json;
      process.stdout.write(output + '\n');
      return 0;
    } finally {
      await deps.browser.close();
    }
  }

  // The command table names a command this dispatch does not run.
  process.stderr.write('usabl: unknown command. Run "usabl help" to list the commands.\n');
  return 2;
}
