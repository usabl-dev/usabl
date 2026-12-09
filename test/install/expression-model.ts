/**
 * A model of how GitHub evaluates the time limit expressions usabl writes. It parses the
 * expression text and evaluates it for one value of a repository variable, in one of two readings:
 *
 * - "docs": the rules on GitHub's expressions page. A string compared with a number is read as a
 *   legal JSON number (here: what JSON.parse reads as a number), an empty string is 0, and
 *   anything else is NaN, which fails every comparison. contains and startsWith ignore case.
 *   fromJSON reads JSON. An unset variable reads as an empty string.
 * - "runner": the open-source actions/runner code. Comparisons read a string with
 *   ExpressionUtility.ParseNumber: .NET Trim, then .NET Double.TryParse (a sign, a decimal point,
 *   an exponent, and trailing NUL characters), then 0x hex and 0o octal. fromJSON reads with
 *   Newtonsoft's JsonTextReader: a leading 0 means octal or hex, a leading + is an error, a number
 *   ends at white space, and nothing after the first value is read. An unset variable is null.
 *
 * GitHub's page does not say which of && and || binds tighter, or that they give back one of
 * their operands. Both readings take that from the runner: ! binds tightest, then comparisons,
 * then ==, then &&, then ||, and a && b || c gives b when a holds and b is not empty, else c.
 *
 * This is a model written from that code and that page. It has not been checked against a real
 * GitHub runner, and GitHub's own service, which reads a job's limit, may differ. Anything the
 * model does not cover throws, so a test that meets it fails rather than guessing.
 */

export type Reading = 'docs' | 'runner';

type Value = null | boolean | number | string | { json: 'array' | 'object' };

type Node =
  | { kind: 'literal'; value: Value }
  | { kind: 'variable'; name: string }
  | { kind: 'not'; operand: Node }
  | { kind: 'binary'; op: string; left: Node; right: Node }
  | { kind: 'call'; name: string; args: Node[] };

type Token = { kind: 'string'; text: string } | { kind: 'number'; value: number } | { kind: 'name'; text: string } | { kind: 'op'; text: string };

const OPERATORS = ['&&', '||', '>=', '<=', '==', '!=', '>', '<', '!', '(', ')', ','];

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i] ?? '';
    if (c === ' ') {
      i++;
      continue;
    }
    if (c === "'") {
      let text = '';
      i++;
      for (;;) {
        if (i >= source.length) throw new Error('model: unterminated string literal');
        if (source[i] === "'") {
          if (source[i + 1] === "'") {
            text += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        text += source[i];
        i++;
      }
      tokens.push({ kind: 'string', text });
      continue;
    }
    const number = /^[0-9]+/.exec(source.slice(i));
    if (number !== null) {
      tokens.push({ kind: 'number', value: Number(number[0]) });
      i += number[0].length;
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z_][A-Za-z0-9_-]*)*/.exec(source.slice(i));
    if (name !== null) {
      tokens.push({ kind: 'name', text: name[0] });
      i += name[0].length;
      continue;
    }
    const op = OPERATORS.find((candidate) => source.startsWith(candidate, i));
    if (op === undefined) throw new Error(`model: no token at ${JSON.stringify(source.slice(i, i + 10))}`);
    tokens.push({ kind: 'op', text: op });
    i += op.length;
  }
  return tokens;
}

// Binding strength, from the runner's lexical analyzer.
const PRECEDENCE: Record<string, number> = { '||': 5, '&&': 6, '==': 10, '!=': 10, '>': 11, '>=': 11, '<': 11, '<=': 11 };

