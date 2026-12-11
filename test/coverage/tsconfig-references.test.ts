/**
 * usabl finds the configs of a folder as TypeScript finds them. jsconfig.json is read in a folder
 * with no tsconfig.json. Each entry of a config's references, a config file or a folder that holds
 * tsconfig.json, is read as one more config, with the same findings as a tsconfig.json: an error
 * the team can fix is a gap, and a config usabl cannot follow for a reason no committed file can
 * fix, such as one a framework writes when it sets up, makes a run that changes a UI file check
 * every screen, with a note that names it.
 *
 * Each app has three screens. Home imports the card through an alias. Settings imports it by a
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
import { formatSummary } from '../../src/output/summary.js';
import { run } from '../../src/run.js';
import { scrubPublishedResult, scrubResult } from '../../src/surfaces/scrub.js';
import type { FsGlob, UsablConfig } from '../../src/contracts/index.js';

type Coverage = Awaited<ReturnType<typeof computeCoverage>>;

const fsOf = (files: Record<string, string>) => makeFakeDeps({ files }).fs;

const EVERY_SCREEN = ['about', 'home', 'settings'];

function plannedScreens(coverage: Awaited<ReturnType<typeof computeCoverage>>): string[] {
  return [...coverage.affected, ...(coverage.additionalScreens ?? [])].map(screen => screen.screenId).sort();
}

// Every surface cuts a gap reason or a note at 400 characters.
const SHOWN = 400;

const screens = (cov: Coverage): string[] => cov.affected.map((screen) => screen.screenId).sort();
const gapRefs = (cov: Coverage): Array<[string, string]> => cov.gaps.map((gap) => [gap.ref, gap.state]);
const noteRefs = (cov: Coverage): string[] => (cov.discoveryNotes ?? []).map((note) => note.ref);

const ROUTES = (home: string, settings: string, about: string): string =>
  JSON.stringify({
    routes: [
      { screenId: 'home', url: '/', entryFile: home },
      { screenId: 'settings', url: '/settings', entryFile: settings },
      { screenId: 'about', url: '/about', entryFile: about },
    ],
  });

// A plain app, for the cases of the references list itself.
const config: UsablConfig = {
  appBaseUrl: 'http://localhost:3000',
  uiFileGlobs: ['src/**/*.tsx'],
  discovery: { routerFile: 'src/router.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};

const app: Record<string, string> = {
  'usabl.routes.json': ROUTES('src/Home.tsx', 'src/Settings.tsx', 'src/About.tsx'),
  'src/router.tsx': '',
  'src/Home.tsx': `import { Card } from '@/components/Card';`,
  'src/Settings.tsx': `import { Card } from './components/Card';`,
  'src/About.tsx': `export const About = 1;`,
  'src/components/Card.tsx': `export const Card = 1;`,
};

const PATHS = JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } });
const referencing = (...paths: unknown[]): string => JSON.stringify({ files: [], references: paths.map((entry) => ({ path: entry })) });

async function coverageOf(files: Record<string, string>): Promise<Coverage> {
  return computeCoverage(fsOf({ ...app, ...files }), config, ['src/components/Card.tsx']);
}

// The same app in apps/web of a monorepo, with its own tsconfig.json.
const webConfig: UsablConfig = { ...config, uiFileGlobs: ['apps/web/src/**/*.tsx'], discovery: { routerFile: 'apps/web/src/router.tsx', wideBlastGlobs: [] } };
const web: Record<string, string> = {
  'usabl.routes.json': ROUTES('apps/web/src/Home.tsx', 'apps/web/src/Settings.tsx', 'apps/web/src/About.tsx'),
  'apps/web/tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } }, include: ['src'] }),
  ...Object.fromEntries(Object.entries(app).filter(([file]) => file.startsWith('src/')).map(([file, text]) => [`apps/web/${file}`, text])),
};

