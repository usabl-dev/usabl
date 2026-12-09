/**
 * Alias configuration discovery for import-graph coverage planning.
 * Reads tsconfig paths and Vite resolve.alias only. It must never guess
 * dynamic alias expressions or traverse package imports.
 */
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
  // Mappings from other configs that also apply, each list in its own resolution order. An import
  // is resolved against `mappings` and against each of these, and when they disagree every file
  // found is followed. Absent when only one set of configs was read.
  otherSources?: AliasMapping[][];
  // The tsconfig files TypeScript would report an error for, sorted: one that does not parse, even
  // with comments and trailing commas allowed, or whose root is not an object, and one whose
  // extends usabl could not follow because TypeScript could not either. Absent when every config
  // it read was read in full.
  unreadable?: string[];
  // For each file in `unreadable` whose own text was read but whose extends could not be followed,
  // why, one line for each problem, sorted by file. A file in `unreadable` not named here did not
  // parse.
  unfollowedExtends?: UnfollowedExtends[];
}

export interface UnfollowedExtends {
  ref: string;
  problems: string[];
}

const TSCONFIG_CANDIDATES = ['tsconfig.json', 'tsconfig.app.json'];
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

// What a chain read writes down: each config it read, so a base two parents extend is read once,
// and each config TypeScript would report an error for, with why when the error is in its extends.
// An empty list of problems means the file did not parse.
interface ChainRead {
  seen: Set<string>;
  unreadable?: Map<string, string[]>;
}

function noteUnreadable(read: ChainRead, file: string, problem?: string): void {
  if (read.unreadable === undefined) return;
  const problems = read.unreadable.get(file) ?? [];
  if (problem !== undefined) problems.push(problem);
  read.unreadable.set(file, problems);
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
// does not end with .json already, and it is an error when neither is a file. An empty string is an
// error. Any other name is a package, which TypeScript reads through node_modules and usabl does
// not read. A path that leaves the repository is never read.
type ExtendsTarget =
  | { kind: 'file'; file: string; text: string }
  | { kind: 'missing'; tried: string[] }
  | { kind: 'empty' }
  | { kind: 'not-read' };

async function resolveExtends(fs: FsGlob, dir: string, entry: string): Promise<ExtendsTarget> {
  const name = entry.replace(/\\/gu, '/');
  if (name === '') return { kind: 'empty' };
  if (!name.startsWith('./') && !name.startsWith('../')) return { kind: 'not-read' };
  const joined = path.normalize(path.join(dir, name));
  // The folder that holds the config is no file, and the name TypeScript tries next, the folder's
  // own name with .json added, sits outside it.
  if (joined === '.' || joined === '..' || joined.startsWith('../')) return { kind: 'not-read' };
  const tried = joined.endsWith('.json') ? [joined] : [joined, `${joined}.json`];
  for (const file of tried) {
    const text = await readConfigText(fs, file);
    if (text !== null) return { kind: 'file', file, text };
  }
  return { kind: 'missing', tried };
}

function isConfigObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !Array.isArray(value);
}

// The configs a tsconfig extends, nearest first, the way TypeScript merges them: the file's own
// options win over what it extends, and in an extends list a later entry wins over an earlier one.
// Only a relative path is followed. A package name such as @tsconfig/node20 resolves through
// node_modules, which usabl does not read, and a path that leaves the repository is never read. A
// config is read as JSON with comments and trailing commas, and decoded, as the compiler reads it.
// Each config TypeScript would report an error for is added to `unreadable`, so the run can say
// so: one that does not parse or whose root is not an object, and one whose extends names a file
// that does not exist, comes back to a config already in its chain, is empty, or is not a string.
// A top-level config that does not exist is no error: most apps have no tsconfig.app.json.
async function readTsconfigChain(fs: FsGlob, file: string, read: ChainRead): Promise<TsconfigLayer[]> {
  const text = await readConfigText(fs, file);
  if (text === null) return [];
  return readTsconfigLayers(fs, file, text, read, [file]);
}

