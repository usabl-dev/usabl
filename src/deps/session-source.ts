/**
 * Whether usabl may sign in with the session file USABL_STORAGE_STATE names.
 *
 * A repository can hold a test session, and a person can keep their own session file in the folder. usabl
 * asks git which one it is, for the file and for each symbolic link on the way to it:
 *  - One that git does not track is the person's own. So is one that only an
 *    unrelated repository tracks.
 *  - One the repository tracks, in the index or in HEAD, must be the same as at the trusted base.
 *  - One usabl cannot compare is not used. That includes one tracked in a repository inside this one, or in
 *    one this one is a submodule of.
 *
 * The repository is every working tree of it. The path is walked as the system opens it, one part at a
 * time, so a link is seen where it is. A repository is known by the device and file number of its git
 * folder and never by a name, because a file system can open one folder by names in several letter cases.
 * The bytes compared are the bytes the run signs in with.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { GitReader } from '../contracts/index.js';
import { crlfToLf, lfsPointer } from './committed-content.js';
import { GIT_ENVIRONMENT, gitProcess } from './git-environment.js';
import { makeGitReader, NO_HEAD_MESSAGE } from './git.js';
import { readRegularText } from './regular-file.js';
import { holdsGitEntry, ignoresCase, namesHeld } from './tracked-file.js';

const execFileAsync = promisify(execFile);

/**
 * Why usabl does not use the file. `changed`: git tracks it, and it is not what the trusted branch holds.
 * `filtered`: a git filter is set for it, so its bytes are not the ones git stores. `no-base`: there is no
 * commit to compare with, and `no-origin`: neither, in a repository with no remote named origin.
 * `inner-repository`: a repository inside this one tracks it. `superproject`: it is tracked in a repository
 * this one is a submodule of. `no-answer`: git did not answer.
 */
export type SessionSourceProblem = 'changed' | 'filtered' | 'no-base' | 'no-origin' | 'inner-repository' | 'superproject' | 'no-answer';

/** What a tracked file or link is compared with: a commit, or a ref the reader can read. */
export interface TrustedBase {
  ref: string;
  git: Pick<GitReader, 'listEntries'>;
}

/** Finds the base for a file in the working tree at a top folder, or says why there is none. */
export type FindTrustedBase = (top: string) => Promise<TrustedBase | 'no-base' | 'no-origin'>;

/** The trusted ref the run was given cannot be read. The run ends with git's own reason for it. */
export class UnreadableTrustedRef extends Error {
  constructor(readonly reason: unknown) {
    super('the trusted ref cannot be read');
  }
}

// A link or the last entry on a path: the real folder it is in, its name there, and a link's own bytes.
interface PathEntry {
  folder: string;
  name: string;
  link: Buffer | null;
}

// The most links the system follows on one path.
const MAX_LINKS = 40;

function partsOf(path: string): string[] {
  return path.split(sep === '\\' ? /[\\/]/u : '/').filter((part) => part !== '' && part !== '.');
}

/**
 * Each symbolic link on the way to a path, and what is at its end, in the order the system meets them.
 * The walk stops at a file that is where a folder belongs. When usabl could not read the path, it also
 * stops where it cannot look, because the run then ends on the read itself.
 */
async function entriesOnPath(path: string, wasRead: boolean): Promise<PathEntry[]> {
  const found: PathEntry[] = [];
  let folder = isAbsolute(path) ? parse(path).root : await realpath(process.cwd());
  let parts = partsOf(isAbsolute(path) ? path.slice(folder.length) : path);
  let links = 0;
  for (;;) {
    const name = parts.shift();
    if (name === undefined) return found;
    if (name === '..') {
      folder = dirname(folder);
      continue;
    }
    const at = join(folder, name);
    let stats;
    try {
      stats = await lstat(at);
    } catch (error) {
      if (!wasRead) return found;
      throw error;
    }
    if (stats.isSymbolicLink()) {
      const link = await readlink(at, { encoding: 'buffer' });
      found.push({ folder, name, link });
      links += 1;
      if (links > MAX_LINKS) return found;
      const target = link.toString('utf8');
      if (isAbsolute(target)) folder = parse(target).root;
      parts = [...partsOf(isAbsolute(target) ? target.slice(folder.length) : target), ...parts];
    } else if (stats.isDirectory() && parts.length > 0) {
      folder = at;
    } else {
      found.push({ folder, name, link: null });
      return found;
    }
  }
}

