/**
 * Formats import-graph unresolvable entries into human-readable discovery detail.
 * Used when a changed file lands in unresolvedFiles so the gap reason names a fix path.
 */
import {
  importMayLoad,
  MAX_BRACE_ALTERNATIVES,
  MAX_SOURCE_CHARACTERS,
  MAX_SOURCE_LINE_CHARACTERS,
  type PackageFolders,
  type UnresolvableImport,
} from './import-graph.js';
import { MAX_GLOB_LENGTH, MAX_GLOB_PATTERN_CHARACTERS, MAX_GLOB_PATTERNS } from '../intake/glob-list-bounds.js';
import type { GlobMatchBudget } from '../primitives/match-glob.js';
import { GLOB_IMPORT_CHARACTERS } from './import-graph.js';

// A count with a comma between each group of three digits, as 262,144.
function grouped(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+$)/g, ',');
}

const MAX_DETAIL_LINES = 3;

// What usabl read of a glob call and which files it may load, in words that say what is true.
function globWhich(entry: Extract<UnresolvableImport, { kind: 'glob-import' }>): string {
  if (entry.patterns === null) {
    if (entry.unread === 'base') {
      return 'and its options set base or may set it, which moves where its patterns start and which usabl does not read, so it may load any file';
    }
    if (entry.unread === 'start') {
      return 'and usabl cannot resolve where one of its patterns starts (an alias usabl does not read, or a leading /, which Vite reads from its root, a folder usabl does not know), so it may load any file';
    }
    if (entry.unread === 'pattern') {
      return (
        'and one of its patterns has a part usabl cannot evaluate (a nested or unbalanced brace, more than ' +
        `${MAX_BRACE_ALTERNATIVES} brace alternatives, an escaped brace or comma, or a .. after a glob segment), so it may load any file`
      );
    }
    if (entry.unread === 'size') {
      return (
        `and its patterns are past the size bounds usabl matches (a pattern whose braces expand to one longer than ${String(MAX_GLOB_LENGTH)} characters, ` +
        `or more than ${String(MAX_GLOB_PATTERNS)} patterns or ${grouped(MAX_GLOB_PATTERN_CHARACTERS)} characters in all), so it may load any file`
      );
    }
    if (entry.unread === 'budget') {
      return (
        `and the import.meta.glob patterns usabl read in this check passed its budget of ${grouped(GLOB_IMPORT_CHARACTERS)} characters ` +
        'across every call, so this call and every call after it may load any file'
      );
    }
    return 'and its argument is not a string or a list of strings that usabl can read, so it may load any file';
  }
  const which: string[] = [];
  if (entry.patterns.length > 0 || entry.underEveryFolder === undefined) {
    which.push(`every file that matches ${entry.patterns.join(', ')}`);
  }
  if (entry.underEveryFolder !== undefined) {
    which.push(`every file whose path below some folder matches ${entry.underEveryFolder.join(', ')}`);
  }
  const rootedNote =
    entry.underEveryFolder === undefined
      ? ''
      : '. usabl reads a pattern that starts with / under every folder, because it cannot know the folder Vite runs from (the Vite root)';
  const matches = `which loads ${which.join(', and ')}${rootedNote}`;
  if (entry.widened === undefined) return matches;
  return (
    `${matches}. usabl does not evaluate the syntax in ${entry.widened.join(', ')}, ` +
    'so for each of those it counts every file in the folder above that syntax'
  );
}

/**
 * One load usabl cannot follow, as a clause that names the file that holds it, what it does, and
 * which files it may load. Null for an import that did not resolve, which formatUnresolvableImport
 * describes.
 */
