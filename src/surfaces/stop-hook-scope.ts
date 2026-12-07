/**
 * What a Stop hook checks: the commit where this branch left the trusted branch, found with git.
 *
 * CI checks every file changed since the pull request left its base branch. The hook checks the
 * same set, plus changes that are not committed yet, so an agent that commits its work and then
 * stops is still checked. The trusted branch is the default branch git records for origin, in
 * refs/remotes/origin/HEAD. The starting commit is the merge base of that branch and HEAD.
 *
 * This unit reads git and reports what it found. It never decides a verdict, and it never guesses:
 * a starting commit it cannot find is reported as not found, never as "no commits to check".
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { GitReader } from '../contracts/index.js';
import { STORED_OBJECTS_ENVIRONMENT, gitProcess } from '../deps/git-environment.js';
import { PARTIAL_CLONE_KEYS, promisorRemote } from '../deps/partial-clone.js';
import { boundField } from '../output/bounded-text.js';
import { isSafeBranchName } from '../primitives/branch-name.js';
import { firstLine } from '../primitives/first-line.js';
import { listChangedFiles } from './cli.js';
import { UnboundLinkError } from '../deps/worktree.js';
import { frameUntrustedBlock } from './scrub.js';

const execFileAsync = promisify(execFile);

/** The ref git sets on clone to name the default branch of origin. */
export const TRUSTED_BRANCH_POINTER = 'refs/remotes/origin/HEAD';

/** Why a trusted branch is named but its starting commit could not be used. */
export type StartingCommitProblem =
  | 'not-remote-branch'
  | 'branch-missing'
  | 'no-common-commit'
  | 'not-ancestor'
  | 'trusted-branch-may-be-stale'
  | 'tree-not-in-clone'
  | 'git-failed';

/**
 * Where a check with a starting commit reads policy, chosen by where usabl.config.json is.
 *
 * `starting-commit`: the starting commit holds a config, so policy is read and guarded there, as
 * CI reads it at the base of the pull request. `branch-sets-usabl-up`: neither the starting commit
 * nor the tip of any branch of origin holds one, so this branch is the one that sets usabl up, and
 * its own policy is the only policy there is. The check reads it, and says it is not approved yet.
 * `branch-older-than-setup`: the trusted branch holds a config but the starting commit does not,
 * so the branch left the trusted branch before usabl was set up there, and checks nothing until it
 * is updated.
 */
export type PolicySource = 'starting-commit' | 'branch-sets-usabl-up' | 'branch-older-than-setup';

/**
 * What the hook found. `found` carries the trusted branch as git names it (for example
 * origin/main), the full commit id where HEAD left it, where policy is read, whether the tip of
 * the trusted branch holds a config, and that tip. `no-trusted-branch`
 * means git records no default branch for origin. `not-found` means a trusted branch is named and
 * its starting commit could not be found or used; `detail` is git's first line for a git failure,
 * and for `trusted-branch-may-be-stale` the other branch of origin that holds a config, or null
 * when no such branch has a plain name.
 */
export type StartingCommit =
  | {
      kind: 'found';
      branch: string;
      commit: string;
      policy: PolicySource;
      configOnTrustedBranch: boolean;
      // The commit at the tip of the trusted branch, as git read it for the merge base. Absent only
      // in a value a test builds by hand.
      tip?: string;
    }
  | { kind: 'no-trusted-branch' }
  | { kind: 'not-found'; branch: string; problem: StartingCommitProblem; detail: string | null };

/** One git call: its exit code (null when git did not run) and what it printed. */
export interface ScopeGitResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * How one git call runs. `input`, when given, is written to git's standard input. `env` is added
 * to git's environment. `encoding` is how git's output is read: `latin1` keeps one character per
 * byte, for output that holds raw bytes, such as a tree object.
 */
export interface ScopeGitOptions {
  input?: string;
  env?: Readonly<Record<string, string>>;
  encoding?: 'utf8' | 'latin1';
}

/** One git call. */
export type ScopeGit = (args: readonly string[], options?: ScopeGitOptions) => Promise<ScopeGitResult>;

// usabl reads git's exit codes here, never its words, but the detail it prints is kept in English.
// Commits and their parents are read as stored, so a graft or a replace ref cannot move the
// starting commit (see git-environment.ts). Lazy fetch is off on every call, as findStartingCommit
// also asks below: in a partial clone git would otherwise fetch a missing object from origin over
// the network inside the stop.
const SCOPE_ENVIRONMENT = { LC_ALL: 'C', GIT_NO_LAZY_FETCH: '1', ...STORED_OBJECTS_ENVIRONMENT };

/**
 * The most git may print on one of these calls, for stdout and for stderr each. A clone with tens
 * of thousands of branches prints a few MiB to list them.
 */
export const SCOPE_GIT_MAX_BYTES = 64 * 1024 * 1024;

// Node's code for a child process that printed more than maxBuffer. Node then ends git.
const OUTPUT_TOO_LARGE = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

/**
 * git, run in `cwd` with an argument list, never a shell string. `maxBytes` caps what git may
 * print; past it the call fails with a detail that says so.
 */
