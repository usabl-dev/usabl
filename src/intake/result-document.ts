/**
 * Reads a Result that was composed outside this process and checks it against the Result
 * contract in src/contracts, field by field.
 *
 * `usabl comment` and `usabl enforce` read a Result from standard input. Whoever wrote that
 * document chose every value in it, so nothing in it is trusted until it has the shape the
 * contract states: every list is a list, every count is a whole number, every enum value is one of
 * its values, and every nested object has the fields it claims. A document that supplied text
 * where a count belongs used to reach the comment as that text.
 *
 * The value returned is built from the checked fields only. A field the contract does not name is
 * dropped, so no projector downstream can read it. Record keys are copied as data, so a key named
 * `__proto__` stays an own key and never changes a prototype.
 *
 * A refusal is an InputRefusedError that names the field by its path and never repeats the value
 * found there, because the value may be text written to render as a link or a mention. A record
 * key is page text too, so a bad record entry is named by its position, not its key.
 *
 * The draft and coverage readers are also exported for the gate, which checks the drafts and the
 * coverage a library caller hands it against the same contract, with its own wording.
 *
 * This unit checks shape, the drafts attached to a finding, and two verdict agreements. Each verdict must carry the exit code the engine
 * writes for it, because usabl enforce exits on the code while usabl comment shows the verdict.
 * And the verdict and the accessibility verdict must be a pair the engine writes, for the same
 * reason. It must never decide a verdict, and it does not judge whether the other values agree
 * with each other: the receipt, not the document, is what proves a run happened.
 */
import type {
  AffectedScreen,
  AdditionalScreen,
  AnnouncementToken,
  AppSourceMapping,
  Coverage,
  CoverageGap,
  DebtStatus,
  DocsSourceMapping,
  Draft,
  EvidenceFacts,
  ExcludedFile,
  Fact,
  Finding,
  FloorHeadroom,
  FloorUnconfirmed,
  JudgeDisclosure,
  MainTipDebt,
  OverdueDebt,
  OverdueDebtEntry,
  ProviderNote,
  Receipt,
  Result,
  RuleApplicability,
  ScreenScan,
  TranscriptStop,
} from '../contracts/index.js';
import {
  ACCESSIBILITY_EXIT_CODES,
  APPROVAL_REQUIRED_EXIT_CODE,
  NO_VERDICT_EXIT_CODES,
} from '../coverage/completeness.js';

// The code of a run with nothing to check, the first of the two no-verdict codes.
const IDLE_EXIT_CODE = NO_VERDICT_EXIT_CODES[0];
import { InputRefusedError } from './input-refusal.js';
import { isJudgeDisclosure } from '../judge/disclosure.js';
import { assertIso8601Utc } from '../primitives/iso8601.js';

type Json = Record<string, unknown>;

const FIX = 'Pass the Result JSON that "usabl check --json" wrote, unchanged.';

/**
 * One field that does not match the contract. Readers throw it, and each public entry point turns
 * it into an InputRefusedError worded for its own caller. The problem text never holds the value.
 */
class ShapeProblem extends Error {
  readonly field: string;
  readonly problem: string;

  constructor(field: string, problem: string) {
    super(problem);
    this.field = field;
    this.problem = problem;
  }
}

function refuse(field: string, problem: string): never {
  throw new ShapeProblem(field, problem);
}

/** Runs a reader and words any problem it finds for the caller. */
function worded<T>(read: () => T, word: (field: string, problem: string) => string): T {
  try {
    return read();
  } catch (err) {
    if (err instanceof ShapeProblem) {
      throw new InputRefusedError(err.field, word(err.field, err.problem));
    }
    throw err;
  }
}

const resultWording = (field: string, problem: string): string =>
  `${field.length === 0 ? 'The Result' : `The Result field ${field}`} ${problem}. ${FIX}`;

/**
 * Reads one Draft against the contract and returns a copy built from the checked fields. Each
 * field is read once. `source` names the caller in the refusal, for example "gate() input".
 */
export function readDraftShape(value: unknown, field: string, source: string): Draft {
  return worded(() => draft(value, field), (at, problem) => `${source} ${at} ${problem}.`);
}

