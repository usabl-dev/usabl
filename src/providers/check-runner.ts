/**
 * CheckRunner executes one screen scan and returns transcript stops, provider drafts, and coverage gaps.
 * It must never mint a verdict and never drop a failed screen on the floor. It never throws, with
 * one exception: when the run requires Chromium's sandbox and the system cannot start it, the
 * refusal goes through, so the run ends with no verdict and exit 4 instead of a coverage gap.
 * Transcript collection runs before providers because interaction probes can mutate focus order.
 *
 * A screen this run did not reach signed in is disclosed as a coverage gap and measured no
 * further. See providers/redirected.ts for the three rules, when each fires, and what they can
 * and cannot see.
 */
import type {
  Capability,
  BrowserDriver,
  CheckRunner,
  CoverageGap,
  Draft,
  Page,
  Provider,
  ReadinessProbe,
  ScreenScan,
  Step,
  StepRunner,
  UsablConfig,
} from '../contracts/index.js';
import { attachDomSourceToDrafts } from './dom-source.js';
import { attachRowScopeToDrafts } from './row-scope.js';
import {
  heldThroughout,
  measureReadiness,
  readApiResponses,
  missingReadinessGap,
  readinessSignalOf,
  selectorHeldBeforeWalk,
  signalTimeoutMsFor,
  signalWait,
  type ReadinessSignal,
} from './reachability.js';
import { readPageImages } from './page-images.js';
import {
  leftScreenGap,
  observeLanding,
  readPageAddress,
  readRefusedRequests,
  redirectedAwayGap,
  stayedOnScreen,
} from './redirected.js';
import { isBrowserSandboxRefusal } from '../deps/sandbox.js';
import { waitForScannerArtifactsToClear } from './scanner-artifacts.js';
import { runProviders } from './index.js';

export interface CheckRunnerDeps {
  browser: BrowserDriver;
  providers: Provider[];
  config: UsablConfig;
  allowedCapabilities: Capability[];
  stepRunner: StepRunner;
  transcriptTabCap?: number;
  // Whether the operator configured a storage state for this run, which is the only assertion that
  // this scan is signed in. Two of the three not-reached rules are claims about a session that was
  // asserted and did not work, so they say nothing without it. Absent means no session was
  // configured, which is the honest reading for a caller that never had one: a signed-out scan
  // legitimately meets 401s and login forms, and firing on those would turn every deliberate
  // signed-out run into a coverage gap. The composition root sets it for every gating surface.
  sessionConfigured?: boolean;
  // Read the images each screen shows, for the alt-text manifest `usabl docs` drafts. Only the docs
  // generator sets it. Gating surfaces leave it off, so their scans keep exactly the shape they had.
  collectPageImages?: boolean;
}

const DEFAULT_TRANSCRIPT_TAB_CAP = 50;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function notCoveredGap(ref: string, reason: string): CoverageGap {
  return { ref, state: 'not-covered', reason };
}

// Where this screen's url was set, when the runner can tell. A surface with this id and this exact
// url means the operator wrote it in surfaces[].url. Any other url was built by a planner from
// appBaseUrl or from the docs manifest's docsBaseUrl, and the runner cannot tell which, so it
// names no setting rather than the wrong one.
function urlFix(screen: { id: string; url: string }, config: UsablConfig): string {
  const declared = config.surfaces.some((surface) => surface.id === screen.id && surface.url === screen.url);
  return declared
    ? `or set surfaces[].url for screen ${screen.id} in usabl.config.json to where it runs.`
    : 'or fix the URL configured for this screen.';
}

// Why a screen did not open. Nothing listening at the address is the first failure a new user
// meets, because the app's dev server is not running yet, so that case names the fix.
function openFailureReason(screen: { id: string; url: string }, config: UsablConfig, message: string): string {
  if (message.startsWith('browserType.launch:')) {
    if (message.includes("Executable doesn't exist")) {
      return 'screen failed to open: Playwright Chromium is missing. Run "npx usabl install --browser" from your app root, then run "usabl doctor".';
    }
    return `screen failed to open: Chromium could not start. Run "usabl doctor" to check the browser installation. ${message}`;
  }
  const refused = /(?:net::)?ERR_CONNECTION_REFUSED|ECONNREFUSED/.exec(message);
  if (refused !== null) {
    // The browser's message repeats the url and adds a call log. The reason names the url once
    // and keeps only the browser's error code.
    return (
      `screen failed to open: nothing answered at ${screen.url}. Start the app (for example its dev server), ` +
      `${urlFix(screen, config)} The browser said ${refused[0]}.`
    );
  }
  return `screen failed to open: ${message}`;
}