function parse(source: string): Node {
  const tokens = tokenize(source);
  let at = 0;
  const peek = (): Token | undefined => tokens[at];
  const isOp = (text: string): boolean => {
    const token = peek();
    return token?.kind === 'op' && token.text === text;
  };
  const expect = (text: string): void => {
    if (!isOp(text)) throw new Error(`model: expected ${text}`);
    at++;
  };

  function primary(): Node {
    const token = peek();
    if (token === undefined) throw new Error('model: the expression ends too early');
    at++;
    if (token.kind === 'string') return { kind: 'literal', value: token.text };
    if (token.kind === 'number') return { kind: 'literal', value: token.value };
    if (token.kind === 'op' && token.text === '!') return { kind: 'not', operand: primary() };
    if (token.kind === 'op' && token.text === '(') {
      const inner = binary(0);
      expect(')');
      return inner;
    }
    if (token.kind === 'name') {
      if (token.text === 'true' || token.text === 'false') return { kind: 'literal', value: token.text === 'true' };
      if (token.text === 'null') return { kind: 'literal', value: null };
      if (isOp('(')) {
        at++;
        const args: Node[] = [];
        if (!isOp(')')) {
          args.push(binary(0));
          while (isOp(',')) {
            at++;
            args.push(binary(0));
          }
        }
        expect(')');
        return { kind: 'call', name: token.text, args };
      }
      if (token.text.startsWith('vars.') && token.text.split('.').length === 2) return { kind: 'variable', name: token.text.slice('vars.'.length) };
    }
    throw new Error(`model: does not cover ${JSON.stringify(token)}`);
  }

  function binary(minimum: number): Node {
    let left = primary();
    for (;;) {
      const token = peek();
      const strength = token?.kind === 'op' ? PRECEDENCE[token.text] : undefined;
      if (token?.kind !== 'op' || strength === undefined || strength <= minimum) return left;
      at++;
      left = { kind: 'binary', op: token.text, left, right: binary(strength) };
    }
  }

  const tree = binary(0);
  if (at !== tokens.length) throw new Error('model: text left after the expression');
  return tree;
}

// The characters .NET's Char.IsWhiteSpace accepts. String.Trim removes these, and Newtonsoft ends
// a number at one of them.
const DOTNET_WHITE_SPACE = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
  0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);
const isDotnetWhiteSpace = (c: string): boolean => DOTNET_WHITE_SPACE.has(c.charCodeAt(0));
const NUL = String.fromCharCode(0);

function dotnetTrim(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isDotnetWhiteSpace(text[start] ?? '')) start++;
  while (end > start && isDotnetWhiteSpace(text[end - 1] ?? '')) end--;
  return text.slice(start, end);
}

