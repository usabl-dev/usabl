/**
 * The calibration report: how often usabl's side agrees with each screen reader, per obligation
 * class, written to `.usabl/calibration.json`, and the plain summary printed with it.
 *
 * It measures and decides nothing. It carries no verdict and no receipt, and no verdict path reads
 * it. A class gets a number only when there is reader data, usabl data, and two runs within the
 * stated bound. A synthetic capture gets numbers that test the harness, labeled so on every line,
 * and never a reference line. Only a real reader capture can back a promotion.
 *
 * Measurement only. Nothing on the run or gate path imports this module.
 */
import { scrubOutboundData, scrubString } from '../../surfaces/scrub.js';
import { compareCase, lowerBound95, readerHasRoleWords, type CaseComparison } from './compare.js';
import { CALIBRATION_CORPUS_VERSION, corpusClasses, corpusHash, type CorpusFixture } from './corpus.js';
import type { Capture, CaptureBasis, CapturedStep, CaptureOutcome } from './source.js';

export const CALIBRATION_REPORT_PATH = '.usabl/calibration.json';
export const CALIBRATION_SCHEMA = 'usabl.calibration.v1';
const NOTE = 'measurement only: no verdict minted, no receipt written, nothing gated';

/**
 * The two-run bound, fixed before any run: per class, the number of cases that agree may differ by
 * at most this many between any two runs of the same reader. The Phase 0 spike saw one case move
 * between Orca runs under load. usabl's own side must be identical across runs.
 */
export const TWO_RUN_BOUND_CASES = 1;

export type ClassStatus =
  // Real reader data, repeatable: the numbers are a measurement.
  | 'measured'
  // Synthetic data: the numbers test the harness and measure no screen reader.
  | 'synthetic'
  | 'no-reader-data'
  | 'no-usabl-data'
  | 'one-run'
  | 'not-repeatable';

export interface Count {
  agree: number;
  total: number;
}

export interface ClassResult {
  class: string;
  status: ClassStatus;
  fixtures: number;
  labels: {
    shouldPass: number;
    shouldFail: number;
    // How often each side's verdict matched the label written before any run.
    usablMatches: Count;
    readerMatches: Count;
    // Cases where both sides agreed in every run on a verdict that contradicts the label.
    agreedAgainstLabel: string[];
  };
  // Null unless status is measured or synthetic.
  directions: { both: number; readerOnly: number; usablOnly: number; neither: number } | null;
  verdictAgreement: Count | null;
  caseAgreement: (Count & { lowerBound95: number | null }) | null;
  usablGaps: number;
  readerMissing: number;
  repeatability: { perRun: Count[]; maxDifference: number; bound: number } | null;
  // Whether the reader's role words were read through a word list, or literally. Null when the
  // class names no role.
  roleWords: 'list' | 'literal' | null;
  // The line a promoted finding copies. Only for a measured class with cases in both directions.
  reference: string | null;
}

export interface ReaderResult {
  reader: { name: string; version: string | null };
  speechDispatcher: string | null;
  basis: Exclude<CaptureBasis, 'usabl'>;
  origin: 'live' | 'recorded';
  files: Array<{ label: string; sha256: string }>;
  environment: Capture['environment'];
  runs: number;
  classes: ClassResult[];
}

export interface CalibrationReport {
  schemaVersion: typeof CALIBRATION_SCHEMA;
  note: typeof NOTE;
  date: string;
  engineVersion: string;
  corpus: { version: number; hash: string; fixtures: number; cases: number };
  twoRunBoundCases: number;
  usabl: { runs: number; repeatable: boolean | null; differingFixtures: string[]; browser: string | null };
  unavailable: Array<{ source: string; reason: string; detail: string }>;
  readers: ReaderResult[];
}

export interface ReaderInput {
  origin: 'live' | 'recorded';
  files: Array<{ label: string; sha256: string }>;
  // Every run is the same reader, version, and basis.
  runs: Capture[];
}

export interface CalibrationInput {
  date: string;
  engineVersion: string;
  corpus: readonly CorpusFixture[];
  usablRuns: Capture[];
  readers: ReaderInput[];
  unavailable: Array<{ source: string; reason: Extract<CaptureOutcome, { kind: 'unavailable' }>['reason']; detail: string }>;
}

function stepOf(capture: Capture | undefined, fixtureId: string, step: number): CapturedStep | undefined {
  const fixture = capture?.fixtures.find((entry) => entry.fixtureId === fixtureId);
  if (fixture === undefined || fixture.failed !== undefined) return undefined;
  return fixture.steps.find((entry) => entry.step === step);
}

