/**
 * A real temporary folder for tests of a command that writes a fixed path inside the project:
 * a project folder, a folder outside it, and helpers to put a symbolic link at a path, run main()
 * in the project, and list every file below a folder with its bytes. A test compares the outside
 * listing before and after the command, so a write through a link that leads out shows as a
 * change.
 */
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { vi } from 'vitest';

// What every refusal of a path that leads out of the folder says.
export const LEADS_OUT = 'a symbolic link that leads out of this folder';
export const DANGLING = 'a symbolic link to a path that does not exist';
export const NEXT_STEP = 'then run the command again';

export interface ProjectLinks {
  base: string;
  project: string;
  outside: string;
  // Writes files below a folder, making the folders above them.
  put(root: string, files: Record<string, string>): Promise<void>;
  // Puts a link at a path in the project, after the folder above it exists.
  link(path: string, target: string): Promise<void>;
  // Every file and link below a folder, as paths from that folder. A file maps to its bytes and a
  // link to "-> " and its target.
  tree(root: string): Promise<Record<string, string>>;
  // Runs main() in a folder and returns the exit code and what it printed.
  run(folder: string, args: string[]): Promise<{ code: number; out: string; stdout: string; stderr: string }>;
  cleanup(): Promise<void>;
}

export async function makeProjectLinks(prefix: string): Promise<ProjectLinks> {
  const originalCwd = process.cwd();
  const base = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const project = join(base, 'project');
  const outside = join(base, 'outside');
  await mkdir(project);
  await mkdir(outside);
  let stdout: string[] = [];
  let stderr: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);

  const put = async (root: string, files: Record<string, string>): Promise<void> => {
    for (const [path, contents] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), contents);
    }
  };

  const tree = async (root: string): Promise<Record<string, string>> => {
    const found: Record<string, string> = {};
    const walk = async (folder: string): Promise<void> => {
      for (const name of (await readdir(folder)).sort()) {
        const path = join(folder, name);
        const stats = await lstat(path);
        if (stats.isSymbolicLink()) found[relative(root, path)] = `-> ${await readlink(path)}`;
        else if (stats.isDirectory()) await walk(path);
        else if (stats.isFile()) found[relative(root, path)] = await readFile(path, 'utf8');
      }
    };
    await walk(root);
    return found;
  };

  return {
    base,
    project,
    outside,
    put,
    async link(path, target) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await symlink(target, join(project, path));
    },
    tree,
    async run(folder, args) {
      // Imported here so a test file can replace a module with vi.mock before cli.ts loads.
      const { main } = await import('../../src/cli.js');
      stdout = [];
      stderr = [];
      process.chdir(folder);
      try {
        const code = await main(args);
        return { code, out: stdout.join('') + stderr.join(''), stdout: stdout.join(''), stderr: stderr.join('') };
      } finally {
        process.chdir(originalCwd);
      }
    },
    async cleanup() {
      vi.restoreAllMocks();
      process.chdir(originalCwd);
      await rm(base, { recursive: true, force: true });
    },
  };
}
