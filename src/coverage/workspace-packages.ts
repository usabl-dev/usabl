/**
 * Workspace package changes for coverage planning, in a monorepo.
 *
 * A config drafted for one app folder, such as packages/admin, has uiFileGlobs inside that folder.
 * A change in another workspace package the app imports, such as a shared component library,
 * matches none of them, so the planner would read it as nothing to check while the app renders the
 * changed component. This module finds those changes and returns a coverage gap for each one.
 *
 * It does not map such a change to screens. The import graph follows relative and alias imports
 * only, and a bare package import resolves through the package's own manifest: its exports
 * conditions, main or module fields, and often built output that is not in the repository. usabl
 * cannot read that soundly from source text, and a wrong guess would scan fewer screens than render
 * the change while the run reads as covered. A gap names the package and the fix instead.
 *
 * It must never decide a verdict. A package it cannot read is counted as one the app depends on,
 * because counting it can only turn nothing to check into a gap.
 */
import { posix as path } from 'node:path';
import yaml from 'js-yaml';
import type { CoverageGap, FsGlob, UsablConfig } from '../contracts/index.js';
import { FS_GLOB_BOUND, fsGlobBoundProblem, globUnderFolder } from '../deps/fs-glob-reading.js';
import { trimTrailingSlashes } from '../primitives/trailing-text.js';
import { countBraceExpansions } from '../primitives/match-glob.js';
import { type AliasConfig, type AliasMapping, loadAliasConfig } from './alias-config.js';
import { mentionsPackage } from './import-graph.js';

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

interface PackageManifest {
  // The folder, relative to the repository root, with no trailing slash. The root is ''.
  dir: string;
  // Null when package.json could not be read or names no package.
  name: string | null;
  // The names this package depends on, or null when its package.json could not be read. A
  // dependency declared under another name, such as "ui": "npm:@org/shared@1", adds the real name.
  dependencies: Set<string> | null;
  // The folders, relative to the repository root, that a file:, link:, portal:, or workspace: path
  // dependency points at.
  dependencyDirs: Set<string>;
}

