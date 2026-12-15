/**
 * Local trust guard utilities for policy-sensitive files and directories.
 * This unit expands guard scope and reports drift only.
 * It must never mint a verdict or hide unguarded policy edits.
 */
import { createHash } from 'node:crypto';
import type { Deps, FolderWalkOptions, FsGlob, GitReader, HistoryReader, PathKind, StoredEntry, TreeEntry, UsablConfig } from '../contracts/index.js';
import { holdsNodeGlobSyntax } from '../deps/fs-glob-reading.js';
import { CHECKOUT_START_NAME, EMPTY_SUBMODULES_NAME, SPARSE_STATE_NAME } from '../deps/worktree.js';
import { operatorText } from '../intake/config-error.js';
import { braceRangeIn, countBraceExpansions, expandBraces, globMatcher, UNSUPPORTED_GLOB_CHARACTERS } from '../primitives/match-glob.js';
import { foldName, nameToBytes, printableName, REPLACEMENT_CHARACTER } from '../primitives/tree-names.js';
import { checkoutDrift, startReadingMatchesGit } from './checkout-drift.js';
import { globStates, stateAt, type GlobState } from './glob-states.js';
import { HISTORY_HEAD_NAME, historyKept, readHistoryHead } from './history-pin.js';

type GuardReaders = Pick<Deps, 'fs' | 'git'>;

const CONFIG_PATH = 'usabl.config.json';
const ALWAYS_GUARDED = [
  CONFIG_PATH,
  '.usabl-evidence.json',
  '.usabl-waivers.json',
  'usabl.docs.json',
  'usabl.routes.json',
];

export type SessionPins = Record<string, string>;
type GuardConfigSource = Pick<UsablConfig, 'guardedPaths' | 'requirements'>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/*
 * How the guard compares a guarded path.
 *
 * At a ref, a path is its tree entry: the mode and the object id from one `git ls-tree` listing
 * per ref. Two entries are equal when the mode and the id are equal, so no file content is read,
 * and a file that is not valid UTF-8, an executable bit, and a file swapped for a symbolic link
 * with the same text are all changes. On the working tree, a path is what git would store from it:
 * the file's bytes and mode, or a link's text. Its blob id is computed from those bytes, as
 * `git hash-object` does, and compared with the trusted id.
 *
 * A guarded symbolic link is compared by its link text and by what it resolves to inside the
 * repository, because every reader of a guarded file reads through the link. See resolveLink.
 */
const REGULAR_FILE_MODE = /^100[0-7]{3}$/;
const SYMLINK_MODE = '120000';

/** The most links the guard follows from a guarded link, the guarded link itself included. */
export const MAX_GUARDED_LINKS = 8;

/**
 * The most parts the guard looks up to follow one guarded link (resolveLink), or to walk one
 * entry's literal part at one ref (walkLiteralPart). MAX_GUARDED_LINKS bounds how many links are
 * followed, and MAX_FOLDED_PATHS how many paths the walk follows at once, but each link sends the
 * lookup back to the root with the link's text, so a few links with long texts could still make it
 * look up a great many parts, each with its own git listing. Past this, the lookup stops and the
 * link, or the entry's literal part, reads as unresolved, which compares as changed.
 */
export const MAX_WALK_STEPS = 128;

// git's blob id for the bytes, with the hash of the id it is compared with: SHA-1 for an id of 40
// hex characters, SHA-256 for 64. Null for any other id, which then equals nothing.
function blobIdLike(bytes: Uint8Array, like: string): string | null {
  const algorithm = like.length === 40 ? 'sha1' : like.length === 64 ? 'sha256' : null;
  if (algorithm === null) {
    return null;
  }
  return createHash(algorithm).update(`blob ${String(bytes.byteLength)}\0`).update(bytes).digest('hex');
}

function decodeText(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
}

/** One step of a link walk: a link with its text, a folder, or anything else, which ends the walk. */
type LinkStep<T> = { kind: 'link'; text: string } | { kind: 'folder'; value: T } | { kind: 'leaf'; value: T };

// A link's text joined to the folder the link is in, as path segments from the repository root.
// Null for text that names no path in the repository: an absolute path, or one whose `..` leaves
// the root. The folder's own segments are real folders, so a `..` may climb them. A `..` after a
// name taken from the text is null too: the file system follows that name first, and when it is
// a link, `name/..` is the folder above where the link leads, not the folder that holds the name.
// The text alone cannot say which, so the link reads as unresolved, which compares as changed.
function joinLinkText(folder: readonly string[], text: string): string[] | null {
  if (text.length === 0 || text.startsWith('/')) {
    return null;
  }
  const segments = [...folder];
  let fromText = 0;
  for (const part of text.split('/')) {
    if (part === '' || part === '.') {
      continue;
    }
    if (part === '..') {
      if (fromText > 0 || segments.pop() === undefined) {
        return null;
      }
      continue;
    }
    segments.push(part);
    fromText += 1;
  }
  return segments;
}

/**
 * What a guarded link at `linkPath` with `text` resolves to, inside the repository: the path and
 * the step there. Each folder on the way is looked up too, so a link in the middle of the path is
 * followed as the file system follows it. At most MAX_GUARDED_LINKS links are followed, the
 * guarded one included, and at most MAX_WALK_STEPS paths are looked up. Null when the link resolves
 * outside the repository, loops, passes either limit, or names nothing, and the guard then reads
 * the link as changed. The repository root is not a path the guard compares, so a link to it is
 * null too.
 */
async function resolveLink<T>(
  linkPath: string,
  text: string,
  lookup: (path: string) => Promise<LinkStep<T> | null>,
): Promise<{ path: string; step: LinkStep<T> } | null> {
  let followed = 1;
  let looked = 0;
  let segments = joinLinkText(linkPath.split('/').slice(0, -1), text);
  while (segments !== null && segments.length > 0) {
    let next: string[] | null = null;
    for (let i = 0; i < segments.length; i += 1) {
      if (looked >= MAX_WALK_STEPS) {
        return null;
      }
      looked += 1;
      const path = segments.slice(0, i + 1).join('/');
      const step = await lookup(path);
      const last = i === segments.length - 1;
      if (step === null) {
        return null;
      }
      if (step.kind === 'link') {
        if (followed >= MAX_GUARDED_LINKS) {
          return null;
        }
        followed += 1;
        const joined = joinLinkText(segments.slice(0, i), step.text);
        next = joined === null ? null : [...joined, ...segments.slice(i + 1)];
        break;
      }
      if (last) {
        return { path, step };
      }
      if (step.kind === 'leaf') {
        // A file or a submodule holds no path below it.
        return null;
      }
    }
    segments = next;
  }
  return null;
}

/**
 * The part of a git reader the guard compares refs with: the tree entry listing. Every text the
 * guard reads at a ref, a link's text or the config, comes from the listing itself, read by the
 * id the listing gave, so the text and the id are always from the same tree.
 */
type EntryReader = Pick<GitReader, 'listEntries'>;

// A link's text as its listing read it. A link listed without its text has no text the guard can
// trust, so it reads as empty text, which resolves to nothing and compares as changed.
function linkTextOf(entry: TreeEntry): string {
  return entry.text ?? '';
}

// A lookup of one path at a ref for resolveLink.
function refLookup(git: EntryReader, ref: string): (path: string) => Promise<LinkStep<TreeEntry> | null> {
  return async (path) => {
    const entry = (await git.listEntries(ref, [path], { recursive: false, text: 'links' })).get(path);
    if (entry === undefined) {
      return null;
    }
    if (entry.mode === SYMLINK_MODE) {
      return { kind: 'link', text: linkTextOf(entry) };
    }
    return entry.type === 'tree' ? { kind: 'folder', value: entry } : { kind: 'leaf', value: entry };
  };
}

type WorkingFile = { mode: string; bytes: Uint8Array };

// A lookup of one path on the working tree for resolveLink.
function workingLookup(readBytes: (path: string) => Promise<StoredEntry | null>): (path: string) => Promise<LinkStep<WorkingFile | null> | null> {
  return async (path) => {
    const entry = await readBytes(path);
    if (entry === null) {
      return null;
    }
    if (entry.kind === 'symlink') {
      return { kind: 'link', text: decodeText(entry.target) };
    }
    return entry.kind === 'folder' ? { kind: 'folder', value: null } : { kind: 'leaf', value: entry };
  };
}

/**
 * What a path at a ref stores, as text that is equal for two paths exactly when they store the
 * same thing: nothing, or the mode and the id, and for a link also the path it resolves to and
 * the mode and id there. `resolved` is false for a link that does not resolve, which compares as
 * changed even against itself. The session pins hash this same text. The entry comes from a
 * listing asked for link text, so a link's text is the one its id names.
 */
async function refIdentity(
  git: EntryReader,
  ref: string,
  path: string,
  entry: TreeEntry | null,
): Promise<{ text: string; resolved: boolean }> {
  if (entry === null) {
    return { text: JSON.stringify(['absent']), resolved: true };
  }
  if (entry.mode !== SYMLINK_MODE) {
    return { text: JSON.stringify([entry.mode, entry.id]), resolved: true };
  }
  const target = await resolveLink(path, linkTextOf(entry), refLookup(git, ref));
  if (target === null || target.step.kind === 'link') {
    return { text: JSON.stringify([entry.mode, entry.id, 'unresolved']), resolved: false };
  }
  return {
    text: JSON.stringify([entry.mode, entry.id, target.path, target.step.value.mode, target.step.value.id]),
    resolved: true,
  };
}

/** The reads the local guard compares with, and git's core.fileMode. */
interface LocalReads {
  git: EntryReader;
  readBytes: (path: string) => Promise<StoredEntry | null>;
  trustedRef: string;
  tracksMode: boolean;
}

// A working tree file against a trusted entry. With core.fileMode false, git ignores the executable
// bit on disk and keeps the mode it recorded for a regular file, so the guard compares the bytes
// only, and a file system with no executable bit does not read every guarded file as changed.
function sameFile(reads: LocalReads, file: WorkingFile, trusted: TreeEntry): boolean {
  if (!REGULAR_FILE_MODE.test(trusted.mode)) {
    return false;
  }
  if (reads.tracksMode && file.mode !== trusted.mode) {
    return false;
  }
  return blobIdLike(file.bytes, trusted.id) === trusted.id;
}

/**
 * A working tree path against its trusted entry. A folder on disk is nothing, as git stores no
 * folder. A link is equal only when its text is equal and both sides resolve, inside the
 * repository, to the same path holding the same file. A link to a folder compares as changed: the
 * folder's content cannot be compared without reading all of it.
 */
async function sameLocal(reads: LocalReads, path: string, working: StoredEntry | null, trusted: TreeEntry | null): Promise<boolean> {
  const onDisk = working?.kind === 'folder' ? null : working;
  if (onDisk === null || trusted === null) {
    return onDisk === null && trusted === null;
  }
  if (onDisk.kind === 'file') {
    return sameFile(reads, onDisk, trusted);
  }
  if (trusted.mode !== SYMLINK_MODE || blobIdLike(onDisk.target, trusted.id) !== trusted.id) {
    return false;
  }
  // The link texts are equal, so both sides resolve the same text.
  const text = decodeText(onDisk.target);
  const [local, atRef] = await Promise.all([
    resolveLink(path, text, workingLookup(reads.readBytes)),
    resolveLink(path, text, refLookup(reads.git, reads.trustedRef)),
  ]);
  if (local === null || atRef === null || local.path !== atRef.path) {
    return false;
  }
  if (local.step.kind !== 'leaf' || atRef.step.kind !== 'leaf' || local.step.value === null) {
    return false;
  }
  return sameFile(reads, local.step.value, atRef.step.value);
}

/**
 * A reader of guarded paths at refs, for the CI policy check. The tree entry read is required, so
 * every guarded path is compared by mode and id. There is no text compare to fall back to: text
 * reads two byte sequences that are not valid UTF-8, and a link and a file with the same text, as
 * the same.
 */
type RefReader = EntryReader;

function parseGuardConfigBytes(raw: string): GuardConfigSource | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return null;
    }

    const guardedRaw = parsed['guardedPaths'];
    const guardedPaths: string[] = [];
    if (guardedRaw !== undefined) {
      if (!Array.isArray(guardedRaw)) {
        return null;
      }
      for (const entry of guardedRaw) {
        if (typeof entry !== 'string') {
          return null;
        }
        guardedPaths.push(entry);
      }
    }

    const requirementsRaw = parsed['requirements'];
    if (requirementsRaw !== undefined && typeof requirementsRaw !== 'string') {
      return null;
    }

    if (requirementsRaw === undefined) {
      return { guardedPaths };
    }
    return { guardedPaths, requirements: requirementsRaw };
  } catch {
    return null;
  }
}

/**
 * The guard always includes core policy ledgers even if guardedPaths is empty.
 * `usabl.routes.json` is load-bearing because it controls the app scan targets, and
 * `usabl.docs.json` is equally load-bearing because it controls the docs scan surface.
 */
export function buildGuardedSet(config: GuardConfigSource): string[] {
  const guarded = new Set<string>(ALWAYS_GUARDED);
  if (config.requirements !== undefined) {
    guarded.add(config.requirements);
  }
  for (const path of config.guardedPaths) {
    guarded.add(path);
  }
  return [...guarded].sort();
}

