/**
 * Multi-megabyte runs of one shape. A pattern whose loop the engine cannot run without a stack
 * entry per character throws "Maximum call stack size exceeded" on these, and a scrub that throws
 * prints nothing at best and stops the command at worst. Each run must come back as text, with the
 * value in it redacted.
 *
 * These are slow on purpose: each one builds and scrubs several million characters.
 */
import { describe, expect, it } from 'vitest';
import { redactSecrets, scrubOutboundData, scrubString } from '../../src/surfaces/scrub.js';

const POISON = 'SECRETPOISON';
const JWT_OPEN = ['ey', 'J'].join('');

// Generous on purpose: building and scrubbing these takes seconds on a loaded machine, and the
// outcome is decided by whether the scrub throws, never by the clock.
const LONG_RUN_BUDGET_MS = 180_000;

/** Runs the scrub, and returns the error message if it threw. */
function outcome(scrub: () => string): { text: string } | { threw: string } {
  try {
    return { text: scrub() };
  } catch (error) {
    return { threw: String(error) };
  }
}

describe('scrubbing a run of several million characters', () => {
  it('scrubs a run of JWT starts and hyphens without throwing', { timeout: LONG_RUN_BUDGET_MS }, () => {
    const text = `${JWT_OPEN}a-`.repeat(1_200_000);
    const result = outcome(() => scrubString(text));
    expect('threw' in result ? result.threw : 'returned').toBe('returned');
  });

  it('scrubs an unclosed quoted secret before millions of characters without throwing', { timeout: LONG_RUN_BUDGET_MS }, () => {
    const text = `secret="${POISON} ${'a '.repeat(4_200_000)}`;
    const result = outcome(() => scrubString(text));
    expect('threw' in result ? result.threw : 'returned').toBe('returned');
    if ('text' in result) expect(result.text).not.toContain(POISON);
  });

  it('scrubs a URL with millions of characters after its two slashes without throwing', { timeout: LONG_RUN_BUDGET_MS }, () => {
    const text = `http://${'a'.repeat(16_000_000)}`;
    const result = outcome(() => scrubOutboundData(text));
    expect('threw' in result ? result.threw : 'returned').toBe('returned');
  });

  it('scrubs long token, JWT header, and GitHub token values without throwing', { timeout: LONG_RUN_BUDGET_MS }, () => {
    const run = 'A'.repeat(8_000_000);
    for (const text of [`token=${run}`, `${JWT_OPEN}hbGci${run}`, `${['gh', 'p_'].join('')}${run}`]) {
      const result = outcome(() => redactSecrets(text));
      expect('threw' in result ? `${text.slice(0, 12)}: ${result.threw}` : 'returned').toBe('returned');
      if ('text' in result) expect(result.text).toContain('[REDACTED]');
    }
  });

  it('scrubs a run of millions of percent escapes after a parameter mark without throwing', { timeout: LONG_RUN_BUDGET_MS }, () => {
    const text = `orders?token${'%41'.repeat(3_000_000)}`;
    const result = outcome(() => scrubString(text));
    expect('threw' in result ? result.threw : 'returned').toBe('returned');
  });

  it('gives a fixed note, never an error, for text the patterns still cannot read', { timeout: LONG_RUN_BUDGET_MS }, () => {
    // A user name of millions of backslash pairs still needs a stack entry per pair in the userinfo
    // pattern. The scrub cannot say what is in it, so none of it is printed.
    const text = `http://user:${POISON}${'\\a'.repeat(4_000_000)}@host.example`;
    for (const scrub of [scrubString, redactSecrets]) {
      const result = outcome(() => scrub(text));
      expect('threw' in result ? result.threw : 'returned').toBe('returned');
      if ('text' in result) {
        expect(result.text).not.toContain(POISON);
        expect(result.text).toContain('could not check this text for credentials');
      }
    }
  });
});
