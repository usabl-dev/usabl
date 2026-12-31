/**
 * Claude Code does not show the stderr of a Stop hook that exits 0, and it sends the plain stdout
 * of a Stop hook to its debug log. So an allow that carries a notice also writes one JSON object
 * to stdout with a systemMessage field, which Claude Code shows to the person. Each case here is
 * one kind of notice: stdout is one valid JSON object with that field, the field holds the same
 * text stderr gets, and the exit code stays 0. A verified allow with no notice writes nothing to
 * stdout, as before, a block is sent as before, and Cursor still gets {}.
 */
import { describe, expect, it } from 'vitest';
import type { Receipt, Result } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { BYPASS_ONCE_PATH, ReceiptWriteRefused } from '../../src/surfaces/receipt-store.js';
import { evaluateStopDecision } from '../../src/surfaces/stop-hook.js';
import {
  runStopHookFromStdin,
  sessionPinFileName,
  type ConfigBytes,
  type StopHookRunnerPorts,
} from '../../src/surfaces/stop-hook-runner.js';
import type { SessionPinStore } from '../../src/surfaces/session-pin-store.js';
import { committedConfigBytes } from '../support/config-bytes.js';
import { memoryPinStore } from '../support/memory-pin-store.js';
import { SESSION_PIN_FORMAT } from '../../src/trust/guard.js';

const CONFIG = JSON.stringify({
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: [],
});
const ROOT = '/repo/one';
const SESSION = 'session-one';

function result(overrides: Partial<Result> = {}): Result {
  return {
    schemaVersion: 'usabl.result.v1',
    verdict: 'verified',
    summary: 'verified: 0 gating finding(s)',
    screens: [],
    coverage: { changedFiles: [], affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: false },
    findings: [],
    receipt: null,
    dirtyGuardedPaths: [],
    exitCode: 0,
    accessibilityVerdict: null,
    accessibilityExitCode: 0,
    paidDownCount: 0,
    floorHeadroom: [],
    floorUnconfirmed: [],
    ...overrides,
  };
}

function idle(): Result {
  return result({
    verdict: null,
    summary: 'nothing to check',
    coverage: { changedFiles: [], affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: true },
  });
}

interface HarnessOptions {
  bytes?: ConfigBytes;
  engine?: Result;
  pins?: SessionPinStore;
  files?: Record<string, string>;
  receiptWrite?: () => Promise<void>;
}

function harness(options: HarnessOptions = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const files = new Map<string, string>(Object.entries(options.files ?? {}));
  const deps = makeFakeDeps({ files: { 'usabl.config.json': CONFIG }, headContents: { 'usabl.config.json': CONFIG } });
  const ports: StopHookRunnerPorts = {
    fs: {
      readFile: async (path) => files.get(path) ?? null,
      writeFile: async (path, contents) => {
        if (options.receiptWrite !== undefined) {
          await options.receiptWrite();
        }
        files.set(path, contents);
      },
      mkdir: async () => {},
      unlink: async (path) => files.delete(path),
    },
    pins: options.pins ?? memoryPinStore(),
    cwd: () => ROOT,
    stdoutWrite: async (text) => {
      stdout.push(text);
    },
    stderrWrite: async (text) => {
      stderr.push(text);
    },
    readConfigBytes: async () => options.bytes ?? committedConfigBytes(CONFIG),
    loadConfig: async (text) => JSON.parse(text),
    buildDeps: async () => deps,
    runEngine: async () => options.engine ?? result(),
    evaluateDecision: evaluateStopDecision,
  };
  return { ports, stdout: () => stdout.join(''), stderr: () => stderr.join('') };
}

function input(active: boolean, sessionId: string | null = SESSION): string {
  return JSON.stringify({ stop_hook_active: active, ...(sessionId === null ? {} : { session_id: sessionId }) });
}

/** stdout must be exactly one JSON object with a systemMessage string, and nothing else. */
function systemMessage(stdout: string): string {
  const lines = stdout.split('\n').filter((line) => line.length > 0);
  expect(lines).toHaveLength(1);
  const payload = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
  expect(Object.keys(payload)).toEqual(['systemMessage']);
  expect(typeof payload['systemMessage']).toBe('string');
  return payload['systemMessage'] as string;
}

