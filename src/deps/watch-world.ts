/**
 * The browser side of the watch of a test's own actions (see action-watch.ts). It runs in one
 * isolated world of its own on the main frame, which shares the DOM with the page but not its
 * globals, so page script cannot see, call, or replace it.
 *
 * It holds: a capture-phase listener on the window for the trusted input events, a mutation
 * observer on the document and on every open shadow root, its own copy of the live-region capture,
 * two counters (DOM changes and trusted inputs), and a table from an action's sequence number to
 * what was read when the action began. One binding, exposed only in this world, carries an integer
 * to the client: a sequence number when an action begins, or 0 when the page has had no change and
 * no input for the quiet time, and no key or typed text for the longer typing quiet time. The client
 * reads a row by number through this world, then clears it.
 *
 * What an action is. A trusted click, or a trusted Enter or Space keydown on a focused control that
 * activates: not Space in a text field, which is typing, not Space on a link, which scrolls, not
 * Enter in a text area or an editable element, which types a line, and not a repeat. The events one
 * input causes are one action. Enter on a button fires its click during the keydown; Space fires its
 * click right after the keyup, in the same task; Enter in a field fires a click on the form's
 * submit button when the form has one, which becomes the control. A click on a label forwards a
 * click to its control in the same task, and the control is the label's control. A key group ends
 * at the keyup of its key, or at the next trusted input; a pointer group ends at its click, or at
 * the next pointerdown. A click page script dispatches is not trusted and is not observed.
 *
 * When the action begins. At the first trusted event of the input, not at the click: for a pointer,
 * the first pointerover, pointermove, or pointerdown on the control since the last read at rest,
 * because a menu, a select, or a ripple can change the page on pointerdown, and Playwright hovers
 * before it presses; for a key, the keydown. At that moment the world records the control and its
 * path, the element that has focus, both counters, which read at rest was current, the address, and
 * the hints of the control the pointer left to reach this one that opened while the pointer was on
 * it, and drains its capture, so speech from before the action is never credited to it. Regions
 * that wrote outside every window are kept as background regions. A key, typed text, or a wheel
 * between a hover and its click ends the hover's snapshot, so the click takes a new one at its
 * press. A page change with no input does not end it, so the press drains the capture again:
 * speech between a hover and its press is never the click's. From the click event on, the world
 * notes which elements the control names through aria-describedby change: those are the action's
 * own. What changed in them before it, on pointerdown, mousedown, or the focus those give, belongs
 * to the hover.
 *
 * A pointer event at the same screen position as the one before is not input: the browser sends
 * such events when the page changes under a pointer that did not move.
 */
import { DEEP_FOCUS_IMPL, LIVE_CAPTURE_IMPL } from './real.js';

/** The isolated world the watch runs in. */
export const WATCH_WORLD = 'usabl-watch';

/** The binding the world calls with a sequence number. It exists only in the watch world. */
export const WATCH_BINDING = '__usablWatchAction';

/**
 * The source of the world. It runs at the start of every new document of the main frame, and once
 * in the document the page holds when the watch starts. It runs nothing in a child frame.
 */
