/**
 * The real history port, backed by git plumbing. It reads the history branch as objects and writes
 * a new commit without touching the working tree or the index the developer uses.
 *
 * Every read of the history branch goes through the checked reader in src/deps/worktree.ts: the
 * commit, its tree, and each record blob are hashed and compared with their ids. git returns an
 * object as stored, so an object overwritten in .git/objects read as other records, and a ref that
 * named a missing commit read as no history at all. Such an object now stops the read with an error
 * that names it. Only a ref that does not exist reads as no history.
 *
 * This unit reports and writes repository facts only. It must never decide a verdict.
 */
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { assertReadableRef } from '../deps/git.js';
import { STORED_OBJECTS_ENVIRONMENT, gitProcess } from '../deps/git-environment.js';
import { makeWorktreeReader } from '../deps/worktree.js';
import { nameFromBytes } from '../primitives/tree-names.js';
import type { HistoryWriter } from './append.js';
import { HISTORY_REMOTE_REF, HistoryObjectError } from './record.js';

const execFileAsync = promisify(execFile);
// A month of records for a large application can pass the 10 MiB the other git reads allow.
const MAX_BUFFER = 256 * 1024 * 1024;
// History commits are written by a machine, so they carry a fixed identity rather than whoever
// happens to be configured on the runner.
const COMMIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'usabl',
  GIT_AUTHOR_EMAIL: 'usabl@localhost',
  GIT_COMMITTER_NAME: 'usabl',
  GIT_COMMITTER_EMAIL: 'usabl@localhost',
};

async function git(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const tool = gitProcess(cwd);
  const { stdout } = await execFileAsync(tool.file, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    // Commits and their parents are read as stored, never through a graft or a replace ref.
    env: { ...tool.env, ...env, ...STORED_OBJECTS_ENVIRONMENT },
  });
  return stdout;
}

function gitWithInput(cwd: string, args: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // A missing git rejects here, as the spawn error below does.
    const tool = gitProcess(cwd);
    const child = spawn(tool.file, args, { cwd, env: { ...tool.env, ...STORED_OBJECTS_ENVIRONMENT }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`git ${args[0] ?? ''} exited ${code ?? 'without a code'}`));
    });
    child.stdin.end(input, 'utf8');
  });
}

// The modes git gives a regular file.
const FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755']);

function exitCodeOf(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) return null;
  const code = Reflect.get(err, 'code');
  return typeof code === 'number' ? code : null;
}

/**
 * The commits among `commits` that `git rev-list <of>` lists, read as git lists them and ended once
 * every one is found. The walk reads main from the base back, and records name commits near the
 * base, so it seldom reads all of main. When one is not on the line, it reads all of main, as
 * isAncestor does. The commit-graph file is not read, as in isAncestor.
 */
function ancestorsIn(cwd: string, commits: readonly string[], of: string): Promise<Set<string>> {
  const wanted = new Set(commits);
  const found = new Set<string>();
  if (wanted.size === 0) return Promise.resolve(found);
  return new Promise((resolve, reject) => {
    const tool = gitProcess(cwd);
    const child = spawn(tool.file, ['-c', 'core.commitGraph=false', 'rev-list', of], {
      cwd,
      env: { ...tool.env, ...STORED_OBJECTS_ENVIRONMENT },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let settled = false;
    let rest = '';
    const take = (line: string): void => {
      if (wanted.has(line)) found.add(line);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (settled) return;
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) take(line);
      if (found.size === wanted.size) {
        settled = true;
        child.kill();
        resolve(found);
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        reject(new Error(`git rev-list exited ${code ?? 'without a code'}`));
        return;
      }
      take(rest);
      resolve(found);
    });
  });
}

/**
 * `ref` is where the history is read from, as a run names it, for example "origin/usabl/history".
 */
