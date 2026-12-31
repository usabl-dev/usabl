/**
 * Playwright assertion helper that reads, but never alters, a gated Result.
 * This unit gives tests a convenient verdict check surface.
 * It must never mint a new verdict or reinterpret gate ownership.
 */
import { describeVerdict, manualLines, pageReport } from '../output/verdict-line.js';
import { manualMessage } from './model-pieces.js';
import { resolve } from 'node:path';
import type { Page as PwPage } from 'playwright';
import type {
  AccessibilityVerdict,
  Capability,
  CoverageGap,
  Draft,
  KeyboardWalkScreenConfig,
  Page,
  ProfileName,
  Provider,
  ProviderNote,
  ReadinessOutcome,
  RequirementBundle,
  Result,
  ScreenScan,
  SurfaceConfig,
  UsablConfig,
  WalkRecord,
} from '../contracts/index.js';
import { decideAccessibilityVerdict } from '../coverage/completeness.js';
import { markUnseenScreens, walkStayedOnBody } from '../coverage/unseen.js';
import { makeFsGlob } from '../deps/fs.js';
import { adoptPage } from '../deps/real.js';
import { readDependencyVersion } from '../deps/scanner-versions.js';
import { readStorageStateEnv } from '../deps/session.js';
import { parseSelector, parseUsablConfig } from '../intake/config.js';
import { assertIdField } from '../intake/input-refusal.js';
import { parseWalkBudget, walkScreenConfig } from '../intake/keyboard-walk-config.js';
import { loadRequirements } from '../intake/load.js';
import { knownSurfaceIds, unknownSurfaceRequirementGaps } from '../intake/requirement-surfaces.js';
import { makeScanProviders } from '../providers/core-stack.js';
import { runProviders } from '../providers/index.js';
import { isWalkReachGap } from '../providers/keyboard-walk/index.js';
import { UNREAD_REGION_NOTE_REF } from '../output/notes.js';
import {
  heldThroughout,
  measureReachability,
  measureReadiness,
  readApiResponses,
  readContentShown,
  missingReadinessGap,
  readinessSignalOf,
  selectorHeldBeforeWalk,
  signalTimeoutMsFor,
  signalWait,
  type ReadinessMeasurement,
  type ReadinessSignal,
} from '../providers/reachability.js';
import {
  observeLanding,
  readRefusedRequests,
  redirectedAwayGap,
  sameScreenPath,
  sanitizeUrlForDisplay,
  stayedOnScreen,
  type LandingObservation,
} from '../providers/redirected.js';
import { attachRowScopeToDrafts } from '../providers/row-scope.js';
import { firstLine } from '../primitives/first-line.js';
import { neutralize } from '../primitives/neutralize.js';
import { actionWatchFor, startActionWatch, watchSessionOf, type ActionWatch, type ActionWatchSession } from '../voicing/action-watch.js';
import {
  observedActions,
  watchedActionsProvider,
  watchSummaryLine,
  type ObservedActions,
  type WatchRecords,
} from '../voicing/watched-actions.js';
import { scrubOutboundData, scrubResult, scrubString } from './scrub.js';

export type { ActionWatch } from '../voicing/action-watch.js';
export type { ObservedActions } from '../voicing/watched-actions.js';

// A single-page check outcome for a live Playwright page. It calls the same precedence function
// as the gate, so the two can never rank a blocking failure and a coverage gap differently.
// Their verdicts can still differ, and that is expected: a page check has no floor and no
// waivers, so a barrier the gate has already accepted still reads as a regression here.
// This is not a gated Result. It reports what the providers observed on one page, nothing more.
export interface PageCheckResult {
  verdict: AccessibilityVerdict; // 'verified' | 'regression' | 'not_covered'
  failures: Draft[]; // deterministic, confidence 'fail'; the misses that set a regression
  needsReview: Draft[]; // deterministic, confidence 'unverified'; disclosed, never claimed clean, never blocking on their own
  gaps: CoverageGap[]; // providers that could not run on this page
  drafts: Draft[]; // every observation the providers emitted, in provider order
  summary: string;
  // Drafts that are not deterministic evidence, such as a voice requirement's preview misses. They
  // are shown for review and never counted in the verdict, the same as in the gate. Present only
  // when there is at least one, so a page with none has exactly the shape it always had.
  advisory?: Draft[];
  // Set by checkPage: what the providers disclosed about the page that is neither a finding nor a
  // gap, such as design-system markup a rulepack did not read. Disclosure only: it never changes
  // the verdict.
  notes?: ProviderNote[];
  // Set by checkPage, and only when true: a region the keyboard walk could not read was listed as a
  // known limit of this screen, so it was not checked. The summary then says "with known limits",
  // the words the verdict line of a run uses.
  knownLimits?: true;
  // Set by checkPage: where it looked for usabl.config.json and whether it found one. A missing
  // config at the default root adds no gap, because a project that does not use usabl config has
  // none, so this field is how a caller can tell "no requirements" from "read the wrong folder".
  project?: PageCheckProject;
  // Set by checkPage, and only when a watch was passed: how many of the test's actions the watch
  // observed, how many it judged, and how many it could not judge. Present on a page that was not
  // confirmed as the screen too, where the watch's drafts were dropped with every other draft.
  observed?: ObservedActions;
}

export interface PageCheckProject {
  root: string; // the absolute directory checkPage read usabl.config.json from; never searched upward
  configFound: boolean;
}

/**
 * Decides a page-check verdict from raw provider output. Pure so the precedence is testable
 * without a browser. The ordering is not restated here: decideAccessibilityVerdict owns it, and
 * the gate calls the same function.
 *
 * What this unit does decide is what counts as blocking on a page, and it is broader than the
 * gate's rule. Any deterministic draft with `confidence === 'fail'` blocks, because there is no
 * evidence floor and no waiver list to check it against. A draft that is not deterministic, such as
 * preview, is listed as advisory and decides nothing, as in the gate. usabl never upgrades
 * unverified or a gap into verified.
 */
