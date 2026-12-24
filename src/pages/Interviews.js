import './InterviewPage.css';
import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { deleteAccount, deleteInterview, fetchInterviews, useAccount } from '../account';
import languages from '../languages';

const { LANGUAGES } = languages;

const when = (date) => new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/**
 * A button that asks once more before it does something that cannot be
 * undone. The second press is the one that counts, and looking away takes
 * the question back.
 */
const Irreversible = ({ label, sure, busy, onConfirmed, className = 'iv-link iv-linkButton' }) => {
    const [asking, setAsking] = useState(false);
    return (
        <button
            type="button"
            className={className}
            disabled={busy}
            onClick={() => (asking ? onConfirmed() : setAsking(true))}
            onBlur={() => setAsking(false)}
        >
            {asking ? sure : label}
        </button>
    );
};

/**
 * The interviews kept on the account that is signed in: open one again, or
 * delete it. And the way to delete the account, which takes them all.
 */
const Interviews = () => {
    const navigate = useNavigate();
    const { known, failed, enabled, account, refresh } = useAccount();
    // null while asking; then what `fetchInterviews` resolved to.
    const [found, setFound] = useState(null);
    const [busy, setBusy] = useState(false);
    // Whose list this is. Signing in as somebody else in another tab is a
    // different list, and the one on screen is then the wrong person's.
    const whose = account?.email ?? null;

    const load = useCallback(() => {
        setFound(null);
        return fetchInterviews().then(setFound);
    }, []);

    useEffect(() => {
        if (whose) load();
    }, [whose, load]);

    if (!known) {
        return (
            <div className="iv-gate">
                {failed ? (
                    <>
                        <h2>The server did not answer</h2>
                        <button type="button" className="btn createBtn" onClick={refresh}>
                            Try again
                        </button>
                    </>
                ) : (
                    'One moment…'
                )}
            </div>
        );
    }

    if (!enabled || !account) {
        return (
            <div className="iv-gate">
                <h2>{enabled ? 'Sign in to see your interviews' : 'Signing in is not set up on this site'}</h2>
                <p>An interview is kept when whoever runs it is signed in. Otherwise it belongs to their browser, while it is in use.</p>
                <Link className="iv-link" to={enabled ? '/sign-in' : '/'}>
                    {enabled ? 'Sign in' : 'Start an interview'}
                </Link>
            </div>
        );
    }

    const remove = async (roomId) => {
        setBusy(true);
        const answer = await deleteInterview(roomId);
        setBusy(false);
        if (answer.error) toast.error(answer.error);
        else setFound((before) => ({ ...before, interviews: before.interviews.filter((interview) => interview.roomId !== roomId) }));
    };

    const removeAccount = async () => {
        setBusy(true);
        const answer = await deleteAccount();
        setBusy(false);
        if (answer.error) {
            toast.error(answer.error);
            return;
        }
        toast.success('Your account and its interviews are deleted.');
        navigate('/', { replace: true });
    };

    return (
        <div className="iv-list">
            <header className="iv-listHead">
                <h2>Your interviews</h2>
                <p>{account.email}</p>
                <Link className="iv-link" to="/">
                    Start an interview
                </Link>
            </header>

            {found === null && <p>One moment…</p>}
            {found?.error && (
                <p role="alert">
                    {found.error}{' '}
                    <button type="button" className="iv-link iv-linkButton" onClick={load}>
                        Try again
                    </button>
                </p>
            )}
            {found?.interviews?.length === 0 && (
                <p>None yet. An interview you start while signed in is kept here, with its code, your notes and the recording.</p>
            )}
            {found?.interviews?.length > 0 && (
                <ul className="iv-listRows">
                    {found.interviews.map((interview) => (
                        <li key={interview.roomId} className="iv-listRow">
                            <div className="iv-listWhat">
                                <Link className="iv-link" to={`/interview/${interview.roomId}`}>
                                    {interview.question ?? 'No question set'}
                                </Link>
                                <span className="iv-listDetail">
                                    {LANGUAGES[interview.language]?.label ?? interview.language} · started {when(interview.createdAt)} ·
                                    last changed {when(interview.touchedAt)}
                                </span>
                            </div>
                            <Irreversible
                                label="Delete"
                                sure="Delete for good?"
                                busy={busy}
                                onConfirmed={() => remove(interview.roomId)}
                            />
                        </li>
                    ))}
                </ul>
            )}

            <footer className="iv-listFoot">
                {found?.keptForDays && (
                    <p>
                        An interview is kept for {found.keptForDays} days after it was last changed, and then deleted. Its
                        notes, code and recording are stored encrypted.
                    </p>
                )}
                <p>
                    <Irreversible
                        label="Delete my account"
                        sure="Delete the account and every interview on it, for good?"
                        busy={busy}
                        onConfirmed={removeAccount}
                    />
                </p>
            </footer>
        </div>
    );
};

export default Interviews;
