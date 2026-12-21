/**
 * Interaction probes for PatternFly dialog and menu focus behavior.
 * This unit reports observations and gaps. It never treats a dead click as coverage.
 * Focus checks stay inside Page predicates so selector strings are never compared to DOM path strings.
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { AxNode, Draft, ElementRef, ProviderContext } from '../../contracts/index.js';
import { type CarriedRow, readDraftRowsNow, readElementRow, withCarriedRow } from '../row-scope.js';
import { SEL } from './selectors.js';

const FOCUS_SETTLE_TIMEOUT_MS = 2_500;
const FOCUS_POLL_INTERVAL_MS = 25;

function evidenceFromNode(node: AxNode | null): Draft['evidence'] {
  if (node === null) {
    return {};
  }

  return {
    name: { value: node.name, source: 'ax-tree', fromTree: true },
    role: { value: node.role, source: 'ax-tree', fromTree: true },
  };
}

function draft(
  ctx: ProviderContext,
  node: AxNode | null,
  rule: string,
  elementPath: string,
  confidence: Draft['confidence'],
  whatUserExperiences: string,
  why: string,
  fix: string,
): Draft {
  return {
    rule,
    layer: 'pf',
    severity: 'serious',
    evidenceClass: 'deterministic',
    screenId: ctx.screen.id,
    elementPath,
    elementName: node?.name ?? null,
    role: node?.role ?? null,
    whatUserExperiences,
    why,
    fix,
    evidence: evidenceFromNode(node),
    confidence,
  };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = FOCUS_SETTLE_TIMEOUT_MS): Promise<boolean> {
  // PatternFly can move focus into dialogs after paint, so a single sync check can race.
  // Polling up to the settle timeout still fails closed when focus never reaches the target.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (await predicate()) {
      return true;
    }
    await delay(FOCUS_POLL_INTERVAL_MS);
  }
  return false;
}

/**
 * Carries the table row of the control the probe acted on onto each draft made for that control.
 * The row is read before the click, because the click, the Escape after it, or the page's reaction
 * to them can move the control's own row, and the control's path then names a control in another
 * row. When the probe did not click, the page has not changed since the last control, so the row is
 * read now. Every draft a probe makes for a control is about that control.
 */
async function carryRowsSince(ctx: ProviderContext, drafts: Draft[], first: number, row: CarriedRow | null): Promise<void> {
  const made = drafts.slice(first);
  drafts.splice(first, made.length, ...(row === null ? await readDraftRowsNow(ctx.page, made) : made.map((d) => withCarriedRow(d, row))));
}

export async function probeDialogs(ctx: ProviderContext): Promise<Draft[]> {
  return (await checkDialogTriggers(ctx, true)).drafts;
}

// A portal can place the modal outside the trigger's subtree. A hidden dialog
// already in the document should count only after it becomes exposed.
async function exposedDialogs(ctx: ProviderContext): Promise<string[]> {
  const exposed: string[] = [];
  for (const dialog of await ctx.page.queryAll(SEL.dialog)) {
    if (await ctx.page.axAt(dialog.selector)) exposed.push(dialog.selector);
  }
  return exposed;
}

const PF_DIALOG = `:is(${SEL.dialog}):is(${SEL.pfMarker}), :is(${SEL.dialog}):has(:is(${SEL.pfMarker}))`;

