/**
 * The file port usabl install writes through and usabl doctor reads install surfaces through. It
 * follows a symbolic link only while the link's real location stays inside the project folder,
 * the real path of the folder the command runs in. These tests use real links in a temporary
 * folder.
 */
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isOutsideProject,
  makeProjectFiles,
  outsideProjectRefusal,
  outsideProjectStep,
  OutsideProjectError,
  resolveInsideProject,
  resolveRealFileInsideProject,
} from '../../src/install/project-files.js';

describe('resolveInsideProject', () => {
  let base: string;
  let project: string;
  let outside: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'usabl-project-files-')));
    project = join(base, 'project');
    outside = join(base, 'outside');
    await mkdir(project);
    await mkdir(outside);
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  async function refusal(path: string, root = project): Promise<OutsideProjectError> {
    const error: unknown = await resolveInsideProject(root, path).then(
      () => null,
      (err: unknown) => err,
    );
    expect(isOutsideProject(error)).toBe(true);
    return error as OutsideProjectError;
  }

  it('returns the path below the project unchanged when no part is a link', async () => {
    await mkdir(join(project, 'a'));
    await writeFile(join(project, 'a/b.json'), '{}');
    expect(await resolveInsideProject(project, 'a/b.json')).toBe(join(project, 'a/b.json'));
    expect(await resolveInsideProject(project, 'a/missing/c.json')).toBe(join(project, 'a/missing/c.json'));
    expect(await resolveInsideProject(project, 'new/c.json')).toBe(join(project, 'new/c.json'));
  });

  it('follows a link to a link while both stay inside', async () => {
    await mkdir(join(project, 'real'));
    await symlink('second', join(project, 'first'));
    await symlink('real', join(project, 'second'));
    expect(await resolveInsideProject(project, 'first/x.json')).toBe(join(project, 'real/x.json'));
  });

  it('follows link text with .. that stays inside', async () => {
    await mkdir(join(project, 'a'));
    await mkdir(join(project, 'c'));
    await symlink('../c', join(project, 'a/link'));
    expect(await resolveInsideProject(project, 'a/link/f.json')).toBe(join(project, 'c/f.json'));
  });

  it('refuses link text with .. that leaves', async () => {
    await mkdir(join(project, 'a'));
    await symlink('../../outside', join(project, 'a/link'));
    const error = await refusal('a/link/f.json');
    expect(error).toMatchObject({ path: 'a/link/f.json', link: 'a/link', reason: 'leaves' });
  });

  it('follows an absolute link target inside and refuses one outside', async () => {
    await mkdir(join(project, 'real'));
    await symlink(join(project, 'real'), join(project, 'in'));
    await symlink(outside, join(project, 'out'));
    expect(await resolveInsideProject(project, 'in/f.json')).toBe(join(project, 'real/f.json'));
    expect(await refusal('out/f.json')).toMatchObject({ link: 'out', reason: 'leaves' });
  });

  it('follows a link to the project folder itself', async () => {
    await symlink('.', join(project, 'self'));
    await symlink(project, join(project, 'self-absolute'));
    expect(await resolveInsideProject(project, 'self/f.json')).toBe(join(project, 'f.json'));
    expect(await resolveInsideProject(project, 'self-absolute/self/f.json')).toBe(join(project, 'f.json'));
  });

  it('refuses a link to the folder above the project', async () => {
    await symlink('..', join(project, 'up'));
    expect(await refusal('up/f.json')).toMatchObject({ link: 'up', reason: 'leaves' });
  });

  it('refuses a link loop as a link it cannot follow', async () => {
    await symlink('loop', join(project, 'loop'));
    await symlink('b', join(project, 'a'));
    await symlink('a', join(project, 'b'));
    expect(await refusal('loop')).toMatchObject({ path: 'loop', link: 'loop', reason: 'loop' });
    expect(await refusal('a/f.json')).toMatchObject({ link: 'a', reason: 'loop' });
  });

  it('refuses a dangling link, even one whose text points inside', async () => {
    await symlink('nowhere.json', join(project, 'inside-dangling.json'));
    await symlink(join(outside, 'nowhere.json'), join(project, 'outside-dangling.json'));
    expect(await refusal('inside-dangling.json')).toMatchObject({ reason: 'dangling' });
    expect(await refusal('outside-dangling.json')).toMatchObject({ reason: 'dangling' });
  });

  it('leaves a path below a regular file as it is, so reading it finds no file', async () => {
    await writeFile(join(project, 'file.txt'), 'text');
    expect(await resolveInsideProject(project, 'file.txt/x.json')).toBe(join(project, 'file.txt/x.json'));
    expect(await makeProjectFiles(project).readFile('file.txt/x.json')).toBeNull();
  });

  it('takes the real path of a project folder reached through a link as the boundary', async () => {
    const alias = join(base, 'alias');
    await symlink(project, alias);
    await mkdir(join(project, 'inner'));
    await symlink(join(alias, 'inner'), join(project, 'through-alias'));
    await symlink(outside, join(project, 'out'));
    expect(await resolveInsideProject(alias, 'through-alias/f.json')).toBe(join(project, 'inner/f.json'));
    expect(await refusal('out/f.json', alias)).toMatchObject({ link: 'out', reason: 'leaves' });
  });

  it('refuses every .. part in the path text, wherever it is', async () => {
    await mkdir(join(project, 'a'));
    await mkdir(join(project, 'b'));
    expect(await refusal('../outside/f.json')).toMatchObject({ link: null, reason: 'parent' });
    expect(await refusal('a/../b/f.json')).toMatchObject({ path: 'a/../b/f.json', link: null, reason: 'parent' });
    expect(await refusal('a/..')).toMatchObject({ reason: 'parent' });
  });

  it('refuses .. after a missing folder, where the walk would otherwise fold it over a link', async () => {
    await symlink(join(outside, 'other.js'), join(project, 'other.js'));
    await writeFile(join(outside, 'other.js'), 'outside');
    await symlink(outside, join(project, 'out'));
    expect(await refusal('missing/../other.js')).toMatchObject({ reason: 'parent' });
    const files = makeProjectFiles(project);
    await expect(files.readFile('missing/../other.js')).rejects.toSatisfy(isOutsideProject);
    await expect(files.writeFile('missing/../out/x.json', '{}')).rejects.toSatisfy(isOutsideProject);
    expect(await readdir(outside)).toEqual(['other.js']);
    expect(files.written).toEqual([]);
  });

  it('refuses an absolute path outside the project as one that leads out', async () => {
    expect(await refusal(join(outside, 'f.json'))).toMatchObject({ link: null, reason: 'leaves' });
    expect(await resolveInsideProject(project, join(project, 'f.json'))).toBe(join(project, 'f.json'));
  });

  it.skipIf(sep !== '/')('reads a name with a backslash as one part', async () => {
    await writeFile(join(project, 'webpack.a\\b.js'), 'one file');
    expect(await resolveInsideProject(project, 'webpack.a\\b.js')).toBe(join(project, 'webpack.a\\b.js'));
    expect(await makeProjectFiles(project).readFile('webpack.a\\b.js')).toBe('one file');
    expect(await resolveInsideProject(project, 'webpack.x\\..\\..\\y.js')).toBe(join(project, 'webpack.x\\..\\..\\y.js'));
  });

  it('reads a path below a link to a regular file inside as no file', async () => {
    await writeFile(join(project, 'afile'), 'text');
    await symlink('afile', join(project, '.codex'));
    expect(await resolveInsideProject(project, '.codex/hooks.json')).toBe(join(project, 'afile', 'hooks.json'));
    expect(await makeProjectFiles(project).readFile('.codex/hooks.json')).toBeNull();
  });
});

