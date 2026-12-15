/**
 * The watch of a test's own actions in real Chromium, through the Playwright helper. Each fixture
 * below is a page from the pass criteria of the second step source. A test starts the watch before
 * page.goto, waits for the page to be at rest with watch.settled(), acts the way a Playwright test
 * does, and reads what the watch judged. Most read the watch's records directly; the cases about
 * checkPage itself go through checkPage.
 */
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type { Draft } from '../../src/contracts/index.js';
import { checkPage, watchActions, type ActionWatch } from '../../src/surfaces/playwright-helper.js';
import { SETTLED_WAIT_CAP_MS, watchSessionOf } from '../../src/voicing/action-watch.js';
import { observedActions, watchedActionDrafts, type WatchRecords } from '../../src/voicing/watched-actions.js';
import { BROWSER_HOOK_LIMIT_MS, SCAN_WITH_WAIT_LIMIT_MS } from '../support/timing.js';

// Time limits follow the rule in test/support/timing.ts. Each action waits at least two seconds for
// its window, and the first read of each page waits for it to settle, so each test has the limit for
// a scan that also waits. Measured on a loaded machine, one test takes up to about 20 seconds.
// The 51-action test repeats a bounded window on purpose, so it has its own limit below.
//
// 51 actions, each with its own window of at least two seconds and its own read at rest. A run of
// this test alone took 134 seconds on a heavily loaded machine. Three times that is 402 seconds, so
// the limit is 600 seconds.
const MANY_ACTIONS_LIMIT_MS = 600_000;

