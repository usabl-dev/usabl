/**
 * The text for a debt history reader that cannot answer isShallow. Such a reader may be reading a
 * full clone, where git fetch --unshallow fails, so the text names the reader and what a library
 * caller passes instead, never "This clone is shallow". This module imports nothing, so the output
 * projections can use it without the history reader's own imports.
 */

/** The detail when the history reader has no isShallow, so usabl cannot tell whether the clone is shallow. */
export const SHALLOW_UNKNOWN_DETAIL =
  'the history reader could not tell whether this clone is shallow, so usabl cannot tell which history records ' +
  'apply. Read the history with a reader that answers isShallow, in a full clone.';

/** The opening of every reason a person sees when the history reader has no isShallow. */
export const READER_CANNOT_ANSWER =
  'usabl could not tell whether this clone is shallow, because the debt history reader it was given does not answer isShallow.';

/** What a library caller does when the history reader it passed has no isShallow. */
export const GIVE_A_READER = "Give run() a history reader that answers isShallow, such as the one usabl's command line uses.";
