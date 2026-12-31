/**
 * Noise-budget projection for bounded operator surfaces.
 * When findings exceed the configured budget, collapse by rule with counts and
 * surface a hint to `usabl check --json` for the full list. This unit formats
 * only; it never mints a verdict or drops findings from the gated Result.
 */
import type { Finding, NoiseBudgetConfig, UsablConfig } from '../contracts/index.js';
import { isGradientContrastReview } from '../primitives/gradient-contrast.js';
import { sortBy } from '../primitives/sortKey.js';
import { configError } from '../intake/config-error.js';
import { describeIdProblem } from '../intake/id-grammar.js';
import { FINDING_SEVERITIES, FINDING_STATUSES, knownWordText, wholeNumberText } from './carried.js';
import { needsReviewOf, reviewCount } from './needs-review.js';

export const DEFAULT_NOISE_BUDGET = 5;
const MAX_REVIEW_OWNERS = 3;

export const SHOW_ALL_JSON_HINT =
  'Run `usabl check --json` for the full list';

export interface CollapsedFindingGroup {
  screenId: string;
  layer: string;
  rule: string;
  evidenceClass: Finding['evidenceClass'];
  severity: Finding['severity'];
  status: Finding['status'];
  count: number;
  representative: Finding;
  // The other findings the group stands for, in the same order the representative was picked by.
  others: Finding[];
  // Each check stays with the failure that owns its element and repair.
  reviewOwners: Finding[];
  omittedReviews: number;
}

export interface NoiseBudgetView {
  groups: CollapsedFindingGroup[];
  totalCount: number;
  shownCount: number;
  // grouped: rules repeated, so a shown group stands for more than one finding.
  // collapsed: the budget hid whole groups. Either one means the shown groups do not map one to one
  // to findings, so the total count must be disclosed. The overlay reads both to stay consistent.
  grouped: boolean;
  collapsed: boolean;
  maxShown: number;
  // How many rule groups there are before the budget slices them, so a surface that shows fewer
  // groups than `groups` holds can say how many it shows out of how many.
  totalGroupCount: number;
  // Undecided checks attached to rule groups hidden by the noise budget.
  omittedReviews?: number;
  showAllHint: string | null;
}

const STATUS_RANK: Record<Finding['status'], number> = {
  new: 0,
  carried: 1,
  waived: 2,
  fixed: 3,
};

const SEVERITY_RANK: Record<Finding['severity'], number> = {
  critical: 0,
  serious: 1,
  moderate: 2,
  minor: 3,
};

// A failing finding ranks before one usabl could not decide, so an accessibility barrier found is
// listed before a check that needs a person to review, as the terminal lists them.
const CONFIDENCE_RANK: Record<Finding['confidence'], number> = {
  fail: 0,
  unverified: 1,
};

// Gating (deterministic) findings rank before advisory ones, so a collapsed view never shows an
// advisory finding ahead of a real gating barrier or lets advisory noise push a barrier out of the
// budget. Only deterministic evidence gates the verdict.
const EVIDENCE_RANK: Record<Finding['evidenceClass'], number> = {
  deterministic: 0,
  'human-confirmed': 1,
  'model-judgment': 2,
  preview: 3,
};

// Injective key: JSON-encode the tuple so a '|' inside a screenId, layer, or rule cannot collide
// two distinct groups into one (the same delimiter trap the identity key avoids). evidenceClass is
// part of the key so a deterministic finding and an advisory finding of the same rule never merge.
// status is part of it because a group prints one status: a new and a waived finding on one rule
// would otherwise read as two new barriers. confidence is part of it for the same reason: a group
// is labelled from its representative, so a failing finding and a check usabl could not decide on
// one rule would both read as whichever one happened to represent the group.
//
// A contrast result axe could not measure because of a gradient background gets a group of its
// own, so it never merges with, or stands for, a contrast result axe did measure.
function groupKey(finding: Finding): string {
  return JSON.stringify([
    finding.screenId,
    finding.layer,
    finding.rule,
    finding.evidenceClass,
    finding.status,
    finding.confidence,
    isGradientContrastReview(finding),
  ]);
}

