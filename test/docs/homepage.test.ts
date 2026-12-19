import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { PF_RULES } from '../../src/providers/rulepack/index.js';

const home = pathToFileURL(resolve('docs/index.html')).href;
const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser?.close();
});

async function onHomepage(check: (page: Page) => Promise<void>, javaScriptEnabled = true) {
  const page = await browser.newPage({ javaScriptEnabled, viewport: { width: 360, height: 800 } });
  try {
    page.setDefaultTimeout(4000);
    await page.goto(home);
    await check(page);
  } finally {
    await page.close();
  }
}

it('shows both recorded results without scripts and links the current npm package', async () => {
  await onHomepage(async page => {
    const release = page.locator(`a[href="https://www.npmjs.com/package/usabl/v/${version}"]`).first();
    expect(await release.isVisible()).toBe(true);
    expect(await page.getByRole('link', { name: 'usabl home' }).innerText()).toBe('usabl.');
    const notes = page.getByRole('link', { name: 'Release notes', exact: true });
    expect(await notes.getAttribute('href')).toBe(`https://github.com/usabl-dev/usabl/releases/tag/v${version}`);
    const sample = page.getByRole('figure', { name: 'Recorded checks on the usabl sample app' });
    expect(await sample.isVisible()).toBe(true);
    expect(await sample.innerText()).toMatch(/10 new findings[\s\S]+After repair, usabl verified/);
    expect(await sample.getByRole('radio').count()).toBe(0);
    expect(await page.locator('#example').innerText()).toMatch(/Regression[\s\S]+Verified/i);
    expect(await page.locator('#start').innerText()).toContain(`usabl@${version}`);
    expect(await page.locator('body').innerText()).not.toContain('0.3.0-rc.1');
  }, false);
}, 15_000);

it('shows the recorded sample app findings before and after repair by keyboard', async () => {
  await onHomepage(async page => {
    const scan = page.getByRole('figure', { name: 'Recorded checks on the usabl sample app' });
    const rows = scan.getByRole('listitem');
    const before = scan.getByRole('radio', { name: 'Before repair' });
    const after = scan.getByRole('radio', { name: 'After repair' });
    const summary = scan.getByRole('status');
    expect(await before.isChecked()).toBe(true);
    expect(await scan.locator('.run-summary').innerText()).toContain('4 screens, 10 new findings');
    expect(await rows.count()).toBe(4);
    expect(await rows.nth(0).innerText()).toMatch(/Deployments\s*9 new findings/);
    expect(await rows.nth(1).innerText()).toMatch(/Clusters\s*1 new finding/);
    expect(await rows.nth(2).innerText()).toMatch(/Overview\s*No new findings/);
    expect(await rows.nth(3).innerText()).toMatch(/Settings\s*No new findings/);
    expect(await summary.innerText()).toContain('Regression');
    await before.focus();
    await page.keyboard.press('ArrowRight');
    expect(await after.isChecked()).toBe(true);
    expect(await page.locator(':focus').getAttribute('id')).toBe(await after.getAttribute('id'));
    expect(await summary.innerText()).toContain('Verified');
    expect(await summary.innerText()).toContain('4 screens, 0 new findings');
    expect(await scan.locator('.run-summary').innerText()).toContain('4 screens, 0 new findings');
    expect((await rows.allInnerTexts()).filter(row => row.includes('No new findings'))).toHaveLength(4);
    expect(await scan.getByText('9 new findings').isVisible()).toBe(false);
    await page.keyboard.press('ArrowLeft');
    expect(await summary.innerText()).toContain('Regression');
    expect(await scan.getByText('9 new findings').isVisible()).toBe(true);
  });
}, 15_000);

