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
 * object, as TypeScript reads an empty config. The work grows with the length of the text.
 *
 * Returns the value, or null when TypeScript would report an error for the text. It never throws.
 */
export function parseJsonWithComments(text: string): { value: unknown } | null {
  const json = toPlainJson(text);
  if (json === null) return null;
  if (json.trim() === '') return { value: {} };
  try {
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

// The text as plain JSON, or null when a string or a block comment never closes, or a string holds
// an escape TypeScript reports.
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
    if (char === '/' && text.charAt(index + 1) === '/') {
      // A space keeps two values the comment stood between apart.
      out.push(' ');
      index = lineCommentEnd(text, index + 2);
      continue;
    }
    if (char === '/' && text.charAt(index + 1) === '*') {
      const end = text.indexOf('*/', index + 2);
      if (end === -1) return null;
      out.push(' ');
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
      out.push(' ');
    } else {
      keep(char);
    }
    index += 1;
  }
  return out.join('');
}
