/** A log in the project is part of both tree reads. Only the final report may reach it. */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BASE_CONFIG, bundle, git, makeWork, removeWork, repository, write } from '../support/real-stop-hook.js';
import { BROWSER_HOOK_LIMIT_MS, SCAN_WITH_WAIT_LIMIT_MS } from '../support/timing.js';

describe.runIf(process.env['USABL_INTEGRATION'] === '1' && process.platform === 'linux')('saving scan output inside the repository', () => {
  const server = createServer((request, response) => {
    const button = request.url === '/broken' ? '<button></button>' : '<button>Save</button>';
    response.setHeader('Content-Type', 'text/html');
    response.end(`<!doctype html><html lang="en"><title>Home</title><main><h1>Home</h1>${button}</main></html>`);
  });
  let work = '';
  let cli: string;
  let origin: string;

  beforeAll(async () => {
    work = await makeWork('usabl-progress-');
    cli = join(await bundle(work, 'pkg'), 'cli.js');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, BROWSER_HOOK_LIMIT_MS);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await removeWork(work);
  });

  it.each([
    ['check', 'check 2>&1 | tee usabl.log', 'usabl.log'],
    ['split', 'check > out.txt 2> err.txt', 'out.txt'],
    ['branch', 'check --branch-scope > usabl.log 2>&1', 'usabl.log'],
    ['baseline', 'baseline 2>&1 | tee baseline.log', 'baseline.log'],
  ])('%s keeps its exit code and evidence', async (name, command, log) => {
    const repo = await repository(work, name, {}, { 'src/App.tsx': 'export const App = 2;\n' }, {
      ...BASE_CONFIG, appBaseUrl: origin,
      surfaces: [{ id: 'home', url: origin + (name === 'baseline' ? '/broken' : '/'), files: ['src/App.tsx'] }],
    });
    await write(repo, 'src/App.tsx', 'export const App = 3;\n');
    // pipefail keeps a failed check visible even when tee succeeds.
    const code = await promisify(execFile)('bash', ['-o', 'pipefail', '-c', `"$1" "$2" ${command}`, 'usabl', process.execPath, cli], { cwd: repo })
      .then(() => 0, (error: { code: number | string }) => error.code);
    const output = await readFile(join(repo, log), 'utf8');
    expect(code, output).toBe(0);
    expect(output).not.toMatch(/screen \d+ of \d+/);
    if (name === 'split') expect(await readFile(join(repo, 'err.txt'), 'utf8')).not.toMatch(/screen \d+ of \d+/);
    if (name === 'baseline') {
      const floor = JSON.parse(await readFile(join(repo, '.usabl-evidence.json'), 'utf8'));
      expect(floor.entries).toContainEqual(expect.objectContaining({ rule: 'button-name' }));
    } else {
      expect(output).toContain('No new accessibility barriers found by automated checks.');
      const receipt = JSON.parse(await readFile(join(repo, '.usabl', 'receipt.json'), 'utf8'));
      expect(receipt).toMatchObject({
        verdict: 'verified', surfaces: ['cli'], coverage: { checked: ['home'], notCovered: [] },
        baseRevision: name === 'branch' ? git(repo, 'rev-parse', 'main').trim() : null,
      });
    }
  }, SCAN_WITH_WAIT_LIMIT_MS);
});
