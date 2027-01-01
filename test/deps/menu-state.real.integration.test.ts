import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ProviderContext } from '../../src/contracts/index.js'
import { makeRealBrowserDriver } from '../../src/deps/real.js'
import { checkPfKebabExpandedState } from '../../src/providers/rulepack/pf-kebab-expanded-state.js'
import { probeMenus } from '../../src/providers/rulepack/probes.js'
import { makeRulepackProvider } from '../../src/providers/rulepack/index.js'
import { draftsOf, gapsOf, testConfig } from '../helpers.js'
import { BROWSER_HOOK_LIMIT_MS, ONE_SCAN_LIMIT_MS } from '../support/timing.js'

// Time limits follow the rule in test/support/timing.ts. Each test opens one page and reads it.
describe.skipIf(process.env.USABL_INTEGRATION !== '1')('real menu state attributes', { timeout: ONE_SCAN_LIMIT_MS }, () => {
  const driver = makeRealBrowserDriver()
  let server: Server
  let url: string

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
        <html lang="en">
          <body>
            <button class="menu-toggle" type="button" aria-haspopup="menu" aria-expanded="false">
              Actions for policy-worker
            </button>
          </body>
        </html>`)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('menu state fixture failed to bind')
    }
    url = `http://127.0.0.1:${address.port}/`
  }, BROWSER_HOOK_LIMIT_MS)

  afterAll(async () => {
    await driver.close()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }, BROWSER_HOOK_LIMIT_MS)

  it('accepts false expanded and menu popup attributes from a real page', async () => {
    const page = await driver.open(url)
    try {
      await page.gotoReady()
      expect(await page.getAttribute('.menu-toggle', 'aria-expanded')).toBe('false')
      expect(await page.getAttribute('.menu-toggle', 'aria-haspopup')).toBe('menu')
      const context: ProviderContext = {
        page,
        screen: { id: 'deployments', url },
        config: testConfig(),
      }

      await expect(checkPfKebabExpandedState(context)).resolves.toEqual([])
    } finally {
      await page.close()
    }
  })

  // An element that is gone, such as a toggle a re-render removed, made the read wait for
  // Playwright's 30 second default. It is bounded like a click now, and a read that cannot finish
  // throws, so it is unknown and never reads as an absent attribute.
  it('gives up within the short bound on an element that is gone, and throws rather than return a value', async () => {
    const page = await driver.open(url)
    try {
      await page.gotoReady()
      const started = Date.now()
      const read = page.getAttribute('.gone-toggle', 'aria-expanded').then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
      const outcome = await read
      const elapsed = Date.now() - started
      expect('error' in outcome).toBe(true)
      expect(String((outcome as { error: unknown }).error)).toContain('aria-expanded')
      expect(elapsed).toBeLessThan(10_000)
    } finally {
      await page.close()
    }
  }, 40_000)
})

const shapes = [
  { version: '6.6.1', popup: false },
  { version: '6.7.0', popup: true },
]

// The menu probe in Chromium: a menu that mounts a moment after the click, a toggle that promises a
// menu and opens none, and a toggle whose menu is already open.
const MENU_PAGES: Record<string, string> = {
  // The menu mounts 150 ms after the click and focus stays on the toggle, so the probe must wait for
  // the menu and then report that focus did not move into it.
  '/late-menu': menuPage(
    `toggle.addEventListener('click', () => setTimeout(() => {
       toggle.setAttribute('aria-expanded', 'true');
       document.body.insertAdjacentHTML('beforeend', '<ul role="menu" id="menu"><li role="menuitem" tabindex="-1">Edit</li></ul>');
     }, 150));`,
  ),
  // The same at 800 ms, long after the click returns, so a probe that reads the menu at once always
  // misses it, whatever the load on the machine.
  '/later-menu': menuPage(
    `toggle.addEventListener('click', () => setTimeout(() => {
       toggle.setAttribute('aria-expanded', 'true');
       document.body.insertAdjacentHTML('beforeend', '<ul role="menu" id="menu"><li role="menuitem" tabindex="-1">Edit</li></ul>');
     }, 800));`,
  ),
  // The same, with focus moved into the menu when it mounts: a correct menu.
  '/late-menu-focus': menuPage(
    `toggle.addEventListener('click', () => setTimeout(() => {
       toggle.setAttribute('aria-expanded', 'true');
       document.body.insertAdjacentHTML('beforeend', '<ul role="menu" id="menu"><li role="menuitem" tabindex="-1">Edit</li></ul>');
       document.querySelector('#menu [role="menuitem"]').focus();
     }, 150));`,
  ),
  // aria-haspopup promises a menu, and the click opens nothing.
  '/no-menu': menuPage(''),
  // The menu stays in the page while it is closed, hidden with the hidden attribute. The click
  // shows it and moves focus into it: a correct menu.
  '/hidden-menu-focus': `<!doctype html><html lang="en"><head><title>Menu</title></head><body>
    <button id="toggle" type="button" aria-haspopup="menu" aria-expanded="false">Actions</button>
    <ul role="menu" id="menu" hidden><li role="menuitem" tabindex="-1">Edit</li></ul>
    <script>const toggle = document.getElementById('toggle'); const menu = document.getElementById('menu');
      toggle.addEventListener('click', () => { menu.hidden = false; toggle.setAttribute('aria-expanded', 'true'); menu.querySelector('[role="menuitem"]').focus(); });
      document.addEventListener('keydown', (event) => { if (event.key === 'Escape') { menu.hidden = true; toggle.setAttribute('aria-expanded', 'false'); toggle.focus(); } });</script>
  </body></html>`,
  // The toggle says it is expanded, and no menu is open.
  '/stuck-expanded': `<!doctype html><html lang="en"><head><title>Menu</title></head><body>
    <button id="toggle" type="button" aria-haspopup="menu" aria-expanded="true">Actions</button>
    <ul role="menu" id="menu" hidden><li role="menuitem" tabindex="-1">Edit</li></ul>
  </body></html>`,
  // The menu is open before the probe runs, and the click would close it.
  '/open-menu': `<!doctype html><html lang="en"><head><title>Menu</title></head><body>
    <button id="toggle" type="button" aria-haspopup="menu" aria-expanded="true">Actions</button>
    <ul role="menu" id="menu"><li role="menuitem" tabindex="-1">Edit</li></ul>
    <script>document.getElementById('toggle').addEventListener('click', () => document.getElementById('menu').remove());</script>
  </body></html>`,
};

