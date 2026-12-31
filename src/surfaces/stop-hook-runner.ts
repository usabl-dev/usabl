#!/usr/bin/env node
/**
 * Stop-hook runner for Claude Code, Cursor, and Codex protocol integration.
 * This unit projects existing trust signals and prints protocol output only.
 * It must never block via exit code or mint a verdict outside the gate.
 *
 * Two output protocols:
 *   Claude Code (default): {"decision":"block","reason":"..."} on stdout to block.
 *   Cursor (--cursor):     {"followup_message":"..."} on stdout to loop the agent,
 *                          {} to allow it to finish. Cursor's stop event receives
 *                          {"status":"...","loop_count":N} on stdin; loop_count > 0
 *                          maps to stopHookActive to prevent recursive loops.
 *   Codex (--codex):       Claude Code's protocol, read and written the same way. Codex marks a
 *                          hook as failed when its stdout is anything but one JSON object, so
 *                          every answer is empty or one object.
 */
import { readStdin } from './read-stdin.js';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { realpathSync, statSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import type { MessagePort } from 'node:worker_threads';
import type { Deps, HistoryReader, Result, UsablConfig } from '../contracts/index.js';
import { buildDeps } from '../deps/build.js';
import { makeGitReader, NO_HEAD_MESSAGE } from '../deps/git.js';
import { gitProcess, trustedProcess } from '../deps/git-environment.js';
import { isNotRegularFile, readRegularFile, readRegularText, type ReadRefusals } from '../deps/regular-file.js';
import { isVariableRefusal, SavedSessionRefused, SESSION_STATE_PATH, STORAGE_STATE_ENV_VAR } from '../deps/session.js';
import { entryAt, realFolderOrNothingAt, symbolicLinkAt } from '../deps/symbolic-link.js';
import { trackedFile, type TrackedFile } from '../deps/tracked-file.js';
import { EMPTY_SUBMODULES_NAME, MissingObjectError, ObjectMismatchError, SPARSE_STATE_NAME } from '../deps/worktree.js';
import { receiptFailureReasons, verifyReceipt } from '../evidence/receipt.js';
import { receiptSessionProblem } from '../evidence/session-binding.js';
import { run, type RunOptions } from '../run.js';
import {
  checkGuard,
  computeSessionPins,
  diffSessionPins,
  expandConfigGuardedSet,
  guardedFilePinsAt,
  pinnedHistoryHead,
  pinsAreCurrent,
  type SessionPins,
} from '../trust/guard.js';
import {
  ACCEPTED_DEBT_NAME,
  ACCEPTED_DEBT_NOT_READ,
  acceptedDebtPin,
  judgeAcceptedDebt,
  readAcceptedDebt,
  type DebtJudgment,
} from '../trust/debt-pin.js';
import { HISTORY_HEAD_NAME, NO_HISTORY } from '../trust/history-pin.js';
import { judgeMainTip, MAIN_TIP_NAME, mainTipPin, readMainTipPin, startTipFor, type MainTip, type MainTipDrift } from '../trust/main-tip-pin.js';
import { driftAfterMerge, isGuardedFilePinName } from '../trust/merge-drift.js';
import { HISTORY_REMOTE_REF, HistoryObjectError } from '../history/record.js';
import { parseConfigText } from '../intake/load-config.js';
import { emptyUiFileGlobsRefusal, uiFileGlobsRefusal } from '../intake/ui-file-globs.js';
import { assembleBoundedMessage, boundField } from '../output/bounded-text.js';
import { APPROVAL_REQUIRED_HOW_IT_CLEARS, APPROVAL_REQUIRED_HUMAN_LEVER, guardedFilesHeadline } from '../output/disclosure.js';
import { firstLine } from '../primitives/first-line.js';
import { GUARDED_FILES_LABEL } from './model-pieces.js';
import {
  BEHIND_TRUSTED_BRANCH_LINE,
  checkCommandFor,
  findStartingCommit,
  MAIN_CHANGED_PIECE,
  mainChangedPolicyLines,
  mainTipNotJudgedLines,
  NO_TRUSTED_BRANCH_NOTE,
  olderThanSetupLines,
  resolveBranchScope,
  scopeGapHeadline,
  scopeGapDetailPiece,
  scopeGapNextStep,
  scopeGit,
  TRUSTED_BRANCH_PIECE,
  type BranchScope,
  type CheckCommand,
  type StartingCommit,
} from './stop-hook-scope.js';
import { frameUntrustedBlock } from './scrub.js';
import {
  ANSWER_FINISH_WAIT_MS,
  BROWSER_CLOSE_WAIT_MS,
  afterDeadlineWaitMs,
  STOP_HOOK_TIMEOUT_ENV,
  deadlineMessage,
  hostLimit,
  runnerDeadlineSeconds,
  type StopHookDeadlinePort,
  type StopHookHost,
  type StopTimer,
} from './stop-hook-deadline.js';
import {
  evaluateStopDecision,
  formatStoredReceiptAllow,
  type HookContext,
  type StoredReceiptPinState,
} from './stop-hook.js';
import { advisoryAllowNotice } from './stop-hook.js';
import {
  BYPASS_ONCE_PATH,
  loadReceipt,
  makeReceiptFs,
  RECEIPT_PATH,
  ReceiptWriteRefused,
  receiptToSave,
  saveReceipt,
  type ReceiptFs,
} from './receipt-store.js';
import { noReceiptMessage, receiptConfigCheck } from '../evidence/planned-config.js';
import {
  currentUid,
  deletePinFileFix,
  makeFsSessionPinStore,
  resolveSessionPinDir,
  type PinWriteResult,
  type SessionPinStore,
} from './session-pin-store.js';
import { isOutsideProject, resolveFolderInsideProject, resolveInsideProject } from '../install/project-files.js';
import { takeStopHookWorker, type StartedWorker } from './stop-hook-worker-start.js';

export interface StopHookInput {
  stopHookActive: boolean;
  sessionId: string | null;
}

export interface StopHookRunnerFs extends ReceiptFs {
  // True only when this call removed the file.
  unlink(path: string): Promise<boolean>;
}

/**
 * What a read of one file found: its text, nothing at the path, or an error that stopped the read.
 * A read of the working config also keeps the raw bytes the text was decoded from, so the receipt
 * check compares and hashes the file as it is on disk. Without them, the text encoded as UTF-8
 * stands in.
 */
export type FileBytes =
  | { status: 'found'; text: string; bytes?: Uint8Array }
  | { status: 'missing' }
  | { status: 'unreadable'; reason: string };

/**
 * What the hook found at the last commit. `no-work-tree` means the hook found no git work tree from
 * the folder it started in, so it could not look at a last commit at all. `damaged` means an object
 * on the way to the config does not hold the bytes its id names.
 */
export type HeadBytes = FileBytes | { status: 'no-work-tree' } | { status: 'damaged'; reason: string };

/** usabl.config.json as the working tree holds it and as the last commit holds it, as raw bytes. */
export interface ConfigBytes {
  working: FileBytes;
  head: HeadBytes;
}

export interface StopHookRunnerPorts {
  // Paths are relative to the repository root, so the receipt and the bypass file are the
  // repository's own wherever the assistant changed directory to.
  fs: StopHookRunnerFs;
  // Where session pins are kept. The real one is private to the user; see session-pin-store.ts.
  pins: SessionPinStore;
  // The repository root the hook works in. It keys the session pins.
  cwd: () => string;
  stdoutWrite: (text: string) => Promise<void> | void;
  stderrWrite: (text: string) => Promise<void> | void;
  // usabl.config.json at the repository root and at HEAD, read before anything parses it.
  readConfigBytes: () => Promise<ConfigBytes>;
  // Parses the config bytes readConfigBytes returned. It never reads the file again.
  loadConfig: (text: string) => Promise<UsablConfig>;
  buildDeps: (config: UsablConfig) => Promise<Deps>;
  runEngine: (deps: Deps, config: UsablConfig, opts?: RunOptions) => Promise<Result>;
  // The commit where this branch left the trusted branch. See stop-hook-scope.ts. The real ports
  // always set it. Absent only in ports a test builds by hand: the stop then checks the changes
  // that are not committed, as it did before this was built.
  findStartingCommit?: () => Promise<StartingCommit>;
  evaluateDecision: (result: Result, ctx: HookContext, config?: UsablConfig) => { block: boolean; message: string };
  // The hook's own deadline. See stop-hook-deadline.ts. The stop-hook command always sets it.
  // Absent in ports a test builds: the stop then runs with no deadline, as it did before.
  deadline?: StopHookDeadlinePort;
  // True when CLAUDE_PROJECT_DIR named a folder outside any work tree and the hook used the work
  // tree of its own folder instead, which follows the assistant. Every decision then says which
  // repository it checked. See hookRepository and ownRepositoryNote.
  repositoryFromOwnFolder?: boolean;
  // The repository the real ports work in, which the stop-hook command hands to the worker that
  // runs the checks. Absent in ports a test builds.
  repository?: HookRepository;
  // Every path the stop's readers refused so far because it is not a regular file, sorted. A pipe
  // or a device in the working tree is never read: a plain read of a pipe waits for a writer and
  // keeps the process from exiting. While the list holds a path, every allow becomes a block that
  // names it (see emitProtocolAllow). Absent in ports a test builds by hand.
  readRefusals?: () => string[];
  // The part of the bypass file's path that is a symbolic link, when something is at the path, or null.
  // The stop takes no bypass through a link and says so. The real ports always set it. Absent in ports
  // a test builds by hand, which hold no links.
  linkedBypass?: () => Promise<string | null>;
  // Whether usabl bypass can write its file: the folder it is in is a real folder, or nothing is there
  // yet. The answer about a refused saved session offers the command only then. The real ports always
  // set it.
  canBypass?: () => Promise<boolean>;
  // Whether git tracks the file at a path in the repository. The stop takes a bypass only from a file
  // git does not track. The real ports always set it. Absent only in ports a test builds by hand: a
  // bypass file is then taken without asking.
  trackedFile?: (path: string) => Promise<TrackedFile>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStopHookInput(raw: unknown): StopHookInput {
  if (!isRecord(raw)) {
    return { stopHookActive: false, sessionId: null };
  }
  const stopHookActive = raw['stop_hook_active'] === true;
  const sessionIdRaw = raw['session_id'];
  const sessionId = typeof sessionIdRaw === 'string' && sessionIdRaw.trim().length > 0 ? sessionIdRaw : null;
  return { stopHookActive, sessionId };
}

function isSessionPins(value: unknown): value is SessionPins {
  if (!isRecord(value)) {
    return false;
  }
  return Object.values(value).every((entry) => typeof entry === 'string');
}

/**
 * Pin file name for one session in one repository, inside the user's pin directory.
 *
 * The key includes the repository because the hook runs in the session's current working
 * directory, and that directory moves when the assistant changes directories. A session
 * that stops in a demo app and then in a second app would otherwise compare the second
 * app's guarded digests against pins written from the first, and report guarded policy
 * drift that never happened. The repository key is the first 16 hex characters of the
 * SHA-256 of the resolved repository root. The hook finds that root from the folder it starts in
 * and loads the config there, so a stop in a subfolder keys the same pins as one at the root.
 *
 * The user is bound by the directory, which only that user can use: see resolveSessionPinDir
 * in session-pin-store.ts.
 *
 * Pure: it derives a name and touches no filesystem.
 */
export function sessionPinFileName(sessionId: string, cwd: string): string {
  const repoKey = createHash('sha256').update(resolve(cwd)).digest('hex').slice(0, 16);
  return `${sessionId}-${repoKey}.json`;
}

// What to change when the hook input carried no session id usabl can use. Fixed text.
const SESSION_ID_FIX =
  'run the hook from an assistant that sends a session id in its Stop hook input ' +
  '(Claude Code sends session_id, Cursor sends conversation_id). Each stop goes without the drift ' +
  'comparison until then.';

// The same fix in Codex mode, which names only Codex's file and command.
const CODEX_SESSION_ID_FIX =
  'run the hook from Codex: Codex sends session_id in its Stop hook input. Use the command usabl install --codex ' +
  'writes in .codex/hooks.json. Each stop goes without the drift comparison until then.';

function sessionIdFix(host: StopHookHost): string {
  return host === 'codex' ? CODEX_SESSION_ID_FIX : SESSION_ID_FIX;
}

// A session id usabl can key pins by, or the notice that says why it could not. The id the input
// carried is a value someone else wrote, so the notice prints it only inside the frame.
function parseSessionId(raw: string | null, fix: string = SESSION_ID_FIX): { sessionId: string } | { notice: PinNotice } {
  if (raw === null) {
    return { notice: pinsNotUsed('the hook input carried no session id', fix) };
  }
  const candidate = raw.trim();
  const safePattern = /^[A-Za-z0-9._-]{1,128}$/;
  if (!safePattern.test(candidate) || candidate.includes('..')) {
    return {
      notice: pinsNotUsed('the session id in the hook input is not one usabl can use as a file name', fix, [
        `session_id: ${JSON.stringify(raw)}`,
      ]),
    };
  }
  return { sessionId: candidate };
}

/**
 * Fixed lines, then the carried values inside one untrusted frame. Paths, ids, and error text in
 * this file come from the repository, the hook input, the environment, or a thrown error, so none
 * of them is printed as usabl's own words. Each piece is bounded and scrubbed by the frame.
 */
function framedMessage(lines: string[], pieces: string[]): string {
  if (pieces.length === 0) {
    return lines.join('\n');
  }
  return assembleBoundedMessage({
    scaffold: lines,
    keep: lines.length,
    pieces: pieces.map((piece) => boundField(piece, 'gapReason')),
    keepPieces: pieces.length,
    frame: frameUntrustedBlock,
  });
}

async function writeStderr(ports: StopHookRunnerPorts, text: string): Promise<void> {
  await ports.stderrWrite(text.endsWith('\n') ? text : `${text}\n`);
}

// Cursor stdin carries loop_count so we can detect re-entry. Claude stdin carries
// stop_hook_active as a boolean. This parser reads both shapes into the shared input type.
function parseCursorStopInput(raw: unknown): StopHookInput {
  if (!isRecord(raw)) {
    return { stopHookActive: false, sessionId: null };
  }
  // Cursor sends loop_count as an integer. Values above 0 mean the agent already looped,
  // which maps to stopHookActive to prevent recursive block-loop cycles.
  const loopCount = raw['loop_count'];
  const stopHookActive = typeof loopCount === 'number' && loopCount > 0;
  // Cursor does not send session_id today. If it does later, the same parse applies.
  const sessionIdRaw = raw['conversation_id'] ?? raw['session_id'];
  const sessionId = typeof sessionIdRaw === 'string' && sessionIdRaw.trim().length > 0 ? sessionIdRaw : null;
  return { stopHookActive, sessionId };
}

async function emitBlock(ports: StopHookRunnerPorts, reason: string): Promise<void> {
  // Claude Code only blocks when stdout receives a decision object, so exit codes stay non-blocking.
  await ports.stdoutWrite(JSON.stringify({ decision: 'block', reason }) + '\n');
}

async function emitCursorBlock(ports: StopHookRunnerPorts, reason: string): Promise<void> {
  // Cursor's stop hook loops the agent by receiving a followup_message. The message becomes
  // additional context for the agent's next turn, telling it what failed and why.
  await ports.stdoutWrite(JSON.stringify({ followup_message: reason }) + '\n');
}

async function emitCursorAllow(ports: StopHookRunnerPorts): Promise<void> {
  // An empty object lets the agent finish. Cursor requires valid JSON on stdout.
  await ports.stdoutWrite('{}\n');
}

// What a stop did with the bypass file, and what it tells the person about a file it did not take.
interface BypassOutcome {
  taken: boolean;
  note: string | null;
}

/**
 * Takes the one-use bypass when there is one. usabl bypass is how a person sets it, and it writes a real
 * file git does not track, in a real folder. A bypass behind a link, or one git tracks, may not be one
 * usabl bypass wrote, so it is not taken and not removed, and the stop runs its checks. Nor is one git
 * cannot answer about, or one usabl cannot read: a failure here must never let a stop go on unchecked.
 */
async function consumeBypassOnce(ports: StopHookRunnerPorts): Promise<BypassOutcome> {
  let found: 'nothing' | 'file' | 'unreadable' = 'unreadable';
  try {
    const link = (await ports.linkedBypass?.()) ?? null;
    if (link !== null) return { taken: false, note: linkedBypassNote(link) };
    found = (await ports.fs.readFile(BYPASS_ONCE_PATH)) === null ? 'nothing' : 'file';
  } catch (err) {
    // A pipe or a device at the path is no bypass. The reader recorded it, so the stop runs its
    // checks and then blocks on that path (see emitProtocolAllow).
    if (isNotRegularFile(err)) return { taken: false, note: null };
  }
  if (found === 'nothing') return { taken: false, note: null };
  const tracked = await ports.trackedFile?.(BYPASS_ONCE_PATH);
  if (tracked === 'tracked') return { taken: false, note: TRACKED_BYPASS_NOTE };
  if (found === 'unreadable') return { taken: false, note: UNREADABLE_BYPASS_NOTE };
  if (tracked === 'unknown') return { taken: false, note: UNJUDGED_BYPASS_NOTE };
  return { taken: await ports.fs.unlink(BYPASS_ONCE_PATH), note: null };
}

// The rule each note about a bypass file gives as its reason.
const BYPASS_RULE =
  'usabl takes a bypass only from a file git does not track, which is what usabl bypass writes, because a bypass is ' +
  "a person's own choice. This stop went on as if the file were not there.";

const TRACKED_BYPASS_NOTE =
  `Note: usabl ignored ${BYPASS_ONCE_PATH} on this stop, because git tracks it. ${BYPASS_RULE}\n` +
  'Next: remove it from git with git rm, and commit the removal. usabl says this on every stop until then.';

/** The note for a bypass behind a link. The link is a part of the fixed path, so its name is usabl's. */
function linkedBypassNote(link: string): string {
  const atFile = link === BYPASS_ONCE_PATH;
  return (
    `Note: usabl ignored ${BYPASS_ONCE_PATH} on this stop, because ${atFile ? 'it' : link} is a symbolic link. usabl takes a ` +
    'bypass only from a real file in a real folder, which is what usabl bypass writes, because a bypass is a ' +
    `person's own choice. This stop went on as if the file were not there.\nNext: ${linkStep(link, atFile)} If one stop should go ` +
    'through, a person can then run usabl bypass.'
  );
}

// What to do about a link at a file usabl keeps in .usabl, or at a folder above it.
function linkStep(link: string, atFile: boolean): string {
  return atFile ? `remove the link at ${link}.` : `replace ${link} with a real folder.`;
}

const UNJUDGED_BYPASS_NOTE =
  `Note: usabl ignored ${BYPASS_ONCE_PATH} on this stop, because git did not answer whether it tracks the file. ` +
  `${BYPASS_RULE}\nNext: run git status in this repository to see why git does not answer, then stop again. The file is still there.`;

const UNREADABLE_BYPASS_NOTE =
  `Note: usabl could not read ${BYPASS_ONCE_PATH}, so it took no bypass on this stop.\n` +
  `Next: remove ${BYPASS_ONCE_PATH}. If one stop should go through, a person can then run usabl bypass.`;

function parseSessionPins(raw: string): SessionPins | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isSessionPins(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// What the operator reads when session pins were not used or not recorded on a stop. The stop goes
// on rather than blocking: a block here would trap the session behind a file another user may
// control, which is the fail-open decision the threat model records for a wedged hook. It is never
// silent. It is written after the decision line, so stderr never ends on a line that reads as a
// pass, and it always ends with what to change so pins work again.
interface PinNotice {
  // False when this stop did not compare pins, so the decision line must say so.
  driftChecked: boolean;
  message: string;
}

/**
 * The notice for pins this stop did not use. `reason` and `fix` are fixed text from usabl, except
 * that the pin store's reasons and fixes name directories and files, and those paths come from the
 * environment. So a reason or fix that is not fixed text goes in `carried`, which is printed inside
 * the frame, and the fixed line says where to find it.
 */
function pinsNotUsed(reason: string, fix: string, carried: string[] = []): PinNotice {
  return {
    driftChecked: false,
    message: framedMessage(
      [
        `NOT verified - usabl did not use session pins for this stop because ${reason}. ` +
          'Guarded policy drift, a moved debt history, and a rise in the accepted debt during this session were ' +
          'not checked. usabl changed nothing there. ' +
          `To fix: ${fix}`,
      ],
      carried,
    ),
  };
}

/** A refusal from the pin store: its reason and fix name paths, so both go inside the frame. */
function pinsRefused(refusal: { reason: string; fix: string }): PinNotice {
  return pinsNotUsed(
    'the pin store refused to read them (its reason is under "pin reason" in the untrusted text below)',
    'see "pin fix" in the untrusted text below.',
    [`pin reason: ${refusal.reason}`, `pin fix: ${refusal.fix}`],
  );
}

function pinsNotRecorded(refusal: { reason: string; fix: string }, driftChecked: boolean): PinNotice {
  const consequence = driftChecked
    ? 'usabl checked guarded policy drift and the debt history on this stop, but the next stop compares against ' +
      'the older pins.'
    : 'Guarded policy drift, a moved debt history, and a rise in the accepted debt during this session cannot be ' +
      'checked until pins are recorded.';
  return {
    driftChecked,
    message: framedMessage(
      [
        'NOT verified - usabl could not record session pins for this stop because the pin store refused to ' +
          `write them (its reason is under "pin reason" in the untrusted text below). ${consequence} ` +
          'To fix: see "pin fix" in the untrusted text below.',
      ],
      [`pin reason: ${refusal.reason}`, `pin fix: ${refusal.fix}`],
    ),
  };
}

/**
 * The drift lines. The changed paths are file names in the repository, which anyone who can add a
 * file under a guarded directory chooses, so they are carried values and go inside the frame.
 */
// The names the session pins give the local checkout state, which are not files.
const CHECKOUT_STATE_NAMES: ReadonlySet<string> = new Set([SPARSE_STATE_NAME, EMPTY_SUBMODULES_NAME]);

function driftMessage(
  drift: string[],
  continuation: boolean,
  pinPath: string | null = null,
  guardedNames: ReadonlySet<string> = new Set(),
): string {
  if (drift.includes(HISTORY_HEAD_NAME) && guardedNames.has(HISTORY_HEAD_NAME)) {
    return guardedPinNameMessage(HISTORY_HEAD_NAME, drift, continuation, pinPath);
  }
  if (drift.includes(HISTORY_HEAD_NAME)) {
    return historyDriftMessage(drift, continuation, pinPath);
  }
  const files = drift.filter((name) => !CHECKOUT_STATE_NAMES.has(name));
  const state = drift.length > files.length;
  if (!state) {
    const head =
      `NOT verified - guarded policy drift during this session: ${drift.length} guarded file(s) changed ` +
      'since the session pins were recorded, named under "drifted files" in the untrusted text below.';
    const next = continuation
      ? 'usabl let this stop through without blocking again (continuation already active). Next: tell the user that guarded policy files changed during this session and need review. Do not edit those files to make a later stop pass.'
      : 'Next: tell the user that guarded policy files changed during this session and need review. Do not edit those files to clear this block.';
    return framedMessage([head, next], [`drifted files: ${drift.join(', ')}`]);
  }
  const changed = files.length > 0 ? `${files.length} guarded file(s) and the sparse checkout or submodule state changed` : 'the sparse checkout or submodule state changed';
  const head =
    `NOT verified - guarded policy drift during this session: ${changed} since the session pins were recorded, ` +
    'named under "drifted files" in the untrusted text below.';
  const why =
    'That state decides which deleted files usabl reads as left out on purpose. A change is drift when it can make ' +
    'more tracked files read that way: sparse checkout turned on, cone mode turned on or off while sparse checkout ' +
    'stays on, patterns that leave out a file they did not leave ' +
    'out when the session started, a pattern file that no longer holds patterns, an initialized submodule folder ' +
    'that is now empty, or a state usabl cannot read. With pins an older usabl wrote, any change to it is drift. ' +
    'usabl keeps the pins, so every later stop of this session blocks the same way.';
  const steps =
    'to review what changed since the session started. If the change was meant, the user deletes the pin file named ' +
    'under "pin fix" in the untrusted text below, and the next stop records new pins; otherwise the user puts the ' +
    'state back.';
  const policy = files.length > 0 ? ' The guarded policy files named there need review too.' : '';
  const own = ' Do not delete the pin file or change the state yourself to clear this block.';
  const next = continuation
    ? `usabl let this stop through without blocking again (continuation already active). Next: tell the user ${steps}${policy}${own}`
    : `Next: tell the user ${steps}${policy}${own}`;
  const pieces = [`drifted files: ${drift.join(', ')}`, ...(pinPath === null ? [] : [`pin fix: ${deletePinFileFix(pinPath)}`])];
  return framedMessage([head, why, next], pieces);
}

/**
 * The history reader with its own ref fixed to `head`, the head the session pins judged at this
 * stop: a commit id, or NO_HISTORY when there was no ref. Every other name, and every read of a
 * commit by id, goes to the reader as before. With no head the pins can give back, which happens
 * only when a guarded path has the history pin's name, the ref cannot be read, so the run fails
 * and gives no verdict. Every optional method of the reader is passed on. A wrapper that drops
 * isShallow makes a stop in a shallow clone read the cut history as complete and verify a change a
 * full clone blocks. test/deps/reader-wrappers.test.ts fails when a method of the interface is not
 * passed on.
 */
export function historyAtHead(history: HistoryReader, head: string | null): HistoryReader {
  const { ancestorsAmong, commitParents, listCommits, commitsAfter, isShallow } = history;
  return {
    ref: history.ref,
    resolveCommit: async (name) => {
      if (name !== history.ref) return history.resolveCommit(name);
      if (head === null) {
        throw new HistoryObjectError(
          `the session pins hold no debt history head for ${history.ref}, because a guarded path has the name ${HISTORY_HEAD_NAME}. Remove that path from guardedPaths`,
        );
      }
      return head === NO_HISTORY ? null : head;
    },
    listFiles: (commit) => history.listFiles(commit),
    readFile: (commit, path) => history.readFile(commit, path),
    isAncestor: (commit, of) => history.isAncestor(commit, of),
    ...(ancestorsAmong === undefined ? {} : { ancestorsAmong: (commits: readonly string[], of: string) => ancestorsAmong.call(history, commits, of) }),
    ...(commitParents === undefined ? {} : { commitParents: (commits: readonly string[]) => commitParents.call(history, commits) }),
    ...(listCommits === undefined ? {} : { listCommits: (commit: string, limit: number) => listCommits.call(history, commit, limit) }),
    ...(commitsAfter === undefined ? {} : { commitsAfter: (of: string, since: string) => commitsAfter.call(history, of, since) }),
    ...(isShallow === undefined ? {} : { isShallow: () => isShallow.call(history) }),
  };
}

// The debt history head moved in a way CI never moves it, or could not be read. Records on that
// ref close slots in the accepted debt, so a record that went away lets a new accessibility
// barrier read as carried. The pin file path comes from the environment, so it goes inside the frame.
function historyDriftMessage(drift: string[], continuation: boolean, pinPath: string | null): string {
  const others = drift.length - 1;
  const head =
    `NOT verified - debt history drift during this session: the debt history ref ${HISTORY_REMOTE_REF} was ` +
    'deleted, rewound, or rewritten, lost or changed a record, or could not be read since the session pins were ' +
    `recorded${others > 0 ? `, and ${String(others)} other pinned name(s) changed` : ''}. All are named under ` +
    '"drifted files" in the untrusted text below.';
  const why =
    'Records on that ref close slots in the accepted debt, and CI only adds records, so a record that went away ' +
    'could let a new accessibility barrier read as carried. CI reads the history ref it fetches. usabl keeps the ' +
    'pins, so every later stop of this session blocks the same way.';
  const steps =
    'that the debt history moved during the session. The user fetches it again with git fetch origin ' +
    '+refs/heads/usabl/history:refs/remotes/origin/usabl/history, and fixes any damaged object git fsck names. If the ' +
    'history was meant to change, such as a branch reset on the remote, the user deletes the pin file named under ' +
    '"pin fix", and the next stop records new pins.';
  const policy = others > 0 ? ' The other names there need review too.' : '';
  const own = ' Do not move the history ref or delete the pin file yourself to clear this block.';
  const next = continuation
    ? `usabl let this stop through without blocking again (continuation already active). Next: tell the user ${steps}${policy}${own}`
    : `Next: tell the user ${steps}${policy}${own}`;
  const pieces = [`drifted files: ${drift.join(', ')}`, ...(pinPath === null ? [] : [`pin fix: ${deletePinFileFix(pinPath)}`])];
  return framedMessage([head, why, next], pieces);
}

// What each session pin name usabl keeps under .git stands for, for the message below.
const PIN_NAME_HOLDS: Readonly<Record<string, string>> = {
  [HISTORY_HEAD_NAME]: 'the debt history head',
  [ACCEPTED_DEBT_NAME]: 'the accepted debt',
};

/**
 * A guarded path has the name of a pin usabl keeps under .git, so the session pins cannot hold that
 * pin and usabl cannot tell whether what it stands for changed. Every later stop blocks. The way
 * on is to remove the path from guardedPaths: git never stores a path under .git, so guarding it
 * guards nothing. The pin file path comes from the environment, so it goes inside the frame.
 */
function guardedPinNameMessage(name: string, drift: readonly string[], continuation: boolean, pinPath: string | null): string {
  const holds = PIN_NAME_HOLDS[name] ?? 'a session pin';
  const head =
    `NOT verified - a guarded path has the name ${name}, which usabl keeps for a session pin, so the session pins ` +
    `cannot hold ${holds}, and usabl cannot tell whether it changed during this session. The names are under ` +
    '"drifted files" in the untrusted text below.';
  const why =
    'git never stores a path under .git, so guarding that path guards nothing. usabl keeps the pins, so every ' +
    'later stop of this session blocks the same way.';
  const steps =
    `to remove ${name} from guardedPaths in usabl.config.json, a guarded change that needs review, then delete the ` +
    'pin file named under "pin fix", and the next stop records new pins.';
  const own = ' Do not edit usabl.config.json or delete the pin file yourself to clear this block.';
  const next = continuation
    ? `usabl let this stop through without blocking again (continuation already active). Next: tell the user ${steps}${own}`
    : `Next: tell the user ${steps}${own}`;
  const pieces = [`drifted files: ${drift.join(', ')}`, ...(pinPath === null ? [] : [`pin fix: ${deletePinFileFix(pinPath)}`])];
  return framedMessage([head, why, next], pieces);
}

// What the drift message says about a debt the stop could not compare with the pin.
function debtDriftCause(judgment: Exclude<DebtJudgment, { kind: 'kept' | 'not-read-at-start' }>): string {
  if (judgment.kind === 'rose') {
    const where = judgment.identities === 1 ? 'one identity' : `${String(judgment.identities)} identities`;
    return `the floor now accepts more accessibility barriers than the session pinned, at ${where}`;
  }
  if (judgment.kind === 'other-floor') {
    return 'the run judged against another floor than the one the session pinned, so the two cannot be compared';
  }
  return judgment.which === 'pinned'
    ? 'the pinned accepted debt cannot be read, so usabl cannot compare this run with it'
    : 'the run did not report the accepted debt it judged with, so usabl cannot compare it with the pin';
}

/**
 * The accepted debt the run judged with is higher than the session pinned, or cannot be compared
 * with it. Records on the debt history close slots in the accepted debt, so a record that stops
 * applying, or one that marks an identity intermittent, gives a slot back, and a new accessibility
 * barrier there could read as carried. The pin file path comes from the environment, so it goes
 * inside the frame.
 */
function debtDriftMessage(
  judgment: Exclude<DebtJudgment, { kind: 'kept' | 'not-read-at-start' }>,
  continuation: boolean,
  pinPath: string | null,
): string {
  const head =
    `NOT verified - accepted debt drift during this session: ${debtDriftCause(judgment)}. The pin is named under ` +
    '"drifted files" in the untrusted text below.';
  const why =
    'Records on the debt history close slots in the accepted debt. A record that stops applying, or a record that ' +
    'marks an identity intermittent, gives a slot back, so a new accessibility barrier could read as carried. CI ' +
    'reads the history it fetches, and main as the remote holds it. usabl keeps the pins, so every later stop of ' +
    'this session blocks the same way.';
  const steps =
    'that the accepted debt rose during the session. The user fetches the history again with git fetch origin ' +
    '+refs/heads/usabl/history:refs/remotes/origin/usabl/history, and checks the repository with git fsck. If the ' +
    'change was meant, such as an intermittent record CI pushed, the user deletes the pin file named under ' +
    '"pin fix", and the next stop records new pins. If the user switched to a branch that is behind main, the ' +
    'user merges main into it instead of deleting the pin.';
  const own = ' Do not change the history, the commits of main, or the pin file yourself to clear this block.';
  const next = continuation
    ? `usabl let this stop through without blocking again (continuation already active). Next: tell the user ${steps}${own}`
    : `Next: tell the user ${steps}${own}`;
  const pieces = [`drifted files: ${ACCEPTED_DEBT_NAME}`, ...(pinPath === null ? [] : [`pin fix: ${deletePinFileFix(pinPath)}`])];
  return framedMessage([head, why, next], pieces);
}

/**
 * The first stop of this session could not read the accepted debt, for example because the debt
 * history could not be read, so it pinned a marker. No later run can be compared with it, and a
 * rise in the debt since the first stop cannot be ruled out. The pin file path comes from the
 * environment, so it goes inside the frame.
 */
function debtNotReadMessage(continuation: boolean, pinPath: string | null): string {
  const head =
    'NOT verified - the first stop of this session could not read the accepted debt, so usabl cannot rule out ' +
    'that it rose during this session. The pin is named under "drifted files" in the untrusted text below.';
  const why =
    'Records on the debt history close slots in the accepted debt, and the first stop pins it so a later stop can ' +
    'tell whether a slot was given back. usabl keeps the pins, so every later stop of this session that reaches a ' +
    'verdict blocks the same way.';
  const steps =
    'that the first stop could not read the accepted debt. The user fetches the history again with git fetch ' +
    'origin +refs/heads/usabl/history:refs/remotes/origin/usabl/history, checks the repository with git fsck, ' +
    'then deletes the pin file named under "pin fix" to start again, and the next stop records new pins.';
  const own = ' Do not change the history, the commits of main, or the pin file yourself to clear this block.';
  const next = continuation
    ? `usabl let this stop through without blocking again (continuation already active). Next: tell the user ${steps}${own}`
    : `Next: tell the user ${steps}${own}`;
  const pieces = [`drifted files: ${ACCEPTED_DEBT_NAME}`, ...(pinPath === null ? [] : [`pin fix: ${deletePinFileFix(pinPath)}`])];
  return framedMessage([head, why, next], pieces);
}

// Why a later stop's tip of the trusted branch does not keep the session, in usabl's words.
const MAIN_TIP_DRIFT_CAUSES: Record<MainTipDrift, string> = {
  moved:
    'it moved to a commit that does not descend from the tip the session pinned, which a fetch never does: the ref was moved back, ' +
    'or main was rewritten',
  gone: 'git no longer records a trusted branch for origin, so this stop could not judge against its tip',
  'not-judged':
    'an earlier stop of this session compared guarded policy with the tip of the trusted branch, and this stop could not ' +
    '(the reason is under "reason" in the untrusted text below)',
  unreadable: 'usabl could not read the pinned tip, or could not ask git how the tip moved',
};

/**
 * The tip of the trusted branch moved during this session in a way a fetch does not move it, or this
 * stop could not compare policy with it when an earlier stop could. A stop on a branch behind that tip
 * judges what CI judges there, so a tip moved back would let a later stop judge less. The pin file
 * path and git's reason come from the environment, so they go inside the frame.
 */
function mainTipDriftMessage(cause: MainTipDrift, continuation: boolean, pinPath: string | null, reason: string | null): string {
  const head =
    `NOT verified - drift of the trusted branch during this session: ${MAIN_TIP_DRIFT_CAUSES[cause]}. The pin is named under ` +
    '"drifted files" in the untrusted text below.';
  const why =
    'CI judges a pull request against the tip of the trusted branch, and this stop judges the same tip, so a tip that moved back ' +
    'would let a stop judge less than CI does. usabl keeps the pins, so every later stop of this session blocks the same way.';
  const steps =
    'that the tip of the trusted branch moved during the session. The user fetches it again, for example with git fetch origin, ' +
    'and checks the repository with git fsck. If the move was meant, such as after main was rewritten on origin, the user deletes ' +
    'the pin file named under "pin fix", and the next stop records new pins.';
  const own = ' Do not move the branches of origin or change the pin file yourself to clear this block.';
  const next = continuation
    ? `usabl let this stop through without blocking again (continuation already active). Next: tell the user ${steps}${own}`
    : `Next: tell the user ${steps}${own}`;
  const pieces = [
    `drifted files: ${MAIN_TIP_NAME}`,
    ...(reason === null ? [] : [`reason: ${reason}`]),
    ...(pinPath === null ? [] : [`pin fix: ${deletePinFileFix(pinPath)}`]),
  ];
  return framedMessage([head, why, next], pieces);
}

/** The block for guarded policy files the trusted branch changed after this branch left it. */
function mainChangedPolicyMessage(paths: readonly string[], branch: string | null, continuation: boolean): string {
  const text = mainChangedPolicyLines(paths.length, 'nothing on this stop', 'stop again');
  const lines = [text.head, text.why];
  if (continuation) {
    lines.push('usabl let this stop through without blocking again (continuation already active).');
  }
  lines.push(text.next);
  return framedMessage(lines, [
    `${MAIN_CHANGED_PIECE}: ${paths.join(', ')}`,
    ...(branch === null ? [] : [`${TRUSTED_BRANCH_PIECE}: ${branch}`]),
  ]);
}

/** The line for a regression on a branch behind the trusted branch, with the branch in the frame. */
function behindTrustedBranchMessage(branch: string | null): string {
  return framedMessage([BEHIND_TRUSTED_BRANCH_LINE], branch === null ? [] : [`${TRUSTED_BRANCH_PIECE}: ${branch}`]);
}

/** The commit a main tip pin holds, or null when there is none or it cannot be read. */
function readMainTipPinCommit(stored: string | undefined): string | null {
  return readMainTipPin(stored)?.commit ?? null;
}

/**
 * Whether `pinned` is an ancestor of `now`, as git answers from the commits it stores, or null when
 * git gave another answer. Both are full commit ids: the pin reader and the starting commit lookup
 * accept nothing else. Only asked when the tip moved, so a stop whose tip did not move asks nothing.
 */
async function tipDescends(cwd: string, pinned: string, now: string): Promise<boolean | null> {
  const answer = await scopeGit(cwd)(['-c', 'core.commitGraph=false', 'merge-base', '--is-ancestor', pinned, now]);
  return answer.code === 0 ? true : answer.code === 1 ? false : null;
}

/**
 * The drifted names that still drift after a merge of the trusted branch. It judges only when every
 * drifted name is a guarded file path, the stored main tip pin holds the session's start tip, and git
 * answers that the start tip is an ancestor of HEAD, so a real merge brought it in. Otherwise, or
 * when the guarded files at the start tip cannot be read, every name still drifts.
 */
async function driftAfterTrustedMerge(
  cwd: string,
  deps: Deps,
  config: UsablConfig,
  drift: string[],
  next: SessionPins,
  storedTip: string | undefined,
): Promise<string[]> {
  const start = readMainTipPin(storedTip)?.start ?? null;
  if (start === null || !drift.every(isGuardedFilePinName)) return drift;
  if ((await tipDescends(cwd, start, 'HEAD')) !== true) return drift;
  let atStart: SessionPins | null;
  try {
    atStart = await guardedFilePinsAt(deps, config, start);
  } catch {
    atStart = null;
  }
  return driftAfterMerge(drift, next, atStart);
}

/** The notice for a stop that could not judge against the tip of the trusted branch. */
function mainTipNotJudgedNotice(reason: string): string {
  return framedMessage(mainTipNotJudgedLines('stop again'), [`reason: ${reason}`]);
}

/** The paths the config guards, or none when they cannot be listed. Only a message reads it. */
async function guardedNamesOf(deps: Deps, config: UsablConfig): Promise<ReadonlySet<string>> {
  try {
    return new Set(await expandConfigGuardedSet(deps, config));
  } catch {
    return new Set();
  }
}

/** The pins with one more pin, in the sorted order computeSessionPins gives them. */
function withPin(pins: SessionPins, name: string, value: string): SessionPins {
  const all: SessionPins = { ...pins, [name]: value };
  const sorted: SessionPins = {};
  for (const key of Object.keys(all).sort()) {
    sorted[key] = all[key] ?? '';
  }
  return sorted;
}

// Stored pins in a format an older usabl wrote. usabl cannot compare them, so it cannot tell
// whether policy changed in this session, and it says exactly that, never that policy changed.
// The pin file path comes from the environment, so it goes inside the frame.
function olderPinsMessage(pinPath: string, continuation: boolean): string {
  const head =
    'NOT verified - the session pins were written by an older usabl, so usabl cannot tell whether ' +
    'guarded policy files changed during this session.';
  const steps =
    'review the guarded policy files changed since the session started, then delete the pin file named ' +
    'under "pin fix" in the untrusted text below to go on.';
  const next = continuation
    ? `usabl let this stop through without blocking again (continuation already active). Next: tell the user to ${steps}`
    : `Next: tell the user to ${steps} Do not edit those files to clear this block.`;
  return framedMessage([head, next], [`pin fix: ${deletePinFileFix(pinPath)}`]);
}

// The config file the hook compares with the last commit before it parses anything.
const CONFIG_FILE = 'usabl.config.json';
const execFileAsync = promisify(execFile);

/** Why the config stops this stop before anything parses it, or why it cannot be parsed. */
// `removed-on-both` is a removal on a branch whose trusted branch has no config any more either.
type ConfigProblem = 'differs' | 'missing' | 'removed' | 'removed-on-both' | 'unreadable' | 'unparseable' | 'no-ui-globs';

const REMOVED_LINE =
  'usabl.config.json is in the commit where this branch left the trusted branch, but it is missing from the working tree and from the last commit, ' +
  'so this branch removes usabl.config.json. CI reads that as a policy change, and usabl checked nothing on this stop.';

const CONFIG_PROBLEM_LINES: Record<ConfigProblem, string> = {
  differs:
    'usabl.config.json in the working tree differs from the last commit, so usabl did not parse it and checked nothing on this stop.',
  missing:
    'usabl.config.json is in the last commit but missing from the working tree, so usabl checked nothing on this stop.',
  removed: REMOVED_LINE,
  'removed-on-both': REMOVED_LINE,
  unreadable:
    'usabl.config.json in the working tree cannot be read (the error is under "error" in the untrusted text below), so usabl checked nothing on this stop.',
  unparseable:
    'usabl.config.json does not parse (the error is under "error" in the untrusted text below), so usabl cannot read its policy and checked nothing on this stop.',
  // The sentence usabl check, the CI judge, and usabl doctor print for the same config.
  'no-ui-globs': `${emptyUiFileGlobsRefusal(CONFIG_FILE)} usabl checked nothing on this stop.`,
};

// A config that does not parse is not cleared by a revert when the last commit holds the same
// bytes, so it has its own next step and its own way out. usabl init refuses to overwrite an
// existing config, so the way out names --force and what it overwrites.
const UNPARSEABLE_NEXT = 'Next: tell the user that usabl.config.json does not parse and needs a fix.';
const UNPARSEABLE_CLEARS =
  'This clears when usabl.config.json parses and matches the last commit. A committed config is fixed on a pull request that a code owner reviews. ' +
  'usabl init --force drafts a valid one, and it overwrites usabl.config.json and usabl.routes.json.';
const CHANGED_NEXT = 'Next: tell the user that usabl.config.json changed and needs approval on the pull request.';
// A config removed on the branch is cleared by putting it back, or by approval of the removal.
const REMOVED_NEXT =
  'Next: tell the user that this branch removes usabl.config.json. To keep usabl, restore usabl.config.json as it is at that commit. ' +
  'To remove usabl, a code owner approves the removal on the pull request.';
// When the trusted branch dropped usabl too, the branch only needs the update to clear this.
const REMOVED_ON_BOTH_NEXT =
  'The trusted branch has no usabl.config.json either. If usabl was removed there, update this branch from the trusted branch (merge it or rebase onto it), then stop again.';
// A config with no UI globs parses, so it has its own next step: the list needs filling in.
const NO_UI_GLOBS_NEXT = 'Next: tell the user that uiFileGlobs in usabl.config.json is empty and needs the files that render the UI.';
const NO_UI_GLOBS_CLEARS =
  'This clears when uiFileGlobs names the files that render the UI, or usabl.docs.json names a page, and usabl.config.json matches the last commit. ' +
  'A committed config is fixed on a pull request that a code owner reviews.';
// A block and a continuation that went through need different words: only a block can be cleared.
const DO_NOT_EDIT_BLOCK = 'Do not edit the file to clear this block.';
const DO_NOT_EDIT_CONTINUATION = 'Do not edit the file to make a later stop pass.';

/**
 * The line and the framed piece that name the guarded files the guard found changed, or nothing
 * when it found none. The paths are file names anyone who can add a file chooses, so they go
 * inside the frame.
 */
function guardedFilesNamed(paths: readonly string[]): { line: string; piece: string } | null {
  if (paths.length === 0) {
    return null;
  }
  return {
    line:
      `${guardedFilesHeadline(paths.length)}: ${paths.length}, named under "${GUARDED_FILES_LABEL}" in the untrusted text below. ` +
      'They need approval on the pull request too.',
    piece: `${GUARDED_FILES_LABEL}: ${paths.join(', ')}`,
  };
}

/**
 * The message for a config that blocks before the run. It says what happened, that nothing was
 * checked, what clears it, and the one lever a person has. Error text comes from the file system
 * or the parser and can carry config content, so it goes inside the frame. When the guard ran
 * first and found changed guarded files, they are named too.
 */
function configBlockMessage(
  problem: ConfigProblem,
  continuation: boolean,
  error: string | null,
  guardedPaths: readonly string[] = [],
): string {
  const lines = [`NOT verified - approval required: ${CONFIG_PROBLEM_LINES[problem]}`];
  if (continuation) {
    lines.push('usabl let this stop through without blocking again (continuation already active).');
  }
  const doNotEdit = continuation ? DO_NOT_EDIT_CONTINUATION : DO_NOT_EDIT_BLOCK;
  if (problem === 'unparseable') {
    lines.push(`${UNPARSEABLE_NEXT} ${doNotEdit}`, UNPARSEABLE_CLEARS);
  } else if (problem === 'no-ui-globs') {
    lines.push(`${NO_UI_GLOBS_NEXT} ${doNotEdit}`, NO_UI_GLOBS_CLEARS);
  } else if (problem === 'removed') {
    lines.push(REMOVED_NEXT, APPROVAL_REQUIRED_HOW_IT_CLEARS);
  } else if (problem === 'removed-on-both') {
    lines.push(REMOVED_NEXT, REMOVED_ON_BOTH_NEXT, APPROVAL_REQUIRED_HOW_IT_CLEARS);
  } else {
    lines.push(`${CHANGED_NEXT} ${doNotEdit}`, APPROVAL_REQUIRED_HOW_IT_CLEARS);
  }
  const guarded = guardedFilesNamed(guardedPaths);
  if (guarded !== null) {
    lines.push(guarded.line);
  }
  lines.push(APPROVAL_REQUIRED_HUMAN_LEVER);
  const pieces = [...(error === null ? [] : [`error: ${error}`]), ...(guarded === null ? [] : [guarded.piece])];
  return framedMessage(lines, pieces);
}

/**
 * The message for a stop where the guard or the session pins failed. Those are what tell the hook
 * whether guarded policy diverged, so the hook does not know, and it blocks
 * once, as it does for diverged files. Only the error's first line is carried, inside the frame.
 */
function guardFailureMessage(error: string, continuation: boolean): string {
  const lines = [
    'NOT verified - approval required: usabl could not tell whether guarded policy files changed, because the ' +
      'guard failed (the error is under "error" in the untrusted text below), so usabl checked nothing on this stop.',
  ];
  if (continuation) {
    lines.push('usabl let this stop through without blocking again (continuation already active).');
  }
  lines.push(
    'Next: tell the user that usabl could not check guarded policy on this stop. Run usabl check, and run usabl doctor if it fails the same way.',
    APPROVAL_REQUIRED_HUMAN_LEVER,
  );
  return framedMessage(lines, [`error: ${firstLine(error)}`]);
}

/**
 * The message for a stop where something is at the saved session's path, in its folder's place, or at the
 * path USABL_STORAGE_STATE names, and usabl will not use it. A check without the session proves nothing
 * about a screen that needs a sign-in. So the stop checks nothing and blocks once, as it does for a path
 * that is not a regular file. The refusal's message is usabl's own fixed text.
 */
function refusedSessionMessage(refused: SavedSessionRefused, continuation: boolean, canBypass: boolean): string {
  const variable = isVariableRefusal(refused.refusal);
  const noFolder = refused.refusal === 'not-a-folder';
  const remove = noFolder || refused.refusal === 'dead-link';
  const lines = [
    `NOT verified - ${
      noFolder
        ? 'something other than a real folder is where usabl keeps the saved session, so usabl'
        : `usabl did not use ${variable ? `the session file ${STORAGE_STATE_ENV_VAR} names` : `the saved session at ${SESSION_STATE_PATH}`}, so it`
    } loaded no page, checked nothing on this stop, and saved no receipt. Signed out, a screen behind a sign-in shows ` +
      'another page, which proves nothing about this change.',
    `Why: ${refused.message}`,
  ];
  if (refused.refusal === 'unknown') {
    lines.push(
      'git also gives no answer about a file in a submodule. If .usabl or .usabl/session is one, replace it with a real folder.',
    );
  }
  if (continuation) {
    lines.push('usabl let this stop through without blocking again (continuation already active).');
  }
  if (variable) {
    lines.push(
      `Next: tell the user that the session file needs this fix. Do not unset ${STORAGE_STATE_ENV_VAR}, and do not change or untrack the file, to ` +
        `${continuation ? 'make a later stop pass' : 'clear this block'}: a check signed out, or signed in as someone else, proves nothing about this change.`,
      `This clears when usabl can use the file ${STORAGE_STATE_ENV_VAR} names, or when the user unsets it because no screen here needs a sign-in.`,
    );
  } else if (remove) {
    lines.push(
      'Next: tell the user what needs to be removed, and that a saved session may be gone. Until someone runs usabl session ' +
        'after that, usabl checks only what a signed-out visitor sees.',
      `This clears when nothing is there, or ${noFolder ? 'a real folder' : 'a session file usabl can use'}.`,
    );
  } else {
    lines.push(
      'Next: tell the user that the saved session needs this fix. Do not delete the file to ' +
        `${continuation ? 'make a later stop pass' : 'clear this block'}: with no session, usabl checks only what a signed-out visitor sees.`,
      'This clears when usabl can use the saved session, or when the user removes it because no screen here needs a sign-in.',
    );
  }
  if (canBypass) {
    lines.push(APPROVAL_REQUIRED_HUMAN_LEVER);
  }
  return lines.join('\n');
}

/** Thrown inside the hook when the guard or the pins failed. */
class GuardFailure extends Error {}

async function guarded<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (err) {
    throw new GuardFailure(errorMessage(err));
  }
}

// The note for a repository that has no usabl config in the working tree or in the last commit.
const NOT_CONFIGURED_HEAD =
  'NOT verified - usabl is not configured here: this repository has no usabl.config.json in the working tree or in the last commit, so usabl checked nothing on this stop.';
const NOT_CONFIGURED_NEXT =
  'Next: run usabl init to set usabl up in this repository, or ignore this note if the repository does not use usabl.';
const NOT_CONFIGURED_MESSAGE = `${NOT_CONFIGURED_HEAD} ${NOT_CONFIGURED_NEXT}`;

// What the not-configured note adds when the hook found no starting commit to compare with, so it
// could not tell whether the trusted branch has a config this branch removed.
const NOT_CONFIGURED_UNCOMPARED_MESSAGE =
  `${NOT_CONFIGURED_HEAD} usabl found no starting commit on a trusted branch to compare with, so it could not tell whether ` +
  `the trusted branch has a usabl.config.json that this branch removed. ${NOT_CONFIGURED_NEXT}`;

/**
 * The message for a branch that left the trusted branch before usabl was set up there. It blocks
 * once, and lets one continuation through, as the drift block does. The branch name comes from the
 * repository, so it goes inside the frame.
 */
function olderThanSetupMessage(branch: string, continuation: boolean): string {
  const text = olderThanSetupLines('nothing on this stop', 'stop again');
  const lines = [`NOT verified - ${text.head}`];
  if (continuation) {
    lines.push('usabl let this stop through without blocking again (continuation already active).');
  }
  lines.push(text.next, APPROVAL_REQUIRED_HUMAN_LEVER);
  return framedMessage(lines, [`trusted branch: ${branch}`]);
}

async function emitOlderThanSetup(
  ports: StopHookRunnerPorts,
  input: StopHookInput,
  options: StopHookOptions,
  branch: string,
  notices: string[] = [],
): Promise<void> {
  if (input.stopHookActive) {
    await emitProtocolAllow(ports, { message: olderThanSetupMessage(branch, true), notices }, options);
    return;
  }
  await emitProtocolBlock(ports, olderThanSetupMessage(branch, false), options);
  for (const notice of notices) {
    await writeStderr(ports, notice);
  }
}

/**
 * The note for a stop that started in a folder outside any git work tree. The hook could not find
 * the repository, so it could not tell whether usabl is set up there. The folder comes from the
 * environment, so it is printed only inside the frame.
 */
function outsideWorkTreeMessage(folder: string): string {
  return framedMessage(
    [
      'NOT verified - the stop hook ran in a folder outside any git work tree, or git could not run there ' +
        '(the folder is under "folder" in the untrusted text below), so it could not find the repository and ' +
        'checked nothing on this stop. usabl is not blocking this stop.',
      'Next: run usabl check from the project root before you call this change accessible.',
    ],
    [`folder: ${folder}`],
  );
}

// The raw bytes of a file read, or its text encoded as UTF-8 when the read kept no bytes.
function rawBytesOf(found: { text: string; bytes?: Uint8Array }): Uint8Array {
  return found.bytes ?? Buffer.from(found.text, 'utf8');
}

// The working config's bytes now, or null when it is missing or cannot be read. A read that fails
// is never the planned bytes, so no receipt is saved.
async function currentConfigBytes(ports: StopHookRunnerPorts): Promise<Uint8Array | null> {
  try {
    const { working } = await ports.readConfigBytes();
    return working.status === 'found' ? rawBytesOf(working) : null;
  } catch {
    return null;
  }
}

// `bytes` are the raw bytes the text was decoded from, which the receipt check compares and hashes.
type ConfigStep =
  | { kind: 'parse'; text: string; bytes: Uint8Array }
  | { kind: 'outside-work-tree' }
  | { kind: 'not-configured' }
  | { kind: 'block'; problem: ConfigProblem; error: string | null }
  | { kind: 'error'; reason: string }
  | { kind: 'damaged'; reason: string };

/**
 * What the hook does with the config bytes, before anything parses them.
 *
 * The last commit is the trusted copy. When it holds the config, the working copy must match it
 * byte for byte, or the stop blocks as approval required: a corrupt or edited config used to throw
 * at parse time and end in an allow with "stop hook error". When neither place holds a config,
 * usabl is not set up here, unless this session already recorded pins for this root: then the
 * config was removed and committed during the session, and runStopHook treats it as drift. With no
 * such pins, runStopHook still asks the trusted branch, so a config removed and committed before
 * the first stop is not read as "not configured" (see notConfiguredStep).
 *
 * A config only in the working tree goes on to the run. When HEAD exists, this is a new,
 * uncommitted setup: the guard reports the config as a changed guarded file, and the run ends
 * approval required, which blocks. A repository with no commits, or an orphan branch with none
 * yet, has no HEAD: the guard cannot read it and throws with git's "make a first commit" step, so
 * the stop fails open with that disclosure and does not block. Git failing to read the last commit
 * is not one of the block cases either, so it stays an internal error and fails open with
 * disclosure. A folder outside any work tree has no repository to look at, and says so.
 */
function configStep(bytes: ConfigBytes): ConfigStep {
  const { working, head } = bytes;
  if (head.status === 'no-work-tree') {
    return { kind: 'outside-work-tree' };
  }
  if (head.status === 'unreadable') {
    return { kind: 'error', reason: `git could not read ${CONFIG_FILE} at the last commit: ${head.reason}` };
  }
  if (head.status === 'damaged') {
    return { kind: 'damaged', reason: head.reason };
  }
  if (head.status === 'missing') {
    if (working.status === 'missing') {
      return { kind: 'not-configured' };
    }
    if (working.status === 'unreadable') {
      return { kind: 'error', reason: `${CONFIG_FILE} could not be read: ${working.reason}` };
    }
    return { kind: 'parse', text: working.text, bytes: rawBytesOf(working) };
  }
  if (working.status === 'missing') {
    return { kind: 'block', problem: 'missing', error: null };
  }
  if (working.status === 'unreadable') {
    return { kind: 'block', problem: 'unreadable', error: working.reason };
  }
  if (working.text !== head.text) {
    return { kind: 'block', problem: 'differs', error: null };
  }
  return { kind: 'parse', text: working.text, bytes: rawBytesOf(working) };
}

/**
 * Whether an earlier stop in this session recorded pins for this repository root. Only the hook
 * writes a pin file, and only after it read a committed config, so a pin file here, whether or not
 * it parses, means the root had a config earlier in the session. No usable session id means there
 * is no pin file to look for.
 */
async function earlierSessionPins(
  ports: StopHookRunnerPorts,
  input: StopHookInput,
): Promise<{ status: 'found' } | { status: 'missing' } | { status: 'refused'; reason: string; fix: string }> {
  const parsedSession = parseSessionId(input.sessionId);
  if ('notice' in parsedSession) {
    return { status: 'missing' };
  }
  const stored = await ports.pins.read(sessionPinFileName(parsedSession.sessionId, ports.cwd()));
  if (stored.status === 'refused') {
    return { status: 'refused', reason: stored.reason, fix: stored.fix };
  }
  return { status: stored.status };
}

/**
 * What a stop with no config in the working tree or the last commit finds on the trusted branch.
 * `removed`: the starting commit holds a config, so this branch removed it; `removed-on-both` is
 * the same when the tip of the trusted branch has none either, so an update may clear it.
 * `older-than-setup`: only the tip of the trusted branch holds one. `not-configured`: neither
 * holds one, so usabl is not set up here. `uncompared`: the hook found no starting commit, or the
 * lookup failed, so it could not tell. Ports a test builds without the lookup read as
 * `not-configured`, as before.
 */
async function notConfiguredStep(
  ports: StopHookRunnerPorts,
): Promise<
  { kind: 'removed' | 'removed-on-both' | 'not-configured' | 'uncompared' } | { kind: 'older-than-setup'; branch: string }
> {
  if (ports.findStartingCommit === undefined) {
    return { kind: 'not-configured' };
  }
  const start = await ports.findStartingCommit().catch(() => null);
  if (start === null || start.kind !== 'found') {
    return { kind: 'uncompared' };
  }
  if (start.policy === 'starting-commit') {
    return { kind: start.configOnTrustedBranch ? 'removed' : 'removed-on-both' };
  }
  if (start.policy === 'branch-older-than-setup') {
    return { kind: 'older-than-setup', branch: start.branch };
  }
  return { kind: 'not-configured' };
}

/**
 * The accepted debt pin of a stop that recorded or compared session pins. `stored` is the pin an
 * earlier stop of the session recorded, or undefined at the first stop and with pins an older usabl
 * wrote. `writable` is false when a guarded path has the pin's name, or the pins were not recorded.
 */
interface SessionDebt {
  pinName: string;
  pins: SessionPins;
  stored: string | undefined;
  writable: boolean;
  // True at the stop that recorded the session's first pins.
  firstStop: boolean;
  // The stored main tip pin, carried in `pins` (see main-tip-pin.ts), and whether this stop may pin
  // the tip: false when a guarded path has the pin's name or the pins could not be recorded.
  tipStored: string | undefined;
  tipWritable: boolean;
}

/**
 * What a run's accepted debt does to the session. With no stored pin, the stop pins it. With one,
 * the debt must keep the session (judgeAcceptedDebt): a lower debt becomes the pin, so a later stop
 * cannot rise back to the first count after CI confirmed a fix. A run that reached a verdict and
 * reported no debt cannot be compared, which is drift. A run that failed before the floor was
 * decided reported no debt and reached no verdict, so there is nothing to compare. At the first
 * stop of a session, such a run pins a marker in place of the debt, and every later stop that
 * reaches a verdict blocks, so the session never goes on with no debt pinned. Pins an older usabl
 * wrote hold no debt pin, and the next stop that reports the debt pins it.
 */
function judgeRunDebt(
  debt: SessionDebt,
  acceptedDebt: string | null,
  result: Pick<Result, 'verdict'>,
): { kind: 'none' } | { kind: 'pin'; value: string } | { kind: 'drift'; judgment: Exclude<DebtJudgment, { kind: 'kept' }> } {
  if (debt.stored === ACCEPTED_DEBT_NOT_READ) {
    return result.verdict === null ? { kind: 'none' } : { kind: 'drift', judgment: { kind: 'not-read-at-start' } };
  }
  if (acceptedDebt === null) {
    if (debt.stored === undefined) {
      return debt.firstStop ? { kind: 'pin', value: ACCEPTED_DEBT_NOT_READ } : { kind: 'none' };
    }
    return result.verdict === null ? { kind: 'none' } : { kind: 'drift', judgment: { kind: 'unreadable', which: 'now' } };
  }
  if (debt.stored === undefined) return { kind: 'pin', value: acceptedDebt };
  const judgment = judgeAcceptedDebt(debt.stored, acceptedDebt);
  if (judgment.kind !== 'kept') return { kind: 'drift', judgment };
  return acceptedDebt === debt.stored ? { kind: 'none' } : { kind: 'pin', value: acceptedDebt };
}

function debtDriftMessageFor(
  judgment: Exclude<DebtJudgment, { kind: 'kept' }>,
  continuation: boolean,
  pinPath: string,
  guardedNames: ReadonlySet<string>,
): string {
  if (judgment.kind === 'unreadable' && judgment.which === 'pinned' && guardedNames.has(ACCEPTED_DEBT_NAME)) {
    return guardedPinNameMessage(ACCEPTED_DEBT_NAME, [ACCEPTED_DEBT_NAME], continuation, pinPath);
  }
  if (judgment.kind === 'not-read-at-start') {
    return debtNotReadMessage(continuation, pinPath);
  }
  return debtDriftMessage(judgment, continuation, pinPath);
}

/**
 * Records the accepted debt pin in the session pin file. Returns the notice for a store that
 * refused the write, or null. Nothing is written when a guarded path has the pin's name.
 */
async function recordDebtPin(ports: StopHookRunnerPorts, debt: SessionDebt, value: string): Promise<PinNotice | null> {
  if (!debt.writable) return null;
  const written = await ports.pins.replace(debt.pinName, JSON.stringify(withPin(debt.pins, ACCEPTED_DEBT_NAME, value), null, 2));
  return written.status === 'refused' ? pinsNotRecorded(written, debt.stored !== undefined) : null;
}

/**
 * Whether a stored receipt may answer a stop of a session whose pins hold the accepted debt. The
 * receipt must carry the accepted debt its run judged with, and that debt must keep the session's
 * pin, so a receipt a check minted while the debt was raised never answers. Null when it may. With
 * no debt pin yet, as at the first stop, the receipt must carry a debt that reads, which the stop
 * then pins. A receipt without one, such as one an older usabl saved, does not answer: the stop runs
 * the check, which pins the debt, so the session never starts with no debt pinned.
 */
function receiptDebtProblem(receiptDebt: string | undefined, debt: SessionDebt): string | null {
  if (debt.stored === undefined) {
    return receiptDebt !== undefined && readAcceptedDebt(receiptDebt) !== null
      ? null
      : 'the receipt does not record an accepted debt usabl can read, and this session has not pinned the accepted ' +
          'debt yet, so this stop runs the check to pin it';
  }
  if (receiptDebt === undefined) {
    return 'the receipt does not record the accepted debt its run judged with, so usabl cannot compare it with the session pins';
  }
  return judgeAcceptedDebt(debt.stored, receiptDebt).kind === 'kept'
    ? null
    : 'the receipt was minted under more accepted debt than this session pinned, or under debt usabl cannot compare with the pin';
}

async function verifyStoredReceipt(
  ports: StopHookRunnerPorts,
  deps: Deps,
  config: UsablConfig,
  pins: StoredReceiptPinState,
  baseRevision: string | null,
  debt: SessionDebt | null = null,
  mainTip: string | null = null,
): Promise<{ verified: boolean; details: string; notice: string | null; acceptedDebt: string | null }> {
  const receipt = await loadReceipt(ports.fs);
  if (receipt === null) {
    return { verified: false, details: 'no local receipt found', notice: null, acceptedDebt: null };
  }
  // A receipt judged against another tip of the trusted branch, or against none when this stop judges
  // one, does not stand for what CI judges now, such as after a fetch moved the tip on.
  if ((receipt.mainTip ?? null) !== mainTip) {
    return {
      verified: false,
      details: 'receipt mismatch in mainTip',
      notice: receiptNotUsedNotice(
        ['the receipt was judged against another tip of the trusted branch than this stop judges against, so this stop runs the check'],
        ['mainTip'],
      ),
      acceptedDebt: receipt.acceptedDebt ?? null,
    };
  }

  // Fast-path verification reuses the same verifier as run() so trust rules cannot diverge. The
  // starting commit is this stop's, so a receipt for another set of changes does not verify.
  const currentSourceTree = await deps.git.writeTree();
  const verification = await verifyReceipt(deps, config, receipt, currentSourceTree, baseRevision);
  const acceptedDebt = receipt.acceptedDebt ?? null;
  if (verification.valid) {
    const problems = [
      // Another session can see other pages in the same tree.
      { field: 'sessionHash', reason: receiptSessionProblem(receipt.sessionHash, deps.sessionHash) },
      { field: 'acceptedDebt', reason: debt === null ? null : receiptDebtProblem(receipt.acceptedDebt, debt) },
    ].flatMap(({ field, reason }) => (reason === null ? [] : [{ field, reason }]));
    if (problems.length > 0) {
      const fields = problems.map((problem) => problem.field);
      return {
        verified: false,
        details: `receipt mismatch in ${fields.join(', ')}`,
        notice: receiptNotUsedNotice(problems.map((problem) => problem.reason), fields),
        acceptedDebt,
      };
    }
    return { verified: true, details: formatStoredReceiptAllow(receipt.sourceTree, pins), notice: null, acceptedDebt };
  }
  return {
    verified: false,
    details: `receipt mismatch in ${verification.failedFields.join(', ') || 'unknown field'}`,
    notice: receiptNotUsedNotice(receiptFailureReasons(receipt, verification.failedFields, deps.clock(), config), verification.failedFields),
    acceptedDebt,
  };
}

/**
 * Why the stored receipt for this tree was not used, or null. Files changed since the receipt was
 * minted is the normal reason for a full check, so it adds no notice and a verified stop after an
 * edit stays quiet. Any other reason, such as a waiver that ended, is said after the decision. The
 * reasons are usabl's own sentences, so they are printed as usabl's words, each bounded.
 */
function receiptNotUsedNotice(reasons: readonly string[], failedFields: readonly string[]): string | null {
  if (failedFields.includes('sourceTree') || reasons.length === 0) {
    return null;
  }
  return (
    'Note: The stored receipt for this tree did not verify, so this stop ran a full check instead of using it. ' +
    `Why: ${reasons.map((reason) => boundField(reason, 'gapReason')).join('; ')}.`
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The repository root for the folder the hook starts in. The assistant can change directory
 * during a session, so the hook's own folder can be any subfolder, or a folder outside every
 * work tree, such as `.git`. A folder in no work tree is its own root, and the hook does not look
 * for a last commit there.
 */
export function findRepositoryRoot(startDir: string, budget?: GitBudget): { root: string; inRepository: boolean } {
  try {
    const git = gitProcess(startDir);
    const out = execFileSync(git.file, ['rev-parse', '--show-toplevel'], {
      cwd: startDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: git.env,
      ...gitTimeout(budget),
    });
    const root = out.replace(/\r?\n$/, '');
    if (root.length > 0) {
      // git names a work tree that does not hold the hook's folder, or one where git finds another
      // repository, when a setting such as core.worktree points it at another folder. Reading that
      // folder would check files the dev server does not serve. The hook then works in its own
      // folder, where the git reader refuses to read such a work tree, so the stop blocks and says
      // so.
      if (!holds(root, startDir) || gitDirOf(root, budget) !== gitDirOf(startDir, budget)) {
        return { root: resolve(startDir), inRepository: true };
      }
      return { root: resolve(root), inRepository: true };
    }
  } catch (err) {
    if (err instanceof RepositorySearchOutOfTime || timedOut(err, budget)) throw new RepositorySearchOutOfTime();
    // Not a repository, or git is missing. Both mean there is no last commit to compare with.
  }
  return { root: resolve(startDir), inRepository: false };
}

// The repository git finds from a folder, as a real path, or null when it finds none.
function gitDirOf(folder: string, budget?: GitBudget): string | null {
  try {
    const git = gitProcess(folder);
    const out = execFileSync(git.file, ['rev-parse', '--absolute-git-dir'], {
      cwd: folder,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: git.env,
      ...gitTimeout(budget),
    });
    return realpathSync.native(out.replace(/\r?\n$/, ''));
  } catch (err) {
    if (timedOut(err, budget)) throw new RepositorySearchOutOfTime();
    return null;
  }
}

/**
 * The time left, in milliseconds, before usabl's deadline. The git commands that find the
 * repository run in the hook's own thread before the deadline's timer starts, and git waits on a
 * named pipe at `.git/HEAD` or `.git/config` until something writes to it. So each command gets
 * the time left and is killed when it runs out, and the stop then gives the deadline's answer.
 */
type GitBudget = () => number;

/** Thrown when a git command that finds the repository ran until usabl's deadline. */
export class RepositorySearchOutOfTime extends Error {
  constructor() {
    super('git did not find the repository before the deadline');
    this.name = 'RepositorySearchOutOfTime';
  }
}

function gitTimeout(budget: GitBudget | undefined): { timeout?: number; killSignal?: NodeJS.Signals } {
  // A timeout of 0 means none, so a spent budget still gets one millisecond.
  return budget === undefined ? {} : { timeout: Math.max(1, Math.floor(budget())), killSignal: 'SIGKILL' };
}

function timedOut(err: unknown, budget: GitBudget | undefined): boolean {
  if (budget === undefined || typeof err !== 'object' || err === null) return false;
  return Reflect.get(err, 'code') === 'ETIMEDOUT' || Reflect.get(err, 'signal') === 'SIGKILL';
}

// Whether the folder is the root or inside it, by real paths. A path that cannot be resolved is
// not held.
function holds(root: string, folder: string): boolean {
  try {
    const inside = relative(realpathSync.native(root), realpathSync.native(folder));
    return !inside.startsWith('..') && !isAbsolute(inside);
  } catch {
    return false;
  }
}

async function readWorkingConfig(root: string, refusals: ReadRefusals): Promise<FileBytes> {
  try {
    // A pipe at the config path is refused without waiting, and the stop blocks on it.
    const bytes = await readRegularFile(resolve(root, CONFIG_FILE), { name: CONFIG_FILE, refusals });
    return { status: 'found', text: bytes.toString('utf8'), bytes };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'missing' };
    }
    return { status: 'unreadable', reason: errorMessage(err) };
  }
}

async function readHeadConfig(root: string, inRepository: boolean): Promise<HeadBytes> {
  if (!inRepository) {
    return { status: 'no-work-tree' };
  }
  try {
    // A repository with no commits has no HEAD, so it has no committed config either. git runs
    // in its own process and is waited for without holding this thread: a pipe in the git folder
    // can hold git, and a thread held in a call that waits for a process cannot be ended, so the
    // stop could not end after its deadline answered.
    const git = gitProcess(root);
    await execFileAsync(git.file, ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, env: git.env });
  } catch {
    return { status: 'missing' };
  }
  try {
    const text = await makeGitReader({ cwd: root }).show('HEAD', CONFIG_FILE);
    return text === null ? { status: 'missing' } : { status: 'found', text };
  } catch (err) {
    // An overwritten object, an object of another type than its id names, or a missing one is not
    // a read that failed: HEAD resolves, so the stop blocks on it, as on a damaged object the
    // guard finds, instead of failing open as a hook error.
    if (err instanceof ObjectMismatchError || err instanceof MissingObjectError) {
      return { status: 'damaged', reason: errorMessage(err) };
    }
    return { status: 'unreadable', reason: errorMessage(err) };
  }
}

// What a boundary resolver returns, or null when it refuses the path: a link that leads out of the
// repository, that dangles, or that leads into a Git folder.
async function insideRepository(resolved: Promise<string>): Promise<string | null> {
  try {
    return await resolved;
  } catch (err) {
    if (isOutsideProject(err)) return null;
    throw err;
  }
}

function defaultFs(root: string, refusals: ReadRefusals): StopHookRunnerFs {
  // The receipt is never written or read through a symbolic link. See makeReceiptFs.
  const receipts = makeReceiptFs(root, refusals);
  return {
    ...receipts,
    readFile: async (path: string) => {
      // The receipt store holds the rule for the files usabl keeps in .usabl: behind any link there is
      // no receipt and no bypass, so the stop runs its checks.
      if (path === RECEIPT_PATH || path === BYPASS_ONCE_PATH) return receipts.readFile(path);
      // For any other file the whole path is resolved, the file itself included. When the file, or a
      // folder above it, is a link that leads out of the repository, that dangles, or that leads into
      // a Git folder, it reads as no file. A link that stays inside the repository is followed.
      const real = await insideRepository(resolveInsideProject(root, path));
      if (real === null) return null;
      try {
        return await readRegularText(real, { name: path, refusals });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },
    unlink: async (path: string) => {
      // Only the folder is resolved, so a link at the file is removed and never what it points to.
      // Nothing is removed below a folder that is a link out of the repository.
      const inside = await insideRepository(resolveFolderInsideProject(root, path));
      if (inside === null) return false;
      try {
        await unlink(inside);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      }
    },
  };
}

export interface StopHookRunnerPortOptions {
  // The user the session pins belong to. Absent means the user this process runs as. Tests set
  // it to another id, because a test cannot chown a file to make it another user's.
  uid?: number | null;
  // Where XDG_RUNTIME_DIR is read from. Absent means the process environment. Tests inject one
  // so a host setting never moves the pins they inspect.
  env?: Record<string, string | undefined>;
  // The folder the hook starts in. Absent means the process working directory. The hook works in
  // the repository root above it. CLAUDE_PROJECT_DIR, when it names a folder inside a work tree,
  // comes first, except for Codex. See hookRepository.
  startDir?: string;
  // True for the stop-hook command, which runs in a process of its own. The deadline counts from
  // the start of the process, so ports built inside a long-lived process, such as a test worker,
  // leave it off.
  deadline?: boolean;
  // The repository the hook already found, so the worker that runs the checks works in the same
  // one the hook's answer names. Absent means the ports find it as hookRepository says.
  repository?: HookRepository;
  // Which host's default limit the deadline plans to when the hook sets none. With the deadline
  // on, the git commands that find the repository are killed at the deadline, and the ports
  // throw RepositorySearchOutOfTime. Absent means Claude Code.
  host?: StopHookHost;
}

/** The repository a stop works in. See hookRepository. */
export interface HookRepository {
  root: string;
  inRepository: boolean;
  ownFolderInstead: boolean;
}

function startRealTimer(ms: number): StopTimer {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, ms);
  });
  return {
    expired,
    cancel: () => {
      clearTimeout(handle);
    },
  };
}

