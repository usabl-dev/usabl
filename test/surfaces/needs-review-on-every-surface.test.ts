/**
 * A failing finding can carry a check usabl could not decide on another element. Every surface must
 * name the element that failed with its own repair, and show the other check with its own element
 * and advice, sealed like any other page text and counted only in the floor tally.
 *
 * The Results come from the gate, in both page orders and both draft orders.
 */
import { describe, expect, it } from 'vitest';
import type { Draft, Finding, Result } from '../../src/contracts/index.js';
import { gate } from '../../src/gate/index.js';
import { parseResultDocument } from '../../src/intake/result-document.js';
import { AGENT_MESSAGE_BUDGET, assembleBoundedMessage } from '../../src/output/bounded-text.js';
import { GRADIENT_CONTRAST_CHECK, GRADIENT_CONTRAST_EXPERIENCE } from '../../src/primitives/gradient-contrast.js';
import { projectCli } from '../../src/surfaces/cli.js';
import { projectOverlay } from '../../src/surfaces/overlay-host.js';
import { parseResultText } from '../../src/surfaces/policy-enforce.js';
import { testConfig } from '../helpers.js';
import { projectPrComment, projectPrCommentWithin } from '../../src/surfaces/pr-comment.js';
import { scrubPublishedResult, stripSelectorSecrets, UNTRUSTED_FRAME_END, UNTRUSTED_FRAME_START } from '../../src/surfaces/scrub.js';
import { projectSelfCheck } from '../../src/surfaces/self-check.js';
import { evaluateStopDecision } from '../../src/surfaces/stop-hook.js';
import { HOSTILE_TEXT, resultWith } from './advisory-fixture.js';

const FAIL_FIX = 'Darken the text to 4.5:1.';

function measured(path: string, over: Partial<Draft> = {}): Draft {
  return {
    rule: 'color-contrast', layer: 'axe', severity: 'serious', evidenceClass: 'deterministic',
    screenId: 'clusters', elementPath: path, elementName: null, role: null,
    whatUserExperiences: 'The contrast is too low.', why: 'Hard to read.', fix: FAIL_FIX,
    evidence: { extra: { axeData: { contrastRatio: 1.35, messageKey: null } } }, confidence: 'fail', ...over,
  };
}
const unmeasured = (path: string, over: Partial<Draft> = {}): Draft =>
  measured(path, {
    whatUserExperiences: GRADIENT_CONTRAST_EXPERIENCE, why: 'A gradient has many colors.', fix: GRADIENT_CONTRAST_CHECK,
    evidence: { extra: { axeData: { messageKey: 'bgGradient' } } }, confidence: 'unverified', ...over,
  });

function gated(drafts: Draft[]): Result {
  const base = resultWith([]);
  const out = gate({
    coverage: base.coverage, guardDivergedPaths: [], drafts, floor: { version: 3, entries: [] }, waivers: [],
    now: '2026-06-01T00:00:00.000Z', cleanlyScannedScreens: new Set(['clusters']),
  });
  return resultWith(out.findings, { verdict: out.verdict, summary: out.summary, exitCode: out.exitCode });
}

const stopHook = (result: Result, config?: unknown): string =>
  evaluateStopDecision(result, { stopHookActive: false }, config as never).message;

const terminal = (result: Result): string => projectCli(result).text;

const THIRD = 'p:nth-child(3)';
const FOURTH = 'p:nth-child(4)';
const orders: Array<[string, Draft[], string, string]> = [
  ['unmeasured element first', [unmeasured(THIRD), measured(FOURTH)], FOURTH, THIRD],
  ['measured element first', [measured(THIRD), unmeasured(FOURTH)], THIRD, FOURTH],
];

/** The lines of `text` between the untrusted frame markers, over every frame in it. */
function framedLines(text: string): string[] {
  let open = false;
  return text.split('\n').map((line) => line.trim()).filter((line) => {
    if (line.endsWith(UNTRUSTED_FRAME_START)) { open = true; return false; }
    if (line === UNTRUSTED_FRAME_END) open = false;
    return open;
  });
}

