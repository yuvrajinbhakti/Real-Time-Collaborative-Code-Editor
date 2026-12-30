import React, { useState } from 'react';
import toast from 'react-hot-toast';
import { keepInterview, useAccount } from '../account';

const UNKEPT = 'Otherwise it lasts only while this browser is using it.';

/**
 * For the host: whether this interview is kept, and the way to keep it.
 *
 * An interview nobody signed in for belongs to the browser that created it,
 * for as long as it is in use. Kept on an account, it is there next week and
 * on another machine. Draws nothing where the site has no accounts.
 *
 * What is said under each is also what hovering over it says: in a narrow
 * window the sidebar is a strip with room for the link and not the sentence.
 */
const KeepInterview = ({ roomId, kept }) => {
    const { enabled, account } = useAccount();
    const [busy, setBusy] = useState(false);
    if (!enabled) return null;

    if (kept) {
        return (
            <p className="iv-kept">
                <a className="iv-link" href="/interviews" target="_blank" rel="noreferrer">
                    Kept on your account
                </a>
            </p>
        );
    }

    if (!account) {
        // In another tab, so that signing in does not mean leaving the room.
        // Coming back to this one asks again who is signed in.
        return (
            <p className="iv-kept">
                <a className="iv-link" href="/sign-in" target="_blank" rel="noreferrer" title={UNKEPT}>
                    Sign in to keep this interview
                </a>
                <span className="iv-keptDetail">{UNKEPT}</span>
            </p>
        );
    }

    const keep = async () => {
        setBusy(true);
        const answer = await keepInterview(roomId);
        if (answer.error) {
            toast.error(answer.error);
            setBusy(false);
            return;
        }
        // The account is the host from here on, and the connection this page
        // has was made as the browser that was. So the page starts again.
        window.location.reload();
    };

    const where = `On ${account.email}: the code, your notes and the recording.`;
    return (
        <p className="iv-kept">
            <button type="button" className="iv-link iv-linkButton" onClick={keep} disabled={busy} title={where}>
                {busy ? 'Keeping…' : 'Keep this interview'}
            </button>
            <span className="iv-keptDetail">{where}</span>
        </p>
    );
};

export default KeepInterview;
