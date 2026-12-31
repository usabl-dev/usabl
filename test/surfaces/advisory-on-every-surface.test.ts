/**
 * Advisory findings on every surface.
 *
 * A finding whose evidence class is preview or model-judgment is advisory: usabl shows it and never
 * blocks on it. Voice lane findings are preview unless a team promotes their class in trusted
 * config, so a voice finding is the test case here. Each surface must show an advisory finding in
 * its own labeled group, apart from the findings that block and apart from recorded debt, and must
 * show a promoted voice finding as blocking. A voice finding carries page text, so each surface must
 * seal it exactly as it seals any other finding.
 *
 * The overlay draws its groups in the browser. Its rendering is tested in overlay-client.test.ts,
 * which needs Chromium. This file tests what the overlay can be tested on without a browser: the
 * predicates it carries into the page and the projection it receives.
 */
import { describe, expect, it } from 'vitest';
import type { Finding, Result } from '../../src/contracts/index.js';
import { AGENT_MESSAGE_BUDGET, TEXT_CAPS } from '../../src/output/bounded-text.js';
import {
  ADVISORY_HEADING,
  ADVISORY_NOTE,
  isAdvisoryFinding,
  isBlockingBarrier,
} from '../../src/output/disclosure.js';
import { formatSummary } from '../../src/output/summary.js';
import { LOADED_ONLY } from '../../src/output/verdict-line.js';
import { projectCli } from '../../src/surfaces/cli.js';
import { overlayClientSource } from '../../src/surfaces/overlay-client.js';
import { projectOverlay } from '../../src/surfaces/overlay-host.js';
import { COMMENT_BODY_LIMIT, projectPrComment, projectPrCommentWithin } from '../../src/surfaces/pr-comment.js';
import { UNTRUSTED_FRAME_END, UNTRUSTED_FRAME_START } from '../../src/surfaces/scrub.js';
import { advisoryAllowNotice, evaluateStopDecision } from '../../src/surfaces/stop-hook.js';
import {
  crossSurfaceResult,
  finding,
  HOSTILE_TEXT,
  previewVoiceFinding,
  promotedVoiceFinding,
  recordedFinding,
  resultWith,
  RULES,
  verifiedWithAdvisoryOnly,
} from './advisory-fixture.js';

// ---- where a finding lands on each surface ----

/** The terminal heading a finding's line sits under, read from the text alone. */
function terminalGroupOf(text: string, rule: string): string | null {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => line.startsWith('    [') && line.includes(rule));
  if (at < 0) return null;
  for (let index = at - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (/^ {2}\S/.test(line)) return line.trim().split(':')[0]!;
  }
  return null;
}

/** The pull request comment heading a finding's item sits under. */
function prGroupOf(markdown: string, rule: string): string | null {
  const lines = markdown.split('\n');
  const at = lines.findIndex((line) => line.startsWith('- ') && line.includes(rule));
  if (at < 0) return null;
  for (let index = at - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (line.startsWith('### ')) return line.slice(4);
  }
  return null;
}

/** The label of the framed piece that names a finding's rule in a stop hook message. */
function hookLabelOf(message: string, rule: string): string | null {
  const line = message.split('\n').find((candidate) => candidate.endsWith(`/${rule}`));
  return line === undefined ? null : line.split(':')[0]!.replace(/ \d+$/, '');
}

/** The lines of a stop hook message, split at the untrusted frame. */
function hookParts(message: string): { before: string[]; framed: string[]; after: string[] } {
  const lines = message.split('\n');
  const start = lines.indexOf(UNTRUSTED_FRAME_START);
  const end = lines.indexOf(UNTRUSTED_FRAME_END);
  return { before: lines.slice(0, start), framed: lines.slice(start + 1, end), after: lines.slice(end + 1) };
}

/** What the overlay client's partitionByScreen returns, as far as these tests read it. */
interface OverlaySplit {
  matched: boolean;
  here: unknown[];
  hereBlocking: unknown[];
  hereRecorded: unknown[];
  hereAdvisory: unknown[];
  elsewhere: unknown[];
  elsewhereAdvisoryTotal: number;
}

/**
 * One of the overlay client's own functions, loaded outside a browser.
 *
 * Everything in the client before its start-up calls is a declaration, so the source up to the
 * first of them runs with the two globals it reads at load, and then hands the function back.
 * Nothing here copies the client's rules, so a change to them shows up here.
 */
function overlayFunction(name: 'partitionByScreen' | 'advisoryNote', path = '/'): (...args: unknown[]) => unknown {
  const opening = '(() => {';
  const startUp = '\n  hookNavigation();';
  expect(overlayClientSource.startsWith(opening)).toBe(true);
  const end = overlayClientSource.indexOf(startUp);
  expect(end).toBeGreaterThan(0);
  const body = overlayClientSource.slice(opening.length, end);
  const window = { fetch: () => undefined, location: { pathname: path, search: '', hash: '' } };
  const Response = { prototype: { json: () => undefined } };
  const load = new Function('window', 'Response', `${body}\n  return ${name};`) as (
    window: unknown,
    response: unknown,
  ) => (...args: unknown[]) => unknown;
  return load(window, Response);
}

/** The overlay client's own partitionByScreen, run on a payload as the browser at `path` would. */
function overlayPartition(payload: unknown, path: string): OverlaySplit {
  return overlayFunction('partitionByScreen', path)(payload, path, path) as OverlaySplit;
}

/** A stop hook message with every advisory line and the shortening note taken out. */
function withoutAdvisoryLines(message: string): string {
  return message
    .split('\n')
    .filter(
      (line) =>
        !line.startsWith(`${ADVISORY_HEADING}: `) &&
        !line.startsWith('- advisory ') &&
        !line.startsWith('advisory ') &&
        !line.includes(' advisory findings (') &&
        !line.startsWith('[shortened to fit the message budget'),
    )
    .join('\n');
}

