/**
 * Pull request comment projection for a gated Result.
 * This unit renders markdown only.
 * It must never recompute findings, mint a verdict, or act as a second gate.
 */
import type {
  ConformanceSummary,
  Finding,
  Result,
  TranscriptStop,
  UsablConfig,
  Verdict,
} from '../contracts/index.js';
import { neutralize } from '../primitives/neutralize.js';
import { isJudgeDisclosure, judgeLine } from '../judge/disclosure.js';
import { boundField, type TextCap } from '../output/bounded-text.js';
import { NOT_A_LIST, ownEntry, wholeNumberText } from '../output/carried.js';
import { listFileNotes } from '../output/file-notes.js';
import { computeConformance } from '../output/conformance.js';
import { fixOrAbsence, isBlockingBarrier, UNRECOGNIZED_GAP_STATE } from '../output/disclosure.js';
import { additionalScreenNotice, ADVISORY_HEADING, ADVISORY_NOTE, isAdvisoryFinding } from '../output/disclosure.js';
import { elementPieces, otherElements } from '../output/finding-element.js';
import { unconfirmedNotice } from '../output/floor-notice.js';
import { sourceMarkedNotObservedLine, splitNotObserved } from '../output/source-marked.js';
import { needsReviewPieces, reviewCount, reviewOmission } from '../output/needs-review.js';
import { hasKnownLimits, screenNotes } from '../output/notes.js';
import { debtSentence, overdueFacts, overdueLabels, overdueNextStep, overdueWarningSentence, trackingOffSentence } from '../output/debt.js';
import {
  applyNoiseBudget,
  formatCollapsedGroupCount,
  formatShowAllHint,
  resolveNoiseBudgetDefault,
  type CollapsedFindingGroup,
} from '../output/noise-budget.js';
import { ACCESSIBILITY_CLEAR, describeVerdict, formatVerdictWord, reportText } from '../output/verdict-line.js';
import {
  scrubPublishedResult,
  scrubString,
  stripSelectorSecrets,
  UNTRUSTED_FRAME_END,
  UNTRUSTED_FRAME_START,
} from './scrub.js';

const COMMENT_MARKER = '<!-- usabl-report -->';
const STOP_CAP = 20;

/**
 * The longest body this surface prints, in UTF-8 bytes, counted on the final text with the
 * newline the CLI adds after it.
 *
 * GitHub refuses a comment body over 65,536. A refused body fails the comment job, and the
 * required check then fails with no comment to say why. Whether GitHub counts characters, UTF-16
 * code units, or UTF-8 bytes is not settled here. A text is never fewer UTF-8 bytes than UTF-16
 * code units, and never fewer code units than characters, so a body under this bound in bytes is
 * under 65,536 in all three. The margin under 65,536 is room for the workflow to change how it
 * posts the body without the bound having to move.
 */
export const COMMENT_BODY_LIMIT = 60_000;

