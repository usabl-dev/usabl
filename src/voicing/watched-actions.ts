/**
 * The silent change rule on the actions a team's own Playwright test performs. The watch in
 * src/voicing/action-watch.ts observes each trusted click and each Enter or Space that activates a
 * control, and reads the page around it. This unit judges what it read, with the rule the flow loop
 * applies (judgeActionStep), plus the gaps only the watch has. Pure: what was read in, a judgment
 * and drafts out.
 *
 * Its output is helper-only. It reaches checkPage's advisory list and nothing else: never the gate,
 * a receipt, or CI. Every draft is preview, so it never decides a verdict. An action the watch
 * cannot judge is an unverified gap that names the reason, never a finding and never a pass. The
 * evidence holds the action's kind, the control's path, and counts of nodes by role. It never holds
 * page text: the scrubber removes credentials and tokens, not email addresses, so a deleted row or
 * a toast that names a person must not reach evidence at all.
 */
import type { AxTreeNode, AxTreeRead, Draft, Provider } from '../contracts/index.js';
import { scrubOutboundData } from '../surfaces/scrub.js';
import {
  GAP_TEXT,
  judgeActionStep,
  OWN_STATE_NOT_COUNTED,
  SILENT_CHANGE_FIX,
  SILENT_CHANGE_RULE,
  SILENT_CHANGE_SEEN,
  type ActionStepObservation,
  type BackgroundRegions,
  type SilentChangeGap,
} from './silent-change.js';
import type { TreeChange } from './tree-change.js';

/** The provider id checkPage runs the watch's drafts under. */
export const WATCHED_ACTIONS_PROVIDER_ID = 'watched-actions';

/** The most actions one watch judges. The actions after them are one gap together. */
export const WATCHED_ACTION_LIMIT = 50;

/** The most times one watch reads the page at rest. Past it, every later action is a gap. */
export const BASELINE_READ_LIMIT = 200;

/** How long the page must have no DOM change and no trusted input before the watch reads it at rest. */
export const WATCH_QUIET_MS = 250;

/**
 * After a key or typed text, how long the page must have had no more of either before the watch
 * reads it at rest. It is longer than common debounces, so the change a filter makes after typing
 * lands before the read. A debounce longer than this can still be credited to the next action.
 */
export const WATCH_TYPING_QUIET_MS = 1000;

/** Why a watched action was not judged. */
export type WatchGap = SilentChangeGap | 'stale baseline' | 'overlapping actions' | 'no baseline' | 'page never quiet';

/** The input that made an action: a click, or Enter or Space on a focused control. */
export type WatchedInput = 'click' | 'Enter' | 'Space';

export type WatchedOutcome =
  | { kind: 'quiet' }
  | { kind: 'finding'; change: TreeChange }
  | { kind: 'gap'; reason: WatchGap; detail: string | null };

/** One action the watch observed, and what the rule said about it. */
export interface WatchedAction {
  // 1 for the first action the watch observed, in the order they happened.
  number: number;
  // Null when the document unloaded before the watch could read the action.
  input: WatchedInput | null;
  // The control's path, computed in the watch's world when the action began. Null when the
  // document unloaded before the watch could read it.
  path: string | null;
  // The control's role in the read of the page at rest before the action, or null.
  role: string | null;
  // The control was no longer in the document when the action's window closed.
  controlLeftPage: boolean;
  outcome: WatchedOutcome;
}

/** Everything one watch observed, for checkPage. */
export interface WatchRecords {
  // The first WATCHED_ACTION_LIMIT actions, in order.
  actions: WatchedAction[];
  // How many actions came after the limit. None of them was judged.
  overflow: number;
  // How many times the page changed between two reads at rest with no trusted input between them.
  unobservedChanges: number;
}

/** The counts checkPage reports beside its result, so a test that observed nothing does not read clean. */
export interface ObservedActions {
  actions: number;
  judged: number;
  gaps: number;
}

