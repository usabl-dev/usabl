/**
 * The role check on each keyboard walk stop: rule voicing/stop-no-role. A screen reader speaks the
 * focused control's name and role at a Tab stop. The walk's own rule checks the name of an
 * interactive role, and axe checks the names of widget roles. This check adds the role half: a stop
 * whose role is generic, none, or presentation tells the user nothing about what the element does.
 *
 * It runs inside the walk's stop loop, on the node the walk already read, and adds no Tab. Its
 * drafts are preview unless a person promotes the stop-role class in the trusted config. A stop it
 * cannot judge is an unverified gap that names the reason, never a finding and never a pass. Its
 * evidence holds the stop number and the role only, never the name, a value, or nearby text.
 */
import type { AxNode, Draft, Fact, Page, StopElementFacts } from '../../contracts/index.js';
import { scrubString } from '../../surfaces/scrub.js';
import { readFocusedRow, ROW_READ_KEY } from '../row-scope.js';

export const STOP_ROLE_RULE = 'voicing/stop-no-role';

// The promotion class. It is not the contract class focus-role, because the two are calibrated apart.
export const STOP_ROLE_CLASS = 'stop-role';

// How long the check waits before it reads a failing stop again, for a role a script sets just after
// focus. One wait per failing stop, outside the walk's own time budget.
export const STOP_ROLE_REREAD_WAIT_MS = 300;

// The most waiting one walk spends on second reads. A failing stop past it is a gap.
export const STOP_ROLE_REREAD_CAP_MS = 3_000;

// The roles that tell a screen reader user nothing about what an element does.
const NO_ROLE: ReadonlySet<string> = new Set(['generic', 'none', 'presentation']);

/** Why a stop was not judged. Each is a gap, never a finding and never a pass. */
export type StopRoleGap =
  | 'role read empty'
  | 'role arrived after focus'
  | 'focus moved before re-read'
  | 'role not re-read'
  | 'scroller without overflow'
  | 'scroll read failed';

const MANUAL_CHECK = 'Check this stop by hand with a screen reader.';

const GAP_TEXT: Record<StopRoleGap, { why: string; fix: string }> = {
  'role read empty': {
    why: 'the browser gave an accessibility node for the element but no role',
    fix: MANUAL_CHECK,
  },
  'role arrived after focus': {
    why: 'the element had no role when it took focus, and had one a moment later. A screen reader speaks at focus, so it may not have heard the role',
    fix: 'Give the element its role before it can take focus, such as in the markup that renders it.',
  },
  'focus moved before re-read': {
    why: 'focus moved to another element before the element could be read again',
    fix: MANUAL_CHECK,
  },
  'role not re-read': {
    why: `the walk had already spent its ${STOP_ROLE_REREAD_CAP_MS} ms for second reads, so this stop was not read again`,
    fix: 'Fix the stops reported before this one, then check the screen again.',
  },
  'scroller without overflow': {
    why: 'the element is set up to scroll but holds nothing to scroll now, so usabl cannot tell a scroll container from a control with no role',
    fix: `${MANUAL_CHECK} A scroll container is not a finding. Anything else needs a role.`,
  },
  'scroll read failed': {
    why: 'the read that tells a scroll container from other content failed',
    fix: MANUAL_CHECK,
  },
};

const FINDING_FIX = 'Use a native control, or give the element the role it acts as, so a screen reader can say what it is.';

/** Where one stop sits in the walk, and how its drafts are made. */
export interface StopRolePlace {
  screenId: string;
  // The walk's path for the stop, the same path every walk draft uses.
  elementPath: string;
  // The stop, counted from 1.
  stop: number;
  promoted: boolean;
}

function roleEvidence(role: string | null): { role?: Fact } {
  return role === null ? {} : { role: { value: role, source: 'ax-tree', fromTree: true } };
}

function findingDraft(place: StopRolePlace, role: string): Draft {
  return {
    rule: STOP_ROLE_RULE,
    layer: 'voicing',
    severity: 'serious',
    evidenceClass: place.promoted ? 'deterministic' : 'preview',
    screenId: place.screenId,
    elementPath: place.elementPath,
    elementName: null,
    role,
    whatUserExperiences:
      'A screen reader user who tabs to this element hears no role, so they cannot tell what it is or what it does.',
    why: `Tab stop ${place.stop} has the role "${role}" in the accessibility tree, which tells assistive technology nothing about what the element does.`,
    fix: FINDING_FIX,
    evidence: { ...roleEvidence(role), extra: { stop: place.stop } },
    confidence: 'fail',
  };
}

