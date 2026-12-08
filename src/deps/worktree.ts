/**
 * The working tree as the checks see it: the bytes on disk, compared with the blobs HEAD stores.
 *
 * The tree a receipt binds and the list of changed files both come from one walk. usabl reads the
 * HEAD commit and its trees itself, checking each object's id, takes the index's names and the new
 * files from git, reads the kind and the bytes of each path itself, and hashes the bytes with no
 * filter at all. git is never asked whether a file changed, and never asked to convert bytes for
 * that answer. None of these changes the answer: an index flag, the index's saved file info
 * (core.trustctime, core.ignoreStat), an fsmonitor hook, core.ignorecase, an attribute (ident,
 * working-tree-encoding, filter), a filter driver, a replace ref or a graft, a variable that points
 * git elsewhere, or an object file overwritten with other bytes. No filter program and no hook
 * runs. What it does not cover is stated in the threat model: new files that .git/info/exclude
 * hides, and a deletion under sparse patterns the agent wrote or in a submodule folder it emptied.
 * For those two, checkoutState gives the Stop hook the state to pin at the start of a session. A
 * tree usabl cannot build from the bytes the checks read (a name git will not store, or a link
 * whose target the walk does not hash) is a tree id that never repeats.
 *
 * The committed changes from the merge base of a trusted ref to HEAD are read the same way: the
 * commits and every tree compared are checked against their ids. git finds the merge base with the
 * commit-graph file off, from the parents the commit objects store.
 *
 * This unit reports repository facts only and never decides coverage or verdicts.
 */
import { isAscii } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readlinkSync, realpathSync, type BigIntStats } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, normalize, relative, isAbsolute } from 'node:path';
import type { SparseRepository } from '../contracts/index.js';
import { operatorText } from '../intake/config-error.js';
import { foldName, nameFromBytes, nameToBytes } from '../primitives/tree-names.js';
import { GIT_ENVIRONMENT, gitProcess, type TrustedProcess } from './git-environment.js';
import { PARTIAL_CLONE_KEYS, type PromisorDetails, REMOTE_DETAIL_KEYS, promisorDetails, promisorRemote } from './partial-clone.js';
import { openRegularFile, readRegularFileSync } from './regular-file.js';
import { trimTrailingSlashes } from '../primitives/trailing-text.js';

/** One changed path, from the repository root, with a status letter like git status prints. */
export interface WorktreeChange {
  code: string;
  path: string;
}

/** Thrown when the working tree cannot be read against HEAD because HEAD does not exist. */
export class NoHeadError extends Error {
  override name = 'NoHeadError';
}

// Listings that git may never make long enough to need a limit, such as the HEAD tree, are read in
// full. The new-file listing has the same limit and advice as the other change listings.
export interface WorktreeOptions {
  cwd: string;
  maxBuffer: number;
  tooLong: (command: string) => Error;
}

// Settings forced on every listing. git walks the folders itself and never asks the agent's
// fsmonitor hook, and never trusts the untracked cache. An empty core.fsmonitor turns the hook off
// in every git usabl supports: older git reads the value as a hook path, newer git as true or false.
// core.ignorecase=false: with it true on a file system that tells case apart, git left out a new
// file whose name differs from a tracked one only in case, and a folder named .GIT. On a file
// system that does not tell case apart, false can only list more names, never fewer.
const LISTING_SETTINGS = ['-c', 'core.fsmonitor=', '-c', 'core.untrackedCache=false', '-c', 'core.ignorecase=false'];

interface GitResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  overLimit: boolean;
}

function runGit(
  cwd: string,
  args: readonly string[],
  options: { input?: Buffer; env?: Record<string, string>; maxBuffer?: number } = {},
): Promise<GitResult> {
  return new Promise((resolve) => {
    let tool: TrustedProcess;
    try {
      tool = gitProcess(cwd);
    } catch (err) {
      // A missing git gives the same result as a spawn that fails.
      resolve({ code: null, stdout: Buffer.alloc(0), stderr: err instanceof Error ? err.message : String(err), overLimit: false });
      return;
    }
    const child = spawn(tool.file, [...args], {
      cwd,
      env: { ...tool.env, ...options.env, ...GIT_ENVIRONMENT },
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let overLimit = false;
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (options.maxBuffer !== undefined && size > options.maxBuffer) {
        overLimit = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => resolve({ code: null, stdout: Buffer.alloc(0), stderr: err.message, overLimit }));
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(chunks), stderr, overLimit }));
    if (options.input !== undefined && child.stdin !== null) {
      // A command that ends before it reads all of stdin closes the pipe. Its exit code says so.
      child.stdin.on('error', () => {});
      child.stdin.end(options.input);
    }
  });
}

function firstLineOf(text: string): string {
  return operatorText(text.split('\n')[0] ?? '');
}

async function mustGit(cwd: string, args: readonly string[], what: string, input?: Buffer): Promise<Buffer> {
  const result = await runGit(cwd, args, input === undefined ? {} : { input });
  if (result.code !== 0) {
    throw new Error(`git ${what} failed, so usabl could not read the working tree. ${firstLineOf(result.stderr)}`.trim());
  }
  return result.stdout;
}

function splitNul(output: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  let end = output.indexOf(0, start);
  while (end >= 0) {
    if (end > start) {
      parts.push(output.subarray(start, end));
    }
    start = end + 1;
    end = output.indexOf(0, start);
  }
  if (start < output.length) {
    parts.push(output.subarray(start));
  }
  return parts;
}

// A name in git's C quoting: every byte outside printable ASCII as three octal digits, and " and
// \ escaped. git hash-object --stdin-paths reads a line that starts with a double quote this way,
// so every name, one with a newline or with bytes that are not UTF-8 included, reaches it whole.
function cQuote(raw: Buffer): string {
  let quoted = '"';
  for (const byte of raw) {
    if (byte === 0x22 || byte === 0x5c) {
      quoted += `\\${String.fromCharCode(byte)}`;
    } else if (byte >= 0x20 && byte <= 0x7e) {
      quoted += String.fromCharCode(byte);
    } else {
      quoted += `\\${byte.toString(8).padStart(3, '0')}`;
    }
  }
  return `${quoted}"`;
}

/** The repository the reader works in, as git reports it, after the root check. */
interface Repository extends ObjectStore {
  topBytes: Buffer;
  sparsePatterns: string;
  fileMode: boolean;
  sparse: boolean;
}

/**
 * What reading objects needs: a folder to run git in and the repository's hash. Reads of a ref by
 * id never look at the working tree, so they need none of the root checks.
 */
interface ObjectStore {
  top: string;
  format: 'sha1' | 'sha256';
  // The git folder of a submodule's repository whose working folder may be gone, such as one under
  // .git/modules for a submodule a change removed. git is run in `top` and pointed at it.
  gitDir?: string;
  // What the advice may say about the remote a partial clone leaves objects on, or null in a full
  // clone. Read only after git finds an object missing, so it is not set until then.
  promisor?: PromisorDetails | null;
}

const ELSEWHERE_MESSAGE =
  'git reads the working tree from a folder other than the repository usabl runs in, so usabl would check files ' +
  'the dev server does not serve and checked nothing. This most often means core.worktree is set in .git/config. ' +
  'Remove it with git config --unset core.worktree, then run usabl again.';

// A real path, or null when it cannot be resolved.
function realOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/**
 * The repository root, from git, as a physical path. Three checks keep git on the repository the
 * folder usabl was given belongs to. That folder must be the root or a folder inside it. git run in
 * the root must find the same repository as git run in that folder: core.worktree naming a parent
 * folder that is a repository of its own passed the first check, and every read then listed the
 * parent's files. And core.worktree, when it is set at all, must name the root. When any check
 * fails, git would list and hash files the dev server does not serve, and the reader stops with an
 * error rather than read them.
 */
async function openRepository(cwd: string): Promise<Repository> {
  const lines = (
    await mustGit(
      cwd,
      ['rev-parse', '--show-toplevel', '--show-object-format', '--git-path', 'info/sparse-checkout', '--absolute-git-dir'],
      'rev-parse',
    )
  )
    .toString('utf8')
    .split('\n');
  const [shownTop = '', format = '', sparsePatterns = '', shownGitDir = ''] = lines;
  const top = realOrNull(shownTop);
  const here = realOrNull(cwd);
  if (top === null || here === null) {
    throw new Error(`usabl could not read the folder git names as the repository root, ${operatorText(shownTop)}.`);
  }
  const inside = relative(top, here);
  if (inside.startsWith('..') || isAbsolute(inside)) {
    throw new Error(ELSEWHERE_MESSAGE);
  }
  const gitDir = realOrNull(shownGitDir);
  const fromTop = await runGit(top, ['rev-parse', '--absolute-git-dir']);
  if (gitDir === null || fromTop.code !== 0 || realOrNull(fromTop.stdout.toString('utf8').replace(/\n$/u, '')) !== gitDir) {
    throw new Error(ELSEWHERE_MESSAGE);
  }
  // git reads a relative core.worktree from the repository folder.
  const worktree = (await runGit(top, ['config', '--path', '--get', 'core.worktree'])).stdout.toString('utf8').replace(/\n$/u, '');
  if (worktree.length > 0 && realOrNull(isAbsolute(worktree) ? worktree : join(gitDir, worktree)) !== top) {
    throw new Error(ELSEWHERE_MESSAGE);
  }
  const config = async (key: string): Promise<string> =>
    (await runGit(top, ['config', '--bool', '--get', key])).stdout.toString('utf8').trim();
  return {
    top,
    topBytes: Buffer.from(`${top}/`),
    format: format.trim() === 'sha256' ? 'sha256' : 'sha1',
    // git prints the pattern file's path from the folder it ran in when it is not absolute.
    sparsePatterns: isAbsolute(sparsePatterns) ? sparsePatterns : join(cwd, sparsePatterns),
    // git reads the executable bit unless core.fileMode is false. The bit changes no byte a check
    // reads, so the setting decides only the mode the tree records.
    fileMode: (await config('core.fileMode')) !== 'false',
    sparse: (await config('core.sparseCheckout')) === 'true',
  };
}

interface Entry {
  raw: Buffer;
  headMode?: string;
  headId?: string;
  indexMode?: string;
  inIndex: boolean;
  skipWorktree: boolean;
}

// behindLink: a path with a link in its folder part. git never lists a path through a link, so a
// file reached that way is not the file the tree records.
type Kind = 'missing' | 'file' | 'link' | 'folder' | 'other' | 'behindLink';

function kindOf(path: Buffer): { kind: Kind; stats?: BigIntStats } {
  try {
    const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (stats === undefined) {
      return { kind: 'missing' };
    }
    const kind = stats.isFile() ? 'file' : stats.isSymbolicLink() ? 'link' : stats.isDirectory() ? 'folder' : 'other';
    return { kind, stats };
  } catch (err) {
    // A path below a file is not there either. Any other failure is a path usabl cannot read.
    return { kind: typeof err === 'object' && err !== null && Reflect.get(err, 'code') === 'ENOTDIR' ? 'missing' : 'other' };
  }
}

const TAB = 0x09;
const LINK_MODE = '120000';
const SUBMODULE_MODE = '160000';
const TREE_MODE = '040000';
const FULL_OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/u;

/**
 * Every path the walk reads: each entry of the base tree (HEAD, or the commit a submodule's outer
 * repository records), each entry of the index, and each new file git does not ignore. The index is
 * read only for the names it holds and its skip-worktree tag. Its ids and its saved file info are
 * never trusted.
 */
async function listPaths(repo: Repository, base: string | null, options: WorktreeOptions): Promise<{ entries: Entry[]; untracked: Buffer[] }> {
  const byName = new Map<string, Entry>();
  const entries: Entry[] = [];
  const entryFor = (raw: Buffer): Entry => {
    const key = raw.toString('latin1');
    let entry = byName.get(key);
    if (entry === undefined) {
      entry = { raw: Buffer.from(raw), inIndex: false, skipWorktree: false };
      byName.set(key, entry);
      entries.push(entry);
    }
    return entry;
  };
  if (base !== null) {
    for (const record of await readBaseTree(repo, base)) {
      const entry = entryFor(record.raw);
      entry.headMode = record.mode;
      entry.headId = record.id;
    }
  }
  // "TAG MODE ID STAGE\tNAME". S, or a lower case s, is the skip-worktree tag.
  for (const record of splitNul(await mustGit(repo.top, [...LISTING_SETTINGS, 'ls-files', '-v', '-s', '-z'], 'ls-files'))) {
    const tab = record.indexOf(TAB);
    if (tab < 0) continue;
    const entry = entryFor(record.subarray(tab + 1));
    entry.inIndex = true;
    const indexMode = record.subarray(2, tab).toString('latin1').split(' ')[0];
    if (indexMode !== undefined) entry.indexMode = indexMode;
    const tag = record[0];
    entry.skipWorktree ||= tag === 0x53 || tag === 0x73;
  }
  // New files one by one. A user's status.showUntrackedFiles does not apply to ls-files.
  const others = await runGit(repo.top, [...LISTING_SETTINGS, 'ls-files', '-z', '--others', '--exclude-standard'], {
    maxBuffer: options.maxBuffer,
  });
  if (others.overLimit) {
    throw options.tooLong('ls-files');
  }
  if (others.code !== 0) {
    throw new Error(`git ls-files failed, so usabl could not list new files. ${firstLineOf(others.stderr)}`.trim());
  }
  const untracked: Buffer[] = [];
  for (const raw of splitNul(others.stdout)) {
    if (!byName.has(raw.toString('latin1'))) {
      untracked.push(Buffer.from(raw));
    }
  }
  return { entries, untracked };
}

function objectId(repo: ObjectStore, type: string, bytes: Buffer): string {
  return createHash(repo.format).update(`${type} ${String(bytes.length)}\0`).update(bytes).digest('hex');
}

function blobId(repo: ObjectStore, bytes: Buffer): string {
  return objectId(repo, 'blob', bytes);
}

// The options that point git at a store's own git folder. Its working folder is named as that same
// folder, because git stops when the core.worktree a removed submodule's repository names is gone.
// No command run this way reads a working tree.
function storeArgs(repo: ObjectStore): string[] {
  return repo.gitDir === undefined ? [] : ['--git-dir', repo.gitDir, '--work-tree', repo.gitDir];
}

/** One object git cat-file --batch printed: its id, its type, and its bytes, or null when missing. */
type StoredObject = { id: string; type: string; bytes: Buffer } | null;

// Objects by name, in the order asked, as git stores them. git does not check an object's id
// against its bytes when it reads it, so the caller checks.
async function readObjects(repo: ObjectStore, names: readonly string[], what = 'the working tree'): Promise<StoredObject[]> {
  return (await readObjectsUpTo(repo, names, what)) ?? [];
}

