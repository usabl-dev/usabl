/**
 * The per-screen readiness signal: positive evidence that this screen really rendered.
 *
 * A surface can declare a reachedWhen signal with up to two parts, and every declared part has to
 * hold:
 *
 *   selector  a CSS selector for loaded content. On scripted pages the match must be
 *             visible and outside navigation.
 *   response  a URL path that a fetch or XHR request to the application's own host must have
 *             answered with a 2xx status.
 *
 * This is the opposite of inferring a blank page from what two screens have in common, and of the
 * session heuristics in redirected.ts, which look for signs of a sign-in page. A sign-in page that
 * makes no API call and has no password field (a passkey prompt, a magic-link page), and an
 * authentication wall that answers 200 to everything, give those heuristics nothing to see. They
 * fail a selector for this screen's own content, because none of them renders it. They fail a
 * response path when their page does not request this screen's data, or answers that request with
 * an HTML page. A wall that answers the screen's data path with a 200 that is not HTML holds the
 * response part, which is why a path is best paired with a selector.
 *
 * The signal is general on purpose. It answers "did this screen render", not "is the session
 * alive", so anything that needs that answer can use it.
 *
 * Every part is measured as a plain presence test, so nothing that leans on it can depend on how
 * many nodes matched, on DOM iteration order, or on the order responses arrived in.
 *
 * Each part reads as a tri-state:
 *   null  = the part was not declared, so no claim is made.
 *   true  = the part was declared and held.
 *   false = the part was declared and did not hold, so the screen did not show what the operator
 *           said proves it loaded.
 *
 * A probe that fails reads as false, never as true. A malformed selector cannot match anything, and
 * a response record that cannot be read has shown nothing. Either way the screen becomes a gap
 * rather than a pass, and the gap names the part, which is what the operator needs to fix it.
 */
import type { ApiResponse, CoverageGap, Page, ProfileName, ReachedWhenSignal, ReadinessOutcome, ReadinessProbe } from '../contracts/index.js';
import { appHostname, isAppHost, requestHostname } from './app-host.js';

// How long readiness waits for a declared selector after the page first settled. Long enough for a
// screen that pauses before it fetches and mounts its content, which measured at up to four seconds
// on real Chromium, with room to spare. Short enough that a screen whose selector never appears,
// such as a sign-in page served in its place, ends as a gap well inside a stop hook's time limit.
// An operator whose screens need longer sets signalTimeoutMs in usabl.config.json.
const DEFAULT_SIGNAL_TIMEOUT_MS = 15_000;

/** The signal wait for a run: the operator's cap when the config names one, the default otherwise. */
export function signalTimeoutMsFor(config: { signalTimeoutMs?: number }): number {
  return config.signalTimeoutMs ?? DEFAULT_SIGNAL_TIMEOUT_MS;
}

/** A declared signal with both parts spelled out. Null means the part was not declared. */
export interface ReadinessSignal {
  selector: string | null;
  response: string | null;
}

/** A quiet page can still be waiting for its app to mount. A shared link cannot prove readiness. */
export async function missingReadinessGap(
  page: Page,
  screenId: string,
  profile: ProfileName,
  signal: ReadinessSignal | null,
): Promise<CoverageGap | null> {
  if (profile === 'docs' || signal !== null) return null;
  let reason = 'This app screen runs scripts.';
  try {
    if ((await page.hasAppScript()) === false) return null;
  } catch {
    reason = 'The browser could not determine whether this app screen runs scripts.';
  }
  return {
    ref: `readiness:${screenId}`,
    state: 'not-covered',
    reason: `${reason} Set reachedWhen for ${screenId} in usabl.config.json or pass a selector to checkPage as reachedWhen. ` +
      'Choose an element that appears only when this screen has loaded its content.',
  };
}

/** What one measurement of a signal found, part by part. */
export interface ReadinessMeasurement {
  selectorPresent: boolean | null;
  responseSeen: boolean | null;
}

/**
 * The declared signal in one shape. The string form of reachedWhen is a selector on its own, which
 * is the shape every config written before the object form existed uses.
 */