describe('resolveRealFileInsideProject', () => {
  let base: string;
  let project: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'usabl-real-file-')));
    project = join(base, 'project');
    await mkdir(join(project, 'store'), { recursive: true });
    await writeFile(join(project, 'store/f.json'), '{}');
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('returns the path when no part of it is a link, also below a project folder reached through one', async () => {
    await symlink(project, join(base, 'alias'));
    for (const root of [project, join(base, 'alias')]) {
      expect(await resolveRealFileInsideProject(root, 'store/f.json')).toBe(join(project, 'store/f.json'));
      expect(await resolveRealFileInsideProject(root, 'new/f.json')).toBe(join(project, 'new/f.json'));
    }
  });

  it('names the first part that is a link when the link stays inside', async () => {
    await symlink('store/f.json', join(project, 'usabl.config.json'));
    await symlink('store', join(project, '.usabl'));
    await symlink('.', join(project, 'self'));
    for (const [path, link] of [
      ['usabl.config.json', 'usabl.config.json'],
      ['.usabl/f.json', '.usabl'],
      ['.usabl/new.json', '.usabl'],
      ['self/store/f.json', 'self'],
    ] as const) {
      await expect(resolveRealFileInsideProject(project, path)).rejects.toMatchObject({ path, link, reason: 'stays-inside' });
    }
  });

  it('gives the same answer as resolveInsideProject for every path that one refuses', async () => {
    await mkdir(join(project, '.git'));
    await symlink('..', join(project, 'out'));
    await symlink('nowhere', join(project, 'dangling'));
    await symlink('loop', join(project, 'loop'));
    await symlink('.git/config', join(project, 'git-file'));
    await writeFile(join(project, '.git/config'), '');
    for (const [path, reason] of [
      ['out/f.json', 'leaves'],
      ['dangling', 'dangling'],
      ['loop', 'loop'],
      ['git-file', 'git-folder'],
      ['store/../f.json', 'parent'],
    ] as const) {
      await expect(resolveInsideProject(project, path)).rejects.toMatchObject({ path, reason });
      await expect(resolveRealFileInsideProject(project, path)).rejects.toMatchObject({ path, reason });
    }
  });
});