// .NET Double.TryParse with a leading sign, a decimal point, and an exponent allowed, in the
// invariant culture. It accepts NUL characters after the number. When the digits do not parse, it
// accepts the Infinity and NaN words in any case. undefined means it does not parse.
function dotnetParseDouble(text: string): number | undefined {
  const digits = /^([+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)\0*$/.exec(text);
  if (digits?.[1] !== undefined) return Number(digits[1]);
  const lower = text.toLowerCase();
  if (lower === 'infinity' || lower === '+infinity') return Number.POSITIVE_INFINITY;
  if (lower === '-infinity') return Number.NEGATIVE_INFINITY;
  if (lower === 'nan' || lower === '+nan' || lower === '-nan') return Number.NaN;
  return undefined;
}

// ExpressionUtility.ParseNumber in the runner.
function runnerParseNumber(raw: string): number {
  const text = dotnetTrim(raw);
  if (text === '') return 0;
  const parsed = dotnetParseDouble(text);
  if (parsed !== undefined) return parsed;
  const rest = text.slice(2);
  if (text[0] === '0' && text.length > 2 && text[1] === 'x' && /^[0-9a-fA-F]+$/.test(rest)) {
    // Int32 with the hex specifier: at most eight digits after leading zeros, read as a signed int.
    const significant = rest.replace(/^0+/, '');
    return significant.length <= 8 ? Number.parseInt(significant === '' ? '0' : significant, 16) | 0 : Number.NaN;
  }
  if (text[0] === '0' && text.length > 2 && text[1] === 'o' && /^[0-7]+$/.test(rest)) {
    // Convert.ToInt32 in base 8: an unsigned 32-bit value read as a signed int, or an error.
    const value = BigInt(`0o${rest}`);
    return value <= 0xffffffffn ? Number(BigInt.asIntN(32, value)) : Number.NaN;
  }
  if (text === 'Infinity') return Number.POSITIVE_INFINITY;
  if (text === '-Infinity') return Number.NEGATIVE_INFINITY;
  return Number.NaN;
}

// What GitHub's page says: a legal JSON number, an empty string is 0, anything else NaN.
function docsParseNumber(text: string): number {
  if (text === '') return 0;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'number' ? parsed : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

const NEWTONSOFT_NUMBER_CHARS = new Set('-+aAbBcCdDeEfFxX.0123456789');
const INT64_MAX = 9223372036854775807n;

// Newtonsoft's JToken.ReadFrom over a JsonTextReader, for a value that is a number. It reads one
// value and stops. Any other kind of value is outside this model and throws.
function newtonsoftReadNumber(text: string): number {
  let i = 0;
  while (i < text.length && (text[i] === NUL || isDotnetWhiteSpace(text[i] ?? ''))) i++;
  if (i >= text.length) throw new Error('fromJSON threw: Error reading JToken from JsonReader.');
  const first = text[i] ?? '';
  if (!(/^\p{N}$/u.test(first) || first === '-' || first === '.')) {
    if ('tfn"\'NI/u{[],)'.includes(first)) throw new Error(`model: fromJSON of a value that starts with ${first} is not covered`);
    throw new Error(`fromJSON threw: Unexpected character encountered while parsing value: ${first}.`);
  }
  if (first === '-' && text[i + 1] === 'I') throw new Error('model: fromJSON of -Infinity is not covered');
  let end = i;
  while (end < text.length) {
    const c = text[end] ?? '';
    if (c === NUL) break;
    if (NEWTONSOFT_NUMBER_CHARS.has(c)) {
      end++;
      continue;
    }
    if (isDotnetWhiteSpace(c) || ',}])/'.includes(c)) break;
    throw new Error(`fromJSON threw: Unexpected character encountered while parsing number: ${c}.`);
  }
  const number = text.slice(i, end);
  const invalid = (): Error => new Error(`fromJSON threw: Input string '${number}' is not a valid number.`);
  if (number.length === 1 && /^[0-9]$/.test(number)) return Number(number);
  const second = number[1] ?? '';
  if (number[0] === '0' && number.length > 1 && !'.eE'.includes(second)) {
    // Convert.ToInt64 in base 16 (with an optional 0x) or base 8.
    const hex = /^0[xX]([0-9a-fA-F]+)$/.exec(number);
    if (/^0x/i.test(number) && hex?.[1] === undefined) throw invalid();
    if (!/^0x/i.test(number) && !/^[0-7]+$/.test(number)) throw invalid();
    const value = hex?.[1] !== undefined ? BigInt(`0x${hex[1]}`) : BigInt(`0o${number}`);
    if (value > 0xffffffffffffffffn) throw invalid();
    return Number(BigInt.asIntN(64, value));
  }
  if (/^-?[0-9]+$/.test(number)) {
    const value = BigInt(number);
    if (value <= INT64_MAX && value >= -INT64_MAX - 1n) return Number(value);
    // A larger whole number becomes a BigInteger, unless it is longer than 380 characters.
    if (number.length > 380) throw new Error(`fromJSON threw: JSON integer ${number} is too large to parse.`);
    return Number(value);
  }
  // double.TryParse with NumberStyles.Float.
  if (/^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(number)) return Number(number);
  throw invalid();
}

function docsReadJson(text: string): Value {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`fromJSON threw: ${String(error)}`);
  }
  if (parsed === null || typeof parsed === 'boolean' || typeof parsed === 'number' || typeof parsed === 'string') return parsed;
  return { json: Array.isArray(parsed) ? 'array' : 'object' };
}

