/**
 * The gate is the only module that constructs a verdict.
 * Providers return Drafts. Overlays, CLI, and CI project the Result. They never mint one.
 *
 * Only `evidenceClass === 'deterministic'` participates in the verdict.
 * Preview and model-judgment findings stay on the Result for humans. They cannot move the verdict
 * in either direction, so they neither block a run nor stand in the way of one: a verified run
 * with a receipt can and does carry them.
 *
 * Idle (`verdict: null`, exit 0) means nothing UI-touching changed.
 * `not_covered` means there was something to prove and we could not.
 * Dirty guarded paths are `approval_required` and still carry accessibility findings.
 */
import type { AccessibilityExitCode, AccessibilityVerdict, Coverage, CoverageGap, Draft, EvidenceFacts, EvidenceFloor, Finding, FloorEntry, FloorHeadroom, FloorUnconfirmed, GateInput, GateOutput, OverdueDebt, RenderEvidence, ScreenScan, Waiver } from '../contracts/index.js';
import { coverageIncomplete, decideAccessibilityVerdict, notEvaluatedCounts } from '../coverage/completeness.js';
import { compareCodeUnits, sortBy } from '../primitives/sortKey.js';
import { computeIdentity, elementSlots, identityKey, identitySchemeFor, identitySlot, readRowScope, type IdentityScheme } from '../primitives/identity.js';
import { canonicalize } from '../primitives/canonical.js';
import { EVIDENCE_FLOOR_PATH } from '../evidence/floor.js';
import { checkGateInput } from './input.js';
import { ageUnknownGap, overdueBlockingClause, overdueDebtOf, overdueWarningClause, type OverdueOutcome } from './overdue.js';
import { InputRefusedError } from '../intake/input-refusal.js';

const GATES = (c: Draft['evidenceClass']): boolean => c === 'deterministic';

export function gate(raw: GateInput): GateOutput {
  // The gate checks its own input, because it is exported and a library caller can build one by
  // hand. It reads the caller's input once and from then on reads only the checked copy. See
  // ./input.ts.
  const input = checkGateInput(raw);
  const requirementsUnloaded = readRequirementsUnloaded(raw);
  const accessibility = accessibilityOutcome(input);
  if (input.guardDivergedPaths.length > 0 || requirementsUnloaded) {
    // Policy divergence is a human approval problem, not an accessibility skip.
    // Keep the scan outcome so CI can AND a second check without GitHub inside the gate.
    return {
      verdict: 'approval_required',
      findings: accessibility.findings,
      exitCode: 2,
      summary: approvalSummary(input.guardDivergedPaths.length, requirementsUnloaded, accessibility),
      accessibilityVerdict: accessibility.verdict,
      accessibilityExitCode: accessibility.exitCode,
      // Carried through, not dropped. The accessibility half ran and reached these, and a reader
      // blocked on approval still needs to know the floor needs re-arming before the next run.
      floorGaps: accessibility.floorGaps,
      floorHeadroom: accessibility.floorHeadroom,
      floorUnconfirmed: accessibility.floorUnconfirmed,
      ...(accessibility.overdueDebt === undefined ? {} : { overdueDebt: accessibility.overdueDebt }),
    };
  }
  return {
    ...accessibility,
    accessibilityVerdict: accessibility.verdict,
    accessibilityExitCode: accessibility.exitCode,
  };
}

/**
 * GateInput.requirementsUnloaded, read once and checked, so a getter cannot answer twice and a
 * string "false", which is truthy, cannot ask for approval. Absent reads as false. It only selects
 * the approval line and joins the approval test, so it is read here beside them.
 */
function readRequirementsUnloaded(raw: GateInput): boolean {
  const value: unknown = raw.requirementsUnloaded;
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw new InputRefusedError('requirementsUnloaded', 'gate() input requirementsUnloaded must be a boolean.');
  }
  return value;
}

