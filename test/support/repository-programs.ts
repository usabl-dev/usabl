/**
 * Every way a repository's own files can make git start a program, each planted as a script that
 * writes a line to a marker file outside the repository. The suites that use this plant one at a
 * time, check with plain git that git does start it, and then run every kind of git call usabl
 * makes and expect the marker to stay empty.
 *
 * A suite that uses stopInProcess or checkInProcess mocks buildDeps with fakeScanBuildDeps
 * (fake-scan-build.ts), so no browser starts.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { vi } from 'vitest';
import { main } from '../../src/cli.js';
import type { UsablConfig } from '../../src/contracts/index.js';
import { makeGitReader } from '../../src/deps/git.js';
import { gitIgnoreState } from '../../src/deps/session.js';
import { makeHistoryGit } from '../../src/history/git.js';
import { makeLedgerGit } from '../../src/history/ledger-git.js';
import { configOnDefaultBranch, findDefaultBranch, gitRunner } from '../../src/install/repo-git.js';
import { findRepositoryRoot, makeStopHookRunnerPorts, runStopHookFromStdin } from '../../src/surfaces/stop-hook-runner.js';
import { findStartingCommit, scopeGit } from '../../src/surfaces/stop-hook-scope.js';
import { HOOK_NAMES } from './hook-names.js';
import { memoryPinStore } from './memory-pin-store.js';

export { HOOK_NAMES };

export const CONFIG: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [{ id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] }],
  guardedPaths: [],
};

/** The app with the change that adds accessibility barriers. */
export const BROKEN = 'export const App = 1;\nexport const Inaccessible = true;\n';

let repositories = 0;

/**
 * main holds the config and the app. origin/HEAD names main, so a stop checks the branch. side
 * edits the app another way, for the merge driver's control. feature commits one edit, and the
 * working tree holds another, a line ending change, and a new file.
 */
