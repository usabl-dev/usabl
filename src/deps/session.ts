/**
 * The authenticated session usabl scans with: a Playwright storage state file named by the
 * `USABL_STORAGE_STATE` environment variable, or, when that is unset, the file `usabl session`
 * saved at SESSION_STATE_PATH. The saved file is never loaded when a trusted ref is set or in CI.
 *
 * Why an environment variable and not a flag or a config field. Two of the three operator
 * surfaces have no argv at all (the Claude Stop hook and the Vite overlay both build Deps
 * from a config file), so a flag would leave them unable to reach a login-gated screen. A
 * config field is worse: the file holds live session cookies and tokens, and a path sitting
 * in committed config invites someone to commit the file it points at. A path to a storage
 * state never enters committed config.
 *
 * The variable can name a file git tracks, such as a test session a team commits. usabl uses it only when it
 * is the same as at the trusted base. See session-source.ts.
 *
 * This unit resolves the path and reads the file once. It reads session contents for four
 * purposes and no others: confirming the file parses, reading cookie expiry times to tell a live
 * session from a dead one, comparing a tracked file with the trusted branch, and handing the parsed
 * contents to the browser, which then never reads the file by its path. It never puts the path, a cookie
 * value, or any other content into a message, because all of them can be private.
 */
import { execFile } from 'node:child_process';
import type { BrowserContextOptions } from 'playwright';
import { lstat, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gitProcess } from './git-environment.js';
import { readRegularFile, readRegularText, type ReadRefusals } from './regular-file.js';
import { sessionSourceProblem, type FindTrustedBase, type SessionSourceProblem } from './session-source.js';
import { heldInAnotherCase, trackedFile } from './tracked-file.js';
import { promisify } from 'node:util';

export const STORAGE_STATE_ENV_VAR = 'USABL_STORAGE_STATE';

// Where `usabl session` saves the signed-in state, relative to the repository root. The folder is
// usabl's local state folder, which a repository ignores as a whole. The folder is made 0700 and
// the file 0600, because the file holds live session cookies.
export const SESSION_STATE_DIR = '.usabl/session';
export const SESSION_STATE_PATH = `${SESSION_STATE_DIR}/storage-state.json`;
// The one line a repository adds to .gitignore so the session file can never be committed.
export const SESSION_GITIGNORE_LINE = '.usabl/';

/**
 * What git says about a path, for the one question that matters for a credential: could it be
 * committed? `ignored` is the only answer that lets a session file be written or loaded inside a
 * repository. `tracked` means git already holds the file, whatever .gitignore says, and
 * `tracked-other-case` that it holds the file under a name in another letter case, on a file system that
 * reads both names as one file. `outside` means the path is not in this repository, so this repository
 * cannot commit it. `unknown` means git could not answer: no repository, no git, or another repository at
 * a folder above the file holds it. It is never read as ignored.
 */
export type GitIgnoreState = 'ignored' | 'tracked' | 'tracked-other-case' | 'not-ignored' | 'outside' | 'unknown';

const execFileAsync = promisify(execFile);

function exitCodeOf(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const code = Reflect.get(error, 'code');
  return typeof code === 'number' ? code : null;
}

/**
 * What git's index says about a file git ignores, by its name from the top folder. git compares a name
 * letter by letter, and on macOS and Windows a file system reads .USABL and .usabl as one folder by
 * default. So a file git tracks as .USABL/session/storage-state.json is at the saved session's path
 * there, and it is the repository's, not the person's own. For .usabl/session/storage-state.json git says
 * only that it ignores it, so this check is needed. git gave no error for the path, so no folder in it is
 * a link.
 */
