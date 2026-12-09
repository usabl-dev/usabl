/**
 * Attach the table row a finding's element sits in, so the gate can key a control repeated in every
 * row per row. A provider reads the row on the page it judged, with readDraftRowsNow, and carries
 * it on the draft. attachRowScopeToDrafts runs after the providers, on the live page, and reads the
 * row of any draft that carries none.
 *
 * The row and its table are named by page text: a key attribute, a row header, a caption, an id.
 * That text is often customer data, such as a host or a user name. It never leaves this module: it
 * is hashed, exactly and in full, at once, and only the hash is stored. Hashing the exact value
 * matters as much as hashing at all: the page reader checks that no two rows share a key by
 * comparing exact strings, so anything that folded case or cut the value here could make two rows
 * the page reader told apart share one hash.
 *
 * Three outcomes, and they are kept apart. A finding whose element was found outside every keyed
 * row keys the way it did before row keys existed, and nothing is lost. A finding in a row usabl can
 * tell apart from every other row gets a row scope. Every other finding keeps the old key and is
 * marked unverified, and the scan reports a not-covered gap for its screen and rule: a row of a
 * keyed table that cannot be told apart, a row whose hash another row or table shares, a row that
 * could not be read, and an element the scanner named that cannot be found again as exactly one
 * element. Under the old key a new barrier in one row can fill a count accepted for another and read
 * as carried, so the run cannot prove it is not hiding there.
 *
 * Only drafts whose evidence class gates are read. A preview draft, such as one from an optional
 * commercial engine, keeps its key and adds no gap: it can never be carried or block.
 */
import type { CoverageGap, Draft, ElementTarget, Page, RowAmbiguity, RowContextRead, RowUnreadable } from '../contracts/index.js';
import { sha256 } from '../primitives/canonical.js';
import { slug } from '../primitives/slug.js';

/**
 * Where a provider tells this module how to find a draft's element, in `evidence.extra`, when the
 * element path alone cannot. Both are removed from the draft here, once read.
 *
 * ROW_TARGET_KEY holds an ElementTarget, one part per frame and shadow root, for an element the
 * element path cannot name: axe joins its target into one selector, and past a boundary that
 * selector names nothing, or the wrong element. ROW_READ_KEY holds a CarriedRow: a row the provider
 * read itself, at the element, while it had it. The keyboard walk reads the row of the element it
 * focused, because a stop's path can be missing or name another element by the time the walk ends.
 * Its role check reads the row once the walk ends, from the element it has just confirmed by key,
 * because later providers can change the page before this module runs.
 */
export const ROW_TARGET_KEY = 'rowTarget';
export const ROW_READ_KEY = 'rowRead';

// Sixteen hex characters, 64 bits. Enough that two rows of one screen almost never share a token by
// chance, short enough to read in a floor diff. The rare case where they do is checked below.
const TOKEN_LENGTH = 16;

/** Hashes text to hex. Injected only by tests, to force two tokens to collide. */
export type RowHash = (text: string) => string;

/** A hash of a page-derived identifier. The identifier itself is never kept. */
function token(hash: RowHash, kind: string, value: string): string {
  return hash(JSON.stringify([kind, value])).slice(0, TOKEN_LENGTH);
}

/** The path from the row down to the element, with white space around each step removed. */
function compactPath(path: string): string {
  return path.replace(/\s*>\s*/g, '>').replace(/\s+/g, '');
}

type Keyed = Extract<RowContextRead, { kind: 'keyed' }>;

/**
 * The row scope, or null when a token collides. The page checked that the exact key and table text
 * are unique, but only 16 hex characters of each hash are kept, so two different texts could still
 * share one token and then one identity. The tokens are checked again here, against the table's
 * other rows and the screen's other tables.
 */
function rowScopeOf(read: Keyed, hash: RowHash): Record<string, string> | null {
  const table = token(hash, 'table', read.table);
  const row = token(hash, read.source, read.key);
  if (read.otherKeys.some((other) => token(hash, read.source, other) === row)) return null;
  if (read.otherTables.some((other) => token(hash, 'table', other) === table)) return null;
  return { table, row, role: slug(read.role) || 'unknown', path: compactPath(read.path) };
}

// Why a row could not be keyed, in words an operator can act on. Never the key itself.
type Unkeyed = RowAmbiguity | RowUnreadable | 'hash-collision' | 'read-failed';

