/**
 * Length bounds for the text fields a surface prints, and for the whole agent-facing message.
 *
 * The surfaces bound how many entries they print: the noise budget caps rule groups and the gap
 * disclosure caps entries per state. Neither bounds the length of one entry. A provider error
 * carrying a whole stack trace, or a page string a scanner echoed back, can arrive as one field
 * and, on a model-facing surface, consume the model's context on its own. This unit caps each
 * field and says so in the text, so a shortened field is visible and never silent. It then caps
 * the assembled message as a whole, dropping whole lines from the end and saying how many, so
 * the total is a proven bound and not a measured one.
 *
 * Only free text is bounded. A verdict word, an exit code, and a count are never shortened: the
 * surfaces print those from their own trusted scaffold and never pass them through here.
 *
 * Bounding a field marks the cut with a note. Bounding a message removes whole lines. Neither
 * ever cuts inside a frame marker, because the surfaces frame after bounding fields, and the
 * message bound removes whole framed pieces before the frame is built.
 */

import { reviewOmission } from './needs-review.js';

/**
 * Caps per field, in UTF-16 code units, with the reason for each.
 *
 * The caps are sized to the text that carries meaning in each field. A cap that is
 * too small hides the cause; one that is too large defeats the bound.
 */
export const TEXT_CAPS = {
  // The gate writes a short summary with counts first. Only a crash summary carries an error
  // message, and the first few hundred characters of one name the failure.
  summary: 400,
  // What a user experiences is one or two sentences from usabl or from a scanner's description.
  experience: 400,
  // A fix is a curated note or a scanner's failure summary, which can list several options.
  fix: 600,
  // A rule id is a short slug. Anything longer is not a rule id and the start still names it.
  rule: 80,
  // A screen id comes from operator config and is a short slug.
  screenId: 80,
  // An element key is a screen id, a rule, and a selector, a name, or a row. The overlay cuts a
  // selector it shows at the same length.
  elementKey: 400,
  // An element's role and accessible name. The role comes first and is one word, and the start of a
  // long name still tells one element from another.
  element: 160,
  // Keep the last steps of a deep CSS selector. They tell sibling elements apart.
  selector: 300,
  // What a user experiences, a fix, and a candidate list in a message that is over its budget, where
  // the element and its file matter more than long advice.
  shortAdvice: 120,
  shortCandidates: 300,
  // A layer name is one word.
  layer: 40,
  // A gap ref is a file path or a URL. A URL carrying a long query string is still named by
  // its origin and path, which come first.
  gapRef: 200,
  // A gap reason is usabl's own sentence or a provider error. A stack trace names its cause in
  // the first lines.
  gapReason: 400,
  // A source location is a file path with a line, or a path with a markup fragment.
  source: 300,
  // The joined candidate list. Each candidate is a path; a long list still names the first few.
  candidates: 500,
  // A receipt source tree is a git object id, forty hex characters. Twice that is generous.
  receipt: 80,
  // A notice for floored barriers a run did not see is usabl's own sentence around a screen id and
  // the rule names on that screen. The start names the count and the screen.
  notice: 600,
  // Why a finding fails. A curated note is one sentence; a scanner's failure summary can list
  // several checks, and the first of them names the cause.
  why: 600,
  // What a screen reader announced at one stop: a name, a role, and any live text. The start
  // names the control.
  announcement: 400,
  // A finding's severity or status is one word from the contract, and a layer is one word. The
  // pull request comment also cuts carried values of these kinds to this length, which is twice
  // the longest real one.
  word: 80,
} as const;

export type TextCap = keyof typeof TEXT_CAPS;

