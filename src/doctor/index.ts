/**
 * `usabl doctor`: a read-only self-check that projects what is wired, missing, drifted, or
 * unknown across the usabl integration surfaces.
 * This unit is read-only and mints NO verdict. It never writes a file, never calls the gate,
 * and never reads a Result. It reuses the install family's recognition predicates in plan
 * (read-only) mode instead of re-deriving weaker checks, because a re-implemented recognizer
 * could fail toward success. Recognition never fails toward success here: a surface it cannot
 * positively confirm reports missing, drifted, or unknown, never "wired". unknown is a
 * first-class state for "cannot positively confirm" and is never collapsed into wired.
 * runDoctor always exits 0 when it renders a report, because a missing surface is information,
 * not a doctor failure, and doctor must never become a second verdict authority.
 */
import { FAILSAFE_SCHEMA, load } from 'js-yaml';
import type { InstallFs } from '../install/index.js';
import { isOutsideProject, OutsideProjectError, outsideProjectStep } from '../install/project-files.js';
import { CONFIG_PATH } from '../install/app-origin.js';
import { planOverlay } from '../install/overlay.js';
import { planClaude, type TimeoutProblem } from '../install/claude.js';
import {
  CLAUDE_DEFAULT_HOOK_TIMEOUT_SECONDS,
  CLAUDE_STOP_TIMEOUT_SECONDS,
  CURSOR_STOP_TIMEOUT_SECONDS,
  MIN_HOST_TIMEOUT_SECONDS,
  STOP_HOOK_TIMEOUT_ENV,
} from '../surfaces/stop-hook-deadline.js';
import { CLAUDE_SKILLS } from '../install/claude-skill.js';
import { CODEX_SKILLS } from '../install/codex-skill.js';
import { planSkill, type SkillDescriptor } from '../install/skill-file.js';
import { CURSOR_HOOKS_JSON_PATH, CURSOR_STOP_SCRIPT_PATH, planCursor, readCursorUiFileGlobs, type CursorTimeoutProblem } from '../install/cursor.js';
import {
  CODEX_CONFIG_TOML_PATH,
  CODEX_HOOKS_PATH,
  CODEX_STOP_MIN_USABL_VERSION,
  CODEX_STOP_TIMEOUT_SECONDS,
  planCodex,
  type CodexPlan,
  type CodexTimeoutProblem,
} from '../install/codex.js';
import { legacyDownloadDrift, reportUpgradeStep } from '../install/usabl-command.js';
import {
  classifyGateWorkflow,
  ENGINE_REF_PLACEHOLDER,
  GITMODULES_PATH,
  hasSubmodules,
  setsUpSubmodules,
  USABL_GATE_WORKFLOW_PATH,
  type GateWorkflowState,
} from '../install/ci.js';
import { classifyHistoryWorkflow, USABL_HISTORY_WORKFLOW_PATH } from '../install/history-ci.js';
import { gateBranchTarget, verifyBranchRule, REQUIRED_CHECK, type BranchTarget, type GhReader } from '../install/branch-rule.js';
import { workflowTriggerBranch } from '../install/repo-git.js';
import { classifyDocsGateWorkflow, USABL_DOCS_GATE_WORKFLOW_PATH } from '../install/ci.js';
import { DOCS_GATE_BRANCHED, GATE_BRANCHED, earlierDraftPin, type BranchedWorkflow } from '../install/workflow-branch.js';
import { HISTORY_BRANCHED } from '../install/history-ci.js';
import { compileCodeownersPattern, readCodeownersLine, type CodeownersMatch } from '../primitives/match-codeowners.js';
import { parseConfiguredManifest } from '../coverage/route-manifest.js';
import { missingRoutesStepForDoctor } from '../init/routes-advice.js';
import { parseUsablConfig } from '../intake/config.js';
import { uiFileGlobsRefusal } from '../intake/ui-file-globs.js';
import type { UsablConfig } from '../contracts/index.js';
import { parseEvidenceFloor } from '../evidence/floor.js';
import { policyOn, policySentence } from '../history/policy.js';
import { scannerNamesText, scannerVersionFix, unreadableScanners } from '../evidence/receipt.js';
import type { ScannerVersions } from '../contracts/index.js';
import { EVIDENCE_FLOOR_PATH } from '../baseline/index.js';
import { parseDocsManifest } from '../coverage/docs-manifest.js';
import { parseWaiverLedger } from '../run.js';
import {
  isStorageStateExpired,
  readStorageStateEnv,
  savedSessionBlock,
  SESSION_STATE_PATH,
  sessionIgnoreProblem,
  sessionModeProblem,
  STORAGE_STATE_ENV_VAR,
  type EnvReader,
  type GitIgnoreState,
} from '../deps/session.js';
import { neutralize } from '../primitives/neutralize.js';
import { scrubString } from '../surfaces/scrub.js';
import { readCodeownersLimits } from '../surfaces/policy-enforce.js';
import { readGuardedEntries, readWideNotice, type GuardedEntry } from '../trust/guard.js';
import { operatorText } from '../intake/config-error.js';
import type { PlaywrightBootstrapProbe } from './playwright-bootstrap.js';
import { collectEngineReports, formatEngineReports } from './engines.js';
import type { InstalledPackage } from '../providers/engines/shared.js';
import type { ChromiumSandboxProbe } from './sandbox-probe.js';
import { isOlderThanMinimum, MIN_GIT_VERSION, parseGitVersion, type GitVersionProbe } from './git-version.js';
import { SANDBOX_FIX } from '../deps/sandbox.js';
import { trimSlashes, trimTrailingSlashes } from '../primitives/trailing-text.js';

// The code-owners file the policy gate reads. Doctor reconciles it against guardedPaths so the
// two lists cannot drift silently.
const CODEOWNERS_PATH = '.github/CODEOWNERS';

// The waiver ledger path the gate reads. There is no shared constant for it today (run.ts,
// guard.ts, and init all use the literal), so doctor names it locally rather than invent a
// weaker presence-only waiver check.
const WAIVERS_PATH = '.usabl-waivers.json';

// Surface labels are named once and reused by both the collector and the read-failure guard,
// so an unreadable surface reports the same label as a readable one and the two never drift.
const CONFIG_LABEL = 'usabl config';
// The label names the variable, never its value. The value is a path the operator chose and
// the file it names holds live session cookies, so neither belongs in a printed report.
const SESSION_LABEL = `authenticated session (${STORAGE_STATE_ENV_VAR} or ${SESSION_STATE_PATH})`;
const ROUTES_LABEL = 'route manifest (usabl.routes.json)';
const EVIDENCE_FLOOR_LABEL = `evidence floor (${EVIDENCE_FLOOR_PATH})`;
const WAIVERS_LABEL = `waiver ledger (${WAIVERS_PATH})`;
const DEBT_POLICY_LABEL = 'overdue debt policy (debtPolicy in usabl.config.json)';
const OVERLAY_LABEL = 'dev overlay plugin (Vite or webpack)';
const STOP_HOOK_LABEL = 'claude stop hook (.claude/settings.json)';
// One report per installed skill, so a missing or drifted usabl-fix skill is not hidden behind
// the usabl-check skill's state. The id and label are derived from the host and the descriptor
// so a new skill added to CLAUDE_SKILLS or CODEX_SKILLS is reported without a further doctor edit.
// Both hosts write skills named usabl-check and usabl-fix, so the host keeps their ids apart.
type SkillHost = 'claude' | 'codex';
function skillId(host: SkillHost, skill: SkillDescriptor): string {
  return `${host}-skill:${skill.humanName}`;
}
function skillLabel(host: SkillHost, skill: SkillDescriptor): string {
  return `${host} ${skill.humanName} skill (${skill.path})`;
}
const CURSOR_LABEL = 'cursor stop hook + assistant (.cursor/hooks + commands + rules)';
const CODEX_STOP_HOOK_LABEL = `codex stop hook (${CODEX_HOOKS_PATH})`;
const CI_LABEL = 'ci gate workflow (.github/workflows/usabl-gate.yml)';
const HISTORY_CI_LABEL = `ci history workflow (${USABL_HISTORY_WORKFLOW_PATH})`;
const DOCS_CI_LABEL = `ci docs gate workflow (${USABL_DOCS_GATE_WORKFLOW_PATH})`;
// The label names the check the operator must require and the branch the check read. It reads the
// check name from branch-rule rather than spelling it out, so doctor can never tell someone to
// require a stale job name.
function branchRuleLabel(target: BranchTarget): string {
  return target.source !== 'assumed'
    ? `branch protection (${target.name} requires ${REQUIRED_CHECK})`
    : `branch protection (${target.name}, assumed, requires ${REQUIRED_CHECK})`;
}
const PLAYWRIGHT_CHROMIUM_LABEL = 'playwright chromium (headless browser)';
const CHROMIUM_SANDBOX_LABEL = 'chromium sandbox (isolates the pages usabl scans)';
const POLICY_SCOPE_LABEL = 'policy scope (guardedPaths covers CODEOWNERS)';
const WORKFLOW_OWNERS_LABEL = 'workflow owners (CODEOWNERS gives .github/workflows/ an owner)';
// The directory GitHub runs workflows from, and the file extensions it runs.
const WORKFLOWS_DIR = '.github/workflows';
const WORKFLOW_EXTENSIONS = ['yml', 'yaml'] as const;
// Stand-ins for a workflow file a pull request adds. No supported CODEOWNERS literal can contain
// "[", so only a wildcard can match these stems, and a rule that matches every one of them, at
// every length here, matches any new workflow name.
const NEW_WORKFLOW_STEMS = ['', '[', '[[', '[[[[[[[[', '['.repeat(40)];
const READINESS_SIGNALS_LABEL = 'readiness signals (reachedWhen on screens with floored debt)';
const REQUIRED_JOB_LABEL = `required check (one ${REQUIRED_CHECK} job in ${WORKFLOWS_DIR}/)`;

// Four states, and unknown is first class. wired is a positive confirmation. missing is a
// confident absence. drifted is present-but-not-what-usabl-expects. unknown is "cannot
// positively confirm", and it is never mapped from anything but a genuine cannot-confirm
// signal. A recognizer that is unsure lands here, never on wired.
export type SurfaceState = 'wired' | 'missing' | 'drifted' | 'unknown';

export interface SurfaceReport {
  id: string;
  label: string;
  state: SurfaceState;
  // The one honest next step for this surface. Empty when wired (no action), except the Codex
  // Stop hook row, whose wired step says what usabl cannot see. May embed a file-derived value
  // such as the operator-supplied config path, so formatDoctorReport neutralizes it at print time.
  nextStep: string;
}

export interface DoctorDeps {
  // The reader for a file the person names: the config --config names, and the session file
  // USABL_STORAGE_STATE names. Read-only by contract: doctor only calls readFile and glob. Pass an
  // InstallFs whose writeFile throws so a doctor path that ever tried to write fails loudly.
  fs: InstallFs;
  // The reader for every file at a fixed path in the project, such as .github/CODEOWNERS,
  // .usabl-evidence.json, and the files usabl install writes. The CLI passes one that refuses a path
  // that is a link, or sits below one, that leads out of the folder doctor runs in, so a row never
  // reads as wired from a file outside, and no text from such a file is printed. Without it, those
  // rows read through fs.
  projectFs?: InstallFs;
  gh: GhReader;
  // The config path to inspect. Defaults to usabl.config.json at the call site, or whatever
  // the operator passed via --config.
  configPath: string;
  // The process environment, injected for the same reason fs and gh are: a collector that
  // reached for process.env directly would be a surface no test could set up honestly.
  env: EnvReader;
  // Probes the Playwright Chromium install that "usabl check" uses for browser scans. Injected
  // in tests so doctor never reaches the real environment.
  probePlaywrightChromium: () => Promise<PlaywrightBootstrapProbe>;
  // Reads the scanner versions a receipt binds, the way "usabl check" reads them. The CLI always
  // passes it. A caller that leaves it out gets no version check in the browser report.
  readScannerVersions?: () => Promise<Pick<ScannerVersions, 'axeCore' | 'playwright' | 'chromium'>>;
  // Starts Chromium with its sandbox to learn whether this system can provide one. Injected in
  // tests so doctor never starts a browser there.
  probeChromiumSandbox: () => Promise<ChromiumSandboxProbe>;
  // Milliseconds since the Unix epoch, for judging session cookie expiry. Injected for the same
  // reason env is, and defaults to the wall clock so existing callers need not pass one.
  now?: () => number;
  // What git says about the session file, its permission bits, and what is in its place.
  // The CLI always passes all three. A caller that leaves them out gets no git or mode check, and the
  // report says so.
  sessionFile?: {
    ignoreState(path: string): Promise<GitIgnoreState>;
    mode(path: string): Promise<number | null>;
    // Why a run refuses what is in the place of the saved session, or null.
    placeProblem?(): Promise<string | null>;
    // Why a run refuses the file at the path USABL_STORAGE_STATE names, or null.
    sourceProblem?(path: string): Promise<string | null>;
  };
  // Finds an installed engine package the way the run's dynamic import would, without loading it.
  // Injected so tests never depend on what node_modules holds. Defaults to a read of node_modules.
  probeEnginePackage?: (packageName: string) => Promise<InstalledPackage>;
  // The files in the last commit under a path ('' is the whole tree). The CLI passes a git listing.
  // Without it, doctor reads the working tree, and says a literal guarded entry guards nothing
  // only when no file is there either.
  headFiles?: (prefix: string) => Promise<string[]>;
  // Runs `git --version`. The CLI always passes it. A caller that leaves it out gets no git report.
  probeGitVersion?: () => Promise<GitVersionProbe>;
  // Runs `git rev-parse --git-dir --git-common-dir` to learn whether the folder is inside a linked
  // Git worktree, or null when git cannot tell. The CLI always passes it. A caller that leaves it
  // out gets no worktree check in the Codex Stop hook row.
  linkedWorktree?: () => Promise<boolean | null>;
  // Reads a gate workflow for the branch rule check, the way "usabl install --branch-rule" reads
  // it: null only when nothing is at the path, and a throw for a folder or a file usabl cannot
  // read. fs.readFile reads a folder as no file, which would turn a gate usabl cannot read into a
  // missing gate, so it is required: a caller cannot fall back to that read by leaving it out. The
  // CLI passes makeProjectWorkflowReader, which refuses a link that leads out, as projectFs does.
  readWorkflow: (path: string) => Promise<string | null>;
}

