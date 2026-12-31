import axe from 'axe-core';
import { describe, expect, it } from 'vitest';
import type { Finding } from '../../src/contracts/index.js';
import { findingTitle, PROBLEM_WORDS } from '../../src/output/finding-title.js';
import { projectOverlay } from '../../src/surfaces/overlay-host.js';
import { finding, resultWith } from '../surfaces/advisory-fixture.js';

/** An axe finding: markup as evidence, no role and no name. */
const axeFinding = (html: string, over: Partial<Finding> = {}): Finding =>
  finding({
    rule: 'button-name',
    elementName: null,
    role: null,
    whatUserExperiences: 'Ensure buttons have discernible text',
    evidence: { extra: { html } },
    ...over,
  });

const element = (html: string, over: Partial<Finding> = {}): string => findingTitle(axeFinding(html, over)).element;
const problem = (over: Partial<Finding>): string => findingTitle(finding(over)).problem;

describe('the element in a finding title', () => {
  it('is the recorded name and role when the check read them', () => {
    expect(findingTitle(finding({ elementName: 'Save', role: 'button' })).element).toBe('Save button');
    expect(findingTitle(finding({ elementName: 'Main toolbar', role: 'toolbar' })).element).toBe('Main toolbar');
    expect(findingTitle(finding({ elementName: 'Save', role: null, evidence: {} })).element).toBe('Save');
  });

  it('comes from the markup when the check read no role and no name', () => {
    expect(element('<a href="/orders" class="nav">Dashboard</a>')).toBe('Dashboard link');
    expect(element('<h2><span>Open</span> orders</h2>')).toBe('Open orders heading');
    expect(element('<button aria-label="Close &amp; save"><svg></svg></button>')).toBe('Close & save button');
    expect(element('<div role="tab">Details</div>')).toBe('Details tab');
    expect(element('<p class="hint">Changes apply to every user.</p>')).toBe('text "Changes apply to every user."');
    expect(element('<a title="a > b" href="/x">Next</a>')).toBe('Next link');
  });

  it.each([
    ['<button>Save<br>changes</button>', 'Save changes button'],
    ['<a><div>Order 12</div><div>Shipped</div></a>', 'Order 12 Shipped link'],
    ['<h2><span class="pf-v6-screen-reader">Danger alert:</span>Could not save</h2>', 'Danger alert: Could not save heading'],
    ['<button><style-icon></style-icon> Save</button>', 'Save button'],
    ['<button><script-icon></script-icon> Save</button>', 'Save button'],
    ['<h3>3 item<!-- -->s</h3>', '3 items heading'],
    ['<a><span>$</span><span>12</span><span>.50</span></a>', '$12.50 link'],
    ['<button><u>S</u>ave</button>', 'Save button'],
    ['<a><mark>Dash</mark>board</a>', 'Dashboard link'],
    ['<button><svg><title>Close</title></svg>Save</button>', 'Close Save button'],
    ['<button>Save<img alt="x">all</button>', 'Save all button'],
    ['<button>\n  <u>S</u>ave\n</button>', 'Save button'],
    ['<a>\n  <mark>Dash</mark>board\n</a>', 'Dashboard link'],
    ['<h3>\n  3 item<!-- -->s\n</h3>', '3 items heading'],
    ['<button>\n  Save<br>changes\n</button>', 'Save changes button'],
  ])('keeps the words in %s readable', (html, expected) => {
    expect(element(html)).toBe(expected);
  });

  it.each([
    ['password', '<p>Password: <code class="pw">hunter2secret</code></p>'],
    ['client secret', '<p>client_secret=<span class="mono">hunter2secret</span></p>'],
    ['secret', '<p>Secret: <span data-x="1">hunter2secret</span></p>'],
    ['authorization', '<p>Authorization: <b>Bearer</b> hunter2secret</p>'],
    ['split JWT', '<p><span>eyJaaa.</span><span>bbb.</span><span>ccc</span></p>'],
    ['split JWT after a label', '<p>Value<span>eyJaaa.</span><span>bbb.</span><span>ccc</span></p>'],
  ])('redacts %s in the projected title after reading markup', (_, html) => {
    const title = projectOverlay(resultWith([axeFinding(html)])).findings[0]!.title.element;
    expect(title).not.toMatch(/hunter2secret|eyJaaa|bbb|ccc|class=|data-x=/);
    expect(title).toContain('[REDACTED]');
  });

  it('keeps only whole characters at the markup read limit', () => {
    expect(element(`<button>${' '.repeat(1991)}😀</button>`)).toBe('button');
  });

  it.each([
    '<!-- a > b -->',
    "<!-- it's here -->",
    '<style>.a{color:red}</style>',
    '<script>if (a < b) run()</script>',
  ])('leaves out %s', (hidden) => {
    expect(element(`<button>${hidden} Save</button>`)).toBe('Save button');
  });

  it.each(['file', 'date', 'color', 'month', 'time', 'week'])('names a %s input by type', (type) => {
    expect(element(`<input type="${type}">`)).toBe(`${type} input`);
  });

  it('uses a general name for an unknown input type', () => {
    expect(element('<input type="other">')).toBe('input field');
  });

  it.each([
    ['an inline tag', 'postgres://bob:<i>hunter2hunter2</i>@db/x'],
    ['a block tag', 'postgres://bob:<div>hunter2hunter2</div>@db/x'],
    ['a line break', 'postgres://bob:<br>hunter2hunter2@db/x'],
    ['an encoded delimiter', 'postgres://bob:hunter2hunter2&#64;db/x'],
    ['a long URL', `postgres://bob:<i>hunter2hunter2${'x'.repeat(60)}</i>@db/x`],
    ['a prefixed inline URL', '<span class="badge">1</span><span>https://h.test/cb?code=hunter2hunter2</span>'],
    ['a glued split URL', '_https://h.test/cb?code=hunter2h<i>unter2</i>'],
  ])('scrubs a password before shortening a title with %s', (_, url) => {
    const html = `<button>${url}</button>`;
    const title = projectOverlay(resultWith([axeFinding(html)])).findings[0]!.title.element;
    expect(title).not.toContain('hunter2hunter2');
    expect(element(html)).not.toContain('hunter2hunter2');
  });

  it('decodes decimal, hex and named entities once in text and attributes', () => {
    const encoded = 'It&#x27;s &#83;ave&#X1F600;&hellip; &amp;#39;';
    const expected = "It's Save😀… &#39; button";
    expect(element(`<button>${encoded}</button>`)).toBe(expected);
    expect(element(`<button aria-label="${encoded}"></button>`)).toBe(expected);
    expect(element('<button>&#x110000;&#55296;</button>')).toBe('�� button');
  });

  it('keeps whole emoji when shortening either part of the title', () => {
    const long = '😀'.repeat(80);
    expect(element(`<button>${long}</button>`)).toBe(`${'😀'.repeat(29)}… button`);
    expect(problem({ rule: 'other', whatUserExperiences: long })).toBe(`${'😀'.repeat(44)}…`);
  });

  it('is only the kind of element when there is no text for it', () => {
    expect(element('<button class="icon"></button>')).toBe('button');
    expect(element('<input type="checkbox">')).toBe('checkbox');
    expect(element('<input placeholder="Search">')).toBe('text field');
    expect(element('<img src="x.png">')).toBe('image');
    expect(element('<table><tr><td>Hinge</td></tr></table>')).toBe('table');
    expect(findingTitle(finding({ elementName: null, role: null, evidence: {} })).element).toBe('element');
    expect(findingTitle(finding({ elementName: null, role: 'toString', evidence: {} })).element).toBe('element');
  });

  it('is short however long the text is, and reads markup that was cut off', () => {
    const long = element(`<a href="/x">${'many words '.repeat(500)}</a>`);
    expect(long.length).toBeLessThanOrEqual(66);
    expect(long).toMatch(/words… link$/u);
    expect(element('<a href="/x">Next</a><span class="cut')).toBe('Next link');
    expect(element('<button data-note="never closed')).toBe('button');
  });
});

