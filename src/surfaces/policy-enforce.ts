/**
 * CI enforcement projections for an already-gated Result.
 * This unit never calls `gate()` and never changes `Result.verdict`.
 * Accessibility and policy checks split GitHub required status only.
 * GitHub review lookup is injected. `run()` stays GitHub-free.
 */
import { compileCodeownersPattern, readCodeownersLine, type CodeownersMatch } from '../primitives/match-codeowners.js';
import { REPLACEMENT_CHARACTER } from '../primitives/tree-names.js';
import type { BoundedTextRead, FsGlob, GitReader, Result, UsablConfig } from '../contracts/index.js';
import { checkGuard, guardScopeAtRefs } from '../trust/guard.js';
import { InputRefusedError } from '../intake/input-refusal.js';
import { loadRequirements, type LoadRequirementsResult } from '../intake/load.js';
import { overlayRequirementsFs } from '../intake/overlay-fs.js';
import { parseResultDocument } from '../intake/result-document.js';
import { scrubString } from './scrub.js';

export interface PolicyReview {
  userLogin: string;
  state: string;
  commitId: string;
}

export interface PolicyPr {
  authorLogin: string;
  headSha: string;
}

export interface PolicyGit {
  show(ref: string, path: string): Promise<string | null>;
  lsFilesUnder(ref: string, prefixes: readonly string[]): Promise<string[]>;
  listEntries: GitReader['listEntries'];
  // Optional, as on the git reader. Without blobSize a requirement file is sized from its text, and
  // without commitOf each ref is read by its name.
  blobSize?(ref: string, path: string): Promise<number | null>;
  commitOf?(ref: string): Promise<string | null>;
}

export interface PolicyEnforceDeps {
  trustedRef: string;
  pr: PolicyPr;
  git: PolicyGit;
  listReviews: () => Promise<PolicyReview[]>;
  // The body of GitHub's answer to GET /repos/{owner}/{repo}/collaborators/{login}/permission for
  // one login. It throws when the read fails, a GithubAnswerError when GitHub answered with an
  // error status. The check reads only its `permission` field.
  readPermission: (login: string) => Promise<unknown>;
}

/** GitHub answered a request with an error status. Only the number is kept. */
export class GithubAnswerError extends Error {
  constructor(readonly status: number) {
    super(`GitHub answered with status ${String(status)}`);
  }
}

// 0 passes. 2 needs a CODEOWNERS approval of the head, which an approval clears. 3 is a head whose
// requirements do not load, which no approval clears. 4 is a Result that reached no verdict.
export interface EnforceOutcome {
  exitCode: 0 | 2 | 3 | 4;
  message: string;
}

const CODEOWNERS_PATH = '.github/CODEOWNERS';
export const GITHUB_REVIEWS_PAGE_SIZE = 100;
const GITHUB_REVIEWS_PAGE_CAP = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Stdin Result is untrusted JSON. It is checked against the whole Result contract, not only the
 * honesty fields CI exits on, so a hand-edited artifact cannot put `approval_required` on the
 * accessibility check and cannot hand a projector text where the contract says a count or an
 * enum value goes. See src/intake/result-document.ts.
 */
export function parseResultJson(value: unknown): Result {
  return parseResultDocument(value);
}

/**
 * Parses standard input text as a Result. Text that is not JSON is refused without the parser's
 * own message, because that message quotes the input back.
 */
export function parseResultText(text: string): Result {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InputRefusedError(
      '',
      'The Result on standard input is not valid JSON. Pass the Result JSON that "usabl check --json" wrote, unchanged.',
    );
  }
  return parseResultJson(parsed);
}

export function parsePullRequestEvent(
  parsed: unknown,
): (PolicyPr & { number: number }) | null {
  if (!isRecord(parsed)) {
    return null;
  }
  const pull = parsed['pull_request'];
  if (!isRecord(pull)) {
    return null;
  }
  const user = pull['user'];
  const head = pull['head'];
  const number = pull['number'];
  const login = isRecord(user) ? user['login'] : undefined;
  const sha = isRecord(head) ? head['sha'] : undefined;
  if (typeof login !== 'string' || typeof sha !== 'string' || typeof number !== 'number') {
    return null;
  }
  return { authorLogin: login, headSha: sha, number };
}

