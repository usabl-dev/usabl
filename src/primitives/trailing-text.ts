/**
 * Reads of the end of a text, written as loops. A regular expression that repeats a character
 * class and is anchored only at the end, such as one or more `/` before the end, retries from every
 * position of a long run of that class that is not at the end, so its time grows with the square of
 * the run. Paths, patterns and CODEOWNERS lines are text a change can write.
 */

/** A name without its trailing `/` characters. */
export function trimTrailingSlashes(name: string): string {
  let end = name.length;
  while (end > 0 && name.charCodeAt(end - 1) === 47) end -= 1;
  return name.slice(0, end);
}

/** A name without its leading and trailing `/` characters. */
export function trimSlashes(name: string): string {
  let start = 0;
  while (start < name.length && name.charCodeAt(start) === 47) start += 1;
  return trimTrailingSlashes(name.slice(start));
}

/** Where the last run of characters that are not white space starts, in a text that ends with one. */
export function lastWordStart(text: string): number {
  let start = text.length;
  while (start > 0 && !/\s/u.test(text.charAt(start - 1))) start -= 1;
  return start === text.length ? -1 : start;
}

/**
 * The last part of a path, after its last `/`. A test on it with a pattern anchored at the end
 * reads no `/`, so each try ends at the end of the part.
 */
export function lastPathPart(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}
