/**
 * `run(deps, config)` is the whole engine sequencer: guard, cover, scan, gate, maybe receipt.
 * It never decides a verdict. The gate does. This file only sequences injected I/O.
 *
 * Guard runs first. Diverged working-tree floor and waiver bytes are not parsed,
 * because a crash would fail open (exit 4) instead of blocking as approval_required.
 * Affected UI still scans so mixed policy PRs keep accessibility findings.
 *
 * Coverage mapping comes from the planner shared by tests and production code.
 * A local fallback mapper is forbidden because it could hide unmapped UI as idle.
 *
 * No hidden filesystem, git, or browser. Callers pass Deps (real or `makeFakeDeps`).
 * Sampling is forbidden: every affected surface is scanned, or we do not claim verified.
 */
import type {
  Coverage,
  CoverageGap,
  Deps,
  EvidenceFloor,
  Finding,
  Result,
  ScreenScan,
  UsablConfig,
  Waiver,
  WaiverLedger,
} from './contracts/index.js';
import { computeCoverage } from './coverage/planner.js';
import { parseDocsManifest, type DocsManifest } from './coverage/docs-manifest.js';
import { computeDocsCoverage } from './coverage/docs-planner.js';
import { scanProgress, type ScanProgress } from './coverage/scan-progress.js';
import { markUnseenScreens } from './coverage/unseen.js';
import { mapFindingToSource, type DocsPageClosure } from './docs/source-map.js';
import { enrichAppFindings } from './app/source-map.js';
import { gate, renderEvidenceOf } from './gate/index.js';
import {
  earliestAppliedWaiverExpiry,
  localFilesChangedDuringCheckGap,
  mintReceipt,
  scannerVersionGaps,
  summarizeApplicability,
  treeChangedDuringCheckGap,
} from './evidence/receipt.js';
import { EMPTY_FLOOR, EVIDENCE_FLOOR_PATH, parseEvidenceFloor } from './evidence/floor.js';
import { computeLocalFilesHash } from './evidence/local-files.js';
import { parseWaiver } from './evidence/waivers.js';
import { parseUsablConfig } from './intake/config.js';
import { loadRequirements } from './intake/load.js';
import { overlayRequirementsFs } from './intake/overlay-fs.js';
import { unknownSurfaceGapsForRun } from './intake/requirement-surfaces.js';
import { checkGuard } from './trust/guard.js';
import { debtStatusOf, historyUnappliedReason, loadDebtTracking } from './history/tracking.js';
import { debtAgeUnknown, debtDeadlines } from './history/policy.js';

// Declared here rather than imported from baseline/, which imports run() and would cycle.
const CONFIG_PATH = 'usabl.config.json';

