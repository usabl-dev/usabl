/**
 * The short title of a finding in the inspector: which element, then what is wrong with it.
 *
 * What a user experiences can be a whole paragraph, or the same sentence for every finding of a
 * rule. As the name of a button it is slow to listen to, and it does not tell one finding from the
 * next. So the title starts with the element and names the problem in a few words. The full text
 * stays in the finding's detail.
 *
 * Both values can hold page text. The caller frames them, the way it does with every other field.
 * This unit formats text only. It must never decide a verdict.
 */
import type { Finding } from '../contracts/index.js';
import { REDACTED, scrubOutboundData } from '../surfaces/scrub.js';

export interface FindingTitle {
  /** The element in words, such as `Dashboard link`, or `button` when usabl read no text for it. */
  element: string;
  /** What is wrong with it, such as `contrast 2.05 to 1`. */
  problem: string;
}

const MAX_ELEMENT_CHARS = 60;
const MAX_PROBLEM_CHARS = 90;
// The start of the markup holds the tag and any short text. Reading no further keeps the cost flat.
const MARKUP_READ_LIMIT = 2_000;

const ROLE_WORDS: Record<string, string> = {
  alert: 'alert',
  alertdialog: 'dialog',
  button: 'button',
  checkbox: 'checkbox',
  columnheader: 'column header',
  combobox: 'combo box',
  dialog: 'dialog',
  grid: 'table',
  heading: 'heading',
  image: 'image',
  img: 'image',
  link: 'link',
  listbox: 'list box',
  menuitem: 'menu item',
  navigation: 'navigation',
  option: 'option',
  progressbar: 'progress bar',
  radio: 'radio button',
  rowheader: 'row header',
  searchbox: 'search field',
  slider: 'slider',
  spinbutton: 'number field',
  switch: 'switch',
  tab: 'tab',
  table: 'table',
  textbox: 'text field',
  toolbar: 'toolbar',
};

const TAG_WORDS: Record<string, string> = {
  a: 'link',
  area: 'image map area',
  audio: 'audio player',
  button: 'button',
  dialog: 'dialog',
  frame: 'frame',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
  html: 'page',
  iframe: 'frame',
  img: 'image',
  li: 'list item',
  nav: 'navigation',
  object: 'embedded object',
  ol: 'list',
  select: 'select field',
  summary: 'summary',
  svg: 'image',
  table: 'table',
  td: 'table cell',
  textarea: 'text field',
  th: 'table header',
  ul: 'list',
  video: 'video player',
};

const INPUT_WORDS: Record<string, string> = {
  button: 'button',
  checkbox: 'checkbox',
  color: 'color input',
  date: 'date input',
  'datetime-local': 'date and time input',
  email: 'email field',
  file: 'file input',
  hidden: 'hidden input',
  image: 'image button',
  month: 'month input',
  number: 'number field',
  password: 'password field',
  radio: 'radio button',
  range: 'slider',
  reset: 'button',
  search: 'search field',
  submit: 'button',
  tel: 'phone number field',
  text: 'text field',
  time: 'time input',
  url: 'URL field',
  week: 'week input',
};

// Elements whose own text names them. The text inside a table or a list is its content.
const NAMED_BY_TEXT: ReadonlySet<string> = new Set([
  '',
  'button',
  'column header',
  'heading',
  'link',
  'menu item',
  'option',
  'row header',
  'summary',
  'tab',
  'table cell',
  'table header',
]);

const NO_NAME = 'no accessible name';
const NO_ALT = 'no alternative text';

/**
 * The problem in a few words, for each rule whose own text is long or reads as an instruction. A
 * rule with no entry shows the first sentence of what a user experiences. Two rules that can report
 * one element have different words, so their titles differ too.
 */
