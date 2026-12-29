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
    expect(await sample.innerText()).toMatch(/10 new findings[\s\S]+After the fix, usabl verified/);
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
    const before = scan.getByRole('radio', { name: 'Before the fix' });
    const after = scan.getByRole('radio', { name: 'After the fix' });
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
    const fixed = example.getByRole('radio', { name: 'With a name' });
    const broken = example.getByRole('radio', { name: 'Without a name' });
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
      ['#sample', 'Before the fix', 'Verified. 4 screens, 0 new findings.', 'Regression. 4 screens, 10 new findings.'],
      ['#example', 'Without a name', 'Verified. The button is named Clear filters.', 'Regression. The button has no accessible name.'],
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

it('loads each embedded screenshot and gives it a short text alternative', async () => {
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
      // A screen reader reads a description in one piece, so the detail belongs in the caption.
      expect(shot.alt.length, shot.alt).toBeLessThanOrEqual(150);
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

it('starts with a skip link in the banner and lists the section links in the main navigation', async () => {
  await onHomepage(async page => {
    await page.keyboard.press('Tab');
    const skip = await page.evaluate(`(() => {
      const link = document.activeElement;
      return { text: link.textContent.trim(), inBanner: link.closest('header') !== null, top: link.getBoundingClientRect().top };
    })()`) as { text: string; inBanner: boolean; top: number };
    expect(skip.text).toBe('Skip to content');
    expect(skip.inBanner).toBe(true);
    expect(skip.top).toBeGreaterThanOrEqual(0);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    expect(await page.evaluate(`document.activeElement.closest('main') !== null && document.activeElement.textContent.trim()`))
      .toBe(`v${version} on npm`);
    const nav = page.getByRole('banner').getByRole('navigation', { name: 'Main' });
    expect(await nav.getByRole('list').count()).toBe(1);
    expect(await nav.getByRole('listitem').getByRole('link').count()).toBe(6);
    expect(await page.locator('#guides').getByRole('listitem').getByRole('link').count()).toBe(10);
  });
}, 15_000);

it('keeps the whole focus ring on screen at every Tab stop', async () => {
  await onHomepage(async page => {
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(home);
      const cut: string[] = [];
      let first = '';
      let stops = 0;
      for (; stops < 120; stops += 1) {
        await page.keyboard.press('Tab');
        const stop = await page.evaluate(`(() => {
          const control = document.activeElement;
          if (control === document.body) return null;
          // A radio is drawn by its label, and the label carries the ring.
          const shown = control.matches('input[type=radio]') ? control.nextElementSibling : control;
          const style = getComputedStyle(shown);
          const ring = style.outlineStyle === 'none' ? 0 : parseFloat(style.outlineWidth);
          const reach = ring + parseFloat(style.outlineOffset);
          const box = shown.getBoundingClientRect();
          return { key: control.outerHTML.slice(0, 120), name: (control.getAttribute('aria-label') || shown.textContent).replace(/\\s+/g, ' ').trim(),
            ring, above: reach - box.top, below: box.bottom + reach - innerHeight };
        })()`) as { key: string; name: string; ring: number; above: number; below: number } | null;
        if (!stop || stop.key === first) break;
        if (!first) first = stop.key;
        expect(stop.ring, `${width}px: ${stop.name}`).toBeGreaterThanOrEqual(2);
        if (stop.above > 0.5 || stop.below > 0.5) cut.push(`${width}px: ${stop.name}`);
      }
      expect(stops).toBeGreaterThan(50);
      // The browser scrolls a control into view, and its ring reaches past the control's own box.
      expect(cut).toEqual([]);
    }
  });
}, 30_000);

it('gives every link and button a target at least 24 pixels wide and tall', async () => {
  await onHomepage(async page => {
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      // WCAG 2.5.8 exempts a link inside a sentence, where the line of text sets its height.
      const small = await page.evaluate(`[...document.querySelectorAll('a[href], button, input[type=radio] + label')]
        .filter(target => target.getClientRects().length > 0)
        .filter(target => !(target.tagName === 'A' && target.parentElement.matches('p, li, dd')
          && [...target.parentElement.childNodes].some(node => node.nodeType === 3 && node.textContent.trim().length > 3)))
        .map(target => ({ name: (target.getAttribute('aria-label') || target.textContent).replace(/\\s+/g, ' ').trim(), box: target.getBoundingClientRect() }))
        .filter(({ box }) => box.width < 24 || box.height < 24)
        .map(({ name, box }) => name + ' ' + Math.round(box.width) + 'x' + box.height.toFixed(1))`) as string[];
      expect(small, `${width}px`).toEqual([]);
    }
  });
}, 15_000);

it('lets a reader double the size of every text style by zooming', async () => {
  await onHomepage(async page => {
    // Zoom on a 1280 pixel window divides the viewport width. Text sized only by the viewport
    // width stays the same size on screen, which fails WCAG 1.4.4.
    const styles = ['h1', 'h2', '.stop h3', '.kinds h3', '.pitch p', '.prose p', 'nav a', '.caption', '.out p'];
    const onScreen = async (zoom: number) => {
      await page.setViewportSize({ width: Math.round(1280 / zoom), height: 800 });
      return await page.evaluate(`${JSON.stringify(styles)}.map(style =>
        parseFloat(getComputedStyle(document.querySelector(style)).fontSize) * ${zoom})`) as number[];
    };
    const plain = await onScreen(1);
    const doubled = await onScreen(2);
    const reflowed = await onScreen(4);
    // The headline is the largest text, so it has the least room to grow. It doubles at 200 percent.
    expect(doubled[0]! / plain[0]!).toBeGreaterThanOrEqual(2);
    for (const [index, style] of styles.entries()) {
      expect(reflowed[index]! / plain[index]!, `${style} at 400 percent`).toBeGreaterThanOrEqual(2);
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