export function scopeGit(cwd: string, limits: { maxBytes?: number } = {}): ScopeGit {
  const maxBytes = limits.maxBytes ?? SCOPE_GIT_MAX_BYTES;
  return async (args, options = {}) => {
    try {
      const tool = gitProcess(cwd);
      const pending = execFileAsync(tool.file, [...args], {
        cwd,
        encoding: options.encoding ?? 'utf8',
        maxBuffer: maxBytes,
        // The fixed settings come last, so no caller's env can turn them back on.
        env: { ...tool.env, ...options.env, ...SCOPE_ENVIRONMENT },
      });
      if (options.input !== undefined) {
        // A git that stops before it reads all of its input reports that with its exit code. The
        // broken pipe on this side is not a second error.
        pending.child.stdin?.on('error', () => {});
        pending.child.stdin?.end(options.input);
      }
      const { stdout, stderr } = await pending;
      return { code: 0, stdout, stderr };
    } catch (err) {
      const code: unknown = typeof err === 'object' && err !== null ? Reflect.get(err, 'code') : null;
      const stdout: unknown = typeof err === 'object' && err !== null ? Reflect.get(err, 'stdout') : '';
      const stderr: unknown = typeof err === 'object' && err !== null ? Reflect.get(err, 'stderr') : '';
      if (code === OUTPUT_TOO_LARGE) {
        return {
          code: null,
          stdout: '',
          stderr: `git printed more than ${maxBytes} bytes for git ${args[0] ?? ''}, more than usabl reads, so usabl could not read its answer`,
        };
      }
      return {
        code: typeof code === 'number' ? code : null,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : err instanceof Error ? err.message : String(err),
      };
    }
  };
}

// A full commit id, SHA-1 or SHA-256. Anything else is not read as a commit.
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function oneLine(stdout: string): string {
  return stdout.replace(/\r?\n$/, '');
}

function gitFailed(branch: string, result: ScopeGitResult): StartingCommit {
  const detail = firstLine(result.stderr);
  return { kind: 'not-found', branch, problem: 'git-failed', detail: detail.length > 0 ? detail : 'git did not run' };
}

const ORIGIN_BRANCHES = 'refs/remotes/origin/';

// refs/remotes/origin/<name>, and never origin/HEAD itself.
function isOriginBranch(ref: string): boolean {
  return ref.startsWith(ORIGIN_BRANCHES) && ref.length > ORIGIN_BRANCHES.length && ref !== TRUSTED_BRANCH_POINTER;
}

// The branch as a person names it: refs/remotes/origin/main reads as origin/main.
function branchName(ref: string): string {
  return ref.startsWith('refs/remotes/') ? ref.slice('refs/remotes/'.length) : ref;
}

/**
 * The commit where HEAD left the trusted branch, or why there is none to use.
 *
 * Each step reads one git exit code. Exit 1 is git's answer "no" for each of these commands, and
 * every other failure is a git failure, never read as "no".
 *
 * Every git call here runs with lazy fetch off, so in a partial clone this lookup never fetches
 * from origin over the network inside a stop. A tree the clone does not have is the
 * `tree-not-in-clone` gap, which names what to load, never "no config".
 */
export async function findStartingCommit(run: ScopeGit): Promise<StartingCommit> {
  const git: ScopeGit = (args, options = {}) => run(args, { ...options, env: { ...options.env, ...NO_LAZY_FETCH } });
  const pointer = await git(['symbolic-ref', '--quiet', TRUSTED_BRANCH_POINTER]);
  if (pointer.code === 1) {
    return { kind: 'no-trusted-branch' };
  }
  if (pointer.code !== 0 || oneLine(pointer.stdout).length === 0) {
    return gitFailed('origin/HEAD', pointer);
  }
  const ref = oneLine(pointer.stdout);
  // Only a branch of origin is a trusted branch. A local branch or a tag can sit on HEAD, which
  // would make HEAD its own starting commit and committed work read as nothing to check.
  if (!isOriginBranch(ref)) {
    return { kind: 'not-found', branch: ref, problem: 'not-remote-branch', detail: null };
  }
  const branch = branchName(ref);

  const tip = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (tip.code === 1) {
    return { kind: 'not-found', branch, problem: 'branch-missing', detail: null };
  }
  const tipCommit = oneLine(tip.stdout);
  if (tip.code !== 0 || !COMMIT_ID.test(tipCommit)) {
    return gitFailed(branch, tip);
  }

  // Parents are read from the commit objects, never from .git/objects/info/commit-graph, which git
  // reads without checking: a patched file made HEAD the starting commit, so a committed screen
  // edit read as nothing to check.
  const base = await git(['-c', 'core.commitGraph=false', 'merge-base', tipCommit, 'HEAD']);
  if (base.code === 1) {
    return { kind: 'not-found', branch, problem: 'no-common-commit', detail: null };
  }
  const commit = oneLine(base.stdout);
  if (base.code !== 0 || !COMMIT_ID.test(commit)) {
    return gitFailed(branch, base);
  }

  // A merge base is an ancestor of HEAD by definition. This is checked anyway, because the scope
  // and the receipt both rest on it, and a commit that is not one would scope the wrong changes.
  const ancestor = await git(['-c', 'core.commitGraph=false', 'merge-base', '--is-ancestor', commit, 'HEAD']);
  if (ancestor.code === 1) {
    return { kind: 'not-found', branch, problem: 'not-ancestor', detail: null };
  }
  if (ancestor.code !== 0) {
    return gitFailed(branch, ancestor);
  }

  // Where policy is read. Both commits are asked, and a lookup that fails is a git failure, never
  // "no config".
  const atStart = await holdsConfig(git, commit, commit);
  if ('failed' in atStart) {
    return gitFailed(branch, atStart.failed);
  }
  if ('notInClone' in atStart) {
    return notInClone(branch, atStart.notInClone);
  }
  const atTip = await holdsConfig(git, tipCommit, isSafeBranchName(branch) ? ref : tipCommit);
  if ('failed' in atTip) {
    return gitFailed(branch, atTip.failed);
  }
  if ('notInClone' in atTip) {
    return notInClone(branch, atTip.notInClone);
  }
  if (!atStart.held && !atTip.held) {
    // origin/HEAD can name an old branch after the project moves its default branch, because a
    // fetch does not move it. A config at the tip of any other branch of origin means usabl is set
    // up in this repository, so this branch is not read as the one that sets it up.
    const elsewhere = await configOnOtherBranch(git, tipCommit);
    if ('failed' in elsewhere) {
      return gitFailed(branch, elsewhere.failed);
    }
    if ('notInClone' in elsewhere) {
      return notInClone(branch, elsewhere.notInClone);
    }
    if (elsewhere.held) {
      return { kind: 'not-found', branch, problem: 'trusted-branch-may-be-stale', detail: elsewhere.name };
    }
  }
  const policy: PolicySource = atStart.held
    ? 'starting-commit'
    : atTip.held
      ? 'branch-older-than-setup'
      : 'branch-sets-usabl-up';
  return { kind: 'found', branch, commit, policy, configOnTrustedBranch: atTip.held, tip: tipCommit };
}