// readObjects, with the output capped at `cap` bytes when one is given: null when git printed
// more, and nothing it printed is used.
async function readObjectsUpTo(repo: ObjectStore, names: readonly string[], what: string, cap?: number): Promise<StoredObject[] | null> {
  if (names.length === 0) {
    return [];
  }
  const read = await runGit(repo.top, [...storeArgs(repo), 'cat-file', '--batch'], {
    input: Buffer.from(names.map((name) => `${name}\n`).join('')),
    ...(cap === undefined ? {} : { maxBuffer: cap }),
  });
  if (read.overLimit) {
    return null;
  }
  if (read.code !== 0) {
    throw new Error(`git cat-file failed, so usabl could not read ${what}. ${firstLineOf(read.stderr)}`.trim());
  }
  const objects: StoredObject[] = [];
  let at = 0;
  for (let index = 0; index < names.length; index += 1) {
    const newline = read.stdout.indexOf(0x0a, at);
    if (newline < 0) break;
    const header = read.stdout.subarray(at, newline).toString('latin1').split(' ');
    const [id = '', type = '', size = ''] = header;
    if (header.length !== 3 || !FULL_OBJECT_ID.test(id) || !/^(0|[1-9][0-9]*)$/u.test(size)) {
      objects.push(null);
      at = newline + 1;
      continue;
    }
    const length = Number(size);
    objects.push({ id, type, bytes: Buffer.from(read.stdout.subarray(newline + 1, newline + 1 + length)) });
    at = newline + 1 + length + 1;
  }
  if (objects.length !== names.length) {
    throw new Error(`git cat-file printed less than usabl asked for, so usabl could not read ${what}.`);
  }
  if (objects.includes(null)) {
    await notePartialClone(repo);
  }
  return objects;
}

/**
 * One git cat-file --batch process for the reads of one listing, which asks for each level of
 * folders only after it has read the level above. Each level is then one exchange with a running
 * process, where a new process for each level made a tree 1,500 folders deep take 1,500 processes.
 * The answers are read as readObjects reads them, and checked against their ids by the caller the
 * same way. The process starts at the first read; close ends it.
 */
class ObjectSession {
  private child: ReturnType<typeof spawn> | null = null;
  private chunks: Buffer[] = [];
  private size = 0;
  private stderr = '';
  private object: { id: string; type: string; length: number } | null = null;
  private pending: {
    count: number;
    objects: StoredObject[];
    resolve: (objects: StoredObject[]) => void;
    reject: (err: Error) => void;
  } | null = null;
  private failure: Error | null = null;

  constructor(
    private readonly repo: ObjectStore,
    private readonly what: string,
  ) {}

  async read(names: readonly string[]): Promise<StoredObject[]> {
    if (names.length === 0) return [];
    const objects = await new Promise<StoredObject[]>((resolve, reject) => {
      if (this.failure !== null) {
        reject(this.failure);
        return;
      }
      const stdin = this.start()?.stdin ?? null;
      if (stdin === null || this.failure !== null) {
        reject(this.failure ?? this.failed());
        return;
      }
      this.pending = { count: names.length, objects: [], resolve, reject };
      stdin.write(names.map((name) => `${name}\n`).join(''));
    });
    if (objects.includes(null)) {
      await notePartialClone(this.repo);
    }
    return objects;
  }

  /** Ends the process: git exits once it reads the end of its input. */
  close(): void {
    this.child?.stdin?.end();
  }

