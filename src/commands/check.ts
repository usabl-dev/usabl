import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import { run } from '../run.js';
import type { GitReader, Result, UsablConfig } from '../contracts/index.js';
import { buildDeps } from '../deps/build.js';
import { makeGitReader } from '../deps/git.js';
import { depsAtCommit, gitReaderAtCommit } from '../deps/pinned-ref.js';
import { readRegularFile, readRegularText } from '../deps/regular-file.js';
import { loadConfig, loadConfigWithBytes } from '../intake/load-config.js';
import {
  branchScopeRefusal,
  ciRefusal,
  listChangedFiles,
  localApprovalNextSteps,
  projectCli,
  ROOT_CONFIG,
  type CliOptions,
} from '../surfaces/cli.js';
import {
  BEHIND_TRUSTED_BRANCH_LINE,
  branchScopeGapText,
  checkCommandFor,
  findStartingCommit,
  MAIN_CHANGED_PIECE,
  MAIN_TIP_NOT_JUDGED_VERDICT_NOTE,
  mainChangedPolicyLines,
  mainTipNotJudgedLines,
  olderThanSetupText,
  POLICY_FROM_BRANCH_VERDICT_NOTE,
  resolveBranchScope,
  scopeGit,
  TRUSTED_BRANCH_PIECE,
  unboundLinkCheckText,
} from '../surfaces/stop-hook-scope.js';
import { UnboundLinkError } from '../deps/worktree.js';
import { frameUntrustedBlock, scrubPublishedResult } from '../surfaces/scrub.js';
import { boundField } from '../output/bounded-text.js';
import { checkGuard } from '../trust/guard.js';
import { projectSelfCheck } from '../surfaces/self-check.js';
import { RECEIPT_PATH, makeReceiptFs, receiptToSave, saveReceipt } from '../surfaces/receipt-store.js';
import { acceptedDebtPin } from '../trust/debt-pin.js';
import { withoutLocalFileBinding } from '../evidence/local-files.js';
import { noReceiptMessage, receiptConfigCheck } from '../evidence/planned-config.js';
import { prepareJudge, withoutRuntimeSettings } from '../judge/prepare.js';
import { command, type Output } from './command.js';
import { isErrnoException, repositoryRoot } from './project.js';

// The full commit id a trusted ref names, or null when it names no commit.
async function commitOfRef(ref: string): Promise<string | null> {
  const git = makeGitReader();
  return git.commitOf === undefined ? null : git.commitOf(ref);
}

// The real path of a file as the operating system opens it, or null when it cannot be read. The
// native call follows a link before the `..` after it, as opening the file does: `x/..` is the
// folder above where `x` points, not the folder that holds `x`. Node's own realpath and
// path.resolve drop `x/..` as text first, so they name a file the open does not read.
function realPathOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

// A path as typed, made absolute without collapsing `..`, so realPathOrNull reads it as an open does.
function unnormalizedFrom(cwd: string, path: string): string {
  return isAbsolute(path) ? path : `${cwd}${sep}${path}`;
}

// Whether a config path, from the folder usabl runs in, is usabl.config.json at the repository
// root once every link is followed. A path that cannot be read is not that file.
async function isRootConfig(configPath: string): Promise<boolean> {
  const named = realPathOrNull(unnormalizedFrom(process.cwd(), configPath));
  return named !== null && named === realPathOrNull(join(await repositoryRoot(), ROOT_CONFIG));
}

// The bytes of usabl.config.json at the repository root now, the file the run bound into the
// receipt and the Stop hook reads, or null when it cannot be read.
async function readRootConfigBytes(): Promise<Buffer | null> {
  try {
    return await readRegularFile(join(await repositoryRoot(), ROOT_CONFIG));
  } catch {
    return null;
  }
}