/** The config file whose place decides where policy is read. */
const CONFIG_FILE = 'usabl.config.json';

/**
 * Whether a commit holds usabl.config.json at the repository root.
 *
 * The commit's tree must be readable first: `git cat-file -e` fails for a missing or broken tree,
 * where a lookup of a path in it would answer the same as for a path that is not there. Then
 * `git ls-tree` lists that one root entry; `--full-tree` reads the path from the root wherever git
 * runs. A listing that names the file means held, an empty listing with exit 0 means absent, and
 * every other answer is a git failure, never "no config". Anything at that path, a file, a link, a
 * folder, or a submodule, counts as held, so a strange entry keeps the strict reading.
 *
 * A tree a partial clone does not have is `notInClone`, with `loadName`, the name a person passes
 * to git ls-tree to load it: the full ref of a branch with a plain name, or the commit id. A short
 * name such as origin/main would find a local branch or a tag of that name first.
 */
async function holdsConfig(git: ScopeGit, commit: string, loadName: string): Promise<{ held: boolean } | LookupFailure> {
  const tree = await git(['cat-file', '-e', `${commit}^{tree}`]);
  if (tree.code !== 0) {
    return (await whyTreesMissing(git, [{ commit, name: loadName }])) ?? { failed: tree };
  }
  const listed = await git(['ls-tree', '--full-tree', '--name-only', '-z', commit, '--', CONFIG_FILE]);
  if (listed.code !== 0) {
    return { failed: listed };
  }
  if (listed.stdout.length === 0) {
    return { held: false };
  }
  if (listed.stdout.split('\0').includes(CONFIG_FILE)) {
    return { held: true };
  }
  return { failed: { ...listed, stderr: `git listed an unexpected entry for ${CONFIG_FILE}` } };
}

// The header git cat-file --batch prints before a tree it has: the tree's id, "tree", its size.
const TREE_HEADER = /^([0-9a-f]{40}|[0-9a-f]{64}) tree (\d+)$/;

// Every git call in findStartingCommit runs with lazy fetch off. In a partial clone git would
// otherwise fetch a missing object from origin over the network inside the stop. git 2.45 and
// later honor it; an older git may still fetch, and a fetch that fails is a git failure.
const NO_LAZY_FETCH = { GIT_NO_LAZY_FETCH: '1' } as const;

/**
 * Why a lookup has no answer: git failed or printed what usabl does not read, or this partial
 * clone does not have some trees, listed by the names a person passes to git ls-tree to load them.
 */
type LookupFailure = { failed: ScopeGitResult } | { notInClone: string[] };

// A failure in usabl's own words, carried as git's error so the gap prints it in the frame.
function failure(detail: string): { failed: ScopeGitResult } {
  return { failed: { code: null, stdout: '', stderr: detail } };
}

// The most names the gap lists for trees to load. The count of the rest follows them.
const MAX_LOAD_NAMES = 10;

function notInClone(branch: string, names: readonly string[]): StartingCommit {
  const sorted = [...new Set(names)].sort();
  const shown = sorted.slice(0, MAX_LOAD_NAMES).join(', ');
  const more = sorted.length > MAX_LOAD_NAMES ? `, and ${sorted.length - MAX_LOAD_NAMES} more` : '';
  return { kind: 'not-found', branch, problem: 'tree-not-in-clone', detail: shown + more };
}

// One line of git cat-file --batch-check: the object's id, its type, and its size.
const OBJECT_LINE = /^([0-9a-f]{40}|[0-9a-f]{64}) ([a-z]+) \d+$/;

/**
 * Why git has no tree for these commits, asked only after a tree read failed. Each object is
 * asked for its type, with lazy fetch off. A commit whose tree is missing in a partial clone is
 * `notInClone`: the tree is on origin, and git ls-tree with the item's name loads it. A ref that
 * names a blob has no commit to read, and a missing commit, or a missing tree outside a partial
 * clone, is a broken repository; each of those is a failure that says so. A ref that names a tree
 * never reaches this: git reads that tree as the root tree, so a tree that holds the config counts
 * as held. Null when the answer is not one usabl reads, so the caller keeps git's own error.
 */
