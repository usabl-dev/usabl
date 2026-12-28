/**
 * The file port usabl install writes through and usabl doctor reads every file at a fixed project
 * path through. It keeps every read and write inside the project folder: the real path of the
 * folder the command runs in.
 *
 * A path install writes, such as .codex/hooks.json, or a folder above it, such as .codex, can be a
 * symbolic link. A plain write or read follows it, also to a file outside the project, which usabl does
 * not own. So each path is resolved one part at a time first. A link is followed only when its real
 * location is the project folder or below it, so a link that stays inside, such as .agents/skills to
 * ../.claude/skills, works as a real folder does. A link that leads out, a link to a path that does not
 * exist, a link usabl cannot follow to its end, and a path whose text holds a .. part are refused with
 * OutsideProjectError, and nothing is read or written through them.
 *
 * A command that replaces a whole file without first reading it as its own format writes only to a real
 * file: usabl init and the two usabl verify commands. For those, a link that stays inside is refused too.
 * This check is needed because the file it leads to may not be one usabl wrote. The other commands that
 * write through a link inside read the file as its own format first, and refuse a file that is not in it.
 * usabl baseline and usabl floor prune ask again right before the write, and through a link they write
 * only over a file that already is an evidence floor (floor/linked.ts). An empty file behind a link stays
 * as it was.
 *
 * A Git folder (.git) is inside the project folder, but the files in it are git's own: its hooks, its
 * config, and its objects. usabl writes there only through git. So a path whose real location has a part
 * named .git, in any letter case, is refused too, for a read and for a write.
 */
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { makeFsGlob, makeWorkflowReader } from '../deps/fs.js';
import { readRegularText } from '../deps/regular-file.js';
import { symbolicLinkAt } from '../deps/symbolic-link.js';
import type { InstallFs, InstallResult } from './index.js';

/** The code of the error for a path that cannot be used inside the project folder. */
export const OUTSIDE_PROJECT = 'EUSABLOUTSIDEPROJECT';

// Why a path was refused: a link or an absolute path leads out of the project folder, a link names
// a path that does not exist, a link cannot be followed to its end (a loop), the path text holds
// a .. part, or the real path is in a Git folder. stays-inside is a link to another place in the
// project folder, which only a write that needs a real file refuses.
export type OutsideProjectReason = 'leaves' | 'dangling' | 'loop' | 'parent' | 'git-folder' | 'stays-inside';

export class OutsideProjectError extends Error {
  readonly code = OUTSIDE_PROJECT;

  // path is the path as the caller named it. link is the part of it that is the link, from the
  // project folder, or null when the path's own text is the problem.
  constructor(
    readonly path: string,
    readonly link: string | null,
    readonly reason: OutsideProjectReason,
  ) {
    super(reason === 'stays-inside' ? `${path} is behind a symbolic link` : `${path} leads out of the project folder`);
    this.name = 'OutsideProjectError';
  }
}

export function isOutsideProject(err: unknown): err is OutsideProjectError {
  return typeof err === 'object' && err !== null && Reflect.get(err, 'code') === OUTSIDE_PROJECT;
}

function errorCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null ? Reflect.get(err, 'code') : undefined;
}

// A part named .git in any letter case, as a case-insensitive file system such as macOS reads it.
function isGitPart(part: string): boolean {
  return part.toLowerCase() === '.git';
}

function inGitFolder(project: string, path: string): boolean {
  return relative(project, path).split(sep).some(isGitPart);
}

function isInside(project: string, path: string): boolean {
  return path === project || path.startsWith(project.endsWith(sep) ? project : `${project}${sep}`);
}

/**
 * The real location of a path from the project folder, or OutsideProjectError when it leaves the
 * folder or cannot be resolved safely. A .. part anywhere in the path text is refused: it is never
 * walked or folded, so it can never step over a link that was not checked. Each part that exists is
 * checked with lstat. A link is replaced by its real path, which must be the project folder or below
 * it. The first part that does not exist ends the walk: the rest is a path to create, below a real
 * folder inside. A part that is a regular file, or a link to one, also ends it, so a read of a path
 * below a file still finds no file. A part of the path text named .git, or a link whose real path
 * has such a part, is refused, so no path resolves into a Git folder.
 */
