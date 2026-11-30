/**
 * The program and the environment every git command usabl runs gets. It keeps git's answers to what
 * the repository stores, whatever a local setting asks for, keeps git's own messages in English, and
 * keeps git from starting any program the repository names. The same place finds the `pgrep` the
 * Stop hook runs.
 */
import { accessSync, constants, lstatSync, readlinkSync, statSync, type Stats } from 'node:fs';
import { delimiter as pathDelimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

// Variables that point git at another repository, index, object store, work tree, config, or
// attribute source than the one in the folder usabl runs in. With GIT_DIR and GIT_WORK_TREE set to
// a decoy, every read described the decoy, and a check run that way saved a receipt for files it
// never read. usabl finds the repository from the folder it runs in, so it gives git none of them.
const POINTS_ELSEWHERE: ReadonlySet<string> = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_QUARANTINE_PATH',
  'GIT_SHALLOW_FILE',
  'GIT_NAMESPACE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_ICASE_PATHSPECS',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
]);

// Every GIT_CONFIG_* variable (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT, GIT_CONFIG_KEY_n and
// GIT_CONFIG_VALUE_n, GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, GIT_CONFIG_NOSYSTEM, GIT_CONFIG) and
// every GIT_ATTR_* variable (GIT_ATTR_SOURCE, GIT_ATTR_NOSYSTEM).
const POINTS_ELSEWHERE_PREFIXES = ['GIT_CONFIG', 'GIT_ATTR_'] as const;

// The tools usabl finds on PATH itself. Every other program it runs is either a path it was given,
// such as a browser, or a command run on the user's behalf that is meant to use project tools.
export type TrustedTool = 'git' | 'pgrep';

/** The file to run and the environment to run it with. */
export interface TrustedProcess {
  file: string;
  env: NodeJS.ProcessEnv;
}

// macOS and Windows compare file names without regard to case by default.
const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';

function sameName(path: string): string {
  return CASE_INSENSITIVE ? path.toLowerCase() : path;
}

// The parts of a path after its root, as written, with no `..` folded.
function partsOf(path: string): string[] {
  return path.slice(parse(path).root.length).split(/[\\/]/u);
}

/**
 * The real path of a path, read part by part from the root in the order the kernel reads it: each
 * link is read when it is reached, so a `..` after a link goes up from where the link points, not
 * from the folder that holds the link. `repo/lnk/../../x`, with `repo/lnk` a link to `repo/a/b`, is
 * `repo/x`. A relative path is read from the current folder. A link whose target does not exist yet
 * is read through to that target, so a link to a folder that is made later still names where that
 * folder will be. From the first part that does not exist, the rest is added as text.
 */
function realPathAlong(path: string): string {
  const absolute = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
  let current = parse(absolute).root;
  // The parts still to read, the next one last.
  const pending = partsOf(absolute).reverse();
  let links = 0;
  while (pending.length > 0) {
    const part = pending.pop() ?? '';
    if (part === '' || part === '.') continue;
    // current is a real path here, so its parent is where the kernel goes.
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    // Most PATH entries name no folder, so a missing name is found without an error thrown.
    const entry = lstatOrNull(next);
    if (entry === null) return resolve(next, ...pending.reverse());
    if (entry.isSymbolicLink()) {
      let target: string;
      try {
        if (links >= MAX_LINKS) throw new Error('too many links');
        target = readlinkSync(next);
      } catch {
        return resolve(next, ...pending.reverse());
      }
      links += 1;
      if (isAbsolute(target)) current = parse(target).root;
      pending.push(...partsOf(isAbsolute(target) ? target : `${sep}${target}`).reverse());
      continue;
    }
    current = next;
  }
  return current;
}

// The most links one path is read through, as Linux allows.
const MAX_LINKS = 40;

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

// Whether the path is the folder or inside it. Both are absolute.
function inside(folder: string, path: string): boolean {
  const between = relative(sameName(folder), sameName(path));
  return between === '' || (between !== '..' && !between.startsWith(`..${sep}`) && !isAbsolute(between));
}

// Whether the last two parts of the path are node_modules/.bin, the folders npm exec and npm run put
// first on PATH, for the project and for each folder above it.
function isPackageBin(path: string): boolean {
  const parts = sameName(path).split(sep).filter((part) => part.length > 0);
  return parts.at(-2) === 'node_modules' && parts.at(-1) === '.bin';
}

/**
 * The repository root above a folder, or null: the nearest folder, the folder itself included, that
 * holds a `.git` entry of any kind. This is the root git finds, and it is found without running git,
 * so it is known before git runs.
 */