const WHY: Record<Unkeyed, string> = {
  'row-key-missing': 'a row has no key while other rows of its table have one',
  'row-key-duplicate': 'two rows of one table share a key',
  'row-key-too-long': 'a row key or a table name is too long to read',
  'table-ambiguous': 'two tables on the screen cannot be told apart',
  'enclosing-row-unkeyed': 'a table sits in a row of another table whose rows have no key',
  'hash-collision': 'two rows or two tables have the same short hash',
  'selector-invalid': 'usabl could not use the selector the scanner gave for the element',
  'element-missing': 'usabl could not find the element again after the scan, so it may have left the page',
  'element-multiple': 'the selector the scanner gave matched more than one element',
  'frame-unreadable': 'the element sits in a frame usabl could not look inside, such as one from another origin',
  'read-failed': 'usabl could not read the row',
};

type RowRead = RowContextRead | { kind: 'read-failed' };

async function readRow(page: Page, target: ElementTarget): Promise<RowRead> {
  let query: ElementTarget = target;
  if (typeof target === 'string') {
    query = target.trim();
    if (query === '') {
      // No selector means the finding is about the page or the walk, not an element, so no row.
      return { kind: 'none' };
    }
  }
  try {
    return await page.rowContext(query);
  } catch {
    // The page could not be read. Whether the element sits in a row is unknown, so it is disclosed
    // rather than read as outside a row. The error text is not repeated: it is not needed to act.
    return { kind: 'read-failed' };
  }
}

/** Why a read did not key the row, or null when the element was found outside any keyed row. */
function unkeyedReason(read: RowRead): Unkeyed | null {
  switch (read.kind) {
    case 'none':
      return null;
    case 'keyed':
      return 'hash-collision';
    case 'ambiguous':
    case 'unreadable':
      return read.reason;
    default:
      // A failed read, or a shape this code does not know, is no proof the element is outside a row.
      return 'read-failed';
  }
}

/**
 * What a row read means for a draft, with the page text already hashed away: a row scope, no row,
 * or a reason the row could not be keyed. This is the only form a row read leaves this module in.
 */
export type CarriedRow =
  | { kind: 'scoped'; rowScope: Record<string, string> }
  | { kind: 'none' }
  | { kind: 'unkeyed'; reason: Unkeyed };

function carry(read: RowRead, hash: RowHash): CarriedRow {
  const rowScope = read.kind === 'keyed' ? rowScopeOf(read, hash) : null;
  if (rowScope !== null) return { kind: 'scoped', rowScope };
  const reason = unkeyedReason(read);
  return reason === null ? { kind: 'none' } : { kind: 'unkeyed', reason };
}

/**
 * Reads the row of the element that has focus now and returns it hashed, for a provider to carry on
 * its draft under ROW_READ_KEY. A read that fails is carried as a reason, never as no row.
 */
export async function readFocusedRow(page: Page, hash: RowHash = sha256): Promise<CarriedRow> {
  let read: RowRead;
  try {
    read = await page.focusedRowContext();
  } catch {
    read = { kind: 'read-failed' };
  }
  return carry(read, hash);
}

/**
 * Reads the row of each draft's element now and carries it on the draft under ROW_READ_KEY. A
 * provider calls it on the page it judged, before it or any provider after it changes the page.
 * Read later, after a probe or a flow, the element path can name another element: axe names an
 * element by its place, so a detail row a probe inserts moves every row below it, and the path then
 * names the control one row up. That row's key would let a new accessibility barrier read as one
 * the floor accepted in another row.
 *
 * It reads what attachRowScopeToDrafts would read, the same way, so a page that holds still gets
 * the same row either way. Only drafts whose class gates are read. A draft that already carries a
 * row keeps it, and a draft whose shape this code does not know is left for the late read. A read
 * that fails is carried as its reason, never as no row. One page call per draft read.
 */
