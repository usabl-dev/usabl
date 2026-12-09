/**
 * Finds URL query keys that look like they name a credential.
 *
 * Screen ids and element keys keep URL queries, so floor keys match byte for byte. `usabl baseline`
 * uses this to refuse to write such an identity into the committed floor when a query key looks
 * like it holds a credential. It returns keys only, never values.
 *
 * The rule, case-insensitive, on the key as written and on its percent-decoded form:
 * - A key that contains token, session, secret, password, passwd, apikey, signature, or credential
 *   anywhere matches: `access_token`, `sessionid`, `client_secret`.
 * - A key with key, sig, code, auth, sid, or jwt as a whole word matches: `key`, `api_key`, `apiKey`,
 *   `auth.code`. Words are split at any character other than a letter or digit, and where a lower
 *   case letter or digit meets an upper case one. These words are short, so a key that only holds
 *   them inside a longer word, such as `keyboard`, `zipcode`, or `design`, does not match.
 *
 * A query starts at each `?` and ends at `#`, a quote, a closing bracket or parenthesis, white
 * space, `|`, `>`, or a comma, so a query inside a selector such as `a[href$="x?token=1"]` is read
 * up to its closing quote. Keys are split at `&` and `;`.
 */

const CONTAINED_WORDS = ['token', 'session', 'secret', 'password', 'passwd', 'apikey', 'signature', 'credential'];
const WHOLE_WORDS = new Set(['key', 'sig', 'code', 'auth', 'sid', 'jwt']);
const QUERY_END = /[#"'`\])\s|>,?]/;

function decoded(key: string): string {
  try {
    return decodeURIComponent(key.replace(/\+/g, ' '));
  } catch {
    return key;
  }
}

function keyLooksLikeCredential(key: string): boolean {
  for (const form of new Set([key, decoded(key)])) {
    const lower = form.toLowerCase();
    if (CONTAINED_WORDS.some((word) => lower.includes(word))) return true;
    const words = form
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/);
    if (words.some((word) => WHOLE_WORDS.has(word))) return true;
  }
  return false;
}

/** The credential-like query keys in the text, each once, in the order they appear. */
export function credentialQueryKeys(text: string): string[] {
  const found: string[] = [];
  for (let at = text.indexOf('?'); at >= 0; at = text.indexOf('?', at + 1)) {
    let end = at + 1;
    while (end < text.length && !QUERY_END.test(text[end]!)) end += 1;
    for (const part of text.slice(at + 1, end).split(/[&;]/)) {
      const equals = part.indexOf('=');
      const key = equals < 0 ? part : part.slice(0, equals);
      if (key.length > 0 && keyLooksLikeCredential(key) && !found.includes(key)) {
        found.push(key);
      }
    }
  }
  return found;
}