export async function resolveInsideProject(projectFolder: string, path: string): Promise<string> {
  const project = await realpath(projectFolder);
  // A path splits only at the platform's separators. On Linux and macOS a backslash is part of a name.
  const split = (text: string): string[] =>
    text.split(sep === '\\' ? /[\\/]/ : '/').filter((part) => part !== '' && part !== '.');
  if (split(path).includes('..')) throw new OutsideProjectError(path, null, 'parent');
  const named = isAbsolute(path) ? relative(project, path) : path;
  const parts = split(named);
  if (isAbsolute(named) || parts.includes('..')) throw new OutsideProjectError(path, null, 'leaves');
  // Each part of the real path is a part of this text or comes from a link target, which is checked
  // below, so checking both covers the whole real path.
  if (parts.some(isGitPart)) throw new OutsideProjectError(path, null, 'git-folder');
  // The rest of the path below a part that is not a folder. A read of it fails with ENOTDIR, and a
  // write fails too, so nothing is created.
  const below = (at: string, i: number): string => join(at, ...parts.slice(i + 1));
  let current = project;
  for (let i = 0; i < parts.length; i += 1) {
    const next = join(current, parts[i] ?? '');
    let found;
    try {
      found = await lstat(next);
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
      // With no .. part left, the rest is below a real folder inside, so this check always holds.
      const created = below(next, i);
      if (!isInside(project, created)) throw new OutsideProjectError(path, null, 'leaves');
      return created;
    }
    if (found.isSymbolicLink()) {
      const link = parts.slice(0, i + 1).join('/');
      let target: string;
      try {
        target = await realpath(next);
      } catch (err) {
        const code = errorCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') throw new OutsideProjectError(path, link, 'dangling');
        if (code === 'ELOOP') throw new OutsideProjectError(path, link, 'loop');
        throw err;
      }
      if (!isInside(project, target)) throw new OutsideProjectError(path, link, 'leaves');
      if (inGitFolder(project, target)) throw new OutsideProjectError(path, link, 'git-folder');
      if (i < parts.length - 1 && !(await lstat(target)).isDirectory()) return below(target, i);
      current = target;
      continue;
    }
    if (!found.isDirectory()) return below(next, i);
    current = next;
  }
  return current;
}

/**
 * The location of a path for a write that needs a real file in real folders, or OutsideProjectError when
 * any part of it is a link. A path resolveInsideProject refuses is refused with the same reason. The path
 * is a fixed one from the project folder, with forward slashes.
 */
export async function resolveRealFileInsideProject(projectFolder: string, path: string): Promise<string> {
  await resolveInsideProject(projectFolder, path);
  const link = await symbolicLinkAt(projectFolder, path);
  if (link !== null) throw new OutsideProjectError(path, link, 'stays-inside');
  // The path itself, never where a link led, so a link put at the file after this check is not followed.
  return join(await realpath(projectFolder), path);
}

// What a read of a missing file, a folder, or a path below a file returns: no file, as the shared
// reader in deps/fs.ts reads them.
function isNoFile(err: unknown): boolean {
  const code = errorCode(err);
  return code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR';
}

/**
 * A test for the folder a listed name is in: true when the folder is a link, or sits below one,
 * that leads out of the project. Each folder is looked up once.
 */
function folderLeadsOut(projectFolder: string): (folder: string) => Promise<boolean> {
  const answers = new Map<string, Promise<boolean>>();
  const look = async (folder: string): Promise<boolean> => {
    if (await leadsOut(dirname(folder))) return true;
    try {
      if (!(await lstat(join(projectFolder, folder))).isSymbolicLink()) return false;
      await resolveInsideProject(projectFolder, folder);
      return false;
    } catch (err) {
      if (isOutsideProject(err)) return true;
      // A folder gone since the listing, or one whose name is not valid UTF-8, is no link here.
      if (errorCode(err) === 'ENOENT') return false;
      throw err;
    }
  };
  const leadsOut = (folder: string): Promise<boolean> => {
    if (folder === '.' || folder === dirname(folder)) return Promise.resolve(false);
    let answer = answers.get(folder);
    if (answer === undefined) {
      answer = look(folder);
      answers.set(folder, answer);
    }
    return answer;
  };
  return leadsOut;
}