async function whyTreesMissing(git: ScopeGit, items: readonly { commit: string; name: string }[]): Promise<LookupFailure | null> {
  const types = await git(['cat-file', '--batch-check'], { input: items.map((item) => `${item.commit}\n`).join('') });
  if (types.code !== 0) {
    return null;
  }
  const lines = types.stdout.split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }
  if (lines.length !== items.length) {
    return null;
  }
  const commits: { commit: string; name: string }[] = [];
  for (const [index, item] of items.entries()) {
    const line = lines[index] ?? '';
    if (line === `${item.commit} missing`) {
      return failure(`git does not have commit ${item.commit} in this clone`);
    }
    const match = OBJECT_LINE.exec(line);
    if (match === null || match[1] !== item.commit) {
      return null;
    }
    const type = match[2] ?? '';
    if (type === 'blob') {
      return failure(`${item.name} names a blob, not a commit, so it has no tree to read`);
    }
    if (type !== 'commit') {
      return null;
    }
    commits.push(item);
  }
  // A commit is there and its tree is not. Only a partial clone leaves a tree on origin.
  const partial = await git(['config', '-z', '--get-regexp', PARTIAL_CLONE_KEYS]);
  if (partial.code === 1) {
    return failure(`git cannot read the tree of ${commits[0]?.commit ?? ''}, and this is not a partial clone`);
  }
  if (partial.code !== 0) {
    return null;
  }
  if (promisorRemote(partial.stdout) === null) {
    return failure(`git cannot read the tree of ${commits[0]?.commit ?? ''}, and this is not a partial clone`);
  }
  return { notInClone: commits.map((item) => item.name) };
}

/**
 * Whether each root tree in the answer of `git cat-file --batch` holds an entry named
 * usabl.config.json, in the order asked, or null when the answer is not what git prints for those
 * trees. A tree git does not have is 'missing'. A header that is not a tree, a size longer than
 * the answer, and an entry cut short are all null. The answer is read one character per byte
 * (latin1), so sizes and the raw ids inside a tree line up with its characters. Anything at that
 * name, a file, a link, a folder, or a submodule, counts as held, as in holdsConfig.
 */
function rootTreesHoldConfig(answer: string, inputs: readonly string[]): (boolean | 'missing')[] | null {
  const held: (boolean | 'missing')[] = [];
  let at = 0;
  for (const input of inputs) {
    const end = answer.indexOf('\n', at);
    if (end === -1) {
      return null;
    }
    const header = answer.slice(at, end);
    if (header === `${input} missing`) {
      held.push('missing');
      at = end + 1;
      continue;
    }
    const match = TREE_HEADER.exec(header);
    if (match === null) {
      return null;
    }
    const idBytes = (match[1] ?? '').length / 2;
    const size = Number(match[2]);
    const start = end + 1;
    if (start + size + 1 > answer.length || answer[start + size] !== '\n') {
      return null;
    }
    const tree = answer.slice(start, start + size);
    let holds = false;
    let entry = 0;
    while (entry < tree.length) {
      const space = tree.indexOf(' ', entry);
      const nul = space === -1 ? -1 : tree.indexOf('\0', space);
      if (nul === -1 || nul + 1 + idBytes > tree.length) {
        return null;
      }
      if (tree.slice(space + 1, nul) === CONFIG_FILE) {
        holds = true;
      }
      entry = nul + 1 + idBytes;
    }
    held.push(holds);
    at = start + size + 1;
  }
  return at === answer.length ? held : null;
}

const LOCAL_BRANCHES = 'refs/heads/';

/**
 * Branch names that are a project's default branch so often that a config at their tip on origin
 * always counts as usabl set up elsewhere, even when this branch is named after one of them or
 * tracks one.
 */
const ALWAYS_COUNTED: ReadonlySet<string> = new Set(['main', 'master', 'trunk', 'develop']);

// One line of the listing: object id, ref, "*" for the branch checked out here or a space, and the
// upstream git records for a local branch, or nothing. git forbids a tab or a newline in a ref
// name, but the upstream comes from branch.<name>.merge in the repository's config, which can hold
// a newline and so add a line of its own. That is why a second "*" line is unexpected.
const LISTING_LINE = /^((?:[0-9a-f]{40}|[0-9a-f]{64}))\t(refs\/[^\t]+)\t([* ])\t((?:refs\/[^\t]+)?)$/;

/**
 * Whether the tip of any branch of origin other than the trusted one holds usabl.config.json at
 * the root, and the first such branch with a plain name, in name order.
 *
 * It reads local objects only, never the network: both git calls run with lazy fetch off. git
 * lists the branches of origin and the local branches once, and one batch read returns each tip's
 * root tree, so a clone with many branches costs two git calls. Whether the config is there comes
 * from the entry names in that tree, never from the config's own object, which a partial clone may
 * not have. A tree a partial clone does not have is `notInClone`, named for git ls-tree. A ref that
 * names a blob, an answer git was not expected to print, and a call that fails are a git failure,
 * never "no config". A ref that names a tree is read as that root tree. A branch name reaches
 * output only when it is a plain name, and no branch name is ever passed to git.
 *
 * This branch's own copy on origin is not evidence that usabl is set up elsewhere, so a branch
 * that sets usabl up and is pushed still reads as one. The branch of origin with the current
 * branch's name, and the current branch's upstream when it is a branch of origin, are skipped,
 * unless the name on origin is one of ALWAYS_COUNTED. With a detached HEAD nothing is skipped.
 */