describe('the problem in a finding title', () => {
  it('gives the measured contrast as it was measured', () => {
    const contrast = (over: Partial<Finding>): string => problem({ rule: 'color-contrast', ...over });
    expect(contrast({ evidence: { extra: { axeData: { contrastRatio: 4.49 } } } })).toBe('contrast 4.49 to 1');
    expect(contrast({ evidence: {} })).toBe('low contrast');
    expect(contrast({ evidence: { extra: { axeData: { contrastRatio: 0 } } }, confidence: 'unverified' })).toBe(
      'contrast could not be measured',
    );
  });

  it('never states a problem that usabl did not confirm', () => {
    expect(problem({ rule: 'button-name' })).toBe('no accessible name');
    expect(problem({ rule: 'button-name', confidence: 'unverified' })).toBe('no accessible name, not confirmed');
    expect(problem({ rule: 'button-name', status: 'fixed' })).toBe('no accessible name, not seen in this run');
    expect(problem({ rule: 'some-rule', status: 'fixed' })).toBe('some-rule, not seen in this run');
  });

  it('is the first sentence of what a user experiences for any other rule', () => {
    const text = 'Focus stays behind the dialog. A keyboard user has to look for it.';
    expect(problem({ rule: 'pf-focus-into-dialog', whatUserExperiences: text })).toBe('Focus stays behind the dialog.');
    expect(problem({ rule: 'constructor', whatUserExperiences: 'x '.repeat(5_000) }).length).toBeLessThanOrEqual(90);
  });

  it('has short words, each for a rule that exists', () => {
    const axeRules = new Set(axe.getRules().map((rule) => rule.ruleId));
    for (const [rule, words] of Object.entries(PROBLEM_WORDS)) {
      expect(words.length, rule).toBeLessThanOrEqual(45);
      expect(words, rule).not.toMatch(/\.$/u);
      expect(axeRules.has(rule) || /^(docs|keyboard-walk|pf|rhds|voicing)[-/]/u.test(rule), rule).toBe(true);
    }
  });
});
