/**
 * The file reader lists a folder's names by their bytes. A path that holds a name that is not
 * valid UTF-8, keyed as the git reader keys it, is opened by those exact bytes, never by the
 * U+FFFD text a lossy decoding gives.
 */
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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

// Node's glob reads a folder name that is not valid UTF-8 as U+FFFD text, cannot open that folder,
// and lists nothing below it, with no error.
describe('filesGlobCannotList', () => {
  const rawPath = (root: string, path: string): Buffer => Buffer.concat([Buffer.from(`${root}/`), raw(path)]);

  linuxOnly('lists every file below a folder whose name is not valid UTF-8, by its bytes', async () => {
    const root = await folder();
    await mkdir(join(root, 'policy/sub'), { recursive: true });
    await writeFile(join(root, 'policy/p.json'), 'plain');
    await mkdir(rawPath(root, 'policy/\xff'));
    await mkdir(rawPath(root, 'policy/\xff/deeper'));
    await writeFile(rawPath(root, 'policy/\xff/q.json'), 'one');
    await writeFile(rawPath(root, 'policy/\xff/deeper/r.json'), 'two');
    await symlink('../p.json', rawPath(root, 'policy/\xff/to-p.json'));
    await mkdir(rawPath(root, 'policy/sub/\xfe'));
    await writeFile(rawPath(root, 'policy/sub/\xfe/s.json'), 'three');
    const fs = makeFsGlob({ cwd: root });
    // Node's glob lists none of them.
    expect(await fs.globUnder!('policy', ['**'])).toEqual(['policy/p.json']);
    const found = await fs.filesGlobCannotList!('policy');
    expect(found).toEqual(
      [
        nameFromBytes(raw('policy/\xff/deeper/r.json')),
        nameFromBytes(raw('policy/\xff/q.json')),
        nameFromBytes(raw('policy/\xff/to-p.json')),
        nameFromBytes(raw('policy/sub/\xfe/s.json')),
      ].sort(),
    );
    const read = await fs.readBytes!(nameFromBytes(raw('policy/\xff/q.json')));
    expect(read?.kind === 'file' ? Buffer.from(read.bytes).toString() : read).toBe('one');
  });

  linuxOnly('walks a folder named with a real U+FFFD, which Node can open', async () => {
    const root = await folder();
    await mkdir(join(root, `policy/a${REPLACEMENT_CHARACTER}`), { recursive: true });
    await mkdir(Buffer.concat([Buffer.from(`${root}/policy/a${REPLACEMENT_CHARACTER}/`), raw('\xff')]));
    await writeFile(Buffer.concat([Buffer.from(`${root}/policy/a${REPLACEMENT_CHARACTER}/`), raw('\xff/q.json')]), 'one');
    await writeFile(join(root, `policy/a${REPLACEMENT_CHARACTER}/plain.json`), 'two');
    const found = await makeFsGlob({ cwd: root }).filesGlobCannotList!('policy');
    expect(found).toEqual([`policy/a${REPLACEMENT_CHARACTER}/${nameFromBytes(raw('\xff/q.json'))}`]);
  });

  posixOnly('lists nothing where every name is valid UTF-8, and nothing for a path that is not a folder', async () => {
    const root = await folder();
    await mkdir(join(root, 'policy/sub'), { recursive: true });
    await writeFile(join(root, 'policy/sub/p.json'), 'x');
    const fs = makeFsGlob({ cwd: root });
    await expect(fs.filesGlobCannotList!('policy')).resolves.toEqual([]);
    await expect(fs.filesGlobCannotList!('policy/sub/p.json')).resolves.toEqual([]);
    await expect(fs.filesGlobCannotList!('missing')).resolves.toEqual([]);
  });

  posixOnly('throws for a folder it may not read, so the caller never reads it as empty', async () => {
    if (process.getuid?.() === 0) return;
    const root = await folder();
    await mkdir(join(root, 'policy/locked'), { recursive: true });
    await writeFile(join(root, 'policy/locked/p.json'), 'x');
    await chmod(join(root, 'policy/locked'), 0o000);
    try {
      await expect(makeFsGlob({ cwd: root }).filesGlobCannotList!('policy')).rejects.toThrow(/EACCES/u);
    } finally {
      await chmod(join(root, 'policy/locked'), 0o755);
    }
  });

  posixOnly('names the folder it may not read and says what to do', async () => {
    if (process.getuid?.() === 0) return;
    const root = await folder();
    await mkdir(join(root, 'policy/locked'), { recursive: true });
    await chmod(join(root, 'policy/locked'), 0o000);
    try {
      const walk = makeFsGlob({ cwd: root }).filesGlobCannotList!('policy');
      await expect(walk).rejects.toThrow(/usabl cannot read the folder policy\/locked \(EACCES\)/u);
      await expect(makeFsGlob({ cwd: root }).filesGlobCannotList!('policy')).rejects.toThrow(
        /so it checked nothing\. Make the folder readable, or add it to \.gitignore/u,
      );
    } finally {
      await chmod(join(root, 'policy/locked'), 0o755);
    }
  });

  posixOnly('passes over a folder it may not read when the caller says it may', async () => {
    if (process.getuid?.() === 0) return;
    const root = await folder();
    await mkdir(join(root, 'pgdata'), { recursive: true });
    await chmod(join(root, 'pgdata'), 0o000);
    const asked: string[] = [];
    try {
      const found = await makeFsGlob({ cwd: root }).filesGlobCannotList!('', {
        passUnreadable: async (path) => {
          asked.push(path);
          return path === 'pgdata';
        },
      });
      expect(found).toEqual([]);
      expect(asked).toEqual(['pgdata']);
    } finally {
      await chmod(join(root, 'pgdata'), 0o755);
    }
  });

  linuxOnly('walks only into the folders the caller lets it enter', async () => {
    const root = await folder();
    await mkdir(rawPath(root, 'skip/\xff'), { recursive: true });
    await writeFile(rawPath(root, 'skip/\xff/q.json'), 'one');
    await mkdir(rawPath(root, 'keep/\xff'), { recursive: true });
    await writeFile(rawPath(root, 'keep/\xff/r.json'), 'two');
    await mkdir(rawPath(root, '\xfe'), { recursive: true });
    await writeFile(rawPath(root, '\xfe/s.json'), 'three');
    const entered: string[] = [];
    const found = await makeFsGlob({ cwd: root }).filesGlobCannotList!('', {
      enter: (path) => {
        entered.push(path);
        return !path.startsWith('skip') && path !== nameFromBytes(raw('\xfe'));
      },
    });
    expect(found).toEqual([nameFromBytes(raw('keep/\xff/r.json'))]);
    expect(entered).toContain('skip');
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
