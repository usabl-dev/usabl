/**
 * PatternFly rulepack provider for deterministic static checks and interaction probes.
 * This unit must never mint a verdict. It returns Drafts so the gate stays the only authority.
 */
import type {
  CoverageGap,
  Draft,
  PlannedApplicability,
  PlannedScreen,
  Provider,
  ProviderContext,
  ProviderOutput,
} from '../../contracts/index.js';
import { DECIDED_ON_PAGE } from '../applicability.js';
import { checkPfIconButtonName } from './pf-icon-button-name.js';
import { checkPfKebabExpandedState } from './pf-kebab-expanded-state.js';
import { checkPfRowActionNameUnique } from './pf-row-action-name-unique.js';
import { checkPfTableHeaderAssoc } from './pf-table-header-assoc.js';
import { checkPfToastLiveRegion } from './pf-toast-live-region.js';
import { checkPfToolbarLabeledWhenRepeated } from './pf-toolbar-labeled-when-repeated.js';
import { packNotApplicable } from '../design-system-pack.js';
import { readDraftRowsNow } from '../row-scope.js';
import { checkDialogTriggers, probeDialogs, probeMenus } from './probes.js';
import { SEL } from './selectors.js';

type RulepackCheck = (ctx: ProviderContext) => Promise<Draft[]>;

// A check may also report gaps of its own, for parts of the page it could not check, while it
// still returns drafts for the rest.
type CheckOutput = Draft[] | { drafts: Draft[]; gaps: CoverageGap[] };

// Each check carries a stable name so a check that throws can be disclosed by name in a gap.
interface NamedCheck {
  name: string;
  run: (ctx: ProviderContext) => Promise<CheckOutput>;
}

const STATIC_CHECKS: NamedCheck[] = [
  { name: 'pf-toast-live-region', run: checkPfToastLiveRegion },
  { name: 'pf-icon-button-name', run: checkPfIconButtonName },
  { name: 'pf-kebab-expanded-state', run: checkPfKebabExpandedState },
  { name: 'pf-table-header-assoc', run: checkPfTableHeaderAssoc },
  { name: 'pf-row-action-name-unique', run: checkPfRowActionNameUnique },
  { name: 'pf-toolbar-labeled-when-repeated', run: checkPfToolbarLabeledWhenRepeated },
];

// Probes run after the static checks because they click triggers and press keys, so they mutate
// the page. They are named the same way a static check is, so a throwing probe is disclosed too.
const PROBES: NamedCheck[] = [
  { name: 'probe-dialogs', run: probeDialogs },
  { name: 'probe-menus', run: probeMenus },
];

/**
 * Every rule the pack can emit, for the applicability record of a page without PatternFly. Keep it
 * equal to the rule ids the static checks and the probes write.
 */
export const PF_RULES: readonly string[] = [
  'pf-focus-into-dialog',
  'pf-icon-button-name',
  'pf-kebab-expanded-state',
  'pf-modal-focus-return',
  'pf-row-action-name-unique',
  'pf-table-header-assoc',
  'pf-toast-live-region',
  'pf-toolbar-labeled-when-repeated',
];

// One check that throws must not drop the whole rulepack's drafts. It becomes a scoped gap that
// names the check and the error, and the remaining checks still run and return their drafts.
function checkGap(name: string, message: string): CoverageGap {
  return {
    ref: `provider:pf-rulepack/${name}`,
    state: 'not-covered',
    reason: `rulepack check ${name} failed: ${message}`,
  };
}

// The one rule for where this pack runs before the page opens. The run below reads it too. On an
// app screen the first marker can appear when a trigger opens a dialog.
export function pfRulepackPlan(screen: PlannedScreen): PlannedApplicability {
  return screen.profile === 'docs'
    ? { applies: false, why: 'not on docs pages: the PatternFly rulepack runs on app screens only' }
    : { applies: true, why: DECIDED_ON_PAGE };
}

export function makeRulepackProvider(extraChecks: RulepackCheck[] = []): Provider {
  return {
    id: 'pf-rulepack',
    layer: 'pf',
    capabilities: ['live'],
    // The probes below click dialog and menu triggers and press Escape, so any provider that runs
    // after this one reads a page with open, closed, or refocused widgets in it.
    mutatesPageState: true,
    appliesBeforeScan: pfRulepackPlan,
    async run(ctx: ProviderContext): Promise<ProviderOutput> {
      // The PF selectors match nothing on docs, and the PF-worded copy reads wrong for a docs guide.
      // So the whole rulepack is a no-op on docs. App and default behavior stays unchanged.
      if (!pfRulepackPlan({ id: ctx.screen.id, profile: ctx.profile ?? 'app' }).applies) {
        return { drafts: [] };
      }

      // The initial marker decides whether the static checks and disclosure probes apply.
      // An explicit dialog trigger can mount the first PatternFly component on the page.
      const notApplicable = await packNotApplicable(ctx, {
        id: 'pf-rulepack',
        layer: 'pf',
        name: 'PatternFly',
        marker: SEL.pfMarker,
        rules: PF_RULES,
      });
      if (notApplicable !== null) {
        const { drafts, measured, gaps } = await checkDialogTriggers(ctx, false);
        if (measured || gaps.length > 0) {
          notApplicable.applicability = (notApplicable.applicability ?? []).filter(entry =>
            entry.rule !== 'pf-focus-into-dialog' && entry.rule !== 'pf-modal-focus-return',
          );
          notApplicable.drafts = drafts;
          if (gaps.length) notApplicable.gaps = gaps.map(message => checkGap('probe-dialogs', message));
        }
        return notApplicable;
      }

      // Static checks first, then probes, because probes mutate page state. Extra checks name
      // themselves by position so an injected check that throws is still disclosed.
      const named: NamedCheck[] = [
        ...STATIC_CHECKS,
        ...PROBES,
        ...extraChecks.map((run, index) => ({ name: `extra-check-${index + 1}`, run })),
      ];

      const drafts: Draft[] = [];
      const gaps: CoverageGap[] = [];

      // Each check runs inside its own try/catch, so one check that throws is scoped to a disclosed
      // gap and the checks after it still run. Silence is not evidence, so the throw is disclosed.
      for (const check of named) {
        try {
          const output = await check.run(ctx);
          // Each draft's table row is read as soon as its check returns, on the page that check
          // judged. A static check only reads, and the probes after it click, which can insert or
          // move table rows. The probes read each control's row before they act on it, so those
          // drafts already carry one and are not read again here.
          if (Array.isArray(output)) {
            drafts.push(...(await readDraftRowsNow(ctx.page, output)));
          } else {
            drafts.push(...(await readDraftRowsNow(ctx.page, output.drafts)));
            gaps.push(...output.gaps);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          gaps.push(checkGap(check.name, message));
        }
      }

      return { drafts, gaps };
    },
  };
}