/** What usabl said in a run, without timing, so two runs compare on their words and rule outcomes. */
function usablShape(capture: Capture, fixtureId: string): string {
  const fixture = capture.fixtures.find((entry) => entry.fixtureId === fixtureId);
  if (fixture === undefined) return 'absent';
  return JSON.stringify({
    failed: fixture.failed ?? null,
    steps: [...fixture.steps]
      .sort((a, b) => a.step - b.step)
      .map((step) => ({ step: step.step, words: step.utterances.map((utterance) => utterance.text), rules: step.rules ?? {} })),
  });
}

function usablRepeatability(corpus: readonly CorpusFixture[], runs: Capture[]): { repeatable: boolean | null; differing: string[] } {
  if (runs.length < 2) return { repeatable: null, differing: [] };
  const differing = corpus
    .map((fixture) => fixture.id)
    .filter((id) => new Set(runs.map((run) => usablShape(run, id))).size > 1)
    .sort();
  return { repeatable: differing.length === 0, differing };
}

const AGREES = (comparison: CaseComparison): boolean => comparison.category === 'both' || comparison.category === 'neither';

function classResult(
  cls: string,
  corpus: readonly CorpusFixture[],
  usablRuns: Capture[],
  readerRuns: Capture[],
  readerName: string,
  basis: Exclude<CaptureBasis, 'usabl'>,
  usablRepeatable: boolean | null,
  reader: ReaderResult['reader'],
): ClassResult {
  const pairs = Math.min(usablRuns.length, readerRuns.length);
  const entries: Array<{ fixture: CorpusFixture; index: number }> = [];
  for (const fixture of corpus) {
    fixture.cases.forEach((entry, index) => {
      if (entry.class === cls) entries.push({ fixture, index });
    });
  }
  // comparisons[run][entry]
  const comparisons: CaseComparison[][] = [];
  for (let run = 0; run < pairs; run += 1) {
    comparisons.push(
      entries.map(({ fixture, index }) => {
        const entry = fixture.cases[index];
        const afterStep = entry?.afterStep ?? 0;
        return compareCase(fixture, index, stepOf(usablRuns[run], fixture.id, afterStep), stepOf(readerRuns[run], fixture.id, afterStep), readerName);
      }),
    );
  }
  const flat = comparisons.flat();
  const shouldPass = entries.filter(({ fixture, index }) => fixture.cases[index]?.pageShouldSatisfy === true).length;
  const label = (position: number): boolean => {
    const ref = entries[position];
    return ref?.fixture.cases[ref.index]?.pageShouldSatisfy === true;
  };
  const usablMatches: Count = { agree: 0, total: 0 };
  const readerMatches: Count = { agree: 0, total: 0 };
  comparisons.forEach((run) =>
    run.forEach((comparison, position) => {
      if (typeof comparison.usabl === 'boolean') {
        usablMatches.total += 1;
        if (comparison.usabl === label(position)) usablMatches.agree += 1;
      }
      if (typeof comparison.reader === 'boolean') {
        readerMatches.total += 1;
        if (comparison.reader === label(position)) readerMatches.agree += 1;
      }
    }),
  );
  const agreedAgainstLabel: string[] = [];
  entries.forEach(({ fixture, index }, position) => {
    const runs = comparisons.map((run) => run[position]);
    if (runs.length === 0 || !runs.every((comparison) => comparison !== undefined && AGREES(comparison))) return;
    const first = runs[0];
    if (first !== undefined && first.usabl !== label(position)) agreedAgainstLabel.push(`${fixture.id} case ${index}`);
  });

  const roles = entries.some(({ fixture, index }) => (fixture.cases[index]?.roles.length ?? 0) > 0);
  const base: ClassResult = {
    class: cls,
    status: 'measured',
    fixtures: new Set(entries.map(({ fixture }) => fixture.id)).size,
    labels: { shouldPass, shouldFail: entries.length - shouldPass, usablMatches, readerMatches, agreedAgainstLabel },
    directions: null,
    verdictAgreement: null,
    caseAgreement: null,
    usablGaps: flat.filter((comparison) => comparison.usabl === 'gap').length,
    readerMissing: flat.filter((comparison) => comparison.reader === 'missing').length,
    repeatability: null,
    roleWords: roles ? (readerHasRoleWords(readerName) ? 'list' : 'literal') : null,
    reference: null,
  };

  const perRun: Count[] = comparisons.map((run) => {
    const decided = run.filter((comparison) => comparison.category !== null);
    return { agree: decided.filter(AGREES).length, total: decided.length };
  });
  const agreeCounts = perRun.map((count) => count.agree);
  const maxDifference = agreeCounts.length === 0 ? 0 : Math.max(...agreeCounts) - Math.min(...agreeCounts);
  const repeatability = pairs >= 2 ? { perRun, maxDifference, bound: TWO_RUN_BOUND_CASES } : null;

  let status: ClassStatus;
  if (flat.length > 0 && flat.every((comparison) => comparison.usabl === 'absent')) status = 'no-usabl-data';
  else if (flat.every((comparison) => comparison.reader === 'missing')) status = 'no-reader-data';
  else if (pairs < 2) status = 'one-run';
  else if (usablRepeatable !== true || maxDifference > TWO_RUN_BOUND_CASES) status = 'not-repeatable';
  else status = basis === 'synthetic' ? 'synthetic' : 'measured';

  if (status !== 'measured' && status !== 'synthetic') {
    return { ...base, status, repeatability };
  }

  const decided = flat.filter((comparison) => comparison.category !== null);
  const directions = {
    both: decided.filter((comparison) => comparison.category === 'both').length,
    readerOnly: decided.filter((comparison) => comparison.category === 'reader-only').length,
    usablOnly: decided.filter((comparison) => comparison.category === 'usabl-only').length,
    neither: decided.filter((comparison) => comparison.category === 'neither').length,
  };
  // A case agrees only when it was decided and agreed in every run. Runs of a deterministic engine
  // are not independent samples, so the bound uses cases, not runs.
  let caseTotal = 0;
  let caseAgree = 0;
  entries.forEach((_, position) => {
    const runs = comparisons.map((run) => run[position]);
    if (!runs.every((comparison) => comparison !== undefined && comparison.category !== null)) return;
    caseTotal += 1;
    if (runs.every((comparison) => comparison !== undefined && AGREES(comparison))) caseAgree += 1;
  });
  const caseAgreement = { agree: caseAgree, total: caseTotal, lowerBound95: lowerBound95(caseAgree, caseTotal) };
  const twoDirections = base.labels.shouldPass > 0 && base.labels.shouldFail > 0;
  return {
    ...base,
    status,
    directions,
    verdictAgreement: { agree: directions.both + directions.neither, total: decided.length },
    caseAgreement,
    repeatability,
    reference: status === 'measured' && twoDirections ? referenceLine(reader, caseAgreement) : null,
  };
}