function groupRank(group: CollapsedFindingGroup): string {
  return [
    String(EVIDENCE_RANK[group.evidenceClass]),
    String(STATUS_RANK[group.status]),
    String(CONFIDENCE_RANK[group.representative.confidence] ?? 2),
    String(SEVERITY_RANK[group.severity]),
    group.screenId,
    group.layer,
    group.rule,
    // Measured results before the gradient group, so two groups of one rule never tie.
    isGradientContrastReview(group.representative) ? '1' : '0',
  ].join('\0');
}

export function resolveNoiseBudgetDefault(config: UsablConfig | undefined): number {
  const configured = config?.noiseBudget?.default;
  if (configured === undefined) {
    return DEFAULT_NOISE_BUDGET;
  }
  return configured;
}

export function resolveBudgetForSurface(
  config: UsablConfig | undefined,
  screenId: string,
): number {
  // Object.hasOwn, not a bare index, so a screen id like "constructor" or "__proto__" reads an own
  // configured budget only, never an inherited prototype member (which would be a function, not a
  // number, and silently disable the budget for that screen).
  const perSurface = config?.noiseBudget?.perSurface;
  if (perSurface !== undefined && Object.hasOwn(perSurface, screenId)) {
    return perSurface[screenId] as number;
  }
  return resolveNoiseBudgetDefault(config);
}

export function collapseFindingsByRule(findings: readonly Finding[]): CollapsedFindingGroup[] {
  const byKey = new Map<string, Finding[]>();
  for (const finding of findings) {
    const key = groupKey(finding);
    const bucket = byKey.get(key) ?? [];
    bucket.push(finding);
    byKey.set(key, bucket);
  }

  const groups: CollapsedFindingGroup[] = [];
  for (const bucket of byKey.values()) {
    const ordered = sortBy(bucket, (finding) =>
      [
        String(STATUS_RANK[finding.status]),
        String(SEVERITY_RANK[finding.severity]),
        finding.elementKey ?? '',
      ].join('\0'),
    );
    const [representative, ...others] = ordered;
    if (representative === undefined) {
      continue;
    }
    // Take the group fields from the representative, not from splitting the key. All findings in a
    // bucket share these values, and reading them directly avoids decoding the injective key.
    const owners = ordered.filter((finding) => needsReviewOf(finding).length > 0);
    groups.push({
      screenId: representative.screenId,
      layer: representative.layer,
      rule: representative.rule,
      evidenceClass: representative.evidenceClass,
      severity: representative.severity,
      status: representative.status,
      count: bucket.length,
      representative,
      others,
      reviewOwners: owners.slice(0, MAX_REVIEW_OWNERS),
      omittedReviews: reviewCount(owners.slice(MAX_REVIEW_OWNERS)),
    });
  }

  return sortBy(groups, (group) => groupRank(group));
}

export interface ShowAllHintCounts {
  totalFindingCount: number;
  shownGroupCount: number;
  totalGroupCount: number;
}

// noun names the set being counted. Surfaces that collapse only the gating lane pass
// "gating findings" so the count is not mislabeled as the whole Result when advisory findings also
// exist. The overlay counts all findings and keeps the default.
export function formatShowAllHint(counts: ShowAllHintCounts, noun = 'findings'): string {
  const { totalFindingCount, shownGroupCount, totalGroupCount } = counts;
  // The comparisons read the values as they arrived; only what is printed goes through the check.
  const total = countText(totalFindingCount);
  const shown = countText(shownGroupCount);
  const groups = countText(totalGroupCount);
  if (shownGroupCount < totalGroupCount) {
    return `${SHOW_ALL_JSON_HINT} for all ${total} ${noun} (${shown} of ${groups} rule groups shown).`;
  }
  if (totalFindingCount > shownGroupCount) {
    return `${SHOW_ALL_JSON_HINT} for all ${total} ${noun} (${groups} rule groups; some rules repeat across elements).`;
  }
  return `${SHOW_ALL_JSON_HINT} for all ${total} ${noun}.`;
}

