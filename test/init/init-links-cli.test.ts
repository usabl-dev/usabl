/**
 * usabl init and usabl init --docs, run through main() in a real temporary folder, where a file
 * init writes is a symbolic link. A link that leads out of the folder init runs in is refused:
 * init writes nothing outside, exits 2, and says which path is the link and what to do. init
 * replaces the whole file and does not read it as its own format first, so a link that stays inside is
 * refused too: the file it leads to may not be one usabl wrote. A tree with no links is as it was.
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';
import { DANGLING, LEADS_OUT, NEXT_STEP, makeProjectLinks, type ProjectLinks } from '../support/project-links.js';

const STAYS_INSIDE = 'usabl init writes only inside the folder it runs in';

const APP: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'web', dependencies: { react: '18.0.0', 'react-router-dom': '6.0.0' } }),
  'vite.config.ts': "import { defineConfig } from 'vite'\nexport default defineConfig({ server: { port: 5173 } })\n",
  'index.html': '<div id="root"></div>\n',
  'src/main.tsx': 'import "./App"\n',
  'src/App.tsx':
    "import { createBrowserRouter } from 'react-router-dom'\nimport { Home } from './pages/Home'\n\n" +
    "export const router = createBrowserRouter([{ path: '/home', element: <Home /> }])\n",
  'src/pages/Home.tsx': 'export function Home() { return null }\n',
};

const DOCS: Record<string, string> = {
  '_topic_maps/_topic_map.yml': 'Name: Install Guide\nDir: install\nTopics:\n  - Name: Overview\n    File: overview\n',
  'install/overview.adoc': '= Overview\n\nSome text.\n',
};

interface Case {
  name: string;
  args: string[];
  setup: Record<string, string>;
  // Each file the command writes. A case puts a link at one of them.
  files: string[];
}

const CASES: Case[] = [
  { name: 'usabl init', args: ['init'], setup: APP, files: ['usabl.config.json', 'usabl.routes.json'] },
  { name: 'usabl init --force', args: ['init', '--force'], setup: APP, files: ['usabl.config.json', 'usabl.routes.json'] },
  { name: 'usabl init --docs', args: ['init', '--docs'], setup: DOCS, files: ['usabl.docs.json'] },
  { name: 'usabl init --docs --force', args: ['init', '--docs', '--force'], setup: DOCS, files: ['usabl.docs.json'] },
];

const EACH = CASES.flatMap((c) => c.files.map((file) => ({ ...c, file })));

describe('usabl init with a symbolic link at a file it writes', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;

  beforeEach(async () => {
    h = await makeProjectLinks('usabl-init-links-');
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it.each(EACH)('$name refuses $file when it is a link to an existing file out of the project', async (c) => {
    await h.put(h.project, c.setup);
    await h.put(h.outside, { 'kept.json': '{"keep":"these bytes"}\n' });
    await h.link(c.file, join(h.outside, 'kept.json'));
    const before = await h.tree(h.outside);
    const projectBefore = await h.tree(h.project);

    const { code, out } = await h.run(h.project, c.args);

    expect(await h.tree(h.outside)).toEqual(before);
    expect(code).toBe(2);
    // Nothing is written in the project either, not even the other file.
    expect(await h.tree(h.project)).toEqual(projectBefore);
    expect(out).toContain(`${c.file} is ${LEADS_OUT}`);
    expect(out).toContain(STAYS_INSIDE);
    expect(out).toContain(`Replace ${c.file} with a real file inside this folder, ${NEXT_STEP}`);
    // A link out is never reported as a file that already exists.
    expect(out).not.toContain('without --force');
    expect(out).not.toMatch(/^Wrote /m);
  });

  it.each(EACH)('$name refuses $file when it is a link to a path out of the project that does not exist', async (c) => {
    await h.put(h.project, c.setup);
    await h.link(c.file, join(h.outside, 'created-by-init.json'));
    const projectBefore = await h.tree(h.project);

    const { code, out } = await h.run(h.project, c.args);

    expect(await h.tree(h.outside)).toEqual({});
    expect(code).toBe(2);
    expect(await h.tree(h.project)).toEqual(projectBefore);
    expect(out).toContain(`${c.file} is ${DANGLING}`);
    expect(out).toContain(STAYS_INSIDE);
    expect(out).toContain(`Replace ${c.file} with a real file inside this folder, or remove the link, ${NEXT_STEP}`);
    expect(out).not.toMatch(/^Wrote /m);
  });

  // A file in the project that usabl did not write.
  const OTHER_FILE = 'tools/other-file.txt';

  it.each(EACH)('$name refuses $file when it is a link to another file in the project, and keeps that file', async (c) => {
    await h.put(h.project, { ...c.setup, [OTHER_FILE]: 'other text\n' });
    await h.link(c.file, OTHER_FILE);
    const projectBefore = await h.tree(h.project);

    const { code, out } = await h.run(h.project, c.args);

    // The other file init writes is not there either.
    expect(await h.tree(h.project)).toEqual(projectBefore);
    expect(code).toBe(2);
    expect(out).toBe(
      `usabl: ${c.file} is a symbolic link to another place in this folder. ` +
        'usabl init writes this file only as a real file, never through a link, so it stopped and wrote nothing. ' +
        `Replace ${c.file} with a real file, or remove the link, ${NEXT_STEP}.\n`,
    );
  });

  it.each(EACH)('$name refuses $file when it is a link to a folder in the project', async (c) => {
    await h.put(h.project, { ...c.setup, 'store/keep.txt': 'keep\n' });
    await h.link(c.file, 'store');
    const projectBefore = await h.tree(h.project);

    const { code, out } = await h.run(h.project, c.args);

    expect(await h.tree(h.project)).toEqual(projectBefore);
    expect(code).toBe(2);
    expect(out).toContain(`${c.file} is a symbolic link to another place in this folder.`);
  });

  it.each(EACH)('$name keeps the message for $file when it is a link to a path in the project that does not exist, or to itself', async (c) => {
    await h.put(h.project, c.setup);
    for (const { target, what } of [
      { target: 'nowhere.json', what: DANGLING },
      { target: c.file, what: 'a symbolic link usabl cannot follow to its end, such as one that leads back to itself' },
    ]) {
      await rm(join(h.project, c.file), { force: true });
      await h.link(c.file, target);
      const projectBefore = await h.tree(h.project);

      const { code, out } = await h.run(h.project, c.args);

      expect(await h.tree(h.project)).toEqual(projectBefore);
      expect(code).toBe(2);
      expect(out).toContain(`${c.file} is ${what}. ${STAYS_INSIDE}, so it stopped and wrote nothing through this path.`);
    }
  });

  it.each(CASES.filter((c) => c.args.includes('--force')))('$name replaces a real file, as before', async (c) => {
    await h.put(h.project, { ...c.setup, ...Object.fromEntries(c.files.map((file) => [file, '{}\n'])) });
    const { code, out } = await h.run(h.project, c.args);
    expect(code).toBe(0);
    expect(out).toMatch(/^Wrote /m);
    const files = await h.tree(h.project);
    for (const file of c.files) expect(files[file]).not.toBe('{}\n');
  });

  it.each(CASES)('$name in a tree with no links writes the same files as before', async (c) => {
    await h.put(h.project, c.setup);
    const { code, out } = await h.run(h.project, c.args);
    expect(code).toBe(0);
    expect(out).toMatch(/^Wrote /m);
    const files = await h.tree(h.project);
    for (const file of c.files) expect(files[file]).toBeDefined();
    expect(await h.tree(h.outside)).toEqual({});
  });

  it('usabl init still refuses a real file that exists, without --force', async () => {
    await h.put(h.project, { ...APP, 'usabl.config.json': '{}\n' });
    const { code, out } = await h.run(h.project, ['init']);
    expect(code).toBe(2);
    expect(out).toContain('Refusing to overwrite usabl.config.json without --force.');
  });
});
