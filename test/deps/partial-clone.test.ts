import { describe, expect, it } from 'vitest';
import { promisorRemote } from '../../src/deps/partial-clone.js';

describe('promisorRemote', () => {
  it('names the remote extensions.partialclone names, before any promisor setting', () => {
    expect(promisorRemote('remote.backup.promisor true\nextensions.partialclone origin\n')).toBe('origin');
  });

  it('names the first remote whose promisor setting is true', () => {
    expect(promisorRemote('remote.old.promisor false\nremote.up stream.promisor true\nremote.other.promisor true\n')).toBe('up stream');
    expect(promisorRemote('remote.origin.promisor\n')).toBe('origin');
  });

  it('reads a clone with no such line, or only false settings, as full', () => {
    expect(promisorRemote('')).toBeNull();
    for (const value of ['false', 'no', 'off', '0', 'FALSE']) {
      expect(promisorRemote(`remote.origin.promisor ${value}\n`)).toBeNull();
    }
    expect(promisorRemote('extensions.partialclone \n')).toBeNull();
  });
});