export const PROBLEM_WORDS: Record<string, string> = {
  'area-alt': NO_ALT,
  'aria-allowed-attr': 'ARIA attribute this role does not allow',
  'aria-allowed-role': 'ARIA role that does not fit this element',
  'aria-command-name': NO_NAME,
  'aria-dialog-name': NO_NAME,
  'aria-hidden-body': 'whole page hidden from screen readers',
  'aria-hidden-focus': 'hidden from screen readers but takes focus',
  'aria-input-field-name': NO_NAME,
  'aria-meter-name': NO_NAME,
  'aria-progressbar-name': NO_NAME,
  'aria-prohibited-attr': 'ARIA attribute that is not permitted here',
  'aria-required-attr': 'required ARIA attribute missing',
  'aria-required-children': 'required child roles missing',
  'aria-required-parent': 'required parent role missing',
  'aria-roles': 'ARIA role is not valid',
  'aria-tab-name': NO_NAME,
  'aria-toggle-field-name': NO_NAME,
  'aria-tooltip-name': NO_NAME,
  'aria-treeitem-name': NO_NAME,
  'aria-valid-attr': 'ARIA attribute name is not valid',
  'aria-valid-attr-value': 'ARIA attribute value is not valid',
  'autocomplete-valid': 'autocomplete value is not valid',
  'button-name': NO_NAME,
  bypass: 'no way to skip repeated content',
  'definition-list': 'list markup is not valid',
  dlitem: 'outside a definition list',
  'document-title': 'no page title',
  'duplicate-id-aria': 'id used more than once',
  'empty-heading': 'no text',
  'empty-table-header': 'no text',
  'form-field-multiple-labels': 'more than one label',
  'frame-title': NO_NAME,
  'frame-title-unique': 'same title as another frame',
  'heading-order': 'heading level skipped',
  'html-has-lang': 'no page language',
  'html-lang-valid': 'page language is not valid',
  'image-alt': NO_ALT,
  'image-redundant-alt': 'alternative text repeats the text beside it',
  'input-button-name': NO_NAME,
  'input-image-alt': NO_ALT,
  label: 'no label',
  'label-title-only': 'label does not show',
  'landmark-one-main': 'no main landmark',
  'landmark-unique': 'same name as another landmark',
  'link-in-text-block': 'told apart from the text by color only',
  'link-name': NO_NAME,
  list: 'list markup is not valid',
  listitem: 'outside a list',
  'meta-refresh': 'page reloads by itself',
  'meta-viewport': 'zoom is turned off',
  'nested-interactive': 'control inside another control',
  'object-alt': NO_ALT,
  'page-has-heading-one': 'no level 1 heading',
  region: 'outside every landmark',
  'role-img-alt': NO_ALT,
  'scrollable-region-focusable': 'scrolls, but not from the keyboard',
  'select-name': NO_NAME,
  'skip-link': 'skip link goes nowhere',
  'summary-name': NO_NAME,
  'svg-img-alt': NO_ALT,
  tabindex: 'tabindex above 0',
  'target-size': 'target too small',
  'td-headers-attr': 'cell names a header that is not there',
  'th-has-data-cells': 'header with no cells',
  'valid-lang': 'language is not valid',
  'video-caption': 'no captions',
  'docs-heading-order': 'heading level skipped',
  'keyboard-walk-trap': 'keyboard focus is trapped',
  'keyboard-walk-unconfirmed-focus': 'role and name',
  'keyboard-walk-unnamed-interactive': 'no accessible name at its Tab stop',
  'pf-icon-button-name': 'no usable name',
  'pf-row-action-name-unique': 'same name as another row action',
  'pf-table-header-assoc': 'headers not tied to cells',
  'pf-toolbar-labeled-when-repeated': 'same name as another toolbar',
  'rhds-button-accessible-label': 'no label',
  'rhds-dialog-name': 'no dialog name',
  'rhds-switch-label': 'no label',
  'voicing/silent-change': 'page changed with no message seen',
  'voicing/stop-no-role': 'no role at its Tab stop',
};

function wordFor(words: Record<string, string>, key: string): string {
  return Object.hasOwn(words, key) ? (words[key] ?? '') : '';
}

function plain(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…',
};

function decoded(text: string): string {
  // Decode once. A character reference can complete a credential or a frame marker.
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|hellip|#\d+|#[xX][\da-fA-F]+);/gu, (_, body: string) => {
    if (!body.startsWith('#')) return ENTITIES[body]!;
    const point = Number(body.slice(1).replace(/^x/iu, '0x'));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
      ? String.fromCodePoint(point)
      : '\ufffd';
  });
}

function safeText(value: unknown): string {
  return typeof value === 'string' ? plain(scrubOutboundData(value)) : '';
}

function prefix(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\ud800-\udbff]$/u, '');
}

const SEPARATING_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'dd', 'details', 'dialog', 'div',
  'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'header', 'hr', 'img', 'legend', 'li', 'main', 'nav', 'ol', 'option', 'p', 'pre',
  'section', 'summary', 'svg', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'title', 'tr', 'ul',
]);

function markupText(source: string, tags: RegExp): string {
  // Only block, break, and media/title tags add a word boundary. Comments and inline phrasing tags
  // such as `<u>` or `<mark>` do not split words like `Save`, `Dashboard`, `$12.50`, or `<!-- -->`.
  let spacedRaw = '';
  let last = 0;
  for (const match of source.matchAll(tags)) {
    const token = match[0];
    const index = match.index!;
    spacedRaw += source.slice(last, index);
    last = index + token.length;
    if (token.startsWith('<!--')) continue;
    const tagName = /^<\/?([a-z][a-z0-9-]*)/iu.exec(token)?.[1]?.toLowerCase() ?? '';
    if (SEPARATING_TAGS.has(tagName) || tagName === 'script' || tagName === 'style') {
      spacedRaw += ' ';
    } else if (token.startsWith('</') && spacedRaw.endsWith(':') && !spacedRaw.endsWith('://')) {
      spacedRaw += ' ';
    }
  }
  spacedRaw += source.slice(last);
  const spaced = decoded(spacedRaw);
  const allSpaced = plain(decoded(source.replace(tags, ' ')));
  const joined = plain(decoded(source.replace(tags, '')));
  // Tags can split a password, a URL or a token. If joining the words exposes a secret,
  // omit the whole label so no part of it survives in the spaced version.
  if (joined !== allSpaced) {
    if (plain(scrubOutboundData(joined)) !== joined) return REDACTED;
    // A preceding word can hide the start of a JWT or URL when its segments are joined.
    const separated = joined.replace(/(\w)(?=eyJ|https?:\/\/)/gu, '$1 ');
    if (separated !== joined && plain(scrubOutboundData(separated)) !== separated) return REDACTED;
  }
  // If separating every tag reveals a URL or secret (such as a digit before `https://`), use the
  // tag-separated scrubbed form so inline tags can never glue a prefix onto a URL scheme.
  if (plain(scrubOutboundData(allSpaced)) !== allSpaced) {
    return safeText(allSpaced);
  }
  return safeText(spaced);
}

