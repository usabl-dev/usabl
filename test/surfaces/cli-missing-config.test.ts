/**
 * A run with no usabl.config.json cannot be run as asked: usabl is not set up in this folder yet,
 * and the message says to run usabl init or pass --config. That is a refusal (exit 2), the code a
 * command gives for a request it cannot run, not a run that failed (exit 4). Both are failures,
 * so neither can read as a pass.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exitCodeForUncaught, main } from '../../src/cli.js';

describe('a command run with no usabl.config.json', () => {
  let workspace: string;
  let originalCwd: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    workspace = await mkdtemp(join(tmpdir(), 'usabl-no-config-'));
    process.chdir(workspace);
    vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as typeof process.stdout.write);
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    await rm(workspace, { recursive: true, force: true });
  });

  async function exitOf(argv: string[]): Promise<{ code: number; message: string }> {
    try {
      return { code: await main(argv), message: '' };
    } catch (err) {
      return { code: exitCodeForUncaught(err), message: err instanceof Error ? err.message : String(err) };
    }
  }

  const commands: string[][] = [
    [],
    ['check'],
    ['check', '--self-check'],
    ['check', '--json'],
    ['brief'],
    ['baseline'],
    ['floor', 'prune'],
    ['drift', 'routes'],
    ['drift', 'design'],
    ['docs'],
    ['history', 'record', '--out', 'record.json'],
    ['session'],
  ];

  for (const argv of commands) {
    it(`exits 2 and names the fix for usabl ${argv.join(' ') || '(no command)'}`, async () => {
      const { code, message } = await exitOf(argv);
      expect(message).toMatch(/usabl\.config\.json not found\. Run "usabl init" to draft it, or pass --config <path>\./u);
      expect(code).toBe(2);
    });
  }

  it('exits 2 for a --config path that names no file', async () => {
    const { code, message } = await exitOf(['check', '--config', 'team/usabl.config.json']);
    expect(message).toContain('not found. Check the path given to --config');
    expect(code).toBe(2);
  });

  it('still exits 4 for any other error that escapes a command', () => {
    expect(exitCodeForUncaught(new Error('git failed'))).toBe(4);
    expect(exitCodeForUncaught('not an error')).toBe(4);
  });
});
