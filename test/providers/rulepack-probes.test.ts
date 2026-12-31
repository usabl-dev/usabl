import { describe, expect, it } from 'vitest';
import type { AxNode, Draft, ElementRef, Page, ProviderContext } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { TEXT_CAPS } from '../../src/output/bounded-text.js';
import { makeRulepackProvider } from '../../src/providers/rulepack/index.js';
import { SEL } from '../../src/providers/rulepack/selectors.js';
import { draftsOf, gapsOf, testConfig } from '../helpers.js';
import { surfaceText } from '../support/surface-text.js';
import { REAL_TIMER_WAIT_LIMIT_MS } from '../support/timing.js';

const SCREEN = { id: 'clusters', url: 'http://127.0.0.1:5173/clusters' };

function element(selector: string): ElementRef {
  return { selector };
}

function axNode(name: string, role: string): AxNode {
  return { name, role, states: {} };
}

async function makeDialogContext(options: {
  openOnClick: boolean;
  focusMovesIntoDialog: boolean;
  focusReturnsToTrigger: boolean;
  // SEL.dialogTrigger also matches plain disclosure controls, which promise nothing about
  // dialogs. Default to the declared trigger, the case where a missing dialog is a finding.
  declaresDialog?: boolean;
}): Promise<ProviderContext> {
  const deps = makeFakeDeps();
  const page = await deps.browser.open(SCREEN.url);
  const trigger = element('#dialog-trigger');
  const dialog = element('#dialog');
  let isOpen = false;

  const scriptedPage: Page = Object.assign(page, {
    // A PatternFly page, so the pack runs.
    countEverywhere: async (selector: string) => (selector === SEL.pfMarker ? 1 : 0),
    queryAll: async (selector: string) => {
      if (selector === SEL.pfMarker) {
        return [{ selector: '.pf-v6-c-page' }];
      }
      if (selector === SEL.dialogTrigger) {
        return [trigger];
      }
      if (selector === SEL.dialog) {
        return isOpen ? [dialog] : [];
      }
      return [];
    },
    axAt: async (selector: string) => {
      if (selector === trigger.selector) {
        return axNode('Open details', 'button');
      }
      if (selector === dialog.selector) {
        return axNode('Details modal', 'dialog');
      }
      return null;
    },
    getAttribute: async (selector: string, name: string) => {
      if (selector === trigger.selector && name === 'aria-haspopup') {
        return options.declaresDialog === false ? null : 'dialog';
      }
      return null;
    },
    click: async (selector: string) => {
      if (selector === trigger.selector && options.openOnClick) {
        isOpen = true;
      }
    },
    press: async (key: string) => {
      if (key === 'Escape') {
        isOpen = false;
      }
    },
    activeElementWithin: async (selector: string) =>
      (selector === dialog.selector || selector === SEL.dialog) && isOpen && options.focusMovesIntoDialog,
    activeElementIs: async (selector: string) =>
      selector === trigger.selector && !isOpen && options.focusReturnsToTrigger,
  });

  return {
    page: scriptedPage,
    screen: SCREEN,
    config: testConfig(),
  };
}

