/**
 * Names of files and folders as git and the file system store them: bytes, which need not be
 * valid UTF-8. A listing keys each name by nameFromBytes, so two names never share a key, and a
 * name is opened or looked up again by nameToBytes of its key. A lossy decoding reads every bad
 * byte as U+FFFD, so `p\xfe.json` and `p\xff.json` both read as `p`, U+FFFD, `.json`, and a
 * listing keyed that way kept one of them.
 */
import { isUtf8 } from 'node:buffer';

/** U+FFFD, the character a lossy UTF-8 decoding gives for each byte it cannot read. */
export const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd);

const ASCII_NAME = /^[\x00-\x7f]*$/u;

// The lone surrogate a byte that is not part of valid UTF-8 reads as: U+DC80 to U+DCFF. A valid
// UTF-8 sequence never decodes to a surrogate, so no valid name holds one.
const ESCAPE_BASE = 0xdc00;
const FIRST_ESCAPE = 0xdc80;
const LAST_ESCAPE = 0xdcff;

// A lone surrogate. With the u flag, a surrogate pair is one code point and never matches.
const LONE_SURROGATE = /\p{Cs}/u;

/** Whether the text holds no lone surrogate: a key from a valid UTF-8 name, or any plain text. */
export function isWellFormedName(name: string): boolean {
  return !LONE_SURROGATE.test(name);
}

// The length of the valid UTF-8 sequence that starts at the byte, or 0 when none does. This is
// the table of well-formed sequences in the Unicode standard (table 3-7): no overlong form, no
// surrogate, and nothing past U+10FFFF.
function sequenceLength(bytes: Uint8Array, at: number): number {
  const first = bytes[at] ?? 0;
  const byte = (offset: number): number => (at + offset < bytes.length ? (bytes[at + offset] ?? 0) : -1);
  const follows = (offset: number, low = 0x80, high = 0xbf): boolean => byte(offset) >= low && byte(offset) <= high;
  if (first < 0x80) return 1;
  if (first >= 0xc2 && first <= 0xdf) return follows(1) ? 2 : 0;
  if (first === 0xe0) return follows(1, 0xa0) && follows(2) ? 3 : 0;
  if (first === 0xed) return follows(1, 0x80, 0x9f) && follows(2) ? 3 : 0;
  if (first >= 0xe1 && first <= 0xef) return follows(1) && follows(2) ? 3 : 0;
  if (first === 0xf0) return follows(1, 0x90) && follows(2) && follows(3) ? 4 : 0;
  if (first >= 0xf1 && first <= 0xf3) return follows(1) && follows(2) && follows(3) ? 4 : 0;
  if (first === 0xf4) return follows(1, 0x80, 0x8f) && follows(2) && follows(3) ? 4 : 0;
  return 0;
}

/**
 * A name's key: its text when the bytes are valid UTF-8, the same text a UTF-8 read gives. Each
 * byte that is not part of a valid sequence reads as one lone surrogate, U+DC80 to U+DCFF, which
 * no valid name holds. So two byte strings never give the same key, and nameToBytes gives the
 * bytes back.
 */
export function nameFromBytes(bytes: Uint8Array): string {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (isUtf8(buffer)) {
    return buffer.toString('utf8');
  }
  let text = '';
  let at = 0;
  while (at < buffer.length) {
    const length = sequenceLength(buffer, at);
    if (length === 0) {
      text += String.fromCharCode(ESCAPE_BASE + (buffer[at] ?? 0));
      at += 1;
    } else {
      text += buffer.toString('utf8', at, at + length);
      at += length;
    }
  }
  return text;
}

/**
 * The bytes a key names: the UTF-8 bytes of its text, with each lone surrogate from U+DC80 to
 * U+DCFF read back as the byte it stands for. Any other lone surrogate is written as U+FFFD, as
 * Node writes it.
 */
export function nameToBytes(name: string): Buffer {
  if (isWellFormedName(name)) {
    return Buffer.from(name, 'utf8');
  }
  const pieces: Buffer[] = [];
  for (const character of name) {
    const code = character.charCodeAt(0);
    if (character.length === 1 && code >= FIRST_ESCAPE && code <= LAST_ESCAPE) {
      pieces.push(Buffer.of(code - ESCAPE_BASE));
    } else {
      pieces.push(Buffer.from(character, 'utf8'));
    }
  }
  return Buffer.concat(pieces);
}

/**
 * A key as a person reads it: each byte that is not valid UTF-8 as `\x` and two hex digits, such
 * as `p\xfe.json`, never as U+FFFD, and each backslash in the name itself as `\x5c`. So every
 * backslash printed starts an escape, and two different names never print the same: a real name
 * that holds the text `\xfe` prints as `p\x5cxfe.json`. A name with no backslash and no bad byte
 * prints as it is.
 */
export function printableName(name: string): string {
  if (isWellFormedName(name) && !name.includes('\\')) {
    return name;
  }
  let text = '';
  for (const character of name) {
    const code = character.charCodeAt(0);
    if (character === '\\') {
      text += '\\x5c';
    } else if (character.length === 1 && code >= 0xd800 && code <= 0xdfff) {
      text += code >= FIRST_ESCAPE && code <= LAST_ESCAPE
        ? `\\x${(code - ESCAPE_BASE).toString(16).padStart(2, '0')}`
        : `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      text += character;
    }
  }
  return text;
}

/**
 * The key under which a checkout that ignores case opens a name, as macOS and Windows do by
 * default. Two names with the same key can be one file there. It folds each character on its own,
 * lower case of upper case of lower case, so every pair Unicode simple case folding joins has one
 * key (the Kelvin sign and k, final sigma and sigma, capital sharp s and sharp s), and so do a few
 * pairs only full folding joins (sharp s and ss). It also reads the composed and the decomposed
 * form of a letter alike, as macOS does. A key that joins more names only guards more, so the
 * fold is wide on purpose. Each byte that is not valid UTF-8 stays as it is.
 */
export function foldName(name: string): string {
  if (ASCII_NAME.test(name)) {
    return name.toLowerCase();
  }
  let folded = '';
  for (const character of name.normalize('NFD')) {
    folded += character.toLowerCase().toUpperCase().toLowerCase();
  }
  return folded.normalize('NFD');
}
