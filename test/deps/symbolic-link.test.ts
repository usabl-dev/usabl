/**
 * Which part of a path below a folder is a symbolic link, and whether anything is at the path, with
 * real links in a temporary folder.
 */
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { entryAt, symbolicLinkAt } from '../../src/deps/symbolic-link.js';
import { makeProjectLinks, type ProjectLinks } from '../support/project-links.js';

const PATH = '.state/inner/file.json';

describe('symbolicLinkAt', () => {
  let h: ProjectLinks;

  beforeEach(async () => {
    h = await makeProjectLinks('usabl-symbolic-link-');
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it.each([
    { at: '.state', target: 'real' },
    { at: '.state/inner', target: join('..', 'real', 'inner') },
    { at: PATH, target: join('..', '..', 'real', 'inner', 'file.json') },
  ])('names the link at $at', async ({ at, target }) => {
    await h.put(h.project, { 'real/inner/file.json': 'x\n' });
    await h.link(at, target);
    expect(await symbolicLinkAt(h.project, PATH)).toBe(at);
    expect(await entryAt(h.project, PATH)).toBe(true);
  });

  it('names the first link, and one that leads out, dangles, or loops', async () => {
    await h.put(h.outside, { 'inner/file.json': 'x\n' });
    await h.link('.state', h.outside);
    expect(await symbolicLinkAt(h.project, PATH)).toBe('.state');
    await h.link('gone/inner', join(h.outside, 'nothing'));
    expect(await symbolicLinkAt(h.project, 'gone/inner/file.json')).toBe('gone/inner');
    expect(await entryAt(h.project, 'gone/inner/file.json')).toBe(false);
    await h.link('loop', 'loop');
    expect(await symbolicLinkAt(h.project, 'loop/file.json')).toBe('loop');
    expect(await entryAt(h.project, 'loop/file.json')).toBe(false);
  });

  it('is null for a real file, a missing one, and a path below a regular file', async () => {
    await h.put(h.project, { [PATH]: 'x\n', plain: 'x\n' });
    expect(await symbolicLinkAt(h.project, PATH)).toBeNull();
    expect(await symbolicLinkAt(h.project, '.state/other/file.json')).toBeNull();
    expect(await symbolicLinkAt(h.project, 'plain/file.json')).toBeNull();
    expect(await entryAt(h.project, 'plain/file.json')).toBe(false);
  });

  it('does not look at the folder itself, only below it', async () => {
    await h.put(h.project, { [PATH]: 'x\n' });
    await h.link('alias', '.');
    expect(await symbolicLinkAt(join(h.project, 'alias'), PATH)).toBeNull();
  });
});
