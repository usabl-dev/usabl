import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { installChromium } from '../../src/install/browser.js';

describe('scanner browser installation', () => {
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
