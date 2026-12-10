/**
 * The credential redaction and URL stripping usabl used before its JWT patterns and its URL search
 * stopped rereading a run after a miss, kept as it was so tests can require the new code to give
 * the same output. Tests only. The JWT patterns and the URL search here take time that grows with
 * the square of a long run, so a test calls this only on short text.
 *
 * The code is the old `redactSecrets`, `stripUrlSecrets`, `scrubOutboundData`, and
 * `scrubPublishedResult` from `src/surfaces/scrub.ts`, with their comments shortened. The
 * look-through test drops the cache, which only ever remembered the same answers. The line and
 * paragraph separators are written as the Zl and Zp properties, whose only members they are.
 *
 * The frame marker removal and the neutralizer are fixed copies too, in
 * `frame-neutralize-reference.ts`, so a change to either one in the code under test shows up as a
 * difference rather than changing both sides of the comparison.
 */
import type { Result } from '../../src/contracts/index.js';
import { isJudgeDisclosure } from '../../src/judge/disclosure.js';
import { referenceNeutralize as neutralize, referenceRemoveFrameMarkers as removeFrameMarkers } from './frame-neutralize-reference.js';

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

/** The old scrubString: redaction on both sides of the neutralizer, then frame markers out. */
export function referenceScrubString(text: string): string {
  return removeFrameMarkers(referenceRedactSecrets(neutralize(referenceRedactSecrets(text))));
}

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;

function withoutUrlSecrets(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return raw.replace(/[?#].*$/s, '');
  }
  if (parsed.username === '' && parsed.password === '' && parsed.search === '' && parsed.hash === '') {
    return raw;
  }
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

/** The old stripUrlSecrets, unchanged in behaviour. */
export function referenceStripUrlSecrets(text: string): string {
  return text.replace(URL_IN_TEXT, (match) => withoutUrlSecrets(match));
}

const SECRET_KEY_PATTERN =
  /^(storageState|authorization|password|secret|token|cookie|cookies|apiKey|accessToken|refreshToken|idToken|api_key|api-key|session|credentials|privateKey|private_key|clientSecret|client_secret|bearer)$/i;
const SECRET_KEY_SUFFIX_PATTERN = /[_.-](?:password|passwd|secret|token)$/i;
const SECRET_KEY_CAMEL_SUFFIX_PATTERN = /[a-z0-9](?:Password|Passwd|Secret|Token)$/;

function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key) || SECRET_KEY_SUFFIX_PATTERN.test(key) || SECRET_KEY_CAMEL_SUFFIX_PATTERN.test(key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (Object.prototype.toString.call(value) !== '[object Object]') {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function scrubUnknown(value: unknown, scrubText: (text: string) => string = referenceScrubString): unknown {
  if (typeof value === 'string') {
    return scrubText(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => scrubUnknown(entry, scrubText));
  }
  if (isPlainObject(value)) {
    const scrubbed: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (isSecretKey(key)) {
        scrubbed[key] = '[REDACTED]';
        continue;
      }
      scrubbed[key] = scrubUnknown(nested, scrubText);
    }
    return scrubbed;
  }
  return value;
}

function scrubValue<T>(value: T): T {
  return scrubUnknown(value) as T;
}

/** The old scrubOutboundData, unchanged in behaviour. */
export function referenceScrubOutboundData<T>(value: T): T {
  return scrubUnknown(value, (text) => referenceStripUrlSecrets(referenceScrubString(text))) as T;
}

function referenceScrubResult(result: Result): Result {
  return {
    schemaVersion: result.schemaVersion,
    verdict: result.verdict,
    summary: referenceScrubString(result.summary),
    screens: scrubValue(result.screens),
    coverage: scrubValue(result.coverage),
    findings: scrubValue(result.findings),
    receipt: scrubValue(result.receipt),
    dirtyGuardedPaths: scrubValue(result.dirtyGuardedPaths),
    exitCode: result.exitCode,
    accessibilityVerdict: result.accessibilityVerdict,
    accessibilityExitCode: result.accessibilityExitCode,
    floorHeadroom: result.floorHeadroom.map((entry) => ({ ...entry })),
    floorUnconfirmed: (result.floorUnconfirmed ?? []).map((entry) => ({
      screenId: referenceScrubString(entry.screenId),
      rules: entry.rules.map((rule) => referenceScrubString(rule)),
      barriers: entry.barriers,
    })),
    paidDownCount: result.paidDownCount,
    ...(result.debt === undefined
      ? {}
      : {
          debt: {
            tracking: result.debt.tracking,
            off:
              result.debt.off === null
                ? null
                : {
                    cause: result.debt.off.cause,
                    detail: result.debt.off.detail === null ? null : referenceScrubString(result.debt.off.detail),
                  },
            historyHead: result.debt.historyHead === null ? null : referenceScrubString(result.debt.historyHead),
            floorBarriers: result.debt.floorBarriers,
            acceptedBarriers: result.debt.acceptedBarriers,
            confirmedFixed: result.debt.confirmedFixed,
            fixedThisRun: result.debt.fixedThisRun,
            remaining: result.debt.remaining,
            oldestOpenDays: result.debt.oldestOpenDays,
            intermittent: result.debt.intermittent,
            ...(result.debt.mainTip === undefined
              ? {}
              : {
                  mainTip: {
                    commit: referenceScrubString(result.debt.mainTip.commit),
                    judged: result.debt.mainTip.judged,
                    lowered: result.debt.mainTip.lowered,
                    detail:
                      result.debt.mainTip.detail === null ? null : referenceScrubString(result.debt.mainTip.detail),
                  },
                }),
          },
        }),
    ...(isJudgeDisclosure(result.judge)
      ? {
          judge: {
            isolatedBrowser: true as const,
            blockedRequests: result.judge.blockedRequests,
            buildDigest: result.judge.buildDigest,
          },
        }
      : {}),
  };
}

const IDENTITY_FIELDS: ReadonlySet<string> = new Set([
  'screenId',
  'layer',
  'rule',
  'rules',
  'elementKey',
  'elementPath',
  'surfaces',
]);

function stripUrlsOutsideIdentity(value: unknown): unknown {
  if (typeof value === 'string') {
    return referenceStripUrlSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => stripUrlsOutsideIdentity(entry));
  }
  if (isPlainObject(value)) {
    const stripped: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      stripped[key] = IDENTITY_FIELDS.has(key) ? nested : stripUrlsOutsideIdentity(nested);
    }
    return stripped;
  }
  return value;
}

/** The old scrubPublishedResult, unchanged in behaviour. */
export function referenceScrubPublishedResult(result: Result): Result {
  return stripUrlsOutsideIdentity(referenceScrubResult(result)) as Result;
}
