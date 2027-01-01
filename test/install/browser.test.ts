import { writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { installChromium } from '../../src/install/browser.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

describe('scanner browser installation', () => {
  it('streams both pipes and lets a timer run while Chromium installs', async () => {
    const app = await mkdtemp(join(tmpdir(), 'usabl browser '));
    try {
      const dir = join(app, 'node_modules', 'playwright');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'package.json'), '{"name":"playwright"}');
      // The child can finish successfully only after the parent receives both messages and runs a timer.
      await writeFile(join(dir, 'cli.js'), `
        const fs = require('node:fs');
        console.log('starting');
        console.error('waiting');
        setTimeout(() => process.exit(9), 3000);
        setInterval(() => {
          if (fs.existsSync(__dirname + '/ready')) process.exit(0);
        }, 10);
      `);
      let stdout = '';
      let stderr = '';
      const timer = setInterval(() => {
        if (stdout && stderr) writeFileSync(join(dir, 'ready'), '');
      }, 10);
      try {
        const status = await installChromium(pathToFileURL(join(app, 'cli.js')).href, {
          stdout: (text) => { stdout += text; },
          stderr: (text) => { stderr += text; },
        });
        expect(stdout).toBe('starting\n');
        expect(stderr).toBe('waiting\n');
        expect(status).toBe(0);
      } finally {
        clearInterval(timer);
      }
    } finally {
      await rm(app, { recursive: true, force: true });
    }
  }, REAL_PROCESS_BUDGET_MS);

  it.each([false, true])('uses the scanner dependency and forwards only install chromium (nested %s)', async nested => {
    const app = await mkdtemp(join(tmpdir(), 'usabl browser '));
    try {
      const scanner = join(app, 'node_modules', 'usabl');
      const entry = pathToFileURL(join(scanner, 'dist', 'cli.js')).href;
      async function playwright(root: string, status: number) {
        const dir = join(root, 'node_modules', 'playwright');
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'package.json'), '{"name":"playwright","bin":{"playwright":"cli.js"}}');
        await writeFile(join(dir, 'cli.js'),
          `process.exit(JSON.stringify(process.argv.slice(2)) === '["install","chromium"]' ? ${status} : 9);`);
      }
      await playwright(app, nested ? 7 : 0);
      if (nested) await playwright(scanner, 0);
      expect(installChromium(entry)).toBe(0);
      await playwright(nested ? scanner : app, 1);
      expect(installChromium(entry)).toBe(1);
    } finally {
      await rm(app, { recursive: true, force: true });
    }
  });
});
