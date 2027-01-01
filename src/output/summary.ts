/**
 * Terminal summary projection for Result.
 * This unit renders operator-facing text only.
 * It must never mutate Result, mint a verdict, or pass through untrusted text unsanitized.
 */
import type { CoverageGap, Finding, Result } from '../contracts/index.js';
import { stripSelectorSecrets } from '../surfaces/scrub.js';
import { neutralize } from '../primitives/neutralize.js';
import { printableName } from '../primitives/tree-names.js';
import { isJudgeDisclosure, judgeLine } from '../judge/disclosure.js';
import {
  discloseGaps,
  fixOrAbsence,
  formatBlockingSplit,
  gapDetail,
  gapHeadline,
  isBlockingBarrier,
} from './disclosure.js';
import { boundField, type TextCap } from './bounded-text.js';
import { checkOrAbsence, elementOrAbsence, needsReviewHeadline, needsReviewOf } from './needs-review.js';
import { additionalScreenNotice, ADVISORY_HEADING, ADVISORY_NOTE_SENTENCES, isAdvisoryFinding } from './disclosure.js';
import { SANDBOX_OFF_NOTICE } from './sandbox-notice.js';
import {
  GRADIENT_CONTRAST_CHECK,
  GRADIENT_CONTRAST_WHY,
  isGradientContrastReview,
} from '../primitives/gradient-contrast.js';
import { UNCONFIRMED_HEADING, unconfirmedNotice } from './floor-notice.js';
import { SOURCE_MARKED_HEADING, sourceMarkedNotice, sourceMarkedNotObservedLine, splitHeadroom, splitNotObserved } from './source-marked.js';
import { FULL_LIST_NOTE, listFileNotes, MAX_LISTED_FILES } from './file-notes.js';
import { NOTES_HEADING, screenNotes } from './notes.js';
import { elementPieces, sourcePieces, type FindingPiece } from './finding-element.js';
import { describeVerdict, formatVerdictLine, displayedSummary, manualLines, LOADED_ONLY, LOADED_ONLY_LINES } from './verdict-line.js';
import { overdueFacts, overdueLabels, overdueNextStep, overdueWarningSentence } from './debt.js';

/**
 * Page and scanner strings are untrusted at terminal egress.
 * Neutralize only the printed projection so the stored Result stays raw and receipt checks stay honest.
 * Gap refs and gap reasons are page-derived too, so they go through this helper before printing.
 *
 * This surface neutralizes rather than frames. Its reader is a person at a terminal, and the
 * untrusted-text frame exists to stop a language model reading page text as instructions.
 */
export function neutralizePrintedText(text: string): string {
  return neutralize(text);
}

/**
 * What the run did not examine, one line per gap state.
 *
 * A reader told "2 gap(s)" learns a number. A reader told a screen never opened learns something
 * they can act on. Grouping by state rather than listing every gap keeps a pile of unreachable
 * screens from burying a denied capability, which is usabl saying it could not run a check at all.
 * The complete list is always in the JSON projection beside this text.
 *
 * Unresolved files are not counted separately here. Both coverage planners record an unmapped file
 * in unresolvedFiles and disclose that same file as a gap, so listing both would report one
 * problem twice.
 */
function renderNotEvaluated(result: Result): string[] {
  const gaps = result.coverage.gaps;
  if (gaps.length === 0) {
    return [];
  }

  // Ref and reason are neutralized and bounded on their own, so the headline's count is never
  // cut and a provider error the size of a stack trace prints its first lines and a note.
  return [
    `  not evaluated: ${gaps.length} gap(s)`,
    ...discloseGaps(gaps).map((disclosure) => {
      const detail = gapDetail({
        ...disclosure,
        ref: boundField(neutralizePrintedText(disclosure.ref), 'gapRef'),
        reason: boundField(neutralizePrintedText(disclosure.reason), 'gapReason'),
      });
      return `    ${gapHeadline(disclosure)} ${detail}`;
    }),
    ...renderOtherUnplacedFiles(gaps),
  ];
}

/**
 * Every file usabl could not place on a screen, after the one the gap list above already named.
 *
 * The gap list names one example per state so every surface stays bounded. A file that is not
 * placed is fixed one file at a time, in config or in the routes sidecar, so the terminal names
 * each one with its own reason, which carries the fix. Refs are repository paths and reasons are
 * usabl's own words about the source tree; both are neutralized like any printed field.
 */