function menuPage(script: string): string {
  return `<!doctype html><html lang="en"><head><title>Menu</title></head><body>
    <button id="toggle" type="button" aria-haspopup="menu" aria-expanded="false">Actions</button>
    <script>const toggle = document.getElementById('toggle');
      document.addEventListener('keydown', (event) => { if (event.key === 'Escape') { document.getElementById('menu')?.remove(); toggle.setAttribute('aria-expanded', 'false'); } });
      ${script}</script>
  </body></html>`;
}

describe.skipIf(process.env.USABL_INTEGRATION !== '1')('the PatternFly menu probe in Chromium', { timeout: ONE_SCAN_LIMIT_MS }, () => {
  const driver = makeRealBrowserDriver()
  let server: Server
  let base: string

  beforeAll(async () => {
    server = createServer((req, res) => {
      const html = MENU_PAGES[new URL(req.url ?? '/', 'http://127.0.0.1').pathname]
      res.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' })
      const popup = req.url?.endsWith('popup=true') ? 'aria-haspopup="menu"' : ''
      res.end(html?.replace('aria-haspopup="menu"', `data-ouia-component-type="PF6/MenuToggle" ${popup}`) ?? 'not found')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('menu probe fixture failed to bind')
    }
    base = `http://127.0.0.1:${address.port}`
  }, BROWSER_HOOK_LIMIT_MS)

  afterAll(async () => {
    await driver.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }, BROWSER_HOOK_LIMIT_MS)

  describe.each(shapes)('$version', ({ popup }) => {
    async function probe(path: string): Promise<{ drafts: Array<[string, string]>; menuOpen: boolean }> {
      const page = await driver.open(`${base}${path}?popup=${popup}`)
      try {
        await page.gotoReady()
        const drafts = await probeMenus({ page, screen: { id: 'menus', url: `${base}${path}` }, config: testConfig() })
        return {
          drafts: drafts.map((draft) => [draft.rule, draft.evidenceClass === 'preview' ? 'preview' : draft.confidence]),
          menuOpen: (await page.queryAll('#menu')).length > 0,
        }
      } finally {
        await page.close()
      }
    }

    it('checks a menu that mounts 150 ms after the click', async () => {
      expect((await probe('/late-menu')).drafts).toEqual([['pf-kebab-expanded-state', 'fail']])
      expect((await probe('/later-menu')).drafts).toEqual([['pf-kebab-expanded-state', 'fail']])
      expect((await probe('/late-menu-focus')).drafts).toEqual([])
    })

    it('gives advice only when a closed toggle promises a menu and opens none', async () => {
      expect((await probe('/no-menu')).drafts).toEqual(popup ? [['pf-kebab-expanded-state', 'preview']] : [])
    })

    it('checks a menu toggled with the hidden attribute, which stays in the page while closed', async () => {
      expect((await probe('/hidden-menu-focus')).drafts).toEqual([])
    })

    it('reports a toggle that says it is expanded while no menu is open as advice', async () => {
      expect((await probe('/stuck-expanded')).drafts).toEqual([['pf-kebab-expanded-state', 'preview']])
    })

    it('leaves a menu that is already open alone', async () => {
      expect(await probe('/open-menu')).toEqual({ drafts: [], menuOpen: true })
    })
  })
})

describe.skipIf(process.env.USABL_INTEGRATION !== '1')('PatternFly keyboard paths', { timeout: ONE_SCAN_LIMIT_MS }, () => {
  const driver = makeRealBrowserDriver()
  afterAll(() => driver.close(), BROWSER_HOOK_LIMIT_MS)

  async function runChecks(html: string) {
    const url = 'data:text/html,' + encodeURIComponent('<main class="pf-v6-c-page">' + html + '</main>')
    const page = await driver.open(url)
    try {
      await page.gotoReady()
      const output = await makeRulepackProvider().run({ page, screen: { id: 'controls', url }, config: testConfig() })
      expect(gapsOf(output)).toEqual([])
      return draftsOf(output)
    } finally {
      await page.close()
    }
  }

  async function check(html: string) {
    return (await runChecks(html)).map(d => [d.rule, d.evidenceClass, d.confidence])
  }

  function slowMenu(popup: boolean, reachable: boolean, signal = 'aria-expanded') {
    return `<button id="toggle" data-ouia-component-type="PF6/MenuToggle" ${popup ? 'aria-haspopup="menu"' : ''} aria-expanded="false">Open</button>
      <ul role="menu" hidden><li role="menuitem" tabindex="-1">Edit</li></ul>
      <script>
        const button = document.querySelector('button')
        const list = document.querySelector('ul')
        let open = false, loaded = false
        function show() {
          loaded = true
          if (!open) return
          list.hidden = false
          button.setAttribute('aria-expanded', 'true')
          button.removeAttribute('aria-busy')
          if (${reachable}) list.firstChild.focus()
        }
        button.onclick = () => {
          open = !open
          button.setAttribute('${signal}', String(open))
          if (!open) list.hidden = true
          else if (loaded && ${reachable}) show()
          else setTimeout(show, ${reachable ? 1500 : 1300})
        }
      </script>`
  }

  it('waits for a busy toggle before sending another key', async () => {
    expect(await check(slowMenu(true, true, 'aria-busy'))).toEqual([])
  })

  it('leaves an expanded toggle with no popup unverified', async () => {
    const html = `<button aria-haspopup="menu" aria-expanded="false" onclick="this.setAttribute('aria-expanded', 'true')">Open</button>`
    expect(await check(html)).toEqual([['pf-kebab-expanded-state', 'deterministic', 'unverified']])
  })

  it('opens a menu from the button inside a toggle wrapper', async () => {
    expect(await check(`<span aria-haspopup="menu" aria-expanded="false" data-ouia-component-type="PF6/MenuToggle">
      <button>Open</button></span><ul role="menu" hidden><li role="menuitem" tabindex="-1">Edit</li></ul>
      <script>document.querySelector('button').onclick = function () {
        this.parentElement.setAttribute('aria-expanded', 'true')
        document.querySelector('ul').hidden = false
        document.querySelector('li').focus()
      }</script>`)).toEqual([])
  })

  it('tracks the menu inserted before a visible listbox', async () => {
    expect(await check(`<button aria-haspopup="menu" aria-expanded="false">Open</button>
      <ul role="listbox"><li role="option">Books</li></ul>
      <script>document.querySelector('button').onclick = function () {
        this.setAttribute('aria-expanded', 'true')
        this.insertAdjacentHTML('afterend', '<ul role="menu"><li role="menuitem" tabindex="-1">Edit</li></ul>')
        document.querySelector('[role="menuitem"]').focus()
      }</script>`)).toEqual([])
  })

  function menu(key: string, reach: string, popup: boolean, state = 'aria-expanded="false"') {
    return `<button id="menuButton" data-ouia-component-type="PF6/MenuToggle" ${popup ? 'aria-haspopup="menu"' : ''} ${state}>Open</button>
    <ul id="list" role="menu" tabindex="-1" hidden><li id="item" role="menuitem" tabindex="${reach === 'Tab' ? 0 : -1}">Edit</li></ul>
    <script>
      const menuButton = document.getElementById('menuButton')
      const list = document.getElementById('list')
      const item = document.getElementById('item')
      function show() {
        list.hidden = false
        if (menuButton.hasAttribute('aria-expanded')) menuButton.setAttribute('aria-expanded', 'true')
        if ('${reach}' === 'active') { list.focus(); list.setAttribute('aria-activedescendant','item') }
        if ('${reach}' === 'container') list.focus()
        if ('${reach}' === 'body') menuButton.blur()
        if ('${reach}' === 'nested') item.innerHTML = '<ul role="menu"><li role="menuitem">Edit</li></ul>'
        if ('${reach}' === 'delayed') {
          setTimeout(() => item.focus(), 1500)
          document.addEventListener('keydown', e => { if (e.key === 'Tab') list.hidden = true })
        }
      }
      menuButton.onclick = event => { if (event.detail > 0) show() }
      menuButton.onkeydown = event => {
        if (event.code === 'Tab') return
        event.preventDefault()
        if (event.code === '${key}') show()
        if (event.code === 'ArrowDown' && '${reach}' === 'ArrowDown') item.focus()
      }
    </script>`
  }

  describe.each(shapes)('$version', ({ popup }) => {
    it('waits for the slow first opening without closing the menu', async () => {
      expect(await check(slowMenu(popup, true))).toEqual([])
    })

    it('blocks unreachable items in a slow menu', async () => {
      const drafts = await runChecks(slowMenu(popup, false))
      expect(drafts.map(d => [d.rule, d.evidenceClass, d.confidence])).toEqual(barrier)
      expect(drafts[0]?.whatUserExperiences).toContain('Neither Arrow Down nor Tab')
    })

    it('bounds activations on a screen with ten non-opening toggles', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button ${attrs} aria-expanded="false" onclick="document.body.append(document.createElement('i'))">More</button>`.repeat(10)
      const url = 'data:text/html,' + encodeURIComponent(html)
      const page = await driver.open(url)
      try {
        await page.gotoReady()
        const drafts = await probeMenus({ page, screen: { id: 'menus', url }, config: testConfig() })
        const activations = (await page.queryAll('i')).length
        expect(activations).toBeGreaterThan(0)
        expect(activations).toBeLessThanOrEqual(15)
        expect(activations).toBe(15)
        expect(drafts.filter(d => d.confidence === 'unverified')).toHaveLength(5)
        expect(drafts.some(d => d.confidence === 'unverified')).toBe(true)
      } finally {
        await page.close()
      }
    })

    const barrier = [['pf-kebab-expanded-state', 'deterministic', 'fail']]
    it.each([
      ['Enter', 'ArrowDown'], ['Space', 'Tab'], ['Enter', 'active'], ['ArrowDown', 'active'], ['Enter', 'delayed'],
    ])('opens with %s and reaches an item with %s', async (key, reach) => {
      expect(await check(menu(key, reach, popup))).toEqual([])
    })
    it.each([
      ['Enter', 'container'], ['Enter', 'body'], ['none', 'none'], ['none', 'nested'],
    ])('blocks a keyboard barrier with %s and %s', async (key, reach) => {
      expect(await check(menu(key, reach, popup))).toEqual(barrier)
    })
    it('blocks a mouse-only toggle that cannot take focus', async () => {
      const html = menu('none', 'none', popup).replace('<button', '<div role="button"').replace('</button>', '</div>')
      expect(await check(html)).toEqual(barrier)
    })
    it('blocks a mouse-only toggle wrapper that contains an unrelated button', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<div id="wrap" role="link" ${attrs}>Status: all <button id="clear" aria-label="Clear status">x</button></div>
        <div id="menu" role="menu" hidden><button role="menuitem">All</button></div>
        <script>
          const w = document.getElementById('wrap'), m = document.getElementById('menu');
          document.getElementById('clear').addEventListener('click', (e) => e.stopPropagation());
          w.addEventListener('click', () => { m.hidden = false; w.setAttribute('aria-expanded', 'true'); });
        </script>`
      expect(await check(html)).toEqual(barrier)
    })
    it('accepts a slow first-open menu whose expanded state flips only when the menu appears', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Actions</button>
        <div id="menu" role="menu" hidden><button id="first" role="menuitem">Edit</button></div>
        <script>
          const t = document.getElementById('toggle'), m = document.getElementById('menu'), f = document.getElementById('first');
          let loaded = false, fetching = false, wantOpen = false;
          function show() { m.hidden = false; t.setAttribute('aria-expanded', 'true'); f.focus(); }
          function hide() { m.hidden = true; t.setAttribute('aria-expanded', 'false'); }
          function activate() {
            wantOpen = !wantOpen;
            if (!wantOpen) { hide(); return; }
            if (loaded) { show(); return; }
            if (!fetching) {
              fetching = true;
              setTimeout(() => { loaded = true; if (wantOpen) show(); }, 1400);
            }
          }
          t.addEventListener('click', activate);
          t.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); } });
          document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { wantOpen = false; hide(); } });
        </script>`
      expect(await check(html)).toEqual([])
    })
    it('blocks a mouse-only toggle even when an unrelated listbox re-renders in place', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<div id="slot"><div role="listbox"><div role="option" tabindex="0">Existing</div></div></div>
        <button id="toggle" ${attrs}>Actions</button>
        <div id="menu" role="menu" hidden><button role="menuitem">Edit</button></div>
        <script>
          const slot = document.getElementById('slot'), t = document.getElementById('toggle'), m = document.getElementById('menu');
          setInterval(() => {
            const next = document.createElement('div');
            next.setAttribute('role', 'listbox');
            next.innerHTML = '<div role="option" tabindex="0">Existing</div>';
            slot.firstElementChild.replaceWith(next);
          }, 250);
          t.addEventListener('click', (e) => { if (e.detail > 0) { m.hidden = false; t.setAttribute('aria-expanded', 'true'); } });
        </script>`
      expect(await check(html)).toEqual(barrier)
    })
    it('accepts a menu toggle that opens a tree popup instead of a menu', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Folder</button>
        <div id="tree" role="tree" hidden><div role="treeitem" tabindex="0">Node</div></div>
        <script>
          const t = document.getElementById('toggle'), tree = document.getElementById('tree');
          t.addEventListener('click', () => { tree.hidden = false; t.setAttribute('aria-expanded', 'true'); });
        </script>`
      expect(await check(html)).toEqual([])
    })
    it('blocks a mouse-only toggle that opens a tree popup', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Folder</button>
        <div id="tree" role="tree" hidden><div role="treeitem" tabindex="0">Node</div></div>
        <script>
          const t = document.getElementById('toggle'), tree = document.getElementById('tree');
          t.addEventListener('click', (e) => { if (e.detail > 0) { tree.hidden = false; t.setAttribute('aria-expanded', 'true'); } });
        </script>`
      expect(await check(html)).toEqual(barrier)
    })
    it('accepts a working menu that replaces another open menu ignoring Escape', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="t1" ${attrs}>First</button><div id="m1" role="menu" hidden><button id="i1" role="menuitem">One</button></div>
        <button id="t2" ${attrs}>Second</button><div id="m2" role="menu" hidden><button id="i2" role="menuitem">Two</button></div>
        <script>
          const t1 = document.getElementById('t1'), m1 = document.getElementById('m1'), i1 = document.getElementById('i1');
          const t2 = document.getElementById('t2'), m2 = document.getElementById('m2'), i2 = document.getElementById('i2');
          t1.addEventListener('click', () => { m2.hidden = true; t2.setAttribute('aria-expanded', 'false'); m1.hidden = false; t1.setAttribute('aria-expanded', 'true'); i1.focus(); });
          t2.addEventListener('click', () => { m1.hidden = true; t1.setAttribute('aria-expanded', 'false'); m2.hidden = false; t2.setAttribute('aria-expanded', 'true'); i2.focus(); });
        </script>`
      expect(await check(html)).toEqual([])
    })
    it('blocks a mouse-only button offset inside a toggle wrapper', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<div id="wrap" style="display:flex;width:300px;justify-content:flex-end" ${attrs}>
          <button id="inner" style="width:40px">Open</button>
        </div>
        <div id="menu" role="menu" hidden><button role="menuitem">Edit</button></div>
        <script>
          const b = document.getElementById('inner'), w = document.getElementById('wrap'), m = document.getElementById('menu');
          b.addEventListener('click', (e) => { if (e.detail > 0) { m.hidden = false; w.setAttribute('aria-expanded', 'true'); } });
        </script>`
      expect(await check(html)).toEqual(barrier)
    })
    it('blocks a slow mouse-only button inside a toggle wrapper without closing it on a second click', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<span id="wrap" ${attrs}><button id="inner">Open</button></span>
        <div id="menu" role="menu" hidden><button role="menuitem">Edit</button></div>
        <script>
          const b = document.getElementById('inner'), w = document.getElementById('wrap'), m = document.getElementById('menu');
          let timer = null, open = false;
          b.addEventListener('click', (e) => {
            if (e.detail === 0) return;
            if (open || timer) { clearTimeout(timer); timer = null; open = false; m.hidden = true; w.setAttribute('aria-expanded', 'false'); return; }
            w.setAttribute('aria-expanded', 'true');
            timer = setTimeout(() => { timer = null; open = true; m.hidden = false; }, 1300);
          });
        </script>`
      expect(await check(html)).toEqual(barrier)
    })
    it('accepts a slow first-open tree popup whose expanded state flips late', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Folder</button>
        <div id="tree" role="tree" hidden><div id="item" role="treeitem" tabindex="0">Node</div></div>
        <script>
          const t = document.getElementById('toggle'), tree = document.getElementById('tree'), item = document.getElementById('item');
          let loaded = false, fetching = false, wantOpen = false;
          function show() { tree.hidden = false; t.setAttribute('aria-expanded', 'true'); item.focus(); }
          function hide() { tree.hidden = true; t.setAttribute('aria-expanded', 'false'); }
          function activate() {
            wantOpen = !wantOpen;
            if (!wantOpen) { hide(); return; }
            if (loaded) { show(); return; }
            if (!fetching) { fetching = true; setTimeout(() => { loaded = true; if (wantOpen) show(); }, 1400); }
          }
          t.addEventListener('click', activate);
          t.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); } });
          document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { wantOpen = false; hide(); } });
        </script>`
      expect(await check(html)).toEqual([])
    })
    it('accepts two exclusive portal menus sharing the same body path while ignoring Escape', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="t1" ${attrs}>First</button><button id="t2" ${attrs}>Second</button><div id="portal"></div>
        <script>
          const t1 = document.getElementById('t1'), t2 = document.getElementById('t2'), portal = document.getElementById('portal');
          function open(which, other, label) {
            other.setAttribute('aria-expanded', 'false');
            which.setAttribute('aria-expanded', 'true');
            portal.innerHTML = '';
            const m = document.createElement('div');
            m.setAttribute('role', 'menu');
            const b = document.createElement('button');
            b.setAttribute('role', 'menuitem');
            b.textContent = label;
            m.appendChild(b);
            portal.appendChild(m);
            b.focus();
          }
          t1.addEventListener('click', () => open(t1, t2, 'One'));
          t2.addEventListener('click', () => open(t2, t1, 'Two'));
        </script>`
      expect(await check(html)).toEqual([])
    })
    it('blocks a mouse-only menu toggle even when an unrelated treegrid loads late', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Actions</button>
        <div id="menu" role="menu" hidden><button role="menuitem">Edit</button></div>
        <div id="grid-host"></div>
        <script>
          const t = document.getElementById('toggle'), m = document.getElementById('menu');
          let scheduled = false;
          t.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !scheduled) {
              scheduled = true;
              setTimeout(() => { document.getElementById('grid-host').innerHTML = '<div role="treegrid"><div role="row"><div role="gridcell" tabindex="0">Cell</div></div></div>'; }, 300);
            }
          });
          t.addEventListener('click', (e) => { if (e.detail > 0) { m.hidden = false; t.setAttribute('aria-expanded', 'true'); } });
        </script>`
      expect(await check(html)).toEqual(barrier)
    })
    it('stays unverified when a toggle expands without opening its menu beside an inline menu that remounts', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Actions</button>
        <div id="inline-host"><div role="menu"><button role="menuitem">Always visible</button></div></div>
        <script>
          const t = document.getElementById('toggle'), host = document.getElementById('inline-host');
          t.addEventListener('click', () => {
            t.setAttribute('aria-expanded', 'true');
            host.innerHTML = '<div role="menu"><button role="menuitem">Always visible</button></div>';
          });
        </script>`
      const drafts = await runChecks(html)
      expect(drafts.map(d => [d.rule, d.confidence])).toEqual([['pf-kebab-expanded-state', 'unverified']])
    })
    it('passes a slow working dropdown beside a remounting listbox with unreachable options', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Actions</button>
        <div id="list-host"><div role="listbox"><div role="option" tabindex="-1">Item</div></div></div>
        <div id="menu-host"></div>
        <script>
          const t = document.getElementById('toggle'), listHost = document.getElementById('list-host'), menuHost = document.getElementById('menu-host');
          setInterval(() => {
            listHost.innerHTML = '<div role="listbox"><div role="option" tabindex="-1">Item</div></div>';
          }, 250);
          t.addEventListener('click', () => {
            t.setAttribute('aria-expanded', 'true');
            setTimeout(() => {
              menuHost.innerHTML = '<div role="menu"><button role="menuitem">Edit</button></div>';
              menuHost.querySelector('button').focus();
            }, 1400);
          });
        </script>`
      expect(await check(html)).toEqual([])
    })
    it('reports focus moving elsewhere instead of claiming Arrow Down and Tab ran when a tree popup focuses a search input', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Pick node</button>
        <div id="tree-host"></div>
        <script>
          const t = document.getElementById('toggle'), host = document.getElementById('tree-host');
          t.addEventListener('click', () => {
            t.setAttribute('aria-expanded', 'true');
            host.innerHTML = '<input id="tree-search" aria-label="Search"><div role="tree"><div role="treeitem" tabindex="-1">Root</div></div>';
            document.getElementById('tree-search').focus();
          });
        </script>`
      const drafts = await runChecks(html)
      expect(drafts.map(d => [d.rule, d.confidence])).toEqual([['pf-kebab-expanded-state', 'unverified']])
      expect(drafts[0]?.whatUserExperiences).toContain('another element')
      expect(drafts[0]?.why).not.toContain('Arrow Down and Tab')
      expect(drafts[0]?.why).toContain('another element')
    })
    it('stays unverified when a spinner shifts a remounted inline menu while a broken toggle expands', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<div id="app"><button id="toggle" ${attrs}>Actions</button>
        <div role="menu"><button role="menuitem">Always visible</button></div></div>
        <script>
          const app = document.getElementById('app'), t = document.getElementById('toggle');
          t.addEventListener('click', () => {
            t.setAttribute('aria-expanded', 'true');
            const old = app.querySelector('[role="menu"]');
            old.remove();
            const spinner = document.createElement('span');
            spinner.textContent = 'Loading';
            app.appendChild(spinner);
            const next = document.createElement('div');
            next.setAttribute('role', 'menu');
            next.innerHTML = '<button role="menuitem">Always visible</button>';
            app.appendChild(next);
          });
        </script>`
      const drafts = await runChecks(html)
      expect(drafts.map(d => [d.rule, d.confidence])).toEqual([['pf-kebab-expanded-state', 'unverified']])
    })
    it('passes a menu inserted ahead of a remounting listbox when Tab reaches its item', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<div id="app"><button id="toggle" ${attrs}>Actions</button>
        <div role="listbox"><div role="option" tabindex="-1">Item</div></div></div>
        <script>
          const app = document.getElementById('app'), t = document.getElementById('toggle');
          t.addEventListener('click', () => {
            t.setAttribute('aria-expanded', 'true');
            app.querySelector('[role="listbox"]').remove();
            const menu = document.createElement('div');
            menu.setAttribute('role', 'menu');
            menu.innerHTML = '<button role="menuitem">Edit</button>';
            const list = document.createElement('div');
            list.setAttribute('role', 'listbox');
            list.innerHTML = '<div role="option" tabindex="-1">Item</div>';
            app.appendChild(menu);
            app.appendChild(list);
          });
        </script>`
      expect(await check(html)).toEqual([])
    })
    it('passes when opening a toggle removes another expanded toggle from the page', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<div id="other-wrap"><button id="other" ${attrs} aria-expanded="true">Other</button>
        <div id="other-menu" role="menu"><button role="menuitem">Stay</button></div></div>
        <button id="toggle" ${attrs} aria-expanded="false">Actions</button>
        <div id="menu-host"></div>
        <script>
          const t = document.getElementById('toggle'), host = document.getElementById('menu-host');
          t.addEventListener('click', () => {
            document.getElementById('other-wrap')?.remove();
            t.setAttribute('aria-expanded', 'true');
            host.innerHTML = '<div role="menu" aria-label="Actions"><button role="menuitem">Edit</button></div>';
            host.querySelector('button').focus();
          });
        </script>`
      expect(await check(html)).toEqual([])
    })
    it('blocks a mouse-only toggle even when an unrelated listbox loads late', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Actions</button><div id="menu-host"></div><div id="list-host"></div>
        <script>
          const t = document.getElementById('toggle'), menuHost = document.getElementById('menu-host'), listHost = document.getElementById('list-host');
          t.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              setTimeout(() => { listHost.innerHTML = '<div role="listbox"><div role="option" tabindex="0">Late</div></div>'; }, 200);
            }
          });
          t.addEventListener('mousedown', () => {
            t.setAttribute('aria-expanded', 'true');
            menuHost.innerHTML = '<div role="menu"><button role="menuitem">Edit</button></div>';
            menuHost.querySelector('button').focus();
          });
        </script>`
      expect(await check(html)).toEqual(barrier)
    })
    it('blocks a mouse-only menu whose aria-expanded stays false', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Actions</button><div id="menu-host"></div>
        <script>
          const t = document.getElementById('toggle'), host = document.getElementById('menu-host');
          t.addEventListener('mousedown', () => {
            host.innerHTML = '<div role="menu"><button role="menuitem">Edit</button></div>';
            host.querySelector('button').focus();
          });
        </script>`
      expect(await check(html)).toEqual(barrier)
    })
    it('reports unverified when a menu opens on keyboard while aria-expanded stays false', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Actions</button><div id="menu-host"></div>
        <script>
          const t = document.getElementById('toggle'), host = document.getElementById('menu-host');
          t.addEventListener('click', () => {
            host.innerHTML = '<div role="menu"><div role="menuitem" tabindex="-1">Edit</div></div>';
          });
        </script>`
      const drafts = await runChecks(html)
      expect(drafts.map(d => [d.rule, d.confidence])).toEqual([['pf-kebab-expanded-state', 'unverified']])
    })
    it('stays unverified when another expanded toggle remounts while still expanded beside a remounting inline menu', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<div id="app">
        <div id="inline-host"><div role="menu"><button role="menuitem">Inline</button></div></div>
        <div id="other-host"><button id="other" ${attrs} aria-expanded="true">Other</button></div>
        <button id="toggle" ${attrs} aria-expanded="false">Actions</button></div>
        <script>
          const t = document.getElementById('toggle'), inlineHost = document.getElementById('inline-host'), otherHost = document.getElementById('other-host');
          t.addEventListener('click', () => {
            t.setAttribute('aria-expanded', 'true');
            otherHost.innerHTML = '<button id="other" ${attrs} aria-expanded="true">Other</button>';
            inlineHost.innerHTML = '<div role="menu"><button role="menuitem">Inline</button></div>';
          });
        </script>`
      const drafts = await runChecks(html)
      expect(drafts.map(d => [d.rule, d.confidence])).toEqual([['pf-kebab-expanded-state', 'unverified']])
    })
    it('reports unverified instead of mouse-only when a slow keyboard menu keeps aria-expanded false', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Open</button><div id="menu-host"></div>
        <script>
          const t = document.getElementById('toggle'), host = document.getElementById('menu-host');
          let open = false, loaded = false;
          function render() {
            host.innerHTML = open && loaded ? '<div role="menu"><button role="menuitem">Edit</button></div>' : '';
            if (open && loaded) host.querySelector('button').focus();
          }
          t.addEventListener('click', () => {
            open = !open;
            if (!loaded) setTimeout(() => { loaded = true; render(); }, 1500);
            render();
          });
          document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { open = false; render(); } });
        </script>`
      const drafts = await runChecks(html)
      expect(drafts.map(d => [d.rule, d.confidence])).toEqual([['pf-kebab-expanded-state', 'unverified']])
    })
    it('passes a correct slow dropdown even when an unrelated listbox loads after Enter', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" aria-expanded="false" ${popup ? 'aria-haspopup="menu"' : ''}`
      const html = `<button id="toggle" ${attrs}>Open</button><div id="menu-host"></div><div id="list-host"></div>
        <script>
          const t = document.getElementById('toggle'), menuHost = document.getElementById('menu-host'), listHost = document.getElementById('list-host');
          let open = false, loaded = false;
          function render() {
            const shown = open && loaded;
            t.setAttribute('aria-expanded', shown ? 'true' : 'false');
            menuHost.innerHTML = shown ? '<div role="menu"><button role="menuitem">Edit</button></div>' : '';
            if (shown) menuHost.querySelector('button').focus();
          }
          t.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') setTimeout(() => { listHost.innerHTML = '<div role="listbox" aria-label="Results"><div role="option" tabindex="0">Late</div></div>'; }, 2000);
          });
          t.addEventListener('click', () => {
            open = !open;
            if (!loaded) setTimeout(() => { loaded = true; render(); }, 1500);
            render();
          });
          document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { open = false; render(); } });
        </script>`
      expect(await check(html)).toEqual([])
    })
    it('blocks missing expanded state and skips disabled and hidden toggles', async () => {
      const attrs = `data-ouia-component-type="PF6/MenuToggle" ${popup ? 'aria-haspopup="menu"' : ''}`
      expect(await check(menu('Enter', 'active', popup, '') +
        `<button hidden ${attrs}></button><button disabled ${attrs}>Save</button><button aria-disabled="true" ${attrs}>More</button>`))
        .toEqual(barrier)
    })
  })

  it('accepts the corner and advises on row headers above a partial total', async () => {
    const drafts = await runChecks(`<table><tr><th>Name</th><th>Qty</th><th>Cost</th></tr>
      <tr><th>Book</th><td>1</td><td>10</td></tr><tr><th>Pen</th><td>1</td><td>3</td></tr>
      <tr><td colspan="2">Total</td><td>13</td></tr></table>`)
    expect(drafts.map(d => [d.rule, d.elementName, d.evidenceClass])).toEqual([
      ['pf-table-header-assoc', 'Book', 'preview'], ['pf-table-header-assoc', 'Pen', 'preview'],
    ])
  })

  it('advises on the row header in a footer total', async () => {
    const drafts = await runChecks(`<table><tr><th>Name</th><th>Cost</th></tr><tr><td>Book</td><td>13</td></tr>
      <tfoot><tr><th>Total</th><td>13</td></tr></tfoot></table>`)
    expect(drafts.map(d => [d.rule, d.elementName, d.evidenceClass])).toEqual([['pf-table-header-assoc', 'Total', 'preview']])
  })

  it.each(['none', 'presentation'])('ignores layout tables with role %s', async role => {
    expect(await check(`<table role="${role}"><tr><td>Prices</td><th>Cost</th></tr><tr><td>Book</td><td>13</td></tr></table>`)).toEqual([])
  })

  it.each(['hidden', 'style="display:none"', 'aria-hidden="true"'])('ignores a header row with %s', async hidden => {
    expect(await check(`<table><tr ${hidden}><th>Old</th><th>Price</th></tr>
      <tr><th>Name</th><th>Cost</th></tr><tr><td>Book</td><td>13</td></tr></table>`)).toEqual([])
  })

  it('advises when Chromium exposes a spanning row header along its data', async () => {
    const drafts = await runChecks('<table><tr><th rowspan="2">Sales</th><td>10</td></tr><tr><td>20</td></tr></table>')
    expect(drafts.map(d => [d.rule, d.role, d.evidenceClass])).toEqual([['pf-table-header-assoc', 'rowheader', 'preview']])
  })

  it.each([
    '<tr><td>Prices</td><th>Cost</th><td>Notes</td></tr><tr><td>Book</td><td>10</td><td>Sale</td></tr>',
    '<tr><td>Prices</td><th>Cost</th></tr><tr><td>Book</td><td>10</td></tr><tr><td colspan="2">Total 10</td></tr>',
    '<tr><td>Prices</td><th>Cost</th></tr><tr><td headers="other">Book</td><td>10</td></tr>',
    '<tr><th colspan="2">Sales</th></tr><tr><td>10</td><td>20</td></tr>',
    '<tr><td>Prices</td><th rowspan="2">Cost</th></tr><tr><td>Book</td></tr><tr><td>Pen</td><td>3</td></tr>',
  ])('blocks a header with ambiguous direction in %s', async rows => {
    expect(await check(`<table>${rows}</table>`)).toEqual([['pf-table-header-assoc', 'deterministic', 'fail']])
  })

  it.each([
    '<tr><td rowspan="2">Toy</td><th colspan="2">Mars</th><th colspan="2">Venus</th></tr>' +
    '<tr><th>Made</th><th>Sold</th><th>Made</th><th>Sold</th></tr>' +
    '<tr><td>Ball</td><td>5</td><td>2</td><td>4</td><td>3</td></tr>',
    '<tr><th>Sales</th><th>Costs</th></tr><tr><th>Net</th><th>Gross</th></tr><tr><td>10</td><td>15</td></tr>',
    '<tr><th>East</th><th>Books</th><td>10</td></tr><tr><th>West</th><th>Games</th><td>20</td></tr>',
  ])('blocks ambiguous header levels in %s', async rows => {
    const drafts = await check(`<table>${rows}</table>`)
    expect(drafts.slice(0, 2)).toEqual(Array(2).fill(['pf-table-header-assoc', 'deterministic', 'fail']))
  })

  it('gives advice for overlapping spans', async () => {
    const rows = '<tr><td>Book</td><td rowspan="2">10</td></tr><tr><th colspan="2">Total</th></tr>'
    expect(await check(`<table>${rows}</table>`)).toEqual([['pf-table-header-assoc', 'preview', 'fail']])
  })

  it.each([
    '<tr><th>Item</th><th>Cost</th></tr><tr><td>Book</td><td>10</td></tr><tr><td colspan="2">Total 10</td></tr>',
    '<tr><th>Name</th><th>Cost</th></tr><tr><th>Book</th><td>10</td></tr><tr><td colspan="2">Total 10</td></tr>',
    '<tr><th>Book</th><td>10</td></tr><tr><th>Pen</th><td>5</td></tr>',
    '<tr><td></td><th>Cost</th></tr><tr><th>Book</th><td>10</td></tr>',
    '<tr><th id="sales" colspan="2">Sales</th></tr><tr><td headers="sales">10</td><td headers="sales">20</td></tr>',
  ])('accepts simple or explicit headers in %s', async rows => {
    expect(await check(`<table>${rows}</table>`)).toEqual([])
  })

  it('accepts ordinary row and column headers and blocks a header with no assigned direction', async () => {
    expect(await check('<table><tr><th>Name</th><th>Value</th></tr><tr><th>Size</th><td>10</td></tr></table>')).toEqual([])
    expect(await check('<table><tr><td>Prices</td><th>Cost</th></tr><tr><td>Book</td><td>10</td></tr></table>'))
      .toEqual([['pf-table-header-assoc', 'deterministic', 'fail']])
  })
  it('advises on repeated action names and blocks an unnamed row action', async () => {
    expect(await check('<table><tr><td><button>Delete</button></td></tr><tr><td><button>Delete</button></td></tr><tr><td><button></button></td></tr></table>'))
      .toEqual([['pf-icon-button-name', 'deterministic', 'fail'], ['pf-row-action-name-unique', 'preview', 'fail'], ['pf-row-action-name-unique', 'preview', 'fail']])
  })
  it('requires labels on repeated toolbar roles and a live container for toast notifications', async () => {
    expect(await check('<div class="pf-v6-c-toolbar" role="toolbar"><button>Edit</button></div><div class="pf-v6-c-toolbar" role="toolbar" aria-label="Filters"><button>Filter</button></div><div class="pf-v6-c-alert-group pf-m-toast"><div class="pf-v6-c-alert">Saved</div></div>'))
      .toEqual([['pf-toast-live-region', 'deterministic', 'fail'], ['pf-toolbar-labeled-when-repeated', 'deterministic', 'fail']])
  })
})
