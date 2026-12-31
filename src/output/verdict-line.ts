/**
 * The one verdict line every surface opens with.
 *
 * Reads a Result and names its state: a symbol, the verdict word, the exit code, and one plain
 * sentence saying what the state means for the change. Every surface that presents a verdict
 * starts from this unit so the terminal report, the stop hook, and the self-check cannot drift
 * apart on the words a reader sees first.
 *
 * This unit never mints a verdict. It reads `verdict` and `exitCode` as the gate wrote them.
 *
 * The symbol is decoration. The word and the exit code carry the meaning, so a reader who cannot
 * see the symbol, or a screen reader that names it oddly, loses nothing. No colour is used, so
 * no state depends on colour to be understood.
 */
import type { AccessibilityVerdict, Finding, Result, ScreenScan, SeenOnScreen } from '../contracts/index.js';
import { printedScreen, scrubString } from '../surfaces/scrub.js';
import { ownEntry, wholeNumberText } from './carried.js';
import { isBlockingBarrier } from './disclosure.js';
import { listFileNotes } from './file-notes.js';
import { hasKnownLimits } from './notes.js';

export interface VerdictLine {
  symbol: string;
  word: string;
  exitCode: number;
  meaning: string;
  // True for the states that carry no verdict: idle, a failed run, and a run that had something
  // to check and reached no verdict. All leave `verdict` null, and they are different facts, so
  // each is named on its own.
  noVerdict: boolean;
  // True when the run reached a verdict and a region the keyboard walk could not read was listed
  // as a known limit. The line then says "with known limits" after the exit code, so a reader
  // never takes the verdict for a check of the whole screen.
  knownLimits?: boolean;
  report?: ReportText;
}

const KNOWN_LIMITS_NOTE = 'with known limits';

/**
 * What a pass does not cover, printed by every report beside a verified verdict.
 *
 * usabl scans a screen as it loads. After a click or a key press it tests only narrow things: the
 * keyboard walk reads the controls Tab reaches, the PatternFly checks press menu toggles and dialog
 * triggers and test where focus goes, and a flow or a voice requirement tests what it was written
 * to test. None of them scans the content that opened. A Result does not record whether a flow ran,
 * so the words name every one of these and stay true when a run had none. The lines fit 80 columns
 * under the terminal report's indent.
 */
export const LOADED_ONLY_LINES: readonly string[] = [
  'usabl checked the screens as they loaded. It did not check what appears only',
  'after a click or key press, except what a flow, a voice requirement, or its',
  'own keyboard, menu, and dialog checks test.',
];
export const LOADED_ONLY = LOADED_ONLY_LINES.join(' ');

const GUIDE = 'https://usabl-dev.github.io/usabl/manual-checks.html';
const RUN_CHECKS = [
  'Tab to every control. Look for visible focus. Try Enter and Space on buttons.',
  'Zoom to 400%. Check text reflow and reach. Test target size and spacing.',
  LOADED_ONLY + ' Open the rest and check it.',
  'Check headings, link purpose and alt text. Match names to visible labels.',
];

function count(n: number, noun: string): string {
  return n + ' ' + noun + (n === 1 ? '' : 's');
}

type ObservedScreen = ScreenScan & { seenOnScreen: SeenOnScreen };

// A caller can also supply a Result directly, without going through the document reader.
function observedScreen(screen: ScreenScan): screen is ObservedScreen {
  const seen = screen?.seenOnScreen;
  return !!seen && Array.isArray(screen.gaps) && screen.gaps.length === 0 && [
    seen.forms, seen.dialogs, seen.expandables, seen.pictures, seen.media,
    seen.tables, seen.tabStops, seen.width, seen.height,
  ].every(value => Number.isSafeInteger(value) && value >= 0);
}

