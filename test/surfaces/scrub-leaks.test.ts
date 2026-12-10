/**
 * Credential shapes the scrub used to let through, each checked through every function a surface
 * calls on page text, not only through the inner redaction. Every value is the low-entropy word
 * SECRETPOISON, and after the scrub it must appear in no output.
 */
import { describe, expect, it } from 'vitest';
import type { Finding, Result } from '../../src/contracts/index.js';
import {
  frameUntrusted,
  frameUntrustedBlock,
  redactSecrets,
  scrubOutboundData,
  scrubPublishedResult,
  scrubResult,
  scrubString,
} from '../../src/surfaces/scrub.js';

const POISON = 'SECRETPOISON';

const finding = (text: string): Finding => ({
  rule: 'color-contrast',
  layer: 'axe',
  severity: 'serious',
  evidenceClass: 'deterministic',
  screenId: text,
  elementPath: text,
  elementName: text,
  role: 'button',
  whatUserExperiences: text,
  why: 'Color ratio is too low',
  fix: text,
  evidence: { extra: { note: text } },
  confidence: 'fail',
  elementKey: text,
  identityBasis: 'name',
  status: 'new',
});

/** A Result with the text in free-text fields, in identity fields, and in a gap. */
function resultCarrying(text: string): Result {
  return {
    schemaVersion: 'usabl.result.v1',
    verdict: 'verified',
    summary: text,
    screens: [],
    coverage: {
      changedFiles: [],
      affected: [],
      unresolvedFiles: [],
      gaps: [{ ref: text, state: 'not-covered', reason: text }],
      nothingToCheck: false,
    },
    findings: [finding(text)],
    receipt: null,
    dirtyGuardedPaths: [text],
    exitCode: 0,
    accessibilityVerdict: null,
    accessibilityExitCode: 0,
    paidDownCount: 0,
    floorHeadroom: [],
    floorUnconfirmed: [{ screenId: text, rules: [text], barriers: 1 }],
  };
}

/** What each exported scrub prints for the text. */
function everyEgress(text: string): Record<string, string> {
  return {
    scrubString: scrubString(text),
    scrubResult: JSON.stringify(scrubResult(resultCarrying(text))),
    scrubOutboundData: JSON.stringify(scrubOutboundData({ reason: text, list: [text] })),
    scrubPublishedResult: JSON.stringify(scrubPublishedResult(resultCarrying(text))),
    frameUntrusted: frameUntrusted(text),
    frameUntrustedBlock: frameUntrustedBlock(['before', text, 'after']),
  };
}

function expectNoPoison(text: string): void {
  for (const [scrub, output] of Object.entries(everyEgress(text))) {
    expect(output, `${scrub}: ${JSON.stringify(text)}`).not.toContain(POISON);
  }
}

describe('a quoted value with an escaped quote inside it', () => {
  // A backslash before a quote keeps the quote inside the value, as in JSON, JavaScript, and
  // most shells for double quotes. The value runs to the first quote that is not escaped.
  const texts = [
    `password="a\\" b\\" ${POISON}"`,
    `password: "a\\"b\\"c ${POISON} d"`,
    `{"password": "x\\" y\\" ${POISON}"}`,
    `secret='it\\'s a \\'${POISON}\\' here'`,
    `secret = "x\\"\\"\\" ${POISON}"`,
  ];

  it('is redacted to its real closing quote through every scrub', () => {
    for (const text of texts) expectNoPoison(text);
  });

  it('keeps the text after the real closing quote', () => {
    expect(redactSecrets(`password="a\\" b\\" ${POISON}" after`)).toBe('password="[REDACTED]" after');
    expect(redactSecrets(`password="a b\\" ${POISON}" after`)).toBe('password="[REDACTED]" after');
    expect(scrubString(`secret='it\\'s ${POISON}' then more`)).toBe("secret='[REDACTED]' then more");
  });

  it('reads an escaped backslash as one character, so the quote after it closes the value', () => {
    expect(redactSecrets(`password="a ${POISON}\\\\" after`)).toBe('password="[REDACTED]" after');
  });
});