/**
 * The notes providers disclosed, one line per note, printed after the gaps. A note says what a
 * provider did not read on a screen. It is not a gap and never changes the verdict, so it is
 * labelled as a disclosure that does not block and appears under any run. Every field is
 * neutralized and bounded like a gap's.
 */
function renderNotes(result: Result): string[] {
  const notes = screenNotes(result);
  if (notes.length === 0) {
    return [];
  }
  return [
    `  ${NOTES_HEADING}: ${notes.length} note(s)`,
    ...notes.map(
      (note) =>
        `    ${boundField(neutralizePrintedText(note.screenId), 'gapRef')}: ` +
        `${boundField(neutralizePrintedText(note.ref), 'gapRef')}: ${boundField(neutralizePrintedText(note.reason), 'gapReason')}`,
    ),
  ];
}

/**
 * The changed files the planner left out on purpose, such as test files nothing outside the tests
 * imports. They
 * are not gaps and never change the verdict, so the heading says they do not block, and they
 * print under any run, an idle one included, so a reader can see what usabl did not look at.
 * Files that share a reason are printed together, then the reason once. A Result built outside
 * the engine may carry anything here, so an entry whose fields are not strings is skipped.
 */
function renderExcludedFiles(result: Result): string[] {
  return renderFileNotes(result.coverage.excludedFiles, 'excluded files, not checked', 'excluded files');
}

/**
 * What screen discovery had to assume, such as an alias import it followed two ways because the
 * app configs and the root configs disagree. Printed like the excluded files: disclosure that does
 * not block, under any run.
 */
function renderDiscoveryNotes(result: Result): string[] {
  return renderFileNotes(result.coverage.discoveryNotes, 'discovery notes', 'discovery notes');
}

function renderFileNotes(listed: unknown, label: string, moreLabel: string): string[] {
  const { count, groups, hidden } = listFileNotes(listed);
  if (count === 0) {
    return [];
  }
  const lines = [`  ${label}: ${count} (${NOTES_HEADING})`];
  for (const group of groups) {
    for (const ref of group.refs) {
      lines.push(`    ${boundField(neutralizePrintedText(ref), 'gapRef')}`);
    }
    lines.push(`    why: ${boundField(neutralizePrintedText(group.reason), 'gapReason')}`);
  }
  if (hidden > 0) {
    lines.push(`    ${hidden} more ${moreLabel} not shown. ${FULL_LIST_NOTE}`);
  }
  return lines;
}

function renderOtherUnplacedFiles(gaps: readonly CoverageGap[]): string[] {
  const unplaced = gaps.filter((gap) => gap.state === 'unresolved');
  if (unplaced.length < 2) {
    return [];
  }
  // The gap list above named the first one. Sort the rest so the output is the same on every run.
  const rest = [...unplaced.slice(1)].sort((left, right) =>
    left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0,
  );
  const hidden = rest.length - MAX_LISTED_FILES;
  return [
    `    other files not placed on any screen: ${rest.length}`,
    ...rest.slice(0, MAX_LISTED_FILES).map(
      (gap) =>
        `      ${boundField(neutralizePrintedText(gap.ref), 'gapRef')}: ` +
        `${boundField(neutralizePrintedText(gap.reason), 'gapReason')}`,
    ),
    ...(hidden > 0 ? [`      ${hidden} more files not placed on any screen not shown. ${FULL_LIST_NOTE}`] : []),
  ];
}

/**
 * The two lists this surface prints, and the line that introduces each one.
 *
 * A blocking barrier is a reason the gate could not call this run verified, so it is work. Every
 * other deterministic finding the run carried is accepted debt: the gate already accounted for it,
 * a run carrying it can still be verified, and printing it under a heading that says "barriers"
 * with a "fix:" line told a developer to go and fix something that blocks nothing. That is what the
 * evidence floor promises not to do, so the two are printed apart and named for what they are.
 *
 * Membership comes from the shared predicate, so this surface cannot answer "does it block" any
 * differently from the gate or from the other surfaces.
 *
 * The recorded list holds carried and waived findings. Fixed findings are left out, as they always
 * were: a finding the run proved gone is not something a developer can act on. Advisory findings
 * are printed in a third group of their own; see renderAdvisory.
 */
