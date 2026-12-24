/**
 * Asking the server who is signed in, and signing in and out.
 *
 * Nothing about an account is kept in the page or in the browser's storage:
 * who somebody is, is a cookie this code cannot read, and the page asks the
 * server each time it needs to know.
 */
import { useCallback, useEffect, useState } from 'react';

const send = (address, body, method = 'POST') =>
    fetch(address, {
        method,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });

/**
 * Resolves to `{ enabled, account }` as the server gives it, where `account`
 * is null for nobody; or to `{ failed: true }` when it could not be asked,
 * which is not the same as nobody.
 */
export const fetchAccount = () =>
    fetch('/api/account')
        .then((response) => (response.ok ? response.json() : { failed: true }))
        .catch(() => ({ failed: true }));

/** What the server said went wrong, or `fallback` if it did not say. */
const reason = async (response, fallback) => {
    try {
        return (await response.json()).message ?? fallback;
    } catch {
        return fallback;
    }
};

const NO_ANSWER = 'The server did not answer. Try again.';

/**
 * What the server answered, or `{ error }`. `refused` is set where it said
 * no to what was sent, as against failing to deal with it: asking again with
 * the same thing gets the same answer.
 */
const ask = (address, body) =>
    send(address, body)
        .then(async (response) =>
            response.ok
                ? response.json()
                : { error: await reason(response, NO_ANSWER), refused: response.status === 400 }
        )
        .catch(() => ({ error: NO_ANSWER }));

/** Resolves to `{ minutes, atOnce }`: how long a link lasts and how many may be out at once. Or to `{ error }`. */
export const askForLink = (email) => ask('/api/sign-in', { email });

/** Whose link this is, without using it. Resolves to `{ email }`, or to `{ error, refused }`. */
export const checkLink = (token) => ask('/api/sign-in/check', { token });

/** Resolves to `{ account }`, or to `{ error, refused }`. */
export const finishSignIn = (token) => ask('/api/sign-in/finish', { token });

/** Resolves to whether it was done. */
export const signOut = () =>
    send('/api/sign-out', {})
        .then((response) => response.ok)
        .catch(() => false);

/** For a request that is answered with nothing: resolves to `{}` when it was done, or to `{ error }`. */
const done = (request) =>
    request
        .then(async (response) => (response.ok ? {} : { error: await reason(response, NO_ANSWER) }))
        .catch(() => ({ error: NO_ANSWER }));

/**
 * The interviews the account keeps, newest first, with how many days one is
 * kept: `{ interviews, keptForDays }`. Or `{ error }`.
 */
export const fetchInterviews = () =>
    fetch('/api/interviews')
        .then(async (response) => (response.ok ? response.json() : { error: await reason(response, NO_ANSWER) }))
        .catch(() => ({ error: NO_ANSWER }));

/** Keep an interview this browser is the host of on the account that is signed in. */
export const keepInterview = (roomId) => done(send(`/api/interviews/${encodeURIComponent(roomId)}/keep`, {}));

export const deleteInterview = (roomId) => done(send(`/api/interviews/${encodeURIComponent(roomId)}`, undefined, 'DELETE'));

export const deleteAccount = () => done(send('/api/account', undefined, 'DELETE'));

/**
 * Who is signed in, for a component to draw.
 *
 * `known` is false until the server has answered once, and `failed` is true
 * while it has been asked and has not: `refresh` asks again. Asked again by
 * itself whenever the tab is come back to: signing in happens in the tab the
 * email opened, and this one should not have to be reloaded to find out.
 */
export function useAccount() {
    const [found, setFound] = useState(null);
    const [failed, setFailed] = useState(false);

    const refresh = useCallback(() => fetchAccount().then((answer) => {
        // An answer that could not be had leaves what was known alone.
        if (!answer.failed) setFound(answer);
        setFailed(Boolean(answer.failed));
        return answer;
    }), []);

    useEffect(() => {
        refresh();
        const onReturn = () => {
            if (document.visibilityState === 'visible') refresh();
        };
        document.addEventListener('visibilitychange', onReturn);
        return () => document.removeEventListener('visibilitychange', onReturn);
    }, [refresh]);

    return {
        known: found !== null,
        failed: found === null && failed,
        enabled: found?.enabled ?? false,
        account: found?.account ?? null,
        refresh,
    };
}
