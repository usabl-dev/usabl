/**
 * Coverage planning maps changed UI files to affected screens and explicit gaps.
 * It feeds the gate with evidence only. It must never mint or imply a verdict.
 * `run()` calls this planner directly, so unmapped UI must stay explicit evidence.
 * Unmapped UI becomes a written gap so the gate can return not_covered.
 */
import { posix as path } from 'node:path';
import type { AffectedScreen, Coverage, CoverageGap, DiscoveryNote, ExcludedFile, FsGlob, UsablConfig } from '../contracts/index.js';
import { type AliasConfig, type ConfigPart, loadAppAliasConfig } from './alias-config.js';
import { aliasConfigConflictReason, buildUnresolvedReason, describeLoad } from './discovery-diagnostics.js';
import { buildImportGraph, inspectDirectImports, type PackageFolder, readPackageFolders } from './import-graph.js';
import {
  excludedTestFileReason,
  isTestFile,
  loadedTestFileNote,
  placeTestFiles,
  scansStoryToolPages,
  storyToolNote,
  testFileGapReason,
} from './test-files.js';
import { dependencyChanges, EVERY_SCREEN } from './dependency-changes.js';
import {
  packageSourceFiles,
  patternFolder,
  type TrustedRead,
  workspaceCouldReach,
  workspaceDependencies,
  workspaceDependencyGaps,
  workspaceReachPatterns,
} from './workspace-packages.js';
import { parseRouteManifest, type RouteEntry, type RouteManifest } from './route-manifest.js';
import { parseDocsManifest, type DocsManifest } from './docs-manifest.js';
import { docsPageUrl } from './docs-planner.js';
import { assertSurfaceIds } from '../intake/surface-ids.js';
import { configError } from '../intake/config-error.js';
import { trimTrailingSlashes } from '../primitives/trailing-text.js';
import { GlobBudgetExhausted, globCouldMatchUnder, globMatcher, RUN_GLOB_MATCH_STEPS } from '../primitives/match-glob.js';
import { budgetOrder, globBudgetGapReason, globBudgetLoadsNote, PLACEMENT_GLOB_MATCH_STEPS, runGlobBudgets, type RunGlobBudgets } from './glob-budget.js';

// Every git listing usabl reads runs with -z, which never quotes a name. A changed path that still
// starts and ends with a double quote has the shape git prints for a name it quoted, and then usabl
// cannot tell which file it names. Reading it as a file outside the UI globs would let a changed
// screen pass as nothing to check, so it is a gap instead. A real name such as "draft".md does not
// have that shape and is read as the file it names.
function looksQuoted(file: string): boolean {
  return file.length >= 2 && file.startsWith('"') && file.endsWith('"');
}

const QUOTED_PATH_REASON =
  'This changed path starts and ends with a double quote. That is how git prints a name it quoted, ' +
  'so usabl cannot tell which file it names, and did not check it. It may be a real file name of ' +
  'that shape. If the list came from git, list changed files with git -z, which never quotes a name. ' +
  'If it is a real file, rename it so the name does not start and end with a double quote.';

// A changed path that ends with a slash names a folder, never a file. The git reader lists a
// submodule a change adds, removes, moves, or moves to another commit this way when it cannot read
// a commit the submodule recorded, so which files changed in that folder is not known.
function namesFolder(file: string): boolean {
  return file.endsWith('/');
}

// A path the config names, read the way the app folders read it: a leading slash or ./ left off,
// then each . and .. part resolved. Null when it climbs above the repository root.
function resolvedPath(raw: string): string | null {
  const stripped = raw.replace(/^(?:\.?\/)+/u, '');
  const normalized = path.normalize(stripped === '' ? '.' : stripped);
  if (normalized === '..' || normalized.startsWith('../')) return null;
  return normalized === '.' ? '' : normalized;
}

// Whether a path the config names could sit in the folder. It is read as an exact path, never as a
// glob, and compared as written, with a leading slash or ./ left off, and resolved, each also in
// lower case. A path that climbs above the root is not understood, so it counts.
function pathCouldSitUnder(raw: string, folder: string): boolean {
  const resolved = resolvedPath(raw);
  if (resolved === null) return true;
  const lower = folder.toLowerCase();
  return [raw, raw.replace(/^(?:\.?\/)+/u, ''), resolved].some((text) => text.startsWith(folder) || text.toLowerCase().startsWith(lower));
}

// Whether the folder a glob's matches sit in, read as the app folders read it, could be inside the
// folder. A lockfile or package.json there, or in a folder above it, is a dependency change. A
// glob whose folder is the root anchors only files at the root, which no folder path holds.
function globFolderCouldSitUnder(glob: string, folder: string): boolean {
  const anchor = patternFolder(glob.replace(/^\/+/u, ''));
  const resolved = resolvedPath(anchor);
  if (resolved === null) return true;
  return resolved !== '' && pathCouldSitUnder(`${trimTrailingSlashes(resolved)}/`, folder);
}

// Whether a file in the folder could count for planning: a uiFileGlobs or wide blast pattern could
// match it or its folder sits in the folder, the router file or a surface file sits in the folder,
// a workspace package could sit in it or hold it, or a docs manifest is on, since any folder can
// hold a changed .adoc file. Only a folder none of these can reach is left out, because no file in
// it maps to a screen. The workspace patterns are read once for the run, and only when a folder
// path gets that far.
async function folderCouldCount(
  config: UsablConfig,
  docs: DocsManifest | null,
  workspace: () => Promise<string[] | null>,
  folder: string,
): Promise<boolean> {
  if (docs !== null) return true;
  const globs = [...config.uiFileGlobs, ...config.discovery.wideBlastGlobs];
  if (globs.some((glob) => globCouldMatchUnder(glob, folder) || globFolderCouldSitUnder(glob, folder))) return true;
  const named = [config.discovery.routerFile, ...config.surfaces.flatMap((surface) => surface.files)];
  if (named.some((file) => pathCouldSitUnder(file, folder))) return true;
  return workspaceCouldReach(await workspace(), folder);
}