export function parseGithubReviews(body: unknown): PolicyReview[] {
  if (!Array.isArray(body)) {
    return [];
  }
  const reviews: PolicyReview[] = [];
  for (const entry of body) {
    if (!isRecord(entry)) {
      continue;
    }
    const user = entry['user'];
    const login = isRecord(user) ? user['login'] : undefined;
    const state = entry['state'];
    const commitId = entry['commit_id'];
    if (typeof login === 'string' && typeof state === 'string' && typeof commitId === 'string') {
      reviews.push({ userLogin: login, state, commitId });
    }
  }
  return reviews;
}

/**
 * GitHub paginates reviews. A full last page means we did not see every review,
 * and a missed CHANGES_REQUESTED would be a fake green.
 */
export async function collectReviews(
  listPage: (page: number) => Promise<unknown>,
): Promise<PolicyReview[]> {
  const reviews: PolicyReview[] = [];
  for (let page = 1; page <= GITHUB_REVIEWS_PAGE_CAP; page += 1) {
    const body = await listPage(page);
    if (!Array.isArray(body)) {
      throw new Error('GitHub reviews response was not an array');
    }
    reviews.push(...parseGithubReviews(body));
    if (body.length < GITHUB_REVIEWS_PAGE_SIZE) {
      return reviews;
    }
  }
  throw new Error('GitHub reviews listing was truncated');
}

// Printed when a Result carries no accessibility verdict and exit 0 but does not say there was
// nothing to check. The engine writes that pair only for an idle run, where no UI file changed.
const NO_VERDICT_NOT_IDLE =
  'accessibility: no verdict (4). The Result has no accessibility verdict and does not say that nothing was to check, so usabl proved nothing about this change and this blocks. Run usabl check --json again and pass its Result unchanged.';

export function enforceAccessibility(result: Result): { exitCode: Result['accessibilityExitCode']; message: string } {
  if (result.exitCode === 4) {
    return { exitCode: 4, message: result.summary };
  }
  // Idle is exit 0 with no verdict and nothing to check. No verdict with exit 0 on a Result that
  // does not say nothing was to check is not idle: it is a run that reached no verdict, and the
  // pull request comment and the Stop hook read it that way too. Reading it as idle would pass a
  // change that was never checked. The flag must be exactly true, because a document can carry
  // any value there.
  if (
    result.accessibilityVerdict === null &&
    result.accessibilityExitCode === 0 &&
    result.coverage?.nothingToCheck !== true
  ) {
    return { exitCode: 4, message: NO_VERDICT_NOT_IDLE };
  }
  return {
    exitCode: result.accessibilityExitCode,
    message: `accessibility ${result.accessibilityVerdict ?? 'idle'} (${result.accessibilityExitCode})`,
  };
}

export async function enforcePolicy(result: Result, deps: PolicyEnforceDeps): Promise<EnforceOutcome> {
  if (result.exitCode === 4) {
    return { exitCode: 4, message: result.summary };
  }

  // Git refs are the policy source of truth. A forged stdin verdict cannot skip CODEOWNERS.
  const scope = await guardScopeAtRefs(deps.git, deps.trustedRef, deps.pr.headSha);
  // The requirements a pull request changes must load at its head. This is decided before any
  // review is read, so no approval can pass it. The config and the requirements folder are always
  // guarded, so a pull request with no guarded change cannot have changed what the loader reads.
  const unloaded = scope.diverged.length === 0 ? null : await headRequirementsRefusal(deps);
  const outcome = unloaded ?? (await decidePolicy(scope.diverged, deps));
  // Each entry the guard read wide is named in every outcome, with how to write it.
  return scope.readWide.length === 0 ? outcome : { ...outcome, message: `${outcome.message}. ${scope.readWide.join(' ')}` };
}