describe('a quoted value with no closing quote', () => {
  // With no closing quote on the line, the value runs to the end of the line.
  const texts = [
    `password="abc ${POISON}`,
    `secret: 'a b ${POISON}`,
    `password = "my long ${POISON} words`,
    `Error: config has password="abc def ${POISON} and nothing after`,
    `password="a\\" ${POISON}`,
  ];

  it('is redacted to the end of the line through every scrub', () => {
    for (const text of texts) expectNoPoison(text);
  });

  it('stops at the end of the line, so the next line is kept', () => {
    expect(redactSecrets(`password="a ${POISON}\nnext line`)).toBe('password="[REDACTED]\nnext line');
    expect(scrubString(`password="a ${POISON}\nnext line`)).toBe('password="[REDACTED] next line');
    expect(scrubString(`password="a ${POISON}\r\nnext line`)).toBe('password="[REDACTED] next line');
  });

  it('keeps a label whose closing quote follows its colon', () => {
    for (const text of ['<input aria-label="Password :">', '{"label":"Password:"}', 'The field "Password :" has no name']) {
      expect(scrubString(text), text).toBe(text);
    }
  });
});

describe('a credential-like URL parameter the scrub did not read', () => {
  // The parameter name is read with the long credential words of the baseline credential key
  // check, after `?`, `&`, `#`, or `;`, as written and after percent decoding.
  const texts = [
    `orders?token%3D${POISON}`,
    `orders?token%253D${POISON}`,
    `orders?TOKEN%3d${POISON}`,
    `app;jsessionid=${POISON}`,
    `app;jsessionid=${POISON}?view=1`,
    `orders?api_key/${POISON}`,
    `orders?session=${POISON}`,
    `orders?view=1&access_token=${POISON}`,
    `orders#access_token%3D${POISON}`,
    `orders?tok%65n%3D${POISON}`,
    `orders%3Ftoken%3D${POISON}`,
    `login?next=%2Fcb%3Ftoken%3D${POISON}`,
    `main > a[href="/r?token%3D${POISON}"]`,
    `main > a#cb\\?token\\=${POISON}`,
  ];

  it('is redacted through every scrub, in identity fields too', () => {
    for (const text of texts) expectNoPoison(text);
  });

  it('keeps the parameter name and the rest of the text', () => {
    expect(scrubString(`orders?token%3D${POISON}&page=2`)).toBe('orders?token[REDACTED]&page=2');
    expect(scrubString(`app;jsessionid=${POISON}?view=1`)).toBe('app;jsessionid=[REDACTED]?view=1');
    expect(scrubString(`orders?api_key/${POISON} and more`)).toBe('orders?api_key/[REDACTED] and more');
  });

  it('leaves ordinary parameters, selectors, and prose alone', () => {
    for (const text of [
      'orders?view=table&page=2',
      'input#session-timeout',
      'main > a[href="/orders?id=7"]',
      'orders?sort_key=name',
      'Q&A; session notes',
      'Is the session over? token counts are shown below.',
      'page 2 of 3; tokens used: 40',
    ]) {
      expect(scrubString(text), text).toBe(text);
    }
  });

  it('redacts these ordinary texts too, which is the cost of the rule', () => {
    expect(scrubString('https://conf.example/agenda?session=keynote')).toBe('https://conf.example/agenda?session=[REDACTED]');
    expect(scrubString('reports?signature_date=2024-01-01')).toBe('reports?signature_date=[REDACTED]');
  });
});

describe('how the URL parameter search reads a name', () => {
  // A name is read directly only when no pass of decoding or backslash removal could change what
  // the piece names. Each of these needs a pass, so each still goes through every form.
  it('reads a name that only decoding shows, even inside the value of a plain name', () => {
    for (const text of [
      `orders?tok%65n=${POISON}`,
      `orders%253Fsession=${POISON}`,
      `orders#access_token\\=${POISON}`,
      `orders?a=1%%33Fsession=${POISON}`,
      `orders?a=1%25%33%46session=${POISON}`,
      `orders?a=1%\\3Fsession=${POISON}`,
    ]) {
      expectNoPoison(text);
    }
  });

  it('leaves an ordinary query with plain escapes alone', () => {
    expect(scrubString('search?q=hello%20world&page=2')).toBe('search?q=hello%20world&page=2');
  });

  it('reads the first 1,024 characters after a mark, and a name that runs past them is not read', () => {
    const near = `orders?${'a'.repeat(1_000)}session=${POISON}`;
    expect(scrubString(near)).toBe(`orders?${'a'.repeat(1_000)}session=[REDACTED]`);
    // A stated limit: no real parameter name is this long.
    const far = `orders?${'a'.repeat(1_100)}session=abc`;
    expect(scrubString(far)).toBe(far);
  });
});