async function ignoredFileState(root: string, name: string): Promise<GitIgnoreState> {
  const tracked = await trackedFile(root, name);
  if (tracked === 'untracked') {
    return 'ignored';
  }
  if (tracked !== 'tracked') {
    return 'unknown';
  }
  try {
    // This repository does not hold the name itself. When it holds none in another case, a repository in
    // a folder above the file holds it, and usabl answers as it does for a submodule.
    return (await heldInAnotherCase(root, name)) ? 'tracked-other-case' : 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function gitIgnoreState(cwd: string, path: string): Promise<GitIgnoreState> {
  let root: string;
  try {
    const git = gitProcess(cwd);
    const { stdout } = await execFileAsync(git.file, ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', env: git.env });
    root = stdout.trim();
  } catch {
    return 'unknown';
  }
  const absolute = resolve(cwd, path);
  const fromRoot = relative(root, absolute);
  if (fromRoot === '' || fromRoot.startsWith('..') || isAbsolute(fromRoot)) {
    return 'outside';
  }
  // A tracked file is never reported by check-ignore, so ask about tracking first. That way the
  // message can name the command that untracks it, not only the .gitignore line.
  try {
    const git = gitProcess(root);
    await execFileAsync(git.file, ['ls-files', '--error-unmatch', '--', fromRoot], { cwd: root, env: git.env });
    return 'tracked';
  } catch (error) {
    if (exitCodeOf(error) !== 1) {
      return 'unknown';
    }
  }
  try {
    const git = gitProcess(root);
    await execFileAsync(git.file, ['check-ignore', '--quiet', '--', fromRoot], { cwd: root, env: git.env });
  } catch (error) {
    return exitCodeOf(error) === 1 ? 'not-ignored' : 'unknown';
  }
  return ignoredFileState(root, fromRoot.split(sep).join('/'));
}

/**
 * Why a session file inside the repository must not be written or loaded, with the fix, or null
 * when git ignores it. The path in the message is the fixed repository path, never a private one.
 */
export function sessionIgnoreProblem(state: GitIgnoreState, path: string): string | null {
  if (state === 'ignored' || state === 'outside') {
    return null;
  }
  if (state === 'tracked') {
    return `git already tracks ${path}, so the session in it would be committed. Run git rm --cached ${path}, add the line ${SESSION_GITIGNORE_LINE} to .gitignore, and sign in again with usabl session.`;
  }
  if (state === 'tracked-other-case') {
    // git rm finds nothing under the usual name. With icase, git matches ASCII letters in any case, but
    // not in the name of the folder the command runs in, and a few other letters read as ASCII ones on
    // such a file system. So the text names a second step, from the top folder. There quotepath=off makes
    // git print a letter outside ASCII as it is, not in an escaped form git rm does not find. The text
    // never prints the name git holds, because that is the repository's text and not usabl's.
    return (
      `git already tracks ${path} under a name in another letter case, and this file system reads both names as one file, so the session in it would be committed. ` +
      `Run git rm --cached ":(icase)${path}", commit the removal, and sign in again with usabl session. ` +
      'If git says that no file matches, go to the top folder of the repository, list the names git holds with git -c core.quotepath=off ls-files, ' +
      `and find the one that ends with ${path} in another letter case. Run git rm --cached with that name in that folder, commit the removal, and sign in again with usabl session.`
    );
  }
  if (state === 'not-ignored') {
    return `git does not ignore ${path}, so the session in it could be committed. Add the line ${SESSION_GITIGNORE_LINE} to .gitignore.`;
  }
  return (
    `usabl could not confirm that git ignores ${path}: this folder is not a git repository, git is not installed, or git failed, took too long, or gave no clear answer. ` +
    'usabl keeps a session file only where git ignores it. Run usabl from the repository root. If it says this again there, run git status to see whether git works.'
  );
}

// Group and other permission bits. Any of them set means another account on the machine can read
// or change the session file. Windows has no such bits, so the check is skipped there.
export function sessionModeProblem(mode: number, pathForFix: string): string | null {
  if (process.platform === 'win32' || (mode & 0o077) === 0) {
    return null;
  }
  return `other users on this machine can read ${pathForFix === SESSION_STATE_PATH ? pathForFix : 'the session file'}, and it holds live session cookies. Run chmod 600 ${pathForFix}.`;
}

export type EnvReader = Readonly<Record<string, string | undefined>>;

/**
 * The raw operator intent: a trimmed path, or null for "no session configured". An empty or
 * whitespace-only value is unset. Shells set a variable to the empty string in ways nobody
 * means as a session (an unset variable expanded into an export, a cleared CI variable), and
 * treating that as a path would turn a no-session run into a hard failure.
 */
export function readStorageStateEnv(env: EnvReader): string | null {
  const raw = env[STORAGE_STATE_ENV_VAR];
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Why a run must not load the saved session file, or null when it may.
 *
 * A run with a trusted ref is the pull request gate, and a run in CI may be one. There the checkout
 * holds the code under review, and the gate starts that code (npm run dev) before the judge scans.
 * That code can write the saved file, and the same pull request can make git ignore it, so the
 * ignore rule proves nothing. Loading it would let the pull request choose the signed-in state the
 * judge scans. In those runs only USABL_STORAGE_STATE, which the trusted workflow sets from a
 * secret, can sign the judge in.
 *
 * CI is the standard CI variable that hosted runners set. Any value other than empty, false, or 0
 * counts, so an unusual spelling errs toward not loading the file.
 */
export function savedSessionBlock(options: { env: EnvReader; trustedRef?: string | undefined }): 'trusted-ref' | 'ci' | null {
  if (options.trustedRef !== undefined) {
    return 'trusted-ref';
  }
  const ci = options.env['CI']?.trim().toLowerCase();
  if (ci !== undefined && ci !== '' && ci !== 'false' && ci !== '0') {
    return 'ci';
  }
  return null;
}

/**
 * Whether a parsed storage state has nothing left in it that could authenticate anything.
 *
 * This refuses a run, so the bar is not "probably dead". It is "there is nothing here that could
 * possibly work". Four conditions must all hold:
 *
 *   1. Every cookie in the file carries a real expiry. Playwright writes a negative `expires` for a
 *      session cookie, which dies with the browser and states no expiry to judge. One session
 *      cookie, or one cookie with no `expires` field at all, could still be carrying the session,
 *      so it makes the whole file unjudgeable.
 *   2. There is at least one such cookie, and every one of them is already past. A file with no
 *      cookies at all says nothing.
 *   3. No origin holds any local storage or any IndexedDB. A bearer or refresh token is recorded in
 *      local storage as an opaque name and value with no expiry field, and Playwright also records
 *      and restores IndexedDB per origin, which is where token libraries that outgrew local storage
 *      keep their state. Either one is a thing that might still authenticate.
 *   4. The state declares no top-level `credentials`. Playwright records virtual authenticator
 *      credentials there, which is how a passkey session is carried, and they have no expiry to
 *      judge at all.
 *
 * The consequence is deliberate: this errs entirely toward letting a dead session through. A
 * session cookie beside a stale dated cookie is not refused. One IndexedDB entry, one local storage
 * entry, or one passkey credential beside a wall of expired cookies is not refused. A missed dead
 * session is caught at scan time by the rules in providers/redirected.ts, which measure the page
 * rather than guessing from a file. A false refusal has no such backstop: it stops a working run.
 *
 * What this check can see: expiry times the file itself states, and whether the other stores are
 * empty.
 *
 * What this check cannot see: whether the server still honours a cookie that has not expired,
 * whether a token in local storage or IndexedDB is live, whether a passkey credential still
 * authenticates, whether a cookie is scoped to the origin being scanned, and any session ended
 * server side ahead of its stated dates.
 *
 * `nowMs` is milliseconds since the Unix epoch and must be finite. Infinity would put every expiry
 * in the past and refuse every session; NaN would fail every comparison and accept every session.
 * Both are programmer errors in the caller's clock and neither may be answered with a boolean.
 *
 * Exported so the rule is testable on its own, without a file or a clock.
 */
export function isStorageStateExpired(parsed: unknown, nowMs: number): boolean {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new TypeError('isStorageStateExpired needs a finite millisecond timestamp');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return false;
  }
  if (holdsAnyOriginState(Reflect.get(parsed, 'origins'))) {
    return false;
  }
  if (holdsAnyCredential(Reflect.get(parsed, 'credentials'))) {
    return false;
  }
  const cookies: unknown = Reflect.get(parsed, 'cookies');
  if (!Array.isArray(cookies)) {
    return false;
  }
  const nowSeconds = nowMs / 1000;
  let dated = 0;
  for (const cookie of cookies) {
    if (typeof cookie !== 'object' || cookie === null) {
      // Not a cookie shape this understands, so the file is not one this may rule on.
      return false;
    }
    const expires: unknown = Reflect.get(cookie, 'expires');
    if (typeof expires !== 'number' || !Number.isFinite(expires) || expires <= 0) {
      // A session cookie, or a cookie with no usable expiry. It could still be carrying the
      // session, so nothing here can be called dead.
      return false;
    }
    if (expires > nowSeconds) {
      return false;
    }
    dated += 1;
  }
  return dated > 0;
}

/**
 * Whether any origin in a storage state holds local storage or IndexedDB. A permissive read on
 * purpose: anything that is not confidently empty counts as holding something, because the caller
 * uses this only to decide not to refuse.
 */
function holdsAnyOriginState(origins: unknown): boolean {
  if (origins === undefined || origins === null) {
    return false;
  }
  if (!Array.isArray(origins)) {
    // Present in some shape this does not understand. Treat it as holding something.
    return true;
  }
  return origins.some((origin) => {
    if (typeof origin !== 'object' || origin === null) {
      return true;
    }
    return (
      holdsAnyEntry(Reflect.get(origin, 'localStorage')) ||
      holdsAnyEntry(Reflect.get(origin, 'indexedDB'))
    );
  });
}

/** Whether a per-origin store records anything. Absent is empty; any other unknown shape is not. */
function holdsAnyEntry(entries: unknown): boolean {
  if (entries === undefined || entries === null) {
    return false;
  }
  return !Array.isArray(entries) || entries.length > 0;
}

/**
 * Whether the state declares any virtual authenticator credential. Playwright records these at the
 * top level and restores them into the browser, so one is a passkey the state can still sign with.
 */
function holdsAnyCredential(credentials: unknown): boolean {
  return holdsAnyEntry(credentials);
}

/**
 * Resolve the storage state a run should open its browser contexts with.
 *
 * Precedence: an explicit path from the caller wins over the environment. Bespoke measurement
 * scripts already pass one directly, and a stray variable in the operator's shell must not
 * silently redirect a script that was told exactly which session to use.
 *
 * An unreadable, unparseable, or expired environment path fails here, at composition, rather
 * than at scan time. Failing late is how issue #152 happened: the check runner turns a browser
 * open failure into a not-covered coverage gap, so a bad session path would be absorbed into a
 * minted verdict instead of stopping the run, and Playwright's own ENOENT message would
 * carry the path into the Result JSON that gets posted as a pull request comment. An
 * operator who exported the variable asked for an authenticated scan, so the honest outcome
 * of a path usabl cannot read is a loud stop, never a signed-out scan wearing a verdict.
 *
 * An expired session is the same failure wearing a readable file. Every byte parses, so nothing
 * upstream objects, and the browser opens the application's sign-in page instead of the screen
 * that was asked for. Stopping here costs one file read and no browser at all.
 *
 * The explicit caller path is not checked here. It is a programmatic argument, its caller
 * owns its own error handling, and validating it would change behaviour this fix does not own.
 *
 * `now` is milliseconds since the Unix epoch and defaults to the wall clock. It is a parameter
 * so the expiry rule can be tested against a fixed instant.
 */
export async function resolveStorageStatePath(options: StorageStateOptions): Promise<string | null> {
  if (options.explicit !== undefined) {
    return options.explicit;
  }
  return (await resolveStorageState(options))?.path ?? null;
}

/** A storage state's contents as Playwright takes them, never its path. */
export type StorageStateContents = Exclude<NonNullable<BrowserContextOptions['storageState']>, string>;

/**
 * The storage state a run opens its browser contexts with, as usabl read it: the parsed contents,
 * and the path only so an error that quotes it can be rewritten. The browser gets the contents, so
 * it never reads the file again by its path: a file swapped after usabl checked it, such as a named
 * pipe that would hold that read, never reaches a context.
 *
 * The rules are resolveStorageStatePath's. An explicit caller path is read here too, because the
 * browser takes only contents: a file that cannot be read, or that is not JSON, stops the run, and
 * the message names no path. Its expiry is not checked, as before.
 */
export async function resolveStorageState(options: StorageStateOptions): Promise<{ path: string; contents: StorageStateContents } | null> {
  if (options.explicit !== undefined) {
    let raw: string;
    try {
      raw = await readRegularText(options.explicit);
    } catch {
      throw new Error('usabl cannot read the session file it was given. Pass a readable Playwright storage state JSON file.');
    }
    try {
      return { path: options.explicit, contents: JSON.parse(raw) as StorageStateContents };
    } catch {
      throw new Error('The session file usabl was given is not JSON, so it is not a Playwright storage state.');
    }
  }
  return resolveFromEnvironment(options);
}

interface StorageStateOptions {
  explicit?: string | undefined;
  env: EnvReader;
  now?: number;
  // The repository root. When it is given and the variable is unset, the file `usabl session`
  // saved there is used if it exists. When it is absent, only the variable is read, as before.
  cwd?: string;
  // Asks git whether a path could be committed. A port so tests need no repository.
  gitIgnoreState?: (cwd: string, path: string) => Promise<GitIgnoreState>;
  // Where a warning goes, such as a session file other users can read.
  warn?: (line: string) => void;
  // The ref the run is judged against. When it is set, or the run is in CI, the saved file is
  // never loaded. See savedSessionBlock.
  trustedRef?: string | undefined;
  // Where the read of the saved session records its path when the path is not a regular file.
  refusals?: ReadRefusals;
  // The Stop hook passes true. usabl then also refuses any saved session in CI, where other runs go on
  // without it, and what is in the place of the session, as every run does outside CI. See
  // savedSessionPlaceProblem. A stop never checks signed out while anything is at the path.
  strictSavedSession?: boolean;
  // Finds what a session file git tracks is compared with, when the variable names one. See
  // session-base.ts. Absent means there is nothing to compare with, and then usabl does not use the file.
  trustedBase?: FindTrustedBase;
}

/**
 * Why usabl refuses a session. For the saved one: what git says about it, a read that failed, a run in CI,
 * a file or a link where its folder belongs, or a link at its path that leads nowhere. For the file the
 * variable names: why usabl does not use it, as session-source.ts found.
 */
export type SessionRefusal = GitIgnoreState | 'unreadable' | 'ci' | 'not-a-folder' | 'dead-link' | VariableRefusal;

export type VariableRefusal = `variable-${SessionSourceProblem}`;

/** Whether a refusal is about the file USABL_STORAGE_STATE names, and not about the saved session. */
export function isVariableRefusal(refusal: SessionRefusal): refusal is VariableRefusal {
  return refusal.startsWith('variable-');
}

const TRACKED_AND = 'git tracks it, or a link on its path, and ';
const OWN_FILE = `Point ${STORAGE_STATE_ENV_VAR} at your own session file, outside the repository.`;
const NO_COMMIT = `${TRACKED_AND}usabl found no commit on the trusted branch to compare it with. ${OWN_FILE} If the repository keeps a test session on purpose, name the trusted branch with usabl check --trusted-ref`;

// Why usabl does not use the file the variable names, and what to do. The text is fixed. It holds no path,
// because a path can name a private location.
const SOURCE_TEXT: Record<SessionSourceProblem, string> = {
  changed: `${TRACKED_AND}it is not the same as on the trusted branch. ${OWN_FILE} If the repository keeps a test session on purpose, get the new one onto the trusted branch first, then update this branch.`,
  filtered: `git tracks it, and a git filter is set for it, so the bytes on disk are not the bytes git stores. usabl does not run git filters, so it cannot compare them. Keep the session file outside the repository, and point ${STORAGE_STATE_ENV_VAR} at it there.`,
  'no-base': `${NO_COMMIT}. Or fetch all branches of origin with their full history, then run git remote set-head origin --auto, which records the default branch of origin.`,
  'no-origin': `${NO_COMMIT}.`,
  'inner-repository': `a repository inside this one tracks it, or a link on its path, and usabl compares only the files of this repository. ${OWN_FILE}`,
  superproject: `it, or a link on its path, is tracked in the repository this one is a submodule of, and usabl compares only the files of this repository. Keep the session file outside both repositories, and point ${STORAGE_STATE_ENV_VAR} at it there.`,
  'no-answer': `git gave no clear answer about it. Run git status to see whether git works, then run usabl again. Or point ${STORAGE_STATE_ENV_VAR} at a file outside the repository.`,
};

function variableRefusal(problem: SessionSourceProblem): SavedSessionRefused {
  return new SavedSessionRefused(`variable-${problem}`, `usabl will not use the session file ${STORAGE_STATE_ENV_VAR} names: ${SOURCE_TEXT[problem]}`);
}

/** Why a run refuses the file at a path the variable names, or null when it may use it. For usabl doctor. */
export async function variableSourceProblem(
  path: string,
  options: { cwd: string; trustedBase: FindTrustedBase },
): Promise<SavedSessionRefused | null> {
  const bytes = await readRegularFile(path).catch(() => null);
  const problem = await sessionSourceProblem(path, bytes, options.cwd, options.trustedBase);
  return problem === null ? null : variableRefusal(problem);
}

/**
 * Something is at the saved session's path, or where its folder belongs, or at the path the variable
 * names, and usabl will not use it, because it may not be the person's own or because the run is in CI. A
 * run that went on without it would check what a signed-out visitor sees. The Stop hook blocks on this
 * error, and lets a stop go on after
 * most others. The message is fixed text: it names only paths usabl chose. A session that is expired or
 * not JSON raises a plain error, because git ignores that file, so it is the person's own.
 */
export class SavedSessionRefused extends Error {
  constructor(
    readonly refusal: SessionRefusal,
    message: string,
  ) {
    super(message);
  }
}

async function resolveFromEnvironment(options: StorageStateOptions): Promise<{ path: string; contents: StorageStateContents } | null> {
  const path = readStorageStateEnv(options.env);
  if (path === null) {
    if (options.cwd === undefined) {
      return null;
    }
    const block = savedSessionBlock(options);
    // Asked before the session is read, so a link with a session behind it gives the same answer. A stop
    // asks in CI too, because git can put another file in place of the session there as anywhere else.
    if (block === null || options.strictSavedSession === true) await refuseWhatIsInPlace(options.cwd);
    if (block !== null) {
      if (options.strictSavedSession === true && (await savedSessionThere(options.cwd))) {
        throw new SavedSessionRefused(
          'ci',
          `usabl will not use the saved session at ${SESSION_STATE_PATH}, because this run is in CI (the CI variable is set). Here only ${STORAGE_STATE_ENV_VAR} can sign in. Point it at a Playwright storage state JSON file, or unset CI if this is not a CI run.`,
        );
      }
      await reportSkippedSavedSession(options.cwd, block, options.warn);
      return null;
    }
    return resolveSavedSession({ ...options, cwd: options.cwd });
  }
  const bytes = await readRegularFile(path).catch(() => null);
  if (options.cwd !== undefined) {
    // Asked about the very bytes the run signs in with, and before a failed read ends the run, so a tracked
    // entry usabl cannot read gets the same answer as one it can.
    const problem = await sessionSourceProblem(path, bytes, options.cwd, options.trustedBase ?? (async () => 'no-origin'));
    if (problem !== null) throw variableRefusal(problem);
  }
  if (bytes === null) {
    // The path is deliberately absent from this message. It can name a private location, and
    // the operator who set the variable is the one person who can already read its value.
    throw new Error(
      `${STORAGE_STATE_ENV_VAR} is set but usabl cannot read the file it names. Point it at a readable Playwright storage state JSON file, or unset it to scan signed out.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    // Contents are never quoted back for the same reason: this file holds live session tokens.
    throw new Error(
      `${STORAGE_STATE_ENV_VAR} names a file that is not JSON. Point it at a Playwright storage state JSON file (see "playwright storageState"), or unset it to scan signed out.`,
    );
  }
  if (isStorageStateExpired(parsed, options.now ?? Date.now())) {
    // No cookie value, no origin, and no path reaches this message. Only the fact of expiry does.
    throw new Error(
      `${STORAGE_STATE_ENV_VAR} names a Playwright storage state whose session has expired. Everything usabl can check in that file is spent: every cookie carries an expiry, every one of those is already past, no origin holds local storage or IndexedDB, and there are no stored credentials. Mint a new session, point ${STORAGE_STATE_ENV_VAR} at the new file, and run usabl again, or unset ${STORAGE_STATE_ENV_VAR} to scan signed out on purpose. The path is not printed here because it can name a private location.`,
    );
  }
  return { path, contents: parsed as StorageStateContents };
}

/**
 * Say once that a saved session file exists and was not used, so an operator knows why the run is
 * signed out. Only the file's existence is checked. Nothing in it is read, and only the fixed path
 * usabl chose is named.
 */
async function reportSkippedSavedSession(
  cwd: string,
  block: 'trusted-ref' | 'ci',
  warn: ((line: string) => void) | undefined,
): Promise<void> {
  try {
    await stat(join(cwd, SESSION_STATE_PATH));
  } catch {
    return;
  }
  const why = block === 'trusted-ref' ? 'this run has a trusted ref' : 'this run is in CI';
  warn?.(
    `usabl: not using the saved session at ${SESSION_STATE_PATH}, because ${why}. Here only ${STORAGE_STATE_ENV_VAR} can sign in, so this run scans signed out.`,
  );
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
}

// Whether a link is at a path, something else, or nothing. It never follows the link. A lookup that
// fails for another reason than a missing path is thrown.
async function entryKind(path: string): Promise<'folder' | 'link' | 'file' | 'nothing'> {
  try {
    const found = await lstat(path);
    if (found.isSymbolicLink()) return 'link';
    return found.isDirectory() ? 'folder' : 'file';
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 'nothing';
    throw error;
  }
}

// Whether a link leads to nothing: the target is missing, is below a file, or is the link itself.
async function leadsNowhere(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return true;
    throw error;
  }
}

/**
 * What is in the place of the saved session, as the refusal of a run, or null when the place is usable.
 * usabl keeps the session in real folders. git ignores them, and git may delete an ignored file to put a
 * committed file or link in its place, with no message. So this check is needed: something else in the
 * session's place does not mean that the person has no session, and a run must not read it that way.
 *
 * A file or a link at either folder is refused, wherever the link leads, and so is a link at the session
 * file that leads nowhere. Who made it does not count, and git is not asked, because git's index does not
 * always hold what is there. The text is usabl's own: it names one of three fixed paths and no value.
 */
export async function savedSessionPlaceProblem(cwd: string): Promise<SavedSessionRefused | null> {
  const refusal = (reason: 'not-a-folder' | 'dead-link', what: string, path: string): SavedSessionRefused => {
    const [found, kept] = reason === 'dead-link' ? [`${what} that leads nowhere`, 'file'] : [what, 'folder'];
    return new SavedSessionRefused(
      reason,
      `usabl cannot look for a saved session, because a ${found} is at ${path}. usabl keeps the session in a ${kept} there. ` +
        `If git put the ${what} in place, it may have deleted a saved session to do so. ` +
        `Remove the ${what}, with git rm if git tracks it. Then run usabl session again if a screen here needs a sign-in.`,
    );
  };
  // The outer folder first.
  for (const path of ['.usabl', SESSION_STATE_DIR]) {
    const kind = await entryKind(join(cwd, path));
    if (kind === 'nothing') return null;
    if (kind !== 'folder') return refusal('not-a-folder', kind === 'link' ? 'symbolic link' : 'file', path);
  }
  const file = join(cwd, SESSION_STATE_PATH);
  const dead = (await entryKind(file)) === 'link' && (await leadsNowhere(file));
  return dead ? refusal('dead-link', 'symbolic link', SESSION_STATE_PATH) : null;
}

// Whether anything is at the saved session's path. A path usabl cannot look up counts, because a session
// may be there.
async function savedSessionThere(cwd: string): Promise<boolean> {
  try {
    return (await entryKind(join(cwd, SESSION_STATE_PATH))) !== 'nothing';
  } catch {
    return true;
  }
}

function unreadableSession(): SavedSessionRefused {
  return new SavedSessionRefused(
    'unreadable',
    `usabl cannot read the saved session at ${SESSION_STATE_PATH}. Check its permissions, or delete it and sign in again with usabl session.`,
  );
}

type SavedSessionOptions = StorageStateOptions & { cwd: string };

// Refuses the run when something is in the place of the saved session.
async function refuseWhatIsInPlace(cwd: string): Promise<void> {
  let problem: SavedSessionRefused | null;
  try {
    problem = await savedSessionPlaceProblem(cwd);
  } catch {
    // A session may be there, and usabl cannot look.
    throw unreadableSession();
  }
  if (problem !== null) throw problem;
}

/**
 * The session file `usabl session` saved, checked the same way the variable's file is, plus one
 * rule of its own: it sits inside the repository, so it is used only when git ignores it. A file
 * git would commit stops the run with the fix. Loading it would put a credential one `git add`
 * away from a pull request, and in a CI checkout it can only be there because someone committed
 * it. A file other users can read is used, with a warning that names the fix.
 */
async function resolveSavedSession(options: SavedSessionOptions): Promise<{ path: string; contents: StorageStateContents } | null> {
  const absolute = join(options.cwd, SESSION_STATE_PATH);
  let raw: string;
  try {
    // A pipe at the path is refused without waiting, never read as an empty file.
    raw = await readRegularText(absolute, { name: SESSION_STATE_PATH, ...(options.refusals === undefined ? {} : { refusals: options.refusals }) });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw unreadableSession();
  }
  const ignoreState = await (options.gitIgnoreState ?? gitIgnoreState)(options.cwd, SESSION_STATE_PATH);
  const ignoreProblem = sessionIgnoreProblem(ignoreState, SESSION_STATE_PATH);
  if (ignoreProblem !== null) {
    throw new SavedSessionRefused(ignoreState, `usabl will not use the saved session: ${ignoreProblem}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Contents are never quoted back: this file holds live session tokens.
    throw new Error(
      `The saved session at ${SESSION_STATE_PATH} is not JSON, so it is not a Playwright storage state. Delete it and sign in again with usabl session.`,
    );
  }
  if (isStorageStateExpired(parsed, options.now ?? Date.now())) {
    throw new Error(
      `The saved session at ${SESSION_STATE_PATH} has expired: every cookie in it is past its expiry and it holds nothing else that could sign in. Sign in again with usabl session, or delete the file to scan signed out on purpose.`,
    );
  }
  const mode = (await stat(absolute)).mode;
  const modeProblem = sessionModeProblem(mode, SESSION_STATE_PATH);
  if (modeProblem !== null) {
    options.warn?.(`usabl: warning: ${modeProblem}`);
  }
  return { path: absolute, contents: parsed as StorageStateContents };
}