export function applyNoiseBudget(
  findings: readonly Finding[],
  maxShown: number,
  noun = 'findings',
): NoiseBudgetView {
  if (findings.length === 0) {
    return {
      groups: [],
      totalCount: 0,
      shownCount: 0,
      grouped: false,
      collapsed: false,
      maxShown,
      totalGroupCount: 0,
      omittedReviews: 0,
      showAllHint: null,
    };
  }

  const groups = collapseFindingsByRule(findings);
  // grouped: a rule repeated, so a shown group stands for more than one finding.
  // collapsed: the budget hides whole groups. Slice on group count so the flag and the slice agree.
  const grouped = groups.length < findings.length;
  const collapsed = groups.length > maxShown;
  const shown = collapsed ? groups.slice(0, maxShown) : groups;
  const hidden = collapsed ? groups.slice(maxShown) : [];
  const omittedReviews = hidden.reduce((sum, group) => sum + reviewCount(group.reviewOwners) + group.omittedReviews, 0);
  const showAllHint =
    grouped || collapsed
      ? formatShowAllHint(
          {
            totalFindingCount: findings.length,
            shownGroupCount: shown.length,
            totalGroupCount: groups.length,
          },
          noun,
        )
      : null;
  return {
    groups: shown,
    totalCount: findings.length,
    shownCount: shown.length,
    grouped,
    collapsed,
    maxShown,
    totalGroupCount: groups.length,
    omittedReviews,
    showAllHint,
  };
}

export function applyNoiseBudgetPerSurface(
  findings: readonly Finding[],
  config: UsablConfig | undefined,
): NoiseBudgetView {
  const byScreen = new Map<string, Finding[]>();
  for (const finding of findings) {
    const bucket = byScreen.get(finding.screenId) ?? [];
    bucket.push(finding);
    byScreen.set(finding.screenId, bucket);
  }

  const allGroups: CollapsedFindingGroup[] = [];
  let totalCount = 0;
  let totalGroupCount = 0;
  let omittedReviews = 0;
  let collapsed = false;
  let grouped = false;

  for (const [screenId, screenFindings] of byScreen) {
    const allScreenGroups = collapseFindingsByRule(screenFindings);
    totalGroupCount += allScreenGroups.length;
    const view = applyNoiseBudget(screenFindings, resolveBudgetForSurface(config, screenId));
    totalCount += view.totalCount;
    omittedReviews += view.omittedReviews ?? 0;
    allGroups.push(...view.groups);
    if (view.collapsed) {
      collapsed = true;
    }
    if (view.grouped) {
      grouped = true;
    }
  }

  const sorted = sortBy(allGroups, (group) => groupRank(group));
  return {
    groups: sorted,
    totalCount,
    shownCount: sorted.length,
    grouped,
    collapsed,
    maxShown: resolveNoiseBudgetDefault(config),
    totalGroupCount,
    omittedReviews,
    // Disclose the total whenever grouping or truncation means the shown groups do not map one to
    // one to findings, so the overlay's group list and its finding count never disagree silently.
    showAllHint:
      grouped || collapsed
        ? formatShowAllHint({
            totalFindingCount: totalCount,
            shownGroupCount: sorted.length,
            totalGroupCount,
          })
        : null,
  };
}

/**
 * A count as text, or a word saying it was not one.
 *
 * The counts this unit prints are sizes of arrays it built, so they are numbers by construction.
 * They are still checked before printing, because every surface prints them as bare numbers
 * outside whatever seal that surface uses, and a printed number should be provably a number
 * where it is printed rather than by tracing where it came from. A Result can be composed
 * outside the engine or read from a document, so the difference between a computed count and a
 * carried one is not something a reader of one of these lines can see.
 */