const UNREACHED_FOLDER_REASON =
  'usabl could not list which files in this folder changed, such as a submodule whose recorded commit this clone ' +
  'cannot read. No uiFileGlobs or discovery.wideBlastGlobs pattern, workspace package, router file, or surface ' +
  'file can be in it, so no file in it maps to a screen.';

const FOLDER_PATH_START =
  'This changed path ends with a slash, so it names a folder, not a file. usabl cannot tell which files in ' +
  'that folder changed, and it did not check the screens they map to.';

// The git reader lists the gitlink path itself beside the folder path, so a folder path with its
// gitlink in the same list is a submodule usabl could not read. Any other folder path came from
// somewhere else, such as a list a person gave, and the reason does not guess where.
// Every surface a person reads cuts a gap reason at 400 characters, so the steps come first and
// the whole reason fits.
const SUBMODULE_FOLDER_REASON =
  'Run git submodule update --init --recursive, or git submodule absorbgitdirs if its .git folder is inside ' +
  'it, then run usabl again. In CI, check out submodules with full history. usabl could not read a commit ' +
  'this submodule records, so it cannot tell which files in it changed and did not check their screens.';

const FOLDER_PATH_REASON =
  `${FOLDER_PATH_START} List each changed file by its own path, or check the screens of that folder by hand, ` +
  'then run usabl again.';

function routeUrl(baseUrl: string, routePath: string): string {
  const joinBaseUrl = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const expectedOrigin = new URL(baseUrl).origin;
  const resolved = new URL(routePath, joinBaseUrl);
  // Route paths must remain on the operator app origin. A sidecar entry that
  // changes origin would mint dishonest scan targets outside declared scope.
  if (resolved.origin !== expectedOrigin) {
    throw configError`route url must stay on app origin: ${routePath}`;
  }
  return resolved.toString();
}

/**
 * Every url the policy makes usabl open: each surface url, each route url joined with appBaseUrl,
 * each docs page url joined with docsBaseUrl as the docs scan joins it, and the two base urls. A
 * route or page url that the join refuses is kept as written, since reading more urls can only add
 * gaps. Requirements, flows, and voice checks run on these screens and name no url of their own.
 */
function openedUrls(config: UsablConfig, manifest: RouteManifest, docs: DocsManifest | null): string[] {
  const joined = (join: () => string, written: string): string => {
    try {
      return join();
    } catch {
      return written;
    }
  };
  return [
    config.appBaseUrl,
    ...config.surfaces.map((surface) => surface.url),
    ...manifest.routes.map((route) => joined(() => routeUrl(config.appBaseUrl, route.url), route.url)),
    ...(docs === null ? [] : [docs.docsBaseUrl, ...docs.pages.map((page) => joined(() => docsPageUrl(docs.docsBaseUrl, page.url), page.url))]),
  ];
}

function addAffected(target: Map<string, AffectedScreen>, candidate: AffectedScreen): void {
  if (!target.has(candidate.screenId)) {
    target.set(candidate.screenId, candidate);
  }
}

function manualUrlOverride(config: UsablConfig, file: string, screenId: string): string | null {
  for (const surface of config.surfaces) {
    if (surface.id === screenId && surface.files.includes(file)) {
      return surface.url;
    }
  }
  return null;
}

/**
 * Refuses any screen id that could stand for more than one screen.
 *
 * Three sources mint screen ids and all three land in the same identity space: operator surfaces,
 * discovered routes, and docs manifest pages. App coverage and docs coverage are concatenated by
 * the caller, and downstream the id alone keys floor identity, finding identity, waiver matching,
 * applicability, and source lookup. So one id shared by two screens does not merely drop a screen
 * from the scan. It also lets a floor entry belonging to one screen absorb a genuinely new barrier
 * on the other, which reads as carried debt and mints a verified receipt over a real failure.
 * Each source checks itself for duplicates. Nothing checked across them until here.
 *
 * A surface and a discovered route may share an id, because that is how a surface overrides the
 * scan url for a screen discovery already owns. usabl does not try to work out whether a given
 * pair is that override or two different screens. It cannot: a url does not determine a screen.
 * Applications select screens by query, fragment, trailing slash, and userinfo, servers do not
 * treat percent spellings as interchangeable, and a redirect can send two requests for one url to
 * two different screens depending on session, server state, or time. Even exact string equality
 * proves only that the same address was requested. So the config declares the relationship with
 * `overridesDiscoveredRoute` and nothing is inferred from the url at all.
 *
 * No such declaration exists for docs pages, because a docs page is never an alias for an app
 * screen, so any overlap involving a docs page is refused outright.
 */