function isFsReadError(error: unknown): boolean {
  // A Node file-system failure (EACCES, EIO, EISDIR, and the like) is an Error carrying a
  // string `code`. That is a genuine "usabl could not read this surface" signal, which doctor
  // maps to unknown. A programmer error (a TypeError, or a thrown non-Error) has no such code,
  // so it is NOT swallowed here: it propagates to the cli catch-all as exit 4, where a real
  // bug belongs. Hiding it behind unknown would fail toward success.
  return error instanceof Error && typeof (error as { code?: unknown }).code === 'string';
}

async function guardRead<T extends SurfaceReport | null>(
  id: string,
  label: string,
  collect: () => Promise<T>,
): Promise<T | SurfaceReport> {
  // Wrap each collector so an unexpected file-system read error becomes an honest unknown
  // rather than crashing the whole report to exit 4. Only fs errors are absorbed; a
  // programmer error re-throws so it is never masked as a surface state.
  try {
    return await collect();
  } catch (error) {
    // A file behind a link that leads out of this folder is never read, so the row cannot be
    // confirmed. The step names the path and the link.
    if (isOutsideProject(error)) {
      return { id, label, state: 'unknown', nextStep: outsideProjectStep(error) };
    }
    if (!isFsReadError(error)) {
      throw error;
    }
    // Recognition never fails toward success: an unreadable surface cannot be confirmed, so it
    // is unknown, never wired. It is also not "missing", because a permission error is not a
    // confident absence.
    return {
      id,
      label,
      state: 'unknown',
      nextStep: `usabl could not read ${label}; check file permissions.`,
    };
  }
}

// The reader for every file at a fixed path in the project. See DoctorDeps.projectFs.
function projectFs(deps: DoctorDeps): InstallFs {
  return deps.projectFs ?? deps.fs;
}

// The config as text, or null when it is not there. The default config is a fixed path in the
// project. A file the person names with --config is their choice and is read as named.
function readConfigText(deps: DoctorDeps): Promise<string | null> {
  return (deps.configPath === CONFIG_PATH ? projectFs(deps) : deps.fs).readFile(deps.configPath);
}

// The reader for a helper that reads the config at deps.configPath next to files of the project.
function configAndProjectFs(deps: DoctorDeps): InstallFs {
  const project = projectFs(deps);
  return { ...project, readFile: (path) => (path === deps.configPath ? readConfigText(deps) : project.readFile(path)) };
}

// The same, for the routes step, which also reads the router file the config names. Only a boolean
// comes of that read. A name the config writes with .. or as an absolute path is read as named, as
// a run reads it. A link that leads out is refused, and the step is the one for a router usabl
// cannot read.
function routesStepFs(deps: DoctorDeps): InstallFs {
  const project = configAndProjectFs(deps);
  return {
    ...project,
    readFile: async (path) => {
      try {
        return await project.readFile(path);
      } catch (error) {
        if (isOutsideProject(error) && error.link === null) return deps.fs.readFile(path);
        throw error;
      }
    },
  };
}

// The workflow files GitHub runs, by path. The folder is read first: a folder reads as no file, and
// one behind a link that leads out is refused, so the row is unknown and no name in an outside
// folder is listed. The refusal names the files the row is about.
async function workflowFiles(deps: DoctorDeps): Promise<string[]> {
  const fs = projectFs(deps);
  try {
    await fs.readFile(WORKFLOWS_DIR);
  } catch (error) {
    if (isOutsideProject(error)) throw new OutsideProjectError(`${WORKFLOWS_DIR}/*.yml`, error.link, error.reason);
    // Anything else says nothing about a link. The listing below answers as it always did.
    if (!isFsReadError(error)) throw error;
  }
  return [...(await fs.glob(WORKFLOW_EXTENSIONS.map((ext) => `${WORKFLOWS_DIR}/*.${ext}`)))].sort();
}

async function collectConfig(deps: DoctorDeps): Promise<SurfaceReport> {
  // Read the bytes directly. loadConfig throws on a missing file, which would crash doctor,
  // so doctor reads with the null-on-missing fs and parses in a try/catch of its own. A real
  // fs read error (not a missing file) propagates to guardRead, which maps it to unknown.
  const raw = await readConfigText(deps);
  if (raw === null) {
    return {
      id: 'config',
      label: CONFIG_LABEL,
      state: 'missing',
      nextStep: `No usabl config. Run "usabl init" to create ${deps.configPath}.`,
    };
  }
  let config: UsablConfig;
  try {
    config = parseUsablConfig(raw);
  } catch {
    return {
      id: 'config',
      label: CONFIG_LABEL,
      state: 'drifted',
      nextStep: `${deps.configPath} is present but does not parse as a usabl config. Fix the JSON, or re-run "usabl init".`,
    };
  }
  // usabl check refuses a config with an empty uiFileGlobs list, so it is not wired. Same rule and
  // sentence as the loader. A docs manifest read error propagates to guardRead, as above.
  const refusal =
    config.uiFileGlobs.length === 0 ? uiFileGlobsRefusal(config, await projectFs(deps).readFile('usabl.docs.json'), deps.configPath) : null;
  if (refusal !== null) {
    return { id: 'config', label: CONFIG_LABEL, state: 'drifted', nextStep: refusal };
  }
  return { id: 'config', label: CONFIG_LABEL, state: 'wired', nextStep: '' };
}

async function collectSession(deps: DoctorDeps): Promise<SurfaceReport> {
  // Without a session usabl scans signed out, which is how a login-gated application was
  // measured as three blank pages and still received a verdict. So the missing state carries
  // the consequence, not just the variable name. Nothing here prints the variable's path or any
  // file contents: that path can name a private location and the file holds live session tokens,
  // so doctor reports whether a session is set, never what it is. The saved session's path is
  // printed, because it is the fixed path usabl itself chose inside the repository.
  const path = readStorageStateEnv(deps.env);
  if (path === null) {
    const raw = await projectFs(deps).readFile(SESSION_STATE_PATH);
    // A run stops on this, also with a session behind a link, except in CI, where no run uses a saved
    // session. So the row must not say that the next run scans signed out.
    const problem = savedSessionBlock({ env: deps.env }) === null ? ((await deps.sessionFile?.placeProblem?.()) ?? null) : null;
    if (problem !== null) {
      return {
        id: 'session',
        label: SESSION_LABEL,
        state: 'drifted',
        nextStep: `${problem} Until it is removed, "usabl check" stops with no verdict.`,
      };
    }
    if (raw === null) {
      return {
        id: 'session',
        label: SESSION_LABEL,
        state: 'missing',
        nextStep: `No ${STORAGE_STATE_ENV_VAR} and no session saved by usabl session. usabl will scan signed out, so a login-gated screen is measured as whatever a signed-out visitor sees, often a blank or redirected page that still mints a verdict. Run usabl session to sign in once and save a session, or export ${STORAGE_STATE_ENV_VAR} with the path to a Playwright storage state JSON file to scan signed in.`,
      };
    }
    return judgeSessionFile(deps, raw, { path: SESSION_STATE_PATH, saved: true });
  }
  // Asked first, as a run asks it before it uses what it read. A run that refuses the file never gets to
  // whether it is there, parses, or has expired, so the row gives the refusal alone.
  const refused = (await deps.sessionFile?.sourceProblem?.(path)) ?? null;
  if (refused !== null) {
    return { id: 'session', label: SESSION_LABEL, state: 'drifted', nextStep: `${refused} "usabl check" stops with no verdict until then.` };
  }
  // A real read error (EACCES and the like) propagates to guardRead as unknown. This fs port
  // returns null for a missing file, which is the confident "the path names nothing" signal.
  const raw = await deps.fs.readFile(path);
  if (raw === null) {
    return {
      id: 'session',
      label: SESSION_LABEL,
      state: 'drifted',
      nextStep: `${STORAGE_STATE_ENV_VAR} is set but no file exists at the path it names (the path is not printed here). Re-export the session file, or unset ${STORAGE_STATE_ENV_VAR} to scan signed out on purpose.`,
    };
  }
  return judgeSessionFile(deps, raw, { path, saved: false });
}

// The checks a session file must pass, the same for the variable's file and the saved one. Every
// problem found is named, so one doctor run lists every fix rather than one per run.
async function judgeSessionFile(
  deps: DoctorDeps,
  raw: string,
  file: { path: string; saved: boolean },
): Promise<SurfaceReport> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      id: 'session',
      label: SESSION_LABEL,
      state: 'drifted',
      nextStep: file.saved
        ? `${SESSION_STATE_PATH} is not JSON, so it is not a Playwright storage state. Delete it and sign in again with usabl session.`
        : `${STORAGE_STATE_ENV_VAR} names a file that is not JSON, so it is not a Playwright storage state. Re-export the session file, or unset ${STORAGE_STATE_ENV_VAR} to scan signed out on purpose.`,
    };
  }
  const problems: string[] = [];
  // Set but dead is drift, not wiring. It reads the same rule "usabl check" refuses on, so the
  // two surfaces cannot disagree about the same file: doctor must never call a session wired
  // that the next run will stop on, and never call one drifted that the next run will accept.
  if (isStorageStateExpired(parsed, (deps.now ?? Date.now)())) {
    problems.push(
      file.saved
        ? `${SESSION_STATE_PATH} has expired: every cookie in it is past its expiry and it holds nothing else that could sign in. "usabl check" stops on this rather than scanning the sign-in page. Sign in again with usabl session, or delete the file to scan signed out on purpose.`
        : `${STORAGE_STATE_ENV_VAR} names a Playwright storage state whose session has expired. Everything usabl can check in that file is spent: every cookie carries an expiry, every one of those is already past, no origin holds local storage or IndexedDB, and there are no stored credentials. "usabl check" stops on this rather than scanning the sign-in page. Mint a new session and re-export ${STORAGE_STATE_ENV_VAR}, or unset ${STORAGE_STATE_ENV_VAR} to scan signed out on purpose.`,
    );
  }
  const checks = deps.sessionFile;
  // What the wired state may claim about git and permissions: only what was checked and held.
  const confirmed: string[] = [];
  if (checks !== undefined) {
    const ignore = await checks.ignoreState(file.path);
    if (ignore === 'ignored' || ignore === 'outside') {
      confirmed.push('git cannot commit it');
    }
    if (file.saved) {
      const problem = sessionIgnoreProblem(ignore, SESSION_STATE_PATH);
      if (problem !== null) {
        problems.push(`${problem} "usabl check" will not use the session until then.`);
      }
    } else if (ignore === 'tracked' || ignore === 'tracked-other-case' || ignore === 'not-ignored') {
      // The variable's path is never printed, so the fix is phrased without it.
      problems.push(
        `${STORAGE_STATE_ENV_VAR} names a file inside this repository that git ${ignore === 'not-ignored' ? 'does not ignore' : 'already tracks'}, so the session in it could be committed. Move the file outside the repository, or untrack it and add it to .gitignore.`,
      );
    }
    const mode = await checks.mode(file.path);
    const modeProblem = mode === null ? null : sessionModeProblem(mode, file.saved ? SESSION_STATE_PATH : `"$${STORAGE_STATE_ENV_VAR}"`);
    if (modeProblem !== null) {
      problems.push(modeProblem.charAt(0).toUpperCase() + modeProblem.slice(1));
    } else if (mode !== null) {
      confirmed.push('only its owner can read it');
    }
  }
  if (problems.length > 0) {
    return { id: 'session', label: SESSION_LABEL, state: 'drifted', nextStep: problems.join(' ') };
  }
  const claims = confirmed.length === 0 ? '' : ` ${confirmed.join(', and ')}.`;
  const unchecked =
    confirmed.length === 2 ? '' : ' usabl could not confirm both that git cannot commit the file and that only its owner can read it.';
  return {
    id: 'session',
    label: SESSION_LABEL,
    state: 'wired',
    // Readable, parsing, and holding something that could still authenticate is all doctor can
    // confirm. Whether the application accepts the session is a live question no read of the file
    // can answer, so the wired state says so instead of implying more.
    nextStep: `${file.saved ? `Saved by usabl session at ${SESSION_STATE_PATH}. ` : ''}Set, readable, parses, and still holds something that could authenticate: an unexpired or undated cookie, local storage, IndexedDB, or a stored credential.${claims} Whether the application accepts the session is not something reading the file can answer; a scan that meets a sign-in page or a refused data request is reported as a coverage gap.${unchecked}`,
  };
}

