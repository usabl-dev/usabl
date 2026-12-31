/**
 * Builds pages from the examples PatternFly ships in its own packages, and serves them.
 *
 * @patternfly/react-core and @patternfly/react-table publish the source of every example on
 * patternfly.org under src/components. A page here renders one of those files as it is, with the
 * PatternFly stylesheet, so no markup on it was written for usabl. When the package version
 * changes, the pages change with it.
 *
 * An example is named by its package, component and file: "react-core/Dropdown/DropdownBasic".
 */
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';

const PATTERNFLY = fileURLToPath(new URL('../../node_modules/@patternfly/', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

// These examples bring their own page regions, so the page adds no main element or heading.
const WHOLE_PAGE = new Set(['Masthead', 'Page']);

interface ExampleName {
  pack: string;
  component: string;
  file: string;
}

function parseName(name: string): ExampleName {
  const [pack, component, file] = name.split('/');
  if (pack === undefined || component === undefined || file === undefined) {
    throw new Error(`not an example name: ${name}`);
  }
  return { pack, component, file };
}

export function examplePath(name: string): string {
  const { pack, component, file } = parseName(name);
  if (pack === 'local' && component === 'Menu') return fileURLToPath(new URL('./pf6-menu-cases.jsx', import.meta.url));
  return `${PATTERNFLY}${pack}/src/components/${component}/examples/${file}.tsx`;
}

function entrySource(name: string): string {
  const { file } = parseName(name);
  return `
    import '@patternfly/react-core/dist/styles/base.css';
    import { createElement } from 'react';
    // The NavDrilldown example uses the hook without importing it.
    ${file === 'NavDrilldown' ? "import { useState } from 'react'; globalThis.useState = useState;" : ''}
    import { createRoot } from 'react-dom/client';
    import * as example from ${JSON.stringify(examplePath(name))};
    const component = example[${JSON.stringify(file)}] ?? Object.values(example)[0];
    createRoot(document.getElementById('root')).render(createElement(component));
  `;
}

const ENTRY = 'stock-example:';

const entryPlugin: Plugin = {
  name: 'stock-example',
  setup(setup) {
    setup.onResolve({ filter: /^stock-example:/ }, (args) => ({
      path: args.path.slice(ENTRY.length),
      namespace: 'stock-example',
    }));
    setup.onLoad({ filter: /.*/, namespace: 'stock-example' }, (args) => ({
      contents: entrySource(args.path),
      loader: 'js',
      resolveDir: REPO_ROOT,
    }));
  },
};

function pageHtml(name: string, hasStyles: boolean): string {
  const { component, file } = parseName(name);
  const root = '<div id="root"></div>';
  const body = WHOLE_PAGE.has(component) ? root : `<main><h1>${file}</h1>${root}</main>`;
  const styles = hasStyles ? `<link rel="stylesheet" href="/${name}.css">` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${file}</title>${styles}</head>
<body>${body}<script type="module" src="/${name}.js"></script></body></html>`;
}

export interface StockExampleServer {
  url(name: string): string;
  close(): Promise<void>;
}

/** Bundles the named examples and serves each at its own address on the loopback interface. */
export async function serveStockExamples(names: readonly string[], port = 0): Promise<StockExampleServer> {
  for (const name of names) {
    if (!existsSync(examplePath(name))) {
      throw new Error(`PatternFly does not ship the example ${name}. Find its new name in the package.`);
    }
  }
  const outdir = '/stock';
  const bundle = await build({
    entryPoints: names.map((name) => ({ in: `${ENTRY}${name}`, out: name })),
    absWorkingDir: REPO_ROOT,
    outdir,
    bundle: true,
    write: false,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [entryPlugin],
    loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.woff2': 'empty', '.woff': 'empty', '.ttf': 'empty' },
  });
  const files = new Map(bundle.outputFiles.map((file) => [file.path.slice(outdir.length), file.contents]));
  const pages = new Set(names.map((name) => `/${name}`));

  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pages.has(path)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(pageHtml(path.slice(1), files.has(`${path}.css`)));
      return;
    }
    const file = files.get(path);
    if (file === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': path.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' });
    res.end(file);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the example server has no port');
  }
  return {
    url: (name) => `http://127.0.0.1:${address.port}/${name}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
