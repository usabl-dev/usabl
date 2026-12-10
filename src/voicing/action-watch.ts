/**
 * The watch of a team's own Playwright test: an additional step source for the silent change rule.
 * A test that writes no flow requirement and no contract already drives the actions the rule needs.
 * The watch observes each trusted click and each Enter or Space that activates a control, and
 * applies the rule the flow loop applies to each one: the same three reads, the same finding, the
 * same gaps, plus the gaps this source adds (see watched-actions.ts).
 *
 * It owns one CDP session, one network tracker, and one isolated world of its own on the main frame
 * (watch-world.ts), installed in every new document. The session a check adopts belongs to that one
 * check, so the two never read each other's records. Its output is helper-only: checkPage reports it
 * as advisory, and it never reaches the gate, a receipt, or CI.
 *
 * How the read before an action stays honest. An action cannot be paused for a read, so the watch
 * keeps the last read of the page at rest: one after the first settle of each document, one after
 * each judged window closes, and one after any burst of changes or any trusted input goes quiet,
 * which after a key or typed text takes longer than common debounces (WATCH_TYPING_QUIET_MS). The
 * world counts DOM changes and trusted inputs. A read is clean only if both counts held across it,
 * and an action is judged against the read that was current when it began, only if neither count
 * moved since. Anything else is a gap, never a guess.
 */
import type { CDPSession, Page as PwPage } from 'playwright';
import type { ActionSettle, AnnouncementSourcesDrain, AxTreeRead, FocusUnreadable, Step } from '../contracts/index.js';
import { isValueRole, readFullAxTree, withActedValue } from '../deps/ax-tree.js';
import {
  ACTION_QUIET_WINDOW_MS,
  ACTION_SETTLE_CAP_MS,
  closedShadowModalOpen,
  drainCapture,
  makeNetworkActivityTracker,
  ownsFrameNotEntered,
  readFocus,
  readyTimeoutMsFor,
  waitForActionSettled,
  waitForRendered,
} from '../deps/real.js';
import { WATCH_BINDING, WATCH_WORLD, watchWorldSource } from '../deps/watch-world.js';
import { firstLine } from '../primitives/first-line.js';
import type { BackgroundRegions } from './silent-change.js';
import { compareAxTrees, isNoChange } from './tree-change.js';
import {
  BASELINE_READ_LIMIT,
  judgeWatchedAction,
  WATCH_QUIET_MS,
  WATCH_TYPING_QUIET_MS,
  WATCHED_ACTION_LIMIT,
  type WatchedAction,
  type WatchedInput,
  type WatchedOutcome,
  type WatchRecords,
} from './watched-actions.js';

/** The longest settled() waits before it answers false. */
export const SETTLED_WAIT_CAP_MS = 30_000;

// How often settled() looks again.
const SETTLED_POLL_MS = 100;

// How many reads at rest one document keeps, by epoch. An action is judged only against the read
// that was current when it began, and a few later reads can land before its window is handled.
const BASELINES_KEPT = 4;

// How many watch world contexts are remembered, so an action from a document that just unloaded is
// still known as the watch's own.
const CONTEXTS_KEPT = 16;

/** What the client of a watch uses: the page it watches, a wait for rest, and stop. */
export interface ActionWatchSession {
  readonly page: PwPage;
  settled(): Promise<boolean>;
  stop(): Promise<WatchRecords>;
}

/**
 * A watch of a test's own actions, as watchActions returns it. Pass it to checkPage, which stops it
 * and reports what it judged. stop() ends it without a report.
 */
export interface ActionWatch {
  /**
   * Resolves true once the watch has finished every window and has read the page at rest since the
   * last change and the last input, so the next action can be judged. After a key or typed text,
   * that read waits until there has been none for 1000 ms. It cannot see timers: a change a page
   * schedules later than that can still land in the next action's window. Resolves false when that
   * did not happen within 30 seconds, or the watch stopped. Call it after page.goto and after the
   * visible result of each action, before the next one.
   */
  settled(): Promise<boolean>;
  /** Ends the watch: detaches its session and removes its script. It judges nothing after this. */
  stop(): Promise<void>;
}

