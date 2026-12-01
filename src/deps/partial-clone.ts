/**
 * Whether a clone is partial, from its config. A partial clone (made with git clone --filter, such
 * as a blobless or treeless clone) leaves some objects on a remote, the promisor remote, until a
 * command needs them. usabl runs git with that fetch off, so such an object reads as missing. git
 * marks a partial clone with extensions.partialclone, which names the remote, or with
 * remote.<name>.promisor set to true.
 *
 * This unit reports repository facts only and never decides coverage or verdicts.
 */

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