function accessibilityOutcome(input: GateInput): {
  verdict: AccessibilityVerdict | null;
  findings: Finding[];
  exitCode: AccessibilityExitCode;
  summary: string;
  floorGaps: CoverageGap[];
  floorHeadroom: FloorHeadroom[];
  floorUnconfirmed: FloorUnconfirmed[];
  overdueDebt?: OverdueDebt;
} {
  // Idle is not a fifth verdict and not not_covered. A run with no UI-touching file measured
  // nothing, so it makes no claim the floor could be stale against and discloses none. With the
  // overdue debt policy on it checked no screen, so every overdue barrier is a warning.
  if (input.coverage.nothingToCheck) {
    const idle = { verdict: null, findings: [], exitCode: 0 as const, floorGaps: [], floorHeadroom: [], floorUnconfirmed: [] };
    const overdueDebt = overdueOf(input, [], new Set())?.overdue;
    if (overdueDebt === undefined) return { ...idle, summary: 'nothing to check (no UI-touching files)' };
    const warning = overdueWarningClause(overdueDebt);
    return {
      ...idle,
      summary: `nothing to check (no UI-touching files)${warning === null ? '' : `; ${warning}`}`,
      overdueDebt,
    };
  }

  const { findings, staleIdentities, unconfirmed } = differential(input);
  // The overdue debt policy, only when the run was handed deadlines. Without them nothing below
  // changes: no field, no clause, and the verdict is decided from the findings and coverage alone.
  const overdueOutcome = overdueOf(input, findings, new Set(input.coverage.affected.map((screen) => screen.screenId)));
  const overdueDebt = overdueOutcome?.overdue;
  // Accepted debt on a checked screen whose age is unknown may be overdue, so it is a gap.
  const ageGap = ageUnknownGap(input.debtAgeUnknown?.reason, overdueOutcome?.ageUnknown);

  // A floor that predates barrier counting cannot be compared at all, so it is a coverage gap and
  // the run is not covered. Headroom is different and is deliberately not a gap: see floorHeadroom.
  // So is a floored barrier that is absent on a screen this run cannot show rendered: see
  // unconfirmedByScreen.
  const floorGaps = [
    ...staleFloorGaps(input.floor),
    ...rowKeyFloorGaps(input.floor, input.drafts),
    ...truncatedWalkFloorGaps(input.floor),
    ...unappliedHistoryGaps(input.debtHistoryUnapplied, findings),
    ...(ageGap === null ? [] : [ageGap]),
  ];
  const floorUnconfirmed = unconfirmedByScreen(unconfirmed);

  // The gate weighs and reports its own gaps. Handing the caller a gap it did not count would let
  // the Result show a gap the summary never mentioned, which is the same line-against-surface
  // contradiction the summary counts exist to avoid.
  const coverage: Coverage =
    floorGaps.length === 0
      ? input.coverage
      : { ...input.coverage, gaps: [...input.coverage.gaps, ...floorGaps] };

  const blocking = findings.filter(BLOCKS);
  const hasNewFail = blocking.some((f) => f.confidence === 'fail');
  const hasUnverified =
    blocking.some((f) => f.confidence === 'unverified') || coverageIncomplete(coverage);

  // Overdue debt on a checked screen blocks as a failure does. It can only add a block: it never
  // clears a finding or a gap, so a run that was blocked stays blocked.
  const overdueBlocks = (overdueDebt?.blocking.length ?? 0) > 0;
  const { verdict, exitCode } = decideAccessibilityVerdict({
    hasBlockingFailure: hasNewFail || overdueBlocks,
    hasUnverified,
  });
  return {
    verdict,
    findings,
    exitCode,
    floorGaps,
    floorHeadroom: staleIdentities,
    floorUnconfirmed,
    summary: verdictSummary(
      verdict,
      blocking.filter((f) => f.confidence === 'fail').length,
      blocking.filter((f) => f.confidence === 'unverified').length,
      findings.filter(RECORDED).length,
      staleIdentities.length,
      floorUnconfirmed.reduce((total, screen) => total + screen.barriers, 0),
      coverage,
      overdueDebt,
    ),
    ...(overdueDebt === undefined ? {} : { overdueDebt }),
  };
}

/**
 * What the overdue debt policy finds on this run, or undefined when the run was handed no
 * deadlines, which is how a run without the policy stays exactly as it was. Only entries that accept
 * debt count: a count above zero, and not a cut short walk, which the gate reads as a gap.
 */
function overdueOf(input: GateInput, findings: readonly Finding[], checkedScreens: ReadonlySet<string>): OverdueOutcome | undefined {
  if (input.debtDeadlines === undefined) return undefined;
  const active = input.waivers.filter((w) => w.expires > input.now);
  const ageUnknown = input.debtAgeUnknown?.identities;
  return overdueDebtOf({
    entries: input.floor.entries.filter((entry) => entry.count > 0 && entry.rule !== TRUNCATED_WALK_RULE),
    deadlines: input.debtDeadlines,
    now: input.now,
    checkedScreens,
    fixed: new Set(findings.filter((f) => f.status === 'fixed').map((f) => identityKey(f))),
    // The gate's own waiver rule, read on the floor entry, so an overdue barrier the run did not see
    // is matched the same way a finding would be. The earliest end, as for an applied waiver.
    waivedUntil: (entry) => earliestExpiry(active.filter((w) => waiverMatchesFinding(w, entry))),
    ...(ageUnknown === undefined ? {} : { ageUnknown: new Set(ageUnknown.map((identity) => identityKey(identity))) }),
  });
}

// The earliest end among these waivers, or null when there are none. Each end is ISO-8601 UTC, which
// the input check holds every waiver to, so text order is time order.
function earliestExpiry(waivers: readonly Waiver[]): string | null {
  return waivers.length === 0 ? null : sortBy(waivers.map((w) => w.expires), (expires) => expires)[0]!;
}

/**
 * The disclosure owed when the floor predates count tracking.
 *
 * A version 1 floor recorded a literal 1 for every name and structural entry instead of the
 * barriers it actually saw. Several barriers can neutralize to one of those keys, so the gate
 * cannot tell one accepted barrier from many and cannot compare their counts. Any green against
 * such a floor would be unproven.
 *
 * This lives in the gate, not in `run()`, because `gate()` is exported and CI, the overlay and the
 * page helper can reach it directly. While the check sat in the run path only, the bare exported
 * gate returned verified on a version 1 floor that the full path blocked, so the verdict depended
 * on which door the caller came through. Count-basis entries always carried real counts, so they
 * need no disclosure.
 */
function staleFloorGaps(floor: EvidenceFloor): CoverageGap[] {
  if (floor.version >= 2) return [];
  const collapsible = floor.entries.filter((entry) => entry.identityBasis !== 'count');
  if (collapsible.length === 0) return [];
  return [{
    ref: EVIDENCE_FLOOR_PATH,
    state: 'not-covered',
    reason:
      `${EVIDENCE_FLOOR_PATH} predates count tracking (version 1), so ${collapsible.length} name or ` +
      'structural entr' + (collapsible.length === 1 ? 'y' : 'ies') + ' record a placeholder count of 1 ' +
      'instead of the accessibility barriers observed. Several accessibility barriers can share one of those ' +
      'identities, so this run cannot compare their counts and cannot prove no new accessibility barrier is ' +
      'hiding behind an accepted one. ' +
      'Run "usabl baseline" to regenerate the floor with real counts, then review and merge the diff.',
  }];
}

/**
 * The disclosure owed when the floor predates row keys and this run found barriers in keyed rows on
 * a screen the floor holds entries for.
 *
 * A version 1 or 2 floor recorded a control repeated in every table row as one identity collapsed
 * across rows, with a count that follows how many rows the page showed. The gate compares such a
 * floor with the keys it was written with, so nothing reads as new or fixed just because the keys
 * changed. But a collapsed count is the hole row keys exist to close: one row fixed and a new
 * barrier in another row leave the count where it was, and the new one reads as carried. So the
 * run cannot prove there is no new barrier in a row, and it says so as a gap until `usabl baseline`
 * rewrites the floor at version 3.
 *
 * Only screens the floor holds entries for count. A screen the floor knows nothing about has no
 * collapsed entry for a new barrier to hide behind: every barrier there is new under either key.
 */