/** What the watch read about one action, for the judgment. */
export interface WatchedActionFacts {
  // The document changed during the action: a new document, or document.open().
  navigated: boolean;
  // Another action or trusted input landed while this action's window was open.
  overlapped: boolean;
  // The read of the page at rest this action is judged against. 'none' when the action came before
  // the document's first read, 'stale' when the page changed or took input after that read, and
  // 'never quiet' once the watch has read the page at rest as many times as it may.
  baseline: 'current' | 'none' | 'stale' | 'never quiet';
  // The control sits in a closed shadow root, or could not be resolved to an element.
  controlUnreadable: boolean;
  // The nodes the acted control's aria-controls names, as the watch read them from the DOM in its own
  // world. The browser does not give that relation for ids inside a shadow root, so a disclosure in
  // a web component would otherwise not be the control speaking for itself. Absent means none.
  controls?: readonly number[];
  // For a click: the nodes the acted control names through aria-describedby that changed after the
  // click event, or that the control named only after it. Such a node is judged like any other node.
  // When the watch kept no record from the click, every node the control names is here. Absent
  // means none.
  describedChanged?: readonly number[];
  // For a click: the nodes the control the pointer just left names through aria-describedby and
  // that opened while the pointer was on it, as when the pointer moves from one control with a hint
  // straight to the next. A node shown all along is not among them. Absent means none.
  leftHints?: readonly number[];
  observation: ActionStepObservation;
  background: BackgroundRegions;
}

// Roles that name a region of the page rather than one widget. aria-controls that names one
// exempts nothing: a control cannot speak for the page around it.
const LANDMARK_ROLES: ReadonlySet<string> = new Set([
  'banner',
  'complementary',
  'contentinfo',
  'form',
  'main',
  'navigation',
  'region',
  'search',
  'RootWebArea',
  'WebArea',
]);

function ancestorIds(byId: ReadonlyMap<number, AxTreeNode>, nodeId: number): Set<number> {
  const found = new Set<number>();
  for (let parent = byId.get(nodeId)?.parentId ?? null; parent !== null && !found.has(parent); parent = byId.get(parent)?.parentId ?? null) {
    found.add(parent);
  }
  return found;
}

// Every node under one of the roots, the roots included, in one tree.
function subtreesOf(nodes: readonly AxTreeNode[], roots: ReadonlySet<number>): Set<number> {
  const byId = new Map(nodes.map((entry) => [entry.nodeId, entry]));
  const inside = new Set<number>();
  for (const entry of nodes) {
    if (roots.has(entry.nodeId)) {
      inside.add(entry.nodeId);
      continue;
    }
    for (const ancestor of ancestorIds(byId, entry.nodeId)) {
      if (roots.has(ancestor)) {
        inside.add(entry.nodeId);
        break;
      }
    }
  }
  return inside;
}

// What the watch read about the pointer around a click, for the hover rules.
interface PointerFacts {
  click: boolean;
  describedChanged: readonly number[];
  leftHints: readonly number[];
}

// Whether a node, or a node under it, is in a read and not ignored.
function shownIn(nodes: readonly AxTreeNode[], nodeId: number): boolean {
  const inside = subtreesOf(nodes, new Set([nodeId]));
  return nodes.some((entry) => inside.has(entry.nodeId) && !entry.ignored);
}

/**
 * The two reads around a watched action, with the hover rules applied. Playwright hovers before it
 * clicks, which can open a hint. A node with role tooltip is left out of both reads with everything
 * under it, for every action. The other hover rules cover a click only, since a key has no hover:
 * a node the acted control names through aria-describedby is left out, unless it changed after the
 * click event, which is no longer the hover (the press and the focus it gives come before it, and
 * stay with the hover); and a node the control the pointer just left names through
 * aria-describedby, and that opened while the pointer was on that control, is left out when it
 * closes in the window, as a hint does when the pointer leaves its control for the next one. The
 * acted control's aria-controls, as the watch read it from the DOM, joins the relation the browser
 * gives, which leaves out ids inside a shadow root. No hover rule covers the page around the
 * control: a tooltip or a described node that holds the control, or is the control, stays in, and
 * so does a described node that is a landmark. And aria-controls that names an element holding the
 * node, or a landmark, is dropped from that node's list, so the rule's own exemption for a
 * controlled panel cannot cover the page around it.
 */
