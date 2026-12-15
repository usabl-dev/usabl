/**
 * What a capture source returns. usabl's own transcript, a recorded file, Orca, and later NVDA and
 * VoiceOver all return this one shape, so the comparison and the report never depend on where
 * the words came from.
 *
 * Measurement only. Nothing on the run or gate path imports this module.
 */
import type { CorpusFixture } from './corpus.js';

/**
 * What the words are.
 * - usabl: usabl's own transcript.
 * - reader: a real screen reader, captured while it ran.
 * - synthetic: written by hand or by a test. It measures no screen reader, and the report never
 *   presents it as a measurement.
 */
export type CaptureBasis = 'usabl' | 'reader' | 'synthetic';

/** The outcome of one rule at one step, for the rule classes. */
export type RuleOutcome = 'finding' | 'quiet' | 'gap';

export interface Utterance {
  text: string;
  // Milliseconds from the start of the step to when the words were sent to speech. Null when the
  // source has no clock for it, as for usabl's transcript.
  atMs: number | null;
}

export interface CapturedStep {
  step: number;
  utterances: Utterance[];
  // When the source stopped listening for this step, in milliseconds from its start. Null when the
  // source has no window, as for usabl's transcript.
  windowEndMs: number | null;
  // usabl only: what each rule class decided at this step. A rule that did not run is absent.
  rules?: Partial<Record<'silent-change' | 'stop-role', RuleOutcome>>;
  // usabl only: why this step's words decide nothing, such as a page that had not settled or focus
  // that could not be read. The voicing lane treats such a window as a gap, and so does the harness.
  undecided?: string;
}

export interface CapturedFixture {
  fixtureId: string;
  steps: CapturedStep[];
  // Set when the source could not drive or read this fixture. Its cases count as missing.
  failed?: string;
}

export interface CaptureEnvironment {
  os: string | null;
  browser: string | null;
  // An id for the reader settings used, such as the Orca settings file's hash.
  readerSettings: string | null;
  // The one-minute load average when the run started. Reader timing drifts under load.
  loadAverage: number | null;
}

export interface Capture {
  reader: { name: string; version: string | null };
  // The speech-dispatcher version on the machine, or null when there is none. Recorded next to the
  // reader so a result names everything between the page and the words.
  speechDispatcher: string | null;
  basis: CaptureBasis;
  environment: CaptureEnvironment;
  fixtures: CapturedFixture[];
}

export type CaptureOutcome =
  | { kind: 'captured'; capture: Capture }
  | { kind: 'unavailable'; reason: 'not-implemented' | 'not-installed' | 'failed'; detail: string };

export interface CaptureSource {
  // The reader this source speaks for: usabl, orca, nvda, voiceover, or a recorded file's reader.
  readonly id: string;
  capture(corpus: readonly CorpusFixture[], run: number): Promise<CaptureOutcome>;
}

/** A source for a reader whose capture is not built on this platform yet. */
export function notImplementedSource(id: string, detail: string): CaptureSource {
  return {
    id,
    async capture() {
      return { kind: 'unavailable', reason: 'not-implemented', detail };
    },
  };
}

/** The readers whose live capture is planned, and why none runs here yet. */
export function plannedReaderSources(): CaptureSource[] {
  return [
    notImplementedSource(
      'orca',
      'live Orca capture is not built yet. It needs a private session bus and accessibility bus, which need the dbus-daemon package, and it is planned for a Linux CI runner',
    ),
    notImplementedSource('nvda', 'NVDA capture runs on a Windows CI runner through guidepup, planned after the release'),
    notImplementedSource('voiceover', 'VoiceOver capture runs on a macOS CI runner through guidepup, planned after the release'),
  ];
}