async function configOnOtherBranch(
  git: ScopeGit,
  trustedTip: string,
): Promise<{ held: false } | { held: true; name: string | null } | LookupFailure> {
  const listed = await git(
    ['for-each-ref', '--format=%(objectname)%09%(refname)%09%(HEAD)%09%(upstream)', ORIGIN_BRANCHES, LOCAL_BRANCHES],
    { env: NO_LAZY_FETCH },
  );
  if (listed.code !== 0) {
    return { failed: listed };
  }
  const unexpected = (result: ScopeGitResult, what: string) => ({ failed: { ...result, stderr: `git printed an unexpected line for ${what}` } });
  const originRefs: { commit: string; ref: string }[] = [];
  const ownCopies = new Set<string>();
  let current = 0;
  for (const line of listed.stdout.split('\n')) {
    if (line.length === 0) {
      continue;
    }
    const match = LISTING_LINE.exec(line);
    if (match === null) {
      return unexpected(listed, 'the branches');
    }
    const [, commit = '', ref = '', head = '', upstream = ''] = match;
    if (ref.startsWith(LOCAL_BRANCHES)) {
      if (head === '*') {
        current += 1;
        if (current > 1) {
          return unexpected(listed, 'the branch checked out here');
        }
        ownCopies.add(ORIGIN_BRANCHES + ref.slice(LOCAL_BRANCHES.length));
        if (upstream.startsWith(ORIGIN_BRANCHES)) {
          ownCopies.add(upstream);
        }
      }
      continue;
    }
    if (!ref.startsWith(ORIGIN_BRANCHES)) {
      return unexpected(listed, 'the branches');
    }
    originRefs.push({ commit, ref });
  }
  const refsByCommit = new Map<string, string[]>();
  for (const { commit, ref } of originRefs) {
    // The trusted branch's tip was asked already, and origin/HEAD names it.
    if (ref === TRUSTED_BRANCH_POINTER || commit === trustedTip) {
      continue;
    }
    if (ownCopies.has(ref) && !ALWAYS_COUNTED.has(ref.slice(ORIGIN_BRANCHES.length))) {
      continue;
    }
    refsByCommit.set(commit, [...(refsByCommit.get(commit) ?? []), ref]);
  }
  const commits = [...refsByCommit.keys()].sort();
  if (commits.length === 0) {
    return { held: false };
  }
  const input = commits.map((commit) => `${commit}^{tree}\n`).join('');
  const batch = await git(['cat-file', '--batch'], { input, env: NO_LAZY_FETCH, encoding: 'latin1' });
  if (batch.code !== 0) {
    return { failed: batch };
  }
  const trees = rootTreesHoldConfig(
    batch.stdout,
    commits.map((commit) => `${commit}^{tree}`),
  );
  if (trees === null) {
    return unexpected(batch, 'the trees of the branches of origin');
  }
  const heldRefs: string[] = [];
  const missing: { commit: string; name: string }[] = [];
  for (const [index, commit] of commits.entries()) {
    const refs = refsByCommit.get(commit) ?? [];
    if (trees[index] === true) {
      heldRefs.push(...refs);
    } else if (trees[index] === 'missing') {
      // The name a person passes to git ls-tree: the full ref of the first branch with a plain name,
      // or the commit id. git looks a short name up under refs/heads/ and refs/tags/ first.
      missing.push({ commit, name: refs.filter((ref) => isSafeBranchName(branchName(ref))).sort()[0] ?? commit });
    }
  }
  // A config found is the answer, even when some other trees are missing.
  if (heldRefs.length > 0) {
    const plain = heldRefs.map(branchName).filter(isSafeBranchName).sort();
    return { held: true, name: plain[0] ?? null };
  }
  if (missing.length > 0) {
    return (
      (await whyTreesMissing(git, missing)) ??
      failure('git does not have the tree of a branch of origin in this clone, and usabl does not fetch it')
    );
  }
  return { held: false };
}

// The name a scope gap gives for the trusted branch when origin names none.
const NO_TRUSTED_BRANCH_NAME = 'none (origin names no default branch)';

/** Why a check could not tell which committed changes to check. */
export type ScopeProblem = StartingCommitProblem | 'listing-failed' | 'link-not-bound';

/**
 * What a check with the Stop hook's scope checks. `scan` carries the changed list (absent means
 * the changes that are not committed, which run() lists itself), the commit it was taken from or
 * null, the commit policy is read and guarded at or null for the working tree compared with the
 * last commit, whether that policy is the branch's own because the branch sets usabl up, and the
 * note to print, or null. `gap` means the check cannot tell which changes CI will check, so it
 * checks nothing. `older-than-setup` means the branch left the trusted branch before usabl was set
 * up there, so it checks nothing until the branch is updated.
 */
export type BranchScope =
  | {
      kind: 'scan';
      changedFiles?: string[];
      baseRevision: string | null;
      policyRef: string | null;
      policyFromBranch: boolean;
      note: string | null;
      // The tip of the trusted branch, or null with no trusted branch.
      tip: string | null;
      // The tip when the check also judges against it: policy is read at the starting commit and the
      // tip is ahead of it, so CI, which judges against the tip, can see more. Null otherwise.
      mainTip: string | null;
      // The trusted branch the starting commit was found on, such as origin/main, or null with none.
      branch: string | null;
    }
  | { kind: 'gap'; problem: ScopeProblem; branch: string; detail: string | null }
  | { kind: 'older-than-setup'; branch: string };

/**
 * The note on the verdict line of a check that read the branch's own policy, because the branch
 * sets usabl up. It goes inside the brackets after the exit code, so a reader of the verdict
 * alone still sees it.
 */
export const POLICY_FROM_BRANCH_VERDICT_NOTE = 'policy from this branch, not approved yet';

/**
 * The note for a check on a branch that sets usabl up. Neither the trusted branch nor the commit
 * where this branch left it has a config, so there is no trusted policy to read. The check reads
 * the branch's own, and says that CI still asks for approval. It is usabl's own text.
 */
