/**
 * One definition of what a surface owes a blocked reader.
 *
 * Every operator surface projects the same Result and they used to decide independently how much
 * of it to show, which is why the pull request comment printed every gap reason and the stop hook
 * printed a count. A count is not actionable. This unit holds the shared answer so the surfaces
 * cannot drift apart again.
 *
 * It returns raw strings and never sanitizes. Sanitizing is the caller's decision because it
 * differs by audience: a person reading a terminal gets neutralized text, and a model reading the
 * stop hook gets the same text inside an untrusted frame.
 *
 * This unit renders no verdict and reads no coverage rule. It formats what the gate already said.
 */
import type { Coverage, CoverageGap, Finding } from '../contracts/index.js';

export function additionalScreenNotice(coverage: Coverage): string[] {
  const count = Array.isArray(coverage.additionalScreens) ? coverage.additionalScreens.length : 0;
  if (count === 0) return [];
  return [`The plan includes ${count} additional app screen${count === 1 ? '' : 's'} that may use shared code.`];
}

/**
 * Printed in place of a fix when the engine recorded none. Only five axe rules carry a curated
 * note, and for every other rule the fix falls back to axe's failureSummary, which can be empty.
 * A blank where the fix belongs reads as a rendering bug, so the absence is stated instead.
 */
export const NO_FIX_RECORDED = 'no fix recorded for this rule';

/**
 * How urgently a reader needs each state, lowest first. Not the order they were recorded.
 *
 * `capability-denied` and `skipped` are usabl saying it did not run a check at all, which limits
 * what the whole run can claim. `not-covered` and `unresolved` are about a screen or a file. A
 * noisy pile of unreachable screens must never be able to bury the fact that a check never ran,
 * so the claim-limiting states are named first and every present state is always named.
 *
 * A keyed record rather than a list, so adding a state to the contract fails to compile until
 * somebody gives it a rank here. The point is not that a new state would otherwise be dropped,
 * because the sweep below catches that. The point is that ranking a state against
 * `capability-denied` is a judgement, and this makes somebody make it rather than let a new state
 * land wherever the code happens to put it.
 */
const STATE_PRIORITY: Record<CoverageGap['state'], number> = {
  'capability-denied': 0,
  skipped: 1,
  'not-covered': 2,
  unresolved: 3,
};

const STATE_ORDER: ReadonlyArray<CoverageGap['state']> = (
  Object.keys(STATE_PRIORITY) as Array<CoverageGap['state']>
).sort((left, right) => STATE_PRIORITY[left] - STATE_PRIORITY[right]);

const RECOGNIZED_STATES: ReadonlySet<string> = new Set<string>(STATE_ORDER);

/**
 * The label for gaps whose state usabl does not recognize.
 *
 * A fixed string, never the state that arrived. The label is printed outside the untrusted frame
 * on model-facing surfaces and without neutralization on the CLI, which is only safe because it
 * is normally one of four values usabl chose. Echoing a caller-supplied state there would put
 * unsanitized text in the one position on these surfaces that is trusted by construction. The
 * reader still learns which gap it was, because the ref and the reason travel in `gapDetail`,
 * which every caller sanitizes.
 */
export const UNRECOGNIZED_GAP_STATE = 'unrecognized';

/** One state of missing coverage: a named example, and how many more share that state. */
export interface GapDisclosure {
  state: CoverageGap['state'] | typeof UNRECOGNIZED_GAP_STATE;
  ref: string;
  reason: string;
  more: number; // further gaps in this state that the surface did not name
}

/**
 * One entry per gap state present, so the number of lines is bounded by the number of states
 * rather than by the number of gaps. Bounding by construction is the point: a surface that
 * assembled every gap and then cut the string to length could cut a closing frame marker and
 * hand a model an unterminated untrusted block.
 *
 * Every gap is accounted for, either by name or in a `more` count. `state` is only a compile-time
 * union: `gate` and `Result` are exported from the package entry point and a Result can arrive as
 * parsed JSON, so at runtime a state can be any string. Walking the known states alone would drop
 * those gaps silently, and a run whose gaps were all unrecognized would print no coverage section
 * at all, which is the exact defect this unit exists to remove. Anything left over is therefore
 * swept into one trailing entry. Trailing because usabl cannot rank a state it does not know, and
 * guessing a rank for it could push a `capability-denied` gap down the list.
 */
