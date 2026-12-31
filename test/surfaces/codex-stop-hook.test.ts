/**
 * The Stop hook in Codex mode, which `usabl stop-hook --codex` runs. Codex speaks Claude Code's
 * protocol: a block is {"decision":"block","reason":...}, and a systemMessage is shown to the person
 * as a warning. Codex reads stdout as one JSON object, and any other text there marks the hook as
 * failed, so stdout in Codex mode is always empty or exactly one JSON object whose keys are among
 * decision, reason, and systemMessage. Codex sets no project folder variable, so the hook never
 * reads CLAUDE_PROJECT_DIR, plans to Codex's default of 600 seconds when the command sets no limit,
 * and names only Codex's file and commands in what it prints.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Result, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { BYPASS_ONCE_PATH } from '../../src/surfaces/receipt-store.js';
import { evaluateStopDecision } from '../../src/surfaces/stop-hook.js';
import {
  makeStopHookRunnerPorts,
  runStopHookFromStdin,
  type ConfigBytes,
  type StopHookOptions,
  type StopHookRunnerPorts,
} from '../../src/surfaces/stop-hook-runner.js';
import {
  CODEX_DEFAULT_HOOK_TIMEOUT_SECONDS,
  deadlineMessage,
  hostLimit,
  type StopHookDeadlinePort,
} from '../../src/surfaces/stop-hook-deadline.js';
import { committedConfigBytes } from '../support/config-bytes.js';
import { memoryPinStore } from '../support/memory-pin-store.js';

const CODEX: StopHookOptions = { host: 'codex' };

const CONFIG = JSON.stringify({
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: [],
});

// The words that belong to the other hosts. None of them may reach a person in Codex mode.
const OTHER_HOST_WORDS = ['.claude', '.cursor', 'Claude', 'Cursor', 'CLAUDE_PROJECT_DIR', 'install --claude', 'install --cursor'];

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

const regression = (): Result => result({ verdict: 'regression', exitCode: 1, summary: 'regression: 1 gating finding(s)' });
const failed = (): Result => result({ verdict: null, exitCode: 4, summary: 'engine crashed' });
const idle = (): Result =>
  result({
    verdict: null,
    summary: 'nothing to check',
    coverage: { changedFiles: [], affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: true },
  });

/** A deadline timer the test fires by hand. Later timers (the waits after it) end at once. */
function fakeDeadline(timeoutSetting: string | undefined) {
  const state = { requestedMs: [] as number[], ended: 0 };
  let fire: () => void = () => {
    throw new Error('the runner started no deadline timer');
  };
  const port: StopHookDeadlinePort = {
    timeoutSetting,
    elapsedMs: () => 0,
    startTimer: (ms: number) => {
      state.requestedMs.push(ms);
      let resolve: () => void = () => {};
      const expired = new Promise<void>((r) => {
        resolve = r;
      });
      if (state.requestedMs.length === 1) {
        fire = resolve;
      } else {
        resolve();
      }
      return { expired, cancel: () => {} };
    },
    endProcess: async () => {
      state.ended += 1;
    },
  };
  return { port, state, fire: () => fire() };
}

interface HarnessOptions {
  bytes?: ConfigBytes;
  engine?: () => Result;
  files?: Record<string, string>;
  deadline?: StopHookDeadlinePort;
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
        files.set(path, contents);
      },
      mkdir: async () => {},
      unlink: async (path) => files.delete(path),
    },
    pins: memoryPinStore(),
    cwd: () => '/repo/codex',
    stdoutWrite: async (text) => {
      stdout.push(text);
    },
    stderrWrite: async (text) => {
      stderr.push(text);
    },
    readConfigBytes: async () => options.bytes ?? committedConfigBytes(CONFIG),
    loadConfig: async (text) => JSON.parse(text),
    buildDeps: async () => deps,
    runEngine: async () => (options.engine ?? result)(),
    evaluateDecision: evaluateStopDecision,
    ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
  };
  return { ports, stdout: () => stdout.join(''), stderr: () => stderr.join('') };
}

function input(active: boolean, sessionId: string | null = 'codex-session'): string {
  return JSON.stringify({ stop_hook_active: active, ...(sessionId === null ? {} : { session_id: sessionId }), hook_event_name: 'Stop' });
}