async function makeMenuContext(options: {
  menuAppearsOnEnter: boolean;
  focusMovesIntoMenu: boolean;
  // When true, a second always-present menu sits ahead of the opened one in query order.
  // Checking only menus[0] would miss focus that moved into the opened menu.
  staleMenuAhead?: boolean;
  // When true, keyboard focus sits inside the stale menu, not the one this toggle opens. Accepting
  // that as success would be a false pass: focus never reached this toggle's own menu.
  focusInStaleMenu?: boolean;
  // The toggle's aria-haspopup and aria-expanded values, or null when it does not set them.
  haspopup?: string | null;
  expanded?: string | null;
  // How many reads of the menus after activation see no menu yet, as when a menu mounts late.
  menuMountsAfterReads?: number;
  // When true, the menu stays in the page while it is closed, hidden from assistive technology,
  // and activation exposes it, as a menu toggled with the hidden attribute is.
  menuStaysInPage?: boolean;
  // When true, the toggle's menu is open and exposed before the probe runs.
  menuOpenBefore?: boolean;
  // The toggle's aria-controls value, and whether the element it names is exposed.
  controls?: string;
  controlsExposed?: boolean;
  // Focus stays on the toggle unless the page moves it elsewhere.
  focusOutsideMenuOn?: 'toggle' | 'elsewhere';
  // What one Tab from the toggle would do: move focus to the first menu item, or move it on to a
  // control outside the menu, so the items cannot be reached that way.
  tabFromToggle?: 'reaches-items' | 'leaves-menu';
  // Every key the probe presses and every Tab it sends, in order.
  keys?: string[];
  // What happens on the next item read after the probe checks the toggle.
  afterWait?: 'focus-arrives' | 'menu-read-fails';
}): Promise<ProviderContext> {
  const deps = makeFakeDeps();
  const page = await deps.browser.open(SCREEN.url);
  const toggle = element('#menu-toggle');
  const staleMenu = element('#stale-menu');
  const menu = element('#menu');
  let isOpen = options.menuOpenBefore ?? false;
  let readsAfterEnter = 0;
  // Set only when a Tab moves focus: into the menu, or away from the toggle.
  let tabbedIntoMenu = false;
  let tabbedAway = false;
  // Set when the probe first reads whether focus is on the toggle.
  let lookedAtToggle = false;

  const scriptedPage: Page = Object.assign(page, {
    // A PatternFly page, so the pack runs.
    countEverywhere: async (selector: string) => (selector === SEL.pfMarker ? 1 : 0),
    queryAll: async (selector: string) => {
      if (selector === SEL.pfMarker) {
        return [{ selector: '.pf-v6-c-page' }];
      }
      if (selector === SEL.menuToggle) {
        return [toggle];
      }
      if (selector === SEL.menu) {
        if (isOpen && readsAfterEnter < (options.menuMountsAfterReads ?? 0)) {
          readsAfterEnter += 1;
          return options.staleMenuAhead ? [staleMenu] : [];
        }
        if (!isOpen && !(options.menuStaysInPage ?? false)) {
          return options.staleMenuAhead ? [staleMenu] : [];
        }
        return options.staleMenuAhead ? [staleMenu, menu] : [menu];
      }
      return [];
    },
    axAt: async (selector: string) => {
      if (selector === toggle.selector) {
        return {
          name: 'Row actions',
          role: 'button',
          states: { expanded: false, haspopup: 'menu' },
        };
      }
      // The menu is in the accessibility tree only while it is open.
      if (selector === staleMenu.selector || (selector === menu.selector && isOpen)) {
        return axNode('Row actions', 'menu');
      }
      if (options.controls !== undefined && selector === `[id="${options.controls}"]` && (options.controlsExposed ?? false)) {
        return axNode('Row actions', 'menu');
      }
      return null;
    },
    controlNodeId: async (selector: string) => selector === staleMenu.selector ? 1 : selector === menu.selector ? 2 : null,
    focus: async (selector: string) => selector === toggle.selector,
    menuItemState: async (selector: string) => {
      if (!isOpen || selector !== menu.selector) return 'unknown';
      if (lookedAtToggle && options.afterWait === 'menu-read-fails') throw new Error('read focus failed');
      const arrived = lookedAtToggle && options.afterWait === 'focus-arrives';
      return options.focusMovesIntoMenu || tabbedIntoMenu || arrived ? 'reached' : 'missed';
    },
    press: async (key: string) => {
      options.keys?.push(key);
      if (key === 'Enter' && options.menuAppearsOnEnter) isOpen = true;
      if (key === 'Escape') {
        isOpen = false;
      }
    },
    tab: async () => {
      options.keys?.push('Tab');
      if (isOpen && options.focusOutsideMenuOn === 'toggle' && options.tabFromToggle === 'reaches-items') {
        tabbedIntoMenu = true;
      } else {
        tabbedAway = true;
      }
    },
    getAttribute: async (selector: string, name: string) => {
      if (selector !== toggle.selector) {
        return null;
      }
      if (name === 'aria-haspopup') {
        return options.haspopup ?? null;
      }
      if (name === 'aria-controls') {
        return options.controls ?? null;
      }
      return name === 'aria-expanded' ? (options.expanded ?? null) : null;
    },
    activeElementWithin: async (selector: string) => {
      if (lookedAtToggle && options.afterWait === 'menu-read-fails') {
        throw new Error('read focus failed');
      }
      const arrived = lookedAtToggle && options.afterWait === 'focus-arrives';
      return (
        (selector === menu.selector && isOpen && ((options.focusMovesIntoMenu ?? false) || tabbedIntoMenu || arrived)) ||
        (selector === staleMenu.selector && (options.focusInStaleMenu ?? false))
      );
    },
    activeElementIs: async (selector: string) => {
      if (selector === toggle.selector) {
        lookedAtToggle = true;
      }
      return selector === toggle.selector && options.focusOutsideMenuOn !== 'elsewhere' && !options.focusInStaleMenu && !tabbedIntoMenu && !tabbedAway;
    },
  });

  return {
    page: scriptedPage,
    screen: SCREEN,
    config: testConfig(),
  };
}