function rowKeyFloorGaps(floor: EvidenceFloor, drafts: Draft[]): CoverageGap[] {
  if (identitySchemeFor(floor) !== 'legacy') return [];
  const flooredScreens = new Set(floor.entries.map((entry) => entry.screenId));
  const screens = new Set<string>();
  for (const draft of drafts) {
    if (GATES(draft.evidenceClass) && flooredScreens.has(draft.screenId) && readRowScope(draft) !== null) {
      screens.add(draft.screenId);
    }
  }
  if (screens.size === 0) return [];
  return [{
    ref: EVIDENCE_FLOOR_PATH,
    state: 'not-covered',
    reason:
      `${EVIDENCE_FLOOR_PATH} predates row keys (version ${floor.version}). On ${screens.size} screen` +
      (screens.size === 1 ? '' : 's') + ', this run found accessibility barriers in table rows that the floor ' +
      'recorded as one identity across rows, so this run compares them the old way. An accessibility barrier fixed ' +
      'in one row and a new one in another row leave that count unchanged, so this run cannot prove no new ' +
      'accessibility barrier is hiding behind an ' +
      'accepted one. Run "usabl baseline" to regenerate the floor at version 3, then review and merge the diff.',
  }];
}

/**
 * The rule id of a keyboard walk that was cut short. The walk now reports that as a coverage gap
 * on its screen, so no run makes such a draft. A floor written before then can still hold an entry
 * for one, and a library caller can still hand the gate such a draft.
 */
export const TRUNCATED_WALK_RULE = 'keyboard-walk-truncated';

/**
 * The disclosure owed when a debt history exists and the run could not apply it, as in a shallow
 * clone. The floor the gate judged with is then the committed floor, which may still accept an
 * accessibility barrier main confirmed fixed. A finding it accepts (carried) could be new, so the
 * run is not covered. Without one the verdict is the one the history would give, because the
 * history can only lower the floor, which turns carried findings into new ones and nothing else.
 */
function unappliedHistoryGaps(reason: string | undefined, findings: readonly Finding[]): CoverageGap[] {
  if (reason === undefined || !findings.some((finding) => finding.status === 'carried')) return [];
  return [{ ref: EVIDENCE_FLOOR_PATH, state: 'not-covered', reason }];
}

/**
 * The disclosure owed when the floor holds an entry for a keyboard walk that was cut short.
 *
 * Such an entry accepted a walk that never reached the controls past the cut, so every later run
 * carried it and could read verified while those controls were never walked. A cut short walk is
 * not debt the floor can accept. The gate never matches a draft to such an entry, so it is never
 * carried and never claimed fixed, and it reads the entry as a not-covered gap until `usabl
 * baseline` rewrites the floor without it. Screen ids come from the floor, whose reader checks
 * them against the id grammar.
 */
function truncatedWalkFloorGaps(floor: EvidenceFloor): CoverageGap[] {
  const screens = [...new Set(floor.entries.filter((entry) => entry.rule === TRUNCATED_WALK_RULE).map((entry) => entry.screenId))].sort(compareCodeUnits);
  if (screens.length === 0) return [];
  return [{
    ref: EVIDENCE_FLOOR_PATH,
    state: 'not-covered',
    reason:
      `${EVIDENCE_FLOOR_PATH} accepts a keyboard walk that was cut short on screen${screens.length === 1 ? '' : 's'} ` +
      `${screens.join(', ')}. That walk never reached the controls past the cut, so it is not debt the floor can ` +
      'accept, and a run is not covered while the floor holds it. Run "usabl baseline" to rewrite the floor without ' +
      'it, then review and merge the diff. While a walk is still cut short, baseline reports that screen as not ' +
      'covered: make its walk complete first, or run "usabl baseline --partial".',
  }];
}

/**
 * The disclosure owed for floored barriers that are absent on a screen this run cannot show
 * rendered, one entry per screen.
 *
 * A floored barrier missing from the drafts is either fixed or was never on the page this run. A
 * screen whose header and navigation mount and whose content fails to mount has a real control to
 * walk, no provider error, and so no gap, and every floored barrier in the missing content is
 * absent. Calling those fixed was a false green on the floor: the run claimed debt paid down on
 * content nobody saw. So the gate makes no claim about them. They get no finding, which is what a
 * floor entry on a screen the run did not scan gets, so they are not paid down, not counted fixed
 * in the receipt, and stay on the floor at their full count.
 *
 * It is not a coverage gap, and the verdict does not move. The rest of the screen was scanned, and
 * a screen with no floored debt whose content fails to mount reads verified in exactly the same
 * way. Turning debt into a gap would make the floor punish the screens that hold it and nothing
 * else. What the run owes the reader is the plain fact, so every surface shows this notice.
 *
 * Barriers, not entries: an entry records how many barriers the floor accepted at one identity, so
 * one entry at count 2 is two barriers the run did not see. Screen ids and rule names only. They
 * come from the floor and the operator's config, never from an element key, which carries page text.
 */
function unconfirmedByScreen(unconfirmed: UnconfirmedPaydown[]): FloorUnconfirmed[] {
  const byScreen = new Map<string, { rules: Set<string>; barriers: number }>();
  for (const entry of unconfirmed) {
    const screen = byScreen.get(entry.screenId) ?? { rules: new Set<string>(), barriers: 0 };
    screen.rules.add(entry.rule);
    screen.barriers += entry.count;
    byScreen.set(entry.screenId, screen);
  }
  return [...byScreen.keys()].sort().map((screenId) => {
    const screen = byScreen.get(screenId)!;
    return { screenId, rules: [...screen.rules].sort(), barriers: screen.barriers };
  });
}