const BLOCKING_HEADING = 'blocking this run';
const RECORDED_HEADING = 'recorded, not blocking';
const RECORDED_NOTE = 'usabl already recorded these. They do not block this run.';
const HEADROOM_HEADING = 'floor ahead of this run';
// Says what was observed and offers the action, without asserting a cause. usabl cannot tell a
// fixed barrier from a shorter list: on the application this was measured against, an icon-button
// entry standing at 15 tracks how many rows a table happens to render, so a run that sees 3 may
// mean twelve barriers went away or may mean the page has less content today. Both readings are
// given, and the operator is the only one who knows which applies.
const HEADROOM_NOTE = [
  'This run observed fewer deterministic accessibility barriers at these identities than the floor records.',
  'If they were fixed, run usabl floor prune to re-arm the floor.',
  'If the page shows less content today, nothing needs to change.',
];

/** The label on a fix line. Under a barrier it is work. Under recorded debt it is a choice. */
const BLOCKING_FIX_LABEL = 'fix';
const RECORDED_FIX_LABEL = 'fix when you choose to';

function isRecordedNotBlocking(finding: Finding): boolean {
  if (finding.evidenceClass !== 'deterministic' || isBlockingBarrier(finding)) {
    return false;
  }
  return finding.status === 'carried' || finding.status === 'waived';
}

/**
 * The floor entries this run found the floor ahead of, printed under the recorded group because
 * that is the group they are about.
 *
 * This never blocks and never changes the verdict, so it appears under a verified run and must not
 * read like a failure. Each line names the screen, the rule, both numbers, and nothing
 * page-derived: screen ids and rule names are usabl's and the operator's own words, and an element
 * key would carry a neutralized accessible name into a surface that also feeds a pull request
 * comment.
 *
 * It claims only what was counted. "Floor records 15, this run saw 3" is an observation; "twelve
 * barriers were fixed" would be a guess, because the same numbers are produced by a table that is
 * rendering fewer rows today. The note offers both readings and the command, and leaves the
 * operator to say which one applies.
 *
 * Why an operator should care about a line that blocks nothing: while the floor claims more
 * barriers at an identity than are present, a new barrier can take the difference and be recorded
 * as debt somebody already accepted. Re-arming closes that. Blocking instead was rejected because
 * these counts track how many rows a live table renders.
 *
 * Entries saved with source markers match nothing, so neither reading applies to them. They are
 * listed after the others, under their own heading, with `usabl baseline` as the step.
 */
function renderFloorHeadroom(result: Result): string[] {
  const { unmarked, marked } = splitHeadroom(result);
  const entriesWord = (count: number): string => `${count} entr${count === 1 ? 'y' : 'ies'}`;
  const place = (entry: { screenId: string; rule: string }): string =>
    `    ${boundField(neutralizePrintedText(entry.screenId), 'screenId')} - ` +
    `${boundField(neutralizePrintedText(entry.rule), 'rule')}: `;
  const lines: string[] = [];
  if (unmarked.length > 0) {
    lines.push(`  ${HEADROOM_HEADING}: ${entriesWord(unmarked.length)}`, ...HEADROOM_NOTE.map((note) => `    ${note}`));
    for (const entry of unmarked) {
      lines.push(`${place(entry)}floor records ${entry.recorded}, this run saw ${entry.observed}`);
    }
  }
  if (marked.length > 0) {
    const total = marked.reduce((sum, entry) => sum + entry.entries, 0);
    lines.push(`  ${SOURCE_MARKED_HEADING}: ${entriesWord(total)}`, `    ${sourceMarkedNotice(total)}`);
    for (const entry of marked) lines.push(`${place(entry)}${entriesWord(entry.entries)}`);
  }
  return lines;
}

/**
 * The floored barriers this run did not see on a screen it cannot show rendered, one notice per
 * screen, printed after the floor headroom because both are about the floor file.
 *
 * This never blocks and never changes the verdict, so it appears under a verified run. The notice
 * is the shared sentence every surface prints. Its screen id can come from a route literal, so the
 * line is neutralized like every other printed value, and it is a data line printed whole.
 */
