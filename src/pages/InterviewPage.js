import './InterviewPage.css';
import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import InterviewRoom from '../components/InterviewRoom';
import { interviewAddress, jsonOrNull } from '../api';
import { MAX_NAME, rememberedName, rememberName } from '../session';

/**
 * The way into an interview.
 *
 * One address for everybody. Whether you are the host is decided by a cookie
 * the server set when the interview was created, not by which link you hold, so
 * there is no second, secret link to send to the wrong person.
 *
 * Three things can be true on arrival: the interview does not exist, we do not
 * know what to call you yet, or you can go in.
 */
const InterviewPage = () => {
    const { roomId } = useParams();
    // undefined while asking, null when there is no such interview.
    const [interview, setInterview] = useState(undefined);
    const [name, setName] = useState(rememberedName);
    const [draft, setDraft] = useState('');

    useEffect(() => {
        let cancelled = false;
        setInterview(undefined);
        jsonOrNull(interviewAddress(roomId)).then((found) => {
            if (!cancelled) setInterview(found);
        });
        return () => {
            cancelled = true;
        };
    }, [roomId]);

    if (interview === undefined) {
        return <div className="iv-gate">Opening the interview…</div>;
    }

    if (interview === null) {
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