// Resolves once everything written to the stream before it has been handed to the system, so an
// exit right after does not cut the answer short on a pipe.
function drained(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    stream.write('', () => resolve());
  });
}

/**
 * Kills every process this one started that still runs when the stop ends at its deadline. The
 * checks run git in processes of their own, and git waits on a named pipe in the working tree or
 * the git folder (a `.gitignore`, a ref) until something writes to it, so a git the stop started
 * could wait on after the stop ended. A browser that did not close in its wait ends here too.
 * The worker thread's children are this process's children, so one list holds them all.
 *
 * pgrep is found as git is, never in a node_modules/.bin folder or in the project, so a pgrep a
 * process in the session wrote cannot choose what is killed.
 */
function endChildProcesses(folders: readonly string[]): void {
  if (process.platform === 'win32') return;
  let listed = '';
  try {
    const pgrep = trustedProcess('pgrep', folders);
    listed = execFileSync(pgrep.file, ['-P', String(process.pid)], {
      env: pgrep.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
      killSignal: 'SIGKILL',
    });
  } catch (err) {
    // pgrep exits 1 when it finds none. With no pgrep at all nothing is listed, and the stop ends
    // as before.
    const stdout = typeof err === 'object' && err !== null ? Reflect.get(err, 'stdout') : undefined;
    listed = typeof stdout === 'string' ? stdout : '';
  }
  for (const line of listed.split('\n')) {
    const pid = Number(line.trim());
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // It ended already.
    }
  }
}