function renderFloorUnconfirmed(result: Result): string[] {
  const screens = result.floorUnconfirmed ?? [];
  if (screens.length === 0) {
    return [];
  }
  return [
    `  ${UNCONFIRMED_HEADING}: ${screens.length} screen${screens.length === 1 ? '' : 's'}`,
    ...screens.map((entry) => `    ${neutralizePrintedText(unconfirmedNotice(entry))}`),
  ];
}

/**
 * A note when the run found no debt history ref while the floor holds debt. A local run cannot
 * tell a ref that was deleted from one that was never fetched, and a deleted ref gives back every
 * slot the history closed, so the note says that CI reads the ref it fetches. The words are
 * usabl's own.
 */
function renderNoHistory(result: Result): string[] {
  const debt = result.debt;
  if (debt === undefined || debt.off?.cause !== 'no-history' || debt.floorBarriers === 0) {
    return [];
  }
  return [
    '  debt tracking: off, there is no origin/usabl/history ref here. A local run',
    '    cannot tell a deleted history ref from one that was never fetched.',
    '    CI reads the history ref it fetches, so its verdict can be stricter. If the',
    '    branch exists on the remote, fetch it with git fetch origin usabl/history.',
  ];
}

/**
 * The overdue debt policy's lines, only when the policy was on. Overdue debt on a checked screen is
 * listed by screen and rule with its age and due date, then what to do. Overdue debt elsewhere is
 * one warning line. A screen id can come from a route literal, so it is neutralized like any
 * printed value; the rest are usabl's words and numbers.
 */
function renderOverdueDebt(result: Result): string[] {
  const overdue = result.overdueDebt;
  if (overdue === undefined) return [];
  const lines: string[] = [];
  if (overdue.blocking.length > 0) {
    lines.push('  overdue accessibility debt on screens this change touches (blocks this run):');
    for (const entry of overdue.blocking) {
      const { screen, rule } = overdueLabels(entry);
      const where = `screen ${boundField(neutralizePrintedText(screen), 'gapRef')}, rule ${boundField(neutralizePrintedText(rule), 'gapRef')}`;
      lines.push(`    - ${where}: ${overdueFacts(entry)}`);
    }
    lines.push(`    next: ${overdueNextStep(overdue.blocking)}`);
  }
  const warning = overdueWarningSentence(overdue);
  if (warning !== null) lines.push(`  ${warning}`);
  return lines;
}

/**
 * The screens this run scanned, by id. A screen with a gap was not fully checked, so it is listed on
 * its own line and never under the checked ones. At most MAX_LISTED_FILES are named on each line.
 */
function renderScreens(result: Result): string[] {
  const line = (label: string, screens: Result['screens']): string[] => {
    if (screens.length === 0) {
      return [];
    }
    const names = screens
      .slice(0, MAX_LISTED_FILES)
      .map((screen) => boundField(neutralizePrintedText(screen.screenId), 'screenId'));
    const hidden = screens.length - names.length;
    return [`  ${label}: ${screens.length} (${names.join(', ')}${hidden > 0 ? `, and ${hidden} more` : ''})`];
  };
  return [
    ...line('screens checked', result.screens.filter((screen) => screen.gaps.length === 0)),
    ...line('screens not fully checked', result.screens.filter((screen) => screen.gaps.length > 0)),
  ];
}

/**
 * One line when any screen was scanned in a browser without Chromium's sandbox. It never changes
 * the verdict, so it appears under any run. The words are usabl's own; only the count varies.
 */
function renderBrowserSandbox(result: Result): string[] {
  const unsandboxed = result.screens.filter((screen) => screen.browserSandbox === 'off').length;
  if (unsandboxed === 0) {
    return [];
  }
  return [`  browser sandbox: off for ${unsandboxed} screen${unsandboxed === 1 ? '' : 's'}; ${SANDBOX_OFF_NOTICE}`];
}

/**
 * The source mapping of one finding, at the indent given. A docs finding carries a source mapping
 * and a syntax-aware fix; both are preferred so the author reads their own markup, not the DOM.
 * App findings have no docsSource and print their app source instead. Shared by a finding printed
 * on its own and by each element of a grouped entry, so grouping never drops the file to open.
 */
function renderSourceLines(finding: Finding, indent: string): string[] {
  return renderPieces(sourcePieces(finding), indent);
}

function renderPieces(pieces: readonly FindingPiece[], indent: string): string[] {
  return pieces.map(({ label, value, cap }) => `${indent}${label}: ${boundField(neutralizePrintedText(value), cap)}`);
}