// A generic runner can compare commits and inspect its checkout. It cannot read approvals.
// Recheck both before allowing an idle run with broken requirements on the base. The Result's
// dirtyGuardedPaths includes failed loads as well as changes, so it cannot distinguish them.
export async function enforcePolicyRefs(
  result: Result,
  deps: { git: GitReader; fs: FsGlob },
  trustedRef: string,
  headSha: string,
): Promise<EnforceOutcome> {
  if (result.exitCode === 4) return { exitCode: 4, message: 'the scan did not finish' };
  const { diverged } = await guardScopeAtRefs(deps.git, trustedRef, headSha);
  if (diverged.length > 0) {
    const refusal = await headRequirementsRefusal({ git: deps.git, trustedRef, pr: { headSha } });
    if (refusal !== null) return refusal;
  }
  const changed = new Set([...diverged, ...(await checkGuard(deps, trustedRef))]);
  if (changed.size > 0) {
    const named = new Set(result.dirtyGuardedPaths);
    if (result.verdict !== 'approval_required' || [...changed].some((path) => !named.has(path))) {
      return { exitCode: 4, message: 'the scan did not name every changed guarded file' };
    }
    return { exitCode: 2, message: 'a code owner must approve the guarded change' };
  }
  if (result.verdict === 'approval_required') {
    const base = await requirementsEntryAt(deps.git, trustedRef);
    if (base.kind !== 'folder' || (await loadRequirementsAt(deps.git, trustedRef, base.name)).loaded.ok) {
      return { exitCode: 4, message: 'could not confirm why the scan requires approval' };
    }
    return { exitCode: 0, message: 'the unchanged requirements at the base do not load' };
  }
  return { exitCode: 0, message: 'no policy change' };
}

type RequirementRefs = Pick<PolicyEnforceDeps, 'git' | 'trustedRef'> & { pr: Pick<PolicyPr, 'headSha'> };

const CONFIG_PATH = 'usabl.config.json';

// The requirements entry of the config at one ref: no entry (or no config), a folder name, or a
// config usabl cannot read as a JSON object with a string entry.
type RequirementsEntry = { kind: 'none' } | { kind: 'folder'; name: string } | { kind: 'unreadable' };

async function requirementsEntryAt(git: PolicyGit, ref: string): Promise<RequirementsEntry> {
  const raw = await git.show(ref, CONFIG_PATH);
  if (raw === null) {
    return { kind: 'none' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'unreadable' };
  }
  if (!isRecord(parsed)) {
    return { kind: 'unreadable' };
  }
  const value = parsed['requirements'];
  if (value === undefined) {
    return { kind: 'none' };
  }
  return typeof value === 'string' ? { kind: 'folder', name: value } : { kind: 'unreadable' };
}

function folderOf(entry: RequirementsEntry): string | undefined {
  return entry.kind === 'folder' ? entry.name : undefined;
}

// The policy check never reads requirements from its checkout. Every read under the requirements
// folder goes to git at the ref, and the loader reads nothing outside that folder.
const GIT_ONLY = (): Promise<never> => Promise.reject(new Error('the policy check reads requirements from git objects only'));
const NO_WORKING_TREE: FsGlob = { readFile: GIT_ONLY, glob: GIT_ONLY };

interface RequirementsAtRef {
  loaded: LoadRequirementsResult;
  // The files the loader listed, in its order. Empty when it listed none.
  listed: string[];
  // The reader the loader used, which reads each file once.
  reader: FsGlob;
  config: UsablConfig;
}

/**
 * The requirements at one ref, loaded the way the CI judge loads them at the base: the loader, its
 * size limit, and the reader over git objects that the judge uses, here pinned to this ref. The
 * loader reads only the requirements entry of a config, so the rest of this one is a placeholder.
 */
async function loadRequirementsAt(git: PolicyGit, ref: string, folder: string | undefined): Promise<RequirementsAtRef> {
  const config: UsablConfig = {
    appBaseUrl: '',
    uiFileGlobs: [],
    discovery: { routerFile: '', wideBlastGlobs: [] },
    surfaces: [],
    guardedPaths: [],
    ...(folder === undefined ? {} : { requirements: folder }),
  };
  const { blobSize, commitOf } = git;
  const atRef = overlayRequirementsFs(
    NO_WORKING_TREE,
    {
      show: (at, path) => git.show(at, path),
      lsFiles: (at, prefix) => git.lsFilesUnder(at, [prefix]),
      ...(blobSize === undefined ? {} : { blobSize: (at: string, path: string) => blobSize.call(git, at, path) }),
      ...(commitOf === undefined ? {} : { commitOf: (at: string) => commitOf.call(git, at) }),
    },
    config,
    ref,
  );
  const reads = new Map<string, Promise<BoundedTextRead | null>>();
  const readTextUpTo = atRef.readTextUpTo;
  const reader: FsGlob =
    readTextUpTo === undefined
      ? atRef
      : {
          ...atRef,
          readTextUpTo: (path, maxBytes) => {
            const key = `${String(maxBytes)}\u0000${path}`;
            let read = reads.get(key);
            if (read === undefined) {
              read = readTextUpTo.call(atRef, path, maxBytes);
              reads.set(key, read);
            }
            return read;
          },
        };
  const listed: string[] = [];
  const globUnder = reader.globUnder;
  const recording: FsGlob =
    globUnder === undefined
      ? reader
      : {
          ...reader,
          globUnder: async (under, patterns) => {
            const found = await globUnder.call(reader, under, patterns);
            listed.push(...found);
            return found;
          },
        };
  return { loaded: await loadRequirements(recording, config), listed, reader, config };
}