const isPrimitive = (value: Value): value is null | boolean | number | string => value === null || typeof value !== 'object';

function truthy(value: Value): boolean {
  if (value === null) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  if (typeof value === 'string') return value !== '';
  return true;
}

// Ordinal comparison that ignores case, one UTF-16 unit at a time.
const upper = (text: string): string =>
  Array.from({ length: text.length }, (_, i) => {
    const c = text[i] ?? '';
    const up = c.toUpperCase();
    return up.length === 1 ? up : c;
  }).join('');

export function evaluate(expression: string, reading: Reading, vars: Record<string, string>): Value {
  const inner = /^\$\{\{ (.*) \}\}$/s.exec(expression)?.[1];
  if (inner === undefined) throw new Error(`model: not an expression: ${expression}`);

  const toNumber = (value: Value): number => {
    if (value === null) return 0;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number') return value;
    if (typeof value === 'string') return reading === 'docs' ? docsParseNumber(value) : runnerParseNumber(value);
    return Number.NaN;
  };
  const toText = (value: null | boolean | number | string): string => {
    if (value === null) return '';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') {
      if (!Number.isInteger(value)) throw new Error('model: turning a fraction into text is not covered');
      return String(value);
    }
    return value;
  };
  const compare = (op: string, left: Value, right: Value): boolean => {
    if (typeof left === 'string' && typeof right === 'string') throw new Error('model: comparing two strings is not covered');
    if (!isPrimitive(left) || !isPrimitive(right)) throw new Error('model: comparing an array or object is not covered');
    const a = toNumber(left);
    const b = toNumber(right);
    if (Number.isNaN(a) || Number.isNaN(b)) return op === '!=';
    switch (op) {
      case '>':
        return a > b;
      case '>=':
        return a >= b;
      case '<':
        return a < b;
      case '<=':
        return a <= b;
      case '==':
        return a === b;
      default:
        return a !== b;
    }
  };

  const run = (node: Node): Value => {
    switch (node.kind) {
      case 'literal':
        return node.value;
      case 'variable':
        return vars[node.name] ?? (reading === 'docs' ? '' : null);
      case 'not':
        return !truthy(run(node.operand));
      case 'binary': {
        if (node.op === '&&') {
          const left = run(node.left);
          return truthy(left) ? run(node.right) : left;
        }
        if (node.op === '||') {
          const left = run(node.left);
          return truthy(left) ? left : run(node.right);
        }
        return compare(node.op, run(node.left), run(node.right));
      }
      case 'call': {
        const args = node.args.map(run);
        const [first, second] = args;
        if (node.name === 'fromJSON' && args.length === 1 && first !== undefined && isPrimitive(first)) {
          return reading === 'docs' ? docsReadJson(toText(first)) : newtonsoftReadNumber(toText(first));
        }
        if ((node.name === 'contains' || node.name === 'startsWith') && args.length === 2 && first !== undefined && second !== undefined) {
          if (!isPrimitive(first) || !isPrimitive(second)) throw new Error(`model: ${node.name} over an array is not covered`);
          const haystack = upper(toText(first));
          const needle = upper(toText(second));
          return node.name === 'contains' ? haystack.includes(needle) : haystack.startsWith(needle);
        }
        throw new Error(`model: the function ${node.name} is not covered`);
      }
    }
  };

  return run(parse(inner));
}

/**
 * The limit, in minutes, that a timeout-minutes expression gives for one value of its variable
 * (undefined: the variable is not set). A thrown fromJSON, or a result that is not a number,
 * throws.
 */
export function limitUnder(reading: Reading, expression: string, variable: string, value: string | undefined): number {
  const result = evaluate(expression, reading, value === undefined ? {} : { [variable]: value });
  if (typeof result !== 'number') throw new Error(`the limit is not a number: ${JSON.stringify(result)}`);
  return result;
}
