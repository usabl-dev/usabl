import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gitProcess } from '../deps/git-environment.js';
import { symbolicLinkAt } from '../deps/symbolic-link.js';
import {
  boundedCommand,
  isOutsideProject,
  outsideProjectRefusal,
  resolveInsideProject,
  resolveRealFileInsideProject,
  type ProjectFiles,
} from '../install/project-files.js';
import { scrubString } from '../surfaces/scrub.js';

export function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error;
}

const execFileAsync = promisify(execFile);

// The repository root, as real paths, so a path given to brief can be made relative to it. Outside
// a git repository, or when git is missing, the working folder stands in for it, which is where
// every other command reads its files from.
export async function repositoryRoot(): Promise<string> {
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

/**
 * Checks that each fixed path a command is about to write is inside the folder it runs in, before
 * the command reads, scans, or writes anything. Returns null when they all are. For a path that is
 * a link, or sits below one, that leads out, it prints the refusal on stderr and returns it, so the
 * caller exits with its own code for a refusal. With realFiles, a link that stays inside is refused
 * too: usabl init and usabl verify replace the whole file and do not read it as its own format first.
 */
export async function refuseOutsideProject(
  command: string,
  paths: readonly string[],
  { prefix = 'usabl: ', realFiles = false, stderr = (text) => process.stderr.write(text) }: {
    prefix?: string;
    realFiles?: boolean;
    stderr?: (text: string) => void;
  } = {},
): Promise<string | null> {
  const resolvePath = realFiles ? resolveRealFileInsideProject : resolveInsideProject;
  for (const path of paths) {
    try {
      await resolvePath(process.cwd(), path);
    } catch (error) {
      if (!isOutsideProject(error)) throw error;
      const message = outsideProjectRefusal(error, [], boundedCommand(command));
      stderr(`${prefix}${scrubString(message)}\n`);
      return message;
    }
  }
  return null;
}

/** What the evidence floor's path holds when it is a link, read inside the project (floor/linked.ts). */
export function floorThroughLink(files: ProjectFiles): (path: string) => Promise<{ text: string | null } | null> {
  return async (path) => ((await symbolicLinkAt(process.cwd(), path)) === null ? null : { text: await files.readFile(path) });
}
