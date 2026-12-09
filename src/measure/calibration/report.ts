/**
 * The calibration report: how often usabl's side agrees with each screen reader, per obligation
 * class, written to `.usabl/calibration.json`, and the plain summary printed with it.
 *
 * It measures and decides nothing. It carries no verdict and no receipt, and no verdict path reads
 * it. A class gets a number only on complete, decided evidence: reader data and usabl data for
 * every case in every run, two runs within the stated bound, at least one should-fail case, and no
 * case where both sides agree against the label in any run. A synthetic capture gets numbers that test the
 * harness, labeled so on every line, and never a reference line. Only a real reader capture can
 * back a promotion.
 *
 * Measurement only. Nothing on the run or gate path imports this module.
 */
import { scrubOutboundData, scrubString } from '../../surfaces/scrub.js';
import { compareCase, lowerBound95, readerHasRoleWords, type AgreementCategory, type CaseComparison } from './compare.js';
import { CALIBRATION_CORPUS_VERSION, corpusClasses, corpusHash, type CorpusFixture } from './corpus.js';
import type { Capture, CaptureBasis, CapturedStep, CaptureOutcome } from './source.js';

export const CALIBRATION_REPORT_PATH = '.usabl/calibration.json';
export const CALIBRATION_SCHEMA = 'usabl.calibration.v1';
const NOTE = 'measurement only: no verdict minted, no receipt written, nothing gated';

/** Each source runs the corpus this many times, so the two-run bound is measured. More is refused. */
export const CALIBRATION_RUNS = 2;

/**
 * The two-run bound, fixed before any run: per class, at most this many cases may change category
 * between the two runs of the same reader. A case missing in one run counts as changed. The Phase 0
 * spike saw one case move between Orca runs under load. usabl's own side must be identical.
 */
export const TWO_RUN_BOUND_CASES = 1;

/** What the lower bound assumes, said beside it wherever it is printed. */
const BOUND_CAVEAT =
  'cases treated as independent, although several share a page and the pages were chosen by hand';

export type ClassStatus =
  // Real reader data, complete and repeatable: the numbers are a measurement.
  | 'measured'
  // Synthetic data that would otherwise be measured: the numbers test the harness only.
  | 'synthetic'
  | 'no-reader-data'
  | 'no-usabl-data'
  | 'one-run'
  | 'not-repeatable'
  // Some case was not decided on both sides in every run.
  | 'incomplete'
  // Every case was decided, but none of them is a page that should fail.
  | 'no-should-fail-case'
  // Both sides agreed, in at least one run, on a verdict that contradicts the label.
  | 'agreement-against-label';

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
    // Cases where both sides agreed, in any run, on a verdict that contradicts the label. An entry
    // names its runs when it did not happen in every run.
    agreedAgainstLabel: string[];
  };
  // Should-fail cases decided on both sides in every run.
  decidedShouldFail: number;
  // Cases not decided on both sides in every run.
  undecidedCases: number;
  // The (case, run) pairs behind them: a usabl gap, and a reader step missing.
  usablGaps: number;
  readerMissing: number;
  // The same causes counted in cases, as the summary prints them. A case counts under a cause when
  // it happened in any run. usablAbsent: the usabl rule for the case did not run.
  undecidedByCase: { readerMissing: number; usablUndecided: number; usablAbsent: number };
  // Null unless status is measured or synthetic. Counts (case, run) pairs.
  directions: { both: number; readerOnly: number; usablOnly: number; neither: number } | null;
  // Null unless status is measured or synthetic. Counts cases that were one-sided in any run, the
  // same unit as decidedShouldFail, so the summary prints one unit.
  oneSidedCases: { readerOnly: number; usablOnly: number } | null;
  verdictAgreement: Count | null;
  caseAgreement: (Count & { lowerBound95: number | null }) | null;
  // Null with fewer than two runs.
  repeatability: { runs: number; changedCases: number; bound: number } | null;
  // Whether the reader's role words were read through a word list, or literally. Null when the
  // class names no role.
  roleWords: 'list' | 'literal' | null;
  // The line a promoted finding copies. Only for a measured class.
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
  boundCaveat: typeof BOUND_CAVEAT;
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
      .map((step) => ({
        step: step.step,
        words: step.utterances.map((utterance) => utterance.text),
        rules: step.rules ?? {},
        undecided: step.undecided ?? null,
      })),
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

