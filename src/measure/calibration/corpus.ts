/**
 * The fixed calibration corpus: small pages, the steps to drive on each, and what a screen reader
 * user should hear after each step.
 *
 * Every case carries a label written before any run: should the page satisfy it. The label lets
 * the report say when both sides agree on a wrong answer. The first fourteen pages started as the
 * Phase 0 spike pages and keep their ids. All but f14 are unchanged; f14 gained visible text beside
 * its button, so it differs from the spike. The rest add the failing direction for each class, and
 * pages for the two rule classes.
 *
 * Changing a page, a step, or a label changes the corpus hash, and a version change goes with it.
 * It is a commit, never a runtime choice. A capture file names the version and hash it was made
 * for, and a file that names another corpus, or none, is refused, so a capture taken on older
 * pages by mistake is not scored. The check rests on whoever made the file: it catches a mistake,
 * not a forgery. A file with the current version and hash typed in is scored, whatever pages it
 * was captured on. The spike captures are not scored here.
 */
import { createHash } from 'node:crypto';
import type { Step } from '../../contracts/index.js';

/** Where usabl's side of a case comes from. */
export type UsablSide =
  // The words of usabl's transcript at the step: name, role, states, and live text.
  | 'transcript'
  // The silent change rule's outcome for the step: no finding means the user hears the change.
  | 'silent-change'
  // The stop role rule's outcome at the Tab stop: no finding means a role is spoken.
  | 'stop-role';

export interface CalibrationCase {
  class: string;
  afterStep: number;
  // Words that must be spoken, compared after normalization on word boundaries.
  phrases: string[];
  // ARIA role names that must be spoken. A reader says a role in its own words, so each reader
  // matches these through its own role word list.
  roles: string[];
  // all: every phrase and role must be spoken. any: one is enough.
  match: 'all' | 'any';
  usablSide: UsablSide;
  pageShouldSatisfy: boolean;
}

export interface CorpusFixture {
  id: string;
  title: string;
  body: string;
  steps: Step[];
  cases: CalibrationCase[];
}

// Version 2: page f14 gained visible text beside its button, so its should-fail case can fail.
export const CALIBRATION_CORPUS_VERSION = 2;

/** Every role a stop-role case accepts as a role being spoken. */
export const SPOKEN_ROLES: readonly string[] = ['button', 'link', 'heading', 'textbox', 'checkbox', 'dialog'];

function words(
  cls: string,
  afterStep: number,
  phrases: string[],
  pageShouldSatisfy: boolean,
  extra: Partial<Pick<CalibrationCase, 'roles' | 'match' | 'usablSide'>> = {},
): CalibrationCase {
  return {
    class: cls,
    afterStep,
    phrases,
    roles: extra.roles ?? [],
    match: extra.match ?? 'all',
    usablSide: extra.usablSide ?? 'transcript',
    pageShouldSatisfy,
  };
}

function role(afterStep: number, name: string, pageShouldSatisfy: boolean): CalibrationCase {
  return words('focus-role', afterStep, [], pageShouldSatisfy, { roles: [name] });
}

function silentChange(afterStep: number, phrases: string[], pageShouldSatisfy: boolean): CalibrationCase {
  return words('silent-change', afterStep, phrases, pageShouldSatisfy, { usablSide: 'silent-change' });
}

function stopRole(afterStep: number, pageShouldSatisfy: boolean): CalibrationCase {
  return words('stop-role', afterStep, [], pageShouldSatisfy, { roles: [...SPOKEN_ROLES], match: 'any', usablSide: 'stop-role' });
}

const TAB: Step = { do: 'tab' };
const ACTIVATE: Step = { do: 'activate' };

