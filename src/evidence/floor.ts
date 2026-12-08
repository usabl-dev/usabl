/**
 * Evidence floor parser shared by run, floor prune, doctor, and the gate.
 * This unit validates floor values only.
 * It must never decide verdicts, infer debt status, or mutate parsed entries.
 *
 * The run path parses the floor file with it, and the exported gate() parses the floor it is
 * handed with it again, so a library caller that builds a floor by hand gets the same checks a
 * file gets. Every refusal is an InputRefusedError that names the field and its position and never
 * repeats the value, because a floor identity carries page-derived text.
 */
import type { EvidenceFloor, FloorEntry } from '../contracts/index.js';
import { FLOOR_VERSION, identityKey } from '../primitives/identity.js';
import { assertIdField, InputRefusedError } from '../intake/input-refusal.js';
import { assertIso8601Utc } from '../primitives/iso8601.js';

/** The evidence floor file, relative to the repository root. Every reader of the floor uses this. */
export const EVIDENCE_FLOOR_PATH = '.usabl-evidence.json';

/**
 * The floor a run, a history record, and `usabl debt` use when there is no floor file.
 *
 * It holds nothing, so nothing can hide behind it, and its version raises no gap: the version 1
 * gap needs an entry, the row key gap needs an entry on the screen, and identitySchemeFor reads an
 * empty floor as row-scoped at any version. It is at the current version because it is what
 * `usabl baseline` would write for an application with no accepted debt. A history record of a
 * run with no floor file hashes this same value, so the record names the floor the run compared with.
 */
export const EMPTY_FLOOR: EvidenceFloor = Object.freeze({ version: FLOOR_VERSION, entries: Object.freeze([]) as unknown as FloorEntry[] });

/**
 * Where a floor came from, for refusal messages. `source` names the file or the call, and `path`
 * is the field path of the floor inside it: empty for the file itself, `floor` for the gate input.
 */
export interface FloorOrigin {
  source: string;
  path: string;
}

const FLOOR_FILE: FloorOrigin = { source: 'evidence floor', path: '' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function fieldOf(path: string, name: string): string {
  return path.length === 0 ? name : `${path}.${name}`;
}

function refuse(origin: FloorOrigin, field: string, problem: string): never {
  const named = field.length === 0 ? '' : ` ${field}`;
  throw new InputRefusedError(field, `${origin.source}${named} ${problem}`);
}

export function parseFloorEntry(value: unknown, origin: FloorOrigin = FLOOR_FILE, at = 'entry'): FloorEntry {
  if (!isRecord(value)) {
    refuse(origin, at, 'must be an object');
  }

  const screenId = value['screenId'];
  const layer = value['layer'];
  const rule = value['rule'];
  const elementKey = value['elementKey'];
  const identityBasis = value['identityBasis'];
  const count = value['count'];

  // The screen id answers to the shared id grammar, the rule every other screen id answers to. A
  // floor entry the grammar refuses can never match a screen this engine scans, so it would sit in
  // the floor accepting nothing while reading as accepted debt.
  assertIdField(origin.source, fieldOf(at, 'screenId'), screenId);
  if (typeof layer !== 'string') refuse(origin, fieldOf(at, 'layer'), 'must be a string');
  if (typeof rule !== 'string') refuse(origin, fieldOf(at, 'rule'), 'must be a string');
  if (elementKey !== null && typeof elementKey !== 'string') {
    refuse(origin, fieldOf(at, 'elementKey'), 'must be a string or null');
  }
  if (identityBasis !== 'name' && identityBasis !== 'structural' && identityBasis !== 'count' && identityBasis !== 'row') {
    refuse(origin, fieldOf(at, 'identityBasis'), 'must be name, structural, count, or row');
  }
  // A row entry is keyed by its row. One with no key would match nothing and could never gate.
  if (identityBasis === 'row' && elementKey === null) {
    refuse(origin, fieldOf(at, 'elementKey'), 'must be a string for a row entry');
  }
  // isSafeInteger, not isInteger: a value past 2^53 has already lost precision in the JSON parse
  // (9007199254740993 becomes ...992), so accepting it would compare the gate against a tally that
  // does not match what the file says. Reject anything that cannot be represented faithfully.
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    refuse(origin, fieldOf(at, 'count'), 'must be a non-negative safe integer');
  }

  // When this debt must be fixed, from `usabl baseline --due`. Compared with the run's clock as
  // text, as a waiver's expiry is, which is a time comparison only in this exact format.
  const due = value['due'];
  if (due !== undefined && (typeof due !== 'string' || !isIso8601Utc(due))) {
    refuse(origin, fieldOf(at, 'due'), 'must be an ISO-8601 UTC timestamp (YYYY-MM-DDTHH:mm:ss.sssZ)');
  }

  // An entry without a due date keeps the shape it always had.
  return due === undefined
    ? { screenId, layer, rule, elementKey, identityBasis, count }
    : { screenId, layer, rule, elementKey, identityBasis, count, due };
}