// Lets any work the runner left behind run, so a late write would show.
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/**
 * Codex's rule for stdout: empty, or exactly one JSON object. usabl's answers use only decision,
 * reason, and systemMessage. Returns the object, or null for empty stdout.
 */
function codexAnswer(stdout: string): Record<string, unknown> | null {
  if (stdout === '') {
    return null;
  }
  expect(stdout.endsWith('\n')).toBe(true);
  const body = stdout.slice(0, -1);
  expect(body).not.toContain('\n');
  const payload: unknown = JSON.parse(body);
  expect(typeof payload === 'object' && payload !== null && !Array.isArray(payload)).toBe(true);
  const record = payload as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    expect(['decision', 'reason', 'systemMessage']).toContain(key);
  }
  return record;
}

describe('Codex mode stdout is empty or one JSON object with decision, reason, or systemMessage', () => {
  it('a block', async () => {
    const h = harness({ engine: regression });
    expect(await runStopHookFromStdin(input(false), h.ports, CODEX)).toBe(0);
    const answer = codexAnswer(h.stdout());
    expect(answer?.['decision']).toBe('block');
    expect(typeof answer?.['reason']).toBe('string');
    expect(String(answer?.['reason']).trim().length).toBeGreaterThan(0);
    expect(Object.keys(answer ?? {}).sort()).toEqual(['decision', 'reason']);
  });

  it('a quiet allow of a verified change writes nothing', async () => {
    const h = harness();
    expect(await runStopHookFromStdin(input(false), h.ports, CODEX)).toBe(0);
    expect(codexAnswer(h.stdout())).toBeNull();
    expect(h.stderr()).toContain('No new accessibility barriers found by automated checks. (exit 0)');
  });

  it('an allow with a notice writes one systemMessage', async () => {
    const h = harness({ files: { [BYPASS_ONCE_PATH]: 'now' } });
    expect(await runStopHookFromStdin(input(false), h.ports, CODEX)).toBe(0);
    const answer = codexAnswer(h.stdout());
    expect(Object.keys(answer ?? {})).toEqual(['systemMessage']);
    expect(String(answer?.['systemMessage'])).toContain('NO PASS - BYPASS consumed');
  });

  it('a failed run fails open with one systemMessage', async () => {
    const h = harness({ engine: failed });
    expect(await runStopHookFromStdin(input(false), h.ports, CODEX)).toBe(0);
    const answer = codexAnswer(h.stdout());
    expect(Object.keys(answer ?? {})).toEqual(['systemMessage']);
    expect(String(answer?.['systemMessage'])).toContain('NO VERDICT: RUN FAILED (exit 4)');
  });

  it('an idle run writes nothing', async () => {
    const h = harness({ engine: idle });
    expect(await runStopHookFromStdin(input(false), h.ports, CODEX)).toBe(0);
    expect(codexAnswer(h.stdout())).toBeNull();
    expect(h.stderr()).toContain('NO VERDICT: IDLE');
  });

  it('a blocking verdict with stop_hook_active true is let through with one systemMessage', async () => {
    const h = harness({ engine: regression });
    expect(await runStopHookFromStdin(input(true), h.ports, CODEX)).toBe(0);
    const answer = codexAnswer(h.stdout());
    expect(Object.keys(answer ?? {})).toEqual(['systemMessage']);
    expect(String(answer?.['systemMessage'])).toContain('usabl let this stop through without blocking again');
  });

  it('the deadline blocks once with one decision object', async () => {
    const deadline = fakeDeadline('600');
    const h = harness({
      deadline: deadline.port,
      engine: () => {
        deadline.fire();
        return result();
      },
    });
    expect(await runStopHookFromStdin(input(false), h.ports, CODEX)).toBe(0);
    await settle();
    const answer = codexAnswer(h.stdout());
    expect(Object.keys(answer ?? {}).sort()).toEqual(['decision', 'reason']);
    expect(String(answer?.['reason']).startsWith('NO PASS - usabl ran out of time')).toBe(true);
    expect(deadline.state.ended).toBe(1);
  });

  it('the deadline on an active continuation is let through with one systemMessage', async () => {
    const deadline = fakeDeadline('600');
    const h = harness({
      deadline: deadline.port,
      engine: () => {
        deadline.fire();
        return result();
      },
    });
    expect(await runStopHookFromStdin(input(true), h.ports, CODEX)).toBe(0);
    await settle();
    const answer = codexAnswer(h.stdout());
    expect(Object.keys(answer ?? {})).toEqual(['systemMessage']);
    expect(String(answer?.['systemMessage'])).toContain('continuation already active');
  });

  it('input it could not read writes one systemMessage', async () => {
    const h = harness();
    expect(await runStopHookFromStdin('{not json', h.ports, CODEX)).toBe(0);
    const answer = codexAnswer(h.stdout());
    expect(Object.keys(answer ?? {})).toEqual(['systemMessage']);
  });
});