export function readinessSignalOf(reachedWhen: string | ReachedWhenSignal | undefined): ReadinessSignal | null {
  if (reachedWhen === undefined) {
    return null;
  }
  if (typeof reachedWhen === 'string') {
    return { selector: reachedWhen, response: null };
  }
  return { selector: reachedWhen.selector ?? null, response: reachedWhen.response ?? null };
}

/**
 * Whether the signal held as a whole: null when nothing was declared, true only when every declared
 * part held, false when any declared part did not.
 */
export function readinessMet(measured: ReadinessMeasurement): boolean | null {
  const parts = [measured.selectorPresent, measured.responseSeen].filter((part) => part !== null);
  if (parts.length === 0) {
    return null;
  }
  return parts.every((part) => part === true);
}

/**
 * The configured path in the form a browser puts on the wire. URL parsing percent-encodes what a
 * request line cannot carry, so a path written with a non-ASCII letter compares equal to the
 * request the browser actually sent for it.
 */
function encodedPath(path: string): string | null {
  try {
    return new URL(path, 'http://usabl.invalid').pathname;
  } catch {
    return null;
  }
}

function pathContinues(requestPath: string, declared: string): boolean {
  if (requestPath === declared) {
    return true;
  }
  const prefix = declared.endsWith('/') ? declared : `${declared}/`;
  return requestPath.startsWith(prefix);
}

/**
 * Whether a Content-Type names an HTML document. Compared on the media type alone, without its
 * parameters and in any case, so "text/html; charset=utf-8" and "TEXT/HTML" are both HTML.
 * XHTML is a page too.
 */
export function isHtmlContentType(contentType: string | null): boolean {
  if (contentType === null) {
    return false;
  }
  const mediaType = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  return mediaType === 'text/html' || mediaType === 'application/xhtml+xml';
}

/**
 * Whether the declared response path was answered with a success on the application's own host.
 *
 * Host: the appBaseUrl hostname or a subdomain of it, on any scheme and port, the same match the
 * refused-request rule uses. A third-party service answering a request with the same path must not
 * stand in for this screen. When appBaseUrl cannot be read there is no host to match, and nothing
 * counts: the screen becomes a gap, which is the safe direction for a positive signal.
 *
 * Path: the request path equals the declared path, or continues it after a slash. So "/api/users"
 * matches "/api/users", "/api/users?page=2", and "/api/users/42", and does not match
 * "/api/users-archive". The query string is never compared.
 *
 * Status: 200 to 299 only. A refusal, a redirect, and a server error are not the screen's data.
 *
 * Kind: an HTML answer never counts. A sign-in page, an SSO or proxy login, and a development
 * server's history fallback all answer a data call with a page and a 200. An API that really
 * answers with HTML therefore never satisfies the signal, and the screen becomes a gap, which is
 * the safe direction. An answer with no Content-Type counts.
 *
 * When: only a request sent before the walk began counts, whenever its answer arrived. A request
 * sent after that was caused by usabl's own key presses or checks, or by the page during them,
 * and is not evidence that the screen loaded.
 *
 * Exported so the rule can be held without a browser.
 */
export function responseSignalSeen(
  responses: readonly ApiResponse[],
  declaredPath: string,
  appBaseUrl: string,
): boolean {
  const appHost = appHostname(appBaseUrl);
  const declared = encodedPath(declaredPath);
  if (appHost === null || declared === null) {
    return false;
  }
  return responses.some((response) => {
    if (response.status < 200 || response.status > 299) {
      return false;
    }
    if (!response.sentBeforeWalk || isHtmlContentType(response.contentType)) {
      return false;
    }
    const host = requestHostname(response.url);
    if (host === null || !isAppHost(host, appHost)) {
      return false;
    }
    return pathContinues(new URL(response.url).pathname, declared);
  });
}

/**
 * Measure the selector part on its own. Kept as its own export because the password-field rule
 * and older callers ask only this question.
 */
export async function measureReachability(
  page: Page,
  reachedWhen: string | undefined,
): Promise<boolean | null> {
  if (reachedWhen === undefined) {
    return null;
  }
  try {
    const matches = await page.queryAll(reachedWhen, 'readiness');
    return matches.length > 0;
  } catch {
    return false;
  }
}

/**
 * Read the page's data responses. A record that cannot be read is an empty one. An entry without a
 * readable address or status is left out. An entry that does not say it was sent before the walk
 * reads as sent after it, and an unreadable content type as none.
 */