// A repository above an entry: its top folder, and the entry's name from there, with forward slashes.
interface Place {
  top: string;
  name: string;
}

// The repositories above a name in a folder, the nearest first. A folder with a .git entry is a top, as
// git reads it.
async function repositoriesAbove(folder: string, name: string): Promise<Place[]> {
  const found: Place[] = [];
  let from = name;
  for (let at = folder; ; at = dirname(at)) {
    if (await holdsGitEntry(at)) found.push({ top: at, name: from });
    if (dirname(at) === at) return found;
    from = `${parse(at).base}/${from}`;
  }
}

/**
 * The repository the working tree at a top folder belongs to: the git folder all its working trees share,
 * and that folder's device and file number. Null when the .git entry leads to none. It reads git's own
 * files, so git is never run in a repository that has nothing to do with this one.
 */
async function repositoryAt(top: string): Promise<{ folder: string; id: string } | null> {
  try {
    const entry = join(top, '.git');
    let own = entry;
    if (!(await stat(entry)).isDirectory()) {
      const pointer = /^gitdir: (.+?)\s*$/su.exec(await readRegularText(entry))?.[1];
      if (pointer === undefined) return null;
      own = resolve(top, pointer);
    }
    const shared = await readRegularText(join(own, 'commondir')).catch(() => '.');
    const folder = await realpath(resolve(own, shared.trim()));
    const found = await stat(folder, { bigint: true });
    return { folder, id: `${found.dev}:${found.ino}` };
  } catch {
    return null;
  }
}

// The main working tree of a repository, by its shared git folder. For a submodule, git records it in
// core.worktree. Without that setting it is the folder that holds .git.
async function mainTree(folder: string): Promise<{ top: string; recorded: boolean }> {
  const git = gitProcess(folder);
  const recorded = await execFileAsync(git.file, [`--git-dir=${folder}`, 'config', 'core.worktree'], {
    cwd: folder,
    encoding: 'utf8',
    env: { ...git.env, ...GIT_ENVIRONMENT },
  }).then(
    ({ stdout }) => stdout.replace(/\r?\n$/u, ''),
    (error: unknown) => {
      // Exit code 1 says that the setting is not there.
      if ((error as { code?: unknown }).code === 1) return null;
      throw error;
    },
  );
  return recorded === null ? { top: dirname(folder), recorded: false } : { top: resolve(folder, recorded), recorded: true };
}

/**
 * The one of the repositories in `wanted` that holds the repository in a git folder as a submodule, or holds
 * one that does, the nearest first. git is asked nothing about a repository when none above it is wanted.
 */
async function superprojectAmong(folder: string, wanted: ReadonlySet<string | null>): Promise<string | null> {
  const seen = new Set<string>();
  for (let inner = folder; ; ) {
    const main = await mainTree(inner);
    const above = await repositoriesAbove(dirname(main.top), parse(main.top).base);
    const repositories = await Promise.all(above.map((place) => repositoryAt(place.top)));
    const [place] = above;
    const [outer] = repositories;
    if (place === undefined || !outer || seen.has(outer.id) || !repositories.some((each) => each !== null && wanted.has(each.id))) return null;
    try {
      if ((await trackedNames(place)).length === 0) return null;
    } catch (error) {
      // git records the working tree of a submodule. Without that record, a repository above this one that
      // git cannot read has nothing to do with it.
      if (!main.recorded) return null;
      throw error;
    }
    if (wanted.has(outer.id)) return outer.id;
    seen.add(outer.id);
    inner = outer.folder;
  }
}

// Every name git holds for a place, in the index or in HEAD. A repository with no commits has no HEAD.
async function trackedNames(place: Place): Promise<string[]> {
  const inHead = await makeGitReader({ cwd: place.top })
    .listEntries('HEAD', [place.name], { recursive: true, fold: await ignoresCase(place.top) })
    .catch((error: unknown) => {
      if (error instanceof Error && error.message === NO_HEAD_MESSAGE) return new Map<string, never>();
      throw error;
    });
  return [...new Set([...(await namesHeld(place.top, place.name)), ...inHead.keys()])];
}