function screenHint(screen: ObservedScreen): string {
  const seen = screen.seenOnScreen;
  const hints = [count(seen.tabStops, 'Tab stop') + '.'];
  if (seen.forms) hints.push(count(seen.forms, 'form') + '. Submit the form empty and read the errors. Check that labels stay visible.');
  if (seen.dialogs) hints.push(count(seen.dialogs, 'dialog') + '. Open and close each. Check where focus goes.');
  if (seen.expandables) hints.push(count(seen.expandables, 'expandable control') + '. Check that expanded states match what opens.');
  if (seen.pictures) hints.push(count(seen.pictures, 'picture') + ' with text. Check picture descriptions.');
  if (seen.media) hints.push(count(seen.media, 'audio or video player') + '. Check captions and transcripts.');
  if (seen.tables) hints.push(count(seen.tables, 'table') + '. Check table headers.');
  return printedScreen(scrubString(screen.screenId)) + ': ' + hints.join(' ');
}

// Screen ids are data. Keep them apart so each surface can frame or escape them.
export function manualChecks(screens: ScreenScan[], short: boolean) {
  const observed = screens.filter(observedScreen);
  const extra = observed.length - 10;
  const checks = short
    ? ['Check focus, reflow at 400% zoom, content after clicks, names and alt text.']
    : RUN_CHECKS;
  return {
    heading: 'Check by hand',
    screens: short ? [] : observed.slice(0, 10).map(screenHint),
    checks: !short && extra > 0 ? [extra + ' more screens. See usabl check --json.', ...checks] : checks,
    guide: GUIDE,
  };
}

type ManualChecks = ReturnType<typeof manualChecks>;
export interface ReportText extends ManualChecks {
  headline: string;
  details: string[];
}

type Viewport = { width: number; height: number };

function scope(viewports: (Viewport | undefined)[], version: unknown): string {
  const sizes = new Set(viewports.map(seen => {
    return seen && Number.isSafeInteger(seen.width) && seen.width >= 0 && Number.isSafeInteger(seen.height) && seen.height >= 0
      ? seen.width + ' × ' + seen.height : 'size not recorded';
  }));
  const size = sizes.size > 1 ? 'sizes vary or are missing' : [...sizes][0] ?? 'size not recorded';
  const axe = typeof version === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/u.test(version) ? version : 'version not recorded';
  return count(viewports.length, 'screen') + ' as loaded, ' + size + ', axe-core ' + axe + '.';
}

// The separate accessibility status on a run that still needs policy approval.
export const ACCESSIBILITY_CLEAR = 'NO BLOCKING ACCESSIBILITY BARRIERS';
const CLEAN = 'No new accessibility barriers found by automated checks.';

// A stored record lacks the individual findings. Do not infer a clean scan from it.
function passText(result: Result | null, screens: ScreenScan[], manual: ManualChecks): ReportText {
  if (!result) return { ...manual, headline: 'Stored run record', details: [] };
  const findings = (Array.isArray(result.findings) ? result.findings : []).filter(f => f?.evidenceClass === 'deterministic');
  const waived = findings.filter(f => f.status === 'waived' && f.confidence === 'fail').length;
  const carried = findings.filter(f => f.status === 'carried' && f.confidence === 'fail');
  const prior = findings.filter(f => f.status === 'carried' && f.confidence === 'unverified').length;
  const undecided = findings.filter(f => f.status === 'waived' && f.confidence === 'unverified').length;
  const critical = carried.filter(f => f.severity === 'critical').length;
  let headline = CLEAN;
  if (waived) {
    // The gate replaces both new and carried status with waived. Only an empty
    // accepted floor rules out carried debt. The record gives the first expiry.
    const noun = result.debt?.acceptedBarriers === 0 ? 'new accessibility barrier' : 'accessibility barrier';
    const expiry = result.receipt?.waiverExpiresAt;
    const date = typeof expiry === 'string' && /^\d{4}-\d\d-\d\dT/u.test(expiry) ? expiry.slice(0, 10) : null;
    const until = date ? (waived === 1 && result.receipt?.activeWaivers === 1
      ? ', accepted until ' : ', first waiver ends ') + date : ', accepted by waiver';
    headline = count(waived, noun) + ' found' + until + (waived === 1 ? '. It does not block.' : '. They do not block.');
  }
  const details: string[] = [];
  if (carried.length) details.push(count(carried.length, 'known accessibility barrier') +
    (carried.length === 1 ? ' remains' : ' remain') + (critical ? ', ' + critical + ' critical.' : '.'));
  if (prior) details.push(count(prior, 'check') + ' from before still ' + (prior === 1 ? 'needs' : 'need') + ' a person.');
  if (undecided) details.push(count(undecided, 'waived check') + ' still ' + (undecided === 1 ? 'needs' : 'need') + ' a person.');
  if (hasKnownLimits(result)) details.push('Parts your team listed as known limits were not checked.');
  details.push(scope(screens.map(screen => screen?.seenOnScreen), result.receipt?.scannerVersions?.axeCore));
  return { headline, details, ...manual };
}