describe('Codex mode plans to Codex limits', () => {
  it("plans to Codex's default of 600 seconds when the command sets no limit", async () => {
    expect(CODEX_DEFAULT_HOOK_TIMEOUT_SECONDS).toBe(600);
    expect(hostLimit(undefined, 'codex')).toEqual({ seconds: 600, source: 'codex-default', ignored: false });
    expect(hostLimit('abc', 'codex')).toEqual({ seconds: 600, source: 'codex-default', ignored: true });
    expect(hostLimit('900', 'codex')).toEqual({ seconds: 900, source: 'hook', ignored: false });
    const deadline = fakeDeadline(undefined);
    const h = harness({
      deadline: deadline.port,
      engine: () => {
        deadline.fire();
        return result();
      },
    });
    expect(await runStopHookFromStdin(input(false), h.ports, CODEX)).toBe(0);
    await settle();
    expect(deadline.state.requestedMs[0]).toBe((600 - 30) * 1000);
    const reason = String(codexAnswer(h.stdout())?.['reason']);
    expect(reason).toContain("Codex's default");
    // The command sets no limit, so it is not the one usabl install --codex writes, and running
    // that command again would refuse to change it. The step says to replace the command.
    expect(reason).toContain(REPLACE_STEP);
    expect(reason).not.toContain('Run usabl install --codex again');
    expect(reason).toBe(codexDefaultMessage(UNSET_SOURCE, false));
  });
});

// The parts of the Codex deadline message, typed out in full.
const OUT_OF_TIME =
  "NO PASS - usabl ran out of time: this stop took longer than usabl's own limit of 570 seconds, " +
  'so usabl stopped the check before it could check the change. Nothing is proven about this change, and no run record was saved.';
const NEXT = 'Next: narrow the change and stop again, or run usabl check by hand, or raise the limit in the hook settings. ';
const TRUST_AGAIN = 'Codex treats a changed hook as a new one: it skips the hook until each developer trusts it again with /hooks in Codex.';
// The step for a command that sets no limit. It names the missing variable, and it names no file,
// since the hook that ran may come from a file other than this project's .codex/hooks.json.
const GET_COMMAND =
  'Replace it with that command, and set the hook\'s "timeout" to the number of seconds in the command. ' +
  'To get the command, run usabl install --codex. When it refuses, it prints the command, except when the refusal is for ' +
  'a Stop entry with no hooks: remove that entry, then run it again. When it does not refuse, the command is in ' +
  '.codex/hooks.json when it finishes. ';
const REPLACE_STEP =
  'The command that ran this hook does not set USABL_STOP_HOOK_TIMEOUT, so it is not the command usabl install --codex writes, ' +
  'and usabl install --codex will not change it. ' +
  GET_COMMAND +
  TRUST_AGAIN;
// The same step when the variable was set to a value usabl ignored, so it does not say "does not set".
const REPLACE_IGNORED_STEP =
  'The command that ran this hook does not set USABL_STOP_HOOK_TIMEOUT to a value usabl can use, so it is not the command ' +
  'usabl install --codex writes, and usabl install --codex will not change it. ' +
  GET_COMMAND +
  TRUST_AGAIN;
const UNSET_SOURCE = "Codex's default, because the hook command sets no USABL_STOP_HOOK_TIMEOUT";
const IGNORED_SOURCE =
  "Codex's default, because USABL_STOP_HOOK_TIMEOUT was set to a value that is not a whole number of seconds from 1 to 999999, so usabl ignored it";
const CONTINUATION = 'usabl let this stop through without blocking again (continuation already active).';