function assertScreenIdsAreUnambiguous(
  config: UsablConfig,
  manifest: RouteManifest,
  docsPageIds: string[],
): void {
  const routeById = new Map<string, RouteEntry>();
  for (const route of manifest.routes) {
    if (!routeById.has(route.screenId)) {
      routeById.set(route.screenId, route);
    }
  }

  config.surfaces.forEach((surface, index) => {
    const route = routeById.get(surface.id);

    if (route !== undefined && surface.overridesDiscoveredRoute !== true) {
      throw configError`surfaces[${index}].id "${surface.id}" is also the screen id of the discovered route "${route.url}". usabl tracks coverage by screen id, so one of the two would never be scanned and the run would still report both as covered. If this surface is that same screen, add "overridesDiscoveredRoute": true to it. If it is a different screen, give it a different id. usabl does not compare the two urls, because a url does not determine which screen renders.`;
    }

    // A declaration that overrides nothing reads as wired up while the surface stands alone, so
    // the intended url override never applies. Only an authored sidecar lists routes completely
    // enough to prove an id is absent from it. Router-text discovery is documented as recovering
    // paths but not ownership, and 'none' is also what the trust overlay leaves behind when it
    // suppresses a diverged manifest, so absence proves nothing in either of those and saying so
    // would throw away the findings of a run that could still report honestly.
    if (route === undefined && surface.overridesDiscoveredRoute === true && manifest.source === 'sidecar') {
      throw configError`surfaces[${index}] sets overridesDiscoveredRoute, but usabl.routes.json has no route with the screen id "${surface.id}", so the declaration overrides nothing and this surface url will not be used for a discovered screen. Correct the id to the route you meant, or remove the declaration.`;
    }
  });

  // Docs pages share the identity space with both other sources and have no override relationship
  // with either, so any overlap is two screens under one id.
  const surfaceIds = new Set(config.surfaces.map((surface) => surface.id));
  for (const pageId of docsPageIds) {
    if (surfaceIds.has(pageId)) {
      throw configError`usabl.docs.json has a page with the id "${pageId}", which is also a surfaces[].id in usabl.config.json. A docs page and an app screen are never the same screen, and usabl keys coverage, floor identity, and waivers by that id alone, so one would absorb the other's findings. Rename one of them.`;
    }
    if (routeById.has(pageId)) {
      throw configError`usabl.docs.json has a page with the id "${pageId}", which is also the screen id of a discovered route. A docs page and an app screen are never the same screen, and usabl keys coverage, floor identity, and waivers by that id alone, so one would absorb the other's findings. Rename the docs page, or rename the route.`;
    }
  }
}

function importClosure(graph: { get(file: string): string[] }, entryFile: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entryFile];
  while (queue.length > 0) {
    const current = queue.shift();
    if (typeof current !== 'string' || seen.has(current)) {
      continue;
    }
    seen.add(current);
    for (const next of graph.get(current)) {
      queue.push(next);
    }
  }
  return seen;
}

// One note per alias import that resolved more than one way to more than one file and reaches a
// changed UI file, so the screens it added or kept are explained. An import whose other paths lead
// to no file is linked to one file, as if one config mapped it, so it added no screen and gets no
// note. Sorted by file, then import, so the list is stable.
function aliasConflictNotes(graph: Awaited<ReturnType<typeof buildImportGraph>>, uiFiles: readonly string[]): DiscoveryNote[] {
  const changed = new Set(uiFiles);
  const notes: Array<DiscoveryNote & { specifier: string }> = [];
  for (const entry of graph.unresolvable) {
    if (entry.kind !== 'alias-conflict' || entry.candidates.length < 2) continue;
    const reaches = entry.candidates.some((candidate) => [...importClosure(graph, candidate)].some((file) => changed.has(file)));
    if (reaches) notes.push({ ref: entry.importer, specifier: entry.specifier, reason: aliasConfigConflictReason(entry) });
  }
  // Plain code-unit order, so the order never depends on the machine's locale.
  const key = (note: { ref: string; specifier: string }): string => `${note.ref}\u0000${note.specifier}`;
  notes.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return notes.map(({ ref, reason }) => ({ ref, reason }));
}

// How many problems of one config a gap or a note names. A config can list many extends names, and
// the rest are counted, so the text stays short.
const SHOWN_PROBLEMS = 3;

function problemList(problems: readonly string[]): string {
  const shown = problems.slice(0, SHOWN_PROBLEMS).join('; ');
  return problems.length > SHOWN_PROBLEMS ? `${shown}; and ${problems.length - SHOWN_PROBLEMS} more` : shown;
}

// Where in a config usabl could not follow its problems: "the extends", "the references", or both.
function partsText(parts: readonly ConfigPart[]): string {
  return `the ${parts.length === 0 ? 'extends' : parts.join(' and ')}`;
}

// What to do about a tsconfig usabl could not read, why, and what that means for its aliases. A
// file whose extends or references usabl could not follow was read, and the configs they name were
// not, or not in full. The team can fix each case that reaches here in the committed file, and
// TypeScript reports an error for each, except a top config usabl cannot open, such as
// tsconfig.app.json as a link to a device, which TypeScript reads only when something names it.
// Every surface cuts the reason at 400 characters, so what to do comes first.
function unreadableAliasConfigText(aliasConfig: AliasConfig, ref: string): { fix: string; what: string } {
  // A top config that is there but that usabl cannot open as a file, read with the same guard as an
  // extends target.
  if (aliasConfig.unopened?.includes(ref) === true) {
    return {
      fix: `Fix ${ref}, then run usabl again.`,
      what: `usabl cannot open ${ref} as a file: it may be a link that loops or leads to something that is not a file. So usabl read no path aliases from it`,
    };
  }
  const entry = aliasConfig.unfollowedExtends?.find((candidate) => candidate.ref === ref);
  const problems = entry?.problems ?? [];
  if (problems.length === 0) {
    return {
      fix: `Fix the error in ${ref}, then run usabl again.`,
      what: `usabl could not read ${ref}: TypeScript would report an error in it. So usabl read no path aliases from it`,
    };
  }
  const part = partsText(entry?.parts ?? []);
  return {
    fix: `Fix ${part} in ${ref}, then run usabl again.`,
    what:
      `usabl could not follow ${part} in ${ref}: ${problemList(problems)}. TypeScript would report an error for it too. ` +
      'So usabl may not have read every path alias the configs set',
  };
}