/**
 * Whether a finding is a reason this run cannot be verified: deterministic evidence, new against
 * the evidence floor, and either failing or unverified.
 *
 * Uncertainty is tested on status exactly as failure is. A carried unverified finding is on the
 * evidence floor, and the floor accepted that identity whatever the confidence, so it does not
 * block, the same way a carried failure does not. Blocking on carried uncertainty would hold
 * every real application at not_covered forever, because a large UI always has some results the
 * checker declines to judge and no amount of work clears them.
 *
 * Growth at a floored identity is what catches a barrier hiding behind an accepted one, not the
 * confidence test. buildFindings tallies the deterministic drafts landing on an identity and marks
 * the collapsed finding `new` when the tally rises above the count the floor recorded, and that
 * blocks here.
 *
 * The tally is not a complete guard, and the gap is deliberate rather than overlooked. While the
 * floor is ahead of the application, a new barrier can fill the difference without raising the
 * tally, and a barrier swapped in for one fixed in the same change never moves it at all. Both are
 * counted as carried. usabl discloses the first on every run it can see it (see floorHeadroom) and
 * documents the second, and neither is closed by requiring a status on the confidence test: this
 * hole is open for definite failures in exactly the same way.
 *
 * Waived and fixed need no test of their own. A status is one of new, carried, fixed and waived,
 * so requiring `new` already excludes all three of the others.
 *
 * Written once and read by both the verdict and the summary, so the count the gate prints and the
 * answer the gate reached cannot come from different sets. `isBlockingBarrier` in
 * `src/output/disclosure.ts` holds the same rule for the surfaces, pinned against this one by a
 * test that drives the gate.
 */
const BLOCKS = (f: Finding): boolean =>
  GATES(f.evidenceClass) &&
  f.status === 'new' &&
  (f.confidence === 'fail' || f.confidence === 'unverified');

/**
 * Deterministic debt already accounted for: carried by the evidence floor, or covered by a live
 * waiver. Visible on every surface, never blocking.
 *
 * Fixed is left out, matching the terminal report and the inspector panel. A finding the run
 * proved gone is not debt the reader is still carrying.
 */
const RECORDED = (f: Finding): boolean =>
  GATES(f.evidenceClass) && (f.status === 'carried' || f.status === 'waived');

/** Prefer PatternFly why/fix when axe and pf fire on the same identity. */
function mergeEvidence(winner: EvidenceFacts, loser: EvidenceFacts): EvidenceFacts {
  // Winner fields win on collision. Loser extras stay so a pf why/fix does not
  // erase the axe observation that identified the same control.
  return {
    ...loser,
    ...winner,
    ...(loser.state !== undefined || winner.state !== undefined
      ? { state: { ...loser.state, ...winner.state } }
      : {}),
    ...(loser.extra !== undefined || winner.extra !== undefined
      ? { extra: { ...loser.extra, ...winner.extra } }
      : {}),
  };
}

/**
 * Rank for choosing which of two findings at one identity survives as the representative.
 *
 * Evidence class outranks layer. Deterministic evidence is the only class that gates, so if a
 * preview draft and a deterministic draft land on one identity, the survivor has to be the
 * deterministic one or the collapse quietly disarms the barrier. Ranking by class first also
 * makes the choice independent of the order the drafts arrived in: the old rule compared layer
 * only and fell back to whichever came first, so the same two drafts in the other order produced
 * a different verdict.
 */
const CLASS_RANK: Record<Draft['evidenceClass'], number> = {
  deterministic: 0,
  'human-confirmed': 1,
  'model-judgment': 2,
  preview: 3,
};

/**
 * A total order over the drafts collapsed onto one identity, used to pick the one that represents
 * them. Total, not pairwise: every comparison ends in a decision that does not depend on the order
 * the drafts arrived in, because the last tie-break is the draft's own text.
 *
 * Class first, because only deterministic evidence gates and a surviving preview draft would
 * quietly disarm a barrier. Then confidence, a failure before a draft usabl could not decide, so the
 * element, the words and the evidence a finding shows are those of a draft that has the confidence
 * it reports. Rank failures by severity, then prefer the PatternFly layer. Its fixes are written for the
 * design system and read better than the generic axe wording. Then element path and layer, which
 * decide nothing about the verdict and exist only so the same inputs always render the same way.
 */
const SEVERITY_RANK: Record<Finding['severity'], number> = {
  critical: 0,
  serious: 1,
  moderate: 2,
  minor: 3,
};

const CONFIDENCE_RANK: Record<Draft['confidence'], number> = { fail: 0, unverified: 1 };

/**
 * Everything about a draft that two drafts at one identity can still differ on once class, layer,
 * element path and severity have tied. Canonical, so the key does not depend on the order a
 * provider happened to build the evidence object in.
 */
function tieBreakKey(f: Finding): string {
  return canonicalize([
    f.role,
    f.elementName,
    f.whatUserExperiences,
    f.why,
    f.fix,
    f.evidence,
  ]);
}

// Saved entries and findingKey use the layer chosen by class, PatternFly preference,
// path and layer name. Neither confidence nor severity changes that choice.
function bySavedLayer(a: Finding, b: Finding): number {
  const byClass = CLASS_RANK[a.evidenceClass] - CLASS_RANK[b.evidenceClass];
  if (byClass !== 0) return byClass;
  const byLayer = Number(b.layer === 'pf') - Number(a.layer === 'pf');
  if (byLayer !== 0) return byLayer;
  // Code-unit compares, never localeCompare: a locale compare changes with the machine and reads
  // some distinct strings as equal, which would hand the choice back to arrival order.
  const byPath = compareCodeUnits(a.elementPath, b.elementPath);
  if (byPath !== 0) return byPath;
  return compareCodeUnits(a.layer, b.layer);
}

