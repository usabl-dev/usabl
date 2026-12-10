/**
 * Provider execution seam for accessibility checks.
 * Providers return drafts, and optionally a record of which rules applied. This unit must never
 * decide a verdict, and it must never read applicability as evidence of anything. A walk record a
 * provider returns is passed through for checkPage's blank-page check and read for nothing else.
 * A denied or failing provider becomes an explicit CoverageGap so coverage is honest.
 */
import type {
  Capability,
  CoverageGap,
  Draft,
  Provider,
  ProviderContext,
  ProviderNote,
  ProviderOutput,
  ProviderRunResult,
  RuleApplicability,
  TranscriptStop,
  WalkRecord,
} from '../contracts/index.js';
import { firstLine } from '../primitives/first-line.js';
import { readDraftRowsNow } from './row-scope.js';

/**
 * Thrown by a provider that failed part way and still has preview drafts from the work it finished,
 * such as the silent change rule's drafts for the steps a flow ran before one threw. The failure is
 * a gap as any thrown error is, with the first line of its message only. Only drafts that are not
 * deterministic are kept, so a failed run can never add evidence that decides a verdict.
 */
export class ProviderRunFailed extends Error {
  readonly drafts: Draft[];

  constructor(message: string, drafts: Draft[]) {
    super(message);
    this.name = 'ProviderRunFailed';
    this.drafts = drafts;
  }
}

function deniedCapabilities(provider: Provider, allowed: Set<Capability>): Capability[] {
  return provider.capabilities.filter((capability) => !allowed.has(capability));
}

function capabilityGap(providerId: string, denied: Capability[]): CoverageGap {
  return {
    ref: `provider:${providerId}`,
    state: 'capability-denied',
    reason: `provider ${providerId} denied capability: ${denied.join(', ')}`,
  };
}

function notCoveredGap(providerId: string, message: string): CoverageGap {
  return {
    ref: `provider:${providerId}`,
    state: 'not-covered',
    reason: `provider ${providerId} failed: ${message}`,
  };
}

function dirtyPageGap(providerId: string, mutatorId: string): CoverageGap {
  // `skipped` says we chose not to run it, which is a different fact from a provider that failed.
  return {
    ref: `provider:${providerId}`,
    state: 'skipped',
    reason: `provider ${providerId} needs the page as loaded, but provider ${mutatorId} already changed page state`,
  };
}

/**
 * Providers that change the page run last, so a provider reading the loaded page still sees it.
 * Among those, a provider that may move the page on purpose (a flow or a voice contract) runs after
 * the ones that only click and never mean to leave, such as the PatternFly probes, so the address
 * read taken before the first of them comes after every provider that should leave the page where
 * it was. The core stack already lists the probes before the requirement providers, so this keeps
 * the order every CLI scan had. Each group keeps the caller's order, because a provider list is
 * also a stated running order.
 */
const readsOnly = (provider: Provider): boolean => provider.mutatesPageState !== true && provider.navigatesOnPurpose !== true;

function orderByPageEffect(providers: Provider[]): Provider[] {
  const navigates = (provider: Provider): boolean => provider.navigatesOnPurpose === true;
  return [
    ...providers.filter(readsOnly),
    ...providers.filter((provider) => provider.mutatesPageState === true && !navigates(provider)),
    ...providers.filter(navigates),
  ];
}

/**
 * Normalizes the two shapes a provider may return. A bare Draft[] says nothing about which rules
 * applied, and nothing is the honest reading of that, so it contributes no applicability.
 *
 * Provider is an exported contract of a published package, so a provider written outside this
 * repository is a real caller the compiler never checked. Drafts, applicability, gaps, and notes are read
 * as the untyped values they really are: anything that is not an array reports nothing, rather than
 * spreading a string into the record one character at a time. This is the only seam that reads a
 * provider return, so it is the only place that needs the check.
 */
function normalizeOutput(output: Draft[] | ProviderOutput): Required<Omit<ProviderOutput, 'walk'>> & { walk: WalkRecord | null } {
  if (Array.isArray(output)) {
    return { drafts: output, applicability: [], gaps: [], notes: [], walk: null };
  }
  return {
    drafts: Array.isArray(output.drafts) ? output.drafts : [],
    applicability: Array.isArray(output.applicability) ? output.applicability : [],
    gaps: Array.isArray(output.gaps) ? output.gaps : [],
    notes: Array.isArray(output.notes) ? output.notes : [],
    walk: walkRecordOf(output.walk),
  };
}

// A walk record is read only when it has a list of stops and says whether the walk was complete.
// Anything else is no record, so it can make no blank-page claim either way.
function walkRecordOf(walk: unknown): WalkRecord | null {
  if (typeof walk !== 'object' || walk === null) {
    return null;
  }
  const { stops, complete } = walk as { stops?: unknown; complete?: unknown };
  if (!Array.isArray(stops) || typeof complete !== 'boolean') {
    return null;
  }
  return { stops: stops as TranscriptStop[], complete };
}

