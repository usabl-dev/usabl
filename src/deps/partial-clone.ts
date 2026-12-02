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

/** The pattern for git config --get-regexp that lists every key that marks a partial clone. */
export const PARTIAL_CLONE_KEYS = '^(extensions\\.partialclone|remote\\..*\\.promisor)$';

// The values git reads as false for a true or false setting.
const FALSE_VALUES = new Set(['false', 'no', 'off', '0', '']);

/**
 * The promisor remote, from what git config --get-regexp PARTIAL_CLONE_KEYS printed: the remote
 * extensions.partialclone names, else the first remote whose promisor setting is true. Null when
 * no line marks a partial clone. A key git prints with no value is a true setting.
 */
export function promisorRemote(listing: string): string | null {
  let promisor: string | null = null;
  for (const line of listing.split('\n')) {
    const extension = /^extensions\.partialclone(?: (.*))?$/u.exec(line);
    if (extension !== null) {
      const remote = extension[1] ?? '';
      if (remote.length > 0) return remote;
      continue;
    }
    const remote = /^remote\.(.+)\.promisor(?: (.*))?$/u.exec(line);
    if (remote !== null && promisor === null && (remote[2] === undefined || !FALSE_VALUES.has(remote[2].toLowerCase()))) {
      promisor = remote[1] ?? null;
    }
  }
  return promisor;
}

/** The pattern for git config --get-regexp that lists each remote's url and partial clone filter. */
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
 * What the advice may say about the promisor remote, from what git config --get-regexp
 * REMOTE_DETAIL_KEYS printed. The name comes from .git/config, which the agent can write, and the
 * advice prints it inside a command the person may paste. So the name is given only when it passes
 * the branch name rule, does not start with a dash (git would read it as an option), and the
 * remote has a url. Any other name is withheld, never escaped and printed.
 */
export function promisorDetails(remote: string, listing: string): PromisorDetails {
  const lines = listing.split('\n');
  const value = (key: string): string | null => {
    const prefix = `remote.${remote}.${key} `;
    const line = lines.find((entry) => entry.startsWith(prefix));
    return line === undefined ? null : line.slice(prefix.length);
  };
  const url = value('url');
  const filter = value('partialclonefilter');
  const printable = isSafeBranchName(remote) && !remote.startsWith('-') && url !== null && url.trim().length > 0;
  return { remote: printable ? remote : null, treeless: filter !== null && TREE_FILTER.test(filter) };
}