export function makeHistoryGit(options: { cwd?: string; ref?: string } = {}): HistoryWriter {
  const cwd = options.cwd ?? process.cwd();
  const ref = options.ref ?? HISTORY_REMOTE_REF;
  // One rev-list per descendant, so a history of many records costs one git call, not one each.
  const ancestors = new Map<string, Promise<Set<string>>>();
  const tooLong = (): Error =>
    new HistoryObjectError(`the history at ${ref} lists more than ${String(MAX_BUFFER)} bytes of names, more than usabl reads`);
  // Reads of the history's objects, each checked against its id.
  const objects = makeWorktreeReader({ cwd, maxBuffer: MAX_BUFFER, tooLong });

  async function resolveCommit(name: string): Promise<string | null> {
    // A value such as ^main or HEAD:pol can resolve to a commit or a blob it does not name.
    assertReadableRef(name);
    let id: string;
    try {
      // Not peeled here: git peels with a read that answers "missing" for an object it cannot
      // read, so a ref to a damaged or missing commit read as no ref at all.
      id = (await git(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', name])).trim();
    } catch (err) {
      // --quiet exits 1 with no output when the name does not resolve. Anything else is a failure.
      if (exitCodeOf(err) === 1) return null;
      throw err;
    }
    if (id.length === 0) return null;
    // The ref exists, so the commit it names must be there and must hold the bytes its id names.
    return objects.refCommitId(id);
  }

  return {
    ref,
    resolveCommit,
    async listFiles(commit) {
      const folder = await objects.refFolder(commit, null);
      return folder.entries.map((entry) => nameFromBytes(entry.name)).sort();
    },
    async readFile(commit, path) {
      const entry = (await objects.refEntries(commit, [path], false, tooLong)).get(path);
      if (entry === undefined) return null;
      if (entry.type !== 'blob' || !FILE_MODES.has(entry.mode)) {
        throw new HistoryObjectError(`${path} at ${commit} is a ${entry.type === 'blob' ? 'link' : entry.type === 'tree' ? 'folder' : 'submodule'}, not a file`);
      }
      const bytes = (await objects.refBlobs(commit, [entry.id])).get(entry.id);
      if (bytes === undefined || bytes === null) {
        throw new HistoryObjectError(`${path} at ${commit} is larger than the ${String(MAX_BUFFER)} bytes usabl reads`);
      }
      return bytes.toString('utf8');
    },
    async commitParents(commits) {
      return objects.commitParents(commits);
    },
    async listCommits(commit, limit) {
      // The commit-graph file is not read: it is only a list of what to read next, but it should
      // name what the commit objects name.
      const out = await git(cwd, ['-c', 'core.commitGraph=false', 'rev-list', `--max-count=${String(limit)}`, '--end-of-options', commit]);
      return out.split('\n').filter((line) => line.length > 0);
    },
    async isAncestor(commit, of) {
      let set = ancestors.get(of);
      if (set === undefined) {
        // A commit-graph file is not read: git takes parents from it before the commit objects, so
        // a file written elsewhere could cut the scanned commits off main. A shallow file is still
        // read, so an honestly shallow clone keeps working; see Threat 13 in the threat model.
        set = git(cwd, ['-c', 'core.commitGraph=false', 'rev-list', of]).then((out) => new Set(out.split('\n').filter((line) => line.length > 0)));
        ancestors.set(of, set);
      }
      return (await set).has(commit);
    },
    ancestorsAmong(commits, of) {
      return ancestorsIn(cwd, commits, of);
    },
    async isShallow() {
      return (await git(cwd, ['rev-parse', '--is-shallow-repository'])).trim() === 'true';
    },
    async commitsAfter(of, since) {
      // The commits main gained after `since`, as a list of ids only. The commit-graph file is not
      // read, as in isAncestor, and the ids go after --end-of-options.
      const out = await git(cwd, ['-c', 'core.commitGraph=false', 'rev-list', '--end-of-options', of, `^${since}`]);
      return new Set(out.split('\n').filter((line) => line.length > 0));
    },
    async commitFile(parent, path, contents, message) {
      const blob = (await gitWithInput(cwd, ['hash-object', '-w', '--stdin'], contents)).trim();
      const dir = await mkdtemp(join(tmpdir(), 'usabl-history-'));
      const env = { GIT_INDEX_FILE: join(dir, 'index') };
      try {
        await git(cwd, parent === null ? ['read-tree', '--empty'] : ['read-tree', parent], env);
        await git(cwd, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], env);
        const tree = (await git(cwd, ['write-tree'], env)).trim();
        const args = ['commit-tree', tree, ...(parent === null ? [] : ['-p', parent]), '-m', message];
        return (await git(cwd, args, COMMIT_IDENTITY)).trim();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async setBranch(branch, commit) {
      await git(cwd, ['update-ref', `refs/heads/${branch}`, commit]);
    },
  };
}
