import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';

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
    expect(await page.locator('#example').innerText()).toMatch(/Regression[\s\S]+Verified/i);
    expect(await page.locator('#start').innerText()).toContain(`usabl@${version}`);
    expect(await page.locator('body').innerText()).not.toContain('0.3.0-rc.1');
  }, false);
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
    await page.keyboard.press('ArrowLeft');
    expect(await example.getByRole('status').innerText()).toContain('Regression');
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
