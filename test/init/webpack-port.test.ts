/**
 * init read the dev server port from a Vite config only. A webpack app got the Vite default port,
 * 5173, in appBaseUrl and in every surface URL, so each generated URL named a port the dev server
 * does not serve. init now reads devServer.port from the webpack config the same static way: the
 * file is parsed, never run, and only a literal number counts.
 */
import { describe, expect, it } from 'vitest';
import { inferInit, type InitFs } from '../../src/init/index.js';
import { matchGlob } from '../../src/primitives/match-glob.js';

function memoryFs(files: Record<string, string>): InitFs {
  return {
    readFile: async (path) => files[path] ?? null,
    glob: async (patterns) => Object.keys(files).filter((file) => patterns.some((pattern) => matchGlob(pattern, file))),
    writeFile: async () => {
      throw new Error('inferInit must not write');
    },
    realpath: async (path) => path,
  };
}

const app = {
  'src/App.tsx': `import { Route, Routes } from 'react-router-dom'
import { Overview } from './pages/Overview'
import { Clusters } from './pages/Clusters'

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Overview />} />
      <Route path="/clusters" element={<Clusters />} />
    </Routes>
  )
}
`,
  'src/pages/Overview.tsx': 'export function Overview() { return null }\n',
  'src/pages/Clusters.tsx': 'export function Clusters() { return null }\n',
};

async function draftWith(files: Record<string, string>) {
  return inferInit(memoryFs({ ...app, ...files }));
}

function urlsOf(draft: Awaited<ReturnType<typeof inferInit>>): string[] {
  return [draft.config.appBaseUrl, ...draft.config.surfaces.map((surface) => surface.url)];
}

describe('init on a webpack app', () => {
  for (const [name, files] of [
    ['a CommonJS config object', { 'webpack.config.js': `module.exports = { mode: 'development', devServer: { port: 9000, hot: true } };` }],
    ['an ES module config', { 'webpack.config.mjs': `export default { devServer: { port: 9000 } };` }],
    ['a TypeScript config held in a const', { 'webpack.config.ts': `const config: Configuration = { devServer: { port: 9000 } };\nexport default config;` }],
    ['a config function', { 'webpack.config.js': `module.exports = (env, argv) => ({ devServer: { port: 9000 } });` }],
    [
      'a split layout that merges the common config',
      {
        'webpack.common.js': `module.exports = { entry: './src/index.tsx' };`,
        'webpack.dev.js': `const { merge } = require('webpack-merge');\nconst common = require('./webpack.common.js');\nmodule.exports = merge(common, { mode: 'development', devServer: { port: 9000 } });`,
        'webpack.prod.js': `module.exports = merge(common, { mode: 'production' });`,
      },
    ],
  ] as const) {
    it(`reads devServer.port from ${name} into every generated URL`, async () => {
      const draft = await draftWith(files);
      const urls = urlsOf(draft);
      expect(urls).toHaveLength(3);
      for (const url of urls) expect(url).toMatch(/^http:\/\/127\.0\.0\.1:9000(\/|$)/u);
      expect(draft.notes.some((note) => /^Inferred appBaseUrl from webpack\.\w+\.[cm]?[jt]s: port 9000, http\.$/u.test(note))).toBe(true);
      expect(draft.notes.some((note) => note.includes('no Vite config found'))).toBe(false);
    });
  }

  it('reads the config as text and never runs it', async () => {
    const draft = await draftWith({
      'webpack.config.js': `process.exit(1);\nrequire('fs').rmSync('/', { recursive: true });\nmodule.exports = { devServer: { port: 9000 } };`,
    });
    expect(draft.config.appBaseUrl).toBe('http://127.0.0.1:9000');
  });

  it('uses the webpack dev server default port, 8080, when the config sets none', async () => {
    const draft = await draftWith({ 'webpack.config.js': `module.exports = { devServer: { hot: true } };` });
    for (const url of urlsOf(draft)) expect(url).toMatch(/^http:\/\/127\.0\.0\.1:8080(\/|$)/u);
    expect(draft.notes.some((note) => note.includes('webpack.config.js has no devServer.port') && note.includes('webpack dev server default port'))).toBe(true);
  });

  for (const [name, config] of [
    ['a port computed from the environment', `module.exports = { devServer: { port: Number(process.env.PORT) } };`],
    ['a port in a string', `module.exports = { devServer: { port: '9000' } };`],
    ['a spread after the port', `module.exports = { devServer: { port: 9000, ...local } };`],
    ['a merge whose last part is not an object', `module.exports = merge({ devServer: { port: 9000 } }, local);`],
    ['a list of configs', `module.exports = [{ devServer: { port: 9000 } }, { devServer: { port: 9001 } }];`],
  ] as const) {
    it(`does not guess ${name}, and says it could not read the port`, async () => {
      const draft = await draftWith({ 'webpack.config.js': config });
      expect(draft.config.appBaseUrl).toBe('http://127.0.0.1:8080');
      const note = draft.notes.find((line) => line.startsWith('Review: ') && line.includes('webpack.config.js'));
      expect(note).toBeDefined();
      expect(note).toMatch(/could not read/u);
      expect(note).toContain('Set appBaseUrl in usabl.config.json');
    });
  }

  it('never reads a port written in a comment', async () => {
    const draft = await draftWith({ 'webpack.config.js': `// devServer: { port: 9000 }\nmodule.exports = { mode: 'development' };` });
    expect(draft.config.appBaseUrl).toBe('http://127.0.0.1:8080');
  });

  it('still reads the Vite config first when the app has both', async () => {
    const draft = await draftWith({
      'vite.config.ts': `export default { server: { port: 3000 } };`,
      'webpack.config.js': `module.exports = { devServer: { port: 9000 } };`,
    });
    expect(draft.config.appBaseUrl).toBe('http://127.0.0.1:3000');
  });
});
