/**
 * What an evidence floor file holds, and the link rule usabl baseline and usabl floor prune share.
 *
 * With no link, the file at the floor's path is usabl's own. A symbolic link names a file that can have
 * another purpose, and an empty one does not say which. So through a link, both commands write only over
 * a file that already is an evidence floor. Both ask right before the write, because the file can change
 * while a scan runs. This unit reads and answers. It never writes and never decides a verdict.
 */
import type { EvidenceFloor } from '../contracts/index.js';
import { EVIDENCE_FLOOR_PATH, parseEvidenceFloor } from '../evidence/floor.js';

/** none is a missing or empty file. The reason never quotes the file, which can hold page text. */
export type HeldFloor = { kind: 'none' } | { kind: 'floor'; floor: EvidenceFloor } | { kind: 'unreadable'; reason: string };

export function heldFloor(raw: string | null): HeldFloor {
  if (raw === null || raw.trim().length === 0) return { kind: 'none' };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: 'unreadable', reason: 'it is not valid JSON, which is what an unresolved merge conflict leaves behind' };
  }
  try {
    return { kind: 'floor', floor: parseEvidenceFloor(value) };
  } catch {
    return {
      kind: 'unreadable',
      reason: 'it is not a valid evidence floor: an entry is malformed, two entries share one identity, or the counts are out of range',
    };
  }
}

export interface LinkedFloorFs {
  /**
   * What a path holds when it is a symbolic link, or null when it is none. text is null when the link
   * does not lead to a file. It throws for a link the command's writeFile refuses, such as one that leads
   * out of the project.
   */
  readThroughLink?(path: string): Promise<{ text: string | null } | null>;
}

export interface LinkedFloorRefusal {
  exitCode: 2 | 4;
  message: string;
}

/** The line that says the rule, for a command as a person types it. */
export function linkedFloorRule(command: string): string {
  return `${command} writes through a link only when the file there is already an evidence floor, so it wrote nothing.`;
}

/**
 * Why a command does not write through a link at the floor, or null when it may. The command gives its
 * own text for a file that is not a floor. No text says where the link leads, because that is the
 * repository's text and not usabl's.
 */
export async function linkedFloorRefusal(
  fs: LinkedFloorFs,
  command: string,
  unreadable: (reason: string) => string,
): Promise<LinkedFloorRefusal | null> {
  const linked = (await fs.readThroughLink?.(EVIDENCE_FLOOR_PATH)) ?? null;
  if (linked === null) return null;
  const held = heldFloor(linked.text);
  if (held.kind === 'floor') return null;
  if (held.kind === 'unreadable') return { exitCode: 4, message: unreadable(held.reason) };
  const target = linked.text === null ? 'a path in this folder that is not a file' : 'an empty file in this folder';
  return {
    exitCode: 2,
    message: [
      `refused: ${EVIDENCE_FLOOR_PATH} is a symbolic link to ${target}.`,
      linkedFloorRule(command),
      `replace ${EVIDENCE_FLOOR_PATH} with a real file, or remove the link, then run ${command} again.`,
    ].join('\n'),
  };
}