function watchedTrees(
  before: AxTreeRead,
  after: AxTreeRead,
  acted: number | null,
  domControls: readonly number[],
  pointer: PointerFacts,
): { before: AxTreeRead; after: AxTreeRead } {
  if (before.kind !== 'tree' || after.kind !== 'tree') {
    return { before, after };
  }
  const landmarks = new Set<number>();
  for (const read of [before, after]) {
    for (const entry of read.nodes) {
      if (!entry.ignored && entry.role !== null && LANDMARK_ROLES.has(entry.role)) landmarks.add(entry.nodeId);
    }
  }
  const holders = (nodeId: number): Set<number> => {
    const all = new Set<number>();
    for (const read of [before, after]) {
      const byId = new Map(read.nodes.map((entry) => [entry.nodeId, entry]));
      for (const id of ancestorIds(byId, nodeId)) all.add(id);
    }
    return all;
  };
  // The acted control and every node that holds it, which no hover exemption may leave out.
  const aroundActed = acted === null ? new Set<number>() : new Set([acted, ...holders(acted)]);
  const hints = new Set<number>();
  if (acted !== null && pointer.click) {
    for (const read of [before, after]) {
      for (const id of read.nodes.find((entry) => entry.nodeId === acted)?.describedBy ?? []) hints.add(id);
    }
    for (const id of pointer.leftHints) {
      if (shownIn(before.nodes, id) && !shownIn(after.nodes, id)) hints.add(id);
    }
    for (const id of pointer.describedChanged) hints.delete(id);
  }
  for (const id of hints) {
    if (aroundActed.has(id) || landmarks.has(id)) hints.delete(id);
  }
  const filtered = (read: { documentNodeId: number | null; nodes: AxTreeNode[] }): AxTreeRead => {
    const roots = new Set(hints);
    for (const entry of read.nodes) {
      if (!entry.ignored && entry.role === 'tooltip' && !aroundActed.has(entry.nodeId)) roots.add(entry.nodeId);
    }
    const dropped = subtreesOf(read.nodes, roots);
    const nodes = read.nodes
      .filter((entry) => !dropped.has(entry.nodeId))
      .map((entry) => {
        const named = entry.nodeId === acted && domControls.length > 0 ? [...new Set([...entry.controls, ...domControls])] : entry.controls;
        if (named.length === 0) return entry;
        const around = holders(entry.nodeId);
        const controls = named.filter((id) => !around.has(id) && !landmarks.has(id));
        return controls.length === entry.controls.length && named === entry.controls ? entry : { ...entry, controls };
      });
    return { kind: 'tree', documentNodeId: read.documentNodeId, nodes };
  };
  return { before: filtered(before), after: filtered(after) };
}

/**
 * Judges one watched action. The watch's own gaps come first, in a fixed order, before anything is
 * compared: the document changed, another input overlapped the window, the page was never read at
 * rest, or read at rest only before something else changed it, and a control the watch cannot
 * read. Then the rule the flow loop applies, on the reads with the hover rules applied.
 */
export function judgeWatchedAction(facts: WatchedActionFacts): WatchedOutcome {
  const gap = (reason: WatchGap): WatchedOutcome => ({ kind: 'gap', reason, detail: null });
  if (facts.navigated) return gap('navigated');
  if (facts.overlapped) return gap('overlapping actions');
  if (facts.baseline === 'never quiet') return gap('page never quiet');
  if (facts.baseline === 'none') return gap('no baseline');
  if (facts.baseline === 'stale') return gap('stale baseline');
  if (facts.controlUnreadable) return gap('unreadable control');
  const observation = facts.observation;
  // A control the watch cannot name is never a judged step, even when nothing changed.
  if (observation.acted === null && observation.readError === null) {
    return gap(observation.step.do === 'activate' && observation.focusUnreadableBefore !== null ? 'focus unreadable' : 'unreadable control');
  }
  const trees = watchedTrees(observation.before, observation.after, observation.acted, facts.controls ?? [], {
    click: observation.step.do === 'click',
    describedChanged: facts.describedChanged ?? [],
    leftHints: facts.leftHints ?? [],
  });
  const judged = judgeActionStep({ ...observation, ...trees }, facts.background);
  if (judged.kind === 'gap') {
    return { kind: 'gap', reason: judged.reason, detail: judged.reason === 'read failed' ? observation.readError : null };
  }
  return judged;
}

// ---- drafts ----

const MANUAL_CHECK = 'Check this action by hand with a screen reader.';
const WAIT_ADVICE =
  'Wait for the visible result of each action, then call watch.settled() before the next action, so usabl reads the page at rest in between.';

