/**
 * Asking the server about an interview.
 *
 * Every page that does it wants the same two things: the address spelled one
 * way, and an answer that is either what was asked for or nothing. Why there
 * is nothing (no such interview, not allowed, no network) is shown the same
 * way wherever it happens, so it is not told apart here.
 */

/** The address of an interview, or of something under it such as `/notes`. */
export const interviewAddress = (roomId, rest = '') => `/api/interviews/${encodeURIComponent(roomId)}${rest}`;

/** What is at `address`, parsed, or null if it could not be had. */
export const jsonOrNull = (address) =>
    fetch(address)
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null);

/**
 * An interview, with the two ways of not getting one told apart.
 *
 * `jsonOrNull` cannot say which it was, and the page that opens an interview
 * used to tell everybody the interview did not exist: true of a wrong link,
 * and false, and alarming, of a server that was restarting or a train in a
 * tunnel. Resolves to `{ interview }`, `{ missing: true }` when the server
 * says there is none, or `{ failed: true }` when it could not be asked.
 */
export const fetchInterview = (roomId) =>
    fetch(interviewAddress(roomId))
        .then(async (response) => {
            if (response.ok) return { interview: await response.json() };
            return response.status === 404 ? { missing: true } : { failed: true };
        })
        .catch(() => ({ failed: true }));
