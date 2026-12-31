/**
 * Static table header association check for PatternFly tables.
 * H63 permits plain headers in simple tables. Test the direction before reporting one.
 */
import type { Draft, ProviderContext } from '../../contracts/index.js';
import { SEL } from './selectors.js';

export async function checkPfTableHeaderAssoc(ctx: ProviderContext): Promise<Draft[]> {
  const headers = await ctx.page.queryAll(SEL.unscopedTh);
  const drafts: Draft[] = [];

  for (const header of headers) {
    const node = await ctx.page.axAt(header.selector);
    if (!node?.role) continue;
    const conflict = await ctx.page.headerConflict(header.selector, node.role);
    if (!conflict) continue;
    const uncertain = conflict === 'unknown';
    drafts.push({
      rule: 'pf-table-header-assoc',
      layer: 'pf',
      severity: 'serious',
      evidenceClass: uncertain ? 'preview' : 'deterministic',
      screenId: ctx.screen.id,
      elementPath: header.selector,
      elementName: node?.name ?? null,
      role: node?.role ?? null,
      whatUserExperiences: uncertain
        ? 'The check could not tell which cells this header labels.'
        : 'People using a screen reader may lose row or column context.',
      why: uncertain
        ? 'The layout or header direction leaves the automatic association unclear.'
        : 'The header spans cells, shares a level with another header on the same axis or has an ambiguous direction.',
      fix: 'Set scope on header cells, or provide ids that data cells reference.',
      evidence: {
        name: { value: node?.name ?? null, source: 'ax-tree', fromTree: true },
        role: { value: node?.role ?? null, source: 'ax-tree', fromTree: true },
      },
      confidence: 'fail',
    });
  }

  return drafts;
}