  private start(): ReturnType<typeof spawn> | null {
    if (this.child !== null) return this.child;
    let tool: TrustedProcess;
    try {
      tool = gitProcess(this.repo.top);
    } catch (err) {
      this.stderr = err instanceof Error ? err.message : String(err);
      this.failure = this.failed();
      return null;
    }
    const child = spawn(tool.file, [...storeArgs(this.repo), 'cat-file', '--batch'], {
      cwd: this.repo.top,
      env: { ...tool.env, ...GIT_ENVIRONMENT },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    // A process that ends early closes the pipe; the close below says what happened.
    child.stdin?.on('error', () => {});
    child.stdout?.on('data', (chunk: Buffer) => {
      this.chunks.push(chunk);
      this.size += chunk.length;
      this.take();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString('utf8');
    });
    const end = (): void => {
      this.failure ??= this.failed();
      const pending = this.pending;
      this.pending = null;
      pending?.reject(this.failure);
    };
    child.on('error', (err) => {
      this.stderr ||= err.message;
      end();
    });
    child.on('close', end);
    return child;
  }

  private failed(): Error {
    return new Error(`git cat-file failed, so usabl could not read ${this.what}. ${firstLineOf(this.stderr)}`.trim());
  }

  // The bytes read and not used yet, as one buffer.
  private joined(): Buffer {
    const data = this.chunks.length === 1 ? (this.chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(this.chunks);
    this.chunks = [data];
    return data;
  }

  private keep(data: Buffer, from: number): void {
    const rest = data.subarray(from);
    this.chunks = rest.length > 0 ? [rest] : [];
    this.size = rest.length;
  }

  // Reads every whole answer the process has printed, as readObjectsUpTo reads them.
  private take(): void {
    while (this.pending !== null) {
      if (this.object === null) {
        const data = this.joined();
        const newline = data.indexOf(0x0a);
        if (newline < 0) return;
        const header = data.subarray(0, newline).toString('latin1').split(' ');
        this.keep(data, newline + 1);
        const [id = '', type = '', size = ''] = header;
        if (header.length !== 3 || !FULL_OBJECT_ID.test(id) || !/^(0|[1-9][0-9]*)$/u.test(size)) {
          this.answer(null);
          continue;
        }
        this.object = { id, type, length: Number(size) };
      }
      const object = this.object;
      // The object's bytes, and the newline git prints after them.
      if (this.size < object.length + 1) return;
      const data = this.joined();
      const bytes = Buffer.from(data.subarray(0, object.length));
      this.keep(data, object.length + 1);
      this.object = null;
      this.answer({ id: object.id, type: object.type, bytes });
    }
  }

  private answer(object: StoredObject): void {
    const pending = this.pending;
    if (pending === null) return;
    pending.objects.push(object);
    if (pending.objects.length === pending.count) {
      this.pending = null;
      pending.resolve(pending.objects);
    }
  }
}

/**
 * Thrown when an object in .git/objects does not hold the bytes its id names. git returns such an
 * object as stored, so usabl checks every object it reads by id and stops on this one.
 */
export class ObjectMismatchError extends Error {
  override name = 'ObjectMismatchError';
  // `kinds` is set when the object is of another type than the one named: an id names one object,
  // its type included, so that object is damaged too.
  constructor(id: string, holds = 'what the commits it compares hold', kinds?: { found: string; named: string }) {
    const what =
      kinds === undefined
        ? `The object ${id} in .git/objects does not hold the bytes its id names`
        : `The object ${id} in .git/objects is a ${kinds.found}, where a ${kinds.named} was named by that id`;
    super(`${what}, so usabl cannot tell ${holds} and checked nothing. Run git fsck to find the damaged objects, then run usabl again.`);
  }
}

/**
 * Thrown when git cannot find an object that a checked tree or commit names. The id was read from
 * checked bytes, so the object should be there. In a full clone it was deleted or moved out of
 * .git/objects. In a partial clone it may be on the remote by design: usabl never fetches it, and
 * git fsck finds nothing wrong there, so the message says how to fetch it instead.
 */
export class MissingObjectError extends Error {
  override name = 'MissingObjectError';
}

/**
 * Reads whether the repository is a partial clone, once, after git found an object missing, and
 * what the advice may say about its remote. A read that fails leaves the full clone advice. When
 * the remote's url and filter cannot be read, the advice names no remote.
 */
async function notePartialClone(repo: ObjectStore): Promise<void> {
  if (repo.promisor !== undefined) return;
  const listed = await runGit(repo.top, [...storeArgs(repo), 'config', '-z', '--get-regexp', PARTIAL_CLONE_KEYS]);
  const remote = listed.code === 0 ? promisorRemote(listed.stdout.toString('utf8')) : null;
  if (remote === null) {
    repo.promisor = null;
    return;
  }
  const details = await runGit(repo.top, [...storeArgs(repo), 'config', '-z', '--get-regexp', REMOTE_DETAIL_KEYS]);
  repo.promisor = promisorDetails(remote, details.code === 0 ? details.stdout.toString('utf8') : '');
}

function missingObjectError(repo: ObjectStore, type: string, what: string, holds = 'what the commits it compares hold'): MissingObjectError {
  const missing = `git cannot find the object ${what} in .git/objects, so usabl cannot tell ${holds} and checked nothing.`;
  const promisor = repo.promisor;
  if (promisor === undefined || promisor === null) {
    return new MissingObjectError(`${missing} Run git fsck to find the missing or damaged objects, then run usabl again.`);
  }
  // A name the advice may not print stays out of every command, and <remote> stands in for it.
  const remote = promisor.remote ?? '<remote>';
  const on = promisor.remote === null ? 'its remote' : `the remote ${remote}`;
  const where = `This is a partial clone, which leaves some objects on ${on} until git needs them, and usabl never fetches.`;
  const fetchAll = `git fetch --refetch --no-filter ${remote}`;
  const fetchOne = `git fetch ${remote} ${what}`;
  let fetch: string;
  if (!FULL_OBJECT_ID.test(what)) {
    fetch = `Fetch every object the clone left out with ${fetchAll}, then run usabl again.`;
  } else if (promisor.treeless && type === 'tree') {
    // A treeless clone fetches the one tree asked for and none below it, so each folder level
    // would take its own fetch and run.
    fetch =
      `Fetch every object the clone left out with ${fetchAll}, then run usabl again. This clone leaves out folders, ` +
      `so ${fetchOne} fetches this one folder only, and may need repeating for each folder level below it.`;
  } else {
    fetch = `Fetch this object with ${fetchOne}, or every object the clone left out with ${fetchAll}, then run usabl again.`;
  }
  const named = promisor.remote === null ? ' In these commands, <remote> is the name of the remote this clone was made from.' : '';
  return new MissingObjectError(`${missing} ${where} ${fetch}${named}`);
}

// An object of the type asked for whose bytes hash to its id. Anything else stops the read: a
// missing object, an object of another type, or bytes that do not hash to the id.
function verified(
  repo: ObjectStore,
  object: StoredObject,
  type: string,
  what: string,
  holds?: string,
): { id: string; bytes: Buffer } {
  if (object === null) {
    throw missingObjectError(repo, type, what, holds);
  }
  if (object.type !== type) {
    throw new ObjectMismatchError(object.id, holds, { found: object.type, named: type });
  }
  if (objectId(repo, type, object.bytes) !== object.id) {
    throw new ObjectMismatchError(object.id, holds);
  }
  return object;
}

// The mode git prints for a tree entry: the kind of entry, and the executable bit of a file. Any
// other mode reads as a submodule, as git reads it.
function canonicalMode(octal: string): string {
  const mode = Number.parseInt(octal, 8);
  switch (mode & 0o170000) {
    case 0o100000:
      return (mode & 0o100) !== 0 ? '100755' : '100644';
    case 0o120000:
      return LINK_MODE;
    case 0o040000:
      return TREE_MODE;
    default:
      return SUBMODULE_MODE;
  }
}

// HEAD that git cannot read: a damaged object when HEAD resolves to an id, never a new repository.
async function headUnreadable(repo: ObjectStore): Promise<Error> {
  if ((await runGit(repo.top, ['rev-parse', '--verify', '-q', 'HEAD'])).code === 0) {
    return new Error(
      'HEAD names a commit that git cannot read, so .git/objects holds a damaged or overwritten object and usabl ' +
        'checked nothing. Run git fsck to find the damaged objects, then run usabl again.',
    );
  }
  return new NoHeadError('HEAD does not name a commit yet.');
}

// The tree a checked commit's bytes name on their first line.
function treeOfCommit(commit: { id: string; bytes: Buffer }): string {
  const treeLine = /^tree ([0-9a-f]{40}|[0-9a-f]{64})\n/u.exec(commit.bytes.subarray(0, 80).toString('latin1'));
  if (treeLine === null || treeLine[1] === undefined) {
    throw new Error(`usabl could not find the tree of the commit ${commit.id}, so it could not read the working tree.`);
  }
  return treeLine[1];
}

/** One entry of a tree object: its name inside the tree, its mode as git prints it, and its id. */
interface TreeItem {
  name: Buffer;
  mode: string;
  id: string;
}

// The entries of a tree object's bytes, in the order the tree holds them.
function treeItems(repo: ObjectStore, id: string, tree: Buffer): TreeItem[] {
  const idLength = repo.format === 'sha256' ? 32 : 20;
  const items: TreeItem[] = [];
  let at = 0;
  while (at < tree.length) {
    const space = tree.indexOf(0x20, at);
    const nul = space < 0 ? -1 : tree.indexOf(0, space + 1);
    if (space < 0 || nul < 0 || nul + 1 + idLength > tree.length) {
      throw new Error(`usabl could not read the tree ${id}, so it could not read the working tree.`);
    }
    items.push({
      mode: canonicalMode(tree.subarray(at, space).toString('latin1')),
      name: tree.subarray(space + 1, nul),
      id: tree.subarray(nul + 1, nul + 1 + idLength).toString('hex'),
    });
    at = nul + 1 + idLength;
  }
  return items;
}

// Tree objects by id, read with one git process, or with the session's process when one is given,
// and each checked against its id. A tree two folders share is read once. A tree in `checked` was
// read and checked before: an id names one tree, so it is not read again.
async function readTrees(
  repo: ObjectStore,
  ids: readonly string[],
  checked?: Map<string, Buffer>,
  holds?: string,
  reading?: string,
  session?: ObjectSession,
): Promise<Map<string, Buffer>> {
  const byId = new Map<string, Buffer>();
  const unique = [...new Set(ids)].filter((id) => {
    const known = checked?.get(id);
    if (known !== undefined) byId.set(id, known);
    return known === undefined;
  });
  const objects = session === undefined ? await readObjects(repo, unique, reading) : await session.read(unique);
  unique.forEach((id, index) => {
    const object = verified(repo, objects[index] ?? null, 'tree', id, holds);
    if (object.id !== id) throw new ObjectMismatchError(id, holds);
    byId.set(id, object.bytes);
    checked?.set(id, object.bytes);
  });
  return byId;
}

/**
 * Every entry of a commit's tree, read in Node so that each object is checked against its id: the
 * commit, and every tree below it. An object in .git/objects whose bytes do not hash to its id
 * stops the read. Overwriting the HEAD tree with one that lists an edited blob made the edit read
 * unchanged, because git ls-tree prints what a tree object holds without checking its id.
 */
async function readBaseTree(repo: ObjectStore, base: string): Promise<Array<{ raw: Buffer; mode: string; id: string }>> {
  const [commit] = await readObjects(repo, [base]);
  if (commit === null || commit === undefined) {
    if (base === 'HEAD') {
      throw await headUnreadable(repo);
    }
    throw new Error(`git could not read the commit ${operatorText(base)}, so usabl could not read the working tree.`);
  }
  const entries: Array<{ raw: Buffer; mode: string; id: string }> = [];
  let level: Array<{ id: string; prefix: Buffer }> = [{ id: treeOfCommit(verified(repo, commit, 'commit', operatorText(base))), prefix: Buffer.alloc(0) }];
  // One git process per level of folders.
  while (level.length > 0) {
    const byId = await readTrees(
      repo,
      level.map((tree) => tree.id),
    );
    const next: typeof level = [];
    for (const { id, prefix } of level) {
      for (const item of treeItems(repo, id, byId.get(id) ?? Buffer.alloc(0))) {
        const raw = Buffer.concat([prefix, item.name]);
        if (item.mode === TREE_MODE) {
          next.push({ id: item.id, prefix: Buffer.concat([raw, Buffer.from('/')]) });
        } else {
          entries.push({ raw, mode: item.mode, id: item.id });
        }
      }
    }
    level = next;
  }
  return entries;
}

/** Thrown when the trusted ref names no commit git can read. */
export class MissingCommitError extends Error {
  override name = 'MissingCommitError';
}

// Tags a trusted ref may pass through on its way to a commit, as git peels them. A longer chain is
// read as a ref that names no commit.
const MAX_TAG_DEPTH = 10;

/**
 * The commit a ref names, read in Node and checked against its id. A tag is peeled one checked
 * object at a time. git peels with a read that checks the id and answers "missing" when it does
 * not match, so the ref itself is read as stored and every object on the way is checked here,
 * which names the damaged object instead.
 */
async function checkedCommit(
  repo: ObjectStore,
  ref: string,
  options: { headAsRef?: boolean; holds?: string; reading?: string } = {},
): Promise<{ id: string; bytes: Buffer }> {
  let name = ref;
  for (let depth = 0; depth <= MAX_TAG_DEPTH; depth += 1) {
    const [object] = await readObjects(repo, [name], options.reading);
    if (object === null || object === undefined) {
      if (ref === 'HEAD' && options.headAsRef !== true) throw await headUnreadable(repo);
      throw new MissingCommitError(`git cannot read the commit ${operatorText(ref)}.`);
    }
    if (object.type === 'commit') {
      return verified(repo, object, 'commit', operatorText(ref), options.holds);
    }
    if (object.type !== 'tag') {
      throw new MissingCommitError(`${operatorText(ref)} names a ${operatorText(object.type)}, not a commit.`);
    }
    const tag = verified(repo, object, 'tag', operatorText(ref), options.holds);
    const target = /^object ([0-9a-f]{40}|[0-9a-f]{64})\n/u.exec(tag.bytes.subarray(0, 80).toString('latin1'))?.[1];
    if (target === undefined) {
      throw new MissingCommitError(`usabl could not read the tag ${tag.id} that ${operatorText(ref)} names.`);
    }
    name = target;
  }
  throw new MissingCommitError(`${operatorText(ref)} names a chain of tags longer than usabl reads.`);
}

/**
 * The names that differ between two trees, read in Node with every tree object checked against
 * its id. Two folders with the same tree id hold the same files, so only folders whose ids differ
 * are read: one git process per level of folders. A file counts as changed when its mode or its id
 * differs, or when one side lacks it; every file in a folder that only one side has is listed. A
 * name that a tree holds twice is listed, with everything under it.
 *
 * `removed` holds each gitlink of the first tree that the second does not hold as a gitlink at the
 * same path: a submodule removed, moved, or replaced by a file or a folder. `bumped` holds each
 * gitlink both trees hold at the same path with another commit: a submodule moved to another
 * commit, or removed with another repository added at that path. `added` holds each gitlink of
 * the second tree that the first does not hold as a gitlink at the same path: a submodule added, or
 * moved to that path.
 *
 * The two trees may come from two stores, such as the repositories of a submodule before and after
 * another repository took its path. Trees of one store are read with one git process per level.
 */
async function treeDifference(
  stores: { before: ObjectStore; after: ObjectStore },
  before: string,
  after: string,
  reading?: string,
): Promise<{ names: Buffer[]; removed: RemovedGitlink[]; bumped: BumpedGitlink[]; added: RemovedGitlink[] }> {
  const names: Buffer[] = [];
  const removed: RemovedGitlink[] = [];
  const bumped: BumpedGitlink[] = [];
  const added: RemovedGitlink[] = [];
  let level: Array<{ before: string | null; after: string | null; prefix: Buffer }> = [{ before, after, prefix: Buffer.alloc(0) }];
  while (level.length > 0) {
    const pairs = level.filter((pair) => pair.before !== pair.after);
    const beforeIds = pairs.flatMap((pair) => (pair.before === null ? [] : [pair.before]));
    const afterIds = pairs.flatMap((pair) => (pair.after === null ? [] : [pair.after]));
    let beforeTrees: Map<string, Buffer>;
    let afterTrees: Map<string, Buffer>;
    if (stores.before === stores.after) {
      beforeTrees = await readTrees(stores.before, [...beforeIds, ...afterIds], undefined, undefined, reading);
      afterTrees = beforeTrees;
    } else {
      beforeTrees = await readTrees(stores.before, beforeIds, undefined, undefined, reading);
      afterTrees = await readTrees(stores.after, afterIds, undefined, undefined, reading);
    }
    const next: typeof level = [];
    for (const pair of pairs) {
      const sides = new Map<string, { name: Buffer; before: TreeItem[]; after: TreeItem[] }>();
      const add = (items: TreeItem[], side: 'before' | 'after'): void => {
        for (const item of items) {
          const key = item.name.toString('latin1');
          let entry = sides.get(key);
          if (entry === undefined) {
            entry = { name: item.name, before: [], after: [] };
            sides.set(key, entry);
          }
          entry[side].push(item);
        }
      };
      add(pair.before === null ? [] : treeItems(stores.before, pair.before, beforeTrees.get(pair.before) ?? Buffer.alloc(0)), 'before');
      add(pair.after === null ? [] : treeItems(stores.after, pair.after, afterTrees.get(pair.after) ?? Buffer.alloc(0)), 'after');
      for (const entry of sides.values()) {
        const full = Buffer.concat([pair.prefix, entry.name]);
        const folder = Buffer.concat([full, Buffer.from('/')]);
        if (entry.before.length > 1 || entry.after.length > 1) {
          names.push(full);
          // Which gitlink the name means is not clear, so each one on either side counts.
          for (const item of entry.before) if (item.mode === SUBMODULE_MODE) removed.push({ raw: full, id: item.id });
          for (const item of entry.after) if (item.mode === SUBMODULE_MODE) added.push({ raw: full, id: item.id });
          for (const item of entry.before) if (item.mode === TREE_MODE) next.push({ before: item.id, after: null, prefix: folder });
          for (const item of entry.after) if (item.mode === TREE_MODE) next.push({ before: null, after: item.id, prefix: folder });
          continue;
        }
        const [old] = entry.before;
        const now = entry.after[0];
        const oldTree = old?.mode === TREE_MODE ? old.id : null;
        const nowTree = now?.mode === TREE_MODE ? now.id : null;
        if (oldTree !== nowTree) {
          next.push({ before: oldTree, after: nowTree, prefix: folder });
        }
        const oldFile = old !== undefined && old.mode !== TREE_MODE ? old : null;
        const nowFile = now !== undefined && now.mode !== TREE_MODE ? now : null;
        if ((oldFile !== null || nowFile !== null) && (oldFile?.mode !== nowFile?.mode || oldFile?.id !== nowFile?.id)) {
          names.push(full);
        }
        if (oldFile?.mode === SUBMODULE_MODE && nowFile?.mode !== SUBMODULE_MODE) {
          removed.push({ raw: full, id: oldFile.id });
        }
        if (oldFile?.mode === SUBMODULE_MODE && nowFile?.mode === SUBMODULE_MODE && oldFile.id !== nowFile.id) {
          bumped.push({ raw: full, before: oldFile.id, after: nowFile.id });
        }
        if (oldFile?.mode !== SUBMODULE_MODE && nowFile?.mode === SUBMODULE_MODE) {
          added.push({ raw: full, id: nowFile.id });
        }
      }
    }
    level = next;
  }
  return { names, removed, bumped, added };
}

/**
 * The files that differ between the merge base of the ref and HEAD, and HEAD: what git diff
 * --name-only <ref>...HEAD lists, with a rename listed by both names. The trusted commit, HEAD,
 * the merge base and every tree the compare reads are checked against their ids in Node, so an
 * object overwritten in .git/objects stops the read. git diff read the trees as stored, so a tree
 * only the trusted side holds, rewritten to list a committed edit, hid that edit.
 *
 * git still finds the merge base, from the commit parents as stored. A commit rewritten between
 * the two can move the merge base, which is what moving the trusted branch with git update-ref
 * does too.
 */
async function committedChanges(repo: Repository, ref: string): Promise<Buffer[]> {
  const tip = await checkedCommit(repo, ref);
  const head = await checkedCommit(repo, 'HEAD');
  // git reads parents from .git/objects/info/commit-graph when it is there, without checking the
  // file, so a patched file made HEAD the merge base and every committed edit read unchanged.
  const found = await runGit(repo.top, ['-c', 'core.commitGraph=false', 'merge-base', tip.id, head.id]);
  const base = found.stdout.toString('latin1').trim();
  if (found.code === 1) {
    throw new Error(
      `git finds no commit that HEAD shares with ${operatorText(ref)}, so usabl cannot tell which committed files ` +
        'changed and checked nothing. In a shallow clone, fetch more history, such as fetch-depth: 0 in ' +
        'actions/checkout or git fetch --unshallow, then run usabl again.',
    );
  }
  if (found.code !== 0 || !FULL_OBJECT_ID.test(base)) {
    throw new Error(`git merge-base failed, so usabl could not list the committed changes. ${firstLineOf(found.stderr)}`.trim());
  }
  if (base === head.id) {
    return [];
  }
  const start = base === tip.id ? tip : await checkedCommit(repo, base);
  const { names, removed, bumped, added } = await treeDifference({ before: repo, after: repo }, treeOfCommit(start), treeOfCommit(head));
  if (removed.length > 0 || bumped.length > 0 || added.length > 0) {
    const modules = await modulesHomes(repo);
    const named: SubmoduleNames = new Map();
    for (const gitlink of removed) {
      names.push(...(await recordedSubmoduleFiles(repo, modules, repo.top, named, start.id, gitlink, 0)));
    }
    const before: GitlinkHost = { store: repo, homes: modules, work: repo.top, commit: start.id };
    const after: GitlinkHost = { store: repo, homes: modules, work: repo.top, commit: head.id };
    for (const gitlink of bumped) {
      names.push(...(await bumpedSubmoduleFiles(before, after, named, gitlink, 0)));
    }
    for (const gitlink of added) {
      names.push(...(await recordedSubmoduleFiles(repo, modules, repo.top, named, head.id, gitlink, 0)));
    }
  }
  return names;
}

/**
 * A gitlink a change removes or adds: its path in the repository whose tree records it, and the
 * commit it records.
 */
interface RemovedGitlink {
  raw: Buffer;
  id: string;
}

/** A gitlink a change moves to another commit at the same path: its path, and both commits. */
interface BumpedGitlink {
  raw: Buffer;
  before: string;
  after: string;
}

/**
 * The repository whose tree records a gitlink, at one side of a change: its store, the folders
 * that may hold its submodule repositories (see modulesHomes), and the commit.
 */
interface GitlinkHost {
  store: ObjectStore;
  homes: readonly string[];
  // The working folder of that repository, where its submodule folders sit, or null when usabl
  // cannot name it. See ownGitFolder.
  work: string | null;
  commit: string;
}

const SLASH = Buffer.from('/');
const GITMODULES = Buffer.from('.gitmodules');
const SUBMODULE_PATH_KEYS = '^submodule\\..*\\.path$';

/**
 * The folders that may hold a repository's submodule repositories, as `modules/<name>`, in the
 * order they are tried: its own git folder, then its common git folder. They differ in a linked
 * worktree, where git keeps a submodule that worktree set up under its own git folder. Empty when
 * git can name neither.
 */
async function modulesHomes(repo: Repository): Promise<string[]> {
  const homes: string[] = [];
  for (const option of ['--git-dir', '--git-common-dir']) {
    const shown = await runGit(repo.top, ['rev-parse', option]);
    if (shown.code !== 0) continue;
    const folder = shown.stdout.toString('utf8').replace(/\n$/u, '');
    const home = isAbsolute(folder) ? normalize(folder) : join(repo.top, folder);
    if (!homes.includes(home)) homes.push(home);
  }
  return homes;
}

/**
 * The names .gitmodules gives each submodule path, by the store and commit of the repository that
 * records them. One listing reads each commit's .gitmodules once, however many gitlinks it removes.
 */
type SubmoduleNames = Map<string, Map<string, string[]>>;

/**
 * The names .gitmodules gives the submodule at a path, at a commit of the repository that records
 * it: see gitmodulesNames.
 */
async function submoduleNames(host: ObjectStore, named: SubmoduleNames, commit: string, raw: Buffer): Promise<string[]> {
  const key = `${host.gitDir ?? host.top}\0${commit}`;
  let byPath = named.get(key);
  if (byPath === undefined) {
    byPath = await gitmodulesNames(host, commit);
    named.set(key, byPath);
  }
  return byPath.get(raw.toString('latin1')) ?? [];
}

/**
 * Every name .gitmodules gives a submodule path, at a commit, by that path's bytes. The file is
 * read from checked objects. git reads its text from standard input, so no include and no other
 * config file is read. A commit with no .gitmodules gives none.
 */
async function gitmodulesNames(host: ObjectStore, commit: string): Promise<Map<string, string[]>> {
  const byPath = new Map<string, string[]>();
  const [object] = await readObjects(host, [commit], SUBMODULE_READING);
  const root = treeOfCommit(verified(host, object ?? null, 'commit', operatorText(commit)));
  const trees = await readTrees(host, [root], undefined, undefined, SUBMODULE_READING);
  const file = treeItems(host, root, trees.get(root) ?? Buffer.alloc(0)).find(
    (item) => item.name.equals(GITMODULES) && REGULAR_MODES.has(item.mode),
  );
  if (file === undefined) return byPath;
  const [blob] = await readObjects(host, [file.id], SUBMODULE_READING);
  const text = verified(host, blob ?? null, 'blob', file.id).bytes;
  const listed = await runGit(host.top, ['config', '--file', '-', '-z', '--get-regexp', SUBMODULE_PATH_KEYS], { input: text });
  if (listed.code !== 0) return byPath;
  for (const record of splitNul(listed.stdout)) {
    const newline = record.indexOf(0x0a);
    if (newline < 0) continue;
    const path = record.subarray(newline + 1).toString('latin1');
    const key = record.subarray(0, newline).toString('utf8');
    byPath.set(path, [...(byPath.get(path) ?? []), key.slice('submodule.'.length, key.length - '.path'.length)]);
  }
  return byPath;
}

// A name git could have made a folder under modules/ for: no empty part, no . or .. part, and not
// absolute. Any other name is skipped.
function isModuleName(name: string): boolean {
  return name.length > 0 && !isAbsolute(name) && !name.includes('\\') && name.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

const SUBMODULE_READING = 'the commits a submodule recorded';

// The largest .git file read. git writes one line, gitdir: and a path.
const GITFILE_LIMIT = 4096n;

// A path inside a folder, or the folder itself.
function isWithin(path: string, folder: string): boolean {
  const inside = relative(folder, path);
  return inside === '' || (!inside.startsWith('..') && !isAbsolute(inside));
}

/**
 * The git folder a submodule's own folder names, under the working folder of the repository that
 * records it: <path>/.git when it is a folder, as git keeps it when git submodule add is run on a
 * repository already cloned at that path, or the folder a .git file there names. null when there
 * is none, when the path is not one git could have made, when any folder on the way or the git
 * folder is a link, or when the git folder is outside every folder in `within`.
 */
function ownGitFolder(work: string, raw: Buffer, within: readonly string[]): string | null {
  const path = raw.toString('utf8');
  if (!Buffer.from(path, 'utf8').equals(raw) || !isModuleName(path)) return null;
  let folder = work;
  for (const part of path.split('/')) {
    folder = join(folder, part);
    if (kindOf(Buffer.from(folder)).kind !== 'folder') return null;
  }
  const dotGit = join(folder, '.git');
  const found = kindOf(Buffer.from(dotGit));
  let gitDir: string;
  if (found.kind === 'folder') {
    gitDir = dotGit;
  } else if (found.kind === 'file' && found.stats !== undefined && found.stats.size <= GITFILE_LIMIT) {
    let text: string;
    try {
      text = readRegularFileSync(dotGit).toString('utf8');
    } catch {
      return null;
    }
    const named = /^gitdir: ([^\n]+)\n?$/u.exec(text)?.[1];
    if (named === undefined) return null;
    gitDir = trimTrailingSlashes(normalize(isAbsolute(named) ? named : join(folder, named)));
  } else {
    return null;
  }
  // The real path is the path itself only when no folder on the way is a link.
  if (kindOf(Buffer.from(gitDir)).kind !== 'folder' || realOrNull(gitDir) !== gitDir) return null;
  return within.some((root) => isWithin(gitDir, root)) ? gitDir : null;
}

/**
 * The repository of a submodule that holds the commit its gitlink recorded: the folder git set it
 * up in, modules/<name> under one of the outer repository's git folders, by each name .gitmodules
 * gave it at the outer commit and by its path, and then the git folder its own folder names (see
 * ownGitFolder). null when none holds that commit: the clone lacks it, or the submodule was never
 * set up here. The commit is checked again by its id when it is read.
 */
async function submoduleStore(
  host: ObjectStore,
  homes: readonly string[],
  work: string | null,
  named: SubmoduleNames,
  hostCommit: string,
  gitlink: RemovedGitlink,
): Promise<(ObjectStore & { gitDir: string }) | null> {
  const names =
    homes.length === 0
      ? []
      : [...new Set([...(await submoduleNames(host, named, hostCommit, gitlink.raw)), gitlink.raw.toString('utf8')])].filter(isModuleName);
  const gitDirs = homes.flatMap((home) => names.map((name) => join(home, 'modules', name)));
  const own = work === null ? null : ownGitFolder(work, gitlink.raw, [host.top, work, ...homes]);
  if (own !== null && !gitDirs.includes(own)) gitDirs.push(own);
  for (const gitDir of gitDirs) {
    if (kindOf(Buffer.from(gitDir)).kind !== 'folder') continue;
    const store: ObjectStore & { gitDir: string } = { top: host.top, format: 'sha1', gitDir };
    const shown = await runGit(host.top, [...storeArgs(store), 'rev-parse', '--show-object-format']);
    if (shown.code !== 0) continue;
    store.format = shown.stdout.toString('utf8').trim() === 'sha256' ? 'sha256' : 'sha1';
    if (await holdsCommit(store, gitlink.id)) return store;
  }
  return null;
}

/**
 * Every file of the commit a removed or added gitlink records, under its path, read from checked
 * objects: each one leaves that path with a removed gitlink, or arrives there with an added one, so
 * each is a change. A gitlink inside it is listed by the same rule. When usabl cannot read that
 * commit, the list holds the path with a slash after it instead, a name git never gives a file, and
 * the planner reads it as a gap: which files changed is not known.
 */
async function recordedSubmoduleFiles(
  host: ObjectStore,
  homes: readonly string[],
  work: string | null,
  named: SubmoduleNames,
  hostCommit: string,
  gitlink: RemovedGitlink,
  depth: number,
): Promise<Buffer[]> {
  const store = depth < MAX_DEPTH ? await submoduleStore(host, homes, work, named, hostCommit, gitlink) : null;
  return store === null ? [Buffer.concat([gitlink.raw, SLASH])] : commitFiles(store, workOf(work, gitlink.raw), named, gitlink, depth);
}

// The working folder of a submodule, inside the working folder of the repository that records it,
// or null when that is not known or the path cannot be named as text.
function workOf(work: string | null, raw: Buffer): string | null {
  if (work === null) return null;
  const path = raw.toString('utf8');
  return Buffer.from(path, 'utf8').equals(raw) ? join(work, path) : null;
}

/**
 * Every file of the commit a gitlink recorded, under its path, read from checked objects in the
 * store that holds it. A gitlink inside it is listed by the rule of recordedSubmoduleFiles.
 */
async function commitFiles(
  store: ObjectStore & { gitDir: string },
  work: string | null,
  named: SubmoduleNames,
  gitlink: RemovedGitlink,
  depth: number,
): Promise<Buffer[]> {
  const folder = Buffer.concat([gitlink.raw, SLASH]);
  const names: Buffer[] = [];
  for (const entry of await readBaseTree(store, gitlink.id)) {
    names.push(Buffer.concat([folder, entry.raw]));
    if (entry.mode !== SUBMODULE_MODE) continue;
    const inner = await recordedSubmoduleFiles(store, [store.gitDir], work, named, gitlink.id, { raw: entry.raw, id: entry.id }, depth + 1);
    names.push(...inner.map((name) => Buffer.concat([folder, name])));
  }
  return names;
}

// The root trees of commits a submodule store holds, read with one git process, each commit
// checked against its id.
async function submoduleTrees(store: ObjectStore, ids: readonly string[]): Promise<string[]> {
  const objects = await readObjects(store, ids, SUBMODULE_READING);
  return ids.map((id, index) => {
    const commit = verified(store, objects[index] ?? null, 'commit', id);
    if (commit.id !== id) throw new ObjectMismatchError(id);
    return treeOfCommit(commit);
  });
}

// Whether a store holds a commit by this id. The commit is checked against its id when it is read.
async function holdsCommit(store: ObjectStore, id: string): Promise<boolean> {
  return (await runGit(store.top, [...storeArgs(store), 'cat-file', '-e', `${id}^{commit}`])).code === 0;
}

/**
 * The files that differ between the two commits a gitlink moved between, under its path: added,
 * edited, deleted, or renamed (by both names), as git diff --name-only lists them. Each commit is
 * read from the store that holds it, found by the names .gitmodules gives the path at that side's
 * outer commit, so a submodule removed and another repository added at its path compares the two
 * repositories. A gitlink inside that moves too is listed by the same rule, and one removed or added
 * inside by the rule of recordedSubmoduleFiles.
 *
 * When usabl cannot read one of the two commits, which files differ is not known. The list then
 * holds the path with a slash after it, which the planner makes a gap, and every file of the commit
 * it can read, so the screens those map to are planned too.
 */
async function bumpedSubmoduleFiles(
  before: GitlinkHost,
  after: GitlinkHost,
  named: SubmoduleNames,
  gitlink: BumpedGitlink,
  depth: number,
): Promise<Buffer[]> {
  const folder = Buffer.concat([gitlink.raw, SLASH]);
  if (depth >= MAX_DEPTH) return [folder];
  const oldGitlink = { raw: gitlink.raw, id: gitlink.before };
  const newGitlink = { raw: gitlink.raw, id: gitlink.after };
  const oldStore = await submoduleStore(before.store, before.homes, before.work, named, before.commit, oldGitlink);
  // Most often one repository holds both commits, so it is asked first, and it is then read with
  // one git process per level of folders. Each commit is checked by its id when it is read, so the
  // store it came from cannot change what it holds.
  const newStore =
    oldStore !== null && (await holdsCommit(oldStore, gitlink.after))
      ? oldStore
      : await submoduleStore(after.store, after.homes, after.work, named, after.commit, newGitlink);
  const oldWork = workOf(before.work, gitlink.raw);
  const newWork = workOf(after.work, gitlink.raw);
  if (oldStore === null || newStore === null) {
    const readable =
      oldStore !== null
        ? await commitFiles(oldStore, oldWork, named, oldGitlink, depth)
        : newStore !== null
          ? await commitFiles(newStore, newWork, named, newGitlink, depth)
          : [];
    return [folder, ...readable];
  }
  const [oldTree, newTree] =
    oldStore === newStore
      ? await submoduleTrees(oldStore, [gitlink.before, gitlink.after])
      : [...(await submoduleTrees(oldStore, [gitlink.before])), ...(await submoduleTrees(newStore, [gitlink.after]))];
  const inside = await treeDifference({ before: oldStore, after: newStore }, oldTree ?? '', newTree ?? '', SUBMODULE_READING);
  const names = inside.names.map((name) => Buffer.concat([folder, name]));
  for (const inner of inside.removed) {
    const files = await recordedSubmoduleFiles(oldStore, [oldStore.gitDir], oldWork, named, gitlink.before, inner, depth + 1);
    names.push(...files.map((name) => Buffer.concat([folder, name])));
  }
  const innerBefore: GitlinkHost = { store: oldStore, homes: [oldStore.gitDir], work: oldWork, commit: gitlink.before };
  const innerAfter: GitlinkHost = { store: newStore, homes: [newStore.gitDir], work: newWork, commit: gitlink.after };
  for (const inner of inside.bumped) {
    const files = await bumpedSubmoduleFiles(innerBefore, innerAfter, named, inner, depth + 1);
    names.push(...files.map((name) => Buffer.concat([folder, name])));
  }
  for (const inner of inside.added) {
    const files = await recordedSubmoduleFiles(newStore, [newStore.gitDir], newWork, named, gitlink.after, inner, depth + 1);
    names.push(...files.map((name) => Buffer.concat([folder, name])));
  }
  return names;
}

/** One entry of a tree at a ref: its mode as git prints it, its type, and its object id. */
export interface RefEntry {
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  id: string;
}

function typeOfMode(mode: string): RefEntry['type'] {
  return mode === TREE_MODE ? 'tree' : mode === SUBMODULE_MODE ? 'commit' : 'blob';
}

// The paths asked for, as a tree of names. A name is kept as the latin1 text of its bytes, the key
// a tree entry's raw name gets, so two names match only when their bytes match. With fold, a name
// is kept by its folded key instead, and a tree entry matches when its name folds to that key.
interface WantedNames {
  exact: boolean;
  below: Map<string, WantedNames>;
}

const WHOLE_TREE = 'whole tree';

// What one ls-tree -z line for the entry would take: "MODE TYPE ID\tNAME" and a NUL, or the name
// and a NUL with --name-only.
function listingLineSize(entry: RefEntry, name: Buffer, namesOnly: boolean): number {
  return (namesOnly ? 0 : entry.mode.length + entry.type.length + entry.id.length + 3) + name.length + 1;
}

const REF_READING = 'the files at the ref';

function refHolds(ref: string): string {
  return `what ${operatorText(ref)} holds`;
}

/** The objects read at a ref and checked, kept for the life of one reader. */
interface RefCache {
  // Trees by id: an id names one tree.
  trees: Map<string, Buffer>;
  // The commit a ref names, for a ref that is a full object id only: that id names one object, so
  // the commit it peels to never changes. A name such as HEAD or a branch can move, so it is read
  // each time.
  commits: Map<string, { id: string; bytes: Buffer }>;
}

async function refCommit(repo: ObjectStore, ref: string, cache: RefCache): Promise<{ id: string; bytes: Buffer }> {
  const known = cache.commits.get(ref);
  if (known !== undefined) return known;
  const commit = await checkedCommit(repo, ref, { headAsRef: true, holds: refHolds(ref), reading: REF_READING });
  // In a sha256 repository, 40 characters are a short id, which a new object could make ambiguous.
  if (FULL_OBJECT_ID.test(ref) && ref.length === (repo.format === 'sha256' ? 64 : 40)) cache.commits.set(ref, commit);
  return commit;
}

/**
 * The entries a ref stores at the paths, as git ls-tree --full-tree lists them, read in Node from
 * the commit and from every tree on the way, each checked against its id. git ls-tree checks the
 * root tree but no tree below it, and <ref>:<path> checks no tree at all, so an agent that
 * overwrote a tree only the trusted side holds, naming another blob, changed what a policy read
 * found there. With `recursive`, a path that names a folder gives every file, link and submodule
 * below it, and an empty path stands for the whole tree; without it, each path gives the entry it
 * names, a folder included. A path that names nothing gives no entry. `limit` caps the listing as
 * git's output was capped, with or without --name-only. A tree read once is kept in `cache` for
 * the next read, and so is the commit of a ref that is a full object id.
 *
 * Each entry is keyed by nameFromBytes of its path, so two names that are not valid UTF-8 never
 * share a key, and a path asked for is read as nameToBytes of its text. With `fold`, each part of
 * a path also matches every name in its folder that folds to the same key (foldName), and each
 * match is listed under its own path: the names a checkout that ignores case opens for the path.
 */
async function refEntries(
  repo: ObjectStore,
  ref: string,
  paths: readonly string[],
  recursive: boolean,
  cache: RefCache,
  limit: { size: number; tooLong: () => Error; namesOnly: boolean },
  fold = false,
): Promise<Map<string, RefEntry>> {
  const holds = refHolds(ref);
  const commit = await refCommit(repo, ref, cache);
  const root: WantedNames = { exact: false, below: new Map() };
  const keyOfPart = (part: string): string => (fold ? foldName(part) : nameToBytes(part).toString('latin1'));
  // An ASCII name folds to its lower case, as foldName gives it, read here without decoding it, so
  // a large folder listed with fold costs little more than one listed without.
  const keyOfItem = (name: Buffer): string =>
    !fold ? name.toString('latin1') : isAscii(name) ? name.toString('latin1').toLowerCase() : foldName(nameFromBytes(name));
  let whole = false;
  for (const path of paths) {
    const parts = path.split('/').filter((part) => part.length > 0);
    if (parts.length === 0) {
      whole ||= recursive;
      continue;
    }
    let node = root;
    for (const part of parts) {
      const key = keyOfPart(part);
      let next = node.below.get(key);
      if (next === undefined) {
        next = { exact: false, below: new Map() };
        node.below.set(key, next);
      }
      node = next;
    }
    node.exact = true;
  }
  const found = new Map<string, RefEntry>();
  let size = 0;
  const add = (name: Buffer, entry: RefEntry): void => {
    size += listingLineSize(entry, name, limit.namesOnly);
    if (size > limit.size) throw limit.tooLong();
    found.set(nameFromBytes(name), entry);
  };
  type Step = { id: string; prefix: Buffer; wanted: WantedNames | typeof WHOLE_TREE };
  let level: Step[] = [{ id: treeOfCommit(commit), prefix: Buffer.alloc(0), wanted: whole ? WHOLE_TREE : root }];
  // One git process for the whole listing, asked once per level of folders, and never asked for a
  // tree read before.
  const session = new ObjectSession(repo, REF_READING);
  try {
    while (level.length > 0) {
      const trees = await readTrees(
        repo,
        level.map((step) => step.id),
        cache.trees,
        holds,
        REF_READING,
        session,
      );
      const next: Step[] = [];
      for (const step of level) {
        for (const item of treeItems(repo, step.id, trees.get(step.id) ?? Buffer.alloc(0))) {
          const name = Buffer.concat([step.prefix, item.name]);
          const entry: RefEntry = { mode: item.mode, type: typeOfMode(item.mode), id: item.id };
          const folder = (): Buffer => Buffer.concat([name, Buffer.from('/')]);
          if (step.wanted === WHOLE_TREE) {
            if (entry.type === 'tree') next.push({ id: item.id, prefix: folder(), wanted: WHOLE_TREE });
            else add(name, entry);
            continue;
          }
          const wanted = step.wanted.below.get(keyOfItem(item.name));
          if (wanted === undefined) continue;
          if (wanted.exact && recursive && entry.type === 'tree') {
            next.push({ id: item.id, prefix: folder(), wanted: WHOLE_TREE });
            continue;
          }
          if (wanted.exact) add(name, entry);
          if (entry.type === 'tree' && wanted.below.size > 0) next.push({ id: item.id, prefix: folder(), wanted });
        }
      }
      level = next;
    }
  } finally {
    session.close();
  }
  return found;
}

/**
 * The entries of one tree at a ref, in the order the tree holds them: the tree `id` names, which
 * came from a checked listing, or the root tree of the commit the ref names when `id` is null. The
 * tree is checked against its id, and one read before is not read again.
 */
async function refFolder(
  repo: ObjectStore,
  ref: string,
  id: string | null,
  cache: RefCache,
): Promise<{ id: string; entries: Array<{ name: Buffer; mode: string }> }> {
  const holds = refHolds(ref);
  const tree = id ?? treeOfCommit(await refCommit(repo, ref, cache));
  const trees = await readTrees(repo, [tree], cache.trees, holds, REF_READING);
  return { id: tree, entries: treeItems(repo, tree, trees.get(tree) ?? Buffer.alloc(0)).map(({ name, mode }) => ({ name, mode })) };
}

// The parents a checked commit's bytes name, in order: the parent lines right after the tree
// line, as git reads them. A parent line anywhere else is not a parent to git either.
function parentsOfCommit(repo: ObjectStore, commit: { id: string; bytes: Buffer }): string[] {
  treeOfCommit(commit);
  const end = commit.bytes.indexOf('\n\n');
  const lines = commit.bytes.subarray(0, end < 0 ? commit.bytes.length : end).toString('latin1').split('\n');
  const idLength = repo.format === 'sha256' ? 64 : 40;
  const parents: string[] = [];
  for (const line of lines.slice(1)) {
    const parent = /^parent ([0-9a-f]+)$/u.exec(line)?.[1];
    if (parent === undefined) break;
    if (parent.length !== idLength) {
      throw new Error(`usabl could not read the parents of the commit ${commit.id}, so it could not read ${REF_READING}.`);
    }
    parents.push(parent);
  }
  return parents;
}

/**
 * Commits by full id, each read with one git process and checked against its id, with the parents
 * its bytes store. git reads parents as stored and does not check the id of what it reads, so an
 * overwritten commit could name any parent. A missing commit, an object of another type, or bytes
 * that do not hash to the id stops the read.
 */
async function checkedParents(repo: ObjectStore, ids: readonly string[], holds: string): Promise<Map<string, string[]>> {
  const unique = [...new Set(ids)];
  const objects = await readObjects(repo, unique, REF_READING);
  const byId = new Map<string, string[]>();
  unique.forEach((id, index) => {
    const commit = verified(repo, objects[index] ?? null, 'commit', id, holds);
    if (commit.id !== id) throw new ObjectMismatchError(id, holds);
    byId.set(id, parentsOfCommit(repo, commit));
  });
  return byId;
}

// The most a cat-file --batch header line and the newline after an object take: an id of 64
// characters, a type, and a size.
const BATCH_HEADER_ROOM = 128;

/**
 * The bytes of each blob, by id, checked against the id. A blob larger than `limit` bytes maps to
 * null. git cat-file returns a blob as stored, from a loose object, a pack, or an alternate object
 * store, without checking it, so each one is hashed here.
 */
async function checkedBlobs(repo: ObjectStore, ids: readonly string[], limit: number, holds: string): Promise<Map<string, Buffer | null>> {
  const unique = [...new Set(ids)];
  const byId = new Map<string, Buffer | null>();
  if (unique.length === 0) {
    return byId;
  }
  // Most reads are a few small files, so they are first read in one process, its output capped at
  // what that many blobs at the limit take. Past the cap, the sizes are read first, so a blob past
  // the limit is never read.
  const direct = await readObjectsUpTo(repo, unique, REF_READING, unique.length * (limit + BATCH_HEADER_ROOM));
  if (direct !== null) {
    unique.forEach((id, index) => {
      const object = direct[index] ?? null;
      if (object !== null && object.type === 'blob' && object.bytes.length > limit) {
        byId.set(id, null);
        return;
      }
      const checked = verified(repo, object, 'blob', id, holds);
      if (checked.id !== id) throw new ObjectMismatchError(id, holds);
      byId.set(id, checked.bytes);
    });
    return byId;
  }
  const sized = await runGit(repo.top, ['cat-file', '--batch-check'], { input: Buffer.from(unique.map((id) => `${id}\n`).join('')) });
  if (sized.code !== 0) {
    throw new Error(`git cat-file failed, so usabl could not read ${REF_READING}. ${firstLineOf(sized.stderr)}`.trim());
  }
  const lines = sized.stdout.toString('latin1').split('\n');
  if (lines.some((line) => line.endsWith(' missing'))) {
    await notePartialClone(repo);
  }
  const small = unique.filter((id, index) => {
    const [shownId, type, size] = (lines[index] ?? '').split(' ');
    if (shownId === id && type === 'missing' && size === undefined) {
      throw missingObjectError(repo, 'blob', id, holds);
    }
    if (shownId !== id || type === undefined || !/^[a-z]+$/u.test(type) || size === undefined || !/^(0|[1-9][0-9]*)$/u.test(size)) {
      throw new Error(`git could not read the blob ${id}, so usabl could not read ${REF_READING}.`);
    }
    if (type !== 'blob') {
      throw new ObjectMismatchError(id, holds, { found: type, named: 'blob' });
    }
    if (Number(size) > limit) {
      byId.set(id, null);
      return false;
    }
    return true;
  });
  const objects = await readObjects(repo, small, REF_READING);
  small.forEach((id, index) => {
    const object = verified(repo, objects[index] ?? null, 'blob', id, holds);
    if (object.id !== id) throw new ObjectMismatchError(id, holds);
    byId.set(id, object.bytes);
  });
  return byId;
}

/** The size git stores for an object, by id, or null when git has no object with that id. */
async function objectSize(repo: ObjectStore, id: string): Promise<number | null> {
  const sized = await runGit(repo.top, ['cat-file', '--batch-check'], { input: Buffer.from(`${id}\n`) });
  if (sized.code !== 0) {
    throw new Error(`git cat-file failed, so usabl could not read ${REF_READING}. ${firstLineOf(sized.stderr)}`.trim());
  }
  const [shownId, , size] = sized.stdout.toString('latin1').trim().split(' ');
  return shownId === id && size !== undefined && /^(0|[1-9][0-9]*)$/u.test(size) ? Number(size) : null;
}

// Files hashed by one git process at most. Larger sets are split over a few processes at once.
const HASH_CHUNK = 2000;
const HASH_PROCESSES = 4;

async function hashWith(repo: Repository, raws: readonly Buffer[], args: readonly string[], env?: Record<string, string>): Promise<Array<string | null>> {
  if (raws.length === 0) {
    return [];
  }
  const parts = raws.length <= HASH_CHUNK ? 1 : HASH_PROCESSES;
  const size = Math.ceil(raws.length / parts);
  const chunks = Array.from({ length: parts }, (_, index) => raws.slice(index * size, (index + 1) * size));
  const results = await Promise.all(
    chunks.map(async (chunk) => {
      if (chunk.length === 0) return [];
      const input = Buffer.from(chunk.map((raw) => `${cQuote(raw)}\n`).join(''), 'latin1');
      const result = await runGit(repo.top, args, { input, ...(env === undefined ? {} : { env }) });
      // A failure, such as a file removed in between, gives null for every file in the chunk.
      if (result.code !== 0) return chunk.map(() => null);
      const lines = result.stdout.toString('latin1').split('\n');
      return chunk.map((_, index) => {
        const line = lines[index];
        return line !== undefined && FULL_OBJECT_ID.test(line) ? line : null;
      });
    }),
  );
  return results.flat();
}

// The blob ids of the bytes on disk, with no filter, no attribute, and no line ending rule.
function rawIds(repo: Repository, raws: readonly Buffer[]): Promise<Array<string | null>> {
  return hashWith(repo, raws, ['hash-object', '--no-filters', '--stdin-paths']);
}

// The blob ids of the bytes on disk with each CR LF read as LF, and nothing else changed. git does
// the work, in a scratch repository: its own attributes file turns off every filter, ident, and
// encoding for every path and asks for line ending conversion only, and the repository's own
// .git/config and .git/info/attributes are never read.
async function lineEndingIds(repo: Repository, raws: readonly Buffer[]): Promise<Array<string | null>> {
  if (raws.length === 0) {
    return [];
  }
  const scratch = await mkdtemp(join(tmpdir(), 'usabl-line-endings-'));
  try {
    const gitDir = join(scratch, 'repository');
    const made = await runGit(scratch, ['init', '-q', '--bare', '--template=', gitDir]);
    if (made.code !== 0) {
      return raws.map(() => null);
    }
    // The scratch repository uses no template. Create the folder for its line ending rule.
    await mkdir(join(gitDir, 'info'), { recursive: true });
    await writeFile(join(gitDir, 'info', 'attributes'), '* text -filter -ident -working-tree-encoding\n');
    return await hashWith(
      repo,
      raws,
      ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', 'hash-object', '--stdin-paths'],
      { GIT_DIR: gitDir, GIT_WORK_TREE: repo.top },
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Blobs read for the last compare: an LFS pointer or a file with an $Id$ marker. Larger blobs are
// never one of those, and the file then counts as changed.
const BLOB_READ_LIMIT = 8 * 1024 * 1024;

async function readBlobs(repo: Repository, ids: readonly string[]): Promise<Map<string, Buffer>> {
  const blobs = new Map<string, Buffer>();
  const unique = [...new Set(ids)];
  if (unique.length === 0) {
    return blobs;
  }
  const checked = await runGit(repo.top, ['cat-file', '--batch-check'], { input: Buffer.from(unique.map((id) => `${id}\n`).join('')) });
  if (checked.code !== 0) {
    return blobs;
  }
  const sizes = checked.stdout.toString('latin1').split('\n');
  const small = unique.filter((_, index) => {
    const [, type, size] = (sizes[index] ?? '').split(' ');
    return type === 'blob' && Number(size) <= BLOB_READ_LIMIT;
  });
  if (small.length === 0) {
    return blobs;
  }
  const read = await runGit(repo.top, ['cat-file', '--batch'], { input: Buffer.from(small.map((id) => `${id}\n`).join('')) });
  if (read.code !== 0) {
    return blobs;
  }
  let at = 0;
  for (const id of small) {
    const newline = read.stdout.indexOf(0x0a, at);
    if (newline < 0) break;
    const [shownId, type, size] = read.stdout.subarray(at, newline).toString('latin1').split(' ');
    const length = Number(size);
    if (shownId !== id || type !== 'blob' || !Number.isInteger(length)) break;
    const bytes = Buffer.from(read.stdout.subarray(newline + 1, newline + 1 + length));
    // git does not check a blob's id against its bytes when it reads it. A blob whose bytes are not
    // the ones its id names, such as an object file overwritten with an LFS pointer to edited
    // bytes, is never compared, and the file counts as changed.
    if (blobId(repo, bytes) === id) {
      blobs.set(id, bytes);
    }
    at = newline + 1 + length + 1;
  }
  return blobs;
}

const CRLF = Buffer.from([0x0d, 0x0a]);

function crlfToLf(bytes: Buffer): Buffer {
  let at = bytes.indexOf(CRLF);
  if (at < 0) {
    return bytes;
  }
  const out = Buffer.allocUnsafe(bytes.length);
  let length = 0;
  let from = 0;
  while (at >= 0) {
    length += bytes.copy(out, length, from, at);
    from = at + 1;
    at = bytes.indexOf(CRLF, from);
  }
  length += bytes.copy(out, length, from);
  return out.subarray(0, length);
}

// An LFS pointer, exactly: the version line, the sha256 of the content, its size, and nothing else.
const LFS_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize (0|[1-9][0-9]*)\n$/u;

// The walk found a regular file here, but a pipe put in its place since then is refused without
// waiting (see regular-file.ts), so the file reads as not the committed content.
async function sha256OfFile(path: Buffer): Promise<{ hex: string; size: number }> {
  const handle = await openRegularFile(path);
  try {
    const hash = createHash('sha256');
    const piece = Buffer.alloc(64 * 1024);
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(piece, 0, piece.length, null);
      if (bytesRead === 0) break;
      size += bytesRead;
      hash.update(piece.subarray(0, bytesRead));
    }
    return { hex: hash.digest('hex'), size };
  } finally {
    await handle.close();
  }
}

// What checkout writes for the $Id$ markers in a blob: each one holds the blob id. It is a function
// of the blob alone, so a file matches it only when it holds exactly those bytes. Text inside a
// marker can never change unseen.
function identExpanded(blob: Buffer, id: string): Buffer {
  const text = blob.toString('latin1');
  if (!text.includes('$Id')) {
    return blob;
  }
  return Buffer.from(text.replace(/\$Id(?::[^$\n]*)?\$/gu, `$Id: ${id} $`), 'latin1');
}

/**
 * Whether bytes on disk that are not the blob's bytes are still the committed content: the content
 * an LFS pointer names, or the blob with its $Id$ markers as checkout writes them, line endings
 * aside. Each form follows from the blob alone, so each accepts one content only.
 */
async function sameContent(path: Buffer, id: string, blob: Buffer | undefined): Promise<boolean> {
  if (blob === undefined) {
    return false;
  }
  const pointer = LFS_POINTER.exec(blob.toString('latin1'));
  if (pointer !== null) {
    const { hex, size } = await sha256OfFile(path);
    return hex === pointer[1] && String(size) === pointer[2];
  }
  if (!blob.includes('$Id')) {
    return false;
  }
  const disk = readRegularFileSync(path);
  if (disk.length > BLOB_READ_LIMIT * 2) {
    return false;
  }
  return crlfToLf(disk).equals(crlfToLf(identExpanded(blob, id)));
}

/**
 * The hashes one reader keeps between its own reads, in memory only, for one process. A file's
 * entry is used only while usabl's own lstat gives the same device, inode, size, modification time,
 * and change time, to the nanosecond. A process that is not root cannot set the change time, so an
 * edit that keeps the size and restores the modification time still reads as an edit. A file
 * changed within two seconds of the read is never kept, because a second edit within one clock tick
 * of the file system would not move its times.
 */
interface CachedHash {
  signature: string;
  raw: string;
  lineEndings: string | null;
  // The HEAD blob these bytes were found to be the content of (an LFS pointer, or $Id$ markers),
  // so a large LFS file is not read again on every read.
  sameAs?: string;
}

export type HashCache = Map<string, CachedHash>;

/** How one walk uses the cache: the changed list reads and writes it, the tree only writes it. */
type CacheView = Pick<HashCache, 'get' | 'set'>;

const RACY_WINDOW_NS = 2_000_000_000n;

function signatureOf(stats: BigIntStats): string {
  return `${String(stats.dev)}:${String(stats.ino)}:${String(stats.size)}:${String(stats.mtimeNs)}:${String(stats.ctimeNs)}`;
}

/** One record of the tree: its mode, its blob id, and its name from the repository root. */
interface TreeRecord {
  mode: string;
  id: string;
  raw: Buffer;
}

interface Walk {
  records: TreeRecord[];
  changes: Array<{ code: string; raw: Buffer }>;
  // Each link on disk, by its name from the top repository and its path on disk, and whether HEAD
  // holds that name.
  links: Array<{ raw: Buffer; disk: Buffer; tracked: boolean }>;
  // Each gitlink of the base tree that is gone from disk, is no longer a folder, or is a folder
  // whose repository lacks the recorded commit, so its files are gone too: its name in the
  // repository that records it and from the top repository, that repository, and the commit the
  // walk read it against.
  removed: Array<{ gitlink: RemovedGitlink; named: Buffer; host: Repository; base: string }>;
}

const REGULAR_MODES: ReadonlySet<string> = new Set(['100644', '100755']);
// Submodules inside submodules are walked too, to this depth.
const MAX_DEPTH = 8;

// A blob id that never matches any earlier read, for a path usabl could not read. A tree that holds
// one never equals a stored receipt's tree, so that stop checks again.
function unreadableId(repo: Repository): string {
  return blobId(repo, Buffer.from(`usabl: a path usabl could not read ${String(process.hrtime.bigint())} ${String(Math.random())}`));
}

/**
 * The missing skip-worktree files that git says are outside the sparse set, by name in hex. Used
 * only when core.sparseCheckout is true. git reads the patterns itself (`git sparse-checkout
 * check-rules`, git 2.41 or later). When git cannot answer, no file is outside: a missing pattern
 * file, one with no pattern line, a folder in its place, a failure, or an older git. A pattern
 * file with no pattern made check-rules call every file outside, so a deletion read as no change.
 */
async function outsideSparseSet(repo: Repository, raws: readonly Buffer[]): Promise<Set<string>> {
  const outside = new Set<string>();
  if (raws.length === 0) {
    return outside;
  }
  let patterns: string;
  try {
    const kind = kindOf(Buffer.from(repo.sparsePatterns));
    if (kind.kind !== 'file') return outside;
    patterns = readRegularFileSync(repo.sparsePatterns).toString('latin1');
  } catch {
    return outside;
  }
  if (!holdsPatternLine(patterns)) {
    return outside;
  }
  const input = Buffer.concat(raws.flatMap((raw) => [raw, Buffer.from([0])]));
  // core.ignorecase changes how check-rules matches a pattern: with it true, !/docs/ also matched
  // Docs/, so a deleted file inside the honest patterns read as left out. Forcing false is not
  // enough on a file system that does not tell case apart, where git honestly checks out with it
  // true and a pattern that differs from a path only in case selects that path. So a file is
  // outside only when both readings say so, and the agent's setting is never read.
  const inside = new Set<string>();
  for (const ignorecase of ['false', 'true']) {
    const result = await runGit(repo.top, ['-c', `core.ignorecase=${ignorecase}`, 'sparse-checkout', 'check-rules', '-z'], { input });
    if (result.code !== 0) {
      return outside;
    }
    for (const raw of splitNul(result.stdout)) inside.add(raw.toString('hex'));
  }
  for (const raw of raws) {
    if (!inside.has(raw.toString('hex'))) {
      outside.add(raw.toString('hex'));
    }
  }
  return outside;
}

// Entries read with one synchronous lstat each, between two turns of the event loop, so a deadline
// timer still fires on time in a large repository.
const LSTAT_CHUNK = 2000;

/**
 * Walks one repository: the top one against HEAD, or a submodule against the commit its outer
 * repository records (null when that commit is not there, so every file is new). Names in the
 * result are from this repository's root; `prefix` is the path of this repository in the top one.
 */
async function walk(
  repo: Repository,
  base: string | null,
  prefix: Buffer,
  cache: CacheView,
  options: WorktreeOptions,
  depth: number,
): Promise<Walk> {
  const started = BigInt(Date.now()) * 1_000_000n;
  const { entries, untracked } = await listPaths(repo, base, options);
  const records: TreeRecord[] = [];
  const changes: Walk['changes'] = [];
  const links: Walk['links'] = [];
  const named = (raw: Buffer): Buffer => (prefix.length === 0 ? raw : Buffer.concat([prefix, raw]));
  const onDisk = (raw: Buffer): Buffer => Buffer.concat([repo.topBytes, raw]);

  // What each folder on a path is, read once with lstat and kept: a folder, a link (so every path
  // below it is reached through the link), missing (so every file below it is missing, as sparse
  // checkout leaves whole folders out), or a path usabl cannot read.
  const folders = new Map<string, 'folder' | 'link' | 'missing' | 'unknown'>();
  const folderAt = (raw: Buffer): 'folder' | 'link' | 'missing' | 'unknown' => {
    const key = raw.toString('latin1');
    const known = folders.get(key);
    if (known !== undefined) return known;
    const slash = raw.lastIndexOf(0x2f);
    let state = slash > 0 ? folderAt(raw.subarray(0, slash)) : 'folder';
    if (state === 'folder') {
      const kind = kindOf(onDisk(raw)).kind;
      state = kind === 'folder' ? 'folder' : kind === 'link' ? 'link' : kind === 'other' ? 'unknown' : 'missing';
    }
    folders.set(key, state);
    return state;
  };
  const kindAt = (raw: Buffer): { kind: Kind; stats?: BigIntStats } => {
    const slash = raw.lastIndexOf(0x2f);
    const folder = slash > 0 ? folderAt(raw.subarray(0, slash)) : 'folder';
    if (folder === 'link') return { kind: 'behindLink' };
    if (folder === 'missing') return { kind: 'missing' };
    return kindOf(onDisk(raw));
  };

  const files: Array<{ raw: Buffer; stats: BigIntStats; entry: Entry | null }> = [];
  const missingSkipped: Entry[] = [];
  const nested: Array<{ raw: Buffer; entry: Entry | null }> = [];
  const all: Array<{ raw: Buffer; entry: Entry | null }> = [
    ...entries.map((entry) => ({ raw: entry.raw, entry })),
    ...untracked.map((raw) => ({ raw, entry: null })),
  ];
  for (let start = 0; start < all.length; start += LSTAT_CHUNK) {
    if (start > 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    for (const { raw: listed, entry } of all.slice(start, start + LSTAT_CHUNK)) {
      // git lists a nested repository as its folder with a trailing slash.
      const raw = listed[listed.length - 1] === 0x2f ? listed.subarray(0, listed.length - 1) : listed;
      const tracked = entry?.headId !== undefined;
      const found = kindAt(raw);
      if (found.kind === 'behindLink') {
        // Never hashed through the link. A committed file there is gone from the tree, as git sees
        // it, and the link itself is a path of its own.
        if (tracked) changes.push({ code: 'D', raw });
      } else if (found.kind === 'missing') {
        if (!tracked) continue;
        if (entry !== null && entry.skipWorktree && repo.sparse) {
          missingSkipped.push(entry);
        } else {
          changes.push({ code: 'D', raw });
        }
      } else if (found.kind === 'file' && found.stats !== undefined) {
        files.push({ raw, stats: found.stats, entry });
      } else if (found.kind === 'link') {
        let id: string;
        try {
          id = blobId(repo, readLinkBytes(onDisk(raw)));
        } catch {
          id = unreadableId(repo);
        }
        records.push({ mode: LINK_MODE, id, raw: named(raw) });
        links.push({ raw: named(raw), disk: onDisk(raw), tracked });
        if (!(entry?.headMode === LINK_MODE && entry.headId === id)) {
          changes.push({ code: tracked ? 'M' : entry?.inIndex === true ? 'A' : '??', raw });
        }
      } else if (
        found.kind === 'folder' &&
        (entry?.headMode === SUBMODULE_MODE || entry?.indexMode === SUBMODULE_MODE || (entry === null && listed[listed.length - 1] === 0x2f))
      ) {
        nested.push({ raw, entry });
      } else if (found.kind === 'folder') {
        // A folder where a tracked file was. The files in it are listed as new files on their own.
        if (tracked) changes.push({ code: 'M', raw });
      } else {
        // A pipe, a socket, or a path usabl cannot read: nothing a check reads, never the same twice.
        records.push({ mode: '100644', id: unreadableId(repo), raw: named(raw) });
        changes.push({ code: tracked ? 'M' : '??', raw });
      }
    }
  }

  // Hashes this reader already has for a file whose lstat did not change, and the rest from git.
  const raws: Array<string | null> = new Array<string | null>(files.length).fill(null);
  const lineEndings: Array<string | null> = new Array<string | null>(files.length).fill(null);
  const signatures = files.map((file) => signatureOf(file.stats));
  const keys = files.map((file) => onDisk(file.raw).toString('latin1'));
  const toHash: number[] = [];
  files.forEach((_, index) => {
    const hit = cache.get(keys[index] ?? '');
    if (hit !== undefined && hit.signature === signatures[index]) {
      raws[index] = hit.raw;
      lineEndings[index] = hit.lineEndings;
    } else {
      toHash.push(index);
    }
  });
  const hashed = await rawIds(repo, toHash.map((index) => files[index]?.raw ?? Buffer.alloc(0)));
  toHash.forEach((index, at) => {
    raws[index] = hashed[at] ?? null;
  });
  const needLineEndings = toHash.filter((index) => {
    const headId = files[index]?.entry?.headId;
    return raws[index] !== null && headId !== undefined && raws[index] !== headId;
  });
  const lf = await lineEndingIds(repo, needLineEndings.map((index) => files[index]?.raw ?? Buffer.alloc(0)));
  needLineEndings.forEach((index, at) => {
    lineEndings[index] = lf[at] ?? null;
  });
  for (const index of toHash) {
    const file = files[index];
    const raw = raws[index];
    if (file === undefined || raw === null || raw === undefined) continue;
    const newest = file.stats.mtimeNs > file.stats.ctimeNs ? file.stats.mtimeNs : file.stats.ctimeNs;
    if (newest < started - RACY_WINDOW_NS) {
      cache.set(keys[index] ?? '', { signature: signatures[index] ?? '', raw, lineEndings: lineEndings[index] ?? null });
    }
  }

  const differing: Array<{ raw: Buffer; headId: string; key: string; signature: string }> = [];
  files.forEach((file, index) => {
    const entry = file.entry;
    const raw = raws[index] ?? unreadableId(repo);
    const executable = repo.fileMode ? (Number(file.stats.mode) & 0o100) !== 0 : entry?.headMode === '100755';
    records.push({ mode: executable ? '100755' : '100644', id: raw, raw: named(file.raw) });
    if (entry === null || entry.headId === undefined) {
      changes.push({ code: entry?.inIndex === true ? 'A' : '??', raw: file.raw });
    } else if (entry.headMode === undefined || !REGULAR_MODES.has(entry.headMode)) {
      changes.push({ code: 'M', raw: file.raw });
    } else if (raws[index] !== entry.headId && lineEndings[index] !== entry.headId) {
      differing.push({ raw: file.raw, headId: entry.headId, key: keys[index] ?? '', signature: signatures[index] ?? '' });
    }
  });
  const unknown = differing.filter((file) => {
    const hit = cache.get(file.key);
    return !(hit !== undefined && hit.signature === file.signature && hit.sameAs === file.headId);
  });
  if (unknown.length > 0) {
    const blobs = await readBlobs(repo, unknown.map((file) => file.headId));
    for (const file of unknown) {
      const same = await sameContent(onDisk(file.raw), file.headId, blobs.get(file.headId)).catch(() => false);
      if (!same) {
        changes.push({ code: 'M', raw: file.raw });
        continue;
      }
      // Kept only on an entry the cache already holds, which is outside the two-second window.
      const hit = cache.get(file.key);
      if (hit !== undefined && hit.signature === file.signature) {
        hit.sameAs = file.headId;
      }
    }
  }

  const outside = await outsideSparseSet(repo, missingSkipped.map((entry) => entry.raw));
  for (const entry of missingSkipped) {
    if (!outside.has(entry.raw.toString('hex'))) {
      changes.push({ code: 'D', raw: entry.raw });
    }
  }

  // A gitlink the list names here is not a folder on disk any more. A submodule folder is walked
  // below and never named here.
  const removed: Walk['removed'] = [];
  if (base !== null) {
    const listed = new Set(changes.map((change) => change.raw.toString('latin1')));
    for (const entry of entries) {
      if (entry.headMode !== SUBMODULE_MODE || entry.headId === undefined || !listed.has(entry.raw.toString('latin1'))) continue;
      removed.push({ gitlink: { raw: entry.raw, id: entry.headId }, named: named(entry.raw), host: repo, base });
    }
  }

  for (const { raw, entry } of nested) {
    const inner = await nestedWalk(repo, base, raw, entry, named(raw), cache, options, depth);
    records.push(...inner.records);
    links.push(...inner.links);
    removed.push(...inner.removed);
    changes.push(...inner.changes.map((change) => ({ code: change.code, raw: Buffer.concat([raw, Buffer.from('/'), change.raw]) })));
  }
  return { records, changes, links, removed };
}

// The link text as the bytes the file system stores.
function readLinkBytes(path: Buffer): Buffer {
  return readlinkSync(path, { encoding: 'buffer' });
}

/**
 * A submodule, or a repository inside the working tree that is not one: its own files by the same
 * rule, under its path. A submodule folder that holds no repository is a submodule that was never
 * set up, and the tree keeps the commit the outer repository records. One that holds files but no
 * repository cannot be compared, so the read stops with an error. `outerBase` is the commit the
 * outer repository is walked against.
 */
async function nestedWalk(
  outer: Repository,
  outerBase: string | null,
  raw: Buffer,
  entry: Entry | null,
  prefix: Buffer,
  cache: CacheView,
  options: WorktreeOptions,
  depth: number,
): Promise<Walk> {
  const folder = Buffer.concat([outer.topBytes, raw]).toString('utf8');
  const recorded = entry?.headMode === SUBMODULE_MODE ? entry.headId ?? null : null;
  const shown = await runGit(folder, ['rev-parse', '--show-toplevel']);
  let isRepository = false;
  try {
    isRepository = shown.code === 0 && realpathSync.native(shown.stdout.toString('utf8').replace(/\n$/u, '')) === realpathSync.native(folder);
  } catch {
    isRepository = false;
  }
  if (!isRepository) {
    if (folderIsEmpty(folder)) {
      return recorded === null
        ? { records: [], changes: [], links: [], removed: [] }
        : { records: [{ mode: SUBMODULE_MODE, id: recorded, raw: prefix }], changes: [], links: [], removed: [] };
    }
    throw new Error(
      `${operatorText(raw.toString('utf8'))} holds files but no git repository, so usabl cannot tell which of them ` +
        'changed and checked nothing. Set the submodule up again with git submodule update --init, then run usabl again.',
    );
  }
  if (depth >= MAX_DEPTH) {
    throw new Error('Submodules are nested deeper than usabl reads, so usabl checked nothing.');
  }
  const inner = await openRepository(folder);
  let base: string | null = null;
  if (recorded !== null && (await runGit(inner.top, ['cat-file', '-e', `${recorded}^{commit}`])).code === 0) {
    base = recorded;
  }
  const walked = await walk(inner, base, Buffer.concat([prefix, Buffer.from('/')]), cache, options, depth + 1);
  if (recorded !== null && base === null && outerBase !== null) {
    // The folder holds a repository that lacks the recorded commit, such as a fresh git init or
    // another repository put in its place. The walk read every file there as new and listed none
    // of the recorded commit's files as gone, so they are listed as removed, read from the
    // submodule's own repository under the outer git folder, or the path is a gap.
    walked.removed.push({ gitlink: { raw, id: recorded }, named: prefix, host: outer, base: outerBase });
  }
  return walked;
}

function folderIsEmpty(folder: string): boolean {
  try {
    return readdirSync(folder).length === 0;
  } catch {
    return false;
  }
}

// What the sparse pattern file is, as the walk reads it: missing, a regular file by the sha256 of
// its bytes (an empty file included), a link by its text, or another kind. The walk takes an answer
// from the patterns only when the file is regular and holds a pattern line. The bytes of a regular
// file come too, so the first stop of a session can store the patterns themselves.
function patternFileState(path: string): { state: string[]; bytes: Buffer | null } {
  const found = kindOf(Buffer.from(path));
  try {
    if (found.kind === 'file') {
      const bytes = readRegularFileSync(path);
      return { state: ['file', createHash('sha256').update(bytes).digest('hex')], bytes };
    }
    if (found.kind === 'link') return { state: ['link', readLinkBytes(Buffer.from(path)).toString('hex')], bytes: null };
  } catch {
    return { state: ['unreadable'], bytes: null };
  }
  return { state: [found.kind], bytes: null };
}

/** Whether pattern text holds a pattern line, by the rule outsideSparseSet reads it with. */
export function holdsPatternLine(patterns: string): boolean {
  return patterns.split('\n').some((line) => line.trim().length > 0 && !line.startsWith('#'));
}

/**
 * The facts of one repository the walk reads, kept so a later stop can tell what a change to its
 * sparse checkout state leaves out: its path in the top repository, the commit the walk reads it
 * against (HEAD for the top one, null when a submodule lacks the recorded commit), the settings,
 * the pattern file state, and the pattern file's bytes in base64 when it is a regular file.
 */
export interface RepositoryFacts {
  prefix: string;
  base: string | null;
  sparse: boolean;
  cone: string;
  patterns: string[];
  bytes: string | null;
}

/** What a submodule folder held: its repository, nothing, files but no repository, or no folder. */
export type SubmoduleKind = 'repository' | 'empty' | 'files' | 'absent';
export const SUBMODULE_KINDS: ReadonlySet<string> = new Set(['repository', 'empty', 'files', 'absent']);

/** The checkout state of one repository and the submodules below it, gathered for checkoutState. */
interface CheckoutState {
  sparse: Array<[string, boolean, string, string[]]>;
  emptySubmodules: string[];
  repositories: RepositoryFacts[];
  submodules: Array<[string, SubmoduleKind]>;
}

/** The facts checkoutFacts stores, as JSON. src/trust/checkout-drift.ts reads them back. */
export interface CheckoutFacts {
  format: 1;
  repositories: RepositoryFacts[];
  submodules: Array<[string, SubmoduleKind]>;
}

/**
 * The sparse checkout state of a repository, and its submodule folders: an empty one is recorded,
 * and one that holds a repository is read the same way. A submodule is any gitlink entry of the
 * commit the walk reads the repository against, of HEAD, or of the index. The walk reads a
 * submodule against the commit its outer repository records, not its own HEAD, so `base` is that
 * commit, as nestedWalk passes it: HEAD for the top repository, null when the submodule lacks it.
 */
async function gatherCheckoutState(repo: Repository, base: string | null, prefix: string, state: CheckoutState, depth: number): Promise<void> {
  const cone = (await runGit(repo.top, ['config', '--bool', '--get', 'core.sparseCheckoutCone'])).stdout.toString('utf8').trim();
  const { state: patterns, bytes } = patternFileState(repo.sparsePatterns);
  if (repo.sparse || cone.length > 0 || patterns[0] !== 'missing') {
    state.sparse.push([prefix, repo.sparse, cone, patterns]);
  }
  state.repositories.push({ prefix, base, sparse: repo.sparse, cone, patterns, bytes: bytes === null ? null : bytes.toString('base64') });
  // Each gitlink by name, with the commit the walk would read it against: the id the base records.
  const gitlinks = new Map<string, { raw: Buffer; recorded: string | null }>();
  const fromCommit = async (commit: string, recorded: boolean): Promise<void> => {
    try {
      for (const entry of await readBaseTree(repo, commit)) {
        if (entry.mode !== SUBMODULE_MODE) continue;
        const key = entry.raw.toString('latin1');
        if (recorded) gitlinks.set(key, { raw: entry.raw, recorded: entry.id });
        else if (!gitlinks.has(key)) gitlinks.set(key, { raw: entry.raw, recorded: null });
      }
    } catch (err) {
      // A repository with no commits yet has gitlinks in its index only.
      if (!(err instanceof NoHeadError)) throw err;
    }
  };
  if (base !== null) await fromCommit(base, true);
  if (base !== 'HEAD') await fromCommit('HEAD', false);
  for (const record of splitNul(await mustGit(repo.top, [...LISTING_SETTINGS, 'ls-files', '-s', '-z'], 'ls-files'))) {
    const tab = record.indexOf(TAB);
    if (tab < 0 || !record.subarray(0, tab).toString('latin1').startsWith(`${SUBMODULE_MODE} `)) continue;
    const raw = Buffer.from(record.subarray(tab + 1));
    if (!gitlinks.has(raw.toString('latin1'))) gitlinks.set(raw.toString('latin1'), { raw, recorded: null });
  }
  for (const { raw, recorded } of [...gitlinks.values()].sort((a, b) => Buffer.compare(a.raw, b.raw))) {
    const folder = Buffer.concat([repo.topBytes, raw]).toString('utf8');
    const name = `${prefix}${raw.toString('utf8')}`;
    if (kindOf(Buffer.from(folder)).kind !== 'folder') {
      state.submodules.push([name, 'absent']);
      continue;
    }
    const shown = await runGit(folder, ['rev-parse', '--show-toplevel']);
    const holdsRepository = shown.code === 0 && realOrNull(shown.stdout.toString('utf8').replace(/\n$/u, '')) === realOrNull(folder);
    if (!holdsRepository) {
      const empty = folderIsEmpty(folder);
      if (empty) state.emptySubmodules.push(name);
      state.submodules.push([name, empty ? 'empty' : 'files']);
      continue;
    }
    state.submodules.push([name, 'repository']);
    if (depth >= MAX_DEPTH) {
      throw new Error('Submodules are nested deeper than usabl reads, so usabl checked nothing.');
    }
    const inner = await openRepository(folder);
    const innerBase = recorded !== null && (await runGit(inner.top, ['cat-file', '-e', `${recorded}^{commit}`])).code === 0 ? recorded : null;
    await gatherCheckoutState(inner, innerBase, `${name}/`, state, depth + 1);
  }
}

/** The name checkoutState gives the sparse checkout state: git's own pattern file. */
export const SPARSE_STATE_NAME = '.git/info/sparse-checkout';
/** The name checkoutState gives the empty submodule folders. */
export const EMPTY_SUBMODULES_NAME = '.git/modules';
/**
 * The name the session pins give the checkout state facts from the first stop of a session. Like
 * the two names above it holds .git, which git never stores as a path, so no committed file has it.
 */
export const CHECKOUT_START_NAME = '.git/usabl/checkout-start';

async function gatherAll(cwd: string): Promise<CheckoutState> {
  const state: CheckoutState = { sparse: [], emptySubmodules: [], repositories: [], submodules: [] };
  await gatherCheckoutState(await openRepository(cwd), 'HEAD', '', state, 0);
  return state;
}

function stateRecord(state: CheckoutState): Record<string, string> {
  const result: Record<string, string> = {};
  if (state.sparse.length > 0) result[SPARSE_STATE_NAME] = JSON.stringify(state.sparse);
  if (state.emptySubmodules.length > 0) result[EMPTY_SUBMODULES_NAME] = JSON.stringify(state.emptySubmodules);
  return result;
}

/**
 * The paths, by name in hex, that pattern lines keep, read by git as full patterns with
 * `git sparse-checkout check-rules --no-cone --rules-file` and one case reading. When git cannot
 * answer, this throws, and the caller reads that as drift.
 */
async function insideByRulesFile(repo: Repository, lines: readonly string[], raws: readonly Buffer[], ignoreCase: boolean): Promise<Set<string>> {
  const scratch = await mkdtemp(join(tmpdir(), 'usabl-sparse-rules-'));
  try {
    const rules = join(scratch, 'patterns');
    await writeFile(rules, Buffer.from(lines.map((line) => `${line}\n`).join(''), 'latin1'));
    const input = Buffer.concat(raws.flatMap((raw) => [raw, Buffer.from([0])]));
    const result = await runGit(repo.top, ['-c', `core.ignorecase=${String(ignoreCase)}`, 'sparse-checkout', 'check-rules', '-z', '--no-cone', '--rules-file', rules], { input });
    if (result.code !== 0) {
      throw new Error(`git sparse-checkout check-rules failed, so usabl could not compare the patterns. ${firstLineOf(result.stderr)}`.trim());
    }
    return new Set(splitNul(result.stdout).map((raw) => raw.toString('hex')));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// The repository at a prefix the facts name. The folder must hold its own repository, or git would
// read the patterns of the one above it.
async function repositoryAt(cwd: string, prefix: string): Promise<Repository> {
  const top = await openRepository(cwd);
  if (prefix === '') return top;
  const folder = join(top.top, prefix);
  const shown = await runGit(folder, ['rev-parse', '--show-toplevel']);
  if (shown.code !== 0 || realOrNull(shown.stdout.toString('utf8').replace(/\n$/u, '')) !== realOrNull(folder)) {
    throw new Error('A submodule folder no longer holds its repository, so usabl could not compare its patterns.');
  }
  return openRepository(folder);
}

/**
 * The repository the walk reads at a path from the top one, with the git reads the checkout drift
 * judgment in src/trust/checkout-drift.ts makes. It throws when that folder no longer holds its own
 * repository.
 */
async function sparseRepository(cwd: string, prefix: string): Promise<SparseRepository> {
  const repo = await repositoryAt(cwd, prefix);
  return {
    sparse: repo.sparse,
    files: async (base) => (await readBaseTree(repo, base)).map((entry) => entry.raw),
    outside: async (names) => outsideSparseSet(repo, names),
    insideFullPatterns: async (lines, names, ignoreCase) => insideByRulesFile(repo, lines, names, ignoreCase),
  };
}

/** A reader of the working tree with a hash cache of its own, for the life of the git reader. */
export interface WorktreeReader {
  /** The tree id of the bytes on disk, hashed fresh on every call. */
  tree(): Promise<string>;
  /**
   * HEAD's tree when the bytes on disk read unchanged against HEAD, and otherwise tree()'s tree.
   * Both the answer and the tree come from one walk hashed fresh, never from the cache.
   */
  recordedTree(): Promise<string>;
  /** The paths whose content on disk is not what HEAD holds, from the repository root, sorted. */
  changes(): Promise<WorktreeChange[]>;
  /** The files that differ between the merge base of the ref and HEAD, and HEAD, sorted. */
  committed(ref: string): Promise<string[]>;
  /** The sparse checkout state and the empty submodule folders, as GitReader.checkoutState. */
  checkoutState(): Promise<Record<string, string>>;
  /** The same state with the facts to store at the first stop of a session, as GitReader.checkoutFacts. */
  checkoutFacts(): Promise<{ state: Record<string, string>; facts: string | null }>;
  /** The repository the walk reads at a path from the top one, as GitReader.sparseRepository. */
  sparseRepository(prefix: string): Promise<SparseRepository>;
  /**
   * The entries a ref stores at the paths, read from objects checked against their ids, as
   * GitReader.listEntries lists them. `tooLong` is the error for a listing past the size limit,
   * which counts only the names with `namesOnly`, as git ls-tree --name-only printed them. With
   * `fold`, each part of a path also matches the names in its folder that fold to it.
   */
  refEntries(
    ref: string,
    paths: readonly string[],
    recursive: boolean,
    tooLong: () => Error,
    namesOnly?: boolean,
    fold?: boolean,
  ): Promise<Map<string, RefEntry>>;
  /** The bytes of blobs read at a ref, checked against their ids; null for one past the size limit. */
  refBlobs(ref: string, ids: readonly string[]): Promise<Map<string, Buffer | null>>;
  /**
   * The entries of a tree at a ref, checked against its id: the tree a checked listing named, or
   * the root tree of the ref when `id` is null.
   */
  refFolder(ref: string, id: string | null): Promise<{ id: string; entries: Array<{ name: Buffer; mode: string }> }>;
  /** The size git stores for the object with this id, or null when git has none. */
  objectSize(id: string): Promise<number | null>;
  /**
   * The id of the commit a ref names, read and checked against its id, through each tag on the
   * way. Throws when that commit cannot be read or does not hold the bytes its id names.
   */
  refCommitId(ref: string): Promise<string>;
  /** Commits by full id, each checked against its id, with the parents its bytes store, in order. */
  commitParents(ids: readonly string[]): Promise<Map<string, string[]>>;
}

// A tree id that never matches any earlier read, for a tree usabl cannot build from the bytes the
// checks read. No stored receipt answers for it, and a run that reads it twice sees two trees.
function neverRepeatingTree(repo: Repository): string {
  return objectId(repo, 'tree', Buffer.from(`usabl: a tree usabl could not build ${String(process.hrtime.bigint())} ${String(Math.random())}`));
}

/** Thrown when a link points at something outside the files usabl hashes that it cannot bind. */
export class UnboundLinkError extends Error {
  override name = 'UnboundLinkError';
  /** The link's name from the repository root. It comes from the repository, so it is untrusted. */
  readonly link: string;
  constructor(link: string) {
    super(
      `${operatorText(link)} is a link to a folder, or to something else that is not a file, outside the files usabl ` +
        'hashes, so usabl cannot bind what the dev server serves through it and checked nothing. ' +
        'Commit what it points to, or replace the link with the files it points to, then run usabl again.',
    );
    this.link = link;
  }
}

/**
 * What each link on disk points at, against the files the walk hashes. A link binds its link text,
 * and the dev server serves its target's bytes, so the target must be bound too:
 * - a link that points nowhere serves nothing, and its text binds it;
 * - a link to a file the walk hashes, or to a folder that holds one, is bound by that file's own
 *   record;
 * - a link to any other file (outside the repository, in an ignored folder, or in .git) is bound
 *   by its text and the file's bytes, hashed fresh;
 * - a link to anything else (a folder outside the hashed files, or a pipe) cannot be bound.
 */
type LinkTarget = { kind: 'bound' } | { kind: 'file'; target: Buffer } | { kind: 'unbound' };

// realpath's codes for a link that points nowhere: a missing path, a path below a file, or a loop.
const POINTS_NOWHERE: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

function linkTargets(repo: Repository, walked: Walk): LinkTarget[] {
  if (walked.links.length === 0) {
    return [];
  }
  // The names the walk hashes, built only when a link points inside the repository.
  let hashed: { files: Set<string>; folders: Set<string> } | null = null;
  const hashedNames = (): { files: Set<string>; folders: Set<string> } => {
    if (hashed !== null) return hashed;
    const files = new Set<string>();
    const folders = new Set<string>();
    for (const record of walked.records) {
      if (!REGULAR_MODES.has(record.mode)) continue;
      const name = record.raw.toString('latin1');
      files.add(name);
      for (let slash = name.indexOf('/'); slash > 0; slash = name.indexOf('/', slash + 1)) {
        folders.add(name.slice(0, slash));
      }
    }
    hashed = { files, folders };
    return hashed;
  };
  const root = repo.topBytes.subarray(0, repo.topBytes.length - 1);
  return walked.links.map((link): LinkTarget => {
    let target: Buffer;
    try {
      target = realpathSync.native(link.disk, { encoding: 'buffer' });
    } catch (err) {
      const code = typeof err === 'object' && err !== null ? Reflect.get(err, 'code') : null;
      return typeof code === 'string' && POINTS_NOWHERE.has(code) ? { kind: 'bound' } : { kind: 'unbound' };
    }
    if (target.equals(root)) return { kind: 'bound' };
    if (target.subarray(0, repo.topBytes.length).equals(repo.topBytes)) {
      const name = target.subarray(repo.topBytes.length).toString('latin1');
      const { files, folders } = hashedNames();
      if (files.has(name) || folders.has(name)) return { kind: 'bound' };
    }
    const found = kindOf(target);
    return found.kind === 'file' ? { kind: 'file', target } : { kind: 'unbound' };
  });
}

/**
 * What git ls-files -s -z prints for an index that holds exactly these records: one line per name,
 * with its mode, its id and stage 0, in git's index order, which is byte order of the names. A later
 * record for a name replaces an earlier one, as git update-index does.
 */
function expectedListing(records: readonly TreeRecord[]): Buffer {
  const byName = new Map<string, TreeRecord>();
  for (const record of records) {
    byName.set(record.raw.toString('latin1'), record);
  }
  const sorted = [...byName.values()].sort((a, b) => Buffer.compare(a.raw, b.raw));
  return Buffer.concat(sorted.flatMap((record) => [Buffer.from(`${record.mode} ${record.id} 0\t`, 'latin1'), record.raw, Buffer.from([0])]));
}

/**
 * The changed list of one walk, sorted. A link whose target the walk does not hash stops it with
 * UnboundLinkError. HEAD holds only the text of a link to a file outside the hashed files, so
 * nothing says its target is the file checked before. Such a link is always in the list.
 */
function changeList(result: Walk, targets: readonly LinkTarget[]): WorktreeChange[] {
  const unbound = result.links.filter((_, index) => targets[index]?.kind === 'unbound');
  if (unbound.length > 0) {
    const first = unbound.map((link) => link.raw).sort(Buffer.compare)[0] ?? Buffer.alloc(0);
    throw new UnboundLinkError(first.toString('utf8'));
  }
  const linkChanges = result.links.flatMap((link, index) =>
    targets[index]?.kind === 'file' ? [{ code: link.tracked ? 'M' : '??', raw: link.raw }] : [],
  );
  const seen = new Set<string>();
  const changes: WorktreeChange[] = [];
  for (const change of [...result.changes, ...linkChanges]) {
    const key = change.raw.toString('latin1');
    if (seen.has(key)) continue;
    seen.add(key);
    changes.push({ code: change.code, path: change.raw.toString('utf8') });
  }
  // Plain code-unit order, so the list never depends on the order the reads finished in.
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The files of each submodule the working tree no longer holds, as deletions, by their names from
 * the top repository: see recordedSubmoduleFiles. Read only for the changed list.
 */
async function removedChanges(removed: Walk['removed']): Promise<Walk['changes']> {
  const changes: Walk['changes'] = [];
  const homes = new Map<Repository, string[]>();
  const names: SubmoduleNames = new Map();
  for (const { gitlink, named, host, base } of removed) {
    let modules = homes.get(host);
    if (modules === undefined) {
      modules = await modulesHomes(host);
      homes.set(host, modules);
    }
    const prefix = named.subarray(0, named.length - gitlink.raw.length);
    for (const name of await recordedSubmoduleFiles(host, modules, host.top, names, base, gitlink, 0)) {
      changes.push({ code: 'D', raw: Buffer.concat([prefix, name]) });
    }
  }
  return changes;
}

export function makeWorktreeReader(options: WorktreeOptions): WorktreeReader {
  const cache: HashCache = new Map();
  // Trees read at a ref and checked against their ids, and the commits of refs that are full ids.
  // An id names one object, so neither is read again for the life of this reader.
  const checkedAtRefs: RefCache = { trees: new Map(), commits: new Map() };
  // Reads at a ref need only the folder git runs in and the repository's hash, read once.
  let store: Promise<ObjectStore> | null = null;
  const objectStore = (): Promise<ObjectStore> => {
    if (store !== null) return store;
    const read = runGit(options.cwd, ['rev-parse', '--show-object-format']).then((shown): ObjectStore => {
      if (shown.code !== 0) {
        throw new Error(`git rev-parse failed, so usabl could not read ${REF_READING}. ${firstLineOf(shown.stderr)}`.trim());
      }
      return { top: options.cwd, format: shown.stdout.toString('utf8').trim() === 'sha256' ? 'sha256' : 'sha1' };
    });
    store = read;
    // A failed read is not kept, so the next read asks git again.
    read.catch(() => {
      if (store === read) store = null;
    });
    return read;
  };
  // A tree a receipt binds or a record holds is hashed fresh, never from the cache. A write through
  // a memory map can change a file's bytes and keep both of its times, so only the changed list,
  // which decides what to check and binds nothing, reads the cache. A fresh walk still fills it.
  const writeOnly: CacheView = {
    get: () => undefined,
    set: (key, value) => cache.set(key, value),
  };
  // The tree id of the bytes one walk read.
  const treeOfWalk = async (repo: Repository, result: Walk, targets: LinkTarget[]): Promise<string> => {
    if (targets.some((target) => target.kind === 'unbound')) {
      // changes(), which every stop and check reads, names the link. No receipt answers here.
      return neverRepeatingTree(repo);
    }
    // A link to a file outside the hashed files is recorded by its text and the file's bytes,
    // hashed fresh on every read and never taken from the cache.
    const outside = result.links.flatMap((link, index) => {
      const target = targets[index];
      return target?.kind === 'file' ? [{ raw: link.raw, target: target.target }] : [];
    });
    if (outside.length > 0) {
      const ids = await rawIds(repo, outside.map((link) => link.target));
      const byName = new Map(outside.map((link, index) => [link.raw.toString('latin1'), ids[index] ?? null]));
      for (const record of result.records) {
        if (record.mode !== LINK_MODE || !byName.has(record.raw.toString('latin1'))) continue;
        const id = byName.get(record.raw.toString('latin1')) ?? null;
        record.id = id === null ? unreadableId(repo) : blobId(repo, Buffer.from(`usabl: link ${record.id} to a file ${id}`));
      }
    }
    const scratch = await mkdtemp(join(tmpdir(), 'usabl-index-'));
    try {
      const env = { GIT_INDEX_FILE: join(scratch, 'index') };
      const input = Buffer.concat(result.records.flatMap((record) => [Buffer.from(`${record.mode} ${record.id}\t`), record.raw, Buffer.from([0])]));
      const built = await runGit(repo.top, ['update-index', '-z', '--index-info'], { input, env });
      if (built.code !== 0) {
        throw new Error(`git update-index failed, so usabl could not read the working tree. ${firstLineOf(built.stderr)}`.trim());
      }
      const listed = await runGit(repo.top, ['ls-files', '-s', '-z'], { env });
      if (listed.code !== 0) {
        throw new Error(`git ls-files failed, so usabl could not read the working tree. ${firstLineOf(listed.stderr)}`.trim());
      }
      // git update-index --index-info skips a name it will not store, such as a folder named GIT~1
      // or .GIT, prints a line, and exits 0. It also drops a record that clashes with another one.
      // So the index must hold exactly the records sent, name by name, with each mode and id.
      if (built.stderr.trim().length > 0 || !listed.stdout.equals(expectedListing(result.records))) {
        return neverRepeatingTree(repo);
      }
      // Only tree objects are written. No blob is added to the repository.
      const written = await runGit(repo.top, ['write-tree', '--missing-ok'], { env });
      if (written.code !== 0) {
        throw new Error(`git write-tree failed, so usabl could not read the working tree. ${firstLineOf(written.stderr)}`.trim());
      }
      return written.stdout.toString('latin1').trim();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };
  return {
    async tree() {
      const repo = await openRepository(options.cwd);
      const result = await walk(repo, 'HEAD', Buffer.alloc(0), writeOnly, options, 0);
      return treeOfWalk(repo, result, linkTargets(repo, result));
    },
    async recordedTree() {
      const repo = await openRepository(options.cwd);
      const result = await walk(repo, 'HEAD', Buffer.alloc(0), writeOnly, options, 0);
      const targets = linkTargets(repo, result);
      if (changeList(result, targets).length > 0) {
        return treeOfWalk(repo, result, targets);
      }
      return (await refFolder(await objectStore(), 'HEAD', null, checkedAtRefs)).id;
    },
    async changes() {
      const repo = await openRepository(options.cwd);
      let result: Walk;
      try {
        result = await walk(repo, 'HEAD', Buffer.alloc(0), cache, options, 0);
      } catch (err) {
        // A repository with no commits yet: every file in it is new.
        if (!(err instanceof NoHeadError)) throw err;
        result = await walk(repo, null, Buffer.alloc(0), cache, options, 0);
      }
      return changeList({ ...result, changes: [...result.changes, ...(await removedChanges(result.removed))] }, linkTargets(repo, result));
    },
    async committed(ref) {
      const repo = await openRepository(options.cwd);
      const names = await committedChanges(repo, ref);
      // The same limit git diff's listing had: the names and one separator each.
      if (names.reduce((size, name) => size + name.length + 1, 0) > options.maxBuffer) {
        throw options.tooLong('diff');
      }
      const unique = [...new Set(names.map((name) => name.toString('utf8')))];
      return unique.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
    async checkoutState() {
      return stateRecord(await gatherAll(options.cwd));
    },
    async checkoutFacts() {
      // One read gives both, so the state the pins compare and the facts they store agree.
      const state = await gatherAll(options.cwd);
      const facts: CheckoutFacts = { format: 1, repositories: state.repositories, submodules: state.submodules };
      return { state: stateRecord(state), facts: JSON.stringify(facts) };
    },
    async sparseRepository(prefix) {
      return sparseRepository(options.cwd, prefix);
    },
    async refEntries(ref, paths, recursive, tooLong, namesOnly = false, fold = false) {
      return refEntries(await objectStore(), ref, paths, recursive, checkedAtRefs, { size: options.maxBuffer, tooLong, namesOnly }, fold);
    },
    async refBlobs(ref, ids) {
      return checkedBlobs(await objectStore(), ids, options.maxBuffer, refHolds(ref));
    },
    async refFolder(ref, id) {
      return refFolder(await objectStore(), ref, id, checkedAtRefs);
    },
    async objectSize(id) {
      return objectSize(await objectStore(), id);
    },
    async refCommitId(ref) {
      return (await refCommit(await objectStore(), ref, checkedAtRefs)).id;
    },
    async commitParents(ids) {
      return checkedParents(await objectStore(), ids, 'what the commits hold');
    },
  };
}