// A guardedPaths entry with a glob character. Config load accepts only `*`, `**`, and brace
// groups, so these two characters are the only ones that make an entry a pattern.
const GLOB_CHARACTERS = /[*{]/;

// Why the matcher cannot evaluate an entry the way Node's glob does, or null when it can.
function unmatchableForm(path: string): string | null {
  const character = UNSUPPORTED_GLOB_CHARACTERS.find((candidate) => path.includes(candidate));
  if (character !== undefined) {
    return `it uses "${character}", which the guard cannot match`;
  }
  if (path.includes('{') && countBraceExpansions(path) === null) {
    return 'it uses a nested or unbalanced brace';
  }
  const range = braceRangeIn(path);
  if (range !== null) {
    return `it uses the brace range ${range}, which the guard cannot match`;
  }
  return null;
}

// A segment the matcher reads as a pattern, or one it cannot evaluate.
const PATTERN_SEGMENT = /[*{}[\]()?\\]/;

/**
 * Whether the guard reads a segment as a pattern. Config load uses this same test, so it refuses
 * every `..` the guard would read as following a wildcard.
 */
export function isPatternSegment(segment: string): boolean {
  return PATTERN_SEGMENT.test(segment);
}

// The literal folder above the first segment that is a pattern. The empty string is the whole tree.
function literalFolder(segments: string[]): string {
  const first = segments.findIndex((segment) => PATTERN_SEGMENT.test(segment));
  return (first === -1 ? segments : segments.slice(0, first)).join('/');
}

/** One reading of an entry. An entry with a brace group has one reading for each expansion. */
export interface GuardedEntry {
  // The entry as written.
  text: string;
  // The canonical form, or the folder an entry read wide guards. The empty string is the whole tree.
  path: string;
  glob: boolean;
  // Why the entry is read wide, as the folder above what the matcher cannot evaluate, or null.
  readWide: string | null;
}

/**
 * How the guard reads an entry. A brace group is expanded first, as Node's glob does, and each
 * expansion is read on its own, so a `.` or `..` inside a brace alternative is read as the path it
 * names once the braces are gone. A literal entry, such as the requirements folder, is a path: no
 * glob rule applies to it, and braces in it are part of its name.
 *
 * Each form is read in canonical form, the form git prints a path in: no leading `./`, no repeated
 * or trailing `/`, and no `.` segment. A `..` segment takes away the segment before it, as git does
 * with a pathspec. `.` alone is the whole tree, written as the empty string. Every step below reads
 * this form and never the raw entry text, because git output never holds `./` or `//`, and an
 * entry compared as written would match nothing.
 *
 * This never throws because of what an entry says, and never guards less because it cannot read
 * one. A form the matcher cannot evaluate (a brace range, `?`, `[ ]`, `( )`, `\`, or a bad brace)
 * is read wide: it guards the literal folder above the first segment the matcher cannot evaluate.
 * A form with no such folder guards the whole tree: one that starts with `/`, one with a `..` that
 * leaves the root, and one with a `..` anywhere after a wildcard, which can climb above any folder.
 * An entry with more than MAX_BRACE_EXPANSIONS expansions is read wide too, as the literal folder
 * above its first brace group, and is never expanded. Config load refuses these forms, but the
 * guard also reads a trusted ref's config, which config load never checked.
 */
export function readGuardedEntry(entry: string, literal = false): GuardedEntry[] {
  if (literal || !entry.includes('{')) {
    return [readForm(entry, entry, literal, false)];
  }
  // The count comes first, because the expansions of a short entry can exhaust memory.
  const count = countBraceExpansions(entry);
  if (count !== null && count > MAX_BRACE_EXPANSIONS) {
    return [readPastCap(entry)];
  }
  const expansions = count === null ? null : expandBraces(entry);
  if (expansions === null) {
    // A bad brace has no expansion. The form check names it, and the entry is read wide.
    return [readForm(entry, entry, false, true)];
  }
  return expansions.map((form) => readForm(entry, form, false, true));
}

/**
 * The most brace expansions the guard reads one by one for a single entry. The local guard lists
 * the working tree once for each expansion. At 256 a check took about 0.4 seconds on an idle
 * machine and up to 1.5 seconds on a loaded one; at 65,536 it took about 31 seconds, long enough
 * for a Stop hook to time out and let the stop through. The time depends on the machine.
 */
export const MAX_BRACE_EXPANSIONS = 256;

// Whether an expansion of the text can hold a `..`. Two dots end up side by side only when they
// are written together, or when the text between them is all left out. That text then starts and
// ends with brace syntax, so one dot comes right before a brace or comma and one right after.
function canJoinDots(text: string): boolean {
  return text.includes('..') || (/\.[{,}]/.test(text) && /[{,}]\./.test(text));
}

/**
 * An entry past the cap, read as the literal folder above its first brace group. Every expansion
 * starts with the text before that group, so the folder holds every path the entry names, unless
 * an expansion can climb out of it with a `..`. Then, and when there is no such folder, the entry
 * guards the whole tree.
 */
function readPastCap(entry: string): GuardedEntry {
  // Where the segment that holds the first brace group starts. Text before it is the same in every
  // expansion; text from it on can join into a `..` segment.
  const start = entry.slice(0, entry.indexOf('{')).lastIndexOf('/') + 1;
  const folder = canJoinDots(entry.slice(start))
    ? ''
    : literalFolder(readForm(entry, entry.slice(0, start), false, false).path.split('/'));
  return {
    text: entry,
    path: folder,
    glob: false,
    readWide: `its brace groups expand to more than ${String(MAX_BRACE_EXPANSIONS)} paths, more than the guard reads one by one`,
  };
}

// One form of an entry, in canonical form. A form that came from a brace group is a glob reading
// even when the expansion holds no glob character, as it was before the braces were expanded.
function readForm(entry: string, form: string, literal: boolean, braced: boolean): GuardedEntry {
  const wide = (path: string, reason: string): GuardedEntry => ({ text: entry, path, glob: false, readWide: reason });
  if (form.startsWith('/')) {
    return wide('', 'it starts with /, so it names no path from the repository root');
  }
  const segments: string[] = [];
  let afterPattern = false;
  for (const segment of form.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      // A wildcard can stand for any number of folders, so a later `..` can climb to any folder.
      if (afterPattern) {
        return wide('', 'a .. segment follows a wildcard, so it can name a path anywhere in the repository');
      }
      if (segments.pop() === undefined) {
        return wide('', 'a .. segment leaves the repository root');
      }
      continue;
    }
    if (!literal && PATTERN_SEGMENT.test(segment)) {
      afterPattern = true;
    }
    segments.push(segment);
  }
  const path = segments.join('/');
  if (literal) {
    return { text: entry, path, glob: false, readWide: null };
  }
  // An empty brace alternative, as in `{,}`, can leave nothing: the whole tree, which the entry
  // does not say. It is read wide, so the entry is named.
  if (braced && path === '') {
    return wide('', 'one of its brace expansions names the repository root');
  }
  const problem = unmatchableForm(path);
  if (problem !== null) {
    return wide(literalFolder(segments), problem);
  }
  return { text: entry, path, glob: braced || GLOB_CHARACTERS.test(path), readWide: null };
}

/**
 * The sentence that names an entry the guard read wide and says how to write it. The entry comes
 * from a config file, so it is scrubbed and capped before it is printed.
 */
export function readWideNotice(entry: GuardedEntry): string {
  const scope = entry.path === '' ? 'the whole repository' : `the folder ${operatorText(entry.path)}/`;
  return (
    `usabl read the guardedPaths entry "${operatorText(entry.text)}" as ${scope}, because ${entry.readWide ?? ''}, ` +
    'so a change anywhere there needs a code owner approval. Write the entry as a path from the repository root ' +
    'that uses only *, **, and {a,b} groups, and list the alternatives of a range with commas, such as {1,2,3}.'
  );
}

/**
 * How the guard reads every entry of a config: the always-guarded ledgers and the requirements
 * folder as literal paths, and each guardedPaths entry as written. The requirements value names a
 * folder, and the requirements loader accepts any folder name, so no glob rule applies to it. A
 * text that is both a literal path and a guardedPaths entry is read both ways, and the guard
 * guards what either reading matches.
 */
