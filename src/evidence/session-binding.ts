/**
 * Which session a receipt's run used, so a stored receipt answers only a stop with the same one.
 *
 * The same tree can show other pages to another session, so a run proves only what its own session
 * showed. The saved receipt records the session as "none" or as a hash of the contents the run's browser
 * was given, and the Stop hook compares that with the session it would use now.
 *
 * The hash is of live cookies and tokens. It goes into the local receipt file and nowhere else: no
 * result, message, error, or page holds it, and no reason below names it.
 */
import { canonicalHash } from '../primitives/canonical.js';

/** What a receipt records for a run with no session. */
export const NO_SESSION = 'none';

/**
 * The value for the contents a run's browser gets, or for none. Null when the contents have no hash,
 * such as JSON with a number too large for a double. The run goes on, and its receipt records no
 * session, so it answers no stop.
 */
export function hashSession(contents: unknown): string | null {
  if (contents === null) return NO_SESSION;
  try {
    return canonicalHash(contents);
  } catch {
    return null;
  }
}

/** Whether a value read from a receipt file is one hashSession gives. */
export function isSessionHash(value: unknown): value is string {
  return typeof value === 'string' && (value === NO_SESSION || /^[0-9a-f]{64}$/u.test(value));
}

/**
 * Why a receipt may not answer a stop with this session, or null when it may. A value missing on
 * either side is never a match, so a receipt from before this binding costs one full run.
 */
export function receiptSessionProblem(recorded: string | undefined, current: string | null | undefined): string | null {
  if (recorded === undefined) return 'the run record does not record which session its run used';
  if (current === undefined || current === null) return 'usabl cannot tell whether this stop has the session the run record was saved with';
  if (recorded === current) return null;
  if (recorded === NO_SESSION) return 'the run record was saved by a run with no session, and this stop has one';
  if (current === NO_SESSION) return 'the run record was saved by a run with a session, and this stop has none';
  return 'the run record was saved by a run with another session than the one this stop has';
}