async function stop(h: ReturnType<typeof harness>, stdin: string): Promise<string> {
  expect(await runStopHookFromStdin(stdin, h.ports)).toBe(0);
  const message = systemMessage(h.stdout());
  // The field holds the text stderr gets, line for line.
  expect(`${message}\n`).toBe(h.stderr());
  return message;
}

describe('Claude Stop hook allows that carry a notice write a systemMessage the person sees', () => {
  const withNote = (ref: string) => result({
    screens: [{
      screenId: 'settings', url: '/', drafts: [], gaps: [], stops: [], applicability: [],
      reachedSelectorPresent: null, notes: [{ ref, reason: 'Check the region' }],
    }],
  });

  it.each([
    ['excluded file', result({ coverage: { ...result().coverage, excludedFiles: [{ ref: 'view.test.ts', reason: 'Test only' }] } }), 'view.test.ts'],
    ['unconfirmed floor', result({ floorUnconfirmed: [{ screenId: 'orders', rules: ['button-name'], barriers: 2 }] }), 'not claimed fixed'],
    ['provider note', withNote('provider:example'), 'Check the region'],
    ['known limit', withNote('provider:keyboard-walk/unread-region'), 'with known limits'],
  ] as const)('a verified run shows the notice for each %s', async (_, engine, notice) => {
    const message = await stop(harness({ engine }), input(false));
    expect(message).toContain(notice);
    expect(message).toContain('Check by hand');
  });

  it('the bypass notice', async () => {
    const h = harness({ files: { [BYPASS_ONCE_PATH]: 'now' } });
    expect(await stop(h, input(false))).toContain('NO PASS - BYPASS consumed');
  });

  it('the not-configured note', async () => {
    const h = harness({ bytes: { working: { status: 'missing' }, head: { status: 'missing' } } });
    expect(await stop(h, input(false))).toContain('usabl is not configured here');
  });

  it('the note for a folder outside any work tree, with the folder inside the frame', async () => {
    const h = harness({ bytes: { working: { status: 'missing' }, head: { status: 'no-work-tree' } } });
    const message = await stop(h, input(false));
    expect(message).toContain('outside any git work tree');
    expect(message.indexOf(`folder: ${ROOT}`)).toBeGreaterThan(message.indexOf('[BEGIN UNTRUSTED TEXT'));
  });

  it('a config continuation that is let through', async () => {
    const h = harness({ bytes: { working: { status: 'found', text: '{}' }, head: { status: 'found', text: CONFIG } } });
    const message = await stop(h, input(true));
    expect(message).toContain('approval required');
    expect(message).toContain('continuation already active');
  });

  it('a drift continuation that is let through', async () => {
    const pins = memoryPinStore();
    pins.files.set(
      sessionPinFileName(SESSION, ROOT),
      // The current format, so the stop reads it as a real change, not as pins from an older usabl.
      JSON.stringify({ 'usabl.config.json': `${SESSION_PIN_FORMAT}:an older digest` }),
    );
    const h = harness({ pins });
    const message = await stop(h, input(true));
    expect(message).toContain('guarded policy drift during this session');
    expect(message).toContain('continuation already active');
  });

  // Pins an older usabl wrote take the drift path: a stop blocks, and a stop while continuation is
  // already active is let through once, with the same notice, and runs no check.
  it('an older pins continuation that is let through', async () => {
    const olderPins = (): { pins: ReturnType<typeof memoryPinStore>; stored: string } => {
      const pins = memoryPinStore();
      // An earlier release stored a bare digest with no format version.
      const stored = JSON.stringify({ 'usabl.config.json': 'a'.repeat(64) });
      pins.files.set(sessionPinFileName(SESSION, ROOT), stored);
      return { pins, stored };
    };

    const blocked = olderPins();
    const blockedRun = harness({ pins: blocked.pins });
    expect(await runStopHookFromStdin(input(false), blockedRun.ports)).toBe(0);
    const block = JSON.parse(blockedRun.stdout().trim()) as { decision: string; reason: string };
    expect(block.decision).toBe('block');

    const continued = olderPins();
    const h = harness({ pins: continued.pins });
    let engineRan = false;
    h.ports.runEngine = async () => {
      engineRan = true;
      return result();
    };
    const message = await stop(h, input(true));

    expect(message).toContain('written by an older usabl');
    expect(message).toContain('cannot tell whether');
    expect(message).toContain('continuation already active');
    // The stop cannot tell whether policy changed, so it never says that it did.
    expect(message).not.toContain('guarded policy drift');
    // The same notice as the block: its first line, and its untrusted text with the pin fix.
    const head = block.reason.split('\n')[0] ?? '';
    expect(head.length).toBeGreaterThan(0);
    expect(message.startsWith(head.split(' Next:')[0] ?? head)).toBe(true);
    const frame = block.reason.slice(block.reason.indexOf('[BEGIN UNTRUSTED TEXT'));
    expect(message.endsWith(frame)).toBe(true);
    // No check ran, and the stored pins are kept, so a retry cannot take the current state as the
    // baseline.
    expect(engineRan).toBe(false);
    expect(continued.pins.files.get(sessionPinFileName(SESSION, ROOT))).toBe(continued.stored);
  });

  it('a stop hook error, with the error inside the frame', async () => {
    const h = harness({ bytes: { working: { status: 'found', text: CONFIG }, head: { status: 'unreadable', reason: 'git exploded' } } });
    const message = await stop(h, input(false));
    expect(message).toContain('NO PASS - stop hook error');
    expect(message.indexOf('git exploded')).toBeGreaterThan(message.indexOf('[BEGIN UNTRUSTED TEXT'));
  });

  it('a run that failed with no verdict', async () => {
    const h = harness({ engine: result({ verdict: null, exitCode: 4, summary: 'engine crashed' }) });
    expect(await stop(h, input(false))).toContain('NO VERDICT: RUN FAILED (exit 4)');
  });

  it('a run with nothing to check that carries a notice, with the whole text', async () => {
    const h = harness({ engine: idle() });
    const message = await stop(h, input(false, null));
    expect(message.startsWith('NO VERDICT: IDLE')).toBe(true);
    expect(message).toContain('NO PASS - usabl did not use session pins for this stop');
  });

  it('an idle run with diverged guarded policy let through because continuation is active', async () => {
    const h = harness({ engine: { ...idle(), dirtyGuardedPaths: ['usabl.config.json'] } });
    const message = await stop(h, input(true));
    expect(message.startsWith('NO VERDICT: IDLE (exit 0): NO PASS.')).toBe(true);
    expect(message).toContain('continuation already active');
  });

  it('a blocking verdict let through because continuation is active', async () => {
    const h = harness({ engine: result({ verdict: 'regression', exitCode: 1, summary: 'regression: 1 gating finding(s)' }) });
    const message = await stop(h, input(true));
    expect(message).toContain('NO PASS. usabl let this stop through without blocking again');
  });

  it('the pin notice when the hook input carried no session id, after the verified line', async () => {
    const h = harness();
    const message = await stop(h, input(false, null));
    expect(message).toContain('No new accessibility barriers found by automated checks. (exit 0, session drift not checked)');
    expect(message).toContain('NO PASS - usabl did not use session pins for this stop');
  });

  it('the pin notice when the pin store refused, with its reason inside the frame', async () => {
    const pins = memoryPinStore();
    pins.read = async () => ({ status: 'refused', reason: 'the pin folder /tmp/x is not private', fix: 'remove /tmp/x.' });
    const h = harness({ pins });
    const message = await stop(h, input(false));
    expect(message).toContain('the pin store refused to read them');
    expect(message.indexOf('/tmp/x')).toBeGreaterThan(message.indexOf('[BEGIN UNTRUSTED TEXT'));
  });

  it('the receipt-not-saved notice, after the verified line', async () => {
    const h = harness({
      engine: result({ receipt: { sourceTree: 'tree-one' } as unknown as Receipt }),
      receiptWrite: async () => {
        throw new ReceiptWriteRefused('.usabl/receipt.json', 'is a symbolic link');
      },
    });
    const message = await stop(h, input(false));
    expect(message.startsWith('No new accessibility barriers found by automated checks. (exit 0)')).toBe(true);
    expect(message).toContain('NOT saved - usabl did not save the run record');
  });

  it('the invalid input message', async () => {
    const h = harness();
    expect(await stop(h, '{not json')).toContain('NO PASS');
  });
});