// One gap per tsconfig usabl found but could not read, sorted by file, for a run that holds a
// changed UI file. usabl read no aliases from it, or not every alias its extends chain sets, so a
// screen that reaches a changed file only through one of them is not in the plan, and when
// another screen reaches the same file nothing else in the result would say so. Every changed UI
// file may be reached that way: an alias such as @app/x looks like a package name, so its import
// is not even disclosed as unresolved. So the gap is not narrowed to the imports that look
// affected.
function unreadableAliasConfigGaps(aliasConfig: AliasConfig): CoverageGap[] {
  return (aliasConfig.unreadable ?? []).map((ref) => {
    const { what, fix } = unreadableAliasConfigText(aliasConfig, ref);
    return {
      ref,
      state: 'not-covered',
      reason:
        `${fix} ${what}, and an import through an alias usabl did not read is not followed. ` +
        'A screen that reaches a changed file only through such an import may be left out of the plan, ' +
        'so this run cannot show that every screen the change reaches was checked.',
    };
  });
}

// The same files as notes, for a run that holds no changed UI file. Such a run checks every screen
// for a dependency change, so the aliases usabl did not read left no screen out.
function unreadableAliasConfigNotes(aliasConfig: AliasConfig): DiscoveryNote[] {
  return (aliasConfig.unreadable ?? []).map((ref) => {
    const { what, fix } = unreadableAliasConfigText(aliasConfig, ref);
    return {
      ref,
      reason:
        `${fix} ${what}. This run checks every screen for a dependency change, ` +
        'so no screen was left out because of it. A run that changes a UI file reports it as a gap.',
    };
  });
}

/**
 * Why a screen is checked when usabl checks every screen because it could not follow a tsconfig
 * extends or references entry. The discovery notes name each config and what usabl could not
 * follow in it.
 */
export const UNFOLLOWED_ALIAS_CONFIG_REASON =
  'usabl could not follow a tsconfig extends or references entry that may set path aliases, so it checks every screen. The discovery notes name the config.';

// One note per tsconfig whose extends or references usabl did not follow for a reason no committed
// file can fix, sorted by file. usabl may not know every path alias then, and a screen that reaches
// a changed file only through one would drop out of a plan of the screens usabl traced. So a run
// that changes a UI file checks every screen, and the note says why. A run with no changed UI file
// checks every screen for a dependency change anyway. Every surface cuts a note at 400 characters,
// and the list of what usabl did not follow can be long, so why and what it costs come first.
function notFollowedAliasConfigNotes(aliasConfig: AliasConfig, changesUi: boolean): DiscoveryNote[] {
  return (aliasConfig.notFollowed ?? []).map(({ ref, problems, parts }) => ({
    ref,
    reason: changesUi
      ? `usabl checks every screen because it could not follow ${partsText(parts)} in ${ref}, so it may miss a path alias, ` +
        `and a narrower plan could leave a screen out. Checking every screen takes more scan time. Not followed: ${problemList(problems)}.`
      : `usabl could not follow ${partsText(parts)} in ${ref}. This run checks every screen for a dependency change, ` +
        `so no screen was left out because of it. Not followed: ${problemList(problems)}.`,
  }));
}

interface RouteGraph {
  graph: Awaited<ReturnType<typeof buildImportGraph>>;
  aliasConfig: AliasConfig;
  // The import closure of each route entry file, keyed by screen id.
  closures: Map<string, Set<string>>;
  // For each screen whose closure holds a file usabl did not read for imports, the first such
  // file by name and why it was not read. That file may load any file, so the screen reaches
  // every changed UI file.
  unreadOnPath: Map<string, { file: string; reason: string }>;
}

async function buildRouteGraph(
  fs: FsGlob,
  attributedRoutes: ReadonlyArray<{ screenId: string; entryFile: string }>,
  routerFile: string,
  budgets: RunGlobBudgets,
): Promise<RouteGraph> {
  const routeEntries = [...new Set(attributedRoutes.map((route) => route.entryFile))];
  // The aliases come from the nearest tsconfig and the nearest Vite config at or above the router
  // file, and from the repository root configs too. An import the two sets map to different places
  // is followed both ways and disclosed. See loadAppAliasConfig.
  const aliasConfig = await loadAppAliasConfig(fs, routerFile);
  const graph = await buildImportGraph(fs, routeEntries, aliasConfig, { globImports: budgets.globImports });
  const closures = new Map<string, Set<string>>();
  for (const route of attributedRoutes) {
    closures.set(route.screenId, importClosure(graph, route.entryFile));
  }
  const unread = new Map<string, string>();
  for (const entry of graph.unresolvable) {
    if (entry.kind === 'unread-source' && !unread.has(entry.importer)) unread.set(entry.importer, describeLoad(entry) ?? '');
  }
  const unreadFiles = [...unread.keys()].sort();
  const unreadOnPath = new Map<string, { file: string; reason: string }>();
  for (const [screenId, closure] of closures) {
    const file = unreadFiles.find((name) => closure.has(name));
    if (file !== undefined) unreadOnPath.set(screenId, { file, reason: unread.get(file) ?? '' });
  }
  return { graph, aliasConfig, closures, unreadOnPath };
}

