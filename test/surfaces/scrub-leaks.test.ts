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
    // The closing quote goes with the value here, as it always has when the unquoted reading of the
    // key ends at the same quote as the quoted one.
    expect(redactSecrets(`password="a\\" b\\" ${POISON}" after`)).toBe('password="[REDACTED] after');
    expect(redactSecrets(`password="a b\\" ${POISON}" after`)).toBe('password="[REDACTED]" after');
    // scrubString drops the closing quote, as it always has for a quoted value: its second reading
    // takes the quote into the unquoted value after the redaction mark.
    expect(scrubString(`secret='it\\'s ${POISON}' then more`)).toBe("secret='[REDACTED] then more");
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
