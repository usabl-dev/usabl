import type { BaselineProgress } from '../baseline/index.js';
import type { ScanProgress } from '../coverage/scan-progress.js';
import { ConfigNotFoundError } from '../intake/load-config.js';
import { scrubOutboundData, UNTRUSTED_FRAME_END, UNTRUSTED_FRAME_START } from '../surfaces/scrub.js';

export interface CommandResult<T> {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Absolute folder that written paths are relative to. A branch check runs at the repository root. */
  baseDir: string;
  /** Paths in write order, including writes completed before a refusal. */
  written: readonly string[];
  /**
   * For check, the scrubbed --json document. It has no untrusted text frame.
   * Local receipts include receipt.localFilesHash. Never publish the raw document.
   * With selfCheck, read result.verdict because every verdict returns exitCode 0.
   */
  result: T | null;
}

export interface CommandStreams {
  // Deliver prompts and warnings as they happen, before a command waits for input.
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  onScreen?: (progress: ScanProgress | BaselineProgress) => void;
  // The installed entry point handles uncaught errors and inherits child stdio.
  cli?: boolean;
}

export interface Output<T> {
  stdout(text: string): void;
  /** Write already-scrubbed structured output (such as JSON) without line-level re-scrubbing. */
  rawStdout(text: string): void;
  stderr(text: string): void;
  warn(line: string): void;
  baseDir: string;
  written: readonly string[];
  result: T | null;
  streams: CommandStreams;
}

export function exitCodeForUncaught(err: unknown): number {
  return err instanceof ConfigNotFoundError ? 2 : 4;
}

// Scrub the contents of each line. The report has already framed untrusted text,
// and treating the entire report as one field would erase those boundaries.
function scrubOutput(text: string): string {
  return text.replace(/[^\n]+/g, (line) => {
    if (line === UNTRUSTED_FRAME_START || line === UNTRUSTED_FRAME_END) return line;
    // Installer messages can include token assignments shorter than the general scrubber matches.
    return scrubOutboundData(line).replace(/(\btoken\s*=\s*)[a-z0-9+/_=.-]+/gi, '$1[REDACTED]');
  });
}

/** Do not run commands concurrently in one Node process. A branch check can change the working directory. */
export function command<Input, T>(run: (input: Input, output: Output<T>) => Promise<number>) {
  return async (input: Input, streams: CommandStreams = {}): Promise<CommandResult<T>> => {
    let stdout = '';
    let stderr = '';
    const output: Output<T> = {
      streams,
      baseDir: process.cwd(),
      written: [],
      result: null,
      stdout(text) {
        if (!streams.cli) text = scrubOutput(text);
        stdout += text;
        streams.stdout?.(text);
      },
      rawStdout(text) {
        stdout += text;
        streams.stdout?.(text);
      },
      stderr(text) {
        if (!streams.cli) text = scrubOutput(text);
        stderr += text;
        streams.stderr?.(text);
      },
      warn: (line) => output.stderr(`${line}\n`),
    };
    let exitCode: number;
    try {
      exitCode = await run(input, output);
    } catch (error) {
      if (streams.cli) throw error;
      exitCode = exitCodeForUncaught(error);
      output.result = null;
      const message = error instanceof Error ? error.message : String(error);
      output.stderr(`usabl: ${scrubOutboundData(message)}\n`);
    }
    return { exitCode, stdout, stderr, baseDir: output.baseDir, written: output.written, result: output.result };
  };
}