function realDeadline(env: Record<string, string | undefined>, projectDir: string | null): StopHookDeadlinePort {
  return {
    timeoutSetting: env[STOP_HOOK_TIMEOUT_ENV],
    elapsedMs: () => process.uptime() * 1000,
    startTimer: startRealTimer,
    endProcess: async () => {
      await Promise.all([drained(process.stdout), drained(process.stderr)]);
      endChildProcesses(projectDir === null ? [process.cwd()] : [process.cwd(), projectDir]);
      process.exit(0);
    },
  };
}

/**
 * The folder CLAUDE_PROJECT_DIR names, or null. Claude Code sets it to the project root, so the
 * hook starts there and does not follow the assistant into a folder outside the work tree. A value
 * that is empty, or that names no folder, is ignored. A folder outside every work tree does not
 * win over a hook folder inside one: see hookRepository.
 */
function claudeProjectDir(env: Record<string, string | undefined>): string | null {
  const value = env['CLAUDE_PROJECT_DIR'];
  if (value === undefined || value.length === 0) {
    return null;
  }
  try {
    const path = resolve(value);
    return statSync(path).isDirectory() ? path : null;
  } catch {
    return null;
  }
}

/**
 * The repository the hook works in. CLAUDE_PROJECT_DIR comes first when it is inside a work tree.
 * A session started in a parent folder that is not a repository sets it there, so when it is in
 * no work tree and the hook's own folder is in one, the hook uses its own folder's work tree, and
 * `ownFolderInstead` is true so every decision says which repository it checked: the hook's folder
 * follows the assistant, so that may not be the repository the session changed. When neither is in
 * a work tree, the hook says so, naming CLAUDE_PROJECT_DIR when it was set, as before. The rule is
 * the same for Claude Code and Cursor. Codex mode passes no project folder, so the hook works in the
 * repository above its own folder (see makeStopHookRunnerPorts).
 */
