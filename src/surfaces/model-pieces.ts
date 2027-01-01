import { frameUntrustedBlock } from './scrub.js';
/**
 * The pieces the two model-facing surfaces, the stop hook and the self-check, build the same way.
 *
 * Both print plain text to a language model, and their seal is the untrusted frame. The rule on
 * both is by carrier, the same rule the pull request comment follows: every value the Result
 * carried goes inside the frame or is type-checked, whoever authored it. Scaffold, the text
 * outside the frame, is usabl's own words, checked counts, and known enum words only.
 *
 * Held here so the two surfaces cannot disagree about what is scaffold and what is a piece.
 * This unit formats text only. It must never decide a verdict.
 */
import type { Result } from '../contracts/index.js';
import { boundField, type BoundedGroup } from '../output/bounded-text.js';
import { NOT_A_LIST, wholeNumberText } from '../output/carried.js';
import { FULL_LIST_NOTE, listFileNotes } from '../output/file-notes.js';
import { elementPieces, otherElements, type FindingPiece } from '../output/finding-element.js';
import { unconfirmedNotice } from '../output/floor-notice.js';
import { NOTES_HEADING, screenNotes } from '../output/notes.js';
import { describeVerdict, formatVerdictWord, manualLines, type ReportText } from '../output/verdict-line.js';
import { printableName } from '../primitives/tree-names.js';
import {
  ADVISORY_HEADING,
  ADVISORY_NOTE,
  APPROVAL_REQUIRED_HOW_IT_CLEARS,
  APPROVAL_REQUIRED_HUMAN_LEVER,
  discloseGaps,
  fixOrAbsence,
  gapDetail,
  gapHeadline,
  guardedFilesHeadline,
} from '../output/disclosure.js';
import {
  formatCollapsedGroupStatus,
  formatShowAllHint,
  type CollapsedFindingGroup,
  type NoiseBudgetView,
} from '../output/noise-budget.js';
import { stripSelectorSecrets } from './scrub.js';
import { needsReviewPieces, reviewCount } from '../output/needs-review.js';

/**
 * What the run did not examine, one entry per gap state, bounded by the number of states.
 *
 * Each entry pairs the gap headline, which names a known state or the word for an unknown one and
 * counts the rest, with the detail, so a model can map a reason to its state inside the frame.
 * The ref and the reason are bounded on their own before the headline is attached, so the count
 * is never cut. A gap list that is not a list is reported as unreadable rather than walked.
 */
export function notEvaluatedPieces(result: Result): string[] {
  const gaps: unknown = result.coverage.gaps;
  if (!Array.isArray(gaps)) {
    return [NOT_A_LIST];
  }
  return discloseGaps(gaps).map((disclosure) => {
    const detail = gapDetail({
      ...disclosure,
      ref: boundField(disclosure.ref, 'gapRef'),
      reason: boundField(disclosure.reason, 'gapReason'),
    });
    return `- ${gapHeadline(disclosure)}: ${detail}`;
  });
}

/**
 * The notices for floored barriers the run did not see and cannot call fixed, one framed piece
 * per screen.
 *
 * Each notice names a screen id and rules the Result carried, and a count, so the whole sentence
 * is a piece inside the frame and nothing of it is scaffold. Callers pass these as tail pieces
 * after the gap lines: like a gap, a notice limits what the run can claim, so a shortened message
 * drops every barrier before it drops one. A list that is not a list is reported as unreadable.
 */
export function unconfirmedPieces(result: Result): string[] {
  const entries: unknown = result.floorUnconfirmed;
  if (entries === undefined) {
    return [];
  }
  if (!Array.isArray(entries)) {
    return [NOT_A_LIST];
  }
  return entries.map((entry) => `not claimed fixed: ${boundField(unconfirmedNotice(entry), 'notice')}`);
}

/**
 * The notes providers disclosed, one framed piece per note, each naming its screen, ref, and
 * reason after a label that says it does not block.
 *
 * A note says what a check did not read on a screen. It is not a gap and never changes the
 * verdict, so callers pass these as the last tail pieces: a shortened message drops a note before
 * it drops a gap line or a floor notice. A screen list or a note list that is not a list gives no
 * pieces.
 */
