/**
 * The role check on each keyboard walk stop: rule voicing/stop-no-role. A screen reader speaks the
 * focused control's name and role at a Tab stop. The walk's own rule checks the name of an
 * interactive role, and axe checks the names of widget roles. This check adds the role half: a stop
 * whose role is generic, none, or presentation tells the user nothing about what the element does.
 *
 * During the walk it judges each stop from the node the walk already read and makes no wait and no
 * read of its own, so the walk's own stops and drafts are the same with it and without it. A stop
 * that fails is recorded. Once the walk has ended, the check waits once and reads each recorded
 * element again by its path, without moving focus, for a role a script sets just after focus.
 *
 * Its drafts are preview unless a person promotes the stop-role class in the trusted config. A stop
 * it cannot judge is an unverified gap that names the reason, never a finding and never a pass. Its
 * evidence holds the stop number and the role only, never the name, a value, or nearby text.
 *
 * Promoted, each draft also carries its table row, read after the walk from the element the read by
 * path confirmed by key, before any later provider can change the page. A draft whose element was
 * not confirmed carries the reason no row was read, never a row read later by path.
 */
import type { AxNode, Draft, ElementTarget, Fact, Page, StopElementFacts, TargetAxRead } from '../../contracts/index.js';
import { scrubString } from '../../surfaces/scrub.js';
import { readRowAtKey, ROW_READ_KEY, type CarriedRow } from '../row-scope.js';

export const STOP_ROLE_RULE = 'voicing/stop-no-role';

// The promotion class. It is not the contract class focus-role, because the two are calibrated apart.
export const STOP_ROLE_CLASS = 'stop-role';

// How long the check waits after the walk before it reads the failing stops again, for a role a
// script sets just after focus. One wait per walk, however many stops failed.
export const STOP_ROLE_REREAD_WAIT_MS = 300;

// The most time one walk spends reading failing stops again, counted from the end of the wait on
// the walk's own clock. A failing stop not read by then is a gap.
export const STOP_ROLE_REREAD_BUDGET_MS = 10_000;

// The roles that tell a screen reader user nothing about what an element does.
const NO_ROLE: ReadonlySet<string> = new Set(['generic', 'none', 'presentation']);

// How the walk path joins the path of each tree: see Page.activePath. CSS.escape writes a space and
// a > inside an id as escapes, so neither separator can occur inside one part.
const SHADOW_STEP = ' >> ';
const FRAME_STEP = ' >> internal:control=enter-frame >> ';

/** Why a stop was not judged. Each is a gap, never a finding and never a pass. */
export type StopRoleGap =
  | 'role read empty'
  | 'role arrived after focus'
  | 'element not found'
  | 'element not unique'
  | 'element not reachable'
  | 'element changed'
  | 'stop has no path'
  | 'role not re-read'
  | 'row not read'
  | 'editable region, spoken role not measured'
  | 'scroller without overflow'
  | 'scroll read failed';

const MANUAL_CHECK = 'Check this stop by hand with a screen reader.';

