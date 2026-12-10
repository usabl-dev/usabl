/**
 * Alias configuration discovery for import-graph coverage planning.
 * Reads tsconfig paths and Vite resolve.alias only. It must never guess
 * dynamic alias expressions or traverse package imports.
 */
import { scrubString } from '../surfaces/scrub.js';
import { posix as path } from 'node:path';
import type { FsGlob } from '../contracts/index.js';
import { parseJsonWithComments } from '../primitives/json-with-comments.js';
import { trimTrailingSlashes } from '../primitives/trailing-text.js';

export interface AliasMapping {
  prefix: string;
  target: string;
  // A tsconfig paths entry with no wildcard, such as "@/theme": ["src/styles/theme.ts"], maps one
  // specifier to one file. The prefix is that specifier with a slash added, and only the
  // specifier itself matches it.
  exact?: true;
}

export interface AliasConfig {
  mappings: AliasMapping[];
  hasAliasConfig: boolean;
  // Mappings from other configs that also apply, each list in its own resolution order: one list
  // for each tsconfig that sets paths, with the Vite aliases first, and each set of configs read.
  // An import is resolved against `mappings` and against each of these, and when they disagree
  // every file found is followed. Absent when every config read gives the same list.
  otherSources?: AliasMapping[][];
  // The tsconfig files TypeScript would report an error for, an error the team can fix in the
  // committed file, sorted: one that does not parse, even with comments and trailing commas
  // allowed, or whose root is not an object; one whose extends comes back to a config already in
  // its chain, is empty, is not a string, or names something usabl cannot open as a file; and one
  // whose references is not a list, holds an entry that is not an object or is null, or names
  // something usabl cannot open as a file. A top config usabl cannot open as a file, such as a link
  // that loops, is here too, and in `unopened`. Absent when there are none.
  unreadable?: string[];
  // The top configs in `unreadable` that usabl found but could not open as a file at all, sorted.
  // Absent when there are none.
  unopened?: string[];
  // For each file in `unreadable` whose own text was read but whose extends or references could not
  // be followed, why, one line for each problem, sorted by file. A file in `unreadable` not named
  // here did not parse, or could not be opened.
  unfollowedExtends?: UnfollowedExtends[];
  // For each tsconfig whose extends or references usabl did not follow for a reason no committed
  // file can fix, what it did not follow, one line for each problem, sorted by file: a config that
  // does not exist, such as one a framework writes when it sets up, a package, a path outside the
  // repository, a config past the tenth in one chain, extends names past the fiftieth in one chain,
  // and references names past the fiftieth from one folder. usabl may then miss an alias, so a run
  // that changes a UI file checks every screen. Absent when there are none.
  notFollowed?: UnfollowedExtends[];
}

// Where in a config a problem is: its extends, or its references.
export type ConfigPart = 'extends' | 'references';

export interface UnfollowedExtends {
  ref: string;
  problems: string[];
  // Where the problems are, sorted.
  parts: ConfigPart[];
}

