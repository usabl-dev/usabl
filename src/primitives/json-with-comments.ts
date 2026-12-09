/**
 * Reads the text of a tsconfig.json or jsconfig.json the way TypeScript reads it: JSON that may
 * hold comments and trailing commas. JSON.parse refuses both, and most real tsconfig files hold a
 * comment.
 *
 * One pass over the text turns it into plain JSON, then JSON.parse reads it. Outside strings, the
 * pass removes line comments, block comments, and a comma that comes last in an object or an array,
 * and reads each space and line break TypeScript skips, such as a no-break space, a form feed, a
 * byte order mark, or U+2028, as a space. Each string is read with TypeScript's escapes, such as
 * \x41, \v, and \u{41}, and written back as JSON, so "@app/*", "http://host" and ",}" inside a
 * string stay as they are. A text that holds no value, only spaces and comments, reads as an empty
 * object, as TypeScript reads an empty config. The work grows with the length of the text, and no
 * step uses a pattern or a call that goes deeper as the text grows.
 *
 * Returns the value, or null when TypeScript would report an error for the text. It never throws.
 * A text too large for this process to hold as plain JSON, such as one of near a hundred million
 * control characters in a string, each written back as six, reads as null too.
 */
export function parseJsonWithComments(text: string): { value: unknown } | null {
  try {
    const json = toPlainJson(text);
    if (json === null) return null;
    if (json.trim() === '') return { value: {} };
    return { value: JSON.parse(json) as unknown };
  } catch {
    return null;
  }
}

// The line breaks TypeScript knows: a line feed, a carriage return, U+2028, and U+2029. Each ends a
// line comment.
function isLineBreak(char: string): boolean {
  return char === '\n' || char === '\r' || char === ' ' || char === ' ';
}

// The characters TypeScript skips between tokens: the line breaks and every space its scanner
// knows, which is more than the four JSON.parse reads.
function isSpace(char: string): boolean {
  if (isLineBreak(char)) return true;
  const code = char.charCodeAt(0);
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0xa0 ||
    code === 0x85 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200b) ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

// Where the line comment that starts at `from` ends: at the first line break, or at the end.
function lineCommentEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && !isLineBreak(text.charAt(end))) end += 1;
  return end;
}

const SIMPLE_ESCAPES = new Map<string, string>([
  ['b', '\b'],
  ['t', '\t'],
  ['n', '\n'],
  ['v', '\v'],
  ['f', '\f'],
  ['r', '\r'],
  ["'", "'"],
  ['"', '"'],
]);

const HEX_DIGIT = /^[0-9a-fA-F]$/u;

function isHexDigits(text: string, length: number): boolean {
  if (text.length !== length) return false;
  for (const char of text) if (!HEX_DIGIT.test(char)) return false;
  return true;
}

// The escape whose backslash is at `at`, read as TypeScript reads it in a string: its value and
// where it ends. Null where TypeScript reports an error: an octal escape such as \1, a \8 or \9, a
// \x or \u with too few hex digits, a \u{...} that never closes or is above U+10FFFF, and a
// backslash at the end of the text. Any other character after a backslash stands for itself, and a
// backslash before a line break joins the lines.
function readEscape(text: string, at: number): { value: string; end: number } | null {
  const next = text.charAt(at + 1);
  if (next === '') return null;
  if (next === '0' && !/^[0-9]$/u.test(text.charAt(at + 2))) return { value: '\0', end: at + 2 };
  if (/^[0-9]$/u.test(next)) return null;
  const simple = SIMPLE_ESCAPES.get(next);
  if (simple !== undefined) return { value: simple, end: at + 2 };
  if (next === 'x') {
    const digits = text.slice(at + 2, at + 4);
    return isHexDigits(digits, 2) ? { value: String.fromCharCode(parseInt(digits, 16)), end: at + 4 } : null;
  }
  if (next === 'u' && text.charAt(at + 2) === '{') {
    let close = at + 3;
    while (close < text.length && HEX_DIGIT.test(text.charAt(close))) close += 1;
    const digits = text.slice(at + 3, close);
    if (digits === '' || text.charAt(close) !== '}') return null;
    const code = parseInt(digits, 16);
    return code > 0x10ffff ? null : { value: String.fromCodePoint(code), end: close + 1 };
  }
  if (next === 'u') {
    const digits = text.slice(at + 2, at + 6);
    return isHexDigits(digits, 4) ? { value: String.fromCharCode(parseInt(digits, 16)), end: at + 6 } : null;
  }
  if (next === '\r') return { value: '', end: text.charAt(at + 2) === '\n' ? at + 3 : at + 2 };
  if (isLineBreak(next)) return { value: '', end: at + 2 };
  return { value: next, end: at + 2 };
}

// The double-quoted string whose quote is at `start`, read as TypeScript reads it: its value and
// where it ends. Null when it never closes, a line feed or carriage return comes before the closing
// quote, or an escape in it is one TypeScript reports.
function readString(text: string, start: number): { value: string; end: number } | null {
  let value = '';
  let from = start + 1;
  let index = from;
  while (index < text.length) {
    const char = text.charAt(index);
    if (char === '"') return { value: value + text.slice(from, index), end: index + 1 };
    if (char === '\n' || char === '\r') return null;
    if (char !== '\\') {
      index += 1;
      continue;
    }
    value += text.slice(from, index);
    const escape = readEscape(text, index);
    if (escape === null) return null;
    value += escape.value;
    index = escape.end;
    from = index;
  }
  return null;
}