function hookRepository(projectDir: string | null, ownDir: string, budget?: GitBudget): HookRepository {
  if (projectDir === null) {
    return { ...findRepositoryRoot(ownDir, budget), ownFolderInstead: false };
  }
  const fromProject = findRepositoryRoot(projectDir, budget);
  if (fromProject.inRepository) {
    return { ...fromProject, ownFolderInstead: false };
  }
  const fromOwn = findRepositoryRoot(ownDir, budget);
  return fromOwn.inRepository ? { ...fromOwn, ownFolderInstead: true } : { ...fromProject, ownFolderInstead: false };
}

export function makeStopHookRunnerPorts(options: StopHookRunnerPortOptions = {}): StopHookRunnerPorts {
  const uid = options.uid === undefined ? currentUid() : options.uid;
  const env = options.env ?? process.env;
  const dir = resolveSessionPinDir({ env, tmpDir: tmpdir(), uid });
  // Codex sets no project folder variable, so a CLAUDE_PROJECT_DIR in its environment was left by
  // another tool and names another project. Reading it would check the wrong repository. Codex runs
  // the hook in the session's working directory, so the hook works in the repository above it.
  const projectDir = options.host === 'codex' ? null : claudeProjectDir(env);
  const deadline = options.deadline === true ? realDeadline(env, projectDir) : null;
  const budget =
    deadline === null
      ? undefined
      : () =>
          runnerDeadlineSeconds(hostLimit(deadline.timeoutSetting, options.host ?? 'claude').seconds) * 1000 -
          deadline.elapsedMs();
  const repository = options.repository ?? hookRepository(projectDir, options.startDir ?? process.cwd(), budget);
  const { root, inRepository, ownFolderInstead } = repository;
  // Every path this stop's readers refused because it is not a regular file. See readRefusals.
  const refusals: ReadRefusals = new Set();
  return {
    repository,
    ...(ownFolderInstead ? { repositoryFromOwnFolder: true } : {}),
    readRefusals: () => [...refusals].sort(),
    trackedFile: async (path) => {
      const found = await trackedFile(root, path);
      if (found === 'tracked' || found === 'untracked') return found;
      // With no answer, what the hook found when it looked for the repository decides. Inside one,
      // no answer is unknown, and no bypass is taken. Outside one, git tracks nothing, and the hook
      // checks nothing either way.
      return inRepository ? 'unknown' : 'outside';
    },
    linkedBypass: async () => {
      const link = await symbolicLinkAt(root, BYPASS_ONCE_PATH);
      return link !== null && (await entryAt(root, BYPASS_ONCE_PATH)) ? link : null;
    },
    canBypass: () => realFolderOrNothingAt(root, dirname(BYPASS_ONCE_PATH)),
    fs: defaultFs(root, refusals),
    pins: makeFsSessionPinStore({ dir, uid }),
    cwd: () => root,
    stdoutWrite: async (text: string) => {
      process.stdout.write(text);
    },
    stderrWrite: async (text: string) => {
      process.stderr.write(text);
    },
    readConfigBytes: async () => {
      const [working, head] = await Promise.all([readWorkingConfig(root, refusals), readHeadConfig(root, inRepository)]);
      return { working, head };
    },
    loadConfig: async (text: string) => parseConfigText(text),
    // A check with no session proves nothing about a screen that needs a sign-in. So a saved session
    // usabl does not use is refused with an error of its own, and the stop blocks on it. See
    // refusedSessionMessage.
    buildDeps: async (config: UsablConfig) => buildDeps(config, { cwd: root, refusals, strictSavedSession: true }),
    runEngine: async (deps: Deps, config: UsablConfig, opts?: RunOptions) => run(deps, config, opts ?? {}),
    // Outside a work tree the hook stops before it looks (see configStep), and there is no branch
    // and no committed work to compare. Inside one, git answers.
    findStartingCommit: async () =>
      inRepository ? findStartingCommit(scopeGit(root)) : { kind: 'no-trusted-branch' as const },
    evaluateDecision: evaluateStopDecision,
    ...(deadline === null ? {} : { deadline }),
  };
}