/**
 * Reads one Coverage against the contract and returns a copy built from the checked fields, with
 * the same wording as readDraftShape. It checks shape only, not the id grammar.
 */
export function readCoverageShape(value: unknown, field: string, source: string): Coverage {
  return worded(() => coverage(value, field), (at, problem) => `${source} ${at} ${problem}.`);
}

function at(path: string, key: string): string {
  return path.length === 0 ? key : `${path}.${key}`;
}

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown, field: string): Json {
  if (!isRecord(value)) refuse(field, 'must be an object');
  return value;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') refuse(field, 'must be a string');
  return value;
}

function textOrNull(value: unknown, field: string): string | null {
  if (value !== null && typeof value !== 'string') refuse(field, 'must be a string or null');
  return value;
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') refuse(field, 'must be true or false');
  return value;
}

function flagOrNull(value: unknown, field: string): boolean | null {
  if (value !== null && typeof value !== 'boolean') refuse(field, 'must be true, false, or null');
  return value;
}

function whole(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    refuse(field, 'must be a whole number, zero or more');
  }
  return value;
}

function wholeOrNull(value: unknown, field: string): number | null {
  return value === null ? null : whole(value, field);
}

function oneOf<T extends string | number>(value: unknown, field: string, allowed: readonly T[]): T {
  if (!(allowed as readonly unknown[]).includes(value)) {
    refuse(field, `must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

function oneOfOrNull<T extends string>(value: unknown, field: string, allowed: readonly T[]): T | null {
  if (value === null) return null;
  if (!(allowed as readonly unknown[]).includes(value)) {
    refuse(field, `must be null or one of ${allowed.join(', ')}`);
  }
  return value as T;
}

function list<T>(value: unknown, field: string, item: (value: unknown, field: string) => T): T[] {
  if (!Array.isArray(value)) refuse(field, 'must be a list');
  return value.map((entry, index) => item(entry, `${field}[${index}]`));
}

const texts = (value: unknown, field: string): string[] => list(value, field, text);

/** A key that is absent reads as undefined. JSON has no undefined, so absent is the only way. */
function has(source: Json, key: string): boolean {
  return Object.hasOwn(source, key) && source[key] !== undefined;
}

const FACT_SOURCES = ['ax-tree', 'attribute'] as const;

function fact(value: unknown, field: string): Fact {
  const source = record(value, field);
  return {
    value: textOrNull(source['value'], at(field, 'value')),
    source: oneOf(source['source'], at(field, 'source'), FACT_SOURCES),
    fromTree: flag(source['fromTree'], at(field, 'fromTree')),
  };
}

function anyFact(value: unknown, field: string): Fact<unknown> {
  const source = record(value, field);
  if (!Object.hasOwn(source, 'value')) refuse(at(field, 'value'), 'is missing');
  return {
    value: source['value'],
    source: oneOf(source['source'], at(field, 'source'), FACT_SOURCES),
    fromTree: flag(source['fromTree'], at(field, 'fromTree')),
  };
}

function evidence(value: unknown, field: string): EvidenceFacts {
  const source = record(value, field);
  const out: EvidenceFacts = {};
  if (has(source, 'name')) out.name = fact(source['name'], at(field, 'name'));
  if (has(source, 'role')) out.role = fact(source['role'], at(field, 'role'));
  if (has(source, 'state')) {
    const stateField = at(field, 'state');
    const state = record(source['state'], stateField);
    // Named by position, never by key: a state key comes from the page.
    out.state = Object.fromEntries(
      Object.entries(state).map(([key, entry], index) => [key, anyFact(entry, `${stateField} entry ${index + 1}`)]),
    );
  }
  if (has(source, 'extra')) {
    out.extra = Object.fromEntries(Object.entries(record(source['extra'], at(field, 'extra'))));
  }
  return out;
}

const SEVERITIES = ['critical', 'serious', 'moderate', 'minor'] as const;
const EVIDENCE_CLASSES = ['deterministic', 'preview', 'model-judgment', 'human-confirmed'] as const;
const CONFIDENCES = ['fail', 'unverified'] as const;

function draft(value: unknown, field: string): Draft {
  const source = record(value, field);
  return {
    rule: text(source['rule'], at(field, 'rule')),
    layer: text(source['layer'], at(field, 'layer')),
    severity: oneOf(source['severity'], at(field, 'severity'), SEVERITIES),
    evidenceClass: oneOf(source['evidenceClass'], at(field, 'evidenceClass'), EVIDENCE_CLASSES),
    screenId: text(source['screenId'], at(field, 'screenId')),
    elementPath: text(source['elementPath'], at(field, 'elementPath')),
    elementName: textOrNull(source['elementName'], at(field, 'elementName')),
    role: textOrNull(source['role'], at(field, 'role')),
    whatUserExperiences: text(source['whatUserExperiences'], at(field, 'whatUserExperiences')),
    why: text(source['why'], at(field, 'why')),
    fix: text(source['fix'], at(field, 'fix')),
    evidence: evidence(source['evidence'], at(field, 'evidence')),
    confidence: oneOf(source['confidence'], at(field, 'confidence'), CONFIDENCES),
  };
}

function docsSource(value: unknown, field: string): DocsSourceMapping {
  const source = record(value, field);
  return {
    tier: oneOf(source['tier'], at(field, 'tier'), ['renderer', 'content', 'fallback'] as const),
    file: textOrNull(source['file'], at(field, 'file')),
    candidates: texts(source['candidates'], at(field, 'candidates')),
    construct: textOrNull(source['construct'], at(field, 'construct')),
    line: wholeOrNull(source['line'], at(field, 'line')),
    fix: text(source['fix'], at(field, 'fix')),
  };
}

function appSource(value: unknown, field: string): AppSourceMapping {
  const source = record(value, field);
  return {
    tier: oneOf(source['tier'], at(field, 'tier'), ['renderer', 'import-chain', 'coverage'] as const),
    file: textOrNull(source['file'], at(field, 'file')),
    line: wholeOrNull(source['line'], at(field, 'line')),
    candidates: texts(source['candidates'], at(field, 'candidates')),
  };
}

const IDENTITY_BASES = ['name', 'structural', 'count', 'row'] as const;

function finding(value: unknown, field: string): Finding {
  const source = record(value, field);
  const out: Finding = {
    ...draft(source, field),
    elementKey: textOrNull(source['elementKey'], at(field, 'elementKey')),
    identityBasis: oneOf(source['identityBasis'], at(field, 'identityBasis'), IDENTITY_BASES),
    status: oneOf(source['status'], at(field, 'status'), ['new', 'carried', 'fixed', 'waived'] as const),
  };
  // A finding keyed by its table row always has a key: the row is the key. A row finding with none
  // is not one the engine writes, the same rule the floor applies to a row entry.
  if (out.identityBasis === 'row' && out.elementKey === null) {
    refuse(at(field, 'elementKey'), 'must be a string for a row finding');
  }
  // Publication scrubs names, paths and row evidence differently from the saved key.
  // Only the gate sees the original values needed to compute that key.
  for (const key of ['needsReview', 'otherFailures'] as const) {
    if (!has(source, key)) continue;
    const path = at(field, key);
    const entries = list(source[key], path, draft);
    if (out.confidence !== 'fail' || out.status === 'fixed' || entries.length === 0) {
      refuse(path, 'must list checks on an observed failure');
    }
    const confidence = key === 'needsReview' ? 'unverified' : 'fail';
    for (const entry of entries) {
      if (entry.confidence !== confidence || entry.evidenceClass !== out.evidenceClass ||
          entry.screenId !== out.screenId || entry.rule !== out.rule) {
        refuse(path, `must hold only ${confidence} checks of the same class, screen and rule as the finding`);
      }
    }
    out[key] = entries;
  }
  if (has(source, 'docsSource')) out.docsSource = docsSource(source['docsSource'], at(field, 'docsSource'));
  if (has(source, 'appSource')) out.appSource = appSource(source['appSource'], at(field, 'appSource'));
  return out;
}

function gap(value: unknown, field: string): CoverageGap {
  const source = record(value, field);
  return {
    ref: text(source['ref'], at(field, 'ref')),
    state: oneOf(source['state'], at(field, 'state'), ['unresolved', 'not-covered', 'skipped', 'capability-denied'] as const),
    reason: text(source['reason'], at(field, 'reason')),
  };
}

function note(value: unknown, field: string): ProviderNote {
  const source = record(value, field);
  return {
    ref: text(source['ref'], at(field, 'ref')),
    reason: text(source['reason'], at(field, 'reason')),
  };
}

function token(value: unknown, field: string): AnnouncementToken {
  const source = record(value, field);
  return {
    kind: oneOf(source['kind'], at(field, 'kind'), ['name', 'role', 'state', 'live'] as const),
    text: textOrNull(source['text'], at(field, 'text')),
    fromTree: flag(source['fromTree'], at(field, 'fromTree')),
    source: oneOf(source['source'], at(field, 'source'), FACT_SOURCES),
  };
}

function stop(value: unknown, field: string): TranscriptStop {
  const source = record(value, field);
  const out: TranscriptStop = {
    index: whole(source['index'], at(field, 'index')),
    elementPath: text(source['elementPath'], at(field, 'elementPath')),
    announcement: list(source['announcement'], at(field, 'announcement'), token),
  };
  if (has(source, 'focusUnreadable')) {
    out.focusUnreadable = oneOf(source['focusUnreadable'], at(field, 'focusUnreadable'), [
      'closed-shadow-root',
      'frame-unreadable',
      'focus-too-deep',
    ] as const);
  }
  if (has(source, 'onBody')) {
    if (source['onBody'] !== true) refuse(at(field, 'onBody'), 'must be true when present');
    out.onBody = true;
  }
  return out;
}

function ruleApplicability(value: unknown, field: string): RuleApplicability {
  const source = record(value, field);
  return {
    screenId: text(source['screenId'], at(field, 'screenId')),
    layer: text(source['layer'], at(field, 'layer')),
    rule: text(source['rule'], at(field, 'rule')),
    outcome: oneOf(source['outcome'], at(field, 'outcome'), ['failed', 'incomplete', 'passed', 'inapplicable'] as const),
    elementCount: whole(source['elementCount'], at(field, 'elementCount')),
  };
}

function screen(value: unknown, field: string): ScreenScan {
  const source = record(value, field);
  const out: ScreenScan = {
    screenId: text(source['screenId'], at(field, 'screenId')),
    url: text(source['url'], at(field, 'url')),
    stops: list(source['stops'], at(field, 'stops'), stop),
    drafts: list(source['drafts'], at(field, 'drafts'), draft),
    gaps: list(source['gaps'], at(field, 'gaps'), gap),
    applicability: list(source['applicability'], at(field, 'applicability'), ruleApplicability),
    // A Result written by an engine with no notes has no such field, and that means no notes.
    notes: has(source, 'notes') ? list(source['notes'], at(field, 'notes'), note) : [],
    reachedSelectorPresent: flagOrNull(source['reachedSelectorPresent'], at(field, 'reachedSelectorPresent')),
  };
  if (has(source, 'seenOnScreen')) {
    const path = at(field, 'seenOnScreen');
    const seen = record(source['seenOnScreen'], path);
    const count = (key: string) => whole(seen[key], at(path, key));
    out.seenOnScreen = {
      forms: count('forms'), dialogs: count('dialogs'), expandables: count('expandables'),
      pictures: count('pictures'), media: count('media'), tables: count('tables'),
      tabStops: count('tabStops'), width: count('width'), height: count('height'),
    };
  }
  if (has(source, 'reachedWhenSelector')) {
    out.reachedWhenSelector = textOrNull(source['reachedWhenSelector'], at(field, 'reachedWhenSelector'));
  }
  if (has(source, 'reachedResponseSeen')) {
    out.reachedResponseSeen = flagOrNull(source['reachedResponseSeen'], at(field, 'reachedResponseSeen'));
  }
  if (has(source, 'reachedWhenResponse')) {
    out.reachedWhenResponse = textOrNull(source['reachedWhenResponse'], at(field, 'reachedWhenResponse'));
  }
  if (has(source, 'browserSandbox')) {
    out.browserSandbox = oneOf(source['browserSandbox'], at(field, 'browserSandbox'), ['off'] as const);
  }
  return out;
}

function affectedScreen(value: unknown, field: string): AffectedScreen {
  const source = record(value, field);
  const out: AffectedScreen = {
    screenId: text(source['screenId'], at(field, 'screenId')),
    url: text(source['url'], at(field, 'url')),
    provenance: oneOf(source['provenance'], at(field, 'provenance'), ['route-graph', 'wide-blast', 'manual', 'docs-manifest'] as const),
  };
  if (has(source, 'importChain')) out.importChain = texts(source['importChain'], at(field, 'importChain'));
  if (has(source, 'reason')) out.reason = text(source['reason'], at(field, 'reason'));
  if (has(source, 'profile')) out.profile = oneOf(source['profile'], at(field, 'profile'), ['app', 'docs'] as const);
  return out;
}

function excludedFile(value: unknown, field: string): ExcludedFile {
  const source = record(value, field);
  return {
    ref: text(source['ref'], at(field, 'ref')),
    reason: text(source['reason'], at(field, 'reason')),
  };
}

function additionalScreen(value: unknown, field: string): AdditionalScreen {
  const source = record(value, field);
  return {
    screenId: text(source['screenId'], at(field, 'screenId')),
    url: text(source['url'], at(field, 'url')),
    reason: text(source['reason'], at(field, 'reason')),
  };
}

function coverage(value: unknown, field: string): Coverage {
  const source = record(value, field);
  const out: Coverage = {
    changedFiles: texts(source['changedFiles'], at(field, 'changedFiles')),
    affected: list(source['affected'], at(field, 'affected'), affectedScreen),
    unresolvedFiles: texts(source['unresolvedFiles'], at(field, 'unresolvedFiles')),
    gaps: list(source['gaps'], at(field, 'gaps'), gap),
    nothingToCheck: flag(source['nothingToCheck'], at(field, 'nothingToCheck')),
  };
  if (has(source, 'additionalScreens')) {
    out.additionalScreens = list(source['additionalScreens'], at(field, 'additionalScreens'), additionalScreen);
  }
  // Absent in a Result from an engine that never excluded a file. Disclosure only, never a gap.
  if (has(source, 'excludedFiles')) {
    out.excludedFiles = list(source['excludedFiles'], at(field, 'excludedFiles'), excludedFile);
  }
  // Absent in a Result from an engine that had nothing to disclose about discovery. Same shape.
  if (has(source, 'discoveryNotes')) {
    out.discoveryNotes = list(source['discoveryNotes'], at(field, 'discoveryNotes'), excludedFile);
  }
  return out;
}

// The engine id to installed version map a receipt carries when an optional engine was on. Each
// entry is checked; a key is read only as a record key and never repeated in a refusal.
function engineVersions(value: unknown, field: string): Record<string, string> {
  const source = record(value, field);
  const out: Record<string, string> = {};
  for (const key of Object.keys(source)) {
    if (typeof source[key] !== 'string') refuse(field, 'must map each engine id to a version string');
    Object.defineProperty(out, key, { value: source[key], enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function receipt(value: unknown, field: string): Receipt {
  const source = record(value, field);
  const scanners = record(source['scannerVersions'], at(field, 'scannerVersions'));
  const scannersField = at(field, 'scannerVersions');
  const receiptCoverage = record(source['coverage'], at(field, 'coverage'));
  const coverageField = at(field, 'coverage');
  const summary = record(source['findingsSummary'], at(field, 'findingsSummary'));
  const summaryField = at(field, 'findingsSummary');
  const out: Receipt = {
    schemaVersion: oneOf(source['schemaVersion'], at(field, 'schemaVersion'), [2] as const),
    sourceTree: text(source['sourceTree'], at(field, 'sourceTree')),
    baseRevision: textOrNull(source['baseRevision'], at(field, 'baseRevision')),
    historyHead: textOrNull(source['historyHead'], at(field, 'historyHead')),
    policyHash: text(source['policyHash'], at(field, 'policyHash')),
    // Absent in a receipt minted before local files were bound. Such a receipt never verifies, so
    // it is left absent.
    ...(has(source, 'localFilesHash') ? { localFilesHash: text(source['localFilesHash'], at(field, 'localFilesHash')) } : {}),
    runnerVersion: text(source['runnerVersion'], at(field, 'runnerVersion')),
    scannerVersions: {
      axeCore: text(scanners['axeCore'], at(scannersField, 'axeCore')),
      playwright: text(scanners['playwright'], at(scannersField, 'playwright')),
      chromium: text(scanners['chromium'], at(scannersField, 'chromium')),
      ...(has(scanners, 'engines') ? { engines: engineVersions(scanners['engines'], at(scannersField, 'engines')) } : {}),
    },
    surfaces: texts(source['surfaces'], at(field, 'surfaces')),
    coverage: {
      checked: texts(receiptCoverage['checked'], at(coverageField, 'checked')),
      notCovered: texts(receiptCoverage['notCovered'], at(coverageField, 'notCovered')),
    },
    applicability: list(source['applicability'], at(field, 'applicability'), (row, rowField) => {
      const entry = record(row, rowField);
      return {
        screenId: text(entry['screenId'], at(rowField, 'screenId')),
        applied: whole(entry['applied'], at(rowField, 'applied')),
        abstained: whole(entry['abstained'], at(rowField, 'abstained')),
      };
    }),
    verdict: oneOf(source['verdict'], at(field, 'verdict'), ['verified'] as const),
    findingsSummary: {
      new: whole(summary['new'], at(summaryField, 'new')),
      carried: whole(summary['carried'], at(summaryField, 'carried')),
      fixed: whole(summary['fixed'], at(summaryField, 'fixed')),
      unverified: whole(summary['unverified'], at(summaryField, 'unverified')),
    },
    activeWaivers: whole(source['activeWaivers'], at(field, 'activeWaivers')),
    mintedAt: text(source['mintedAt'], at(field, 'mintedAt')),
  };
  // Absent in a receipt minted before the waiver end was bound. Such a receipt verifies only when it
  // counted no waived finding, so it is left absent rather than read as null.
  if (has(source, 'waiverExpiresAt')) {
    out.waiverExpiresAt = isoUtcOrNull(source['waiverExpiresAt'], at(field, 'waiverExpiresAt'));
  }
  // Present only when the overdue debt policy was on, so it is left absent otherwise.
  if (has(source, 'debtDueAt')) {
    out.debtDueAt = isoUtcOrNull(source['debtDueAt'], at(field, 'debtDueAt'));
  }
  if (has(source, 'signature')) out.signature = text(source['signature'], at(field, 'signature'));
  return out;
}

function isoUtcOrNull(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') refuse(field, 'must be an ISO-8601 UTC time or null');
  try {
    assertIso8601Utc(value, field);
  } catch {
    refuse(field, 'must be an ISO-8601 UTC time (YYYY-MM-DDTHH:mm:ss.sssZ) or null');
  }
  return value;
}

function headroom(value: unknown, field: string): FloorHeadroom {
  const source = record(value, field);
  return {
    screenId: text(source['screenId'], at(field, 'screenId')),
    rule: text(source['rule'], at(field, 'rule')),
    recorded: whole(source['recorded'], at(field, 'recorded')),
    observed: whole(source['observed'], at(field, 'observed')),
  };
}

function unconfirmed(value: unknown, field: string): FloorUnconfirmed {
  const source = record(value, field);
  return {
    screenId: text(source['screenId'], at(field, 'screenId')),
    rules: texts(source['rules'], at(field, 'rules')),
    barriers: whole(source['barriers'], at(field, 'barriers')),
  };
}

const TRACKING_OFF = ['no-reader', 'no-history', 'unreadable', 'old-floor', 'no-base', 'shallow'] as const;

function debt(value: unknown, field: string): DebtStatus {
  const source = record(value, field);
  const off = source['off'];
  return {
    tracking: oneOf(source['tracking'], at(field, 'tracking'), ['on', 'off'] as const),
    off:
      off === null
        ? null
        : {
            cause: oneOf(record(off, at(field, 'off'))['cause'], at(at(field, 'off'), 'cause'), TRACKING_OFF),
            detail: textOrNull(record(off, at(field, 'off'))['detail'], at(at(field, 'off'), 'detail')),
          },
    historyHead: textOrNull(source['historyHead'], at(field, 'historyHead')),
    floorBarriers: whole(source['floorBarriers'], at(field, 'floorBarriers')),
    acceptedBarriers: whole(source['acceptedBarriers'], at(field, 'acceptedBarriers')),
    confirmedFixed: whole(source['confirmedFixed'], at(field, 'confirmedFixed')),
    fixedThisRun: whole(source['fixedThisRun'], at(field, 'fixedThisRun')),
    remaining: whole(source['remaining'], at(field, 'remaining')),
    oldestOpenDays: wholeOrNull(source['oldestOpenDays'], at(field, 'oldestOpenDays')),
    intermittent: whole(source['intermittent'], at(field, 'intermittent')),
    ...(has(source, 'mainTip') ? { mainTip: mainTip(source['mainTip'], at(field, 'mainTip')) } : {}),
  };
}

// Present only when the overdue debt policy was on. Screen ids, rules, counts, and times only.
function overdueDebt(value: unknown, field: string): OverdueDebt {
  const source = record(value, field);
  const entry = (item: unknown, itemField: string): OverdueDebtEntry => {
    const row = record(item, itemField);
    const due = isoUtcOrNull(row['due'], at(itemField, 'due'));
    if (due === null) refuse(at(itemField, 'due'), 'must be an ISO-8601 UTC time');
    return {
      screenId: text(row['screenId'], at(itemField, 'screenId')),
      rule: text(row['rule'], at(itemField, 'rule')),
      barriers: whole(row['barriers'], at(itemField, 'barriers')),
      due,
      source: oneOf(row['source'], at(itemField, 'source'), ['max-age', 'due-date'] as const),
      ageDays: wholeOrNull(row['ageDays'], at(itemField, 'ageDays')),
    };
  };
  return {
    blocking: list(source['blocking'], at(field, 'blocking'), entry),
    elsewhere: list(source['elsewhere'], at(field, 'elsewhere'), entry),
    nextDue: isoUtcOrNull(source['nextDue'], at(field, 'nextDue')),
  };
}

// Absent in a Result from CI, which judges against the tip itself.
function mainTip(value: unknown, field: string): MainTipDebt {
  const source = record(value, field);
  return {
    commit: text(source['commit'], at(field, 'commit')),
    judged: flag(source['judged'], at(field, 'judged')),
    lowered: whole(source['lowered'], at(field, 'lowered')),
    detail: textOrNull(source['detail'], at(field, 'detail')),
  };
}

// The block the CI judge writes. Checked whole, because a malformed digest would read as a binding
// to a build that does not hold.
function judge(value: unknown, field: string): JudgeDisclosure {
  if (!isJudgeDisclosure(value)) {
    refuse(field, 'must be the block the CI judge writes: isolatedBrowser true, a whole blockedRequests count, and a sha256 buildDigest or null');
  }
  return { isolatedBrowser: true, blockedRequests: value.blockedRequests, buildDigest: value.buildDigest };
}

/**
 * Checks a parsed JSON value against the Result contract and returns a Result built from the
 * checked fields. Throws InputRefusedError on the first field that does not match.
 *
 * The schema version and the two accessibility fields are checked first, in the order and with
 * the words CI already relies on: an accessibility verdict of approval_required, or an
 * accessibility exit code of 2, is the one forgery that would move a required status.
 */
export function parseResultDocument(value: unknown): Result {
  return worded(() => readResult(value), resultWording);
}

/** The exit codes a Result may carry with a verdict, from the table the gate writes them by. */
function exitCodesFor(verdict: Result['verdict']): readonly number[] {
  if (verdict === null) return NO_VERDICT_EXIT_CODES;
  if (verdict === 'approval_required') return [APPROVAL_REQUIRED_EXIT_CODE];
  return [ACCESSIBILITY_EXIT_CODES[verdict]];
}

/**
 * Whether the engine writes this verdict over this accessibility verdict, by the gate's own rules.
 *
 * Without a policy hold the gate returns the accessibility outcome as the verdict, so the two
 * halves are one state: the same verdict, or no verdict on both with the same code, 0 for an idle
 * run and 4 for a run that failed. With a hold the verdict is approval_required over whatever the
 * scan reached, including an idle scan (no accessibility verdict, exit 0). A run that failed, or
 * one that saw none of its screens, returns before the gate with no verdict at all, so no hold is
 * ever written over exit 4. The golden Results hold one of each written kind.
 */
function enginePair(
  verdict: Result['verdict'],
  exitCode: Result['exitCode'],
  accessibilityVerdict: Result['accessibilityVerdict'],
  accessibilityExitCode: Result['accessibilityExitCode'],
): boolean {
  if (verdict === 'approval_required') {
    return accessibilityVerdict !== null || accessibilityExitCode === IDLE_EXIT_CODE;
  }
  return verdict === accessibilityVerdict && exitCode === accessibilityExitCode;
}

function readResult(value: unknown): Result {
  const source = record(value, '');
  if (source['schemaVersion'] !== 'usabl.result.v1') {
    refuse('schemaVersion', 'must be usabl.result.v1');
  }
  const accessibilityExitCode = source['accessibilityExitCode'];
  if (accessibilityExitCode !== 0 && accessibilityExitCode !== 1 && accessibilityExitCode !== 3 && accessibilityExitCode !== 4) {
    refuse('accessibilityExitCode', 'must be 0, 1, 3, or 4');
  }
  if (source['accessibilityVerdict'] === 'approval_required') {
    refuse('accessibilityVerdict', 'must not be approval_required, because that verdict is policy, not an accessibility outcome');
  }
  const accessibilityVerdict = oneOfOrNull(source['accessibilityVerdict'], 'accessibilityVerdict', ['verified', 'regression', 'not_covered'] as const);
  const verdict = oneOfOrNull(source['verdict'], 'verdict', ['verified', 'regression', 'not_covered', 'approval_required'] as const);
  const summary = text(source['summary'], 'summary');
  const exitCode = oneOf(source['exitCode'], 'exitCode', [0, 1, 2, 3, 4, 5] as const);
  // usabl enforce exits on the code and usabl comment shows the verdict, so a document where the
  // two disagree would show one outcome and exit with another. Neither value is repeated: both are
  // already known to be values of their sets, but the rule is the same for every refusal.
  if (!exitCodesFor(accessibilityVerdict).includes(accessibilityExitCode)) {
    refuse('accessibilityExitCode', 'does not match accessibilityVerdict. Each verdict has one exit code, and no verdict exits 0 or 4');
  }
  if (!exitCodesFor(verdict).includes(exitCode)) {
    refuse('exitCode', 'does not match verdict. Each verdict has one exit code, and no verdict exits 0 or 4');
  }
  // usabl comment shows the verdict and usabl enforce accessibility exits on the other half, so a
  // pair the engine never writes would report two different runs.
  if (!enginePair(verdict, exitCode, accessibilityVerdict, accessibilityExitCode)) {
    refuse(
      'verdict',
      'does not agree with accessibilityVerdict. Without a policy hold the two are the same, and approval_required is held over a scan that finished, never over a run that failed',
    );
  }
  return {
    schemaVersion: 'usabl.result.v1',
    accessibilityExitCode,
    accessibilityVerdict,
    verdict,
    summary,
    exitCode,
    paidDownCount: whole(source['paidDownCount'], 'paidDownCount'),
    dirtyGuardedPaths: texts(source['dirtyGuardedPaths'], 'dirtyGuardedPaths'),
    screens: list(source['screens'], 'screens', screen),
    coverage: coverage(source['coverage'], 'coverage'),
    findings: list(source['findings'], 'findings', finding),
    receipt: source['receipt'] === null ? null : receipt(source['receipt'], 'receipt'),
    floorHeadroom: list(source['floorHeadroom'], 'floorHeadroom', headroom),
    floorUnconfirmed: list(source['floorUnconfirmed'], 'floorUnconfirmed', unconfirmed),
    ...(has(source, 'debt') ? { debt: debt(source['debt'], 'debt') } : {}),
    ...(has(source, 'overdueDebt') ? { overdueDebt: overdueDebt(source['overdueDebt'], 'overdueDebt') } : {}),
    ...(has(source, 'judge') ? { judge: judge(source['judge'], 'judge') } : {}),
  };
}