// Nuxt 4. Its root tsconfig.json sets no extends: it lists four configs that `nuxt prepare` writes
// into .nuxt, which git ignores, so the CI check never has them.
const nuxt4Config: UsablConfig = {
  appBaseUrl: 'http://localhost:3000',
  uiFileGlobs: ['app/**/*.vue'],
  discovery: { routerFile: 'app/app.vue', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};
const nuxt4: Record<string, string> = {
  '.gitignore': '# Nuxt dev/build outputs\n.output\n.data\n.nuxt\n.nitro\n.cache\ndist\n\n# Node dependencies\nnode_modules\n',
  'package.json': JSON.stringify({
    name: 'nuxt-app',
    type: 'module',
    private: true,
    scripts: { build: 'nuxt build', dev: 'nuxt dev', postinstall: 'nuxt prepare' },
    dependencies: { nuxt: '^4.0.0', vue: '^3.5.0', 'vue-router': '^4.5.0' },
  }),
  'nuxt.config.ts': "export default defineNuxtConfig({ compatibilityDate: '2025-07-15', devtools: { enabled: true } })\n",
  'tsconfig.json':
    '{\n  // https://nuxt.com/docs/guide/concepts/typescript\n  "files": [],\n  "references": [\n    {\n      "path": "./.nuxt/tsconfig.app.json"\n    },\n    {\n      "path": "./.nuxt/tsconfig.server.json"\n    },\n    {\n      "path": "./.nuxt/tsconfig.shared.json"\n    },\n    {\n      "path": "./.nuxt/tsconfig.node.json"\n    }\n  ]\n}\n',
  'usabl.routes.json': ROUTES('app/pages/index.vue', 'app/pages/settings.vue', 'app/pages/about.vue'),
  'app/app.vue': '<template><NuxtPage /></template>\n',
  'app/pages/index.vue': "<script setup lang=\"ts\">import Card from '~/components/Card.vue'</script>\n<template><Card /></template>\n",
  'app/pages/settings.vue': "<script setup lang=\"ts\">import Card from '../components/Card.vue'</script>\n<template><Card /></template>\n",
  'app/pages/about.vue': '<template><h1>About</h1></template>\n',
  'app/components/Card.vue': '<template><div>card</div></template>\n',
};
const nuxt4Generated: Record<string, string> = {
  '.nuxt/tsconfig.app.json': JSON.stringify({
    compilerOptions: {
      paths: { '~': ['../app'], '~/*': ['../app/*'], '@': ['../app'], '@/*': ['../app/*'], '~~': ['..'], '~~/*': ['../*'], '#shared': ['../shared'], '#shared/*': ['../shared/*'], '#build': ['./'], '#build/*': ['./*'] },
      strict: true,
      noEmit: true,
    },
    include: ['./nuxt.d.ts', '../app/**/*'],
  }),
  '.nuxt/tsconfig.server.json': JSON.stringify({
    compilerOptions: { paths: { '~~': ['..'], '~~/*': ['../*'], '#shared': ['../shared'], '#shared/*': ['../shared/*'] }, noEmit: true },
    include: ['./nuxt.node.d.ts', '../server/**/*'],
  }),
  '.nuxt/tsconfig.shared.json': JSON.stringify({ compilerOptions: { paths: { '#shared': ['../shared'], '#shared/*': ['../shared/*'] } }, include: ['../shared/**/*'] }),
  '.nuxt/tsconfig.node.json': JSON.stringify({ compilerOptions: { noEmit: true }, include: ['../nuxt.config.*'] }),
};

// SvelteKit with type-checked JavaScript: jsconfig.json, not tsconfig.json, extends the config
// `svelte-kit sync` writes into .svelte-kit, which sets $lib.
const sveltekitConfig: UsablConfig = {
  appBaseUrl: 'http://localhost:5173',
  uiFileGlobs: ['src/**/*.svelte'],
  discovery: { routerFile: 'src/routes/+layout.svelte', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};
const sveltekitJs: Record<string, string> = {
  '.gitignore': 'node_modules\n\n# Output\n.output\n/.svelte-kit\n/build\n',
  'package.json': JSON.stringify({
    name: 'sk-app',
    private: true,
    type: 'module',
    scripts: { dev: 'vite dev', build: 'vite build', prepare: 'svelte-kit sync || echo ""' },
    devDependencies: { '@sveltejs/kit': '^2.0.0', svelte: '^5.0.0', typescript: '^5.0.0', vite: '^6.0.0' },
  }),
  'svelte.config.js': "import adapter from '@sveltejs/adapter-static';\nexport default { kit: { adapter: adapter() } };\n",
  'vite.config.js': "import { sveltekit } from '@sveltejs/kit/vite';\nimport { defineConfig } from 'vite';\nexport default defineConfig({ plugins: [sveltekit()] });\n",
  'jsconfig.json':
    '{\n\t"extends": "./.svelte-kit/tsconfig.json",\n\t"compilerOptions": {\n\t\t"allowJs": true,\n\t\t"checkJs": true,\n\t\t"strict": true,\n\t\t"moduleResolution": "bundler"\n\t}\n}\n',
  'usabl.routes.json': ROUTES('src/routes/+page.svelte', 'src/routes/settings/+page.svelte', 'src/routes/about/+page.svelte'),
  'src/routes/+layout.svelte': '<script>let { children } = $props();</script>\n{@render children()}\n',
  'src/routes/+page.svelte': "<script>import Card from '$lib/Card.svelte';</script>\n<Card />\n",
  'src/routes/settings/+page.svelte': "<script>import Card from '../../lib/Card.svelte';</script>\n<Card />\n",
  'src/routes/about/+page.svelte': '<h1>About</h1>\n',
  'src/lib/Card.svelte': '<div>card</div>\n',
};
const sveltekitGenerated: Record<string, string> = {
  '.svelte-kit/tsconfig.json': JSON.stringify({
    compilerOptions: { paths: { $lib: ['../src/lib'], '$lib/*': ['../src/lib/*'] }, rootDirs: ['..', './types'], noEmit: true },
    include: ['ambient.d.ts', '../src/**/*.js', '../src/**/*.svelte'],
  }),
};

// Vue CLI writes a jsconfig.json that sets @/ for the JavaScript app it makes.
const vueCliConfig: UsablConfig = {
  appBaseUrl: 'http://localhost:8080',
  uiFileGlobs: ['src/**/*.vue'],
  discovery: { routerFile: 'src/router/index.js', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};
const vueCli: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'vue-app',
    private: true,
    scripts: { serve: 'vue-cli-service serve', build: 'vue-cli-service build' },
    dependencies: { 'core-js': '^3.8.3', vue: '^3.2.13', 'vue-router': '^4.0.3' },
    devDependencies: { '@vue/cli-service': '~5.0.0' },
  }),
  'jsconfig.json': JSON.stringify(
    {
      compilerOptions: {
        target: 'es5',
        module: 'esnext',
        baseUrl: './',
        moduleResolution: 'node',
        paths: { '@/*': ['src/*'] },
        lib: ['esnext', 'dom', 'dom.iterable', 'scripthost'],
      },
    },
    null,
    2,
  ),
  'usabl.routes.json': ROUTES('src/views/HomeView.vue', 'src/views/SettingsView.vue', 'src/views/AboutView.vue'),
  'src/router/index.js': "import { createRouter, createWebHistory } from 'vue-router';\nexport default createRouter({ history: createWebHistory(), routes: [] });\n",
  'src/views/HomeView.vue': "<template><CardItem /></template>\n<script>\nimport CardItem from '@/components/CardItem.vue'\nexport default { components: { CardItem } }\n</script>\n",
  'src/views/SettingsView.vue': "<template><CardItem /></template>\n<script>\nimport CardItem from '../components/CardItem.vue'\nexport default { components: { CardItem } }\n</script>\n",
  'src/views/AboutView.vue': '<template><h1>About</h1></template>\n',
  'src/components/CardItem.vue': '<template><div>card</div></template>\n',
};

