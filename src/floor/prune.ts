/**
 * Evidence floor prune for explicit `usabl floor prune`.
 * This unit writes a floor prune draft from a gated scan.
 * It must never mint a verdict, never edit the floor inside `run()`, and never treat an unscanned screen as fixed.
 */
import type { Deps, FloorEntry, UsablConfig } from '../contracts/index.js';
import { EVIDENCE_FLOOR_PATH } from '../baseline/index.js';
import { parseEvidenceFloor } from '../evidence/floor.js';
import { linkedFloorRefusal, linkedFloorRule, type LinkedFloorFs } from './linked.js';
import { identityKey, identitySchemeFor, isSourceMarked } from '../primitives/identity.js';
import { sortBy } from '../primitives/sortKey.js';
import { run } from '../run.js';
import {
  groupByScreen,
  isUnconfirmedAbsence,
  keptUnconfirmedLines,
  observeFloor,
  plural,
  removedUnconfirmedLines,
  type UnconfirmedOnScreen,
} from './unconfirmed.js';
import { keptSourceMarkedLines } from './source-marked.js';
import { checkGuard } from '../trust/guard.js';
import { neutralize } from '../primitives/neutralize.js';
import { boundField } from '../output/bounded-text.js';
import { scrubOutboundData } from '../surfaces/scrub.js';

export interface FloorPruneFs extends LinkedFloorFs {
  readFile?(path: string): Promise<string | null>;
  writeFile(path: string, contents: string): Promise<void>;
}

export interface FloorPruneOutcome {
  exitCode: 0 | 2 | 4;
  wrote: boolean;
  message: string;
  prunedCount: number;
  // Entries kept but re-armed to the count this run observed. A pay-down that removes some but not
  // all barriers at one identity lowers a count without removing an entry, so a run can write a
  // floor diff with prunedCount 0. Reported separately because the two are different work: one is
  // an identity that is gone, the other is an identity with fewer barriers behind it than before.
  loweredCount: number;
  // Absent entries on a cleanly scanned screen that this run cannot show rendered, by the same rule
  // the gate uses before it calls one fixed. Kept by default; removed only with --unconfirmed.
  keptUnconfirmedCount: number;
  removedUnconfirmedCount: number;
}

export interface FloorPruneOptions {
  trustedRef?: string;
  // Remove absent entries this run cannot confirm were fixed, on purpose. Off by default.
  unconfirmed?: boolean;
}

const NOTHING = { prunedCount: 0, loweredCount: 0, keptUnconfirmedCount: 0, removedUnconfirmedCount: 0 } as const;

function formatDirtyGuardedPaths(paths: string[]): string {
  const lines = [
    `refused: guarded paths other than ${EVIDENCE_FLOOR_PATH} are dirty`,
    ...paths.map((path) => `  - ${neutralize(path)}`),
  ];
  return lines.join('\n');
}

const COMMAND = 'usabl floor prune';

// The file behind the link is not a floor when prune is about to write.
function formatUnreadableLinkedFloor(reason: string): string {
  return [
    `refused: ${EVIDENCE_FLOOR_PATH} exists but cannot be read, because ${reason}.`,
    linkedFloorRule(COMMAND),
    `make the file a valid evidence floor, or replace ${EVIDENCE_FLOOR_PATH} with a real file that is one, then run ${COMMAND} again.`,
  ].join('\n');
}

function floorEntrySortKey(value: { screenId: string; layer: string; rule: string; elementKey: string | null }): string {
  return `${value.screenId}|${value.layer}|${value.rule}|${value.elementKey ?? 'count'}`;
}

function formatNoopReport(): string {
  return `nothing was pruned from ${EVIDENCE_FLOOR_PATH}.`;
}

function formatSuccessReport(
  prunedCount: number,
  loweredCount: number,
  keptUnscannedCount: number,
  keptUnconfirmed: UnconfirmedOnScreen[],
  removedUnconfirmed: UnconfirmedOnScreen[],
  keptSourceMarked: readonly FloorEntry[],
): string {
  // Both numbers, and only the ones that happened. A prune that lowered a count without removing
  // an entry would otherwise report "removed 0 floor entries" over a real floor diff.
  const changes: string[] = [];
  if (prunedCount > 0) {
    changes.push(`removed ${prunedCount} floor entr${prunedCount === 1 ? 'y' : 'ies'}`);
  }
  if (loweredCount > 0) {
    changes.push(`lowered the barrier count on ${loweredCount} entr${loweredCount === 1 ? 'y' : 'ies'}`);
  }
  const lines = [
    `${changes.join(' and ')} in ${EVIDENCE_FLOOR_PATH}.`,
    ...removedUnconfirmedLines(removedUnconfirmed),
    'pruning re-arms the gate, so a reintroduced barrier gates as new.',
    'review and merge this floor diff with the fix.',
  ];
  // Said only when it happened. This line used to print whenever coverage had a gap anywhere, so a
  // prune that removed an entry and kept none still reported entries kept.
  if (keptUnscannedCount > 0) {
    lines.push(`kept ${plural(keptUnscannedCount, 'floor entry', 'floor entries')} on screens this run did not scan cleanly.`);
  }
  lines.push(...keptUnconfirmedLines(keptUnconfirmed), ...keptSourceMarkedLines(keptSourceMarked));
  return lines.join('\n');
}