// The id git gives a file or a link that holds these bytes, in the length of the id it is compared with.
function blobIdLike(id: string, bytes: Buffer): string {
  return createHash(id.length === 64 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

// Whether a git filter other than LFS is set for a file, so a checkout can write bytes git does not store.
// git reads the attribute files for this answer, and runs no filter.
async function hasFilter(place: Place): Promise<boolean> {
  const git = gitProcess(place.top);
  const { stdout } = await execFileAsync(git.file, ['check-attr', '-z', 'filter', '--', place.name], {
    cwd: place.top,
    encoding: 'utf8',
    env: { ...git.env, ...GIT_ENVIRONMENT },
  });
  const value = stdout.split('\0')[2] ?? 'unspecified';
  return !['unspecified', 'unset', 'set', 'lfs'].includes(value);
}

/**
 * How an entry compares with what the base holds under a name, or null when they are the same. A link must
 * have the same target. A file must have the same bytes, line endings aside, or be the content the base's
 * LFS pointer names.
 */
async function difference(base: TrustedBase, place: Place, entry: PathEntry, bytes: Buffer | null): Promise<'changed' | 'filtered' | null> {
  const listed = (await base.git.listEntries(base.ref, [place.name], { recursive: false, text: 'blobs' })).get(place.name);
  if (listed === undefined || listed.type !== 'blob') return 'changed';
  if ((listed.mode === '120000') !== (entry.link !== null)) return 'changed';
  const content = entry.link ?? bytes;
  if (content === null) return 'changed';
  if (blobIdLike(listed.id, content) === listed.id) return null;
  if (entry.link !== null) return 'changed';
  if (blobIdLike(listed.id, crlfToLf(content)) === listed.id) return null;
  const pointer = lfsPointer(listed.text ?? '');
  if (pointer !== null) {
    const same = pointer.size === String(content.length) && pointer.sha256 === createHash('sha256').update(content).digest('hex');
    return same ? null : 'changed';
  }
  const inHead = (await makeGitReader({ cwd: place.top }).listEntries('HEAD', [place.name], { recursive: false })).get(place.name);
  return inHead?.id === listed.id && (await hasFilter(place)) ? 'filtered' : 'changed';
}

/**
 * Why a run in the repository at a top folder must not use an entry, or null when it may. The repositories
 * above the entry are asked from the nearest one up to a working tree of the run's repository, or up to one
 * that has it as a submodule. Only the run's own repository is compared. With neither above it, the entry
 * is outside.
 */
async function entryProblem(top: string, entry: PathEntry, bytes: Buffer | null, findBase: FindTrustedBase): Promise<SessionSourceProblem | null> {
  const places = await repositoriesAbove(entry.folder, entry.name);
  if (places.length === 0) return null;
  const run = await repositoryAt(top);
  if (run === null) return 'no-answer';
  const ids = await Promise.all(places.map(async (place) => (await repositoryAt(place.top))?.id ?? null));
  const own = ids.includes(run.id);
  const last = own ? run.id : await superprojectAmong(run.folder, new Set(ids));
  if (last === null) return null;
  for (const [at, place] of places.slice(0, ids.indexOf(last) + 1).entries()) {
    const names = await trackedNames(place);
    if (names.length === 0) continue;
    if (!own) return 'superproject';
    if (ids[at] !== last) return 'inner-repository';
    const base = await findBase(place.top);
    if (typeof base === 'string') return base;
    for (const name of names) {
      const found = await difference(base, { top: place.top, name }, entry, bytes);
      if (found !== null) return found;
    }
  }
  return null;
}

/**
 * Why a run must not sign in with the file at a path, or null when it may. `cwd` is the folder the run
 * works in, and `bytes` is what usabl read at the path, or null when it could not. `findBase` is asked
 * only when git tracks something on the path.
 */
export async function sessionSourceProblem(
  path: string,
  bytes: Buffer | null,
  cwd: string,
  findBase: FindTrustedBase,
): Promise<SessionSourceProblem | null> {
  try {
    const folder = await realpath(cwd);
    const [run] = await repositoriesAbove(folder, '.');
    if (run === undefined) return null;
    for (const entry of await entriesOnPath(path, bytes !== null)) {
      const problem = await entryProblem(run.top, entry, bytes, findBase);
      if (problem !== null) return problem;
    }
    return null;
  } catch (error) {
    if (error instanceof UnreadableTrustedRef) throw error.reason;
    // git failed, or usabl could not look at a part of the path. That is no answer, and never a yes.
    return 'no-answer';
  }
}