async function collectRoutes(deps: DoctorDeps): Promise<SurfaceReport> {
  // Doctor reports the manifest's own presence and parse health only. Deep routes-vs-app
  // drift is "usabl drift routes"' job and carries an unparseable-router hazard doctor must
  // not duplicate, so even a wired manifest points the operator at the deeper check.
  let manifest;
  try {
    manifest = await parseConfiguredManifest(projectFs(deps));
  } catch (error) {
    // Separate a genuine fs read failure from a parse failure. An unreadable manifest cannot
    // be confirmed, so it re-throws to guardRead (unknown); only a real parse failure is the
    // honest "present but does not parse" drift.
    if (isFsReadError(error)) {
      throw error;
    }
    return {
      id: 'routes',
      label: ROUTES_LABEL,
      state: 'drifted',
      nextStep: 'usabl.routes.json is present but does not parse. Fix the JSON so route coverage can be planned.',
    };
  }
  if (manifest === null) {
    return {
      id: 'routes',
      label: ROUTES_LABEL,
      state: 'missing',
      nextStep: await missingRoutesStepForDoctor(routesStepFs(deps), deps.configPath),
    };
  }
  return {
    id: 'routes',
    label: ROUTES_LABEL,
    state: 'wired',
    nextStep: 'Present and parses. For the deeper check, run "usabl drift routes" to compare it against the app router.',
  };
}

async function collectEvidenceFloor(deps: DoctorDeps): Promise<SurfaceReport> {
  const raw = await projectFs(deps).readFile(EVIDENCE_FLOOR_PATH);
  if (raw === null) {
    return {
      id: 'evidence-floor',
      label: EVIDENCE_FLOOR_LABEL,
      state: 'missing',
      // Not "only new barriers gate". A barrier arriving at an identity the floor already holds,
      // while the floor is ahead of the application, is recorded as accepted debt until a prune.
      nextStep: `No evidence floor. Run "usabl baseline" to record current debt so recorded debt stops gating.`,
    };
  }
  try {
    parseEvidenceFloor(JSON.parse(raw));
  } catch {
    return {
      id: 'evidence-floor',
      label: EVIDENCE_FLOOR_LABEL,
      state: 'drifted',
      nextStep: `${EVIDENCE_FLOOR_PATH} is present but does not parse as an evidence floor. Fix it, or re-run "usabl baseline".`,
    };
  }
  return { id: 'evidence-floor', label: EVIDENCE_FLOOR_LABEL, state: 'wired', nextStep: '' };
}

/**
 * The overdue debt policy, reported only when it is on, so a repository without it sees the report
 * it always saw. On with no deadline, nothing is overdue, and the report says so and how to set
 * one. A config doctor cannot read is the config report's to name, so this one is left out then.
 */
async function collectDebtPolicy(deps: DoctorDeps): Promise<SurfaceReport | null> {
  const raw = await readConfigText(deps);
  if (raw === null) return null;
  let policy;
  try {
    policy = parseUsablConfig(raw).debtPolicy;
  } catch {
    return null;
  }
  if (!policyOn(policy)) return null;
  let dueDates = 0;
  let floorText: string | null;
  try {
    floorText = await projectFs(deps).readFile(EVIDENCE_FLOOR_PATH);
  } catch (error) {
    // The due dates are in a floor usabl does not read, so the row cannot say whether anything is
    // overdue. Any other failed read leaves the row out, as before.
    if (!isOutsideProject(error)) throw error;
    return { id: 'debt-policy', label: DEBT_POLICY_LABEL, state: 'unknown', nextStep: outsideProjectStep(error) };
  }
  if (floorText !== null) {
    try {
      dueDates = parseEvidenceFloor(JSON.parse(floorText)).entries.filter((entry) => entry.due !== undefined).length;
    } catch {
      // The evidence floor report names a floor that does not parse.
    }
  }
  const sentence = policySentence(policy, dueDates);
  const hasDeadline = policy.maxAgeDays !== undefined || dueDates > 0;
  return { id: 'debt-policy', label: DEBT_POLICY_LABEL, state: hasDeadline ? 'wired' : 'missing', nextStep: sentence };
}

/**
 * Screens that hold floored debt and declare no reachedWhen signal.
 *
 * On such a screen a floored barrier the run does not see is claimed fixed only if the run sees a
 * matching element, because a fixed barrier and content that never mounted otherwise look the same.
 * The debt stays on the floor and every run says so. A signal that names content only that screen has is what lets usabl tell the
 * two apart, so doctor names the screens. Screen ids come from the floor and the config, and the
 * id grammar allows text shaped like a credential, so each one goes through the scrubber the Result
 * surfaces use, and the line is neutralized at print time like every other next step.
 */
async function collectReadinessSignals(deps: DoctorDeps): Promise<SurfaceReport> {
  const id = 'readiness-signals';
  const label = READINESS_SIGNALS_LABEL;
  const rawConfig = await readConfigText(deps);
  if (rawConfig === null) {
    return {
      id,
      label,
      state: 'missing',
      nextStep: `No usabl config, so doctor cannot tell which screens need a reachedWhen signal. Run "usabl init" to create ${deps.configPath}.`,
    };
  }
  let surfaces;
  try {
    surfaces = parseUsablConfig(rawConfig).surfaces;
  } catch {
    return { id, label, state: 'unknown', nextStep: `${deps.configPath} does not parse, so doctor cannot read which screens declare a reachedWhen signal.` };
  }
  const rawFloor = await projectFs(deps).readFile(EVIDENCE_FLOOR_PATH);
  if (rawFloor === null) {
    return { id, label, state: 'wired', nextStep: '' };
  }
  let entries;
  try {
    entries = parseEvidenceFloor(JSON.parse(rawFloor)).entries;
  } catch {
    return { id, label, state: 'unknown', nextStep: `${EVIDENCE_FLOOR_PATH} does not parse, so doctor cannot tell which screens hold floored debt.` };
  }
  // Docs pages are screens too, but a docs page cannot declare a reachedWhen signal, and a
  // surfaces entry with the same id is refused by the planner, because a docs page and an app
  // screen are never the same screen. So docs pages get their own guidance.
  let docsPageIds: Set<string>;
  try {
    const manifest = await parseDocsManifest(projectFs(deps));
    docsPageIds = new Set(manifest === null ? [] : manifest.pages.map((page) => page.pageId));
  } catch (error) {
    if (isFsReadError(error)) throw error;
    return { id, label, state: 'unknown', nextStep: 'usabl.docs.json does not parse, so doctor cannot tell docs pages from app screens.' };
  }
  const signalled = new Set(surfaces.filter((surface) => surface.reachedWhen !== undefined).map((surface) => surface.id));
  const withDebt = [...new Set(entries.filter((entry) => entry.count > 0).map((entry) => entry.screenId))].sort();
  const appScreens = withDebt.filter((screenId) => !docsPageIds.has(screenId) && !signalled.has(screenId));
  const docsPages = withDebt.filter((screenId) => docsPageIds.has(screenId));
  const listed = (ids: string[]): string => ids.map((screenId) => scrubString(screenId)).join(', ');

  // A floored barrier the run does not see is claimed fixed only with evidence its part of the page
  // rendered: a readiness signal that held, or a matching element seen on the run. A signal is the
  // one an operator can add. The other depends on what the walk and the checks happen to meet.
  const steps: string[] = [];
  if (appScreens.length > 0) {
    const one = appScreens.length === 1;
    steps.push(
      `${one ? 'Screen' : 'Screens'} ${listed(appScreens)} ${one ? 'holds' : 'hold'} floored debt and ` +
        `${one ? 'declares' : 'declare'} no reachedWhen signal. A barrier there that the run does not see is ` +
        'claimed fixed only if the run sees a matching element, because usabl cannot otherwise tell a fixed ' +
        'barrier from content that never mounted. A readiness signal is the other way to confirm it. Add a ' +
        `reachedWhen signal to each in ${deps.configPath}, naming content only that screen has, such as its own ` +
        'table or a data request only it makes. A screen found from routes needs a surfaces entry with the same ' +
        'id to carry one.',
    );
  }
  if (docsPages.length > 0) {
    const one = docsPages.length === 1;
    steps.push(
      `Docs ${one ? 'page' : 'pages'} ${listed(docsPages)} ${one ? 'holds' : 'hold'} floored debt. A docs page ` +
        'cannot declare a reachedWhen signal, so a barrier there that the run does not see is claimed fixed only ' +
        'if the run sees a matching element. If you know such a barrier is fixed, check the page, then remove it ' +
        'with usabl floor prune --unconfirmed and review the diff.',
    );
  }
  if (steps.length === 0) {
    return { id, label, state: 'wired', nextStep: '' };
  }
  // Only app screens can be fixed by adding a signal, so docs pages alone leave the row wired with
  // the note, which doctor prints under a wired row as it does for the route manifest.
  return { id, label, state: appScreens.length > 0 ? 'missing' : 'wired', nextStep: steps.join(' ') };
}

async function collectWaivers(deps: DoctorDeps): Promise<SurfaceReport> {
  const raw = await projectFs(deps).readFile(WAIVERS_PATH);
  if (raw === null) {
    return {
      id: 'waivers',
      label: WAIVERS_LABEL,
      state: 'missing',
      nextStep: `No waiver ledger. Add ${WAIVERS_PATH} only if you need to time-box an accepted barrier.`,
    };
  }
  try {
    parseWaiverLedger(JSON.parse(raw));
  } catch {
    return {
      id: 'waivers',
      label: WAIVERS_LABEL,
      state: 'drifted',
      nextStep: `${WAIVERS_PATH} is present but does not parse as a waiver ledger. Fix it before the gate runs.`,
    };
  }
  return { id: 'waivers', label: WAIVERS_LABEL, state: 'wired', nextStep: '' };
}

async function collectOverlay(deps: DoctorDeps): Promise<SurfaceReport> {
  // already-wired is the only wired mapping. A config present but not wired is drifted, an app
  // that shows both bundlers is unknown because install will not guess which one serves it, and
  // no bundler at all is missing. This drives off the same string-aware recognizers install uses,
  // so a commented-out or quoted mention never reads as wired.
  const plan = await planOverlay(projectFs(deps));
  if (plan.action === 'already-wired') {
    return { id: 'overlay', label: OVERLAY_LABEL, state: 'wired', nextStep: '' };
  }
  if (plan.action === 'refuse') {
    const bundler = plan.bundler === 'webpack' ? 'webpack' : 'Vite';
    return {
      id: 'overlay',
      label: OVERLAY_LABEL,
      state: 'drifted',
      nextStep: `${plan.path} is the ${bundler} config but does not wire the overlay. Run "usabl install --overlay" for the exact two lines, or add them by hand.`,
    };
  }
  if (plan.action === 'undetected' && plan.reason === 'both') {
    return {
      id: 'overlay',
      label: OVERLAY_LABEL,
      state: 'unknown',
      nextStep: `This app shows both Vite and webpack (${plan.seen.join(', ')}), so usabl cannot tell which one serves it in development. Add the overlay by hand to the dev config of the one you use.`,
    };
  }
  if (plan.action === 'write') {
    return {
      id: 'overlay',
      label: OVERLAY_LABEL,
      state: 'missing',
      nextStep: 'The app runs Vite and has no Vite config. Run "usabl install --overlay" to write a draft.',
    };
  }
  return {
    id: 'overlay',
    label: OVERLAY_LABEL,
    state: 'missing',
    nextStep: 'No Vite or webpack setup found, so no overlay is wired. The overlay supports Vite and webpack-dev-server.',
  };
}

