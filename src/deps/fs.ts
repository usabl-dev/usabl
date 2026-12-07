/**
 * Real FsGlob adapter for file reads and glob expansion.
 * This unit reports filesystem state only and must never infer coverage outcomes.
 * Missing files return null so callers can disclose not-covered work without guessing.
 */
import { createHash } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import { glob, lstat, open, readdir, readlink } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import type { FolderWalkOptions, FsGlob, PathKind } from '../contracts/index.js';
import { operatorText } from '../intake/config-error.js';
import { isWellFormedName, nameFromBytes, nameToBytes, printableName, REPLACEMENT_CHARACTER } from '../primitives/tree-names.js';
import { NotRegularFileError, readRegularText, type ReadRefusals } from './regular-file.js';
import { fsGlobBoundProblem, nodeGlobIgnoresCase, nodeGlobReading } from './fs-glob-reading.js';
import { trimTrailingSlashes } from '../primitives/trailing-text.js';

function asBytes(buffer: Buffer): Uint8Array {
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function isMissingFile(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const code = Reflect.get(err, 'code');
  // ENOENT is a missing path. EISDIR is a directory read: a guarded-path prefix can
  // resolve to a directory, and reading it has no file bytes to disclose. Both fail
  // closed to null so the guard treats them as absent content, never a hard crash.
  // ENOTDIR is a read below a file, such as src/App.tsx/package.json. A file holds no files, so
  // that path cannot exist: it is a missing file, the same as ENOENT. The trusted read, git
  // cat-file blob, reads such a path at a ref as missing too, so the tree and the trusted side agree.
  return code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR';
}

/**
 * A reader for one workflow file, where a folder at the path is not the same as nothing there. It
 * returns null only when the path does not exist (ENOENT, or ENOTDIR for a path below a file). Any
 * other failure, such as EISDIR for a folder or EACCES for no permission, is thrown, so the caller
 * can say the file could not be read instead of calling it missing.
 */
export function makeWorkflowReader(cwd: string = process.cwd()): (path: string) => Promise<string | null> {
  return async (path) => {
    try {
      return await readRegularText(resolve(cwd, path), { name: path });
    } catch (err) {
      const code = typeof err === 'object' && err !== null ? Reflect.get(err, 'code') : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw err;
    }
  };
}

export function makeFsGlob(
  options: {
    cwd?: string;
    platform?: NodeJS.Platform;
    // Where each read records a path it refused because it is not a regular file. The Stop hook
    // passes one, and blocks when it holds any path. See regular-file.ts.
    refusals?: ReadRefusals;
  } = {},
): FsGlob {
  const cwd = options.cwd ?? process.cwd();
  const refusals = options.refusals;
  // Node's fs.glob matches without regard to letter case on macOS and Windows. The platform is
  // injected in tests, so the rule is tested on any machine.
  const platform = options.platform ?? process.platform;
  const nocase = nodeGlobIgnoresCase(platform);
  // The path on disk for a path from the root. A path keyed from a name that is not valid UTF-8
  // holds lone surrogates (see primitives/tree-names.ts), which Node would write as U+FFFD and so
  // open another file, such as one an agent named with a real U+FFFD. Such a path is opened by its
  // bytes.
  const onDisk = (path: string): string | Buffer =>
    isWellFormedName(path) ? resolve(cwd, path) : Buffer.concat([Buffer.from(`${resolve(cwd)}${sep}`, 'utf8'), nameToBytes(path)]);
  // The names in a folder. Node lists names as text far faster than as bytes, so a folder is
  // listed as text, and again by bytes only when a name holds U+FFFD, which is what Node gives for
  // a name that is not valid UTF-8.
  const readFolderNames = async (path: string): Promise<readonly string[] | null> => {
    const folder = path === '' ? resolve(cwd) : onDisk(path);
    try {
      const names = await readdir(folder);
      if (!names.some((name) => name.includes(REPLACEMENT_CHARACTER))) {
        return Object.freeze(names);
      }
      return Object.freeze((await readdir(folder, { encoding: 'buffer' })).map((name) => nameFromBytes(name)));
    } catch (err) {
      const code = typeof err === 'object' && err !== null ? Reflect.get(err, 'code') : undefined;
      // Nothing there, or not a folder. Any other error is thrown, as pathKind does.
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw err;
    }
  };
  const namesInFlight = new Map<string, Promise<readonly string[] | null>>();
  // What a folder entry is, as kindAt reads it from lstat. The entry's type comes from the same
  // folder read, and Node looks the name up itself when the file system does not say.
  const kindOfEntry = (entry: Dirent<string> | Dirent<Buffer>): PathKind =>
    entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'folder' : entry.isFile() ? 'file' : 'other';
  // The names in a folder with their kinds. A folder whose names hold U+FFFD is read again by bytes,
  // as readFolderNames does.
  const readFolderKinds = async (path: string): Promise<ReadonlyArray<readonly [string, PathKind]> | null> => {
    const folder = path === '' ? resolve(cwd) : onDisk(path);
    try {
      const entries = await readdir(folder, { withFileTypes: true });
      if (!entries.some((entry) => entry.name.includes(REPLACEMENT_CHARACTER))) {
        return entries.map((entry) => [entry.name, kindOfEntry(entry)] as const);
      }
      const byBytes = await readdir(folder, { withFileTypes: true, encoding: 'buffer' });
      return byBytes.map((entry) => [nameFromBytes(entry.name), kindOfEntry(entry)] as const);
    } catch (err) {
      const code = typeof err === 'object' && err !== null ? Reflect.get(err, 'code') : undefined;
      // Nothing there, or not a folder. Any other error is thrown, as pathKind does.
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw err;
    }
  };
  // What is at a path, never following a link at its last part. See pathKind.
  const kindAt = async (path: string): Promise<PathKind> => {
    try {
      const found = await lstat(onDisk(path));
      if (found.isSymbolicLink()) return 'link';
      if (found.isDirectory()) return 'folder';
      return found.isFile() ? 'file' : 'other';
    } catch (err) {
      const code = typeof err === 'object' && err !== null ? Reflect.get(err, 'code') : undefined;
      // Nothing there, or a path below a file. Any other error, such as a folder usabl may not
      // open, is thrown, so a caller never reads it as nothing.
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw err;
    }
  };
  const below = (folder: string, name: string): string => (folder === '' ? name : `${folder}/${name}`);
  // One read of a folder for filesGlobCannotList. A folder that is gone reads as null. A folder the
  // walk may not read is passed over when the caller says it may, and otherwise stops the walk
  // with a message that names it and says what to do, so no caller reads it as empty.
  const readForWalk = async <T>(folder: string, options: FolderWalkOptions, read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch (err) {
      const code = typeof err === 'object' && err !== null ? Reflect.get(err, 'code') : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      if (options.passUnreadable !== undefined && (await options.passUnreadable(folder))) return null;
      const reason = typeof code === 'string' ? ` (${code})` : '';
      throw new Error(
        `usabl cannot read the folder ${operatorText(printableName(folder === '' ? '.' : folder))}${reason}, which a guarded ` +
          'entry covers, so it checked nothing. Make the folder readable, or add it to .gitignore if git should not track it.',
        { cause: err },
      );
    }
  };
  // Every path below a folder, each name read by its bytes, less `.git` folders and the folders
  // the caller does not let the walk enter. A link is listed and never followed.
  const everyPathByBytes = async (folder: string, found: string[], options: FolderWalkOptions): Promise<void> => {
    for (const name of (await readForWalk(folder, options, () => readFolderNames(folder))) ?? []) {
      if (name === '.git') continue;
      const path = below(folder, name);
      const kind = await kindAt(path);
      if (kind === 'folder') {
        if (options.enter === undefined || options.enter(path)) await everyPathByBytes(path, found, options);
      } else if (kind !== null) {
        found.push(path);
      }
    }
  };
  // The walk for filesGlobCannotList. Each folder is listed as text, which is fast, and a folder
  // whose names hold U+FFFD is listed again by bytes: each name there that is not valid UTF-8 and
  // is a folder is listed by bytes in full, and each real name that holds U+FFFD, which Node can
  // open, is walked on. The walk enters only the folders the caller lets it enter.
  const walkForUnlistable = async (folder: string, found: string[], options: FolderWalkOptions): Promise<void> => {
    const enters = (path: string): boolean => options.enter === undefined || options.enter(path);
    const entries = await readForWalk(folder, options, () =>
      readdir(folder === '' ? resolve(cwd) : onDisk(folder), { withFileTypes: true }),
    );
    if (entries === null) return;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.git' || entry.name.includes(REPLACEMENT_CHARACTER)) continue;
      const path = below(folder, entry.name);
      if (enters(path)) await walkForUnlistable(path, found, options);
    }
    if (!entries.some((entry: Dirent) => entry.name.includes(REPLACEMENT_CHARACTER))) return;
    for (const name of (await readForWalk(folder, options, () => readFolderNames(folder))) ?? []) {
      if (!name.includes(REPLACEMENT_CHARACTER) && isWellFormedName(name)) continue;
      const path = below(folder, name);
      if ((await kindAt(path)) !== 'folder' || !enters(path)) continue;
      if (isWellFormedName(name)) await walkForUnlistable(path, found, options);
      else await everyPathByBytes(path, found, options);
    }
  };

  return {
    // The same answer glob gives, for the platform this reader reads as.
    globBoundProblem: (pattern) => fsGlobBoundProblem(pattern, platform),
    async readFile(path) {
      try {
        // A pipe or a device at the path is refused without waiting, never read as an empty file.
        return await readRegularText(resolve(cwd, path), { name: path, ...(refusals === undefined ? {} : { refusals }) });
      } catch (err) {
        if (isMissingFile(err)) {
          return null;
        }
        throw err;
      }
    },
    async readBytes(path) {
      try {
        // git stores no file below a symbolic link: it reads the link itself as the entry. A
        // folder above the path that is a link, or anything that is not a folder, means no file.
        // A folder above swapped for a link after this check is followed, because O_NOFOLLOW below
        // covers only the last part of the path. The bytes read then are the bytes every consumer
        // of the path reads.
        const segments = path.split('/').filter((segment) => segment.length > 0);
        for (let i = 1; i < segments.length; i += 1) {
          const above = await lstat(onDisk(segments.slice(0, i).join('/')));
          if (!above.isDirectory()) {
            return null;
          }
        }
        const full = onDisk(path);
        const stat = await lstat(full);
        if (stat.isSymbolicLink()) {
          // The link text, as git stores it, never what the link points at.
          const target = await readlink(full, { encoding: 'buffer' });
          return { kind: 'symlink', target: asBytes(target) };
        }
        if (stat.isDirectory()) {
          return { kind: 'folder' };
        }
        if (!stat.isFile()) {
          return null;
        }
        // The file is opened without following a link and read through that one handle, so a link
        // put in its place after the check above is refused, never followed. O_NONBLOCK keeps a
        // pipe put there from holding the read open.
        const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const opened = await handle.stat();
          if (!opened.isFile()) {
            return null;
          }
          // git records a regular file as 100755 when its owner may run it, and 100644 otherwise.
          const mode = (opened.mode & 0o100) !== 0 ? '100755' : '100644';
          return { kind: 'file', mode, bytes: asBytes(await handle.readFile()) };
        } finally {
          await handle.close();
        }
      } catch (err) {
        if (isMissingFile(err)) {
          return null;
        }
        throw err;
      }
    },
    async readLocalFile(path, maxBytes) {
      try {
        // A file above the path holds nothing, so nothing is there. A link above, or anything else
        // that is not a folder, could lead out of the repository, so usabl does not read through it.
        const segments = path.split('/').filter((segment) => segment.length > 0);
        for (let i = 1; i < segments.length; i += 1) {
          const above = await lstat(resolve(cwd, segments.slice(0, i).join('/')));
          if (above.isDirectory()) {
            continue;
          }
          return above.isFile() ? { kind: 'missing' } : { kind: 'other' };
        }
        const full = resolve(cwd, path);
        // A link is never followed, wherever it points: it is not read as a file of the repository.
        if (!(await lstat(full)).isFile()) {
          return { kind: 'other' };
        }
        // Opened without following a link, so a link put in place after the check is refused.
        // O_NONBLOCK keeps a pipe put there from holding the read open. The bytes go only into the
        // hash, in fixed-size pieces, so a large file is never held in memory whole.
        const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const opened = await handle.stat();
          if (!opened.isFile()) {
            return { kind: 'other' };
          }
          // The size is checked before any byte is read. A sparse file uses no disk, so a file of any
          // size costs nothing to make, and hashing it would make every stop slow enough to time out.
          if (opened.size > maxBytes) {
            return { kind: 'other' };
          }
          const hash = createHash('sha256');
          const piece = Buffer.alloc(64 * 1024);
          let total = 0;
          for (;;) {
            const { bytesRead } = await handle.read(piece, 0, piece.length, null);
            if (bytesRead === 0) {
              break;
            }
            total += bytesRead;
            // A file that grows while it is read, or that says a smaller size than it gives, is
            // not read to its end.
            if (total > opened.size) {
              return { kind: 'other' };
            }
            hash.update(piece.subarray(0, bytesRead));
          }
          return { kind: 'file', sha256: hash.digest('hex'), size: total };
        } finally {
          await handle.close();
        }
      } catch (err) {
        const code = typeof err === 'object' && err !== null ? Reflect.get(err, 'code') : undefined;
        // Any other failure, such as no permission or a link swapped in, is something usabl could
        // not read, never nothing there.
        return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'other' };
      }
    },
    async readTextUpTo(path, maxBytes) {
      let handle;
      try {
        // O_NONBLOCK keeps a pipe at the path from holding the read open.
        handle = await open(resolve(cwd, path), constants.O_RDONLY | constants.O_NONBLOCK);
      } catch (err) {
        if (isMissingFile(err)) {
          return null;
        }
        throw err;
      }
      try {
        const opened = await handle.stat();
        if (opened.isDirectory()) {
          return null;
        }
        // A pipe opened with O_NONBLOCK and no writer reads as no bytes, which is not an empty
        // file. Anything but a regular file is refused.
        if (!opened.isFile()) {
          refusals?.add(path);
          throw new NotRegularFileError(path);
        }
        // The size is checked before any byte is read, so a huge file, or a sparse one that costs
        // nothing to make, is never read.
        if (opened.isFile() && opened.size > maxBytes) {
          return { kind: 'too-large' };
        }
        // Read in pieces and stopped one byte past the limit, so a file that grows while it is
        // read, or anything that is not a regular file, is never held whole either.
        const piece = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1));
        const pieces: Buffer[] = [];
        let total = 0;
        for (;;) {
          const { bytesRead } = await handle.read(piece, 0, piece.length, null);
          if (bytesRead === 0) {
            break;
          }
          total += bytesRead;
          if (total > maxBytes) {
            return { kind: 'too-large' };
          }
          pieces.push(Buffer.from(piece.subarray(0, bytesRead)));
        }
        return { kind: 'text', text: Buffer.concat(pieces).toString('utf8') };
      } finally {
        await handle.close();
      }
    },
    async pathKind(path) {
      return kindAt(path);
    },
    async filesGlobCannotList(folder, options = {}) {
      const found: string[] = [];
      await walkForUnlistable(trimTrailingSlashes(folder), found, options);
      return found.sort();
    },
    async folderNames(path) {
      // Calls for one folder while a read of it is in flight share that read and its frozen list,
      // so the guard's lookups for several entries list a large root folder once. A call after the
      // read ends reads the folder again.
      let read = namesInFlight.get(path);
      if (read === undefined) {
        read = readFolderNames(path).finally(() => namesInFlight.delete(path));
        namesInFlight.set(path, read);
      }
      return read;
    },
    async folderKinds(path) {
      return readFolderKinds(path);
    },
    async globUnder(folder, patterns) {
      // The folder is the walk's starting folder, so Node never parses its name. A folder that is
      // missing lists nothing.
      const under = trimTrailingSlashes(folder);
      // Node's glob takes its folder as text only, so a name that is not valid UTF-8 would list
      // another folder. It is refused, so the caller fails closed.
      if (!isWellFormedName(under)) {
        throw new Error(
          `usabl cannot list the folder ${operatorText(printableName(under))}: its name is not valid UTF-8, and this file ` +
            'reader lists a folder only by a text name.',
        );
      }
      const found = await makeFsGlob({ cwd: resolve(cwd, under), platform }).glob(patterns);
      return under === '' ? found : found.map((path) => `${under}/${path.split(sep).join('/')}`).sort();
    },
    async glob(patterns) {
      // Return files only. Node's `**` also matches directory nodes (including the
      // base directory itself), and every caller reads a globbed path as a file, so
      // a directory in the result would later crash a readFile with EISDIR. Filter
      // with Dirent file types and rebuild the cwd-relative path each match carries.
      //
      // Node tests a part that holds wildcards with a regular expression that can backtrack, so
      // a pattern is listed wide and filtered here with a matcher that does not (see
      // fs-glob-reading.ts). Syntax that matcher does not read runs unchanged inside a bound,
      // and not at all past it.
      const seen = new Set<string>();
      for (const pattern of patterns) {
        const reading = nodeGlobReading(pattern, { nocase, windows: platform === 'win32' });
        if (reading.kind === 'past-bound') {
          continue;
        }
        const listings =
          reading.kind === 'unchanged' ? [{ patterns: [pattern], base: '', matches: null }] : reading.listings;
        for (const listing of listings) {
          const base = resolve(cwd, listing.base);
          for await (const entry of glob(listing.patterns, { cwd, withFileTypes: true })) {
            if (entry.isDirectory()) {
              continue;
            }
            const found = resolve(entry.parentPath, entry.name);
            if (listing.matches !== null && !listing.matches(relative(base, found).split(sep).join('/'))) {
              continue;
            }
            seen.add(relative(cwd, found));
          }
        }
      }
      return [...seen].sort();
    },
  };
}