export function readGuardedEntries(config: GuardConfigSource): GuardedEntry[] {
  const literal = new Set<string>(ALWAYS_GUARDED);
  if (config.requirements !== undefined) {
    literal.add(config.requirements);
  }
  const listed = new Set(config.guardedPaths);
  return buildGuardedSet(config).flatMap((entry) => {
    const readings = [
      ...(literal.has(entry) ? readGuardedEntry(entry, true) : []),
      ...(listed.has(entry) ? readGuardedEntry(entry) : []),
    ];
    // A plain path reads the same both ways. Keep each reading once.
    const seen = new Set<string>();
    return readings.filter((reading) => {
      const key = JSON.stringify([reading.path, reading.glob, reading.readWide]);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  });
}

// The folder a git listing must cover to find every file an entry can match: the entry itself
// when it is a literal path, or the literal segments before its first glob segment. A brace
// expansion with no glob segment left is listed as itself. An empty result is the whole tree.
function listingPrefix(entry: GuardedEntry): string {
  const segments = entry.path.split('/');
  const first = entry.glob ? segments.findIndex((segment) => GLOB_CHARACTERS.test(segment)) : -1;
  return first === -1 ? entry.path : segments.slice(0, first).join('/');
}

/**
 * The one matcher for a guardedPaths entry, used on the working tree and on every ref, by the
 * local guard and by the CI policy check. A literal entry matches itself and every file under it,
 * as a folder, and the whole tree matches every file. A glob entry matches the files the glob
 * matches and every file under a folder it matches, with Node's dot rule.
 */
function guardedEntryMatcher(entry: GuardedEntry): (path: string) => boolean {
  if (entry.path === '') {
    return () => true;
  }
  const exact = entry.path;
  const under = exact + '/';
  if (!entry.glob) {
    return (path) => path === exact || path.startsWith(under);
  }
  const matchesFile = globMatcher(exact, { dot: false });
  const matchesBeneath = globMatcher(exact + '/**', { dot: false });
  return (path) => path === exact || path.startsWith(under) || matchesFile(path) || matchesBeneath(path);
}

/**
 * The files the entries match among the listed paths. A literal entry that matches nothing is
 * kept as its own path, in canonical form, so a guarded file absent everywhere is still compared.
 * A glob entry is never kept as a path: no file has that name. The whole tree is never kept either:
 * git show reads the root as a folder listing, not as a file.
 */
function selectGuarded(entries: GuardedEntry[], listed: Iterable<string>, alsoByEntry: string[][] = []): string[] {
  const paths = [...new Set(listed)];
  const selected = new Set<string>();
  entries.forEach((entry, index) => {
    const matches = guardedEntryMatcher(entry);
    let found = false;
    for (const path of paths) {
      if (matches(path)) {
        selected.add(path);
        found = true;
      }
    }
    for (const path of alsoByEntry[index] ?? []) {
      selected.add(path);
      found = true;
    }
    if (!found && !entry.glob && entry.path !== '') {
      selected.add(entry.path);
    }
  });
  return [...selected].sort();
}

function listingPrefixes(entries: GuardedEntry[]): string[] {
  return [...new Set(entries.map(listingPrefix))].sort();
}

// fs.glob patterns for one entry. fs.glob returns files only, so a folder entry expands to the
// files beneath it and a file entry matches itself.
function workingTreeGlobs(entry: GuardedEntry): string[] {
  return entry.path === '' ? ['**'] : [entry.path, entry.path + '/**'];
}

// The dot names under an entry that guards every file under its path: a literal entry and a wide
// reading. The matcher and the git listings take dot-named files there, but fs.glob skips a dot
// name under `**` unless the pattern names one. A glob reading keeps Node's dot rule, so it has
// none. Under a file the patterns match nothing.
function workingTreeDotGlobs(entry: GuardedEntry): string[] {
  if (entry.glob && entry.readWide === null) {
    return [];
  }
  const under = entry.path === '' ? '' : entry.path + '/';
  return [under + '**/.*', under + '**/.*/**'];
}

// Git never tracks a path with a `.git` segment, so such a path is git's own data and never
// guarded content. The dot listing would otherwise list every file in `.git/`.
function trackablePaths(paths: string[]): string[] {
  return paths.filter((path) => !path.split('/').includes('.git'));
}

// Every file under a folder, listed from the folder itself: the plain names, and the dot-named
// files and the files in dot-named folders, which fs.glob skips under `**` unless a pattern names
// a dot.
const EVERY_FILE_UNDER = ['**', '**/.*', '**/.*/**'];

// What is at a path without following a link at its last part: the reader's own look when it has
// one, or else its byte read, which says the same of a folder, a link, and a file. Null when the
// reader has neither.
function kindReader(fs: FsGlob): ((path: string) => Promise<PathKind>) | null {
  const pathKind = fs.pathKind;
  if (pathKind !== undefined) {
    return (path) => pathKind.call(fs, path);
  }
  const readBytes = fs.readBytes;
  if (readBytes !== undefined) {
    return async (path) => {
      const found = await readBytes.call(fs, path);
      return found === null ? null : found.kind === 'symlink' ? 'link' : found.kind;
    };
  }
  return null;
}

// The first part of the path, from the root, that is there and is not a real folder: a link, a
// file, or anything else. Each part is looked up on its own, so a link is never followed and the
// file system resolves each name as it opens it. Null when every part is a folder, or when a part
// is not there, since nothing is then below it.
async function firstNonFolder(kindOf: (path: string) => Promise<PathKind>, path: string): Promise<string | null> {
  const parts = path.split('/');
  for (let end = 1; end <= parts.length; end += 1) {
    const above = parts.slice(0, end).join('/');
    const kind = await kindOf(above);
    if (kind === null) {
      return null;
    }
    if (kind !== 'folder') {
      return above;
    }
  }
  return null;
}

/**
 * What the working tree holds at a literal entry, with its name read as plain text. Node's glob
 * has no escape, so a name such as `reqs[1]` put into a pattern lists `reqs1`, and a name past the
 * glob reading bound lists nothing. So the files under the entry are listed with the entry as the
 * walk's start, less git's own data below it.
 *
 * The entry's path is also looked up one part at a time, from the root, the way the file system
 * opens it, so a volume that ignores case finds a link named `POLICY` for the entry `policy`. The
 * first part that is a link, a file, or anything but a real folder is listed by its own name: the
 * entry itself when it is a file or a link, or a folder above it that is now a link or a file. A
 * path below a link reads as nothing on both sides, so without that part the guard would compare
 * nothing there.
 *
 * Each part is also matched against the names in its folder with case and accent forms folded
 * (foldedWorkingParts), so on a file system that keeps case a link `POLICY`, or a folder `Policy`
 * and every file under it, is listed for the entry `policy` too. A checkout that ignores case opens
 * those for the entry, and the CI policy check finds them in the tree the same way. This lists
 * each folder on the path once per entry, by its names only.
 *
 * Null when the reader cannot list a folder that way, or cannot look a path up, and the name holds
 * no glob syntax: the patterns then read the name as written. When the name does hold glob syntax,
 * no pattern can name it, so this throws rather than list another folder. A guard that throws
 * blocks the stop.
 */
async function literalEntryFiles(fs: FsGlob, path: string, walk: FolderWalkOptions = {}): Promise<string[] | null> {
  const globUnder = fs.globUnder;
  const kindOf = kindReader(fs);
  if (globUnder === undefined || kindOf === null) {
    if (holdsNodeGlobSyntax(path)) {
      throw new Error(
        `usabl cannot list the guarded path ${operatorText(path)} on the working tree: its name holds characters a ` +
          'glob reads as a pattern, and this file reader lists files only with patterns.',
      );
    }
    return null;
  }
  const [under, notFolder, folded, missed] = await Promise.all([
    globUnder.call(fs, path, EVERY_FILE_UNDER),
    firstNonFolder(kindOf, path),
    foldedWorkingParts(fs, path),
    filesGlobMissed(fs, path, walk),
  ]);
  // A folder whose name folds to the entry's is listed the same way, by its own name.
  const twins = await filesUnderFolders(fs, folded.twins, () => walk);
  return [
    ...new Set([...(notFolder === null ? [] : [notFolder]), ...filesBelow(path, under), ...missed, ...folded.above, ...twins]),
  ].sort();
}

// The files below a folder that Node's glob cannot list, because a folder on the way has a name
// that is not valid UTF-8, by their bytes (filesGlobCannotList). Node lists nothing below such a
// folder and gives no error, so a new file there read as no change. The walk goes where `walk`
// lets it (walkFor). A folder there that the reader may not read, and that git does not ignore,
// throws, and a guard that throws blocks the stop. Nothing when the reader has no such listing.
async function filesGlobMissed(fs: FsGlob, folder: string, walk: FolderWalkOptions): Promise<string[]> {
  const list = fs.filesGlobCannotList;
  return list === undefined ? [] : list.call(fs, folder, walk);
}

/**
 * Where the walk for folders Node's glob cannot open goes for one entry. A literal entry, the
 * whole tree, and a pattern with `**` can match a file at any depth, so the walk enters every
 * folder. Any other pattern matches a file only as deep as it has parts, or below a folder the
 * pattern itself matches, so the walk enters a folder only above that depth or when the entry
 * matches it. That keeps a folder no file the entry matches can be in, such as a database's data
 * folder next to `*.json`, out of the walk. A folder it may not read is passed over only when git
 * ignores it: git never carries a file there, and usabl cannot read one there either.
 */
function walkFor(git: GitReader, entry: GuardedEntry): FolderWalkOptions {
  const ignores = git.ignores;
  const passUnreadable = ignores === undefined ? {} : { passUnreadable: (path: string) => ignores.call(git, path) };
  const parts = entry.path.split('/');
  if (!entry.glob || entry.path === '' || parts.some((part) => part.includes('**'))) {
    return passUnreadable;
  }
  const matches = guardedEntryMatcher(entry);
  return { ...passUnreadable, enter: (path) => path.split('/').length < parts.length || matches(path) };
}

// The files a listing from a folder found below it. Only the part below the folder is checked for
// `.git`, so an entry inside such a folder still lists its plain files, as its patterns did. Node
// lists the walk's start as `<path>/` when it is not a folder; the lookup by part finds it instead.
function filesBelow(folder: string, found: string[]): string[] {
  const prefix = folder + '/';
  return found.filter(
    (path) => path.startsWith(prefix) && path.length > prefix.length && !path.slice(prefix.length).split('/').includes('.git'),
  );
}

// Every file under each folder, each listed from the folder itself, as a literal entry is. The
// walk for folders Node's glob cannot open goes where `walk` gives for each folder.
async function filesUnderFolders(
  fs: FsGlob,
  folders: readonly string[],
  walk: (folder: string) => FolderWalkOptions,
): Promise<string[]> {
  const globUnder = fs.globUnder;
  if (folders.length === 0 || globUnder === undefined) {
    return [];
  }
  const listed = await Promise.all(
    folders.map(async (folder) => [
      ...filesBelow(folder, await globUnder.call(fs, folder, EVERY_FILE_UNDER)),
      ...(await filesGlobMissed(fs, folder, walk(folder))),
    ]),
  );
  return listed.flat();
}

/**
 * The most paths one lookup by folded names follows at a time. A repository that holds `a` and
 * `A` at every part of a path doubles the paths at each part, so a crafted tree could make the
 * lookup list a great many folders. Past this, the lookup throws: a guard that throws blocks the
 * stop, and the CI policy check stops with an error. The CI side uses the same bound.
 */
export const MAX_FOLDED_PATHS = 64;

function tooManyFoldedPaths(path: string): Error {
  return new Error(
    `usabl cannot look up the guarded path ${operatorText(printableName(path))}: more than ${String(MAX_FOLDED_PATHS)} paths ` +
      'in the repository have names that differ from it only in letter case or in the form of an accent, so usabl ' +
      'checked nothing. Rename those folders so each path is written one way.',
  );
}

// Each folder listing's names by folded key, built once per listing. The file reader hands one
// frozen list to every lookup that asks while it reads the folder, so several entries under a
// large folder fold its names once. A new read is a new list and so a new index.
const foldIndexes = new WeakMap<readonly string[], Map<string, string[]>>();

function namesFoldingTo(names: readonly string[], key: string): string[] {
  let index = foldIndexes.get(names);
  if (index === undefined) {
    index = new Map();
    for (const name of names) {
      const folded = foldName(name);
      const same = index.get(folded);
      if (same === undefined) index.set(folded, [name]);
      else same.push(name);
    }
    for (const same of index.values()) same.sort();
    foldIndexes.set(names, index);
  }
  return index.get(key) ?? [];
}

/**
 * The working tree side of the lookup by folded names. The path is looked up one part at a time
 * from the root, and at each part every name in the folder that folds to the part (foldName) is
 * taken, so a file system that keeps case finds `POLICY` and `Policy` for `policy`, as a checkout
 * that ignores case would open them, and as the CI policy check finds them in a tree. A link, a
 * file, or anything but a real folder on the way is listed by its own name in `above`; nothing
 * below it is looked up, as a path below a link reads as nothing. `twins` are the real folders the
 * whole path folds to, other than the path itself. A name that is not valid UTF-8 is listed by its
 * bytes. Nothing when the reader cannot list a folder.
 */
async function foldedWorkingParts(fs: FsGlob, path: string): Promise<{ above: string[]; twins: string[] }> {
  const folderNames = fs.folderNames;
  const kindOf = kindReader(fs);
  if (folderNames === undefined || kindOf === null || path === '') {
    return { above: [], twins: [] };
  }
  const above = new Set<string>();
  let level = [''];
  for (const part of path.split('/')) {
    const key = foldName(part);
    const next: string[] = [];
    for (const folder of level) {
      const names = namesFoldingTo((await folderNames.call(fs, folder)) ?? [], key);
      for (const name of names) {
        const named = folder === '' ? name : `${folder}/${name}`;
        // Looked up without following a link, as firstNonFolder does. A name gone since the
        // listing has nothing below it.
        const kind = await kindOf(named);
        if (kind === null) continue;
        if (kind === 'folder') next.push(named);
        else above.add(named);
      }
    }
    if (next.length > MAX_FOLDED_PATHS) {
      throw tooManyFoldedPaths(path);
    }
    level = next.sort();
  }
  return { above: [...above].sort(), twins: level.filter((folder) => folder !== path) };
}

/**
 * The paths a working tree listing found, with each name that Node decoded to U+FFFD replaced by
 * the names on disk it stands for. Node's glob gives a name that is not valid UTF-8 as text, with
 * U+FFFD for each bad byte, which opens no file, or another file such as one an agent named with a
 * real U+FFFD. Each folder on such a path is listed by bytes, and every name whose lossy text is the
 * one found is taken, keyed as the git listings key it. The path as found is kept too.
 */
async function exactWorkingNames(fs: FsGlob, paths: string[]): Promise<string[]> {
  const folderNames = fs.folderNames;
  if (folderNames === undefined || !paths.some((path) => path.includes(REPLACEMENT_CHARACTER))) {
    return paths;
  }
  const exact = new Set(paths);
  for (const path of paths.filter((candidate) => candidate.includes(REPLACEMENT_CHARACTER))) {
    let level = [''];
    for (const part of path.split('/')) {
      const next: string[] = [];
      for (const folder of level) {
        const join = (name: string): string => (folder === '' ? name : `${folder}/${name}`);
        if (!part.includes(REPLACEMENT_CHARACTER)) {
          next.push(join(part));
          continue;
        }
        for (const name of (await folderNames.call(fs, folder)) ?? []) {
          if (nameToBytes(name).toString('utf8') === part) next.push(join(name));
        }
      }
      if (next.length > MAX_FOLDED_PATHS) {
        throw tooManyFoldedPaths(path);
      }
      level = next.sort();
    }
    for (const found of level) exact.add(found);
  }
  return [...exact].sort();
}

/**
 * What the working tree holds at the literal part of a glob entry, the folders before its first
 * wildcard: the first part on the way that is a link, a file, or anything but a real folder, by
 * its exact name and by every name that folds to it, and the files under each real folder whose
 * name folds to the literal part, as the entry matches them. Without this, a link put above the
 * literal part redirected every file the entry matches, and each read as nothing below the link.
 */
async function globEntryParts(fs: FsGlob, entry: GuardedEntry, walk: FolderWalkOptions): Promise<string[]> {
  const prefix = listingPrefix(entry);
  if (prefix === '') {
    return [];
  }
  const kindOf = kindReader(fs);
  const [notFolder, folded] = await Promise.all([
    kindOf === null ? Promise.resolve(null) : firstNonFolder(kindOf, prefix),
    foldedWorkingParts(fs, prefix),
  ]);
  const matches = guardedEntryMatcher(entry);
  // A file under a folder that folds to the literal part is matched as the same file under the
  // literal part, and listed by its own path. The walk enters a folder in the twin when it would
  // enter the same folder under the literal part.
  const enter = walk.enter;
  const twinWalk = (twin: string): FolderWalkOptions =>
    enter === undefined ? walk : { ...walk, enter: (path) => enter(prefix + path.slice(twin.length)) };
  const twins = (
    await Promise.all(
      folded.twins.map(async (twin) =>
        (await filesUnderFolders(fs, [twin], twinWalk)).filter((path) => matches(prefix + path.slice(twin.length))),
      ),
    )
  ).flat();
  return [...(notFolder === null ? [] : [notFolder]), ...folded.above, ...twins];
}

// What fs.glob finds for one entry. A literal entry is listed by its name. Any other entry gets the
// plain listing as found, as before, joined with the dot listing less git's own data, and the
// lookup of its literal part. Listing more can only report more.
async function workingTreeFiles(deps: GuardReaders, entry: GuardedEntry): Promise<string[]> {
  const walk = walkFor(deps.git, entry);
  if (!entry.glob && entry.path !== '') {
    const byName = await literalEntryFiles(deps.fs, entry.path, walk);
    if (byName !== null) {
      return exactWorkingNames(deps.fs, byName);
    }
  }
  const dotGlobs = workingTreeDotGlobs(entry);
  const [plain, dots, parts, missed] = await Promise.all([
    deps.fs.glob(workingTreeGlobs(entry)),
    dotGlobs.length === 0 ? Promise.resolve([]) : deps.fs.glob(dotGlobs),
    entry.glob ? globEntryParts(deps.fs, entry, walk) : Promise.resolve([]),
    filesGlobMissed(deps.fs, listingPrefix(entry), walk),
  ]);
  // A file below a folder Node's glob cannot open is taken when the entry matches it.
  const matches = guardedEntryMatcher(entry);
  const matched = missed.filter((path) => matches(path));
  return exactWorkingNames(deps.fs, [...new Set([...plain, ...trackablePaths(dots), ...parts, ...matched])].sort());
}

/**
 * Guarded entries are expanded from what git and the file system hold: the files the matcher
 * selects from the listings at the trusted ref and at HEAD (each listed once, with -z), joined with
 * what fs.glob finds for each entry on the working tree. The HEAD listing holds a file deleted
 * locally, and fs.glob holds a new file no commit has, so neither can hide. The fs.glob result is
 * kept as found, so the guard never lists less than it did before the matcher.
 */
export async function expandGuardedSet(
  deps: Deps,
  guardedPaths: string[],
  trustedRef = 'HEAD',
): Promise<string[]> {
  return expandEntries(
    deps,
    guardedPaths.flatMap((entry) => readGuardedEntry(entry)),
    trustedRef,
  );
}

/**
 * The guarded files for a config, with the requirements folder read as a path. Receipts, pins, the
 * debt history, and the local guard all expand through this, so each reads every entry the same way.
 */
export async function expandConfigGuardedSet(
  deps: GuardReaders,
  config: GuardConfigSource,
  trustedRef = 'HEAD',
): Promise<string[]> {
  return expandEntries(deps, readGuardedEntries(config), trustedRef);
}

async function expandEntries(deps: GuardReaders, entries: GuardedEntry[], trustedRef: string): Promise<string[]> {
  const prefixes = listingPrefixes(entries);
  const refs = trustedRef === 'HEAD' ? ['HEAD'] : [trustedRef, 'HEAD'];
  const [refListings, workingByEntry] = await Promise.all([
    Promise.all(refs.map((ref) => deps.git.lsFilesUnder(ref, prefixes))),
    Promise.all(entries.map((entry) => workingTreeFiles(deps, entry))),
  ]);
  return selectGuarded(entries, refListings.flat(), workingByEntry);
}

/**
 * The same expansion as expandEntries, from tree entry listings instead of name listings, so one
 * listing per ref gives both the guarded paths and what each ref stores at them.
 */
async function expandWithListings(
  deps: GuardReaders,
  entries: GuardedEntry[],
  refs: readonly string[],
): Promise<{ paths: string[]; listings: Map<string, Map<string, TreeEntry>>; pass: PassScope }> {
  const prefixes = listingPrefixes(entries);
  const unique = [...new Set(refs)];
  // Each prefix is listed with names folded, so the listing also holds every folder at the ref
  // whose name differs from the prefix only in case or accent form, and the files under it.
  const [refListings, workingByEntry] = await Promise.all([
    Promise.all(unique.map((ref) => deps.git.listEntries(ref, prefixes, { recursive: true, text: 'links', fold: true }))),
    Promise.all(entries.map((entry) => workingTreeFiles(deps, entry))),
  ]);
  const listed = [...new Set(refListings.flatMap((listing) => [...listing.keys()]))].sort();
  // A file a ref holds in such a folder is guarded when the entry matches it under the entry's own
  // spelling, as the working tree lookup takes it, so a file the ref holds and the working tree
  // lacks is compared, and its deletion is reported.
  const alsoByEntry = entries.map((entry, index) => [...(workingByEntry[index] ?? []), ...foldedTwinFiles(entry, listed)]);
  const selected = selectGuarded(entries, listed, alsoByEntry);
  // Links inside the glob part of each entry, at each ref and on the working tree.
  // The walk also starts at each folder whose name folds to the entry's literal part, at a ref or on
  // the working tree, as the CI check starts at each folder its lookup of the literal part finds.
  const refSides = unique.map((ref, index) => new RefPassSide(deps.git, ref, refListings[index] ?? new Map(), prefixes));
  const rootsByEntry = await Promise.all(entries.map((entry) => foldedTwinFolders(deps.fs, entry, listed)));
  const pass = await passScope(entries, refSides, workingPassSide(deps), new Set(selected), rootsByEntry);
  const paths = withPassPaths(selected, pass);
  // The working tree lookup adds paths outside every listed prefix: a link or a file above an
  // entry, and the files of a folder whose name differs from the entry's only in case or accent
  // form, which the folded listing above already holds. Each is looked up at each ref by its exact
  // path, so it is compared with what that ref stores there, as any other guarded file is, and an
  // unchanged one is no change. A link found only that way, above an entry, is left out: the local
  // guard reports a link above an entry on every check anyway, since it resolves to a folder, and
  // leaving it out keeps the guard from following its chain at the ref. It then reads as absent
  // there, which compares as changed, as before.
  // The walk of links inside the glob part lists every folder it reads at each ref, so the paths it
  // adds are read from those listings instead.
  const outside = selected.filter((path) => !isUnder(path, prefixes));
  const exact =
    outside.length === 0
      ? unique.map(() => new Map<string, TreeEntry>())
      : await Promise.all(unique.map((ref) => deps.git.listEntries(ref, outside, { recursive: false, text: 'links' })));
  const notLinks = (listing: Map<string, TreeEntry> | undefined): Array<[string, TreeEntry]> =>
    [...(listing ?? new Map<string, TreeEntry>())].filter(([, entry]) => entry.mode !== SYMLINK_MODE);
  const listings = new Map(
    unique.map((ref, index) => [
      ref,
      new Map([
        ...(refListings[index] ?? new Map<string, TreeEntry>()),
        ...(refSides[index]?.entries ?? new Map<string, TreeEntry>()),
        ...notLinks(exact[index]),
      ]),
    ]),
  );
  return { paths, listings, pass };
}

// The listed paths under a folder whose name differs from the entry's literal part only in case or
// accent form, that the entry matches when that folder is spelled as the literal part. The literal
// part's own spelling is left to the matcher.
function foldedTwinFiles(entry: GuardedEntry, listed: readonly string[]): string[] {
  const prefix = listingPrefix(entry);
  if (prefix === '') {
    return [];
  }
  const depth = prefix.split('/').length;
  const key = foldName(prefix);
  const matches = guardedEntryMatcher(entry);
  const found: string[] = [];
  for (const path of listed) {
    const parts = path.split('/');
    if (parts.length < depth) continue;
    const head = parts.slice(0, depth).join('/');
    if (head === prefix || foldName(head) !== key) continue;
    if (matches([prefix, ...parts.slice(depth)].join('/'))) found.push(path);
  }
  return found;
}

/*
 * Links inside the glob part of an entry.
 *
 * The matcher selects a link by its own path, and git stores nothing below a link. So for the entry
 * `policies/**\/*.json`, the link `policies/sub` (whose name does not end in `.json`) was never
 * selected, and a pull request that added `policies/sub -> ../evil` with a weaker `evil/p.json`
 * changed what `policies/sub/p.json` reads with no approval. Now, at each ref and on the working
 * tree, every link and submodule below the entry's listing prefix that the pattern could pass
 * through is selected by its own path: a pass link. A pass link is compared by its text and by
 * where it leads: the path, and whether a folder, a file, or a submodule at a commit is there
 * (passIdentity). A link to a folder is followed: each path there is selected when the entry
 * matches it under the link's path, and compared by its own path, as any guarded file is. A link
 * in that folder is read the same way, up to MAX_GUARDED_LINKS links in a row; past that, it reads
 * as changed. A link whose own path matches the entry keeps the guard's handling of a guarded link.
 *
 * Each folder the walk lists is listed at every ref and on the working tree, so a file one side
 * holds and the other lacks is compared. On the working tree, the walk skips a folder or a name
 * git ignores and does not track, so the links of an installed package folder are not changes.
 */

const SUBMODULE_MODE = '160000';

/** What a side holds at a path below a folder the walk lists. Folders are not listed. */
type PassItem = { kind: 'link'; text: string } | { kind: 'submodule' } | { kind: 'other' };

/** A real folder whose paths the entry matches as if they were below another path. */
interface PassMount {
  real: string;
  virtual: string;
  state: GlobState;
  links: number;
  // Whether the real folder was reached by following a link one part at a time, so every part of
  // it is a real folder.
  resolved: boolean;
}

function passItemOf(entry: TreeEntry): PassItem {
  if (entry.mode === SYMLINK_MODE) return { kind: 'link', text: linkTextOf(entry) };
  return entry.mode === SUBMODULE_MODE ? { kind: 'submodule' } : { kind: 'other' };
}

function joinPath(folder: string, rest: string): string {
  return folder === '' ? rest : rest === '' ? folder : `${folder}/${rest}`;
}

// Code unit order, as every listing here is sorted.
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * How many file system reads the guard runs at once for many paths. Each answer is kept at its
 * path's place in the list, so no result depends on which read ends first, and the bound keeps the
 * open files well under the usual limit.
 */
const READS_AT_ONCE = 32;

async function eachInGroups<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += READS_AT_ONCE) {
    results.push(...(await Promise.all(items.slice(start, start + READS_AT_ONCE).map(read))));
  }
  return results;
}