export async function makeRepository(work: string, name: string, app = 'export const App = 4;\n'): Promise<string> {
  repositories += 1;
  const repo = join(work, `${name}-${String(repositories)}`);
  git(work, 'init', '-q', '-b', 'main', repo);
  await write(repo, '.gitignore', '.usabl/\n');
  await write(repo, 'usabl.config.json', JSON.stringify(CONFIG, null, 2) + '\n');
  await write(repo, 'src/App.tsx', 'export const App = 1;\n');
  await write(repo, 'src/Lines.tsx', 'export const a = 1;\nexport const b = 2;\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(repo, 'switch', '-q', '-c', 'side');
  await write(repo, 'src/App.tsx', 'export const App = 2;\n');
  git(repo, 'commit', '-q', '-am', 'side');
  git(repo, 'switch', '-q', '-c', 'feature', 'main');
  await write(repo, 'src/App.tsx', 'export const App = 3;\n');
  git(repo, 'commit', '-q', '-am', 'change');
  await write(repo, 'src/App.tsx', app);
  await write(repo, 'src/Lines.tsx', 'export const a = 1;\r\nexport const b = 2;\r\n');
  // A new file outside the UI globs, so no screen is left unmapped.
  await write(repo, 'notes/new.md', 'A new note.\n');
  return repo;
}

export interface StopAnswer {
  decision?: string;
  reason?: string;
  systemMessage?: string;
}

/** A stop in this process, with the buildDeps the calling suite mocks. */
export async function stopInProcess(repo: string): Promise<StopAnswer> {
  const out: string[] = [];
  const ports = {
    ...makeStopHookRunnerPorts({ startDir: repo, env: {} }),
    pins: memoryPinStore(),
    stdoutWrite: async (text: string) => {
      out.push(text);
    },
    stderrWrite: async () => {},
  };
  await runStopHookFromStdin(JSON.stringify({ session_id: `programs-${String(repositories)}`, stop_hook_active: false }), ports);
  const line = out.join('').split('\n').find((text) => text.trim().length > 0);
  return line === undefined ? {} : (JSON.parse(line) as StopAnswer);
}

/** `usabl check` in this process, from the repository. It changes the process folder while it runs. */
export async function checkInProcess(repo: string, args: string[] = []): Promise<{ code: number; text: string }> {
  const printed: string[] = [];
  const capture = ((chunk: string | Uint8Array) => {
    printed.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(capture);
  const before = process.cwd();
  try {
    process.chdir(repo);
    const code = await main(['check', ...args]);
    return { code, text: printed.join('') };
  } finally {
    process.chdir(before);
    out.mockRestore();
    err.mockRestore();
  }
}

// Runs a read and keeps going when it fails: a planted setting may make a read fail, and a case
// asks only what git started.
async function attempt(read: () => Promise<unknown>): Promise<void> {
  try {
    await read();
  } catch {
    // The failure itself is not what the case checks.
  }
}

/**
 * Every kind of git call usabl makes, in the repository, each once, with no change to process
 * state. A whole stop and a whole check run these same calls more times.
 */
export async function everyGitCall(repo: string): Promise<void> {
  // The Stop hook's own calls: the repository it works in, the config it reads at HEAD, and the
  // search for the starting commit and where policy is read.
  await attempt(() => Promise.resolve(findRepositoryRoot(repo)));
  await attempt(() => makeStopHookRunnerPorts({ startDir: repo, env: {} }).readConfigBytes());
  await attempt(() => findStartingCommit(scopeGit(repo)));
  // Each method of the git reader, the walk, the receipt tree read, and the tree the history of
  // main scans records.
  const reader = makeGitReader({ cwd: repo });
  await attempt(() => reader.statusZ());
  await attempt(() => reader.writeTree());
  await attempt(() => reader.indexedTree());
  await attempt(() => reader.diffNameOnly('main'));
  await attempt(() => reader.diffNameOnly('no-such-ref'));
  await attempt(() => reader.show('main', 'usabl.config.json'));
  await attempt(() => reader.show('HEAD', 'src'));
  await attempt(async () => reader.commitOf?.('main'));
  await attempt(async () => reader.blobSize?.('main', 'usabl.config.json'));
  await attempt(() => reader.listEntries('main', ['src'], { recursive: true, text: 'blobs' }));
  await attempt(() => reader.tracksFileMode());
  await attempt(() => reader.lsTree('main', ['usabl.config.json']));
  await attempt(() => reader.lsFiles('main', 'src'));
  await attempt(() => reader.lsFilesUnder('main', ['src']));
  await attempt(() => reader.headRef());
  await attempt(() => reader.checkoutState());
  // The session file's ignore check.
  await attempt(() => gitIgnoreState(repo, '.usabl/session/storage-state.json'));
  // The install reads of origin's default branch.
  const install = gitRunner(repo);
  await attempt(() => findDefaultBranch(install));
  await attempt(() =>
    configOnDefaultBranch(
      {
        readFile: async (path) => readFile(join(repo, path), 'utf8').catch(() => null),
        glob: async () => [],
        writeFile: async () => {},
      },
      install,
    ),
  );
  // The history writer: a commit on a branch of its own, and its reads.
  const history = makeHistoryGit({ cwd: repo, ref: 'refs/heads/usabl-programs' });
  await attempt(async () => {
    const commit = await history.commitFile(null, 'records/one.json', '{}\n', 'record');
    await history.setBranch('usabl-programs', commit);
    await history.listFiles(commit);
    await history.readFile(commit, 'records/one.json');
    await history.isAncestor(commit, commit);
    await history.resolveCommit('usabl-programs');
    await history.commitParents?.([commit]);
    await history.listCommits?.(commit, 2);
  });
  // The ledger reads of the first-parent line.
  const ledger = makeLedgerGit({ cwd: repo });
  await attempt(async () => {
    await ledger.isRepository();
    await ledger.isShallow();
    const head = await ledger.resolveCommit('HEAD');
    await ledger.firstParentLine('HEAD');
    await ledger.commitsChanging('HEAD', 'usabl.config.json');
    if (head !== null) await ledger.readFile(head, 'usabl.config.json');
  });
}


// The git subcommands usabl runs. An alias with one of these names never runs, because git runs
// its own command first, and a case checks that.
export const SUBCOMMANDS = [
  'add',
  'cat-file',
  'check-ignore',
  'commit-tree',
  'config',
  'for-each-ref',
  'hash-object',
  'init',
  'log',
  'ls-files',
  'ls-tree',
  'merge-base',
  'read-tree',
  'remote',
  'rev-list',
  'rev-parse',
  'show',
  'symbolic-ref',
  'update-index',
  'update-ref',
  'version',
  'write-tree',
] as const;

export const REAL_GIT = process.platform === 'win32' ? 'git' : execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

/** The environment plain git runs with in a control: no editor, pager, or git setting from the host. */
export function plainEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_') || ['EDITOR', 'VISUAL', 'PAGER'].includes(key)) continue;
    env[key] = value;
  }
  return { ...env, GIT_AUTHOR_NAME: 'usabl test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'usabl test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
}

/** Plain git in the repository, as a person runs it. Throws when git fails. */
export function git(repo: string, ...args: string[]): string {
  return execFileSync(REAL_GIT, args, { cwd: repo, encoding: 'utf8', env: plainEnvironment(), stdio: ['ignore', 'pipe', 'ignore'] });
}

/** Plain git in the repository, for a control: its exit code does not matter, only what it starts. */
export function gitTry(repo: string, args: string[], input = ''): void {
  spawnSync(REAL_GIT, args, { cwd: repo, env: plainEnvironment(), input, stdio: ['pipe', 'ignore', 'ignore'], timeout: 30_000 });
}

export async function write(repo: string, path: string, text: string): Promise<void> {
  await mkdir(join(repo, path, '..'), { recursive: true });
  await writeFile(join(repo, path), text);
}

export interface Planted {
  repo: string;
  // The program a setting names. It writes its name and arguments to the marker, passes stdin
  // through for a filter or a text conversion, and exits 0.
  program: string;
  marker: string;
}

/** Writes a program that logs each run to the marker. */
export async function plantProgram(path: string, marker: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(
    path,
    [
      '#!/bin/sh',
      `echo "$(basename "$0") $*" >> '${marker}'`,
      'case "$1" in clean|smudge|textconv) exec cat ;; esac',
      'exit 0',
      '',
    ].join('\n'),
  );
  await chmod(path, 0o755);
  await writeFile(marker, '', { flag: 'a' });
}

export async function markerText(marker: string): Promise<string> {
  return readFile(marker, 'utf8');
}

export async function clearMarker(marker: string): Promise<void> {
  await writeFile(marker, '');
}

function config(repo: string, key: string, value: string, add = false): void {
  git(repo, 'config', ...(add ? ['--add'] : []), key, value);
}

async function infoAttributes(repo: string, line: string): Promise<void> {
  await appendFile(join(repo, '.git', 'info', 'attributes'), `${line}\n`);
}

// A blob HEAD holds, as a loose object: a file the stop and the check read at HEAD.
function looseObjectPath(repo: string, id: string): string {
  return join(repo, '.git', 'objects', id.slice(0, 2), id.slice(2));
}

/**
 * A partial clone whose remote is reached through `url`. The object usabl.config.json has at HEAD
 * is taken out of the clone, so a read of it asks git to fetch it from the remote.
 */
async function partialClone(repo: string, url: string): Promise<void> {
  config(repo, 'core.repositoryformatversion', '1');
  config(repo, 'extensions.partialclone', 'origin');
  config(repo, 'remote.origin.promisor', 'true');
  config(repo, 'remote.origin.url', url);
  const id = git(repo, 'rev-parse', 'HEAD:usabl.config.json').trim();
  await rm(looseObjectPath(repo, id), { force: true });
}

// A plain git command that asks for the object the partial clone left out.
function lazyFetchControl(repo: string): void {
  const id = git(repo, 'rev-parse', 'HEAD:usabl.config.json').trim();
  gitTry(repo, ['cat-file', '-p', id]);
}

// Makes HEAD a commit with a signature header, so a log that checks signatures runs gpg.program.
function signHead(repo: string): void {
  const body = git(repo, 'cat-file', 'commit', 'HEAD');
  const signature = 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n -----END PGP SIGNATURE-----\n';
  const signed = body.replace(/^(committer [^\n]*\n)/mu, `$1${signature}`);
  const id = execFileSync(REAL_GIT, ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: repo, input: signed, encoding: 'utf8', env: plainEnvironment() }).trim();
  git(repo, 'update-ref', 'refs/heads/feature', id);
}

// Two loose objects in the folder git counts, so `gc.auto=1` asks for a collection.
async function looseObjectsToCount(repo: string): Promise<void> {
  let found = 0;
  for (let n = 0; found < 3 && n < 100_000; n += 1) {
    const text = `usabl gc probe ${String(n)}\n`;
    const id = createHash('sha1').update(`blob ${String(Buffer.byteLength(text))}\0${text}`).digest('hex');
    if (!id.startsWith('17')) continue;
    execFileSync(REAL_GIT, ['hash-object', '-w', '--stdin'], { cwd: repo, input: text, env: plainEnvironment() });
    found += 1;
  }
}

export interface Mechanism {
  name: string;
  plant(planted: Planted): Promise<void>;
  // A plain git command that starts the planted program, so the case shows the plant is live.
  // Null when no plain command starts it on this machine without a terminal or a server.
  control: ((planted: Planted) => void | Promise<void>) | null;
  // True when the plant takes an object out of the clone, so a read of it fails.
  removesAnObject?: boolean;
}

const statusControl = ({ repo }: Planted): void => gitTry(repo, ['status', '--porcelain']);

async function hookFiles(folder: string, program: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  for (const name of HOOK_NAMES) {
    await writeFile(join(folder, name), `#!/bin/sh\nexec '${program}' hook-${name} "$@"\n`);
    await chmod(join(folder, name), 0o755);
  }
}

// Writes the index and moves a ref, which runs post-index-change and reference-transaction.
const hookControl = ({ repo }: Planted): void => {
  execFileSync(REAL_GIT, ['read-tree', 'HEAD'], { cwd: repo, env: { ...plainEnvironment(), GIT_INDEX_FILE: join(repo, '.git', 'control-index') }, stdio: 'ignore' });
  gitTry(repo, ['update-ref', 'refs/usabl-control', 'HEAD']);
};

export const MECHANISMS: Mechanism[] = [
  {
    name: 'core.fsmonitor in .git/config',
    plant: async ({ repo, program }) => config(repo, 'core.fsmonitor', `${program} fsmonitor`),
    control: statusControl,
  },
  {
    name: 'core.fsmonitor through include.path',
    plant: async ({ repo, program }) => {
      await writeFile(join(repo, '.git', 'extra.cfg'), `[core]\n\tfsmonitor = ${program} fsmonitor-include\n`);
      config(repo, 'include.path', join(repo, '.git', 'extra.cfg'));
    },
    control: statusControl,
  },
  {
    name: 'core.fsmonitor through includeIf',
    plant: async ({ repo, program }) => {
      await writeFile(join(repo, '.git', 'extra-if.cfg'), `[core]\n\tfsmonitor = ${program} fsmonitor-includeif\n`);
      // A pattern that ends in a slash matches every git folder under it.
      config(repo, `includeIf.gitdir:${repo}/.path`, join(repo, '.git', 'extra-if.cfg'));
    },
    control: statusControl,
  },
  {
    name: 'a hook file for every hook name in .git/hooks',
    plant: async ({ repo, program }) => hookFiles(join(repo, '.git', 'hooks'), program),
    control: hookControl,
  },
  {
    name: 'a hook file for every hook name in a folder core.hooksPath names',
    plant: async ({ repo, program }) => {
      await hookFiles(join(repo, '.git', 'other-hooks'), program);
      config(repo, 'core.hooksPath', join(repo, '.git', 'other-hooks'));
    },
    control: hookControl,
  },
  {
    name: 'a hook set in config for every hook name (hook.<name>.command)',
    plant: async ({ repo, program }) => {
      config(repo, 'hook.planted.command', `${program} config-hook`);
      for (const name of HOOK_NAMES) config(repo, 'hook.planted.event', name, true);
    },
    control: hookControl,
  },
  {
    name: 'a clean filter for every path, from .git/info/attributes',
    plant: async ({ repo, program }) => {
      config(repo, 'filter.planted.clean', `${program} clean`);
      await infoAttributes(repo, '* filter=planted');
    },
    control: ({ repo }) => gitTry(repo, ['hash-object', 'src/App.tsx']),
  },
  {
    name: 'a clean filter from a .gitattributes file in the working tree',
    plant: async ({ repo, program }) => {
      config(repo, 'filter.planted.clean', `${program} clean`);
      await write(repo, 'src/.gitattributes', '* filter=planted\n');
    },
    control: ({ repo }) => gitTry(repo, ['hash-object', 'src/App.tsx']),
  },
  {
    name: 'a process filter (filter.<name>.process)',
    plant: async ({ repo, program }) => {
      config(repo, 'filter.planted.process', `${program} process`);
      await infoAttributes(repo, '* filter=planted');
    },
    control: ({ repo }) => gitTry(repo, ['hash-object', 'src/App.tsx']),
  },
  {
    name: 'a smudge filter (filter.<name>.smudge)',
    plant: async ({ repo, program }) => {
      config(repo, 'filter.planted.smudge', `${program} smudge`);
      await infoAttributes(repo, '* filter=planted');
    },
    control: ({ repo }) => gitTry(repo, ['cat-file', '--filters', 'HEAD:src/App.tsx']),
  },
  {
    name: 'a text conversion for diffs (diff.<name>.textconv)',
    plant: async ({ repo, program }) => {
      config(repo, 'diff.planted.textconv', `${program} textconv`);
      await infoAttributes(repo, '* diff=planted');
    },
    control: ({ repo }) => gitTry(repo, ['cat-file', '--textconv', 'HEAD:src/App.tsx']),
  },
  {
    name: 'a diff driver command (diff.<name>.command)',
    plant: async ({ repo, program }) => {
      config(repo, 'diff.planted.command', `${program} diff-command`);
      await infoAttributes(repo, '* diff=planted');
    },
    control: ({ repo }) => gitTry(repo, ['diff', 'main', 'HEAD']),
  },
  {
    name: 'an external diff program (diff.external)',
    plant: async ({ repo, program }) => config(repo, 'diff.external', `${program} diff-external`),
    control: ({ repo }) => gitTry(repo, ['diff', 'main', 'HEAD']),
  },
  {
    name: 'a merge driver (merge.<name>.driver)',
    plant: async ({ repo, program }) => {
      config(repo, 'merge.planted.driver', `${program} merge %O %A %B`);
      await infoAttributes(repo, '* merge=planted');
    },
    control: ({ repo }) => gitTry(repo, ['merge-tree', '--write-tree', 'side', 'feature']),
  },
  {
    name: 'an editor (core.editor and sequence.editor)',
    plant: async ({ repo, program }) => {
      config(repo, 'core.editor', `${program} editor`);
      config(repo, 'sequence.editor', `${program} sequence-editor`);
    },
    control: ({ repo }) => gitTry(repo, ['commit', '--allow-empty']),
  },
  {
    name: 'a pager (core.pager and pager.<command>)',
    plant: async ({ repo, program }) => {
      config(repo, 'core.pager', `${program} pager`);
      for (const name of SUBCOMMANDS) config(repo, `pager.${name}`, `${program} pager-${name}`);
    },
    // git starts a pager only when its output is a terminal, and no test has one.
    control: null,
  },
  {
    name: 'a signature check (gpg.program with log.showSignature and commit.gpgSign)',
    plant: async ({ repo, program }) => {
      signHead(repo);
      config(repo, 'gpg.program', `${program}`);
      config(repo, 'gpg.ssh.program', `${program}`);
      config(repo, 'gpg.x509.program', `${program}`);
      config(repo, 'log.showSignature', 'true');
      config(repo, 'commit.gpgSign', 'true');
    },
    control: ({ repo }) => gitTry(repo, ['log', '-1']),
  },
  {
    name: 'a fetch through the ext transport (partial clone)',
    plant: async ({ repo, program }) => {
      config(repo, 'protocol.ext.allow', 'always');
      await partialClone(repo, `ext::${program} ext %S`);
    },
    control: ({ repo }) => lazyFetchControl(repo),
    removesAnObject: true,
  },
  {
    name: 'a fetch through core.sshCommand (partial clone)',
    plant: async ({ repo, program }) => {
      config(repo, 'core.sshCommand', `${program} ssh`);
      await partialClone(repo, 'ssh://example.invalid/repo.git');
    },
    control: ({ repo }) => lazyFetchControl(repo),
    removesAnObject: true,
  },
  {
    name: 'a fetch through remote.<name>.uploadpack (partial clone)',
    plant: async ({ repo, program }) => {
      config(repo, 'remote.origin.uploadpack', `${program} upload-pack`);
      await partialClone(repo, join(repo, '..', 'no-such-remote'));
    },
    control: ({ repo }) => lazyFetchControl(repo),
    removesAnObject: true,
  },
  {
    name: 'a fetch through core.gitProxy (partial clone)',
    plant: async ({ repo, program }) => {
      // git runs the proxy without a shell, so the setting is the program's path alone.
      config(repo, 'core.gitProxy', program);
      await partialClone(repo, 'git://example.invalid/repo.git');
    },
    control: ({ repo }) => lazyFetchControl(repo),
    removesAnObject: true,
  },
  {
    name: 'a credential helper and an askpass program',
    plant: async ({ repo, program }) => {
      config(repo, 'credential.helper', `!${program} credential`);
      config(repo, 'core.askPass', `${program} askpass`);
      await partialClone(repo, 'https://127.0.0.1:9/repo.git');
    },
    control: ({ repo }) => gitTry(repo, ['credential', 'fill'], 'protocol=https\nhost=example.invalid\n\n'),
    removesAnObject: true,
  },
  {
    name: 'an alternate refs command (core.alternateRefsCommand)',
    plant: async ({ repo, program }) => {
      const other = join(repo, '..', `${repo.split('/').at(-1) ?? 'repo'}-alternate`);
      await mkdir(other, { recursive: true });
      git(other, 'init', '-q', '-b', 'main');
      git(other, 'commit', '-q', '--allow-empty', '-m', 'other');
      await writeFile(join(repo, '.git', 'objects', 'info', 'alternates'), `${join(other, '.git', 'objects')}\n`);
      config(repo, 'core.alternateRefsCommand', `${program} alternate-refs`);
    },
    control: ({ repo }) => gitTry(repo, ['fetch', '-q', join(repo, '..', `${repo.split('/').at(-1) ?? 'repo'}-alternate`), 'main']),
  },
  {
    name: 'a pack objects hook (uploadpack.packObjectsHook)',
    plant: async ({ repo, program }) => config(repo, 'uploadpack.packObjectsHook', `${program} pack-objects-hook`),
    // git reads this one only from the system, global, or command line config, never the repository's.
    control: null,
  },
  {
    name: 'automatic collection and maintenance (gc.auto, maintenance.auto, gc.recentObjectsHook)',
    plant: async ({ repo, program }) => {
      await looseObjectsToCount(repo);
      config(repo, 'gc.auto', '1');
      config(repo, 'gc.autoDetach', 'false');
      config(repo, 'maintenance.auto', 'true');
      config(repo, 'maintenance.autoDetach', 'false');
      config(repo, 'gc.recentObjectsHook', `${program} recent-objects`);
      config(repo, 'hook.planted-gc.command', `${program} pre-auto-gc`);
      config(repo, 'hook.planted-gc.event', 'pre-auto-gc');
    },
    control: ({ repo }) => gitTry(repo, ['gc', '--auto']),
  },
  {
    name: 'an alias for each command usabl runs',
    plant: async ({ repo, program }) => {
      for (const name of SUBCOMMANDS) config(repo, `alias.${name}`, `!${program} alias-${name}`);
      config(repo, 'alias.usabl-control', `!${program} alias-control`);
    },
    control: ({ repo }) => gitTry(repo, ['usabl-control']),
  },
  {
    name: 'programs only commands usabl never runs start (trailers, mail, tools, browsers)',
    plant: async ({ repo, program }) => {
      config(repo, 'trailer.planted.cmd', `${program} trailer`);
      config(repo, 'sendemail.toCmd', `${program} send-to`);
      config(repo, 'sendemail.ccCmd', `${program} send-cc`);
      config(repo, 'diff.tool', 'planted');
      config(repo, 'difftool.planted.cmd', `${program} difftool`);
      config(repo, 'merge.tool', 'planted');
      config(repo, 'mergetool.planted.cmd', `${program} mergetool`);
      config(repo, 'web.browser', 'planted');
      config(repo, 'browser.planted.cmd', `${program} browser`);
      config(repo, 'man.viewer', 'planted');
      config(repo, 'man.planted.cmd', `${program} man`);
      config(repo, 'interactive.diffFilter', `${program} diff-filter`);
      config(repo, 'gpg.ssh.defaultKeyCommand', `${program} default-key`);
    },
    control: null,
  },
];