// A page check has no stored record, floor or waivers.
export function pageReport(verdict: AccessibilityVerdict, viewport: Viewport | null, axeVersion: string): ReportText {
  if (verdict === 'verified') {
    return { ...manualChecks([], false), headline: CLEAN, details: [scope([viewport ?? undefined], axeVersion)] };
  }
  return { ...manualChecks([], true), headline: verdict, details: [] };
}

export function reportText(result: Result | null): ReportText {
  const pass = result === null || result.verdict === 'verified';
  const screens = Array.isArray(result?.screens) ? result.screens : [];
  const manual = manualChecks(screens, !pass);
  return pass ? passText(result, screens, manual) : { ...manual, headline: '', details: [] };
}

// The JSON summary retains the gate's vocabulary, including the accessibility
// outcome of a run that also needs approval.
export function displayedSummary(result: Result): string {
  return result.summary
    .replace(/^verified: /iu, '')
    .replace(/; accessibility verified\b/giu, '; accessibility checks')
    .replace(/^verified\b/iu, ACCESSIBILITY_CLEAR.toLowerCase());
}

export function manualLines(report: ReportText, screens = report.screens): string[] {
  return [report.heading, ...screens, ...report.checks, report.guide];
}

const VERDICT_WORDS: Record<string, string> = {
  regression: 'REGRESSION',
  not_covered: 'NOT COVERED',
  approval_required: 'APPROVAL REQUIRED',
};

const VERDICT_SYMBOLS: Record<string, string> = {
  verified: '✔', // heavy check mark
  regression: '✖', // heavy multiplication x
  not_covered: '▲', // black up-pointing triangle
  approval_required: '■', // black square
};

const VERDICT_MEANINGS: Record<string, string> = {
  regression: 'This change adds an accessibility barrier. It is blocked until fixed.',
  not_covered: 'usabl could not check all of this change, so it is blocked as unproven.',
  // Approval happens on the pull request and nowhere else. The surfaces that face a model say
  // who approves it and how the state clears; this line only has room to say where.
  approval_required: 'This change edits guarded policy files. It needs approval on the pull request.',
};

// not_covered has two causes, and the gate's words for them differ. Coverage failed: a gap or a
// file usabl could not map, so part of the change was not checked. Or a new finding could not be
// decided: the change was checked, and a person has to look. The default sentence above is for the
// first cause, and it stays the answer whenever this unit cannot see the second one alone, so an
// unchecked change is never described as checked.
const NOT_COVERED_UNDECIDED_MEANING = 'Checked, but some checks could not decide. A person must review them to pass.';
const NOT_COVERED_BOTH_MEANING = 'usabl could not check all of this change, and some checks could not decide.';