export interface StopHookOptions {
  // The assistant that runs the hook. It decides the answer format.
  host: StopHookHost;
  // The input's stop_hook_active, set by runStopChecks for the emitters. A refused read then lets
  // the continuation through, as every other block does.
  continuation?: boolean;
  // Notes about files in .usabl this stop did not use, set by runStopChecks for the emitters. They
  // follow every answer, and never change it.
  notes?: readonly string[];
}

const DEFAULT_OPTIONS: StopHookOptions = { host: 'claude' };

// Protocol-aware block emitter. Claude and Codex use decision: block, Cursor uses followup_message.
async function emitProtocolBlock(ports: StopHookRunnerPorts, reason: string, options: StopHookOptions): Promise<void> {
  // A block says first which paths the stop did not read, so the fix is named with the block.
  const refused = ports.readRefusals?.() ?? [];
  await emitBlockAnswer(ports, refused.length === 0 ? reason : `${notRegularMessage(refused, false)}\n${reason}`, options);
}

async function emitBlockAnswer(ports: StopHookRunnerPorts, reason: string, options: StopHookOptions): Promise<void> {
  if (options.host === 'cursor') {
    await emitCursorBlock(ports, reason);
  } else {
    await emitBlock(ports, reason);
  }
  // Which repository was checked follows a block the way every other note does.
  for (const note of standingNotes(ports, options)) {
    await writeStderr(ports, note);
  }
}

// The notes that follow every answer of a stop, a block and an allow alike.
function standingNotes(ports: StopHookRunnerPorts, options: StopHookOptions): string[] {
  const note = ownRepositoryNote(ports);
  return [...(note === null ? [] : [note]), ...(options.notes ?? [])];
}

/**
 * The note for a stop that checked the repository the assistant stopped in, because
 * CLAUDE_PROJECT_DIR named a folder outside any repository, or null for any other stop. The
 * assistant's folder follows it when it changes directory, so this repository may not be the one
 * the session changed. Its top-level folder name comes from the file system, so it is printed only
 * inside the frame.
 */
function ownRepositoryNote(ports: StopHookRunnerPorts): string | null {
  if (ports.repositoryFromOwnFolder !== true) {
    return null;
  }
  return framedMessage(
    [
      'Note: the project folder (CLAUDE_PROJECT_DIR) is outside any git repository, so usabl checked the repository ' +
        'the assistant was in when it stopped (named under "repository checked" in the untrusted text below). ' +
        'If the work was in another repository, run usabl check there.',
    ],
    [`repository checked: ${basename(ports.cwd())}`],
  );
}

/**
 * What a stop says when it refused to read paths that are not regular files. The names come from
 * the working tree, so they are printed only inside the frame.
 */
function notRegularMessage(paths: readonly string[], continuation: boolean): string {
  const head =
    `NOT verified - usabl did not read ${paths.length} path(s) in this repository, named under "not regular files" in the ` +
    'untrusted text below, because each is not a regular file: it may be a named pipe, a device, or a socket. A read of a ' +
    'pipe waits until something writes to it, which would hold this stop past its time limit. Nothing is proven about ' +
    'this change, and no receipt was saved.';
  const fix = 'replace each one with a regular file, or remove it, then stop again.';
  const next = continuation
    ? `usabl let this stop through without blocking again (continuation already active). Next: ${fix}`
    : `Next: ${fix}`;
  return framedMessage([head, next], [`not regular files: ${paths.join(', ')}`]);
}

/** What an allow says, in the order it is written. */
interface AllowText {
  // The decision line and what follows it in one message.
  message: string;
  // Notices written after the decision line: a receipt that was not saved, pins that were not used.
  notices?: string[];
  // True only for a VERIFIED line or an idle line (no UI file changed, so nothing to check). With
  // no notice, these are the allows a person does not need to see: neither is a failure to look.
  quiet?: boolean;
}

/**
 * Whether a decision allow is a quiet one: the gate verified the change, or the run was idle.
 * The idle line is usabl's own words and ends "You may stop.". An idle run with diverged guarded
 * policy that was let through on a continuation opens with the same verdict word, but it says
 * NOT verified and ends in the untrusted frame, so it is never quiet.
 */
function isQuietDecision(result: Result, message: string): boolean {
  if (result.verdict === 'verified') {
    return message.startsWith('VERIFIED');
  }
  return (
    result.verdict === null &&
    result.coverage.nothingToCheck === true &&
    message.startsWith('NO VERDICT: IDLE') &&
    message.endsWith('You may stop.') &&
    !message.includes('NOT verified')
  );
}