describe('Nuxt 4: a root tsconfig.json that lists generated configs in references', () => {
  it('no .nuxt folder: a change to a component checks every screen, with a note that names the references', async () => {
    const cov = await computeCoverage(fsOf(nuxt4), nuxt4Config, ['app/components/Card.vue']);
    expect(plannedScreens(cov)).toEqual(EVERY_SCREEN);
    expect(cov.gaps).toEqual([]);
    expect(noteRefs(cov)).toEqual(['tsconfig.json']);
    const reason = cov.discoveryNotes?.[0]?.reason ?? '';
    expect(reason.slice(0, SHOWN)).toMatch(/^usabl checks every screen because it could not follow the references in tsconfig\.json/u);
    expect(reason.slice(0, SHOWN)).toMatch(/\.nuxt\/tsconfig\.app\.json/u);
    expect(reason.slice(0, SHOWN)).toMatch(/git ignores \.nuxt/u);
    // Four configs are missing. The note names three and counts the rest.
    expect(reason).toMatch(/and 1 more/u);
    // The cost of checking every screen shows before the cut, ahead of the long list.
    expect(reason.slice(0, SHOWN)).toMatch(/Checking every screen takes more scan time\./u);
    expect(screens(cov)).toEqual(['settings']);
    expect(cov.additionalScreens?.every(screen => screen.reason.includes('every screen'))).toBe(true);
  });

  it('no .nuxt folder: a change to a page checks every screen, and the run ends verified', async () => {
    const all = { ...nuxt4, 'usabl.config.json': '{}' };
    const result = await run(makeFakeDeps({ files: all, headContents: all }), nuxt4Config, { changedFiles: ['app/pages/settings.vue'] });
    expect(result.screens.map(screen => screen.screenId).sort()).toEqual(EVERY_SCREEN);
    expect(result.verdict).toBe('verified');
    expect(result.coverage.discoveryNotes?.map((note) => note.ref)).toEqual(['tsconfig.json']);
  });

  it('.nuxt there: the alias is read from the referenced config, and Home is planned', async () => {
    const cov = await computeCoverage(fsOf({ ...nuxt4, ...nuxt4Generated }), nuxt4Config, ['app/components/Card.vue']);
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes).toBeUndefined();
  });

  it('.nuxt there but one referenced config missing: every screen, and the note names only that one', async () => {
    const files = { ...nuxt4, ...nuxt4Generated };
    delete files['.nuxt/tsconfig.node.json'];
    const cov = await computeCoverage(fsOf(files), nuxt4Config, ['app/components/Card.vue']);
    expect(plannedScreens(cov)).toEqual(EVERY_SCREEN);
    expect(noteRefs(cov)).toEqual(['tsconfig.json']);
    const reason = cov.discoveryNotes?.[0]?.reason ?? '';
    expect(reason).toMatch(/tsconfig\.node\.json/u);
    expect(reason).not.toMatch(/tsconfig\.app\.json/u);
  });
});

