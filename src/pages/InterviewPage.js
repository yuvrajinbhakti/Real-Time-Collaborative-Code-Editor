import './InterviewPage.css';
import React, { Suspense, lazy, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { fetchInterview } from '../api';
import Brand from '../components/Brand';
import { MAX_NAME, rememberedName, rememberName } from '../session';

/*
 * The room is most of the application: the editor, the merge engine, the
 * socket. It is fetched apart from the page, so the first page and this one
 * arrive without it.
 *
 * It is still usually here by the time somebody has typed a name. The
 * browser is told it will be wanted (`webpackPrefetch`), and fetches it when
 * it has nothing better to do, without running it; a browser that takes no
 * such hint is asked for it at the first letter of the name, or at once if
 * the name is already known. It used to be loaded and run as the page
 * opened, and somebody reading the page, or arriving at one that had
 * expired, paid for an editor they never saw.
 */
const loadRoom = () => import(/* webpackPrefetch: true */ '../components/InterviewRoom');

/*
 * Asked for ahead of being drawn, once. A failure here is not the end of
 * it: drawing the room asks again, and says so if that fails. Once, because
 * a fetch that failed is forgotten, and every letter typed after it would
 * be three more requests for files that are not there.
 */
let roomAskedFor = false;
function askForRoom() {
    if (roomAskedFor) return;
    roomAskedFor = true;
    loadRoom().catch(() => {});
}

/*
 * A page that was open across a deploy names a room that is no longer
 * served. The page as it is now names the one that is, so it is fetched
 * again: once, and only with a network to fetch it over. If the room still
 * cannot be had, that is said (see `brokenPage` in App.js).
 */
const REFETCHED = 'interview-room-refetched';
const refetched = {
    already() {
        try {
            return window.sessionStorage.getItem(REFETCHED) !== null;
        } catch {
            // Nowhere to have noted it, so no way to stop at once: do not start.
            return true;
        }
    },
    note(happened) {
        try {
            if (happened) window.sessionStorage.setItem(REFETCHED, '1');
            else window.sessionStorage.removeItem(REFETCHED);
        } catch {
            // As above.
        }
    },
};
const InterviewRoom = lazy(() =>
    loadRoom().then(
        (room) => {
            refetched.note(false);
            return room;
        },
        (error) => {
            if (!navigator.onLine || refetched.already()) throw error;
            refetched.note(true);
            window.location.reload();
            // Never settles: the page is on its way out.
            return new Promise(() => {});
        }
    )
);

const opening = <div className="iv-gate">Opening the interview…</div>;

/**
 * The way into an interview.
 *
 * One address for everybody. Whether you are the host is decided by a cookie
 * the server set when the interview was created, not by which link you hold, so
 * there is no second, secret link to send to the wrong person.
 *
 * Four things can be true on arrival: the interview does not exist, the server
 * could not be asked, we do not know what to call you yet, or you can go in.
 */
const InterviewPage = () => {
    const { roomId } = useParams();
    // null while asking; then what `fetchInterview` resolved to.
    const [found, setFound] = useState(null);
    const [asked, setAsked] = useState(0);
    const [name, setName] = useState(rememberedName);
    const [draft, setDraft] = useState('');

    useEffect(() => {
        // Somebody who has a name is going straight in: while the server is asked, not after.
        if (rememberedName()) askForRoom();
    }, []);

    useEffect(() => {
        let cancelled = false;
        setFound(null);
        fetchInterview(roomId).then((answer) => {
            if (!cancelled) setFound(answer);
        });
        return () => {
            cancelled = true;
        };
    }, [roomId, asked]);

    if (found === null) return opening;

    if (found.failed) {
        return (
            <div className="iv-gate">
                <h2>The interview could not be opened</h2>
                <p>The server did not answer. The interview may well still be there.</p>
                <button type="button" className="btn createBtn" onClick={() => setAsked((times) => times + 1)}>
                    Try again
                </button>
            </div>
        );
    }

    if (found.missing) {
        return (
            <div className="iv-gate">
                <h2>This interview does not exist or has expired</h2>
                <p>Check the link, or ask whoever sent it for a new one.</p>
                <Link className="iv-link" to="/">
                    Start a new interview
                </Link>
            </div>
        );
    }

    const { interview } = found;
    if (!name) {
        const enter = (event) => {
            event.preventDefault();
            const trimmed = draft.trim();
            if (!trimmed) return;
            rememberName(trimmed);
            setName(trimmed);
        };
        return (
            <form className="iv-gate" onSubmit={enter}>
                <Brand className="iv-gateBrand" />
                <h2>Join the interview</h2>
                {interview.role !== 'host' && (
                    <p>You and your interviewer write code in one shared editor. Nothing to install, and no account.</p>
                )}
                {interview.endedAt && <p className="iv-gateEnded">This interview has ended. Its code is still there to read.</p>}
                <input
                    className="inputBox"
                    placeholder="Your name"
                    aria-label="Your name"
                    maxLength={MAX_NAME}
                    value={draft}
                    onChange={(event) => {
                        askForRoom();
                        setDraft(event.target.value);
                    }}
                    autoFocus
                />
                <button type="submit" className="btn createBtn iv-gateGo" disabled={!draft.trim()}>
                    Join
                </button>
                {interview.role !== 'host' && (
                    <p className="iv-gateNote">
                        This interview is recorded for the interviewer: how the code is written, what is pasted
                        into it, and when this page is left.
                    </p>
                )}
                {/* Kept on an account, its host is whoever is signed in to it, and on this browser nobody is. */}
                {interview.role !== 'host' && interview.kept && (
                    <p className="iv-gateNote">
                        Your interview?{' '}
                        <Link className="iv-link" to="/sign-in">
                            Sign in
                        </Link>{' '}
                        to run it.
                    </p>
                )}
            </form>
        );
    }

    return (
        <Suspense fallback={opening}>
            <InterviewRoom roomId={roomId} name={name} interview={interview} />
        </Suspense>
    );
};

export default InterviewPage;