// The length of a text in UTF-8 bytes. A lone surrogate counts three bytes, as the replacement
// character it is encoded as.
function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit < 0x80) {
      bytes += 1;
    } else if (unit < 0x800) {
      bytes += 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * How many coverage gaps of one state the comment names. The rest of that state are counted on
 * one line. A pull request that touches hundreds of files no screen owns would otherwise print
 * one gap per file. The same cap the transcript uses per screen.
 */
export const GAPS_PER_STATE_CAP = 20;

// Where the full list is when this comment leaves something out. The judge uploads the Result as
// this artifact, and `usabl check --json` prints the same Result on a local machine.
const FULL_RESULT_POINTER =
  'The full Result is usabl-result.json in the usabl-result artifact of this workflow run. On your own machine, `usabl check --json` prints it.';

// Every value this document carries from the Result is written inside a code span, whoever
// authored it, and only text usabl itself wrote is left as prose.
//
// That rule replaces an argument. The values printed as prose here used to be the ones a first
// party authored: a rule, a layer, and a severity come from the providers, a status is the
// gate's own enum. That holds while a Result is built in this process. It does not hold at this
// surface's own entry point: `usabl comment` reads a Result as a document from standard input,
// the parse checks a few fields and takes the rest on trust, and a library caller can hand the
// engine a check runner of its own. A severity carrying a mention and an address was fed in that
// way and rendered as a live mention and a mailto link. Deciding by author cannot survive a
// boundary where the author is whoever wrote the document, so the decision is by carrier
// instead: if the Result carried it, it is sealed.
//
// Two kinds of text reach this Markdown document, and each gets its own defense.
//
// Page-derived text, everything inside an untrusted frame, is written as a code span. Inside a
// code span Markdown is inert: no character reference, HTML, emphasis, link, or block construct
// is read, so nothing a renderer does can delete or add characters and draw the frame marker out
// of text that is not the marker. GitHub's post-render filters, which turn an email address,
// "@user", "#123", or a commit id into a link, a mention, or a notification, run on the rendered
// text and skip code spans. Escaping could never have stopped those, because they read decoded
// text; the span is the mitigation the threat model names. The span is fenced with one more
// backtick than the longest run inside it, so a value cannot close its own span.
//
// usabl's own prose is escaped instead. Every character a renderer could read as the start of
// markup is written as a numeric character reference, which renders as exactly the character it
// names, so the report's own lines cannot be read as markup and still read as prose. The set
// includes the emphasis and code characters: a delimiter pair wrapped around a piece of text
// vanishes and leaves the piece behind, so "UNTRUSTED *TEXT*" renders as "UNTRUSTED TEXT", and a
// backslash hides before punctuation the same way. What is escaped is fixed text this file
// wrote, so the escape is defense in depth rather than the thing holding the line.
const MARKUP_SIGNIFICANT = /[&<>[\]`*_~\\|]/g;

// Block markup changes what a line is rather than what it says: a line that begins "#" renders
// as a heading, "-" as a list item, "---" alone as a rule or, under another line, a setext
// underline that turns that line into a heading. The escaped values above never start a line,
// but the rule is kept so escapeMarkdown stands on its own if that changes. The first character
// is written as a reference, after any leading spaces, because a renderer allows up to three
// spaces of indent before block markup.
const BLOCK_MARKER_AT_LINE_START = /^(\s*)([#\-+*=]|\d(?=\d*[.)]))/;

// A renderer turns "https://example.test/path" and "www.example.test" into links without being
// asked. Both are matched on the raw bytes, the "://" of a scheme and the "www." of a bare host,
// so a reference in place of the colon or the dot stops the link and still renders as the same
// character. Only a colon followed by "//" is touched, so a label like "why:" stays readable.
const SCHEME_COLON = /:(?=\/\/)/g;
const WWW_DOT = /(www)\./gi;

function reference(character: string): string {
  return `&#${character.codePointAt(0) ?? 0};`;
}


function escapeMarkdown(text: string): string {
  return text
    .replace(MARKUP_SIGNIFICANT, reference)
    .replace(SCHEME_COLON, reference)
    .replace(WWW_DOT, (_whole, www: string) => `${www}${reference('.')}`)
    .replace(
      BLOCK_MARKER_AT_LINE_START,
      (_whole, indent: string, marker: string) => `${indent}${reference(marker)}`,
    );
}

// The brackets a headline wraps its status and severity in.
//
// They are usabl's own punctuation, and they still go through the escape, as they did when a
// whole headline was escaped at once: the line renders exactly as it always did, and a pair of
// brackets can never be read as a reference-style link. Sealing the values is what holds the
// line now, so this is the escape's remaining job on this surface, and it stays because prose
// this file writes is the only thing that should ever reach it.
const OPEN_BRACKET = escapeMarkdown('[');
const CLOSE_BRACKET = escapeMarkdown(']');

/**
 * A count printed as a bare number, checked at the point of printing.
 *
 * Sealing by carrier holds for strings. It does not reach a number, and this surface reads a
 * document rather than a Result it built, so a field typed as a number is whatever the document
 * said, and it does not even have to be a field. A list shaped `{"length": "@user"}` is never
 * iterated by the coverage counts, so nothing throws and the text would land in a line as a
 * number.
 *
 * A number is printed only when it really is a whole number, and named otherwise. A code span
 * would seal it just as well, but a count is the one value a span makes harder to read, and a
 * whole number cannot be markup, a link, or a mention, so the check is the better seal here. The
 * check and the words for a failed check are shared with every other surface (../output/carried).
 */
const wholeNumber = wholeNumberText;

// A code span, fenced long enough that nothing inside it can end the span early. Character
// references are not interpreted inside a code span, so escaping is the wrong tool here: a value
// carrying a backtick has to be fenced away instead, or the rest of the line is read as markup.
//
// The value is rendered exactly, spaces included. CommonMark strips one space from each end of
// a span only when the content begins and ends with a space and is not all spaces, so a value
// that does both is padded by one space on each side and comes back whole; so is a value that
// begins or ends with a backtick, which the padding keeps off the fence. An empty value is
// written as a span holding one space, because two bare backticks are not a span at all.
function inlineCode(value: string): string {
  if (value.length === 0) {
    return '` `';
  }
  let longestRun = 0;
  let run = 0;
  for (const character of value) {
    run = character === '`' ? run + 1 : 0;
    longestRun = Math.max(longestRun, run);
  }
  const fence = '`'.repeat(longestRun + 1);
  const needsPadding =
    value.startsWith('`') ||
    value.endsWith('`') ||
    (value.startsWith(' ') && value.endsWith(' ') && value.trim().length > 0);
  const padding = needsPadding ? ' ' : '';
  return `${fence}${padding}${value}${padding}${fence}`;
}

// One line inside a frame: an engine-authored label and a page-derived value, and the length cap
// for that value. Every value is cut to its cap, so one oversized field can never push the
// comment past its size bound on its own.
interface FramedPiece {
  label: string;
  value: string;
  cap: TextCap;
}

// The framed block as Markdown lines: the opening marker, one line per piece, the closing marker.
//
// The two markers are engine text and the interface the overlay and the model match on, so they
// stay exactly as they are and sit outside the code spans, where they render as the visible seal.
// Each value is scrubbed here, the same scrub frameUntrustedBlock applies, so it cannot carry a
// marker and the only markers in the block are the two this function writes. A scrubbed value
// holds no line break, because the neutralizer folds separators to a space, so one piece is one
// line, and every line starts with its label. That matters twice: a line that starts with a
// label can never open a fenced code block, which a line starting with three backticks would,
// and no join of consecutive lines can produce the marker text.
function framedMarkdownLines(pieces: FramedPiece[]): string[] {
  return [UNTRUSTED_FRAME_START, ...pieces.map(framedLine), UNTRUSTED_FRAME_END];
}

// One line inside a frame: the label, then the value scrubbed, cut to its cap, and spanned.
function framedLine(piece: FramedPiece): string {
  return `${piece.label}: ${inlineCode(boundField(scrubString(piece.value), piece.cap))}`;
}

const HEADLINE: Record<Verdict, string> = {
  verified: ACCESSIBILITY_CLEAR,
  regression: 'REGRESSION',
  not_covered: 'NOT COVERED',
  approval_required: 'APPROVAL REQUIRED',
};

// A verdict this unit has no headline for is named, never printed. The document decides the
// verdict string, so the lookup can miss, and printing the miss put the word "undefined" where
// the verdict belongs.
function headlineFor(verdict: Verdict): string {
  return ownEntry(HEADLINE, verdict) ?? 'UNRECOGNIZED VERDICT';
}

// A run with a region the team listed as one the keyboard walk cannot read has known limits, and
// the headline says so, so a reviewer never takes the verdict for a check of the whole screen. An
// approval held because the requirements at the base do not load says that too, so the verdict
// word does not read as a change someone can approve.
function projectHeadline(verdict: Verdict, knownLimits: boolean, requirementsUnloaded: boolean): string {
  const notes = [
    ...(knownLimits ? ['with known limits'] : []),
    ...(requirementsUnloaded ? ['the requirements at the base do not load'] : []),
  ];
  return `## usabl report: ${headlineFor(verdict)}${notes.map((note) => `, ${note}`).join('')}`;
}

// The gate writes its approval line as the summary of an approval_required Result, with the reasons
// apart (approvalSummary in src/gate/index.ts): the guarded paths that changed, and requirements
// that could not be loaded. The comment reads those words only to choose which true sentences to
// print. It decides nothing. A summary in any other form reads as a guarded change, as before.
const APPROVAL_LEAD = 'approval required: ';
const REQUIREMENTS_UNLOADED = 'the requirements could not be loaded';
const GUARDED_PATHS_CHANGED = /^\d+ guarded path\(s\) changed$/u;

interface ApprovalReasons {
  guardedChanged: boolean;
  requirementsUnloaded: boolean;
}

function approvalReasons(result: Result): ApprovalReasons {
  if (result.verdict !== 'approval_required' || !result.summary.startsWith(APPROVAL_LEAD)) {
    return { guardedChanged: true, requirementsUnloaded: false };
  }
  const reasons = (result.summary.slice(APPROVAL_LEAD.length).split('; accessibility ')[0] ?? '').split('; ');
  const requirementsUnloaded = reasons.includes(REQUIREMENTS_UNLOADED);
  return { guardedChanged: !requirementsUnloaded || reasons.some((reason) => GUARDED_PATHS_CHANGED.test(reason)), requirementsUnloaded };
}

// An idle run: no accessibility verdict, exit 0, and nothing to check.
function isIdleRun(result: Result): boolean {
  return result.accessibilityVerdict === null && result.accessibilityExitCode === 0 && result.coverage.nothingToCheck;
}

/**
 * What is true when the requirements did not load. In CI the judge loads them only at the base, so
 * this pull request did not break them, and no screen is checked until they load. An idle run
 * changed no UI file, so nothing was checked; the gate does not hold it for the requirements, and
 * when it changed no guarded file there is nothing to approve. A run that changed a UI file is
 * blocked as not covered, with every other such pull request.
 */
function baseRequirementsLine(result: Result, reasons: ApprovalReasons, accessibility: string): string {
  const repaired = 'the requirements at the base are repaired. Coverage gaps names the file and why it does not load.';
  if (isIdleRun(result)) {
    const unchecked =
      excludedCount(result) > 0
        ? 'Every changed file usabl would check was left out on purpose, so nothing was checked on this run.'
        : 'No UI file changed, so nothing was checked on this run.';
    return [
      'The design requirements at the base do not load, so usabl applies none of them.',
      unchecked,
      ...(reasons.guardedChanged ? [] : ['This pull request changed no guarded file.']),
      `Every pull request that changes a UI file is blocked until ${repaired}`,
    ].join(' ');
  }
  return [
    'The design requirements at the base do not load. usabl applies none of them, so no screen was checked on this run.',
    ...(reasons.guardedChanged ? [] : [`Accessibility on this run: **${accessibility}**.`]),
    `Every pull request that changes a UI file, this one included, is blocked until ${repaired}`,
  ].join(' ');
}

// A Result with no verdict is one of two opposite facts, and the shared verdict line tells them
// apart. Idle is exit 0 with nothing to check: no UI file changed, so there is nothing to report
// and the comment says only that. A failed run is exit 4: usabl proved nothing, and the comment
// says so with the engine's reason, sealed, because a crash summary carries a raw error message.
// Neither prints the sections a real verdict fills, since "none" under every heading reads as a
// clean run, and neither prints a receipt line, since a receipt exists only for a verified run
// and "run was not verified" would read as a run that was checked and failed. A null verdict
// with any other exit code can only be composed outside run(); it reads as no verdict with the
// reason, and never as idle, the same way the Stop hook reads it.
//
// An idle run that excluded files is not plain nothing to check: the changed files it left out on
// purpose are listed, with a sentence that says so, so a reviewer sees what was skipped.
function renderNoVerdict(result: Result, limit: number): string {
  const line = describeVerdict(result);
  if (result.exitCode === 0 && result.coverage.nothingToCheck) {
    // A change with nothing to check still gets the overdue debt warning, when the policy found some.
    const warning = overdueWarningSentence(result.overdueDebt);
    const idle = [COMMENT_MARKER, `## usabl report: ${formatVerdictWord(line)}`, '', line.meaning, ...(warning === null ? [] : ['', escapeMarkdown(warning)])];
    const excluded = renderExcludedFiles(result);
    if (excluded === null) {
      return idle.join('\n');
    }
    return renderWithinLimit([fixed([...idle, '', leftOutSentence(excludedCount(result))]), { kind: 'cut-note' }, excluded], limit);
  }
  const failed = result.exitCode === 4;
  // Both words come from the shared verdict unit, which prints an exit code only when it really
  // is a whole number, so this heading carries no text the Result chose.
  const word = failed ? formatVerdictWord(line) : formatVerdictWord({ ...line, word: 'NO VERDICT' });
  const meaning = failed ? line.meaning : 'usabl did not reach a verdict for this change.';
  return [
    COMMENT_MARKER,
    `## usabl report: ${word}`,
    '',
    meaning,
    '',
    ...framedMarkdownLines([{ label: 'engine summary', value: result.summary, cap: 'summary' }]),
    ...renderJudge(result),
  ].join('\n');
}

// One line saying the CI judge produced this Result. Disclosure only, never a verdict.
function renderJudge(result: Result): string[] {
  if (!isJudgeDisclosure(result.judge)) {
    return [];
  }
  return ['', `Judge: ${judgeLine(result.judge)}`];
}

function renderAccessibilitySplit(result: Result): string[] {
  if (result.verdict !== 'approval_required') {
    return [];
  }
  const accessibility =
    result.accessibilityVerdict === null ? 'IDLE' : headlineFor(result.accessibilityVerdict);
  const reasons = approvalReasons(result);
  return [
    ...(reasons.guardedChanged
      ? [
          '',
          `Policy changed. Accessibility on this run: **${accessibility}**. Merge still needs a CODEOWNERS user approval of this head from someone other than the pull request author.`,
        ]
      : []),
    ...(reasons.requirementsUnloaded ? ['', baseRequirementsLine(result, reasons, accessibility)] : []),
  ];
}

function renderReceipt(result: Result): string[] {
  if (result.receipt === null) {
    // Receipts are verified-only evidence. Missing receipt must never look like a pass.
    return ['_No run record for this result._'];
  }
  return [
    '### Run record',
    `- sourceTree: ${inlineCode(carriedWord(result.receipt.sourceTree, 'receipt'))}`,
    `- policyHash: ${inlineCode(carriedWord(result.receipt.policyHash, 'receipt'))}`,
    `- runnerVersion: ${inlineCode(carriedWord(result.receipt.runnerVersion, 'receipt'))}`,
    `- mintedAt: ${inlineCode(carriedWord(result.receipt.mintedAt, 'receipt'))}`,
  ];
}

// An idle run held only because the requirements at the base do not load changed nothing a code
// owner could approve and checked nothing, so "yes" would say this change is what blocks.
function blockedWord(result: Result, blocked: boolean): string {
  const reasons = approvalReasons(result);
  if (blocked && reasons.requirementsUnloaded && !reasons.guardedChanged && isIdleRun(result)) {
    return 'not by this change. The requirements at the base block every pull request that changes a UI file';
  }
  return blocked ? 'yes' : 'no';
}

function renderConformance(result: Result): string[] {
  // This is a read-only three-bucket projection and never a score.
  const summary = computeConformance(result);
  // Every count here is checked at the point of printing. The deterministic and judged counts are
  // computed from the findings this surface already walked, so they are numbers by construction;
  // the two not-evaluated counts are read straight off the lengths of two lists the document
  // supplied and are the ones that were reachable. All of them go through the same check, because
  // which counts are computed and which are read is not a property a reader of this line can see,
  // and the next count added here should not have to know the difference.
  const lines = [
    '### Result summary',
    `- schemaVersion: ${inlineCode(carriedWord(result.schemaVersion, 'receipt'))}`,
    // The headline is the count of what is listed below. The split follows in parentheses, and
    // only when there is something new, because "(0 failing, 0 unconfirmed)" on a clean run is
    // noise that teaches the reader to skip the clause on the runs where it carries something.
    `- deterministic: new ${wholeNumber(summary.deterministic.new)}${newSplit(summary)}, carried ${wholeNumber(summary.deterministic.carried)}, waived ${wholeNumber(summary.deterministic.waived)}, fixed ${wholeNumber(summary.deterministic.fixed)}`,
    `- judged: model-judgment ${wholeNumber(summary.judged.modelJudgment)}, preview ${wholeNumber(summary.judged.preview)}`,
    `- not evaluated: unresolved files ${wholeNumber(summary.notEvaluated.unresolvedFiles)}, gaps ${wholeNumber(summary.notEvaluated.gaps)}`,
    `- blocked: ${blockedWord(result, summary.blocked)}`,
  ];
  // The count is carried by the Result, so it is printed only once it is really a whole number.
  // A count is the one kind of carried value a code span would make harder to read, and a whole
  // number cannot be a link, a mention, or markup of any kind.
  const notObserved = splitNotObserved(result);
  if (Number.isInteger(notObserved.unmarked) && notObserved.unmarked > 0) {
    lines.push(
      // An observation, not a conclusion: absence on a cleanly scanned screen is what a fixed
      // barrier looks like and also what a table rendering no rows looks like. The label carries
      // the noun, so the count needs no separate plural word.
      `- floor entries not observed this run: ${wholeNumber(notObserved.unmarked)}` +
      ' (if they were fixed, run usabl floor prune to re-arm)',
    );
  }
  // Counted from the findings this surface already walked, so it is a whole number.
  if (notObserved.marked > 0) {
    lines.push(`- ${sourceMarkedNotObservedLine(notObserved.marked)}`);
  }
  return lines;
}

// One frame around every dynamic finding field, and every value in it in a code span. Where each
// value comes from decides that:
//
//   experience is page text. usabl builds it from the element's accessible name, or a scanner
//   describes the node, so it says whatever the page says.
//   why and fix are provider-authored for the built-in providers, but only five axe rules carry
//   a curated note; for every other rule both fall back to axe's failureSummary, whose check
//   messages quote attribute values from the page. So they are page-influenced and spanned.
//   element is the role and the accessible name, and selector is a path that can hold an id or a
//   class. The page writes all of them. Spanned.
//   source and candidates are path text. A docs mapping comes from the repository, but an app
//   mapping can be read from a renderer-injected DOM attribute, so a page can choose it. Spanned,
//   and a path reads well in a code span anyway.
//   the elements are selectors the page chose. They are printed only when a finding also carries a
//   check usabl could not decide, to keep the two elements apart. A selector can quote a URL, and
//   nothing matches on the printed copy, so its URLs lose their query and fragment.
//
// Only the engine-authored header (severity, screen id, layer, rule) stays outside the frame.
// That matches how the stop hook frames its block.
//
// The element and its file come first, so a reader finds the place before the advice. `others` are
// the findings a collapsed group stands for besides this one; some of them are named too.
function findingPieces(finding: Finding, others: readonly Finding[] = []): FramedPiece[] {
  return [
    ...elementPieces(finding),
    ...otherElements(finding, others).flatMap(({ position, pieces }) =>
      pieces.map((piece) => ({ ...piece, label: `${piece.label} (${position})` })),
    ),
    { label: 'experience', value: finding.whatUserExperiences, cap: 'experience' },
    { label: 'why', value: finding.why, cap: 'why' },
    { label: 'fix', value: fixOrAbsence(finding), cap: 'fix' },
  ];
}

// One list item: the marker and first line, then every continuation line indented by the
// marker's content offset.
//
// CommonMark makes a continuation line part of the item only when it is indented to where the
// item's content starts, which is the marker plus the space after it: two columns for "- ",
// three for "1. ", four for "10. ". A continuation indented less than that leaves the item and
// renders as a paragraph outside the list, and a marker with nothing after it renders as an empty
// item. So the first line always goes on the marker's line, and the indent is computed from the
// marker text rather than written as a constant, so a two-digit index stays correct.
function listItem(marker: string, first: string, continuation: string[]): string[] {
  const indent = ' '.repeat(marker.length + 1);
  return [`${marker} ${first}`, ...continuation.map((line) => `${indent}${line}`)];
}

// A value the Result carried, printed in a code span on one of this comment's own lines, cut to
// its cap. A value that is not a string is named, never printed: this surface reads a document,
// so a field typed as a string can be anything.
function carriedWord(value: unknown, cap: TextCap): string {
  return typeof value === 'string' ? boundField(neutralize(value), cap) : 'unknown';
}

// ---- the size bound ----
//
// The comment is assembled as fixed lines and sections. Fixed lines are never cut: the marker,
// the verdict line, the approval line, the judge line, the receipt, the conformance counts, and
// the debt lines. Every value on them is a checked number, a fixed word, or a field cut to its
// cap, so together they come to a few thousand characters whatever the Result holds. A section
// holds items, and an item is one finding, gap, notice, note, or screen of announcements. The
// first coverage gap of each state is an item that is never cut either, so every state the run
// had stays named. There are at most five such items (four states and one for a state usabl does
// not recognize), each with its fields cut to their caps.
//
// When the whole body is over COMMENT_BODY_LIMIT, items are cut in CUT_ORDER, lowest priority
// first, and from the end of the comment within each tier. A cut item is removed whole, so no
// frame is ever opened without being closed. Each section that lost items says how many, and one
// note under the verdict says how many in all and where the full Result is.
//
// The order, lowest priority first:
//   0. advisory findings: preview and model judgment never gate, so when the rest of the comment
//      does not fit as it is, they go before anything else. When it does, they go after
//      announcements, notes, and excluded files, and take the room that is left (see
//      renderWithAdvisory and NEAR_BOUND_ORDER);
//   1. announcements: current state from the transcript, not part of any verdict;
//   2. disclosed notes: what a check did not read, which never changes the verdict;
//   3. excluded files: changed files the planner left out on purpose, which never change the
//      verdict, one group of files that share a reason at a time;
//   4. findings that do not gate: carried and waived findings the gate already accepted, and new
//      deterministic findings whose confidence is neither fail nor unverified, so they do not
//      block (in the collapsed view, a rule group whose representative does not gate);
//   5. notices for floored accessibility barriers this run did not see;
//   6. coverage gaps after the first one of each state;
//   7. the framed detail under a gating finding, which keeps its first line;
//   8. a gating finding's first line.
//
// Tier 8 is reached only when the first lines of the gating findings alone pass the bound. Each
// first line is cut to a few hundred characters, so at the default noise budget it never is: the
// noise budget collapses a long list into a handful of rule groups. It can be reached when an
// operator raises the noise budget far enough that hundreds of gating findings are listed one by
// one. The comment then keeps as many first lines as fit, in the order the gate ranked them, and
// says how many it left out. That is the one place a gating finding's first line is cut, because
// a body over GitHub's limit posts no comment at all.
const CUT_ORDER = [
  'advisory',
  'announcement',
  'note',
  'excluded',
  'recorded',
  'floor-notice',
  'gap',
  'gating-detail',
  'gating',
] as const;
type CutTier = (typeof CUT_ORDER)[number];

// The tiers below recorded debt in the order they had before advisory findings carried a note:
// announcements, notes, excluded files, then advisory findings. When the rest of the comment fits
// as it is, the cut goes through these in this order and stops there, so near the bound excluded
// files still go before any gap or finding, as they did before.
const NEAR_BOUND_ORDER: readonly CutTier[] = ['announcement', 'note', 'excluded', 'advisory'];

// The tier of an item that is never cut. It is not in CUT_ORDER, so the cutter never reaches it.
const NEVER_CUT = 'never';
type ItemTier = CutTier | typeof NEVER_CUT;

// One entry in a section. `head` is the first line or lines and `detail` the rest. The whole item
// is cut at `tier`, or never when `tier` is NEVER_CUT. When `detailTier` is set, the detail alone
// is cut earlier, at that tier, and the head stays.
interface CommentItem {
  head: string[];
  detail: string[];
  // A separate frame so the size limit can drop it without cutting the fix.
  review?: { lines: string[]; count: number };
  tier: ItemTier;
  detailTier?: CutTier;
  cut: boolean;
  detailCut: boolean;
}

// What one item of a section is, and what more than one are, for the line that says how many were
// cut.
interface ItemNoun {
  one: string;
  many: string;
}

// A section: the lines before its items, the items, and the lines after them. `noun` names what
// one item is, for the line that says how many were cut.
// `close` is printed right after the items and before the cut count, so a section whose items sit
// inside one frame can close the frame there and the count stays outside it.
// `after` can depend on how many items were cut, for a line that counts what is shown.
interface CommentSection {
  kind: 'section';
  before: string[];
  items: CommentItem[];
  close: string[];
  after: string[] | ((cut: number) => string[]);
  noun: ItemNoun;
}

const FINDINGS: ItemNoun = { one: 'finding', many: 'findings' };
const GAPS: ItemNoun = { one: 'gap', many: 'gaps' };

// `leftOut` on the cut note counts items left out of a section the comment no longer prints.
type CommentPart = { kind: 'fixed'; lines: string[] } | { kind: 'cut-note'; leftOut?: number } | CommentSection;

function item(head: string[], detail: string[], tier: ItemTier, detailTier?: CutTier): CommentItem {
  return { head, detail, tier, ...(detailTier === undefined ? {} : { detailTier }), cut: false, detailCut: false };
}

function itemFrom(lines: string[], tier: CutTier, detailTier?: CutTier): CommentItem {
  const [first, ...rest] = lines;
  return item(first === undefined ? [] : [first], rest, tier, detailTier);
}

function section(
  before: string[],
  items: CommentItem[],
  after: CommentSection['after'],
  noun: ItemNoun,
  close: string[] = [],
): CommentSection {
  return { kind: 'section', before, items, close, after, noun };
}

function fixed(lines: string[]): CommentPart {
  return { kind: 'fixed', lines };
}

// The line under a section that lost items. `gating` counts the cut items that gate: when every
// cut item gates, the line says so, and when only some do, it says how many.
function cutLine(count: number, gating: number, noun: ItemNoun): string {
  const what = count === 1 ? noun.one : noun.many;
  const counted =
    gating === 0
      ? `${wholeNumber(count)} more ${what}`
      : gating === count
        ? `${wholeNumber(count)} more gating ${what}`
        : `${wholeNumber(count)} more ${what}, ${wholeNumber(gating)} of them gating,`;
  return `- ${counted} not shown here, to keep this comment under the size usabl posts.`;
}

function cutNote(cutItems: number, cutDetails: number): string {
  const items = `${wholeNumber(cutItems)} ${cutItems === 1 ? 'item is' : 'items are'} not shown`;
  const details =
    cutDetails === 0
      ? ''
      : `, and ${wholeNumber(cutDetails)} gating ${cutDetails === 1 ? 'finding shows' : 'findings show'} only ${cutDetails === 1 ? 'its' : 'their'} first line`;
  return `_This comment was shortened to stay under the size usabl posts, so ${items}${details}. Each section says what it left out. ${FULL_RESULT_POINTER}_`;
}

// How many items the cut removed from the sections, and how many items it left with their first
// line alone.
function cutCounts(parts: CommentPart[]): { items: number; details: number } {
  const sections = parts.filter((part): part is CommentSection => part.kind === 'section');
  return {
    items: sections.reduce((total, part) => total + part.items.filter((entry) => entry.cut).length, 0),
    details: sections.reduce(
      (total, part) => total + part.items.filter((entry) => !entry.cut && entry.detailCut).length,
      0,
    ),
  };
}

function renderParts(parts: CommentPart[]): string {
  const leftOut = parts.reduce((total, part) => total + (part.kind === 'cut-note' ? (part.leftOut ?? 0) : 0), 0);
  const counts = cutCounts(parts);
  const cutItems = counts.items + leftOut;
  const cutDetails = counts.details;
  const lines: string[] = [];
  for (const part of parts) {
    if (part.kind === 'fixed') {
      lines.push(...part.lines);
      continue;
    }
    if (part.kind === 'cut-note') {
      if (cutItems > 0 || cutDetails > 0) {
        lines.push('', cutNote(cutItems, cutDetails));
      }
      continue;
    }
    lines.push(...part.before);
    for (const entry of part.items) {
      if (!entry.cut) {
        lines.push(...entry.head, ...(entry.detailCut ? [] : entry.detail));
        if (entry.review) lines.push(...entry.review.lines);
      }
    }
    lines.push(...part.close);
    const cutItemsHere = part.items.filter((entry) => entry.cut);
    const cut = cutItemsHere.length;
    if (cut > 0) {
      lines.push(cutLine(cut, cutItemsHere.filter((entry) => entry.tier === 'gating').length, part.noun));
    }
    lines.push(...(typeof part.after === 'function' ? part.after(cut) : part.after));
  }
  return lines.join('\n');
}

// The cut steps in order: for each tier in `order` (CUT_ORDER unless a caller names a shorter one),
// from the end of the comment back, an item loses its detail or goes whole. Each call makes the
// next step and returns the UTF-8 bytes it removed, or null when nothing is left to cut. The order
// is worked out once, so cutting a long comment is linear in its items.
function cutter(parts: CommentPart[], order: readonly CutTier[]): () => number | null {
  const items = parts.flatMap((part) => (part.kind === 'section' ? part.items : []));
  const steps: Array<{ entry: CommentItem; detailOnly: boolean }> = [];
  for (const tier of order) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const entry = items[index]!;
      if (entry.detailTier === tier && entry.detail.length > 0) {
        steps.push({ entry, detailOnly: true });
      }
      if (entry.tier === tier) {
        steps.push({ entry, detailOnly: false });
      }
    }
  }
  const size = (lines: string[]): number => lines.reduce((total, line) => total + utf8Length(line) + 1, 0);
  let next = 0;
  return () => {
    while (next < steps.length) {
      const { entry, detailOnly } = steps[next]!;
      next += 1;
      if (entry.cut) {
        continue;
      }
      if (detailOnly) {
        entry.detailCut = true;
        return size(entry.detail);
      }
      entry.cut = true;
      return size(entry.head) + (entry.detailCut ? 0 : size(entry.detail));
    }
    return null;
  };
}

