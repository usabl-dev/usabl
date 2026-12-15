/**
 * usabl follows a tsconfig extends chain the way TypeScript does, so the path aliases a screen
 * imports through are read from the same configs the compiler reads. A chain TypeScript reads
 * without error must give the same aliases, no gap, and no note.
 *
 * When usabl cannot follow part of a chain for a reason no committed file can fix, it checks every
 * screen and says why in a note: a target that does not exist, such as a config a framework writes
 * when it sets up, a package, a path outside the repository, or a chain longer than usabl reads.
 * Checking every screen leaves no screen out, so a wrong pass is not possible, and the run is not
 * blocked. A committed config TypeScript reports an error for, which the team can fix, is a gap.
 *
 * Every case uses one app. Home imports the card through the alias. Settings imports it by a
 * relative path. About does not import it. So a run that changes the card plans Home and Settings
 * when the alias is read, only Settings when it is not, and all three when usabl checks every
 * screen.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAppAliasConfig, loadBaseUrlDirs } from '../../src/coverage/alias-config.js';
import { computeCoverage } from '../../src/coverage/planner.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { run } from '../../src/run.js';
import type { FsGlob, UsablConfig } from '../../src/contracts/index.js';

const fsOf = (files: Record<string, string>) => makeFakeDeps({ files }).fs;

const config: UsablConfig = {
  appBaseUrl: 'http://localhost:3000',
  uiFileGlobs: ['src/**/*.tsx'],
  discovery: { routerFile: 'src/router.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};

const app: Record<string, string> = {
  'usabl.routes.json': JSON.stringify({
    routes: [
      { screenId: 'home', url: '/home', entryFile: 'src/Home.tsx' },
      { screenId: 'settings', url: '/settings', entryFile: 'src/Settings.tsx' },
      { screenId: 'about', url: '/about', entryFile: 'src/About.tsx' },
    ],
  }),
  'src/router.tsx': '',
  'src/Home.tsx': `import { Card } from '@/components/Card';`,
  'src/Settings.tsx': `import { Card } from './components/Card';`,
  'src/About.tsx': `export const About = 1;`,
  'src/components/Card.tsx': `export const Card = 1;`,
};

const EVERY_SCREEN = ['about', 'home', 'settings'];

function plannedScreens(coverage: Awaited<ReturnType<typeof computeCoverage>>): string[] {
  return [...coverage.affected, ...(coverage.additionalScreens ?? [])].map(screen => screen.screenId).sort();
}

const PATHS = JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } });
// A config that maps the alias somewhere that holds no card, so a run that reads it in place of
// the right one leaves Home out.
const WRONG_PATHS = JSON.stringify({ compilerOptions: { paths: { '@/*': ['./elsewhere/*'] } } });

async function coverageOf(files: Record<string, string>): Promise<Awaited<ReturnType<typeof computeCoverage>>> {
  return computeCoverage(fsOf({ ...app, ...files }), config, ['src/components/Card.tsx']);
}

const screens = (cov: Awaited<ReturnType<typeof computeCoverage>>): string[] =>
  cov.affected.map((screen) => screen.screenId).sort();

const gapRefs = (cov: Awaited<ReturnType<typeof computeCoverage>>): Array<[string, string]> =>
  cov.gaps.map((gap) => [gap.ref, gap.state]);

const noteRefs = (cov: Awaited<ReturnType<typeof computeCoverage>>): string[] => (cov.discoveryNotes ?? []).map((note) => note.ref);

async function verdictOf(files: Record<string, string>): Promise<Awaited<ReturnType<typeof run>>> {
  const all = { ...app, ...files, 'usabl.config.json': '{}' };
  return run(makeFakeDeps({ files: all, headContents: all }), config, { changedFiles: ['src/components/Card.tsx'] });
}

// Every surface cuts a gap reason or a note at 400 characters, so what to do must come first.
const SHOWN = 400;