/**
 * Protocol-aware allow emitter. Every line goes to stderr, as before. Cursor must also get {} on
 * stdout so the hook response is valid JSON. Claude Code does not show the stderr of a Stop hook
 * that exits 0, and sends its plain stdout to the debug log, so an allow that carries a notice
 * also writes one JSON object with a systemMessage field, which Claude Code shows to the person.
 * The text is the same text stderr gets, so its carried values are already scrubbed and framed.
 */
async function emitProtocolAllow(ports: StopHookRunnerPorts, given: AllowText, options: StopHookOptions): Promise<void> {
  // A path the stop did not read because it is not a regular file means the stop did not read
  // everything it checks, whatever the allow says. It blocks once, and the continuation is let
  // through with the same paths named, never with the allow's own words.
  const refused = ports.readRefusals?.() ?? [];
  if (refused.length > 0 && options.continuation !== true) {
    await emitBlockAnswer(ports, notRegularMessage(refused, false), options);
    return;
  }
  const text: AllowText = refused.length > 0 ? { message: notRegularMessage(refused, true) } : given;
  const lines = [text.message, ...standingNotes(ports, options), ...(text.notices ?? [])];
  for (const line of lines) {
    await writeStderr(ports, line);
  }
  if (options.host === 'cursor') {
    await emitCursorAllow(ports);
    return;
  }
  if (text.quiet === true && lines.length === 1) {
    return;
  }
  await emitSystemMessage(ports, lines.join('\n'));
}

async function emitSystemMessage(ports: StopHookRunnerPorts, text: string): Promise<void> {
  await ports.stdoutWrite(JSON.stringify({ systemMessage: text }) + '\n');
}

function pinNotices(notice: PinNotice | null): string[] {
  return notice === null ? [] : [notice.message];
}

function scopeNotes(scope: { note: string | null }): string[] {
  return scope.note === null ? [] : [scope.note];
}

/**
 * A config block lets one continuation through while stop_hook_active is set, as every other
 * block does, so a person who edits the config on purpose is never looped.
 */
async function emitConfigBlock(
  ports: StopHookRunnerPorts,
  input: StopHookInput,
  options: StopHookOptions,
  problem: ConfigProblem,
  error: string | null,
  guardedPaths: readonly string[] = [],
): Promise<void> {
  if (input.stopHookActive) {
    await emitProtocolAllow(ports, { message: configBlockMessage(problem, true, error, guardedPaths) }, options);
    return;
  }
  await emitProtocolBlock(ports, configBlockMessage(problem, false, error, guardedPaths), options);
}

/**
 * What one stop checks. `scan` carries the options its run gets and the commit the changed list
 * was taken from, or null for uncommitted changes only; the receipt records it, and a stored
 * receipt verifies only for the same one. `gap` means the stop cannot tell which changes CI will
 * check, so it checks nothing and blocks.
 */
type StopScope =
  | {
      kind: 'scan';
      runOptions: RunOptions;
      baseRevision: string | null;
      // The commit policy is read and guarded at, or null for the working tree compared with the
      // last commit.
      policyRef: string | null;
      policyFromBranch: boolean;
      note: string | null;
      // The tip of the trusted branch, and the tip this stop also judges against. See BranchScope.
      tip: string | null;
      mainTip: string | null;
      // The trusted branch the starting commit was found on, or null. See BranchScope.
      branch: string | null;
    }
  | Extract<BranchScope, { kind: 'gap' } | { kind: 'older-than-setup' }>;

/**
 * What this stop checks: what CI will check. The scope comes from resolveBranchScope, the same
 * function `usabl check --branch-scope` uses, so that check and a stop list the same changes and
 * bind the same starting commit. See stop-hook-scope.ts.
 *
 * With a starting commit, the run reads policy at that commit, as CI reads it at the base of the
 * pull request: the guard compares the working tree with it, and the floor, the waivers, and a
 * changed config are read from it. A policy change committed on the branch is then a guarded
 * change, as it is in CI. Without one, the run keeps the last commit as the reference.
 *
 * On a branch that sets usabl up, neither the starting commit nor any branch of origin has a
 * config, so there is no trusted policy to read. The run checks the same changes, reads the branch's own
 * policy, and compares it with the last commit, as with no trusted branch, and the stop says on
 * its verdict line that this policy is not approved yet. CI still asks a code owner to approve it.
 */
async function stopScope(ports: StopHookRunnerPorts, deps: Deps): Promise<StopScope> {
  if (ports.findStartingCommit === undefined) {
    return { kind: 'scan', runOptions: {}, baseRevision: null, policyRef: null, policyFromBranch: false, note: null, tip: null, mainTip: null, branch: null };
  }
  const scope = await resolveBranchScope(ports.findStartingCommit, deps.git);
  if (scope.kind !== 'scan') {
    return scope;
  }
  const runOptions: RunOptions =
    scope.changedFiles === undefined || scope.baseRevision === null
      ? {}
      : {
          changedFiles: scope.changedFiles,
          baseRevision: scope.baseRevision,
          ...(scope.policyRef === null ? {} : { trustedRef: scope.policyRef }),
          ...(scope.mainTip === null ? {} : { mainTip: scope.mainTip }),
        };
  return {
    kind: 'scan',
    runOptions,
    baseRevision: scope.baseRevision,
    policyRef: scope.policyRef,
    policyFromBranch: scope.policyFromBranch,
    note: scope.note,
    tip: scope.tip,
    mainTip: scope.mainTip,
    branch: scope.branch,
  };
}

/**
 * The message for a stop that could not tell which committed changes CI will check. It checked
 * nothing, so it is a coverage gap and blocks once, as every other gap does. The branch name and
 * git's error come from the repository, so they go inside the frame.
 */
function scopeGapMessage(
  scope: Extract<StopScope, { kind: 'gap' }>,
  continuation: boolean,
  guardedPaths: readonly string[],
): string {
  const lines = [scopeGapHeadline(scope.problem, ' on this stop')];
  if (continuation) {
    lines.push('usabl let this stop through without blocking again (continuation already active).');
  }
  lines.push(scopeGapNextStep(scope.problem, 'stop again'));
  const guarded = guardedFilesNamed(guardedPaths);
  if (guarded !== null) {
    lines.push(guarded.line);
  }
  lines.push(APPROVAL_REQUIRED_HUMAN_LEVER);
  const detail = scopeGapDetailPiece(scope);
  return framedMessage(lines, [
    `trusted branch: ${scope.branch}`,
    ...(detail === null ? [] : [detail]),
    ...(guarded === null ? [] : [guarded.piece]),
  ]);
}

// usabl.docs.json at the repository root. A read that fails is no manifest, never proof of one.
async function readDocsManifest(fs: StopHookRunnerFs): Promise<string | null> {
  try {
    return await fs.readFile('usabl.docs.json');
  } catch {
    return null;
  }
}

/** What the checks share with runStopHook, which closes the browser and words a timed-out stop. */
interface StopRunState {
  deps: Deps | null;
  // The check the advice names. It stays usabl check until the stop finds a starting commit.
  checkCommand: CheckCommand;
}

/**
 * Who writes the answer of a stop that has a deadline. Only one answer may reach the host: two
 * JSON objects on stdout are no answer the host can read, and a deadline message that says no
 * receipt was saved must not sit next to a receipt the checks saved. The first to claim it keeps it.
 */
interface AnswerClaim {
  owner: 'none' | 'checks' | 'deadline';
}

// True when the checks hold the answer, claiming it first when nobody holds it yet.
function checksHoldAnswer(claim: AnswerClaim): boolean {
  if (claim.owner === 'none') {
    claim.owner = 'checks';
  }
  return claim.owner === 'checks';
}

/**
 * Ports for checks that race the deadline. The checks write only their answer: the receipt (and
 * the bypass file they remove) and the output. A bypass claims the answer only after removal.
 * A receipt or output claims it before the write starts.
 * Once the deadline holds it, nothing the checks still produce reaches the output, the receipt,
 * or the pins, because the answer then says the check was not finished. Reads pass through.
 */
function claimedPorts(ports: StopHookRunnerPorts, claim: AnswerClaim): StopHookRunnerPorts {
  const refused = { status: 'refused', reason: 'the stop ran out of time', fix: 'stop again.' } as const;
  const { deadline: _deadline, ...rest } = ports;
  return {
    ...rest,
    fs: {
      readFile: (path) => ports.fs.readFile(path),
      writeFile: async (path, contents) => {
        if (checksHoldAnswer(claim)) {
          await ports.fs.writeFile(path, contents);
        }
      },
      mkdir: async (path) => {
        if (checksHoldAnswer(claim)) {
          await ports.fs.mkdir(path);
        }
      },
      unlink: async (path) => {
        if (claim.owner === 'deadline') return false;
        // Another stop may have removed the same override. Keep the deadline active until our
        // removal succeeds. If it expires during removal, its answer still stands.
        const removed = await ports.fs.unlink(path);
        return removed && checksHoldAnswer(claim);
      },
    },
    // Pins are written before the scan, not as part of the answer, so they claim nothing.
    pins: {
      read: (name) => ports.pins.read(name),
      locate: (name) => ports.pins.locate(name),
      create: async (name, contents) => (claim.owner === 'deadline' ? refused : ports.pins.create(name, contents)),
      replace: async (name, contents) => (claim.owner === 'deadline' ? refused : ports.pins.replace(name, contents)),
    },
    stdoutWrite: async (text) => {
      if (checksHoldAnswer(claim)) {
        await ports.stdoutWrite(text);
      }
    },
    stderrWrite: async (text) => {
      if (checksHoldAnswer(claim)) {
        await ports.stderrWrite(text);
      }
    },
  };
}

// Waits for `step`, but for no longer than `ms`. A step that fails counts as ended.
async function boundedWait(deadline: StopHookDeadlinePort, step: Promise<unknown>, ms: number): Promise<void> {
  const wait = deadline.startTimer(ms);
  try {
    await Promise.race([step.then(noop, noop), wait.expired]);
  } finally {
    wait.cancel();
  }
}

function noop(): void {}

async function closeBrowser(state: StopRunState): Promise<void> {
  if (state.deps !== null) {
    await state.deps.browser.close();
  }
}

/**
 * Runs one stop. With a deadline port, the checks race the runner's own deadline, which is shorter
 * than the host's limit (see stop-hook-deadline.ts). When the deadline comes before the checks
 * start their answer, the stop blocks once with the out-of-time message, or lets an active
 * continuation through once with it, as the drift and older-pins blocks do. The browser is closed,
 * which stops the scan, no receipt is saved, and the process ends so the host reads the answer in
 * time. When the deadline comes while the checks are writing their answer, that answer stands: the
 * runner waits a short time for it, then closes the browser and ends the process. Every wait after
 * the deadline is bounded by a third of the time left before the host's limit (see
 * afterDeadlineWaitMs), so the process ends inside the limit as long as npm starting the hook
 * took less than the last third. Limit: for a host limit of a few seconds, starting npm and node
 * alone can take longer than that, and nothing usabl does can end inside it.
 */
export async function runStopHook(
  input: StopHookInput,
  ports: StopHookRunnerPorts,
  options: StopHookOptions = DEFAULT_OPTIONS,
): Promise<number> {
  const deadline = ports.deadline;
  if (deadline === undefined) {
    const state: StopRunState = { deps: null, checkCommand: 'usabl check' };
    try {
      return await runStopChecks(input, ports, options, state);
    } finally {
      await closeBrowser(state);
    }
  }
  return superviseStop(input, ports, options, deadline, (claimed) => checksInThisThread(input, claimed, options));
}

/**
 * The checks of one stop, as the deadline sees them wherever they run. `work` settles once the
 * checks wrote their answer. `closeBrowser` stops the scan. `checkCommand` is the check the
 * deadline's advice names.
 */
interface StopChecks {
  work: Promise<number>;
  closeBrowser(): Promise<void>;
  checkCommand(): CheckCommand;
  // Ends checks that run in a worker, once the answer is written or the deadline holds it.
  end?(): Promise<void>;
}

// The checks in the thread that keeps the deadline. Ports a test builds run them this way.
function checksInThisThread(input: StopHookInput, ports: StopHookRunnerPorts, options: StopHookOptions): StopChecks {
  const state: StopRunState = { deps: null, checkCommand: 'usabl check' };
  return {
    work: runStopChecks(input, ports, options, state),
    closeBrowser: () => closeBrowser(state),
    checkCommand: () => state.checkCommand,
  };
}

/**
 * Races the checks against the runner's deadline. See runStopHook. `start` gets the ports the
 * checks write their answer through, which hold the answer for whoever claims it first.
 */
async function superviseStop(
  input: StopHookInput,
  ports: StopHookRunnerPorts,
  options: StopHookOptions,
  deadline: StopHookDeadlinePort,
  start: (claimed: StopHookRunnerPorts) => StopChecks,
): Promise<number> {
  const limit = hostLimit(deadline.timeoutSetting, options.host);
  const timer = deadline.startTimer(Math.max(0, runnerDeadlineSeconds(limit.seconds) * 1000 - deadline.elapsedMs()));
  const claim: AnswerClaim = { owner: 'none' };
  // The deadline takes the answer as the timer fires, before anything else hears of it, unless
  // the checks already hold it.
  const reached = timer.expired.then(() => {
    if (claim.owner === 'none') {
      claim.owner = 'deadline';
    }
    return { kind: claim.owner === 'deadline' ? ('deadline' as const) : ('answering' as const) };
  });

  // After the checks answered, the browser closes before the deadline or is not waited for: the
  // answer is written, and the process ends so the host reads it in time.
  const closeAfterAnswer = async (): Promise<void> => {
    const closing = checks.closeBrowser().then(() => 'closed' as const);
    closing.catch(noop);
    const ended = await Promise.race([closing, timer.expired.then(() => 'late' as const)]);
    timer.cancel();
    if (ended === 'late') {
      await deadline.endProcess();
    }
  };

  const checks = start(claimedPorts(ports, claim));
  const work = checks.work;
  // A worker that does not end when asked is not waited for past a short limit: the process ends
  // next, and that ends it.
  const endChecks = async (): Promise<void> => {
    if (checks.end !== undefined) {
      await boundedWait(deadline, checks.end(), afterDeadlineWaitMs(limit.seconds, BROWSER_CLOSE_WAIT_MS));
    }
  };
  let outcome: { kind: 'done'; code: number } | Awaited<typeof reached>;
  try {
    outcome = await Promise.race([work.then((code) => ({ kind: 'done' as const, code })), reached]);
  } catch (err) {
    // The checks failed before the deadline. The timer still runs and the browser is open.
    await closeAfterAnswer().catch(noop);
    await endChecks().catch(noop);
    throw err;
  }
  if (outcome.kind === 'done') {
    await closeAfterAnswer();
    await endChecks();
    return outcome.code;
  }

  // The checks may still settle later. Nothing they write after this point is used.
  work.catch(noop);
  if (outcome.kind === 'answering') {
    // The checks were writing their answer when the deadline came. That answer stands, and the
    // deadline writes none of its own.
    try {
      await boundedWait(deadline, work, afterDeadlineWaitMs(limit.seconds, ANSWER_FINISH_WAIT_MS));
      await boundedWait(deadline, checks.closeBrowser(), afterDeadlineWaitMs(limit.seconds, BROWSER_CLOSE_WAIT_MS));
    } finally {
      await endChecks();
      await deadline.endProcess();
    }
    return 0;
  }
  const message = deadlineMessage({
    limit,
    host: options.host,
    continuation: input.stopHookActive,
    checkCommand: checks.checkCommand(),
  });
  try {
    if (input.stopHookActive) {
      await emitProtocolAllow(ports, { message }, options);
    } else {
      await emitProtocolBlock(ports, message, options);
    }
  } finally {
    // Closing the browser stops the scan. A close that hangs is not waited for past a short limit,
    // because the process ends next anyway.
    try {
      await boundedWait(deadline, checks.closeBrowser(), afterDeadlineWaitMs(limit.seconds, BROWSER_CLOSE_WAIT_MS));
    } finally {
      await endChecks();
      await deadline.endProcess();
    }
  }
  return 0;
}