export async function readDraftRowsNow(page: Page, drafts: readonly Draft[], hash: RowHash = sha256): Promise<Draft[]> {
  const out: Draft[] = [];
  for (const draft of drafts) {
    const evidence: unknown = draft.evidence;
    const extra: unknown = typeof evidence === 'object' && evidence !== null ? draft.evidence.extra : null;
    const known = extra === undefined || (typeof extra === 'object' && extra !== null && !Array.isArray(extra));
    if (draft.evidenceClass !== 'deterministic' || !known || (extra !== undefined && Object.hasOwn(extra, ROW_READ_KEY))) {
      out.push(draft);
      continue;
    }
    const target = extra !== undefined && Object.hasOwn(extra, ROW_TARGET_KEY) ? (rowTargetOf((extra as Record<string, unknown>)[ROW_TARGET_KEY]) ?? 'invalid') : null;
    const row: CarriedRow =
      target === 'invalid' ? { kind: 'unkeyed', reason: 'read-failed' } : carry(await readRow(page, target ?? draft.elementPath), hash);
    out.push({ ...draft, evidence: { ...draft.evidence, extra: { ...draft.evidence.extra, [ROW_READ_KEY]: row } } });
  }
  return out;
}

/**
 * Reads the row of one element now and returns it hashed. A provider calls it before it acts on the
 * element, when acting can move the element's row, and carries the result on each draft it makes
 * about that element with withCarriedRow. It reads what readDraftRowsNow reads for a draft whose path
 * names the element, so a page that holds still gets the same row either way. A read that fails is
 * carried as its reason, never as no row.
 */
export async function readElementRow(page: Page, target: ElementTarget, hash: RowHash = sha256): Promise<CarriedRow> {
  return carry(await readRow(page, target), hash);
}

/** The draft with this row carried under ROW_READ_KEY, unless its class does not gate or it carries one. */
export function withCarriedRow(draft: Draft, row: CarriedRow): Draft {
  const extra = draft.evidence.extra;
  if (draft.evidenceClass !== 'deterministic' || (extra !== undefined && Object.hasOwn(extra, ROW_READ_KEY))) return draft;
  return { ...draft, evidence: { ...draft.evidence, extra: { ...extra, [ROW_READ_KEY]: row } } };
}

/**
 * Reads the row of the element a target names, only while that element has the given key, and
 * returns it hashed, for a provider to carry on its draft under ROW_READ_KEY. A provider that has
 * confirmed an element after it lost focus reads its row this way, from that element, before later
 * providers can change the page. A read that fails is carried as a reason, never as no row.
 */
export async function readRowAtKey(page: Page, target: ElementTarget, key: string, hash: RowHash = sha256): Promise<CarriedRow> {
  let read: RowRead;
  try {
    read = await page.rowContextAtKey(target, key);
  } catch {
    read = { kind: 'read-failed' };
  }
  return carry(read, hash);
}

const isText = (value: unknown): value is string => typeof value === 'string';

// A carried row as a draft holds it. A draft can come from a library caller, so anything that is not
// one of the three shapes reads as a failed read, which is disclosed, never as no row.
function carriedRowOf(value: unknown): CarriedRow {
  const failed: CarriedRow = { kind: 'unkeyed', reason: 'read-failed' };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return failed;
  const record = value as Record<string, unknown>;
  if (record['kind'] === 'none') return { kind: 'none' };
  if (record['kind'] === 'unkeyed') {
    const reason = record['reason'];
    return isText(reason) && Object.hasOwn(WHY, reason) ? { kind: 'unkeyed', reason: reason as Unkeyed } : failed;
  }
  if (record['kind'] === 'scoped') {
    const scope = record['rowScope'];
    if (typeof scope !== 'object' || scope === null || Array.isArray(scope)) return failed;
    const { table, row, role, path } = scope as Record<string, unknown>;
    if (!isText(table) || !isText(row) || !isText(role) || !isText(path) || row === '') return failed;
    return { kind: 'scoped', rowScope: { table, row, role, path } };
  }
  return failed;
}

// A target as a draft holds it, or null when it is not one: a non-empty list of non-empty lists of
// strings.
function rowTargetOf(value: unknown): ElementTarget | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const levels: string[][] = [];
  for (const level of value) {
    if (!Array.isArray(level) || level.length === 0 || !level.every(isText)) return null;
    levels.push([...level]);
  }
  return levels;
}

/**
 * The draft without the two keys a provider leaves for this module, and what they held. A draft
 * that held neither comes back as it was. One that held only these keys loses its extra record, so
 * no empty record is left where there was none.
 */