async function dialogTarget(ctx: ProviderContext, opened: string[], controls: string | null) {
  if (opened.length <= 1) return opened[0];
  const ids = new Set(controls?.trim().split(/\s+/).filter(Boolean));
  const matches: string[] = [];
  for (const selector of opened) {
    if (ids.has(await ctx.page.getAttribute(selector, 'id') ?? '')) matches.push(selector);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export async function checkDialogTriggers(ctx: ProviderContext, markedPage: boolean) {
  const triggers = await ctx.page.queryAll(markedPage ? SEL.dialogTrigger : '[aria-haspopup="dialog"]');
  const drafts: Draft[] = [];
  const gaps: string[] = [];
  let measured = false;

  for (const trigger of triggers) {
    const first = drafts.length;
    let row: CarriedRow | null = null;
    let activated = false;
    try {
      const triggerNode = await ctx.page.axAt(trigger.selector);
      if (!triggerNode || triggerNode.states['disabled'] === true ||
        await ctx.page.getAttribute(trigger.selector, 'disabled') !== null ||
        (await ctx.page.getAttribute(trigger.selector, 'aria-disabled'))?.toLowerCase() === 'true') continue;
      // SEL.dialogTrigger has two arms and they mean different things when no dialog opens.
      // aria-haspopup="dialog" is a promise, so a dialog that never appears is a broken promise.
      // A plain disclosure control is only a candidate for being a dialog trigger, so it
      // showing something that is not a dialog says nothing about the page and is not reported.
      const declaresDialog = (await ctx.page.getAttribute(trigger.selector, 'aria-haspopup')) === 'dialog';
      if (!markedPage && !declaresDialog) continue;
      const controls = await ctx.page.getAttribute(trigger.selector, 'aria-controls');
      const openerId = await ctx.page.controlNodeId(trigger.selector);
      const before = new Set(await exposedDialogs(ctx));
      row = await readElementRow(ctx.page, trigger.selector);
      await ctx.page.click(trigger.selector);
      activated = true;

      let candidates: string[] = [];
      await waitFor(async () => {
        candidates = (await exposedDialogs(ctx)).filter(selector => !before.has(selector));
        return candidates.length > 0;
      });
      const dialog = await dialogTarget(ctx, candidates, controls);
      if (dialog === undefined) {
        if (!declaresDialog && candidates.length === 0) continue;
        const reason = candidates.length > 0
          ? 'Several dialogs appeared. Use aria-controls to identify the dialog that should receive focus.'
          : 'The trigger declares aria-haspopup="dialog" but no dialog appeared. Check the trigger and its dialog.';
        await ctx.page.press('Escape');
        if (!markedPage) {
          gaps.push(reason);
          continue;
        }
        drafts.push(
          draft(
            ctx,
            triggerNode,
            'pf-focus-into-dialog',
            trigger.selector,
            'unverified',
            'Could not verify dialog focus behavior.',
            reason,
            'Confirm the trigger opens a dialog, or remove aria-haspopup="dialog".',
          ),
        );
        continue;
      }

      const opened = dialog;
      const applies = markedPage || (await ctx.page.queryAll(PF_DIALOG)).some(item => item.selector === opened);
      const focusEnteredDialog = applies && await waitFor(() => ctx.page.activeElementWithin(opened));
      measured ||= applies;
      if (applies && !focusEnteredDialog) {
        drafts.push(
          draft(
            ctx,
            triggerNode,
            'pf-focus-into-dialog',
            trigger.selector,
            'fail',
            'Focus does not move into the dialog when it opens; keyboard users remain behind the backdrop.',
            'The ARIA dialog pattern requires focus to move to the dialog or its first focusable element on open.',
            'Move focus to the PatternFly <Modal> initial focus target on render.',
          ),
        );
      }

      await ctx.page.press('Escape');
      activated = false;
      const closed = await waitFor(async () => !(await exposedDialogs(ctx)).includes(opened));
      if (!closed) {
        if (!applies) {
          gaps.push('The dialog stayed open after Escape. Check how it closes before probing other triggers.');
          break;
        }
        drafts.push(
          draft(
            ctx,
            triggerNode,
            'pf-modal-focus-return',
            trigger.selector,
            'unverified',
            'Could not verify focus after closing the dialog.',
            'The dialog was still open after Escape.',
            'Check how the dialog closes and where focus goes after it closes.',
          ),
        );
        break;
      }
      if (!applies) continue;
      // A table can reorder its rows on dismissal. The old path can name a different button.
      if (!(await waitFor(async () => openerId === null
        ? ctx.page.activeElementIs(trigger.selector)
        : await ctx.page.focusedNodeId() === openerId))) {
        drafts.push(
          draft(
            ctx,
            triggerNode,
            'pf-modal-focus-return',
            trigger.selector,
            'fail',
            'After closing the dialog, focus is lost instead of returning to the button that opened it.',
            'WCAG 2.4.3: focus must return to the triggering element on dialog close, or screen-reader users lose their place.',
            "Call .focus() on the trigger in the modal's onClose handler.",
          ),
        );
      }
    } catch (err) {
      if (activated) await ctx.page.press('Escape').catch(() => {});
      if (!markedPage) {
        gaps.push('Could not complete the dialog interaction. Check that the trigger opens and closes its dialog.');
        break;
      }
      const message = err instanceof Error ? err.message : String(err);
      drafts.push(
        draft(
          ctx,
          null,
          'pf-modal-focus-return',
          trigger.selector,
          'unverified',
          'Could not verify dialog focus behavior.',
          `The dialog probe failed: ${message}`,
          'Verify the dialog opens and closes cleanly, then re-run.',
        ),
      );
    } finally {
      await carryRowsSince(ctx, drafts, first, row);
    }
  }

  return { drafts, measured, gaps };
}

/**
 * Whether a menu is open on the page for an expanded toggle: the element its aria-controls names is
 * exposed to assistive technology, or any menu on the page is. A menu that stays in the page while
 * it is closed is hidden from assistive technology, so it does not count.
 */
async function menuOpenFor(ctx: ProviderContext, toggle: ElementRef): Promise<boolean> {
  const controls = (await ctx.page.getAttribute(toggle.selector, 'aria-controls')) ?? '';
  for (const id of controls.split(/\s+/).filter((token) => token.length > 0)) {
    // An attribute selector with the id quoted, so an id with any character still names one element.
    const selector = `[id="${id.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
    if ((await ctx.page.axAt(selector)) !== null) {
      return true;
    }
  }
  for (const menu of await ctx.page.queryAll(SEL.menu)) {
    if ((await ctx.page.axAt(menu.selector)) !== null) {
      return true;
    }
  }
  return false;
}

// What the menu focus finding says. The probe opens the menu with a mouse click (page.click) and
// reads focus. It presses no key before it looks, so the text names the click, what the rule
// expects, and where focus was, and says nothing about Tab or any other way to reach the items.
//
// Where focus was comes from reads made after the wait gave up, in a fixed order, so each sentence
// rests on one read at one moment: the toggle first, then the menu, with the same read the wait
// polls. Focus that reaches the menu late gives the "in the menu" sentence, which says the rule
// still reports it, and keeps the finding.
// A read that fails gives the sentence that says so, so the read never turns the finding into a
// probe failure.
async function menuFocusLeftText(ctx: ProviderContext, toggleSelector: string, openedMenus: readonly ElementRef[]): Promise<string> {
  let where: string;
  try {
    if (await ctx.page.activeElementIs(toggleSelector)) {
      where = 'When the check looked after the wait, focus was on the toggle.';
    } else if (await focusWithinAny(ctx, openedMenus)) {
      where = 'When the check looked again after the wait, focus was in the menu. Focus arrived later than the check waits, so the rule still reports it.';
    } else {
      where = 'When the check looked after the wait, focus was outside the menu.';
    }
  } catch {
    where = 'The check could not read where focus was after the wait.';
  }
  return `The check opened this menu with a mouse click on the toggle. This rule expects focus to move into the menu when the menu opens. Focus did not move into the menu in the time the check waited. ${where} The check did not test other ways to reach the menu items.`;
}

// Whether focus is inside any of the menus the click opened.
async function focusWithinAny(ctx: ProviderContext, menus: readonly ElementRef[]): Promise<boolean> {
  for (const menu of menus) {
    if (await ctx.page.activeElementWithin(menu.selector)) {
      return true;
    }
  }
  return false;
}

export async function probeMenus(ctx: ProviderContext): Promise<Draft[]> {
  const toggles = await ctx.page.queryAll(SEL.menuToggle);
  const drafts: Draft[] = [];

  for (const toggle of toggles) {
    const first = drafts.length;
    let row: CarriedRow | null = null;
    try {
      const toggleNode = await ctx.page.axAt(toggle.selector);
      // A toggle whose menu is already open closes it on the click, so the click would show no new
      // menu and read as a promise broken. Its menu is left as it is. A toggle that says it is
      // expanded while no menu is open reports a state that is not true, which is itself an
      // accessibility barrier the probe cannot judge, so it says so instead of skipping in silence.
      if ((await ctx.page.getAttribute(toggle.selector, 'aria-expanded')) === 'true') {
        if (!(await menuOpenFor(ctx, toggle))) {
          drafts.push(
            draft(
              ctx,
              toggleNode,
              'pf-kebab-expanded-state',
              toggle.selector,
              'unverified',
              'Could not verify menu focus behavior.',
              'The toggle reports aria-expanded="true", but no menu is open on the page, so the probe could not check where focus goes.',
              'Set aria-expanded to "true" only while the menu is open, and to "false" when it closes.',
            ),
          );
        }
        continue;
      }
      // aria-haspopup="menu", and "true", its legacy synonym, promise a menu. A PatternFly
      // MenuToggle found by its OUIA type promises nothing by markup alone.
      const haspopup = await ctx.page.getAttribute(toggle.selector, 'aria-haspopup');
      const declaresMenu = haspopup === 'menu' || haspopup === 'true';
      // Record the menus already open before this toggle acts. The menu this toggle opens is one
      // that appears now but was not present before the click. Scoping the focus check to those,
      // rather than any [role=menu] on the page, fixes both directions: a stale menu sitting ahead
      // in query order no longer causes a false fail, and focus resting in an unrelated already-open
      // menu no longer counts as this toggle's success (a false pass).
      //
      // A menu can also stay in the page while it is closed, hidden from assistive technology, as a
      // menu toggled with the hidden attribute is. The click exposes it rather than adding it, so a
      // menu hidden before the click and exposed after it counts as opened too.
      const before = await ctx.page.queryAll(SEL.menu);
      const menusBefore = new Set(before.map((menu) => menu.selector));
      const hiddenBefore: ElementRef[] = [];
      for (const menu of before) {
        if ((await ctx.page.axAt(menu.selector)) === null) {
          hiddenBefore.push(menu);
        }
      }
      row = await readElementRow(ctx.page, toggle.selector);
      await ctx.page.click(toggle.selector);

      // A menu can mount a moment after the click, so wait for it the way the dialog probe waits
      // for its dialog. Read once at once, a late menu was missed with no draft.
      let openedMenus: ElementRef[] = [];
      await waitFor(async () => {
        openedMenus = (await ctx.page.queryAll(SEL.menu)).filter((menu) => !menusBefore.has(menu.selector));
        for (const menu of hiddenBefore) {
          if ((await ctx.page.axAt(menu.selector)) !== null) {
            openedMenus.push(menu);
          }
        }
        return openedMenus.length > 0;
      });
      if (openedMenus.length === 0) {
        await ctx.page.press('Escape');
        // A toggle that promised a menu and opened none is a promise the probe could not check.
        // Any other toggle opened something that is not a menu, which says nothing about it.
        if (declaresMenu) {
          drafts.push(
            draft(
              ctx,
              toggleNode,
              'pf-kebab-expanded-state',
              toggle.selector,
              'unverified',
              'Could not verify menu focus behavior.',
              `The toggle declares aria-haspopup="${haspopup}" but no menu appeared when it was activated, so the probe could not check where focus goes.`,
              'Confirm the toggle opens a menu, or remove aria-haspopup from it.',
            ),
          );
        }
        continue;
      }

      // Focus can arrive a frame after the menu mounts, so poll, but only against the menu that
      // opened. A stale or unrelated menu is excluded, so its focus cannot pass for this toggle.
      const focusEnteredMenu = await waitFor(() => focusWithinAny(ctx, openedMenus));

      if (!focusEnteredMenu) {
        drafts.push(
          draft(
            ctx,
            toggleNode,
            'pf-kebab-expanded-state',
            toggle.selector,
            'fail',
            await menuFocusLeftText(ctx, toggle.selector, openedMenus),
            'The ARIA menu and menubar pattern says that when a menu opens, focus should move to an item inside the menu.',
            'Focus the first menu item when the PatternFly menu opens.',
          ),
        );
      }

      await ctx.page.press('Escape');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      drafts.push(
        draft(
          ctx,
          null,
          'pf-kebab-expanded-state',
          toggle.selector,
          'unverified',
          'Could not verify menu focus behavior.',
          `The menu probe failed: ${message}`,
          'Verify the menu opens and closes cleanly, then re-run.',
        ),
      );
    } finally {
      await carryRowsSince(ctx, drafts, first, row);
    }
  }

  return drafts;
}