// Whether the pull request changed what the loader reads: the folder the config names, the files
// listed under it, or any one of those files, by its mode and object id as git stores it.
async function loaderInputChanged(
  deps: RequirementRefs,
  base: RequirementsAtRef,
  head: RequirementsAtRef,
): Promise<boolean> {
  if (base.config.requirements !== head.config.requirements) {
    return true;
  }
  if (base.listed.length !== head.listed.length || base.listed.some((path, index) => path !== head.listed[index])) {
    return true;
  }
  if (head.listed.length === 0) {
    return false;
  }
  const [atBase, atHead] = await Promise.all([
    deps.git.listEntries(deps.trustedRef, head.listed, { recursive: false }),
    deps.git.listEntries(deps.pr.headSha, head.listed, { recursive: false }),
  ]);
  return head.listed.some((path) => {
    const before = atBase.get(path);
    const after = atHead.get(path);
    return before === undefined || after === undefined || before.mode !== after.mode || before.id !== after.id;
  });
}

// How many files the refusal names. The rest are counted.
const MAX_NAMED_REQUIREMENT_FAILURES = 20;

/**
 * Refuses a pull request that changes the requirements when they do not load at its head. The
 * requirements are read as data, only to see whether they load, and never applied, so this can only
 * add a block and a pull request still cannot grade itself. Once merged, requirements that do not
 * load stop the judge from checking any later change that touches a UI file, so this is exit 3,
 * which no approval clears, and never exit 2. A pull request that leaves the requirements as the
 * base has them is decided as before, even when they do not load there, and so is one that
 * repairs them: its head loads.
 */
async function headRequirementsRefusal(deps: RequirementRefs): Promise<EnforceOutcome | null> {
  const [baseEntry, headEntry] = await Promise.all([
    requirementsEntryAt(deps.git, deps.trustedRef),
    requirementsEntryAt(deps.git, deps.pr.headSha),
  ]);
  // Without a readable config at the head, usabl cannot tell which folder the head names. That
  // config is a changed guarded file, so the approval it needs is decided below, as before.
  if (headEntry.kind === 'unreadable') {
    return null;
  }
  const head = await loadRequirementsAt(deps.git, deps.pr.headSha, folderOf(headEntry));
  if (head.loaded.ok) {
    return null;
  }
  // A base config usabl cannot read gives no folder to compare, so the head's is taken as changed.
  if (baseEntry.kind !== 'unreadable') {
    const base = await loadRequirementsAt(deps.git, deps.trustedRef, folderOf(baseEntry));
    if (!(await loaderInputChanged(deps, base, head))) {
      return null;
    }
  }
  return { exitCode: 3, message: await headRefusalMessage(head, head.loaded.reason) };
}

/**
 * The refusal names each file that does not load on its own, with its error, up to a bound, and
 * counts the rest. When every file loads on its own, the set fails as a whole, such as a
 * requirement id two files repeat or a folder with no requirement file, and the loader's reason for
 * the whole set is named. Each reason comes from the loader, which scrubs it, and the message is
 * scrubbed again whole.
 */
async function headRefusalMessage(head: RequirementsAtRef, wholeReason: string): Promise<string> {
  const failing: string[] = [];
  for (const file of head.listed) {
    const one: FsGlob = { ...head.reader, glob: () => Promise.resolve([file]), globUnder: () => Promise.resolve([file]) };
    const loaded = await loadRequirements(one, head.config);
    if (!loaded.ok) {
      failing.push(loaded.reason);
    }
  }
  const reasons = failing.length > 0 ? failing : [wholeReason];
  const named = reasons.slice(0, MAX_NAMED_REQUIREMENT_FAILURES);
  const rest = reasons.length - named.length;
  // One line for each file. Scrubbing puts each reason on one line.
  return [
    'blocked: the design requirements do not load at the head of this pull request.',
    ...named.map((reason) => `  - ${scrubString(reason)}`),
    ...(rest > 0 ? [`  - ${String(rest)} more file${rest === 1 ? ' does' : 's do'} not load.`] : []),
    'This pull request changes the requirements. Fix the requirements in this pull request, then push. An approval ' +
      'does not clear this: once merged, requirements that do not load stop usabl from checking any later change ' +
      'that touches a UI file',
  ].join('\n');
}