function repositoryRootAbove(folder: string): string | null {
  let current = resolve(folder);
  for (;;) {
    if (lstatOrNull(join(current, '.git')) !== null) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * The folders a process in the session can write and usabl must never run a tool from: each folder
 * a command runs in, and the repository root above it. Each is kept as given and as its real path.
 */
function workFolders(folders: readonly string[]): string[] {
  const found: string[] = [];
  for (const folder of folders) {
    const root = repositoryRootAbove(folder);
    for (const path of root === null ? [folder] : [folder, root]) found.push(resolve(path), realPathAlong(path));
  }
  return found;
}

// Whether a folder may hold a tool usabl runs: it is not a node_modules/.bin folder and not inside a
// work folder, both as written and as its real path.
function trustedFolder(path: string, work: readonly string[]): boolean {
  const dropped = (form: string): boolean => isPackageBin(form) || work.some((folder) => inside(folder, form));
  // The name as written is read first, since it needs no file system call.
  return !dropped(resolve(path)) && !dropped(realPathAlong(path));
}

/**
 * The PATH entries usabl finds git and pgrep in, in their order. It drops each entry that:
 *
 * - is empty or relative. An empty entry means the current folder, and a relative one names a
 *   folder that depends on where a process runs, and git changes its own folder.
 * - ends in node_modules/.bin. npm exec puts the project's own first, so a `git` a process in the
 *   session wrote there decided everything usabl learned about the repository.
 * - is inside one of the folders, or inside the repository root above one, as written or by its
 *   real path, so a link or `..` cannot name a folder there from outside.
 *
 * The entries are split on the platform's PATH delimiter, so a Windows drive letter stays whole.
 */
export function trustedToolPath(
  pathValue: string | undefined,
  folders: readonly string[],
  delimiter: string = pathDelimiter,
): string[] {
  return keptEntries(pathValue, workFolders(folders), delimiter);
}

function keptEntries(pathValue: string | undefined, work: readonly string[], delimiter: string): string[] {
  const kept: string[] = [];
  for (const written of (pathValue ?? '').split(delimiter)) {
    // Windows allows an entry in double quotes, for a folder whose name holds the delimiter.
    const entry = process.platform === 'win32' ? written.replace(/^"(.*)"$/u, '$1') : written;
    if (entry.length === 0 || !isAbsolute(entry)) continue;
    if (trustedFolder(entry, work)) kept.push(entry);
  }
  return kept;
}

// The names a tool can have in a folder. On Windows, Node finds a program by name with the .com or
// .exe ending, and runs no other kind without a shell.
function fileNames(tool: TrustedTool): string[] {
  return process.platform === 'win32' ? [`${tool}.com`, `${tool}.exe`] : [tool];
}

function runnable(path: string): boolean {
  try {
    if (statSync(path, { throwIfNoEntry: false })?.isFile() !== true) return false;
    if (process.platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// The error Node gives when a program is not found, so every caller reads a missing tool the way it
// read one before.
function toolMissing(tool: TrustedTool): Error {
  return Object.assign(new Error(`spawn ${tool} ENOENT`), { code: 'ENOENT', errno: -2, syscall: `spawn ${tool}`, path: tool });
}

// The PATH variable's name in this environment. Windows reads it without regard to case.
function pathKeys(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter((key) => (process.platform === 'win32' ? key.toUpperCase() === 'PATH' : key === 'PATH'));
}

/**
 * The tool to run from the folders a command runs in, as an absolute path, with this process's
 * environment. The tool is found only in the PATH entries trustedToolPath keeps, and a file there
 * that is a link into a dropped folder is passed over. The environment carries the same PATH, so a
 * program git starts by name, such as `sh`, is found in the same folders. gitProcess also turns
 * off every program the repository names. When no entry holds the tool, this throws the
 * error Node gives for a missing program, and it never falls back to a dropped folder.
 *
 * Nothing is kept between calls, so each command reads PATH and the folders as they are when it
 * starts.
 */
export function trustedProcess(tool: TrustedTool, folders: readonly string[]): TrustedProcess {
  const keys = pathKeys(process.env);
  const pathValue = keys.length === 0 ? undefined : process.env[keys[0] ?? 'PATH'];
  const work = workFolders(folders);
  const kept = keptEntries(pathValue, work, pathDelimiter);
  let file: string | null = null;
  for (const folder of kept) {
    for (const name of fileNames(tool)) {
      const candidate = join(folder, name);
      if (runnable(candidate) && trustedFolder(dirname(realPathAlong(candidate)), work)) {
        file = candidate;
        break;
      }
    }
    if (file !== null) break;
  }
  if (file === null) throw toolMissing(tool);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (POINTS_ELSEWHERE.has(upper) || POINTS_ELSEWHERE_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    if (keys.includes(key)) continue;
    env[key] = value;
  }
  env[keys[0] ?? 'PATH'] = kept.join(pathDelimiter);
  return { file, env };
}

// Every hook name git knows, as of git 2.56. git runs a hook only for one of these names.
const HOOK_NAMES = [
  'applypatch-msg',
  'commit-msg',
  'fsmonitor-watchman',
  'p4-changelist',
  'p4-post-changelist',
  'p4-pre-submit',
  'p4-prepare-changelist',
  'post-applypatch',
  'post-checkout',
  'post-commit',
  'post-index-change',
  'post-merge',
  'post-receive',
  'post-rewrite',
  'post-update',
  'pre-applypatch',
  'pre-auto-gc',
  'pre-commit',
  'pre-merge-commit',
  'pre-push',
  'pre-rebase',
  'pre-receive',
  'prepare-commit-msg',
  'proc-receive',
  'push-to-checkout',
  'reference-transaction',
  'sendemail-validate',
  'update',
] as const;

/**
 * Settings that keep git from starting a program the repository names. The agent can write
 * `.git/config`, every file it includes, `.git/hooks`, `.git/info/attributes`, and
 * `.gitattributes`. An fsmonitor program set there ran inside usabl's tree read: it put clean bytes
 * on disk for the scan and loaded the honest tree into usabl's temporary index, so a stop over a
 * change with accessibility barriers said VERIFIED. git reads these as command line settings, after
 * every config file and every file a config file includes, so they win over the repository's own.
 *
 * - core.fsmonitor empty: git asks no fsmonitor program which files changed.
 * - core.hooksPath=/dev/null: git looks for each hook file in a folder that cannot exist.
 * - hook.<name>.enabled=false for every hook name: git runs no hook set in config with
 *   hook.<friendly-name>.command, which core.hooksPath does not turn off.
 * - gc.auto=0 and maintenance.auto=false: no command starts a collection or maintenance on its own.
 *
 * They go in GIT_CONFIG_PARAMETERS in the form git 2.30 reads, and newer git reads too. Every other
 * way git starts a program is reached only by a command usabl never runs, or turned off by
 * PROGRAMS_OFF_ENVIRONMENT below. The docs list each one (ground truth, section 8).
 */
const PROGRAMS_OFF_SETTINGS: ReadonlyArray<readonly [string, string]> = [
  ['core.fsmonitor', ''],
  ['core.hooksPath', '/dev/null'],
  ...HOOK_NAMES.map((name) => [`hook.${name}.enabled`, 'false'] as const),
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
];

/**
 * The environment every git usabl runs gets, on top of the settings above.
 *
 * - GIT_ALLOW_PROTOCOL=none: git uses no transport (none has that name), whatever
 *   protocol.<name>.allow the repository sets. In a partial clone, a read of an object the clone
 *   does not have asked the remote for it, and that ran the programs a fetch runs: core.sshCommand,
 *   remote.<name>.uploadpack, core.gitProxy, an ext:: command, a credential helper. No git usabl
 *   runs uses the network, so such a read fails instead.
 * - GIT_NO_LAZY_FETCH=1: git 2.45 and later do not try that fetch at all.
 * - GIT_PAGER=cat: git reads cat as no pager, over core.pager and pager.<command>.
 * - GIT_EDITOR=: : git reads ":" as no editor, over core.editor.
 */
const PROGRAMS_OFF_ENVIRONMENT = {
  GIT_CONFIG_PARAMETERS: PROGRAMS_OFF_SETTINGS.map(([key, value]) => `'${key}=${value}'`).join(' '),
  GIT_ALLOW_PROTOCOL: 'none',
  GIT_NO_LAZY_FETCH: '1',
  GIT_PAGER: 'cat',
  GIT_EDITOR: ':',
} as const;

/**
 * git for a command run in the folder, with this process's environment without the variables that
 * point git elsewhere, and with PROGRAMS_OFF_ENVIRONMENT, so git starts no program the repository
 * names. Callers add their own settings to the environment after it, and the fixed settings last;
 * none of them sets these variables. Throws as a missing git when no trusted PATH entry holds git.
 */
export function gitProcess(folder: string): TrustedProcess {
  const tool = trustedProcess('git', [folder]);
  return { file: tool.file, env: { ...tool.env, ...PROGRAMS_OFF_ENVIRONMENT } };
}

/**
 * git reads objects and commit parents as stored, never as a local file rewrites them.
 *
 * GIT_NO_REPLACE_OBJECTS=1: `git replace` makes git read one object as another everywhere, so a
 * replaced HEAD tree that holds a staged edit made git status read clean, and a replaced policy
 * blob read as other text at the trusted ref while its id stayed the same.
 *
 * GIT_GRAFT_FILE=/dev/null: a line in `.git/info/grafts` gives a commit other parents, so a graft
 * that makes HEAD a parent of the trusted commit made `git diff <trusted>...HEAD` list nothing for a
 * committed edit. /dev/null holds no grafts, and git reads it as empty on every platform.
 */
export const STORED_OBJECTS_ENVIRONMENT = {
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_GRAFT_FILE: '/dev/null',
} as const;

/**
 * LC_ALL=C keeps git's error text in English, because usabl tells a missing file from a failure by
 * that text, and git translates it into the user's language. With -z, file names are raw bytes, so
 * the locale does not change how they are listed.
 *
 * GIT_LITERAL_PATHSPECS=1 makes git read every path as its own exact name. Without it, git reads a
 * path that starts with pathspec magic, such as `:(top)x.json` or `:(literal)x.json`, as an
 * instruction, and lists `x.json` instead, so a guarded file with such a name read as absent at
 * every ref. No command passes a pattern as a path.
 *
 * GIT_OPTIONAL_LOCKS=0: a read never writes the user's index.
 */
export const GIT_ENVIRONMENT = {
  LC_ALL: 'C',
  GIT_LITERAL_PATHSPECS: '1',
  GIT_OPTIONAL_LOCKS: '0',
  ...STORED_OBJECTS_ENVIRONMENT,
} as const;
