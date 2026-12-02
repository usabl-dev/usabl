/**
 * Whether a clone is partial, from its config. A partial clone (made with git clone --filter, such
 * as a blobless or treeless clone) leaves some objects on a remote, the promisor remote, until a
 * command needs them. usabl runs git with that fetch off, so such an object reads as missing. git
 * marks a partial clone with extensions.partialclone, which names the remote, or with
 * remote.<name>.promisor set to true.
 *
 * This unit reports repository facts only and never decides coverage or verdicts.
 */

import { isSafeBranchName } from '../primitives/branch-name.js';

/**
 * The pattern for git config -z --get-regexp that lists every key that marks a partial clone. Every
 * listing here is read with -z: a value can hold a newline, and a remote's name can hold a space or
 * a dot, so only the NUL that ends each entry and the first newline in it tell entries, keys, and
 * values apart.
 */
export const PARTIAL_CLONE_KEYS = '^(extensions\\.partialclone|remote\\..*\\.promisor)$';

// The values git reads as false for a true or false setting.
const FALSE_VALUES = new Set(['false', 'no', 'off', '0', '']);

/**
 * The entries git config -z --get-regexp printed, in git's order: each is its key, a newline, and
 * its value, ended by a NUL. A key set with no value is printed with no newline, and its value is
 * null here.
 */
function configEntries(listing: string): Array<{ key: string; value: string | null }> {
  const entries: Array<{ key: string; value: string | null }> = [];
  for (const entry of listing.split('\0')) {
    if (entry.length === 0) continue;
    const newline = entry.indexOf('\n');
    entries.push(newline < 0 ? { key: entry, value: null } : { key: entry.slice(0, newline), value: entry.slice(newline + 1) });
  }
  return entries;
}

// The last value set for a key, as git reads a setting that holds one value. Undefined when the key
// is not set.
function lastValue(entries: ReadonlyArray<{ key: string; value: string | null }>, key: string): string | null | undefined {
  let value: string | null | undefined;
  for (const entry of entries) {
    if (entry.key === key) value = entry.value;
  }
  return value;
}

/**
 * The promisor remote, from what git config -z --get-regexp PARTIAL_CLONE_KEYS printed: the remote
 * extensions.partialclone names, else the first remote whose promisor setting is true. Each setting
 * is read at its last value, as git reads it. Null when nothing marks a partial clone. A key set with
 * no value is a true setting.
 */
export function promisorRemote(listing: string): string | null {
  const entries = configEntries(listing);
  const extension = lastValue(entries, 'extensions.partialclone');
  if (typeof extension === 'string' && extension.length > 0) return extension;
  const remotes: string[] = [];
  for (const { key } of entries) {
    const remote = /^remote\.(.+)\.promisor$/su.exec(key)?.[1];
    if (remote !== undefined && !remotes.includes(remote)) remotes.push(remote);
  }
  return (
    remotes.find((remote) => {
      const value = lastValue(entries, `remote.${remote}.promisor`);
      return value === null || (value !== undefined && !FALSE_VALUES.has(value.toLowerCase()));
    }) ?? null
  );
}

/** The pattern for git config -z --get-regexp that lists each remote's url and partial clone filter. */
export const REMOTE_DETAIL_KEYS = '^remote\\..*\\.(url|partialclonefilter)$';

/** What the partial clone advice may say about the promisor remote. */
export interface PromisorDetails {
  // The remote's name when the advice may print it in a command, else null.
  remote: string | null;
  // Whether the clone leaves out trees, so a fetch of one tree brings one folder only.
  treeless: boolean;
}

// A git filter that leaves out trees: tree:<depth>, alone or inside a combine: filter.
const TREE_FILTER = /(?:^|[:+])tree:/iu;

/**
 * What the advice may say about the promisor remote, from what git config -z --get-regexp
 * REMOTE_DETAIL_KEYS printed. The name comes from .git/config, which the agent can write, and the
 * advice prints it inside a command the person may paste. So the name is given only when it passes
 * the branch name rule, does not start with a dash (git would read it as an option), and the
 * remote has a url. Any other name is withheld, never escaped and printed. The url and the filter
 * are read at their last value for the exact key: git reads an empty url as clearing the urls set
 * before it, so an empty last url means none.
 */
export function promisorDetails(remote: string, listing: string): PromisorDetails {
  const entries = configEntries(listing);
  const url = lastValue(entries, `remote.${remote}.url`);
  const filter = lastValue(entries, `remote.${remote}.partialclonefilter`);
  const printable = isSafeBranchName(remote) && !remote.startsWith('-') && typeof url === 'string' && url.trim().length > 0;
  return { remote: printable ? remote : null, treeless: typeof filter === 'string' && TREE_FILTER.test(filter) };
}
