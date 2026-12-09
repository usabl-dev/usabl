/**
 * Evidence floor drafting for the explicit `usabl baseline` command.
 * This unit writes a deterministic floor draft from two gated Results and returns.
 * It must never mint a verdict, write waivers, or re-consume newly written floor bytes in the same process.
 *
 * It scans the application twice and records only the barriers both scans found. A barrier one
 * scan saw and the other did not is not stable debt: a table showed a row that later went away, or
 * a tooltip the scanner opened was still fading out. Recording it would leave headroom on every
 * run without it, and headroom is where a new barrier can hide. It is listed instead, by screen
 * and rule, never by element key, because a key can carry page text.
 */
import type { CoverageGap, Deps, EvidenceFloor, FloorEntry, Finding, Result, UsablConfig } from '../contracts/index.js';
import { buildFindings, TRUNCATED_WALK_RULE } from '../gate/index.js';
import { coverageIncomplete, notEvaluatedCounts } from '../coverage/completeness.js';
import { parseDocsManifest } from '../coverage/docs-manifest.js';
import { credentialKeyWords, ELEMENT_KEY_RULE, SCREEN_ID_KEY_RULE } from '../primitives/credential-query.js';
import { computeIdentity, FLOOR_VERSION, identityKey, identitySchemeFor } from '../primitives/identity.js';
import { sortBy } from '../primitives/sortKey.js';
import { runWithFloorGaps } from '../run.js';
import { EVIDENCE_FLOOR_PATH, parseEvidenceFloor } from '../evidence/floor.js';
import { groupByScreen, isUnconfirmedAbsence, keptUnconfirmedLines, observeFloor } from '../floor/unconfirmed.js';
import { boundField } from '../output/bounded-text.js';
import { scrubOutboundData, scrubString } from '../surfaces/scrub.js';
import { checkGuard } from '../trust/guard.js';

// Re-exported for the commands that already import it from here. It is defined with the parser.
export { EVIDENCE_FLOOR_PATH };

export interface BaselineFs {
  writeFile(path: string, contents: string): Promise<void>;
}

export interface BaselineOutcome {
  // Exit 3 is not_covered: the run reported coverage gaps and the operator did not ask for a
  // partial floor, or asked for one but nothing was cleanly scanned. This matches how the check
  // path treats incomplete coverage through decideAccessibilityVerdict.
  exitCode: 0 | 2 | 3 | 4;
  wrote: boolean;
  message: string;
  entryCount: number;
}

function findingKey(entry: FloorEntry): string {
  return `${entry.screenId}|${entry.layer}|${entry.rule}|${entry.elementKey ?? 'count'}`;
}