const AGREES = (comparison: CaseComparison | undefined): boolean =>
  comparison !== undefined && (comparison.category === 'both' || comparison.category === 'neither');

const decidedIn = (comparison: CaseComparison | undefined): comparison is CaseComparison & { category: AgreementCategory } =>
  comparison !== undefined && comparison.category !== null;

interface ReaderContext {
  name: string;
  reader: ReaderResult['reader'];
  basis: Exclude<CaptureBasis, 'usabl'>;
  origin: ReaderResult['origin'];
  files: ReaderResult['files'];
}

function classResult(
  cls: string,
  corpus: readonly CorpusFixture[],
  usablRuns: Capture[],
  readerRuns: Capture[],
  context: ReaderContext,
  usablRepeatable: boolean | null,
): ClassResult {
  const pairs = Math.min(usablRuns.length, readerRuns.length);
  const entries: Array<{ fixture: CorpusFixture; index: number; label: boolean }> = [];
  for (const fixture of corpus) {
    fixture.cases.forEach((entry, index) => {
      if (entry.class === cls) entries.push({ fixture, index, label: entry.pageShouldSatisfy });
    });
  }
  // byCase[entry][run]
  const byCase: CaseComparison[][] = entries.map(({ fixture, index }) => {
    const afterStep = fixture.cases[index]?.afterStep ?? 0;
    const runs: CaseComparison[] = [];
    for (let run = 0; run < pairs; run += 1) {
      runs.push(compareCase(fixture, index, stepOf(usablRuns[run], fixture.id, afterStep), stepOf(readerRuns[run], fixture.id, afterStep), context.name));
    }
    return runs;
  });
  const flat = byCase.flat();

  const usablMatches: Count = { agree: 0, total: 0 };
  const readerMatches: Count = { agree: 0, total: 0 };
  const agreedAgainstLabel: string[] = [];
  let undecidedCases = 0;
  let decidedShouldFail = 0;
  let changedCases = 0;
  entries.forEach(({ fixture, index, label }, position) => {
    const runs = byCase[position] ?? [];
    for (const comparison of runs) {
      if (typeof comparison.usabl === 'boolean') {
        usablMatches.total += 1;
        if (comparison.usabl === label) usablMatches.agree += 1;
      }
      if (typeof comparison.reader === 'boolean') {
        readerMatches.total += 1;
        if (comparison.reader === label) readerMatches.agree += 1;
      }
    }
    const decided = runs.length > 0 && runs.every(decidedIn);
    if (!decided) undecidedCases += 1;
    if (decided && !label) decidedShouldFail += 1;
    // A case changed when its category is not the same in every run. Missing in one run is a change.
    if (new Set(runs.map((comparison) => comparison.category)).size > 1) changedCases += 1;
    // Both sides agreeing against the label in any run is listed, with the runs when not every run.
    const againstRuns = runs.flatMap((comparison, run) => (AGREES(comparison) && comparison.usabl !== label ? [run + 1] : []));
    if (againstRuns.length > 0) {
      const which = againstRuns.length === runs.length ? '' : ` in run${againstRuns.length === 1 ? '' : 's'} ${againstRuns.join(' and ')} only`;
      agreedAgainstLabel.push(`${fixture.id} case ${index}${which}`);
    }
  });

  const shouldPass = entries.filter((entry) => entry.label).length;
  const roles = entries.some(({ fixture, index }) => (fixture.cases[index]?.roles.length ?? 0) > 0);
  const base: ClassResult = {
    class: cls,
    status: 'measured',
    fixtures: new Set(entries.map(({ fixture }) => fixture.id)).size,
    labels: { shouldPass, shouldFail: entries.length - shouldPass, usablMatches, readerMatches, agreedAgainstLabel },
    decidedShouldFail,
    undecidedCases,
    usablGaps: flat.filter((comparison) => comparison.usabl === 'gap').length,
    readerMissing: flat.filter((comparison) => comparison.reader === 'missing').length,
    undecidedByCase: {
      readerMissing: byCase.filter((runs) => runs.some((comparison) => comparison.reader === 'missing')).length,
      usablUndecided: byCase.filter((runs) => runs.some((comparison) => comparison.usabl === 'gap')).length,
      usablAbsent: byCase.filter((runs) => runs.some((comparison) => comparison.usabl === 'absent')).length,
    },
    directions: null,
    oneSidedCases: null,
    verdictAgreement: null,
    caseAgreement: null,
    repeatability: pairs >= 2 ? { runs: pairs, changedCases, bound: TWO_RUN_BOUND_CASES } : null,
    roleWords: roles ? (readerHasRoleWords(context.name) ? 'list' : 'literal') : null,
    reference: null,
  };

  let status: ClassStatus;
  if (flat.length > 0 && flat.every((comparison) => comparison.usabl === 'absent')) status = 'no-usabl-data';
  else if (flat.every((comparison) => comparison.reader === 'missing')) status = 'no-reader-data';
  else if (pairs < 2) status = 'one-run';
  else if (usablRepeatable !== true || changedCases > TWO_RUN_BOUND_CASES) status = 'not-repeatable';
  else if (undecidedCases > 0) status = 'incomplete';
  else if (decidedShouldFail === 0) status = 'no-should-fail-case';
  else if (agreedAgainstLabel.length > 0) status = 'agreement-against-label';
  else status = context.basis === 'synthetic' ? 'synthetic' : 'measured';

  if (status !== 'measured' && status !== 'synthetic') {
    return { ...base, status };
  }

  // From here every case was decided in every run.
  const directions = {
    both: flat.filter((comparison) => comparison.category === 'both').length,
    readerOnly: flat.filter((comparison) => comparison.category === 'reader-only').length,
    usablOnly: flat.filter((comparison) => comparison.category === 'usabl-only').length,
    neither: flat.filter((comparison) => comparison.category === 'neither').length,
  };
  // A case agrees only when it agreed in every run. Runs of a deterministic engine are not
  // independent samples, so the bound uses cases, not runs.
  const caseAgree = byCase.filter((runs) => runs.every(AGREES)).length;
  const caseAgreement = { agree: caseAgree, total: entries.length, lowerBound95: lowerBound95(caseAgree, entries.length) };
  const casesWith = (category: AgreementCategory): number => byCase.filter((runs) => runs.some((comparison) => comparison.category === category)).length;
  return {
    ...base,
    status,
    directions,
    oneSidedCases: { readerOnly: casesWith('reader-only'), usablOnly: casesWith('usabl-only') },
    verdictAgreement: { agree: directions.both + directions.neither, total: flat.length },
    caseAgreement,
    reference: status === 'measured' ? referenceLine(context.reader, caseAgreement, context) : null,
  };
}