export function discloseGaps(gaps: readonly CoverageGap[]): GapDisclosure[] {
  const disclosures: GapDisclosure[] = [];

  for (const state of STATE_ORDER) {
    const inState = gaps.filter((entry) => entry.state === state);
    const first = inState[0];
    if (first === undefined) {
      continue;
    }
    disclosures.push({ state, ref: first.ref, reason: first.reason, more: inState.length - 1 });
  }

  const unrecognized = gaps.filter((entry) => !RECOGNIZED_STATES.has(entry.state));
  const firstUnrecognized = unrecognized[0];
  if (firstUnrecognized !== undefined) {
    disclosures.push({
      state: UNRECOGNIZED_GAP_STATE,
      ref: firstUnrecognized.ref,
      reason: firstUnrecognized.reason,
      more: unrecognized.length - 1,
    });
  }

  return disclosures;
}

/** The label for one state, disclosing how many gaps in it went unnamed. */
export function gapHeadline(disclosure: GapDisclosure): string {
  const more = disclosure.more > 0 ? `, and ${disclosure.more} more with this state` : '';
  return `[${disclosure.state}]${more}`;
}

/**
 * The named example for one state. Raw and page-derived: a ref can be a scanned URL and a reason
 * can carry a provider error message, so every caller sanitizes this before printing it.
 *
 * The ref stands alone when there is no reason. The contract says a reason is never empty and
 * nothing enforces it, so a Result composed by an SDK caller can carry one. Joining an empty
 * reason with a separator reads as text that failed to load, where the ref alone reads as a gap
 * with nothing recorded against it, which is what happened.
 */
export function gapDetail(disclosure: GapDisclosure): string {
  return disclosure.reason.length > 0 ? `${disclosure.ref}: ${disclosure.reason}` : disclosure.ref;
}

/**
 * The fix to print for a finding, or a stated absence.
 *
 * Docs findings carry a syntax-aware fix in their source mapping so the author reads their own
 * markup rather than the DOM. App findings have no mapping and keep `finding.fix`.
 *
 * Recorded decision: when a docs finding has a source mapping whose fix is empty, this falls back
 * to `finding.fix`, which is DOM-phrased. That trades the docs surface's promise of the author's
 * own markup for saying something instead of nothing, and it changes what a docs author reads
 * with no signal that the provenance changed. It is the accepted trade because a blank is worse,
 * and it is written down here so it stays a decision rather than becoming an accident.
 */
export function fixOrAbsence(finding: Finding): string {
  const mapped = finding.docsSource?.fix;
  const fix = mapped !== undefined && mapped.length > 0 ? mapped : finding.fix;
  return fix.length > 0 ? fix : NO_FIX_RECORDED;
}

/**
 * Whether a finding is one of the reasons the gate cannot call this run verified.
 *
 * The gate keeps two facts about its gating findings, and either one stops a verified run: a new
 * failing finding, which makes the run a regression, and a finding it could not verify, which
 * makes the run unproven. This is the union of those two, so a surface lists a finding as a
 * barrier exactly when the gate is not verified because of it.
 *
 * What that excludes is the point. Advisory evidence never gates. A waived or fixed finding is
 * one the gate has already accounted for. Carried findings are accepted debt: they are in the
 * evidence floor, the gate lets a run carrying them pass as verified, and calling one a barrier
 * tells a reader to go and fix something that is not blocking anything. That holds for carried
 * uncertainty as much as for a carried failure, because the gate stopped separating them: the
 * floor accepted the identity either way. Carried debt still belongs on surfaces that report the
 * state of a change; it does not belong under an instruction to fix it.
 *
 * Waived and fixed need no test of their own. A status is one of new, carried, fixed and waived,
 * so requiring `new` already excludes all three of the others.
 *
 * Shared so a surface cannot answer this differently from the gate, and pinned by a test that
 * drives the gate with its own inputs and checks that a run with no such finding, and complete
 * coverage, is exactly a verified run. The gate remains the only verdict authority; this reads
 * the status and confidence it already wrote.
 */
export function isBlockingBarrier(finding: Pick<Finding, 'evidenceClass' | 'status' | 'confidence'>): boolean {
  if (finding.evidenceClass !== 'deterministic') {
    return false;
  }
  if (finding.status !== 'new') {
    return false;
  }
  return finding.confidence === 'fail' || finding.confidence === 'unverified';
}