function byPreference(a: Finding, b: Finding): number {
  const byClass = CLASS_RANK[a.evidenceClass] - CLASS_RANK[b.evidenceClass];
  if (byClass !== 0) return byClass;
  const byConfidence = CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence];
  if (byConfidence !== 0) return byConfidence;
  const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
  if (a.confidence === 'fail' && bySeverity !== 0) return bySeverity;
  const byTarget = bySavedLayer(a, b);
  if (byTarget !== 0) return byTarget;
  if (bySeverity !== 0) return bySeverity;
  // The last resort, and the one that makes the order total. Without it two drafts that tie on
  // every field above but differ in prose or evidence still collapsed to whichever
  // arrived first, so the finding BYTES moved with arrival order even where the verdict did not.
  // Only drafts identical on every field compared here can tie now, and those are interchangeable.
  return compareCodeUnits(tieBreakKey(a), tieBreakKey(b));
}

/** The draft inside a finding, without the identity and status the gate gave it. */
function draftOf(finding: Finding): Draft {
  const { elementKey: _elementKey, identityBasis: _identityBasis, status: _status, ...draft } = finding;
  return draft;
}

/**
 * One finding standing for every draft that landed on one identity.
 *
 * The confidence is a verdict input, and it is the winner's own. `fail` dominates `unverified`: a
 * definite barrier and an unconfirmed one at the same identity means there is a definite barrier
 * there, and answering not_covered first would bury it. byPreference ranks a failure first inside
 * the winner's class, so the winner fails exactly when any draft of its class does, whatever order
 * the drafts arrived in. Class ranks above confidence, so advisory evidence can never raise the
 * confidence of a deterministic finding.
 *
 * Under a failing winner, the drafts of its class that usabl could not decide are kept whole in
 * `needsReview`, each with its own element, words and evidence. They are not findings, because a
 * finding of their own would add to the counts, the receipt, the floor and what a waiver covers.
 * They are already in the tally the floor is compared with.
 *
 * Only matching observations on the same element can fill gaps in its evidence.
 * Keep failures on other elements separate so their evidence stays with its source.
 */
function collapse(group: Finding[]): Finding {
  const sorted = [...group].sort(byPreference);
  const winner = sorted[0]!;
  const layer = group.reduce((a, b) => bySavedLayer(a, b) <= 0 ? a : b).layer;
  const needsReview: Draft[] = [];
  const otherFailures: Draft[] = [];
  let evidence = winner.evidence;
  for (const other of sorted.slice(1)) {
    if (other.evidenceClass !== winner.evidenceClass) continue;
    if (other.confidence !== winner.confidence) {
      needsReview.push(draftOf(other));
    } else if (other.elementPath === winner.elementPath) {
      evidence = mergeEvidence(evidence, other.evidence);
    } else if (other.confidence === 'fail') {
      otherFailures.push(draftOf(other));
    }
  }
  return {
    ...winner, layer, evidence,
    ...(needsReview.length === 0 ? {} : { needsReview }),
    ...(otherFailures.length === 0 ? {} : { otherFailures }),
  };
}

/** Whether a waiver covers a finding: same rule, same screen, and a scope of '*' or its element key. */
export function waiverMatchesFinding(w: Waiver, f: Pick<Finding, 'rule' | 'screenId' | 'elementKey'>): boolean {
  return w.rule === f.rule && w.surface === f.screenId && (w.scope === '*' || w.scope === f.elementKey);
}

/** Expired waivers are inert. Fixed findings are never rewritten to waived. */
function applyWaivers(findings: Finding[], waivers: Waiver[], now: string): Finding[] {
  const active = waivers.filter((w) => w.expires > now);
  return findings.map((f) => {
    if (f.status === 'fixed') return f;
    const matched = active.some((w) => waiverMatchesFinding(w, f));
    return matched ? { ...f, status: 'waived' } : f;
  });
}

/** A floored identity absent this run on a cleanly scanned screen that showed no sign it rendered. */
interface UnconfirmedPaydown {
  screenId: string;
  rule: string;
  elementKey: string | null;
  count: number;
}

/**
 * The findings for a run, the floored identities whose recorded count this run cannot account for,
 * and the absent floored identities this run cannot call fixed.
 */
interface Differential {
  findings: Finding[];
  staleIdentities: FloorHeadroom[];
  unconfirmed: UnconfirmedPaydown[];
}

/**
 * What each scanned screen showed of itself, for GateInput.renderEvidence. Kept here, beside the
 * rule that reads it, so the gate decides what counts as evidence and a caller only passes scans.
 *
 * The signal held when at least one part was declared and every declared part held. The element
 * slots are every keyboard stop and every draft on the screen, by path and by accessible name.
 */
export function renderEvidenceOf(screens: readonly ScreenScan[]): Map<string, RenderEvidence> {
  const evidence = new Map<string, { signalHeld: boolean; elementSlots: Set<string> }>();
  for (const screen of screens) {
    const parts = [screen.reachedSelectorPresent, screen.reachedResponseSeen ?? null].filter((part) => part !== null);
    const signalHeld = parts.length > 0 && parts.every((part) => part === true);
    const entry = evidence.get(screen.screenId) ?? { signalHeld: false, elementSlots: new Set<string>() };
    // A screen scanned twice keeps a held signal only if every scan of it held one.
    entry.signalHeld = evidence.has(screen.screenId) ? entry.signalHeld && signalHeld : signalHeld;
    for (const stop of screen.stops) {
      const name = stop.announcement.find((token) => token.kind === 'name')?.text ?? null;
      for (const slot of elementSlots({ elementPath: stop.elementPath, name })) entry.elementSlots.add(slot);
    }
    for (const draft of screen.drafts) {
      const name = draft.evidence.name?.value ?? null;
      for (const slot of elementSlots({ elementPath: draft.elementPath, name })) entry.elementSlots.add(slot);
    }
    evidence.set(screen.screenId, entry);
  }
  return evidence;
}