export function describeLoad(entry: UnresolvableImport): string | null {
  if (entry.kind === 'missing-alias-config') {
    return `${entry.importer} imports '${entry.specifier}'. An unavailable path alias configuration could map that import to any app file`;
  }
  if (entry.kind === 'glob-import') {
    return `${entry.importer} loads files with ${entry.specifier}, ${globWhich(entry)}`;
  }
  if (entry.kind === 'dynamic-import') {
    const under = entry.prefixes === null ? [] : entry.prefixes.map((prefix) => `under ${prefix}`);
    const named = (entry.nameStarts ?? []).map(
      (start) => `whose path holds a folder or name that starts with ${start}, since no package explains that start and usabl may not read the alias that does`,
    );
    const which =
      entry.prefixes === null
        ? 'and usabl cannot tell where that path points, so it may load any file'
        : `so it may load any file ${[...under, ...named].join(', or any file ')}`;
    const how = /^require\s*\.\s*context/u.test(entry.specifier)
      ? 'loads the modules of a folder with'
      : 'loads a module with';
    const built = /^require\s*\.\s*context/u.test(entry.specifier) ? '' : ', whose path is built when the code runs,';
    return `${entry.importer} ${how} ${entry.specifier}${built} ${which}`;
  }
  if (entry.kind === 'bare-unknown') {
    const why = entry.specifier.startsWith('#')
      ? 'a package.json "imports" entry maps it, which usabl does not read'
      : 'no package.json usabl reads declares that package, and no alias usabl reads maps it, so it may be an alias usabl did not read';
    return `${entry.importer} imports '${entry.specifier}', and ${why}`;
  }
  if (entry.kind === 'package-subpath') {
    if (entry.packageDir === null) {
      return (
        `${entry.importer} imports '${entry.specifier}', a path that leaves the folder of the workspace package it names, ` +
        'or that an exports entry of that package maps to a target outside its folder, so it may load any file'
      );
    }
    return (
      `${entry.importer} imports '${entry.specifier}', a path inside the workspace package in ${entry.packageDir} that usabl ` +
      'cannot follow by path (the package has an exports field, which usabl does not read, or no file has that path), ' +
      'so it may load any file of that package'
    );
  }
  if (entry.kind === 'unread-source') {
    const why =
      entry.why === 'size'
        ? `it is longer than the ${grouped(MAX_SOURCE_CHARACTERS)} characters usabl reads in one file`
        : `it has a line longer than the ${grouped(MAX_SOURCE_LINE_CHARACTERS)} characters usabl reads on one line`;
    return `${entry.importer} was not read for imports, because ${why}, so it may load any file`;
  }
  if (entry.kind === 'base-url') {
    return (
      `${entry.importer} imports '${entry.specifier}', which the tsconfig baseUrl resolves to ${entry.candidates.join(', ')}, ` +
      'and usabl cannot tell whether the bundler reads baseUrl'
    );
  }
  return null;
}

export function formatUnresolvableImport(entry: UnresolvableImport): string {
  const load = describeLoad(entry);
  if (load !== null) {
    return load;
  }
  if (entry.kind === 'alias-unconfigured') {
    return `could not resolve '${entry.specifier}' in ${entry.importer}: no alias mapping found in tsconfig or vite config`;
  }
  if (entry.kind === 'alias-unmapped') {
    return `could not resolve '${entry.specifier}' in ${entry.importer}: no alias mapping matches this prefix in tsconfig or vite config`;
  }
  if (entry.kind === 'alias-conflict') {
    return aliasConflictText(entry);
  }
  if (entry.kind === 'ambiguous-candidates') {
    return `could not resolve '${entry.specifier}' in ${entry.importer}: more than one file matches (${entry.candidates.join(', ')}), and usabl does not know which one the bundler loads, so it follows all of them. Write the import with the file's extension`;
  }
  return `could not resolve '${entry.specifier}' in ${entry.importer}: resolved path has no matching file on disk`;
}

/**
 * The sentence for an alias import that resolved more than one way. Two configs, such as two
 * tsconfig files of one folder, or the app's configs and the repository root's configs, map it to
 * different places, and usabl cannot run the build to learn which one applies.
 */
export function aliasConfigConflictReason(entry: { specifier: string; targets: readonly string[]; candidates: readonly string[] }): string {
  return (
    `'${entry.specifier}' resolves more than one way: the tsconfig and Vite configs usabl reads map it to ${entry.targets.join(', ')}. ` +
    `usabl cannot tell which one the build uses, so it follows every file found (${entry.candidates.join(', ')}). ` +
    'Make the configs that map this alias map it to one folder'
  );
}