export function summarizePageCheck(
  drafts: Draft[],
  gaps: CoverageGap[],
  viewport: ReturnType<PwPage['viewportSize']> = null,
): PageCheckResult {
  // Only deterministic evidence decides, as in the gate. A preview draft that counted here would
  // turn a page not covered, or a regression, on evidence the gate ignores.
  const deterministic = drafts.filter((d) => d.evidenceClass === 'deterministic');
  const advisory = drafts.filter((d) => d.evidenceClass !== 'deterministic');
  const failures = deterministic.filter((d) => d.confidence === 'fail');
  const needsReview = deterministic.filter((d) => d.confidence === 'unverified');

  const { verdict } = decideAccessibilityVerdict({
    hasBlockingFailure: failures.length > 0,
    hasUnverified: needsReview.length > 0 || gaps.length > 0,
  });

  const report = pageReport(verdict, viewport, readDependencyVersion('axe-core'));
  const manual = '\n' + manualLines(report).join('\n');
  const lead = verdict === 'verified' ? [report.headline, ...report.details, 'Automated checks'].join('\n') : report.headline;
  const counts = `${lead}: ${failures.length} blocking, ${needsReview.length} needs review, ${gaps.length} gap(s)`;
  if (advisory.length === 0) {
    return { verdict, failures, needsReview, gaps, drafts, summary: counts + manual };
  }
  // A preview draft usabl could not judge is not a finding, so the line counts the two apart.
  const findings = advisory.filter((d) => d.confidence === 'fail').length;
  const unjudged = advisory.length - findings;
  const listed = unjudged === 0 ? `${findings} preview finding(s)` : `${findings} preview finding(s) and ${unjudged} preview check(s) usabl could not judge`;
  const summary = `${counts}\nadvisory: ${listed}, shown for review and never counted in the verdict` + manual;
  return { verdict, failures, needsReview, gaps, drafts, summary, advisory };
}

/**
 * Adds what a watch observed to a page check: the counts, and a line in the summary that gives them,
 * so a test that observed no action reads "0 actions observed" rather than clean. When the drafts
 * were dropped because the page was not confirmed as the screen, the line says the watch's went
 * with them. Without a watch the result is unchanged.
 */
function withObserved(result: PageCheckResult, observed: ObservedActions | null, confirmed: boolean): PageCheckResult {
  if (observed === null) {
    return result;
  }
  return { ...result, summary: `${result.summary}\n${watchSummaryLine(observed, confirmed)}`, observed };
}

/**
 * Marks a page check whose notes hold a region the team listed as a known limit. The verdict does
 * not change. The summary says "with known limits" after the verdict, as the verdict line of a run
 * does, so a test that prints the summary never reads a plain verified.
 */
function withKnownLimits(result: PageCheckResult, notes: readonly ProviderNote[]): PageCheckResult {
  if (!notes.some((note) => note.ref === UNREAD_REGION_NOTE_REF)) {
    return result;
  }
  const lead = result.verdict === 'verified' ? 'Automated checks' : result.verdict;
  const summary = result.summary.replace(lead + ':', lead + ', with known limits:');
  return { ...result, summary, knownLimits: true };
}

export interface CheckPageOptions {
  // The surface id this page is, as usabl.config.json or the route manifest names it. Design
  // requirements are matched to a page by this id, the same way the CLI matches them to a screen.
  // Left out, the page is unlabeled: findings are labeled 'page', but the page counts as no surface,
  // even in a project with a surface named page, so each design requirement is a gap until the
  // page is labeled.
  screenId?: string;
  // A CSS selector for this screen's loaded content. A configured signal takes precedence.
  reachedWhen?: string;
  profile?: ProfileName; // 'app' (default) or 'docs'; 'docs' switches axe to the WCAG 2.2 AA tag set
  keyboardWalk?: boolean; // run the Tab-order walk; defaults to true
  // The keyboard walk budget: the most Tab stops, from 1 to 2000, and the most whole milliseconds,
  // from 1 to 300000. A walk that runs out is a gap. Each one passed here wins over the budget
  // usabl.config.json sets for a labeled page's screen under keyboardWalk.perSurface, and each one
  // left out falls back to it, then to the engine default.
  tabCap?: number;
  wallClockMs?: number;
  // The directory that holds usabl.config.json, which is where the CLI reads it. The design
  // requirements it names are loaded from the working tree here, not from a trusted ref. Defaults
  // to the current working directory. Parent directories are never searched. A root passed here
  // with no usabl.config.json in it is a gap; the default root with none is not.
  projectRoot?: string;
  // The address this page should be at. Only its path and fragment are compared with the page's
  // own address, so a test that runs on another host or port still matches. A path such as
  // '/clusters' is read against the page's own address. Left out, a page labeled with a surface
  // that usabl.config.json lists is held to that surface's url, and any other page is not held to
  // an address, because it claims no screen.
  expectedUrl?: string;
  // Says this test is signed in. A Playwright test usually signs in through its context's storage
  // state, which usabl cannot see. Set, it turns on the two landing rules that read a refused data
  // request or a password field as a session that did not work, exactly as the CLI's session
  // assertion does. USABL_STORAGE_STATE turns them on too. Without either, a sign-in page served
  // at the screen's own path is not caught.
  signedIn?: boolean;
  // A watch of this test's own actions, from watchActions on this same page. checkPage stops it
  // first, after its open window finishes and before any provider runs, so the checks' own Tabs,
  // clicks, and key presses are never read as the test's actions. Each action the silent change rule
  // finds silent, and each it could not judge, is one preview draft in advisory, and the counts are
  // in observed and in the summary. Its output never reaches the gate, a receipt, or CI. A watch
  // goes to one call that returns a result; a retry after a call that threw reports it then.
  watch?: ActionWatch;
}

/**
 * Starts a watch of the actions a Playwright test performs on a page, for the silent change rule:
 * an action that changes the page while the check sees no live region message, no focus move to a
 * named element with a role other than generic or none, and no new name on the control that
 * received the action while that control has focus.
 * Start it before page.goto, so the watch sees the page from the start. It observes a trusted click
 * and a trusted Enter or Space on a focused control, as Playwright's click, press, and
 * keyboard.press send them. A click dispatched from page script is not observed, and neither are
 * fill, selectOption, and setInputFiles, which act through script events.
 *
 * Wait for the visible result of each action, then call watch.settled(), before the next action.
 * An action the watch cannot judge, such as one that lands before the page is at rest, is a gap,
 * never a finding and never a pass. Pass the watch to checkPage to read what it judged, or call
 * watch.stop() to end it without a report.
 */