// The lines the cut adds back: one note under the verdict and one count line per section. Each is
// fixed wording around whole numbers, so this is an upper bound on what they can cost.
const CUT_LINES_RESERVE = 600;
const CUT_LINE_RESERVE = 140;

/**
 * Renders the parts within `limit` (COMMENT_BODY_LIMIT for the posted comment), counted with the
 * newline the CLI writes after the body. A body that fits is returned exactly as it was assembled.
 *
 * A first pass works on line lengths, so a comment with thousands of items is not rendered once
 * per cut, and reserves room for the lines the cut adds. A second pass renders and checks the
 * real body, and cuts further while it is over. With a shorter `order`, the cut stops after its
 * last tier, and the body can then still be over the limit.
 */
function renderWithinLimit(parts: CommentPart[], limit: number, order: readonly CutTier[] = CUT_ORDER): string {
  const fits = (text: string): boolean => utf8Length(text) + 1 <= limit;
  const whole = renderParts(parts);
  if (fits(whole)) {
    return whole;
  }
  const cutOne = cutter(parts, order);
  const sections = parts.filter((part) => part.kind === 'section').length;
  let estimate = utf8Length(whole) + 1 + CUT_LINES_RESERVE + sections * CUT_LINE_RESERVE;
  while (estimate > limit) {
    const removed = cutOne();
    if (removed === null) {
      break;
    }
    estimate -= removed;
  }
  let body = renderParts(parts);
  while (!fits(body) && cutOne() !== null) {
    body = renderParts(parts);
  }
  return body;
}