export function buildFindings(input: GateInput): Finding[] {
  return differential(checkGateInput(input)).findings;
}

function differential(input: GateInput): Differential {
  // The floor is compared with the keys it was written with. See identitySchemeFor and
  // rowKeyFloorGaps for what that means for a floor from before row keys.
  const scheme = identitySchemeFor(input.floor);
  const raw = input.drafts.map((draft: Draft): Finding => {
    const { elementKey, identityBasis } = computeIdentity(draft, scheme);
    return { ...draft, elementKey, identityBasis, status: 'new' };
  });

  // Count every key, not only count-basis keys. Several barriers can neutralize to the same
  // name or structural key and then collapse into one finding here. Without a tally, three
  // barriers behind one floored identity read as the single barrier the floor accepted.
  //
  // Only deterministic drafts are counted, because only deterministic drafts are what
  // `usabl baseline` wrote the floor counts from. Counting every class here compared this run's
  // mixed tally against a deterministic-only floor, so one preview draft sharing an identity with
  // a deterministic one read as growth and reported a barrier that was not there.
  const groups = new Map<string, Finding[]>();
  const countByGroup = deterministicCountsByIdentity(input.drafts, scheme);
  for (const f of raw) {
    const key = identityKey(f);
    const group = groups.get(key);
    if (group) group.push(f);
    else groups.set(key, [f]);
  }
  const byIdentity = new Map<string, Finding>();
  for (const [key, group] of groups) byIdentity.set(key, collapse(group));

  const floorByKey = new Map<string, FloorEntry>();
  // An entry for a cut short walk is read as a gap, never as debt. See truncatedWalkFloorGaps.
  for (const e of input.floor.entries) if (e.rule !== TRUNCATED_WALK_RULE) floorByKey.set(identityKey(e), e);

  // Version 1 floors wrote a literal 1 for name and structural entries, so those counts are
  // not observations. Comparing them would report untouched surfaces as regressions. The gate
  // discloses a coverage gap for that case so the verdict cannot be a green we cannot support.
  const countsAreObserved = (basis: Finding['identityBasis']): boolean =>
    basis === 'count' || input.floor.version >= 2;

  const findings: Finding[] = [];
  const staleIdentities: Differential['staleIdentities'] = [];
  const unconfirmed: UnconfirmedPaydown[] = [];
  for (const [key, f] of byIdentity) {
    const floor = floorByKey.get(key);
    if (!floor) { findings.push({ ...f, status: 'new' }); continue; }
    if (countsAreObserved(f.identityBasis)) {
      const now = countByGroup.get(key) ?? 0;
      // More barriers at this identity than the floor accepted means new debt.
      findings.push({ ...f, status: now > floor.count ? 'new' : 'carried' });
      // Fewer than the floor accepted is headroom, and headroom is DISCLOSED, NEVER BLOCKING.
      //
      // What headroom is: the recorded count is a high-water mark that only `usabl floor prune`
      // lowers, so once a barrier at a floored identity is fixed and the entry is not re-armed,
      // the difference is room a new barrier can take. It arrives, fills the freed slot, keeps the
      // tally at or under the recorded count, and is marked carried. That is a real hole, it is
      // open until the floor is re-armed, and usabl cannot close it by counting.
      //
      // Why this does not block, decided against a real brownfield floor: several collapsed
      // identities on that application count icon buttons in table rows, one entry standing at 15.
      // The count therefore tracks how many rows the live application happens to render, and a
      // jobs list or a user list changes size on its own. Blocking on "below the recorded count"
      // would fail an unchanged codebase whenever a list came back one row shorter, the operator
      // would prune, and the next run with one more row would report a new barrier. That is
      // flapping on dynamic content, and it would make the ratchet unusable on exactly the kind of
      // application it exists for. A verdict that moves with row counts is worse than a disclosed
      // hole, because nobody keeps reading a gate that cries wolf.
      //
      // So the finding stays carried, the verdict is untouched, and every surface says the floor
      // is ahead of what is here and names the command that re-arms it. The operator, not the row
      // count, decides when to close it.
      // None at all is absence, decided below with the other absent identities: an advisory
      // draft at a floored identity is not one of the barriers the floor counts.
      if (now > 0 && now < floor.count) {
        staleIdentities.push({ screenId: f.screenId, rule: f.rule, recorded: floor.count, observed: now });
      }
    } else {
      findings.push({ ...f, status: 'carried' });
    }
  }

  // Disappeared identities are `fixed`: shown, never gating, never a silent pass. But only when the
  // screen was actually measured this run. A floored identity is absent from the drafts either
  // because the barrier is gone or because nobody scanned its screen, and those are opposite facts.
  // cleanlyScannedScreens is the first signal that separates them, so an identity whose screen is not
  // in it is omitted rather than claimed fixed: making no claim about a screen you did not measure is
  // the honest default, and it matches the rule that silence is not evidence. Omitting cannot
  // manufacture a green. A scanned-but-gapped screen already carries its gap into the verdict, and an
  // out-of-scope screen is one the receipt makes no claim about at all, so neither reads as clean.
  //
  // A clean scan is still not enough on its own. A screen whose header mounts and whose content
  // silently fails to mount has no gap, so it is in cleanlyScannedScreens, and every floored
  // identity in the missing content is absent. So an absent identity is `fixed` only when the run
  // shows its part of the page rendered: the screen's readiness signal held, or the identity's own
  // element, by path or by accessible name, was met by the walk or by a check. A counted identity
  // names no element, so only the signal can confirm it. Without that evidence the identity is not
  // claimed fixed: it gets no finding, as on a screen nobody scanned, keeps its place on the floor,
  // and is disclosed in floorUnconfirmed. Both tests are presence tests on sets, so the result does
  // not depend on order.
  for (const e of floorByKey.values()) {
    // A count of 0 accepts no accessibility barrier, so its absence pays nothing down and is never fixed.
    if (e.count === 0) continue;
    if (!floorEntryAbsent(e, countByGroup)) continue;
    if (!input.cleanlyScannedScreens.has(e.screenId)) continue;
    if (!paydownConfirmed(e, input.renderEvidence?.get(e.screenId))) {
      unconfirmed.push({ screenId: e.screenId, rule: e.rule, elementKey: e.elementKey, count: e.count });
      continue;
    }
    // Absent is the largest headroom there is, not the absence of headroom. The entry still holds
    // capacity for every barrier it recorded until a prune removes it, so a barrier arriving here
    // before that lands at a tally at or under the accepted count and is marked carried, which is
    // the exact window this disclosure exists for. Reporting it only when at least one barrier
    // survived would have hidden the widest case.
    if (countsAreObserved(e.identityBasis) && e.count > 0) {
      staleIdentities.push({ screenId: e.screenId, rule: e.rule, recorded: e.count, observed: 0 });
    }
    findings.push({
      rule: e.rule, layer: e.layer, severity: 'minor', evidenceClass: 'deterministic',
      screenId: e.screenId, elementPath: '', elementName: null, role: null,
      // Surfaces render these fields. Blank strings look like a missing finding,
      // not a paid-down identity the operator still needs to prune from the floor.
      whatUserExperiences: 'This previously accepted finding is no longer present on the surface.',
      why: 'The identity is on the evidence floor and was not observed in this run.',
      fix: 'Remove this identity from the evidence floor after review so a reintroduced accessibility barrier can gate as new.',
      evidence: {}, confidence: 'fail',
      elementKey: e.elementKey, identityBasis: e.identityBasis, status: 'fixed',
    });
  }

  return {
    findings: sortBy(applyWaivers(findings, input.waivers, input.now), findingKey),
    staleIdentities: [...staleIdentities].sort(byHeadroom),
    // Sorted by the whole identity, so no two entries tie and the per-screen sums below always add
    // in the same order, even where a sum is past the range a number holds exactly.
    unconfirmed: sortBy(unconfirmed, (u) => identityKey(u)),
  };
}