/**
 * How many folders the walk lists in one check behind the links it follows, over every entry, at
 * the refs and on the working tree together. A folder counts once for each state of an entry's
 * pattern it is listed in. Folders under an entry's literal part that no followed link leads to do
 * not count: the guard reads that tree for the entry anyway, so a repository with no link inside a
 * glob part never reaches the bound, whatever its size. Past it, the walk stops, and the entry
 * reads as changed, so a code owner must approve. One folder listed costs about 15 microseconds in
 * CI, so the bound keeps the walk behind links to a few seconds.
 */
export const MAX_PASS_FOLDERS = 200_000;

/** The folders the walk has listed in one check, against MAX_PASS_FOLDERS. */
class PassBudget {
  private listed = 0;

  /** Counts `count` more folders. False when that passes the bound; every later call is false too. */
  take(count: number): boolean {
    if (this.listed + count > MAX_PASS_FOLDERS) {
      this.listed = MAX_PASS_FOLDERS + 1;
      return false;
    }
    this.listed += count;
    return true;
  }
}

/** One side the walk reads: a ref, or the working tree. */
interface PassSide {
  /** Where a link leads on this side: a folder or not, or null when it does not resolve. */
  leadsTo(path: string, text: string): Promise<{ path: string; folder: boolean } | null>;
  /** Reads ahead what the links of one step will look up, so that is one read, not one per link. */
  prepare(links: ReadonlyArray<readonly [string, string]>): Promise<void>;
}

/**
 * A ref for the walk. It starts from the recursive listing the guard already holds for the listing
 * prefixes, and lists each other folder once. Every link it follows looks each part up once for the
 * life of the check, and the parts the links of one step need are read in one listing.
 */
class RefPassSide implements PassSide {
  readonly entries = new Map<string, TreeEntry>();
  // The folders listed in full at this ref, and whether a path is below one, kept per path.
  private readonly folders = new Set<string>();
  private readonly underListed = new Map<string, boolean>();
  // The names in each folder this ref holds, from what it has listed: the entry there, or null for a
  // folder. Built when the walk first asks, so a check with no glob entry does not build it.
  private tree: Map<string, Map<string, TreeEntry | null>> | null = null;
  private readonly sortedNames = new Map<string, Array<readonly [string, TreeEntry | null]>>();
  // Every link and submodule this ref has listed, sorted by path.
  private passItems: Array<readonly [string, PassItem]> | null = null;
  private readonly parts = new Map<string, TreeEntry | null>();
  private readonly resolved = new Map<string, { path: string; step: LinkStep<TreeEntry> } | null>();

  constructor(
    private readonly reader: EntryReader,
    readonly ref: string,
    listed: ReadonlyMap<string, TreeEntry>,
    folders: readonly string[],
  ) {
    for (const [path, entry] of listed) this.entries.set(path, entry);
    for (const folder of folders) this.folders.add(folder);
  }

  /** Whether the path is a folder this ref listed in full, or below one. */
  isListed(path: string): boolean {
    const known = this.underListed.get(path);
    if (known !== undefined) return known;
    const slash = path.lastIndexOf('/');
    const listed = this.folders.has('') || this.folders.has(path) || (path !== '' && this.isListed(slash < 0 ? '' : path.slice(0, slash)));
    this.underListed.set(path, listed);
    return listed;
  }

  /**
   * Lists the folders this ref has not listed yet, in one listing. The listing reads a folder below
   * another one in the same call once, as part of the folder above it.
   */
  async list(folders: readonly string[]): Promise<void> {
    const missing = [...new Set(folders)].filter((folder) => !this.isListed(folder)).sort(byCodeUnit);
    if (missing.length === 0) return;
    for (const [path, entry] of await this.reader.listEntries(this.ref, missing, { recursive: true, text: 'links' })) {
      this.entries.set(path, entry);
      if (this.tree !== null) addToTree(this.tree, path, entry);
    }
    for (const folder of missing) this.folders.add(folder);
    this.underListed.clear();
    this.sortedNames.clear();
    this.passItems = null;
  }

  private names(): Map<string, Map<string, TreeEntry | null>> {
    if (this.tree === null) {
      const tree = new Map<string, Map<string, TreeEntry | null>>();
      for (const [path, entry] of this.entries) addToTree(tree, path, entry);
      this.tree = tree;
    }
    return this.tree;
  }

  /** The names this ref holds in a folder it has listed, sorted, each with its entry or null for a folder. */
  children(folder: string): ReadonlyArray<readonly [string, TreeEntry | null]> {
    if (!this.isListed(folder)) return [];
    let sorted = this.sortedNames.get(folder);
    if (sorted === undefined) {
      sorted = [...(this.names().get(folder) ?? new Map<string, TreeEntry | null>())].sort(([a], [b]) => byCodeUnit(a, b));
      this.sortedNames.set(folder, sorted);
    }
    return sorted;
  }

  /** Each link and submodule this ref holds below a folder it has listed, sorted by path. */
  passItemsBelow(folder: string): Array<readonly [string, PassItem]> {
    if (!this.isListed(folder)) return [];
    this.passItems ??= [...this.entries]
      .filter(([, entry]) => entry.mode === SYMLINK_MODE || entry.mode === SUBMODULE_MODE)
      .map(([path, entry]) => [path, passItemOf(entry)] as const)
      .sort(([a], [b]) => byCodeUnit(a, b));
    return this.passItems.filter(([path]) => folder === '' || path.startsWith(`${folder}/`));
  }

  /** Whether this ref holds the path, as a folder or as an entry, in what it has listed. */
  holds(path: string): boolean {
    return this.entries.has(path) || this.names().has(path);
  }

  async prepare(links: ReadonlyArray<readonly [string, string]>): Promise<void> {
    const wanted = new Set<string>();
    for (const [path, text] of links) {
      const segments = joinLinkText(path.split('/').slice(0, -1), text) ?? [];
      for (let end = 1; end <= segments.length; end += 1) wanted.add(segments.slice(0, end).join('/'));
    }
    const ask = [...wanted].filter((path) => !this.parts.has(path)).sort();
    if (ask.length === 0) return;
    const found = await this.reader.listEntries(this.ref, ask, { recursive: false, text: 'links' });
    for (const path of ask) this.parts.set(path, found.get(path) ?? null);
  }

  private readonly lookup = async (path: string): Promise<LinkStep<TreeEntry> | null> => {
    let entry = this.parts.get(path);
    if (entry === undefined) {
      entry = (await this.reader.listEntries(this.ref, [path], { recursive: false, text: 'links' })).get(path) ?? null;
      this.parts.set(path, entry);
    }
    if (entry === null) return null;
    if (entry.mode === SYMLINK_MODE) return { kind: 'link', text: linkTextOf(entry) };
    return entry.type === 'tree' ? { kind: 'folder', value: entry } : { kind: 'leaf', value: entry };
  };

  /** Where the link at the path leads at this ref, as resolveLink follows it. */
  async resolution(path: string, text: string): Promise<{ path: string; step: LinkStep<TreeEntry> } | null> {
    if (!this.resolved.has(path)) this.resolved.set(path, await resolveLink(path, text, this.lookup));
    return this.resolved.get(path) ?? null;
  }

  async leadsTo(path: string, text: string): Promise<{ path: string; folder: boolean } | null> {
    const target = await this.resolution(path, text);
    return target === null || target.step.kind === 'link' ? null : { path: target.path, folder: target.step.kind === 'folder' };
  }
}

// Adds a listed path to the names of its folder, and each folder above it to the names of its own
// folder, up to the first folder already there. A folder's entry from a listing reads as a folder.
function addToTree(tree: Map<string, Map<string, TreeEntry | null>>, path: string, entry: TreeEntry): void {
  let child = path;
  let value: TreeEntry | null = entry.type === 'tree' ? null : entry;
  for (;;) {
    const slash = child.lastIndexOf('/');
    const folder = slash < 0 ? '' : child.slice(0, slash);
    const name = child.slice(slash + 1);
    let names = tree.get(folder);
    const known = names !== undefined;
    if (names === undefined) {
      names = new Map();
      tree.set(folder, names);
    }
    if (value !== null || !names.has(name)) names.set(name, value);
    if (known || folder === '') return;
    child = folder;
    value = null;
  }
}

/**
 * The working tree for the walk. Each folder is listed by name and each name looked up without
 * following a link, so a link is found and never entered. Each folder is read once for the life of
 * the check, whatever entry or link reaches it. A folder or a name that no ref holds there is
 * skipped when git ignores it; the walk asks in one batch for each step down, so a pnpm
 * `node_modules` folder costs one question.
 */
class WorkingPassSide implements PassSide {
  private readonly resolved = new Map<string, { path: string; step: LinkStep<null> } | null>();
  // Each read is kept as it is started, so two walks that reach a folder at once share one read.
  private readonly typedReads = new Map<string, Promise<ReadonlyArray<readonly [string, PathKind]>>>();
  private readonly nameReads = new Map<string, Promise<readonly string[]>>();
  private readonly kindReads = new Map<string, Promise<PathKind>>();
  private readonly textReads = new Map<string, Promise<string>>();

  constructor(
    private readonly folderNames: (path: string) => Promise<readonly string[] | null>,
    private readonly folderKinds: ((path: string) => Promise<ReadonlyArray<readonly [string, PathKind]> | null>) | null,
    private readonly kindOf: (path: string) => Promise<PathKind>,
    private readonly readBytes: (path: string) => Promise<StoredEntry | null>,
    private readonly git: GitReader,
  ) {}

