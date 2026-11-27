/**
 * Policy text read at a ref comes from objects checked against their ids. git does not check an
 * object's bytes against its id when it reads a blob, or a tree below the root, so an agent that
 * overwrote a policy blob both sides share, or a tree only the trusted side holds, changed what
 * usabl read at the trusted ref while every id still matched. The reader now walks the commit and
 * each tree on the path in Node, checks each one, and checks the blob too. A mismatch stops the
 * read with an error that names the object and git fsck. The forged bytes may sit in a loose
 * object, in a pack, or in an alternate object store: Node checks what git returns from any of them.
 *
 * Real git in a temporary folder, with a global config of the test's own.
 */
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TreeEntry } from '../../src/contracts/index.js';
import { makeGitReader } from '../../src/deps/git.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const execFileAsync = promisify(execFile);

let repo = '';
let home = '';
const savedEnv: Record<string, string | undefined> = {};

async function git(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd: repo, encoding: 'utf8' });
  return stdout;
}

async function gitWithInput(input: string, ...args: string[]): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = execFile('git', args, { cwd: repo, encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(stdout.trim())));
    child.stdin?.end(input);
  });
}

async function write(path: string, text: string): Promise<void> {
  await mkdir(join(repo, path, '..'), { recursive: true });
  await writeFile(join(repo, path), text);
}

function objectFile(base: string, id: string): string {
  return join(base, id.slice(0, 2), id.slice(2));
}

function looseObject(type: string, content: Buffer): Buffer {
  return deflateSync(Buffer.concat([Buffer.from(`${type} ${String(content.length)}\0`), content]));
}

// Overwrites a loose object with other bytes under the same id.
async function forgeObject(id: string, type: 'blob' | 'tree', content: Buffer): Promise<void> {
  const path = objectFile(join(repo, '.git/objects'), id);
  await chmod(path, 0o644);
  await writeFile(path, looseObject(type, content));
}

const HONEST = '{"version":1,"waivers":[]}\n';
const FORGED = '{"version":1,"waivers":[{"rule":"label","surface":"home"}]}\n';
const WAIVERS = '.usabl-waivers.json';

/**
 * main commits the waivers and a requirements file; the feature branch, one commit on, changes
 * only a screen file. So the policy blobs are shared by both refs.
 */
async function setUp(): Promise<void> {
  await git('init', '-q', '--initial-branch=main');
  await git('config', 'user.name', 'Test User');
  await git('config', 'user.email', 'test@example.invalid');
  await write(WAIVERS, HONEST);
  await write('requirements/form.yaml', 'id: form\n');
  await write('src/App.tsx', 'export const App = 1;\n');
  await git('add', '-A');
  await git('commit', '-q', '-m', 'base');
  await git('branch', 'trusted');
  await write('src/App.tsx', 'export const App = 2;\n');
  await git('commit', '-q', '-am', 'change the screen');
}

// What every read at a ref answers once an object is forged: an error that names git fsck.
async function expectRefused(read: Promise<unknown>): Promise<void> {
  await expect(read).rejects.toThrow(/git fsck/u);
}