async function readTsconfigLayers(
  fs: FsGlob,
  file: string,
  text: string,
  read: ChainRead,
  // The configs from the top of the chain down to this one, this one last.
  stack: readonly string[],
): Promise<TsconfigLayer[]> {
  read.seen.add(file);
  const parsed = parseJsonWithComments(text)?.value;
  if (!isConfigObject(parsed)) {
    noteUnreadable(read, file);
    return [];
  }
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
    const target = await resolveExtends(fs, dir, parent);
    if (target.kind === 'not-read') continue;
    if (target.kind === 'empty') {
      noteUnreadable(read, file, 'its extends names an empty string');
      continue;
    }
    if (target.kind === 'missing') {
      const [asWritten, withJson] = target.tried;
      noteUnreadable(
        read,
        file,
        withJson === undefined
          ? `it extends ${asWritten}, and that file does not exist`
          : `it extends ${asWritten}, and neither ${asWritten} nor ${withJson} exists`,
      );
      continue;
    }
    if (stack.includes(target.file)) {
      noteUnreadable(read, file, `its extends chain comes back to ${target.file}, a config already in that chain`);
      continue;
    }
    if (read.seen.has(target.file) || read.seen.size >= MAX_EXTENDS_DEPTH) continue;
    layers.push(...(await readTsconfigLayers(fs, target.file, target.text, read, [...stack, target.file])));
  }
  return layers;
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
  // unresolved alias. Non-conventional configured aliases stay unresolved (disclosed), which is the
  // safe direction.
  return specifier.startsWith('@/') || specifier.startsWith('~/');
}

function under(dir: string, file: string): string {
  return dir === '' ? file : `${dir}/${file}`;
}

/**
 * The nearest folder at or above a file that holds one of the named configs, climbing to the
 * repository root. The repository root ('') when no folder below it holds one.
 */
async function nearestConfigDir(fs: FsGlob, fromFile: string, candidates: readonly string[]): Promise<string> {
  let dir = path.dirname(path.normalize(fromFile.replace(/^\/+/u, '')));
  while (dir !== '.' && dir !== '' && !dir.startsWith('..')) {
    for (const candidate of candidates) {
      if ((await fs.readFile(`${dir}/${candidate}`)) !== null) return dir;
    }
    dir = path.dirname(dir);
  }
  return '';
}

/**
 * The folders an app's aliases are read from, found by climbing from a file of the app, such as
 * its router file: the nearest folder that holds a tsconfig, and, found on its own, the nearest
 * folder that holds a Vite config. Each is the repository root ('') when no folder below it holds
 * one. An app folder often holds only one of the two, and the other then sits higher up.
 */
export async function aliasConfigDirs(fs: FsGlob, fromFile: string): Promise<{ tsconfigDir: string; viteDir: string }> {
  return {
    tsconfigDir: await nearestConfigDir(fs, fromFile, TSCONFIG_CANDIDATES),
    viteDir: await nearestConfigDir(fs, fromFile, VITE_CONFIG_CANDIDATES),
  };
}

async function tsconfigMappingsIn(fs: FsGlob, dir: string, unreadable: Map<string, string[]>): Promise<AliasMapping[]> {
  const mappings: AliasMapping[] = [];
  for (const candidate of TSCONFIG_CANDIDATES) {
    mappings.push(...tsconfigPathMappings(await readTsconfigChain(fs, under(dir, candidate), { seen: new Set(), unreadable })));
  }
  return mappings;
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
  return loadAliasConfigFrom(fs, dir, dir);
}

async function loadAliasConfigFrom(fs: FsGlob, tsconfigDir: string, viteDir: string): Promise<AliasConfig> {
  const unreadable = new Map<string, string[]>();
  const tsconfigMappings = await tsconfigMappingsIn(fs, tsconfigDir, unreadable);
  const viteMappings = await viteMappingsIn(fs, viteDir);
  // No invented "~/ -> ./" default. A tilde import only resolves when the project actually
  // configures it; otherwise it stays disclosed as alias-unconfigured, not silently attributed.
  return {
    mappings: mergeMappings(tsconfigMappings, viteMappings),
    hasAliasConfig: tsconfigMappings.length > 0 || viteMappings.length > 0,
    ...withUnreadable(unreadable),
  };
}

