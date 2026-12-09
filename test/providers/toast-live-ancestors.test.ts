/**
 * pf-toast-live-region resolves an alert's effective aria-live value through its ancestors.
 *
 * WAI-ARIA defines the live value of content as the value set on the nearest ancestor that sets
 * one, explicitly or through a role with an implicit value (alert is assertive; status and log are
 * polite; timer and marquee are off). A flat CSS selector cannot express "nearest". It asks only
 * whether some live container exists anywhere above the alert, so an aria-live="off" wrapper
 * between that container and the alert is invisible to it, and the alert passes while assistive
 * technology stays silent. That is a false green.
 *
 * These cases run in real Chromium through adoptPage, the production Page driver, so the element
 * paths and the ancestor read are the ones a real scan uses.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser, type Page as PwPage } from 'playwright';
import type { CoverageGap, Draft, Page, ProviderContext } from '../../src/contracts/index.js';
import { adoptPage } from '../../src/deps/real.js';
import { checkPfToastLiveRegion } from '../../src/providers/rulepack/pf-toast-live-region.js';
import { testConfig } from '../helpers.js';
import { BROWSER_HOOK_LIMIT_MS, ONE_SCAN_LIMIT_MS, SCAN_WITH_WAIT_LIMIT_MS } from '../support/timing.js';

// Time limits follow the rule in test/support/timing.ts. Every test reads one page in a launched
// Chromium, and every hook launches or closes one. The depth cap test is named at the test.
vi.setConfig({ testTimeout: ONE_SCAN_LIMIT_MS, hookTimeout: BROWSER_HOOK_LIMIT_MS });

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser?.close();
});

const ALERT =
  '<div class="pf-v6-c-alert pf-m-success"><div class="pf-v6-c-alert__icon"></div><h4 class="pf-v6-c-alert__title">Saved</h4></div>';

interface ToastResult {
  drafts: number;
  gaps: CoverageGap[];
}

// Runs the check on a page built from the body. `between` runs after the alerts are listed and
// before their ancestors are read, which is how a test makes an alert vanish at a fixed point.
async function resultFor(body: string, between?: (pw: PwPage) => Promise<void>): Promise<ToastResult> {
  const pw = await browser.newPage({ viewport: { width: 800, height: 900 } });
  try {
    await pw.setContent(
      `<!doctype html><html lang="en"><head><meta charset="utf-8" /></head><body><main>${body}</main></body></html>`,
      { waitUntil: 'domcontentloaded' },
    );
    const adopted = await adoptPage(pw);
    const page: Page =
      between === undefined
        ? adopted
        : {
            ...adopted,
            async queryAll(selector: string) {
              const refs = await adopted.queryAll(selector);
              await between(pw);
              return refs;
            },
          };
    const ctx: ProviderContext = {
      config: testConfig(),
      screen: { id: 'toast', url: 'http://127.0.0.1:5173/toast' },
      page,
    };
    const { drafts, gaps } = await checkPfToastLiveRegion(ctx);
    expect(drafts.every((draft) => draft.rule === 'pf-toast-live-region')).toBe(true);
    return { drafts: drafts.length, gaps };
  } finally {
    await pw.close();
  }
}

async function draftsFor(body: string): Promise<number> {
  const result = await resultFor(body);
  expect(result.gaps).toEqual([]);
  return result.drafts;
}

describe('pf-toast-live-region: residual false greens', () => {
  it('flags an alert inside an aria-live="off" wrapper that sits inside a polite region', async () => {
    // The outer polite region still matched the old selector and exempted the alert, but the
    // nearer off wrapper is what decides, so the alert is silent.
    expect(await draftsFor(`<div aria-live="polite"><div aria-live="off">${ALERT}</div></div>`)).toBe(1);
  });

  it('flags an alert inside an aria-live="off" wrapper that sits inside a role="status" host', async () => {
    // The old role arm was [role="status"]:not([aria-live="off"]). :not inspects only the status
    // element, so the off wrapper between the host and the alert was never seen.
    expect(await draftsFor(`<div role="status"><div aria-live="off">${ALERT}</div></div>`)).toBe(1);
  });

  it('flags an alert inside an aria-live="OFF" region', async () => {
    expect(await draftsFor(`<div aria-live="OFF">${ALERT}</div>`)).toBe(1);
  });

  it('flags an alert in aria-live="POLITE" or "Assertive", because only the exact lowercase tokens count as live', async () => {
    // Chromium passes these tokens to the screen reader as written, not as polite or assertive.
    // Nothing shows that screen readers honor them, so the check does not pass on them.
    expect(await draftsFor(`<div aria-live="POLITE">${ALERT}</div>`)).toBe(1);
    expect(await draftsFor(`<div aria-live="Assertive">${ALERT}</div>`)).toBe(1);
    expect(await draftsFor(`<div role="status" aria-live="POLITE">${ALERT}</div>`)).toBe(1);
  });

  it('flags an alert inside an empty aria-live attribute with no live role', async () => {
    // An empty value counts as not set, and nothing above sets a value, so the default off holds.
    expect(await draftsFor(`<div aria-live="">${ALERT}</div>`)).toBe(1);
  });

  it('flags an alert inside an unknown aria-live value', async () => {
    // Chromium passes an unknown token through as written. The check reads it as off, which can
    // only make an alert less live, so it can never pass a silent alert.
    expect(await draftsFor(`<div aria-live="loud">${ALERT}</div>`)).toBe(1);
  });

  it('flags an alert in a polite region when the alert itself sets aria-live="off"', async () => {
    // The alert's own attribute is the nearest value for its own content.
    expect(
      await draftsFor(`<div aria-live="polite"><div class="pf-v6-c-alert" aria-live="off"><h4 class="pf-v6-c-alert__title">Saved</h4></div></div>`),
    ).toBe(1);
  });

  it('flags an alert under a role="timer" wrapper, whose implicit live value is off', async () => {
    expect(await draftsFor(`<div aria-live="polite"><div role="timer">${ALERT}</div></div>`)).toBe(1);
  });

  it('flags an alert under role="log" with an explicit aria-live="off", because the attribute beats the role', async () => {
    expect(await draftsFor(`<div role="log" aria-live="off">${ALERT}</div>`)).toBe(1);
  });

  it('flags an alert under role="status" with an unknown aria-live value, which the check reads as off', async () => {
    expect(await draftsFor(`<div role="status" aria-live="loud">${ALERT}</div>`)).toBe(1);
  });
});

describe('pf-toast-live-region: alerts hidden from assistive technology', () => {
  // A live region inside content hidden from assistive technology announces nothing, so an alert
  // there is as silent as one outside any live region. The rule read only the live values.
  it('flags an alert in a polite region inside an aria-hidden="true" wrapper', async () => {
    expect(await draftsFor(`<div aria-hidden="true"><div aria-live="polite">${ALERT}</div></div>`)).toBe(1);
  });

  it('flags an alert in a polite region inside an inert wrapper', async () => {
    expect(await draftsFor(`<div inert><div aria-live="polite">${ALERT}</div></div>`)).toBe(1);
  });

  it('flags an alert in a polite region inside a hidden wrapper', async () => {
    expect(await draftsFor(`<div hidden><div aria-live="polite">${ALERT}</div></div>`)).toBe(1);
  });

  it('flags an alert that is itself aria-hidden="true" inside a polite region', async () => {
    expect(
      await draftsFor(
        `<div aria-live="polite"><div class="pf-v6-c-alert" aria-hidden="true"><h4 class="pf-v6-c-alert__title">Saved</h4></div></div>`,
      ),
    ).toBe(1);
  });

  it('passes an alert in a polite region inside an aria-hidden="false" wrapper', async () => {
    expect(await draftsFor(`<div aria-hidden="false"><div aria-live="polite">${ALERT}</div></div>`)).toBe(0);
  });
});

// The drafts the check returns for a document whose body is given whole, with no wrapper.
async function toastDraftsForBody(body: string): Promise<Draft[]> {
  const pw = await browser.newPage({ viewport: { width: 800, height: 900 } });
  try {
    await pw.setContent(`<!doctype html><html lang="en"><head><meta charset="utf-8" /></head><body>${body}</body></html>`, {
      waitUntil: 'domcontentloaded',
    });
    const ctx: ProviderContext = {
      config: testConfig(),
      screen: { id: 'toast', url: 'http://127.0.0.1:5173/toast' },
      page: await adoptPage(pw),
    };
    const { drafts, gaps } = await checkPfToastLiveRegion(ctx);
    expect(gaps).toEqual([]);
    return drafts;
  } finally {
    await pw.close();
  }
}

// A PatternFly modal open at load: it sits outside the app root, which PatternFly hides from
// assistive technology while the modal is open.
const OPEN_MODAL = '<div class="pf-v6-c-backdrop"><div role="dialog" aria-modal="true" aria-label="Edit cluster"><button type="button">Close</button></div></div>';

describe('pf-toast-live-region: alerts behind an open modal dialog', () => {
  it('judges an alert in the app root by its live region while an open modal hides the root', async () => {
    // The modal hides the page behind it on purpose. When it closes, the live region works again.
    expect(await toastDraftsForBody(`<div id="root" aria-hidden="true"><div aria-live="polite">${ALERT}</div></div>${OPEN_MODAL}`)).toEqual([]);
  });

  it('still flags an alert in the app root with no live region while an open modal hides the root, as before', async () => {
    const drafts = await toastDraftsForBody(`<div id="root" aria-hidden="true"><main>${ALERT}</main></div>${OPEN_MODAL}`);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ confidence: 'fail', why: 'No polite or assertive live region reaches the alert.' });
  });

  it('flags an alert whose own container is aria-hidden, with an open modal and without one', async () => {
    const hiddenContainer = `<div id="root"><div aria-hidden="true"><div aria-live="polite">${ALERT}</div></div></div>`;
    for (const body of [hiddenContainer, `${hiddenContainer}${OPEN_MODAL}`, hiddenContainer.replace('<div id="root">', '<div id="root" aria-hidden="true">') + OPEN_MODAL]) {
      const drafts = await toastDraftsForBody(body);
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.confidence).toBe('fail');
      expect(drafts[0]?.why).toContain('hidden from assistive technology');
      expect(drafts[0]?.fix).toBe('Remove aria-hidden, inert, or hidden from the alert and the elements above it.');
    }
  });

  it('flags an alert in a hidden app root when no modal dialog is open', async () => {
    const drafts = await toastDraftsForBody(`<div id="root" aria-hidden="true"><div aria-live="polite">${ALERT}</div></div>`);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('fail');
  });

  it('does not count a modal dialog that is itself hidden as open', async () => {
    const drafts = await toastDraftsForBody(
      `<div id="root" aria-hidden="true"><div aria-live="polite">${ALERT}</div>${OPEN_MODAL}</div>`,
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('fail');
  });

  it('reports unverified, naming the open modal, when it cannot tell which element is the child of the body', async () => {
    // An element put straight under the html element, beside the body, so the top of the chain is
    // not the body the rule expects.
    const drafts = await toastDraftsForBody(
      `${OPEN_MODAL}<script>const stray = document.createElement('div'); stray.setAttribute('aria-hidden', 'true');` +
        ` stray.innerHTML = '<div aria-live="polite"><div class="pf-v6-c-alert"><h4 class="pf-v6-c-alert__title">Saved</h4></div></div>';` +
        ` document.documentElement.appendChild(stray);</script>`,
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('open modal dialog');
  });
});

// A toast group under the body, as PatternFly places it. A PatternFly modal sets aria-hidden on
// every other child of the body while it is open, so the toast group is hidden with the app root.
describe('pf-toast-live-region: a toast group hidden by an open modal dialog', () => {
  const APP_ROOT = '<div id="root" aria-hidden="true"><main><h1>Clusters</h1></main></div>';
  const LIVE_GROUP_HIDDEN = `<div class="pf-v6-c-alert-group pf-m-toast" aria-live="polite" aria-hidden="true">${ALERT}</div>`;
  // PatternFly renders the toast group as a live list inside a plain div it adds to the body.
  const PORTAL_HIDDEN = `<div aria-hidden="true"><ul role="list" aria-live="polite" class="pf-v6-c-alert-group pf-m-toast"><li>${ALERT}</li></ul></div>`;

  it('reports one undecided draft for a hidden live toast group under the body while a modal is open', async () => {
    const drafts = await toastDraftsForBody(`${APP_ROOT}${LIVE_GROUP_HIDDEN}${OPEN_MODAL}`);
    expect(drafts).toHaveLength(1);
    // The alert is hidden from the accessibility tree, so the draft carries no name for it.
    expect(drafts[0]).toMatchObject({ rule: 'pf-toast-live-region', confidence: 'unverified', elementName: null });
    expect(drafts[0]?.why).toContain('An open dialog hides the toast area from screen readers');
    expect(drafts[0]?.fix).toContain('check whether alerts can appear while this dialog is open');
  });

  it('reports one undecided draft for the toast group as PatternFly renders it while a modal is open', async () => {
    const drafts = await toastDraftsForBody(`${APP_ROOT}${PORTAL_HIDDEN}${OPEN_MODAL}`);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('An open dialog hides the toast area from screen readers');
  });

  it('still fails the same hidden toast group when no modal is open', async () => {
    for (const group of [LIVE_GROUP_HIDDEN, PORTAL_HIDDEN]) {
      const drafts = await toastDraftsForBody(`<div id="root"><main><h1>Clusters</h1></main></div>${group}`);
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.confidence).toBe('fail');
      expect(drafts[0]?.why).toContain('hidden from assistive technology');
    }
  });

  // The next cases carry no toast group class, so only the live region part of the rule can find
  // them.
  it('reports one undecided draft when a hidden body child is itself the live region, with no toast group class', async () => {
    for (const region of [
      `<div aria-live="polite" aria-hidden="true">${ALERT}</div>`,
      `<div role="status" aria-hidden="true">${ALERT}</div>`,
    ]) {
      const drafts = await toastDraftsForBody(`${APP_ROOT}${region}${OPEN_MODAL}`);
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.confidence).toBe('unverified');
      expect(drafts[0]?.why).toContain('An open dialog hides the toast area from screen readers');
    }
  });

  it('reports one undecided draft when the body is live and the hidden body child sits inside it', async () => {
    const drafts = await toastDraftsForBody(
      `<script>document.body.setAttribute('aria-live', 'polite');</script>${APP_ROOT}<div aria-hidden="true">${ALERT}</div>${OPEN_MODAL}`,
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('An open dialog hides the toast area from screen readers');
  });

  it('still passes a toast group under the body that is not hidden while a modal is open', async () => {
    const shown = `<div aria-live="polite" class="pf-v6-c-alert-group pf-m-toast">${ALERT}</div>`;
    expect(await toastDraftsForBody(`${APP_ROOT}${shown}${OPEN_MODAL}`)).toEqual([]);
  });
});

// PatternFly renders the toast group as soon as a toast AlertGroup mounts, before any alert is in it.
describe('pf-toast-live-region: an empty toast group hidden by an open modal dialog', () => {
  const APP_ROOT = '<div id="root" aria-hidden="true"><main><h1>Clusters</h1></main></div>';
  const SHOWN_ROOT = '<div id="root"><main><h1>Clusters</h1></main></div>';
  const emptyGroup = (portalHidden: boolean): string =>
    `<div${portalHidden ? ' aria-hidden="true"' : ''}><ul role="list" aria-live="polite" class="pf-v6-c-alert-group pf-m-toast"></ul></div>`;

  it('reports one undecided draft on an empty toast group hidden by an open modal', async () => {
    const drafts = await toastDraftsForBody(`${APP_ROOT}${emptyGroup(true)}${OPEN_MODAL}`);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.elementPath).not.toBe('');
    expect(drafts[0]?.why).toContain('An open dialog hides the toast area from screen readers');
    expect(drafts[0]?.fix).toContain('check whether alerts can appear while this dialog is open');
    expect(JSON.stringify(drafts[0])).not.toContain('pf-m-toast');
  });

  it('reports nothing new for the same hidden empty group when no modal is open', async () => {
    expect(await toastDraftsForBody(`${SHOWN_ROOT}${emptyGroup(true)}`)).toEqual([]);
  });

  it('reports exactly one draft, from the alert, for a hidden toast group that holds an alert', async () => {
    const holding = `<div aria-hidden="true"><ul role="list" aria-live="polite" class="pf-v6-c-alert-group pf-m-toast"><li>${ALERT}</li></ul></div>`;
    const drafts = await toastDraftsForBody(`${APP_ROOT}${holding}${OPEN_MODAL}`);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.whatUserExperiences).toBe('While the open dialog is shown, a screen reader may not announce this alert.');
  });

  it('reports nothing for an empty toast group that is not hidden while a modal is open', async () => {
    expect(await toastDraftsForBody(`${APP_ROOT}${emptyGroup(false)}${OPEN_MODAL}`)).toEqual([]);
  });

  // The page changes after the rule read its alerts. The change runs when the rule asks for the
  // toast groups, which it does once, after the alert walk, so the change lands at a fixed point.
  // Each change is a function that gets its values as data, and it throws when an element it needs
  // is missing, so a change that did nothing cannot pass as one that worked.
  const GROUP_QUERY = '[class~="pf-v6-c-alert-group"][class~="pf-m-toast"]';
  interface PageChangeData {
    groupQuery: string;
    alertId: string;
    alertTitle: string;
    bodyChildIndex: number;
  }
  const CHANGE_DATA: PageChangeData = { groupQuery: GROUP_QUERY, alertId: 'save-alert', alertTitle: 'Saved', bodyChildIndex: 1 };
  async function draftsWithChangeBeforeGroupQuery(body: string, change: (data: PageChangeData) => void): Promise<Draft[]> {
    const pw = await browser.newPage({ viewport: { width: 800, height: 900 } });
    try {
      await pw.setContent(`<!doctype html><html lang="en"><head><meta charset="utf-8" /></head><body>${body}</body></html>`, {
        waitUntil: 'domcontentloaded',
      });
      const adopted = await adoptPage(pw);
      const page: Page = {
        ...adopted,
        async queryAll(selector: string) {
          if (selector === GROUP_QUERY) {
            await pw.evaluate(change, CHANGE_DATA);
          }
          return adopted.queryAll(selector);
        },
      };
      const ctx: ProviderContext = { config: testConfig(), screen: { id: 'toast', url: 'http://127.0.0.1:5173/toast' }, page };
      const { drafts, gaps } = await checkPfToastLiveRegion(ctx);
      expect(gaps).toEqual([]);
      return drafts;
    } finally {
      await pw.close();
    }
  }
  const SAVE_ALERT = '<div id="save-alert" class="pf-v6-c-alert pf-m-success"><h4 class="pf-v6-c-alert__title">Saved</h4></div>';
  const MODAL_WITH_INLINE_ALERT = `<div class="pf-v6-c-backdrop"><div role="dialog" aria-modal="true" aria-label="Edit cluster"><button type="button">Close</button><div aria-live="polite">${SAVE_ALERT}</div></div></div>`;
  const GROUP_DRAFT_TEXT = 'While the open dialog is shown, a screen reader may not announce an alert shown in this toast area.';

  it('reports one undecided draft on the group when a listed alert that passed moves into the hidden group', async () => {
    const drafts = await draftsWithChangeBeforeGroupQuery(`${APP_ROOT}${emptyGroup(true)}${MODAL_WITH_INLINE_ALERT}`, (data) => {
      const alert = document.getElementById(data.alertId);
      const group = document.querySelector(data.groupQuery);
      if (alert === null || group === null) {
        throw new Error('the alert or the toast group is missing');
      }
      const item = document.createElement('li');
      item.appendChild(alert);
      group.appendChild(item);
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ confidence: 'unverified', whatUserExperiences: GROUP_DRAFT_TEXT });
  });

  it('reports one undecided draft on the group when a new toast reuses the id of a listed alert that passed', async () => {
    const drafts = await draftsWithChangeBeforeGroupQuery(`${APP_ROOT}${emptyGroup(true)}${MODAL_WITH_INLINE_ALERT}`, (data) => {
      const inline = document.getElementById(data.alertId);
      const group = document.querySelector(data.groupQuery);
      if (inline === null || group === null) {
        throw new Error('the inline alert or the toast group is missing');
      }
      inline.remove();
      // The new toast has the same markup and id as the inline alert, built element by element.
      const toast = document.createElement('div');
      toast.id = data.alertId;
      toast.className = 'pf-v6-c-alert pf-m-success';
      const title = document.createElement('h4');
      title.className = 'pf-v6-c-alert__title';
      title.textContent = data.alertTitle;
      toast.appendChild(title);
      const item = document.createElement('li');
      item.appendChild(toast);
      group.appendChild(item);
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ confidence: 'unverified', whatUserExperiences: GROUP_DRAFT_TEXT });
  });

  // The inline alert in the dialog has no live region, so it fails. Then the dialog removes it and
  // a new toast takes its id in the hidden group. The inline alert's draft is about that alert, and
  // the evidence floor or a waiver can hold it, so the group gets its own draft too.
  it('reports a draft on the group when a new toast takes the id of a failed alert that was outside any toast group', async () => {
    const modalWithSilentAlert = `<div class="pf-v6-c-backdrop"><div role="dialog" aria-modal="true" aria-label="Edit cluster"><button type="button">Close</button>${SAVE_ALERT}</div></div>`;
    const drafts = await draftsWithChangeBeforeGroupQuery(`${APP_ROOT}${emptyGroup(true)}${modalWithSilentAlert}`, (data) => {
      const inline = document.getElementById(data.alertId);
      const group = document.querySelector(data.groupQuery);
      if (inline === null || group === null) {
        throw new Error('the inline alert or the toast group is missing');
      }
      inline.remove();
      const toast = document.createElement('div');
      toast.id = data.alertId;
      toast.className = 'pf-v6-c-alert pf-m-success';
      const title = document.createElement('h4');
      title.className = 'pf-v6-c-alert__title';
      title.textContent = data.alertTitle;
      toast.appendChild(title);
      const item = document.createElement('li');
      item.appendChild(toast);
      group.appendChild(item);
    });
    expect(drafts.map((draft) => draft.confidence)).toEqual(['fail', 'unverified']);
    expect(drafts[0]?.elementPath).toContain('save-alert');
    expect(drafts[1]).toMatchObject({ confidence: 'unverified', whatUserExperiences: GROUP_DRAFT_TEXT });
  });

  it('reports one undecided draft on the group when it is hidden after its alert was read and passed', async () => {
    const shownHolding = `<div><ul role="list" aria-live="polite" class="pf-v6-c-alert-group pf-m-toast"><li>${ALERT}</li></ul></div>`;
    const drafts = await draftsWithChangeBeforeGroupQuery(`${APP_ROOT}${shownHolding}${OPEN_MODAL}`, (data) => {
      const portal = document.querySelectorAll('body > div')[data.bodyChildIndex];
      if (portal === undefined || portal.querySelector(data.groupQuery) === null) {
        throw new Error('the toast group portal is missing');
      }
      portal.setAttribute('aria-hidden', 'true');
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ confidence: 'unverified', whatUserExperiences: GROUP_DRAFT_TEXT });
  });

  it('reports unverified, naming the open modal, when it cannot tell which element is the child of the body', async () => {
    // The hidden group is put straight under the html element, beside the body, so the top of its
    // chain is not the body the rule expects. The alert check gives the same draft for an alert.
    const drafts = await toastDraftsForBody(
      `${APP_ROOT}${OPEN_MODAL}<script>const stray = document.createElement('div'); stray.setAttribute('aria-hidden', 'true');` +
        ` stray.innerHTML = '<ul role="list" aria-live="polite" class="pf-v6-c-alert-group pf-m-toast"></ul>';` +
        ` document.documentElement.appendChild(stray);</script>`,
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.confidence).toBe('unverified');
    expect(drafts[0]?.why).toContain('open modal dialog');
    expect(JSON.stringify(drafts[0])).not.toContain('pf-m-toast');
  });
});

describe('pf-toast-live-region: contained alerts stay silent', () => {
  it('passes an alert in a role="status" host that sits inside an aria-live="off" wrapper', async () => {
    // The nearest live value wins, and the status host is nearer than the off wrapper.
    expect(await draftsFor(`<div aria-live="off"><div role="status">${ALERT}</div></div>`)).toBe(0);
  });

  it('passes an alert in a polite region nested inside an off region', async () => {
    expect(await draftsFor(`<div aria-live="off"><div aria-live="polite">${ALERT}</div></div>`)).toBe(0);
  });


  it('passes an alert in role="status" with an empty aria-live, which falls back to the implicit polite', async () => {
    expect(await draftsFor(`<div role="status" aria-live="">${ALERT}</div>`)).toBe(0);
  });

  it('passes an alert in role="status" with aria-live="assertive", because the attribute beats the role', async () => {
    expect(await draftsFor(`<div role="status" aria-live="assertive">${ALERT}</div>`)).toBe(0);
  });

  it('passes an alert in a role="alert" host and in a role="log" host', async () => {
    expect(await draftsFor(`<div role="alert">${ALERT}</div>`)).toBe(0);
    expect(await draftsFor(`<div role="log">${ALERT}</div>`)).toBe(0);
  });

  it('uses the first recognized role in a role list, as browsers do', async () => {
    // "banana" is not a role, so the browser falls back to status, which is polite.
    expect(await draftsFor(`<div role="banana status">${ALERT}</div>`)).toBe(0);
  });
});

describe('pf-toast-live-region: role lists', () => {
  it('flags an alert when the first recognized role in the list has an off live value', async () => {
    // "banana" is skipped, "timer" is the role, and timer is off, so the polite region above
    // does not reach the alert.
    expect(await draftsFor(`<div aria-live="polite"><div role="banana timer">${ALERT}</div></div>`)).toBe(1);
  });

  it('does not treat a later live role as the role when an earlier token is a recognized role', async () => {
    // "region" is a recognized role and comes first, so "status" is a fallback that is never used
    // and the element has no live value of its own. Nothing above sets one, so the alert is silent.
    expect(await draftsFor(`<div role="region status">${ALERT}</div>`)).toBe(1);
  });
});

describe('pf-toast-live-region: shadow DOM slots', () => {
  it('reads the live region a slotted alert renders inside, not only its light DOM parents', async () => {
    // The accessibility tree follows the flat tree. Here the alert is slotted into a shadow root
    // whose role="status" wrapper surrounds the slot, and the light DOM wrapper above the host is
    // off. The status wrapper is nearer in the flat tree, so the alert is announced. A plain
    // parentElement walk skips the slot and reaches the off wrapper first.
    const body = `<div aria-live="off"><x-toaster>${ALERT}</x-toaster></div>
      <script>
        customElements.define('x-toaster', class extends HTMLElement {
          constructor() {
            super();
            this.attachShadow({ mode: 'open' }).innerHTML = '<div role="status"><slot></slot></div>';
          }
        });
      </script>`;
    expect(await draftsFor(body)).toBe(0);
  });
});

describe('pf-toast-live-region: role names match without regard to ASCII case, as Chromium matches them', () => {
  it('passes an alert in a role="STATUS" host, which Chromium exposes as status with polite', async () => {
    expect(await draftsFor(`<div role="STATUS">${ALERT}</div>`)).toBe(0);
  });

  it('flags an alert under role="TIMER" inside a polite region, because Chromium reads TIMER as timer, which is off', async () => {
    // Exact-case role matching would skip TIMER, reach the polite region, and pass a silent alert.
    expect(await draftsFor(`<div aria-live="polite"><div role="TIMER">${ALERT}</div></div>`)).toBe(1);
  });
});

// A component whose closed shadow root wraps its slot in the given markup. The alert is slotted
// into it. A closed root hides its slot from page script: assignedSlot reads null.
function closedHost(tag: string, shadow: string, light: string): string {
  return `<${tag}>${light}</${tag}>
    <script>
      customElements.define('${tag}', class extends HTMLElement {
        constructor() {
          super();
          this.attachShadow({ mode: 'closed' }).innerHTML = '${shadow}';
        }
      });
    </script>`;
}

describe('pf-toast-live-region: closed shadow roots', () => {
  it('flags an alert slotted into an aria-live="off" wrapper inside a closed shadow root, under a polite region', async () => {
    // The flat tree runs alert, slot, off wrapper, host, polite region. The off wrapper is nearer,
    // so the alert is silent. A walk that cannot see the closed slot skips the wrapper and passes.
    const body = `<div aria-live="polite">${closedHost('x-closed-off', '<div aria-live="off"><slot></slot></div>', ALERT)}</div>`;
    expect(await draftsFor(body)).toBe(1);
  });

  it('passes an alert slotted into a role="status" wrapper inside a closed shadow root, under an off region', async () => {
    const body = `<div aria-live="off">${closedHost('x-closed-status', '<div role="status"><slot></slot></div>', ALERT)}</div>`;
    expect(await draftsFor(body)).toBe(0);
  });
});

describe('pf-toast-live-region: a hostile or very deep page', () => {
  it('finishes, and reads the real flat tree, when the page redefines assignedSlot to make a loop', async () => {
    // Every element now claims to be its own slot. A walk that trusts page script never ends.
    const body = `<script>
        Object.defineProperty(Element.prototype, 'assignedSlot', { configurable: true, get() { return this; } });
      </script>
      <div aria-live="polite"><div aria-live="off">${ALERT}</div></div>`;
    expect(await draftsFor(body)).toBe(1);
  }, 20_000);

  it('discloses a gap, never a pass, when the ancestor walk passes the depth cap', async () => {
    // A polite region sits above 600 plain wrappers. The cap stops the walk before it gets there,
    // so the check cannot say what the alert resolves to.
    const body = `<div aria-live="polite">${'<div>'.repeat(600)}${ALERT}${'</div>'.repeat(600)}</div>`;
    const result = await resultFor(body);
    expect(result.drafts).toBe(0);
    expect(result.gaps).toEqual([
      expect.objectContaining({ ref: 'provider:pf-rulepack/pf-toast-live-region', state: 'not-covered' }),
    ]);
    expect(result.gaps[0]?.reason).toContain('512');
    // The 1,200 element page takes as long as a scan that waits, up to 16 seconds in a full run.
  }, SCAN_WITH_WAIT_LIMIT_MS);
});

describe('pf-toast-live-region: an alert that vanishes', () => {
  it('records the vanished alert as its own gap and still flags a loose alert on the same screen', async () => {
    // PatternFly toasts close on a timer. Here the first alert is removed after it is listed and
    // before its ancestors are read. The second alert sits in no live region.
    const body = `<div id="closing" role="status">${ALERT}</div><div id="loose">${ALERT}</div>`;
    const result = await resultFor(body, async (pw) => {
      await pw.evaluate(() => document.getElementById('closing')?.remove());
    });
    expect(result.drafts).toBe(1);
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0]).toMatchObject({ ref: 'provider:pf-rulepack/pf-toast-live-region', state: 'not-covered' });
    expect(result.gaps[0]?.reason).toContain('could not be found');
  });
});