// ---- sections ----

// The known section holds two statuses, carried and waived, so each of its items names its own
// status beside the severity, in the one span the collapsed headline uses. The other sections hold
// one status each, which the heading already names.
function formatFinding(finding: Finding, withStatus: boolean): string[] {
  const rule = boundField(neutralize(finding.rule), 'rule');
  const layer = boundField(neutralize(finding.layer), 'word');
  const screenId = boundField(neutralize(finding.screenId), 'screenId');
  const severity = boundField(neutralize(finding.severity), 'word');
  const label = withStatus ? `${boundField(neutralize(finding.status), 'word')} ${severity}` : severity;
  return listItem(
    '-',
    `${OPEN_BRACKET}${inlineCode(label)}${CLOSE_BRACKET} ${inlineCode(screenId)} - ${inlineCode(`${layer}/${rule}`)}`,
    framedMarkdownLines(findingPieces(finding)),
  );
}

function withReview(entry: CommentItem, finding: Finding, owners: Finding[] = [finding]): CommentItem {
  const pieces = needsReviewPieces(finding, owners).map((piece) => ({ ...piece, value: stripSelectorSecrets(piece.value) }));
  if (pieces.length > 0) {
    entry.review = { lines: framedMarkdownLines(pieces).map((line) => '  ' + line), count: reviewCount(owners) };
  }
  return entry;
}