// O_NOFOLLOW is zero where the platform has no such flag.
const WRITE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);

/** The install file port for one project folder, and the paths it wrote, in order. */
export interface ProjectFiles extends InstallFs {
  readonly written: readonly string[];
}

/**
 * With realFiles, a write needs a real file in real folders and refuses every link, also one that stays
 * inside. A read follows a link that stays inside either way.
 */
export function makeProjectFiles(projectFolder: string, options: { realFiles?: boolean } = {}): ProjectFiles {
  const resolveWrite = options.realFiles === true ? resolveRealFileInsideProject : resolveInsideProject;
  const globber = makeFsGlob({ cwd: projectFolder });
  const written: string[] = [];
  return {
    written,
    // A name in a folder behind a link that leads out is left out, so no name from outside is listed.
    // A match that is itself a link keeps its own name, and readFile below checks where it leads.
    async glob(patterns) {
      const leadsOut = folderLeadsOut(projectFolder);
      const inside: string[] = [];
      for (const path of await globber.glob(patterns)) {
        if (!(await leadsOut(dirname(path)))) inside.push(path);
      }
      return inside;
    },
    async readFile(path) {
      const real = await resolveInsideProject(projectFolder, path);
      try {
        // A pipe or a device at the path is refused without waiting, as the shared reader does.
        return await readRegularText(real, { name: path });
      } catch (err) {
        if (isNoFile(err)) return null;
        throw err;
      }
    },
    async writeFile(path, contents) {
      const real = await resolveWrite(projectFolder, path);
      // Create the parent folder (.claude, .codex, .agents/skills, .github/workflows) before writing
      // the draft. The folders made here are below a real folder inside the project.
      await mkdir(dirname(real), { recursive: true });
      // The file is opened without following a link, so a link put at the last part after the check
      // is refused. A local process that swaps a folder above for a link between the check and this
      // open is not covered.
      const handle = await open(real, WRITE_FLAGS, 0o666);
      try {
        await handle.writeFile(contents, 'utf8');
      } finally {
        await handle.close();
      }
      written.push(path);
    },
  };
}

/**
 * A reader for one gate workflow, for the branch rule check, that reads it only inside the project.
 * It answers as makeWorkflowReader does: null only when nothing is there, and an error for a folder
 * or a file usabl cannot read. A link that leads out is an OutsideProjectError.
 */
export function makeProjectWorkflowReader(projectFolder: string): (path: string) => Promise<string | null> {
  const read = makeWorkflowReader(projectFolder);
  return async (path) => read(await resolveInsideProject(projectFolder, path));
}

/** What the path is, as a clause that starts with the path. */
export function outsideProjectProblem(error: OutsideProjectError): string {
  if (error.reason === 'parent') return `${error.path} holds a .. part`;
  if (error.reason === 'git-folder' && error.link === null) return `${error.path} is inside a Git folder (.git)`;
  if (error.link === null) return `${error.path} leads out of this folder`;
  const subject = error.link === error.path ? `${error.path} is` : `${error.path} sits below ${error.link}, which is`;
  if (error.reason === 'git-folder') return `${subject} a symbolic link that leads into a Git folder (.git)`;
  if (error.reason === 'dangling') {
    return `${subject} a symbolic link to a path that does not exist`;
  }
  if (error.reason === 'loop') {
    return `${subject} a symbolic link usabl cannot follow to its end, such as one that leads back to itself`;
  }
  if (error.reason === 'stays-inside') return `${subject} a symbolic link to another place in this folder`;
  return `${subject} a symbolic link that leads out of this folder`;
}

function linkSentence(error: OutsideProjectError): string {
  return `${outsideProjectProblem(error)}.`;
}

/** What to do about such a path, without the command to run again. */
export function outsideProjectFix(error: OutsideProjectError): string {
  if (error.reason === 'parent') return 'Name the file by a path inside this folder with no .. part';
  if (error.reason === 'git-folder' && error.link === null) return 'Name a path outside the Git folder';
  if (error.link === null) return 'Use a path inside this folder';
  const kind = error.link === error.path ? 'file' : 'folder';
  if (error.reason === 'stays-inside') return `Replace ${error.link} with a real ${kind}, or remove the link`;
  const remove = error.reason === 'dangling' ? ', or remove the link' : '';
  return `Replace ${error.link} with a real ${kind} inside this folder${remove}`;
}