// What a Stop hook usabl cannot plan its deadline to costs, and the fix, for each reason. A hook the
// assistant ends at its limit lets the stop go on, so none of these is ever wired.
const ENDED_STOP_GOES_ON = 'When the assistant ends the hook, the stop goes on with nothing checked.';
const CLAUDE_TIMEOUT_STEPS: Record<TimeoutProblem, string> = {
  missing:
    'The usabl Stop hook in .claude/settings.json sets no timeout, so usabl cannot know when Claude Code ends it. ' +
    `${ENDED_STOP_GOES_ON} Run "usabl install --claude" to set a timeout of ${CLAUDE_STOP_TIMEOUT_SECONDS} seconds ` +
    `and ${STOP_HOOK_TIMEOUT_ENV} in the command to match.`,
  'below-minimum':
    `The usabl Stop hook in .claude/settings.json has a time limit below ${MIN_HOST_TIMEOUT_SECONDS} seconds, which leaves ` +
    'usabl too little time to check a change and answer before Claude Code ends the hook. ' +
    `Run "usabl install --claude" to set it to ${CLAUDE_STOP_TIMEOUT_SECONDS} seconds, or set the timeout and ` +
    `${STOP_HOOK_TIMEOUT_ENV} in the command to the same number of at least ${MIN_HOST_TIMEOUT_SECONDS}.`,
  unmatchable:
    'The usabl Stop hook in .claude/settings.json has a timeout usabl cannot match: it is not a whole number of seconds ' +
    `from ${MIN_HOST_TIMEOUT_SECONDS} to 999999, the limits ${STOP_HOOK_TIMEOUT_ENV} can carry, so usabl plans its own deadline ` +
    'to a different limit than the one Claude Code uses. usabl install --claude leaves such a timeout as it is. ' +
    'Set "timeout" to whole seconds, then run "usabl install --claude" to make the command match it.',
  mismatch:
    `The timeout of the usabl Stop hook in .claude/settings.json does not match ${STOP_HOOK_TIMEOUT_ENV} in its command, ` +
    'or the command sets none, so usabl plans its own deadline to a different limit than the one Claude Code uses. ' +
    `A command that sets none makes usabl plan to ${CLAUDE_DEFAULT_HOOK_TIMEOUT_SECONDS} seconds, Claude Code's default, not to the timeout. ` +
    'A larger number than the timeout lets Claude Code end the hook first, and then the stop goes on with nothing checked. ' +
    'Run "usabl install --claude" to make the command match the timeout.',
};

const CURSOR_TIMEOUT_STEPS: Record<CursorTimeoutProblem, string> = {
  missing:
    `The usabl stop hook in ${CURSOR_HOOKS_JSON_PATH} sets no timeout, so usabl cannot know when Cursor ends it. ` +
    `${ENDED_STOP_GOES_ON} Run "usabl install --cursor" to set it to ${CURSOR_STOP_TIMEOUT_SECONDS} seconds.`,
  'below-limit':
    `The usabl stop hook in ${CURSOR_HOOKS_JSON_PATH} has a timeout below ${CURSOR_STOP_TIMEOUT_SECONDS} seconds, the ` +
    `smallest limit usabl writes, which leaves usabl too little time to check a change. ${ENDED_STOP_GOES_ON} ` +
    `Run "usabl install --cursor" to set it to ${CURSOR_STOP_TIMEOUT_SECONDS} seconds.`,
  'script-no-limit':
    `The usabl stop script ${CURSOR_STOP_SCRIPT_PATH} passes no time limit to usabl, so usabl plans to ` +
    `${CURSOR_STOP_TIMEOUT_SECONDS} seconds whatever ${CURSOR_HOOKS_JSON_PATH} says, and a ${STOP_HOOK_TIMEOUT_ENV} value in the ` +
    `environment Cursor runs in can put usabl's deadline past Cursor's limit. ${ENDED_STOP_GOES_ON} ` +
    `Run "usabl install --cursor" to write the script with the timeout from ${CURSOR_HOOKS_JSON_PATH}.`,
  'script-mismatch':
    `The time limit ${CURSOR_STOP_SCRIPT_PATH} passes to usabl does not match the usabl stop hook's timeout in ` +
    `${CURSOR_HOOKS_JSON_PATH}, so usabl plans its deadline to a different limit than the one Cursor enforces. ` +
    `Run "usabl install --cursor" to make the script match the timeout.`,
};

// Codex ties a developer's trust in a hook to its exact command, name, and timeout, so every fix below
// switches the hook off for each developer until they trust it again. A step that left this out
// would end with a hook the person believes runs and Codex skips without a word.
const CODEX_TRUST_AGAIN = 'Codex treats a changed hook as a new one, so after the fix each developer trusts it again with /hooks in Codex.';

const CODEX_TIMEOUT_STEPS: Record<CodexTimeoutProblem, string> = {
  missing:
    `The usabl Stop hook in ${CODEX_HOOKS_PATH} sets no timeout, so Codex ends it at its own default, which may not match ` +
    `${STOP_HOOK_TIMEOUT_ENV} in its command. ${ENDED_STOP_GOES_ON} Run "usabl install --codex" to set a timeout that ` +
    `matches the command. ${CODEX_TRUST_AGAIN}`,
  'below-minimum':
    `The usabl Stop hook in ${CODEX_HOOKS_PATH} has a time limit below ${MIN_HOST_TIMEOUT_SECONDS} seconds, which leaves ` +
    'usabl too little time to check a change and answer before Codex ends the hook. ' +
    `Run "usabl install --codex" to set it to ${CODEX_STOP_TIMEOUT_SECONDS} seconds. ${CODEX_TRUST_AGAIN}`,
  unmatchable:
    `The usabl Stop hook in ${CODEX_HOOKS_PATH} has a timeout usabl cannot match: it is not a whole number of seconds ` +
    `from ${MIN_HOST_TIMEOUT_SECONDS} to 999999, the limits ${STOP_HOOK_TIMEOUT_ENV} can carry, so usabl plans its own deadline ` +
    'to a different limit than the one Codex uses. usabl install --codex leaves such a timeout as it is. ' +
    `Set "timeout" to whole seconds, then run "usabl install --codex" to make the command match it. ${CODEX_TRUST_AGAIN}`,
  mismatch:
    `The timeout of the usabl Stop hook in ${CODEX_HOOKS_PATH} does not match ${STOP_HOOK_TIMEOUT_ENV} in its command, ` +
    'so usabl plans its own deadline to a different limit than the one Codex uses. ' +
    'A larger number than the timeout lets Codex end the hook first, and then the stop goes on with nothing checked. ' +
    `Run "usabl install --codex" to make the command match the timeout. ${CODEX_TRUST_AGAIN}`,
};

// The sentence a missing or drifted Codex row adds in a linked Git worktree. Codex reads the hooks
// file of the main checkout there, so the file in this folder is not what Codex runs.
const CODEX_LINKED_WORKTREE_SENTENCE =
  'This folder is a linked Git worktree. Codex reads the hooks file of the main checkout, so run usabl doctor there to see what Codex runs.';

async function collectCodexStopHook(deps: DoctorDeps): Promise<SurfaceReport> {
  const plan = await planCodex(projectFs(deps), deps.linkedWorktree === undefined ? {} : { linkedWorktree: deps.linkedWorktree });
  const row = codexStopHookRow(plan);
  if (row.state !== 'missing' && row.state !== 'drifted') {
    return row;
  }
  // A plan that writes or updates the file already asked the probe. A refusal did not, so ask it
  // here. Only a plain true counts. The state stays as it is.
  const linked = plan.action === 'refuse' ? (await deps.linkedWorktree?.()) === true : plan.linkedWorktree;
  return linked ? { ...row, nextStep: `${row.nextStep} ${CODEX_LINKED_WORKTREE_SENTENCE}` } : row;
}

function codexStopHookRow(plan: CodexPlan): SurfaceReport {
  // planCodex answers as planClaude does, and doctor maps it the same way: already-wired is wired,
  // a file with no usabl hook or no file is missing, a usabl hook whose limit usabl cannot plan to
  // is drifted, and anything planCodex refuses is unknown, never wired. A right file is unknown
  // too when config.toml turns hooks off or the folder is a linked Git worktree.
  const id = 'codex-stop-hook';
  const label = CODEX_STOP_HOOK_LABEL;
  if (plan.action === 'already-wired') {
    if (plan.hooksTurnedOff) {
      // The file is right, but a line in config.toml may turn Codex hooks off. A line test cannot
      // tell which table holds it, so the row is unknown, never wired.
      return {
        id,
        label,
        state: 'unknown',
        nextStep:
          `usabl cannot confirm that Codex runs this hook: ${CODEX_CONFIG_TOML_PATH} sets hooks or codex_hooks to false. ` +
          'Under [features], that setting turns Codex hooks off. Remove the line, or set it to true.',
      };
    }
    if (plan.linkedWorktree) {
      // In a linked Git worktree Codex reads the hooks file of the main checkout. The file here
      // may not be what Codex runs, so the row is unknown, never wired.
      return {
        id,
        label,
        state: 'unknown',
        nextStep:
          'usabl cannot confirm that Codex runs this hook here: this folder is a linked Git worktree. ' +
          "Codex does not read a linked worktree's own hooks file. It reads the one in the main checkout. " +
          'Run usabl doctor in the main checkout, and run /hooks in Codex to check that the hook is trusted.',
      };
    }
    // The file is right, but usabl cannot read Codex's trust state, and Codex skips a hook nobody
    // trusted and shows nothing. usabl reads no file outside this folder either, so a setting
    // there that turns hooks off is not seen. So this one wired row keeps a next step. When usabl
    // fails, the hook's notice says to run npm install, then usabl doctor, so the step also says
    // what to check when the notice comes back after npm install. Doctor may be a usabl that npx
    // downloaded, not the one the hook runs, so the step asks whether this project lists a usabl
    // new enough to know stop-hook --codex.
    // The name is not checked: install leaves a right hook as it is, named or not.
    return {
      id,
      label,
      state: 'wired',
      nextStep:
        'usabl cannot see whether Codex trusts this hook, or whether a setting outside this folder turns Codex hooks off. ' +
        'Codex skips a hook it does not trust and shows nothing when it stops. ' +
        'It loads project hooks only in a project you trust. To check, run /hooks in Codex. ' +
        `If Codex still shows "usabl failed" after npm install, check that this project lists usabl ${CODEX_STOP_MIN_USABL_VERSION} or later ` +
        'and that npm ls usabl shows it installed. The hook runs a usabl that is already installed and never downloads one. ' +
        'Check that npm is found in the shell Codex runs hooks in. ' +
        'Then run usabl check --self-check in a terminal and read what it prints.',
    };
  }
  if (plan.action === 'update') {
    if (plan.reason === 'add-missing') {
      return {
        id,
        label,
        state: 'missing',
        nextStep: `${CODEX_HOOKS_PATH} exists but has no usabl Stop hook. Run "usabl install --codex" to add it, then trust it with /hooks in Codex.`,
      };
    }
    return { id, label, state: 'drifted', nextStep: CODEX_TIMEOUT_STEPS[plan.timeoutProblem ?? 'missing'] };
  }
  if (plan.action === 'write') {
    return {
      id,
      label,
      state: 'missing',
      nextStep: `No ${CODEX_HOOKS_PATH}. Run "usabl install --codex" to wire the usabl Stop hook, then trust it with /hooks in Codex.`,
    };
  }
  if (plan.cause === 'unmatchable') {
    return { id, label, state: 'drifted', nextStep: CODEX_TIMEOUT_STEPS.unmatchable };
  }
  if (plan.cause === 'empty-stop-entry') {
    // The file has no usabl hook, so the row is missing. The step names the entry that stops the
    // install, since the generic step below would speak of a Stop hook that is not there.
    return {
      id,
      label,
      state: 'missing',
      nextStep:
        `${CODEX_HOOKS_PATH} has no usabl Stop hook, and its Stop list has an entry with no hooks. ` +
        'usabl adds its hook only to an empty Stop list. Remove the entry, then run "usabl install --codex", ' +
        'and trust the hook with /hooks in Codex.',
    };
  }
  if (plan.cause === 'inline-hooks') {
    return {
      id,
      label,
      state: 'unknown',
      nextStep:
        `usabl cannot confirm the Codex Stop hook: ${CODEX_CONFIG_TOML_PATH} declares hooks, and usabl does not read TOML. ` +
        'Check its Stop hooks by hand. "usabl install --codex" prints the usabl Stop hook as TOML to add there.',
    };
  }
  return {
    id,
    label,
    state: 'unknown',
    nextStep:
      `usabl cannot confirm the Codex Stop hook: ${CODEX_HOOKS_PATH} has a Stop hook usabl does not recognize or cannot parse. ` +
      'Reconcile it by hand; see "usabl install --codex".',
  };
}

