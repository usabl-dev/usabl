/**
 * Static repeated-toolbar naming check for PatternFly layouts.
 * This unit must never fail a single unnamed toolbar. Ambiguity starts only when toolbars repeat.
 */
import type { Draft, ProviderContext } from '../../contracts/index.js';
import { SEL } from './selectors.js';

export async function checkPfToolbarLabeledWhenRepeated(ctx: ProviderContext): Promise<Draft[]> {
  const toolbars = await ctx.page.queryAll(SEL.toolbar);
  if (toolbars.length < 2) {
    return [];
  }

  const drafts: Draft[] = [];
  // WAI-ARIA requires labels when the application has multiple toolbar roles.
  // PatternFly also uses this class on ordinary layout containers.
  const controls = [];
  for (const toolbar of toolbars) {
    controls.push({ toolbar, node: await ctx.page.axAt(toolbar.selector) });
  }
  const repeatedRole = controls.filter(({ node }) => node?.role === 'toolbar').length > 1;
  for (const { toolbar, node } of controls) {
    const name = node?.name?.trim() ?? '';
    if (name.length > 0) {
      continue;
    }

    drafts.push({
      rule: 'pf-toolbar-labeled-when-repeated',
      layer: 'pf',
      severity: 'moderate',
      evidenceClass: repeatedRole && node?.role === 'toolbar' ? 'deterministic' : 'preview',
      screenId: ctx.screen.id,
      elementPath: toolbar.selector,
      elementName: null,
      role: node?.role ?? null,
      whatUserExperiences: 'People may have trouble distinguishing these groups of controls.',
      why: 'This group has no accessible name. WAI-ARIA requires labels on repeated toolbar roles.',
      fix: 'Label each toolbar role. For a layout container, check whether its controls need a group label.',
      evidence: {
        name: { value: node?.name ?? null, source: 'ax-tree', fromTree: true },
        role: { value: node?.role ?? null, source: 'ax-tree', fromTree: true },
      },
      confidence: 'fail',
    });
  }

  return drafts;
}