export const POLICY_FROM_BRANCH_NOTE =
  'Note: this branch sets usabl up. The trusted branch and the commit where this branch left it have no usabl.config.json, ' +
  'so usabl read policy from this branch: its config and the guarded files the config names, such as the routes, the waivers, and the evidence floor. ' +
  'That policy is not approved yet: a code owner must approve it in CI before it counts, and the policy check on the pull request asks for that approval.';

/**
 * The lines for a branch that left the trusted branch before usabl was set up there. The trusted
 * branch's name comes from the repository, so the caller prints it inside the untrusted frame.
 * `checked` says what was not checked (nothing, or nothing on this stop). `then` says what to do
 * after the update: stop again, or run the check again.
 */
export function olderThanSetupLines(checked: string, then: string): { head: string; next: string } {
  return {
    head:
      'usabl is set up on the trusted branch but not on this branch (the trusted branch is named under "trusted branch" in the untrusted text below): ' +
      `the commit where this branch left the trusted branch has no usabl.config.json, so this branch has no policy usabl can trust, and usabl checked ${checked}.`,
    next: `Next: update this branch from the trusted branch (merge it or rebase onto it), then ${then}.`,
  };
}

/** What `usabl check --branch-scope` prints for a branch older than the setup. */
export function olderThanSetupText(scope: Extract<BranchScope, { kind: 'older-than-setup' }>): string {
  const lines = olderThanSetupLines('nothing', 'run usabl check --branch-scope again');
  return [
    `usabl: NOT verified - ${lines.head}`,
    lines.next,
    frameUntrustedBlock([boundField(`trusted branch: ${scope.branch}`, 'gapReason')]),
  ].join('\n');
}

/**
 * The note for a check in a repository with no trusted branch to compare with. The check keeps
 * the uncommitted scope, and this note follows its answer, so nothing to check or a verified line
 * never reads as a check of the whole branch. It is usabl's own text.
 */
export const NO_TRUSTED_BRANCH_NOTE =
  'Note: usabl found no trusted branch to compare this branch with, because git records no default branch for origin ' +
  `(${TRUSTED_BRANCH_POINTER} is not set). So this stop checked only the changes that are not committed. ` +
  'Work already committed on this branch was not checked on this stop. To check it on every stop, run ' +
  'git remote set-head origin --auto, which records the default branch of origin. A repository with no remote ' +
  'named origin needs one that holds the trusted branch first. Without a trusted branch, usabl also did not judge ' +
  'this branch against the tip of a trusted branch, which CI judges a pull request against.';

/** One plain reason per problem, in usabl's own words. */
export const SCOPE_PROBLEM_REASONS: Record<ScopeProblem, string> = {
  'not-remote-branch':
    'git names that ref as the default branch of origin, which is not a branch of origin under refs/remotes/origin/, so usabl does not trust it',
  'branch-missing': 'git names that branch as the default branch of origin, but this clone has no commit for it',
  'no-common-commit':
    'this branch and the trusted branch share no commit in this clone, which happens in a shallow clone or on a branch with unrelated history',
  'not-ancestor': 'the commit git found is not an ancestor of HEAD, so it cannot be where this branch started',
  'trusted-branch-may-be-stale':
    'neither that branch nor the commit where this branch left it has usabl.config.json, but another branch of origin has one at its tip, ' +
    'so origin/HEAD may be stale: after a project moves its default branch, a fetch does not move origin/HEAD. ' +
    'usabl does not read this branch as one that sets usabl up while another branch of origin has a config ' +
    '(the first such branch with a plain name is under "branch with usabl.config.json" in the untrusted text below)',
  'tree-not-in-clone':
    'this is a partial clone that does not have the tree of a commit usabl needs to read ' +
    '(a treeless clone leaves trees on origin until git needs them), and usabl does not fetch from origin inside a check',
  'git-failed': 'git failed while it looked for that commit (its error is under "error" in the untrusted text below)',
  'listing-failed':
    'git could not list the files changed since that commit (its error is under "error" in the untrusted text below)',
  'link-not-bound':
    'a link in this repository points at a folder, or at something else that is not a file, outside the files usabl hashes',
};

/**
 * The first line of a scope gap, shared by the Stop hook and `usabl check --branch-scope`. `what`
 * says what was checked: "on this stop", or nothing for a check.
 */
export function scopeGapHeadline(problem: ScopeProblem, what: string): string {
  if (problem === 'link-not-bound') {
    // The dev server serves the target's files through the link, but a receipt cannot bind them,
    // so no wait and no fetch clears it.
    return (
      'NOT verified - not covered: a link in this repository (named under "link" in the untrusted text below) ' +
      'points at a folder, or at something else that is not a file, outside the files usabl hashes. The dev server ' +
      'serves what it points to, but usabl cannot bind that to a receipt or tell whether it changed, so it checked ' +
      `nothing${what}.`
    );
  }
  return (
    'NOT verified - not covered: usabl could not find where this branch left the trusted branch ' +
    `(named under "trusted branch" in the untrusted text below), because ${SCOPE_PROBLEM_REASONS[problem]}. ` +
    `So it could not tell which committed changes CI will check, and it checked nothing${what}. ` +
    'It did not fall back to the uncommitted changes alone or to the whole history.'
  );
}

// The problems a fetch alone does not clear, because origin/HEAD itself names the wrong ref. After
// a default branch rename, origin/HEAD still names the old branch, and a fetch does not move it.
const SET_HEAD_FIRST: ReadonlySet<ScopeProblem> = new Set<ScopeProblem>([
  'not-remote-branch',
  'branch-missing',
  'trusted-branch-may-be-stale',
]);