/**
 * One finding, with its element, its source mapping, and its fix.
 *
 * Every free-text field is neutralized, then bounded on its own, so a huge page string prints its
 * start and a visible note. Status and severity are usabl's own words and stay whole.
 */
function renderFinding(finding: Finding, fixLabel: string): string[] {
  const lines: string[] = [];
  const rule = boundField(neutralizePrintedText(finding.rule), 'rule');
  const screenId = boundField(neutralizePrintedText(finding.screenId), 'screenId');
  const layer = boundField(neutralizePrintedText(finding.layer), 'layer');
  const whatUserExperiences = boundField(
    neutralizePrintedText(finding.whatUserExperiences),
    'experience',
  );
  // A docs finding carries a syntax-aware fix; app findings keep finding.fix.
  const fix = boundField(neutralizePrintedText(fixOrAbsence(finding)), 'fix');
  lines.push(
    `    [${finding.status}] ${screenId} · ${layer}/${rule} (${finding.severity}): ${whatUserExperiences}`,
  );
  lines.push(...renderPieces(elementPieces(finding), '        '));
  // Always printed. Most axe rules carry no curated note, so an absent fix is a common and
  // real state, and a missing line reads as a rendering bug rather than as an absence.
  lines.push(`        ${fixLabel}: ${fix}`);
  lines.push(...renderNeedsReview(finding));
  return lines;
}

/**
 * The checks this failing finding carries that usabl could not decide, each with its own element,
 * reason, and what to check. The failing element is named first, so the two are never confused.
 * Checks that say the same thing are printed once with every element under them, because a screen
 * can carry one per button. At most MAX_LISTED_FILES are named, and the rest are counted.
 */
function renderNeedsReview(finding: Finding): string[] {
  const items = needsReviewOf(finding);
  if (items.length === 0) {
    return [];
  }
  const printed = (text: string, cap: TextCap): string => boundField(neutralizePrintedText(text), cap);
  const byWords = new Map<string, string[]>();
  for (const item of items.slice(0, MAX_LISTED_FILES)) {
    const words = [
      `          ${printed(item.whatUserExperiences, 'experience')}`,
      `            check: ${printed(checkOrAbsence(item), 'fix')}`,
    ].join('\n');
    byWords.set(words, [...(byWords.get(words) ?? []), `            element: ${printed(stripSelectorSecrets(elementOrAbsence(item)), 'source')}`]);
  }
  const hidden = items.length - MAX_LISTED_FILES;
  return [
    `        failing element: ${printed(stripSelectorSecrets(elementOrAbsence(finding)), 'source')}`,
    `        ${needsReviewHeadline(items.length)}`,
    ...[...byWords].flatMap(([words, elements]) => [...words.split('\n'), ...elements]),
    ...(hidden > 0 ? [`          ${hidden} more not shown. usabl check --json lists every one.`] : []),
  ];
}

const SEVERITY_ORDER: Finding['severity'][] = ['critical', 'serious', 'moderate', 'minor'];

// Code-unit order, the same on every machine. localeCompare depends on the locale.
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * One entry for every contrast result axe could not measure on one screen because of a gradient
 * background, with the count, the reason, what to check, and every element.
 *
 * PatternFly 6 draws its buttons on a gradient, so a screen can carry dozens of these, one per
 * button, each saying the same thing. Printed one by one they bury the results that differ. The
 * entry stands for all of them and names each element on its own line. Each path is bounded on its
 * own, so a long list never cuts an element off. `usabl check --json` still lists each finding.
 * The findings, their count in the heading, and the verdict are untouched: this changes how they
 * are printed, never what they are.
 */