/**
 * The two causes that can hold a run back besides a failing finding, as this Result shows them.
 * `coverageFailed` is a gap or an unmapped file, and a coverage list that is not a list counts as
 * failed, so a broken Result is never described as checked. `undecided` is a blocking finding
 * usabl could not decide. It reads the coverage lists and the findings the gate wrote and decides
 * no verdict. The verdict line and the Stop hook's next step both read it, so they name the same
 * causes.
 */
export function blockingCauses(result: Result): { coverageFailed: boolean; undecided: boolean } {
  const coverage = result.coverage as { gaps?: unknown; unresolvedFiles?: unknown } | undefined;
  const coverageFailed =
    !Array.isArray(coverage?.gaps) ||
    !Array.isArray(coverage?.unresolvedFiles) ||
    coverage.gaps.length > 0 ||
    coverage.unresolvedFiles.length > 0;
  const findings: unknown = result.findings;
  const undecided =
    Array.isArray(findings) &&
    findings.some(
      (finding: Finding) =>
        typeof finding === 'object' && finding !== null && isBlockingBarrier(finding) && finding.confidence === 'unverified',
    );
  return { coverageFailed, undecided };
}

/** The not_covered sentence for the causes this Result shows. */
function notCoveredMeaning(result: Result): string | undefined {
  const { coverageFailed, undecided } = blockingCauses(result);
  if (!undecided) {
    return undefined;
  }
  return coverageFailed ? NOT_COVERED_BOTH_MEANING : NOT_COVERED_UNDECIDED_MEANING;
}

/**
 * The regression sentence when the only cause is overdue accessibility debt on a screen the change
 * touches, from the overdue debt policy. The change added no accessibility barrier, so the default
 * sentence would not be true. With a new accessibility barrier too, the default sentence stands.
 * Undefined otherwise.
 */
function overdueRegressionMeaning(result: Result): string | undefined {
  const blocking = result.overdueDebt?.blocking;
  if (!Array.isArray(blocking) || blocking.length === 0) return undefined;
  const findings: unknown = result.findings;
  const failing =
    !Array.isArray(findings) ||
    findings.some(
      (finding: Finding) =>
        typeof finding === 'object' && finding !== null && isBlockingBarrier(finding) && finding.confidence === 'fail',
    );
  return failing ? undefined : OVERDUE_REGRESSION_MEANING;
}

const OVERDUE_REGRESSION_MEANING = 'This change touches a screen with overdue accessibility debt. It is blocked.';

const IDLE_SYMBOL = '○'; // white circle: nothing happened
const FAILED_SYMBOL = '!';
const NO_VERDICT_SYMBOL = '?';

/**
 * The word for a verdict usabl has no word for.
 *
 * A fixed label, never the verdict that arrived. `Result` is exported and one can be composed
 * outside the engine or parsed from a document, so at runtime `verdict` is any string, and this
 * word is printed in the one position every surface treats as its own: the opening line, outside
 * the untrusted frame on the surfaces that have one. Echoing an unrecognized verdict there would
 * put text usabl did not write where a reader, and on two surfaces a language model, reads
 * usabl's own voice. The reader still learns the state, because the exit code and the meaning
 * sentence are printed beside it. The gap disclosure holds the same line for a gap state.
 */
const UNRECOGNIZED_VERDICT_WORD = 'UNRECOGNIZED VERDICT';

/**
 * The exit code as text, or a word saying it was not one.
 *
 * The contract types this a number and a Result from `run()` always carries one, but a composed
 * or parsed Result can carry anything, and this is printed as usabl's own text. A value that is
 * not a whole number is named as unknown rather than pasted into the line.
 */
function formatExitCode(exitCode: number): string {
  return wholeNumberText(exitCode);
}

