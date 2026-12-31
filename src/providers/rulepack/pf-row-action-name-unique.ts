/**
 * Static duplicate row-action name check for PatternFly tables.
 * A repeated name can make sense in row context. WCAG 2.4.6 asks for descriptive labels.
 */
import type { Draft, ProviderContext } from '../../contracts/index.js';
import { SEL } from './selectors.js';

interface NamedAction {
  selector: string;
  name: string;
  role: string | null;
}

export async function checkPfRowActionNameUnique(ctx: ProviderContext): Promise<Draft[]> {
  const actions = await ctx.page.queryAll(SEL.rowActionButton);
  const byName = new Map<string, NamedAction[]>();

  for (const action of actions) {
    const node = await ctx.page.axAt(action.selector);
    const rawName = node?.name ?? '';
    const name = rawName.trim();
    if (name.length === 0) {
      continue;
    }

    const group = byName.get(name);
    const entry: NamedAction = { selector: action.selector, name, role: node?.role ?? null };
    if (group) {
      group.push(entry);
      continue;
    }
    byName.set(name, [entry]);
  }

  const drafts: Draft[] = [];
  for (const [name, group] of byName) {
    if (group.length < 2) {
      continue;
    }

    for (const action of group) {
      drafts.push({
        rule: 'pf-row-action-name-unique',
        layer: 'pf',
        severity: 'serious',
        evidenceClass: 'preview',
        screenId: ctx.screen.id,
        elementPath: action.selector,
        elementName: action.name,
        role: action.role,
        whatUserExperiences: 'People browsing a list of buttons may have trouble telling these actions apart.',
        why: 'Several table actions share an accessible name. Check whether the row gives enough context.',
        fix: 'Include row context in each action name, such as the row item name.',
        evidence: {
          name: { value: action.name, source: 'ax-tree', fromTree: true },
          role: { value: action.role, source: 'ax-tree', fromTree: true },
          extra: { duplicateName: name, duplicateCount: group.length },
        },
        confidence: 'fail',
      });
    }
  }

  return drafts;
}
