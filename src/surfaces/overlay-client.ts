/**
 * Browser client source for the advisory accessibility inspector.
 * This unit renders read-only status from server projections.
 * It must never influence gate outcomes or trust page text as HTML.
 */
import {
  ADVISORY_HEADING,
  ADVISORY_NOTE,
  ADVISORY_SOURCE,
  NO_FIX_RECORDED,
  formatBlockingSplit,
  isAdvisoryFinding,
  isBlockingBarrier,
} from '../output/disclosure.js';
import { MAX_LISTED_FILES } from '../output/file-notes.js';
import { ACCESSIBILITY_CLEAR, manualChecks, reportText } from '../output/verdict-line.js';
import { REDACTED, UNTRUSTED_FRAME_END, UNTRUSTED_FRAME_START } from './scrub.js';

/** The badge label before any result has arrived. Tests wait for the badge to leave it. */
export const PENDING_BADGE_LABEL = 'usabl: no result yet. Open inspector.';

export const overlayClientSource = `(() => {
  const PENDING_LABEL = ${JSON.stringify(PENDING_BADGE_LABEL)};
  const FALLBACK_REPORT = ${JSON.stringify(reportText(null))};
  const SHORT_CHECKS = ${JSON.stringify(manualChecks([], true))};
  const RESULT_ENDPOINT = '/__usabl/result';
  const HOST_ATTRIBUTE = 'data-usabl-inspector';
  const HIGHLIGHT_ATTRIBUTE = 'data-usabl-highlight';
  const OPEN_STORAGE_KEY = 'usabl.overlay.open';
  const WIDE_STORAGE_KEY = 'usabl.overlay.wide';
  const DOCK_STORAGE_KEY = 'usabl.overlay.dock';
  // Set for one page load, when a link in the panel starts it. See arriveFromLink.
  const FOLLOWED_STORAGE_KEY = 'usabl.overlay.followed';
  const FOLLOWED_LIMIT_MS = 60000;
  const COMPACT_WIDTH = 'min(420px, calc(100vw - 24px))';
  const WIDE_WIDTH = 'min(640px, calc(100vw - 24px))';
  // The four corners the panel can dock to. The panel is fixed, so a finding in the panel's own
  // corner sits behind it. Docking lets the user move it, and auto-dodge moves it for them when they
  // ask to see an element the panel is covering. The offset from each edge matches the original
  // bottom-right placement so the panel keeps the same inset wherever it docks.
  const DOCK_INSET_PX = 12;
  const DOCK_INSET = DOCK_INSET_PX + 'px';
  const DOCK_CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
  const DEFAULT_DOCK = 'bottom-right';
  const DOCK_LABELS = {
    'top-left': 'top left',
    'top-right': 'top right',
    'bottom-left': 'bottom left',
    'bottom-right': 'bottom right',
  };
  // Interpolated from the one definition in scrub.ts. This client unwraps a framed value by
  // matching these exact strings, so a second copy here would stop unwrapping the moment the
  // marker wording changed, and would show a user raw markers instead of the page text.
  const UNTRUSTED_START = ${JSON.stringify(UNTRUSTED_FRAME_START)};
  const UNTRUSTED_END = ${JSON.stringify(UNTRUSTED_FRAME_END)};

  // The one definition of "does this finding block", carried into the browser as its own source.
  //
  // The panel has to answer this to tell work apart from accepted debt, and the answer belongs to
  // the gate. Hand-writing the rule again here would make a second lifecycle rule that can drift
  // from the gate's, which is the exact defect this split exists to remove: the panel used to
  // partition findings without looking at status at all, so it offered "How to fix it" for debt
  // the gate had already accepted. The predicate reads three fields the overlay projection
  // carries, evidenceClass, status, and confidence, and closes over nothing, so its own source is
  // the whole of it.
  const isBlockingBarrier = ${isBlockingBarrier.toString()};

  // The blocking count in the gate's words, carried in the same way: a failing finding is an
  // accessibility barrier found, and a finding usabl could not decide is a check that needs a
  // person to review. It closes over nothing.
  const formatBlockingSplit = ${formatBlockingSplit.toString()};

  // Which findings are advisory, carried in the same way. A preview or model-judgment finding never
  // blocks and was never recorded as debt, so it gets a group of its own. This only picks the group
  // a finding is shown in; isBlockingBarrier above still decides what blocks. It closes over nothing.
  const isAdvisoryFinding = ${isAdvisoryFinding.toString()};
  // The heading and the note every surface uses for that group, and where its findings come from.
  const ADVISORY_HEADING = ${JSON.stringify(ADVISORY_HEADING)};
  const ADVISORY_NOTE = ${JSON.stringify(ADVISORY_NOTE)};
  const ADVISORY_SOURCE = ${JSON.stringify(ADVISORY_SOURCE)};

  // True when the run left something unexamined: a coverage gap or a changed file it could not map.
  // A payload without the lists counts as failed, so a missing field never reads as checked.
  function coverageFailed(payload) {
    const coverage = payload && payload.coverage;
    if (!coverage || !Array.isArray(coverage.gaps) || !Array.isArray(coverage.unresolvedFiles)) {
      return true;
    }
    return coverage.gaps.length > 0 || coverage.unresolvedFiles.length > 0;
  }

  // How many blocking findings, on any screen, usabl could not decide.
  function undecidedBlockingCount(payload) {
    const findings = payload && Array.isArray(payload.findings) ? payload.findings : [];
    return findings.filter((finding) => isBlockingBarrier(finding) && finding.confidence === 'unverified').length;
  }

  function blockingSplitOf(findings) {
    let found = 0;
    let undecided = 0;
    for (const finding of findings) {
      if (finding.confidence === 'fail') found += 1;
      else if (finding.confidence === 'unverified') undecided += 1;
    }
    return { found, undecided, text: formatBlockingSplit(found, undecided) };
  }

  // Captured at module load, before any page script has had a chance to replace them. The overlay
  // runs in the page's own realm, so it can never be made tamper proof, but the cheapest lever is a
  // page swapping window.fetch and feeding the inspector a result the engine never produced. Taking
  // our own references removes that lever. This is hardening, not a security boundary: the gate,
  // not the overlay, decides anything that matters.
  const nativeToString = Function.prototype.toString;
  const nativeFetch = window.fetch.bind(window);
  const nativeResponseJson = Response.prototype.json;
  const nativeConsoleError = console.error.bind(console);

  // Capturing only wins the race against a script that runs AFTER us. A script that runs BEFORE us
  // has already replaced the global, and there is no honest way to recover the real one from inside
  // the page's own realm. So we also check whether what we captured is the browser's own
  // implementation. When it is not, the overlay says so on its own surface rather than presenting a
  // result it cannot vouch for. Telling the developer we might be lying is worth more than a
  // guarantee we cannot keep.
  function looksNative(fn) {
    try {
      return nativeToString.call(fn).indexOf('[native code]') >= 0;
    } catch (_error) {
      return false;
    }
  }

  const globalsReplaced = !looksNative(window.fetch) || !looksNative(Response.prototype.json);

  // A page cannot suppress the overlay by pre-creating an element with a known id, because the
  // overlay never looks its own host up by id. It keeps the reference it created. The random suffix
  // only keeps the id from colliding with the host page's own ids.
  const INSTANCE_SUFFIX = Math.random().toString(36).slice(2, 10);
  const HOST_ID = '__usabl-overlay-' + INSTANCE_SUFFIX;
  const PANEL_ID = '__usabl-inspector-panel-' + INSTANCE_SUFFIX;
  const TITLE_ID = '__usabl-inspector-title-' + INSTANCE_SUFFIX;
  const HIGHLIGHT_ID = '__usabl-highlight-' + INSTANCE_SUFFIX;

  // Severity decides the order of the list and the word on every row. The word is what carries the
  // meaning; the coloured dot beside it is decoration and is hidden from assistive technology.
  const SEVERITY_RANK = { critical: 0, serious: 1, moderate: 2, minor: 3 };
  const SEVERITY_WORD = { critical: 'Critical', serious: 'Serious', moderate: 'Moderate', minor: 'Minor' };
  const UNRATED_RANK = 4;

  // The two headings the findings on a screen are listed under, and the words the header uses when
  // it refers to them. One name each, written once, so the sentence in the header and the heading
  // in the list can never say different things about the same finding. The blocking group holds
  // failing findings and findings usabl could not decide, so its heading names findings and its
  // count says how many of each, in the gate's words. The terminal prints the recorded name in
  // lower case and lists the blocking findings under "blocking this run:", one heading per part.
  const BLOCKING_HEADING = 'Findings that block this run';
  const RECORDED_HEADING = 'Recorded, not blocking';
  const HEADROOM_HEADING = 'Floor ahead of this run';
  // Floored barriers the run did not see on a screen it cannot show rendered. The sentences come in
  // the payload, built from the text the terminal prints, so this file keeps no copy of them.
  const UNCONFIRMED_HEADING = 'Recorded accessibility barriers not seen';
  // Overdue accessibility debt on a screen this run checked. The lines and the step come in the
  // payload, built from the text the terminal prints, so this file keeps no copy of them.
  const OVERDUE_HEADING = 'Overdue accessibility debt that blocks this run';
  // The same three lines the terminal prints, word for word, so the two surfaces cannot drift.
  // They state what was counted and offer both readings of it: usabl cannot tell a paid-down
  // barrier from a page rendering fewer rows today, so it names the command for one case and says
  // the other needs nothing.
  const HEADROOM_NOTE = [
    'This run observed fewer deterministic accessibility barriers at these identities than the floor records.',
    'If they were fixed, run usabl floor prune to re-arm the floor.',
    'If the page shows less content today, nothing needs to change.',
  ];

  // Bounds on the work one render is allowed to do. A Result is engine-authored but its finding text
  // is page-derived, so a hostile or simply enormous page can hand us megabyte strings and thousands
  // of findings. None of these bounds change what is REPORTED: the counts and the total always come
  // from the full list. They only bound what is built into the DOM at one time.
  const ROW_PAGE_SIZE = 40;
  const MAX_REVIEW_CHECKS = ${MAX_LISTED_FILES};
  const MAX_STATUS_NAME_CHARS = 80;
  const MAX_PROSE_CHARS = 2000;
  const MAX_SELECTOR_CHARS = 400;
  const SHORTENED_NOTE = ' [shortened for display]';

  const state = {
    // The host element we created. Held, never looked up, so nothing on the page can impersonate it.
    host: null,
    open: false,
    wide: false,
    // Which corner the panel is docked to. Persisted like the wide setting.
    dock: DEFAULT_DOCK,
    payload: null,
    error: false,
    scanning: false,
    split: null,
    // Exactly one row may be expanded, and the highlight on the page belongs to that row. Both are
    // held here so the two can never drift apart.
    expandedKey: null,
    highlightKey: null,
    highlightCleanup: null,
    // The element the outline is drawn on, and the function that puts the outline over it again.
    highlightTarget: null,
    placeHighlight: null,
    // The exact marker node and the exact element we borrowed a tabindex from, with its original
    // value. Cleanup restores these references and never queries the document for things to undo,
    // because a document-wide query undoes elements the overlay does not own.
    marker: null,
    borrowedTabindex: null,
    rows: [],
    renderedRowCount: 0,
    // Builds one more page of rows on the current screen. Null when every row is built.
    showMoreRows: null,
    // Every keyed finding the panel lists for the current screen, built or not. An empty list when
    // the screen was checked and has no findings. Null when the panel has no list for this screen:
    // no result, a coverage gap, an unmatched or ambiguous screen, or no verdict.
    screenEntries: null,
    // The live location the last render split the findings by.
    splitLocation: null,
    liveStatus: null,
    locateStatusVersion: 0,
    showingArrival: false,
    verdictStatus: null,
    // What the last render has to say about the result, and the last text that was said.
    verdictSentence: '',
    lastVerdictAnnouncement: '',
    navHooked: false,
    // A possible full page load. Only the destination can confirm it.
    pendingLink: null,
    // True from a page load that such a link started until its first result is shown.
    arriving: false,
    // True while a route change redraws the panel. See handleRouteChange.
    routing: false,
  };

  // Persisted preferences are a convenience. A browser with storage disabled, a private window that
  // throws on write, or a sandboxed frame with no localStorage at all must still get a working
  // overlay, so every read falls back to the default and every write is allowed to fail.
  function storedValue(key) {
    try {
      const store = window.localStorage;
      if (!store) {
        return null;
      }
      return store.getItem(key);
    } catch (_error) {
      return null;
    }
  }

  function storeValue(key, value) {
    try {
      const store = window.localStorage;
      if (!store) {
        return;
      }
      store.setItem(key, value);
    } catch (_error) {
      // Ignored on purpose. Losing a preference is acceptable; losing the overlay is not.
    }
  }

  function displayText(value) {
    if (typeof value !== 'string') {
      return '';
    }
    if (value.startsWith(UNTRUSTED_START) && value.endsWith(UNTRUSTED_END)) {
      return value.slice(UNTRUSTED_START.length, -UNTRUSTED_END.length).trim();
    }
    return value;
  }

  function prefix(text, limit) {
    const last = text.charCodeAt(limit - 1);
    return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
  }

  // Unwrap the frame, then bound the length. A single 10MB title used to take most of a second to
  // lay out and could be used to stall the panel. Cutting it is honest as long as we say we cut it,
  // and the full text is still in the Result that usabl check prints.
  function boundedText(value, limit) {
    const text = displayText(value);
    if (text.length <= limit) {
      return text;
    }
    return prefix(text, limit) + SHORTENED_NOTE;
  }

  // Object.hasOwn, not a bare index, so an unexpected severity string can never read an inherited
  // prototype member and turn into a function where a number or a word is expected.
  function severityRank(value) {
    return Object.hasOwn(SEVERITY_RANK, value) ? SEVERITY_RANK[value] : UNRATED_RANK;
  }

  function severityWord(value) {
    return Object.hasOwn(SEVERITY_WORD, value) ? SEVERITY_WORD[value] : 'Unrated';
  }

  function severityKey(value) {
    return Object.hasOwn(SEVERITY_RANK, value) ? value : 'unrated';
  }

  function countLabel(count, noun) {
    return count + ' ' + (count === 1 ? noun : noun + 's');
  }

  // Read the pathname used to place a screen when no full location identifies it.
  //
  // The scan runs against one host (for example 127.0.0.1:5173) and the developer may open the app
  // on a different host or port. Host and port would never match across those two, so matching there
  // would always fail and the overlay would look empty on every screen. The path is the stable
  // identity of a screen, so we normalize both to a pathname with any trailing slash removed and
  // compare only that. A malformed scan-time url is treated as no match rather than throwing.
  function pathnameOf(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl === '') {
      return null;
    }
    let path;
    try {
      // A base lets us parse an absolute url or a bare path with the same call.
      path = new URL(rawUrl, 'http://usabl.invalid').pathname;
    } catch (_error) {
      return null;
    }
    return normalizePath(path);
  }

  function normalizePath(path) {
    if (typeof path !== 'string' || path === '') {
      return '/';
    }
    // Treat "/clusters" and "/clusters/" as the same screen. Keep "/" as "/".
    if (path.length > 1 && path.endsWith('/')) {
      return path.slice(0, -1);
    }
    return path;
  }

  // The whole location after the host: normalized pathname, then query, then hash. This is the key
  // a coverage gap is matched on. A gap names one exact page, and "/report?view=b" is not the page
  // "/report?view=a", nor is "/#/jobs" the page "/#/clusters" under a hash router. Comparing on the
  // pathname alone collapsed all of those onto one screen and attributed the wrong gap to it. Host
  // and port are still ignored, for the same reason pathnameOf ignores them.
  function locationKeyOf(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl === '') {
      return null;
    }
    let url;
    try {
      url = new URL(rawUrl, 'http://usabl.invalid');
    } catch (_error) {
      return null;
    }
    return normalizePath(url.pathname) + url.search + url.hash;
  }

  function liveLocationKey() {
    return normalizePath(window.location.pathname) + window.location.search + window.location.hash;
  }

  // Split findings into the screen the browser is on and every other scanned screen.
  //
  // The overlay is screen-aware: it guides the developer one screen at a time. It matches the live
  // pathname to a planned screen, then partitions findings by screenId.
  // "here" is a flat list of this screen's findings, each individually locatable. "elsewhere" is a
  // per-screen count plus a path to navigate to, and never the other screens' individual findings.
  //
  // Within a screen the findings are split again, by whether the gate is not verified because of
  // them. hereBlocking is work. hereRecorded is what the gate already accepted: carried floor debt,
  // a waiver, and a finding the run proved gone, none of which stops this run. hereAdvisory is
  // evidence from a check not approved to block a run, which usabl never blocks on and never
  // recorded.
  // The three are kept apart from here down so no surface can put recorded debt where a barrier
  // belongs, and blocking findings always come first in "here" so the combined list can never lead
  // with something that is not blocking. On other screens advisory findings are counted on their
  // own as well, so no count there calls them recorded.
  function partitionByScreen(payload, currentPath, currentLocation) {
    const affected = (payload && payload.coverage && Array.isArray(payload.coverage.affected))
      ? payload.coverage.affected
      : [];
    const additional = (payload && payload.coverage && Array.isArray(payload.coverage.additionalScreens))
      ? payload.coverage.additionalScreens
      : [];
    const findings = (payload && Array.isArray(payload.findings)) ? payload.findings : [];
    const normalizedCurrent = normalizePath(currentPath);

    // Map each affected screenId to its normalized pathname, and find which one is current. The
    // exact scan-time locations are kept too, so a gap that names another screen's page can be told
    // apart from a gap that names no screen at all.
    let currentScreenId = null;
    let bestPath = -1;
    let bestLocation = -1;
    let currentScreenPath = null;
    let currentScreenLocation = null;
    const otherScreenPaths = new Set();
    const screenPath = new Map();
    const screenIds = new Set();
    const duplicateIds = new Set();
    const bestMatches = new Set();
    const screenLocations = new Set();
    for (const screen of [...affected, ...additional]) {
      if (screenIds.has(screen.screenId)) duplicateIds.add(screen.screenId);
      screenIds.add(screen.screenId);
      const location = locationKeyOf(screen.url);
      if (location !== null) {
        screenLocations.add(location);
      }
      const path = pathnameOf(screen.url);
      if (path === null) {
        continue;
      }
      otherScreenPaths.add(path);
      if (!screenPath.has(screen.screenId)) {
        screenPath.set(screen.screenId, path);
      }
      // The scrub can leave a mark in the path, as in "/agenda;jsessionid=[REDACTED]", while the
      // live path still holds the value. matchesAcrossMarks reads each mark as that value.
      const pathScore = locationMatchScore(path, normalizedCurrent);
      if (pathScore < 0) continue;
      // A declared query or fragment can distinguish screens that share a pathname.
      // A page with an extra query still uses the best path if no scan-time location names it.
      const locationScore = location !== path || location === currentLocation
        ? locationMatchScore(location, currentLocation) : -1;
      if (locationScore > bestLocation || (locationScore === bestLocation && pathScore > bestPath)) {
        bestLocation = locationScore;
        bestPath = pathScore;
        currentScreenId = screen.screenId;
        currentScreenLocation = location;
        currentScreenPath = path;
        bestMatches.clear();
        bestMatches.add(screen.screenId);
      } else if (locationScore === bestLocation && pathScore === bestPath) {
        bestMatches.add(screen.screenId);
      }
    }
    const ambiguous = bestMatches.size > 1 || duplicateIds.has(currentScreenId);
    if (ambiguous) {
      currentScreenId = null;
      currentScreenLocation = null;
      currentScreenPath = null;
    }

    const hereBlocking = [];
    const hereRecorded = [];
    const hereAdvisory = [];
    const elsewhereCounts = new Map();
    for (const finding of findings) {
      if (currentScreenId !== null && finding.screenId === currentScreenId) {
        if (isBlockingBarrier(finding)) {
          hereBlocking.push(finding);
        } else if (isAdvisoryFinding(finding)) {
          hereAdvisory.push(finding);
        } else {
          hereRecorded.push(finding);
        }
        continue;
      }
      const entry = elsewhereCounts.get(finding.screenId)
        || {
          screenId: finding.screenId,
          count: 0,
          blockingCount: 0,
          advisoryCount: 0,
          worstRank: UNRATED_RANK,
          worstSeverity: 'unrated',
        };
      entry.count += 1;
      if (isBlockingBarrier(finding)) {
        entry.blockingCount += 1;
      } else if (isAdvisoryFinding(finding)) {
        entry.advisoryCount += 1;
      }
      const rank = severityRank(finding.severity);
      if (rank < entry.worstRank) {
        entry.worstRank = rank;
        entry.worstSeverity = severityKey(finding.severity);
      }
      elsewhereCounts.set(finding.screenId, entry);
    }

    // Worst first within each group, so the row a developer should read first is the row they see
    // first. Array sort is stable, so findings of equal severity keep the order the engine gave them.
    const bySeverity = (a, b) => severityRank(a.severity) - severityRank(b.severity);
    hereBlocking.sort(bySeverity);
    hereRecorded.sort(bySeverity);
    hereAdvisory.sort(bySeverity);
    const here = hereBlocking.concat(hereRecorded, hereAdvisory);

    const elsewhere = [];
    let elsewhereTotal = 0;
    let elsewhereBlockingTotal = 0;
    let elsewhereAdvisoryTotal = 0;
    for (const entry of elsewhereCounts.values()) {
      // Prefer the scan-time pathname for this screen when we have one, so the navigating link is a
      // real route. When a finding names a screen that is not in coverage.affected, we have no path
      // and omit the link rather than guess a route that may not exist.
      const path = duplicateIds.has(entry.screenId) || (ambiguous && bestMatches.has(entry.screenId))
        ? null : screenPath.get(entry.screenId) || null;
      elsewhereTotal += entry.count;
      elsewhereBlockingTotal += entry.blockingCount;
      elsewhereAdvisoryTotal += entry.advisoryCount;
      elsewhere.push({
        screenId: entry.screenId,
        count: entry.count,
        blockingCount: entry.blockingCount,
        advisoryCount: entry.advisoryCount,
        worstRank: entry.worstRank,
        worstSeverity: entry.worstSeverity,
        path,
      });
    }
    elsewhere.sort(
      (a, b) => a.worstRank - b.worstRank || b.count - a.count || a.screenId.localeCompare(b.screenId),
    );

    otherScreenPaths.delete(currentScreenPath);
    const gaps = gapsForScreen(payload, currentScreenId, currentLocation, {
      screenIds, screenLocations, otherScreenPaths, currentScreenLocation,
    });

    return {
      matched: currentScreenId !== null,
      ambiguous,
      currentScreenId,
      currentPath: normalizedCurrent,
      here,
      hereBlocking,
      hereRecorded,
      hereAdvisory,
      elsewhere,
      elsewhereTotal,
      elsewhereBlockingTotal,
      elsewhereAdvisoryTotal,
      gap: ambiguous ? null : gaps.here,
      unattributedGaps: gaps.unattributed,
    };
  }

  // True when a scanned location (or path) names the same page as another location (or path).
  //
  // The host scrubs a screen url and a gap ref before this client sees them, so a credential-like
  // value in the url, as in "/agenda?session=demo", arrives as "/agenda?session=[REDACTED]". The live
  // location still holds the value, so an exact compare never matched, and the panel hid the gap of
  // a screen usabl did not see. So each mark here stands for any run of characters other than "&"
  // and "#": the one value it replaced, never another parameter or the hash. Every other character
  // must match exactly, from the first to the last. A scanned location with no mark is compared
  // exactly, as before. This needs no secret on the client. At worst it shows a gap on a page that
  // differs only in a removed value: a gap shown where it may not belong, never one hidden.
  //
  // The search takes each piece between marks at its first place after the last one. That is
  // enough: if a later place could match, the first one leaves a run with no "&" or "#" before the
  // next piece too. So the search only moves forward and never backtracks.
  function matchesAcrossMarks(scanned, live) {
    if (typeof scanned !== 'string' || typeof live !== 'string') {
      return false;
    }
    const pieces = scanned.split(${JSON.stringify(REDACTED)});
    if (pieces.length === 1) {
      return scanned === live;
    }
    const valueOnly = (from, to) => {
      for (let i = from; i < to; i += 1) {
        const char = live.charAt(i);
        if (char === '&' || char === '#') {
          return false;
        }
      }
      return true;
    };
    const first = pieces[0];
    const last = pieces[pieces.length - 1];
    const lastStart = live.length - last.length;
    if (lastStart < first.length || !live.startsWith(first) || !live.endsWith(last)) {
      return false;
    }
    let at = first.length;
    for (let p = 1; p < pieces.length - 1; p += 1) {
      const found = live.indexOf(pieces[p], at);
      if (found < 0 || found + pieces[p].length > lastStart || !valueOnly(at, found)) {
        return false;
      }
      at = found + pieces[p].length;
    }
    return valueOnly(at, lastStart);
  }

  // Prefer an exact match. Among paths with hidden values, prefer the most literal characters.
  function locationMatchScore(scanned, live) {
    if (scanned === live) return Infinity;
    if (!matchesAcrossMarks(scanned, live)) return -1;
    return scanned.split(${JSON.stringify(REDACTED)}).join('').length;
  }

  // True when a url-shaped gap location names one of the affected screens.
  function namesAScreen(location, screenLocations) {
    if (screenLocations.has(location)) {
      return true;
    }
    for (const screenLocation of screenLocations) {
      if (matchesAcrossMarks(location, screenLocation)) {
        return true;
      }
    }
    return false;
  }

  // The coverage gap that concerns the screen the browser is on, and the number of gaps that this
  // panel could not attribute to any screen.
  //
  // A screen can be in coverage.affected and still have no scan result: the browser was unavailable,
  // the route refused to load, a capability was denied. Listing "no findings" for that screen would
  // read as clean when nothing was checked. A gap names its subject as a surface id, a url, or a file
  // path, and the payload does not say which. So the match is exact or it is no match at all: a
  // url-shaped ref must equal the whole live location (path, query, and hash), and a bare ref must
  // equal the current screen id. A bare ref is never read as a route, a path segment is never read
  // as an id, and a query or hash is never dropped, because each of those would attribute a gap to
  // a page it does not name. The one allowance is the redaction mark: in a url-shaped ref, each mark
  // stands for the one value the scrub removed (see matchesAcrossMarks). A gap that matches neither
  // this screen nor any other affected screen is counted, so the panel can say that it does not
  // know where the gap belongs.
  function gapsForScreen(payload, currentScreenId, currentLocation, { screenIds, screenLocations, otherScreenPaths, currentScreenLocation }) {
    const gaps = (payload && payload.coverage && Array.isArray(payload.coverage.gaps))
      ? payload.coverage.gaps
      : [];
    let here = null;
    let bestGap = -1;
    let unattributed = 0;
    for (const gap of gaps) {
      if (!gap || typeof gap.ref !== 'string') {
        continue;
      }
      const urlShaped = /^(https?:\\/\\/|\\/)/.test(gap.ref);
      const location = urlShaped ? locationKeyOf(gap.ref) : null;
      if (urlShaped) {
        const score = location === null ? -1 : locationMatchScore(location, currentLocation);
        if (score >= 0) {
          // A masked path can match the live page even when it names another affected screen.
          const namesOtherLocation = screenLocations.has(location) && location !== currentScreenLocation;
          if (currentScreenId !== null && (namesOtherLocation || otherScreenPaths.has(pathnameOf(gap.ref)))) {
            continue;
          }
          if (score > bestGap) {
            bestGap = score;
            here = gap;
          }
        } else if (location === null || !namesAScreen(location, screenLocations)) {
          unattributed += 1;
        }
        continue;
      }
      if (currentScreenId !== null && gap.ref === currentScreenId) {
        if (bestGap < Infinity) {
          bestGap = Infinity;
          here = gap;
        }
      } else if (!screenIds.has(gap.ref)) {
        unattributed += 1;
      }
    }
    return { here, unattributed };
  }

  // A pathname is not automatically a safe href. "//evil.example/x" is a valid pathname and also a
  // network-path reference, so assigning it to href sends the developer off site with one click.
  // A backslash form resolves the same way in browsers. So we reject the network-path shape outright
  // and then resolve against the current document and require the origin to still be ours.
  function sameOriginHref(path) {
    if (typeof path !== 'string' || path === '' || path.charAt(0) !== '/') {
      return null;
    }
    const second = path.charAt(1);
    if (second === '/' || second === '\\\\') {
      return null;
    }
    let resolved;
    try {
      resolved = new URL(path, window.location.href);
    } catch (_error) {
      return null;
    }
    if (resolved.origin !== window.location.origin) {
      return null;
    }
    return resolved.pathname + resolved.search;
  }

  function emptySplit(currentPath) {
    return {
      matched: false,
      ambiguous: false,
      currentScreenId: null,
      currentPath: normalizePath(currentPath),
      here: [],
      hereBlocking: [],
      hereRecorded: [],
      hereAdvisory: [],
      elsewhere: [],
      elsewhereTotal: 0,
      elsewhereBlockingTotal: 0,
      elsewhereAdvisoryTotal: 0,
      gap: null,
      unattributedGaps: 0,
    };
  }

  // A stable identity for a row across re-renders. Two findings that share every part of this key
  // are told apart by an occurrence suffix, so no two rows ever collide and a surviving row keeps
  // its key when a different finding is fixed and disappears.
  function rowKeyFor(finding) {
    return JSON.stringify([
      displayText(finding.elementKey) || '',
      String(finding.rule || ''),
      displayText(finding.elementPath) || '',
      String(finding.severity || ''),
    ]);
  }

  // Keys are minted across every group at once, so a finding in the recorded or advisory list can
  // never take a key that a barrier already holds and steal its highlight.
  function keyedFindings(blocking, recorded, advisory) {
    const seen = new Map();
    const rows = [];
    const add = (finding, isBlocking, isAdvisory) => {
      const base = rowKeyFor(finding);
      const seenCount = seen.get(base) || 0;
      seen.set(base, seenCount + 1);
      rows.push({
        finding,
        blocking: isBlocking,
        advisory: isAdvisory,
        key: seenCount === 0 ? base : base + '#' + seenCount,
        element: displayText(finding.title.element),
        problem: displayText(finding.title.problem),
      });
    };
    for (const finding of blocking) {
      add(finding, true, false);
    }
    for (const finding of recorded) {
      add(finding, false, false);
    }
    for (const finding of advisory) {
      add(finding, false, true);
    }
    numberAlike(rows);
    return rows;
  }

  // Three buttons with no name have one title between them. A number tells them apart, by their
  // place in this list.
  function numberAlike(rows) {
    const alike = new Map();
    for (const row of rows) {
      const title = JSON.stringify([row.element, row.problem]);
      alike.set(title, (alike.get(title) || []).concat(row));
    }
    for (const group of alike.values()) {
      if (group.length > 1) {
        group.forEach((row, index) => {
          row.element += ' (' + (index + 1) + ' of ' + group.length + ')';
        });
      }
    }
  }

  function make(tag, className, text) {
    const element = document.createElement(tag);
    if (className) {
      element.className = className;
    }
    if (text !== undefined) {
      element.textContent = displayText(text);
    }
    return element;
  }

  // The verdict word is the meaning. The symbol repeats it for scanning speed and the colour is
  // third, so nothing here depends on a reader telling red from green.
  //
  // A null verdict is the dangerous case. It is produced both by a run that had nothing to check and
  // by a run that crashed, was killed, or exited non-zero without minting a verdict. Reading every
  // null as "nothing to check" turned a crash into a calm grey pass. Idle is now the narrow case:
  // the run must have finished with exit code 0 AND said outright that there was nothing to check.
  // Everything else is an absence of proof and is named as one.
  function verdictFor(payload, error, scanning) {
    if (scanning) return { key: 'scanning', word: 'Scanning', symbol: '…' };
    if (error) return { key: 'error', word: 'No result', symbol: '!' };
    if (!payload || !payload.loaded) return { key: 'pending', word: 'No result yet', symbol: '○' };
    const verdict = payload.verdict;
    // A region the team listed as one the keyboard walk cannot read was not checked, so the word
    // says the verdict has known limits. The coverage footer lists each region.
    if (verdict === 'verified') {
      return { key: 'verified', word: payload.knownLimits === true ? 'Automated checks, with known limits' : 'Automated checks', symbol: '✓' };
    }
    if (verdict === 'regression') return { key: 'regression', word: 'Regression', symbol: '✕' };
    if (verdict === 'not_covered') return { key: 'not-covered', word: 'Not covered', symbol: '?' };
    if (verdict === 'approval_required') return { key: 'approval', word: 'Approval required', symbol: '!' };
    // Idle is the narrow case. The run must have produced a verdict that is exactly null, exited 0,
    // and said outright that there was nothing to check. The check is strict null on purpose: an
    // unknown verdict string, or a missing verdict field that reads as undefined, must fall through
    // to no-verdict rather than borrow the calm "Nothing to check" from its coverage fields. That
    // calm-grey-for-an-unknown-state read is the false green this product exists to stop.
    if (
      verdict === null &&
      payload.exitCode === 0 &&
      payload.coverage &&
      payload.coverage.nothingToCheck === true
    ) {
      return { key: 'idle', word: 'Nothing to check', symbol: '○' };
    }
    return { key: 'no-verdict', word: 'No verdict', symbol: '!' };
  }

  // Only these two states mean the run is not holding anything against you. Every other state must
  // keep the badge out of its clear appearance no matter how clean the current screen looks.
  function isSettledClean(verdictKey) {
    return verdictKey === 'verified' || verdictKey === 'idle';
  }

  // Why the screen in front of the developer has no result, when it is not the screen's fault.
  //
  // Two different things used to share one sentence, "this screen was not part of the last scan",
  // and a developer could not tell whether usabl skipped the screen on purpose or failed to check it.
  // Not affected: the planner mapped the changed files to other screens, so usabl did not check this
  // one. The developer should go to the screens that were checked. That is a different decision from
  // a gap, which is handled by gapLine below.
  //
  // The fact stated is the mapping, never the change itself. The payload proves which screens the
  // planner mapped the change to. It does not prove that the change left this screen alone: a
  // missing manual declaration or an incomplete route graph can omit an affected screen without
  // listing any unresolved file. "Your change did not touch this screen" was that overclaim.
  function unaffectedLine(payload, split) {
    const unresolved = payload && payload.coverage && Array.isArray(payload.coverage.unresolvedFiles)
      ? payload.coverage.unresolvedFiles.length
      : 0;
    let base = 'usabl did not map your change to this screen, so it did not check it.';
    if (unresolved > 0) {
      base += ' ' + countLabel(unresolved, 'changed file') + ' could not be mapped to any screen.';
    }
    if (split.elsewhereTotal > 0) {
      return base + ' ' + countLabel(split.elsewhereTotal, 'issue')
        + (split.elsewhereTotal === 1 ? ' is' : ' are') + ' on '
        + countLabel(split.elsewhere.length, 'other screen') + '.';
    }
    return base + ' The run found no issues on the screens it checked.';
  }

  // The same fact, worded for the empty issues list under the header.
  function unaffectedBodyLine() {
    return 'usabl did not check this screen, because it did not map your change to it. There is nothing to list.';
  }

  // The screen was in scope but usabl could not check it. The gap's reason is engine-authored and is
  // the fact the developer needs, so it is quoted here as well as in the coverage table below.
  function gapReason(gap) {
    const reason = boundedText(gap && gap.reason, MAX_PROSE_CHARS).trim().replace(/[.]+$/, '');
    return reason || 'no reason was given';
  }

  function gapLine(gap) {
    return 'usabl could not check this screen: ' + gapReason(gap)
      + '. Nothing here is proven. See the coverage gaps below.';
  }

  // The approval state, as facts a developer can act on, one per line.
  //
  // A guarded file changing and an accessibility barrier can happen in the same run. The approval is
  // out of the developer's hands; the barrier is what they can fix now. So the two are stated apart.
  // The accessibility verdict is the gate's, copied into the projection. It is repeated here, never
  // derived from the findings list.
  function approvalLines(payload, split) {
    const paths = Array.isArray(payload.dirtyGuardedPaths)
      ? payload.dirtyGuardedPaths.map((path) => boundedText(path, MAX_SELECTOR_CHARS)).filter(Boolean)
      : [];
    const lines = [];
    if (paths.length === 0) {
      lines.push('A guarded file changed, but the result did not name it.');
    } else {
      lines.push((paths.length === 1 ? 'Guarded file changed: ' : 'Guarded files changed: ')
        + paths.join(', ') + '.');
    }
    // Conditional on purpose. A guarded path that no ownership rule covers can never be cleared by a
    // review, and the payload does not say whether an owner is assigned. The policy check on the
    // pull request is the surface that knows, so the developer is sent there rather than promised
    // an approval that may not exist.
    lines.push(
      'Where a code owner is assigned to ' + (paths.length > 1 ? 'those paths' : 'that path')
        + ', a code owner other than the author approves it on the pull request; '
        + 'the policy check on the pull request says exactly what it needs. '
        + 'Nothing in this panel or on your machine can approve it.',
    );
    lines.push(accessibilityLine(payload, split));
    lines.push(
      'If the change was unintended, revert the ' + (paths.length > 1 ? 'files' : 'file')
        + ' and this state clears.',
    );
    return lines;
  }

  // The accessibility verdict is never approval_required, so these three words cover every minted
  // value. A null verdict with exit 0 is a run with nothing to check; null with any other code is a
  // run that minted no verdict.
  const ACCESSIBILITY_WORD = { verified: ${JSON.stringify(ACCESSIBILITY_CLEAR)}, regression: 'REGRESSION', not_covered: 'NOT COVERED' };

  function accessibilityLine(payload, split) {
    // Where the issues are, for the developer who can fix them now. Empty when there are none.
    //
    // Blocking findings only. A run can carry accepted debt and still be verified, and counting
    // that debt here told a developer they had issues to deal with on a run that holds nothing
    // against them. The debt is still listed below, under its own heading, which says what it is.
    let where = '';
    if (split.matched && (split.hereBlocking.length > 0 || split.elsewhereBlockingTotal > 0)) {
      where = countLabel(split.hereBlocking.length, 'issue') + ' on this screen and '
        + split.elsewhereBlockingTotal + ' on other screens';
    } else if (split.elsewhereBlockingTotal > 0) {
      const screens = split.elsewhere.filter((entry) => entry.blockingCount > 0).length;
      where = countLabel(split.elsewhereBlockingTotal, 'issue') + ' on '
        + countLabel(screens, 'other screen');
    }

    // Absent, not null: an older projection that never carried the field. Say so and point at the
    // command that prints the gate's own verdict, rather than infer one from the list.
    if (!Object.hasOwn(payload, 'accessibilityVerdict')) {
      return 'Accessibility is judged separately from the approval.'
        + (where ? ' This run found ' + where + '.' : '')
        + ' This panel did not receive the accessibility verdict. Run usabl check to see it.';
    }

    const verdict = payload.accessibilityVerdict;
    const exit = payload.accessibilityExitCode;
    const exitNote = typeof exit === 'number' ? ' (exit ' + exit + ')' : '';
    let word;
    if (verdict === null) {
      word = exit === 0 ? 'nothing to check' : 'no verdict';
    } else if (Object.hasOwn(ACCESSIBILITY_WORD, verdict)) {
      word = ACCESSIBILITY_WORD[verdict];
    } else {
      word = 'unknown verdict ' + JSON.stringify(String(verdict));
    }
    return 'Accessibility for this run: ' + word + exitNote + (where ? ', ' + where : '') + '.';
  }

  // What the header says under the verdict: one plain line for most states, or a short list of
  // lines when one sentence cannot carry the facts. Every line either states a fact or states plainly
  // that usabl does not know.
  function explanationFor(payload, error, scanning, split) {
    const explanation = stateExplanation(payload, error, scanning, split);
    const lines = Array.isArray(explanation) ? explanation : [explanation];
    // A gap the panel could not place. Attributing it to this screen would be a guess, and hiding it
    // would let an unchecked page read as checked. So it is named as unplaced, in every loaded state.
    if (!scanning && !error && payload && payload.loaded && split.unattributedGaps > 0) {
      lines.push(unattributedGapLine(split.unattributedGaps));
    }
    return lines;
  }

  function unattributedGapLine(count) {
    return 'usabl reported ' + (count === 1 ? 'a coverage gap' : count + ' coverage gaps')
      + ' that this panel could not attribute to a screen; see the coverage gaps below.';
  }

  function stateExplanation(payload, error, scanning, split) {
    if (scanning) {
      return 'usabl is scanning the screens your change affects.';
    }
    if (error) {
      return 'usabl could not load a result, so it can say nothing about this screen. Check the dev server log.';
    }
    if (!payload || !payload.loaded) {
      return 'usabl has not loaded a result yet.';
    }
    const verdict = verdictFor(payload, error, scanning);
    if (split.ambiguous) {
      const detail = 'This page matches more than one screen in the scan. The findings below are grouped by their reported screen.';
      return verdict.key === 'approval' ? [...approvalLines(payload, split), detail] : detail;
    }
    if (verdict.key === 'not-covered') {
      // not_covered has two causes. When coverage failed, part of the change was not checked, and
      // the sentence says so. When the only cause is a check usabl could not decide, the screens
      // were checked, so the panel goes on to name the checks on this screen, as it does for a
      // blocked run. A run that shows neither cause keeps the coverage sentence.
      const undecided = undecidedBlockingCount(payload);
      if (coverageFailed(payload)) {
        return undecided > 0
          ? 'usabl could not check all of the affected screens, and some checks could not decide, so nothing here is proven.'
          : 'usabl could not check the affected screens, so nothing here is proven.';
      }
      if (undecided === 0) {
        return 'usabl could not check the affected screens, so nothing here is proven.';
      }
    }
    if (verdict.key === 'approval') {
      return approvalLines(payload, split);
    }
    if (verdict.key === 'no-verdict') {
      // A run that ended without a verdict proved nothing, whatever the screen looks like. The exit
      // code is already beside the verdict word, and the engine's reason is the one section below.
      return 'usabl finished without a verdict, so nothing on this screen is proven.';
    }
    if (verdict.key === 'idle') {
      // Checked before the not-matched branch on purpose. When the run had nothing to check, no
      // screen was scanned, so "this screen was not scanned" is true but tells the developer the
      // wrong thing: the reason is the change, not the screen.
      return 'Your change touched no screen usabl checks, so this run had nothing to check.';
    }
    if (split.gap) {
      // In scope, but not checked. The reason is the fact that matters, so it is quoted.
      return gapLine(split.gap);
    }
    if (!split.matched) {
      return verdict.key === 'verified'
        ? 'This screen was not part of the last scan, so that verdict does not cover it.'
        : unaffectedLine(payload, split);
    }
    if (verdict.key === 'verified') {
      return nonBlockingNotes(split);
    }
    // Blocking verdict from here down.
    if (split.hereBlocking.length > 0) {
      // A finding usabl could not decide blocks too, but it is not an accessibility barrier found,
      // so the sentence names each part in the gate's words and asks for the right next step.
      const parts = blockingSplitOf(split.hereBlocking);
      const found = parts.undecided === 0
        ? 'usabl found ' + countLabel(parts.found, 'accessibility barrier')
          + ' on this screen. Fix ' + (parts.found === 1 ? 'it' : 'them') + ' first.'
        : 'On this screen: ' + parts.text + '. '
          + (parts.found > 0
            ? 'Fix the accessibility barrier' + (parts.found === 1 ? '' : 's') + ' and review the '
              + (parts.undecided === 1 ? 'check' : 'checks') + ' first.'
            : 'Review ' + (parts.undecided === 1 ? 'it' : 'them') + ' first.');
      const notes = nonBlockingNotes(split);
      return notes.length > 0 ? [found].concat(notes) : found;
    }
    if (split.hereRecorded.length > 0 || split.hereAdvisory.length > 0) {
      // Findings are listed here, but not one of them is why the run is blocked. Calling them
      // barriers would send the developer to fix accepted debt, which is the thing the evidence
      // floor exists to stop, or to fix what a check not approved to block only suggests.
      const lead = split.elsewhereBlockingTotal > 0
        ? 'No accessibility barriers on this screen. Other screens have findings that block this run.'
        : 'No accessibility barriers on this screen, and usabl still reports ' + verdict.word.toLowerCase() + '.';
      return [lead].concat(nonBlockingNotes(split));
    }
    return split.elsewhereTotal > 0
      ? 'No findings on this screen, but other screens have findings and the gate is blocked.'
      : 'No findings on this screen, and usabl still reports ' + verdict.word.toLowerCase() + '.';
  }

  // The one sentence that says what the recorded findings on this screen are. Written wherever the
  // header names a list that holds them, so a reader never has to open the list to learn that the
  // things in it do not block.
  function recordedNote(split) {
    const one = split.hereRecorded.length === 1;
    return countLabel(split.hereRecorded.length, 'finding') + ' on this screen '
      + (one ? 'is' : 'are') + ' recorded already and ' + (one ? 'does' : 'do')
      + ' not block this run. ' + (one ? 'It is' : 'They are') + ' listed under '
      + RECORDED_HEADING + '.';
  }

  // The same sentence for the advisory findings on this screen. They were never recorded, so they
  // get their own sentence and their own heading, never the recorded one.
  function advisoryNote(split) {
    const one = split.hereAdvisory.length === 1;
    return countLabel(split.hereAdvisory.length, 'finding') + ' on this screen '
      + (one ? 'comes' : 'come') + ' from ' + ADVISORY_SOURCE + '. usabl does not block on '
      + (one ? 'it' : 'them') + '. ' + (one ? 'It is' : 'They are') + ' listed under '
      + ADVISORY_HEADING + '.';
  }

  // The sentences for the findings on this screen that do not block: recorded first, then advisory,
  // each only when there is one. Empty when there are none.
  function nonBlockingNotes(split) {
    const notes = [];
    if (split.hereRecorded.length > 0) {
      notes.push(recordedNote(split));
    }
    if (split.hereAdvisory.length > 0) {
      notes.push(advisoryNote(split));
    }
    return notes;
  }

  // The badge's count of findings that do not block: recorded ones, then advisory ones, each named
  // only when there is one.
  function nonBlockingCounts(recorded, advisory) {
    const parts = [];
    if (recorded > 0) {
      parts.push(countLabel(recorded, 'recorded finding'));
    }
    if (advisory > 0) {
      parts.push(countLabel(advisory, 'advisory finding'));
    }
    return parts.join(', ');
  }

  // What the collapsed badge says.
  //
  // The global verdict dominates. A clean current screen never earns the clear tick while the run
  // as a whole is blocked, because the badge is the only thing a developer sees until they open the
  // panel, and a green badge over a regression is the false green this product exists to stop.
  // The local count is still shown, because it is the number they can act on where they stand.
  function badgeView(payload, error, scanning, split) {
    const verdict = verdictFor(payload, error, scanning);
    if (scanning) {
      return { key: 'scanning', symbol: '…', count: null, label: 'usabl: scanning. Open inspector.' };
    }
    if (error) {
      return { key: 'error', symbol: '!', count: null, label: 'usabl: could not load a result. Open inspector.' };
    }
    if (!payload || !payload.loaded) {
      return { key: 'pending', symbol: '○', count: null, label: PENDING_LABEL };
    }

    const word = verdict.word.toLowerCase();
    if (split.ambiguous) {
      return { key: verdict.key, symbol: '?', count: null, label: 'usabl: ' + word + '. usabl cannot identify this screen. Open inspector.' };
    }
    if (!isSettledClean(verdict.key)) {
      if (split.matched && split.hereBlocking.length > 0) {
        return {
          key: verdict.key,
          symbol: '✕',
          count: split.hereBlocking.length,
          label: 'usabl: ' + word + ', ' + countLabel(split.hereBlocking.length, 'issue')
            + ' on this screen. Open inspector.',
        };
      }
      // Findings are listed on this screen, but none of them is why the run is blocked. The count
      // is left off the badge on purpose: a number beside the blocked glyph reads as work waiting,
      // and this is not work waiting. The label says both facts instead.
      if (split.matched && !split.gap && (split.hereRecorded.length > 0 || split.hereAdvisory.length > 0)) {
        return {
          key: verdict.key,
          symbol: '!',
          count: null,
          label: 'usabl: ' + word + ' elsewhere. No accessibility barriers on this screen, '
            + nonBlockingCounts(split.hereRecorded.length, split.hereAdvisory.length) + '. Open inspector.',
        };
      }
      if (split.matched && split.gap) {
        // In scope but not checked. "No issues on this screen" would read as clean.
        return {
          key: verdict.key,
          symbol: '!',
          count: null,
          label: 'usabl: ' + word + '. usabl could not check this screen. Open inspector.',
        };
      }
      if (split.matched) {
        return {
          key: verdict.key,
          symbol: '!',
          count: null,
          label: 'usabl: ' + word + ' elsewhere, no issues on this screen. Open inspector.',
        };
      }
      return {
        key: verdict.key,
        symbol: '!',
        count: null,
        label: 'usabl: ' + word + '. This screen was not scanned. Open inspector.',
      };
    }

    // Settled clean from here down: verified, or a run that genuinely had nothing to check.
    if (!split.matched) {
      return {
        key: 'unscanned',
        symbol: '?',
        count: null,
        label: 'usabl: ' + word + ', but this screen was not scanned. Open inspector.',
      };
    }
    if (split.here.length > 0) {
      // Verified with carried, waived, or already-fixed findings on this screen. They are listed, so
      // the count has to appear, but calling them issues would contradict the verdict beside them.
      // Advisory findings are counted under their own name, never as recorded.
      return {
        key: 'clear',
        symbol: '✓',
        count: split.here.length,
        label: 'usabl: ' + word + ', '
          + nonBlockingCounts(split.here.length - split.hereAdvisory.length, split.hereAdvisory.length)
          + ' on this screen, none blocking. Open inspector.',
      };
    }
    return {
      key: 'clear',
      symbol: '✓',
      count: null,
      label: 'usabl: ' + word + ', no issues on this screen. Open inspector.',
    };
  }

  const OVERLAY_STYLE = \`
      :host {
        --ink: #101827;
        --ink-surface: #172033;
        --paper: #f7f5ef;
        --white: #ffffff;
        --cobalt: #2457e6;
        --cobalt-light: #dfe7ff;
        --cobalt-ink: #173d9f;
        --green: #177a4a;
        --green-light: #e6f4ed;
        --green-ink: #0f5a36;
        --red: #c9363e;
        --red-light: #fbeaec;
        --red-ink: #9f252d;
        --amber: #a95f00;
        --amber-light: #fff1d7;
        --amber-ink: #754200;
        --violet-light: #f0eafa;
        --violet-ink: #54388c;
        --slate: #596579;
        --graphite: #344054;
        --rule: #cbd2de;
        --mute: #e8ebf0;
        --mute-ink: #3d485a;
        --on-dark: #dce3ef;
      }

      *, *::before, *::after {
        box-sizing: border-box;
      }

      button {
        font: inherit;
      }

      /* Room for the focus ring when a control scrolls into view. The ring reaches 5px past it. */
      button, a, h3 {
        scroll-margin: 8px;
      }

      h2, h3, h4, h5, h6, p, dl, dd, ul {
        margin: 0;
      }

      /* A finding's heading is there for the outline. The button in it carries the look. */
      h5 {
        font: inherit;
      }

      /* The host is click-through so the collapsed badge never blocks the app underneath it. Only
         the badge itself and the open panel take pointer events. */
      .shell {
        color-scheme: light;
        font-family: system-ui, "Segoe UI", Arial, sans-serif;
        font-size: medium;
        line-height: 1.5;
        text-rendering: optimizeLegibility;
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 8px;
        max-height: calc(100vh - 24px);
        color: var(--ink);
        pointer-events: none;
      }

      .badge,
      .panel {
        pointer-events: auto;
      }

      .badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        min-width: 44px;
        min-height: 44px;
        padding: 0 14px;
        border: 1px solid var(--ink);
        border-radius: 999px;
        background: var(--ink);
        color: var(--white);
        font-size: 0.9375em;
        font-weight: 700;
        cursor: pointer;
        box-shadow: 0 4px 10px rgba(16, 24, 39, 0.28);
        transition: background-color 160ms ease-out, transform 160ms ease-out;
      }

      .badge:hover {
        background: var(--ink-surface);
      }

      .badge:active {
        transform: translateY(1px);
      }

      .badge[hidden] {
        display: none;
      }

      .badge-word {
        font-weight: 700;
        letter-spacing: 0.01em;
        line-height: 1;
      }

      .badge-symbol {
        font-size: calc(17em / 15);
        line-height: 1;
      }

      .badge[data-state="clear"] .badge-symbol {
        color: #7ee2b0;
      }

      .badge[data-state="regression"] .badge-symbol,
      .badge[data-state="no-verdict"] .badge-symbol,
      .badge[data-state="error"] .badge-symbol {
        color: #ff9ba2;
      }

      .badge[data-state="not-covered"] .badge-symbol,
      .badge[data-state="unscanned"] .badge-symbol,
      .badge[data-state="approval"] .badge-symbol {
        color: #ffd18a;
      }

      /* The badge gets louder when the run has something a developer must act on: a solid fill
         instead of the calm dark pill. Colour only reinforces the wordmark and glyph, which still
         carry the meaning on their own, so this adds no colour-only signal. Clean, idle, pending,
         scanning, and unscanned stay calm. */
      .badge[data-state="regression"],
      .badge[data-state="no-verdict"],
      .badge[data-state="error"] {
        background: var(--red);
        border-color: var(--red);
      }

      .badge[data-state="regression"]:hover,
      .badge[data-state="no-verdict"]:hover,
      .badge[data-state="error"]:hover {
        background: #ad2c33;
      }

      .badge[data-state="approval"],
      .badge[data-state="not-covered"] {
        background: var(--amber);
        border-color: var(--amber);
      }

      .badge[data-state="approval"]:hover,
      .badge[data-state="not-covered"]:hover {
        background: #8c4f00;
      }

      /* On a filled badge the glyph joins the white wordmark; the tinted glyph colours above are for
         the dark pill only. */
      .badge[data-state="regression"] .badge-symbol,
      .badge[data-state="no-verdict"] .badge-symbol,
      .badge[data-state="error"] .badge-symbol,
      .badge[data-state="approval"] .badge-symbol,
      .badge[data-state="not-covered"] .badge-symbol {
        color: var(--white);
      }

      .panel {
        display: flex;
        flex-direction: column;
        width: 100%;
        max-height: calc(100vh - 24px);
        overflow: hidden;
        border: 1px solid var(--ink-surface);
        border-radius: 12px;
        background: var(--paper);
        color: var(--ink);
        box-shadow: 0 6px 18px rgba(16, 24, 39, 0.24);
      }

      .panel[hidden] {
        display: none;
      }

      .panel:focus-visible,
      .badge:focus-visible,
      .icon-button:focus-visible,
      .finding-button:focus-visible,
      .detail-action:focus-visible,
      h2:focus-visible,
      h3:focus-visible,
      .elsewhere-link:focus-visible,
      .editor-link:focus-visible {
        outline: 3px solid var(--cobalt);
        outline-offset: 2px;
      }

      h2:focus-visible,
      .icon-button:focus-visible {
        outline-color: var(--white);
      }

      /* Paint the bottom of the ring above the detail that follows the heading. */
      .finding-button:focus-visible {
        position: relative;
      }

      .panel-body:focus-visible {
        outline: 3px solid var(--cobalt);
        outline-offset: -3px;
      }

      /* The badge sits on the host app's content, which can be any colour, so a single-colour ring
         can land at 1:1 against it and disappear. Two rings, white inside dark, keeps one of the two
         edges visible against light and dark alike. */
      .badge:focus-visible {
        outline: 3px solid var(--white);
        outline-offset: 0;
        box-shadow: 0 0 0 6px var(--ink), 0 0 0 8px var(--white);
      }

      .visually-hidden {
        position: absolute;
        width: 1px;
        height: 1px;
        margin: -1px;
        padding: 0;
        border: 0;
        overflow: hidden;
        white-space: nowrap;
        clip: rect(0 0 0 0);
        clip-path: inset(50%);
      }

      .tamper-notice {
        border-top: 0;
        border-bottom: 3px solid var(--amber);
        background: var(--amber-light);
      }

      .tamper-notice h3 {
        color: var(--amber-ink);
      }

      .more-note {
        margin-top: 10px;
        color: var(--slate);
        font-size: 0.75em;
      }

      .more-button {
        margin-top: 8px;
      }

      .more-button[hidden] {
        display: none;
      }

      .elsewhere-nolink {
        color: var(--amber-ink);
        font-size: 0.75em;
        font-weight: 650;
      }

      .panel-header {
        flex: 0 0 auto;
        padding: 14px 16px 15px;
        background: var(--ink);
        color: var(--white);
      }

      /* The title and the controls sit side by side while both fit. In a narrow window, and at 400
         percent zoom, the controls go under the title and wrap, so none of them is cut off. */
      .panel-bar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }

      h2 {
        flex: 1 1 7em;
        font-size: 0.9375em;
        font-weight: 760;
        letter-spacing: -0.01em;
        line-height: 1.3;
      }

      .panel-controls {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
      }

      /* 44px on every control. WCAG 2.2 AA asks for 24px; this is deliberately larger so the panel
         is comfortable on a touch screen and on a trackpad. */
      .icon-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 44px;
        min-height: 44px;
        padding: 0 10px;
        border: 1px solid #3d4a61;
        border-radius: 8px;
        background: var(--ink-surface);
        color: var(--white);
        font-size: 0.8125em;
        font-weight: 700;
        cursor: pointer;
      }

      .icon-button:hover {
        background: #22304a;
      }

      .icon-button[aria-pressed="true"] {
        border-color: var(--white);
        background: var(--white);
        color: var(--ink);
      }

      @media (forced-colors: active) {
        .panel-header {
          --on-dark: CanvasText;
          --white: CanvasText;
          --ink: Canvas;
        }

        .icon-button {
          color: ButtonText;
          background: ButtonFace;
        }

        .icon-button[aria-pressed="true"] {
          forced-color-adjust: none;
          background: Highlight;
          color: HighlightText;
          border-color: ButtonText;
          outline-color: ButtonText;
        }
      }

      .banner {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        margin-top: 12px;
      }

      .banner-verdict {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        min-height: 28px;
        padding: 3px 11px;
        border-radius: 999px;
        font-size: 0.875em;
        font-weight: 760;
        letter-spacing: -0.01em;
        white-space: nowrap;
      }

      .banner[data-state="verified"] .banner-verdict { background: var(--green-light); color: var(--green-ink); }
      .banner[data-state="regression"] .banner-verdict,
      .banner[data-state="no-verdict"] .banner-verdict,
      .banner[data-state="error"] .banner-verdict { background: var(--red-light); color: var(--red-ink); }
      .banner[data-state="pending"] .banner-verdict { background: var(--mute); color: var(--mute-ink); }
      .banner[data-state="not-covered"] .banner-verdict { background: var(--amber-light); color: var(--amber-ink); }
      .banner[data-state="approval"] .banner-verdict { background: var(--violet-light); color: var(--violet-ink); }
      .banner[data-state="scanning"] .banner-verdict { background: var(--cobalt-light); color: var(--cobalt-ink); }
      .banner[data-state="idle"] .banner-verdict { background: var(--mute); color: var(--mute-ink); }

      .banner-exit {
        color: var(--on-dark);
        font-size: 0.75em;
        font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
      }

      .banner-note {
        margin-top: 9px;
        max-width: 66ch;
        color: var(--on-dark);
        font-size: 0.8125em;
        overflow-wrap: anywhere;
        text-wrap: pretty;
      }

      .screen-line {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: 4px 10px;
        margin-top: 11px;
        padding-top: 10px;
        border-top: 1px solid #2b3549;
      }

      .screen-label {
        color: var(--white);
        font-size: 0.8125em;
        font-weight: 700;
      }

      .screen-path {
        color: var(--on-dark);
        font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
        font-size: 0.75em;
        overflow-wrap: anywhere;
      }

      .screen-counts {
        margin-left: auto;
        color: var(--on-dark);
        font-size: 0.75em;
      }

      .panel-body {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
      }

      .locate-status {
        padding: 10px 16px;
        border-bottom: 1px solid var(--rule);
        background: var(--cobalt-light);
        color: var(--ink);
        font-size: 0.8125em;
        line-height: 1.4;
        overflow-wrap: anywhere;
      }

      .locate-status:empty {
        display: none;
      }

      .manual-guide {
        display: inline-flex;
        align-items: center;
        min-height: 44px;
        color: inherit;
      }
      .section {
        padding: 14px 16px;
        border-top: 1px solid var(--rule);
      }

      .section:first-child {
        border-top: 0;
      }

      .section-heading {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        justify-content: space-between;
        gap: 0 12px;
        margin-bottom: 10px;
      }

      h3 {
        font-size: 0.9375em;
        line-height: 1.35;
      }

      h4, h6 {
        color: var(--slate);
        font-size: 0.75em;
        font-weight: 700;
        letter-spacing: 0.02em;
        text-transform: uppercase;
      }

      .section-count {
        color: var(--slate);
        font-size: 0.75em;
      }

      /* One group of rows: a heading that names what the rows are, an optional line under it, then
         the rows. The two groups are told apart by their headings and by the words in them, never
         by a colour or by their order alone. The spacing only keeps them from running together. */
      .finding-group + .finding-group {
        margin-top: 14px;
      }

      .group-heading {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        justify-content: space-between;
        gap: 0 12px;
        margin-bottom: 6px;
      }

      .group-note {
        margin-bottom: 8px;
        color: var(--graphite);
        font-size: 0.75em;
        line-height: 1.45;
      }

      /* The list scrolls inside its own bounded box, so a screen with forty findings never pushes
         the coverage footer off the bottom of the window. No hard cap on how many rows exist. The
         padding is room for a row's focus ring, which this box would cut off, and the margin takes
         it back so the rows stay in line with the text around them. */
      .finding-scroll {
        max-height: 46vh;
        margin: -8px;
        padding: 8px;
        overflow-y: auto;
      }

      .finding-list {
        display: grid;
        gap: 6px;
        padding: 0;
        list-style: none;
      }

      .finding-item {
        display: grid;
      }

      /* Two plain lines of text per entry. No pill, no severity colour, no control: nothing here
         is a finding and nothing here is actionable in the panel, so it reads as a note. */
      .headroom-item {
        display: grid;
        gap: 2px;
        padding: 8px 11px;
        border: 1px solid var(--rule);
        border-radius: 7px;
        font-size: 0.75em;
        line-height: 1.45;
      }

      .finding-button {
        display: flex;
        align-items: flex-start;
        gap: 9px;
        width: 100%;
        min-height: 44px;
        padding: 10px 11px;
        border: 1px solid var(--rule);
        border-radius: 8px;
        background: var(--white);
        color: var(--ink);
        text-align: left;
        cursor: pointer;
        transition: border-color 140ms ease-out, background-color 140ms ease-out;
      }

      .finding-button:hover {
        border-color: var(--cobalt);
        background: #f6f8ff;
      }

      .finding-button[aria-expanded="true"] {
        border-color: var(--cobalt);
        border-bottom-left-radius: 0;
        border-bottom-right-radius: 0;
        background: #f6f8ff;
      }

      .severity-dot {
        flex: 0 0 auto;
        width: 10px;
        height: 10px;
        margin-top: 5px;
        border-radius: 999px;
        background: var(--slate);
      }

      .finding-button[data-severity="critical"] .severity-dot { background: #8f2027; }
      .finding-button[data-severity="serious"] .severity-dot { background: var(--red); }
      .finding-button[data-severity="moderate"] .severity-dot { background: var(--amber); }
      .finding-button[data-severity="minor"] .severity-dot { background: var(--slate); }

      .finding-state {
        display: flex;
        flex-wrap: wrap;
        gap: 0 8px;
        margin-top: 1px;
      }

      .severity-word {
        color: var(--graphite);
        font-size: 0.75em;
        font-weight: 760;
        letter-spacing: 0.01em;
        text-transform: uppercase;
      }

      .finding-title-wrap {
        flex: 1 1 auto;
        min-width: 0;
      }

      .finding-confidence,
      .finding-review {
        display: block;
        color: var(--graphite);
        font-size: 0.75em;
        font-weight: 650;
      }

      /* The whole title shows, on as many lines as it needs. It is short, and a cut one could leave
         out the problem. */
      .finding-name {
        display: block;
        font-size: 0.875em;
        font-weight: 650;
        line-height: 1.4;
        overflow-wrap: anywhere;
        text-wrap: pretty;
      }

      .finding-detail {
        display: grid;
        gap: 10px;
        padding: 12px 12px 13px;
        border: 1px solid var(--cobalt);
        border-top: 0;
        border-bottom-left-radius: 8px;
        border-bottom-right-radius: 8px;
        background: var(--white);
      }

      .finding-detail[hidden] {
        display: none;
      }

      .detail-block p {
        margin-top: 3px;
        color: var(--graphite);
        font-size: 0.8125em;
        line-height: 1.45;
        overflow-wrap: anywhere;
        text-wrap: pretty;
      }

      .detail-review ul {
        padding-inline-start: 1.25rem;
      }

      .detail-review li + li {
        margin-top: 12px;
      }

      .detail-selector {
        display: block;
        margin-top: 3px;
        color: var(--ink);
        font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
        font-size: 0.75em;
        overflow-wrap: anywhere;
      }

      .detail-meta {
        color: var(--slate);
        font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
        font-size: 0.6875em;
        overflow-wrap: anywhere;
      }

      .detail-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
      }

      .detail-action {
        display: inline-flex;
        align-items: center;
        min-height: 44px;
        padding: 0 13px;
        border: 1px solid var(--cobalt);
        border-radius: 8px;
        background: var(--white);
        color: #1745bd;
        font-size: 0.8125em;
        font-weight: 700;
        cursor: pointer;
        white-space: nowrap;
      }

      .detail-action:hover {
        background: var(--cobalt-light);
      }

      .editor-link {
        display: inline-flex;
        align-items: center;
        min-height: 44px;
        color: #1745bd;
        font-size: 0.8125em;
        font-weight: 700;
        text-decoration: underline;
      }

      .elsewhere-lead {
        margin-bottom: 10px;
        color: var(--graphite);
        font-size: 0.8125em;
        line-height: 1.45;
        text-wrap: pretty;
      }

      .elsewhere-list {
        display: grid;
        gap: 6px;
        padding: 0;
        list-style: none;
      }

      .elsewhere-item {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 6px 12px;
        padding: 9px 11px;
        border: 1px solid var(--rule);
        border-radius: 8px;
        background: var(--white);
      }

      .elsewhere-info {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: 4px 8px;
        min-width: 0;
      }

      .elsewhere-name {
        font-size: 0.875em;
        font-weight: 680;
        overflow-wrap: anywhere;
      }

      /* Neutral, because this counts barriers and recorded debt together. Only the blocking chip
         beside it carries the alarm, and it says the number in words as well. The advisory chip is
         neutral too: usabl never blocks on those findings. */
      .elsewhere-count,
      .elsewhere-advisory {
        display: inline-flex;
        padding: 1px 7px;
        border-radius: 999px;
        background: var(--mute);
        color: var(--mute-ink);
        font-size: 0.6875em;
        font-weight: 700;
      }

      .elsewhere-blocking {
        display: inline-flex;
        padding: 1px 7px;
        border-radius: 999px;
        background: var(--mute);
        color: var(--mute-ink);
        font-size: 0.6875em;
        font-weight: 700;
      }

      .elsewhere-blocking[data-blocking="yes"] {
        background: var(--red-light);
        color: var(--red-ink);
      }

      .elsewhere-worst {
        color: var(--slate);
        font-size: 0.6875em;
        font-weight: 650;
        text-transform: uppercase;
      }

      .elsewhere-path {
        width: 100%;
        color: var(--slate);
        font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
        font-size: 0.6875em;
        overflow-wrap: anywhere;
      }

      .elsewhere-link {
        display: inline-flex;
        align-items: center;
        min-height: 44px;
        padding: 0 13px;
        border: 1px solid var(--cobalt);
        border-radius: 8px;
        background: var(--white);
        color: #1745bd;
        font-size: 0.8125em;
        font-weight: 700;
        text-decoration: none;
        white-space: nowrap;
      }

      .elsewhere-link:hover {
        background: var(--cobalt-light);
        text-decoration: underline;
      }

      .coverage-footer {
        background: #f1efe8;
      }

      .coverage-list,
      .receipt-grid {
        display: grid;
        grid-template-columns: minmax(110px, 0.8fr) minmax(0, 1.2fr);
        gap: 8px 12px;
        font-size: 0.8125em;
      }

      dt {
        color: var(--slate);
        font-weight: 650;
      }

      dd {
        min-width: 0;
        overflow-wrap: anywhere;
      }

      .screen-list,
      .path-list,
      .gap-list {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
        padding: 0;
        list-style: none;
      }

      .screen-token,
      .path-token {
        display: inline-flex;
        padding: 2px 7px;
        border-radius: 999px;
        background: var(--cobalt-light);
        color: var(--cobalt-ink);
        font-size: 0.75em;
        font-weight: 650;
      }

      /* Tokens are 12 parts to the grid text's 13. */
      :is(.coverage-list, .receipt-grid) :is(.screen-token, .path-token) {
        font-size: calc(12em / 13);
      }

      .path-token {
        background: var(--mute);
        color: var(--mute-ink);
      }

      .gap-list {
        display: grid;
        gap: 6px;
      }

      .gap-item {
        padding: 7px 9px;
        border: 1px solid #e0b46b;
        border-radius: 8px;
        background: var(--amber-light);
        color: #603700;
        overflow-wrap: anywhere;
      }

      .empty {
        color: var(--slate);
        font-size: 0.8125em;
      }

      .receipt {
        background: var(--green-light);
      }

      .receipt h3 {
        color: var(--green-ink);
      }

      .receipt-grid {
        margin-top: 10px;
      }

      .notice {
        color: var(--graphite);
        font-size: 0.8125em;
        line-height: 1.45;
        text-wrap: pretty;
      }

      .loading-line {
        height: 10px;
        margin-top: 8px;
        border-radius: 4px;
        background: #dce1e9;
      }

      .loading-line:nth-child(3) {
        width: 72%;
      }

      @media (max-width: 520px) {
        .panel-header,
        .section,
        .locate-status {
          padding-left: 13px;
          padding-right: 13px;
        }

        .coverage-list,
        .receipt-grid {
          grid-template-columns: 1fr;
          gap: 3px;
        }

        dd + dt {
          margin-top: 7px;
        }
      }

      /* A narrow or a low window, which is also what zoom makes. The header can take most of the
         height, so the panel scrolls as one piece instead of leaving a slit for the results. */
      @media (max-width: 520px), (max-height: 520px) {
        .panel {
          overflow: hidden auto;
          overscroll-behavior: contain;
        }

        .panel-body {
          flex: none;
          overflow: visible;
        }

        .finding-scroll {
          max-height: none;
          overflow: visible;
        }

        .icon-button {
          padding: 0 8px;
        }
      }

      @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after {
          scroll-behavior: auto !important;
          transition-duration: 0.01ms !important;
        }
      }
    \`;

  function ensureInspector() {
    // The reference we created, never a lookup by id. A page that pre-creates an element with our
    // id can no longer take the overlay's place, and a page that rips our node out of the document
    // gets a fresh one rather than a silent, invisible inspector.
    if (state.host && state.host.isConnected && state.host.shadowRoot) {
      return state.host;
    }

    const host = document.createElement('aside');
    host.id = HOST_ID;
    host.lang = 'en';
    host.dir = 'ltr';
    host.setAttribute(HOST_ATTRIBUTE, '');
    host.setAttribute('aria-label', 'usabl development tools');
    host.style.setProperty('all', 'initial', 'important');
    host.style.setProperty('direction', 'ltr', 'important');
    host.style.setProperty('position', 'fixed', 'important');
    // The corner insets are set by applyDock once the shadow root exists, so the badge and panel dock
    // to the persisted corner and can be moved later.
    host.style.setProperty('width', 'auto', 'important');
    host.style.setProperty('max-height', 'calc(100vh - 24px)', 'important');
    host.style.setProperty('display', 'block', 'important');
    host.style.setProperty('z-index', '2147483647', 'important');
    // Click-through by default so the collapsed badge cannot swallow a click meant for the app.
    // The badge and the open panel opt back in through the shadow stylesheet.
    host.style.setProperty('pointer-events', 'none', 'important');

    // An open shadow root on purpose. A closed root would not stop a page that runs before us from
    // hooking Element.prototype.attachShadow, so it buys no real protection, and it would hide the
    // overlay's own interface from axe-core and from every automated accessibility check. For an
    // accessibility tool, being unable to prove its own interface is accessible is the worse trade.
    let shadow;
    try {
      shadow = host.attachShadow({ mode: 'open' });
    } catch (attachError) {
      // Fail loudly. An inspector that silently renders nothing hides findings from a developer who
      // has every reason to believe the screen is clean.
      nativeConsoleError(
        'usabl inspector could not attach its shadow root, so the in-page inspector is not showing. '
          + 'Findings are still reported by usabl check and by the gate. Cause: '
          + (attachError && attachError.message ? attachError.message : String(attachError)),
      );
      return null;
    }
    const style = document.createElement('style');
    style.textContent = OVERLAY_STYLE;

    const shell = make('div', 'shell');

    const badge = make('button', 'badge');
    badge.type = 'button';
    badge.setAttribute('aria-controls', PANEL_ID);
    badge.setAttribute('aria-expanded', 'false');
    badge.setAttribute('aria-label', PENDING_LABEL);
    badge.addEventListener('click', () => setOpen(host, true, true));

    const panel = make('section', 'panel');
    panel.id = PANEL_ID;
    panel.setAttribute('aria-labelledby', TITLE_ID);
    panel.tabIndex = -1;
    panel.hidden = true;

    // The header and the body are refilled on every render. The status region is created once and
    // never replaced: a live region that is removed and recreated is not reliably announced, and
    // this one is how a screen reader user learns whether a locate succeeded.
    const header = make('header', 'panel-header');
    const liveStatus = make('p', 'locate-status');
    liveStatus.setAttribute('role', 'status');
    liveStatus.setAttribute('aria-live', 'polite');
    const body = make('div', 'panel-body');

    // A visually hidden live region for the verdict and the count after Show more. A reader
    // following a fix hears when the banner changes from regression to verified.
    // A redraw repeats neither an unchanged verdict nor a count.
    //
    // It lives on the shell, OUTSIDE the panel, on purpose. The panel is hidden while the overlay is
    // collapsed, and a live region inside a hidden subtree is not in the accessibility tree, so its
    // updates are never announced. Collapsed is the normal state during a fix loop, so a verdict
    // going from regression to verified while collapsed must still be announced. Keeping the region
    // on the always-present shell is what lets that happen.
    const verdictStatus = make('p', 'visually-hidden');
    verdictStatus.setAttribute('role', 'status');
    verdictStatus.setAttribute('aria-live', 'polite');

    panel.appendChild(header);
    panel.appendChild(liveStatus);
    panel.appendChild(body);
    state.liveStatus = liveStatus;
    state.verdictStatus = verdictStatus;

    shadow.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && state.open) {
        event.stopPropagation();
        event.preventDefault();
        setOpen(host, false, true);
      }
    });

    shell.appendChild(badge);
    shell.appendChild(panel);
    // Outside the panel so it keeps announcing while the panel is hidden and the overlay is collapsed.
    shell.appendChild(verdictStatus);
    shadow.appendChild(style);
    shadow.appendChild(shell);
    document.body.appendChild(host);
    state.host = host;

    state.open = storedValue(OPEN_STORAGE_KEY) === '1';
    state.wide = storedValue(WIDE_STORAGE_KEY) === '1';
    state.dock = normalizeDock(storedValue(DOCK_STORAGE_KEY));
    applyDock(host);
    return host;
  }

  // Opening and closing only flips visibility, so the panel content the user was reading is still
  // there when they come back. Closing collapses the open row and drops the highlight, which keeps
  // the rule that a highlighted element always has an expanded row explaining it.
  function setOpen(host, open, viaUser) {
    state.open = open;
    storeValue(OPEN_STORAGE_KEY, open ? '1' : '0');
    if (!open) {
      state.expandedKey = null;
      releaseFocusReturn();
      applyRowState();
      clearLocateStatus();
    }
    syncOpen(host, viaUser);
  }

  function setWide(host, wide) {
    state.wide = wide;
    storeValue(WIDE_STORAGE_KEY, wide ? '1' : '0');
    const toggle = host.shadowRoot.querySelector('.width-toggle');
    if (toggle) {
      toggle.setAttribute('aria-pressed', String(wide));
    }
    syncOpen(host, false);
  }

  function syncOpen(host, moveFocus) {
    const shadow = host.shadowRoot;
    const badge = shadow.querySelector('.badge');
    const panel = shadow.querySelector('.panel');
    badge.hidden = state.open;
    badge.setAttribute('aria-expanded', String(state.open));
    panel.hidden = !state.open;
    host.style.setProperty(
      'width',
      state.open ? (state.wide ? WIDE_WIDTH : COMPACT_WIDTH) : 'auto',
      'important',
    );
    if (!state.open) {
      clearHighlight();
    }
    if (!moveFocus) {
      return;
    }
    // The control the user just pressed is now hidden, so focus has to be placed deliberately or it
    // falls to the document and a keyboard user loses their position.
    if (state.open) {
      panel.focus();
    } else {
      badge.focus();
    }
  }

  function prefersReducedMotion() {
    return typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function normalizeDock(value) {
    return DOCK_CORNERS.indexOf(value) === -1 ? DEFAULT_DOCK : value;
  }

  // Pin the host to one corner. Only the two edges the corner touches get an inset; the opposite
  // edges are cleared to auto so the panel is never stretched across the viewport.
  function applyDock(host) {
    const dock = normalizeDock(state.dock);
    const top = dock === 'top-left' || dock === 'top-right';
    const left = dock === 'top-left' || dock === 'bottom-left';
    host.style.setProperty('top', top ? DOCK_INSET : 'auto', 'important');
    host.style.setProperty('bottom', top ? 'auto' : DOCK_INSET, 'important');
    host.style.setProperty('left', left ? DOCK_INSET : 'auto', 'important');
    host.style.setProperty('right', left ? 'auto' : DOCK_INSET, 'important');
    // The shell stacks the badge and panel to the docked edge, so the badge sits at the same corner
    // as the panel and the panel does not jump when it opens.
    const shell = host.shadowRoot && host.shadowRoot.querySelector('.shell');
    if (shell) {
      shell.style.alignItems = left ? 'flex-start' : 'flex-end';
    }
  }

  // Move the panel to a corner, persist it, and update the dock control's label. Repositioning is
  // instant. There is no slide, which is also what prefers-reduced-motion requires, so nothing here
  // animates in either motion setting.
  function setDock(host, dock) {
    state.dock = normalizeDock(dock);
    storeValue(DOCK_STORAGE_KEY, state.dock);
    applyDock(host);
    const control = host.shadowRoot && host.shadowRoot.querySelector('.dock-toggle');
    if (control) {
      control.setAttribute('aria-label', 'Move panel. Now at ' + DOCK_LABELS[state.dock] + '.');
    }
  }

  // The panel's current viewport rectangle, or null when it is not open. Used by auto-dodge to tell
  // whether the panel is covering the element the user asked to see.
  function panelRect(host) {
    const panel = host.shadowRoot && host.shadowRoot.querySelector('.panel');
    if (!panel || panel.hidden) {
      return null;
    }
    return panel.getBoundingClientRect();
  }

  function rectsOverlap(a, b) {
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }

  // The rectangle the panel would occupy docked at a corner, using the panel's real size and the
  // real inset from the viewport edges. The inset is part of the geometry: a candidate drawn flush
  // to the edge is 12px off from where the panel really lands, and for a target that crosses that
  // 12px band the flush rectangle reads clear while the real one still overlaps.
  function dockedRect(corner, width, height) {
    const inset = DOCK_INSET_PX;
    const top = corner === 'top-left' || corner === 'top-right';
    const left = corner === 'top-left' || corner === 'bottom-left';
    const x = left ? inset : window.innerWidth - inset - width;
    const y = top ? inset : window.innerHeight - inset - height;
    return { left: x, right: x + width, top: y, bottom: y + height };
  }

  // If the panel is covering the target, move it to the corner farthest from the target that does
  // not overlap it. Called after the target has been scrolled into view, so the rectangles are the
  // ones the user is actually looking at.
  //
  // Returns 'clear' when the panel was not in the way, 'moved' when it moved, and 'blocked' when
  // every corner would still overlap, for example a target that spans the viewport. In that case
  // the dock is left where it is rather than moved somewhere no better, and the caller says so.
  function dodgePanelAwayFrom(host, target) {
    const panel = panelRect(host);
    if (panel === null) {
      return 'clear';
    }
    const targetRect = target.getBoundingClientRect();
    if (!rectsOverlap(panel, targetRect)) {
      return 'clear';
    }
    const width = panel.width;
    const height = panel.height;
    const targetCenter = {
      x: (targetRect.left + targetRect.right) / 2,
      y: (targetRect.top + targetRect.bottom) / 2,
    };
    let best = null;
    let bestDistance = -1;
    for (const corner of DOCK_CORNERS) {
      const candidate = dockedRect(corner, width, height);
      if (rectsOverlap(candidate, targetRect)) {
        continue;
      }
      // Distance from the target's centre to the panel's inner corner, the point of the panel that
      // sits closest to the middle of the screen.
      const left = corner === 'top-left' || corner === 'bottom-left';
      const top = corner === 'top-left' || corner === 'top-right';
      const dx = (left ? candidate.right : candidate.left) - targetCenter.x;
      const dy = (top ? candidate.bottom : candidate.top) - targetCenter.y;
      const distance = dx * dx + dy * dy;
      if (distance > bestDistance) {
        bestDistance = distance;
        best = corner;
      }
    }
    if (best === null) {
      return 'blocked';
    }
    if (best !== state.dock) {
      setDock(host, best);
    }
    return 'moved';
  }

  // Run a callback once a smooth scroll toward the target has finished, so the geometry it reads is
  // the geometry the user ends up looking at. A fixed number of animation frames is not enough: a
  // long smooth scroll is still moving after two frames, the panel is judged clear against a
  // position the target has not reached, and the target ends up under it with no warning.
  //
  // scrollend is used where the browser fires it. Because a target already in view scrolls nothing
  // and fires no scrollend, and because not every browser fires it, the wait also ends when no
  // scroll event has arrived within a few frames, or when the target's rectangle has held still for
  // a few frames after scrolling, and in any case after about one second.
  function afterScrollSettles(target, callback) {
    let done = false;
    let sawScroll = false;
    let frames = 0;
    let stableFrames = 0;
    let lastRect = '';
    const startedAt = Date.now();
    const onScroll = () => {
      sawScroll = true;
    };
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('scrollend', finish, true);
      callback();
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('scrollend', finish, true);
    const tick = () => {
      if (done) {
        return;
      }
      frames += 1;
      const rect = target.getBoundingClientRect();
      const key = rect.left + ',' + rect.top + ',' + rect.width + ',' + rect.height;
      stableFrames = key === lastRect ? stableFrames + 1 : 0;
      lastRect = key;
      if (!sawScroll && frames >= 4) {
        // Nothing scrolled, so the geometry was final from the start.
        finish();
        return;
      }
      if (sawScroll && stableFrames >= 3) {
        finish();
        return;
      }
      if (Date.now() - startedAt >= 1000) {
        finish();
        return;
      }
      window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  }

  const DODGE_BLOCKED_TEXT =
    'The panel covers part of it and no corner is clear. Collapse the panel or use Move to see it.';

  // Put back exactly the element we borrowed a tabindex from, with exactly the value it had.
  //
  // The previous version queried the whole document for a marker attribute and stripped tabindex
  // from everything it found. That mutates page-owned elements that happen to carry the marker, and
  // it misses an element that detached and reattached, leaving a stray tabindex behind. Ownership is
  // a reference we hold, never a selector we run.
  //
  // While the element has focus it keeps the tabindex until focus leaves. Without it the element
  // cannot hold focus, so the user would be dropped to the document.
  function releaseBorrowedTabindex() {
    const borrowed = state.borrowedTabindex;
    state.borrowedTabindex = null;
    if (!borrowed) {
      return;
    }
    if (holdsFocus(borrowed.node)) {
      borrowed.node.addEventListener('blur', () => giveBackTabindex(borrowed), { once: true });
      return;
    }
    giveBackTabindex(borrowed);
  }

  function giveBackTabindex(borrowed) {
    try {
      if (borrowed.previous === null) {
        borrowed.node.removeAttribute('tabindex');
      } else {
        borrowed.node.setAttribute('tabindex', borrowed.previous);
      }
    } catch (_error) {
      // The node may be gone or frozen. Nothing more we can honestly do about its attributes.
    }
  }

  // Take down whatever return-to-panel shortcut is currently armed. Safe to call when nothing is
  // armed. Every path that moves focus, drops the highlight, or closes the panel calls this, so the
  // Escape shortcut never outlives the single visit it was set up for.
  function releaseFocusReturn() {
    const teardown = state.focusReturn;
    state.focusReturn = null;
    if (typeof teardown === 'function') {
      teardown();
    }
  }

  // Arm the return-to-panel shortcut. While focus sits on the flagged element, Escape sends it back
  // to the action that moved it, "Move focus to it" in the finding's row, and is kept away from the app
  // underneath, so an app that also closes on Escape does not fire. The listener lives on the element
  // itself, so a keydown reaches it only while it has focus: Tabbing off it makes Escape mean whatever
  // the page says, and Shift+Tabbing back onto it makes the shortcut work again, with no re-arming on
  // our part. It is torn down only when focus moves to another finding, the row closes, or the panel
  // closes, which is what releaseFocusReturn is called for on each of those paths.
  //
  // It holds the key of the row and not the button, because a save rebuilds every row while the user
  // is on the element, and a button from before the save can no longer take focus.
  function armFocusReturn(target, key) {
    releaseFocusReturn();
    const onKeydown = (event) => {
      if (event.key !== 'Escape') {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      releaseFocusReturn();
      const returned = focusRowAction(key);
      releaseBorrowedTabindex();
      if (returned) {
        setLocateStatus('Keyboard focus returned to the usabl panel.');
      }
    };
    target.addEventListener('keydown', onKeydown, true);
    state.focusReturn = () => {
      target.removeEventListener('keydown', onKeydown, true);
    };
  }

  // Put focus on the action that moved it to the page, or on its row, or on the panel, whichever is
  // first to take it. False when none does.
  function focusRowAction(key) {
    const root = state.host && state.host.shadowRoot;
    if (!root) {
      return false;
    }
    const row = rowByKey(key);
    const places = row ? [row.focusButton, row.button] : [];
    for (const place of places.concat(root.querySelector('.panel'))) {
      if (place) {
        place.focus();
        if (root.activeElement === place) {
          return true;
        }
      }
    }
    return false;
  }

  function removeMarker() {
    if (typeof state.highlightCleanup === 'function') {
      state.highlightCleanup();
      state.highlightCleanup = null;
    }
    state.highlightKey = null;
    state.highlightTarget = null;
    state.placeHighlight = null;
    if (state.marker) {
      state.marker.remove();
      state.marker = null;
    }
  }

  function clearHighlight() {
    removeMarker();
    releaseBorrowedTabindex();
    releaseFocusReturn();
    syncHighlightToggle();
  }

  // After a redraw, put the outline on the element the finding names now. The page may have rendered
  // that element again, or moved it, or removed it. This never scrolls the page and says nothing
  // unless the element is gone, because a save is not a request to go anywhere.
  function keepHighlight() {
    const key = state.highlightKey;
    if (key !== null) {
      const row = rowByKey(key);
      const target = row ? resolveTarget(row.finding) : null;
      if (target === null) {
        clearHighlight();
        if (row) {
          reportMissingElement(row);
        }
      } else if (target === state.highlightTarget) {
        state.placeHighlight();
      } else {
        removeMarker();
        drawMarker(target, key);
      }
    }
    syncHighlightToggle();
  }

  function setLocateStatus(text, arrival = false) {
    state.locateStatusVersion += 1;
    state.showingArrival = arrival;
    if (state.liveStatus) {
      state.liveStatus.replaceChildren(document.createTextNode(text));
    }
  }

  function clearLocateStatus() {
    state.locateStatusVersion += 1;
    state.showingArrival = false;
    if (state.liveStatus) {
      state.liveStatus.replaceChildren();
    }
  }

  // Look up the flagged element on the live page. Not found covers: a selector the browser rejects,
  // an element that has since been removed, the overlay's own host, anything inside it, and any
  // ANCESTOR of it. The ancestor case is the one that bit us: a selector such as
  // "body:has(#__usabl-overlay)" matched body itself, so locating put a borrowed tabindex on body
  // and scrolled the whole document. An element that contains the inspector is never the element a
  // finding is about.
  function resolveTarget(finding) {
    const path = displayText(finding.elementPath).trim();
    let target = null;
    try {
      target = path ? document.querySelector(path) : null;
    } catch (_error) {
      target = null;
    }
    const inspector = state.host;
    if (
      !target
      || target === inspector
      || (inspector && (inspector.contains(target) || target.contains(inspector)))
    ) {
      return null;
    }
    return target;
  }

  // Honest status: the finding was true at scan time and the DOM has changed since. We never claim a
  // locate worked. The open row shows the selector, so a developer can see exactly what was flagged.
  function reportMissingElement(row) {
    setLocateStatus(sentenceStart(elementLabel(row)) + ' was flagged here at the last scan. It is not on the page right now.');
  }

  // The element in words, for a message that is read aloud: its recorded name, or the words the
  // title of its row starts with. Never the selector, which nobody can follow by ear.
  function elementLabel(row) {
    const name = displayText(row.finding.elementName).trim();
    return name.length > MAX_STATUS_NAME_CHARS ? prefix(name, MAX_STATUS_NAME_CHARS) + '…' : name || row.element;
  }

  // Scroll to the flagged element and outline it. This never moves focus. A developer who activates
  // a row with the keyboard stays in the list; "Move focus to it" is the explicit way to leave it.
  function highlightFinding(row) {
    clearHighlight();
    const key = row.key;
    const target = resolveTarget(row.finding);
    if (target === null) {
      reportMissingElement(row);
      return false;
    }

    const reducedMotion = prefersReducedMotion();
    target.scrollIntoView({
      behavior: reducedMotion ? 'auto' : 'smooth',
      block: 'center',
      inline: 'nearest',
    });
    // Once the target is in view, get the panel out of its way if it is covering it. With reduced
    // motion the scroll is instant, so the rect is final now and the dodge runs at once. With a smooth
    // scroll the rect settles a frame or two later, so the dodge waits for the next frame.
    const highlightedText = 'Highlighted ' + elementLabel(row) + ' on the page.';
    const dodgeNow = reducedMotion || typeof window.requestAnimationFrame !== 'function';
    const dodgeOutcome = state.host && dodgeNow ? dodgePanelAwayFrom(state.host, target) : 'clear';

    drawMarker(target, key);
    syncHighlightToggle();
    setLocateStatus(dodgeOutcome === 'blocked' ? highlightedText + ' ' + DODGE_BLOCKED_TEXT : highlightedText);

    if (state.host && !dodgeNow) {
      const statusVersion = state.locateStatusVersion;
      afterScrollSettles(target, () => {
        // Only dodge and rewrite the highlight status while it is still the active status.
        // Moving focus or pressing Escape replaces the status before a smooth scroll settles,
        // so a late highlight callback must never overwrite it.
        if (state.host && state.highlightKey === key && state.locateStatusVersion === statusVersion) {
          if (dodgePanelAwayFrom(state.host, target) === 'blocked') {
            setLocateStatus(highlightedText + ' ' + DODGE_BLOCKED_TEXT);
          }
        }
      });
    }
    return true;
  }

  // Draw the outline over one element and keep it there while the page scrolls or changes size.
  function drawMarker(target, key) {
    const marker = document.createElement('div');
    marker.id = HIGHLIGHT_ID;
    marker.setAttribute(HIGHLIGHT_ATTRIBUTE, '');
    marker.setAttribute('aria-hidden', 'true');
    marker.style.cssText = [
      'position:fixed',
      'z-index:2147483646',
      'pointer-events:none',
      'box-sizing:border-box',
      'border:4px solid #c9363e',
      'border-radius:6px',
      'outline:2px solid #ffffff',
      'outline-offset:1px',
    ].join(';');

    const label = document.createElement('span');
    label.textContent = 'Accessibility problem';
    label.style.cssText = [
      'position:absolute',
      'left:-4px',
      'bottom:calc(100% + 6px)',
      'padding:5px 8px',
      'border-radius:4px',
      'background:#c9363e',
      'color:#ffffff',
      'font:700 13px/1.25 system-ui,Segoe UI,Arial,sans-serif',
      'white-space:nowrap',
    ].join(';');
    marker.appendChild(label);
    document.body.appendChild(marker);
    state.marker = marker;

    const position = () => {
      const rect = target.getBoundingClientRect();
      marker.style.left = Math.max(2, rect.left - 4) + 'px';
      marker.style.top = Math.max(2, rect.top - 4) + 'px';
      marker.style.width = Math.max(8, rect.width + 8) + 'px';
      marker.style.height = Math.max(8, rect.height + 8) + 'px';
      label.style.bottom = rect.top < 42 ? 'auto' : 'calc(100% + 6px)';
      label.style.top = rect.top < 42 ? 'calc(100% + 6px)' : 'auto';
    };
    position();

    window.addEventListener('scroll', position, true);
    window.addEventListener('resize', position);
    // No timeout. The highlight stays until the row is closed, another row is opened, the panel is
    // closed, or the route changes. A mark that vanishes on its own is a mark you have to chase.
    state.highlightCleanup = () => {
      window.removeEventListener('scroll', position, true);
      window.removeEventListener('resize', position);
    };
    state.highlightKey = key;
    state.highlightTarget = target;
    state.placeHighlight = position;
  }

  // Whether the element holds keyboard focus now. Its own root reports the focused element, which
  // is the element itself when focus went into a shadow root it hosts. A node that left the page
  // holds nothing.
  function holdsFocus(target) {
    if (!target.isConnected) {
      return false;
    }
    const root = target.getRootNode();
    return Boolean(root) && root.activeElement === target;
  }

  // The element that holds focus, followed into open shadow roots, so a move between two controls
  // inside the inspector or inside a page component counts as a move.
  function deepActiveElement() {
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  }

  // What to say when the flagged element does not hold focus, chosen by where focus is now. The
  // label is page text, so it only ever reaches the status as a text node. stayed means focus did
  // not move at all, so it never reached the element.
  function focusNotHeldText(label, stayed) {
    const active = document.activeElement;
    const inInspector = Boolean(state.host) && active === state.host;
    if (stayed) {
      return 'Keyboard focus did not move to ' + label + '. The page did not let it take focus, so it may be '
        + 'disabled, hidden, or replaced. '
        + (inInspector ? 'Keyboard focus is still in the usabl panel. ' : 'Keyboard focus is where it was. ')
        + 'Check the element on the page, then try again.';
    }
    if (inInspector) {
      return 'Keyboard focus is not on ' + label + '. The page did not let it keep focus, so it may have been '
        + 'removed, replaced, or hidden. Keyboard focus moved back to the usabl panel. '
        + 'Check what the page does when this element gets focus, then try again.';
    }
    if (active && active !== document.body) {
      return 'Keyboard focus did not stay on ' + label + '. The page moved it to another element as soon as '
        + 'it arrived. Check what the page does when this element gets focus, then try again.';
    }
    return 'Keyboard focus is not on ' + label + ', and no element holds it now. The page did not let it '
      + 'keep focus. Press Tab to move on, then check what the page does when this element gets focus.';
  }

  // The explicit opt in. This moves real keyboard and assistive-technology focus onto the flagged
  // element so a screen reader user hears what the finding is about.
  function focusFinding(row) {
    const returnTo = row.focusButton;
    const target = resolveTarget(row.finding);
    if (target === null) {
      reportMissingElement(row);
      return;
    }
    // A prior visit may still have Escape armed on a different element. Take it down before we move
    // focus, so only the element focus is about to land on carries the return shortcut.
    releaseFocusReturn();
    // Bring the element into view first, then get the panel out of its way, so a sighted keyboard
    // user can see the element the focus landed on and it is not left behind the panel. Focus itself
    // uses preventScroll because the scrollIntoView above already placed the element.
    const focusReducedMotion = prefersReducedMotion();
    target.scrollIntoView({
      behavior: focusReducedMotion ? 'auto' : 'smooth',
      block: 'center',
      inline: 'nearest',
    });
    // With reduced motion the scroll is instant and the geometry is final now. With a smooth scroll
    // it is not, so the dodge waits for the scroll to settle and rewrites the status once if the
    // panel still cannot get out of the way.
    const dodgeNow = focusReducedMotion || typeof window.requestAnimationFrame !== 'function';
    const dodgeOutcome = state.host && dodgeNow ? dodgePanelAwayFrom(state.host, target) : 'clear';
    const movedText =
      'Keyboard focus moved to ' + elementLabel(row)
      + '. Press Escape to return to the usabl panel.';
    if (state.host && !dodgeNow) {
      afterScrollSettles(target, () => {
        // This runs after the smooth scroll settles, which can be after the user has already pressed
        // Escape to return to the panel. Only re-assert the dodge status while focus is still on the
        // element; otherwise this late write would clobber "Keyboard focus returned to the usabl panel."
        // A save in between can also have taken the shortcut away, and the text promises it.
        if (document.activeElement !== target || !state.focusReturn) {
          return;
        }
        if (state.host && dodgePanelAwayFrom(state.host, target) === 'blocked') {
          setLocateStatus(movedText + ' ' + DODGE_BLOCKED_TEXT);
        }
      });
    }
    let focusBefore = null;
    try {
      // An element that is not already in the tab order (tabIndex < 0: a non-focusable node, or one
      // the page parked at -1) gets a temporary tabindex of 0 rather than -1. Both let us focus it by
      // script, but only 0 puts it into the sequential tab order, so a keyboard user who Tabs away can
      // Shift+Tab back onto it and press Escape to return here. A borrowed -1 would be a dead end: the
      // browser skips it on Tab, the element never regains focus, and the Escape shortcut never fires.
      // An element that is already focusable and tabbable is left exactly as it is. We record the exact
      // node and the exact value it had, and put that back later, rather than marking it and sweeping
      // the document afterwards.
      if (target.tabIndex < 0) {
        releaseBorrowedTabindex();
        const previous = target.hasAttribute('tabindex') ? target.getAttribute('tabindex') : null;
        state.borrowedTabindex = { node: target, previous };
        target.setAttribute('tabindex', '0');
      }
      focusBefore = deepActiveElement();
      target.focus({ preventScroll: true });
    } catch (_error) {
      releaseBorrowedTabindex();
      setLocateStatus('Could not move focus to ' + elementLabel(row) + '.');
      return;
    }
    // A browser ignores a focus request it will not honor and throws no error. A disabled control,
    // a hidden element, and a shadow host with nothing inside that can take focus all do this, and
    // a page can also swap the node out or move focus on from a focus handler. So check where focus
    // went before saying it moved or arming Escape.
    if (!holdsFocus(target)) {
      releaseBorrowedTabindex();
      const host = state.host;
      // The browser ignored the request outright, so focus never moved. It stays where it was, in the
      // panel or, when a browser did not focus the pressed action, in the page.
      if (deepActiveElement() === focusBefore) {
        setLocateStatus(focusNotHeldText(elementLabel(row), true));
        return;
      }
      const onDocument = () => !document.activeElement || document.activeElement === document.body;
      // Focus fell to the document because the node left mid focus or dropped it. Put it back on the
      // action the user pressed. A route change from the page's focus handler can rebuild the panel
      // and take that action away too, so the panel itself comes next, while it is shown. Focus the
      // page moved to an element of its own stays where the page put it.
      if (onDocument() && returnTo && returnTo.isConnected) {
        try {
          returnTo.focus();
        } catch (_error) {
          // The panel is tried next, and the status below says where focus is.
        }
      }
      if (onDocument() && host && host.isConnected && state.open && host.shadowRoot) {
        const panel = host.shadowRoot.querySelector('.panel');
        if (panel && !panel.hidden) {
          try {
            panel.focus();
          } catch (_error) {
            // The status below says where focus is.
          }
        }
      }
      setLocateStatus(focusNotHeldText(elementLabel(row), false));
      return;
    }
    // Focus landed, so wire Escape to send it back to the button that moved it. Only after a real
    // focus, never on the failure paths above.
    armFocusReturn(target, row.key);
    setLocateStatus(dodgeOutcome === 'blocked' ? movedText + ' ' + DODGE_BLOCKED_TEXT : movedText);
  }

  function applyRowState() {
    for (const row of state.rows) {
      const open = row.key === state.expandedKey;
      if (open) {
        fillDetail(row);
      }
      row.button.setAttribute('aria-expanded', String(open));
      row.detail.hidden = !open;
    }
  }

  function rowByKey(key) {
    for (const row of state.rows) {
      if (row.key === key) {
        return row;
      }
    }
    return null;
  }

  // The one detail action whose label depends on live state. Highlighting is a toggle: when the
  // open row's element is already outlined the action becomes "Unhighlight", otherwise "Highlight
  // it". Both functions that move state.highlightKey call this, so every path (expand, close,
  // screen switch, the button itself) keeps the visible label honest.
  function syncHighlightToggle() {
    if (state.expandedKey == null) {
      return;
    }
    const row = rowByKey(state.expandedKey);
    if (!row || !row.highlightButton) {
      return;
    }
    row.highlightButton.textContent =
      state.highlightKey === row.key ? 'Unhighlight' : 'Highlight it';
  }

  // One activation does three things at once: it locates the element on the page, it opens this
  // row's detail, and it closes whichever row was open before. Activating the open row again closes
  // it and takes the highlight away with it, so an outlined element always has an open row.
  function activateRow(key) {
    if (state.expandedKey === key) {
      state.expandedKey = null;
      clearHighlight();
      clearLocateStatus();
      applyRowState();
      return;
    }
    state.expandedKey = key;
    applyRowState();
    const row = rowByKey(key);
    if (row) {
      highlightFinding(row);
      // The row that closed may have been above this one, which moves this one up and out of the
      // list box. Show as much of the open row as fits, then make sure its title is in view.
      row.item.scrollIntoView({ block: 'nearest' });
      row.button.scrollIntoView({ block: 'nearest' });
    }
  }

  function editorDeepLink(workspaceRoot, source) {
    if (!source || !source.file || source.tier !== 'renderer') {
      return null;
    }
    const line = source.line || 1;
    const relative = String(source.file).replace(/^\\//, '');
    const absolute = workspaceRoot
      ? String(workspaceRoot).replace(/\\/$/, '') + '/' + relative
      : relative;
    return 'vscode://file/' + absolute + ':' + line + ':1';
  }

  function appendDetailBlock(parent, heading, text) {
    const value = boundedText(text, MAX_PROSE_CHARS).trim();
    if (!value) {
      return;
    }
    const block = make('div', 'detail-block');
    block.appendChild(make('h6', '', heading));
    block.appendChild(make('p', '', value));
    parent.appendChild(block);
  }

  // The checks at this finding's identity that usabl could not decide, each with its own element.
  // No count in the panel includes them.
  function reviewChecksOf(finding) {
    return Array.isArray(finding.needsReview) ? finding.needsReview : [];
  }

  function reviewCountOf(finding) {
    const total = finding.needsReviewCount;
    const shown = reviewChecksOf(finding).length;
    return Number.isSafeInteger(total) && total >= shown ? total : shown;
  }

  function appendNeedsReview(detail, finding) {
    const checks = reviewChecksOf(finding).slice(0, MAX_REVIEW_CHECKS);
    if (checks.length === 0) return;
    const block = make('div', 'detail-block detail-review');
    block.appendChild(make('h6', '', 'Also needs a person to review'));
    const list = make('ul');
    const byWords = new Map();
    for (const check of checks) {
      const reason = boundedText(check.whatUserExperiences, MAX_PROSE_CHARS);
      const fix = boundedText(check.fix, MAX_PROSE_CHARS).trim() || ${JSON.stringify(NO_FIX_RECORDED)};
      const key = JSON.stringify([reason, fix]);
      if (!byWords.has(key)) {
        const item = make('li');
        if (reason) item.appendChild(make('p', '', reason));
        item.appendChild(make('p', '', fix));
        list.appendChild(item);
        byWords.set(key, item);
      }
      byWords.get(key).appendChild(make('code', 'detail-selector', boundedText(check.elementPath, MAX_SELECTOR_CHARS)));
    }
    block.appendChild(list);
    const hidden = reviewCountOf(finding) - checks.length;
    if (hidden > 0) {
      block.appendChild(make('p', '', String(hidden) + ' more not shown. usabl check --json lists every one.'));
    }
    detail.appendChild(block);
  }

  // Built on first expand, not on render.
  //
  // Every row used to build its whole detail body up front, so a screen with a few thousand findings
  // paid for thousands of paragraphs and buttons that nobody had asked to see. At most one row is
  // open at a time, so at most one detail body needs to exist.
  function fillDetail(row) {
    if (row.filled) {
      return;
    }
    row.filled = true;
    const finding = row.finding;
    const detail = row.detail;

    // The title is a few words. The full text is here, unless the title already is that text.
    const experience = displayText(finding.whatUserExperiences).trim();
    if (experience !== row.problem) {
      appendDetailBlock(detail, 'What a user experiences', experience);
    }
    appendDetailBlock(detail, 'Why this matters', finding.why);
    // The fix is kept for a recorded finding, because a developer may choose to pay the debt down,
    // and it is not phrased as an instruction, because nothing here is asking them to. An advisory
    // finding was never confirmed, so its fix is offered as a possible one.
    appendDetailBlock(
      detail,
      row.blocking ? 'How to fix it' : row.advisory ? 'A possible fix' : 'How to fix it when you choose to',
      finding.fix,
    );

    // A check can leave out the name of an element that has one. So with no recorded name this shows
    // the words the title starts with, and never says that the name is missing.
    const elementBlock = make('div', 'detail-block');
    elementBlock.appendChild(make('h6', '', 'Element'));
    elementBlock.appendChild(
      make('p', '', boundedText(finding.elementName, MAX_SELECTOR_CHARS).trim() || sentenceStart(row.element)),
    );
    const selector = boundedText(finding.displayPath ?? finding.elementPath, MAX_SELECTOR_CHARS);
    if (selector) {
      elementBlock.appendChild(make('code', 'detail-selector', selector));
    }
    detail.appendChild(elementBlock);
    appendNeedsReview(detail, finding);

    detail.appendChild(
      make('p', 'detail-meta', finding.rule + ' · ' + finding.layer + ' · ' + finding.severity),
    );

    const actions = make('div', 'detail-actions');
    const showAgain = make('button', 'detail-action', 'Highlight it');
    showAgain.type = 'button';
    showAgain.addEventListener('click', () => {
      if (state.highlightKey === row.key) {
        clearHighlight();
        setLocateStatus('Highlight removed.');
      } else {
        highlightFinding(row);
      }
    });
    row.highlightButton = showAgain;
    actions.appendChild(showAgain);

    const focusButton = make('button', 'detail-action', 'Move focus to it');
    focusButton.type = 'button';
    focusButton.addEventListener('click', () => focusFinding(row));
    row.focusButton = focusButton;
    actions.appendChild(focusButton);

    const editorHref = editorDeepLink(row.workspaceRoot, finding.appSource);
    if (editorHref) {
      const openEditor = make('a', 'editor-link', 'Open in editor');
      openEditor.href = editorHref;
      openEditor.target = '_blank';
      openEditor.rel = 'noopener noreferrer';
      actions.appendChild(openEditor);
    }
    detail.appendChild(actions);
  }

  function sentenceStart(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function renderFindingRow(entry, index, workspaceRoot, total) {
    const finding = entry.finding;
    const rowId = PANEL_ID + '-row-' + index;
    const detailId = PANEL_ID + '-detail-' + index;

    const item = make('li', 'finding-item');
    // The list is built a page at a time, so a screen reader is told where each row sits in the
    // whole list rather than in the part that happens to be built.
    item.setAttribute('aria-setsize', String(total));
    item.setAttribute('aria-posinset', String(index + 1));

    // A real button, so Enter and Space work with no key handling of our own, and the browser
    // reports the expanded state through aria-expanded to the detail it controls.
    const button = make('button', 'finding-button');
    button.type = 'button';
    button.id = rowId;
    button.dataset.severity = severityKey(finding.severity);
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', detailId);

    const dot = make('span', 'severity-dot');
    dot.setAttribute('aria-hidden', 'true');
    button.appendChild(dot);
    // The name of the button is its text: the element, the problem, then the severity. The element
    // comes first because it is what tells one row from the next.
    const titleWrap = make('span', 'finding-title-wrap');
    const name = make('span', 'finding-name');
    name.appendChild(make('span', 'finding-element', sentenceStart(entry.element)));
    name.appendChild(document.createTextNode(': '));
    name.appendChild(make('span', 'finding-title', entry.problem));
    titleWrap.appendChild(name);
    // The severity WORD is on every row, so severity is never carried by the colour of the dot alone.
    const stateLine = make('span', 'finding-state');
    stateLine.appendChild(make('span', 'severity-word', severityWord(finding.severity)));
    // A blocking finding usabl could not decide names its state on the row, so a reader can tell
    // it from an accessibility barrier found without opening it. Text, never colour alone.
    if (entry.blocking && finding.confidence === 'unverified') {
      stateLine.appendChild(make('span', 'finding-confidence', 'Check undecided, needs a person to review'));
    }
    // A failing finding can carry checks usabl could not decide. The row says so, so a reader knows
    // of them without opening it.
    const reviewCount = reviewCountOf(finding);
    if (reviewCount > 0) {
      stateLine.appendChild(make('span', 'finding-review', 'Also here: ' + formatBlockingSplit(0, reviewCount)));
    }
    titleWrap.appendChild(stateLine);
    button.appendChild(titleWrap);
    // A heading one level under its group, so a screen reader user can move from finding to finding.
    const heading = make('h5');
    heading.appendChild(button);

    const detail = make('div', 'finding-detail');
    detail.id = detailId;
    detail.hidden = true;

    button.addEventListener('click', () => activateRow(entry.key));

    item.appendChild(heading);
    item.appendChild(detail);
    return {
      item,
      button,
      detail,
      key: entry.key,
      element: entry.element,
      problem: entry.problem,
      finding,
      blocking: entry.blocking,
      advisory: entry.advisory,
      workspaceRoot,
      filled: false,
    };
  }

  // One group of rows under a heading that says what the rows are: work, or debt already recorded.
  //
  // The heading is a real heading element, and the count beside it is text. Nothing about the
  // difference between the two groups is carried by colour or by position alone.
  function renderFindingGroup(title, countText, note) {
    const group = make('div', 'finding-group');
    const heading = make('div', 'group-heading');
    heading.appendChild(make('h4', '', title));
    heading.appendChild(make('span', 'section-count', countText));
    group.appendChild(heading);
    if (note) {
      group.appendChild(make('p', 'group-note', note));
    }
    const list = make('ul', 'finding-list');
    group.appendChild(list);
    return { group, list };
  }

  /**
   * The floor entries this run counted fewer barriers at than the floor records.
   *
   * Text only. Nothing here is a finding, nothing is a barrier, and nothing changes the verdict, so
   * it carries no severity, no status pill and no colour: the heading and the sentences are the
   * whole meaning, which is the same rule every other group on this panel follows.
   *
   * Every entry is listed, not only the current screen's, because each line names its own screen
   * and because the floor is one file an operator re-arms in one command. That also matches the
   * terminal, which prints the same three lines and the same per-entry counts.
   *
   * Absent, not empty, on an older projection that never carried the field: nothing is rendered
   * rather than a heading over an empty list claiming the floor is level.
   */
  function renderFloorHeadroom(payload) {
    if (!Object.hasOwn(payload, 'floorHeadroom')) {
      return null;
    }
    const entries = Array.isArray(payload.floorHeadroom) ? payload.floorHeadroom : [];
    if (entries.length === 0) {
      return null;
    }
    const group = make('div', 'finding-group');
    const heading = make('div', 'group-heading');
    heading.appendChild(make('h4', '', HEADROOM_HEADING));
    heading.appendChild(make('span', 'section-count', entries.length === 1 ? '1 entry' : entries.length + ' entries'));
    group.appendChild(heading);
    for (const note of HEADROOM_NOTE) {
      group.appendChild(make('p', 'group-note', note));
    }
    const list = make('ul', 'finding-list');
    for (const entry of entries) {
      const item = make('li', 'headroom-item');
      item.appendChild(make('span', '', String(entry.screenId) + ' - ' + String(entry.rule)));
      item.appendChild(
        make('span', '', 'floor records ' + String(entry.recorded) + ', this run saw ' + String(entry.observed)),
      );
      list.appendChild(item);
    }
    group.appendChild(list);
    return group;
  }

  /**
   * The floor entries saved with source markers, by screen and rule. They match nothing, so the
   * floor is ahead by all of them on every run, and pruning is not the step. Text only, like the
   * group above. The sentence comes in the payload. Absent in the payload renders nothing.
   */
  function renderFloorSourceMarked(payload) {
    const marked = payload.floorSourceMarked && payload.floorSourceMarked.headroom;
    if (!marked || !marked.count) {
      return null;
    }
    const entriesWord = (count) => (count === 1 ? '1 entry' : count + ' entries');
    const group = make('div', 'finding-group');
    const heading = make('div', 'group-heading');
    heading.appendChild(make('h4', '', 'Floor entries saved with source markers'));
    heading.appendChild(make('span', 'section-count', entriesWord(marked.count)));
    group.appendChild(heading);
    group.appendChild(make('p', 'group-note', String(marked.notice)));
    const list = make('ul', 'finding-list');
    for (const entry of marked.entries) {
      const item = make('li', 'headroom-item');
      item.appendChild(make('span', '', String(entry.screenId) + ' - ' + String(entry.rule)));
      item.appendChild(make('span', '', entriesWord(entry.entries)));
      list.appendChild(item);
    }
    group.appendChild(list);
    return group;
  }

  /**
   * The floored barriers this run did not see on a screen it cannot show rendered, one notice per
   * screen. Text only, like the floor headroom group, and for the same reasons: nothing here is a
   * finding, nothing blocks, and nothing changes the verdict. Every screen's notice is listed,
   * because each one names its screen. Absent or empty in the payload renders nothing.
   */
  function renderFloorUnconfirmed(payload) {
    const entries = Array.isArray(payload.floorUnconfirmed) ? payload.floorUnconfirmed : [];
    if (entries.length === 0) {
      return null;
    }
    const group = make('div', 'finding-group');
    const heading = make('div', 'group-heading');
    heading.appendChild(make('h4', '', UNCONFIRMED_HEADING));
    heading.appendChild(make('span', 'section-count', entries.length === 1 ? '1 screen' : entries.length + ' screens'));
    group.appendChild(heading);
    for (const entry of entries) {
      group.appendChild(make('p', 'group-note', String(entry.notice)));
    }
    return group;
  }

  // The groups about the floor file, in one order wherever they are shown.
  function appendFloorGroups(parent, payload) {
    for (const group of [renderFloorHeadroom(payload), renderFloorSourceMarked(payload), renderFloorUnconfirmed(payload)]) {
      if (group) {
        parent.appendChild(group);
      }
    }
  }

  // The current-screen section: every finding on this screen, one row each. This is where the
  // developer works, so nothing is grouped away and nothing is hidden behind a budget.
  //
  // Separate lists, never one. A barrier is a reason this run is not verified, and a recorded
  // finding is one the gate already accepted: carried floor debt, a waiver, something proved gone.
  // Listing them together under one heading that said "Issues" told a developer to go and fix debt
  // that blocks nothing, which is the opposite of what the evidence floor promises. The barriers
  // come first, always, so the work is never below the debt. An advisory finding is neither: it
  // comes from a check not approved to block a run, so it has a third list with its own heading
  // and note.
  function renderCurrentScreen(payload, split) {
    const section = make('section', 'section current-screen');
    const heading = make('div', 'section-heading');
    heading.appendChild(make('h3', '', 'Findings on this screen'));
    if (split.ambiguous) {
      section.appendChild(heading);
      section.appendChild(make('p', 'empty', 'This page matches more than one screen. Read the findings by screen below.'));
      return section;
    }

    if (split.gap) {
      // In scope but not checked. An empty list here must not read as a clean screen.
      section.appendChild(heading);
      section.appendChild(
        make(
          'p',
          'empty',
          'usabl could not check this screen: ' + gapReason(split.gap)
            + '. There is nothing to list. See the coverage gaps below.',
        ),
      );
      return section;
    }

    if (!split.matched) {
      section.appendChild(heading);
      const verdict = verdictFor(payload, false, false);
      section.appendChild(
        make(
          'p',
          'empty',
          verdict.key === 'not-covered' && (coverageFailed(payload) || undecidedBlockingCount(payload) === 0)
            ? 'usabl could not check the affected screens, so there is nothing to list.'
            : unaffectedBodyLine(),
        ),
      );
      return section;
    }

    heading.appendChild(make('span', 'section-count', countLabel(split.here.length, 'finding') + ' total'));
    section.appendChild(heading);
    const entries = keyedFindings(split.hereBlocking, split.hereRecorded, split.hereAdvisory);
    state.screenEntries = entries;

    // The floor notice is about the floor file, not about this screen, so it is rendered before the
    // early return below. Without that, the same Result showed the notice while a developer stood
    // on a screen with findings and hid it the moment they moved to a clean one, which made the
    // disclosure depend on where the reader happened to be standing.
    if (!split.here.length) {
      section.appendChild(make('p', 'empty', 'No accessibility findings on this screen.'));
      appendFloorGroups(section, payload);
      return section;
    }

    const scroll = make('div', 'finding-scroll');
    // Each group is built whenever it has findings, and its heading always carries the true count
    // for that group, whether or not the paging below has built its rows yet.
    let blockingList = null;
    let recordedList = null;
    let advisoryList = null;
    if (split.hereBlocking.length > 0) {
      const built = renderFindingGroup(BLOCKING_HEADING, blockingSplitOf(split.hereBlocking).text, '');
      blockingList = built.list;
      scroll.appendChild(built.group);
    }
    if (split.hereRecorded.length > 0) {
      const built = renderFindingGroup(
        RECORDED_HEADING,
        countLabel(split.hereRecorded.length, 'finding'),
        'usabl already recorded these. They do not block this run. Fix them when you choose to.',
      );
      recordedList = built.list;
      scroll.appendChild(built.group);
    }
    appendFloorGroups(scroll, payload);
    // The advisory group comes last, after the floor groups, so those stay beside the recorded
    // findings they are about. Its rows are also last in the list, so the order a screen reader
    // counts them in is the order they are shown in.
    if (split.hereAdvisory.length > 0) {
      const built = renderFindingGroup(ADVISORY_HEADING, countLabel(split.hereAdvisory.length, 'finding'), ADVISORY_NOTE);
      advisoryList = built.list;
      scroll.appendChild(built.group);
    }
    // Rows are built a page at a time.
    //
    // Not a scrolling window that recycles rows: recycling removes the row a keyboard user is
    // standing on, which drops their focus to the document, and it makes the list a screen reader
    // reads change under them. Appending on request never takes away a row somebody is using. The
    // heading above still names the true total, so bounding what is BUILT never changes what is
    // REPORTED.
    const remaining = make('p', 'more-note');
    const moreButton = make('button', 'detail-action more-button');
    moreButton.type = 'button';
    moreButton.dataset.place = 'show-more';

    const appendPage = () => {
      const start = state.rows.length;
      const end = Math.min(start + ROW_PAGE_SIZE, entries.length);
      for (let index = start; index < end; index += 1) {
        const entry = entries[index];
        const row = renderFindingRow(entry, index, payload.workspaceRoot, entries.length);
        state.rows.push(row);
        // Blocking entries come first in the list, so a page that spans the boundary fills the end
        // of the barrier list and then the start of the recorded one, in that order. Advisory
        // entries come after both.
        (entry.blocking ? blockingList : entry.advisory ? advisoryList : recordedList).appendChild(row.item);
      }
      const left = entries.length - state.rows.length;
      if (left <= 0) {
        moreButton.hidden = true;
        remaining.textContent = 'Showing all ' + countLabel(entries.length, 'finding') + '.';
        return;
      }
      moreButton.hidden = false;
      moreButton.textContent = 'Show ' + Math.min(ROW_PAGE_SIZE, left) + ' more';
      remaining.textContent =
        'Showing ' + state.rows.length + ' of ' + entries.length + ' findings on this screen.';
    };

    moreButton.addEventListener('click', () => {
      // The index where this page begins, captured before appendPage grows state.rows. The first row
      // of the new page lives here.
      const firstNewIndex = state.rows.length;
      appendPage();
      applyRowState();
      // The count already shows beside the button. Speak it only for a user request.
      state.verdictStatus.textContent = remaining.textContent;
      // Focus stays on the control the user pressed while more rows exist. When the last page lands
      // the control disappears, so focus moves to the FIRST row that was just added, not the last.
      // Focusing the last row would let a forward Tab skip past every row between the old end and it,
      // which is exactly the rows a keyboard user just asked to see.
      if (moreButton.hidden) {
        const firstNew = state.rows[firstNewIndex];
        if (firstNew) {
          firstNew.button.focus();
        }
      }
    });

    appendPage();
    state.showMoreRows = () => {
      if (moreButton.hidden) {
        return false;
      }
      appendPage();
      return true;
    };
    section.appendChild(scroll);
    if (entries.length > ROW_PAGE_SIZE) {
      section.appendChild(remaining);
      section.appendChild(moreButton);
    }
    return section;
  }

  // The lead sentence of the elsewhere guide depends on whether there is anything to do here first,
  // and on whether anything blocks at all.
  //
  // "Fix this screen first" on a screen with nothing to fix sent developers looking for findings
  // that did not exist, so a clean or unchecked screen points at the worst screen instead. On a
  // verified run it must not send them anywhere: nothing blocks, and the findings on the other
  // screens are debt the gate has already accepted. Telling a developer to go and work on a run
  // that holds nothing against them is the same defect one screen over.
  function elsewhereLead(payload, split) {
    if (split.ambiguous) return 'Findings are grouped by the screen labels recorded during the scan.';
    if (isSettledClean(verdictFor(payload, false, false).key)) {
      // Advisory findings were never recorded, so the sentence names them only as findings.
      return split.elsewhereAdvisoryTotal > 0
        ? 'These screens also have findings. None of them block this run.'
        : 'These screens also have findings usabl recorded. None of them block this run.';
    }
    if (split.hereBlocking.length > 0) {
      return 'Fix this screen first, then move on. These screens also have findings.';
    }
    if (!split.matched || split.gap) {
      return 'usabl did not check this screen. Start with the screen that has the worst findings.';
    }
    if (split.hereRecorded.length > 0 || split.hereAdvisory.length > 0) {
      return 'Nothing on this screen blocks this run. Start with the screen that has the worst findings.';
    }
    return 'Nothing was found on this screen. Start with the screen that has the worst findings.';
  }

  // The elsewhere guide: one entry per other scanned screen that has findings, worst screen first,
  // with a count and a real navigating link. It never lists the findings of other screens. The
  // intent is fix this screen, then go there, or go straight there when this screen has nothing.
  function renderElsewhere(payload, split) {
    if (!split.elsewhere.length) {
      return null;
    }
    const section = make('section', 'section elsewhere');
    const heading = make('div', 'section-heading');
    heading.appendChild(make('h3', '', split.ambiguous ? 'Findings by screen' : 'On other screens'));
    // "finding", not "issue": this count holds barriers and recorded debt together, and only the
    // per-screen rows below can say which is which.
    heading.appendChild(make('span', 'section-count', countLabel(split.elsewhereTotal, 'finding')));
    section.appendChild(heading);
    section.appendChild(make('p', 'elsewhere-lead', elsewhereLead(payload, split)));

    const list = make('ul', 'elsewhere-list');
    for (const entry of split.elsewhere) {
      const item = make('li', 'elsewhere-item');
      const info = make('div', 'elsewhere-info');
      info.appendChild(make('span', 'elsewhere-name', entry.screenId));
      info.appendChild(make('span', 'elsewhere-count', countLabel(entry.count, 'finding')));
      // How many of that screen's findings are work. A row that says only "3 findings" reads as
      // three things to fix even when the gate accepted all three, so the row says which it is.
      const blockingChip = make(
        'span',
        'elsewhere-blocking',
        entry.blockingCount > 0 ? entry.blockingCount + ' blocking' : 'none blocking',
      );
      // The colour repeats what the words already say. It never carries the meaning on its own.
      blockingChip.dataset.blocking = entry.blockingCount > 0 ? 'yes' : 'no';
      info.appendChild(blockingChip);
      // How many of that screen's findings are advisory, so none of them reads as recorded debt.
      if (entry.advisoryCount > 0) {
        info.appendChild(make('span', 'elsewhere-advisory', entry.advisoryCount + ' advisory'));
      }
      // Naming the worst severity explains the order of this list rather than leaving it a mystery.
      info.appendChild(make('span', 'elsewhere-worst', 'worst: ' + entry.worstSeverity));
      if (entry.path) {
        info.appendChild(make('span', 'elsewhere-path', entry.path));
      }
      item.appendChild(info);

      // A real anchor with an href set to the screen's pathname. Clicking navigates the browser,
      // which works for a full page load and, because it is a real in-page anchor, is also fine for
      // a single-page app that intercepts same-origin link clicks. A path that will not resolve to
      // this origin gets no link at all: the path is still shown as text, so the developer can go
      // there themselves, but the overlay never hands them an off-site link.
      const href = sameOriginHref(entry.path);
      if (href !== null) {
        const link = make('a', 'elsewhere-link', 'Go to this screen');
        link.href = href;
        // Every one of these links shows the same words, so the name adds the screen after them.
        link.setAttribute('aria-label', 'Go to this screen: ' + displayText(entry.screenId));
        link.dataset.place = 'screen:' + entry.screenId;
        link.addEventListener('click', (event) => {
          // With a modifier key the browser opens a new tab or window, and this page stays.
          if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
            // A listener on the page can still cancel this click after the link handles it.
            state.pendingLink = { path: href, at: Date.now(), event };
          }
        });
        item.appendChild(link);
      } else if (entry.path) {
        item.appendChild(
          make('span', 'elsewhere-nolink', 'No link: that path does not resolve to this site.'),
        );
      }
      list.appendChild(item);
    }
    section.appendChild(list);
    return section;
  }

  function appendTokenList(parent, values, className) {
    const list = make('ul', className === 'screen-token' ? 'screen-list' : 'path-list');
    if (!values.length) {
      list.appendChild(make('li', className, 'None'));
    } else {
      for (const value of values) {
        list.appendChild(make('li', className, value));
      }
    }
    parent.appendChild(list);
  }

  function appendDefinition(list, term, value) {
    list.appendChild(make('dt', '', term));
    const definition = make('dd');
    if (Array.isArray(value)) {
      appendTokenList(
        definition,
        value,
        term === 'Affected screens' || term === 'Additional screens' || term === 'Checked screens' ? 'screen-token' : 'path-token',
      );
    } else {
      definition.textContent = displayText(value);
    }
    list.appendChild(definition);
  }

  function renderCoverage(payload) {
    const section = make('footer', 'section coverage-footer');
    const heading = make('div', 'section-heading');
    heading.appendChild(make('h3', '', 'Coverage'));
    heading.appendChild(
      make('span', 'section-count', countLabel(payload.coverage.affected.length, 'screen') + ' affected'),
    );
    section.appendChild(heading);

    const list = make('dl', 'coverage-list');
    appendDefinition(list, 'Affected screens', payload.coverage.affected.map((screen) => screen.screenId));
    if (payload.coverage.additionalScreens && payload.coverage.additionalScreens.length > 0) {
      appendDefinition(list, 'Additional screens', payload.coverage.additionalScreens.map((screen) => screen.screenId));
    }
    appendDefinition(list, 'Unresolved files', payload.coverage.unresolvedFiles);
    list.appendChild(make('dt', '', 'Coverage gaps'));
    const gaps = make('dd');
    const gapList = make('ul', 'gap-list');
    if (!payload.coverage.gaps.length) {
      gapList.appendChild(make('li', 'path-token', 'None'));
    } else {
      for (const gap of payload.coverage.gaps) {
        gapList.appendChild(make('li', 'gap-item', gap.ref + ': ' + displayText(gap.reason)));
      }
    }
    gaps.appendChild(gapList);
    list.appendChild(gaps);
    // What a check disclosed it did not read, such as a region the keyboard walk could not read
    // that the team listed as a known limit. Not a gap, and it never changes the verdict, so the
    // heading says it does not block. Left out when there are no notes, or on an older projection.
    const notes = Array.isArray(payload.notes) ? payload.notes : [];
    if (notes.length > 0) {
      list.appendChild(make('dt', '', 'Disclosed, does not block'));
      const noteCell = make('dd');
      const noteList = make('ul', 'gap-list');
      for (const note of notes) {
        noteList.appendChild(make('li', 'gap-item', String(note.screenId) + ': ' + displayText(note.reason)));
      }
      noteCell.appendChild(noteList);
      list.appendChild(noteCell);
    }
    section.appendChild(list);
    return section;
  }

  function renderReceipt(receipt) {
    if (!receipt) {
      return null;
    }
    const section = make('section', 'section receipt');
    section.appendChild(make('h3', '', 'Run record'));
    const grid = make('dl', 'receipt-grid');
    appendDefinition(grid, 'Source tree', prefix(receipt.sourceTree, 8));
    appendDefinition(grid, 'Policy', prefix(receipt.policyHash, 8));
    appendDefinition(grid, 'Runner', receipt.runnerVersion);
    appendDefinition(grid, 'Checked screens', receipt.checkedScreens);
    appendDefinition(grid, 'Not covered', receipt.notCovered);
    appendDefinition(grid, 'Active waivers', String(receipt.activeWaivers));
    section.appendChild(grid);
    return section;
  }

  // The overdue debt policy blocks a run that touches a screen with overdue debt. Such a run can
  // have no finding that blocks, so the debt is listed here, right after the current screen's
  // findings, with what to do. Text only. Absent in the payload renders nothing.
  function renderOverdueDebt(overdue) {
    if (!overdue || !Array.isArray(overdue.lines) || overdue.lines.length === 0) {
      return null;
    }
    const section = make('section', 'section');
    section.appendChild(make('h3', '', OVERDUE_HEADING));
    const list = make('ul', 'finding-list');
    for (const line of overdue.lines) {
      list.appendChild(make('li', '', String(line)));
    }
    section.appendChild(list);
    section.appendChild(make('p', 'group-note', String(overdue.nextStep)));
    return section;
  }

  function renderGuardedPaths(paths) {
    if (!paths || !paths.length) {
      return null;
    }
    const section = make('section', 'section');
    section.appendChild(make('h3', '', 'Guarded paths awaiting review'));
    const list = make('div');
    appendTokenList(list, paths, 'path-token');
    section.appendChild(list);
    return section;
  }

  function renderFloorPaidDown(payload) {
    if (!payload.paidDownCount) {
      return null;
    }
    const marked = payload.floorSourceMarked && payload.floorSourceMarked.notObserved;
    const markedCount = marked ? marked.count : 0;
    const count = payload.paidDownCount - markedCount;
    const section = make('section', 'section');
    // Says what was counted, not why. Absence on a cleanly scanned screen is what a fixed barrier
    // looks like and equally what a table rendering no rows looks like, so the prune sentence is
    // offered as a condition. The terminal and the pull request comment carry the same wording.
    section.appendChild(make('h3', '', 'Floor entries not observed this run'));
    if (count > 0) {
      section.appendChild(
        make(
          'p',
          'notice',
          count + ' floor ' + (count === 1 ? 'entry' : 'entries')
            + ' recorded an accessibility barrier this run did not observe on a cleanly scanned screen.'
            + ' If they were fixed, run usabl floor prune to re-arm the floor.',
        ),
      );
    }
    // Entries saved with source markers match nothing, so they get their own sentence.
    if (markedCount > 0) {
      section.appendChild(make('p', 'notice', String(marked.notice)));
    }
    return section;
  }

  function renderHeader(host, payload, split) {
    const header = host.shadowRoot.querySelector('.panel-header');
    const verdict = verdictFor(payload, state.error, state.scanning);

    const bar = make('div', 'panel-bar');
    const title = make('h2', '', 'usabl accessibility inspector');
    title.id = TITLE_ID;
    bar.appendChild(title);

    const controls = make('div', 'panel-controls');

    // The user-driven way to re-read the published result. This is the path that replaced the
    // window-level refresh event: a control a developer presses, not something any script on the
    // page can fire. It re-reads what usabl published; it cannot make usabl decide anything.
    const recheck = make('button', 'icon-button recheck-button', 'Check again');
    recheck.type = 'button';
    recheck.disabled = state.scanning;
    recheck.addEventListener('click', () => {
      // requestRefresh renders the scanning state synchronously, which rebuilds the header and
      // replaces this very button. The rebuilt recheck button is disabled while a scan runs, so it
      // cannot hold focus, and leaving focus where it was drops it to the document. Move focus
      // deliberately to the panel, a stable region that is always present, so a keyboard user keeps
      // their place and the next Tab starts from a known point.
      //
      // fresh: the server re-runs the engine even though it holds a cached result. This is a real
      // check of the live application, so "Scanning" is true while it runs.
      requestRefresh({ fresh: true, scanning: true });
      const panel = host.shadowRoot.querySelector('.panel');
      if (panel && !panel.hidden) {
        panel.focus();
      }
    });
    controls.appendChild(recheck);

    const widthToggle = make('button', 'icon-button width-toggle', 'Wide');
    widthToggle.type = 'button';
    widthToggle.setAttribute('aria-pressed', String(state.wide));
    widthToggle.setAttribute('aria-label', 'Wide panel');
    widthToggle.addEventListener('click', () => setWide(host, !state.wide));
    controls.appendChild(widthToggle);

    // Move the panel to the next corner. The visible label is a word, so the control never depends on
    // an icon alone, and the accessible name states where the panel is now so a screen reader user
    // knows the result of pressing it.
    const dockToggle = make('button', 'icon-button dock-toggle', 'Move');
    dockToggle.type = 'button';
    dockToggle.setAttribute('aria-label', 'Move panel. Now at ' + DOCK_LABELS[normalizeDock(state.dock)] + '.');
    dockToggle.addEventListener('click', () => {
      const index = DOCK_CORNERS.indexOf(normalizeDock(state.dock));
      const next = DOCK_CORNERS[(index + 1) % DOCK_CORNERS.length];
      setDock(host, next);
    });
    controls.appendChild(dockToggle);

    const collapse = make('button', 'icon-button collapse-button');
    collapse.type = 'button';
    collapse.setAttribute('aria-label', 'Collapse the usabl inspector');
    const collapseGlyph = make('span', '', '▼');
    collapseGlyph.setAttribute('aria-hidden', 'true');
    collapse.appendChild(collapseGlyph);
    collapse.addEventListener('click', () => {
      // The down arrow always collapses to the bottom, keeping the side the panel is on: a left dock
      // drops to bottom-left, a right dock to bottom-right. A collapsed badge belongs at the bottom,
      // never the top, so a top dock is flipped down before the panel collapses.
      const dock = normalizeDock(state.dock);
      if (dock === 'top-left') {
        setDock(host, 'bottom-left');
      } else if (dock === 'top-right') {
        setDock(host, 'bottom-right');
      }
      setOpen(host, false, true);
    });
    controls.appendChild(collapse);
    bar.appendChild(controls);

    // Verdict banner: symbol, then the verdict WORD, then the exit code the gate would use. The
    // word is the meaning; the colour behind it only repeats what the word already said.
    const banner = make('div', 'banner');
    banner.dataset.state = verdict.key;
    const chip = make('span', 'banner-verdict');
    const symbol = make('span', '', verdict.symbol);
    symbol.setAttribute('aria-hidden', 'true');
    chip.appendChild(symbol);
    chip.appendChild(document.createTextNode(verdict.word));
    banner.appendChild(chip);
    if (!state.scanning && !state.error && payload && typeof payload.exitCode === 'number') {
      banner.appendChild(make('span', 'banner-exit', 'exit code ' + payload.exitCode));
    }

    // One paragraph per line. Most states are one sentence; approval is several facts, and each
    // gets its own paragraph so a screen reader pauses between them and a sighted reader can scan.
    const noteLines = explanationFor(payload, state.error, state.scanning, split);
    if (verdict.key === 'verified' && payload.report?.headline) {
      noteLines.unshift(payload.report.headline);
    }
    const notes = noteLines.map((line) => make('p', 'banner-note', line));

    const screenLine = make('div', 'screen-line');
    screenLine.appendChild(make('span', 'screen-label', 'This screen'));
    screenLine.appendChild(make('span', 'screen-path', split.currentPath));
    // Counts are only shown once a result is loaded. Printing "0 here" while the first scan is still
    // running would state a fact usabl does not have yet.
    if (payload && payload.loaded && !state.error) {
      screenLine.appendChild(
        make(
          'span',
          'screen-counts',
          split.ambiguous ? countLabel(split.elsewhereTotal, 'finding') + ' across the scan'
            : split.here.length + ' here · ' + split.elsewhereTotal + ' on other screens',
        ),
      );
    }

    // On an idle run the screen split is all zeros, so it only repeats "nothing". The banner and the
    // note already say there was nothing to check, so the line is dropped in that state. A run with
    // no verdict drops it too: "0 here" is not a count usabl stands behind when it proved nothing.
    const oneStatement = verdict.key === 'idle' || verdict.key === 'no-verdict';
    const headerChildren = oneStatement ? [bar, banner, ...notes] : [bar, banner, ...notes, screenLine];
    header.replaceChildren(...headerChildren);
    state.verdictSentence = verdictSentence(verdict, noteLines, payload, split);
  }

  // The engine's reason for a run that ended without a verdict, bounded the way the body shows it.
  function noVerdictReason(payload) {
    const reason = boundedText(payload && payload.summary, MAX_PROSE_CHARS).trim();
    return reason || 'usabl gave no reason.';
  }

  // Keep the first line and the counts. While approval is pending, the accessibility
  // verdict can change on its own, so keep it even when the list of paths is long.
  function verdictSentence(verdict, noteLines, payload, split) {
    if (verdict.key === 'pending') return '';
    let detail = noteLines[0];
    if (verdict.key === 'no-verdict') {
      detail += ' ' + noVerdictReason(payload);
    } else if (verdict.key === 'approval') {
      const outcome = accessibilityLine(payload, split);
      detail = detail.length + outcome.length > 270 ? outcome : detail + ' ' + outcome;
    } else if (!state.scanning && !state.error) {
      const counts = nonBlockingCounts(split.hereRecorded.length, split.hereAdvisory.length);
      if (counts) detail += ' ' + counts + ' on this screen.';
    }
    return shortMessage('usabl: ' + verdict.word + '. ' + detail);
  }

  function shortMessage(sentence) {
    return sentence.length > 300 ? prefix(sentence, 300).trimEnd() + '… The panel has the rest.' : sentence;
  }

  // Say the sentence of the last render. The region is written only when the text differs from the
  // last one, so opening the panel or a re-render on a route change to the same state does not repeat
  // it. When another message has already told the user the result, the region is emptied, so one
  // change is one message and no old result is left there to read.
  function announceVerdict(alreadySaid) {
    if (!state.verdictStatus || state.verdictSentence === state.lastVerdictAnnouncement) {
      return;
    }
    state.lastVerdictAnnouncement = state.verdictSentence;
    state.verdictStatus.textContent = alreadySaid ? '' : state.verdictSentence;
  }

  function renderBadge(host, payload, split) {
    const badge = host.shadowRoot.querySelector('.badge');
    const view = badgeView(payload, state.error, state.scanning, split);
    badge.dataset.state = view.key;
    // The wordmark stays in the collapsed badge so it is always clear this control is usabl and not
    // a generic help button. The glyph beside it carries the state, and the accessible name already
    // says the whole thing, so the wordmark and glyph are decoration for a sighted reader.
    const word = make('span', 'badge-word', 'usabl');
    word.setAttribute('aria-hidden', 'true');
    const symbol = make('span', 'badge-symbol', view.symbol);
    symbol.setAttribute('aria-hidden', 'true');
    const children = [word, symbol];
    if (view.count !== null) {
      children.push(make('span', 'badge-count', String(view.count)));
    }
    badge.replaceChildren(...children);
    // The accessible name carries the whole state, because the glyph and the number alone do not
    // say what they are counting.
    badge.setAttribute('aria-label', view.label);
  }

  // Shown whenever the page had already replaced a global the overlay reads results through. It is
  // not a claim that anything was tampered with. It is a plain statement that usabl cannot tell.
  function renderTamperNotice() {
    if (!globalsReplaced) {
      return null;
    }
    const section = make('section', 'section tamper-notice');
    section.appendChild(make('h3', '', 'This view may not be the real result'));
    section.appendChild(
      make(
        'p',
        'notice',
        'Something on this page replaced the browser functions usabl reads its result through, '
          + 'before usabl loaded. usabl cannot tell whether what you see below came from the engine. '
          + 'Run usabl check in a terminal to see the result the gate uses.',
      ),
    );
    return section;
  }

  function renderBody(host, payload, split) {
    const body = host.shadowRoot.querySelector('.panel-body');
    const tamper = renderTamperNotice();

    if (state.error) {
      const section = make('section', 'section');
      section.appendChild(make('h3', '', 'No result to show'));
      section.appendChild(make('p', 'notice', displayText(payload.summary)));
      body.replaceChildren(...(tamper ? [tamper, section] : [section]));
      return;
    }

    if (!payload.loaded) {
      const section = make('section', 'section');
      section.appendChild(make('h3', '', 'Loading result'));
      section.appendChild(make('div', 'loading-line'));
      section.appendChild(make('div', 'loading-line'));
      body.replaceChildren(...(tamper ? [tamper, section] : [section]));
      return;
    }

    // Nothing to check and nothing left uncovered. The header already states this in full, so the
    // body stays empty rather than repeating "none" as an empty issues section and a coverage table
    // of zeros. A run that was idle but still has coverage gaps falls through to the full body.
    const verdict = verdictFor(payload, state.error, state.scanning);
    const gaps = payload.coverage && Array.isArray(payload.coverage.gaps) ? payload.coverage.gaps : [];
    if (verdict.key === 'idle' && gaps.length === 0) {
      body.replaceChildren(...(tamper ? [tamper] : []));
      return;
    }

    // No verdict: the run crashed, was refused its configuration, or ended without minting one. An
    // empty issues list and a coverage table of "None" would bury the one thing the developer needs,
    // which is the engine's reason. That reason is in summary, engine-authored, and may quote a
    // config error and how to fix it. So the body is one section: the reason, then the consequence.
    if (verdict.key === 'no-verdict') {
      const section = make('section', 'section no-verdict');
      section.appendChild(make('h3', '', 'Why there is no verdict'));
      section.appendChild(make('p', 'notice', noVerdictReason(payload)));
      section.appendChild(make('p', 'notice', 'Nothing on this screen is proven.'));
      body.replaceChildren(...(tamper ? [tamper, section] : [section]));
      return;
    }

    // The notice goes first, above the verdict, because it changes how everything below it should
    // be read.
    const children = tamper ? [tamper] : [];
    const report = payload.report || (verdict.key === 'verified' ? FALLBACK_REPORT : null);
    const manual = verdict.key === 'approval' && payload.accessibilityVerdict === 'verified' ? SHORT_CHECKS : report;
    if (report?.details.length) {
      const lead = make('section', 'section');
      for (const detail of report.details) lead.appendChild(make('p', '', detail));
      children.push(lead);
    }
    children.push(renderCurrentScreen(payload, split));
    const overdue = renderOverdueDebt(payload.overdueDebt);
    if (overdue) children.push(overdue);
    const elsewhere = renderElsewhere(payload, split);
    if (elsewhere) children.push(elsewhere);
    if (manual) {
      const section = make('section', 'section');
      section.appendChild(make('h3', '', manual.heading));
      for (const line of manual.screens) section.appendChild(make('p', '', displayText(line)));
      for (const line of manual.checks) section.appendChild(make('p', '', line));
      const guide = make('a', 'manual-guide', 'How to check by hand');
      guide.href = FALLBACK_REPORT.guide;
      guide.rel = 'noopener noreferrer';
      guide.target = '_blank';
      section.appendChild(guide);
      children.push(section);
    }
    const receipt = renderReceipt(payload.receipt);
    if (receipt) children.push(receipt);
    const guarded = renderGuardedPaths(payload.dirtyGuardedPaths);
    if (guarded) children.push(guarded);
    const floorPaidDown = renderFloorPaidDown(payload);
    if (floorPaidDown) children.push(floorPaidDown);
    children.push(renderCoverage(payload));
    body.replaceChildren(...children);
  }

  // What the overlay shows before the first result arrives. loaded stays false so every surface can
  // tell "no result yet" apart from "a result that found nothing".
  const EMPTY_PAYLOAD = {
    loaded: false,
    verdict: null,
    summary: '',
    coverage: { affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: false },
    findings: [],
    receipt: null,
    dirtyGuardedPaths: [],
    paidDownCount: 0,
  };

  // One render pass. The badge and the panel are drawn from the same split, so the number on the
  // badge and the number in the header can never disagree.
  function render(host) {
    const payload = state.payload || EMPTY_PAYLOAD;
    const split = (state.error || !state.payload)
      ? emptySplit(window.location.pathname)
      : partitionByScreen(payload, window.location.pathname, liveLocationKey());
    const body = host.shadowRoot.querySelector('.panel-body');
    const list = state.open && state.split && state.split.currentScreenId === split.currentScreenId
      ? body.querySelector('.finding-scroll') : null;
    const scrollTop = list ? list.scrollTop : 0;
    const oldRows = state.rows;
    state.split = split;
    state.splitLocation = liveLocationKey();
    state.rows = [];
    state.showMoreRows = null;
    state.screenEntries = null;

    renderBadge(host, payload, split);
    renderHeader(host, payload, split);
    renderBody(host, payload, split);

    // Give a reader a way to scroll results that contain no buttons or links.
    if (body.firstElementChild && !body.querySelector('button, a[href]')) {
      body.setAttribute('role', 'group');
      body.setAttribute('aria-label', 'Results');
      body.tabIndex = 0;
    } else {
      if (host.shadowRoot.activeElement === body && !focusResults(host)) {
        const title = host.shadowRoot.querySelector('.panel-header h2');
        title.tabIndex = -1;
        title.focus();
      }
      body.removeAttribute('role');
      body.removeAttribute('aria-label');
      body.removeAttribute('tabindex');
    }

    // Keep extra pages only if the same rows still occupy them.
    if (list && oldRows.length > ROW_PAGE_SIZE && state.screenEntries
      && oldRows.every((row, index) => state.screenEntries[index]?.key === row.key)) {
      buildRowFor(oldRows[oldRows.length - 1].key);
    }

    // A row that no longer exists cannot stay expanded, and its highlight cannot stay on the page.
    // A row whose finding is still listed stays open, even past the first page of rows.
    if (state.expandedKey !== null && buildRowFor(state.expandedKey) === null) {
      state.expandedKey = null;
      clearHighlight();
      clearLocateStatus();
    }
    applyRowState();
    syncOpen(host, false);
    if (scrollTop) {
      const nextList = body.querySelector('.finding-scroll');
      if (nextList) nextList.scrollTop = scrollTop;
    }
  }

  // The built row for a finding on this screen, after building pages up to it when the finding is
  // listed but its row is not built yet. A finding that is not listed builds nothing, so a gone
  // finding never makes a long list build in full. Null when the finding is not listed here.
  function buildRowFor(key) {
    const built = rowByKey(key);
    if (built) {
      return built;
    }
    const entries = state.screenEntries;
    if (!entries || !entries.some((entry) => entry.key === key)) {
      return null;
    }
    let row = null;
    while (!row && state.showMoreRows && state.showMoreRows()) {
      row = rowByKey(key);
    }
    return row;
  }

  function errorPayload() {
    return {
      loaded: true,
      verdict: null,
      summary: 'The inspector could not load the current result. Check the dev server logs.',
      coverage: { affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: false },
      findings: [],
      receipt: null,
      dirtyGuardedPaths: [],
      paidDownCount: 0,
    };
  }

  // The controls a redraw rebuilds, in the order they appear in one part of the panel.
  function panelControls(container) {
    return container ? Array.from(container.querySelectorAll('button, a[href]')) : [];
  }

  // What holds keyboard focus inside the inspector before a redraw: the finding row, or a control
  // in the open row's detail, or a header control, by its place, or another control of the results by
  // the name of its place, or the heading of the results. It also keeps the screen the panel
  // was showing, as the split chose it, so a redraw can tell when the page has moved on. Null when
  // focus is not in the inspector, so a redraw never reaches into the app.
  function inspectorFocus(host) {
    const root = host && host.shadowRoot;
    if (!root || document.activeElement !== host || !root.activeElement) {
      return null;
    }
    const node = root.activeElement;
    const screen = {
      screenId: state.split ? state.split.currentScreenId : null,
      location: state.splitLocation,
    };
    for (const row of state.rows) {
      if (row.button === node) {
        return { node, screen, rowKey: row.key, detailIndex: -1, headerIndex: -1, place: null };
      }
      if (row.detail.contains(node)) {
        return {
          node,
          screen,
          rowKey: row.key,
          detailIndex: panelControls(row.detail).indexOf(node),
          headerIndex: -1,
          place: null,
        };
      }
    }
    const header = root.querySelector('.panel-header');
    const headerIndex = header && header.contains(node) ? panelControls(header).indexOf(node) : -1;
    const place = node === resultsHeading(host) ? 'heading' : node.dataset.place || null;
    return { node, screen, rowKey: null, detailIndex: -1, headerIndex, place };
  }

  // The heading of what the panel shows for the current screen: its findings, or why there are none.
  function resultsHeading(host) {
    return host.shadowRoot.querySelector('.panel-body > .section:not(.tamper-notice) h3');
  }

  // Focus the heading of the results, where a user who came to a new screen starts to read. It is not
  // a Tab stop. False when there is no heading or it did not take focus.
  function focusResults(host) {
    const heading = resultsHeading(host);
    if (!heading) {
      return false;
    }
    heading.tabIndex = -1;
    heading.focus();
    return host.shadowRoot.activeElement === heading;
  }

  // What a user in the panel hears and sees when the page has gone to another screen: which screen it
  // is now, and the first line the header says about it.
  function nowOnText(findingGone) {
    const split = state.split;
    const first = explanationFor(state.payload || EMPTY_PAYLOAD, state.error, state.scanning, split)[0];
    return shortMessage('Now on ' + (split.currentScreenId === null ? split.currentPath : displayText(split.currentScreenId)) + '. '
      + (findingGone ? 'The finding you were on is not listed here. ' : '') + first);
  }

  // A refresh replaces every row and header control, and the browser drops focus from a removed
  // node to the document body. A keyboard user reading a finding then lost their place on every
  // save. Put focus on the rebuilt copy of what held it, wherever that row now sits. When that is
  // gone because the page went to another screen, or because the user followed a link there, focus
  // goes to the heading of the new results. In every other case focus goes to the panel itself, the
  // one place that is always there. True when this told the user the result of the new screen.
  function restoreInspectorFocus(host, before) {
    if (!before || before.node.isConnected) {
      return false;
    }
    const active = document.activeElement;
    if (active && active !== document.body) {
      return false;
    }
    const root = host.shadowRoot;
    let target = null;
    let gone = false;
    if (before.rowKey !== null) {
      // The redraw builds only the first page of rows. Build on as far as the row, if it is listed.
      const row = buildRowFor(before.rowKey);
      if (row) {
        applyRowState();
        target = row.button;
        if (before.detailIndex >= 0 && !row.detail.hidden) {
          target = panelControls(row.detail)[before.detailIndex] || row.button;
        }
      } else {
        gone = true;
      }
    } else if (before.headerIndex >= 0) {
      target = panelControls(root.querySelector('.panel-header'))[before.headerIndex] || null;
    } else if (before.place !== null && before.place !== 'heading') {
      target = Array.from(root.querySelectorAll('[data-place]')).find((node) => node.dataset.place === before.place);
    }
    if (target && !target.disabled) {
      target.focus();
      if (root.activeElement === target) {
        return false;
      }
    }
    const newScreen = screenChanged(before.screen);
    if ((newScreen || before.place === 'heading') && focusResults(host)) {
      if (newScreen) {
        setLocateStatus(nowOnText(gone), true);
      }
      return newScreen;
    }
    const panel = root.querySelector('.panel');
    if (!panel || panel.hidden) {
      return false;
    }
    panel.focus();
    if (gone) {
      setLocateStatus(goneFindingText());
    }
    return false;
  }

  // True when the page has left the screen the panel was showing.
  function screenChanged(before) {
    return before.location !== state.splitLocation && before.screenId !== state.split.currentScreenId;
  }

  // Why the row that had focus was not rebuilt, on the same screen. Only a result that lists
  // findings for this screen can be said to lack the finding. A failed read has no result, and a
  // gap, an unmatched or ambiguous screen, or a run with no verdict lists nothing here.
  function goneFindingText() {
    const after = ' Keyboard focus moved to the usabl panel. Press Tab to go on from the top of the panel.';
    if (state.error) {
      return 'The new check did not return a result, so the finding you were on is not listed.' + after;
    }
    if (state.screenEntries === null) {
      return 'The new result does not list findings for this screen, so the finding you were on is not shown.'
        + after;
    }
    return 'The finding you were on is not in the new result.' + after;
  }

  // A re-scan keeps the last result on screen and marks the panel as scanning. Wiping the panel back
  // to a skeleton on every save would make the fix loop flicker, and there is nothing dishonest
  // about showing the previous result while plainly saying a new scan is running.
  function renderScanning(host, requested) {
    state.error = false;
    state.scanning = true;
    if (host) {
      const focusBefore = inspectorFocus(host);
      render(host);
      keepHighlight();
      const said = restoreInspectorFocus(host, focusBefore);
      if (requested) announceVerdict(said);
    }
  }

  function renderPayload(payload, error) {
    const host = ensureInspector();
    if (!host) {
      return;
    }
    const focusBefore = inspectorFocus(host);
    // An arrival describes the previous scan. Keep unrelated messages about focus and highlights.
    if (state.showingArrival) clearLocateStatus();
    state.payload = Object.assign({ loaded: true }, payload);
    state.error = error === true;
    state.scanning = false;
    render(host);
    keepHighlight();
    let said = restoreInspectorFocus(host, focusBefore);
    if (state.arriving) {
      state.arriving = false;
      if (!said && focusBefore) {
        setLocateStatus(nowOnText(false), true);
        said = true;
      }
    }
    announceVerdict(said);
  }

  // Re-partition the current-screen and elsewhere split after an in-app route change.
  //
  // A single-page app changes route without a full reload, so the overlay must re-render or it keeps
  // showing the previous screen's findings. Any expanded row and any highlight belonged to the
  // screen we just left, so both are dropped.
  //
  // Focus put back into the panel can make the page change its route again, because the page hears
  // focusin. That change is not handled inside this one. A second pass shows where the page ended,
  // and there is no third, so a page that does this every time cannot keep the panel in a loop.
  function handleRouteChange() {
    // During a scan the next result handles the change. The page stayed in this document.
    if (liveLocationKey() !== state.splitLocation) {
      state.pendingLink = null;
    }
    if (state.routing || state.scanning || state.error || !state.payload) {
      return;
    }
    const host = state.host;
    if (!host || !host.isConnected || !host.shadowRoot) {
      return;
    }
    state.routing = true;
    try {
      for (let pass = 0; pass < 2 && liveLocationKey() !== state.splitLocation; pass += 1) {
        showRoute(host);
      }
    } finally {
      state.routing = false;
    }
  }

  function showRoute(host) {
    const split = partitionByScreen(state.payload, window.location.pathname, liveLocationKey());
    if (sameScreen(split, state.split)) {
      // The same findings, such as after a filter wrote to the query. Nothing is redrawn, so a user
      // who reads a finding, or is on the element it names, keeps their place.
      state.split = split;
      state.splitLocation = liveLocationKey();
      const path = host.shadowRoot.querySelector('.screen-path');
      if (path) {
        path.textContent = split.currentPath;
      }
      // The page renders after it changes the route. Two frames later the outline goes back on its
      // element, or goes away with it.
      window.requestAnimationFrame(() => window.requestAnimationFrame(keepHighlight));
      return;
    }
    const focusBefore = inspectorFocus(host);
    clearHighlight();
    clearLocateStatus();
    state.expandedKey = null;
    render(host);
    announceVerdict(restoreInspectorFocus(host, focusBefore));
  }

  // True when two splits of one result list the same findings for the page.
  function sameScreen(one, other) {
    return one.currentScreenId === other.currentScreenId
      && (one.currentScreenId !== null || normalizePath(one.currentPath) === normalizePath(other.currentPath))
      && one.ambiguous === other.ambiguous
      && one.gap === other.gap
      && one.unattributedGaps === other.unattributedGaps;
  }

  // A link to another screen can load a whole new page, and a new page starts with focus on the
  // document. So the page that is left notes that the user followed a link in the panel, for the next
  // page load in this tab only, and that page puts focus on the results of the new screen. Focus the
  // app has taken by then stays where it is, and a closed panel stays closed.
  function noteFollowedLink() {
    const link = state.pendingLink;
    state.pendingLink = null;
    if (!link || link.event.defaultPrevented || link.path === normalizePath(window.location.pathname)) {
      return;
    }
    try {
      window.sessionStorage.setItem(FOLLOWED_STORAGE_KEY, JSON.stringify({ path: link.path, at: link.at }));
    } catch (_error) {
      // Without storage the new page cannot know. Focus starts on the document, as on any page load.
    }
  }

  function arriveFromLink(host) {
    let link;
    try {
      const note = window.sessionStorage.getItem(FOLLOWED_STORAGE_KEY);
      window.sessionStorage.removeItem(FOLLOWED_STORAGE_KEY);
      link = JSON.parse(note);
    } catch (_error) {
      return;
    }
    // A cancelled click can be followed by a reload or a visit to a different page.
    if (!state.open || !link || link.path !== normalizePath(window.location.pathname) || !Number.isFinite(link.at)
      || Date.now() - link.at > FOLLOWED_LIMIT_MS) {
      return;
    }
    const active = document.activeElement;
    if (!active || active === document.body) {
      state.arriving = focusResults(host);
    }
  }

  // Wrap history.pushState and history.replaceState so client-side navigation emits an event we can
  // listen for. The History API does not fire an event on these calls, unlike popstate for the back
  // and forward buttons, so a router that only pushes state would otherwise leave the overlay stale.
  // We wrap once, keep the original behavior, and dispatch a synthetic event the overlay listens to.
  function hookNavigation() {
    if (state.navHooked) {
      return;
    }
    state.navHooked = true;
    const emit = () => window.dispatchEvent(new Event('usabl:locationchange'));
    for (const name of ['pushState', 'replaceState']) {
      const original = history[name];
      if (typeof original !== 'function') {
        continue;
      }
      history[name] = function () {
        const result = original.apply(this, arguments);
        emit();
        return result;
      };
    }
    window.addEventListener('popstate', handleRouteChange);
    window.addEventListener('hashchange', handleRouteChange);
    window.addEventListener('usabl:locationchange', handleRouteChange);
    window.addEventListener('pagehide', noteFollowedLink);
  }

  // Two refreshes can be in flight at once around a save, because the dev server drops its cached
  // result on a file change while an older run is still finishing. Responses can then land out of
  // order and an older verified result can overwrite a newer regression, leaving the panel green
  // while the engine says blocked. Every request takes a generation number and any response that is
  // not from the newest request is dropped on the floor.
  let refreshGeneration = 0;
  let refreshRunning = false;
  let refreshQueued = false;
  // What the waiting refresh, if any, has been asked for. A burst merges into one read, and that
  // read is fresh if any request in the burst was, and shows scanning if any request in it does.
  let queuedFresh = false;
  let queuedScanning = false;

  // The three reasons the client reads the result, and what each one honestly knows.
  //
  // The dev server caches the last completed result and only re-runs the engine after a file change
  // or when asked outright. So a read does not always mean a scan, and the badge must not say
  // "Scanning" when nothing is running.
  //
  // - On page load the client cannot know whether the server has a cached result or is about to
  //   scan, so it keeps the "No result yet" state, which is true either way.
  // - A refresh pushed by the dev server follows an invalidation, so the read it triggers does run
  //   the engine, and "Scanning" is true.
  // - "Check again" sends fresh=1, which makes the server run the engine even with a cached result.
  //   That is the one user-driven re-run. It is a real check, not a cache read, because the scan
  //   measures the live application, which can change without a source edit. "Scanning" is true.
  async function performRefresh(options) {
    const host = ensureInspector();
    if (!host) {
      // ensureInspector already said, once and loudly, why there is no inspector. Reading the result
      // to render it into nothing would only burn requests.
      return;
    }
    // The generation was already advanced by requestRefresh the moment this run's intent arrived, so
    // any earlier in-flight response is already superseded. Read the current generation and hold any
    // rendering to it, so a later refresh landing while this run is mid-fetch supersedes this one too.
    const generation = refreshGeneration;
    const isCurrent = () => generation === refreshGeneration;
    if (options.scanning) {
      renderScanning(host, options.fresh);
    } else if (!state.payload) {
      // First read, nothing to claim yet. Draw the "No result yet" state so the panel is not empty
      // while the response is on its way.
      render(host);
      arriveFromLink(host);
    }
    const url = options.fresh ? RESULT_ENDPOINT + '?fresh=1' : RESULT_ENDPOINT;
    try {
      // The dev server starts no run without this header. Another site cannot send it without an Origin.
      const response = await nativeFetch(url, { cache: 'no-store', headers: { 'x-usabl-overlay': '1' } });
      if (!isCurrent()) {
        return;
      }
      if (!response.ok) {
        throw new Error('status ' + response.status);
      }
      const payload = await nativeResponseJson.call(response);
      if (!isCurrent()) {
        return;
      }
      renderPayload(payload, false);
    } catch (_err) {
      if (!isCurrent()) {
        return;
      }
      renderPayload(errorPayload(), true);
    }
  }

  // At most one request in flight and at most one waiting. A burst of saves or watcher events
  // collapses into one more read rather than one read per event.
  //
  // Advancing the generation here, the instant refresh intent arrives, is what makes a superseded
  // response harmless. If we only advanced it when the queued run finally started, an in-flight
  // response could still pass isCurrent() and render an older result over a newer one. By bumping the
  // counter now, any response from the run already in flight fails isCurrent() and is dropped, so an
  // old verified result can never overwrite a newer regression.
  function requestRefresh(options) {
    const fresh = options && options.fresh === true;
    const scanning = options && options.scanning === true;
    refreshGeneration += 1;
    if (refreshRunning) {
      refreshQueued = true;
      queuedFresh = queuedFresh || fresh;
      queuedScanning = queuedScanning || scanning;
      return;
    }
    runQueuedRefresh({ fresh, scanning });
  }

  async function runQueuedRefresh(options) {
    refreshRunning = true;
    try {
      await performRefresh(options);
    } finally {
      refreshRunning = false;
      if (refreshQueued) {
        refreshQueued = false;
        const next = { fresh: queuedFresh, scanning: queuedScanning };
        queuedFresh = false;
        queuedScanning = false;
        runQueuedRefresh(next);
      }
    }
  }

  hookNavigation();
  // Page load: the server may answer from its cache in milliseconds or scan for many seconds, and
  // the client cannot tell which, so it shows "No result yet" rather than claiming a scan.
  requestRefresh({ fresh: false, scanning: false });
  // The dev server pushes a refresh over its own hot channel after a file change has invalidated
  // its cached result, so the read this triggers runs the engine. There is deliberately no
  // window-level event for this: any script on the page can dispatch a window event, and a refresh
  // the page can trigger is a lever the page can use to time what the developer sees. The "Check
  // again" control in the panel is the user-driven path.
  if (import.meta && import.meta.hot && typeof import.meta.hot.on === 'function') {
    import.meta.hot.on('usabl:refresh', () => {
      requestRefresh({ fresh: false, scanning: true });
    });
  }
})();`;
