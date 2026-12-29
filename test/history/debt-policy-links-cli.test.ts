/**
 * `usabl debt policy on|off`, run through main() in a real temporary folder, where the default
 * config path is a symbolic link. A link that leads out of the folder the command runs in is
 * refused: the outside file is neither read nor written, the command exits 2, and the message
 * names the link and what to do. A link that stays inside works as a real file does. A file the
 * person names with --config is their choice, so it is read and written as it was.
 */
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';
import { DANGLING, LEADS_OUT, NEXT_STEP, makeProjectLinks, type ProjectLinks } from '../support/project-links.js';

const CONFIG = `${JSON.stringify(
  {
    appBaseUrl: 'http://127.0.0.1:5173',
    uiFileGlobs: ['src/**'],
    discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
    surfaces: [],
    guardedPaths: ['usabl.config.json'],
  },
  null,
  2,
)}\n`;

const STAYS_INSIDE = 'usabl debt policy writes only inside the folder it runs in';

describe('usabl debt policy with a symbolic link at the config', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;

  beforeEach(async () => {
    h = await makeProjectLinks('usabl-debt-policy-links-');
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it.each(['on', 'off'])('debt policy %s refuses a config that is a link to an existing file out of the project', async (action) => {
    // The policy is set the other way, so the command has a change to write.
    const config = { ...JSON.parse(CONFIG), debtPolicy: { enforce: action === 'off' } };
    await h.put(h.outside, { 'config.json': `${JSON.stringify(config, null, 2)}\n` });
    await h.link('usabl.config.json', join(h.outside, 'config.json'));
    const before = await h.tree(h.outside);

    const { code, out } = await h.run(h.project, ['debt', 'policy', action]);

    expect(await h.tree(h.outside)).toEqual(before);
    expect(code).toBe(2);
    expect(out).toContain(`usabl.config.json is ${LEADS_OUT}`);
    expect(out).toContain(STAYS_INSIDE);
    expect(out).toContain(`Replace usabl.config.json with a real file inside this folder, ${NEXT_STEP}`);
    expect(out).not.toContain('Turned the overdue debt policy');
  });

  it('debt policy on refuses a config that is a link to a path out of the project that does not exist', async () => {
    await h.link('usabl.config.json', join(h.outside, 'config.json'));

    const { code, out } = await h.run(h.project, ['debt', 'policy', 'on']);

    expect(await h.tree(h.outside)).toEqual({});
    expect(code).toBe(2);
    expect(out).toContain(`usabl.config.json is ${DANGLING}`);
    expect(out).toContain(STAYS_INSIDE);
    // A link is not reported as a missing config.
    expect(out).not.toContain('Run usabl init first');
  });

  it('debt policy on works through a config link that stays inside the project', async () => {
    const plain = join(h.base, 'plain');
    await h.put(plain, { 'usabl.config.json': CONFIG });
    const expected = await h.run(plain, ['debt', 'policy', 'on']);
    expect(expected.code).toBe(0);

    await h.put(h.project, { 'config/usabl.config.json': CONFIG });
    await h.link('usabl.config.json', join('config', 'usabl.config.json'));
    const actual = await h.run(h.project, ['debt', 'policy', 'on']);

    expect(actual).toEqual(expected);
    const tree = await h.tree(h.project);
    expect(tree['config/usabl.config.json']).toBe((await h.tree(plain))['usabl.config.json']);
    expect(tree['usabl.config.json']).toBe('-> config/usabl.config.json');
  });

  it.each([
    ['on', ''],
    ['on', '\n'],
    ['on', '{}'],
    ['on', '[]'],
    ['off', ''],
    ['off', '\n'],
    ['off', '{}'],
    ['off', '[]'],
  ])('debt policy %s leaves a file behind a link that holds %j as it was', async (action, contents) => {
    await h.put(h.project, { 'work/notes.txt': contents });
    await h.link('usabl.config.json', 'work/notes.txt');

    const { code } = await h.run(h.project, ['debt', 'policy', action]);

    expect(code).toBe(2);
    expect((await h.tree(h.project))['work/notes.txt']).toBe(contents);
  });

  it('debt policy on in a tree with no links writes the config as before', async () => {
    await h.put(h.project, { 'usabl.config.json': CONFIG });
    const { code, out } = await h.run(h.project, ['debt', 'policy', 'on']);
    expect(code).toBe(0);
    expect(out).toContain('Turned the overdue debt policy on in usabl.config.json.');
    expect(JSON.parse((await h.tree(h.project))['usabl.config.json'] ?? '{}').debtPolicy).toEqual({ enforce: true });
  });

  it('debt policy on still writes the file --config names, even through a link', async () => {
    await h.put(h.outside, { 'team.config.json': CONFIG });
    await h.link('team.config.json', join(h.outside, 'team.config.json'));

    const { code } = await h.run(h.project, ['debt', 'policy', 'on', '--config', 'team.config.json']);

    expect(code).toBe(0);
    expect(JSON.parse((await h.tree(h.outside))['team.config.json'] ?? '{}').debtPolicy).toEqual({ enforce: true });
  });
});
