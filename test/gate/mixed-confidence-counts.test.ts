/**
 * Which draft a finding shows is presentation. The verdict, the exit code, the summary counts, the
 * finding statuses, the accepted entries and the waiver scope follow the drafts, not that choice.
 *
 * Every expected value here is written out, so a change to how a finding is presented that moves
 * one of them fails.
 */
import { describe, expect, it } from 'vitest';
import { buildFindings, deterministicCountsByIdentity, gate } from '../../src/gate/index.js';
import { computeIdentity } from '../../src/primitives/identity.js';
import { computeConformance } from '../../src/output/conformance.js';
import type { Coverage, Draft, EvidenceFloor, GateInput, Result, Waiver } from '../../src/contracts/index.js';

function paragraph(nth: number, over: Partial<Draft> = {}): Draft {
  return {
    rule: 'color-contrast', layer: 'axe', severity: 'serious', evidenceClass: 'deterministic',
    screenId: 'home', elementPath: `p:nth-child(${nth})`, elementName: null, role: null,
    whatUserExperiences: 'x', why: 'w', fix: 'f', evidence: {}, confidence: 'fail', ...over,
  };
}
const fail = (nth: number): Draft => paragraph(nth);
const undecided = (nth: number): Draft => paragraph(nth, { confidence: 'unverified' });
const preview = (nth: number, confidence: Draft['confidence']): Draft => paragraph(nth, { evidenceClass: 'preview', confidence });

const KEY = computeIdentity(fail(1)).elementKey!;
const coverage: Coverage = {
  changedFiles: ['a.html'], affected: [{ screenId: 'home', url: 'http://x/', provenance: 'manual' }],
  unresolvedFiles: [], gaps: [], nothingToCheck: false,
};
const floorOf = (count: number): EvidenceFloor => ({
  version: 3,
  entries: [{ screenId: 'home', layer: 'axe', rule: 'color-contrast', elementKey: KEY, identityBasis: 'structural', count }],
});
const NO_FLOOR: EvidenceFloor = { version: 3, entries: [] };
const waiver: Waiver = {
  rule: 'color-contrast', surface: 'home', scope: KEY, reason: 'r', owner: 'o', approvedBy: 'a',
  created: '2026-01-01T00:00:00.000Z', expires: '2026-12-31T00:00:00.000Z',
};

interface Expected {
  verdict: string;
  exitCode: number;
  summary: string;
  findings: string[];
  // new, failing, unconfirmed, carried, waived, preview: what the pull request comment counts.
  counts: number[];
  drafts: number;
}

const BLOCKED = { verdict: 'regression', exitCode: 1, summary: 'regression: 1 accessibility barrier found', findings: ['new fail'], counts: [1, 1, 0, 0, 0, 0] };
const UNDECIDED = {
  verdict: 'not_covered', exitCode: 3, summary: 'not_covered: 1 check undecided, needs a person to review',
  findings: ['new unverified'], counts: [1, 0, 1, 0, 0, 0],
};

const cases: Array<[string, Partial<GateInput> & { drafts: Draft[] }, Expected]> = [
  ['only failures', { drafts: [fail(3), fail(4)] }, { ...BLOCKED, drafts: 2 }],
  ['only unmeasured', { drafts: [undecided(3), undecided(4)] }, { ...UNDECIDED, drafts: 2 }],
  ['mixed, unmeasured first', { drafts: [undecided(3), fail(4)] }, { ...BLOCKED, drafts: 2 }],
  ['mixed, failure first', { drafts: [fail(3), undecided(4)] }, { ...BLOCKED, drafts: 2 }],
  [
    'mixed and carried', { drafts: [undecided(3), fail(4)], floor: floorOf(2) },
    { verdict: 'verified', exitCode: 0, summary: 'verified: nothing blocking, 1 recorded', findings: ['carried fail'], counts: [0, 0, 0, 1, 0, 0], drafts: 2 },
  ],
  ['mixed and above the accepted count', { drafts: [undecided(3), fail(4)], floor: floorOf(1) }, { ...BLOCKED, drafts: 2 }],
  [
    'mixed and below the accepted count', { drafts: [undecided(3), fail(4)], floor: floorOf(3) },
    { verdict: 'verified', exitCode: 0, summary: 'verified: nothing blocking, 1 recorded, 1 floor entry ahead of this run', findings: ['carried fail'], counts: [0, 0, 0, 1, 0, 0], drafts: 2 },
  ],
  [
    'mixed and waived', { drafts: [undecided(3), fail(4)], waivers: [waiver] },
    { verdict: 'verified', exitCode: 0, summary: 'verified: nothing blocking, 1 recorded', findings: ['waived fail'], counts: [0, 0, 0, 0, 1, 0], drafts: 2 },
  ],
  ['an advisory failure beside an unmeasured result', { drafts: [preview(2, 'fail'), undecided(3)] }, { ...UNDECIDED, drafts: 1 }],
  ['an unmeasured advisory result beside a failure', { drafts: [preview(2, 'unverified'), fail(3)] }, { ...BLOCKED, drafts: 1 }],
  ['advisory drafts beside a mixed group', { drafts: [preview(1, 'fail'), undecided(3), fail(4)] }, { ...BLOCKED, drafts: 2 }],
];

describe('which draft a finding shows never moves the verdict or a count', () => {
  it.each(cases)('%s', (_what, over, expected) => {
    for (const drafts of [over.drafts, [...over.drafts].reverse()]) {
      const input: GateInput = {
        coverage, guardDivergedPaths: [], floor: NO_FLOOR, waivers: [], now: '2026-06-01T00:00:00.000Z',
        cleanlyScannedScreens: new Set(['home']), ...over, drafts,
      };
      const out = gate(input);
      const deterministicDrafts = drafts.filter((draft) => draft.evidenceClass === 'deterministic');
      const failed = deterministicDrafts.find((draft) => draft.confidence === 'fail');
      const reviews = deterministicDrafts.filter((draft) => draft.confidence === 'unverified');
      if (failed && reviews.length > 0) {
        expect(out.findings[0]).toMatchObject({ elementPath: failed.elementPath, needsReview: reviews });
      }
      const conformance = computeConformance({ ...out, coverage } as unknown as Result);
      const { deterministic, judged } = conformance;
      expect({
        verdict: out.verdict,
        exitCode: out.exitCode,
        summary: out.summary,
        findings: out.findings.map((f) => `${f.status} ${f.confidence}`),
        counts: [deterministic.new, deterministic.newFailing, deterministic.newUnconfirmed, deterministic.carried, deterministic.waived, judged.preview],
        // The count usabl baseline writes for the identity.
        drafts: deterministicCountsByIdentity(drafts).get(JSON.stringify(['home', 'color-contrast', KEY])),
      }).toEqual(expected);
      // The accepted entry and the waiver scope are read off these fields.
      expect(buildFindings(input).map((f) => [f.screenId, f.layer, f.rule, f.elementKey, f.identityBasis])).toEqual([
        ['home', 'axe', 'color-contrast', KEY, 'structural'],
      ]);
    }
  });
});
