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
import { readFileSync, realpathSync } from 'node:fs';
import { readRegularFile, readRegularText } from './deps/regular-file.js';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseWaiverLedger, run } from './run.js';
import type { GitReader, Result, UsablConfig } from './contracts/index.js';
import { buildDeps, readCoreVersions, readPackageVersion } from './deps/build.js';
import { makeFsGlob } from './deps/fs.js';
import { gitProcess, trustedProcess } from './deps/git-environment.js';
import { trustedSessionBase } from './deps/session-base.js';
import { gitIgnoreState, readStorageStateEnv, savedSessionPlaceProblem, variableSourceProblem } from './deps/session.js';
import { isLinkedGitWorktree } from './deps/linked-git-worktree.js';
import { symbolicLinkAt } from './deps/symbolic-link.js';
import { trackedFile } from './deps/tracked-file.js';
import { openSessionBrowser, runSession, waitForPerson } from './session/index.js';
import { formatInitReport, inferInit, POLICY_FILES, writeInitDrafts, type InitFs } from './init/index.js';
import { shownError } from './init/shown-text.js';
import {
  DOCS_MANIFEST_PATH,
  formatDocsInitReport,
  inferDocsInit,
  writeDocsInitDraft,
  type DocsInitFs,
} from './init/docs/index.js';
import { runBaseline, type BaselineFs, type BaselineProgress } from './baseline/index.js';
import { runFloorPrune, type FloorPruneFs } from './floor/prune.js';
import { makeGitReader } from './deps/git.js';
import { depsAtCommit, gitReaderAtCommit } from './deps/pinned-ref.js';
import { ConfigNotFoundError, loadConfig, loadConfigWithBytes, parseConfigText } from './intake/load-config.js';
import {
  branchScopeRefusal,
  ciRefusal,
  installRefusal,
  listChangedFiles,
  localApprovalNextSteps,
  parseCliArgs,
  projectCli,
  ROOT_CONFIG,
  STOP_HOOK_HOST_CONFLICT,
  type CliOptions,
} from './surfaces/cli.js';
import { preflightCli } from './surfaces/cli-commands.js';
import { runStopHookFromStdin } from './surfaces/stop-hook-runner.js';
import {
  BEHIND_TRUSTED_BRANCH_LINE,
  branchScopeGapText,
  checkCommandFor,
  findStartingCommit,
  MAIN_CHANGED_PIECE,
  MAIN_TIP_NOT_JUDGED_VERDICT_NOTE,
  mainChangedPolicyLines,
  mainTipNotJudgedLines,
  olderThanSetupText,
  POLICY_FROM_BRANCH_VERDICT_NOTE,
  resolveBranchScope,
  scopeGit,
  TRUSTED_BRANCH_PIECE,
  unboundLinkCheckText,
} from './surfaces/stop-hook-scope.js';
import { UnboundLinkError } from './deps/worktree.js';
import { frameUntrustedBlock, scrubString } from './surfaces/scrub.js';
import type { ScanProgress } from './coverage/scan-progress.js';
import { boundField } from './output/bounded-text.js';
import { scanProgressLine } from './output/scan-progress.js';
import { checkGuard } from './trust/guard.js';
import { formatInstallReport, type InstallFs, type InstallResult } from './install/index.js';
import {
  boundedCommand,
  isOutsideProject,
  makeProjectFiles,
  makeProjectWorkflowReader,
  outsideProjectRefusal,
  outsideProjectResult,
  resolveInsideProject,
  resolveRealFileInsideProject,
  type ProjectFiles,
} from './install/project-files.js';
import { planOverlay, writeOverlay } from './install/overlay.js';
import { planClaude, writeClaude } from './install/claude.js';
import { installClaudeSkills } from './install/claude-skill.js';
import { planCursor, readCursorUiFileGlobs, writeCursor } from './install/cursor.js';
import { planCodex, writeCodex } from './install/codex.js';
import { installCodexSkills } from './install/codex-skill.js';
import { installCi } from './install/history-ci.js';
import { installDocsCi } from './install/docs-ci.js';
import { readEnginePin } from './install/build-info.js';
import { installChromium } from './install/browser.js';
import { gitRunner } from './install/repo-git.js';
import { gateBranchTarget, verifyBranchRule, type GhReader } from './install/branch-rule.js';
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
import { projectSelfCheck } from './surfaces/self-check.js';
import { BYPASS_ONCE_PATH, makeReceiptFs, receiptToSave, saveReceipt } from './surfaces/receipt-store.js';
import { acceptedDebtPin } from './trust/debt-pin.js';
import { withoutLocalFileBinding } from './evidence/local-files.js';
import { noReceiptMessage, receiptConfigCheck } from './evidence/planned-config.js';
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
import { dueDateFrom, pastDueRefusal, policySentence, setDebtPolicy } from './history/policy.js';
import { EVIDENCE_FLOOR_PATH, parseEvidenceFloor } from './evidence/floor.js';
import { runServeBuild } from './judge/serve-build.js';
import { runExtractBuild } from './judge/extract-build.js';
import { prepareJudge, withoutRuntimeSettings } from './judge/prepare.js';
import { makeBrief, normalizeTaskFiles } from './brief/index.js';
import { formatBrief } from './output/brief.js';