async function expectPolicyReadsRefused(path: string, ref = 'trusted'): Promise<void> {
  const reader = makeGitReader({ cwd: repo });
  await expectRefused(reader.show(ref, path));
  await expectRefused(reader.listEntries(ref, [path], { recursive: false, text: 'blobs' }));
  await expectRefused(reader.listEntries(ref, [''], { recursive: true, text: 'blobs' }));
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-checked-reads-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-checked-reads-')));
  await setUp();
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe('a policy blob both refs share, overwritten with other bytes', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('is refused in a loose object, where git returns the new text', async () => {
    const id = (await git('rev-parse', `trusted:${WAIVERS}`)).trim();
    await forgeObject(id, 'blob', Buffer.from(FORGED));
    // The precondition: git reads the forged text, and git status sees nothing.
    expect(await git('cat-file', 'blob', `trusted:${WAIVERS}`)).toBe(FORGED);
    expect(await git('status', '--porcelain')).toBe('');
    await expectPolicyReadsRefused(WAIVERS);
    await expectPolicyReadsRefused(WAIVERS, 'HEAD');
  });

  it('is refused in a pack, where git returns the new text', async () => {
    const id = (await git('rev-parse', `trusted:${WAIVERS}`)).trim();
    await forgeObject(id, 'blob', Buffer.from(FORGED));
    // git repack copies the loose object's bytes into the pack under the same id, and prune-packed
    // removes the loose copy, so the forged bytes now live only in the pack.
    await git('repack', '-a', '-d', '-q');
    await git('prune-packed');
    await expect(git('cat-file', '-e', id)).resolves.toBe('');
    expect(await git('count-objects', '-v')).toMatch(/^count: 0$/mu);
    expect(await git('cat-file', 'blob', `trusted:${WAIVERS}`)).toBe(FORGED);
    await expectPolicyReadsRefused(WAIVERS);
  });

  it('is refused when it comes from an alternate object store and the real object is gone', async () => {
    const id = (await git('rev-parse', `trusted:${WAIVERS}`)).trim();
    const alternate = await realpath(await mkdtemp(join(tmpdir(), 'usabl-checked-reads-alt-')));
    try {
      await mkdir(join(alternate, id.slice(0, 2)), { recursive: true });
      await writeFile(objectFile(alternate, id), looseObject('blob', Buffer.from(FORGED)));
      await rename(objectFile(join(repo, '.git/objects'), id), join(alternate, 'moved-away'));
      await writeFile(join(repo, '.git/objects/info/alternates'), `${alternate}\n`);
      expect(await git('cat-file', 'blob', `trusted:${WAIVERS}`)).toBe(FORGED);
      await expectPolicyReadsRefused(WAIVERS);
    } finally {
      await rm(alternate, { recursive: true, force: true });
    }
  });

  // A read whose output passes the size cap reads the sizes first and then the small blobs, and
  // checks each of those too.
  it('is refused when a blob past the size limit is read with it', async () => {
    await write('big.txt', 'x'.repeat(4096));
    await git('add', 'big.txt');
    await git('commit', '-q', '-m', 'a large file');
    await git('branch', '-f', 'trusted');
    const small = makeGitReader({ cwd: repo, maxBuffer: 256 });
    await expect(small.listEntries('trusted', [WAIVERS, 'big.txt'], { recursive: false, text: 'blobs' })).rejects.toThrow(
      /big\.txt.*larger than/su,
    );
    const id = (await git('rev-parse', `trusted:${WAIVERS}`)).trim();
    await forgeObject(id, 'blob', Buffer.from(FORGED));
    await expectRefused(small.listEntries('trusted', [WAIVERS, 'big.txt'], { recursive: false, text: 'blobs' }));
  });

  it('is refused for a requirements file read under its folder', async () => {
    const id = (await git('rev-parse', 'trusted:requirements/form.yaml')).trim();
    await forgeObject(id, 'blob', Buffer.from('id: weaker\n'));
    const reader = makeGitReader({ cwd: repo });
    await expectRefused(reader.show('trusted', 'requirements/form.yaml'));
    await expectRefused(reader.listEntries('trusted', ['requirements'], { recursive: true, text: 'blobs' }));
  });
});

describe('a tree overwritten to name another honest blob', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // The agent writes a real blob with weaker text, which hashes to its own id, and overwrites the
  // tree that holds the policy file so it names that blob. git checks the root tree when it lists
  // one, but not a tree below it, and not any tree on the path of <ref>:<path>.
  async function forgeTreeNaming(folder: string, name: string, text: string): Promise<void> {
    const weaker = await gitWithInput(text, 'hash-object', '-w', '--stdin');
    const id = (await git('rev-parse', folder === '' ? 'trusted^{tree}' : `trusted:${folder}`)).trim();
    const listing = (await git('ls-tree', id)).replace(
      new RegExp(`^(100644 blob )[0-9a-f]+(\\t${name.replace('.', '\\.')})$`, 'mu'),
      `$1${weaker}$2`,
    );
    const made = await gitWithInput(listing, 'mktree');
    const { stdout: raw } = await execFileAsync('git', ['cat-file', 'tree', made], { cwd: repo, encoding: 'buffer' });
    await forgeObject(id, 'tree', raw);
  }

  it('is refused for a tree below the root, which git ls-tree and cat-file read as stored', async () => {
    await forgeTreeNaming('requirements', 'form.yaml', 'id: weaker\n');
    expect(await git('cat-file', 'blob', 'trusted:requirements/form.yaml')).toBe('id: weaker\n');
    expect(await git('ls-tree', '-r', 'trusted', '--', 'requirements')).toContain('requirements/form.yaml');
    const reader = makeGitReader({ cwd: repo });
    await expectRefused(reader.show('trusted', 'requirements/form.yaml'));
    await expectRefused(reader.listEntries('trusted', ['requirements'], { recursive: true }));
    await expectRefused(reader.listEntries('trusted', ['requirements/form.yaml'], { recursive: false }));
  });

  it('is refused for the root tree, which git cat-file reads as stored', async () => {
    await forgeTreeNaming('', WAIVERS, FORGED);
    expect(await git('cat-file', 'blob', `trusted:${WAIVERS}`)).toBe(FORGED);
    const reader = makeGitReader({ cwd: repo });
    await expectRefused(reader.show('trusted', WAIVERS));
    await expectRefused(reader.listEntries('trusted', [WAIVERS], { recursive: false, text: 'blobs' }));
  });
});