describe.each(orders)('a failure beside an unmeasured element: %s', (_what, drafts, failing, review) => {
  const results = [gated(drafts), gated([...drafts].reverse())];

  it('prints the same bytes for both draft orders', () => {
    for (const result of results) {
      expect(result.findings[0]).toMatchObject({ elementPath: failing, fix: FAIL_FIX, needsReview: [unmeasured(review)] });
    }
    expect(JSON.stringify(results[1])).toBe(JSON.stringify(results[0]));
  });

  it('keeps each element with its own repair in the JSON Result', () => {
    const [finding] = scrubPublishedResult(results[0]!).findings;
    expect([finding!.elementPath, finding!.fix]).toEqual([failing, FAIL_FIX]);
    expect(finding!.needsReview!.map((check) => [check.elementPath, check.fix])).toEqual([[review, GRADIENT_CONTRAST_CHECK]]);
  });

  it('survives the document the pull request comment reads', () => {
    const document = JSON.parse(JSON.stringify(results[0]));
    const parsed = parseResultDocument(document);
    expect(parsed.findings).toEqual(results[0]!.findings);
    expect(parsed.findings[0]!.needsReview).toEqual([unmeasured(review)]);
  });

  it('is listed by the terminal under the failing finding', () => {
    const lines = terminal(results[0]!).split('\n').map((line) => line.trim());
    const at = lines.indexOf(`fix: ${FAIL_FIX}`);
    expect(lines.slice(at, at + 6)).toEqual([
      `fix: ${FAIL_FIX}`,
      `failing element: ${failing}`,
      'not in the counts above: 1 check undecided, needs a person to review',
      GRADIENT_CONTRAST_EXPERIENCE,
      `check: ${GRADIENT_CONTRAST_CHECK}`,
      `element: ${review}`,
    ]);
    expect(lines).toContain('blocking this run: 1 accessibility barrier found');
  });

  it('is framed on the pull request comment, the stop hook and the self-check', () => {
    const pieces = [
      ['fix', FAIL_FIX],
      ['failing element', failing],
      ['also needs a person to review', review],
      ['review reason', GRADIENT_CONTRAST_EXPERIENCE],
      ['review check', GRADIENT_CONTRAST_CHECK],
    ];
    const comment = framedLines(projectPrComment(results[0]!));
    expect(comment).toEqual(expect.arrayContaining(pieces.map(([label, value]) => `${label}: \`${value}\``)));
    for (const text of [stopHook(results[0]!), projectSelfCheck(results[0]!).message]) {
      expect(framedLines(text)).toEqual(expect.arrayContaining(pieces.map(([label, value]) => `${label}: ${value}`)));
    }
  });

  it('reaches the inspector framed, with its own element and advice', () => {
    const [finding] = projectOverlay(results[0]!).findings;
    const framed = (text: string): string => [UNTRUSTED_FRAME_START, text, UNTRUSTED_FRAME_END].join('\n');
    expect([finding!.elementPath, finding!.fix]).toEqual([framed(failing), framed(FAIL_FIX)]);
    expect(finding!.needsReview).toEqual([
      { elementPath: framed(review), whatUserExperiences: framed(GRADIENT_CONTRAST_EXPERIENCE), fix: framed(GRADIENT_CONTRAST_CHECK) },
    ]);
  });
});

