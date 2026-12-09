/**
 * usabl follows a tsconfig extends chain the way TypeScript does, so the path aliases a screen
 * imports through are read from the same configs the compiler reads. A chain TypeScript reads
 * without error must give the same aliases and no gap. A chain TypeScript reports an error for
 * must give a gap: usabl may then miss an alias, and a screen that reaches a changed file only
 * through it would drop out of the plan while the result reads as verified.
 *
 * Every case uses one app. Home imports the card through the alias. Settings imports it by a
 * relative path. So a run that changes the card plans both screens when the alias is read, and
 * only Settings when it is not.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAppAliasConfig, loadBaseUrlDirs } from '../../src/coverage/alias-config.js';
import { computeCoverage } from '../../src/coverage/planner.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { run } from '../../src/run.js';
import type { UsablConfig } from '../../src/contracts/index.js';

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
    ],
  }),
  'src/router.tsx': '',
  'src/Home.tsx': `import { Card } from '@/components/Card';`,
  'src/Settings.tsx': `import { Card } from './components/Card';`,
  'src/components/Card.tsx': `export const Card = 1;`,
};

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

async function verdictOf(files: Record<string, string>): Promise<Awaited<ReturnType<typeof run>>> {
  const all = { ...app, ...files, 'usabl.config.json': '{}' };
  return run(makeFakeDeps({ files: all, headContents: all }), config, { changedFiles: ['src/components/Card.tsx'] });
}

describe('an extends chain TypeScript cannot read is a gap', () => {
  // A framework such as SvelteKit or Nuxt writes the base config when it builds, so a run before
  // that step finds the extends target missing. TypeScript reports error 5083 for it.
  it('a relative extends whose file is missing', async () => {
    const cov = await coverageOf({ 'tsconfig.json': '{"extends":"./.svelte-kit/tsconfig.json"}' });
    expect(screens(cov)).toEqual(['settings']);
    expect(gapRefs(cov)).toEqual([['tsconfig.json', 'not-covered']]);
    expect(cov.gaps[0]?.reason).toMatch(/could not follow the extends in tsconfig\.json/u);
    expect(cov.gaps[0]?.reason).toMatch(/\.svelte-kit\/tsconfig\.json/u);
    expect(cov.gaps[0]?.reason).toMatch(/TypeScript would report an error/u);
    expect(cov.discoveryNotes).toBeUndefined();
  });

  it('ends a run whose extends target is missing not covered, never verified', async () => {
    const result = await verdictOf({ 'tsconfig.json': '{"extends":"./.svelte-kit/tsconfig.json"}' });
    expect(result.coverage.affected.map((screen) => screen.screenId)).toEqual(['settings']);
    expect(result.verdict).toBe('not_covered');
  });

  // TypeScript tries the name as written, then with .json added, and reports error 6053 when
  // neither exists.
  it('a relative extends with no .json ending, when neither name exists', async () => {
    const cov = await coverageOf({ 'tsconfig.json': '{"extends":"./base"}' });
    expect(gapRefs(cov)).toEqual([['tsconfig.json', 'not-covered']]);
    expect(cov.gaps[0]?.reason).toMatch(/base\.json/u);
  });

  it('a missing target in a parent config, named by the parent', async () => {
    const cov = await coverageOf({
      'tsconfig.json': '{"extends":"./tsconfig.base.json"}',
      'tsconfig.base.json': '{"extends":"./.nuxt/tsconfig.json"}',
    });
    expect(gapRefs(cov)).toEqual([['tsconfig.base.json', 'not-covered']]);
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
  });
});

// An extends to a package is read through node_modules, which usabl does not follow yet. It stays
// as it was: no aliases read from it and no gap, whether the package is installed or not.
describe('an extends to a package is left as it was', () => {
  it('gives no gap and reads no aliases from the package', async () => {
    for (const files of [
      { 'tsconfig.json': '{"extends":"@vue/tsconfig/tsconfig.dom.json"}' },
      {
        'tsconfig.json': '{"extends":"@acme/tsconfig/base.json"}',
        'node_modules/@acme/tsconfig/base.json': PATHS,
      },
    ]) {
      const cov = await coverageOf(files);
      expect(screens(cov)).toEqual(['settings']);
      expect(cov.gaps).toEqual([]);
    }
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
