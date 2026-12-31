/**
 * The checks a failing finding carries that usabl could not decide, as every text surface prints
 * them.
 *
 * Several elements can share one identity. When the browser could measure one and not another, the
 * finding reports the failure and carries the other check in `needsReview`. A person still has to
 * review that element, so each surface prints it under the finding, in words that keep the two
 * elements apart: the failing element is named first, then the one to review.
 *
 * The floor counts these drafts. They add no finding to the summary. This unit returns raw
 * strings. Each surface neutralizes, scrubs, bounds, or frames them for its own medium.
 */
import type { Draft, Finding } from '../contracts/index.js';
import type { TextCap } from './bounded-text.js';
import { formatBlockingSplit, NO_FIX_RECORDED } from './disclosure.js';

/** One labelled value. The label is usabl's own words and the value is untrusted. */
export interface ReviewPiece {
  label: string;
  value: string;
  cap: TextCap;
}

const NO_ELEMENT_RECORDED = 'no element recorded';

/** The checks a finding carries for review. A Result built outside the engine may hold anything. */
export function needsReviewOf(finding: Finding): readonly Draft[] {
  return Array.isArray(finding.needsReview) ? finding.needsReview : [];
}

export function reviewCount(owners: readonly Finding[]): number {
  return owners.reduce((total, owner) => total + needsReviewOf(owner).length, 0);
}

export function reviewOmission(count: number): string {
  return `${count} undecided ${count === 1 ? 'check' : 'checks'} omitted. See \`usabl check --json\`.`;
}

/** The element a draft is about, or a stated absence. */
export function elementOrAbsence(draft: Draft): string {
  return draft.elementPath.length > 0 ? draft.elementPath : NO_ELEMENT_RECORDED;
}

/** What a person should check, or a stated absence. */
export function checkOrAbsence(draft: Draft): string {
  return draft.fix.length > 0 ? draft.fix : NO_FIX_RECORDED;
}

/** The line that opens the list: how many there are, and that the totals leave them out. */
export function needsReviewHeadline(count: number): string {
  return `not in the counts above: ${formatBlockingSplit(0, count)}`;
}

// Name the first check per owner and count the rest. When another finding
// represents the group, include this owner's fix beside its element.
export function needsReviewPieces(representative: Finding, owners: readonly Finding[]): ReviewPiece[] {
  return owners.flatMap((owner): ReviewPiece[] => {
    const items = needsReviewOf(owner);
    const first = items[0];
    if (first === undefined) return [];
    return [
      { label: 'failing element', value: elementOrAbsence(owner), cap: 'source' },
      ...(owner === representative ? [] : [{ label: 'fix', value: checkOrAbsence(owner), cap: 'fix' as const }]),
      { label: 'also needs a person to review', value: elementOrAbsence(first), cap: 'source' },
      { label: 'review reason', value: first.whatUserExperiences, cap: 'experience' },
      { label: 'review check', value: checkOrAbsence(first), cap: 'fix' },
      ...(items.length > 1
        ? [{ label: 'more to review', value: `${items.length - 1}, listed by usabl check --json`, cap: 'word' as const }]
        : []),
    ];
  });
}