describe('an extends usabl cannot follow checks every screen, with a note', () => {
  // A framework such as SvelteKit or Nuxt writes the base config when it sets up, and the CI check
  // never runs that step, so the target is missing there on every run.
  it('a relative extends whose file is missing', async () => {
    const cov = await coverageOf({ 'tsconfig.json': '{"extends":"./.svelte-kit/tsconfig.json"}' });
    expect(plannedScreens(cov)).toEqual(EVERY_SCREEN);
    expect(cov.gaps).toEqual([]);
    expect(noteRefs(cov)).toEqual(['tsconfig.json']);
    const reason = cov.discoveryNotes?.[0]?.reason ?? '';
    expect(reason).toMatch(/every screen/u);
    expect(reason).toMatch(/\.svelte-kit\/tsconfig\.json/u);
    expect(reason).not.toMatch(/TypeScript would report an error/u);
    // No .gitignore names the folder here, so the note does not say a setup step writes it.
    expect(reason).not.toMatch(/git ignores/u);
    expect(reason.slice(0, SHOWN)).toMatch(/checks every screen because it could not follow the extends in tsconfig\.json/u);
  });

  it('ends a run whose extends target is missing verified when every screen passes', async () => {
    const result = await verdictOf({ 'tsconfig.json': '{"extends":"./.svelte-kit/tsconfig.json"}' });
    expect(result.screens.map(screen => screen.screenId).sort()).toEqual(EVERY_SCREEN);
    expect(result.verdict).toBe('verified');
  });

  // TypeScript tries the name as written, then with .json added.
  it('a relative extends with no .json ending, when neither name exists', async () => {
    const cov = await coverageOf({ 'tsconfig.json': '{"extends":"./base"}' });
    expect(plannedScreens(cov)).toEqual(EVERY_SCREEN);
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes?.[0]?.reason).toMatch(/base\.json/u);
  });

  it('a missing target in a parent config, named by the parent', async () => {
    const cov = await coverageOf({
      'tsconfig.json': '{"extends":"./tsconfig.base.json"}',
      'tsconfig.base.json': '{"extends":"./.nuxt/tsconfig.json"}',
    });
    expect(plannedScreens(cov)).toEqual(EVERY_SCREEN);
    expect(cov.gaps).toEqual([]);
    expect(noteRefs(cov)).toEqual(['tsconfig.base.json']);
  });

  // The folder is one git ignores, so a setup step usually writes it.
  it('says a setup step usually writes a target in a folder git ignores', async () => {
    for (const ignore of ['.svelte-kit', '/.svelte-kit', '.svelte-kit/', '# build output\n/.svelte-kit/\n']) {
      const cov = await coverageOf({ '.gitignore': `node_modules\n${ignore}\n`, 'tsconfig.json': '{"extends":"./.svelte-kit/tsconfig.json"}' });
      expect(plannedScreens(cov), ignore).toEqual(EVERY_SCREEN);
      const reason = cov.discoveryNotes?.[0]?.reason ?? '';
      expect(reason.slice(0, SHOWN), ignore).toMatch(/git ignores \.svelte-kit/u);
      expect(reason.slice(0, SHOWN), ignore).toMatch(/setup step/u);
    }
  });

  // A package resolves through node_modules, which the CI check never installs and usabl does not
  // read, so its aliases are not known, installed or not.
  it('an extends to a package, installed or not', async () => {
    for (const files of [
      { 'tsconfig.json': '{"extends":"@vue/tsconfig/tsconfig.dom.json"}' },
      { 'tsconfig.json': '{"extends":"@acme/tsconfig/base.json"}', 'node_modules/@acme/tsconfig/base.json': PATHS },
      { 'tsconfig.json': '{"extends":"base.json"}', 'base.json': PATHS },
    ]) {
      const cov = await coverageOf(files);
      const name = JSON.parse(files['tsconfig.json']).extends as string;
      expect(plannedScreens(cov), name).toEqual(EVERY_SCREEN);
      expect(cov.gaps, name).toEqual([]);
      expect(noteRefs(cov), name).toEqual(['tsconfig.json']);
      expect(cov.discoveryNotes?.[0]?.reason.slice(0, SHOWN), name).toContain(name);
      expect(cov.discoveryNotes?.[0]?.reason.slice(0, SHOWN), name).toMatch(/package/u);
    }
  });

  // TypeScript reads paths from the 11th config with no error. usabl reads at most 10.
  it('the 11th config in a chain', async () => {
    const files: Record<string, string> = { 'tsconfig.json': '{"extends":"./c1.json"}', 'c10.json': PATHS };
    for (let index = 1; index < 10; index += 1) files[`c${index}.json`] = `{"extends":"./c${index + 1}.json"}`;
    const cov = await coverageOf(files);
    expect(plannedScreens(cov)).toEqual(EVERY_SCREEN);
    expect(cov.gaps).toEqual([]);
    expect(noteRefs(cov)).toEqual(['c9.json']);
    expect(cov.discoveryNotes?.[0]?.reason.slice(0, SHOWN)).toMatch(/c10\.json/u);
    expect(cov.discoveryNotes?.[0]?.reason.slice(0, SHOWN)).toMatch(/10 configs/u);
  });

  it('an extends outside the repository', async () => {
    for (const target of ['../shared/tsconfig.base.json', '/etc/tsconfig.base.json']) {
      const cov = await coverageOf({ 'tsconfig.json': JSON.stringify({ extends: target }) });
      expect(plannedScreens(cov), target).toEqual(EVERY_SCREEN);
      expect(cov.gaps, target).toEqual([]);
      expect(noteRefs(cov), target).toEqual(['tsconfig.json']);
      expect(cov.discoveryNotes?.[0]?.reason.slice(0, SHOWN), target).toContain(target);
    }
  });

  it('plans every screen in a run that ends verified, for each kind', async () => {
    for (const tsconfig of ['{"extends":"@vue/tsconfig/tsconfig.dom.json"}', '{"extends":"../shared/tsconfig.base.json"}']) {
      const result = await verdictOf({ 'tsconfig.json': tsconfig });
      expect(result.screens.map(screen => screen.screenId).sort(), tsconfig).toEqual(EVERY_SCREEN);
      expect(result.verdict, tsconfig).toBe('verified');
      expect(result.coverage.discoveryNotes?.map((note) => note.ref), tsconfig).toEqual(['tsconfig.json']);
    }
  });

  // A dependency change checks every screen anyway, so the note says no screen was left out.
  it('stays a note when the run changes no UI file', async () => {
    const files = { ...app, 'tsconfig.json': '{"extends":"./.svelte-kit/tsconfig.json"}', 'package.json': '{"name":"app","dependencies":{"react":"18.3.1"}}' };
    const cov = await computeCoverage(
      fsOf({ ...files, 'package-lock.json': '{"lockfileVersion":3}' }),
      config,
      ['package-lock.json'],
      undefined,
      async (file) => ({ ...files, 'package-lock.json': '{"lockfileVersion":2}' } as Record<string, string>)[file] ?? null,
    );
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes?.map((note) => note.ref)).toEqual(['tsconfig.json']);
    expect(cov.discoveryNotes?.[0]?.reason).toMatch(/no screen was left out/u);
  });

  // A pull request can list many names in an extends. usabl reads a fixed number of them in one
  // chain, follows none of the rest, and names only a few in the note.
  it('bounds the reads and the note for a list of many names', async () => {
    const names = Array.from({ length: 20_000 }, (_, index) => `./missing/n${index}.json`);
    const files = fsOf({ ...app, 'tsconfig.json': JSON.stringify({ extends: names }) });
    let reads = 0;
    const fs: FsGlob = {
      glob: (patterns) => files.glob(patterns),
      readFile: (file) => {
        if (file.startsWith('missing/')) reads += 1;
        return files.readFile(file);
      },
    };
    const cov = await computeCoverage(fs, config, ['src/components/Card.tsx']);
    expect(plannedScreens(cov)).toEqual(EVERY_SCREEN);
    expect(cov.gaps).toEqual([]);
    expect(reads).toBeLessThanOrEqual(100);
    expect(noteRefs(cov)).toEqual(['tsconfig.json']);
    const reason = cov.discoveryNotes?.[0]?.reason ?? '';
    expect(reason.length).toBeLessThan(1000);
    expect(reason.match(/missing\/n\d+\.json/gu)?.length ?? 0).toBeLessThanOrEqual(3);
    expect(reason).toMatch(/more/u);
  });

  // Whether git ignores a folder of a missing target only changes what the note says, so usabl
  // looks at a fixed number of folders from the root, however deep the path is.
  it('bounds the .gitignore reads for a missing target many folders deep', async () => {
    const files = fsOf({ ...app, 'tsconfig.json': JSON.stringify({ extends: `./${'a/'.repeat(2_000)}base.json` }) });
    let reads = 0;
    const fs: FsGlob = {
      glob: (patterns) => files.glob(patterns),
      readFile: (file) => {
        if (file.endsWith('.gitignore')) reads += 1;
        return files.readFile(file);
      },
    };
    const cov = await computeCoverage(fs, config, ['src/components/Card.tsx']);
    expect(plannedScreens(cov)).toEqual(EVERY_SCREEN);
    expect(reads).toBeLessThanOrEqual(16);
    expect(cov.discoveryNotes?.[0]?.reason.length ?? 0).toBeLessThan(1000);
  });
});