function aliasConflictText(entry: Extract<UnresolvableImport, { kind: 'alias-conflict' }>): string {
  return `in ${entry.importer}: ${aliasConfigConflictReason(entry)}`;
}

/**
 * The imports usabl could not follow that may load this file: one that did not resolve and whose
 * last segment names it, or a glob, a dynamic import, or a baseUrl import that covers it (see
 * importMayLoad). Any of them may be the import that loads it, so "no screen reaches it" is a
 * guess while one stands.
 */
export function unresolvedImportsNaming(
  file: string,
  unresolvable: readonly UnresolvableImport[],
  // The folders that hold a package.json, which an import that names them may load through.
  packageFolders: PackageFolders = new Map(),
  // The run's glob matching budget. Once it is spent, every glob may load the file.
  budget?: GlobMatchBudget,
): UnresolvableImport[] {
  return unresolvable.filter((entry) => importMayLoad(entry, file, packageFolders, budget));
}

/**
 * The discovery detail of one file usabl could not place, in three labelled groups, most likely
 * cause first: the imports on the screens' paths that name the file, the file's own imports, and
 * every other import on the screens' paths usabl could not follow. The last group can still load
 * the file, through an alias or an index file, so it is kept, but it is labelled as imports of
 * other files. Unlabelled, it read as if the file held them. The cap counts entries, so the import
 * that names the file is never the one cut.
 */
export function selectDiscoveryDetails(
  file: string,
  unresolvable: UnresolvableImport[],
  visitedFiles: ReadonlySet<string>,
  packageFolders: PackageFolders = new Map(),
  budget?: GlobMatchBudget,
): string[] {
  const onPaths = unresolvable.filter((entry) => entry.importer !== file && visitedFiles.has(entry.importer));
  const naming = unresolvedImportsNaming(file, onPaths, packageFolders, budget);
  const groups: Array<[string, UnresolvableImport[]]> = [
    ['imports that may load this file', naming],
    ['imports in this file', unresolvable.filter((entry) => entry.importer === file)],
    [
      'other imports usabl could not follow from the screens, any of which may load this file',
      onPaths.filter((entry) => !naming.includes(entry)),
    ],
  ];
  const lines: string[] = [];
  let shown = 0;
  let total = 0;
  for (const [label, entries] of groups) {
    total += entries.length;
    const room = entries.slice(0, Math.max(0, MAX_DETAIL_LINES - shown));
    if (room.length === 0) continue;
    shown += room.length;
    lines.push(`${label}: ${room.map(formatUnresolvableImport).join('; ')}`);
  }
  if (total > shown) {
    lines.push(`(${total - shown} more import resolution issue(s) not shown)`);
  }
  return lines;
}

// The two ways an operator places a file on a screen. Printed after the reason, so a person who
// meets an unplaced file, often a shared layout that every route imports in a way usabl cannot
// follow, learns what to change without reading the docs.
export const UNPLACED_FILE_FIX =
  'To fix it, add it to the files of a surface in usabl.config.json, or add the route that renders it ' +
  'to usabl.routes.json with an entryFile that imports it.';

export function buildUnresolvedReason(
  file: string,
  unresolvable: UnresolvableImport[],
  visitedFiles: ReadonlySet<string>,
  // Said in place of the usual fix, such as who imports a test file that counts as a UI file.
  note?: string,
  // The folders that hold a package.json, so the detail names an import that loads the file
  // through one, as the gap rule does (see importMayLoad).
  packageFolders: PackageFolders = new Map(),
  // The run's glob matching budget, charged for each glob tested against the file.
  budget?: GlobMatchBudget,
): string {
  // No "changed": baseline passes every UI file here, changed or not.
  const base = 'This UI file is not in any route closure, wide-blast glob, or manual surface mapping';
  const details = selectDiscoveryDetails(file, unresolvable, visitedFiles, packageFolders, budget);
  const fix = note ?? UNPLACED_FILE_FIX;
  // The fix goes before the detail. Surfaces bound a printed reason, and the detail is the part
  // that can run long, so it is the part a bound may cut.
  if (details.length === 0) {
    return `${base}. ${fix}`;
  }
  return `${base}. ${fix} Discovery detail: ${details.join('. ')}`;
}
