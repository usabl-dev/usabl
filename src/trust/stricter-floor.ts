/**
 * The stricter of two effective floors, for a branch that is behind the trusted branch.
 *
 * CI judges a pull request against the tip of the trusted branch, so it applies every fix main
 * confirmed up to that tip. A branch that left main before CI confirmed a fix still judged it against
 * the commit where it left, where the fix was not confirmed, and could pass where CI blocks. The run
 * then also lowers the floor by the fixes confirmed up to the tip, and the gate judges with the
 * stricter of the two.
 *
 * The rule this unit holds to: the result never accepts more than the floor at the start, at any
 * identity. It holds only the start floor's identities, in their order, each at the lower of the two
 * counts, where an identity the tip's floor does not hold counts as zero. An entry whose lower count
 * is zero is left out, as the history leaves out an identity whose fix it confirmed. An entry for a
 * keyboard walk that was cut short is kept as it is: the gate reads it as a gap, never as debt, and
 * leaving it out would drop that gap. When no count is lower, the start floor itself is returned.
 *
 * Pure. It judges counts only and never decides a verdict.
 */
import type { EvidenceFloor, FloorEntry } from '../contracts/index.js';
import { TRUNCATED_WALK_RULE } from '../gate/index.js';
import { identityKey } from '../primitives/identity.js';

export interface StricterFloor {
  // The floor the gate judges with.
  floor: EvidenceFloor;
  // How many identities the tip's floor lowered.
  lowered: number;
}

export function stricterFloor(atStart: EvidenceFloor, atTip: EvidenceFloor): StricterFloor {
  const tipCounts = new Map<string, number>();
  for (const entry of atTip.entries) tipCounts.set(identityKey(entry), entry.count);
  let lowered = 0;
  const entries: FloorEntry[] = [];
  for (const entry of atStart.entries) {
    const count = entry.rule === TRUNCATED_WALK_RULE ? entry.count : Math.min(entry.count, tipCounts.get(identityKey(entry)) ?? 0);
    if (count === entry.count) {
      entries.push(entry);
      continue;
    }
    lowered += 1;
    if (count > 0) entries.push({ ...entry, count });
  }
  if (lowered === 0) return { floor: atStart, lowered: 0 };
  const floor: EvidenceFloor =
    atStart.scope === undefined ? { version: atStart.version, entries } : { version: atStart.version, scope: atStart.scope, entries };
  return { floor, lowered };
}