// Some probes here wait out the real 2.5 second focus settle window before they decide, so the
// tests have the real timer limit from test/support/timing.ts.
describe('rulepack interaction probes', { timeout: REAL_TIMER_WAIT_LIMIT_MS }, () => {
  it.each([false, true])('reads a detached dialog again and preserves focus failures (%s)', async enters => {
    const ctx = await makeDialogContext({ openOnClick: true, focusMovesIntoDialog: enters, focusReturnsToTrigger: true });
    const read = ctx.page.axAt;
    let detached = false;
    ctx.page.axAt = async selector => {
      if (selector === '#dialog' && !detached) {
        detached = true;
        throw new Error('Protocol error (DOM.describeNode): Could not find node with given id');
      }
      return read(selector);
    };
    const output = await makeRulepackProvider().run(ctx);
    expect(detached).toBe(true);
    expect(gapsOf(output)).toEqual([]);
    expect(draftsOf(output).map(d => [d.rule, d.confidence])).toEqual(enters ? [] : [['pf-focus-into-dialog', 'fail']]);
  });

  it('returns no drafts when dialog opens, focus enters, and focus returns to trigger', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeDialogContext({
      openOnClick: true,
      focusMovesIntoDialog: true,
      focusReturnsToTrigger: true,
    });

    const output = await provider.run(ctx);
    expect(draftsOf(output)).toEqual([]);
    expect(gapsOf(output)).toEqual([]);
  });

  it('rejects a different button at the original position of the opener', async () => {
    const ctx = await makeDialogContext({ openOnClick: true, focusMovesIntoDialog: true, focusReturnsToTrigger: true });
    ctx.page.controlNodeId = async () => 42;
    ctx.page.focusedNodeId = async () => 43;
    const output = await makeRulepackProvider().run(ctx);
    expect(draftsOf(output)).toMatchObject([{ rule: 'pf-modal-focus-return', confidence: 'fail' }]);
  });

  it.each([true, false])('disambiguates simultaneous dialogs with aria-controls when present (%s)', async controlled => {
    const ctx = await makeDialogContext({ openOnClick: true, focusMovesIntoDialog: false, focusReturnsToTrigger: true });
    const { queryAll, axAt, getAttribute } = ctx.page;
    ctx.page.queryAll = async selector => {
      const items = await queryAll(selector);
      return selector === SEL.dialog && items.length ? [element('#other'), ...items] : items;
    };
    ctx.page.axAt = async selector => selector === '#other' ? axNode('Other', 'dialog') : axAt(selector);
    ctx.page.getAttribute = async (selector, name) => {
      if (controlled && name === 'aria-controls' && selector === '#dialog-trigger') return 'dialog';
      if (name === 'id') return selector.slice(1);
      return getAttribute(selector, name);
    };
    ctx.page.activeElementWithin = async selector => selector === '#other';
    const output = await makeRulepackProvider().run(ctx);
    expect(draftsOf(output)).toMatchObject([{ rule: 'pf-focus-into-dialog', confidence: controlled ? 'fail' : 'unverified' }]);
  });

  it('reports both failures when focus stays outside on open and is lost on close', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeDialogContext({
      openOnClick: true,
      focusMovesIntoDialog: false,
      focusReturnsToTrigger: false,
    });

    const drafts = draftsOf(await provider.run(ctx));

    expect(drafts).toHaveLength(2);
    expect(drafts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: 'pf-focus-into-dialog',
          confidence: 'fail',
          severity: 'serious',
          elementPath: '#dialog-trigger',
        }),
        expect.objectContaining({
          rule: 'pf-modal-focus-return',
          confidence: 'fail',
          severity: 'serious',
          elementPath: '#dialog-trigger',
        }),
      ]),
    );
  });

  it('emits pf-modal-focus-return fail when Escape does not return focus to trigger', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeDialogContext({
      openOnClick: true,
      focusMovesIntoDialog: true,
      focusReturnsToTrigger: false,
    });

    const drafts = draftsOf(await provider.run(ctx));

    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      rule: 'pf-modal-focus-return',
      confidence: 'fail',
      severity: 'serious',
      elementPath: '#dialog-trigger',
    });
  });

  it('gives advice when a dialog trigger opens nothing', async () => {
    const provider = makeRulepackProvider([]);
    const ctx = await makeDialogContext({
      openOnClick: false,
      focusMovesIntoDialog: false,
      focusReturnsToTrigger: false,
    });

    const drafts = draftsOf(await provider.run(ctx));

    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      rule: 'pf-focus-into-dialog',
      confidence: 'unverified',
      severity: 'serious',
      elementPath: '#dialog-trigger',
    });
  });

  it('stays silent when a plain disclosure control opens something that is not a dialog', async () => {
    // SEL.dialogTrigger matches every aria-expanded plus aria-controls pair, so it picks up
    // accordions and filter toggles as well as modal triggers. Those never promised a dialog,
    // so reporting them would be a claim about the page that the probe cannot support.
    const provider = makeRulepackProvider([]);
    const ctx = await makeDialogContext({
      openOnClick: false,
      focusMovesIntoDialog: false,
      focusReturnsToTrigger: false,
      declaresDialog: false,
    });

    const drafts = draftsOf(await provider.run(ctx));

    expect(drafts).toEqual([]);
  });

  it('emits pf-kebab-expanded-state fail when menu opens without moving focus into it', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({
      menuAppearsOnEnter: true,
      focusMovesIntoMenu: false,
    });

    const drafts = draftsOf(await provider.run(ctx));

    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      rule: 'pf-kebab-expanded-state',
      confidence: 'fail',
      severity: 'serious',
      elementPath: '#menu-toggle',
    });
  });

  it('does not fail when focus lands in the opened menu that is not menus[0]', async () => {
    // A prior role=menu (nav, closed kebab, etc.) can sit ahead of the menu this toggle
    // just opened. The probe must judge focus against the menu that opened, not the first match.
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({
      menuAppearsOnEnter: true,
      focusMovesIntoMenu: true,
      staleMenuAhead: true,
    });

    const drafts = draftsOf(await provider.run(ctx));

    expect(drafts.filter((draft) => draft.rule === 'pf-kebab-expanded-state')).toEqual([]);
  });

  it('reports doubt when focus is in a stale menu but never enters the menu this toggle opened', async () => {
    // False-green guard. A stale menu was already open with focus before the click, and this
    // toggle opens its own menu without moving focus into it. Accepting focus in the stale menu
    // would report a real barrier as fine. The probe must judge only the menu that opened.
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({
      menuAppearsOnEnter: true,
      focusMovesIntoMenu: false,
      staleMenuAhead: true,
      focusInStaleMenu: true,
    });

    const drafts = draftsOf(await provider.run(ctx));

    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      rule: 'pf-kebab-expanded-state',
      evidenceClass: 'preview',
      elementPath: '#menu-toggle',
    });
  });

  it('still fails when a stale menu is first and focus never enters any menu', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({
      menuAppearsOnEnter: true,
      focusMovesIntoMenu: false,
      staleMenuAhead: true,
    });

    const drafts = draftsOf(await provider.run(ctx));

    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      rule: 'pf-kebab-expanded-state',
      confidence: 'fail',
      elementPath: '#menu-toggle',
    });
  });

  it('waits for a menu that mounts after activation and judges focus against it', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({ menuAppearsOnEnter: true, focusMovesIntoMenu: false, menuMountsAfterReads: 3 });

    const drafts = draftsOf(await provider.run(ctx)).filter((d) => d.rule === 'pf-kebab-expanded-state');

    expect(drafts.map((d) => [d.elementPath, d.confidence])).toEqual([['#menu-toggle', 'fail']]);
  });

  for (const haspopup of ['menu', 'true']) {
    it(`gives advice when a toggle with aria-haspopup="${haspopup}" opens no menu`, async () => {
      const provider = makeRulepackProvider();
      const ctx = await makeMenuContext({ menuAppearsOnEnter: false, focusMovesIntoMenu: false, haspopup });

      const drafts = draftsOf(await provider.run(ctx)).filter((d) => d.rule === 'pf-kebab-expanded-state');

      expect(drafts.map((d) => [d.elementPath, d.evidenceClass])).toEqual([['#menu-toggle', 'preview']]);
      expect(drafts[0]?.why).toContain(`aria-haspopup="${haspopup}"`);
    });
  }

  it('stays silent when a toggle that promises no menu opens none', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({ menuAppearsOnEnter: false, focusMovesIntoMenu: false });

    expect(draftsOf(await provider.run(ctx)).filter((d) => d.rule === 'pf-kebab-expanded-state')).toEqual([]);
  });

  it('checks a menu that stays in the page while closed, when activation exposes it', async () => {
    const provider = makeRulepackProvider();
    const opens = await makeMenuContext({ menuAppearsOnEnter: true, focusMovesIntoMenu: true, haspopup: 'menu', menuStaysInPage: true });
    expect(draftsOf(await provider.run(opens)).filter((d) => d.rule === 'pf-kebab-expanded-state')).toEqual([]);

    // The same menu, opened with focus left behind, is still a finding.
    const leavesFocus = await makeMenuContext({ menuAppearsOnEnter: true, focusMovesIntoMenu: false, haspopup: 'menu', menuStaysInPage: true });
    const drafts = draftsOf(await provider.run(leavesFocus)).filter((d) => d.rule === 'pf-kebab-expanded-state');
    expect(drafts.map((d) => [d.elementPath, d.confidence])).toEqual([['#menu-toggle', 'fail']]);
  });

  it('reports a toggle that says it is expanded while no menu is open as advice, without a click', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({ menuAppearsOnEnter: true, focusMovesIntoMenu: true, haspopup: 'menu', expanded: 'true', menuStaysInPage: true });
    let clicked = false;
    const click = ctx.page.click.bind(ctx.page);
    ctx.page.click = async (selector) => {
      clicked = true;
      await click(selector);
    };

    const drafts = draftsOf(await provider.run(ctx)).filter((d) => d.rule === 'pf-kebab-expanded-state');

    expect(drafts.map((d) => [d.elementPath, d.evidenceClass])).toEqual([['#menu-toggle', 'preview']]);
    expect(drafts[0]?.why).toContain('reports aria-expanded="true"');
    expect(clicked).toBe(false);
  });

  it('leaves an expanded toggle alone when the element its aria-controls names is exposed', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({
      menuAppearsOnEnter: false,
      focusMovesIntoMenu: false,
      haspopup: 'menu',
      expanded: 'true',
      controls: 'row-menu',
      controlsExposed: true,
    });

    expect(draftsOf(await provider.run(ctx)).filter((d) => d.rule === 'pf-kebab-expanded-state')).toEqual([]);
  });

  it('leaves a toggle that is already expanded alone, because the click would close its menu', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({ menuAppearsOnEnter: false, focusMovesIntoMenu: false, haspopup: 'menu', expanded: 'true', menuOpenBefore: true });
    let clicked = false;
    const click = ctx.page.click.bind(ctx.page);
    ctx.page.click = async (selector) => {
      clicked = true;
      await click(selector);
    };

    expect(draftsOf(await provider.run(ctx)).filter((d) => d.rule === 'pf-kebab-expanded-state')).toEqual([]);
    expect(clicked).toBe(false);
  });

  it('runs dialog probes by default when no extra checks are passed', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeDialogContext({
      openOnClick: false,
      focusMovesIntoDialog: false,
      focusReturnsToTrigger: false,
    });

    const drafts = draftsOf(await provider.run(ctx));

    expect(drafts.some((draft) => draft.rule === 'pf-focus-into-dialog')).toBe(true);
  });
});

