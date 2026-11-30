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
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TreeEntry } from '../../src/contracts/index.js';
import { makeGitReader } from '../../src/deps/git.js';
import { MissingObjectError, ObjectMismatchError } from '../../src/deps/worktree.js';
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
async function forgeObject(id: string, type: 'blob' | 'tree' | 'commit', content: Buffer): Promise<void> {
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

// The size read is optional on the reader type. The real reader has it.
function sizeOf(reader: ReturnType<typeof makeGitReader>, ref: string, path: string): Promise<number | null> {
  if (reader.blobSize === undefined) throw new Error('the real git reader has no size read');
  return reader.blobSize(ref, path);
}

// The listing of a tree, as git ls-tree prints it, with one entry left out.
async function treeWithout(treeId: string, name: string): Promise<Buffer> {
  const listing = (await git('ls-tree', treeId))
    .split('\n')
    .filter((line) => line.length > 0 && !line.endsWith(`\t${name}`))
    .join('\n');
  const made = await gitWithInput(`${listing}\n`, 'mktree');
  const { stdout } = await execFileAsync('git', ['cat-file', 'tree', made], { cwd: repo, encoding: 'buffer' });
  return stdout;
}

describe('the name listings and the size read at a ref', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // main and the feature branch share the requirements tree. It is overwritten to drop a file, so
  // git ls-tree lists one file fewer while every id still matches. The run lists the requirement
  // files with lsFiles, so a file dropped there was never read.
  async function dropExtraRequirement(): Promise<void> {
    await write('requirements/extra.yaml', 'id: extra\n');
    await git('add', '-A');
    await git('commit', '-q', '-m', 'another requirement');
    await git('branch', '-f', 'trusted');
    await write('src/App.tsx', 'export const App = 3;\n');
    await git('commit', '-q', '-am', 'change the screen again');
  }

  async function forgeRequirementsTree(): Promise<void> {
    const id = (await git('rev-parse', 'trusted:requirements')).trim();
    await forgeObject(id, 'tree', await treeWithout(id, 'extra.yaml'));
    // The precondition: git lists the forged tree as stored.
    expect(await git('ls-tree', '-r', '--name-only', 'trusted', '--', 'requirements')).toBe('requirements/form.yaml\n');
  }

  it('refuses a tree below the root that git ls-tree lists as stored', async () => {
    await dropExtraRequirement();
    await forgeRequirementsTree();
    const reader = makeGitReader({ cwd: repo });
    for (const read of [
      () => reader.lsFiles('trusted', 'requirements'),
      () => reader.lsFilesUnder('trusted', ['requirements']),
      () => reader.lsFilesUnder('trusted', ['']),
      () => reader.lsTree('trusted', ['requirements/form.yaml', 'requirements/extra.yaml']),
      () => sizeOf(reader, 'trusted', 'requirements/form.yaml'),
    ]) {
      await expect(read()).rejects.toBeInstanceOf(ObjectMismatchError);
    }
    await expectRefused(reader.lsFiles('HEAD', 'requirements'));
  });

  // The guard reads the requirements tree first. A tree checked once is kept for the life of the
  // reader, so a swap after that read never reaches a later listing, whenever it lands.
  it('lists a tree read before from that read, when its stored object changes after it', async () => {
    await dropExtraRequirement();
    const reader = makeGitReader({ cwd: repo });
    await reader.listEntries('trusted', ['requirements'], { recursive: true, text: 'blobs' });
    await forgeRequirementsTree();
    const both = ['requirements/extra.yaml', 'requirements/form.yaml'];
    await expect(reader.lsFiles('trusted', 'requirements')).resolves.toEqual(both);
    await expect(reader.lsFilesUnder('trusted', ['requirements'])).resolves.toEqual(both);
    expect(Object.keys(await reader.lsTree('trusted', both)).sort()).toEqual(both);
  });

  // A full commit id names one object, so the reader reads its commit once. A name such as a branch
  // can move, so it is read each time, and the forged commit stops that read.
  it('keeps the commit a full id names, and reads a name again each time', async () => {
    const id = (await git('rev-parse', 'trusted')).trim();
    const reader = makeGitReader({ cwd: repo });
    await expect(reader.show(id, WAIVERS)).resolves.toBe(HONEST);
    await expect(reader.show('trusted', WAIVERS)).resolves.toBe(HONEST);
    const body = (await git('cat-file', 'commit', id)).replace(/^tree [0-9a-f]+/u, `tree ${(await git('rev-parse', 'HEAD^{tree}')).trim()}`);
    await forgeObject(id, 'commit', Buffer.from(body));
    await expect(reader.show(id, WAIVERS)).resolves.toBe(HONEST);
    await expect(reader.lsFiles(id, 'requirements')).resolves.toEqual(['requirements/form.yaml']);
    await expectRefused(reader.show('trusted', WAIVERS));
    await expectRefused(makeGitReader({ cwd: repo }).show(id, WAIVERS));
  });

  it('refuses a forged tree in a sha256 repository', async () => {
    const other = await realpath(await mkdtemp(join(tmpdir(), 'usabl-checked-reads-sha256-')));
    try {
      const run = (...args: string[]): string =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: other, encoding: 'utf8' });
      run('init', '-q', '--object-format=sha256', '--initial-branch=main');
      await mkdir(join(other, 'reqs'), { recursive: true });
      await writeFile(join(other, 'reqs/a.yaml'), 'a: 1\n');
      await writeFile(join(other, 'reqs/b.yaml'), 'b: 2\n');
      run('add', '-A');
      run('commit', '-q', '-m', 'init');
      const id = run('rev-parse', 'main:reqs').trim();
      const listing = run('ls-tree', id).split('\n').filter((line) => line.length > 0 && !line.endsWith('\tb.yaml')).join('\n');
      const made = execFileSync('git', ['mktree'], { cwd: other, input: `${listing}\n`, encoding: 'utf8' }).trim();
      const raw = execFileSync('git', ['cat-file', 'tree', made], { cwd: other });
      const path = objectFile(join(other, '.git/objects'), id);
      await chmod(path, 0o644);
      await writeFile(path, looseObject('tree', raw));
      expect(run('ls-tree', '-r', '--name-only', 'main', '--', 'reqs')).toBe('reqs/a.yaml\n');
      const reader = makeGitReader({ cwd: other });
      await expect(reader.lsFiles('main', 'reqs')).rejects.toBeInstanceOf(ObjectMismatchError);
      await expect(reader.lsFilesUnder('main', ['reqs'])).rejects.toBeInstanceOf(ObjectMismatchError);
      await expect(reader.lsTree('main', ['reqs/a.yaml'])).rejects.toBeInstanceOf(ObjectMismatchError);
      await expect(sizeOf(reader, 'main', 'reqs/a.yaml')).rejects.toBeInstanceOf(ObjectMismatchError);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

describe('the name listings, the size read and a folder read in an honest repository', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  const NAMES = [
    'plain.json',
    'sp ace.json',
    'tab\there.json',
    'new\nline.json',
    '-dash.json',
    'quote".json',
    'back\\slash.json',
    'café.json',
    'café.json',
    'deep/a/b/c/d.yaml',
    'reqs/x.yaml',
    'reqs/.dot.yaml',
    'reqs/sub/y.yml',
    '__proto__',
    'constructor/x',
    'a-b/x',
    'a/x',
    'a.b',
  ];

  for (const format of ['sha1', 'sha256'] as const) {
    it(`gives what git ls-tree, git cat-file -s and git show give, in ${format}`, async () => {
      const other = await realpath(await mkdtemp(join(tmpdir(), `usabl-checked-reads-${format}-`)));
      const raw = (args: string[]): Buffer =>
        execFileSync('git', ['--literal-pathspecs', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
          cwd: other,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      const text = (args: string[]): string => raw(args).toString('utf8');
      try {
        text(['init', '-q', `--object-format=${format}`, '--initial-branch=main']);
        for (const name of NAMES) {
          await mkdir(join(other, name, '..'), { recursive: true });
          await writeFile(join(other, name), `content of ${name}\n`);
        }
        await mkdir(join(other, 'folder'), { recursive: true });
        await writeFile(join(other, 'folder/z.json'), '{}\n');
        await writeFile(join(other, 'exec.sh'), '#!/bin/sh\n', { mode: 0o755 });
        await writeFile(join(other, 'empty.txt'), '');
        await symlink('reqs', join(other, 'linkdir'));
        await symlink('plain.json', join(other, 'linkfile'));
        text(['add', '-A']);
        text(['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(format === 'sha1' ? 40 : 64)},vendor/sub`]);
        text(['commit', '-q', '-m', 'init']);
        const reader = makeGitReader({ cwd: other });
        const names = (args: string[]): string[] => [...new Set(text(['ls-tree', '-z', ...args]).split('\0').filter((name) => name.length > 0))].sort();
        const prefixes = ['reqs', 'deep', 'deep/a', 'linkdir', 'linkfile', 'vendor', 'vendor/sub', 'plain.json', 'nothing', 'plain.json/x', 'linkdir/x.yaml', 'a', 'a-b', '__proto__', 'café.json'];
        for (const prefix of prefixes) {
          await expect(reader.lsFiles('main', prefix), `lsFiles ${JSON.stringify(prefix)}`).resolves.toEqual(
            names(['-r', '--name-only', 'main', '--', prefix]),
          );
        }
        await expect(reader.lsFilesUnder('main', [''])).resolves.toEqual(names(['-r', '--name-only', 'main']));
        const several = ['reqs', 'deep', 'vendor', 'a', 'linkdir', 'nothing', 'tab\there.json'];
        await expect(reader.lsFilesUnder('main', several)).resolves.toEqual(names(['-r', '--name-only', 'main', '--', ...several]));
        await expect(reader.lsFilesUnder('main', [])).resolves.toEqual([]);
        // lsTree: each path's mode and id, keyed and ordered as git ls-tree prints them. No path
        // asked is below another one, where git ls-tree leaves out the upper path.
        const asked = [...NAMES, 'exec.sh', 'empty.txt', 'linkdir', 'linkfile', 'vendor/sub', 'folder', 'nothing', 'plain.json/x'];
        const expected: Array<[string, string]> = [];
        for (const line of text(['ls-tree', '-z', 'main', '--', ...asked]).split('\0')) {
          if (line.length === 0) continue;
          const tab = line.indexOf('\t');
          const [mode, , id] = line.slice(0, tab).split(' ');
          expected.push([line.slice(tab + 1), `${mode ?? ''} ${id ?? ''}`]);
        }
        expect(Object.entries(await reader.lsTree('main', asked))).toEqual(expected);
        await expect(reader.lsTree('main', [])).resolves.toEqual({});
        // The size read: what git cat-file -s prints at <ref>:<path>, or null when git names nothing.
        for (const path of [...asked, '', 'reqs', 'deep/a', 'linkdir/x.yaml']) {
          let size: number | null;
          try {
            size = Number(text(['cat-file', '-s', `main:${path}`]).trim());
          } catch {
            size = null;
          }
          await expect(sizeOf(reader, 'main', path), `blobSize ${JSON.stringify(path)}`).resolves.toBe(size);
        }
        // A folder reads as git show prints it, the root included.
        for (const folder of ['', 'reqs', 'deep/a', 'constructor', 'a', 'folder']) {
          await expect(reader.show('main', folder), `show ${JSON.stringify(folder)}`).resolves.toBe(text(['show', `main:${folder}`, '--']));
        }
        // git refuses an empty path, so lsFiles threw for it before. It now lists the whole tree,
        // as lsFilesUnder does. The requirements loader refuses an empty folder name first.
        await expect(reader.lsFiles('main', '')).resolves.toEqual(names(['-r', '--name-only', 'main']));
      } finally {
        await rm(other, { recursive: true, force: true });
      }
    });
  }
});

describe('an object of another type than its tree names, or a missing one', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // An id names one object, its type included, so a tree object at a blob id is damaged as surely
  // as other bytes there.
  it('refuses a tree object at a blob id, and a blob object at a tree id, as damaged', async () => {
    const blob = (await git('rev-parse', `trusted:${WAIVERS}`)).trim();
    await forgeObject(blob, 'tree', Buffer.alloc(0));
    const reader = makeGitReader({ cwd: repo });
    await expect(reader.show('trusted', WAIVERS)).rejects.toBeInstanceOf(ObjectMismatchError);
    await expect(reader.listEntries('trusted', [WAIVERS], { recursive: false, text: 'blobs' })).rejects.toBeInstanceOf(ObjectMismatchError);
    await expectRefused(reader.show('HEAD', WAIVERS));
    const tree = (await git('rev-parse', 'trusted:requirements')).trim();
    await forgeObject(tree, 'blob', Buffer.from('not a tree\n'));
    await expect(reader.listEntries('trusted', ['requirements'], { recursive: true })).rejects.toBeInstanceOf(ObjectMismatchError);
    await expect(reader.lsFiles('trusted', 'requirements')).rejects.toBeInstanceOf(ObjectMismatchError);
    await expect(reader.show('trusted', 'requirements/form.yaml')).rejects.toBeInstanceOf(ObjectMismatchError);
  });

  it('refuses a commit object at a blob id as damaged', async () => {
    const blob = (await git('rev-parse', `trusted:${WAIVERS}`)).trim();
    await forgeObject(blob, 'commit', Buffer.from('x'));
    await expect(makeGitReader({ cwd: repo }).show('trusted', WAIVERS)).rejects.toBeInstanceOf(ObjectMismatchError);
  });

  // A read whose output passes the size cap reads the types and sizes first.
  it('refuses a tree object at a blob id read with a blob past the size limit', async () => {
    await write('big.txt', 'x'.repeat(4096));
    await git('add', 'big.txt');
    await git('commit', '-q', '-m', 'a large file');
    await git('branch', '-f', 'trusted');
    await forgeObject((await git('rev-parse', `trusted:${WAIVERS}`)).trim(), 'tree', Buffer.alloc(0));
    const small = makeGitReader({ cwd: repo, maxBuffer: 256 });
    await expect(small.listEntries('trusted', [WAIVERS, 'big.txt'], { recursive: false, text: 'blobs' })).rejects.toBeInstanceOf(
      ObjectMismatchError,
    );
  });

  it('names git fsck for a blob or a tree that is missing', async () => {
    const blob = (await git('rev-parse', `trusted:${WAIVERS}`)).trim();
    await unlink(objectFile(join(repo, '.git/objects'), blob));
    const reader = makeGitReader({ cwd: repo });
    await expect(reader.show('trusted', WAIVERS)).rejects.toBeInstanceOf(MissingObjectError);
    await expectRefused(reader.show('trusted', WAIVERS));
    await expectRefused(reader.listEntries('trusted', [WAIVERS], { recursive: false, text: 'blobs' }));
    const tree = (await git('rev-parse', 'trusted:requirements')).trim();
    await unlink(objectFile(join(repo, '.git/objects'), tree));
    await expect(reader.lsFiles('trusted', 'requirements')).rejects.toBeInstanceOf(MissingObjectError);
    await expectRefused(reader.listEntries('trusted', ['requirements'], { recursive: true }));
  });

  it('reads a missing HEAD commit as a missing object, since HEAD names its id', async () => {
    const head = (await git('rev-parse', 'HEAD')).trim();
    await unlink(objectFile(join(repo, '.git/objects'), head));
    const read = makeGitReader({ cwd: repo }).show('HEAD', WAIVERS);
    await expect(read).rejects.toBeInstanceOf(MissingObjectError);
    await expect(makeGitReader({ cwd: repo }).show('HEAD', WAIVERS)).rejects.toThrow(/git fsck/u);
  });

  it('names git fsck for a missing blob read with a blob past the size limit', async () => {
    await write('big.txt', 'x'.repeat(4096));
    await git('add', 'big.txt');
    await git('commit', '-q', '-m', 'a large file');
    await git('branch', '-f', 'trusted');
    await unlink(objectFile(join(repo, '.git/objects'), (await git('rev-parse', `trusted:${WAIVERS}`)).trim()));
    const small = makeGitReader({ cwd: repo, maxBuffer: 256 });
    const read = small.listEntries('trusted', [WAIVERS, 'big.txt'], { recursive: false, text: 'blobs' });
    await expect(read).rejects.toBeInstanceOf(MissingObjectError);
  });
});