export const CALIBRATION_CORPUS: readonly CorpusFixture[] = [
  {
    id: 'f01-button-name',
    title: 'Fixture one',
    body: '<button type="button">Save changes</button>',
    steps: [TAB],
    cases: [words('focus-name', 0, ['save changes'], true), role(0, 'button', true), stopRole(0, true)],
  },
  {
    id: 'f02-link-name',
    title: 'Fixture two',
    body: '<p>See <a href="#notes">Read the release notes</a> for details.</p><h2 id="notes">Notes</h2>',
    steps: [TAB],
    cases: [words('focus-name', 0, ['read the release notes'], true), role(0, 'link', true), stopRole(0, true)],
  },
  {
    id: 'f03-heading-focus',
    title: 'Fixture three',
    body:
      '<button type="button" id="next">Next page</button>\n' +
      '<section id="view" hidden><h1 tabindex="-1" id="h">Billing settings</h1><p>Plan and invoices.</p></section>\n' +
      '<script>document.getElementById("next").addEventListener("click",()=>{const v=document.getElementById("view");v.hidden=false;document.getElementById("h").focus();});</script>',
    steps: [TAB, ACTIVATE],
    cases: [words('focus-name', 1, ['billing settings'], true), role(1, 'heading', true), words('heading-level', 1, ['level 1'], true)],
  },
  {
    id: 'f04-field-error',
    title: 'Fixture four',
    body:
      '<label for="email">Email address</label>\n' +
      '<input id="email" type="email" value="ed@" aria-invalid="true" aria-describedby="email-err">\n' +
      '<p id="email-err">Enter a valid email</p>',
    steps: [TAB],
    cases: [
      words('focus-name', 0, ['email address'], true),
      role(0, 'textbox', true),
      words('state', 0, ['invalid'], true),
      words('description', 0, ['enter a valid email'], true),
    ],
  },
  {
    id: 'f05-checkbox-state',
    title: 'Fixture five',
    body: '<input type="checkbox" id="sub" checked><label for="sub">Subscribe to updates</label>',
    steps: [TAB, { do: 'click', selector: '#sub' }],
    cases: [
      words('focus-name', 0, ['subscribe to updates'], true),
      role(0, 'checkbox', true),
      words('state', 0, ['checked'], true),
      words('state', 1, ['not checked'], true),
    ],
  },
  {
    id: 'f06-toggle-pressed',
    title: 'Fixture six',
    body:
      '<button type="button" id="mute" aria-pressed="false">Mute</button>\n' +
      '<script>const b=document.getElementById("mute");b.addEventListener("click",()=>b.setAttribute("aria-pressed",b.getAttribute("aria-pressed")==="true"?"false":"true"));</script>',
    steps: [TAB, ACTIVATE],
    cases: [
      words('focus-name', 0, ['mute'], true),
      role(0, 'button', true),
      words('state', 0, ['not pressed'], true),
      words('state', 1, ['pressed'], true),
      silentChange(1, ['pressed'], true),
    ],
  },
  {
    id: 'f07-disclosure-expanded',
    title: 'Fixture seven',
    body:
      '<button type="button" id="d" aria-expanded="false" aria-controls="p">Shipping details</button>\n' +
      '<div id="p" hidden><p>Ships in two days.</p></div>\n' +
      '<script>const d=document.getElementById("d");d.addEventListener("click",()=>{const o=d.getAttribute("aria-expanded")==="true";d.setAttribute("aria-expanded",String(!o));document.getElementById("p").hidden=o;});</script>',
    steps: [TAB, ACTIVATE],
    cases: [
      words('focus-name', 0, ['shipping details'], true),
      role(0, 'button', true),
      words('state', 0, ['collapsed'], true),
      words('state', 1, ['expanded'], true),
      silentChange(1, ['expanded'], true),
    ],
  },
  {
    id: 'f08-status-polite',
    title: 'Fixture eight',
    body:
      '<button type="button" id="s">Save</button>\n' +
      '<div role="status" id="st"></div>\n' +
      '<script>document.getElementById("s").addEventListener("click",()=>{document.getElementById("st").textContent="Changes saved";});</script>',
    steps: [TAB, ACTIVATE],
    cases: [words('live-polite', 1, ['changes saved'], true), silentChange(1, ['changes saved'], true)],
  },
  {
    id: 'f09-alert-inserted',
    title: 'Fixture nine',
    body:
      '<button type="button" id="del">Delete cluster</button>\n' +
      '<div id="msgs"></div>\n' +
      '<script>document.getElementById("del").addEventListener("click",()=>{const a=document.createElement("div");a.setAttribute("role","alert");a.textContent="Cluster deleted";document.getElementById("msgs").appendChild(a);});</script>',
    steps: [TAB, ACTIVATE],
    cases: [words('live-assertive', 1, ['cluster deleted'], true), silentChange(1, ['cluster deleted'], true)],
  },
  {
    id: 'f10-dialog-open',
    title: 'Fixture ten',
    body:
      '<button type="button" id="open">Open settings</button>\n' +
      '<div role="dialog" aria-modal="true" aria-labelledby="dt" id="dlg" hidden><h2 id="dt">Settings</h2><p>Choose a theme.</p><button type="button" id="close">Close</button></div>\n' +
      '<script>const o=document.getElementById("open"),g=document.getElementById("dlg"),c=document.getElementById("close");\n' +
      'o.addEventListener("click",()=>{g.hidden=false;c.focus();});\n' +
      'const shut=()=>{g.hidden=true;o.focus();};c.addEventListener("click",shut);\n' +
      'document.addEventListener("keydown",(e)=>{if(e.key==="Escape"&&!g.hidden){shut();}});</script>',
    steps: [TAB, ACTIVATE, { do: 'press-escape' }],
    cases: [
      words('focus-name', 1, ['close'], true),
      role(1, 'button', true),
      words('dialog-context', 1, ['settings'], true, { roles: ['dialog'] }),
      words('focus-name', 2, ['open settings'], true),
    ],
  },
  {
    id: 'f11-status-delayed',
    title: 'Fixture eleven',
    body:
      '<button type="button" id="r">Refresh inbox</button>\n' +
      '<div role="status" id="st"></div>\n' +
      '<script>document.getElementById("r").addEventListener("click",()=>{setTimeout(()=>{document.getElementById("st").textContent="3 new messages";},400);});</script>',
    steps: [TAB, ACTIVATE],
    cases: [words('live-polite', 1, ['3 new messages'], true), silentChange(1, ['3 new messages'], true)],
  },
  {
    id: 'f12-live-hidden',
    title: 'Fixture twelve',
    body:
      '<button type="button" id="s">Archive</button>\n' +
      '<div aria-hidden="true"><div role="status" id="st"></div></div>\n' +
      '<script>document.getElementById("s").addEventListener("click",()=>{document.getElementById("st").textContent="Item archived";});</script>',
    steps: [TAB, ACTIVATE],
    cases: [words('live-polite', 1, ['item archived'], false)],
  },
  {
    id: 'f13-status-not-live',
    title: 'Fixture thirteen',
    body:
      '<button type="button" id="s">Publish</button>\n' +
      '<div id="st"></div>\n' +
      '<script>document.getElementById("s").addEventListener("click",()=>{document.getElementById("st").textContent="Post published";});</script>',
    steps: [TAB, ACTIVATE],
    cases: [words('live-polite', 1, ['post published'], false), silentChange(1, ['post published'], false)],
  },
  {
    id: 'f14-icon-button-noname',
    title: 'Fixture fourteen',
    // Changed from the spike page: "Open menu" is visible beside the button but is not its name, so
    // a reader or usabl that wrongly speaks it as the name is caught.
    body: '<button type="button"><svg width="16" height="16" aria-hidden="true"><rect width="16" height="16"/></svg></button> <span>Open menu</span>',
    steps: [TAB],
    cases: [words('focus-name', 0, ['open menu'], false), role(0, 'button', true), stopRole(0, true)],
  },
  {
    id: 'f15-focus-generic',
    title: 'Fixture fifteen',
    body:
      '<div tabindex="0" id="d">Save draft</div>\n' +
      '<script>document.getElementById("d").addEventListener("click",()=>{});</script>',
    steps: [TAB],
    cases: [role(0, 'button', false), stopRole(0, false)],
  },
  {
    id: 'f16-heading-other-level',
    title: 'Fixture sixteen',
    body:
      '<button type="button" id="next">Next page</button>\n' +
      '<section id="view" hidden><h3 tabindex="-1" id="h">Billing settings</h3><p>Plan and invoices.</p></section>\n' +
      '<script>document.getElementById("next").addEventListener("click",()=>{const v=document.getElementById("view");v.hidden=false;document.getElementById("h").focus();});</script>',
    steps: [TAB, ACTIVATE],
    cases: [words('heading-level', 1, ['level 2'], false)],
  },
  {
    id: 'f17-checkbox-unchecked',
    title: 'Fixture seventeen',
    body: '<input type="checkbox" id="sub"><label for="sub">Subscribe to updates</label>',
    steps: [TAB],
    cases: [words('state', 0, ['checked'], false)],
  },
  {
    id: 'f18-error-not-linked',
    title: 'Fixture eighteen',
    body:
      '<label for="email">Email address</label>\n' +
      '<input id="email" type="email" value="ed@" aria-invalid="true">\n' +
      '<p>Enter a valid email</p>',
    steps: [TAB],
    cases: [words('description', 0, ['enter a valid email'], false)],
  },
  {
    id: 'f19-message-no-alert',
    title: 'Fixture nineteen',
    body:
      '<button type="button" id="up">Upload</button>\n' +
      '<div id="msgs"></div>\n' +
      '<script>document.getElementById("up").addEventListener("click",()=>{const a=document.createElement("div");a.textContent="Upload failed";document.getElementById("msgs").appendChild(a);});</script>',
    steps: [TAB, ACTIVATE],
    cases: [words('live-assertive', 1, ['upload failed'], false), silentChange(1, ['upload failed'], false)],
  },
  {
    id: 'f20-panel-no-dialog',
    title: 'Fixture twenty',
    body:
      '<button type="button" id="open">Open settings</button>\n' +
      '<div id="dlg" hidden><h2>Settings</h2><p>Choose a theme.</p><button type="button" id="close">Close</button></div>\n' +
      '<script>const o=document.getElementById("open"),g=document.getElementById("dlg"),c=document.getElementById("close");\n' +
      'o.addEventListener("click",()=>{g.hidden=false;c.focus();});</script>',
    steps: [TAB, ACTIVATE],
    cases: [words('dialog-context', 1, ['settings'], false, { roles: ['dialog'] })],
  },
  {
    id: 'f21-silent-save',
    title: 'Fixture twenty-one',
    body:
      '<button type="button" id="s">Save draft</button>\n' +
      '<div id="log"></div>\n' +
      '<script>document.getElementById("s").addEventListener("click",()=>{const p=document.createElement("p");p.textContent="Draft saved";document.getElementById("log").appendChild(p);});</script>',
    steps: [TAB, ACTIVATE],
    cases: [silentChange(1, ['draft saved'], false)],
  },
  {
    id: 'f22-delete-moves-focus',
    title: 'Fixture twenty-two',
    body:
      '<ul id="rows"><li id="row">Report <button type="button" id="del">Delete report</button></li></ul>\n' +
      '<div id="undo-area"></div>\n' +
      '<script>document.getElementById("del").addEventListener("click",()=>{document.getElementById("row").remove();const u=document.createElement("button");u.type="button";u.textContent="Undo delete";document.getElementById("undo-area").appendChild(u);u.focus();});</script>',
    steps: [TAB, ACTIVATE],
    cases: [words('focus-name', 1, ['undo delete'], true), silentChange(1, ['undo delete'], true)],
  },
];

const HEAD =
  '<style>.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}</style>';

/** The whole page for one fixture, with the same head the spike pages had. */
export function fixturePage(fixture: CorpusFixture): string {
  return (
    `<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>${fixture.title}</title>\n${HEAD}\n</head>\n` +
    `<body>\n<main>\n${fixture.body}\n</main>\n</body>\n</html>\n`
  );
}

/** The classes the corpus covers, in a fixed order. */
export function corpusClasses(corpus: readonly CorpusFixture[] = CALIBRATION_CORPUS): string[] {
  const seen = new Set<string>();
  for (const fixture of corpus) {
    for (const entry of fixture.cases) seen.add(entry.class);
  }
  return [...seen].sort();
}

/** A hash of every page, step, and label, so a report names the exact corpus it measured. */
export function corpusHash(corpus: readonly CorpusFixture[] = CALIBRATION_CORPUS): string {
  const canonical = corpus.map((fixture) => ({ id: fixture.id, page: fixturePage(fixture), steps: fixture.steps, cases: fixture.cases }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