describe('a committed config TypeScript reports an error for is a gap', () => {
  it('says what to do first, so it shows where the reason is cut', async () => {
    for (const files of [
      { 'tsconfig.json': '{"compilerOptions":' },
      { 'tsconfig.json': '{"extends":"./a.json"}', 'a.json': '{"extends":"./tsconfig.json"}' },
      { 'tsconfig.json': '{"extends":5}' },
    ]) {
      const cov = await coverageOf(files);
      const gap = cov.gaps.find((entry) => entry.state === 'not-covered');
      expect(gap?.reason.slice(0, SHOWN), JSON.stringify(files)).toMatch(/^Fix (the error|the extends) in [^ ]+, then run usabl again\./u);
    }
  });

  // TypeScript reports error 18000 for a cycle. It still reads the paths, and so does usabl, so
  // Home is in the plan, but the chain is one TypeScript reports, so the run is not verified.
  it('an extends cycle', async () => {
    const cov = await coverageOf({
      'tsconfig.json': '{"extends":"./a.json"}',
      'a.json': `{"extends":"./tsconfig.json",${PATHS.slice(1)}`,
    });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(gapRefs(cov)).toEqual([['a.json', 'not-covered']]);
    expect(cov.gaps[0]?.reason).toMatch(/comes back to tsconfig\.json/u);
    expect(cov.discoveryNotes).toBeUndefined();
  });

  it('a config that extends itself', async () => {
    const cov = await coverageOf({ 'tsconfig.json': `{"extends":"./tsconfig.json",${PATHS.slice(1)}` });
    expect(gapRefs(cov)).toEqual([['tsconfig.json', 'not-covered']]);
  });

  // TypeScript reports error 5092: the root of a tsconfig must be an object.
  it('a config whose root is an array', async () => {
    const top = await coverageOf({ 'tsconfig.json': '[]' });
    expect(gapRefs(top)).toEqual([['tsconfig.json', 'not-covered']]);
    expect(top.gaps[0]?.reason).toMatch(/could not read tsconfig\.json/u);
    const parent = await coverageOf({ 'tsconfig.json': '{"extends":"./base.json"}', 'base.json': '[]' });
    expect(gapRefs(parent)).toEqual([['base.json', 'not-covered']]);
  });

  // TypeScript reports error 5024 for an extends that is not a string or a list, and for a list
  // entry that is not a string, and error 18051 for an empty string. It still reads the config's
  // own paths.
  it('an extends TypeScript rejects for its type, or an empty one', async () => {
    for (const extendsValue of ['5', 'null', 'true', '{}', '[5]', '[null]', '""', '[""]', '["./b.json", 5]']) {
      const cov = await coverageOf({
        'tsconfig.json': `{"extends":${extendsValue},${PATHS.slice(1)}`,
        'b.json': '{}',
      });
      expect(screens(cov), extendsValue).toEqual(['home', 'settings']);
      expect(gapRefs(cov), extendsValue).toEqual([['tsconfig.json', 'not-covered']]);
    }
  });

  // A dependency change checks every screen, so the run keeps a note, as it does for a config that
  // does not parse.
  it('stays a note when the run changes no UI file', async () => {
    const files = { ...app, 'tsconfig.json': '{"extends":["./a.json",5]}', 'a.json': '{}', 'package.json': '{"name":"app","dependencies":{"react":"18.3.1"}}' };
    const cov = await computeCoverage(
      fsOf({ ...files, 'package-lock.json': '{"lockfileVersion":3}' }),
      config,
      ['package-lock.json'],
      undefined,
      async (file) => ({ ...files, 'package-lock.json': '{"lockfileVersion":2}' } as Record<string, string>)[file] ?? null,
    );
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes?.map((note) => note.ref)).toEqual(['tsconfig.json']);
    expect(cov.discoveryNotes?.[0]?.reason).toMatch(/no screen was left out/u);
  });
});

