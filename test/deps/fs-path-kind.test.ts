/**
 * The file reader's pathKind says what is at a path without reading it and without following a
 * link at the last part. On a file system that ignores case, it finds a name written in another
 * case, as every other read there does. folderKinds gives the same answer for every name in a
 * folder from one read of the folder.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeFsGlob } from '../../src/deps/fs.js';
import { nameFromBytes } from '../../src/primitives/tree-names.js';
import { caseInsensitiveFolder } from '../support/case-insensitive-folder.js';

const posixOnly = process.platform === 'win32' ? it.skip : it;
// A name that is not valid UTF-8 can be made on Linux; macOS refuses it.
const linuxOnly = process.platform === 'linux' ? it : it.skip;
const folded = await caseInsensitiveFolder();
const onFoldedVolume = folded.base === null || process.platform === 'win32' ? it.skip : it;
const roots: string[] = [];

async function folder(base: string): Promise<string> {
  const root = await mkdtemp(join(base, 'usabl-path-kind-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

describe('pathKind', () => {
  posixOnly('names a file, a folder, a link, a pipe, and nothing', async () => {
    const root = await folder(tmpdir());
    await mkdir(join(root, 'dir'));
    await writeFile(join(root, 'dir/file.txt'), 'x');
    await symlink('dir', join(root, 'to-dir'));
    await symlink('missing', join(root, 'dangling'));
    execFileSync('mkfifo', [join(root, 'pipe')]);
    const fs = makeFsGlob({ cwd: root });
    await expect(fs.pathKind!('dir')).resolves.toBe('folder');
    await expect(fs.pathKind!('dir/file.txt')).resolves.toBe('file');
    await expect(fs.pathKind!('to-dir')).resolves.toBe('link');
    await expect(fs.pathKind!('dangling')).resolves.toBe('link');
    await expect(fs.pathKind!('pipe')).resolves.toBe('other');
    await expect(fs.pathKind!('missing')).resolves.toBeNull();
    await expect(fs.pathKind!('dir/file.txt/below')).resolves.toBeNull();
  });

  onFoldedVolume(`finds a name written in another case${folded.reason === null ? '' : ` (skipped: ${folded.reason})`}`, async () => {
    const root = await folder(folded.base ?? tmpdir());
    await mkdir(join(root, 'stuff'));
    await symlink('stuff', join(root, 'POLICY'));
    await expect(makeFsGlob({ cwd: root }).pathKind!('policy')).resolves.toBe('link');
  });
});

describe('folderKinds', () => {
  posixOnly('gives each name in a folder with the kind pathKind gives it', async () => {
    const root = await folder(tmpdir());
    await mkdir(join(root, 'dir/sub'), { recursive: true });
    await writeFile(join(root, 'dir/file.txt'), 'x');
    await symlink('sub', join(root, 'dir/to-sub'));
    await symlink('missing', join(root, 'dir/dangling'));
    execFileSync('mkfifo', [join(root, 'dir/pipe')]);
    const fs = makeFsGlob({ cwd: root });
    const kinds = [...((await fs.folderKinds!('dir')) ?? [])].sort(([a], [b]) => (a < b ? -1 : 1));
    expect(kinds).toEqual([
      ['dangling', 'link'],
      ['file.txt', 'file'],
      ['pipe', 'other'],
      ['sub', 'folder'],
      ['to-sub', 'link'],
    ]);
    for (const [name, kind] of kinds) {
      await expect(fs.pathKind!(`dir/${name}`)).resolves.toBe(kind);
    }
    expect((await fs.folderKinds!(''))?.map(([name]) => name)).toEqual(['dir']);
  });

  posixOnly('gives null for a path that is not there or is not a folder', async () => {
    const root = await folder(tmpdir());
    await writeFile(join(root, 'file.txt'), 'x');
    const fs = makeFsGlob({ cwd: root });
    await expect(fs.folderKinds!('missing')).resolves.toBeNull();
    await expect(fs.folderKinds!('file.txt')).resolves.toBeNull();
  });

  linuxOnly('keys a name that is not valid UTF-8 by its bytes, as folderNames does', async () => {
    const root = await folder(tmpdir());
    await mkdir(join(root, 'dir'));
    await writeFile(Buffer.concat([Buffer.from(join(root, 'dir') + '/'), Buffer.from('p\xff.json', 'latin1')]), 'x');
    const fs = makeFsGlob({ cwd: root });
    const name = nameFromBytes(Buffer.from('p\xff.json', 'latin1'));
    expect(await fs.folderKinds!('dir')).toEqual([[name, 'file']]);
    expect(await fs.folderNames!('dir')).toEqual([name]);
    await expect(fs.pathKind!(`dir/${name}`)).resolves.toBe('file');
  });
});
