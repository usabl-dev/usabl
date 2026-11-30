/**
 * Names read from a tree or a folder are kept by their bytes. A name that is valid UTF-8 reads as
 * its text; each byte of a name that is not valid UTF-8 reads as one lone surrogate, which no valid
 * name decodes to, so two names never share a key. foldName gives the key under which a checkout
 * that ignores case, as macOS and Windows do by default, opens a name.
 */
import { describe, expect, it } from 'vitest';
import { foldName, isWellFormedName, nameFromBytes, nameToBytes, printableName } from '../../src/primitives/tree-names.js';

const bytes = (text: string): Buffer => Buffer.from(text, 'latin1');

describe('nameFromBytes', () => {
  it('reads a valid UTF-8 name as its text', () => {
    for (const name of ['policy', 'pólicy', 'pólicy'.normalize('NFD'), 'K', 'a b', '😀.json', '�']) {
      expect(nameFromBytes(Buffer.from(name, 'utf8'))).toBe(name);
    }
  });

  it('keeps two names apart that a lossy decoding reads the same', () => {
    const first = nameFromBytes(bytes('p\xff.json'));
    const second = nameFromBytes(bytes('p\xfe.json'));
    expect(first).not.toBe(second);
    expect(first).not.toContain('�');
    expect(Buffer.from(bytes('p\xff.json')).toString('utf8')).toBe(Buffer.from(bytes('p\xfe.json')).toString('utf8'));
  });

  it('never reads a name that is not valid UTF-8 as a valid one', () => {
    // The bytes of U+FFFD, and a name with a bad byte, read differently.
    expect(nameFromBytes(Buffer.from('p�', 'utf8'))).not.toBe(nameFromBytes(bytes('p\xff')));
    // An encoded surrogate, an overlong form, and a cut sequence are not valid UTF-8.
    for (const raw of ['\xed\xa0\x80', '\xc0\xaf', '\xe2\x82', '\xf4\x90\x80\x80', '\x80']) {
      const name = nameFromBytes(bytes(raw));
      expect(isWellFormedName(name)).toBe(false);
    }
  });

  it('gives the bytes back exactly, for any bytes', () => {
    let seed = 7;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    const seen = new Map<string, string>();
    for (let round = 0; round < 5000; round += 1) {
      const raw = Buffer.alloc(1 + (next() % 8));
      for (let i = 0; i < raw.length; i += 1) {
        // Mostly high bytes, so most names hold sequences that are not valid UTF-8.
        raw[i] = next() % 4 === 0 ? 0x20 + (next() % 0x5f) : 0x80 + (next() % 0x80);
      }
      const name = nameFromBytes(raw);
      expect(nameToBytes(name).equals(raw)).toBe(true);
      // Two byte strings never share a name.
      const earlier = seen.get(name);
      if (earlier !== undefined) {
        expect(earlier).toBe(raw.toString('hex'));
      }
      seen.set(name, raw.toString('hex'));
    }
  });
});

describe('printableName', () => {
  it('escapes each byte that is not valid UTF-8 and keeps the rest', () => {
    expect(printableName(nameFromBytes(bytes('policy/p\xfe.json')))).toBe('policy/p\\xfe.json');
    expect(printableName('pólicy/a.json')).toBe('pólicy/a.json');
    expect(printableName(nameFromBytes(bytes('\xff\xfe')))).not.toContain('�');
  });
});

describe('foldName', () => {
  const same = (a: string, b: string): boolean => foldName(a) === foldName(b);

  it('folds letter case', () => {
    expect(same('policy', 'POLICY')).toBe(true);
    expect(same('a', 'A')).toBe(true);
    expect(same('Reqs[1]', 'reqs[1]')).toBe(true);
  });

  it('folds the letters Unicode case folding joins', () => {
    expect(same('k', 'K')).toBe(true); // Kelvin sign
    expect(same('σ', 'ς')).toBe(true); // sigma and final sigma
    expect(same('Σ', 'ς')).toBe(true);
    expect(same('ß', 'ẞ')).toBe(true); // sharp s and capital sharp s
    expect(same('Å', 'Å')).toBe(true); // A with ring and the angstrom sign
    expect(same('Ꭰ', 'ꭰ')).toBe(true); // Cherokee
  });

  it('reads the composed and the decomposed form of a name alike', () => {
    expect(same('pólicy', 'pólicy'.normalize('NFD'))).toBe(true);
    expect(same('PÓLICY', 'pólicy'.normalize('NFD'))).toBe(true);
  });

  it('keeps different names apart', () => {
    expect(same('policy', 'policies')).toBe(false);
    expect(same('a', 'b')).toBe(false);
    expect(same(nameFromBytes(bytes('p\xff')), nameFromBytes(bytes('p\xfe')))).toBe(false);
    expect(same(nameFromBytes(bytes('p\xff')), 'p�')).toBe(false);
  });

  it('joins every pair that a case-insensitive regular expression joins, among cased letters', () => {
    // The regular expression engine folds with Unicode simple case folding.
    const letters: string[] = [];
    for (let code = 0; code <= 0x1ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const letter = String.fromCodePoint(code);
      if (/\p{Changes_When_Casefolded}/u.test(letter)) letters.push(letter);
    }
    const byLower = new Map<string, string[]>();
    for (const letter of letters) {
      byLower.set(letter.toLowerCase(), [...(byLower.get(letter.toLowerCase()) ?? []), letter]);
    }
    for (const letter of letters) {
      const fold = new RegExp(`^${letter.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&')}$`, 'iu');
      const candidates = [letter.toLowerCase(), letter.toUpperCase(), ...(byLower.get(letter.toLowerCase()) ?? [])];
      for (const other of new Set(candidates)) {
        if (fold.test(other)) {
          expect(same(letter, other), `${letter} and ${other}`).toBe(true);
        }
      }
    }
  });
});