const MENU_FOCUS_ON_TOGGLE = 'The menu opened from the keyboard. Neither Arrow Down nor Tab reached an item.';
const MENU_FOCUS_WHY = 'Focus did not reach a menu item and no item was on the Tab path.';
const MENU_FOCUS_FIX = 'Move focus to the first item or use aria-activedescendant on the focused menu.';
const MENU_FOCUS_EVIDENCE: Draft['evidence'] = {
  name: { value: 'Row actions', source: 'ax-tree', fromTree: true },
  role: { value: 'button', source: 'ax-tree', fromTree: true },
  extra: { rowRead: { kind: 'none' } },
};

function menuFocusFinding(whatUserExperiences: string): Draft {
  return {
    rule: 'pf-kebab-expanded-state',
    layer: 'pf',
    severity: 'serious',
    evidenceClass: 'deterministic',
    screenId: SCREEN.id,
    elementPath: '#menu-toggle',
    elementName: 'Row actions',
    role: 'button',
    whatUserExperiences,
    why: MENU_FOCUS_WHY,
    fix: MENU_FOCUS_FIX,
    evidence: MENU_FOCUS_EVIDENCE,
    confidence: 'fail',
  };
}

async function menuDrafts(options: Parameters<typeof makeMenuContext>[0]): Promise<Draft[]> {
  const ctx = await makeMenuContext(options);
  return draftsOf(await makeRulepackProvider().run(ctx)).filter((draft) => draft.rule === 'pf-kebab-expanded-state');
}