// The configs usabl reads in a folder. TypeScript finds tsconfig.json by itself. tsconfig.app.json
// is one Vite and Angular apps keep their paths in, which TypeScript reads when tsconfig.json
// names it, so usabl always reads it. jsconfig.json is read only in a folder with no tsconfig.json,
// as TypeScript reads it.
const TSCONFIG_CANDIDATES = ['tsconfig.json', 'tsconfig.app.json'];
const JSCONFIG = 'jsconfig.json';
// The configs that make a folder the one an app's aliases are read from.
const TSCONFIG_FOLDER_MARKERS = [...TSCONFIG_CANDIDATES, JSCONFIG];
const VITE_CONFIG_CANDIDATES = [
  'vite.config.ts',
  'vite.config.js',
  'vite.config.mts',
  'vite.config.mjs',
  'vite.config.cts',
  'vite.config.cjs',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// A target, written relative to the repository root. A leading slash names the root of the
// project the config belongs to, which is the folder that holds the config: Vite reads '/src' as
// the src folder of its root.
function normalizeTarget(target: string, baseDir: string, rootDir = '.'): string {
  let resolved = target.replace(/^\.\//, '');
  if (resolved.startsWith('/')) {
    const rooted = path.normalize(path.join(rootDir, resolved)).replace(/^\//, '');
    return rooted + (resolved.endsWith('/') && !rooted.endsWith('/') ? '/' : '');
  }
  const joined = path.normalize(path.join(baseDir, resolved));
  if (joined.startsWith('..')) {
    return resolved.endsWith('/') ? `${resolved}/` : resolved;
  }
  return joined.endsWith('/') || target.endsWith('/') ? `${joined}/` : joined;
}

function ensureTrailingSlashForPrefix(prefix: string): string {
  if (prefix.endsWith('/*')) {
    return prefix.slice(0, -1);
  }
  if (!prefix.endsWith('/')) {
    return `${prefix}/`;
  }
  return prefix;
}

// One tsconfig file in an extends chain: the folder it sits in and its compilerOptions.
interface TsconfigLayer {
  dir: string;
  compilerOptions: Record<string, unknown>;
}

// How many configs an extends chain may hold. A real chain is two or three deep. The cap stops a
// planted chain from making discovery read without end.
const MAX_EXTENDS_DEPTH = 10;

// How many extends names one chain read follows, across every config in it. A real chain names a
// few. Each name counts before it is read, so a config that lists thousands of names costs at most
// this many lookups, two files each. The names past it are not followed.
const MAX_EXTENDS_NAMES = 50;

// A name from a config, as a problem line shows it: quoted, so a space or a control character in
// it is plain, and cut when it is long, so one name cannot make the line long.
const SHOWN_NAME_LENGTH = 120;

function shownName(name: string): string {
  // A long URL can lose its credential delimiter when shortened.
  const shown = scrubString(name);
  return JSON.stringify(shown.length > SHOWN_NAME_LENGTH ? `${shown.slice(0, SHOWN_NAME_LENGTH)}...` : shown);
}

// What the chain reads of one alias config write down, for the run to say. Each config TypeScript
// would report an error for that the team can fix, with why when the error is in its extends or
// references; no problems means the file did not parse. Each config whose extends or references
// usabl did not follow for a reason no committed file can fix, with what it did not follow. And
// the .gitignore files read so far, by folder, so each is read once.
interface ChainFindings {
  unreadable: Map<string, Problems>;
  notFollowed: Map<string, Problems>;
  // The top configs usabl found but could not open as a file. Each is in `unreadable` too.
  unopened: Set<string>;
  gitignores: Map<string, IgnoredNames | null>;
}

// The problems of one config, and where in it they are.
interface Problems {
  lines: Set<string>;
  parts: Set<ConfigPart>;
}

function newFindings(): ChainFindings {
  return { unreadable: new Map(), notFollowed: new Map(), unopened: new Set(), gitignores: new Map() };
}

// One chain read: each config it read, so a base two parents extend is read once, how many extends
// names it has taken, and where it writes down what it found. A read with no findings writes
// nothing down.
interface ChainRead {
  seen: Set<string>;
  names: number;
  found?: ChainFindings;
}

function chainRead(found?: ChainFindings): ChainRead {
  return { seen: new Set(), names: 0, ...(found === undefined ? {} : { found }) };
}

function noteIn(map: Map<string, Problems>, file: string, problem?: string, part: ConfigPart = 'extends'): void {
  const problems = map.get(file) ?? { lines: new Set<string>(), parts: new Set<ConfigPart>() };
  if (problem !== undefined) {
    problems.lines.add(problem);
    problems.parts.add(part);
  }
  map.set(file, problems);
}

function noteUnreadable(read: ChainRead, file: string, problem?: string, part?: ConfigPart): void {
  if (read.found !== undefined) noteIn(read.found.unreadable, file, problem, part);
}

function noteNotFollowed(read: ChainRead, file: string, problem: string, part?: ConfigPart): void {
  if (read.found !== undefined) noteIn(read.found.notFollowed, file, problem, part);
}

function noteUnopened(read: ChainRead, file: string): void {
  noteUnreadable(read, file);
  read.found?.unopened.add(file);
}

// The plain names and paths one .gitignore lists. A line with no slash, other than one at its end,
// names a file or folder of that name at any depth below the .gitignore. A line with a slash names
// the path from the .gitignore's folder. A line with a wildcard or an escape is not read, so a
// folder is only ever said to be ignored when a line names it plainly. A line that starts with !
// takes a name back, and a name taken back is not said to be ignored.
interface IgnoredNames {
  anywhere: Set<string>;
  anchored: Set<string>;
  takenBack: Set<string>;
}

function ignoredNames(text: string): IgnoredNames {
  const names: IgnoredNames = { anywhere: new Set(), anchored: new Set(), takenBack: new Set() };
  for (const raw of text.split('\n')) {
    let line = raw.trimEnd();
    if (line === '' || line.startsWith('#') || /[*?[\\]/u.test(line)) continue;
    const takesBack = line.startsWith('!');
    if (takesBack) line = line.slice(1);
    line = line.replace(/\/+$/u, '');
    if (line === '') continue;
    const anchored = line.includes('/');
    const name = line.replace(/^\/+/u, '');
    if (takesBack) names.takenBack.add(name);
    else (anchored ? names.anchored : names.anywhere).add(name);
  }
  return names;
}

async function gitignoreIn(fs: FsGlob, found: ChainFindings, folder: string): Promise<IgnoredNames | null> {
  if (found.gitignores.has(folder)) return found.gitignores.get(folder) ?? null;
  let text: string | null = null;
  try {
    text = await fs.readFile(under(folder, '.gitignore'));
  } catch {
    // A .gitignore usabl cannot open names nothing it can read. It only changes what a note says.
  }
  const names = text === null ? null : ignoredNames(text);
  found.gitignores.set(folder, names);
  return names;
}

// How many folders down from the repository root a missing target is checked against the
// .gitignore files. A framework writes its configs near the top of an app folder, and the bound
// keeps a planted path with thousands of folders cheap.
const IGNORE_CHECK_DEPTH = 16;

/**
 * The first folder above a file, from the repository root down, that a .gitignore above that
 * folder names. Null when none does. A framework writes its generated configs into such a folder,
 * so a missing target there was most likely never meant to be committed.
 */
async function ignoredFolderAbove(fs: FsGlob, found: ChainFindings, file: string): Promise<string | null> {
  const parts = file.split('/');
  for (let end = 1; end < Math.min(parts.length, IGNORE_CHECK_DEPTH + 1); end += 1) {
    const folderName = parts[end - 1] ?? '';
    for (let start = 0; start < end; start += 1) {
      const names = await gitignoreIn(fs, found, parts.slice(0, start).join('/'));
      if (names === null) continue;
      const fromIgnore = parts.slice(start, end).join('/');
      const named = names.anywhere.has(folderName) || names.anchored.has(fromIgnore);
      if (named && !names.takenBack.has(folderName) && !names.takenBack.has(fromIgnore)) return parts.slice(0, end).join('/');
    }
  }
  return null;
}

/**
 * The text of a config, decoded as TypeScript decodes it. TypeScript reads a file that starts with
 * a UTF-16 byte order mark as UTF-16, and the file reader decodes every file as UTF-8, which turns
 * the mark into two replacement characters. Only then are the bytes read again and decoded as
 * TypeScript does. A reader with no bytes to give, or a path that is a link, keeps the UTF-8 text.
 */
async function readConfigText(fs: FsGlob, file: string): Promise<string | null> {
  const text = await fs.readFile(file);
  if (text === null || !text.startsWith('\uFFFD\uFFFD') || fs.readBytes === undefined) return text;
  const entry = await fs.readBytes(file);
  if (entry?.kind !== 'file') return text;
  return decodeUtf16(entry.bytes) ?? text;
}

// The text of bytes that start with a UTF-16 byte order mark, as TypeScript's sys.readFile decodes
// them: big endian when the mark is FE FF, little endian when it is FF FE. Null for any other
// bytes. A last odd byte is dropped, as TypeScript drops it.
function decodeUtf16(bytes: Uint8Array): string | null {
  const buffer = Buffer.from(bytes);
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const even = buffer.subarray(0, buffer.length & ~1);
    return Buffer.from(even).swap16().toString('utf16le', 2);
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.toString('utf16le', 2);
  return null;
}

// Where an extends entry leads, found as TypeScript finds it. TypeScript turns each backslash into a
// slash first. A path that starts with ./ or ../ is tried as written, then with .json added when it
// does not end with .json already. A name that is not there, or is there but is not a file usabl
// can open, such as a link that loops or a device, is not a file, as TypeScript's fileExists
// answers. When neither name is a file, the target is missing, or cannot be opened when either was
// there. A name with a NUL character cannot be opened: no file has one. An empty string is an
// error. A full path, such as /etc/base.json, is read from the root of the disk, and TypeScript
// reads any other name as a package through node_modules. usabl reads neither, and never reads a
// path that leaves the repository.
type ExtendsTarget =
  | { kind: 'file'; file: string; text: string }
  | { kind: 'missing'; tried: string[] }
  | { kind: 'cannot-open' }
  | { kind: 'empty' }
  | { kind: 'package' }
  | { kind: 'outside' };

// What is at the path of a config, read with one guard for every config usabl reads: a top config,
// an extends target, and a references entry. Nothing there, or a folder, is missing. A name that is
// there but that usabl cannot open as a file, such as a link that loops or a link to a device, is
// cannot-open, never an error that stops the run. So is a name with a NUL character: no file has
// one.
type OpenedConfig = { kind: 'file'; file: string; text: string } | { kind: 'missing' } | { kind: 'cannot-open' };

async function openConfig(fs: FsGlob, file: string): Promise<OpenedConfig> {
  if (file.includes('\u0000')) return { kind: 'cannot-open' };
  let text: string | null;
  try {
    text = await readConfigText(fs, file);
  } catch {
    return { kind: 'cannot-open' };
  }
  return text === null ? { kind: 'missing' } : { kind: 'file', file, text };
}

async function resolveExtends(fs: FsGlob, dir: string, entry: string): Promise<ExtendsTarget> {
  const name = entry.replace(/\\/gu, '/');
  if (name === '') return { kind: 'empty' };
  if (name.startsWith('/') || /^[A-Za-z]:\//u.test(name)) return { kind: 'outside' };
  if (!name.startsWith('./') && !name.startsWith('../')) return { kind: 'package' };
  if (name.includes('\u0000')) return { kind: 'cannot-open' };
  // TypeScript drops a slash at the end, so ./ names the folder of the config. That is no file, and
  // the name tried next, the folder's own name with .json added, sits beside it. For the root
  // folder, that is outside the repository.
  const joined = trimTrailingSlashes(path.normalize(path.join(dir, name)));
  if (joined === '.' || joined === '..' || joined.startsWith('../')) return { kind: 'outside' };
  const tried = joined.endsWith('.json') ? [joined] : [joined, `${joined}.json`];
  let unopened = false;
  for (const file of tried) {
    const opened = await openConfig(fs, file);
    if (opened.kind === 'file') return opened;
    if (opened.kind === 'cannot-open') unopened = true;
  }
  return unopened ? { kind: 'cannot-open' } : { kind: 'missing', tried };
}

// Why a missing target was not followed: the names tried, and, when it sits in a folder git
// ignores, that a setup step usually writes it. Each name is shown as written, quoted, never as
// the path usabl built from it: joining the path turns https://user:pass@host into
// https:/user:pass@host, and the scrub reads a credential only in the form a URL is written.
async function missingProblem(fs: FsGlob, found: ChainFindings, parent: string, tried: readonly string[]): Promise<string> {
  const what =
    tried.length < 2
      ? `it extends ${shownName(parent)}, which does not exist`
      : `it extends ${shownName(parent)}, and neither ${shownName(parent)} nor ${shownName(`${parent.replace(/[\\/]+$/u, '')}.json`)} exists`;
  return withSetupNote(fs, found, what, tried[0] ?? '');
}

// A problem line for a config that does not exist, with, when it sits in a folder git ignores, that
// a setup step usually writes it.
async function withSetupNote(fs: FsGlob, found: ChainFindings, what: string, file: string): Promise<string> {
  const ignored = await ignoredFolderAbove(fs, found, file);
  return ignored === null ? what : `${what} (git ignores ${ignored}, so a setup step, such as the framework's, usually writes it)`;
}

function isConfigObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !Array.isArray(value);
}

// The configs a tsconfig extends, nearest first, the way TypeScript merges them: the file's own
// options win over what it extends, and in an extends list a later entry wins over an earlier one.
// Only a relative path inside the repository is followed. A config is read as JSON with comments
// and trailing commas, and decoded, as the compiler reads it.
// Each committed config TypeScript would report an error for is written down as unreadable, a gap
// the team can fix: one that does not parse or whose root is not an object, and one whose extends
// comes back to a config already in its chain, is empty, is not a string, or names something usabl
// cannot open as a file. Each extends usabl does not follow for a reason no committed file can fix
// is written down as not followed, and the run checks every screen: a target that does not exist,
// such as a config a framework writes when it sets up, a package, a path outside the repository, a
// config past the tenth in the chain, and names past the fiftieth in the chain.
// A top-level config that does not exist is no error: most apps have no tsconfig.app.json. One that
// is there but that usabl cannot open as a file is read with the same guard as an extends target,
// and gives the same result: it is written down as unreadable, a gap the team can fix.
async function readTsconfigChain(fs: FsGlob, file: string, read: ChainRead): Promise<TsconfigLayer[]> {
  const opened = await openConfig(fs, file);
  if (opened.kind === 'cannot-open') noteUnopened(read, file);
  if (opened.kind !== 'file') return [];
  return readTsconfigLayers(fs, file, opened.text, read, [file]);
}

async function readTsconfigLayers(
  fs: FsGlob,
  file: string,
  text: string,
  read: ChainRead,
  // The configs from the top of the chain down to this one, this one last.
  stack: readonly string[],
): Promise<TsconfigLayer[]> {
  const parsed = configRoot(file, text, read);
  return parsed === null ? [] : layersFrom(fs, file, parsed, read, stack);
}

// The root object of a config's text. Null when it does not parse or its root is not an object,
// which is written down as unreadable.
function configRoot(file: string, text: string, read: ChainRead): Record<string, unknown> | null {
  read.seen.add(file);
  const parsed = parseJsonWithComments(text)?.value;
  if (isConfigObject(parsed)) return parsed;
  noteUnreadable(read, file);
  return null;
}

async function layersFrom(
  fs: FsGlob,
  file: string,
  parsed: Record<string, unknown>,
  read: ChainRead,
  stack: readonly string[],
): Promise<TsconfigLayer[]> {
  const dir = path.dirname(file);
  const own = parsed['compilerOptions'];
  const layers: TsconfigLayer[] = [{ dir, compilerOptions: isConfigObject(own) ? own : {} }];
  if (!Object.hasOwn(parsed, 'extends')) return layers;
  const extendsRaw = parsed['extends'];
  if (typeof extendsRaw !== 'string' && !Array.isArray(extendsRaw)) {
    noteUnreadable(read, file, 'its extends is not a string or a list of strings');
    return layers;
  }
  const parents: unknown[] = typeof extendsRaw === 'string' ? [extendsRaw] : extendsRaw;
  for (const parent of [...parents].reverse()) {
    if (typeof parent !== 'string') {
      noteUnreadable(read, file, 'its extends list holds a value that is not a string');
      continue;
    }
    if (read.names >= MAX_EXTENDS_NAMES) {
      noteNotFollowed(read, file, `its extends names more configs than usabl follows in one chain, ${MAX_EXTENDS_NAMES}, so usabl did not follow the rest`);
      break;
    }
    read.names += 1;
    const target = await resolveExtends(fs, dir, parent);
    if (target.kind === 'empty') {
      noteUnreadable(read, file, 'its extends names an empty string');
      continue;
    }
    if (target.kind === 'cannot-open') {
      noteUnreadable(
        read,
        file,
        `it extends ${shownName(parent)}, which usabl cannot open as a file: it may be a link that loops or leads to something that is not a file, or a name no file can have`,
      );
      continue;
    }
    if (target.kind === 'package') {
      noteNotFollowed(read, file, `it extends ${shownName(parent)}, a package, and usabl does not read packages from node_modules`);
      continue;
    }
    if (target.kind === 'outside') {
      noteNotFollowed(read, file, `it extends ${shownName(parent)}, which leads outside the repository, and usabl reads only configs inside it`);
      continue;
    }
    if (target.kind === 'missing') {
      if (read.found !== undefined) noteNotFollowed(read, file, await missingProblem(fs, read.found, parent, target.tried));
      continue;
    }
    if (stack.includes(target.file)) {
      noteUnreadable(read, file, `its extends chain comes back to ${target.file}, a config already in that chain`);
      continue;
    }
    if (read.seen.has(target.file)) continue;
    if (read.seen.size >= MAX_EXTENDS_DEPTH) {
      noteNotFollowed(read, file, `it extends ${shownName(parent)}, and usabl reads at most ${MAX_EXTENDS_DEPTH} configs in one chain`);
      continue;
    }
    layers.push(...(await readTsconfigLayers(fs, target.file, target.text, read, [...stack, target.file])));
  }
  return layers;
}

// How many configs usabl looks up through the references of one folder's configs, across every
// config it reads through them. A real list names a few. Only a name that leads to a config not
// looked up yet counts, before it is read, so a config that lists thousands of configs costs at
// most this many lookups, and a name that leads to a config already looked up, as in a monorepo
// whose packages list each other, costs none. The configs past it are not followed.
const MAX_REFERENCES_NAMES = 50;

// How many references entries usabl reads from the configs of one folder, whatever they lead to. It
// bounds the loop over a list of many names that lead to configs already looked up. The entries past
// it are not read.
const MAX_REFERENCES_ENTRIES = 1000;

// Where a references entry leads, found as TypeScript finds it. TypeScript turns each backslash
// into a slash and reads the path from the folder of the config. A path that ends with .json names
// that file, and any other path names a folder, whose tsconfig.json is read. Unlike an extends, a
// name with no ./ is a path, never a package. A full path, such as /etc/tsconfig.json, and a path
// that leaves the repository are not read. Nor is a path into node_modules: it is there only after
// an install, which the CI check never runs, so it is read as a package. A name with a NUL
// character cannot be opened: no file has one.
type ReferenceTarget = { kind: 'path'; file: string; folder: boolean } | { kind: 'cannot-open' } | { kind: 'package' } | { kind: 'outside' };

function resolveReference(dir: string, entry: string): ReferenceTarget {
  const name = entry.replace(/\\/gu, '/');
  if (name.startsWith('/') || /^[A-Za-z]:\//u.test(name)) return { kind: 'outside' };
  if (name.includes('\u0000')) return { kind: 'cannot-open' };
  const joined = trimTrailingSlashes(path.normalize(path.join(dir, name)));
  if (joined === '..' || joined.startsWith('../')) return { kind: 'outside' };
  const folder = !joined.endsWith('.json');
  const file = folder ? under(joined === '.' ? '' : joined, 'tsconfig.json') : joined;
  if (file.split('/').includes('node_modules')) return { kind: 'package' };
  return { kind: 'path', file, folder };
}

/**
 * The extends chain of each config of one folder, the repository root when the folder is '', in
 * the order their paths are merged: tsconfig.json, or jsconfig.json when the folder has no
 * tsconfig.json, then tsconfig.app.json. The configs a config's references entries name come right
 * after it, each read as one more config of its own, with its own extends chain and its own
 * references. TypeScript does not pass references down an extends chain, so only a config's own
 * entries are read. Each config is looked up once, so a list that comes back to a config already
 * read ends there, and a name that leads to a config already looked up adds nothing.
 * A references list TypeScript reports an error for, or stops on, is written down as unreadable, a
 * gap the team can fix: one that is not a list, an entry that is not an object, a null entry, and an
 * entry that names something usabl cannot open as a file. An entry that is an object with no path
 * string names no config, and is skipped, as TypeScript skips it. An entry usabl does not follow for
 * a reason no committed file can fix is written down as not followed, and the run checks every
 * screen: a config that does not exist, such as one a framework writes when it sets up, a path
 * outside the repository, a config in node_modules, the configs past the fiftieth the folder's
 * lists lead to, and the entries past the thousandth.
 */
async function folderChains(
  fs: FsGlob,
  dir: string,
  found?: ChainFindings,
  // Which references entries to read. Every entry when it is absent. An entry it leaves out is not
  // read, not counted, and not noted.
  keep?: (target: ReferenceTarget) => boolean,
): Promise<TsconfigLayer[][]> {
  const chains: TsconfigLayer[][] = [];
  // Each config read, each top config found, and each config a references entry led to, read or
  // not. A config in it is not opened again, so a name that leads to it adds no read and nothing new
  // to say, and one config that failed to open gives one gap.
  const lookedUp = new Set<string>();
  let names = 0;
  let entriesRead = 0;

  const readConfig = async (file: string, opened: OpenedConfig & { kind: 'file' }): Promise<void> => {
    lookedUp.add(file);
    const chain = chainRead(found);
    const root = configRoot(file, opened.text, chain);
    if (root === null) return;
    chains.push(await layersFrom(fs, file, root, chain, [file]));
    // TypeScript reads a references that is null or absent as no references.
    const entries = root['references'];
    if (entries === undefined || entries === null) return;
    if (!Array.isArray(entries)) {
      noteUnreadable(chain, file, 'its references is not a list', 'references');
      return;
    }
    const cannotOpen = (name: string): void =>
      noteUnreadable(
        chain,
        file,
        `it references ${shownName(name)}, which usabl cannot open as a file: it may be a link that loops or leads to something that is not a file, or a name no file can have`,
        'references',
      );
    for (const entry of entries as unknown[]) {
      if (entriesRead >= MAX_REFERENCES_ENTRIES) {
        noteNotFollowed(chain, file, `its references list more entries than usabl reads from one folder, ${MAX_REFERENCES_ENTRIES}, so usabl did not read the rest`, 'references');
        break;
      }
      entriesRead += 1;
      // TypeScript reports an error for an entry that is not an object, and a null entry stops it.
      // It skips an object with no path string, with no error, and so does usabl: it names no config.
      if (!isRecord(entry)) {
        noteUnreadable(chain, file, 'its references list holds an entry that is not an object', 'references');
        continue;
      }
      const name = entry['path'];
      if (typeof name !== 'string') continue;
      const target = resolveReference(path.dirname(file), name);
      if (keep !== undefined && !keep(target)) continue;
      if (target.kind === 'outside') {
        noteNotFollowed(chain, file, `it references ${shownName(name)}, which leads outside the repository, and usabl reads only configs inside it`, 'references');
        continue;
      }
      if (target.kind === 'package') {
        noteNotFollowed(chain, file, `it references ${shownName(name)}, a config in node_modules, and usabl does not read packages from node_modules`, 'references');
        continue;
      }
      if (target.kind === 'cannot-open') {
        cannotOpen(name);
        continue;
      }
      // A name that leads to a config already looked up costs no read, so it does not count.
      if (lookedUp.has(target.file)) continue;
      if (names >= MAX_REFERENCES_NAMES) {
        noteNotFollowed(chain, file, `its references name more configs than usabl follows from one folder, ${MAX_REFERENCES_NAMES}, so usabl did not follow the rest`, 'references');
        break;
      }
      names += 1;
      lookedUp.add(target.file);
      const next = await openConfig(fs, target.file);
      if (next.kind === 'cannot-open') {
        cannotOpen(name);
        continue;
      }
      if (next.kind === 'missing') {
        if (found === undefined) continue;
        // The name as written, quoted, never the path built from it (see missingProblem).
        const what = target.folder
          ? `it references ${shownName(name)}, which names a folder with no tsconfig.json`
          : `it references ${shownName(name)}, which does not exist`;
        noteNotFollowed(chain, file, await withSetupNote(fs, found, what, target.file), 'references');
        continue;
      }
      await readConfig(next.file, next);
    }
  };

  for (const candidate of TSCONFIG_CANDIDATES) {
    let file = under(dir, candidate);
    // A config a references entry led to was read, or written down, already. One that failed to
    // open is not opened again, so it gives one gap, not a second one that names it here.
    if (lookedUp.has(file)) continue;
    let opened = await openConfig(fs, file);
    if (candidate === 'tsconfig.json' && opened.kind === 'missing') {
      file = under(dir, JSCONFIG);
      opened = await openConfig(fs, file);
    }
    // A top config that does not exist is no error: most apps have no tsconfig.app.json. One that is
    // there but that usabl cannot open as a file is read with the same guard as an extends target,
    // and gives the same result: it is written down as unreadable, a gap the team can fix. A
    // references entry that leads to it later adds nothing.
    if (opened.kind !== 'missing') lookedUp.add(file);
    if (opened.kind === 'cannot-open') noteUnopened(chainRead(found), file);
    if (opened.kind === 'file') await readConfig(file, opened);
  }
  return chains;
}

// TypeScript 5.5 and later replace ${configDir} at the start of a path option with the folder of
// the config being compiled, also when a base config sets it. The check ignores case, and the
// replacement does not, as in TypeScript, so ${CONFIGDIR}/src names a folder of that name.
const CONFIG_DIR_TEMPLATE = '${configDir}';

function startsWithConfigDir(value: string): boolean {
  return value.slice(0, CONFIG_DIR_TEMPLATE.length).toLowerCase() === CONFIG_DIR_TEMPLATE.toLowerCase();
}

// A path a config sets, written relative to the repository root: from the folder of the config
// that sets it, or, when it starts with ${configDir}, from the folder of the top config.
function configPath(value: string, layerDir: string, configDir: string): string {
  return startsWithConfigDir(value)
    ? path.normalize(path.join(configDir, value.replace(CONFIG_DIR_TEMPLATE, './')))
    : path.normalize(path.join(layerDir, value));
}

// The path aliases of a tsconfig chain. paths comes from the nearest config that sets it, whole,
// since a child's paths replace its parent's. Its targets are read from the nearest baseUrl, which
// is relative to the config that sets it, or, with no baseUrl, from the config that sets paths. A
// baseUrl or a target that starts with ${configDir} is read from the folder of the top config.
function tsconfigPathMappings(chain: readonly TsconfigLayer[]): AliasMapping[] {
  const configDir = chain[0]?.dir ?? '.';
  const pathsLayer = chain.find((layer) => isRecord(layer.compilerOptions['paths']));
  if (pathsLayer === undefined) return [];
  const paths = pathsLayer.compilerOptions['paths'] as Record<string, unknown>;
  const baseUrlLayer = chain.find((layer) => typeof layer.compilerOptions['baseUrl'] === 'string');
  const baseDir =
    baseUrlLayer === undefined
      ? pathsLayer.dir
      : configPath(baseUrlLayer.compilerOptions['baseUrl'] as string, baseUrlLayer.dir, configDir);
  // A target that starts with ${configDir} is a full path to TypeScript, so baseUrl does not apply.
  const targetOf = (target: string): string =>
    startsWithConfigDir(target)
      ? normalizeTarget(target.replace(CONFIG_DIR_TEMPLATE, './'), configDir, configDir)
      : normalizeTarget(target, baseDir, pathsLayer.dir);

  const mappings: AliasMapping[] = [];
  for (const [pattern, targets] of Object.entries(paths)) {
    if (!Array.isArray(targets) || targets.length === 0) {
      continue;
    }
    const first = targets[0];
    if (typeof first !== 'string') {
      continue;
    }
    // A single-file entry, such as "@/theme" -> "src/styles/theme.ts", maps that one specifier.
    if (!pattern.includes('*') && !first.includes('*')) {
      mappings.push({
        prefix: ensureTrailingSlashForPrefix(pattern),
        target: trimTrailingSlashes(targetOf(first)),
        exact: true,
      });
      continue;
    }
    // Otherwise only wildcard pairs like "@/*" -> "src/*" are supported.
    if (!pattern.endsWith('/*') || !first.endsWith('/*')) {
      continue;
    }
    const prefix = ensureTrailingSlashForPrefix(pattern.slice(0, -2));
    const target = targetOf(first.slice(0, -2));
    mappings.push({
      prefix,
      target: target.endsWith('/') ? target : `${target}/`,
    });
  }
  return mappings;
}

function parseViteAliasString(value: string, configDir: string): string | null {
  const trimmed = value.trim();
  if (trimmed.startsWith("'") || trimmed.startsWith('"') || trimmed.startsWith('`')) {
    const inner = trimmed.slice(1, trimmed.search(/['"`]\s*[,}]/));
    if (inner.length === 0) {
      return null;
    }
    return normalizeTarget(inner, configDir, configDir);
  }
  const resolveMatch = trimmed.match(
    /path\.resolve\(\s*__dirname\s*,\s*['"`]([^'"`]+)['"`]\s*\)/,
  );
  if (resolveMatch?.[1] !== undefined) {
    return normalizeTarget(resolveMatch[1], configDir, configDir);
  }
  return null;
}

function parseViteAliases(raw: string, configFile: string): AliasMapping[] {
  const configDir = path.dirname(configFile);
  const mappings: AliasMapping[] = [];
  const seenPrefixes = new Set<string>();

  // Only parse aliases inside the resolve block. A bare "alias:" match anywhere would let a
  // plugin option or unrelated object masquerade as resolve.alias and attribute a decoy file.
  const raw2 = extractResolveBlock(raw);
  if (raw2 === null) {
    return mappings;
  }

  // Object form: alias: { '@': './src', ... } or path.resolve(__dirname, './src'). A key may be
  // quoted or a plain name, such as tests: './src/tests'.
  const objectBlock = raw2.match(/alias\s*:\s*\{([^}]+)\}/);
  if (objectBlock?.[1] !== undefined) {
    for (const { find, replacement } of aliasObjectEntries(objectBlock[1])) {
      const target = parseViteAliasString(replacement, configDir);
      if (target === null) {
        continue;
      }
      const prefix = ensureTrailingSlashForPrefix(find);
      if (!seenPrefixes.has(prefix)) {
        seenPrefixes.add(prefix);
        mappings.push({
          prefix,
          target: target.endsWith('/') ? target : `${target}/`,
        });
      }
    }
  }

  // Array form: alias: [{ find: '@', replacement: './src' }, ...]
  const arrayEntries = raw2.matchAll(
    /\{\s*find\s*:\s*['"`]([^'"`]+)['"`]\s*,\s*replacement\s*:\s*([^}]+)\}/g,
  );
  for (const match of arrayEntries) {
    const find = match[1];
    const replacement = match[2];
    if (typeof find !== 'string' || typeof replacement !== 'string') {
      continue;
    }
    const target = parseViteAliasString(replacement, configDir);
    if (target === null) {
      continue;
    }
    const prefix = ensureTrailingSlashForPrefix(find);
    if (!seenPrefixes.has(prefix)) {
      seenPrefixes.add(prefix);
      mappings.push({
        prefix,
        target: target.endsWith('/') ? target : `${target}/`,
      });
    }
  }

  return mappings;
}

/**
 * The entries of an alias object, as the pattern below reads them, match for match: a key, quoted or
 * a plain name, a colon, and a value that is a path.resolve(...) call, a quoted string, or the text
 * up to the next comma, closing brace, or line break. The pattern took time that grew with the
 * square of the text when many values start a call or a string that never closes, and a config
 * file is text an agent can write. This reads the same entries in time that grows with the text.
 * The tests compare the two on generated text.
 *   /(?:['"`]([^'"`]+)['"`]|(?<![\w$.])([A-Za-z_$][\w$]*))\s*:\s*((?:path\.resolve\([^)]+\)|['"`][^'"`]*['"`]|[^,}\n]+))/g
 */
export function aliasObjectEntries(text: string): Array<{ find: string; replacement: string }> {
  const entries: Array<{ find: string; replacement: string }> = [];
  const after = keptSearch(text);
  let at = 0;
  while (at < text.length) {
    const entry = aliasEntryAt(text, at, after);
    if (entry === null) {
      at += 1;
      continue;
    }
    entries.push({ find: entry.find, replacement: text.slice(entry.value, entry.end) });
    at = entry.end;
  }
  return entries;
}

const QUOTE_CHARS = '\'"`';
const VALUE_END_CHARS = ',}\n';

function isQuoteChar(char: string): boolean {
  return char !== '' && QUOTE_CHARS.includes(char);
}

// JavaScript's \s, one character at a time.
function isSpaceChar(char: string): boolean {
  return char !== '' && /\s/u.test(char);
}

function isNameStart(char: string): boolean {
  return /^[A-Za-z_$]$/u.test(char);
}

function isNameChar(char: string): boolean {
  return /^[\w$]$/u.test(char);
}

/**
 * The first place at or after `from` that holds one of `chars`, or -1. Each answer is kept, since
 * it holds for every place from where it was asked up to where it was found, so a search that
 * finds nothing to the end of the text is made once, not once for each value that asks.
 */
function keptSearch(text: string): (chars: string, from: number) => number {
  const known = new Map<string, { from: number; at: number }>();
  return (chars, from) => {
    const last = known.get(chars);
    if (last !== undefined && from >= last.from && (last.at === -1 || from <= last.at)) return last.at;
    let at = -1;
    for (let index = from; index < text.length; index += 1) {
      if (chars.includes(text.charAt(index))) {
        at = index;
        break;
      }
    }
    known.set(chars, { from, at });
    return at;
  };
}

function skipSpaces(text: string, from: number): number {
  let index = from;
  while (index < text.length && isSpaceChar(text.charAt(index))) index += 1;
  return index;
}

// The entry whose key starts at `at`, or null. `value` and `end` bound the value's text.
function aliasEntryAt(
  text: string,
  at: number,
  after: (chars: string, from: number) => number,
): { find: string; value: number; end: number } | null {
  const char = text.charAt(at);
  let find: string;
  let keyEnd: number;
  if (isQuoteChar(char)) {
    const close = after(QUOTE_CHARS, at + 1);
    if (close === -1 || close === at + 1) return null;
    find = text.slice(at + 1, close);
    keyEnd = close + 1;
  } else if (isNameStart(char) && (at === 0 || !/^[\w$.]$/u.test(text.charAt(at - 1)))) {
    keyEnd = at + 1;
    while (keyEnd < text.length && isNameChar(text.charAt(keyEnd))) keyEnd += 1;
    find = text.slice(at, keyEnd);
  } else {
    return null;
  }
  const colon = skipSpaces(text, keyEnd);
  if (text.charAt(colon) !== ':') return null;
  const spacesEnd = skipSpaces(text, colon + 1);
  const value = valueAt(text, spacesEnd, after);
  if (value !== null) return { find, value: spacesEnd, end: value };
  // The pattern gives back the spaces after the colon one at a time, and a space other than a
  // line break starts a value of the third kind.
  for (let start = spacesEnd - 1; start > colon; start -= 1) {
    if (text.charAt(start) !== '\n') return { find, value: start, end: plainValueEnd(text, start, after) };
  }
  return null;
}

// Where a value that starts at `start` ends, or null when no value starts there.
function valueAt(text: string, start: number, after: (chars: string, from: number) => number): number | null {
  if (text.startsWith('path.resolve(', start)) {
    const close = after(')', start + 13);
    if (close !== -1 && close > start + 13) return close + 1;
  }
  if (isQuoteChar(text.charAt(start))) {
    const close = after(QUOTE_CHARS, start + 1);
    if (close !== -1) return close + 1;
  }
  if (start < text.length && !VALUE_END_CHARS.includes(text.charAt(start))) return plainValueEnd(text, start, after);
  return null;
}

function plainValueEnd(text: string, start: number, after: (chars: string, from: number) => number): number {
  const end = after(VALUE_END_CHARS, start);
  return end === -1 ? text.length : end;
}

// Returns the balanced-brace body of the first `resolve: { ... }` block, or null. Scoping alias
// parsing to this block is what keeps a decoy `alias:` elsewhere in the config from being read.
function extractResolveBlock(raw: string): string | null {
  const marker = raw.match(/\bresolve\s*:\s*\{/);
  if (marker?.index === undefined) {
    return null;
  }
  const start = marker.index + marker[0].length - 1;
  let depth = 0;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return raw.slice(start, i + 1);
      }
    }
  }
  return null;
}

function mergeMappings(tsconfig: AliasMapping[], vite: AliasMapping[]): AliasMapping[] {
  // Order is the resolution rule, so do not sort by prefix length. Vite is the bundler authority,
  // and its aliases apply in declaration order (first match wins), so they come first as parsed.
  // tsconfig paths fill in only prefixes Vite does not define, longest-prefix first to match how
  // TypeScript picks the most specific mapping.
  // A single-file tsconfig entry matches before any wildcard, as TypeScript reads it.
  const ordered: AliasMapping[] = [];
  const seen = new Set<string>();
  const keyOf = (mapping: AliasMapping): string => `${mapping.exact === true ? '=' : '*'}${mapping.prefix}`;
  for (const mapping of vite) {
    if (!seen.has(keyOf(mapping))) {
      seen.add(keyOf(mapping));
      ordered.push(mapping);
    }
  }
  const tsconfigByLength = [...tsconfig].sort(
    (a, b) => Number(b.exact === true) - Number(a.exact === true) || b.prefix.length - a.prefix.length,
  );
  for (const mapping of tsconfigByLength) {
    if (!seen.has(keyOf(mapping))) {
      seen.add(keyOf(mapping));
      ordered.push(mapping);
    }
  }
  return ordered;
}

export function resolveAliasSpecifier(specifier: string, mappings: AliasMapping[]): string | null {
  // First match wins, in the order the mappings were resolved (see mergeMappings). Re-sorting here
  // would break Vite's declaration-order semantics and could resolve to a different file than the
  // bundler, which is a false-coverage risk.
  for (const mapping of mappings) {
    if (mapping.exact === true) {
      if (specifier === mapping.prefix.slice(0, -1)) return path.normalize(mapping.target);
      continue;
    }
    if (!specifier.startsWith(mapping.prefix) && specifier !== mapping.prefix.slice(0, -1)) {
      continue;
    }
    const rest =
      specifier === mapping.prefix.slice(0, -1)
        ? ''
        : specifier.slice(mapping.prefix.length);
    const target = mapping.target.endsWith('/')
      ? `${mapping.target}${rest}`
      : path.join(mapping.target, rest);
    return path.normalize(target);
  }
  return null;
}

/**
 * Every path an alias import resolves to, one per set of configs that maps it, sorted and without
 * repeats. Empty when no config maps it. More than one path means the configs disagree.
 */
export function resolveAliasSpecifierEachWay(specifier: string, config: AliasConfig): string[] {
  const found = new Set<string>();
  for (const mappings of [config.mappings, ...(config.otherSources ?? [])]) {
    const resolved = resolveAliasSpecifier(specifier, mappings);
    if (resolved !== null) found.add(resolved);
  }
  return [...found].sort();
}

export function isAliasLikeSpecifier(specifier: string): boolean {
  // Only the conventional alias prefixes. A scoped npm package such as @patternfly/react-core also
  // starts with '@' but is a bare package, not an alias, so it must be ignored, not disclosed as an
  // unresolved alias. An import through any other alias, such as $lib/x or @app/x, is read as a
  // package by the plan: it is not followed and not disclosed, even when a config maps it. A screen
  // that reaches a changed file only through such an import can be left out of the plan.
  return specifier.startsWith('@/') || specifier.startsWith('~/');
}

function under(dir: string, file: string): string {
  return dir === '' ? file : `${dir}/${file}`;
}

/**
 * The nearest folder at or above a file that holds one of the named configs, climbing to the
 * repository root. The repository root ('') when no folder below it holds one. A config that is
 * there but that usabl cannot open as a file, such as a link that loops, still marks its folder,
 * and the read of the config then says it cannot be opened.
 */
async function nearestConfigDir(fs: FsGlob, fromFile: string, candidates: readonly string[]): Promise<string> {
  let dir = path.dirname(path.normalize(fromFile.replace(/^\/+/u, '')));
  while (dir !== '.' && dir !== '' && !dir.startsWith('..')) {
    for (const candidate of candidates) {
      if ((await openConfig(fs, `${dir}/${candidate}`)).kind !== 'missing') return dir;
    }
    dir = path.dirname(dir);
  }
  return '';
}

/**
 * The folders an app's aliases are read from, found by climbing from a file of the app, such as
 * its router file: the nearest folder that holds a tsconfig.json, tsconfig.app.json, or
 * jsconfig.json, and, found on its own, the nearest folder that holds a Vite config. Each is the
 * repository root ('') when no folder below it holds one. An app folder often holds only one of the
 * two, and the other then sits higher up.
 */
export async function aliasConfigDirs(fs: FsGlob, fromFile: string): Promise<{ tsconfigDir: string; viteDir: string }> {
  return {
    tsconfigDir: await nearestConfigDir(fs, fromFile, TSCONFIG_FOLDER_MARKERS),
    viteDir: await nearestConfigDir(fs, fromFile, VITE_CONFIG_CANDIDATES),
  };
}

/**
 * When the app's tsconfig folder holds jsconfig.json and neither tsconfig.json nor
 * tsconfig.app.json, the nearest folder above it, below the repository root, that holds one of
 * those two. Null otherwise. jsconfig.json marks the app folder, but before usabl read it, the
 * climb went on to that tsconfig.json, so it is read as one more set, and aliases are never read
 * from fewer places. The repository root is a set of its own.
 */
async function tsconfigDirAboveJsconfig(fs: FsGlob, tsconfigDir: string): Promise<string | null> {
  if (tsconfigDir === '') return null;
  for (const candidate of TSCONFIG_CANDIDATES) {
    if ((await openConfig(fs, under(tsconfigDir, candidate))).kind !== 'missing') return null;
  }
  const above = await nearestConfigDir(fs, tsconfigDir, TSCONFIG_CANDIDATES);
  return above === '' ? null : above;
}

// The paths of each config of one folder, one list for each config that sets any, in the order
// folderChains reads them. TypeScript compiles a file with the one config whose include holds it,
// and never merges the configs a folder holds or lists, so each config keeps its own list.
async function tsconfigListsIn(
  fs: FsGlob,
  dir: string,
  found: ChainFindings,
  keep?: (target: ReferenceTarget) => boolean,
): Promise<AliasMapping[][]> {
  return (await folderChains(fs, dir, found, keep)).map(tsconfigPathMappings).filter((list) => list.length > 0);
}

async function viteMappingsIn(fs: FsGlob, dir: string): Promise<AliasMapping[]> {
  for (const name of VITE_CONFIG_CANDIDATES) {
    const candidate = under(dir, name);
    const raw = await fs.readFile(candidate);
    if (raw !== null) return parseViteAliases(raw, candidate);
  }
  return [];
}

/**
 * The aliases set by the tsconfig and Vite config in one folder, the repository root by default,
 * with every target written relative to the repository root. A tsconfig that extends another reads
 * the paths that config sets, as the compiler does.
 */
export async function loadAliasConfig(fs: FsGlob, dir = ''): Promise<AliasConfig> {
  const found = newFindings();
  return { ...aliasConfigOf(await aliasListsFrom(fs, dir, dir, found)), ...findingFields(found) };
}

/**
 * The alias lists of one set of configs: one list for each tsconfig that sets paths, with the Vite
 * aliases first in each, or the Vite aliases alone when no tsconfig sets paths. Lists with no
 * mapping are left out.
 */
async function aliasListsFrom(
  fs: FsGlob,
  tsconfigDir: string,
  viteDir: string,
  found: ChainFindings,
  keep?: (target: ReferenceTarget) => boolean,
): Promise<AliasMapping[][]> {
  const tsconfigLists = await tsconfigListsIn(fs, tsconfigDir, found, keep);
  const viteMappings = await viteMappingsIn(fs, viteDir);
  // No invented "~/ -> ./" default. A tilde import only resolves when the project actually
  // configures it; otherwise it stays disclosed as alias-unconfigured, not silently attributed.
  const lists = tsconfigLists.length === 0 ? [viteMappings] : tsconfigLists.map((list) => mergeMappings(list, viteMappings));
  return lists.filter((list) => list.length > 0);
}

// The alias lists of every set read, as one AliasConfig: the first list is `mappings`, and each
// later list that differs from every list before it is in `otherSources`. An import is resolved
// against each list, and every file found is followed (see resolveAliasSpecifierEachWay).
function aliasConfigOf(lists: readonly AliasMapping[][]): Pick<AliasConfig, 'mappings' | 'hasAliasConfig' | 'otherSources'> {
  const seen = new Set<string>();
  const distinct = lists.filter((list) => {
    const key = JSON.stringify(list);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const [first = [], ...rest] = distinct;
  return { mappings: first, hasAliasConfig: distinct.length > 0, ...(rest.length === 0 ? {} : { otherSources: rest }) };
}

// The unreadable, unopened, unfollowedExtends, and notFollowed fields, sorted, each left out when
// it is empty, so an AliasConfig with every config read in full has the same shape it always had.
// The same file read from two places gives the same problems, and each problem is kept once.
function findingFields(found: ChainFindings): Pick<AliasConfig, 'unreadable' | 'unopened' | 'unfollowedExtends' | 'notFollowed'> {
  const listed = (map: ReadonlyMap<string, Problems>): UnfollowedExtends[] =>
    [...map.keys()]
      .sort()
      .map((file) => {
        const problems = map.get(file);
        return { ref: file, problems: [...(problems?.lines ?? [])].sort(), parts: [...(problems?.parts ?? [])].sort() };
      })
      .filter((entry) => entry.problems.length > 0);
  const unreadable = [...found.unreadable.keys()].sort();
  const unopened = [...found.unopened].sort();
  const unfollowed = listed(found.unreadable);
  const notFollowed = listed(found.notFollowed);
  return {
    ...(unreadable.length === 0 ? {} : { unreadable }),
    ...(unopened.length === 0 ? {} : { unopened }),
    ...(unfollowed.length === 0 ? {} : { unfollowedExtends: unfollowed }),
    ...(notFollowed.length === 0 ? {} : { notFollowed }),
  };
}

/**
 * The folders a bare import resolves under through a tsconfig or jsconfig baseUrl, sorted, for the
 * app a file belongs to: from the folder of the nearest tsconfig at or above the file, from the
 * folder above it when it holds only jsconfig.json, and from the repository root, as
 * loadAppAliasConfig reads them. A baseUrl is read from the nearest config in an extends chain
 * that sets it, relative to that config. A folder outside the repository is left out. Empty when
 * no config sets one.
 */
export async function loadBaseUrlDirs(fs: FsGlob, fromFile: string): Promise<string[]> {
  const { tsconfigDir } = await aliasConfigDirs(fs, fromFile);
  const above = await tsconfigDirAboveJsconfig(fs, tsconfigDir);
  const found = new Set<string>();
  // A JavaScript project sets baseUrl in jsconfig.json, which Create React App and the compiler
  // read the same way. It is read here also beside a tsconfig.json, so a test file is placed from
  // more folders, never fewer.
  for (const dir of [...new Set([tsconfigDir, ...(above === null ? [] : [above]), ''])]) {
    for (const candidate of TSCONFIG_FOLDER_MARKERS) {
      const chain = await readTsconfigChain(fs, under(dir, candidate), chainRead());
      const layer = chain.find((entry) => typeof entry.compilerOptions['baseUrl'] === 'string');
      if (layer === undefined) continue;
      const baseDir = trimTrailingSlashes(configPath(layer.compilerOptions['baseUrl'] as string, layer.dir, chain[0]?.dir ?? '.'));
      if (baseDir === '..' || baseDir.startsWith('../') || baseDir.startsWith('/')) continue;
      found.add(baseDir === '' ? '.' : baseDir);
    }
  }
  return [...found].sort();
}

/**
 * Whether a references entry leads to a config whose folder holds a file, such as the router file.
 * TypeScript applies a listed config only to the files its include holds, so in a monorepo whose
 * root lists every package, a package that does not hold the app sets no alias the app's files
 * use. A path outside the repository or in node_modules holds no file of the app. A name usabl
 * cannot open, such as one with a NUL character, is kept, so it is still a gap.
 */
function holdsFile(fromFile: string): (target: ReferenceTarget) => boolean {
  const fileDir = path.dirname(path.normalize(fromFile.replace(/^\/+/u, '')));
  return (target) => {
    if (target.kind === 'cannot-open') return true;
    if (target.kind !== 'path') return false;
    const folder = path.dirname(target.file);
    return folder === '.' || fileDir === folder || fileDir.startsWith(`${folder}/`);
  };
}

/**
 * The aliases of the app a file belongs to. The app's set comes from the nearest tsconfig and the
 * nearest Vite config at or above the file, found on their own. When either sits below the
 * repository root, the root tsconfig and Vite config are read as a second set, as usabl read them
 * before it looked in app folders, so aliases are never read from fewer places. When the app folder
 * holds only jsconfig.json, the nearest folder above it that holds a tsconfig is read as one more
 * set (see tsconfigDirAboveJsconfig). In a set from a folder above the app folder, a references
 * entry is read only when the folder of the config it leads to holds the file, so the packages a
 * monorepo root lists beside the app are left out (see holdsFile). Each tsconfig in each set keeps
 * its own list. usabl cannot run the build to learn which config applies, so an import that two
 * lists map to different places resolves each way (see resolveAliasSpecifierEachWay).
 */
export async function loadAppAliasConfig(fs: FsGlob, fromFile: string): Promise<AliasConfig> {
  const { tsconfigDir, viteDir } = await aliasConfigDirs(fs, fromFile);
  // One set of findings for every set of configs, so a config read from two sets is named once.
  const found = newFindings();
  const lists = await aliasListsFrom(fs, tsconfigDir, viteDir, found);
  // A folder above the app folder holds configs for more than the app, so only its own configs and
  // the listed configs whose folder holds the file are read there.
  const above = await tsconfigDirAboveJsconfig(fs, tsconfigDir);
  if (above !== null) lists.push(...(await aliasListsFrom(fs, above, viteDir, found, holdsFile(fromFile))));
  if (tsconfigDir !== '' || viteDir !== '') lists.push(...(await aliasListsFrom(fs, '', '', found, holdsFile(fromFile))));
  return { ...aliasConfigOf(lists), ...findingFields(found) };
}