async function collectStopHook(deps: DoctorDeps): Promise<SurfaceReport> {
  // planClaude answers "write, update, no-op, or refuse?"; doctor needs the finer question of
  // WHY an update is needed, which the plan's reason discriminator now carries.
  //   already-wired -> wired (the stable command is in place).
  //   update + add-missing -> missing: the file exists but has no usabl Stop hook at all, so
  //     the surface is absent, not merely drifted.
  //   update + normalize -> drifted: a usabl Stop hook is present but is not the stable
  //     command (a bare or retired form), so it needs normalizing. No claim about which form.
  //   update + remove-download -> drifted, reported as a security drift: the hook is the old
  //     npx form, which downloads a package when usabl is not installed.
  //   write -> missing: the file itself is absent.
  //   refuse -> unknown: an unparseable, foreign, or ambiguous Stop hook usabl cannot
  //     recognize. Doctor cannot positively confirm, so unknown, never wired.
  const plan = await planClaude(projectFs(deps));
  if (plan.action === 'already-wired') {
    return { id: 'stop-hook', label: STOP_HOOK_LABEL, state: 'wired', nextStep: '' };
  }
  if (plan.action === 'update') {
    if (plan.reason === 'report') {
      return { id: 'stop-hook', label: STOP_HOOK_LABEL, state: 'wired', nextStep: reportUpgradeStep('usabl install --claude') };
    }
    if (plan.reason === 'add-missing') {
      return {
        id: 'stop-hook',
        label: STOP_HOOK_LABEL,
        state: 'missing',
        nextStep: '.claude/settings.json exists but has no usabl Stop hook. Run "usabl install --claude" to add it.',
      };
    }
    if (plan.reason === 'remove-download') {
      return {
        id: 'stop-hook',
        label: STOP_HOOK_LABEL,
        state: 'drifted',
        nextStep: legacyDownloadDrift('the usabl Stop hook in .claude/settings.json', 'usabl install --claude'),
      };
    }
    if (plan.reason === 'timeout') {
      return {
        id: 'stop-hook',
        label: STOP_HOOK_LABEL,
        state: 'drifted',
        nextStep: CLAUDE_TIMEOUT_STEPS[plan.timeoutProblem ?? 'missing'],
      };
    }
    return {
      id: 'stop-hook',
      label: STOP_HOOK_LABEL,
      state: 'drifted',
      nextStep:
        'A usabl Stop hook is present but is not the canonical "npm exec --no -- usabl stop-hook" command. Run "usabl install --claude" to normalize it.',
    };
  }
  if (plan.action === 'write') {
    return {
      id: 'stop-hook',
      label: STOP_HOOK_LABEL,
      state: 'missing',
      nextStep: 'No .claude/settings.json. Run "usabl install --claude" to wire the usabl Stop hook.',
    };
  }
  if (plan.timeoutProblem === 'unmatchable') {
    return { id: 'stop-hook', label: STOP_HOOK_LABEL, state: 'drifted', nextStep: CLAUDE_TIMEOUT_STEPS.unmatchable };
  }
  return {
    id: 'stop-hook',
    label: STOP_HOOK_LABEL,
    state: 'unknown',
    nextStep:
      'usabl cannot confirm the Stop hook: the file has a Stop hook usabl does not recognize or cannot parse. Reconcile it by hand; see "usabl install --claude".',
  };
}

async function collectSkill(
  deps: DoctorDeps,
  host: SkillHost,
  skill: SkillDescriptor,
): Promise<SurfaceReport> {
  // The 0.3.1 skills still run the local command. Only their report wording changed.
  // Reserve the security warning for older skills that use npx.
  const id = skillId(host, skill);
  const label = skillLabel(host, skill);
  const install = skill.installCommand;
  const plan = await planSkill(projectFs(deps), skill);
  if (plan.action === 'already-wired') {
    return { id, label, state: 'wired', nextStep: '' };
  }
  if (plan.action === 'report') {
    return { id, label, state: 'wired', nextStep: reportUpgradeStep(install) };
  }
  if (plan.action === 'rewrite') {
    return {
      id,
      label,
      state: 'drifted',
      nextStep: legacyDownloadDrift(`the ${skill.humanName} skill in ${plan.path}`, install),
    };
  }
  if (plan.action === 'refuse') {
    return {
      id,
      label,
      state: 'drifted',
      nextStep: `${plan.path} is present but is not the canonical ${skill.humanName} skill. Reconcile it by hand, or delete it and run "${install}".`,
    };
  }
  return {
    id,
    label,
    state: 'missing',
    nextStep: `No ${skill.humanName} skill. Run "${install}" to write it.`,
  };
}

async function collectCursor(deps: DoctorDeps): Promise<SurfaceReport> {
  const uiFileGlobs = await readCursorUiFileGlobs(configAndProjectFs(deps), deps.configPath);
  const plan = await planCursor(projectFs(deps), uiFileGlobs);
  if (plan.action === 'already-wired') {
    return { id: 'cursor', label: CURSOR_LABEL, state: 'wired', nextStep: '' };
  }
  if (plan.action === 'write' && plan.rewrites.length > 0) {
    return {
      id: 'cursor',
      label: CURSOR_LABEL,
      state: 'drifted',
      nextStep: legacyDownloadDrift(`the usabl Cursor wiring in ${plan.rewrites.join(', ')}`, 'usabl install --cursor'),
    };
  }
  if (plan.action === 'write' && plan.timeoutProblem !== undefined) {
    return { id: 'cursor', label: CURSOR_LABEL, state: 'drifted', nextStep: CURSOR_TIMEOUT_STEPS[plan.timeoutProblem] };
  }
  if (plan.action === 'write' && plan.reportUpdates.length === plan.files.length) {
    return { id: 'cursor', label: CURSOR_LABEL, state: 'wired', nextStep: reportUpgradeStep('usabl install --cursor') };
  }
  if (plan.action === 'refuse') {
    return {
      id: 'cursor',
      label: CURSOR_LABEL,
      state: 'drifted',
      nextStep: `${plan.path} is present but is not the canonical usabl Cursor wiring. Reconcile it by hand, or delete it and run "usabl install --cursor".`,
    };
  }
  return {
    id: 'cursor',
    label: CURSOR_LABEL,
    state: 'missing',
    nextStep: 'No Cursor wiring. Run "usabl install --cursor" to write the stop hook, /usabl-check command, and UI rule.',
  };
}

// The next step for a workflow file that is the unedited draft an earlier 0.3.0 build wrote, or
// null when it is not. Install rewrites such a file and keeps a pin it holds, so the step says to run
// it. It promises to keep the pin only when the file has one.
function earlierDraftStep(raw: string | null, workflow: BranchedWorkflow, what: string, command: string): string | null {
  const pin = earlierDraftPin(raw, workflow);
  if (pin === null) return null;
  const rewrite =
    pin === 'pinned'
      ? 'it rewrites the file and keeps its engine pin.'
      : 'it rewrites the file. The file has no engine pin yet, so install pins the engine to the commit this usabl was built from, or prints the line to edit.';
  return `The ${what} is the unedited draft an earlier 0.3.0 build wrote, which this version does not recognise. Run "${command}": ${rewrite}`;
}

// The next step for a workflow that is usabl's draft without the submodule setting in a repository
// that has a .gitmodules file, or null otherwise. Such a file is never reported as wired: CI then
// cannot read what a change to a submodule brings. Install rewrites it and keeps a pin it holds.
async function missingSubmodulesStep(
  deps: DoctorDeps,
  raw: string | null,
  state: GateWorkflowState,
  what: { path: string; effect: string; command: string },
): Promise<string | null> {
  if ((state !== 'wired' && state !== 'unpinned') || raw === null || setsUpSubmodules(raw)) return null;
  if (!(await hasSubmodules(projectFs(deps)))) return null;
  const rewrite =
    state === 'wired'
      ? 'it rewrites the file to the draft with the setting and keeps its engine pin.'
      : `it rewrites the file to the draft with the setting. The engine ref is still the placeholder ${ENGINE_REF_PLACEHOLDER}: if install cannot fill it, replace it with a full 40-character commit SHA you trust.`;
  return `This repository has a ${GITMODULES_PATH} file, but ${what.path} is the usabl draft without submodules: recursive, so ${what.effect}. Run "${what.command}": ${rewrite}`;
}

const GATE_WITHOUT_SUBMODULES =
  'the gate cannot read what a pull request changes in a submodule, and reads such a change as not covered when a glob can reach its folder';

async function collectCi(deps: DoctorDeps, label: string): Promise<SurfaceReport> {
  // doctor asks a finer question than planCi: is the gate workflow present, structurally
  // correct, AND pinned to a trusted engine commit? classifyGateWorkflow answers that from the
  // same draft constant install uses.
  //   missing -> missing: a confident absence.
  //   wired -> wired: requires both engine-ref lines to carry the same real 40-character
  //     commit SHA. The draft's sentinel does not qualify.
  //   unpinned -> drifted: the workflow is otherwise correct but still ships the sentinel, so
  //     it is not yet enforceable. Present but not wired is drift, with a pin next step.
  //   drifted -> drifted: any structural difference from the draft.
  const raw = await projectFs(deps).readFile(USABL_GATE_WORKFLOW_PATH);
  const state = classifyGateWorkflow(raw);
  const submodules = await missingSubmodulesStep(deps, raw, state, {
    path: USABL_GATE_WORKFLOW_PATH,
    effect: GATE_WITHOUT_SUBMODULES,
    command: 'usabl install --ci',
  });
  if (submodules !== null) return { id: 'ci', label, state: 'drifted', nextStep: submodules };
  if (state === 'wired') {
    return { id: 'ci', label, state: 'wired', nextStep: '' };
  }
  if (state === 'missing') {
    return {
      id: 'ci',
      label,
      state: 'missing',
      nextStep: 'No usabl gate workflow. Run "usabl install --ci" to write the draft.',
    };
  }
  if (state === 'unpinned') {
    return {
      id: 'ci',
      label,
      state: 'drifted',
      // Do not tell the operator to run "usabl install --ci" here. That command fills the pin
      // only when this usabl has a clean build commit; without one it changes nothing and
      // reprints this same edit. The edit is self-contained and always works: replace the
      // placeholder in place.
      nextStep: `The gate workflow is present but the engine ref is still the placeholder. Edit ${USABL_GATE_WORKFLOW_PATH} and replace PIN_TO_A_TRUSTED_USABL_COMMIT (it appears once, in the usabl-engine job) with a full 40-character commit SHA you trust.`,
    };
  }
  return {
    id: 'ci',
    label,
    state: 'drifted',
    nextStep:
      earlierDraftStep(raw, GATE_BRANCHED, 'gate workflow', 'usabl install --ci') ??
      'A gate workflow is present but differs from the usabl draft. Run "usabl install --ci" to see where, and reconcile by hand.',
  };
}

async function collectHistoryCi(deps: DoctorDeps, label: string): Promise<SurfaceReport> {
  // The same recognizer rules as the gate, from the draft install writes, for whichever branch the
  // file names. The history workflow is optional, so missing is information, not a fault.
  const raw = await projectFs(deps).readFile(USABL_HISTORY_WORKFLOW_PATH);
  const state = classifyHistoryWorkflow(raw);
  const submodules = await missingSubmodulesStep(deps, raw, state, {
    path: USABL_HISTORY_WORKFLOW_PATH,
    effect: 'the history scan neither reads nor serves the files of your submodules',
    command: 'usabl install --ci',
  });
  if (submodules !== null) return { id: 'history-ci', label, state: 'drifted', nextStep: submodules };
  if (state === 'wired') {
    return { id: 'history-ci', label, state: 'wired', nextStep: '' };
  }
  if (state === 'missing') {
    return {
      id: 'history-ci',
      label,
      state: 'missing',
      nextStep: 'No usabl history workflow. It is optional: it scans the default branch so a fixed accessibility barrier closes its slot in the accepted debt. Run "usabl install --ci" to write it.',
    };
  }
  if (state === 'unpinned') {
    return {
      id: 'history-ci',
      label,
      state: 'drifted',
      // As for the gate: the edit always works, and a re-run of install --ci without a clean build
      // commit would change nothing.
      nextStep: `The history workflow is present but the engine ref is still the placeholder. Edit ${USABL_HISTORY_WORKFLOW_PATH} and replace PIN_TO_A_TRUSTED_USABL_COMMIT (it appears once, in the usabl-engine job) with the same full 40-character commit SHA you pin in the gate.`,
    };
  }
  return {
    id: 'history-ci',
    label,
    state: 'drifted',
    nextStep:
      earlierDraftStep(raw, HISTORY_BRANCHED, 'history workflow', 'usabl install --ci') ??
      'A history workflow is present but differs from the usabl draft. Run "usabl install --ci" to see where, and reconcile by hand.',
  };
}

