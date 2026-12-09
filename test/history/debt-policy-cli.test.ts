/**
 * `usabl debt policy on|off` and `usabl baseline --due` through the CLI entry point, in a temp
 * folder. The policy command writes the config file it was pointed at and names that file. A due
 * date that cannot be read, or that has already passed, is refused before anything is scanned or
 * written.
 */
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli.js';
import { parseUsablConfig } from '../../src/intake/config.js';

const BASE = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};

function text(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

describe('usabl debt policy and usabl baseline --due on the command line', () => {
  let originalCwd = '';
  let workspace = '';
  let stdout: string[] = [];
  let stderr: string[] = [];

  beforeEach(async () => {
    originalCwd = process.cwd();
    workspace = await mkdtemp(join(tmpdir(), 'usabl-debt-policy-cli-'));
    process.chdir(workspace);
    stdout = [];
    stderr = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    await rm(workspace, { recursive: true, force: true });
  });

  it('writes debtPolicy.enforce in usabl.config.json and says so', async () => {
    await writeFile('usabl.config.json', text(BASE), 'utf8');

    expect(await main(['debt', 'policy', 'on'])).toBe(0);

    expect(parseUsablConfig(await readFile('usabl.config.json', 'utf8')).debtPolicy).toEqual({ enforce: true });
    expect(stdout.join('')).toContain('Turned the overdue debt policy on in usabl.config.json.');
    expect(stderr.join('')).toBe('');
  });

  it('writes the file --config names, and names that file', async () => {
    await writeFile('team.config.json', text({ ...BASE, debtPolicy: { enforce: true, maxAgeDays: 1 } }), 'utf8');

    expect(await main(['debt', 'policy', 'off', '--config', 'team.config.json'])).toBe(0);
    expect(parseUsablConfig(await readFile('team.config.json', 'utf8')).debtPolicy).toEqual({ enforce: false, maxAgeDays: 1 });
    expect(stdout.join('')).toContain('Turned the overdue debt policy off in team.config.json.');
    expect(stdout.join('')).not.toContain('usabl.config.json');
    expect(await readdir(workspace)).toEqual(['team.config.json']);

    stdout = [];
    expect(await main(['debt', 'policy', 'on', '--config', 'team.config.json'])).toBe(0);
    expect(stdout.join('')).toContain('older than 1 day,');
  });

  it('exits 2 and writes nothing when there is no config', async () => {
    expect(await main(['debt', 'policy', 'on'])).toBe(2);
    expect(stderr.join('')).toContain('there is no usabl.config.json. Run usabl init first.');
    expect(await readdir(workspace)).toEqual([]);
  });

  it('exits 2 and leaves a config it cannot read as it was', async () => {
    await writeFile('usabl.config.json', '{ not json', 'utf8');

    expect(await main(['debt', 'policy', 'on'])).toBe(2);
    expect(await readFile('usabl.config.json', 'utf8')).toBe('{ not json');
  });

  it.each(['2027-02-30', '0000-01-01', 'next week'])('refuses baseline --due %s, before anything is scanned or written', async (value) => {
    expect(await main(['baseline', '--due', value])).toBe(2);
    expect(stderr.join('')).toContain('--due must be a date such as 2027-03-01');
    expect(await readdir(workspace)).toEqual([]);
  });

  it('refuses a due date that has already passed, and says what it would block', async () => {
    expect(await main(['baseline', '--due', '2020-01-01'])).toBe(2);
    const message = stderr.join('');
    expect(message).toContain('--due 2020-01-01 has already passed');
    // The date is compared in UTC, so west of UTC in the evening "today" is already tomorrow's date.
    expect(message).toMatch(/\(today is \d{4}-\d{2}-\d{2} in UTC\)/u);
    expect(message).toContain('midnight UTC');
    expect(message).toContain('every pull request that touches its screens would be blocked');
    expect(message).toContain('Nothing was scanned or written.');
    expect(await readdir(workspace)).toEqual([]);
  });
});