// What a check says when it saves no receipt because it planned with another config.
const NO_RECEIPT_OTHER_CONFIG =
  'saved no run record for this run. It planned with a config other than usabl.config.json at the repository ' +
  'root, the file the Stop hook plans from, so its result cannot answer a stop. The verdict of this run stands. ' +
  'The next stop runs its own check.';

/** With selfCheck: true, every verdict returns exitCode 0. Read result.verdict for the gate decision. */
export type CheckInput = Pick<CliOptions,
  'configPath' | 'trustedRef' | 'branchScope' | 'ci' | 'isolatedBrowser' | 'staticOnly' | 'json' | 'selfCheck'
>;

export const runCheckCommand = command<CheckInput, Result>(async (opts, output) => {
  // The root config is found at the repository root, the folder the Stop hook reads it from, so a
  // check from a subfolder can name it by its relative path.
  const startingCwd = process.cwd();
  const scopeFolders = opts.branchScope ? { cwd: await realpath(startingCwd), root: await repositoryRoot() } : null;
  const refusal =
    (scopeFolders === null ? null : branchScopeRefusal(opts, scopeFolders.cwd, scopeFolders.root, realPathOrNull)) ??
    ciRefusal(opts);
  if (refusal !== null) {
    output.stderr(`usabl: ${refusal.message}\n`);
    return refusal.exitCode;
  }
  if (scopeFolders !== null) {
    // The refusal above proved the config path names the root file.
    opts = { ...opts, configPath: ROOT_CONFIG };
    // The Stop hook runs at the repository root. A branch check from a subfolder runs there too, so
    // it reads the guarded files the hook reads and saves its receipt where the next stop looks.
    if (scopeFolders.cwd !== scopeFolders.root) {
      process.chdir(scopeFolders.root);
      try {
        output.baseDir = scopeFolders.root;
        return await checkProject(opts, output);
      } finally {
        if (!output.streams.cli) {
          process.chdir(startingCwd);
        }
      }
    }
  }
  return checkProject(opts, output);
});

