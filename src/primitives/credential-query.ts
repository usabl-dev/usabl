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

// One pass of percent decoding that never throws. A run of escapes that is not valid UTF-8 is
// decoded byte by byte, so each pass still makes progress.
function decodeOnce(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
  });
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
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return [...rule.anywhere.filter((word) => compact.includes(word)), ...rule.wholeWord.filter((word) => words.includes(word))];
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
