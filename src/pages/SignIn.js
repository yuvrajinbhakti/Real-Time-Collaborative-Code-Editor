import './InterviewPage.css';
import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { askForLink, checkLink, finishSignIn, signOut, useAccount } from '../account';

/**
 * The token a sign-in link carries, or null.
 *
 * It arrives after the `#`, the one part of an address a browser keeps to
 * itself: it is not sent to the server, so it is in no log, and it is not in
 * the Referer of anything this page goes on to load.
 */
const tokenInAddress = () => window.location.hash.match(/^#token=([A-Za-z0-9_-]+)$/)?.[1] ?? null;

/** Take the token out of the address bar, so that it is not in the history either. */
const clearAddress = () => window.history.replaceState(null, '', window.location.pathname);

/**
 * Signing in: asking for a link, and arriving with one.
 *
 * Arriving does not sign anybody in until a button is pressed. Mail servers
 * open the links in a message to look at them, some in a real browser, and a
 * link that works once would be spent on the scanner. And the button says
 * whose link it is: one made for somebody else, and sent here on purpose,
 * would otherwise sign this browser in to their account.
 */
const SignIn = () => {
    const navigate = useNavigate();
    const { known, failed, enabled, account, refresh } = useAccount();
    const [token, setToken] = useState(tokenInAddress);
    // The address the link in hand signs in, once the server has said.
    const [linkFor, setLinkFor] = useState(null);
    const [email, setEmail] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    // Once a link has been sent: what the server said about it.
    const [sent, setSent] = useState(null);
    // Counts the times "Try again" was pressed on a link that could not be checked.
    const [checks, setChecks] = useState(0);

    useEffect(() => {
        if (tokenInAddress()) clearAddress();
        // The link pasted into a tab that is already on this page changes only
        // what is after the `#`, and the browser loads nothing.
        const arrived = () => {
            const pasted = tokenInAddress();
            if (!pasted) return;
            clearAddress();
            setToken(pasted);
            setLinkFor(null);
            setError(null);
            // Whatever was being said about a link that was sent, this is one arriving.
            setSent(null);
        };
        window.addEventListener('hashchange', arrived);
        return () => window.removeEventListener('hashchange', arrived);
    }, []);

    // Whose link it is, asked as soon as there is one, and again on request.
    useEffect(() => {
        if (!token || !enabled) return undefined;
        let current = true;
        setError(null);
        checkLink(token).then((answer) => {
            if (!current) return;
            if (!answer.error) setLinkFor(answer.email);
            else {
                setError(answer.error);
                // Refused, it is no good a second time and is let go of. Not
                // dealt with just now, it is kept, to be tried again.
                if (answer.refused) setToken(null);
            }
        });
        return () => {
            current = false;
        };
    }, [token, enabled, checks]);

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

    if (!enabled) {
        return (
            <div className="iv-gate">
                <h2>Signing in is not set up on this site</h2>
                <p>You can still start an interview. It belongs to this browser for as long as it is in use.</p>
                <Link className="iv-link" to="/">
                    Start an interview
                </Link>
            </div>
        );
    }

    if (token) {
        const finish = async () => {
            setBusy(true);
            setError(null);
            const answer = await finishSignIn(token);
            setBusy(false);
            if (!answer.error) {
                navigate('/', { replace: true });
                return;
            }
            setError(answer.error);
            if (answer.refused) setToken(null);
        };
        const someoneElse = account && linkFor && account.email !== linkFor;
        return (
            <div className="iv-gate">
                <h2>Finish signing in</h2>
                {linkFor ? (
                    <>
                        <p>
                            This link signs you in as <strong>{linkFor}</strong>. It works once.
                        </p>
                        {someoneElse && (
                            <p className="iv-gateNote" role="alert">
                                You are signed in as {account.email}. Carrying on signs that account out of this
                                browser.
                            </p>
                        )}
                        <p className="iv-gateNote">Not your address? Close this page: somebody sent you their link.</p>
                        <button type="button" className="btn createBtn" onClick={finish} disabled={busy}>
                            {busy ? 'Signing in…' : `Sign in as ${linkFor}`}
                        </button>
                    </>
                ) : (
                    !error && <p>Checking the link…</p>
                )}
                {error && (
                    <>
                        <p className="iv-gateNote" role="alert">
                            {error}
                        </p>
                        {!linkFor && (
                            <button type="button" className="btn createBtn" onClick={() => setChecks((count) => count + 1)}>
                                Try again
                            </button>
                        )}
                    </>
                )}
            </div>
        );
    }

    if (account) {
        const leave = async () => {
            if (!(await signOut())) toast.error('Could not sign out. Try again.');
            refresh();
        };
        return (
            <div className="iv-gate">
                <h2>You are signed in</h2>
                <p>{account.email}</p>
                <Link className="iv-link" to="/">
                    Start an interview
                </Link>
                <button type="button" className="iv-link iv-linkButton" onClick={leave}>
                    Sign out
                </button>
            </div>
        );
    }

    if (sent !== null) {
        return (
            <div className="iv-gate" role="status">
                <h2>Check your email</h2>
                <p>
                    If {email.trim()} can receive mail, a link is on its way. It works once, for {sent.minutes}{' '}
                    minutes, and can be opened in any browser.
                </p>
                <p className="iv-gateNote">
                    Nothing after a minute or two? Look in spam, or ask again: an address can be sent {sent.atOnce}{' '}
                    links in {sent.minutes} minutes.
                </p>
                <button type="button" className="iv-link iv-linkButton" onClick={() => setSent(null)}>
                    Use a different address
                </button>
            </div>
        );
    }

    const ask = async (event) => {
        event.preventDefault();
        setBusy(true);
        setError(null);
        const answer = await askForLink(email);
        setBusy(false);
        if (answer.error) setError(answer.error);
        else setSent(answer);
    };

    return (
        <form className="iv-gate" onSubmit={ask}>
            <h2>Sign in</h2>
            <p>Enter your email address and we will send you a link. There is no password.</p>
            <input
                className="inputBox"
                type="email"
                placeholder="you@example.com"
                aria-label="Email address"
                autoComplete="email"
                maxLength={254}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoFocus
                required
            />
            <button type="submit" className="btn createBtn" disabled={busy || !email.trim()}>
                {busy ? 'Sending…' : 'Send me a link'}
            </button>
            {error && (
                <p className="iv-gateNote" role="alert">
                    {error}
                </p>
            )}
            <Link className="iv-link" to="/">
                Back
            </Link>
        </form>
    );
};

export default SignIn;
