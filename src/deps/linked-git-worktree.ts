/**
 * Whether a folder is inside a linked Git worktree: a checkout made with `git worktree add`, which
 * shares the main checkout's repository. Codex reads a linked worktree's hooks from the main
 * checkout, so `usabl install --codex` and `usabl doctor` need to know.
 *
 * git answers it: `git rev-parse --git-dir --git-common-dir` prints the folder of this checkout's
 * own Git data and the folder it shares. They are the same folder in a main checkout, and differ
 * in a linked worktree. usabl reads no file to learn this: it asks git, and resolves the links in
 * the two paths git prints so a linked folder name cannot make them differ. The paths are compared
 * and then dropped, so none of them reaches any output.
 *
 * The answer is null when usabl cannot tell: not a Git repository, git not found, a timeout, or
 * output usabl does not understand. Callers read null as no linked worktree known.
 */
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { GIT_ENVIRONMENT, gitProcess } from './git-environment.js';

const execFileAsync = promisify(execFile);

// The longest git may take to answer. rev-parse reads a few small files, so this is ample.
const GIT_TIMEOUT_MS = 10_000;

export async function isLinkedGitWorktree(cwd: string): Promise<boolean | null> {
  let stdout: string;
  try {
    const git = gitProcess(cwd);
    // --path-format is not used: it came in Git 2.31, and usabl supports Git 2.30. Without it,
    // each path may be relative to cwd, so both are resolved against cwd below.
    ({ stdout } = await execFileAsync(git.file, ['rev-parse', '--git-dir', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      env: { ...git.env, ...GIT_ENVIRONMENT },
    }));
  } catch {
    return null;
  }
  if (!stdout.endsWith('\n')) {
    return null;
  }
  const lines = stdout.slice(0, -1).split('\n');
  const [gitDir, commonDir] = lines;
  if (lines.length !== 2 || gitDir === undefined || commonDir === undefined || gitDir.length === 0 || commonDir.length === 0) {
    return null;
  }
  try {
    const [own, shared] = await Promise.all([realpath(resolve(cwd, gitDir)), realpath(resolve(cwd, commonDir))]);
    return own !== shared;
  } catch {
    return null;
  }
}