/**
 * The untrusted line for a scope gap's detail, or null when it has none: git's error, the other
 * branch of origin that holds a config, or the names whose trees a partial clone does not have.
 * Each comes from the repository, so the caller prints it inside the untrusted frame.
 */
export function scopeGapDetailPiece(scope: { problem: ScopeProblem; detail: string | null }): string | null {
  if (scope.detail === null) {
    return null;
  }
  if (scope.problem === 'trusted-branch-may-be-stale') {
    return `branch with ${CONFIG_FILE}: ${scope.detail}`;
  }
  if (scope.problem === 'tree-not-in-clone') {
    return `tree not in this clone: ${scope.detail}`;
  }
  if (scope.problem === 'link-not-bound') {
    return `link: ${scope.detail}`;
  }
  return `error: ${scope.detail}`;
}

/**
 * The next step for a scope gap, shared by the Stop hook and `usabl check --branch-scope`.
 * `then` says what to do after the fix: stop again, or run the check again.
 */
export function scopeGapNextStep(problem: ScopeProblem, then: string): string {
  if (problem === 'link-not-bound') {
    return (
      'Next: commit what the link points to, or replace the link with the files it points to ' +
      `(a link to a single file outside the repository is fine), then ${then}.`
    );
  }
  // git fetch does not load trees in a treeless clone. git ls-tree reads the tree, so git loads it.
  if (problem === 'tree-not-in-clone') {
    return (
      'Next: run git ls-tree once with each name under "tree not in this clone" in the untrusted text below, ' +
      `for example git ls-tree refs/remotes/origin/main, so git loads that tree from origin, then ${then}.`
    );
  }
  const fetch =
    'fetch the trusted branch with the history this branch grew from, for example git fetch origin, ' +
    'or git fetch --unshallow in a shallow clone';
  const first = SET_HEAD_FIRST.has(problem)
    ? `Next: run git remote set-head origin --auto, which records the default branch of origin again, then ${fetch}, then ${then}.`
    : `Next: ${fetch}, then ${then}.`;
  return (
    `${first} If the branch shares no history with the trusted branch, run usabl check and check the change by hand ` +
    'before you call it accessible.'
  );
}

/** The check a message tells the reader to run. */
export type CheckCommand = 'usabl check' | 'usabl check --branch-scope';

/**
 * The check whose receipt answers the next stop. A stop with a starting commit verifies a receipt
 * only when it binds that commit, and a plain usabl check binds none, so advice on such a stop
 * names usabl check --branch-scope. A stop with no starting commit keeps usabl check.
 */
export function checkCommandFor(baseRevision: string | null): CheckCommand {
  return baseRevision === null ? 'usabl check' : 'usabl check --branch-scope';
}

/**
 * What `usabl check --branch-scope` prints when it cannot tell which changes to check. It gives
 * the reason the Stop hook gives, and the branch name and git's error go inside the untrusted
 * frame, because git prints text this repository controls.
 */
export function branchScopeGapText(scope: Extract<BranchScope, { kind: 'gap' }>): string {
  const lines = [`usabl: ${scopeGapHeadline(scope.problem, '')}`, scopeGapNextStep(scope.problem, 'run usabl check --branch-scope again')];
  const detail = scopeGapDetailPiece(scope);
  const pieces = [`trusted branch: ${scope.branch}`, ...(detail === null ? [] : [detail])];
  return [...lines, frameUntrustedBlock(pieces.map((piece) => boundField(piece, 'gapReason')))].join('\n');
}

/**
 * What a plain `usabl check` prints when a link in this repository points at a folder, or at
 * something else that is not a file, outside the files usabl hashes. It is the gap
 * `--branch-scope` gives for the same link. The link's name comes from the repository, so it goes
 * inside the untrusted frame.
 */
export function unboundLinkCheckText(link: string): string {
  const detail = scopeGapDetailPiece({ problem: 'link-not-bound', detail: firstLine(link) }) ?? '';
  return [
    `usabl: ${scopeGapHeadline('link-not-bound', '')}`,
    scopeGapNextStep('link-not-bound', 'run usabl check again'),
    frameUntrustedBlock([boundField(detail, 'gapReason')]),
  ].join('\n');
}

function errorText(err: unknown): string {
  return firstLine(err instanceof Error ? err.message : String(err));
}

/**
 * What a check with the Stop hook's scope checks: every file changed since this branch left the
 * trusted branch, plus the changes that are not committed. The committed part is listed by
 * listChangedFiles, the function CI uses, from the starting commit itself, so the lists cannot
 * drift apart. The Stop hook and `usabl check --branch-scope` both call this.
 *
 * A starting commit that cannot be found or used, a lookup that throws, and a listing that fails
 * are a gap. The check never falls back to the uncommitted changes, to the whole history, or to
 * nothing to check. With no trusted branch at all it keeps the uncommitted scope, with the note.
 *
 * Policy is read at the starting commit when that commit holds a config. On a branch that sets
 * usabl up it is read from the branch, with the note that says so. A branch older than the setup
 * on the trusted branch checks nothing. See PolicySource.
 */