describe('jsconfig.json, read in a folder with no tsconfig.json', () => {
  it('SvelteKit, no .svelte-kit folder: a change checks every screen, with a note that names jsconfig.json', async () => {
    const cov = await computeCoverage(fsOf(sveltekitJs), sveltekitConfig, ['src/routes/settings/+page.svelte']);
    expect(plannedScreens(cov)).toEqual(EVERY_SCREEN);
    expect(cov.gaps).toEqual([]);
    expect(noteRefs(cov)).toEqual(['jsconfig.json']);
    const reason = cov.discoveryNotes?.[0]?.reason.slice(0, SHOWN) ?? '';
    expect(reason).toMatch(/checks every screen because it could not follow the extends in jsconfig\.json/u);
    expect(reason).toMatch(/\.svelte-kit\/tsconfig\.json/u);
    expect(reason).toMatch(/git ignores \.svelte-kit/u);
  });

  it('SvelteKit, .svelte-kit there: $lib is read through jsconfig.json, and nothing is noted', async () => {
    const files = { ...sveltekitJs, ...sveltekitGenerated };
    const aliases = await loadAppAliasConfig(fsOf(files), sveltekitConfig.discovery.routerFile);
    expect(aliases.mappings).toEqual([
      { prefix: '$lib/', target: 'src/lib', exact: true },
      { prefix: '$lib/', target: 'src/lib/' },
    ]);
    const cov = await computeCoverage(fsOf(files), sveltekitConfig, ['src/routes/settings/+page.svelte']);
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes).toBeUndefined();
  });

  it('Vue CLI: the @/ alias in jsconfig.json is read, and Home is planned', async () => {
    const cov = await computeCoverage(fsOf(vueCli), vueCliConfig, ['src/components/CardItem.vue']);
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes).toBeUndefined();
  });

  it('an app folder that holds only jsconfig.json is the folder its aliases come from', async () => {
    const fs = fsOf({ 'apps/web/jsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}', 'apps/web/src/router.js': '' });
    const aliases = await loadAppAliasConfig(fs, 'apps/web/src/router.js');
    expect(aliases.mappings).toEqual([{ prefix: '@/', target: 'apps/web/src/' }]);
  });

  // A jsconfig.json in the app folder does not hide a tsconfig.json higher up. The nearest folder
  // above it that holds a tsconfig.json or tsconfig.app.json is read as one more set.
  it('an app folder that holds only jsconfig.json: the tsconfig.json above it is read too', async () => {
    const files = {
      ...Object.fromEntries(Object.entries(web).filter(([file]) => file !== 'apps/web/tsconfig.json')),
      'apps/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./web/src/*'] } } }),
      'apps/web/jsconfig.json': JSON.stringify({ compilerOptions: { checkJs: true } }),
    };
    const cov = await computeCoverage(fsOf(files), webConfig, ['apps/web/src/components/Card.tsx']);
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes).toBeUndefined();
    // A bare import may resolve under that baseUrl too, so test files are placed from it.
    expect(await loadBaseUrlDirs(fsOf(files), webConfig.discovery.routerFile)).toEqual(['apps']);
  });

  // TypeScript reads jsconfig.json only when the folder has no tsconfig.json.
  it('is not read in a folder that has a tsconfig.json', async () => {
    const cov = await coverageOf({ 'tsconfig.json': PATHS, 'jsconfig.json': '{"extends":"./.svelte-kit/tsconfig.json"}' });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes).toBeUndefined();
  });
});

describe('a references entry TypeScript reads is followed, with no gap and no note', () => {
  it('a config file', async () => {
    const cov = await coverageOf({ 'tsconfig.json': referencing('./tsconfig.web.json'), 'tsconfig.web.json': PATHS });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes).toBeUndefined();
  });

  // A path that does not end with .json names a folder, and TypeScript reads its tsconfig.json. A
  // path with no ./ is still a path, never a package.
  it('a folder that holds tsconfig.json, however the path is written', async () => {
    for (const entry of ['./config', 'config', './config/', '.\\config']) {
      const cov = await coverageOf({ 'tsconfig.json': referencing(entry), 'config/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["../src/*"]}}}' });
      expect(screens(cov), entry).toEqual(['home', 'settings']);
      expect(cov.gaps, entry).toEqual([]);
      expect(cov.discoveryNotes, entry).toBeUndefined();
    }
  });

  // The shape create-vite writes: tsconfig.json lists tsconfig.app.json, which usabl also reads on
  // its own. It is read once.
  it('the create-vite shape, with tsconfig.app.json read once', async () => {
    const cov = await coverageOf({
      'tsconfig.json': referencing('./tsconfig.app.json', './tsconfig.node.json'),
      'tsconfig.app.json': PATHS,
      'tsconfig.node.json': '{"compilerOptions":{"noEmit":true},"include":["vite.config.ts"]}',
    });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes).toBeUndefined();
  });

  // Each config is read once, so a list that comes back to a config already read ends.
  it('a references list that comes back to a config already read', async () => {
    const cov = await coverageOf({
      'tsconfig.json': referencing('./a.json'),
      'a.json': JSON.stringify({ ...JSON.parse(PATHS), references: [{ path: './tsconfig.json' }, { path: './' }] }),
    });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });

  // TypeScript does not pass references down an extends chain, so a base config's references are
  // not read.
  it('a references list in a config reached through extends is not read', async () => {
    const cov = await coverageOf({
      'tsconfig.json': '{"extends":"./base.json"}',
      'base.json': JSON.stringify({ ...JSON.parse(PATHS), references: [{ path: './missing.json' }] }),
    });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.discoveryNotes).toBeUndefined();
  });

  // TypeScript reads a null references as no references.
  it('a null references', async () => {
    const cov = await coverageOf({ 'tsconfig.json': JSON.stringify({ ...JSON.parse(PATHS), references: null }) });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
  });
});