function countText(value: number): string {
  return wholeNumberText(value);
}

/**
 * The count suffix a collapsed headline ends with, so a headline says how many findings it
 * stands for.
 */
export function formatCollapsedGroupCount(group: CollapsedFindingGroup): string {
  if (!Number.isInteger(group.count)) {
    return ` (×${countText(group.count)})`;
  }
  return group.count > 1 ? ` (×${group.count})` : '';
}

/**
 * The part of a group headline a surface may print as its own text: the status, the severity,
 * and the count, for example `[new serious] (×3)`.
 *
 * Every value here is type-checked. A status or a severity that is not one of the contract's
 * words is printed as "unknown", and the count only when it is a whole number. So the line can
 * carry no text the Result chose, whoever wrote the Result.
 *
 * There is deliberately no formatter here that welds the screen id, the layer, or the rule into a
 * headline string. All three are open strings the Result carries. The screen id can come from a
 * route literal in the application source, and the layer and the rule come from a provider, which
 * a library caller's check runner can supply. One formatter that welded the screen id in did
 * exist, and one that welded the layer and the rule in did too, on the argument that the
 * first-party providers author them. Every caller printed what they returned as trusted text,
 * which is the mistake a formatter of that shape invites. A surface that wants those values has to
 * take them from the group and seal them itself.
 */
export function formatCollapsedGroupStatus(group: CollapsedFindingGroup): string {
  const status = knownWordText(group.status, FINDING_STATUSES);
  const severity = knownWordText(group.severity, FINDING_SEVERITIES);
  return `[${status} ${severity}]${formatCollapsedGroupCount(group)}`;
}

export function parseNoiseBudgetConfig(raw: unknown): NoiseBudgetConfig | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw configError`noiseBudget must be an object`;
  }
  const record = raw as Record<string, unknown>;
  const parsed: NoiseBudgetConfig = {};

  const defaultBudget = record['default'];
  if (defaultBudget !== undefined) {
    parsed.default = expectPositiveWholeNumber(defaultBudget, 'noiseBudget.default');
  }

  const perSurfaceRaw = record['perSurface'];
  if (perSurfaceRaw !== undefined) {
    if (typeof perSurfaceRaw !== 'object' || perSurfaceRaw === null || Array.isArray(perSurfaceRaw)) {
      throw configError`noiseBudget.perSurface must be an object`;
    }
    // Null-prototype so a key like "__proto__" is stored as an own budget rather than mutating the
    // prototype chain, and reads stay own-property lookups.
    const perSurface: Record<string, number> = Object.create(null);
    let keyPosition = 0;
    for (const [screenId, value] of Object.entries(perSurfaceRaw)) {
      keyPosition += 1;
      // Every key here is a screen id, matched against one by exact comparison, so it answers to
      // the same grammar surfaces[].id does. A key the grammar refuses can never equal a screen
      // id, so the budget it sets would silently apply to nothing: the operator would see the
      // default budget on that screen and no reason why. The key is named by its position, never
      // printed back, because a refused character is invisible or reorders the text around it.
      //
      // The position counts the keys in the order they are read back, which is the order they were
      // written except that a key that is a whole number is read first. Reporting the position in
      // the file would mean re-scanning the config text here, which the parser does not hold, so
      // the message says what the number counts instead of implying a line order it cannot promise.
      const problem = describeIdProblem(screenId);
      if (problem !== null) {
        throw configError`noiseBudget.perSurface key ${keyPosition} names a screen, and a key the id grammar refuses can never match one, so its budget would apply to nothing. The count is the order the keys are read back, which is not always the order they appear in the file. The key ${problem}`;
      }
      perSurface[screenId] = expectPositiveWholeNumber(value, `noiseBudget.perSurface.${screenId}`);
    }
    parsed.perSurface = perSurface;
  }

  return parsed;
}

function expectPositiveWholeNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw configError`${label} must be a positive whole number`;
  }
  return value;
}
