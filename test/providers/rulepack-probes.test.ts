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
  menuAppearsOnClick: boolean;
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
  // How many reads of the menus after the click see no menu yet, as when a menu mounts late.
  menuMountsAfterReads?: number;
  // When true, the menu stays in the page while it is closed, hidden from assistive technology,
  // and the click exposes it, as a menu toggled with the hidden attribute is.
  menuStaysInPage?: boolean;
  // When true, the toggle's menu is open and exposed before the probe runs.
  menuOpenBefore?: boolean;
  // The toggle's aria-controls value, and whether the element it names is exposed.
  controls?: string;
  controlsExposed?: boolean;
  // Where focus sits after the click when it does not enter the menu: on the toggle, as a mouse
  // click leaves it, or on some other element. Unset, the focus read finds it on no element the
  // probe asks about.
  focusOutsideMenuOn?: 'toggle' | 'elsewhere';
  // What one Tab from the toggle would do: move focus to the first menu item, or move it on to a
  // control outside the menu, so the items cannot be reached that way.
  tabFromToggle?: 'reaches-items' | 'leaves-menu';
  // Every key the probe presses and every Tab it sends, in order.
  keys?: string[];
  // What happens at the probe's first focus read after its wait gave up, the read of the toggle:
  // focus reaches the menu just then, late, or every later read of the menu fails.
  afterWait?: 'focus-arrives' | 'menu-read-fails';
}): Promise<ProviderContext> {
  const deps = makeFakeDeps();
  const page = await deps.browser.open(SCREEN.url);
  const toggle = element('#menu-toggle');
  const staleMenu = element('#stale-menu');
  const menu = element('#menu');
  let isOpen = options.menuOpenBefore ?? false;
  let readsAfterClick = 0;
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
        if (isOpen && readsAfterClick < (options.menuMountsAfterReads ?? 0)) {
          readsAfterClick += 1;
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
      if (selector === menu.selector && isOpen) {
        return axNode('Row actions', 'menu');
      }
      if (options.controls !== undefined && selector === `[id="${options.controls}"]` && (options.controlsExposed ?? false)) {
        return axNode('Row actions', 'menu');
      }
      return null;
    },
    click: async (selector: string) => {
      if (selector === toggle.selector && options.menuAppearsOnClick) {
        isOpen = true;
      }
    },
    press: async (key: string) => {
      options.keys?.push(key);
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
      return selector === toggle.selector && options.focusOutsideMenuOn === 'toggle' && !tabbedIntoMenu && !tabbedAway;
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

  it('emits one unverified draft when a dialog trigger opens nothing', async () => {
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
      menuAppearsOnClick: true,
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
      menuAppearsOnClick: true,
      focusMovesIntoMenu: true,
      staleMenuAhead: true,
    });

    const drafts = draftsOf(await provider.run(ctx));

    expect(drafts.filter((draft) => draft.rule === 'pf-kebab-expanded-state')).toEqual([]);
  });

  it('fails when focus is in a stale menu but never enters the menu this toggle opened', async () => {
    // False-green guard. A stale menu was already open with focus before the click, and this
    // toggle opens its own menu without moving focus into it. Accepting focus in the stale menu
    // would report a real barrier as fine. The probe must judge only the menu that opened.
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({
      menuAppearsOnClick: true,
      focusMovesIntoMenu: false,
      staleMenuAhead: true,
      focusInStaleMenu: true,
    });

    const drafts = draftsOf(await provider.run(ctx));

    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      rule: 'pf-kebab-expanded-state',
      confidence: 'fail',
      elementPath: '#menu-toggle',
    });
  });

  it('still fails when a stale menu is first and focus never enters any menu', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({
      menuAppearsOnClick: true,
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

  it('waits for a menu that mounts after the click and judges focus against it', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({ menuAppearsOnClick: true, focusMovesIntoMenu: false, menuMountsAfterReads: 3 });

    const drafts = draftsOf(await provider.run(ctx)).filter((d) => d.rule === 'pf-kebab-expanded-state');

    expect(drafts.map((d) => [d.elementPath, d.confidence])).toEqual([['#menu-toggle', 'fail']]);
  });

  for (const haspopup of ['menu', 'true']) {
    it(`emits one unverified draft when a toggle with aria-haspopup="${haspopup}" opens no menu`, async () => {
      const provider = makeRulepackProvider();
      const ctx = await makeMenuContext({ menuAppearsOnClick: false, focusMovesIntoMenu: false, haspopup });

      const drafts = draftsOf(await provider.run(ctx)).filter((d) => d.rule === 'pf-kebab-expanded-state');

      expect(drafts.map((d) => [d.elementPath, d.confidence])).toEqual([['#menu-toggle', 'unverified']]);
      expect(drafts[0]?.why).toContain(`aria-haspopup="${haspopup}"`);
    });
  }

  it('stays silent when a toggle that promises no menu opens none', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({ menuAppearsOnClick: false, focusMovesIntoMenu: false });

    expect(draftsOf(await provider.run(ctx)).filter((d) => d.rule === 'pf-kebab-expanded-state')).toEqual([]);
  });

  it('checks a menu that stays in the page while closed, when the click exposes it', async () => {
    const provider = makeRulepackProvider();
    const opens = await makeMenuContext({ menuAppearsOnClick: true, focusMovesIntoMenu: true, haspopup: 'menu', menuStaysInPage: true });
    expect(draftsOf(await provider.run(opens)).filter((d) => d.rule === 'pf-kebab-expanded-state')).toEqual([]);

    // The same menu, opened with focus left behind, is still a finding.
    const leavesFocus = await makeMenuContext({ menuAppearsOnClick: true, focusMovesIntoMenu: false, haspopup: 'menu', menuStaysInPage: true });
    const drafts = draftsOf(await provider.run(leavesFocus)).filter((d) => d.rule === 'pf-kebab-expanded-state');
    expect(drafts.map((d) => [d.elementPath, d.confidence])).toEqual([['#menu-toggle', 'fail']]);
  });

  it('reports a toggle that says it is expanded while no menu is open as unverified, without a click', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({ menuAppearsOnClick: true, focusMovesIntoMenu: true, haspopup: 'menu', expanded: 'true', menuStaysInPage: true });
    let clicked = false;
    const click = ctx.page.click.bind(ctx.page);
    ctx.page.click = async (selector) => {
      clicked = true;
      await click(selector);
    };

    const drafts = draftsOf(await provider.run(ctx)).filter((d) => d.rule === 'pf-kebab-expanded-state');

    expect(drafts.map((d) => [d.elementPath, d.confidence])).toEqual([['#menu-toggle', 'unverified']]);
    expect(drafts[0]?.why).toContain('reports aria-expanded="true"');
    expect(clicked).toBe(false);
  });

  it('leaves an expanded toggle alone when the element its aria-controls names is exposed', async () => {
    const provider = makeRulepackProvider();
    const ctx = await makeMenuContext({
      menuAppearsOnClick: false,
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
    const ctx = await makeMenuContext({ menuAppearsOnClick: false, focusMovesIntoMenu: false, haspopup: 'menu', expanded: 'true', menuOpenBefore: true });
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

// The menu focus finding says what the probe did, what the rule expects, and what it saw. The probe
// opens the menu with a mouse click and reads focus. It presses no key before it looks, so the text
// names the click and where focus was, and makes no claim about Tab or any other way to reach the
// items. Where focus was rests on one read at one moment after the wait gave up.
const MENU_FOCUS_ON_TOGGLE =
  'The check opened this menu with a mouse click on the toggle. This rule expects focus to move into the menu when the menu opens. Focus did not move into the menu in the time the check waited. When the check looked after the wait, focus was on the toggle. The check did not test other ways to reach the menu items.';
// Focus that arrives after the wait still fails the rule, so this text says so and cannot read as a
// pass.
const MENU_FOCUS_IN_MENU =
  'The check opened this menu with a mouse click on the toggle. This rule expects focus to move into the menu when the menu opens. Focus did not move into the menu in the time the check waited. When the check looked again after the wait, focus was in the menu. Focus arrived later than the check waits, so the rule still reports it. The check did not test other ways to reach the menu items.';
const MENU_FOCUS_OUTSIDE =
  'The check opened this menu with a mouse click on the toggle. This rule expects focus to move into the menu when the menu opens. Focus did not move into the menu in the time the check waited. When the check looked after the wait, focus was outside the menu. The check did not test other ways to reach the menu items.';
const MENU_FOCUS_UNREAD =
  'The check opened this menu with a mouse click on the toggle. This rule expects focus to move into the menu when the menu opens. Focus did not move into the menu in the time the check waited. The check could not read where focus was after the wait. The check did not test other ways to reach the menu items.';
const MENU_FOCUS_WHY = 'The ARIA menu and menubar pattern says that when a menu opens, focus should move to an item inside the menu.';
const MENU_FOCUS_FIX = 'Focus the first menu item when the PatternFly menu opens.';
// The evidence the finding carries: the toggle's name and role from the accessibility tree, and
// the row read before the click. The text read after the wait adds nothing to it.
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
  it('reports nothing when focus enters the menu the click opened', async () => {
    const keys: string[] = [];

    expect(await menuDrafts({ menuAppearsOnClick: true, focusMovesIntoMenu: true, haspopup: 'menu', keys })).toEqual([]);
    expect(keys).toEqual(['Escape']);
  });

  it('names the click and focus on the toggle when one Tab would have reached the first item', async () => {
    const keys: string[] = [];

    const drafts = await menuDrafts({
      menuAppearsOnClick: true,
      focusMovesIntoMenu: false,
      haspopup: 'menu',
      focusOutsideMenuOn: 'toggle',
      tabFromToggle: 'reaches-items',
      keys,
    });

    expect(drafts).toEqual([menuFocusFinding(MENU_FOCUS_ON_TOGGLE)]);
    // The probe sends no Tab. Its only key is the Escape that closes the menu after it looked.
    expect(keys).toEqual(['Escape']);
  });

  it('keeps the finding, with the same words, when no Tab reaches the items', async () => {
    const keys: string[] = [];

    const drafts = await menuDrafts({
      menuAppearsOnClick: true,
      focusMovesIntoMenu: false,
      haspopup: 'menu',
      focusOutsideMenuOn: 'toggle',
      tabFromToggle: 'leaves-menu',
      keys,
    });

    expect(drafts).toEqual([menuFocusFinding(MENU_FOCUS_ON_TOGGLE)]);
    expect(keys).toEqual(['Escape']);
  });

  it('says focus was outside the menu when it is not on the toggle either', async () => {
    const keys: string[] = [];

    const drafts = await menuDrafts({
      menuAppearsOnClick: true,
      focusMovesIntoMenu: false,
      haspopup: 'menu',
      focusOutsideMenuOn: 'elsewhere',
      tabFromToggle: 'leaves-menu',
      keys,
    });

    expect(drafts).toEqual([menuFocusFinding(MENU_FOCUS_OUTSIDE)]);
    expect(keys).toEqual(['Escape']);
  });

  it('keeps the finding and says it could not read focus when the read of the toggle fails', async () => {
    const keys: string[] = [];
    const ctx = await makeMenuContext({ menuAppearsOnClick: true, focusMovesIntoMenu: false, haspopup: 'menu', focusOutsideMenuOn: 'toggle', keys });
    ctx.page.activeElementIs = async () => {
      throw new Error('read focus failed');
    };

    const drafts = draftsOf(await makeRulepackProvider().run(ctx)).filter((draft) => draft.rule === 'pf-kebab-expanded-state');

    expect(drafts).toEqual([menuFocusFinding(MENU_FOCUS_UNREAD)]);
    expect(keys).toEqual(['Escape']);
  });

  it('keeps the finding and says focus was in the menu when focus arrives after the wait gave up', async () => {
    const keys: string[] = [];

    const drafts = await menuDrafts({ menuAppearsOnClick: true, focusMovesIntoMenu: false, haspopup: 'menu', afterWait: 'focus-arrives', keys });

    expect(drafts).toEqual([menuFocusFinding(MENU_FOCUS_IN_MENU)]);
    expect(keys).toEqual(['Escape']);
  });

  it('keeps the finding and says it could not read focus when the read of the menu after the wait fails', async () => {
    const keys: string[] = [];

    const drafts = await menuDrafts({ menuAppearsOnClick: true, focusMovesIntoMenu: false, haspopup: 'menu', afterWait: 'menu-read-fails', keys });

    expect(drafts).toEqual([menuFocusFinding(MENU_FOCUS_UNREAD)]);
    expect(keys).toEqual(['Escape']);
  });

  it('reads the toggle first, so focus on the toggle is named even when the menu read would also succeed', async () => {
    const drafts = await menuDrafts({ menuAppearsOnClick: true, focusMovesIntoMenu: false, haspopup: 'menu', focusOutsideMenuOn: 'toggle', afterWait: 'focus-arrives' });

    expect(drafts).toEqual([menuFocusFinding(MENU_FOCUS_ON_TOGGLE)]);
  });

  it('keeps every text under the experience cap', () => {
    for (const text of [MENU_FOCUS_ON_TOGGLE, MENU_FOCUS_IN_MENU, MENU_FOCUS_OUTSIDE, MENU_FOCUS_UNREAD]) {
      expect(text.length).toBeLessThanOrEqual(TEXT_CAPS.experience);
    }
    expect(MENU_FOCUS_WHY.length).toBeLessThanOrEqual(TEXT_CAPS.why);
    expect(MENU_FOCUS_FIX.length).toBeLessThanOrEqual(TEXT_CAPS.fix);
  });

  it('makes no claim about keys or about whether the items can be reached', () => {
    for (const text of [MENU_FOCUS_ON_TOGGLE, MENU_FOCUS_IN_MENU, MENU_FOCUS_OUTSIDE, MENU_FOCUS_UNREAD]) {
      expect(text).not.toMatch(/cannot reach|can't reach|unreachable|users|\bTab\b|Escape|Enter|keyboard/i);
    }
  });

  it('shows the same words in the CLI, the inspector, and the pull request comment', async () => {
    const [draft] = await menuDrafts({ menuAppearsOnClick: true, focusMovesIntoMenu: false, haspopup: 'menu', focusOutsideMenuOn: 'toggle' });
    if (draft === undefined) throw new Error('no menu focus draft');

    const shown = surfaceText(draft);

    expect(shown.cli).toContain(MENU_FOCUS_ON_TOGGLE);
    // The CLI prints no why, so the experience text itself says what the rule expects.
    expect(shown.cli).toContain('This rule expects focus to move into the menu when the menu opens.');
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