describe('makeProjectFiles', () => {
  let base: string;
  let project: string;
  let outside: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'usabl-project-port-')));
    project = join(base, 'project');
    outside = join(base, 'outside');
    await mkdir(project);
    await mkdir(outside);
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('writes below a link that stays inside, creates missing folders, and lists what it wrote', async () => {
    await mkdir(join(project, 'store'));
    await symlink('store', join(project, '.codex'));
    const files = makeProjectFiles(project);
    await files.writeFile('.codex/deep/hooks.json', '{}\n');
    expect(await readFile(join(project, 'store/deep/hooks.json'), 'utf8')).toBe('{}\n');
    expect(await files.readFile('.codex/deep/hooks.json')).toBe('{}\n');
    expect(files.written).toEqual(['.codex/deep/hooks.json']);
  });

  it('writes nothing through a link that leaves and lists nothing', async () => {
    await symlink(outside, join(project, '.codex'));
    const files = makeProjectFiles(project);
    await expect(files.writeFile('.codex/hooks.json', '{}\n')).rejects.toSatisfy(isOutsideProject);
    await expect(files.readFile('.codex/hooks.json')).rejects.toSatisfy(isOutsideProject);
    expect(files.written).toEqual([]);
  });

  it('writes only a real file in a real folder when it is told to, and keeps what a link leads to', async () => {
    await mkdir(join(project, 'store'));
    await writeFile(join(project, 'store/state.json'), 'keep');
    await symlink('store', join(project, '.usabl'));
    await symlink('store/state.json', join(project, 'usabl.config.json'));
    const files = makeProjectFiles(project, { realFiles: true });
    await expect(files.writeFile('.usabl/state.json', '{}\n')).rejects.toMatchObject({ link: '.usabl', reason: 'stays-inside' });
    await expect(files.writeFile('usabl.config.json', '{}\n')).rejects.toMatchObject({ link: 'usabl.config.json', reason: 'stays-inside' });
    expect(await readFile(join(project, 'store/state.json'), 'utf8')).toBe('keep');
    expect(files.written).toEqual([]);

    await files.writeFile('new/state.json', '{}\n');
    await files.writeFile('store/state.json', '{}\n');
    expect(await readFile(join(project, 'new/state.json'), 'utf8')).toBe('{}\n');
    expect(await readFile(join(project, 'store/state.json'), 'utf8')).toBe('{}\n');
    expect(files.written).toEqual(['new/state.json', 'store/state.json']);
  });

  it('reads a missing file as null', async () => {
    expect(await makeProjectFiles(project).readFile('nothing/here.json')).toBeNull();
  });
});