/**
 * Whether a finding is advisory: usabl shows it and never blocks on it.
 *
 * Preview and model-judgment findings are advisory. These make preview findings: the voice lane,
 * until a team promotes the obligation class in trusted config (src/voicing); the silent change
 * rule, always (src/voicing/silent-change.ts); the optional engines, Deque and Evinced, whose
 * findings are all preview in this release (src/providers/engines); and a requirement no person
 * has approved yet, both its checks and the draft that says it could not be checked
 * (src/intake/requirement-approval.ts). Nothing in usabl makes a model-judgment finding yet; one
 * can only arrive in a Result document that usabl reads. None of these checks is approved to block
 * a run, so every surface lists these in a group of their own, never beside the findings that
 * block and never beside recorded debt, which the gate accepted after a check that can block.
 *
 * This decides which group an advisory finding is shown in, never whether anything blocks. That
 * stays with isBlockingBarrier, which returns false for every finding this returns true for. It
 * closes over nothing, so the overlay carries its source into the browser as it is.
 */
export function isAdvisoryFinding(finding: Pick<Finding, 'evidenceClass'>): boolean {
  return finding.evidenceClass === 'preview' || finding.evidenceClass === 'model-judgment';
}

/** The name every surface gives the group of advisory findings. */
export const ADVISORY_HEADING = 'Advisory (non-gating)';

/**
 * Where every advisory finding comes from, in words true for each source above: a voice class no
 * team promoted, an optional engine, a requirement not approved yet, or a model's judgment.
 */
export const ADVISORY_SOURCE = 'checks that are not approved to block a run';

/**
 * What every surface says about that group, one sentence per entry, so the terminal can print one
 * per line inside 80 columns and every other surface joins them.
 */
export const ADVISORY_NOTE_SENTENCES: readonly string[] = [
  'usabl does not block on these.',
  `They come from ${ADVISORY_SOURCE}.`,
  // Some of them are definite failures: an optional engine's violation, or a failing check in a
  // requirement a person wrote. What is true for every source is that usabl has not confirmed them.
  'usabl has not confirmed them as accessibility barriers.',
];

export const ADVISORY_NOTE = ADVISORY_NOTE_SENTENCES.join(' ');

/**
 * The blocking count in the gate's words, split by confidence.
 *
 * `found` counts the blocking findings that failed, and `undecided` the ones usabl could not
 * decide. Both block, but they mean different things to a person: the first is an accessibility
 * barrier, and the second is a check that needs a person to look. One "N blocking" count made a
 * check axe could not decide read as an accessibility barrier found. Each part is printed only
 * when its count is above zero, failures first, and the result is empty when both are zero, so the
 * caller says "nothing blocking" in its own way.
 *
 * The gate writes the same words into its summary. A test drives the gate and checks that this
 * function, given the counts from the findings the gate returned, prints the clause the summary
 * printed. It closes over nothing, so the overlay carries its source into the browser as it is.
 */
export function formatBlockingSplit(found: number, undecided: number): string {
  const parts: string[] = [];
  if (found > 0) {
    parts.push(found + ' accessibility barrier' + (found === 1 ? '' : 's') + ' found');
  }
  if (undecided > 0) {
    parts.push(
      undecided === 1
        ? '1 check undecided, needs a person to review'
        : undecided + ' checks undecided, need a person to review',
    );
  }
  return parts.join(', ');
}

/**
 * What a blocked reader is owed when guarded policy files changed: how the state clears, and
 * the one lever a person has over the stop.
 *
 * The same account the overlay gives a person, held here so the stop hook and the self-check
 * cannot tell the assistant a different story. Nothing in it is a step the assistant can take.
 * Approval happens on the pull request, from a code owner other than the author, and the only
 * other way out is to revert the file. Neither happens on this machine.
 */
export const APPROVAL_REQUIRED_HOW_IT_CLEARS =
  'Where a code owner is assigned to that path, a code owner other than the author approves it on the pull request; the policy check on the pull request says exactly what it needs. Nothing on this machine can approve it. If the change was unintended, revert the file and this state clears.';

/** The one-shot escape a person can use. It lets the next stop through; it approves nothing. */
export const APPROVAL_REQUIRED_HUMAN_LEVER =
  'To let the assistant stop once without clearing this, a person can run usabl bypass.';

/** The label for the guarded files that changed. The caller appends the paths, bounded. */
export function guardedFilesHeadline(count: number): string {
  return count === 1 ? 'Guarded file changed' : 'Guarded files changed';
}

/**
 * The one barrier a bounded surface names. New and carried findings are what the reader can act
 * on, so they come first; anything else is better than naming nothing.
 */
export function pickBarrier(findings: readonly Finding[]): Finding | null {
  const actionable = findings.find(
    (finding) => finding.status === 'new' || finding.status === 'carried',
  );
  return actionable ?? findings[0] ?? null;
}
