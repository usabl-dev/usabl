/**
 * Advisory self-check projection for an existing Result.
 * This unit reports a human-readable snapshot only.
 * It must never gate, mint a verdict, or return a process-failing exit code.
 */
import type { Result, UsablConfig } from '../contracts/index.js';
import { SELF_CHECK_MESSAGE_BUDGET, assembleBoundedMessage, boundField } from '../output/bounded-text.js';
import { isBlockingBarrier } from '../output/disclosure.js';
import { applyNoiseBudget, resolveNoiseBudgetDefault } from '../output/noise-budget.js';
import { describeVerdict, formatVerdictWord, displayedSummary } from '../output/verdict-line.js';
import {
  barrierLines,
  manualMessage,
  guardedFileLines,
  notEvaluatedPieces,
  notePieces,
  unconfirmedPieces,
  unrecognizedRunLine,
} from './model-pieces.js';
import { frameUntrustedBlock, scrubResult } from './scrub.js';

export function projectSelfCheck(
  result: Result,
  config?: UsablConfig,
): {
  advisoryExitCode: 0;
  verdict: Result['verdict'];
  message: string;
} {
  // Self-check is advisory by design so mid-task probes cannot bypass the stop-hook gate.
  const safe = scrubResult(result);
  // The same verdict words the terminal and the stop hook use, so a failed run reads as RUN
  // FAILED here too and never as IDLE.
  const verdict = describeVerdict(safe);
  // A null verdict reads as IDLE only when there was nothing to check. A null verdict on a run
  // that had something to check, and a verdict usabl does not recognize, are runs that proved
  // nothing, in the same words the stop hook blocks with.
  const unrecognized = unrecognizedRunLine(safe);

  // The trusted engine scaffold stays outside the frame: the verdict line, the advisory line,
  // the meaning, the guarded-file lines when policy files changed, and the Barrier lines with
  // their checked status, severity, and count. The main frame holds the details with short
  // labels: the gate's summary first, because a summary can name a
  // route-derived screen id or carry a raw error message and so is not always engine-only, then
  // the guarded file paths, then for each barrier a "barrier" line naming its rule, the element
  // and its file, the experience, and the fix, and last the "Not evaluated:" label directly above the
  // gap details, so a reader never meets that label and then reads about a button. The frame
  // label says untrusted text, not page text, so engine free text sits there correctly. The pieces
  // are bounded per field. The whole message is bounded by dropping whole barriers, headline and
  // pieces together, then gap lines, never the summary, and the frame is rebuilt around what
  // survives. Manual checks frame screen lines separately. The fixed instructions and
  // guide address stay outside both frames.
  //
  // No next step is printed here. This surface is advisory; the stop hook owns the decision and
  // the instruction that goes with it.
  const scaffold = [
    `usabl self-check: ${unrecognized?.word ?? formatVerdictWord(verdict)}`,
    'advisory: the stop hook is the gate.',
    unrecognized?.meaning ?? verdict.meaning,
  ];
  const pieces: string[] = [`engine summary: ${boundField(displayedSummary(safe), 'summary')}`];
  if (safe.verdict === 'approval_required') {
    // Which files, how the state clears, and the one lever a person has: the same account the
    // stop hook gives, from the same unit, so the assistant reads one story on both surfaces.
    const guarded = guardedFileLines(safe);
    scaffold.push(...guarded.scaffold);
    if (guarded.piece !== null) {
      pieces.push(guarded.piece);
    }
  }
  const keep = scaffold.length;
  const keepPieces = pieces.length;
  const budget = resolveNoiseBudgetDefault(config);
  // The same barriers the stop hook shows, by the gate's own blocking rule, so the snapshot an
  // assistant reads on the way to verified names the same work the stop hook will ask for.
  const gating = safe.findings.filter(isBlockingBarrier);
  const view = applyNoiseBudget(gating, budget, 'gating findings');

  // Each free-text field is bounded on its own before it is labelled and framed, so a huge page
  // string shortens with a visible note and the counts around it stay whole. See barrierLines for
  // what a barrier prints outside the frame and what inside it.
  const barriers = barrierLines(view);

  const gapPieces = notEvaluatedPieces(safe);
  // The same floor notices the Stop hook gives, closing the frame as tail pieces, so a shortened
  // message drops barriers before it drops one.
  // Provider notes come last: they are disclosure only and the first tail pieces a shortened
  // message drops.
  const tailPieces = [
    ...(gapPieces.length > 0 ? ['Not evaluated:', ...gapPieces] : []),
    ...unconfirmedPieces(safe),
    ...notePieces(safe),
  ];

  // This surface has its own budget. No barrier is left out at the default noise budget.
  const manual = manualMessage(verdict.report);
  const message = assembleBoundedMessage({
    scaffold,
    keep,
    pieces,
    keepPieces,
    ...barriers,
    tailPieces,
    frame: frameUntrustedBlock,
    budget: SELF_CHECK_MESSAGE_BUDGET - manual.length,
  }) + manual;

  return {
    advisoryExitCode: 0,
    verdict: safe.verdict,
    message,
  };
}
