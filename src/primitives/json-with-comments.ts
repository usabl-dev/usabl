/**
 * Reads JSON that may hold comments and trailing commas, the format of tsconfig.json and
 * jsconfig.json. JSON.parse refuses both, and most real tsconfig files hold a comment.
 *
 * One pass over the text removes line comments, block comments, and a comma that comes last in an
 * object or an array, all outside strings, and skips a byte order mark at the start. The rest goes
 * to JSON.parse. String contents are kept as written, so "@app/*", "http://host" and ",}" inside a
 * string stay as they are. The work grows with the length of the text.
 *
 * Returns the value, or null when the text is still not valid JSON. It never throws.
 */
export function parseJsonWithComments(text: string): { value: unknown } | null {
  const stripped = stripCommentsAndTrailingCommas(text);
  if (stripped === null) return null;
  try {
    return { value: JSON.parse(stripped) as unknown };
  } catch {
    return null;
  }
}

function isJsonSpace(char: string): boolean {
  return char === ' ' || char === '\t' || isLineBreak(char);
}

// The line breaks TypeScript knows: a line feed, a carriage return, U+2028, and U+2029. Each ends a
// line comment.
function isLineBreak(char: string): boolean {
  return char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029';
}

// Where the line comment that starts at `from` ends: at the first line break, or at the end.
function lineCommentEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && !isLineBreak(text.charAt(end))) end += 1;
  return end;
}

// The text with comments and trailing commas removed, or null when a string or a block comment
// never closes.
function stripCommentsAndTrailingCommas(text: string): string | null {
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
  let index = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (index < text.length) {
    const char = text.charAt(index);
    if (char === '"') {
      // A string runs to the next quote that no backslash escapes.
      let end = index + 1;
      while (end < text.length && text.charAt(end) !== '"') {
        end += text.charAt(end) === '\\' ? 2 : 1;
      }
      if (end >= text.length) return null;
      keep(text.slice(index, end + 1));
      index = end + 1;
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
    if (isJsonSpace(char)) {
      // JSON.parse reads only four space characters, so U+2028 and U+2029 become a space.
      out.push(char === '\u2028' || char === '\u2029' ? ' ' : char);
    } else {
      keep(char);
    }
    index += 1;
  }
  return out.join('');
}
