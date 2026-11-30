/**
 * The file reader lists a folder's names by their bytes, with what each one is, never following a
 * link. A path that holds a name that is not valid UTF-8, keyed as the git reader keys it, is
 * opened by those exact bytes, never by the U+FFFD text a lossy decoding gives.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeFsGlob } from '../../src/deps/fs.js';
import { nameFromBytes } from '../../src/primitives/tree-names.js';

const posixOnly = process.platform === 'win32' ? it.skip : it;
const linuxOnly = process.platform === 'linux' ? it : it.skip;
const roots: string[] = [];

async function folder(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'usabl-list-folder-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

describe('listFolder', () => {
  posixOnly('names each entry with its kind, and nothing for a path that is not a folder', async () => {
    const root = await folder();
    await mkdir(join(root, 'dir/sub'), { recursive: true });
    await writeFile(join(root, 'dir/file.txt'), 'x');
    await symlink('sub', join(root, 'dir/to-sub'));
    execFileSync('mkfifo', [join(root, 'dir/pipe')]);
    const fs = makeFsGlob({ cwd: root });
    const listed = await fs.listFolder!('dir');
    expect([...(listed ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1))).toEqual([
      { name: 'file.txt', kind: 'file' },
      { name: 'pipe', kind: 'other' },
      { name: 'sub', kind: 'folder' },
      { name: 'to-sub', kind: 'link' },
    ]);
    await expect(fs.listFolder!('')).resolves.toEqual([{ name: 'dir', kind: 'folder' }]);
    await expect(fs.listFolder!('missing')).resolves.toBeNull();
    await expect(fs.listFolder!('dir/file.txt')).resolves.toBeNull();
  });

  linuxOnly('keeps names that are not valid UTF-8 apart', async () => {
    const root = await folder();
    await writeFile(Buffer.from(`${root}/p\xff.json`, 'latin1'), 'one');
    await writeFile(Buffer.from(`${root}/p\xfe.json`, 'latin1'), 'two');
    const names = (await makeFsGlob({ cwd: root }).listFolder!(''))?.map((entry) => entry.name).sort();
    expect(names).toEqual(
      [nameFromBytes(Buffer.from('p\xfe.json', 'latin1')), nameFromBytes(Buffer.from('p\xff.json', 'latin1'))].sort(),
    );
  });
});

describe('a path that holds a name that is not valid UTF-8', () => {
  linuxOnly('is opened by its bytes, not by the U+FFFD text', async () => {
    const root = await folder();
    await mkdir(join(root, 'policy'));
    await writeFile(Buffer.from(`${root}/policy/p\xff.json`, 'latin1'), 'real');
    await writeFile(join(root, 'policy/p�.json'), 'decoy');
    const fs = makeFsGlob({ cwd: root });
    const key = nameFromBytes(Buffer.from('policy/p\xff.json', 'latin1'));
    const read = await fs.readBytes!(key);
    expect(read?.kind === 'file' ? Buffer.from(read.bytes).toString() : read).toBe('real');
    await expect(fs.pathKind!(key)).resolves.toBe('file');
    const missing = nameFromBytes(Buffer.from('policy/p\xfe.json', 'latin1'));
    await expect(fs.readBytes!(missing)).resolves.toBeNull();
    await expect(fs.pathKind!(missing)).resolves.toBeNull();
  });
});
