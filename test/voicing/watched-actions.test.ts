/**
 * The silent change rule on the actions a Playwright test performs, without a browser. The watch
 * in the browser records each action; these tests feed the judgment and the drafts what it read.
 * The rule is the one the flow loop applies. The watch adds its own gaps, the hover rules, and
 * evidence that never carries page text.
 */
import { describe, expect, it } from 'vitest';
import type { AxTreeNode, AxTreeRead, Draft } from '../../src/contracts/index.js';
import { TEXT_CAPS } from '../../src/output/bounded-text.js';
import { runProviders } from '../../src/providers/index.js';
import { SILENT_CHANGE_RULE, type ActionStepObservation, type BackgroundRegions } from '../../src/voicing/silent-change.js';
import {
  judgeWatchedAction,
  observedActions,
  WATCHED_ACTION_LIMIT,
  watchedActionDrafts,
  watchedActionsProvider,
  watchSummaryLine,
  type WatchedAction,
  type WatchedActionFacts,
  type WatchGap,
  type WatchRecords,
} from '../../src/voicing/watched-actions.js';
import { draftsOf, testConfig } from '../helpers.js';
import { makeFakePage } from '../../src/deps/fakes.js';
import { surfaceText } from '../support/surface-text.js';

function node(nodeId: number, parentId: number | null, role: string, name: string | null, extra: Partial<AxTreeNode> = {}): AxTreeNode {
  return { nodeId, parentId, role, name, ignored: false, states: {}, busy: false, controls: [], ...extra };
}

// The body (10) holds a main landmark (2) with a Save button (3) and an empty region for results (6).
function savePage(): AxTreeNode[] {
  return [
    node(1, null, 'RootWebArea', 'Rows'),
    node(10, 1, 'generic', null, { ignored: true }),
    node(2, 10, 'main', ''),
    node(3, 2, 'button', 'Save'),
    node(4, 3, 'StaticText', 'Save'),
    node(6, 2, 'generic', ''),
  ];
}

function tree(nodes: AxTreeNode[]): AxTreeRead {
  return { kind: 'tree', documentNodeId: 1, nodes };
}

const NO_BACKGROUND: BackgroundRegions = { regions: new Set(), unknown: false };

// A mouse click on Save that added the given nodes. Focus lands on Save, the acted control, as a
// mouse click does.
function clickFacts(added: AxTreeNode[], overrides: Partial<WatchedActionFacts> = {}, observation: Partial<ActionStepObservation> = {}): WatchedActionFacts {
  return {
    navigated: false,
    overlapped: false,
    baseline: 'current',
    controlUnreadable: false,
    background: NO_BACKGROUND,
    observation: {
      step: { do: 'click', selector: '#save' },
      acted: 3,
      focusBefore: null,
      focusUnreadableBefore: null,
      focusAfter: 3,
      focusUnreadableAfter: null,
      urlBefore: 'http://127.0.0.1:5173/clusters',
      urlAfter: 'http://127.0.0.1:5173/clusters',
      before: tree(savePage()),
      after: tree([...savePage(), ...added]),
      settle: { settled: true, waitedMs: 2000 },
      drain: { texts: [], undecidable: null, sources: [] },
      readError: null,
      ...observation,
    },
    ...overrides,
  };
}

const savedText = [node(7, 6, 'StaticText', 'Saved')];

