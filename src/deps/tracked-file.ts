/**
 * Whether git tracks the file at a project path.
 *
 * usabl keeps a person's own files in .usabl, such as the one-use bypass, and git ignores them. A file
 * git tracks at the same path is the repository's file, not the person's. The caller first checks that no
 * part of the path is a symbolic link (symbolicLinkAt in symbolic-link.ts): git lists no path that goes
 * through one, so it would answer that a file behind a link is not tracked.
 *
 * git's index answers, so a file that is staged and not committed is tracked, and one taken out of
 * the index is not. Every repository above the file is asked, from the file's own folder up to the one
 * that holds the project, so a file in a submodule is judged by the submodule. Each git command
 * starts in a folder with a .git entry: git reads a folder that holds HEAD, objects, and refs as a
 * repository, and those can be committed files.
 *
 * It reads names only, never the file.
 */
import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { foldName } from '../primitives/tree-names.js';
import { GIT_ENVIRONMENT, gitProcess } from './git-environment.js';

const execFileAsync = promisify(execFile);

// The longest git may take to list names from its index.
const GIT_TIMEOUT_MS = 10_000;
// Room for the names of a repository with millions of files. A longer list is no answer.
const MAX_LIST_BYTES = 512 * 1024 * 1024;

/**
 * What git says. `outside` means no repository is above the project folder. `unknown` means there is
 * one and git did not answer, or the path could not be looked up. A caller that trusts a file only
 * when git does not track it reads unknown as tracked.
 */
export type TrackedFile = 'tracked' | 'untracked' | 'outside' | 'unknown';

/** Whether a folder is the top of a repository, as git reads it: it has a .git entry. */
export async function holdsGitEntry(folder: string): Promise<boolean> {
  try {
    await lstat(join(folder, '.git'));
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

// The top folder of each repository above the file, the nearest first, up to the one that holds the
// project folder. A folder with a .git entry is a top, as git reads it.
async function repositoriesAbove(project: string, file: string): Promise<string[]> {
  const tops: string[] = [];
  let folder = dirname(file);
  let belowProject = folder !== project;
  for (;;) {
    if (await holdsGitEntry(folder)) {
      tops.push(folder);
      if (!belowProject) return tops;
    }
    const parent = dirname(folder);
    if (parent === folder) return tops;
    folder = parent;
    if (folder === project) belowProject = false;
  }
}

// The names git's index holds, for one path or for all of them. GIT_LITERAL_PATHSPECS in
// GIT_ENVIRONMENT makes git read the path as its own exact name, and -- ends the options before it.
async function indexNames(top: string, path: string | null): Promise<string[]> {
  const git = gitProcess(top);
  const { stdout } = await execFileAsync(git.file, ['ls-files', '-z', '--cached', ...(path === null ? [] : ['--', path])], {
    cwd: top,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: MAX_LIST_BYTES,
    env: { ...git.env, ...GIT_ENVIRONMENT },
  });
  return stdout.split('\0').filter((name) => name !== '');
}

// Whether the file system that holds the repository ignores letter case, as macOS and Windows do by
// default: .GIT then opens .git.
export async function ignoresCase(top: string): Promise<boolean> {
  try {
    const [usual, other] = await Promise.all([lstat(join(top, '.git'), { bigint: true }), lstat(join(top, '.GIT'), { bigint: true })]);
    return usual.dev === other.dev && usual.ino === other.ino;
  } catch {
    return false;
  }
}

/**
 * Whether the index of the repository at a top folder holds a file under a name in another letter case,
 * on a file system that ignores letter case. There .USABL/bypass-once in the index is the file
 * .usabl/bypass-once opens. The whole index is listed and compared by folded name, because git folds only
 * ASCII letters in a path it is given. The name is from the top folder, with forward slashes. It throws
 * when git fails.
 */
export async function heldInAnotherCase(top: string, name: string): Promise<boolean> {
  return (await otherCaseNames(top, name)).length > 0;
}

async function otherCaseNames(top: string, name: string): Promise<string[]> {
  if (!(await ignoresCase(top))) return [];
  const key = foldName(name);
  return (await indexNames(top, null)).filter((held) => held !== name && foldName(held) === key);
}

/**
 * Every name the index of the repository at a top folder holds for a path: the path's own name, a name
 * below it when git tracks a folder there, and the same name in another letter case where the file system
 * ignores letter case. The name is from the top folder, with forward slashes. It throws when git fails.
 */
export async function namesHeld(top: string, name: string): Promise<string[]> {
  return [...(await indexNames(top, name)), ...(await otherCaseNames(top, name))];
}

async function indexHolds(top: string, file: string): Promise<boolean> {
  return (await namesHeld(top, relative(top, file).split(sep).join('/'))).length > 0;
}

export async function trackedFile(projectFolder: string, path: string): Promise<TrackedFile> {
  try {
    const project = await realpath(projectFolder);
    const file = join(project, path);
    const tops = await repositoriesAbove(project, file);
    for (const top of tops) {
      if (await indexHolds(top, file)) return 'tracked';
    }
    return tops.length > 0 ? 'untracked' : 'outside';
  } catch {
    // git failed or is not there, or a folder on the way cannot be looked up. That is no answer.
    return 'unknown';
  }
}