export async function runFloorPrune(
  deps: Deps,
  config: UsablConfig,
  floorFs: FloorPruneFs,
  opts: FloorPruneOptions = {},
): Promise<FloorPruneOutcome> {
  try {
    const trustedRef = opts.trustedRef ?? 'HEAD';
    const dirtyGuardedPaths = await checkGuard(deps, trustedRef);
    const otherGuardedDirty = dirtyGuardedPaths.filter((path) => path !== EVIDENCE_FLOOR_PATH);
    // Prune writes a draft diff. Mixing other guarded edits would hide scope inside one approval.
    if (otherGuardedDirty.length > 0) {
      return {
        exitCode: 2,
        wrote: false,
        message: formatDirtyGuardedPaths(otherGuardedDirty),
        ...NOTHING,
      };
    }

    // Use working-tree floor bytes for prune, even when run() reads an untrusted
    // empty floor during policy divergence. That preserves paid-down identities.
    const readFloor = floorFs.readFile ?? deps.fs.readFile;
    const rawFloor = await readFloor(EVIDENCE_FLOOR_PATH);
    if (rawFloor === null || rawFloor.trim().length === 0) {
      return { exitCode: 0, wrote: false, message: formatNoopReport(), ...NOTHING };
    }
    const floorDocument: unknown = JSON.parse(rawFloor);
    const floor = parseEvidenceFloor(floorDocument);
    if (floor.entries.length === 0) {
      return { exitCode: 0, wrote: false, message: formatNoopReport(), ...NOTHING };
    }

    // Docs pages too, the same way baseline enumerates them. Without them a docs page is never
    // scanned, its entries are always kept as unscanned, and even --unconfirmed cannot remove a
    // docs barrier that was fixed. Reaching this point means no guarded file other than the floor
    // is dirty, so the manifest read here matches the trusted one.
    const result = await run(deps, config, {
      ...(opts.trustedRef === undefined ? {} : { trustedRef: opts.trustedRef }),
      fullScan: true,
    });
    // Exit 4 covers a crash and a run that never saw the application. Either way there is no
    // observation to prune against, and the run's own summary says which one happened. A crash
    // summary carries an error message, which can quote a URL or page text, so it is scrubbed and
    // cut the way baseline prints the same summary.
    if (result.exitCode === 4) {
      return {
        exitCode: 4,
        wrote: false,
        message: `refused: ${boundField(scrubOutboundData(result.summary), 'summary')}. No floor entries were pruned.`,
        ...NOTHING,
      };
    }
    if (result.coverage.nothingToCheck) {
      return {
        exitCode: 2,
        wrote: false,
        message: 'refused: no UI files matched uiFileGlobs for floor prune.',
        ...NOTHING,
      };
    }

    // A floor entry is paid down only if its screen was actually verified this run.
    // `coverage.affected` records intent to scan; a screen that was affected but
    // gapped (for example, browser unavailable) still appears there yet yields no
    // drafts. Treating that absence as a fix would prune real debt and re-arm the
    // gate against a barrier that is still present, forcing a false regression on
    // the next clean scan. Narrow the prune set to screens whose scan had no gaps.
    //
    // Counts, not a presence set, so an entry that survives can be lowered to what this run saw.
    // The recorded count is otherwise a high-water mark that only baseline moves, and the gate
    // cannot tell a new barrier in a freed slot from the accepted one that used to hold it.
    //
    // Counted with the keys the floor was written with, as the gate compares it. A version 2 floor
    // collapsed a control repeated in every table row onto one entry, so counting rows apart here
    // would read every such entry as gone and prune debt that is still on the page.
    const seen = observeFloor(result.screens, identitySchemeFor(floor));
    const cleanlyScannedScreens = seen.cleanlyScanned;
    const observedCounts = seen.observedCounts;
    // The same test the gate applies before it compares a count. A version 1 floor wrote a
    // placeholder 1 for name and structural entries, so those numbers are not observations and the
    // gate ignores them. Writing a real count into one would present it as observed debt while the
    // file still says version 1, which is the confusion the version field exists to prevent. Those
    // entries are re-armed by `usabl baseline`, which rewrites the floor at the current version.
    const countIsObserved = (entry: FloorEntry): boolean =>
      entry.identityBasis === 'count' || floor.version >= 2;

    const keptEntries: typeof floor.entries = [];
    let prunedCount = 0;
    let loweredCount = 0;
    let keptUnscannedCount = 0;
    const keptUnconfirmed: FloorEntry[] = [];
    const removedUnconfirmed: FloorEntry[] = [];
    const keptSourceMarked: FloorEntry[] = [];
    for (const entry of floor.entries) {
      // Saved with a source marker in its key, so it matches nothing, whatever the page shows. Its
      // absence is no pay-down, and baseline, not prune, is the command that replaces it.
      if (isSourceMarked(entry)) {
        keptEntries.push(entry);
        keptSourceMarked.push(entry);
        continue;
      }
      // Keep entries for any screen we did not fully verify this run: not affected,
      // not scanned, or scanned with a coverage gap. Absence is not proof of a fix.
      if (!cleanlyScannedScreens.has(entry.screenId)) {
        keptEntries.push(entry);
        keptUnscannedCount += 1;
        continue;
      }
      const observed = observedCounts.get(identityKey(entry)) ?? 0;
      if (observed === 0) {
        // A clean scan is still not proof. A screen whose content failed to mount shows every
        // barrier in that content as absent. Without evidence its part of the page rendered, the
        // entry stays, unless the operator removes it on purpose.
        if (isUnconfirmedAbsence(entry, seen)) {
          if (opts.unconfirmed !== true) {
            keptEntries.push(entry);
            keptUnconfirmed.push(entry);
            continue;
          }
          removedUnconfirmed.push(entry);
        }
        prunedCount += 1;
        continue;
      }
      // Lower only, never raise. Fewer barriers than the floor accepted is a pay-down this run
      // measured, and recording it is what re-arms the gate. More barriers than the floor accepted
      // is new debt, and accepting that silently here would let prune do the job `usabl baseline`
      // exists to do under review. The gate already reports that case as a regression.
      if (countIsObserved(entry) && observed < entry.count) {
        keptEntries.push({ ...entry, count: observed });
        loweredCount += 1;
        continue;
      }
      keptEntries.push(entry);
    }

    const keptUnconfirmedCount = keptUnconfirmed.length;
    const removedUnconfirmedCount = removedUnconfirmed.length;
    if (prunedCount === 0 && loweredCount === 0) {
      return {
        exitCode: 0,
        wrote: false,
        message: [
          formatNoopReport(),
          ...keptUnconfirmedLines(groupByScreen(keptUnconfirmed)),
          ...keptSourceMarkedLines(keptSourceMarked),
        ].join('\n'),
        ...NOTHING,
        keptUnconfirmedCount,
      };
    }

    // Prune removes entries and lowers counts. It never raises one and never adds an identity, so
    // it must keep the version it read. Claiming version 2 over version 1 counts would present
    // placeholder counts as observed debt.
    //
    // Every other top-level field is written back as it was read, in its place. Prune changes only
    // the entries. A floor marked scope "partial" covers only some screens, and writing it back
    // without the marker would make it read as a complete floor. A newer floor can carry fields
    // this code does not know, and those are kept the same way.
    const nextFloor = {
      ...(floorDocument as Record<string, unknown>),
      version: floor.version,
      entries: sortBy(keptEntries, floorEntrySortKey),
    };
    // Asked here and not only at the read, because the file can change while the scan runs.
    const refusal = await linkedFloorRefusal(floorFs, COMMAND, formatUnreadableLinkedFloor);
    if (refusal !== null) return { ...refusal, wrote: false, ...NOTHING };
    await floorFs.writeFile(EVIDENCE_FLOOR_PATH, `${JSON.stringify(nextFloor, null, 2)}\n`);
    return {
      exitCode: 0,
      wrote: true,
      // Removing paid-down identities and lowering the counts behind the ones that remain closes
      // the disarmed window where a reintroduced barrier would otherwise stay carried instead of
      // new.
      message: formatSuccessReport(
        prunedCount,
        loweredCount,
        keptUnscannedCount,
        groupByScreen(keptUnconfirmed),
        groupByScreen(removedUnconfirmed),
        keptSourceMarked,
      ),
      prunedCount,
      loweredCount,
      keptUnconfirmedCount,
      removedUnconfirmedCount,
    };
  } catch (err) {
    // The error can carry page-derived text, a URL with a credential, or control bytes. It is
    // scrubbed, which also neutralizes it, and cut, as the run summary above is.
    const message = boundField(scrubOutboundData(err instanceof Error ? err.message : String(err)), 'summary');
    return {
      exitCode: 4,
      wrote: false,
      message: `refused: floor prune crashed (${message}).`,
      ...NOTHING,
    };
  }
}