  /**
   * Whether the walk lists the mount's folder here. It starts only at a real folder, with no link
   * above it: a link above an entry is the literal part's lookup. A followed link's target needs no
   * check, since it was resolved one part at a time through every link on the way.
   */
  async startsAt(mount: PassMount): Promise<boolean> {
    if (mount.resolved || mount.real === '') return true;
    return (await firstNonFolder(this.kindOf, mount.real)) === null && (await this.kindOf(mount.real)) === 'folder';
  }

  /**
   * The names in a folder that `wanted` keeps, sorted, each with what it is: from one typed read of
   * the folder when the reader has one, or else a look up of each name, never following a link.
   */
  async kindsIn(folder: string, wanted: (name: string) => boolean): Promise<Array<readonly [string, PathKind]>> {
    if (this.folderKinds !== null) {
      return (await this.typedRead(folder)).filter(([name]) => wanted(name));
    }
    const names = (await this.nameRead(folder)).filter(wanted);
    const kinds = await eachInGroups(names, (name) => this.kindRead(joinPath(folder, name)));
    return names.map((name, index) => [name, kinds[index] ?? null] as const);
  }

  private typedRead(folder: string): Promise<ReadonlyArray<readonly [string, PathKind]>> {
    const folderKinds = this.folderKinds;
    let read = this.typedReads.get(folder);
    if (read === undefined && folderKinds !== null) {
      read = folderKinds(folder).then((kinds) => [...(kinds ?? [])].sort(([a], [b]) => byCodeUnit(a, b)));
      this.typedReads.set(folder, read);
    }
    return read ?? Promise.resolve([]);
  }

  private nameRead(folder: string): Promise<readonly string[]> {
    let read = this.nameReads.get(folder);
    if (read === undefined) {
      read = this.folderNames(folder).then((names) => [...(names ?? [])].sort(byCodeUnit));
      this.nameReads.set(folder, read);
    }
    return read;
  }

  private kindRead(path: string): Promise<PathKind> {
    let read = this.kindReads.get(path);
    if (read === undefined) {
      read = this.kindOf(path);
      this.kindReads.set(path, read);
    }
    return read;
  }

  // The paths git ignores among these: one question for all of them when the reader can, or one
  // each. A reader that cannot ask ignores nothing, so every path counts.
  async ignoredAmong(paths: readonly string[]): Promise<Set<string>> {
    if (paths.length === 0) return new Set();
    const many = this.git.ignoredAmong;
    if (many !== undefined) return many.call(this.git, paths);
    const one = this.git.ignores;
    if (one === undefined) return new Set();
    const ignored = new Set<string>();
    for (const path of paths) {
      if (await one.call(this.git, path)) ignored.add(path);
    }
    return ignored;
  }

  // What the walk read at each link it found. The guard compares that same read, so the link's text
  // and where it leads come from one read.
  private readonly linkReads = new Map<string, StoredEntry | null>();

  /** The walk's read of a link it found, or undefined when it found none at the path. */
  readOf(path: string): StoredEntry | null | undefined {
    return this.linkReads.get(path);
  }

  // A link's text as git would store it, read once for the life of the check. A link gone or changed
  // since the listing reads as empty text, which resolves to nothing, so it compares as changed.
  linkText(path: string): Promise<string> {
    let read = this.textReads.get(path);
    if (read === undefined) {
      read = this.readBytes(path).then((entry) => {
        this.linkReads.set(path, entry);
        return entry?.kind === 'symlink' ? decodeText(entry.target) : '';
      });
      this.textReads.set(path, read);
    }
    return read;
  }

  async prepare(): Promise<void> {}

  // Each path a link's walk looks up is looked up once for the life of the check, so links that lead
  // through the same folders look each folder up once. Only what is there counts, never a file's
  // bytes: nothing is below a file. resolveLink looks up each part only after every part above it
  // read as a real folder, so the look up follows no link above the path.
  private readonly parts = new Map<string, Promise<LinkStep<null> | null>>();
  private readonly lookup = (path: string): Promise<LinkStep<null> | null> => {
    let step = this.parts.get(path);
    if (step === undefined) {
      step = this.stepAt(path);
      this.parts.set(path, step);
    }
    return step;
  };

  private async stepAt(path: string): Promise<LinkStep<null> | null> {
    const kind = await this.kindOf(path);
    if (kind === null) return null;
    if (kind === 'folder') return { kind: 'folder', value: null };
    if (kind !== 'link') return { kind: 'leaf', value: null };
    const entry = await this.readBytes(path);
    return entry?.kind === 'symlink' ? { kind: 'link', text: decodeText(entry.target) } : null;
  }

  /** Where the link at the path leads on the working tree, as resolveLink follows it. */
  async resolution(path: string, text: string): Promise<{ path: string; step: LinkStep<null> } | null> {
    if (!this.resolved.has(path)) this.resolved.set(path, await resolveLink(path, text, this.lookup));
    return this.resolved.get(path) ?? null;
  }

  async leadsTo(path: string, text: string): Promise<{ path: string; folder: boolean } | null> {
    const target = await this.resolution(path, text);
    return target === null || target.step.kind === 'link' ? null : { path: target.path, folder: target.step.kind === 'folder' };
  }
}

/** What the walk found for one entry, by real path. */
interface PassWalk {
  // Pass links and submodules: selected below the prefix, where the pattern could pass through.
  links: string[];
  // Paths in a folder a pass link leads to that the entry matches under the link's path.
  files: string[];
  // Pass links past MAX_GUARDED_LINKS in a row, which read as changed.
  unresolved: string[];
  // Whether the walk passed MAX_PASS_FOLDERS and stopped.
  stopped: boolean;
}

/** A folder the walk lists, as a real path, the path the entry reads it at, and the sides that hold it. */
interface PassNode {
  key: string;
  folder: string;
  virtual: string;
  state: GlobState;
  mount: PassMount;
  refs: boolean;
  working: boolean;
}

/** A link the walk found, to follow at the side that holds it once the step's listing is done. */
interface PassFollow {
  mount: PassMount;
  path: string;
  text: string;
  virtual: string;
  state: GlobState;
}

/**
 * The walk for one glob entry, at every side in step. It starts at the entry's listing prefix, and
 * at each folder a link above the entry leads to (`roots`, from the CI lookup of the literal part).
 * Each round lists the folders the links of the round before lead to, one level of folders at a
 * time for all of them together, at every ref and on the working tree, and then follows the links
 * found there. A folder is listed once at each side for each state of the pattern it is reached in,
 * whatever link or path reaches it, so links that lead into the same folders cost one listing, and
 * a loop ends. What the walk finds in a folder depends only on that state: the entry matches a path
 * below it, or can match below it, by the state alone (see glob-states.ts). A round lists folders
 * reached through fewer links first, so a folder is listed with the fewest links in a row.
 */
async function walkGlobPart(
  entry: GuardedEntry,
  refSides: readonly RefPassSide[],
  working: WorkingPassSide | null,
  roots: readonly string[],
  budget: PassBudget,
): Promise<PassWalk> {
  const links = new Set<string>();
  const files = new Set<string>();
  const unresolved = new Set<string>();
  let stopped = false;
  const done = (): PassWalk => ({ links: [...links].sort(), files: [...files].sort(), unresolved: [...unresolved].sort(), stopped });
  if (!entry.glob || entry.readWide !== null) {
    return done();
  }
  const states = globStates(entry.path);
  // Each path is matched once, though every side may list it.
  const matcher = guardedEntryMatcher(entry);
  const matchedPaths = new Map<string, boolean>();
  const matches = (path: string): boolean => {
    let matched = matchedPaths.get(path);
    if (matched === undefined) {
      matched = matcher(path);
      matchedPaths.set(path, matched);
    }
    return matched;
  };
  const prefix = listingPrefix(entry);
  const start = stateAt(states, prefix);
  const seen = new Set<string>();
  // The state's key holds no space, so the first space ends it.
  const keyOf = (real: string, state: GlobState): string => `${states.key(state)} ${real}`;
  // The sides at which each folder has been listed, in each state.
  const listedAt = new Map<string, { refs: boolean; working: boolean }>();
  let level: PassMount[] = [];
  for (const [real, linksAbove] of [[prefix, 0] as const, ...roots.map((root) => [root, 1] as const)]) {
    const key = keyOf(real, start);
    if (seen.has(key)) continue;
    seen.add(key);
    level.push({ real, virtual: prefix, state: start, links: linksAbove, resolved: false });
  }
  const sides: PassSide[] = [...refSides, ...(working === null ? [] : [working])];
  const workingIndex = refSides.length;
  while (level.length > 0) {
    for (const side of refSides) await side.list(level.map((mount) => mount.real));
    const startsAt = working === null ? [] : await eachInGroups(level, (mount) => working.startsAt(mount));
    const toFollow: PassFollow[][] = sides.map(() => []);
    // A path the entry can match at or below. Below the prefix itself, the guard's own listing
    // already selects every file the entry matches, so only links and submodules count there.
    const found = (sideIndex: number, mount: PassMount, path: string, virtual: string, state: GlobState, item: PassItem): void => {
      if (item.kind === 'other' && mount.links === 0) return;
      const matched = matches(virtual);
      if (mount.links > 0 && matched) files.add(path);
      if (item.kind === 'other' || matched) return;
      links.add(path);
      if (item.kind === 'link') toFollow[sideIndex]?.push({ mount, path, text: item.text, virtual, state });
    };
    // Under the prefix itself, a ref's own listing names every link and submodule there, so the
    // walk reads them from it instead of listing each folder at the ref. The working tree has no
    // such listing, so it is walked folder by folder.
    for (const mount of level) {
      if (mount.links !== 0) continue;
      for (const [sideIndex, side] of refSides.entries()) {
        for (const [path, item] of side.passItemsBelow(mount.real)) {
          let state = mount.state;
          for (const name of (mount.real === '' ? path : path.slice(mount.real.length + 1)).split('/')) {
            state = states.step(state, name);
          }
          if (states.canMatchBelow(state)) found(sideIndex, mount, path, path, state, item);
        }
      }
    }
    let nodes: PassNode[] = level.map((mount, index) => ({
      key: keyOf(mount.real, mount.state),
      folder: mount.real,
      virtual: mount.virtual,
      state: mount.state,
      mount,
      refs: mount.links !== 0,
      working: startsAt[index] === true,
    }));
    while (nodes.length > 0) {
      // Each folder is listed at a side once in each state.
      const fresh: PassNode[] = [];
      for (const node of nodes) {
        const before = listedAt.get(node.key);
        const refs = node.refs && before?.refs !== true;
        const atWorking = node.working && before?.working !== true;
        if (!refs && !atWorking) continue;
        listedAt.set(node.key, { refs: refs || before?.refs === true, working: atWorking || before?.working === true });
        fresh.push({ ...node, refs, working: atWorking });
      }
      if (fresh.length === 0) break;
      // Only folders a followed link leads to count against the bound.
      const behindLinks = fresh.filter((node) => node.mount.resolved).length;
      if (behindLinks > 0 && !budget.take(behindLinks)) {
        stopped = true;
        return done();
      }
      // The folders of the next level, by real path and state. The first node to reach one gives
      // its path under the entry; any other gives the same state, so the same answers.
      const below = new Map<string, PassNode>();
      const reach = (node: PassNode, name: string, state: GlobState, at: 'refs' | 'working'): void => {
        const folder = joinPath(node.folder, name);
        const key = keyOf(folder, state);
        const known = below.get(key);
        if (known !== undefined) {
          known[at] = true;
          return;
        }
        below.set(key, {
          key,
          folder,
          virtual: joinPath(node.virtual, name),
          state,
          mount: node.mount,
          refs: at === 'refs',
          working: at === 'working',
        });
      };
      for (const [sideIndex, side] of refSides.entries()) {
        for (const node of fresh) {
          if (!node.refs) continue;
          for (const [name, item] of side.children(node.folder)) {
            const state = states.step(node.state, name);
            if (!states.canMatchBelow(state)) continue;
            if (item === null) reach(node, name, state, 'refs');
            else found(sideIndex, node.mount, joinPath(node.folder, name), joinPath(node.virtual, name), state, passItemOf(item));
          }
        }
      }
      if (working !== null) {
        const atWorking = fresh.filter((node) => node.working);
        const listed = await eachInGroups(atWorking, (node) =>
          working.kindsIn(node.folder, (name) => name !== '.git' && states.canMatchBelow(states.step(node.state, name))),
        );
        const folders: Array<{ node: PassNode; name: string; path: string }> = [];
        const wanted: Array<{ node: PassNode; name: string; path: string; kind: PathKind }> = [];
        for (const [index, node] of atWorking.entries()) {
          for (const [name, kind] of listed[index] ?? []) {
            const path = joinPath(node.folder, name);
            if (kind === 'folder') folders.push({ node, name, path });
            // Below the listing prefix itself, only links are wanted: the guard's own listing has the files.
            else if (kind !== null && (kind === 'link' || node.mount.links > 0)) wanted.push({ node, name, path, kind });
          }
        }
        // One question to git for the whole level, about the paths no ref holds.
        const ask = [...new Set([...folders, ...wanted].map(({ path }) => path))].filter(
          (path) => !refSides.some((side) => side.holds(path)),
        );
        const ignored = await working.ignoredAmong(ask.sort(byCodeUnit));
        const kept = wanted.filter(({ path }) => !ignored.has(path));
        const texts = await eachInGroups(kept, ({ path, kind }) => (kind === 'link' ? working.linkText(path) : Promise.resolve(null)));
        for (const [index, { node, name }] of kept.entries()) {
          const text = texts[index] ?? null;
          const item: PassItem = text === null ? { kind: 'other' } : { kind: 'link', text };
          found(workingIndex, node.mount, joinPath(node.folder, name), joinPath(node.virtual, name), states.step(node.state, name), item);
        }
        for (const { node, name, path } of folders) {
          if (!ignored.has(path)) reach(node, name, states.step(node.state, name), 'working');
        }
      }
      nodes = [...below].sort(([a], [b]) => byCodeUnit(a, b)).map(([, node]) => node);
    }
    const next: PassMount[] = [];
    for (const [sideIndex, side] of sides.entries()) {
      const following = toFollow[sideIndex] ?? [];
      await side.prepare(following.map(({ path, text }) => [path, text] as const));
      const targets = await eachInGroups(following, ({ path, text }) => side.leadsTo(path, text));
      for (const [index, { mount, path, virtual, state }] of following.entries()) {
        const target = targets[index] ?? null;
        if (target === null || !target.folder) continue;
        if (mount.links >= MAX_GUARDED_LINKS) {
          unresolved.add(path);
          continue;
        }
        const key = keyOf(target.path, state);
        if (seen.has(key)) continue;
        seen.add(key);
        next.push({ real: target.path, virtual, state, links: mount.links + 1, resolved: true });
      }
    }
    level = next.sort((a, b) => byCodeUnit(keyOf(a.real, a.state), keyOf(b.real, b.state)));
  }
  return done();
}