async function collectDocsCi(deps: DoctorDeps, label: string): Promise<SurfaceReport> {
  // The same recognizer rules as the app gate, from the draft install writes, for whichever branch
  // the file names. The docs gate is optional, as the history workflow is, so missing is
  // information, not a fault.
  const raw = await projectFs(deps).readFile(USABL_DOCS_GATE_WORKFLOW_PATH);
  const state = classifyDocsGateWorkflow(raw);
  const submodules = await missingSubmodulesStep(deps, raw, state, {
    path: USABL_DOCS_GATE_WORKFLOW_PATH,
    effect: GATE_WITHOUT_SUBMODULES,
    command: 'usabl install --docs-ci',
  });
  if (submodules !== null) return { id: 'docs-ci', label, state: 'drifted', nextStep: submodules };
  if (state === 'wired') {
    return { id: 'docs-ci', label, state: 'wired', nextStep: '' };
  }
  if (state === 'missing') {
    return {
      id: 'docs-ci',
      label,
      state: 'missing',
      nextStep: 'No usabl docs gate workflow. It is optional: it gates pull requests to rendered documentation. Run "usabl install --docs-ci" to write it.',
    };
  }
  if (state === 'unpinned') {
    return {
      id: 'docs-ci',
      label,
      state: 'drifted',
      // As for the gate: the edit always works, and a re-run of install --docs-ci without a clean
      // build commit would change nothing.
      nextStep: `The docs gate workflow is present but the engine ref is still the placeholder. Edit ${USABL_DOCS_GATE_WORKFLOW_PATH} and replace PIN_TO_A_TRUSTED_USABL_COMMIT (it appears once, in the usabl-engine job) with a full 40-character commit SHA you trust.`,
    };
  }
  return {
    id: 'docs-ci',
    label,
    state: 'drifted',
    nextStep:
      earlierDraftStep(raw, DOCS_GATE_BRANCHED, 'docs gate workflow', 'usabl install --docs-ci') ??
      'A docs gate workflow is present but differs from the usabl draft. Run "usabl install --docs-ci" to see where, and reconcile by hand.',
  };
}

// The branch each workflow label names and the branch the branch rule check reads, from the files
// on disk. A file that cannot be read names no branch, and the check then assumes main and says so.
interface BranchLabels {
  ci: string;
  docsCi: string;
  historyCi: string;
  target: BranchTarget;
}

async function readBranchLabels(deps: DoctorDeps): Promise<BranchLabels> {
  const read = async (path: string): Promise<string | null> => {
    try {
      return await projectFs(deps).readFile(path);
    } catch (error) {
      if (!isFsReadError(error)) throw error;
      return null;
    }
  };
  const named = (label: string, runsOn: string, branch: string | null): string => (branch === null ? label : `${label} for ${runsOn} ${branch}`);
  return {
    ci: named(CI_LABEL, 'pull requests into', workflowTriggerBranch(await read(USABL_GATE_WORKFLOW_PATH), 'pull_request')),
    docsCi: named(DOCS_CI_LABEL, 'pull requests into', workflowTriggerBranch(await read(USABL_DOCS_GATE_WORKFLOW_PATH), 'pull_request')),
    historyCi: named(HISTORY_CI_LABEL, 'pushes to', workflowTriggerBranch(await read(USABL_HISTORY_WORKFLOW_PATH), 'push')),
    // The app gate's branch, or the docs gate's when there is no app gate. gateBranchTarget reads the
    // files itself, with the workflow reader, so a folder or a file it cannot read says so instead
    // of reading as missing, the same as in install --branch-rule.
    target: await gateBranchTarget(deps.readWorkflow),
  };
}

async function collectPlaywrightChromium(deps: DoctorDeps): Promise<SurfaceReport> {
  const state = await deps.probePlaywrightChromium();
  if (state === 'wired') {
    // Installed is not enough: a scanner version usabl cannot read makes every run not covered
    // with no receipt. The fix is the one the run's gap names.
    const unreadable = deps.readScannerVersions === undefined ? [] : unreadableScanners(await deps.readScannerVersions());
    if (unreadable.length > 0) {
      return {
        id: 'playwright-chromium',
        label: PLAYWRIGHT_CHROMIUM_LABEL,
        state: 'drifted',
        nextStep:
          `usabl could not read the version of ${scannerNamesText(unreadable)}, ` +
          `so "usabl check" reports every run as not covered and mints no run record. ${scannerVersionFix(unreadable)}`,
      };
    }
    return { id: 'playwright-chromium', label: PLAYWRIGHT_CHROMIUM_LABEL, state: 'wired', nextStep: '' };
  }
  if (state === 'missing') {
    return {
      id: 'playwright-chromium',
      label: PLAYWRIGHT_CHROMIUM_LABEL,
      state: 'missing',
      nextStep:
        'Chromium is missing for the Playwright version used by usabl. Run "npx usabl install --browser" from your app root. On Linux, install any missing system libraries listed by that command. Until Chromium is installed, "usabl check" returns not_covered for every screen.',
    };
  }
  return {
    id: 'playwright-chromium',
    label: PLAYWRIGHT_CHROMIUM_LABEL,
    state: 'unknown',
    nextStep:
      'usabl could not confirm whether Playwright Chromium is installed. Run "npx usabl install --browser" and try again.',
  };
}

async function collectChromiumSandbox(deps: DoctorDeps): Promise<SurfaceReport> {
  const state = await deps.probeChromiumSandbox();
  if (state === 'available') {
    return { id: 'chromium-sandbox', label: CHROMIUM_SANDBOX_LABEL, state: 'wired', nextStep: '' };
  }
  if (state === 'unavailable') {
    return {
      id: 'chromium-sandbox',
      label: CHROMIUM_SANDBOX_LABEL,
      state: 'missing',
      nextStep:
        'Chromium could not start its sandbox on this system. Until it can, usabl scans without it and ' +
        'says so in the run output and the Result, or refuses to scan (exit 4) when usabl.config.json sets ' +
        `browserSandbox to "require". ${SANDBOX_FIX}`,
    };
  }
  return {
    id: 'chromium-sandbox',
    label: CHROMIUM_SANDBOX_LABEL,
    state: 'unknown',
    nextStep:
      'usabl could not start Chromium to check its sandbox. Fix the playwright chromium install first, then run "usabl doctor" again.',
  };
}

// The label names the version found, so the report shows it even when there is nothing to do.
function gitLabel(version: string | null): string {
  return `git (${version === null ? 'version not read' : version}; usabl needs ${MIN_GIT_VERSION} or later)`;
}

function collectGitVersion(probe: GitVersionProbe): SurfaceReport {
  const install = `Install git ${MIN_GIT_VERSION} or later, then run "usabl doctor" again.`;
  if (probe.kind === 'missing') {
    return {
      id: 'git',
      label: gitLabel(null),
      state: 'missing',
      nextStep: `git was not found. usabl reads the changed files and the trusted branch with git. ${install}`,
    };
  }
  const version = probe.kind === 'output' ? parseGitVersion(probe.text) : null;
  if (version === null) {
    return {
      id: 'git',
      label: gitLabel(null),
      state: 'unknown',
      nextStep: `usabl could not read the git version. Run "git --version" to see it. usabl needs git ${MIN_GIT_VERSION} or later.`,
    };
  }
  if (isOlderThanMinimum(version)) {
    return {
      id: 'git',
      label: gitLabel(version.text),
      state: 'drifted',
      nextStep:
        `git ${version.text} is older than ${MIN_GIT_VERSION}, the oldest version usabl needs. usabl runs ` +
        `"git rev-parse --end-of-options" so a branch name that starts with a dash is never read as an option, and ` +
        `git learned that in ${MIN_GIT_VERSION}. With this git those reads fail, so a check cannot find the refs it ` +
        `compares with. ${install}`,
    };
  }
  return { id: 'git', label: gitLabel(version.text), state: 'wired', nextStep: '' };
}

async function collectBranchRule(deps: DoctorDeps, target: BranchTarget): Promise<SurfaceReport> {
  // verified is the only wired mapping. not-applied is a confident absence (missing).
  // cannot-verify (gh missing, ambiguous 404, unreadable response) is unknown, because
  // doctor cannot positively confirm the setting and must not guess it is present or absent.
  // A gate behind a link that leads out is not read, so usabl does not know which branch to check.
  // It asks GitHub nothing, and the step is the one the ci rows give.
  if (target.source === 'assumed' && target.refused !== undefined) {
    return { id: 'branch-rule', label: branchRuleLabel(target), state: 'unknown', nextStep: outsideProjectStep(target.refused) };
  }
  // The branch the gate workflow on disk runs on, or main, assumed, when no gate names one.
  // What the check says about the branch it read (main assumed, or another default branch on
  // GitHub) goes into the next step, so doctor never hides it behind a wired line.
  const result = await verifyBranchRule(deps.gh, target);
  const label = branchRuleLabel(target);
  const note = result.branchNote;
  // When GitHub's default branch is not the gate's branch, or cannot be read, install --branch-rule
  // is not verified, whatever the protection on the gate's branch reads. The state here says what
  // that protection reads, and the next step says what install says about the default branch, and
  // how to fix it. None of these states is wired. A protected gate branch is drifted when GitHub
  // reports another default branch, and unknown when usabl could not read which one it is.
  const gateBranch = result.gateBranch;
  if (gateBranch !== null && gateBranch.action === 'verified') {
    return { id: 'branch-rule', label, state: result.otherDefault === null ? 'unknown' : 'drifted', nextStep: note ?? '' };
  }
  if (gateBranch !== null && gateBranch.action === 'cannot-verify') {
    return { id: 'branch-rule', label, state: 'unknown', nextStep: `usabl cannot confirm branch protection: ${gateBranch.finding}. ${note ?? ''}`.trimEnd() };
  }
  if (result.action === 'verified') {
    return { id: 'branch-rule', label, state: 'wired', nextStep: '' };
  }
  if (result.action === 'not-applied' || gateBranch?.action === 'not-applied') {
    const branch = target.source === 'assumed' ? `${target.name} branch, which usabl assumed,` : `${target.name} branch`;
    return {
      id: 'branch-rule',
      label,
      state: 'missing',
      nextStep: `The ${branch} does not require all of: the ${REQUIRED_CHECK} check, review from code owners, at least one approving review, and dismissal of stale approvals on push. Without them an accessibility regression, or a pull request that edits the gate, can still merge. Run "usabl install --branch-rule" for the exact setting.${note === null ? '' : ` ${note}`}`,
    };
  }
  if (note !== null) {
    // The first line of the result says why it could not verify; the note says what to do.
    const why = (result.message.split('\n')[0] ?? '').replace(/^cannot verify: /, '');
    return { id: 'branch-rule', label, state: 'unknown', nextStep: `usabl cannot confirm branch protection: ${why} ${note}` };
  }
  return {
    id: 'branch-rule',
    label,
    state: 'unknown',
    nextStep: 'usabl cannot confirm branch protection (gh unavailable, or the read was inconclusive). Verify by hand; see "usabl install --branch-rule".',
  };
}

// What GitHub accepts as an owner: @user, @org/team, or an email address. Anything else does not
// count as an owner, so a rule that names it cannot be read as owned.
const OWNER_USER = /^@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const OWNER_TEAM = /^@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const OWNER_EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
function isValidOwner(token: string): boolean {
  return OWNER_USER.test(token) || OWNER_TEAM.test(token) || OWNER_EMAIL.test(token);
}

interface CodeownersRule {
  pattern: string;
  owners: string[];
  state: (path: string) => CodeownersMatch;
  // The extensions for which it matches every workflow file a pull request could add.
  everyNewWorkflow: ReadonlySet<WorkflowExtension>;
  // The extensions for which it could match some workflow file a pull request could add.
  someNewWorkflow: ReadonlySet<WorkflowExtension>;
}

type WorkflowExtension = (typeof WORKFLOW_EXTENSIONS)[number];

function matchesEveryNewWorkflow(match: (path: string) => boolean, ext: WorkflowExtension): boolean {
  return NEW_WORKFLOW_STEMS.every((stem) => match(`${WORKFLOWS_DIR}/${stem}.${ext}`));
}

// Whether a file-name glob segment could match a name with this extension. It errs toward yes: a
// wildcard segment is ruled out only when the literal text after its last wildcard cannot end such
// a name, so a rule this cannot rule out is treated as able to match.
function nameCouldBeWorkflow(segment: string, ext: WorkflowExtension): boolean {
  const lastWildcard = Math.max(segment.lastIndexOf('*'), segment.lastIndexOf('?'));
  const suffix = `.${ext}`;
  if (lastWildcard === -1) {
    return segment.endsWith(suffix);
  }
  const tail = segment.slice(lastWildcard + 1);
  return suffix.endsWith(tail) || tail.endsWith(suffix);
}

// Whether a rule that does not match every new workflow file could still match one: a directory
// part that is exactly .github/workflows, or a name pattern that applies at any depth, with a
// name that could be a workflow file. A trailing slash names a directory, never a workflow file.
function matchesSomeNewWorkflow(pattern: string, ext: WorkflowExtension): boolean {
  if (pattern.endsWith('/')) {
    return false;
  }
  const core = pattern.replace(/^\/+/, '');
  const segments = core.split('/');
  const name = segments[segments.length - 1] ?? '';
  if (segments.length === 1) {
    // A slash-free pattern matches at any depth; one with a leading slash only at the root.
    return !pattern.startsWith('/') && nameCouldBeWorkflow(name, ext);
  }
  if (segments.length !== WORKFLOWS_DIR.split('/').length + 1) {
    return false;
  }
  const directory = compileCodeownersPattern(`/${segments.slice(0, -1).join('/')}/`);
  return directory.ok && directory.state(`${WORKFLOWS_DIR}/x`) === 'match' && nameCouldBeWorkflow(name, ext);
}

