import type { Page as PlaywrightPage } from 'playwright';
import { playwrightPageOf } from '../../src/providers/engines/shared.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkPage } from '../../src/surfaces/playwright-helper.js';
import { makeRealBrowserDriver } from '../../src/deps/real.js';
import { makeRulepackProvider } from '../../src/providers/rulepack/index.js';
import { draftsOf, gapsOf, testConfig } from '../helpers.js';
import { serveStockExamples, type StockExampleServer } from '../support/pf6-stock-examples.js';
import { BROWSER_HOOK_LIMIT_MS, ONE_SCAN_LIMIT_MS } from '../support/timing.js';

const examples = [
  'Dropdown/DropdownBasic', 'Select/SelectBasic', 'MenuToggle/MenuToggleDisabled',
  'MenuToggle/MenuToggleExpanded', 'MenuToggle/MenuToggleSplitButtonAction',
  'MenuToggle/MenuToggleSplitButtonCheckbox', 'MenuToggle/MenuToggleSplitButtonCheckboxWithText',
  'MenuToggle/MenuToggleSplitButtonCheckboxWithToggleText', 'Pagination/PaginationDisabled',
  'Alert/AlertVariants', 'Alert/AlertGroupStatic', 'Toolbar/ToolbarColorVariant',
  'Toolbar/ToolbarContainerQuery', 'Modal/ModalBasic', 'Drawer/DrawerStatic',
  'Tabs/TabsVerticalExpandable', 'Popover/PopoverBasic', 'Tooltip/TooltipOptions',
  'Wizard/WizardExpandableSteps', 'Form/FormState', 'DatePicker/DatePickerControlledRequired',
  'Masthead/MastheadBasic', 'Nav/NavFlyout', 'Nav/NavDrilldown',
  'Table/TableBasic', 'Table/TableSelectable', 'Table/TableSortable', 'Table/TableExpandable',
  'Table/TableActions', 'Table/TableCompoundExpandable', 'Table/TableTree',
].map(name => (name.startsWith('Table/') ? 'react-table/' : 'react-core/') + name);

describe.skipIf(process.env.USABL_INTEGRATION !== '1')('PatternFly stock pages', () => {
  const driver = makeRealBrowserDriver();
  let server: StockExampleServer;
  const menuCases = ['local/Menu/SlowDropdown', 'local/Menu/ManyActions'];
  beforeAll(async () => { server = await serveStockExamples([...examples, ...menuCases]); }, BROWSER_HOOK_LIMIT_MS);
  afterAll(async () => {
    await driver.close();
    await server?.close();
  }, BROWSER_HOOK_LIMIT_MS);

  it.each(menuCases)('verifies working menus on %s', async name => {
    const page = await driver.open(server.url(name));
    try {
      await page.gotoReady();
      const live = playwrightPageOf(page) as PlaywrightPage;
      const count = name.endsWith('ManyActions') ? 25 : 1;
      expect(await live.locator('[data-ouia-component-type="PF6/MenuToggle"]').count()).toBe(count);
      const result = await checkPage(live, { tabCap: 50, reachedWhen: '#root button' });
      expect(result.gaps).toEqual([]);
      expect(result.drafts.filter(d => d.rule === 'pf-kebab-expanded-state')).toEqual([]);
      expect(result.verdict).toBe('verified');
    } finally {
      await page.close();
    }
  }, ONE_SCAN_LIMIT_MS);

  // The installed examples use 6.7.0. Repeat the menu cases with the 6.6.1 attribute shape.
  const cases = [
    ...examples.map(name => ({ name, version: '6.7.0' })),
    ...examples.filter(name => /\/(Dropdown|Select|MenuToggle)\//.test(name)).map(name => ({ name, version: '6.6.1' })),
  ];
  it.each(cases)('checks $name with $version markup without a blocking PatternFly draft', async ({ name, version }) => {
    const url = server.url(name);
    const page = await driver.open(url);
    try {
      await page.gotoReady();
      expect((await page.queryAll('#root *')).length).toBeGreaterThan(0);
      if (version === '6.6.1') {
        const toggles = (playwrightPageOf(page) as PlaywrightPage).locator('[data-ouia-component-type="PF6/MenuToggle"]');
        expect(await toggles.count()).toBeGreaterThan(0);
        await toggles.evaluateAll(nodes => nodes.forEach(node => node.removeAttribute('aria-haspopup')));
      }
      const output = await makeRulepackProvider().run({ page, screen: { id: 'stock', url }, config: testConfig() });
      expect(gapsOf(output)).toEqual([]);
      const drafts = draftsOf(output);
      if (name.endsWith('Form/FormState')) {
        // PatternFly 6.7.0 FormState passes the click event to setIsSelectOpen, writing invalid
        // aria-expanded="[object Object]" when opened. The probe must report unverified, not pass.
        expect(drafts.filter(d => d.evidenceClass !== 'preview').map(d => [d.rule, d.confidence])).toEqual([
          ['pf-kebab-expanded-state', 'unverified'],
        ]);
      } else {
        expect(drafts.filter(d => d.evidenceClass !== 'preview').map(d => d.rule)).toEqual([]);
      }
      const menus = drafts.filter(d => d.rule === 'pf-kebab-expanded-state');
      if (name.includes('SplitButton') && version === '6.7.0') expect(menus.length).toBeGreaterThan(0);
      if (name.endsWith('DropdownBasic') || name.endsWith('SelectBasic')) expect(menus).toEqual([]);
    } finally {
      await page.close();
    }
  }, ONE_SCAN_LIMIT_MS);
});