// A name usabl cannot open as a file: a link that loops, a link to a device, or a name with a NUL
// character. Each is in the committed tree, TypeScript reports error 6053 for it, and the team can
// fix it, so it is a gap. These cases use a real folder and the real file reader.
describe('an extends name usabl cannot open as a file', { timeout: 30_000 }, () => {
  let root = '';

  afterEach(async () => {
    if (root !== '') await rm(root, { recursive: true, force: true });
  });

  async function coverageIn(setup: (dir: string) => Promise<void>): Promise<Awaited<ReturnType<typeof computeCoverage>>> {
    root = await mkdtemp(join(tmpdir(), 'usabl-tsconfig-open-'));
    for (const [file, text] of Object.entries(app)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text);
    }
    await setup(root);
    return computeCoverage(makeFsGlob({ cwd: root }), config, ['src/components/Card.tsx']);
  }

  const cases: Array<[string, (dir: string) => Promise<void>]> = [
    ['./base, a link to itself', async (dir) => {
      await writeFile(join(dir, 'tsconfig.json'), '{"extends":"./base"}');
      await symlink('base', join(dir, 'base'));
    }],
    ['./base.json, a link to itself', async (dir) => {
      await writeFile(join(dir, 'tsconfig.json'), '{"extends":"./base.json"}');
      await symlink('base.json', join(dir, 'base.json'));
    }],
    ['./base, a link to a device', async (dir) => {
      await writeFile(join(dir, 'tsconfig.json'), '{"extends":"./base"}');
      await symlink('/dev/zero', join(dir, 'base'));
    }],
    ['a name with a NUL character', async (dir) => {
      await writeFile(join(dir, 'tsconfig.json'), '{"extends":"./a\\u0000b"}');
    }],
  ];

  for (const [name, setup] of cases) {
    it(`${name} is a gap, and the run does not stop`, async () => {
      const cov = await coverageIn(setup);
      expect(gapRefs(cov)).toEqual([['tsconfig.json', 'not-covered']]);
      expect(cov.gaps[0]?.reason.slice(0, SHOWN)).toMatch(/^Fix the extends in tsconfig\.json, then run usabl again\./u);
      expect(cov.gaps[0]?.reason).toMatch(/cannot open/u);
      expect(cov.gaps[0]?.reason).not.toContain('\u0000');
    });
  }

  // TypeScript tries base, finds no file it can read there, and reads base.json.
  it('reads base.json when base is a link to itself', async () => {
    const cov = await coverageIn(async (dir) => {
      await writeFile(join(dir, 'tsconfig.json'), '{"extends":"./base"}');
      await writeFile(join(dir, 'base.json'), PATHS);
      await symlink('base', join(dir, 'base'));
    });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes).toBeUndefined();
  });

  // A top config is read with the same guard as an extends target. One usabl cannot open as a file
  // is a gap that names it, the run goes on, and the aliases of the other configs are still read.
  it('a tsconfig.json that is a link to itself is a gap, and the run does not stop', async () => {
    const cov = await coverageIn(async (dir) => {
      await symlink('tsconfig.json', join(dir, 'tsconfig.json'));
    });
    expect(gapRefs(cov)).toEqual([['tsconfig.json', 'not-covered']]);
    expect(cov.gaps[0]?.reason.slice(0, SHOWN)).toMatch(/^Fix tsconfig\.json, then run usabl again\./u);
    expect(cov.gaps[0]?.reason).toMatch(/cannot open tsconfig\.json as a file/u);
  });

  it('a tsconfig.app.json that is a link to a device is a gap, and the run does not stop', async () => {
    const cov = await coverageIn(async (dir) => {
      await writeFile(join(dir, 'tsconfig.json'), PATHS);
      await symlink('/dev/zero', join(dir, 'tsconfig.app.json'));
    });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(gapRefs(cov)).toEqual([['tsconfig.app.json', 'not-covered']]);
    expect(cov.gaps[0]?.reason.slice(0, SHOWN)).toMatch(/^Fix tsconfig\.app\.json, then run usabl again\./u);
    expect(cov.gaps[0]?.reason).toMatch(/cannot open tsconfig\.app\.json as a file/u);
  });

  // A run with no changed UI file checks every screen for a dependency change, so the config is a
  // note there, as a config that does not parse is.
  it('a top config usabl cannot open is a note when the run changes no UI file', async () => {
    root = await mkdtemp(join(tmpdir(), 'usabl-tsconfig-open-'));
    const files = { ...app, 'package.json': '{"name":"app","dependencies":{"react":"18.3.1"}}', 'package-lock.json': '{"lockfileVersion":3}' };
    for (const [file, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text);
    }
    await symlink('tsconfig.json', join(root, 'tsconfig.json'));
    const cov = await computeCoverage(
      makeFsGlob({ cwd: root }),
      config,
      ['package-lock.json'],
      undefined,
      async (file) => ({ ...files, 'package-lock.json': '{"lockfileVersion":2}' } as Record<string, string>)[file] ?? null,
    );
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes?.map((note) => note.ref)).toEqual(['tsconfig.json']);
    expect(cov.discoveryNotes?.[0]?.reason).toMatch(/no screen was left out/u);
  });

  // The folder of an app's config is found by looking for its configs, and that look uses the
  // same guard, so the read of the config then names it.
  it('a config in an app folder that is a link to itself is a gap', async () => {
    root = await mkdtemp(join(tmpdir(), 'usabl-tsconfig-open-'));
    await mkdir(join(root, 'apps/web/src'), { recursive: true });
    await writeFile(join(root, 'apps/web/src/router.tsx'), '');
    await symlink('tsconfig.json', join(root, 'apps/web/tsconfig.json'));
    const fs = makeFsGlob({ cwd: root });
    const aliases = await loadAppAliasConfig(fs, 'apps/web/src/router.tsx');
    expect(aliases.unreadable).toEqual(['apps/web/tsconfig.json']);
    expect(await loadBaseUrlDirs(fs, 'apps/web/src/router.tsx')).toEqual([]);
  });

  // Test-file placement reads the baseUrl of the same configs, with the same guard.
  it('reads no baseUrl from a top config usabl cannot open, and does not stop', async () => {
    root = await mkdtemp(join(tmpdir(), 'usabl-tsconfig-open-'));
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/router.tsx'), '');
    await writeFile(join(root, 'jsconfig.json'), '{"compilerOptions":{"baseUrl":"src"}}');
    await symlink('/dev/zero', join(root, 'tsconfig.json'));
    expect(await loadBaseUrlDirs(makeFsGlob({ cwd: root }), 'src/router.tsx')).toEqual(['src']);
  });
});