/**
 * Names the state of a Result for a reader who sees this line first.
 *
 * `verdict` null with exit 4 is a run usabl could not finish. `verdict` null with
 * `nothingToCheck` true is idle: nothing to check. Any other null verdict is a run that had
 * something to check and reached no verdict, which only a Result composed outside run() can
 * carry; it proved nothing about the change, in the words the stop hook and the self-check use
 * for it. Reading it as idle told the reader nothing UI-touching changed, the opposite of what
 * happened. All three say NO VERDICT so none can be mistaken for a pass, and the word after it
 * tells the first two apart. None names the word "verified" in any form, so none can be skimmed
 * as a pass.
 */
export function describeVerdict(result: Result): VerdictLine {
  if (result.exitCode === 4) {
    return {
      symbol: FAILED_SYMBOL,
      word: 'NO VERDICT: RUN FAILED',
      exitCode: result.exitCode,
      meaning: 'usabl could not finish the run, so it proved nothing about this change.',
      noVerdict: true,
    };
  }
  if (result.verdict === null && result.coverage?.nothingToCheck !== true) {
    // The stop hook and the self-check say this in a longer sentence. This one keeps the same
    // words inside the 80 columns the terminal report holds its own lines to.
    return {
      symbol: NO_VERDICT_SYMBOL,
      word: 'NO VERDICT',
      exitCode: result.exitCode,
      meaning: 'usabl did not reach a verdict, so the run proved nothing about this change.',
      noVerdict: true,
    };
  }
  if (result.verdict === null) {
    // When the planner left changed files out on purpose, files under the UI globs did change, so
    // "No UI files changed" would not be true.
    const excludedAny = listFileNotes(result.coverage?.excludedFiles).count > 0;
    return {
      symbol: IDLE_SYMBOL,
      word: 'NO VERDICT: IDLE',
      exitCode: result.exitCode,
      meaning: excludedAny
        ? 'Every changed file usabl would check was left out on purpose. No pass, no fail.'
        : 'No UI files changed, so there was nothing to check. No pass, no fail.',
      noVerdict: true,
    };
  }
  // A listed region is a known limit. Only the verified meaning changes, because it is the one a
  // reader could take for a check of everything. A blocked verdict already says it is blocked.
  const knownLimits = hasKnownLimits(result);
  const report = result.verdict === 'verified' || result.verdict === 'regression' || result.verdict === 'not_covered'
    ? reportText(result) : undefined;
  const meaning =
    (result.verdict === 'not_covered' ? notCoveredMeaning(result) : undefined) ??
    (result.verdict === 'regression' ? overdueRegressionMeaning(result) : undefined) ??
    ownEntry(VERDICT_MEANINGS, result.verdict) ??
    'usabl reached a verdict it has no words for.';
  return {
    symbol: ownEntry(VERDICT_SYMBOLS, result.verdict) ?? '',
    word: report?.headline || (ownEntry(VERDICT_WORDS, result.verdict) ?? UNRECOGNIZED_VERDICT_WORD),
    ...(report ? { report } : {}),
    exitCode: result.exitCode,
    meaning: report?.details.join(' ') || meaning,
    noVerdict: false,
    ...(knownLimits ? { knownLimits: true } : {}),
  };
}

/**
 * The verdict word and exit code with no symbol, for readers that gain nothing from one. Known
 * limits, then a note when given, go inside the parentheses after the exit code, so they are read
 * with the verdict.
 */
export function formatVerdictWord(line: VerdictLine, note?: string): string {
  const notes = [...(line.knownLimits === true ? [KNOWN_LIMITS_NOTE] : []), ...(note === undefined ? [] : [note])];
  const suffix = notes.map((text) => `, ${text}`).join('');
  return `${line.word} (exit ${formatExitCode(line.exitCode)}${suffix})`;
}

/** The full verdict line: symbol, word, and exit code, with the note in the brackets when given. */
export function formatVerdictLine(line: VerdictLine, note?: string): string {
  const symbol = line.symbol.length > 0 ? `${line.symbol} ` : '';
  return `${symbol}${formatVerdictWord(line, note)}`;
}