it('switches the finding and its fix by keyboard without losing focus', async () => {
  await onHomepage(async page => {
    const example = page.locator('#example');
    const fixed = example.getByRole('radio', { name: 'Name restored' });
    const broken = example.getByRole('radio', { name: 'Name removed' });
    expect(await broken.isVisible()).toBe(true);
    expect(await broken.isChecked()).toBe(true);
    expect(await example.getByRole('status').innerText()).toContain('Regression');
    await broken.focus();
    await page.keyboard.press('ArrowRight');
    expect(await fixed.isChecked()).toBe(true);
    expect(await page.locator(':focus').getAttribute('id')).toBe(await fixed.getAttribute('id'));
    expect(await example.getByRole('status').innerText()).toContain('Verified');
    expect(await example.locator('#fixed-result').isVisible()).toBe(true);
    expect(await example.locator('#missing-result').isVisible()).toBe(false);
    await page.keyboard.press('ArrowLeft');
    expect(await example.locator('#missing-result').isVisible()).toBe(true);
    expect(await example.locator('#fixed-result').isVisible()).toBe(false);
    expect(await example.getByRole('status').innerText()).toContain('Regression');
  });
}, 15_000);

it('shows a focus outline on each selected label even without focus-visible', async () => {
  await onHomepage(async page => {
    for (const id of ['after', 'restored']) {
      await page.locator(`label[for="${id}"]`).click();
      expect(await page.locator(':focus').getAttribute('id')).toBe(id);
      expect(await page.evaluate("getComputedStyle(document.activeElement.labels[0]).outlineStyle")).toBe('solid');
      await page.keyboard.press('ArrowLeft');
      expect(await page.evaluate("getComputedStyle(document.activeElement.labels[0]).outlineStyle")).toBe('solid');
    }
  });
}, 15_000);

it('gives screen readers one complete status sentence for each selection', async () => {
  await onHomepage(async page => {
    for (const [group, first, fixed, broken] of [
      ['#sample', 'Before repair', 'Verified. 4 screens, 0 new findings.', 'Regression. 4 screens, 10 new findings.'],
      ['#example', 'Name removed', 'Verified. The button is named Clear filters.', 'Regression. The button has no accessible name.'],
    ] as const) {
      const section = page.locator(group);
      const status = section.getByRole('status');
      expect(await status.getAttribute('aria-live')).toBe('off');
      await section.getByRole('radio', { name: first }).focus();
      expect(await status.getAttribute('aria-live')).toBe('polite');
      await page.keyboard.press('ArrowRight');
      expect(await status.textContent()).toBe(fixed);
      await page.keyboard.press('ArrowLeft');
      expect(await status.textContent()).toBe(broken);
    }
  });
}, 15_000);

it('copies the setup commands exactly and keeps them available if copying fails', async () => {
  await onHomepage(async page => {
    const code = page.locator('#start pre code').first();
    const button = page.getByRole('button', { name: 'Copy installation commands' });
    expect(await button.isVisible()).toBe(true);
    const expected = await code.textContent();
    await page.evaluate(`Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async value => { window.copied = value; } }
    })`);
    await button.press('Enter');
    expect(await page.evaluate('window.copied')).toBe(expected);
    await page.evaluate(`Object.defineProperty(navigator, 'clipboard', {value: undefined})`);
    await button.press('Enter');
    expect(await page.locator('#copy-status').innerText()).toContain('manually');
    expect(await code.textContent()).toBe(expected);
  });
}, 15_000);

it('keeps homepage sections on the page and sends legacy bookmarks to the walkthrough', async () => {
  await onHomepage(async page => {
    await page.goto(home + '#start');
    expect(page.url()).toBe(home + '#start');
    await page.goto(home + '#p4');
    await page.waitForURL('**/usabl-walkthrough.html#p4');
    expect(await page.locator('#p4').count()).toBe(1);
  });
}, 15_000);

it('points every link within the page at one element that is not an icon', async () => {
  await onHomepage(async page => {
    // A link to an id the page lacks would send the reader to the walkthrough. An id shared
    // with an icon in the sprite would scroll to the icon, which has no place on the page.
    const links = await page.evaluate(`[...document.querySelectorAll('a[href^="#"]')].map(link => {
      const id = link.getAttribute('href').slice(1);
      const targets = [...document.querySelectorAll('[id]')].filter(element => element.id === id);
      return { id, count: targets.length, icon: targets.some(element => element.closest('svg') !== null) };
    })`) as Array<{ id: string; count: number; icon: boolean }>;
    expect(links.length).toBeGreaterThan(10);
    expect(links.filter(link => link.count !== 1 || link.icon)).toEqual([]);
    for (const id of ['browser', 'assistant', 'tests', 'cli', 'pull-request', 'design']) {
      expect(links.map(link => link.id)).toContain(id);
      expect(await page.locator(`#${id}`).getByRole('heading', { level: 3 }).count()).toBe(1);
    }
  });
}, 15_000);