export function notePieces(result: Result): string[] {
  return screenNotes(result).map(
    (note) =>
      `${NOTES_HEADING}: ${boundField(note.screenId, 'gapRef')}: ${boundField(note.ref, 'gapRef')}: ` +
      boundField(note.reason, 'gapReason'),
  );
}

/** The label of each framed piece that names an excluded file. */
export const EXCLUDED_FILE_LABEL = 'excluded, not checked';

/**
 * The changed files the planner left out on purpose, as framed pieces, in the form the terminal
 * prints: files that share a reason are grouped, each file is one piece, the reason one piece after
 * them, and at most twenty files are named, with a count of the rest. An excluded file is not a gap
 * and never changes the verdict, so callers pass these as the very last tail pieces. A list that is
 * not a list gives no pieces.
 */
export function excludedFilePieces(result: Result): string[] {
  const { groups, hidden } = listFileNotes(result.coverage?.excludedFiles);
  const pieces: string[] = [];
  for (const group of groups) {
    pieces.push(...group.refs.map((ref) => `${EXCLUDED_FILE_LABEL}: ${boundField(ref, 'gapRef')}`));
    pieces.push(`why: ${boundField(group.reason, 'gapReason')}`);
  }
  if (hidden > 0) {
    pieces.push(`${wholeNumberText(hidden)} more excluded files not shown. ${FULL_LIST_NOTE}`);
  }
  return pieces;
}

/**
 * The sentence an idle run that excluded files adds to its line, so the run does not read as
 * plain nothing to check. Null when nothing was excluded.
 */
export function leftOutLine(result: Result): string | null {
  const { count } = listFileNotes(result.coverage?.excludedFiles);
  if (count === 0) {
    return null;
  }
  const files = count === 1 ? 'file' : 'files';
  const they = count === 1 ? 'it is' : 'they are';
  return (
    `usabl left out ${wholeNumberText(count)} changed ${files} on purpose; ${they} listed below with why. ` +
    'If a screen renders one, this run did not check it.'
  );
}

/** The label of the framed piece that names the guarded files. */
export const GUARDED_FILES_LABEL = 'guarded files';

/**
 * What a reader is told when guarded files changed: which files, how the state clears, and the
 * one lever a person has.
 *
 * The paths are carried by the Result, and a pull request author chooses the name of any file
 * they add under a guarded directory, so a path is text someone else wrote. The paths therefore go
 * inside the frame as one piece, bounded as a whole, where a model still reads every name. The
 * scaffold line says how many changed and where the names are, so the model knows to look there,
 * and the count is printed only when it is a whole number. The piece is placed directly after the
 * gate's summary, and callers keep it when the message is shortened, because the next step tells
 * the model to raise these files with the user and it cannot name a file it was not given.
 */
export function guardedFileLines(result: Result): { scaffold: string[]; piece: string | null } {
  const paths: unknown = result.dirtyGuardedPaths;
  const tail = [APPROVAL_REQUIRED_HOW_IT_CLEARS, APPROVAL_REQUIRED_HUMAN_LEVER];
  if (!Array.isArray(paths)) {
    return { scaffold: [`${guardedFilesHeadline(2)}: ${NOT_A_LIST.replace(/^- /, '')}`, ...tail], piece: null };
  }
  if (paths.length === 0) {
    return { scaffold: [`${guardedFilesHeadline(0)}: none recorded`, ...tail], piece: null };
  }
  return {
    scaffold: [
      `${guardedFilesHeadline(paths.length)}: ${wholeNumberText(paths.length)}, named under "${GUARDED_FILES_LABEL}" in the untrusted text below`,
      ...tail,
    ],
    // A name that is not valid UTF-8 is printed with each bad byte escaped, never as U+FFFD.
    piece: `${GUARDED_FILES_LABEL}: ${boundField(paths.map((path) => printableName(String(path))).join(', '), 'candidates')}`,
  };
}

/**
 * A group whose free-text fields are bounded for printing. The count is left alone, so a headline
 * can say how many findings a rule stands for even when the rule was cut short.
 *
 * The screen id, the layer, and the rule are all printed inside the frame, never in a headline.
 * The rule used to be printed outside it, on the argument that the first-party providers author
 * it. That argument is about who wrote a value, and the Result does not record who wrote it: a
 * library caller can supply a check runner of its own, so the decision is by carrier instead.
 */
