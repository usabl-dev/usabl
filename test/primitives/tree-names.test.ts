/**
 * Names read from a tree or a folder are kept by their bytes. A name that is valid UTF-8 reads as
 * its text; each byte of a name that is not valid UTF-8 reads as one lone surrogate, which no valid
 * name decodes to, so two names never share a key. foldName gives the key under which a checkout
 * that ignores case, as macOS and Windows do by default, opens a name.
 */
import { describe, expect, it } from 'vitest';
import {
  foldName,
  isWellFormedName,
  nameFromBytes,
  nameToBytes,
  printableName,
  REPLACEMENT_CHARACTER,
} from '../../src/primitives/tree-names.js';

const bytes = (text: string): Buffer => Buffer.from(text, 'latin1');
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);

const COMPOSED = `p${cp(0xf3)}licy`; // policy with o acute, one code point
const DECOMPOSED = COMPOSED.normalize('NFD');
const KELVIN = cp(0x212a);

describe('nameFromBytes', () => {
  it('reads a valid UTF-8 name as its text', () => {
    for (const name of ['policy', COMPOSED, DECOMPOSED, KELVIN, 'a b', `${cp(0x1f600)}.json`, REPLACEMENT_CHARACTER]) {
      expect(nameFromBytes(Buffer.from(name, 'utf8'))).toBe(name);
    }
  });

  it('keeps two names apart that a lossy decoding reads the same', () => {
    const first = nameFromBytes(bytes('p\xff.json'));
    const second = nameFromBytes(bytes('p\xfe.json'));
    expect(first).not.toBe(second);
    expect(first).not.toContain(REPLACEMENT_CHARACTER);
    expect(bytes('p\xff.json').toString('utf8')).toBe(bytes('p\xfe.json').toString('utf8'));
  });

  it('never reads a name that is not valid UTF-8 as a valid one', () => {
    // The bytes of U+FFFD, and a name with a bad byte, read differently.
    expect(nameFromBytes(Buffer.from(`p${REPLACEMENT_CHARACTER}`, 'utf8'))).not.toBe(nameFromBytes(bytes('p\xff')));
    // An encoded surrogate, an overlong form, a cut sequence, a code point past U+10FFFF, and a
    // lone continuation byte are not valid UTF-8.
    for (const raw of ['\xed\xa0\x80', '\xc0\xaf', '\xe2\x82', '\xf4\x90\x80\x80', '\x80']) {
      expect(isWellFormedName(nameFromBytes(bytes(raw)))).toBe(false);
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
    expect(printableName(`${COMPOSED}/a.json`)).toBe(`${COMPOSED}/a.json`);
    expect(printableName(nameFromBytes(bytes('\xff\xfe')))).not.toContain(REPLACEMENT_CHARACTER);
  });

  it('prints a real name that holds the text of an escape apart from the byte it names', () => {
    const byteName = nameFromBytes(bytes('policy/p\xfe.json'));
    const realName = 'policy/p\\xfe.json';
    expect(printableName(realName)).toBe('policy/p\\x5cxfe.json');
    expect(printableName(realName)).not.toBe(printableName(byteName));
  });

  it('prints every name in a set of look-alike names differently', () => {
    const names = [
      nameFromBytes(bytes('p\xfe.json')),
      'p\\xfe.json',
      'p\\x5cxfe.json',
      nameFromBytes(bytes('p\\\xfe.json')),
      'p\\\\xfe.json',
      `p${String.fromCharCode(0xd800)}.json`,
      'p\\ud800.json',
      'p.json',
    ];
    const printed = names.map(printableName);
    expect(new Set(printed).size).toBe(names.length);
  });

  it('keeps a name with no backslash and no bad byte as it is', () => {
    expect(printableName('a/b c/d.json')).toBe('a/b c/d.json');
    expect(printableName(`${DECOMPOSED}/a.json`)).toBe(`${DECOMPOSED}/a.json`);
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
    expect(same('k', KELVIN)).toBe(true);
    expect(same(cp(0x3c3), cp(0x3c2))).toBe(true); // sigma and final sigma
    expect(same(cp(0x3a3), cp(0x3c2))).toBe(true); // capital sigma and final sigma
    expect(same(cp(0xdf), cp(0x1e9e))).toBe(true); // sharp s and capital sharp s
    expect(same(cp(0xc5), cp(0x212b))).toBe(true); // A with ring and the angstrom sign
    expect(same(cp(0x13a0), cp(0xab70))).toBe(true); // a Cherokee capital and small letter
  });

  it('reads the composed and the decomposed form of a name alike', () => {
    expect(same(COMPOSED, DECOMPOSED)).toBe(true);
    expect(same(COMPOSED.toUpperCase(), DECOMPOSED)).toBe(true);
  });

  it('keeps different names apart', () => {
    expect(same('policy', 'policies')).toBe(false);
    expect(same('a', 'b')).toBe(false);
    expect(same(nameFromBytes(bytes('p\xff')), nameFromBytes(bytes('p\xfe')))).toBe(false);
    expect(same(nameFromBytes(bytes('p\xff')), `p${REPLACEMENT_CHARACTER}`)).toBe(false);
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