async function decidePolicy(dirtyGuardedPaths: string[], deps: PolicyEnforceDeps): Promise<EnforceOutcome> {
  if (dirtyGuardedPaths.length === 0) {
    return { exitCode: 0, message: 'no policy change' };
  }

  const raw = await deps.git.show(deps.trustedRef, CODEOWNERS_PATH);
  if (raw === null || raw.trim().length === 0) {
    return { exitCode: 2, message: `missing ${CODEOWNERS_PATH} at ${deps.trustedRef}` };
  }

  const limits = readCodeownersLimits(raw, dirtyGuardedPaths);
  if (!limits.ok) {
    return { exitCode: 2, message: limits.message };
  }

  const reviews = await deps.listReviews();
  const latest = latestDecisiveReviewByUser(reviews);
  const author = deps.pr.authorLogin.toLowerCase();

  // Two different facts used to share one message. A path with owners who have not
  // approved is a request a reviewer can answer. A path no review can clear (no rule, a rule
  // with no owner, a team or email owner, or an unknown last match) is a limit, and it reads as
  // one. Both refuse, so an unsatisfiable gate cannot pass for a busy one.
  const unapproved: string[] = [];
  const notCounted = new Map<string, PermissionRead>();
  const permissionOf = permissionReader(deps.readPermission);
  for (const [path, owners] of limits.userOwners) {
    const approvers = headApprovers(owners, latest, author, deps.pr.headSha);
    let approved = false;
    for (const owner of approvers) {
      if (countsAsWrite(await permissionOf(owner))) {
        approved = true;
        break;
      }
    }
    if (!approved) {
      unapproved.push(path);
      // Every approver of this path was read above, so these reads come from the cache.
      for (const owner of approvers) {
        notCounted.set(owner, await permissionOf(owner));
      }
    }
  }

  const reasons = [...limits.reasons];
  if (unapproved.length > 0) {
    reasons.push(
      `approval required: no CODEOWNERS user other than the PR author approved this head for ${unapproved.join(', ')}`,
    );
  }
  for (const [owner, permission] of [...notCounted].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    reasons.push(`the approval from @${owner} does not count, because ${permissionText(permission)}`);
  }
  if (reasons.length > 0) {
    return { exitCode: 2, message: reasons.join('; ') };
  }
  return { exitCode: 0, message: 'policy owner approved current head' };
}

interface CodeownersRule {
  pattern: string;
  users: string[];
  // Whether the rule names an @org/team or an email. usabl cannot resolve team membership or
  // match an email to a login, so it cannot tell who may approve a path this rule owns.
  namesTeamOrEmail: boolean;
  state: (path: string) => CodeownersMatch;
  // The same rule with each `?` read as `*`, which owns at least every path the rule owns under
  // any reading of a name. Null when the rule has no wildcard or holds a character that is not
  // ASCII. See ruleState.
  loose: ((path: string) => CodeownersMatch) | null;
}

// An escape in a name as the CI policy check prints it (see printableName in
// primitives/tree-names.ts): each backslash starts one, and it stands for one character of the
// real name, a backslash (`\x5c`) or a byte that is not valid UTF-8.
const PRINTED_ESCAPE = /\\(?:x[0-9a-f]{2}|u[0-9a-f]{4})/u;
const PRINTED_ESCAPES = new RegExp(PRINTED_ESCAPE.source, 'gu');
// Past this many escapes in one name, a rule with `?` that may match it is read as unknown,
// without trying every mix of readings.
const MAX_READ_ESCAPES = 4;
// A character no CODEOWNERS rule names, standing for a character of unknown width.
const STAND_IN = '\u0001';