/**
 * `docsManifest` is the parsed usabl.docs.json, when the caller has already read it. run() reads
 * it once and passes it here and to the docs planner, so the file is parsed once per run and both
 * planners see the same manifest. Leave it out and this planner reads it from `fs` itself.
 */
export async function computeCoverage(
  fs: FsGlob,
  config: UsablConfig,
  changedFiles: string[],
  docsManifest?: DocsManifest | null,
  // Reads a file at the trusted ref. The workspace manifests are read from it as well as from the
  // tree, so a change cannot unlink the app from a workspace package it also edits.
  trustedRead?: TrustedRead,
  // The run's glob budgets. Only a test passes smaller ones, to check the work by its step count.
  budgets: RunGlobBudgets = runGlobBudgets(),
): Promise<Coverage> {
  // affectedByScreen below is keyed by surface id, so a blank or repeated id silently drops a
  // screen while its changed files still read as mapped. Config parsing refuses that document,
  // but this planner takes a UsablConfig value from any caller, so it checks the invariant it
  // depends on rather than trusting that every caller parsed first. Refusing is honest here:
  // the run fails open and discloses, which is what an unscannable config deserves.
  assertSurfaceIds(config.surfaces);

  // Identity is checked before the idle return, not after. A run where no app UI file changed can
  // still scan docs pages, and a floor entry keyed by an id shared with an app screen absorbs a
  // docs finding whether or not this planner found anything to do.
  const manifest = await parseRouteManifest(fs, config.discovery);
  const docs = docsManifest === undefined ? await parseDocsManifest(fs) : docsManifest;
  assertScreenIdsAreUnambiguous(config, manifest, (docs?.pages ?? []).map((page) => page.pageId));

  // A story tool loads stories, setup files, mocks, and helpers through its own config, which usabl
  // does not read. So when the config scans a story tool page, the test file set is only the base
  // names and folders, and the other names are UI files, checked when a surface lists them and a
  // gap otherwise.
  const storyToolPage = scansStoryToolPages(openedUrls(config, manifest, docs), config.surfaces);
  const isTest = (file: string): boolean => isTestFile(file, storyToolPage);

  const quotedFiles = changedFiles.filter(looksQuoted);
  const folderFiles: string[] = [];
  const unreachedFolders: string[] = [];
  let workspacePatterns: Promise<string[] | null> | undefined;
  const workspace = (): Promise<string[] | null> => (workspacePatterns ??= workspaceReachPatterns(fs, trustedRead));
  for (const file of changedFiles.filter((candidate) => !looksQuoted(candidate) && namesFolder(candidate))) {
    if (await folderCouldCount(config, docs, workspace, file)) folderFiles.push(file);
    else unreachedFolders.push(file);
  }
  const unread = (file: string): boolean => looksQuoted(file) || namesFolder(file);
  // Every glob match of this run charges a budget: test-file placement its own, the rest one
  // shared budget. A file usabl could not test against the globs before the budget ran out is a
  // gap: usabl cannot tell whether it is app code, so it is never read as outside the globs.
  // Each entry is expanded and compiled once for the run, not once for each changed file.
  const uiMatchers = config.uiFileGlobs.map((glob) => globMatcher(glob, { budget: budgets.steps }));
  const wideBlastMatchers = config.discovery.wideBlastGlobs.map((glob) => globMatcher(glob, { budget: budgets.steps }));
  // The files are tested in a fixed order, so the same set of changed files runs out at the same
  // file in any order the caller gives. The lists below keep the caller's order.
  const inUiGlobs = new Set<string>();
  const wideBlastFiles = new Set<string>();
  const untested = new Set<string>();
  for (const file of budgetOrder(changedFiles.filter((candidate) => !unread(candidate)))) {
    try {
      const ui = uiMatchers.some((matches) => matches(file));
      const wide = wideBlastMatchers.some((matches) => matches(file));
      if (ui) inUiGlobs.add(file);
      if (wide) wideBlastFiles.add(file);
    } catch (err) {
      if (!(err instanceof GlobBudgetExhausted)) throw err;
      untested.add(file);
    }
  }
  const unquoted = changedFiles.filter((candidate) => !unread(candidate));
  const untestedFiles = unquoted.filter((file) => untested.has(file));
  const listedFiles = unquoted.filter((file) => !untested.has(file));
  const globbedFiles = listedFiles.filter((file) => inUiGlobs.has(file));
  const isWideBlastFile = (file: string): boolean => wideBlastFiles.has(file);

  const attributedRoutes = manifest.routes.filter(
    // Router fallback routes have entryFile: null, so they cannot truthfully
    // participate in route-graph closure matching.
    (route): route is { screenId: string; url: string; entryFile: string } => route.entryFile !== null,
  );
  // The graph is built once, and only when something needs it: a changed test file asks whether a
  // screen reaches it, and the screen mapping below asks which screens do.
  let routeGraph: Promise<RouteGraph> | null = null;
  const loadRouteGraph = (): Promise<RouteGraph> => {
    routeGraph ??= buildRouteGraph(fs, attributedRoutes, config.discovery.routerFile, budgets);
    return routeGraph;
  };

  // A changed test file, named like a test or in a test folder, is excluded only when usabl looked
  // at every place that could load it and found none. One a surface lists, a route closure
  // reaches, or a file outside the tests imports is a UI file like any other. One a load usabl
  // cannot follow may reach is a gap, because "nothing loads it" is then a guess. The rest are
  // disclosed as excluded, not gaps, so a change to tests alone stays nothing to check. See
  // test-files.ts for the wider graph, built only when a changed test file needs it.
  //
  // A test file outside uiFileGlobs that sits in a workspace package the app depends on follows the
  // same rule, with the source files of every workspace package the app depends on as more starts,
  // so a package that imports it through a path inside its package counts too. It keeps its
  // workspace gap when a file outside the tests loads it or a load usabl cannot follow may reach
  // it, and it is excluded and listed otherwise.
  const testFiles = [...globbedFiles.filter(isTest)].sort();
  const globbedSet = new Set(globbedFiles);
  const outsideTestFiles = listedFiles.filter((file) => isTest(file) && !globbedSet.has(file));
  const { files: workspaceTests, dependedDirs } =
    outsideTestFiles.length === 0 ? { files: [], dependedDirs: [] } : await workspaceDependencies(fs, config, outsideTestFiles, trustedRead);
  const reachedTestFiles = new Set<string>();
  // For a test file that counts as a UI file only because the wider graph found an importer
  // outside the tests, what its gap says if no screen takes it.
  const loadedTestFileNotes = new Map<string, string>();
  const testFileGaps: CoverageGap[] = [];
  const workspaceTestGaps: CoverageGap[] = [];
  const excludedFiles: ExcludedFile[] = unreachedFolders.map((ref) => ({ ref, reason: UNREACHED_FOLDER_REASON }));
  const placeable = workspaceTests.filter((entry) => entry.packageDir !== null);
  workspaceTestGaps.push(...workspaceTests.filter((entry) => entry.packageDir === null).map((entry) => entry.gap));
  if (testFiles.length > 0 || placeable.length > 0) {
    const { aliasConfig, closures } = await loadRouteGraph();
    const unreached: string[] = [];
    for (const file of testFiles) {
      const listedBySurface = config.surfaces.some((surface) => surface.files.includes(file));
      if (listedBySurface || [...closures.values()].some((closure) => closure.has(file))) {
        reachedTestFiles.add(file);
      } else {
        unreached.push(file);
      }
    }
    if (unreached.length > 0 || placeable.length > 0) {
      const packageStarts: string[] = [];
      // A package whose sources cannot be listed may import any test file in it, so no test file
      // in a workspace package is placed, and each keeps its gap.
      let startsUnknown = false;
      if (placeable.length > 0) {
        for (const dir of dependedDirs) {
          const sources = await packageSourceFiles(fs, dir);
          if (sources === null) startsUnknown = true;
          else packageStarts.push(...sources);
        }
      }
      const placed = startsUnknown ? [] : placeable;
      if (startsUnknown) workspaceTestGaps.push(...placeable.map((entry) => entry.gap));
      const placements = await placeTestFiles(
        fs,
        config,
        attributedRoutes.map((route) => route.entryFile),
        aliasConfig,
        [...unreached, ...placed.map((entry) => entry.gap.ref)],
        packageStarts,
        storyToolPage,
        budgets,
      );
      for (const file of unreached) {
        const placement = placements.get(file) ?? { state: 'none' };
        if (placement.state === 'loaded') {
          reachedTestFiles.add(file);
          loadedTestFileNotes.set(file, loadedTestFileNote(file, placement.importers, storyToolPage));
        } else if (placement.state === 'maybe') {
          const reason = testFileGapReason(file, placement.loads, storyToolPage);
          const note = budgets.placement.exhausted ? `${globBudgetLoadsNote(PLACEMENT_GLOB_MATCH_STEPS, 'placing test files')} ` : '';
          testFileGaps.push({ ref: file, state: 'unresolved', reason: `${note}${reason}` });
        } else {
          const wide = isWideBlastFile(file);
          excludedFiles.push({ ref: file, reason: excludedTestFileReason(file, wide, storyToolPage) });
        }
      }
      for (const entry of placed) {
        const placement = placements.get(entry.gap.ref) ?? { state: 'none' };
        if (placement.state === 'none') {
          const ref = entry.gap.ref;
          excludedFiles.push({ ref, reason: excludedTestFileReason(ref, isWideBlastFile(ref), storyToolPage) });
        } else {
          workspaceTestGaps.push(entry.gap);
        }
      }
    }
  }
  excludedFiles.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  const uiFiles = globbedFiles.filter((file) => !isTest(file) || reachedTestFiles.has(file));
  // Omitted when empty, so a Coverage with nothing excluded has the same shape it always had.
  const excluded = excludedFiles.length === 0 ? {} : { excludedFiles };
  // In a monorepo, a change in a workspace package the app depends on matches none of the app's
  // uiFileGlobs, while the app may render it. It is written down as a gap, so it never reads as
  // idle. See workspace-packages.ts for why it is not mapped to screens.
  const otherFiles = listedFiles.filter((file) => !isTest(file) && !uiFiles.includes(file));
  const workspaceGaps = [...(await workspaceDependencyGaps(fs, config, otherFiles, trustedRead)), ...workspaceTestGaps].sort((a, b) =>
    a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0,
  );
  // A bump of the UI component library touches the app's package.json and the lockfile, and
  // neither matches uiFileGlobs, while the new version can change every screen. Such a change is
  // wide blast, with a reason that names each file. See dependency-changes.ts.
  const dependencies = await dependencyChanges(fs, config, otherFiles, trustedRead);
  const dependencyReason = dependencies.length === 0 ? null : [...dependencies.map((change) => change.why), EVERY_SCREEN].join(' ');
  // No UI-touching files means idle. That is not the same claim as "covered".
  if (
    uiFiles.length === 0 &&
    quotedFiles.length === 0 &&
    folderFiles.length === 0 &&
    untestedFiles.length === 0 &&
    testFileGaps.length === 0 &&
    workspaceGaps.length === 0 &&
    dependencyReason === null
  ) {
    return { changedFiles, affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: true, ...excluded };
  }
  const quotedGaps: CoverageGap[] = quotedFiles.map((file) => ({ ref: file, state: 'unresolved', reason: QUOTED_PATH_REASON }));
  const listed = new Set(changedFiles);
  const folderGaps: CoverageGap[] = folderFiles.map((file) => ({
    ref: file,
    state: 'unresolved',
    reason: listed.has(file.slice(0, -1)) ? SUBMODULE_FOLDER_REASON : FOLDER_PATH_REASON,
  }));
  const untestedReason = globBudgetGapReason('uiFileGlobs and discovery.wideBlastGlobs');
  const untestedGaps: CoverageGap[] = untestedFiles.map((file) => ({ ref: file, state: 'unresolved', reason: untestedReason }));
  const unresolvedFiles: string[] = [
    ...quotedFiles,
    ...folderFiles,
    ...untestedFiles,
    ...testFileGaps.map((gap) => gap.ref),
    ...workspaceGaps.map((gap) => gap.ref),
  ];
  const gaps: CoverageGap[] = [...quotedGaps, ...folderGaps, ...untestedGaps, ...testFileGaps, ...workspaceGaps];
  if (uiFiles.length === 0 && dependencyReason === null) {
    return { changedFiles, affected: [], unresolvedFiles, gaps, nothingToCheck: false, ...excluded };
  }
  const affectedByScreen = new Map<string, AffectedScreen>();
  // The route graph is read before the plan, because its alias config can decide that every screen
  // is checked.
  const { graph, aliasConfig, closures: routeClosures, unreadOnPath } = await loadRouteGraph();
  // usabl could not follow a tsconfig extends or references entry for a reason no committed file can
  // fix, such as a config a framework writes when it sets up, which the CI check never runs. It does
  // not know every path alias then, and a screen that reaches a changed UI file only through one
  // would drop out of a narrow plan. It does not guess and it does not block: it checks every
  // screen, and a discovery note says why. See notFollowedAliasConfigNotes.
  const aliasEveryScreen = uiFiles.length > 0 && (aliasConfig.notFollowed?.length ?? 0) > 0;
  const everyScreenReason = dependencyReason ?? (aliasEveryScreen ? UNFOLLOWED_ALIAS_CONFIG_REASON : null);
  const wideBlastReason = everyScreenReason === null ? {} : { reason: everyScreenReason };

  const hasWideBlast = everyScreenReason !== null || uiFiles.some((file) => isWideBlastFile(file));
  let wideBlastAttributedAnyScreen = false;
  if (hasWideBlast) {
    // A shell or global file can influence any route, so queue every discovered
    // route instead of pretending we can prove a single-screen blast radius.
    const affectedCountBeforeWideBlast = affectedByScreen.size;
    for (const route of manifest.routes) {
      addAffected(affectedByScreen, {
        screenId: route.screenId,
        url: routeUrl(config.appBaseUrl, route.url),
        provenance: 'wide-blast',
        ...wideBlastReason,
      });
    }
    wideBlastAttributedAnyScreen = affectedByScreen.size > affectedCountBeforeWideBlast;
    // The router fallback can find a route whose path yields no valid screen id. Wide blast would
    // have queued that route, so leaving it out in silence would report the blast as covered
    // while one discovered screen was never opened. It is written down as a gap instead, with
    // the position and code point of the refused character and never the id itself, and the
    // gate reads it as not covered. The route url is the ref, as a file path is for other gaps.
    for (const route of manifest.unusable ?? []) {
      gaps.push({
        ref: route.url,
        state: 'skipped',
        reason: `${route.reason} Name this route in usabl.routes.json with a visible screen id of its own, or change the route path.`,
      });
    }
    // The same holds for a route the router fallback could not read, and for a router file that
    // does not parse: wide blast would have queued those routes, so the blast is not covered. The
    // ref names the router file and the line, which is where the operator looks.
    for (const route of manifest.unreadable ?? []) {
      gaps.push({
        ref: route.line === null || route.wholeFile === true ? route.file : `${route.file}:${route.line}`,
        state: 'skipped',
        reason: `${route.reason} Write the routes into usabl.routes.json, which usabl reads instead of the router file.`,
      });
    }
  }

  if (everyScreenReason !== null) {
    // A dependency change reaches every screen, and so may an alias usabl could not read, so every
    // configured surface is queued too, not only the ones that list a changed file. Each is queued
    // by its screen id, never skipped for a url a route or another surface already has: a surface
    // carries its own readiness signal and requirements, and a url does not determine which screen
    // renders. A surface that overrides a discovered route has that route's id, so addAffected
    // keeps one entry for the two.
    for (const surface of config.surfaces) {
      addAffected(affectedByScreen, { screenId: surface.id, url: surface.url, provenance: 'wide-blast', reason: everyScreenReason });
    }
    // With no route and no surface there is no screen to check, which is not the same as nothing
    // to check. Each dependency file is written down as a gap. A changed UI file with no screen is
    // a gap below.
    if (dependencyReason !== null && affectedByScreen.size === 0) {
      for (const change of dependencies) {
        unresolvedFiles.push(change.file);
        gaps.push({
          ref: change.file,
          state: 'unresolved',
          reason:
            `${change.why} A dependency change can change every screen, but usabl found no screen to check: no route was discovered and no surface is configured. ` +
            'Add the routes of the app to usabl.routes.json, or list its screens as surfaces in usabl.config.json.',
        });
      }
    }
  }

  // Graph unresolvable entries are diagnostics about discovery fidelity.
  // They are not coverage gaps unless a changed UI file maps to no screen. A file usabl did not
  // read for imports is the one exception: it may load any file, so the screen whose closure holds
  // it reaches every changed UI file. See unreadOnPath.
  // A tsconfig usabl could not read may hide a screen from the plan for any changed UI file. See
  // unreadableAliasConfigGaps.
  if (uiFiles.length > 0) gaps.push(...unreadableAliasConfigGaps(aliasConfig));
  // What each folder's package.json says, read once for every unresolved file's discovery detail.
  const packageFolderReads = new Map<string, PackageFolder | null>();

  for (const file of uiFiles) {
    const isWideBlastMatch = isWideBlastFile(file);
    // Wide-blast already covered discovered routes for this file, so per-file
    // route-graph matching adds no new evidence.
    // Manual surfaces are still additive because operators can declare URLs that
    // discovery did not find and those URLs still need scans.
    // An empty route list is not coverage evidence, so this branch only applies
    // when wide-blast actually attributed at least one discovered route.
    // A surface that lists the file is queued by its screen id, never skipped for a url a route or
    // another surface already has: it carries its own readiness signal and requirements.
    if (isWideBlastMatch && wideBlastAttributedAnyScreen) {
      for (const surface of config.surfaces) {
        if (!surface.files.includes(file)) {
          continue;
        }
        addAffected(affectedByScreen, {
          screenId: surface.id,
          url: surface.url,
          provenance: 'manual',
        });
      }
      continue;
    }

    let mapped = false;
    // The unread files that may load this file, on the screens planned for it only because of
    // them. They plan the screen, but they are a guess, so they never count as mapping the file.
    const unreadGuesses: string[] = [];
    for (const route of attributedRoutes) {
      const closure = routeClosures.get(route.screenId);
      const unread = unreadOnPath.get(route.screenId);
      if (closure !== undefined && !closure.has(file) && unread !== undefined) {
        // The screen may reach the file through a file whose imports usabl did not read.
        if (!unreadGuesses.includes(unread.reason)) unreadGuesses.push(unread.reason);
        addAffected(affectedByScreen, {
          screenId: route.screenId,
          url: manualUrlOverride(config, file, route.screenId) ?? routeUrl(config.appBaseUrl, route.url),
          provenance: 'route-graph',
          importChain: [route.entryFile, unread.file, file],
          reason: `${unread.reason}, including ${file}.`,
        });
        continue;
      }
      if (closure === undefined || !closure.has(file)) {
        continue;
      }
      mapped = true;
      // Route graph decides affected screen identity. Manual surfaces may still
      // override that screen's scan URL so query variants remain operator-controlled.
      const url = manualUrlOverride(config, file, route.screenId) ?? routeUrl(config.appBaseUrl, route.url);
      addAffected(affectedByScreen, {
        screenId: route.screenId,
        url,
        provenance: 'route-graph',
        importChain: [route.entryFile, file],
      });
    }

    if (mapped) {
      continue;
    }

    let manualMatch = false;
    // Manual surfaces are additive fallback after discovery. They can rescue
    // known files, but they never replace route discovery or hide unmapped UI.
    for (const surface of config.surfaces) {
      if (!surface.files.includes(file)) {
        continue;
      }
      manualMatch = true;
      addAffected(affectedByScreen, {
        screenId: surface.id,
        url: surface.url,
        provenance: 'manual',
      });
    }

    if (!manualMatch) {
      // A changed UI file with no route-graph, wide-blast, or manual mapping is a
      // real coverage gap. Silent empties would let the gate misread this as safe.
      unresolvedFiles.push(file);
      const directDiagnostics = await inspectDirectImports(fs, file, aliasConfig);
      const combinedUnresolvable = [...graph.unresolvable, ...directDiagnostics];
      const onPaths = combinedUnresolvable.filter((entry) => entry.importer !== file && graph.visited.has(entry.importer));
      const packageFolders = await readPackageFolders(fs, [file], onPaths, packageFolderReads);
      const reason = buildUnresolvedReason(
        file,
        combinedUnresolvable,
        graph.visited,
        // A file this set leaves out only because of the story tool page gets the story tool note.
        loadedTestFileNotes.get(file) ?? (storyToolPage && isTestFile(file) ? storyToolNote(file) : undefined),
        packageFolders,
        budgets.steps,
      );
      const note = budgets.steps.exhausted ? `${globBudgetLoadsNote(RUN_GLOB_MATCH_STEPS, 'the changed files')} ` : '';
      // A screen planned only because an unread file on its path may load this file is checked,
      // but no import usabl read shows that it renders the file, so the file stays a gap.
      const guess =
        unreadGuesses.length === 0
          ? ''
          : `${unreadGuesses.join('; ')}. usabl checks each screen whose imports reach such a file, but no import usabl read reaches ${file}, so it stays a gap. `;
      gaps.push({ ref: file, state: 'unresolved', reason: `${note}${guess}${reason}` });
    }
  }

  const discoveryNotes = [
    ...(uiFiles.length > 0 ? [] : unreadableAliasConfigNotes(aliasConfig)),
    ...notFollowedAliasConfigNotes(aliasConfig, uiFiles.length > 0),
    ...aliasConflictNotes(graph, uiFiles),
  ];
  return {
    changedFiles,
    affected: [...affectedByScreen.values()],
    unresolvedFiles,
    gaps,
    nothingToCheck: false,
    ...excluded,
    // Omitted when empty, so a Coverage with nothing to disclose has the same shape it always had.
    ...(discoveryNotes.length === 0 ? {} : { discoveryNotes }),
  };
}