// The number forms TypeScript reads with no error: hex, octal, and binary, and a decimal that may
// start or end with a dot, with single underscores between digits. A decimal with a leading zero,
// such as 01, is an error to TypeScript, and so is a BigInt such as 1n. The form is checked one
// character at a time. A pattern did this once, and it ran out of stack on a number of some
// millions of digits.
function isDecimalDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

function isHexDigit(char: string): boolean {
  return isDecimalDigit(char) || (char >= 'a' && char <= 'f') || (char >= 'A' && char <= 'F');
}

function isOctalDigit(char: string): boolean {
  return char >= '0' && char <= '7';
}

function isBinaryDigit(char: string): boolean {
  return char === '0' || char === '1';
}

// Where a run of digits that starts at `at` ends, with one underscore allowed between two digits.
// -1 when no digit is at `at`.
function digitRunEnd(form: string, at: number, isDigit: (char: string) => boolean): number {
  if (!isDigit(form.charAt(at))) return -1;
  let index = at + 1;
  while (index < form.length) {
    if (isDigit(form.charAt(index))) index += 1;
    else if (form.charAt(index) === '_' && isDigit(form.charAt(index + 1))) index += 2;
    else break;
  }
  return index;
}

const RADIX_DIGITS = new Map<string, (char: string) => boolean>([
  ['x', isHexDigit],
  ['o', isOctalDigit],
  ['b', isBinaryDigit],
]);

function isNumberForm(form: string): boolean {
  const radixDigit = form.charAt(0) === '0' ? RADIX_DIGITS.get(form.charAt(1).toLowerCase()) : undefined;
  if (radixDigit !== undefined) return digitRunEnd(form, 2, radixDigit) === form.length;
  let index: number;
  if (form.charAt(0) === '0') index = 1;
  else if (form.charAt(0) === '.') index = 0;
  else index = digitRunEnd(form, 0, isDecimalDigit);
  if (index === -1) return false;
  if (form.charAt(index) === '.') {
    const fraction = digitRunEnd(form, index + 1, isDecimalDigit);
    // A number that starts with a dot needs a digit after it. One that starts with a digit may end
    // with the dot, as 1. does.
    if (fraction === -1 && index === 0) return false;
    index = fraction === -1 ? index + 1 : fraction;
  }
  if (form.charAt(index) === 'e' || form.charAt(index) === 'E') {
    index += 1;
    if (form.charAt(index) === '+' || form.charAt(index) === '-') index += 1;
    index = digitRunEnd(form, index, isDecimalDigit);
    if (index === -1) return false;
  }
  return index === form.length;
}

// The number that starts at `start`, as JSON: its text and where it ends. Null when TypeScript
// reports an error for it. A number too large for a double is written as 1e999, which JSON.parse
// reads as Infinity, the value TypeScript gives it.
function readNumber(text: string, start: number): { json: string; end: number } | null {
  const radix = /^0[xXoObB]$/u.test(text.slice(start, start + 2));
  let end = start;
  while (end < text.length) {
    const char = text.charAt(end);
    const sign = (char === '+' || char === '-') && !radix && /^[eE]$/u.test(text.charAt(end - 1));
    if (!sign && !/^[\w.]$/u.test(char)) break;
    end += 1;
  }
  const form = text.slice(start, end);
  if (!isNumberForm(form)) return null;
  const value = Number(form.replace(/_/gu, ''));
  return { json: Number.isFinite(value) ? String(value) : '1e999', end };
}

function startsNumber(text: string, at: number): boolean {
  const char = text.charAt(at);
  return /^\d$/u.test(char) || (char === '.' && /^\d$/u.test(text.charAt(at + 1)));
}

// The text as plain JSON, or null when a string or a block comment never closes, a string holds an
// escape TypeScript reports, or a number has a form TypeScript reports.
function toPlainJson(text: string): string | null {
  const out: string[] = [];
  // Where in `out` the last character that is not white space sits, and the one before it. A comma
  // is removed only when a closing bracket follows it and a value comes before it, so "[,]" and
  // "{"a": 1,,}" stay invalid.
  let last = -1;
  let beforeLast = -1;
  const keep = (chars: string): void => {
    beforeLast = last;
    last = out.length;
    out.push(chars);
  };
  // A space keeps two values that a space or a comment stood between apart. After a minus sign it is
  // left out, since TypeScript reads "- 1" as -1 and JSON.parse refuses the space.
  const space = (): void => {
    if (last === -1 || out[last] !== '-') out.push(' ');
  };
  let index = 0;
  while (index < text.length) {
    const char = text.charAt(index);
    if (char === '"') {
      const read = readString(text, index);
      if (read === null) return null;
      keep(JSON.stringify(read.value));
      index = read.end;
      continue;
    }
    if (startsNumber(text, index)) {
      const read = readNumber(text, index);
      if (read === null) return null;
      keep(read.json);
      index = read.end;
      continue;
    }
    if (char === '/' && text.charAt(index + 1) === '/') {
      space();
      index = lineCommentEnd(text, index + 2);
      continue;
    }
    if (char === '/' && text.charAt(index + 1) === '*') {
      const end = text.indexOf('*/', index + 2);
      if (end === -1) return null;
      space();
      index = end + 2;
      continue;
    }
    if (char === '}' || char === ']') {
      const before = beforeLast === -1 ? '' : (out[beforeLast] ?? '');
      if (last !== -1 && out[last] === ',' && before !== '' && before !== '{' && before !== '[' && before !== ',') {
        out[last] = ' ';
      }
      keep(char);
      index += 1;
      continue;
    }
    if (isSpace(char)) {
      space();
    } else {
      keep(char);
    }
    index += 1;
  }
  return out.join('');
}