function codexDefaultMessage(source: string, continuation: boolean, step: string = REPLACE_STEP): string {
  return [
    OUT_OF_TIME,
    `usabl's limit is the hook's limit of 600 seconds (${source}), less 30 seconds to answer before the assistant ends the hook.`,
    ...(continuation ? [CONTINUATION] : []),
    NEXT + step,
  ].join('\n');
}

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

describe('the Codex deadline message', () => {
  for (const [name, setting, source, step] of [
    ['unset', undefined, UNSET_SOURCE, REPLACE_STEP],
    ['set to a value usabl ignores', 'abc', IGNORED_SOURCE, REPLACE_IGNORED_STEP],
  ] as const) {
    it(`says to replace a command whose limit is ${name}, in full`, () => {
      for (const continuation of [false, true]) {
        const text = deadlineMessage({ limit: hostLimit(setting, 'codex'), host: 'codex', continuation, checkCommand: 'usabl check' });
        expect(text).toBe(codexDefaultMessage(source, continuation, step));
        expect(text).not.toContain('The hook command in .codex/hooks.json');
      }
    });
  }

  it('keeps its step for a command that sets the limit, in full', () => {
    const text = deadlineMessage({ limit: hostLimit('600', 'codex'), host: 'codex', continuation: false, checkCommand: 'usabl check' });
    expect(text).toBe(
      [
        OUT_OF_TIME,
        "usabl's limit is the hook's limit of 600 seconds (set by USABL_STOP_HOOK_TIMEOUT), less 30 seconds to answer before the assistant ends the hook.",
        NEXT +
          'To raise the limit, set the usabl Stop hook\'s "timeout" in .codex/hooks.json, then run usabl install --codex ' +
          `so USABL_STOP_HOOK_TIMEOUT in its command matches it. ${TRUST_AGAIN}`,
      ].join('\n'),
    );
  });

  it('says once that a changed hook needs trust again', () => {
    for (const setting of ['600', undefined, 'abc']) {
      for (const continuation of [false, true]) {
        const text = deadlineMessage({ limit: hostLimit(setting, 'codex'), host: 'codex', continuation, checkCommand: 'usabl check' });
        expect(occurrences(text, TRUST_AGAIN)).toBe(1);
        expect(occurrences(text, 'trusts it again')).toBe(1);
      }
    }
  });

  it('says once that a changed hook needs trust again in the answer the runner writes', async () => {
    for (const setting of ['600', undefined, 'abc']) {
      for (const active of [false, true]) {
        const deadline = fakeDeadline(setting);
        const h = harness({
          deadline: deadline.port,
          engine: () => {
            deadline.fire();
            return result();
          },
        });
        expect(await runStopHookFromStdin(input(active), h.ports, CODEX)).toBe(0);
        await settle();
        const answer = codexAnswer(h.stdout());
        const text = String(answer?.[active ? 'systemMessage' : 'reason']);
        expect(text).toContain('ran out of time');
        expect(occurrences(text, TRUST_AGAIN)).toBe(1);
      }
    }
  });
});

describe('Codex mode names only Codex in what it prints', () => {
  function expectNoOtherHost(text: string): void {
    for (const word of OTHER_HOST_WORDS) {
      expect(text).not.toContain(word);
    }
  }

  // Each limit source has its own words: a limit the command sets, Codex's default when it sets
  // none, and Codex's default when the value is one usabl cannot use.
  for (const [name, setting] of [
    ['set by the hook command', '600'],
    ['the Codex default', undefined],
    ['an unusable value', 'abc'],
  ] as const) {
    it(`the deadline message, with the limit ${name}`, async () => {
      for (const active of [false, true]) {
        const deadline = fakeDeadline(setting);
        const h = harness({
          deadline: deadline.port,
          engine: () => {
            deadline.fire();
            return result();
          },
        });
        expect(await runStopHookFromStdin(input(active), h.ports, CODEX)).toBe(0);
        await settle();
        const text = h.stdout() + h.stderr();
        expect(text).toContain('ran out of time');
        expectNoOtherHost(text);
        expect(text).toContain('.codex/hooks.json');
        // A step that changes the hook's timeout says the changed hook needs trust again.
        expect(text).toContain('/hooks');
        expect(text).toContain('trusts it again');
      }
    });
  }

  it('the notice about a session id it cannot use, missing or unsafe', async () => {
    for (const sessionId of [null, '../escape']) {
      const h = harness();
      expect(await runStopHookFromStdin(input(false, sessionId), h.ports, CODEX)).toBe(0);
      const text = h.stdout() + h.stderr();
      expect(text).toContain('NO PASS - usabl did not use session pins for this stop');
      expectNoOtherHost(text);
      expect(text).toContain('Codex sends session_id');
    }
  });

  it('the hint about the hook command for input it could not read', async () => {
    const h = harness();
    expect(await runStopHookFromStdin('{not json', h.ports, CODEX)).toBe(0);
    const text = h.stdout() + h.stderr();
    expect(text).toContain('check the hook command in .codex/hooks.json');
    expectNoOtherHost(text);
  });

  it('a block, a notice allow, and a failed run', async () => {
    for (const options of [{ engine: regression }, { files: { [BYPASS_ONCE_PATH]: 'now' } }, { engine: failed }] as HarnessOptions[]) {
      const h = harness(options);
      expect(await runStopHookFromStdin(input(false), h.ports, CODEX)).toBe(0);
      expectNoOtherHost(h.stdout() + h.stderr());
    }
  });
});

