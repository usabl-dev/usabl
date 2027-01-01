import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';

async function forward(pipe: Readable, write: (text: string) => void): Promise<void> {
  for await (const chunk of pipe.setEncoding('utf8')) write(chunk);
}

// Resolve from the scanner. The app can have a different Playwright release
// on its PATH, with a different Chromium revision.
export function installChromium(
  entry = import.meta.url,
  output?: { stdout(text: string): void; stderr(text: string): void },
): number | Promise<number> {
  const manifest = createRequire(entry).resolve('playwright/package.json');
  const cli = join(dirname(manifest), 'cli.js');
  const args = [cli, 'install', 'chromium'];
  const env = { ...process.env, PLAYWRIGHT_SKIP_BROWSER_GC: '1' };
  if (!output) return spawnSync(process.execPath, args, { stdio: 'inherit', env }).status ?? 1;

  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
  const closed = once(child, 'close');
  return Promise.all([
    closed,
    forward(child.stdout, output.stdout),
    forward(child.stderr, output.stderr),
  ])
    .then(([[status]]) => status ?? 1)
    .catch(async (error) => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed.catch(() => {});
      throw error;
    });
}