function readerTitle(name: string): string {
  const known: Record<string, string> = { orca: 'Orca', nvda: 'NVDA', voiceover: 'VoiceOver' };
  return known[name] ?? name;
}

function percentDown(share: number): number {
  return Math.floor(share * 100 + 1e-9);
}

/** The line a promoted finding copies: the reference reader, the case count, and the bound. */
export function referenceLine(reader: { name: string; version: string | null }, agreement: Count & { lowerBound95: number | null }): string {
  const bound = agreement.lowerBound95 === null ? 'no bound' : `one-sided 95% lower bound ${percentDown(agreement.lowerBound95)}%`;
  return `${readerTitle(reader.name)} ${reader.version ?? 'version unknown'}: ${agreement.agree} of ${agreement.total} cases agree in every run, ${bound}`;
}

export function buildCalibrationReport(input: CalibrationInput): CalibrationReport {
  const classes = corpusClasses(input.corpus);
  const usabl = usablRepeatability(input.corpus, input.usablRuns);
  const readers: ReaderResult[] = input.readers
    .filter((entry) => entry.runs.length > 0)
    .map((entry) => {
      const first = entry.runs[0] as Capture;
      const basis: Exclude<CaptureBasis, 'usabl'> = first.basis === 'reader' ? 'reader' : 'synthetic';
      return {
        reader: first.reader,
        speechDispatcher: first.speechDispatcher,
        basis,
        origin: entry.origin,
        files: entry.files,
        environment: first.environment,
        runs: entry.runs.length,
        classes: classes.map((cls) =>
          classResult(cls, input.corpus, input.usablRuns, entry.runs, first.reader.name, basis, usabl.repeatable, first.reader),
        ),
      };
    });
  return {
    schemaVersion: CALIBRATION_SCHEMA,
    note: NOTE,
    date: input.date,
    engineVersion: input.engineVersion,
    corpus: {
      version: CALIBRATION_CORPUS_VERSION,
      hash: corpusHash(input.corpus),
      fixtures: input.corpus.length,
      cases: input.corpus.reduce((sum, fixture) => sum + fixture.cases.length, 0),
    },
    twoRunBoundCases: TWO_RUN_BOUND_CASES,
    usabl: {
      runs: input.usablRuns.length,
      repeatable: usabl.repeatable,
      differingFixtures: usabl.differing,
      browser: input.usablRuns[0]?.environment.browser ?? null,
    },
    unavailable: input.unavailable.map((entry) => ({ source: entry.source, reason: entry.reason, detail: entry.detail })),
    readers,
  };
}