// TypeScript compiles each file with the one config whose include holds it. It does not merge the
// configs a folder holds or lists. usabl cannot tell which config a file belongs to, so each config
// keeps its own aliases, and an import is followed through every config that maps it.
describe('each config keeps its own aliases', () => {
  const viteShape = (order: readonly string[], nodePaths: Record<string, string[]>): Record<string, string> => ({
    'tsconfig.json': referencing(...order),
    'tsconfig.node.json': JSON.stringify({ compilerOptions: { paths: nodePaths }, include: ['vite.config.ts'] }),
    'tsconfig.app.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } }, include: ['src'] }),
  });
  const ORDERS = [
    ['./tsconfig.node.json', './tsconfig.app.json'],
    ['./tsconfig.app.json', './tsconfig.node.json'],
  ] as const;

  it('a config that maps @/ elsewhere does not hide the app config, in either order', async () => {
    for (const order of ORDERS) {
      const cov = await coverageOf(viteShape(order, { '@/*': ['./*'] }));
      expect(screens(cov), order.join(' ')).toEqual(['settings']);
      expect(cov.additionalScreens?.map(screen => screen.screenId)).toContain('home');
      expect(cov.gaps, order.join(' ')).toEqual([]);
      // The other config leads the import to no file, so the plan is the same and there is nothing
      // to explain.
      expect(cov.discoveryNotes, order.join(' ')).toBeUndefined();
    }
  });

  it('a config with one exact entry does not hide the app wildcard, in either order', async () => {
    for (const order of ORDERS) {
      const files = {
        ...app,
        ...viteShape(order, { '@/theme': ['./theme.ts'] }),
        'src/Home.tsx': `import { theme } from '@/theme';`,
        'src/Settings.tsx': `import { theme } from './theme';`,
        'src/theme.tsx': `export const theme = 1;`,
      };
      const cov = await computeCoverage(fsOf(files), config, ['src/theme.tsx']);
      expect(screens(cov), order.join(' ')).toEqual(['settings']);
      expect(cov.additionalScreens?.map(screen => screen.screenId)).toContain('home');
      expect(cov.gaps, order.join(' ')).toEqual([]);
      expect(cov.discoveryNotes, order.join(' ')).toBeUndefined();
    }
  });

  // Two configs of one folder lead the import to two files. usabl follows both and says so.
  it('two configs that lead an import to two files: both are followed, with a note', async () => {
    const files = {
      ...app,
      'tsconfig.json': PATHS,
      'tsconfig.app.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/app/*'] } } }),
      'src/app/components/Card.tsx': `export const Card = 2;`,
    };
    const cov = await computeCoverage(fsOf(files), config, ['src/app/components/Card.tsx']);
    expect(screens(cov)).toEqual([]);
    expect(cov.additionalScreens?.map(screen => screen.screenId)).toContain('home');
    expect(cov.gaps.map(gap => gap.ref)).toEqual(['src/app/components/Card.tsx']);
    expect(noteRefs(cov)).toEqual(['src/Home.tsx']);
    expect(cov.discoveryNotes?.[0]?.reason).toContain('more than one way');
    expect(cov.discoveryNotes?.[0]?.reason).toContain('src/app/components/Card.tsx, src/components/Card.tsx');
  });
});