// A root manifest or pnpm-workspace.yaml that exists and cannot be read. The workspace packages
// are then unknown, so any changed file may sit in one the app depends on.
class UnreadableWorkspaceRoot extends Error {
  constructor(readonly file: string, readonly problem: string) {
    super(`${file} ${problem}`);
  }
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A list of patterns, or the reason it is not one. Absent is an empty list.
function patternList(value: unknown): string[] | null {
  if (value === undefined) return [];
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value : null;
}

// The workspace patterns of the repository: package.json "workspaces", as a list (npm, Yarn, Bun)
// or as { packages: [...] } (Yarn), and the packages list of pnpm-workspace.yaml. Throws
// UnreadableWorkspaceRoot when either file exists and cannot be read, or holds the field in a shape
// no package manager reads. A missing file lists no packages.
async function workspacePatterns(read: (file: string) => Promise<string | null>, bound: GlobBound): Promise<string[]> {
  const patterns: string[] = [];
  const rawRoot = await read('package.json');
  if (rawRoot !== null) {
    const root = parseJsonObject(rawRoot);
    if (root === null) throw new UnreadableWorkspaceRoot('package.json', 'is not a JSON object');
    const workspaces = root['workspaces'];
    const listed = isRecord(workspaces) ? patternList(workspaces['packages']) : patternList(workspaces);
    if (listed === null) throw new UnreadableWorkspaceRoot('package.json', 'has a "workspaces" field that is not a list of patterns');
    checkGlobBound('package.json', listed, bound);
    patterns.push(...listed);
  }
  const pnpm = await read('pnpm-workspace.yaml');
  if (pnpm !== null) {
    let parsed: unknown;
    try {
      parsed = yaml.load(pnpm, { schema: yaml.FAILSAFE_SCHEMA });
    } catch {
      throw new UnreadableWorkspaceRoot('pnpm-workspace.yaml', 'is not valid YAML');
    }
    // An empty file lists no packages.
    if (parsed !== undefined && parsed !== null) {
      const listed = isRecord(parsed) ? patternList(parsed['packages']) : null;
      if (listed === null) throw new UnreadableWorkspaceRoot('pnpm-workspace.yaml', 'does not hold a "packages" list of patterns');
      checkGlobBound('pnpm-workspace.yaml', listed, bound);
      patterns.push(...listed);
    }
  }
  return patterns;
}

// A path inside the repository, normalized, or null for one that is absolute or leaves it.
function insideRepository(file: string): string | null {
  if (path.isAbsolute(file)) return null;
  const normalized = path.normalize(file);
  return normalized === '..' || normalized.startsWith('../') ? null : normalized;
}

function cleanPattern(pattern: string): string {
  return trimTrailingSlashes(pattern.trim().replace(/^\.\//u, ''));
}

function isInstalledPath(file: string): boolean {
  return file.split('/').includes('node_modules');
}

// The glob that lists the package.json of each folder a workspace pattern names, or null for a
// pattern that is never globbed. A leading ! is left out: it marks folders to remove.
function manifestGlob(raw: string): string | null {
  const trimmed = raw.trim();
  // Node's glob reads every \ as /, so every check below reads the pattern the same way.
  const pattern = cleanPattern((trimmed.startsWith('!') ? trimmed.slice(1) : raw).replace(/\\/gu, '/'));
  if (pattern === '') return null;
  // A pattern that names a path outside the repository is past the glob bound, so the root reads
  // as unreadable (see checkGlobBound), and it is never globbed: one that starts with /, one that
  // climbs above the repository with .., such as ../outside/* or {..,packages/*}, and one that
  // starts with a drive such as C:. Each brace expansion is checked too.
  return `${pattern}/package.json`;
}

// The file system adapter does not run a glob past its bound (see deps/fs-glob-reading.ts), such
// as one with an extglob group, which can take Node's fs.glob a very long time to match. The
// packages such a pattern names are then unknown, so the root reads as one usabl cannot read,
// never as one that names no package.
// The list's size is agent input too, so a list of more than MAX_WORKSPACE_ENTRIES entries, or an
// entry longer than the glob bound, is past the bound before any entry is read: reading a very
// long entry, or very many, could hold the event loop past the stop hook's deadline.
const MAX_WORKSPACE_ENTRIES = 1000;

// Reading an entry the way Node does compares each pair of its brace expansions part by part, so
// one entry with 256 expansions and many parts takes about half a second, and many such entries
// could hold the event loop past the stop hook's deadline. The whole list is bounded first: at
// most MAX_WORKSPACE_EXPANSIONS expansions, and MAX_WORKSPACE_CHARACTERS characters of expansions,
// in all. Each expansion counts as long as its entry. An entry whose braces this count cannot read
// counts as the most expansions one entry may have.
const MAX_WORKSPACE_EXPANSIONS = 4096;
const MAX_WORKSPACE_CHARACTERS = 262_144;

function listExpansionProblem(listed: readonly string[]): string | null {
  let expansions = 0;
  let characters = 0;
  for (const raw of listed) {
    const count = countBraceExpansions(raw.replace(/\\/gu, '/')) ?? FS_GLOB_BOUND.expansions;
    expansions += count;
    characters += count * raw.length;
  }
  if (expansions > MAX_WORKSPACE_EXPANSIONS || characters > MAX_WORKSPACE_CHARACTERS) {
    return 'lists workspace patterns whose brace groups expand to more than 4,096 patterns, or 262,144 characters, in all';
  }
  return null;
}

// Why the reader that runs the patterns would not run one, or null. See FsGlob.globBoundProblem.
type GlobBound = (pattern: string) => string | null;

// The bound question for the reader that runs the patterns: its own answer, for the platform it
// reads as, or Node's for the platform Node runs on.
function boundOf(fs: FsGlob): GlobBound {
  return fs.globBoundProblem === undefined ? (pattern) => fsGlobBoundProblem(pattern) : fs.globBoundProblem.bind(fs);
}

function checkGlobBound(file: string, listed: readonly string[], bound: GlobBound): void {
  if (listed.length > MAX_WORKSPACE_ENTRIES) {
    throw new UnreadableWorkspaceRoot(file, `lists ${listed.length} workspace patterns, more than the 1,000 entries usabl reads`);
  }
  for (const raw of listed) {
    if (raw.length > FS_GLOB_BOUND.length) {
      throw new UnreadableWorkspaceRoot(
        file,
        `lists the workspace pattern "${raw.slice(0, 200)}", which usabl does not run because it is longer than 1,024 characters`,
      );
    }
  }
  const total = listExpansionProblem(listed);
  if (total !== null) throw new UnreadableWorkspaceRoot(file, total);
  for (const raw of listed) {
    const glob = manifestGlob(raw);
    const problem = glob === null ? null : bound(glob);
    if (problem !== null) {
      throw new UnreadableWorkspaceRoot(file, `lists the workspace pattern "${raw.slice(0, 200)}", which usabl does not run because ${problem}`);
    }
  }
}

// The folders the workspace patterns name, each one that holds a package.json. A pattern that
// starts with ! removes the folders it names, as npm, Yarn, and pnpm read it.
async function workspaceDirs(fs: FsGlob, patterns: string[]): Promise<string[]> {
  const included = new Set<string>();
  const excluded = new Set<string>();
  for (const raw of patterns) {
    const negated = raw.trim().startsWith('!');
    const glob = manifestGlob(raw);
    if (glob === null) continue;
    for (const found of await fs.glob([glob])) {
      // Whatever the pattern, a result outside the repository is never read.
      const manifest = insideRepository(found);
      if (manifest === null || isInstalledPath(manifest)) continue;
      (negated ? excluded : included).add(path.dirname(manifest));
    }
  }
  return [...included].filter((dir) => !excluded.has(dir) && dir !== '.' && dir !== '').sort();
}

// What a dependency value points at besides its key: the real package name of an alias, such as
// workspace:@org/shared@* or npm:@org/shared@^1, or the folder of a path, such as file:../shared.
// A path is read from the declaring package's folder, and one that leaves the repository names no
// workspace package.
function dependencyTarget(value: unknown, fromDir: string): { name: string } | { dir: string } | null {
  if (typeof value !== 'string') return null;
  const spec = value.trim();
  const protocol = /^(workspace|npm|file|link|portal):(.*)$/u.exec(spec);
  if (protocol === null) return null;
  const [, kind, rest = ''] = protocol;
  const isPath = kind === 'file' || kind === 'link' || kind === 'portal' || rest.startsWith('.') || rest.startsWith('/');
  if (isPath) {
    if (rest.startsWith('/')) return null;
    const dir = insideRepository(trimTrailingSlashes(path.join(fromDir === '' ? '.' : fromDir, rest)));
    return dir === null ? null : { dir: dir === '.' ? '' : dir };
  }
  // A name, then an optional @range. A scoped name keeps its leading @.
  const named = /^(@[^/@\s]+\/[^@\s]+|[^@\s][^@\s]*)(?:@.*)?$/u.exec(rest);
  if (named === null || named[1] === undefined) return null;
  // workspace:* and workspace:^1.0.0 name no package: the key is the name.
  return /^[*^~<>=0-9]/u.test(named[1]) ? null : { name: named[1] };
}

async function readManifest(read: (file: string) => Promise<string | null>, dir: string): Promise<PackageManifest> {
  const parsed = parseJsonObject(await read(dir === '' ? 'package.json' : `${dir}/package.json`));
  const dependencyDirs = new Set<string>();
  if (parsed === null) return { dir, name: null, dependencies: null, dependencyDirs };
  const name = typeof parsed['name'] === 'string' && parsed['name'] !== '' ? parsed['name'] : null;
  const dependencies = new Set<string>();
  for (const field of DEPENDENCY_FIELDS) {
    const deps = parsed[field];
    if (isRecord(deps)) {
      for (const [dependency, value] of Object.entries(deps)) {
        dependencies.add(dependency);
        const target = dependencyTarget(value, dir);
        if (target === null) continue;
        if ('name' in target) dependencies.add(target.name);
        else dependencyDirs.add(target.dir);
      }
    }
  }
  return { dir, name, dependencies, dependencyDirs };
}

// The manifest as the tree has it, joined with the manifest at the trusted ref when one is given.
// A change can remove the dependency that links the app to a package in the same change that edits
// the package, so the dependencies of either version count. A package.json the trusted ref does not
// have adds nothing.
async function readManifestBoth(fs: FsGlob, trusted: TrustedRead | undefined, dir: string): Promise<PackageManifest> {
  const tree = await readManifest((file) => fs.readFile(file), dir);
  if (trusted === undefined) return tree;
  const file = dir === '' ? 'package.json' : `${dir}/package.json`;
  if ((await trusted(file)) === null) return tree;
  const base = await readManifest(trusted, dir);
  const dependencies = tree.dependencies === null || base.dependencies === null ? null : new Set([...tree.dependencies, ...base.dependencies]);
  return {
    dir,
    name: tree.name ?? base.name,
    dependencies,
    dependencyDirs: new Set([...tree.dependencyDirs, ...base.dependencyDirs]),
  };
}

function isInside(file: string, dir: string): boolean {
  return dir === '' || file.startsWith(`${dir}/`);
}

// The deepest package folder a path sits in. Packages can nest, and a file belongs to the nearest.
function ownerOf(file: string, packages: readonly PackageManifest[]): PackageManifest | null {
  let owner: PackageManifest | null = null;
  for (const candidate of packages) {
    if (isInside(file, candidate.dir) && (owner === null || candidate.dir.length > owner.dir.length)) {
      owner = candidate;
    }
  }
  return owner;
}

// The part of a glob before its first segment with glob syntax, such as packages/admin/src for
// packages/admin/src/**/*.tsx. It names a folder every match sits in.
function staticPrefix(glob: string): string {
  const segments: string[] = [];
  for (const segment of glob.split('/')) {
    if (/[*?[\]{}!]/u.test(segment)) break;
    segments.push(segment);
  }
  return segments.join('/');
}

// The folder every match of a uiFileGlobs pattern sits in. For a glob, that is the part before its
// first segment with glob syntax, such as packages/admin/src for packages/admin/src/**/*.tsx. A
// pattern with no glob syntax names one file, such as src/App.tsx, so it is the file's folder. A
// file is never read as a folder: <file>/package.json cannot exist, and the disk refuses the read.
// A pattern that ends with / names a folder, so it stays as written. Each climb to a package.json
// starts here, so the climbs agree.
export function patternFolder(glob: string): string {
  const segments: string[] = [];
  for (const segment of glob.split('/')) {
    if (/[*?[\]{}!]/u.test(segment)) return segments.join('/');
    segments.push(segment);
  }
  return glob.endsWith('/') ? glob : path.dirname(glob);
}

// The packages the config points into: the one the router file sits in, the ones the uiFileGlobs
// folders sit in, and the ones that hold a surface's files. Those are the app being checked.
function appPackages(config: UsablConfig, packages: readonly PackageManifest[]): PackageManifest[] {
  const anchors = [
    config.discovery.routerFile,
    ...config.uiFileGlobs.map((glob) => `${staticPrefix(glob)}/`),
    ...config.surfaces.flatMap((surface) => surface.files),
  ];
  const found = new Map<string, PackageManifest>();
  for (const anchor of anchors) {
    const owner = ownerOf(anchor.replace(/^\/+/u, ''), packages);
    if (owner !== null) found.set(owner.dir, owner);
  }
  return [...found.values()];
}

const SOURCE_EXTENSIONS = ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte'];
const SOURCE_PATTERNS = SOURCE_EXTENSIONS.map((extension) => `**/*.${extension}`);

/**
 * The files with a source extension under a package folder, as globUnderFolder lists them, or null
 * when the reader cannot list them. A glob from the repository root walks all of node_modules,
 * where an install keeps thousands of source files that are dropped after they are listed. So for
 * the root package, when the reader can list a folder, the root's own files and each folder in it
 * are listed apart, and node_modules is never entered. The glob's ** enters no folder whose name
 * starts with a dot and follows no symbolic link to a folder, so neither is entered here either,
 * and the files listed are the same.
 */
async function sourceFilesUnder(fs: FsGlob, dir: string): Promise<string[] | null> {
  const entries = dir === '' && fs.folderKinds !== undefined ? await fs.folderKinds('') : null;
  if (entries === null) return globUnderFolder(fs, dir, SOURCE_PATTERNS);
  const found = await globUnderFolder(fs, '', SOURCE_EXTENSIONS.map((extension) => `*.${extension}`));
  if (found === null) return null;
  for (const [name, kind] of entries) {
    if (kind !== 'folder' || name === 'node_modules' || name.startsWith('.')) continue;
    let under: string[] | null;
    try {
      under = await globUnderFolder(fs, name, SOURCE_PATTERNS);
    } catch {
      // A folder the reader refuses to list, such as one whose name is not valid UTF-8, may hold
      // any import, so the caller reads its files as unknown.
      return null;
    }
    if (under === null) return null;
    found.push(...under);
  }
  return found;
}

// What a package links to without declaring it: the names its source files import, and the
// folders its path aliases point into. With npm, Yarn classic, or Bun hoisting, a package can import
// another workspace package it does not list, and a tsconfig paths or Vite alias can point into one.
// Both run, so both count. A source file the glob found but that cannot be read may import any
// package, so it makes everything count.
interface Undeclared {
  sources: string[] | null;
  aliasTargets: string[];
}

async function undeclaredLinks(fs: FsGlob, pkg: PackageManifest, workspace: readonly PackageManifest[]): Promise<Undeclared> {
  const prefix = pkg.dir === '' ? '' : `${pkg.dir}/`;
  // The folder comes from the disk, so its name is read as plain text, never as a pattern. A
  // package whose sources cannot be listed that way may import any package.
  const found = await sourceFilesUnder(fs, pkg.dir);
  if (found === null) return { sources: null, aliasTargets: [] };
  const sources: string[] = [];
  for (const raw of found) {
    const file = insideRepository(raw);
    // A file in node_modules is installed code, and a file in a nested package is that package's.
    if (file === null || isInstalledPath(file) || ownerOf(file, workspace)?.dir !== pkg.dir) continue;
    const text = await fs.readFile(file);
    if (text === null) return { sources: null, aliasTargets: [] };
    sources.push(text);
  }
  // The package's own configs, read the way init reads an app's, and the repository root's.
  const scoped: FsGlob = {
    readFile: (file) => fs.readFile(`${prefix}${file}`),
    glob: (patterns) => fs.glob(patterns),
    ...(fs.globBoundProblem === undefined ? {} : { globBoundProblem: fs.globBoundProblem.bind(fs) }),
    ...(fs.globUnder === undefined ? {} : { globUnder: fs.globUnder.bind(fs) }),
  };
  // Every list counts: each tsconfig keeps its own aliases, and any of them may link the package.
  const everyMapping = (config: AliasConfig): AliasMapping[] => [config.mappings, ...(config.otherSources ?? [])].flat();
  const aliasTargets = everyMapping(await loadAliasConfig(scoped)).map(({ target }) => path.normalize(path.join(pkg.dir === '' ? '.' : pkg.dir, target)));
  if (pkg.dir !== '') aliasTargets.push(...everyMapping(await loadAliasConfig(fs)).map(({ target }) => path.normalize(target)));
  return { sources, aliasTargets };
}

function dependsOn(current: PackageManifest, links: Undeclared, candidate: PackageManifest): boolean {
  if (current.dependencies === null || candidate.name === null || links.sources === null) return true;
  if (current.dependencies.has(candidate.name) || current.dependencyDirs.has(candidate.dir)) return true;
  if (links.aliasTargets.some((target) => isInside(trimTrailingSlashes(target), candidate.dir) || trimTrailingSlashes(target) === candidate.dir)) {
    return true;
  }
  const name = candidate.name;
  return links.sources.some((source) => mentionsPackage(source, name));
}

// Every workspace package the app packages depend on, directly or through another workspace
// package. A package whose manifest could not be read may depend on any of them, so all count. The
// source scan runs only for a package that leaves a changed package unreached by declarations.
async function dependencyClosure(
  fs: FsGlob,
  apps: readonly PackageManifest[],
  workspace: readonly PackageManifest[],
  changedOwners: ReadonlySet<string>,
): Promise<Map<string, PackageManifest>> {
  const reached = new Map<string, PackageManifest>();
  const queue = [...apps];
  const visited = new Set<string>();
  const declaredOnly: Undeclared = { sources: [], aliasTargets: [] };
  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    if (visited.has(current.dir)) continue;
    visited.add(current.dir);
    const others = workspace.filter((candidate) => candidate.dir !== current.dir);
    const needsScan = others.some((candidate) => changedOwners.has(candidate.dir) && !reached.has(candidate.dir) && !dependsOn(current, declaredOnly, candidate));
    const links = needsScan ? await undeclaredLinks(fs, current, workspace) : declaredOnly;
    for (const candidate of others) {
      if (!dependsOn(current, links, candidate)) continue;
      if (!reached.has(candidate.dir)) reached.set(candidate.dir, candidate);
      queue.push(candidate);
    }
  }
  return reached;
}

// Markdown files are documentation, not code an app renders.
function isDocumentation(file: string): boolean {
  return /\.md$/iu.test(file);
}

function gapFor(file: string, pkg: PackageManifest, apps: readonly PackageManifest[]): CoverageGap {
  const appNames = apps
    .map((app) => (app.dir === '' ? 'the app at the repository root' : app.dir))
    .sort()
    .join(', ');
  const label = pkg.name === null ? `the workspace package in ${pkg.dir}` : `the workspace package ${pkg.name} in ${pkg.dir}`;
  const read =
    pkg.name === null ? ` Its package.json could not be read, so usabl counts it as one ${appNames} depends on.` : '';
  return {
    ref: file,
    state: 'not-covered',
    reason:
      `This file is in ${label}, which ${appNames} depends on, and it is not in uiFileGlobs.${read} ` +
      'The app may render it, but usabl cannot tell which screens do, so it did not check this change. ' +
      `To check it, add the package's source to uiFileGlobs, such as ${pkg.dir}/src/**/*.tsx, and list the ` +
      "file in the files of each surface that renders it.",
  };
}

function unreadableRootGap(file: string, unreadable: UnreadableWorkspaceRoot, refLabel: string): CoverageGap {
  return {
    ref: file,
    state: 'not-covered',
    reason:
      `usabl could not read the workspace packages of this repository: ${unreadable.file}${refLabel} ${unreadable.problem}. ` +
      'This file may sit in a workspace package the app renders, so usabl did not check this change. ' +
      `Fix ${unreadable.file}, then run usabl again.`,
  };
}

/**
 * The folders of the workspace packages the repository root lists, in package.json "workspaces"
 * and pnpm-workspace.yaml, sorted. Empty when the root lists none or cannot be read: a caller that
 * only adds notes reads that as nothing more to name.
 */
export async function workspacePackageDirs(fs: FsGlob): Promise<string[]> {
  try {
    return await workspaceDirs(fs, [...new Set(await workspacePatterns((file) => fs.readFile(file), boundOf(fs)))]);
  } catch (err) {
    if (err instanceof UnreadableWorkspaceRoot) return [];
    throw err;
  }
}

/**
 * The workspace patterns the repository root lists in the tree and at the trusted ref, read once
 * so that each folder path is then tested against them without reading again. Null when either
 * root cannot be read, since its packages are then unknown.
 */
export async function workspaceReachPatterns(fs: FsGlob, trusted: TrustedRead | undefined): Promise<string[] | null> {
  const patterns: string[] = [];
  try {
    patterns.push(...(await workspacePatterns((file) => fs.readFile(file), boundOf(fs))));
    if (trusted !== undefined) patterns.push(...(await workspacePatterns(trusted, boundOf(fs))));
  } catch (err) {
    if (err instanceof UnreadableWorkspaceRoot) return null;
    throw err;
  }
  return patterns;
}

/**
 * Whether a workspace package could sit in a folder, or the folder in a package, by the patterns
 * from workspaceReachPatterns. `folder` ends with a slash. Each pattern is read up to its first
 * part with any glob syntax, so a package it names starts with that text. True when the patterns
 * are null, since the packages are then unknown.
 */
export function workspaceCouldReach(patterns: readonly string[] | null, folder: string): boolean {
  if (patterns === null) return true;
  const lower = folder.toLowerCase();
  return patterns.some((raw) => {
    const trimmed = raw.trim();
    const pattern = cleanPattern((trimmed.startsWith('!') ? trimmed.slice(1) : trimmed).replace(/\\/gu, '/')).replace(/^\/+/u, '');
    const literal: string[] = [];
    for (const part of pattern.split('/')) {
      if (/[*?[\]{}()!+@]/u.test(part)) break;
      literal.push(part);
    }
    // A pattern that names the root, or climbs above it, may hold any folder.
    const joined = literal.length === 0 ? '.' : path.normalize(literal.join('/'));
    const start = joined === '.' || joined === '..' || joined.startsWith('../') ? '' : `${trimTrailingSlashes(joined)}/`;
    const shares = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);
    return shares(start, folder) || shares(start.toLowerCase(), lower);
  });
}

/**
 * The package names the app can import by a bare name, sorted: every name declared in the
 * dependency fields of a package.json on the climb from each place the config points into (the
 * router file, the folder of each uiFileGlobs pattern, and each surface file) to the repository
 * root, and the name and dependencies of every workspace package the root lists. A package.json
 * that is missing or cannot be read adds none, so an import of a package it would declare is not
 * explained by it.
 */
export async function declaredPackageNames(fs: FsGlob, config: UsablConfig): Promise<string[]> {
  const anchors = [
    path.dirname(config.discovery.routerFile.replace(/^\/+/u, '')),
    ...config.uiFileGlobs.map((glob) => patternFolder(glob.replace(/^\/+/u, ''))),
    ...config.surfaces.flatMap((surface) => surface.files.map((file) => path.dirname(file.replace(/^\/+/u, '')))),
  ];
  const dirs = new Set<string>(['']);
  for (const anchor of anchors) {
    const inside = insideRepository(anchor === '' ? '.' : anchor);
    if (inside === null) continue;
    let dir = inside === '.' ? '' : trimTrailingSlashes(inside);
    while (dir !== '') {
      dirs.add(dir);
      const parent = path.dirname(dir);
      dir = parent === '.' ? '' : parent;
    }
  }
  for (const dir of await workspacePackageDirs(fs)) dirs.add(dir);
  const names = new Set<string>();
  for (const dir of [...dirs].sort()) {
    const manifest = await readManifest((file) => fs.readFile(file), dir);
    if (manifest.name !== null) names.add(manifest.name);
    for (const dependency of manifest.dependencies ?? []) names.add(dependency);
  }
  return [...names].sort();
}

/** Reads a file at the trusted ref, or null when that ref has no such file. */
export type TrustedRead = (file: string) => Promise<string | null>;

/**
 * A not-covered gap for each changed file that sits in a workspace package the configured app
 * depends on, directly or through another workspace package. The files given are the ones the
 * planner did not already count as UI, outside uiFileGlobs. The planner places a test file among
 * them by the test file rule before it keeps its gap (see test-files.ts). A repository with no
 * workspaces, a file outside every workspace package, a file in a package the app does not depend
 * on, and a file in the app's own package give no gap. When the workspace root cannot be read,
 * every file given is a gap that names the file, because any of them may be in such a package.
 *
 * trusted reads the trusted ref. When it is given, the workspace patterns and every package's
 * dependencies are the union of the tree and the trusted ref, so a change cannot remove the link
 * from the app to a package in the same change that edits the package.
 */
export async function workspaceDependencyGaps(
  fs: FsGlob,
  config: UsablConfig,
  files: readonly string[],
  trusted?: TrustedRead,
): Promise<CoverageGap[]> {
  return (await workspaceDependencies(fs, config, files, trusted)).files.map((entry) => entry.gap);
}

/** A changed file in a workspace package the app depends on: its gap, and the package folder. */
export interface WorkspaceDependencyFile {
  gap: CoverageGap;
  // The folder of the package the file sits in. Null when the workspace root could not be read, so
  // the package is not known.
  packageDir: string | null;
}

export interface WorkspaceDependencies {
  files: WorkspaceDependencyFile[];
  // The folders of every workspace package the app depends on, other than the app's own, sorted.
  dependedDirs: string[];
}

/**
 * The same as workspaceDependencyGaps, with the folder of the package each file sits in and the
 * folders of every package the app depends on, so the planner can place a test file in one of them
 * by the test file rule.
 */
export async function workspaceDependencies(
  fs: FsGlob,
  config: UsablConfig,
  files: readonly string[],
  trusted?: TrustedRead,
): Promise<WorkspaceDependencies> {
  const none: WorkspaceDependencies = { files: [], dependedDirs: [] };
  const candidates = [...new Set(files.filter((file) => !isInstalledPath(file) && !isDocumentation(file)))].sort();
  if (candidates.length === 0) return none;
  const patterns: string[] = [];
  for (const [read, refLabel] of [
    [(file: string) => fs.readFile(file), ''],
    ...(trusted === undefined ? [] : [[trusted, ' at the trusted ref'] as const]),
  ] as const) {
    try {
      patterns.push(...(await workspacePatterns(read, boundOf(fs))));
    } catch (err) {
      if (!(err instanceof UnreadableWorkspaceRoot)) throw err;
      return { files: candidates.map((file) => ({ gap: unreadableRootGap(file, err, refLabel), packageDir: null })), dependedDirs: [] };
    }
  }
  const dirs = await workspaceDirs(fs, [...new Set(patterns)]);
  if (dirs.length === 0) return none;

  const workspace: PackageManifest[] = [];
  for (const dir of dirs) workspace.push(await readManifestBoth(fs, trusted, dir));
  const root = await readManifestBoth(fs, trusted, '');
  const all = [root, ...workspace];
  const apps = appPackages(config, all);
  if (apps.length === 0) return none;
  const appDirs = new Set(apps.map((app) => app.dir));
  const changedOwners = new Set(candidates.map((file) => ownerOf(file, workspace)?.dir).filter((dir): dir is string => dir !== undefined));
  const reached = await dependencyClosure(fs, apps, workspace, changedOwners);

  const found: WorkspaceDependencyFile[] = [];
  for (const file of candidates) {
    const owner = ownerOf(file, workspace);
    if (owner === null || appDirs.has(owner.dir) || !reached.has(owner.dir)) continue;
    found.push({ gap: gapFor(file, owner, apps), packageDir: owner.dir });
  }
  return { files: found, dependedDirs: [...reached.keys()].filter((dir) => !appDirs.has(dir)).sort() };
}

/**
 * A workspace package: its name, its folder, whether its package.json has an exports field, and the
 * entries of that field usabl reads exactly.
 */
export interface WorkspacePackage {
  name: string;
  dir: string;
  // Node.js and bundlers resolve a subpath only through `exports` once it is present, so the folder
  // layout then says nothing about which file a subpath loads.
  hasExports: boolean;
  // The entries of an `exports` object that usabl reads exactly, by key, such as
  // { './styles.css': './styles.css' }: a key with no * whose value is a string that starts with
  // ./ and holds no *. Node.js picks an exact key before any pattern key, so such a subpath loads
  // that one path. Empty when exports is not an object or holds no such entry.
  exactExports: Readonly<Record<string, string>>;
  // Every subpath key of an `exports` object (one that starts with ./), sorted.
  exportKeys: readonly string[];
  // The subpath keys under which some string target, at any depth of a conditions object or an
  // array, leaves the package folder once normalized, such as ./../other/x. A bundler may follow
  // such a target into another package, so a subpath that matches one of these keys may load any
  // file. Sorted.
  leavingExportKeys: readonly string[];
}

interface ExportsReading {
  hasExports: boolean;
  exactExports: Record<string, string>;
  exportKeys: string[];
  leavingExportKeys: string[];
}

// Whether a string target of an exports entry leaves the package folder once normalized.
function targetLeavesPackage(target: string): boolean {
  const normalized = path.normalize(target);
  return normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/');
}

// Whether any string under an exports value, at any depth, leaves the package folder. The walk uses
// its own list, so a deeply nested value cannot overflow the call stack.
function valueLeavesPackage(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === 'string') {
      if (targetLeavesPackage(current)) return true;
    } else if (typeof current === 'object' && current !== null) {
      pending.push(...Object.values(current as Record<string, unknown>));
    }
  }
  return false;
}