// The ways GitHub may read one escape: as printed, as the real character (a backslash, or U+FFFD
// for a byte that is not valid UTF-8), and as one, two, or three characters of any kind.
function escapeReadings(escape: string): string[] {
  return [escape, escape === '\\x5c' ? '\\' : REPLACEMENT_CHARACTER, STAND_IN, STAND_IN.repeat(2), STAND_IN.repeat(3)];
}

/**
 * Whether a rule owns a guarded path, as the CI policy check prints it. A name with no escape is
 * matched as it is. A name with an escape is matched against its printed form, but GitHub reads
 * the real name, and a rule with a wildcard, or with a character that is not ASCII, may match one
 * and not the other: `/policy/a?b.json` owns `policy/a\b.json`, which prints as `a\x5cb.json`.
 * So such a rule is tried against each reading of each escape, and when the readings disagree, or
 * the name holds too many escapes to try, the match is unknown, and the check stops as it does for
 * any rule it cannot read. A rule that cannot match the name even with each `?` read as `*` owns
 * it under no reading, so it stays no match, and a rule every reading matches stays a match.
 */
function ruleState(rule: CodeownersRule, path: string): CodeownersMatch {
  if (!PRINTED_ESCAPE.test(path) || !/[*?]|[^\x00-\x7f]/u.test(rule.pattern)) {
    return rule.state(path);
  }
  if (rule.loose !== null && rule.loose(path) === 'none') {
    return 'none';
  }
  const pieces = path.split(PRINTED_ESCAPES);
  const escapes = path.match(PRINTED_ESCAPES) ?? [];
  let readings: string[];
  if (!rule.pattern.includes('?')) {
    // With `*` as its only wildcard, a rule's literal characters, which are never a backslash, can
    // match only the text between escapes, or the letters of a printed escape, and `*` takes a run
    // of any width. So reading every escape the same way, each way, tells the same as every mix.
    readings = [0, 1, 2, 3, 4].map((way) =>
      pieces.map((piece, index) => piece + (index < escapes.length ? (escapeReadings(escapes[index] ?? '')[way] ?? '') : '')).join(''),
    );
  } else if (escapes.length > MAX_READ_ESCAPES) {
    return 'unknown';
  } else {
    // A `?` takes one character, so the width of each escape matters on its own: every mix of
    // readings is tried, at most 5 to the 4th, or 625, names.
    readings = [pieces[0] ?? ''];
    escapes.forEach((escape, index) => {
      const rest = pieces[index + 1] ?? '';
      readings = readings.flatMap((text) => escapeReadings(escape).map((reading) => text + reading + rest));
    });
  }
  const states = new Set(readings.map((reading) => rule.state(reading)));
  const [only] = states;
  return states.size === 1 && only !== undefined ? only : 'unknown';
}

// The rule with each `?` read as `*`, which matches the one character `?` matches, the `?` itself,
// and any run of characters an escape may stand for. Only the last segment of a rule usabl reads
// may hold a wildcard, and the readings of where it matches stay the same. Null when the rule has
// no wildcard, or holds a character that is not ASCII, which a name's bad byte might equal.
function looseState(pattern: string): ((path: string) => CodeownersMatch) | null {
  if (!/[*?]/u.test(pattern) || /[^\x00-\x7f]/u.test(pattern)) {
    return null;
  }
  // A run of `*` in one segment matches what one `*` matches, and `**` is a form usabl refuses.
  const compiled = compileCodeownersPattern(pattern.replaceAll('?', '*').replace(/\*+/gu, '*'));
  return compiled.ok ? compiled.state : null;
}

const OWNER_EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * Reads every rule, or refuses the whole file. A pattern usabl cannot parse, or an owner that is
 * not a user, a team, or an email, refuses the whole file: GitHub may skip such a line, so usabl
 * cannot tell which rule matches a path last. A team or email owner and a rule with no owner are
 * kept, because they only matter for the paths whose last match they are.
 */