// Hand-written apps in the shape SvelteKit 2 and Nuxt 3 write them. Each tsconfig extends a config
// the framework writes into a folder git ignores. The CI check never runs that step, so there the
// file is missing on every run. A pull request then plans every screen, is not blocked, and says
// why. With the file there, it plans only the screens the change reaches.
describe('a SvelteKit or Nuxt app whose base config the framework writes', () => {
  const ROUTES = (home: string, settings: string, about: string): string =>
    JSON.stringify({
      routes: [
        { screenId: 'home', url: '/', entryFile: home },
        { screenId: 'settings', url: '/settings', entryFile: settings },
        { screenId: 'about', url: '/about', entryFile: about },
      ],
    });

  const sveltekitConfig: UsablConfig = {
    appBaseUrl: 'http://localhost:5173',
    uiFileGlobs: ['src/**/*.svelte'],
    discovery: { routerFile: 'src/routes/+layout.svelte', wideBlastGlobs: [] },
    surfaces: [],
    guardedPaths: ['usabl.config.json'],
  };
  const sveltekit: Record<string, string> = {
    '.gitignore': 'node_modules\n\n# Output\n.output\n/.svelte-kit\n/build\n',
    'package.json': JSON.stringify({
      name: 'sk-app',
      private: true,
      type: 'module',
      scripts: { dev: 'vite dev', build: 'vite build', prepare: 'svelte-kit sync || echo ""' },
      devDependencies: { '@sveltejs/kit': '^2.0.0', svelte: '^5.0.0', typescript: '^5.0.0', vite: '^6.0.0' },
    }),
    'svelte.config.js': "import adapter from '@sveltejs/adapter-static';\nexport default { kit: { adapter: adapter() } };\n",
    'vite.config.ts': "import { sveltekit } from '@sveltejs/kit/vite';\nimport { defineConfig } from 'vite';\nexport default defineConfig({ plugins: [sveltekit()] });\n",
    'tsconfig.json':
      '{\n\t"extends": "./.svelte-kit/tsconfig.json",\n\t"compilerOptions": {\n\t\t"allowJs": true,\n\t\t"strict": true,\n\t\t"moduleResolution": "bundler"\n\t}\n\t// Path aliases are handled by svelte.config.js\n}\n',
    'usabl.routes.json': ROUTES('src/routes/+page.svelte', 'src/routes/settings/+page.svelte', 'src/routes/about/+page.svelte'),
    'src/routes/+layout.svelte': '<script lang="ts">let { children } = $props();</script>\n{@render children()}\n',
    'src/routes/+page.svelte': "<script lang=\"ts\">import Card from '$lib/Card.svelte';</script>\n<Card />\n",
    'src/routes/settings/+page.svelte': "<script lang=\"ts\">import Card from '../../lib/Card.svelte';</script>\n<Card />\n",
    'src/routes/about/+page.svelte': '<h1>About</h1>\n',
    'src/lib/Card.svelte': '<div>card</div>\n',
  };
  const sveltekitGenerated = {
    '.svelte-kit/tsconfig.json': JSON.stringify({
      compilerOptions: { paths: { $lib: ['../src/lib'], '$lib/*': ['../src/lib/*'] }, rootDirs: ['..', './types'], noEmit: true },
      include: ['ambient.d.ts', '../src/**/*.ts', '../src/**/*.svelte'],
    }),
  };

  const nuxtConfig: UsablConfig = {
    appBaseUrl: 'http://localhost:3000',
    uiFileGlobs: ['pages/**/*.vue', 'components/**/*.vue', 'app.vue'],
    discovery: { routerFile: 'app.vue', wideBlastGlobs: [] },
    surfaces: [],
    guardedPaths: ['usabl.config.json'],
  };
  const nuxt: Record<string, string> = {
    '.gitignore': '# Nuxt dev/build outputs\n.output\n.data\n.nuxt\n.nitro\n.cache\ndist\n\nnode_modules\n',
    'package.json': JSON.stringify({
      name: 'nuxt-app',
      private: true,
      type: 'module',
      scripts: { build: 'nuxt build', dev: 'nuxt dev', postinstall: 'nuxt prepare' },
      dependencies: { nuxt: '^3.13.0', vue: 'latest', 'vue-router': 'latest' },
    }),
    'nuxt.config.ts': "export default defineNuxtConfig({ compatibilityDate: '2024-11-01' })\n",
    'tsconfig.json': '{\n  // https://nuxt.com/docs/guide/concepts/typescript\n  "extends": "./.nuxt/tsconfig.json"\n}\n',
    'usabl.routes.json': ROUTES('pages/index.vue', 'pages/settings.vue', 'pages/about.vue'),
    'app.vue': '<template><NuxtPage /></template>\n',
    'pages/index.vue': "<script setup lang=\"ts\">import Card from '~/components/Card.vue'</script>\n<template><Card /></template>\n",
    'pages/settings.vue': "<script setup lang=\"ts\">import Card from '../components/Card.vue'</script>\n<template><Card /></template>\n",
    'pages/about.vue': '<template><h1>About</h1></template>\n',
    'components/Card.vue': '<template><div>card</div></template>\n',
  };
  const nuxtGenerated = {
    '.nuxt/tsconfig.json': JSON.stringify({
      compilerOptions: { paths: { '~': ['..'], '~/*': ['../*'], '@': ['..'], '@/*': ['../*'], '#build': ['./'], '#build/*': ['./*'] }, strict: true, noEmit: true },
      include: ['./nuxt.d.ts', '../**/*'],
    }),
  };

  async function verdictIn(appConfig: UsablConfig, files: Record<string, string>, changed: string): Promise<Awaited<ReturnType<typeof run>>> {
    const all = { ...files, 'usabl.config.json': '{}' };
    return run(makeFakeDeps({ files: all, headContents: all }), appConfig, { changedFiles: [changed] });
  }

  const planned = (result: Awaited<ReturnType<typeof run>>): string[] => result.coverage.affected.map((screen) => screen.screenId).sort();

  it('SvelteKit, no generated folder: a change to one page plans every screen and ends verified', async () => {
    const result = await verdictIn(sveltekitConfig, sveltekit, 'src/routes/settings/+page.svelte');
    expect(result.screens.map(screen => screen.screenId).sort()).toEqual(EVERY_SCREEN);
    expect(result.verdict).toBe('verified');
    expect(result.coverage.gaps).toEqual([]);
    expect(result.coverage.discoveryNotes?.map((note) => note.ref)).toEqual(['tsconfig.json']);
    const reason = result.coverage.discoveryNotes?.[0]?.reason.slice(0, SHOWN) ?? '';
    expect(reason).toMatch(/every screen/u);
    expect(reason).toMatch(/\.svelte-kit\/tsconfig\.json/u);
    expect(reason).toMatch(/git ignores \.svelte-kit/u);
  });

  it('SvelteKit, generated file there: the same change plans only the screen it reaches', async () => {
    const result = await verdictIn(sveltekitConfig, { ...sveltekit, ...sveltekitGenerated }, 'src/routes/settings/+page.svelte');
    expect(planned(result)).toEqual(['settings']);
    expect(result.verdict).toBe('verified');
    expect(result.coverage.discoveryNotes).toBeUndefined();
  });

  it('Nuxt, no generated folder: a change to one page plans every screen and ends verified', async () => {
    const result = await verdictIn(nuxtConfig, nuxt, 'pages/settings.vue');
    expect(result.screens.map(screen => screen.screenId).sort()).toEqual(EVERY_SCREEN);
    expect(result.verdict).toBe('verified');
    expect(result.coverage.gaps).toEqual([]);
    expect(result.coverage.discoveryNotes?.map((note) => note.ref)).toEqual(['tsconfig.json']);
    const reason = result.coverage.discoveryNotes?.[0]?.reason.slice(0, SHOWN) ?? '';
    expect(reason).toMatch(/\.nuxt\/tsconfig\.json/u);
    expect(reason).toMatch(/git ignores \.nuxt/u);
  });

  it('Nuxt, generated file there: the same change plans only the screen it reaches', async () => {
    const result = await verdictIn(nuxtConfig, { ...nuxt, ...nuxtGenerated }, 'pages/settings.vue');
    expect(planned(result)).toEqual(['settings']);
    expect(result.verdict).toBe('verified');
    expect(result.coverage.discoveryNotes).toBeUndefined();
  });

  // Home reaches the card only through ~/, which the generated config sets. Without it, a narrow
  // plan would leave Home out. Every screen is checked instead.
  it('Nuxt, a change to a component Home reaches only through an alias', async () => {
    const absent = await verdictIn(nuxtConfig, nuxt, 'components/Card.vue');
    expect(absent.screens.map(screen => screen.screenId).sort()).toEqual(EVERY_SCREEN);
    expect(absent.verdict).toBe('verified');
    const present = await verdictIn(nuxtConfig, { ...nuxt, ...nuxtGenerated }, 'components/Card.vue');
    expect(planned(present)).toEqual(['home', 'settings']);
    expect(present.verdict).toBe('verified');
  });
});