it('loads each embedded screenshot and gives it a text alternative', async () => {
  await onHomepage(async page => {
    const shots = await page.evaluate(`Promise.all([...document.querySelectorAll('main img')].map(async image => {
      image.loading = 'eager';
      await image.decode();
      return { width: image.naturalWidth, alt: image.alt, caption: image.closest('figure')?.querySelector('figcaption')?.textContent ?? '' };
    }))`) as Array<{ width: number; alt: string; caption: string }>;
    expect(shots).toHaveLength(2);
    for (const shot of shots) {
      expect(shot.width).toBeGreaterThan(0);
      expect(shot.alt).toMatch(/usabl accessibility inspector/);
      expect(shot.caption.trim()).not.toBe('');
    }
  });
}, 15_000);

it('moves focus through the header in reading order at phone, tablet and desktop widths', async () => {
  await onHomepage(async page => {
    for (const width of [360, 760, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.getByRole('link', { name: 'usabl home' }).focus();
      const stops: Array<{ name: string; row: number; left: number }> = [];
      for (let stop = 0; stop < 8; stop += 1) {
        stops.push(await page.evaluate(`(() => {
          const link = document.activeElement;
          const box = link.getBoundingClientRect();
          return { name: link.closest('header') ? link.textContent.trim() : '', row: box.top + box.height / 2, left: box.left };
        })()`) as { name: string; row: number; left: number });
        await page.keyboard.press('Tab');
      }
      // The header shows eight links at every width. Each takes focus once.
      expect(stops.map(stop => stop.name).sort()).toEqual(
        ['Checks', 'Contribute', 'GitHub', 'Guides', 'Quick start', 'Security', 'Workflow', 'usabl.']);
      for (let index = 1; index < stops.length; index += 1) {
        const previous = stops[index - 1]!;
        const current = stops[index]!;
        const sameRow = Math.abs(current.row - previous.row) < 12;
        expect(sameRow ? current.left > previous.left : current.row > previous.row,
          `${width}px: focus went from ${previous.name} to ${current.name}`).toBe(true);
      }
    }
  });
}, 15_000);

it('states the same counts as the code and docs they come from', async () => {
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  const sentenceStart = (count: number) => words[count]!.replace(/^./, letter => letter.toUpperCase());
  const { dependencies } = JSON.parse(readFileSync('package.json', 'utf8')) as { dependencies: Record<string, string> };
  const axeCore = /^(\d+\.\d+)\./.exec(dependencies['axe-core']!)![1];
  const rhdsRules = readFileSync('src/providers/rhds/index.ts', 'utf8').match(/\{ name: 'rhds-[a-z-]+', run:/g)!.length;
  const threats = readFileSync('docs/threat-model.md', 'utf8').match(/^## Threat \d+:/gm)!.length;
  await onHomepage(async page => {
    const checks = await page.locator('#checks').innerText();
    expect(checks).toContain(`axe-core ${axeCore} checks`);
    expect(checks).toContain(`${sentenceStart(PF_RULES.length)} rules: focus moves into a dialog`);
    expect(checks).toContain(`${sentenceStart(rhdsRules)} rules for its elements`);
    const security = await page.locator('#security').innerText();
    expect(security).toContain(`names ${threats} threats`);
    expect(security).toContain(`${words[Object.keys(dependencies).length]} runtime dependencies`);
  });
}, 15_000);

it('opens the walkthrough only once when two bookmarks change in the same task', async () => {
  await onHomepage(async page => {
    const session = await page.context().newCDPSession(page);
    await session.send('Page.enable');
    const target = new URL('usabl-walkthrough.html#p4', home).href;
    const requests: string[] = [];
    session.on('Page.frameRequestedNavigation', event => {
      if (event.url === target) requests.push(event.url);
    });
    await Promise.all([
      page.waitForURL(target),
      page.evaluate("location.hash = 'start'; location.hash = 'p4'"),
    ]);
    expect(requests).toEqual([target]);
    expect(await page.locator('#p4').count()).toBe(1);
  });
}, 15_000);
