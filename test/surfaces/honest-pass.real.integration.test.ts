import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundle, makeWork, removeWork, repository, write } from '../support/real-stop-hook.js';
// Each check launches Chromium and scans four routes. Setup also bundles the CLI and app.
const FOUR_SCREEN_LIMIT_MS = 120_000;
const PORT = 5651;

// Each row names the current answer and the check that could replace it.
const answers = [
  ['root', 'c-divbutton', 'Tab to every control', 'keyboard.md mouse-only warning'],
  ['root', 'c-rolebutton', 'Try Enter and Space on buttons', 'Keyboard activation needs a live test'],
  ['root', 'c-filenamealt', 'Check picture descriptions', 'R7 file name warning'],
  ['orders', 'c-fakeheading', 'Check headings', 'R1 heading warning'],
  ['orders', 'c-clickhere', 'link purpose', 'Review in context'],
  ['orders', 'c-expanded', 'Check that expanded states match', 'Review after opening'],
  ['parts', 'c-labelname', 'Match names to visible labels', 'R1 label warning'],
  ['parts', 'c-small1', 'Test target size and spacing', 'R1 target size finding'],
  ['parts', 'c-small2', 'Test target size and spacing', 'R1 target size finding'],
  ['parts', 'c-noheaders', 'Check table headers', 'R1 table warning'],
  ['settings', 'c-placeholder', 'Check that labels stay visible', 'R7 placeholder warning'],
  ['settings', 'c-nofocus', 'Look for visible focus', 'R7 focus warning'],
] as const;

describe.runIf(process.env['USABL_INTEGRATION'] === '1')('manual checks for the parts tracker', () => {
  const root = 'fixtures/automation';
  let work = '';
  let cli: string;
  let repo: string;
  let planted: string;
  const files: Record<string, string> = {};
  const server = createServer((req, res) => {
    const path = req.url ?? '/';
    res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : path.endsWith('.svg') ? 'image/svg+xml' : 'text/html');
    res.end(files[path] ?? files['/']);
  });
  async function check() {
    return (await promisify(execFile)(process.execPath, [cli, 'check'], { cwd: repo })).stdout;
  }

  beforeAll(async () => {
    work = await makeWork('usabl-manual-');
    cli = join(await bundle(work, 'pkg'), 'cli.js');
    const template = await readFile(join(root, 'usabl.config.json'), 'utf8');
    const config = JSON.parse(template.replaceAll('127.0.0.1:5880', '127.0.0.1:' + PORT));
    const base: Record<string, string> = {};
    for (const path of ['.usabl-evidence.json', 'usabl.routes.json', 'src/App.tsx']) {
      base[path] = await readFile(join(root, path), 'utf8');
    }
    repo = await repository(work, 'parts', {}, base, config);
    for (const { entryFile } of JSON.parse(base['usabl.routes.json']!).routes) {
      await write(repo, entryFile, await readFile(join(root, entryFile), 'utf8'));
    }
    const { outputFiles } = await build({
      entryPoints: [join(root, 'src/main.tsx')], bundle: true, write: false, outdir: work, jsx: 'automatic',
    });
    files['/main.js'] = outputFiles.find(file => file.path.endsWith('.js'))!.text;
    files['/favicon.svg'] = await readFile(join(root, 'public/favicon.svg'), 'utf8');
    files['/'] = (await readFile(join(root, 'index.html'), 'utf8')).replace('/src/main.tsx', '/main.js')
      .replace('</head>', () => '<style>' + outputFiles.find(file => file.path.endsWith('.css'))!.text + '</style></head>');
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(PORT, '127.0.0.1', resolve);
    });
    planted = await check();
  }, FOUR_SCREEN_LIMIT_MS);

  afterAll(async () => {
    server.close();
    await removeWork(work);
  });

  it('covers every marked element', () => {
    const ids = Array.from(files['/main.js']!.matchAll(/id: "(c-[^"]+)"/g), match => match[1]).filter(id => id !== 'c-panel');
    expect(ids.sort()).toEqual(answers.map(row => row[1]).sort());
    expect(planted).toContain('3 known accessibility barriers remain');
  });

  it.each(answers)('%s %s has a manual check', (screen, id, instruction) => {
    const manual = planted.split('Check by hand')[1] ?? '';
    const lines = manual.trim().split('\n').map(line => line.trim());
    const hint = lines.find(line => line.startsWith(screen + ':'));
    expect(hint, planted).toBeDefined();
    const run = lines.filter(line => !/^(root|orders|parts|settings):/.test(line));
    expect([hint, ...run].join(' '), planted).toContain(instruction);
    expect(planted).not.toContain('#' + id);
  });

  it('keeps a clean pass short and still gives the next steps', async () => {
    files['/'] = '<!doctype html><html lang="en"><title>Site</title><main><h1>Site</h1><dl><dt>Count</dt><dd>1</dd></dl><ul><li>Site</li></ul><table><tr><th>Site</th></tr><tr><td>North</td></tr></table><button id="site">Save</button></main></html>';
    const clean = await check();
    expect(clean).toContain('No new accessibility barriers found by automated checks.');
    expect(clean).toContain('Check by hand');
    const list = clean.split('Check by hand')[1]!.split('https://')[0]!;
    expect(list.match(/Tab stops?\./gu)).toHaveLength(4);
    // Four screen lines and four run lines. The loaded-only note wraps onto four lines.
    expect(list.trim().split('\n').length).toBeLessThanOrEqual(11);
    expect(clean).not.toMatch(/\bverified\b/i);
  }, FOUR_SCREEN_LIMIT_MS);
});
