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