function boundGroup(group: CollapsedFindingGroup): CollapsedFindingGroup {
  return {
    ...group,
    screenId: boundField(String(group.screenId), 'screenId'),
    layer: boundField(String(group.layer), 'layer'),
    rule: boundField(String(group.rule), 'rule'),
  };
}

/**
 * The element pieces of one finding as framed lines. When usabl knows a file, the candidate list is
 * left out, because the file is the place to open and the list can be long.
 */
function elementLines(pieces: readonly FindingPiece[], label: string, short: boolean): string[] {
  const hasSource = pieces.some((piece) => piece.label === 'source');
  return pieces
    .filter((piece) => !(hasSource && piece.label === 'candidates'))
    .map((piece) => {
      const cap = short && piece.label === 'candidates' ? 'shortCandidates' : piece.cap;
      return `${piece.label}${label}: ${boundField(piece.value, cap)}`;
    });
}

/**
 * The framed lines of one group after its rule and screen: which element and which file, then the
 * other elements of the same rule, then what a user experiences and the fix. The element and the
 * file come first, so they are read before any long advice. The short form is for a message over
 * its budget: it leaves the other elements out, which the count in the headline still discloses,
 * and cuts the advice shorter.
 */
function groupDetail(group: CollapsedFindingGroup, n: string, short: boolean): string[] {
  const finding = group.representative;
  const label = n === '' ? '' : ` (${n})`;
  const place = (position: string): string => ` (${n === '' ? '' : `${n}, `}${position})`;
  return [
    ...elementLines(elementPieces(finding), label, short),
    ...(short
      ? []
      : otherElements(finding, group.others).flatMap((other) => elementLines(other.pieces, place(other.position), short))),
    `experience${label}: ${boundField(finding.whatUserExperiences, short ? 'shortAdvice' : 'experience')}`,
    `fix${label}: ${boundField(fixOrAbsence(finding), short ? 'shortAdvice' : 'fix')}`,
  ];
}

/**
 * The undecided checks a failing group carries, as framed pieces after its fix. The failing element
 * is named beside them, so a reader never takes the element to review for the one to fix.
 */
function groupReviews(group: CollapsedFindingGroup, label: string) {
  return {
    reviewPieces: needsReviewPieces(group.representative, group.reviewOwners).map(
      (piece) => `${piece.label}${label}: ${boundField(stripSelectorSecrets(piece.value), piece.cap)}`,
    ),
    reviewCount: reviewCount(group.reviewOwners),
    omittedReviews: group.omittedReviews,
  };
}

/** The barriers a model-facing message lists, ready for assembleBoundedMessage. */
export interface BarrierLines {
  groupHeading?: string;
  groups: BoundedGroup[];
  groupFooter: (shownGroups: number) => string | null;
  omittedReviews?: number;
}

/**
 * The barriers a model-facing message lists, one group per rule.
 *
 * A group's headline, outside the frame, carries only its checked status, severity, and count.
 * Its pieces, inside the frame, name the layer and rule, the screen, the element with its selector
 * and file, the experience, and the fix. One barrier reads
 * `Accessibility barrier: [new serious]` with unnumbered pieces. Several are numbered, so a headline and its
 * pieces match by number and no label is built from a value the Result carried.
 *
 * A group of findings usabl could not decide is labelled `Check undecided, needs a person to
 * review` and its rule piece `check undecided`, because it blocks the run but is not an
 * accessibility barrier found. The noise budget ranks failing groups first, so the barriers are
 * listed before the checks. The list heading names what the list holds: accessibility barriers,
 * undecided checks, or both as findings that block this run.
 *
 * Each group is handed to the message assembler whole, so a shortened message drops a barrier's
 * headline and its pieces together and never keeps a headline whose rule is nowhere in the
 * message. The footer is built from how many groups survive, so its count is the count shown.
 */