export interface RunOptions {
  changedFiles?: string[];
  /** Baseline, debt history and floor pruning check the full registered inventory. */
  fullScan?: boolean;
  trustedRef?: string;
  // The commit the changed list was taken from, when the caller listed every change since it. The
  // receipt records it, so the receipt does not stand for a check of a different set of changes.
  // Without changedFiles the run lists only uncommitted changes, so the receipt records null.
  baseRevision?: string | null;
  // Called once, before the scan, with the committed floor and the floor the gate judges this run
  // with, which the debt history lowered. The Stop hook pins the second at the first stop of a
  // session and compares it at every later one. Data only: it changes nothing the run decides.
  onEffectiveFloor?: (used: { floor: EvidenceFloor; effectiveFloor: EvidenceFloor }) => void;
  // The tip of the trusted branch, when it is ahead of trustedRef. CI judges a pull request against
  // that tip, so the run also lowers the floor by the fixes main confirmed up to it and judges with
  // the stricter floor. Absent, as in CI and in a plain usabl check, the run is judged as before.
  mainTip?: string;
  // Called as each screen's scan starts and finishes, for a caller that shows progress. Data only: it
  // changes nothing the run decides, and one that throws changes nothing either. See scan-progress.ts.
  onScreen?: (progress: ScanProgress) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// Exported so the read-only doctor projection can report waiver-ledger parse health without
// re-implementing a weaker validator. run() stays the only caller that acts on the result.
export function parseWaiverLedger(value: unknown): WaiverLedger {
  if (!isRecord(value)) {
    throw new Error('waiver ledger must be an object');
  }
  if (value['version'] !== 1) {
    throw new Error('waiver ledger version must be 1');
  }
  const waiversRaw = value['waivers'];
  if (!Array.isArray(waiversRaw)) {
    throw new Error('waiver ledger waivers must be an array');
  }
  return { version: 1, waivers: waiversRaw.map((waiver, index) => parseWaiver(waiver, index)) };
}

async function readJson(read: (path: string) => Promise<string | null>, path: string): Promise<unknown | null> {
  const raw = await read(path);
  if (raw === null) return null;
  return JSON.parse(raw);
}

export async function run(deps: Deps, config: UsablConfig, opts: RunOptions = {}): Promise<Result> {
  return runCore(deps, config, opts, []);
}

/**
 * run(), and the gaps the gate raised from comparing the run with the committed floor: the version
 * 1 placeholder counts and the floor that predates row keys. They are in the Result's coverage gaps
 * too, as the same objects, because a reader must see every gap the verdict was reached from. This
 * list is how a caller tells them apart from measurement gaps without trusting a ref or a reason,
 * which any check runner can set to anything. `usabl baseline` uses it, because it is the command
 * that replaces an old floor and must not refuse on the gaps that say to run it.
 */
export async function runWithFloorGaps(
  deps: Deps,
  config: UsablConfig,
  opts: RunOptions = {},
): Promise<{ result: Result; floorGaps: CoverageGap[] }> {
  const floorGaps: CoverageGap[] = [];
  const result = await runCore(deps, config, opts, floorGaps);
  return { result, floorGaps };
}

async function runCore(deps: Deps, config: UsablConfig, opts: RunOptions, floorGapSink: CoverageGap[]): Promise<Result> {
  try {
    // The tree this run plans from. It is read again after the scan, and the receipt binds it, so a
    // file written while the check runs can never be bound into a receipt that did not see it.
    const treeBeforePlanning = await deps.git.writeTree();
    // The same for the files the app reads that git does not see (.env files, localFiles, and the
    // config bytes). The tree reads cannot see an edit to one, so they are read here and again at
    // the second tree read, and the receipt binds this first value. Null when the run binds no
    // local files, as a --ci run does.
    const localFilesBeforePlanning = await readLocalFilesHash(deps, config);
    const inputs = opts.fullScan ? 'all' : opts.changedFiles ?? (await deps.git.statusZ()).map((c) => c.path);
    const guardDivergedPaths = await checkGuard(deps, opts.trustedRef ?? 'HEAD');
    const scanConfigResolution = await scanConfigForCoverage(deps, config, guardDivergedPaths, opts.trustedRef);
    const scanConfig = scanConfigResolution.config;
    const coverageFs = overlayUntrustedManifests(deps, guardDivergedPaths, opts.trustedRef);
    // Parsed once and handed to both planners, so the screen id check and the docs plan read the
    // same manifest and the file is read once per run.
    const docsManifest = await parseDocsManifest(coverageFs);
    // The workspace manifests are read at the same trusted ref the guard compares against.
    const trustedRef = opts.trustedRef ?? 'HEAD';
    // App scan targets require a readable app configuration at the trusted ref.
    const discoveredCoverage: Coverage = scanConfigResolution.unreadable === null
      ? await computeCoverage(coverageFs, scanConfig, inputs, docsManifest, file => deps.git.show(trustedRef, file))
      : { changedFiles: inputs === 'all' ? [] : inputs, affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: false };
    const docsCoverage = computeDocsCoverage(docsManifest, discoveredCoverage.changedFiles, undefined, opts.fullScan);
    const affected = [...discoveredCoverage.affected, ...docsCoverage.affected];
    const planned = [...affected, ...(discoveredCoverage.additionalScreens ?? [])];
    // Idle means nothing UI-touching changed. A run whose scan configuration could not be read
    // cannot tell whether anything UI-touching changed, because the globs that decide it are the
    // ones it failed to read. Both states plan zero screens, so without this the two arrive at the
    // gate as the same fact and an unreadable configuration exits 0 as an accessibility pass. The
    // gap below then carries the reason, and the gate ranks it as not_covered.
    const nothingToCheck =
      scanConfigResolution.unreadable === null &&
      discoveredCoverage.nothingToCheck &&
      docsCoverage.nothingToCheck;
    const intakeFs = overlayRequirementsFs(deps.fs, deps.git, scanConfig, opts.trustedRef);
    const loadedRequirements = await loadRequirements(intakeFs, scanConfig);
    const intakePolicyPaths =
      loadedRequirements.ok
        ? []
        : [intakeFailurePath(loadedRequirements.path, config)].filter((path) => path.length > 0);
    const intakeGap = loadedRequirements.ok
      ? null
      : unloadableRequirementsGap(intakeFailurePath(loadedRequirements.path, config), loadedRequirements.reason);
    const policyDivergedPaths = [...new Set([...guardDivergedPaths, ...intakePolicyPaths])].sort();

    const policyUntrusted = policyDivergedPaths.length > 0;
    const readTrustFile = (path: string): Promise<string | null> => {
      // Floor and waivers can be pinned to a trusted ref so a PR cannot claim
      // verified against acceptance bytes it just changed in the working tree.
      if (opts.trustedRef !== undefined) {
        return deps.git.show(opts.trustedRef, path);
      }
      if (policyUntrusted) {
        return Promise.resolve(null);
      }
      return deps.fs.readFile(path);
    };
    // The floor and the debt are read before the scan. They depend only on the policy reads above
    // and the debt history, never on what the scan sees, so a run whose scan fails still reports
    // the debt it would judge with, and the Stop hook can pin it.
    const floor = await readFloorOrEmpty(readTrustFile, policyUntrusted);
    // The floor lowered by the fixes main confirmed up to the base commit. It never holds an
    // identity the floor does not, nor a count above the floor's, and it is the floor itself when
    // there is no usable history. See src/history/.
    const debt = await loadDebtTracking(deps.history, floor, opts.trustedRef ?? 'HEAD', { mainTip: opts.mainTip });
    opts.onEffectiveFloor?.({ floor, effectiveFloor: debt.effectiveFloor });
    // The overdue debt policy's deadlines, from the configuration this run planned with, the floor as
    // committed, and when main first saw each barrier. Undefined when the policy is off, and then the
    // gate is handed nothing new. See src/history/policy.ts and src/gate/overdue.ts.
    const debtDeadlinesForGate = debtDeadlines(scanConfig.debtPolicy, floor, debt.identities);
    // With maxAgeDays set, the accepted identities whose age the history cannot give, and why. The
    // gate makes one on a checked screen a gap, so an unknown age never reads as "not overdue".
    // Undefined when the policy is off or sets no maxAgeDays.
    const debtAgeUnknownForGate = debtAgeUnknown(scanConfig.debtPolicy, floor, debt);
    // A history that exists and could not be applied, as in a shallow clone, is a gap reason for the
    // gate, never a quiet fall back to the committed floor. Null when the history was read or there
    // is none, and then the gate is handed nothing new.
    const historyUnapplied = historyUnappliedReason(debt.read);

    // Malformed intake cannot self-grade. The harness stays closed until policy is valid.
    // Guarded-file edits still scan affected UI so mixed PRs keep accessibility findings.
    const scanned: ScreenScan[] = [];
    const canScan = loadedRequirements.ok && !nothingToCheck;
    if (canScan) {
      const progress = scanProgress(opts.onScreen, planned, debt.effectiveFloor);
      for (const [index, s] of planned.entries()) {
        progress.started(index);
        const scan = await deps.checkRunner.scan({
          id: s.screenId,
          url: s.url,
          ...('profile' in s && s.profile !== undefined ? { profile: s.profile } : {}),
        });
        scanned.push(scan);
        progress.finished(index, scan);
      }
    }
    // A screen the engine never reached still returns a scan, and axe still fires document-level
    // rules on the blank document it got. Those drafts are removed here, before the gate sees
    // them, because a finding about a page nobody rendered is not evidence at all.
    const { screens, unseenScreenIds } = markUnseenScreens(scanned);
    // A requirement whose surface names no screen is never scanned, so nothing checked it.
    const requirementGaps = canScan
      ? await unknownSurfaceGapsForRun(
          loadedRequirements.bundle,
          coverageFs,
          scanConfig,
          (docsManifest?.pages ?? []).map((page) => page.pageId),
        )
      : [];
    const drafts = screens.flatMap((s) => s.drafts);

    const waivers = await readWaiversOrEmpty(readTrustFile, policyUntrusted);
    // The second read, after the scan and every policy read, and before the gate. A different tree
    // means the scan may have seen files that are not the ones planned or the ones there now. That
    // is a not-covered gap the gate weighs, never a verified result. An idle run plans nothing and
    // scans nothing, so it is left as it is.
    const treeChangedDuringCheck = !nothingToCheck && (await deps.git.writeTree()) !== treeBeforePlanning;
    // The second read of the local files, with the same config as the first. Two unreadable reads
    // are equal, and the receipt then binds the unreadable value, which never matches.
    const localFilesChangedDuringCheck =
      !nothingToCheck && (await readLocalFilesHash(deps, config)) !== localFilesBeforePlanning;

    const coverage: Coverage = {
      ...discoveredCoverage,
      affected,
      nothingToCheck,
      unresolvedFiles: [...discoveredCoverage.unresolvedFiles, ...docsCoverage.unresolvedFiles],
      gaps: [
        // First, because it explains why nothing this run measured can be bound to one tree.
        ...(treeChangedDuringCheck ? [treeChangedDuringCheckGap()] : []),
        // Next, for the same reason: what the scan measured cannot be bound to these files.
        ...(localFilesChangedDuringCheck ? [localFilesChangedDuringCheckGap()] : []),
        // A scanner version usabl cannot read cannot be bound, so no receipt could stand for this
        // run. The gap makes that not covered, never verified. An idle run binds nothing.
        ...(nothingToCheck ? [] : scannerVersionGaps(deps.scannerVersions)),
        // After the tree and scanner version gaps, so the surfaces that name one example per gap
        // state name this one when neither of those is present. It explains why no app screen
        // appears on this run. Docs screens can still appear below it.
        ...(scanConfigResolution.unreadable === null ? [] : [scanConfigResolution.unreadable]),
        // Next, because it explains why no screen at all was scanned on this run.
        ...(intakeGap === null ? [] : [intakeGap]),
        ...discoveredCoverage.gaps,
        ...docsCoverage.gaps,
        ...screens.flatMap((screen) => screen.gaps),
        ...requirementGaps,
      ],
    };

    // Some screens unseen is a partial run: the gaps above carry it to not_covered and the screens
    // that were reached still report. Every screen unseen is not a partial run. Nothing was
    // measured, so no accessibility verdict would be honest and there is nothing for the gate to
    // weigh. Refuse on the channel a crash already uses: no verdict, exit 4, the reason in the
    // summary. This is not idle, because nothingToCheck stays false when UI files did change.
    if (screens.length > 0 && unseenScreenIds.length === screens.length) {
      return {
        schemaVersion: 'usabl.result.v1',
        verdict: null,
        summary: unseenRunSummary(unseenScreenIds, (discoveredCoverage.additionalScreens?.length ?? 0) > 0),
        screens,
        coverage,
        findings: [],
        receipt: null,
        dirtyGuardedPaths: policyDivergedPaths,
        exitCode: 4,
        accessibilityVerdict: null,
        accessibilityExitCode: 4,
        paidDownCount: 0,
        floorHeadroom: [],
        floorUnconfirmed: [],
      };
    }

    // One definition of "measured this run and clean": a scanned screen with no coverage gap. The
    // gate uses it to decide which floored identities it may claim `fixed`, and paidDownCount below
    // reuses the `fixed` status the gate produced, so the two cannot drift. A cleanly scanned screen
    // with no barrier and a screen nobody scanned both produce zero drafts, which is why the gate
    // cannot infer this from the drafts and needs it as input.
    const cleanlyScannedScreens = new Set(
      screens.filter((screen) => screen.gaps.length === 0).map((screen) => screen.screenId),
    );

    const now = deps.clock();
    const gated = gate({
      coverage,
      // The two reasons for approval, kept apart so the approval line can say what happened: the
      // guarded paths that changed, and whether the requirements failed to load. Their union is
      // policyDivergedPaths, which the Result still reports as dirtyGuardedPaths.
      guardDivergedPaths: [...new Set(guardDivergedPaths)].sort(),
      requirementsUnloaded: intakePolicyPaths.length > 0,
      drafts,
      floor: debt.effectiveFloor,
      waivers,
      now,
      cleanlyScannedScreens,
      // What each screen showed of itself, so the gate can tell a fixed floored barrier from one in
      // content that never mounted. See GateInput.renderEvidence.
      renderEvidence: renderEvidenceOf(screens),
      ...(debtDeadlinesForGate === undefined ? {} : { debtDeadlines: debtDeadlinesForGate }),
      ...(debtAgeUnknownForGate === undefined ? {} : { debtAgeUnknown: debtAgeUnknownForGate }),
      ...(historyUnapplied === null ? {} : { debtHistoryUnapplied: historyUnapplied }),
    });

    // The gate is the only unit that counts the evidence floor, so it is the only one that can see
    // a floor which predates count tracking or one whose recorded counts stand above what this run
    // observed. It has already weighed both into its verdict and named them in its summary, so
    // appending them here is disclosure catching up with a decision, never a second decision. The
    // Result must carry them or a reader sees a not_covered run whose coverage names no cause.
    floorGapSink.push(...gated.floorGaps);
    const coverageWithFloorGaps: Coverage =
      gated.floorGaps.length === 0
        ? coverage
        : { ...coverage, gaps: [...coverage.gaps, ...gated.floorGaps] };

    // Enrich docs findings so they speak the author's markup: source file, AsciiDoc construct, and a
    // syntax-aware fix. This runs after the gate on purpose. It reads source, never a verdict, and
    // never changes identity, status, or the floor. Source is read from the working tree (deps.fs),
    // where the author fixes it, even when the manifest itself was read from a trusted ref.
    const docsEnriched = await enrichDocsFindings(gated.findings, docsManifest, deps.fs);
    const findings = enrichAppFindings(docsEnriched, coverageWithFloorGaps);

    // Receipts are reserved for verified. Preview and model-judgment cannot mint one.
    const receipt =
      gated.verdict === 'verified'
        ? await mintReceipt(deps, config, {
            surfaces: ['cli'],
            checked: screens.map((screen) => screen.screenId),
            notCovered: coverageWithFloorGaps.unresolvedFiles,
            applicability: summarizeApplicability(screens),
            findingsSummary: summarize(gated.findings),
            activeWaivers: gated.findings.filter((f) => f.status === 'waived').length,
            // When the first waiver this verdict leaned on ends, the gate counts its accessibility
            // barrier again, so the receipt must stop standing for this tree at that moment.
            waiverExpiresAt: earliestAppliedWaiverExpiry(gated.findings, waivers, now),
            // The tree read before planning, which the read after the scan matched. A later edit
            // moves the tree, so this receipt does not stand for it.
            sourceTree: treeBeforePlanning,
            // The local files read before planning, which the second read matched, so mint never
            // binds an edit made after the scan.
            localFilesHash: localFilesBeforePlanning,
            baseRevision: opts.changedFiles === undefined ? null : (opts.baseRevision ?? null),
            historyHead: debt.read.head,
            // With the overdue debt policy on, the first deadline still ahead on a checked screen.
            // Once the clock reaches it, a run would block, so the receipt stops standing then.
            ...(gated.overdueDebt === undefined ? {} : { debtDueAt: gated.overdueDebt.nextDue }),
          })
        : null;

    // Count the floored barriers this run did not observe. The gate marks an identity `fixed` only
    // when its screen was scanned cleanly, the run shows the barrier's part of the page rendered,
    // and the barrier was not seen, so every `fixed` finding here is an observed absence. Whether it was fixed is not knowable from here, because a screen
    // rendering fewer rows produces the same absence, and the surfaces word it that way. Counting
    // the status directly keeps this on
    // the same single definition the gate used, rather than re-deriving the cleanly-scanned filter.
    const paidDownCount = gated.findings.filter((f) => f.status === 'fixed').length;

    return {
      schemaVersion: 'usabl.result.v1',
      verdict: gated.verdict,
      summary: gated.summary,
      screens,
      coverage: coverageWithFloorGaps,
      findings,
      receipt,
      dirtyGuardedPaths: policyDivergedPaths,
      exitCode: gated.exitCode,
      accessibilityVerdict: gated.accessibilityVerdict,
      accessibilityExitCode: gated.accessibilityExitCode,
      paidDownCount,
      floorHeadroom: gated.floorHeadroom,
      floorUnconfirmed: gated.floorUnconfirmed,
      debt: debtStatusOf(debt, gated.floorHeadroom, now),
      ...(gated.overdueDebt === undefined ? {} : { overdueDebt: gated.overdueDebt }),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Crash: disclose and fail open (exit 4). verdict is null because the gate never ran.
    // This is not idle (`nothingToCheck` is false). Never mint verified from a crash.
    return {
      schemaVersion: 'usabl.result.v1',
      verdict: null,
      summary: `unhandled error: ${message}`,
      screens: [],
      coverage: { changedFiles: [], affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: false },
      findings: [],
      receipt: null,
      dirtyGuardedPaths: [],
      exitCode: 4,
      accessibilityVerdict: null,
      accessibilityExitCode: 4,
      paidDownCount: 0,
      floorHeadroom: [],
      floorUnconfirmed: [],
    };
  }
}

// Read by the CLI, by `usabl enforce`, and by the baseline and prune refusals, so it has to say
// what happened on its own. Per-screen detail is already on coverage.gaps.
function unseenRunSummary(unseenScreenIds: string[], includesAdditional: boolean): string {
  const count = unseenScreenIds.length;
  return (
    `usabl never saw the application: all ${count} ${includesAdditional ? 'planned' : 'affected'} screen${count === 1 ? '' : 's'} ` +
    `(${unseenScreenIds.join(', ')}) scanned without rendering, so nothing was measured and no ` +
    'accessibility verdict would be honest. See coverage gaps for what each screen returned.'
  );
}

async function readFloorOrEmpty(
  read: (path: string) => Promise<string | null>,
  policyUntrusted: boolean,
): Promise<EvidenceFloor> {
  try {
    const floorValue = await readJson(read, EVIDENCE_FLOOR_PATH);
    return floorValue === null ? EMPTY_FLOOR : parseEvidenceFloor(floorValue);
  } catch (err) {
    if (policyUntrusted) return EMPTY_FLOOR;
    throw err;
  }
}

async function readWaiversOrEmpty(
  read: (path: string) => Promise<string | null>,
  policyUntrusted: boolean,
): Promise<Waiver[]> {
  try {
    const ledgerValue = await readJson(read, '.usabl-waivers.json');
    return ledgerValue === null ? [] : parseWaiverLedger(ledgerValue).waivers;
  } catch (err) {
    if (policyUntrusted) return [];
    throw err;
  }
}

/**
 * The scan configuration this run planned coverage with, plus the disclosure owed when it is not
 * the configuration the operator wrote.
 *
 * `unreadable` is null when the document was read and parsed. When it is set, the config carried
 * here declares no surfaces and no UI globs, which is a placeholder and not a statement that the
 * repository has no UI. Those are opposite facts and the caller must keep them apart.
 */
interface ScanConfigResolution {
  config: UsablConfig;
  unreadable: CoverageGap | null;
}

// The configuration only plans app screens. Docs screens are planned from usabl.docs.json, which
// this run still reads, so a changed docs page can still be scanned. Whether it was scanned is
// decided later, by the same policy checks every scan waits on, so the wording must not claim it.
// It points the reader at the docs screens and gaps on this Result, which record what happened.
function unreadableScanConfigGap(trustedRef: string, detail: string): CoverageGap {
  return {
    ref: CONFIG_PATH,
    state: 'not-covered',
    reason:
      `${CONFIG_PATH} changed on this branch, so the app configuration was read from ${trustedRef} ` +
      `instead of the working tree, and that document could not be read: ${detail}. usabl therefore ` +
      'does not know which app screens the changed files belong to, so no app screen was planned ' +
      'or checked. Docs coverage is planned separately under usabl.docs.json; see this run\'s docs ' +
      'screens and gaps for what was actually checked. This run cannot verify accessibility. ' +
      `Repair the configuration at ${trustedRef}, then run usabl again.`,
  };
}

// The local files hash, or null when deps has no local file reader (a --ci run binds none).
async function readLocalFilesHash(deps: Deps, config: UsablConfig): Promise<string | null> {
  return deps.fs.readLocalFile === undefined ? null : computeLocalFilesHash(deps, config);
}

/**
 * What this guarantees: a trusted configuration usabl cannot read never reads as idle or verified
 * and never mints a receipt. This resolver returns a missing, unparseable, or schema-invalid
 * document as a coverage gap. Whether that gap reaches the gate depends on the rest of the run,
 * which can still crash on an independent failure, such as an invalid docs manifest. A raw read
 * failure, where the git call itself throws (for example permission denied or an I/O error), is
 * disclosed as a crash instead (exit 4, the fail-open disclosure path below: no verdict, no
 * receipt, and CI blocks it): the guard reads the same document at the same ref before this runs,
 * so the failure surfaces there, outside any handler here. The read below sits inside the handler
 * so that if the guard's read succeeded and this one fails, that later failure is also returned
 * as the gap rather than a crash.
 */
async function scanConfigForCoverage(
  deps: Deps,
  config: UsablConfig,
  guardDivergedPaths: string[],
  trustedRef: string | undefined,
): Promise<ScanConfigResolution> {
  // Working-tree config URLs are untrusted when config diverged. Scan the
  // trusted-ref document so a policy PR cannot point the CI browser at a new origin.
  if (!guardDivergedPaths.includes(CONFIG_PATH) || trustedRef === undefined) {
    return { config, unreadable: null };
  }
  try {
    const raw = await deps.git.show(trustedRef, CONFIG_PATH);
    if (raw === null) {
      return {
        config: { ...config, surfaces: [], uiFileGlobs: [] },
        unreadable: unreadableScanConfigGap(trustedRef, `no ${CONFIG_PATH} exists at that ref`),
      };
    }
    return { config: parseUsablConfig(raw), unreadable: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      config: { ...config, surfaces: [], uiFileGlobs: [] },
      unreadable: unreadableScanConfigGap(trustedRef, message),
    };
  }
}

// The file the loader refused, or the configured root when it named none. The same value is the
// guarded path this run reports as changed, so the gap and that list name one file.
function intakeFailurePath(loaderPath: string | undefined, config: UsablConfig): string {
  return loaderPath ?? config.requirements ?? 'requirements';
}

/**
 * The disclosure owed when the requirements could not be loaded.
 *
 * A requirements file that does not load stops every scan, because policy cannot be half applied,
 * and the run already asks for approval on that path. Without this the reason the loader returned
 * was dropped, so the operator saw a guarded path and no word on what was wrong with it. The gap
 * also keeps the accessibility half honest: no screen was scanned, so it is not covered, never
 * verified.
 *
 * The loader reason names the file and is already scrubbed. It can quote a line of the YAML file
 * when the parser reports one, never page text, because no page was opened.
 */
function unloadableRequirementsGap(path: string, loaderReason: string): CoverageGap {
  return {
    ref: path,
    state: 'not-covered',
    reason:
      `usabl could not load the design requirements: ${loaderReason}. Requirements are policy, and ` +
      'policy is never applied in part, so no screen was scanned on this run and it cannot verify ' +
      'accessibility. Fix the requirements file, then run usabl again.',
  };
}

function overlayUntrustedManifests(
  deps: Deps,
  guardDivergedPaths: string[],
  trustedRef: string | undefined,
): Deps['fs'] {
  // Coverage planning reads usabl.routes.json and usabl.docs.json. Both control
  // scan targets (routes controls app scan targets, docs controls the docs scan surface).
  // If either file diverged, use the trusted ref (or nothing) so a PR cannot steer scans
  // at attacker-chosen URLs.
  const overlaidManifests = ['usabl.routes.json', 'usabl.docs.json'];
  const divergedManifests = overlaidManifests.filter((path) => guardDivergedPaths.includes(path));
  if (divergedManifests.length === 0) {
    return deps.fs;
  }
  const divergedSet = new Set(divergedManifests);
  return {
    glob: (patterns) => deps.fs.glob(patterns),
    readFile: async (path) => {
      if (!divergedSet.has(path)) {
        return deps.fs.readFile(path);
      }
      if (trustedRef !== undefined) {
        return deps.git.show(trustedRef, path);
      }
      return null;
    },
  };
}

// Attach a source mapping to every finding on a docs page (its screenId matches a manifest pageId).
// App findings and docs findings whose page cannot be resolved pass through unchanged. mapFindingToSource
// fails open, so a missing or unreadable source yields a fallback mapping, never a throw.
async function enrichDocsFindings(
  findings: Finding[],
  docsManifest: DocsManifest | null,
  fs: Deps['fs'],
): Promise<Finding[]> {
  if (docsManifest === null) {
    return findings;
  }
  const closureByPageId = new Map<string, DocsPageClosure>();
  for (const page of docsManifest.pages) {
    closureByPageId.set(page.pageId, { assemblyFile: page.assemblyFile, sources: page.sources });
  }
  const enriched: Finding[] = [];
  for (const finding of findings) {
    const closure = closureByPageId.get(finding.screenId);
    if (closure === undefined) {
      enriched.push(finding);
      continue;
    }
    const docsSource = await mapFindingToSource(finding, closure, fs);
    enriched.push({ ...finding, docsSource });
  }
  return enriched;
}

function summarize(findings: Finding[]) {
  return {
    new: findings.filter((f) => f.status === 'new').length,
    carried: findings.filter((f) => f.status === 'carried').length,
    fixed: findings.filter((f) => f.status === 'fixed').length,
    unverified: findings.filter((f) => f.confidence === 'unverified').length,
  };
}