function parseCodeowners(raw: string): { ok: true; rules: CodeownersRule[] } | { ok: false; message: string } {
  const rules: CodeownersRule[] = [];
  for (const line of raw.split('\n')) {
    const read = readCodeownersLine(line);
    if (read.kind === 'refused') {
      return { ok: false, message: read.message };
    }
    if (read.kind === 'blank') {
      continue;
    }
    const { pattern, owners } = read;
    // A pattern this matcher cannot honour would otherwise yield a rule that owns nothing, which
    // reads as "nobody owns this" instead of "usabl cannot tell".
    const compiled = compileCodeownersPattern(pattern);
    if (!compiled.ok) {
      return { ok: false, message: `CODEOWNERS pattern ${pattern} is not supported: ${compiled.reason}` };
    }
    const users: string[] = [];
    let namesTeamOrEmail = false;
    for (const owner of owners) {
      if (owner === '@') {
        return { ok: false, message: 'CODEOWNERS owner is empty' };
      }
      if (owner.startsWith('@') && owner.slice(1).includes('/')) {
        namesTeamOrEmail = true;
      } else if (owner.startsWith('@')) {
        users.push(owner.slice(1).toLowerCase());
      } else if (OWNER_EMAIL.test(owner)) {
        namesTeamOrEmail = true;
      } else {
        return {
          ok: false,
          message: `CODEOWNERS owner ${owner} is not a @user login, an @org/team, or an email`,
        };
      }
    }
    rules.push({ pattern, users, namesTeamOrEmail, state: compiled.state, loose: looseState(pattern) });
  }
  return { ok: true, rules };
}

export type CodeownersLimits =
  | { ok: false; message: string }
  | {
      ok: true;
      // One sentence per limit that no review can clear, in a fixed order.
      reasons: string[];
      // The user logins that can approve each path no limit applies to.
      userOwners: Map<string, Set<string>>;
    };

/**
 * What `usabl enforce policy` can and cannot accept for each path, from the last CODEOWNERS rule
 * that matches it. A path no rule matches, a path whose last rule names no owner, a path whose last
 * rule names a team or an email, and a path whose last match is unknown can never be approved, so
 * each is a limit. doctor reports the same limits with the same words, so a repository doctor
 * reads as wired is one this check can pass.
 */
export function readCodeownersLimits(raw: string, paths: readonly string[]): CodeownersLimits {
  const parsed = parseCodeowners(raw);
  if (!parsed.ok) {
    return parsed;
  }
  const unmatched: string[] = [];
  const ownerless: string[] = [];
  const teamOrEmail: string[] = [];
  const unknown: string[] = [];
  const unknownPatterns = new Set<string>();
  const unknownByEscape: string[] = [];
  const unknownByEscapePatterns = new Set<string>();
  const userOwners = new Map<string, Set<string>>();
  for (const path of [...new Set(paths)].sort()) {
    // GitHub last-match-wins: a later rule for the same path replaces earlier owners. A later rule
    // that may or may not match makes the last match unknown.
    const rule = parsed.rules.filter((candidate) => ruleState(candidate, path) !== 'none').pop();
    if (rule !== undefined && ruleState(rule, path) === 'unknown') {
      // The rule's own readings decide the printed name, so the escape is what leaves it open.
      if (rule.state(path) !== 'unknown') {
        unknownByEscape.push(path);
        unknownByEscapePatterns.add(rule.pattern);
      } else {
        unknown.push(path);
        unknownPatterns.add(rule.pattern);
      }
    } else if (rule === undefined) {
      unmatched.push(path);
    } else if (rule.namesTeamOrEmail) {
      teamOrEmail.push(path);
    } else if (rule.users.length === 0) {
      ownerless.push(path);
    } else {
      userOwners.set(path, new Set(rule.users));
    }
  }
  const reasons: string[] = [];
  if (unmatched.length > 0) {
    reasons.push(`no CODEOWNERS rule covers ${unmatched.join(', ')}`);
  }
  if (ownerless.length > 0) {
    reasons.push(`the last CODEOWNERS rule that matches ${ownerless.join(', ')} names no owner`);
  }
  if (teamOrEmail.length > 0) {
    reasons.push(
      `the last CODEOWNERS rule that matches ${teamOrEmail.join(', ')} names a team or an email, and usabl enforce policy accepts approval only from a user login`,
    );
  }
  if (unknown.length > 0) {
    reasons.push(
      `usabl cannot tell which CODEOWNERS rule matches ${unknown.join(', ')} last, because GitHub's documentation does not say whether ${[...unknownPatterns].join(', ')} matches it`,
    );
  }
  if (unknownByEscape.length > 0) {
    reasons.push(
      `usabl cannot tell which CODEOWNERS rule matches ${unknownByEscape.join(', ')} last: each such name holds a character usabl prints as an escape, a backslash or a byte that is not valid UTF-8, and ${[...unknownByEscapePatterns].join(', ')} may match the real name differently, so usabl cannot tell which owner GitHub requires. Write a CODEOWNERS rule for that path without a wildcard, or rename the file`,
    );
  }
  return { ok: true, reasons, userOwners };
}

