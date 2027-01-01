import { gitIgnoreState, SESSION_STATE_PATH } from '../deps/session.js';
import { loadConfig } from '../intake/load-config.js';
import { openSessionBrowser, runSession, waitForPerson } from '../session/index.js';
import { command } from './command.js';

export interface SessionInput {
  configPath: string;
  confirm?: typeof waitForPerson;
}

export const runSessionCommand = command<SessionInput, { saved: boolean }>(async (opts, output) => {
  const exitCode = await runSession({
    cwd: process.cwd(),
    configPath: opts.configPath,
    loadConfig: (path) => loadConfig(path, output.warn),
    gitIgnoreState,
    openBrowser: openSessionBrowser,
    waitForConfirmation: opts.confirm ?? waitForPerson,
    out: (line) => output.stdout(`${line}\n`),
    err: output.warn,
  });
  if (exitCode === 0) output.written = [SESSION_STATE_PATH];
  output.result = { saved: exitCode === 0 };
  return exitCode;
});