/** How many blocking groups of each kind the shortening note says were left out. */
function blockingLeftOut(message: string): { barriers: string | null; checks: string | null } {
  const note = message.split('\n').find((line) => line.startsWith('[shortened to fit the message budget')) ?? '';
  return {
    barriers: /(\d+) accessibility barrier\(s\)/.exec(note)?.[1] ?? null,
    checks: /(\d+) undecided check\(s\)/.exec(note)?.[1] ?? null,
  };
}

/**
 * The blocking part of a block message is the same with the advisory findings as without them:
 * the same blocking findings listed, the same ones left out, and every other line the same.
 * Advisory text only ever takes room that is left.
 */
function expectSameBlockingList(blocking: Finding[], advisory: Finding[], config: unknown): void {
  const alone = evaluateStopDecision(resultWith(blocking), { stopHookActive: false }, config as never);
  const both = evaluateStopDecision(resultWith([...blocking, ...advisory]), { stopHookActive: false }, config as never);
  expect(both.block).toBe(alone.block);
  expect(withoutAdvisoryLines(both.message)).toBe(withoutAdvisoryLines(alone.message));
  expect(blockingLeftOut(both.message)).toEqual(blockingLeftOut(alone.message));
  expect(both.message.length).toBeLessThanOrEqual(AGENT_MESSAGE_BUDGET);
}

const CUT_NOTE_START = '_This comment was shortened to stay under the size usabl posts, so ';

/**
 * A pull request comment with its advisory section taken out, from its heading up to the blank
 * line before the next section, and with the two lines outside it that count advisory findings
 * taken out too, each read first:
 *
 *   - the conformance line that counts them by class, which must read `judged`;
 *   - the note under the verdict, which counts the advisory findings left out with every other
 *     item. Its counts are returned, so the caller checks them.
 *
 * Every other line stays as it is: every blocking finding and its frame, recorded debt, gaps,
 * notes, and announcements.
 */
function outsideAdvisory(
  markdown: string,
  judged: string,
): { rest: string; cutItems: number; cutDetails: number; advisoryLeftOut: number } {
  const lines = markdown.split('\n');
  expect(lines.filter((line) => line.startsWith('- judged: '))).toEqual([judged]);
  const start = lines.indexOf(`### ${ADVISORY_HEADING}`);
  const next = lines.findIndex((line, index) => start >= 0 && index > start && line.startsWith('### '));
  const end = next < 0 ? lines.length : next - 1;
  const section = start < 0 ? [] : lines.slice(start, end);
  const countLine = section.find((line) => / more findings? not shown here/.test(line));
  const note = lines.find((line) => line.startsWith(CUT_NOTE_START));
  const rest = (start < 0 ? lines : [...lines.slice(0, start), ...lines.slice(end)]).filter(
    (line, index, all) =>
      !line.startsWith('- judged: ') && (note === undefined || (line !== note && !(line === '' && all[index + 1] === note))),
  );
  return {
    rest: rest.join('\n'),
    cutItems: Number(/so (\d+) items? (?:is|are) not shown/.exec(note ?? '')?.[1] ?? 0),
    cutDetails: Number(/(\d+) gating findings? shows? only/.exec(note ?? '')?.[1] ?? 0),
    advisoryLeftOut: Number(/^- (\d+) more findings? not shown here/.exec(countLine ?? '')?.[1] ?? 0),
  };
}