// The text of each gap the watch gives. The gaps the flow loop shares keep its words, except where
// those words name a step or a selector, which a watched action does not have. The flow loop alone
// gives step not run and step threw, so their words stay as they are.
const WATCH_GAP_TEXT: Record<WatchGap, { why: string; fix: string }> = {
  ...GAP_TEXT,
  'tree over budget': { why: GAP_TEXT['tree over budget'].why, fix: MANUAL_CHECK },
  'focus unreadable': { why: GAP_TEXT['focus unreadable'].why, fix: MANUAL_CHECK },
  'replaced focus': { why: GAP_TEXT['replaced focus'].why, fix: MANUAL_CHECK },
  'announcements undecidable': { why: GAP_TEXT['announcements undecidable'].why, fix: MANUAL_CHECK },
  'background announcements': {
    why: 'the only live region messages in the window came from a live region that also wrote outside any action, so they may not come from this action',
    fix: MANUAL_CHECK,
  },
  navigated: {
    why: 'the page loaded a new document, changed its address path, or called document.open() during the action, so the reads before and after it describe different pages',
    fix: MANUAL_CHECK,
  },
  'unreadable control': {
    why: 'the control the action reached could not be read, such as one inside a closed shadow root, so usabl cannot tell which element it was',
    fix: MANUAL_CHECK,
  },
  'not settled': {
    why: 'the page was still changing at the end of the window after the action, so the read after it may be early',
    fix: `${MANUAL_CHECK} A page that stops changing soon after the action can be judged.`,
  },
  'read failed': {
    why: 'a read the check needs failed',
    fix: MANUAL_CHECK,
  },
  'stale baseline': {
    why: 'the page changed, or took input such as typing or a hover, after usabl last read it at rest and before this action began, so usabl cannot tell what the action changed',
    fix: WAIT_ADVICE,
  },
  'overlapping actions': {
    why: 'another action or input landed while the window after this action was open, so the changes of the two cannot be told apart',
    fix: WAIT_ADVICE,
  },
  'no baseline': {
    why: 'the action came before usabl first read this document at rest, so there is no read from before it to compare with',
    fix: 'Call watch.settled() after the page loads and before the first action.',
  },
  'page never quiet': {
    why: `the page changed so often that usabl read it at rest ${BASELINE_READ_LIMIT} times, the most it does on one page, so it judges no later action`,
    fix: MANUAL_CHECK,
  },
};

// Why a navigated action with no path is a gap: the document went before the control was read.
const UNLOADED_WHY = 'the document unloaded before usabl could read which control the action reached';

function describeInput(input: WatchedInput | null): string {
  if (input === null) return 'input';
  return input === 'click' ? 'click' : `${input} key`;
}

// The last sentence of a finding and of a gap, after the fixed sentences, because the path can be
// long and a surface cuts the end of a long text.
function actionSentence(entry: WatchedAction): string {
  const on = entry.path === null ? 'a control usabl could not read' : entry.path;
  return `The test's action ${entry.number} was: ${describeInput(entry.input)} on ${on}.`;
}

function actionEvidence(entry: WatchedAction): { number: number; input: WatchedInput | null; control: string | null } {
  return { number: entry.number, input: entry.input, control: entry.path };
}

function total(counts: Record<string, number>): number {
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
}

function base(entry: WatchedAction, screenId: string): Pick<Draft, 'rule' | 'layer' | 'severity' | 'evidenceClass' | 'screenId' | 'elementPath' | 'elementName' | 'role'> {
  return {
    rule: SILENT_CHANGE_RULE,
    layer: 'voicing',
    severity: 'serious',
    evidenceClass: 'preview',
    screenId,
    elementPath: entry.path ?? `action-${entry.number}`,
    elementName: null,
    role: entry.role,
  };
}

const LEFT_PAGE = ' The control left the page during the action.';

function findingDraft(entry: WatchedAction, change: TreeChange, screenId: string): Draft {
  const counts = `${total(change.added)} added, ${total(change.removed)} removed, ${total(change.changed)} changed`;
  return {
    ...base(entry, screenId),
    whatUserExperiences: `The page changed outside the control's own state after an action in the test. ${SILENT_CHANGE_SEEN} ${actionSentence(entry)}`,
    why: `The action changed the accessibility tree outside the control's own state (nodes: ${counts}). ${OWN_STATE_NOT_COUNTED}${entry.controlLeftPage ? LEFT_PAGE : ''}`,
    fix: `Check this action with a screen reader. ${SILENT_CHANGE_FIX}`,
    evidence: {
      extra: {
        action: actionEvidence(entry),
        added: change.added,
        removed: change.removed,
        changed: change.changed,
        ...(entry.controlLeftPage ? { controlLeftPage: true } : {}),
      },
    },
    confidence: 'fail',
  };
}

function gapDraft(entry: WatchedAction, reason: WatchGap, detail: string | null, screenId: string): Draft {
  const text = WATCH_GAP_TEXT[reason];
  const why = reason === 'navigated' && entry.path === null ? UNLOADED_WHY : text.why;
  return {
    ...base(entry, screenId),
    whatUserExperiences: `Whether a screen reader user hears what an action in the test changed is unknown. ${actionSentence(entry)}`,
    // The fixed sentences come before the error detail, which can be long, so a cut keeps them.
    why: `usabl could not judge the action: ${why}.${entry.controlLeftPage ? LEFT_PAGE : ''}${detail === null ? '' : ` The error was: ${detail}.`}`,
    fix: text.fix,
    evidence: { extra: { action: actionEvidence(entry), reason, ...(entry.controlLeftPage ? { controlLeftPage: true } : {}) } },
    confidence: 'unverified',
  };
}