// The clause a .. part adds to the rule.
function noParent(error: OutsideProjectError): string {
  return error.reason === 'parent' ? ' and does not follow .. in a path' : '';
}

// The rule the command keeps, as it applies to this refusal.
function rule(error: OutsideProjectError, command: BoundedCommand): string {
  if (error.reason === 'git-folder') {
    return `never ${command.keeps === 'reads and writes' ? 'reads or writes' : 'writes into'} a Git folder through a project path`;
  }
  if (error.reason === 'stays-inside') return 'writes this file only as a real file, never through a link';
  return `${command.keeps} only inside the folder it runs in${noParent(error)}`;
}

function listed(paths: readonly string[]): string {
  if (paths.length <= 1) return paths.join('');
  return `${paths.slice(0, -1).join(', ')} and ${paths[paths.length - 1] ?? ''}`;
}

/** A command that stops at such a path, and what the rule it keeps covers. */
export interface BoundedCommand {
  // The command as a person types it, such as usabl install.
  name: string;
  // usabl install reads and writes every file through this port. The other commands write a file
  // through it and read only that same file through it, so they say writes.
  keeps: 'reads and writes' | 'writes';
}

export const INSTALL_COMMAND: BoundedCommand = { name: 'usabl install', keeps: 'reads and writes' };

/** A command other than install that writes a fixed path inside the project. */
export function boundedCommand(name: string): BoundedCommand {
  return { name, keeps: 'writes' };
}

/**
 * The message a command prints when it stops at such a path. A target that writes several files
 * may have written some before it reached the path, so the message lists them.
 */
export function outsideProjectRefusal(
  error: OutsideProjectError,
  written: readonly string[],
  command: BoundedCommand = INSTALL_COMMAND,
): string {
  // A link that stays inside leads to a file in this folder, so the text says that the command changed no
  // file at all, when that is so.
  const nothing = error.reason === 'stays-inside' && written.length === 0 ? 'wrote nothing' : 'wrote nothing through this path';
  const lines = [
    `${linkSentence(error)} ${command.name} ${rule(error, command)}, so it stopped and ${nothing}. ` +
      `${outsideProjectFix(error)}, then run the command again.`,
  ];
  if (written.length > 0) {
    const them = written.length === 1 ? 'it' : 'them';
    lines.push(`Before it stopped, ${command.name} wrote ${listed(written)}. Review ${them} before you commit ${them}.`);
  }
  return lines.join('\n');
}

/**
 * The real path of a file in a folder inside the project, for a write that must not follow a link
 * at the file itself, such as a rename into place or an unlink. Only the folder is resolved: a
 * link at the last part is the file the caller replaces or removes, not a path to follow. Throws
 * OutsideProjectError when the folder leads out of the project.
 */
export async function resolveFolderInsideProject(projectFolder: string, path: string): Promise<string> {
  const folder = dirname(path);
  const name = path.slice(folder === '.' ? 0 : folder.length + 1);
  if (name === '' || name === '.' || name === '..') throw new OutsideProjectError(path, null, 'parent');
  try {
    return join(await resolveInsideProject(projectFolder, folder), name);
  } catch (err) {
    // The refusal names the path the caller wrote, not only its folder.
    if (isOutsideProject(err)) throw new OutsideProjectError(path, err.link, err.reason);
    throw err;
  }
}

/** The install result for such a path: a refusal, exit 2, like the other install refusals. */
export function outsideProjectResult(error: OutsideProjectError, written: readonly string[]): InstallResult {
  return { exitCode: 2, action: 'refused', path: error.path, message: outsideProjectRefusal(error, written) };
}

/** The rule a read keeps, as it applies to this refusal. */
export function outsideProjectReadRule(error: OutsideProjectError): string {
  return error.reason === 'git-folder'
    ? 'usabl never reads a Git folder through a project path'
    : `usabl reads only inside the folder it runs in${noParent(error)}`;
}

/** The next step of a doctor row whose file sits at such a path. */
export function outsideProjectStep(error: OutsideProjectError): string {
  return `${linkSentence(error)} usabl does not read it, because ${outsideProjectReadRule(error)}. ${outsideProjectFix(error)}, then run usabl doctor again.`;
}