/**
 * What a ref stores at a pass link, as text that is equal for two refs exactly when the link reads
 * the same: nothing, or the mode and the id, and for a link also the path it resolves to and what is
 * there: a folder, a file, or a submodule with its commit. The entry does not match the link's own
 * path, so only what is below the link counts. A file holds nothing below it, so its bytes do not
 * count. A folder's id does not count either: the walk compares each path there that the entry
 * matches on its own, so an edit there to a file the entry does not match is no change. A submodule
 * is checked out as a folder, so a new commit there is a change. A link that does not resolve
 * compares as changed.
 */
async function passIdentity(side: RefPassSide, path: string, entry: TreeEntry | null): Promise<{ text: string; resolved: boolean }> {
  if (entry === null) {
    return { text: JSON.stringify(['absent']), resolved: true };
  }
  if (entry.mode !== SYMLINK_MODE) {
    return { text: JSON.stringify([entry.mode, entry.id]), resolved: true };
  }
  const target = await side.resolution(path, linkTextOf(entry));
  if (target === null || target.step.kind === 'link') {
    return { text: JSON.stringify([entry.mode, entry.id, 'unresolved']), resolved: false };
  }
  const there =
    target.step.kind === 'folder'
      ? ['folder']
      : target.step.value.mode === SUBMODULE_MODE
        ? ['submodule', target.step.value.id]
        : ['file'];
  return { text: JSON.stringify([entry.mode, entry.id, target.path, ...there]), resolved: true };
}

/** What the walk found for every entry of a check, and the sides it read. */
interface PassScope {
  // The paths each entry's walk adds to its selection.
  byEntry: string[][];
  // The pass links no other rule selects, which compare by passIdentity or samePassLocal.
  only: Set<string>;
  unresolved: Set<string>;
  // The entries whose walk passed MAX_PASS_FOLDERS.
  stopped: GuardedEntry[];
  refs: Map<string, RefPassSide>;
  working: WorkingPassSide | null;
}

// The working tree side, when the file reader can list a folder by name, look a path up, and read a
// link's text. A reader without them lists no link inside the glob part.
function workingPassSide(deps: GuardReaders): WorkingPassSide | null {
  const fs = deps.fs;
  const folderNames = fs.folderNames;
  const kindOf = kindReader(fs);
  const readBytes = fs.readBytes;
  if (folderNames === undefined || kindOf === null || readBytes === undefined) {
    return null;
  }
  const folderKinds = fs.folderKinds;
  return new WorkingPassSide(
    (path) => folderNames.call(fs, path),
    folderKinds === undefined ? null : (path) => folderKinds.call(fs, path),
    kindOf,
    (path) => readBytes.call(fs, path),
    deps.git,
  );
}

/**
 * The walk for every entry at the given sides. `selectedBefore` is what the guard selects without
 * the walk, so a pass link it already selects keeps the guard's handling.
 */
async function passScope(
  entries: readonly GuardedEntry[],
  refSides: readonly RefPassSide[],
  working: WorkingPassSide | null,
  selectedBefore: ReadonlySet<string>,
  rootsByEntry: readonly (readonly string[])[] = [],
): Promise<PassScope> {
  // One bound for the whole check. The entries are walked one after another, in the config's order,
  // so which entry passes it does not depend on timing.
  const budget = new PassBudget();
  const walks: PassWalk[] = [];
  for (const [index, entry] of entries.entries()) {
    walks.push(await walkGlobPart(entry, refSides, working, rootsByEntry[index] ?? [], budget));
  }
  const ownMatchers = entries.map(guardedEntryMatcher);
  const only = new Set(
    [...new Set(walks.flatMap((walk) => walk.links))].filter(
      (path) => !selectedBefore.has(path) && !ownMatchers.some((matches) => matches(path)),
    ),
  );
  const stopped = entries.filter((_, index) => walks[index]?.stopped === true);
  return {
    byEntry: walks.map((walk, index) => {
      const entry = entries[index];
      return [...walk.links, ...walk.files, ...(walk.stopped && entry !== undefined ? [passStoppedPath(entry)] : [])];
    }),
    only,
    unresolved: new Set([...walks.flatMap((walk) => walk.unresolved), ...stopped.map(passStoppedPath)]),
    stopped,
    refs: new Map(refSides.map((side) => [side.ref, side])),
    working,
  };
}

// The path a walk that passed MAX_PASS_FOLDERS reports as changed: the entry's literal part, or the
// entry itself when it has none.
function passStoppedPath(entry: GuardedEntry): string {
  const prefix = listingPrefix(entry);
  return prefix === '' ? entry.path : prefix;
}

// The sentence that names an entry whose walk passed MAX_PASS_FOLDERS. Only folders behind followed
// links count, so the walk stops only after it followed one. The entry comes from a config file, so
// it is scrubbed and capped before it is printed.
function passStoppedNotice(entry: GuardedEntry): string {
  return (
    `usabl stopped following the links inside the guardedPaths entry "${operatorText(entry.text)}": they lead to more ` +
    `than ${MAX_PASS_FOLDERS.toLocaleString('en-US')} folders, the most it lists behind such links in one check. It reports ` +
    `${operatorText(printableName(passStoppedPath(entry)))} as changed, so a code owner must approve. ` +
    'Point those links at smaller folders, or remove them.'
  );
}

// The folders other than a glob entry's literal part whose names fold to it: from the listed paths
// at the refs, and on the working tree. Nothing for a literal entry or one with no literal part.
async function foldedTwinFolders(fs: FsGlob, entry: GuardedEntry, listed: readonly string[]): Promise<string[]> {
  const prefix = listingPrefix(entry);
  if (!entry.glob || entry.readWide !== null || prefix === '') {
    return [];
  }
  const depth = prefix.split('/').length;
  const key = foldName(prefix);
  const twins = new Set<string>();
  for (const path of listed) {
    const parts = path.split('/');
    if (parts.length <= depth) continue;
    const head = parts.slice(0, depth).join('/');
    if (head !== prefix && foldName(head) === key) twins.add(head);
  }
  for (const twin of (await foldedWorkingParts(fs, prefix)).twins) twins.add(twin);
  return [...twins].sort();
}

// The selection with the paths the walk adds, sorted. The walk adds paths for glob entries only,
// and selectGuarded adds a path of its own only for a literal entry, so the union is what
// selectGuarded gives with those paths added.
function withPassPaths(selected: readonly string[], pass: PassScope): string[] {
  return [...new Set([...selected, ...pass.byEntry.flat()])].sort();
}

/**
 * A pass link on the working tree against its trusted entry. A submodule is read as the commit HEAD
 * records, since the file reader has no git: equal when the trusted ref and HEAD record the same
 * commit and the working tree holds a folder or nothing there. A link is equal when its text is
 * equal and both sides resolve, inside the repository, to the same path holding a folder on both,
 * or a file on both. A link that leads to a submodule reads as a folder on the working tree and as
 * a submodule at the ref, so it compares as changed. Anything else compares as sameLocal does.
 */
async function samePassLocal(
  reads: LocalReads,
  scope: PassScope,
  path: string,
  working: StoredEntry | null,
  trusted: TreeEntry | null,
  head: TreeEntry | null,
): Promise<boolean> {
  if (trusted?.mode === SUBMODULE_MODE || head?.mode === SUBMODULE_MODE) {
    return (
      trusted !== null &&
      head !== null &&
      trusted.mode === head.mode &&
      trusted.id === head.id &&
      (working === null || working.kind === 'folder')
    );
  }
  if (working?.kind !== 'symlink' || trusted === null || trusted.mode !== SYMLINK_MODE) {
    return sameLocal(reads, path, working, trusted);
  }
  if (blobIdLike(working.target, trusted.id) !== trusted.id) {
    return false;
  }
  const text = decodeText(working.target);
  const atRef = scope.refs.get(reads.trustedRef);
  const [local, ref] = await Promise.all([
    scope.working === null ? resolveLink(path, text, workingLookup(reads.readBytes)) : scope.working.resolution(path, text),
    atRef === undefined ? resolveLink(path, text, refLookup(reads.git, reads.trustedRef)) : atRef.resolution(path, text),
  ]);
  if (local === null || ref === null || local.path !== ref.path) {
    return false;
  }
  if (local.step.kind === 'folder' && ref.step.kind === 'folder') {
    return true;
  }
  return local.step.kind === 'leaf' && ref.step.kind === 'leaf' && ref.step.value.mode !== SUBMODULE_MODE;
}

// The scope config, or null when the config the guard must read from does not parse. With the
// config unchanged, that means the guard cannot know what it guards, so it reports the config.
// With the config changed, the scope comes from the trusted ref even if that read fails, so a pull
// request cannot hide other guarded files by breaking the config.
function scopeConfigFrom(configDiverged: boolean, scopeRaw: string | null): GuardConfigSource | 'config-unreadable' {
  const scopeConfig = scopeRaw === null ? null : parseGuardConfigBytes(scopeRaw);
  if (scopeConfig === null && !configDiverged) {
    return 'config-unreadable';
  }
  return scopeConfig ?? { guardedPaths: [] };
}

/**
 * Config-first scope is an honesty boundary.
 * If config bytes diverge, guarded set still comes from the trusted ref so a
 * PR cannot hide other dirty policy files by shrinking guardedPaths.
 * Every diverged guarded path is returned. The gate needs the full list so
 * CODEOWNERS approval cannot be satisfied by the config owner alone.
 */
export async function checkGuard(deps: GuardReaders, trustedRef = 'HEAD'): Promise<string[]> {
  const fs = deps.fs;
  const readBytes = fs.readBytes;
  if (readBytes === undefined) {
    return checkGuardAsText(deps, trustedRef);
  }
  const reads: LocalReads = {
    git: deps.git,
    // Called on the reader itself, so a reader whose byte read calls its own readFile still does.
    readBytes: (path) => readBytes.call(fs, path),
    trustedRef,
    tracksMode: await deps.git.tracksFileMode(),
  };
  const [workingConfig, trustedConfigs] = await Promise.all([
    reads.readBytes(CONFIG_PATH),
    deps.git.listEntries(trustedRef, [CONFIG_PATH], { recursive: false, text: 'blobs' }),
  ]);
  const trustedConfig = trustedConfigs.get(CONFIG_PATH) ?? null;
  const configDiverged = !(await sameLocal(reads, CONFIG_PATH, workingConfig, trustedConfig));

  // Scope is trusted-ref config when the config diverged, read by the id the compare used. An
  // unchanged config can use the working-tree parse because it is the same document. A config that
  // is a link is read through the link, as the config loader reads it; the compare above checked
  // what it resolves to.
  const scopeRaw = configDiverged
    ? (trustedConfig?.text ?? null)
    : workingConfig?.kind === 'file'
      ? decodeText(workingConfig.bytes)
      : workingConfig?.kind === 'symlink'
        ? await fs.readFile(CONFIG_PATH)
        : null;
  const scope = scopeConfigFrom(configDiverged, scopeRaw);
  if (scope === 'config-unreadable') {
    return [CONFIG_PATH];
  }

  // The file reader has no git, so a guarded submodule reads as a folder or as nothing on the
  // working tree side, never as a commit, and the local guard reports it as changed on every run.
  // That fails safe. Reading the commit checked out in the submodule needs git run inside it, and
  // a wrong "unchanged" here would let a stop take the fast path past a moved submodule. The CI
  // policy check compares two refs, where git records the commit, so it reads a submodule at the
  // same commit as unchanged.
  const { paths, listings, pass } = await expandWithListings(deps, readGuardedEntries(scope), [trustedRef, 'HEAD']);
  const trustedEntries = listings.get(trustedRef) ?? new Map<string, TreeEntry>();
  const headEntries = listings.get('HEAD') ?? new Map<string, TreeEntry>();
  await readPolicyTextAtRef(deps.git, trustedRef, scope, trustedEntries);
  // Each path is compared on its own, a group at a time, and each answer kept at its path's place.
  const same = await eachInGroups(paths, async (path) => {
    // A link inside a glob part past MAX_GUARDED_LINKS links in a row reads as changed.
    if (pass.unresolved.has(path)) {
      return false;
    }
    // A link the walk found on the working tree is compared as the walk read it.
    const walked = pass.only.has(path) ? pass.working?.readOf(path) : undefined;
    const working = walked === undefined ? await reads.readBytes(path) : walked;
    const trusted = trustedEntries.get(path) ?? null;
    // Optional ledgers may be absent in both places early in a repo lifecycle.
    return pass.only.has(path)
      ? samePassLocal(reads, pass, path, working, trusted, headEntries.get(path) ?? null)
      : sameLocal(reads, path, working, trusted);
  });
  return paths.filter((_, index) => same[index] !== true).sort();
}

// The requirement files the loader reads under the requirements folder.
const REQUIREMENT_FILE = /\.ya?ml$/u;

/**
 * Reads the policy text the run reads at the trusted ref: the ledgers, and the requirement files
 * under the requirements folder, as the trusted listing names them. The git reader checks every
 * object it reads at a ref against its id and throws on a mismatch. The ids the guard compares stay
 * equal when the agent overwrites the stored object of a file both sides share, so only a read of
 * the bytes finds it. Read here, the error stops the guard and the Stop hook blocks; read first in
 * the run, it ends the run with no verdict, which does not block the stop. Nothing read here
 * changes the guard's answer.
 */
async function readPolicyTextAtRef(
  git: EntryReader,
  ref: string,
  scope: GuardConfigSource,
  listed: ReadonlyMap<string, TreeEntry>,
): Promise<void> {
  const roots = scope.requirements === undefined ? [] : readGuardedEntry(scope.requirements, true).map((entry) => entry.path);
  const underRequirements = (path: string): boolean =>
    roots.some((root) => root === '' || path === root || path.startsWith(`${root}/`)) && REQUIREMENT_FILE.test(path);
  const texts = [...listed.keys()].filter((path) => ALWAYS_GUARDED.includes(path) || underRequirements(path)).sort();
  if (texts.length > 0) {
    await git.listEntries(ref, texts, { recursive: false, text: 'blobs' });
  }
}