/**
 * Advisory findings never block a stop. An allow from a run that has some carries one line with
 * their count and how to see them. In Claude Code the line reaches the person through the
 * systemMessage, and in Cursor it reaches only the hook output log, as every other allow notice
 * does. The agent is never asked to keep working because of one.
 */
describe('advisory findings on an allow', () => {
  const advisory = (count: number): Result['findings'] =>
    Array.from({ length: count }, (_, index) => ({
      rule: 'intake:delete-row-announces/missing-announcement',
      layer: 'voicing',
      severity: 'moderate',
      evidenceClass: 'preview',
      screenId: 'clusters',
      elementPath: `#row-${index}`,
      elementName: 'Delete row',
      role: 'button',
      whatUserExperiences: 'After step 1, the expected announcement words were missing.',
      why: 'why',
      fix: 'fix',
      evidence: {},
      confidence: 'unverified',
      elementKey: `row-${index}`,
      identityBasis: 'name',
      status: 'new',
    }));
  const NOTICE =
    'Advisory (non-gating): usabl also reported 2 findings from checks that are not approved to block a run. usabl does not block on these. Run usabl check to see them.';

  it('a verified run with advisory findings is not blocked, and the person sees the count', async () => {
    const h = harness({ engine: result({ findings: advisory(2) }) });
    const message = await stop(h, input(false));
    expect(message.startsWith('No new accessibility barriers found by automated checks. (exit 0)')).toBe(true);
    expect(message).toContain('You may stop.\nCheck by hand');
    expect(message.split('\n')).toContain(NOTICE);
  });

  it('a blocking verdict let through on a continuation carries the same line', async () => {
    const h = harness({
      engine: result({ verdict: 'regression', exitCode: 1, summary: 'regression: 1 gating finding(s)', findings: advisory(2) }),
    });
    const message = await stop(h, input(true));
    expect(message).toContain('NO PASS. usabl let this stop through without blocking again');
    expect(message.split('\n')).toContain(NOTICE);
  });

  it('Cursor gets {} and the line goes to the hook output log only', async () => {
    const h = harness({ engine: result({ findings: advisory(2) }) });
    expect(await runStopHookFromStdin('{}', h.ports, { host: 'cursor' })).toBe(0);
    expect(h.stdout()).toBe('{}\n');
    expect(h.stderr().split('\n')).toContain(NOTICE);
  });

  it('a verified run with no advisory finding stays quiet', async () => {
    const h = harness({ engine: result({ findings: [] }) });
    expect(await runStopHookFromStdin(input(false), h.ports)).toBe(0);
    expect(h.stdout()).toBe('');
  });
});

