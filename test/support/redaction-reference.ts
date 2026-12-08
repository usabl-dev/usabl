/**
 * The credential redaction usabl used before its JWT patterns stopped rereading a run after a
 * miss, kept as it was so tests can require the new redaction to give the same output. Tests only.
 * The JWT patterns here take time that grows with the square of a long base64url run, so a test
 * calls this only on short text.
 *
 * The code is the old `redactSecrets` from `src/surfaces/scrub.ts`, with its comments shortened.
 * The look-through test drops the cache, which only ever remembered the same answers. The line and
 * paragraph separators are written as the Zl and Zp properties, whose only members they are.
 */

const LOOK_THROUGH_PATTERN = /[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cc}\p{Zl}\p{Zp}]/u;

function isLookThrough(codePoint: number): boolean {
  return LOOK_THROUGH_PATTERN.test(String.fromCodePoint(codePoint));
}

const BEFORE_SEPARATOR = String.raw`["']?[ \t]*[=:]`;
const AFTER_SEPARATOR = String.raw`\s*`;
const LABEL_END = String.raw`(?:$|[\s>,}\]/])`;

function quoteOpensValue(word: string): string {
  const closesLabel = ['"', "'"].map(
    (quote) => String.raw`(?<=${quote}${word}[ \t]*[=:][ \t]*)${quote}${LABEL_END}`,
  );
  return `(?!${closesLabel.join('|')})`;
}

function keyToValue(word: string): string {
  return String.raw`${word}${BEFORE_SEPARATOR}${AFTER_SEPARATOR}(?:${quoteOpensValue(word)}["']\s*)?(?!["'])`;
}

function quotedValue(word: string): RegExp {
  return new RegExp(
    String.raw`(${word}${BEFORE_SEPARATOR}${AFTER_SEPARATOR}${quoteOpensValue(word)})(["'])(?:(?!\2)[^\r\n])+\2`,
    'gi',
  );
}

const USERINFO_CHAR = String.raw`(?:[^\s/?#\\]|\\(?![/\\]))`;

const VALUE_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /(authorization:\s*bearer\s+)\S+/gi, replacement: '$1[REDACTED]' },
  { pattern: /(authorization:\s*)\S+/gi, replacement: '$1[REDACTED]' },
  { pattern: new RegExp(String.raw`(${keyToValue('token')})[A-Za-z0-9+/=_.-]{8,}(["']?)`, 'gi'), replacement: '$1[REDACTED]$2' },
  { pattern: new RegExp(String.raw`(${keyToValue('password')})\S+(["']?)`, 'gi'), replacement: '$1[REDACTED]$2' },
  { pattern: new RegExp(String.raw`(${keyToValue('secret')})\S+(["']?)`, 'gi'), replacement: '$1[REDACTED]$2' },
  { pattern: quotedValue('password'), replacement: '$1$2[REDACTED]$2' },
  { pattern: quotedValue('secret'), replacement: '$1$2[REDACTED]$2' },
  { pattern: /\b(eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, replacement: '[REDACTED]' },
  { pattern: /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]*/g, replacement: '[REDACTED]' },
  { pattern: /\beyJ(?:hbGci|0eXAi|raWQi)[A-Za-z0-9_-]{8,}/g, replacement: '[REDACTED]' },
  { pattern: new RegExp(String.raw`((?:\\?[/\\]){2})${USERINFO_CHAR}+@`, 'g'), replacement: '$1[REDACTED]@' },
  { pattern: /gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}/g, replacement: '[REDACTED]' },
  { pattern: /(storage[sS]tate:?\s*)\S.*/g, replacement: '$1[REDACTED]' },
];

const ANCHOR_HINT = new RegExp(
  String.raw`authorization|token|password|secret|storagestate|eyJ|gh[pousr]_|github_pat_|(?:\\?[/\\]){2}${USERINFO_CHAR}*@`,
  'i',
);

function expandReplacement(template: string, match: RegExpExecArray): string {
  return template.replace(/\$(\d)/g, (_whole, digit: string) => match[Number(digit)] ?? '');
}

function readableText(text: string): string {
  let readable = '';
  let copied = 0;
  for (let i = 0; i < text.length; ) {
    const codePoint = text.codePointAt(i) ?? 0;
    const width = codePoint > 0xffff ? 2 : 1;
    if (isLookThrough(codePoint)) {
      readable += text.slice(copied, i);
      copied = i + width;
    }
    i += width;
  }
  return readable + text.slice(copied);
}

function readableSourceIndex(text: string): Int32Array {
  const sourceIndex = new Int32Array(text.length);
  let kept = 0;
  for (let i = 0; i < text.length; ) {
    const codePoint = text.codePointAt(i) ?? 0;
    const width = codePoint > 0xffff ? 2 : 1;
    if (!isLookThrough(codePoint)) {
      for (let unit = 0; unit < width; unit += 1) {
        sourceIndex[kept] = i + unit;
        kept += 1;
      }
    }
    i += width;
  }
  return sourceIndex;
}

interface RedactionSpan {
  start: number;
  end: number;
  text: string;
  order: number;
}

function collectRedactionSpans(reading: string, sourceIndex: Int32Array | null, spans: RedactionSpan[]): void {
  VALUE_PATTERNS.forEach((entry, order) => {
    entry.pattern.lastIndex = 0;
    let match = entry.pattern.exec(reading);
    while (match !== null) {
      if (match[0].length === 0) {
        entry.pattern.lastIndex += 1;
      } else {
        const first = match.index;
        const last = match.index + match[0].length - 1;
        const start = sourceIndex === null ? first : (sourceIndex[first] ?? first);
        const end = (sourceIndex === null ? last : (sourceIndex[last] ?? last)) + 1;
        spans.push({ start, end, text: expandReplacement(entry.replacement, match), order });
      }
      match = entry.pattern.exec(reading);
    }
    entry.pattern.lastIndex = 0;
  });
}

/** The old redactSecrets, unchanged in behaviour. */
export function referenceRedactSecrets(text: string): string {
  const spans: RedactionSpan[] = [];

  if (ANCHOR_HINT.test(text)) {
    collectRedactionSpans(text, null, spans);
  }

  if (LOOK_THROUGH_PATTERN.test(text)) {
    const readable = readableText(text);
    if (ANCHOR_HINT.test(readable)) {
      collectRedactionSpans(readable, readableSourceIndex(text), spans);
    }
  }

  if (spans.length === 0) {
    return text;
  }

  spans.sort((left, right) => left.start - right.start || right.end - left.end || left.order - right.order);

  let out = '';
  let copied = 0;
  let current: RedactionSpan | null = null;
  for (const span of spans) {
    if (current !== null && span.start < current.end) {
      current.end = Math.max(current.end, span.end);
      continue;
    }
    if (current !== null) {
      out += text.slice(copied, current.start) + current.text;
      copied = current.end;
    }
    current = { ...span };
  }
  if (current !== null) {
    out += text.slice(copied, current.start) + current.text;
    copied = current.end;
  }

  return out + text.slice(copied);
}