function readerTitle(name: string): string {
  const known: Record<string, string> = { orca: 'Orca', nvda: 'NVDA', voiceover: 'VoiceOver' };
  return known[name] ?? name;
}

function percentDown(share: number): number {
  return Math.floor(share * 100 + 1e-9);
}

/** Where the reader's words came from: a live capture, or recorded files by the start of each hash. */
function sourceWords(source: { origin: ReaderResult['origin']; files: ReaderResult['files'] }): string {
  if (source.origin === 'live') return 'live capture';
  return `recorded files sha256 ${source.files.map((file) => file.sha256.slice(0, 12)).join(' ')}`;
}

/** The line a promoted finding copies: the reference reader, its source, the case count, and the bound. */
export function referenceLine(
  reader: { name: string; version: string | null },
  agreement: Count & { lowerBound95: number | null },
  source: { origin: ReaderResult['origin']; files: ReaderResult['files'] },
): string {
  const bound = agreement.lowerBound95 === null ? 'no bound' : `one-sided 95% lower bound ${percentDown(agreement.lowerBound95)}%`;
  return `${readerTitle(reader.name)} ${reader.version ?? 'version unknown'}, ${sourceWords(source)}: ${agreement.agree} of ${agreement.total} cases agree in every run, ${bound}`;
}

