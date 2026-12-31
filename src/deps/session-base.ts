/**
 * What a session file git tracks is compared with: the trusted ref of the run, and with none the commit
 * where the branch left the default branch git records for origin, found as the Stop hook finds it. See
 * session-source.ts for the rule it serves.
 */
import { findStartingCommit, scopeGit } from '../surfaces/stop-hook-scope.js';
import { makeGitReader } from './git.js';
import { UnreadableTrustedRef, type FindTrustedBase } from './session-source.js';

/** `cwd` is the folder the run works in, where the trusted ref is read. */
export function trustedSessionBase(cwd: string, trustedRef?: string): FindTrustedBase {
  return async (top) => {
    if (trustedRef !== undefined) {
      const git = makeGitReader({ cwd });
      // Read once here, so a ref git cannot read ends the run with git's reason and the fix for it.
      await git.lsTree(trustedRef, ['.gitignore']).catch((error: unknown) => {
        throw new UnreadableTrustedRef(error);
      });
      return { ref: trustedRef, git };
    }
    const git = scopeGit(top);
    const start = await findStartingCommit(git);
    if (start.kind === 'found') return { ref: start.commit, git: makeGitReader({ cwd: top }) };
    const remotes = await git(['remote']);
    return remotes.stdout.split('\n').includes('origin') ? 'no-base' : 'no-origin';
  };
}