describe('judging one watched action', () => {
  it('is a finding when the action changed the page, nothing was heard, and focus stayed on the clicked control', () => {
    const outcome = judgeWatchedAction(clickFacts(savedText));
    expect(outcome.kind).toBe('finding');
  });

  it('is quiet when a live region announced the change', () => {
    const outcome = judgeWatchedAction(
      clickFacts(savedText, {}, { drain: { texts: ['Saved'], undecidable: null, sources: [{ region: 1, removalOnly: false }] } }),
    );
    expect(outcome).toEqual({ kind: 'quiet' });
  });

  it('is a background announcements gap when the only speech came from a region that wrote outside every window', () => {
    const outcome = judgeWatchedAction(
      clickFacts(savedText, { background: { regions: new Set([1]), unknown: false } }, {
        drain: { texts: ['Updated 3 s ago'], undecidable: null, sources: [{ region: 1, removalOnly: false }] },
      }),
    );
    expect(outcome).toEqual({ kind: 'gap', reason: 'background announcements', detail: null });
  });

  it('names the watch gaps in a fixed order, before anything is compared', () => {
    const all = { navigated: true, overlapped: true, baseline: 'stale' as const, controlUnreadable: true };
    expect(judgeWatchedAction(clickFacts(savedText, all))).toEqual({ kind: 'gap', reason: 'navigated', detail: null });
    expect(judgeWatchedAction(clickFacts(savedText, { ...all, navigated: false }))).toEqual({ kind: 'gap', reason: 'overlapping actions', detail: null });
    expect(judgeWatchedAction(clickFacts(savedText, { baseline: 'never quiet', controlUnreadable: true }))).toEqual({
      kind: 'gap',
      reason: 'page never quiet',
      detail: null,
    });
    expect(judgeWatchedAction(clickFacts(savedText, { baseline: 'none', controlUnreadable: true }))).toEqual({ kind: 'gap', reason: 'no baseline', detail: null });
    expect(judgeWatchedAction(clickFacts(savedText, { baseline: 'stale', controlUnreadable: true }))).toEqual({ kind: 'gap', reason: 'stale baseline', detail: null });
    expect(judgeWatchedAction(clickFacts(savedText, { controlUnreadable: true }))).toEqual({ kind: 'gap', reason: 'unreadable control', detail: null });
  });

  it('is a gap, never quiet, when the control cannot be read, even when nothing changed', () => {
    expect(judgeWatchedAction(clickFacts([], { controlUnreadable: true }))).toEqual({ kind: 'gap', reason: 'unreadable control', detail: null });
  });

  it('is a focus unreadable gap, never quiet, for a key press whose focus could not be read before it', () => {
    const outcome = judgeWatchedAction(
      clickFacts([], {}, { step: { do: 'activate' }, acted: null, focusUnreadableBefore: 'closed-shadow-root' }),
    );
    expect(outcome).toEqual({ kind: 'gap', reason: 'focus unreadable', detail: null });
  });

  it('does not count a tooltip that the hover before the click opened', () => {
    const outcome = judgeWatchedAction(clickFacts([node(8, 2, 'tooltip', 'Saves the form'), node(9, 8, 'StaticText', 'Saves the form')]));
    expect(outcome).toEqual({ kind: 'quiet' });
  });

  it('does not count what the control names through aria-describedby', () => {
    const before = savePage().map((entry) => (entry.nodeId === 3 ? { ...entry, describedBy: [8] } : entry));
    const outcome = judgeWatchedAction(
      clickFacts([], {}, {
        before: tree(before),
        after: tree([...before, node(8, 2, 'generic', ''), node(9, 8, 'StaticText', 'Opens in a new tab')]),
      }),
    );
    expect(outcome).toEqual({ kind: 'quiet' });
  });

  it('counts what the control names through aria-describedby when a key made the action, since a key has no hover', () => {
    const before = savePage().map((entry) => (entry.nodeId === 3 ? { ...entry, describedBy: [8] } : entry));
    const after = tree([...before, node(8, 2, 'generic', ''), node(9, 8, 'StaticText', 'Name is required')]);
    const outcome = judgeWatchedAction(clickFacts([], {}, { step: { do: 'activate' }, before: tree(before), after }));
    expect(outcome.kind).toBe('finding');
  });

  it('counts a node the control names through aria-describedby when it changed after the press of a click', () => {
    const before = savePage().map((entry) => (entry.nodeId === 3 ? { ...entry, describedBy: [8, 12] } : entry));
    const after = tree([...before, node(8, 2, 'generic', ''), node(9, 8, 'StaticText', 'Name is required'), node(12, 2, 'generic', ''), node(13, 12, 'StaticText', 'Saves the form')]);
    // Node 8 changed after the press; node 12, the hint the hover opened, did not.
    const outcome = judgeWatchedAction(clickFacts([], { describedChanged: [8] }, { before: tree(before), after }));
    expect(outcome).toMatchObject({ kind: 'finding', change: { added: { generic: 1, StaticText: 1 } } });
    // With no change after the press, both are what the hover opened.
    expect(judgeWatchedAction(clickFacts([], { describedChanged: [] }, { before: tree(before), after }))).toEqual({ kind: 'quiet' });
  });

  it('keeps the tooltip exemption for a key press', () => {
    const outcome = judgeWatchedAction(
      clickFacts([node(8, 2, 'tooltip', 'Saves the form'), node(9, 8, 'StaticText', 'Saves the form')], {}, { step: { do: 'activate' } }),
    );
    expect(outcome).toEqual({ kind: 'quiet' });
  });

  // The body (10) holds main (2), which holds Copy (20) with its hint (21), and Save (3). The hint
  // is shown before the action and hidden after it, as when the pointer leaves Copy for Save.
  function leavingHint(hintAfter: 'hidden' | 'shown' | 'changed'): { before: AxTreeRead; after: AxTreeRead } {
    const page = [...savePage(), node(20, 2, 'button', 'Copy', { describedBy: [21] })];
    const hint = [node(21, 2, 'generic', ''), node(22, 21, 'StaticText', 'Copies the link')];
    const after =
      hintAfter === 'hidden' ? page : hintAfter === 'shown' ? [...page, ...hint] : [...page, node(21, 2, 'generic', ''), node(22, 21, 'StaticText', 'Copied')];
    return { before: tree([...page, ...hint]), after: tree(after) };
  }

  it('does not count the hint of the control the pointer just left when it closes in a click\'s window', () => {
    const reads = leavingHint('hidden');
    expect(judgeWatchedAction(clickFacts([], { leftHints: [21] }, reads))).toEqual({ kind: 'quiet' });
    // Without the fact that the pointer just left Copy, the hint closing is a change.
    expect(judgeWatchedAction(clickFacts([], {}, reads)).kind).toBe('finding');
  });

  it('still counts the hint of the control the pointer left when it changes rather than closes, or under a key press', () => {
    expect(judgeWatchedAction(clickFacts([], { leftHints: [21] }, leavingHint('changed'))).kind).toBe('finding');
    expect(judgeWatchedAction(clickFacts([], { leftHints: [21] }, { ...leavingHint('hidden'), step: { do: 'activate' } })).kind).toBe('finding');
  });

  it('still counts other changes in the window when the hint of the control the pointer left closes', () => {
    const reads = leavingHint('hidden');
    const after = reads.after.kind === 'tree' ? tree([...reads.after.nodes, ...savedText]) : reads.after;
    const outcome = judgeWatchedAction(clickFacts([], { leftHints: [21] }, { before: reads.before, after }));
    expect(outcome).toMatchObject({ kind: 'finding', change: { added: { StaticText: 1 }, removed: {} } });
  });

  it('does not exempt a closing landmark that the control the pointer left names', () => {
    const page = [...savePage(), node(20, 2, 'button', 'Copy', { describedBy: [30] })];
    const before = tree([...page, node(30, 1, 'complementary', ''), node(31, 30, 'StaticText', 'Related links')]);
    expect(judgeWatchedAction(clickFacts([], { leftHints: [30] }, { before, after: tree(page) })).kind).toBe('finding');
  });

  it('still counts a change that is neither a tooltip nor named by aria-describedby', () => {
    const before = savePage().map((entry) => (entry.nodeId === 3 ? { ...entry, describedBy: [8] } : entry));
    const outcome = judgeWatchedAction(
      clickFacts([], {}, {
        before: tree(before),
        after: tree([...before, node(8, 2, 'generic', ''), node(11, 6, 'StaticText', 'Saved')]),
      }),
    );
    expect(outcome.kind).toBe('finding');
  });

  it('exempts nothing when aria-describedby names an element that holds the control, or a landmark', () => {
    const describing = (id: number): AxTreeNode[] => savePage().map((entry) => (entry.nodeId === 3 ? { ...entry, describedBy: [id] } : entry));
    const judged = (nodes: AxTreeNode[], added: AxTreeNode[]): string =>
      judgeWatchedAction(clickFacts([], {}, { before: tree(nodes), after: tree([...nodes, ...added]) })).kind;
    // The main landmark (2), which also holds the control.
    expect(judged(describing(2), [node(11, 6, 'StaticText', 'Saved')])).toBe('finding');
    // The body (10), which holds the control.
    expect(judged(describing(10), [node(11, 6, 'StaticText', 'Saved')])).toBe('finding');
    // A landmark that does not hold the control.
    const aside = [...describing(20), node(20, 1, 'complementary', '')];
    expect(judged(aside, [node(11, 20, 'StaticText', 'Saved')])).toBe('finding');
  });

  it('counts a change under a tooltip that holds the control', () => {
    const inside = [
      node(1, null, 'RootWebArea', 'Rows'),
      node(2, 1, 'main', ''),
      node(5, 2, 'tooltip', ''),
      node(3, 5, 'button', 'Save'),
      node(6, 5, 'generic', ''),
    ];
    const outcome = judgeWatchedAction(clickFacts([], {}, { before: tree(inside), after: tree([...inside, node(11, 6, 'StaticText', 'Saved')]) }));
    expect(outcome.kind).toBe('finding');
  });

  it('exempts the panel a disclosure controls, as the flow rule does', () => {
    const panel = (expanded: string): AxTreeNode[] => [
      node(1, null, 'RootWebArea', 'Rows'),
      node(2, 1, 'main', ''),
      node(3, 2, 'button', 'Details', { states: { expanded }, controls: [12] }),
      node(12, 2, 'generic', ''),
    ];
    const outcome = judgeWatchedAction(
      clickFacts([], {}, { before: tree(panel('false')), after: tree([...panel('true'), node(13, 12, 'StaticText', 'More')]) }),
    );
    expect(outcome).toEqual({ kind: 'quiet' });
  });

  it('exempts the panel a disclosure in a shadow root controls, from the relation the watch read in the DOM', () => {
    // The browser gives no controls relation for ids inside a shadow root, so the tree has none.
    const panel = (expanded: string): AxTreeNode[] => [
      node(1, null, 'RootWebArea', 'Rows'),
      node(2, 1, 'main', ''),
      node(20, 2, 'generic', ''),
      node(3, 20, 'button', 'Shipping', { states: { expanded } }),
    ];
    const after = tree([...panel('true'), node(12, 20, 'generic', ''), node(13, 12, 'StaticText', 'Ships in two days')]);
    expect(judgeWatchedAction(clickFacts([], { controls: [12] }, { before: tree(panel('false')), after }))).toEqual({ kind: 'quiet' });
    // Without that read, the panel's content is a change.
    expect(judgeWatchedAction(clickFacts([], {}, { before: tree(panel('false')), after })).kind).toBe('finding');
    // A relation read in the DOM that names the element holding the control exempts nothing.
    expect(judgeWatchedAction(clickFacts([], { controls: [20] }, { before: tree(panel('false')), after })).kind).toBe('finding');
  });

  it('exempts nothing when aria-controls names an element that holds the control', () => {
    const page = (expanded: string): AxTreeNode[] => [
      node(1, null, 'RootWebArea', 'Rows'),
      node(2, 1, 'generic', ''),
      node(3, 2, 'button', 'Details', { states: { expanded }, controls: [2] }),
    ];
    const outcome = judgeWatchedAction(
      clickFacts([], {}, { before: tree(page('false')), after: tree([...page('true'), node(13, 2, 'StaticText', 'More')]) }),
    );
    expect(outcome.kind).toBe('finding');
  });

  it('exempts nothing when aria-controls names a landmark', () => {
    const page = (expanded: string): AxTreeNode[] => [
      node(1, null, 'RootWebArea', 'Rows'),
      node(3, 1, 'button', 'Details', { states: { expanded }, controls: [2] }),
      node(2, 1, 'main', ''),
    ];
    const outcome = judgeWatchedAction(
      clickFacts([], {}, { before: tree(page('false')), after: tree([...page('true'), node(13, 2, 'StaticText', 'More')]) }),
    );
    expect(outcome.kind).toBe('finding');
  });
});