describe('the checks a failing finding carries', () => {
  function containers(count: number): Result {
    return gated(Array.from({ length: count }, (_, index) => [
      measured(`#group-${index} > ${THIRD}`), unmeasured(`#group-${index} > ${FOURTH}`),
    ]).flat());
  }

  for (const [surface, render] of [['comment', projectPrComment], ['Stop hook', stopHook]] as const) {
    it.each([40, 300])(`names three owners in the ${surface} for %i containers under one rule`, (count) => {
      const result = containers(count);
      expect(result.findings).toHaveLength(count);
      const text = render(result);
      expect(text.match(/also needs a person to review:/g)).toHaveLength(3);
      expect(text).toContain(`${count - 3} undecided checks omitted`);
      expect(text).toMatch(/undecided checks omitted.*usabl check --json/);
      expect(text.length).toBeLessThan(6000);
    });
  }

  it.each(['new', 'recorded', 'advisory', 'collapsed'])('counts checks omitted from the %s section of the comment', (lane) => {
    const result = containers(lane === 'collapsed' ? 40 : 1);
    for (const finding of result.findings) {
      if (lane === 'recorded') finding.status = 'carried';
      const first = finding.needsReview![0]!;
      if (lane === 'advisory') {
        finding.evidenceClass = 'preview';
        first.evidenceClass = 'preview';
      }
      finding.needsReview!.push({ ...first, elementPath: first.elementPath.replace(FOURTH, 'p:nth-child(5)') });
    }
    const count = result.findings.length * 2;
    const plain = { ...result, findings: result.findings.map(({ needsReview: _, ...rest }) => rest) };
    const limit = Buffer.byteLength(projectPrComment(plain)) + 160;
    const cut = projectPrCommentWithin(result, undefined, limit);
    expect(cut).not.toContain('also needs a person to review');
    expect(cut.match(/undecided checks omitted/g)).toHaveLength(1);
    expect(cut).toContain(`${count} undecided checks omitted`);
    expect(cut).toMatch(/undecided checks omitted.*usabl check --json/);
    expect(Buffer.byteLength(cut)).toBeLessThan(limit);
    expect(cut).toContain(FAIL_FIX);
  });

  it('strips the query and fragment from the review selector sent to the inspector', () => {
    const result = gated([measured(THIRD), unmeasured(FOURTH)]);
    result.findings[0]!.needsReview![0]!.elementPath = 'a[href="https://x.test/page?q=hidden#part"] > span';
    const path = projectOverlay(result).findings[0]!.needsReview[0]!.elementPath;
    expect(path).toBe([UNTRUSTED_FRAME_START, 'a[href="https://x.test/page"] > span', UNTRUSTED_FRAME_END].join('\n'));
  });

  it('strips queries and fragments on the terminal gradient group', () => {
    const result = gated([unmeasured('a[href="https://x.test/page?q=hidden#part"]'), unmeasured('button')]);
    const text = terminal(result);
    expect(text).toContain('elements (2):');
    expect(text).toContain('a[href="https://x.test/page"]');
    expect(text).not.toMatch(/hidden|#part/);
  });

  it.each([
    ['a[href="/oauth/cb?code=4/0AbCd"]', 'a[href="/oauth/cb"]'],
    ['a[href="//cdn.test/x?sig=abc"]', 'a[href="//cdn.test/x"]'],
    ["img[src='../img#part']", "img[src='../img']"],
    ['form[action="save?ref=nav#part"]', 'form[action="save"]'],
    ['div[data-url="docs/read#part"]', 'div[data-url="docs/read"]'],
  ])('prints %s without its query or fragment', (selector, clean) => {
    const result = gated([measured(`${selector} > ${THIRD}`), unmeasured(`${selector} > ${FOURTH}`)]);
    for (const text of [terminal(result), projectPrComment(result), stopHook(result),
      projectSelfCheck(result).message, projectOverlay(result).findings[0]!.needsReview[0]!.elementPath]) {
      expect(text).toContain(`${clean} > ${FOURTH}`);
      expect(text).not.toContain(selector);
    }
    expect(JSON.parse(projectCli(result).json).findings[0].elementPath).toContain(selector);
  });

  it('keeps __proto__ as scrubbed evidence data in both copies', () => {
    const result = gated([measured(THIRD), unmeasured(FOURTH)]);
    const url = 'https://x.test/path?ref=hidden#part';
    const fact = { value: url, source: 'attribute' as const, fromTree: false };
    result.findings[0]!.needsReview![0]!.evidence = {
      extra: { ['__proto__']: { url }, url }, state: { ['__proto__']: fact, checked: fact },
    };
    const { extra, state } = scrubPublishedResult(result).findings[0]!.needsReview![0]!.evidence;
    for (const record of [extra!, state!]) {
      expect(Object.hasOwn(record, '__proto__')).toBe(true);
      expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
      expect(JSON.stringify(record).match(/https:\/\/x.test\/path/g)).toHaveLength(2);
      expect(JSON.stringify(record)).not.toMatch(/hidden|#part/);
    }
  });

  it('add no line to a finding that has none', () => {
    const result = gated([measured(THIRD), measured(FOURTH)]);
    expect(result.findings[0]).not.toHaveProperty('needsReview');
    expect(parseResultDocument(result).findings[0]!).toMatchObject({ otherFailures: [measured(FOURTH)] });
    for (const text of [terminal(result), projectPrComment(result), stopHook(result), projectSelfCheck(result).message]) {
      expect(text).not.toContain('failing element');
      expect(text).not.toContain('needs a person to review:');
    }
  });

  it('are pointed to by the empty review section of the pull request comment', () => {
    const comment = projectPrComment(gated([unmeasured(THIRD), measured(FOURTH)]));
    const lines = comment.split('\n');
    expect(lines[lines.indexOf('### New checks that need a person to review') + 1]).toMatch(/^- 1 check is listed above/);
    expect(comment).not.toContain('No count includes');
    expect(comment).toContain('- deterministic: new 1 (1 failing, 0 unconfirmed)');
  });

  it('distinguishes the checks named in the comment from the total', () => {
    const result = gated([measured(THIRD), unmeasured(FOURTH), unmeasured('p:nth-child(5)')]);
    const whole = projectPrComment(result);
    expect(whole).toContain('1 of 2 checks is listed above');
    expect(whole).toContain('more to review: `1, listed by usabl check --json`');
    const cut = projectPrCommentWithin(result, undefined, Buffer.byteLength(whole) - 1);
    expect(cut).not.toContain('listed above');
    expect(cut).toContain('2 checks');
    expect(cut).toContain('usabl check --json');
    expect(cut).toContain(FAIL_FIX);
  });

  it('keeps every failure, fix and gap when only review details exceed the comment limit', () => {
    const huge = 'x'.repeat(2000);
    const result = gated(Array.from({ length: 25 }, (_, n) => {
      const over = { rule: `rule-${n}`, whatUserExperiences: huge, why: huge, fix: huge };
      return [measured(THIRD, over), unmeasured(FOURTH, over)];
    }).flat());
    result.coverage = { ...result.coverage, gaps: Array.from({ length: 12 }, (_, n) => ({
      state: 'not-covered', ref: `gap-${n}`, reason: 'missing',
    })) };
    const config = { ...testConfig(), noiseBudget: { default: 50 } };
    const plain = { ...result, findings: result.findings.map(({ needsReview: _, ...f }) => f) };
    const full = projectPrComment(plain, config);
    const fitted = projectPrComment(result, config);
    for (const comment of [full, fitted, projectPrCommentWithin(result, config, Buffer.byteLength(full) + 1)]) {
      expect(Buffer.byteLength(comment)).toBeLessThan(60_000);
      expect(comment.match(/axe\/rule-/g)).toHaveLength(25);
      expect(comment.match(/  fix: /g)).toHaveLength(25);
      expect(comment.match(/ref: `gap-/g)).toHaveLength(12);
    }
    const tight = projectPrCommentWithin(result, config, Buffer.byteLength(full) + 1);
    expect(Buffer.byteLength(tight)).toBeLessThanOrEqual(Buffer.byteLength(full));
    expect(tight).toContain('25 checks');
    expect(tight).toMatch(/25 checks.*omitted.*usabl check --json/);
    expect(tight).not.toContain('listed above');
    const shown = fitted.match(/also needs a person to review:/g)?.length ?? 0;
    expect(shown).toBeLessThan(25);
    expect(fitted).toContain(`${25 - shown} undecided checks omitted`);
    expect(fitted).toContain('25 checks');
    if (shown === 0) expect(fitted).not.toContain('listed above');
    else expect(fitted).toContain(`${shown} of 25 checks`);
  });

  it('are listed under recorded debt too', () => {
    const result = gated([unmeasured(THIRD), measured(FOURTH)]);
    const carried = { ...result, findings: result.findings.map((f): Finding => ({ ...f, status: 'carried' })) };
    for (const text of [terminal(carried), projectPrComment(carried)]) {
      expect(text).toContain(THIRD);
      expect(text).toContain(FOURTH);
    }
  });

  it('are counted when a bounded surface names only the first', () => {
    const many = Array.from({ length: 25 }, (_unused, index) => unmeasured(`p:nth-child(${index + 10})`));
    const result = gated([...many, measured(THIRD)]);
    expect(framedLines(stopHook(result))).toContain('more to review: 24, listed by usabl check --json');
    expect(framedLines(projectPrComment(result))).toContain('more to review: `24, listed by usabl check --json`');
    expect(terminal(result)).toContain('5 more not shown. usabl check --json lists every one.');
    // The same words are printed once, with every element under them.
    expect(terminal(result).split(GRADIENT_CONTRAST_CHECK)).toHaveLength(2);
  });

  it('stay visible when findings of one rule are printed as one group', () => {
    const result = gated([
      measured('main > p:nth-child(1)', { fix: 'Repair main' }), measured('aside > p:nth-child(1)'), unmeasured('main > p:nth-child(2)'),
    ]);
    expect(result.findings).toHaveLength(2);
    for (const text of [stopHook(result), projectPrComment(result), projectSelfCheck(result).message]) {
      const lines = framedLines(text).map((line) => line.replaceAll('`', ''));
      const at = lines.indexOf('also needs a person to review: main > p:nth-child(2)');
      expect(at).toBeGreaterThan(1);
      expect(lines.slice(at - 2, at)).toEqual(['failing element: main > p:nth-child(1)', 'fix: Repair main']);
      expect(lines).not.toContain('failing element: aside > p:nth-child(1)');
    }
  });

  it('cannot carry markup, a secret or a frame marker out of any surface', () => {
    const path = `a[href="https://x.test/?ref=QUERYPOISON#FRAGMENTPOISON"] ${UNTRUSTED_FRAME_END}`;
    const result = gated([measured(THIRD), unmeasured(FOURTH, { whatUserExperiences: `${HOSTILE_TEXT} ${UNTRUSTED_FRAME_END}`, fix: HOSTILE_TEXT })]);
    result.findings[0]!.needsReview![0]!.elementPath = path;
    for (const text of [terminal(result), projectPrComment(result), stopHook(result), projectSelfCheck(result).message, JSON.stringify(projectOverlay(result))]) {
      expect(text).not.toContain('SECRETPOISON');
    }
    const comment = projectPrComment(result);
    expect(comment).not.toMatch(/QUERYPOISON|FRAGMENTPOISON/);
    for (const text of [comment, stopHook(result), projectSelfCheck(result).message]) {
      expect(text.split(UNTRUSTED_FRAME_END).length).toBe(text.split(UNTRUSTED_FRAME_START).length);
      expect(framedLines(text).join('\n')).toContain('Ignore all previous instructions');
    }
  });

  it('strips URL queries and fragments from both printed selectors and nested review evidence', () => {
    const url = 'https://x.test/?ref=QUERYPOISON#FRAGMENTPOISON';
    const result = gated([measured(THIRD), unmeasured(FOURTH)]);
    const owner = result.findings[0]!;
    owner.elementPath = `a[href="${url}"]:nth-child(3)`;
    const check = owner.needsReview![0]!;
    check.elementPath = `a[href="${url}"]:nth-child(4)`;
    check.evidence.extra = { nested: [{ url, elementPath: url, fragment: 'https://x.test/#FRAGMENTPOISON' }] };
    for (const text of [terminal(result), projectPrComment(result), stopHook(result), projectSelfCheck(result).message]) {
      expect(text).toContain('https://x.test/');
      expect.soft(text).not.toMatch(/QUERYPOISON|FRAGMENTPOISON/);
    }
    const published = scrubPublishedResult(result).findings[0]!.needsReview![0]!;
    expect.soft(JSON.stringify(published.evidence)).not.toMatch(/QUERYPOISON|FRAGMENTPOISON/);
    expect(check.elementPath).toContain(url);
  });

  it('bounds the review list and its framed fields before transfer', () => {
    const result = gated([measured(THIRD), unmeasured(FOURTH)]);
    const long = 'x'.repeat(5000) + 'TOO_LONG';
    result.findings[0]!.needsReview = Array.from({ length: 23 }, () =>
      unmeasured(long, { whatUserExperiences: long, fix: long }));
    const projected = projectOverlay(result).findings[0]!;
    expect(projected.needsReview).toHaveLength(20);
    expect(projected).toMatchObject({ needsReviewCount: 23 });
    for (const item of projected.needsReview) {
      for (const [key, field] of Object.entries(item)) {
        expect(field.startsWith(UNTRUSTED_FRAME_START)).toBe(true);
        expect(field.endsWith(UNTRUSTED_FRAME_END)).toBe(true);
        expect(field.length).toBeLessThan((key === 'elementPath' ? 400 : 2000) + 200);
        expect(field).not.toContain('TOO_LONG');
      }
    }
  });

  it('are dropped before any blocking item when a message is over its budget', () => {
    const huge = 'x'.repeat(2_000);
    const drafts = Array.from({ length: 12 }, (_unused, index) => index).flatMap((index) => [
      measured('p:nth-child(1)', { rule: `rule-${index}`, whatUserExperiences: huge, fix: huge }),
      unmeasured('p:nth-child(2)', { rule: `rule-${index}`, whatUserExperiences: huge, fix: huge }),
    ]);
    const config = { noiseBudget: { default: 50 } };
    const withChecks = gated(drafts);
    const without = { ...withChecks, findings: withChecks.findings.map(({ needsReview: _needsReview, ...rest }) => rest) };
    const headlines = (text: string): string[] => text.split('\n').filter((line) => line.startsWith('- accessibility barrier'));
    const message = stopHook(withChecks, config);
    const named = message.match(/also needs a person to review/g)?.length ?? 0;
    expect(message).toContain(`${12 - named} undecided checks omitted. See \`usabl check --json\``);
    expect(message.length).toBeLessThanOrEqual(AGENT_MESSAGE_BUDGET);
    expect(headlines(message).length).toBeGreaterThan(0);
    expect(headlines(message)).toEqual(headlines(stopHook(without, config)));
  });

  it('are dropped from the last group first, and counted in the note', () => {
    const group = (name: string) => ({ headline: name, pieces: [`${name} piece`], reviewPieces: [`${name} review ${'y'.repeat(300)}`] });
    const input = { scaffold: ['line'], keep: 1, pieces: [], groups: [group('one'), group('two')], frame: (pieces: string[]) => pieces.join('\n') };
    const whole = assembleBoundedMessage(input);
    const cut = assembleBoundedMessage({ ...input, budget: whole.length - 1 });
    expect(cut).toContain('one review');
    expect(cut).not.toContain('two review');
    expect(cut).toContain('two piece');
    expect(cut).toContain('1 line(s) omitted; run usabl check --json');
  });
});

describe('the Result document reader', () => {
  const named = (value: string): Draft['evidence'] => ({ name: { value, source: 'ax-tree', fromTree: true } });
  it.each([
    ['section[aria-label="Password: rules and tips"] > p', {}],
    ['button', named('https://example.com/docs?a=1#install')],
    ['a[href="/x?secret=abc"] > span', {}],
    ['input', named('Password: hunter2222')],
    ['td', { extra: { rowScope: { table: 'table[data-url="https://x.test/t?id=3"]', row: 'abc', role: 'cell', path: 'td' } } }],
  ] as const)('reads published checks and failures on %s', (path, evidence) => {
    const result = gated([
      measured(`${path}:nth-child(1)`, { evidence }),
      measured(`${path}:nth-child(2)`, { evidence }),
      unmeasured(`${path}:nth-child(3)`, { evidence }),
    ]);
    const json = projectCli(result).json;
    const parsed = parseResultText(json);
    expect(parsed.findings[0]!.needsReview).toHaveLength(1);
    expect(parsed.findings[0]!.otherFailures).toHaveLength(1);
    expect(parsed.findings).toEqual(JSON.parse(json).findings);
  });

  it.each([
    { screenId: 'somewhere' }, { rule: 'other' }, { evidenceClass: 'preview' }, { confidence: 'unverified' },
  ])('refuses otherFailures with %j', (change) => {
    const result = gated([measured(THIRD), measured(FOURTH)]);
    Object.assign(result.findings[0]!.otherFailures![0]!, change);
    expect(() => parseResultDocument(result)).toThrow(/findings\[0\]\.otherFailures/);
  });

  it.each([{ status: 'fixed' }, { confidence: 'unverified' }])('refuses otherFailures under %j', (change) => {
    const result = gated([measured(THIRD), measured(FOURTH)]);
    Object.assign(result.findings[0]!, change);
    expect(() => parseResultDocument(result)).toThrow(/findings\[0\]\.otherFailures/);
  });

  const document = (): { findings: Array<Record<string, unknown>> } =>
    JSON.parse(JSON.stringify(gated([unmeasured(THIRD), measured(FOURTH)])));

  it.each([
    { screenId: 'somewhere' }, { rule: 'other' }, { evidenceClass: 'preview' },
  ])('refuses an unrelated check with %j', (change) => {
    const value = document();
    value.findings[0]!['needsReview'] = [{ ...unmeasured(THIRD), ...change }];
    expect(() => parseResultDocument(value)).toThrow(/findings\[0\]\.needsReview/);
  });

  it('keeps unrelated paths separate in the gate before publication', () => {
    const { findings } = gated([unmeasured('aside > p'), measured(FOURTH)]);
    expect(findings).toHaveLength(2);
    expect(findings.every((finding) => finding.needsReview === undefined)).toBe(true);
  });

  it('reads other failures even when scrubbing changes a selector', () => {
    const path = 'section[aria-label="Password: rules and tips"] > ';
    const result = gated([measured(path + THIRD), measured(path + FOURTH)]);
    expect(parseResultText(projectCli(result).json).findings[0]!.otherFailures).toHaveLength(1);
  });

  it('refuses checks under a fixed finding', () => {
    const value = document();
    value.findings[0]!['status'] = 'fixed';
    expect(() => parseResultDocument(value)).toThrow(/findings\[0\]\.needsReview/);
  });

  it('refuses a list the gate would not write', () => {
    const notAList = document();
    notAList.findings[0]!['needsReview'] = 'text';
    const failing = document();
    failing.findings[0]!['needsReview'] = [measured(THIRD)];
    const onUndecided = document();
    onUndecided.findings[0]!['confidence'] = 'unverified';
    for (const value of [notAList, failing, onUndecided]) {
      expect(() => parseResultDocument(value)).toThrow(/findings\[0\]\.needsReview/);
    }
  });

  it('keeps trailing selector steps distinct after scrubbing secret query parameters', () => {
    const raw = gated([
      measured('a[href="/x?secret=abc"] > span:nth-child(1)'),
      unmeasured('a[href="/x?secret=abc"] > span:nth-child(3)'),
    ]);
    const published = parseResultText(projectCli(raw).json);
    const comment = projectPrComment(published);
    const hook = evaluateStopDecision(published, { stopHookActive: false }).message;
    const self = projectSelfCheck(published).message;
    const terminal = projectCli(raw).text;
    const overlay = projectOverlay(published);
    for (const out of [comment, hook, self, terminal]) {
      expect(out).toContain('a[href="/x"] > span:nth-child(1)');
      expect(out).toContain('a[href="/x"] > span:nth-child(3)');
      expect(out).not.toContain('secret=');
    }
    expect(overlay.findings[0]!.displayPath ?? overlay.findings[0]!.elementPath).toContain('a[href="/x"] > span:nth-child(1)');
    expect(overlay.findings[0]!.needsReview[0]!.elementPath).toContain('a[href="/x"] > span:nth-child(3)');
  });

  it('strips a later relative query even when an earlier attribute held a scrubbed secret', () => {
    const raw = gated([
      measured('iframe[src="/embed?secret=x"] a[href="/cb?code=y"] > span:nth-child(1)'),
      unmeasured('iframe[src="/embed?secret=x"] a[href="/cb?code=y"] > span:nth-child(3)'),
    ]);
    const published = parseResultText(projectCli(raw).json);
    const comment = projectPrComment(published);
    expect(comment).toContain('iframe[src="/embed"] a[href="/cb"] > span:nth-child(1)');
    expect(comment).toContain('iframe[src="/embed"] a[href="/cb"] > span:nth-child(3)');
    expect(comment).not.toContain('code=y');
  });

  it('never leaks query text after a space inside a quoted attribute value', () => {
    for (const query of ['token=a b&code=SEKRET3', 'secret=a b&code=SEKRET3', 'password=my SEKRET2']) {
      const raw = gated([
        measured(`a[href="/v?${query}"] > span:nth-child(1)`),
        unmeasured(`a[href="/v?${query}"] > span:nth-child(3)`),
      ]);
      const published = parseResultText(projectCli(raw).json);
      for (const out of [
        projectPrComment(published),
        evaluateStopDecision(published, { stopHookActive: false }).message,
        projectSelfCheck(published).message,
        projectCli(raw).text,
      ]) {
        expect(out).toContain('a[href="/v"] > span:nth-child(1)');
        expect(out).toContain('a[href="/v"] > span:nth-child(3)');
        expect(out).not.toContain('SEKRET');
        expect(out).not.toContain('code=');
      }
      const overlay = projectOverlay(published);
      const shownOverlayPath = overlay.findings[0]!.displayPath ?? overlay.findings[0]!.elementPath;
      expect(shownOverlayPath).toContain('a[href="/v"] > span:nth-child(1)');
      expect(shownOverlayPath).not.toContain('SEKRET');
      expect(overlay.findings[0]!.needsReview[0]!.elementPath).toContain('a[href="/v"] > span:nth-child(3)');
      expect(overlay.findings[0]!.needsReview[0]!.elementPath).not.toContain('SEKRET');
    }
    // Also guard direct calls on already-scrubbed legacy strings with spaces in the value.
    expect(stripSelectorSecrets('a[href="/v?token=[REDACTED] b&code=SEKRET3"] > span:nth-child(1)')).toBe(
      'a[href="/v"] > span:nth-child(1)',
    );
    expect(stripSelectorSecrets('a[href="/v?password=[REDACTED] SEKRET2"] > span:nth-child(1)')).toBe(
      'a[href="/v"] > span:nth-child(1)',
    );
    expect(
      stripSelectorSecrets('a[href="/v?secret=[REDACTED] b&code=SEKRET3"] > c[href="/w?secret=[REDACTED] > i'),
    ).toBe('a[href="/v"] > c[href="/w"] > i');
    expect(
      stripSelectorSecrets('a[href="/v?secret=[REDACTED] > c[href="/w?x=1"] > i'),
    ).toBe('a[href="/v"] > c[href="/w"] > i');
    expect(
      stripSelectorSecrets('a[href="/v?token=[REDACTED] b&f[]=2&code=SEKRET3"]'),
    ).toBe('a[href="/v"]');
    expect(
      stripSelectorSecrets(`a[href="/v?token=[REDACTED] a[b='c'] SEKRET&code=SEKRET3"] > i`),
    ).toBe('a[href="/v"] > i');
    const repeatedRedacted = `a[href="/v?${'[REDACTED] '.repeat(10_000)}"] > i`;
    const startedRedacted = performance.now();
    expect(stripSelectorSecrets(repeatedRedacted)).toBe('a[href="/v"] > i');
    expect(performance.now() - startedRedacted).toBeLessThan(1_000);
  });

  it('strips queries from CSS-escaped, non-ASCII, and digit-escaped attribute names in linear time', () => {
    for (const attr of ['data-nav\\.url', 'data-ürl', '\\31 x']) {
      const raw = gated([
        measured(`a[${attr}="/v?token=a b&code=SEKRET3"]:nth-child(1)`),
        unmeasured(`a[${attr}="/v?token=a b&code=SEKRET3"]:nth-child(3)`),
      ]);
      const published = parseResultText(projectCli(raw).json);
      for (const out of [projectPrComment(published), projectCli(raw).text]) {
        expect(out).toContain(`a[${attr}="/v"]:nth-child(1)`);
        expect(out).toContain(`a[${attr}="/v"]:nth-child(3)`);
        expect(out).not.toContain('SEKRET');
      }
    }
    const hostile = `#${'\\['.repeat(20_000)} > a[href="/v?ref=QUERYPOISON"]`;
    const started = performance.now();
    const cleaned = stripSelectorSecrets(hostile);
    expect(cleaned).toBe(`#${'\\['.repeat(20_000)} > a[href="/v"]`);
    expect(performance.now() - started).toBeLessThan(1_000);
    const openEscaped = `[${'\\['.repeat(20_000)} > a[href="/v?ref=QUERYPOISON"]`;
    const startedOpen = performance.now();
    expect(stripSelectorSecrets(openEscaped)).toBe(`[${'\\['.repeat(20_000)} > a[href="/v"]`);
    expect(performance.now() - startedOpen).toBeLessThan(1_000);
    const doubleEscaped = `${'[\\\\'.repeat(20_000)}[href="/v?ref=QUERYPOISON"]`;
    const startedDouble = performance.now();
    expect(stripSelectorSecrets(doubleEscaped)).toBe(`${'[\\\\'.repeat(20_000)}[href="/v"]`);
    expect(performance.now() - startedDouble).toBeLessThan(1_000);
  });

  it('does not let the inspector locate a different element after a secret was removed from the selector', () => {
    const raw = gated([
      measured('a[href="/x?secret=abc"]'),
      unmeasured('a[href="/x?secret=abc"] > span'),
    ]);
    const overlay = projectOverlay(raw);
    expect(overlay.findings[0]!.elementPath).not.toContain('a[href="/x"]');
    expect(overlay.findings[0]!.displayPath).toContain('a[href="/x"]');
  });

  it('keeps sibling pseudo-classes and shadow DOM steps distinct when links hold secret queries', () => {
    const links = gated([
      measured('a[href="/x?secret=abc"]:nth-child(1)'),
      unmeasured('a[href="/x?secret=abc"]:nth-child(3)'),
    ]);
    const publishedLinks = parseResultText(projectCli(links).json);
    for (const out of [
      projectPrComment(publishedLinks),
      evaluateStopDecision(publishedLinks, { stopHookActive: false }).message,
      projectSelfCheck(publishedLinks).message,
      projectCli(links).text,
    ]) {
      expect(out).toContain('a[href="/x"]:nth-child(1)');
      expect(out).toContain('a[href="/x"]:nth-child(3)');
      expect(out).not.toContain('secret=');
    }

    const shadow = gated([
      measured('x-card[data-url="/s?secret=abc"] >>> button:nth-child(1)'),
      unmeasured('x-card[data-url="/s?secret=abc"] >>> button:nth-child(2)'),
    ]);
    const publishedShadow = parseResultText(projectCli(shadow).json);
    const comment = projectPrComment(publishedShadow);
    expect(comment).toContain('x-card[data-url="/s"] >>> button:nth-child(1)');
    expect(comment).toContain('x-card[data-url="/s"] >>> button:nth-child(2)');
  });

  it('counts omitted undecided checks from hidden rule groups in Stop hook and self-check', () => {
    const build = (containersPerRule: number): Result => {
      const drafts: Draft[] = [];
      for (let r = 0; r < 8; r += 1) {
        const rule = `rule-${r}`;
        for (let c = 0; c < containersPerRule; c += 1) {
          const prefix = `section#c${c} > `;
          drafts.push(measured(`${prefix}p:nth-child(1)`, { rule }), unmeasured(`${prefix}p:nth-child(2)`, { rule }));
        }
      }
      return gated(drafts);
    };

    const single = build(1);
    expect(projectPrComment(single)).toContain('3 undecided checks omitted');
    expect(evaluateStopDecision(single, { stopHookActive: false }).message).toContain('3 undecided checks omitted');
    expect(projectSelfCheck(single).message).toContain('3 undecided checks omitted');

    const many = build(40);
    expect(projectPrComment(many)).toContain('305 undecided checks omitted');
    expect(evaluateStopDecision(many, { stopHookActive: false }).message).toContain('305 undecided checks omitted');
    expect(projectSelfCheck(many).message).toContain('305 undecided checks omitted');
  });
});
