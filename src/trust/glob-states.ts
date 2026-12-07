/**
 * A glob pattern read one part of a path at a time, with Node's dot rule, the way the guard's
 * matcher reads a glob entry (globMatcher with dot false in primitives/match-glob.ts). The state
 * after a path's parts says which parts of the pattern a match can be at there. This unit only
 * reads patterns and names: no file system, no git, no clock.
 *
 * The guard uses it to ask whether a pattern could match some path below a folder or a link, such
 * as `policies/sub/p.json` below `policies/sub` for `policies/**\/*.json`, and to stop a walk where
 * nothing below can match. globCouldMatchUnder in match-glob.ts answers a wider question from the
 * text before the first wildcard only, so it says yes for `policies/*.json` below `policies/sub/x`,
 * which that pattern never reaches.
 */
import { expandBraces, wildcardNameMatcher } from '../primitives/match-glob.js';

// One part of a pattern. `**` alone in a part matches whole parts of the path: zero or more when
// more of the pattern follows, one or more when it ends the pattern. Each part it takes is a name
// that is not empty and does not start with a dot. Any other part matches one name, and a
// wildcard there does not match a name that starts with a dot unless the part itself starts
// with a dot.
type PatternPart =
  | { kind: 'any-parts'; last: boolean }
  | { kind: 'name'; matches: (name: string) => boolean; dotGuard: boolean };

/** Where a match can be after some parts of a path: for each brace expansion, the parts read. */
export type GlobState = readonly (readonly number[])[];

/** A pattern read one part of a path at a time. */
export interface GlobStates {
  /** The state before any part of a path. */
  readonly start: GlobState;
  /** The state after one more name. */
  step(state: GlobState, name: string): GlobState;
  /**
   * Whether a path of one or more parts more could still match, either the pattern itself or a
   * path below a folder the pattern matches. A state from which nothing can match is empty.
   */
  canMatchBelow(state: GlobState): boolean;
  /** Text equal for two states exactly when they are the same state. */
  key(state: GlobState): string;
}

function skippable(name: string): boolean {
  return name.length > 0 && name.charCodeAt(0) !== 0x2e;
}

function readParts(pattern: string): PatternPart[] {
  const parts = pattern.split('/');
  return parts.map((part, index) =>
    part === '**'
      ? { kind: 'any-parts', last: index === parts.length - 1 }
      : { kind: 'name', matches: wildcardNameMatcher(part), dotGuard: !part.startsWith('.') },
  );
}

// The positions a match can also be at without reading another name: past each `**` that is not
// the last part, since it can match no part at all.
function closure(parts: readonly PatternPart[], positions: Iterable<number>): number[] {
  const reached = new Set<number>();
  const pending = [...positions];
  while (pending.length > 0) {
    const at = pending.pop() ?? 0;
    if (reached.has(at)) continue;
    reached.add(at);
    const part = parts[at];
    if (part !== undefined && part.kind === 'any-parts' && !part.last) pending.push(at + 1);
  }
  return [...reached].sort((a, b) => a - b);
}

// The positions after one more name. Position `parts.length` means the path so far matches the
// pattern, or lies below a folder that does; a name there keeps it only when `**` could take it,
// as the matcher's `pattern/**` reading does.
function stepParts(parts: readonly PatternPart[], positions: readonly number[], name: string): number[] {
  const next: number[] = [];
  for (const at of positions) {
    const part = parts[at];
    if (part === undefined) {
      if (skippable(name)) next.push(at);
      continue;
    }
    if (part.kind === 'any-parts') {
      if (!skippable(name)) continue;
      next.push(at);
      if (part.last) next.push(parts.length);
      continue;
    }
    if (part.dotGuard && name.charCodeAt(0) === 0x2e) continue;
    if (part.matches(name)) next.push(at + 1);
  }
  return closure(parts, next);
}

/**
 * The pattern read one part at a time. A brace group is expanded first, as the matcher does, and
 * each expansion is read on its own. A pattern whose braces cannot be expanded is read as written.
 */
export function globStates(pattern: string): GlobStates {
  const expansions = pattern.includes('{') ? (expandBraces(pattern) ?? [pattern]) : [pattern];
  const programs = expansions.map(readParts);
  return {
    start: programs.map((parts) => closure(parts, [0])),
    step: (state, name) => programs.map((parts, index) => stepParts(parts, state[index] ?? [], name)),
    canMatchBelow: (state) => state.some((positions) => positions.length > 0),
    key: (state) => JSON.stringify(state),
  };
}

/** The state after every part of a path from the root. The empty path is the start. */
export function stateAt(states: GlobStates, path: string): GlobState {
  let state = states.start;
  if (path === '') return state;
  for (const name of path.split('/')) {
    state = states.step(state, name);
  }
  return state;
}