// Why a rule does not give what it matches an owner, or null when it does.
function ownerProblem(rule: CodeownersRule): string | null {
  if (rule.owners.length === 0) {
    return `the rule "${rule.pattern}" names no owner, which takes ownership away`;
  }
  const invalid = rule.owners.find((owner) => !isValidOwner(owner));
  if (invalid !== undefined) {
    return `the rule "${rule.pattern}" names "${invalid}", which is not a valid owner (@user, @org/team, or an email)`;
  }
  return null;
}

// Whether CODEOWNERS gives every workflow an owner. Any pull request, from a branch or a fork, runs
// the workflow as it changed it, so it can make the required check pass whatever it judged. What
// keeps such a pull request from merging is a code owner's approval. So the last CODEOWNERS rule
// that matches each workflow file present must name valid owners, and so must the last rule for any
// workflow file a pull request could add, because GitHub takes the last matching rule and a rule
// with no owner takes ownership away.
// branch is the branch the gate workflow runs on, or main when no gate names one.
async function collectWorkflowOwners(deps: DoctorDeps, branch: string): Promise<SurfaceReport> {
  const fix =
    `Add "/.github/workflows/ @your-login" to .github/CODEOWNERS, after any rule that matches a workflow file, and require review from code owners on ${branch}. ` +
    'Any pull request can change the workflow that runs on it, so its own verdict is not evidence; an owner approval is what stops it merging.';
  const missing = (detail: string): SurfaceReport => ({
    id: 'workflow-owners',
    label: WORKFLOW_OWNERS_LABEL,
    state: 'missing',
    nextStep: `${detail}. ${fix}`,
  });
  const raw = await projectFs(deps).readFile(CODEOWNERS_PATH);
  if (raw === null) {
    return missing(`No ${CODEOWNERS_PATH}`);
  }
  const rules: CodeownersRule[] = [];
  for (const line of raw.split('\n')) {
    // The same line reader the policy check uses, so both read the same rules.
    const read = readCodeownersLine(line);
    if (read.kind === 'blank') {
      continue;
    }
    if (read.kind === 'refused') {
      return {
        id: 'workflow-owners',
        label: WORKFLOW_OWNERS_LABEL,
        state: 'unknown',
        nextStep: `${read.message}, so usabl cannot confirm .github/workflows/ has an owner. Put a space before an inline comment, or check it by hand.`,
      };
    }
    const { pattern, owners } = read;
    const compiled = compileCodeownersPattern(pattern);
    if (!compiled.ok) {
      return {
        id: 'workflow-owners',
        label: WORKFLOW_OWNERS_LABEL,
        state: 'unknown',
        nextStep: `${CODEOWNERS_PATH} uses the pattern ${pattern}, which usabl cannot evaluate (${compiled.reason}), so it cannot confirm .github/workflows/ has an owner. Check it by hand.`,
      };
    }
    const every = WORKFLOW_EXTENSIONS.filter((ext) =>
      matchesEveryNewWorkflow((path) => compiled.state(path) === 'match', ext),
    );
    // A rule that may match a new workflow file under one reading of its pattern could take
    // ownership away from it, so it counts as able to match one.
    const some = WORKFLOW_EXTENSIONS.filter(
      (ext) =>
        every.includes(ext) ||
        matchesSomeNewWorkflow(pattern, ext) ||
        !matchesEveryNewWorkflow((path) => compiled.state(path) === 'none', ext),
    );
    rules.push({ pattern, owners, state: compiled.state, everyNewWorkflow: new Set(every), someNewWorkflow: new Set(some) });
  }

  // Every workflow file present, by its last matching rule.
  for (const file of await workflowFiles(deps)) {
    const rule = rules.filter((candidate) => candidate.state(file) !== 'none').pop();
    if (rule === undefined) {
      return missing(`${CODEOWNERS_PATH} gives ${file} no owner`);
    }
    if (rule.state(file) === 'unknown') {
      return {
        id: 'workflow-owners',
        label: WORKFLOW_OWNERS_LABEL,
        state: 'unknown',
        nextStep: `${CODEOWNERS_PATH} has the rule "${rule.pattern}", and GitHub's documentation does not say whether it matches ${file}, so usabl cannot confirm which rule owns that workflow. Check it by hand, or write the rule with a leading slash.`,
      };
    }
    const problem = ownerProblem(rule);
    if (problem !== null) {
      return missing(`${CODEOWNERS_PATH} gives ${file} no valid owner: ${problem}`);
    }
  }

  // A workflow file a pull request adds, for each extension GitHub runs. The last rule that matches
  // every such name has to name valid owners, and no later rule that could match one may take
  // them away.
  for (const ext of WORKFLOW_EXTENSIONS) {
    const lastFull = rules.map((rule) => rule.everyNewWorkflow.has(ext)).lastIndexOf(true);
    if (lastFull === -1) {
      return missing(`${CODEOWNERS_PATH} gives .github/workflows/ no owner, so a new workflow file (.${ext}) a pull request adds has none`);
    }
    for (const rule of rules.slice(lastFull)) {
      if (!rule.someNewWorkflow.has(ext)) {
        continue;
      }
      const problem = ownerProblem(rule);
      if (problem !== null) {
        return missing(`${CODEOWNERS_PATH} leaves a new workflow file (.${ext}) in .github/workflows/ without a valid owner: ${problem}`);
      }
    }
  }
  return { id: 'workflow-owners', label: WORKFLOW_OWNERS_LABEL, state: 'wired', nextStep: '' };
}