describe('the refusal and doctor texts', () => {
  it('names the file link, says it leads out, and gives the next step', () => {
    const error = new OutsideProjectError('.codex/hooks.json', '.codex/hooks.json', 'leaves');
    expect(outsideProjectRefusal(error, [])).toBe(
      '.codex/hooks.json is a symbolic link that leads out of this folder. ' +
        'usabl install reads and writes only inside the folder it runs in, so it stopped and wrote nothing through this path. ' +
        'Replace .codex/hooks.json with a real file inside this folder, then run the command again.',
    );
    expect(outsideProjectStep(error)).toBe(
      '.codex/hooks.json is a symbolic link that leads out of this folder. ' +
        'usabl does not read it, because usabl reads only inside the folder it runs in. ' +
        'Replace .codex/hooks.json with a real file inside this folder, then run usabl doctor again.',
    );
  });

  it('names the folder link above the file', () => {
    const error = new OutsideProjectError('.codex/hooks.json', '.codex', 'leaves');
    expect(outsideProjectRefusal(error, [])).toBe(
      '.codex/hooks.json sits below .codex, which is a symbolic link that leads out of this folder. ' +
        'usabl install reads and writes only inside the folder it runs in, so it stopped and wrote nothing through this path. ' +
        'Replace .codex with a real folder inside this folder, then run the command again.',
    );
  });

  it('words a dangling link and a loop to fit them', () => {
    expect(outsideProjectRefusal(new OutsideProjectError('.claude/settings.json', '.claude/settings.json', 'dangling'), [])).toBe(
      '.claude/settings.json is a symbolic link to a path that does not exist. ' +
        'usabl install reads and writes only inside the folder it runs in, so it stopped and wrote nothing through this path. ' +
        'Replace .claude/settings.json with a real file inside this folder, or remove the link, then run the command again.',
    );
    expect(outsideProjectStep(new OutsideProjectError('.codex/hooks.json', '.codex', 'loop'))).toBe(
      '.codex/hooks.json sits below .codex, which is a symbolic link usabl cannot follow to its end, such as one that leads back to itself. ' +
        'usabl does not read it, because usabl reads only inside the folder it runs in. ' +
        'Replace .codex with a real folder inside this folder, then run usabl doctor again.',
    );
  });

  it('words a .. part to fit it', () => {
    const error = new OutsideProjectError('x/../vite.shared.ts', null, 'parent');
    expect(outsideProjectRefusal(error, [])).toBe(
      'x/../vite.shared.ts holds a .. part. ' +
        'usabl install reads and writes only inside the folder it runs in and does not follow .. in a path, so it stopped and wrote nothing through this path. ' +
        'Name the file by a path inside this folder with no .. part, then run the command again.',
    );
    expect(outsideProjectStep(error)).toBe(
      'x/../vite.shared.ts holds a .. part. ' +
        'usabl does not read it, because usabl reads only inside the folder it runs in and does not follow .. in a path. ' +
        'Name the file by a path inside this folder with no .. part, then run usabl doctor again.',
    );
  });

  it('lists the files written before the refusal', () => {
    const error = new OutsideProjectError('.agents/skills/usabl-fix/SKILL.md', '.agents/skills/usabl-fix', 'leaves');
    expect(outsideProjectRefusal(error, ['.agents/skills/usabl-check/SKILL.md'])).toContain(
      '\nBefore it stopped, usabl install wrote .agents/skills/usabl-check/SKILL.md. Review it before you commit it.',
    );
    expect(outsideProjectRefusal(error, ['a.yml', 'b.yml'])).toContain(
      '\nBefore it stopped, usabl install wrote a.yml and b.yml. Review them before you commit them.',
    );
  });
});