// The config loader lives in intake so the stop hook and the overlay host can read config without
// loading every command. Re-exported here for callers that import it from the CLI.
export { loadConfig, parseConfigText };

/**
 * The exit code for an error that a command did not handle. A missing config file is a refusal
 * (exit 2): the request cannot be run as asked until usabl init drafts the file or --config names
 * it. Any other error is a run that failed (exit 4). Neither is a pass.
 */
export function exitCodeForUncaught(err: unknown): number {
  return err instanceof ConfigNotFoundError ? 2 : 4;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error;
}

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
 * Checks that each fixed path a command is about to write is inside the folder it runs in, before
 * the command reads, scans, or writes anything. Returns null when they all are. For a path that is
 * a link, or sits below one, that leads out, it prints the refusal on stderr and returns it, so the
 * caller exits with its own code for a refusal. With realFiles, a link that stays inside is refused
 * too: usabl init and usabl verify replace the whole file and do not read it as its own format first.
 */
async function refuseOutsideProject(
  command: string,
  paths: readonly string[],
  { prefix = 'usabl: ', realFiles = false }: { prefix?: string; realFiles?: boolean } = {},
): Promise<string | null> {
  const resolvePath = realFiles ? resolveRealFileInsideProject : resolveInsideProject;
  for (const path of paths) {
    try {
      await resolvePath(process.cwd(), path);
    } catch (error) {
      if (!isOutsideProject(error)) throw error;
      const message = outsideProjectRefusal(error, [], boundedCommand(command));
      process.stderr.write(`${prefix}${scrubString(message)}\n`);
      return message;
    }
  }
  return null;
}