function renderGradientGroup(findings: Finding[]): string[] {
  const first = findings[0];
  if (first === undefined) return [];
  const count = findings.length;
  const severity =
    SEVERITY_ORDER.find((level) => findings.some((finding) => finding.severity === level)) ?? first.severity;
  const screenId = boundField(neutralizePrintedText(first.screenId), 'screenId');
  // Each element keeps its own source lines under it, as a finding printed on its own does. Sorted
  // by the printed path, with the source lines as a tie-break, so the order never depends on input.
  const elements = findings
    .map((finding) => ({ path: neutralizePrintedText(stripSelectorSecrets(finding.elementPath)), source: renderSourceLines(finding, '            ') }))
    .sort((left, right) => compareText(left.path, right.path) || compareText(left.source.join('\n'), right.source.join('\n')));
  const subject = count === 1 ? '1 element, because it has' : `${String(count)} elements, because each has`;
  return [
    `    [${first.status}] ${screenId} · axe/color-contrast (${severity}): Needs review: axe could not ` +
      `measure the color contrast of ${subject} a gradient background.`,
    `        why: ${GRADIENT_CONTRAST_WHY}`,
    `        check: ${GRADIENT_CONTRAST_CHECK}`,
    `        elements (${String(count)}):`,
    ...elements.flatMap((element) => [`          ${boundField(element.path, 'selector')}`, ...element.source]),
    '        usabl check --json lists each one as its own finding.',
  ];
}

/**
 * One list of findings: each finding on its own, in the order the gate gave them, then one entry
 * per screen and status for the gradient contrast results, sorted by screen.
 */
function renderFindingList(findings: Finding[], fixLabel: string): string[] {
  const lines: string[] = [];
  const groups = new Map<string, Finding[]>();
  for (const finding of findings) {
    if (!isGradientContrastReview(finding)) {
      lines.push(...renderFinding(finding, fixLabel));
      continue;
    }
    const key = JSON.stringify([finding.screenId, finding.status]);
    groups.set(key, [...(groups.get(key) ?? []), finding]);
  }
  const keys = [...groups.keys()].sort();
  for (const key of keys) {
    lines.push(...renderGradientGroup(groups.get(key) ?? []));
  }
  return lines;
}

/** The label on the fix line of an advisory finding. Nothing confirmed it, so the fix is offered. */
const ADVISORY_FIX_LABEL = 'possible fix';

/**
 * The advisory findings, in a group of their own after the blocking and recorded groups and the
 * floor lines that belong to them.
 *
 * An advisory finding comes from a check not approved to block a run, such as a voice lane
 * obligation that no team has promoted. usabl never blocks on one, so it is neither work nor
 * recorded debt, and the note under the heading says so in the words every surface uses. Each
 * finding is printed and bounded like any other, and at most MAX_LISTED_FILES are named, because
 * an optional engine can report hundreds. The rest are counted. Nothing here touches the verdict
 * line or the exit code.
 */
function renderAdvisory(result: Result): string[] {
  const advisory = result.findings.filter(isAdvisoryFinding);
  if (advisory.length === 0) {
    return [];
  }
  const hidden = advisory.length - MAX_LISTED_FILES;
  return [
    `  ${ADVISORY_HEADING.toLowerCase()}: ${advisory.length} finding(s)`,
    ...ADVISORY_NOTE_SENTENCES.map((sentence) => `    ${sentence}`),
    ...renderFindingList(advisory.slice(0, MAX_LISTED_FILES), ADVISORY_FIX_LABEL),
    ...(hidden > 0 ? [`    ${hidden} more not shown. usabl check --json lists every finding.`] : []),
  ];
}

/**
 * Human CLI projection of a Result. Never re-derives findings or a verdict.
 *
 * The first line is the verdict: a symbol, the verdict word, and the exit code. The second is
 * one sentence saying what that means for the change. Everything else is labelled and indented
 * under it. `verdict === null` prints NO VERDICT: IDLE (nothing to check), NO VERDICT: RUN
 * FAILED (exit 4), or NO VERDICT (something to check and no verdict reached), never NOT COVERED
 * and never anything that reads as a pass.
 *
 * Data lines (findings, gaps, paths) are printed whole rather than wrapped to 80 columns, so an
 * operator can grep the output for a rule, a URL, or a file and copy a line in one piece. The
 * lines usabl authors itself stay within 80 columns.
 *
 * `verdictNote` is usabl's own text for the verdict line's brackets, such as the note for a check
 * that read the branch's own policy. It changes no verdict.
 */