async function runStopChecks(
  input: StopHookInput,
  ports: StopHookRunnerPorts,
  hookOptions: StopHookOptions,
  state: StopRunState,
): Promise<number> {
  let options: StopHookOptions = { ...hookOptions, continuation: input.stopHookActive };
  const addNote = (note: string): void => {
    options = { ...options, notes: [...(options.notes ?? []), note] };
  };
  let pinNotice: PinNotice | null = null;
  try {
    const bypass = await consumeBypassOnce(ports);
    if (bypass.note !== null) {
      addNote(bypass.note);
    }
    if (bypass.taken) {
      // One-shot bypass is loud so temporary overrides cannot become sticky silent greens.
      await emitProtocolAllow(ports, { message: 'NOT verified - BYPASS consumed for this stop only.' }, options);
      return 0;
    }

    // The config is compared with the last commit before anything parses it. See configStep.
    const step = configStep(await ports.readConfigBytes());
    if (step.kind === 'error') {
      throw new Error(step.reason);
    }
    if (step.kind === 'damaged') {
      throw new GuardFailure(step.reason);
    }
    if (step.kind === 'outside-work-tree') {
      await emitProtocolAllow(ports, { message: outsideWorkTreeMessage(ports.cwd()) }, options);
      return 0;
    }
    if (step.kind === 'not-configured') {
      // Pins for this session and root mean an earlier stop here read a committed config, so a
      // config now missing from the working tree and from HEAD was removed and committed during
      // the session. That is drift, and it goes through the drift block.
      const earlier = await earlierSessionPins(ports, input);
      if (earlier.status === 'found') {
        if (input.stopHookActive) {
          await emitProtocolAllow(ports, { message: driftMessage([CONFIG_FILE], true) }, options);
          return 0;
        }
        await emitProtocolBlock(ports, driftMessage([CONFIG_FILE], false), options);
        return 0;
      }
      const pinNotes = earlier.status === 'refused' ? [pinsRefused(earlier).message] : [];
      // Without pins, the trusted branch tells whether usabl is set up. A config at the starting
      // commit that this branch no longer has is a policy change, as CI reads it, and blocks as
      // approval required. A config only on the trusted branch means the branch is older than the
      // setup. See notConfiguredStep.
      const known = await notConfiguredStep(ports);
      if (known.kind === 'removed' || known.kind === 'removed-on-both') {
        await emitConfigBlock(ports, input, options, known.kind, null);
        return 0;
      }
      if (known.kind === 'older-than-setup') {
        await emitOlderThanSetup(ports, input, options, known.branch, pinNotes);
        return 0;
      }
      const message = known.kind === 'uncompared' ? NOT_CONFIGURED_UNCOMPARED_MESSAGE : NOT_CONFIGURED_MESSAGE;
      await emitProtocolAllow(ports, { message, notices: pinNotes }, options);
      return 0;
    }
    if (step.kind === 'block') {
      await emitConfigBlock(ports, input, options, step.problem, step.error);
      return 0;
    }
    let config: UsablConfig;
    try {
      config = await ports.loadConfig(step.text);
    } catch (err) {
      await emitConfigBlock(ports, input, options, 'unparseable', errorMessage(err));
      return 0;
    }
    // A config with no UI globs would read every stop as idle. The rule is the loader's, with the
    // docs manifest read from the repository root through the hook's file port.
    const noUiGlobs =
      config.uiFileGlobs.length === 0 && uiFileGlobsRefusal(config, await readDocsManifest(ports.fs), CONFIG_FILE) !== null;
    // The guard runs before the empty list blocks, so a waiver or floor weakened in the same
    // session is named on that stop, and a guard that fails blocks as a guard failure. Any other
    // failure here, such as no last commit, fails open below, so an empty list still blocks on it,
    // as it did before the guard ran first.
    let guardDeps: Deps;
    let dirtyGuardedPaths: string[];
    try {
      const built = await ports.buildDeps(config);
      state.deps = built;
      guardDeps = built;
      dirtyGuardedPaths = await guarded(() => checkGuard(built));
    } catch (err) {
      const blocksAsGuardFailure = err instanceof GuardFailure && err.message !== NO_HEAD_MESSAGE;
      if (noUiGlobs && !blocksAsGuardFailure) {
        await emitConfigBlock(ports, input, options, 'no-ui-globs', null);
        return 0;
      }
      throw err;
    }
    if (noUiGlobs) {
      await emitConfigBlock(ports, input, options, 'no-ui-globs', null, dirtyGuardedPaths);
      return 0;
    }

    // Session pins are compared before the receipt fast path. A receipt binds the committed policy
    // as it is when the receipt was minted, so a policy weakened and committed during the session,
    // then checked under the weaker policy, mints a receipt that matches. Only the pins see that
    // drift, so a stored receipt must never answer a stop before they are compared.
    let pinsCompared = false;
    // The pins this stop recorded or compared with no drift, which hold the history head it judged.
    let judgedPins: SessionPins | null = null;
    // The session's accepted debt pin, when this stop recorded or compared pins. See SessionDebt.
    let debt: SessionDebt | null = null;
    const parsedSession = parseSessionId(input.sessionId, sessionIdFix(hookOptions.host));
    if ('notice' in parsedSession) {
      // No usable session id means no pins to compare. That is never silent: an allow on this stop
      // says session drift was not checked, and the notice says why.
      pinNotice = parsedSession.notice;
    } else {
      const pinName = sessionPinFileName(parsedSession.sessionId, ports.cwd());
      const stored = await ports.pins.read(pinName);
      const previousPins = stored.status === 'found' ? parseSessionPins(stored.contents) : null;
      if (stored.status === 'refused') {
        // Never read as "no pins yet": that is exactly what would adopt a planted file.
        pinNotice = pinsRefused(stored);
      } else if (stored.status === 'found' && previousPins === null) {
        // A pin file of ours that does not parse is not "no pins yet" either. Recording fresh pins
        // over it would take whatever is committed now, a tamper included, as the baseline.
        pinNotice = pinsNotUsed(
          'the session pin file does not hold pins usabl can read',
          'see "pin fix" in the untrusted text below.',
          [`pin fix: ${deletePinFileFix(ports.pins.locate(pinName))}`],
        );
      } else if (previousPins !== null && !pinsAreCurrent(previousPins)) {
        // Pins an older usabl wrote say nothing this usabl can compare, so it cannot tell whether
        // policy was weakened and committed earlier in this session. A full check now would run
        // under that policy and could pass, and replacing the pins would take it as the baseline.
        // So the stop takes the drift path: it blocks, or lets one continuation through, keeps the
        // pins, and never reaches the receipt fast path. The message never says policy changed.
        const message = olderPinsMessage(ports.pins.locate(pinName), input.stopHookActive);
        if (input.stopHookActive) {
          await emitProtocolAllow(ports, { message }, options);
          return 0;
        }
        await emitProtocolBlock(ports, message, options);
        return 0;
      } else {
        // The stored pins go in, so a change to the checkout state is judged from the facts the first
        // stop of the session stored.
        const computedPins = await guarded(() => computeSessionPins(guardDeps, config, { previous: previousPins }));
        // The accepted debt pin is recorded after a run, so the stored one is carried here and judged
        // after this stop's run. A guarded path of the same name keeps its own pin, and the debt is
        // then never pinned: every later stop reads the stored pin as no debt pin and blocks.
        const debtNameFree = !(ACCEPTED_DEBT_NAME in computedPins);
        const storedDebt = previousPins?.[ACCEPTED_DEBT_NAME];
        // The tip of the trusted branch is pinned and judged after the scope is found, so the stored
        // one is carried here too, the same way.
        const tipNameFree = !(MAIN_TIP_NAME in computedPins);
        const storedTip = tipNameFree ? previousPins?.[MAIN_TIP_NAME] : undefined;
        const withDebt =
          debtNameFree && storedDebt !== undefined ? withPin(computedPins, ACCEPTED_DEBT_NAME, storedDebt) : computedPins;
        const nextPins = storedTip !== undefined ? withPin(withDebt, MAIN_TIP_NAME, storedTip) : withDebt;
        const serialized = JSON.stringify(nextPins, null, 2);

        if (previousPins === null) {
          // No pins yet: this stop records the first pins for the session.
          judgedPins = nextPins;
          const written = await ports.pins.create(pinName, serialized);
          if (written.status === 'refused') {
            pinNotice = pinsNotRecorded(written, false);
          }
        } else {
          const changed = diffSessionPins(previousPins, nextPins);
          // Guarded files the user merged in from the trusted branch, at the start tip's identity,
          // are that merge and not drift. Their new pins become the baseline below.
          const drift =
            changed.length === 0 ? changed : await driftAfterTrustedMerge(ports.cwd(), guardDeps, config, changed, nextPins, storedTip);
          if (drift.length > 0) {
            const pinPath = ports.pins.locate(pinName);
            const guardedNames = await guardedNamesOf(guardDeps, config);
            if (input.stopHookActive) {
              // Allow one continuation while active to avoid recursive stop-hook loops.
              // We keep the previous pins so a retry cannot convert detected drift into a silent allow.
              await emitProtocolAllow(ports, { message: driftMessage(drift, true, pinPath, guardedNames) }, options);
              return 0;
            }
            // Drift is a trust boundary. Overwriting pins here would let "retry stop" clear the evidence.
            await emitProtocolBlock(ports, driftMessage(drift, false, pinPath, guardedNames), options);
            return 0;
          }
          pinsCompared = true;
          judgedPins = nextPins;
          const written = await ports.pins.replace(pinName, serialized);
          if (written.status === 'refused') {
            pinNotice = pinsNotRecorded(written, true);
          }
        }
        debt = {
          pinName,
          pins: nextPins,
          // Pins an older usabl wrote hold no debt pin, so this stop pins the debt, as for a first stop.
          stored: previousPins === null ? undefined : storedDebt,
          writable: debtNameFree && pinNotice === null,
          firstStop: previousPins === null,
          tipStored: storedTip,
          tipWritable: tipNameFree && pinNotice === null,
        };
      }
    }
    // The stored receipt and the run read the debt history ref by name, and the run reads it after
    // the scan. A ref moved after the pins judged it, and put back before the next stop, was what
    // they read. With pins, both read the head the pins judged.
    if (judgedPins !== null && guardDeps.history !== undefined) {
      guardDeps = { ...guardDeps, history: historyAtHead(guardDeps.history, pinnedHistoryHead(judgedPins)) };
    }

    // What this stop checks: what CI will check. See stopScope.
    const scope = await stopScope(ports, guardDeps);
    if (scope.kind === 'gap') {
      if (input.stopHookActive) {
        await emitProtocolAllow(
          ports,
          { message: scopeGapMessage(scope, true, dirtyGuardedPaths), notices: pinNotices(pinNotice) },
          options,
        );
        return 0;
      }
      await emitProtocolBlock(ports, scopeGapMessage(scope, false, dirtyGuardedPaths), options);
      for (const notice of pinNotices(pinNotice)) {
        await writeStderr(ports, notice);
      }
      return 0;
    }
    if (scope.kind === 'older-than-setup') {
      await emitOlderThanSetup(ports, input, options, scope.branch, pinNotices(pinNotice));
      return 0;
    }
    state.checkCommand = checkCommandFor(scope.baseRevision);
    const checkCommand = state.checkCommand;
    // With no trusted branch the allow line itself says so, not only the note after it.
    const noTrustedBranch = scope.note === NO_TRUSTED_BRANCH_NOTE;
    // The session pins and the guard above compare with the last commit, so a policy change
    // committed on the branch before the first stop passes both. CI compares policy with the base
    // of the pull request, so the stop also compares it with the starting commit. A file found
    // here is a guarded change: it skips the receipt fast path and blocks for approval. On a
    // branch that sets usabl up there is no policy at the starting commit to compare with.
    const startingCommit = scope.policyRef;
    if (startingCommit !== null) {
      const sinceStart = await guarded(() => checkGuard(guardDeps, startingCommit));
      dirtyGuardedPaths = [...new Set([...dirtyGuardedPaths, ...sinceStart])].sort();
    }

    // CI compares guarded policy with the tip of the trusted branch, not with the starting commit. On
    // a branch behind that tip, a guarded file the trusted branch changed after the branch left it is
    // one CI reads as changed by the pull request, and judges accessibility with the trusted branch's
    // version of. The guard is asked once more, at the tip. A path it finds that the stop did not find
    // already is such a file. A guard that cannot read the tip never blocks as a guard failure: the
    // stop is judged at the starting commit, as before, and says the tip was not judged.
    let mainChanged: string[] = [];
    let tipProblem: string | null = null;
    if (scope.mainTip !== null) {
      const tip = scope.mainTip;
      try {
        const atTip = await checkGuard(guardDeps, tip);
        mainChanged = atTip.filter((path) => !dirtyGuardedPaths.includes(path));
      } catch (err) {
        tipProblem = errorMessage(err);
      }
    }
    if (debt !== null && debt.tipWritable) {
      const now: MainTip | null =
        scope.tip === null
          ? null
          : { commit: scope.tip, policyJudged: tipProblem === null, start: startTipFor(debt.tipStored, scope.tip, debt.firstStop) };
      const pinned = readMainTipPinCommit(debt.tipStored);
      // git is asked only when the tip moved since the pin.
      const moved = pinned !== null && now !== null && pinned !== now.commit;
      const ancestor = moved ? await tipDescends(ports.cwd(), pinned, now.commit) : null;
      const judged = judgeMainTip(debt.tipStored, now, ancestor);
      if (judged.kind === 'drift') {
        const reason = judged.cause === 'not-judged' ? tipProblem : null;
        const message = mainTipDriftMessage(judged.cause, input.stopHookActive, ports.pins.locate(debt.pinName), reason);
        if (input.stopHookActive) {
          await emitProtocolAllow(ports, { message }, options);
          return 0;
        }
        await emitProtocolBlock(ports, message, options);
        return 0;
      }
      if (judged.kind === 'pin' && now !== null) {
        debt = { ...debt, pins: withPin(debt.pins, MAIN_TIP_NAME, mainTipPin(now)), tipStored: mainTipPin(now) };
        // Written now, at every stop, before any block below returns. A first stop that blocks on
        // policy the trusted branch changed ends before its run. Without this write it would pin no
        // tip, and moving origin's branch back to the starting commit would clear the block.
        const written = await ports.pins.replace(debt.pinName, JSON.stringify(debt.pins, null, 2));
        if (written.status === 'refused') {
          pinNotice = pinsNotRecorded(written, true);
        }
      }
    }
    if (mainChanged.length > 0) {
      const message = mainChangedPolicyMessage(mainChanged, scope.branch, input.stopHookActive);
      if (input.stopHookActive) {
        await emitProtocolAllow(ports, { message, notices: pinNotices(pinNotice) }, options);
        return 0;
      }
      await emitProtocolBlock(ports, message, options);
      for (const notice of pinNotices(pinNotice)) {
        await writeStderr(ports, notice);
      }
      return 0;
    }

    let receiptNotUsed: string | null = null;
    // A stop that could not compare policy with the tip runs the check, so it says so every time.
    if (dirtyGuardedPaths.length === 0 && tipProblem === null) {
      // Receipt trust binds committed state, while checkGuard catches local guarded edits before any fast allow.
      // The stored receipt only offers a fast allow. A receipt the hook cannot read or check is no
      // guard failure: the hook drops the fast path and runs the full check below.
      const receiptCheck = await verifyStoredReceipt(ports, guardDeps, config, {
        pinsCompared,
        sessionDriftChecked: pinNotice?.driftChecked ?? true,
        ...(scope.policyFromBranch ? { policyFromBranch: true } : {}),
        ...(ports.repositoryFromOwnFolder === true ? { repositoryFromOwnFolder: true } : {}),
        ...(noTrustedBranch ? { noTrustedBranch: true } : {}),
      }, scope.baseRevision, debt, scope.mainTip).catch(() => ({
        verified: false,
        details: 'the stored receipt could not be checked',
        notice: null,
        acceptedDebt: null,
      }));
      receiptNotUsed = receiptCheck.notice;
      const receiptDebt = receiptCheck.acceptedDebt ?? undefined;
      if (receiptCheck.verified && debt !== null && debt.stored === undefined && receiptDebt !== undefined && readAcceptedDebt(receiptDebt) !== null) {
        // The first stop of a session answered from a receipt pins the debt the receipt was judged
        // with, so a later rise is drift as after a first stop that ran.
        pinNotice = (await recordDebtPin(ports, debt, receiptDebt)) ?? pinNotice;
      }
      if (receiptCheck.verified) {
        await emitProtocolAllow(
          ports,
          { message: receiptCheck.details, notices: [...scopeNotes(scope), ...pinNotices(pinNotice)], quiet: true },
          options,
        );
        return 0;
      }
    }

    // The run reports the accepted debt the gate judged it with, so the stop compares the very debt
    // the verdict rests on, never a second reading of the history.
    let acceptedDebt: string | null = null;
    // A stop with no debt pin yet pins the debt as soon as the run reports it, which is before the
    // scan. The pin store refuses writes once the deadline has answered, so a first stop that runs
    // out of time while it scans still leaves the debt pinned. The pin is the very debt the gate
    // judges this run with, so the judgment after the run finds it kept and writes nothing more.
    const pinAtReport = debt !== null && debt.stored === undefined ? debt : null;
    const early: { value: string; written: Promise<PinNotice | null> }[] = [];
    const result = await ports.runEngine(guardDeps, config, {
      ...scope.runOptions,
      onEffectiveFloor: (used) => {
        acceptedDebt = acceptedDebtPin(used.floor, used.effectiveFloor);
        if (pinAtReport !== null && early.length === 0) {
          const written = recordDebtPin(ports, pinAtReport, acceptedDebt);
          // Awaited after the run. This only keeps a failed write from being reported before then.
          written.catch(() => undefined);
          early.push({ value: acceptedDebt, written });
        }
      },
    });
    let runDebt = debt;
    const pinnedEarly = early[0];
    if (runDebt !== null && pinnedEarly !== undefined) {
      pinNotice = (await pinnedEarly.written) ?? pinNotice;
      runDebt = { ...runDebt, stored: pinnedEarly.value };
    }
    if (runDebt !== null) {
      const judged = judgeRunDebt(runDebt, acceptedDebt, result);
      if (judged.kind === 'drift') {
        // The pins are kept and no receipt is saved, so every later stop blocks the same way.
        const message = debtDriftMessageFor(judged.judgment, input.stopHookActive, ports.pins.locate(runDebt.pinName), await guardedNamesOf(guardDeps, config));
        if (input.stopHookActive) {
          // The run reached a result, so this allow counts its advisory findings like any other.
          await emitProtocolAllow(ports, { message, notices: advisoryAllowNotice(result, checkCommand) }, options);
          return 0;
        }
        await emitProtocolBlock(ports, message, options);
        return 0;
      }
      if (judged.kind === 'pin') {
        pinNotice = (await recordDebtPin(ports, runDebt, judged.value)) ?? pinNotice;
      }
    }
    let receiptNotice: string | null = null;
    // Why this stop could not judge against the tip of the trusted branch, or null: the guard could
    // not read policy there, or the run could not read the debt history there.
    const tipDebt = result.debt?.mainTip;
    const tipNotJudged = tipProblem ?? (tipDebt !== undefined && !tipDebt.judged ? (tipDebt.detail ?? 'no reason given') : null);
    // A stop that refused to read a path blocks (see emitProtocolAllow), so it saves no receipt. Nor
    // does a stop that could not judge against the tip: the next stop runs the check and says so again.
    const receipt =
      (ports.readRefusals?.() ?? []).length > 0 || tipNotJudged !== null
        ? null
        : receiptToSave(result, { ci: false, acceptedDebt, mainTip: scope.mainTip, sessionHash: guardDeps.sessionHash ?? null });
    // The run binds the root config's bytes when it starts, after this stop read them to plan. The
    // file is read once more here, and the receipt is saved only while it holds the planned bytes
    // and the receipt binds those bytes. See planned-config.ts.
    const configCheck =
      receipt === null
        ? null
        : await receiptConfigCheck({
            deps: guardDeps,
            config,
            receipt,
            plannedBytes: step.bytes,
            currentBytes: await currentConfigBytes(ports),
          });
    if (configCheck !== null && configCheck !== 'bound') {
      receiptNotice = `usabl: ${noReceiptMessage(configCheck)}`;
    } else if (receipt !== null) {
      const saved = await saveReceipt(ports.fs, receipt, checkCommand);
      // A refused save changes no verdict. It is said after the decision, so the decision line
      // still comes first.
      receiptNotice = saved.status === 'refused' ? saved.message : null;
    }

    // The hook's own guard result travels with the decision, so diverged policy blocks even on a
    // run that crashed and carried no paths of its own.
    const ctx: HookContext = {
      stopHookActive: input.stopHookActive,
      guardDivergedPaths: dirtyGuardedPaths,
      checkCommand,
      ...(startingCommit === null ? {} : { policyFromStartingCommit: true }),
      ...(scope.policyFromBranch ? { policyFromBranch: true } : {}),
      ...(ports.repositoryFromOwnFolder === true ? { repositoryFromOwnFolder: true } : {}),
      ...(pinNotice === null ? {} : { sessionDriftChecked: pinNotice.driftChecked }),
      ...(noTrustedBranch ? { noTrustedBranch: true } : {}),
      ...(tipNotJudged === null ? {} : { mainTipNotJudged: true }),
    };
    const evaluated = ports.evaluateDecision(result, ctx, config);
    // A regression on a branch behind the trusted branch, where the fixes main confirmed after the
    // branch left it made the floor stricter, says that CI judges the same way and what to do.
    const behind =
      evaluated.block && result.accessibilityVerdict === 'regression' && tipDebt !== undefined && tipDebt.judged && tipDebt.lowered > 0;
    const decision = behind ? { ...evaluated, message: `${evaluated.message}\n${behindTrustedBranchMessage(scope.branch)}` } : evaluated;
    const notices = [
      // The notice says a full check ran, so it is added only when the run reached a verdict. An
      // idle run checked nothing and a failed run proved nothing; either stop reads as it does
      // without a stored receipt.
      ...(receiptNotUsed === null || result.verdict === null ? [] : [receiptNotUsed]),
      ...(receiptNotice === null ? [] : [receiptNotice]),
      ...(tipNotJudged === null ? [] : [mainTipNotJudgedNotice(tipNotJudged)]),
      // What this stop did not check goes with every decision, the idle one included.
      ...scopeNotes(scope),
      ...pinNotices(pinNotice),
    ];
    if (decision.block) {
      // A block is sent as before. The notices follow it on stderr.
      await emitProtocolBlock(ports, decision.message, options);
      for (const notice of notices) {
        await writeStderr(ports, notice);
      }
      return 0;
    }
    // Advisory findings never block. An allow says how many there are and how to see them.
    const allowNotices = [...notices, ...advisoryAllowNotice(result, checkCommand)];
    await emitProtocolAllow(
      ports,
      { message: decision.message, notices: allowNotices, quiet: isQuietDecision(result, decision.message) },
      options,
    );
    return 0;
  } catch (err) {
    const message = errorMessage(err);
    // A repository with no last commit has nothing to compare with, and keeps its own fail-open
    // disclosure (see configStep). Any other guard failure means the hook cannot tell whether
    // guarded policy diverged, so it blocks once, as for diverged files.
    if (err instanceof GuardFailure && message !== NO_HEAD_MESSAGE) {
      if (input.stopHookActive) {
        await emitProtocolAllow(ports, { message: guardFailureMessage(message, true), notices: pinNotices(pinNotice) }, options);
      } else {
        await emitProtocolBlock(ports, guardFailureMessage(message, false), options);
      }
      return 0;
    }
    if (err instanceof SavedSessionRefused) {
      const canBypass = (await ports.canBypass?.()) ?? true;
      if (input.stopHookActive) {
        await emitProtocolAllow(ports, { message: refusedSessionMessage(err, true, canBypass), notices: pinNotices(pinNotice) }, options);
      } else {
        await emitProtocolBlock(ports, refusedSessionMessage(err, false, canBypass), options);
      }
      return 0;
    }
    // Hook errors fail open with disclosure because a wedged stop hook is worse than an honest unverified allow.
    // The error text can carry a path or a value from the repository, so it goes inside the frame.
    await emitProtocolAllow(
      ports,
      {
        message: hookErrorMessage(message, state.checkCommand),
        notices: pinNotices(pinNotice),
      },
      options,
    );
    return 0;
  }
}

