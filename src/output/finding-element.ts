/**
 * The words every report uses to say which element a finding is about and where to open it.
 *
 * The terminal report, the pull request comment, the Stop hook, and the self-check all print these
 * pieces, so a reader who moves between them finds the same element under the same words.
 *
 * Every value here is untrusted. The element name, the role, the selector, and a file read from the
 * rendered page are all text a page can choose. The caller scrubs or neutralizes each value, cuts
 * it to its cap, and frames it, the way it does with every other field.
 */
import type { Finding } from '../contracts/index.js';
import { scrubOutboundData, stripSelectorSecrets } from '../surfaces/scrub.js';
import type { TextCap } from './bounded-text.js';
import { formatAppSourceLocation, formatDocsSourceLocation } from './source-location.js';

export interface FindingPiece {
  label: 'element' | 'selector' | 'source' | 'candidates';
  value: string;
  cap: TextCap;
}

/** How many elements of one rule group a report names. The group's count and hint cover the rest. */
export const MAX_GROUP_ELEMENTS = 5;

const NO_NAME = 'no accessible name';
const NAME_NOT_RECORDED = 'accessible name not recorded by this check';
const UNKNOWN_SOURCE = 'not known. usabl could not tell which file this element comes from.';
const INFERRED_SOURCE = 'inferred from the changed files';

/**
 * Rules that fail only when the element has no accessible name. axe records no name on a finding,
 * so for these rules the rule itself is the proof. Any other finding with no recorded name says
 * that the name was not recorded, because the element can have one: a contrast finding on a
 * "Save" button has no name on it either.
 */
const UNNAMED_RULES: ReadonlySet<string> = new Set([
  'area-alt',
  'aria-command-name',
  'aria-dialog-name',
  'aria-input-field-name',
  'aria-meter-name',
  'aria-progressbar-name',
  'aria-toggle-field-name',
  'aria-tooltip-name',
  'aria-treeitem-name',
  'button-name',
  'frame-title',
  'image-alt',
  'input-button-name',
  'input-image-alt',
  'keyboard-walk-unnamed-interactive',
  'label',
  'link-name',
  'object-alt',
  'pf-icon-button-name',
  'role-img-alt',
  'select-name',
  'summary-name',
  'svg-img-alt',
]);

// The markup is evidence of one element. Its start holds the tag and any short text, and reading
// no further keeps the cost flat however long the value is.
const MARKUP_READ_LIMIT = 2_000;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function rawMarkupOf(finding: Finding): string {
  const html: unknown = finding.evidence?.extra?.['html'];
  return typeof html === 'string' ? html : '';
}

