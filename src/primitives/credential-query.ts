/**
 * Finds URL parameter names that look like they name a credential.
 *
 * Screen ids and element keys keep URL queries, so floor keys match byte for byte. `usabl baseline`
 * uses this to refuse to write such an identity into the committed floor when a parameter name
 * looks like it holds a credential. It returns only words from the rule it was given, never text
 * from the input, so a caller that prints the result cannot print a key or a value.
 *
 * Where a parameter name is read:
 * - After `?` and `&`, a name matches with or without a value after it (`orders?token`).
 * - After `#` (the fragment) and `;` (a path parameter), a name matches only when `=` follows it,
 *   with or without a backslash before it. So `#access_token=...` and `;jsessionid=...` match, and
 *   a CSS id in a selector such as `input#session-timeout` does not.
 * A name is the run of letters, digits, `_`, `-`, `.`, `+`, `%`, `[`, and `]` after the mark.
 *
 * Each place is read in several forms: as written, with selector backslashes removed, and after
 * each pass of percent decoding, until the text stops changing or PERCENT_DECODE_PASSES is reached.
 * A value that is itself a URL is read the same way, because its own `?`, `#`, `;`, and `&` marks
 * start new names in the same text.
 *
 * How a name matches a rule, case-insensitive:
 * - `anywhere` words match when the name, with every character other than a letter or digit
 *   removed, contains them: `access_token`, `sessionid`, `api_key` (as `apikey`).
 * - `wholeWord` words match only as a whole word of the name. Words are split at any character
 *   other than a letter or digit, and where a lower case letter or digit meets an upper case one:
 *   `key`, `apiKey`, `auth.code`. `keyboard`, `zipcode`, and `design` do not match.
 */

export interface CredentialKeyRule {
  readonly anywhere: readonly string[];
  readonly wholeWord: readonly string[];
}

const LONG_WORDS = ['token', 'session', 'secret', 'password', 'passwd', 'apikey', 'signature', 'credential'] as const;

/** Screen ids, which a team writes in its own configuration: the long words and the short ones. */
export const SCREEN_ID_KEY_RULE: CredentialKeyRule = { anywhere: LONG_WORDS, wholeWord: ['key', 'sig', 'code', 'auth', 'sid', 'jwt'] };

/**
 * Element keys, which come from page markup through axe selectors: the long words only. axe puts an
 * attribute into a selector only when its value is short, so the short words there mostly match
 * ordinary links such as `?sort_key=name`.
 */
export const ELEMENT_KEY_RULE: CredentialKeyRule = { anywhere: LONG_WORDS, wholeWord: [] };

/** How many times percent escapes are decoded, at most. */
export const PERCENT_DECODE_PASSES = 4;

const NAME_CHAR = /[A-Za-z0-9_.+%[\]-]/;
const ANY_NAME_MARK = new Set(['?', '&']);
const NAME_WITH_VALUE_MARK = new Set(['#', ';']);

function isHexDigit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

// Whether a percent escape, `%` and two hex digits, starts at `at`. Read by character code, with no
// slice, because the scrub asks this of every character in a run of escapes.
function isEscapeAt(text: string, at: number): boolean {
  return text.charCodeAt(at) === 37 && isHexDigit(text.charCodeAt(at + 1)) && isHexDigit(text.charCodeAt(at + 2));
}