// A finding as an item. A gating finding keeps its first line until the very last tier; its frame
// goes earlier. Any other finding goes whole at its lane's tier.
function findingItem(finding: Finding, withStatus: boolean, tier: CutTier): CommentItem {
  const lines = formatFinding(finding, withStatus);
  return withReview(isBlockingBarrier(finding) ? itemFrom(lines, 'gating', 'gating-detail') : itemFrom(lines, tier), finding);
}

function renderFindingGroup(
  title: string,
  findings: Finding[],
  tier: CutTier,
  withStatus = false,
): CommentSection {
  if (findings.length === 0) {
    return section([`### ${title}`], [], ['- none'], FINDINGS);
  }
  return section(
    [`### ${title}`],
    findings.map((finding) => findingItem(finding, withStatus, tier)),
    [],
    FINDINGS,
  );
}

// The new findings usabl could not decide. A failing finding can carry more such checks in its own
// item above, so this section points to them rather than reading as if there were none.
function renderNewChecks(deterministicNew: Finding[], failures: CommentSection, carried: number): CommentSection {
  const group = renderFindingGroup(
    'New checks that need a person to review',
    deterministicNew.filter((finding) => finding.confidence === 'unverified'),
    'recorded',
  );
  if (carried === 0) {
    return group;
  }
  group.after = () => {
    const shown = failures.items.filter((entry) => entry.review).length;
    const checks = carried === 1 ? '1 check' : `${wholeNumber(carried)} checks`;
    const count = shown === carried ? checks : `${wholeNumber(shown)} of ${checks}`;
    const notice = shown === 0
      ? `New failures carry ${checks} for review.`
      : `${count} ${shown === 1 ? 'is' : 'are'} listed above with the failing elements.`;
    return [`- ${notice} See \`usabl check --json\` for the full list.`];
  };
  return group;
}

// Remove optional review frames before the normal cut order. The reserve for
// section cut notices does not apply here. No finding or gap has been cut.
function fitReviews(parts: CommentPart[], checks: CommentSection | null, total: number, notice: string[], limit: number): void {
  if (total === 0) return;
  const entries = parts.flatMap((part) => part.kind === 'section' ? part.items.filter((entry) => entry.review) : []);
  // Count checks on owners outside the group limit as well as whole frames removed below.
  let omitted = total - entries.reduce((sum, entry) => sum + entry.review!.count, 0);
  if (omitted > 0) notice[0] = reviewOmission(omitted);
  const excess = () => utf8Length(renderParts(parts)) + 1 - limit;
  let over = excess();
  for (const entry of entries.reverse()) {
    if (over <= 0) return;
    over -= utf8LinesSize(entry.review!.lines);
    omitted += entry.review!.count;
    notice[0] = reviewOmission(omitted);
    delete entry.review;
    // The notice changes length when the number shown changes.
    if (over <= 0) over = excess();
  }
  if (checks && over > 0 && checks.items.length === 0) {
    // Use the space of the empty section before cutting any finding or gap.
    const count = omitted === 1 ? '1 check' : `${wholeNumber(omitted)} checks`;
    checks.before = [`${count} for review omitted. \`usabl check --json\``];
    checks.after = [];
    notice.length = 0;
  }
}

// The advisory section. Each advisory finding is an item cut at the advisory tier. The note goes
// with the first of them, so it is cut with the last one to go and never shows alone. When some
// are cut, the section's count line says how many, and the note under the verdict counts them with
// every other item left out. With no advisory finding, the section is the plain "none" section, as
// for any other empty group.
function renderAdvisorySection(findings: Finding[]): CommentSection {
  if (findings.length === 0) {
    return renderFindingGroup(ADVISORY_HEADING, [], 'advisory');
  }
  const note = ['', `_${ADVISORY_NOTE}_`, ''];
  return section(
    [`### ${ADVISORY_HEADING}`],
    findings.map((finding, index) =>
      withReview(item([...(index === 0 ? note : []), ...formatFinding(finding, false)], [], 'advisory'), finding),
    ),
    [],
    FINDINGS,
  );
}

// The parts with the advisory section left out whole, with the blank line before it.
function withoutSection(parts: CommentPart[], advisory: CommentSection): CommentPart[] {
  const at = parts.indexOf(advisory);
  const before = parts[at - 1];
  const dropBlank =
    before !== undefined && before.kind === 'fixed' && before.lines.length === 1 && before.lines[0] === '';
  return parts.filter((part, index) => index !== at && !(dropBlank && index === at - 1));
}

function utf8LinesSize(lines: string[]): number {
  return lines.reduce((total, line) => total + utf8Length(line) + 1, 0);
}

// Puts back every item the cut removed from these parts, and every detail.
function clearCuts(parts: CommentPart[]): void {
  for (const part of parts) {
    if (part.kind === 'section') {
      for (const entry of part.items) {
        entry.cut = false;
        entry.detailCut = false;
      }
    }
  }
}

/**
 * The advisory section in the room the rest of the comment leaves, with the rest as it stands: as
 * many advisory findings from the front as fit, with the note before them and a line that counts
 * the rest, or the heading and that line alone when none fits. Null when not even those two lines
 * fit. When the cut already removed something outside the section, the note under the verdict
 * counts the advisory findings left out with every other item. When it removed nothing, that note
 * is not printed.
 */