describe('what the menu focus finding says', { timeout: REAL_TIMER_WAIT_LIMIT_MS }, () => {
  it('reports nothing when focus enters the menu the keyboard opened', async () => {
    const keys: string[] = [];

    expect(await menuDrafts({ menuAppearsOnEnter: true, focusMovesIntoMenu: true, haspopup: 'menu', keys })).toEqual([]);
    expect(keys).toEqual(['Enter', 'Escape']);
  });

  it('checks Tab before reporting an item that did not get focus on open', async () => {
    const keys: string[] = [];
    const drafts = await menuDrafts({ menuAppearsOnEnter: true, focusMovesIntoMenu: false,
      focusOutsideMenuOn: 'toggle', tabFromToggle: 'reaches-items', keys });
    expect(drafts).toEqual([]);
    expect(keys).toEqual(['Enter', 'ArrowDown', 'Tab', 'Escape']);
  });

  it('reports the keyboard path when no key reaches the items', async () => {
    const keys: string[] = [];
    const drafts = await menuDrafts({ menuAppearsOnEnter: true, focusMovesIntoMenu: false,
      focusOutsideMenuOn: 'toggle', tabFromToggle: 'leaves-menu', keys });
    expect(drafts).toEqual([menuFocusFinding(MENU_FOCUS_ON_TOGGLE)]);
    expect(keys).toEqual(['Enter', 'ArrowDown', 'Tab', 'Escape']);
  });

  it('gives advice without sending navigation keys to an unrelated control', async () => {
    const keys: string[] = [];
    const drafts = await menuDrafts({ menuAppearsOnEnter: true, focusMovesIntoMenu: false, focusOutsideMenuOn: 'elsewhere', keys });
    expect(drafts.map(d => d.evidenceClass)).toEqual(['preview']);
    expect(keys).toEqual(['Enter', 'Escape']);
  });

  it('discloses a failed focus read and closes the menu', async () => {
    const keys: string[] = [];
    const ctx = await makeMenuContext({ menuAppearsOnEnter: true, focusMovesIntoMenu: false, keys });
    ctx.page.activeElementIs = async () => { throw new Error('read focus failed'); };
    expect(draftsOf(await makeRulepackProvider().run(ctx)).map(d => d.confidence)).toEqual(['unverified']);
    expect(keys).toEqual(['Enter', 'Escape']);
  });

  it('recognizes focus that arrives on Arrow Down', async () => {
    const keys: string[] = [];
    expect(await menuDrafts({ menuAppearsOnEnter: true, focusMovesIntoMenu: false, afterWait: 'focus-arrives', keys })).toEqual([]);
    expect(keys).toEqual(['Enter', 'ArrowDown', 'Escape']);
  });

  it('discloses a failed menu read after Arrow Down', async () => {
    const keys: string[] = [];
    const drafts = await menuDrafts({ menuAppearsOnEnter: true, focusMovesIntoMenu: false, afterWait: 'menu-read-fails', keys });
    expect(drafts.map(d => d.confidence)).toEqual(['unverified']);
    expect(keys).toEqual(['Enter', 'ArrowDown', 'Escape']);
  });

  it('checks item focus even if the toggle previously held focus', async () => {
    expect(await menuDrafts({ menuAppearsOnEnter: true, focusMovesIntoMenu: false,
      focusOutsideMenuOn: 'toggle', afterWait: 'focus-arrives' })).toEqual([]);
  });

  it('keeps the report within the surface limits', () => {
    expect(MENU_FOCUS_ON_TOGGLE.length).toBeLessThanOrEqual(TEXT_CAPS.experience);
    expect(MENU_FOCUS_WHY.length).toBeLessThanOrEqual(TEXT_CAPS.why);
    expect(MENU_FOCUS_FIX.length).toBeLessThanOrEqual(TEXT_CAPS.fix);
  });

  it('only names keyboard actions the probe performed', () => {
    expect(MENU_FOCUS_ON_TOGGLE).toContain('Arrow Down');
    expect(MENU_FOCUS_ON_TOGGLE).toContain('Tab');
    expect(MENU_FOCUS_ON_TOGGLE).not.toContain('click');
  });

  it('shows the same words in the CLI, the inspector, and the pull request comment', async () => {
    const [draft] = await menuDrafts({ menuAppearsOnEnter: true, focusMovesIntoMenu: false, haspopup: 'menu', focusOutsideMenuOn: 'toggle' });
    if (draft === undefined) throw new Error('no menu focus draft');

    const shown = surfaceText(draft);

    expect(shown.cli).toContain(MENU_FOCUS_ON_TOGGLE);
    expect(shown.cli).toContain('Arrow Down');
    expect(shown.cli).toContain(MENU_FOCUS_FIX);
    expect(shown.prComment).toContain(MENU_FOCUS_ON_TOGGLE);
    expect(shown.prComment).toContain(MENU_FOCUS_WHY);
    expect(shown.prComment).toContain(MENU_FOCUS_FIX);
    expect(shown.inspector.whatUserExperiences).toContain(MENU_FOCUS_ON_TOGGLE);
    expect(shown.inspector.why).toContain(MENU_FOCUS_WHY);
    expect(shown.inspector.fix).toContain(MENU_FOCUS_FIX);
    for (const text of [shown.cli, shown.prComment, JSON.stringify(shown.inspector)]) {
      expect(text).not.toContain('cannot reach the menu items');
    }
  });
});