describe('an extends chain TypeScript reads is followed, with no gap', () => {
  // TypeScript tries the name as written first, then with .json added.
  it('a target named base, with no extension', async () => {
    const cov = await coverageOf({ 'tsconfig.json': '{"extends":"./base"}', base: PATHS });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });

  it('./base meaning base.json', async () => {
    const cov = await coverageOf({ 'tsconfig.json': '{"extends":"./base"}', 'base.json': PATHS });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });

  it('base before base.json when both exist', async () => {
    const cov = await coverageOf({ 'tsconfig.json': '{"extends":"./base"}', base: PATHS, 'base.json': WRONG_PATHS });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });

  it('base.json when base is a folder', async () => {
    const cov = await coverageOf({ 'tsconfig.json': '{"extends":"./base"}', 'base/notes.txt': '', 'base.json': PATHS });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });

  // TypeScript turns each backslash into a slash before it reads the path.
  it('a relative path written with backslashes', async () => {
    const cov = await coverageOf({ 'tsconfig.json': '{"extends":".\\\\base.json"}', 'base.json': PATHS });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });

  // Two configs that extend the same base are not a cycle, to TypeScript or to usabl.
  it('two parents that extend the same base', async () => {
    const cov = await coverageOf({
      'tsconfig.json': '{"extends":["./b.json","./c.json"]}',
      'b.json': '{"extends":"./d.json"}',
      'c.json': '{"extends":"./d.json"}',
      'd.json': PATHS,
    });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });

  it('an empty extends list', async () => {
    const cov = await coverageOf({ 'tsconfig.json': `{"extends":[],${PATHS.slice(1)}` });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });

  // A top-level config that does not exist, such as a missing tsconfig.app.json, is not an error.
  it('gives no gap for a top-level config that does not exist', async () => {
    const cov = await coverageOf({ 'tsconfig.json': PATHS });
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes).toBeUndefined();
  });

  // Ten configs in one chain is the most usabl reads, and the tenth is read.
  it('a chain of ten configs', async () => {
    const files: Record<string, string> = { 'tsconfig.json': '{"extends":"./c1.json"}', 'c9.json': PATHS };
    for (let index = 1; index < 9; index += 1) files[`c${index}.json`] = `{"extends":"./c${index + 1}.json"}`;
    const cov = await coverageOf(files);
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes).toBeUndefined();
  });
});