export async function resolveBranchScope(
  find: () => Promise<StartingCommit>,
  git: Pick<GitReader, 'diffNameOnly' | 'statusZ'>,
): Promise<BranchScope> {
  // A lookup that throws is a git failure, never the narrower scope.
  const start = await find().catch(
    (err: unknown): StartingCommit => ({ kind: 'not-found', branch: 'origin/HEAD', problem: 'git-failed', detail: errorText(err) }),
  );
  if (start.kind === 'not-found') {
    return { kind: 'gap', problem: start.problem, branch: start.branch, detail: start.detail };
  }
  if (start.kind === 'no-trusted-branch') {
    // The run lists the changes itself here, and a run that fails does not block a stop. A link no
    // receipt can bind is found now, so the stop blocks and names it. Any other listing failure is
    // left to the run, which reports it.
    const link = await git.statusZ().then(
      () => null,
      (err: unknown) => (err instanceof UnboundLinkError ? err.link : null),
    );
    if (link !== null) {
      return { kind: 'gap', problem: 'link-not-bound', branch: NO_TRUSTED_BRANCH_NAME, detail: firstLine(link) };
    }
    return { kind: 'scan', baseRevision: null, policyRef: null, policyFromBranch: false, note: NO_TRUSTED_BRANCH_NOTE, tip: null, mainTip: null, branch: null };
  }
  if (start.policy === 'branch-older-than-setup') {
    return { kind: 'older-than-setup', branch: start.branch };
  }
  let changedFiles: string[];
  try {
    changedFiles = await listChangedFiles(git, start.commit);
  } catch (err) {
    if (err instanceof UnboundLinkError) {
      return { kind: 'gap', problem: 'link-not-bound', branch: start.branch, detail: firstLine(err.link) };
    }
    return { kind: 'gap', problem: 'listing-failed', branch: start.branch, detail: errorText(err) };
  }
  if (start.policy === 'branch-sets-usabl-up') {
    return {
      kind: 'scan',
      changedFiles,
      baseRevision: start.commit,
      policyRef: null,
      policyFromBranch: true,
      note: POLICY_FROM_BRANCH_NOTE,
      tip: start.tip ?? null,
      mainTip: null,
      branch: start.branch,
    };
  }
  const tip = start.tip ?? null;
  return {
    kind: 'scan',
    changedFiles,
    baseRevision: start.commit,
    policyRef: start.commit,
    policyFromBranch: false,
    note: null,
    tip,
    mainTip: tip !== null && tip !== start.commit ? tip : null,
    branch: start.branch,
  };
}

/**
 * The name of the untrusted piece that holds the trusted branch the check found, such as origin/main.
 * The name comes from the repository, so it is printed inside the untrusted frame.
 */
export const TRUSTED_BRANCH_PIECE = 'trusted branch';

/** The step to merge the trusted branch in, which names it through the untrusted piece. */
const MERGE_TRUSTED_BRANCH =
  `merge the trusted branch named under "${TRUSTED_BRANCH_PIECE}" in the untrusted text below into this branch, ` +
  'for example with git merge and that name';

/**
 * The line a check on a branch behind the trusted branch adds to a regression, when the fixes main
 * confirmed after the branch left it made the floor stricter. It is usabl's own text. The caller
 * prints the trusted branch inside the untrusted frame, under TRUSTED_BRANCH_PIECE.
 */
export const BEHIND_TRUSTED_BRANCH_LINE =
  'This branch is behind the trusted branch. CI judges a pull request against the tip of the trusted branch, and main ' +
  'confirmed fixes there after this branch left it, so CI accepts fewer accessibility barriers than the commit where ' +
  `this branch started, and usabl judged this check the same way. Next: ${MERGE_TRUSTED_BRANCH}, then fix what is still reported.`;

/**
 * The lines for a check that found guarded policy files the trusted branch changed after this branch
 * left it. CI compares guarded policy with the tip of the trusted branch, so it reads those files as
 * changed by the pull request, asks a code owner to approve them, and judges accessibility with the
 * trusted branch's versions. `checked` says what was checked, `then` what to do after the merge. The
 * file names and the trusted branch come from the repository, so the caller prints them inside the
 * untrusted frame, under MAIN_CHANGED_PIECE and TRUSTED_BRANCH_PIECE.
 */
export function mainChangedPolicyLines(count: number, checked: string, then: string): { head: string; why: string; next: string } {
  return {
    head:
      `NOT verified - the trusted branch changed ${String(count)} guarded policy file${count === 1 ? '' : 's'} after this branch left it, ` +
      `named under "${MAIN_CHANGED_PIECE}" in the untrusted text below, and usabl checked ${checked}.`,
    why:
      'CI compares guarded policy with the tip of the trusted branch, so it reads these files as changed by this pull request, ' +
      'asks a code owner to approve them, and judges accessibility with the trusted branch\'s versions of them.',
    next: `Next: ${MERGE_TRUSTED_BRANCH}, then ${then}. Do not edit those files to clear this.`,
  };
}

/** The name of the untrusted piece that lists the guarded files the trusted branch changed. */
export const MAIN_CHANGED_PIECE = 'changed on the trusted branch';

/** The note a VERIFIED or idle line carries when usabl could not judge against the tip of the trusted branch. */
export const MAIN_TIP_NOT_JUDGED_VERDICT_NOTE = 'tip of the trusted branch not judged';

/**
 * The notice for a check that could not judge against the tip of the trusted branch: the guard could
 * not read policy there, or the debt history could not be read there. The check was judged at the
 * starting commit, as before. `then` says what to do after the fix. The reason comes from git, so the
 * caller prints it inside the untrusted frame, under "reason".
 */
export function mainTipNotJudgedLines(then: string): string[] {
  return [
    'NOT verified against the tip of the trusted branch - usabl could not judge this check against the tip of the trusted branch, ' +
      'which CI judges a pull request against (the reason is under "reason" in the untrusted text below). usabl judged it against ' +
      'the commit where this branch left the trusted branch, as before, so CI can find accessibility barriers or guarded policy ' +
      'changes that this check did not.',
    `Next: fetch the trusted branch again, for example git fetch origin, and run git fsck if this stays, then ${then}.`,
  ];
}