// The judge's isolated browser aborts every request outside the trusted origins. The page that was
// measured is then not the page users get: a blocked script or stylesheet can remove the very
// control that carries a barrier. So any blocked request makes the screen a coverage gap, never a
// pass. The drafts the scan did find are still reported. A read that fails counts as blocked.
const MAX_BLOCKED_ORIGINS_NAMED = 5;

async function readBlockedOrigins(page: Page): Promise<string | null> {
  if (page.blockedRequests === undefined) {
    return null;
  }
  let origins: string[];
  try {
    origins = await page.blockedRequests();
  } catch (err) {
    return `the isolated browser could not report which requests it blocked (${errorMessage(err)}), so this screen may not have loaded as users see it`;
  }
  if (origins.length === 0) {
    return null;
  }
  const named = origins.slice(0, MAX_BLOCKED_ORIGINS_NAMED).join(', ');
  const more = origins.length > MAX_BLOCKED_ORIGINS_NAMED ? ` and ${origins.length - MAX_BLOCKED_ORIGINS_NAMED} more` : '';
  return (
    `the isolated browser blocked or caught requests outside the allowed origins: ${named}${more}, so this screen was not checked as users see it. ` +
    'If the app needs an origin, add it to judge.allowOrigins in the trusted usabl.config.json. ' +
    'An allowed hostname must be answered by a public address; list a local service by its IP address and port.'
  );
}

/**
 * A flow or voice contract that did not run, because an earlier one moved the page to another
 * route. Both are named by provider id, which comes from the requirement id in the requirement
 * file, never from the page. The route the page moved to is not printed: the gap on the earlier
 * flow, if any, is where that move is judged.
 */
function flowSkippedGap(screenId: string, providerId: string, movedBy: { id: string; lostSelector: string | null }): CoverageGap {
  const left =
    movedBy.lostSelector === null
      ? 'left the page on another route'
      : `left a page where the reachedWhen selector ${movedBy.lostSelector}, which matched before it, matches nothing`;
  return {
    ref: `provider:${providerId}`,
    state: 'not-covered',
    reason:
      `${providerId} did not run on screen ${screenId}, because ${movedBy.id} ran before it and ${left}. Run ` +
      'here, it would have checked a page that is not this screen, so its requirement is not checked on this ' +
      `run. End ${movedBy.id} on the route and the content it started on, or check the later requirement on ` +
      'its own screen.',
  };
}

/**
 * The last flow or voice contract that ran, when the screen's own reachedWhen selector matched
 * before it and matches nothing at the end of the scan. Its result is not confirmed to be on this
 * screen, so its own drafts are dropped and this gap takes their place. Named by provider id and by
 * the operator's selector, never by page text.
 */
function lastFlowUnconfirmedGap(screenId: string, providerId: string, selector: string): CoverageGap {
  return {
    ref: `provider:${providerId}`,
    state: 'not-covered',
    reason:
      `${providerId} ran on screen ${screenId}, and the reachedWhen selector ${selector} matched before it and ` +
      'matches nothing at the end of the scan. Its result may come from a page that is not this screen, so ' +
      'usabl reports nothing from it and its requirement is not checked on this run. The findings taken ' +
      `before it stay. If ${providerId} leaves the screen on purpose, end it on the route and the content it ` +
      'started on, or check its requirement on the screen it moves to.',
  };
}

/**
 * The enriched drafts without the ones a given provider added. `raw` is the list the providers
 * returned and `enriched` is the same list after the source and row reads, one draft per draft in
 * order, so a draft found in `raw` is dropped at the same position in `enriched`. If the two lists
 * ever differ in length, every draft from the first dropped one on is dropped, which is the safe
 * direction: the flows run last, so their drafts are at the end.
 */
function withoutDraftsOf(raw: Draft[], enriched: Draft[], dropped: Draft[]): Draft[] {
  const drop = new Set(dropped);
  const positions = raw.flatMap((draft, index) => (drop.has(draft) ? [index] : []));
  if (positions.length === 0) {
    return enriched;
  }
  if (raw.length !== enriched.length) {
    return enriched.slice(0, Math.min(...positions));
  }
  const at = new Set(positions);
  return enriched.filter((_draft, index) => !at.has(index));
}

