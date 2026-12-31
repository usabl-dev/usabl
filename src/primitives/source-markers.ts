/**
 * The attributes the overlay plugins add to elements in development, so a finding can name the file
 * and line that rendered it. A cooperating docs renderer writes the same two.
 *
 * They say where an element was written, not which element it is. A line number moves when any line
 * above it is added, two files share line numbers, and a production build has neither attribute. So
 * they are evidence for the report and never part of an identity. axe is kept from choosing them for
 * a selector in src/deps/axe-world.ts, and src/primitives/identity.ts reads them here.
 */
export const SOURCE_MARKER_ATTRIBUTES = ['data-source-file', 'data-source-line'] as const;

const QUOTED = String.raw`"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'`;

// Escaped characters and quoted values are matched first and left alone, so text inside an id or
// another attribute's value that only looks like a source marker is never read as one.
const SOURCE_MARKER_SELECTOR = new RegExp(
  String.raw`\\[\s\S]|${QUOTED}|\[\s*(?:${SOURCE_MARKER_ATTRIBUTES.join('|')})\s*(?:[~|^$*]?=(?:${QUOTED}|[^\]"'])*)?\]`,
  'g',
);

const isMarker = (match: string): boolean => match.startsWith('[');

/** The path with each attribute selector on a source marker replaced. Every other path is unchanged. */
export function replaceSourceMarkers(path: string, replacement: string): string {
  return path.replace(SOURCE_MARKER_SELECTOR, (match) => (isMarker(match) ? replacement : match));
}

/** Whether a selector path selects on a source marker. */
export function selectsSourceMarker(path: string): boolean {
  return [...path.matchAll(SOURCE_MARKER_SELECTOR)].some(([match]) => isMarker(match));
}
