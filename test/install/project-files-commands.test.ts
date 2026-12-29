/**
 * The refusal text for a command other than usabl install, and the resolver for a write that
 * replaces or removes the file at the last part of a path. The install texts themselves are pinned
 * in project-files.test.ts.
 */
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  boundedCommand,
  INSTALL_COMMAND,
  OutsideProjectError,
  outsideProjectRefusal,
  resolveFolderInsideProject,
} from '../../src/install/project-files.js';

describe('outsideProjectRefusal for another command', () => {
  it('names the command and says it writes only inside the folder', () => {
    const error = new OutsideProjectError('.usabl/bypass-once', '.usabl', 'leaves');
    expect(outsideProjectRefusal(error, [], boundedCommand('usabl bypass'))).toBe(
      '.usabl/bypass-once sits below .usabl, which is a symbolic link that leads out of this folder. ' +
        'usabl bypass writes only inside the folder it runs in, so it stopped and wrote nothing through this path. ' +
        'Replace .usabl with a real folder inside this folder, then run the command again.',
    );
  });

  it('says what the command wrote before it stopped', () => {
    const error = new OutsideProjectError('usabl.routes.json', 'usabl.routes.json', 'dangling');
    expect(outsideProjectRefusal(error, ['usabl.config.json'], boundedCommand('usabl init'))).toBe(
      'usabl.routes.json is a symbolic link to a path that does not exist. ' +
        'usabl init writes only inside the folder it runs in, so it stopped and wrote nothing through this path. ' +
        'Replace usabl.routes.json with a real file inside this folder, or remove the link, then run the command again.\n' +
        'Before it stopped, usabl init wrote usabl.config.json. Review it before you commit it.',
    );
  });

  it('says that a command writes a file only as a real file, for a link that stays inside', () => {
    expect(outsideProjectRefusal(new OutsideProjectError('usabl.config.json', 'usabl.config.json', 'stays-inside'), [], boundedCommand('usabl init'))).toBe(
      'usabl.config.json is a symbolic link to another place in this folder. ' +
        'usabl init writes this file only as a real file, never through a link, so it stopped and wrote nothing. ' +
        'Replace usabl.config.json with a real file, or remove the link, then run the command again.',
    );
    expect(
      outsideProjectRefusal(new OutsideProjectError('.usabl/sensitivity.json', '.usabl', 'stays-inside'), [], boundedCommand('usabl verify sensitivity')),
    ).toBe(
      '.usabl/sensitivity.json sits below .usabl, which is a symbolic link to another place in this folder. ' +
        'usabl verify sensitivity writes this file only as a real file, never through a link, so it stopped and wrote nothing. ' +
        'Replace .usabl with a real folder, or remove the link, then run the command again.',
    );
  });

  it('does not say it wrote nothing when it wrote another file before a link that stays inside', () => {
    const error = new OutsideProjectError('usabl.routes.json', 'usabl.routes.json', 'stays-inside');
    expect(outsideProjectRefusal(error, ['usabl.config.json'], boundedCommand('usabl init'))).toBe(
      'usabl.routes.json is a symbolic link to another place in this folder. ' +
        'usabl init writes this file only as a real file, never through a link, so it stopped and wrote nothing through this path. ' +
        'Replace usabl.routes.json with a real file, or remove the link, then run the command again.\n' +
        'Before it stopped, usabl init wrote usabl.config.json. Review it before you commit it.',
    );
  });

  it('keeps the install text when no command is named', () => {
    const error = new OutsideProjectError('.codex/hooks.json', '.codex', 'leaves');
    expect(outsideProjectRefusal(error, [])).toBe(outsideProjectRefusal(error, [], INSTALL_COMMAND));
    expect(outsideProjectRefusal(error, [])).toContain('usabl install reads and writes only inside the folder it runs in');
  });
});

describe('resolveFolderInsideProject', () => {
  let base: string;
  let project: string;
  let outside: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'usabl-project-folder-')));
    project = join(base, 'project');
    outside = join(base, 'outside');
    await mkdir(project);
    await mkdir(outside);
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('keeps a link at the last part, so the caller replaces or removes the link', async () => {
    await mkdir(join(project, '.usabl'));
    await symlink(join(outside, 'bypass-once'), join(project, '.usabl', 'bypass-once'));
    expect(await resolveFolderInsideProject(project, '.usabl/bypass-once')).toBe(join(project, '.usabl', 'bypass-once'));
  });

  it('follows a folder link that stays inside', async () => {
    await mkdir(join(project, 'cache', 'usabl'), { recursive: true });
    await symlink(join('cache', 'usabl'), join(project, '.usabl'));
    expect(await resolveFolderInsideProject(project, '.usabl/receipt.json')).toBe(join(project, 'cache', 'usabl', 'receipt.json'));
  });

  it('refuses a folder link that leads out, naming the whole path and the link', async () => {
    await symlink(outside, join(project, '.usabl'));
    await expect(resolveFolderInsideProject(project, '.usabl/session/storage-state.json')).rejects.toMatchObject({
      path: '.usabl/session/storage-state.json',
      link: '.usabl',
      reason: 'leaves',
    });
  });

  it('refuses a .. part', async () => {
    await expect(resolveFolderInsideProject(project, '..')).rejects.toMatchObject({ reason: 'parent' });
    await expect(resolveFolderInsideProject(project, 'a/../b')).rejects.toMatchObject({ reason: 'parent' });
  });

  it('resolves a file at the root of the project', async () => {
    expect(await resolveFolderInsideProject(project, 'usabl.docs.json')).toBe(join(project, 'usabl.docs.json'));
  });
});
