/**
 * Voicing comparator helpers for obligation matching only.
 * This unit normalizes comparator inputs, then checks required phrases.
 * It must never rewrite finding display text or mint any verdict signal.
 */

/**
 * Normalization is comparison-only. It removes punctuation variance so matching can
 * stay honest while later reporting still quotes the raw observed announcement text.
 */
export function normalizeToken(raw: string | null): string {
  if (raw === null) {
    return '';
  }

  // Letters, digits, and combining marks in every script are kept, so a token in any language
  // compares as itself. An ASCII-only rule removed every non-Latin letter, a token such as 削除
  // compared as empty, and an empty token is found in every announcement.
  return raw.toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

// Scripts written without spaces between words. A word boundary rule would miss every phrase inside
// a longer run of one of them, so where one meets a match, the match counts as it did before
// matching went by whole words. That is a stated limit: "未削除" still satisfies "削除".
const UNSPACED_SCRIPT =
  /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Thai}\p{Script_Extensions=Lao}\p{Script_Extensions=Khmer}\p{Script_Extensions=Myanmar}]$/u;

function isUnspaced(char: string | undefined): boolean {
  return char !== undefined && UNSPACED_SCRIPT.test(char);
}

// The character that ends just before index, read as a whole code point.
function charBefore(text: string, index: number): string | undefined {
  if (index <= 0) {
    return undefined;
  }
  const low = text.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return text.slice(index - 2, index);
    }
  }
  return text.slice(index - 1, index);
}

// The character that starts at index, read as a whole code point.
function charAt(text: string, index: number): string | undefined {
  const point = text.codePointAt(index);
  return point === undefined ? undefined : String.fromCodePoint(point);
}

// One side of a match is a word edge when the text ends there or a space is next to it, or when
// the character next to it or the match's own character there is in a script written without
// spaces.
function isWordEdge(outside: string | undefined, inside: string | undefined): boolean {
  return outside === undefined || outside === ' ' || isUnspaced(outside) || isUnspaced(inside);
}

// Whether the word right before index is "not". The transcript says "not checked" for a box that is
// not checked, and that holds the whole word "checked". Only the one word before is read, and only
// in English. Missing a match is the safe side: it gives a finding, never a pass.
function followsNot(text: string, index: number): boolean {
  return index >= 4 && text.slice(index - 4, index) === 'not ' && (index === 4 || text[index - 5] === ' ');
}

// Whether the phrase occurs in the text as whole words, and not right after "not". Both are
// already normalized, so they hold only letters, digits, marks, and single spaces.
function holdsWholePhrase(text: string, phrase: string): boolean {
  const first = charAt(phrase, 0);
  const last = charBefore(phrase, phrase.length);
  for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + 1)) {
    const end = at + phrase.length;
    if (isWordEdge(charBefore(text, at), first) && isWordEdge(charAt(text, end), last) && !followsNot(text, at)) {
      return true;
    }
  }
  return false;
}

export function obligationSatisfied(required: string[], announcements: Array<{ text: string | null }>): boolean {
  // Compare normalized text on both sides so punctuation and spacing in transcripts
  // cannot fabricate a miss, and cannot hide a real hit.
  // Join with spaces so phrases can match across adjacent announcement tokens.
  // Include all announcement texts here because toast outcomes can arrive only as live tokens.
  const haystack = announcements
    .map((token) => normalizeToken(token.text))
    .filter((token) => token.length > 0)
    .join(' ');

  // Whole words only. A substring match took "unchecked" for "checked" and "unsaved" for "saved",
  // so a page that said the opposite of the required words passed.
  return required.every((token) => {
    const normalized = normalizeToken(token);
    return normalized.length === 0 || holdsWholePhrase(haystack, normalized);
  });
}