// The unreadable and unfollowedExtends fields, sorted, or nothing when no config was unreadable,
// so an AliasConfig with every config read has the same shape it always had. The same file read
// from two places gives the same problems, so each problem is kept once.
function withUnreadable(
  ...sources: Array<ReadonlyMap<string, readonly string[]> | Pick<AliasConfig, 'unreadable' | 'unfollowedExtends'>>
): Pick<AliasConfig, 'unreadable' | 'unfollowedExtends'> {
  const merged = new Map<string, Set<string>>();
  const add = (file: string, problems: readonly string[]): void => {
    const known = merged.get(file) ?? new Set<string>();
    for (const problem of problems) known.add(problem);
    merged.set(file, known);
  };
  for (const source of sources) {
    if (source instanceof Map) {
      for (const [file, problems] of source) add(file, problems);
      continue;
    }
    const fields = source as Pick<AliasConfig, 'unreadable' | 'unfollowedExtends'>;
    for (const file of fields.unreadable ?? []) add(file, []);
    for (const { ref, problems } of fields.unfollowedExtends ?? []) add(ref, problems);
  }
  const files = [...merged.keys()].sort();
  if (files.length === 0) return {};
  const unfollowed = files
    .filter((file) => (merged.get(file)?.size ?? 0) > 0)
    .map((file) => ({ ref: file, problems: [...(merged.get(file) ?? [])].sort() }));
  return { unreadable: files, ...(unfollowed.length === 0 ? {} : { unfollowedExtends: unfollowed }) };
}

/**
 * The folders a bare import resolves under through a tsconfig or jsconfig baseUrl, sorted, for the
 * app a file belongs to: from the folder of the nearest tsconfig at or above the file and from the
 * repository root, as loadAppAliasConfig reads them. A baseUrl is read from the nearest config in an
 * extends chain that sets it, relative to that config. A folder outside the repository is left out.
 * Empty when no config sets one.
 */
export async function loadBaseUrlDirs(fs: FsGlob, fromFile: string): Promise<string[]> {
  const { tsconfigDir } = await aliasConfigDirs(fs, fromFile);
  const found = new Set<string>();
  // A JavaScript project sets baseUrl in jsconfig.json, which Create React App and the compiler
  // read the same way.
  for (const dir of [...new Set([tsconfigDir, ''])]) {
    for (const candidate of [...TSCONFIG_CANDIDATES, 'jsconfig.json']) {
      const chain = await readTsconfigChain(fs, under(dir, candidate), { seen: new Set() });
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
 * The aliases of the app a file belongs to. The app's set comes from the nearest tsconfig and the
 * nearest Vite config at or above the file, found on their own. When either sits below the
 * repository root, the root tsconfig and Vite config are read as a second set, as usabl read them
 * before it looked in app folders, so aliases are never read from fewer places. usabl cannot run
 * the build to learn which set wins, so an import the two sets map to different places resolves
 * both ways (see resolveAliasSpecifierEachWay).
 */
export async function loadAppAliasConfig(fs: FsGlob, fromFile: string): Promise<AliasConfig> {
  const { tsconfigDir, viteDir } = await aliasConfigDirs(fs, fromFile);
  const app = await loadAliasConfigFrom(fs, tsconfigDir, viteDir);
  if (tsconfigDir === '' && viteDir === '') return app;
  const root = await loadAliasConfig(fs);
  const unreadable = withUnreadable(app, root);
  if (!root.hasAliasConfig || JSON.stringify(root.mappings) === JSON.stringify(app.mappings)) return { ...app, ...unreadable };
  return { ...app, hasAliasConfig: true, otherSources: [root.mappings], ...unreadable };
}
