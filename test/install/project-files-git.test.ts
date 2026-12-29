/**
 * The project boundary refuses a path whose real location is in a Git folder: a part named .git,
 * in any letter case, in the real path from the project folder. The files in a Git folder are git's
 * own and not usabl's, so usabl writes there only through git. A link to a plain folder named git or .github still works.
 */
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  boundedCommand,
  makeProjectFiles,
  OutsideProjectError,
  outsideProjectRefusal,
  outsideProjectStep,
  resolveInsideProject,
} from '../../src/install/project-files.js';

const GIT_FILE = 'other text\n';

describe('the project boundary and Git folders', () => {
  let base: string;
  let project: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'usabl-project-git-')));
    project = join(base, 'project');
    await mkdir(join(project, '.git', 'info'), { recursive: true });
    await writeFile(join(project, '.git', 'info', 'notes.txt'), GIT_FILE);
    await chmod(join(project, '.git', 'info', 'notes.txt'), 0o755);
    await writeFile(join(project, '.git', 'config'), '[core]\n\tbare = false\n');
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  async function refusal(path: string): Promise<OutsideProjectError> {
    const error: unknown = await resolveInsideProject(project, path).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(OutsideProjectError);
    return error as OutsideProjectError;
  }

  it('refuses a link to a file in the Git folder that exists', async () => {
    await symlink(join('.git', 'info', 'notes.txt'), join(project, 'usabl.config.json'));
    expect(await refusal('usabl.config.json')).toMatchObject({ path: 'usabl.config.json', link: 'usabl.config.json', reason: 'git-folder' });
  });

  it('refuses a path below a link to a folder in the Git folder', async () => {
    await symlink(join('.git', 'info'), join(project, '.usabl'));
    expect(await refusal('.usabl/bypass-once')).toMatchObject({ path: '.usabl/bypass-once', link: '.usabl', reason: 'git-folder' });
    expect(await refusal('.usabl/notes.txt')).toMatchObject({ link: '.usabl', reason: 'git-folder' });
  });

  it('refuses a link to the Git config', async () => {
    await symlink(join('.git', 'config'), join(project, '.usabl-evidence.json'));
    expect(await refusal('.usabl-evidence.json')).toMatchObject({ link: '.usabl-evidence.json', reason: 'git-folder' });
  });

  it('refuses a link to the Git folder itself', async () => {
    await symlink('.git', join(project, '.codex'));
    expect(await refusal('.codex/hooks.json')).toMatchObject({ link: '.codex', reason: 'git-folder' });
  });

  it('refuses a .GIT spelling of the folder', async () => {
    await mkdir(join(project, 'Sub', '.GIT'), { recursive: true });
    await writeFile(join(project, 'Sub', '.GIT', 'config'), 'x\n');
    await symlink(join('Sub', '.GIT', 'config'), join(project, 'usabl.config.json'));
    expect(await refusal('usabl.config.json')).toMatchObject({ reason: 'git-folder' });
  });

  it('refuses a nested repository inside the project', async () => {
    await mkdir(join(project, 'vendor', 'x', '.git', 'info'), { recursive: true });
    await writeFile(join(project, 'vendor', 'x', '.git', 'info', 'notes.txt'), GIT_FILE);
    await symlink(join('vendor', 'x', '.git', 'info', 'notes.txt'), join(project, 'usabl.routes.json'));
    expect(await refusal('usabl.routes.json')).toMatchObject({ link: 'usabl.routes.json', reason: 'git-folder' });
  });

  it('refuses a path whose own text names a Git folder, with no link', async () => {
    expect(await refusal('.git/config')).toMatchObject({ link: null, reason: 'git-folder' });
    expect(await refusal('vendor/.Git/new-file')).toMatchObject({ link: null, reason: 'git-folder' });
  });

  it('follows a link to a plain folder named git or .github', async () => {
    await mkdir(join(project, 'git'));
    await mkdir(join(project, '.github', 'store'), { recursive: true });
    await symlink('git', join(project, '.codex'));
    await symlink(join('.github', 'store'), join(project, '.cursor'));
    await symlink('.gitignore', join(project, 'ignore-link'));
    await writeFile(join(project, '.gitignore'), 'x\n');
    expect(await resolveInsideProject(project, '.codex/hooks.json')).toBe(join(project, 'git', 'hooks.json'));
    expect(await resolveInsideProject(project, '.cursor/hooks.json')).toBe(join(project, '.github', 'store', 'hooks.json'));
    expect(await resolveInsideProject(project, 'ignore-link')).toBe(join(project, '.gitignore'));
  });

  it('refuses the read and the write through the port, and leaves the file as it was', async () => {
    await symlink(join('.git', 'info', 'notes.txt'), join(project, 'usabl.config.json'));
    const files = makeProjectFiles(project);
    await expect(files.readFile('usabl.config.json')).rejects.toMatchObject({ reason: 'git-folder' });
    await expect(files.writeFile('usabl.config.json', 'new text\n')).rejects.toMatchObject({ reason: 'git-folder' });
    expect(await readFile(join(project, '.git', 'info', 'notes.txt'), 'utf8')).toBe(GIT_FILE);
    expect((await stat(join(project, '.git', 'info', 'notes.txt'))).mode & 0o777).toBe(0o755);
    expect(files.written).toEqual([]);
  });
});

describe('the texts for a path into a Git folder', () => {
  it('names a file link, says install never reads or writes a Git folder, and what to do', () => {
    const error = new OutsideProjectError('.codex/hooks.json', '.codex/hooks.json', 'git-folder');
    expect(outsideProjectRefusal(error, [])).toBe(
      '.codex/hooks.json is a symbolic link that leads into a Git folder (.git). ' +
        'usabl install never reads or writes a Git folder through a project path, so it stopped and wrote nothing through this path. ' +
        'Replace .codex/hooks.json with a real file inside this folder, then run the command again.',
    );
  });

  it('names a folder link for another command', () => {
    const error = new OutsideProjectError('.usabl/bypass-once', '.usabl', 'git-folder');
    expect(outsideProjectRefusal(error, [], boundedCommand('usabl bypass'))).toBe(
      '.usabl/bypass-once sits below .usabl, which is a symbolic link that leads into a Git folder (.git). ' +
        'usabl bypass never writes into a Git folder through a project path, so it stopped and wrote nothing through this path. ' +
        'Replace .usabl with a real folder inside this folder, then run the command again.',
    );
  });

  it('names a path whose own text is in a Git folder', () => {
    const error = new OutsideProjectError('.git/config', null, 'git-folder');
    expect(outsideProjectRefusal(error, [], boundedCommand('usabl init'))).toBe(
      '.git/config is inside a Git folder (.git). ' +
        'usabl init never writes into a Git folder through a project path, so it stopped and wrote nothing through this path. ' +
        'Name a path outside the Git folder, then run the command again.',
    );
  });

  it('gives the doctor step', () => {
    const error = new OutsideProjectError('.codex/hooks.json', '.codex', 'git-folder');
    expect(outsideProjectStep(error)).toBe(
      '.codex/hooks.json sits below .codex, which is a symbolic link that leads into a Git folder (.git). ' +
        'usabl does not read it, because usabl never reads a Git folder through a project path. ' +
        'Replace .codex with a real folder inside this folder, then run usabl doctor again.',
    );
  });
});