/**
 * The whole stop-hook message, in UTF-16 code units. A few thousand tokens for a model reader.
 *
 * Sized from the caps so that at the default noise budget no barrier and no element is left out, even
 * with every field oversized. The default worst case is a guarded-file block that also found
 * barriers: five rule groups and five gap entries (four states plus one unrecognized), every
 * free-text field over its cap and carrying a note of about forty characters, and a long list of
 * guarded paths. With whole advice that is over this budget, so each group takes its short form:
 * what a user experiences and the fix at the shortAdvice cap, and the candidate list at the
 * shortCandidates cap. The five groups and their files then fit. A test holds that worst case. The
 * bound also covers an operator-raised noise budget, where whole groups can still be left out. The
 * undecided checks a finding carries are not in this sum: they take the room that is left and are
 * dropped first.
 */
export const AGENT_MESSAGE_BUDGET = 16_500;

/**
 * The whole self-check message. The self-check prints what the stop hook prints, minus the next
 * step, plus an advisory line and a meaning line. Its reader asked for the detail, so it has more
 * room before a group takes its short form.
 */
export const SELF_CHECK_MESSAGE_BUDGET = 20_000;

// What a page-supplied copy of the note is replaced with, so only this unit can emit the real
// one. Substitution rather than escaping, for the same reason the frame markers are substituted:
// the reader is a language model, and an escaped marker still reads as the marker.
const REMOVED_NOTE = '[REDACTED SHORTENED MARKER';

// The characters a reader cannot see. A note with one of these planted between two of its letters
// renders exactly like the real note, so the match looks through them. The set is the one the
// frame-marker scrub uses: Unicode's default-ignorable code points (joiners, variation selectors,
// the tag block), the direction controls, the C0 and C1 controls, and the two line separators.
// Taken from Unicode properties rather than a list, because a list falls behind each release.
const LOOK_THROUGH = '[\\p{Default_Ignorable_Code_Point}\\p{Bidi_Control}\\p{Cc}\\u2028\\u2029]*';

