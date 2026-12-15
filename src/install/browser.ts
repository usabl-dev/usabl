import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// Resolve from the scanner. The app can have a different Playwright release
// on its PATH, with a different Chromium revision.
export function installChromium(entry = import.meta.url): number {
  const manifest = createRequire(entry).resolve('playwright/package.json');
  const cli = join(dirname(manifest), 'cli.js');
  const child = spawnSync(process.execPath, [cli, 'install', 'chromium'], {
    stdio: 'inherit',
    env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_GC: '1' },
  });
  return child.status ?? 1;
}