function failedScan(screen: { id: string; url: string }, reason: string): ScreenScan {
  // A scan that failed knows nothing about which rules applied, so it claims nothing. It also made
  // no reachability observation, so both reachability fields stay null. The gap here already tells
  // the operator the screen failed to open.
  return {
    screenId: screen.id,
    url: screen.url,
    stops: [],
    drafts: [],
    gaps: [notCoveredGap(screen.url, reason)],
    applicability: [],
    notes: [],
    reachedSelectorPresent: null,
    reachedWhenSelector: null,
  };
}

/**
 * A screen this run did not reach signed in. Its transcript, its drafts, and its applicability are
 * all measurements of a page that is not the requested screen, so none of them is carried, and no
 * reachability claim is made because the assertion describes a screen that was not shown.
 *
 * One shape for both the early check and the late one, so a refusal that arrives during the walk
 * cannot be disclosed differently from one that was there on load.
 */
function notReachedScan(
  screen: { id: string; url: string },
  gap: CoverageGap,
  signal: ReadinessSignal | null,
): ScreenScan {
  return {
    screenId: screen.id,
    url: screen.url,
    stops: [],
    drafts: [],
    gaps: [gap],
    applicability: [],
    notes: [],
    reachedSelectorPresent: null,
    reachedWhenSelector: signal?.selector ?? null,
    ...responseFields(signal, null),
  };
}

/**
 * The response half of the readiness record. Left off entirely when the surface declared no
 * response, so a scan of a surface that does not use it has exactly the shape it always had.
 */
function responseFields(
  signal: ReadinessSignal | null,
  seen: boolean | null,
): Pick<ScreenScan, 'reachedResponseSeen' | 'reachedWhenResponse'> {
  if (signal === null || signal.response === null) {
    return {};
  }
  return { reachedResponseSeen: seen, reachedWhenResponse: signal.response };
}

/**
 * The images on the open page, for the docs generator. A failed read adds no gap and leaves the
 * fields off. The images feed no check, so a failure here says nothing about the screen's
 * accessibility, and the manifest then has nothing to draft for the screen rather than a guess.
 */
async function pageImagesOf(page: Page): Promise<Pick<ScreenScan, 'images' | 'imagesNotListed'>> {
  try {
    const read = await readPageImages(page);
    return { images: read.images, ...(read.notListed > 0 ? { imagesNotListed: read.notListed } : {}) };
  } catch {
    return {};
  }
}

function makeTabSteps(tabCap: number): Step[] {
  return Array.from({ length: tabCap }, (): Step => ({ do: 'tab' }));
}

async function observeScreen(
  page: Page, stops: ScreenScan['stops'], flow: { url: string | null } | null, requested: string,
): Promise<Pick<ScreenScan, 'seenOnScreen'>> {
  try {
    if (!page.observeScreen) return {};
    // A flow may have opened a different screen. Do not count its controls here.
    if (flow) {
      const current = await readPageAddress(page);
      if (!current || !flow.url || !stayedOnScreen(requested, flow.url, current)) return {};
    }
    const counts = await page.observeScreen();
    if (!counts) return {};
    return { seenOnScreen: { ...counts, tabStops: stops.filter(stop => !stop.onBody).length } };
  } catch {
    // A failed count changes only the hints a reader gets.
    return {};
  }
}

function trimCycle(stops: ScreenScan['stops']): ScreenScan['stops'] {
  const seen = new Set<string>();
  for (const [index, stop] of stops.entries()) {
    if (seen.has(stop.elementPath)) {
      return stops.slice(0, index);
    }
    seen.add(stop.elementPath);
  }
  return stops;
}