/** The text up to the last word that fits, with an ellipsis when some is left out. */
function cut(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const start = prefix(text, limit - 1);
  const lastSpace = start.lastIndexOf(' ');
  return `${(lastSpace > limit / 2 ? start.slice(0, lastSpace) : start).trimEnd()}…`;
}

interface Markup {
  tag: string;
  attribute(name: string): string;
  text: string;
}

function markupOf(finding: Finding): Markup {
  const html: unknown = finding.evidence.extra?.['html'];
  const source = typeof html === 'string' ? prefix(html, MARKUP_READ_LIMIT) : '';
  // Comments and raw text can contain quotes and angle brackets. Skip them through the
  // closing marker, or to the end when the recorded markup stops inside one.
  const tags = /<!--[\s\S]*?(?:-->|$)|<(script|style)(?=[\s/>])[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|<(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^'">])*>?/giu;
  const first = /^\s*<([a-z][a-z0-9-]*)/iu.exec(source);
  const opening = first === null ? '' : (source.match(tags)?.[0] ?? '');
  return {
    tag: first?.[1]?.toLowerCase() ?? '',
    attribute: (name) => safeText(decoded(new RegExp(`\\s${name}="([^"]*)"`, 'iu').exec(opening)?.[1] ?? '')),
    text: markupText(source, tags),
  };
}

function kindOf(finding: Finding, markup: Markup): string {
  const role = plain(finding.role) || plain(finding.evidence.role?.value) || markup.attribute('role');
  const byRole = wordFor(ROLE_WORDS, role.toLowerCase());
  if (byRole !== '') {
    return byRole;
  }
  if (markup.tag === 'input') {
    const type = markup.attribute('type').toLowerCase() || 'text';
    return wordFor(INPUT_WORDS, type) || 'input field';
  }
  return wordFor(TAG_WORDS, markup.tag);
}

function elementWords(finding: Finding): string {
  const markup = markupOf(finding);
  const kind = kindOf(finding, markup);
  const recorded = safeText(finding.elementName) || safeText(finding.evidence.name?.value) || markup.attribute('aria-label');
  if (recorded === '' && kind === '' && markup.text !== '') {
    return `text "${cut(markup.text, MAX_ELEMENT_CHARS)}"`;
  }
  const name = cut(recorded || (NAMED_BY_TEXT.has(kind) ? markup.text : ''), MAX_ELEMENT_CHARS);
  if (name === '') {
    return kind || 'element';
  }
  return kind === '' || name.toLowerCase().endsWith(kind) ? name : `${name} ${kind}`;
}

function contrastWords(finding: Finding): string {
  const data = finding.evidence.extra?.['axeData'];
  const ratio: unknown = typeof data === 'object' && data !== null ? (data as Record<string, unknown>)['contrastRatio'] : undefined;
  if (finding.confidence === 'fail' && typeof ratio === 'number' && ratio >= 1) {
    // The ratio as axe gives it. A rounded one can read as a pass: 4.49 is not 4.5.
    return `contrast ${ratio} to 1`;
  }
  return finding.confidence === 'fail' ? 'low contrast' : 'contrast could not be measured';
}

function firstSentence(text: string): string {
  return /^.*?[.!?](?=\s|$)/u.exec(text)?.[0] ?? text;
}

function problemWords(finding: Finding): string {
  // A commercial engine that runs axe rules puts its own prefix on their ids.
  const id = scrubOutboundData(finding.rule);
  const rule = id.replace(/^deque:/u, '');
  const contrast = rule === 'color-contrast' || rule === 'color-contrast-enhanced';
  const words = contrast ? contrastWords(finding) : wordFor(PROBLEM_WORDS, rule);
  if (finding.status === 'fixed') {
    // Its text says only that a recorded finding is gone, so the rule has to say which one.
    return `${words || id}, not seen in this run`;
  }
  if (words === '') {
    return cut(firstSentence(safeText(finding.whatUserExperiences)) || id, MAX_PROBLEM_CHARS);
  }
  return finding.confidence === 'fail' || contrast ? words : `${words}, not confirmed`;
}

export function findingTitle(finding: Finding): FindingTitle {
  return { element: elementWords(finding), problem: problemWords(finding) };
}