export interface RunProvidersOptions {
  /**
   * Called right before each provider that may move the page on purpose (navigatesOnPurpose, a
   * flow or a voice contract) runs, after every other provider. Called only for one that passed the
   * capability and pristine checks and that applies to this screen, so a flow written for another
   * screen moves nothing. The check runner reads the page address here: the first call tells a move
   * the walk, a read-only provider, or the PatternFly probes saw from a move a flow makes on purpose,
   * and each later call tells whether an earlier flow left the route. A gap it returns skips that
   * provider and is kept with the other gaps. It decides no verdict.
   */
  beforeIntendedNavigation?: (provider: Provider) => Promise<CoverageGap | null>;
  /**
   * Called right after each provider that beforeIntendedNavigation let run, with the drafts that
   * provider added, the same draft objects that are in the result. The check runner keeps them so
   * it can drop the last flow's own result when the screen's content is gone by the end of the scan.
   * Called even when the provider threw, with the partial drafts kept from it.
   */
  afterIntendedNavigation?: (provider: Provider, drafts: Draft[]) => void;
}

/**
 * Whether a provider applies to the screen being scanned, by its own plan. A provider with no plan,
 * or a plan that throws, is read as applying, so it is never run without the read before it.
 */
function appliesToScreen(provider: Provider, ctx: ProviderContext): boolean {
  if (provider.appliesBeforeScan === undefined) {
    return true;
  }
  try {
    return provider.appliesBeforeScan({ id: ctx.screen.id, profile: ctx.profile ?? 'app' }).applies;
  } catch {
    return true;
  }
}

export async function runProviders(
  providers: Provider[],
  ctx: ProviderContext,
  allowedCapabilities: Capability[],
  options: RunProvidersOptions = {},
): Promise<ProviderRunResult> {
  const allowed = new Set(allowedCapabilities);
  const drafts: Draft[] = [];
  const gaps: CoverageGap[] = [];
  const applicability: RuleApplicability[] = [];
  // Disclosures carried beside the drafts. They never become gaps, so they never block a screen.
  const notes: ProviderNote[] = [];
  // Measurement for checkPage's blank-page check, never a draft. See WalkRecord.
  let walk: WalkRecord | null = null;

  let mutatedBy: string | null = null;

  for (const provider of orderByPageEffect(providers)) {
    const denied = deniedCapabilities(provider, allowed);
    if (denied.length > 0) {
      gaps.push(capabilityGap(provider.id, denied));
      continue;
    }

    if (provider.requiresPristinePage === true && mutatedBy !== null) {
      // Running it on a changed page would return little or nothing and look like a clean layer,
      // so the gap is the honest outcome. Ordering keeps this off the default path.
      gaps.push(dirtyPageGap(provider.id, mutatedBy));
      continue;
    }

    let watched = false;
    if (provider.navigatesOnPurpose === true && options.beforeIntendedNavigation !== undefined && appliesToScreen(provider, ctx)) {
      const skipped = await options.beforeIntendedNavigation(provider);
      if (skipped !== null) {
        gaps.push(skipped);
        continue;
      }
      watched = true;
    }

    // Recorded before the run because a provider that throws mid-probe has already clicked.
    if (provider.mutatesPageState === true) {
      mutatedBy ??= provider.id;
    }

    const draftsBefore = drafts.length;
    try {
      const output = normalizeOutput(await provider.run(ctx));
      // Each draft's table row is read as soon as its provider returns, before a later provider can
      // move the rows. A flow judges the page as its last step left it, so this read is never
      // further from what it judged than a read after every provider. A provider that changes the
      // page as it goes, such as the PatternFly probes or a voice contract, carries the row it read
      // at each control, and such a draft is not read again here.
      drafts.push(...(await readDraftRowsNow(ctx.page, output.drafts)));
      applicability.push(...output.applicability);
      notes.push(...output.notes);
      // A provider that isolates its own checks discloses each failed check as a scoped gap.
      // Merge those beside the gaps this seam raises for a whole provider that threw or was denied.
      gaps.push(...output.gaps);
      walk ??= output.walk;
    } catch (err) {
      // Thrown provider work is disclosed as a gap so we never silently pass coverage.
      const message = err instanceof Error ? err.message : String(err);
      // A ProviderRunFailed wraps an error from steps it drove in the browser, whose later lines can
      // be a call log that quotes the element's markup. Its gap keeps only the first line.
      gaps.push(notCoveredGap(provider.id, err instanceof ProviderRunFailed ? firstLine(message) || 'the error had no message' : message));
      if (err instanceof ProviderRunFailed) {
        drafts.push(...err.drafts.filter((draft) => draft.evidenceClass !== 'deterministic'));
      }
    }
    if (watched) {
      options.afterIntendedNavigation?.(provider, drafts.slice(draftsBefore));
    }
  }

  return walk === null ? { drafts, gaps, applicability, notes } : { drafts, gaps, applicability, notes, walk };
}