function page(title: string, body: string, script = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main><script>${script}</script></body></html>`;
}

// A Save button that adds text no live region announces.
const SILENT = page(
  'Silent',
  '<button type="button" id="save">Save</button><div id="out"></div>',
  `document.getElementById('save').addEventListener('click', () => { const p = document.createElement('p'); p.textContent = 'Saved'; document.getElementById('out').appendChild(p); });`,
);

// A Save button that writes into a shown polite region.
const ANNOUNCING = page(
  'Announcing',
  '<button type="button" id="save">Save</button><div role="status" id="status"></div>',
  `document.getElementById('save').addEventListener('click', () => { document.getElementById('status').textContent = 'Saved'; });`,
);

// Rows with an email address. Delete removes its row. With moveFocus, focus moves to the next row's
// Delete button, whose name says which row it deletes.
function rows(moveFocus: boolean): string {
  return page(
    'Rows',
    `<table><thead><tr><th>Email</th><th>Action</th></tr></thead><tbody>
      <tr id="row-1"><td>alice@example.com</td><td><button type="button" id="delete-1">Delete row 1</button></td></tr>
      <tr id="row-2"><td>bob@example.com</td><td><button type="button" id="delete-2">Delete row 2</button></td></tr>
    </tbody></table>`,
    `document.getElementById('delete-1').addEventListener('click', () => {
      document.getElementById('row-1').remove();
      ${moveFocus ? "document.getElementById('delete-2').focus();" : ''}
    });`,
  );
}

// An Invite button that shows a toast no live region announces.
const INVITE = page(
  'Invite',
  '<button type="button" id="invite">Invite</button><div id="toasts"></div>',
  `document.getElementById('invite').addEventListener('click', () => { const t = document.createElement('div'); t.className = 'toast'; t.textContent = 'Invited alice@example.com'; document.getElementById('toasts').appendChild(t); });`,
);

// A disclosure whose button holds only an icon, and one inside a web component's open shadow root.
const DISCLOSURE = page(
  'Disclosure',
  `<button type="button" id="toggle" aria-expanded="false" aria-controls="panel" aria-label="Details">
     <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8l8 8 8-8" stroke="black" fill="none"/></svg>
   </button>
   <div id="panel" hidden><p>More details</p></div>
   <x-disclosure id="shipping"></x-disclosure>`,
  `document.getElementById('toggle').addEventListener('click', (event) => {
     const button = event.currentTarget;
     const open = button.getAttribute('aria-expanded') !== 'true';
     button.setAttribute('aria-expanded', String(open));
     document.getElementById('panel').hidden = !open;
   });
   customElements.define('x-disclosure', class extends HTMLElement {
     constructor() {
       super();
       const root = this.attachShadow({ mode: 'open' });
       root.innerHTML = '<button type="button" id="inner-toggle" aria-expanded="false" aria-controls="inner-panel">Shipping</button><div id="inner-panel" hidden><p>Ships in two days</p></div>';
       root.getElementById('inner-toggle').addEventListener('click', () => {
         const button = root.getElementById('inner-toggle');
         const open = button.getAttribute('aria-expanded') !== 'true';
         button.setAttribute('aria-expanded', String(open));
         root.getElementById('inner-panel').hidden = !open;
       });
     }
   });`,
);

// A filter field with a debounce, 300 ms unless given, a list it filters, and a Save button that adds
// silent text. With announce, the filter also writes the count of results into a polite region.
function filter(announce: boolean, debounceMs = 300): string {
  return page(
    'Filter',
    `<label>Filter <input id="filter" type="text" /></label>
     <ul id="list"><li>Alpha</li><li>Beta</li><li>Gamma</li><li>Delta</li></ul>
     <div role="status" id="results"></div>
     <button type="button" id="save">Save</button><div id="out"></div>`,
    `let timer = null;
     document.getElementById('filter').addEventListener('input', (event) => {
       clearTimeout(timer);
       timer = setTimeout(() => {
         const query = event.target.value.toLowerCase();
         let shown = 0;
         for (const item of document.querySelectorAll('#list li')) {
           const keep = item.textContent.toLowerCase().includes(query);
           item.hidden = !keep;
           if (keep) shown += 1;
         }
         document.getElementById('list').dataset.filtered = query;
         ${announce ? "document.getElementById('results').textContent = shown + ' results';" : ''}
       }, ${String(debounceMs)});
     });
     document.getElementById('save').addEventListener('click', () => { const p = document.createElement('p'); p.textContent = 'Saved'; document.getElementById('out').appendChild(p); });`,
  );
}

// A menu trigger that opens on pointerdown, the way Radix does, and moves focus into the menu.
const RADIX = page(
  'Menu',
  `<button type="button" id="trigger" aria-haspopup="menu" aria-expanded="false" aria-controls="menu">Actions</button>
   <div role="menu" id="menu" hidden><div role="menuitem" tabindex="-1" id="first">Rename</div><div role="menuitem" tabindex="-1">Remove</div></div>`,
  `const trigger = document.getElementById('trigger');
   trigger.addEventListener('pointerdown', (event) => {
     event.preventDefault();
     trigger.setAttribute('aria-expanded', 'true');
     document.getElementById('menu').hidden = false;
     document.getElementById('first').focus();
   });`,
);

// A menu toggle with no aria-controls: it shows a list of links and keeps focus.
const MENU_NO_CONTROLS = page(
  'Menu',
  `<button type="button" id="toggle" aria-expanded="false">Menu</button>
   <ul id="items" hidden><li><a href="#one">One</a></li><li><a href="#two">Two</a></li></ul>`,
  `document.getElementById('toggle').addEventListener('click', (event) => {
     event.currentTarget.setAttribute('aria-expanded', 'true');
     document.getElementById('items').hidden = false;
   });`,
);

// A status ticker that writes every second, and a Save button that adds silent text.
const TICKER = page(
  'Ticker',
  '<div role="status" id="ticker">Updated now</div><button type="button" id="save">Save</button><div id="out"></div>',
  `let seconds = 0;
   setInterval(() => { seconds += 1; document.getElementById('ticker').textContent = 'Updated ' + seconds + ' s ago'; }, 1000);
   document.getElementById('save').addEventListener('click', () => { const p = document.createElement('p'); p.textContent = 'Saved'; document.getElementById('out').appendChild(p); });`,
);

// A web component whose open shadow root holds text, and a Save button that adds silent text.
const SHADOW_TEXT = page(
  'Shadow',
  '<x-note id="note"></x-note><button type="button" id="save">Save</button><div id="out"></div>',
  `customElements.define('x-note', class extends HTMLElement {
     constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<p id="text">Draft</p>'; }
   });
   document.getElementById('save').addEventListener('click', () => { const p = document.createElement('p'); p.textContent = 'Saved'; document.getElementById('out').appendChild(p); });`,
);

// A div with a click handler and no role, which adds silent text.
const DIV_HANDLER = page(
  'Cards',
  '<div id="card" style="padding: 12px; border: 1px solid black">Open card</div><div id="out"></div>',
  `document.getElementById('card').addEventListener('click', () => { const p = document.createElement('p'); p.textContent = 'Card opened'; document.getElementById('out').appendChild(p); });`,
);

// A label for a checkbox, a form that submits through its button, and a link. Each change adds
// silent text, so the draft names the control the watch read.
const FORM = page(
  'Form',
  `<label for="agree" id="agree-label">Agree to the terms</label><input type="checkbox" id="agree" />
   <form id="form"><label>Name <input type="text" id="name" /></label><button type="submit" id="add">Add</button></form>
   <a href="#more" id="more">More</a>
   <div id="out"></div>`,
  `const note = (text) => { const p = document.createElement('p'); p.textContent = text; document.getElementById('out').appendChild(p); };
   document.getElementById('agree').addEventListener('change', () => note('Terms accepted'));
   document.getElementById('form').addEventListener('submit', (event) => { event.preventDefault(); note('Added'); });`,
);

// A menu shown by :focus-within, with no DOM change.
const FOCUS_WITHIN = page(
  'Navigation',
  `<style>.items { display: none; } .menu:focus-within .items { display: block; }</style>
   <nav class="menu" aria-label="Main"><button type="button" id="menu-button">Menu</button>
   <ul class="items"><li><a href="#one">One</a></li><li><a href="#two">Two</a></li></ul></nav>`,
);

// A Save button that renames itself to Saved and keeps focus.
const RENAME = page(
  'Rename',
  '<button type="button" id="save">Save</button>',
  `document.getElementById('save').addEventListener('click', (event) => { event.currentTarget.textContent = 'Saved'; });`,
);

// A button inside a closed shadow root, and one inside an open shadow root, each adding silent text.
const SHADOW_BUTTONS = page(
  'Shadow buttons',
  '<x-closed id="closed-host"></x-closed><x-open id="open-host"></x-open><div id="out"></div>',
  `const note = (text) => { const p = document.createElement('p'); p.textContent = text; document.getElementById('out').appendChild(p); };
   customElements.define('x-closed', class extends HTMLElement {
     constructor() { super(); const root = this.attachShadow({ mode: 'closed' }); root.innerHTML = '<button type="button">Closed save</button>'; root.querySelector('button').addEventListener('click', () => note('Saved in closed')); }
   });
   customElements.define('x-open', class extends HTMLElement {
     constructor() { super(); const root = this.attachShadow({ mode: 'open' }); root.innerHTML = '<div><button type="button" id="open-save">Open save</button></div>'; root.querySelector('button').addEventListener('click', () => note('Saved in open')); }
   });`,
);

// Two buttons that each add silent text.
const TWO = page(
  'Two',
  '<button type="button" id="save">Save</button><button type="button" id="next">Next</button><div id="out"></div>',
  `const note = (text) => { const p = document.createElement('p'); p.textContent = text; document.getElementById('out').appendChild(p); };
   document.getElementById('save').addEventListener('click', () => note('Saved'));
   document.getElementById('next').addEventListener('click', () => note('Next step'));`,
);

// A link to the silent page, which loads a new document.
const LINK = page('Start', '<a href="/silent" id="go">Go to the form</a>');

// A page that stops every input event before any later listener sees it, and changes on click.
const SUPPRESS = page(
  'Suppress',
  '<button type="button" id="save">Save</button><div id="out"></div>',
  `for (const type of ['pointerover', 'pointermove', 'pointerdown', 'pointerup', 'click', 'keydown', 'keyup', 'beforeinput', 'wheel']) {
     window.addEventListener(type, (event) => {
       event.stopImmediatePropagation();
       if (type === 'click') { const p = document.createElement('p'); p.textContent = 'Saved'; document.getElementById('out').appendChild(p); }
     }, true);
   }`,
);

// The script of a Save button that adds text no live region announces.
const SAVE_SILENT = `document.getElementById('save').addEventListener('click', () => { const p = document.createElement('p'); p.textContent = 'Saved'; document.getElementById('out').appendChild(p); });`;

// A button that replaces the document with document.open(). The page it writes has a silent Save.
const REPLACED =
  '<!doctype html><html lang="en"><head><title>Replaced</title></head><body><main><h1>Replaced</h1><button type="button" id="save">Save</button><div id="out"></div></main>' +
  `<script>${SAVE_SILENT}</script></body></html>`;
const DOC_OPEN = page(
  'Open',
  '<button type="button" id="replace">Replace</button>',
  `document.getElementById('replace').addEventListener('click', () => {
     document.open();
     document.write(${JSON.stringify(REPLACED).split('</').join('<\\/')});
     document.close();
   });`,
);

// A button that changes nothing.
const NOTHING = page('Counter', '<button type="button" id="tap">Tap</button>');

// A table row with two range inputs whose values the browser puts in the cells' and the row's
// names, and a second table where moving the range also rewrites a note in the same cell. A click
// moves a range to its middle: 50 for the first, 100 for the second and the third.
const VALUE_ROWS = page(
  'Levels',
  `<table><tbody><tr>
     <td><input type="range" id="volume" aria-label="Volume" min="0" max="100" value="10" style="width: 300px" /></td>
     <td><input type="range" id="bass" aria-label="Bass" min="0" max="200" value="20" style="width: 300px" /></td>
   </tr></tbody></table>
   <table><tbody><tr><td><input type="range" id="treble" aria-label="Treble" min="0" max="200" value="30" style="width: 300px" /><span id="note">Kept</span></td></tr></tbody></table>`,
  `const rewrite = () => { document.getElementById('note').firstChild.data = 'Changed'; };
   document.getElementById('treble').addEventListener('input', rewrite);`,
);

// A Next button that changes the address path through pushState and adds silent text.
const PUSH_STATE = page(
  'Steps',
  '<button type="button" id="next">Next</button><div id="out"></div>',
  `document.getElementById('next').addEventListener('click', () => {
     history.pushState({}, '', '/push-state/two');
     const p = document.createElement('p'); p.textContent = 'Step two'; document.getElementById('out').appendChild(p);
   });`,
);

// Archive buttons that show a hint on hover, which they name through aria-describedby: one in the
// page, one inside a web component's open shadow root. A click changes nothing else.
const HINTS = page(
  'Hints',
  `<button type="button" id="archive" aria-describedby="archive-hint">Archive</button><div id="archive-hint" hidden>Moves the item to the archive</div>
   <x-hint id="hint-host"></x-hint>`,
  `const hover = (button, hint) => {
     button.addEventListener('mouseenter', () => { hint.hidden = false; });
     button.addEventListener('mouseleave', () => { hint.hidden = true; });
   };
   hover(document.getElementById('archive'), document.getElementById('archive-hint'));
   customElements.define('x-hint', class extends HTMLElement {
     constructor() {
       super();
       const root = this.attachShadow({ mode: 'open' });
       root.innerHTML = '<button type="button" id="inner-archive" aria-describedby="inner-hint">Archive draft</button><div id="inner-hint" hidden>Moves the draft to the archive</div>';
       hover(root.getElementById('inner-archive'), root.getElementById('inner-hint'));
     }
   });`,
);

// A filter that writes its count of results into a polite region on each input, and shows a busy
// dot that blinks for one and a half seconds after the last key, so the page is not at rest then. A
// Save button adds silent text.
const FILTER_BUSY = page(
  'Filter',
  `<label>Filter <input id="filter" type="text" /></label>
   <ul id="list"><li>Alpha</li><li>Beta</li><li>Gamma</li><li>Delta</li></ul>
   <div role="status" id="results"></div><span id="dot"></span>
   <button type="button" id="save">Save</button><div id="out"></div>`,
  `let blink = null;
   let stopAt = 0;
   document.getElementById('filter').addEventListener('input', (event) => {
     const query = event.target.value.toLowerCase();
     let shown = 0;
     for (const item of document.querySelectorAll('#list li')) {
       const keep = item.textContent.toLowerCase().includes(query);
       item.hidden = !keep;
       if (keep) shown += 1;
     }
     document.getElementById('results').textContent = shown + ' results';
     stopAt = performance.now() + 1500;
     if (blink === null) {
       blink = setInterval(() => {
         const dot = document.getElementById('dot');
         dot.dataset.on = dot.dataset.on === '1' ? '0' : '1';
         if (performance.now() > stopAt) { clearInterval(blink); blink = null; }
       }, 100);
     }
   });
   ${SAVE_SILENT}`,
);

// A web component defined only when the test calls defineLater(). Its upgrade attaches an open
// shadow root with text and a button to an element already on the page, which changes nothing in
// the light tree. A Tap button changes nothing.
const LATE_ROOT = page(
  'Late',
  '<x-late id="late"></x-late><button type="button" id="tap">Tap</button>',
  `window.defineLater = () => customElements.define('x-late', class extends HTMLElement {
     constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<p>Three new messages</p><button type="button">Open inbox</button>'; }
   });`,
);

// A Save button that writes an error into the element it names through aria-describedby, with no
// live region.
const DESCRIBED_ERROR = page(
  'Form',
  '<label>Name <input id="name" /></label><button type="button" id="save" aria-describedby="save-error">Save</button><div id="save-error"></div>',
  `document.getElementById('save').addEventListener('click', () => {
     const p = document.createElement('p');
     p.textContent = 'Name is required';
     document.getElementById('save-error').replaceChildren(p);
   });`,
);

// Copy and Pin, each with a hint shown on mouseenter and hidden on mouseleave, named through
// aria-describedby and placed so it does not move the buttons. Copy changes nothing. Pin changes
// nothing, or, with pinWrites, adds text no live region announces.
function hintPair(pinWrites: boolean): string {
  return page(
    'Hints',
    `<button type="button" id="copy" aria-describedby="copy-hint">Copy</button>
     <div id="copy-hint" hidden style="position: absolute; top: 300px; left: 10px">Copies the link</div>
     <button type="button" id="pin" aria-describedby="pin-hint">Pin</button>
     <div id="pin-hint" hidden style="position: absolute; top: 300px; left: 10px">Pins the item</div>
     <div id="out"></div>`,
    `for (const [id, hintId] of [['copy', 'copy-hint'], ['pin', 'pin-hint']]) {
       const button = document.getElementById(id);
       const hint = document.getElementById(hintId);
       button.addEventListener('mouseenter', () => { hint.hidden = false; });
       button.addEventListener('mouseleave', () => { hint.hidden = true; });
     }
     ${pinWrites ? "document.getElementById('pin').addEventListener('click', () => { const p = document.createElement('p'); p.textContent = 'Pinned'; document.getElementById('out').appendChild(p); });" : ''}`,
  );
}

// A polite region that the test's own announce() writes "4 results" into, standing in for a timer or
// a pushed update. With busy, a dot also blinks for one and a half seconds. Save adds silent text.
const EVAL_ANNOUNCE = page(
  'Feed',
  `<div role="status" id="results"></div><span id="dot"></span>
   <button type="button" id="save">Save</button><div id="out"></div>`,
  `let blink = null;
   let stopAt = 0;
   window.announce = (busy) => {
     document.getElementById('results').textContent = '4 results';
     if (!busy) return;
     stopAt = performance.now() + 1500;
     if (blink === null) {
       blink = setInterval(() => {
         const dot = document.getElementById('dot');
         dot.dataset.on = dot.dataset.on === '1' ? '0' : '1';
         if (performance.now() > stopAt) { clearInterval(blink); blink = null; }
       }, 100);
     }
   };
   ${SAVE_SILENT}`,
);

// An Info button that changes nothing and names a hint through aria-describedby. The hint opens when
// the button takes focus, and, with hover, also on mouseenter through a show() that sets its text.
function focusHint(hover: boolean): string {
  return page(
    'Focus hint',
    `<button type="button" id="info" aria-describedby="info-hint">Info</button><div id="info-hint" hidden style="position: absolute; top: 300px; left: 10px"></div>`,
    `const button = document.getElementById('info');
     const hint = document.getElementById('info-hint');
     const show = () => { hint.textContent = 'Shows the details'; hint.hidden = false; };
     const hide = () => { hint.hidden = true; };
     button.addEventListener('focus', show);
     button.addEventListener('blur', hide);
     ${hover ? "button.addEventListener('mouseenter', show); button.addEventListener('mouseleave', () => { if (document.activeElement !== button) hide(); });" : ''}`,
  );
}

// A password field whose rules, named through aria-describedby, show while it has focus.
const PASSWORD_RULES = page(
  'Sign up',
  `<label>Password <input id="pw" type="password" aria-describedby="pw-rules" /></label><ul id="pw-rules" hidden><li>At least 12 characters</li><li>One number</li></ul>`,
  `const field = document.getElementById('pw');
   const rules = document.getElementById('pw-rules');
   field.addEventListener('focus', () => { rules.hidden = false; });
   field.addEventListener('blur', () => { rules.hidden = true; });`,
);

// Save names an error through aria-describedby. The error is in the page from the start, hidden by
// CSS until the form has the class invalid, which Save adds. No live region.
const CLASS_ERROR = page(
  'Form',
  `<style>#save-error { display: none } form.invalid #save-error { display: block }</style>
   <form id="form"><label>Name <input id="name" /></label><button type="button" id="save" aria-describedby="save-error">Save</button><p id="save-error">Name is required</p></form>`,
  `document.getElementById('save').addEventListener('click', () => { document.getElementById('form').classList.add('invalid'); });`,
);

// Details names a message that is shown all along. Dismiss hides that message and does nothing else.
const LEFT_HIDES = page(
  'Draft',
  `<button type="button" id="details" aria-describedby="message">Details</button> <button type="button" id="dismiss">Dismiss</button><p id="message">Draft has 3 errors</p>`,
  `document.getElementById('dismiss').addEventListener('click', () => { document.getElementById('message').hidden = true; });`,
);

// x-outer renders an open shadow root that holds an x-inner element. x-inner is defined only when the
// test calls defineInner(); its upgrade attaches an open root with text and a button to an element
// already inside x-outer's root. A Tap button changes nothing.
const LATE_NESTED_ROOT = page(
  'Nested',
  '<x-outer id="outer"></x-outer><button type="button" id="tap">Tap</button>',
  `customElements.define('x-outer', class extends HTMLElement {
     constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<section><x-inner></x-inner></section>'; }
   });
   window.defineInner = () => customElements.define('x-inner', class extends HTMLElement {
     constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<p>Three new messages</p><button type="button">Open inbox</button>'; }
   });`,
);

const PAGES: Record<string, string> = {
  '/silent': SILENT,
  '/announcing': ANNOUNCING,
  '/rows-focus': rows(true),
  '/rows-body': rows(false),
  '/invite': INVITE,
  '/disclosure': DISCLOSURE,
  '/filter': filter(false),
  '/filter-announce': filter(true),
  '/radix': RADIX,
  '/menu-no-controls': MENU_NO_CONTROLS,
  '/ticker': TICKER,
  '/shadow-text': SHADOW_TEXT,
  '/div-handler': DIV_HANDLER,
  '/form': FORM,
  '/focus-within': FOCUS_WITHIN,
  '/rename': RENAME,
  '/shadow-buttons': SHADOW_BUTTONS,
  '/two': TWO,
  '/link': LINK,
  '/suppress': SUPPRESS,
  '/doc-open': DOC_OPEN,
  '/nothing': NOTHING,
  '/push-state': PUSH_STATE,
  '/value-rows': VALUE_ROWS,
  '/hints': HINTS,
  '/filter-busy': FILTER_BUSY,
  '/late-root': LATE_ROOT,
  '/described-error': DESCRIBED_ERROR,
  '/hint-pair': hintPair(false),
  '/hint-pair-writes': hintPair(true),
  '/filter-announce-500': filter(true, 500),
  '/eval-announce': EVAL_ANNOUNCE,
  '/css-hints': page('Hints',
    '<style>.hint { display:none; position:absolute } #copy:hover + .hint, #pin:hover + .hint { display:block }</style>' +
    '<button id="copy" aria-describedby="copy-hint">Copy</button><span id="copy-hint" class="hint">Copies the link</span>' +
    '<button id="pin" aria-describedby="pin-hint">Pin</button><span id="pin-hint" class="hint">Pins the item</span>', ''),
  '/toolbar-focus': page('Editor',
    '<textarea id="editor" autofocus></textarea><button id="link" aria-describedby="message">Link</button><p id="message"></p>',
    "document.getElementById('link').onmousedown = event => { event.preventDefault(); document.getElementById('message').textContent = 'Select some text first'; };"),
  '/focus-hint': focusHint(false),
  '/focus-hover-hint': focusHint(true),
  '/password-rules': PASSWORD_RULES,
  '/class-error': CLASS_ERROR,
  '/left-hides': LEFT_HIDES,
  '/late-nested-root': LATE_NESTED_ROOT,
};

// Add the marker from each fixed fixture name before the server accepts requests.
const FIXTURES = new Map(Object.entries(PAGES).map(([name, html]) => [
  name, html.replace('<main>', `<main data-fixture="${name}">`),
]));

function silentChange(drafts: readonly Draft[]): Draft[] {
  return drafts.filter((draft) => draft.rule === 'voicing/silent-change');
}

// The reason of each gap draft, and fail for each finding, in order.
function outcomes(drafts: readonly Draft[]): string[] {
  return drafts.map((draft) => (draft.confidence === 'fail' ? 'finding' : String(draft.evidence.extra?.reason)));
}

describe.skipIf(process.env.USABL_INTEGRATION !== '1')('the watch of a test\'s own actions in Chromium', { timeout: SCAN_WITH_WAIT_LIMIT_MS }, () => {
  let browser: Browser;
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = createServer((req, res) => {
      const path = (req.url ?? '/').split(/[?#]/)[0] ?? '/';
      const body = FIXTURES.get(path);
      if (body === undefined) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('test server has no port');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, BROWSER_HOOK_LIMIT_MS);

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }, BROWSER_HOOK_LIMIT_MS);

  // A fresh page with a watch started before page.goto, at rest when the test begins.
  async function watched(path: string): Promise<{ context: BrowserContext; page: Page; watch: ActionWatch }> {
    const context = await browser.newContext();
    const pwPage = await context.newPage();
    const watch = await watchActions(pwPage);
    await pwPage.goto(`${baseUrl}${path}`);
    expect(await watch.settled()).toBe(true);
    return { context, page: pwPage, watch };
  }

  // Stops the watch and returns what it judged, as checkPage would report it.
  async function judged(watch: ActionWatch): Promise<{ records: WatchRecords; drafts: Draft[] }> {
    const session = watchSessionOf(watch);
    if (session === undefined) throw new Error('not a watch');
    const records = await session.stop();
    return { records, drafts: watchedActionDrafts(records, 'page') };
  }

  async function centerOf(pwPage: Page, selector: string): Promise<{ x: number; y: number }> {
    const box = await pwPage.locator(selector).boundingBox();
    if (box === null) throw new Error(`${selector} has no box`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }

  async function use<T>(path: string, run: (pwPage: Page, watch: ActionWatch) => Promise<T>): Promise<T> {
    const { context, page: pwPage, watch } = await watched(path);
    try {
      return await run(pwPage, watch);
    } finally {
      await context.close();
    }
  }

  describe('through checkPage', () => {
    it('finds a mouse click on a silent Save, where focus on the Save button itself is not a move', async () => {
      await use('/silent', async (pwPage, watch) => {
        await pwPage.click('#save');
        await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
        const result = await checkPage(pwPage, { reachedWhen: '#save', watch, keyboardWalk: false });
        const drafts = silentChange(result.advisory ?? []);
        expect(outcomes(drafts)).toEqual(['finding']);
        expect(drafts[0]).toMatchObject({ elementPath: '#save', role: 'button', evidenceClass: 'preview' });
        expect(drafts[0]?.evidence.extra).toMatchObject({ action: { number: 1, input: 'click', control: '#save' } });
        expect(result.observed).toEqual({ actions: 1, judged: 1, gaps: 0 });
        expect(result.summary).toContain('1 action(s) observed, 1 judged, 0 not judged');
        // Preview decides nothing.
        expect(result.failures.filter((draft) => draft.layer === 'voicing')).toEqual([]);
      });
    });

    it('records the next click when a new watch starts on the same document', async () => {
      await use('/silent', async (page, first) => {
        await page.click('#save');
        const initial = await checkPage(page, { reachedWhen: '#save', watch: first, keyboardWalk: false });
        expect(initial.observed?.actions).toBe(1);
        const second = await watchActions(page);
        expect(await second.settled()).toBe(true);
        await page.click('#save');
        const next = await checkPage(page, { reachedWhen: '#save', watch: second, keyboardWalk: false });
        expect(next.observed?.actions).toBe(1);
      });
    });

    it('keeps the active watch when another watch starts on the same page', async () => {
      await use('/silent', async (page, first) => {
        await expect(watchActions(page)).rejects.toThrow(/already has an active watch/);
        await page.click('#save');
        const result = await checkPage(page, { reachedWhen: '#save', watch: first, keyboardWalk: false });
        expect(result.observed?.actions).toBe(1);
      });
    });

    it('finds Enter on a silent Save once, as one action and not a gap', async () => {
      await use('/silent', async (pwPage, watch) => {
        await pwPage.focus('#save');
        await pwPage.keyboard.press('Enter');
        await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
        const result = await checkPage(pwPage, { reachedWhen: '#save', watch, keyboardWalk: false });
        const drafts = silentChange(result.advisory ?? []);
        expect(outcomes(drafts)).toEqual(['finding']);
        expect(drafts[0]?.evidence.extra).toMatchObject({ action: { number: 1, input: 'Enter', control: '#save' } });
        expect(result.observed).toEqual({ actions: 1, judged: 1, gaps: 0 });
      });
    });

    it('finds nothing for a click or Enter on a Save that announces', async () => {
      for (const act of ['click', 'Enter'] as const) {
        await use('/announcing', async (pwPage, watch) => {
          if (act === 'click') {
            await pwPage.click('#save');
          } else {
            await pwPage.focus('#save');
            await pwPage.keyboard.press('Enter');
          }
          await expect.poll(() => pwPage.textContent('#status')).toBe('Saved');
          const result = await checkPage(pwPage, { reachedWhen: '#save', watch, keyboardWalk: false });
          expect(silentChange(result.advisory ?? [])).toEqual([]);
          expect(result.observed).toEqual({ actions: 1, judged: 1, gaps: 0 });
        });
      }
    });

    it('reads 0 actions observed for a click page script dispatches', async () => {
      await use('/silent', async (pwPage, watch) => {
        await pwPage.evaluate(() => (document.getElementById('save') as HTMLButtonElement).click());
        await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
        const result = await checkPage(pwPage, { reachedWhen: '#save', watch, keyboardWalk: false });
        expect(result.observed?.actions).toBe(0);
        expect(result.summary).toContain('0 actions observed');
      });
    });

    it('does not read the clicks of a flow requirement that checkPage runs after the watch', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'usabl-watch-flow-'));
      try {
        await writeFile(
          join(dir, 'usabl.config.json'),
          JSON.stringify({
            appBaseUrl: baseUrl,
            uiFileGlobs: ['src/**'],
            discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
            surfaces: [{ id: 'save', url: `${baseUrl}/silent`, files: ['src/save.tsx'] }],
            requirements: 'requirements',
            guardedPaths: [],
          }),
        );
        await mkdir(join(dir, 'requirements'));
        await writeFile(
          join(dir, 'requirements', 'save.yaml'),
          `version: 1
requirements:
  - id: save-flow
    kind: flow
    surface: save
    description: Saving works.
    assertion:
      type: flow
      steps:
        - do: click
          selector: '#save'
    approved: true
`,
        );
        await use('/silent', async (pwPage, watch) => {
          const result = await checkPage(pwPage, { reachedWhen: '#save', watch, screenId: 'save', projectRoot: dir, keyboardWalk: false });
          // The flow clicked Save, and the flow's own loop judged it. The watch observed nothing.
          expect(result.observed).toEqual({ actions: 0, judged: 0, gaps: 0 });
          expect(await pwPage.textContent('#out')).toBe('Saved');
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('gives the same result without a watch as on a page that was never watched', async () => {
      const results: string[] = [];
      for (const withWatch of [false, true]) {
        const context = await browser.newContext();
        try {
          const pwPage = await context.newPage();
          const watch = withWatch ? await watchActions(pwPage) : null;
          await pwPage.goto(`${baseUrl}/silent`);
          if (watch !== null) {
            expect(await watch.settled()).toBe(true);
          }
          await pwPage.click('#save');
          await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
          if (watch !== null) {
            await watch.stop();
          }
          const result = await checkPage(pwPage, { reachedWhen: '#save', tabCap: 10 });
          expect(result).not.toHaveProperty('observed');
          results.push(JSON.stringify(result));
        } finally {
          await context.close();
        }
      }
      expect(results[1]).toBe(results[0]);
    });

    // checkPage without a watch gives the result it gave before the watch existed, on every fixture
    // these tests use: a page the watch watched and then stopped gives the same result, byte for
    // byte, as a page that was never watched.
    for (const path of Object.keys(PAGES)) {
      it(`gives the same result without a watch on ${path} as on a page that was never watched`, async () => {
        const results: string[] = [];
        for (const withWatch of [false, true]) {
          const context = await browser.newContext();
          try {
            const pwPage = await context.newPage();
            const watch = withWatch ? await watchActions(pwPage) : null;
            await pwPage.goto(`${baseUrl}${path}`);
            if (watch !== null) {
              expect(await watch.settled()).toBe(true);
              await watch.stop();
            }
            const result = await checkPage(pwPage, { reachedWhen: `main[data-fixture="${path}"]`, tabCap: 10 });
            expect(result.gaps.map((gap) => gap.ref)).not.toContain('readiness:page');
            expect(result).not.toHaveProperty('observed');
            results.push(JSON.stringify(result));
          } finally {
            await context.close();
          }
        }
        expect(results[1]).toBe(results[0]);
      });
    }
  });

  it('finds no silent change when Delete moves focus to the next row\'s named Delete button', async () => {
    await use('/rows-focus', async (pwPage, watch) => {
      await pwPage.click('#delete-1');
      await expect.poll(() => pwPage.locator('#row-1').count()).toBe(0);
      const { drafts, records } = await judged(watch);
      expect(drafts).toEqual([]);
      expect(observedActions(records)).toEqual({ actions: 1, judged: 1, gaps: 0 });
    });
  });

  it('finds Delete that leaves focus on the body, says the control left the page, and shows no email', async () => {
    await use('/rows-body', async (pwPage, watch) => {
      await pwPage.click('#delete-1');
      await expect.poll(() => pwPage.locator('#row-1').count()).toBe(0);
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['finding']);
      expect(drafts[0]?.evidence.extra).toMatchObject({ controlLeftPage: true, removed: expect.objectContaining({ row: 1 }) });
      expect(JSON.stringify(drafts)).not.toContain('alice');
    });
  });

  it('shows no email from a silent toast that names one', async () => {
    await use('/invite', async (pwPage, watch) => {
      await pwPage.click('#invite');
      await expect.poll(() => pwPage.textContent('#toasts')).toBe('Invited alice@example.com');
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['finding']);
      expect(JSON.stringify(drafts)).not.toContain('alice');
      expect(JSON.stringify(drafts)).not.toContain('Invited');
    });
  });

  it('finds nothing for a click on the icon inside a disclosure, or on a disclosure inside an open shadow root', async () => {
    await use('/disclosure', async (pwPage, watch) => {
      await pwPage.click('#toggle svg');
      await expect.poll(() => pwPage.getAttribute('#toggle', 'aria-expanded')).toBe('true');
      expect(await watch.settled()).toBe(true);
      await pwPage.click('x-disclosure #inner-toggle');
      await expect.poll(() => pwPage.locator('x-disclosure #inner-toggle').getAttribute('aria-expanded')).toBe('true');
      const { drafts, records } = await judged(watch);
      expect(drafts).toEqual([]);
      expect(observedActions(records)).toEqual({ actions: 2, judged: 2, gaps: 0 });
      expect(records.actions.map((entry) => entry.path)).toEqual(['#toggle', '#shipping >> #inner-toggle']);
    });
  });

  it('marks Save right after typing into a debounced filter as a stale baseline: trusted input alone moves it', async () => {
    await use('/filter', async (pwPage, watch) => {
      // The click goes to coordinates read before typing, so it lands well inside the quiet time
      // after the last key, on a loaded machine too.
      const save = await centerOf(pwPage, '#save');
      await pwPage.focus('#filter');
      await pwPage.keyboard.type('al');
      await pwPage.mouse.click(save.x, save.y);
      await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['stale baseline']);
    });
  });

  it('judges Save after the filtered result shows and the watch is at rest', async () => {
    await use('/filter', async (pwPage, watch) => {
      await pwPage.focus('#filter');
      await pwPage.keyboard.type('al');
      await expect.poll(() => pwPage.getAttribute('#list', 'data-filtered')).toBe('al');
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#save');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
      const { drafts, records } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['finding']);
      expect(observedActions(records)).toEqual({ actions: 1, judged: 1, gaps: 0 });
    });
  });

  it('judges a menu trigger that opens on pointerdown as one action, with no stale gap', async () => {
    await use('/radix', async (pwPage, watch) => {
      await pwPage.click('#trigger');
      await expect.poll(() => pwPage.getAttribute('#trigger', 'aria-expanded')).toBe('true');
      const { drafts, records } = await judged(watch);
      expect(drafts).toEqual([]);
      expect(observedActions(records)).toEqual({ actions: 1, judged: 1, gaps: 0 });
    });
  });

  it('finds a menu toggle with no aria-controls that shows its menu, keeps focus, and says nothing', async () => {
    await use('/menu-no-controls', async (pwPage, watch) => {
      await pwPage.click('#toggle');
      await expect.poll(() => pwPage.isVisible('#items')).toBe(true);
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['finding']);
      expect(drafts[0]?.evidence.extra).toMatchObject({ added: expect.objectContaining({ link: 2, list: 1, listitem: 2 }) });
    });
  });

  it('gives a silent Save on a page with a status ticker a background announcements gap, never a pass', async () => {
    await use('/ticker', async (pwPage, watch) => {
      // Act just after a tick, once the watch has read the page at rest after it.
      const before = await pwPage.textContent('#ticker');
      await expect.poll(() => pwPage.textContent('#ticker')).not.toBe(before);
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#save');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
      const { drafts } = await judged(watch);
      expect(outcomes(drafts.filter((draft) => draft.elementPath === '#save'))).toEqual(['background announcements']);
    });
  });

  it('marks Save after a change only inside an open shadow root as a stale baseline', async () => {
    await use('/shadow-text', async (pwPage, watch) => {
      // As above, the click lands well inside the quiet time after the change.
      const save = await centerOf(pwPage, '#save');
      await pwPage.evaluate(() => {
        const text = document.getElementById('note')?.shadowRoot?.getElementById('text');
        if (text) text.textContent = 'Published';
      });
      await pwPage.mouse.click(save.x, save.y);
      await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['stale baseline']);
    });
  });

  it('judges a click on a div with a handler and no role, and finds it when silent', async () => {
    await use('/div-handler', async (pwPage, watch) => {
      await pwPage.click('#card');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Card opened');
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['finding']);
      expect(drafts[0]?.elementPath).toBe('#card');
    });
  });

  it('reads the input as the control of a label click, the submit button as the control of Enter in a field, and Space on a link as no action', async () => {
    await use('/form', async (pwPage, watch) => {
      await pwPage.click('#agree-label');
      await expect.poll(() => pwPage.isChecked('#agree')).toBe(true);
      expect(await watch.settled()).toBe(true);
      await pwPage.focus('#name');
      await pwPage.keyboard.press('Enter');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Terms acceptedAdded');
      expect(await watch.settled()).toBe(true);
      await pwPage.focus('#more');
      await pwPage.keyboard.press(' ');
      const { drafts, records } = await judged(watch);
      expect(records.actions.map((entry) => [entry.input, entry.path])).toEqual([
        ['click', '#agree'],
        ['Enter', '#add'],
      ]);
      expect(outcomes(drafts)).toEqual(['finding', 'finding']);
    });
  });

  it('reads a menu shown by :focus-within with no DOM change through the tree, after the action', async () => {
    await use('/focus-within', async (pwPage, watch) => {
      await pwPage.click('#menu-button');
      await expect.poll(() => pwPage.isVisible('.items')).toBe(true);
      const { drafts, records } = await judged(watch);
      // The observer sees no change, so the read at rest before the action holds, and the tree
      // read after it sees the list. Focus stays on the button and nothing is announced.
      expect(observedActions(records)).toEqual({ actions: 1, judged: 1, gaps: 0 });
      expect(outcomes(drafts)).toEqual(['finding']);
      expect(drafts[0]?.evidence.extra).toMatchObject({ added: expect.objectContaining({ link: 2 }) });
    });
  });

  it('finds nothing when Save renames itself to Saved and keeps focus', async () => {
    await use('/rename', async (pwPage, watch) => {
      await pwPage.click('#save');
      await expect.poll(() => pwPage.textContent('#save')).toBe('Saved');
      const { drafts, records } = await judged(watch);
      expect(drafts).toEqual([]);
      expect(observedActions(records)).toEqual({ actions: 1, judged: 1, gaps: 0 });
    });
  });

  it('gives a click inside a closed shadow root an unreadable control gap, and reads a click inside an open one through the composed path', async () => {
    await use('/shadow-buttons', async (pwPage, watch) => {
      const box = await pwPage.locator('#closed-host').boundingBox();
      if (box === null) throw new Error('the closed host has no box');
      await pwPage.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await expect.poll(() => pwPage.textContent('#out')).toBe('Saved in closed');
      expect(await watch.settled()).toBe(true);
      // A selector with a combinator across the shadow boundary, which the flow driver's lookup
      // cannot resolve. The watch needs no selector: it reads the composed path.
      await pwPage.click('#open-host div button');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Saved in closedSaved in open');
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['unreadable control', 'finding']);
      expect(drafts[1]?.elementPath).toBe('#open-host >> #open-save');
    });
  });

  it('does not credit an announcement made before the action', async () => {
    await use('/filter-announce', async (pwPage, watch) => {
      await pwPage.focus('#filter');
      await pwPage.keyboard.type('a');
      await expect.poll(() => pwPage.textContent('#results')).toBe('4 results');
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#save');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['finding']);
    });
  });

  it('gives two clicks inside one window an overlapping gap on both', async () => {
    await use('/two', async (pwPage, watch) => {
      await pwPage.click('#save');
      await pwPage.click('#next');
      await expect.poll(() => pwPage.textContent('#out')).toBe('SavedNext step');
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['overlapping actions', 'overlapping actions']);
    });
  });

  it('gives a link that loads a new document a navigated gap, then finds a silent Save on the new page', async () => {
    await use('/link', async (pwPage, watch) => {
      await pwPage.click('#go');
      await pwPage.waitForURL(`${baseUrl}/silent`);
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#save');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['navigated', 'finding']);
    });
  });

  it('reports a change no input explained, once, when the page stops every event before the watch sees it', async () => {
    const context = await browser.newContext();
    try {
      const pwPage = await context.newPage();
      // The page's own listeners are on the window before the watch's: the order the docs warn about.
      await pwPage.goto(`${baseUrl}/suppress`);
      const watch = await watchActions(pwPage);
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#save');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
      expect(await watch.settled()).toBe(true);
      const { drafts, records } = await judged(watch);
      expect(records.actions).toEqual([]);
      expect(records.unobservedChanges).toBe(1);
      expect(outcomes(drafts)).toEqual(['unobserved change']);
    } finally {
      await context.close();
    }
  });

  it('gives a click that changes the address path through pushState a navigated gap', async () => {
    await use('/push-state', async (pwPage, watch) => {
      await pwPage.click('#next');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Step two');
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['navigated']);
    });
  });

  it('does not count a hint the hover opened, which the control names through aria-describedby, in the page or in an open shadow root', async () => {
    await use('/hints', async (pwPage, watch) => {
      await pwPage.click('#archive');
      expect(await watch.settled()).toBe(true);
      // Move off the first button so its hint closes before the next action. A hint another control
      // names is not exempt, so closing it inside the next window would count as a change there.
      await pwPage.mouse.move(1, 1);
      await expect.poll(() => pwPage.isHidden('#archive-hint')).toBe(true);
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#hint-host #inner-archive');
      expect(await watch.settled()).toBe(true);
      const { drafts, records } = await judged(watch);
      expect(drafts).toEqual([]);
      expect(observedActions(records)).toEqual({ actions: 2, judged: 2, gaps: 0 });
    });
  });

  it('reads a click that only moves a range in a table row as no page change, as the flow rule does, and still finds a move that rewrites other text', async () => {
    await use('/value-rows', async (pwPage, watch) => {
      await pwPage.click('#volume');
      await expect.poll(() => pwPage.inputValue('#volume')).toBe('50');
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#bass');
      await expect.poll(() => pwPage.inputValue('#bass')).toBe('100');
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#treble');
      await expect.poll(() => pwPage.textContent('#note')).toBe('Changed');
      const { drafts, records } = await judged(watch);
      expect(observedActions(records)).toEqual({ actions: 3, judged: 3, gaps: 0 });
      expect(outcomes(drafts)).toEqual(['finding']);
      expect(drafts[0]?.elementPath).toBe('#treble');
    });
  });

  it('gives a click that calls document.open() a navigated gap, reads the replaced page at rest, and finds a silent Save on it', async () => {
    await use('/doc-open', async (pwPage, watch) => {
      await pwPage.click('#replace');
      await expect.poll(() => pwPage.textContent('h1')).toBe('Replaced');
      // The window of the action that replaced the document closes, so the watch reads the new
      // page at rest well before settled() gives up.
      const started = Date.now();
      expect(await watch.settled()).toBe(true);
      expect(Date.now() - started).toBeLessThan(SETTLED_WAIT_CAP_MS);
      await pwPage.click('#save');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['navigated', 'finding']);
      expect(drafts[1]?.elementPath).toBe('#save');
    });
  });

  it('does not credit an announcement made after a hover and before the click: the click is a stale baseline, as with no hover', async () => {
    await use('/filter-busy', async (pwPage, watch) => {
      await pwPage.hover('#save');
      await pwPage.focus('#filter');
      await pwPage.keyboard.type('a');
      await expect.poll(() => pwPage.textContent('#results')).toBe('4 results');
      await pwPage.click('#save');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['stale baseline']);
    });
  });

  it('sees an open shadow root attached to an element already on the page after the read at rest, so a Tap right after it is a gap', async () => {
    // The root is a change the read at rest did not see, so the action cannot be judged against it.
    await use('/late-root', async (pwPage, watch) => {
      await pwPage.evaluate(() => (window as unknown as { defineLater: () => void }).defineLater());
      await pwPage.click('#tap');
      expect(await watch.settled()).toBe(true);
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['stale baseline']);
    });
  });

  it('reads the page again once a late open shadow root is attached, so a Tap after settled() is judged quiet', async () => {
    await use('/late-root', async (pwPage, watch) => {
      await pwPage.evaluate(() => (window as unknown as { defineLater: () => void }).defineLater());
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#tap');
      expect(await watch.settled()).toBe(true);
      const { drafts, records } = await judged(watch);
      // The Tap has no draft. The test's own evaluate changed the page with no input, which is the
      // one page-level gap.
      expect(observedActions(records)).toEqual({ actions: 1, judged: 1, gaps: 0 });
      expect(records.actions.map((entry) => entry.outcome.kind)).toEqual(['quiet']);
      expect(outcomes(drafts)).toEqual(['unobserved change']);
    });
  });

  for (const act of ['click', 'Enter', 'Space'] as const) {
    it(`finds an error written into the element Save names through aria-describedby, for ${act}`, async () => {
      await use('/described-error', async (pwPage, watch) => {
        if (act === 'click') {
          await pwPage.click('#save');
        } else {
          await pwPage.focus('#save');
          await pwPage.keyboard.press(act === 'Enter' ? 'Enter' : ' ');
        }
        await expect.poll(() => pwPage.textContent('#save-error')).toBe('Name is required');
        expect(await watch.settled()).toBe(true);
        const { drafts } = await judged(watch);
        expect(outcomes(drafts)).toEqual(['finding']);
        expect(drafts[0]?.evidence.extra).toMatchObject({ action: { number: 1, input: act, control: '#save' } });
      });
    });
  }

  it('does not count the hint of the control the pointer just left closing in the next click\'s window', async () => {
    await use('/hint-pair', async (pwPage, watch) => {
      await pwPage.click('#copy');
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#pin');
      expect(await watch.settled()).toBe(true);
      const { drafts, records } = await judged(watch);
      expect(drafts).toEqual([]);
      expect(observedActions(records)).toEqual({ actions: 2, judged: 2, gaps: 0 });
    });
  });

  it('still finds a silent change on the next control, without the closing hint in its counts', async () => {
    await use('/hint-pair-writes', async (pwPage, watch) => {
      await pwPage.click('#copy');
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#pin');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Pinned');
      expect(await watch.settled()).toBe(true);
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['finding']);
      expect(drafts[0]?.elementPath).toBe('#pin');
      expect(drafts[0]?.evidence.extra?.added).toEqual({ paragraph: 1, StaticText: 1 });
      expect(drafts[0]?.evidence.extra?.removed).toEqual({});
    });
  });

  it('waits out a 500 ms debounce after typing, so settled() right after typing does not let a silent Save take the filter\'s announcement', async () => {
    await use('/filter-announce-500', async (pwPage, watch) => {
      await pwPage.focus('#filter');
      await pwPage.keyboard.type('a');
      // No wait for the visible result: settled() alone has to wait past the debounce.
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#save');
      await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
      await expect.poll(() => pwPage.textContent('#results')).toBe('4 results');
      const { drafts, records } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['finding']);
      expect(observedActions(records)).toEqual({ actions: 1, judged: 1, gaps: 0 });
    });
  });

  for (const busy of [true, false]) {
    it(`does not credit an announcement a page change made between a hover and the press to the click${busy ? ', with a busy dot' : ', with a click at once'}`, async () => {
      await use('/eval-announce', async (pwPage, watch) => {
        await pwPage.hover('#save');
        // The test's own evaluate stands for a timer or a pushed update that announces while the
        // pointer rests on Save.
        await pwPage.evaluate((withDot) => (window as unknown as { announce: (busy: boolean) => void }).announce(withDot), busy);
        if (busy) {
          await expect.poll(() => pwPage.textContent('#results')).toBe('4 results');
        }
        await pwPage.click('#save');
        await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
        const { drafts } = await judged(watch);
        // A gap as with no hover, or a finding. Never quiet.
        expect([['stale baseline'], ['finding']]).toContainEqual(outcomes(drafts));
      });
    });
  }

  it('ignores a CSS hover hint that closes when the pointer moves to Pin', async () => {
    await use('/css-hints', async (pwPage, watch) => {
      await pwPage.click('#copy');
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#pin');
      const { drafts, records } = await judged(watch);
      expect(observedActions(records)).toEqual({ actions: 2, judged: 2, gaps: 0 });
      expect(outcomes(drafts)).toEqual([]);
    });
  });

  it('finds a toolbar error written on press when focus stays in the editor', async () => {
    await use('/toolbar-focus', async (pwPage, watch) => {
      await pwPage.click('#link');
      expect(await pwPage.locator('#editor').evaluate(el => el === document.activeElement)).toBe(true);
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['finding']);
    });
  });

  for (const [path, control, hint] of [
    ['/focus-hint', '#info', '#info-hint'],
    ['/focus-hover-hint', '#info', '#info-hint'],
    ['/password-rules', '#pw', '#pw-rules'],
  ] as const) {
    it(`does not count a hint that the focus of a click opens, which the control names through aria-describedby, on ${path}`, async () => {
      await use(path, async (pwPage, watch) => {
        await pwPage.click(control);
        await expect.poll(() => pwPage.isVisible(hint)).toBe(true);
        expect(await watch.settled()).toBe(true);
        const { drafts, records } = await judged(watch);
        expect(drafts).toEqual([]);
        expect(observedActions(records)).toEqual({ actions: 1, judged: 1, gaps: 0 });
      });
    });
  }

  for (const act of ['click', 'Enter'] as const) {
    it(`finds an error Save names through aria-describedby and shows by a class on an ancestor, for ${act}`, async () => {
      await use('/class-error', async (pwPage, watch) => {
        if (act === 'click') {
          await pwPage.click('#save');
        } else {
          await pwPage.focus('#save');
          await pwPage.keyboard.press('Enter');
        }
        await expect.poll(() => pwPage.isVisible('#save-error')).toBe(true);
        expect(await watch.settled()).toBe(true);
        const { drafts } = await judged(watch);
        expect(outcomes(drafts)).toEqual(['finding']);
        expect(drafts[0]?.evidence.extra).toMatchObject({ action: { number: 1, input: act, control: '#save' }, added: { paragraph: 1, StaticText: 1 } });
      });
    });
  }

  it('finds Dismiss hiding a message shown all along that the control the pointer left names, the same as Dismiss alone', async () => {
    const removed: unknown[] = [];
    for (const fromDetails of [true, false]) {
      await use('/left-hides', async (pwPage, watch) => {
        if (fromDetails) {
          await pwPage.click('#details');
          expect(await watch.settled()).toBe(true);
        }
        await pwPage.click('#dismiss');
        await expect.poll(() => pwPage.isVisible('#message')).toBe(false);
        expect(await watch.settled()).toBe(true);
        const { drafts } = await judged(watch);
        expect(outcomes(drafts)).toEqual(['finding']);
        expect(drafts[0]?.elementPath).toBe('#dismiss');
        removed.push(drafts[0]?.evidence.extra?.removed);
      });
    }
    expect(removed[0]).toEqual({ paragraph: 1, StaticText: 1 });
    expect(removed[1]).toEqual(removed[0]);
  });

  it('sees an open shadow root attached late inside another open root, so a Tap right after it is a gap', async () => {
    await use('/late-nested-root', async (pwPage, watch) => {
      await pwPage.evaluate(() => (window as unknown as { defineInner: () => void }).defineInner());
      await pwPage.click('#tap');
      expect(await watch.settled()).toBe(true);
      const { drafts } = await judged(watch);
      expect(outcomes(drafts)).toEqual(['stale baseline']);
    });
  });

  it('reads the page again once a late root inside another root is attached, and observes a later change inside it', async () => {
    await use('/late-nested-root', async (pwPage, watch) => {
      await pwPage.evaluate(() => (window as unknown as { defineInner: () => void }).defineInner());
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#tap');
      expect(await watch.settled()).toBe(true);
      const inner = (): string | null =>
        document.getElementById('outer')?.shadowRoot?.querySelector('x-inner')?.shadowRoot?.querySelector('p')?.textContent ?? null;
      await pwPage.evaluate(() => {
        const text = document.getElementById('outer')?.shadowRoot?.querySelector('x-inner')?.shadowRoot?.querySelector('p');
        if (text) text.textContent = 'Four new messages';
      });
      await expect.poll(() => pwPage.evaluate(inner)).toBe('Four new messages');
      // The change is inside the inner root, so only an observer there moves the counts.
      expect(await watch.settled()).toBe(true);
      await pwPage.click('#tap');
      expect(await watch.settled()).toBe(true);
      const { drafts, records } = await judged(watch);
      expect(records.actions.map((entry) => entry.outcome.kind)).toEqual(['quiet', 'quiet']);
      // The root and the later change each changed the page with no input: one page-level gap, two.
      expect(records.unobservedChanges).toBe(2);
      expect(outcomes(drafts)).toEqual(['unobserved change']);
    });
  });

  it('gives the same findings and evidence on two runs of a test that waits between actions', async () => {
    const runs: string[] = [];
    for (let run = 0; run < 2; run += 1) {
      await use('/two', async (pwPage, watch) => {
        await pwPage.click('#save');
        await expect.poll(() => pwPage.textContent('#out')).toBe('Saved');
        expect(await watch.settled()).toBe(true);
        await pwPage.click('#next');
        await expect.poll(() => pwPage.textContent('#out')).toBe('SavedNext step');
        const { drafts } = await judged(watch);
        expect(outcomes(drafts)).toEqual(['finding', 'finding']);
        runs.push(JSON.stringify(drafts));
      });
    }
    expect(runs[1]).toBe(runs[0]);
  });

  it('judges the first 50 actions and gives the rest one gap', { timeout: MANY_ACTIONS_LIMIT_MS }, async () => {
    await use('/nothing', async (pwPage, watch) => {
      for (let tap = 0; tap < 51; tap += 1) {
        await pwPage.click('#tap');
        expect(await watch.settled()).toBe(true);
      }
      const { drafts, records } = await judged(watch);
      expect(observedActions(records)).toEqual({ actions: 51, judged: 50, gaps: 1 });
      expect(outcomes(drafts)).toEqual(['too many actions']);
    });
  });
});