// The local guard for a file reader without a byte read, such as one a test builds: both sides
// read as text, as the guard did before it compared what git stores. Every file reader usabl
// itself builds has the byte read. It stays optional in the file reader type because the run also
// builds a file reader of that type with readFile and glob only, for coverage, which never reaches
// the guard.
async function checkGuardAsText(deps: GuardReaders, trustedRef: string): Promise<string[]> {
  const [workingConfig, trustedConfig] = await Promise.all([
    deps.fs.readFile(CONFIG_PATH),
    deps.git.show(trustedRef, CONFIG_PATH),
  ]);
  const configDiverged = workingConfig !== trustedConfig;
  const scope = scopeConfigFrom(configDiverged, configDiverged ? trustedConfig : workingConfig);
  if (scope === 'config-unreadable') {
    return [CONFIG_PATH];
  }
  const expanded = await expandConfigGuardedSet(deps, scope, trustedRef);
  const diverged: string[] = [];
  for (const path of expanded) {
    const [working, trusted] = await Promise.all([deps.fs.readFile(path), deps.git.show(trustedRef, path)]);
    if (working !== trusted) {
      diverged.push(path);
    }
  }
  return diverged.sort();
}

/**
 * Same honesty as checkGuard, for CI policy enforce that only has git refs.
 * Working-tree bytes are not consulted. PR head vs trusted ref is the source of truth
 * so a forged Result cannot hide a guarded-file diff.
 */
export async function listDivergedGuardedPathsAtRefs(
  git: RefReader,
  trustedRef: string,
  workingRef: string,
): Promise<string[]> {
  return (await guardScopeAtRefs(git, trustedRef, workingRef)).diverged;
}

/**
 * The diverged guarded paths at two refs, and a notice for each entry the guard read wide or whose
 * walk stopped (see MAX_WALK_STEPS), so the policy check can name the entry and say what to do.
 */
export async function guardScopeAtRefs(
  git: RefReader,
  trustedRef: string,
  workingRef: string,
): Promise<{ diverged: string[]; readWide: string[] }> {
  // The type requires the tree entry read. A reader built past the type without one is refused,
  // never compared as text.
  if (typeof git.listEntries !== 'function') {
    throw new Error(
      'usabl cannot check guarded policy files: the git reader it was given cannot list tree entries, ' +
        'so usabl checked nothing. This is a fault in usabl itself, not in the repository.',
    );
  }
  // Each listing is asked once per check and its answer kept, so following many links that lead
  // along the same path reads each part once. A ref given as a name, as the trusted ref is, reads
  // its commit again on every listing, which made that cost a git process per part. The kept
  // answer is the promise itself, so two asks in flight share one listing, and no answer depends on
  // which ask ends first. No caller changes a listing it gets.
  const asked = new Map<string, Promise<Map<string, TreeEntry>>>();
  const reader: EntryReader = {
    listEntries: (ref, paths, options) => {
      const key = JSON.stringify([ref, paths, options]);
      let listing = asked.get(key);
      if (listing === undefined) {
        listing = git.listEntries(ref, paths, options);
        asked.set(key, listing);
      }
      return listing;
    },
  };
  // The config's entry, with its text read by the id the listing gave, and what the ref stores
  // there. The scope is parsed from that same text, so the compare and the parse read one tree.
  const configAt = async (ref: string) => {
    const entry = (await reader.listEntries(ref, [CONFIG_PATH], { recursive: false, text: 'blobs' })).get(CONFIG_PATH) ?? null;
    return { text: entry?.text ?? null, identity: await refIdentity(reader, ref, CONFIG_PATH, entry) };
  };
  const [workingConfig, trustedConfig] = await Promise.all([configAt(workingRef), configAt(trustedRef)]);
  const configDiverged = !sameIdentity(workingConfig.identity, trustedConfig.identity);
  const scope = scopeConfigFrom(configDiverged, configDiverged ? trustedConfig.text : workingConfig.text);
  if (scope === 'config-unreadable') {
    return { diverged: [CONFIG_PATH], readWide: [] };
  }

  // Each ref is listed once, and the same matcher the local guard uses selects the guarded files,
  // so a glob entry lists its files at both refs and a file the head deleted is still compared.
  // The same listing gives each path's mode and id, so no file content is read.
  const entries = readGuardedEntries(scope);
  const readWide = [...new Set(entries.filter((entry) => entry.readWide !== null).map(readWideNotice))];
  const prefixes = listingPrefixes(entries);
  const parts = literalEntryParts(entries);
  const [trustedEntries, workingEntries, trustedParts, workingParts] = await Promise.all([
    reader.listEntries(trustedRef, prefixes, { recursive: true, text: 'links' }),
    reader.listEntries(workingRef, prefixes, { recursive: true, text: 'links' }),
    partEntriesAt(reader, trustedRef, parts),
    partEntriesAt(reader, workingRef, parts),
  ]);
  // Each entry's literal part is looked up one part at a time at both refs. The walks are
  // independent, and each one's result is sorted, so nothing depends on which ends first.
  const trustedLookup = new PartLookup(reader, trustedRef, parts, trustedParts);
  const workingLookup = new PartLookup(reader, workingRef, parts, workingParts);
  const [trustedWalks, workingWalks] = await Promise.all([
    walkEntries(trustedLookup, entries),
    walkEntries(workingLookup, entries),
  ]);
  // Every folder an entry's literal part resolves to at either ref is listed at both refs, so a
  // file added, edited or deleted there is compared like a file under the entry itself.
  const targets = [...new Set([...trustedWalks, ...workingWalks].flatMap((walk) => walk.targets))].sort();
  const [trustedTargets, workingTargets] =
    targets.length === 0
      ? [new Map<string, TreeEntry>(), new Map<string, TreeEntry>()]
      : await Promise.all([
          reader.listEntries(trustedRef, targets, { recursive: true, text: 'links' }),
          reader.listEntries(workingRef, targets, { recursive: true, text: 'links' }),
        ]);
  const unresolved = new Set([...trustedWalks, ...workingWalks].flatMap((walk) => walk.unresolved));
  const aboveByEntry = entries.map((entry, index) => {
    const walks = [trustedWalks[index], workingWalks[index]].filter((walk): walk is EntryWalk => walk !== undefined);
    const found = new Set(walks.flatMap((walk) => [...walk.above, ...walk.unresolved]));
    const matches = guardedEntryMatcher(entry);
    const prefix = listingPrefix(entry);
    // A file below a folder the literal part resolves to is matched as the same file below the
    // literal part, and compared by its own path.
    for (const target of new Set(walks.flatMap((walk) => walk.targets))) {
      for (const path of new Set([...trustedTargets.keys(), ...workingTargets.keys()])) {
        if ((path === target || path.startsWith(`${target}/`)) && matches(prefix + path.slice(target.length))) {
          found.add(path);
        }
      }
    }
    return [...found].sort();
  });
  const listedKeys = [...trustedEntries.keys(), ...workingEntries.keys()];
  const selectedBefore = selectGuarded(entries, listedKeys, aboveByEntry);
  // Links inside the glob part of each entry, at both refs, from the listing prefixes and from each
  // folder a link above the entry leads to.
  const folders = [...prefixes, ...targets];
  const trustedSide = new RefPassSide(reader, trustedRef, new Map([...trustedEntries, ...trustedTargets]), folders);
  const workingSide = new RefPassSide(reader, workingRef, new Map([...workingEntries, ...workingTargets]), folders);
  const rootsByEntry = entries.map((_, index) =>
    [...new Set([trustedWalks[index], workingWalks[index]].flatMap((walk) => walk?.targets ?? []))].sort(),
  );
  const pass = await passScope(entries, [trustedSide, workingSide], null, new Set(selectedBefore), rootsByEntry);
  const expanded = withPassPaths(selectedBefore, pass);

  const diverged: string[] = [];
  for (const path of expanded) {
    // A link the walk could not resolve has no target to compare, so it reads as changed.
    if (unresolved.has(path) || pass.unresolved.has(path)) {
      diverged.push(path);
      continue;
    }
    const working =
      workingSide.entries.get(path) ?? (workingSide.isListed(path) ? null : await workingLookup.entryAt(path));
    const trusted =
      trustedSide.entries.get(path) ?? (trustedSide.isListed(path) ? null : await trustedLookup.entryAt(path));
    if (working === null && trusted === null) {
      continue;
    }
    // A link inside a glob part compares by its text and where it leads; the files there compare
    // on their own.
    const [atWorking, atTrusted] = pass.only.has(path)
      ? await Promise.all([passIdentity(workingSide, path, working), passIdentity(trustedSide, path, trusted)])
      : await Promise.all([refIdentity(reader, workingRef, path, working), refIdentity(reader, trustedRef, path, trusted)]);
    if (!sameIdentity(atWorking, atTrusted)) {
      diverged.push(path);
    }
  }
  // Each entry whose walk stopped at either ref is named, with why, after the notices above.
  const stopped = entries.filter((_, index) => trustedWalks[index]?.stopped === true || workingWalks[index]?.stopped === true);
  const notices = [...readWide, ...new Set(stopped.map(walkStoppedNotice)), ...new Set(pass.stopped.map(passStoppedNotice))];
  // A name that is not valid UTF-8 is printed with each bad byte escaped, never as U+FFFD, so two
  // such names never read as one in the check's message.
  return { diverged: diverged.map(printableName).sort(), readWide: notices };
}

// Every part of the literal part of every entry, from the root: `a`, `a/b` and `a/b/policy` for
// `a/b/policy` and for `a/b/policy/*.json`. The whole tree has no part.
function literalEntryParts(entries: readonly GuardedEntry[]): string[] {
  const parts = new Set<string>();
  for (const entry of entries) {
    const prefix = listingPrefix(entry);
    if (prefix === '') continue;
    const segments = prefix.split('/');
    for (let end = 1; end <= segments.length; end += 1) {
      parts.add(segments.slice(0, end).join('/'));
    }
  }
  return [...parts].sort();
}

// What a ref stores at each part, folders included, in one listing, with a link's text. Each part
// also finds every name in its folder that folds to it, as a checkout that ignores case opens it.
async function partEntriesAt(reader: EntryReader, ref: string, parts: readonly string[]): Promise<Map<string, TreeEntry>> {
  return parts.length === 0 ? new Map() : reader.listEntries(ref, parts, { recursive: false, text: 'links', fold: true });
}

/**
 * The lookup of names in a folder at one ref, by folded name. The parts of every entry are listed
 * once up front; a path a link leads to is listed when the walk first asks for it. Every entry
 * found is kept, so a path is read from one listing for the life of the check.
 */
class PartLookup {
  private readonly listed: Set<string>;
  private readonly found: Map<string, TreeEntry>;

  constructor(
    private readonly reader: EntryReader,
    private readonly ref: string,
    parts: readonly string[],
    stored: ReadonlyMap<string, TreeEntry>,
  ) {
    this.listed = new Set(parts.map(foldName));
    this.found = new Map(stored);
  }