export async function readApiResponses(page: Page): Promise<ApiResponse[]> {
  try {
    const responses: unknown = await page.apiResponses();
    if (!Array.isArray(responses)) {
      return [];
    }
    const read: ApiResponse[] = [];
    for (const response of responses as unknown[]) {
      if (typeof response !== 'object' || response === null) {
        continue;
      }
      const url: unknown = Reflect.get(response, 'url');
      const status: unknown = Reflect.get(response, 'status');
      if (typeof url !== 'string' || typeof status !== 'number') {
        continue;
      }
      const contentType: unknown = Reflect.get(response, 'contentType');
      read.push({
        url,
        status,
        contentType: typeof contentType === 'string' ? contentType : null,
        sentBeforeWalk: Reflect.get(response, 'sentBeforeWalk') === true,
      });
    }
    return read;
  } catch {
    return [];
  }
}

/**
 * Measure every declared part of a signal against the live page, at one moment.
 */
export async function measureReadiness(
  page: Page,
  signal: ReadinessSignal | null,
  appBaseUrl: string,
): Promise<ReadinessMeasurement> {
  const selectorPresent = await measureReachability(page, signal?.selector ?? undefined);
  const responseSeen =
    signal === null || signal.response === null
      ? null
      : responseSignalSeen(await readApiResponses(page), signal.response, appBaseUrl);
  return { selectorPresent, responseSeen };
}

/**
 * The wait readiness runs for a declared signal, as a probe for Page.gotoReady. Undefined when the
 * signal declares no selector, so the page waits exactly as it would without a signal.
 *
 * A page can settle on a small shell, pause with nothing in flight, and only then fetch and mount
 * its content. A screen that declares a readiness selector says what its content looks like, so
 * readiness waits until `holds` answers true at a settled moment, for at most `timeoutMs` after the
 * page first settled.
 *
 * Only the selector can end the wait. A response stays seen once it arrived, so it cannot tell the
 * screen's content from a page that replaced it a moment later, and waiting on it would end the
 * wait on whatever settled last.
 *
 * The CLI scan and checkPage both build their wait here, so the two wait the same way.
 */
export function signalWait(
  signal: ReadinessSignal | null,
  timeoutMs: number,
  holds: () => Promise<boolean>,
): ReadinessProbe | undefined {
  if (signal === null || signal.selector === null) {
    return undefined;
  }
  return { timeoutMs, holds };
}

/**
 * Whether a declared selector held before the walk: the wait ended because it held, and it still
 * matches now. The wait's outcome decides, whatever a later read says. The selector can appear
 * after the cap ran out and before that read, on a page still changing, and checking that page
 * would grade something that had not settled. A page that reports no outcome is read the same
 * way, because nothing says the signal held.
 */
export function selectorHeldBeforeWalk(
  readiness: ReadinessOutcome | undefined,
  selectorPresentNow: boolean | null,
): boolean {
  return readiness?.signal === 'held' && selectorPresentNow === true;
}

/**
 * Each part of the signal as measured twice, before the walk and after the checks. A part that was
 * not declared stays null. A declared part holds only if both measurements held. The walk and the
 * checks are only evidence about the screen if its content was there when they began, so a part
 * that first holds during them, because the content arrived late or a check caused it, does not
 * count.
 */
export function heldThroughout(
  beforeWalk: ReadinessMeasurement,
  afterChecks: ReadinessMeasurement,
): ReadinessMeasurement {
  const both = (before: boolean | null, after: boolean | null): boolean | null =>
    before === null && after === null ? null : before === true && after === true;
  return {
    selectorPresent: both(beforeWalk.selectorPresent, afterChecks.selectorPresent),
    responseSeen: both(beforeWalk.responseSeen, afterChecks.responseSeen),
  };
}

/**
 * Whether the page shows content, for checkPage on a page whose walk stayed on the body. A read
 * that fails cannot tell, and a guess must not let a blank page through, so it reads as no content
 * shown. Measurement only.
 */
export async function readContentShown(page: Page): Promise<boolean> {
  try {
    return (await page.pageShowsContent()) === true;
  } catch {
    return false;
  }
}