const GAP_TEXT: Record<StopRoleGap, { why: string; fix: string }> = {
  'role read empty': {
    why: 'the browser gave no role for the element, at the stop or when usabl read it again after the walk',
    fix: MANUAL_CHECK,
  },
  'role arrived after focus': {
    why: 'the element had no role when it took focus, and had one when usabl read it again after the walk. A screen reader speaks at focus, so it may not have heard the role',
    fix: 'Give the element its role before it can take focus, such as in the markup that renders it.',
  },
  'element not found': {
    why: 'after the walk, the path of the stop named no element, so the element may have left the page',
    fix: `Make the screen hold still once it has rendered, then check it again. ${MANUAL_CHECK}`,
  },
  'element not unique': {
    why: 'after the walk, the path of the stop named more than one element, so usabl could not tell which one the walk reached',
    fix: `Give the element an id that no other element on the screen has, then check it again. ${MANUAL_CHECK}`,
  },
  'element not reachable': {
    why: 'after the walk, usabl could not follow the path of the stop to the element, such as into a frame it can no longer read',
    fix: MANUAL_CHECK,
  },
  'element changed': {
    why: 'after the walk, usabl could not confirm that the path of the stop still names the element the walk reached. The page may have put a new element in its place',
    fix: `Make the screen hold still once it has rendered, then check it again. ${MANUAL_CHECK}`,
  },
  'stop has no path': {
    why: 'the walk could not compute a path for this stop, so usabl could not read the element again after the walk',
    fix: MANUAL_CHECK,
  },
  'role not re-read': {
    why: `after the walk, usabl reads each stop with no role again, to see whether a role arrived late, and it spends at most ${STOP_ROLE_REREAD_BUDGET_MS} ms on those reads. That time ran out before this stop, so it was not checked for a role that arrives late`,
    fix: `${MANUAL_CHECK} Or fix the stops reported before this one, then check the screen again.`,
  },
  'row not read': {
    why: 'after the walk, usabl found the element again, but could not read the table row it sits in. Without the row, usabl cannot tell this stop apart from a stop in another row',
    fix: `Make the screen hold still once it has rendered, then check it again. ${MANUAL_CHECK}`,
  },
  'editable region, spoken role not measured': {
    why: 'the element is an editable region with no role. A screen reader usually speaks such a region as an edit field, and usabl has not measured what readers say there',
    fix: `Give the element role="textbox" so every screen reader says it is an edit field. ${MANUAL_CHECK}`,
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

/**
 * The target a walk path names: one entry per document, split where the path enters a frame, and in
 * each entry the selectors split where it enters a shadow root. Null for an empty path, which names
 * nothing.
 */
export function walkPathTarget(path: string): ElementTarget | null {
  if (path === '') return null;
  return path.split(FRAME_STEP).map((level) => level.split(SHADOW_STEP));
}

/** Where one stop sits in the walk. */
export interface StopRolePlace {
  // The walk's path for the stop, the same path every walk draft uses.
  elementPath: string;
  // The path the step runner read when Tab landed here. Empty when it could not be read.
  focusPath: string;
  // The key of the focused element at the stop (Page.activeElementKey). Null when it could not be
  // read, and then no read after the walk can be matched to the element.
  key: string | null;
  // The stop, counted from 1.
  stop: number;
}

function roleEvidence(role: string | null): { role?: Fact } {
  return role === null ? {} : { role: { value: role, source: 'ax-tree', fromTree: true } };
}

function isEditable(node: AxNode): boolean {
  const editable = node.states['editable'];
  return editable === true || (typeof editable === 'string' && editable !== '' && editable !== 'false');
}

type Judgment = { kind: 'pass' } | { kind: 'finding'; role: string } | { kind: 'gap'; reason: StopRoleGap; role: string | null };

// What the stop as read at focus says: a pass, a gap, or a role that needs the read after the walk
// before it can be a finding.
function atFocus(node: AxNode, element: StopElementFacts | null): Judgment | { kind: 'later'; role: string } {
  const role = node.role;
  if (role === null) return { kind: 'gap', reason: 'role read empty', role: null };
  if (!NO_ROLE.has(role)) return { kind: 'pass' };
  // An editable region is usually spoken as an edit field. Nothing here has measured that yet.
  if (isEditable(node)) return { kind: 'gap', reason: 'editable region, spoken role not measured', role };
  if (element === null) return { kind: 'gap', reason: 'scroll read failed', role };
  // A frame's role is the frame's, and its name is axe's frame-title rule.
  if (element.frame) return { kind: 'pass' };
  // Focused content, not a widget: Chromium focuses an overflow region on its own.
  if (element.scrolls) return { kind: 'pass' };
  if (element.scrollSetUp) return { kind: 'gap', reason: 'scroller without overflow', role };
  return { kind: 'later', role };
}

const UNREADABLE_GAP: Record<Extract<TargetAxRead, { kind: 'unreadable' }>['reason'], StopRoleGap> = {
  'element-missing': 'element not found',
  'element-multiple': 'element not unique',
  'frame-unreadable': 'element not reachable',
  'selector-invalid': 'element not reachable',
};

// What the read after the walk found: the judgment, and the target and key of the element when the
// read confirmed it is the element the walk reached. Only a confirmed element can have its row read.
type AfterWalk = { judgment: Judgment; confirmed: { target: ElementTarget; key: string } | null };

// The read of a recorded stop's element by its path, after the walk. The role it had at focus stays
// the role the draft reports.
async function afterWalk(page: Page, place: StopRolePlace, role: string): Promise<AfterWalk> {
  const gap = (reason: StopRoleGap): AfterWalk => ({ judgment: { kind: 'gap', reason, role }, confirmed: null });
  const target = walkPathTarget(place.focusPath);
  if (target === null) return gap('stop has no path');
  let read: TargetAxRead;
  try {
    read = await page.axAtTarget(target);
  } catch {
    return gap('role read empty');
  }
  if (read.kind === 'unreadable') return gap(UNREADABLE_GAP[read.reason] ?? 'element not reachable');
  // A path built from positions can name a new element once the page has changed. Its role says
  // nothing about the element the walk reached, so a key that does not match is a gap, not a guess.
  if (place.key === null || read.key !== place.key) return gap('element changed');
  const confirmed = { target, key: place.key };
  const again = read.node;
  const judged = (judgment: Judgment): AfterWalk => ({ judgment, confirmed });
  if (again === null || again.role === null) return judged({ kind: 'gap', reason: 'role read empty', role });
  if (!NO_ROLE.has(again.role)) return judged({ kind: 'gap', reason: 'role arrived after focus', role });
  if (isEditable(again)) return judged({ kind: 'gap', reason: 'editable region, spoken role not measured', role });
  return judged({ kind: 'finding', role });
}

// The row reads that found no row for the element, as against a row that was read and cannot be
// told apart, which row scope discloses on its own.
const ROW_NOT_READ: ReadonlySet<string> = new Set(['read-failed', 'element-missing', 'element-multiple', 'frame-unreadable', 'selector-invalid']);

const rowNotRead = (row: CarriedRow): boolean => row.kind === 'unkeyed' && ROW_NOT_READ.has(row.reason);

// The row a promoted draft carries when its element was not confirmed after the walk, so no row was
// read from it. It names why, and row scope discloses it as a gap. It is never a row read by path.
function unreadRow(judgment: Exclude<Judgment, { kind: 'pass' }>): CarriedRow {
  if (judgment.kind === 'gap') {
    switch (judgment.reason) {
      case 'element not found':
      case 'element changed':
      case 'stop has no path':
        return { kind: 'unkeyed', reason: 'element-missing' };
      case 'element not unique':
        return { kind: 'unkeyed', reason: 'element-multiple' };
      default:
        break;
    }
  }
  return { kind: 'unkeyed', reason: 'read-failed' };
}

/** The walk's clock and wait, so tests can run the check without real time. */
export interface StopRoleClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

type Recorded = { place: StopRolePlace; judgment: Judgment } | { place: StopRolePlace; later: string };

/** The role check of one walk. See makeStopRoleCheck. */
export interface StopRoleCheck {
  // Judges one stop from what the walk read there. It reads nothing and waits for nothing.
  atStop(place: StopRolePlace, node: AxNode, element: StopElementFacts | null): void;
  // Once the walk has ended: one wait, the reads by path, and the drafts, in stop order.
  finish(page: Page, clock: StopRoleClock): Promise<Draft[]>;
}

/**
 * The role check of one walk on one screen. Promoted, its drafts are deterministic, and each carries
 * the row read in finish from the element the read by path confirmed. Row scope reads nothing for
 * them by path. The check adds no read inside the walk, so it cannot cut the walk short.
 */
export function makeStopRoleCheck(screenId: string, promoted: boolean): StopRoleCheck {
  const recorded: Recorded[] = [];

  const evidenceClass = promoted ? 'deterministic' : 'preview';

  // The row a promoted draft carries: the one read from its confirmed element, or the reason none was.
  const rowFields = (judgment: Exclude<Judgment, { kind: 'pass' }>, row: CarriedRow | null): Record<string, unknown> =>
    promoted ? { [ROW_READ_KEY]: row ?? unreadRow(judgment) } : {};

  const draftOf = (place: StopRolePlace, judgment: Exclude<Judgment, { kind: 'pass' }>, row: CarriedRow | null): Draft => {
    // The role is one of the browser's own role words, but it reaches output, so it is scrubbed too.
    const role = judgment.role === null ? null : scrubString(judgment.role);
    const base = {
      rule: STOP_ROLE_RULE,
      layer: 'voicing',
      severity: 'serious',
      evidenceClass,
      screenId,
      elementPath: place.elementPath,
      elementName: null,
      role,
    } as const;
    if (judgment.kind === 'finding') {
      return {
        ...base,
        whatUserExperiences:
          'A screen reader user who tabs to this element hears no role, so they cannot tell what it is or what it does.',
        why: `Tab stop ${place.stop} has the role "${role ?? ''}" in the accessibility tree, which tells assistive technology nothing about what the element does.`,
        fix: FINDING_FIX,
        evidence: { ...roleEvidence(role), extra: { stop: place.stop, ...rowFields(judgment, row) } },
        confidence: 'fail',
      };
    }
    const text = GAP_TEXT[judgment.reason];
    return {
      ...base,
      whatUserExperiences: `Whether a screen reader user hears a role at Tab stop ${place.stop} is unknown.`,
      why: `usabl could not judge the stop: ${text.why}.`,
      fix: text.fix,
      evidence: { ...roleEvidence(role), extra: { stop: place.stop, reason: judgment.reason, ...rowFields(judgment, row) } },
      confidence: 'unverified',
    };
  };

  return {
    atStop(place, node, element) {
      const first = atFocus(node, element);
      if (first.kind === 'pass') return;
      recorded.push(first.kind === 'later' ? { place, later: first.role } : { place, judgment: first });
    },

    async finish(page, clock) {
      if (recorded.some((entry) => 'later' in entry)) {
        await clock.sleep(STOP_ROLE_REREAD_WAIT_MS);
      }
      const started = clock.now();
      const drafts: Draft[] = [];
      for (const entry of recorded) {
        let judgment: Judgment;
        let row: CarriedRow | null = null;
        if (!('later' in entry)) {
          judgment = entry.judgment;
        } else if (clock.now() - started >= STOP_ROLE_REREAD_BUDGET_MS) {
          judgment = { kind: 'gap', reason: 'role not re-read', role: entry.later };
        } else {
          const read = await afterWalk(page, entry.place, entry.later);
          judgment = read.judgment;
          // Promoted, the row is read now, from the element the key just confirmed. Row scope runs
          // after every other provider, which may have moved the rows, so a path read then could
          // name a cell of another row, and an accepted entry there would carry this one.
          if (promoted && read.confirmed !== null) {
            row = await readRowAtKey(page, read.confirmed.target, read.confirmed.key);
            if (judgment.kind === 'finding' && rowNotRead(row)) {
              judgment = { kind: 'gap', reason: 'row not read', role: judgment.role };
            }
          }
        }
        if (judgment.kind !== 'pass') drafts.push(draftOf(entry.place, judgment, row));
      }
      return drafts;
    },
  };
}