function pageGapDraft(screenId: string, what: string, why: string, fix: string, extra: Record<string, unknown>): Draft {
  return {
    rule: SILENT_CHANGE_RULE,
    layer: 'voicing',
    severity: 'serious',
    evidenceClass: 'preview',
    screenId,
    elementPath: 'page',
    elementName: null,
    role: null,
    whatUserExperiences: what,
    why,
    fix,
    evidence: { extra },
    confidence: 'unverified',
  };
}

/**
 * The drafts for everything one watch observed, in the order the actions happened: one per action
 * that was a finding or a gap, then one gap for every action past the limit, then one gap for the
 * changes no input explained. A quiet action has no draft. Every draft leaves through the scrubber.
 */
export function watchedActionDrafts(records: WatchRecords, screenId: string): Draft[] {
  const drafts: Draft[] = [];
  for (const entry of records.actions) {
    const outcome = entry.outcome;
    if (outcome.kind === 'quiet') continue;
    drafts.push(outcome.kind === 'finding' ? findingDraft(entry, outcome.change, screenId) : gapDraft(entry, outcome.reason, outcome.detail, screenId));
  }
  if (records.overflow > 0) {
    drafts.push(
      pageGapDraft(
        screenId,
        `Whether a screen reader user hears what the test's last ${records.overflow} action(s) changed is unknown.`,
        `usabl could not judge those actions: the test performed more than ${WATCHED_ACTION_LIMIT} actions on this page, and usabl judges the first ${WATCHED_ACTION_LIMIT} only, so one watch has a bound.`,
        'Split the test, or start a new watch for the later actions.',
        { reason: 'too many actions', limit: WATCHED_ACTION_LIMIT, notJudged: records.overflow },
      ),
    );
  }
  if (records.unobservedChanges > 0) {
    drafts.push(
      pageGapDraft(
        screenId,
        'The page changed with no action from the test. usabl did not judge that change.',
        `usabl read the page at rest and found it changed ${records.unobservedChanges} time(s) with no trusted input from the test in between. A timer, a poll, or a change that came late after an action does this. So does a page script that stops an event before the watch sees it. usabl cannot tell which action, if any, caused the change.`,
        'If the page changes on a timer, check that change by hand with a screen reader. If it came from an action, wait for the page to finish changing before the next action.',
        { reason: 'unobserved change', count: records.unobservedChanges },
      ),
    );
  }
  // Page text and error messages leave through the scrubber, here as in every provider.
  return drafts.map((draft) => scrubOutboundData(draft));
}

/** The counts of what one watch observed. Every action past the limit counts as not judged. */
export function observedActions(records: WatchRecords): ObservedActions {
  const judged = records.actions.filter((entry) => entry.outcome.kind !== 'gap').length;
  const actions = records.actions.length + records.overflow;
  return { actions, judged, gaps: actions - judged };
}

/**
 * The line checkPage adds to its summary for a watch. It says how many actions were observed, so a
 * test that observed none reads "0 actions observed" rather than a clean line. When the page was
 * not confirmed as the screen, every draft was dropped, the watch's with them, and the line says so.
 */
export function watchSummaryLine(observed: ObservedActions, draftsKept: boolean): string {
  const counts =
    observed.actions === 0
      ? 'watched actions: 0 actions observed, so the silent change rule judged nothing the test did'
      : `watched actions: ${observed.actions} action(s) observed, ${observed.judged} judged, ${observed.gaps} not judged; preview, never counted in the verdict`;
  return draftsKept ? counts : `${counts}; their drafts were dropped with every other draft, because the page was not confirmed as the screen`;
}

/**
 * The provider checkPage runs for a watch, through the same seam as every provider, so a denied
 * capability or a throw is a gap. Its run reads nothing from the page: the watch was stopped before
 * any provider ran, and the provider returns what it judged.
 */
export function watchedActionsProvider(records: WatchRecords): Provider {
  return {
    id: WATCHED_ACTIONS_PROVIDER_ID,
    layer: 'voicing',
    capabilities: ['live'],
    async run(ctx) {
      return watchedActionDrafts(records, ctx.screen.id);
    },
  };
}