function fillAdvisory(parts: CommentPart[], advisory: CommentSection, limit: number): string | null {
  const rest = cutCounts(parts.filter((part) => part !== advisory));
  const restCut = rest.items > 0 || rest.details > 0;
  const total = advisory.items.length;
  const withLines = (lines: string[], leftOut: number): CommentPart[] =>
    parts.map((part) => {
      if (part === advisory) {
        return fixed([...advisory.before, ...lines]);
      }
      return part.kind === 'cut-note' && restCut ? { kind: 'cut-note', leftOut } : part;
    });
  const linesFor = (shown: number): string[] => [
    ...advisory.items.slice(0, shown).flatMap((entry) => [...entry.head, ...entry.detail]),
    ...(shown === total ? [] : [cutLine(total - shown, 0, FINDINGS)]),
  ];
  // Lines below the heading cost exactly their bytes and a newline each, so the size of every
  // candidate follows from the size of the comment with the heading alone. When the rest was cut,
  // the note under the verdict is there for every candidate, and only its count changes.
  const base = utf8Length(renderParts(withLines([], 0))) + 1;
  const noteSize = (leftOut: number): number =>
    restCut ? utf8Length(cutNote(rest.items + leftOut, rest.details)) : 0;
  const before: number[] = [0];
  advisory.items.forEach((entry, index) => {
    before.push(before[index]! + utf8LinesSize(entry.head) + utf8LinesSize(entry.detail));
  });
  const sizeOf = (shown: number): number =>
    base +
    before[shown]! +
    (shown === total ? 0 : utf8LinesSize([cutLine(total - shown, 0, FINDINGS)])) +
    noteSize(total - shown) -
    noteSize(0);
  for (let shown = total; shown >= 0; shown -= 1) {
    if (sizeOf(shown) <= limit) {
      // A guard: the size above is exact, but the limit must hold even if it were not.
      const body = renderParts(withLines(linesFor(shown), total - shown));
      if (utf8Length(body) + 1 <= limit) {
        return body;
      }
    }
  }
  return null;
}

/**
 * Renders a comment that holds advisory findings within `limit`.
 *
 * usabl never blocks on an advisory finding, so one must never cost a blocking finding or its
 * frame any room. There are three cases.
 *
 *   - Near the bound: the rest of the comment fits as it is. The items outside the advisory
 *     section are cut as they were before advisory findings carried a note: announcements, notes,
 *     and excluded files, in NEAR_BOUND_ORDER, as many as went then. The cut never goes on to
 *     recorded debt or anything above it, and when those cuts cannot bring the comment under the
 *     limit, nothing outside the section is cut. The advisory section, note and all, then takes
 *     the room that is left, exactly: as many advisory findings from the front as fit, with the
 *     note before them and a line that counts the rest. When none fits, the section is its heading
 *     and that line. When something outside the section was cut, the note under the verdict counts
 *     the advisory findings left out with every other item. When nothing was, that note is not
 *     printed, and when even the heading and the count line do not fit, the section is left out
 *     whole.
 *   - The rest does not fit as it is. Every advisory finding is left out, as the first tier of the
 *     cut, and the cut goes on through the other tiers in order, as for any comment. The advisory
 *     section is then its heading and the line that counts them, and the note under the verdict
 *     counts them with every other item left out. The cut reaches each later tier at the same point
 *     as it would with advisory findings cut after announcements, notes, and excluded files.
 *   - The last resort, for a limit so small that the comment is over it even with everything cut:
 *     the section is left out whole, and the note under the verdict still counts its findings.
 *
 * The advisory heading never shows alone.
 */
function renderWithAdvisory(
  parts: CommentPart[],
  advisory: CommentSection,
  findings: Finding[],
  limit: number,
): string {
  const fits = (text: string): boolean => utf8Length(text) + 1 <= limit;
  const whole = renderParts(parts);
  if (fits(whole)) {
    return whole;
  }
  const rest = withoutSection(parts, advisory);
  const restOnly = renderParts(rest);
  if (fits(restOnly)) {
    // The cut is decided on the comment with advisory findings listed as they were before they
    // carried a note, so below recorded debt it removes what it removed then. The items outside
    // the advisory section are shared, so the cut it decides holds for the comment printed below.
    const plain = renderFindingGroup(ADVISORY_HEADING, findings, 'advisory');
    const asBefore = parts.map((part) => (part === advisory ? plain : part));
    if (!fits(renderWithinLimit(asBefore, limit, NEAR_BOUND_ORDER))) {
      clearCuts(rest);
    }
    return fillAdvisory(parts, advisory, limit) ?? restOnly;
  }
  const fitted = renderWithinLimit(parts, limit);
  if (fits(fitted)) {
    return fitted;
  }
  clearCuts(rest);
  return renderWithinLimit(
    rest.map((part) => (part.kind === 'cut-note' ? { kind: 'cut-note', leftOut: advisory.items.length } : part)),
    limit,
  );
}

// The headline is built from the group's fields rather than from one formatted string, so every
// field the Result carried can be sealed on its own: the screen id, which the router fallback
// derives from a route literal in the application, and the status, severity, layer, and rule,
// which arrive as whatever the document handed to `usabl comment` said. The brackets and the
// count are the only prose left on the line. The status and the severity share one span, so the
// line keeps the shape it had when it was one escaped string.
function formatCollapsedFinding(group: CollapsedFindingGroup): string[] {
  const finding = group.representative;
  const rule = boundField(neutralize(finding.rule), 'rule');
  const layer = boundField(neutralize(finding.layer), 'word');
  const screenId = boundField(neutralize(finding.screenId), 'screenId');
  const severity = boundField(neutralize(finding.severity), 'word');
  const status = boundField(neutralize(group.status), 'word');
  const count = formatCollapsedGroupCount(group);
  // A blocking group of findings usabl could not decide gets engine words before the sealed
  // fields, as the Stop hook labels it. A group holds one confidence, so the words hold for every
  // finding in it, and a failing group on the same rule reads apart from it.
  const label =
    isBlockingBarrier(finding) && finding.confidence === 'unverified' ? 'check undecided, needs a person to review: ' : '';
  const headline = `${label}${OPEN_BRACKET}${inlineCode(`${status} ${severity}`)}${CLOSE_BRACKET} ${inlineCode(screenId)}/${inlineCode(`${layer}/${rule}`)}${count}`;
  // The headline names the screen id, layer, rule, and severity, so the frame follows it directly.
  // A second line naming the same four values only repeated them. The frame lines are
  // continuations of the item, not a nested item, so they render inside this item.
  return listItem('-', headline, framedMarkdownLines(findingPieces(finding, group.others)));
}

function renderCollapsedFindings(findings: Finding[], config?: UsablConfig): CommentSection | null {
  // The collapsed list holds new findings and recorded debt. Only the findings the gate blocks on
  // are called gating, so the hint says "gating" only when every finding in it gates, and
  // otherwise names the deterministic total and then how many of them gate.
  const gatingCount = findings.filter(isBlockingBarrier).length;
  const recordedCount = findings.length - gatingCount;
  const noun = recordedCount === 0 ? 'gating findings' : 'deterministic findings';
  const view = applyNoiseBudget(findings, resolveNoiseBudgetDefault(config), noun);
  // Render the collapsed view whenever the shown groups do not map one to one to findings, whether
  // that is from grouping repeated rules or from the budget hiding groups. Checking only collapsed
  // dropped the grouped-but-not-truncated case back to a raw, hint-less list.
  if (!view.grouped && !view.collapsed) {
    return null;
  }
  return section(
    ['### Findings (collapsed by rule)'],
    view.groups.map((group) => {
      const lines = formatCollapsedFinding(group);
      const entry = isBlockingBarrier(group.representative)
        ? itemFrom(lines, 'gating', 'gating-detail')
        : itemFrom(lines, 'recorded');
      return withReview(entry, group.representative, group.reviewOwners);
    }),
    // The hint counts the rule groups shown. When the size bound cut some, it is worked out again
    // from the groups still shown, so it never says more are shown than the comment holds.
    (cut) => [
      '',
      `_${
        cut === 0
          ? (view.showAllHint ?? '')
          : formatShowAllHint(
              {
                totalFindingCount: view.totalCount,
                shownGroupCount: view.groups.length - cut,
                totalGroupCount: view.totalGroupCount,
              },
              noun,
            )
      }_`,
      ...(recordedCount === 0
        ? []
        : [
            '',
            `_Of these, ${wholeNumber(gatingCount)} gate this run and ${wholeNumber(recordedCount)} are recorded debt that does not block it._`,
          ]),
    ],
    { one: 'rule group', many: 'rule groups' },
  );
}

// The floored barriers this run did not see on a screen it cannot show rendered, one notice per
// screen. Printed only when there is one, because the notice is about debt and a "none" under a
// heading nobody needs would teach readers to skip it. The sentence names a screen id, which can
// come from a route literal in the application, so it is framed with the other untrusted text.
// All notices share one frame. Each notice is one line in it, so the size bound can cut notices
// one at a time, and the frame closes before the line that counts what was cut.
function renderFloorUnconfirmed(result: Result): CommentSection | null {
  const screens = Array.isArray(result.floorUnconfirmed) ? result.floorUnconfirmed : [];
  if (screens.length === 0) {
    return null;
  }
  return section(
    ['### Recorded accessibility barriers not seen', UNTRUSTED_FRAME_START],
    screens.map((entry) =>
      item([framedLine({ label: 'notice', value: unconfirmedNotice(entry), cap: 'notice' })], [], 'floor-notice'),
    ),
    [''],
    { one: 'notice', many: 'notices' },
    [UNTRUSTED_FRAME_END],
  );
}

