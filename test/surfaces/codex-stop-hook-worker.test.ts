/**
 * The stop-hook command runs the checks in a worker thread, and the host reaches the checks only
 * in the data it sends that worker. These tests take the path the real command takes:
 * runStopHookFromStdin with no ports, so it builds the command's own ports and hands the checks to
 * a worker. The worker is started here, in this thread, on a real MessageChannel, so the start
 * message is copied the way a worker thread copies it. A test cannot start the real worker file
 * without a build, so only takeStopHookWorker is replaced. The checks get the same fake ports the
 * other Codex tests use, so nothing reads or writes the checkout.
 */
import { MessageChannel, type Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Result } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { evaluateStopDecision } from '../../src/surfaces/stop-hook.js';
import type { StartedWorker } from '../../src/surfaces/stop-hook-worker-start.js';
import {
  runStopHookFromStdin,
  runStopHookWorker,
  type StopHookRunnerPorts,
  type StopWorkerData,
} from '../../src/surfaces/stop-hook-runner.js';
import { committedConfigBytes } from '../support/config-bytes.js';
import { memoryPinStore } from '../support/memory-pin-store.js';

const workers = vi.hoisted(() => ({ take: (): unknown => undefined }));

vi.mock('../../src/surfaces/stop-hook-worker-start.js', () => ({
  STOP_HOOK_WORKER_FILE: 'stop-hook-worker.js',
  startStopHookWorkerEarly: () => {},
  takeStopHookWorker: () => workers.take(),
}));

const CONFIG = JSON.stringify({
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: [],
});

function verified(): Result {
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
  };
}

// The worker's checks keep their writes of the answer, which go to the thread that keeps the
// deadline, and get fakes for everything else.
function fakeChecks(ports: StopHookRunnerPorts): StopHookRunnerPorts {
  const files = new Map<string, string>();
  const deps = makeFakeDeps({ files: { 'usabl.config.json': CONFIG }, headContents: { 'usabl.config.json': CONFIG } });
  return {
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
    stdoutWrite: ports.stdoutWrite,
    stderrWrite: ports.stderrWrite,
    readConfigBytes: async () => committedConfigBytes(CONFIG),
    loadConfig: async (text) => JSON.parse(text),
    buildDeps: async () => deps,
    runEngine: async () => verified(),
    evaluateDecision: evaluateStopDecision,
  };
}

// A worker whose other end runs the worker side of a stop in this thread. It records the data the
// start message carried after the channel copied it.
function inThreadWorker(): { started: StartedWorker; received: StopWorkerData[] } {
  const { port1, port2 } = new MessageChannel();
  const received: StopWorkerData[] = [];
  port1.once('message', (message: { type: 'start'; data: StopWorkerData }) => {
    received.push(message.data);
    void runStopHookWorker(port1, message.data, fakeChecks);
  });
  let exit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    exit = resolve;
  });
  const worker = {
    postMessage: (message: unknown) => port2.postMessage(message),
    on: (event: string, listener: (...args: unknown[]) => void) => {
      port2.on(event as 'message', listener);
      return worker;
    },
    terminate: async () => {
      port1.close();
      port2.close();
      exit(0);
      return 0;
    },
  };
  return { started: { worker: worker as unknown as Worker, failed: new Promise<unknown>(() => {}), exited }, received };
}

// A stop with no session_id, so the checks print the session id notice, whose words name the host.
const NO_SESSION_ID = JSON.stringify({ stop_hook_active: false, hook_event_name: 'Stop' });

async function stopThroughWorker(host: 'codex' | 'claude'): Promise<{ stdout: string; received: StopWorkerData[] }> {
  const { started, received } = inThreadWorker();
  workers.take = () => started;
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const code = await runStopHookFromStdin(NO_SESSION_ID, undefined, { host });
  expect(code).toBe(0);
  return { stdout: stdout.mock.calls.map((call) => String(call[0])).join(''), received };
}

describe('the host reaches the checks in the worker thread', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Codex: the session id notice names Codex and .codex/hooks.json', async () => {
    const { stdout, received } = await stopThroughWorker('codex');
    expect(received).toHaveLength(1);
    expect(received[0]?.options.host).toBe('codex');
    // Codex reads stdout as one JSON object.
    expect(stdout.endsWith('\n')).toBe(true);
    expect(stdout.slice(0, -1)).not.toContain('\n');
    const payload = JSON.parse(stdout) as Record<string, unknown>;
    expect(Object.keys(payload)).toEqual(['systemMessage']);
    const message = String(payload['systemMessage']);
    expect(message).toContain('NOT verified - usabl did not use session pins for this stop');
    expect(message).toContain(
      'run the hook from Codex: Codex sends session_id in its Stop hook input. Use the command usabl install --codex ' +
        'writes in .codex/hooks.json. Each stop goes without the drift comparison until then.',
    );
    for (const word of ['.claude', '.cursor', 'Claude', 'Cursor', 'conversation_id']) {
      expect(message).not.toContain(word);
    }
  });

  it('Claude Code: the same stop names Claude Code, so the words follow the host', async () => {
    const { stdout, received } = await stopThroughWorker('claude');
    expect(received[0]?.options.host).toBe('claude');
    const message = String((JSON.parse(stdout) as Record<string, unknown>)['systemMessage']);
    expect(message).toContain('(Claude Code sends session_id, Cursor sends conversation_id)');
    expect(message).not.toContain('.codex/hooks.json');
  });
});
