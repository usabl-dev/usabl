/**
 * usabl baseline and usabl floor prune, run through main() in a real git repository, where the
 * evidence floor is a committed symbolic link. A link that leads out of the folder the command
 * runs in is refused before anything is scanned: nothing is written outside, the command exits 2,
 * and the message names the link and what to do. A link that stays inside works as a real file
 * does, and a tree with no links is as it was. usabl baseline writes through a link only over a file
 * that already is an evidence floor, and it asks before the scans and again at the write.
 *
 * buildDeps is replaced so no browser starts. The fake check runner reports one barrier on the
 * home screen while state.barrier is set, reports a gap on the screen named gapped, and runs
 * state.duringScan, which stands for a change someone makes while the scans run.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { DANGLING, LEADS_OUT, NEXT_STEP, makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const state = vi.hoisted(() => ({
  barrier: true,
  builds: 0,
  scans: 0,
  duringScan: null as (() => Promise<void>) | null,
}));

const homeBarrier = {
  rule: 'color-contrast',
  layer: 'axe',
  severity: 'serious',
  evidenceClass: 'deterministic',
  screenId: 'home',
  elementPath: 'button',
  elementName: 'Save',
  role: 'button',
  whatUserExperiences: 'Save is hard to read',
  why: 'contrast too low',
  fix: 'Increase contrast',
  evidence: { name: { value: 'Save', source: 'ax-tree', fromTree: true } },
  confidence: 'fail',
};

vi.mock('../../src/deps/build.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/build.js')>();
  return {
    ...original,
    buildDeps: async (_config: UsablConfig, options: { cwd?: string } = {}): Promise<Deps> => {
      state.builds += 1;
      const cwd = options.cwd ?? process.cwd();
      const fake = makeFakeDeps();
      return {
        ...fake,
        git: makeGitReader({ cwd }),
        fs: makeFsGlob({ cwd }),
        checkRunner: {
          scan: async (screen) => {
            state.scans += 1;
            await state.duringScan?.();
            const scanned = await fake.checkRunner.scan(screen);
            if (screen.id === 'gapped') return { ...scanned, gaps: [{ ref: 'gapped', state: 'not-covered', reason: 'nothing rendered' }] };
            return { ...scanned, drafts: (state.barrier ? [homeBarrier] : []) as typeof scanned.drafts };
          },
        },
      };
    },
  };
});

const config: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [{ id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] }],
  guardedPaths: [],
};

const FLOOR = '.usabl-evidence.json';

describe('usabl baseline and floor prune with a symbolic link at the floor', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;
  const originalTTY = process.stderr.isTTY;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  }

  // A repository with the config and one screen. extra runs before the commit, so git tracks a link it
  // makes.
  async function repository(folder: string, extra: () => Promise<void> = async () => {}): Promise<void> {
    await mkdir(folder, { recursive: true });
    git(folder, 'init', '-q', '-b', 'main');
    await h.put(folder, {
      '.gitignore': '.usabl/\n',
      'usabl.config.json': `${JSON.stringify(config, null, 2)}\n`,
      'src/App.tsx': 'export const App = 1;\n',
    });
    await extra();
    git(folder, 'add', '-A');
    git(folder, 'commit', '-q', '-m', 'init');
  }

  // The floor a baseline writes for the barrier, from a repository with no links.
  async function realFloor(): Promise<string> {
    const folder = join(h.base, 'reference');
    await repository(folder);
    state.barrier = true;
    expect((await h.run(folder, ['baseline'])).code).toBe(0);
    return (await h.tree(folder))[FLOOR] ?? '';
  }

  beforeEach(async () => {
    process.stderr.isTTY = true;
    state.barrier = true;
    state.builds = 0;
    state.scans = 0;
    state.duringScan = null;
    h = await makeProjectLinks('usabl-floor-links-');
  });

  afterEach(async () => {
    process.stderr.isTTY = originalTTY;
    await h.cleanup();
  });

  describe.each([
    { command: 'baseline', args: ['baseline'], barrier: true },
    { command: 'floor prune', args: ['floor', 'prune', '--unconfirmed'], barrier: false },
  ])('usabl $command', ({ command, args, barrier }) => {
    const STAYS_INSIDE = `usabl ${command} writes only inside the folder it runs in`;

    it('refuses a floor that is a link to an existing file out of the project, before it scans', async () => {
      // A blank line at the end, which any write of the floor drops, so a write shows as a change.
      const floor = `${await realFloor()}\n`;
      await h.put(h.outside, { 'floor.json': floor });
      await repository(h.project, () => h.link(FLOOR, join(h.outside, 'floor.json')));
      const before = await h.tree(h.outside);
      state.barrier = barrier;
      state.builds = 0;

      const { code, out } = await h.run(h.project, args);

      expect(await h.tree(h.outside)).toEqual(before);
      expect(code).toBe(2);
      expect(out).toContain(`${FLOOR} is ${LEADS_OUT}`);
      expect(out).toContain(STAYS_INSIDE);
      expect(out).toContain(`Replace ${FLOOR} with a real file inside this folder, ${NEXT_STEP}`);
      expect(state.builds).toBe(0);
    });

    it('refuses a floor that is a link to a path out of the project that does not exist', async () => {
      await repository(h.project, () => h.link(FLOOR, join(h.outside, 'created.json')));
      state.barrier = barrier;
      state.builds = 0;

      const { code, out } = await h.run(h.project, args);

      expect(await h.tree(h.outside)).toEqual({});
      expect(code).toBe(2);
      expect(out).toContain(`${FLOOR} is ${DANGLING}`);
      expect(out).toContain(STAYS_INSIDE);
      expect(out).toContain(`or remove the link, ${NEXT_STEP}`);
      expect(state.builds).toBe(0);
    });

    it('works through a floor link that stays inside the project as it works on a real file', async () => {
      const floor = await realFloor();
      const plain = join(h.base, 'plain');
      await repository(plain, () => h.put(plain, { [FLOOR]: floor }));
      state.barrier = barrier;
      const expected = await h.run(plain, args);
      expect(expected.code).toBe(0);

      await repository(h.project, async () => {
        await h.put(h.project, { [`store/${FLOOR}`]: floor });
        await h.link(FLOOR, join('store', FLOOR));
      });
      const actual = await h.run(h.project, args);

      expect(actual.code).toBe(0);
      expect(actual.out).toBe(expected.out);
      const tree = await h.tree(h.project);
      expect(tree[`store/${FLOOR}`]).toBe((await h.tree(plain))[FLOOR]);
      expect(tree[FLOOR]).toBe(`-> ${join('store', FLOOR)}`);
      expect(await h.tree(h.outside)).toEqual({});
    });
  });

  it('usabl baseline in a tree with no links writes the floor', async () => {
    await repository(h.project);
    const { code, out } = await h.run(h.project, ['baseline']);
    expect(code).toBe(0);
    expect(JSON.parse((await h.tree(h.project))[FLOOR] ?? '{}').entries).toHaveLength(1);
    expect(out).not.toContain('symbolic link');
  });

  it('usabl floor prune in a tree with no links removes a paid-down entry', async () => {
    const floor = await realFloor();
    await repository(h.project, () => h.put(h.project, { [FLOOR]: floor }));
    state.barrier = false;
    const { code } = await h.run(h.project, ['floor', 'prune', '--unconfirmed']);
    expect(code).toBe(0);
    expect(JSON.parse((await h.tree(h.project))[FLOOR] ?? '{}').entries).toEqual([]);
  });

  describe('usabl baseline through a link that stays inside', () => {
    const TARGET = 'work/notes.txt';
    const EMPTY_BEHIND_LINK =
      `usabl: refused: ${FLOOR} is a symbolic link to an empty file in this folder.\n` +
      'usabl baseline writes through a link only when the file there is already an evidence floor, so it wrote nothing.\n' +
      `replace ${FLOOR} with a real file, or remove the link, then run usabl baseline again.\n`;
    // A full baseline stops on its own when a file changes during a scan. A partial one goes on, so it
    // reaches the check at the write. test/baseline/linked-floor.test.ts covers that check for both.
    const CHANGED_DURING_SCANS = 3;
    const FULL = { name: 'baseline', args: ['baseline'] };
    const PARTIAL = { name: 'baseline --partial', args: ['baseline', '--partial'] };
    // What the two scans of a partial baseline print, one line for each screen.
    const PARTIAL_SCANS = [1, 2]
      .flatMap((scan) => [
        `usabl: scan ${scan} of 2, screen 1 of 2, home: 1 accessibility barrier observed (includes any recorded or waived)\n`,
        `usabl: scan ${scan} of 2, screen 2 of 2, gapped: not fully checked\n`,
      ])
      .join('');

    // A repository whose floor is a committed link to a file git ignores, made after the commit. With
    // --partial it has a second screen that reports a gap, so the partial floor is the one written.
    async function linked(contents: string, args: string[] = ['baseline']): Promise<void> {
      await repository(h.project, async () => {
        await h.put(h.project, { '.gitignore': '.usabl/\nwork/\n', ...withGap(args) });
        await h.link(FLOOR, TARGET);
      });
      await h.put(h.project, { [TARGET]: contents });
      state.scans = 0;
    }

    function withGap(args: string[]): Record<string, string> {
      if (!args.includes('--partial')) return {};
      const gapped = { id: 'gapped', url: 'http://127.0.0.1:5173/gapped', files: ['src/App.tsx'] };
      return { 'usabl.config.json': `${JSON.stringify({ ...config, surfaces: [...config.surfaces, gapped] }, null, 2)}\n` };
    }

    describe.each([FULL, PARTIAL])('usabl $name', ({ args }) => {
      it.each([
        ['an empty file', ''],
        ['a file of blank space', ' \n\t\n'],
      ])('refuses a link to %s before it scans', async (_what, contents) => {
        await linked(contents, args);
        const before = await h.tree(h.project);

        const { code, stdout, stderr } = await h.run(h.project, args);

        expect(await h.tree(h.project)).toEqual(before);
        expect(code).toBe(2);
        expect(stdout).toBe('');
        // The whole text, so it never names what the link leads to.
        expect(stderr).toBe(EMPTY_BEHIND_LINK);
        expect(state.scans).toBe(0);
      });

      it.each([
        ['became empty', '', 2],
        ['became a file of another kind', 'other text\n', 4],
      ])('writes nothing when the floor behind the link %s during the scans', async (_what, contents, exit) => {
        const floor = await realFloor();
        await linked(floor, args);
        state.duringScan = () => writeFile(join(h.project, TARGET), contents);

        const { code, stdout, stderr } = await h.run(h.project, args);

        expect(state.scans).toBeGreaterThan(0);
        expect((await h.tree(h.project))[TARGET]).toBe(contents);
        expect(code).toBe(args.includes('--partial') ? exit : CHANGED_DURING_SCANS);
        expect(stdout).toBe('');
        if (code === CHANGED_DURING_SCANS) expect(stderr).toContain('changed while usabl was checking them');
        // The whole text again: the line for each screen of both scans, then the refusal.
        else if (contents === '') expect(stderr).toBe(PARTIAL_SCANS + EMPTY_BEHIND_LINK);
        else expect(stderr).toContain(`refused: ${FLOOR} exists but cannot be read, because it is not valid JSON`);
      });

      it.each([
        ['an empty file', '', 2],
        ['a file of another kind', 'other text\n', 4],
      ])('writes nothing when a link to %s appears during the scans', async (_what, contents, exit) => {
        await repository(h.project, () => h.put(h.project, withGap(args)));
        await h.put(h.project, { [TARGET]: contents });
        state.duringScan = async () => {
          state.duringScan = null;
          await h.link(FLOOR, TARGET);
        };

        const { code } = await h.run(h.project, args);

        expect(state.scans).toBeGreaterThan(0);
        expect((await h.tree(h.project))[TARGET]).toBe(contents);
        expect(code).toBe(args.includes('--partial') ? exit : CHANGED_DURING_SCANS);
      });

      it('writes the floor over a real empty file', async () => {
        await repository(h.project, () => h.put(h.project, withGap(args)));
        await h.put(h.project, { [FLOOR]: '' });

        const { code, out } = await h.run(h.project, args);

        expect(code, out).toBe(0);
        expect(JSON.parse((await h.tree(h.project))[FLOOR] ?? '{}').entries).toHaveLength(1);
      });

      it('writes through a link to a floor with no entries', async () => {
        await linked('{"version":3,"entries":[]}\n', args);

        const { code, out } = await h.run(h.project, args);

        expect(code, out).toBe(0);
        const tree = await h.tree(h.project);
        expect(tree[FLOOR]).toBe(`-> ${TARGET}`);
        expect(JSON.parse(tree[TARGET] ?? '{}').entries).toHaveLength(1);
      });
    });

    it.each([
      ['a file of another kind', 'other text\n', 'it is not valid JSON'],
      ['an empty JSON object', '{}', 'it is not a valid evidence floor'],
      ['an empty JSON list', '[]', 'it is not a valid evidence floor'],
    ])('keeps the refusal for a link to %s', async (_what, contents, reason) => {
      await linked(contents);
      const before = await h.tree(h.project);

      const { code, stderr } = await h.run(h.project, ['baseline']);

      expect(await h.tree(h.project)).toEqual(before);
      expect(code).toBe(4);
      expect(stderr).toContain(`refused: ${FLOOR} exists but cannot be read, because ${reason}`);
      expect(stderr).not.toContain('symbolic link');
      expect(state.scans).toBe(0);
    });

    it.each([
      ['a real empty file', true],
      ['no file', false],
    ])('writes a real floor after the step it names, with %s in place of the link', async (_what, replaced) => {
      await linked('');
      expect((await h.run(h.project, ['baseline'])).code).toBe(2);
      await rm(join(h.project, FLOOR));
      if (replaced) await h.put(h.project, { [FLOOR]: '' });

      const { code, out } = await h.run(h.project, ['baseline']);

      expect(code, out).toBe(0);
      const tree = await h.tree(h.project);
      expect(JSON.parse(tree[FLOOR] ?? '{}').entries).toHaveLength(1);
      expect(tree[TARGET]).toBe('');
    });

    it('refuses a link to a folder before it scans', async () => {
      await linked('');
      await rm(join(h.project, FLOOR));
      await symlink('work', join(h.project, FLOOR));

      const { code, stderr } = await h.run(h.project, ['baseline']);

      expect(code).toBe(2);
      expect(stderr).toContain(`${FLOOR} is a symbolic link to a path in this folder that is not a file.`);
      expect(stderr).not.toContain('work');
      expect(state.scans).toBe(0);
    });

    it('writes nothing outside when a link that leads out appears during the scans', async () => {
      await repository(h.project, () => h.put(h.project, withGap(PARTIAL.args)));
      await h.put(h.outside, { 'notes.txt': '' });
      state.duringScan = async () => {
        state.duringScan = null;
        await h.link(FLOOR, join(h.outside, 'notes.txt'));
      };

      await expect(h.run(h.project, PARTIAL.args)).rejects.toThrow(`${FLOOR} leads out of the project folder`);

      expect(await h.tree(h.outside)).toEqual({ 'notes.txt': '' });
    });

    it.each([
      ['an empty file', '', 0],
      ['a file of blank space', '\n', 0],
      ['an empty JSON object', '{}', 4],
      ['an empty JSON list', '[]', 4],
    ])('usabl floor prune leaves %s behind a link as it was', async (_what, contents, exit) => {
      await linked(contents);
      const before = await h.tree(h.project);
      state.barrier = false;

      const { code } = await h.run(h.project, ['floor', 'prune', '--unconfirmed']);

      expect(await h.tree(h.project)).toEqual(before);
      expect(code).toBe(exit);
    });

    // usabl floor prune writes at the end of its scan, so the file can change after prune read it. The
    // floor holds a second entry on a screen this run does not scan, so prune has an entry to keep.
    describe('usabl floor prune asks again at the write', () => {
      const PRUNE = ['floor', 'prune', '--unconfirmed'];
      const RULE = 'usabl floor prune writes through a link only when the file there is already an evidence floor, so it wrote nothing.\n';
      const LINK_STEP = `replace ${FLOOR} with a real file, or remove the link, then run usabl floor prune again.\n`;
      const EMPTY = `usabl: refused: ${FLOOR} is a symbolic link to an empty file in this folder.\n${RULE}${LINK_STEP}`;
      const NO_FILE = `usabl: refused: ${FLOOR} is a symbolic link to a path in this folder that is not a file.\n${RULE}${LINK_STEP}`;
      const unreadable = (reason: string): string =>
        `usabl: refused: ${FLOOR} exists but cannot be read, because ${reason}.\n${RULE}` +
        `make the file a valid evidence floor, or replace ${FLOOR} with a real file that is one, then run usabl floor prune again.\n`;
      const NOT_JSON = unreadable('it is not valid JSON, which is what an unresolved merge conflict leaves behind');
      const NOT_A_FLOOR = unreadable(
        'it is not a valid evidence floor: an entry is malformed, two entries share one identity, or the counts are out of range',
      );

      async function twoEntries(): Promise<string> {
        const floor = JSON.parse(await realFloor()) as { entries: Array<Record<string, unknown>> };
        const kept = { ...floor.entries[0], screenId: 'other', elementKey: 'other|color-contrast|name:save' };
        return `${JSON.stringify({ ...floor, entries: [...floor.entries, kept] }, null, 2)}\n`;
      }

      function once(change: () => Promise<void>): void {
        state.barrier = false;
        state.scans = 0;
        state.duringScan = async () => {
          state.duringScan = null;
          await change();
        };
      }

      const CHANGES: Array<[string, string, number, string]> = [
        ['an empty file', '', 2, EMPTY],
        ['a file of blank space', ' \n', 2, EMPTY],
        ['a file of another kind', 'other text\n', 4, NOT_JSON],
        ['an empty JSON object', '{}', 4, NOT_A_FLOOR],
      ];

      it.each(CHANGES)('writes nothing when the floor behind the link becomes %s', async (_what, contents, exit, message) => {
        await linked(await twoEntries());
        once(() => writeFile(join(h.project, TARGET), contents));

        const { code, stdout, stderr } = await h.run(h.project, PRUNE);

        expect(state.scans).toBeGreaterThan(0);
        expect((await h.tree(h.project))[TARGET]).toBe(contents);
        expect({ code, stdout, stderr }).toEqual({ code: exit, stdout: '', stderr: message });
      });

      it.each(CHANGES)('writes nothing when a link to %s takes the place of the floor', async (_what, contents, exit, message) => {
        const floor = await twoEntries();
        await repository(h.project, () => h.put(h.project, { [FLOOR]: floor }));
        await h.put(h.project, { [TARGET]: contents });
        once(async () => {
          await rm(join(h.project, FLOOR));
          await h.link(FLOOR, TARGET);
        });

        const { code, stdout, stderr } = await h.run(h.project, PRUNE);

        expect(state.scans).toBeGreaterThan(0);
        expect((await h.tree(h.project))[TARGET]).toBe(contents);
        expect({ code, stdout, stderr }).toEqual({ code: exit, stdout: '', stderr: message });
      });

      it('writes nothing when the link leads to a folder', async () => {
        await linked(await twoEntries());
        once(async () => {
          await rm(join(h.project, FLOOR));
          await symlink('work', join(h.project, FLOOR));
        });

        const { code, stderr } = await h.run(h.project, PRUNE);

        expect(state.scans).toBeGreaterThan(0);
        expect({ code, stderr }).toEqual({ code: 2, stderr: NO_FILE });
      });

      it('writes through a link to a real floor, and keeps the entry it did not scan', async () => {
        await linked(await twoEntries());
        once(async () => {});

        const { code, out } = await h.run(h.project, PRUNE);

        expect(code, out).toBe(0);
        const tree = await h.tree(h.project);
        expect(tree[FLOOR]).toBe(`-> ${TARGET}`);
        expect((JSON.parse(tree[TARGET] ?? '{}') as { entries: Array<{ screenId: string }> }).entries.map((entry) => entry.screenId)).toEqual(['other']);
      });
    });
  });
});
