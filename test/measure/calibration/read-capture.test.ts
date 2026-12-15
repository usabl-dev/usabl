/**
 * Reading a recorded capture file: a named pipe or a device is refused at once instead of
 * blocking or filling memory, and a file over the size limit is refused before it is read.
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_CAPTURE_FILE_BYTES, readCaptureFile } from '../../../src/measure/calibration/command.js';

let root = '';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'usabl-calibration-read-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('readCaptureFile', () => {
  it('reads a regular file', async () => {
    await writeFile(join(root, 'run-1.json'), '{"basis":"synthetic"}');
    expect(await readCaptureFile(join(root, 'run-1.json'))).toBe('{"basis":"synthetic"}');
  });

  it('refuses a named pipe at once, without waiting for a writer', async () => {
    execFileSync('mkfifo', [join(root, 'pipe')]);
    await expect(readCaptureFile(join(root, 'pipe'))).rejects.toThrow('not a regular file');
  }, 5000);

  it('refuses a device that never ends', async () => {
    await expect(readCaptureFile('/dev/zero')).rejects.toThrow('not a regular file');
  }, 5000);

  it('refuses a file over the size limit before reading it', async () => {
    await writeFile(join(root, 'big.json'), '');
    await truncate(join(root, 'big.json'), MAX_CAPTURE_FILE_BYTES + 1);
    await expect(readCaptureFile(join(root, 'big.json'))).rejects.toThrow(`larger than ${MAX_CAPTURE_FILE_BYTES} bytes`);
  });
});