export async function watchActions(page: PwPage): Promise<ActionWatch> {
  return actionWatchFor(await startActionWatch(page));
}

// The watches whose records a checkPage call returned. A second report of the same records would
// count each action twice, so after a returned result a watch goes to no other call. A call that
// threw returned nothing, so a retry with the same watch reports its records: stop() keeps them.
const reportedWatches = new WeakSet<object>();
// The watches a checkPage call is using and has not finished with, so two calls at once cannot
// both report one.
const watchesInUse = new WeakSet<object>();

/**
 * The watch checkPage was handed and its records, after stopping it, or null without one. A watch
 * that watchActions did not return, one started on another page, one whose records an earlier
 * checkPage call returned, or one another call is still using throws before anything reads the
 * project or touches the page. The caller marks the watch reported once it returns a result, and
 * lets it go either way.
 */
async function claimWatchForCheck(
  pwPage: PwPage,
  watch: ActionWatch | undefined,
): Promise<{ session: ActionWatchSession; records: WatchRecords } | null> {
  if (watch === undefined) {
    return null;
  }
  const session = watchSessionOf(watch);
  if (session === undefined) {
    throw new TypeError('checkPage() options: watch is not a watch that watchActions returned. Pass the value watchActions gave you.');
  }
  if (session.page !== pwPage) {
    throw new Error('checkPage() options: the watch was started on a different page. Pass the watch that watchActions started on this page.');
  }
  if (reportedWatches.has(session)) {
    throw new Error(
      'checkPage() options: this watch was already passed to an earlier checkPage call that returned a result, and reporting it again would count its actions twice. Start a new watch with watchActions for the next actions, or leave out watch.',
    );
  }
  if (watchesInUse.has(session)) {
    throw new Error(
      'checkPage() options: this watch is in use by another checkPage call that has not finished, and two reports would count its actions twice. Wait for that call, or start a new watch with watchActions.',
    );
  }
  watchesInUse.add(session);
  try {
    return { session, records: await session.stop() };
  } catch (error) {
    watchesInUse.delete(session);
    throw error;
  }
}