  /** The entries in the folder whose names fold to the part, each by its own path, sorted. */
  async children(folder: string, part: string): Promise<Array<[string, TreeEntry]>> {
    const asked = folder === '' ? part : `${folder}/${part}`;
    const key = foldName(asked);
    if (!this.listed.has(key)) {
      this.listed.add(key);
      for (const [path, entry] of await this.reader.listEntries(this.ref, [asked], { recursive: false, text: 'links', fold: true })) {
        this.found.set(path, entry);
      }
    }
    const below = folder === '' ? '' : `${folder}/`;
    return [...this.found]
      .filter(([path]) => path.startsWith(below) && !path.slice(below.length).includes('/') && foldName(path) === key)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /**
   * What the ref stores at a path, or null. A path the other ref's walk found may not have been
   * looked up at this ref yet, and it is looked up now, so nothing reads as absent unread.
   */
  async entryAt(path: string): Promise<TreeEntry | null> {
    const slash = path.lastIndexOf('/');
    await this.children(slash < 0 ? '' : path.slice(0, slash), slash < 0 ? path : path.slice(slash + 1));
    return this.found.get(path) ?? null;
  }
}

// Whether a path is one of the folders or below one. Each folder is listed recursively at both
// refs, so a path there that a listing lacks is absent at that ref.
function isUnder(path: string, folders: readonly string[]): boolean {
  return folders.some((folder) => folder === '' || path === folder || path.startsWith(`${folder}/`));
}

/** What the lookup of one entry's literal part found at one ref. */
interface EntryWalk {
  // Each part on the way that is not a folder (a link, a submodule, or a file), by its own name.
  above: string[];
  // The real folders the literal part resolves to, through a link or a name in another case,
  // other than the literal part itself, whose files the normal listing already holds.
  targets: string[];
  // Each link the walk could not follow: one that leads outside the repository or to the root, or
  // one past MAX_GUARDED_LINKS links, which a loop reaches. The literal part itself when the walk
  // stopped.
  unresolved: string[];
  // Whether the walk passed MAX_WALK_STEPS lookups and stopped.
  stopped: boolean;
}

// The sentence that names an entry whose walk stopped. The entry comes from a config file, so it is
// scrubbed and capped before it is printed.
function walkStoppedNotice(entry: GuardedEntry): string {
  return (
    `usabl stopped looking up the guardedPaths entry "${operatorText(entry.text)}" after ${String(MAX_WALK_STEPS)} lookups, ` +
    `because the links above it lead through more folders than usabl follows. It reports ${operatorText(printableName(listingPrefix(entry)))} ` +
    'as changed, so a code owner must approve. Point those links at shorter paths, or remove them.'
  );
}

async function walkEntries(lookup: PartLookup, entries: readonly GuardedEntry[]): Promise<EntryWalk[]> {
  const walks: EntryWalk[] = [];
  for (const entry of entries) {
    walks.push(await walkLiteralPart(lookup, listingPrefix(entry)));
  }
  return walks;
}

/**
 * The ref side of the lookup the local guard makes on the working tree. The literal part of an
 * entry is looked up one part at a time from the root, and at each part every name in the folder
 * that folds to it is taken, so a link `A` or a folder `A` counts for the part `a`. git stores
 * nothing below a link, a submodule, or a file, so each one on the way is compared by its own
 * name. A link is also followed, as a checkout follows it: its text is joined to its folder and
 * the rest of the literal part, and that path is looked up again from the root, so the folder it
 * leads to is listed and compared, and so is every link inside that folder. A link that leads
 * outside the repository or to its root, or that passes MAX_GUARDED_LINKS links in all on the way,
 * as a loop does, is unresolved and compares as changed. Past MAX_WALK_STEPS lookups the walk
 * stops, and the literal part itself is unresolved. The steps are taken in a fixed order, so the
 * walk stops at the same step on every run.
 */
async function walkLiteralPart(lookup: PartLookup, prefix: string): Promise<EntryWalk> {
  const above = new Set<string>();
  const targets = new Set<string>();
  const unresolved = new Set<string>();
  const result = (stopped: boolean): EntryWalk => ({
    above: [...above].sort(),
    targets: [...targets].sort(),
    unresolved: [...unresolved].sort(),
    stopped,
  });
  if (prefix === '') {
    return result(false);
  }
  type Step = { folder: string; rest: string[]; links: number };
  const seen = new Set<string>();
  let steps = 0;
  let level: Step[] = [{ folder: '', rest: prefix.split('/'), links: 0 }];
  while (level.length > 0) {
    const next: Step[] = [];
    for (const step of level) {
      const key = JSON.stringify([step.folder, step.rest, step.links]);
      if (seen.has(key)) continue;
      seen.add(key);
      const [part, ...rest] = step.rest;
      if (part === undefined) {
        if (step.folder !== prefix) targets.add(step.folder);
        continue;
      }
      if (steps >= MAX_WALK_STEPS) {
        unresolved.add(prefix);
        return result(true);
      }
      steps += 1;
      for (const [path, entry] of await lookup.children(step.folder, part)) {
        if (entry.type === 'tree') {
          next.push({ folder: path, rest, links: step.links });
          continue;
        }
        above.add(path);
        if (entry.mode !== SYMLINK_MODE) continue;
        if (step.links >= MAX_GUARDED_LINKS) {
          unresolved.add(path);
          continue;
        }
        const joined = joinLinkText(step.folder === '' ? [] : step.folder.split('/'), linkTextOf(entry));
        if (joined === null || joined.length + rest.length === 0) {
          unresolved.add(path);
          continue;
        }
        next.push({ folder: '', rest: [...joined, ...rest], links: step.links + 1 });
      }
    }
    if (next.length > MAX_FOLDED_PATHS) {
      throw tooManyFoldedPaths(prefix);
    }
    level = next;
  }
  return result(false);
}

// Two refs store the same thing at a path. A link that does not resolve is never the same.
function sameIdentity(a: { text: string; resolved: boolean }, b: { text: string; resolved: boolean }): boolean {
  return a.resolved && b.resolved && a.text === b.text;
}

/**
 * The pin format. Each pin is `v4:` and a sha256 over a fixed label and what HEAD stores at the
 * path, as refIdentity gives it: nothing, or the mode and the object id, and for a link also the
 * path it resolves to and the mode and id there. That text is JSON of short strings, so two
 * different entries never give the same input. Earlier releases stored the bare hash of the
 * decoded text, where two bytes that are not valid UTF-8, a file and a link with the same text, or
 * a file and a submodule could pin the same. A stored pin of any other format never equals a pin
 * of this one; see pinsAreCurrent for what the Stop hook does with such pins.
 */
export const SESSION_PIN_FORMAT = 'v4';
const PIN_PREFIX = `${SESSION_PIN_FORMAT}:`;

function pinOf(identity: { text: string }): string {
  return `${PIN_PREFIX}${createHash('sha256').update(`usabl session pin\n${identity.text}`, 'utf8').digest('hex')}`;
}

/**
 * Whether every stored pin is in the current format. Pins an older usabl wrote say nothing this
 * usabl can compare, so the Stop hook cannot tell whether policy changed in the session. It blocks
 * and says so, and never takes the current state as the baseline.
 */
export function pinsAreCurrent(pins: SessionPins): boolean {
  return Object.values(pins).every((pin) => pin.startsWith(PIN_PREFIX));
}

/**
 * Session pins fingerprint committed state for later stop-hook reuse: one listing of HEAD gives
 * each guarded path's mode and id. A link that does not resolve pins the same on every stop, and
 * the local guard reports it as changed on every stop instead.
 *
 * The pins also carry the local checkout state, by the names git.checkoutState gives: the sparse
 * checkout settings and pattern file, and the empty submodule folders. The changed list reads a
 * missing file as left out on purpose under that state, so an agent that wrote its own patterns,
 * or emptied a submodule folder, and deleted a screen file got a list without it. Only the pins
 * remember the state from the start of the session, so a change to it is drift, as a changed
 * guarded file is. A guarded path with the same name pins both texts, so neither one hides the
 * other.
 *
 * Only a change that can make more tracked files read as left out on purpose is drift. With
 * `session` given, as the Stop hook gives it, the first stop of a session (no stored pins) also
 * stores the facts of the state under CHECKOUT_START_NAME, and every later stop keeps that pin as
 * it is. It stores them only when usabl's reading of the start patterns matches git's own reading
 * at that stop (startReadingMatchesGit); otherwise the session keeps the older rule. Without
 * `session`, the pins are the same as with stored pins that hold no facts. When a state pin
 * differs from the stored one, checkoutDrift (in checkout-drift.ts) judges the change from those
 * facts. A change it judges as not drift keeps the stored pin, so the next stop judges from the
 * start of the session again. Stored pins with no facts, which an older usabl wrote, stored facts
 * that do not match their pin, a name that is also a guarded path, and a judgment that cannot
 * decide all keep the older rule: any change is drift.
 *
 * With a history reader, the pins also hold the debt history head under HISTORY_HEAD_NAME; see
 * pinHistoryHead. A head that cannot be read at the first stop throws, so the stop blocks as a
 * guard failure.
 * This unit stays pure and does not write pin state to disk.
 */
export async function computeSessionPins(
  deps: Deps,
  config: UsablConfig,
  session: { previous: SessionPins | null } | null = null,
): Promise<SessionPins> {
  const texts = await guardedFileTexts(deps, config, 'HEAD');
  const guarded = new Set(texts.keys());
  const { state, facts } = await deps.git.checkoutFacts();
  for (const [name, text] of Object.entries(state)) {
    texts.set(name, JSON.stringify(['checkout state', text, texts.get(name) ?? null]));
  }
  // A guarded path with the history pin's name pins both texts, so neither hides the other, and any
  // change to either is drift.
  const history = deps.history === undefined ? null : await pinHistoryHead(deps.history, session?.previous ?? null);
  if (history !== null && guarded.has(HISTORY_HEAD_NAME)) {
    texts.set(HISTORY_HEAD_NAME, JSON.stringify(['history head', history, texts.get(HISTORY_HEAD_NAME) ?? null]));
  }
  const pins = new Map<string, string>();
  for (const [name, text] of texts) {
    pins.set(name, pinOf({ text }));
  }
  if (history !== null && !guarded.has(HISTORY_HEAD_NAME)) {
    pins.set(HISTORY_HEAD_NAME, history);
  }
  if (session !== null && !guarded.has(CHECKOUT_START_NAME)) {
    await keepCheckoutStart(deps.git, pins, guarded, facts, session.previous);
  }
  const sorted: SessionPins = {};
  for (const name of [...pins.keys()].sort()) {
    sorted[name] = pins.get(name) ?? '';
  }
  return sorted;
}

// What a ref stores at each guarded path, as refIdentity gives it, with the expansion the session
// pins use: the config's entries, listed at the ref and found in the working tree.
async function guardedFileTexts(deps: Deps, config: UsablConfig, ref: string): Promise<Map<string, string>> {
  const { paths, listings, pass } = await expandWithListings(deps, readGuardedEntries(config), [ref]);
  const listing = listings.get(ref) ?? new Map<string, TreeEntry>();
  const side = pass.refs.get(ref);
  const texts = new Map<string, string>();
  for (const path of paths) {
    const entry = listing.get(path) ?? null;
    // A link inside a glob part pins its text and where it leads; the files there pin on their own.
    const identity =
      side !== undefined && pass.only.has(path) ? await passIdentity(side, path, entry) : await refIdentity(deps.git, ref, path, entry);
    texts.set(path, identity.text);
  }
  return texts;
}

/**
 * The session pins of the guarded files alone, as a ref stores them: the same paths, the same
 * identity text and the same pin format computeSessionPins gives for HEAD, with no checkout state,
 * history head or other name. The Stop hook reads them at the session's start tip to judge a merge
 * of the trusted branch (see merge-drift.ts). A ref that cannot be read throws.
 */
export async function guardedFilePinsAt(deps: Deps, config: UsablConfig, ref: string): Promise<SessionPins> {
  const texts = await guardedFileTexts(deps, config, ref);
  const pins: SessionPins = {};
  for (const path of [...texts.keys()].sort()) {
    pins[path] = pinOf({ text: texts.get(path) ?? '' });
  }
  return pins;
}

const CHECKOUT_STATE_NAMES = [SPARSE_STATE_NAME, EMPTY_SUBMODULES_NAME];

// The pin that holds the facts: a pin of their text, then the text in base64.
function checkoutStartPin(facts: string): string {
  return `${pinOf({ text: JSON.stringify(['checkout start', facts]) })}:${Buffer.from(facts, 'utf8').toString('base64')}`;
}

// The facts a stored start pin holds, or null when it does not hold facts that match its own pin.
function readCheckoutStart(stored: string): string | null {
  const match = /^v4:[0-9a-f]{64}:([A-Za-z0-9+/]*={0,2})$/u.exec(stored);
  if (match === null) return null;
  const facts = Buffer.from(match[1] ?? '', 'base64').toString('utf8');
  return checkoutStartPin(facts) === stored ? facts : null;
}

/**
 * Stores the facts at the first stop when usabl's reading of the start patterns matches git's, and
 * on a later stop keeps the stored facts and the stored pin of each state name whose change
 * checkoutDrift judges as not drift. Every other case leaves the pins as computed, so a changed
 * state pin is drift.
 */
async function keepCheckoutStart(
  git: GitReader,
  pins: Map<string, string>,
  guarded: ReadonlySet<string>,
  facts: string | null,
  previous: SessionPins | null,
): Promise<void> {
  if (previous === null) {
    // A later stop reads the start patterns with usabl's own reading, so the facts are stored only
    // when that reading matches git's now. Otherwise no facts: any change is drift.
    if (facts === null) return;
    let matches = false;
    try {
      matches = await startReadingMatchesGit(git, facts);
    } catch {
      matches = false;
    }
    if (matches) pins.set(CHECKOUT_START_NAME, checkoutStartPin(facts));
    return;
  }
  const stored = previous[CHECKOUT_START_NAME];
  if (stored === undefined) return;
  pins.set(CHECKOUT_START_NAME, stored);
  const start = readCheckoutStart(stored);
  if (start === null || facts === null) return;
  const changed = CHECKOUT_STATE_NAMES.filter((name) => !guarded.has(name) && pins.get(name) !== previous[name]);
  if (changed.length === 0) return;
  let drifted: Set<string>;
  try {
    drifted = new Set(await checkoutDrift(git, start, facts, changed));
  } catch {
    return;
  }
  for (const name of changed) {
    if (drifted.has(name)) continue;
    const before = previous[name];
    if (before === undefined) pins.delete(name);
    else pins.set(name, before);
  }
}

/*
 * The history head pin: `v4:`, the hash of the head and the head it was judged from, then both in
 * clear, each a commit id or "none". The head this stop read is pinned with `from` set to the
 * stored head only when historyKept judged the move as keeping the session's history; a first stop
 * pins a head with itself as `from`. diffSessionPins reads a history pin whose `from` is the stored
 * head as unchanged, so the pins move forward with the history CI appends. A move judged as drift,
 * a head that cannot be read at a later stop, and a stored pin that does not match its own hash get
 * a drift value that never reads as a history pin, and diffSessionPins reports the name for it
 * whatever the stored pin holds.
 */
const HISTORY_PIN = /^v4:[0-9a-f]{64}:(none|[0-9a-f]{40}|[0-9a-f]{64}):(none|[0-9a-f]{40}|[0-9a-f]{64})$/u;

function historyPin(head: string, from: string): string {
  return `${pinOf({ text: JSON.stringify(['history head', head, from]) })}:${head}:${from}`;
}

function historyDriftPin(head: string): string {
  return pinOf({ text: JSON.stringify(['history head drift', head]) });
}

// The head and the head it was judged from, or null when the pin is not a history pin that
// matches its own hash.
function readHistoryPin(stored: string | undefined): { head: string; from: string } | null {
  const match = stored === undefined ? null : HISTORY_PIN.exec(stored);
  if (match === null) return null;
  const head = match[1] ?? '';
  const from = match[2] ?? '';
  return historyPin(head, from) === stored ? { head, from } : null;
}

/**
 * The history pin for this stop. The first stop of a session, or one whose stored pins an older
 * usabl wrote with no history pin, pins the head as it is now: there is no earlier head to compare
 * with, as for any pin taken at the start of a session. A later stop judges the head against the
 * stored one with historyKept.
 */
async function pinHistoryHead(history: HistoryReader, previous: SessionPins | null): Promise<string> {
  const stored = previous?.[HISTORY_HEAD_NAME];
  if (previous === null || stored === undefined) {
    const head = await readHistoryHead(history);
    return historyPin(head, head);
  }
  const pinned = readHistoryPin(stored);
  if (pinned === null) return historyDriftPin('the stored pin is not a history pin');
  let head: string;
  try {
    head = await readHistoryHead(history);
  } catch {
    return historyDriftPin('the head cannot be read');
  }
  return (await historyKept(history, pinned.head, head)) ? historyPin(head, pinned.head) : historyDriftPin(head);
}

/**
 * The history head these pins hold: the commit id the stop judged, or NO_HISTORY ("none"). Null
 * when they hold no history pin of their own, as with no history reader or a guarded path of the
 * same name, or when the pin is a drift value. The Stop hook runs the check against this head, so
 * a ref moved after the pins were judged is never what the run reads.
 */
export function pinnedHistoryHead(pins: SessionPins): string | null {
  return readHistoryPin(pins[HISTORY_HEAD_NAME])?.head ?? null;
}

// A history pin judged from the stored head, or the first history pin after pins that had none.
function historyMoveKept(before: string | undefined, after: string | undefined): boolean {
  const next = readHistoryPin(after);
  if (next === null) return false;
  if (before === undefined) return next.head === next.from;
  return readHistoryPin(before)?.head === next.from;
}

/**
 * The paths whose pins differ, or that one side lacks. A stored pin of another format is changed
 * even if its text matched, so an old pin never vouches for a path. The history pin is unchanged
 * when the next one was judged from the stored head; see historyPin.
 */
export function diffSessionPins(previous: SessionPins, next: SessionPins): string[] {
  const changed: string[] = [];
  const allPaths = new Set<string>([...Object.keys(previous), ...Object.keys(next)]);
  for (const path of allPaths) {
    // A history pin is unchanged only when it was judged from the stored head. Equal values are not
    // enough: every stored pin that is not a history pin gets the same drift value.
    if (path === HISTORY_HEAD_NAME) {
      if (!historyMoveKept(previous[path], next[path])) changed.push(path);
      continue;
    }
    const before = previous[path];
    if (before !== next[path] || before === undefined || !before.startsWith(PIN_PREFIX)) {
      changed.push(path);
    }
  }
  return changed.sort();
}