// Both real notes open with this word. Built from the literal so the pattern and the note cannot
// drift apart: each character of the word may be preceded by any run of look-through characters.
const NOTE_WORD = '[shortened';
const FORGED_NOTE = new RegExp(
  Array.from(NOTE_WORD, (char) => `${LOOK_THROUGH}${char === '[' ? '\\[' : char}`).join('').replace(/^.*?\\\[/u, '\\['),
  'giu',
);

/**
 * Replaces a page-supplied shortened note so it cannot pass for a real one.
 *
 * Runs on every field before it is bounded, so the only real note in the output is the one
 * added here. Applied whether or not the field is over its cap: a forged note under the cap
 * is the case that matters. The whole matched span goes, invisible characters included, so the
 * replacement is one clean literal and nothing planted inside the word survives to rejoin it.
 *
 * Callers scrub first. A note split by a NUL or an escape sequence is the neutralizer's job, and
 * it rejoins the halves before this runs; this then catches what the neutralizer keeps on
 * purpose, the characters that carry meaning in real text but draw nothing.
 */
export function removeForgedNotes(text: string): string {
  return text.replace(FORGED_NOTE, REMOVED_NOTE);
}

/**
 * Replaces forged notes and keeps up to `max` code units from the chosen end. A note at the
 * cut says how many were omitted. The cut never splits a surrogate pair.
 */
export function boundText(text: string, max: number, keepEnd = false): string {
  const clean = removeForgedNotes(text);
  if (clean.length <= max) {
    return clean;
  }
  if (keepEnd) {
    let start = clean.length - max;
    const first = clean.charCodeAt(start);
    if (first >= 0xdc00 && first <= 0xdfff) start += 1;
    return `[shortened, ${start} characters omitted] ${clean.slice(start)}`;
  }
  let keep = max;
  const last = clean.charCodeAt(keep - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    keep -= 1;
  }
  const omitted = clean.length - keep;
  return `${clean.slice(0, keep)} [shortened, ${omitted} characters omitted]`;
}

/** `boundText` with the cap for a named field. */
export function boundField(text: string, field: TextCap): string {
  return boundText(text, TEXT_CAPS[field], field === 'selector');
}

export interface BoundedMessageInput {
  // Trusted lines printed before the frame. The first `keep` of them are never dropped: the
  // verdict line, the summary, and the next step, each already bounded per field.
  scaffold: string[];
  keep: number;
  // Free-text pieces that go inside one frame, each already bounded per field.
  pieces: string[];
  // The first `keepPieces` pieces are never dropped. Surfaces open the frame with the gate's
  // summary and keep it, so a reader always learns what the gate said. Defaults to none.
  keepPieces?: number;
  // Builds the single frame around the pieces. Called with the pieces that survive.
  frame: (pieces: string[]) => string;
  budget?: number;
  // Barriers, each a headline printed after the scaffold and pieces printed in the frame after
  // `pieces`. A barrier is kept or dropped whole, so no headline survives without its pieces.
  groups?: BoundedGroup[];
  // A scaffold line printed above the group headlines while any group is shown.
  groupHeading?: string;
  // A scaffold line printed after the group headlines, built from how many groups are shown, so a
  // count in it matches what the message really holds. Null prints nothing.
  groupFooter?: (shownGroups: number) => string | null;
  // Undecided checks omitted from rule groups hidden before reaching this assembler.
  omittedReviews?: number;
  // Pieces printed in the frame after every group's pieces, such as the coverage gap lines.
  tailPieces?: string[];
  // Advisory findings, each a headline printed after the blocking groups and their footer, under
  // `advisoryHeading`, and pieces printed in the frame after the blocking groups' pieces. usabl
  // never blocks on them, so they get only the room the rest of the message leaves.
  advisoryGroups?: BoundedGroup[];
  advisoryHeading?: string;
  advisoryFooter?: (shownGroups: number) => string | null;
}

/**
 * One blocking item: its headline outside the frame and its pieces inside it. `undecided` marks
 * a group of findings usabl could not decide, so the note that counts left-out groups never calls
 * one an accessibility barrier.
 */
export interface BoundedGroup {
  headline: string;
  pieces: string[];
  // The same pieces with long advice cut shorter and repeated elements left out. A message over its
  // budget shows groups this way, from the last one back, before it leaves any group out.
  shortPieces?: string[];
  // Pieces printed after `pieces` that go before any group does, so they never cost a blocking item
  // its room.
  reviewPieces?: string[];
  // A frame can account for several checks, and the owner limit can leave out more.
  reviewCount?: number;
  omittedReviews?: number;
  undecided?: boolean;
}

function noteFor(omitted: number, dropped: readonly BoundedGroup[] = [], droppedAdvisory = 0, cutShorter = 0): string {
  const checks = dropped.filter((group) => group.undecided === true).length;
  const barriers = dropped.length - checks;
  const parts = [
    ...(barriers > 0 ? [`${barriers} accessibility barrier(s)`] : []),
    ...(checks > 0 ? [`${checks} undecided check(s)`] : []),
    ...(droppedAdvisory > 0 ? [`${droppedAdvisory} advisory finding group(s)`] : []),
  ];
  const left = parts.length > 0 ? ` (${parts.join(' and ')} left out)` : '';
  // When a group was left out, that is the news, and every group kept is in its short form.
  const shorter = left === '' && cutShorter > 0 ? ` (${cutShorter} finding group(s) cut to shorter text)` : '';
  return `[shortened to fit the message budget, ${omitted} line(s) omitted${left}${shorter}; run usabl check --json for the full list]`;
}

/**
 * Assembles scaffold, frame, and a closing note so the whole message fits the budget.
 *
 * A message that fits is returned as it is. Otherwise groups that have a short form take it, from
 * the last one back, so the element and its file outlast long advice. Then whole lines are dropped
 * from the end, framed pieces first and trailing scaffold lines after, until the message fits. The
 * first `keep` scaffold lines and the first `keepPieces` pieces are never dropped. The frame is
 * rebuilt from the surviving pieces, so it always opens once and closes once and no piece is
 * ever cut. When anything is dropped, the last line says how many lines went and where to find
 * them. Advisory groups are added after that, only in the room left, so they never change which
 * other lines are kept.
 *
 * One edge is not enforced: when the kept lines alone exceed the budget, they are returned
 * whole and the message is over budget. Every surface caps the free text in those lines and the
 * rest of each is fixed wording, so at the production budget this cannot happen; a test holds
 * the edge so a change to either side is noticed. The stop hook decides `block` before it builds
 * the message, so even there the decision is unaffected.
 */
export function assembleBoundedMessage(input: BoundedMessageInput): string {
  const budget = input.budget ?? AGENT_MESSAGE_BUDGET;
  const keepPieces = input.keepPieces ?? 0;
  const scaffold = [...input.scaffold];
  const allGroups = [...(input.groups ?? [])];
  const groups = [...allGroups];
  const totalGroups = groups.length;
  // Pieces in frame order: the leading pieces, then each group's, then the tail. Only leading and
  // tail pieces are dropped one at a time; a group's pieces go with its headline.
  const lead = [...input.pieces];
  const tail = [...(input.tailPieces ?? [])];
  const allAdvisory = [...(input.advisoryGroups ?? [])];
  let omitted = 0;
  // How many groups changed when they took their short form.
  let cutShorter = 0;
  let omittedReviews = (input.omittedReviews ?? 0) + groups.reduce((sum, group) => sum + (group.omittedReviews ?? 0), 0);

  // Empty when no advisory group is shown, so a message with none renders as it always did.
  const advisoryLines = (advisory: readonly BoundedGroup[]): string[] => {
    if (advisory.length === 0) {
      return [];
    }
    const footer = input.advisoryFooter?.(advisory.length) ?? null;
    return [
      ...(input.advisoryHeading === undefined ? [] : [input.advisoryHeading]),
      ...advisory.map((group) => group.headline),
      ...(footer === null ? [] : [footer]),
    ];
  };

  const groupLines = (): string[] => {
    if (groups.length === 0) {
      return [];
    }
    const footer = input.groupFooter?.(groups.length) ?? null;
    return [
      ...(input.groupHeading === undefined ? [] : [input.groupHeading]),
      ...groups.map((group) => group.headline),
      ...(footer === null ? [] : [footer]),
    ];
  };
  const groupPieces = (group: BoundedGroup): string[] => [...group.pieces, ...(group.reviewPieces ?? [])];
  const framed = (): string[] => [...lead, ...groups.flatMap(groupPieces), ...tail];

  // The advisory groups shown go after the blocking ones, outside the frame and inside it. Those
  // left out are counted in the note with their lines.
  const render = (advisory: readonly BoundedGroup[] = [], advisoryLeftOut: readonly BoundedGroup[] = []): string => {
    const lines = [...scaffold, ...groupLines(), ...advisoryLines(advisory)];
    const pieces = [...lead, ...groups.flatMap(groupPieces), ...advisory.flatMap((group) => group.pieces), ...tail];
    if (pieces.length > 0) {
      lines.push(input.frame(pieces));
    }
    if (omittedReviews > 0) lines.push(reviewOmission(omittedReviews));
    const advisoryOmitted = advisoryLeftOut.reduce((n, group) => n + 1 + group.pieces.length, 0);
    if (omitted + advisoryOmitted + cutShorter > 0) {
      // Groups are dropped from the end, so the dropped ones are the tail of the original list.
      lines.push(noteFor(omitted + advisoryOmitted, allGroups.slice(groups.length), advisoryLeftOut.length, Math.min(cutShorter, groups.length)));
    }
    return lines.join('\n');
  };

  // The blocking message is fitted first, exactly as if there were no advisory group. usabl never
  // blocks on an advisory finding, so one must never cost a blocking line its room. Advisory
  // groups then take only the room that is left: all of them when they fit, else as many from the
  // front as fit with a note that names the rest. A shortened blocking message has no room left,
  // so it shows none of them. When not even the note's mention of them fits, the message is the
  // blocking message alone, and its note, when it has one, still points to the full list.
  const blocking = fitBlocking();
  if (allAdvisory.length === 0) {
    return blocking;
  }
  for (let shown = omitted + cutShorter > 0 ? 0 : allAdvisory.length; shown >= 0; shown -= 1) {
    const message = render(allAdvisory.slice(0, shown), allAdvisory.slice(shown));
    if (message.length <= budget) {
      return message;
    }
  }
  return blocking;

  // The scaffold, the blocking groups, and the leading and tail pieces, fitted to the budget.
  function fitBlocking(): string {
    // A message that fits keeps every line. The note is reserved only once a drop is certain.
    const full = render();
    if (full.length <= budget) {
      return full;
    }

    // The checks a finding carries for review go first, from the last group, because the finding
    // stays without them. Then barriers, whole and from the end, because each is one of many and the note names
    // how many went. Coverage lines go after them, because there are at most a handful and each
    // one limits what the whole run can claim. Then leading pieces past the kept ones, then
    // scaffold lines past the kept ones.
    // Before any barrier goes, each one takes its short form, from the last one back.
    let inFullForm = groups.length;
    const canDrop = (): boolean =>
      groups.length > 0 || tail.length > 0 || lead.length > keepPieces || scaffold.length > input.keep;
    const lengthOf = (lines: string[]): number => lines.reduce((total, line) => total + line.length + 1, 0);
    const drop = (): number => {
      const reviewed = groups.map((entry) => (entry.reviewPieces?.length ?? 0) > 0).lastIndexOf(true);
      if (reviewed >= 0) {
        const { reviewPieces = [], ...rest } = groups[reviewed]!;
        groups[reviewed] = rest;
        omittedReviews += rest.reviewCount ?? 0;
        omitted += reviewPieces.length;
        return lengthOf(reviewPieces);
      }
      if (inFullForm > 0) {
        inFullForm -= 1;
        const group = groups[inFullForm]!;
        const { pieces, shortPieces } = group;
        if (shortPieces === undefined) return 0;
        const saved = lengthOf(pieces) - lengthOf(shortPieces);
        if (saved <= 0) return 0;
        groups[inFullForm] = { ...group, pieces: shortPieces };
        omitted += pieces.length - shortPieces.length;
        cutShorter += 1;
        return saved;
      }
      const group = groups.pop();
      if (group !== undefined) {
        omitted += 1 + group.pieces.length;
        return group.headline.length + 1 + lengthOf(group.pieces);
      }
      omitted += 1;
      if (tail.length > 0) return tail.pop()!.length + 1;
      if (lead.length > keepPieces) return lead.pop()!.length + 1;
      return scaffold.pop()!.length + 1;
    };

    // First pass on line lengths alone, so the frame is not rebuilt once per dropped line. Each
    // line costs its length plus a newline, the frame costs its two markers, and the note costs
    // its longest form. This over-counts by a few characters, so it never stops short.
    const frameCost = input.frame([]).length + 1;
    const lineCount = scaffold.length + lead.length + tail.length + groups.reduce((n, g) => n + 1 + groupPieces(g).length, 0);
    const footerCost = (input.groupFooter?.(totalGroups)?.length ?? 0) + 1;
    let estimate =
      lengthOf(scaffold) + lengthOf(groupLines()) + footerCost + lengthOf(framed()) + frameCost +
      noteFor(lineCount, allGroups).length + 1;
    while (estimate > budget && canDrop()) {
      estimate -= drop();
    }

    // Second pass on the rendered message. The frame scrubs each piece, which can lengthen one
    // (a redaction marker is longer than a short secret), so the estimate can still be low.
    let message = render();
    while (message.length > budget && canDrop()) {
      drop();
      message = render();
    }
    return message;
  }
}
