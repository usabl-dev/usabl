/**
 * The file reader lists a folder's names by their bytes. A path that holds a name that is not
 * valid UTF-8, keyed as the git reader keys it, is opened by those exact bytes, never by the
 * U+FFFD text a lossy decoding gives.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeFsGlob } from '../../src/deps/fs.js';
import { nameFromBytes, REPLACEMENT_CHARACTER } from '../../src/primitives/tree-names.js';

const posixOnly = process.platform === 'win32' ? it.skip : it;
const linuxOnly = process.platform === 'linux' ? it : it.skip;
const roots: string[] = [];

async function folder(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'usabl-folder-names-'));
  roots.push(root);
  return root;
}

const raw = (text: string): Buffer => Buffer.from(text, 'latin1');

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

describe('folderNames', () => {
  posixOnly('lists each name once, and nothing for a path that is not a folder', async () => {
    const root = await folder();
    await mkdir(join(root, 'dir/sub'), { recursive: true });
    await writeFile(join(root, 'dir/file.txt'), 'x');
    await symlink('sub', join(root, 'dir/to-sub'));
    const fs = makeFsGlob({ cwd: root });
    await expect(fs.folderNames!('dir').then((names) => [...(names ?? [])].sort())).resolves.toEqual(['file.txt', 'sub', 'to-sub']);
    await expect(fs.folderNames!('')).resolves.toEqual(['dir']);
    await expect(fs.folderNames!('missing')).resolves.toBeNull();
    await expect(fs.folderNames!('dir/file.txt')).resolves.toBeNull();
  });

  posixOnly('shares one read among calls at once, and reads again after it ends', async () => {
    const root = await folder();
    await writeFile(join(root, 'a.txt'), 'x');
    const fs = makeFsGlob({ cwd: root });
    const [first, second] = await Promise.all([fs.folderNames!(''), fs.folderNames!('')]);
    expect(first).toEqual(['a.txt']);
    expect(second).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    await writeFile(join(root, 'b.txt'), 'x');
    await expect(fs.folderNames!('').then((names) => [...(names ?? [])].sort())).resolves.toEqual(['a.txt', 'b.txt']);
  });

  linuxOnly('keeps names that are not valid UTF-8 apart', async () => {
    const root = await folder();
    await writeFile(Buffer.concat([Buffer.from(`${root}/`), raw('p\xff.json')]), 'one');
    await writeFile(Buffer.concat([Buffer.from(`${root}/`), raw('p\xfe.json')]), 'two');
    await writeFile(join(root, `q${REPLACEMENT_CHARACTER}.json`), 'three');
    const names = [...((await makeFsGlob({ cwd: root }).folderNames!('')) ?? [])].sort();
    expect(names).toEqual([nameFromBytes(raw('p\xfe.json')), nameFromBytes(raw('p\xff.json')), `q${REPLACEMENT_CHARACTER}.json`].sort());
  });
});

describe('a path that holds a name that is not valid UTF-8', () => {
  linuxOnly('is opened by its bytes, not by the U+FFFD text', async () => {
    const root = await folder();
    await mkdir(join(root, 'policy'));
    await writeFile(Buffer.concat([Buffer.from(`${root}/policy/`), raw('p\xff.json')]), 'real');
    await writeFile(join(root, `policy/p${REPLACEMENT_CHARACTER}.json`), 'decoy');
    const fs = makeFsGlob({ cwd: root });
    const key = nameFromBytes(raw('policy/p\xff.json'));
    const read = await fs.readBytes!(key);
    expect(read?.kind === 'file' ? Buffer.from(read.bytes).toString() : read).toBe('real');
    await expect(fs.pathKind!(key)).resolves.toBe('file');
    const missing = nameFromBytes(raw('policy/p\xfe.json'));
    await expect(fs.readBytes!(missing)).resolves.toBeNull();
    await expect(fs.pathKind!(missing)).resolves.toBeNull();
  });
});