// Overdue accessibility debt on the screens this change touches, which blocks it, one framed line
// per screen and rule, then what to do. Printed only when the overdue debt policy found some. The
// screen id and rule are values the Result carried, so they sit inside the untrusted frame; the
// counts, dates, and next step are this file's own words. Overdue debt elsewhere is one warning
// line, printed by renderOverdueWarning.
function renderOverdueBlocking(result: Result): CommentSection | null {
  const overdue = result.overdueDebt;
  if (overdue === undefined || !Array.isArray(overdue.blocking) || overdue.blocking.length === 0) {
    return null;
  }
  return section(
    ['### Overdue accessibility debt', escapeMarkdown('This change touches screens with overdue accessibility debt, so it is blocked.'), UNTRUSTED_FRAME_START],
    overdue.blocking.map((entry) => {
      const { screen, rule } = overdueLabels(entry);
      // Keep the cause of the block with the gating findings.
      return item([framedLine({ label: 'overdue', value: `${screen}, ${rule}: ${overdueFacts(entry)}`, cap: 'notice' })], [], 'gating');
    }),
    ['', escapeMarkdown(overdueNextStep(overdue.blocking)), ''],
    { one: 'overdue line', many: 'overdue lines' },
    [UNTRUSTED_FRAME_END],
  );
}

function renderOverdueWarning(result: Result): string[] {
  const warning = overdueWarningSentence(result.overdueDebt);
  return warning === null ? [] : [escapeMarkdown(warning), ''];
}

// What this change did to the accepted debt, and whether automatic tracking is on. Printed only
// when the floor holds debt or the change fixed some, because a line about no debt is noise. The
// sentences are this file's own prose and are escaped; the detail of an unreadable history is a
// value the Result carried, so it is written as a code span.
function renderDebt(result: Result): string[] {
  const debt: unknown = result.debt;
  if (typeof debt !== 'object' || debt === null) {
    return [];
  }
  const status = result.debt!;
  const line = debtSentence(status, 'This PR');
  const off = trackingOffSentence(status);
  if (line === null && off === null) {
    return [];
  }
  const detail =
    off !== null && typeof status.off?.detail === 'string'
      ? [`- detail: ${inlineCode(boundField(status.off.detail, 'gapReason'))}`]
      : [];
  return [
    '### Accessibility debt',
    ...(line === null ? [] : [escapeMarkdown(line)]),
    ...(off === null ? [] : ['', escapeMarkdown(off), ...detail]),
    '',
  ];
}

// The key a gap is counted under for the per-state cap. A state usabl does not recognize is
// counted under one fixed label and never under the text that arrived, the way the shared gap
// disclosure counts it.
const GAP_STATES: ReadonlySet<string> = new Set(['capability-denied', 'skipped', 'not-covered', 'unresolved']);
function gapStateKey(state: unknown): string {
  return typeof state === 'string' && GAP_STATES.has(state) ? state : UNRECOGNIZED_GAP_STATE;
}

function renderCoverageGaps(result: Result): CommentSection {
  if (!Array.isArray(result.coverage.gaps)) {
    return section(['### Coverage gaps', NOT_A_LIST], [], [], GAPS);
  }
  if (result.coverage.gaps.length === 0) {
    return section(['### Coverage gaps', '- none'], [], [], GAPS);
  }
  // At most GAPS_PER_STATE_CAP gaps of each state are named, in the order they arrived. The rest
  // of each state are counted on one line, so a change that touches hundreds of files no screen
  // owns names twenty of them and counts the others.
  const shownPerState = new Map<string, number>();
  const items: CommentItem[] = [];
  for (const gap of result.coverage.gaps) {
    const key = gapStateKey(gap.state);
    const shown = shownPerState.get(key) ?? 0;
    shownPerState.set(key, shown + 1);
    if (shown >= GAPS_PER_STATE_CAP) {
      continue;
    }
    // A gap ref can be a page URL, and a reason can carry a browser or provider exception, both
    // page- or tool-derived, so they are sealed as untrusted for the model reading this comment
    // and spanned so a URL in the ref cannot become a link the page chose. The state is an
    // engine enum and stays as the plain label.
    const framed = framedMarkdownLines([
      { label: 'ref', value: gap.ref, cap: 'gapRef' },
      { label: 'reason', value: gap.reason, cap: 'gapReason' },
    ]);
    // A state is an engine enum and no page can choose one, but `Result` is exported and a
    // caller can compose one outside the engine, so the label is any string at runtime. It
    // costs one code span to keep that out of the renderer's and the filters' reach.
    const lines = listItem('-', `(${inlineCode(carriedWord(gap.state, 'word'))})`, framed);
    // The first gap of each state is never cut, so every state present stays named.
    items.push(item(lines, [], shown === 0 ? NEVER_CUT : 'gap'));
  }
  const over = [...shownPerState.entries()]
    .filter(([, count]) => count > GAPS_PER_STATE_CAP)
    .map(([key, count]) => `- ${wholeNumber(count - GAPS_PER_STATE_CAP)} more ${inlineCode(key)} gaps are not shown.`);
  return section(
    ['### Coverage gaps'],
    items,
    over.length === 0 ? [] : [...over, `_${FULL_RESULT_POINTER}_`],
    GAPS,
  );
}

// The notes providers disclosed about screens, after the coverage gaps and under their own heading,
// so no reader takes one for a gap. A note never changes the verdict. The section is left out when
// no screen has a note. The ref and reason are framed like a gap's: engine words, but a caller can
// compose a Result outside the engine.
function renderNotes(result: Result): CommentSection | null {
  const notes = screenNotes(result);
  if (notes.length === 0) {
    return null;
  }
  return section(
    [
      '',
      '### Disclosed, does not block',
      '_What a check did not read on a screen. These are not coverage gaps and do not change the verdict._',
    ],
    notes.map((note) =>
      item(
        listItem(
          '-',
          `(${inlineCode(carriedWord(note.screenId, 'screenId'))})`,
          framedMarkdownLines([
            { label: 'ref', value: note.ref, cap: 'gapRef' },
            { label: 'reason', value: note.reason, cap: 'gapReason' },
          ]),
        ),
        [],
        'note',
      ),
    ),
    [],
    { one: 'note', many: 'notes' },
  );
}

function excludedCount(result: Result): number {
  return listFileNotes(result.coverage.excludedFiles).count;
}

// The sentence under an idle verdict that excluded files, so the run does not read as plain
// nothing to check. The count is checked to be a whole number.
function leftOutSentence(count: number): string {
  const files = count === 1 ? 'file' : 'files';
  const they = count === 1 ? 'It is' : 'They are';
  return (
    `usabl left out ${wholeNumber(count)} changed ${files} on purpose. ${they} listed below with why. ` +
    'If a screen renders one, this run did not check it: follow its reason, then run usabl again.'
  );
}

// The changed files the planner left out on purpose, in the form the terminal prints: files that
// share a reason are grouped, the reason is printed once, and at most twenty files are named, with
// a count of the rest. A file name comes from the repository and a Result can be composed outside
// the engine, so every name and reason is framed and spanned. A group is one item, cut at the
// excluded tier, so near the size bound the list goes before any gap and before any finding
// that is not advisory. Advisory findings can go first: when the rest does not fit without them,
// and when the room left after main's cut is too small for them and their note.
function renderExcludedFiles(result: Result): CommentSection | null {
  const { count, groups, hidden } = listFileNotes(result.coverage.excludedFiles);
  if (count === 0) {
    return null;
  }
  return section(
    [
      '',
      '### Excluded files, not checked',
      '_Changed files usabl left out on purpose. They are not coverage gaps and do not change the verdict._',
      UNTRUSTED_FRAME_START,
    ],
    groups.map((group) =>
      item(
        [
          ...group.refs.map((ref) => framedLine({ label: 'file', value: ref, cap: 'gapRef' })),
          framedLine({ label: 'why', value: group.reason, cap: 'gapReason' }),
        ],
        [],
        'excluded',
      ),
    ),
    hidden > 0
      ? [
          // This counts files past the list of twenty. The line above it, when the size bound cut
          // groups, counts groups, so each line says what it counts.
          `- ${wholeNumber(hidden)} more excluded ${hidden === 1 ? 'file is' : 'files are'} not named here, because the list names at most 20 files.`,
          `_${FULL_RESULT_POINTER}_`,
        ]
      : [],
    { one: 'group of excluded files', many: 'groups of excluded files' },
    [UNTRUSTED_FRAME_END],
  );
}