function action(number: number, outcome: WatchedAction['outcome'], extra: Partial<WatchedAction> = {}): WatchedAction {
  return { number, input: 'click', path: '#save', role: 'button', controlLeftPage: false, outcome, ...extra };
}

function records(actions: WatchedAction[], extra: Partial<WatchRecords> = {}): WatchRecords {
  return { actions, overflow: 0, unobservedChanges: 0, ...extra };
}

const change = { added: { StaticText: 1, status: 1 }, removed: {}, changed: {}, addedNames: ['Invited alice@example.com'] };

// The finding says what the browser showed in the time the watch looked. The check runs no screen
// reader, so the text never says what one announced, and the fix depends on what the tester hears.
// Every fixed sentence comes before the action, whose path can be long, so a surface that cuts the
// text at its cap cuts the path and keeps the sentences that limit the claim.
const WATCHED_CHANGED = "The page changed outside the control's own state after an action in the test.";
const WATCHED_SAW =
  'In the time the check watched, it saw no live region message, no focus move to a named element with a role other than generic or none, and no new name on the control while that control had focus.';
const WATCHED_NO_SCREEN_READER = 'The check does not run a screen reader, so it cannot say what one announced.';
const WATCHED_EXPERIENCE = `${WATCHED_CHANGED} ${WATCHED_SAW} ${WATCHED_NO_SCREEN_READER} The test's action 1 was: click on #save.`;
const WATCHED_FIX =
  'Check this action with a screen reader. If the screen reader does not announce the outcome, announce the outcome in a live region that is shown, or move focus to a control whose name states the outcome. When a modal is open, put the live region inside the modal.';