export function barrierLines(view: NoiseBudgetView): BarrierLines {
  const groupFooter = (shownGroups: number): string | null =>
    view.grouped || view.collapsed || shownGroups < view.groups.length
      ? formatShowAllHint(
          { totalFindingCount: view.totalCount, shownGroupCount: shownGroups, totalGroupCount: view.totalGroupCount },
          'gating findings',
        )
      : null;

  if (view.groups.length === 1 && !view.collapsed) {
    const group = boundGroup(view.groups[0]!);
    const undecided = isUndecided(group);
    const named = [`${undecided ? 'check undecided' : 'accessibility barrier'}: ${group.layer}/${group.rule}`, `screen: ${group.screenId}`];
    return {
      groups: [
        {
          headline: `${undecided ? 'Check undecided, needs a person to review' : 'Accessibility barrier'}: ${formatCollapsedGroupStatus(group)}`,
          pieces: [...named, ...groupDetail(group, '', false)],
          shortPieces: [...named, ...groupDetail(group, '', true)],
          ...groupReviews(group, ''),
          ...(undecided ? { undecided: true } : {}),
        },
      ],
      // One barrier is the whole list, so there is no count to disclose beside it.
      groupFooter: () => null,
      ...(view.omittedReviews ? { omittedReviews: view.omittedReviews } : {}),
    };
  }

  const groups = view.groups.map((raw, index): BoundedGroup => {
    const group = boundGroup(raw);
    const n = index + 1;
    const undecided = isUndecided(group);
    const named = [
      `${undecided ? 'check undecided' : 'accessibility barrier'} ${n}: ${group.layer}/${group.rule}`,
      `screen (${n}): ${group.screenId}`,
    ];
    return {
      headline: undecided
        ? `- check undecided ${n}, needs a person to review: ${formatCollapsedGroupStatus(group)}`
        : `- accessibility barrier ${n}: ${formatCollapsedGroupStatus(group)}`,
      pieces: [...named, ...groupDetail(group, String(n), false)],
      shortPieces: [...named, ...groupDetail(group, String(n), true)],
      ...groupReviews(group, ` (${n})`),
      // Carried so the note that counts left-out groups names them by kind.
      ...(undecided ? { undecided: true } : {}),
    };
  });
  const undecidedGroups = view.groups.filter(isUndecided).length;
  const groupHeading =
    undecidedGroups === 0
      ? 'Accessibility barriers:'
      : undecidedGroups === view.groups.length
        ? 'Checks undecided, need a person to review:'
        : 'Findings that block this run:';
  return {
    groupHeading,
    groups,
    groupFooter,
    ...(view.omittedReviews ? { omittedReviews: view.omittedReviews } : {}),
  };
}

/** The advisory findings a model-facing message lists, ready for assembleBoundedMessage. */
export interface AdvisoryLines {
  advisoryHeading?: string;
  advisoryGroups: BoundedGroup[];
  advisoryFooter: (shownGroups: number) => string | null;
}

/**
 * The advisory findings a blocked stop lists after the blocking list, one group per rule.
 *
 * usabl never blocks on these, and the heading says so in the words every surface uses, then says
 * they are not part of the next step, so a model does not read them as work it must finish before
 * it may stop. The heading is printed only while a group is shown. A headline, outside the frame,
 * carries the number, the evidence class, the checked status and severity, and the count. The
 * class is printed there because the caller passes only findings whose class is preview or
 * model-judgment, two words usabl chose. The pieces, inside the frame, name the layer and rule,
 * the screen, and what a user experiences, each label starting with "advisory". The fix is left
 * out to keep the group short; the terminal prints it.
 */