// A page a caller hands us has no config file behind it, so the providers run against a neutral
// config. The current providers read ctx.profile, not these fields, so an empty-but-valid config is
// honest: it declares no surfaces and no origins because a page check does not discover them.
const PAGE_CHECK_CONFIG: UsablConfig = {
  appBaseUrl: '',
  uiFileGlobs: [],
  discovery: { routerFile: '', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: [],
};

function pageCheckCapabilities(providers: Provider[]): Capability[] {
  // Grant exactly what the chosen providers ask for. The caller opted into these providers by
  // calling checkPage, so none of them should be denied and turned into a spurious coverage gap.
  return [...new Set(providers.flatMap((provider) => provider.capabilities))];
}

const NO_REQUIREMENTS: RequirementBundle = { version: 1, requirements: [] };

// What checkPage reads from the project before it runs: the requirement bundle the CLI would
// load, the surface ids the project names, where it looked, and any gap that stopped it.
export interface ProjectIntake {
  // Null means the requirements could not be read. Nothing was checked against them.
  requirements: RequirementBundle | null;
  knownSurfaceIds: ReadonlySet<string>;
  // The parsed usabl.config.json, or null when there is none or it could not be read. checkPage
  // reads a labeled screen's readiness signal and budgets from it.
  config: UsablConfig | null;
  project: PageCheckProject;
  gaps: CoverageGap[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reads the project the way the CLI does: usabl.config.json at the root, then the requirements
 * directory it names, through the same loader. It reads only `projectRoot` and never searches
 * parent directories, so the folder it reports is the folder it read.
 *
 * A missing usabl.config.json means different things by where the root came from. When the caller
 * named the root, a missing config means the caller pointed at the wrong folder, and loading no
 * requirements from it would quietly check none, so it is a gap that names the root. When the root
 * is the default working directory, a missing config is the normal case for a project that does
 * not use usabl config, so it adds no gap; the result's `project` field still says what was read.
 * A config or requirements directory that is present and cannot be read is always a gap.
 */
export async function loadProjectIntake(projectRoot: string, rootWasPassed: boolean): Promise<ProjectIntake> {
  const root = resolve(projectRoot);
  const fs = makeFsGlob({ cwd: root });
  let config: UsablConfig;
  try {
    const raw = await fs.readFile('usabl.config.json');
    if (raw === null) {
      const missing: ProjectIntake = {
        requirements: NO_REQUIREMENTS,
        knownSurfaceIds: new Set(),
        config: null,
        project: { root, configFound: false },
        gaps: [],
      };
      if (rootWasPassed) {
        missing.gaps.push({
          ref: 'usabl.config.json',
          state: 'not-covered',
          reason: scrubString(
            `projectRoot ${root} has no usabl.config.json, so no design requirements were read or checked. Pass the directory that holds usabl.config.json.`,
          ),
        });
      }
      return missing;
    }
    config = parseUsablConfig(raw);
  } catch (error: unknown) {
    return {
      requirements: null,
      knownSurfaceIds: new Set(),
      config: null,
      project: { root, configFound: true },
      gaps: [
        {
          ref: 'usabl.config.json',
          state: 'not-covered',
          reason: scrubString(
            `usabl.config.json could not be read, so its design requirements were not checked: ${errorMessage(error)}`,
          ),
        },
      ],
    };
  }

  const known = await knownSurfaceIds(fs, config);

  const project: PageCheckProject = { root, configFound: true };
  const loaded = await loadRequirements(fs, config);
  if (!loaded.ok) {
    return {
      requirements: null,
      knownSurfaceIds: known,
      config,
      project,
      gaps: [
        {
          // The refused file, the same ref a run gives this gap, so the reader knows which file
          // to fix. A failure that names no file falls back to the configured root.
          ref: loaded.path ?? config.requirements ?? 'requirements',
          state: 'not-covered',
          reason: `design requirements could not be loaded, so none were checked: ${loaded.reason}`,
        },
      ],
    };
  }
  return { requirements: loaded.bundle, knownSurfaceIds: known, config, project, gaps: [] };
}

/**
 * Which design requirements a single page check cannot account for. Pure so the rule is testable
 * without a browser or a project on disk. A null screenId is an unlabeled page.
 *
 * Each runtime requirement (any kind but doc) lands in one of three places:
 * - Its surface is this page's surface, so its provider checks it on this page.
 * - Its surface is a different surface the project names, and this page is a surface the project
 *   or a requirement names. It belongs to that other screen, so it is out of scope here.
 * - Anything else is a gap. Either this page is not labeled with a surface usabl can match, so any
 *   requirement might be about it, or the requirement names a surface that matches no configured
 *   or discovered surface, so it might be about this page under a misspelled id. Either way nothing
 *   checked it, and passing it would be a guess.
 *
 * Doc requirements are not runtime checks, so they never produce a gap here.
 */
export function requirementGapsForPage(
  requirements: RequirementBundle,
  screenId: string | null,
  knownSurfaceIds: ReadonlySet<string>,
): CoverageGap[] {
  const runtime = requirements.requirements.filter(
    (requirement) => requirement.assertion.type !== 'doc',
  );
  // Null is an unlabeled page. It is no surface, so it is never known and nothing is in scope.
  const pageIsKnown =
    screenId !== null &&
    (knownSurfaceIds.has(screenId) || runtime.some((requirement) => requirement.surface === screenId));

  if (pageIsKnown) {
    // This page's own surface is checked here, and every other known surface is out of scope, so
    // only a requirement for a surface nothing names is left. The CLI run uses the same rule.
    return unknownSurfaceRequirementGaps(requirements, new Set([...knownSurfaceIds, screenId]));
  }

  const gaps: CoverageGap[] = [];
  for (const requirement of runtime) {
    if (screenId !== null && requirement.surface === screenId) {
      continue;
    }
    const reason =
      screenId === null
        ? `this page is not labeled with a surface, so requirement ${requirement.id} for surface ${requirement.surface} was not checked; pass the page's surface id as screenId`
        : `this page is labeled ${screenId}, which matches no surface, so requirement ${requirement.id} for surface ${requirement.surface} was not checked; pass the page's surface id as screenId`;
    gaps.push({ ref: `requirement:${requirement.id}`, state: 'not-covered', reason: scrubString(reason) });
  }
  return gaps;
}

/**
 * Runs the usabl accessibility engine against a live Playwright page and returns a verdict.
 *
 * This is the seam a Playwright suite uses: navigate and interact with the page in your test, then
 * hand the page to checkPage. It adopts the page (attaching a CDP session, the path helper, and the
 * live-region capture, without ever closing the page or its context), runs the core provider list
 * (axe, PatternFly rulepack, RHDS rulepack, docs rulepack, keyboard walk, then one provider per
 * design requirement in the project), and summarizes the drafts with the same precedence as a full
 * usabl run. buildDeps runs the same core list and then adds the optional commercial engines that
 * the trusted config turns on. checkPage does not run those engines. A design requirement this page
 * cannot be matched to is a gap, so the helper cannot return verified for a requirement it never
 * checked.
 *
 * A scripted app page needs a reachedWhen selector for loaded screen content or a
 * screenId with a configured signal. A missing or unmet signal leaves a coverage gap.
 *
 * Three things a caller should know:
 * - It reads usabl.config.json and the design requirements from the working tree at `projectRoot`,
 *   not from a trusted ref. Anyone who can edit those files can change what it checks.
 * - It is not a merge gate. Its verdict is advisory test output. The gate that runs on a pull
 *   request is the only verdict authority.
 * - It acts on the caller's page. The keyboard walk presses Tab, the PatternFly probes open and
 *   close dialogs and menus, and each flow and voice requirement on this surface runs its authored
 *   steps: clicks and key presses. A voice requirement also waits up to a few seconds after each
 *   step for the page to settle. A focus order check also presses Tab. Hand it a page you no
 *   longer need in its current state.
 */
export async function checkPage(pwPage: PwPage, options: CheckPageOptions = {}): Promise<PageCheckResult> {
  // The caller's id is checked before anything reads the project or touches the page, against the
  // same grammar every other entry point applies. An id with an invisible character would label
  // the findings with a surface that looks like a configured one and matches none of it.
  if (options.screenId !== undefined) {
    assertIdField('checkPage() options', 'screenId', options.screenId);
  }
  if (options.reachedWhen !== undefined) {
    parseSelector(options.reachedWhen, 'checkPage() reachedWhen');
  }
  // Checked with the bounds the config uses, before anything touches the page.
  const walkOptions = parseWalkBudget({ tabCap: options.tabCap, wallClockMs: options.wallClockMs }, 'checkPage() options');
  // The watch stops before anything else touches the page, after its open window finishes, so no
  // provider's Tab, click, or key press is read as the test's own action.
  const claimed = await claimWatchForCheck(pwPage, options.watch);
  if (claimed === null) {
    return checkPageWith(pwPage, options, walkOptions, null);
  }
  try {
    const result = await checkPageWith(pwPage, options, walkOptions, claimed.records);
    reportedWatches.add(claimed.session);
    return result;
  } finally {
    watchesInUse.delete(claimed.session);
  }
}

// checkPage once its options are checked and the watch, if any, is stopped: watched holds its
// records.
async function checkPageWith(
  pwPage: PwPage,
  options: CheckPageOptions,
  walkOptions: KeyboardWalkScreenConfig,
  watched: WatchRecords | null,
): Promise<PageCheckResult> {
  const profile: ProfileName = options.profile ?? 'app';
  // An unlabeled page is no surface, so no requirement is in scope and each one becomes a gap. Its
  // providers are not built either: the only one that could run is one for a surface literally
  // named page, and judging an unlabeled page against it would be a guess.
  const labeledScreenId = options.screenId ?? null;
  const screenId = labeledScreenId ?? 'page';
  const intake = await loadProjectIntake(
    options.projectRoot ?? process.cwd(),
    options.projectRoot !== undefined,
  );
  const scannedRequirements =
    labeledScreenId === null && intake.requirements !== null ? NO_REQUIREMENTS : intake.requirements;
  const providers: Provider[] = makeScanProviders(scannedRequirements, {
    ...(options.keyboardWalk === undefined ? {} : { keyboardWalk: options.keyboardWalk }),
    // An unlabeled page reads no config, so the walk's gaps name only the checkPage options.
    ...(labeledScreenId === null ? { unlabeledPage: true } : {}),
  });
  // The watch's drafts come through the same seam as every provider's: a denied capability or a
  // throw is a gap.
  if (watched !== null) {
    providers.push(watchedActionsProvider(watched));
  }
  const observed = watched === null ? null : observedActions(watched);

  const config = intake.config;
  // The walk budget of this page: each option passed wins, then the budget usabl.config.json sets
  // for a labeled page's screen, then the engine default. The walk reads it from the config the
  // providers are given, under this page's screen id.
  const configured = labeledScreenId === null || config === null ? undefined : walkScreenConfig(config, labeledScreenId);
  const walkBudget = { ...configured, ...walkOptions };
  const perSurface: Record<string, KeyboardWalkScreenConfig> = Object.create(null);
  perSurface[screenId] = walkBudget;
  const providerConfig: UsablConfig = { ...PAGE_CHECK_CONFIG, keyboardWalk: { perSurface } };
  // A caller can supply a missing selector. It cannot replace a configured signal.
  const configuredSignal = labeledScreenId === null ? undefined : config?.surfaces.find((s) => s.id === labeledScreenId)?.reachedWhen;
  const reachedWhen = configuredSignal ?? options.reachedWhen;
  const signal = readinessSignalOf(reachedWhen);
  const page = await adoptPage(pwPage, {
    ...(config?.readyTimeoutMs === undefined ? {} : { readyTimeoutMs: config.readyTimeoutMs }),
    inspectScripts: profile === 'app',
  });
  try {
    const screen = { id: screenId, url: pwPage.url() };
    const requirementGaps =
      intake.requirements === null
        ? []
        : requirementGapsForPage(intake.requirements, labeledScreenId, intake.knownSurfaceIds);
    // The projection leaves usabl here, so it is scrubbed here: page text, gap refs, and reasons.
    // The page address is a gap ref, and a query string or a fragment in it can hold a session
    // token.
    // Every return drops the drafts, the watch's with them, except the one for a confirmed screen,
    // which keeps them. The watch's counts are reported either way.
    const finish = (drafts: Draft[], gaps: CoverageGap[], notes: ProviderNote[] = [], confirmed = false): PageCheckResult =>
      scrubOutboundData(
        withObserved(
          {
            ...withKnownLimits(summarizePageCheck(drafts, [...intake.gaps, ...requirementGaps, ...gaps], pwPage.viewportSize()), notes),
            notes,
            project: intake.project,
          },
          observed,
          confirmed,
        ),
      );
    // The providers, then the same row keys the CLI attaches, so a finding here carries the
    // identity it has in usabl check.
    // The walk record goes only to the blank-page check below.
    const runChecks = async (): Promise<{ drafts: Draft[]; gaps: CoverageGap[]; notes: ProviderNote[]; walk: WalkRecord | undefined }> => {
      const provided = await runProviders(
        providers,
        { page, screen, config: providerConfig, profile },
        pageCheckCapabilities(providers),
      );
      const rows = await attachRowScopeToDrafts(page, screen, provided.drafts);
      return { drafts: rows.drafts, gaps: [...provided.gaps, ...rows.gaps], notes: provided.notes, walk: provided.walk };
    };

    const readinessConfig = config ?? PAGE_CHECK_CONFIG;
    let before: { measured: ReadinessMeasurement } | null = null;
    if (signal !== null) {
      const waited = await readinessBeforeChecks(page, screenId, signal, readinessConfig);
      if ('gap' in waited) {
        // The screen is not known to be showing, so no provider runs on it.
        return finish([], [waited.gap]);
      }
      before = waited;
    }

    // Whether the page is at the screen it claims to be, after the readiness wait, so a redirect
    // the application runs on load has landed. A page that is somewhere else is not that screen,
    // so no provider runs on it.
    const expected = expectedAddress(options, labeledScreenId, config, pwPage.url());
    let landing: LandingObservation | null = null;
    // The address the page reported when it passed the load check. The read after the checks is
    // compared with it.
    let loadedUrl: string | null = null;
    if (expected !== null && !isWebAddress(expected)) {
      return finish([], [refusedAddressGap(screenId, expected)]);
    }
    if (expected !== null) {
      // With no readiness signal, nothing has waited yet. The address is read once the page has
      // settled, the way the CLI reads it, so a router that moves to a sign-in page a moment after
      // load has moved before the read.
      if (before === null) {
        const settled = await settleBeforeAddressRead(page, screenId);
        if (settled !== null) {
          return finish([], [settled]);
        }
      }
      const landed = await landingBeforeChecks(page, screenId, labeledScreenId !== null, expected, config, reachedWhen, options.signedIn);
      if ('gap' in landed) {
        return finish([], [landed.gap]);
      }
      landing = landed.observation;
      loadedUrl = landed.loadedUrl;
    }

    const missing = await missingReadinessGap(page, screenId, profile, signal);
    if (missing !== null) return finish([], [missing]);
    if (before !== null) {
      await page.markWalkStart();
    }
    const { drafts, gaps, notes, walk } = await runChecks();
    // When the page was not the screen for every check, the gaps the keyboard walk gave about how
    // far it walked go with the drafts: a walk cut short by a move to a sign-in page, or a region
    // met on that page, describes the other page, and its fix text would point at the wrong cause.
    // The landing gap alone names the cause, and it keeps the page not covered. The CLI drops every
    // gap of a screen it finds was not reached signed in. checkPage drops only these.
    const otherPage = (landed: CoverageGap): PageCheckResult =>
      finish([], [...gaps.filter((gap) => !isWalkReachGap(gap, screen)), landed]);
    // Rule A again, as the CLI reads it after the checks: an identity request refused during the
    // checks means the page was not reached signed in.
    const late = landing === null ? null : await lateRefusalGap(page, screenId, landing);
    if (late !== null) {
      return otherPage(late);
    }
    // The address again, after the checks. A page that left its screen while they ran, such as a
    // router that moved to a sign-in page, was not that screen for every check, so its findings go.
    // It is read the way the CLI reads it, with stayedOnScreen against the address read at load,
    // so a move to another origin is leaving. A plain fragment change, such as a tab panel's #tab-2,
    // is left to the reachedWhen selector only when one is measured again below; see
    // leftScreenAfterChecks.
    const selectorMeasuredAfter = before !== null && signal !== null && signal.selector !== null;
    const moved =
      expected === null
        ? null
        : await leftScreenAfterChecks(page, screenId, labeledScreenId !== null, expected, loadedUrl, selectorMeasuredAfter);
    if (moved !== null) {
      return otherPage(moved);
    }
    // The readiness signal is measured again after the checks, as the CLI does. A part holds only
    // if it held both times. The walk's stops go to the same blank-page detector the CLI runs on
    // its transcript. An unseen page loses its notes with its drafts: they describe a page that is
    // not the screen.
    const lateMissing = await missingReadinessGap(page, screenId, profile, signal);
    if (lateMissing !== null) return finish([], [lateMissing]);
    const readiness =
      before === null || signal === null
        ? null
        : { signal, measured: heldThroughout(before.measured, await measureReadiness(page, signal, readinessConfig.appBaseUrl)) };
    // checkPage reports a blank page, and only a blank page: the walk ran to its confirmed end, every
    // stop stayed on the body, and the page shows no content. A page with nothing to Tab to that
    // shows text or an image is checked, as before. What the page shows is read once, here, after
    // the walk and the checks.
    const blank =
      walk?.complete === true && walkStayedOnBody(walk.stops) && !(await readContentShown(page)) ? walk : undefined;
    const unseen = unseenGap(screenId, readiness, blank);
    return unseen === null ? finish(drafts, gaps, notes, true) : finish([], [...gaps, unseen]);
  } finally {
    // Releases the CDP session and the listeners adoption added. The caller's page stays open.
    await page.close();
  }
}

// What checkPage adds to the CLI's response sentence. The response record of an adopted page starts
// at adoption, and a caller hands checkPage a page that has already loaded.
const ADOPTED_RESPONSE_NOTE =
  'checkPage records only the requests a page sends after it is called, so a response the page ' +
  'received while it loaded is not seen here. Check a screen that declares a response with the ' +
  'usabl CLI.';

/**
 * Waits for the declared signal and measures it once before any check runs, with the CLI's wait
 * and the CLI's rule. A signal that does not hold is a gap that names the part, worded by the same
 * unseen pass the CLI uses.
 */
async function readinessBeforeChecks(
  page: Page,
  screenId: string,
  signal: ReadinessSignal,
  config: UsablConfig,
): Promise<{ measured: ReadinessMeasurement } | { gap: CoverageGap }> {
  const signalWaitMs = signalTimeoutMsFor(config);
  const readyWhen = signalWait(
    signal,
    signalWaitMs,
    async () => (await measureReachability(page, signal.selector ?? undefined)) === true,
  );
  let readiness: ReadinessOutcome | undefined;
  try {
    readiness = await page.gotoReady(readyWhen);
  } catch (error: unknown) {
    // A browser error's later lines can be a call log that quotes the page's markup, so the gap
    // keeps only the first line, as the settle gap does.
    const cause = neutralize(firstLine(errorMessage(error))) || 'the error had no message';
    return {
      gap: {
        ref: readinessRef(screenId),
        state: 'not-covered',
        reason: scrubString(
          `checkPage waited for this screen's declared readiness signal and the page did not settle, so it was not checked: ${cause}`,
        ),
      },
    };
  }
  const measured = await measureReadiness(page, signal, config.appBaseUrl);
  // The wait's outcome decides, as in the CLI, so a selector that appeared after the cap ran out
  // still reads as not held.
  const selectorHeld = readyWhen === undefined || selectorHeldBeforeWalk(readiness, measured.selectorPresent);
  // No walk has run yet, so only the signal is read here.
  const gap = selectorHeld
    ? unseenGap(screenId, { signal, measured }, undefined)
    : unseenGap(screenId, { signal, measured: { ...measured, selectorPresent: false } }, undefined, signalWaitMs);
  return gap === null ? { measured } : { gap };
}

/**
 * The address checkPage holds the page to, or null when the page claims none. The caller's
 * expectedUrl comes first. A labeled page whose id names a surface in usabl.config.json is held to
 * that surface's url. An unlabeled page, or one whose id names no configured surface, claims no
 * address, so it is not held to one.
 */
function expectedAddress(
  options: CheckPageOptions,
  labeledScreenId: string | null,
  config: UsablConfig | null,
  pageUrl: string,
): string | null {
  if (options.expectedUrl !== undefined) {
    try {
      return new URL(String(options.expectedUrl), pageUrl).toString();
    } catch {
      // An address that does not parse is still a claim. The comparison cannot hold for it, so
      // the page is a gap rather than a guess.
      return String(options.expectedUrl);
    }
  }
  if (labeledScreenId === null || config === null) {
    return null;
  }
  return config.surfaces.find((surface) => surface.id === labeledScreenId)?.url ?? null;
}

// Whether an address is an http or https URL, the only kind that names a screen of an app.
function isWebAddress(address: string): boolean {
  try {
    const { protocol } = new URL(address);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

// The gap for an address checkPage cannot hold a page to, such as about:blank or one that does not
// parse. The page is not checked, because it claims a screen no comparison can confirm.
function refusedAddressGap(screenId: string, expected: string): CoverageGap {
  return landingGap(
    screenId,
    `checkPage was told to hold this page to ${sanitizeUrlForDisplay(expected)}, which is not an http or https address, ` +
      'so it cannot name a screen of the app. usabl did not check the page and reports no findings for it. ' +
      'Pass an http or https address, or a path such as /clusters, as expectedUrl, or correct the url in usabl.config.json.',
  );
}

function landingRef(screenId: string): string {
  return `landing:${screenId}`;
}

// Whether the run says it is signed in: the caller's signedIn option, or the CLI's assertion, a
// storage state named in USABL_STORAGE_STATE. Rules A and B of the landing check are claims about a
// session that was asserted and did not work, so without one they say nothing, as in the CLI.
function sessionAsserted(signedIn: boolean | undefined): boolean {
  return signedIn === true || readStorageStateEnv(process.env) !== null;
}

function landingGap(screenId: string, reason: string): CoverageGap {
  return { ref: landingRef(screenId), state: 'not-covered', reason: scrubString(reason) };
}

/**
 * Holds the page to the address it claims, then to the CLI's landing rules A to C from
 * providers/redirected.ts. The address is compared by path and fragment only. The rules are read
 * with the expected address moved onto the page's own origin, so Rule C, which compares origins
 * too, reads the same path and fragment and nothing else.
 */
async function landingBeforeChecks(
  page: Page,
  screenId: string,
  labeled: boolean,
  expected: string,
  config: UsablConfig | null,
  reachedWhen: SurfaceConfig['reachedWhen'],
  signedIn: boolean | undefined,
): Promise<{ observation: LandingObservation; loadedUrl: string } | { gap: CoverageGap }> {
  const address = await addressGap(page, screenId, labeled, expected);
  if (address.gap !== null) {
    return { gap: address.gap };
  }
  const landedUrl = address.landedUrl;
  const expectedParsed = new URL(expected);
  const requestedUrl = new URL(`${expectedParsed.pathname}${expectedParsed.search}${expectedParsed.hash}`, landedUrl).toString();
  const observation = await observeLanding(page, {
    requestedUrl,
    appBaseUrl: config?.appBaseUrl ?? '',
    sessionConfigured: sessionAsserted(signedIn),
    reachedWhen,
  });
  const ruled = redirectedAwayGap(screenId, observation);
  return ruled === null ? { observation, loadedUrl: landedUrl } : { gap: landingGap(screenId, ruled.reason) };
}

/**
 * Waits for the page to settle, as the CLI's gotoReady does before it reads the address. Used only
 * when no readiness signal ran, because that wait already settled the page. A page that does not
 * settle is a gap: its address could still change.
 */
async function settleBeforeAddressRead(page: Page, screenId: string): Promise<CoverageGap | null> {
  try {
    await page.gotoReady();
    return null;
  } catch (error: unknown) {
    // A browser error's later lines can be a call log that quotes the page's markup, so the gap
    // keeps only the first line.
    const cause = neutralize(firstLine(errorMessage(error))) || 'the error had no message';
    return landingGap(
      screenId,
      `checkPage waited for the page to settle before it read the page's address, and the page did not settle, so it was not checked: ${cause}`,
    );
  }
}

/** The address the page reports, or null when it cannot report one. */
async function readReportedAddress(page: Page): Promise<string | null> {
  try {
    const reported = await page.currentUrl();
    return reported.trim().length > 0 ? reported : null;
  } catch {
    return null;
  }
}

function claimOf(screenId: string, labeled: boolean, expected: string): string {
  return labeled ? `this page is screen ${screenId}, at ${sanitizeUrlForDisplay(expected)}` : `this page is at ${sanitizeUrlForDisplay(expected)}`;
}

/**
 * Whether the page is at the address it claims, by path and fragment only, before the checks run.
 * Returns the address the page reported when it is, or a landing gap that names both addresses
 * when it is not.
 */
async function addressGap(
  page: Page,
  screenId: string,
  labeled: boolean,
  expected: string,
): Promise<{ landedUrl: string; gap: null } | { landedUrl: null; gap: CoverageGap }> {
  const landedUrl = await readReportedAddress(page);
  if (landedUrl !== null && sameScreenPath(expected, landedUrl) === true) {
    return { landedUrl, gap: null };
  }
  const where = landedUrl === null ? 'the page could not report its address' : `the page is at ${sanitizeUrlForDisplay(landedUrl)}`;
  return {
    landedUrl: null,
    gap: landingGap(
      screenId,
      `checkPage was told ${claimOf(screenId, labeled, expected)}, and ${where}. Only the path and the fragment are compared, so a test ` +
        'on another host or port still matches. The page is not that screen, so usabl did not check it and reports no findings for it. ' +
        'If the session expired, sign in again before the check. ' +
        'If the screen moved, correct ' +
        'its url in usabl.config.json or pass expectedUrl. Addresses are shown without their sign-in credentials, ' +
        'query string, or fragment, because any of them can carry a token, so two addresses that differ only in ' +
        'the fragment look the same here.',
    ),
  };
}

/**
 * Whether the page was still on its screen after the checks, read the way the CLI reads it: with
 * stayedOnScreen in providers/redirected.ts, against the address the page reported when it passed
 * the load check. The origin and the path always count. A test runs on one origin from load to the
 * end of the checks, so a change of host or port there is a move, such as to an SSO portal. The
 * query counts only when the expected address has one. The fragment counts only when it names a
 * route (`#/` or `#!`), or always when the expected address has a plain fragment.
 *
 * That rule leaves a plain fragment change, such as `/app` to `/app#login`, to a reachedWhen
 * selector, as the CLI does. So it is the whole rule only when `selectorMeasuredAfter` says the
 * screen's selector is measured again after the checks. Without one, nothing else would catch an
 * app that routes with plain fragments, so the read also keeps the rule checkPage used before:
 * the path and the whole fragment against the expected address, by sameScreenPath. Any fragment
 * change that rule sees is then a move too, a tab panel's `#tab-2` included. checkPage is never
 * weaker than that rule.
 *
 * Returns null when the page stayed. An address that cannot be read or does not parse is a gap,
 * because then nothing confirms the checks ran on the screen.
 */
async function leftScreenAfterChecks(
  page: Page,
  screenId: string,
  labeled: boolean,
  expected: string,
  loadedUrl: string | null,
  selectorMeasuredAfter: boolean,
): Promise<CoverageGap | null> {
  const checkedUrl = await readReportedAddress(page);
  const onScreen = checkedUrl === null || loadedUrl === null ? null : stayedOnScreen(expected, loadedUrl, checkedUrl);
  const stayed =
    onScreen === true && !selectorMeasuredAfter && checkedUrl !== null ? sameScreenPath(expected, checkedUrl) : onScreen;
  if (stayed === true) {
    return null;
  }
  // The load check passes only with an address, so loadedUrl is null only if that ever changes.
  // Then nothing confirms the checks ran on the screen, and the page is a gap.
  const atLoad = loadedUrl === null ? 'the page had reported no address' : `the page was at ${sanitizeUrlForDisplay(loadedUrl)}`;
  const where =
    checkedUrl === null
      ? 'the page could not report its address'
      : stayed === null
        ? 'usabl could not read the address the page reported'
        : `the page was at ${sanitizeUrlForDisplay(checkedUrl)}`;
  // checkPage output drops the query and the whole fragment of every address it prints, a hash route
  // included (scrubOutboundData). So a move in the query or the fragment prints two equal
  // addresses, and the reason says so.
  const hidden =
    stayed === false &&
    checkedUrl !== null &&
    loadedUrl !== null &&
    sanitizeUrlForDisplay(loadedUrl) === sanitizeUrlForDisplay(checkedUrl)
      ? ' The two addresses differ only in a part that is not shown.'
      : '';
  const outcome =
    stayed === false
      ? `The page left that screen while it was checked, so usabl reports no findings for it.${hidden}`
      : 'So usabl cannot tell whether the page stayed on that screen while it was checked, and it reports no findings for it.';
  const rule = selectorMeasuredAfter
    ? 'The origin and the path are compared. The query counts only when the expected address has one, and the ' +
      'fragment only when it names a route: one that starts with #/ or #!, or any fragment when the expected ' +
      'address has one. Any other change to the query or the fragment, such as a tab panel that sets #tab-2, ' +
      "counts as the same screen, and the screen's reachedWhen selector, measured again after the checks, is " +
      'what tells a plain fragment route apart.'
    : 'The origin and the path are compared, and so is the whole fragment, because this screen has no ' +
      'reachedWhen selector that is measured again after the checks, and only the fragment can show that an app ' +
      'that routes with plain fragments moved. So a tab panel that sets #tab-2 counts as leaving too. To let a ' +
      "fragment that is not a route change, declare a reachedWhen selector for the screen in usabl.config.json and " +
      'pass its screenId. The query counts only when the expected address has one.';
  // The address advice fits only the rule used with a selector. With no selector the whole fragment
  // is compared, so removing an anchor from the expected address would make the read at load fail.
  const addressAdvice = selectorMeasuredAfter
    ? ' If the app routes with the query or with a plain fragment, put that part in the url in usabl.config.json ' +
      'or in expectedUrl. If the fragment in that address is only an anchor, not a route, remove it.'
    : '';
  return landingGap(
    screenId,
    `checkPage was told ${claimOf(screenId, labeled, expected)}. When the checks began, ${atLoad}; ` +
      `after the checks, ${where}. ${outcome} ${rule} If the session expired ` +
      'during the checks, sign in again before the check. If a script on the page navigates on focus or on a ' +
      `timer, find it and stop it from moving the page while it is checked.${addressAdvice} Addresses are shown ` +
      'without their sign-in credentials, query string, or fragment, because any of them can carry a token.',
  );
}

/** Rule A on the refused-request record as it stands after the checks, as the CLI reads it. */
async function lateRefusalGap(page: Page, screenId: string, landing: LandingObservation): Promise<CoverageGap | null> {
  const ruled = redirectedAwayGap(screenId, {
    ...landing,
    unauthorizedApiUrls: await readRefusedRequests(page),
    apiResponses: await readApiResponses(page),
  });
  return ruled === null ? null : landingGap(screenId, ruled.reason);
}

function readinessRef(screenId: string): string {
  return `readiness:${screenId}`;
}

/**
 * The CLI's unseen-screen gap, or null when the page is seen. Built by markUnseenScreens itself,
 * so the two surfaces word and decide it the same way. It reads the readiness measurement when the
 * screen declares a signal, and the stops of the keyboard walk when the caller found a blank page.
 * A walk that did not run, was cut short, or met a page that shows content gives no stops, so the
 * blank-page detector makes no claim: a cut-short walk is already not covered by its own gap, which
 * the walk gives the page.
 */
function unseenGap(
  screenId: string,
  readiness: { signal: ReadinessSignal; measured: ReadinessMeasurement } | null,
  walk: WalkRecord | undefined,
  signalWaitMs?: number,
): CoverageGap | null {
  const signal = readiness?.signal ?? null;
  const measured = readiness?.measured ?? null;
  const scan: ScreenScan = {
    screenId,
    url: readinessRef(screenId),
    stops: walk?.complete === true ? walk.stops : [],
    drafts: [],
    gaps: [],
    applicability: [],
    notes: [],
    reachedSelectorPresent: measured?.selectorPresent ?? null,
    reachedWhenSelector: signal?.selector ?? null,
    ...(signalWaitMs === undefined ? {} : { signalWaitMs }),
    ...(signal === null || signal.response === null
      ? {}
      : { reachedResponseSeen: measured?.responseSeen ?? null, reachedWhenResponse: signal.response }),
  };
  const marked = markUnseenScreens([scan]).screens[0];
  const gap = marked?.gaps[0];
  if (gap === undefined) {
    return null;
  }
  const reason = measured?.responseSeen === false ? `${gap.reason} ${ADOPTED_RESPONSE_NOTE}` : gap.reason;
  return { ref: gap.ref, state: 'not-covered', reason: scrubString(reason) };
}

export function assertUsablVerdict(
  result: Result,
  allowedVerdicts: Array<NonNullable<Result['verdict']>>,
): { passed: boolean; verdict: Result['verdict']; exitCode: number; summary: string; safeResult: Result } {
  const passed = result.verdict !== null && allowedVerdicts.includes(result.verdict);
  const safeResult = scrubResult(result);
  // Tests choose which verdicts are acceptable; this helper only reports what the gate already decided.
  const { report } = describeVerdict(safeResult);
  const state = report?.headline || (result.verdict === null ? 'IDLE' : result.verdict);
  const summary = (passed ? 'Allowed verdict: ' : 'Disallowed verdict: ') + state +
    (report?.details.length ? '\n' + report.details.join('\n') : '') + manualMessage(report, 'reader');
  return {
    passed,
    verdict: result.verdict,
    exitCode: result.exitCode,
    summary,
    safeResult,
  };
}