// A control path of 300 characters, as a path read from a deep page can be.
const LONG_PATH = `${'div:nth-child(2) > '.repeat(15)}button#save-row`;

function watchedWhy(counts: string): string {
  return `The action changed the accessibility tree outside the control's own state (nodes: ${counts}). The check does not count a change to the control's own state, such as aria-expanded, and a screen reader may announce that change.`;
}

describe('the drafts of a watch', () => {
  it('gives a finding as a preview fail draft on the control, with counts and no page text', () => {
    const drafts = watchedActionDrafts(records([action(1, { kind: 'finding', change })]), 'clusters');
    expect(drafts).toHaveLength(1);
    const draft = drafts[0] as Draft;
    expect(draft).toMatchObject({
      rule: SILENT_CHANGE_RULE,
      layer: 'voicing',
      severity: 'serious',
      evidenceClass: 'preview',
      confidence: 'fail',
      screenId: 'clusters',
      elementPath: '#save',
      elementName: null,
      role: 'button',
    });
    expect(draft.evidence.extra).toEqual({
      action: { number: 1, input: 'click', control: '#save' },
      added: { StaticText: 1, status: 1 },
      removed: {},
      changed: {},
    });
    expect(draft.fix).toBe(WATCHED_FIX);
    expect(draft.whatUserExperiences).toBe(WATCHED_EXPERIENCE);
    expect(draft.why).toBe(watchedWhy('2 added, 0 removed, 0 changed'));
    // The scrubber removes credentials and tokens, not email addresses, so no added text is shown.
    expect(JSON.stringify(drafts)).not.toContain('alice');
    expect(JSON.stringify(drafts)).not.toContain('Invited');
  });

  it('says so when the control left the page during the action', () => {
    const drafts = watchedActionDrafts(records([action(2, { kind: 'finding', change }, { input: 'Enter', controlLeftPage: true })]), 'page');
    expect(drafts[0]?.evidence.extra).toMatchObject({ action: { number: 2, input: 'Enter', control: '#save' }, controlLeftPage: true });
    expect(drafts[0]?.why).toContain('left the page');
    expect(drafts[0]?.why).toBe(`${watchedWhy('2 added, 0 removed, 0 changed')} The control left the page during the action.`);
    expect(drafts[0]?.whatUserExperiences).toBe(
      `${WATCHED_CHANGED} ${WATCHED_SAW} ${WATCHED_NO_SCREEN_READER} The test's action 2 was: Enter key on #save.`,
    );
  });

  it('names a control it could not read in the last sentence', () => {
    const [draft] = watchedActionDrafts(records([action(3, { kind: 'finding', change }, { input: null, path: null })]), 'page');

    expect(draft).toMatchObject({ rule: SILENT_CHANGE_RULE, confidence: 'fail', elementPath: 'action-3', evidence: { extra: { action: { number: 3, input: null, control: null } } } });
    expect(draft?.whatUserExperiences).toBe(
      `${WATCHED_CHANGED} ${WATCHED_SAW} ${WATCHED_NO_SCREEN_READER} The test's action 3 was: input on a control usabl could not read.`,
    );
  });

  it('keeps every fixed sentence whole in the CLI and the pull request comment when the control path is long', () => {
    expect(LONG_PATH).toHaveLength(300);
    const [draft] = watchedActionDrafts(records([action(1, { kind: 'finding', change }, { path: LONG_PATH, controlLeftPage: true })]), 'clusters');
    if (draft === undefined) throw new Error('no silent change draft');

    // The finding itself is the same one, on the same control, with the same evidence.
    expect(draft).toMatchObject({
      rule: SILENT_CHANGE_RULE,
      layer: 'voicing',
      severity: 'serious',
      evidenceClass: 'preview',
      confidence: 'fail',
      elementPath: LONG_PATH,
    });
    expect(draft.evidence.extra).toEqual({
      action: { number: 1, input: 'click', control: LONG_PATH },
      added: { StaticText: 1, status: 1 },
      removed: {},
      changed: {},
      controlLeftPage: true,
    });
    expect(draft.whatUserExperiences).toBe(`${WATCHED_CHANGED} ${WATCHED_SAW} ${WATCHED_NO_SCREEN_READER} The test's action 1 was: click on ${LONG_PATH}.`);
    // The text is longer than the cap, so both surfaces cut it.
    expect(draft.whatUserExperiences.length).toBeGreaterThan(TEXT_CAPS.experience);

    const shown = surfaceText(draft);

    for (const surface of [shown.cli, shown.prComment]) {
      expect(surface).toContain('[shortened,');
      for (const sentence of [WATCHED_CHANGED, WATCHED_SAW, WATCHED_NO_SCREEN_READER]) {
        expect(surface).toContain(sentence);
      }
    }
  });

  it('keeps the whole fixed part and the lead of the action sentence before the cut', () => {
    const [draft] = watchedActionDrafts(records([action(1, { kind: 'finding', change }, { path: LONG_PATH })]), 'clusters');
    if (draft === undefined) throw new Error('no silent change draft');
    // Everything before the path: the fixed sentences and the lead of the action sentence.
    const kept = draft.whatUserExperiences.slice(0, draft.whatUserExperiences.indexOf(LONG_PATH));
    expect(kept.startsWith(`${WATCHED_CHANGED} `)).toBe(true);
    expect(kept.endsWith(`${WATCHED_NO_SCREEN_READER} The test's action 1 was: click on `)).toBe(true);

    const shown = surfaceText(draft);

    for (const surface of [shown.cli, shown.prComment]) {
      expect(surface).toContain('[shortened,');
      expect(surface).toContain(kept);
    }
  });

  it('keeps the why and the fix under their caps, so no surface cuts them', () => {
    // The longest why: the control left the page, which adds a sentence.
    const [draft] = watchedActionDrafts(records([action(1, { kind: 'finding', change }, { path: LONG_PATH, controlLeftPage: true })]), 'clusters');
    if (draft === undefined) throw new Error('no silent change draft');

    expect(draft.why.length).toBeLessThanOrEqual(TEXT_CAPS.why);
    expect(draft.fix.length).toBeLessThanOrEqual(TEXT_CAPS.fix);
    const shown = surfaceText(draft);
    // The CLI prints the fix and never the why. The pull request comment prints both.
    expect(shown.cli).toContain(WATCHED_FIX);
    expect(shown.prComment).toContain(draft.why);
    expect(shown.prComment).toContain(WATCHED_FIX);
  });

  it('says only what the live region record could not show when it cannot decide', () => {
    const [draft] = watchedActionDrafts(records([action(1, { kind: 'gap', reason: 'announcements undecidable', detail: null })]), 'clusters');

    expect(draft).toEqual({
      rule: SILENT_CHANGE_RULE,
      layer: 'voicing',
      severity: 'serious',
      evidenceClass: 'preview',
      screenId: 'clusters',
      elementPath: '#save',
      elementName: null,
      role: 'button',
      whatUserExperiences: "Whether a screen reader user hears what an action in the test changed is unknown. The test's action 1 was: click on #save.",
      why: 'usabl could not judge the action: the live region record could not show whether an open modal dialog hid a message, or which live region wrote each message.',
      fix: 'Check this action by hand with a screen reader.',
      evidence: { extra: { action: { number: 1, input: 'click', control: '#save' }, reason: 'announcements undecidable' } },
      confidence: 'unverified',
    });
  });

  it('keeps the fixed sentence of a gap whole in the CLI and the pull request comment when the control path is long', () => {
    const [draft] = watchedActionDrafts(records([action(1, { kind: 'gap', reason: 'not settled', detail: null }, { path: LONG_PATH })]), 'clusters');
    if (draft === undefined) throw new Error('no silent change gap');

    // The gap itself is the same one, on the same control, with the same reason.
    expect(draft).toMatchObject({
      rule: SILENT_CHANGE_RULE,
      layer: 'voicing',
      severity: 'serious',
      evidenceClass: 'preview',
      confidence: 'unverified',
      elementPath: LONG_PATH,
    });
    expect(draft.evidence.extra).toEqual({ action: { number: 1, input: 'click', control: LONG_PATH }, reason: 'not settled' });
    expect(draft.whatUserExperiences).toBe(
      `Whether a screen reader user hears what an action in the test changed is unknown. The test's action 1 was: click on ${LONG_PATH}.`,
    );
    expect(draft.whatUserExperiences.length).toBeGreaterThan(TEXT_CAPS.experience);

    const shown = surfaceText(draft);

    for (const surface of [shown.cli, shown.prComment]) {
      expect(surface).toContain('[shortened,');
      expect(surface).toContain('Whether a screen reader user hears what an action in the test changed is unknown.');
    }
  });

  it('calls the entries of the record live region messages in the background announcements gap', () => {
    const [draft] = watchedActionDrafts(records([action(1, { kind: 'gap', reason: 'background announcements', detail: null })]), 'page');

    expect(draft?.why).toBe(
      'usabl could not judge the action: the only live region messages in the window came from a live region that also wrote outside any action, so they may not come from this action.',
    );
  });

  it('keeps the sentence that the control left the page whole when a long read error is cut', () => {
    const detail = 'the browser closed the page while the check read it '.repeat(10).trim();
    expect(detail.length).toBeGreaterThanOrEqual(500);
    const [draft] = watchedActionDrafts(records([action(1, { kind: 'gap', reason: 'read failed', detail }, { controlLeftPage: true })]), 'clusters');
    if (draft === undefined) throw new Error('no silent change gap');

    // The gap itself is the same one, on the same control, with the same reason.
    expect(draft).toMatchObject({ rule: SILENT_CHANGE_RULE, layer: 'voicing', severity: 'serious', evidenceClass: 'preview', confidence: 'unverified', elementPath: '#save' });
    expect(draft.evidence.extra).toEqual({ action: { number: 1, input: 'click', control: '#save' }, reason: 'read failed', controlLeftPage: true });
    expect(draft.why).toBe(`usabl could not judge the action: a read the check needs failed. The control left the page during the action. The error was: ${detail}.`);
    expect(draft.why.length).toBeGreaterThan(TEXT_CAPS.why);

    const shown = surfaceText(draft);

    expect(shown.prComment).toContain('[shortened,');
    expect(shown.prComment).toContain('usabl could not judge the action: a read the check needs failed. The control left the page during the action.');
  });

  it('gives a gap as an unverified preview draft that names the reason', () => {
    const drafts = watchedActionDrafts(records([action(1, { kind: 'gap', reason: 'stale baseline', detail: null })]), 'page');
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ rule: SILENT_CHANGE_RULE, evidenceClass: 'preview', confidence: 'unverified', elementPath: '#save' });
    expect(drafts[0]?.evidence.extra).toEqual({ action: { number: 1, input: 'click', control: '#save' }, reason: 'stale baseline' });
    expect(drafts[0]?.why).toContain('changed');
  });

  it('names an action, never a step, in every gap a watched action can give', () => {
    // The flow loop alone gives step not run and step threw: a watch drives no step.
    const reasons: WatchGap[] = [
      'navigated',
      'not settled',
      'still busy',
      'tree over budget',
      'unreadable control',
      'focus unreadable',
      'replaced focus',
      'announcements undecidable',
      'background announcements',
      'read failed',
      'stale baseline',
      'overlapping actions',
      'no baseline',
      'page never quiet',
    ];
    for (const reason of reasons) {
      const [draft] = watchedActionDrafts(records([action(1, { kind: 'gap', reason, detail: null })]), 'page');
      expect(`${draft?.whatUserExperiences} ${draft?.why} ${draft?.fix}`, reason).not.toMatch(/\bsteps?\b/i);
    }
  });

  it('gives a navigated gap with no path when the document unloaded before the control was read, and says so', () => {
    const drafts = watchedActionDrafts(records([action(3, { kind: 'gap', reason: 'navigated', detail: null }, { path: null, role: null })]), 'page');
    expect(drafts[0]?.elementPath).toBe('action-3');
    expect(drafts[0]?.evidence.extra).toEqual({ action: { number: 3, input: 'click', control: null }, reason: 'navigated' });
    expect(drafts[0]?.why).toContain('before usabl could read');
  });

  it('gives no draft for a quiet action', () => {
    expect(watchedActionDrafts(records([action(1, { kind: 'quiet' })]), 'page')).toEqual([]);
  });

  it('gives one gap for every action past the limit together', () => {
    const drafts = watchedActionDrafts(records([], { overflow: 7 }), 'page');
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ confidence: 'unverified', evidenceClass: 'preview', elementPath: 'page' });
    expect(drafts[0]?.evidence.extra).toEqual({ reason: 'too many actions', limit: WATCHED_ACTION_LIMIT, notJudged: 7 });
  });

  it('reports a change no input explained once per page, with the count', () => {
    const drafts = watchedActionDrafts(records([], { unobservedChanges: 3 }), 'page');
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.whatUserExperiences).toBe('The page changed with no action from the test. usabl did not judge that change.');
    expect(drafts[0]?.evidence.extra).toEqual({ reason: 'unobserved change', count: 3 });
    expect(drafts[0]?.confidence).toBe('unverified');
  });

  it('scrubs a token from the control path', () => {
    const drafts = watchedActionDrafts(records([action(1, { kind: 'finding', change }, { path: '#token=SECRETPOISON' })]), 'page');
    expect(JSON.stringify(drafts)).not.toContain('SECRETPOISON');
  });

  it('keeps actions in the order they were observed', () => {
    const drafts = watchedActionDrafts(
      records([action(1, { kind: 'gap', reason: 'overlapping actions', detail: null }), action(2, { kind: 'gap', reason: 'overlapping actions', detail: null }, { path: '#next' })]),
      'page',
    );
    expect(drafts.map((draft) => draft.elementPath)).toEqual(['#save', '#next']);
  });
});

