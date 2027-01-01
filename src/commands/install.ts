import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { makeFsGlob } from '../deps/fs.js';
import { trustedProcess } from '../deps/git-environment.js';
import { isLinkedGitWorktree } from '../deps/linked-git-worktree.js';
import { formatInstallReport, type InstallResult } from '../install/index.js';
import { isOutsideProject, makeProjectFiles, makeProjectWorkflowReader, outsideProjectResult } from '../install/project-files.js';
import { planOverlay, writeOverlay } from '../install/overlay.js';
import { planClaude, writeClaude } from '../install/claude.js';
import { installClaudeSkills } from '../install/claude-skill.js';
import { planCursor, readCursorUiFileGlobs, writeCursor } from '../install/cursor.js';
import { planCodex, writeCodex } from '../install/codex.js';
import { installCodexSkills } from '../install/codex-skill.js';
import { installCi } from '../install/history-ci.js';
import { installDocsCi } from '../install/docs-ci.js';
import { readEnginePin } from '../install/build-info.js';
import { installChromium } from '../install/browser.js';
import { gitRunner } from '../install/repo-git.js';
import { gateBranchTarget, verifyBranchRule, type BranchRuleResult, type GhReader } from '../install/branch-rule.js';
import { installRefusal, type CliOptions } from '../surfaces/cli.js';
import { command } from './command.js';
import { isErrnoException } from './project.js';

const execFileAsync = promisify(execFile);

// A read-only gh reader for the branch-rule check. The only method issues a GET against an
// api endpoint, building the argument list internally as ['api', endpoint] and never adding
// -X or --method, so it is read-only by construction rather than by convention. The call
// uses the list form, never a shell string. gh missing (ENOENT) returns null so the
// generator can refuse honestly instead of pretending the setting was verified.
export function makeGhReader(): GhReader {
  return {
    getJson: async (endpoint) => {
      // Defense in depth: the endpoint is a fixed constant today, but reject anything shaped
      // like a flag or carrying extra tokens so it can never smuggle in a method change.
      if (endpoint.startsWith('-') || /\s/.test(endpoint)) {
        return null;
      }
      try {
        // gh is found as git is, never in a node_modules/.bin folder or in the repository, so a gh
        // a process in the session wrote there never runs with the person's gh login. A gh found
        // nowhere else throws as a missing program.
        const gh = trustedProcess('gh', [process.cwd()]);
        const { stdout, stderr } = await execFileAsync(gh.file, ['api', endpoint], { encoding: 'utf8', env: gh.env });
        return { code: 0, stdout, stderr };
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') {
          // gh is not installed at all. The generator turns this into cannot-verify.
          return null;
        }
        // A non-zero exit carries a numeric code plus captured output. Surface it so the
        // generator can tell "branch not protected" from an auth or network failure.
        const failure = error as { code?: number; stdout?: string; stderr?: string };
        if (typeof failure.code === 'number') {
          return { code: failure.code, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
        }
        return null;
      }
    },
  };
}

export type InstallInput = Pick<CliOptions, 'configPath' | 'installTarget'>;

// A pipe can split a credential across chunks. Send complete lines to the scrubber,
// including progress updates that end in a carriage return.
function installLines(write: (text: string) => void) {
  let pending = '';
  return {
    push(chunk: string) {
      pending += chunk;
      const end = Math.max(pending.lastIndexOf('\n'), pending.lastIndexOf('\r')) + 1;
      if (end === 0) return;
      write(pending.slice(0, end));
      pending = pending.slice(end);
    },
    flush() {
      if (pending) write(pending);
    },
  };
}