describe('${configDir} in a shared base config', () => {
  const BASE = '{"compilerOptions":{"paths":{"@/*":["${configDir}/src/*"]}}}';

  // TypeScript 5.5 and later replace ${configDir} with the folder of the config it compiles, also
  // when a base config sets it.
  it('maps the alias from the folder of the config usabl started from', async () => {
    const cov = await coverageOf({ 'tsconfig.json': '{"extends":"./tsconfig.base.json"}', 'tsconfig.base.json': BASE });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });

  it('follows the alias in a run that ends verified', async () => {
    const result = await verdictOf({ 'tsconfig.json': '{"extends":"./tsconfig.base.json"}', 'tsconfig.base.json': BASE });
    expect(result.coverage.affected.map((screen) => screen.screenId).sort()).toEqual(['home', 'settings']);
    expect(result.verdict).toBe('verified');
  });

  it('maps an app below the root to its own folder', async () => {
    const fs = fsOf({
      'tsconfig.base.json': BASE,
      'apps/web/tsconfig.json': '{"extends":"../../tsconfig.base.json"}',
      'apps/web/src/router.tsx': '',
    });
    const aliases = await loadAppAliasConfig(fs, 'apps/web/src/router.tsx');
    expect(aliases.mappings).toEqual([{ prefix: '@/', target: 'apps/web/src/' }]);
    expect(aliases.unreadable).toBeUndefined();
  });

  it('reads ${configDir} in a baseUrl, and in a path that names one file', async () => {
    const fs = fsOf({
      'tsconfig.base.json': '{"compilerOptions":{"baseUrl":"${configDir}/src","paths":{"@/*":["./*"],"@/theme":["${configDir}/styles/theme.ts"]}}}',
      'apps/web/tsconfig.json': '{"extends":"../../tsconfig.base.json"}',
      'apps/web/src/router.tsx': '',
    });
    const aliases = await loadAppAliasConfig(fs, 'apps/web/src/router.tsx');
    expect(aliases.mappings).toEqual([
      { prefix: '@/theme/', target: 'apps/web/styles/theme.ts', exact: true },
      { prefix: '@/', target: 'apps/web/src/' },
    ]);
    expect(await loadBaseUrlDirs(fs, 'apps/web/src/router.tsx')).toEqual(['apps/web/src']);
  });

  // TypeScript replaces the name only at the start of a path, and only in this spelling.
  it('leaves ${configDir} that is not at the start, or spelled another way, as a folder name', async () => {
    const fs = fsOf({ 'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./${configDir}/src/*"],"~/*":["${CONFIGDIR}/src/*"]}}}', 'src/router.tsx': '' });
    const aliases = await loadAppAliasConfig(fs, 'src/router.tsx');
    expect(aliases.mappings).toEqual([
      { prefix: '@/', target: '${configDir}/src/' },
      { prefix: '~/', target: '${CONFIGDIR}/src/' },
    ]);
  });
});

// TypeScript decodes a tsconfig that starts with a UTF-16 byte order mark as UTF-16. Windows
// PowerShell 5 writes files this way. These cases use a real folder and the real file reader.
describe('a UTF-16 tsconfig', { timeout: 30_000 }, () => {
  let root = '';

  afterEach(async () => {
    if (root !== '') await rm(root, { recursive: true, force: true });
  });

  async function coverageWith(tsconfig: Buffer): Promise<Awaited<ReturnType<typeof computeCoverage>>> {
    root = await mkdtemp(join(tmpdir(), 'usabl-tsconfig-utf16-'));
    for (const [file, text] of Object.entries(app)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text);
    }
    await writeFile(join(root, 'tsconfig.json'), tsconfig);
    return computeCoverage(makeFsGlob({ cwd: root }), config, ['src/components/Card.tsx']);
  }

  it('little endian', async () => {
    const cov = await coverageWith(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(PATHS, 'utf16le')]));
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });

  it('big endian', async () => {
    const cov = await coverageWith(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(PATHS, 'utf16le').swap16()]));
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });

  it('UTF-8 with a byte order mark, as before', async () => {
    const cov = await coverageWith(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(PATHS, 'utf8')]));
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });
});