const sessions = new WeakMap<object, ActionWatchSession>();
const activePages = new WeakSet<PwPage>();

/** The public watch for a session. Only a watch made here is one checkPage accepts. */
export function actionWatchFor(session: ActionWatchSession): ActionWatch {
  const watch: ActionWatch = Object.freeze({
    settled: () => session.settled(),
    stop: async () => {
      await session.stop();
    },
  });
  sessions.set(watch, session);
  return watch;
}

/** The session behind a watch, or undefined for anything watchActions did not return. */
export function watchSessionOf(watch: unknown): ActionWatchSession | undefined {
  return typeof watch === 'object' && watch !== null ? sessions.get(watch) : undefined;
}

function getProp(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const FOCUS_UNREADABLE: ReadonlySet<string> = new Set<FocusUnreadable>(['closed-shadow-root', 'frame-unreadable', 'focus-too-deep']);
const INPUTS: ReadonlySet<string> = new Set<WatchedInput>(['click', 'Enter', 'Space']);

// What the world recorded for one action. The world is usabl's own, and its answers are still read
// as untyped values, so a malformed answer reads as unknown.
interface RowFacts {
  input: WatchedInput;
  path: string | null;
  hasControl: boolean;
  controlConnected: boolean;
  hasFocus: boolean;
  focusUnreadable: FocusUnreadable | null;
  mutations: number;
  inputs: number;
  epoch: number;
  href: string;
  // The texts the control's value showed as when the action started. Used only to take the value
  // out of names in the read at rest, and kept nowhere.
  values: string[];
  overlapped: boolean;
}

function rowFactsOf(value: unknown): RowFacts | null {
  const input = readString(getProp(value, 'input'));
  const mutations = readNumber(getProp(value, 'mutations'));
  const inputs = readNumber(getProp(value, 'inputs'));
  const epoch = readNumber(getProp(value, 'epoch'));
  if (input === null || !INPUTS.has(input) || mutations === null || inputs === null || epoch === null) {
    return null;
  }
  const unreadable = readString(getProp(value, 'focusUnreadable'));
  const values = getProp(value, 'values');
  return {
    input: input as WatchedInput,
    path: readString(getProp(value, 'path')),
    hasControl: getProp(value, 'hasControl') === true,
    controlConnected: getProp(value, 'controlConnected') === true,
    hasFocus: getProp(value, 'hasFocus') === true,
    focusUnreadable: unreadable !== null && FOCUS_UNREADABLE.has(unreadable) ? (unreadable as FocusUnreadable) : null,
    mutations,
    inputs,
    epoch,
    href: readString(getProp(value, 'href')) ?? '',
    values: Array.isArray(values) ? values.filter((text): text is string => typeof text === 'string' && text.length <= 1000).slice(0, 4) : [],
    overlapped: getProp(value, 'overlapped') !== false,
  };
}

interface Counts {
  mutations: number;
  inputs: number;
}

function countsOf(value: unknown): Counts | null {
  const mutations = readNumber(getProp(value, 'mutations'));
  const inputs = readNumber(getProp(value, 'inputs'));
  return mutations === null || inputs === null ? null : { mutations, inputs };
}

// The counts when a read begins, and whether the page had no key or typed text for the typing quiet
// time then. The world keeps a read as one at rest only when both hold. It is handed back to the
// world as it came, when the read ends.
interface ReadStart extends Counts {
  typingQuiet: boolean;
}

function readStartOf(value: unknown): ReadStart | null {
  const counts = countsOf(value);
  return counts === null ? null : { ...counts, typingQuiet: getProp(value, 'typingQuiet') === true };
}

// One clean read of the page at rest, and the epoch the world gave it.
interface Baseline extends Counts {
  epoch: number;
  tree: AxTreeRead;
}

// What the watch knows about the document the main frame holds now.
interface DocumentState {
  generation: number;
  settled: boolean;
  baselines: Map<number, Baseline>;
  latest: Baseline | null;
}

// An element the world holds for an action, as the browser's DOM read describes it.
interface HeldElement {
  backendNodeId: number | null;
  // The element holds a closed shadow root, which no world can see into.
  closedRoot: boolean;
  frameNotEntered: boolean;
}

const EMPTY_TREE: AxTreeRead = { kind: 'tree', documentNodeId: null, nodes: [] };
const READ_GROUP = 'usabl-watch-read';

/**
 * Starts a watch on a Playwright page. It resolves once the listener is installed: for every new
 * document of the main frame from now on, and in the document the page holds now. Start it before
 * page.goto, so the watch sees the page from the start: a listener the page adds before the watch's
 * own can stop an event before the watch sees it.
 */
export async function startActionWatch(pw: PwPage): Promise<ActionWatchSession> {
  if (activePages.has(pw)) throw new Error('This page already has an active watch. Stop it before starting another.');
  activePages.add(pw);
  try {
    return await attachActionWatch(pw);
  } catch (error) {
    activePages.delete(pw);
    throw error;
  }
}

async function attachActionWatch(pw: PwPage): Promise<ActionWatchSession> {
  const cdp: CDPSession = await pw.context().newCDPSession(pw);
  const send = async (method: string, params?: Record<string, unknown>): Promise<unknown> =>
    (cdp.send as (method: string, params?: Record<string, unknown>) => Promise<unknown>)(method, params);
  const network = makeNetworkActivityTracker(pw);
  const source = watchWorldSource(WATCH_QUIET_MS, WATCH_TYPING_QUIET_MS);

  let mainFrameId: string | null = null;
  let generation = 0;
  let currentContext: number | null = null;
  const contexts = new Map<number, number>();
  let doc: DocumentState = { generation: 0, settled: false, baselines: new Map(), latest: null };
  let baselineReads = 0;
  let actionsSeen = 0;
  let overflow = 0;
  let unobservedChanges = 0;
  const actions: WatchedAction[] = [];
  let stopping = false;
  let scriptId: string | null = null;

  // Every task runs alone and in order, so a read at rest never lands inside an action's window.
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;
  const enqueue = (task: () => Promise<void>): void => {
    pending += 1;
    tail = tail
      .then(task)
      .catch(() => undefined)
      .then(() => {
        pending -= 1;
      });
  };

  const evaluate = async (contextId: number, expression: string): Promise<unknown> => {
    const evaluated = await send('Runtime.evaluate', { expression, contextId, returnByValue: true, includeCommandLineAPI: false });
    const exception = getProp(evaluated, 'exceptionDetails');
    if (exception !== undefined) {
      const description = readString(getProp(getProp(exception, 'exception'), 'description')) ?? readString(getProp(exception, 'text')) ?? 'unknown error';
      throw new Error(`the browser could not read the watch: ${firstLine(description)}`);
    }
    return getProp(getProp(evaluated, 'result'), 'value');
  };

  // Whether a context still answers. A context that does not is a document that went away.
  const alive = async (contextId: number): Promise<boolean> => {
    try {
      await evaluate(contextId, '0');
      return true;
    } catch {
      return false;
    }
  };

  // Runs the world's source in a context. The source returns at once where the watch already runs.
  const ensureInstalled = async (contextId: number): Promise<void> => {
    await evaluate(contextId, source);
  };

  // An element the world gives for an expression, as the browser's DOM read describes it.
  const describeIn = async (contextId: number, expression: string): Promise<HeldElement | null> => {
    const evaluated = await send('Runtime.evaluate', {
      expression,
      contextId,
      objectGroup: READ_GROUP,
      includeCommandLineAPI: false,
    });
    try {
      if (getProp(evaluated, 'exceptionDetails') !== undefined) {
        throw new Error('the browser could not read an element the watch holds');
      }
      const objectId = readString(getProp(getProp(evaluated, 'result'), 'objectId'));
      if (objectId === null) {
        return null;
      }
      // Works for an element that has left the document too.
      const described = await send('DOM.describeNode', { objectId, depth: 1, pierce: true });
      const node = getProp(described, 'node');
      const roots = getProp(node, 'shadowRoots');
      return {
        backendNodeId: readNumber(getProp(node, 'backendNodeId')),
        closedRoot: Array.isArray(roots) && roots.some((root) => getProp(root, 'shadowRootType') === 'closed'),
        frameNotEntered: ownsFrameNotEntered(node),
      };
    } finally {
      await send('Runtime.releaseObjectGroup', { objectGroup: READ_GROUP }).catch(() => undefined);
    }
  };
  const held = (contextId: number, seq: number, which: 'control' | 'first' | 'focus'): Promise<HeldElement | null> =>
    describeIn(contextId, `__usablWatch.element(${String(seq)}, ${JSON.stringify(which)})`);
  // The node ids of a list of elements the world gives for an action. The world reads them from the
  // DOM: the elements the acted control's aria-controls names, which the browser does not give for
  // ids inside a shadow root; the elements it names through aria-describedby that changed after the
  // click event; and those the control the pointer left names that opened while the pointer was on
  // it.
  const heldList = async (contextId: number, seq: number, which: 'controlled' | 'describedChanged' | 'leftHints'): Promise<number[]> => {
    const list = `__usablWatch.${which}(${String(seq)})`;
    const count = readNumber(await evaluate(contextId, `${list}.length`)) ?? 0;
    const ids: number[] = [];
    for (let index = 0; index < count; index += 1) {
      const element = await describeIn(contextId, `${list}[${String(index)}]`);
      if (element?.backendNodeId !== null && element?.backendNodeId !== undefined) ids.push(element.backendNodeId);
    }
    return ids;
  };

  const keep = (baseline: Baseline): void => {
    doc.baselines.set(baseline.epoch, baseline);
    for (const epoch of [...doc.baselines.keys()].sort((a, b) => a - b).slice(0, Math.max(0, doc.baselines.size - BASELINES_KEPT))) {
      doc.baselines.delete(epoch);
    }
    doc.latest = baseline;
  };

  // One read of the page at rest. It is kept only when both counts held across it.
  const readAtRest = async (contextId: number, gen: number): Promise<void> => {
    const started = readStartOf(await evaluate(contextId, '__usablWatch.beginRead(false)'));
    if (started === null) {
      return;
    }
    baselineReads += 1;
    const tree = await readFullAxTree(send, Date.now, null);
    const ended = await evaluate(contextId, `__usablWatch.endRead(${JSON.stringify(started)})`);
    const epoch = readNumber(getProp(ended, 'epoch'));
    if (getProp(ended, 'clean') !== true || epoch === null || gen !== generation || doc.generation !== gen) {
      return;
    }
    const previous = doc.latest;
    // The page changed between two reads at rest with no trusted input between them.
    if (
      previous !== null &&
      previous.inputs === started.inputs &&
      previous.tree.kind === 'tree' &&
      tree.kind === 'tree' &&
      !isNoChange(compareAxTrees(previous.tree.nodes, tree.nodes, null))
    ) {
      unobservedChanges += 1;
    }
    keep({ mutations: started.mutations, inputs: started.inputs, epoch, tree });
  };

  // The first read of a document waits for it to settle, by the readiness signals a scan reads.
  const firstSettle = async (contextId: number, gen: number): Promise<void> => {
    const abandoned = (): boolean => stopping || gen !== generation;
    try {
      await ensureInstalled(contextId);
    } catch {
      return;
    }
    for (;;) {
      if (abandoned()) return;
      try {
        await waitForRendered(
          {
            networkQuietFor: (windowMs) => network.networkQuietFor(windowMs),
            evaluate: async () => {
              if (abandoned()) throw new Error('the watch moved on');
              return readNumber(await evaluate(contextId, '__usablWatch.elements()')) ?? -1;
            },
          },
          readyTimeoutMsFor({}),
        );
        break;
      } catch {
        if (abandoned()) return;
      }
    }
    if (doc.generation !== gen) return;
    doc.settled = true;
    if (baselineReads < BASELINE_READ_LIMIT) {
      await readAtRest(contextId, gen);
    }
  };

  // The page went quiet. A read at rest is taken unless the last one is still current.
  const quietRead = async (contextId: number, gen: number): Promise<void> => {
    if (stopping || gen !== generation || doc.generation !== gen || !doc.settled || baselineReads >= BASELINE_READ_LIMIT) {
      return;
    }
    const counts = await evaluate(contextId, '__usablWatch.counts()');
    const now = countsOf(counts);
    if (now === null || readNumber(getProp(counts, 'open')) !== 0) {
      return;
    }
    if (doc.latest !== null && doc.latest.mutations === now.mutations && doc.latest.inputs === now.inputs) {
      return;
    }
    await readAtRest(contextId, gen);
  };

  const record = (entry: WatchedAction): void => {
    actions.push(entry);
  };

  const gapOutcome = (reason: 'navigated' | 'read failed', detail: string | null = null): WatchedOutcome => ({ kind: 'gap', reason, detail });

  // The window after one action ends by the signals the flow loop's window ends by, read in the
  // watch's own world, and only once the input's own events are over and the observer has seen no
  // change for the same quiet time. Null when the wait failed.
  const windowEnd = async (contextId: number, seq: number, gen: number): Promise<ActionSettle | null> => {
    const state = async (): Promise<unknown> => {
      if (gen !== generation) throw new Error('the document changed');
      return evaluate(contextId, `__usablWatch.state(${String(seq)}, ${String(ACTION_QUIET_WINDOW_MS)})`);
    };
    try {
      return await waitForActionSettled(
        {
          networkQuietFor: (windowMs) => network.networkQuietFor(windowMs),
          evaluate: async () => readNumber(getProp(await state(), 'elements')) ?? -1,
        },
        ACTION_SETTLE_CAP_MS,
        async () => {
          const now = await state();
          return getProp(now, 'groupOpen') === false && getProp(now, 'mutationsQuiet') === true && getProp(now, 'liveQuiet') === true;
        },
      );
    } catch {
      return null;
    }
  };

  const handleAction = async (seq: number, contextId: number, gen: number): Promise<void> => {
    actionsSeen += 1;
    if (actionsSeen > WATCHED_ACTION_LIMIT) {
      overflow += 1;
      await evaluate(contextId, `__usablWatch.close(${String(seq)})`).catch(() => undefined);
      return;
    }
    const number = actionsSeen;
    // The first read, before the document can go: the input, the path, and the counts.
    let first: RowFacts | null = null;
    try {
      first = rowFactsOf(await evaluate(contextId, `__usablWatch.row(${String(seq)})`));
    } catch {
      first = null;
    }
    if (first === null) {
      const gone = gen !== generation || !(await alive(contextId));
      record({ number, input: null, path: null, role: null, controlLeftPage: false, outcome: gone ? gapOutcome('navigated') : gapOutcome('read failed', 'the watch kept no record of the action') });
      await evaluate(contextId, `__usablWatch.close(${String(seq)})`).catch(() => undefined);
      return;
    }
    const navigatedGap = (facts: RowFacts): void => {
      record({ number, input: facts.input, path: facts.path, role: null, controlLeftPage: false, outcome: gapOutcome('navigated') });
    };
    const settle = await windowEnd(contextId, seq, gen);
    if (gen !== generation || (settle === null && !(await alive(contextId)))) {
      navigatedGap(first);
      // After document.open() the world stays, so the window must close, or no read at rest of the
      // new page would ever run.
      await evaluate(contextId, `__usablWatch.close(${String(seq)})`).catch(() => undefined);
      return;
    }

    const state = { readError: null as string | null };
    const read = async <T>(fallback: T, reader: () => Promise<T>): Promise<T> => {
      try {
        return await reader();
      } catch (error) {
        state.readError ??= firstLine(errorText(error)) || 'a read failed';
        return fallback;
      }
    };
    const facts = (await read(first, async () => rowFactsOf(await evaluate(contextId, `__usablWatch.row(${String(seq)})`)) ?? first)) ?? first;
    const control = facts.hasControl ? await read(null, () => held(contextId, seq, 'control')) : null;
    const reached = facts.input === 'click' ? await read(null, () => held(contextId, seq, 'first')) : null;
    const focusHeld = facts.hasFocus ? await read(null, () => held(contextId, seq, 'focus')) : null;
    const controls = facts.hasControl ? await read<number[]>([], () => heldList(contextId, seq, 'controlled')) : [];
    const drain = await read<AnnouncementSourcesDrain | null>(null, async () => {
      const drained = await drainCapture(cdp, WATCH_WORLD);
      return drained.undecidable === null && (await closedShadowModalOpen(cdp, WATCH_WORLD)) ? { ...drained, undecidable: 'closed-shadow-modal' } : drained;
    });
    const background = await read<BackgroundRegions>({ regions: new Set(), unknown: true }, async () => {
      const value = await evaluate(contextId, '__usablWatch.background()');
      const regions = getProp(value, 'regions');
      return {
        regions: new Set(Array.isArray(regions) ? regions.filter((entry): entry is number => typeof entry === 'number') : []),
        unknown: getProp(value, 'unknown') !== false,
      };
    });
    const focusAfter = await read(null, () => readFocus(cdp));
    const urlAfter = await read('', async () => readString(await evaluate(contextId, '__usablWatch.href()')) ?? '');
    // The read after the window. When both counts held across it, it is also the next read at rest.
    const started = await read(null, async () => readStartOf(await evaluate(contextId, '__usablWatch.beginRead(true)')));
    const acted = facts.input !== 'click' && (facts.focusUnreadable !== null || focusHeld?.closedRoot === true || focusHeld?.frameNotEntered === true) ? null : (control?.backendNodeId ?? null);
    const after = await read(EMPTY_TREE, () => readFullAxTree(send, Date.now, acted));
    // What the hover rules for a click need, read after the read they apply to, so a change to a
    // described element made in between takes its exemption away.
    const describedChanged = facts.input === 'click' && facts.hasControl ? await read<number[]>([], () => heldList(contextId, seq, 'describedChanged')) : [];
    const leftHints = facts.input === 'click' ? await read<number[]>([], () => heldList(contextId, seq, 'leftHints')) : [];
    const ended = started === null ? null : await read(null, () => evaluate(contextId, `__usablWatch.endRead(${JSON.stringify(started)})`));
    const overlappedAtClose = await read(true, async () => (await evaluate(contextId, `__usablWatch.close(${String(seq)})`)) !== false);
    // A document that went away during the reads is a navigation, never a failed read.
    if (gen !== generation || (state.readError !== null && !(await alive(contextId)))) {
      navigatedGap(facts);
      return;
    }
    const endEpoch = readNumber(getProp(ended, 'epoch'));
    if (started !== null && getProp(ended, 'clean') === true && endEpoch !== null && doc.generation === gen && state.readError === null) {
      // A read at rest takes no value out of any name, so the next action's control decides that.
      keep({
        mutations: started.mutations,
        inputs: started.inputs,
        epoch: endEpoch,
        tree: after.kind === 'tree' ? { ...after, nodes: withActedValue(after.nodes, null) } : after,
      });
    }

    const baseline = facts.epoch === 0 ? null : (doc.generation === gen ? doc.baselines.get(facts.epoch) : undefined) ?? null;
    const baselineState =
      baselineReads >= BASELINE_READ_LIMIT
        ? 'never quiet'
        : facts.epoch === 0
          ? 'none'
          : baseline === null || baseline.mutations !== facts.mutations || baseline.inputs !== facts.inputs
            ? 'stale'
            : 'current';
    const focusUnreadableBefore: FocusUnreadable | null =
      facts.focusUnreadable ?? (focusHeld?.closedRoot === true ? 'closed-shadow-root' : focusHeld?.frameNotEntered === true ? 'frame-unreadable' : null);
    const step: Step = facts.input === 'click' ? { do: 'click', selector: facts.path ?? '' } : { do: 'activate' };
    // The read at rest was made before the control was known. When the control holds a value, its
    // ancestors get their names with that value taken out, as the read after the action gives them,
    // from the texts the value showed as when the action started. While the read at rest is
    // current, nothing changed the page or sent input since it, so those are the texts it saw.
    const atRest = baseline?.tree ?? EMPTY_TREE;
    const actedAfter = after.kind === 'tree' && acted !== null ? after.nodes.find((entry) => entry.nodeId === acted && !entry.ignored) : undefined;
    const before =
      atRest.kind === 'tree' && acted !== null && actedAfter !== undefined && isValueRole(actedAfter.role)
        ? { ...atRest, nodes: withActedValue(atRest.nodes, { nodeId: acted, texts: facts.values }) }
        : atRest;
    const outcome = judgeWatchedAction({
      navigated: false,
      overlapped: facts.overlapped || overlappedAtClose,
      baseline: baselineState,
      controlUnreadable: reached?.closedRoot === true,
      controls,
      describedChanged,
      leftHints,
      background,
      observation: {
        step,
        acted,
        focusBefore: focusHeld?.backendNodeId ?? null,
        focusUnreadableBefore,
        focusAfter: focusAfter?.kind === 'element' ? focusAfter.backendNodeId : null,
        focusUnreadableAfter: focusAfter?.kind === 'unreadable' ? focusAfter.reason : null,
        urlBefore: facts.href,
        urlAfter,
        before,
        after,
        settle,
        drain,
        readError: state.readError,
      },
    });
    const roleOf = (read: AxTreeRead): string | null =>
      read.kind === 'tree' && acted !== null ? (read.nodes.find((entry) => entry.nodeId === acted && !entry.ignored)?.role ?? null) : null;
    record({ number, input: facts.input, path: facts.path, role: roleOf(before) ?? roleOf(after), controlLeftPage: facts.hasControl && !facts.controlConnected, outcome });
  };

  // A new document in the main frame: the watch reads it again from the start.
  const newDocument = (contextId: number, gen: number): void => {
    doc = { generation: gen, settled: false, baselines: new Map(), latest: null };
    enqueue(() => firstSettle(contextId, gen));
  };

  const registerContext = (id: number): void => {
    if (stopping || contexts.has(id)) return;
    generation += 1;
    contexts.set(id, generation);
    for (const old of [...contexts.keys()].slice(0, Math.max(0, contexts.size - CONTEXTS_KEPT))) {
      contexts.delete(old);
    }
    currentContext = id;
    newDocument(id, generation);
  };

  cdp.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.name === WATCH_WORLD && readString(getProp(context.auxData, 'frameId')) === mainFrameId) {
      registerContext(context.id);
    }
  });
  // document.open() erases every listener and replaces the content, with no navigation event and no
  // new world. It is a navigation here: the action that caused it is a gap, and the watch installs
  // its listeners again and reads the page from the start.
  cdp.on('Page.documentOpened', (event) => {
    if (event.frame.id !== mainFrameId || currentContext === null || stopping) {
      return;
    }
    const contextId = currentContext;
    generation += 1;
    contexts.set(contextId, generation);
    evaluate(contextId, '__usablWatch.reinstall()').catch(() => undefined);
    newDocument(contextId, generation);
  });
  cdp.on('Runtime.bindingCalled', (event) => {
    if (event.name !== WATCH_BINDING || stopping) {
      return;
    }
    // Only the watch world in the top frame calls the binding, and only with an integer.
    const gen = contexts.get(event.executionContextId);
    if (gen === undefined || !/^(?:0|[1-9][0-9]{0,8})$/.test(event.payload)) {
      return;
    }
    const value = Number(event.payload);
    const contextId = event.executionContextId;
    enqueue(value === 0 ? () => quietRead(contextId, gen) : () => handleAction(value, contextId, gen));
  });

  const detach = async (): Promise<void> => {
    if (scriptId !== null) {
      await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }).catch(() => undefined);
    }
    if (currentContext !== null) {
      await evaluate(currentContext, 'window.__usablWatch && window.__usablWatch.shutdown()').catch(() => undefined);
    }
    await send('Runtime.removeBinding', { name: WATCH_BINDING }).catch(() => undefined);
    network.stop();
    await cdp.detach().catch(() => undefined);
  };

  try {
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Accessibility.enable');
    const tree = await send('Page.getFrameTree');
    mainFrameId = readString(getProp(getProp(getProp(tree, 'frameTree'), 'frame'), 'id'));
    if (mainFrameId === null) {
      throw new Error('the page has no main frame to watch');
    }
    await send('Runtime.addBinding', { name: WATCH_BINDING, executionContextName: WATCH_WORLD });
    scriptId = readString(getProp(await send('Page.addScriptToEvaluateOnNewDocument', { source, worldName: WATCH_WORLD }), 'identifier'));
    // The document the page holds now gets the world too, so a watch started late still works. A
    // listener the page added before this one can still stop an event first.
    const world = await send('Page.createIsolatedWorld', { frameId: mainFrameId, worldName: WATCH_WORLD });
    const contextId = readNumber(getProp(world, 'executionContextId'));
    if (contextId === null) {
      throw new Error('the browser did not create the watch world');
    }
    // Chromium can reuse this world without sending a new context event.
    registerContext(contextId);
    await ensureInstalled(contextId);
  } catch (error) {
    stopping = true;
    await tail;
    await detach();
    throw error;
  }

  let stopResult: Promise<WatchRecords> | null = null;

  return {
    page: pw,
    async settled(): Promise<boolean> {
      const deadline = Date.now() + SETTLED_WAIT_CAP_MS;
      for (;;) {
        if (stopping || baselineReads >= BASELINE_READ_LIMIT) {
          return false;
        }
        const latest = doc.latest;
        const contextId = currentContext;
        if (pending === 0 && doc.settled && latest !== null && doc.generation === generation && contextId !== null) {
          try {
            const counts = await evaluate(contextId, '__usablWatch.counts()');
            if (
              readNumber(getProp(counts, 'open')) === 0 &&
              readNumber(getProp(counts, 'epoch')) === latest.epoch &&
              readNumber(getProp(counts, 'mutations')) === latest.mutations &&
              readNumber(getProp(counts, 'inputs')) === latest.inputs
            ) {
              return true;
            }
          } catch {
            // The document is changing. Look again.
          }
        }
        if (Date.now() >= deadline) {
          return false;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, SETTLED_POLL_MS));
      }
    },
    stop(): Promise<WatchRecords> {
      stopResult ??= (async () => {
        // Any CDP answer on this session comes after every event the page sent before it, so every
        // action the test performed before stop is in the queue once this returns.
        await send('Page.getFrameTree').catch(() => undefined);
        stopping = true;
        while (pending > 0) {
          await tail;
        }
        await detach();
        return { actions: [...actions], overflow, unobservedChanges };
      })().finally(() => { activePages.delete(pw); });
      return stopResult;
    },
  };
}
