import { Readable } from 'node:stream';
import { expect, it } from 'vitest';
import { readStdin } from '../../src/surfaces/read-stdin.js';

it('preserves text when a UTF-8 character spans two input chunks', async () => {
  const input = Readable.from([Buffer.from([0x63, 0x61, 0x66, 0xc3]), Buffer.from([0xa9])]);
  expect(await readStdin(input)).toBe('café');
});