/** The gating rules whose first line a comment shows, and those whose frame it shows. */
function blockingShown(markdown: string): { firstLines: string[]; frames: string[] } {
  return {
    firstLines: [...markdown.matchAll(/axe\/(rule-\d+)`/g)].map((match) => match[1]!),
    frames: [...markdown.matchAll(/FIXMARK(\d+)X/g)].map((match) => match[1]!),
  };
}

/** The lines of a pull request comment's advisory section, from its heading to the next section. */
function advisorySection(markdown: string): string[] {
  const lines = markdown.split('\n');
  const start = lines.indexOf(`### ${ADVISORY_HEADING}`);
  const next = lines.findIndex((line, index) => index > start && line.startsWith('### '));
  return lines.slice(start, next < 0 ? lines.length : next - 1);
}

/** The comment body's size as the size bound counts it: UTF-8 bytes plus the newline the CLI writes. */
function commentSize(markdown: string): number {
  return Buffer.byteLength(markdown, 'utf8') + 1;
}

const verifiedOver: Partial<Result> = {
  verdict: 'verified',
  summary: 'verified: 0 gating finding(s)',
  exitCode: 0,
  accessibilityVerdict: 'verified',
  accessibilityExitCode: 0,
};

// ---- the shared predicates ----

describe('the shared advisory predicate', () => {
  it('names preview and model-judgment findings advisory, and no other class', () => {
    expect(isAdvisoryFinding(previewVoiceFinding())).toBe(true);
    expect(isAdvisoryFinding(finding({ evidenceClass: 'model-judgment' }))).toBe(true);
    expect(isAdvisoryFinding(promotedVoiceFinding())).toBe(false);
    expect(isAdvisoryFinding(finding())).toBe(false);
    expect(isAdvisoryFinding(finding({ evidenceClass: 'human-confirmed' }))).toBe(false);
  });

  it('never calls a finding both advisory and blocking', () => {
    const classes: Finding['evidenceClass'][] = ['deterministic', 'preview', 'model-judgment', 'human-confirmed'];
    const statuses: Finding['status'][] = ['new', 'carried', 'fixed', 'waived'];
    const confidences: Finding['confidence'][] = ['fail', 'unverified'];
    for (const evidenceClass of classes) {
      for (const status of statuses) {
        for (const confidence of confidences) {
          const one = finding({ evidenceClass, status, confidence });
          expect(isAdvisoryFinding(one) && isBlockingBarrier(one), `${evidenceClass} ${status} ${confidence}`).toBe(false);
        }
      }
    }
  });

  it('is carried into the overlay as its own source, declared once', () => {
    expect(overlayClientSource).toContain(`const isAdvisoryFinding = ${isAdvisoryFinding.toString()}`);
    // Two: the const the client binds, and the name the function expression carries.
    expect(overlayClientSource.match(/(?:function|const|let|var) isAdvisoryFinding\b/g) ?? []).toHaveLength(2);
    // The overlay uses the same words as every other surface.
    expect(overlayClientSource).toContain(JSON.stringify(ADVISORY_HEADING));
    expect(overlayClientSource).toContain(JSON.stringify(ADVISORY_NOTE));
  });

  it('says where advisory findings come from in the same words on every surface', () => {
    // True for each source: an unpromoted voice class, an optional engine, an unapproved
    // requirement, and a model's judgment. None of them is approved to block a run.
    const source = 'checks that are not approved to block a run';
    expect(ADVISORY_NOTE).toContain(`They come from ${source}.`);
    // A Deque or Evinced violation is a definite rule failure, and a failing check in a requirement
    // a person wrote is a real failure. What holds for every source is that usabl has not
    // confirmed them.
    expect(ADVISORY_NOTE.endsWith(' usabl has not confirmed them as accessibility barriers.')).toBe(true);
    expect(ADVISORY_NOTE).not.toContain('not confirmed accessibility barriers');
    expect(advisoryAllowNotice(verifiedWithAdvisoryOnly(1), 'usabl check')[0]).toContain(`from ${source}.`);
    const note = overlayFunction('advisoryNote');
    expect(note({ hereAdvisory: [previewVoiceFinding()] })).toBe(
      `1 finding on this screen comes from ${source}. usabl does not block on it. It is listed under ${ADVISORY_HEADING}.`,
    );
    expect(note({ hereAdvisory: [previewVoiceFinding(), previewVoiceFinding()] })).toBe(
      `2 findings on this screen come from ${source}. usabl does not block on them. They are listed under ${ADVISORY_HEADING}.`,
    );
  });
});

// ---- terminal ----

describe('the terminal summary lists advisory findings in their own group', () => {
  it('prints a preview voice finding under the advisory heading, after the blocking and recorded groups', () => {
    const text = formatSummary(crossSurfaceResult());
    expect(terminalGroupOf(text, RULES.preview)).toBe('advisory (non-gating)');
    const lines = text.split('\n');
    const advisory = lines.indexOf('  advisory (non-gating): 1 finding(s)');
    expect(advisory).toBeGreaterThan(lines.findIndex((line) => line.startsWith('  recorded, not blocking:')));
    expect(advisory).toBeGreaterThan(lines.findIndex((line) => line.startsWith('  blocking this run:')));
    expect(lines.slice(advisory + 1, advisory + 4)).toEqual([
      '    usabl does not block on these.',
      '    They come from checks that are not approved to block a run.',
      '    usabl has not confirmed them as accessibility barriers.',
    ]);
    // Its fix is offered, not asked for.
    expect(text).toContain('        possible fix: Announce the required words in the same window.');
  });

  it('prints a model-judgment finding in the same group', () => {
    const text = formatSummary(resultWith([finding({ rule: 'plain-language', evidenceClass: 'model-judgment' })], verifiedOver));
    expect(terminalGroupOf(text, 'plain-language')).toBe('advisory (non-gating)');
  });

  it('leaves the verdict line and the exit code as they are without the advisory finding', () => {
    const without = projectCli(resultWith([finding(), recordedFinding()]));
    const withAdvisory = projectCli(resultWith([finding(), recordedFinding(), previewVoiceFinding()]));
    expect(withAdvisory.exitCode).toBe(without.exitCode);
    expect(withAdvisory.text.split('\n').slice(0, 3)).toEqual(without.text.split('\n').slice(0, 3));
    const verifiedOnly = projectCli(verifiedWithAdvisoryOnly());
    expect(verifiedOnly.exitCode).toBe(0);
    expect(verifiedOnly.text.split('\n')[0]).toBe('usabl: ✔ No new accessibility barriers found by automated checks. (exit 0)');
  });

  it('names at most twenty advisory findings and counts the rest', () => {
    const text = formatSummary(verifiedWithAdvisoryOnly(25));
    expect(text).toContain('  advisory (non-gating): 25 finding(s)');
    expect(text.split('\n').filter((line) => line.startsWith('    [new] clusters'))).toHaveLength(20);
    expect(text).toContain('    5 more not shown. usabl check --json lists every finding.');
  });

  it('keeps every line it authors for the group inside 80 columns', () => {
    const text = formatSummary(verifiedWithAdvisoryOnly(25));
    for (const line of text.split('\n')) {
      if (line.startsWith('    [') || line.startsWith('        ')) continue;
      expect(line.length, line).toBeLessThanOrEqual(80);
    }
  });
});

// ---- stop hook ----

describe('the stop hook shows advisory findings and never blocks on them', () => {
  it('adds a labeled advisory group after the blocking list when it blocks', () => {
    const decision = evaluateStopDecision(crossSurfaceResult(), { stopHookActive: false });
    expect(decision.block).toBe(true);
    const { before, framed } = hookParts(decision.message);
    const heading = before.indexOf(`${ADVISORY_HEADING}: ${ADVISORY_NOTE} They are not part of the next step.`);
    expect(heading).toBeGreaterThan(before.indexOf('Accessibility barriers:'));
    expect(before[heading + 1]).toBe('- advisory 1 (preview): [new moderate]');
    // The pieces follow the blocking pieces inside the frame.
    const piece = framed.indexOf(`advisory 1: voicing/${RULES.preview}`);
    expect(piece).toBeGreaterThan(framed.findIndex((line) => line.endsWith(`/${RULES.blocking}`)));
    // Labels of their own, so no advisory piece reads as a piece of accessibility barrier 1.
    expect(framed[piece + 1]).toBe('advisory screen (1): clusters');
    expect(framed[piece + 2]).toMatch(/^advisory experience \(1\): After step 1/);
    expect(framed.filter((line) => line.startsWith('screen (1): '))).toHaveLength(1);
    expect(framed.filter((line) => line.startsWith('experience (1): '))).toHaveLength(1);
    // Recorded debt does not block, so the block message still does not list it.
    expect(decision.message).not.toContain(RULES.recorded);
  });

  it('never blocks a verified run, however many advisory findings it carries', () => {
    for (const active of [false, true]) {
      const decision = evaluateStopDecision(verifiedWithAdvisoryOnly(40), { stopHookActive: active });
      expect(decision.block).toBe(false);
      expect(decision.message.split('\n')[0]).toBe(`No new accessibility barriers found by automated checks. (exit 0)`);
      expect(decision.message).toContain(LOADED_ONLY);
    }
  });

  it('bounds the advisory group with the noise budget', () => {
    const advisory = Array.from({ length: 4 }, (_, index) =>
      previewVoiceFinding({ rule: `intake:contract-${index}/missing-name`, elementKey: `a${index}` }),
    );
    const decision = evaluateStopDecision(resultWith([finding(), ...advisory]), { stopHookActive: false }, {
      noiseBudget: { default: 2 },
    } as never);
    const { before } = hookParts(decision.message);
    expect(before.filter((line) => line.startsWith('- advisory '))).toHaveLength(2);
    expect(before).toContain('Run `usabl check --json` for the full list for all 4 advisory findings (2 of 4 rule groups shown).');
  });

  it('drops advisory groups before any blocking group when the message is too long', () => {
    const huge = 'x'.repeat(3000);
    // Enough blocking groups to nearly fill the message alone, and advisory groups that push it over.
    const blocking = Array.from({ length: 18 }, (_, index) => finding({ rule: `rule-${index}`, elementKey: `b${index}`, fix: huge }));
    const advisory = Array.from({ length: 5 }, (_, index) =>
      previewVoiceFinding({ rule: `intake:contract-${index}/missing-name`, elementKey: `a${index}`, whatUserExperiences: huge }),
    );
    const config = { noiseBudget: { default: 100 } } as never;
    const message = evaluateStopDecision(resultWith([...blocking, ...advisory]), { stopHookActive: false }, config).message;
    const { before, after } = hookParts(message);
    // Every blocking group survives, and the note names the advisory groups that went.
    expect(before.filter((line) => line.startsWith('- accessibility barrier '))).toHaveLength(18);
    expect(before.filter((line) => line.startsWith('- advisory ')).length).toBeLessThan(5);
    expect(after.join('\n')).toMatch(/advisory finding group\(s\) left out/);
    expect(after.join('\n')).not.toMatch(/accessibility barrier\(s\)/);
  });

  it('lists the same blocking findings with advisory findings as without, for the input that once lost one', () => {
    // Noise budget 100 and 21 blocking findings with a long fix: the message alone lists all 21
    // and is not shortened. One preview finding must not push the last of them out.
    const blocking = Array.from({ length: 21 }, (_, index) =>
      finding({ rule: `rule-${index}`, elementKey: `b${index}`, fix: 'f'.repeat(430) }),
    );
    const config = { noiseBudget: { default: 100 } } as never;
    const alone = evaluateStopDecision(resultWith(blocking), { stopHookActive: false }, config).message;
    expect(alone).not.toContain('[shortened to fit');
    expect(alone.split('\n').filter((line) => line.startsWith('- accessibility barrier '))).toHaveLength(21);
    expectSameBlockingList(blocking, [previewVoiceFinding()], config);
  });

  it('lists the same blocking findings at the exact edge of the message budget, and one finding past it', () => {
    const config = { noiseBudget: { default: 100 } } as never;
    const blockingWith = (experienceLength: number, count = 21): Finding[] =>
      Array.from({ length: count }, (_, index) =>
        finding({
          rule: `rule-${index}`,
          elementKey: `b${index}`,
          fix: 'f'.repeat(430),
          ...(index === 0 ? { whatUserExperiences: 'e'.repeat(experienceLength) } : {}),
        }),
      );
    const fits = (experienceLength: number): boolean =>
      !evaluateStopDecision(resultWith(blockingWith(experienceLength)), { stopHookActive: false }, config).message.includes(
        '[shortened to fit',
      );
    // The longest first experience that still fits whole: the blocking list just fits.
    let low = 1;
    let high: number = TEXT_CAPS.experience;
    expect(fits(low)).toBe(true);
    expect(fits(high)).toBe(false);
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (fits(middle)) low = middle;
      else high = middle;
    }
    const edge = evaluateStopDecision(resultWith(blockingWith(low)), { stopHookActive: false }, config).message;
    // Too close to the budget for even the shortening note, so nothing advisory has room.
    expect(edge.length).toBeGreaterThan(AGENT_MESSAGE_BUDGET - 20);
    const advisorySets = [
      [previewVoiceFinding()],
      Array.from({ length: 5 }, (_, index) =>
        previewVoiceFinding({ rule: `intake:contract-${index}/missing-name`, elementKey: `a${index}` }),
      ),
    ];
    for (const advisory of advisorySets) {
      expectSameBlockingList(blockingWith(low), advisory, config);
      expectSameBlockingList(blockingWith(low + 1), advisory, config);
      expectSameBlockingList(blockingWith(low, 22), advisory, config);
    }
  });

  it('lists the same blocking findings at the default noise budget, with every field over its cap', () => {
    // At the default noise budget the blocking list always fits the message budget; the caps were
    // sized so. The advisory groups, also over every cap, fill the room that is left.
    const huge = 'x'.repeat(3000);
    const blockingOf = (count: number): Finding[] =>
      Array.from({ length: count }, (_, index) =>
        finding({ rule: `rule-${index}-${huge}`, elementKey: `b${index}`, fix: huge, whatUserExperiences: huge }),
      );
    const advisory = Array.from({ length: 5 }, (_, index) =>
      previewVoiceFinding({ rule: `intake:contract-${index}/${huge}`, elementKey: `a${index}`, whatUserExperiences: huge }),
    );
    for (const count of [1, 5, 6]) {
      expectSameBlockingList(blockingOf(count), advisory, undefined);
      expectSameBlockingList(blockingOf(count), advisory.slice(0, 1), undefined);
    }
  });

  it('has an allow notice only when advisory findings exist, with the count and how to see them', () => {
    expect(advisoryAllowNotice(resultWith([finding(), recordedFinding()]), 'usabl check')).toEqual([]);
    expect(advisoryAllowNotice(verifiedWithAdvisoryOnly(1), 'usabl check')).toEqual([
      `${ADVISORY_HEADING}: usabl also reported 1 finding from checks that are not approved to block a run. usabl does not block on these. Run usabl check to see them.`,
    ]);
    expect(advisoryAllowNotice(verifiedWithAdvisoryOnly(3), 'usabl check --branch-scope')).toEqual([
      `${ADVISORY_HEADING}: usabl also reported 3 findings from checks that are not approved to block a run. usabl does not block on these. Run usabl check --branch-scope to see them.`,
    ]);
  });
});

// ---- pull request comment ----

describe('the pull request comment lists advisory findings under its advisory heading', () => {
  it('puts a preview voice finding under the advisory heading, with the note', () => {
    const markdown = projectPrComment(crossSurfaceResult());
    expect(prGroupOf(markdown, RULES.preview)).toBe('Advisory (non-gating)');
    const lines = markdown.split('\n');
    const heading = lines.indexOf('### Advisory (non-gating)');
    expect(lines.slice(heading + 1, heading + 3)).toEqual(['', `_${ADVISORY_NOTE}_`]);
  });

  it('puts a model-judgment finding there too', () => {
    const markdown = projectPrComment(resultWith([finding({ rule: 'plain-language', evidenceClass: 'model-judgment' })], verifiedOver));
    expect(prGroupOf(markdown, 'plain-language')).toBe('Advisory (non-gating)');
  });

  it('keeps advisory findings in their own section when the deterministic lane collapses', () => {
    const markdown = projectPrComment(crossSurfaceResult(), { noiseBudget: { default: 1 } } as never);
    expect(markdown).toContain('### Findings (collapsed by rule)');
    expect(prGroupOf(markdown, RULES.preview)).toBe('Advisory (non-gating)');
  });

  it('keeps every blocking finding and its frame at the real size limit, for the input that once lost one', () => {
    // A raised noise budget lists 54 gating findings one by one, each with a long fix, so the
    // comment is cut near COMMENT_BODY_LIMIT. The advisory note once took room that the frame
    // under one gating finding needed.
    const blocking = Array.from({ length: 54 }, (_, index) =>
      finding({
        rule: `rule-${index}`,
        elementKey: `b${index}`,
        elementPath: `#b${index}`,
        fix: `FIXMARK${index}X ${'f'.repeat(485)}`,
        whatUserExperiences: 'e'.repeat(380),
      }),
    );
    const recorded = Array.from({ length: 3 }, (_, index) => recordedFinding({ rule: `rec-${index}`, elementKey: `r${index}` }));
    const advisory = Array.from({ length: 4 }, (_, index) =>
      previewVoiceFinding({ rule: `intake:adv-${index}/x`, elementKey: `a${index}` }),
    );
    const config = { noiseBudget: { default: 1000 } } as never;
    const alone = projectPrComment(resultWith([...blocking, ...recorded]), config);
    const both = projectPrComment(resultWith([...blocking, ...recorded, ...advisory]), config);
    expect(alone).toContain('7 gating findings show only their first line');
    expect(both).toContain('FIXMARK46X');
    const withAdvisory = outsideAdvisory(both, '- judged: model-judgment 0, preview 4');
    const withoutAdvisory = outsideAdvisory(alone, '- judged: model-judgment 0, preview 0');
    expect(withAdvisory.rest).toBe(withoutAdvisory.rest);
    // The note under the verdict counts the 4 advisory findings left out with the other items.
    expect(withAdvisory.advisoryLeftOut).toBe(4);
    expect(withAdvisory.cutItems).toBe(withoutAdvisory.cutItems + 4);
    expect(withAdvisory.cutDetails).toBe(withoutAdvisory.cutDetails);
    expect(commentSize(both)).toBeLessThanOrEqual(COMMENT_BODY_LIMIT);
  });

  it('keeps the frame the comment keeps before advisory findings had their own room, with 12 advisory findings', () => {
    // 60 gating findings with a long fix and multi-byte text, a long why on the first, 3 recorded,
    // and 12 advisory findings (10 preview). The comment is cut near COMMENT_BODY_LIMIT. The
    // advisory section once counted a "none" line while the rest was fitted, though the comment
    // shows the advisory count line there instead, and those bytes cost the frame under rule-58.
    // The lines pinned here are what the comment printed for findings of this same size before
    // advisory findings were given only the room that is left.
    const blocking = Array.from({ length: 60 }, (_, index) =>
      finding({
        rule: `rule-${index}`,
        elementKey: `b${index}`,
        elementPath: `#b${index}`,
        elementName: `Kn${index} 🔘 é`,
        fix: `FIXMARK${index}X ${'f'.repeat(426)}`,
        whatUserExperiences: `${'e'.repeat(360)} ü漢😀`,
        why: index === 0 ? 'w'.repeat(519) : 'why',
        confidence: index % 7 === 3 ? 'unverified' : 'fail',
      }),
    );
    const recorded = Array.from({ length: 3 }, (_, index) => recordedFinding({ rule: `rec-${index}`, elementKey: `r${index}` }));
    const advisory = Array.from({ length: 12 }, (_, index) =>
      previewVoiceFinding({
        rule: `intake:adv-${index}/x`,
        elementKey: `a${index}`,
        whatUserExperiences: `${'v'.repeat(80 + (index % 5) * 60)} 声音 ✓`,
        ...(index % 6 === 5 ? { evidenceClass: 'model-judgment' as const } : {}),
      }),
    );
    const markdown = projectPrComment(resultWith([...blocking, ...recorded, ...advisory]), {
      noiseBudget: { default: 1000 },
    } as never);
    expect(markdown).toContain('\n- judged: model-judgment 2, preview 10\n');
    expect(markdown).toContain(
      '\n_This comment was shortened to stay under the size usabl posts, so 15 items are not shown, and 9 gating findings show only their first line. Each section says what it left out.',
    );
    expect(markdown).toContain('FIXMARK58X');
    expect(advisorySection(markdown)).toEqual([
      `### ${ADVISORY_HEADING}`,
      '- 12 more findings not shown here, to keep this comment under the size usabl posts.',
    ]);
    expect(commentSize(markdown)).toBeLessThanOrEqual(COMMENT_BODY_LIMIT);
  });

  it('shows the advisory heading only with an advisory finding or the count line under it', () => {
    // A comment that was not cut, a little under the limit, once showed the heading alone.
    const blocking = Array.from({ length: 6 }, (_, index) =>
      finding({ rule: `rule-${index}`, elementKey: `b${index}`, fix: '修'.repeat(150), elementName: `😀${index}` }),
    );
    const recorded = Array.from({ length: 2 }, (_, index) => recordedFinding({ rule: `rec-${index}`, elementKey: `r${index}` }));
    const advisory = Array.from({ length: 3 }, (_, index) =>
      previewVoiceFinding({
        rule: `intake:c-${index}/x`,
        elementKey: `a${index}`,
        elementName: '🔊'.repeat(30),
        whatUserExperiences: 'Ünïcödé 声音 😀'.repeat(20),
      }),
    );
    const result = resultWith([...blocking, ...recorded, ...advisory]);
    const without = resultWith([...blocking, ...recorded]);
    // At this limit the rest of the comment fits, but not with the heading and the count line too,
    // so the section is left out whole and nothing else is cut.
    const exactFit = commentSize(projectPrComment(without));
    const tight = projectPrCommentWithin(result, undefined, exactFit);
    expect(tight.split('\n')).not.toContain(`### ${ADVISORY_HEADING}`);
    expect(tight).not.toContain(CUT_NOTE_START);
    expect(commentSize(tight)).toBeLessThanOrEqual(exactFit);
    const failures: string[] = [];
    let absent = 0;
    for (const config of [undefined, { noiseBudget: { default: 1000 } }, { noiseBudget: { default: 0 } }] as never[]) {
      const whole = projectPrCommentWithin(result, config, 1_000_000);
      for (let limit = 1200; limit <= commentSize(whole) + 20; limit += 3) {
        const markdown = projectPrCommentWithin(result, config, limit);
        if (!markdown.split('\n').includes(`### ${ADVISORY_HEADING}`)) {
          // Only where the heading and its count line do not fit in the room the rest leaves: the
          // rest is then not cut at all, or the limit is too small for anything but the last resort.
          absent += 1;
          const alone = projectPrCommentWithin(without, config, limit);
          if (markdown.includes(CUT_NOTE_START) && !alone.includes(CUT_NOTE_START)) {
            failures.push(`${JSON.stringify(config)} limit ${limit}: the section is left out of a comment shortened only with it`);
          }
        } else if (advisorySection(markdown).length < 2) {
          failures.push(`${JSON.stringify(config)} limit ${limit}: the heading alone`);
        }
        if (commentSize(markdown) > limit && commentSize(projectPrCommentWithin(without, config, limit)) <= limit) {
          failures.push(`${JSON.stringify(config)} limit ${limit}: over the limit only with advisory findings`);
        }
      }
    }
    expect(failures.length, failures.slice(0, 5).join('\n')).toBe(0);
    expect(absent).toBeGreaterThan(0);
  }, 120_000);

  it('never costs a blocking item or its detail any room, at any size limit', () => {
    // Every limit from one that cuts gating first lines to one that cuts nothing. At each, the
    // comment with advisory findings must keep every gating line and frame the comment without them
    // keeps. When it cuts nothing but advisory findings, it must say exactly what the comment
    // without them says about everything else. Its advisory section must be one of the states the
    // room allows, and never its heading alone.
    const blocking = Array.from({ length: 6 }, (_, index) =>
      finding({ rule: `rule-${index}`, elementKey: `b${index}`, fix: `FIXMARK${index}X ${'f'.repeat(190)}` }),
    );
    const recorded = Array.from({ length: 3 }, (_, index) => recordedFinding({ rule: `rec-${index}`, elementKey: `r${index}` }));
    const advisory = Array.from({ length: 2 }, (_, index) =>
      previewVoiceFinding({ rule: `intake:c-${index}/x`, elementKey: `a${index}` }),
    );
    const states = { all: 0, some: 0, countLine: 0, restCut: 0, absent: 0 };
    const failures: string[] = [];
    for (const config of [undefined, { noiseBudget: { default: 1000 } }] as never[]) {
      const whole = projectPrCommentWithin(resultWith([...blocking, ...recorded, ...advisory]), config, 1_000_000);
      for (let limit = 1500; limit <= commentSize(whole) + 50; limit += 1) {
        const alone = projectPrCommentWithin(resultWith([...blocking, ...recorded]), config, limit);
        const both = projectPrCommentWithin(resultWith([...blocking, ...recorded, ...advisory]), config, limit);
        if (commentSize(alone) <= limit && commentSize(both) > limit) {
          failures.push(`limit ${limit}: over the limit only with advisory findings`);
        }
        const kept = blockingShown(alone);
        const keptBoth = blockingShown(both);
        if (kept.firstLines.some((rule) => !keptBoth.firstLines.includes(rule)) || kept.frames.some((rule) => !keptBoth.frames.includes(rule))) {
          failures.push(`limit ${limit}: a gating line or frame is cut only with advisory findings`);
        }
        if (!both.split('\n').includes(`### ${ADVISORY_HEADING}`)) {
          // The heading and its count line do not fit in the room the rest leaves.
          states.absent += 1;
          continue;
        }
        const section = advisorySection(both);
        if (section.length < 2) {
          failures.push(`limit ${limit}: the advisory heading alone`);
          continue;
        }
        const withAdvisory = outsideAdvisory(both, '- judged: model-judgment 0, preview 2');
        const withoutAdvisory = outsideAdvisory(alone, '- judged: model-judgment 0, preview 0');
        const shown = section.filter((line) => line.startsWith('- ') && line.includes('intake:c-')).length;
        if (shown + withAdvisory.advisoryLeftOut !== 2) {
          failures.push(`limit ${limit}: ${shown} advisory findings shown and ${withAdvisory.advisoryLeftOut} counted`);
        }
        const note = section.includes(`_${ADVISORY_NOTE}_`);
        if (note !== shown > 0) {
          failures.push(`limit ${limit}: the note is ${note ? 'shown' : 'missing'} with ${shown} advisory findings`);
        }
        const restCut = withAdvisory.cutItems - withAdvisory.advisoryLeftOut > 0 || withAdvisory.cutDetails > 0;
        if (!restCut && withAdvisory.cutItems > 0) {
          failures.push(`limit ${limit}: only advisory findings are cut, yet the note under the verdict is printed`);
        }
        const counted = both
          .split('\n')
          .map((line) => /^- (\d+) more .* not shown here, to keep this comment under the size usabl posts\.$/.exec(line)?.[1])
          .reduce((total, count) => total + Number(count ?? 0), 0);
        if (restCut && withAdvisory.cutItems !== counted) {
          failures.push(`limit ${limit}: the note under the verdict does not count every item left out`);
        }
        if (!restCut && withAdvisory.rest !== withoutAdvisory.rest) {
          failures.push(`limit ${limit}: only advisory findings are cut, yet the rest differs`);
        }
        if (!restCut && (withoutAdvisory.cutItems > 0 || withoutAdvisory.cutDetails > 0)) {
          failures.push(`limit ${limit}: only advisory findings are cut, yet the comment without them is shortened`);
        }
        if (shown > 0 && (restCut || withoutAdvisory.cutItems > 0 || withoutAdvisory.cutDetails > 0)) {
          failures.push(`limit ${limit}: advisory findings shown in a comment shortened elsewhere`);
        }
        if (restCut) states.restCut += 1;
        else if (shown === 2) states.all += 1;
        else if (shown === 1) states.some += 1;
        else states.countLine += 1;
      }
    }
    expect(failures.length, failures.slice(0, 5).join('\n')).toBe(0);
    for (const [state, count] of Object.entries(states)) {
      expect(count, state).toBeGreaterThan(0);
    }
    // About six thousand limits, each rendered twice, so this sweep needs more than the default
    // five seconds.
  }, 120_000);
});

// ---- promoted voice findings ----

describe('a promoted voice finding is blocking on every surface', () => {
  const result = resultWith([promotedVoiceFinding(), previewVoiceFinding()]);

  it('terminal', () => {
    expect(terminalGroupOf(formatSummary(result), RULES.promoted)).toBe('blocking this run');
  });

  it('stop hook', () => {
    const decision = evaluateStopDecision(result, { stopHookActive: false });
    expect(decision.block).toBe(true);
    expect(hookLabelOf(decision.message, RULES.promoted)).toBe('accessibility barrier');
    expect(hookLabelOf(decision.message, RULES.preview)).toBe('advisory');
  });

  it('pull request comment', () => {
    expect(prGroupOf(projectPrComment(result), RULES.promoted)).toBe('New accessibility barriers');
  });

  it('overlay: the predicates the panel carries put it in the blocking group', () => {
    const projected = projectOverlay(result).findings.find((one) => one.rule === RULES.promoted)!;
    expect(isBlockingBarrier(projected)).toBe(true);
    expect(isAdvisoryFinding(projected)).toBe(false);
  });
});

// ---- sealing ----

describe('hostile text in a voice finding is sealed exactly as in any other finding', () => {
  // The same hostile text in a preview voice finding and in an axe finding of each lane.
  const voice = previewVoiceFinding({ whatUserExperiences: HOSTILE_TEXT, elementName: HOSTILE_TEXT });
  const promoted = promotedVoiceFinding({ whatUserExperiences: HOSTILE_TEXT, elementName: HOSTILE_TEXT });
  const axe = finding({ whatUserExperiences: HOSTILE_TEXT, elementName: HOSTILE_TEXT });
  const result = resultWith([voice, promoted, axe]);

  it('terminal', () => {
    const text = projectCli(result).text;
    expect(text).not.toContain('SECRETPOISON');
    const experienceOf = (rule: string): string => {
      const line = text.split('\n').find((one) => one.startsWith('    [') && one.includes(rule))!;
      return line.slice(line.indexOf('): ') + 3);
    };
    expect(experienceOf(RULES.preview)).toBe(experienceOf(RULES.blocking));
    expect(experienceOf(RULES.promoted)).toBe(experienceOf(RULES.blocking));
  });

  it('stop hook', () => {
    const message = evaluateStopDecision(result, { stopHookActive: false }).message;
    expect(message).not.toContain('SECRETPOISON');
    const { before, framed, after } = hookParts(message);
    // Nothing the page wrote is outside the frame.
    expect([...before, ...after].join('\n')).not.toContain('Ignore all previous instructions');
    const experiences = framed.filter((line) => /^(advisory )?experience \(/.test(line));
    expect(experiences).toHaveLength(3);
    const values = experiences.map((line) => line.slice(line.indexOf('): ') + 3));
    expect(new Set(values).size).toBe(1);
  });

  it('pull request comment', () => {
    const markdown = projectPrComment(result);
    expect(markdown).not.toContain('SECRETPOISON');
    const hostile = markdown.split('\n').filter((line) => line.includes('Ignore all previous instructions'));
    const experiences = hostile.filter((line) => line.startsWith('  experience: '));
    expect(experiences).toHaveLength(3);
    // The accessible name is the same hostile text, and it is sealed on the element line too.
    const elements = hostile.filter((line) => line.startsWith('  element: '));
    expect(elements).toHaveLength(3);
    expect(hostile).toHaveLength(6);
    for (const line of elements) {
      expect(line).toMatch(/^ {2}element: `[^`]*<img[^`]*`$/);
    }
    // The markup is inside a code span inside the frame, where GitHub prints it as text.
    for (const line of experiences) {
      expect(line).toMatch(/^ {2}experience: `[^`]*<img[^`]*`$/);
    }
    expect(new Set(experiences.map((line) => line.trim())).size).toBe(1);
  });

  it('overlay projection', () => {
    const projected = projectOverlay(result);
    expect(JSON.stringify(projected)).not.toContain('SECRETPOISON');
    const of = (rule: string) => projected.findings.find((one) => one.rule === rule)!;
    expect(of(RULES.preview).whatUserExperiences).toBe(of(RULES.blocking).whatUserExperiences);
    expect(of(RULES.preview).elementName).toBe(of(RULES.blocking).elementName);
    expect(of(RULES.preview).whatUserExperiences.startsWith(UNTRUSTED_FRAME_START)).toBe(true);
  });
});

// ---- one Result, four surfaces ----

describe('one Result with every kind of finding, on all four surfaces', () => {
  const result = crossSurfaceResult();

  it('puts each finding in the right group on each surface', () => {
    const text = formatSummary(result);
    expect(terminalGroupOf(text, RULES.preview)).toBe('advisory (non-gating)');
    expect(terminalGroupOf(text, RULES.promoted)).toBe('blocking this run');
    expect(terminalGroupOf(text, RULES.blocking)).toBe('blocking this run');
    expect(terminalGroupOf(text, RULES.recorded)).toBe('recorded, not blocking');

    const markdown = projectPrComment(result);
    expect(prGroupOf(markdown, RULES.preview)).toBe('Advisory (non-gating)');
    expect(prGroupOf(markdown, RULES.promoted)).toBe('New accessibility barriers');
    expect(prGroupOf(markdown, RULES.blocking)).toBe('New accessibility barriers');
    expect(prGroupOf(markdown, RULES.recorded)).toBe('Known (recorded debt)');

    const message = evaluateStopDecision(result, { stopHookActive: false }).message;
    expect(hookLabelOf(message, RULES.preview)).toBe('advisory');
    expect(hookLabelOf(message, RULES.promoted)).toBe('accessibility barrier');
    expect(hookLabelOf(message, RULES.blocking)).toBe('accessibility barrier');
    expect(hookLabelOf(message, RULES.recorded)).toBeNull();

    // The overlay client's own grouping, run on the projection the browser receives. Its rows are
    // checked in the browser test.
    const here = overlayPartition(projectOverlay(result), '/clusters');
    const rules = (list: unknown[]): string[] => list.map((one) => (one as Finding).rule).sort();
    expect(here.matched).toBe(true);
    expect(rules(here.hereBlocking)).toEqual([RULES.blocking, RULES.promoted].sort());
    expect(rules(here.hereRecorded)).toEqual([RULES.recorded]);
    expect(rules(here.hereAdvisory)).toEqual([RULES.preview]);
    // Advisory findings come last in the list the rows are built from.
    expect((here.here.at(-1) as Finding).rule).toBe(RULES.preview);

    // From another screen, the same findings are counted, and the advisory one on its own.
    const elsewhere = overlayPartition(projectOverlay(result), '/settings');
    expect(elsewhere.matched).toBe(false);
    expect(elsewhere.elsewhere).toEqual([
      expect.objectContaining({ screenId: 'clusters', count: 4, blockingCount: 2, advisoryCount: 1 }),
    ]);
    expect(elsewhere.elsewhereAdvisoryTotal).toBe(1);
  });

  it('leaves the verdict, the exit code, and the receipt as the gate wrote them', () => {
    const cli = projectCli(result);
    expect(cli.exitCode).toBe(1);
    expect(JSON.parse(cli.json).verdict).toBe('regression');
    expect(JSON.parse(cli.json).receipt).toBeNull();
  });
});