describe('what a watch observed', () => {
  it('counts actions, the ones judged, and the ones that were gaps, the actions past the limit among them', () => {
    const observed = observedActions(
      records([action(1, { kind: 'quiet' }), action(2, { kind: 'finding', change }), action(3, { kind: 'gap', reason: 'no baseline', detail: null })], { overflow: 2 }),
    );
    expect(observed).toEqual({ actions: 5, judged: 2, gaps: 3 });
  });

  it('says 0 actions observed when the test performed none, never a clean line', () => {
    const line = watchSummaryLine({ actions: 0, judged: 0, gaps: 0 }, true);
    expect(line).toContain('0 actions observed');
  });

  it('gives the counts in the line', () => {
    const line = watchSummaryLine({ actions: 3, judged: 2, gaps: 1 }, true);
    expect(line).toContain('3 action(s) observed');
    expect(line).toContain('2 judged');
    expect(line).toContain('1 not judged');
  });

  it('says the drafts were dropped when the screen was not confirmed', () => {
    expect(watchSummaryLine({ actions: 2, judged: 2, gaps: 0 }, false)).toContain('dropped');
    expect(watchSummaryLine({ actions: 2, judged: 2, gaps: 0 }, true)).not.toContain('dropped');
  });
});

describe('the provider that carries a watch into checkPage', () => {
  it('returns the drafts through the provider seam, which grants it the live capability', async () => {
    const provider = watchedActionsProvider(records([action(1, { kind: 'finding', change })]));
    const run = await runProviders([provider], { page: makeFakePage(), screen: { id: 'clusters', url: 'http://127.0.0.1/clusters' }, config: testConfig() }, ['live']);
    expect(run.gaps).toEqual([]);
    expect(run.drafts.map((draft) => draft.rule)).toEqual([SILENT_CHANGE_RULE]);
    expect(provider.capabilities).toEqual(['live']);
    expect(draftsOf(await provider.run({ page: makeFakePage(), screen: { id: 'clusters', url: '' }, config: testConfig() }))).toHaveLength(1);
  });

  it('is a capability gap, never a pass, when live is denied', async () => {
    const provider = watchedActionsProvider(records([action(1, { kind: 'finding', change })]));
    const run = await runProviders([provider], { page: makeFakePage(), screen: { id: 'clusters', url: '' }, config: testConfig() }, []);
    expect(run.drafts).toEqual([]);
    expect(run.gaps).toHaveLength(1);
    expect(run.gaps[0]?.state).toBe('capability-denied');
  });
});