describe('Claude Stop hook output that does not change', () => {
  it('a verified allow with no notice writes nothing to stdout', async () => {
    const h = harness();
    expect(await runStopHookFromStdin(input(false), h.ports)).toBe(0);
    expect(h.stdout()).toBe('');
    expect(h.stderr()).toContain('No new accessibility barriers found by automated checks. (exit 0)');
  });

  // No UI file changed, so there was nothing to check. That is not a failure to look, and a
  // message on every such stop would be noise.
  it('an idle allow with no notice writes nothing to stdout', async () => {
    const h = harness({ engine: idle() });
    expect(await runStopHookFromStdin(input(false), h.ports)).toBe(0);
    expect(h.stdout()).toBe('');
    expect(h.stderr()).toContain('NO VERDICT: IDLE');
  });

  it('a block is one decision object, with no systemMessage', async () => {
    const h = harness({ engine: result({ verdict: 'regression', exitCode: 1, summary: 'regression: 1 gating finding(s)' }) });
    expect(await runStopHookFromStdin(input(false, null), h.ports)).toBe(0);
    const lines = h.stdout().split('\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['decision', 'reason']);
    expect(payload['decision']).toBe('block');
    // The pin notice still follows the block on stderr.
    expect(h.stderr()).toContain('NO PASS - usabl did not use session pins for this stop');
  });

  it('Cursor still gets {} on an allow that carries a notice', async () => {
    const h = harness({ bytes: { working: { status: 'missing' }, head: { status: 'missing' } } });
    expect(await runStopHookFromStdin('{}', h.ports, { host: 'cursor' })).toBe(0);
    expect(h.stdout()).toBe('{}\n');
    expect(h.stderr()).toContain('usabl is not configured here');
  });

  it('Cursor still gets {} for input it could not read', async () => {
    const h = harness();
    expect(await runStopHookFromStdin('{not json', h.ports, { host: 'cursor' })).toBe(0);
    expect(h.stdout()).toBe('{}\n');
  });
});