describe('a references entry usabl cannot follow checks every screen, with a note', () => {
  it('a config that does not exist, named as a file or as a folder', async () => {
    for (const [entry, shown] of [
      ['./.nuxt/tsconfig.app.json', /\.nuxt\/tsconfig\.app\.json", which does not exist/u],
      ['./packages/web', /"\.\/packages\/web", which names a folder with no tsconfig\.json/u],
    ] as const) {
      const cov = await coverageOf({ 'tsconfig.json': referencing(entry) });
      expect(plannedScreens(cov), entry).toEqual(EVERY_SCREEN);
      expect(cov.gaps, entry).toEqual([]);
      expect(noteRefs(cov), entry).toEqual(['tsconfig.json']);
      expect(cov.discoveryNotes?.[0]?.reason.slice(0, SHOWN), entry).toMatch(shown);
    }
  });

  it('a path that leads outside the repository', async () => {
    for (const entry of ['../shared/tsconfig.json', '..', '/etc/tsconfig.json', 'C:\\cfg\\tsconfig.json']) {
      const cov = await coverageOf({ 'tsconfig.json': referencing(entry) });
      expect(plannedScreens(cov), entry).toEqual(EVERY_SCREEN);
      expect(cov.gaps, entry).toEqual([]);
      expect(noteRefs(cov), entry).toEqual(['tsconfig.json']);
      expect(cov.discoveryNotes?.[0]?.reason.slice(0, SHOWN), entry).toMatch(/outside the repository/u);
    }
  });

  // A config in node_modules is there only after an install, which the CI check never runs. It is
  // not read, installed or not, as an extends to a package is not.
  it('a config in a package, installed or not', async () => {
    for (const files of [
      { 'tsconfig.json': referencing('./node_modules/@acme/tsconfig/tsconfig.json') },
      { 'tsconfig.json': referencing('./node_modules/@acme/tsconfig/tsconfig.json'), 'node_modules/@acme/tsconfig/tsconfig.json': PATHS },
    ]) {
      const cov = await coverageOf(files);
      expect(plannedScreens(cov)).toEqual(EVERY_SCREEN);
      expect(cov.gaps).toEqual([]);
      expect(cov.discoveryNotes?.[0]?.reason.slice(0, SHOWN)).toMatch(/a config in node_modules, and usabl does not read packages/u);
    }
  });

  it('a referenced config whose own extends usabl cannot follow, named by that config', async () => {
    const cov = await coverageOf({ 'tsconfig.json': referencing('./tsconfig.web.json'), 'tsconfig.web.json': '{"extends":"@vue/tsconfig/tsconfig.dom.json"}' });
    expect(plannedScreens(cov)).toEqual(EVERY_SCREEN);
    expect(noteRefs(cov)).toEqual(['tsconfig.web.json']);
    expect(cov.discoveryNotes?.[0]?.reason.slice(0, SHOWN)).toMatch(/could not follow the extends in tsconfig\.web\.json/u);
  });

  // A pull request can list many configs. usabl follows a fixed number of references names from one
  // folder, follows none of the rest, and names only a few in the note.
  it('bounds the reads and the note for a list of many references', async () => {
    const files = fsOf({ ...app, 'tsconfig.json': referencing(...Array.from({ length: 20_000 }, (_, index) => `./missing/n${index}.json`)) });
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
    const reason = cov.discoveryNotes?.[0]?.reason ?? '';
    expect(reason.length).toBeLessThan(1000);
    expect(reason.match(/missing\/n\d+\.json/gu)?.length ?? 0).toBeLessThanOrEqual(3);
    expect(reason).toMatch(/more/u);
  });
});

// A config name is printed only as written, quoted, which the scrub reads as a URL. A path built
// from it joins the slashes, as in https:/u:..., and the scrub could no longer see the credential.
describe('a config name with a credential in it', () => {
  const POISON = 'https://u:SECRETPOISON@example.com/cfg?token=SECRETPOISON';
  for (const [label, tsconfig] of [
    ['a long references path', JSON.stringify({ ...JSON.parse(PATHS), references: [{ path: POISON.replace('@', 'a'.repeat(140) + '@') }] })],
    ['a references path', JSON.stringify({ ...JSON.parse(PATHS), references: [{ path: POISON }] })],
    ['an extends path', JSON.stringify({ ...JSON.parse(PATHS), extends: `./${POISON}` })],
  ] as const) {
    it(`${label}: no credential in the Result or any note`, async () => {
      const all = { ...app, 'tsconfig.json': tsconfig, 'usabl.config.json': '{}' };
      const result = await run(makeFakeDeps({ files: all, headContents: all }), config, { changedFiles: ['src/components/Card.tsx'] });
      expect(plannedScreens(result.coverage)).toEqual(EVERY_SCREEN);
      expect(noteRefs(result.coverage)).toEqual(['tsconfig.json']);
      for (const shown of [scrubResult(result), scrubPublishedResult(result)]) {
        expect(JSON.stringify(shown)).not.toContain('SECRETPOISON');
        for (const note of shown.coverage.discoveryNotes ?? []) expect(note.reason).not.toContain('SECRETPOISON');
      }
      expect(formatSummary(scrubPublishedResult(result))).not.toContain('SECRETPOISON');
    });
  }
});

// TypeScript reports an error for a references that is not a list and for an entry that is not an
// object. A null entry stops it with an internal error.
describe('a references list TypeScript reports an error for, or stops on, is a gap', () => {
  it('says what to fix first', async () => {
    for (const references of ['5', '"./a.json"', '{}', '[5]', '["./a.json"]', '[true]', '[null]']) {
      const cov = await coverageOf({ 'tsconfig.json': `{"references":${references},${PATHS.slice(1)}`, 'a.json': '{}' });
      expect(screens(cov), references).toEqual(['home', 'settings']);
      expect(gapRefs(cov), references).toEqual([['tsconfig.json', 'not-covered']]);
      expect(cov.gaps[0]?.reason.slice(0, SHOWN), references).toMatch(/^Fix the references in tsconfig\.json, then run usabl again\./u);
    }
  });

  // An entry that is an object with no path string names no config. TypeScript skips it and reports
  // nothing, so usabl skips it too.
  it('an entry with no path string is skipped, with no gap and no note', async () => {
    for (const references of ['[{}]', '[{"path":5}]', '[{"path":null}]', '[[]]', '[{"path":"./a.json"},{"prepend":true}]']) {
      const cov = await coverageOf({ 'tsconfig.json': `{"references":${references},${PATHS.slice(1)}`, 'a.json': '{}' });
      expect(screens(cov), references).toEqual(['home', 'settings']);
      expect(cov.gaps, references).toEqual([]);
      expect(cov.discoveryNotes, references).toBeUndefined();
    }
  });

  it('a name with a NUL character', async () => {
    const cov = await coverageOf({ 'tsconfig.json': JSON.stringify({ ...JSON.parse(PATHS), references: [{ path: './a\u0000b.json' }] }) });
    expect(gapRefs(cov)).toEqual([['tsconfig.json', 'not-covered']]);
    expect(cov.gaps[0]?.reason).toMatch(/cannot open/u);
    expect(cov.gaps[0]?.reason).not.toContain('\u0000');
  });
});

// A monorepo whose configs list each other, as `tsc -b` monorepos do: each package lists `each` of
// the others. Every config is committed, so usabl reads them all and plans only the screens the
// change reaches. A name that leads to a config already read costs no read, so it does not count
// toward the 50 configs usabl reads from one folder.
describe('a references graph of committed configs', () => {
  function packages(count: number, each: number): Record<string, string> {
    const files: Record<string, string> = { 'tsconfig.base.json': JSON.stringify({ compilerOptions: { strict: true } }) };
    for (let index = 0; index < count; index += 1) {
      const references = Array.from({ length: each }, (_, step) => ({ path: `../p${(index + step + 1) % count}` }));
      files[`packages/p${index}/tsconfig.json`] = JSON.stringify({ extends: '../../tsconfig.base.json', compilerOptions: { composite: true }, include: ['src'], references });
      files[`packages/p${index}/src/index.ts`] = 'export {};\n';
    }
    return files;
  }
  const packageNames = (count: number): string[] => Array.from({ length: count }, (_, index) => `./packages/p${index}`);

  for (const [count, each] of [
    [10, 5],
    [20, 2],
  ] as const) {
    it(`${count} packages that each list ${each} others, with the app in apps/web`, async () => {
      const files = { ...web, ...packages(count, each), 'tsconfig.json': referencing('./apps/web', ...packageNames(count)) };
      const cov = await computeCoverage(fsOf(files), webConfig, ['apps/web/src/components/Card.tsx']);
      expect(screens(cov)).toEqual(['home', 'settings']);
      expect(cov.gaps).toEqual([]);
      expect(cov.discoveryNotes).toBeUndefined();
    });

    it(`${count} packages that each list ${each} others, with the app at the root`, async () => {
      const root = JSON.stringify({ ...JSON.parse(PATHS), references: packageNames(count).map((name) => ({ path: name })) });
      const cov = await coverageOf({ ...packages(count, each), 'tsconfig.json': root });
      expect(screens(cov)).toEqual(['home', 'settings']);
      expect(cov.gaps).toEqual([]);
      expect(cov.discoveryNotes).toBeUndefined();
    });
  }

  // The entries of one folder's lists are read up to a fixed number, so a list of many names that
  // lead to configs already read still ends.
  it('reads at most 1000 entries from one folder', async () => {
    const listing = (count: number): string =>
      JSON.stringify({ ...JSON.parse(PATHS), references: Array.from({ length: count }, () => ({ path: './tsconfig.app.json' })) });
    const within = await coverageOf({ 'tsconfig.json': listing(1000), 'tsconfig.app.json': '{}' });
    expect(screens(within)).toEqual(['home', 'settings']);
    expect(within.discoveryNotes).toBeUndefined();
    const past = await coverageOf({ 'tsconfig.json': listing(1001), 'tsconfig.app.json': '{}' });
    expect(plannedScreens(past)).toEqual(EVERY_SCREEN);
    expect(past.gaps).toEqual([]);
    expect(noteRefs(past)).toEqual(['tsconfig.json']);
    expect(past.discoveryNotes?.[0]?.reason.slice(0, SHOWN)).toMatch(/1000/u);
  });
});

// The repository root of a monorepo often lists every package in references. TypeScript applies a
// package's config only to that package's files, so in the root set usabl reads the root's own
// configs and only the listed configs whose folder holds the router file.
describe('the root configs of a monorepo', () => {
  const solution = referencing('./packages/server', './apps/web');
  const changeCard = async (files: Record<string, string>): Promise<Coverage> =>
    computeCoverage(fsOf({ ...web, 'tsconfig.json': solution, ...files }), webConfig, ['apps/web/src/components/Card.tsx']);

  it('a package whose config extends a package gives no every-screen note for the web app', async () => {
    const cov = await changeCard({
      'packages/server/tsconfig.json': JSON.stringify({ extends: '@tsconfig/node20/tsconfig.json', compilerOptions: { composite: true }, include: ['src'] }),
    });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.gaps).toEqual([]);
    expect(cov.discoveryNotes).toBeUndefined();
  });

  it('two packages that each map @/ to their own src give no conflict note', async () => {
    const server = JSON.stringify({ compilerOptions: { composite: true, paths: { '@/*': ['./src/*'] } }, include: ['src'] });
    for (const files of [
      { 'packages/server/tsconfig.json': server },
      { 'packages/server/tsconfig.json': server, 'packages/server/src/components/Card.tsx': 'export const Card = 3;' },
    ]) {
      const cov = await changeCard(files);
      const label = Object.keys(files).join(' ');
      expect(screens(cov), label).toEqual(['home', 'settings']);
      expect(cov.gaps, label).toEqual([]);
      expect(cov.discoveryNotes, label).toBeUndefined();
    }
  });

  it('a listed config whose folder holds the router file is still read', async () => {
    const files = { ...web, 'tsconfig.json': referencing('./apps/web'), 'apps/web/tsconfig.json': JSON.stringify({ references: [{ path: './tsconfig.app.json' }] }) };
    const cov = await computeCoverage(
      fsOf({ ...files, 'apps/web/tsconfig.app.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } }, include: ['src'] }) }),
      webConfig,
      ['apps/web/src/components/Card.tsx'],
    );
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(cov.discoveryNotes).toBeUndefined();
  });
});

// These cases use a real folder and the real file reader.
describe('a references entry usabl cannot open as a file', { timeout: 30_000 }, () => {
  let root = '';

  afterEach(async () => {
    if (root !== '') await rm(root, { recursive: true, force: true });
  });

  async function coverageIn(setup: (dir: string) => Promise<void>): Promise<Coverage> {
    root = await mkdtemp(join(tmpdir(), 'usabl-tsconfig-references-'));
    for (const [file, text] of Object.entries(app)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text);
    }
    await setup(root);
    return computeCoverage(makeFsGlob({ cwd: root }), config, ['src/components/Card.tsx']);
  }

  for (const [name, target] of [
    ['a link to itself', 'web.json'],
    ['a link to a device', '/dev/zero'],
  ] as const) {
    it(`${name} is a gap, and the run does not stop`, async () => {
      const cov = await coverageIn(async (dir) => {
        await writeFile(join(dir, 'tsconfig.json'), JSON.stringify({ ...JSON.parse(PATHS), references: [{ path: './web.json' }] }));
        await symlink(target, join(dir, 'web.json'));
      });
      expect(screens(cov)).toEqual(['home', 'settings']);
      expect(gapRefs(cov)).toEqual([['tsconfig.json', 'not-covered']]);
      expect(cov.gaps[0]?.reason.slice(0, SHOWN)).toMatch(/^Fix the references in tsconfig\.json, then run usabl again\./u);
      expect(cov.gaps[0]?.reason).toMatch(/cannot open/u);
    });
  }

  // A config that failed to open is not opened again, so one broken file gives one gap.
  it('a top config listed in references that cannot be opened gives one gap, which names it', async () => {
    const cov = await coverageIn(async (dir) => {
      await writeFile(join(dir, 'tsconfig.json'), JSON.stringify({ ...JSON.parse(PATHS), references: [{ path: './tsconfig.app.json' }] }));
      await symlink('/dev/zero', join(dir, 'tsconfig.app.json'));
    });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(gapRefs(cov)).toEqual([['tsconfig.json', 'not-covered']]);
    expect(cov.gaps[0]?.reason.slice(0, SHOWN)).toMatch(/^Fix the references in tsconfig\.json, then run usabl again\./u);
    expect(cov.gaps[0]?.reason.slice(0, SHOWN)).toMatch(/it references "\.\/tsconfig\.app\.json", which usabl cannot open as a file/u);
  });

  it('a top config that cannot be opened, listed by another config, gives one gap', async () => {
    const cov = await coverageIn(async (dir) => {
      await symlink('tsconfig.json', join(dir, 'tsconfig.json'));
      await writeFile(join(dir, 'tsconfig.app.json'), JSON.stringify({ ...JSON.parse(PATHS), references: [{ path: './tsconfig.json' }] }));
    });
    expect(screens(cov)).toEqual(['home', 'settings']);
    expect(gapRefs(cov)).toEqual([['tsconfig.json', 'not-covered']]);
    expect(cov.gaps[0]?.reason.slice(0, SHOWN)).toMatch(/^Fix tsconfig\.json, then run usabl again\./u);
  });
});