export function serializeCalibrationReport(report: CalibrationReport): string {
  return `${JSON.stringify(scrubOutboundData(report), null, 2)}\n`;
}

function pct(share: number | null): string {
  return share === null ? 'no bound' : `${percentDown(share)}%`;
}

const STATUS_WORDS: Record<Exclude<ClassStatus, 'measured' | 'synthetic'>, string> = {
  'no-reader-data': 'no number: no reader data for this class',
  'no-usabl-data': 'no number: the usabl rule for this class did not run on this build',
  'one-run': 'no number: one run only, so the two-run bound is not measured',
  'not-repeatable': 'no number: two runs differ by more than the stated bound',
};

function classLine(result: ClassResult, synthetic: boolean): string {
  const head = `  ${result.class} (${result.labels.shouldPass} should pass, ${result.labels.shouldFail} should fail)`;
  if (result.status !== 'measured' && result.status !== 'synthetic') {
    return `${head}: ${STATUS_WORDS[result.status]}.`;
  }
  const cases = result.caseAgreement;
  const dirs = result.directions;
  const prefix = synthetic ? 'synthetic, not a measurement: ' : '';
  const parts = [
    `${prefix}${cases?.agree ?? 0} of ${cases?.total ?? 0} cases agree in every run (lower bound ${pct(cases?.lowerBound95 ?? null)})`,
    `reader said it and usabl did not ${dirs?.readerOnly ?? 0}`,
    `usabl said it and the reader did not ${dirs?.usablOnly ?? 0}`,
  ];
  if (result.labels.shouldFail === 0) parts.push('no should-fail case');
  if (result.labels.agreedAgainstLabel.length > 0) parts.push(`agreed against the label ${result.labels.agreedAgainstLabel.length}`);
  if (result.usablGaps > 0) parts.push(`usabl gaps ${result.usablGaps}`);
  if (result.roleWords === 'literal') parts.push('role words read literally');
  return `${head}: ${parts.join('; ')}.`;
}

export function formatCalibrationSummary(report: CalibrationReport, path: string): string {
  const lines: string[] = [];
  lines.push(`usabl verify calibration: ${NOTE}.`);
  lines.push(
    `Corpus version ${report.corpus.version}: ${report.corpus.fixtures} pages, ${report.corpus.cases} cases (hash ${report.corpus.hash.slice(0, 12)}).`,
  );
  const usablState =
    report.usabl.repeatable === null ? 'one run' : report.usabl.repeatable ? 'identical in every run' : `differs between runs on ${report.usabl.differingFixtures.join(', ')}`;
  lines.push(`usabl: ${report.usabl.runs} run${report.usabl.runs === 1 ? '' : 's'}, ${usablState}.`);
  if (report.unavailable.length > 0) {
    lines.push('Sources that could not capture:');
    for (const entry of report.unavailable) lines.push(`  ${entry.source}: ${entry.reason.replace(/-/g, ' ')}: ${entry.detail}`);
  }
  for (const reader of report.readers) {
    const synthetic = reader.basis === 'synthetic';
    lines.push('');
    if (synthetic) {
      lines.push('SYNTHETIC DATA: the numbers below test the harness. They measure no screen reader.');
    }
    const speech = reader.speechDispatcher === null ? 'no speech-dispatcher' : `speech-dispatcher ${reader.speechDispatcher}`;
    lines.push(
      `${readerTitle(reader.reader.name)} ${reader.reader.version ?? 'version unknown'} (${speech}), ${reader.basis}, ${reader.origin}, ${reader.runs} run${reader.runs === 1 ? '' : 's'}:`,
    );
    for (const result of reader.classes) lines.push(classLine(result, synthetic));
  }
  lines.push('');
  lines.push(`Report written to ${path}.`);
  return `${lines.map(scrubString).join('\n')}\n`;
}