describe('Codex mode never reads CLAUDE_PROJECT_DIR', () => {
  let own = '';
  let other = '';
  const roots: string[] = [];

  function git(repo: string, ...args: string[]): void {
    execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
  }

  async function repository(prefix: string, configText: string): Promise<string> {
    const repo = await realpath(await mkdtemp(join(tmpdir(), prefix)));
    roots.push(repo);
    git(repo, 'init', '-q');
    await mkdir(join(repo, 'packages', 'web'), { recursive: true });
    await writeFile(join(repo, 'packages', 'web', 'index.ts'), 'export {};\n');
    await writeFile(join(repo, 'usabl.config.json'), configText);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    return repo;
  }

  beforeEach(async () => {
    // The hook's own repository has a config that does not parse, so a stop there blocks. The
    // other repository has a good one, so a stop there is verified.
    own = await repository('usabl-codex-own-', '{not-json');
    other = await repository('usabl-codex-other-', CONFIG);
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  function realPorts(host: StopHookOptions['host'], env: Record<string, string | undefined>) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const base = makeStopHookRunnerPorts({ startDir: join(own, 'packages', 'web'), env, host });
    const ports: StopHookRunnerPorts = {
      ...base,
      pins: memoryPinStore(),
      stdoutWrite: async (text) => {
        stdout.push(text);
      },
      stderrWrite: async (text) => {
        stderr.push(text);
      },
      buildDeps: async () => makeFakeDeps({ files: { 'usabl.config.json': CONFIG }, headContents: { 'usabl.config.json': CONFIG } }),
      runEngine: async () => result(),
    };
    return { base, ports, stdout: () => stdout.join(''), stderr: () => stderr.join('') };
  }

  it('works in the repository above its own folder when CLAUDE_PROJECT_DIR names another repository', async () => {
    const h = realPorts('codex', { CLAUDE_PROJECT_DIR: other });
    expect(h.base.cwd()).toBe(own);
    expect(await runStopHookFromStdin(input(false), h.ports, CODEX)).toBe(0);
    const answer = codexAnswer(h.stdout());
    expect(answer?.['decision']).toBe('block');
    expect(String(answer?.['reason'])).toContain('does not parse');
  });

  it('Claude mode still follows CLAUDE_PROJECT_DIR', async () => {
    const h = realPorts('claude', { CLAUDE_PROJECT_DIR: other });
    expect(h.base.cwd()).toBe(other);
    expect(await runStopHookFromStdin(input(false), h.ports)).toBe(0);
    expect(h.stdout()).not.toContain('"decision":"block"');
    expect(h.stderr()).toContain('No new accessibility barriers found by automated checks.');
  });

  it('says nothing about CLAUDE_PROJECT_DIR when it names a folder outside any repository', async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'usabl-codex-outside-')));
    roots.push(outside);
    const h = realPorts('codex', { CLAUDE_PROJECT_DIR: outside });
    expect(h.base.cwd()).toBe(own);
    expect(await runStopHookFromStdin(input(false), h.ports, CODEX)).toBe(0);
    const text = h.stdout() + h.stderr();
    expect(text).not.toContain('CLAUDE_PROJECT_DIR');
    expect(text).not.toContain('checked the repository the assistant stopped in');
  });
});
