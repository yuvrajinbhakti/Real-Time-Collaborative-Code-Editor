import './InterviewPage.css';
import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import InterviewRoom from '../components/InterviewRoom';
import { fetchInterview } from '../api';
import { MAX_NAME, rememberedName, rememberName } from '../session';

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
        let cancelled = false;
        setFound(null);
        fetchInterview(roomId).then((answer) => {
            if (!cancelled) setFound(answer);
        });
        return () => {
            cancelled = true;
        };
    }, [roomId, asked]);

    if (found === null) {
        return <div className="iv-gate">Opening the interview…</div>;
    }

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
                <h2>Join the interview</h2>
                <input
                    className="inputBox"
                    placeholder="Your name"
                    aria-label="Your name"
                    maxLength={MAX_NAME}
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    autoFocus
                />
                <button type="submit" className="btn createBtn" disabled={!draft.trim()}>
                    Join
                </button>
                {interview.role !== 'host' && (
                    <p className="iv-gateNote">
                        This interview is recorded for the interviewer: how the code is written, what is pasted
                        into it, and when this page is left.
                    </p>
                )}
            </form>
        );
    }

    return <InterviewRoom roomId={roomId} name={name} interview={interview} />;
};

export default InterviewPage;