export function makeCheckRunner(deps: CheckRunnerDeps): CheckRunner {
  const transcriptTabCap = deps.transcriptTabCap ?? DEFAULT_TRANSCRIPT_TAB_CAP;
  const tabSteps = makeTabSteps(transcriptTabCap);

  return {
    async scan(screen): Promise<ScreenScan> {
      let page: Page;
      try {
        page = await deps.browser.open(screen.url);
      } catch (err) {
        // The operator asked usabl not to scan without the sandbox. A coverage gap would read as
        // one screen that could not be checked, and the next screen would be tried the same way,
        // so the refusal ends the run instead.
        if (isBrowserSandboxRefusal(err)) {
          throw err;
        }
        return failedScan(screen, openFailureReason(screen, deps.config, errorMessage(err)));
      }

      // Scripted app screens need a signal on the surface with this id.
      const reachedWhen = deps.config.surfaces.find((surface) => surface.id === screen.id)?.reachedWhen;
      const signal = readinessSignalOf(reachedWhen);

      let result: ScreenScan = {
        screenId: screen.id,
        url: screen.url,
        stops: [],
        drafts: [],
        gaps: [],
        applicability: [],
        notes: [],
        reachedSelectorPresent: null,
        reachedWhenSelector: signal?.selector ?? null,
        ...responseFields(signal, null),
      };
      try {
        const landingOptions = {
          requestedUrl: screen.url,
          appBaseUrl: deps.config.appBaseUrl,
          sessionConfigured: deps.sessionConfigured === true,
          ...(reachedWhen === undefined ? { reachedWhen: undefined } : { reachedWhen }),
        };
        // Readiness waits for the declared selector; see signalWait. It also stops waiting as soon
        // as the page is plainly not this screen, so a sign-in page the rules below can see costs
        // no more than it did before.
        const signalWaitMs = signalTimeoutMsFor(deps.config);
        const readyWhen: ReadinessProbe | undefined = signalWait(signal, signalWaitMs, async (): Promise<boolean> => {
          const seen = await observeLanding(page, landingOptions);
          return seen.reachedSelectorPresent === true || redirectedAwayGap(screen.id, seen) !== null;
        });
        const readiness = await page.gotoReady(readyWhen);

        // Whether this is the requested screen, signed in. Rules A to C judge how the page loaded,
        // so the address and the password count they read are taken here and only here: providers
        // click and press keys, a click can navigate, so a later DOM read could not tell what the
        // application did on load from what usabl did to it afterwards. The address is read once
        // more after the checks, for a different question: whether the page was still this screen
        // when they ended. See leftScreenGap below.
        const landing = await observeLanding(page, landingOptions);
        const missingSignal = () => missingReadinessGap(page, screen.id, screen.profile ?? 'app', signal);
        const notReached = redirectedAwayGap(screen.id, landing) ?? await missingSignal();
        if (notReached !== null) {
          // Not this screen. The walk and the providers are skipped rather than run and thrown
          // away: a keyboard order and a rule result from a sign-in page are not weak evidence
          // about the requested screen, they are evidence about a different page, and collecting
          // them at all invites a later change to keep them. Nothing is claimed about
          // reachability either, because this page is not the one the assertion describes.
          result = notReachedScan(screen, notReached, signal);
        } else if (readyWhen !== undefined && !selectorHeldBeforeWalk(readiness, landing.reachedSelectorPresent)) {
          // The declared selector did not hold at a settled moment before the cap ran out, or it
          // held and is gone now. Either way the page usabl would walk is not known to show the
          // screen's settled content, so the walk and the checks are skipped and the unseen pass
          // turns this into a gap that names the selector and the cap.
          result = {
            screenId: screen.id,
            url: screen.url,
            stops: [],
            drafts: [],
            gaps: [],
            applicability: [],
            notes: [],
            reachedSelectorPresent: false,
            reachedWhenSelector: signal?.selector ?? null,
            signalWaitMs,
            ...responseFields(signal, landing.reachedResponseSeen ?? null),
          };
        } else {
          // Everything the page sent up to here is the screen loading. Everything after is usabl
          // pressing keys and running checks, so it never counts toward the readiness response.
          await page.markWalkStart();
          await page.armAnnouncementCapture();

          const transcript = await deps.stepRunner.run(page, tabSteps);
          const stops = trimCycle(transcript);

          await page.focusBody();
          // The walk can have opened a tooltip or a popover, and blurring it starts a fade out
          // that leaves the element in the DOM for a few hundred milliseconds. Content the scanner
          // itself caused is not the page, so the providers wait for it to go.
          await waitForScannerArtifactsToClear(page);
          // The read point: right before the first flow or voice contract that applies to this
          // screen and runs. They run after every other provider, the PatternFly probes included, so
          // a move during the walk, a read-only provider, or the probes, such as a sign-in timer, is
          // still leaving the screen. The address and the readiness selector are both read there. A
          // flow may move the route on purpose, and its own rules judge that, so a move after this
          // point does not drop what was measured on the screen before it. Null when no flow or
          // voice contract ran here; both are then read after everything below.
          //
          // Before each later flow or voice contract the address and the selector are read again.
          // Once the page has left the route seen at the read point, or the selector that held there
          // matches nothing, every remaining one is skipped with a gap that names the flow that ran
          // before the change. A later flow would otherwise prove its requirement on another page and
          // count it for this screen. The last flow that ran is checked once more at the end, below.
          const selector = signal === null ? null : signal.selector;
          const selectorHolds = async (): Promise<boolean | null> =>
            selector === null
              ? null
              : (await measureReadiness(page, { selector, response: null }, deps.config.appBaseUrl)).selectorPresent;
          const navigation: {
            readPoint: { providerId: string; url: string | null; selectorPresent: boolean | null; missing: CoverageGap | null } | null;
            lastRan: string | null;
            lastRanDrafts: Draft[];
            movedBy: { id: string; lostSelector: string | null } | null;
          } = { readPoint: null, lastRan: null, lastRanDrafts: [], movedBy: null };
          const providerResult = await runProviders(
            deps.providers,
            { page, screen, config: deps.config, profile: screen.profile ?? 'app' },
            deps.allowedCapabilities,
            {
              beforeIntendedNavigation: async (provider) => {
                if (navigation.readPoint === null) {
                  navigation.readPoint = {
                    providerId: provider.id,
                    url: await readPageAddress(page),
                    selectorPresent: await selectorHolds(),
                    missing: await missingSignal(),
                  };
                  navigation.lastRan = provider.id;
                  return null;
                }
                const seen = navigation.readPoint.url;
                if (navigation.movedBy === null && seen !== null && navigation.lastRan !== null) {
                  const now = await readPageAddress(page);
                  if (now === null || stayedOnScreen(screen.url, seen, now) !== true) {
                    navigation.movedBy = { id: navigation.lastRan, lostSelector: null };
                  } else if (navigation.readPoint.selectorPresent === true && (await selectorHolds()) === false) {
                    navigation.movedBy = { id: navigation.lastRan, lostSelector: selector };
                  }
                }
                if (navigation.movedBy !== null) {
                  return flowSkippedGap(screen.id, provider.id, navigation.movedBy);
                }
                navigation.lastRan = provider.id;
                return null;
              },
              afterIntendedNavigation: (_provider, added) => {
                navigation.lastRanDrafts = added;
              },
            },
          );
          // The row a finding sits in keys a control repeated in every table row per row. Most
          // providers read it on the page they judged and carry it on the draft. This reads the row
          // of every other draft, on the page as the last provider left it, which a probe or a flow
          // may have changed.
          const rows = await attachRowScopeToDrafts(
            page,
            screen,
            await attachDomSourceToDrafts(page, providerResult.drafts),
          );
          const images = deps.collectPageImages === true ? await pageImagesOf(page) : {};

          // Measure the readiness signal again after the walk and providers have run, while the
          // page is still open. This is the only place the live page exists; markUnseenScreens runs
          // later over collected scans and cannot query it. The response part counts only requests
          // sent before the walk began, so one a key press or a provider caused does not count. The
          // selector part is the one taken at the read point when a flow or voice contract ran, so
          // a flow that moves the route on purpose does not make the whole screen unseen, and
          // otherwise it sees the page as the checks left it, so a walk that navigated away fails.
          // A part holds only when it held both here and before the walk; see heldThroughout.
          const measuredAtEnd = await measureReadiness(page, signal, deps.config.appBaseUrl);
          const readiness = heldThroughout(
            { selectorPresent: landing.reachedSelectorPresent, responseSeen: landing.reachedResponseSeen ?? null },
            navigation.readPoint === null ? measuredAtEnd : { ...measuredAtEnd, selectorPresent: navigation.readPoint.selectorPresent },
          );

          // The last flow or voice contract that ran is guarded by the selector at the end, as the
          // whole scan was before the read point existed. When the selector held at the read point
          // and matches nothing now, that flow's result may come from another page: its own drafts
          // go and one gap names it. Everything taken before it stays, because the selector held
          // then. The cost: a last flow that moves the route on purpose and leaves this screen's
          // own content behind cannot verify. The source and row reads above keep one draft per
          // draft, in order, so a draft is matched to its enriched copy by position.
          const lastFlowUnconfirmed =
            navigation.lastRan !== null &&
            selector !== null &&
            navigation.readPoint !== null &&
            navigation.readPoint.selectorPresent === true &&
            measuredAtEnd.selectorPresent === false
              ? lastFlowUnconfirmedGap(screen.id, navigation.lastRan, selector)
              : null;
          const drafts = lastFlowUnconfirmed === null ? rows.drafts : withoutDraftsOf(providerResult.drafts, rows.drafts, navigation.lastRanDrafts);

          // Rule A again, on the record as it stands now. Readiness settles about 1.5 seconds
          // after a stable shell appears, so an application that sends its identity request later
          // than that had sent nothing at the first read. A refusal recorded by either read means
          // the screen was not reached signed in, and everything collected from it goes with it.
          // This is the second and last read: a refusal that arrives after it is not seen. Only
          // the refused-request record is re-read for Rule A; the address and the password count
          // keep their load-time values for the reason given above.
          //
          // The response record is re-read with it, so a refusal the application recovered from
          // during the walk is read against its later answer. Recovery also needs the declared
          // response to have been answered at an address that was never refused, by a request sent
          // before the walk; see recoveryStandsDown in redirected.ts. The selector part keeps its
          // load-time value, and the later measurement above still has to hold on its own for the
          // screen to count as seen.
          const lateRefusal = redirectedAwayGap(screen.id, {
            ...landing,
            unauthorizedApiUrls: await readRefusedRequests(page),
            apiResponses: await readApiResponses(page),
          });
          // The address again, after the checks, compared with the address read at load. A page can
          // leave its screen while it is checked: a focus handler navigates, or an auth timer sends
          // it to a sign-in page with no refused identity request. The checks then measured the
          // other page, so its findings would be reported against this screen, or a clean other
          // page would read verified. Either way everything collected goes, as for a late refusal.
          //
          // This runs whether or not the screen declares a reachedWhen selector. A selector that a
          // shared header or shell matches is on the other page too, so it cannot rule out a move.
          // The fragment counts only when it names a route, so a tab panel that sets #tab-2 stays
          // on the screen; see stayedOnScreen in redirected.ts.
          //
          // An address that cannot be read now, or could not be read at load, is a gap too: nothing
          // then confirms the checks ran on this screen, and a gap is the safe direction. The real
          // browser always reports an open page's address, so this only fires on a broken page.
          //
          // Which address: the one taken at the read point, before the first flow or voice contract,
          // when one ran. There is no whole-screen read at the end then. It could not tell an
          // intended flow move from a timer, and any gap it raised would make the whole screen not
          // covered, so a flow that moves the route on purpose would lose the screen. A move after
          // that point skips the later flows, as above, and the last flow's own move is left to its
          // navigated gap and the silent change rule. When no flow or voice contract ran, the
          // address is read here, the last read of the page, so it also covers the row and source
          // reads, the image read, and the readiness measure above.
          const leftScreen = leftScreenGap(screen.id, {
            requestedUrl: screen.url,
            loadedUrl: landing.landedUrl,
            checkedUrl: navigation.readPoint === null ? await readPageAddress(page) : navigation.readPoint.url,
            readBefore: navigation.readPoint === null ? null : navigation.readPoint.providerId,
          }) ?? (navigation.readPoint === null ? await missingSignal() : navigation.readPoint.missing);
          if (lateRefusal !== null) {
            result = notReachedScan(screen, lateRefusal, signal);
          } else if (leftScreen !== null) {
            result = notReachedScan(screen, leftScreen, signal);
          } else {
            result = {
              screenId: screen.id,
              url: screen.url,
              stops,
              drafts,
              // A row the scan could not tell apart is a gap on this screen, so the screen is not
              // cleanly scanned: no floored row is claimed fixed and prune keeps its entries.
              gaps: [...providerResult.gaps, ...rows.gaps, ...(lastFlowUnconfirmed === null ? [] : [lastFlowUnconfirmed])],
              applicability: providerResult.applicability,
              // Disclosures only. They are not gaps, so a screen with only notes is cleanly scanned.
              notes: providerResult.notes,
              reachedSelectorPresent: readiness.selectorPresent,
              reachedWhenSelector: signal?.selector ?? null,
              ...responseFields(signal, readiness.responseSeen),
              ...images,
              ...await observeScreen(page, stops, navigation.readPoint, screen.url),
            };
          }
        }
      } catch (err) {
        result = failedScan(screen, `scan failed: ${errorMessage(err)}`);
      } finally {
        // Read before the page closes, after everything that could have triggered a request.
        const blocked = await readBlockedOrigins(page);
        if (blocked !== null) {
          result = { ...result, gaps: [...result.gaps, notCoveredGap(screen.url, blocked)] };
        }
        try {
          await page.close();
        } catch (err) {
          result = {
            ...result,
            gaps: [...result.gaps, notCoveredGap(screen.url, `scan cleanup failed: ${errorMessage(err)}`)],
          };
        }
      }

      // Every scan of a page from a browser without the sandbox carries the note, whatever became
      // of the scan, so the Result says which screens ran that way.
      return page.browserSandbox === 'off' ? { ...result, browserSandbox: 'off' } : result;
    },
  };
}