/** The allow line for a hook that failed before it reached a verdict. */
function hookErrorMessage(error: string, checkCommand: CheckCommand): string {
  return framedMessage(
    [
      'NOT verified - stop hook error: the hook failed before it reached a verdict, so it proved nothing ' +
        'about this change. usabl is not blocking this stop. The error is under "error" in the untrusted text below.',
      `Next: run ${checkCommand}, or check the change by hand, before you call this change accessible.`,
    ],
    [`error: ${error}`],
  );
}

// The note for hook input that is not JSON. The hook cannot tell what sent it, so it names both
// hook files and the commands that check the wiring and the change.
const INVALID_INPUT_MESSAGE =
  'NOT verified - the stop hook got input it could not read, so the stop went through and nothing was checked on this stop. ' +
  'Next: check the hook command in .claude/settings.json or .cursor/hooks.json, run usabl doctor, ' +
  'and run usabl check before you call this change accessible.';

// The same note in Codex mode. The --codex flag says Codex sent it, so it names Codex's file, and
// says that a changed hook needs trust again, since Codex skips it without a word until then.
const CODEX_INVALID_INPUT_MESSAGE =
  'NOT verified - the stop hook got input it could not read, so the stop went through and nothing was checked on this stop. ' +
  'Next: check the hook command in .codex/hooks.json, run usabl doctor, ' +
  'and run usabl check before you call this change accessible. ' +
  'If you change the hook, Codex skips it until each developer trusts it again with /hooks in Codex.';

export async function runStopHookFromStdin(
  stdinText: string,
  // Absent for the stop-hook command, which builds its own ports with the deadline on and runs the
  // checks in a worker (see runStopHookInWorker). Ports a test builds run them in this thread.
  ports?: StopHookRunnerPorts,
  options: StopHookOptions = DEFAULT_OPTIONS,
): Promise<number> {
  let own: StopHookRunnerPorts;
  let searchOutOfTime = false;
  try {
    own = ports ?? makeStopHookRunnerPorts({ deadline: true, host: options.host });
  } catch (err) {
    if (!(err instanceof RepositorySearchOutOfTime)) throw err;
    // git held the search for the repository until the deadline. These ports run no git: the
    // stop gives the deadline's answer and ends.
    searchOutOfTime = true;
    own = makeStopHookRunnerPorts({
      deadline: true,
      host: options.host,
      repository: { root: resolve(process.cwd()), inRepository: false, ownFolderInstead: false },
    });
  }
  let input: StopHookInput;
  try {
    const parsed: unknown = JSON.parse(stdinText);
    // Cursor sends a different stdin shape (status, loop_count) than Claude (stop_hook_active, session_id).
    input = options.host === 'cursor' ? parseCursorStopInput(parsed) : parseStopHookInput(parsed);
  } catch {
    await emitProtocolAllow(own, { message: options.host === 'codex' ? CODEX_INVALID_INPUT_MESSAGE : INVALID_INPUT_MESSAGE }, options);
    return 0;
  }
  if (searchOutOfTime && own.deadline !== undefined) {
    return superviseStop(input, own, options, own.deadline, () => NO_CHECKS);
  }
  return ports === undefined ? runStopHookInWorker(input, own, options) : runStopHook(input, own, options);
}

// The checks of a stop whose repository search ran out of time: none. They never answer, so the
// deadline, already reached, gives its answer.
const NO_CHECKS: StopChecks = {
  work: new Promise<number>(noop),
  closeBrowser: async () => {},
  checkCommand: () => 'usabl check',
};

// ---- the checks in a worker ----
//
// A timer fires only between pieces of work in its thread. Code that runs for minutes in one piece,
// such as a slow pattern match on a long line that an agent wrote, would hold the deadline back
// until the host ends the hook, and a hook the host ends lets the stop go on with nothing checked.
// So the stop-hook command runs the checks in a worker thread. This thread keeps the deadline,
// reads nothing, and checks nothing. The worker reads for itself, and sends every write of the
// answer here: the output, the receipt, the bypass file it removes, and the session pins. This
// thread writes each one through the same claim as the checks in this thread use (see
// claimedPorts), so only one answer reaches the host, and nothing the worker sends after the
// deadline took the answer is written. At the deadline this thread asks the worker to close the
// browser, waits a short time, ends the worker, and ends the process.

/** What the worker starts with. Plain data, so it reaches the worker as it is. */
export interface StopWorkerData {
  input: StopHookInput;
  options: StopHookOptions;
  // The repository this thread found, so the worker checks the one the answer names.
  repository: HookRepository;
}

/** One write of the answer that the worker asks this thread to make. */
type WorkerWrite =
  | { op: 'stdout' | 'stderr'; text: string }
  | { op: 'writeFile'; path: string; contents: string }
  | { op: 'mkdir' | 'unlink'; path: string }
  | { op: 'pinCreate' | 'pinReplace'; name: string; contents: string };

type FromWorker =
  | { type: 'write'; id: number; write: WorkerWrite }
  | { type: 'check-command'; value: CheckCommand }
  | { type: 'answered'; code: number }
  | { type: 'failed'; message: string }
  | { type: 'browser-closed' };

// Why a write failed. A refused receipt write keeps its path, so the receipt notice names it.
interface WriteFailure {
  message: string;
  refusedPath?: string;
}

type ToWorker =
  | { type: 'start'; data: StopWorkerData }
  | { type: 'reply'; id: number; value: unknown }
  | { type: 'reply'; id: number; failure: WriteFailure }
  | { type: 'close-browser' };

function applyWrite(ports: StopHookRunnerPorts, write: WorkerWrite): Promise<unknown> {
  switch (write.op) {
    case 'stdout':
      return Promise.resolve(ports.stdoutWrite(write.text));
    case 'stderr':
      return Promise.resolve(ports.stderrWrite(write.text));
    case 'writeFile':
      return ports.fs.writeFile(write.path, write.contents);
    case 'mkdir':
      return ports.fs.mkdir(write.path);
    case 'unlink':
      return ports.fs.unlink(write.path);
    case 'pinCreate':
      return ports.pins.create(write.name, write.contents);
    case 'pinReplace':
      return ports.pins.replace(write.name, write.contents);
  }
}

function writeFailure(err: unknown): WriteFailure {
  if (err instanceof ReceiptWriteRefused) {
    return { message: err.message, refusedPath: err.path };
  }
  return { message: errorMessage(err) };
}

function failureError(failure: WriteFailure): Error {
  const path = failure.refusedPath;
  return path === undefined ? new Error(failure.message) : new ReceiptWriteRefused(path, failure.message.slice(path.length + 1));
}

/**
 * Runs one stop with its checks in a worker thread, and the deadline in this one. See runStopHook
 * for the deadline's rules, which are the same here.
 */
async function runStopHookInWorker(
  input: StopHookInput,
  ports: StopHookRunnerPorts,
  options: StopHookOptions,
): Promise<number> {
  const deadline = ports.deadline;
  const repository = ports.repository;
  if (deadline === undefined || repository === undefined) {
    // Only the stop-hook command's own ports come here, and they always carry both.
    throw new Error('the stop-hook command built ports without a deadline or a repository');
  }
  const data: StopWorkerData = { input, options, repository };
  return superviseStop(input, ports, options, deadline, (claimed) => checksInWorker(claimed, data, takeStopHookWorker()));
}

function checksInWorker(claimed: StopHookRunnerPorts, data: StopWorkerData, started: StartedWorker): StopChecks {
  const { worker } = started;
  let command: CheckCommand = 'usabl check';
  let wroteOutput = false;
  // True once the worker answered or failed. Anything it does after that adds no answer.
  let settled = false;
  // The writes are made one after another, in the order the worker sent them.
  let writes: Promise<unknown> = Promise.resolve();
  const send = (message: ToWorker): void => {
    try {
      worker.postMessage(message);
    } catch {
      // The worker has ended, so nothing waits for the reply.
    }
  };
  const ended = started.exited.then(noop);
  let browserClosed: () => void = noop;
  const closed = new Promise<void>((resolve) => {
    browserClosed = resolve;
  });
  let closing: Promise<void> | null = null;

  const work = new Promise<number>((resolve, reject) => {
    // A worker that failed before it answered gets the answer a failed check gets, unless the
    // checks already wrote some of theirs, or the deadline holds the answer.
    const failed = (error: string): void => {
      if (settled) return;
      settled = true;
      if (wroteOutput) {
        resolve(0);
        return;
      }
      emitProtocolAllow(claimed, { message: hookErrorMessage(error, command) }, data.options).then(() => resolve(0), reject);
    };
    worker.on('message', (message: FromWorker) => {
      if (message.type === 'write') {
        if (message.write.op === 'stdout' || message.write.op === 'stderr') wroteOutput = true;
        const write = message.write;
        writes = writes.then(
          () =>
            applyWrite(claimed, write).then(
              (value) => send({ type: 'reply', id: message.id, value }),
              (err: unknown) => send({ type: 'reply', id: message.id, failure: writeFailure(err) }),
            ),
          noop,
        );
      } else if (message.type === 'check-command') {
        command = message.value;
      } else if (message.type === 'answered') {
        settled = true;
        writes.then(() => resolve(message.code), noop);
      } else if (message.type === 'failed') {
        writes.then(() => failed(message.message), noop);
      } else {
        browserClosed();
      }
    });
    void started.failed.then((err) => writes.then(() => failed(errorMessage(err)), noop));
    void started.exited.then((code) =>
      writes.then(() => failed(`the worker that runs the checks ended with exit code ${code} before it answered`), noop),
    );
  });
  send({ type: 'start', data });

  return {
    work,
    closeBrowser: () => {
      closing ??= (async () => {
        send({ type: 'close-browser' });
        await Promise.race([closed, ended]);
      })();
      return closing;
    },
    checkCommand: () => command,
    end: async () => {
      await worker.terminate();
    },
  };
}

/**
 * The worker side of a stop. It runs the checks with ports that read for themselves and send every
 * write of the answer to the thread that keeps the deadline. `adjust` changes the ports the checks
 * get; only a test's worker passes it.
 */
export async function runStopHookWorker(
  port: MessagePort,
  data: StopWorkerData,
  adjust: (ports: StopHookRunnerPorts) => StopHookRunnerPorts = (ports) => ports,
): Promise<void> {
  let nextId = 0;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  const ask = (write: WorkerWrite): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      pending.set(id, { resolve, reject });
      port.postMessage({ type: 'write', id, write } satisfies FromWorker);
    });

  let command: CheckCommand = 'usabl check';
  const state: StopRunState = {
    deps: null,
    get checkCommand(): CheckCommand {
      return command;
    },
    set checkCommand(value: CheckCommand) {
      command = value;
      port.postMessage({ type: 'check-command', value } satisfies FromWorker);
    },
  };
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= closeBrowser(state)
      .catch(noop)
      .then(() => port.postMessage({ type: 'browser-closed' } satisfies FromWorker));
    return closing;
  };
  port.on('message', (message: ToWorker) => {
    if (message.type === 'close-browser') {
      void close();
      return;
    }
    if (message.type !== 'reply') return;
    const waiting = pending.get(message.id);
    pending.delete(message.id);
    if (waiting === undefined) return;
    if ('failure' in message) waiting.reject(failureError(message.failure));
    else waiting.resolve(message.value);
  });

  const own = makeStopHookRunnerPorts({ repository: data.repository });
  const ports = adjust({
    ...own,
    fs: {
      readFile: (path) => own.fs.readFile(path),
      writeFile: async (path, contents) => {
        await ask({ op: 'writeFile', path, contents });
      },
      mkdir: async (path) => {
        await ask({ op: 'mkdir', path });
      },
      unlink: async (path) => {
        return (await ask({ op: 'unlink', path })) === true;
      },
    },
    pins: {
      read: (name) => own.pins.read(name),
      locate: (name) => own.pins.locate(name),
      create: async (name, contents) => (await ask({ op: 'pinCreate', name, contents })) as PinWriteResult,
      replace: async (name, contents) => (await ask({ op: 'pinReplace', name, contents })) as PinWriteResult,
    },
    stdoutWrite: async (text) => {
      await ask({ op: 'stdout', text });
    },
    stderrWrite: async (text) => {
      await ask({ op: 'stderr', text });
    },
  });

  try {
    const code = await runStopChecks(data.input, ports, data.options, state);
    port.postMessage({ type: 'answered', code } satisfies FromWorker);
  } catch (err) {
    port.postMessage({ type: 'failed', message: errorMessage(err) } satisfies FromWorker);
  }
  await close();
}

// This entry point is older than the Codex hook, and it reads --cursor only. The Codex hook runs
// usabl stop-hook --codex through the command line, which reads --codex there.
export async function main(): Promise<number> {
  const host: StopHookHost = process.argv.includes('--cursor') ? 'cursor' : 'claude';
  return runStopHookFromStdin(await readStdin(), undefined, { host });
}