// One pass of percent decoding that never throws. A run of escapes that is not valid UTF-8 is
// decoded byte by byte, so each pass still makes progress. Runs are found by reading the text once
// rather than with a repeated pattern group, so a run of millions of escapes cannot overflow the
// pattern engine's stack.
function decodeOnce(text: string): string {
  if (!text.includes('%')) return text;
  let out = '';
  let copied = 0;
  let at = 0;
  while (at < text.length) {
    if (!isEscapeAt(text, at)) {
      at += 1;
      continue;
    }
    let end = at;
    while (isEscapeAt(text, end)) end += 3;
    const run = text.slice(at, end);
    let decoded: string;
    try {
      decoded = decodeURIComponent(run);
    } catch {
      decoded = run.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
    out += text.slice(copied, at) + decoded;
    copied = end;
    at = end;
  }
  return out + text.slice(copied);
}

function formsOf(text: string): string[] {
  const forms = new Set<string>();
  for (const start of [text, text.replace(/\\/g, '')]) {
    let form = start;
    forms.add(form);
    for (let pass = 0; pass < PERCENT_DECODE_PASSES; pass += 1) {
      const next = decodeOnce(form);
      if (next === form) break;
      form = next;
      forms.add(form);
      // A decoded form can hold a backslash escape of its own.
      forms.add(form.replace(/\\/g, ''));
    }
  }
  return [...forms];
}

// The parameter names in one form of the text.
function namesIn(form: string): string[] {
  const names: string[] = [];
  for (let at = 0; at < form.length; at += 1) {
    const mark = form[at]!;
    const anyName = ANY_NAME_MARK.has(mark);
    if (!anyName && !NAME_WITH_VALUE_MARK.has(mark)) continue;
    let end = at + 1;
    while (end < form.length && NAME_CHAR.test(form[end]!)) end += 1;
    if (end === at + 1) continue;
    const after = form[end] === '\\' ? form[end + 1] : form[end];
    if (anyName || after === '=') names.push(form.slice(at + 1, end));
  }
  return names;
}

function wordsMatching(name: string, rule: CredentialKeyRule): string[] {
  const compact = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  const anywhere = rule.anywhere.filter((word) => compact.includes(word));
  // The element key rule has no whole words, and the scrub reads page text with it, where a name
  // can be a megabyte of escapes. Splitting such a name into words is most of the cost, so it is
  // done only when a rule has whole words to look for.
  if (rule.wholeWord.length === 0) return anywhere;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return [...anywhere, ...rule.wholeWord.filter((word) => words.includes(word))];
}

/** The words of the rule that a credential-like URL parameter name in the text matched, each once, sorted. */
export function credentialKeyWords(text: string, rule: CredentialKeyRule): string[] {
  const found = new Set<string>();
  for (const form of formsOf(text)) {
    for (const name of namesIn(form)) {
      for (const word of wordsMatching(name, rule)) found.add(word);
    }
  }
  return [...found].sort();
}

// A mark that starts a URL parameter: `?`, `&`, `#`, or `;` as written, or a percent escape that
// decodes to one of them within PERCENT_DECODE_PASSES passes, such as %3F or %253F.
const ESCAPED_PARAMETER_MARK = new RegExp(String.raw`%(?:25){0,${PERCENT_DECODE_PASSES - 1}}(?:3[Ff]|26|23|3[Bb])`, 'y');
const PARAMETER_MARK = new Set(['?', '&', '#', ';']);

// What ends a parameter value in text: white space, a quote, an angle bracket, or a backtick, as
// in a URL written in prose, in an attribute, or in markup.
const VALUE_END = /[\s"'<>`]/;

// The characters of a parameter name as written, without the percent sign that starts an escape.
const PLAIN_NAME_CHAR = /[A-Za-z0-9_.+[\]-]/;

/**
 * Whether a piece that starts with a parameter mark names a credential under the rule. A piece with
 * no percent sign and no backslash has one form, so its one name is read directly; that is what
 * credentialKeyWords would find in it, without building its forms. Anything else goes through
 * credentialKeyWords.
 */
function pieceMatches(piece: string, mark: number, rule: CredentialKeyRule): boolean {
  if (piece.includes('%') || piece.includes('\\')) return credentialKeyWords(piece, rule).length > 0;
  let end = mark;
  while (end < piece.length && NAME_CHAR.test(piece[end] ?? '')) end += 1;
  if (end === mark) return false;
  if (!ANY_NAME_MARK.has(piece[0] ?? '') && piece[end] !== '=') return false;
  return wordsMatching(piece.slice(mark, end), rule).length > 0;
}

/** Whether the parameter mark at `at` starts a query parameter: `?` or `&`, as written or escaped. */
function inQuery(text: string, at: number): boolean {
  const mark = text[at];
  if (mark === '?' || mark === '&') return true;
  if (mark !== '%') return false;
  const code = text.slice(at, at + markLength(text, at)).slice(-2).toUpperCase();
  return code === '3F' || code === '26';
}

/** How long the parameter mark at `at` is, or 0 when there is none there. */
function markLength(text: string, at: number): number {
  if (PARAMETER_MARK.has(text[at] ?? '')) return 1;
  if (text[at] !== '%') return 0;
  ESCAPED_PARAMETER_MARK.lastIndex = at;
  const match = ESCAPED_PARAMETER_MARK.exec(text);
  return match === null ? 0 : match[0].length;
}

/**
 * The values of the URL parameters in the text whose names look like a credential under the rule,
 * as spans of the text, end exclusive. The surface scrub redacts these.
 *
 * The text is cut at each parameter mark, as written or escaped, and at each character that ends a
 * value. Each piece from a mark is read with credentialKeyWords, so a name is matched exactly as the
 * baseline refusal matches it: with every form of percent decoding, with selector backslashes
 * removed, and with the `=` that `#` and `;` need. When it matches, everything after the name as
 * written is the value: after `=`, `\=`, or `/` when one of those follows the name, and otherwise
 * from the first character that is not a plain name character, such as the `%` of `token%3D`. So
 * `orders?token%3DX`, `app;jsessionid=X`, and `orders?api_key/X` each give the span of X, or of
 * %3DX for the first.
 *
 * Each piece ends at the next mark, and a query value that runs on past a mark takes the pieces it
 * runs over, so the pieces do not overlap and the text is read a fixed number of times.
 */
export function credentialParameterValues(text: string, rule: CredentialKeyRule): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let at = 0;
  while (at < text.length) {
    const mark = markLength(text, at);
    if (mark === 0) {
      at += 1;
      continue;
    }
    const nameStart = at + mark;
    let end = nameStart;
    while (end < text.length && !VALUE_END.test(text[end] ?? '') && markLength(text, end) === 0) end += 1;
    if (end > nameStart && pieceMatches(text.slice(at, end), mark, rule)) {
      let valueStart = nameStart;
      while (valueStart < end && PLAIN_NAME_CHAR.test(text[valueStart] ?? '')) valueStart += 1;
      if (text[valueStart] === '=' || text[valueStart] === '/') valueStart += 1;
      else if (text[valueStart] === '\\' && text[valueStart + 1] === '=') valueStart += 2;
      // A query value can hold a `?` or a `;`, so after a query mark the value runs on to the next
      // `&` or `#` as written. The pieces it runs over are part of this value and are not read again.
      if (valueStart < end && inQuery(text, at)) {
        while (end < text.length && !VALUE_END.test(text[end] ?? '') && text[end] !== '&' && text[end] !== '#') end += 1;
      }
      if (valueStart < end) spans.push({ start: valueStart, end });
    }
    at = end;
  }
  return spans;
}