// Whether a package.json has an exports field, and the entries of it usabl reads exactly. One that
// cannot be read or parsed counts as having one with no such entry, so a subpath into it is never
// followed by path.
async function readExportsField(fs: FsGlob, dir: string): Promise<ExportsReading> {
  const unread: ExportsReading = { hasExports: true, exactExports: {}, exportKeys: [], leavingExportKeys: [] };
  const text = await fs.readFile(dir === '' ? 'package.json' : `${dir}/package.json`);
  if (text === null) return unread;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unread;
  }
  if (typeof parsed !== 'object' || parsed === null) return unread;
  if (!('exports' in parsed)) return { ...unread, hasExports: false };
  const exports: unknown = (parsed as Record<string, unknown>)['exports'];
  if (typeof exports !== 'object' || exports === null || Array.isArray(exports)) return unread;
  const reading: ExportsReading = { ...unread, exactExports: {} };
  for (const [key, value] of Object.entries(exports as Record<string, unknown>)) {
    if (!key.startsWith('./')) continue;
    reading.exportKeys.push(key);
    if (valueLeavesPackage(value)) reading.leavingExportKeys.push(key);
    if (key.includes('*') || typeof value !== 'string' || !value.startsWith('./') || value.includes('*')) continue;
    reading.exactExports[key] = value;
  }
  reading.exportKeys.sort();
  reading.leavingExportKeys.sort();
  return reading;
}

/**
 * The named workspace packages the repository root lists, sorted by name. Empty when the root lists
 * none or cannot be read. The import graph uses them to follow a bare import into a package folder.
 */
export async function workspacePackages(fs: FsGlob): Promise<WorkspacePackage[]> {
  const found: WorkspacePackage[] = [];
  for (const dir of await workspacePackageDirs(fs)) {
    const { name } = await readManifest((file) => fs.readFile(file), dir);
    if (name !== null) found.push({ name, dir, ...(await readExportsField(fs, dir)) });
  }
  return found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
}

/**
 * The source files of one workspace package, sorted: every file with a source extension under its
 * folder, outside node_modules. The folder comes from the disk, so its name is read as plain text,
 * never as a pattern. Null when the reader cannot list the folder that way.
 */
export async function packageSourceFiles(fs: FsGlob, dir: string): Promise<string[] | null> {
  const found = await sourceFilesUnder(fs, dir);
  if (found === null) return null;
  const files = found.map(insideRepository).filter((file): file is string => file !== null && !isInstalledPath(file));
  return [...new Set(files)].sort();
}
