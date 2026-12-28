/**
 * Whether a file usabl writes sits behind a symbolic link.
 *
 * usabl writes some files whole, as real files in real folders: the receipt and the one-use bypass, the
 * drafts of usabl init, and the reports of the two usabl verify commands. When a link is in the place of
 * one, what it leads to may not be a file usabl wrote, whether git tracks it or not and whether it is in
 * the project or not. So the Stop hook uses no receipt and no bypass through a link, and init and verify
 * replace no file through one (resolveRealFileInsideProject in install/project-files.ts). Each of them
 * asks here, so they all judge the same links. The saved session has its own rule in session.ts.
 */
import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * The first part of a path below a folder that is a symbolic link, such as .usabl for
 * .usabl/receipt.json, or null when no part is. Where the folder itself is does not matter. The path
 * is a fixed one with forward slashes. A lookup that fails for another reason than a missing part is
 * thrown.
 */
export async function symbolicLinkAt(root: string, path: string): Promise<string | null> {
  const parts = path.split('/');
  for (let count = 1; count <= parts.length; count += 1) {
    const part = parts.slice(0, count).join('/');
    let found;
    try {
      found = await lstat(resolve(root, part));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    if (found.isSymbolicLink()) return part;
    // Nothing sits below a path that is not a folder.
    if (!found.isDirectory()) return null;
  }
  return null;
}

/**
 * Whether anything is at a path, through the links above it. A link at the path itself counts, also
 * one that leads nowhere. It looks up the name and never opens the file. A lookup that fails is no.
 */
export async function entryAt(root: string, path: string): Promise<boolean> {
  try {
    await lstat(resolve(root, path));
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether usabl can keep files in a folder: it is a real folder, or nothing is there yet. A file or a
 * link at the path is no, and so is a lookup that fails.
 */
export async function realFolderOrNothingAt(root: string, path: string): Promise<boolean> {
  try {
    return (await lstat(resolve(root, path))).isDirectory();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
