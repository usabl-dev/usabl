/**
 * Interaction probes for PatternFly dialog and menu focus behavior.
 * This unit reports observations and gaps. It never treats a dead click as coverage.
 * Focus checks stay inside Page predicates so selector strings are never compared to DOM path strings.
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { AxNode, Draft, ElementRef, ProviderContext } from '../../contracts/index.js';
import { type CarriedRow, readDraftRowsNow, readElementRow, withCarriedRow } from '../row-scope.js';
import { enabledToggle } from './pf-kebab-expanded-state.js';
import { SEL } from './selectors.js';

const FOCUS_SETTLE_TIMEOUT_MS = 2_500;
const FOCUS_POLL_INTERVAL_MS = 25;
// Successful openings do not consume the allowance for unanswered actions.
const MENU_MISS_LIMIT = 20;
const MENU_OPEN_WAIT_MS = 1_000;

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
  async function read() {
    const exposed: string[] = [];
    for (const dialog of await ctx.page.queryAll(SEL.dialog)) {
      if (await ctx.page.axAt(dialog.selector)) exposed.push(dialog.selector);
    }
    return exposed;
  }
  try {
    return await read();
  } catch (error) {
    // A calendar can replace a node between the selector and accessibility reads.
    // Read the current dialogs once more. Never repeat the click or hide a second error.
    if (!(error instanceof Error) || !error.message.includes('Could not find node with given id')) throw error;
    return read();
  }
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

const TREE_POPUP_SELECTOR = '[role="tree"]';

function isDetachedReadError(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes('Could not find node with given id') ||
    error.message.includes('No node with given id found') ||
    error.message.includes('is not attached')
  );
}

interface ExposedBaseline {
  ids: Set<number>;
  paths: Set<string>;
  sigs: Map<number, string>;
}

async function readExposed(
  ctx: ProviderContext,
  css: string,
): Promise<Array<{ selector: string; id: number | null; sig: string }>> {
  async function read() {
    const current: Array<{ selector: string; id: number | null; sig: string }> = [];
    for (const { selector } of await ctx.page.queryAll(css)) {
      const idBefore = await ctx.page.controlNodeId(selector);
      let ax = await ctx.page.axAt(selector);
      let id = idBefore;
      if (!ax && idBefore !== null) {
        const idAfter = await ctx.page.controlNodeId(selector);
        if (idAfter !== null && idAfter !== idBefore) {
          // The node at this selector remounted while axAt was reading it; re-read once.
          id = idAfter;
          ax = await ctx.page.axAt(selector);
        }
      }
      if (!ax) continue;
      current.push({ selector, id, sig: `${ax.role}|${ax.name ?? ''}` });
    }
    return current;
  }
  try {
    return await read();
  } catch (error) {
    if (!isDetachedReadError(error)) throw error;
    return read();
  }
}

async function exposedBySelector(
  ctx: ProviderContext,
  css: string,
  before?: ExposedBaseline,
  allowReplacement = false,
): Promise<string[]> {
  const current = await readExposed(ctx, css);
  if (!before || (before.ids.size === 0 && before.paths.size === 0)) {
    return current.map((entry) => entry.selector);
  }
  const currentIds = new Set<number>();
  for (const { id } of current) {
    if (id !== null) currentIds.add(id);
  }
  // A baseline node that vanished may have remounted at a shifted nth-child path (for example when
  // a spinner mounts ahead of an inline menu), so its path proves nothing. Match vanished baseline
  // nodes to new ones by role and name, and treat only net-new instances as fresh popups.
  const gone = new Map<string, number>();
  for (const [id, sig] of before.sigs) {
    if (!currentIds.has(id)) gone.set(sig, (gone.get(sig) ?? 0) + 1);
  }
  const added = current.filter(({ id }) => id !== null && !before.ids.has(id));
  const addedCounts = new Map<string, number>();
  for (const { sig } of added) addedCounts.set(sig, (addedCounts.get(sig) ?? 0) + 1);
  const fresh = added.filter(({ sig }) => (addedCounts.get(sig) ?? 0) > (gone.get(sig) ?? 0));
  if (fresh.length > 0) return fresh.map((entry) => entry.selector);
  return allowReplacement ? added.map((entry) => entry.selector) : [];
}

async function captureBaseline(ctx: ProviderContext, css: string): Promise<ExposedBaseline> {
  const ids = new Set<number>();
  const paths = new Set<string>();
  const sigs = new Map<number, string>();
  for (const { selector, id, sig } of await readExposed(ctx, css)) {
    paths.add(selector);
    if (id !== null) {
      ids.add(id);
      sigs.set(id, sig);
    }
  }
  return { ids, paths, sigs };
}

async function exposedMenus(ctx: ProviderContext, before?: ExposedBaseline, allowReplacement = false): Promise<string[]> {
  return exposedBySelector(ctx, SEL.menu, before, allowReplacement);
}

async function treePopupReachable(
  ctx: ProviderContext,
  tree: string,
  toggle: string,
): Promise<'reached' | 'not-entered' | 'moved-elsewhere'> {
  const { page } = ctx;
  if (await waitFor(() => page.activeElementWithin(tree), 250)) return 'reached';
  const canNavigate = async () => await page.activeElementIs(toggle) ||
    await page.activeElementWithin(tree) || await page.activeElementIs('body');
  if (!(await canNavigate())) return 'moved-elsewhere';
  await page.press('ArrowDown');
  if (await waitFor(() => page.activeElementWithin(tree), 500)) return 'reached';
  if (!(await canNavigate())) return 'moved-elsewhere';
  await page.tab();
  return (await waitFor(() => page.activeElementWithin(tree), 500)) ? 'reached' : 'not-entered';
}

async function openMenu(ctx: ProviderContext, selector: string, budget: { remaining: number }) {
  const { page } = ctx;
  if (!budget.remaining) return 'limit';
  const before = await captureBaseline(ctx, SEL.menu);
  const beforeTrees = await captureBaseline(ctx, TREE_POPUP_SELECTOR);
  const hasExpandedAttr = (await page.getAttribute(selector, 'aria-expanded')) !== null;
  const selfId = await page.controlNodeId(selector);
  const countOtherExpanded = async (): Promise<number> => {
    let count = 0;
    for (const other of await page.queryAll(SEL.menuToggle)) {
      if ((await page.getAttribute(other.selector, 'aria-expanded'))?.toLowerCase() !== 'true') continue;
      if (selfId !== null) {
        const id = await page.controlNodeId(other.selector);
        if (id === selfId) continue;
      } else if (other.selector === selector) {
        continue;
      }
      count += 1;
    }
    return count;
  };
  const beforeOtherExpandedCount = await countOtherExpanded();
  const anotherToggleCollapsed = async (): Promise<boolean> =>
    beforeOtherExpandedCount > 0 && (await countOtherExpanded()) < beforeOtherExpandedCount;
  const isExpanded = async () => (await page.getAttribute(selector, 'aria-expanded'))?.toLowerCase() === 'true';
  const isLoading = async () => await isExpanded() || (await page.getAttribute(selector, 'aria-busy'))?.toLowerCase() === 'true';
  let control = selector;
  let focusable = true;
  let sawUnexpandedPopup = false;
  for (const key of ['Enter', 'Space', 'ArrowDown', 'click']) {
    if (!budget.remaining) return 'limit';
    if (key !== 'click') {
      if (!focusable) continue;
      focusable = await page.focus(control);
      if (!focusable && control === selector) {
        const buttons = await page.queryAll(`${selector} :is(button, input[type="button"]):enabled`);
        if (buttons.length > 1) return 'ambiguous';
        if (buttons[0]) {
          control = buttons[0].selector;
          focusable = await page.focus(control);
        }
      }
      if (!focusable) continue;
    }
    // Charge the action until the browser confirms that it opened a popup.
    budget.remaining--;
    if (key === 'click') await page.click(selector);
    else await page.press(key);
    let opened: string[] = [];
    let openedTree: string | null = null;
    const appeared = async () => {
      const expanded = await isExpanded();
      // Only attribute a newly exposed popup to this toggle when the toggle expanded (or has no
      // aria-expanded attribute). Check other toggles only if no fresh popup appeared.
      if (!hasExpandedAttr || expanded) {
        opened = await exposedMenus(ctx, before);
        if (opened.length === 0 && expanded && await anotherToggleCollapsed()) {
          opened = await exposedMenus(ctx, before, true);
        }
        if (opened.length > 0) return true;
      } else {
        const unexpanded = await exposedMenus(ctx, before);
        if (unexpanded.length > 0) {
          // A mouse-only toggle that never updates aria-expanded still proves keyboard access is
          // broken when only click opened a popup. When keyboard also saw an unexpanded popup,
          // record it so the toggle cannot fall through to a false pass.
          if (key === 'click' && !sawUnexpandedPopup) {
            opened = unexpanded;
            return true;
          }
          sawUnexpandedPopup = true;
        }
      }
      if (expanded) {
        let trees = await exposedBySelector(ctx, TREE_POPUP_SELECTOR, beforeTrees);
        if (trees.length === 0 && await anotherToggleCollapsed()) {
          trees = await exposedBySelector(ctx, TREE_POPUP_SELECTOR, beforeTrees, true);
        }
        if (trees.length > 0) {
          openedTree = trees[0]!;
          return true;
        }
      }
      return false;
    };
    let didOpen = await waitFor(appeared, MENU_OPEN_WAIT_MS);
    let loading = !didOpen && await isLoading();
    // If clicking the wrapper neither opened a popup nor started loading, try clicking the single inner button.
    if (!didOpen && !loading && key === 'click' && control !== selector) {
      await page.click(control);
      didOpen = await waitFor(appeared, MENU_OPEN_WAIT_MS);
      loading = !didOpen && await isLoading();
    }
    if (!didOpen) {
      if (!loading) continue;
      if (!(await waitFor(appeared, FOCUS_SETTLE_TIMEOUT_MS - MENU_OPEN_WAIT_MS))) {
        return 'pending';
      }
    }
    if (key === 'click' && focusable) {
      // A slow first open may leave aria-expanded false until data loads, so Space can cancel Enter.
      // Close the popup and give Enter one clean retry before blocking on keyboard access.
      const openedIds = new Set<number>();
      for (const menu of opened) {
        const id = await page.controlNodeId(menu);
        if (id !== null) openedIds.add(id);
      }
      await page.press('Escape');
      // An unrelated popup can stay open, so wait for one of the popups the click showed to close.
      const closed = await waitFor(async () => {
        if (await isExpanded()) return false;
        const still = new Set((await readExposed(ctx, SEL.menu)).map(({ id }) => id));
        return openedIds.size === 0 || [...openedIds].some((id) => !still.has(id));
      }, MENU_OPEN_WAIT_MS);
      if (closed && await page.focus(control)) {
        const retryBefore = await captureBaseline(ctx, SEL.menu);
        let retryUnexpanded = false;
        await page.press('Enter');
        let retried: string[] = [];
        let retriedTree: string | null = null;
        const retryAppeared = async () => {
          const expanded = await isExpanded();
          if (!hasExpandedAttr || expanded) {
            retried = await exposedMenus(ctx, retryBefore);
            if (retried.length === 0 && expanded && await anotherToggleCollapsed()) {
              retried = await exposedMenus(ctx, retryBefore, true);
            }
            if (retried.length > 0) return true;
          } else if ((await exposedMenus(ctx, retryBefore)).length > 0) {
            retryUnexpanded = true;
          }
          if (expanded) {
            let trees = await exposedBySelector(ctx, TREE_POPUP_SELECTOR, beforeTrees);
            if (trees.length === 0 && await anotherToggleCollapsed()) {
              trees = await exposedBySelector(ctx, TREE_POPUP_SELECTOR, beforeTrees, true);
            }
            if (trees.length > 0) {
              retriedTree = trees[0]!;
              return true;
            }
          }
          return false;
        };
        if (await waitFor(retryAppeared, FOCUS_SETTLE_TIMEOUT_MS)) {
          budget.remaining++;
          if (retriedTree !== null) {
            const treeReach = await treePopupReachable(ctx, retriedTree, control);
            return treeReach === 'reached' ? 'other-popup' : treeReach === 'moved-elsewhere' ? 'tree-moved-elsewhere' : 'tree-unreachable';
          }
          return { key: 'Enter', opened: retried, focusable, control };
        }
        if (retryUnexpanded) return 'unexpanded';
      }
    }
    budget.remaining++;
    if (openedTree !== null) {
      if (key === 'click') {
        return { key, opened: [openedTree], focusable, control };
      }
      const treeReach = await treePopupReachable(ctx, openedTree, control);
      return treeReach === 'reached' ? 'other-popup' : treeReach === 'moved-elsewhere' ? 'tree-moved-elsewhere' : 'tree-unreachable';
    }
    return { key, opened, focusable, control };
  }
  return sawUnexpandedPopup ? 'unexpanded' : null;
}

async function reachItem(ctx: ProviderContext, menu: string, toggle: string) {
  const { page } = ctx;
  const read = () => page.menuItemState(menu, toggle);
  // A menu can drop focus to the body. Avoid sending keys to an unrelated control.
  const canNavigate = async () => await page.activeElementIs(toggle) ||
    await page.activeElementWithin(menu) || await page.activeElementIs('body');
  if (await waitFor(async () => await read() === 'reached', 250)) return 'reached';
  if (!(await canNavigate())) return 'unknown';
  await page.press('ArrowDown');
  // Tab can dismiss a menu before its own focus timer runs.
  if (await waitFor(async () => await read() === 'reached')) return 'reached';
  const beforeTab = await read();
  if (beforeTab === 'reached') return 'reached';
  if (!(await canNavigate())) return 'unknown';
  await page.tab();
  if (await waitFor(async () => await read() === 'reached')) return 'reached';
  // Tab may have dismissed the menu. Only use a definite miss from the open menu.
  return beforeTab;
}

export async function probeMenus(ctx: ProviderContext): Promise<Draft[]> {
  const toggles = await ctx.page.queryAll(SEL.menuToggle);
  const drafts: Draft[] = [];

  const budget = { remaining: MENU_MISS_LIMIT };
  for (const toggle of toggles) {
    const { selector } = toggle;
    const first = drafts.length;
    let row: CarriedRow | null = null;
    let activated = false;
    let openedIds: number[] = [];
    try {
      const node = await enabledToggle(ctx, selector);
      if (!node) continue;
      const report = (experience: string, why: string, fix: string, evidenceClass: Draft['evidenceClass']) => {
        drafts.push({
          ...draft(ctx, node, 'pf-kebab-expanded-state', selector, 'fail', experience, why, fix),
          evidenceClass,
        });
      };
      const popup = await ctx.page.getAttribute(selector, 'aria-haspopup');
      const declaresMenu = popup === 'menu' || popup === 'true';
      if ((await ctx.page.getAttribute(selector, 'aria-expanded')) === 'true') {
        if (!(await menuOpenFor(ctx, toggle))) {
          report('The toggle says its menu is open, but the check found no open menu.',
            'The toggle reports aria-expanded="true" while no menu is exposed.',
            'Check that the state follows the menu as it opens and closes.', 'preview');
        }
        continue;
      }

      row = await readElementRow(ctx.page, selector);
      activated = budget.remaining > 0;
      const result = await openMenu(ctx, selector, budget);
      if (result === 'limit') {
        drafts.push(draft(ctx, node, 'pf-kebab-expanded-state', selector, 'unverified',
          'The check stopped before it could test all menu toggles.',
          'The screen reached the limit of 20 actions that opened no menu.',
          'Check the remaining toggles with a keyboard or test them on a smaller screen.'));
        continue;
      }
      if (result === 'other-popup') {
        continue;
      }
      if (result === 'tree-unreachable' || result === 'tree-moved-elsewhere') {
        drafts.push(draft(ctx, node, 'pf-kebab-expanded-state', selector, 'unverified',
          result === 'tree-moved-elsewhere'
            ? 'The toggle opened a tree, and focus moved to another element instead of the tree.'
            : 'The toggle opened a tree, but keyboard focus could not reach an item in it.',
          result === 'tree-moved-elsewhere'
            ? 'The check opened the tree with the keyboard, and focus moved to another element instead of the tree.'
            : 'The check opened the tree with the keyboard, and Arrow Down and Tab did not enter it.',
          'Check that keyboard users can move into the open tree and navigate its items.'));
        continue;
      }
      if (result === 'pending') {
        drafts.push(draft(ctx, node, 'pf-kebab-expanded-state', selector, 'unverified',
          'The toggle reported an open or loading menu, but no menu appeared.',
          'The check waited 2.5 seconds and could not confirm the menu opened.',
          'Check that the items load and can be reached with a keyboard.'));
        continue;
      }
      if (result === 'unexpanded') {
        drafts.push(draft(ctx, node, 'pf-kebab-expanded-state', selector, 'unverified',
          'A popup appeared after activating the toggle, but the toggle did not report aria-expanded="true".',
          'The check could not confirm that the popup belongs to this toggle because aria-expanded never changed to true.',
          'Update aria-expanded to true when the menu opens and check that keyboard users can reach its items.'));
        continue;
      }
      if (result === 'ambiguous') {
        report('The check could not identify the menu button.',
          'Several buttons share the same toggle wrapper.',
          'Check which button opens the menu and put the menu attributes on that button.', 'preview');
        continue;
      }
      if (!result) {
        if (declaresMenu) {
          report('The check could not open the promised menu.',
            `The toggle declares aria-haspopup="${popup}" but no menu appeared.`,
            'Try the toggle with a keyboard and check that it opens a menu.', 'preview');
        }
        continue;
      }

      const [menu] = result.opened;
      for (const openedMenu of result.opened) {
        const id = await ctx.page.controlNodeId(openedMenu);
        if (id !== null) openedIds.push(id);
      }
      const reach = menu && result.opened.length === 1 && result.key !== 'click'
        ? await reachItem(ctx, menu, result.control) : 'unknown';
      if (reach === 'reached') continue;
      if (result.key === 'click') {
        report(result.focusable
          ? 'The menu opened with a click but stayed closed with Enter, Space and Arrow Down.'
          : 'The menu opened with a click, but the toggle could not take keyboard focus.',
          'WCAG 2.1.1 requires keyboard access to the menu.',
          'Use a focusable button and make Enter or Space open the menu.', 'deterministic');
      } else if (reach === 'missed') {
        report('The menu opened from the keyboard. Neither Arrow Down nor Tab reached an item.',
          'Focus did not reach a menu item and no item was on the Tab path.',
          'Move focus to the first item or use aria-activedescendant on the focused menu.', 'deterministic');
      } else {
        report('The check could not tell whether a keyboard user can reach an item.',
          'The keyboard probe could not confirm a path into the opened menu.',
          'Open the menu with a keyboard and check that you can reach its items.', 'preview');
      }
    } catch {
      drafts.push(draft(ctx, null, 'pf-kebab-expanded-state', selector, 'unverified',
        'Could not verify menu keyboard behavior.', 'The browser could not complete the menu probe.',
        'Verify the menu opens and closes cleanly, then run the check again.'));
    } finally {
      if (activated) {
        await ctx.page.press('Escape').catch(() => {});
        if (openedIds.length > 0) {
          // Wait briefly for the popup this toggle opened to finish unmounting so the next toggle
          // does not capture a closing menu in its baseline on a busy runner.
          await waitFor(async () => {
            const expanded = (await ctx.page.getAttribute(selector, 'aria-expanded'))?.toLowerCase() === 'true';
            if (expanded) return false;
            const still = new Set((await readExposed(ctx, SEL.menu)).map(({ id }) => id));
            return openedIds.every((id) => !still.has(id));
          }, MENU_OPEN_WAIT_MS).catch(() => {});
        }
      }
      await carryRowsSince(ctx, drafts, first, row);
    }
  }
  return drafts;
}