function takeRowFields(draft: Draft): { draft: Draft; carried: CarriedRow | null; target: ElementTarget | null | 'invalid' } {
  const extra = draft.evidence.extra;
  if (extra === undefined || (!Object.hasOwn(extra, ROW_READ_KEY) && !Object.hasOwn(extra, ROW_TARGET_KEY))) {
    return { draft, carried: null, target: null };
  }
  const { [ROW_READ_KEY]: carried, [ROW_TARGET_KEY]: target, ...rest } = extra;
  const { extra: _dropped, ...evidence } = draft.evidence;
  const stripped: Draft = { ...draft, evidence: Object.keys(rest).length === 0 ? evidence : { ...evidence, extra: rest } };
  const parsedTarget = Object.hasOwn(extra, ROW_TARGET_KEY) ? (rowTargetOf(target) ?? 'invalid') : null;
  return {
    draft: stripped,
    carried: Object.hasOwn(extra, ROW_READ_KEY) ? carriedRowOf(carried) : null,
    target: parsedTarget,
  };
}

interface UnkeyedGroup {
  rule: string;
  count: number;
  why: Set<Unkeyed>;
}

function gapFor(screen: { id: string; url: string }, group: UnkeyedGroup): CoverageGap {
  const reasons = [...group.why].sort().map((why) => WHY[why]).join('; ');
  return {
    ref: screen.url,
    state: 'not-covered',
    reason:
      `on screen ${screen.id}, rule ${group.rule}: ${group.count} ${group.count === 1 ? 'accessibility barrier sits' : 'accessibility barriers sit'} ` +
      `in table rows usabl could not tell apart, or on elements it could not find again (${reasons}), so this run ` +
      'cannot prove that a new accessibility barrier in one row is not hiding behind one accepted in another. To fix: give ' +
      'every body row of each table a key attribute such as data-row-key, or a row header, that no other row of that ' +
      'table holds, key the rows of any table another table sits in, and give each table an id, a caption, or an ' +
      'accessible name that no other table on the screen shares. If an element left the page during the scan, make ' +
      'the screen hold still once it has rendered, then run usabl again.',
  };
}

export async function attachRowScopeToDrafts(
  page: Page,
  screen: { id: string; url: string },
  drafts: Draft[],
  options: { hash?: RowHash } = {},
): Promise<{ drafts: Draft[]; gaps: CoverageGap[] }> {
  const hash = options.hash ?? sha256;
  const enriched: Draft[] = [];
  const unkeyed = new Map<string, UnkeyedGroup>();
  for (const original of drafts) {
    const { draft, carried, target } = takeRowFields(original);
    // Only a draft whose class gates needs a row key: the key exists so a new barrier in one row
    // cannot read as an accepted one in another. A preview draft never moves the verdict, so it is
    // not read here at all. A gap for its element would take the screen out of the cleanly scanned
    // set, and a preview finding alone would then turn a verified run into not covered.
    if (draft.evidenceClass !== 'deterministic') {
      enriched.push(draft);
      continue;
    }
    // A row the provider read at the element wins. Else the element is found by its target when it
    // sits past a frame or a shadow root, and by its element path otherwise. A target that is not
    // one is a failed read, never a quiet fall back to a path that may name another element.
    const outcome: CarriedRow =
      carried ??
      (target === 'invalid'
        ? { kind: 'unkeyed', reason: 'read-failed' }
        : carry(await readRow(page, target ?? draft.elementPath), hash));
    if (outcome.kind === 'scoped') {
      const rowScope = outcome.rowScope;
      enriched.push({
        ...draft,
        evidence: { ...draft.evidence, extra: { ...draft.evidence.extra, rowScope } },
      });
      continue;
    }
    if (outcome.kind === 'unkeyed') {
      const reason = outcome.reason;
      const group = unkeyed.get(draft.rule) ?? { rule: draft.rule, count: 0, why: new Set<Unkeyed>() };
      group.count += 1;
      group.why.add(reason);
      unkeyed.set(draft.rule, group);
      // The barrier is real, but which accepted barrier it is, if any, is not known: its row cannot
      // be told apart. Calling it new would be a guess, and a wrong guess must be a gap, not a
      // finding. So it is marked unverified, which keeps it blocking as not covered, never as
      // carried and never as a regression the floor already accepted.
      enriched.push(draft.confidence === 'fail' ? { ...draft, confidence: 'unverified' } : draft);
      continue;
    }
    enriched.push(draft);
  }
  const gaps = [...unkeyed.values()]
    .sort((a, b) => (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0))
    .map((group) => gapFor(screen, group));
  return { drafts: enriched, gaps };
}