export function advisoryLines(view: NoiseBudgetView): AdvisoryLines {
  const advisoryFooter = (shownGroups: number): string | null =>
    view.grouped || view.collapsed || shownGroups < view.groups.length
      ? formatShowAllHint(
          { totalFindingCount: view.totalCount, shownGroupCount: shownGroups, totalGroupCount: view.totalGroupCount },
          'advisory findings',
        )
      : null;
  const advisoryGroups = view.groups.map((raw, index): BoundedGroup => {
    const group = boundGroup(raw);
    const n = index + 1;
    return {
      headline: `- advisory ${n} (${group.evidenceClass === 'model-judgment' ? 'model-judgment' : 'preview'}): ${formatCollapsedGroupStatus(group)}`,
      // Every label starts with "advisory", so "screen (1)" here never reads as the screen of
      // accessibility barrier 1 in the same frame.
      pieces: [
        `advisory ${n}: ${group.layer}/${group.rule}`,
        `advisory screen (${n}): ${group.screenId}`,
        `advisory experience (${n}): ${boundField(group.representative.whatUserExperiences, 'experience')}`,
      ],
    };
  });
  return {
    advisoryHeading: `${ADVISORY_HEADING}: ${ADVISORY_NOTE} They are not part of the next step.`,
    advisoryGroups,
    advisoryFooter,
  };
}

/**
 * True when a group holds findings usabl could not decide. The noise budget never puts a failing
 * finding and an undecided one in one group, so the representative speaks for the whole group.
 * Such a group blocks the run, but it is not an accessibility barrier found, so it is labelled as
 * a check that needs a person to review.
 */
function isUndecided(group: CollapsedFindingGroup): boolean {
  return group.representative.confidence === 'unverified';
}

/** The verdicts the contract names. Anything else a Result carries is unrecognized. */
const KNOWN_VERDICTS: readonly string[] = ['verified', 'regression', 'not_covered', 'approval_required'];

function isKnownVerdict(verdict: unknown): boolean {
  return typeof verdict === 'string' && KNOWN_VERDICTS.includes(verdict);
}

/** The opening of a message for a run whose state usabl does not recognize. */
export interface UnrecognizedRunLine {
  // The verdict word and the exit code, checked to be a whole number. Never the carried verdict.
  word: string;
  // What the state means for the change, in usabl's own words.
  meaning: string;
}

/**
 * The opening words for a run that reached no verdict usabl recognizes, or null for every state
 * it does recognize.
 *
 * A null verdict means idle only when the coverage says there was nothing to check, and a failed
 * run only on exit 4. A null verdict with neither, and a verdict string that is not one of the
 * contract's words, are not evidence that the change is clean. The stop hook blocks on both and
 * the self-check names both as a run that proved nothing, so neither can be read as a pass or as
 * idle. A failed run is left to its own handling, because the stop hook fails open on exit 4 by
 * a recorded decision. The carried verdict is never printed: an unrecognized one is named with a
 * fixed word.
 *
 * The stop hook fails open only on a failed run with no verdict. It passes includeFailedRuns, so a
 * verdict usabl does not recognize is named as one on exit 4 too, and the hook blocks on it.
 */
export function unrecognizedRunLine(
  result: Result,
  options: { includeFailedRuns?: boolean } = {},
): UnrecognizedRunLine | null {
  if (result.exitCode === 4) {
    if (options.includeFailedRuns !== true || result.verdict === null || isKnownVerdict(result.verdict)) {
      return null;
    }
    return {
      word: formatVerdictWord({ ...describeVerdict(result), word: 'UNRECOGNIZED VERDICT' }),
      meaning: 'usabl does not recognize the verdict this run reported, so the run proved nothing about this change.',
    };
  }
  if (result.verdict === null) {
    if (result.coverage?.nothingToCheck === true) {
      return null;
    }
    return {
      word: formatVerdictWord({ ...describeVerdict(result), word: 'NO VERDICT' }),
      meaning: 'usabl did not reach a verdict for this change, so the run proved nothing about it.',
    };
  }
  if (isKnownVerdict(result.verdict)) {
    return null;
  }
  return {
    word: formatVerdictWord(describeVerdict(result)),
    meaning: 'usabl does not recognize the verdict this run reported, so the run proved nothing about this change.',
  };
}

// Only the screen lines carry data. Keep the fixed instructions outside the frame.
export function manualMessage(report: ReportText | undefined, audience: 'assistant' | 'reader' = 'assistant'): string {
  if (!report) return '';
  const screens = report.screens.length ? [frameUntrustedBlock(report.screens)] : [];
  const instructions = audience === 'assistant'
    ? ['These checks are for a person. Pass them on. Do not report them as done.']
    : [];
  return '\n' + manualLines(report, [...instructions, ...screens]).join('\n');
}