async function checkProject(opts: CheckInput, output: Output<Result>): Promise<number> {
  // A receipt binds the bytes of usabl.config.json at the root, the file the Stop hook plans from,
  // not the bytes of the config this check plans with. So a receipt is saved only when the two are
  // the same file. Taken before the config is read, so the answer is about the file that is read.
  const plannedWithRootConfig = await isRootConfig(opts.configPath);

  // The commit the trusted ref names, read once, before anything else reads the ref. Every trusted
  // read of this check is at that commit, so a ref that moves while the check runs cannot give the
  // guard one commit and the waivers read another. The run still gets the name, so what it prints
  // names the ref as typed. A name that names no commit is read as before, and its first read, the
  // change listing, fails with git's error for it.
  const trustedCommit = opts.trustedRef === null ? null : await commitOfRef(opts.trustedRef);
  const atTrustedCommit = (git: GitReader): GitReader =>
    opts.trustedRef === null || trustedCommit === null ? git : gitReaderAtCommit(git, opts.trustedRef, trustedCommit);

  // The judge's browser. The origins it may reach come from the trusted ref, and the build digest
  // it records comes from the workflow, checked again here.
  let judge: Extract<Awaited<ReturnType<typeof prepareJudge>>, { ok: true }> | null = null;
  if (opts.isolatedBrowser) {
    const git = atTrustedCommit(makeGitReader());
    const prepared = await prepareJudge({
      trustedRef: opts.trustedRef,
      configPath: opts.configPath,
      buildDigestEnv: process.env.USABL_BUILD_DIGEST,
      readAtRef: (ref, path) => git.show(ref, path),
      readWorking: async (path) => {
        try {
          return await readRegularText(path);
        } catch (error) {
          if (isErrnoException(error) && error.code === 'ENOENT') {
            return null;
          }
          throw error;
        }
      },
      log: output.stderr,
    });
    if (!prepared.ok) {
      output.stderr(`usabl: ${prepared.message}\n`);
      return prepared.exitCode;
    }
    judge = prepared;
  }

  // The judge runs on the trusted config. The head's copy is never parsed here, so an invalid one
  // cannot stop the judge before it scans; the guard still compares its bytes and reports it.
  // Without a readable trusted config the head's copy plans the run, with its runtime settings
  // taken out, and no origin is allowed, so every screen it plans is a coverage gap.
  // The bytes a run plans from are kept, so the receipt is saved only while the root config still
  // holds those bytes. See planned-config.ts.
  let config: UsablConfig;
  let plannedBytes: Buffer | null = null;
  if (judge === null || opts.trustedRef === null) {
    const loaded = await loadConfigWithBytes(opts.configPath, output.warn);
    config = loaded.config;
    plannedBytes = loaded.bytes;
  } else {
    config = judge.config ?? withoutRuntimeSettings(await loadConfig(opts.configPath, output.warn));
  }
  const built = await buildDeps(config, {
    warn: output.warn,
    // Static-only denies live checks as explicit capability gaps instead of silent omission.
    allowedCapabilities: opts.staticOnly ? [] : ['live'],
    // buildDeps reads the trusted config and requirements itself, so it gets the commit.
    ...(opts.trustedRef === null ? {} : { trustedRef: trustedCommit ?? opts.trustedRef }),
    ...(judge === null ? {} : { isolation: judge.isolation }),
  });
  // A CI run binds no local files into its receipt: CI has none to bind, and its Result is an
  // artifact others read, where a hash of a short secret in .env could be guessed offline.
  const unpinned = opts.ci ? withoutLocalFileBinding(built) : built;
  const deps =
    opts.trustedRef === null || trustedCommit === null ? unpinned : depsAtCommit(unpinned, opts.trustedRef, trustedCommit);
  try {
    let changedFiles: string[] | undefined;
    let baseRevision: string | null = null;
    let scopePolicyRef: string | null = null;
    let policyFromBranch = false;
    let scopeNote: string | null = null;
    // The tip of the trusted branch, when the branch is behind it. CI judges against that tip.
    let mainTip: string | null = null;
    // The trusted branch the starting commit was found on, such as origin/main. It comes from the
    // repository, so it is printed inside the untrusted frame.
    let trustedBranch: string | null = null;
    const trustedBranchPieces = (): string[] =>
      trustedBranch === null ? [] : [boundField(`${TRUSTED_BRANCH_PIECE}: ${trustedBranch}`, 'gapReason')];
    if (opts.trustedRef !== null) {
      try {
        changedFiles = await listChangedFiles(deps.git, opts.trustedRef);
      } catch (err) {
        // A link no receipt can bind is the named gap a plain check gives, with the link inside
        // the untrusted frame. It checks nothing and exits 4.
        if (err instanceof UnboundLinkError) {
          output.stderr(unboundLinkCheckText(err.link) + '\n');
          return 4;
        }
        throw err;
      }
    } else if (opts.branchScope) {
      // The Stop hook's scope, found by the same function, so the receipt binds the same starting
      // commit and the next stop of this tree answers from it. A gap checks nothing and never
      // exits 0, so it cannot read as a clean check. Neither does a branch older than the setup.
      const scope = await resolveBranchScope(() => findStartingCommit(scopeGit(process.cwd())), deps.git);
      if (scope.kind === 'gap') {
        output.stderr(branchScopeGapText(scope) + '\n');
        return 4;
      }
      if (scope.kind === 'older-than-setup') {
        output.stderr(olderThanSetupText(scope) + '\n');
        return 4;
      }
      changedFiles = scope.changedFiles;
      baseRevision = scope.baseRevision;
      scopePolicyRef = scope.policyRef;
      policyFromBranch = scope.policyFromBranch;
      scopeNote = scope.note;
      mainTip = scope.mainTip;
      trustedBranch = scope.branch;
    }
    // A plain check lets the run list the changes, once, after it reads the tree it binds. The run
    // reads a link no receipt can bind as a failed run, with the link's name outside the untrusted
    // frame, so the listing records such a link, and the check then prints the named gap
    // --branch-scope gives instead. It checks nothing and exits 4. Any other listing failure is
    // left to the run, which reports it. Self-check stays advisory.
    let unboundLink: string | null = null;
    const listsInRun = opts.trustedRef === null && !opts.branchScope && !opts.selfCheck;
    const runDeps: typeof deps = !listsInRun
      ? deps
      : {
          ...deps,
          git: {
            ...deps.git,
            statusZ: () =>
              deps.git.statusZ().catch((err: unknown) => {
                if (err instanceof UnboundLinkError) unboundLink = err.link;
                throw err;
              }),
          },
        };

    // CI compares guarded policy with the tip of the trusted branch. A guarded file the trusted
    // branch changed after this branch left it is one CI reads as changed by the pull request, so
    // the check stops here, as the Stop hook does. A guard that cannot read the tip is not judged:
    // the check runs at the starting commit, as before, and says so.
    let tipProblem: string | null = null;
    if (mainTip !== null && scopePolicyRef !== null) {
      const startRef = scopePolicyRef;
      const sinceStart = await checkGuard(deps, startRef).catch(() => null);
      if (sinceStart !== null) {
        try {
          const mainChanged = (await checkGuard(deps, mainTip)).filter((path) => !sinceStart.includes(path));
          if (mainChanged.length > 0) {
            const lines = mainChangedPolicyLines(mainChanged.length, 'nothing', 'run usabl check --branch-scope again');
            const frame = frameUntrustedBlock([
              boundField(`${MAIN_CHANGED_PIECE}: ${mainChanged.join(', ')}`, 'gapReason'),
              ...trustedBranchPieces(),
            ]);
            output.stderr(`usabl: ${[lines.head, lines.why, lines.next, frame].join('\n')}\n`);
            return 2;
          }
        } catch (err) {
          tipProblem = err instanceof Error ? err.message : String(err);
        }
      }
    }

    // With a starting commit, policy is read and guarded at that commit, as the Stop hook and CI
    // read it, so a policy change committed on the branch is a guarded change here too. On a
    // branch that sets usabl up there is no policy there, so the branch's own is read, and the
    // verdict line says it is not approved yet. Deps are still built without a trusted ref, so a
    // saved session still signs the scan in.
    const policyRef = opts.trustedRef ?? scopePolicyRef;
    // The receipt carries the accepted debt the run judged with, so a Stop hook whose session pinned
    // less does not answer from it.
    let acceptedDebt: string | null = null;
    const ran = await run(runDeps, config, {
      ...(policyRef === null ? {} : { trustedRef: policyRef }),
      ...(changedFiles === undefined ? {} : { changedFiles }),
      ...(baseRevision === null ? {} : { baseRevision }),
      ...(mainTip === null ? {} : { mainTip }),
      onEffectiveFloor: (used) => {
        acceptedDebt = acceptedDebtPin(used.floor, used.effectiveFloor);
      },
      // Only for a person at a terminal: not beside JSON, and not in the check an assistant runs.
      ...(output.streams.onScreen && !opts.json && !opts.selfCheck ? { onScreen: output.streams.onScreen } : {}),
    });
    if (unboundLink !== null) {
      output.stderr(unboundLinkCheckText(unboundLink) + '\n');
      return 4;
    }
    if (scopeNote !== null) {
      output.stderr(scopeNote + '\n');
    }
    const result = judge === null ? ran : judge.finish(ran);
    // Why the check could not judge against the tip of the trusted branch, or null.
    const tipDebt = result.debt?.mainTip;
    const tipNotJudged = tipProblem ?? (tipDebt !== undefined && !tipDebt.judged ? (tipDebt.detail ?? 'no reason given') : null);
    // Verified local checks persist local proof so the stop-hook fast path can re-check without a
    // browser. A CI run saves none. The write never follows a symbolic link.
    // A run planned with another config, or with the trusted ref's config through the judge, saves
    // none: its receipt would answer a stop planned with a config it did not read.
    // A check that could not judge against the tip saves no receipt, so the next stop runs the check.
    const receipt = tipNotJudged === null ? receiptToSave(result, { ci: opts.ci, acceptedDebt, mainTip, sessionHash: deps.sessionHash ?? null }) : null;
    // The root config is read once more just before the save. A second process that swapped it
    // while the check ran leaves bytes the check did not plan with, or a receipt bound to them.
    const configCheck =
      receipt === null || plannedBytes === null || !plannedWithRootConfig || judge !== null
        ? null
        : await receiptConfigCheck({
            deps: (await realpath(process.cwd())) === (await repositoryRoot()) ? deps : null,
            config,
            receipt,
            plannedBytes,
            currentBytes: await readRootConfigBytes(),
          });
    if (receipt !== null && (!plannedWithRootConfig || judge !== null)) {
      output.stderr(`usabl: ${NO_RECEIPT_OTHER_CONFIG}\n`);
    } else if (configCheck !== null && configCheck !== 'bound') {
      output.stderr(`usabl: ${noReceiptMessage(configCheck)}\n`);
    } else if (receipt !== null) {
      const saved = await saveReceipt(makeReceiptFs(process.cwd()), receipt, checkCommandFor(baseRevision));
      if (saved.status === 'saved') {
        output.written = [RECEIPT_PATH];
      } else {
        output.stderr(`usabl: ${saved.message}\n`);
      }
    }
    output.result = scrubPublishedResult(result);
    if (opts.selfCheck) {
      // Self-check is advisory and keeps exit 0 so stop-hook remains the only gate for continuation.
      const advisory = projectSelfCheck(result, config);
      output.stdout(advisory.message + '\n');
      return advisory.advisoryExitCode;
    }
    const verdictNotes = [
      ...(policyFromBranch ? [POLICY_FROM_BRANCH_VERDICT_NOTE] : []),
      ...(tipNotJudged === null ? [] : [MAIN_TIP_NOT_JUDGED_VERDICT_NOTE]),
    ];
    const projected = projectCli(result, verdictNotes.length === 0 ? {} : { verdictNote: verdictNotes.join(', ') });
    if (tipNotJudged !== null) {
      const frame = frameUntrustedBlock([boundField(`reason: ${tipNotJudged}`, 'gapReason')]);
      output.stderr(`usabl: ${[...mainTipNotJudgedLines('run usabl check --branch-scope again'), frame].join('\n')}\n`);
    }
    // A regression the fixes main confirmed after this branch left it made stricter says so.
    const behind =
      result.accessibilityVerdict === 'regression' && tipDebt !== undefined && tipDebt.judged && tipDebt.lowered > 0;
    const branchPieces = trustedBranchPieces();
    const behindLines = !behind
      ? []
      : [BEHIND_TRUSTED_BRANCH_LINE, ...(branchPieces.length === 0 ? [] : [frameUntrustedBlock(branchPieces)])];
    if (opts.json) {
      output.rawStdout(projected.json + '\n');
      if (behind) output.stderr(`usabl: ${behindLines.join('\n')}\n`);
      return projected.exitCode;
    }
    // A local run has no pull request to approve on, so it also says how to clear the state here.
    const nextSteps =
      opts.trustedRef === null
        ? localApprovalNextSteps(result, policyRef === null ? 'last-commit' : 'starting-commit')
        : [];
    output.stdout([projected.text, ...behindLines, ...nextSteps].join('\n') + '\n');
    return projected.exitCode;
  } finally {
    // Always close browser resources, even when run() throws before returning a Result.
    await deps.browser.close();
  }
}