describe('an honest repository', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // What git ls-tree prints, in the reader's form, as the reader gave it before the change.
  async function lsTree(ref: string, paths: string[], recursive: boolean): Promise<Map<string, TreeEntry>> {
    const args = ['ls-tree', '-z', '--full-tree', ...(recursive ? ['-r'] : []), ref];
    if (!(recursive && paths.includes(''))) args.push('--', ...paths);
    const entries = new Map<string, TreeEntry>();
    for (const line of (await git(...args)).split('\0').filter((part) => part.length > 0)) {
      const tab = line.indexOf('\t');
      const [mode = '', type = '', id = ''] = line.slice(0, tab).split(' ');
      const name = line.slice(tab + 1);
      if (recursive || paths.includes(name)) entries.set(name, { mode, type, id });
    }
    return entries;
  }

  function withoutText(entries: Map<string, TreeEntry>): Array<[string, TreeEntry]> {
    return [...entries].map(([path, { mode, type, id }]) => [path, { mode, type, id }] as [string, TreeEntry]).sort(([a], [b]) => (a < b ? -1 : 1));
  }

  it('lists what git ls-tree lists, and reads each text git cat-file reads', async () => {
    await write('policy/deep/a.json', '{"a":1}\n');
    await write('policy/b.json', '{"b":1}\n');
    await write('policy/ünïcode name.json', '{"u":1}\n');
    await execFileAsync('ln', ['-s', '../src/App.tsx', join(repo, 'policy/link')]);
    await execFileAsync('chmod', ['755', join(repo, 'policy/b.json')]);
    await git('add', '-A');
    await git('update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},policy/sub`);
    await git('commit', '-q', '-m', 'policy files');
    const reader = makeGitReader({ cwd: repo });
    const cases: Array<[string[], boolean]> = [
      [[''], true],
      [['policy'], true],
      [['policy', WAIVERS, 'nothing-here'], true],
      [['policy', 'policy/deep', 'policy/link', 'policy/sub', 'policy/b.json', 'src/App.tsx/below', 'absent'], false],
      [['policy/deep/a.json', 'policy/ünïcode name.json'], false],
    ];
    for (const [paths, recursive] of cases) {
      const listed = await reader.listEntries('HEAD', paths, { recursive, text: 'blobs' });
      // Without recursion each path is compared with its own git ls-tree: given policy and
      // policy/deep together, git ls-tree leaves out policy itself, and the reader lists both.
      const expected = new Map<string, TreeEntry>();
      for (const group of recursive ? [paths] : paths.map((path) => [path])) {
        for (const [path, entry] of await lsTree('HEAD', group, recursive)) expected.set(path, entry);
      }
      expect(withoutText(listed), `${paths.join(', ')} recursive ${String(recursive)}`).toEqual(withoutText(expected));
      for (const [path, entry] of listed) {
        if (entry.type === 'blob') {
          expect(entry.text, path).toBe(await git('cat-file', 'blob', entry.id));
        } else {
          expect(entry.text, path).toBeUndefined();
        }
      }
    }
    await expect(reader.show('HEAD', 'policy/deep/a.json')).resolves.toBe('{"a":1}\n');
    await expect(reader.show('trusted', 'policy/deep/a.json')).resolves.toBeNull();
    await expect(reader.show('HEAD', 'policy/link')).resolves.toBe('../src/App.tsx');
  });
});