/**
 * A total order over headroom entries. The screen and rule key comes first, so entries that differ
 * there keep the order they always had. Two entries on one screen under one rule (different
 * elements) used to tie and keep the order they arrived in, so the list moved with input order.
 * Every field decides now, strings by code unit and counts by value, so only entries equal on every
 * field can tie, and those are interchangeable.
 */
function byHeadroom(a: FloorHeadroom, b: FloorHeadroom): number {
  return (
    compareCodeUnits(`${a.screenId}|${a.rule}`, `${b.screenId}|${b.rule}`) ||
    compareCodeUnits(a.screenId, b.screenId) ||
    compareCodeUnits(a.rule, b.rule) ||
    a.recorded - b.recorded ||
    a.observed - b.observed
  );
}

/**
 * How many deterministic drafts landed on each identity this run.
 *
 * The floor counts deterministic barriers only, because that is what `usabl baseline` writes, so
 * this is the tally a floor entry is compared against, and absence is read off it too. The gate,
 * prune, and baseline all count this way, so they cannot disagree about whether an identity is
 * still there. An advisory draft at a floored identity does not count: it is not one of the
 * barriers the floor recorded.
 */
export function deterministicCountsByIdentity(
  drafts: readonly Draft[],
  scheme: IdentityScheme = 'row-scoped',
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const draft of drafts) {
    if (!GATES(draft.evidenceClass)) continue;
    // Keyed with the scheme of the floor the counts are compared with, as the findings are.
    const key = identityKey({ screenId: draft.screenId, rule: draft.rule, elementKey: computeIdentity(draft, scheme).elementKey });
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** A floor entry is absent when this run saw no deterministic barrier at its identity. */
export function floorEntryAbsent(entry: FloorEntry, counts: ReadonlyMap<string, number>): boolean {
  return (counts.get(identityKey(entry)) ?? 0) === 0;
}

/**
 * Whether this run shows the part of the page that held a floored identity rendered.
 *
 * The one rule for what counts as confirmed. The gate reads it to decide `fixed`, and `usabl floor
 * prune` and `usabl baseline` read it to decide which absent entries they may drop, so the floor a
 * command writes and the claim a run makes cannot disagree.
 */
export function paydownConfirmed(entry: FloorEntry, evidence: RenderEvidence | undefined): boolean {
  if (evidence === undefined) return false;
  if (evidence.signalHeld) return true;
  const slot = identitySlot(entry);
  return slot !== null && evidence.elementSlots.has(slot);
}

export function findingKey(f: Finding): string {
  return `${f.screenId}|${f.layer}|${f.rule}|${f.elementKey ?? 'count'}`;
}

/**
 * The approval line, carrying the accessibility outcome it used to discard.
 *
 * The gate already ran the accessibility side before reaching this branch, and already carries its
 * findings, verdict and exit code through. Only the summary was dropped, so a run that diverged
 * policy and also failed to reach some screens said nothing about the second fact. Nobody was
 * misled about why they were blocked, because the guarded path is the block and the line names it.
 * They were left to meet the incomplete coverage on the next run instead.
 *
 * The accessibility half is the untouched accessibility summary, not a second phrasing of it. That
 * keeps one source for the coverage count and gives the line a property worth having: it is the
 * same text the run will print once the approval lands and policy stops diverging.
 *
 * A run with no UI-touching file has no accessibility verdict and no coverage claim, so the clause
 * is omitted rather than filled with "nothing to check". This is the same rule the accessibility
 * summary already follows for a clean run, where inventing "0 gap(s)" would teach the reader to
 * skip the clause on the runs where it carries something.
 *
 * A requirements file that could not be loaded is named on its own. It used to be counted as a
 * changed path, so the line said a file changed when it only failed to load. The count is changed
 * paths only.
 */
function approvalSummary(
  divergedPaths: number,
  requirementsUnloaded: boolean,
  accessibility: { verdict: AccessibilityVerdict | null; summary: string },
): string {
  const reasons = [
    ...(divergedPaths > 0 ? [`${divergedPaths} guarded path(s) changed`] : []),
    ...(requirementsUnloaded ? ['the requirements could not be loaded'] : []),
  ];
  const head = `approval required: ${reasons.join('; ')}`;
  if (accessibility.verdict === null) {
    return head;
  }
  return `${head}; accessibility ${accessibility.summary}`;
}

/**
 * The one line an operator is most likely to read, and the only one a model is given on the stop
 * hook and the self check. Every number in it has to mean what the verdict means.
 *
 * It used to count the deterministic findings that were neither waived nor fixed and call them
 * gating. That set holds carried debt, which does not gate, so a verified run carrying an
 * accepted floor read "verified: 29 gating finding(s)" while the panel under it said none of the
 * 29 blocked anything. Two lines on one screen disagreed, and this one is labelled as the gate's
 * own sentence, so it was the one that got believed. The count is now the blocking set, the same
 * set the verdict was decided from, and accepted debt is named separately as recorded.
 *
 * The blocking count is printed in two parts, because the two kinds of blocking finding mean
 * different things to a person. A new failing finding is "N accessibility barrier(s) found". A new
 * finding usabl could not decide, such as an axe incomplete result, is "1 check undecided, needs a
 * person to review" or "N checks undecided, need a person to review". Both used to print as one "N
 * blocking finding(s)", so a run held back only by a check axe could not decide read as one
 * accessibility barrier found. Each part is printed only when its count is above zero. The split
 * changes words only: the verdict is still decided from the whole blocking set. The surfaces print
 * the same words through `formatBlockingSplit` in `src/output/disclosure.ts`, pinned against this
 * line by a test that drives the gate.
 *
 * "nothing blocking" rather than "0 blocking finding(s)". A zero is the answer on most runs, and
 * a line that opens with one trains the reader to skip the number on the runs where it is not
 * zero. It also cannot be misread as a verdict: the verdict word is already the first token, and
 * it is the gate's own, so this clause only ever qualifies it.
 *
 * The cause of the verdict is always on the line. A blocked run names either a blocking finding
 * or unseen coverage, so `not_covered: nothing blocking` with nothing after it cannot be built:
 * not_covered with no blocking finding means coverage was incomplete, which adds a clause.
 *
 * The recorded count is appended only when there is debt, and the gap count only when there is a
 * gap, for the same reason: inventing "0 recorded" or "0 gap(s)" on a whole run teaches the
 * reader to skip the clause on the runs where it carries something.
 *
 * Recorded counts carried and waived findings, which is exactly what the terminal report and the
 * inspector panel group under "recorded, not blocking", so the number here and the number there
 * are the same number.
 *
 * Unseen coverage is reported as one number, not two. Unresolved files are not added to the gap
 * count: both coverage planners record an unmapped file in unresolvedFiles and disclose that same
 * file as a gap, so gaps already contains every unresolved file plus the surfaces and checks that
 * failed for other reasons. Adding the two counts would report one unmapped file as two problems.
 * The per-gap breakdown, including which gaps are unmapped files, is already rendered for every
 * gap by the PR comment and the overlay.
 */
function verdictSummary(
  verdict: AccessibilityVerdict,
  found: number,
  undecided: number,
  recorded: number,
  headroom: number,
  unconfirmed: number,
  coverage: Coverage,
  overdueDebt: OverdueDebt | undefined,
): string {
  const notEvaluated = notEvaluatedCounts(coverage);
  const clauses: string[] = [];
  if (found > 0) {
    clauses.push(`${found} accessibility barrier${found === 1 ? '' : 's'} found`);
  }
  if (undecided > 0) {
    clauses.push(undecided === 1 ? '1 check undecided, needs a person to review' : `${undecided} checks undecided, need a person to review`);
  }
  // Overdue debt on a checked screen is a cause of the block, so it is named with the others.
  const overdueBlocking = overdueBlockingClause(overdueDebt);
  if (overdueBlocking !== null) {
    clauses.push(overdueBlocking);
  }
  if (clauses.length === 0) {
    clauses.push('nothing blocking');
  }

  if (recorded > 0) {
    clauses.push(`${recorded} recorded`);
  }
  // Named as a relation, not as work. "To re-arm" would presume the barriers were fixed, and this
  // count cannot tell that from a table rendering fewer rows today. "Ahead of this run" is what was
  // actually observed, and it matches the heading the terminal prints. It is neither a barrier nor
  // a gap and it does not move the verdict. It appears on a verified run, which is the point: that
  // is when the floor drifts ahead of the application and nothing else would say so.
  if (headroom > 0) {
    clauses.push(`${headroom} floor entr${headroom === 1 ? 'y' : 'ies'} ahead of this run`);
  }
  // Barriers the floor records that this run did not see on a screen it cannot show rendered. Like
  // headroom, it does not move the verdict and appears on a verified run, which is where it matters.
  if (unconfirmed > 0) {
    clauses.push(`${unconfirmed} recorded accessibility barrier${unconfirmed === 1 ? '' : 's'} not seen, not claimed fixed`);
  }
  // Overdue debt on a screen this run did not check. A warning: it never moves the verdict.
  const overdueWarning = overdueWarningClause(overdueDebt);
  if (overdueWarning !== null) {
    clauses.push(overdueWarning);
  }
  if (notEvaluated.gaps > 0) {
    clauses.push(`${notEvaluated.gaps} gap(s)`);
  } else if (notEvaluated.unresolvedFiles > 0) {
    // Unreachable while every unmapped file is also disclosed as a gap, which is what both
    // planners do today. It is written out rather than assumed so that the guarantee this
    // function owes the operator, that a blocked run always names its cause, does not rest on a
    // rule enforced in another module.
    clauses.push(`${notEvaluated.unresolvedFiles} unmapped file(s)`);
  }
  return `${verdict}: ${clauses.join(', ')}`;
}