// The value at an own key of a plain mapping, or undefined for anything else.
function ownField(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return Object.prototype.hasOwnProperty.call(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

// The required job of a usabl 0.2.0 gate. usabl-required took its place as the required check in
// 0.2.2, and the gate still has a job named usabl-policy, so a 0.2.0 gate left beside it shares that
// job's name, and a branch rule that still requires usabl-policy matches either.
const REQUIRED_JOB_0_2_0 = 'usabl-policy';

// Which of the names a usabl gate's required job has had a workflow file defines: a job whose key is
// the name, or whose name is. The file is read with the failsafe schema, which reads every value as
// text and builds no custom type. A file that reader refuses counts for a name its text holds
// anywhere, so a file usabl reads differently from GitHub never hides a second gate.
function gateJobsIn(raw: string): { required: boolean; policy: boolean } {
  let parsed: unknown;
  try {
    parsed = load(raw, { schema: FAILSAFE_SCHEMA });
  } catch {
    return { required: raw.includes(REQUIRED_CHECK), policy: raw.includes(REQUIRED_JOB_0_2_0) };
  }
  const jobs = ownField(parsed, 'jobs');
  if (typeof jobs !== 'object' || jobs === null || Array.isArray(jobs)) return { required: false, policy: false };
  const defines = (name: string): boolean => Object.entries(jobs).some(([key, job]) => key === name || ownField(job, 'name') === name);
  return { required: defines(REQUIRED_CHECK), policy: defines(REQUIRED_JOB_0_2_0) };
}

// The app gate and the docs gate usabl writes both define usabl-required and usabl-policy, and a
// repository may run both, so that pair alone is not a second gate. The file at the docs gate path
// is that docs gate only when it is a docs gate draft this version recognises. An old gate saved
// there, or a copy of the app gate, is a second gate like any file under another name.
function couldBeSecondGate(files: readonly string[], docsGateRecognised: boolean): boolean {
  const pair = (file: string): boolean => file === USABL_GATE_WORKFLOW_PATH || (docsGateRecognised && file === USABL_DOCS_GATE_WORKFLOW_PATH);
  return files.length > 1 && files.some((file) => !pair(file));
}

// GitHub runs every workflow file in .github/workflows/, and branch protection matches the required
// check by name. So an old gate left there under another name after an upgrade runs on each pull
// request, and its job can stand in for the current gate's. This report is present only when more
// than one file defines the job, or when a file usabl cannot read could be the second one, so a
// repository with one gate sees the report it saw before.
async function collectRequiredJobs(deps: DoctorDeps): Promise<SurfaceReport | null> {
  const fs = projectFs(deps);
  const files = await workflowFiles(deps);
  const defining: string[] = [];
  // The files with a usabl-policy job and no usabl-required job: the shape of a 0.2.0 gate.
  const policyOnly: string[] = [];
  const unreadable: string[] = [];
  let docsGateRecognised = false;
  for (const file of files) {
    let raw: string | null;
    try {
      raw = await fs.readFile(file);
    } catch (error) {
      // A file behind a link that leads out of this folder makes the row unknown with the link step.
      if (isOutsideProject(error) || !isFsReadError(error)) throw error;
      unreadable.push(file);
      continue;
    }
    if (raw === null) continue;
    const jobs = gateJobsIn(raw);
    if (jobs.required || jobs.policy) defining.push(file);
    if (jobs.policy && !jobs.required) policyOnly.push(file);
    if (file === USABL_DOCS_GATE_WORKFLOW_PATH) {
      const state = classifyDocsGateWorkflow(raw);
      docsGateRecognised = state === 'wired' || state === 'unpinned';
    }
  }
  if (couldBeSecondGate(defining, docsGateRecognised)) {
    const cleanUp = `If one of them is an old gate, remove it: delete it, or move it out of ${WORKFLOWS_DIR}/ (git keeps the old version).`;
    return {
      id: 'required-job',
      label: REQUIRED_JOB_LABEL,
      state: 'drifted',
      nextStep:
        policyOnly.length === 0
          ? `More than one workflow file defines a job named ${REQUIRED_CHECK}: ${defining.join(', ')}. ` +
            `GitHub runs every workflow file in ${WORKFLOWS_DIR}/, and branch protection matches the required check by name, so the ${REQUIRED_CHECK} job in one file can stand in for the one in another. ` +
            cleanUp
          : `More than one workflow file defines a usabl gate's required job: ${defining.join(', ')}. ` +
            `${policyOnly.join(', ')} ${policyOnly.length === 1 ? 'has' : 'have'} a ${REQUIRED_JOB_0_2_0} job and no ${REQUIRED_CHECK} job, as a usabl 0.2.0 gate does, whose required check was ${REQUIRED_JOB_0_2_0}. ` +
            `GitHub runs every workflow file in ${WORKFLOWS_DIR}/, so an old gate there still runs on each pull request, and branch protection matches a required check by name, so a job in one file can stand in for the job of the same name in another. ` +
            cleanUp,
    };
  }
  if (unreadable.length > 0 && couldBeSecondGate([...defining, ...unreadable], docsGateRecognised)) {
    return {
      id: 'required-job',
      label: REQUIRED_JOB_LABEL,
      state: 'unknown',
      nextStep:
        `usabl could not read ${unreadable.join(', ')}, so it cannot confirm that only one workflow file defines a job named ${REQUIRED_CHECK}. ` +
        `Check by hand that no old gate is left in ${WORKFLOWS_DIR}/.`,
    };
  }
  return null;
}

// A guarded prefix, leading and trailing slashes stripped, so a directory entry and a file entry
// compare the same way.
function normalizePolicyPath(path: string): string {
  return trimSlashes(path);
}

interface CodeownersPatterns {
  // Root-anchored literal path prefixes, normalized, which reconcile against guarded prefixes.
  reconcilable: string[];
  // Patterns usabl cannot reconcile against a plain guarded prefix: globs (* ? [ ]) and any-depth
  // names with no path separator (CODEOWNERS matches those at every level, gitignore-style). These
  // are flagged for manual verification rather than assumed covered, so the check never reads a
  // pattern it cannot evaluate as "wired".
  unreconcilable: string[];
}

// Split each CODEOWNERS rule's path pattern (the first whitespace token) into the two buckets above.
// Comments and blank lines are skipped.
function codeownersOwnedPaths(raw: string): CodeownersPatterns {
  const reconcilable: string[] = [];
  const unreconcilable: string[] = [];
  for (const line of raw.split('\n')) {
    // The policy check's line reader. A line it refuses refuses the whole file, which the code
    // owner limits below report in the policy check's words, so it is skipped here.
    const read = readCodeownersLine(line);
    if (read.kind !== 'rule') {
      continue;
    }
    const token = read.pattern;
    const hasGlob = /[*?[\]]/.test(token);
    // A separator at the start or middle anchors the pattern to the repo root (gitignore rule). A
    // token with no separator matches its name at any depth, which a plain prefix cannot express.
    const rootAnchored = trimTrailingSlashes(token).includes('/');
    if (hasGlob || !rootAnchored) {
      unreconcilable.push(token);
      continue;
    }
    reconcilable.push(normalizePolicyPath(token));
  }
  return { reconcilable, unreconcilable };
}

// A CODEOWNERS path is covered when the guarded set contains it or an ancestor directory of it, so
// any change under the owned path is one usabl also treats as a policy change. The guarded paths
// are in the guard's canonical form; the empty string is the whole tree.
function isPolicyPathCovered(codeownersPath: string, guardedSet: string[]): boolean {
  return guardedSet.some((g) => g === '' || codeownersPath === g || codeownersPath.startsWith(`${g}/`));
}

// The paths a change under each guarded entry can touch: the files present and, for a literal
// entry, the entry itself or a new file in its folder. The code owner limits are read for these.
// A glob entry with no file present has no path to read them for, so it is returned on its own:
// usabl cannot name the first file a pull request adds there, and cannot check its owner yet.
// A literal guardedPaths entry with no file in the last commit (or, without git, on disk) guards
// nothing today, which is how a typo, a wrong case, or a look-alike letter shows.
async function guardedPathSamples(
  deps: DoctorDeps,
  entries: GuardedEntry[],
  configured: ReadonlySet<string>,
): Promise<{ samples: string[]; globsWithNoFile: string[]; literalsWithNoFile: string[] }> {
  const samples: string[] = [];
  const globsWithNoFile: string[] = [];
  const globsWithFile = new Set<string>();
  const literalsWithNoFile: string[] = [];
  for (const entry of entries) {
    const prefix = entry.path;
    const present = await projectFs(deps).glob(prefix === '' ? ['**'] : [prefix, `${prefix}/**`]);
    samples.push(...present);
    if (!entry.glob) {
      const folder =
        prefix === '' || entry.text.endsWith('/') || present.some((path) => path.startsWith(`${prefix}/`));
      samples.push(folder ? `${prefix === '' ? '' : `${prefix}/`}new-file` : prefix);
      if (configured.has(entry.text) && entry.readWide === null && (await committedFiles(deps, prefix, present)).length === 0) {
        literalsWithNoFile.push(entry.text);
      }
    } else if (present.length === 0) {
      globsWithNoFile.push(entry.text);
    } else {
      globsWithFile.add(entry.text);
    }
  }
  // A brace entry has one reading per expansion. It matches no file only when no expansion does.
  return {
    samples,
    globsWithNoFile: [...new Set(globsWithNoFile)].filter((text) => !globsWithFile.has(text)),
    literalsWithNoFile,
  };
}

// The files under a literal entry in the last commit, or on disk when git cannot say.
async function committedFiles(deps: DoctorDeps, prefix: string, present: string[]): Promise<string[]> {
  if (deps.headFiles === undefined) {
    return present;
  }
  try {
    return (await deps.headFiles(prefix)).filter((path) => prefix === '' || path === prefix || path.startsWith(`${prefix}/`));
  } catch {
    return present;
  }
}

// Reconcile guardedPaths against CODEOWNERS. If CODEOWNERS gates a path that guardedPaths (plus the
// always-guarded ledgers) does not, a change to that path reads as "no policy change" while GitHub
// still requires an owner, so silence reads as green. Report it as drift so the disagreement is
// loud, not something the next reviewer finds by luck.
async function collectPolicyScope(deps: DoctorDeps): Promise<SurfaceReport> {
  const codeownersRaw = await projectFs(deps).readFile(CODEOWNERS_PATH);
  if (codeownersRaw === null) {
    return {
      id: 'policy-scope',
      label: POLICY_SCOPE_LABEL,
      state: 'missing',
      nextStep: `No ${CODEOWNERS_PATH}, so usabl cannot confirm which changes GitHub gates. Add code owners for the trust-critical paths, then list them in guardedPaths.`,
    };
  }
  let guardedPaths: string[] = [];
  const configRaw = await readConfigText(deps);
  if (configRaw !== null) {
    try {
      const parsed: unknown = JSON.parse(configRaw);
      const raw = (parsed as { guardedPaths?: unknown }).guardedPaths;
      if (Array.isArray(raw)) {
        guardedPaths = raw.filter((entry): entry is string => typeof entry === 'string');
      }
    } catch {
      // A config that does not parse is already reported by collectConfig; treat guardedPaths as
      // empty here so the always-guarded ledgers still reconcile.
    }
  }
  // The guard's own reading of each entry, so doctor compares what the guard guards.
  const entries = readGuardedEntries({ guardedPaths });
  const guardedSet = entries.map((entry) => entry.path);
  const { reconcilable, unreconcilable } = codeownersOwnedPaths(codeownersRaw);
  const uncovered = [...new Set(reconcilable)].filter(
    (path) => !isPolicyPathCovered(path, guardedSet),
  );
  const unverifiable = [...new Set(unreconcilable)];
  // The limits of `usabl enforce policy`, in its own words, so a scope doctor reads as wired is
  // one the policy check can pass.
  const { samples, globsWithNoFile, literalsWithNoFile } = await guardedPathSamples(deps, entries, new Set(guardedPaths));
  const ownerLimits = readCodeownersLimits(codeownersRaw, samples);
  const limits = ownerLimits.ok ? ownerLimits.reasons : [ownerLimits.message];
  const notCheckableYet =
    globsWithNoFile.length === 0
      ? null
      : `These guardedPaths globs match no file yet: ${globsWithNoFile.join(', ')}. usabl cannot check their code owners, so this is not checkable yet. The first file added under each needs a CODEOWNERS rule that names a @user login, or usabl enforce policy refuses the pull request that adds it.`;
  // Entries the guard reads wide, and literal entries that name nothing, are drift: the guard
  // guards more, or nothing, where the entry meant something else.
  const entryProblems = [
    ...new Set(entries.filter((entry) => entry.readWide !== null).map(readWideNotice)),
    ...(literalsWithNoFile.length === 0
      ? []
      : [
          `These guardedPaths entries match no file, so each guards nothing today: ${literalsWithNoFile.map((entry) => `"${operatorText(entry)}"`).join(', ')}. Check the spelling, the letter case, and look-alike letters, and name a file or folder that exists.`,
        ]),
  ];
  if (uncovered.length > 0 || unverifiable.length > 0 || limits.length > 0 || entryProblems.length > 0) {
    const parts: string[] = [...entryProblems];
    if (uncovered.length > 0) {
      parts.push(
        `CODEOWNERS gates ${uncovered.join(', ')}, but guardedPaths does not, so a change there reads as "no policy change" while GitHub still requires an owner. Add ${uncovered.join(', ')} to guardedPaths in ${deps.configPath}.`,
      );
    }
    if (unverifiable.length > 0) {
      parts.push(
        `CODEOWNERS uses pattern(s) usabl cannot reconcile against a guarded prefix (${unverifiable.join(', ')}); confirm guardedPaths covers what they own, since usabl cannot prove it.`,
      );
    }
    if (limits.length > 0) {
      parts.push(
        `usabl enforce policy cannot pass a change to a guarded path here: ${limits.join('; ')}. Make the last rule that matches each guarded path name @user logins.`,
      );
    }
    if (notCheckableYet !== null) {
      parts.push(notCheckableYet);
    }
    return {
      id: 'policy-scope',
      label: POLICY_SCOPE_LABEL,
      state: 'drifted',
      nextStep: parts.join(' '),
    };
  }
  if (notCheckableYet !== null) {
    return { id: 'policy-scope', label: POLICY_SCOPE_LABEL, state: 'unknown', nextStep: notCheckableYet };
  }
  return { id: 'policy-scope', label: POLICY_SCOPE_LABEL, state: 'wired', nextStep: '' };
}

export async function collectDoctorReport(deps: DoctorDeps): Promise<SurfaceReport[]> {
  // Order mirrors the slice: config, authenticated session, playwright chromium, its sandbox, routes,
  // evidence floor, readiness signals for the screens it holds debt on, waivers, overlay, stop hook, usabl-check skill, cursor assistant,
  // codex stop hook, codex skills, ci
  // workflow, branch rule. The session sits second because it decides what every later scan
  // actually measures. Each
  // collector is self-contained health logic with no printing,
  // so tests can target the states directly. guardRead absorbs an unexpected fs read error as
  // an honest unknown; every recognized state (including drifted and unknown) is returned, and
  // only a real programmer error propagates.
  // One report per installed skill, iterated from CLAUDE_SKILLS so usabl-fix is covered and a
  // future skill is reported without another doctor edit. Order within the group follows the
  // list; the group sits where the single claude-skill report used to, after the stop hook.
  const skillReports = await Promise.all(
    CLAUDE_SKILLS.map((skill) =>
      guardRead(skillId('claude', skill), skillLabel('claude', skill), () => collectSkill(deps, 'claude', skill)),
    ),
  );
  // The Codex skills, one report each, sit right after the Codex Stop hook.
  const codexSkillReports = await Promise.all(
    CODEX_SKILLS.map((skill) =>
      guardRead(skillId('codex', skill), skillLabel('codex', skill), () => collectSkill(deps, 'codex', skill)),
    ),
  );
  const labels = await readBranchLabels(deps);
  // The git report sits with the other tools usabl runs, after the browser and its sandbox.
  const gitReports = deps.probeGitVersion === undefined ? [] : [collectGitVersion(await deps.probeGitVersion())];
  // Present only when the overdue debt policy is on. A read that fails leaves it out; the config
  // and evidence floor reports name those failures.
  const debtPolicy = await collectDebtPolicy(deps).catch(() => null);
  // Present only when more than one workflow file could define the required job.
  const requiredJobs = await guardRead('required-job', REQUIRED_JOB_LABEL, () => collectRequiredJobs(deps));
  return [
    await guardRead('config', CONFIG_LABEL, () => collectConfig(deps)),
    await guardRead('session', SESSION_LABEL, () => collectSession(deps)),
    await guardRead('playwright-chromium', PLAYWRIGHT_CHROMIUM_LABEL, () => collectPlaywrightChromium(deps)),
    await guardRead('chromium-sandbox', CHROMIUM_SANDBOX_LABEL, () => collectChromiumSandbox(deps)),
    ...gitReports,
    await guardRead('routes', ROUTES_LABEL, () => collectRoutes(deps)),
    await guardRead('evidence-floor', EVIDENCE_FLOOR_LABEL, () => collectEvidenceFloor(deps)),
    await guardRead('readiness-signals', READINESS_SIGNALS_LABEL, () => collectReadinessSignals(deps)),
    await guardRead('waivers', WAIVERS_LABEL, () => collectWaivers(deps)),
    ...(debtPolicy === null ? [] : [debtPolicy]),
    await guardRead('overlay', OVERLAY_LABEL, () => collectOverlay(deps)),
    await guardRead('stop-hook', STOP_HOOK_LABEL, () => collectStopHook(deps)),
    ...skillReports,
    await guardRead('cursor', CURSOR_LABEL, () => collectCursor(deps)),
    await guardRead('codex-stop-hook', CODEX_STOP_HOOK_LABEL, () => collectCodexStopHook(deps)),
    ...codexSkillReports,
    await guardRead('ci', labels.ci, () => collectCi(deps, labels.ci)),
    await guardRead('docs-ci', labels.docsCi, () => collectDocsCi(deps, labels.docsCi)),
    await guardRead('history-ci', labels.historyCi, () => collectHistoryCi(deps, labels.historyCi)),
    ...(requiredJobs === null ? [] : [requiredJobs]),
    await guardRead('branch-rule', branchRuleLabel(labels.target), () => collectBranchRule(deps, labels.target)),
    await guardRead('workflow-owners', WORKFLOW_OWNERS_LABEL, () => collectWorkflowOwners(deps, labels.target.name)),
    await guardRead('policy-scope', POLICY_SCOPE_LABEL, () => collectPolicyScope(deps)),
  ];
}

export function formatDoctorReport(reports: SurfaceReport[]): string {
  const counts: Record<SurfaceState, number> = { wired: 0, missing: 0, drifted: 0, unknown: 0 };
  for (const report of reports) {
    counts[report.state] += 1;
  }
  const lines: string[] = [
    `usabl doctor: ${counts.wired} wired, ${counts.missing} missing, ${counts.drifted} drifted, ${counts.unknown} unknown`,
    'doctor is a projection: it reports what is wired and mints no verdict. The gate is the only verdict.',
    '',
  ];
  for (const report of reports) {
    // Both the label and the next step can embed a file-derived value (for example a
    // surface path or the --config path), so neutralize both at this egress. Nothing
    // file-derived reaches the terminal with control bytes intact.
    lines.push(`  [${report.state}] ${neutralize(report.label)}`);
    const step = report.nextStep.length > 0 ? neutralize(report.nextStep) : 'no action';
    lines.push(`      ${step}`);
  }
  lines.push('');
  return lines.join('\n');
}

export async function runDoctor(deps: DoctorDeps): Promise<{ exitCode: 0; stdout: string }> {
  // Always exit 0 when a report renders. Surface state is information, not a doctor verdict,
  // so the count of missing, drifted, or unknown surfaces never changes the exit code. A
  // genuine internal error throws and falls through to the cli-bin catch-all (exit 4).
  const reports = await collectDoctorReport(deps);
  // Engines are off or on, not wired or missing, so they print in a section of their own and never
  // move the surface counts in the header.
  const engines = await collectEngineReports({
    readFile: (path) => configAndProjectFs(deps).readFile(path),
    configPath: deps.configPath,
    env: deps.env,
    ...(deps.probeEnginePackage === undefined ? {} : { probePackage: deps.probeEnginePackage }),
  });
  const stdout = formatDoctorReport(reports) + formatEngineReports(engines, neutralize).join('\n');
  return { exitCode: 0, stdout };
}