export function watchWorldSource(quietMs: number, typingQuietMs: number): string {
  return `(() => {
  if (window !== window.top) {
    return;
  }
  if (window.__usablWatch !== undefined) {
    return;
  }
  const QUIET_MS = ${String(quietMs)};
  // After a key or typed text, a read at rest waits longer than common debounces, so a change the
  // typing started lands before the read rather than in the next action's window.
  const TYPING_QUIET_MS = ${String(typingQuietMs)};
  // A bound on the rows the world keeps for actions the client has not read yet.
  const ROW_LIMIT = 256;
  const notify = (value) => {
    const binding = globalThis[${JSON.stringify(WATCH_BINDING)}];
    if (typeof binding === 'function') {
      try {
        binding(String(value));
      } catch (_error) {
        // The client went away. Nothing is waiting for the answer.
      }
    }
  };
  const paths = (() => {
    ${DEEP_FOCUS_IMPL}
    return { deepFocus, pathIn, pathFor };
  })();
  // The path of an element as the keyboard walk writes it: the path in its own tree, joined to the
  // path of each shadow host above it by ' >> '. Null for an element outside the document.
  const deepPath = (element) => {
    const parts = [];
    let current = element;
    for (let depth = 0; current && depth < 1024; depth += 1) {
      const root = current.getRootNode();
      if (root === document) {
        parts.unshift(paths.pathFor(current));
        return parts.join(' >> ');
      }
      if (!(root instanceof ShadowRoot)) {
        return null;
      }
      parts.unshift(paths.pathIn(current, root));
      current = root.host;
    }
    return null;
  };
  const firstRole = (element) => (element.getAttribute('role') || '').trim().toLowerCase().split(/\\s+/)[0] || '';
  const WIDGET_ROLES = new Set(['button', 'checkbox', 'combobox', 'gridcell', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'textbox', 'treeitem']);
  const NATIVE_WIDGETS = new Set(['button', 'input', 'select', 'textarea', 'summary', 'option']);
  const isLink = (element) => ((element.localName === 'a' || element.localName === 'area') && element.hasAttribute('href')) || firstRole(element) === 'link';
  const isWidget = (element) => {
    if (WIDGET_ROLES.has(firstRole(element))) {
      return true;
    }
    if (NATIVE_WIDGETS.has(element.localName)) {
      return !(element.localName === 'input' && element.type === 'hidden');
    }
    return isLink(element);
  };
  // The control an event reached: the nearest element on the composed path with a widget role or
  // native activation, the control of a label on the way, or else the deepest element on the path.
  // The first element of the path goes with it: a closed shadow root stops the path at its host with
  // no sign, so the client checks that element for one.
  const controlOf = (event) => {
    const elements = event.composedPath().filter((node) => node instanceof Element);
    const first = elements[0] ?? null;
    for (const element of elements) {
      if (isWidget(element)) {
        return { control: element, first };
      }
      if (element.localName === 'label' && element.control) {
        return { control: element.control, first };
      }
    }
    return { control: first, first };
  };
  const TEXT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number', 'date', 'datetime-local', 'month', 'time', 'week']);
  const isTextField = (element) => {
    if (element.isContentEditable || element.localName === 'textarea') {
      return true;
    }
    if (element.localName === 'input') {
      return TEXT_TYPES.has((element.getAttribute('type') || 'text').trim().toLowerCase());
    }
    const role = firstRole(element);
    return role === 'textbox' || role === 'searchbox';
  };
  // Whether a key activates the focused element rather than typing or scrolling.
  const keyActivates = (element, key) => {
    if (key === ' ') {
      return !isTextField(element) && !isLink(element);
    }
    return !(element.isContentEditable || element.localName === 'textarea');
  };

  let mutations = 0;
  let inputs = 0;
  let lastMutationAt = -Infinity;
  // When the last key or typed text came.
  let lastTypingAt = -Infinity;
  let epoch = 0;
  let nextSeq = 1;
  const rows = new Map();
  const openWindows = new Set();
  let pointerSnap = null;
  let pointerPressed = false;
  // The control under the pointer at its last move, so a click knows which control the pointer
  // left to reach it.
  let pointerControl = null;
  // For that control: the elements it named through aria-describedby when the pointer reached it,
  // whether each was rendered then, and the ones a mutation touched since.
  let pointerHints = null;
  // The control the last press landed on, until its click.
  let pressedOn = null;
  let pressHints = null;
  let pressFocus = null;
  let keyGroup = null;
  let forwardedClick = false;
  const lastPointer = { x: null, y: null };
  let background = new Set();
  let backgroundUnknown = false;
  let quietTimer = null;
  let installed = null;

  const typingQuiet = () => performance.now() - lastTypingAt >= TYPING_QUIET_MS;
  // The page is quiet after QUIET_MS with no change and no input, and only once TYPING_QUIET_MS has
  // passed since the last key or typed text.
  const armQuiet = (minimum = QUIET_MS) => {
    if (quietTimer !== null) {
      clearTimeout(quietTimer);
    }
    const wait = Math.max(minimum, lastTypingAt + TYPING_QUIET_MS - performance.now());
    quietTimer = setTimeout(() => {
      quietTimer = null;
      if (!typingQuiet()) {
        armQuiet(1);
        return;
      }
      if (openWindows.size === 0) {
        notify(0);
      }
    }, wait);
  };
  const countInput = () => {
    inputs += 1;
    armQuiet();
  };
  // A key or typed text: input, and the start of the longer typing quiet time.
  const countTyping = () => {
    lastTypingAt = performance.now();
    countInput();
  };
  // A change no mutation record shows: an open shadow root attached to an element already on the
  // page, as a custom element's upgrade does. A scan finds such roots, observes them from then on,
  // and counts each one as a change, so an action is never judged against a read without it.
  const scanRoots = () => {
    const found = installed === null ? 0 : installed.scan();
    if (found > 0) {
      mutations += found;
      lastMutationAt = performance.now();
      armQuiet();
    }
  };
  // The elements a control names through an id list attribute, in the control's own tree, and the
  // ones it sets through element reflection.
  const relatedBy = (control, attribute, reflected) => {
    const found = [];
    if (!control) {
      return found;
    }
    const root = control.getRootNode();
    const ids = (control.getAttribute(attribute) || '').trim().split(/\\s+/).filter((id) => id.length > 0);
    for (const id of ids) {
      const element = typeof root.getElementById === 'function' ? root.getElementById(id) : null;
      if (element && !found.includes(element)) {
        found.push(element);
      }
    }
    const elements = control[reflected];
    if (Array.isArray(elements)) {
      for (const element of elements) {
        if (element instanceof Element && !found.includes(element)) {
          found.push(element);
        }
      }
    }
    return found.slice(0, 16);
  };
  const describedOf = (control) => relatedBy(control, 'aria-describedby', 'ariaDescribedByElements');
  // Whether a node is the element or sits under it, through open shadow roots too.
  const holds = (element, node) => {
    for (let current = node, depth = 0; current && depth < 4096; depth += 1) {
      if (current === element) {
        return true;
      }
      current = current.parentNode ?? (current instanceof ShadowRoot ? current.host : null);
    }
    return false;
  };
  // Whether an element is rendered, and the length of its text. A described element is read at the
  // click and again when the window ends, and a difference marks it as changed. That covers what no
  // mutation record inside it shows: a class or a style on an ancestor, or a CSS state, that shows
  // or hides it. A browser that cannot tell whether it is rendered gives null, which never matches,
  // so the element is judged.
  const renderState = (element) => ({
    rendered: typeof element.checkVisibility === 'function' ? element.checkVisibility({ visibilityProperty: true }) === true : null,
    textLength: (element.textContent || '').length,
  });
  const sameRenderState = (a, b) => a.rendered !== null && a.rendered === b.rendered && a.textLength === b.textLength;
  // Marks each described element a mutation touched since it was read: at a click, or when the
  // pointer reached the control that names it.
  const noteDescribedChanges = (records) => {
    const trackers = new Set();
    if (pointerHints !== null) {
      trackers.add(pointerHints);
    }
    if (pressHints !== null) trackers.add(pressHints);
    for (const seq of openWindows) {
      const row = rows.get(seq);
      if (row && row.described) {
        trackers.add(row.described);
      }
    }
    for (const tracker of trackers) {
      for (const element of tracker.elements) {
        if (!tracker.changed.has(element) && records.some((record) => holds(element, record.target))) {
          tracker.changed.add(element);
        }
      }
    }
  };
  // Speech from before an action is never credited to it. What the capture holds when an action
  // begins outside every window was written outside every window, so its regions are background.
  const drainToBackground = () => {
    if (openWindows.size > 0 || typeof window.__usablDrain !== 'function') {
      return;
    }
    const drained = window.__usablDrain();
    if (drained.undecidable !== null || !Array.isArray(drained.sources)) {
      backgroundUnknown = drained.texts.length > 0 || backgroundUnknown || drained.undecidable !== null;
      return;
    }
    for (const source of drained.sources) {
      if (!source.removalOnly) {
        background.add(source.region);
      }
    }
  };
  // The texts a value control's value may show as in a name built from contents, as they are when
  // the action starts: aria-valuetext, the chosen option of a select, the value of a range or
  // number input, and aria-valuenow. They are used only to take the value out of names in the read
  // at rest the action is judged against, the way the read after it does, and are kept nowhere
  // else. No other field's value is read.
  const valueTextsOf = (control) => {
    const texts = [];
    const add = (text) => {
      const trimmed = typeof text === 'string' ? text.trim() : '';
      if (trimmed.length > 0 && trimmed.length <= 1000 && !texts.includes(trimmed)) {
        texts.push(trimmed);
      }
    };
    add(control.getAttribute('aria-valuetext'));
    if (control instanceof HTMLSelectElement) {
      const option = control.selectedOptions[0];
      add(option ? option.label : null);
    } else if (control instanceof HTMLInputElement && (control.type === 'range' || control.type === 'number')) {
      add(control.value);
    }
    add(control.getAttribute('aria-valuenow'));
    return texts.slice(0, 4);
  };
  const snapshot = (control, first) => {
    scanRoots();
    const focus = paths.deepFocus();
    drainToBackground();
    return {
      control,
      first,
      path: control ? deepPath(control) : null,
      values: control ? valueTextsOf(control) : [],
      focus: focus.element,
      focusUnreadable: focus.unreadable,
      mutations,
      inputs,
      epoch,
      href: String(location.href),
    };
  };
  // Any trusted input that is not part of the open key group ends that group, and marks every open
  // window as overlapped: the changes of the two cannot be told apart.
  const foreignInput = () => {
    if (keyGroup !== null) {
      endKeyGroup();
    }
    for (const seq of openWindows) {
      const row = rows.get(seq);
      if (row) {
        row.overlapped = true;
      }
    }
  };
  const endKeyGroup = () => {
    const row = rows.get(keyGroup.seq);
    if (row) {
      row.groupOpen = false;
    }
    keyGroup = null;
  };
  const begin = (input, snap, groupOpen, extra = {}) => {
    const seq = nextSeq;
    nextSeq += 1;
    const overlapped = openWindows.size > 0;
    if (rows.size < ROW_LIMIT) {
      rows.set(seq, { seq, input, ...snap, ...extra, overlapped, groupOpen });
    }
    openWindows.add(seq);
    notify(seq);
    return seq;
  };
  const movedPointer = (event) => {
    const moved = lastPointer.x !== event.screenX || lastPointer.y !== event.screenY;
    lastPointer.x = event.screenX;
    lastPointer.y = event.screenY;
    return moved;
  };
  const hintTracker = (control) => {
    const elements = describedOf(control);
    return { elements, states: elements.map(renderState), changed: new Set() };
  };
  // The elements the control under the pointer names that opened while the pointer was on it: a
  // mutation touched them, or they went from not rendered to rendered. Only those are hints the
  // hover opened. A node shown all along, which the next control may hide, is not among them.
  const openedHints = (tracker) => {
    if (tracker === null) {
      return [];
    }
    return tracker.elements.filter((element, index) => {
      if (tracker.changed.has(element)) {
        return true;
      }
      const then = tracker.states[index];
      const now = renderState(element).rendered;
      // CSS can show a hint before pointerover and hide it before the next pointerover.
      // A message still visible on departure remains eligible for the next action.
      return then !== undefined && then.rendered !== null && now !== null && then.rendered !== now;
    });
  };
  // The pointer reached a control. The snapshot taken then also records the hints of the control
  // the pointer left to reach it that opened while the pointer was there, since such a hint may
  // close inside this action's window.
  const pointerOn = (event) => {
    const { control, first } = controlOf(event);
    let leftOpened = [];
    if (control !== pointerControl) {
      leftOpened = openedHints(pointerHints);
      pointerControl = control;
      pointerHints = control ? hintTracker(control) : null;
    }
    if (pointerSnap === null || pointerSnap.control !== control) {
      pointerSnap = { control, snap: { ...snapshot(control, first), leftOpened } };
    }
    return control;
  };
  // A snapshot from a hover belongs to the click that follows it only while no other input comes
  // between them. A key, typed text, or a wheel ends it, so the click takes a new one.
  const endPointerSnap = () => {
    pointerSnap = null;
  };
  const onPointerMove = (event) => {
    if (!event.isTrusted || !movedPointer(event)) {
      return;
    }
    foreignInput();
    pointerOn(event);
    countInput();
  };
  const onPointerDown = (event) => {
    if (!event.isTrusted) {
      return;
    }
    movedPointer(event);
    foreignInput();
    // A second press with no click between ends the group the first one started.
    if (pointerPressed) {
      pointerSnap = null;
    }
    pointerPressed = true;
    const control = pointerOn(event);
    pressedOn = control;
    pressFocus = paths.deepFocus().element;
    pressHints = control ? hintTracker(control) : null;
    // Speech between a hover and its press is never the click's: a timer or the test's own
    // evaluate can announce while the pointer rests on the control. So the capture is drained here
    // again, as the hover's snapshot drained it.
    drainToBackground();
    countInput();
  };
  const onClick = (event) => {
    if (!event.isTrusted) {
      return;
    }
    // The click a key fires belongs to its key: Enter on a button, Space after its keyup, and Enter
    // in a field, whose click lands on the form's submit button, which becomes the control.
    if (keyGroup !== null && event.detail === 0) {
      const { control, first } = controlOf(event);
      const row = rows.get(keyGroup.seq);
      if (row && control && control !== row.control) {
        row.control = control;
        row.first = first;
        row.path = deepPath(control);
      }
      return;
    }
    // The click a label forwards to its control, in the same task as the click on the label.
    if (forwardedClick) {
      return;
    }
    foreignInput();
    const { control, first } = controlOf(event);
    const hovered = pointerSnap !== null && pointerSnap.control === control;
    const snap = hovered ? pointerSnap.snap : snapshot(control, first);
    // A click that reuses a hover's snapshot with no press seen on this control drains the capture
    // here instead.
    if (hovered && pressedOn !== control) {
      drainToBackground();
    }
    // Focus moving to the control exposes its description to the user. Otherwise keep changes
    // since the press, including a toolbar error written while the editor retains focus.
    const gainedFocus = control !== null && pressFocus !== control && paths.deepFocus().element === control;
    const described = hovered && pressedOn === control && pressHints && !gainedFocus
      ? pressHints
      : hintTracker(control);
    pointerSnap = null;
    pointerPressed = false;
    pressedOn = null;
    pressFocus = null;
    pressHints = null;
    countInput();
    begin('click', snap, false, { described });
    forwardedClick = true;
    setTimeout(() => {
      forwardedClick = false;
    }, 0);
  };
  const onKeyDown = (event) => {
    if (!event.isTrusted) {
      return;
    }
    endPointerSnap();
    if (keyGroup !== null && event.repeat && event.key === keyGroup.key) {
      countTyping();
      return;
    }
    foreignInput();
    const key = event.key;
    if ((key === 'Enter' || key === ' ') && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const control = paths.deepFocus().element;
      if (control && control !== document.body && control !== document.documentElement && keyActivates(control, key)) {
        const snap = snapshot(control, control);
        countTyping();
        keyGroup = { seq: begin(key === 'Enter' ? 'Enter' : 'Space', snap, true), key, ending: false };
        return;
      }
    }
    countTyping();
  };
  const onKeyUp = (event) => {
    if (!event.isTrusted) {
      return;
    }
    endPointerSnap();
    if (keyGroup !== null && event.key === keyGroup.key && !keyGroup.ending) {
      // Space fires its click after this keyup, in the same task, so the group ends when the task does.
      keyGroup.ending = true;
      const ending = keyGroup;
      setTimeout(() => {
        if (keyGroup === ending) {
          endKeyGroup();
        }
      }, 0);
      countTyping();
      return;
    }
    foreignInput();
    countTyping();
  };
  const onBeforeInput = (event) => {
    if (!event.isTrusted) {
      return;
    }
    endPointerSnap();
    // The text the group's own key puts in, such as a line break, belongs to the group.
    if (keyGroup === null) {
      foreignInput();
    }
    countTyping();
  };
  const onWheel = (event) => {
    if (!event.isTrusted) {
      return;
    }
    endPointerSnap();
    foreignInput();
    countInput();
  };
  const listeners = [
    ['pointerover', onPointerMove],
    ['pointermove', onPointerMove],
    ['pointerdown', onPointerDown],
    ['click', onClick],
    ['keydown', onKeyDown],
    ['keyup', onKeyUp],
    ['beforeinput', onBeforeInput],
    ['wheel', onWheel],
  ];

  // Everything that has to be added again after document.open(), which erases every listener.
  const install = () => {
    const observed = new WeakSet();
    const counter = new MutationObserver((records) => {
      mutations += records.length;
      lastMutationAt = performance.now();
      armQuiet();
      noteDescribedChanges(records);
      for (const record of records) {
        if (record.type === 'childList') {
          for (const node of record.addedNodes) {
            if (node instanceof Element) {
              observeRootsIn(node);
            }
          }
        }
      }
    });
    const OPTIONS = { childList: true, subtree: true, attributes: true, characterData: true };
    const observeRoot = (root) => {
      if (!observed.has(root)) {
        observed.add(root);
        counter.observe(root, OPTIONS);
      }
    };
    // An observer on the document does not see inside a shadow root, so every open root is observed
    // too: those found now, inside every subtree the page adds, and at each scan. A scan runs at
    // each snapshot, each count, and each read at rest. It walks into every open root, observed or
    // not, so a root attached late to an element inside another root is found too. Only the new
    // ones are observed and counted. Returns how many roots were new.
    const observeRootsIn = (start) => {
      let found = 0;
      const scopes = [start];
      for (let scope = scopes.pop(); scope !== undefined; scope = scopes.pop()) {
        const elements = scope instanceof Element ? [scope, ...scope.querySelectorAll('*')] : [...scope.querySelectorAll('*')];
        for (const element of elements) {
          const root = element.shadowRoot;
          if (!root) {
            continue;
          }
          if (!observed.has(root)) {
            observeRoot(root);
            found += 1;
          }
          scopes.push(root);
        }
      }
      return found;
    };
    observeRoot(document);
    observeRootsIn(document);
    // The watch's own copy of the live-region capture, separate from the one a check arms later.
    const capture = (() => {
      ${LIVE_CAPTURE_IMPL}
      return observer;
    })();
    background = new Set();
    backgroundUnknown = false;
    for (const [type, listener] of listeners) {
      window.addEventListener(type, listener, true);
    }
    return {
      scan: () => observeRootsIn(document),
      remove: () => {
        for (const [type, listener] of listeners) {
          window.removeEventListener(type, listener, true);
        }
        counter.disconnect();
        capture.disconnect();
      },
    };
  };
  installed = install();

  const rowFacts = (row) => ({
    input: row.input,
    path: row.path,
    hasControl: row.control !== null && row.control !== undefined,
    controlConnected: row.control ? row.control.isConnected : false,
    hasFocus: row.focus !== null && row.focus !== undefined,
    focusUnreadable: row.focusUnreadable,
    mutations: row.mutations,
    inputs: row.inputs,
    epoch: row.epoch,
    href: row.href,
    values: row.values,
    overlapped: row.overlapped,
    groupOpen: row.groupOpen,
  });

  window.__usablWatch = {
    // The counters, after a scan for open shadow roots, so a wait for rest sees a late root too.
    counts: () => {
      scanRoots();
      return { mutations, inputs, epoch, open: openWindows.size };
    },
    // What the window after an action is waiting on, read in one call.
    state: (seq, windowMs) => {
      const row = rows.get(seq);
      const quietFor = window.__usablLiveQuietFor;
      return {
        elements: document.getElementsByTagName('*').length,
        groupOpen: row ? row.groupOpen : false,
        mutationsQuiet: performance.now() - lastMutationAt >= windowMs,
        liveQuiet: typeof quietFor === 'function' ? quietFor(windowMs) === true : false,
      };
    },
    elements: () => document.getElementsByTagName('*').length,
    // A read at rest begins: new open shadow roots are observed and counted first, and the counters
    // are read. A read that starts while a window is open is refused, so a read at rest never lands
    // inside one. So is one that starts within the typing quiet time: the quiet timer the typing
    // armed is still pending and calls again once that time is over. The read after a window may
    // start then, and says whether typing was quiet.
    beginRead: (allowOpen) => {
      if (!allowOpen && openWindows.size > 0) {
        return null;
      }
      if (!allowOpen && !typingQuiet()) {
        if (quietTimer === null) {
          armQuiet(1);
        }
        return null;
      }
      scanRoots();
      return { mutations, inputs, typingQuiet: typingQuiet() };
    },
    // A read at rest ends. It is clean only when both counters held across it and it began after
    // the typing quiet time. A clean read starts a new epoch, and the pointer must reach the control
    // again for an action to begin after it.
    endRead: (started) => {
      const clean = started !== null && started.typingQuiet === true && started.mutations === mutations && started.inputs === inputs;
      if (clean) {
        epoch += 1;
        pointerSnap = null;
      }
      return { clean, epoch, mutations, inputs };
    },
    row: (seq) => {
      const row = rows.get(seq);
      return row ? rowFacts(row) : null;
    },
    element: (seq, which) => {
      const row = rows.get(seq);
      return row ? (row[which] ?? null) : null;
    },
    // The elements the control's aria-controls names, in the control's own tree, and the ones it
    // sets through element reflection. The browser does not give that relation for ids inside a
    // shadow root, so it is read here.
    controlled: (seq) => {
      const row = rows.get(seq);
      return relatedBy(row ? row.control : null, 'aria-controls', 'ariaControlsElements');
    },
    // For a click: the elements the control names through aria-describedby that changed after the
    // click event, by a mutation inside them or by being rendered or not, or holding text of
    // another length, than at the click; or that it names now and did not name at the click, or
    // named then and does not now. What the hover, the press, and the focus it gives opened before
    // the click is not among them. With no record from the click, every element the control names
    // is among them.
    describedChanged: (seq) => {
      const row = rows.get(seq);
      const control = row ? row.control : null;
      if (!control) {
        return [];
      }
      const now = describedOf(control);
      const described = row.described;
      if (!described) {
        return now;
      }
      const found = [...described.changed];
      described.elements.forEach((element, index) => {
        const then = described.states[index];
        if (!found.includes(element) && (then === undefined || !sameRenderState(then, renderState(element)))) {
          found.push(element);
        }
      });
      for (const element of [...now, ...described.elements]) {
        if (!found.includes(element) && !(now.includes(element) && described.elements.includes(element))) {
          found.push(element);
        }
      }
      return found.slice(0, 32);
    },
    // For a click: the elements that the control the pointer left to reach this one names through
    // aria-describedby and that opened while the pointer was on that control.
    leftHints: (seq) => {
      const row = rows.get(seq);
      return row && Array.isArray(row.leftOpened) ? row.leftOpened : [];
    },
    background: () => ({ regions: [...background], unknown: backgroundUnknown }),
    href: () => String(location.href),
    // The window after an action closes. Returns whether an input overlapped it, and clears the row.
    close: (seq) => {
      const row = rows.get(seq);
      openWindows.delete(seq);
      rows.delete(seq);
      armQuiet();
      return row ? row.overlapped : true;
    },
    // document.open() erased every listener and replaced the page. Every open window and every row
    // belongs to the page that went, so they end here: the client gives those actions a navigated
    // gap, and a read at rest of the new page is no longer refused.
    reinstall: () => {
      installed.remove();
      rows.clear();
      openWindows.clear();
      keyGroup = null;
      pointerSnap = null;
      pointerPressed = false;
      pointerControl = null;
      pointerHints = null;
      pressedOn = null;
      pressHints = null;
      pressFocus = null;
      lastPointer.x = null;
      lastPointer.y = null;
      installed = install();
    },
    shutdown: () => {
      installed.remove();
      if (quietTimer !== null) {
        clearTimeout(quietTimer);
      }
      rows.clear();
      openWindows.clear();
    },
  };
})();`;
}