function hasClosingTag(raw: string, tag: string): boolean {
  let end = raw.length;
  while (end > 0 && /\s/u.test(raw[end - 1]!)) end -= 1;
  const tail = raw.slice(Math.max(0, end - 64), end).toLowerCase();
  const lower = tag.toLowerCase();
  if (tail.endsWith(`</${lower}>`)) return true;
  if (!tail.endsWith('>')) return false;
  return tail.slice(0, -1).trimEnd().endsWith(`</${lower}`);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntity(entity: string, body: string): string {
  if (!body.startsWith('#')) return ENTITIES[body] ?? entity;
  const point = Number(body.slice(1).replace(/^x/iu, '0x'));
  return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
    ? String.fromCodePoint(point)
    : '\ufffd';
}

/** A quoted attribute can contain >. Comments and incomplete tags are discarded cleanly. */
function markupText(markup: string): string {
  let inside = '';
  let inTag = false;
  let quote = '';
  for (let i = 0; i < markup.length; i += 1) {
    const char = markup[i]!;
    if (!inTag) {
      if (char === '<' && markup.startsWith('<!--', i)) {
        const end = markup.indexOf('-->', i + 4);
        inside += ' ';
        if (end === -1) break;
        i = end + 2;
        continue;
      }
      inTag = char === '<';
      inside += inTag ? ' ' : char;
    } else if (quote !== '') {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      inTag = false;
    }
  }
  // Decode once after removing tags. Decoding can reveal control characters, secrets or frame markers.
  const decoded = inside.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#[xX][\da-fA-F]+);/gu, decodeEntity);
  return scrubOutboundData(decoded).replace(/\s+/gu, ' ').trim();
}

/**
 * The element in words: its role and its accessible name, such as `button "Save"` or
 * `button, no accessible name`. When the check recorded no role, the tag from the markup stands in,
 * written as `<button>`. When it recorded no name, the text inside the element stands in, labelled
 * as text, because text is not always the accessible name.
 */
export function elementWords(finding: Finding): string {
  const role = text(finding.role) || text(finding.evidence?.role?.value);
  const rawMarkup = rawMarkupOf(finding);
  const markup = rawMarkup.slice(0, MARKUP_READ_LIMIT);
  const tag = /^\s*<([a-z][a-z0-9-]*)/iu.exec(markup)?.[1];
  const what = role || (tag === undefined ? 'role not recorded' : `<${tag.toLowerCase()}>`);

  const nameFact = finding.evidence?.name;
  const name = text(finding.elementName) || text(nameFact?.value);
  if (name !== '') {
    return `${what} "${name}"`;
  }
  // The accessibility tree gave the element a role and no name, or the rule proves there is none.
  const readWithoutName = nameFact !== undefined && role !== '';
  if (readWithoutName || (finding.confidence === 'fail' && UNNAMED_RULES.has(finding.rule))) {
    return `${what}, ${NO_NAME}`;
  }
  // Only read text when the markup closes its own tag; axe drops children on rebuilt opening tags.
  const inside = tag !== undefined && hasClosingTag(rawMarkup, tag) ? markupText(markup) : '';
  return inside === '' ? `${what}, ${NAME_NOT_RECORDED}` : `${what} with the text "${inside}"`;
}

/**
 * The file and line where usabl knows them, and the candidate files. Empty when it knows neither.
 * A file usabl worked out from the changed files, and did not read from the rendered page, says so.
 */
export function sourcePieces(finding: Finding): FindingPiece[] {
  const { docsSource, appSource } = finding;
  const mapping = docsSource?.file || appSource === undefined ? docsSource : appSource;
  if (mapping === undefined) {
    return [];
  }
  const pieces: FindingPiece[] = [];
  if (docsSource?.file) {
    pieces.push({ label: 'source', value: formatDocsSourceLocation(docsSource), cap: 'source' });
  } else if (appSource?.file) {
    const note = appSource.tier === 'renderer' ? '' : ` (${INFERRED_SOURCE})`;
    pieces.push({ label: 'source', value: `${formatAppSourceLocation(appSource)}${note}`, cap: 'source' });
  }
  if (mapping.candidates.length > (pieces.length === 0 ? 0 : 1)) {
    pieces.push({ label: 'candidates', value: mapping.candidates.join(', '), cap: 'candidates' });
  }
  return pieces;
}

/** Which element the finding is about and where to open it, with a plain line when no file is known. */
export function elementPieces(finding: Finding): FindingPiece[] {
  const source = sourcePieces(finding);
  return [
    { label: 'element', value: elementWords(finding), cap: 'element' },
    { label: 'selector', value: stripSelectorSecrets(text(finding.elementPath)) || 'not recorded', cap: 'selector' },
    ...(source.length > 0 ? source : [{ label: 'source', value: UNKNOWN_SOURCE, cap: 'source' } as const]),
  ];
}

/** One more element of a rule group: its place in the group, and its pieces. */
export interface GroupElement {
  position: string;
  pieces: FindingPiece[];
}

/**
 * The other elements a rule group stands for, after the one it shows in full, at most
 * MAX_GROUP_ELEMENTS in all. The source lines are left out when they repeat the first element's.
 */
export function otherElements(representative: Finding, others: readonly Finding[]): GroupElement[] {
  const shown = JSON.stringify(sourcePieces(representative));
  return others.slice(0, MAX_GROUP_ELEMENTS - 1).map((finding, index) => ({
    position: `${String(index + 2)} of ${String(others.length + 1)}`,
    pieces:
      JSON.stringify(sourcePieces(finding)) === shown
        ? elementPieces(finding).slice(0, 2)
        : elementPieces(finding),
  }));
}