export function buildCalibrationReport(input: CalibrationInput): CalibrationReport {
  if (input.usablRuns.length > CALIBRATION_RUNS || input.readers.some((entry) => entry.runs.length > CALIBRATION_RUNS)) {
    // Never drop a run: a run left out could be the one that disagrees.
    throw new Error(`each source takes at most ${CALIBRATION_RUNS} runs`);
  }
  const classes = corpusClasses(input.corpus);
  const usabl = usablRepeatability(input.corpus, input.usablRuns);
  const readers: ReaderResult[] = input.readers
    .filter((entry) => entry.runs.length > 0)
    .map((entry) => {
      const first = entry.runs[0] as Capture;
      const basis: Exclude<CaptureBasis, 'usabl'> = first.basis === 'reader' ? 'reader' : 'synthetic';
      const context: ReaderContext = { name: first.reader.name, reader: first.reader, basis, origin: entry.origin, files: entry.files };
      return {
        reader: first.reader,
        speechDispatcher: first.speechDispatcher,
        basis,
        origin: entry.origin,
        files: entry.files,
        environment: first.environment,
        runs: entry.runs.length,
        classes: classes.map((cls) => classResult(cls, input.corpus, input.usablRuns, entry.runs, context, usabl.repeatable)),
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
    boundCaveat: BOUND_CAVEAT,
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

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function undecidedText(result: ClassResult): string {
  const by = result.undecidedByCase;
  return (
    `${plural(result.undecidedCases, 'case')} not decided in every run ` +
    `(by case: reader missing ${by.readerMissing}, usabl undecided ${by.usablUndecided}, no usabl data ${by.usablAbsent})`
  );
}

function noNumberReason(result: ClassResult): string {
  switch (result.status) {
    case 'no-reader-data':
      return 'no reader data for this class';
    case 'no-usabl-data':
      return 'the usabl rule for this class did not run on this build';
    case 'one-run':
      return 'one run only, so the two-run bound is not measured';
    case 'not-repeatable':
      return `two runs differ on ${plural(result.repeatability?.changedCases ?? 0, 'case')}, more than the stated bound of ${TWO_RUN_BOUND_CASES}`;
    case 'incomplete':
      return undecidedText(result);
    case 'no-should-fail-case':
      return 'no page in this class should fail, so a false green could not be seen';
    case 'agreement-against-label':
      return `both sides agreed against the label on ${result.labels.agreedAgainstLabel.join(', ')}`;
    default:
      return '';
  }
}

function classLine(result: ClassResult, synthetic: boolean): string {
  const head = `  ${result.class} (${result.labels.shouldPass} should pass, ${result.labels.shouldFail} should fail)`;
  if (result.status !== 'measured' && result.status !== 'synthetic') {
    const parts = [`no number: ${noNumberReason(result)}`];
    if (result.status !== 'incomplete' && result.status !== 'no-reader-data' && result.undecidedCases > 0) {
      parts.push(undecidedText(result));
    }
    if (result.status !== 'agreement-against-label' && result.labels.agreedAgainstLabel.length > 0) {
      parts.push(`both sides agreed against the label on ${result.labels.agreedAgainstLabel.join(', ')}`);
    }
    return `${head}: ${parts.join('; ')}.`;
  }
  const cases = result.caseAgreement;
  const oneSided = result.oneSidedCases;
  const prefix = synthetic ? 'synthetic, not a measurement: ' : '';
  const parts = [
    `${prefix}${cases?.agree ?? 0} of ${cases?.total ?? 0} cases agree in every run (lower bound ${pct(cases?.lowerBound95 ?? null)}, ${BOUND_CAVEAT})`,
    `reader said it and usabl did not in ${plural(oneSided?.readerOnly ?? 0, 'case')}`,
    `usabl said it and the reader did not in ${plural(oneSided?.usablOnly ?? 0, 'case')} (should-fail cases decided ${result.decidedShouldFail})`,
  ];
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
    const speech = reader.speechDispatcher === null ? 'no speech-dispatcher named' : `speech-dispatcher ${reader.speechDispatcher}`;
    lines.push(
      `${readerTitle(reader.reader.name)} ${reader.reader.version ?? 'version unknown'} (${speech}), ${reader.basis}, ${sourceWords(reader)}, ${reader.runs} run${reader.runs === 1 ? '' : 's'}:`,
    );
    if (reader.origin === 'recorded') {
      lines.push(
        '  usabl cannot see how recorded files were made, so the corpus check and the two-run bound rest on whoever made the files: they catch a mistake, not a forgery.',
      );
    }
    for (const result of reader.classes) lines.push(classLine(result, synthetic));
  }
  lines.push('');
  lines.push(`Report written to ${path}.`);
  return `${lines.map(scrubString).join('\n')}\n`;
}