/** What the evidence floor's path holds when it is a link, read inside the project (floor/linked.ts). */
function floorThroughLink(files: ProjectFiles): (path: string) => Promise<{ text: string | null } | null> {
  return async (path) => ((await symbolicLinkAt(process.cwd(), path)) === null ? null : { text: await files.readFile(path) });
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

/**
 * init's realpath port. The real path of a path in the folder usabl runs in, through symbolic
 * links, relative to that folder's own real path and with forward slashes. On another drive it is
 * absolute, written with a leading slash so init reads it as outside. Null when nothing is there,
 * and when no folder can be reached there: a symbolic link loop (ELOOP) or a path through a file
 * (ENOTDIR). init then gives its refusal for a folder it cannot use, not a raw system error.
 */
async function realpathFromRoot(path: string): Promise<string | null> {
  let real: string;
  try {
    real = await realpath(path);
  } catch (error) {
    if (isErrnoException(error) && (error.code === 'ENOENT' || error.code === 'ELOOP' || error.code === 'ENOTDIR')) {
      return null;
    }
    throw error;
  }
  const fromRoot = relative(await realpath(process.cwd()), real).split(sep).join('/');
  return isAbsolute(fromRoot) && !fromRoot.startsWith('/') ? `/${fromRoot}` : fromRoot;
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

const execFileAsync = promisify(execFile);

// The full commit id a trusted ref names, or null when it names no commit.
async function commitOfRef(ref: string): Promise<string | null> {
  const git = makeGitReader();
  return git.commitOf === undefined ? null : git.commitOf(ref);
}

// The repository root, as real paths, so a path given to brief can be made relative to it. Outside
// a git repository, or when git is missing, the working folder stands in for it, which is where
// every other command reads its files from.
async function repositoryRoot(): Promise<string> {
  const cwd = await realpath(process.cwd());
  try {
    const git = gitProcess(cwd);
    const { stdout } = await execFileAsync(git.file, ['rev-parse', '--show-toplevel'], { encoding: 'utf8', env: git.env });
    const top = stdout.trim();
    return top.length === 0 ? cwd : await realpath(top);
  } catch {
    return cwd;
  }
}

// The real path of a file as the operating system opens it, or null when it cannot be read. The
// native call follows a link before the `..` after it, as opening the file does: `x/..` is the
// folder above where `x` points, not the folder that holds `x`. Node's own realpath and
// path.resolve drop `x/..` as text first, so they name a file the open does not read.
function realPathOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

// A path as typed, made absolute without collapsing `..`, so realPathOrNull reads it as an open does.
function unnormalizedFrom(cwd: string, path: string): string {
  return isAbsolute(path) ? path : `${cwd}${sep}${path}`;
}

// Whether a config path, from the folder usabl runs in, is usabl.config.json at the repository
// root once every link is followed. A path that cannot be read is not that file.
async function isRootConfig(configPath: string): Promise<boolean> {
  const named = realPathOrNull(unnormalizedFrom(process.cwd(), configPath));
  return named !== null && named === realPathOrNull(join(await repositoryRoot(), ROOT_CONFIG));
}

// The bytes of usabl.config.json at the repository root now, the file the run bound into the
// receipt and the Stop hook reads, or null when it cannot be read.
async function readRootConfigBytes(): Promise<Buffer | null> {
  try {
    return await readRegularFile(join(await repositoryRoot(), ROOT_CONFIG));
  } catch {
    return null;
  }
}

// What a check says when it saves no receipt because it planned with another config.
const NO_RECEIPT_OTHER_CONFIG =
  'saved no receipt for this run. It planned with a config other than usabl.config.json at the repository ' +
  'root, the file the Stop hook plans from, so its result cannot answer a stop. The verdict of this run stands. ' +
  'The next stop runs its own check.';

// A read-only gh reader for the branch-rule check. The only method issues a GET against an
// api endpoint, building the argument list internally as ['api', endpoint] and never adding
// -X or --method, so it is read-only by construction rather than by convention. The call
// uses the list form, never a shell string. gh missing (ENOENT) returns null so the
// generator can refuse honestly instead of pretending the setting was verified.
function makeGhReader(): GhReader {
  return {
    getJson: async (endpoint) => {
      // Defense in depth: the endpoint is a fixed constant today, but reject anything shaped
      // like a flag or carrying extra tokens so it can never smuggle in a method change.
      if (endpoint.startsWith('-') || /\s/.test(endpoint)) {
        return null;
      }
      try {
        // gh is found as git is, never in a node_modules/.bin folder or in the repository, so a gh
        // a process in the session wrote there never runs with the person's gh login. A gh found
        // nowhere else throws as a missing program.
        const gh = trustedProcess('gh', [process.cwd()]);
        const { stdout, stderr } = await execFileAsync(gh.file, ['api', endpoint], { encoding: 'utf8', env: gh.env });
        return { code: 0, stdout, stderr };
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') {
          // gh is not installed at all. The generator turns this into cannot-verify.
          return null;
        }
        // A non-zero exit carries a numeric code plus captured output. Surface it so the
        // generator can tell "branch not protected" from an auth or network failure.
        const failure = error as { code?: number; stdout?: string; stderr?: string };
        if (typeof failure.code === 'number') {
          return { code: failure.code, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
        }
        return null;
      }
    },
  };
}

async function runInstall(opts: CliOptions): Promise<number> {
  // Exactly one target per run. Zero or several is refused before any file is touched.
  const refusal = installRefusal(opts);
  if (refusal !== null) {
    process.stderr.write(`usabl: ${refusal.message}\n`);
    return refusal.exitCode;
  }

  if (opts.installTarget === 'browser') {
    const status = installChromium();
    if (status !== 0) process.stderr.write('usabl: Chromium installation failed. Check the Playwright output and retry "usabl install --browser".\n');
    return status;
  }

  // branch-rule is read-only. It writes nothing and only verifies through a read-only gh
  // GET, so it takes the gh reader rather than a filesystem port.
  if (opts.installTarget === 'branch-rule') {
    // The branch to check is the one the gate workflow on disk runs on, read without writing. The
    // reader tells a folder or an unreadable file apart from no file, so neither reads as missing.
    // It reads the gate only inside this folder, so GitHub is never asked about a name from outside.
    const outcome = await verifyBranchRule(makeGhReader(), await gateBranchTarget(makeProjectWorkflowReader(process.cwd())));
    const stream = outcome.exitCode === 0 ? process.stdout : process.stderr;
    stream.write(formatInstallReport(outcome));
    return outcome.exitCode;
  }

  // Every file install reads or writes stays inside the folder it runs in. A path that is a link,
  // or sits below one, that leads out of it stops the install with exit 2 and writes nothing there.
  const installFs = makeProjectFiles(process.cwd());

  // Each generator splits into a pure plan step and a write step, mirroring init. Nothing
  // here reads a verdict, calls the gate, or consumes a file it just wrote.
  let result: InstallResult;
  try {
    if (opts.installTarget === 'overlay') {
      result = await writeOverlay(installFs, await planOverlay(installFs));
    } else if (opts.installTarget === 'claude') {
      result = await writeClaude(installFs, await planClaude(installFs));
    } else if (opts.installTarget === 'claude-skill') {
      result = await installClaudeSkills(installFs);
    } else if (opts.installTarget === 'cursor') {
      // The config is read the way every command reads it, so --config may name a file elsewhere.
      const uiFileGlobs = await readCursorUiFileGlobs(makeFsGlob(), opts.configPath);
      result = await writeCursor(installFs, await planCursor(installFs, uiFileGlobs));
    } else if (opts.installTarget === 'codex') {
      // Read-only: git rev-parse, so the message can say when Codex reads another checkout's hooks.
      result = await writeCodex(installFs, await planCodex(installFs, { linkedWorktree: () => isLinkedGitWorktree(process.cwd()) }));
    } else if (opts.installTarget === 'codex-skill') {
      result = await installCodexSkills(installFs);
    } else if (opts.installTarget === 'docs-ci') {
      // The engine pin comes from this usabl's build record, or stays the placeholder without one. git
      // reads the default branch the docs gate runs on, only locally.
      result = await installDocsCi(installFs, await readEnginePin(), gitRunner(process.cwd()));
    } else {
      // The pull request gate and the default-branch history workflow that turns on debt tracking.
      result = await installCi(installFs, await readEnginePin(), gitRunner(process.cwd()));
    }
  } catch (error) {
    if (!isOutsideProject(error)) throw error;
    // The refusal lists any file a target that writes several had written before it stopped.
    result = outsideProjectResult(error, installFs.written);
  }

  // Exit 0 (written or already wired) goes to stdout; a refusal (exit 2) goes to stderr,
  // matching the baseline and floor commands.
  const stream = result.exitCode === 0 ? process.stdout : process.stderr;
  stream.write(formatInstallReport(result));
  return result.exitCode;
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

  if (
    opts.command !== 'check' &&
    opts.command !== 'brief' &&
    opts.command !== 'comment' &&
    opts.command !== 'bypass' &&
    opts.command !== 'init' &&
    opts.command !== 'baseline' &&
    opts.command !== 'floor' &&
    opts.command !== 'drift' &&
    opts.command !== 'enforce' &&
    opts.command !== 'install' &&
    opts.command !== 'stop-hook' &&
    opts.command !== 'doctor' &&
    opts.command !== 'docs' &&
    opts.command !== 'history' &&
    opts.command !== 'debt' &&
    opts.command !== 'session' &&
    opts.command !== 'serve-build' &&
    opts.command !== 'extract-build' &&
    opts.command !== 'verify' &&
    opts.command !== 'import'
  ) {
    // The command table names a command this dispatch does not run. Refuse it the same way.
    process.stderr.write('usabl: unknown command. Run "usabl help" to list the commands.\n');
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

  if (opts.command === 'install') {
    return runInstall(opts);
  }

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

  if (opts.command === 'init') {
    // Init is a generator, not a check. Returning here keeps draft writes off
    // the verdict path and prevents a same-run consume of the new sidecar.
    const globber = makeFsGlob();
    // The files init writes are read, to see whether one is already there, and written only as real
    // files inside this folder. Any link at one stops init with exit 2 before it writes anything.
    const projectFiles = makeProjectFiles(process.cwd(), { realFiles: true });
    const ownFiles = (own: readonly string[]): Pick<InitFs, 'readFile' | 'writeFile'> => ({
      readFile: (path) => (own.includes(path) ? projectFiles.readFile(path) : globber.readFile(path)),
      writeFile: (path, contents) => projectFiles.writeFile(path, contents),
    });
    // The refusal for a link that appeared after the check, with the files already written.
    const initRefusal = (error: unknown): number => {
      if (!isOutsideProject(error)) throw error;
      const message = outsideProjectRefusal(error, projectFiles.written, boundedCommand('usabl init'));
      process.stderr.write(`usabl: ${scrubString(message)}\n`);
      return 2;
    };

    if (opts.docs) {
      // --docs drafts the usabl.docs.json sidecar for the detected docs format. It is a
      // separate onboarding from app-config init: a docs repo has no usabl.config.json to draft.
      const docsInitFs: DocsInitFs = { glob: globber.glob, ...ownFiles([DOCS_MANIFEST_PATH]) };
      let draft;
      try {
        // The adapter throws when it detects a format but cannot map a single page. A wrong
        // mapping is worse than a gap, so that surfaces as an error rather than a silent draft.
        draft = await inferDocsInit(docsInitFs);
      } catch (err) {
        // A file read error names a repository path, which can hold a control sequence.
        process.stderr.write(`usabl: ${shownError(err)}\n`);
        return 2;
      }
      if (draft === null) {
        // Deferred formats (Antora, MkDocs, Docusaurus) and no-docs repos are a clean no-op,
        // not a failure: there is simply no docs surface init can draft here.
        process.stdout.write(
          'No supported docs format detected (looked for a Pantheon titles/*/master.adoc or an AsciiBinder _topic_maps/_topic_map.yml). Nothing written.\n',
        );
        return 0;
      }
      if ((await refuseOutsideProject('usabl init', [DOCS_MANIFEST_PATH], { realFiles: true })) !== null) return 2;
      let result;
      try {
        result = await writeDocsInitDraft(docsInitFs, draft, { force: opts.force });
      } catch (error) {
        return initRefusal(error);
      }
      process.stdout.write(formatDocsInitReport(draft, result));
      return result.ok ? 0 : 2;
    }

    const initFs: InitFs = { glob: globber.glob, ...ownFiles(POLICY_FILES), realpath: realpathFromRoot };
    let draft;
    try {
      // Init throws when a derived screen id is one the parser would refuse, when it finds more
      // than one app and no --app, and when it finds no UI files. Each of those drafts would hide
      // a screen or read as idle, so the refusal surfaces as an error and nothing is written, the
      // same way docs init refuses.
      draft = await inferInit(initFs, {
        sessionConfigured: readStorageStateEnv(process.env) !== null,
        ...(opts.app === undefined ? {} : { appDir: opts.app }),
      });
    } catch (err) {
      // A file read error names a repository path, which can hold a control sequence.
      process.stderr.write(`usabl: ${shownError(err)}\n`);
      return 2;
    }
    // Both files are checked before either is written, so a link at the second one does not leave the
    // first one written.
    if ((await refuseOutsideProject('usabl init', POLICY_FILES, { realFiles: true })) !== null) return 2;
    let result;
    try {
      result = await writeInitDrafts(initFs, draft, { force: opts.force });
    } catch (error) {
      return initRefusal(error);
    }
    process.stdout.write(formatInitReport(draft, result));
    return result.ok ? 0 : 2;
  }

  if (opts.command === 'session') {
    // Saves a signed-in storage state for later scans. It runs no check and mints no verdict.
    return runSession({
      cwd: process.cwd(),
      configPath: opts.configPath,
      loadConfig: (path) => loadConfig(path),
      gitIgnoreState,
      openBrowser: (url, options) => openSessionBrowser(url, options),
      waitForConfirmation: waitForPerson,
      out: (line) => {
        process.stdout.write(`${line}\n`);
      },
      err: (line) => {
        process.stderr.write(`${line}\n`);
      },
    });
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
    process.stdout.write('NOT verified - BYPASS set for the next stop only.\n');
    return 0;
  }

  if (opts.command === 'baseline') {
    // Baseline is an explicit local generator. It writes only the floor draft and returns.
    const due = opts.due === undefined ? undefined : dueDateFrom(opts.due);
    if (due === null) {
      process.stderr.write('usabl: --due must be a date such as 2027-03-01, or an ISO-8601 UTC timestamp such as 2027-03-01T00:00:00.000Z. Nothing was scanned or written.\n');
      return 2;
    }
    const pastDue = due === undefined ? null : pastDueRefusal(due, new Date().toISOString());
    if (pastDue !== null) {
      process.stderr.write(`usabl: ${pastDue}\n`);
      return 2;
    }
    const config = await loadConfig(opts.configPath);
    // The floor is written only inside this folder. A link at it that leads out is refused before
    // the scan, so the browser never starts for a floor that cannot be written. A link that stays
    // inside is followed only to a file that already is a floor (floor/linked.ts).
    if ((await refuseOutsideProject('usabl baseline', [EVIDENCE_FLOOR_PATH])) !== null) return 2;
    const deps = await buildDeps(config, {
      ...(opts.trustedRef === null ? {} : { trustedRef: opts.trustedRef }),
    });
    try {
      const floorFiles = makeProjectFiles(process.cwd());
      const baselineFs: BaselineFs = {
        writeFile: floorFiles.writeFile,
        readThroughLink: floorThroughLink(floorFiles),
      };
      const outcome = await runBaseline(deps, config, baselineFs, {
        ...(opts.trustedRef === null ? {} : { trustedRef: opts.trustedRef }),
        partial: opts.partial,
        ...(due === undefined ? {} : { due }),
        ...(process.stderr.isTTY === true ? { onScreen: printScanProgress } : {}),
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
      const output = opts.html ? renderDocsHtml(projected.artifacts) : projected.json;
      process.stdout.write(output + '\n');
      return 0;
    } finally {
      await deps.browser.close();
    }
  }

  // The root config is found at the repository root, the folder the Stop hook reads it from, so a
  // check from a subfolder can name it by its relative path.
  const scopeFolders = opts.branchScope ? { cwd: await realpath(process.cwd()), root: await repositoryRoot() } : null;
  const refusal =
    (scopeFolders === null ? null : branchScopeRefusal(opts, scopeFolders.cwd, scopeFolders.root, realPathOrNull)) ??
    ciRefusal(opts);
  if (refusal !== null) {
    process.stderr.write(`usabl: ${refusal.message}\n`);
    return refusal.exitCode;
  }
  if (scopeFolders !== null) {
    // The Stop hook runs at the repository root. A branch check from a subfolder runs there too, so
    // it reads the guarded files the hook reads and saves its receipt where the next stop looks.
    if (scopeFolders.cwd !== scopeFolders.root) {
      process.chdir(scopeFolders.root);
    }
    // The refusal above has proved the config path names the root file, so the check opens that
    // file by its plain name, from the root, and never by the path as typed.
    opts = { ...opts, configPath: ROOT_CONFIG };
  }
  // A receipt binds the bytes of usabl.config.json at the root, the file the Stop hook plans from,
  // not the bytes of the config this check plans with. So a receipt is saved only when the two are
  // the same file. Taken before the config is read, so the answer is about the file that is read.
  const plannedWithRootConfig = await isRootConfig(opts.configPath);

  // The commit the trusted ref names, read once, before anything else reads the ref. Every trusted
  // read of this check is at that commit, so a ref that moves while the check runs cannot give the
  // guard one commit and the waivers read another. The run still gets the name, so what it prints
  // names the ref as typed. A name that names no commit is read as before, and its first read, the
  // change listing, fails with git's error for it.
  const trustedCommit = opts.trustedRef === null ? null : await commitOfRef(opts.trustedRef);
  const atTrustedCommit = (git: GitReader): GitReader =>
    opts.trustedRef === null || trustedCommit === null ? git : gitReaderAtCommit(git, opts.trustedRef, trustedCommit);

  // The judge's browser. The origins it may reach come from the trusted ref, and the build digest
  // it records comes from the workflow, checked again here.
  let judge: Extract<Awaited<ReturnType<typeof prepareJudge>>, { ok: true }> | null = null;
  if (opts.isolatedBrowser) {
    const git = atTrustedCommit(makeGitReader());
    const prepared = await prepareJudge({
      trustedRef: opts.trustedRef,
      configPath: opts.configPath,
      buildDigestEnv: process.env.USABL_BUILD_DIGEST,
      readAtRef: (ref, path) => git.show(ref, path),
      readWorking: async (path) => {
        try {
          return await readRegularText(path);
        } catch (error) {
          if (isErrnoException(error) && error.code === 'ENOENT') {
            return null;
          }
          throw error;
        }
      },
      log: (text) => process.stderr.write(text),
    });
    if (!prepared.ok) {
      process.stderr.write(`usabl: ${prepared.message}\n`);
      return prepared.exitCode;
    }
    judge = prepared;
  }

  // The judge runs on the trusted config. The head's copy is never parsed here, so an invalid one
  // cannot stop the judge before it scans; the guard still compares its bytes and reports it.
  // Without a readable trusted config the head's copy plans the run, with its runtime settings
  // taken out, and no origin is allowed, so every screen it plans is a coverage gap.
  // The bytes a run plans from are kept, so the receipt is saved only while the root config still
  // holds those bytes. See planned-config.ts.
  let config: UsablConfig;
  let plannedBytes: Buffer | null = null;
  if (judge === null || opts.trustedRef === null) {
    const loaded = await loadConfigWithBytes(opts.configPath);
    config = loaded.config;
    plannedBytes = loaded.bytes;
  } else {
    config = judge.config ?? withoutRuntimeSettings(await loadConfig(opts.configPath));
  }
  const built = await buildDeps(config, {
    // Static-only denies live checks as explicit capability gaps instead of silent omission.
    allowedCapabilities: opts.staticOnly ? [] : ['live'],
    // buildDeps reads the trusted config and requirements itself, so it gets the commit.
    ...(opts.trustedRef === null ? {} : { trustedRef: trustedCommit ?? opts.trustedRef }),
    ...(judge === null ? {} : { isolation: judge.isolation }),
  });
  // A CI run binds no local files into its receipt: CI has none to bind, and its Result is an
  // artifact others read, where a hash of a short secret in .env could be guessed offline.
  const unpinned = opts.ci ? withoutLocalFileBinding(built) : built;
  const deps =
    opts.trustedRef === null || trustedCommit === null ? unpinned : depsAtCommit(unpinned, opts.trustedRef, trustedCommit);
  try {
    let changedFiles: string[] | undefined;
    let baseRevision: string | null = null;
    let scopePolicyRef: string | null = null;
    let policyFromBranch = false;
    let scopeNote: string | null = null;
    // The tip of the trusted branch, when the branch is behind it. CI judges against that tip.
    let mainTip: string | null = null;
    // The trusted branch the starting commit was found on, such as origin/main. It comes from the
    // repository, so it is printed inside the untrusted frame.
    let trustedBranch: string | null = null;
    const trustedBranchPieces = (): string[] =>
      trustedBranch === null ? [] : [boundField(`${TRUSTED_BRANCH_PIECE}: ${trustedBranch}`, 'gapReason')];
    if (opts.trustedRef !== null) {
      try {
        changedFiles = await listChangedFiles(deps.git, opts.trustedRef);
      } catch (err) {
        // A link no receipt can bind is the named gap a plain check gives, with the link inside
        // the untrusted frame. It checks nothing and exits 4.
        if (err instanceof UnboundLinkError) {
          process.stderr.write(unboundLinkCheckText(err.link) + '\n');
          return 4;
        }
        throw err;
      }
    } else if (opts.branchScope) {
      // The Stop hook's scope, found by the same function, so the receipt binds the same starting
      // commit and the next stop of this tree answers from it. A gap checks nothing and never
      // exits 0, so it cannot read as a clean check. Neither does a branch older than the setup.
      const scope = await resolveBranchScope(() => findStartingCommit(scopeGit(process.cwd())), deps.git);
      if (scope.kind === 'gap') {
        process.stderr.write(branchScopeGapText(scope) + '\n');
        return 4;
      }
      if (scope.kind === 'older-than-setup') {
        process.stderr.write(olderThanSetupText(scope) + '\n');
        return 4;
      }
      changedFiles = scope.changedFiles;
      baseRevision = scope.baseRevision;
      scopePolicyRef = scope.policyRef;
      policyFromBranch = scope.policyFromBranch;
      scopeNote = scope.note;
      mainTip = scope.mainTip;
      trustedBranch = scope.branch;
    }
    // A plain check lets the run list the changes, once, after it reads the tree it binds. The run
    // reads a link no receipt can bind as a failed run, with the link's name outside the untrusted
    // frame, so the listing records such a link, and the check then prints the named gap
    // --branch-scope gives instead. It checks nothing and exits 4. Any other listing failure is
    // left to the run, which reports it. Self-check stays advisory.
    let unboundLink: string | null = null;
    const listsInRun = opts.trustedRef === null && !opts.branchScope && !opts.selfCheck;
    const runDeps: typeof deps = !listsInRun
      ? deps
      : {
          ...deps,
          git: {
            ...deps.git,
            statusZ: () =>
              deps.git.statusZ().catch((err: unknown) => {
                if (err instanceof UnboundLinkError) unboundLink = err.link;
                throw err;
              }),
          },
        };

    // CI compares guarded policy with the tip of the trusted branch. A guarded file the trusted
    // branch changed after this branch left it is one CI reads as changed by the pull request, so
    // the check stops here, as the Stop hook does. A guard that cannot read the tip is not judged:
    // the check runs at the starting commit, as before, and says so.
    let tipProblem: string | null = null;
    if (mainTip !== null && scopePolicyRef !== null) {
      const startRef = scopePolicyRef;
      const sinceStart = await checkGuard(deps, startRef).catch(() => null);
      if (sinceStart !== null) {
        try {
          const mainChanged = (await checkGuard(deps, mainTip)).filter((path) => !sinceStart.includes(path));
          if (mainChanged.length > 0) {
            const lines = mainChangedPolicyLines(mainChanged.length, 'nothing', 'run usabl check --branch-scope again');
            const frame = frameUntrustedBlock([
              boundField(`${MAIN_CHANGED_PIECE}: ${mainChanged.join(', ')}`, 'gapReason'),
              ...trustedBranchPieces(),
            ]);
            process.stderr.write(`usabl: ${[lines.head, lines.why, lines.next, frame].join('\n')}\n`);
            return 2;
          }
        } catch (err) {
          tipProblem = err instanceof Error ? err.message : String(err);
        }
      }
    }

    // With a starting commit, policy is read and guarded at that commit, as the Stop hook and CI
    // read it, so a policy change committed on the branch is a guarded change here too. On a
    // branch that sets usabl up there is no policy there, so the branch's own is read, and the
    // verdict line says it is not approved yet. Deps are still built without a trusted ref, so a
    // saved session still signs the scan in.
    const policyRef = opts.trustedRef ?? scopePolicyRef;
    // The receipt carries the accepted debt the run judged with, so a Stop hook whose session pinned
    // less does not answer from it.
    let acceptedDebt: string | null = null;
    const ran = await run(runDeps, config, {
      ...(policyRef === null ? {} : { trustedRef: policyRef }),
      ...(changedFiles === undefined ? {} : { changedFiles }),
      ...(baseRevision === null ? {} : { baseRevision }),
      ...(mainTip === null ? {} : { mainTip }),
      onEffectiveFloor: (used) => {
        acceptedDebt = acceptedDebtPin(used.floor, used.effectiveFloor);
      },
      // Only for a person at a terminal: not beside JSON, and not in the check an assistant runs.
      ...(process.stderr.isTTY === true && !opts.json && !opts.selfCheck ? { onScreen: printScanProgress } : {}),
    });
    if (unboundLink !== null) {
      process.stderr.write(unboundLinkCheckText(unboundLink) + '\n');
      return 4;
    }
    if (scopeNote !== null) {
      process.stderr.write(scopeNote + '\n');
    }
    const result = judge === null ? ran : judge.finish(ran);
    // Why the check could not judge against the tip of the trusted branch, or null.
    const tipDebt = result.debt?.mainTip;
    const tipNotJudged = tipProblem ?? (tipDebt !== undefined && !tipDebt.judged ? (tipDebt.detail ?? 'no reason given') : null);
    // Verified local checks persist local proof so the stop-hook fast path can re-check without a
    // browser. A CI run saves none. The write never follows a symbolic link.
    // A run planned with another config, or with the trusted ref's config through the judge, saves
    // none: its receipt would answer a stop planned with a config it did not read.
    // A check that could not judge against the tip saves no receipt, so the next stop runs the check.
    const receipt = tipNotJudged === null ? receiptToSave(result, { ci: opts.ci, acceptedDebt, mainTip, sessionHash: deps.sessionHash ?? null }) : null;
    // The root config is read once more just before the save. A second process that swapped it
    // while the check ran leaves bytes the check did not plan with, or a receipt bound to them.
    const configCheck =
      receipt === null || plannedBytes === null || !plannedWithRootConfig || judge !== null
        ? null
        : await receiptConfigCheck({
            deps: (await realpath(process.cwd())) === (await repositoryRoot()) ? deps : null,
            config,
            receipt,
            plannedBytes,
            currentBytes: await readRootConfigBytes(),
          });
    if (receipt !== null && (!plannedWithRootConfig || judge !== null)) {
      process.stderr.write(`usabl: ${NO_RECEIPT_OTHER_CONFIG}\n`);
    } else if (configCheck !== null && configCheck !== 'bound') {
      process.stderr.write(`usabl: ${noReceiptMessage(configCheck)}\n`);
    } else if (receipt !== null) {
      const saved = await saveReceipt(makeReceiptFs(process.cwd()), receipt, checkCommandFor(baseRevision));
      if (saved.status === 'refused') {
        process.stderr.write(`usabl: ${saved.message}\n`);
      }
    }
    if (opts.selfCheck) {
      // Self-check is advisory and keeps exit 0 so stop-hook remains the only gate for continuation.
      const advisory = projectSelfCheck(result, config);
      process.stdout.write(advisory.message + '\n');
      return advisory.advisoryExitCode;
    }
    const verdictNotes = [
      ...(policyFromBranch ? [POLICY_FROM_BRANCH_VERDICT_NOTE] : []),
      ...(tipNotJudged === null ? [] : [MAIN_TIP_NOT_JUDGED_VERDICT_NOTE]),
    ];
    const projected = projectCli(result, verdictNotes.length === 0 ? {} : { verdictNote: verdictNotes.join(', ') });
    if (tipNotJudged !== null) {
      const frame = frameUntrustedBlock([boundField(`reason: ${tipNotJudged}`, 'gapReason')]);
      process.stderr.write(`usabl: ${[...mainTipNotJudgedLines('run usabl check --branch-scope again'), frame].join('\n')}\n`);
    }
    // A regression the fixes main confirmed after this branch left it made stricter says so.
    const behind =
      result.accessibilityVerdict === 'regression' && tipDebt !== undefined && tipDebt.judged && tipDebt.lowered > 0;
    const branchPieces = trustedBranchPieces();
    const behindLines = !behind
      ? []
      : [BEHIND_TRUSTED_BRANCH_LINE, ...(branchPieces.length === 0 ? [] : [frameUntrustedBlock(branchPieces)])];
    if (opts.json) {
      process.stdout.write(projected.json + '\n');
      if (behind) process.stderr.write(`usabl: ${behindLines.join('\n')}\n`);
      return projected.exitCode;
    }
    // A local run has no pull request to approve on, so it also says how to clear the state here.
    const nextSteps =
      opts.trustedRef === null
        ? localApprovalNextSteps(result, policyRef === null ? 'last-commit' : 'starting-commit')
        : [];
    process.stdout.write([projected.text, ...behindLines, ...nextSteps].join('\n') + '\n');
    return projected.exitCode;
  } finally {
    // Always close browser resources, even when run() throws before returning a Result.
    await deps.browser.close();
  }
}