export const runInstallCommand = command<InstallInput, InstallResult | BranchRuleResult>(async (opts, output) => {
  // Exactly one target per run. Zero or several is refused before any file is touched.
  const refusal = installRefusal({ command: 'install', installTarget: opts.installTarget });
  if (refusal !== null) {
    output.stderr(`usabl: ${refusal.message}\n`);
    return refusal.exitCode;
  }

  if (opts.installTarget === 'browser') {
    const stdout = installLines(output.stdout);
    const stderr = installLines(output.stderr);
    const status = await installChromium(undefined, output.streams.cli ? undefined : { stdout: stdout.push, stderr: stderr.push });
    stdout.flush();
    stderr.flush();
    if (status !== 0) output.stderr('usabl: Chromium installation failed. Check the Playwright output and retry "usabl install --browser".\n');
    return status;
  }

  // branch-rule is read-only. It writes nothing and only verifies through a read-only gh
  // GET, so it takes the gh reader rather than a filesystem port.
  if (opts.installTarget === 'branch-rule') {
    // The branch to check is the one the gate workflow on disk runs on, read without writing. The
    // reader tells a folder or an unreadable file apart from no file, so neither reads as missing.
    // It reads the gate only inside this folder, so GitHub is never asked about a name from outside.
    const outcome = await verifyBranchRule(makeGhReader(), await gateBranchTarget(makeProjectWorkflowReader(process.cwd())));
    output.result = outcome;
    const stream = outcome.exitCode === 0 ? output.stdout : output.stderr;
    stream(formatInstallReport(outcome));
    return outcome.exitCode;
  }

  // Every file install reads or writes stays inside the folder it runs in. A path that is a link,
  // or sits below one, that leads out of it stops the install with exit 2 and writes nothing there.
  const installFs = makeProjectFiles(process.cwd());
  output.written = installFs.written;

  // Each generator splits into a pure plan step and a write step, mirroring init. Nothing
  // here reads a verdict, calls the gate, or consumes a file it just wrote.
  let result: InstallResult;
  try {
    if (opts.installTarget === 'overlay') {
      result = await writeOverlay(installFs, await planOverlay(installFs));
    } else if (opts.installTarget === 'claude') {
      result = await writeClaude(installFs, await planClaude(installFs));
    } else if (opts.installTarget === 'claude-skill') {
      result = await installClaudeSkills(installFs);
    } else if (opts.installTarget === 'cursor') {
      // The config is read the way every command reads it, so --config may name a file elsewhere.
      const uiFileGlobs = await readCursorUiFileGlobs(makeFsGlob(), opts.configPath);
      result = await writeCursor(installFs, await planCursor(installFs, uiFileGlobs));
    } else if (opts.installTarget === 'codex') {
      // Read-only: git rev-parse, so the message can say when Codex reads another checkout's hooks.
      result = await writeCodex(installFs, await planCodex(installFs, { linkedWorktree: () => isLinkedGitWorktree(process.cwd()) }));
    } else if (opts.installTarget === 'codex-skill') {
      result = await installCodexSkills(installFs);
    } else if (opts.installTarget === 'docs-ci') {
      // The engine pin comes from this usabl's build record, or stays the placeholder without one. git
      // reads the default branch the docs gate runs on, only locally.
      result = await installDocsCi(installFs, await readEnginePin(), gitRunner(process.cwd()));
    } else if (opts.installTarget === 'ci') {
      // The pull request gate and the default-branch history workflow that turns on debt tracking.
      result = await installCi(installFs, await readEnginePin(), gitRunner(process.cwd()));
    } else {
      output.stderr('usabl: Unknown install target. Run "usabl install --help" to see the available targets.\n');
      return 2;
    }
  } catch (error) {
    if (!isOutsideProject(error)) throw error;
    // The refusal lists any file a target that writes several had written before it stopped.
    result = outsideProjectResult(error, installFs.written);
  }

  // Exit 0 (written or already wired) goes to stdout; a refusal (exit 2) goes to stderr,
  // matching the baseline and floor commands.
  output.result = result;
  const stream = result.exitCode === 0 ? output.stdout : output.stderr;
  stream(formatInstallReport(result));
  return result.exitCode;
});