// The caller scrubs and frames both the recorded text and the fallback path.
function keyboardStopPiece(stop: TranscriptStop): FramedPiece {
  const tree: string[] = [];
  const updates: string[] = [];
  for (const { kind, text } of stop.announcement) {
    if (!text?.trim()) continue;
    if (kind === 'live') updates.push(`[live region] ${text}`);
    else tree.push(text);
  }
  const pieces = [...tree, ...updates];
  return pieces.length > 0
    ? { label: 'observed', value: pieces.join(', '), cap: 'announcement' }
    : { label: 'element path', value: stripSelectorSecrets(stop.elementPath), cap: 'announcement' };
}

// One item per screen: its heading and its stops. The size bound cuts a screen whole.
function renderKeyboardStops(result: Result): CommentSection {
  const before = [
    '### Keyboard stops (current run)',
    "_Data from Chromium's accessibility tree and live region updates. No screen reader ran. No comparison with the base run._",
  ];
  const items: CommentItem[] = [];

  // Both lists are taken as lists only when they really are lists. The document supplies them,
  // and this section is where a length becomes a printed number and an index would become a list
  // marker. A list that is not a list contributes nothing rather than throwing part way through
  // an already assembled document.
  const screens = Array.isArray(result.screens) ? result.screens : [];
  for (const screen of screens) {
    const heading = `#### ${inlineCode(carriedWord(screen.screenId, 'screenId'))}`;
    if (!Array.isArray(screen.stops)) {
      items.push(item([heading, NOT_A_LIST], [], 'announcement'));
      continue;
    }
    const stops = screen.stops;
    if (stops.length === 0) {
      continue;
    }
    const lines = [heading];
    const capped = stops.slice(0, STOP_CAP);
    capped.forEach((stop, position) => {
      // The marker counts the stops this list prints and is never built from the stop's own
      // index. An index is carried by the Result, and text where a marker belongs is not a
      // marker: the line would leave the list and render as a paragraph beginning with whatever
      // the Result said, which is the one thing a code span cannot be used to stop, since a
      // marker has to be literal digits to work at all. Stops are printed in the order they
      // arrived, so the position says the same thing about any Result the engine wrote.
      //
      // The frame opens on the marker's line. A bare "1." renders as an empty item, and the
      // frame under it, indented two columns where "1. " needs three, would leave the list.
      const [first, ...rest] = framedMarkdownLines([keyboardStopPiece(stop)]);
      lines.push(...listItem(`${position + 1}.`, first!, rest));
    });
    if (stops.length > STOP_CAP) {
      // Both numbers are real: the cap is this file's own constant, and the total is the length
      // of a list this function proved was a list.
      lines.push(`- showing first ${wholeNumber(STOP_CAP)} of ${wholeNumber(stops.length)} stops`);
    }
    items.push(item(lines, [], 'announcement'));
  }

  return section(before, items, items.length === 0 ? ['- none'] : [], { one: 'screen', many: 'screens' });
}

/** The failing and unconfirmed breakdown behind the new count, omitted when nothing is new. */
function newSplit(summary: ConformanceSummary): string {
  if (!Number.isInteger(summary.deterministic.new) || summary.deterministic.new <= 0) {
    return '';
  }
  return ` (${wholeNumber(summary.deterministic.newFailing)} failing, ${wholeNumber(summary.deterministic.newUnconfirmed)} unconfirmed)`;
}

export function projectPrComment(result: Result, config?: UsablConfig): string {
  return projectPrCommentWithin(result, config, COMMENT_BODY_LIMIT);
}

/**
 * The comment cut to another bound. Only tests call it, to walk the cut order step by step on a
 * small Result. The posted comment always uses COMMENT_BODY_LIMIT, through projectPrComment.
 */
export function projectPrCommentWithin(result: Result, config: UsablConfig | undefined, limit: number): string {
  // Scrub first because PR comments are public egress for page-derived text, and for the query
  // and the fragment of a configured screen url.
  const safe = scrubPublishedResult(result);
  if (safe.verdict === null) {
    // Every value here is cut to its cap, so this body is a few hundred characters long, plus the
    // excluded files of an idle run, which are bounded the same way.
    return renderNoVerdict(safe, limit);
  }
  const deterministicNew = safe.findings.filter(
    (finding) => finding.evidenceClass === 'deterministic' && finding.status === 'new',
  );
  // Recorded debt is what the gate already accepted: carried against the evidence floor, or
  // waived. Both are listed, the way the terminal and the overlay list them. A waived finding was
  // once in no lane at all, because the lanes were new, carried, and advisory, so it vanished
  // from this comment while the other surfaces showed it. Fixed findings are not listed here, as
  // they are not in the terminal report, because this run did not observe them. The overlay does
  // list them, and this comment counts them on the conformance summary's deterministic line.
  const deterministicRecorded = safe.findings.filter(
    (finding) =>
      finding.evidenceClass === 'deterministic' &&
      (finding.status === 'carried' || finding.status === 'waived'),
  );
  const advisory = safe.findings.filter(isAdvisoryFinding);
  // Collapse only the deterministic lane. Advisory findings never gate, so they keep their own
  // labeled section and are never mixed into the collapsed barrier list. Each collapsed group
  // names its status, so recorded debt in it still reads as recorded.
  const deterministic = [...deterministicNew, ...deterministicRecorded];
  const collapsedGating = renderCollapsedFindings(deterministic, config);
  const blank = fixed(['']);
  const advisorySection = renderAdvisorySection(advisory);
  const findingSections: CommentPart[] = [];
  let checks: CommentSection | null = null;
  const reviewNotice: string[] = [];
  if (collapsedGating) {
    findingSections.push(collapsedGating, blank, advisorySection);
  } else {
    const failures = renderFindingGroup(
      'New accessibility barriers',
      deterministicNew.filter((finding) => finding.confidence === 'fail'),
      'recorded',
    );
    checks = renderNewChecks(deterministicNew, failures, reviewCount(deterministicNew));
    findingSections.push(
      failures, blank, checks, blank,
      renderFindingGroup('Known (recorded debt)', deterministicRecorded, 'recorded', true),
      blank, advisorySection,
    );
  }
  const optional = (part: CommentSection | null): CommentPart[] => (part === null ? [] : [part]);

  // Every section is printed for a real verdict, "none" included: under a real verdict an empty
  // section is a fact about the run, where under no verdict it would read as a clean one.
  const report = safe.verdict === 'approval_required' && safe.accessibilityVerdict === 'verified'
    ? reportText(safe)
    : describeVerdict(safe).report;
  const manual = report ? [
    '', '### ' + report.heading,
    ...(report.screens.length ? [UNTRUSTED_FRAME_START,
      ...report.screens.map(line => 'Screen: ' + inlineCode(line)), UNTRUSTED_FRAME_END, ''] : []),
    ...report.checks.map(line => '- ' + line),
    '', '[How to check by hand](' + report.guide + ')',
  ] : [];
  const parts: CommentPart[] = [
    fixed([
      COMMENT_MARKER,
      ...(report?.headline
        ? ['## usabl report: ' + report.headline + (hasKnownLimits(safe) ? ' (with known limits)' : ''), '', ...report.details, ...manual]
        : [projectHeadline(safe.verdict, hasKnownLimits(safe), approvalReasons(safe).requirementsUnloaded)]),
      ...renderAccessibilitySplit(safe),
      ...additionalScreenNotice(safe.coverage),
      ...renderJudge(safe),
    ]),
    { kind: 'cut-note' },
    fixed(['', ...renderReceipt(safe), '', ...renderConformance(safe), '', ...renderDebt(safe), ...renderOverdueWarning(safe)]),
    ...optional(renderOverdueBlocking(safe)),
    fixed(reviewNotice),
    ...findingSections,
    blank,
    ...optional(renderFloorUnconfirmed(safe)),
    renderCoverageGaps(safe),
    ...(!report?.headline && manual.length ? [fixed(manual)] : []),
    ...optional(renderNotes(safe)),
    ...optional(renderExcludedFiles(safe)),
    blank,
    renderKeyboardStops(safe),
  ];
  fitReviews(parts, checks, reviewCount(deterministic) + reviewCount(advisory), reviewNotice, limit);
  return advisory.length === 0
    ? renderWithinLimit(parts, limit)
    : renderWithAdvisory(parts, advisorySection, advisory, limit);
}