// The owners other than the author whose latest decisive review approves this head, sorted.
function headApprovers(
  owners: Set<string>,
  latest: Map<string, PolicyReview>,
  author: string,
  headSha: string,
): string[] {
  return [...owners]
    .filter((owner) => {
      if (owner === author) {
        return false;
      }
      const review = latest.get(owner);
      return review !== undefined && review.state === 'APPROVED' && review.commitId === headSha;
    })
    .sort();
}

/**
 * On a public repository anyone can submit an approving review, and GitHub counts a code owner's
 * review only from a person who can write to the repository. A login in CODEOWNERS that lost its
 * access, or a name someone else registered, must not pass this check. So an approval counts only
 * when GitHub reports the owner's permission on the repository as admin or write. A read that
 * fails, or an answer outside GitHub's four values, never counts as write.
 */
const PERMISSIONS = ['admin', 'write', 'read', 'none'] as const;
// A failed read is no-user, no-token-access, or unread. A login in a form usabl does not read is
// never asked. None of these counts as write.
type PermissionRead = (typeof PERMISSIONS)[number] | 'no-user' | 'no-token-access' | 'unread' | 'not-a-login';

// The login forms usabl asks GitHub about: letters, digits, hyphens, and underscores, starting with
// a letter or a digit. A managed user login has the form handle_shortcode. The bound keeps the URL
// short; the login is also encoded into it.
const GITHUB_LOGIN = /^[a-z0-9][a-z0-9_-]{0,99}$/i;

/** Whether usabl asks GitHub for the permission of a login in this form. */
export function isAskableLogin(login: string): boolean {
  return GITHUB_LOGIN.test(login);
}

function countsAsWrite(permission: PermissionRead): boolean {
  return permission === 'admin' || permission === 'write';
}

// Reads each login's permission at most once. A login that is not in GitHub's form is not asked.
function permissionReader(read: PolicyEnforceDeps['readPermission']): (login: string) => Promise<PermissionRead> {
  const cache = new Map<string, Promise<PermissionRead>>();
  return (login) => {
    let found = cache.get(login);
    if (found === undefined) {
      found = isAskableLogin(login) ? readOnePermission(read, login) : Promise.resolve('not-a-login');
      cache.set(login, found);
    }
    return found;
  };
}

async function readOnePermission(read: PolicyEnforceDeps['readPermission'], login: string): Promise<PermissionRead> {
  try {
    const body = await read(login);
    const permission = isRecord(body) ? body['permission'] : undefined;
    return PERMISSIONS.find((known) => known === permission) ?? 'unread';
  } catch (err) {
    // Only the status is read from the failure, to say what a person can do about it.
    if (err instanceof GithubAnswerError && err.status === 404) {
      return 'no-user';
    }
    if (err instanceof GithubAnswerError && (err.status === 401 || err.status === 403)) {
      return 'no-token-access';
    }
    return 'unread';
  }
}

function permissionText(permission: PermissionRead): string {
  if (permission === 'not-a-login') {
    return 'usabl does not read this login form';
  }
  if (permission === 'read' || permission === 'none') {
    return `GitHub reports that user's permission on this repository as ${permission}, and an approval counts only with write or admin`;
  }
  if (permission === 'no-user') {
    return 'GitHub has no readable user by that login on this repository';
  }
  const notRead = "usabl could not read that user's permission on this repository";
  if (permission === 'no-token-access') {
    return `${notRead} (the job's token needs read access to repository metadata)`;
  }
  return notRead;
}

function latestDecisiveReviewByUser(reviews: PolicyReview[]): Map<string, PolicyReview> {
  const latest = new Map<string, PolicyReview>();
  for (const review of reviews) {
    const state = review.state.toUpperCase();
    // COMMENTED does not retract APPROVED on GitHub. CHANGES_REQUESTED does.
    // Ignoring comment-only reviews keeps a later comment from becoming a fake red
    // and still lets a later request-for-changes retract an approval.
    if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED') {
      continue;
    }
    latest.set(review.userLogin.toLowerCase(), { ...review, state });
  }
  return latest;
}