function isIso8601Utc(value: string): boolean {
  try {
    assertIso8601Utc(value, 'due');
    return true;
  } catch {
    return false;
  }
}

export function parseEvidenceFloor(value: unknown, origin: FloorOrigin = FLOOR_FILE): EvidenceFloor {
  if (!isRecord(value)) {
    refuse(origin, origin.path, 'must be an object');
  }
  const version = value['version'];
  if (version !== 1 && version !== 2 && version !== 3) {
    refuse(origin, fieldOf(origin.path, 'version'), 'must be 1, 2, or 3');
  }
  const entriesField = fieldOf(origin.path, 'entries');
  const entriesRaw = value['entries'];
  if (!Array.isArray(entriesRaw)) {
    refuse(origin, entriesField, 'must be an array');
  }
  const scope = value['scope'];
  if (scope !== undefined && scope !== 'partial') {
    refuse(origin, fieldOf(origin.path, 'scope'), "must be 'partial' when present");
  }
  const entries = entriesRaw.map((entry, index) => parseFloorEntry(entry, origin, `${entriesField}[${index}]`));
  // Row keys first exist in version 3. A row entry in an older floor was not written by any
  // baseline, and the gate would compare it with the old keys, where it can never match.
  const rowIndex = entries.findIndex((entry) => entry.identityBasis === 'row');
  if (version < 3 && rowIndex !== -1) {
    refuse(
      origin,
      `${entriesField}[${rowIndex}]`,
      `is a row entry, and a version ${version} floor cannot hold one: row keys need version 3. ` +
        'Run "usabl baseline" to write the floor again.',
    );
  }
  // The gate indexes the floor by screen|rule|elementKey (no layer). Two entries that share that
  // key would last-win, so a hand-edited or corrupt floor could drop debt, and which entry won
  // would decide the verdict. Fail closed so a quiet verdict cannot rest on an ambiguous floor.
  // Use the shared identityKey so this check keys the floor exactly as the gate does. The two
  // entries are named by position, never by key, because the key carries page-derived text.
  const firstIndexByIdentity = new Map<string, number>();
  entries.forEach((entry, index) => {
    const key = identityKey(entry);
    const firstIndex = firstIndexByIdentity.get(key);
    if (firstIndex !== undefined) {
      refuse(
        origin,
        `${entriesField}[${index}]`,
        `has a duplicate identity: it has the same screenId, rule, and elementKey as ${entriesField}[${firstIndex}]. ` +
          'The floor is keyed by that identity, so one entry would silently replace the other. ' +
          'Merge the two entries into one, or run "usabl baseline" to write the floor again.',
      );
    }
    firstIndexByIdentity.set(key, index);
  });
  // Every count is a safe integer, but a sum of them need not be. Past Number.MAX_SAFE_INTEGER a
  // total depends on the order the counts are added in, so a summary or a notice could change with
  // the order of the file. Refuse such a floor. The message names the field and never the values.
  let total = 0;
  for (const entry of entries) {
    total += entry.count;
    if (total > Number.MAX_SAFE_INTEGER) {
      refuse(
        origin,
        entriesField,
        'records more accessibility barriers in total than usabl can count exactly. ' +
          'Lower the counts, or regenerate the floor with usabl baseline.',
      );
    }
  }
  // The version is carried through, not normalized. Readers need it to know whether the
  // per-entry counts are observed debt (version 2 and 3) or a placeholder 1 (version 1), and
  // whether controls in table rows are keyed per row (version 3).
  // Scope is optional. Absent means a complete whole-application floor, so it is left off the
  // parsed object rather than defaulted, and no consumer changes behavior on it.
  return scope === undefined ? { version, entries } : { version, scope, entries };
}
