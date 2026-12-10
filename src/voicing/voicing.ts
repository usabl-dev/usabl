/**
 * Word-level voicing advisory checks for interaction contract windows.
 * This unit emits preview Draft observations by default and deterministic misses
 * only when the caller passes a promoted obligation class list.
 * It must never mint a verdict, write a receipt, or write promotion config.
 * Gate remains the only verdict authority.
 */
import type { AnnouncementToken, Draft, InteractionContract, SpeechObligation, TranscriptStop } from '../contracts/index.js';
import { focusUnreadableCause } from '../primitives/focus-unreadable.js';
import { obligationSatisfied } from './normalize.js';
import { carryStopRow, type StopRows } from './stop-rows.js';
import { isUndecidedWindow } from './structural.js';

function nonEmptyText(text: string | null): text is string {
  return text !== null && text.trim().length > 0;
}

function firstNonEmptyToken(tokens: AnnouncementToken[], kind: AnnouncementToken['kind']): AnnouncementToken | null {
  const hit = tokens.find((token) => token.kind === kind && nonEmptyText(token.text));
  return hit ?? null;
}

function observedTextQuote(stop?: TranscriptStop): string {
  if (stop === undefined) {
    return 'none';
  }

  // Keep operator-facing evidence as raw transcript text. Normalization belongs to
  // comparator matching only, and showing normalized tokens would hide what AT said.
  const observed = stop.announcement
    .map((token) => token.text)
    .filter(nonEmptyText)
    .map((text) => `"${text.trim()}"`);

  return observed.length > 0 ? observed.join(', ') : 'none';
}

function makeMissingAnnouncementDraft(
  obligation: SpeechObligation,
  screenId: string,
  elementPath: string,
  promoted: boolean,
  stop?: TranscriptStop,
): Draft {
  const roleToken = stop ? firstNonEmptyToken(stop.announcement, 'role') : null;
  const nameToken = stop ? firstNonEmptyToken(stop.announcement, 'name') : null;
  const observed = observedTextQuote(stop);
  // When focus at the window cannot be read, the name and role words were never collected, so a
  // miss proves nothing about what assistive technology said. It stays a gap even when promoted.
  const unreadable = stop?.focusUnreadable;
  const counted = promoted && unreadable === undefined;
  const cause = unreadable === undefined ? '' : ` This is unknown, not a miss: ${focusUnreadableCause(unreadable)}.`;
  return {
    rule: 'voicing/missing-announcement',
    layer: 'voicing',
    severity: 'moderate',
    // Promotion flips only classes the caller listed in config. This tier still never
    // decides verdicts and never writes config state.
    evidenceClass: counted ? 'deterministic' : 'preview',
    screenId,
    elementPath,
    elementName: nameToken?.text ?? null,
    role: roleToken?.text ?? null,
    whatUserExperiences: `After step ${obligation.afterStep}, the required announcement words were not met. Observed announcement text: ${observed}.`,
    // The quote can hold a required word that does not count, such as "saved" in "Changes could not
    // be saved", so the text says how words are matched and never that a word was absent.
    why: `Obligation "${obligation.class}" requires tokens "${obligation.requiredTokens.join(', ')}" in this window, but at least one of them was not met. A token counts only as whole words, and not when a negating word such as "not" comes up to three words before it in the same announcement and clause. A bare "on" or "off" counts only as the control's state. The rule is in docs/ground-truth.md section 7.5. Observed announcement text: ${observed}.${cause}`,
    fix: 'Ensure this interaction announces the required words in the same window, using visible naming and live-region updates where needed.',
    evidence: {
      ...(nameToken
        ? { name: { value: nameToken.text, fromTree: nameToken.fromTree, source: nameToken.source } }
        : {}),
      ...(roleToken
        ? { role: { value: roleToken.text, fromTree: roleToken.fromTree, source: roleToken.source } }
        : {}),
    },
    // Unverified keeps advisory misses out of gate authority unless caller promotion says otherwise.
    confidence: counted ? 'fail' : 'unverified',
  };
}

export function runVoicingTier(
  contract: InteractionContract,
  stops: TranscriptStop[],
  screenId: string,
  promotedObligations: readonly string[] = [],
  stopRows?: StopRows,
): Draft[] {
  const drafts: Draft[] = [];
  // Promotion is caller-provided policy. This unit may emit deterministic misses only
  // for listed classes, and it never writes promotion config.
  const promoted = new Set(promotedObligations);

  for (const obligation of contract.obligations) {
    const windowStop = stops.find((stop) => stop.index === obligation.afterStep);
    const isPromoted = promoted.has(obligation.class);

    if (!windowStop) {
      // Structural checks already report unreachable focus. This advisory draft records that
      // the obligation's word-level evidence is absent because the expected window was missing.
      drafts.push(makeMissingAnnouncementDraft(obligation, screenId, `step-${obligation.afterStep}`, isPromoted));
      continue;
    }

    // The structural tier reports an undecided window as a gap for each obligation in it. Matching
    // words there would read a page that had not settled, or a drain that cannot be trusted.
    if (isUndecidedWindow(windowStop)) {
      continue;
    }

    if (obligationSatisfied(obligation.requiredTokens, windowStop.announcement)) {
      continue;
    }

    // Matching may normalize punctuation for comparison, but findings still quote raw text so
    // operators can read exactly what assistive technology announced.
    // The draft is about the element at its stop, so it carries the row read at that stop.
    drafts.push(carryStopRow(makeMissingAnnouncementDraft(obligation, screenId, windowStop.elementPath, isPromoted, windowStop), windowStop, stopRows));
  }

  return drafts;
}