function gapDraft(place: StopRolePlace, role: string | null, reason: StopRoleGap): Draft {
  const text = GAP_TEXT[reason];
  return {
    rule: STOP_ROLE_RULE,
    layer: 'voicing',
    severity: 'serious',
    evidenceClass: place.promoted ? 'deterministic' : 'preview',
    screenId: place.screenId,
    elementPath: place.elementPath,
    elementName: null,
    role,
    whatUserExperiences: `Whether a screen reader user hears a role at Tab stop ${place.stop} is unknown.`,
    why: `usabl could not judge the stop: ${text.why}.`,
    fix: text.fix,
    evidence: { ...roleEvidence(role), extra: { stop: place.stop, reason } },
    confidence: 'unverified',
  };
}

/** What the check needs from the walk at one stop, beside the page. */
export interface StopRoleRead {
  node: AxNode;
  // The path the step runner read when Tab landed here, before the walk made it a stop path.
  focusPath: string;
  element: StopElementFacts | null;
}

/**
 * The second-read budget of one walk, and the time it spent, which the walk adds to its deadline.
 * The budget is counted in whole waits, so the outcome never depends on how long a read took.
 */
export interface StopRoleBudget {
  waitsLeft: number;
  spentMs: number;
}

export function makeStopRoleBudget(): StopRoleBudget {
  return { waitsLeft: Math.floor(STOP_ROLE_REREAD_CAP_MS / STOP_ROLE_REREAD_WAIT_MS), spentMs: 0 };
}

type Judgment = { kind: 'pass' } | { kind: 'finding'; role: string } | { kind: 'gap'; reason: StopRoleGap; role: string | null };

// What the stop as read says, before any second read: a pass, a gap, or a role that needs the
// second read before it can be a finding.
function firstLook(read: StopRoleRead): Judgment | { kind: 're-read'; role: string } {
  const role = read.node.role;
  if (role === null) return { kind: 'gap', reason: 'role read empty', role: null };
  if (!NO_ROLE.has(role)) return { kind: 'pass' };
  const element = read.element;
  if (element === null) return { kind: 'gap', reason: 'scroll read failed', role };
  // A frame's role is the frame's, and its name is axe's frame-title rule.
  if (element.frame) return { kind: 'pass' };
  // Focused content, not a widget: Chromium focuses an overflow region on its own.
  if (element.scrolls) return { kind: 'pass' };
  if (element.scrollSetUp) return { kind: 'gap', reason: 'scroller without overflow', role };
  return { kind: 're-read', role };
}

// The second read of a failing stop, after one wait, once the budget allows it. Focus must still be
// on the element the stop read, by the path the step runner read when Tab landed there.
async function secondLook(page: Page, read: StopRoleRead, role: string, budget: StopRoleBudget, clock: StopRoleClock): Promise<Judgment> {
  if (budget.waitsLeft <= 0) return { kind: 'gap', reason: 'role not re-read', role };
  budget.waitsLeft -= 1;
  const started = clock.now();
  try {
    await clock.sleep(STOP_ROLE_REREAD_WAIT_MS);
    if (read.focusPath === '' || (await page.activePath()) !== read.focusPath) {
      return { kind: 'gap', reason: 'focus moved before re-read', role };
    }
    const again = await page.activeNode();
    if (again === null) return { kind: 'gap', reason: 'focus moved before re-read', role };
    if (again.role === null || !NO_ROLE.has(again.role)) return { kind: 'gap', reason: 'role arrived after focus', role };
    return { kind: 'finding', role };
  } finally {
    budget.spentMs += clock.now() - started;
  }
}

/** The walk's clock and wait, so tests can run the check without real time. */
export interface StopRoleClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/**
 * The drafts of the role check for one stop: none, one finding, or one gap. A promoted draft is
 * deterministic and carries the row the stop sits in, read before the wait while focus is still on
 * the stop. A preview draft takes no row read, as row scope reads none for it.
 */
export async function checkStopRole(
  page: Page,
  place: StopRolePlace,
  read: StopRoleRead,
  budget: StopRoleBudget,
  clock: StopRoleClock,
): Promise<Draft[]> {
  const first = firstLook(read);
  if (first.kind === 'pass') return [];
  const row = place.promoted ? await readFocusedRow(page) : undefined;
  const judgment = first.kind === 're-read' ? await secondLook(page, read, first.role, budget, clock) : first;
  if (judgment.kind === 'pass') return [];
  // The role is one of the browser's own role words, but it reaches output, so it is scrubbed too.
  const role = judgment.role === null ? null : scrubString(judgment.role);
  const draft = judgment.kind === 'finding' ? findingDraft(place, role ?? '') : gapDraft(place, role, judgment.reason);
  if (row === undefined) return [draft];
  return [{ ...draft, evidence: { ...draft.evidence, extra: { ...draft.evidence.extra, [ROW_READ_KEY]: row } } }];
}
