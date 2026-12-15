/**
 * `usabl verify calibration` on the command line: the --transcripts flag, the flags it refuses,
 * and the run with no reader capture, which claims nothing, writes nothing, and opens no browser.
 */
import { access } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../../src/cli.js';
import { CALIBRATION_REPORT_PATH } from '../../../src/measure/calibration/report.js';
import { parseCliArgs } from '../../../src/surfaces/cli.js';
import { preflightCli } from '../../../src/surfaces/cli-commands.js';

describe('parsing usabl verify calibration', () => {
  it('reads every --transcripts file', () => {
    expect(parseCliArgs(['verify', 'calibration', '--transcripts', 'run-1.json', 'run-2.json', '--json'])).toMatchObject({
      command: 'verify',
      verifySubcommand: 'calibration',
      transcripts: ['run-1.json', 'run-2.json'],
      json: true,
    });
  });

  it('leaves transcripts null when the flag is not given', () => {
    expect(parseCliArgs(['verify', 'calibration']).transcripts).toBeNull();
  });

  it('refuses --transcripts with no file', () => {
    expect(() => parseCliArgs(['verify', 'calibration', '--transcripts'])).toThrow('--transcripts requires at least one file');
  });

  it('accepts --transcripts on verify in the preflight', () => {
    expect(preflightCli(['verify', 'calibration', '--transcripts', 'a.json'])).toBeNull();
  });
});

describe('usabl verify calibration from the command line', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function capture(): { out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      err.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    return { out, err };
  }

  it('with no reader capture says so, exits 3, and writes no report', async () => {
    const { out, err } = capture();
    expect(await main(['verify', 'calibration'])).toBe(3);
    const text = err.join('');
    expect(text).toContain('No screen reader capture is available, so no agreement was measured');
    expect(text).toContain('orca: not implemented');
    expect(text).toContain('nvda: not implemented');
    expect(text).toContain('voiceover: not implemented');
    expect(text).not.toMatch(/\d+ of \d+|\d+%/);
    expect(out.join('')).toBe('');
    await expect(access(CALIBRATION_REPORT_PATH)).rejects.toThrow();
  });

  it('refuses a recorded file it cannot read, by name', async () => {
    const { err } = capture();
    expect(await main(['verify', 'calibration', '--transcripts', 'no-such-capture.json'])).toBe(2);
    expect(err.join('')).toContain('no-such-capture.json');
  });

  it('refuses --app and --screen on calibration, and --transcripts on sensitivity', async () => {
    const { err } = capture();
    expect(await main(['verify', 'calibration', '--app'])).toBe(2);
    expect(await main(['verify', 'sensitivity', '--transcripts', 'a.json'])).toBe(2);
    const text = err.join('');
    expect(text).toContain('--app and --screen belong to usabl verify sensitivity');
    expect(text).toContain('--transcripts belongs to usabl verify calibration');
  });

  it('names both subcommands when the subcommand is unknown', async () => {
    const { err } = capture();
    expect(await main(['verify', 'speed'])).toBe(2);
    expect(err.join('')).toContain('verify has two subcommands: usabl verify sensitivity and usabl verify calibration');
  });
});
