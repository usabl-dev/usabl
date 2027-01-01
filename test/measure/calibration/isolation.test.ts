/**
 * The calibration harness is measurement only: no module on the run or gate path imports it, the
 * CLI loads it only inside the verify command, and only the report module names the report file.
 */
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CALIBRATION_REPORT_PATH } from '../../../src/measure/calibration/report.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const CALIBRATION_DIR = 'src/measure/calibration/';

const VERDICT_ENTRY_POINTS = [
  'src/run.ts',
  'src/gate/index.ts',
  'src/deps/build.ts',
  'src/surfaces/stop-hook-runner.ts',
  'src/surfaces/stop-hook-bin.ts',
  'src/surfaces/playwright-helper.ts',
  'src/surfaces/vite-plugin.ts',
  'src/surfaces/webpack-plugin.ts',
  'src/surfaces/overlay-host.ts',
  'src/surfaces/policy-enforce.ts',
  'src/surfaces/pr-comment.ts',
  'src/judge/prepare.ts',
  'src/index.ts',
  'src/cli.ts',
  'src/cli-bin.ts',
];

// Static imports and re-exports only. A dynamic import() is not followed; the CLI test below pins
// where the CLI's dynamic imports of the harness sit.
const STATIC_IMPORT = /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]|(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;

async function staticImports(file: string): Promise<string[]> {
  const source = await readFile(join(ROOT, file), 'utf8');
  const found: string[] = [];
  for (const match of source.matchAll(STATIC_IMPORT)) {
    const specifier = match[1] ?? match[2] ?? '';
    if (!specifier.startsWith('.')) continue;
    found.push(relative(ROOT, resolve(ROOT, dirname(file), specifier)).replace(/\.js$/, '.ts'));
  }
  return found;
}

async function reachable(entry: string): Promise<Set<string>> {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() ?? '';
    if (seen.has(file)) continue;
    seen.add(file);
    for (const next of await staticImports(file)) {
      if (!seen.has(next)) queue.push(next);
    }
  }
  return seen;
}

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(join(ROOT, dir), { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)));
}

describe('no run or gate path reaches the calibration harness', () => {
  it.each(VERDICT_ENTRY_POINTS)('%s imports no calibration module', async (entry) => {
    const files = [...(await reachable(entry))];
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => file.startsWith(CALIBRATION_DIR))).toEqual([]);
  });

  it('no gate or provider module imports a calibration module', async () => {
    const entries = [...(await sourceFiles('src/gate')), ...(await sourceFiles('src/providers')), ...(await sourceFiles('src/voicing'))];
    expect(entries.length).toBeGreaterThan(10);
    for (const entry of entries) {
      const files = [...(await reachable(entry))];
      expect(files.filter((file) => file.startsWith(CALIBRATION_DIR)), entry).toEqual([]);
    }
  });

  it('follows imports through files, so a calibration import would be found', async () => {
    const files = await reachable('src/measure/calibration/command.ts');
    expect(files.has('src/measure/calibration/report.ts')).toBe(true);
    expect(files.has('src/surfaces/scrub.ts')).toBe(true);
  });

  it('no command module loads calibration, even by dynamic import', async () => {
    const commands = await sourceFiles('src/commands');
    expect(commands).toContain('src/commands/check.ts');
    for (const file of commands) {
      expect(await readFile(join(ROOT, file), 'utf8'), file).not.toContain('measure/calibration/');
    }
  });

  it('the CLI loads the calibration modules only inside the verify command', async () => {
    const source = await readFile(join(ROOT, 'src/cli.ts'), 'utf8');
    const start = source.indexOf('async function runVerify(');
    const end = source.indexOf('export async function main(');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const mentions = [...source.matchAll(/measure\/calibration\//g)].map((match) => match.index ?? -1);
    expect(mentions.length).toBeGreaterThan(0);
    for (const at of mentions) {
      expect(at > start && at < end, `measure/calibration is named outside runVerify at ${at}`).toBe(true);
    }
  });

  it('only the report module names the report file', async () => {
    const naming: string[] = [];
    for (const file of await sourceFiles('src')) {
      const source = await readFile(join(ROOT, file), 'utf8');
      if (source.includes('calibration.json')) naming.push(file);
    }
    expect(naming).toEqual(['src/measure/calibration/report.ts']);
    expect(CALIBRATION_REPORT_PATH).toBe('.usabl/calibration.json');
  });
});