function countDeterministicDrafts(result: Result): Map<string, number> {
  const counts = new Map<string, number>();
  for (const screen of result.screens) {
    for (const draft of screen.drafts) {
      if (draft.evidenceClass !== 'deterministic') {
        continue;
      }
      // The floor is written with the current keys, whatever keys the committed floor used.
      const identity = computeIdentity(draft);
      const key = identityKey({
        screenId: draft.screenId,
        rule: draft.rule,
        elementKey: identity.elementKey,
      });
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

function toFloorEntry(finding: Finding, deterministicDraftCounts: Map<string, number>): FloorEntry {
  // Every basis can collapse several drafts onto one identity, not just the count basis.
  // Two dialogs at the same neutralized path share a structural key; two controls with the
  // same accessible name share a name key. Recording the observed count for all of them is
  // what lets the gate tell one accepted barrier from three.
  const count = deterministicDraftCounts.get(identityKey(finding)) ?? 0;
  return {
    screenId: finding.screenId,
    layer: finding.layer,
    rule: finding.rule,
    elementKey: finding.elementKey,
    identityBasis: finding.identityBasis,
    count,
  };
}

/**
 * The deterministic findings of one run, keyed the way a new floor is written.
 *
 * The Result's own findings were keyed against the committed floor, and a floor from before row
 * keys is compared with its old keys. A new floor must not inherit those, so the run's drafts are
 * keyed again here through the gate's own differential against an empty current-version floor.
 * That reuses the gate's dedup and its choice of which draft represents an identity, so the floor
 * names the same layer the gate will show.
 */
function currentFindings(result: Result): Finding[] {
  return buildFindings({
    coverage: result.coverage,
    guardDivergedPaths: [],
    drafts: result.screens.flatMap((screen) => screen.drafts),
    floor: { version: FLOOR_VERSION, entries: [] },
    waivers: [],
    now: '1970-01-01T00:00:00.000Z',
    cleanlyScannedScreens: new Set(),
  }).filter((finding) => finding.evidenceClass === 'deterministic');
}

/** One run's observed floor entries, by identity. */
function observedEntries(result: Result): Map<string, FloorEntry> {
  const counts = countDeterministicDrafts(result);
  const entries = new Map<string, FloorEntry>();
  for (const finding of currentFindings(result)) {
    // A cut short walk is a coverage gap, never debt, so no floor records one, even when a
    // provider written outside this repository still reports it as a draft.
    if (finding.rule === TRUNCATED_WALK_RULE) continue;
    entries.set(identityKey(finding), toFloorEntry(finding, counts));
  }
  return entries;
}

/** Barriers one scan found and the other did not, counted by screen and rule. */
interface IntermittentGroup {
  screenId: string;
  rule: string;
  count: number;
}

interface StableFloor {
  entries: FloorEntry[];
  intermittent: IntermittentGroup[];
}

/**
 * What both scans found, and what only one did.
 *
 * An identity both scans found is recorded at the smaller of its two counts, because that is how
 * many barriers both scans saw there. The rest of its count, and every identity only one scan found,
 * is intermittent. The entry is copied from the first scan; the second can only differ in which
 * layer represents the identity, which is not part of the identity.
 */
function stableFloor(
  first: Result,
  second: Result,
  keep: (screenId: string) => boolean,
  carried: ReadonlySet<string> = new Set(),
): StableFloor {
  const a = observedEntries(first);
  const b = observedEntries(second);
  const entries: FloorEntry[] = [];
  const intermittent = new Map<string, IntermittentGroup>();
  const addIntermittent = (entry: FloorEntry, count: number): void => {
    if (count <= 0) return;
    const key = JSON.stringify([entry.screenId, entry.rule]);
    const group = intermittent.get(key) ?? { screenId: entry.screenId, rule: entry.rule, count: 0 };
    group.count += count;
    intermittent.set(key, group);
  };

  for (const key of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const inFirst = a.get(key);
    const inSecond = b.get(key);
    const entry = inFirst ?? inSecond!;
    if (!keep(entry.screenId)) continue;
    // An identity carried from the floor being replaced keeps its recorded entry. It is neither
    // recorded again nor listed as intermittent.
    if (carried.has(key)) continue;
    const firstCount = inFirst?.count ?? 0;
    const secondCount = inSecond?.count ?? 0;
    const both = Math.min(firstCount, secondCount);
    if (inFirst !== undefined && inSecond !== undefined && both > 0) {
      entries.push({ ...inFirst, count: both });
    }
    addIntermittent(entry, Math.max(firstCount, secondCount) - both);
  }

  return {
    entries: sortBy(entries, findingKey),
    intermittent: sortBy([...intermittent.values()], (group) => JSON.stringify([group.screenId, group.rule])),
  };
}

/**
 * The floor this baseline would replace, read from the working tree, as prune reads it, because
 * that is the file this command overwrites.
 *
 * Missing or empty means there is nothing to carry. A file that exists and does not parse is a
 * refusal, never an empty floor: a merge conflict, a duplicate identity, or a hand edit gone wrong
 * would otherwise be replaced, and the debt it records, including barriers this run did not see,
 * would be lost without a word. The reason names what is wrong in usabl's own words and never
 * quotes the file, because a parse error can repeat its content and an identity carries page text.
 */
type PreviousFloor = { kind: 'none' } | { kind: 'floor'; floor: EvidenceFloor } | { kind: 'unreadable'; reason: string };

async function readPreviousFloor(deps: Deps): Promise<PreviousFloor> {
  const raw = await deps.fs.readFile(EVIDENCE_FLOOR_PATH);
  if (raw === null || raw.trim().length === 0) return { kind: 'none' };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: 'unreadable', reason: 'it is not valid JSON, which is what an unresolved merge conflict leaves behind' };
  }
  try {
    return { kind: 'floor', floor: parseEvidenceFloor(value) };
  } catch {
    return {
      kind: 'unreadable',
      reason: 'it is not a valid evidence floor: an entry is malformed, two entries share one identity, or the counts are out of range',
    };
  }
}

function formatUnreadableFloorRefusal(reason: string): string {
  return [
    `refused: ${EVIDENCE_FLOOR_PATH} exists but cannot be read, because ${reason}.`,
    'baseline would replace it and lose the debt it records, so no floor was written.',
    `fix it or delete it first, then re-run usabl baseline.`,
  ].join('\n');
}

/**
 * The entries of the floor being replaced that this run did not see on a screen it cannot show
 * rendered, by the rule the gate and prune read. The new floor keeps them at their recorded count.
 *
 * A baseline writes what the run saw, and the run did not see these go away: a screen whose
 * content failed to mount shows every barrier in that content as absent. Dropping them would turn
 * a rendering failure into a silent pay-down in the committed floor.
 */
function unconfirmedCarry(previous: PreviousFloor, scans: readonly Result[]): FloorEntry[] {
  if (previous.kind !== 'floor') return [];
  // Absence is read with the keys the floor was written with, as the gate and prune read it. A
  // version 2 floor collapsed a control repeated in every table row onto one entry, and counting
  // rows apart would read that entry as absent while its barriers are still on the page.
  const scheme = identitySchemeFor(previous.floor);
  const seen = scans.map((scan) => observeFloor(scan.screens, scheme));
  // Either scan is enough: a scan that could not show the part of the page rendered did not see
  // the barrier go away, whatever the other scan saw. An entry for a cut short walk is never
  // carried: the gate reads it as a gap, and this command is the one that removes it.
  return previous.floor.entries.filter(
    (entry) => entry.rule !== TRUNCATED_WALK_RULE && seen.some((observation) => isUnconfirmedAbsence(entry, observation)),
  );
}

/**
 * Carried entries a version 2 floor cannot hold honestly. A version 1 name or structural entry
 * records a placeholder count of 1 rather than the barriers observed, and this run did not see
 * those barriers, so it has no real count to give them. Writing the placeholder into a version 2
 * floor would present it as measured, and the gate would stop disclosing that it is not. A
 * count-basis entry always carried a real count, so it is not one of these.
 */
function placeholderCarry(previous: PreviousFloor, carried: FloorEntry[]): FloorEntry[] {
  if (previous.kind !== 'floor' || previous.floor.version !== 1) return [];
  return carried.filter((entry) => entry.identityBasis !== 'count');
}

// What a refusal prints in place of a rule id it does not show, and the one line that says why.
const HIDDEN_RULE_ID = 'a rule id that is not shown';
const HIDDEN_RULE_ID_REASON =
  `${HIDDEN_RULE_ID}: it has characters a rule id does not use, such as URL parameter marks, ` +
  'a credential-like word, or more than 120 characters, so it could hold a value.';
const MAX_SHOWN_RULE_ID = 120;
// Letters and digits, with -, _, ., / or : between them.
const RULE_ID_SHAPE = /^[A-Za-z0-9]+(?:[-_./:]+[A-Za-z0-9]+)*$/;

/**
 * The rule id as every refusal in this file prints it, or null when it is not shown. A rule id comes
 * from the committed floor, so a floor edited by hand or written by another engine can put a token
 * there. It is shown only when it has the shape of a rule id and the credential key check finds no
 * credential-like word in it. Each part between `/` and `:` is read as a URL parameter name, so
 * `api_key/SECRETVALUE` reads as the name `api_key` and is not shown.
 */
function shownRuleId(rule: string): string | null {
  if (rule.length > MAX_SHOWN_RULE_ID || !RULE_ID_SHAPE.test(rule)) return null;
  const asParameterNames = `?${rule.split(/[/:]/).join('&')}`;
  if (credentialKeyWords(asParameterNames, SCREEN_ID_KEY_RULE).length > 0) return null;
  return scrubString(rule);
}

/**
 * The lines of an older floor refusal: each screen without its URL parameters, its rules, and how
 * many entries it holds. These refusals run before the credential key check, so a screen id here can
 * still hold a token. Screen ids that differ only in their parameters share one line, which says how
 * many ids it stands for, so the person still knows how many screens to look at. Rules are grouped
 * by their real id, and those that are not shown are counted.
 */
function unseenOldEntryLines(entries: FloorEntry[]): string[] {
  const byShown = new Map<string, { ids: Set<string>; rules: Set<string>; entries: number }>();
  for (const entry of entries) {
    const shown = screenWithoutParameters(entry.screenId);
    const line = byShown.get(shown) ?? { ids: new Set<string>(), rules: new Set<string>(), entries: 0 };
    line.ids.add(entry.screenId);
    line.rules.add(entry.rule);
    line.entries += 1;
    byShown.set(shown, line);
  }
  let anyHidden = false;
  const lines = [...byShown.keys()].sort().map((shown) => {
    const line = byShown.get(shown)!;
    const screen = shown.length > 0 ? scrubString(shown) : '(the id starts with a URL parameter)';
    const ids = line.ids.size > 1 ? `, ${line.ids.size} screen ids that differ only in their URL parameters` : '';
    const rules = [...line.rules].sort().map(shownRuleId);
    const printed = rules.filter((rule): rule is string => rule !== null);
    const hidden = rules.length - printed.length;
    if (hidden > 0) anyHidden = true;
    const names = hidden === 0 ? printed : [...printed, hidden === 1 ? HIDDEN_RULE_ID : `${hidden} rule ids that are not shown`];
    return `  - screen ${screen}${ids} (${names.join(', ')}): ${line.entries} entr${line.entries === 1 ? 'y' : 'ies'}`;
  });
  return [
    'each screen is shown without its URL parameters, so no parameter value is printed. It is the start of a screen id in usabl.config.json:',
    ...lines,
    ...(anyHidden ? [HIDDEN_RULE_ID_REASON] : []),
  ];
}

function formatPlaceholderRefusal(entries: FloorEntry[]): string {
  return [
    'refused: no baseline floor was written.',
    `${EVIDENCE_FLOOR_PATH} is version 1, and this run did not see these entries on screens it scanned cleanly, with nothing to show that part of the page rendered.`,
    ...unseenOldEntryLines(entries),
    'a version 1 name or structural entry records a placeholder count of 1, and a run that did not see these barriers cannot give them real counts.',
    'either declare a reachedWhen signal for those screens and re-run usabl baseline,',
    'or remove them on purpose with usabl floor prune --unconfirmed and then run usabl baseline.',
  ].join('\n');
}

/**
 * Where a credential-like URL parameter name sits, as the refusal names it. An element key this run
 * recorded and one carried from the existing floor need different advice: a change to the page
 * clears the first, and does nothing for the second, because this run did not see that element.
 */
type CredentialKeyPlace = 'screenId' | 'recordedElementKey' | 'carriedElementKey';

interface CredentialKeyFound {
  place: CredentialKeyPlace;
  screen: string;
  rule: string;
  words: Set<string>;
}

// The screen as the refusal prints it. Everything from the first mark that can start a URL
// parameter, or from an escape that can hide one, is removed, so no parameter reaches the message
// in any form.
const PARAMETER_START = /[?#;&=%\\]/;

function screenWithoutParameters(screenId: string): string {
  const at = screenId.search(PARAMETER_START);
  return at < 0 ? screenId : screenId.slice(0, at);
}

/**
 * Every identity field in the floor about to be written that holds a URL parameter whose name looks
 * like a credential. Screen ids and element keys keep URL queries so floor keys match byte for byte,
 * and a floor is a committed file, so baseline does not write one that may hold a token. An element
 * key starts with its screen id, which is checked on its own, so only the rest of the key is read.
 * Only the matched words of the rule are kept, never the key or its value.
 */
function credentialKeysIn(entries: readonly FloorEntry[], carriedKeys: ReadonlySet<string>): CredentialKeyFound[] {
  const found = new Map<string, CredentialKeyFound>();
  const add = (place: CredentialKeyPlace, screen: string, rule: string, words: string[]): void => {
    if (words.length === 0) return;
    const id = JSON.stringify([place, screen, rule]);
    const item = found.get(id) ?? { place, screen, rule, words: new Set<string>() };
    for (const word of words) item.words.add(word);
    found.set(id, item);
  };
  for (const entry of entries) {
    const screen = screenWithoutParameters(entry.screenId);
    add('screenId', screen, '', credentialKeyWords(entry.screenId, SCREEN_ID_KEY_RULE));
    if (entry.elementKey === null) continue;
    const prefix = `${entry.screenId}|${entry.rule}|`;
    const rest = entry.elementKey.startsWith(prefix) ? entry.elementKey.slice(prefix.length) : entry.elementKey;
    const place = carriedKeys.has(identityKey(entry)) ? 'carriedElementKey' : 'recordedElementKey';
    add(place, screen, entry.rule, credentialKeyWords(rest, ELEMENT_KEY_RULE));
  }
  return sortBy([...found.values()], (item) => JSON.stringify([item.place, item.screen, item.rule]));
}

function formatCredentialKeyRefusal(found: CredentialKeyFound[]): string {
  let anyHidden = false;
  // Items are grouped by the real rule id, so two rule ids that are not shown print two lines.
  const lines = found.map((item) => {
    const screen = item.screen.length > 0 ? scrubString(item.screen) : '(the id starts with a URL parameter)';
    const words = [...item.words].sort().map((word) => `"${word}"`).join(', ');
    if (item.place === 'screenId') return `  - screenId of screen ${screen}: ${words}`;
    const source = item.place === 'carriedElementKey' ? 'carried from the existing floor' : 'recorded by this run';
    const rule = shownRuleId(item.rule);
    if (rule === null) anyHidden = true;
    return `  - elementKey on screen ${screen}, ${rule === null ? HIDDEN_RULE_ID : `rule ${rule}`}, ${source}: ${words}`;
  });
  const places = new Set(found.map((item) => item.place));
  return [
    'refused: no baseline floor was written.',
    `the floor would record an identity with a URL parameter whose name looks like a credential, and ${EVIDENCE_FLOOR_PATH} is committed.`,
    'each line names the field, the screen without its URL parameters, and the words that matched. No value is printed:',
    ...lines,
    ...(anyHidden ? [HIDDEN_RULE_ID_REASON] : []),
    ...(places.has('screenId')
      ? [
          'for a screenId: give the screen an id with no URL parameters in usabl.config.json. If its URL needs a token,',
          'remove it and reach the screen with a storage state (USABL_STORAGE_STATE) instead.',
          `if ${EVIDENCE_FLOOR_PATH} has entries under the old id, in the same change`,
          'replace the old id with the new one everywhere in that file, so those entries keep their debt.',
          'renaming the id only in usabl.config.json drops the entries this run cannot confirm were fixed.',
        ]
      : []),
    ...(places.has('recordedElementKey')
      ? [
          'for an elementKey recorded by this run: the element is keyed by a URL in its markup.',
          'Fix that accessibility barrier, or give the element an accessible name or an id, so its key no longer',
          'holds the URL. If the URL carries a credential, stop the page from writing it into the markup.',
        ]
      : []),
    ...(places.has('carriedElementKey')
      ? [
          'for an elementKey carried from the existing floor: this run did not see that element, so a change to the',
          'page does not clear it. Either declare a reachedWhen signal for that screen, so the scan shows the screen',
          'rendered: an accessibility barrier that is gone is then dropped as fixed, and one still there is recorded',
          'by this run, so its markup must change. Or, on that screen and rule, find the entry whose elementKey holds',
          `that word and delete that one entry from ${EVIDENCE_FLOOR_PATH} by hand. The floor then accepts less,`,
          'so the gate is stricter, and no other entry changes. The floor is a guarded file, so a code owner reviews that change.',
        ]
      : []),
    'commit any change to usabl.config.json first, because baseline refuses while other guarded files are changed.',
    'then run usabl baseline again. A credential already committed to a file stays in the git history, so revoke it.',
  ].join('\n');
}

/**
 * Carried entries a version 3 floor cannot hold honestly because of their keys. A version 1 or 2
 * floor counted a control repeated in every table row as one identity, so a count, name, or
 * structural entry there can stand for accessibility barriers in table rows. A version 3 floor keys
 * each such row apart, so the same entry there accepts only accessibility barriers outside table
 * rows. This run did not see them, so it cannot tell how many were in rows. Carried as written, the
 * entry would accept that many accessibility barriers outside table rows, which nobody recorded. A version 3 floor already keys rows apart,
 * so its entries carry as they are.
 */
function legacyKeyCarry(previous: PreviousFloor, carried: FloorEntry[]): FloorEntry[] {
  if (previous.kind !== 'floor' || identitySchemeFor(previous.floor) !== 'legacy') return [];
  return carried;
}

function formatLegacyKeyRefusal(version: number, entries: FloorEntry[]): string {
  return [
    'refused: no baseline floor was written.',
    `${EVIDENCE_FLOOR_PATH} is version ${version}, and this run did not see these entries on screens it scanned cleanly, with nothing to show that part of the page rendered.`,
    ...unseenOldEntryLines(entries),
    `a version ${version} entry counts a control in every table row as one identity, so this run cannot tell how many of its accessibility barriers were in table rows.`,
    'carried into a version 3 floor, it would accept that many accessibility barriers outside table rows, which nobody recorded.',
    'either declare a reachedWhen signal for those screens, so the scan shows the screen rendered, and re-run usabl baseline,',
    'or remove them on purpose with usabl floor prune --unconfirmed and then run usabl baseline.',
  ].join('\n');
}

// The screen ids that were scanned and reported no gap of their own. This is the same notion the
// gate and floor prune use for cleanlyScannedScreens: scanned and no gap.
function cleanlyScannedScreenIds(result: Result): Set<string> {
  return new Set(
    result.screens.filter((screen) => screen.gaps.length === 0).map((screen) => screen.screenId),
  );
}

function intermittentTotal(groups: IntermittentGroup[]): number {
  return groups.reduce((sum, group) => sum + group.count, 0);
}

/**
 * The stability lines of a baseline report. Screen ids come from the operator's config and rules
 * from usabl, but both are scrubbed anyway, as every line here is. No element key is printed:
 * a key can carry page text, and a screen and rule are enough to find the barrier with usabl check.
 */
function formatStability(groups: IntermittentGroup[]): string[] {
  if (groups.length === 0) {
    return ['scanned twice: both scans found the same barriers.'];
  }
  const total = intermittentTotal(groups);
  return [
    `scanned twice: ${total} barrier${total === 1 ? '' : 's'} came and went between the two scans (intermittent) and ${total === 1 ? 'was' : 'were'} not recorded:`,
    ...groups.map((group) => `  - screen ${scrubString(group.screenId)}, rule ${scrubString(group.rule)}: ${group.count}`),
    'an intermittent barrier is not on the floor, so it blocks as new on any later run where it appears.',
    'to handle one: fix it (a control repeated in every table row is usually one fix);',
    'or check the screen against fixed data, so it shows the same rows on every run;',
    'or, when the page changes on its own, waive the rule on that screen with an expiry in a reviewed commit.',
    'then run baseline again.',
  ];
}

function formatDirtyGuardedPaths(paths: string[]): string {
  const lines = [
    `refused: guarded paths other than ${EVIDENCE_FLOOR_PATH} are dirty`,
    ...paths.map((path) => `  - ${scrubString(path)}`),
    'a floor draft is reviewed on its own, so other policy changes must be committed first.',
    'review those files, commit or revert them, then run usabl baseline again.',
  ];
  return lines.join('\n');
}

function entriesWord(count: number): string {
  return `${count} floor entr${count === 1 ? 'y' : 'ies'}`;
}

function formatSuccessReport(entryCount: number, intermittent: IntermittentGroup[], carried: FloorEntry[]): string {
  return [
    `wrote ${entriesWord(entryCount)} to ${EVIDENCE_FLOOR_PATH}.`,
    'draft only: review and merge this working-tree diff.',
    // "extra findings" would promise more than the floor can deliver. What gates is a finding at
    // an identity the floor does not hold, or a count above what it recorded there.
    'after merge, matching findings carry; a new identity, or more barriers at a recorded one, gates.',
    ...formatStability(intermittent),
    ...keptUnconfirmedLines(groupByScreen(carried)),
  ].join('\n');
}

/**
 * Each file the scans could not place on a screen, by repository path, with the planner's reason,
 * which says why and how to fix it. A baseline scans every UI file, so this is where a shared file
 * that no route mapping reaches, such as a layout every route imports, first shows up. Sorted, so
 * the output never changes between runs, and bounded, so hundreds of files with one shared cause
 * do not bury the rest of the report. No page text is involved, but the path and the reason both
 * come from the source tree, which can hold credential-shaped text or a forged frame marker, so
 * every line is scrubbed.
 */
function unplacedFileLines(coverages: ReadonlyArray<Result['coverage']>): string[] {
  const byRef = new Map<string, string>();
  for (const coverage of coverages) {
    for (const gap of coverage.gaps) {
      if (gap.state === 'unresolved' && !byRef.has(gap.ref)) {
        byRef.set(gap.ref, gap.reason);
      }
    }
  }
  if (byRef.size === 0) {
    return [];
  }
  const refs = [...byRef.keys()].sort();
  const hidden = refs.length - MAX_LISTED_GAPS;
  return [
    `files usabl could not place on any screen: ${refs.length}`,
    ...refs.slice(0, MAX_LISTED_GAPS).map((ref) => `  - ${scrubString(ref)}: ${scrubString(byRef.get(ref) ?? '')}`),
    ...(hidden > 0
      ? [`  ${hidden} more files not shown. Place the files above, then run usabl baseline again to list the rest.`]
      : []),
  ];
}

// List at most this many coverage gaps, then count the rest.
const MAX_LISTED_GAPS = 20;

function coverageGapLines(gaps: readonly CoverageGap[]): string[] {
  if (gaps.length === 0) return [];
  const lines = ['Coverage gaps:'];
  for (const gap of gaps.slice(0, MAX_LISTED_GAPS)) {
    const ref = boundField(scrubOutboundData(gap.ref), 'gapRef');
    const reason = boundField(scrubOutboundData(gap.reason), 'gapReason');
    lines.push(`  - ${ref}: ${reason}`);
  }
  const hidden = gaps.length - MAX_LISTED_GAPS;
  if (hidden > 0) lines.push(`  ${hidden} more coverage gap${hidden === 1 ? '' : 's'} not shown.`);
  return lines;
}

function incompleteGapLines(coverages: ReadonlyArray<Result['coverage']>): string[] {
  const gaps = new Map<string, CoverageGap>();
  for (const coverage of coverages) {
    for (const gap of coverage.gaps) {
      // Unplaced files have their own list. Two scans can report the same screen and reason.
      if (gap.state !== 'unresolved') gaps.set(JSON.stringify([gap.ref, gap.reason]), gap);
    }
  }
  return [...unplacedFileLines(coverages), ...coverageGapLines([...gaps.values()])];
}

// The default refusal when coverage is incomplete. A floor is an acceptance of existing debt, so a
// run that admits it did not see everything must not mint one. Name the numbers and the two ways
// out: fix coverage, or ask for a partial floor over only the cleanly scanned screens.
function formatCoverageRefusal(coverage: Result['coverage']): string {
  const { unresolvedFiles, gaps } = notEvaluatedCounts(coverage);
  return [
    'refused: coverage gaps remain, so no baseline floor was written.',
    `  gaps: ${gaps}, unresolved files: ${unresolvedFiles}.`,
    ...incompleteGapLines([coverage]),
    'a floor accepts existing debt, so it must come from a run that saw the whole application.',
    'fix coverage first (session, auth, URL, or file mapping), then re-run baseline.',
    `or re-run with --partial to floor only the cleanly scanned screens.`,
  ].join('\n');
}

// The refusal when --partial was asked for but no screen was cleanly scanned. Writing an empty
// floor would look like a real acceptance of an empty debt set, so refuse instead.
function formatNothingCleanRefusal(coverages: ReadonlyArray<Result['coverage']>): string {
  return [
    'refused: --partial was requested but nothing was cleanly scanned.',
    'every screen reported a coverage gap, so there is no clean screen to floor.',
    ...incompleteGapLines(coverages),
    'fix coverage first (session, auth, or URL), then re-run baseline.',
  ].join('\n');
}

// The report for a partial floor. It says the scope is limited, lists the screens it covered, and
// lists the screens it skipped because they had gaps, so a reader knows exactly what was accepted.
function formatPartialReport(
  entryCount: number,
  coveredScreens: string[],
  skippedScreens: string[],
  intermittent: IntermittentGroup[],
  carried: FloorEntry[],
  unplaced: string[],
): string {
  const lines = [
    `wrote ${entriesWord(entryCount)} to ${EVIDENCE_FLOOR_PATH} as a partial baseline.`,
    'draft only: review and merge this working-tree diff.',
    // Same correction as the full report: "extra findings" promises more than the floor delivers.
    'after merge, matching findings carry; a new identity, or more barriers at a recorded one, gates.',
    `covered ${coveredScreens.length} cleanly scanned screen${coveredScreens.length === 1 ? '' : 's'}: ${coveredScreens.join(', ')}.`,
  ];
  if (skippedScreens.length > 0) {
    lines.push(
      `skipped ${skippedScreens.length} screen${skippedScreens.length === 1 ? '' : 's'} with coverage gaps: ${skippedScreens.join(', ')}.`,
    );
  }
  // A file no screen renders, as far as usabl can tell, is not in this floor at all.
  lines.push(...unplaced);
  lines.push(...formatStability(intermittent));
  lines.push(...keptUnconfirmedLines(groupByScreen(carried)));
  return lines.join('\n');
}

/**
 * The run's coverage without the gaps that come from comparing it with the committed floor.
 *
 * The gate raises a gap when the committed floor is too old to compare: a version 1 floor with
 * placeholder counts, or a version 1 or 2 floor that predates row keys. Those gaps say "regenerate
 * the floor", and this command is the one that does it, so they must not stop it. The gate hands
 * them over as a list of its own, and exactly those objects are dropped. A gap is never dropped for
 * its ref or its reason: a check runner can return a gap whose ref is the floor file name. Every
 * other gap is a measurement gap, and a baseline still refuses on it, because a floor accepts debt
 * only from a run that saw the whole application.
 */
function measuredCoverage(coverage: Result['coverage'], floorGaps: readonly CoverageGap[]): Result['coverage'] {
  const gateRaised = new Set(floorGaps);
  return { ...coverage, gaps: coverage.gaps.filter((gap) => !gateRaised.has(gap)) };
}

/**
 * Why a run cannot be part of a baseline, or null when it can. A run with no verdict is not
 * evidence of clean debt, and exit 4 covers both a crash and a run that never saw the
 * application, so the run's own summary says which.
 */
function refusedRun(result: Result): BaselineOutcome | null {
  if (result.exitCode === 4) {
    const lines = [`refused: ${boundField(scrubOutboundData(result.summary), 'summary')}`];
    lines.push(...coverageGapLines(result.coverage.gaps));
    lines.push('No baseline floor was written.');
    return {
      exitCode: 4,
      wrote: false,
      message: lines.join('\n'),
      entryCount: 0,
    };
  }
  if (result.coverage.nothingToCheck) {
    return {
      exitCode: 2,
      wrote: false,
      message: [
        'refused: no UI files matched uiFileGlobs for baseline.',
        'set uiFileGlobs in usabl.config.json, or in the file --config names, to match your UI source files, such as',
        'src/**/*.tsx, then run usabl baseline again.',
      ].join('\n'),
      entryCount: 0,
    };
  }
  return null;
}

/**
 * Every app file under uiFileGlobs and every docs page source in the manifest, sorted, so a run
 * over them scans every screen and every docs page. uiFileGlobs never matches docs sources, so
 * without the manifest a docs page is never scanned. Baseline and floor prune both read the floor
 * for the whole application, so both scan with this.
 */
export async function everyScannableFile(deps: Deps, config: UsablConfig): Promise<string[]> {
  const appFiles = await deps.fs.glob(config.uiFileGlobs);
  const docsManifest = await parseDocsManifest(deps.fs);
  const docsSourceFiles =
    docsManifest === null ? [] : docsManifest.pages.flatMap((page) => page.sources);
  return [...new Set([...appFiles, ...docsSourceFiles])].sort();
}

/**
 * The refusal for a floor that would record a credential-like URL parameter name, or null. Exit 2,
 * as for the other refusals the operator clears by changing an input. The whole floor is refused,
 * so nothing is written. The gate still reads an existing floor that holds such a name, so a floor
 * that already holds one blocks every later baseline until that entry is removed or renamed.
 */
function credentialKeyRefusal(floor: EvidenceFloor, carriedKeys: ReadonlySet<string>): BaselineOutcome | null {
  const found = credentialKeysIn(floor.entries, carriedKeys);
  if (found.length === 0) return null;
  return { exitCode: 2, wrote: false, message: formatCredentialKeyRefusal(found), entryCount: 0 };
}

/**
 * The due dates of the entries this baseline writes from its scans. With --due, each one gets that
 * date: the person accepting the debt says when it must be fixed. Without it, an entry keeps the
 * due date its identity had on the floor being replaced, so a plain re-baseline never drops a
 * deadline. Carried entries are copied from that floor as they are, with their own due date.
 */
function withDueDates(stable: StableFloor, previous: PreviousFloor, due: string | undefined): StableFloor {
  const before = new Map<string, string>();
  if (previous.kind === 'floor') {
    for (const entry of previous.floor.entries) if (entry.due !== undefined) before.set(identityKey(entry), entry.due);
  }
  // Entries written from scans carry no due date of their own.
  const entries = stable.entries.map((entry): FloorEntry => {
    const kept = due ?? before.get(identityKey(entry));
    return kept === undefined ? entry : { ...entry, due: kept };
  });
  return { ...stable, entries };
}

// The line a report adds when --due set the date. It says which entries got it: the ones written
// from the scans. An entry carried from the floor being replaced keeps the due date it had, because
// this baseline did not see that debt and so did not accept it again.
function dueLine(due: string | undefined, written: number, carried: number): string[] {
  if (due === undefined) return [];
  const entries = (count: number): string => `${count} entr${count === 1 ? 'y' : 'ies'}`;
  const kept =
    carried === 0
      ? ''
      : ` The ${entries(carried)} carried from the floor it replaces keep${carried === 1 ? 's' : ''} the due date ${carried === 1 ? 'it' : 'they'} had, or none.`;
  return [
    `the ${entries(written)} this baseline wrote from its scans ${written === 1 ? 'is' : 'are'} due ${due}.${kept} With the ` +
      'overdue debt policy on, a pull request that touches the screen of debt past its due date is blocked.',
  ];
}

/** Adds the carried entries to a floor, keeping its sort order. */
function floorOf(stable: StableFloor, carried: FloorEntry[], scope: 'partial' | null): EvidenceFloor {
  const entries = sortBy([...stable.entries, ...carried], findingKey);
  return scope === null ? { version: FLOOR_VERSION, entries } : { version: FLOOR_VERSION, scope, entries };
}

export async function runBaseline(
  deps: Deps,
  config: UsablConfig,
  floorFs: BaselineFs,
  // due: when the debt this baseline accepts must be fixed, as ISO-8601 UTC. See withDueDates.
  opts: { trustedRef?: string; partial?: boolean; due?: string } = {},
): Promise<BaselineOutcome> {
  const trustedRef = opts.trustedRef ?? 'HEAD';
  const dirtyGuardedPaths = await checkGuard(deps, trustedRef);
  const otherGuardedDirty = dirtyGuardedPaths.filter((path) => path !== EVIDENCE_FLOOR_PATH);
  // Baseline drafts must stay reviewable. Mixing floor updates with other guarded edits is refused.
  if (otherGuardedDirty.length > 0) {
    return {
      exitCode: 2,
      wrote: false,
      message: formatDirtyGuardedPaths(otherGuardedDirty),
      entryCount: 0,
    };
  }

  // Read before the scan, so a floor that cannot be read is refused without running the browser.
  const previous = await readPreviousFloor(deps);
  if (previous.kind === 'unreadable') {
    return { exitCode: 4, wrote: false, message: formatUnreadableFloorRefusal(previous.reason), entryCount: 0 };
  }

  // The floor must absorb docs debt too, not only app debt, so every docs page source is scanned
  // as well as every app file. Reaching this point means no guarded file other than the floor is
  // dirty, so the working-tree manifest matches the trusted one; enumerating its sources cannot
  // smuggle in attacker-chosen scan targets.
  const changedFiles = await everyScannableFile(deps, config);
  const runOptions = {
    ...(opts.trustedRef === undefined ? {} : { trustedRef: opts.trustedRef }),
    changedFiles,
  };
  // Two full scans, one after the other, on the same tree. Only what both found is recorded.
  const firstRun = await runWithFloorGaps(deps, config, runOptions);
  const first = firstRun.result;
  const firstRefusal = refusedRun(first);
  if (firstRefusal !== null) {
    return firstRefusal;
  }
  const secondRun = await runWithFloorGaps(deps, config, runOptions);
  const second = secondRun.result;
  const secondRefusal = refusedRun(second);
  if (secondRefusal !== null) {
    return secondRefusal;
  }

  // Only cleanly scanned screens can hold one, so a partial floor keeps every carried entry too.
  const carried = unconfirmedCarry(previous, [first, second]);
  const carriedKeys = new Set(carried.map((entry) => identityKey(entry)));
  // Checked before the coverage refusal, in both modes, because a version 1 floor always leaves a
  // coverage gap of its own, and this is the more specific reason and the one with a way forward.
  const placeholders = placeholderCarry(previous, carried);
  if (placeholders.length > 0) {
    return { exitCode: 3, wrote: false, message: formatPlaceholderRefusal(placeholders), entryCount: 0 };
  }
  // The same refusal, for the same reason, for any entry of an older floor: its count cannot be
  // carried into the row keys of a version 3 floor without accepting debt nobody recorded.
  const legacyKeys = legacyKeyCarry(previous, carried);
  if (legacyKeys.length > 0 && previous.kind === 'floor') {
    return { exitCode: 3, wrote: false, message: formatLegacyKeyRefusal(previous.floor.version, legacyKeys), entryCount: 0 };
  }

  // Coverage must be complete in both scans. A screen one scan could not reach is not one the
  // floor can speak for, whichever scan missed it.
  const coverages = [firstRun, secondRun].map(({ result, floorGaps }) => measuredCoverage(result.coverage, floorGaps));
  const incomplete = coverages.find(coverageIncomplete);

  // Default baseline refuses when coverage is incomplete. A floor is an acceptance of existing
  // debt, so it must not be minted from a run that admits it did not see the whole application.
  // Exit 3 is not_covered, the same channel the check path uses for incomplete coverage.
  if (incomplete !== undefined && opts.partial !== true) {
    return {
      exitCode: 3,
      wrote: false,
      message: formatCoverageRefusal(incomplete),
      entryCount: 0,
    };
  }

  // A partial baseline over incomplete runs floors only the screens both scans saw cleanly. Over
  // runs that were already complete the flag is a no-op: this branch is skipped, and the complete
  // write after it runs and omits the scope field.
  if (opts.partial === true && incomplete !== undefined) {
    // Clean in both scans. A screen with a gap in either one is skipped.
    const cleanInSecond = cleanlyScannedScreenIds(second);
    const cleanScreenIds = new Set([...cleanlyScannedScreenIds(first)].filter((id) => cleanInSecond.has(id)));
    // Nothing was cleanly scanned means there is no clean screen to floor. Refuse rather than
    // write an empty floor, which would read as a real acceptance of an empty debt set.
    if (cleanScreenIds.size === 0) {
      return {
        exitCode: 3,
        wrote: false,
        message: formatNothingCleanRefusal(coverages),
        entryCount: 0,
      };
    }
    // Keying on entry.screenId is sound only because every provider stamps a draft's screenId from
    // the scan context, never from page-derived data. If a provider ever set screenId from the page,
    // a gapped screen's finding could carry a cleanly scanned screen's id and slip into this floor.
    const stable = withDueDates(stableFloor(first, second, (screenId) => cleanScreenIds.has(screenId), carriedKeys), previous, opts.due);
    const partialFloor = floorOf(stable, carried, 'partial');
    const partialRefusal = credentialKeyRefusal(partialFloor, carriedKeys);
    if (partialRefusal !== null) return partialRefusal;
    await floorFs.writeFile(EVIDENCE_FLOOR_PATH, `${JSON.stringify(partialFloor, null, 2)}\n`);
    const coveredScreens = [...cleanScreenIds].sort();
    const skippedScreens = [...new Set([...first.screens, ...second.screens].map((screen) => screen.screenId))]
      .filter((id) => !cleanScreenIds.has(id))
      .sort();
    return {
      exitCode: 0,
      wrote: true,
      entryCount: partialFloor.entries.length,
      message: [
        formatPartialReport(
          partialFloor.entries.length,
          coveredScreens,
          skippedScreens,
          stable.intermittent,
          carried,
          unplacedFileLines([first.coverage, second.coverage]),
        ),
        ...dueLine(opts.due, stable.entries.length, carried.length),
      ].join('\n'),
    };
  }

  const stable = withDueDates(stableFloor(first, second, () => true, carriedKeys), previous, opts.due);
  const floor = floorOf(stable, carried, null);
  const refusal = credentialKeyRefusal(floor, carriedKeys);
  if (refusal !== null) return refusal;
  await floorFs.writeFile(EVIDENCE_FLOOR_PATH, `${JSON.stringify(floor, null, 2)}\n`);
  return {
    exitCode: 0,
    wrote: true,
    entryCount: floor.entries.length,
    message: [
      formatSuccessReport(floor.entries.length, stable.intermittent, carried),
      ...dueLine(opts.due, stable.entries.length, carried.length),
    ].join('\n'),
  };
}