export function formatSummary(result: Result, verdictNote?: string): string {
  const lines: string[] = [];
  const verdict = describeVerdict(result);
  lines.push(`usabl: ${formatVerdictLine(verdict, verdictNote)}`);
  const report = verdict.report;
  const manual = report ? manualLines(report).flatMap(line => line.startsWith(LOADED_ONLY)
    ? [...LOADED_ONLY_LINES, line.slice(LOADED_ONLY.length).trim()] : [line]) : [];
  if (report?.headline) {
    lines.push(...[...report.details, ...manual].map(line => '  ' + line));
  } else {
    lines.push(`  ${verdict.meaning}`);
  }
  if (verdict.exitCode === 4) {
    lines.push('  next: run usabl check again, or check the change by hand.');
  }
  // The gate's own summary, with its counts, printed whole and labelled so it reads as the
  // gate's sentence rather than as a second verdict.
  lines.push(`  gate summary: ${boundField(neutralizePrintedText(displayedSummary(result)), 'summary')}`);
  lines.push(...renderScreens(result));

  // Blocking work first, always. Recorded debt after it, never above it: a reader who has
  // something to fix must not have to scroll past a list of things that are not blocking to
  // find it.
  // The blocking findings are listed in the two parts the gate's summary names, failures first,
  // each under a heading in the gate's words, so a check usabl could not decide is never counted
  // or listed as an accessibility barrier found.
  const blocking = result.findings.filter(isBlockingBarrier);
  const recorded = result.findings.filter(isRecordedNotBlocking);
  const found = blocking.filter((finding) => finding.confidence === 'fail');
  const undecided = blocking.filter((finding) => finding.confidence === 'unverified');
  if (found.length > 0) {
    lines.push(`  ${BLOCKING_HEADING}: ${formatBlockingSplit(found.length, 0)}`);
    lines.push(...renderFindingList(found, BLOCKING_FIX_LABEL));
  }
  if (undecided.length > 0) {
    lines.push(`  ${BLOCKING_HEADING}: ${formatBlockingSplit(0, undecided.length)}`);
    lines.push(...renderFindingList(undecided, BLOCKING_FIX_LABEL));
  }
  if (recorded.length > 0) {
    lines.push(`  ${RECORDED_HEADING}: ${recorded.length} finding(s)`);
    lines.push(`    ${RECORDED_NOTE}`);
    lines.push(...renderFindingList(recorded, RECORDED_FIX_LABEL));
  }
  lines.push(...renderOverdueDebt(result));
  lines.push(...renderFloorHeadroom(result));
  lines.push(...renderFloorUnconfirmed(result));
  lines.push(...renderAdvisory(result));
  lines.push(...renderNotEvaluated(result));
  lines.push(...renderNotes(result));
  lines.push(...renderExcludedFiles(result));
  lines.push(...renderDiscoveryNotes(result));
  lines.push(...additionalScreenNotice(result.coverage).map(line => `  ${line}`));
  lines.push(...renderBrowserSandbox(result));
  lines.push(...renderNoHistory(result));
  if (result.dirtyGuardedPaths.length > 0) {
    // A guarded file name comes from the repository and can hold an escape byte, so each name is
    // neutralized and bounded like every other printed path. A name that is not valid UTF-8 is
    // printed with each bad byte escaped, never as U+FFFD.
    const guarded = result.dirtyGuardedPaths.map((path) => boundField(neutralizePrintedText(printableName(path)), 'gapRef'));
    lines.push(`  guarded paths changed: ${guarded.join(', ')}`);
  }
  if (result.verdict === 'approval_required') {
    // result.summary already states the accessibility verdict on the headline line, so a
    // second verdict word here would repeat it. Print only the exit code, which the summary
    // does not carry.
    lines.push(`  accessibility exit code: ${result.accessibilityExitCode}`);
  }
  const notObserved = splitNotObserved(result);
  if (notObserved.unmarked > 0) {
    // An observation, not a conclusion. These identities were not seen on a screen that scanned
    // cleanly, which a fixed barrier produces and so does a table rendering no rows today.
    lines.push(
      `  floor entries not observed this run: ${notObserved.unmarked}` +
      ' (if they were fixed, run usabl floor prune to re-arm)',
    );
  }
  if (notObserved.marked > 0) {
    lines.push(`  ${sourceMarkedNotObservedLine(notObserved.marked)}`);
  }
  if (result.receipt) {
    lines.push(`  run record: sourceTree ${result.receipt.sourceTree} @ ${result.receipt.mintedAt}`);
  }
  if (isJudgeDisclosure(result.judge)) {
    lines.push(`  judge: ${judgeLine(result.judge)}`);
  }
  if (!report?.headline) lines.push(...manual.map(line => '  ' + line));
  return lines.join('\n');
}
